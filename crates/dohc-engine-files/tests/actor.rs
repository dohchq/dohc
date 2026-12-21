//! FilesActor traces: scan/reconcile
//! round-trip through the async command loop while the blocking scan/hash work
//! stays on the dedicated worker thread; the injected watcher-overflow signal
//! driving a dirty-generation reconcile; a deadline that trips cleanly; and
//! deterministic close/Drop tearing down the hash pool.

use crate::common;

use common::Scratch;
use dohc_engine_files::{
    CancellationToken, CaptureError, CaptureSink, FilesActor, IngestOutcome, IngestReason,
    ReconcileRun, RetireOutcome, ScanBounds, apply_reconcile_plan,
};
use dohc_engine_storage::NoFaults;

struct AcceptAll;

impl CaptureSink for AcceptAll {
    fn ingest(
        &mut self,
        _path: &str,
        size: u64,
        sha256: &str,
        _media_type: &str,
        _reason: IngestReason,
    ) -> Result<IngestOutcome, CaptureError> {
        Ok(IngestOutcome::Captured {
            size,
            sha256: sha256.to_owned(),
        })
    }

    fn retire(&mut self, _path: &str) -> Result<RetireOutcome, CaptureError> {
        Ok(RetireOutcome::Retired)
    }
}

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
    let plan = match run {
        ReconcileRun::Completed(plan) => *plan,
        other => panic!("expected plan, got {other:?}"),
    };
    let result = apply_reconcile_plan(&plan, &mut AcceptAll, &NoFaults);

    handle.notify_overflow();
    handle
        .acknowledge_capture(plan, result)
        .await
        .expect("ack older plan");
    assert!(handle.stats().await.expect("stats").dirty);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn ack_rejects_an_applied_ingest_without_captured_identity() {
    use dohc_engine_files::FilesError;

    let ws = Scratch::new();
    ws.write("a.md", b"alpha");
    let mut actor = FilesActor::spawn_async(ws.path().to_path_buf(), ScanBounds::default())
        .await
        .expect("spawn");
    let handle = actor.handle();
    let run = handle
        .reconcile(CancellationToken::new())
        .await
        .expect("reconcile");
    let ReconcileRun::Completed(plan) = run else {
        panic!("expected completed plan");
    };
    let mut result = apply_reconcile_plan(&plan, &mut AcceptAll, &NoFaults);
    // A hand-built (or corrupted) receipt claiming an applied ingest without
    // its captured identity must fail closed: recording the scan-time hash
    // would recreate the rapid-write lost-capture bug.
    result.captured.clear();
    let err = handle
        .acknowledge_capture(*plan, result)
        .await
        .expect_err("malformed receipt must be refused");
    assert!(matches!(err, FilesError::InvalidCaptureReceipt { .. }));

    actor.close().expect("close");
}
