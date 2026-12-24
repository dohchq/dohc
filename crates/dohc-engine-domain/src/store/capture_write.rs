use super::rollback::binary_rollback_job_version_prefix;
use super::{
    MAX_TEXT_BYTES, MOMENT_TEXT_HYDRATION_CAP_BYTES, VersionedTextStore, alias_object_id,
    bounded_identifier, committed, delete_result_from_moment, delete_text_in_tx, get_file_object,
    get_moment, get_snapshot, get_snapshot_meta, hash_author_fields, hash_fields,
    hash_optional_text_fields, lookup_request, moment_by_order, moment_exists, next_moment_order,
    object_has_live_alias, record_request, reject_reserved_capture_origin,
    require_writable_version, text_blob_sha256, validate_addressable_plaintext_path,
    validate_identifier, validate_moment_id, validate_moment_metadata,
    validate_plaintext_storable_path, version_exists, write_result_from_moment,
    write_result_with_text,
};
use crate::error::DomainError;
use crate::records::{
    CaptureIngest, CaptureIngestBinary, CaptureIngestBinaryResult, CaptureRetire,
    CaptureRetireResult, DeleteResult, DeleteTextFile, FileObjectRecord, MomentOp, MomentRecord,
    SnapshotRecord, TextSnapshot, WriteResult, WriteText,
};
use dohc_engine_files::media::{is_text_media_type, media_type_for_path};
use dohc_engine_storage::text;
use dohc_engine_storage::{
    EngineStore, FaultInjector, MaterializationJobSpec, MaterializationOperation, Preimage,
    StorageError, hex_sha256, put_binary_blob, put_file_blob,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap};

impl<'a> VersionedTextStore<'a> {
    /// Write text and its history in one storage transaction.
    ///
    /// Creates an object for a new path or updates the existing path's object.
    /// Rejects the reserved capture origin. A matching request replays its recorded
    /// write; reusing a request id with a different payload is refused. Matching
    /// existing write moments can also return a deduped result.
    ///
    /// Use [`write_text_in_tx`] to compose a write with other transaction effects.
    pub fn write_text(
        &mut self,
        input: &WriteText,
        faults: &dyn FaultInjector,
    ) -> Result<WriteResult, DomainError> {
        // Capture passes its prepared state directly to the normalized writer.
        // Keep reserved-origin refusal in this public method.
        reject_reserved_capture_origin(&input.metadata_origin)?;
        let outcome = self
            .store
            .write_with(faults, |tx| write_text_in_tx(tx, input))?;
        committed(outcome)
    }

    /// Record observed text in one storage transaction, deriving object and moment ids.
    ///
    /// Uses the ownership and replay rules of [`capture_ingest_with_admission_in_tx`]
    /// with no admission callback. The caller supplies the observed disk content.
    ///
    /// An existing path keeps its object. A new path derives an object id from the
    /// workspace, version, and path. Capture reuses that id when it has no live alias;
    /// otherwise the next global moment order disambiguates it. Moment ids also bind
    /// the producer, workspace, object, order, operation, and mutation identity.
    /// Every hashed field uses a `u64-LE byte length || bytes` frame.
    pub fn capture_ingest(
        &mut self,
        input: &CaptureIngest,
        faults: &dyn FaultInjector,
    ) -> Result<WriteResult, DomainError> {
        let outcome = self
            .store
            .write_with(faults, |tx| capture_ingest_in_tx(tx, input))?;
        committed(outcome)
    }

    /// Record observed binary content in one storage transaction.
    ///
    /// Uses [`capture_ingest_binary_with_admission_in_tx`] with no admission callback.
    /// New heads and equal-content observations record completed materialization
    /// evidence because the caller observed these bytes on disk. They enqueue no
    /// pending disk write. Equal-content observations retain the existing moment;
    /// request replay returns its recorded result without repeating the observation.
    pub fn capture_ingest_binary(
        &mut self,
        input: &CaptureIngestBinary,
        faults: &dyn FaultInjector,
    ) -> Result<CaptureIngestBinaryResult, DomainError> {
        let outcome = self
            .store
            .write_with(faults, |tx| capture_ingest_binary_in_tx(tx, input))?;
        committed(outcome)
    }

    /// Record a captured path's absence in one storage transaction.
    ///
    /// Uses [`capture_retire_in_tx`] and its head filters. A missing or excluded path
    /// returns `retired: None`.
    pub fn capture_retire(
        &mut self,
        input: &CaptureRetire,
        faults: &dyn FaultInjector,
    ) -> Result<CaptureRetireResult, DomainError> {
        let outcome = self
            .store
            .write_with(faults, |tx| capture_retire_in_tx(tx, input))?;
        committed(outcome)
    }
}

/// Input for text persistence with borrowed identifiers and metadata.
///
/// Path and text can be borrowed or owned. Path normalization may allocate.
/// For a new write, owned text moves into the returned snapshot; borrowed text
/// is copied for that snapshot. Replay returns the recorded result instead.
///
/// [`write_projected_text_in_tx`] accepts this input or a borrowed [`WriteText`].
pub struct ProjectedWriteText<'a> {
    pub workspace_id: &'a str,
    pub version_id: &'a str,
    pub object_id: &'a str,
    pub path: Cow<'a, str>,
    pub text: Cow<'a, str>,
    pub moment_id: &'a str,
    pub metadata_origin: &'a str,
    pub metadata_summary: Option<&'a str>,
    pub metadata_correlation_id: Option<&'a str>,
    pub author_json: Option<&'a str>,
    pub now_ms: i64,
    pub request_id: Option<&'a str>,
}

/// State the caller has already proved for one text mutation. Keeping this
/// private makes the domain write the only persistence implementation while
/// letting autonomous capture reuse the object binding, preimage, and moment
/// order it had to resolve before deriving its collision-resistant moment id.
struct PreparedTextWrite {
    object_id: String,
    before: Option<SnapshotRecord>,
    moment_order: i64,
    content_sha256: String,
    bind_object: bool,
    bind_alias: bool,
    known_object: Option<FileObjectRecord>,
}

struct ResolvedCaptureObject {
    object_id: String,
    reserved_moment_order: Option<i64>,
    known_object: Option<FileObjectRecord>,
}

/// Transaction-local producer and moment-order state for one capture batch attempt.
///
/// Use one context for one workspace and version. Ingest proposes an order;
/// [`Self::commit_result`] advances it after the caller accepts the item's effects.
/// Request replay and content dedupe consume no order. Producer and order reads
/// stay lazy until needed.
///
/// The caller owns SQLite savepoints and the transaction. An all-or-none batch
/// advances each successful item inside its outer savepoint and discards the
/// context if that scope rolls back. A partial-success batch restores the
/// prior context when an item savepoint fails. Failed items do not advance.
#[derive(Clone)]
pub struct CaptureIngestBatchContext {
    workspace_id: String,
    version_id: String,
    producer_id: Option<String>,
    moment_order_cursor: CaptureMomentOrderCursor,
}

#[derive(Clone, Copy)]
enum CaptureMomentOrderCursor {
    Uninitialized,
    Ready(i64),
    Exhausted,
}

impl CaptureIngestBatchContext {
    /// Check the version and establish the batch's workspace and version.
    ///
    /// Producer identity and global moment order are read only when ingest needs
    /// them, so replay does not require those reads.
    pub fn new(
        tx: &Transaction<'_>,
        workspace_id: &str,
        version_id: &str,
    ) -> Result<Self, DomainError> {
        if !version_exists(tx, workspace_id, version_id)? {
            return Err(DomainError::VersionNotFound);
        }
        Ok(Self {
            workspace_id: workspace_id.to_owned(),
            version_id: version_id.to_owned(),
            producer_id: None,
            moment_order_cursor: CaptureMomentOrderCursor::Uninitialized,
        })
    }

    /// Accept a successful item's reserved order. This does not commit SQLite.
    ///
    /// Call after all effects in the item's rollback scope succeed. An all-or-none batch
    /// calls this inside its outer savepoint; a partial-success batch first releases
    /// the successful item's savepoint. Do not call for a failed item. Discard this
    /// context if an enclosing rollback undoes previously accepted items.
    ///
    /// A deduped result leaves the cursor unchanged. A new result must match the
    /// context's reserved order.
    pub fn commit_result(&mut self, result: &WriteResult) -> Result<(), DomainError> {
        if result.deduped {
            return Ok(());
        }
        let next_moment_order = match self.moment_order_cursor {
            CaptureMomentOrderCursor::Ready(next_moment_order) => next_moment_order,
            CaptureMomentOrderCursor::Uninitialized => {
                return Err(DomainError::StateCorrupt {
                    reason: "capture batch committed a moment without reserving an order",
                });
            }
            CaptureMomentOrderCursor::Exhausted => {
                return Err(DomainError::StateCorrupt {
                    reason: "capture batch committed a moment after order exhaustion",
                });
            }
        };
        if result.moment.moment_order != next_moment_order {
            return Err(DomainError::StateCorrupt {
                reason: "capture batch moment order diverged from its cursor",
            });
        }
        self.moment_order_cursor = match next_moment_order.checked_add(1) {
            Some(next_moment_order) => CaptureMomentOrderCursor::Ready(next_moment_order),
            None => CaptureMomentOrderCursor::Exhausted,
        };
        Ok(())
    }

    /// Accept a History recovery recorded after the item's own moment.
    ///
    /// A deduped item reserves no order and leaves a fresh cursor uninitialized.
    /// The recovery's order then comes from the table's high-water mark in this
    /// transaction, so it initializes the cursor. A reserved cursor must match.
    pub fn commit_recovery_order(&mut self, order: i64) -> Result<(), DomainError> {
        let accepted = match self.moment_order_cursor {
            CaptureMomentOrderCursor::Ready(next) => next == order,
            CaptureMomentOrderCursor::Uninitialized => true,
            CaptureMomentOrderCursor::Exhausted => false,
        };
        if !accepted {
            return Err(DomainError::StateCorrupt {
                reason: "capture recovery order diverged from batch cursor",
            });
        }
        self.moment_order_cursor = match order.checked_add(1) {
            Some(next) => CaptureMomentOrderCursor::Ready(next),
            None => CaptureMomentOrderCursor::Exhausted,
        };
        Ok(())
    }

    fn validates(&self, input: &CaptureIngest) -> bool {
        input.workspace_id == self.workspace_id && input.version_id == self.version_id
    }

    fn proposed_moment_order(&mut self, tx: &Transaction<'_>) -> Result<i64, DomainError> {
        match self.moment_order_cursor {
            CaptureMomentOrderCursor::Ready(next_moment_order) => Ok(next_moment_order),
            CaptureMomentOrderCursor::Uninitialized => {
                let next_moment_order = next_moment_order(tx)?;
                self.moment_order_cursor = CaptureMomentOrderCursor::Ready(next_moment_order);
                Ok(next_moment_order)
            }
            CaptureMomentOrderCursor::Exhausted => Err(DomainError::StateCorrupt {
                reason: "capture batch moment order overflowed",
            }),
        }
    }

    fn producer_id(&mut self, tx: &Transaction<'_>) -> Result<&str, DomainError> {
        if self.producer_id.is_none() {
            self.producer_id = Some(capture_producer_id(tx, &self.workspace_id)?);
        }
        Ok(self
            .producer_id
            .as_deref()
            .expect("capture producer was initialized"))
    }
}

impl<'a> From<&'a WriteText> for ProjectedWriteText<'a> {
    fn from(input: &'a WriteText) -> Self {
        Self {
            workspace_id: &input.workspace_id,
            version_id: &input.version_id,
            object_id: &input.object_id,
            path: Cow::Borrowed(&input.path),
            text: Cow::Borrowed(&input.text),
            moment_id: &input.moment_id,
            metadata_origin: &input.metadata_origin,
            metadata_summary: input.metadata_summary.as_deref(),
            metadata_correlation_id: input.metadata_correlation_id.as_deref(),
            author_json: input.author_json.as_deref(),
            now_ms: input.now_ms,
            request_id: input.request_id.as_deref(),
        }
    }
}

fn normalized_write_input<'a>(
    mut input: ProjectedWriteText<'a>,
) -> Result<ProjectedWriteText<'a>, DomainError> {
    validate_identifier(input.workspace_id, "workspace_id")?;
    validate_identifier(input.version_id, "version_id")?;
    bounded_identifier(input.object_id, "object_id")?;
    validate_moment_id(input.moment_id)?;
    validate_moment_metadata(
        input.metadata_origin,
        input.metadata_summary,
        input.metadata_correlation_id,
        input.author_json,
    )?;
    input.path = Cow::Owned(validate_plaintext_storable_path(&input.path)?);
    validate_text(&input.text)?;
    Ok(input)
}

/// Validate caller-supplied text, identifiers, metadata, and the storable path.
///
/// Rejects [`CAPTURE_ORIGIN`] without accessing storage or changing the input.
/// Version existence and stored-state checks happen during the write. Trusted
/// transaction callers use this check before accepting ordinary user writes.
pub fn validate_write_input(input: &WriteText) -> Result<(), DomainError> {
    reject_reserved_capture_origin(&input.metadata_origin)?;
    normalized_write_input(input.into()).map(|_| ())
}

fn normalized_capture_ingest(input: &CaptureIngest) -> Result<CaptureIngest, DomainError> {
    validate_identifier(&input.workspace_id, "workspace_id")?;
    validate_identifier(&input.version_id, "version_id")?;
    validate_moment_metadata(
        input.metadata_origin.as_str(),
        input.metadata_summary.as_deref(),
        input.metadata_correlation_id.as_deref(),
        input.author_json.as_deref(),
    )?;
    let mut normalized = input.clone();
    normalized.path = validate_plaintext_storable_path(&input.path)?;
    validate_text(&normalized.text)?;
    Ok(normalized)
}

fn normalized_capture_retire(input: &CaptureRetire) -> Result<CaptureRetire, DomainError> {
    validate_identifier(&input.workspace_id, "workspace_id")?;
    validate_identifier(&input.version_id, "version_id")?;
    validate_moment_metadata(
        CAPTURE_ORIGIN,
        input.metadata_summary.as_deref(),
        input.metadata_correlation_id.as_deref(),
        None,
    )?;
    let mut normalized = input.clone();
    normalized.path = validate_addressable_plaintext_path(&input.path)?;
    Ok(normalized)
}

/// Record observed text in the caller's transaction without an admission check.
///
/// Uses [`capture_ingest_with_admission_in_tx`] with an accepting callback.
/// The caller owns lease checks, related effects, and transaction completion.
/// Roll back the enclosing transaction or savepoint on error.
pub fn capture_ingest_in_tx(
    tx: &Transaction<'_>,
    input: &CaptureIngest,
) -> Result<WriteResult, DomainError> {
    capture_ingest_with_admission_in_tx(tx, input, |_, _, _| Ok::<(), DomainError>(()))
}

/// Record observed text after caller-supplied admission, in the caller's transaction.
///
/// Validation and matching request replay precede admission. Replay returns the
/// recorded result without calling `admit`. Otherwise `admit` receives workspace,
/// version, and the existing alias's object id or the path's stable capture id.
/// It runs before object resolution, allocation, and any needed disambiguation.
/// Admission returns `E` directly; domain errors convert through `E: From<DomainError>`.
///
/// A head with a different `metadata_origin` is refused unless
/// `claim_foreign_head` is set, the head is a recovered Y.Doc copy the
/// materializer refused to place (see [`refused_recovery_occupies`]) or the
/// file was edited after dohc placed it (see [`edited_since_placed`]). The
/// request payload hashes the caller's flag only. Equal bytes return the
/// existing head, even a binary one; a claimed equal head can still update its
/// stored origin. The caller supplies the disk observation and owns lease policy and
/// related transaction effects.
/// Roll back the enclosing transaction or savepoint on error.
pub fn capture_ingest_with_admission_in_tx<E>(
    tx: &Transaction<'_>,
    input: &CaptureIngest,
    admit: impl FnOnce(&str, &str, &str) -> Result<(), E>,
) -> Result<WriteResult, E>
where
    E: From<DomainError>,
{
    capture_ingest_with_context_and_admission_in_tx(tx, input, None, admit)
}

/// Record one text observation using this batch's producer and proposed order.
///
/// Uses the admission, ownership, and replay rules of
/// [`capture_ingest_with_admission_in_tx`]. The input must match the batch's
/// workspace and version. This function does not advance the batch cursor.
///
/// The caller owns rollback scopes and calls [`CaptureIngestBatchContext::commit_result`]
/// after accepting the item. Follow that method's distinct all-or-none and
/// partial-success orders. Roll back the enclosing transaction or savepoint on error.
pub fn capture_ingest_in_batch_with_admission_in_tx<E>(
    tx: &Transaction<'_>,
    input: &CaptureIngest,
    batch: &mut CaptureIngestBatchContext,
    admit: impl FnOnce(&str, &str, &str) -> Result<(), E>,
) -> Result<WriteResult, E>
where
    E: From<DomainError>,
{
    capture_ingest_with_context_and_admission_in_tx(tx, input, Some(batch), admit)
}

