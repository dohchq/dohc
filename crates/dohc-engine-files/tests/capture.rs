use crate::common;

use common::Scratch;
use dohc_engine_files::{
    BatchIngestResult, CancellationToken, CaptureError, CaptureOp, CaptureSink, FileIdentity,
    FilesError, IngestOutcome, IngestReason, MoveOutcome, MovePair, ReconcileController,
    ReconcileRun, RetireOutcome, ScanBounds, Scanner, apply_reconcile_plan_cancellable,
    apply_then_ack,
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
        ReconcileRun::Completed(plan) => *plan,
        other => panic!("expected completed plan, got {other:?}"),
    }
}

#[test]
fn oversized_files_settle_once_and_shrinking_rearms_capture() {
    use dohc_engine_files::{MAX_CAPTURE_BINARY_BYTES, ScanIoFaultInjector, ScanIoOperation};
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };

    #[derive(Default)]
    struct HashCount(AtomicUsize);
    impl ScanIoFaultInjector for HashCount {
        fn error(&self, _: &str, op: ScanIoOperation) -> Option<std::io::Error> {
            if op == ScanIoOperation::Hash {
                self.0.fetch_add(1, Ordering::Relaxed);
            }
            None
        }
    }
    let ws = Scratch::new();
    let path = "movie.mp4";
    let file = std::fs::File::create(ws.path().join(path)).unwrap();
    let counts = Arc::new(HashCount::default());
    let scanner = Scanner::new_with_io_faults(ScanBounds::default(), counts.clone()).unwrap();
    let mut controller = ReconcileController::new();
    let mut sink = IdempotentSink::default();
    let token = CancellationToken::new();
    let scan = |controller: &mut ReconcileController| {
        controller.mark_dirty();
        completed(controller.reconcile(&scanner, ws.path(), &token).unwrap())
    };
    controller.offer_retire_candidates([path.to_owned()]);
    for _ in 0..2 {
        file.set_len(12).unwrap();
        let plan = scan(&mut controller);
        sink.not_owned.clear();
        let result = apply_then_ack(&mut controller, &plan, &mut sink, &NoFaults).unwrap();
        assert_eq!(result.applied_paths, [path]);
        file.set_len(scanner.bounds().max_file_bytes + 1).unwrap();
        let plan = scan(&mut controller);
        assert_eq!(plan.retained_unread, [path]);
        assert!(plan.ops.is_empty());
        apply_then_ack(&mut controller, &plan, &mut sink, &NoFaults).unwrap();
        assert!(controller.tracks_path(path));

        file.set_len(MAX_CAPTURE_BINARY_BYTES + 1).unwrap();
        sink.fail.insert(path.to_owned());
        let plan = scan(&mut controller);
        let failed = apply_then_ack(&mut controller, &plan, &mut sink, &NoFaults).unwrap();
        assert_eq!(failed.failed_applies, [path]);
        sink.fail.clear();
        sink.not_owned.insert(path.to_owned());
        let plan = scan(&mut controller);
        let result = apply_then_ack(&mut controller, &plan, &mut sink, &NoFaults).unwrap();
        assert_eq!(result.not_owned_paths, [path]);
        assert!(!controller.tracks_path(path));
        let hashes = counts.0.load(Ordering::Relaxed);
        assert!(hashes > 0);
        let plan = scan(&mut controller);
        assert!(plan.ops.is_empty() && plan.retained_unread.is_empty());
        assert_eq!(counts.0.load(Ordering::Relaxed), hashes);
        apply_then_ack(&mut controller, &plan, &mut sink, &NoFaults).unwrap();
    }
    drop(file);
    std::fs::remove_file(ws.path().join(path)).unwrap();
    assert_eq!(
        scan(&mut controller).ops,
        [CaptureOp::Retire {
            path: path.to_owned()
        }]
    );
}

