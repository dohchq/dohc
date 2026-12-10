use crate::common;

use common::Scratch;
use dohc_engine_files::{
    BatchIngestResult, CancellationToken, CaptureError, CaptureOp, CaptureSink, FilesError,
    IngestOutcome, IngestReason, ReconcileController, ReconcileRun, RetireOutcome, ScanBounds,
    Scanner, apply_reconcile_plan_cancellable, apply_then_ack,
};
use dohc_engine_storage::NoFaults;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default)]
struct IdempotentSink {
    content: BTreeMap<String, String>,
    moments: usize,
    calls: Vec<String>,
    fail: BTreeSet<String>,
    not_owned: BTreeSet<String>,
    deferred: BTreeSet<String>,
    /// Paths whose file is gone when the sink reads it for an ingest, and
    /// whose record a live session holds.
    gone_and_held: BTreeSet<String>,
    /// Report this sha for a path instead of the plan's (models a re-reading
    /// sink that captured newer bytes than the scan hashed).
    reread_sha: BTreeMap<String, String>,
}

impl CaptureSink for IdempotentSink {
    fn ingest(
        &mut self,
        path: &str,
        size: u64,
        sha256: &str,
        _media_type: &str,
        _reason: IngestReason,
    ) -> Result<IngestOutcome, CaptureError> {
        self.calls.push(path.to_owned());
        if self.fail.contains(path) {
            return Err(CaptureError { reason: "injected" });
        }
        if self.not_owned.contains(path) {
            self.content.remove(path);
            return Ok(IngestOutcome::NotOwned);
        }
        if self.deferred.contains(path) {
            return Ok(IngestOutcome::Deferred);
        }
        if self.gone_and_held.contains(path) {
            return Ok(IngestOutcome::RetireDeferred);
        }
        let actual = self
            .reread_sha
            .get(path)
            .cloned()
            .unwrap_or_else(|| sha256.to_owned());
        if self.content.get(path) != Some(&actual) {
            self.content.insert(path.to_owned(), actual.clone());
            self.moments += 1;
        }
        Ok(IngestOutcome::Captured {
            size,
            sha256: actual,
        })
    }

    fn retire(&mut self, path: &str) -> Result<RetireOutcome, CaptureError> {
        self.calls.push(path.to_owned());
        if self.fail.contains(path) {
            return Err(CaptureError { reason: "injected" });
        }
        if self.deferred.contains(path) {
            return Ok(RetireOutcome::Deferred);
        }
        self.content.remove(path);
        Ok(RetireOutcome::Retired)
    }
}

struct ReportingBatchSink {
    reported: Option<BatchIngestResult>,
    ordinary_calls: Vec<String>,
}

impl CaptureSink for ReportingBatchSink {
    fn ingest(
        &mut self,
        path: &str,
        size: u64,
        sha256: &str,
        _media_type: &str,
        _reason: IngestReason,
    ) -> Result<IngestOutcome, CaptureError> {
        self.ordinary_calls.push(path.to_owned());
        Ok(IngestOutcome::Captured {
            size,
            sha256: sha256.to_owned(),
        })
    }

    fn retire(&mut self, path: &str) -> Result<RetireOutcome, CaptureError> {
        self.ordinary_calls.push(path.to_owned());
        Ok(RetireOutcome::Retired)
    }

    fn ingest_batch(&mut self, _ops: &[CaptureOp]) -> Option<BatchIngestResult> {
        self.reported.take()
    }
}

fn completed(run: ReconcileRun) -> dohc_engine_files::ReconcilePlan {
    match run {
        ReconcileRun::Completed(plan) => plan,
        other => panic!("expected completed plan, got {other:?}"),
    }
}

#[test]
fn capture_ignores_reserved_case_variants() {
    for name in [
        ".DOHC",
        ".Dohc",
        ".dohc",
        ".do‍hc",
        ".GIT",
        "NODE_MODULES",
        "GIT~1",
        "NODE_M~1",
        "DOHC~1",
    ] {
        let ws = Scratch::new();
        ws.write(&format!("{name}/engine/private.md"), b"private");
        ws.write(&format!("nested/{name}/private.md"), b"private");
        ws.write("my-dohc/notes.md", b"ordinary");
        ws.write(".ＤＯＨＣ/notes.md", b"ordinary");
        let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
        let mut controller = ReconcileController::new();
        let plan = completed(
            controller
                .reconcile(&scanner, ws.path(), &CancellationToken::new())
                .expect("scan"),
        );
        let mut sink = IdempotentSink::default();
        apply_then_ack(&mut controller, &plan, &mut sink, &NoFaults).expect("capture");
        assert_eq!(
            sink.calls,
            [".ＤＯＨＣ/notes.md", "my-dohc/notes.md"],
            "{name}"
        );
    }
}

#[test]
fn deferred_ingest_stays_unrecorded_without_degrading_and_returns_on_a_rescan() {
    let ws = Scratch::new();
    ws.write("open.md", b"");
    ws.write("b.md", b"b");
    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let mut controller = ReconcileController::new();
    let plan = completed(
        controller
            .reconcile(&scanner, ws.path(), &CancellationToken::new())
            .expect("prepare"),
    );
    let mut sink = IdempotentSink {
        deferred: BTreeSet::from(["open.md".to_owned()]),
        ..IdempotentSink::default()
    };
    let result = apply_then_ack(&mut controller, &plan, &mut sink, &NoFaults).expect("ack");

    assert_eq!(result.deferred_paths, ["open.md"]);
    assert!(result.failed_applies.is_empty());
    assert!(!result.degraded, "a live session's path is not a failure");
    assert_eq!(controller.tracked_len(), 1, "only b.md was recorded");
    assert_eq!(controller.deferred_paths(), ["open.md"]);
    assert!(controller.quarantined_paths().is_empty());
    assert!(
        !controller.is_dirty(),
        "a deferred path must not keep the layer rescanning while the session lasts"
    );

    controller.mark_dirty();
    sink.deferred.clear();
    let retry = completed(
        controller
            .reconcile_if_dirty(&scanner, ws.path(), &CancellationToken::new())
            .expect("retry prepare"),
    );
    assert!(matches!(retry.ops.as_slice(), [CaptureOp::Ingest { path, .. }] if path == "open.md"));
    apply_then_ack(&mut controller, &retry, &mut sink, &NoFaults).expect("ack retry");
    assert_eq!(controller.tracked_len(), 2);
    assert!(controller.deferred_paths().is_empty());
}