fn capture_ingest_with_context_and_admission_in_tx<E>(
    tx: &Transaction<'_>,
    input: &CaptureIngest,
    mut batch: Option<&mut CaptureIngestBatchContext>,
    admit: impl FnOnce(&str, &str, &str) -> Result<(), E>,
) -> Result<WriteResult, E>
where
    E: From<DomainError>,
{
    let input = normalized_capture_ingest(input)?;
    if batch
        .as_deref()
        .is_some_and(|batch| !batch.validates(&input))
    {
        return Err(DomainError::InvalidInput {
            reason: "capture batch coordinates do not match",
        }
        .into());
    }
    if batch.is_none() && !version_exists(tx, &input.workspace_id, &input.version_id)? {
        return Err(DomainError::VersionNotFound.into());
    }
    let (author_kind, author_json) = match input.author_json.as_deref() {
        Some(author_json) => (b"some".as_slice(), author_json.as_bytes()),
        None => (b"none".as_slice(), b"".as_slice()),
    };
    let (summary_kind, summary) = hash_optional_text_fields(input.metadata_summary.as_deref());
    let (correlation_kind, correlation) =
        hash_optional_text_fields(input.metadata_correlation_id.as_deref());
    let payload_hash = hash_request_fields(
        input.request_id.as_deref(),
        &[
            b"capture-ingest",
            input.workspace_id.as_bytes(),
            input.version_id.as_bytes(),
            input.path.as_bytes(),
            input.text.as_bytes(),
            input.metadata_origin.as_bytes(),
            summary_kind,
            summary,
            correlation_kind,
            correlation,
            author_kind,
            author_json,
            if input.claim_foreign_head {
                b"claim-foreign".as_slice()
            } else {
                b"own-only".as_slice()
            },
        ],
    );
    if let Some(request_id) = &input.request_id
        && let Some(recorded) = lookup_request(tx, request_id)?
    {
        if recorded.payload_hash != payload_hash {
            return Err(DomainError::IdempotencyKeyReuseMismatch.into());
        }
        return reconstruct_capture_write(
            tx,
            &input.workspace_id,
            recorded.result_seq,
            &input.text,
        )
        .map_err(E::from);
    }

    let existing_alias = alias_object_id(tx, &input.workspace_id, &input.version_id, &input.path)?;
    let content_sha256 = text_blob_sha256(&input.text);
    let claim_foreign_head = input.claim_foreign_head
        || refused_recovery_occupies(
            tx,
            &input.workspace_id,
            &input.version_id,
            existing_alias.as_deref(),
            &input.path,
        )?
        || edited_since_placed(
            tx,
            &input.workspace_id,
            &input.version_id,
            existing_alias.as_deref(),
            &input.path,
            &content_sha256,
        )?;
    refuse_unclaimable_head(
        tx,
        &input.workspace_id,
        &input.version_id,
        existing_alias.as_deref(),
        &input.metadata_origin,
        claim_foreign_head,
    )?;
    let target_object_id = existing_alias.clone().unwrap_or_else(|| {
        derive_capture_object_id(&input.workspace_id, &input.version_id, &input.path)
    });
    admit(&input.workspace_id, &input.version_id, &target_object_id)?;

    let resolved = resolve_capture_object(
        tx,
        &input.workspace_id,
        &input.version_id,
        &input.path,
        input.now_ms,
        existing_alias,
        false,
        batch.as_deref_mut(),
    )?;
    let before = if resolved.known_object.is_some() {
        None
    } else {
        get_snapshot(
            tx,
            &input.workspace_id,
            &input.version_id,
            &resolved.object_id,
        )?
    };
    // OWNERSHIP: capture only overwrites heads written with its own origin.
    // A head that arrived by another route (RPC, replication) may have no
    // disk counterpart at all, so letting disk bytes overwrite it would
    // silently revert that write.
    if let Some(existing) = &before
        && existing.metadata_origin != input.metadata_origin
        && !claim_foreign_head
    {
        return Err(DomainError::CaptureNotOwned.into());
    }
    if let Some(before) = &before
        && head_sha256(before) == Some(content_sha256.as_str())
    {
        // A claimed dedupe transfers ownership: capture observed the disk
        // transition and the content already matches, so the head becomes
        // capture-owned. Without this the head would stay foreign forever
        // and later disk-driven retires would be refused.
        if input.claim_foreign_head && before.metadata_origin != input.metadata_origin {
            tx.execute(
                "UPDATE snapshots SET metadata_origin = ?1, \
                 metadata_summary = NULL, metadata_correlation_id = NULL \
                 WHERE workspace_id = ?2 AND version_id = ?3 AND object_id = ?4",
                params![
                    input.metadata_origin,
                    input.workspace_id,
                    input.version_id,
                    resolved.object_id
                ],
            )
            .map_err(DomainError::sql_persist)?;
        }
        let result = write_result_for_existing_head(tx, before, &input.text)?;
        record_request(
            tx,
            input.request_id.as_deref(),
            &payload_hash,
            result.moment.moment_order,
            input.now_ms,
            "versioned",
        )?;
        return Ok(result);
    }

    // TS `writeIfChanged` parity: an explicit pass summary (a reconcile)
    // always wins; otherwise a binary-tracked path whose bytes round-trip as
    // UTF-8 again gets the honest transition label, and a plain live text
    // update carries NO summary (the renderer's copy for null is
    // "Edited <basename>").
    let metadata_summary = match &input.metadata_summary {
        Some(summary) => Some(summary.clone()),
        None => before
            .as_ref()
            .is_some_and(|head| head.content_kind == "binary")
            .then(|| "Became a text file".to_owned()),
    };
    let now_ms = input.now_ms.to_string();
    let (actual_summary_kind, actual_summary) =
        hash_optional_text_fields(metadata_summary.as_deref());
    let mutation_identity = hash_fields(&[
        input.path.as_bytes(),
        content_sha256.as_bytes(),
        input.metadata_origin.as_bytes(),
        actual_summary_kind,
        actual_summary,
        correlation_kind,
        correlation,
        author_kind,
        author_json,
        now_ms.as_bytes(),
    ]);
    let next_order = match resolved.reserved_moment_order {
        Some(next_order) => next_order,
        None => match batch.as_deref_mut() {
            Some(batch) => batch.proposed_moment_order(tx)?,
            None => next_moment_order(tx)?,
        },
    };
    let producer_id = match batch {
        Some(batch) => Cow::Borrowed(batch.producer_id(tx)?),
        None => Cow::Owned(capture_producer_id(tx, &input.workspace_id)?),
    };
    let moment_id = derive_capture_moment_id(
        producer_id.as_ref(),
        &input.workspace_id,
        &resolved.object_id,
        next_order,
        "write",
        &mutation_identity,
    );
    let write = normalized_write_input(ProjectedWriteText {
        workspace_id: &input.workspace_id,
        version_id: &input.version_id,
        object_id: &resolved.object_id,
        path: Cow::Borrowed(&input.path),
        text: Cow::Borrowed(&input.text),
        moment_id: &moment_id,
        metadata_origin: &input.metadata_origin,
        metadata_summary: metadata_summary.as_deref(),
        metadata_correlation_id: input.metadata_correlation_id.as_deref(),
        author_json: input.author_json.as_deref(),
        now_ms: input.now_ms,
        request_id: None,
    })?;
    let result = write_normalized_text_in_tx(
        tx,
        write,
        ObjectReuse::Refuse,
        None,
        Some(PreparedTextWrite {
            object_id: resolved.object_id.clone(),
            before,
            moment_order: next_order,
            content_sha256,
            bind_object: false,
            bind_alias: false,
            known_object: resolved.known_object,
        }),
        None,
        false,
    )?;
    if result.moment.moment_order != next_order {
        return Err(DomainError::StateCorrupt {
            reason: "capture moment order diverged from reserved order",
        }
        .into());
    }
    record_request(
        tx,
        input.request_id.as_deref(),
        &payload_hash,
        result.moment.moment_order,
        input.now_ms,
        "versioned",
    )?;
    Ok(result)
}

/// [`capture_retire_in_tx`] for a path whose file is confirmed gone and last
/// held `seen_sha256`. A head another route wrote also retires when it holds
/// exactly those bytes and no write there is waiting to reach disk: the person
/// removed the file the head describes.
pub fn capture_retire_absent_in_tx(
    tx: &Transaction<'_>,
    input: &CaptureRetire,
    seen_sha256: &str,
) -> Result<CaptureRetireResult, DomainError> {
    let seen: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM path_aliases a \
             JOIN snapshots s ON s.workspace_id = a.workspace_id \
              AND s.version_id = a.version_id AND s.object_id = a.object_id \
             WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3 \
               AND CASE COALESCE(s.content_kind, 'text') \
                   WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END = ?4 \
               AND NOT EXISTS (SELECT 1 FROM materialization_jobs j \
                   WHERE j.status = 'pending' AND j.operation = 'write' \
                     AND (j.workspace_id = a.workspace_id OR j.workspace_id = '') \
                     AND j.target_path = a.path))",
            params![
                input.workspace_id,
                input.version_id,
                input.path,
                seen_sha256
            ],
            |row| row.get(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    if !seen {
        return capture_retire_in_tx(tx, input);
    }
    let mut input = input.clone();
    input.only_if_capture_origin = false;
    capture_retire_in_tx(tx, &input)
}

/// Record a path's absence in the caller's transaction, deriving a delete moment.
///
/// Matching request replay returns the recorded deletion or recorded no-op.
/// A missing path returns `retired: None`. `only_if_text_head` excludes binary
/// heads. With `only_if_capture_origin`, only capture heads qualify unless
/// `allow_ydoc_origin` also permits Y.Doc heads and heads dohc placed itself.
/// Excluded heads return the same no-op shape. The caller chooses these
/// filters for the observed absence.
///
/// The deletion uses the existing domain delete path. The caller owns related
/// effects and transaction completion. Roll back the transaction or savepoint on error.
/// [`capture_retire_in_tx`] for a path whose file the disk shows stored under
/// `to`, another spelling of it. A respell is not a deletion, so the head
/// retires whoever owns it, but only when that cannot lose content: the head
/// still holds the bytes found at `to` (`to_sha256`), nothing is waiting to
/// materialize at either spelling, and no head lives at `to`. Otherwise the
/// respell is unproven and the head stays: the retire fails with
/// [`DomainError::WritePreconditionFailed`] and changes nothing. `None` when
/// capture does not count that head as on disk. It stays too, but the old
/// spelling is not capture's to retire, so there is nothing to refuse.
pub fn capture_retire_respelled_in_tx(
    tx: &Transaction<'_>,
    input: &CaptureRetire,
    to: &str,
    to_sha256: &str,
) -> Result<Option<CaptureRetireResult>, DomainError> {
    if alias_object_id(tx, &input.workspace_id, &input.version_id, &input.path)?.is_none() {
        return capture_retire_in_tx(tx, input).map(Some);
    }
    if !respell_keeps_content(tx, input, to, to_sha256)? {
        if input.only_if_capture_origin && !head_on_disk(tx, input)? {
            return Ok(None);
        }
        return Err(DomainError::WritePreconditionFailed {
            current_sha256: None,
        });
    }
    let mut input = input.clone();
    input.only_if_capture_origin = false;
    capture_retire_in_tx(tx, &input).map(Some)
}

fn respell_keeps_content(
    tx: &Transaction<'_>,
    input: &CaptureRetire,
    to: &str,
    to_sha256: &str,
) -> Result<bool, DomainError> {
    let (workspace, version) = (input.workspace_id.as_str(), input.version_id.as_str());
    let Some(object_id) = alias_object_id(tx, workspace, version, &input.path)? else {
        return Ok(false);
    };
    let Some(head) = get_snapshot_meta(tx, workspace, version, &object_id)? else {
        return Ok(false);
    };
    let sha = if head.content_kind == "binary" {
        head.binary_sha256
    } else {
        head.blob_sha256
    };
    if sha.as_deref() != Some(to_sha256) || alias_object_id(tx, workspace, version, to)?.is_some() {
        return Ok(false);
    }
    let pending: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM materialization_jobs WHERE workspace_id IN (?1,'') \
             AND status='pending' AND target_path IN (?2,?3))",
            params![workspace, input.path, to],
            |row| row.get(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    Ok(!pending)
}

pub fn capture_retire_in_tx(
    tx: &Transaction<'_>,
    input: &CaptureRetire,
) -> Result<CaptureRetireResult, DomainError> {
    let input = normalized_capture_retire(input)?;
    if !version_exists(tx, &input.workspace_id, &input.version_id)? {
        return Err(DomainError::VersionNotFound);
    }
    let (summary_kind, summary) = hash_optional_text_fields(input.metadata_summary.as_deref());
    let (correlation_kind, correlation) =
        hash_optional_text_fields(input.metadata_correlation_id.as_deref());
    let payload_hash = hash_fields(&[
        b"capture-retire",
        input.workspace_id.as_bytes(),
        input.version_id.as_bytes(),
        input.path.as_bytes(),
        b"capture",
        summary_kind,
        summary,
        correlation_kind,
        correlation,
        b"none",
        b"",
        if input.only_if_text_head {
            b"text-only".as_slice()
        } else {
            b"any-head".as_slice()
        },
        if input.only_if_capture_origin {
            b"capture-origin-only".as_slice()
        } else {
            b"any-origin".as_slice()
        },
    ]);
    if let Some(request_id) = &input.request_id
        && let Some(recorded) = lookup_request(tx, request_id)?
    {
        if recorded.payload_hash != payload_hash {
            return Err(DomainError::IdempotencyKeyReuseMismatch);
        }
        let retired = if recorded.result_seq == 0 {
            None
        } else {
            Some(reconstruct_capture_delete(
                tx,
                &input.workspace_id,
                recorded.result_seq,
            )?)
        };
        return Ok(CaptureRetireResult {
            pending_placement: false,
            released_capture_hold: false,
            retired,
            deduped: true,
        });
    }

    let Some(object_id) = alias_object_id(tx, &input.workspace_id, &input.version_id, &input.path)?
    else {
        record_request(
            tx,
            input.request_id.as_deref(),
            &payload_hash,
            0,
            input.now_ms,
            "versioned",
        )?;
        return Ok(CaptureRetireResult {
            pending_placement: false,
            released_capture_hold: false,
            retired: None,
            deduped: false,
        });
    };
    if input.only_if_text_head || input.only_if_capture_origin {
        let head = get_snapshot(tx, &input.workspace_id, &input.version_id, &object_id)?.ok_or(
            DomainError::StateCorrupt {
                reason: "path alias points at a missing snapshot",
            },
        )?;
        // A head this caller does not own (written by RPC/replication) is
        // never destroyed by a disk-driven retire. Heads on disk pass (see
        // [`head_on_disk_sql`]): the manifest seeds those rows precisely so
        // the baseline scanner tracks their files, and a file deleted while
        // the daemon was down must retire the head rather than leave a stale
        // snapshot readable forever.
        if input.only_if_capture_origin
            && head.metadata_origin != CAPTURE_ORIGIN
            && !(input.allow_ydoc_origin && head_on_disk(tx, &input)?)
        {
            record_request(
                tx,
                input.request_id.as_deref(),
                &payload_hash,
                0,
                input.now_ms,
                "versioned",
            )?;
            return Ok(CaptureRetireResult {
                pending_placement: false,
                released_capture_hold: false,
                retired: None,
                deduped: false,
            });
        }
        if input.only_if_text_head && head.content_kind != "text" {
            // A live non-text head is not the caller's to retire; settle as a
            // no-op exactly like an absent path.
            record_request(
                tx,
                input.request_id.as_deref(),
                &payload_hash,
                0,
                input.now_ms,
                "versioned",
            )?;
            return Ok(CaptureRetireResult {
                pending_placement: false,
                released_capture_hold: false,
                retired: None,
                deduped: false,
            });
        }
    }
    let next_order = next_moment_order(tx)?;
    let producer_id = capture_producer_id(tx, &input.workspace_id)?;
    let now_ms = input.now_ms.to_string();
    let mutation_identity = hash_fields(&[
        input.path.as_bytes(),
        summary_kind,
        summary,
        correlation_kind,
        correlation,
        now_ms.as_bytes(),
    ]);
    let moment_id = derive_capture_retire_moment_id(
        &producer_id,
        &input.workspace_id,
        &object_id,
        next_order,
        "delete",
        &mutation_identity,
    );
    let delete = DeleteTextFile {
        workspace_id: input.workspace_id.clone(),
        version_id: input.version_id.clone(),
        path: input.path,
        moment_id,
        request_id: None,
        metadata_origin: "capture".to_owned(),
        metadata_summary: input.metadata_summary.clone(),
        metadata_correlation_id: input.metadata_correlation_id.clone(),
        author_json: None,
        now_ms: input.now_ms,
    };
    let result = delete_text_in_tx(tx, &delete)?;
    if result.moment.moment_order != next_order {
        return Err(DomainError::StateCorrupt {
            reason: "capture moment order diverged from reserved order",
        });
    }
    record_request(
        tx,
        input.request_id.as_deref(),
        &payload_hash,
        result.moment.moment_order,
        input.now_ms,
        "versioned",
    )?;
    Ok(CaptureRetireResult {
        pending_placement: false,
        released_capture_hold: false,
        retired: Some(result),
        deduped: false,
    })
}

/// The origin used to identify capture-owned heads.
///
/// [`VersionedTextStore::write_text`] and [`validate_write_input`] reject this
/// origin for ordinary caller-supplied writes. The transaction write functions
/// accept trusted origins and do not enforce that reservation themselves.
///
/// Capture ingest compares the input's origin with the existing head, with
/// `claim_foreign_head` controlling mismatches. Retirement applies its own
/// capture and Y.Doc origin filters.
pub const CAPTURE_ORIGIN: &str = "capture";

/// The metadata origin stamped by Y.Doc settles. Materialized Y.Doc heads are
/// DISK-OWNED like capture heads: the manifest seeds them into the baseline
/// scanner, and disk-driven retires may destroy them.
pub const YDOC_ORIGIN: &str = "ydoc";

/// Maximum binary payload a capture ingest may persist. Mirrors
/// `MAX_VERSIONED_BINARY_FILE_BYTES` (`versionedTextStore.ts`) and the files
/// crate's `MAX_CAPTURE_BINARY_BYTES`. Replication applies it too: blob ingest
/// and share replay both refuse a binary above this ceiling. The storage blob
/// cap (64 MiB) is what remains for writers neither path covers.
pub const MAX_CAPTURE_BINARY_FILE_BYTES: usize = dohc_engine_storage::MAX_ORDINARY_FILE_BYTES;

/// Record observed binary content without admission, in the caller's transaction.
///
/// Uses [`capture_ingest_binary_with_admission_in_tx`] with an accepting callback,
/// including its completed materialization evidence. The caller owns lease checks
/// and related effects. Roll back the transaction or savepoint on error.
pub fn capture_ingest_binary_in_tx(
    tx: &Transaction<'_>,
    input: &CaptureIngestBinary,
) -> Result<CaptureIngestBinaryResult, DomainError> {
    capture_ingest_binary_with_admission_in_tx(tx, input, |_, _, _| Ok::<(), DomainError>(()))
}

