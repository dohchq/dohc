//! Crash-injection matrix for the durable materialization pipeline
//! (`dohc-engine-files::materialize`) and its bounded-retry contract. Each
//! test drives the five-step pipeline,
//! injects a crash (or an external write / transient lock / superseding
//! generation), then proves the recovery contract by reopening the store and
//! replaying — durability is never trusted from the in-process outcome flag.

use dohc_engine_files::{
    AtomicReplacer, DurabilityPolicy, JobOutcome, MaterializeOptions, NoBackoff, Placement,
    ReplaceBackoff, StdReplacer, materialize_secret_one, run_pending_jobs,
};
use dohc_engine_storage::{
    DisplacementSpec, DisplacementState, EngineStore, FaultInjector, FaultPoint, JobStatus,
    MaterializationJobSpec, NoFaults, Preimage, StorageError, enqueue_delete_job, enqueue_job,
    hex_sha256,
};
use dohc_engine_testkit::{ScriptedFaults, scratch::try_make_dir_alias};
use dohc_test_scratch::ScratchDir;
use std::path::{Path, PathBuf};
use std::sync::{
    Mutex,
    atomic::{AtomicBool, AtomicU32, Ordering},
};

struct Scratch {
    root: ScratchDir,
}
impl Scratch {
    fn new(tag: &str) -> Self {
        let root =
            ScratchDir::new_named(&format!("r04-mat-{tag}")).expect("create scratch directory");
        std::fs::create_dir_all(root.join(".dohc").join("engine")).expect("mkdir engine dir");
        Scratch { root }
    }
    fn workspace(&self) -> &Path {
        &self.root
    }
    fn db(&self) -> PathBuf {
        self.root.join(".dohc").join("engine").join("engine.db")
    }
    fn target(&self, rel: &str) -> PathBuf {
        let mut p = self.root.to_path_buf();
        for seg in rel.split('/') {
            p.push(seg);
        }
        p
    }
}
fn remove_dir_alias(path: &Path) {
    #[cfg(unix)]
    std::fs::remove_file(path).expect("remove directory symlink");
    #[cfg(windows)]
    std::fs::remove_dir(path).expect("remove directory junction/symlink");
    #[cfg(not(any(unix, windows)))]
    let _ = path;
}

fn spec(
    id: &str,
    path: &str,
    sha: &str,
    preimage: Preimage,
    generation: i64,
    now: i64,
) -> MaterializationJobSpec {
    MaterializationJobSpec {
        job_id: id.to_owned(),
        workspace_id: "ws".to_owned(),
        target_path: path.to_owned(),
        content_sha256: sha.to_owned(),
        preimage,
        target_generation: generation,
        now_ms: now,
    }
}

/// Put a content blob and enqueue a job for it in one transaction (phase 1).
fn stage_job(store: &mut EngineStore, content: &[u8], job: &MaterializationJobSpec) {
    let sha = store.put_binary_blob(content).expect("blob");
    assert_eq!(sha, job.content_sha256, "spec content sha must match blob");
    store
        .write_with(&NoFaults, |tx| {
            enqueue_job(tx, job)?;
            Ok::<_, StorageError>(())
        })
        .expect("enqueue");
}

