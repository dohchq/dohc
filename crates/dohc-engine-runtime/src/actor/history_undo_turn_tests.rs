use super::super::tests::{OP, WS, fixture, remove, rename, seed};
use super::*;
use dohc_engine_storage::{FaultAction, FaultPoint, NoFaults};
use dohc_engine_testkit::engine_db_path;
use std::sync::{
    Mutex, OnceLock,
    atomic::{AtomicUsize, Ordering},
};
use std::time::Duration;

thread_local! {
    static SOURCES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}
pub(in crate::actor) fn source() {
    SOURCES.set(SOURCES.get() + 1);
}
pub(in crate::actor) fn sources_in_turn() -> usize {
    SOURCES.get()
}
// Start on the actor, so queued Y.Doc work cannot enter this turn's count.
pub(in crate::actor) fn begin_turn() {
    SOURCES.set(0);
}

#[derive(Default)]
struct Probe {
    turn_budget: Option<Duration>,
    checkpoint: Option<[Arc<tokio::sync::Notify>; 2]>,
}
fn probes() -> &'static Mutex<std::collections::HashMap<String, Probe>> {
    static PROBES: OnceLock<Mutex<std::collections::HashMap<String, Probe>>> = OnceLock::new();
    PROBES.get_or_init(Mutex::default)
}
// Override only the elapsed-time cutoff; the production 16-member cap still applies.
fn set_turn_budget(request: &str, budget: Duration) {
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
pub(super) struct TurnProbe;
impl TurnProbe {
    pub(super) fn new(_request: &str, _phase: &'static str, _member: Option<usize>) -> Self {
        begin_turn();
        Self
    }
    pub(super) fn finish(self) {}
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
/// What the folder has there is the person's own copy, so it stays.
#[tokio::test(flavor = "multi_thread")]
async fn moving_back_a_file_that_is_set_aside_is_done() {
    let (root, supervisor, actor) = setup(1);
    actor
        .run(|store, _| {
            store.read_with(|conn| {
                conn.execute(
                    "INSERT INTO set_aside_files (workspace_id, version_id, path, reason) \
                     VALUES (?1, 'main', 'new.md', 'rules')",
                    [WS],
                )
                .map_err(StorageError::persist_public)
            })?;
            Ok::<_, RuntimeError>(())
        })
        .await
        .unwrap();

    let undone = run(&actor, &root, "turn-set-aside", Arc::new(NoFaults))
        .await
        .unwrap();
    let placed = actor
        .history_undo_place(
            WS.into(),
            undone,
            root.to_path_buf(),
            Arc::new(()),
            11,
            |_| {},
        )
        .await;
    assert!(placed.materialized);
    let again = actor
        .preflight_history_undo(WS.into(), OP.into(), "turn-set-aside".into(), None)
        .await
        .unwrap()
        .expect("the undo is recorded");
    assert!(again.materialized);

    assert!(root.join("old.md").exists());
    assert!(root.join("new.md").exists());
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
