use rusqlite::{OptionalExtension, Transaction, params};

use crate::SyncError;

use crate::conflict_resolve_v1::{
    BuiltConflictResolveV1, ConflictResolveEnvelopeContext, HeadContentKindV1,
    ValidatedConflictResolveV1, validate_conflict_resolve_v1,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct PendingConflictBundleCut {
    pub bundle_order: i64,
    pub pre_effect_moment_order: i64,
}

pub(crate) fn pending_conflict_bundle_cuts_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<Vec<PendingConflictBundleCut>, SyncError> {
    let mut statement = tx
        .prepare(
            "SELECT bundle_order, pre_effect_moment_order \
             FROM replication_pending_conflict_bundles \
             WHERE workspace_id=?1 \
             ORDER BY pre_effect_moment_order, bundle_order",
        )
        .map_err(SyncError::corrupt)?;
    statement
        .query_map([workspace_id], |row| {
            Ok(PendingConflictBundleCut {
                bundle_order: row.get(0)?,
                pre_effect_moment_order: row.get(1)?,
            })
        })
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)
}

/// Persist one fully validated local resolution bundle, then journal it
/// immediately when the workspace already has a relay position.
///
/// All payload bytes and blob roots are validated before the first durable
/// insert. The parent and its children still share the caller's transaction,
/// so an immediate journal failure rolls the whole reviewed resolution back.
///
/// A conflict with a large file on any side stays local, since the bundle
/// carries every side. What it left is sent as plain changes.
pub(crate) fn persist_local_conflict_resolve_v1_in_tx(
    tx: &Transaction<'_>,
    built: &BuiltConflictResolveV1,
    pre_effect_moment_order: i64,
) -> Result<(), SyncError> {
    if pre_effect_moment_order < 0 {
        return Err(SyncError::InvalidInput {
            reason: "conflict.resolve pre-effect moment order must be nonnegative",
        });
    }
    let expected = &built.validated.payload;
    let validated = validate_conflict_resolve_v1(
        &built.value,
        ConflictResolveEnvelopeContext {
            workspace_id: &expected.workspace_id,
            recorded_at_ms: expected.effect_context.recorded_at_ms,
        },
    )?;
    let payload = &validated.payload;
    let mut large = std::collections::BTreeSet::new();
    for head in [&payload.current, &payload.incoming, &payload.result] {
        // Text goes by the ordinary rules, also where another version has the
        // file large.
        if let Some(head) = head.present()
            && head.content_kind == HeadContentKindV1::Binary
            && dohc_engine_storage::is_large_file(tx, &payload.workspace_id, &head.object_id)?
        {
            large.insert(&head.object_id);
        }
    }
    if !large.is_empty() {
        if crate::workspace_replicates_with_relay_in_tx(tx, &payload.workspace_id)? {
            for effect in &payload.effects {
                crate::journal_moment_append_in_tx(tx, &payload.workspace_id, &effect.moment_id)?;
            }
            // Keeping the file that is here changes nothing here, but the
            // other computers still have the question.
            let file = |object_id: &str| crate::LargeFile {
                workspace_id: payload.workspace_id.clone(),
                version_id: payload.target_version_id.clone(),
                object_id: object_id.to_owned(),
            };
            // The file that lost the name goes first, or the other is refused it.
            if let Some(incoming) = payload.incoming.present() {
                crate::large_file_send::send_loss_of_name_in_tx(tx, &file(&incoming.object_id))?;
            }
            for object_id in large {
                crate::large_file_send::send_in_tx(tx, &file(object_id), None)?;
            }
        }
        return Ok(());
    }
    let payload_json = canonical_json(&built.value)?;
    crate::journal::validate_local_payload_json(
        &validated.payload.workspace_id,
        "conflict.resolve",
        &payload_json,
    )?;
    let shadow_json = validated
        .shadows
        .iter()
        .map(canonical_json)
        .collect::<Result<Vec<_>, _>>()?;
    for payload_json in &shadow_json {
        crate::journal::validate_local_payload_json(
            &validated.payload.workspace_id,
            "moment.append",
            payload_json,
        )?;
    }
    let binary_storage_roots = binary_storage_roots(&validated);
    ensure_roots_exist(
        tx,
        "blobs",
        &validated.text_blob_sha256s,
        "conflict.resolve text blob root is missing",
    )?;
    ensure_roots_exist(
        tx,
        "binary_blobs",
        &binary_storage_roots,
        "conflict.resolve binary or Y.Doc blob root is missing",
    )?;

    tx.execute(
        "INSERT INTO replication_pending_conflict_bundles \
         (workspace_id,conflict_id,format_version,pre_effect_moment_order,created_at_ms) \
         VALUES (?1,?2,1,?3,?4)",
        params![
            validated.payload.workspace_id,
            validated.payload.conflict_id,
            pre_effect_moment_order,
            validated.payload.effect_context.recorded_at_ms,
        ],
    )
    .map_err(SyncError::persist)?;
    let bundle_order = tx.last_insert_rowid();
    tx.execute(
        "INSERT INTO replication_pending_conflict_ops \
         (bundle_order,op_index,op_kind,payload_json,recorded_at_ms) \
         VALUES (?1,0,'conflict.resolve',?2,?3)",
        params![
            bundle_order,
            payload_json,
            validated.payload.effect_context.recorded_at_ms,
        ],
    )
    .map_err(SyncError::persist)?;
    for (effect_index, (effect, payload_json)) in validated
        .payload
        .effects
        .iter()
        .zip(shadow_json)
        .enumerate()
    {
        let op_index =
            i64::try_from(effect_index + 1).map_err(|_| SyncError::CoordinateDiverged)?;
        tx.execute(
            "INSERT INTO replication_pending_conflict_ops \
             (bundle_order,op_index,op_kind,payload_json,recorded_at_ms) \
             VALUES (?1,?2,'moment.append',?3,?4)",
            params![
                bundle_order,
                op_index,
                payload_json,
                validated.payload.effect_context.recorded_at_ms,
            ],
        )
        .map_err(SyncError::persist)?;
        tx.execute(
            "INSERT INTO replication_pending_conflict_moments \
             (workspace_id,bundle_order,op_index,moment_id) VALUES (?1,?2,?3,?4)",
            params![
                validated.payload.workspace_id,
                bundle_order,
                op_index,
                effect.moment_id,
            ],
        )
        .map_err(SyncError::persist)?;
    }
    insert_roots(
        tx,
        "replication_pending_conflict_text_blobs",
        bundle_order,
        &validated.text_blob_sha256s,
    )?;
    insert_roots(
        tx,
        "replication_pending_conflict_binary_blobs",
        bundle_order,
        &binary_storage_roots,
    )?;

    if crate::workspace_replicates_with_relay_in_tx(tx, &validated.payload.workspace_id)? {
        journal_pending_conflict_bundle_in_tx(tx, &validated.payload.workspace_id, bundle_order)?;
    }
    Ok(())
}