#[test]
fn ordinary_write_refuses_symlinked_ancestor_then_recovers_with_real_directory() {
    let sc = Scratch::new("ordinary-write-ancestor");
    let outside = Scratch::new("ordinary-write-outside");
    std::fs::create_dir(sc.target("real")).expect("real parent");
    let alias = sc.target("real/linked");
    if !try_make_dir_alias(outside.workspace(), &alias).expect("create directory alias") {
        eprintln!("skipping: directory alias creation is unavailable");
        return;
    }

    let mut store = EngineStore::open(&sc.db(), 1).expect("open");
    let content = b"must stay contained";
    let job = spec(
        "ordinary-write",
        "real/linked/write.md",
        &hex_sha256(content),
        Preimage::Absent,
        1,
        10,
    );
    stage_job(&mut store, content, &job);
    let unrelated = b"unrelated proceeds";
    let sibling = spec(
        "ordinary-write-sibling",
        "notes/unrelated.md",
        &hex_sha256(unrelated),
        Preimage::Absent,
        2,
        11,
    );
    stage_job(&mut store, unrelated, &sibling);

    // The blocked job stays pending without stalling the batch: the unrelated
    // job in the same run must still materialize.
    let results = run_pending_jobs(
        &store,
        sc.workspace(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::none(),
            replacer: &StdReplacer,
            backoff: &NoBackoff,
            now_ms: 20,
            faults: &NoFaults,
        },
    )
    .expect("a blocked ancestor must not fail the whole run");
    let outcome_of = |id: &str| {
        results
            .iter()
            .find(|result| result.job_id == id)
            .expect("job result")
            .outcome
    };
    assert_eq!(outcome_of("ordinary-write"), JobOutcome::Blocked);
    assert_eq!(outcome_of("ordinary-write-sibling"), JobOutcome::Completed);
    assert_eq!(
        std::fs::read(sc.target("notes/unrelated.md")).unwrap(),
        unrelated
    );
    assert!(!outside.target("write.md").exists());
    assert_eq!(store.pending_materialization_count().expect("pending"), 1);

    remove_dir_alias(&alias);
    std::fs::create_dir(&alias).expect("replace alias with real directory");
    let recovered = run_pending_jobs(
        &store,
        sc.workspace(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::none(),
            replacer: &StdReplacer,
            backoff: &NoBackoff,
            now_ms: 30,
            faults: &NoFaults,
        },
    )
    .expect("pending write must recover after containment is restored");
    assert_eq!(recovered[0].outcome, JobOutcome::Completed);
    assert_eq!(
        std::fs::read(sc.target("real/linked/write.md")).unwrap(),
        content
    );
    assert!(!outside.target("write.md").exists());
}

#[test]
fn crash_after_rename_before_complete_replays_exactly_once() {
    let sc = Scratch::new("after-rename");
    let mut store = EngineStore::open(&sc.db(), 1).expect("open");
    let content = b"renamed-content";
    let job = spec("j1", "a.md", &hex_sha256(content), Preimage::Absent, 1, 10);
    stage_job(&mut store, content, &job);

    let faults = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterRenameBeforeComplete);
    let results = run_pending_jobs(
        &store,
        sc.workspace(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::none(),
            replacer: &StdReplacer,
            backoff: &NoBackoff,
            now_ms: 20,
            faults: faults.as_ref(),
        },
    )
    .expect("run");
    assert!(matches!(results[0].outcome, JobOutcome::Crashed(_)));
    assert_eq!(std::fs::read(sc.target("a.md")).expect("read"), content);
    assert_eq!(store.pending_materialization_count().expect("pending"), 1);

    drop(store);
    let store = EngineStore::open(&sc.db(), 30).expect("reopen");
    let results = run_pending_jobs(
        &store,
        sc.workspace(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::none(),
            replacer: &StdReplacer,
            backoff: &NoBackoff,
            now_ms: 40,
            faults: &NoFaults,
        },
    )
    .expect("replay");
    assert_eq!(results[0].outcome, JobOutcome::AlreadyMaterialized);
    assert_eq!(std::fs::read(sc.target("a.md")).expect("read"), content);
    assert_eq!(store.pending_materialization_count().expect("pending"), 0);
}

