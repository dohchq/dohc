use super::super::tests::{OP, WS, fixture, remove, rename, seed};
use super::*;
use dohc_engine_storage::{FaultAction, FaultPoint, NoFaults};
use dohc_engine_testkit::engine_db_path;
use std::sync::{
    Barrier, Mutex, OnceLock,
    atomic::{AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Default, serde::Serialize)]
struct StoreWork {
    reads: usize,
    writes: usize,
    rows: usize,
    checkpoint_rows: usize,
    inverses: usize,
    commits: usize,
    sources: usize,
}
thread_local! {
    static STORE_WORK: std::cell::Cell<StoreWork> = const { std::cell::Cell::new(StoreWork {
        reads: 0, writes: 0, rows: 0, checkpoint_rows: 0, inverses: 0, commits: 0, sources: 0,
    }) };
}
const INVERSE_PROBE: &str = "CREATE TEMP TRIGGER undo_proof_inverse AFTER INSERT ON moments WHEN NEW.metadata_origin='restore' BEGIN SELECT 'undo-proof-inverse'; END;";
fn trace_store_work(event: rusqlite::trace::TraceEvent<'_>) {
    STORE_WORK.with(|cell| {
        let mut work = cell.get();
        match event {
            rusqlite::trace::TraceEvent::Stmt(_, sql) => {
                let sql = sql.trim().to_ascii_uppercase();
                if sql.starts_with("-- SELECT 'UNDO-PROOF-INVERSE'") {
                    work.inverses += 1;
                }
                let sql = sql.strip_prefix("-- ").unwrap_or(&sql);
                if sql.starts_with("SELECT") || sql.starts_with("WITH") {
                    work.reads += 1;
                } else if sql.starts_with("INSERT")
                    || sql.starts_with("UPDATE")
                    || sql.starts_with("DELETE")
                    || sql.starts_with("REPLACE")
                {
                    work.writes += 1;
                } else if sql == "COMMIT" {
                    work.commits += 1;
                }
            }
            rusqlite::trace::TraceEvent::Row(stmt) => {
                let sql = stmt.sql();
                let sql = sql.trim_start();
                // Write admission and capture-phase WAL sampling are storage
                // bookkeeping, not rows read by the phase's own statements.
                if ["PRAGMA main.wal_checkpoint(", "PRAGMA busy_timeout"]
                    .iter()
                    .any(|prefix| {
                        sql.get(..prefix.len())
                            .is_some_and(|sql| sql.eq_ignore_ascii_case(prefix))
                    })
                {
                    work.checkpoint_rows += 1;
                } else {
                    work.rows += 1;
                }
            }
            _ => {}
        }
        cell.set(work);
    });
}
pub(in crate::actor) fn source() {
    STORE_WORK.with(|cell| {
        let mut work = cell.get();
        work.sources += 1;
        cell.set(work);
    });
}
pub(in crate::actor) fn sources_in_turn() -> usize {
    STORE_WORK.with(|cell| cell.get().sources)
}
// Start on the actor, so queued Y.Doc work cannot enter this turn's counters.
pub(in crate::actor) fn begin_turn(request: &str) {
    STORE_WORK.with(|cell| cell.set(StoreWork::default()));
    probes()
        .lock()
        .unwrap()
        .entry(request.into())
        .or_default()
        .actor_totals = Some(dohc_engine_storage::capture_phase::snapshot());
}

