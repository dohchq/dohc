use super::*;
use budget::Budget;

/// Reconstruct only native accepted history. No host handle or authority escapes.
pub(crate) fn read_native_accepted_in(
    conn: &Connection,
    key: &DocKey,
    native: Option<NativeAccepted>,
    remaining: &mut usize,
) -> Result<Option<(LiveObjectBinding, String, crate::Ydoc)>, ApplicationError> {
    let mut budget = Budget {
        remaining: *remaining,
    };
    let result = native_accepted(conn, key, native, &mut budget);
    *remaining = budget.remaining;
    result.map(|read| read.map(|(held, doc)| (held.binding, held.namespace, doc)))
}

/// The accepted state through the last applied cursor of `binding`'s lineage
/// and that cursor, while its document's application registration, live or
/// not, is still on that lineage and restore generation: accepted history is
/// durable. Rebuilt record by record under `policy`. An applied update still
/// waiting on a missing dependency refuses the read as
/// [`AcceptedStateIncomplete`](ApplicationError::AcceptedStateIncomplete).
pub(crate) fn read_native_accepted_cut_in(
    conn: &Connection,
    binding: &LiveObjectBinding,
    policy: NativeHistoryReconstruction,
) -> Result<Option<(i64, crate::Ydoc)>, ApplicationError> {
    let Some((held, through)) = applied_cursor(conn, binding)? else {
        return Ok(None);
    };
    let doc = accepted_history::read_state(conn, &held, through, policy)?;
    Ok(Some((through, doc)))
}

/// That cursor alone, without rebuilding any state.
pub(crate) fn read_native_applied_cursor_in(
    conn: &Connection,
    binding: &LiveObjectBinding,
) -> Result<Option<i64>, ApplicationError> {
    Ok(applied_cursor(conn, binding)?.map(|(_, through)| through))
}

fn applied_cursor(
    conn: &Connection,
    binding: &LiveObjectBinding,
) -> Result<Option<(Registration, i64)>, ApplicationError> {
    let key = DocKey::new(
        &binding.workspace_id,
        &binding.main_version_id,
        &binding.object_id,
    )?;
    let mut budget = Budget {
        remaining: usize::MAX,
    };
    let Some(held) = registration_in(conn, &key, &mut budget)?.filter(|held| {
        held.binding.lineage_claim_id == binding.lineage_claim_id
            && held.binding.restore_fence_generation == binding.restore_fence_generation
    }) else {
        return Ok(None);
    };
    let through = settlement::latest_receipt(conn, &held)?.map_or(0, |r| r.journal_cursor);
    Ok(Some((held, through)))
}

fn native_accepted(
    conn: &Connection,
    key: &DocKey,
    native: Option<NativeAccepted>,
    budget: &mut Budget,
) -> Result<Option<(Registration, crate::Ydoc)>, ApplicationError> {
    let native = match native {
        None => native_head(conn, key, budget)?,
        native => native,
    };
    let Some(NativeAccepted { held, through }) = native else {
        return Ok(None);
    };
    let history = accepted_history::read_inner(
        conn,
        &held,
        through,
        budget,
        accepted_history::CHECKPOINT_EVENTS as usize,
    )?;
    Ok(Some((held, history.doc)))
}

/// A registration and its latest applied cursor, before any rebuild.
pub(crate) struct NativeAccepted {
    held: Registration,
    through: i64,
}

fn native_head(
    conn: &Connection,
    key: &DocKey,
    budget: &mut Budget,
) -> Result<Option<NativeAccepted>, ApplicationError> {
    let Some(held) = registration_in(conn, key, budget)? else {
        return Ok(None);
    };
    current_in(conn, &held, budget)?;
    let through =
        settlement::latest_receipt_in(conn, &held, budget)?.map_or(0, |r| r.journal_cursor);
    Ok(Some(NativeAccepted { held, through }))
}