#[test]
fn delete_job_syncs_parent_dir_before_marking_complete() {
    let sc = Scratch::new("delete-durable-order");
    let mut store = EngineStore::open(&sc.db(), 1).expect("open");
    let old = b"durably-deleted-content";
    std::fs::write(sc.target("a.md"), old).expect("target");
    let job = spec(
        "j-delete-durable",
        "a.md",
        &hex_sha256(old),
        Preimage::Present(hex_sha256(old)),
        1,
        10,
    );
    let sha = store.put_binary_blob(old).expect("blob");
    assert_eq!(sha, job.content_sha256);
    store
        .write_with(&NoFaults, |tx| {
            enqueue_delete_job(tx, &job)?;
            Ok::<_, StorageError>(())
        })
        .expect("enqueue delete");

    let faults = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterRenameBeforeComplete);
    let first = run_pending_jobs(
        &store,
        sc.workspace(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::per_os(),
            replacer: &StdReplacer,
            backoff: &NoBackoff,
            now_ms: 20,
            faults: faults.as_ref(),
        },
    )
    .expect("delete crash");
    assert!(matches!(first[0].outcome, JobOutcome::Crashed(_)));
    assert!(!sc.target("a.md").exists());
    assert_eq!(store.pending_materialization_count().expect("pending"), 1);

    drop(store);
    let store = EngineStore::open(&sc.db(), 30).expect("reopen");
    let recovered = run_pending_jobs(
        &store,
        sc.workspace(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::per_os(),
            replacer: &StdReplacer,
            backoff: &NoBackoff,
            now_ms: 40,
            faults: &NoFaults,
        },
    )
    .expect("replay");
    assert_eq!(recovered[0].outcome, JobOutcome::AlreadyMaterialized);
    assert!(!sc.target("a.md").exists());
    assert_eq!(
        store
            .load_materialization_job("j-delete-durable")
            .expect("load")
            .expect("job")
            .status,
        JobStatus::Complete
    );
    assert_eq!(store.pending_materialization_count().expect("pending"), 0);
}

// --- bounded atomic-replace retry (env.sharing-violation-transient) ---------

/// A replacer that fails the first `fail_count` attempts with a transient
/// sharing-violation, then delegates to a real rename. Counts every attempt.
struct FlakyReplacer {
    remaining_failures: AtomicU32,
    attempts: AtomicU32,
}
impl FlakyReplacer {
    fn new(fail_count: u32) -> Self {
        FlakyReplacer {
            remaining_failures: AtomicU32::new(fail_count),
            attempts: AtomicU32::new(0),
        }
    }
}
impl FlakyReplacer {
    /// Count the attempt, and fail it while injected failures remain.
    fn fail(&self) -> Option<std::io::Error> {
        self.attempts.fetch_add(1, Ordering::AcqRel);
        self.remaining_failures
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |n| {
                n.checked_sub(1).or(Some(0))
            })
            .is_ok_and(|prev| prev > 0)
            .then(transient_lock_error)
    }
}
impl AtomicReplacer for FlakyReplacer {
    fn displace(&self, target: &Path, displaced: &Path) -> std::io::Result<()> {
        match self.fail() {
            Some(err) => Err(err),
            None => StdReplacer.displace(target, displaced),
        }
    }

    fn place(&self, incoming: &Path, target: &Path) -> std::io::Result<Placement> {
        match self.fail() {
            Some(err) => Err(err),
            None => StdReplacer.place(incoming, target),
        }
    }
}

/// The real transient shape per platform: a Windows AV/indexer handle
/// surfaces ERROR_SHARING_VIOLATION; POSIX has no sharing violations, so its
/// retryable class is EACCES-shaped. A fake injecting the ambiguous
/// PermissionDenied kind on Windows would certify a classification the real
/// error never takes.
fn transient_lock_error() -> std::io::Error {
    if cfg!(windows) {
        std::io::Error::from_raw_os_error(32)
    } else {
        std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "injected transient permission denial",
        )
    }
}

struct NonTransientFailingReplacer;

impl AtomicReplacer for NonTransientFailingReplacer {
    fn try_replace_secret(
        &self,
        _from: &Path,
        _to: &Path,
        _pinned_replace: &mut dyn FnMut() -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        Err(std::io::Error::other("injected non-transient failure"))
    }
}

