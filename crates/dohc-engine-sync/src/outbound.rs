use crate::large_file_send::LargeFile;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use dohc_engine_domain::{SecretMomentRecord, VersionRecord};
use dohc_engine_storage::{StorageError, hex_sha256};
use rusqlite::{OptionalExtension, Transaction, params};

use crate::{SyncError, journal_local_op_in_tx};

/// Recording context is a claim; the relay checks it against its caller.
pub(crate) fn ordinary_account_context(account_id: &str) -> Option<serde_json::Value> {
    if account_id.is_empty()
        || account_id.starts_with("local:")
        || account_id.len() > 512
        || account_id.chars().any(char::is_control)
    {
        return None;
    }
    Some(serde_json::json!({"kind":"account", "accountId":account_id}))
}

/// The relay derives person attribution; installation identities stay local.
pub(crate) fn omit_local_person_authors(payload: &mut serde_json::Value) -> bool {
    let Some(authors) = payload
        .get_mut("authors")
        .and_then(serde_json::Value::as_array_mut)
    else {
        return false;
    };
    let original_len = authors.len();
    authors.retain(|author| {
        author.get("kind").and_then(serde_json::Value::as_str) != Some("human")
            || (author
                .get("humanName")
                .and_then(serde_json::Value::as_str)
                .is_some()
                && author
                    .get("humanId")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|id| relay_person_id(id).is_some()))
    });
    if authors.len() == original_len {
        return false;
    }
    if authors.is_empty() {
        payload
            .as_object_mut()
            .expect("moment payload is an object")
            .remove("authors");
    }
    true
}

pub(crate) fn mark_unproven_hosted_authors(payload: &mut serde_json::Value) -> bool {
    if payload.get("settlementReference").is_some() {
        return false;
    }
    let hosted = payload
        .get("authors")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|authors| {
            authors.iter().any(|author| {
                match author.get("kind").and_then(serde_json::Value::as_str) {
                    Some("human") => {
                        author["humanName"].as_str().is_some()
                            && author["humanId"]
                                .as_str()
                                .is_some_and(|id| relay_person_id(id).is_some())
                    }
                    Some("public" | "named" | "link") => true,
                    _ => false,
                }
            })
        });
    if !hosted {
        return false;
    }
    payload
        .as_object_mut()
        .expect("moment payload is an object")
        .remove("authors");
    payload["attributionUnavailable"] =
        serde_json::json!({"settlementId":"unavailable","reason":"unproven-hosted-authors"});
    payload["metadata"]["summary"] = serde_json::Value::String("Attribution unavailable".into());
    true
}

/// Unproved moments cannot claim relay identities. Keep local coverage intact.
pub(crate) fn omit_client_identity_authors(payload: &mut serde_json::Value) -> bool {
    let before = payload.get("authors").cloned();
    omit_local_person_authors(payload);
    if let Some(authors) = payload
        .get_mut("authors")
        .and_then(serde_json::Value::as_array_mut)
    {
        let mut marker = false;
        authors.retain_mut(|author| {
            if matches!(
                author.get("kind").and_then(serde_json::Value::as_str),
                Some("human" | "public" | "named" | "link" | "unattributed")
            ) {
                if marker {
                    return false;
                }
                *author = serde_json::json!({"kind": "unattributed"});
                marker = true;
            }
            true
        });
    }
    payload.get("authors") != before.as_ref()
}

pub(crate) fn omit_unproven_hosted_authors(payload: &mut serde_json::Value) -> bool {
    mark_unproven_hosted_authors(&mut payload.clone()) && omit_client_identity_authors(payload)
}

pub(crate) fn relay_person_id(id: &str) -> Option<&str> {
    (!id.starts_with("local:")).then_some(id)
}

/// Persist repaired wire payloads before sending, preserving exact echo checks.
pub(crate) fn repair_queued_moment_authors(
    store: &mut dohc_engine_storage::EngineStore,
    ops: &mut [crate::ReplicationEnvelope],
    faults: &dyn dohc_engine_storage::FaultInjector,
    native_settlements: bool,
) -> Result<dohc_engine_storage::TxnOutcome<()>, SyncError> {
    use dohc_engine_storage::TxnOutcome;
    let repairs: Vec<_> = ops
        .iter()
        .enumerate()
        .filter_map(|(index, op)| {
            if op.op_kind != "moment.append" {
                return None;
            }
            let mut payload = op.payload.clone();
            let marked = mark_unproven_hosted_authors(&mut payload);
            // A native credential does not attest declared authors. Both paths
            // need a settlement proof to publish relay-derived attribution.
            let omitted = if native_settlements {
                omit_local_person_authors(&mut payload)
            } else {
                omit_client_identity_authors(&mut payload)
            };
            (marked || omitted).then_some((index, payload))
        })
        .collect();
    if repairs.is_empty() {
        return Ok(TxnOutcome::Committed(()));
    }
    let outcome = store.write_with(faults, |tx| {
        let mut repaired = Vec::new();
        for (index, payload) in repairs {
            let op = &ops[index];
            let payload_json = serde_json::to_string(&payload).map_err(SyncError::corrupt)?;
            let updated = tx
                .execute(
                    "UPDATE replication_log SET payload_json=?1 \
                 WHERE workspace_id=?2 AND origin_id=?3 AND origin_seq=?4 \
                   AND op_kind='moment.append' AND imported=0",
                    params![payload_json, op.workspace_id, op.origin_id, op.origin_seq],
                )
                .map_err(SyncError::persist)?;
            if updated == 1 {
                let mut marked = op.clone();
                marked.payload = payload.clone();
                crate::settlement_publication::refresh_in_tx(tx, &marked)?;
                repaired.push((index, payload));
            }
        }
        Ok::<_, SyncError>(repaired)
    })?;
    match outcome {
        TxnOutcome::Committed(repaired) => {
            for (index, payload) in repaired {
                ops[index].payload = payload;
            }
            Ok(TxnOutcome::Committed(()))
        }
        TxnOutcome::Crashed { committed } => Ok(TxnOutcome::Crashed { committed }),
    }
}