/// Record observed binary content after admission, in the caller's transaction.
///
/// Validates the coordinate, path, storage size cap, and version before replay.
/// Bytes over the capture cap need a file tracked with `track_large`.
/// Matching request replay returns the recorded result without calling `admit`.
/// Otherwise admission receives workspace, version, and the existing alias's
/// object id or stable capture id, before object resolution and disambiguation.
/// Admission returns `E` directly; domain errors convert through `E: From<DomainError>`.
///
/// A differing head origin is refused as for text, see
/// [`capture_ingest_with_admission_in_tx`].
/// Equal binary content retains the existing head and origin. Both an equal-content
/// observation and a new binary head record a completed materialization job for
/// the observed generation. This evidence lets older pending jobs be superseded;
/// capture enqueues no pending disk write. Request replay skips this work.
///
/// The caller supplies the disk observation and owns lease policy and related
/// effects. Roll back the enclosing transaction or savepoint on error.
pub fn capture_ingest_binary_with_admission_in_tx<E>(
    tx: &Transaction<'_>,
    input: &CaptureIngestBinary,
    admit: impl FnOnce(&str, &str, &str) -> Result<(), E>,
) -> Result<CaptureIngestBinaryResult, E>
where
    E: From<DomainError>,
{
    use crate::conflicts::{PersistBinaryHead, binary_write_job_id, persist_binary_head_in_tx};

    validate_identifier(&input.workspace_id, "workspace_id")?;
    validate_identifier(&input.version_id, "version_id")?;
    let path = validate_plaintext_storable_path(&input.path)?;
    let over_cap = DomainError::InvalidInput {
        reason: "binary bytes exceed the capture cap",
    };
    let is_large = input.bytes.len() > MAX_CAPTURE_BINARY_FILE_BYTES;
    if input.bytes.len() > dohc_engine_storage::MAX_BLOB_BYTES
        || is_large
            && !input.track_large
            && !dohc_engine_storage::has_large_file_tables(tx).map_err(DomainError::from)?
    {
        return Err(over_cap.into());
    }
    if !version_exists(tx, &input.workspace_id, &input.version_id)? {
        return Err(DomainError::VersionNotFound.into());
    }
    let binary_sha256 = dohc_engine_storage::hex_sha256(&input.bytes);
    let (author_kind, author_json) = match input.author_json.as_deref() {
        Some(author_json) => (b"some".as_slice(), author_json.as_bytes()),
        None => (b"none".as_slice(), b"".as_slice()),
    };
    let (summary_kind, summary) = hash_optional_text_fields(input.metadata_summary.as_deref());
    let (correlation_kind, correlation) =
        hash_optional_text_fields(input.metadata_correlation_id.as_deref());
    let payload_hash = hash_fields(&[
        b"capture-ingest-binary",
        input.workspace_id.as_bytes(),
        input.version_id.as_bytes(),
        path.as_bytes(),
        binary_sha256.as_bytes(),
        input.metadata_origin.as_bytes(),
        summary_kind,
        summary,
        correlation_kind,
        correlation,
        author_kind,
        author_json,
        if input.claim_foreign_head {
            b"claim-foreign".as_slice()
        } else {
            b"own-only".as_slice()
        },
    ]);
    let payload_hash = if input.track_large {
        hash_fields(&[payload_hash.as_bytes(), b"track-large"])
    } else {
        payload_hash
    };
    if let Some(request_id) = &input.request_id
        && let Some(recorded) = lookup_request(tx, request_id)?
    {
        if recorded.payload_hash != payload_hash {
            return Err(DomainError::IdempotencyKeyReuseMismatch.into());
        }
        return reconstruct_capture_binary(tx, &input.workspace_id, recorded.result_seq)
            .map_err(E::from);
    }

    let existing_alias = alias_object_id(tx, &input.workspace_id, &input.version_id, &path)?;
    let claim_foreign_head = input.claim_foreign_head
        || refused_recovery_occupies(
            tx,
            &input.workspace_id,
            &input.version_id,
            existing_alias.as_deref(),
            &path,
        )?
        || edited_since_placed(
            tx,
            &input.workspace_id,
            &input.version_id,
            existing_alias.as_deref(),
            &path,
            &binary_sha256,
        )?;
    refuse_unclaimable_head(
        tx,
        &input.workspace_id,
        &input.version_id,
        existing_alias.as_deref(),
        &input.metadata_origin,
        claim_foreign_head,
    )?;
    // A new object at a tracked file's name is tracked from its first byte.
    let track_large = input.track_large
        || (is_large || existing_alias.is_none())
            && captures_large_file(tx, &input.workspace_id, &input.version_id, &path)?;
    if track_large {
        refuse_tracking_recorded_file(tx, &input.workspace_id, existing_alias.as_deref())?;
    }
    let target_object_id = existing_alias.clone().unwrap_or_else(|| {
        if track_large {
            derive_large_object_id(&input.workspace_id, &input.version_id, &path, None)
        } else {
            derive_capture_object_id(&input.workspace_id, &input.version_id, &path)
        }
    });
    admit(&input.workspace_id, &input.version_id, &target_object_id)?;
    let ResolvedCaptureObject {
        object_id,
        reserved_moment_order,
        ..
    } = resolve_capture_object(
        tx,
        &input.workspace_id,
        &input.version_id,
        &path,
        input.now_ms,
        existing_alias,
        track_large,
        None,
    )?;
    if (is_large || track_large) && is_text_media_type(media_type_for_path(&path), &path) {
        // Text keeps its cap, and capture would stop tracking this file again.
        return Err(over_cap.into());
    }
    if track_large {
        dohc_engine_storage::track_large_file(tx, &input.workspace_id, &object_id)
            .map_err(DomainError::from)?;
    } else if is_large {
        return Err(over_cap.into());
    }
    let before = get_snapshot(tx, &input.workspace_id, &input.version_id, &object_id)?;
    if let Some(existing) = &before
        && existing.metadata_origin != input.metadata_origin
        && !claim_foreign_head
    {
        return Err(DomainError::CaptureNotOwned.into());
    }
    if let Some(before) = &before {
        // Fail closed on partial head identity, mirroring the binary writer.
        match before.content_kind.as_str() {
            "text" if before.blob_sha256.is_some() => {}
            "binary" if before.binary_sha256.is_some() => {}
            "text" => {
                return Err(DomainError::StateCorrupt {
                    reason: "text snapshot is missing its blob",
                }
                .into());
            }
            "binary" => {
                return Err(DomainError::StateCorrupt {
                    reason: "binary snapshot is missing its blob",
                }
                .into());
            }
            _ => {
                return Err(DomainError::StateCorrupt {
                    reason: "snapshot has an unknown content kind",
                }
                .into());
            }
        }
        if before.content_kind == "binary"
            && before.binary_sha256.as_deref() == Some(binary_sha256.as_str())
        {
            // Content-equality no-op: the interleave-safety guarantee.
            let result_sha = binary_sha256.clone();
            if is_large {
                // The file on disk is whole, so it repairs a damaged stored
                // copy. What it cannot repair stays as it was, and is no
                // reason to refuse this file, unless the transaction ended.
                match put_file_blob(
                    tx,
                    &binary_sha256,
                    input.bytes.len() as u64,
                    &mut input.bytes.as_slice(),
                ) {
                    Ok(()) => {}
                    Err(StorageError::BlobIntegrity { .. } | StorageError::StateCorrupt { .. })
                        if !tx.is_autocommit() => {}
                    Err(error) => return Err(DomainError::from(error).into()),
                }
            }
            let moment = get_moment(tx, &input.workspace_id, &before.latest_moment_id)?.ok_or(
                DomainError::StateCorrupt {
                    reason: "snapshot points at a missing moment",
                },
            )?;
            // The head's bytes are verified on disk right now, so record the
            // head generation as materialized (upsert: the creating write's
            // own job may still be pending — its content is this same sha —
            // and flipping it complete both records reality and lets the
            // staleness gate supersede any older pending job that could
            // otherwise regress disk behind the confirmed head).
            dohc_engine_storage::record_completed_job(
                tx,
                &MaterializationJobSpec {
                    job_id: binary_write_job_id(&moment.moment_id),
                    workspace_id: input.workspace_id.clone(),
                    target_path: path.clone(),
                    content_sha256: result_sha.clone(),
                    preimage: Preimage::Present(result_sha.clone()),
                    target_generation: moment.moment_order,
                    now_ms: input.now_ms,
                },
            )
            .map_err(DomainError::from)?;
            let result = CaptureIngestBinaryResult {
                pending_placement: false,
                released_capture_hold: false,
                object_id: object_id.clone(),
                moment_id: moment.moment_id.clone(),
                moment_order: moment.moment_order,
                binary_sha256: result_sha,
                deduped: true,
            };
            record_request(
                tx,
                input.request_id.as_deref(),
                &payload_hash,
                result.moment_order,
                input.now_ms,
                "versioned",
            )?;
            return Ok(result);
        }
    }

    if is_large {
        // Only a tracked file's content goes into parts, so content that sync
        // may send stays where sync reads it.
        put_file_blob(
            tx,
            &binary_sha256,
            input.bytes.len() as u64,
            &mut input.bytes.as_slice(),
        )
        .map_err(DomainError::from)?;
    } else {
        put_binary_blob(tx, &input.bytes).map_err(DomainError::from)?;
    }
    let next_order = match reserved_moment_order {
        Some(next_order) => next_order,
        None => next_moment_order(tx)?,
    };
    // TS `writeIfChanged` parity: pass summary wins; a text-tracked path
    // whose bytes stop round-tripping as UTF-8 keeps its object identity and
    // the moment says so honestly; a plain binary update is labeled per file.
    let metadata_summary = input.metadata_summary.clone().unwrap_or_else(|| {
        if before
            .as_ref()
            .is_some_and(|head| head.content_kind != "binary")
        {
            "Became a binary file".to_owned()
        } else {
            format!("Updated {}", path_basename(&path))
        }
    });
    let now_ms = input.now_ms.to_string();
    let mutation_identity = hash_fields(&[
        path.as_bytes(),
        binary_sha256.as_bytes(),
        input.metadata_origin.as_bytes(),
        metadata_summary.as_bytes(),
        correlation_kind,
        correlation,
        author_kind,
        author_json,
        now_ms.as_bytes(),
    ]);
    let producer_id = capture_producer_id(tx, &input.workspace_id)?;
    let moment_id = derive_capture_moment_id(
        &producer_id,
        &input.workspace_id,
        &object_id,
        next_order,
        "write-binary",
        &mutation_identity,
    );
    if moment_exists(tx, &input.workspace_id, &moment_id)? {
        return Err(DomainError::DuplicateMomentId.into());
    }
    let before_head = before.map(|before| {
        (
            before.content_kind,
            before.blob_sha256,
            before.binary_sha256,
            before.latest_moment_id,
        )
    });
    let moment_order = persist_binary_head_in_tx(
        tx,
        &PersistBinaryHead {
            workspace_id: &input.workspace_id,
            version_id: &input.version_id,
            object_id: &object_id,
            path: &path,
            binary_sha256: &binary_sha256,
            moment_id: &moment_id,
            metadata_origin: &input.metadata_origin,
            metadata_summary: Some(metadata_summary.as_str()),
            metadata_correlation_id: input.metadata_correlation_id.as_deref(),
            author_json: input.author_json.as_deref(),
            now_ms: input.now_ms,
        },
        before_head,
    )?;
    if moment_order != next_order {
        return Err(DomainError::StateCorrupt {
            reason: "capture moment order diverged from reserved order",
        }
        .into());
    }
    // Disk already holds these bytes, so record the materialization as a
    // completed job (never runnable). The marker is what the materializer's
    // staleness gate reads: an older still-pending job for this path — whose
    // preimage may match the very bytes just captured — is superseded instead
    // of later running and regressing disk behind this head.
    dohc_engine_storage::record_completed_job(
        tx,
        &MaterializationJobSpec {
            job_id: binary_write_job_id(&moment_id),
            workspace_id: input.workspace_id.clone(),
            target_path: path.clone(),
            content_sha256: binary_sha256.clone(),
            preimage: Preimage::Present(binary_sha256.clone()),
            target_generation: moment_order,
            now_ms: input.now_ms,
        },
    )
    .map_err(DomainError::from)?;
    record_request(
        tx,
        input.request_id.as_deref(),
        &payload_hash,
        moment_order,
        input.now_ms,
        "versioned",
    )?;
    Ok(CaptureIngestBinaryResult {
        pending_placement: false,
        released_capture_hold: false,
        object_id,
        moment_id,
        moment_order,
        binary_sha256,
        deduped: false,
    })
}

/// One rehydration-seed entry for the files-layer scan manifest: the path,
/// the captured content's byte size, and its lowercase-hex sha256 in the
/// scanner's own terms (text = the blob bytes, binary = the binary blob).
/// Secrets carry a sentinel sha (plaintext hashes are deliberately never
/// stored), so a reopened workspace re-offers each secret once and the
/// encrypted store's content-equality dedupe settles it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureManifestSeedEntry {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

impl CaptureManifestSeedEntry {
    /// Narrow counterpart of [`capture_manifest_seed`] for lease-release retire
    /// candidate checks: resolves only the supplied `object_ids` in the caller's
    /// active read transaction, by the same rule for heads ([`listed_heads_sql`]
    /// and [`unwritten_switch_writes`]). It gives heads only, without what the
    /// full seed adds to them: rollback deletes, folder markers and secrets.
    ///
    /// Returns deduplicated paths sorted lexicographically. Callers that need
    /// `capture_file_holds` parity check holds in the same read transaction and
    /// fall back to the full seed when any holds exist.
    pub fn release_candidate_paths_for_objects(
        conn: &Connection,
        workspace_id: &str,
        version_id: &str,
        object_ids: &[String],
    ) -> Result<Vec<String>, DomainError> {
        if object_ids.is_empty() {
            return Ok(Vec::new());
        }
        let rollback_version_prefix = binary_rollback_job_version_prefix(workspace_id, version_id);
        let mut stmt = conn
            .prepare(&listed_heads_sql(true))
            .map_err(DomainError::sql_corrupt)?;
        let mut paths = Vec::new();
        for object_id in object_ids {
            let rows = stmt
                .query_map(
                    params![workspace_id, version_id, rollback_version_prefix, object_id],
                    |row| Ok((row.get::<_, String>(0)?, head_content(row)?)),
                )
                .map_err(DomainError::sql_corrupt)?;
            for row in rows {
                let (path, content) = row.map_err(DomainError::sql_corrupt)?;
                let Some((sha256, _)) = content else {
                    continue;
                };
                let head = (path, sha256);
                if !unwritten_switch_writes(conn, workspace_id, version_id, Some(&head.0))?
                    .contains(&head)
                {
                    paths.push(head.0);
                }
            }
        }
        paths.sort();
        paths.dedup();
        Ok(paths)
    }
}

/// The sentinel recorded for secret seeds (never a valid hex digest, so the
/// first scan always re-offers the path).
pub const SECRET_SEED_SENTINEL_SHA: &str = "rehydrated-secret";

/// Read the initial scan manifest for one workspace and version.
///
/// Includes heads on disk (see [`head_on_disk_sql`]: capture heads, eligible
/// Y.Doc heads, heads dohc placed itself), placed folder markers, and
/// capture-owned secret tips.
/// Other heads are excluded because their content may never have reached disk.
/// A Y.Doc head is excluded while its matching producer write remains pending.
/// Matching pending rollback restores also exclude their destination heads,
/// and so do this version's pending plaintext switch writes with no file to
/// replace, such as one that waits for a held file in the folder at its path.
///
/// Pending rollback deletes contribute transient last-known-disk entries when
/// their target has no alias in this version. These entries keep that path out
/// of capture until the compensating job becomes terminal; they create no head.
/// Secret entries use [`SECRET_SEED_SENTINEL_SHA`] so the next scan re-offers them.
///
/// This reads stored state through `EngineStore::read_with`; it does not scan disk.
pub fn capture_manifest_seed(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
) -> Result<Vec<CaptureManifestSeedEntry>, DomainError> {
    store.read_with(|conn| capture_manifest_seed_in(conn, workspace_id, version_id))
}

/// [`capture_manifest_seed`], and in the same read the heads dohc's own last
/// look at the disk may vouch for ([`last_look_candidates_in`]). Only the
/// capture driver uses the second list, at startup and before a version
/// change, and only beside what it last saw.
pub fn capture_manifest_seed_with_last_look(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
) -> Result<(Vec<CaptureManifestSeedEntry>, Vec<CaptureManifestSeedEntry>), DomainError> {
    store.read_with(|conn| {
        let listed = capture_manifest_seed_in(conn, workspace_id, version_id)?;
        let candidates = last_look_candidates_in(conn, workspace_id, version_id, &listed)?;
        Ok((listed, candidates))
    })
}

/// SQL for the heads of version `?2` in workspace `?1` that capture's list
/// starts from: those on disk (see [`head_on_disk_sql`]), except any a pending
/// rollback has yet to put back. `?3` is [`binary_rollback_job_version_prefix`].
/// With `one_object`, only heads of object `?4`. Callers read the content with
/// [`head_content`] and leave out [`unwritten_switch_writes`]. The last column
/// marks a head beside the full list's other rows.
fn listed_heads_sql(one_object: bool) -> String {
    format!(
        "SELECT a.path, COALESCE(s.content_kind, 'text'), \
                s.blob_sha256, tb.byte_length, \
                s.binary_sha256, bb.byte_length, 1 \
         FROM path_aliases a \
         JOIN snapshots s ON s.workspace_id = a.workspace_id \
           AND s.version_id = a.version_id AND s.object_id = a.object_id \
         LEFT JOIN blobs tb ON tb.sha256 = s.blob_sha256 \
         LEFT JOIN binary_blobs bb ON bb.sha256 = s.binary_sha256 \
         WHERE a.workspace_id = ?1 AND a.version_id = ?2 {one_object} \
           AND {on_disk} \
           AND NOT EXISTS ( \
               SELECT 1 FROM materialization_jobs j \
                WHERE j.status = 'pending' AND j.operation = 'write' \
                  AND (j.workspace_id = ?1 OR j.workspace_id = '') \
                  AND j.target_path = a.path \
                  AND j.content_sha256 = CASE COALESCE(s.content_kind, 'text') \
                      WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END \
                  AND (substr(j.job_id, 1, length(?3)) = ?3 \
                       OR substr(j.job_id, \
                             length('binary-rename-0-write-mat_') + 1, \
                             length(?3)) = ?3))",
        one_object = if one_object {
            "AND a.object_id = ?4"
        } else {
            ""
        },
        on_disk = head_on_disk_sql(YdocHeads::Settled),
    )
}

/// The hash and size of a row's content, whose kind, text hash and length, and
/// binary hash and length are columns 1 to 5. `None` when History lacks it.
fn head_content(row: &rusqlite::Row<'_>) -> rusqlite::Result<Option<(String, u64)>> {
    let binary = row.get::<_, String>(1)? == "binary";
    let (sha256, len) = if binary { (4, 5) } else { (2, 3) };
    let sha256 = row.get::<_, Option<String>>(sha256)?;
    let len = row.get::<_, Option<i64>>(len)?;
    Ok(sha256.zip(len.map(|len| len.max(0) as u64)))
}

/// Files a pending rollback has yet to delete, as rows beside those of
/// [`listed_heads_sql`], with the same parameters.
const PENDING_ROLLBACK_DELETES_SQL: &str = "SELECT j.target_path, 'binary', NULL, NULL, \
            j.content_sha256, bb.byte_length, 0 \
     FROM materialization_jobs j \
     JOIN binary_blobs bb ON bb.sha256 = j.content_sha256 \
      WHERE j.status = 'pending' AND j.operation = 'delete' \
        AND (j.workspace_id = ?1 OR j.workspace_id = '') \
         AND (substr(j.job_id, 1, length(?3)) = ?3 \
             OR substr(j.job_id, \
                   length('binary-rename-1-delete-mat_') + 1, \
                   length(?3)) = ?3) \
        AND NOT EXISTS ( \
            SELECT 1 FROM path_aliases a \
            WHERE a.workspace_id = ?1 AND a.version_id = ?2 \
             AND a.path = j.target_path)";