type Hook = (std::sync::mpsc::Sender<()>, Arc<Barrier>);
#[derive(Default)]
struct Probe {
    times: Vec<Duration>,
    turn_budget: Option<Duration>,
    phases: Vec<Phase>,
    actor_totals: Option<dohc_engine_storage::capture_phase::Snapshot>,
    hook: Option<Hook>,
    notify: Option<Arc<tokio::sync::Notify>>,
    checkpoint: Option<[Arc<tokio::sync::Notify>; 2]>,
}
fn probes() -> &'static Mutex<std::collections::HashMap<String, Probe>> {
    static PROBES: OnceLock<Mutex<std::collections::HashMap<String, Probe>>> = OnceLock::new();
    PROBES.get_or_init(Mutex::default)
}
// Override only the elapsed-time cutoff; the production 16-member cap still applies.
pub(in crate::actor) fn set_turn_budget(request: &str, budget: Duration) {
    probes()
        .lock()
        .unwrap()
        .entry(request.into())
        .or_default()
        .turn_budget = Some(budget);
}
pub(super) fn turn_budget(request: &str) -> Option<Duration> {
    probes()
        .lock()
        .unwrap()
        .get(request)
        .and_then(|p| p.turn_budget)
}
#[derive(Clone, serde::Serialize)]
struct Phase {
    phase: String,
    member: Option<usize>,
    elapsed_ns: u128,
    actor: bool,
    check_ns: Option<u128>,
    storage: Option<serde_json::Value>,
    store_work: Option<StoreWork>,
}
pub(in crate::actor) fn record_phase(
    request: &str,
    phase: &str,
    member: Option<usize>,
    elapsed: Duration,
    actor: bool,
) {
    let current = actor.then(dohc_engine_storage::capture_phase::snapshot);
    let mut probes = probes().lock().unwrap();
    let probe = probes.entry(request.to_owned()).or_default();
    let storage = current.and_then(|after| {
        probe
            .actor_totals
            .replace(after.clone())
            .map(|before| after.delta(&before))
    });
    probe.phases.push(Phase {
        phase: phase.into(),
        member,
        elapsed_ns: elapsed.as_nanos(),
        actor,
        check_ns: None,
        storage,
        store_work: actor.then(|| STORE_WORK.with(std::cell::Cell::get)),
    });
}
pub(super) struct TurnProbe {
    request: String,
    phase: &'static str,
    member: Option<usize>,
    started: Instant,
}
impl TurnProbe {
    pub(super) fn new(request: &str, phase: &'static str, member: Option<usize>) -> Self {
        begin_turn(request);
        Self {
            request: request.into(),
            phase,
            member,
            started: Instant::now(),
        }
    }
    pub(super) fn finish(self) {
        let elapsed = self.started.elapsed();
        record_phase(&self.request, self.phase, self.member, elapsed, true);
        let (hook, notify) = {
            let mut probes = probes().lock().unwrap();
            let probe = probes.get_mut(&self.request).unwrap();
            probe.times.push(elapsed);
            if self.phase.contains("inverse") {
                (probe.hook.take(), probe.notify.take())
            } else {
                (None, None)
            }
        };
        if let Some(notify) = notify {
            notify.notify_one();
        }
        if let Some((sender, barrier)) = hook {
            let _ = sender.send(());
            barrier.wait();
        }
    }
}

#[derive(Debug, serde::Serialize)]
pub(in crate::actor) struct UpdateWait {
    pub(in crate::actor) wait_ns: u128,
    pub(in crate::actor) total_wait_ns: u128,
    pub(in crate::actor) turn_gap: usize,
    pub(in crate::actor) max_turn_gap: usize,
    pub(in crate::actor) retries: usize,
}