struct MomentPayloadRow {
    moment_id: String,
    version_id: String,
    object_id: String,
    object_created_at_ms: i64,
    path: String,
    recorded_at_ms: i64,
    operation: String,
    payload_before_blob_sha256: Option<String>,
    payload_before_path: Option<String>,
    payload_after_blob_sha256: String,
    payload_after_path: String,
    payload_before_content_kind: Option<String>,
    payload_before_byte_length: Option<i64>,
    payload_after_content_kind: Option<String>,
    payload_after_byte_length: Option<i64>,
    metadata_origin: String,
    metadata_summary: Option<String>,
    metadata_correlation_id: Option<String>,
    author_json: Option<String>,
    before_present: i64,
    before_object_id: Option<String>,
    before_version_id: Option<String>,
    before_path: Option<String>,
    before_updated_at_ms: Option<i64>,
    before_latest_moment_id: Option<String>,
    before_metadata_origin: Option<String>,
    before_metadata_summary: Option<String>,
    before_metadata_correlation_id: Option<String>,
}

/// Accepted text a published moment names as its before-image in place of
/// the moment's local preimage. The local rollback tuple is unchanged.
pub(crate) struct PortableBefore {
    fields: serde_json::Map<String, serde_json::Value>,
}

impl PortableBefore {
    pub(crate) fn apply_to(&self, payload: &mut serde_json::Value) {
        let object = payload
            .as_object_mut()
            .expect("moment payload is an object");
        for (field, value) in &self.fields {
            object.insert(field.clone(), value.clone());
        }
    }

    pub(crate) fn bootstrap(payload: &serde_json::Value) -> Self {
        let fields = payload
            .as_object()
            .expect("moment payload is an object")
            .iter()
            .filter(|(name, _)| name.starts_with("before") || name.starts_with("payloadBefore"))
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect();
        Self { fields }
    }

    pub(crate) fn published(payload: &serde_json::Value) -> Self {
        let present = payload["operation"] != "delete";
        let mut fields = serde_json::Map::new();
        fields.insert(
            "beforePresent".to_owned(),
            serde_json::json!(if present { "present" } else { "null" }),
        );
        for (target, source) in [
            ("payloadBeforePath", "payloadAfterPath"),
            ("payloadBeforeContentKind", "payloadAfterContentKind"),
            ("payloadBeforeBlobSha256", "payloadAfterBlobSha256"),
            ("payloadBeforeByteLength", "payloadAfterByteLength"),
            ("beforePath", "payloadAfterPath"),
            ("beforeContentKind", "payloadAfterContentKind"),
            ("beforeBlobSha256", "payloadAfterBlobSha256"),
            ("beforeByteLength", "payloadAfterByteLength"),
            ("beforeObjectId", "objectId"),
            ("beforeVersionId", "versionId"),
            ("beforeUpdatedAtMs", "recordedAtMs"),
            ("beforeLatestMomentId", "momentId"),
            ("beforeMetadata", "metadata"),
        ] {
            fields.insert(
                target.to_owned(),
                if present {
                    payload[source].clone()
                } else {
                    serde_json::Value::Null
                },
            );
        }
        if let Some(origin) = fields
            .get_mut("beforeMetadata")
            .and_then(|v| v.get_mut("origin"))
            && let Some(value) = origin.as_str()
        {
            *origin = serde_json::Value::String(replicated_moment_origin(value).to_owned());
        }
        Self { fields }
    }
}

