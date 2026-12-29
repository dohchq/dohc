#[cfg(target_vendor = "apple")]
use crate::common::FatVolume;
use crate::common::{AcceptAll, Scratch, completed_plan};
use dohc_engine_files::{
    CancellationToken, CaptureOp, FilesActor, FilesHandle, IngestReason, NativeWatcher,
    ReconcilePlan, ReconcileRun, ScanBounds, apply_reconcile_plan,
};
use dohc_engine_storage::NoFaults;
use std::path::Path;
use std::sync::mpsc::{RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime};

async fn apply_and_ack(handle: &FilesHandle, run: ReconcileRun) -> ReconcilePlan {
    let plan = completed_plan(run);
    let result = apply_reconcile_plan(&plan, &mut AcceptAll, &NoFaults);
    handle
        .acknowledge_capture(plan.clone(), result)
        .await
        .expect("ack capture");
    plan
}

async fn watch(root: &Path) -> (FilesActor, FilesHandle, NativeWatcher) {
    let actor = FilesActor::spawn_async(root.to_path_buf(), ScanBounds::default())
        .await
        .expect("actor");
    let handle = actor.handle();
    let ready = NativeWatcher::start(root.to_path_buf(), handle.clone(), CancellationToken::new())
        .await
        .expect("watch start");
    apply_and_ack(&handle, ready.initial_reconcile).await;
    (actor, handle, ready.watcher)
}

async fn next_plan(handle: &FilesHandle, stage: &str) -> ReconcilePlan {
    wait_dirty(handle).await;
    let run = handle
        .reconcile_if_dirty(CancellationToken::new())
        .await
        .expect(stage);
    apply_and_ack(handle, run).await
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
    let (_actor, handle, mut watcher) = watch(ws.path()).await;
    assert!(!handle.stats().await.expect("stats").dirty);

    ws.write("created.md", b"created");
    let created = next_plan(&handle, "create reconcile").await;
    assert!(
        matches!(created.ops.as_slice(), [CaptureOp::Ingest { path, .. }] if path == "created.md")
    );

    ws.remove("created.md");
    let deleted = next_plan(&handle, "delete reconcile").await;
    assert!(matches!(deleted.ops.as_slice(), [CaptureOp::Retire { path }] if path == "created.md"));
    watcher.stop().expect("stop");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_watcher_single_nested_file_edit_uses_scoped_path_without_full_rescan() {
    let ws = Scratch::new();
    ws.write("notes/sub/a.md", b"alpha-v1");
    ws.write("notes/sub/b.md", b"beta-v1");

    let (_actor, handle, mut watcher) = watch(ws.path()).await;

    // Warmup edit drains any delayed directory-creation FSEvents from setup
    // before asserting scoped engagement on an in-place edit.
    ws.write("notes/sub/a.md", b"alpha-v2");
    next_plan(&handle, "warmup reconcile").await;

    let before = handle.stats().await.expect("stats before");
    let scoped_flushes_before = watcher.scoped_flush_count();

    // In-place modification of a single nested tracked file must stay scoped.
    ws.write("notes/sub/a.md", b"alpha-v3-scoped");
    let plan = next_plan(&handle, "scoped reconcile").await;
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

/// Replaces a file in `.git` without a pause until dropped.
struct BusyGit(Option<(Sender<()>, JoinHandle<()>)>);

impl BusyGit {
    fn start(root: &Path) -> Self {
        let git = root.join(".git");
        let (stop, stopped) = std::sync::mpsc::channel();
        let work = std::thread::spawn(move || {
            while stopped.recv_timeout(Duration::from_millis(50)) == Err(RecvTimeoutError::Timeout)
            {
                // Windows can refuse either for a moment. The next turn retries.
                let _ = std::fs::write(git.join("index.lock"), b"index");
                let _ = std::fs::rename(git.join("index.lock"), git.join("index"));
            }
        });
        Self(Some((stop, work)))
    }
}

impl Drop for BusyGit {
    fn drop(&mut self) {
        if let Some((stop, work)) = self.0.take() {
            drop(stop);
            let _ = work.join();
        }
    }
}

/// Reconcile as the capture driver does, until a plan captures `path`.
async fn capture(handle: &FilesHandle, path: &str) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        assert!(Instant::now() < deadline, "{path} was not captured in time");
        let run = handle
            .reconcile_if_dirty(CancellationToken::new())
            .await
            .expect("reconcile");
        if matches!(run, ReconcileRun::Completed(_)) {
            let plan = apply_and_ack(handle, run).await;
            if plan
                .ops
                .iter()
                .any(|op| matches!(op, CaptureOp::Ingest { path: found, .. } if found == path))
            {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(40)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_watcher_captures_a_save_while_git_is_busy_and_still_scans_for_git() {
    let ws = Scratch::new();
    let notes = ["a.md", "b.md", "c.md", "d.md"];
    for note in notes.into_iter().chain(["linked.md"]) {
        ws.write(note, b"note");
        // A file this new is read again soon anyway, which would hide the wait.
        std::fs::File::options()
            .write(true)
            .open(ws.path().join(note))
            .and_then(|file| file.set_modified(SystemTime::now() - Duration::from_mins(1)))
            .expect("make the note old");
    }
    ws.write(".git/index", b"index");
    ws.write("node_modules/a.js", b"a");
    let (_actor, handle, mut watcher) = watch(ws.path()).await;

    // An unrelated event can make one save wait for the full scan, not all.
    let git = BusyGit::start(ws.path());
    let mut early = false;
    for note in notes {
        let before = handle.stats().await.expect("stats").full_scans;
        ws.write(note, b"note, saved");
        capture(&handle, note).await;
        early |= handle.stats().await.expect("stats").full_scans == before;
        if early {
            break;
        }
    }
    assert!(early, "every save waited for the full scan git asked for");
    drop(git);

    let before = handle.stats().await.expect("stats").full_scans;
    // The write reports only the ignored name, which is then replaced.
    let link = ws.path().join("node_modules/linked.md");
    std::fs::hard_link(ws.path().join("linked.md"), &link).expect("link");
    std::fs::write(&link, b"linked, and longer").expect("write");
    // NTFS lists the note's old size until something opens it.
    std::fs::File::open(ws.path().join("linked.md")).expect("open the note");
    std::fs::remove_file(&link).expect("unlink");
    std::fs::write(&link, b"replaced").expect("replace");
    capture(&handle, "linked.md").await;
    assert!(handle.stats().await.expect("stats").full_scans > before);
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
    let (actor, handle, mut watcher) = watch(&root).await;

    std::fs::write(root.join(std::ffi::OsStr::from_bytes(b"\xff.md")), b"raw")
        .expect("FAT32 takes a name that is not UTF-8");
    next_plan(&handle, "reconcile the raw-byte name").await;

    std::fs::write(root.join("after.md"), b"after").expect("ordinary file");
    let plan = next_plan(&handle, "reconcile the ordinary file").await;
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
