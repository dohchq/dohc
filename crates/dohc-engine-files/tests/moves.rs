use crate::common;

use common::Scratch;
use dohc_engine_files::{
    CancellationToken, CaptureError, CaptureOp, CaptureSink, IngestOutcome, IngestReason,
    MAX_CAPTURE_BINARY_BYTES, MAX_CAPTURE_SECRET_BYTES, ManifestEntry, MoveOutcome, MovePair,
    ReconcileController, ReconcilePlan, ReconcileRun, RespelledRetire, Respelling, RetireOutcome,
    ScanBounds, ScanGeneration, ScanIoFaultInjector, ScanIoOperation, ScanManifest, Scanner,
    apply_then_ack, move_apart,
};
use dohc_engine_storage::NoFaults;
use std::collections::BTreeSet;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime};

const MAX_SCAN_BYTES: u64 = 64 * 1024 * 1024;

/// A tracked workspace whose files were last written a minute ago, so
/// capture keeps each one's mtime and identity.
struct Workspace {
    scratch: Scratch,
    scanner: Scanner,
    controller: ReconcileController,
}

impl Workspace {
    fn new(files: &[&str]) -> Self {
        let scratch = Scratch::new();
        let written = SystemTime::now() - Duration::from_secs(60);
        for path in files {
            scratch.write(path, path.as_bytes());
            scratch.set_mtime(path, written);
        }
        let mut workspace = Self {
            scratch,
            scanner: Scanner::new(ScanBounds::default()).expect("scanner"),
            controller: ReconcileController::new(),
        };
        let first = workspace.plan();
        workspace.apply(&first, &mut Sink::default());
        workspace
    }

    fn plan(&mut self) -> ReconcilePlan {
        match self
            .controller
            .reconcile(
                &self.scanner,
                self.scratch.path(),
                &CancellationToken::new(),
            )
            .expect("reconcile")
        {
            ReconcileRun::Completed(plan) => *plan,
            other => panic!("expected a plan, got {other:?}"),
        }
    }

    fn apply(&mut self, plan: &ReconcilePlan, sink: &mut Sink) {
        let result = apply_then_ack(&mut self.controller, plan, sink, &NoFaults).expect("apply");
        assert!(result.failed_applies.is_empty(), "{result:?}");
    }
}

/// Records what capture asked of it. A sink that cannot record a move
/// applies it as an add and a delete.
#[derive(Default)]
struct Sink {
    calls: Vec<String>,
    records_moves: bool,
    /// How much longer each file is once this reads it.
    grown_by: u64,
    /// A file that is no longer there once this reads it.
    gone: Option<&'static str>,
}

impl CaptureSink for Sink {
    fn ingest(
        &mut self,
        path: &str,
        size: u64,
        sha256: &str,
        _media_type: &str,
        _reason: IngestReason,
    ) -> Result<IngestOutcome, CaptureError> {
        self.calls.push(format!("ingest {path}"));
        if self.gone == Some(path) {
            return Err(CaptureError {
                reason: "read failed",
            });
        }
        Ok(IngestOutcome::Captured {
            size: size + self.grown_by,
            sha256: sha256.to_owned(),
        })
    }

    fn retire(&mut self, path: &str) -> Result<RetireOutcome, CaptureError> {
        self.calls.push(format!("retire {path}"));
        Ok(RetireOutcome::Retired)
    }

    fn retire_respelled(
        &mut self,
        path: &str,
        _to: &Respelling,
    ) -> Result<RespelledRetire, CaptureError> {
        self.calls.push(format!("retire respelled {path}"));
        Ok(RespelledRetire::Retired)
    }

    fn move_seen(&mut self, pair: &MovePair) -> MoveOutcome {
        if !self.records_moves {
            return move_apart(self, pair);
        }
        self.calls
            .push(format!("move {} to {}", pair.from, pair.to));
        MoveOutcome {
            to: Ok(if self.gone == Some(pair.to.as_str()) {
                IngestOutcome::MovedUnread { size: pair.size }
            } else {
                IngestOutcome::Captured {
                    size: pair.size,
                    sha256: pair.sha256.clone(),
                }
            }),
            from: Ok(RetireOutcome::Retired),
        }
    }
}

