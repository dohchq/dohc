use dohc_engine_collab::DocKey;
use dohc_engine_runtime::{CancellationToken, CaptureIngest, WorkspaceSupervisor};
use dohc_engine_storage::{EngineStore, NoFaults, StorageError};
use dohc_engine_sync::{AlwaysLive, NoLiveLeases, ReplicationEnvelope, apply_ydoc_envelope};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone)]
pub struct LoggedOp {
    pub origin_id: String,
    pub origin_seq: i64,
    pub op_kind: String,
    pub payload: serde_json::Value,
    pub recorded_at_ms: i64,
}

impl LoggedOp {
    pub fn is_base(&self) -> bool {
        self.payload.get("isBaseState") == Some(&serde_json::Value::Bool(true))
    }

    pub fn blob_sha(&self) -> String {
        self.payload
            .get("updateBlobSha256")
            .and_then(serde_json::Value::as_str)
            .expect("every ydoc.update names its blob")
            .to_owned()
    }
}

pub fn read_local_ydoc_ops(store: &EngineStore) -> Vec<LoggedOp> {
    store
        .read_with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT origin_id, origin_seq, op_kind, payload_json, recorded_at_ms \
                 FROM replication_log WHERE imported = 0 AND op_kind = 'ydoc.update' ORDER BY origin_id, origin_seq",
            )?;
            let rows = stmt
                .query_map([], |row| {
                    let payload: String = row.get(3)?;
                    Ok(LoggedOp {
                        origin_id: row.get(0)?,
                        origin_seq: row.get(1)?,
                        op_kind: row.get(2)?,
                        payload: serde_json::from_str(&payload).expect("payload json"),
                        recorded_at_ms: row.get(4)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            Ok::<_, rusqlite::Error>(rows)
        })
        .expect("read local ops")
}

pub fn local_ydoc_ops(db: &Path) -> Vec<LoggedOp> {
    let store = EngineStore::open(db, 9_100).expect("open store");
    read_local_ydoc_ops(&store)
}

/// Private chat can mint an origin identity without enabling sync.
fn seed_identity(db: &Path, workspace_id: &str) {
    let mut store = EngineStore::open(db, 9_103).expect("open store");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO sync_identity \
                 (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms) \
                 VALUES (?1, 'origin-local', 'epoch-local', 'stream-local', 1)",
                rusqlite::params![workspace_id],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("seed identity");
}

/// An identity and a durable relay position make local edits eligible for sync.
pub fn enable_sync(db: &Path, workspace_id: &str) {
    seed_identity(db, workspace_id);
    let mut store = EngineStore::open(db, 9_106).expect("open store");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO sync_relay_push_state \
                 (workspace_id, origin_id, pushed_seq) VALUES (?1, 'origin-local', 0)",
                rusqlite::params![workspace_id],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("enable sync");
}

pub fn blob_bytes(db: &Path, sha: &str) -> Vec<u8> {
    let store = EngineStore::open(db, 9_104).expect("open store");
    read_blob_bytes(&store, sha)
}

pub fn read_blob_bytes(store: &EngineStore, sha: &str) -> Vec<u8> {
    store
        .get_binary_blob(sha)
        .expect("read blob")
        .expect("the journaled blob exists locally")
}

pub fn applied_update_rows(store: &EngineStore) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM ydoc_updates", [], |row| {
                row.get::<_, i64>(0)
            })
        })
        .expect("count applied updates")
}

/// Apply the base before simulating a live lease that defers the next edit.
pub async fn seed_parked_update(
    scratch: &ScratchDir,
    workspace: &str,
    path: &str,
    request: &str,
    disk_preimage: bool,
) -> DocKey {
    let source = "before";
    let db = engine_db_path(scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 1).expect("open actor").actor;
    let written = handle
        .capture_ingest(
            CaptureIngest {
                workspace_id: workspace.to_owned(),
                version_id: "main".to_owned(),
                path: path.to_owned(),
                text: source.to_owned(),
                metadata_origin: "capture".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 10,
                request_id: Some(request.to_owned()),
                claim_foreign_head: true,
            },
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("capture");
    let object_id = written.snapshot.object_id;
    supervisor.close(&db).expect("close actor");
    if disk_preimage {
        let file = scratch.path().join(path);
        std::fs::create_dir_all(file.parent().unwrap()).expect("notes dir");
        std::fs::write(file, source).expect("disk preimage");
    }
    let key = DocKey::new(workspace, "main", &object_id).expect("key");
    let mut store = EngineStore::open(&db, 100).expect("open store");
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.plaintext_insert(0, source);
    let base_bytes = doc.encode_full_state();
    let base_sha = store.put_binary_blob(&base_bytes).expect("base blob");
    let envelope = |seq, sha: &str, recorded_at_ms| ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: workspace.to_owned(),
        origin_id: "peer".to_owned(),
        origin_seq: seq,
        relay_seq: Some(seq),
        op_kind: "ydoc.update".to_owned(),
        payload: serde_json::json!({
            "versionId": "main",
            "objectId": object_id,
            "path": path,
            "contentKind": "plaintext",
            "updateBlobSha256": sha,
            "lineageClaimId": base_sha,
            "isBaseState": seq == 0
        }),
        recorded_at_ms,
    };
    apply_ydoc_envelope(
        &mut store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &envelope(0, &base_sha, 110),
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("apply verified base");

    let update_bytes = doc.plaintext_insert(6, " parked");
    let blob_sha = store.put_binary_blob(&update_bytes).expect("blob");
    apply_ydoc_envelope(
        &mut store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &envelope(1, &blob_sha, 120),
        &NoFaults,
        &AlwaysLive,
    )
    .expect("park");
    key
}