pub(in crate::actor) async fn retry_ydoc_update<T, F>(
    serial: &tokio::sync::Mutex<()>,
    turn_count: impl Fn() -> usize,
    mut operation: impl FnMut() -> F,
) -> (T, UpdateWait, tokio::sync::MutexGuard<'_, ()>)
where
    F: std::future::Future<Output = Result<T, RuntimeError>>,
{
    let total_start = Instant::now();
    let policy: serde_json::Value = serde_json::from_str(include_str!(
        "../../../../packages/workspace-engine-client/src/daemon/storeBusyRetry.json"
    ))
    .unwrap();
    let deadline =
        total_start + Duration::from_millis(policy["engineStoreBusyRetryMs"].as_u64().unwrap());
    let mut backoff = Duration::from_millis(5);
    let mut retries = 0;
    let mut max_turn_gap = 0;
    loop {
        let start = Instant::now();
        let before = turn_count();
        let admission = serial.lock().await;
        let result = operation().await;
        let wait_ns = start.elapsed().as_nanos();
        let turn_gap = turn_count() - before;
        max_turn_gap = max_turn_gap.max(turn_gap);
        match result {
            Ok(value) => {
                let timing = UpdateWait {
                    wait_ns,
                    total_wait_ns: total_start.elapsed().as_nanos(),
                    turn_gap,
                    max_turn_gap,
                    retries,
                };
                if retries > 0 {
                    eprintln!("YDOC update retry evidence: {timing:?}");
                }
                // Keep admission until the caller records the commit position.
                return (value, timing, admission);
            }
            Err(RuntimeError::Storage(StorageError::FileLocked))
            | Err(RuntimeError::Collab(dohc_engine_collab::CollabError::Storage(
                StorageError::FileLocked,
            ))) => {
                drop(admission);
                retries += 1;
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "Y.Doc update stayed FileLocked until the client busy deadline; retries={retries}"
                );
                tokio::time::sleep(backoff.min(remaining)).await;
                backoff = (backoff * 2).min(Duration::from_millis(200));
            }
            Err(error) => panic!("Y.Doc update failed: {error:?}"),
        }
    }
}

struct CrashAfter(AtomicUsize);
impl FaultInjector for CrashAfter {
    fn poll(&self, point: FaultPoint) -> FaultAction {
        if point == FaultPoint::StorageAfterCommitBeforeAck
            && self.0.fetch_sub(1, Ordering::SeqCst) == 1
        {
            FaultAction::Crash
        } else {
            FaultAction::Continue
        }
    }
}
fn setup(
    count: usize,
) -> (
    dohc_engine_testkit::ScratchDir,
    crate::WorkspaceSupervisor,
    ActorHandle,
) {
    let (root, mut store) = fixture();
    seed(&mut store, root.path(), "old.md", "mover", "move body");
    rename(&mut store, root.path(), "old.md", "new.md", "rename", OP);
    for index in 1..count {
        let path = format!("file-{index:04}.md");
        seed(
            &mut store,
            root.path(),
            &path,
            &format!("object-{index}"),
            "retained body",
        );
        remove(&mut store, root.path(), &path, &format!("delete-{index}"));
    }
    drop(store);
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor
        .open(&engine_db_path(&root).unwrap(), 4)
        .unwrap()
        .actor;
    (root, supervisor, actor)
}
async fn close(supervisor: crate::WorkspaceSupervisor) {
    tokio::task::spawn_blocking(move || supervisor.close_all())
        .await
        .unwrap()
        .unwrap();
}
async fn run(
    actor: &ActorHandle,
    root: &Path,
    request: &str,
    faults: Arc<dyn FaultInjector>,
) -> Result<HistoryUndoResult, RuntimeError> {
    actor
        .history_undo_in_turns(
            WS.into(),
            OP.into(),
            request.into(),
            None,
            root.to_path_buf(),
            faults,
            10,
            [Arc::default(), Arc::default()],
            Arc::new(()),
            None,
            crate::CancellationToken::new(),
        )
        .await
}

pub(in crate::actor) type MaterializationFault = Arc<
    dyn Fn(&dohc_engine_storage::MaterializationJob) -> Option<dohc_engine_files::MaterializeError>
        + Send
        + Sync,