/// Project one committed domain moment into the relay-visible log.
/// A checked delete stays local until its pending publication job is removed.
/// A tracked large file's own moments stay local. What is sent of it is what
/// changed since, once a relay has the content.
///
/// The caller must check [`crate::workspace_replicates_with_relay_in_tx`]
/// before this function because the local journal requires a sync identity.
pub fn journal_moment_append_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
) -> Result<(), SyncError> {
    let recovery: bool = tx
        .query_row(
            concat!(
                "SELECT NOT (",
                dohc_engine_domain::exclude_capture_recovery_sql!(),
                ") FROM moments WHERE workspace_id=?1 AND moment_id=?2"
            ),
            params![workspace_id, moment_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if recovery || checked_delete_is_pending_in_tx(tx, workspace_id, moment_id)? {
        return Ok(());
    }
    if let Some(file) = built_file_of_moment_in_tx(tx, workspace_id, moment_id)? {
        crate::conflict_review::settle_after_local_change_in_tx(tx, workspace_id, moment_id)?;
        // Moves and deletes go at once, so that a name is free elsewhere before
        // another file takes it here.
        return crate::large_file_send::send_in_tx(tx, &file, None);
    }
    let (payload, recorded_at_ms) =
        published_moment_append_payload_in_tx(tx, workspace_id, moment_id)?;
    let coordinate = crate::journal_local_op_coordinate_in_tx(
        tx,
        workspace_id,
        "moment.append",
        &payload,
        recorded_at_ms,
    )?;
    mark_export_in_tx(tx, workspace_id, coordinate, payload, recorded_at_ms)?;
    crate::conflict_review::settle_after_local_change_in_tx(tx, workspace_id, moment_id)
}

/// The file that `moment_id` changed, when
/// [`crate::large_file_send::is_built_to_send`].
fn built_file_of_moment_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
) -> Result<Option<LargeFile>, SyncError> {
    if !dohc_engine_storage::has_large_file_tables(tx)? {
        return Ok(None);
    }
    let file = tx
        .query_row(
            "SELECT version_id,object_id FROM moments WHERE workspace_id=?1 AND moment_id=?2",
            [workspace_id, moment_id],
            |row| {
                Ok(LargeFile {
                    workspace_id: workspace_id.to_owned(),
                    version_id: row.get(0)?,
                    object_id: row.get(1)?,
                })
            },
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    Ok(match file {
        Some(file) if crate::large_file_send::is_built_to_send(tx, &file, moment_id)? => Some(file),
        _ => None,
    })
}

/// Journal a `moment.append` that was built from what is sent and what is here.
pub(crate) fn journal_built_moment_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: serde_json::Value,
    recorded_at_ms: i64,
) -> Result<(), SyncError> {
    let coordinate = crate::journal_local_op_coordinate_in_tx(
        tx,
        workspace_id,
        "moment.append",
        &payload,
        recorded_at_ms,
    )?;
    mark_export_in_tx(tx, workspace_id, coordinate, payload, recorded_at_ms)
}

/// The fork point other devices get for a version. They receive few of a large
/// file's moments, so a fork made after another one starts from the last
/// moment before it that they do receive.
fn sent_fork_moment_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    fork_moment_id: Option<&str>,
) -> Result<Option<String>, SyncError> {
    let Some(moment_id) = fork_moment_id else {
        return Ok(None);
    };
    if built_file_of_moment_in_tx(tx, workspace_id, moment_id)?.is_none()
        || crate::large_file_send::is_sent(tx, workspace_id, moment_id)?
    {
        return Ok(Some(moment_id.to_owned()));
    }
    tx.query_row(
        concat!(
            "SELECT m.moment_id FROM moments f JOIN moments m \
               ON m.workspace_id=f.workspace_id AND m.version_id=f.version_id \
                 AND m.moment_order<f.moment_order \
             WHERE f.workspace_id=?1 AND f.moment_id=?2 \
               AND COALESCE(m.sync_record_only,0)=0 AND ",
            dohc_engine_domain::exclude_capture_recovery_sql!("m"),
            " AND (NOT EXISTS (SELECT 1 FROM large_files l \
                 WHERE l.workspace_id=m.workspace_id AND l.object_id=m.object_id) \
                 AND NOT ",
            crate::large_file_send::was_large_here_sql!("m"),
            " OR EXISTS (SELECT 1 FROM replication_log r WHERE r.workspace_id=m.workspace_id \
                 AND r.op_kind='moment.append' AND r.apply_disposition='applied' \
                 AND json_extract(r.payload_json,'$.momentId')=+m.moment_id)) \
             ORDER BY m.moment_order DESC LIMIT 1"
        ),
        [workspace_id, moment_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

fn checked_delete_is_pending_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
) -> Result<bool, SyncError> {
    tx.query_row("SELECT EXISTS(SELECT 1 FROM materialization_jobs WHERE workspace_id=?1 AND job_id='restore-delete-mat_'||?2)",
        params![workspace_id, moment_id], |row| row.get(0)).map_err(SyncError::corrupt)
}

pub(crate) fn lane_before_in_tx(
    tx: &Transaction<'_>,
    key: &dohc_engine_collab::DocKey,
) -> Result<Option<PortableBefore>, SyncError> {
    let uses_file_preimage: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3
           AND file_export_lane IN (1,2,3))",
        params![key.workspace_id,key.version_id,key.object_id],
        |row| row.get(0),
    ).map_err(SyncError::corrupt)?;
    if !uses_file_preimage {
        return Ok(None);
    }
    match crate::enrolment::last_file_export_in_tx(tx, key)? {
        crate::enrolment::LastFileExport::Known(last) => {
            crate::enrolment::file_version_before_in_tx(tx, key, last.as_ref()).map(Some)
        }
        crate::enrolment::LastFileExport::UnexplainedGap => Ok(None),
    }
}

