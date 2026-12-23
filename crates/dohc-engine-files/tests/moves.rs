use crate::common;

use common::Scratch;
use dohc_engine_files::{
    BatchIngestResult, CancellationToken, CaptureError, CaptureOp, CaptureSink, IngestOutcome,
    IngestReason, MoveOutcome, MovePair, ReconcileController, ReconcilePlan, ReconcileRun,
    RespelledRetire, Respelling, RetireOutcome, ScanBounds, Scanner, apply_reconcile_plan,
    apply_then_ack, move_apart,
};
use dohc_engine_storage::NoFaults;
use std::time::{Duration, SystemTime};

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
    batches: bool,
    respellings_wait: bool,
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
        Ok(IngestOutcome::Captured {
            size,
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
        if self.respellings_wait {
            Ok(RespelledRetire::Waits)
        } else {
            Ok(RespelledRetire::Retired)
        }
    }

    fn move_seen(&mut self, pair: &MovePair) -> MoveOutcome {
        if !self.records_moves {
            return move_apart(self, pair);
        }
        self.calls
            .push(format!("move {} to {}", pair.from, pair.to));
        MoveOutcome {
            to: Ok(IngestOutcome::Captured {
                size: pair.size,
                sha256: pair.sha256.clone(),
            }),
            from: Ok(RetireOutcome::Retired),
        }
    }

    fn ingest_batch(&mut self, ops: &[CaptureOp]) -> Option<BatchIngestResult> {
        if !self.batches {
            return None;
        }
        let paths: Vec<&str> = ops.iter().map(CaptureOp::path).collect();
        self.calls.push(format!("batch {}", paths.join(", ")));
        Some(BatchIngestResult::Committed(
            ops.iter()
                .map(|op| match op {
                    CaptureOp::Ingest { size, sha256, .. } => Ok(IngestOutcome::Captured {
                        size: *size,
                        sha256: sha256.clone(),
                    }),
                    CaptureOp::Retire { .. } => unreachable!("a batch of ingests"),
                })
                .collect(),
        ))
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

/// `a.md` to `z.md`: the old path's retire sorts before every add, and still
/// runs with its move. A batch of new files stops before the move.
#[test]
fn a_move_whose_old_path_sorts_first_runs_at_its_new_path() {
    let mut workspace = Workspace::new(&["a.md", "keep.md"]);
    workspace.scratch.rename("a.md", "z.md");
    workspace.scratch.write("b.md", b"new");
    workspace.scratch.write("c.md", b"new too");

    let plan = workspace.plan();
    assert_eq!(moves(&plan), [("z.md", "a.md")]);
    assert_eq!(
        steps(&plan),
        ["ingest b.md", "ingest c.md", "ingest z.md", "retire a.md"]
    );
    let mut sink = Sink {
        records_moves: true,
        batches: true,
        ..Sink::default()
    };
    workspace.apply(&plan, &mut sink);
    assert_eq!(sink.calls, ["batch b.md, c.md", "move a.md to z.md"]);
    assert!(workspace.plan().ops.is_empty(), "every path settled");
}

/// A move whose new path waits for another spelling of it to retire waits
/// whole: its old path is not retired alone. Pairing never plans this, as it
/// pairs no path with another spelling, so the plan is put together by hand.
#[test]
fn a_move_behind_a_waiting_respelling_waits_whole() {
    let mut workspace = Workspace::new(&["a.md"]);
    workspace.scratch.rename("a.md", "z.md");
    let mut plan = workspace.plan();
    assert_eq!(moves(&plan), [("z.md", "a.md")]);
    plan.ops.insert(
        0,
        CaptureOp::Retire {
            path: "Z.md".to_owned(),
        },
    );
    plan.respelled_retires.insert(
        "Z.md".to_owned(),
        Respelling {
            path: "z.md".to_owned(),
            sha256: "seen".to_owned(),
            seen_sha256: None,
        },
    );
    let mut sink = Sink {
        records_moves: true,
        respellings_wait: true,
        ..Sink::default()
    };
    let result = apply_reconcile_plan(&plan, &mut sink, &NoFaults);
    assert_eq!(sink.calls, ["retire respelled Z.md"]);
    let mut failed = result.failed_applies.clone();
    failed.sort();
    assert_eq!(failed, ["Z.md", "a.md", "z.md"]);
}

/// A file renamed only in case carries what capture last saw under its old
/// name, unless two old names reach it, as one of them alone is not the file.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_carries_what_capture_last_saw() {
    use dohc_engine_files::{ManifestEntry, ScanGeneration, ScanManifest};
    use dohc_engine_storage::hex_sha256;

    let mut workspace = Workspace::new(&["a.md"]);
    workspace.scratch.rename("a.md", "A.md");
    workspace.scratch.write("A.md", b"edited");
    let mut plan = workspace.plan();
    let to = Respelling {
        path: "A.md".to_owned(),
        sha256: hex_sha256(b"edited"),
        seen_sha256: Some(hex_sha256(b"a.md")),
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
