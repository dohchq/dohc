use crate::common;

use common::Scratch;
use dohc_engine_files::{
    AbsenceProbe, CancellationToken, CaptureError, CaptureOp, CaptureSink, IngestOutcome,
    IngestReason, ReconcileController, ReconcileRun, RetireOutcome, ScanBounds,
    ScanIoFaultInjector, ScanIoOperation, Scanner, StubWatchSource, WatchEvent, apply_then_ack,
};
use dohc_engine_storage::NoFaults;
use std::io::ErrorKind;
use std::path::Path;
use std::sync::Arc;

fn plan(run: ReconcileRun) -> dohc_engine_files::ReconcilePlan {
    match run {
        ReconcileRun::Completed(plan) => plan,
        other => panic!("expected Completed, got {other:?}"),
    }
}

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

fn reconcile_and_apply(
    ctrl: &mut ReconcileController,
    scanner: &Scanner,
    root: &Path,
    token: &CancellationToken,
) -> dohc_engine_files::ReconcilePlan {
    let prepared = plan(ctrl.reconcile(scanner, root, token).expect("reconcile"));
    apply_then_ack(ctrl, &prepared, &mut AcceptAll, &NoFaults).expect("apply/ack");
    prepared
}

fn reconcile_if_dirty_and_apply(
    ctrl: &mut ReconcileController,
    scanner: &Scanner,
    root: &Path,
    token: &CancellationToken,
) -> ReconcileRun {
    let run = ctrl
        .reconcile_if_dirty(scanner, root, token)
        .expect("if-dirty");
    if let ReconcileRun::Completed(prepared) = &run {
        apply_then_ack(ctrl, prepared, &mut AcceptAll, &NoFaults).expect("apply/ack");
    }
    run
}

fn ingest_paths(plan: &dohc_engine_files::ReconcilePlan, want: IngestReason) -> Vec<&str> {
    plan.ops
        .iter()
        .filter_map(|op| match op {
            CaptureOp::Ingest { path, reason, .. } if *reason == want => Some(path.as_str()),
            _ => None,
        })
        .collect()
}

fn retire_paths(plan: &dohc_engine_files::ReconcilePlan) -> Vec<&str> {
    plan.ops
        .iter()
        .filter_map(|op| match op {
            CaptureOp::Retire { path } => Some(path.as_str()),
            _ => None,
        })
        .collect()
}

#[test]
fn reconcile_classifies_added_changed_removed() {
    let ws = Scratch::new();
    ws.write("keep.md", b"same\n");
    ws.write("edit.md", b"before\n");
    ws.write("gone.md", b"bye\n");
    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let mut ctrl = ReconcileController::new();
    let token = CancellationToken::new();
    let _ = reconcile_and_apply(&mut ctrl, &scanner, ws.path(), &token);

    ws.write("edit.md", b"after edit\n");
    ws.write("new.md", b"fresh\n");
    ws.remove("gone.md");

    let p = reconcile_and_apply(&mut ctrl, &scanner, ws.path(), &token);
    assert_eq!(ingest_paths(&p, IngestReason::Added), ["new.md"]);
    assert_eq!(ingest_paths(&p, IngestReason::Changed), ["edit.md"]);
    assert_eq!(retire_paths(&p), ["gone.md"]);
}

#[test]
fn capture_orders_marker_writes_before_and_deletes_after_contents() {
    let ws = Scratch::new();
    for path in ["old/.DOHC-ACCESS", "old/-first.md", "old/z-last.md"] {
        ws.write(path, b"old contents");
    }
    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let mut ctrl = ReconcileController::new();
    let token = CancellationToken::new();
    let _ = reconcile_and_apply(&mut ctrl, &scanner, ws.path(), &token);
    ws.rename("old", "new");

    let moved = reconcile_and_apply(&mut ctrl, &scanner, ws.path(), &token);
    let paths: Vec<_> = moved.ops.iter().map(CaptureOp::path).collect();
    assert_eq!(
        paths,
        [
            "new/.DOHC-ACCESS",
            "new/-first.md",
            "new/z-last.md",
            "old/-first.md",
            "old/z-last.md",
            "old/.DOHC-ACCESS",
        ]
    );
}

/// A link to a folder whose name differs only in case is not a rename, even
/// when the link leaves the workspace.
#[test]
fn a_symlink_is_never_another_spelling() {
    let ws = Scratch::new();
    let outside = Scratch::new();
    outside.write("Notes/a.md", b"outside");
    if !ws.try_symlink_dir("notes", &outside.path().join("Notes")) {
        eprintln!("SKIP: platform refused a directory symlink");
        return;
    }
    assert!(!dohc_engine_files::stored_under_other_spelling(
        ws.path(),
        "notes/a.md"
    ));
}

