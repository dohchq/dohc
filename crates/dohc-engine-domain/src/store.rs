//! [`VersionedTextStore`]: the versioning domain over the storage core.
//!
//! It borrows the actor's single [`EngineStore`] and composes its versioning
//! SQL through the storage seams — reads via [`EngineStore::read_with`], every
//! compound mutation via [`EngineStore::write_with`] so the domain write and
//! any idempotency-ledger row commit in one transaction. Storage owns
//! the connection, open ritual, transaction boundary, and the crash-injection
//! fault seam; the domain owns what a version/moment/fork/restore *means*.
//!
//! Operations that prepare mutations through reads rely on one writer thread
//! per store: no concurrent writer can invalidate those checks before
//! `BEGIN IMMEDIATE`. Transaction entry points also validate within the
//! caller's transaction. Callers own rollback when those entry points fail.

mod binary_write;
mod capture_move;
mod capture_recovery;
mod capture_write;
mod delete_rename;
mod file_resolution;
pub use file_resolution::{FileResolution, FileResolveTarget};
mod duplicate;
pub use duplicate::{DuplicateFile, duplicate_file_in_tx, is_duplicate_in};
mod operations;
pub use operations::{
    OPERATION_ID_PREFIX, OperationMoment, ensure_operation_published_in, operation_moments_in,
    preflight_undo_operation_in, replayed_undo_operation_in, undo_compensation_moments_in,
    undo_correlation_id, undo_member_in_tx, undo_member_moment_id, undo_progress_key,
    undo_request_fingerprint, validate_operation_id,
};
mod history;
pub use history::{
    HistoryCursor, HistoryDayPage, HistoryMarkerPosition, HistoryMomentMetadata,
    HistoryMomentPosition, HistoryPageRead,
};
mod request_ledger;
mod rollback;
mod source_capture;

pub use source_capture::{
    CapturedSource, MAX_SOURCE_CAPTURE_BYTES, MAX_SOURCE_CAPTURE_FILES, SourceCapture,
    SourceCaptureBounds,
};

pub use binary_write::{write_binary_in_tx, write_published_binary_in_tx};
pub use capture_move::{capture_move_admit_in_tx, capture_moves_unrecorded_in};
pub use capture_recovery::{
    CAPTURE_RECOVERY_ORIGIN, CLEARED_CAPTURE_RECOVERY_ORIGIN, CLEARED_MERGE_REMOVAL_ORIGIN,
    CaptureRecovery, MERGE_REMOVAL_ORIGIN, MERGE_REMOVAL_QUOTE_UNITS, MERGE_REMOVALS_LISTED,
    MergeRemoval, capture_recoveries_in, clear_capture_recovery_in, is_capture_recovery_origin,
    merge_removals_in, record_capture_recovery_in_tx, record_deleted_capture_recovery_in_tx,
    record_keyed_capture_recovery_in_tx, record_merge_removal_in,
};
pub use capture_write::{
    CAPTURE_ORIGIN, CaptureIngestBatchContext, CaptureManifestSeedEntry, KnownFilesCheck,
    LARGE_FILE_REPLACES_SYNCED, MAX_CAPTURE_BINARY_FILE_BYTES, ProjectedWriteText,
    SECRET_SEED_SENTINEL_SHA, YDOC_ORIGIN, capture_ingest_binary_in_tx,
    capture_ingest_binary_with_admission_in_tx, capture_ingest_in_batch_with_admission_in_tx,
    capture_ingest_in_tx, capture_ingest_with_admission_in_tx, capture_manifest_seed,
    capture_manifest_seed_with_last_look, capture_retire_absent_in_tx, capture_retire_in_tx,
    capture_retire_respelled_in_tx, captures_large_file, compare_known_files,
    derive_capture_moment_id, derive_capture_object_id, derive_capture_retire_moment_id,
    ensure_capture_object_in_tx, head_on_disk_at, record_head_observed_in_tx,
    switch_projection_job_id, validate_write_input, write_history_text_in_tx,
    write_projected_text_in_tx, write_published_history_text_in_tx, write_published_text_in_tx,
    write_replicated_projected_text_in_tx, write_text_in_tx,
};

pub(crate) use capture_write::{
    is_large_content, refuse_large_content_at_text_path, refuse_tracked_file_at_text_path,
    refuse_tracking_recorded_file, tracked_file_takes_text_name, write_revived_text_in_tx,
};

pub use delete_rename::{
    delete_text_in_tx, delete_text_in_tx_checked, finish_checked_delete_in_tx,
    moment_has_replication_dependents_in, prepare_checked_delete_in_tx, rename_text_in_tx,
    validate_delete_input,
};

pub use rollback::{
    binary_rollback_job_identity, decode_binary_rollback_job_identity,
    rollback_compensating_moment_id,
};

pub(crate) use delete_rename::delete_result_from_moment;

pub(crate) use request_ledger::{
    hash_author_fields, hash_fields, hash_optional_text_fields, lookup_request,
    record_merge_request, record_request,
};

use crate::error::DomainError;
use crate::records::{
    BinaryBlobRead, BinaryHead, CreateNamedVersion, FileObjectRecord, InbandBinary, InbandText,
    ListMomentsQuery, MomentOp, MomentPage, MomentRecord, SnapshotContent, SnapshotMetadata,
    SnapshotRecord, SnapshotView, TextBlobRead, TextSnapshot, VersionKind, VersionRecord,
    WriteResult,
};
use dohc_engine_storage::text;
use dohc_engine_storage::{
    EngineStore, FaultInjector, MAX_IDENTIFIER_BYTES, StorageError, TxnOutcome, hex,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use sha2::{Digest, Sha256};

/// Maximum text-file size accepted by [`VersionedTextStore::write_text`], in
/// UTF-8 bytes. Mirrors the TS engine's 10 MB text cap
/// (`versions-write-text-file`).
pub const MAX_TEXT_BYTES: usize = 10 * 1024 * 1024;
const _: () = assert!(MAX_TEXT_BYTES as u64 == dohc_engine_files::MAX_CAPTURE_TEXT_BYTES);
const _: () =
    assert!(MAX_CAPTURE_BINARY_FILE_BYTES as u64 == dohc_engine_files::MAX_CAPTURE_BINARY_BYTES);
pub const MAX_METADATA_FIELD_BYTES: usize = 16 * 1024;
pub const MAX_AUTHOR_FIELD_BYTES: usize = MAX_IDENTIFIER_BYTES;
// Without control characters, quotes and backslashes take at most 2 bytes.
// The largest live entry is an agent in a run on the owner's devices: a
// 72-byte skeleton + 3 * 2 * 512 bytes for its id, run and principal = 3,144
// bytes. A declared agent's name takes one byte less. The largest two-field
// entries, an 80-byte Edit link at the largest grant generation and a 66-byte
// automation, take 2,128 and 2,114 bytes.
// `largest_serialized_authors_fit_the_entry_bound` checks these serialized forms,
// and that native and live authors refuse the control characters JSON escapes.
// `SharedChangeAuthor::is_valid` bounds only the length of a shared author's ids.
// The live update authority refuses those characters before it builds one.
pub const MAX_AUTHOR_ENTRY_BYTES: usize = larger(
    larger(
        r#"{"agentId":"","agentRunId":"","depth":64,"kind":"agent","onBehalfOf":""}"#.len(),
        r#"{"agentId":"","agentName":"","depth":64,"kind":"agent","onBehalfOf":""}"#.len(),
    ) + 3 * 2 * MAX_AUTHOR_FIELD_BYTES,
    larger(
        r#"{"automationId":"","depth":64,"kind":"automation","onBehalfOf":""}"#.len(),
        r#"{"grantGeneration":9007199254740991,"grantId":"","kind":"link","principalId":""}"#.len(),
    ) + 2 * 2 * MAX_AUTHOR_FIELD_BYTES,
);
const fn larger(left: usize, right: usize) -> usize {
    if left > right { left } else { right }
}
const _: () = assert!(crate::MAX_CHANGE_ATTRIBUTION_DEPTH < 100);
pub const MAX_MOMENT_AUTHORS: usize = 1_024;
// The journal embeds authors as a JSON value, with no second string encoding.
// 128 KiB of authors leaves 256 - 128 = 128 KiB for the moment envelope.
// Live settlements have fixed metadata; optional beforeMetadata is shed by
// the journal when needed. Admission measures the escaped list, including
// array punctuation, and reserves the few bytes a known author's depth can grow.
pub const MAX_AUTHOR_JSON_BYTES: usize = 128 * 1024;

/// The in-band content cap every capped read binds into its SQL and every
/// RPC references — one definition, so the query guard and the wire
/// contract can never drift apart.
pub const INBAND_CONTENT_CAP_BYTES: usize = 48 * 1024;

// The moment-hydration SQL embeds the cap as a literal (prepare_cached
// wants a static string); this assertion pins the literal to the
// constant so they cannot drift.
const _: () = assert!(INBAND_CONTENT_CAP_BYTES == 49152);

// `get_moment` hydrates text payloads through this larger history-only cap.
// Its SQL is static, so keep the construction path for prepared capture
// results pinned to the same literal.
const MOMENT_TEXT_HYDRATION_CAP_BYTES: usize = 128 * 1024;
const _: () = assert!(MOMENT_TEXT_HYDRATION_CAP_BYTES == 131072);

/// The versioning domain bound to one workspace store. Cheap to construct per
/// call; holds only a mutable borrow of the writer.
pub struct VersionedTextStore<'a> {
    pub(crate) store: &'a mut EngineStore,
}

/// Whether the workspace `?1` holds the text body `?2`: the access check of a
/// read by hash, so every branch names the workspace. `CASE` stops at the first
/// branch that holds. Nearly every body has the moment that recorded it, so that
/// branch goes first. Only a hash no other branch holds reaches the last one,
/// which has no index and reads the workspace's History.
const TEXT_BODY_HELD_SQL: &str = "SELECT CASE \
     WHEN EXISTS(SELECT 1 FROM moments \
         WHERE workspace_id = ?1 AND after_blob_sha256 = ?2) THEN 1 \
     WHEN EXISTS(SELECT 1 FROM snapshots \
         WHERE workspace_id = ?1 AND blob_sha256 = ?2) THEN 1 \
     WHEN EXISTS(SELECT 1 FROM fork_base_snapshots \
         WHERE workspace_id = ?1 AND blob_sha256 = ?2) THEN 1 \
     WHEN EXISTS(SELECT 1 FROM conflicts \
         WHERE workspace_id = ?1 \
           AND (base_blob_sha256 = ?2 \
                OR current_blob_sha256 = ?2 \
                OR incoming_blob_sha256 = ?2)) THEN 1 \
     WHEN EXISTS(SELECT 1 FROM moments \
         WHERE workspace_id = ?1 AND before_blob_sha256 = ?2) THEN 1 \
     ELSE 0 END";

/// [`TEXT_BODY_HELD_SQL`] for a binary body. A fork base alone opens none, and
/// every moment branch has an index.
const BINARY_BODY_HELD_SQL: &str = "SELECT CASE \
     WHEN EXISTS(SELECT 1 FROM moments \
         WHERE workspace_id = ?1 AND after_binary_sha256 = ?2) THEN 1 \
     WHEN EXISTS(SELECT 1 FROM snapshots \
         WHERE workspace_id = ?1 AND binary_sha256 = ?2) THEN 1 \
     WHEN EXISTS(SELECT 1 FROM conflicts \
         WHERE workspace_id = ?1 \
           AND (base_binary_sha256 = ?2 \
                OR current_binary_sha256 = ?2 \
                OR incoming_binary_sha256 = ?2)) THEN 1 \
     WHEN EXISTS(SELECT 1 FROM moments \
         WHERE workspace_id = ?1 AND before_binary_sha256 = ?2) THEN 1 \
     ELSE 0 END";

impl<'a> VersionedTextStore<'a> {
    /// Bind the domain to a storage writer.
    pub fn new(store: &'a mut EngineStore) -> Self {
        VersionedTextStore { store }
    }

    /// Ensure the workspace's `main` version exists, returning it. Idempotent:
    /// a repeat call returns the existing main version (`ensureWorkspaceRow`
    /// posture — `versions-ensure-main-version`).
    pub fn ensure_main_version(
        &mut self,
        workspace_id: &str,
        main_version_id: &str,
        now_ms: i64,
        faults: &dyn FaultInjector,
    ) -> Result<VersionRecord, DomainError> {
        validate_identifier(workspace_id, "workspace_id")?;
        validate_identifier(main_version_id, "version_id")?;

        if let Some(existing_main) = self
            .store
            .read_with(|conn| workspace_main_version_id(conn, workspace_id))?
        {
            return self.require_version(workspace_id, &existing_main);
        }

        let ws = workspace_id.to_owned();
        let ver = main_version_id.to_owned();
        let outcome = self.store.write_with(faults, |tx| {
            ensure_main_version_in_tx(tx, &ws, &ver, now_ms)
        })?;
        committed(outcome)
    }

