use super::{
    VersionedTextStore, alias_object_id, bounded_identifier, committed, get_file_object,
    get_moment, get_snapshot, hash_author_fields, hash_fields, hash_optional_text_fields,
    lookup_request, moment_by_order, record_request, reject_reserved_capture_origin,
    require_writable_version, validate_identifier, validate_moment_id,
    validate_plaintext_storable_path, version_is_active,
};
use crate::conflicts::{WriteBinaryFile, write_binary_file_with_reuse_in_tx};
use crate::error::DomainError;
use crate::records::{BinaryWriteResult, MomentOp, WriteBinary};
use dohc_engine_files::media::{is_text_media_type, media_type_for_path};
use dohc_engine_storage::{
    FaultInjector, Preimage, is_large_file, is_stored_in_parts, put_binary_blob, put_file_blob,
    track_large_file,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};

impl<'a> VersionedTextStore<'a> {
    /// Write a binary head and, for an active-version change, enqueue its
    /// materialization intent in the same transaction. Equal binary content
    /// preserves the head and moment without adding an intent. It can still
    /// store the blob or a request record; see [`write_binary_in_tx`].
    pub fn write_binary(
        &mut self,
        input: &WriteBinary,
        faults: &dyn FaultInjector,
    ) -> Result<BinaryWriteResult, DomainError> {
        let outcome = self
            .store
            .write_with(faults, |tx| write_binary_in_tx(tx, input))?;
        committed(outcome)
    }
}

/// Apply a binary write in the caller's transaction. The caller owns commit
/// and must roll back on error, including failures in subsequent composed work.
///
/// Rejects the reserved capture origin and checks identifiers, the path, and
/// version existence before request replay. A matching replay returns the
/// recorded result without another write or materialization intent. Equal
/// binary content preserves the head and moment but can store a blob or request
/// row. Fresh head changes also validate moment metadata.
///
/// Fresh active-version changes enqueue a materialization intent. The runtime
/// composes FTS changes in this transaction and performs disk work after commit.
pub fn write_binary_in_tx(
    tx: &Transaction<'_>,
    input: &WriteBinary,
) -> Result<BinaryWriteResult, DomainError> {
    write_published_binary_in_tx(tx, input, None, None, true)
}