fn capture_manifest_seed_in(
    conn: &Connection,
    ws: &str,
    version: &str,
) -> Result<Vec<CaptureManifestSeedEntry>, DomainError> {
    let rollback_version_prefix = binary_rollback_job_version_prefix(ws, version);
    let mut entries = Vec::new();
    let mut stmt = conn
        .prepare(&format!(
            "{heads} \
             UNION ALL {PENDING_ROLLBACK_DELETES_SQL} \
             ORDER BY 1",
            heads = listed_heads_sql(false),
        ))
        .map_err(DomainError::sql_corrupt)?;
    let unwritten = unwritten_switch_writes(conn, ws, version, None)?;
    let rows = stmt
        .query_map(params![ws, version, rollback_version_prefix], |row| {
            Ok((
                row.get::<_, String>(0)?,
                head_content(row)?,
                row.get::<_, bool>(6)?,
            ))
        })
        .map_err(DomainError::sql_corrupt)?;
    for row in rows {
        let (path, content, head) = row.map_err(DomainError::sql_corrupt)?;
        let Some((sha256, size)) = content else {
            continue;
        };
        if head && !unwritten.is_empty() && unwritten.contains(&(path.clone(), sha256.clone())) {
            continue;
        }
        entries.push(CaptureManifestSeedEntry { path, size, sha256 });
    }
    // The relay writes folder markers, so their heads are capture's only
    // after going along with a respelled folder. A placed one still belongs
    // here: a folder renamed while dohc was closed must retire its old marker.
    // A pulled marker has no job, so one the desktop had yet to place counts
    // as placed and is retired too; the relay keeps its folder ruled while it
    // has files. SQL LIKE folds ASCII only, so is_access_marker picks the
    // markers.
    let mut markers = conn
        .prepare(
            "SELECT a.path, s.blob_sha256, tb.byte_length FROM path_aliases a \
             JOIN snapshots s ON s.workspace_id = a.workspace_id \
               AND s.version_id = a.version_id AND s.object_id = a.object_id \
             JOIN blobs tb ON tb.sha256 = s.blob_sha256 \
             WHERE a.workspace_id = ?1 AND a.version_id = ?2 \
               AND COALESCE(s.content_kind, 'text') = 'text' \
               AND s.metadata_origin NOT IN ('capture', 'ydoc') \
               AND NOT EXISTS ( \
                   SELECT 1 FROM materialization_jobs j \
                    WHERE j.status = 'pending' \
                      AND (j.workspace_id = ?1 OR j.workspace_id = '') \
                      AND j.target_path = a.path)",
        )
        .map_err(DomainError::sql_corrupt)?;
    let rows = markers
        .query_map(params![ws, version], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .map_err(DomainError::sql_corrupt)?;
    for row in rows {
        let (path, sha256, len) = row.map_err(DomainError::sql_corrupt)?;
        if dohc_engine_files::is_access_marker(&path) {
            entries.push(CaptureManifestSeedEntry {
                path,
                size: len.max(0) as u64,
                sha256,
            });
        }
    }
    // Same capture-ownership rule for the encrypted store: a tip written
    // by the API or replication may legitimately have no plaintext on
    // disk, and seeding it would make the baseline diff retire it. Keyed
    // on the engine-stamped `capture_owned` column, never on the
    // caller-supplied origin string.
    let mut secrets = conn
        .prepare(
            "SELECT f.path, f.byte_length FROM secret_files f \
             JOIN secret_moments m ON m.workspace_id = f.workspace_id \
               AND m.moment_id = f.latest_moment_id \
             WHERE f.workspace_id = ?1 AND f.version_id = ?2 \
               AND m.capture_owned = 1",
        )
        .map_err(DomainError::sql_corrupt)?;
    let rows = secrets
        .query_map(params![ws, version], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
        })
        .map_err(DomainError::sql_corrupt)?;
    for row in rows {
        let (path, len) = row.map_err(DomainError::sql_corrupt)?;
        entries.push(CaptureManifestSeedEntry {
            path,
            size: len.max(0) as u64,
            sha256: SECRET_SEED_SENTINEL_SHA.to_owned(),
        });
    }
    Ok(entries)
}

/// How the files a running capture layer knows compare with History. See
/// [`compare_known_files`].
#[derive(Debug)]
pub struct KnownFilesCheck {
    known: HashMap<String, String>,
    /// Each file whose head isn't what the layer knows: that head's hash, and
    /// whether a new layer would be told of it.
    pub differ: BTreeMap<String, (String, bool)>,
    /// The protected files a new layer would read again whatever they hold,
    /// since History doesn't say their hash.
    pub protected: Vec<String>,
}

impl KnownFilesCheck {
    /// The hash of the head at `path`.
    pub fn head(&self, path: &str) -> Option<&String> {
        let differs = self.differ.get(path).map(|(sha256, _)| sha256);
        differs.or_else(|| self.known.get(path))
    }
}

/// Files that differ take a few lookups each. A page brings up to 500.
const MAX_DIFFERING_HEADS: usize = 1_000;

/// Compare `known`, the files a running capture layer knows with their hashes,
/// with what [`capture_manifest_seed`] would tell a new one. That list takes
/// far longer to read than every head, so only the heads that differ are held
/// against its rules. `None` when only a new layer will do: too many differ, or
/// one has a file the other lacks and no head says what it holds.
pub fn compare_known_files(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    mut known: HashMap<String, String>,
) -> Result<Option<KnownFilesCheck>, DomainError> {
    let mut deletes = conn
        .prepare_cached(PENDING_ROLLBACK_DELETES_SQL)
        .map_err(DomainError::sql_corrupt)?;
    let rollbacks = binary_rollback_job_version_prefix(workspace_id, version_id);
    if deletes
        .exists(params![workspace_id, version_id, rollbacks])
        .map_err(DomainError::sql_corrupt)?
    {
        return Ok(None);
    }
    let mut protected = Vec::new();
    let mut secrets = conn
        .prepare_cached(
            "SELECT f.path, m.capture_owned FROM secret_files f \
             JOIN secret_moments m ON m.workspace_id = f.workspace_id \
               AND m.moment_id = f.latest_moment_id \
             WHERE f.workspace_id = ?1 AND f.version_id = ?2",
        )
        .map_err(DomainError::sql_corrupt)?;
    let mut rows = secrets
        .query(params![workspace_id, version_id])
        .map_err(DomainError::sql_corrupt)?;
    while let Some(row) = rows.next().map_err(DomainError::sql_corrupt)? {
        let path: String = row.get(0).map_err(DomainError::sql_corrupt)?;
        let is_known = known.remove(&path).is_some();
        if row.get(1).map_err(DomainError::sql_corrupt)? {
            if !is_known {
                return Ok(None);
            }
            protected.push(path);
        }
    }
    let mut with_head = 0;
    let mut differ = BTreeMap::new();
    let mut objects: Vec<String> = Vec::new();
    let mut heads = conn
        .prepare_cached(
            "SELECT path, COALESCE(blob_sha256, binary_sha256), object_id FROM snapshots \
             WHERE workspace_id = ?1 AND version_id = ?2",
        )
        .map_err(DomainError::sql_corrupt)?;
    let mut rows = heads
        .query(params![workspace_id, version_id])
        .map_err(DomainError::sql_corrupt)?;
    while let Some(row) = rows.next().map_err(DomainError::sql_corrupt)? {
        let text = |column| -> Result<&str, DomainError> {
            let value = row.get_ref(column).map_err(DomainError::sql_corrupt)?;
            value.as_str().map_err(|_| DomainError::StateCorrupt {
                reason: "a head is missing its path or content",
            })
        };
        let (path, sha256) = (text(0)?, text(1)?);
        let is_known = known.get(path);
        with_head += usize::from(is_known.is_some());
        if is_known.is_none_or(|known| known != sha256) {
            let marker = dohc_engine_files::is_access_marker(path);
            differ.insert(path.to_owned(), (sha256.to_owned(), marker));
            objects.push(text(2)?.to_owned());
        }
    }
    if with_head != known.len() || objects.len() > MAX_DIFFERING_HEADS {
        return Ok(None);
    }
    for path in CaptureManifestSeedEntry::release_candidate_paths_for_objects(
        conn,
        workspace_id,
        version_id,
        &objects,
    )? {
        if let Some((_, listed)) = differ.get_mut(&path) {
            *listed = true;
        }
    }
    Ok(Some(KnownFilesCheck {
        known,
        differ,
        protected,
    }))
}

/// Heads of the active version that [`head_on_disk_sql`] leaves off capture's
/// startup list but that dohc's own last look at the disk may vouch for: the
/// newest job at the path is a completed write that put exactly this head
/// there. The capture driver lists one only when its stat hint saw exactly
/// these bytes at this path, so any difference on disk now was made outside
/// dohc. Left off, as before:
///
/// * heads `listed` already holds, and capture or Y.Doc heads, which have
///   their own rules (see [`only_seen_head_sql`]);
/// * a job pending at the path or another spelling of it, in any version;
/// * a capture hold at the path, another spelling of it or a parent folder;
/// * a newest job, at the path or another spelling of it, that is not a
///   completed write of the head's content;
/// * a newest job that did not write this head. It wrote this head when it is
///   one of [`HEAD_WRITE_JOBS`] numbered with the head's latest moment and no
///   newer job hides it, as [`placed_head_sql`] matches but in any version
///   (a fork keeps the moment of the version it came from), or when it is
///   the active version's own switch write of this path and content,
///   numbered with the head's update time as switch jobs are.
fn last_look_candidates_in(
    conn: &Connection,
    ws: &str,
    version: &str,
    listed: &[CaptureManifestSeedEntry],
) -> Result<Vec<CaptureManifestSeedEntry>, DomainError> {
    if !super::version_is_active(conn, ws, version)? {
        return Ok(Vec::new());
    }
    let listed: std::collections::HashSet<&str> =
        listed.iter().map(|entry| entry.path.as_str()).collect();
    let families = HEAD_WRITE_JOBS
        .map(|prefix| format!("j.job_id GLOB '{prefix}*'"))
        .join(" OR ");
    let mut stmt = conn
        .prepare(&format!(
            "SELECT a.path, COALESCE(s.content_kind, 'text'), \
                    s.blob_sha256, tb.byte_length, s.binary_sha256, bb.byte_length, \
                    s.updated_at_ms, j.job_id, j.workspace_id = a.workspace_id, \
                    j.target_generation, j.created_at_ms, \
                    j.workspace_id = a.workspace_id AND ({families}) \
                    AND j.target_generation = m.moment_order \
                    AND NOT EXISTS (SELECT 1 FROM materialization_jobs k \
                        WHERE k.target_path = a.path \
                          AND k.workspace_id IN (a.workspace_id, '') \
                          AND k.status <> 'cancelled' \
                          AND k.target_generation > j.target_generation \
                          AND k.job_id NOT LIKE 'version-switch-%') \
             FROM path_aliases a \
             JOIN snapshots s USING (workspace_id, version_id, object_id) \
             JOIN moments m ON m.workspace_id = a.workspace_id \
               AND m.moment_id = s.latest_moment_id AND m.object_id = a.object_id \
             JOIN materialization_jobs j ON j.rowid = {newest} \
             LEFT JOIN blobs tb ON tb.sha256 = s.blob_sha256 \
             LEFT JOIN binary_blobs bb ON bb.sha256 = s.binary_sha256 \
             WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND {only_seen} \
               AND j.status = 'complete' AND j.operation = 'write' \
               AND j.content_sha256 = CASE COALESCE(s.content_kind, 'text') \
                   WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END",
            newest = NEWEST_JOB_AT_ALIAS_SQL,
            only_seen = only_seen_head_sql(),
        ))
        .map_err(DomainError::sql_corrupt)?;
    let rows = stmt
        .query_map(params![ws, version], |row| {
            Ok((
                row.get::<_, String>(0)?,
                head_content(row)?,
                row.get::<_, i64>(6)?,
                row.get::<_, String>(7)?,
                row.get::<_, bool>(8)?,
                row.get::<_, i64>(9)?,
                row.get::<_, i64>(10)?,
                row.get::<_, bool>(11)?,
            ))
        })
        .map_err(DomainError::sql_corrupt)?;
    // Each candidate with its newest job's planning time.
    let mut candidates = Vec::new();
    for row in rows {
        let (
            path,
            content,
            updated_at_ms,
            job_id,
            job_in_workspace,
            generation,
            planned_at_ms,
            wrote_moment,
        ) = row.map_err(DomainError::sql_corrupt)?;
        if listed.contains(path.as_str()) {
            continue;
        }
        let Some((sha256, size)) = content else {
            continue;
        };
        // A fork copies the update time, so only the id tells this version's
        // switch job from another's.
        let switch_wrote_head = job_in_workspace
            && generation == updated_at_ms
            && job_id
                == switch_projection_job_id(
                    ws,
                    version,
                    &path,
                    MaterializationOperation::Write,
                    &sha256,
                    false,
                );
        if wrote_moment || switch_wrote_head {
            candidates.push((
                CaptureManifestSeedEntry { path, size, sha256 },
                planned_at_ms,
            ));
        }
    }
    if candidates.is_empty() {
        return Ok(Vec::new());
    }
    let holds = dohc_engine_storage::capture_file_holds::list_in(conn, ws)?;
    let holds = dohc_engine_files::PlacementHolds::from_holds(ws, &holds);
    candidates.retain(|(entry, _)| !holds.blocks(&entry.path));
    // Another spelling of the path names the same file on a disk that folds
    // case or normalization, so a job pending there, or planned there no
    // earlier than the newest job at the path, may have moved the file.
    let mut by_key = std::collections::HashMap::<String, Vec<usize>>::new();
    for (index, (entry, _)) in candidates.iter().enumerate() {
        by_key
            .entry(dohc_engine_files::floor::path_collision_key(&entry.path))
            .or_default()
            .push(index);
    }
    let mut refused = vec![false; candidates.len()];
    let mut spellings = conn
        .prepare_cached(
            "SELECT target_path, MAX(status = 'pending'), MAX(created_at_ms) \
             FROM materialization_jobs WHERE workspace_id IN (?1, '') GROUP BY target_path",
        )
        .map_err(DomainError::sql_corrupt)?;
    let rows = spellings
        .query_map(params![ws], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, bool>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })
        .map_err(DomainError::sql_corrupt)?;
    for row in rows {
        let (path, pending, planned_at_ms) = row.map_err(DomainError::sql_corrupt)?;
        let Some(indexes) = by_key.get(&dohc_engine_files::floor::path_collision_key(&path)) else {
            continue;
        };
        for &index in indexes {
            let (entry, newest_at_ms) = &candidates[index];
            if entry.path != path && (pending || planned_at_ms >= *newest_at_ms) {
                refused[index] = true;
            }
        }
    }
    Ok(candidates
        .into_iter()
        .zip(refused)
        .filter_map(|((entry, _), refused)| (!refused).then_some(entry))
        .collect())
}

/// Which Y.Doc heads [`head_on_disk_sql`] counts.
#[derive(Clone, Copy)]
enum YdocHeads {
    /// Only those with no matching producer write pending.
    Settled,
    /// Every one.
    Any,
}

/// SQL that holds when History treats head `s` at alias `a` as its bytes on
/// disk: a capture head, a Y.Doc head, or a head dohc placed itself (see
/// [`placed_head_sql`]). Capture's startup list and the disk-driven retire
/// both start from this rule, so an edit or delete made while dohc was closed
/// reaches History when its head is here. The startup list also skips a Y.Doc
/// head whose producer write is pending. At startup and before a version
/// change the capture driver also lists the heads [`last_look_candidates_in`]
/// finds when its own last look at the disk saw their bytes; this rule does
/// not count those.
fn head_on_disk_sql(ydoc: YdocHeads) -> String {
    let ydoc = match ydoc {
        YdocHeads::Any => format!("s.metadata_origin = '{YDOC_ORIGIN}'"),
        YdocHeads::Settled => format!(
            "(s.metadata_origin = '{YDOC_ORIGIN}' \
              AND NOT EXISTS (SELECT 1 FROM materialization_jobs j \
                  JOIN moments producer ON producer.workspace_id = a.workspace_id \
                   AND producer.version_id = a.version_id \
                   AND producer.object_id = a.object_id \
                   AND producer.moment_id = s.latest_moment_id \
                   AND producer.moment_order = j.target_generation \
                   AND producer.operation = 'write' \
                  WHERE j.status = 'pending' AND j.operation = 'write' \
                    AND (j.workspace_id = a.workspace_id OR j.workspace_id = '') \
                    AND j.target_path = a.path \
                    AND j.content_sha256 = CASE COALESCE(s.content_kind, 'text') \
                        WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END))"
        ),
    };
    format!(
        "(s.metadata_origin = '{CAPTURE_ORIGIN}' OR {ydoc} OR {placed})",
        placed = placed_head_sql()
    )
}

/// Job families whose completed write put a head's exact bytes at its path,
/// numbered with the order of the moment that made that head. Version-switch,
/// secret and rebuild jobs number their generations otherwise, and some
/// complete without writing, so they never show a head is on disk. A new
/// family counts only once it is added here.
const HEAD_WRITE_JOBS: [&str; 10] = [
    "authored-mat_",
    "binary-mat_",
    "merge-mat_",
    "resolve-mat_",
    "sync-mat_",
    "ydoc-mat_",
    "rollback-restore_",
    "binary-rename-0-write-mat_",
    "capture-mat_",
    OBSERVED_JOB_PREFIX,
];

/// Jobs [`record_head_observed_in_tx`] records: never run, only evidence.
const OBSERVED_JOB_PREFIX: &str = "observed-mat_";

/// SQL that holds when dohc placed head `s` at alias `a` itself: a write job
/// of [`HEAD_WRITE_JOBS`] completed there with the head's content, numbered
/// with the order of the head's latest moment, and no job there is pending or
/// newer since (a superseded job also reads complete).
fn placed_head_sql() -> String {
    let families = HEAD_WRITE_JOBS
        .map(|prefix| format!("j.job_id GLOB '{prefix}*'"))
        .join(" OR ");
    format!(
        "EXISTS (SELECT 1 FROM moments m JOIN materialization_jobs j \
           ON j.workspace_id = m.workspace_id AND j.target_path = a.path \
           AND j.status = 'complete' AND j.target_generation = m.moment_order \
         WHERE m.workspace_id = a.workspace_id AND m.moment_id = s.latest_moment_id \
           AND m.version_id = a.version_id AND m.object_id = a.object_id \
           AND j.operation = 'write' AND ({families}) \
           AND j.content_sha256 = CASE COALESCE(s.content_kind, \
               'text') WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END \
           AND NOT EXISTS (SELECT 1 FROM materialization_jobs k WHERE k.target_path = a.path \
                AND (k.workspace_id = a.workspace_id OR k.workspace_id = '') \
                AND (k.status = 'pending' OR (k.status <> 'cancelled' \
                     AND k.target_generation > j.target_generation \
                     AND k.job_id NOT LIKE 'version-switch-%'))))"
    )
}

/// Whether the head at the retired path is on disk, see [`head_on_disk_sql`].
fn head_on_disk(tx: &Connection, input: &CaptureRetire) -> Result<bool, DomainError> {
    head_on_disk_at(tx, &input.workspace_id, &input.version_id, &input.path)
}