    /// Return the workspace's main version without bootstrapping it. A workspace
    /// with no `versioned_workspaces` row returns `None`
    /// (`versions-get-main-version`).
    pub fn get_main_version(
        &self,
        workspace_id: &str,
    ) -> Result<Option<VersionRecord>, DomainError> {
        validate_identifier(workspace_id, "workspace_id")?;
        self.store.read_with(|conn| {
            let row = conn
                .query_row(
                    "SELECT v.workspace_id, v.version_id, v.kind, v.name, v.created_at_ms, \
                     v.fork_version_id, v.fork_moment_id, v.archived_at_ms FROM versioned_workspaces w \
                     JOIN versions v ON v.workspace_id = w.workspace_id \
                       AND v.version_id = w.main_version_id WHERE w.workspace_id = ?1",
                    params![workspace_id],
                    map_version_row,
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            row.transpose()
        })
    }

    /// Resolve the stable object currently bound to a version-local path.
    pub fn object_id_for_path(
        &self,
        workspace_id: &str,
        version_id: &str,
        path: &str,
    ) -> Result<Option<String>, DomainError> {
        let path = validate_addressable_plaintext_path(path)?;
        self.store.read_with(|conn| {
            if !version_exists(conn, workspace_id, version_id)? {
                return Err(DomainError::VersionNotFound);
            }
            alias_object_id(conn, workspace_id, version_id, &path)
        })
    }

    /// Read the current text snapshot for `path` in `version`, or `None`. Fails
    /// closed (`VersionNotFound`) on an unknown version so a bad version never
    /// looks like a missing file (`versions-read-text-file` contract).
    ///
    /// FAIL-CLOSED ON BINARY: a live binary head at `path` is not text, so this
    /// text-only surface returns [`DomainError::BinaryHeadNotText`] rather than
    /// projecting it as an empty [`TextSnapshot`]. Serving a binary head as a
    /// blank text document would invite a silent overwrite and hide the real
    /// content. `Ok(None)` still means genuinely absent; `Ok(Some(_))` is always
    /// a real text head.
    pub fn read_text(
        &self,
        workspace_id: &str,
        version_id: &str,
        path: &str,
    ) -> Result<Option<TextSnapshot>, DomainError> {
        let path = validate_addressable_plaintext_path(path)?;
        self.store.read_with(|conn| {
            if !version_exists(conn, workspace_id, version_id)? {
                return Err(DomainError::VersionNotFound);
            }
            let Some(object_id) = alias_object_id(conn, workspace_id, version_id, &path)? else {
                return Ok(None);
            };
            let Some(snapshot) = get_snapshot(conn, workspace_id, version_id, &object_id)? else {
                return Ok(None);
            };
            if snapshot.content_kind == "binary" {
                return Err(DomainError::BinaryHeadNotText);
            }
            Ok(Some(snapshot_text_view(&snapshot)))
        })
    }

    /// Read the binary head at `path`: the stored sha plus the blob bytes.
    /// `Ok(None)` when the path has no head; a TEXT head is refused the same
    /// way a binary head is refused by [`Self::read_text`] — the caller asked
    /// the wrong question, and silently returning empty bytes would hide it.
    pub fn read_binary(
        &self,
        workspace_id: &str,
        version_id: &str,
        path: &str,
    ) -> Result<Option<BinaryHead>, DomainError> {
        let path = validate_addressable_plaintext_path(path)?;
        self.store.read_with(|conn| {
            if !version_exists(conn, workspace_id, version_id)? {
                return Err(DomainError::VersionNotFound);
            }
            let Some(object_id) = alias_object_id(conn, workspace_id, version_id, &path)? else {
                return Ok(None);
            };
            let Some(snapshot) = get_snapshot(conn, workspace_id, version_id, &object_id)? else {
                return Ok(None);
            };
            if snapshot.content_kind != "binary" {
                return Err(DomainError::TextHeadNotBinary);
            }
            let sha256 = snapshot.binary_sha256.ok_or(DomainError::StateCorrupt {
                reason: "binary head without a binary sha",
            })?;
            let bytes = dohc_engine_storage::get_binary_blob(conn, &sha256)
                .map_err(DomainError::from)?
                .ok_or(DomainError::StateCorrupt {
                    reason: "binary head references a missing blob",
                })?;
            Ok(Some(BinaryHead {
                object_id,
                sha256,
                bytes,
            }))
        })
    }

    /// Read a binary blob only when the caller's workspace has a durable head,
    /// moment, or conflict-side reference to it. An unreferenced digest is indistinguishable
    /// from an unknown digest so this content-addressed read is not an
    /// existence oracle across workspace boundaries.
    pub fn read_binary_blob(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Option<BinaryBlobRead>, DomainError> {
        self.read_binary_blob_with_hydration(workspace_id, sha256, false)
    }

    /// Read a workspace-referenced blob with bytes hydrated even above the
    /// in-band cap. The framed daemon uses this only for bounded chunk egress;
    /// workspace reference checks remain identical to `read_binary_blob`.
    pub fn read_binary_blob_for_egress(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Option<BinaryBlobRead>, DomainError> {
        self.read_binary_blob_with_hydration(workspace_id, sha256, true)
    }

    fn read_binary_blob_with_hydration(
        &self,
        workspace_id: &str,
        sha256: &str,
        hydrate_over_cap: bool,
    ) -> Result<Option<BinaryBlobRead>, DomainError> {
        validate_identifier(workspace_id, "workspace_id")?;
        self.store.read_with(|conn| {
            let referenced: bool = conn
                .query_row(BINARY_BODY_HELD_SQL, params![workspace_id, sha256], |row| {
                    row.get(0)
                })
                .map_err(DomainError::sql_corrupt)?;
            if !referenced {
                return Ok(None);
            }
            // Metadata first: an over-cap answer must not hydrate (and
            // re-verify) up to a 64 MiB blob just to discard the bytes.
            let lengths: Option<(i64, i64)> = conn
                .query_row(
                    concat!(
                        "SELECT byte_length, ",
                        dohc_engine_storage::stored_binary_length_sql!("binary_blobs"),
                        " FROM binary_blobs WHERE sha256 = ?1"
                    ),
                    params![sha256],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            // The workspace holds a durable reference to this digest: a
            // missing blob row is store corruption, not an absent digest.
            let Some((byte_length, actual_length)) = lengths else {
                return Err(DomainError::StateCorrupt {
                    reason: "referenced binary blob is missing",
                });
            };
            if byte_length < 0 {
                return Err(DomainError::StateCorrupt {
                    reason: "binary blob has a negative recorded length",
                });
            }
            if byte_length != actual_length {
                return Err(DomainError::StateCorrupt {
                    reason: "binary blob length does not match its bytes",
                });
            }
            if byte_length as usize > INBAND_CONTENT_CAP_BYTES && !hydrate_over_cap {
                return Ok(Some(BinaryBlobRead {
                    byte_length,
                    bytes: None,
                }));
            }
            let bytes = dohc_engine_storage::get_binary_blob(conn, sha256)
                .map_err(DomainError::from)?
                .ok_or(DomainError::StateCorrupt {
                    reason: "referenced binary blob is missing",
                })?;
            Ok(Some(BinaryBlobRead {
                byte_length,
                bytes: Some(bytes),
            }))
        })
    }

    /// Read a text blob only when the caller's workspace has a durable head,
    /// fork base, moment, or conflict-side reference to it.
    pub fn read_text_blob(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Option<TextBlobRead>, DomainError> {
        self.read_text_blob_with_hydration(workspace_id, sha256, false)
    }

    /// Read a workspace-referenced text blob hydrated even above the in-band cap.
    pub fn read_text_blob_for_egress(
        &self,
        workspace_id: &str,
        sha256: &str,
    ) -> Result<Option<TextBlobRead>, DomainError> {
        self.read_text_blob_with_hydration(workspace_id, sha256, true)
    }

    fn read_text_blob_with_hydration(
        &self,
        workspace_id: &str,
        sha256: &str,
        hydrate_over_cap: bool,
    ) -> Result<Option<TextBlobRead>, DomainError> {
        validate_identifier(workspace_id, "workspace_id")?;
        self.store.read_with(|conn| {
            let referenced: bool = conn
                .query_row(TEXT_BODY_HELD_SQL, params![workspace_id, sha256], |row| {
                    row.get(0)
                })
                .map_err(DomainError::sql_corrupt)?;
            if !referenced {
                return Ok(None);
            }
            let lengths: Option<(i64, i64)> = text::lengths(conn, sha256)
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            let Some((byte_length, actual_length)) = lengths else {
                return Err(DomainError::StateCorrupt {
                    reason: "referenced text blob is missing",
                });
            };
            if byte_length < 0 {
                return Err(DomainError::StateCorrupt {
                    reason: "text blob has a negative recorded length",
                });
            }
            if byte_length != actual_length {
                return Err(DomainError::StateCorrupt {
                    reason: "text blob length does not match its text",
                });
            }
            if byte_length as usize > INBAND_CONTENT_CAP_BYTES && !hydrate_over_cap {
                return Ok(Some(TextBlobRead {
                    byte_length,
                    text: None,
                }));
            }
            let text = blob_text(conn, sha256)?.ok_or(DomainError::StateCorrupt {
                reason: "referenced text blob is missing",
            })?;
            if text_blob_sha256(&text) != sha256 {
                return Err(DomainError::StateCorrupt {
                    reason: "text blob digest does not match its text",
                });
            }
            Ok(Some(TextBlobRead {
                byte_length,
                text: Some(text),
            }))
        })
    }

    /// Read a text head with the body hydrated only under `cap` bytes —
    /// the byte length always returns. One query, one actor turn: no
    /// window where a concurrent write can grow the body between a size
    /// probe and the load, and an over-cap body never leaves SQLite.
    pub fn read_text_inband(
        &self,
        workspace_id: &str,
        version_id: &str,
        path: &str,
        cap: usize,
    ) -> Result<Option<InbandText>, DomainError> {
        let path = validate_addressable_plaintext_path(path)?;
        self.store.read_with(|conn| {
            if !version_exists(conn, workspace_id, version_id)? {
                return Err(DomainError::VersionNotFound);
            }
            let Some(object_id) = alias_object_id(conn, workspace_id, version_id, &path)? else {
                return Ok(None);
            };
            let Some(snapshot) = get_snapshot_meta(conn, workspace_id, version_id, &object_id)?
            else {
                return Ok(None);
            };
            if snapshot.content_kind == "binary" {
                let sha = snapshot.binary_sha256.ok_or(DomainError::StateCorrupt {
                    reason: "binary head without a binary sha",
                })?;
                let lengths: Option<(i64, i64)> = conn
                    .query_row(
                        concat!(
                            "SELECT byte_length, ",
                            dohc_engine_storage::stored_binary_length_sql!("binary_blobs"),
                            " FROM binary_blobs WHERE sha256 = ?1"
                        ),
                        [&sha],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .optional()
                    .map_err(DomainError::sql_corrupt)?;
                let Some((byte_length, actual_length)) = lengths else {
                    return Err(DomainError::StateCorrupt {
                        reason: "binary head references a missing blob",
                    });
                };
                if byte_length != actual_length {
                    return Err(DomainError::StateCorrupt {
                        reason: "binary blob length does not match its bytes",
                    });
                }
                return Ok(Some(InbandText {
                    workspace_id: workspace_id.to_owned(),
                    version_id: version_id.to_owned(),
                    object_id,
                    path,
                    content_kind: "binary".to_owned(),
                    text: Some(String::new()),
                    byte_length,
                    blob_sha256: sha,
                    updated_at_ms: snapshot.updated_at_ms,
                    latest_moment_id: snapshot.latest_moment_id,
                    metadata_origin: snapshot.metadata_origin,
                    metadata_summary: snapshot.metadata_summary,
                    metadata_correlation_id: snapshot.metadata_correlation_id,
                }));
            }
            if snapshot.content_kind != "text" {
                return Err(DomainError::StateCorrupt {
                    reason: "snapshot has an unknown content kind",
                });
            }
            let sha = snapshot.blob_sha256.ok_or(DomainError::StateCorrupt {
                reason: "text head without a text blob",
            })?;
            let row: Option<(i64, i64, Option<String>)> = text::capped(conn, &sha, cap as i64)
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            let Some((byte_length, actual_length, text)) = row else {
                return Err(DomainError::StateCorrupt {
                    reason: "text head references a missing blob",
                });
            };
            if byte_length != actual_length {
                return Err(DomainError::StateCorrupt {
                    reason: "text blob length does not match its text",
                });
            }
            Ok(Some(InbandText {
                workspace_id: workspace_id.to_owned(),
                version_id: version_id.to_owned(),
                object_id,
                path,
                content_kind: "text".to_owned(),
                text,
                byte_length,
                blob_sha256: sha,
                updated_at_ms: snapshot.updated_at_ms,
                latest_moment_id: snapshot.latest_moment_id,
                metadata_origin: snapshot.metadata_origin,
                metadata_summary: snapshot.metadata_summary,
                metadata_correlation_id: snapshot.metadata_correlation_id,
            }))
        })
    }

    /// Read a binary head with the bytes hydrated only under `cap` — the
    /// recorded byte length (integrity-checked against the stored bytes)
    /// always returns. One query, one actor turn, same rationale as
    /// [`Self::read_text_inband`].
    pub fn read_binary_inband(
        &self,
        workspace_id: &str,
        version_id: &str,
        path: &str,
        cap: usize,
    ) -> Result<Option<InbandBinary>, DomainError> {
        let path = validate_addressable_plaintext_path(path)?;
        self.store.read_with(|conn| {
            if !version_exists(conn, workspace_id, version_id)? {
                return Err(DomainError::VersionNotFound);
            }
            let Some(object_id) = alias_object_id(conn, workspace_id, version_id, &path)? else {
                return Ok(None);
            };
            let Some(snapshot) = get_snapshot_meta(conn, workspace_id, version_id, &object_id)?
            else {
                return Ok(None);
            };
            if snapshot.content_kind != "binary" {
                return Err(DomainError::TextHeadNotBinary);
            }
            let sha256 = snapshot.binary_sha256.ok_or(DomainError::StateCorrupt {
                reason: "binary head without a binary sha",
            })?;
            // Both guards in the hydration CASE: a corrupt row whose
            // recorded length lies small must not smuggle big bytes into
            // memory before the integrity check rejects it.
            let row: Option<(i64, i64, Option<Vec<u8>>)> = conn
                .query_row(
                    concat!(
                        "SELECT byte_length, ",
                        dohc_engine_storage::stored_binary_length_sql!("binary_blobs"),
                        ", CASE WHEN byte_length <= ?2 AND LENGTH(bytes) <= ?2 THEN bytes END \
                         FROM binary_blobs WHERE sha256 = ?1"
                    ),
                    rusqlite::params![sha256, cap as i64],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            let Some((recorded, actual, bytes)) = row else {
                return Err(DomainError::StateCorrupt {
                    reason: "binary head references a missing blob",
                });
            };
            if recorded != actual {
                return Err(DomainError::StateCorrupt {
                    reason: "binary blob length does not match its bytes",
                });
            }
            // Bytes that will be served are re-hashed (get_binary_blob
            // parity): bit-rot or tampering that preserves the length must
            // fail closed, never ship under the original content address.
            // Under-cap only — hashing <=48 KiB is trivial.
            if let Some(bytes) = &bytes {
                let mut hasher = Sha256::new();
                hasher.update(bytes);
                if hex(&hasher.finalize()) != sha256 {
                    return Err(DomainError::StateCorrupt {
                        reason: "binary blob bytes do not match their content address",
                    });
                }
            }
            Ok(Some(InbandBinary {
                object_id,
                sha256,
                byte_length: recorded,
                bytes,
            }))
        })
    }

    /// List every version in the workspace, ordered by
    /// `(created_at_ms, name, version_id)` (`versions-list-versions`).
    pub fn list_versions(&self, workspace_id: &str) -> Result<Vec<VersionRecord>, DomainError> {
        self.store.read_with(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT workspace_id, version_id, kind, name, created_at_ms, \
                     fork_version_id, fork_moment_id, archived_at_ms FROM versions WHERE workspace_id = ?1 \
                     ORDER BY created_at_ms, name, version_id",
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(params![workspace_id], map_version_row)
                .map_err(DomainError::sql_corrupt)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(DomainError::sql_corrupt)??);
            }
            Ok(out)
        })
    }

    /// A keyset page of moments, newest first, with a `limit + 1` probe cursor
    /// (`versions-list-moments`). Filters on version and/or object; a version
    /// filter that names an unknown version fails closed (`VersionNotFound`).
    pub fn list_moments(&self, query: &ListMomentsQuery) -> Result<MomentPage, DomainError> {
        self.list_moments_with_bodies(query, true)
    }

    /// Keyset page of moment metadata ordered by `moment_order DESC` without
    /// loading text bodies from SQLite.
    pub fn list_moments_metadata(
        &self,
        query: &ListMomentsQuery,
    ) -> Result<MomentPage, DomainError> {
        self.list_moments_with_bodies(query, false)
    }

    fn list_moments_with_bodies(
        &self,
        query: &ListMomentsQuery,
        hydrate_bodies: bool,
    ) -> Result<MomentPage, DomainError> {
        if query.limit <= 0 {
            return Err(DomainError::InvalidInput {
                reason: "limit must be positive",
            });
        }
        self.store.read_with(|conn| {
            let snapshot = text::ReadSnapshot::new(conn).map_err(DomainError::sql_corrupt)?;

            if let Some(version_id) = &query.version_id
                && !version_exists(conn, &query.workspace_id, version_id)?
            {
                return Err(DomainError::VersionNotFound);
            }

            // latest_moment_order under the same filter, ignoring the cursor.
            let latest = latest_moment_order(conn, query)?;

            // Probe limit+1 to detect a following page.
            let probe = query.limit.saturating_add(1);
            let mut sql = String::from(concat!("SELECT moment_order, moment_id, version_id, object_id, path, recorded_at_ms, \
                 operation, after_blob_sha256, before_present, before_blob_sha256, \
                 before_latest_moment_id, metadata_origin, metadata_summary, \
                 metadata_correlation_id, author_json, sync_record_only, \
                 COALESCE(after_content_kind, 'text'), after_binary.sha256, \
                 COALESCE(before_content_kind, 'text'), before_binary.sha256, \n             after_text_blob.sha256, \n             COALESCE(after_text_blob.byte_length, after_binary.byte_length), \n             before_text_blob.sha256, \n             COALESCE(before_text_blob.byte_length, before_binary.byte_length), \
             COALESCE(after_text_blob.byte_length, ", dohc_engine_storage::stored_binary_length_sql!("after_binary"), "), \
             COALESCE(before_text_blob.byte_length, ", dohc_engine_storage::stored_binary_length_sql!("before_binary"), "), \
             m.payload_before_path \
                 FROM moments m \
                 LEFT JOIN binary_blobs after_binary ON after_binary.sha256 = m.after_binary_sha256 \
                 LEFT JOIN binary_blobs before_binary ON before_binary.sha256 = m.before_binary_sha256 \n             LEFT JOIN blobs after_text_blob ON after_text_blob.sha256 = m.after_blob_sha256 \n             LEFT JOIN blobs before_text_blob ON before_text_blob.sha256 = m.before_blob_sha256 \
                 WHERE workspace_id = ?1 AND NOT EXISTS (SELECT 1 FROM materialization_jobs j \
                 WHERE j.workspace_id=m.workspace_id AND j.job_id='restore-delete-mat_'||m.moment_id)"));
            let mut binds: Vec<Box<dyn rusqlite::ToSql>> =
                vec![Box::new(query.workspace_id.clone())];
            if let Some(version_id) = &query.version_id {
                sql.push_str(" AND version_id = ?");
                sql.push_str(&(binds.len() + 1).to_string());
                binds.push(Box::new(version_id.clone()));
            }
            if let Some(object_id) = &query.object_id {
                sql.push_str(" AND object_id = ?");
                sql.push_str(&(binds.len() + 1).to_string());
                binds.push(Box::new(object_id.clone()));
            }
            if let Some(before) = query.before_moment_order {
                sql.push_str(" AND moment_order < ?");
                sql.push_str(&(binds.len() + 1).to_string());
                binds.push(Box::new(before));
            }
            sql.push_str(" ORDER BY moment_order DESC LIMIT ?");
            sql.push_str(&(binds.len() + 1).to_string());
            binds.push(Box::new(probe));

            let mut stmt = conn.prepare(&sql).map_err(DomainError::sql_corrupt)?;
            let bind_refs: Vec<&dyn rusqlite::ToSql> = binds.iter().map(|b| b.as_ref()).collect();
            let rows = stmt
                .query_map(bind_refs.as_slice(), map_moment_row)
                .map_err(DomainError::sql_corrupt)?;
            let mut moments = Vec::new();
            for row in rows {
                moments.push(row.map_err(DomainError::sql_corrupt)??);
            }

            let mut moments = if hydrate_bodies {
                hydrate_moments(conn, moments)?
            } else {
                moments.into_iter().map(|(moment, _, _)| moment).collect()
            };
            let next_before_moment_order = if moments.len() as i64 > query.limit {
                moments.truncate(query.limit as usize);
                moments.last().map(|m| m.moment_order)
            } else {
                None
            };
            snapshot.finish(
                Ok(MomentPage {
                    moments,
                    next_before_moment_order,
                    latest_moment_order: latest,
                }),
                DomainError::sql_corrupt,
            )
        })
    }

    /// List every snapshot in `version`, ordered by path.
    pub fn list_snapshots(
        &self,
        workspace_id: &str,
        version_id: &str,
    ) -> Result<Vec<SnapshotView>, DomainError> {
        self.list_snapshot_records(workspace_id, version_id)?
            .iter()
            .map(snapshot_view)
            .collect()
    }

    /// One page of snapshot metadata, ordered by path, using recorded byte lengths
    /// without reading bodies. Keyset: strictly after
    /// `after_path` (None = from the start).
    pub fn list_snapshot_metadata(
        &self,
        workspace_id: &str,
        version_id: &str,
        after_path: Option<&str>,
        limit: usize,
    ) -> Result<Vec<SnapshotMetadata>, DomainError> {
        self.store.read_with(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT s.object_id, s.path, \
                     CASE COALESCE(s.content_kind, 'text') \
                       WHEN 'binary' THEN bb.sha256 ELSE s.blob_sha256 END, \
                     CASE COALESCE(s.content_kind, 'text') \
                       WHEN 'binary' THEN bb.byte_length \
                       ELSE b.byte_length END, \
                     s.updated_at_ms, s.latest_moment_id, s.metadata_origin, \
                     s.metadata_summary, s.metadata_correlation_id, \
                     COALESCE(s.content_kind, 'text'), bb.sha256, \
                     EXISTS (SELECT 1 FROM ydoc_docs d \
                       WHERE d.workspace_id = s.workspace_id \
                         AND d.version_id = s.version_id \
                         AND d.object_id = s.object_id) FROM snapshots s \
                     LEFT JOIN blobs b ON b.sha256 = s.blob_sha256 \
                     LEFT JOIN binary_blobs bb ON bb.sha256 = s.binary_sha256 \
                     WHERE s.workspace_id = ?1 AND s.version_id = ?2 AND s.path > ?3 \
                     ORDER BY s.path LIMIT ?4",
                )
                .map_err(DomainError::sql_corrupt)?;
            let rows = stmt
                .query_map(
                    rusqlite::params![
                        workspace_id,
                        version_id,
                        after_path.unwrap_or(""),
                        limit as i64
                    ],
                    |row| {
                        Ok(SnapshotMetadata {
                            object_id: row.get(0)?,
                            path: row.get(1)?,
                            sha256: row.get(2)?,
                            byte_length: row.get(3)?,
                            updated_at_ms: row.get(4)?,
                            latest_moment_id: row.get(5)?,
                            metadata_origin: row.get(6)?,
                            metadata_summary: row.get(7)?,
                            metadata_correlation_id: row.get(8)?,
                            content_kind: row.get(9)?,
                            binary_sha256: row.get(10)?,
                            has_ydoc_marker: row.get(11)?,
                        })
                    },
                )
                .map_err(DomainError::sql_corrupt)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(DomainError::sql_corrupt)?;
            // The LEFT JOINs exist to classify kind — never to launder a
            // broken FK into nulls: a text head must have sized text, a
            // binary head its sha (get_snapshot raises the same invariant).
            for row in &rows {
                let sound = match row.content_kind.as_str() {
                    "text" => true,
                    "binary" => row.binary_sha256.is_some(),
                    _ => false,
                };
                if !sound {
                    return Err(DomainError::StateCorrupt {
                        reason: "snapshot references a missing blob row",
                    });
                }
            }
            Ok(rows)
        })
    }

    /// Durable snapshot records for `version`, ordered by path.
    pub(crate) fn list_snapshot_records(
        &self,
        workspace_id: &str,
        version_id: &str,
    ) -> Result<Vec<SnapshotRecord>, DomainError> {
        self.store.read_with(|conn| {
            let snapshot = text::ReadSnapshot::new(conn).map_err(DomainError::sql_corrupt)?;

            let mut stmt = conn
                .prepare_cached(
                    "SELECT s.object_id, s.path, b.sha256, s.blob_sha256, s.updated_at_ms, \
                     s.latest_moment_id, s.metadata_origin, s.metadata_summary, \
                     s.metadata_correlation_id, COALESCE(s.content_kind, 'text'), \
                     bb.sha256 FROM snapshots s \
                     LEFT JOIN blobs b ON b.sha256 = s.blob_sha256 \
                     LEFT JOIN binary_blobs bb ON bb.sha256 = s.binary_sha256 \
                     WHERE s.workspace_id = ?1 AND s.version_id = ?2 ORDER BY s.path",
                )
                .map_err(DomainError::sql_corrupt)?;
            let ws = workspace_id.to_owned();
            let ver = version_id.to_owned();
            let rows = stmt
                .query_map(params![workspace_id, version_id], move |row| {
                    map_snapshot_row(row, &ws, &ver)
                })
                .map_err(DomainError::sql_corrupt)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(DomainError::sql_corrupt)??);
            }
            snapshot.finish(hydrate_snapshots(conn, out), DomainError::sql_corrupt)
        })
    }