#[test]
fn secret_non_transient_replace_error_removes_plaintext_temp() {
    let sc = Scratch::new("secret-temp-cleanup");
    let mut store = EngineStore::open(&sc.db(), 1).expect("open");
    let staged = b"encrypted-placeholder";
    let spec = spec(
        "secret-temp-cleanup",
        ".env",
        &hex_sha256(staged),
        Preimage::Absent,
        1,
        10,
    );
    stage_job(&mut store, staged, &spec);
    let job = store
        .load_materialization_job("secret-temp-cleanup")
        .expect("load")
        .expect("job");

    materialize_secret_one(
        &store,
        sc.workspace(),
        &job,
        b"SECRET=plaintext",
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::none(),
            replacer: &NonTransientFailingReplacer,
            backoff: &NoBackoff,
            now_ms: 20,
            faults: &NoFaults,
        },
    )
    .expect_err("replace must fail");

    let leftovers = std::fs::read_dir(sc.workspace())
        .expect("workspace entries")
        .filter_map(Result::ok)
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with(".dohc-write-"))
        .collect::<Vec<_>>();
    assert!(
        leftovers.is_empty(),
        "plaintext temps remain: {leftovers:?}"
    );
    assert_eq!(
        store
            .load_materialization_job("secret-temp-cleanup")
            .expect("load")
            .expect("job")
            .status,
        JobStatus::Pending
    );
}

/// Records which failed-attempt numbers the pipeline asked us to back off on, so
/// a test can assert the retry schedule is actually wired (no real sleep).
#[derive(Default)]
struct RecordingBackoff {
    calls: Mutex<Vec<u32>>,
}
impl ReplaceBackoff for RecordingBackoff {
    fn wait_before_retry(&self, failed_attempt: u32) {
        self.calls.lock().unwrap().push(failed_attempt);
    }
}

#[test]
fn bounded_retry_fails_closed_at_the_cap_and_leaves_job_pending() {
    let sc = Scratch::new("retry-exhaust");
    let mut store = EngineStore::open(&sc.db(), 1).expect("open");
    let content = b"stuck";
    let job = spec("j1", "a.md", &hex_sha256(content), Preimage::Absent, 1, 10);
    stage_job(&mut store, content, &job);

    // 5 (>= cap) transient failures ⇒ fail closed after exactly 5 attempts; the
    // final (5th) failure returns immediately without backing off.
    let replacer = FlakyReplacer::new(5);
    let backoff = RecordingBackoff::default();
    let err = run_pending_jobs(
        &store,
        sc.workspace(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::none(),
            replacer: &replacer,
            backoff: &backoff,
            now_ms: 20,
            faults: &NoFaults,
        },
    )
    .unwrap_err();
    // The terminal error says what the code says: on Windows the
    // injected failure is a real sharing violation, so exhaustion keeps the
    // retryable file-locked contract; on POSIX the persistent EACCES is
    // terminal io — there is no lock to poll.
    #[cfg(windows)]
    assert_eq!(err.code(), "file-locked");
    #[cfg(not(windows))]
    assert_eq!(err.code(), "materialize-io");
    assert_eq!(
        replacer.attempts.load(Ordering::Acquire),
        5,
        "exactly 5 attempts"
    );
    assert_eq!(
        *backoff.calls.lock().unwrap(),
        vec![1, 2, 3, 4],
        "backoff on attempts 1-4 only"
    );
    assert!(!sc.target("a.md").exists());
    assert_eq!(store.pending_materialization_count().expect("pending"), 1);
}

// --- displace, then place: bytes another program wrote are never destroyed ---

const PREIMAGE: &[u8] = b"preimage the engine already has";
const OURS: &[u8] = b"content the job writes";
const OUTSIDE: &[u8] = b"bytes another program wrote after the check";
fn drain(
    store: &EngineStore,
    sc: &Scratch,
    replacer: &dyn AtomicReplacer,
    faults: &dyn FaultInjector,
) -> Vec<JobOutcome> {
    run_pending_jobs(
        store,
        sc.workspace(),
        &MaterializeOptions {
            holds: None,
            policy: DurabilityPolicy::none(),
            replacer,
            backoff: &NoBackoff,
            now_ms: 20,
            faults,
        },
    )
    .expect("run")
    .into_iter()
    .map(|result| result.outcome)
    .collect()
}

