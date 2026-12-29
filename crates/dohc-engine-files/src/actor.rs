//! The files actor: a dedicated OS thread owning the scanner (and therefore the
//! bounded hash pool) and the reconcile controller, driven by a **tokio**
//! command loop, the same actor model as the storage writer
//! (`crates/dohc-engine-runtime/src/actor.rs`).
//!
//! The scan/hash/reconcile work is blocking; it stays on one dedicated thread
//! (`std::thread`), never on the async runtime. Commands flow
//! over a bounded [`tokio::sync::mpsc`] channel; the worker consumes them with
//! [`blocking_recv`](tokio::sync::mpsc::Receiver::blocking_recv). Replies come
//! back on [`tokio::sync::oneshot`] channels. Cancellation
//! ([`CancellationToken`]) is checked between bounded units inside the scan,
//! never mid-file. Lifecycle is explicit — `opening → ready → draining →
//! closed` — and `Drop` joins the worker (no detached thread, deterministic
//! release), tearing the hash pool down with it.

use crate::bounds::ScanBounds;
use crate::capture::CaptureApplyResult;
use crate::diff::ScanManifest;
use crate::error::FilesError;
use crate::hash::PoolGauge;
use crate::reconcile::{
    ReconcileController, ReconcilePlan, ReconcileRun, ScanGeneration, StatHintEntry,
};
use crate::scan::{ScanOutcome, Scanner};
use crate::watch::MAX_SCOPED_WATCH_HINTS;
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::mpsc::sync_channel as std_sync_channel;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use tokio::sync::mpsc::{self, OwnedPermit};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

const COMMAND_QUEUE_CAPACITY: usize = 64;

/// Physical capacity: the data bound plus one reserved slot for `Close`, so
/// shutdown always has a home and never spins or starves.
const CHANNEL_CAPACITY: usize = COMMAND_QUEUE_CAPACITY + 1;

/// The actor lifecycle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LifecycleState {
    Opening,
    Ready,
    Draining,
    Closed,
}

impl LifecycleState {
    const fn as_u8(self) -> u8 {
        match self {
            LifecycleState::Opening => 0,
            LifecycleState::Ready => 1,
            LifecycleState::Draining => 2,
            LifecycleState::Closed => 3,
        }
    }

    fn from_u8(value: u8) -> LifecycleState {
        match value {
            0 => LifecycleState::Opening,
            1 => LifecycleState::Ready,
            2 => LifecycleState::Draining,
            _ => LifecycleState::Closed,
        }
    }
}

/// A cheap snapshot of the actor's reconcile + pool state, for assertions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FilesStats {
    pub generation: ScanGeneration,
    pub dirty: bool,
    pub tracked: usize,
    /// Peak observed hash concurrency, a larger first scan included — a test
    /// asserts this never exceeds the configured pool size (the bound proof).
    pub max_hash_concurrency: usize,
    pub hashed: usize,
    /// Paths parked by the degraded-rescan quarantine. NON-EMPTY means the
    /// controller has stopped self-forcing scans for persistently failing
    /// paths — `reconcile_if_dirty` can return `Converged` while capture has
    /// not recovered, so a health consumer must not read converged-with-
    /// quarantine as clean.
    pub quarantined: usize,
    /// Paths the last run deferred to a live document session. They are not
    /// failures; the driver asks for a rescan once a session releases.
    pub deferred: usize,
    /// Number of scoped single-link regular-file scans prepared.
    pub scoped_scans: u64,
    /// Number of full workspace scans prepared.
    pub full_scans: u64,
}

#[derive(Default)]
enum PendingDirty {
    #[default]
    Clean,
    /// See [`FilesHandle::offer_saved`]. Any real mark replaces it.
    Saved(Vec<String>),
    Paths(BTreeSet<String>),
    Full,
}

impl PendingDirty {
    fn mark_full(&mut self) {
        *self = PendingDirty::Full;
    }

