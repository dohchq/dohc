//! ydoc.open's deferred drain must be gated on the key the caller's lease
//! covers: when the path's owner changes between the RPC's probe and the
//! post-lease read, the derived key belongs to a different object and the
//! drain would mutate that doc behind any live editor of it.

use crate::support::ydoc_log::{applied_update_rows, seed_parked_update};
use dohc_engine_collab::DocKey;
use dohc_engine_runtime::{CancellationToken, WorkspaceSupervisor};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

fn ydoc_update_rows(db: &std::path::Path) -> i64 {
    let store = EngineStore::open(db, 9_000).expect("open store");
    applied_update_rows(&store)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn open_only_drains_deferred_updates_for_the_expected_key() {
    const WS: &str = "ws-drain-gate";
    const PATH: &str = "notes/live.md";
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");

    let key = seed_parked_update(&scratch, WS, PATH, "drain-gate-seed", false).await;
    assert_eq!(ydoc_update_rows(&db), 0, "the envelope starts parked");

    // An open whose lease covers a different key must not drain. Mutation
    // check: drop the `expected_key_matches` gate in ydoc_open_state_on_store
    // — this open then drains the parked row and the assertion below fails.
    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 2).expect("reopen actor").actor;
    let wrong_key = DocKey::new(WS, "main", "object-someone-else").expect("wrong key");
    handle
        .ydoc_open_state(
            WS.to_owned(),
            200,
            true,
            Some(wrong_key),
            "main".to_owned(),
            PATH.to_owned(),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("mismatched open still reads state");
    supervisor.close(&db).expect("close actor");
    assert_eq!(
        ydoc_update_rows(&db),
        0,
        "a mismatched expected key must not drain another key's deferred rows"
    );

    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 3).expect("reopen actor").actor;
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
        .expect("matching open");
    supervisor.close(&db).expect("close actor");
    assert_eq!(
        ydoc_update_rows(&db),
        1,
        "the matching key's open must drain the parked update"
    );
}
