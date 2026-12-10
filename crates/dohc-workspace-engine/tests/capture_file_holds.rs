use crate::common;

use common::*;
use dohc_engine_collab::{
    ContentKind, DocKey, LocalAppend, MarkerCreation, Regime, WriterDocCache, Ydoc,
};
use dohc_engine_domain::{CaptureIngest, VersionedTextStore};
use dohc_engine_protocol::{
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_storage::{EngineStore, NoFaults};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::{EngineService, root_binding::write_root_binding};
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use std::sync::Arc;

const WS: &str = "ws-file-holds";
const HELD: &str = "held.md";
const SEED: &str = "Before.\n";

fn outside() -> String {
    format!("{} too deep\n", "> ".repeat(121))
}

struct Fixture {
    scratch: ScratchDir,
    transport: InProcessTransport<EngineService>,
    handle: WorkspaceHandle,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_target(None).await
    }
    async fn with_target(target_path: Option<&str>) -> Self {
        Self::with_held(HELD, target_path).await
    }
    /// `main` holds `held`, and `later` has a head at `target_path` if given.
    async fn with_held(held: &str, target_path: Option<&str>) -> Self {
        let scratch = ScratchDir::new().unwrap();
        write_root_binding(scratch.path(), TOKEN).unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let mut store = EngineStore::open(&db, 1).unwrap();
        store.bind_root_token(TOKEN, &NoFaults).unwrap();
        VersionedTextStore::new(&mut store)
            .ensure_main_version(WS, "main", 1, &NoFaults)
            .unwrap();
        let head = VersionedTextStore::new(&mut store)
            .capture_ingest(
                &CaptureIngest {
                    workspace_id: WS.into(),
                    version_id: "main".into(),
                    path: held.into(),
                    text: SEED.into(),
                    metadata_origin: "capture".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2,
                    request_id: None,
                    claim_foreign_head: false,
                },
                &NoFaults,
            )
            .unwrap()
            .snapshot;
        let key = DocKey::new(WS, "main", &head.object_id).unwrap();
        let doc = Ydoc::wire();
        doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, SEED)
            .unwrap();
        dohc_engine_collab::record_local_update(
            &mut store,
            &mut WriterDocCache::new(),
            &key,
            &doc.encode_full_state(),
            LocalAppend {
                marker: Some(MarkerCreation {
                    path: Some(held),
                    content_kind: ContentKind::Richdoc,
                    regime: Regime::LocalOnly,
                }),
                is_seed: true,
                seed_source_sha256: Some(&head.blob_sha256),
                ..Default::default()
            },
            &NoFaults,
            3,
            |_tx, _outcome, _sha| Ok(()),
        )
        .unwrap();
        store.write_with(&NoFaults, |tx| tx.execute(
            "INSERT INTO versions(workspace_id,version_id,kind,name,created_at_ms) VALUES (?1,'later','named','Later',4)",
            [WS]).map_err(dohc_engine_storage::StorageError::persist_public)).unwrap();
        if let Some(path) = target_path {
            VersionedTextStore::new(&mut store)
                .capture_ingest(
                    &CaptureIngest {
                        workspace_id: WS.into(),
                        version_id: "later".into(),
                        path: path.into(),
                        text: "Target version.\n".into(),
                        metadata_origin: "capture".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 5,
                        request_id: None,
                        claim_foreign_head: false,
                    },
                    &NoFaults,
                )
                .unwrap();
        }
        drop(store);
        write_file(scratch.path(), held, outside().as_bytes());
        write_file(scratch.path(), "sibling.txt", b"Sibling.\n");
        let transport = InProcessTransport::new(Arc::new(EngineService::new()));
        let opened = call_with_busy_retry(
            &transport,
            RequestContext::unbounded(),
            request(
                1,
                "workspace.open",
                None,
                json!({"rootDir": scratch.path().to_string_lossy(), "workspaceId": WS}),
            ),
        )
        .await
        .unwrap();
        let handle = serde_json::from_value(opened.result["workspace"].clone()).unwrap();
        let fixture = Self {
            scratch,
            transport,
            handle,
        };
        fixture.scan().await;
        fixture
    }
    async fn reopen(&mut self) {
        self.close().await;
        self.transport = InProcessTransport::new(Arc::new(EngineService::new()));
        let opened = call_with_busy_retry(
            &self.transport,
            RequestContext::unbounded(),
            request(
                1,
                "workspace.open",
                None,
                json!({"rootDir":self.scratch.path().to_string_lossy(),"workspaceId":WS}),
            ),
        )
        .await
        .unwrap();
        self.handle = serde_json::from_value(opened.result["workspace"].clone()).unwrap();
        self.scan().await;
    }
    async fn scan(&self) -> Value {
        // A full reconcile is a deterministic barrier. Startup may still be
        // importing, so await its decision, without making a sleep a proof.
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(20);
        loop {
            let result = self.call("capture.reconcile", json!({})).await;
            let status = self.status().await;
            if status["phase"] != "starting"
                && status["phase"] != "importing"
                && (result["settled"] == true || status["degraded"] == true)
            {
                return result;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "startup did not decide: {status}"
            );
        }
    }
    async fn call(&self, method: &str, params: Value) -> Value {
        call(&self.transport, &self.handle, 10, method, params).await
    }
    async fn status(&self) -> Value {
        self.call("watcher.status", json!({})).await
    }
    async fn close(&self) {
        self.call("workspace.close", json!({})).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn capture_hold_survives_restart_without_another_attempt() {
    let mut f = Fixture::new().await;
    let before = f.status().await;
    f.close().await;
    let opened = call_with_busy_retry(
        &f.transport,
        RequestContext::unbounded(),
        request(
            20,
            "workspace.open",
            None,
            json!({"rootDir": f.scratch.path().to_string_lossy(), "workspaceId": WS}),
        ),
    )
    .await
    .unwrap();
    f.handle = serde_json::from_value(opened.result["workspace"].clone()).unwrap();
    f.scan().await;
    let after = f.status().await;
    assert_eq!(after["heldFiles"][0]["path"], HELD, "{after}");
    assert_eq!(
        after["heldFiles"][0]["attemptCount"],
        before["heldFiles"][0]["attemptCount"]
    );
    assert_eq!(
        std::fs::read_to_string(f.scratch.path().join(HELD)).unwrap(),
        outside()
    );
    f.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn capture_hold_refuses_live_open() {
    let f = Fixture::new().await;
    let error = call_error(
        &f.transport,
        &f.handle,
        30,
        "ydoc.open",
        json!({"versionId":"main","path":HELD,"contentKind":"richdoc"}),
    )
    .await;
    assert!(
        error.message.contains("capture-file-held") && error.message.contains(HELD),
        "{error:?}"
    );
    assert_eq!(
        std::fs::read_to_string(f.scratch.path().join(HELD)).unwrap(),
        outside()
    );
    f.close().await;
}

async fn switch_hold_release(action: &str) {
    let mut f = Fixture::new().await;
    f.call(
        "versions.setActive",
        json!({"workspaceId":WS,"versionId":"later"}),
    )
    .await;
    let repaired = "Repaired in the source version.\n";
    match action {
        "delete" => std::fs::remove_file(f.scratch.path().join(HELD)).unwrap(),
        "rename" => std::fs::rename(
            f.scratch.path().join(HELD),
            f.scratch.path().join("renamed.md"),
        )
        .unwrap(),
        _ => {
            std::fs::write(f.scratch.path().join(HELD), repaired).unwrap();
            if action == "retry" {
                f.call("capture.retryHeld", json!({"path":HELD})).await;
            }
        }
    }
    f.scan().await;
    assert_eq!(f.status().await["heldFiles"], json!([]));
    let conn = rusqlite::Connection::open(engine_db_path(&f.scratch).unwrap()).unwrap();
    let texts: Vec<(String, String)> = conn.prepare("SELECT s.version_id,b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.workspace_id=?1 AND s.path=?2 ORDER BY s.version_id").unwrap()
        .query_map([WS,HELD], |r| Ok((r.get(0)?,r.get(1)?))).unwrap().collect::<Result<_,_>>().unwrap();
    if action == "delete" || action == "rename" {
        assert!(texts.is_empty(), "{texts:?}");
    } else {
        assert_eq!(texts, vec![("main".to_owned(), repaired.to_owned())]);
    }
    let pending: i64 = conn.query_row("SELECT COUNT(*) FROM materialization_jobs WHERE workspace_id=?1 AND target_path=?2 AND status='pending'", [WS,HELD], |r| r.get(0)).unwrap();
    assert_eq!(pending, 0, "release must drain the parked delete");
    assert!(
        !f.scratch.path().join(HELD).exists(),
        "the selected version has no held path"
    );
    f.reopen().await;
    let target_count: i64 = conn.query_row("SELECT COUNT(*) FROM snapshots WHERE workspace_id=?1 AND version_id='later' AND path=?2", [WS,HELD], |r| r.get(0)).unwrap();
    assert_eq!(
        target_count, 0,
        "reseed must not adopt the source version's repaired bytes"
    );
    assert!(!f.scratch.path().join(HELD).exists());
    f.call(
        "versions.setActive",
        json!({"workspaceId":WS,"versionId":"main"}),
    )
    .await;
    if action == "change" || action == "retry" {
        assert_eq!(
            std::fs::read_to_string(f.scratch.path().join(HELD)).unwrap(),
            repaired
        );
    }
    f.reopen().await;
    let source_text: Option<String> = conn.query_row("SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.workspace_id=?1 AND s.version_id='main' AND s.path=?2", [WS,HELD], |r| r.get(0)).optional().unwrap();
    assert_eq!(
        source_text.as_deref(),
        if action == "change" || action == "retry" {
            Some(repaired)
        } else {
            None
        }
    );
    assert_eq!(
        std::fs::read_to_string(f.scratch.path().join(HELD)).ok(),
        source_text
    );
    f.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn switch_hold_change_recovers_the_source_version() {
    switch_hold_release("change").await;
}

async fn review2_ancestor_release(repair: bool) {
    let child = "held.md/trip.md";
    let mut f = Fixture::with_target(Some(child)).await;
    f.call(
        "versions.setActive",
        json!({"workspaceId":WS,"versionId":"later"}),
    )
    .await;
    let conn = rusqlite::Connection::open(engine_db_path(&f.scratch).unwrap()).unwrap();
    let pending: i64 = conn.query_row("SELECT COUNT(*) FROM materialization_jobs WHERE workspace_id=?1 AND target_path=?2 AND status='pending'", [WS,child], |row| row.get(0)).unwrap();
    assert_eq!(pending, 1, "the descendant must wait as a durable job");
    if repair {
        std::fs::write(f.scratch.path().join(HELD), "Source repair.\n").unwrap();
    } else {
        std::fs::remove_file(f.scratch.path().join(HELD)).unwrap();
    }
    f.scan().await;
    assert_eq!(f.status().await["heldFiles"], json!([]));
    assert_eq!(
        std::fs::read_to_string(f.scratch.path().join(child)).unwrap(),
        "Target version.\n"
    );
    f.reopen().await;
    let selected: String = conn.query_row("SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.workspace_id=?1 AND s.version_id='later' AND s.path=?2", [WS,child], |row| row.get(0)).unwrap();
    assert_eq!(selected, "Target version.\n");
    assert_eq!(
        std::fs::read_to_string(f.scratch.path().join(child)).unwrap(),
        selected
    );
    f.close().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn review2_retirement_places_held_descendant_before_restart() {
    review2_ancestor_release(false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn history_operation_fence_scopes_capture_holds_and_preserves_ownership() {
    for affected in [true, false] {
        let f = Fixture::new().await;
        let from = if affected {
            write_file(f.scratch.path(), HELD, SEED.as_bytes());
            f.scan().await;
            HELD
        } else {
            "sibling.txt"
        };
        let op = "dohc-operation:held-fence";
        let hold = f.call("capture.hold", json!({"operationId":op})).await["holdId"].clone();
        std::fs::rename(
            f.scratch.path().join(from),
            f.scratch.path().join("moved.md"),
        )
        .unwrap();
        call_keyed(&f.transport, &f.handle, 20, "versionedText.rename", "rename-held", json!({
            "versionId":"main", "origin":"api", "fromPath":from, "toPath":"moved.md", "captureHoldId":hold
        })).await;
        f.call("capture.release", json!({"holdId":hold})).await;
        let db = rusqlite::Connection::open(engine_db_path(&f.scratch).unwrap()).unwrap();
        let count = || {
            db.query_row(
                "SELECT COUNT(*) FROM moments WHERE workspace_id=?1",
                [WS],
                |r| r.get::<_, i64>(0),
            )
            .unwrap()
        };
        let held_before = f.status().await["heldFiles"].clone();
        if affected {
            write_file(f.scratch.path(), "moved.md", outside().as_bytes());
            let before = count();
            let error = f
                .transport
                .call(
                    RequestContext::unbounded(),
                    keyed_request(
                        21,
                        "history.undo",
                        Some(f.handle.clone()),
                        "undo-held",
                        json!({"operationId":op}),
                    ),
                )
                .await
                .unwrap_err();
            assert!(
                error.message.contains("capture hold") && error.message.contains("moved.md"),
                "{error:?}"
            );
            assert_eq!(count(), before, "refused inverse appends no compensators");
            let held = f.status().await["heldFiles"].clone();
            let object: String = db
                .query_row(
                    "SELECT object_id FROM snapshots WHERE workspace_id=?1 AND path='moved.md'",
                    [WS],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(held[0]["objectId"], object);
            assert_eq!(held[0]["sourceVersionId"], "main");
            assert_eq!(
                held[0]["observedSha256"],
                dohc_engine_storage::hex_sha256(outside().as_bytes())
            );
            f.transport
                .call(
                    RequestContext::unbounded(),
                    keyed_request(
                        22,
                        "history.undo",
                        Some(f.handle.clone()),
                        "undo-held",
                        json!({"operationId":op}),
                    ),
                )
                .await
                .unwrap_err();
            assert_eq!(f.status().await["heldFiles"], held);
            assert_eq!(count(), before);
            assert_eq!(
                std::fs::read_to_string(f.scratch.path().join("moved.md")).unwrap(),
                outside()
            );
            assert!(!f.scratch.path().join(HELD).exists());
        } else {
            let result = call_keyed(
                &f.transport,
                &f.handle,
                21,
                "history.undo",
                "undo-unrelated",
                json!({"operationId":op}),
            )
            .await;
            assert_eq!(result["materialized"], false);
            wait_for_undo_placement(&f.transport, &f.handle, op, "undo-unrelated").await;
            assert_eq!(f.status().await["heldFiles"], held_before);
            assert_eq!(
                std::fs::read_to_string(f.scratch.path().join("sibling.txt")).unwrap(),
                "Sibling.\n"
            );
            assert_eq!(
                std::fs::read_to_string(f.scratch.path().join(HELD)).unwrap(),
                outside()
            );
        }
        f.close().await;
    }
}