    fn mark_paths(&mut self, paths: Vec<String>) {
        if paths.is_empty() {
            return;
        }
        match self {
            PendingDirty::Full => {}
            PendingDirty::Clean | PendingDirty::Saved(_) => {
                let mut set = BTreeSet::new();
                for path in paths {
                    if path.is_empty() {
                        continue;
                    }
                    set.insert(path);
                    if set.len() > MAX_SCOPED_WATCH_HINTS {
                        *self = PendingDirty::Full;
                        return;
                    }
                }
                if !set.is_empty() {
                    *self = PendingDirty::Paths(set);
                }
            }
            PendingDirty::Paths(set) => {
                for path in paths {
                    if path.is_empty() {
                        continue;
                    }
                    set.insert(path);
                    if set.len() > MAX_SCOPED_WATCH_HINTS {
                        *self = PendingDirty::Full;
                        return;
                    }
                }
            }
        }
    }

    fn take_for(&mut self, command: &Command) -> Self {
        // Only the next pass may use an offer.
        if matches!(self, Self::Saved(_)) && !matches!(command, Command::ReconcileIfDirty { .. }) {
            return Self::Clean;
        }
        std::mem::take(self)
    }
}

enum Command {
    Scan {
        token: CancellationToken,
        reply: oneshot::Sender<Result<ScanOutcome, FilesError>>,
    },
    Reconcile {
        token: CancellationToken,
        reply: oneshot::Sender<Result<ReconcileRun, FilesError>>,
    },
    ReconcileIfDirty {
        token: CancellationToken,
        reply: oneshot::Sender<Result<ReconcileRun, FilesError>>,
    },
    Stats {
        reply: oneshot::Sender<FilesStats>,
    },
    AcknowledgeCapture {
        // Boxed: the receipt (plan + result) dwarfs every other command and
        // would otherwise size the whole channel slot.
        receipt: Box<(ReconcilePlan, CaptureApplyResult)>,
        reply: oneshot::Sender<Result<(), FilesError>>,
    },
    OfferRetireCandidates {
        paths: Vec<String>,
    },
    StatHints {
        unless_revision: Option<u64>,
        reply: oneshot::Sender<Option<StatHintSnapshot>>,
    },
    Close,
}

/// What the manifest's scans saw, at one revision. See
/// [`FilesHandle::stat_hints`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatHintSnapshot {
    pub revision: u64,
    pub entries: Vec<StatHintEntry>,
    /// Files no scan read or matched, for the identity alone.
    pub unread: Vec<StatHintEntry>,
}

/// Owns the worker thread and the command sender. Dropping it joins the worker.
pub struct FilesActor {
    tx: mpsc::Sender<Command>,
    close_permit: Option<OwnedPermit<Command>>,
    state: Arc<AtomicU8>,
    /// Sticky watcher dirty state, updated by [`FilesHandle::notify_overflow`]
    /// and [`FilesHandle::notify_paths`] independent of the command channel so
    /// dirty marks can never be lost to backpressure. The worker folds it into
    /// the controller at the top of each command, before any dirty-clearing
    /// capture acknowledgement runs.
    pending_dirty: Arc<Mutex<PendingDirty>>,
    worker: Option<JoinHandle<()>>,
    gauge: Arc<PoolGauge>,
}

impl FilesActor {
    /// Spawn the actor's worker thread and build the scanner (which spins up the
    /// bounded hash pool). Blocks until startup completes so a pool-spawn or
    /// bad-root failure propagates synchronously.
    ///
    /// **Must be called off the async runtime** (it blocks on a startup
    /// handshake). From within a tokio runtime use [`FilesActor::spawn_async`],
    /// which offloads the blocking startup to a dedicated thread. A debug
    /// assertion catches on-runtime misuse (parity with the runtime
    /// actor's sync-context guard).
    pub fn spawn(root: PathBuf, bounds: ScanBounds) -> Result<Self, FilesError> {
        Self::spawn_with_manifest(root, bounds, None)
    }

    /// Same as [`FilesActor::spawn`], but seeds the reconcile controller from
    /// a manifest recovered from a prior process's committed state (manifest
    /// rehydration across a daemon restart), instead of
    /// [`ReconcileController::new`]'s empty baseline. `None` behaves exactly
    /// like [`FilesActor::spawn`]. See
    /// [`ReconcileController::rehydrated`] for why this still forces a full
    /// reconcile before anything is trusted.
    ///
    /// **Must be called off the async runtime** — see [`FilesActor::spawn`].
    pub fn spawn_with_manifest(
        root: PathBuf,
        bounds: ScanBounds,
        rehydrated: Option<(ScanManifest, ScanGeneration)>,
    ) -> Result<Self, FilesError> {
        Self::spawn_with_paths(root, bounds, rehydrated, None)
    }