/// Stage an overwrite of `a.md`. Its disk bytes are the job's preimage, and
/// the store holds them, as it holds any head it wrote.
fn stage_overwrite(sc: &Scratch, store: &mut EngineStore) {
    std::fs::write(sc.target("a.md"), PREIMAGE).expect("preimage on disk");
    store.put_binary_blob(PREIMAGE).expect("preimage blob");
    let job = spec(
        "j1",
        "a.md",
        &hex_sha256(OURS),
        Preimage::Present(hex_sha256(PREIMAGE)),
        1,
        10,
    );
    stage_job(store, OURS, &job);
}

fn stage_delete(sc: &Scratch, store: &mut EngineStore) {
    std::fs::write(sc.target("a.md"), PREIMAGE).expect("preimage on disk");
    let job = spec(
        "j1",
        "a.md",
        &hex_sha256(PREIMAGE),
        Preimage::Present(hex_sha256(PREIMAGE)),
        1,
        10,
    );
    store.put_binary_blob(PREIMAGE).expect("blob");
    store
        .write_with(&NoFaults, |tx| {
            enqueue_delete_job(tx, &job)?;
            Ok::<_, StorageError>(())
        })
        .expect("enqueue delete");
}

const STAGING: &str = ".dohc/engine/displaced";

/// The workspace-relative path of a staged file.
fn staged(name: &str) -> String {
    format!("{STAGING}/{name}")
}

/// Every staged file, as workspace-relative paths.
fn displaced_files(sc: &Scratch) -> Vec<String> {
    match std::fs::read_dir(sc.target(STAGING)) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        entries => entries
            .expect("staging entries")
            .filter_map(Result::ok)
            .map(|entry| staged(&entry.file_name().to_string_lossy()))
            .collect(),
    }
}

/// A move into staging, as the paths a replacer sees.
fn is_staged(path: &Path) -> bool {
    path.parent().is_some_and(|dir| dir.ends_with("displaced"))
}

fn job_status(store: &EngineStore) -> JobStatus {
    store
        .load_materialization_job("j1")
        .expect("load")
        .expect("job")
        .status
}

fn read(sc: &Scratch, rel: &str) -> Option<Vec<u8>> {
    std::fs::read(sc.target(rel)).ok()
}

