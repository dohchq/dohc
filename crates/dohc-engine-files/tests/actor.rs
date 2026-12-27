//! An overflow while a capture plan is in flight keeps the actor dirty.

use crate::common::{AcceptAll, Scratch, completed_plan};
use dohc_engine_files::{CancellationToken, FilesActor, ScanBounds, apply_reconcile_plan};
use dohc_engine_storage::NoFaults;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn overflow_between_prepare_and_ack_is_not_cleared_by_the_older_receipt() {
    let ws = Scratch::new();
    ws.write("a.md", b"one");
    let actor = FilesActor::spawn_async(ws.path().to_path_buf(), ScanBounds::default())
        .await
        .expect("spawn");
    let handle = actor.handle();
    let run = handle
        .reconcile(CancellationToken::new())
        .await
        .expect("prepare");
    let plan = completed_plan(run);
    let result = apply_reconcile_plan(&plan, &mut AcceptAll, &NoFaults);

    handle.notify_overflow();
    handle
        .acknowledge_capture(plan, result)
        .await
        .expect("ack older plan");
    assert!(handle.stats().await.expect("stats").dirty);
}