/// Whether capture counts the head at `path`, its stored spelling, as on disk
/// (see [`head_on_disk_sql`]), so a deletion it sees there retires the head.
pub fn head_on_disk_at(
    tx: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<bool, DomainError> {
    let sql = format!(
        "SELECT EXISTS (SELECT 1 FROM path_aliases a JOIN snapshots s \
           USING (workspace_id, version_id, object_id) \
         WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3 AND {})",
        head_on_disk_sql(YdocHeads::Any)
    );
    let args = params![workspace_id, version_id, path];
    tx.query_row(&sql, args, |row| row.get(0))
        .map_err(DomainError::sql_corrupt)
}

/// SQL that holds when only a look at the disk can count head `s` at alias
/// `a` as on disk: it is neither a capture head nor a Y.Doc head, which have
/// their own rules in [`head_on_disk_sql`], and no job is pending at its path
/// in any version, so its bytes are not about to move.
fn only_seen_head_sql() -> String {
    format!(
        "s.metadata_origin NOT IN ('{CAPTURE_ORIGIN}', '{YDOC_ORIGIN}') \
         AND NOT EXISTS (SELECT 1 FROM materialization_jobs p \
             WHERE p.workspace_id IN (a.workspace_id, '') AND p.target_path = a.path \
               AND p.status = 'pending')"
    )
}

/// SQL for the rowid of the newest job at alias `a`'s path, the one planned
/// last.
const NEWEST_JOB_AT_ALIAS_SQL: &str = "(SELECT n.rowid FROM materialization_jobs n \
     WHERE n.workspace_id IN (a.workspace_id, '') AND n.target_path = a.path \
     ORDER BY n.created_at_ms DESC, n.rowid DESC LIMIT 1)";

/// Record that dohc saw the head at `path` on disk holding `observed_sha256`,
/// so [`head_on_disk_sql`] counts it until a job at the path is pending or
/// newer. The caller read those bytes where the disk stores that path's file
/// (`dohc_engine_files::folder_names::stored_at`). Records nothing, and returns
/// false, unless the head is in the active version (the one on disk), still
/// holds those bytes, and only this rule could count it: capture and Y.Doc
/// heads have their own, a pending job or capture hold means the bytes may
/// move, and a newer conflict stays the newest job there for the readers that
/// show it.
pub fn record_head_observed_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    observed_sha256: &str,
    now_ms: i64,
) -> Result<bool, DomainError> {
    if !super::version_is_active(tx, workspace_id, version_id)? {
        return Ok(false);
    }
    let head: Option<(String, i64)> = tx
        .query_row(
            &format!(
                "SELECT m.moment_id, m.moment_order FROM path_aliases a \
                 JOIN snapshots s USING (workspace_id, version_id, object_id) \
                 JOIN moments m ON m.workspace_id = a.workspace_id \
                  AND m.moment_id = s.latest_moment_id \
                 WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3 \
                   AND {only_seen} \
                   AND CASE COALESCE(s.content_kind, 'text') \
                       WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END = ?4 \
                   AND NOT EXISTS (SELECT 1 FROM capture_file_holds h \
                       WHERE h.workspace_id = ?1 AND h.path = ?3) \
                   AND COALESCE((SELECT j.status FROM materialization_jobs j \
                       WHERE j.rowid = {newest}), '') <> 'conflict'",
                only_seen = only_seen_head_sql(),
                newest = NEWEST_JOB_AT_ALIAS_SQL,
            ),
            params![workspace_id, version_id, path, observed_sha256],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    let Some((moment_id, moment_order)) = head else {
        return Ok(false);
    };
    // Job ids span workspaces; moment ids do not.
    let identity = format!("{workspace_id}\0{moment_id}");
    dohc_engine_storage::record_completed_job(
        tx,
        &MaterializationJobSpec {
            job_id: format!("{OBSERVED_JOB_PREFIX}{}", hex_sha256(identity.as_bytes())),
            workspace_id: workspace_id.to_owned(),
            target_path: path.to_owned(),
            content_sha256: observed_sha256.to_owned(),
            preimage: Preimage::Present(observed_sha256.to_owned()),
            target_generation: moment_order,
            now_ms,
        },
    )?;
    Ok(true)
}

/// The id of a version switch's job that projects `content_sha256` to `path`
/// for `version_id`. The id is the only place a switch job names its version.
pub fn switch_projection_job_id(
    workspace_id: &str,
    version_id: &str,
    path: &str,
    operation: MaterializationOperation,
    content_sha256: &str,
    secret: bool,
) -> String {
    let operation = match operation {
        MaterializationOperation::Write => "write",
        MaterializationOperation::Delete => "delete",
    };
    let identity = format!(
        "{workspace_id}\0{version_id}\0{path}\0{operation}\0{content_sha256}\0{}",
        if secret { "secret" } else { "plain" }
    );
    let prefix = if secret {
        "version-switch-secret-mat_"
    } else {
        "version-switch-mat_"
    };
    format!("{prefix}{}", hex_sha256(identity.as_bytes()))
}

/// The `(path, sha256)` pairs that `version`'s plaintext switch has yet to
/// write where no file was. Another version's pending write at the same path
/// does not count. With `only_path`, the read stays narrow while a large
/// switch waits.
fn unwritten_switch_writes(
    conn: &Connection,
    workspace: &str,
    version: &str,
    only_path: Option<&str>,
) -> Result<std::collections::HashSet<(String, String)>, DomainError> {
    let mut stmt = conn
        .prepare_cached(&format!(
            "SELECT job_id, target_path, content_sha256 FROM materialization_jobs \
             WHERE workspace_id IN (?1, '') AND status = 'pending' AND operation = 'write' \
               AND preimage_present = 0 AND job_id GLOB 'version-switch-mat_*' {at_path}",
            at_path = if only_path.is_some() {
                "AND target_path = ?2"
            } else {
                ""
            },
        ))
        .map_err(DomainError::sql_corrupt)?;
    let mut rows = match only_path {
        Some(path) => stmt.query(params![workspace, path]),
        None => stmt.query(params![workspace]),
    }
    .map_err(DomainError::sql_corrupt)?;
    let mut writes = std::collections::HashSet::new();
    while let Some(row) = rows.next().map_err(DomainError::sql_corrupt)? {
        let job: String = row.get(0).map_err(DomainError::sql_corrupt)?;
        let path: String = row.get(1).map_err(DomainError::sql_corrupt)?;
        let sha: String = row.get(2).map_err(DomainError::sql_corrupt)?;
        if job
            == switch_projection_job_id(
                workspace,
                version,
                &path,
                MaterializationOperation::Write,
                &sha,
                false,
            )
        {
            writes.insert((path, sha));
        }
    }
    Ok(writes)
}

fn reconstruct_capture_binary(
    conn: &Connection,
    workspace_id: &str,
    moment_order: i64,
) -> Result<CaptureIngestBinaryResult, DomainError> {
    let moment =
        moment_by_order(conn, workspace_id, moment_order)?.ok_or(DomainError::StateCorrupt {
            reason: "deduped capture has no moment",
        })?;
    if moment.after_content_kind != "binary" {
        return Err(DomainError::StateCorrupt {
            reason: "deduped binary capture points at non-binary content",
        });
    }
    let binary_sha256 = moment
        .after_binary_sha256
        .clone()
        .ok_or(DomainError::StateCorrupt {
            reason: "deduped binary capture moment has no binary blob",
        })?;
    Ok(CaptureIngestBinaryResult {
        pending_placement: false,
        released_capture_hold: false,
        object_id: moment.object_id,
        moment_id: moment.moment_id,
        moment_order: moment.moment_order,
        binary_sha256,
        deduped: true,
    })
}

/// Persist text and history inside a caller-owned compound transaction.
///
/// Validates and normalizes the input, then handles request replay, matching
/// existing moments, and persistence. A new path requires an object id not already
/// present in the workspace.
/// The returned snapshot owns its text even when the input borrows it.
///
/// This is a trusted composition entry point: it accepts the supplied origin.
/// Use [`validate_write_input`] when accepting ordinary caller-supplied writes.
/// The caller owns related conflict, search indexing, journal, and materialization work.
/// Roll back the enclosing transaction or savepoint on error.
pub fn write_text_in_tx(
    tx: &Transaction<'_>,
    input: &WriteText,
) -> Result<WriteResult, DomainError> {
    let input = normalized_write_input(input.into())?;
    write_normalized_text_in_tx(tx, input, ObjectReuse::Refuse, None, None, None, false)
}

/// Bring a deleted text object back under its own object ID, inside the
/// caller's transaction. No alias or snapshot may bind the object in
/// `input.version_id`. Otherwise this is [`write_text_in_tx`].
pub(crate) fn write_revived_text_in_tx(
    tx: &Transaction<'_>,
    input: &WriteText,
) -> Result<WriteResult, DomainError> {
    let input = normalized_write_input(input.into())?;
    write_normalized_text_in_tx(tx, input, ObjectReuse::Dormant, None, None, None, false)
}

pub fn write_published_text_in_tx(
    tx: &Transaction<'_>,
    input: &WriteText,
    conditions: &str,
) -> Result<WriteResult, DomainError> {
    let input = normalized_write_input(input.into())?;
    write_normalized_text_in_tx(
        tx,
        input,
        ObjectReuse::Refuse,
        None,
        None,
        Some(conditions),
        false,
    )
}

/// Copy a stored text preimage forward without changing its object identity.
pub fn write_history_text_in_tx(
    tx: &Transaction<'_>,
    input: &WriteText,
    restore_before_moment_id: &str,
) -> Result<WriteResult, DomainError> {
    write_published_history_text_in_tx(tx, input, restore_before_moment_id, None)
}

pub fn write_published_history_text_in_tx(
    tx: &Transaction<'_>,
    input: &WriteText,
    restore_before_moment_id: &str,
    conditions: Option<&str>,
) -> Result<WriteResult, DomainError> {
    validate_moment_id(restore_before_moment_id)?;
    let source = get_moment(tx, &input.workspace_id, restore_before_moment_id)?.ok_or(
        DomainError::InvalidInput {
            reason: "history moment is unavailable",
        },
    )?;
    let normalized = normalized_write_input(input.into())?;
    if source.version_id != input.version_id
        || source.path != normalized.path
        || source.operation == MomentOp::Rename
        || source.sync_record_only
        || !source.before_present
        || source.before_content_kind != "text"
        || source.before_blob_sha256.as_deref() != Some(text_blob_sha256(&input.text).as_str())
        || input.metadata_origin != "restore"
    {
        return Err(DomainError::InvalidInput {
            reason: "history restore does not match its preimage",
        });
    }
    let mut normalized = normalized;
    normalized.object_id = &source.object_id;
    let result = write_normalized_text_in_tx(
        tx,
        normalized,
        ObjectReuse::Refuse,
        Some(&source),
        None,
        conditions,
        false,
    )?;
    super::clear_capture_recovery_in(tx, &input.workspace_id, restore_before_moment_id)?;
    Ok(result)
}

/// Persist a text projection inside the caller's transaction.
///
/// Accepts [`ProjectedWriteText`] or a borrowed [`WriteText`]. For a new path,
/// an existing object row is allowed only when no alias or snapshot binds it in
/// the workspace. This supports the object preallocated for a live Y.Doc seed.
///
/// Uses the same validation, replay, hydration, and persistence as ordinary text
/// writes. For a new write, an owned document body moves into the result.
/// Runtime and sync own Y.Doc persistence, related effects, and disk work.
/// This trusted entry point accepts the supplied origin, as [`write_text_in_tx`] does.
/// Roll back the enclosing transaction or savepoint on error.
pub fn write_projected_text_in_tx<'a>(
    tx: &Transaction<'_>,
    input: impl Into<ProjectedWriteText<'a>>,
) -> Result<WriteResult, DomainError> {
    // ObjectReuse::Preallocated: the live Y.Doc seed pre-creates the
    // file_objects row (FK parent for the marker) before any snapshot or
    // alias exists — the settle that follows is binding its own object,
    // not colliding with another.
    let input = normalized_write_input(input.into())?;
    write_normalized_text_in_tx(
        tx,
        input,
        ObjectReuse::Preallocated,
        None,
        None,
        None,
        false,
    )
}

/// Persist a replicated Y.Doc text projection inside the caller's transaction.
/// Local archive state must not block inbound replication from updating a version's history.
pub fn write_replicated_projected_text_in_tx<'a>(
    tx: &Transaction<'_>,
    input: impl Into<ProjectedWriteText<'a>>,
) -> Result<WriteResult, DomainError> {
    let input = normalized_write_input(input.into())?;
    write_normalized_text_in_tx(tx, input, ObjectReuse::Preallocated, None, None, None, true)
}

/// Which existing object ID a write to a path with no alias may bind.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ObjectReuse {
    /// An existing object ID is refused.
    Refuse,
    /// One that no alias or snapshot binds anywhere in the workspace.
    Preallocated,
    /// One that no alias or snapshot binds in the written version.
    Dormant,
}