/// With `restore_before_moment_id`, the write puts back the bytes a deleted or
/// changed file held before that moment. A file restored to a free path keeps
/// its object identity, so references to it resolve again.
/// Without `dedupe`, bytes equal to the head still record a moment and a
/// write, as when they put back a file deleted outside dohc.
pub fn write_published_binary_in_tx(
    tx: &Transaction<'_>,
    input: &WriteBinary,
    conditions: Option<&str>,
    restore_before_moment_id: Option<&str>,
    dedupe: bool,
) -> Result<BinaryWriteResult, DomainError> {
    // RESERVED ORIGIN at the door, like the text write: capture's binary
    // primitive never routes through this fn, so the reservation cannot be
    // forged while capture keeps stamping its own origin.
    reject_reserved_capture_origin(&input.metadata_origin)?;
    validate_identifier(&input.workspace_id, "workspace_id")?;
    validate_identifier(&input.version_id, "version_id")?;
    bounded_identifier(&input.object_id, "object_id")?;
    validate_moment_id(&input.moment_id)?;
    let path = validate_plaintext_storable_path(&input.path)?;
    require_writable_version(
        tx,
        &input.workspace_id,
        &input.version_id,
        &input.metadata_origin,
    )?;
    let sha256 = dohc_engine_storage::hex_sha256(&input.bytes);
    let (author_kind, author_json) = hash_author_fields(input.author_json.as_deref());
    let (summary_kind, summary) = hash_optional_text_fields(input.metadata_summary.as_deref());
    let (correlation_kind, correlation_id) =
        hash_optional_text_fields(input.metadata_correlation_id.as_deref());
    let payload_hash = hash_fields(&[
        b"versioned-binary-write",
        input.workspace_id.as_bytes(),
        input.version_id.as_bytes(),
        path.as_bytes(),
        sha256.as_bytes(),
        input.moment_id.as_bytes(),
        input.object_id.as_bytes(),
        input.metadata_origin.as_bytes(),
        summary_kind,
        summary,
        correlation_kind,
        correlation_id,
        author_kind,
        author_json,
    ]);
    let payload_hash = if let Some(conditions) = conditions {
        hash_fields(&[payload_hash.as_bytes(), conditions.as_bytes()])
    } else {
        payload_hash
    };
    let payload_hash = if let Some(source) = restore_before_moment_id {
        hash_fields(&[
            payload_hash.as_bytes(),
            b"restore-before",
            source.as_bytes(),
        ])
    } else {
        payload_hash
    };
    if let Some(request_id) = &input.request_id
        && let Some(recorded) = lookup_request(tx, request_id)?
    {
        if recorded.payload_hash != payload_hash {
            return Err(DomainError::IdempotencyKeyReuseMismatch);
        }
        return reconstruct_binary_write(tx, &input.workspace_id, recorded.result_seq);
    }
    let history_source = match restore_before_moment_id {
        Some(source) => {
            validate_moment_id(source)?;
            let source =
                get_moment(tx, &input.workspace_id, source)?.ok_or(DomainError::InvalidInput {
                    reason: "history moment is unavailable",
                })?;
            if source.version_id != input.version_id
                || source.path != path
                || source.operation == MomentOp::Rename
                || source.sync_record_only
                || !source.before_present
                || source.before_content_kind != "binary"
                || source.before_binary_sha256.as_deref() != Some(sha256.as_str())
                || input.metadata_origin != "restore"
            {
                return Err(DomainError::InvalidInput {
                    reason: "history restore does not match its preimage",
                });
            }
            Some(source)
        }
        None => None,
    };
    // Anything from a tracked file's History stays tracked where it is put
    // back. The writer below tracks content in parts by itself.
    let from_tracked = match &history_source {
        Some(source) => {
            is_large_file(tx, &input.workspace_id, &source.object_id).map_err(DomainError::from)?
        }
        None => false,
    };
    if is_stored_in_parts(tx, &sha256).map_err(DomainError::from)? {
        if is_text_media_type(media_type_for_path(&path), &path) {
            // Text keeps its cap, and capture would record a deletion here.
            return Err(DomainError::InvalidInput {
                reason: "a large file cannot take the name of a text file",
            });
        }
        put_file_blob(
            tx,
            &sha256,
            input.bytes.len() as u64,
            &mut input.bytes.as_slice(),
        )
        .map_err(DomainError::from)?;
    } else {
        put_binary_blob(tx, &input.bytes).map_err(DomainError::from)?;
    }
    let existing_object = alias_object_id(tx, &input.workspace_id, &input.version_id, &path)?;
    let before = existing_object
        .as_deref()
        .map(|object_id| get_snapshot(tx, &input.workspace_id, &input.version_id, object_id))
        .transpose()?
        .flatten();

    if dedupe
        && let Some(before) = &before
        && before.content_kind == "binary"
        && before.binary_sha256.as_deref() == Some(sha256.as_str())
    {
        let moment = get_moment(tx, &input.workspace_id, &before.latest_moment_id)?.ok_or(
            DomainError::StateCorrupt {
                reason: "deduped binary write points at a missing moment",
            },
        )?;
        let object = get_file_object(tx, &input.workspace_id, &before.object_id)?.ok_or(
            DomainError::StateCorrupt {
                reason: "deduped binary write points at a missing object",
            },
        )?;
        record_request(
            tx,
            input.request_id.as_deref(),
            &payload_hash,
            moment.moment_order,
            input.now_ms,
            "versioned",
        )?;
        return Ok(BinaryWriteResult {
            object,
            object_id: before.object_id.clone(),
            path,
            sha256,
            byte_length: input.bytes.len() as i64,
            updated_at_ms: before.updated_at_ms,
            moment,
            deduped: true,
            materialize_enqueued: false,
        });
    }

    // A restore to a free path brings the file back under its own object id,
    // unless that object still lives at another path in this version (renamed
    // after the moment). Then the restore writes a copy under a new id.
    let revived_object = match (&existing_object, &history_source) {
        (None, Some(source)) => tx
            .query_row(
                "SELECT NOT EXISTS (SELECT 1 FROM path_aliases WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3) AND NOT EXISTS (SELECT 1 FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
                params![input.workspace_id, input.version_id, source.object_id],
                |row| row.get::<_, bool>(0),
            )
            .map_err(DomainError::sql_corrupt)?
            .then(|| source.object_id.clone()),
        _ => None,
    };
    if let Some(object_id) = &revived_object {
        crate::synced_deletion::refuse_synced_deletion_revival(
            tx,
            &input.workspace_id,
            &input.version_id,
            object_id,
            None,
        )?;
    }
    let revived = revived_object.is_some();
    let object_id = existing_object
        .or(revived_object)
        .unwrap_or_else(|| input.object_id.clone());
    let preimage = before.as_ref().map_or(Preimage::Absent, |snapshot| {
        if snapshot.content_kind == "binary" {
            Preimage::Present(snapshot.binary_sha256.clone().unwrap_or_default())
        } else {
            Preimage::Present(snapshot.blob_sha256.clone().unwrap_or_default())
        }
    });
    let version_is_active = version_is_active(tx, &input.workspace_id, &input.version_id)?;
    write_binary_file_with_reuse_in_tx(
        tx,
        &WriteBinaryFile {
            workspace_id: input.workspace_id.clone(),
            version_id: input.version_id.clone(),
            object_id: object_id.clone(),
            path: path.clone(),
            binary_sha256: sha256.clone(),
            moment_id: input.moment_id.clone(),
            metadata_origin: input.metadata_origin.clone(),
            metadata_summary: input.metadata_summary.clone(),
            metadata_correlation_id: input.metadata_correlation_id.clone(),
            author_json: input.author_json.clone(),
            // Active version only: disk mirrors the active version, so a
            // non-active write must not enqueue a job — the open-time replay
            // would land another version's bytes for the capture baseline to
            // ingest into the active head.
            materialize: version_is_active.then_some(preimage),
            now_ms: input.now_ms,
        },
        revived,
    )?;
    if from_tracked {
        track_large_file(tx, &input.workspace_id, &object_id).map_err(DomainError::from)?;
    }
    if let Some(source) = &history_source {
        super::clear_capture_recovery_in(tx, &input.workspace_id, &source.moment_id)?;
    }
    let moment = get_moment(tx, &input.workspace_id, &input.moment_id)?.ok_or(
        DomainError::StateCorrupt {
            reason: "binary write moment vanished within its transaction",
        },
    )?;
    let object =
        get_file_object(tx, &input.workspace_id, &object_id)?.ok_or(DomainError::StateCorrupt {
            reason: "binary write snapshot points at a missing object",
        })?;
    record_request(
        tx,
        input.request_id.as_deref(),
        &payload_hash,
        moment.moment_order,
        input.now_ms,
        "versioned",
    )?;
    Ok(BinaryWriteResult {
        object,
        object_id,
        path,
        sha256,
        byte_length: input.bytes.len() as i64,
        updated_at_ms: input.now_ms,
        moment,
        deduped: false,
        materialize_enqueued: version_is_active,
    })
}