#[cfg(windows)]
#[test]
fn the_windows_name_lookup_rejects_a_symlink_leaf() {
    let ws = Scratch::new();
    ws.write("target.md", b"a");
    if std::os::windows::fs::symlink_file(ws.path().join("target.md"), ws.path().join("Notes.md"))
        .is_err()
    {
        eprintln!("SKIP: platform refused a file symlink");
        return;
    }
    assert_eq!(
        dohc_windows_files::stored_leaf_name(&ws.path().join("Notes.md"))
            .expect_err("a symlink leaf has no spelling proof")
            .kind(),
        ErrorKind::InvalidInput
    );
}

#[test]
fn watcher_overflow_sets_dirty_and_full_rescan_converges() {
    let ws = Scratch::new();
    ws.write("a.md", b"one\n");
    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let mut ctrl = ReconcileController::new();
    let token = CancellationToken::new();

    let _ = reconcile_and_apply(&mut ctrl, &scanner, ws.path(), &token);
    assert!(!ctrl.is_dirty());

    ws.write("a.md", b"two\n");
    ws.write("b.md", b"added under overflow\n");
    let mut source = StubWatchSource::new(4);
    for _ in 0..20 {
        source.push(WatchEvent::Overflow); // storm → coalesced
    }
    source.push(WatchEvent::Changed {
        path: "a.md".to_owned(),
    });
    let marked = source.drain_into(&mut ctrl);
    assert!(marked && ctrl.is_dirty());

    let converged = plan(reconcile_if_dirty_and_apply(
        &mut ctrl,
        &scanner,
        ws.path(),
        &token,
    ));
    assert!(converged.prepared_from_dirty);
    assert_eq!(ingest_paths(&converged, IngestReason::Added), ["b.md"]);
    assert_eq!(ingest_paths(&converged, IngestReason::Changed), ["a.md"]);
    assert!(
        !ctrl.is_dirty(),
        "a completed rescan clears the dirty generation"
    );

    assert!(matches!(
        reconcile_if_dirty_and_apply(&mut ctrl, &scanner, ws.path(), &token),
        ReconcileRun::Converged
    ));
}

#[test]
fn size_cap_grow_retains_never_retires_the_false_delete_regression() {
    // A previously-tracked file edited past the size cap must be
    // retained (still on disk, last-known-good kept), never classified `removed`
    // and Retired — that would forget live user data.
    use dohc_engine_files::OverCapPolicy;
    let ws = Scratch::new();
    ws.write("doc.md", b"small\n"); // 6 bytes, under an 8-byte cap
    let bounds = ScanBounds::builder()
        .max_file_bytes(8)
        .over_cap(OverCapPolicy::Skip)
        .build();
    let scanner = Scanner::new(bounds).expect("scanner");
    let mut ctrl = ReconcileController::new();
    let token = CancellationToken::new();

    let base = reconcile_and_apply(&mut ctrl, &scanner, ws.path(), &token);
    assert_eq!(ingest_paths(&base, IngestReason::Added), ["doc.md"]);
    assert_eq!(ctrl.tracked_len(), 1);

    ws.write("doc.md", b"now this content is definitely over the cap\n");
    let grown = reconcile_and_apply(&mut ctrl, &scanner, ws.path(), &token);
    assert!(
        retire_paths(&grown).is_empty(),
        "an over-cap-grow of a present file must NEVER be retired (the false-delete)"
    );
    assert!(ingest_paths(&grown, IngestReason::Added).is_empty());
    assert!(ingest_paths(&grown, IngestReason::Changed).is_empty());
    assert_eq!(
        grown.retained_unread,
        ["doc.md"],
        "distinct retain disposition"
    );
    assert_eq!(ctrl.tracked_len(), 1);

    ws.write("doc.md", b"tiny\n");
    let shrunk = reconcile_and_apply(&mut ctrl, &scanner, ws.path(), &token);
    assert_eq!(ingest_paths(&shrunk, IngestReason::Changed), ["doc.md"]);
    assert!(retire_paths(&shrunk).is_empty());
    assert!(shrunk.retained_unread.is_empty());
}

struct PermissionDeniedAt {
    path: &'static str,
}

impl ScanIoFaultInjector for PermissionDeniedAt {
    fn error(&self, path: &str, operation: ScanIoOperation) -> Option<std::io::Error> {
        (path == self.path && operation == ScanIoOperation::Metadata)
            .then(|| ErrorKind::PermissionDenied.into())
    }
}