#[test]
fn invalid_batch_prefix_reports_fail_closed_without_ordinary_apply() {
    let ws = Scratch::new();
    ws.write("a.md", b"a");
    ws.write("b.md", b"b");
    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let mut controller = ReconcileController::new();
    let plan = completed(
        controller
            .reconcile(&scanner, ws.path(), &CancellationToken::new())
            .expect("prepare"),
    );

    for reported in [
        BatchIngestResult::Uncertain { attempted: 0 },
        BatchIngestResult::Committed(vec![
            Ok(IngestOutcome::NotOwned),
            Ok(IngestOutcome::NotOwned),
            Ok(IngestOutcome::NotOwned),
        ]),
    ] {
        let mut sink = ReportingBatchSink {
            reported: Some(reported),
            ordinary_calls: Vec::new(),
        };
        let result = apply_reconcile_plan_cancellable(
            &plan,
            &mut sink,
            &NoFaults,
            &CancellationToken::new(),
            None,
        );
        assert_eq!(result.failed_applies, ["a.md", "b.md"]);
        assert!(result.applied_paths.is_empty());
        assert!(sink.ordinary_calls.is_empty());
    }
}

#[test]
fn stale_retire_plan_is_refused_before_any_op_reaches_the_sink() {
    let ws = Scratch::new();
    ws.write("p.md", b"live");
    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let mut controller = ReconcileController::new();
    let baseline = completed(
        controller
            .reconcile(&scanner, ws.path(), &CancellationToken::new())
            .expect("baseline prepare"),
    );
    let mut sink = IdempotentSink::default();
    apply_then_ack(&mut controller, &baseline, &mut sink, &NoFaults).expect("baseline ack");

    ws.remove("p.md");
    let stale_retire = completed(
        controller
            .reconcile(&scanner, ws.path(), &CancellationToken::new())
            .expect("retire prepare"),
    );
    assert!(matches!(
        stale_retire.ops.as_slice(),
        [CaptureOp::Retire { path }] if path == "p.md"
    ));

    sink.fail.insert("p.md".to_owned());
    apply_then_ack(&mut controller, &stale_retire, &mut sink, &NoFaults)
        .expect("failed retire is acknowledged without dropping manifest state");
    ws.write("p.md", b"live");
    sink.fail.clear();
    let intervening = completed(
        controller
            .reconcile_if_dirty(&scanner, ws.path(), &CancellationToken::new())
            .expect("intervening prepare"),
    );
    assert!(intervening.is_empty());
    apply_then_ack(&mut controller, &intervening, &mut sink, &NoFaults).expect("intervening ack");

    sink.calls.clear();
    let err = apply_then_ack(&mut controller, &stale_retire, &mut sink, &NoFaults)
        .expect_err("stale destructive plan must fail before apply");
    assert!(matches!(err, FilesError::StaleReconcilePlan));
    assert!(
        sink.calls.is_empty(),
        "stale retire must never reach the sink"
    );
    assert!(controller.tracks_path("p.md"));
    assert_eq!(controller.tracked_len(), 1);
    assert!(!controller.is_dirty());
}

#[cfg(feature = "fault-injection")]
#[test]
fn crash_after_op_apply_before_ack_restarts_without_lost_or_double_applied_capture() {
    use dohc_engine_storage::FaultPoint;
    use dohc_engine_testkit::ScriptedFaults;

    let ws = Scratch::new();
    ws.write("a.md", b"captured once");
    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let mut first_controller = ReconcileController::new();
    let first_plan = completed(
        first_controller
            .reconcile(&scanner, ws.path(), &CancellationToken::new())
            .expect("prepare"),
    );
    let faults = ScriptedFaults::crash_at(FaultPoint::CaptureAfterOpApplyBeforeAck);
    let mut sink = IdempotentSink::default();
    let crashed = apply_then_ack(
        &mut first_controller,
        &first_plan,
        &mut sink,
        faults.as_ref(),
    )
    .expect("simulated crash result");
    assert_eq!(
        crashed.crashed_after_durable_boundary.as_deref(),
        Some("a.md")
    );
    assert_eq!(sink.moments, 1, "domain transaction committed once");
    assert_eq!(
        first_controller.generation().0,
        0,
        "no ack crossed the seam"
    );

    // Restart: controllers intentionally start dirty. Reapplying is harmless
    // because the sink models the domain's content-equality idempotency.
    let mut restarted = ReconcileController::new();
    let retry_plan = completed(
        restarted
            .reconcile(&scanner, ws.path(), &CancellationToken::new())
            .expect("restart prepare"),
    );
    let retried = apply_then_ack(&mut restarted, &retry_plan, &mut sink, &NoFaults)
        .expect("restart apply/ack");
    assert!(retried.failed_applies.is_empty());
    assert_eq!(
        sink.moments, 1,
        "redundant replay must not double-journal history"
    );
    assert_eq!(restarted.tracked_len(), 1);
    assert!(!restarted.is_dirty());
}
