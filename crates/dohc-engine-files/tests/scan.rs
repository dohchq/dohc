use crate::common;

use common::Scratch;
use dohc_engine_files::{
    CancellationToken, ManifestEntry, OverCapPolicy, ScanBounds, ScanIoFaultInjector,
    ScanIoOperation, ScanListing, ScanManifest, ScanOutcome, Scanner, SkipReason,
};
use dohc_engine_storage::hex_sha256;
use std::collections::HashSet;
use std::num::NonZeroUsize;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::ThreadId;
use std::time::Duration;

fn scan(scanner: &Scanner, root: &std::path::Path) -> ScanListing {
    match scanner
        .scan(root, &CancellationToken::new())
        .expect("scan ok")
    {
        ScanOutcome::Completed(listing) => listing,
        ScanOutcome::Cancelled => panic!("unexpected cancellation"),
    }
}

fn paths(listing: &ScanListing) -> Vec<&str> {
    listing.files.iter().map(|f| f.path.as_str()).collect()
}

#[cfg(unix)]
#[test]
fn literal_backslashes_do_not_alias_directory_separators() {
    use dohc_engine_files::{ReconcileController, ReconcileRun};

    let ws = Scratch::new();
    ws.write("a/b.md", b"nested");
    ws.write(r"a\b.md", b"literal");
    ws.write(r"a\b/c.md", b"folder");
    ws.write(r"a\b/.dohc-access", b"marker");
    let scanner = Scanner::new(ScanBounds::default()).unwrap();
    let listing = scan(&scanner, ws.path());
    assert_eq!(
        paths(&listing),
        ["a/b.md", r"a\b.md", r"a\b/.dohc-access", r"a\b/c.md"]
    );
    let ReconcileRun::Completed(plan) = ReconcileController::new()
        .reconcile(&scanner, ws.path(), &CancellationToken::new())
        .unwrap()
    else {
        panic!("expected a fresh plan");
    };
    assert_eq!(
        plan.ops.iter().map(|op| op.path()).collect::<Vec<_>>(),
        [r"a\b/.dohc-access", "a/b.md", r"a\b.md", r"a\b/c.md"]
    );
}

#[test]
fn path_floor_excludes_reserved_and_sidecars() {
    let ws = Scratch::new();
    ws.write("notes/a.md", b"# A\n");
    ws.write(".dohc/engine/engine.db", b"db");
    ws.write(".git/config", b"cfg");
    ws.write("node_modules/pkg/index.js", b"pkg");
    ws.write(".dohc-write-tmp.part", b"staging");
    ws.write("finance/ledger.sqlite", b"SQLite format 3\0"); // tracked (real db file)
    ws.write("finance/ledger.sqlite-wal", b"sidecar"); // excluded (db sidecar)
    ws.write("notes/draft-wal", b"not a sidecar"); // tracked (no db base)
    ws.write(".DS_Store", b"finder");
    ws.write("notes/.DS_Store", b"finder");
    ws.write("notes/._a.md", b"appledouble");
    ws.write(".Spotlight-V100/Store-V2/index", b"spotlight");
    ws.write("Thumbs.db", b"explorer");
    ws.write("notes/desktop.ini", b"explorer");
    #[cfg(unix)]
    ws.write("notes/Icon\r", b"folder icon");

    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let listing = scan(&scanner, ws.path());

    assert_eq!(
        paths(&listing),
        ["finance/ledger.sqlite", "notes/a.md", "notes/draft-wal"]
    );
}

#[test]
fn symlink_leaf_is_never_tracked() {
    let ws = Scratch::new();
    ws.write("notes/a.md", b"# A\n");
    let made = ws.try_symlink("notes/outside.md", "../outside-secret.md");

    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let listing = scan(&scanner, ws.path());

    assert_eq!(paths(&listing), ["notes/a.md"]);
    if !made {
        eprintln!(
            "note: symlink creation unavailable on this host; exclusion still holds vacuously"
        );
    }
}

