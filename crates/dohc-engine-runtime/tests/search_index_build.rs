//! A home's first search builds its index while saves and other searches go on.

use std::sync::Arc;

use dohc_engine_domain::CaptureIngest;
use dohc_engine_runtime::search::SearchOptions;
use dohc_engine_runtime::{
    ActorHandle, CancellationToken, NoFaults, RuntimeError, WorkspaceSupervisor,
};
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-first-search";
const VERSION: &str = "main";
const FILES: usize = 300;

/// Saves the way the app does, which also writes the file's index row.
async fn save(actor: &ActorHandle, root: &std::path::Path, path: &str, text: String, now_ms: i64) {
    actor
        .capture_ingest_indexed(
            CaptureIngest {
                workspace_id: WS.to_owned(),
                version_id: VERSION.to_owned(),
                path: path.to_owned(),
                text,
                metadata_origin: "capture".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms,
                request_id: None,
                claim_foreign_head: true,
            },
            root.to_path_buf(),
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("save");
}

async fn search(actor: &ActorHandle, root: &std::path::Path, query: &str) -> Vec<String> {
    search_until(actor, root, query, CancellationToken::new())
        .await
        .expect("search")
}

async fn search_until(
    actor: &ActorHandle,
    root: &std::path::Path,
    query: &str,
    token: CancellationToken,
) -> Result<Vec<String>, RuntimeError> {
    let page = actor
        .search_page(
            root.to_path_buf(),
            WS.to_owned(),
            VERSION.to_owned(),
            query.to_owned(),
            Some(100),
            1_000,
            None,
            None,
            SearchOptions::default(),
            token,
        )
        .await?;
    Ok(page
        .results
        .into_iter()
        .map(|keyed| keyed.result.path)
        .collect())
}

/// A closed home of [`FILES`] pages, one in ten with a needle, whose index must
/// be built again row by row.
async fn home_without_index(scratch: &ScratchDir) -> std::path::PathBuf {
    let db = engine_db_path(scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("open").actor;
    for index in 0..FILES {
        let needle = if index % 10 == 0 { "firstneedle" } else { "" };
        let text = format!(
            "{needle}\n{}",
            format!("page {index} of plain words\n").repeat(200)
        );
        save(
            &actor,
            scratch.path(),
            &format!("page-{index:03}.md"),
            text,
            10,
        )
        .await;
    }
    drop(actor);
    supervisor.close(&db).expect("close");
    rusqlite::Connection::open(&db)
        .expect("open store")
        .execute_batch(
            "DELETE FROM engine_search_files_fts; DELETE FROM engine_search_index_state;",
        )
        .expect("clear index");
    db
}

#[tokio::test]
async fn saves_run_during_a_first_search_and_every_search_is_complete() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = home_without_index(&scratch).await;
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 100).expect("reopen").actor;
    let searches = async {
        tokio::join!(
            search(&actor, scratch.path(), "firstneedle"),
            search(&actor, scratch.path(), "firstneedle"),
        )
    };
    let mut searches = Box::pin(searches);
    let mut saves = 0;
    let (first, second) = loop {
        tokio::select! {
            biased;
            found = &mut searches => break found,
            () = save(&actor, scratch.path(), "live.md", format!("liveneedle {saves}"), 200 + saves) => saves += 1,
        }
    };
    drop(searches);

    assert!(saves >= 3, "only {saves} saves ran before the search ended");
    assert_eq!(first.len(), FILES / 10, "a search must not miss a file");
    assert_eq!(second.len(), FILES / 10, "a waiting search must not either");
    save(
        &actor,
        scratch.path(),
        "live.md",
        "liveneedle at last".to_owned(),
        900,
    )
    .await;
    assert_eq!(
        search(&actor, scratch.path(), "liveneedle at last").await,
        ["live.md"]
    );
    drop(actor);
    supervisor.close(&db).expect("close");
}

#[tokio::test]
async fn a_first_search_waits_while_the_wal_is_full_but_a_cancelled_one_does_not() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = home_without_index(&scratch).await;
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 100).expect("reopen").actor;
    // A reader keeps the WAL from being emptied while another writer fills it.
    let reader = rusqlite::Connection::open(&db).expect("open reader");
    reader
        .execute_batch("BEGIN; SELECT count(*) FROM snapshots;")
        .expect("hold the WAL");
    rusqlite::Connection::open(&db)
        .expect("open writer")
        .execute_batch(
            "PRAGMA wal_autocheckpoint = 0; \
             CREATE TABLE filler (data BLOB); INSERT INTO filler VALUES (zeroblob(30000000));",
        )
        .expect("fill the WAL");

    let (found, ()) = tokio::join!(search(&actor, scratch.path(), "firstneedle"), async {
        // The first search is building by now, so this one can only wait.
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let token = CancellationToken::new();
        let (cancelled, ()) = tokio::join!(
            search_until(&actor, scratch.path(), "firstneedle", token.clone()),
            async {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                token.cancel();
            }
        );
        assert!(matches!(cancelled, Err(RuntimeError::Cancelled)));
        reader.execute_batch("COMMIT").expect("release the WAL");
    });

    assert_eq!(found.len(), FILES / 10);
    drop(actor);
    supervisor.close(&db).expect("close");
}
