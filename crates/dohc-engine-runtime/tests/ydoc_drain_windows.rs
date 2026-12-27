//! An existing sync conflict blocks the open before it drains queued updates.
//! Once resolved, the next open applies the parked update exactly once.

use crate::support::ydoc_log::{applied_update_rows, seed_parked_update};
use dohc_engine_runtime::{CancellationToken, NoFaults, WorkspaceSupervisor};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-drain-windows";
const PATH: &str = "notes/live.md";

fn deferred_rows(db: &std::path::Path) -> i64 {
    let store = EngineStore::open_read_only(db).expect("open probe store");
    store
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM ydoc_deferred_updates", [], |row| {
                row.get::<_, i64>(0)
            })
        })
        .expect("count deferred rows")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_open_refused_by_a_sync_conflict_keeps_the_parked_queue_for_the_retry() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let key = seed_parked_update(&scratch, WS, PATH, "drain-windows-seed", true).await;
    assert_eq!(deferred_rows(&db), 1, "the envelope starts parked");

    // An open sync conflict on the object, in the shape
    // `open_sync_conflict_for_object` matches. Seeded directly; only the
    // freeze-vs-drain ordering is under test, not the conflict lifecycle.
    let mut store = EngineStore::open(&db, 200).expect("open conflict seed store");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO conflicts (workspace_id, conflict_id, path, target_version_id, \
                 source_version_id, created_at_ms, updated_at_ms, status, chosen_from, \
                 metadata_origin, base_exists, base_path, current_exists, current_path, \
                 incoming_exists, incoming_path, incoming_object_id) \
                 VALUES (?1, 'sync-conflict-parked', ?2, 'main', 'main', 500, 500, \
                 'open', 'none', 'sync', 1, ?2, 1, ?2, 1, ?2, ?3)",
                rusqlite::params![WS, PATH, key.object_id],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("seed open sync conflict");
    drop(store);

    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 2).expect("reopen actor").actor;
    let refused = handle
        .ydoc_open_state(
            WS.to_owned(),
            200,
            true,
            Some(key.clone()),
            "main".to_owned(),
            PATH.to_owned(),
            None,
            CancellationToken::new(),
        )
        .await
        .expect_err("an open sync conflict must freeze the post-lease open");
    assert!(
        format!("{refused:?}").contains("ydoc-conflict-open"),
        "the freeze carries the settle's reason: {refused:?}"
    );
    assert_eq!(
        deferred_rows(&db),
        1,
        "the refused open must not consume the parked queue row"
    );

    let mut store = EngineStore::open(&db, 201).expect("open conflict resolve store");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE conflicts SET status='resolved' \
                 WHERE workspace_id=?1 AND conflict_id='sync-conflict-parked'",
                [WS],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("resolve conflict");
    drop(store);
    handle
        .ydoc_open_state(
            WS.to_owned(),
            300,
            true,
            Some(key),
            "main".to_owned(),
            PATH.to_owned(),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("reopen after resolution");
    supervisor.close(&db).expect("close actor");
    assert_eq!(deferred_rows(&db), 0, "the reopen drains the parked update");
    assert_eq!(
        applied_update_rows(&EngineStore::open_read_only(&db).expect("open probe store")),
        1,
        "the drained update lands exactly once"
    );
}