    fn spawn_with_paths(
        root: PathBuf,
        bounds: ScanBounds,
        rehydrated: Option<(ScanManifest, ScanGeneration)>,
        paths: Option<Vec<String>>,
    ) -> Result<Self, FilesError> {
        debug_assert_off_runtime();
        let (tx, rx) = mpsc::channel::<Command>(CHANNEL_CAPACITY);
        // Reserve the dedicated Close slot up front (the channel is empty, so
        // this cannot fail).
        let close_permit = tx
            .clone()
            .try_reserve_owned()
            .expect("empty actor channel has a close slot");
        let state = Arc::new(AtomicU8::new(LifecycleState::Opening.as_u8()));
        let pending_dirty = Arc::new(Mutex::new(PendingDirty::Clean));
        let (startup_tx, startup_rx) = std_sync_channel::<Result<Arc<PoolGauge>, FilesError>>(1);

        let worker_state = Arc::clone(&state);
        let worker_dirty = Arc::clone(&pending_dirty);
        let worker = std::thread::Builder::new()
            .name("dohc-files-actor".to_owned())
            .spawn(move || {
                worker_main(
                    root,
                    bounds,
                    rehydrated,
                    paths,
                    rx,
                    worker_state,
                    worker_dirty,
                    startup_tx,
                )
            })
            .map_err(|_| FilesError::PoolUnavailable {
                reason: "could not spawn files actor worker thread",
            })?;

        match startup_rx.recv() {
            Ok(Ok(gauge)) => Ok(FilesActor {
                tx,
                close_permit: Some(close_permit),
                state,
                pending_dirty,
                worker: Some(worker),
                gauge,
            }),
            Ok(Err(err)) => {
                let _ = worker.join();
                Err(err)
            }
            Err(_) => {
                let _ = worker.join();
                Err(FilesError::ActorUnavailable)
            }
        }
    }

    /// Spawn from within a tokio runtime: the blocking startup handshake runs on
    /// a dedicated OS thread (off the runtime) and the result is awaited, so no
    /// runtime worker is blocked and [`FilesActor::spawn`]'s off-runtime guard
    /// is respected.
    pub async fn spawn_async(root: PathBuf, bounds: ScanBounds) -> Result<Self, FilesError> {
        Self::spawn_async_with_manifest(root, bounds, None).await
    }

    /// Async, rehydrated counterpart of [`FilesActor::spawn_with_manifest`] —
    /// see that method and [`FilesActor::spawn_async`].
    pub async fn spawn_async_with_manifest(
        root: PathBuf,
        bounds: ScanBounds,
        rehydrated: Option<(ScanManifest, ScanGeneration)>,
    ) -> Result<Self, FilesError> {
        Self::spawn_async_with_paths(root, bounds, rehydrated, None).await
    }

    /// Reconcile only the supplied exact paths, retaining the ordinary hash and apply pipeline.
    pub async fn spawn_async_with_paths(
        root: PathBuf,
        bounds: ScanBounds,
        rehydrated: Option<(ScanManifest, ScanGeneration)>,
        paths: Option<Vec<String>>,
    ) -> Result<Self, FilesError> {
        let (tx, rx) = oneshot::channel();
        std::thread::Builder::new()
            .name("dohc-files-spawn".to_owned())
            .spawn(move || {
                let _ = tx.send(FilesActor::spawn_with_paths(
                    root, bounds, rehydrated, paths,
                ));
            })
            .map_err(|_| FilesError::PoolUnavailable {
                reason: "could not spawn files actor startup thread",
            })?;
        rx.await.map_err(|_| FilesError::ActorUnavailable)?
    }

    /// A clonable, message-only handle for issuing commands.
    pub fn handle(&self) -> FilesHandle {
        FilesHandle {
            tx: self.tx.clone(),
            state: Arc::clone(&self.state),
            pending_dirty: Arc::clone(&self.pending_dirty),
        }
    }

    /// The current lifecycle state.
    pub fn lifecycle(&self) -> LifecycleState {
        LifecycleState::from_u8(self.state.load(Ordering::Acquire))
    }