#[test]
fn unreadable_path_degrades_but_other_paths_capture_and_it_is_never_retired() {
    let ws = Scratch::new();
    ws.write("locked.md", b"prior protected content");
    ws.write("stable.md", b"stable");
    let normal = Scanner::new(ScanBounds::default()).expect("scanner");
    let mut ctrl = ReconcileController::new();
    reconcile_and_apply(&mut ctrl, &normal, ws.path(), &CancellationToken::new());
    assert_eq!(ctrl.tracked_len(), 2);

    ws.write("new.md", b"independent new content");
    let degraded_scanner = Scanner::new_with_io_faults(
        ScanBounds::default(),
        Arc::new(PermissionDeniedAt { path: "locked.md" }),
    )
    .expect("faulted scanner");
    ctrl.mark_dirty();
    let prepared = plan(
        ctrl.reconcile_if_dirty(&degraded_scanner, ws.path(), &CancellationToken::new())
            .expect("tolerant reconcile"),
    );
    assert!(prepared.degraded);
    assert_eq!(prepared.unconfirmed_removed, ["locked.md"]);
    assert!(
        retire_paths(&prepared).is_empty(),
        "unreadable is never delete evidence"
    );
    assert_eq!(ingest_paths(&prepared, IngestReason::Added), ["new.md"]);
    apply_then_ack(&mut ctrl, &prepared, &mut AcceptAll, &NoFaults).expect("apply safe paths");
    assert_eq!(
        ctrl.tracked_len(),
        3,
        "last-known-good locked entry is retained"
    );
    assert!(ctrl.is_dirty(), "degraded pass stays retryable");
}

struct ReappearedProbe;

impl AbsenceProbe for ReappearedProbe {
    fn confirms_absent(&self, _root: &Path, _relative: &str) -> bool {
        false
    }
}

#[test]
fn retire_requires_final_lstat_confirm_and_toctou_reappearance_is_retained() {
    let ws = Scratch::new();
    ws.write("gone.md", b"gone");
    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let mut confirmed = ReconcileController::new();
    reconcile_and_apply(
        &mut confirmed,
        &scanner,
        ws.path(),
        &CancellationToken::new(),
    );
    ws.remove("gone.md");
    let confirmed_plan = plan(
        confirmed
            .reconcile(&scanner, ws.path(), &CancellationToken::new())
            .expect("confirmed reconcile"),
    );
    assert_eq!(retire_paths(&confirmed_plan), ["gone.md"]);

    let ws_race = Scratch::new();
    ws_race.write("race.md", b"prior");
    let mut raced = ReconcileController::new();
    reconcile_and_apply(
        &mut raced,
        &scanner,
        ws_race.path(),
        &CancellationToken::new(),
    );
    ws_race.remove("race.md");
    let raced_plan = plan(
        raced
            .reconcile_with_absence_probe(
                &scanner,
                ws_race.path(),
                &CancellationToken::new(),
                &ReappearedProbe,
            )
            .expect("raced reconcile"),
    );
    assert!(retire_paths(&raced_plan).is_empty());
    assert_eq!(raced_plan.unconfirmed_removed, ["race.md"]);
    assert!(raced_plan.degraded);
}

// ---- the manifest's (size, mtime) pairing short-circuits hashing.
// The hash stays the source of truth for classification; equal size+mtime
// reuses the recorded hash; any size or mtime difference re-hashes; a
// same-size edit that forges its mtime back is the documented git tradeoff.

/// Treats the named paths as evicted by a cloud provider such as iCloud
/// Drive. Only a file provider can make a real dataless file.
struct EvictedAt(&'static [&'static str]);

impl ScanIoFaultInjector for EvictedAt {
    fn error(&self, _path: &str, _operation: ScanIoOperation) -> Option<std::io::Error> {
        None
    }

    fn evicted(&self, path: &str) -> bool {
        self.0.contains(&path)
    }
}

fn evicted_scanner(paths: &'static [&'static str]) -> Scanner {
    Scanner::new_with_io_faults(ScanBounds::default(), Arc::new(EvictedAt(paths)))
        .expect("evicted scanner")
}

#[test]
fn an_untracked_evicted_file_the_policy_narrows_is_never_read() {
    let ws = Scratch::new();
    ws.write(
        ".dohc/files.toml",
        b"version = 1\n[[rule]]\npath = \"private/**\"\ntracked = false\n",
    );
    ws.write("private/photo.bin", b"cloud only");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(
            ws.path().join("private/photo.bin"),
            std::fs::Permissions::from_mode(0o000),
        )
        .expect("chmod");
    }
    let mut ctrl = ReconcileController::new();
    let prepared = plan(
        ctrl.reconcile(
            &evicted_scanner(&["private/photo.bin"]),
            ws.path(),
            &CancellationToken::new(),
        )
        .expect("reconcile"),
    );
    assert!(!prepared.degraded, "{prepared:?}");
    assert!(prepared.ops.is_empty(), "{prepared:?}");
}