fn steps(plan: &ReconcilePlan) -> Vec<String> {
    plan.ops
        .iter()
        .map(|op| match op {
            CaptureOp::Ingest { path, .. } => format!("ingest {path}"),
            CaptureOp::Retire { path } => format!("retire {path}"),
        })
        .collect()
}

fn moves(plan: &ReconcilePlan) -> Vec<(&str, &str)> {
    plan.moves
        .iter()
        .map(|(to, from)| (to.as_str(), from.as_str()))
        .collect()
}

/// A folder moved and a file renamed outside dohc pair each file with its
/// old path. Each move runs where its new path sorts, with its old path's
/// retire right after it, and settles both.
#[test]
fn a_moved_folder_and_a_renamed_file_pair_each_file_with_its_old_path() {
    let mut workspace = Workspace::new(&["notes/plan.md", "notes/todo.md", "solo.md", "keep.md"]);
    workspace
        .scratch
        .rename("notes/plan.md", "archive/notes/plan.md");
    workspace
        .scratch
        .rename("notes/todo.md", "archive/notes/todo.md");
    workspace.scratch.rename("solo.md", "solo-renamed.md");

    let plan = workspace.plan();
    assert_eq!(
        moves(&plan),
        [
            ("archive/notes/plan.md", "notes/plan.md"),
            ("archive/notes/todo.md", "notes/todo.md"),
            ("solo-renamed.md", "solo.md"),
        ]
    );
    assert_eq!(
        steps(&plan),
        [
            "ingest archive/notes/plan.md",
            "retire notes/plan.md",
            "ingest archive/notes/todo.md",
            "retire notes/todo.md",
            "ingest solo-renamed.md",
            "retire solo.md",
        ]
    );
    let mut sink = Sink {
        records_moves: true,
        ..Sink::default()
    };
    workspace.apply(&plan, &mut sink);
    assert_eq!(
        sink.calls,
        [
            "move notes/plan.md to archive/notes/plan.md",
            "move notes/todo.md to archive/notes/todo.md",
            "move solo.md to solo-renamed.md",
        ]
    );
    assert!(workspace.plan().ops.is_empty(), "both paths settled");
}

/// A file renamed only in case carries what capture last saw under its old
/// name, unless two old names reach it, as one of them alone is not the file.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_carries_what_capture_last_saw() {
    use dohc_engine_storage::hex_sha256;

    let mut workspace = Workspace::new(&["a.md"]);
    workspace.scratch.rename("a.md", "A.md");
    workspace.scratch.write("A.md", b"edited");
    let mut plan = workspace.plan();
    let to = Respelling {
        path: "A.md".to_owned(),
        sha256: hex_sha256(b"edited"),
        seen_sha256: Some(hex_sha256(b"a.md")),
        seen_outgrown: false,
    };
    assert_eq!(
        plan.respelled_retires.remove("a.md"),
        Some(to.clone()),
        "one old name"
    );

    let scratch = Scratch::new();
    scratch.write("Ab.md", b"edited");
    let seen = |path: &str| {
        let entry = ManifestEntry {
            size: 1,
            sha256: hex_sha256(path.as_bytes()),
            mtime_ms: 1,
            file_identity: None,
        };
        (path.to_owned(), entry)
    };
    workspace.scratch = scratch;
    workspace.controller = ReconcileController::rehydrated(
        ScanManifest::from_entries([seen("ab.md"), seen("AB.md")]),
        ScanGeneration(0),
    );
    let both: Vec<_> = workspace.plan().respelled_retires.into_values().collect();
    let to = Respelling {
        path: "Ab.md".to_owned(),
        seen_sha256: None,
        ..to
    };
    assert_eq!(both, [to.clone(), to], "two old names");
}

/// A sink that cannot record the move adds the new path and then deletes
/// the old one, and both settle as they would without the pair.
#[test]
fn a_move_the_sink_cannot_record_adds_then_deletes() {
    let mut workspace = Workspace::new(&["a.md"]);
    workspace.scratch.rename("a.md", "z.md");

    let plan = workspace.plan();
    assert_eq!(moves(&plan), [("z.md", "a.md")]);
    let mut sink = Sink::default();
    workspace.apply(&plan, &mut sink);
    assert_eq!(sink.calls, ["ingest z.md", "retire a.md"]);
    assert!(workspace.plan().ops.is_empty(), "both paths settled");
}

