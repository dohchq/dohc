//! An open reports whether a resumed lineage holds updates its workspace file
//! may not. The desktop settles only then, so a crash-kept edit reaches the
//! file and a clean reopen writes nothing.

use crate::support::plaintext::{open, record, settle};
use dohc_engine_runtime::WorkspaceSupervisor;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-open-unsettled";
const PATH: &str = "notes/unsettled.md";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_open_reports_a_lineage_ahead_of_its_file_until_a_settle_covers_it() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 1).expect("open actor").actor;
    let disk = || std::fs::read_to_string(scratch.path().join(PATH)).unwrap_or_default();

    let fresh = open(&handle, WS, PATH, 10).await;
    assert!(!fresh.lineage_existing);
    assert!(
        !fresh.unsettled,
        "nothing to settle before the first update"
    );
    let key = fresh.key.clone();

    let doc = dohc_engine_collab::Ydoc::wire();
    record(
        &handle,
        PATH,
        &key,
        doc.plaintext_insert(0, "typed"),
        20,
        true,
    )
    .await;
    let crashed = open(&handle, WS, PATH, 30).await;
    assert!(crashed.lineage_existing);
    assert!(
        crashed.unsettled,
        "the file does not have the journaled edit"
    );

    settle(&handle, scratch.path(), &crashed, PATH, "session-40", 40).await;
    assert_eq!(disk(), "typed");
    let settled = open(&handle, WS, PATH, 50).await;
    assert!(settled.lineage_existing);
    assert!(!settled.unsettled, "a clean reopen has nothing to settle");

    // A deletion leaves the state vector where it was. It still counts.
    record(&handle, PATH, &key, doc.plaintext_delete(0, 2), 60, false).await;
    let deleted = open(&handle, WS, PATH, 70).await;
    assert!(deleted.unsettled, "a deletion the file lacks is unsettled");

    record(
        &handle,
        PATH,
        &key,
        doc.plaintext_insert(0, "ty"),
        80,
        false,
    )
    .await;
    let restored = open(&handle, WS, PATH, 90).await;
    assert!(restored.unsettled);
    settle(&handle, scratch.path(), &restored, PATH, "session-100", 100).await;
    assert_eq!(disk(), "typed");
    assert!(!open(&handle, WS, PATH, 110).await.unsettled);

    supervisor.close(&db).expect("close actor");
}