/// Every remaining staged original has a retained row; no unknown copy remains.
fn assert_nothing_displaced(sc: &Scratch, store: &EngineStore) {
    let mut expected: Vec<String> = Vec::new();
    #[cfg(unix)]
    for row in store.retained_displacements_after(0).expect("retained") {
        assert!(sc.workspace().join(&row.source_path).exists());
        assert!(
            store.holds_content(&row.digest).unwrap(),
            "known baseline is recoverable"
        );
        expected.push(staged(row.source_path.rsplit('/').next().unwrap()));
    }
    expected.sort();
    let mut actual = displaced_files(sc);
    actual.sort();
    assert_eq!(actual, expected);
    assert!(
        store
            .list_unsettled_displacements()
            .expect("unsettled")
            .is_empty()
    );
    assert!(
        store
            .list_kept_displacements("ws")
            .expect("kept")
            .is_empty()
    );
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RenameStep {
    Displace,
    Place,
}

type Race = Box<dyn Fn() + Send + Sync>;

/// Lets other programs act once each, the moment before the named rename
/// runs for the first time.
struct RaceBefore {
    races: Vec<(RenameStep, Race, AtomicBool)>,
}

impl RaceBefore {
    fn new(step: RenameStep, race: impl Fn() + Send + Sync + 'static) -> Self {
        RaceBefore {
            races: vec![(step, Box::new(race), AtomicBool::new(false))],
        }
    }

    fn arrive(&self, step: RenameStep) {
        for (at, race, fired) in &self.races {
            if *at == step && !fired.swap(true, Ordering::SeqCst) {
                race();
                return;
            }
        }
    }
}

impl AtomicReplacer for RaceBefore {
    fn displace(&self, target: &Path, displaced: &Path) -> std::io::Result<()> {
        self.arrive(RenameStep::Displace);
        StdReplacer.displace(target, displaced)
    }

    fn place(&self, incoming: &Path, target: &Path) -> std::io::Result<Placement> {
        self.arrive(RenameStep::Place);
        StdReplacer.place(incoming, target)
    }
}

#[test]
fn a_notes_text_staged_before_a_crash_stays_kept_whether_or_not_its_file_is_there() {
    for deleted in [false, true] {
        let sc = Scratch::new(&format!("note-kept-recover-{deleted}"));
        {
            let mut store = EngineStore::open(&sc.db(), 1).expect("open");
            store.put_binary_blob(PREIMAGE).expect("preimage blob");
            let job = spec(
                "ydoc-mat_m1",
                "a.md",
                &hex_sha256(OURS),
                Preimage::Present(hex_sha256(PREIMAGE)),
                1,
                10,
            );
            stage_job(&mut store, OURS, &job);
            if !deleted {
                std::fs::write(sc.target("a.md"), OUTSIDE).expect("outside save");
            }
            open_note_text_row(&sc, &store);
        }
        let store = EngineStore::open(&sc.db(), 30).expect("reopen");
        drain(&store, &sc, &StdReplacer, &NoFaults);
        let outside = (!deleted).then_some(OUTSIDE);
        assert_eq!(read(&sc, "a.md").as_deref(), outside, "{deleted}");
        let kept = store.list_kept_displacements("ws").expect("kept");
        assert_eq!(kept.len(), 1, "{deleted}: {kept:?}");
        assert_eq!(
            read(&sc, &staged("79646f632d6d61745f6d31.0")).as_deref(),
            Some(OURS),
            "{deleted}"
        );
        assert_eq!(
            store
                .load_materialization_job("ydoc-mat_m1")
                .expect("load")
                .expect("job")
                .status,
            JobStatus::Conflict,
            "{deleted}"
        );
    }
}

fn open_note_text_row(sc: &Scratch, store: &EngineStore) {
    put_staged(sc, "79646f632d6d61745f6d31.0", OURS);
    store
        .open_displacement(&DisplacementSpec {
            job_id: "ydoc-mat_m1".to_owned(),
            workspace_id: "ws".to_owned(),
            target_path: "a.md".to_owned(),
            displaced_name: "79646f632d6d61745f6d31.0".to_owned(),
            expected_sha256: hex_sha256(OURS),
            content_sha256: Some(hex_sha256(OURS)),
            now_ms: 5,
        })
        .expect("open row");
}

#[test]
fn delete_crash_points_preserve_closed_writer_bytes() {
    for point in [
        FaultPoint::MaterializeAfterRenameBeforeComplete,
        FaultPoint::MaterializeAfterDisplacedHash,
        FaultPoint::MaterializeAfterDisplacementJournal,
    ] {
        for rename in [false, true] {
            let sc = Scratch::new("delete-crash-outside");
            {
                let mut store = EngineStore::open(&sc.db(), 1).expect("open");
                stage_delete(&sc, &mut store);
                let target = sc.target("a.md");
                let writer = RaceBefore::new(
                    RenameStep::Displace,
                    Box::new(move || {
                        if rename {
                            let tmp = target.with_extension("save");
                            std::fs::write(&tmp, OUTSIDE).expect("save");
                            std::fs::rename(&tmp, &target).expect("rename save");
                        } else {
                            std::fs::write(&target, OUTSIDE).expect("closed write");
                        }
                    }),
                );
                let faults = ScriptedFaults::crash_at(point);
                assert_eq!(
                    drain(&store, &sc, &writer, faults.as_ref()),
                    vec![JobOutcome::Crashed(point)]
                );
                assert_eq!(read(&sc, &staged("6a31.0")).as_deref(), Some(OUTSIDE));
            }
            let store = EngineStore::open(&sc.db(), 30).expect("reopen");
            assert_eq!(
                drain(&store, &sc, &StdReplacer, &NoFaults),
                vec![JobOutcome::Conflict]
            );
            assert_eq!(read(&sc, "a.md").as_deref(), Some(OUTSIDE));
            assert_nothing_displaced(&sc, &store);
        }
    }
}

#[test]
fn crash_between_displace_and_place_puts_the_file_back_and_replays() {
    let sc = Scratch::new("crash-mid-swap");
    {
        let mut store = EngineStore::open(&sc.db(), 1).expect("open");
        stage_overwrite(&sc, &mut store);
        let faults = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterDisplaceBeforePlace);
        assert_eq!(
            drain(&store, &sc, &StdReplacer, faults.as_ref()),
            vec![JobOutcome::Crashed(
                FaultPoint::MaterializeAfterDisplaceBeforePlace
            )]
        );
        assert!(!sc.target("a.md").exists(), "the name is empty mid-swap");
        let displaced = displaced_files(&sc);
        assert_eq!(displaced.len(), 1);
        assert_eq!(read(&sc, &displaced[0]).as_deref(), Some(PREIMAGE));
    }
    let store = EngineStore::open(&sc.db(), 30).expect("reopen");
    assert_eq!(
        drain(&store, &sc, &StdReplacer, &NoFaults),
        vec![JobOutcome::Completed]
    );
    assert_eq!(read(&sc, "a.md").as_deref(), Some(OURS));
    assert_nothing_displaced(&sc, &store);
}