/// Proves a reference by accepted records alone, or hands over the read to rebuild.
pub(crate) fn prove_native_in(
    conn: &Connection,
    key: &DocKey,
    path: &str,
    lineage: Option<&str>,
    update: bool,
    digest: &str,
    remaining: &mut usize,
) -> Result<Result<bool, NativeAccepted>, ApplicationError> {
    let mut budget = Budget {
        remaining: *remaining,
    };
    let result = (|| -> Result<Result<bool, NativeAccepted>, ApplicationError> {
        let native = native_head(conn, key, &mut budget)?.ok_or(ApplicationError::Conflict)?;
        let (held, through) = (&native.held, native.through);
        let c = accepted_history::checkpoint(conn, held, through, &mut budget, false)?;
        let (b, ns) = (&held.binding, &held.namespace);
        if b.current_path != path || lineage.is_some_and(|id| id != b.lineage_claim_id) {
            return Ok(Ok(false));
        }
        let binding = serde_json::to_string(b).map_err(|_| ApplicationError::Corrupt)?;
        let [n, w, v, o, l] = accepted_history::parameters(held);
        let p = params![n, w, v, o, l, digest, binding, c.event_count, through];
        let proved = if update {
            let before = budget.remaining;
            let sql = format!("SELECT coalesce((SELECT length(CAST(metadata_json AS BLOB)) FROM live_accepted_updates WHERE relay_database_namespace=?1 AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4 AND lineage_claim_id=?5 AND event_count>?8 AND event_count<=?8+{} AND +journal_cursor<=?9 AND update_sha256=?6 AND json_extract(metadata_json,'$.accepted.receipt.updateDigest')=?6 AND json_extract(metadata_json,'$.accepted.receipt.journalCursor')=journal_cursor ORDER BY event_count DESC LIMIT 1),0)", accepted_history::CHECKPOINT_EVENTS);
            charge_sql(conn, &mut budget, &sql, p)?;
            digest == b.lineage_claim_id || budget.remaining < before
        } else {
            let recorded: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM live_device_bootstraps x JOIN moments m ON m.workspace_id=x.workspace_id AND m.version_id=x.main_version_id AND m.object_id=x.object_id AND m.moment_id=x.bootstrap_moment_id WHERE x.relay_database_namespace=?1 AND x.workspace_id=?2 AND x.main_version_id=?3 AND x.object_id=?4 AND x.lineage_claim_id=?5 AND m.after_content_kind='text' AND m.after_blob_sha256=?6 AND x.binding_json=?7) OR EXISTS(SELECT 1 FROM live_owner_activations WHERE relay_database_namespace=?1 AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4 AND lineage_claim_id=?5 AND evidence_digest IS NOT NULL AND source_digest=?6 AND binding_json=?7) OR EXISTS(SELECT 1 FROM live_device_settlements WHERE relay_database_namespace=?1 AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4 AND lineage_claim_id=?5 AND markdown_digest=?6 AND binding_json=?7 AND settlement_kind='ordinary' AND terminal_cursor<=?9) OR EXISTS(SELECT 1 FROM live_empty_settlements WHERE relay_database_namespace=?1 AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4 AND lineage_claim_id=?5 AND markdown_digest=?6 AND binding_json=?7)", p, |r| r.get(0)).map_err(read_sql)?;
            recorded
                || base_projects(conn, &mut budget, &b.lineage_claim_id, digest).unwrap_or(false)
                || adoption_contains_predecessor_in(conn, key, ns, b, digest, &mut budget.remaining)
                    .unwrap_or(false)
        };
        if proved {
            return Ok(Ok(true));
        }
        Ok(Err(native))
    })();
    *remaining = budget.remaining;
    result
}

fn base_projects(
    conn: &Connection,
    budget: &mut Budget,
    base: &str,
    digest: &str,
) -> Result<bool, ApplicationError> {
    let doc = crate::Ydoc::wire();
    doc.apply(&budget.blob(conn, base)?)?;
    let projection = doc.project(crate::ContentKind::Richdoc)?.content;
    Ok(hex_sha256(projection.as_bytes()) == digest
        || doc
            .preserved_markdown_source(&projection)
            .is_some_and(|source| hex_sha256(source.as_bytes()) == digest))
}

/// Whether the predecessor renders this binding's accepted owner handover.
pub(crate) fn adoption_contains_predecessor_in(
    conn: &Connection,
    key: &DocKey,
    namespace: &str,
    binding: &LiveObjectBinding,
    digest: &str,
    remaining: &mut usize,
) -> Result<bool, ApplicationError> {
    let mut budget = Budget {
        remaining: *remaining,
    };
    let result = (|| {
        let cursor: Option<i64> = conn.query_row(
            &format!("SELECT terminal_cursor FROM {} WHERE relay_database_namespace=?1 AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4 AND lineage_claim_id=?5 AND binding_json=?6 AND terminal_cursor>0", owner_activations::CURRENT_ACTIVATIONS),
            params![namespace, key.workspace_id, key.version_id, key.object_id, binding.lineage_claim_id,
                serde_json::to_string(binding).map_err(|_| ApplicationError::Corrupt)?],
            |row| row.get(0),
        ).optional().map_err(read_sql)?;
        let Some(cursor) = cursor else {
            return Ok(false);
        };
        let Some(held) = registration_in(conn, key, &mut budget)? else {
            return Ok(false);
        };
        if held.namespace != namespace || held.binding != *binding {
            return Ok(false);
        }
        current_in(conn, &held, &mut budget)?;
        let history = accepted_history::read_inner(
            conn,
            &held,
            cursor,
            &mut budget,
            accepted_history::CHECKPOINT_EVENTS as usize,
        )?;
        let projection = history.doc.project(crate::ContentKind::Richdoc)?.content;
        if let Some(source) = history.doc.preserved_markdown_source(&projection) {
            return Ok(hex_sha256(source.as_bytes()) == digest);
        }
        // With a settled-only witness, the file's body chooses between the
        // witness and the canonical projection. Both render this accepted cut.
        Ok(hex_sha256(projection.as_bytes()) == digest
            || history
                .doc
                .reprojected_markdown_source(&projection)
                .is_some_and(|source| hex_sha256(source.as_bytes()) == digest))
    })();
    *remaining = budget.remaining;
    result
}