    /// The hash pool's gauge. Its `hashed` count moves while a scan runs, so a
    /// caller waiting on a long scan can tell it from a stuck one.
    pub fn gauge(&self) -> &Arc<PoolGauge> {
        &self.gauge
    }

    /// Orderly close: drain queued work, stop accepting new commands, tear down
    /// the hash pool, and join the worker. Idempotent. `Close` is delivered
    /// through the reserved slot (fair, FIFO, no spin, safe from an async
    /// `Drop`); the subsequent `join` blocks the calling thread until the worker
    /// exits.
    pub fn close(&mut self) -> Result<(), FilesError> {
        let Some(worker) = self.worker.take() else {
            return Ok(());
        };
        self.close_permit
            .take()
            .expect("live worker has a reserved close slot")
            .send(Command::Close);
        match worker.join() {
            Ok(()) => Ok(()),
            Err(_) => Err(FilesError::ActorUnavailable),
        }
    }
}

impl Drop for FilesActor {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

/// A clonable, message-only handle to a [`FilesActor`].
#[derive(Clone)]
pub struct FilesHandle {
    tx: mpsc::Sender<Command>,
    state: Arc<AtomicU8>,
    pending_dirty: Arc<Mutex<PendingDirty>>,
}

impl FilesHandle {
    /// The actor's current lifecycle state.
    pub fn lifecycle(&self) -> LifecycleState {
        LifecycleState::from_u8(self.state.load(Ordering::Acquire))
    }

    /// Scan the workspace, cancellable via `token`.
    pub async fn scan(&self, token: CancellationToken) -> Result<ScanOutcome, FilesError> {
        let (reply, reply_rx) = oneshot::channel();
        self.tx
            .send(Command::Scan { token, reply })
            .await
            .map_err(|_| FilesError::ActorUnavailable)?;
        reply_rx.await.map_err(|_| FilesError::ActorUnavailable)?
    }

    /// Prepare a full scan + diff against the last acknowledged generation.
    /// Cancellable at between-unit boundaries; capture/ack is separate.
    pub async fn reconcile(&self, token: CancellationToken) -> Result<ReconcileRun, FilesError> {
        let (reply, reply_rx) = oneshot::channel();
        self.tx
            .send(Command::Reconcile { token, reply })
            .await
            .map_err(|_| FilesError::ActorUnavailable)?;
        reply_rx.await.map_err(|_| FilesError::ActorUnavailable)?
    }

    /// Reconcile only if a dirty generation is pending.
    pub async fn reconcile_if_dirty(
        &self,
        token: CancellationToken,
    ) -> Result<ReconcileRun, FilesError> {
        let (reply, reply_rx) = oneshot::channel();
        self.tx
            .send(Command::ReconcileIfDirty { token, reply })
            .await
            .map_err(|_| FilesError::ActorUnavailable)?;
        reply_rx.await.map_err(|_| FilesError::ActorUnavailable)?
    }

    /// Notify the actor of a watcher overflow — the injected event source hook.
    /// Sets a sticky dirty flag independent of the command channel, so the mark
    /// can never be lost to backpressure (unlike a `try_send`, which drops on a
    /// full queue). The worker folds the flag into the controller at the top of
    /// each command, before any dirty-clearing capture acknowledgement, so the forced full
    /// rescan is guaranteed. Infallible and non-blocking.
    pub fn notify_overflow(&self) {
        self.pending_dirty
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .mark_full();
    }

    /// Notify the actor of a bounded set of changed workspace-relative paths.
    /// Infallible and non-blocking; exceeding [`MAX_SCOPED_WATCH_HINTS`]
    /// promotes cleanly to a full rescan.
    pub fn notify_paths(&self, paths: Vec<String>) {
        self.pending_dirty
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .mark_paths(paths);
    }

    /// Offer saved files for an early scoped scan, in place of the last offer.
    /// It may be declined, so the caller still owes a notification for them.
    pub fn offer_saved(&self, paths: Vec<String>) {
        let mut pending = self
            .pending_dirty
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if matches!(*pending, PendingDirty::Clean | PendingDirty::Saved(_)) {
            *pending = PendingDirty::Saved(paths);
        }
    }

    /// Ask for a full rescan on the next command, through the same sticky
    /// flag an overflow sets. Infallible and non-blocking.
    pub fn request_rescan(&self) {
        self.notify_overflow();
    }