pub(crate) fn published_moment_append_payload_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
) -> Result<(serde_json::Value, i64), SyncError> {
    let (mut payload, recorded_at_ms) = moment_append_payload_in_tx(tx, workspace_id, moment_id)?;
    let key = dohc_engine_collab::DocKey {
        workspace_id: workspace_id.to_owned(),
        version_id: payload["versionId"]
            .as_str()
            .expect("moment names its version")
            .to_owned(),
        object_id: payload["objectId"]
            .as_str()
            .expect("moment names its object")
            .to_owned(),
    };
    // A published moment keeps its original preimage after promotion and later exports.
    let published: Option<String> = tx.query_row(
            "SELECT payload_json FROM replication_log WHERE workspace_id=?1 AND op_kind='moment.append'
               AND json_extract(payload_json,'$.versionId')=+?2 AND json_extract(payload_json,'$.objectId')=+?3
               AND json_extract(payload_json,'$.momentId')=?4
               AND (imported=0 OR NOT EXISTS(SELECT 1 FROM replication_pending_refusals p
                 WHERE p.workspace_id=replication_log.workspace_id AND p.origin_id=replication_log.origin_id AND p.origin_seq=replication_log.origin_seq))
               ORDER BY rowid DESC LIMIT 1",
            params![workspace_id,key.version_id,key.object_id,moment_id], |row| row.get(0),
        ).optional().map_err(SyncError::corrupt)?;
    let published = match published {
        Some(published) => Some(published),
        None => tx
            .query_row(
                "SELECT o.payload_json FROM replication_pending_conflict_moments m
                   JOIN replication_pending_conflict_ops o USING(bundle_order,op_index)
                 WHERE m.workspace_id=?1 AND m.moment_id=?2",
                params![workspace_id, moment_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(SyncError::corrupt)?,
    };
    if let Some(published) = published {
        let published = serde_json::from_str(&published).map_err(SyncError::corrupt)?;
        PortableBefore::bootstrap(&published).apply_to(&mut payload);
    } else if let Some(before) = lane_before_in_tx(tx, &key)? {
        before.apply_to(&mut payload);
    }
    Ok((payload, recorded_at_ms))
}

/// [`journal_moment_append_in_tx`] with `before` as the whole public before group.
pub(crate) fn journal_moment_append_from_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
    before: &PortableBefore,
    unproven: fn(&mut serde_json::Value) -> bool,
) -> Result<(), SyncError> {
    let (payload, recorded_at_ms) =
        moment_payload_in_tx(tx, workspace_id, moment_id, Some(before), unproven)?;
    let coordinate = crate::journal_local_op_coordinate_in_tx(
        tx,
        workspace_id,
        "moment.append",
        &payload,
        recorded_at_ms,
    )?;
    mark_export_in_tx(tx, workspace_id, coordinate, payload, recorded_at_ms)
}

pub(crate) fn journal_saved_settlement_moment_in_tx(
    tx: &Transaction<'_>,
    workspace: &str,
    moment: &str,
    before: Option<&PortableBefore>,
) -> Result<i64, SyncError> {
    use rusqlite::OptionalExtension;
    let prior:Option<i64>=tx.query_row("SELECT origin_seq FROM replication_log WHERE workspace_id=?1 AND op_kind='moment.append' AND imported=0 AND json_extract(payload_json,'$.momentId')=?2 LIMIT 1",params![workspace,moment],|r|r.get(0)).optional().map_err(SyncError::corrupt)?;
    if let Some(sequence) = prior {
        return Ok(sequence);
    }
    let (payload, recorded) =
        moment_payload_in_tx(tx, workspace, moment, before, mark_unproven_hosted_authors)?;
    let coordinate = crate::journal_local_op_coordinate_in_tx(
        tx,
        workspace,
        "moment.append",
        &payload,
        recorded,
    )?;
    let sequence = coordinate.1;
    mark_export_in_tx(tx, workspace, coordinate, payload, recorded)?;
    Ok(sequence)
}

pub(crate) fn moment_append_payload_from_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
    before: &PortableBefore,
) -> Result<serde_json::Value, SyncError> {
    moment_payload_in_tx(
        tx,
        workspace_id,
        moment_id,
        Some(before),
        mark_unproven_hosted_authors,
    )
    .map(|(payload, _)| payload)
}

pub(crate) fn moment_append_payload_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
) -> Result<(serde_json::Value, i64), SyncError> {
    moment_payload_in_tx(
        tx,
        workspace_id,
        moment_id,
        None,
        mark_unproven_hosted_authors,
    )
}

fn mark_export_in_tx(
    tx: &Transaction<'_>,
    workspace: &str,
    (origin_id, origin_seq): (String, i64),
    payload: serde_json::Value,
    recorded: i64,
) -> Result<(), SyncError> {
    if payload.get("attributionUnavailable").is_none() {
        return Ok(());
    }
    let envelope = crate::ReplicationEnvelope {
        workspace_id: workspace.into(),
        origin_id,
        origin_seq,
        relay_seq: None,
        op_kind: "moment.append".into(),
        payload,
        recorded_at_ms: recorded,
        settlement_admission: None,
        admitted_author_snapshot: None,
    };
    crate::settlement_publication::refresh_in_tx(tx, &envelope)?;
    Ok(())
}