/// A copy, a file edited as it moved, a file with a second name and a file
/// written moments ago are not moves.
#[test]
fn a_copy_an_edit_a_second_name_or_a_fresh_file_is_no_move() {
    let mut copied = Workspace::new(&["a.md"]);
    std::fs::copy(
        copied.scratch.path().join("a.md"),
        copied.scratch.path().join("b.md"),
    )
    .expect("copy");
    assert_eq!(moves(&copied.plan()), [], "a copy");

    let mut edited = Workspace::new(&["a.md"]);
    edited.scratch.rename("a.md", "b.md");
    let mtime = edited.scratch.mtime("b.md");
    edited.scratch.write("b.md", b"edited");
    edited.scratch.set_mtime("b.md", mtime);
    assert_eq!(moves(&edited.plan()), [], "an edit as it moved");

    let mut linked = Workspace::new(&["a.md"]);
    let root = linked.scratch.path().to_path_buf();
    std::fs::hard_link(root.join("a.md"), root.join("b.md")).expect("link");
    std::fs::rename(root.join("a.md"), root.join("c.md")).expect("rename");
    assert_eq!(moves(&linked.plan()), [], "a file with two new names");

    let mut fresh = Workspace::new(&[]);
    fresh.scratch.write("a.md", b"fresh");
    let first = fresh.plan();
    fresh.apply(&first, &mut Sink::default());
    fresh.scratch.rename("a.md", "b.md");
    assert_eq!(moves(&fresh.plan()), [], "a file written moments ago");
}

/// A file past the size History keeps is followed to its new name whatever its
/// bytes, even straight after it grew, past the size a scan reads, or as a
/// protected file. The older version History has would otherwise be deleted.
#[test]
fn a_file_too_large_for_history_is_a_move_whatever_its_bytes() {
    let large = MAX_CAPTURE_BINARY_BYTES + 1;
    for (from, to, size) in [
        ("film.mov", "clip.mov", large),
        ("film.mov", "clip.mov", MAX_SCAN_BYTES + 1),
        ("film.mov", "film.mov~", large),
        (".env", "prod.env", MAX_CAPTURE_SECRET_BYTES + 1),
    ] {
        let mut workspace = Workspace::new(&[from, "keep.md"]);
        workspace.scratch.rename(from, to);
        std::fs::File::options()
            .write(true)
            .open(workspace.scratch.path().join(to))
            .and_then(|file| file.set_len(size))
            .expect("grow");
        let plan = workspace.plan();
        assert_eq!(moves(&plan), [(to, from)], "{to} at {size} bytes");
        let mut sink = Sink {
            records_moves: true,
            ..Sink::default()
        };
        workspace.apply(&plan, &mut sink);
        assert_eq!(sink.calls, [format!("move {from} to {to}")]);

        // It is followed from there too.
        workspace.scratch.remove(to);
        assert_eq!(steps(&workspace.plan()), [format!("retire {to}")]);
    }

    for (from, to) in [("film.mov", ".env"), (".env", "film.mov")] {
        let mut workspace = Workspace::new(&[from]);
        workspace.scratch.rename(from, to);
        workspace.scratch.write(to, &vec![b'a'; large as usize]);
        assert_eq!(moves(&workspace.plan()), [], "{from} to {to}");
    }
}

/// Another file replaced one with a file too large to scan. What the scan knew
/// of the old one says nothing about the new one, so once that fits again it is
/// read, even at the old size and time.
#[test]
fn a_file_replaced_by_one_too_large_to_scan_is_read_once_it_fits() {
    let mut workspace = Workspace::new(&["film.mov"]);
    let path = |name: &str| workspace.scratch.path().join(name);
    let seen = std::fs::metadata(path("film.mov"))
        .and_then(|file| file.modified())
        .expect("mtime");
    std::fs::File::create(path("new.mov"))
        .and_then(|file| file.set_len(MAX_SCAN_BYTES + 1))
        .expect("a large file");
    workspace.scratch.rename("new.mov", "film.mov");
    let plan = workspace.plan();
    assert_eq!(steps(&plan), [] as [String; 0]);
    workspace.apply(&plan, &mut Sink::default());

    workspace.scratch.write("film.mov", b"FILM.MOV");
    workspace.scratch.set_mtime("film.mov", seen);
    assert_eq!(steps(&workspace.plan()), ["ingest film.mov"]);
}