    /// Offer paths whose record may exist without a manifest entry. See
    /// [`ReconcileController::offer_retire_candidates`]. Commands run in
    /// order, so a reconcile sent after this sees the offer.
    pub async fn offer_retire_candidates(&self, paths: Vec<String>) -> Result<(), FilesError> {
        self.tx
            .send(Command::OfferRetireCandidates { paths })
            .await
            .map_err(|_| FilesError::ActorUnavailable)
    }

    /// The committed manifest's entries a scan matched on disk (see
    /// [`ReconcileController::stat_hints`]), or `None` when the manifest is
    /// still at `unless_revision`. Commands run
    /// in order, so the snapshot reflects every acknowledgement sent before
    /// it.
    pub async fn stat_hints(
        &self,
        unless_revision: Option<u64>,
    ) -> Result<Option<StatHintSnapshot>, FilesError> {
        let (reply, reply_rx) = oneshot::channel();
        self.tx
            .send(Command::StatHints {
                unless_revision,
                reply,
            })
            .await
            .map_err(|_| FilesError::ActorUnavailable)?;
        reply_rx.await.map_err(|_| FilesError::ActorUnavailable)
    }

    /// Snapshot reconcile + pool state.
    pub async fn stats(&self) -> Result<FilesStats, FilesError> {
        let (reply, reply_rx) = oneshot::channel();
        self.tx
            .send(Command::Stats { reply })
            .await
            .map_err(|_| FilesError::ActorUnavailable)?;
        reply_rx.await.map_err(|_| FilesError::ActorUnavailable)
    }

    /// Serialize a completed apply receipt back through the actor. Only the
    /// receipt's successful paths advance; a stale plan is refused. A crashed
    /// receipt must never be acknowledged.
    pub async fn acknowledge_capture(
        &self,
        plan: ReconcilePlan,
        result: CaptureApplyResult,
    ) -> Result<(), FilesError> {
        if !result.completed() {
            return Err(FilesError::StaleReconcilePlan);
        }
        let (reply, reply_rx) = oneshot::channel();
        self.tx
            .send(Command::AcknowledgeCapture {
                receipt: Box::new((plan, result)),
                reply,
            })
            .await
            .map_err(|_| FilesError::ActorUnavailable)?;
        reply_rx.await.map_err(|_| FilesError::ActorUnavailable)?
    }