const NEWER: &[u8] = b"a newer save that landed while dohc moved its own content aside";

/// Two outside saves during one replace: OUTSIDE before dohc moves the
/// preimage aside, NEWER before it moves its own content aside to put
/// OUTSIDE back. The process can stop right after the second move, and the
/// put-back of a displaced file can stay locked.
struct TwoSaves {
    displaces: AtomicU32,
    crash_after_second_move: bool,
    lock_put_backs: bool,
    snapshot_before_second_move: Option<DbSnapshot>,
}

impl TwoSaves {
    fn new(crash_after_second_move: bool, lock_put_backs: bool) -> Self {
        TwoSaves {
            displaces: AtomicU32::new(0),
            crash_after_second_move,
            lock_put_backs,
            snapshot_before_second_move: None,
        }
    }
}

/// A copy of the engine database at one moment. Restoring it while the files
/// stay as they are is what an operating-system crash leaves: every commit
/// synced by then survives, and later commits are lost.
struct DbSnapshot {
    db: PathBuf,
    dir: PathBuf,
}

impl DbSnapshot {
    fn files(&self) -> Vec<(PathBuf, PathBuf)> {
        let name = self
            .db
            .file_name()
            .expect("db name")
            .to_string_lossy()
            .into_owned();
        ["", "-wal"]
            .into_iter()
            .map(|suffix| {
                (
                    self.db.with_file_name(format!("{name}{suffix}")),
                    self.dir.join(format!("{name}{suffix}")),
                )
            })
            .collect()
    }

    /// Copy through a handle that shares read, write and delete, as SQLite
    /// holds its files open.
    fn copy(from: &Path, to: &Path) {
        let mut source = std::fs::File::open(from).expect("open database file");
        let mut copy = std::fs::File::create(to).expect("create copy");
        std::io::copy(&mut source, &mut copy).expect("copy database file");
    }

    fn take(&self) {
        std::fs::create_dir_all(&self.dir).expect("snapshot dir");
        for (live, saved) in self.files() {
            if live.exists() {
                Self::copy(&live, &saved);
            }
        }
    }

    /// Put the copy back. The store must be closed.
    fn restore(&self) {
        let shm = {
            let name = self
                .db
                .file_name()
                .expect("db name")
                .to_string_lossy()
                .into_owned();
            self.db.with_file_name(format!("{name}-shm"))
        };
        let _ = std::fs::remove_file(shm);
        for (live, saved) in self.files() {
            let _ = std::fs::remove_file(&live);
            if saved.exists() {
                Self::copy(&saved, &live);
            }
        }
    }
}