fn moment_payload_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
    portable_before: Option<&PortableBefore>,
    unproven: fn(&mut serde_json::Value) -> bool,
) -> Result<(serde_json::Value, i64), SyncError> {
    let row = tx
        .query_row(
            "SELECT m.moment_id, m.version_id, m.object_id, o.created_at_ms, m.path, \
                    m.recorded_at_ms, m.operation, m.payload_before_blob_sha256, \
                    m.payload_before_path, m.payload_after_blob_sha256, m.payload_after_path, \
                    m.payload_before_content_kind, \
                    CASE m.payload_before_content_kind \
                      WHEN 'binary' THEN (SELECT byte_length FROM binary_blobs WHERE sha256=m.payload_before_blob_sha256) \
                      ELSE (SELECT byte_length FROM blobs WHERE sha256=m.payload_before_blob_sha256) END, \
                    m.payload_after_content_kind, \
                    CASE m.payload_after_content_kind \
                      WHEN 'binary' THEN (SELECT byte_length FROM binary_blobs WHERE sha256=m.payload_after_blob_sha256) \
                      ELSE (SELECT byte_length FROM blobs WHERE sha256=m.payload_after_blob_sha256) END, \
                    m.metadata_origin, m.metadata_summary, m.metadata_correlation_id, \
                    m.author_json, m.before_present, \
                    COALESCE(m.before_object_id, CASE WHEN m.before_present=2 THEN m.object_id END), \
                    COALESCE(m.before_version_id, CASE WHEN m.before_present=2 THEN m.version_id END), \
                    COALESCE(m.before_path, m.payload_before_path), \
                    COALESCE(m.before_updated_at_ms, p.recorded_at_ms, f.updated_at_ms), \
                    m.before_latest_moment_id, \
                    COALESCE(m.before_metadata_origin, p.metadata_origin, f.metadata_origin), \
                    COALESCE(m.before_metadata_summary, p.metadata_summary, f.metadata_summary), \
                    COALESCE(m.before_metadata_correlation_id, p.metadata_correlation_id, f.metadata_correlation_id) \
             FROM moments m \
             JOIN file_objects o ON o.workspace_id=m.workspace_id AND o.object_id=m.object_id \
             LEFT JOIN moments p ON p.workspace_id=m.workspace_id AND p.moment_id=m.before_latest_moment_id \
             LEFT JOIN fork_base_snapshots f ON f.workspace_id=m.workspace_id AND f.version_id=m.version_id \
               AND f.object_id=m.object_id AND f.latest_moment_id=m.before_latest_moment_id \
             WHERE m.workspace_id=?1 AND m.moment_id=?2",
            params![workspace_id, moment_id],
            |row| {
                Ok(MomentPayloadRow {
                    moment_id: row.get(0)?,
                    version_id: row.get(1)?,
                    object_id: row.get(2)?,
                    object_created_at_ms: row.get(3)?,
                    path: row.get(4)?,
                    recorded_at_ms: row.get(5)?,
                    operation: row.get(6)?,
                    payload_before_blob_sha256: row.get(7)?,
                    payload_before_path: row.get(8)?,
                    payload_after_blob_sha256: row.get(9)?,
                    payload_after_path: row.get(10)?,
                    payload_before_content_kind: row.get(11)?,
                    payload_before_byte_length: row.get(12)?,
                    payload_after_content_kind: row.get(13)?,
                    payload_after_byte_length: row.get(14)?,
                    metadata_origin: row.get(15)?,
                    metadata_summary: row.get(16)?,
                    metadata_correlation_id: row.get(17)?,
                    author_json: row.get(18)?,
                    before_present: row.get(19)?,
                    before_object_id: row.get(20)?,
                    before_version_id: row.get(21)?,
                    before_path: row.get(22)?,
                    before_updated_at_ms: row.get(23)?,
                    before_latest_moment_id: row.get(24)?,
                    before_metadata_origin: row.get(25)?,
                    before_metadata_summary: row.get(26)?,
                    before_metadata_correlation_id: row.get(27)?,
                })
            },
        )
        .map_err(SyncError::corrupt)?;
    if dohc_engine_domain::is_capture_recovery_origin(&row.metadata_origin) {
        return Err(SyncError::InvalidInput {
            reason: "capture recovery cannot enter the file journal",
        });
    }
    let authors = row
        .author_json
        .as_deref()
        .map(serde_json::from_str::<serde_json::Value>)
        .transpose()
        .map_err(|_| SyncError::InvalidInput {
            reason: "stored moment author is malformed",
        })?;
    let before_metadata = row.before_metadata_origin.as_ref().map(|origin| {
        serde_json::json!({
            "origin": replicated_moment_origin(origin),
            "summary": row.before_metadata_summary,
            "correlationId": row.before_metadata_correlation_id,
        })
    });
    let mut payload = serde_json::json!({
        "momentId": row.moment_id,
        "versionId": row.version_id,
        "objectId": row.object_id,
        "objectCreatedAtMs": row.object_created_at_ms,
        "path": row.path,
        "recordedAtMs": row.recorded_at_ms,
        "operation": row.operation,
        "payloadBeforeBlobSha256": &row.payload_before_blob_sha256,
        "payloadBeforePath": row.payload_before_path,
        "payloadAfterBlobSha256": row.payload_after_blob_sha256,
        "payloadAfterPath": row.payload_after_path,
        "payloadBeforeContentKind": &row.payload_before_content_kind,
        "payloadBeforeByteLength": &row.payload_before_byte_length,
        "payloadAfterContentKind": row.payload_after_content_kind,
        "payloadAfterByteLength": row.payload_after_byte_length,
        "metadata": {
            "origin": replicated_moment_origin(&row.metadata_origin),
            "summary": row.metadata_summary,
            "correlationId": row.metadata_correlation_id,
        },
        "authors": authors,
        "beforePresent": if row.before_present == 2 { "present" } else { "null" },
        "beforeObjectId": row.before_object_id,
        "beforeVersionId": row.before_version_id,
        "beforePath": row.before_path,
        "beforeBlobSha256": &row.payload_before_blob_sha256,
        "beforeContentKind": &row.payload_before_content_kind,
        "beforeByteLength": &row.payload_before_byte_length,
        "beforeUpdatedAtMs": row.before_updated_at_ms,
        "beforeLatestMomentId": row.before_latest_moment_id,
        "beforeMetadata": before_metadata,
    });
    if let Some(before) = portable_before {
        before.apply_to(&mut payload);
    }
    let unavailable: Option<(String,String)> = tx.query_row("SELECT settlement_id,reason FROM live_settlement_attribution_unavailable WHERE workspace_id=?1 AND moment_id=?2",params![workspace_id,row.moment_id],|r|Ok((r.get(0)?,r.get(1)?))).optional().map_err(SyncError::corrupt)?;
    if let Some((id, reason)) = unavailable {
        payload
            .as_object_mut()
            .expect("moment payload is an object")
            .remove("authors");
        payload["attributionUnavailable"] = serde_json::json!({"settlementId":id,"reason":reason});
        payload["metadata"]["summary"] =
            serde_json::Value::String("Attribution unavailable".into());
    }
    let proof_ready: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM live_device_settlements s JOIN live_settlement_publication_states p USING(settlement_id) WHERE s.workspace_id=?1 AND s.moment_id=?2)",params![workspace_id,row.moment_id],|r|r.get(0)).map_err(SyncError::corrupt)?;
    if !proof_ready
        && payload.get("attributionUnavailable").is_none()
        && let Some([author]) = payload["authors"].as_array().map(Vec::as_slice)
        && author["kind"] == "human"
        && author.get("humanName").is_none()
        && author.get("relayConfirmed").is_none()
        && let Some(account_id) = author["humanId"].as_str()
        && let Some(context) = ordinary_account_context(account_id)
    {
        payload["authorContext"] = context;
    }
    if !proof_ready {
        unproven(&mut payload);
    }
    omit_local_person_authors(&mut payload);
    if let Some(authors) = payload
        .get_mut("authors")
        .and_then(serde_json::Value::as_array_mut)
    {
        for author in authors {
            if matches!(
                author.get("kind").and_then(serde_json::Value::as_str),
                Some("agent" | "automation")
            ) && author
                .get("onBehalfOf")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|id| relay_person_id(id).is_none())
            {
                author
                    .as_object_mut()
                    .expect("author with kind is an object")
                    .remove("onBehalfOf");
            }
        }
    }
    if measured_json_len(&payload)? > PAYLOAD_PACKING_TARGET_BYTES {
        payload["beforeMetadata"] = serde_json::Value::Null;
    }
    Ok((payload, row.recorded_at_ms))
}