fn charge_sql(
    conn: &Connection,
    budget: &mut Budget,
    sql: &str,
    parameters: &[&dyn rusqlite::ToSql],
) -> Result<(), ApplicationError> {
    let length: i64 = conn
        .query_row(sql, parameters, |r| r.get(0))
        .map_err(read_sql)?;
    budget.charge(usize::try_from(length).map_err(|_| ApplicationError::Corrupt)?)
}

/// `sync::current` after charging the raw text it reads: the workspace's main
/// version, this registration's binding row, and the durable marker.
fn current_in(
    conn: &Connection,
    held: &Registration,
    budget: &mut Budget,
) -> Result<(), ApplicationError> {
    let b = &held.binding;
    charge_sql(conn, budget, "SELECT coalesce((SELECT length(CAST(main_version_id AS BLOB)) FROM versioned_workspaces WHERE workspace_id=?2),0)
        +coalesce((SELECT length(CAST(lineage_claim_id AS BLOB))+length(CAST(current_path AS BLOB))+length(CAST(selector_paths_json AS BLOB))+length(CAST(host_id AS BLOB))+length(CAST(instance_id AS BLOB))+length(CAST(connection_id AS BLOB)) FROM live_device_application_bindings WHERE relay_database_namespace=?1 AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4),0)
        +coalesce((SELECT coalesce(length(CAST(content_kind AS BLOB)),0)+coalesce(length(CAST(regime AS BLOB)),0)+coalesce(length(CAST(lineage_claim_status AS BLOB)),0)+coalesce(length(CAST(lineage_claim_id AS BLOB)),0)+coalesce(length(CAST(lineage_parent_claim_id AS BLOB)),0)+coalesce(length(CAST(lineage_epoch_tag AS BLOB)),0)+coalesce(length(CAST(path AS BLOB)),0)+coalesce(length(CAST(base_origin_id AS BLOB)),0) FROM ydoc_docs WHERE workspace_id=?2 AND version_id=?3 AND object_id=?4),0)",
        params![held.namespace,b.workspace_id,b.main_version_id,b.object_id])?;
    sync::current(conn, held).map(|_| ())
}

/// One binding row per relay namespace; up to two rows are read to detect a conflict.
fn registration_in(
    conn: &Connection,
    key: &DocKey,
    budget: &mut Budget,
) -> Result<Option<Registration>, ApplicationError> {
    charge_sql(
        conn,
        budget,
        "SELECT coalesce(sum(n),0) FROM (SELECT length(CAST(relay_database_namespace AS BLOB))+length(CAST(lineage_claim_id AS BLOB))+length(CAST(current_path AS BLOB))+length(CAST(selector_paths_json AS BLOB))+length(CAST(host_id AS BLOB))+length(CAST(instance_id AS BLOB))+length(CAST(connection_id AS BLOB)) AS n FROM live_device_application_bindings WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3 LIMIT 2)",
        params![key.workspace_id, key.version_id, key.object_id],
    )?;
    let mut query = conn.prepare("SELECT relay_database_namespace,lineage_claim_id,current_path,selector_paths_json,restore_fence_generation,host_id,host_epoch,instance_id,connection_id,available FROM live_device_application_bindings WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3 LIMIT 2").map_err(read_sql)?;
    let records = query
        .query_map(
            params![key.workspace_id, key.version_id, key.object_id],
            |row| {
                let selectors: String = row.get(3)?;
                Ok(Registration {
                    namespace: row.get(0)?,
                    workspace_id: key.workspace_id.clone(),
                    binding: LiveObjectBinding {
                        workspace_id: key.workspace_id.clone(),
                        main_version_id: key.version_id.clone(),
                        object_id: key.object_id.clone(),
                        lineage_claim_id: row.get(1)?,
                        current_path: row.get(2)?,
                        selector_paths: serde_json::from_str(&selectors).map_err(|e| {
                            rusqlite::Error::FromSqlConversionFailure(
                                3,
                                rusqlite::types::Type::Text,
                                Box::new(e),
                            )
                        })?,
                        restore_fence_generation: row.get(4)?,
                    },
                    coordinate: ApplicationHostCoordinate {
                        host_id: row.get(5)?,
                        host_epoch: row.get(6)?,
                        instance_id: row.get(7)?,
                        connection_id: row.get(8)?,
                    },
                    activation_id: None,
                    live: row.get::<_, i64>(9)? == 1,
                })
            },
        )
        .map_err(read_sql)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(read_sql)?;
    if records.len() > 1 {
        return Err(ApplicationError::Conflict);
    }
    let Some(held) = records.into_iter().next() else {
        return Ok(None);
    };
    held.binding.validate_canonical().map_err(invalid)?;
    held.coordinate.validate()?;
    Ok(Some(held))
}