#[test]
fn size_cap_boundary_limit_minus_one_limit_and_plus_one() {
    let ws = Scratch::new();
    let cap = 8u64;
    ws.write("under.md", b"1234567"); // 7 bytes  -> hashed
    ws.write("at.md", b"12345678"); // 8 bytes    -> hashed (inclusive cap)
    ws.write("over.md", b"123456789"); // 9 bytes  -> skipped

    let bounds = ScanBounds::builder()
        .max_file_bytes(cap)
        .over_cap(OverCapPolicy::Skip)
        .build();
    let scanner = Scanner::new(bounds).expect("scanner");
    let listing = scan(&scanner, ws.path());

    assert_eq!(paths(&listing), ["at.md", "under.md"]);
    assert_eq!(listing.skipped.len(), 1);
    assert_eq!(listing.skipped[0].path, "over.md");
    assert_eq!(listing.skipped[0].size, 9);
    assert_eq!(listing.skipped[0].reason, SkipReason::OverCap);
}

#[test]
fn max_files_bound_fails_closed_never_truncates() {
    let ws = Scratch::new();
    for i in 0..5 {
        ws.write(&format!("f{i}.md"), b"x");
    }
    let bounds = ScanBounds::builder().max_files(3).build();
    let scanner = Scanner::new(bounds).expect("scanner");
    let err = scanner
        .scan(ws.path(), &CancellationToken::new())
        .expect_err("too many files must fail closed");
    assert_eq!(err.code(), "too-many-files");

    let ws2 = Scratch::new();
    for i in 0..3 {
        ws2.write(&format!("f{i}.md"), b"x");
    }
    let scanner3 = Scanner::new(ScanBounds::builder().max_files(3).build()).expect("scanner");
    let listing = scan(&scanner3, ws2.path());
    assert_eq!(listing.files.len(), 3);
}

#[test]
fn symlink_directory_cycle_terminates_and_tracks_nothing_under_loop() {
    let ws = Scratch::new();
    ws.write("A/real.md", b"real\n");
    let made = ws.try_symlink_dir("A/loop", &ws.path().join("A"));

    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let listing = scan(&scanner, ws.path());
    assert_eq!(paths(&listing), ["A/real.md"]);
    if !made {
        eprintln!("note: directory symlink unavailable on this host; termination holds vacuously");
    }
}

/// A racing writer standing in for the stat→read gap: the injector's Hash
/// probe runs after the pool's read and before the post-hash re-stat, so a
/// side-effect write from it lands inside the exact window the pairing guard
/// must cover.
struct MutateOnHashProbe {
    target: std::path::PathBuf,
    bytes: &'static [u8],
    fired: std::sync::atomic::AtomicBool,
}

impl ScanIoFaultInjector for MutateOnHashProbe {
    fn error(&self, path: &str, operation: ScanIoOperation) -> Option<std::io::Error> {
        if path == "doc.md"
            && operation == ScanIoOperation::Hash
            && !self.fired.swap(true, std::sync::atomic::Ordering::SeqCst)
        {
            std::fs::write(&self.target, self.bytes).expect("racing write");
        }
        None
    }
}

