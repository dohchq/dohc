use std::sync::Arc;

use crate::support::capture::ingest;
use crate::support::plaintext;
use dohc_engine_runtime::{CancellationToken, NoFaults, SearchResult, WorkspaceSupervisor};
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const VERSION: &str = "main";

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
            ingest(WS, VERSION, PATH, OLD, 10, true),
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

    let open = plaintext::open(&actor, WS, PATH, 30).await;
    let update = dohc_engine_collab::Ydoc::wire().plaintext_insert(0, NEW);
    plaintext::record(&actor, PATH, &open.key, update, 40, true).await;
    plaintext::settle(
        &actor,
        scratch.path(),
        &open,
        PATH,
        "fts-settle-session",
        50,
    )
    .await;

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
