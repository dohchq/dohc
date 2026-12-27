use std::collections::HashSet;

use dohc_engine_files::{PathClassification, classify_engine_file_path_normalized};
use dohc_engine_storage::{EngineStore, FaultInjector};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::Deserialize;

use crate::moment_apply::{
    ConflictSide, ContentKind, Metadata, MomentApplyResult, MomentMaterializationChange,
    REPLICATED_SNAPSHOT_ORIGIN, is_active_version, large_files, record_materialization_changes,
};
use crate::{ApplyOutcome, ReplicationEnvelope, SyncError, apply_envelope_with};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct VersionCreatePayload {
    version_id: String,
    name: String,
    kind: String,
    fork_version_id: Option<String>,
    fork_moment_id: Option<String>,
    created_at_ms: i64,
    fork_snapshots: Vec<ForkSnapshot>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ForkSnapshot {
    object_id: String,
    object_created_at_ms: Option<i64>,
    path: String,
    content_kind: Option<String>,
    blob_sha256: String,
    updated_at_ms: i64,
    latest_moment_id: String,
    metadata: SnapshotMetadata,
    /// The version has moved on from this file. It is only what a merge
    /// compares with.
    #[serde(default)]
    fork_base_only: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotMetadata {
    origin: String,
    summary: Option<String>,
    correlation_id: Option<String>,
}

pub fn apply_workspace_envelope(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
) -> Result<ApplyOutcome<()>, SyncError> {
    if envelope.op_kind != "workspace.init" {
        return Err(SyncError::UnsupportedOperation);
    }
    apply_envelope_with(store, envelope, faults, apply_workspace_init)
}

pub fn apply_version_envelope(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
) -> Result<ApplyOutcome<MomentApplyResult>, SyncError> {
    if envelope.op_kind != "version.create" {
        return Err(SyncError::UnsupportedOperation);
    }
    apply_envelope_with(store, envelope, faults, apply_version_create)
}

fn apply_workspace_init(tx: &Transaction<'_>, op: &ReplicationEnvelope) -> Result<(), SyncError> {
    let existing: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM versioned_workspaces w \
             JOIN versions v ON v.workspace_id=w.workspace_id \
               AND v.version_id=w.main_version_id \
             WHERE w.workspace_id=?1)",
            [&op.workspace_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if existing {
        return Ok(());
    }
    tx.execute(
        "INSERT OR IGNORE INTO versioned_workspaces (workspace_id,main_version_id) \
         VALUES (?1,'main')",
        [&op.workspace_id],
    )
    .map_err(SyncError::persist)?;
    tx.execute(
        "INSERT INTO versions \
         (workspace_id,version_id,kind,name,created_at_ms,fork_version_id,fork_moment_id) \
         VALUES (?1,'main','main','Main',?2,NULL,NULL)",
        params![op.workspace_id, op.recorded_at_ms],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

fn apply_version_create(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
) -> Result<MomentApplyResult, SyncError> {
    let has_valid_fork_snapshots = op
        .payload
        .as_object()
        .and_then(|payload| payload.get("forkSnapshots"))
        .is_some_and(serde_json::Value::is_array);
    if !has_valid_fork_snapshots {
        return Err(SyncError::InvalidInput {
            reason: "version.create forkSnapshots is malformed",
        });
    }
    let payload: VersionCreatePayload =
        Deserialize::deserialize(&op.payload).map_err(|_| SyncError::InvalidInput {
            reason: "version.create payload is malformed",
        })?;
    validate_version_payload(&payload)?;

    let existing: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM versions WHERE workspace_id=?1 AND version_id=?2)",
            params![op.workspace_id, payload.version_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !existing && payload.version_id != "main" {
        let collision: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM versions WHERE version_id=?1)",
                [&payload.version_id],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
        if collision {
            return Err(SyncError::InvalidInput {
                reason: "version id belongs to another workspace",
            });
        }
    }

    if let Some(version_id) = payload.fork_version_id.as_deref() {
        tx.query_row(
            "SELECT version_id FROM versions WHERE workspace_id=?1 AND version_id=?2",
            params![op.workspace_id, version_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .ok_or(SyncError::RetryableState {
            reason: "version.create source version is missing",
        })?;
    }

    if !existing {
        tx.execute(
            "INSERT INTO versions \
             (workspace_id,version_id,kind,name,created_at_ms,fork_version_id,fork_moment_id) \
             VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![
                op.workspace_id,
                payload.version_id,
                payload.kind,
                payload.name,
                payload.created_at_ms,
                payload.fork_version_id,
                payload.fork_moment_id
            ],
        )
        .map_err(SyncError::persist)?;
    }
    let mut fork_snapshots = payload.fork_snapshots;
    fork_snapshots.retain(|snapshot| !crate::path_policy::floor_ignores(&snapshot.path));
    validate_shipped_snapshots(&fork_snapshots)?;
    let mut applied = MomentApplyResult::default();
    for snapshot in fork_snapshots {
        insert_shipped_snapshot(
            tx,
            op,
            &payload.version_id,
            payload.created_at_ms,
            snapshot,
            &mut applied,
        )?;
    }
    record_materialization_changes(tx, op, &applied.materialization_changes)?;
    Ok(applied)
}

/// Gate shipped fork snapshots through the same floor the local plaintext
/// write path uses (`validate_plaintext_storable_path`): tracked classification
/// only — secret-classified paths never enter the ordinary blob/snapshot/alias
/// surface — and the wire path must already BE its own canonical form, because
/// these rows are persisted verbatim as durable keys.
fn validate_shipped_snapshots(snapshots: &[ForkSnapshot]) -> Result<(), SyncError> {
    let mut paths = HashSet::with_capacity(snapshots.len());
    for snapshot in snapshots {
        let (classification, normalized) = classify_engine_file_path_normalized(&snapshot.path);
        if classification != PathClassification::Tracked {
            return Err(SyncError::InvalidInput {
                reason: "version.create shipped snapshot path must be tracked",
            });
        }
        if normalized.as_deref() != Some(snapshot.path.as_str()) {
            return Err(SyncError::InvalidInput {
                reason: "version.create shipped snapshot path must be canonical",
            });
        }
        if !paths.insert(snapshot.path.as_str()) {
            return Err(SyncError::InvalidInput {
                reason: "version.create shipped snapshot paths must be unique",
            });
        }
        if !matches!(
            snapshot.content_kind.as_deref(),
            None | Some("text" | "binary")
        ) {
            return Err(SyncError::InvalidInput {
                reason: "version.create shipped snapshot content kind is invalid",
            });
        }
    }
    Ok(())
}

fn validate_version_payload(payload: &VersionCreatePayload) -> Result<(), SyncError> {
    crate::model::bounded(
        &payload.version_id,
        "version.create version id must be non-empty and bounded",
    )?;
    if !matches!(payload.kind.as_str(), "main" | "named") {
        return Err(SyncError::InvalidInput {
            reason: "version.create kind is invalid",
        });
    }
    if let Some(version_id) = payload.fork_version_id.as_deref() {
        crate::model::bounded(
            version_id,
            "version.create source version id must be non-empty and bounded",
        )?;
    }
    Ok(())
}

fn insert_shipped_snapshot(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    version_id: &str,
    version_created_at_ms: i64,
    snapshot: ForkSnapshot,
    applied: &mut MomentApplyResult,
) -> Result<(), SyncError> {
    crate::model::bounded(
        &snapshot.object_id,
        "version.create object id must be non-empty and bounded",
    )?;
    let is_binary = snapshot.content_kind.as_deref().unwrap_or("text") == "binary";
    let blob_exists: bool = if is_binary {
        tx.query_row(
            concat!(
                "SELECT EXISTS(SELECT 1 FROM binary_blobs WHERE sha256=?1 AND byte_length=",
                dohc_engine_storage::stored_binary_length_sql!("binary_blobs"),
                ")"
            ),
            [&snapshot.blob_sha256],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?
    } else {
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM blobs WHERE sha256=?1)",
            [&snapshot.blob_sha256],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?
    };
    if !blob_exists {
        return Err(SyncError::BlobInvalid);
    }
    tx.execute(
        "INSERT OR IGNORE INTO file_objects (workspace_id,object_id,created_at_ms) \
         VALUES (?1,?2,?3)",
        params![
            op.workspace_id,
            snapshot.object_id,
            snapshot
                .object_created_at_ms
                .unwrap_or(version_created_at_ms)
        ],
    )
    .map_err(SyncError::persist)?;
    let mut is_head = !snapshot.fork_base_only;
    let mut large = false;
    if is_binary {
        crate::moment_apply::track_received_large_file(
            tx,
            &op.workspace_id,
            &snapshot.object_id,
            &snapshot.blob_sha256,
            Some(&snapshot.path),
        )?;
        large = dohc_engine_storage::is_large_file(tx, &op.workspace_id, &snapshot.object_id)?;
    }
    if is_head && large {
        is_head = begins_late_with(tx, op, version_id, &snapshot, applied)?;
    } else if is_head {
        // Between groups a local write can claim the path, or move the
        // object elsewhere. The shipped base still belongs to the fork.
        is_head = tx.prepare_cached(
            "SELECT NOT EXISTS(SELECT 1 FROM path_aliases WHERE workspace_id=?1 AND version_id=?2 AND path=?3)
             AND NOT EXISTS(SELECT 1 FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?4)"
        ).and_then(|mut stmt| stmt.query_row(
            params![op.workspace_id, version_id, snapshot.path, snapshot.object_id], |row| row.get(0)
        )).map_err(SyncError::corrupt)?;
    }
    let (content_kind, text_sha, binary_sha) = if is_binary {
        ("binary", None, Some(snapshot.blob_sha256.as_str()))
    } else {
        ("text", Some(snapshot.blob_sha256.as_str()), None)
    };
    for (table, metadata_origin) in [
        ("snapshots", REPLICATED_SNAPSHOT_ORIGIN),
        ("fork_base_snapshots", snapshot.metadata.origin.as_str()),
    ] {
        if table == "snapshots" && !is_head {
            continue;
        }
        let sql = format!(
            "INSERT OR IGNORE INTO {table} \
             (workspace_id,version_id,object_id,path,blob_sha256,updated_at_ms,latest_moment_id,metadata_origin,metadata_summary,metadata_correlation_id,content_kind,binary_sha256) \
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)"
        );
        tx.execute(
            &sql,
            params![
                op.workspace_id,
                version_id,
                snapshot.object_id,
                snapshot.path,
                text_sha,
                snapshot.updated_at_ms,
                snapshot.latest_moment_id,
                metadata_origin,
                snapshot.metadata.summary,
                snapshot.metadata.correlation_id,
                content_kind,
                binary_sha
            ],
        )
        .map_err(SyncError::persist)?;
    }
    if !is_head {
        return Ok(());
    }
    tx.execute(
        "INSERT OR IGNORE INTO path_aliases (workspace_id,version_id,path,object_id) \
         VALUES (?1,?2,?3,?4)",
        params![
            op.workspace_id,
            version_id,
            snapshot.path,
            snapshot.object_id
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

pub(crate) fn redelivered_conflicts_opened(
    store: &dohc_engine_storage::EngineStore,
    envelope: &ReplicationEnvelope,
) -> Result<i64, SyncError> {
    store.read_with(|conn| {
        conn.query_row(
            "SELECT COUNT(*) FROM conflicts WHERE workspace_id=?1 AND metadata_origin='sync' \
               AND target_version_id=?2 AND created_at_ms=?3 AND incoming_latest_moment_id IN \
                 (SELECT CASE type WHEN 'object' THEN json_extract(value,'$.latestMomentId') END \
                  FROM json_each(?4))",
            params![
                envelope.workspace_id,
                envelope.payload["versionId"].as_str(),
                envelope.recorded_at_ms,
                envelope.payload["forkSnapshots"].to_string(),
            ],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)
    })
}

/// Whether a file a version began with becomes that version's file here.
/// A large one arrives once a relay has all of it, which can be long after the
/// version.
///
/// Whatever happened to the file in the version since comes after it, a delete
/// too. If another file has the name by now, the person decides.
fn begins_late_with(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    version_id: &str,
    snapshot: &ForkSnapshot,
    applied: &mut MomentApplyResult,
) -> Result<bool, SyncError> {
    let moved_on: bool = tx
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM moments \
               WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3) \
             OR EXISTS(SELECT 1 FROM snapshots \
               WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
        )
        .and_then(|mut select| {
            select.query_row(
                params![op.workspace_id, version_id, snapshot.object_id],
                |row| row.get(0),
            )
        })
        .map_err(SyncError::corrupt)?;
    if moved_on {
        return Ok(false);
    }
    let held_by = large_files::holder_of(tx, &op.workspace_id, version_id, &snapshot.path)?;
    if let Some(held_by) = held_by {
        let incoming = ConflictSide {
            exists: true,
            path: snapshot.path.clone(),
            object_id: Some(snapshot.object_id.clone()),
            kind: Some(ContentKind::Binary),
            digest: Some(snapshot.blob_sha256.clone()),
            updated_at_ms: Some(snapshot.updated_at_ms),
            latest_moment_id: Some(snapshot.latest_moment_id.clone()),
            metadata: Some(Metadata {
                origin: snapshot.metadata.origin.clone(),
                summary: snapshot.metadata.summary.clone(),
                correlation_id: snapshot.metadata.correlation_id.clone(),
            }),
        };
        applied.conflicts_opened += large_files::ask_about_name_in_tx(
            tx,
            &op.workspace_id,
            version_id,
            &held_by,
            &incoming,
            op.recorded_at_ms,
        )?;
        return Ok(false);
    }
    if is_active_version(tx, &op.workspace_id, version_id)? {
        applied
            .materialization_changes
            .push(MomentMaterializationChange {
                version_id: version_id.to_owned(),
                path: snapshot.path.clone(),
                operation: "write",
                content_kind: ContentKind::Binary.as_str(),
            });
    }
    Ok(true)
}