>;
fn materialization_faults()
-> &'static Mutex<std::collections::HashMap<PathBuf, MaterializationFault>> {
    static FAULTS: OnceLock<Mutex<std::collections::HashMap<PathBuf, MaterializationFault>>> =
        OnceLock::new();
    FAULTS.get_or_init(Mutex::default)
}
pub(in crate::actor) fn fail_materializations(root: &Path, fault: MaterializationFault) {
    materialization_faults()
        .lock()
        .unwrap()
        .insert(root.to_path_buf(), fault);
}
pub(in crate::actor) fn materialization_error(
    root: &Path,
    job: &dohc_engine_storage::MaterializationJob,
) -> Option<dohc_engine_files::MaterializeError> {
    let fault = materialization_faults().lock().unwrap().get(root).cloned();
    fault.and_then(|fault| fault(job))
}
#[tokio::test(flavor = "multi_thread")]
async fn refuses_every_member_before_any_compensation() {
    let (root, supervisor, actor) = setup(3);
    std::fs::write(root.join("file-0001.md"), "occupied").unwrap();
    assert!(matches!(
        run(&actor, &root, "turn-refusal", Arc::new(NoFaults)).await,
        Err(RuntimeError::Domain(DomainError::UndoRefused { .. }))
    ));
    let moments = actor
        .run(|store, _| {
            store.read_with(|conn| {
                Ok::<_, RuntimeError>(undo_compensation_moments_in(
                    conn,
                    WS,
                    "main",
                    OP,
                    "turn-refusal",
                )?)
            })
        })
        .await
        .unwrap();
    assert!(moments.is_empty());
    assert!(root.join("new.md").exists());
    assert!(
        actor
            .pending_history_undos(WS.into())
            .await
            .unwrap()
            .is_empty()
    );
    close(supervisor).await;
}
#[tokio::test(flavor = "multi_thread")]
async fn crash_resumes_the_remaining_members_and_replay_writes_nothing() {
    let (root, supervisor, actor) = setup(6);
    // One member per turn, so a fast host cannot finish the plan before the crash.
    set_turn_budget("turn-crash", Duration::ZERO);
    assert!(matches!(
        run(
            &actor,
            &root,
            "turn-crash",
            Arc::new(CrashAfter(AtomicUsize::new(3)))
        )
        .await,
        Err(RuntimeError::OperationCrashed)
    ));
    assert_eq!(
        actor.pending_history_undos(WS.into()).await.unwrap().len(),
        1
    );
    let first = actor
        .run(|store, _| {
            store.read_with(|conn| {
                Ok::<_, RuntimeError>(undo_compensation_moments_in(
                    conn,
                    WS,
                    "main",
                    OP,
                    "turn-crash",
                )?)
            })
        })
        .await
        .unwrap();
    assert_eq!(first.len(), 2);
    assert_eq!(first.last().unwrap().operation, "rename");
    assert!(
        actor
            .preflight_history_undo(WS.into(), OP.into(), "turn-crash".into(), None)
            .await
            .unwrap()
            .is_none()
    );
    close(supervisor).await;
    let supervisor = crate::WorkspaceSupervisor::new();
    let actor = supervisor
        .open(&engine_db_path(&root).unwrap(), 20)
        .unwrap()
        .actor;
    let result = run(&actor, &root, "turn-crash", Arc::new(NoFaults))
        .await
        .unwrap();
    assert!(!result.deduped, "resuming committed new inverses");
    assert_eq!(result.moments.len(), 6);
    assert!(result.not_restored.is_empty());
    let replay = run(&actor, &root, "turn-crash", Arc::new(NoFaults))
        .await
        .unwrap();
    assert!(replay.deduped);
    assert_eq!(replay.moments, result.moments);
    assert!(
        actor
            .pending_history_undos(WS.into())
            .await
            .unwrap()
            .is_empty()
    );
    assert!(matches!(
        actor
            .history_undo_in_turns(
                WS.into(),
                OP.into(),
                "turn-crash".into(),
                Some(r#"[{"humanId":"other"}]"#.into()),
                root.to_path_buf(),
                Arc::new(NoFaults),
                30,
                [Arc::default(), Arc::default()],
                Arc::new(()),
                None,
                crate::CancellationToken::new(),
            )
            .await,
        Err(RuntimeError::Domain(
            DomainError::IdempotencyKeyReuseMismatch
        ))
    ));
    close(supervisor).await;
}
#[tokio::test(flavor = "multi_thread")]
async fn a_member_changed_after_check_is_not_restored() {
    let (root, supervisor, actor) = setup(20);
    let (send, receive) = std::sync::mpsc::channel();
    let barrier = Arc::new(Barrier::new(2));
    probes()
        .lock()
        .unwrap()
        .entry("turn-changed".into())
        .or_default()
        .hook = Some((send, barrier.clone()));
    let path = root.join("file-0001.md");
    let edit = tokio::task::spawn_blocking(move || {
        receive.recv().unwrap();
        std::fs::write(path, "new occupant").unwrap();
        barrier.wait();
    });
    let result = run(&actor, &root, "turn-changed", Arc::new(NoFaults))
        .await
        .unwrap();
    edit.await.unwrap();
    assert_eq!(result.not_restored, vec!["file-0001.md"]);
    assert_eq!(result.moments.len(), 19);
    assert_eq!(
        std::fs::read_to_string(root.join("file-0001.md")).unwrap(),
        "new occupant"
    );
    let replay = actor
        .preflight_history_undo(WS.into(), OP.into(), "turn-changed".into(), None)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(replay.not_restored, result.not_restored);
    close(supervisor).await;
}
#[tokio::test]
async fn running_checkpoint_does_not_exhaust_the_pinned_wal_budget() {
    use dohc_engine_storage::CheckpointWait;

    let token = crate::CancellationToken::new();
    let mut since = Some(Instant::now() - Duration::from_secs(2));
    ActorHandle::wait_undo_checkpoint(&token, &mut since, Arc::new(|| CheckpointWait::Running))
        .await
        .unwrap();
    assert!(since.is_none(), "checkpoint I/O is not a pinned WAL");

    since = Some(Instant::now() - Duration::from_secs(2));
    assert!(matches!(
        ActorHandle::wait_undo_checkpoint(
            &token,
            &mut since,
            Arc::new(|| CheckpointWait::Finished)
        )
        .await,
        Err(RuntimeError::Storage(StorageError::FileLocked))
    ));
    since = Some(Instant::now() - Duration::from_secs(2));
    let cancel = token.clone();
    assert!(matches!(
        ActorHandle::wait_undo_checkpoint(
            &token,
            &mut since,
            Arc::new(move || {
                cancel.cancel();
                CheckpointWait::Finished
            })
        )
        .await,
        Err(RuntimeError::Cancelled)
    ));
    assert!(matches!(
        ActorHandle::wait_undo_checkpoint(&token, &mut since, Arc::new(|| CheckpointWait::Running))
            .await,
        Err(RuntimeError::Cancelled)
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn many_members_bound_store_work_and_ydoc_wait() {
    let (root, supervisor, actor) = setup(64);
    set_turn_budget("turn-perf", Duration::MAX);
    let hold = actor.hold_link_drain();
    actor
        .run(|store, _| {
            store
                .read_with(|conn| {
                    dohc_engine_storage::capture_phase::enable_for_current_thread();
                    // Count inserted inverse rows, including a regression that inserts
                    // several members with one SQL statement. Keep the engine's row hook.
                    conn.execute_batch(INVERSE_PROBE)
                })
                .map_err(StorageError::corrupt_public)?;
            store
                .hooks_with(|conn| {
                    conn.trace_v2(
                        rusqlite::trace::TraceEventCodes::SQLITE_TRACE_STMT
                            | rusqlite::trace::TraceEventCodes::SQLITE_TRACE_ROW,
                        Some(trace_store_work),
                    )
                })
                .map_err(StorageError::corrupt_public)?;
            Ok::<_, RuntimeError>(())
        })
        .await
        .unwrap();
    let gates = [
        Arc::new(tokio::sync::Mutex::new(())),
        Arc::new(tokio::sync::Mutex::new(())),
    ];
    let notify = Arc::new(tokio::sync::Notify::new());
    probes()
        .lock()
        .unwrap()
        .entry("turn-perf".into())
        .or_default()
        .notify = Some(notify.clone());
    let updates_actor = actor.clone();
    let serial = gates[1].clone();
    let updates = tokio::spawn(async move {
        notify.notified().await;
        let key = dohc_engine_collab::DocKey::new(WS, "main", "typing").unwrap();
        let doc = dohc_engine_collab::Ydoc::wire();
        let mut claim = None;
        let mut waits = Vec::new();
        let mut gaps = Vec::new();
        let mut retry_evidence = Vec::new();
        for i in 0..8 {
            let payload = doc.plaintext_insert(i, "x");
            let (update, timing, _admission) = retry_ydoc_update(
                &serial,
                || turn_count("turn-perf"),
                || {
                    updates_actor.ydoc_record_update(
                        key.clone(),
                        "typing.md".into(),
                        dohc_engine_collab::ContentKind::Plaintext,
                        dohc_engine_collab::Regime::LocalOnly,
                        payload.clone(),
                        None,
                        None,
                        claim.clone(),
                        i == 0,
                        None,
                        Some(format!("typing-{i}")),
                        5,
                        Arc::new(NoFaults),
                        tokio_util::sync::CancellationToken::new(),
                        None,
                    )
                },
            )
            .await;
            claim = update.lineage_claim_id;
            waits.push(timing.wait_ns);
            gaps.push(timing.turn_gap);
            retry_evidence.push(timing);
        }
        (waits, gaps, retry_evidence)
    });
    let start = Instant::now();
    let result = actor
        .history_undo_in_turns(
            WS.into(),
            OP.into(),
            "turn-perf".into(),
            None,
            root.to_path_buf(),
            Arc::new(NoFaults),
            10,
            gates,
            Arc::new(()),
            None,
            crate::CancellationToken::new(),
        )
        .await
        .unwrap();
    let total = start.elapsed();
    let (waits, gaps, retry_evidence) = updates.await.unwrap();
    assert_eq!(result.moments.len(), 64);
    let phases = probes().lock().unwrap()["turn-perf"].phases.clone();
    let times: Vec<Duration> = phases
        .iter()
        .filter(|p| p.actor && p.store_work.is_some_and(|work| work.inverses > 0))
        .map(|p| Duration::from_nanos(u64::try_from(p.elapsed_ns).unwrap()))
        .collect();
    for (turn, phase) in phases.iter().enumerate() {
        eprintln!(
            "UNDO phase={turn} activity={} member={:?} actor={} elapsed_ms={:.4} check_ms={:?} write_ms={:?} store_work={}",
            phase.phase,
            phase.member,
            phase.actor,
            phase.elapsed_ns as f64 / 1_000_000.0,
            phase.check_ns.map(|ns| ns as f64 / 1_000_000.0),
            phase
                .check_ns
                .map(|ns| (phase.elapsed_ns - ns) as f64 / 1_000_000.0),
            serde_json::to_string(&phase.store_work).unwrap()
        );
        if phase.actor && phase.elapsed_ns > 50_000_000 {
            eprintln!(
                "UNDO storage phase={turn} activity={} member={:?} totals={}",
                phase.phase,
                phase.member,
                serde_json::to_string(&phase.storage).unwrap()
            );
        }
    }
    let mut sorted = times.clone();
    sorted.sort();
    let p95 = sorted[(sorted.len() * 95).div_ceil(100) - 1];
    eprintln!(
        "UNDO 64 members: inverse_turns={} p95={:?} max={:?} ydoc_max_gap={:?} ydoc_max_wait_ns={:?}",
        times.len(),
        p95,
        sorted.last(),
        gaps.iter().max(),
        waits.iter().max()
    );
    let other_times: Vec<u128> = phases
        .iter()
        .filter(|p| p.actor && p.store_work.is_some_and(|work| work.inverses == 0))
        .map(|p| p.elapsed_ns)
        .collect();
    let mut other_sorted = other_times.clone();
    other_sorted.sort();
    eprintln!(
        "UNDO non-inverse turns={} p95_ns={:?} max_ns={:?}",
        other_times.len(),
        other_sorted.get((other_sorted.len() * 95).div_ceil(100).saturating_sub(1)),
        other_sorted.last()
    );
    if let Ok(dir) = std::env::var("DOHC_HISTORY_UNDO_EVIDENCE_DIR") {
        std::fs::create_dir_all(&dir).unwrap();
        let evidence = serde_json::json!({"members":64,"totalNs":total.as_nanos(),"inverseTurnNs":times.iter().map(Duration::as_nanos).collect::<Vec<_>>(),"otherTurnNs":other_times,"phases":phases,"updateWaitNs":waits,"updateTurnGaps":gaps,"updateRetries":retry_evidence}).to_string();
        let attempt = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::fs::write(
            Path::new(&dir).join(format!("turn-timings-{attempt}.json")),
            &evidence,
        )
        .unwrap();
        std::fs::write(Path::new(&dir).join("turn-timings.json"), evidence).unwrap();
    }
    drop(hold);
    close(supervisor).await;
    assert!(
        retry_evidence.iter().all(|timing| timing.max_turn_gap <= 1),
        "a Y.Doc update attempt waited behind more than one turn: {retry_evidence:?}"
    );
    let mut inverses = 0;
    for phase in phases.iter().filter(|phase| phase.actor) {
        let work = phase.store_work.unwrap();
        inverses += work.inverses;
        assert!(
            work.inverses <= 16
                && work.commits
                    <= if phase.phase == "rename-placement" {
                        3
                    } else {
                        1
                    },
            "at most 16 inverses and one transaction per turn: {} member={:?} work={}",
            phase.phase,
            phase.member,
            serde_json::to_string(&work).unwrap()
        );
        let storage = phase
            .storage
            .as_ref()
            .expect("every actor turn records storage hooks");
        if work.inverses > 0 {
            for label in ["BEGIN", "transaction_callback", "COMMIT", "prepare_write"] {
                let calls = storage
                    .get(label)
                    .and_then(|v| v["calls"].as_u64())
                    .unwrap_or_else(|| panic!("missing storage timing label {label}: {storage}"));
                assert_eq!(
                    calls, 1,
                    "one inverse transaction: {} {label}: {storage}",
                    phase.phase
                );
            }
            let commits = storage
                .get("commits")
                .and_then(|v| v["count"].as_u64())
                .expect("missing commits counter");
            assert_eq!(commits, 1);
        }
        // Fixed statement and result-row budgets, independent of member count.
        // Include SQL executed by trigger programs, not only root statements.
        assert!(
            work.reads <= 16 + 112 * work.inverses.max(1)
                && work.writes <= 16 + 112 * work.inverses.max(1)
                && work.rows <= 32 + 224 * work.inverses.max(1),
            "bounded store work per turn: {} member={:?} work={}",
            phase.phase,
            phase.member,
            serde_json::to_string(&work).unwrap()
        );
    }
    assert_eq!(
        times.len(),
        1 + 63usize.div_ceil(16),
        "the rename runs alone; a fixed budget fills every remaining batch"
    );
    assert_eq!(inverses, 64, "the probe must observe every inverse row");
}

pub(in crate::actor) fn turn_count(request: &str) -> usize {
    probes()
        .lock()
        .unwrap()
        .get(request)
        .map_or(0, |p| p.phases.iter().filter(|p| p.actor).count())
}

pub(in crate::actor) async fn checkpoint_wait(request: &str) {
    let hook = probes()
        .lock()
        .unwrap()
        .get_mut(request)
        .and_then(|p| p.checkpoint.take());
    if let Some([entered, release]) = hook {
        entered.notify_one();
        release.notified().await;
    }
}