/// The files a version began with, as `version.create` rows.
fn fork_rows_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
) -> Result<Vec<serde_json::Value>, SyncError> {
    let mut statement = tx
        .prepare(
            "SELECT s.object_id, o.created_at_ms, s.path, s.content_kind, \
                    CASE s.content_kind WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END, \
                    s.updated_at_ms, s.latest_moment_id, s.metadata_origin, \
                    s.metadata_summary, s.metadata_correlation_id \
             FROM fork_base_snapshots s JOIN file_objects o \
               ON o.workspace_id=s.workspace_id AND o.object_id=s.object_id \
             WHERE s.workspace_id=?1 AND s.version_id=?2 ORDER BY s.path",
        )
        .map_err(SyncError::corrupt)?;
    statement
        .query_map(params![workspace_id, version_id], |row| {
            Ok(serde_json::json!({
                "objectId": row.get::<_, String>(0)?,
                "objectCreatedAtMs": row.get::<_, i64>(1)?,
                "path": row.get::<_, String>(2)?,
                "contentKind": row.get::<_, String>(3)?,
                "blobSha256": row.get::<_, String>(4)?,
                "updatedAtMs": row.get::<_, i64>(5)?,
                "latestMomentId": row.get::<_, String>(6)?,
                "metadata": {
                    "origin": row.get::<_, String>(7)?,
                    "summary": row.get::<_, Option<String>>(8)?,
                    "correlationId": row.get::<_, Option<String>>(9)?,
                },
            }))
        })
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)
}

fn version_header_in_tx(
    tx: &Transaction<'_>,
    record: &VersionRecord,
) -> Result<serde_json::Value, SyncError> {
    let fork_moment_id =
        sent_fork_moment_in_tx(tx, &record.workspace_id, record.fork_moment_id.as_deref())?;
    Ok(serde_json::json!({
        "versionId": record.version_id,
        "name": record.name,
        "kind": record.kind.as_str(),
        "forkVersionId": record.fork_version_id,
        "forkMomentId": fork_moment_id,
        "createdAtMs": record.created_at_ms,
        "forkSnapshots": [],
    }))
}

/// Say that a version began with a large file whose content no relay had when
/// the version was sent.
pub(crate) fn journal_late_fork_row_in_tx(
    tx: &Transaction<'_>,
    file: &LargeFile,
    as_sent: impl FnOnce(&mut serde_json::Value),
) -> Result<(), SyncError> {
    let record = dohc_engine_domain::store::get_version(tx, &file.workspace_id, &file.version_id)
        .map_err(crate::conflict_resolve_v1::map_local_domain_error)?
        .ok_or(SyncError::CoordinateDiverged)?;
    let mut row = fork_rows_in_tx(tx, &file.workspace_id, &file.version_id)?
        .into_iter()
        .find(|row| row["objectId"] == file.object_id.as_str())
        .ok_or(SyncError::CoordinateDiverged)?;
    as_sent(&mut row);
    let mut payload = version_header_in_tx(tx, &record)?;
    payload["forkSnapshots"] = serde_json::json!([row]);
    journal_local_op_in_tx(
        tx,
        &file.workspace_id,
        "version.create",
        &payload,
        record.created_at_ms,
    )
    .map(drop)
}

