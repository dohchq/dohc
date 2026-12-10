use std::sync::Arc;

use dohc_engine_collab::{ContentKind, Regime};
use dohc_engine_domain::{CaptureIngest, CaptureRetire};
use dohc_engine_runtime::{CancellationToken, NoFaults, SearchResult, WorkspaceSupervisor};
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const VERSION: &str = "main";

fn capture_text(workspace_id: &str, path: &str, text: &str, now_ms: i64) -> CaptureIngest {
    CaptureIngest {
        workspace_id: workspace_id.to_owned(),
        version_id: VERSION.to_owned(),
        path: path.to_owned(),
        text: text.to_owned(),
        metadata_origin: "capture".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
        claim_foreign_head: true,
    }
}

async fn search(
    actor: &dohc_engine_runtime::ActorHandle,
    root: &std::path::Path,
    workspace_id: &str,
    query: &str,
    now_ms: i64,
) -> Vec<SearchResult> {
    actor
        .search_page(
            root.to_path_buf(),
            workspace_id.to_owned(),
            VERSION.to_owned(),
            query.to_owned(),
            Some(100),
            now_ms,
            None,
            None,
            dohc_engine_runtime::search::SearchOptions::default(),
            CancellationToken::new(),
        )
        .await
        .expect("search")
        .results
        .into_iter()
        .map(|keyed| keyed.result)
        .collect()
}

#[tokio::test]
async fn capture_text_ingest_and_retire_update_certified_search_index() {
    const WS: &str = "ws-capture-fts";
    const PATH: &str = "notes/captured.md";
    const NEEDLE: &str = "capturemutationneedle";
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("open actor").actor;

    actor
        .capture_ingest(
            capture_text(WS, "notes/baseline.md", "baseline", 10),
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("seed capture");
    actor
        .ensure_search_index(
            scratch.path().to_path_buf(),
            WS.to_owned(),
            VERSION.to_owned(),
            20,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("certify index before tested mutation");

    actor
        .capture_ingest_indexed(
            capture_text(WS, PATH, NEEDLE, 30),
            scratch.path().to_path_buf(),
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("capture indexed text");
    let ingested = search(&actor, scratch.path(), WS, NEEDLE, 40).await;
    assert_eq!(
        ingested
            .iter()
            .map(|result| result.path.as_str())
            .collect::<Vec<_>>(),
        [PATH],
        "capture ingest must become visible without relying on an index rebuild"
    );

    dohc_engine_testkit::capture::retire_captured_path(
        &actor,
        CaptureRetire {
            workspace_id: WS.to_owned(),
            version_id: VERSION.to_owned(),
            path: PATH.to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            now_ms: 50,
            request_id: None,
            only_if_text_head: false,
            only_if_capture_origin: true,
            allow_ydoc_origin: true,
        },
        scratch.path(),
        dohc_engine_collab::LeaseRegistry::new(),
        Arc::new(NoFaults),
    )
    .await
    .expect("retire captured text");
    let retired = search(&actor, scratch.path(), WS, NEEDLE, 60).await;
    assert!(
        retired.is_empty(),
        "capture retire must remove the stale search result, got {retired:?}"
    );

    supervisor.close(&db).expect("close actor");
}

#[tokio::test]
async fn ydoc_settle_replaces_old_search_content_with_projected_text() {
    const WS: &str = "ws-ydoc-settle-fts";
    const PATH: &str = "notes/live.md";
    const OLD: &str = "oldsettlemutationneedle";
    const NEW: &str = "newsettlemutationneedle";
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    std::fs::create_dir_all(scratch.path().join("notes")).expect("notes dir");
    std::fs::write(scratch.path().join(PATH), OLD).expect("seed disk preimage");

    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("open actor").actor;
    actor
        .capture_ingest(
            capture_text(WS, PATH, OLD, 10),
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("seed captured head");
    actor
        .ensure_search_index(
            scratch.path().to_path_buf(),
            WS.to_owned(),
            VERSION.to_owned(),
            20,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("certify old index");
    assert_eq!(search(&actor, scratch.path(), WS, OLD, 21).await.len(), 1);

    let open = actor
        .ydoc_open_state(
            WS.to_owned(),
            30,
            true,
            None,
            VERSION.to_owned(),
            PATH.to_owned(),
            Some(ContentKind::Plaintext),
            CancellationToken::new(),
        )
        .await
        .expect("open ydoc");
    let update = dohc_engine_collab::Ydoc::wire().plaintext_insert(0, NEW);
    actor
        .ydoc_record_update(
            open.key.clone(),
            PATH.to_owned(),
            ContentKind::Plaintext,
            Regime::LocalOnly,
            update,
            None,
            None,
            None,
            true,
            None,
            None,
            40,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
        )
        .await
        .expect("record ydoc edit");
    actor
        .ydoc_settle(
            scratch.path().to_path_buf(),
            open.key,
            PATH.to_owned(),
            ContentKind::Plaintext,
            open.lineage_claim_id,
            open.head_blob_sha256,
            "fts-settle-session".to_owned(),
            Arc::new(()),
            50,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
            None,
        )
        .await
        .expect("settle ydoc");

    let new_hits = search(&actor, scratch.path(), WS, NEW, 60).await;
    assert_eq!(
        new_hits
            .iter()
            .map(|result| result.path.as_str())
            .collect::<Vec<_>>(),
        [PATH],
        "settle must index the projected text in its mutation transaction"
    );
    let old_hits = search(&actor, scratch.path(), WS, OLD, 61).await;
    assert!(
        old_hits.is_empty(),
        "settle must remove the old indexed body, got {old_hits:?}"
    );

    supervisor.close(&db).expect("close actor");
}