#[test]
fn a_late_retire_rechecks_only_its_oversized_alias_until_it_settles() {
    let ws = Scratch::new();
    let scanner = Scanner::new(ScanBounds::default()).unwrap();
    let mut controller = ReconcileController::new();
    let mut sink = IdempotentSink::default();
    for path in ["Notes.md", "video.mp4"] {
        std::fs::File::create(ws.path().join(path))
            .unwrap()
            .set_len(dohc_engine_files::MAX_CAPTURE_TEXT_BYTES + 1)
            .unwrap();
        sink.not_owned.insert(path.into());
    }
    let scan = |controller: &mut ReconcileController, sink: &mut IdempotentSink| {
        let plan = completed(
            controller
                .reconcile(&scanner, ws.path(), &CancellationToken::new())
                .unwrap(),
        );
        apply_then_ack(controller, &plan, sink, &NoFaults).unwrap()
    };
    sink.fail.insert("unrelated.md".into());
    ws.write("unrelated.md", b"retry");
    assert_eq!(
        scan(&mut controller, &mut sink).not_owned_paths,
        ["Notes.md", "video.mp4"]
    );
    assert!(scan(&mut controller, &mut sink).not_owned_paths.is_empty());

    // Release can first offer the old spelling after capture saw the new one.
    controller.offer_retire_candidates(["notes.md".to_owned()]);
    sink.fail.insert("notes.md".into());
    for _ in 0..2 {
        let result = scan(&mut controller, &mut sink);
        assert!(result.failed_applies.iter().any(|path| path == "notes.md"));
        assert_eq!(result.not_owned_paths, ["Notes.md"]);
    }
    sink.fail.clear();
    assert_eq!(
        scan(&mut controller, &mut sink).not_owned_paths,
        ["Notes.md"]
    );
    assert!(scan(&mut controller, &mut sink).not_owned_paths.is_empty());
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
fn changed_and_retired_paths_leave_the_following_batch_intact() {
    let ws = Scratch::new();
    for path in ["a.md", "b.md"] {
        ws.write(path, b"old");
    }
    let scanner = Scanner::new(ScanBounds::default()).unwrap();
    let mut controller = ReconcileController::new();
    let token = CancellationToken::new();
    let initial = completed(controller.reconcile(&scanner, ws.path(), &token).unwrap());
    apply_then_ack(
        &mut controller,
        &initial,
        &mut IdempotentSink::default(),
        &NoFaults,
    )
    .unwrap();
    ws.write("a.md", b"changed");
    std::fs::remove_file(ws.path().join("b.md")).unwrap();
    for path in ["c.md", "d.md"] {
        ws.write(path, b"new");
    }
    let plan = completed(controller.reconcile(&scanner, ws.path(), &token).unwrap());
    let mut sink = ReportingBatchSink {
        reported: Some(BatchIngestResult::Committed(vec![
            Ok(
                IngestOutcome::NotOwned
            );
            2
        ])),
        ordinary_calls: Vec::new(),
    };
    let receipt = apply_then_ack(&mut controller, &plan, &mut sink, &NoFaults).unwrap();
    assert_eq!(sink.ordinary_calls, ["a.md", "b.md"]);
    assert_eq!(receipt.applied_paths, ["a.md", "b.md"]);
    assert_eq!(receipt.not_owned_paths, ["c.md", "d.md"]);
    assert!(receipt.failed_applies.is_empty());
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

/// A sink that cannot record a move captures the new path as added and
/// retires the old one, as two separate operations would.
#[test]
fn a_move_a_sink_cannot_record_is_an_add_and_a_delete() {
    let pair = MovePair {
        from: "notes/a.md".to_owned(),
        to: "archive/a.md".to_owned(),
        size: 5,
        sha256: "seen".to_owned(),
        media_type: "text/markdown".to_owned(),
        file_identity: FileIdentity::Unix {
            device: 1,
            inode: 1,
            born_ns: 1,
        },
        mtime_ms: 1,
    };
    let mut sink = IdempotentSink::default();
    sink.content.insert(pair.from.clone(), "seen".to_owned());

    assert_eq!(
        sink.move_seen(&pair),
        MoveOutcome {
            to: Ok(IngestOutcome::Captured {
                size: 5,
                sha256: "seen".to_owned(),
            }),
            from: Ok(RetireOutcome::Retired),
        }
    );
    assert_eq!(sink.calls, ["archive/a.md", "notes/a.md"]);
    assert_eq!(
        sink.content,
        BTreeMap::from([("archive/a.md".to_owned(), "seen".to_owned())])
    );

    // Each path keeps its own result: a failed add still retires the old
    // path, as the separate retire would have.
    let mut sink = IdempotentSink::default();
    sink.content.insert(pair.from.clone(), "seen".to_owned());
    sink.fail.insert(pair.to.clone());
    let outcome = sink.move_seen(&pair);
    assert_eq!(outcome.to, Err(CaptureError { reason: "injected" }));
    assert_eq!(outcome.from, Ok(RetireOutcome::Retired));
}