/// Project one committed named-version fork into the relay-visible log.
pub fn journal_version_create_in_tx(
    tx: &Transaction<'_>,
    record: &VersionRecord,
) -> Result<(), SyncError> {
    let mut fork_snapshots = fork_rows_in_tx(tx, &record.workspace_id, &record.version_id)?;
    // A head an older build captured at a path the floor now ignores (an old
    // `.DS_Store`) stays local; a receiver would skip it anyway.
    fork_snapshots.retain(|row| {
        !row["path"]
            .as_str()
            .is_some_and(crate::path_policy::floor_ignores)
    });
    // A large file whose content no relay has yet follows once one does.
    let large = dohc_engine_storage::large_file_ids(tx, &record.workspace_id)?;
    let mut sent = Vec::with_capacity(fork_snapshots.len());
    for mut row in fork_snapshots {
        let object_id = row["objectId"].as_str().unwrap_or_default().to_owned();
        // It can be text in this version and large in another.
        if large.contains(&object_id) && row["contentKind"] == "binary" {
            let file = LargeFile {
                workspace_id: record.workspace_id.clone(),
                version_id: record.version_id.clone(),
                object_id,
            };
            if !crate::large_file_send::fork_row_with_version(tx, &file, &mut row)? {
                continue;
            }
        }
        sent.push(row);
    }
    let fork_snapshots = sent;
    let header = version_header_in_tx(tx, record)?;
    // One op per packed group: a bigger fork costs more ops, never a refusal.
    // A pull boundary can expose the version before its later groups arrive.
    // Local writes in that window win path collisions; the shipped fork base
    // still records the origin's fork-time content for later merges.
    for fork_snapshots in pack_fork_rows(&header, fork_snapshots)? {
        let mut payload = header.clone();
        payload["forkSnapshots"] = serde_json::json!(fork_snapshots);
        journal_local_op_in_tx(
            tx,
            &record.workspace_id,
            "version.create",
            &payload,
            record.created_at_ms,
        )?;
    }
    Ok(())
}

/// Project one committed secret put into the relay-visible log.
pub fn journal_secret_put_in_tx(
    tx: &Transaction<'_>,
    moment: &SecretMomentRecord,
) -> Result<(), SyncError> {
    let (iv_base64, auth_tag_base64, ciphertext_base64, byte_length) = tx
        .query_row(
            "SELECT iv_base64, auth_tag_base64, ciphertext_base64, byte_length \
             FROM secret_files WHERE workspace_id=?1 AND version_id=?2 AND path=?3",
            params![moment.workspace_id, moment.version_id, moment.path],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, i64>(3)?,
                ))
            },
        )
        .map_err(SyncError::corrupt)?;
    journal_secret_put_from_moment_in_tx(
        tx,
        moment,
        &iv_base64,
        &auth_tag_base64,
        &ciphertext_base64,
        byte_length,
    )
}

/// Project one retained secret moment into the relay-visible log.
pub fn journal_secret_put_from_moment_in_tx(
    tx: &Transaction<'_>,
    moment: &SecretMomentRecord,
    iv_base64: &str,
    auth_tag_base64: &str,
    ciphertext_base64: &str,
    byte_length: i64,
) -> Result<(), SyncError> {
    let ciphertext = decode_stored_ciphertext(ciphertext_base64)?;
    let payload = serde_json::json!({
        "versionId": moment.version_id,
        "path": moment.path,
        "metadata": secret_metadata(moment),
        "ivBase64": iv_base64,
        "authTagBase64": auth_tag_base64,
        "ciphertextSha256": hex_sha256(&ciphertext),
        "byteLength": byte_length,
    });
    journal_local_op_in_tx(
        tx,
        &moment.workspace_id,
        "secret.file.put",
        &payload,
        moment.recorded_at_ms,
    )
    .map(|_| ())
}

/// Project one committed secret delete into the relay-visible log.
pub fn journal_secret_delete_in_tx(
    tx: &Transaction<'_>,
    moment: &SecretMomentRecord,
) -> Result<(), SyncError> {
    let payload = serde_json::json!({
        "versionId": moment.version_id,
        "path": moment.path,
        "metadata": secret_metadata(moment),
    });
    journal_local_op_in_tx(
        tx,
        &moment.workspace_id,
        "secret.file.delete",
        &payload,
        moment.recorded_at_ms,
    )
    .map(|_| ())
}