fn binary_storage_roots(validated: &ValidatedConflictResolveV1) -> Vec<String> {
    validated
        .binary_blob_sha256s
        .iter()
        .chain(&validated.ydoc_blob_sha256s)
        .cloned()
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect()
}

fn canonical_json(value: &serde_json::Value) -> Result<String, SyncError> {
    String::from_utf8(crate::relay::canonical_json_bytes(value)?).map_err(|_| {
        SyncError::InvalidInput {
            reason: "canonical replication payload is not UTF-8",
        }
    })
}

fn ensure_roots_exist(
    tx: &Transaction<'_>,
    table: &str,
    roots: &[String],
    reason: &'static str,
) -> Result<(), SyncError> {
    let sql = format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE sha256=?1)");
    for sha256 in roots {
        let exists: bool = tx
            .query_row(&sql, [sha256], |row| row.get(0))
            .map_err(SyncError::corrupt)?;
        if !exists {
            return Err(SyncError::InvalidInput { reason });
        }
    }
    Ok(())
}

fn insert_roots(
    tx: &Transaction<'_>,
    table: &str,
    bundle_order: i64,
    roots: &[String],
) -> Result<(), SyncError> {
    let sql = format!("INSERT INTO {table} (bundle_order,blob_sha256) VALUES (?1,?2)");
    for sha256 in roots {
        tx.execute(&sql, params![bundle_order, sha256])
            .map_err(SyncError::persist)?;
    }
    Ok(())
}