/// dohc closed right after a file grew too large. Which file it is stays known,
/// so a rename while dohc is closed is still a move.
#[test]
fn a_file_that_just_grew_too_large_is_known_by_its_identity() {
    for size in [MAX_CAPTURE_BINARY_BYTES + 1, MAX_SCAN_BYTES + 1] {
        let mut workspace = Workspace::new(&["film.mov"]);
        std::fs::File::options()
            .write(true)
            .open(workspace.scratch.path().join("film.mov"))
            .and_then(|file| file.set_len(size))
            .expect("grow");
        let plan = workspace.plan();
        workspace.apply(&plan, &mut Sink::default());
        let known: BTreeSet<_> = workspace
            .controller
            .stat_hints()
            .into_iter()
            .chain(workspace.controller.unread_file_ids())
            .map(|entry| (entry.path, entry.file_identity.is_some()))
            .collect();
        assert_eq!(
            known,
            BTreeSet::from([("film.mov".to_owned(), true)]),
            "at {size} bytes"
        );
    }

    let mut small = Workspace::new(&["a.md"]);
    small.scratch.write("a.md", b"edited");
    let plan = small.plan();
    small.apply(&plan, &mut Sink::default());
    assert_eq!(small.controller.unread_file_ids().len(), 0);
}

/// A program still writes a large file while capture reads it, and then gives
/// it another name.
#[test]
fn a_large_file_still_being_written_is_a_move() {
    let size = MAX_CAPTURE_BINARY_BYTES + 1;
    // While the scan reads it, which leaves it without a time, or after.
    for (untimed, grown_by) in [(true, 0), (false, 1), (true, 1)] {
        let mut workspace = Workspace::new(&["film.mov"]);
        std::fs::File::options()
            .write(true)
            .open(workspace.scratch.path().join("film.mov"))
            .and_then(|file| file.set_len(size))
            .expect("grow");
        if untimed {
            workspace
                .scratch
                .set_mtime("film.mov", SystemTime::UNIX_EPOCH);
        }
        let plan = workspace.plan();
        assert_eq!(steps(&plan), ["ingest film.mov"]);
        let mut sink = Sink {
            grown_by,
            ..Sink::default()
        };
        workspace.apply(&plan, &mut sink);
        if grown_by == 0 {
            // Another scan finds nothing new.
            let plan = workspace.plan();
            assert_eq!(steps(&plan), [] as [String; 0]);
            workspace.apply(&plan, &mut Sink::default());
        }
        workspace.scratch.rename("film.mov", "clip.mov");
        assert_eq!(
            moves(&workspace.plan()),
            [("clip.mov", "film.mov")],
            "untimed {untimed}, grown by {grown_by}"
        );
    }
}

/// Renames `sub/film.mov` to `clip.mov` once scan number `scan` gets to `path`
/// with `during`.
struct RenamesFilm {
    root: std::path::PathBuf,
    scans: AtomicUsize,
    scan: usize,
    during: ScanIoOperation,
    path: &'static str,
    /// Whether scans before that one can't read the film.
    locked: bool,
}

impl ScanIoFaultInjector for RenamesFilm {
    fn error(&self, path: &str, operation: ScanIoOperation) -> Option<std::io::Error> {
        if path.is_empty() && operation == ScanIoOperation::ReadDir {
            self.scans.fetch_add(1, Ordering::SeqCst);
        }
        if (self.scans.load(Ordering::SeqCst), operation, path)
            == (self.scan, self.during, self.path)
        {
            std::fs::rename(self.root.join("sub/film.mov"), self.root.join("clip.mov"))
                .expect("rename");
        }
        let locked = self.locked
            && self.scans.load(Ordering::SeqCst) < self.scan
            && (operation, path) == (ScanIoOperation::Metadata, "sub/film.mov");
        locked.then(|| std::io::ErrorKind::PermissionDenied.into())
    }
}