/// The recorded (mtime, hash) pairing takes its mtime from the enumerate-time
/// stat and its hash from a later read. A same-size write between the two
/// would pair the stale mtime with the other bytes' hash — and an
/// mtime-preserving restore of the original bytes would then reuse the wrong
/// hash forever. Pinned: any (size, mtime) drift between the enumerate stat
/// and the post-hash re-stat voids the pairing (the entry records mtime 0),
/// so the next scan re-hashes and observes the racing write.
#[test]
fn mid_scan_write_voids_the_mtime_pairing_and_the_next_scan_rehashes() {
    let ws = Scratch::new();
    ws.write("doc.md", b"AAAAAAAA\n");
    ws.age_mtime("doc.md", 30);
    let injector = Arc::new(MutateOnHashProbe {
        target: ws.path().join("doc.md"),
        bytes: b"BBBBBBBB\n", // same size, different content, fresh mtime
        fired: std::sync::atomic::AtomicBool::new(false),
    });
    let scanner = Scanner::new_with_io_faults(ScanBounds::default(), injector).expect("scanner");

    let raced = scan(&scanner, ws.path());
    assert_eq!(
        raced.files[0].sha256,
        hex_sha256(b"AAAAAAAA\n"),
        "the hash is of the bytes the pool actually read"
    );
    assert_eq!(
        raced.files[0].mtime_ms, 0,
        "a (size, mtime) drift across the stat→read→stat window must void the pairing"
    );

    let prior = ScanManifest::from_entries([(
        "doc.md".to_owned(),
        ManifestEntry {
            size: raced.files[0].size,
            sha256: raced.files[0].sha256.clone(),
            mtime_ms: raced.files[0].mtime_ms,
            file_identity: None,
        },
    )]);
    let hashed_before = scanner.pool().gauge().hashed();
    let next = match scanner
        .scan_with_prior(ws.path(), &prior, &CancellationToken::new())
        .expect("scan ok")
    {
        ScanOutcome::Completed(listing) => listing,
        ScanOutcome::Cancelled => panic!("unexpected cancellation"),
    };
    assert_eq!(next.files[0].sha256, hex_sha256(b"BBBBBBBB\n"));
    assert_eq!(
        scanner.pool().gauge().hashed(),
        hashed_before + 1,
        "a voided pairing must force the re-hash"
    );
}

/// Records the threads that hash, and holds each file until `wanted` threads
/// have one.
#[derive(Default)]
struct HashThreads {
    seen: Mutex<HashSet<ThreadId>>,
    arrived: Condvar,
    wanted: AtomicUsize,
}

impl HashThreads {
    fn take(&self) -> HashSet<ThreadId> {
        std::mem::take(&mut *self.seen.lock().expect("threads"))
    }
}

impl ScanIoFaultInjector for HashThreads {
    fn error(&self, _path: &str, operation: ScanIoOperation) -> Option<std::io::Error> {
        if operation == ScanIoOperation::Hash {
            let mut seen = self.seen.lock().expect("threads");
            seen.insert(std::thread::current().id());
            self.arrived.notify_all();
            let wanted = self.wanted.load(Ordering::Relaxed);
            drop(
                self.arrived
                    .wait_timeout_while(seen, Duration::from_secs(30), |seen| seen.len() < wanted)
                    .expect("threads"),
            );
        }
        None
    }
}

#[test]
fn only_the_first_scan_uses_the_first_scan_workers() {
    let ws = Scratch::new();
    for name in ["a.md", "b.md", "c.md"] {
        ws.write(name, b"note\n");
    }
    let threads = Arc::new(HashThreads::default());
    let bounds = ScanBounds {
        hash_workers: NonZeroUsize::MIN,
        first_scan_hash_workers: NonZeroUsize::new(3),
        ..ScanBounds::default()
    };
    let scanner = Scanner::new_with_io_faults(bounds, threads.clone()).expect("scanner");

    threads.wanted.store(3, Ordering::Relaxed);
    assert_eq!(scan(&scanner, ws.path()).files.len(), 3);
    assert_eq!(threads.take().len(), 3);

    // Later scans share the one lasting thread. A thread's id is never reused,
    // so another temporary pool would show here. No earlier listing is passed,
    // so every file is hashed again.
    threads.wanted.store(1, Ordering::Relaxed);
    assert_eq!(scan(&scanner, ws.path()).files.len(), 3);
    let second = threads.take();
    assert_eq!(second.len(), 1);
    assert_eq!(scan(&scanner, ws.path()).files.len(), 3);
    assert_eq!(threads.take(), second);
    assert_eq!(scanner.pool().gauge().hashed(), 9);
}