    /// Content-aware fork-base records for `version` (see
    /// [`Self::list_snapshot_records`]).
    pub(crate) fn list_fork_base_records(
        &self,
        workspace_id: &str,
        version_id: &str,
    ) -> Result<Vec<SnapshotRecord>, DomainError> {
        self.store.read_with(|conn| {
            let snapshot = text::ReadSnapshot::new(conn).map_err(DomainError::sql_corrupt)?;

            let mut stmt = conn
                .prepare_cached(
                    "SELECT f.object_id, f.path, b.sha256, f.blob_sha256, f.updated_at_ms, \
                     f.latest_moment_id, f.metadata_origin, f.metadata_summary, \
                     f.metadata_correlation_id, COALESCE(f.content_kind, 'text'), \
                     bb.sha256 FROM fork_base_snapshots f \
                     LEFT JOIN blobs b ON b.sha256 = f.blob_sha256 \
                     LEFT JOIN binary_blobs bb ON bb.sha256 = f.binary_sha256 \
                     WHERE f.workspace_id = ?1 AND f.version_id = ?2 ORDER BY f.path",
                )
                .map_err(DomainError::sql_corrupt)?;
            let ws = workspace_id.to_owned();
            let ver = version_id.to_owned();
            let rows = stmt
                .query_map(params![workspace_id, version_id], move |row| {
                    map_snapshot_row(row, &ws, &ver)
                })
                .map_err(DomainError::sql_corrupt)?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row.map_err(DomainError::sql_corrupt)??);
            }
            snapshot.finish(hydrate_snapshots(conn, out), DomainError::sql_corrupt)
        })
    }

    /// Fetch a single moment by id, or `None`.
    pub fn get_moment(
        &self,
        workspace_id: &str,
        moment_id: &str,
    ) -> Result<Option<MomentRecord>, DomainError> {
        self.store.read_with(|conn| {
            let staged: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM materialization_jobs \
                     WHERE workspace_id=?1 AND job_id='restore-delete-mat_'||?2)",
                    params![workspace_id, moment_id],
                    |row| row.get(0),
                )
                .map_err(DomainError::sql_corrupt)?;
            let Some(mut moment) = (if staged {
                None
            } else {
                get_moment(conn, workspace_id, moment_id)?
            }) else {
                return Ok(None);
            };
            moment.author_json = conn
                .query_row(
                    &format!(
                        "SELECT {} FROM moments m WHERE m.workspace_id=?1 AND m.moment_id=?2",
                        history::credited_author("m", None)
                    ),
                    params![workspace_id, moment_id],
                    |row| row.get(0),
                )
                .map_err(DomainError::sql_corrupt)?;
            Ok(Some(moment))
        })
    }

    /// The workspace's active version, resolving a missing `active_versions` row
    /// to the main version (`versions-get-active-version`). Fails closed if
    /// neither resolves.
    pub fn get_active_version(&self, workspace_id: &str) -> Result<VersionRecord, DomainError> {
        self.store
            .read_with(|conn| get_active_version_in(conn, workspace_id))
    }

    /// Validate a named-version request without mutating the store.
    ///
    /// Returns the existing version for an exact idempotent replay. Callers
    /// that perform expensive or destructive preparation before the fork use
    /// this as a preflight, then call [`Self::create_named_version`] afterward
    /// so the same checks run again at the mutation boundary.
    pub fn preflight_create_named_version(
        &self,
        input: &CreateNamedVersion,
    ) -> Result<Option<VersionRecord>, DomainError> {
        validate_identifier(&input.workspace_id, "workspace_id")?;
        validate_identifier(&input.new_version_id, "version_id")?;
        validate_identifier(&input.from_version_id, "version_id")?;
        if input.name.is_empty() || input.name.trim() != input.name {
            return Err(DomainError::InvalidVersionName);
        }

        let payload_hash = hash_fields(&[
            input.new_version_id.as_bytes(),
            input.name.as_bytes(),
            input.from_version_id.as_bytes(),
        ]);
        let ws = &input.workspace_id;
        self.store.read_with(|conn| {
            require_unarchived_version(conn, ws, &input.from_version_id)?;
            if let Some(request_id) = &input.request_id
                && let Some(recorded) = lookup_request(conn, request_id)?
            {
                if recorded.payload_hash != payload_hash {
                    return Err(DomainError::IdempotencyKeyReuseMismatch);
                }
                return get_version(conn, ws, &input.new_version_id)?
                    .map(Some)
                    .ok_or(DomainError::StateCorrupt {
                        reason: "version request ledger resolves to no version",
                    });
            }
            if name_taken(conn, ws, &input.name)? {
                return Err(DomainError::VersionNameConflict);
            }
            if version_exists(conn, ws, &input.new_version_id)? {
                return Err(DomainError::DuplicateId);
            }
            Ok(None)
        })
    }

    /// Fork a new named version from `from_version_id`, copying its snapshots
    /// and path aliases and recording durable `fork_base_snapshots`
    /// (`versions-create-named-version`). Journals a `version.create` op. The
    /// fork point is the latest NON-`sync_record_only` moment, so a peer
    /// divergence marker can never become the fork point.
    pub fn create_named_version(
        &mut self,
        input: &CreateNamedVersion,
        faults: &dyn FaultInjector,
    ) -> Result<VersionRecord, DomainError> {
        self.create_named_version_with(input, faults, |_, _| Ok(()))
    }

    /// Fork a named version with a caller-supplied same-transaction side effect.
    pub fn create_named_version_with<F>(
        &mut self,
        input: &CreateNamedVersion,
        faults: &dyn FaultInjector,
        after: F,
    ) -> Result<VersionRecord, DomainError>
    where
        F: FnOnce(&Transaction<'_>, &VersionRecord) -> Result<(), DomainError>,
    {
        validate_identifier(&input.workspace_id, "workspace_id")?;
        validate_identifier(&input.new_version_id, "version_id")?;
        validate_identifier(&input.from_version_id, "version_id")?;
        if input.name.is_empty() || input.name.trim() != input.name {
            return Err(DomainError::InvalidVersionName);
        }

        let payload_hash = hash_fields(&[
            input.new_version_id.as_bytes(),
            input.name.as_bytes(),
            input.from_version_id.as_bytes(),
        ]);

        let ws = &input.workspace_id;
        let prep = self.store.read_with(|conn| {
            require_unarchived_version(conn, ws, &input.from_version_id)?;
            if let Some(request_id) = &input.request_id
                && let Some(recorded) = lookup_request(conn, request_id)?
            {
                if recorded.payload_hash != payload_hash {
                    return Err(DomainError::IdempotencyKeyReuseMismatch);
                }
                return Ok(ForkPrep::Deduped);
            }
            if name_taken(conn, ws, &input.name)? {
                return Err(DomainError::VersionNameConflict);
            }
            if version_exists(conn, ws, &input.new_version_id)? {
                return Err(DomainError::DuplicateId);
            }
            let fork_moment_id = latest_materialized_moment_id(conn, ws, &input.from_version_id)?;
            Ok(ForkPrep::Apply { fork_moment_id })
        })?;

        let fork_moment_id = match prep {
            ForkPrep::Deduped => {
                return self.require_version(ws, &input.new_version_id);
            }
            ForkPrep::Apply { fork_moment_id } => fork_moment_id,
        };

        let record = VersionRecord {
            workspace_id: ws.clone(),
            version_id: input.new_version_id.clone(),
            kind: VersionKind::Named,
            name: input.name.clone(),
            created_at_ms: input.now_ms,
            fork_version_id: Some(input.from_version_id.clone()),
            fork_moment_id: fork_moment_id.clone(),
            archived_at_ms: None,
        };

        let outcome = self.store.write_with(faults, |tx| {
            tx.execute(
                "INSERT INTO versions \
                 (workspace_id, version_id, kind, name, created_at_ms, fork_version_id, fork_moment_id) \
                 VALUES (?1, ?2, 'named', ?3, ?4, ?5, ?6)",
                params![
                    ws,
                    input.new_version_id,
                    input.name,
                    input.now_ms,
                    input.from_version_id,
                    fork_moment_id,
                ],
            )
            .map_err(DomainError::sql_persist)?;
            // Copy the fork point's aliases and snapshots into the new version,
            // and freeze a durable fork-base snapshot for later three-way compare.
            tx.execute(
                "INSERT INTO path_aliases (workspace_id, version_id, path, object_id) \
                 SELECT workspace_id, ?2, path, object_id FROM path_aliases \
                 WHERE workspace_id = ?1 AND version_id = ?3",
                params![ws, input.new_version_id, input.from_version_id],
            )
            .map_err(DomainError::sql_persist)?;
            tx.execute(
                "INSERT INTO snapshots \
                  (workspace_id, version_id, object_id, path, blob_sha256, updated_at_ms, \
                   latest_moment_id, metadata_origin, metadata_summary, \
                   metadata_correlation_id, content_kind, binary_sha256) \
                  SELECT workspace_id, ?2, object_id, path, blob_sha256, updated_at_ms, \
                   latest_moment_id, metadata_origin, metadata_summary, \
                   metadata_correlation_id, content_kind, binary_sha256 FROM snapshots \
                 WHERE workspace_id = ?1 AND version_id = ?3",
                params![ws, input.new_version_id, input.from_version_id],
            )
            .map_err(DomainError::sql_persist)?;
            tx.execute(
                "INSERT INTO fork_base_snapshots \
                  (workspace_id, version_id, object_id, path, blob_sha256, updated_at_ms, \
                   latest_moment_id, metadata_origin, metadata_summary, \
                   metadata_correlation_id, content_kind, binary_sha256) \
                  SELECT workspace_id, ?2, object_id, path, blob_sha256, updated_at_ms, \
                   latest_moment_id, metadata_origin, metadata_summary, \
                   metadata_correlation_id, content_kind, binary_sha256 FROM snapshots \
                 WHERE workspace_id = ?1 AND version_id = ?3",
                params![ws, input.new_version_id, input.from_version_id],
            )
            .map_err(DomainError::sql_persist)?;
            dohc_engine_storage::links::copy_version_in_tx(
                tx, ws, &input.from_version_id, &input.new_version_id,
            ).map_err(DomainError::sql_persist)?;
            crate::secrets::fork_version_in_tx(
                tx,
                ws,
                &input.from_version_id,
                &input.new_version_id,
            )?;
            record_request(tx, input.request_id.as_deref(), &payload_hash, 0, input.now_ms, "versioned")?;
            after(tx, &record)?;
            Ok::<_, DomainError>(record.clone())
        })?;
        committed(outcome)
    }

    /// Set the workspace's active version (the restore primitive). Both the
    /// restored version and the previously-active one keep all their rows — the
    /// conflict invariant that restore preserves both sides (`versions-set-active-version`).
    /// Not journaled.
    pub fn set_active_version(
        &mut self,
        workspace_id: &str,
        version_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<VersionRecord, DomainError> {
        let ws = workspace_id.to_owned();
        let ver = version_id.to_owned();
        let outcome = self.store.write_with(faults, |tx| {
            let record = get_version(tx, &ws, &ver)?.ok_or(DomainError::VersionNotFound)?;
            if record.archived_at_ms.is_some() {
                return Err(DomainError::InvalidInput {
                    reason: "version-archived",
                });
            }
            ensure_no_pending_undo_in(tx, &ws)?;
            tx.execute(
                "INSERT INTO active_versions (workspace_id, version_id) VALUES (?1, ?2) \
                 ON CONFLICT(workspace_id) DO UPDATE SET version_id = excluded.version_id",
                params![ws, ver],
            )
            .map_err(DomainError::sql_persist)?;
            Ok::<_, DomainError>(record)
        })?;
        committed(outcome)
    }

    pub fn set_version_archived(
        &mut self,
        workspace_id: &str,
        version_id: &str,
        archived_at_ms: Option<i64>,
        faults: &dyn FaultInjector,
    ) -> Result<VersionRecord, DomainError> {
        let outcome = self.store.write_with(faults, |tx| {
            let record =
                get_version(tx, workspace_id, version_id)?.ok_or(DomainError::VersionNotFound)?;
            if record.kind == VersionKind::Main {
                return Err(DomainError::InvalidInput {
                    reason: "version-is-main",
                });
            }
            if archived_at_ms.is_some() {
                if get_active_version_in(tx, workspace_id)?.version_id == version_id {
                    return Err(DomainError::InvalidInput {
                        reason: "version-is-active",
                    });
                }
                let has_open_conflicts: bool = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM conflicts WHERE workspace_id = ?1 \
                         AND status = 'open' \
                         AND (source_version_id = ?2 OR target_version_id = ?2))",
                        params![workspace_id, version_id],
                        |row| row.get(0),
                    )
                    .map_err(DomainError::sql_corrupt)?;
                if has_open_conflicts {
                    return Err(DomainError::InvalidInput {
                        reason: "version-has-open-conflicts",
                    });
                }
            }
            tx.execute(
                "UPDATE versions SET archived_at_ms = ?3 WHERE workspace_id = ?1 AND version_id = ?2",
                params![workspace_id, version_id, archived_at_ms],
            )
            .map_err(DomainError::sql_persist)?;
            Ok::<_, DomainError>(VersionRecord {
                archived_at_ms,
                ..record
            })
        })?;
        committed(outcome)
    }

    fn require_version(
        &self,
        workspace_id: &str,
        version_id: &str,
    ) -> Result<VersionRecord, DomainError> {
        self.store
            .read_with(|conn| get_version(conn, workspace_id, version_id))?
            .ok_or(DomainError::VersionNotFound)
    }
}