fn rename_film(
    workspace: &mut Workspace,
    scan: usize,
    during: ScanIoOperation,
    path: &'static str,
) {
    let renames = RenamesFilm {
        root: workspace.scratch.path().to_path_buf(),
        scans: AtomicUsize::new(0),
        scan,
        during,
        path,
        locked: false,
    };
    workspace.scanner =
        Scanner::new_with_io_faults(ScanBounds::default(), Arc::new(renames)).expect("scanner");
}

/// Make tracked files as large as `size`, which each scan reads again.
fn grow(workspace: &Workspace, paths: &[&str], size: u64) {
    for path in paths {
        std::fs::File::options()
            .write(true)
            .open(workspace.scratch.path().join(path))
            .and_then(|file| file.set_len(size))
            .expect("grow");
        workspace.scratch.set_mtime(path, SystemTime::UNIX_EPOCH);
    }
}

/// A large file gets another name while a scan runs: after the scan read it, or
/// before that, from a folder the scan has yet to list to one it has listed.
#[test]
fn a_large_file_renamed_while_a_scan_runs_is_a_move() {
    use ScanIoOperation::{Hash, ReadDir};
    let found = [
        (Hash, "sub/film.mov", MAX_CAPTURE_BINARY_BYTES + 1, false),
        (Hash, "sub/film.mov", MAX_CAPTURE_BINARY_BYTES + 1, true),
        (ReadDir, "sub", MAX_CAPTURE_BINARY_BYTES + 1, true),
        (ReadDir, "sub", MAX_SCAN_BYTES + 1, true),
    ]
    .map(|(during, path, size, seen)| {
        let mut workspace = Workspace::new(&["sub/film.mov"]);
        grow(&workspace, &["sub/film.mov"], size);
        if seen {
            let plan = workspace.plan();
            workspace.apply(&plan, &mut Sink::default());
        }
        rename_film(&mut workspace, 1, during, path);
        let mut plan = workspace.plan();
        if during == Hash {
            let ingested: &[&str] = if seen { &[] } else { &["ingest sub/film.mov"] };
            assert_eq!(steps(&plan), ingested);
            workspace.apply(&plan, &mut Sink::default());
            plan = workspace.plan();
        }
        moves(&plan) == [("clip.mov", "sub/film.mov")]
    });
    assert_eq!(found, [true; 4]);
}

/// A large file replaced a tracked one, and had another name by the time capture
/// read it. The next scan looks for the file the last one saw.
#[test]
fn a_large_file_capture_missed_is_followed_by_the_identity_the_scan_saw() {
    let mut workspace = Workspace::new(&["film.mov", "new.mov"]);
    grow(&workspace, &["new.mov"], MAX_CAPTURE_BINARY_BYTES + 1);
    std::fs::remove_file(workspace.scratch.path().join("film.mov")).expect("replace");
    workspace.scratch.rename("new.mov", "film.mov");
    let plan = workspace.plan();
    workspace.scratch.rename("film.mov", "clip.mov");
    let mut sink = Sink {
        gone: Some("film.mov"),
        ..Sink::default()
    };
    let result =
        apply_then_ack(&mut workspace.controller, &plan, &mut sink, &NoFaults).expect("apply");
    assert_eq!(result.failed_applies, ["film.mov"]);
    assert!(workspace.controller.is_dirty());
    assert_eq!(moves(&workspace.plan()), [("clip.mov", "film.mov")]);
}

/// A deletion is planned once two looks miss the file. One that only the second
/// look missed waits for the next reconcile, also when the first look was the
/// first to see it large.
#[test]
fn a_large_file_counts_as_deleted_once_two_looks_miss_it() {
    for seen in [true, false] {
        let mut workspace = Workspace::new(&["gone.mov", "sub/film.mov"]);
        let size = MAX_CAPTURE_BINARY_BYTES + 1;
        grow(&workspace, &["gone.mov"], size);
        if seen {
            grow(&workspace, &["sub/film.mov"], size);
        }
        let plan = workspace.plan();
        workspace.apply(&plan, &mut Sink::default());
        grow(&workspace, &["sub/film.mov"], size);
        std::fs::remove_file(workspace.scratch.path().join("gone.mov")).expect("delete");
        rename_film(&mut workspace, 2, ScanIoOperation::ReadDir, "sub");
        let plan = workspace.plan();
        assert_eq!(steps(&plan), ["retire gone.mov"], "seen {seen}");
        assert_eq!(plan.unconfirmed_removed, ["sub/film.mov"], "seen {seen}");
        assert!(plan.degraded);
        workspace.apply(&plan, &mut Sink::default());
        assert!(workspace.controller.is_dirty());
        let plan = workspace.plan();
        assert_eq!(steps(&plan), ["ingest clip.mov", "retire sub/film.mov"]);
        assert_eq!(moves(&plan), [("clip.mov", "sub/film.mov")]);
    }
}