    /// Reconcile under a deadline. The whole operation — including waiting for
    /// queue space — is bounded by `deadline`; on expiry the shared `token` is
    /// cancelled (stopping the scan at its next between-unit boundary) and
    /// [`FilesError::DeadlineExceeded`] is returned. A reconcile that already
    /// prepared before the deadline is returned, but no generation advances
    /// until its capture receipt is acknowledged. A zero deadline cancels the
    /// token and returns without enqueueing work.
    pub async fn reconcile_with_deadline(
        &self,
        token: CancellationToken,
        deadline: std::time::Duration,
    ) -> Result<ReconcileRun, FilesError> {
        if deadline.is_zero() {
            token.cancel();
            return Err(FilesError::DeadlineExceeded);
        }
        let deadline_at = tokio::time::Instant::now() + deadline;
        let (reply, reply_rx) = oneshot::channel();

        tokio::select! {
            biased;
            sent = self.tx.send(Command::Reconcile { token: token.clone(), reply }) =>
                sent.map_err(|_| FilesError::ActorUnavailable)?,
            () = tokio::time::sleep_until(deadline_at) => {
                token.cancel();
                return Err(FilesError::DeadlineExceeded);
            }
        }

        tokio::select! {
            biased;
            result = reply_rx => result.map_err(|_| FilesError::ActorUnavailable)?,
            () = tokio::time::sleep_until(deadline_at) => {
                token.cancel();
                Err(FilesError::DeadlineExceeded)
            }
        }
    }
}

/// Debug-only guard: [`FilesActor::spawn`] blocks on a startup handshake, which
/// would stall a tokio worker thread. Catch on-runtime misuse cheaply in debug
/// builds (mirrors `dohc-engine-runtime`'s sync-context guard); use
/// [`FilesActor::spawn_async`] from within a runtime.
#[inline]
fn debug_assert_off_runtime() {
    debug_assert!(
        tokio::runtime::Handle::try_current().is_err(),
        "FilesActor::spawn called from within a tokio runtime; use FilesActor::spawn_async"
    );
}

#[allow(clippy::too_many_arguments)]
fn worker_main(
    root: PathBuf,
    bounds: ScanBounds,
    rehydrated: Option<(ScanManifest, ScanGeneration)>,
    paths: Option<Vec<String>>,
    mut rx: mpsc::Receiver<Command>,
    state: Arc<AtomicU8>,
    pending_dirty: Arc<Mutex<PendingDirty>>,
    startup_tx: std::sync::mpsc::SyncSender<Result<Arc<PoolGauge>, FilesError>>,
) {
    // Publish Closed on any exit (declared before the scanner so the scanner —
    // and its hash pool — drops first, then this guard publishes Closed).
    struct ClosedGuard(Arc<AtomicU8>);
    impl Drop for ClosedGuard {
        fn drop(&mut self) {
            self.0
                .store(LifecycleState::Closed.as_u8(), Ordering::Release);
        }
    }
    let _closed_guard = ClosedGuard(Arc::clone(&state));

    let scanner = match Scanner::new(bounds).map(|scanner| scanner.with_paths(paths)) {
        Ok(scanner) => scanner,
        Err(err) => {
            let _ = startup_tx.send(Err(err));
            return;
        }
    };
    let mut controller = match rehydrated {
        Some((manifest, generation)) => ReconcileController::rehydrated(manifest, generation),
        None => ReconcileController::new(),
    };

    state.store(LifecycleState::Ready.as_u8(), Ordering::Release);
    if startup_tx
        .send(Ok(Arc::clone(scanner.pool().gauge())))
        .is_err()
    {
        return;
    }
    drop(startup_tx);

    while let Some(cmd) = rx.blocking_recv() {
        // Fold any sticky watcher-overflow signal into the controller before
        // handling this command, so a dirty mark set during the previous
        // (possibly long) command is never lost — and, critically, is applied
        // before any dirty-clearing capture acknowledgement in this command runs. An overflow
        // that arrives during a reconcile's scan re-sets the flag and is folded
        // at the next command, so a change is never dropped.
        let pending = pending_dirty
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take_for(&cmd);
        match pending {
            PendingDirty::Clean => {}
            PendingDirty::Saved(paths) => controller.saved_paths = paths,
            PendingDirty::Full => controller.mark_dirty(),
            PendingDirty::Paths(paths) => controller.mark_paths_dirty(paths),
        }
        match cmd {
            Command::Scan { token, reply } => {
                let _ = reply.send(scanner.scan(&root, &token));
            }
            Command::Reconcile { token, reply } => {
                let _ = reply.send(controller.reconcile(&scanner, &root, &token));
            }
            Command::ReconcileIfDirty { token, reply } => {
                let _ = reply.send(controller.reconcile_if_dirty(&scanner, &root, &token));
            }
            Command::Stats { reply } => {
                let gauge = scanner.pool().gauge();
                let _ = reply.send(FilesStats {
                    quarantined: controller.quarantined_paths().len(),
                    deferred: controller.deferred_paths().len(),
                    generation: controller.generation(),
                    dirty: controller.is_dirty(),
                    tracked: controller.tracked_len(),
                    max_hash_concurrency: gauge.max_concurrent(),
                    hashed: gauge.hashed(),
                    scoped_scans: controller.scoped_scan_count(),
                    full_scans: controller.full_scan_count(),
                });
            }
            Command::AcknowledgeCapture { receipt, reply } => {
                let (plan, result) = &*receipt;
                let _ = reply.send(controller.acknowledge_capture(plan, result));
            }
            Command::OfferRetireCandidates { paths } => {
                controller.offer_retire_candidates(paths);
            }
            Command::StatHints {
                unless_revision,
                reply,
            } => {
                let revision = controller.manifest_revision();
                let snapshot = (unless_revision != Some(revision)).then(|| StatHintSnapshot {
                    revision,
                    entries: controller.stat_hints(),
                    unread: controller.unread_file_ids(),
                });
                let _ = reply.send(snapshot);
            }
            Command::Close => {
                state.store(LifecycleState::Draining.as_u8(), Ordering::Release);
                break;
            }
        }
    }

    // Drop the scanner (and its hash pool) explicitly before the guard publishes
    // Closed.
    drop(scanner);
    drop(controller);
}

#[cfg(test)]
mod saturation_tests {
    use super::*;
    use dohc_test_scratch::ScratchDir;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn overflow_is_never_lost_even_when_the_queue_is_saturated() {
        let workspace = ScratchDir::new().expect("workspace");
        let actor = FilesActor::spawn_async(workspace.to_path_buf(), ScanBounds::default())
            .await
            .expect("spawn");
        let handle = actor.handle();
        let ReconcileRun::Completed(plan) = handle
            .reconcile(CancellationToken::new())
            .await
            .expect("baseline")
        else {
            panic!("expected completed baseline");
        };
        assert!(plan.ops.is_empty());
        handle
            .acknowledge_capture(
                *plan,
                CaptureApplyResult {
                    applied_paths: Vec::new(),
                    captured: Vec::new(),
                    not_owned_paths: Vec::new(),
                    failed_applies: Vec::new(),
                    deferred_paths: Vec::new(),
                    deferred_retires: Vec::new(),
                    deferred_writes: Vec::new(),
                    held_observations: Vec::new(),
                    crashed_after_durable_boundary: None,
                    degraded: false,
                },
            )
            .await
            .expect("acknowledge empty baseline");
        assert!(!handle.stats().await.expect("baseline stats").dirty);

        // Close already holds one permit. Hold every data permit so no command
        // can enter the channel while overflow is marked.
        assert!(actor.close_permit.is_some());
        let permits = actor
            .tx
            .try_reserve_many(COMMAND_QUEUE_CAPACITY)
            .expect("reserve all data slots");
        let (reply, _reply_rx) = oneshot::channel();
        assert!(matches!(
            actor.tx.try_send(Command::Stats { reply }),
            Err(mpsc::error::TrySendError::Full(_))
        ));
        handle.notify_overflow();
        drop(permits);

        assert!(
            handle.stats().await.expect("stats").dirty,
            "overflow mark lost under queue saturation"
        );
        assert!(matches!(
            handle
                .reconcile_if_dirty(CancellationToken::new())
                .await
                .expect("if-dirty"),
            ReconcileRun::Completed(_)
        ));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_offer_of_saves_ends_when_withdrawn_or_when_a_real_mark_arrives() {
        let workspace = ScratchDir::new().expect("workspace");
        let actor = FilesActor::spawn_async(workspace.to_path_buf(), ScanBounds::default())
            .await
            .expect("spawn");
        let handle = actor.handle();
        let pass = || handle.reconcile_if_dirty(CancellationToken::new());
        let save = |name: &str, text: &str| {
            let path = workspace.join(name);
            std::fs::write(&path, text).expect("save");
            // An old file gets no second look that could stand in for an offer.
            let old = std::time::SystemTime::now() - std::time::Duration::from_mins(1);
            crate::reconcile::fixtures::stamp_file(&path, old);
        };
        let capture = async |run| {
            let ReconcileRun::Completed(plan) = run else {
                panic!("expected a pass: {run:?}");
            };
            let paths: Vec<_> = plan.ops.iter().map(|op| op.path().to_owned()).collect();
            let result = crate::reconcile::fixtures::captured_as_planned(&plan);
            handle
                .acknowledge_capture(*plan, result)
                .await
                .expect("ack");
            paths
        };
        save("a.md", "a");
        save("b.md", "b");
        capture(pass().await.expect("baseline")).await;

        save("a.md", "a, saved");
        handle.offer_saved(vec!["a.md".to_owned()]);
        handle.offer_saved(Vec::new());
        assert!(matches!(pass().await, Ok(ReconcileRun::Converged)));
        handle.offer_saved(vec!["a.md".to_owned()]);
        assert!(!handle.stats().await.expect("stats").dirty);
        assert_eq!(capture(pass().await.expect("early")).await, ["a.md"]);

        // The next pass serves the real mark, and none after it the offer.
        save("a.md", "a, saved again");
        save("b.md", "b, saved");
        handle.offer_saved(vec!["a.md".to_owned()]);
        handle.notify_paths(vec!["b.md".to_owned()]);
        handle.offer_saved(vec!["a.md".to_owned()]);
        assert_eq!(capture(pass().await.expect("real")).await, ["b.md"]);
        assert!(matches!(pass().await, Ok(ReconcileRun::Converged)));
    }
}
