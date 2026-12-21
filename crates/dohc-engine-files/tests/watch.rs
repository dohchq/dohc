use crate::common;

#[cfg(target_vendor = "apple")]
use common::FatVolume;
use common::Scratch;
use dohc_engine_files::{
    CancellationToken, CaptureError, CaptureOp, CaptureSink, FilesHandle, IngestOutcome,
    IngestReason, NativeWatcher, ReconcileRun, RetireOutcome, ScanBounds, apply_reconcile_plan,
};
use dohc_engine_storage::NoFaults;

use std::time::{Duration, Instant};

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

async fn apply_and_ack(
    handle: &FilesHandle,
    run: ReconcileRun,
) -> dohc_engine_files::ReconcilePlan {
    let plan = match run {
        ReconcileRun::Completed(plan) => *plan,
        other => panic!("expected completed reconcile, got {other:?}"),
    };
    let result = apply_reconcile_plan(&plan, &mut AcceptAll, &NoFaults);
    handle
        .acknowledge_capture(plan.clone(), result)
        .await
        .expect("ack capture");
    plan
}

async fn wait_dirty(handle: &FilesHandle) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if handle.stats().await.expect("stats").dirty {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "native watcher did not mark dirty in time"
        );
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_watcher_create_and_delete_drive_dirty_reconcile_without_dropping_evidence() {
    let ws = Scratch::new();
    let actor =
        dohc_engine_files::FilesActor::spawn_async(ws.path().to_path_buf(), ScanBounds::default())
            .await
            .expect("actor");
    let handle = actor.handle();
    let ready = NativeWatcher::start(
        ws.path().to_path_buf(),
        handle.clone(),
        CancellationToken::new(),
    )
    .await
    .expect("watch start");
    let mut watcher = ready.watcher;
    apply_and_ack(&handle, ready.initial_reconcile).await;
    assert!(!handle.stats().await.expect("stats").dirty);

    ws.write("created.md", b"created");
    wait_dirty(&handle).await;
    let created = apply_and_ack(
        &handle,
        handle
            .reconcile_if_dirty(CancellationToken::new())
            .await
            .expect("create reconcile"),
    )
    .await;
    assert!(
        matches!(created.ops.as_slice(), [CaptureOp::Ingest { path, .. }] if path == "created.md")
    );

    ws.remove("created.md");
    wait_dirty(&handle).await;
    let deleted = apply_and_ack(
        &handle,
        handle
            .reconcile_if_dirty(CancellationToken::new())
            .await
            .expect("delete reconcile"),
    )
    .await;
    assert!(matches!(deleted.ops.as_slice(), [CaptureOp::Retire { path }] if path == "created.md"));
    watcher.stop().expect("stop");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_watcher_single_nested_file_edit_uses_scoped_path_without_full_rescan() {
    let ws = Scratch::new();
    ws.write("notes/sub/a.md", b"alpha-v1");
    ws.write("notes/sub/b.md", b"beta-v1");

    let actor =
        dohc_engine_files::FilesActor::spawn_async(ws.path().to_path_buf(), ScanBounds::default())
            .await
            .expect("actor");
    let handle = actor.handle();
    let ready = NativeWatcher::start(
        ws.path().to_path_buf(),
        handle.clone(),
        CancellationToken::new(),
    )
    .await
    .expect("watch start");
    let mut watcher = ready.watcher;
    apply_and_ack(&handle, ready.initial_reconcile).await;

    // Warmup edit drains any delayed directory-creation FSEvents from setup
    // before asserting scoped engagement on an in-place edit.
    ws.write("notes/sub/a.md", b"alpha-v2");
    wait_dirty(&handle).await;
    apply_and_ack(
        &handle,
        handle
            .reconcile_if_dirty(CancellationToken::new())
            .await
            .expect("warmup reconcile"),
    )
    .await;

    let before = handle.stats().await.expect("stats before");
    let scoped_flushes_before = watcher.scoped_flush_count();

    // In-place modification of a single nested tracked file must stay scoped.
    ws.write("notes/sub/a.md", b"alpha-v3-scoped");
    wait_dirty(&handle).await;
    let plan = apply_and_ack(
        &handle,
        handle
            .reconcile_if_dirty(CancellationToken::new())
            .await
            .expect("scoped reconcile"),
    )
    .await;
    let after = handle.stats().await.expect("stats after");

    assert!(
        matches!(
            plan.ops.as_slice(),
            [CaptureOp::Ingest {
                path,
                reason: IngestReason::Changed,
                ..
            }] if path == "notes/sub/a.md"
        ),
        "unexpected ops: {:?}",
        plan.ops
    );
    assert!(
        watcher.scoped_flush_count() > scoped_flushes_before,
        "expected real OS watcher to emit WatchBurst::Paths on single-file edit (scoped={}, full={})",
        watcher.scoped_flush_count(),
        watcher.full_flush_count(),
    );
    assert!(
        after.scoped_scans > before.scoped_scans,
        "expected scoped capture scan (before={before:?}, after={after:?})"
    );
    assert_eq!(
        after.full_scans, before.full_scans,
        "single nested file edit must not trigger a full capture scan (before={before:?}, after={after:?})"
    );
    watcher.stop().expect("stop");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_watcher_metadata_single_nested_file_edit_uses_scoped_observation() {
    use dohc_engine_files::WatchBurst;
    use dohc_engine_files::observation::{FileChangeKind, ObservationFeed, ObservationWalker};
    use std::sync::{Arc, mpsc};

    let ws = Scratch::new();
    ws.write("notes/sub/a.md", b"alpha-v1");
    ws.write("notes/sub/b.md", b"beta-v1");

    let feed = ObservationFeed::new();
    let walker = ObservationWalker::new(ScanBounds::default(), feed.clone());
    assert!(
        walker
            .observe(ws.path(), &CancellationToken::new())
            .expect("initial observation")
    );
    let (tx, rx) = mpsc::channel::<WatchBurst>();
    let mut watcher = NativeWatcher::start_metadata(
        ws.path().to_path_buf(),
        Arc::new(move |burst| {
            let _ = tx.send(burst);
        }),
    )
    .await
    .expect("metadata watcher");

    // Warmup edit drains any delayed directory-creation events from setup.
    ws.write("notes/sub/a.md", b"alpha-v2");
    let warmup = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("warmup burst");
    match warmup {
        WatchBurst::Full => {
            assert!(
                walker
                    .observe(ws.path(), &CancellationToken::new())
                    .expect("warmup observe")
            );
        }
        WatchBurst::Paths(paths) => {
            assert!(
                walker
                    .observe_paths(ws.path(), &paths, &CancellationToken::new())
                    .expect("warmup observe_paths")
            );
        }
    }

    let cursor_before = feed.changes_since(None).cursor;
    let full_before = feed.full_observation_count();
    let scoped_before = feed.scoped_observation_count();

    ws.write("notes/sub/a.md", b"alpha-v3-scoped-observation");
    let burst = rx
        .recv_timeout(Duration::from_secs(5))
        .expect("scoped metadata burst");
    let WatchBurst::Paths(paths) = burst else {
        panic!(
            "expected WatchBurst::Paths for single-file edit, got Full (scoped={}, full={})",
            watcher.scoped_flush_count(),
            watcher.full_flush_count()
        );
    };
    assert!(
        walker
            .observe_paths(ws.path(), &paths, &CancellationToken::new())
            .expect("scoped observe_paths")
    );
    let changes = feed.changes_since(Some(&cursor_before));
    assert!(!changes.resync);
    assert_eq!(changes.changes.len(), 1);
    assert_eq!(changes.changes[0].path, "notes/sub/a.md");
    assert_eq!(changes.changes[0].kind, FileChangeKind::Changed);
    assert!(feed.scoped_observation_count() > scoped_before);
    assert_eq!(feed.full_observation_count(), full_before);

    watcher.stop().expect("stop");
}

/// A FAT32 volume stores a name that is not UTF-8 percent-encoded but reports
/// its raw bytes to FSEvents. A panic in the FSEvents callback cannot unwind
/// through CoreServices and aborts the engine, so the watcher must keep
/// reporting changes after such a name.
#[cfg(target_vendor = "apple")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_watcher_survives_a_name_that_is_not_utf8() {
    use std::os::unix::ffi::OsStrExt;
    let scratch = Scratch::new();
    let Some(volume) = FatVolume::attach(scratch.path()) else {
        eprintln!("SKIP: hdiutil could not attach a FAT32 image here");
        return;
    };
    let root = volume.mount.join("ws");
    std::fs::create_dir(&root).expect("workspace on the FAT32 volume");
    let actor = dohc_engine_files::FilesActor::spawn_async(root.clone(), ScanBounds::default())
        .await
        .expect("actor");
    let handle = actor.handle();
    let ready = NativeWatcher::start(root.clone(), handle.clone(), CancellationToken::new())
        .await
        .expect("watch start");
    let mut watcher = ready.watcher;
    apply_and_ack(&handle, ready.initial_reconcile).await;

    std::fs::write(root.join(std::ffi::OsStr::from_bytes(b"\xff.md")), b"raw")
        .expect("FAT32 takes a name that is not UTF-8");
    wait_dirty(&handle).await;
    let run = handle
        .reconcile_if_dirty(CancellationToken::new())
        .await
        .expect("reconcile the raw-byte name");
    apply_and_ack(&handle, run).await;

    std::fs::write(root.join("after.md"), b"after").expect("ordinary file");
    wait_dirty(&handle).await;
    let run = handle
        .reconcile_if_dirty(CancellationToken::new())
        .await
        .expect("reconcile the ordinary file");
    let plan = apply_and_ack(&handle, run).await;
    assert!(
        plan.ops
            .iter()
            .any(|op| matches!(op, CaptureOp::Ingest { path, .. } if path == "after.md")),
        "{:?}",
        plan.ops
    );
    watcher.stop().expect("stop");
    drop(actor);
}

/// When a burst of changes overflows the `ReadDirectoryChangesW` buffer,
/// Windows drops their details and completes the next read with zero bytes or
/// `ERROR_NOTIFY_ENUM_DIR`. The backend must report that as a rescan, which the
/// engine takes as a change like any other.
#[cfg(windows)]
#[test]
fn windows_overflow_is_reported_as_a_rescan() {
    use notify::{RecursiveMode, Watcher};
    use std::sync::mpsc;

    let scratch = Scratch::new();
    let (events_tx, events) = mpsc::channel();
    let (held_tx, held) = mpsc::channel();
    let (release_tx, release) = mpsc::channel::<()>();
    let mut hold = Some((held_tx, release));
    let mut watcher = notify::RecommendedWatcher::new(
        move |event: notify::Result<notify::Event>| {
            // Hold the backend's thread on the first event, so the burst below
            // overflows the buffer before the backend reads it again.
            if let Some((held_tx, release)) = hold.take() {
                let _ = held_tx.send(());
                let _ = release.recv();
            }
            let _ = events_tx.send(event);
        },
        notify::Config::default(),
    )
    .expect("watcher");
    watcher
        .watch(scratch.path(), RecursiveMode::Recursive)
        .expect("watch");

    std::fs::write(scratch.path().join("first.md"), b"first").expect("first change");
    held.recv_timeout(Duration::from_secs(10))
        .expect("the first change reached the handler");
    // Each entry takes about 140 bytes, so 2000 files overflow the 64 KiB buffer.
    let pad = "x".repeat(48);
    for i in 0..2000 {
        std::fs::write(scratch.path().join(format!("burst-{i:04}-{pad}.md")), b"")
            .expect("burst file");
    }
    drop(release_tx);

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match events.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            Ok(Ok(event)) if event.need_rescan() => break,
            Ok(_) => {}
            Err(_) => panic!("the overflow was never reported as a rescan"),
        }
    }
}