impl AtomicReplacer for TwoSaves {
    fn displace(&self, target: &Path, displaced: &Path) -> std::io::Result<()> {
        let n = self.displaces.fetch_add(1, Ordering::SeqCst);
        match n {
            0 => std::fs::write(target, OUTSIDE).expect("first outside save"),
            1 => std::fs::write(target, NEWER).expect("newer outside save"),
            _ => {}
        }
        if n == 1
            && let Some(snapshot) = &self.snapshot_before_second_move
        {
            snapshot.take();
        }
        StdReplacer.displace(target, displaced)?;
        if n == 1 && self.crash_after_second_move {
            panic!("the process stops right after moving the newer save aside");
        }
        Ok(())
    }

    fn place(&self, incoming: &Path, target: &Path) -> std::io::Result<Placement> {
        if self.lock_put_backs && is_staged(incoming) {
            return Err(transient_lock_error());
        }
        StdReplacer.place(incoming, target)
    }
}

fn assert_newer_save_shown(sc: &Scratch, store: &EngineStore) {
    assert_eq!(
        read(sc, "a.md").as_deref(),
        Some(NEWER),
        "the newest save is at its path"
    );
    let kept = store.list_kept_displacements("ws").expect("kept");
    assert_eq!(kept.len(), 1, "{kept:?}");
    let kept_file = staged(&kept[0].displaced_name);
    assert_eq!(read(sc, &kept_file).as_deref(), Some(OUTSIDE));
    assert_eq!(displaced_files(sc), vec![kept_file]);
    assert!(
        store
            .list_unsettled_displacements()
            .expect("unsettled")
            .is_empty()
    );
    assert_eq!(job_status(store), JobStatus::Conflict);
}

/// An operating-system crash after the row naming the newer save's file was
/// synced keeps every commit up to that row and can lose every commit after
/// it, here the one that kept the older change's row. The renames survive.
/// Recovery still returns the newer save.
#[test]
fn a_power_loss_after_the_synced_row_still_returns_the_newer_save() {
    let sc = Scratch::new("power-loss");
    let snapshot = DbSnapshot {
        db: sc.db(),
        dir: sc.root.join(".dohc").join("power-loss-snapshot"),
    };
    {
        let mut store = EngineStore::open(&sc.db(), 1).expect("open");
        stage_overwrite(&sc, &mut store);
        let mut replacer = TwoSaves::new(false, true);
        replacer.snapshot_before_second_move = Some(DbSnapshot {
            db: snapshot.db.clone(),
            dir: snapshot.dir.clone(),
        });
        run_pending_jobs(
            &store,
            sc.workspace(),
            &MaterializeOptions {
                holds: None,
                policy: DurabilityPolicy::none(),
                replacer: &replacer,
                backoff: &NoBackoff,
                now_ms: 20,
                faults: &NoFaults,
            },
        )
        .expect_err("the put-back stays locked");
    }
    snapshot.restore();
    assert!(!sc.target("a.md").exists(), "the name is empty");
    assert_eq!(displaced_files(&sc).len(), 2, "both renames survived");

    let store = EngineStore::open(&sc.db(), 30).expect("reopen");
    let rows = store.list_unsettled_displacements().expect("unsettled");
    assert_eq!(
        rows.iter().map(|row| row.state).collect::<Vec<_>>(),
        vec![DisplacementState::Open, DisplacementState::Open],
        "the newer save's synced row survived; the later keep was lost"
    );
    drain(&store, &sc, &StdReplacer, &NoFaults);
    assert_newer_save_shown(&sc, &store);
}

/// Leave a file in staging under `name`, as a crash or another program would.
fn put_staged(sc: &Scratch, name: &str, bytes: &[u8]) {
    std::fs::create_dir_all(sc.target(STAGING)).expect("staging");
    std::fs::write(sc.target(&staged(name)), bytes).expect("staged file");
}