/// Project one committed secret-version fork into the relay-visible log.
pub fn journal_secret_version_fork_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    from_version_id: &str,
    to_version_id: &str,
    recorded_at_ms: i64,
) -> Result<(), SyncError> {
    let mut statement = tx
        .prepare(
            "SELECT path, iv_base64, auth_tag_base64, ciphertext_base64, byte_length, \
                    updated_at_ms \
                    FROM secret_fork_bases \
             WHERE workspace_id=?1 AND version_id=?2 ORDER BY path",
        )
        .map_err(SyncError::corrupt)?;
    let stored = statement
        .query_map(params![workspace_id, to_version_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, i64>(4)?,
                row.get::<_, i64>(5)?,
            ))
        })
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    let rows = stored
        .into_iter()
        .map(
            |(path, iv_base64, auth_tag_base64, ciphertext_base64, byte_length, updated_at_ms)| {
                let ciphertext = decode_stored_ciphertext(&ciphertext_base64)?;
                Ok(serde_json::json!({
                    "path": path,
                    "ivBase64": iv_base64,
                    "authTagBase64": auth_tag_base64,
                    "ciphertextSha256": hex_sha256(&ciphertext),
                    "byteLength": byte_length,
                    "updatedAtMs": updated_at_ms,
                }))
            },
        )
        .collect::<Result<Vec<_>, SyncError>>()?;
    let total_rows = rows.len();
    let packing_header = serde_json::json!({
        "toVersionId": to_version_id,
        "fromVersionId": from_version_id,
        "chunkIndex": usize::MAX,
        "totalRows": total_rows,
        "rows": [],
    });
    // The packing header carries the widest `chunkIndex` there can be, so every
    // real chunk header measures the same or smaller.
    for (chunk_index, rows) in pack_fork_rows(&packing_header, rows)?
        .into_iter()
        .enumerate()
    {
        let mut payload = packing_header.clone();
        payload["chunkIndex"] = serde_json::json!(chunk_index);
        payload["rows"] = serde_json::json!(rows);
        journal_local_op_in_tx(
            tx,
            workspace_id,
            "secret.version.fork",
            &payload,
            recorded_at_ms,
        )?;
    }
    Ok(())
}

/// How far below the payload cap payload packing stops.
///
/// The relay re-measures every pushed payload with its own serializer
/// (`stableJsonStringify`, `services/sync-relay/src/server.ts`), so two
/// implementations decide one byte count. The headroom absorbs any drift
/// between them — a dependency upgrade or an escaping edge case — which would
/// otherwise refuse an op the engine had already journaled and wedge the
/// outbound queue. `journal_local_op_in_tx` remains the single enforced limit;
/// fork packing uses the target to split rows, and `moment.append` trimming
/// uses it to shed optional before-state metadata. Packing smaller never
/// refuses valid work.
const PAYLOAD_PACKING_HEADROOM_BYTES: usize = 4096;
const PAYLOAD_PACKING_TARGET_BYTES: usize =
    crate::MAX_PAYLOAD_JSON_BYTES - PAYLOAD_PACKING_HEADROOM_BYTES;

/// Split fork rows into payload-sized groups, measuring the header once and
/// each row once.
///
/// Every group this returns serializes at or below `PAYLOAD_PACKING_TARGET_BYTES`,
/// so a larger fork costs more operations and is never refused. The packer only
/// splits: `journal_local_op_in_tx` stays the single owner of the payload cap,
/// and refuses the one row a split cannot help — a row wider than a whole
/// payload.
///
/// `worst_case_fork_snapshot_row_fits` measures that no capped row reaches the
/// target. A row at every field's ceiling — 512-byte ids and paths
/// (`MAX_IDENTIFIER_BYTES`) and two 16 KiB metadata fields
/// (`MAX_METADATA_FIELD_BYTES`), each byte escaped at its worst — makes a
/// 203,572-byte payload against the 258,048-byte target, 54,476 bytes clear.
fn pack_fork_rows(
    empty_payload: &serde_json::Value,
    rows: Vec<serde_json::Value>,
) -> Result<Vec<Vec<serde_json::Value>>, SyncError> {
    let header_len = measured_json_len(empty_payload)?;
    let mut chunks = Vec::new();
    let mut chunk: Vec<serde_json::Value> = Vec::new();
    let mut chunk_len = header_len;
    for row in rows {
        let row_len = measured_json_len(&row)?;
        // The header already carries the empty `[]`, so a row costs its own
        // length plus the one comma that follows the row before it.
        if !chunk.is_empty() && chunk_len + 1 + row_len > PAYLOAD_PACKING_TARGET_BYTES {
            chunks.push(std::mem::take(&mut chunk));
            chunk_len = header_len;
        }
        chunk_len += usize::from(!chunk.is_empty()) + row_len;
        chunk.push(row);
    }
    // A fork with no rows still emits one operation, which is how a peer learns
    // about a version that forked empty.
    chunks.push(chunk);
    Ok(chunks)
}

fn measured_json_len(value: &serde_json::Value) -> Result<usize, SyncError> {
    serde_json::to_vec(value)
        .map(|encoded| encoded.len())
        .map_err(|_| SyncError::InvalidInput {
            reason: "fork replication payload is malformed",
        })
}

fn secret_metadata(moment: &SecretMomentRecord) -> serde_json::Value {
    serde_json::json!({
        "origin": moment.metadata_origin,
        "summary": moment.metadata_summary,
        "correlationId": moment.metadata_correlation_id,
    })
}

fn decode_stored_ciphertext(encoded: &str) -> Result<Vec<u8>, SyncError> {
    STANDARD.decode(encoded).map_err(|_| {
        SyncError::Storage(StorageError::corrupt_public(std::io::Error::other(
            "stored secret ciphertext is malformed",
        )))
    })
}

fn replicated_moment_origin(origin: &str) -> &str {
    match origin {
        "capture" | "ydoc" => "local-file",
        other => other,
    }
}