pub(crate) fn journal_pending_conflict_bundle_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    bundle_order: i64,
) -> Result<(), SyncError> {
    if crate::live_audit::enrollment::pending_in_tx(tx, workspace_id)? {
        return Ok(());
    }
    let parent: Option<(String, i64)> = tx
        .query_row(
            "SELECT conflict_id, format_version \
             FROM replication_pending_conflict_bundles \
             WHERE workspace_id=?1 AND bundle_order=?2",
            params![workspace_id, bundle_order],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some((conflict_id, format_version)) = parent else {
        return Err(corrupt_bundle(
            bundle_order,
            "pending conflict bundle parent is missing",
        ));
    };
    if format_version != 1 {
        return Err(corrupt_bundle(
            bundle_order,
            "pending conflict bundle formatVersion is not 1",
        ));
    }

    let mut statement = tx
        .prepare(
            "SELECT op_index, op_kind, payload_json, recorded_at_ms \
             FROM replication_pending_conflict_ops \
             WHERE bundle_order=?1 ORDER BY op_index",
        )
        .map_err(SyncError::corrupt)?;
    let operations = statement
        .query_map([bundle_order], |row| {
            Ok((
                row.get::<_, i64>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
            ))
        })
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    if operations.is_empty() || operations.len() > 3 {
        return Err(corrupt_bundle(
            bundle_order,
            "pending conflict bundle must contain one resolve and at most two moment shadows",
        ));
    }
    for (offset, (op_index, op_kind, payload_json, _)) in operations.iter().enumerate() {
        let expected_index = i64::try_from(offset).expect("three operations fit in i64");
        if *op_index != expected_index {
            return Err(corrupt_bundle(
                bundle_order,
                "pending conflict bundle operation indexes are not contiguous",
            ));
        }
        let expected_kind = if expected_index == 0 {
            "conflict.resolve"
        } else {
            "moment.append"
        };
        if op_kind != expected_kind {
            return Err(corrupt_bundle(
                bundle_order,
                "pending conflict bundle operation order is invalid",
            ));
        }
        crate::journal::validate_local_payload_json(workspace_id, op_kind, payload_json)?;
        let payload: serde_json::Value = serde_json::from_str(payload_json).map_err(|_| {
            corrupt_bundle(
                bundle_order,
                "pending conflict bundle payload is invalid JSON",
            )
        })?;
        if expected_index == 0 {
            if payload
                .get("formatVersion")
                .and_then(serde_json::Value::as_i64)
                != Some(1)
                || payload
                    .get("workspaceId")
                    .and_then(serde_json::Value::as_str)
                    != Some(workspace_id)
                || payload
                    .get("conflictId")
                    .and_then(serde_json::Value::as_str)
                    != Some(conflict_id.as_str())
            {
                return Err(corrupt_bundle(
                    bundle_order,
                    "pending conflict resolve payload does not match its parent",
                ));
            }
        } else {
            let moment_id = payload
                .get("momentId")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| {
                    corrupt_bundle(
                        bundle_order,
                        "pending conflict moment payload has no momentId",
                    )
                })?;
            let recorded_moment: Option<String> = tx
                .query_row(
                    "SELECT moment_id FROM replication_pending_conflict_moments \
                     WHERE workspace_id=?1 AND bundle_order=?2 AND op_index=?3",
                    params![workspace_id, bundle_order, op_index],
                    |row| row.get(0),
                )
                .optional()
                .map_err(SyncError::corrupt)?;
            if recorded_moment.as_deref() != Some(moment_id) {
                return Err(corrupt_bundle(
                    bundle_order,
                    "pending conflict moment identity does not match its payload",
                ));
            }
        }
    }
    for (_, op_kind, payload_json, recorded_at_ms) in &operations {
        crate::journal::journal_local_payload_json_in_tx(
            tx,
            workspace_id,
            op_kind,
            payload_json,
            *recorded_at_ms,
        )?;
    }

    let deleted = tx
        .execute(
            "DELETE FROM replication_pending_conflict_bundles \
             WHERE workspace_id=?1 AND bundle_order=?2",
            params![workspace_id, bundle_order],
        )
        .map_err(SyncError::persist)?;
    if deleted != 1 {
        return Err(corrupt_bundle(
            bundle_order,
            "pending conflict bundle disappeared before drain commit",
        ));
    }
    Ok(())
}

fn corrupt_bundle(bundle_order: i64, constraint: &str) -> SyncError {
    SyncError::corrupt(std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!("{constraint}; bundle_order={bundle_order}"),
    ))
}