pub(crate) fn require_unarchived_version(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<(), DomainError> {
    let archived: Option<Option<i64>> = conn
        .query_row(
            "SELECT archived_at_ms FROM versions WHERE workspace_id = ?1 AND version_id = ?2",
            params![workspace_id, version_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    match archived {
        None => Err(DomainError::VersionNotFound),
        Some(Some(_)) => Err(DomainError::InvalidInput {
            reason: "version-archived",
        }),
        Some(None) => Ok(()),
    }
}

pub(crate) fn require_writable_version(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    metadata_origin: &str,
) -> Result<(), DomainError> {
    if metadata_origin == "sync" {
        return version_exists(conn, workspace_id, version_id)?
            .then_some(())
            .ok_or(DomainError::VersionNotFound);
    }
    require_unarchived_version(conn, workspace_id, version_id)
}

/// Ensure the workspace's main version inside the caller's transaction.
///
/// Capture uses this seam so root-identity validation, first-version
/// bootstrap, and the captured file commit share one rollback boundary.
pub fn ensure_main_version_in_tx(
    tx: &Connection,
    workspace_id: &str,
    main_version_id: &str,
    now_ms: i64,
) -> Result<VersionRecord, DomainError> {
    validate_identifier(workspace_id, "workspace_id")?;
    validate_identifier(main_version_id, "version_id")?;

    if let Some(existing_main) = workspace_main_version_id(tx, workspace_id)? {
        return get_version(tx, workspace_id, &existing_main)?.ok_or(DomainError::VersionNotFound);
    }

    tx.execute(
        "INSERT INTO versioned_workspaces (workspace_id, main_version_id) VALUES (?1, ?2)",
        params![workspace_id, main_version_id],
    )
    .map_err(DomainError::sql_persist)?;
    tx.execute(
        "INSERT INTO versions \
         (workspace_id, version_id, kind, name, created_at_ms, fork_version_id, fork_moment_id) \
         VALUES (?1, ?2, 'main', 'Main', ?3, NULL, NULL)",
        params![workspace_id, main_version_id, now_ms],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(VersionRecord {
        workspace_id: workspace_id.to_owned(),
        version_id: main_version_id.to_owned(),
        kind: VersionKind::Main,
        name: "Main".to_owned(),
        created_at_ms: now_ms,
        fork_version_id: None,
        fork_moment_id: None,
        archived_at_ms: None,
    })
}

/// `moments.before_present`. A replicated moment whose payload carries no
/// `before` is `Unrecorded`; it cannot be rolled back.
#[derive(Clone, Copy, PartialEq, Eq)]
enum MomentBeforeState {
    Unrecorded,
    Absent,
    Present,
}

impl MomentBeforeState {
    fn from_db(value: i64) -> Result<Self, DomainError> {
        match value {
            0 => Ok(MomentBeforeState::Unrecorded),
            1 => Ok(MomentBeforeState::Absent),
            2 => Ok(MomentBeforeState::Present),
            _ => Err(DomainError::StateCorrupt {
                reason: "unknown moment before-present state",
            }),
        }
    }
}

/// Pre-transaction decision for a fork.
enum ForkPrep {
    Deduped,
    Apply { fork_moment_id: Option<String> },
}

/// The shared reservation check for the capture-owned metadata origin.
fn reject_reserved_capture_origin(metadata_origin: &str) -> Result<(), DomainError> {
    if is_capture_recovery_origin(metadata_origin) {
        return Err(DomainError::InvalidInput {
            reason: "capture recovery origin is reserved for autonomous capture",
        });
    }
    if metadata_origin == CAPTURE_ORIGIN {
        return Err(DomainError::InvalidInput {
            reason: "metadata origin 'capture' is reserved for autonomous capture",
        });
    }
    Ok(())
}

/// Resolve the active version within the caller's transaction or read snapshot.
pub fn get_active_version_in(
    conn: &Connection,
    workspace_id: &str,
) -> Result<VersionRecord, DomainError> {
    let active_id: Option<String> = conn
        .query_row(
            "SELECT version_id FROM active_versions WHERE workspace_id = ?1",
            params![workspace_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    let version_id = match active_id {
        Some(id) if version_exists(conn, workspace_id, &id)? => id,
        _ => {
            workspace_main_version_id(conn, workspace_id)?.ok_or(DomainError::WorkspaceNotFound)?
        }
    };
    get_version(conn, workspace_id, &version_id)?.ok_or(DomainError::StateCorrupt {
        reason: "active version row resolves to no version",
    })
}

/// Whether `version_id` is the workspace version mirrored by the working tree.
/// A missing explicit active row falls back to the canonical main version.
pub(crate) fn version_is_active(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<bool, DomainError> {
    let active_version: Option<String> = conn
        .query_row(
            "SELECT COALESCE(                (SELECT version_id FROM active_versions WHERE workspace_id = ?1),                (SELECT main_version_id FROM versioned_workspaces WHERE workspace_id = ?1))",
            params![workspace_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(active_version.as_deref() == Some(version_id))
}

pub(crate) fn write_result_from_moment(
    conn: &Connection,
    workspace_id: &str,
    moment: MomentRecord,
    deduped: bool,
) -> Result<WriteResult, DomainError> {
    if moment.after_content_kind != "text" {
        return Err(DomainError::StateCorrupt {
            reason: "deduped text write points at non-text content",
        });
    }
    let blob_sha256 = moment
        .after_blob_sha256
        .clone()
        .ok_or(DomainError::StateCorrupt {
            reason: "deduped text write moment has no text blob",
        })?;
    let text = blob_text(conn, &blob_sha256)?.ok_or(DomainError::StateCorrupt {
        reason: "deduped write moment blob missing",
    })?;
    write_result_with_text(conn, workspace_id, moment, text, blob_sha256, deduped)
}

/// A write result whose head is `moment`, with `text` as the head's content.
pub(crate) fn write_result_with_text(
    conn: &Connection,
    workspace_id: &str,
    moment: MomentRecord,
    text: String,
    blob_sha256: String,
    deduped: bool,
) -> Result<WriteResult, DomainError> {
    let object = get_file_object(conn, workspace_id, &moment.object_id)?.ok_or(
        DomainError::StateCorrupt {
            reason: "deduped write moment object missing",
        },
    )?;
    Ok(WriteResult {
        pending_placement: false,
        released_capture_hold: false,
        object,
        snapshot: TextSnapshot {
            workspace_id: workspace_id.to_owned(),
            version_id: moment.version_id.clone(),
            object_id: moment.object_id.clone(),
            path: moment.path.clone(),
            text,
            blob_sha256,
            updated_at_ms: moment.recorded_at_ms,
            latest_moment_id: moment.moment_id.clone(),
            metadata_origin: moment.metadata_origin.clone(),
            metadata_summary: moment.metadata_summary.clone(),
            metadata_correlation_id: moment.metadata_correlation_id.clone(),
        },
        moment,
        deduped,
        automation_claims: Vec::new(),
        added_record: false,
    })
}

fn committed<T>(outcome: TxnOutcome<T>) -> Result<T, DomainError> {
    match outcome {
        TxnOutcome::Committed(value) => Ok(value),
        // A crash fault fired: surface it as persist-failed so a caller that did
        // not opt into fault handling still fails closed. The crash traces use
        // the storage seam directly (via the store) to assert the durable truth.
        TxnOutcome::Crashed { .. } => Err(DomainError::Storage(StorageError::persist_public(
            std::io::Error::other("crash fault fired before ack"),
        ))),
    }
}

/// Validates a required caller-minted write identifier: non-empty and inside
/// the engine-wide length bound, so no route can store one an answer could not
/// then carry. The identifiers a caller may leave empty take
/// [`bounded_identifier`] instead.
pub(crate) fn validate_identifier(value: &str, field: &'static str) -> Result<(), DomainError> {
    if value.is_empty() {
        return Err(DomainError::InvalidInput {
            reason: match field {
                "workspace_id" => "workspace_id must not be empty",
                "moment_id" => "moment_id must not be empty",
                "object_id" => "object_id must not be empty",
                "expected_object_id" => "expected_object_id must not be empty",
                _ => "version_id must not be empty",
            },
        });
    }
    bounded_identifier(value, field)
}

/// The length half alone, for the identifiers a caller may legitimately leave
/// empty: `object_id` is minted only when a write lands on an unaliased path,
/// and the resolve moment ids are spent only by the branch that writes or
/// deletes.
pub(crate) fn bounded_identifier(value: &str, field: &'static str) -> Result<(), DomainError> {
    if value.len() > MAX_IDENTIFIER_BYTES {
        return Err(DomainError::IdentifierTooLong {
            field,
            limit_bytes: MAX_IDENTIFIER_BYTES,
            observed_bytes: value.len(),
        });
    }
    Ok(())
}

pub(crate) fn validate_moment_id(value: &str) -> Result<(), DomainError> {
    validate_identifier(value, "moment_id")?;
    if value.contains('\u{1f}') {
        return Err(DomainError::InvalidInput {
            reason: "moment_id contains a reserved character",
        });
    }
    Ok(())
}

pub fn validate_moment_metadata(
    metadata_origin: &str,
    summary: Option<&str>,
    correlation_id: Option<&str>,
    author_json: Option<&str>,
) -> Result<(), DomainError> {
    for field in [Some(metadata_origin), summary, correlation_id]
        .into_iter()
        .flatten()
    {
        if field.len() > MAX_METADATA_FIELD_BYTES {
            return Err(DomainError::PayloadTooLarge {
                constraint: "MAX_METADATA_FIELD_BYTES",
                limit_bytes: MAX_METADATA_FIELD_BYTES,
                observed_bytes: field.len(),
            });
        }
    }
    let Some(author_json) = author_json else {
        return Ok(());
    };
    if author_json.len() > MAX_AUTHOR_JSON_BYTES {
        return Err(DomainError::PayloadTooLarge {
            constraint: "MAX_AUTHOR_JSON_BYTES",
            limit_bytes: MAX_AUTHOR_JSON_BYTES,
            observed_bytes: author_json.len(),
        });
    }
    // A moment records its authors as a nonempty list of objects; a moment
    // that names none records NULL.
    let authors = match serde_json::from_str::<serde_json::Value>(author_json) {
        Ok(serde_json::Value::Array(authors)) if !authors.is_empty() => authors,
        _ => {
            return Err(DomainError::InvalidInput {
                reason: "moment authors must be a nonempty list",
            });
        }
    };
    if authors.len() > MAX_MOMENT_AUTHORS {
        return Err(DomainError::InvalidInput {
            reason: "moment author count exceeds its limit",
        });
    }
    for author in &authors {
        let Some(author) = author.as_object() else {
            return Err(DomainError::InvalidInput {
                reason: "moment authors must be a nonempty list",
            });
        };
        for field in [
            "agentId",
            "agentName",
            "automationId",
            "humanId",
            "onBehalfOf",
            "agentRunId",
            "principalId",
            "grantId",
        ] {
            let Some(value) = author.get(field).and_then(serde_json::Value::as_str) else {
                continue;
            };
            if value.len() > MAX_AUTHOR_FIELD_BYTES {
                return Err(DomainError::PayloadTooLarge {
                    constraint: "MAX_AUTHOR_FIELD_BYTES",
                    limit_bytes: MAX_AUTHOR_FIELD_BYTES,
                    observed_bytes: value.len(),
                });
            }
        }
    }
    Ok(())
}

/// Minimal path floor for the calibration slice. This is not the full
/// `validateUserWritePath` parity — normalization (NFC, forward-slash),
/// percent-decoding, and the complete reserved-name set are owned by the
/// `dohc-engine-files` path-floor shard. It rejects the high-value cases so a
/// clearly-unsafe path never becomes a durable alias/moment here.
pub(crate) fn validate_path(path: &str) -> Result<(), DomainError> {
    if path.is_empty() {
        return Err(DomainError::InvalidPath {
            reason: "path must not be empty",
        });
    }
    if path.contains('\0') {
        return Err(DomainError::InvalidPath {
            reason: "path must not contain NUL",
        });
    }
    // POSIX-absolute, Windows backslash / UNC, or drive-letter absolute.
    if path.starts_with('/') || path.contains('\\') || path.as_bytes().get(1) == Some(&b':') {
        return Err(DomainError::InvalidPath {
            reason: "path must be workspace-relative (no absolute or backslash forms)",
        });
    }
    if path.contains("..") {
        return Err(DomainError::InvalidPath {
            reason: "path must not contain traversal segments",
        });
    }
    if path.split('/').any(|segment| {
        dohc_engine_files::floor::segment_is_ignored(&dohc_engine_files::floor::reserved_key(
            segment,
        ))
    }) {
        return Err(DomainError::InvalidPath {
            reason: "path must not target the reserved .dohc directory",
        });
    }
    Ok(())
}

/// Normalize a tracked workspace path through the shared engine-files policy.
pub fn normalize_tracked_workspace_path(path: &str) -> Result<String, DomainError> {
    use dohc_engine_files::policy::{PathClassification, classify_engine_file_path_normalized};

    let (classification, normalized) = classify_engine_file_path_normalized(path);
    if classification != PathClassification::Tracked {
        return Err(DomainError::InvalidPath {
            reason: "path is not eligible for plaintext storage",
        });
    }
    normalized.ok_or(DomainError::InvalidPath {
        reason: "tracked path is missing its normalized form",
    })
}

/// Store-door guard for operations that introduce a plaintext alias. Only a
/// tracked classification is eligible, and the returned key is canonical.
pub fn validate_plaintext_storable_path(path: &str) -> Result<String, DomainError> {
    let normalized = normalize_tracked_workspace_path(path)?;
    validate_path(path)?;
    Ok(normalized)
}

/// Normalize a path used only to address an existing plaintext alias. Secret
/// paths are allowed so an absent/secret lookup reports absence honestly;
/// structurally invalid, reserved, and ignored paths remain rejected.
pub fn validate_addressable_plaintext_path(path: &str) -> Result<String, DomainError> {
    use dohc_engine_files::policy::{PathClassification, classify_engine_file_path_normalized};

    let (classification, normalized) = classify_engine_file_path_normalized(path);
    if classification == PathClassification::Ignored {
        return Err(DomainError::InvalidPath {
            reason: "path is not addressable plaintext content",
        });
    }
    validate_path(path)?;
    normalized.ok_or(DomainError::InvalidPath {
        reason: "addressable path is missing its normalized form",
    })
}

fn workspace_main_version_id(
    conn: &Connection,
    workspace_id: &str,
) -> Result<Option<String>, DomainError> {
    conn.query_row(
        "SELECT main_version_id FROM versioned_workspaces WHERE workspace_id = ?1",
        params![workspace_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(DomainError::sql_corrupt)
}

fn version_exists(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<bool, DomainError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM versions WHERE workspace_id = ?1 AND version_id = ?2",
            params![workspace_id, version_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(found.is_some())
}

fn name_taken(conn: &Connection, workspace_id: &str, name: &str) -> Result<bool, DomainError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM versions WHERE workspace_id = ?1 AND name = ?2",
            params![workspace_id, name],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(found.is_some())
}

pub(crate) fn moment_exists(
    conn: &Connection,
    workspace_id: &str,
    moment_id: &str,
) -> Result<bool, DomainError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 WHERE \
             EXISTS (SELECT 1 FROM moments WHERE workspace_id = ?1 AND moment_id = ?2) OR \
             EXISTS (SELECT 1 FROM secret_moments WHERE workspace_id = ?1 AND moment_id = ?2)",
            params![workspace_id, moment_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(found.is_some())
}

/// True when the object id owns a live `path_aliases` row anywhere in the
/// workspace. Public so ydoc.open can refuse reusing a derived id that
/// capture's locked resolution would disambiguate instead (rename edge).
pub fn object_has_live_alias(
    conn: &Connection,
    workspace_id: &str,
    object_id: &str,
) -> Result<bool, DomainError> {
    let found: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM path_aliases WHERE workspace_id = ?1 AND object_id = ?2 LIMIT 1",
            params![workspace_id, object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    Ok(found.is_some())
}

pub(crate) fn get_file_object(
    conn: &Connection,
    workspace_id: &str,
    object_id: &str,
) -> Result<Option<FileObjectRecord>, DomainError> {
    conn.query_row(
        "SELECT workspace_id, object_id, created_at_ms FROM file_objects \
         WHERE workspace_id = ?1 AND object_id = ?2",
        params![workspace_id, object_id],
        |row| {
            Ok(FileObjectRecord {
                workspace_id: row.get(0)?,
                object_id: row.get(1)?,
                created_at_ms: row.get(2)?,
            })
        },
    )
    .optional()
    .map_err(DomainError::sql_corrupt)
}

fn blob_text(conn: &Connection, sha256: &str) -> Result<Option<String>, DomainError> {
    text::read(conn, sha256)
        .optional()
        .map_err(DomainError::sql_corrupt)
}

const ALIAS_OBJECT_ID_SQL: &str =
    "SELECT object_id FROM path_aliases WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3";

fn alias_object_id(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<Option<String>, DomainError> {
    conn.query_row(
        ALIAS_OBJECT_ID_SQL,
        params![workspace_id, version_id, path],
        |row| row.get(0),
    )
    .optional()
    .map_err(DomainError::sql_corrupt)
}

const NEXT_MOMENT_ORDER_SQL: &str = "\
SELECT MAX(
    COALESCE((SELECT MAX(moment_order) FROM moments), 0),
    COALESCE((
        SELECT MAX(target_generation)
        FROM materialization_jobs
        WHERE job_id NOT GLOB 'version-switch-mat_*'
          AND job_id NOT GLOB 'version-switch-secret-mat_*'
    ), 0)
)";

pub(crate) fn next_moment_order(conn: &Connection) -> Result<i64, DomainError> {
    // Ordinary materialization rows are the durable high-water mark when
    // rollback history surgery removes a tip moment. Pending and terminal
    // mutation/restore jobs guarantee that every later mutation is strictly
    // newer than an already-issued compensating restore. Version-switch
    // projections use snapshot timestamps as generations, so they are a
    // separate ordering domain and must not advance the mutation sequence.
    let max: i64 = conn
        .query_row(NEXT_MOMENT_ORDER_SQL, [], |row| row.get(0))
        .map_err(DomainError::sql_corrupt)?;
    max.checked_add(1).ok_or(DomainError::StateCorrupt {
        reason: "moment order high water is exhausted",
    })
}

fn latest_moment_order(
    conn: &Connection,
    query: &ListMomentsQuery,
) -> Result<Option<i64>, DomainError> {
    let mut sql = String::from(
        "SELECT MAX(moment_order) FROM moments m WHERE workspace_id = ?1 AND NOT EXISTS (SELECT 1 FROM materialization_jobs j WHERE j.workspace_id=m.workspace_id AND j.job_id='restore-delete-mat_'||m.moment_id)",
    );
    let mut binds: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(query.workspace_id.clone())];
    if let Some(version_id) = &query.version_id {
        sql.push_str(" AND version_id = ?");
        sql.push_str(&(binds.len() + 1).to_string());
        binds.push(Box::new(version_id.clone()));
    }
    if let Some(object_id) = &query.object_id {
        sql.push_str(" AND object_id = ?");
        sql.push_str(&(binds.len() + 1).to_string());
        binds.push(Box::new(object_id.clone()));
    }
    let bind_refs: Vec<&dyn rusqlite::ToSql> = binds.iter().map(|b| b.as_ref()).collect();
    conn.query_row(&sql, bind_refs.as_slice(), |row| row.get(0))
        .map_err(DomainError::sql_corrupt)
}

fn latest_materialized_moment_id(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<Option<String>, DomainError> {
    conn.query_row(
        concat!(
            "SELECT moment_id FROM moments \
         WHERE workspace_id = ?1 AND version_id = ?2 \
           AND (sync_record_only IS NULL OR sync_record_only = 0) \
           AND ",
            crate::exclude_capture_recovery_sql!(),
            " \
         ORDER BY moment_order DESC LIMIT 1"
        ),
        params![workspace_id, version_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(DomainError::sql_corrupt)
}

/// The snapshot row without the text join — the in-band reads resolve
/// heads through this so an over-cap body is never copied out of SQLite
/// by the head lookup itself.
struct SnapshotMeta {
    content_kind: String,
    blob_sha256: Option<String>,
    binary_sha256: Option<String>,
    updated_at_ms: i64,
    latest_moment_id: String,
    metadata_origin: String,
    metadata_summary: Option<String>,
    metadata_correlation_id: Option<String>,
}

fn get_snapshot_meta(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<Option<SnapshotMeta>, DomainError> {
    conn.query_row(
        "SELECT COALESCE(content_kind, 'text'), blob_sha256, binary_sha256, \
         updated_at_ms, latest_moment_id, metadata_origin, metadata_summary, \
         metadata_correlation_id FROM snapshots \
         WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
        params![workspace_id, version_id, object_id],
        |row| {
            Ok(SnapshotMeta {
                content_kind: row.get(0)?,
                blob_sha256: row.get(1)?,
                binary_sha256: row.get(2)?,
                updated_at_ms: row.get(3)?,
                latest_moment_id: row.get(4)?,
                metadata_origin: row.get(5)?,
                metadata_summary: row.get(6)?,
                metadata_correlation_id: row.get(7)?,
            })
        },
    )
    .optional()
    .map_err(DomainError::sql_corrupt)
}

/// Resolve a recovery target by object, including its current rename.
pub fn recovery_snapshot_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<Option<TextSnapshot>, DomainError> {
    validate_identifier(workspace_id, "workspace_id")?;
    validate_identifier(version_id, "version_id")?;
    validate_identifier(object_id, "object_id")?;
    let Some(snapshot) = get_snapshot(conn, workspace_id, version_id, object_id)? else {
        return Ok(None);
    };
    if snapshot.content_kind == "binary" {
        return Err(DomainError::BinaryHeadNotText);
    }
    Ok(Some(snapshot_text_view(&snapshot)))
}

fn get_snapshot(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<Option<SnapshotRecord>, DomainError> {
    let snapshot = text::ReadSnapshot::new(conn).map_err(DomainError::sql_corrupt)?;

    let row = conn
        .query_row(
            "SELECT s.object_id, s.path, b.sha256, s.blob_sha256, s.updated_at_ms, \
         s.latest_moment_id, s.metadata_origin, s.metadata_summary, \
         s.metadata_correlation_id, COALESCE(s.content_kind, 'text'), \
         bb.sha256 FROM snapshots s \
         LEFT JOIN blobs b ON b.sha256 = s.blob_sha256 \
         LEFT JOIN binary_blobs bb ON bb.sha256 = s.binary_sha256 \
         WHERE s.workspace_id = ?1 AND s.version_id = ?2 AND s.object_id = ?3",
            params![workspace_id, version_id, object_id],
            |row| map_snapshot_row(row, workspace_id, version_id),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    snapshot.finish(
        hydrate_snapshots(conn, row.transpose()?.into_iter().collect())
            .map(|rows| rows.into_iter().next()),
        DomainError::sql_corrupt,
    )
}

fn upsert_snapshot(conn: &Connection, snapshot: &SnapshotRecord) -> Result<(), DomainError> {
    conn.execute(
        "INSERT INTO snapshots \
         (workspace_id, version_id, object_id, path, blob_sha256, updated_at_ms, \
          latest_moment_id, metadata_origin, metadata_summary, \
          metadata_correlation_id, content_kind, binary_sha256) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12) \
         ON CONFLICT(workspace_id, version_id, object_id) DO UPDATE SET \
          path = excluded.path, blob_sha256 = excluded.blob_sha256, \
          updated_at_ms = excluded.updated_at_ms, latest_moment_id = excluded.latest_moment_id, \
          metadata_origin = excluded.metadata_origin, \
          metadata_summary = excluded.metadata_summary, \
          metadata_correlation_id = excluded.metadata_correlation_id, \
          content_kind = excluded.content_kind, \
          binary_sha256 = excluded.binary_sha256",
        params![
            snapshot.workspace_id,
            snapshot.version_id,
            snapshot.object_id,
            snapshot.path,
            snapshot.blob_sha256,
            snapshot.updated_at_ms,
            snapshot.latest_moment_id,
            snapshot.metadata_origin,
            snapshot.metadata_summary,
            snapshot.metadata_correlation_id,
            snapshot.content_kind,
            snapshot.binary_sha256,
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

fn snapshot_view(snapshot: &SnapshotRecord) -> Result<SnapshotView, DomainError> {
    let content = match snapshot.content_kind.as_str() {
        "text" => {
            if snapshot.blob_sha256.is_none() {
                return Err(DomainError::StateCorrupt {
                    reason: "text snapshot is missing its blob",
                });
            }
            SnapshotContent::Text {
                text: snapshot.text.clone(),
            }
        }
        "binary" => SnapshotContent::Binary {
            sha256: snapshot
                .binary_sha256
                .clone()
                .ok_or(DomainError::StateCorrupt {
                    reason: "binary snapshot is missing its blob",
                })?,
        },
        _ => {
            return Err(DomainError::StateCorrupt {
                reason: "snapshot has an unknown content kind",
            });
        }
    };
    Ok(SnapshotView {
        workspace_id: snapshot.workspace_id.clone(),
        version_id: snapshot.version_id.clone(),
        object_id: snapshot.object_id.clone(),
        path: snapshot.path.clone(),
        content,
        updated_at_ms: snapshot.updated_at_ms,
        latest_moment_id: snapshot.latest_moment_id.clone(),
        metadata_origin: snapshot.metadata_origin.clone(),
        metadata_summary: snapshot.metadata_summary.clone(),
        metadata_correlation_id: snapshot.metadata_correlation_id.clone(),
    })
}

fn snapshot_text_view(snapshot: &SnapshotRecord) -> TextSnapshot {
    TextSnapshot {
        workspace_id: snapshot.workspace_id.clone(),
        version_id: snapshot.version_id.clone(),
        object_id: snapshot.object_id.clone(),
        path: snapshot.path.clone(),
        text: snapshot.text.clone(),
        blob_sha256: snapshot
            .blob_sha256
            .clone()
            .or_else(|| snapshot.binary_sha256.clone())
            .unwrap_or_default(),
        updated_at_ms: snapshot.updated_at_ms,
        latest_moment_id: snapshot.latest_moment_id.clone(),
        metadata_origin: snapshot.metadata_origin.clone(),
        metadata_summary: snapshot.metadata_summary.clone(),
        metadata_correlation_id: snapshot.metadata_correlation_id.clone(),
    }
}

pub(crate) fn get_version(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<Option<VersionRecord>, DomainError> {
    let row = conn
        .query_row(
            "SELECT workspace_id, version_id, kind, name, created_at_ms, fork_version_id, \
             fork_moment_id, archived_at_ms FROM versions WHERE workspace_id = ?1 AND version_id = ?2",
            params![workspace_id, version_id],
            map_version_row,
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    row.transpose()
}

pub(crate) fn get_moment(
    conn: &Connection,
    workspace_id: &str,
    moment_id: &str,
) -> Result<Option<MomentRecord>, DomainError> {
    let snapshot = text::ReadSnapshot::new(conn).map_err(DomainError::sql_corrupt)?;

    let row = conn
        .query_row(
            concat!("SELECT moment_order, moment_id, version_id, object_id, path, recorded_at_ms, \
             operation, after_blob_sha256, before_present, before_blob_sha256, \
             before_latest_moment_id, metadata_origin, metadata_summary, \
             metadata_correlation_id, author_json, sync_record_only, \
             COALESCE(after_content_kind, 'text'), after_binary.sha256, \
             COALESCE(before_content_kind, 'text'), before_binary.sha256, \n             after_text_blob.sha256, \n             COALESCE(after_text_blob.byte_length, after_binary.byte_length), \n             before_text_blob.sha256, \n             COALESCE(before_text_blob.byte_length, before_binary.byte_length), \
             COALESCE(after_text_blob.byte_length, ", dohc_engine_storage::stored_binary_length_sql!("after_binary"), "), \
             COALESCE(before_text_blob.byte_length, ", dohc_engine_storage::stored_binary_length_sql!("before_binary"), "), \
             m.payload_before_path \
             FROM moments m \
             LEFT JOIN binary_blobs after_binary ON after_binary.sha256 = m.after_binary_sha256 \
             LEFT JOIN binary_blobs before_binary ON before_binary.sha256 = m.before_binary_sha256 \n             LEFT JOIN blobs after_text_blob ON after_text_blob.sha256 = m.after_blob_sha256 \n             LEFT JOIN blobs before_text_blob ON before_text_blob.sha256 = m.before_blob_sha256 \
             WHERE workspace_id = ?1 AND moment_id = ?2"),
            params![workspace_id, moment_id],
            map_moment_row,
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    snapshot.finish(
        hydrate_moments(conn, row.transpose()?.into_iter().collect())
            .map(|rows| rows.into_iter().next()),
        DomainError::sql_corrupt,
    )
}

fn moment_by_order(
    conn: &Connection,
    workspace_id: &str,
    moment_order: i64,
) -> Result<Option<MomentRecord>, DomainError> {
    let moment_id = conn
        .query_row(
            "SELECT moment_id FROM moments WHERE workspace_id = ?1 AND moment_order = ?2",
            params![workspace_id, moment_order],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    match moment_id {
        Some(moment_id) => get_moment(conn, workspace_id, &moment_id),
        None => Ok(None),
    }
}

/// Row mapper for `versions`. Reads the raw columns at the rusqlite level
/// (outer `?`), then maps the enum column into `DomainError` (a bad value is
/// `state-corrupt`) — a nested `Result` the caller flattens.
fn map_version_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<VersionRecord, DomainError>> {
    let workspace_id: String = row.get(0)?;
    let version_id: String = row.get(1)?;
    let kind_str: String = row.get(2)?;
    let name: String = row.get(3)?;
    let created_at_ms: i64 = row.get(4)?;
    let fork_version_id: Option<String> = row.get(5)?;
    let fork_moment_id: Option<String> = row.get(6)?;
    let archived_at_ms: Option<i64> = row.get(7)?;
    Ok(VersionKind::from_db(&kind_str).map(|kind| VersionRecord {
        workspace_id,
        version_id,
        kind,
        name,
        created_at_ms,
        fork_version_id,
        fork_moment_id,
        archived_at_ms,
    }))
}

type MomentRow = (MomentRecord, Option<String>, Option<String>);

fn hydrate_moments(
    conn: &Connection,
    rows: Vec<MomentRow>,
) -> Result<Vec<MomentRecord>, DomainError> {
    let mut bodies = text::read_batch(
        conn,
        rows.iter().flat_map(|(_, after, before)| {
            [after.as_deref(), before.as_deref()].into_iter().flatten()
        }),
        Some(131072),
    )
    .map_err(DomainError::sql_corrupt)?;
    rows.into_iter()
        .map(|(mut moment, after, before)| {
            for (key, target) in [
                (after, &mut moment.after_text),
                (before, &mut moment.before_text),
            ] {
                if let Some(key) = key {
                    let body = bodies.get_mut(&key).expect("requested body");
                    if body.recorded != body.actual {
                        return Err(DomainError::StateCorrupt {
                            reason: "moment blob length does not match its content",
                        });
                    }
                    *target = body.take_text();
                }
            }
            Ok(moment)
        })
        .collect()
}

fn hydrate_snapshots(
    conn: &Connection,
    mut rows: Vec<SnapshotRecord>,
) -> Result<Vec<SnapshotRecord>, DomainError> {
    let mut bodies = text::read_batch(
        conn,
        rows.iter()
            .filter(|row| row.content_kind == "text")
            .filter_map(|row| row.blob_sha256.as_deref()),
        None,
    )
    .map_err(DomainError::sql_corrupt)?;
    for row in &mut rows {
        if row.content_kind == "text" {
            row.text = text::take(
                &mut bodies,
                row.blob_sha256.as_deref().expect("validated text key"),
            );
        }
    }
    Ok(rows)
}

fn map_snapshot_row(
    row: &rusqlite::Row<'_>,
    workspace_id: &str,
    version_id: &str,
) -> rusqlite::Result<Result<SnapshotRecord, DomainError>> {
    let object_id: String = row.get(0)?;
    let path: String = row.get(1)?;
    let text_key: Option<String> = row.get(2)?;
    let blob_sha256: Option<String> = row.get(3)?;
    let updated_at_ms: i64 = row.get(4)?;
    let latest_moment_id: String = row.get(5)?;
    let metadata_origin: String = row.get(6)?;
    let metadata_summary: Option<String> = row.get(7)?;
    let metadata_correlation_id: Option<String> = row.get(8)?;
    let content_kind: String = row.get(9)?;
    let binary_sha256: Option<String> = row.get(10)?;
    let text_key = match content_kind.as_str() {
        "text" => text_key.ok_or(DomainError::StateCorrupt {
            reason: "text snapshot is missing its blob",
        }),
        "binary" if binary_sha256.is_some() => Ok(String::new()),
        "binary" => Err(DomainError::StateCorrupt {
            reason: "binary snapshot is missing its blob",
        }),
        _ => Err(DomainError::StateCorrupt {
            reason: "snapshot has an unknown content kind",
        }),
    };
    Ok(text_key.map(|_| SnapshotRecord {
        workspace_id: workspace_id.to_owned(),
        version_id: version_id.to_owned(),
        object_id,
        path,
        text: String::new(),
        blob_sha256,
        content_kind,
        binary_sha256,
        updated_at_ms,
        latest_moment_id,
        metadata_origin,
        metadata_summary,
        metadata_correlation_id,
    }))
}

fn map_moment_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<MomentRow, DomainError>> {
    let moment_order: i64 = row.get(0)?;
    let moment_id: String = row.get(1)?;
    let version_id: String = row.get(2)?;
    let object_id: String = row.get(3)?;
    let path: String = row.get(4)?;
    let recorded_at_ms: i64 = row.get(5)?;
    let op_str: String = row.get(6)?;
    let after_blob_sha256: Option<String> = row.get(7)?;
    let before_present_raw: i64 = row.get(8)?;
    let before_blob_sha256: Option<String> = row.get(9)?;
    let before_latest_moment_id: Option<String> = row.get(10)?;
    let metadata_origin: String = row.get(11)?;
    let metadata_summary: Option<String> = row.get(12)?;
    let metadata_correlation_id: Option<String> = row.get(13)?;
    let author_json: Option<String> = row.get(14)?;
    let sync_record_only: Option<i64> = row.get(15)?;
    let after_content_kind: String = row.get(16)?;
    let after_binary_sha256: Option<String> = row.get(17)?;
    let before_content_kind: String = row.get(18)?;
    let before_binary_sha256: Option<String> = row.get(19)?;
    let after_text_key: Option<String> = row.get(20)?;
    let after_byte_length: Option<i64> = row.get(21)?;
    let before_text_key: Option<String> = row.get(22)?;
    let before_byte_length: Option<i64> = row.get(23)?;
    let after_actual_length: Option<i64> = row.get(24)?;
    let before_actual_length: Option<i64> = row.get(25)?;
    let before_path: Option<String> = row.get(26)?;
    // Check binary actual lengths here. Text lengths are recorded in both
    // columns; hydrate_moments checks them against the body before returning.
    if after_byte_length != after_actual_length || before_byte_length != before_actual_length {
        return Ok(Err(DomainError::StateCorrupt {
            reason: "moment blob length does not match its content",
        }));
    }
    // Byte lengths always hydrate (only the text is capped): a side whose
    // sha is set but whose joined length is NULL references a missing
    // blob row — corrupt state, never "over-cap".
    if (after_blob_sha256.is_some() || after_binary_sha256.is_some()) && after_byte_length.is_none()
    {
        return Ok(Err(DomainError::StateCorrupt {
            reason: "moment after side references a missing blob row",
        }));
    }
    if (before_blob_sha256.is_some() || before_binary_sha256.is_some())
        && before_byte_length.is_none()
    {
        return Ok(Err(DomainError::StateCorrupt {
            reason: "moment before side references a missing blob row",
        }));
    }
    Ok(MomentOp::from_db(&op_str).and_then(|operation| {
        let before_state = MomentBeforeState::from_db(before_present_raw)?;
        match after_content_kind.as_str() {
            "text" if after_blob_sha256.is_some() => {}
            "binary" if after_binary_sha256.is_some() => {}
            "text" => {
                return Err(DomainError::StateCorrupt {
                    reason: "text moment is missing its after blob",
                });
            }
            "binary" => {
                return Err(DomainError::StateCorrupt {
                    reason: "binary moment is missing its after blob",
                });
            }
            _ => {
                return Err(DomainError::StateCorrupt {
                    reason: "moment has an unknown after content kind",
                });
            }
        }
        if before_state == MomentBeforeState::Present {
            match before_content_kind.as_str() {
                "text" if before_blob_sha256.is_some() => {}
                "binary" if before_binary_sha256.is_some() => {}
                "text" => {
                    return Err(DomainError::StateCorrupt {
                        reason: "text moment preimage is missing its blob",
                    });
                }
                "binary" => {
                    return Err(DomainError::StateCorrupt {
                        reason: "binary moment preimage is missing its blob",
                    });
                }
                _ => {
                    return Err(DomainError::StateCorrupt {
                        reason: "moment has an unknown before content kind",
                    });
                }
            }
        }
        Ok((
            MomentRecord {
                moment_order,
                moment_id,
                version_id,
                object_id,
                path,
                recorded_at_ms,
                operation,
                after_content_kind,
                after_blob_sha256,
                after_binary_sha256,
                before_present: before_state == MomentBeforeState::Present,
                before_blob_sha256,
                before_content_kind,
                before_binary_sha256,
                before_latest_moment_id,
                metadata_origin,
                metadata_summary,
                metadata_correlation_id,
                author_json,
                // A record-only marker is a non-NULL, NON-ZERO value; NULL or 0 both
                // mean 'materialized' (matching the aligned fork SQL).
                sync_record_only: matches!(sync_record_only, Some(v) if v != 0),
                after_text: None,
                after_byte_length,
                before_text: None,
                before_byte_length,
                before_path,
            },
            after_text_key,
            before_text_key,
        ))
    }))
}

/// Content-addressed sha256 (lowercase hex) of a text blob. Public so the
/// differential harness can derive the expected content hashes.
pub fn text_blob_sha256(text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(text.as_bytes());
    hex(&hasher.finalize())
}

/// A pending Undo owns its version until every member has settled.
pub fn ensure_no_pending_undo_in(conn: &Connection, ws: &str) -> Result<(), DomainError> {
    let pending: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM engine_requests r INDEXED BY idx_engine_requests_kind JOIN history_undo_plans p ON p.request_id=r.request_id WHERE r.kind='history-undo-pending' AND p.workspace_id=?1)",[ws],|r|r.get(0)).map_err(DomainError::sql_corrupt)?;
    if pending {
        return Err(DomainError::InvalidInput {
            reason: "An Undo is still running. Switch versions when it finishes.",
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{
        BINARY_BODY_HELD_SQL, TEXT_BODY_HELD_SQL, next_moment_order, operations, text_blob_sha256,
    };
    use crate::{DomainError, EngineStore, NoFaults, VersionedTextStore};
    use dohc_engine_testkit::ScratchDir;
    use rusqlite::Connection;

    fn moment_order_semantics_connection() -> Connection {
        let conn = Connection::open_in_memory().expect("open in-memory database");
        conn.execute_batch(
            "CREATE TABLE moments (moment_order INTEGER NOT NULL); \
             CREATE TABLE materialization_jobs ( \
                 job_id TEXT PRIMARY KEY, \
                 target_generation INTEGER NOT NULL \
             );",
        )
        .expect("create moment-order tables");
        conn
    }

    #[test]
    fn next_moment_order_fails_closed_when_the_high_water_is_exhausted() {
        let conn = moment_order_semantics_connection();
        conn.execute("INSERT INTO moments (moment_order) VALUES (?1)", [i64::MAX])
            .expect("seed exhausted moment order");

        assert!(matches!(
            next_moment_order(&conn),
            Err(DomainError::StateCorrupt {
                reason: "moment order high water is exhausted"
            })
        ));
    }

    fn open_store() -> (ScratchDir, EngineStore) {
        let scratch = ScratchDir::new().expect("scratch");
        let db = dohc_engine_testkit::engine_db_path(&scratch).expect("db path");
        (scratch, EngineStore::open(&db, 1).expect("open store"))
    }

    fn insert(store: &mut EngineStore, sql: &str, values: &[&str]) {
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(sql, rusqlite::params_from_iter(values))
                    .map(|_| ())
                    .map_err(DomainError::sql_corrupt)
            })
            .expect("insert");
    }

    /// Every place a workspace can hold a body.
    const HOLDERS: [&str; 7] = [
        "head",
        "fork base",
        "moment after",
        "moment before",
        "conflict base",
        "conflict current",
        "conflict incoming",
    ];

    /// The workspace `theirs` holds the body `sha` in `holder` of a new file, and
    /// nowhere else.
    fn hold(store: &mut EngineStore, holder: &str, kind: &str, sha: &str, other: &str) {
        let digest = if kind == "text" { "blob" } else { "binary" };
        let file = format!("{kind} {holder}");
        insert(
            store,
            "INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
             VALUES ('theirs', ?1, 1)",
            &[&file],
        );
        let head = |table: &str| {
            format!(
                "INSERT INTO {table} (workspace_id, version_id, object_id, path, content_kind, \
                     {digest}_sha256, updated_at_ms, latest_moment_id, metadata_origin) \
                 VALUES ('theirs', 'main', '{file}', '{file}', '{kind}', '{sha}', 1, 'none', \
                     'test')"
            )
        };
        let moment = |after: &str, before: &str| {
            format!(
                "INSERT INTO moments (workspace_id, moment_order, moment_id, version_id, \
                     object_id, path, recorded_at_ms, operation, after_content_kind, \
                     after_{digest}_sha256, before_present, before_content_kind, \
                     before_{digest}_sha256, metadata_origin) \
                 VALUES ('theirs', (SELECT COUNT(*) + 1 FROM moments), '{file}', 'main', '{file}', \
                     '{file}', 1, 'write', '{kind}', '{after}', 1, '{kind}', '{before}', 'test')"
            )
        };
        let conflict = |side: &str| {
            format!(
                "INSERT INTO conflicts (workspace_id, conflict_id, path, target_version_id, \
                     source_version_id, created_at_ms, updated_at_ms, status, chosen_from, \
                     metadata_origin, base_exists, base_path, current_exists, current_path, \
                     incoming_exists, incoming_path, {side}_content_kind, {side}_{digest}_sha256) \
                 VALUES ('theirs', '{file}', 'a.md', 'main', 'main', 1, 1, 'open', 'current', \
                     'test', 1, 'a.md', 1, 'a.md', 1, 'a.md', '{kind}', '{sha}')"
            )
        };
        let sql = match holder {
            "head" => head("snapshots"),
            "fork base" => head("fork_base_snapshots"),
            "moment after" => moment(sha, other),
            "moment before" => moment(other, sha),
            _ => conflict(holder.trim_start_matches("conflict ")),
        };
        insert(store, &sql, &[]);
    }

    fn put_text(store: &mut EngineStore, text: &str) -> String {
        let sha = text_blob_sha256(text);
        let length = text.len().to_string();
        insert(
            store,
            "INSERT INTO blobs (sha256, byte_length, text) VALUES (?1, CAST(?2 AS INTEGER), ?3)",
            &[&sha, &length, text],
        );
        sha
    }

    fn put_binary(store: &mut EngineStore, text: &str) -> String {
        store
            .write_with(&NoFaults, |tx| {
                dohc_engine_storage::put_binary_blob(tx, text.as_bytes())
                    .map(|_| ())
                    .map_err(DomainError::from)
            })
            .expect("put binary");
        dohc_engine_storage::hex_sha256(text.as_bytes())
    }

    /// Reading a body by its hash is an access check. Whatever holds the hash,
    /// only the workspace that holds it may read the body.
    #[test]
    fn a_body_is_read_only_by_a_workspace_that_holds_it() {
        let (_scratch, mut store) = open_store();
        for ws in ["ours", "theirs"] {
            VersionedTextStore::new(&mut store)
                .ensure_main_version(ws, "main", 1, &NoFaults)
                .expect("main version");
        }
        let other_text = put_text(&mut store, "another body");
        let other_binary = put_binary(&mut store, "another binary body");
        for holder in HOLDERS {
            let sha = put_text(&mut store, holder);
            hold(&mut store, holder, "text", &sha, &other_text);
            let versions = VersionedTextStore::new(&mut store);
            let read = versions.read_text_blob("theirs", &sha).expect("their read");
            assert_eq!(
                read.and_then(|body| body.text).as_deref(),
                Some(holder),
                "text {holder}"
            );
            let refused = versions.read_text_blob("ours", &sha).expect("our read");
            assert!(refused.is_none(), "text {holder} crossed workspaces");

            let body = format!("binary {holder}");
            let sha = put_binary(&mut store, &body);
            hold(&mut store, holder, "binary", &sha, &other_binary);
            let versions = VersionedTextStore::new(&mut store);
            let read = versions
                .read_binary_blob("theirs", &sha)
                .expect("their read");
            // A fork base alone opens a text body, not a binary one.
            let expected = (holder != "fork base").then_some(body.as_bytes());
            assert_eq!(
                read.and_then(|body| body.bytes).as_deref(),
                expected,
                "{body}"
            );
            let refused = versions.read_binary_blob("ours", &sha).expect("our read");
            assert!(refused.is_none(), "{body} crossed workspaces");
        }
    }

    /// The steps of a statement's plan that read `table`.
    fn reads_of(store: &EngineStore, sql: &str, table: &str) -> Vec<String> {
        store
            .read_with(|conn| {
                let mut statement = conn
                    .prepare(&format!("EXPLAIN QUERY PLAN {sql}"))
                    .map_err(DomainError::sql_corrupt)?;
                let values = vec!["value"; statement.parameter_count()];
                statement
                    .query_map(rusqlite::params_from_iter(values), |row| {
                        row.get::<_, String>(3)
                    })
                    .and_then(Iterator::collect::<Result<Vec<_>, _>>)
                    .map_err(DomainError::sql_corrupt)
            })
            .expect("plan")
            .into_iter()
            .filter(|step| step.split(' ').nth(1) == Some(table))
            .collect()
    }

    /// History only grows, so a stored body is found by seeking the moment that
    /// recorded it, before any branch that reads History.
    #[test]
    fn a_stored_body_is_found_without_reading_history() {
        let (_scratch, store) = open_store();
        let text = reads_of(&store, TEXT_BODY_HELD_SQL, "moments");
        assert!(text[0].contains("after_blob_sha256=?"), "{text:?}");
        let binary = reads_of(&store, BINARY_BODY_HELD_SQL, "moments");
        assert!(
            binary.len() == 2
                && binary[0].contains("after_binary_sha256=?")
                && binary[1].contains("before_binary_sha256=?"),
            "{binary:?}"
        );
    }

    /// Undo names one operation. It has to seek that operation's moments, and
    /// seek the sync log for each of them.
    #[test]
    fn undo_finds_its_moments_without_reading_history() {
        let (_scratch, store) = open_store();
        let sql = operations::operation_moments_sql();
        let moments = reads_of(&store, &sql, "m");
        assert!(
            moments.len() == 1 && moments[0].contains("metadata_correlation_id=?"),
            "{moments:?}"
        );
        let log = reads_of(&store, &sql, "r");
        assert!(log.len() == 1 && log[0].contains("<expr>=?"), "{log:?}");
    }
}
