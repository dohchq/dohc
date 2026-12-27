use dohc_engine_collab::{ContentKind, LeaseRegistry};
use dohc_engine_domain::{CaptureIngest, VersionedTextStore};
use dohc_engine_runtime::{ActorHandle, CancellationToken, YdocOpenState};
use dohc_engine_storage::{EngineStore, NoFaults, StorageError};
use dohc_engine_sync::MomentMaterializationChange;
use std::{path::Path, sync::Arc};

pub const WS: &str = "capture-recovery";
pub const FILE: &str = "note.txt";

pub fn input(text: &str, now_ms: i64) -> CaptureIngest {
    ingest(WS, "main", FILE, text, now_ms, true)
}

pub fn ingest(
    workspace: &str,
    version: &str,
    path: &str,
    text: &str,
    now_ms: i64,
    claim_foreign_head: bool,
) -> CaptureIngest {
    CaptureIngest {
        workspace_id: workspace.into(),
        version_id: version.into(),
        path: path.into(),
        text: text.into(),
        metadata_origin: "capture".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
        claim_foreign_head,
    }
}

pub fn change(version: &str, path: &str, operation: &'static str) -> MomentMaterializationChange {
    MomentMaterializationChange {
        version_id: version.into(),
        path: path.into(),
        operation,
        content_kind: "text",
    }
}

pub async fn capture(actor: &ActorHandle, text: &str) {
    actor
        .capture_ingest(
            input(text, 10),
            LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("capture");
}

pub async fn open(actor: &ActorHandle) -> YdocOpenState {
    actor
        .ydoc_open_state(
            WS.into(),
            1,
            true,
            None,
            "main".into(),
            FILE.into(),
            Some(ContentKind::Plaintext),
            CancellationToken::new(),
        )
        .await
        .expect("open")
}

pub fn inspect<T>(db: &Path, f: impl FnOnce(&mut EngineStore) -> T) -> T {
    f(&mut EngineStore::open(db, 30).expect("inspect"))
}

pub fn initialize_replicating_workspace(db: &Path, workspace_id: &str) {
    let mut store = EngineStore::open(db, 1).expect("open store");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(workspace_id, "main", 1, &NoFaults)
        .expect("ensure main version");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO sync_identity \
                 (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms) \
                 VALUES (?1, 'origin-local', 'epoch-local', 'stream-local', 1)",
                [workspace_id],
            )
            .map_err(StorageError::persist_public)?;
            tx.execute(
                "INSERT INTO sync_relay_push_state (workspace_id, origin_id, pushed_seq) \
                 VALUES (?1, 'origin-local', 0)",
                [workspace_id],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("seed sync state");
}

pub fn seed_switch_file(
    store: &mut EngineStore,
    workspace: &str,
    version: &str,
    path: &str,
    text: &str,
    now: i64,
) -> String {
    VersionedTextStore::new(store)
        .capture_ingest(
            &ingest(workspace, version, path, text, now, false),
            &NoFaults,
        )
        .unwrap()
        .snapshot
        .object_id
}