fn write_normalized_text_in_tx(
    tx: &Transaction<'_>,
    input: ProjectedWriteText<'_>,
    reuse: ObjectReuse,
    history_source: Option<&MomentRecord>,
    prepared: Option<PreparedTextWrite>,
    conditions: Option<&str>,
    replicated: bool,
) -> Result<WriteResult, DomainError> {
    let ws = input.workspace_id;
    if prepared.is_none() && !replicated {
        require_writable_version(tx, ws, input.version_id, input.metadata_origin)?;
    }

    let blob = prepared
        .as_ref()
        .map(|prepared| prepared.content_sha256.clone())
        .unwrap_or_else(|| text_blob_sha256(&input.text));
    let (author_kind, author_json) = hash_author_fields(input.author_json);
    let (summary_kind, summary) = hash_optional_text_fields(input.metadata_summary);
    let (correlation_kind, correlation_id) =
        hash_optional_text_fields(input.metadata_correlation_id);
    let payload_hash = hash_request_fields(
        input.request_id,
        &[
            input.version_id.as_bytes(),
            input.path.as_bytes(),
            input.text.as_bytes(),
            input.moment_id.as_bytes(),
            input.object_id.as_bytes(),
            input.metadata_origin.as_bytes(),
            summary_kind,
            summary,
            correlation_kind,
            correlation_id,
            author_kind,
            author_json,
        ],
    );
    let payload_hash = if let Some(conditions) = conditions {
        hash_fields(&[
            payload_hash.as_bytes(),
            ws.as_bytes(),
            conditions.as_bytes(),
        ])
    } else {
        payload_hash
    };
    let payload_hash = if let Some(source) = history_source {
        hash_request_fields(
            input.request_id,
            &[payload_hash.as_bytes(), source.moment_id.as_bytes()],
        )
    } else {
        payload_hash
    };
    if let Some(request_id) = input.request_id
        && let Some(recorded) = lookup_request(tx, request_id)?
    {
        if recorded.payload_hash != payload_hash {
            return Err(DomainError::IdempotencyKeyReuseMismatch);
        }
        return reconstruct_write(tx, input.workspace_id, input.moment_id);
    }
    if moment_exists(tx, ws, input.moment_id)? {
        let Some(existing) = get_moment(tx, ws, input.moment_id)? else {
            // Text and protected history share one workspace-wide moment-id
            // namespace, while `get_moment` resolves only plaintext history.
            return Err(DomainError::DuplicateMomentId);
        };
        let exact = existing.version_id == input.version_id
            && existing.path == input.path.as_ref()
            && existing.operation == MomentOp::Write
            && existing.after_content_kind == "text"
            && existing.after_blob_sha256.as_deref() == Some(blob.as_str())
            && existing.metadata_origin == input.metadata_origin
            && existing.metadata_summary.as_deref() == input.metadata_summary
            && existing.metadata_correlation_id.as_deref() == input.metadata_correlation_id
            && existing.author_json.as_deref() == input.author_json;
        if exact && conditions.is_none() {
            return write_result_from_moment(tx, ws, existing, true);
        }
        // The oracle's contract: a caller-supplied moment id reused with
        // different content is duplicate-moment-id (the exact-match arm above
        // is the idempotent replay; only requestId reuse maps to mismatch).
        return Err(DomainError::DuplicateMomentId);
    }

    let prepared = match prepared {
        Some(prepared) => prepared,
        None => {
            let existing_object = alias_object_id(tx, ws, input.version_id, &input.path)?;
            if history_source.is_some()
                && existing_object
                    .as_deref()
                    .is_some_and(|id| id != input.object_id)
            {
                return Err(DomainError::InvalidInput {
                    reason: "history restore path belongs to another object",
                });
            }
            let before = match &existing_object {
                Some(object_id) => get_snapshot(tx, ws, input.version_id, object_id)?,
                None => {
                    if input.object_id.is_empty() {
                        return Err(DomainError::InvalidInput {
                            reason: "object_id must not be empty for a new path",
                        });
                    }
                    if object_exists(tx, ws, input.object_id)? {
                        let bare_preallocation = reuse == ObjectReuse::Preallocated
                            && !object_has_any_binding(tx, ws, input.object_id)?;
                        let dormant_history_object = (history_source.is_some() || reuse == ObjectReuse::Dormant ||
                            (input.metadata_origin == "sync" && crate::received_object_token(input.object_id)))
                            && !tx.query_row(
                                "SELECT EXISTS (SELECT 1 FROM path_aliases WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3) OR EXISTS (SELECT 1 FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
                                params![ws, input.version_id, input.object_id], |row| row.get::<_, bool>(0),
                            ).map_err(DomainError::sql_corrupt)?;
                        if dormant_history_object && history_source.is_some() {
                            crate::synced_deletion::refuse_synced_deletion_revival(
                                tx,
                                ws,
                                input.version_id,
                                input.object_id,
                                None,
                            )?;
                        }
                        if !bare_preallocation && !dormant_history_object {
                            return Err(DomainError::InvalidInput {
                                reason: "object_id is already bound to another object",
                            });
                        }
                    }
                    None
                }
            };
            let is_new_object = existing_object.is_none();
            PreparedTextWrite {
                object_id: existing_object.unwrap_or_else(|| input.object_id.to_owned()),
                before,
                moment_order: next_moment_order(tx)?,
                content_sha256: blob.clone(),
                bind_object: is_new_object,
                bind_alias: true,
                known_object: None,
            }
        }
    };
    let PreparedTextWrite {
        object_id,
        before,
        moment_order,
        content_sha256: _,
        bind_object,
        bind_alias,
        known_object,
    } = prepared;
    let before_blob = before.as_ref().and_then(|s| s.blob_sha256.clone());
    let before_content_kind = before
        .as_ref()
        .map_or_else(|| "text".to_owned(), |s| s.content_kind.clone());
    let before_binary_sha256 = before.as_ref().and_then(|s| s.binary_sha256.clone());
    let before_latest_moment_id = before.as_ref().map(|s| s.latest_moment_id.clone());

    if bind_object {
        // OR IGNORE: the preallocated-object path (live Y.Doc seed) already
        // holds this row; every other new-object path inserts fresh.
        tx.execute(
            "INSERT OR IGNORE INTO file_objects (workspace_id, object_id, created_at_ms)              VALUES (?1, ?2, ?3)",
            params![input.workspace_id, object_id, input.now_ms],
        )
        .map_err(DomainError::sql_persist)?;
    }
    #[cfg(feature = "fault-injection")]
    let blob_phase = dohc_engine_storage::capture_phase::Measure::new("blob_SQL");
    let blob_inserted = text::insert(
        tx,
        &(blob),
        input.text.len() as i64,
        input.text.as_ref(),
        true,
    )
    .map_err(DomainError::sql_persist)?
        != 0;
    #[cfg(feature = "fault-injection")]
    drop(blob_phase);
    if bind_alias {
        #[cfg(feature = "fault-injection")]
        let _alias_phase =
            dohc_engine_storage::capture_phase::Measure::new("alias_SQL_including_triggers");
        tx.execute(
            "INSERT OR IGNORE INTO path_aliases (workspace_id, version_id, path, object_id) \
             VALUES (?1, ?2, ?3, ?4)",
            params![
                input.workspace_id,
                input.version_id,
                input.path.as_ref(),
                object_id
            ],
        )
        .map_err(DomainError::sql_persist)?;
    }
    #[cfg(feature = "fault-injection")]
    let moment_phase = dohc_engine_storage::capture_phase::Measure::new("moment_SQL");
    tx.execute(
        "INSERT INTO moments \
         (workspace_id, moment_order, moment_id, version_id, object_id, path, recorded_at_ms, \
           operation, after_blob_sha256, before_present, before_blob_sha256, \
           before_latest_moment_id, metadata_origin, metadata_summary, \
           metadata_correlation_id, author_json, sync_record_only, \
           after_content_kind, after_binary_sha256, before_content_kind, before_binary_sha256, \
           payload_before_path, payload_before_content_kind, payload_before_blob_sha256, \
           payload_after_path, payload_after_content_kind, \
           payload_after_blob_sha256) \
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'write', ?8, ?9, ?10, ?11, ?12, \
                  ?13, ?14, ?15, NULL, 'text', NULL, ?16, ?17, \
                  CASE WHEN ?9 = 2 THEN ?6 END, CASE WHEN ?9 = 2 THEN ?16 END, \
                  CASE ?16 WHEN 'binary' THEN ?17 ELSE ?10 END, ?6, 'text', ?8)",
        params![
            input.workspace_id,
            moment_order,
            input.moment_id,
            input.version_id,
            object_id,
            input.path.as_ref(),
            input.now_ms,
            blob,
            if before.is_some() { 2 } else { 1 },
            before_blob,
            before_latest_moment_id,
            input.metadata_origin,
            input.metadata_summary,
            input.metadata_correlation_id,
            input.author_json,
            before_content_kind,
            before_binary_sha256,
        ],
    )
    .map_err(DomainError::sql_persist)?;
    #[cfg(feature = "fault-injection")]
    drop(moment_phase);
    crate::collections::index_historical_record_owner_moment_in_tx(tx, ws, moment_order)?;
    #[cfg(feature = "fault-injection")]
    let snapshot_phase =
        dohc_engine_storage::capture_phase::Measure::new("snapshot_SQL_including_triggers");
    tx.prepare_cached(
        "INSERT INTO snapshots \
         (workspace_id, version_id, object_id, path, blob_sha256, updated_at_ms, \
           latest_moment_id, metadata_origin, metadata_summary, \
           metadata_correlation_id, content_kind, binary_sha256) \
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'text', NULL) \
         ON CONFLICT(workspace_id, version_id, object_id) DO UPDATE SET \
           path = excluded.path, blob_sha256 = excluded.blob_sha256, \
           updated_at_ms = excluded.updated_at_ms, latest_moment_id = excluded.latest_moment_id, \
           metadata_origin = excluded.metadata_origin, \
           metadata_summary = excluded.metadata_summary, \
           metadata_correlation_id = excluded.metadata_correlation_id, \
           content_kind = excluded.content_kind, \
           binary_sha256 = excluded.binary_sha256",
    )
    .map_err(DomainError::sql_persist)?
    .execute(params![
        input.workspace_id,
        input.version_id,
        object_id,
        input.path.as_ref(),
        blob,
        input.now_ms,
        input.moment_id,
        input.metadata_origin,
        input.metadata_summary,
        input.metadata_correlation_id,
    ])
    .map_err(DomainError::sql_persist)?;
    #[cfg(feature = "fault-injection")]
    drop(snapshot_phase);
    record_request(
        tx,
        input.request_id,
        &payload_hash,
        moment_order,
        input.now_ms,
        "versioned",
    )?;

    // A reused content-addressed row may be corrupt. Preserve the hydration
    // check that the prepared fast path replaces unless this write inserted
    // the blob and therefore established its text and recorded byte length.
    let read_back = !blob_inserted || known_object.is_none();

    let result_path = input.path.into_owned();
    let result_text = input.text.into_owned();
    let (object, moment) = if read_back {
        let object = get_file_object(tx, input.workspace_id, &object_id)?.ok_or(
            DomainError::StateCorrupt {
                reason: "written snapshot points at a missing object",
            },
        )?;
        let moment = get_moment(tx, input.workspace_id, input.moment_id)?.ok_or(
            DomainError::StateCorrupt {
                reason: "moment vanished within its own write transaction",
            },
        )?;
        (object, moment)
    } else {
        let object = known_object.ok_or(DomainError::StateCorrupt {
            reason: "prepared capture result is missing its known object",
        })?;
        let byte_length = result_text.len() as i64;
        let after_text =
            (result_text.len() <= MOMENT_TEXT_HYDRATION_CAP_BYTES).then(|| result_text.clone());
        let moment = MomentRecord {
            moment_order,
            moment_id: input.moment_id.to_owned(),
            version_id: input.version_id.to_owned(),
            object_id: object_id.clone(),
            path: result_path.clone(),
            recorded_at_ms: input.now_ms,
            operation: MomentOp::Write,
            after_content_kind: "text".to_owned(),
            after_blob_sha256: Some(blob.clone()),
            after_binary_sha256: None,
            before_present: false,
            before_blob_sha256: None,
            before_content_kind: "text".to_owned(),
            before_binary_sha256: None,
            before_latest_moment_id: None,
            metadata_origin: input.metadata_origin.to_owned(),
            metadata_summary: input.metadata_summary.map(str::to_owned),
            metadata_correlation_id: input.metadata_correlation_id.map(str::to_owned),
            author_json: input.author_json.map(str::to_owned),
            sync_record_only: false,
            after_text,
            after_byte_length: Some(byte_length),
            before_text: None,
            before_byte_length: None,
            before_path: None,
        };
        (object, moment)
    };
    Ok(WriteResult {
        pending_placement: false,
        released_capture_hold: false,
        object,
        snapshot: TextSnapshot {
            workspace_id: input.workspace_id.to_owned(),
            version_id: input.version_id.to_owned(),
            object_id: object_id.clone(),
            path: result_path,
            text: result_text,
            blob_sha256: blob.clone(),
            updated_at_ms: input.now_ms,
            latest_moment_id: input.moment_id.to_owned(),
            metadata_origin: input.metadata_origin.to_owned(),
            metadata_summary: input.metadata_summary.map(str::to_owned),
            metadata_correlation_id: input.metadata_correlation_id.map(str::to_owned),
        },
        moment,
        deduped: false,
        automation_claims: Vec::new(),
        added_record: false,
    })
}

fn reconstruct_write(
    conn: &Connection,
    workspace_id: &str,
    moment_id: &str,
) -> Result<WriteResult, DomainError> {
    let moment = get_moment(conn, workspace_id, moment_id)?.ok_or(DomainError::StateCorrupt {
        reason: "deduped write has no moment",
    })?;
    write_result_from_moment(conn, workspace_id, moment, true)
}

/// The one locked implementation of autonomous capture's object/alias
/// resolution, shared by the text and binary primitives so the length-framed,
/// security-sensitive id scheme can never silently diverge between them:
/// reuse a live alias; else derive the framed object id and reuse it only when
/// it has no live alias anywhere; else mint an order-disambiguated id, with
/// that reserved order returned so the caller can pin it against the moment
/// the write actually persists. A freshly inserted object record is returned
/// too, so capture does not have to read back state it just established.
/// Capture overwrites a head another route wrote (an API write, replication,
/// a live document's settle) only when it saw the change on disk. The ingest
/// checks that before admission as well as after: an ingest that cannot write
/// needs no admission, so a live session holding such a head does not turn
/// it into a refused capture.
fn refuse_unclaimable_head(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    existing_alias: Option<&str>,
    metadata_origin: &str,
    claim_foreign_head: bool,
) -> Result<(), DomainError> {
    let Some(object_id) = existing_alias else {
        return Ok(());
    };
    if claim_foreign_head {
        return Ok(());
    }
    match get_snapshot_meta(tx, workspace_id, version_id, object_id)? {
        Some(head) if head.metadata_origin != metadata_origin => Err(DomainError::CaptureNotOwned),
        _ => Ok(()),
    }
}

/// Whether the path's object is a recovered Y.Doc copy that repair can move and
/// whose write the materializer refused: the head is still the recovery moment
/// with its text, that moment carries the local-recovery correlation or a
/// recovery decision names it, and the `sync` write job for exactly that
/// moment, path, generation and content expected the path absent and is
/// `conflict`. Such a head was never on disk, so the
/// file at its path is another program's. Capture records it on first sight,
/// and `repair_conflicted_ydoc_recoveries` then moves the copy to the next
/// free name. A placed, pending, replaced, renamed or deleted copy fails this
/// test and keeps the ordinary first-sight refusal.
pub(super) fn refused_recovery_occupies(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    existing_alias: Option<&str>,
    path: &str,
) -> Result<bool, DomainError> {
    let Some(object_id) = existing_alias else {
        return Ok(false);
    };
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM snapshots AS snapshot \
           JOIN moments AS moment \
             ON moment.workspace_id = snapshot.workspace_id \
            AND moment.moment_id = snapshot.latest_moment_id \
           JOIN materialization_jobs AS job \
             ON job.job_id = 'sync-mat_' || moment.moment_id \
          WHERE snapshot.workspace_id = ?1 AND snapshot.version_id = ?2 \
            AND snapshot.object_id = ?3 AND snapshot.path = ?4 \
            AND snapshot.content_kind = 'text' \
            AND moment.version_id = snapshot.version_id \
            AND moment.object_id = snapshot.object_id \
            AND moment.path = snapshot.path \
            AND moment.after_blob_sha256 = snapshot.blob_sha256 \
            AND ((snapshot.metadata_origin = 'ydoc' \
                  AND moment.metadata_correlation_id GLOB 'ydoc-local-recovery:*') \
              OR (snapshot.metadata_origin = 'sync' \
                  AND EXISTS(SELECT 1 FROM ydoc_recovery_decisions AS decision \
                              WHERE decision.workspace_id = moment.workspace_id \
                                AND decision.recovery_moment_id = moment.moment_id))) \
            AND job.workspace_id = ?1 AND job.target_path = snapshot.path \
            AND job.operation = 'write' AND job.status = 'conflict' \
            AND job.preimage_present = 0 \
            AND job.content_sha256 = snapshot.blob_sha256 \
            AND job.target_generation = moment.moment_order)",
        params![workspace_id, version_id, object_id, path],
        |row| row.get(0),
    )
    .map_err(DomainError::sql_corrupt)
}

/// Whether bytes first seen at `path` are an edit made after dohc placed the
/// head there: dohc's own record shows that head on disk (see
/// [`placed_head_sql`]) and the store holds the new bytes nowhere. Another
/// program can save a file before capture first looks at the path dohc just
/// moved or wrote it to. Bytes the store does hold may be older ones, read
/// before dohc wrote this head, so they keep the ordinary first-sight refusal.
fn edited_since_placed(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    existing_alias: Option<&str>,
    path: &str,
    sha256: &str,
) -> Result<bool, DomainError> {
    if existing_alias.is_none() || dohc_engine_storage::holds_content(tx, sha256)? {
        return Ok(false);
    }
    let sql = format!(
        "SELECT EXISTS (SELECT 1 FROM path_aliases a JOIN snapshots s \
           USING (workspace_id, version_id, object_id) \
         WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3 AND {})",
        placed_head_sql()
    );
    tx.query_row(&sql, params![workspace_id, version_id, path], |row| {
        row.get(0)
    })
    .map_err(DomainError::sql_corrupt)
}

/// Give a refused observation the same object identity as first-sight capture.
/// This records only the alias and object, without a snapshot or moment.
pub fn ensure_capture_object_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    now_ms: i64,
) -> Result<String, DomainError> {
    let alias = alias_object_id(tx, workspace_id, version_id, path)?;
    resolve_capture_object(
        tx,
        workspace_id,
        version_id,
        path,
        now_ms,
        alias,
        false,
        None,
    )
    .map(|resolved| resolved.object_id)
}

#[allow(clippy::too_many_arguments)]
fn resolve_capture_object(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    now_ms: i64,
    existing_alias: Option<String>,
    track_large: bool,
    batch: Option<&mut CaptureIngestBatchContext>,
) -> Result<ResolvedCaptureObject, DomainError> {
    let mut reserved_moment_order = None;
    let mut known_object = None;
    let object_id = match existing_alias {
        Some(object_id) => object_id,
        None => {
            let derived_object_id = if track_large {
                derive_large_object_id(workspace_id, version_id, path, None)
            } else {
                derive_capture_object_id(workspace_id, version_id, path)
            };
            let inserted = tx
                .execute(
                    "INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                     VALUES (?1, ?2, ?3) \
                     ON CONFLICT (workspace_id, object_id) DO NOTHING",
                    params![workspace_id, derived_object_id, now_ms],
                )
                .map_err(DomainError::sql_persist)?
                != 0;
            let object_id = if inserted {
                known_object = Some(FileObjectRecord {
                    workspace_id: workspace_id.to_owned(),
                    object_id: derived_object_id.clone(),
                    created_at_ms: now_ms,
                });
                derived_object_id
            } else if !object_has_live_alias(tx, workspace_id, &derived_object_id)? {
                derived_object_id
            } else {
                let next_order = match batch {
                    Some(batch) => batch.proposed_moment_order(tx)?,
                    None => next_moment_order(tx)?,
                };
                let disambiguated_object_id = if track_large {
                    derive_large_object_id(workspace_id, version_id, path, Some(next_order))
                } else {
                    derive_disambiguated_capture_object_id(
                        workspace_id,
                        version_id,
                        path,
                        next_order,
                    )
                };
                tx.execute(
                    "INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                     VALUES (?1, ?2, ?3)",
                    params![workspace_id, disambiguated_object_id, now_ms],
                )
                .map_err(DomainError::sql_persist)?;
                known_object = Some(FileObjectRecord {
                    workspace_id: workspace_id.to_owned(),
                    object_id: disambiguated_object_id.clone(),
                    created_at_ms: now_ms,
                });
                reserved_moment_order = Some(next_order);
                disambiguated_object_id
            };
            #[cfg(feature = "fault-injection")]
            let _alias_phase =
                dohc_engine_storage::capture_phase::Measure::new("alias_SQL_including_triggers");
            tx.prepare_cached(
                "INSERT INTO path_aliases (workspace_id, version_id, path, object_id) \
                 VALUES (?1, ?2, ?3, ?4)",
            )
            .map_err(DomainError::sql_persist)?
            .execute(params![workspace_id, version_id, path, object_id])
            .map_err(DomainError::sql_persist)?;
            object_id
        }
    };
    Ok(ResolvedCaptureObject {
        object_id,
        reserved_moment_order,
        known_object,
    })
}

fn reconstruct_capture_write(
    conn: &Connection,
    workspace_id: &str,
    moment_order: i64,
    text: &str,
) -> Result<WriteResult, DomainError> {
    let moment =
        moment_by_order(conn, workspace_id, moment_order)?.ok_or(DomainError::StateCorrupt {
            reason: "deduped capture has no moment",
        })?;
    capture_result_for_moment(conn, workspace_id, moment, text)
}

fn write_result_for_existing_head(
    conn: &Connection,
    snapshot: &SnapshotRecord,
    text: &str,
) -> Result<WriteResult, DomainError> {
    let moment = get_moment(conn, &snapshot.workspace_id, &snapshot.latest_moment_id)?.ok_or(
        DomainError::StateCorrupt {
            reason: "snapshot points at a missing moment",
        },
    )?;
    capture_result_for_moment(conn, &snapshot.workspace_id, moment, text)
}

/// The sha256 of a head's bytes, whether it stores them as text or binary.
fn head_sha256(head: &SnapshotRecord) -> Option<&str> {
    match head.content_kind.as_str() {
        "text" => head.blob_sha256.as_deref(),
        "binary" => head.binary_sha256.as_deref(),
        _ => None,
    }
}

/// Text capture's result for a head that already holds `text`. A file recorded
/// as binary before code files were stored as text keeps its binary
/// head, so its result pairs the captured text with that head's moment.
fn capture_result_for_moment(
    conn: &Connection,
    workspace_id: &str,
    moment: MomentRecord,
    text: &str,
) -> Result<WriteResult, DomainError> {
    if moment.after_content_kind != "binary" {
        return write_result_from_moment(conn, workspace_id, moment, true);
    }
    let sha256 = text_blob_sha256(text);
    if moment.after_binary_sha256.as_deref() != Some(sha256.as_str()) {
        return Err(DomainError::StateCorrupt {
            reason: "deduped text capture points at other binary content",
        });
    }
    write_result_with_text(conn, workspace_id, moment, text.to_owned(), sha256, true)
}

fn reconstruct_capture_delete(
    conn: &Connection,
    workspace_id: &str,
    moment_order: i64,
) -> Result<DeleteResult, DomainError> {
    let moment =
        moment_by_order(conn, workspace_id, moment_order)?.ok_or(DomainError::StateCorrupt {
            reason: "deduped capture retire has no moment",
        })?;
    delete_result_from_moment(conn, workspace_id, moment, true)
}

fn validate_text(text: &str) -> Result<(), DomainError> {
    if text.len() > MAX_TEXT_BYTES {
        return Err(DomainError::PayloadTooLarge {
            constraint: "MAX_TEXT_BYTES",
            limit_bytes: MAX_TEXT_BYTES,
            observed_bytes: text.len(),
        });
    }
    Ok(())
}