fn reconstruct_binary_write(
    conn: &Connection,
    workspace_id: &str,
    moment_order: i64,
) -> Result<BinaryWriteResult, DomainError> {
    let moment =
        moment_by_order(conn, workspace_id, moment_order)?.ok_or(DomainError::StateCorrupt {
            reason: "deduped binary write has no recorded moment",
        })?;
    if moment.after_content_kind != "binary" {
        return Err(DomainError::StateCorrupt {
            reason: "deduped binary write points at non-binary content",
        });
    }
    let sha256 = moment
        .after_binary_sha256
        .clone()
        .ok_or(DomainError::StateCorrupt {
            reason: "deduped binary write moment has no binary blob",
        })?;
    let byte_length: i64 = conn
        .query_row(
            "SELECT byte_length FROM binary_blobs WHERE sha256 = ?1",
            [&sha256],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?
        .ok_or(DomainError::StateCorrupt {
            reason: "deduped binary write moment blob missing",
        })?;
    let object = get_file_object(conn, workspace_id, &moment.object_id)?.ok_or(
        DomainError::StateCorrupt {
            reason: "deduped binary write moment object missing",
        },
    )?;
    Ok(BinaryWriteResult {
        object,
        object_id: moment.object_id.clone(),
        path: moment.path.clone(),
        sha256,
        byte_length,
        updated_at_ms: moment.recorded_at_ms,
        moment,
        deduped: true,
        materialize_enqueued: false,
    })
}