/// A new controller, as after dohc opens or for a version switch, knows only the
/// size History has. Until a scan has read everything, it counts no missing file
/// as small.
#[test]
fn a_new_controller_follows_a_large_file_renamed_before_a_scan_read_everything() {
    for locked in [false, true] {
        let mut workspace = Workspace::new(&["sub/film.mov"]);
        grow(&workspace, &["sub/film.mov"], MAX_SCAN_BYTES + 1);
        let known = workspace.controller.stat_hints().into_iter().map(|file| {
            let entry = ManifestEntry {
                size: file.size,
                sha256: file.sha256,
                mtime_ms: file.mtime_ms,
                file_identity: file.file_identity,
            };
            (file.path, entry)
        });
        workspace.controller = ReconcileController::rehydrated(
            ScanManifest::from_entries(known),
            ScanGeneration::default(),
        );
        let renames = RenamesFilm {
            root: workspace.scratch.path().to_path_buf(),
            scans: AtomicUsize::new(0),
            scan: if locked { 2 } else { 1 },
            during: ScanIoOperation::ReadDir,
            path: "sub",
            locked,
        };
        workspace.scanner =
            Scanner::new_with_io_faults(ScanBounds::default(), Arc::new(renames)).expect("scanner");
        if locked {
            let plan = workspace.plan();
            assert!(plan.degraded && plan.ops.is_empty());
            workspace.apply(&plan, &mut Sink::default());
        }
        assert_eq!(moves(&workspace.plan()), [("clip.mov", "sub/film.mov")]);
    }
}

/// History has the new name, and the file left it before capture read it there.
/// What becomes of the file still reaches the version under that name.
#[test]
fn a_large_file_that_leaves_its_new_name_at_once_is_still_followed() {
    for renamed_again in [false, true] {
        let mut workspace = Workspace::new(&["film.mov"]);
        grow(&workspace, &["film.mov"], MAX_CAPTURE_BINARY_BYTES + 1);
        let plan = workspace.plan();
        workspace.apply(&plan, &mut Sink::default());
        workspace.scratch.rename("film.mov", "clip.mov");
        let plan = workspace.plan();
        assert_eq!(moves(&plan), [("clip.mov", "film.mov")]);
        if renamed_again {
            workspace.scratch.rename("clip.mov", "last.mov");
        } else {
            std::fs::remove_file(workspace.scratch.path().join("clip.mov")).expect("delete");
        }
        let mut sink = Sink {
            records_moves: true,
            gone: Some("clip.mov"),
            ..Sink::default()
        };
        let result =
            apply_then_ack(&mut workspace.controller, &plan, &mut sink, &NoFaults).expect("apply");
        // A version switch goes ahead only after a run where nothing failed.
        assert_eq!(result.failed_applies, ["clip.mov"]);
        assert!(result.degraded && workspace.controller.is_dirty());
        let plan = workspace.plan();
        if renamed_again {
            assert_eq!(moves(&plan), [("last.mov", "clip.mov")]);
        } else {
            assert_eq!(steps(&plan), ["retire clip.mov"]);
        }
    }
}

/// Capture could record neither the rename nor the new name, only that the old
/// one is gone. The next scan offers the new name again.
#[test]
fn a_new_name_capture_could_not_read_is_offered_again() {
    let mut workspace = Workspace::new(&["a.md"]);
    workspace.scratch.rename("a.md", "b.md");
    let plan = workspace.plan();
    assert_eq!(moves(&plan), [("b.md", "a.md")]);
    let mut sink = Sink {
        gone: Some("b.md"),
        ..Sink::default()
    };
    let result =
        apply_then_ack(&mut workspace.controller, &plan, &mut sink, &NoFaults).expect("apply");
    assert_eq!(result.failed_applies, ["b.md"]);
    assert_eq!(steps(&workspace.plan()), ["ingest b.md"]);
}