/// Whether an object owns any binding (a path alias in any version or a
/// snapshot row). A bare row with none is a Y.Doc seed preallocation.
fn object_has_any_binding(
    tx: &Transaction<'_>,
    workspace_id: &str,
    object_id: &str,
) -> Result<bool, DomainError> {
    let bound: Option<i64> = tx
        .query_row(
            "SELECT 1 WHERE EXISTS (SELECT 1 FROM path_aliases WHERE workspace_id = ?1 AND object_id = ?2)              OR EXISTS (SELECT 1 FROM snapshots WHERE workspace_id = ?1 AND object_id = ?2)",
            params![workspace_id, object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(bound.is_some())
}

fn object_exists(
    conn: &Connection,
    workspace_id: &str,
    object_id: &str,
) -> Result<bool, DomainError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM file_objects WHERE workspace_id = ?1 AND object_id = ?2",
            params![workspace_id, object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(found.is_some())
}

/// Whether capture would record the file at `path` as a tracked large file.
pub fn captures_large_file(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<bool, DomainError> {
    use dohc_engine_storage::{has_large_file_tables, is_deleted_large_file, is_large_file};
    if !has_large_file_tables(conn)? {
        return Ok(false);
    }
    if let Some(object_id) = alias_object_id(conn, workspace_id, version_id, path)? {
        return Ok(is_large_file(conn, workspace_id, &object_id)?);
    }
    // A deleted file that came back. Where disks ignore case, a name that
    // changed only in case is the same file, and capture may delete the old
    // spelling first. Disks disagree about other letters, and a wrong match
    // would take in another file.
    let ignores_case = cfg!(any(windows, target_os = "macos"));
    Ok(is_deleted_large_file(
        conn,
        workspace_id,
        version_id,
        path,
        ignores_case,
    )?)
}

pub const LARGE_FILE_REPLACES_SYNCED: &str = "a large file cannot replace a file that syncs";

/// Refuse to track a file that History already has untracked. Sync may have
/// sent its versions, and a tracked file stays on this computer.
pub(crate) fn refuse_tracking_recorded_file(
    conn: &Connection,
    workspace_id: &str,
    object_id: Option<&str>,
) -> Result<(), DomainError> {
    if let Some(object_id) = object_id
        && !dohc_engine_storage::is_large_file(conn, workspace_id, object_id)?
    {
        return Err(DomainError::InvalidInput {
            reason: LARGE_FILE_REPLACES_SYNCED,
        });
    }
    Ok(())
}

/// Whether `path` would give a tracked file a text file's name. Edits to text
/// sync, and a tracked file stays on this computer.
pub(crate) fn tracked_file_takes_text_name(
    conn: &Connection,
    workspace_id: &str,
    object_id: &str,
    path: &str,
) -> Result<bool, DomainError> {
    Ok(is_text_media_type(media_type_for_path(path), path)
        && dohc_engine_storage::is_large_file(conn, workspace_id, object_id)?)
}

pub(crate) fn refuse_tracked_file_at_text_path(
    conn: &Connection,
    workspace_id: &str,
    object_id: &str,
    path: &str,
) -> Result<(), DomainError> {
    if tracked_file_takes_text_name(conn, workspace_id, object_id, path)? {
        return Err(DomainError::InvalidInput {
            reason: "a large file cannot take the name of a text file",
        });
    }
    Ok(())
}

/// Whether the content stored under `sha256` is past the capture cap in a
/// store with large files. Its size decides, because the same bytes can have
/// been stored in one row before a large file brought them.
pub(crate) fn is_large_content(conn: &Connection, sha256: &str) -> Result<bool, DomainError> {
    if !dohc_engine_storage::has_large_file_tables(conn)? {
        return Ok(false);
    }
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM binary_blobs WHERE sha256 = ?1 AND byte_length > ?2)",
    )
    .and_then(|mut select| {
        select.query_row(
            params![sha256, MAX_CAPTURE_BINARY_FILE_BYTES as i64],
            |row| row.get(0),
        )
    })
    .map_err(DomainError::sql_corrupt)
}

/// Refuse to put a large file's content at a text file's name. Text keeps its
/// cap, so capture would record a deletion there.
pub(crate) fn refuse_large_content_at_text_path(
    conn: &Connection,
    binary_sha256: Option<&str>,
    path: &str,
) -> Result<(), DomainError> {
    if let Some(sha256) = binary_sha256
        && is_text_media_type(media_type_for_path(path), path)
        && is_large_content(conn, sha256)?
    {
        return Err(DomainError::InvalidInput {
            reason: "a large file cannot take the name of a text file",
        });
    }
    Ok(())
}

/// Derive the stable workspace-scoped object id for a captured version-local
/// path: `object-` plus lowercase-hex SHA-256 over length-prefixed
/// `workspace_id`, `version_id`, and `path` fields.
pub fn derive_capture_object_id(workspace_id: &str, version_id: &str, path: &str) -> String {
    format!(
        "object-{}",
        hash_fields(&[
            workspace_id.as_bytes(),
            version_id.as_bytes(),
            path.as_bytes(),
        ])
    )
}

/// Derive the object id of a tracked large file. Another computer that
/// captures the same path derives [`derive_capture_object_id`] and syncs it,
/// so the two never share an id.
fn derive_large_object_id(
    workspace_id: &str,
    version_id: &str,
    path: &str,
    next_moment_order: Option<i64>,
) -> String {
    let next_moment_order = next_moment_order.map_or_else(String::new, |order| order.to_string());
    format!(
        "object-{}",
        hash_fields(&[
            workspace_id.as_bytes(),
            version_id.as_bytes(),
            path.as_bytes(),
            next_moment_order.as_bytes(),
            b"large-file",
        ])
    )
}

fn derive_disambiguated_capture_object_id(
    workspace_id: &str,
    version_id: &str,
    path: &str,
    next_moment_order: i64,
) -> String {
    let next_moment_order = next_moment_order.to_string();
    format!(
        "object-{}",
        hash_fields(&[
            workspace_id.as_bytes(),
            version_id.as_bytes(),
            path.as_bytes(),
            next_moment_order.as_bytes(),
        ])
    )
}

pub(super) fn capture_producer_id(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<String, DomainError> {
    tx.query_row(
        "SELECT COALESCE(\
             (SELECT origin_id FROM sync_identity WHERE workspace_id = ?1), \
             (SELECT engine_uuid FROM engine_ownership WHERE rowid_guard = 1))",
        [workspace_id],
        |row| row.get(0),
    )
    .map_err(DomainError::sql_corrupt)
}

/// Derive a capture moment id from its producer, coordinate, operation, and
/// mutation identity. The producer is the replica origin when the workspace
/// has one and the durable engine id before that. The operation and content
/// fields keep two divergent writes from cloned engines distinct even before
/// one clone recovers its origin.
pub fn derive_capture_moment_id(
    producer_id: &str,
    workspace_id: &str,
    object_id: &str,
    next_moment_order: i64,
    operation: &str,
    mutation_identity: &str,
) -> String {
    let next_moment_order = next_moment_order.to_string();
    format!(
        "moment-{}",
        hash_fields(&[
            producer_id.as_bytes(),
            workspace_id.as_bytes(),
            object_id.as_bytes(),
            next_moment_order.as_bytes(),
            operation.as_bytes(),
            mutation_identity.as_bytes(),
        ])
    )
}

/// Derive a capture delete moment id with the same order-based scheme as a
/// capture write.
pub fn derive_capture_retire_moment_id(
    producer_id: &str,
    workspace_id: &str,
    object_id: &str,
    next_moment_order: i64,
    operation: &str,
    mutation_identity: &str,
) -> String {
    derive_capture_moment_id(
        producer_id,
        workspace_id,
        object_id,
        next_moment_order,
        operation,
        mutation_identity,
    )
}

fn hash_request_fields(request_id: Option<&str>, fields: &[&[u8]]) -> String {
    request_id.map_or_else(String::new, |_| hash_fields(fields))
}

/// The path's final segment, for per-file capture summaries (TS
/// `pathBasename` parity — paths are stored with `/` separators).
fn path_basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

#[cfg(test)]
mod tests {
    use super::{
        CaptureIngestBatchContext, VersionedTextStore,
        capture_ingest_in_batch_with_admission_in_tx, text_blob_sha256,
    };
    use crate::{
        CaptureIngest, CaptureIngestBinary, DomainError, RollbackTextFileMutation, WriteText,
    };
    use dohc_engine_storage::{
        EngineStore, MaterializationJobSpec, MaterializationOperation, NoFaults, Preimage,
        TxnOutcome, put_binary_blob, record_completed_job,
    };
    use dohc_engine_testkit::ScratchDir;
    use rusqlite::params;
    use std::collections::BTreeMap;

    fn capture_input(path: &str, text: String, now_ms: i64) -> CaptureIngest {
        CaptureIngest {
            workspace_id: "ws".to_owned(),
            version_id: "main".to_owned(),
            path: path.to_owned(),
            text,
            metadata_origin: "capture".to_owned(),
            metadata_summary: Some("Captured test file".to_owned()),
            metadata_correlation_id: Some("capture-pass-1".to_owned()),
            author_json: Some(r#"[{"kind":"capture-test"}]"#.to_owned()),
            now_ms,
            request_id: None,
            claim_foreign_head: false,
        }
    }

    #[test]
    fn capture_batch_preserves_producer_and_global_high_water_parity() {
        fn initialized_store(db: &std::path::Path) -> EngineStore {
            let mut store = EngineStore::open(db, 1).expect("open store");
            VersionedTextStore::new(&mut store)
                .ensure_main_version("ws", "main", 1, &NoFaults)
                .expect("ensure main version");
            let outcome = store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT INTO sync_identity \
                         (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms) \
                         VALUES ('ws', 'origin-capture-parity', 'epoch', 'stream', 1)",
                        [],
                    )
                    .map_err(DomainError::sql_persist)?;
                    let content_sha256 =
                        put_binary_blob(tx, b"capture high-water fixture")
                            .map_err(DomainError::from)?;
                    record_completed_job(
                        tx,
                        &MaterializationJobSpec {
                            job_id: "mutation-mat_capture-high-water".to_owned(),
                            workspace_id: "ws".to_owned(),
                            target_path: "notes/high-water.md".to_owned(),
                            content_sha256,
                            preimage: Preimage::Absent,
                            target_generation: 40,
                            now_ms: 1,
                        },
                    )
                    .map_err(DomainError::from)?;
                    Ok::<_, DomainError>(())
                })
                .expect("seed producer and high water");
            super::committed(outcome).expect("commit producer and high water");
            store
        }

        let sequential_scratch = ScratchDir::new().expect("sequential scratch");
        let batch_scratch = ScratchDir::new().expect("batch scratch");
        let mut sequential = initialized_store(
            &dohc_engine_testkit::engine_db_path(&sequential_scratch).expect("sequential db"),
        );
        let mut batched = initialized_store(
            &dohc_engine_testkit::engine_db_path(&batch_scratch).expect("batch db"),
        );
        let inputs = vec![
            capture_input("notes/a.md", "alpha".to_owned(), 10),
            capture_input("notes/b.md", "bravo".to_owned(), 11),
            capture_input("notes/c.md", "charlie".to_owned(), 12),
        ];

        let expected = inputs
            .iter()
            .map(|input| {
                VersionedTextStore::new(&mut sequential)
                    .capture_ingest(input, &NoFaults)
                    .expect("sequential capture")
            })
            .collect::<Vec<_>>();

        let outcome = batched
            .write_with(&NoFaults, |tx| {
                let mut context = CaptureIngestBatchContext::new(tx, "ws", "main")?;
                let mut results = Vec::with_capacity(inputs.len());
                for input in &inputs {
                    tx.execute_batch("SAVEPOINT capture_batch_parity")
                        .map_err(DomainError::sql_persist)?;
                    let result = capture_ingest_in_batch_with_admission_in_tx(
                        tx,
                        input,
                        &mut context,
                        |_, _, _| Ok::<_, DomainError>(()),
                    )?;
                    tx.execute_batch("RELEASE capture_batch_parity")
                        .map_err(DomainError::sql_persist)?;
                    context.commit_result(&result)?;
                    results.push(result);
                }
                Ok::<_, DomainError>(results)
            })
            .expect("capture batch");
        let actual = super::committed(outcome).expect("commit capture batch");

        assert_eq!(actual, expected);
        assert_eq!(
            actual
                .iter()
                .map(|result| result.moment.moment_order)
                .collect::<Vec<_>>(),
            vec![41, 42, 43],
            "the materialization-job high-water must seed the shared cursor"
        );
    }

    #[test]
    fn fresh_capture_reused_corrupt_blob_fails_closed_and_rolls_back() {
        let scratch = ScratchDir::new().expect("scratch");
        let mut store = EngineStore::open(
            &dohc_engine_testkit::engine_db_path(&scratch).expect("db"),
            1,
        )
        .expect("open store");
        VersionedTextStore::new(&mut store)
            .ensure_main_version("ws", "main", 1, &NoFaults)
            .expect("ensure main version");

        let text = "prepared capture body";
        let blob_sha256 = text_blob_sha256(text);
        let seed = store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO blobs (sha256, byte_length, text) VALUES (?1, ?2, ?3)",
                    params![blob_sha256, text.len() as i64, "corrupt"],
                )
                .map_err(DomainError::sql_persist)?;
                Ok::<_, DomainError>(())
            })
            .expect("seed corrupt blob");
        assert!(matches!(seed, TxnOutcome::Committed(())));

        let error = VersionedTextStore::new(&mut store)
            .capture_ingest(
                &capture_input("notes/corrupt.md", text.to_owned(), 2),
                &NoFaults,
            )
            .expect_err("capture must reject the corrupt reused blob");

        assert!(matches!(
            error,
            DomainError::StateCorrupt {
                reason: "moment blob length does not match its content"
            }
        ));

        let durable_rows = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT \
                       (SELECT COUNT(*) FROM file_objects WHERE workspace_id = 'ws'), \
                       (SELECT COUNT(*) FROM path_aliases WHERE workspace_id = 'ws'), \
                       (SELECT COUNT(*) FROM snapshots WHERE workspace_id = 'ws'), \
                       (SELECT COUNT(*) FROM moments WHERE workspace_id = 'ws')",
                    [],
                    |row| {
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, i64>(2)?,
                            row.get::<_, i64>(3)?,
                        ))
                    },
                )
            })
            .expect("inspect rolled-back capture");
        assert_eq!(
            durable_rows,
            (0, 0, 0, 0),
            "the integrity failure must roll back every capture row"
        );
        let corrupt_blob = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT byte_length, text FROM blobs WHERE sha256 = ?1",
                    [&blob_sha256],
                    |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
                )
            })
            .expect("read corrupt seed after rollback");
        assert_eq!(corrupt_blob, (text.len() as i64, "corrupt".to_owned()));
    }

    #[test]
    fn release_candidate_paths_for_objects_matches_seed_and_uses_indexes() {
        let scratch = ScratchDir::new().expect("scratch");
        let mut store = EngineStore::open(
            &dohc_engine_testkit::engine_db_path(&scratch).expect("db"),
            1,
        )
        .expect("open store");
        VersionedTextStore::new(&mut store)
            .ensure_main_version("ws", "main", 1, &NoFaults)
            .expect("ensure main version");

        // Captured document (eligible).
        let captured = VersionedTextStore::new(&mut store)
            .capture_ingest(
                &capture_input("notes/captured.md", "captured body".to_owned(), 2),
                &NoFaults,
            )
            .expect("capture ingest");
        // Foreign API head never materialized (ineligible).
        let api_obj = "obj-api-only".to_owned();
        VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: api_obj.clone(),
                    path: "notes/api.md".to_owned(),
                    text: "api body".to_owned(),
                    moment_id: "mom-api".to_owned(),
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 3,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("api write");
        // Y.Doc head with a pending producer write (ineligible until write completes).
        let pending_ydoc_obj = "obj-ydoc-pending".to_owned();
        let pending_ydoc = VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: pending_ydoc_obj.clone(),
                    path: "notes/pending-ydoc.md".to_owned(),
                    text: "ydoc pending".to_owned(),
                    moment_id: "mom-ydoc-pending".to_owned(),
                    metadata_origin: "ydoc".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 4,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("ydoc write");
        // Capture head this version's switch has yet to write (ineligible).
        let unwritten = VersionedTextStore::new(&mut store)
            .capture_ingest(
                &capture_input("notes/switch-pending.md", "switch body".to_owned(), 5),
                &NoFaults,
            )
            .expect("capture head this version has yet to write");
        // Capture head only another version's switch has yet to write (eligible).
        let elsewhere = VersionedTextStore::new(&mut store)
            .capture_ingest(
                &capture_input("notes/switch-elsewhere.md", "elsewhere".to_owned(), 5),
                &NoFaults,
            )
            .expect("capture head another version has yet to write");
        // Binary capture head (eligible), and one whose rollback has yet to
        // put its earlier bytes back (ineligible).
        let mut binary = |path: &str, bytes: &[u8]| {
            VersionedTextStore::new(&mut store)
                .capture_ingest_binary(
                    &CaptureIngestBinary {
                        workspace_id: "ws".to_owned(),
                        version_id: "main".to_owned(),
                        path: path.to_owned(),
                        bytes: bytes.to_vec(),
                        metadata_origin: "capture".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 5,
                        request_id: None,
                        claim_foreign_head: false,
                        track_large: false,
                    },
                    &NoFaults,
                )
                .expect("capture binary")
        };
        let picture = binary("notes/picture.bin", &[0, 1, 2]);
        binary("notes/restored.bin", &[0, 1]);
        let restored = binary("notes/restored.bin", &[0, 1, 2, 3]);
        VersionedTextStore::new(&mut store)
            .rollback_text_file_mutation(
                &RollbackTextFileMutation {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    path: "notes/restored.bin".to_owned(),
                    mutation_moment_id: restored.moment_id.clone(),
                    request_id: None,
                    metadata_origin: "capture".to_owned(),
                    author_json: None,
                },
                &NoFaults,
            )
            .expect("roll back the binary");
        // Settled Y.Doc head with no pending writes (eligible).
        let settled_ydoc_obj = "obj-ydoc-settled".to_owned();
        VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: settled_ydoc_obj.clone(),
                    path: "notes/settled-ydoc.md".to_owned(),
                    text: "ydoc settled".to_owned(),
                    moment_id: "mom-ydoc-settled".to_owned(),
                    metadata_origin: "ydoc".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 6,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("settled ydoc write");

        let switch_job = |version: &str, path: &str, sha256: &str| MaterializationJobSpec {
            job_id: super::switch_projection_job_id(
                "ws",
                version,
                path,
                MaterializationOperation::Write,
                sha256,
                false,
            ),
            workspace_id: "ws".to_owned(),
            target_path: path.to_owned(),
            content_sha256: sha256.to_owned(),
            preimage: Preimage::Absent,
            target_generation: 5,
            now_ms: 5,
        };
        store
            .write_with(&NoFaults, |tx| {
                dohc_engine_storage::enqueue_job(
                    tx,
                    &MaterializationJobSpec {
                        job_id: "ydoc-mat_pending".to_owned(),
                        workspace_id: "ws".to_owned(),
                        target_path: "notes/pending-ydoc.md".to_owned(),
                        content_sha256: pending_ydoc.snapshot.blob_sha256.clone(),
                        preimage: Preimage::Absent,
                        target_generation: pending_ydoc.moment.moment_order,
                        now_ms: 4,
                    },
                )?;
                dohc_engine_storage::enqueue_job(
                    tx,
                    &switch_job(
                        "main",
                        "notes/switch-pending.md",
                        &unwritten.snapshot.blob_sha256,
                    ),
                )?;
                dohc_engine_storage::enqueue_job(
                    tx,
                    &switch_job(
                        "draft",
                        "notes/switch-elsewhere.md",
                        &elsewhere.snapshot.blob_sha256,
                    ),
                )?;
                Ok::<_, DomainError>(())
            })
            .expect("enqueue pending jobs");

        let all_objects = vec![
            captured.snapshot.object_id.clone(),
            api_obj,
            pending_ydoc_obj,
            unwritten.snapshot.object_id,
            elsewhere.snapshot.object_id,
            picture.object_id,
            restored.object_id,
            settled_ydoc_obj,
            "obj-missing".to_owned(),
        ];
        let full_seed = super::capture_manifest_seed(&store, "ws", "main").expect("full seed");
        assert!(full_seed.contains(&super::CaptureManifestSeedEntry {
            path: "notes/picture.bin".to_owned(),
            size: 3,
            sha256: picture.binary_sha256.clone(),
        }));
        let full_paths: Vec<String> = full_seed.into_iter().map(|entry| entry.path).collect();
        let narrow_paths = store
            .read_with(|conn| {
                super::CaptureManifestSeedEntry::release_candidate_paths_for_objects(
                    conn,
                    "ws",
                    "main",
                    &all_objects,
                )
            })
            .expect("narrow paths");
        assert_eq!(
            narrow_paths,
            vec![
                "notes/captured.md".to_owned(),
                "notes/picture.bin".to_owned(),
                "notes/settled-ydoc.md".to_owned(),
                "notes/switch-elsewhere.md".to_owned(),
            ]
        );
        assert_eq!(narrow_paths, full_paths);

        // Verify the narrow lookup rides the object index on path_aliases rather than scanning the table.
        let plan_lines: Vec<String> = store
            .read_with(|conn| {
                let sql = format!("EXPLAIN QUERY PLAN {}", super::listed_heads_sql(true));
                let mut stmt = conn.prepare(&sql).map_err(DomainError::sql_corrupt)?;
                let rows = stmt
                    .query_map(
                        params!["ws", "main", "no-rollback", &captured.snapshot.object_id],
                        |row| row.get::<_, String>(3),
                    )
                    .map_err(DomainError::sql_corrupt)?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(DomainError::sql_corrupt)
            })
            .expect("explain query plan");
        assert!(
            plan_lines
                .iter()
                .any(|line| line.starts_with("SEARCH a USING") && line.contains("object_id=?")),
            "expected a search of path_aliases by object: {plan_lines:?}"
        );
        assert!(
            !plan_lines.iter().any(|line| line.contains("SCAN a")),
            "unexpected full scan on path_aliases: {plan_lines:?}"
        );
    }

    #[test]
    fn known_files_are_compared_with_what_a_new_layer_would_be_told() {
        let scratch = ScratchDir::new().expect("scratch");
        let db = dohc_engine_testkit::engine_db_path(&scratch).expect("db");
        let mut store = EngineStore::open(&db, 1).expect("open store");
        VersionedTextStore::new(&mut store)
            .ensure_main_version("ws", "main", 1, &NoFaults)
            .expect("ensure main version");
        VersionedTextStore::new(&mut store)
            .capture_ingest(
                &capture_input("notes/a.md", "captured".to_owned(), 2),
                &NoFaults,
            )
            .expect("capture ingest");
        // Saved to History alone, a folder marker among them.
        for path in ["notes/api.md", "notes/.dohc-access"] {
            VersionedTextStore::new(&mut store)
                .write_text(
                    &WriteText {
                        workspace_id: "ws".to_owned(),
                        version_id: "main".to_owned(),
                        object_id: path.to_owned(),
                        path: path.to_owned(),
                        text: path.to_owned(),
                        moment_id: path.to_owned(),
                        metadata_origin: "api".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 3,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .expect("api write");
        }
        let key = dohc_engine_crypto::SecretDataKey::from_bytes(&[0x11; 32]).expect("key");
        for (path, owned) in [("mine/.env", true), ("theirs/.env", false)] {
            crate::SecretFileStore::new(&mut store, &key)
                .capture_secret(
                    &crate::CaptureSecret {
                        workspace_id: "ws".to_owned(),
                        version_id: "main".to_owned(),
                        path: path.to_owned(),
                        text: "KEY=1".to_owned(),
                        metadata_origin: "local-file".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        now_ms: 4,
                        claim_foreign_head: false,
                    },
                    &NoFaults,
                )
                .expect("capture secret");
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "UPDATE secret_moments SET capture_owned = ?1 WHERE path = ?2",
                        params![owned, path],
                    )
                    .map_err(DomainError::sql_persist)
                })
                .expect("say who owns the secret");
        }
        let compare = |store: &EngineStore, known: &[(&str, String)]| {
            let known = known
                .iter()
                .map(|(path, sha256)| ((*path).to_owned(), sha256.clone()))
                .collect();
            store
                .read_with(|conn| super::compare_known_files(conn, "ws", "main", known))
                .expect("compare")
        };
        let captured = text_blob_sha256("captured");
        let api = ("notes/api.md", text_blob_sha256("notes/api.md"));
        let marker = text_blob_sha256("notes/.dohc-access");
        let env = ("mine/.env", "read once".to_owned());

        let all = [("notes/a.md", captured.clone()), api.clone(), env.clone()];
        let check = compare(&store, &all).expect("nothing needs a new layer");
        assert_eq!(check.protected, ["mine/.env"]);
        // A new layer places every folder's marker first.
        let marker_differs = ("notes/.dohc-access".to_owned(), (marker, true));
        assert_eq!(check.differ, BTreeMap::from([marker_differs.clone()]));
        assert_eq!(check.head("notes/a.md"), Some(&captured));
        for path in ["mine/.env", "theirs/.env", "notes/none.md"] {
            assert_eq!(check.head(path), None, "{path}");
        }

        // A head it knows otherwise, or not at all. Only the first was on disk.
        for known in [
            vec![("notes/a.md", "older".to_owned()), env.clone()],
            vec![env.clone()],
        ] {
            let check = compare(&store, &known).expect("nothing needs a new layer");
            let expected = BTreeMap::from([
                ("notes/a.md".to_owned(), (captured.clone(), true)),
                ("notes/api.md".to_owned(), (api.1.clone(), false)),
                marker_differs.clone(),
            ]);
            assert_eq!(check.differ, expected);
            assert_eq!(check.head("notes/a.md"), Some(&captured));
        }

        // A file no head explains, and a protected one it has yet to see.
        let gone = [all.as_slice(), &[("notes/gone.md", captured)]].concat();
        assert!(compare(&store, &gone).is_none());
        assert!(compare(&store, &all[..2]).is_none());
        // A protected file capture didn't record is neither.
        let theirs = [all.as_slice(), &[("theirs/.env", "read once".to_owned())]].concat();
        assert_eq!(
            compare(&store, &theirs).expect("fine").protected,
            ["mine/.env"]
        );

        // An undo has yet to delete a file.
        store
            .write_with(&NoFaults, |tx| {
                let sha256 = put_binary_blob(tx, b"picture")?;
                let prefix = super::binary_rollback_job_version_prefix("ws", "main");
                tx.execute(
                    "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
                     preimage_present, preimage_sha256, target_generation, created_at_ms, \
                     operation, workspace_id) \
                     VALUES (?1, 'notes/picture.bin', ?2, 1, ?2, 5, 5, 'delete', 'ws')",
                    params![format!("{prefix}moment"), sha256],
                )
                .map_err(DomainError::sql_persist)
            })
            .expect("a pending delete");
        assert!(compare(&store, &all).is_none());
    }

    /// Which heads off the startup list dohc's last look may vouch for: one
    /// path per case in one store, so each case's job rows are its own.
    /// Main's own writes put its heads on the list already; they become
    /// candidates once a fork of main is on disk.
    #[test]
    fn last_look_candidates_are_heads_whose_newest_job_wrote_them() {
        let scratch = ScratchDir::new().expect("scratch");
        let mut store = EngineStore::open(
            &dohc_engine_testkit::engine_db_path(&scratch).expect("db"),
            1,
        )
        .expect("open store");
        VersionedTextStore::new(&mut store)
            .ensure_main_version("ws", "main", 1, &NoFaults)
            .expect("ensure main version");
        let cases = [
            "wrote-moment.md",
            "observed.md",
            "own-switch.md",
            "older-spelling.md",
            "pending.md",
            "pending-legacy.md",
            "pending-spelling.md",
            "newer-spelling.md",
            "held.md",
            "held-spelling.md",
            "held-folder/a.md",
            "conflict.md",
            "cancelled.md",
            "deleted.md",
            "other-bytes.md",
            "superseded.md",
            "other-generation.md",
            "legacy.md",
            "legacy-larger.md",
            "other-version-switch.md",
            "switch-other-generation.md",
            "switch-other-spelling.md",
            "no-job.md",
        ];
        let mut heads = std::collections::HashMap::new();
        for (index, path) in cases.iter().enumerate() {
            let written = VersionedTextStore::new(&mut store)
                .write_text(
                    &WriteText {
                        workspace_id: "ws".to_owned(),
                        version_id: "main".to_owned(),
                        object_id: format!("obj-{index}"),
                        path: (*path).to_owned(),
                        text: format!("body of {path}"),
                        moment_id: format!("mom-{index}"),
                        metadata_origin: "api".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 100 + index as i64,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .expect("write head");
            heads.insert(
                *path,
                (
                    written.snapshot.blob_sha256,
                    written.moment.moment_order,
                    written.snapshot.updated_at_ms,
                ),
            );
        }
        // A capture head is already listed, so it is never a candidate.
        VersionedTextStore::new(&mut store)
            .capture_ingest(
                &capture_input("captured.md", "captured".to_owned(), 200),
                &NoFaults,
            )
            .expect("capture head");
        let outcome = store
            .write_with(&NoFaults, |tx| {
                let job = |id: &str,
                           ws: &str,
                           path: &str,
                           sha: &str,
                           generation: i64,
                           status: &str,
                           at: i64,
                           operation: &str| {
                    tx.execute(
                        "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
                           preimage_present, preimage_sha256, target_generation, status, \
                           created_at_ms, operation, workspace_id) \
                         VALUES (?1, ?2, ?3, 0, NULL, ?4, ?5, ?6, ?7, ?8)",
                        params![id, path, sha, generation, status, at, operation, ws],
                    )
                    .map(|_| ())
                    .map_err(DomainError::sql_persist)
                };
                let other = put_binary_blob(tx, b"other bytes").map_err(DomainError::from)?;
                let other = other.as_str();
                let wrote = |path: &str, at: i64| {
                    let (sha, order, _) = &heads[path];
                    job(
                        &format!("authored-mat_{path}"),
                        "ws",
                        path,
                        sha,
                        *order,
                        "complete",
                        at,
                        "write",
                    )
                };
                for path in [
                    "wrote-moment.md",
                    "older-spelling.md",
                    "pending.md",
                    "pending-legacy.md",
                    "pending-spelling.md",
                    "newer-spelling.md",
                    "held.md",
                    "held-spelling.md",
                    "held-folder/a.md",
                    "conflict.md",
                    "cancelled.md",
                    "deleted.md",
                    "other-bytes.md",
                    "superseded.md",
                    "legacy-larger.md",
                ] {
                    wrote(path, 1_000)?;
                }
                let (sha, order, _) = heads["observed.md"].clone();
                job(
                    "observed-mat_x",
                    "ws",
                    "observed.md",
                    &sha,
                    order,
                    "complete",
                    1_000,
                    "write",
                )?;
                let (sha, order, _) = heads["other-generation.md"].clone();
                job(
                    "sync-mat_x",
                    "ws",
                    "other-generation.md",
                    &sha,
                    order + 1_000,
                    "complete",
                    1_000,
                    "write",
                )?;
                let (sha, order, _) = heads["legacy.md"].clone();
                job(
                    "authored-mat_legacy",
                    "",
                    "legacy.md",
                    &sha,
                    order,
                    "complete",
                    1_000,
                    "write",
                )?;
                job(
                    "authored-mat_legacy-larger",
                    "",
                    "legacy-larger.md",
                    other,
                    50_000,
                    "complete",
                    900,
                    "write",
                )?;
                let switch_job =
                    |version: &str, path: &str, target: &str, generation_offset: i64| {
                        let (sha, _, updated) = &heads[target];
                        job(
                            &super::switch_projection_job_id(
                                "ws",
                                version,
                                path,
                                MaterializationOperation::Write,
                                sha,
                                false,
                            ),
                            "ws",
                            target,
                            sha,
                            updated + generation_offset,
                            "complete",
                            1_000,
                            "write",
                        )
                    };
                switch_job("main", "own-switch.md", "own-switch.md", 0)?;
                switch_job(
                    "draft",
                    "other-version-switch.md",
                    "other-version-switch.md",
                    0,
                )?;
                switch_job(
                    "main",
                    "switch-other-generation.md",
                    "switch-other-generation.md",
                    1,
                )?;
                switch_job(
                    "main",
                    "Switch-Other-Spelling.md",
                    "switch-other-spelling.md",
                    0,
                )?;
                // Fences 4 and 6. Main lists the other-spelling cases by its
                // own exact-path rule, so the draft below proves those.
                job(
                    "sync-mat_pending",
                    "ws",
                    "pending.md",
                    other,
                    1,
                    "pending",
                    500,
                    "write",
                )?;
                job(
                    "sync-mat_pending-legacy",
                    "",
                    "pending-legacy.md",
                    other,
                    1,
                    "pending",
                    500,
                    "write",
                )?;
                job(
                    "sync-mat_pending-spelling",
                    "ws",
                    "Pending-Spelling.md",
                    other,
                    1,
                    "pending",
                    500,
                    "write",
                )?;
                job(
                    "sync-mat_newer-spelling",
                    "ws",
                    "Newer-Spelling.md",
                    other,
                    1,
                    "complete",
                    2_000,
                    "write",
                )?;
                job(
                    "sync-mat_older-spelling",
                    "ws",
                    "Older-Spelling.md",
                    other,
                    1,
                    "complete",
                    500,
                    "write",
                )?;
                job(
                    "sync-mat_conflict",
                    "ws",
                    "conflict.md",
                    other,
                    1,
                    "conflict",
                    2_000,
                    "write",
                )?;
                job(
                    "sync-mat_cancelled",
                    "ws",
                    "cancelled.md",
                    other,
                    1,
                    "cancelled",
                    2_000,
                    "write",
                )?;
                let (sha, _, _) = heads["deleted.md"].clone();
                job(
                    "sync-mat_deleted",
                    "ws",
                    "deleted.md",
                    &sha,
                    1,
                    "complete",
                    2_000,
                    "delete",
                )?;
                job(
                    "sync-mat_other-bytes",
                    "ws",
                    "other-bytes.md",
                    other,
                    1,
                    "complete",
                    2_000,
                    "write",
                )?;
                // Planned earlier but numbered later: the write above was superseded.
                job(
                    "merge-mat_superseded",
                    "ws",
                    "superseded.md",
                    other,
                    40_000,
                    "complete",
                    900,
                    "write",
                )?;
                // Fence 5. As above, main lists these, and the draft proves them.
                let object_of = |path: &str| {
                    let index = cases.iter().position(|case| *case == path).expect("case");
                    format!("obj-{index}")
                };
                for (path, head) in [
                    ("held.md", "held.md"),
                    ("Held-Spelling.md", "held-spelling.md"),
                    ("held-folder", "held-folder/a.md"),
                ] {
                    dohc_engine_storage::capture_file_holds::record_in(
                        tx,
                        &dohc_engine_storage::capture_file_holds::CaptureFileHold {
                            workspace_id: "ws".to_owned(),
                            source_version_id: "main".to_owned(),
                            object_id: object_of(head),
                            path: path.to_owned(),
                            observed_sha256: other.to_owned(),
                            observed_size: 1,
                            reason: dohc_engine_storage::capture_file_holds::NOT_REPRESENTABLE
                                .to_owned(),
                            observed_at_ms: 1,
                            attempt_count: 1,
                            retry_requested: false,
                        },
                    )?;
                }
                Ok::<_, DomainError>(())
            })
            .expect("seed jobs");
        super::committed(outcome).expect("commit jobs");

        let paths = |entries: &[super::CaptureManifestSeedEntry]| {
            let mut paths: Vec<String> = entries.iter().map(|entry| entry.path.clone()).collect();
            paths.sort_unstable();
            paths
        };
        let (listed, candidates) =
            super::capture_manifest_seed_with_last_look(&store, "ws", "main").expect("seed");
        assert_eq!(
            paths(&candidates),
            ["own-switch.md"],
            "only main's own switch write of these bytes, numbered with the head's update time"
        );
        for path in [
            "captured.md",
            "observed.md",
            "older-spelling.md",
            "wrote-moment.md",
        ] {
            assert!(
                paths(&listed).iter().any(|listed| listed == path),
                "{path} is listed"
            );
        }
        let own = &candidates[0];
        assert_eq!(own.sha256, heads["own-switch.md"].0);
        assert_eq!(own.size, "body of own-switch.md".len() as u64);

        // Only the version on disk has a last look. A fork keeps its source's
        // moments, so once it is on disk the same writes vouch for its heads,
        // but a switch job planned for another version never does.
        VersionedTextStore::new(&mut store)
            .create_named_version(
                &crate::CreateNamedVersion {
                    workspace_id: "ws".to_owned(),
                    new_version_id: "draft".to_owned(),
                    name: "Draft".to_owned(),
                    from_version_id: "main".to_owned(),
                    now_ms: 300,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("fork");
        let (_, inactive) =
            super::capture_manifest_seed_with_last_look(&store, "ws", "draft").expect("seed");
        assert!(inactive.is_empty(), "{inactive:?}");
        VersionedTextStore::new(&mut store)
            .set_active_version("ws", "draft", &NoFaults)
            .expect("switch");
        let (_, forked) =
            super::capture_manifest_seed_with_last_look(&store, "ws", "draft").expect("seed");
        assert_eq!(
            paths(&forked),
            [
                "observed.md",
                "older-spelling.md",
                "other-version-switch.md",
                "wrote-moment.md"
            ],
            "a write of these bytes numbered with the head's moment, with nothing since, \
             or the draft's own switch write, not main's"
        );
        let (_, main_off_disk) =
            super::capture_manifest_seed_with_last_look(&store, "ws", "main").expect("seed");
        assert!(main_off_disk.is_empty(), "{main_off_disk:?}");
    }
}
