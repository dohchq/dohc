//! The files-into-daemon composition driver: owns the [`FilesActor`], a shared-watch
//! registration, and the reconcile→apply→acknowledge loop that makes
//! capture autonomous — once a root-bound workspace is open, external file
//! changes on disk are noticed and recorded with no RPC involved.
//!
//! Ownership model: the DRIVER TASK owns the files actor and watch registration, so
//! it can tear them down and re-spawn them freely (the policy-flip re-offer
//! below, and the watcher supervision that builds on the same lever).
//! The daemon holds only a [`CaptureDriver`]: a cancellation token, the
//! driver's join handle, and a small observable status snapshot for
//! `watcher.status`. Shutdown is strictly ordered — unregister watch → files.close() →
//! driver exit — and on PER-WORKSPACE close the daemon awaits the driver
//! before closing the store actor, so no capture write can race workspace
//! teardown. (At whole-DAEMON exit the transport's close hook closes actors
//! first; in-flight capture writes fail contained and un-acked, and the
//! post-transport drain joins the threads — see `run_stdio`.)
//!
//! Policy-flip convergence: `.dohc` is unwatched
//! (policy edits generate no watcher events — TS parity), so each drive cycle
//! fingerprints `.dohc/files.toml` + `.dohc/visibility.toml`. On a change the
//! files layer is respawned with a manifest seeded from captured state.
//! Narrowed entries carry a sentinel hash so unchanged paths retire via the
//! sink's NotOwned branch. The seed preserves deletion detection, and paths
//! whose policy widens re-ingest.

use crate::capture_file_ids::{FileIds, Observed};
use crate::capture_folders::{DiskNames, LayerFolders, LayerNames};
use crate::capture_sink::{
    CaptureProvenance, CapturedRoot, CarriedPass, DeferredWrites, FIRST_IMPORT_SUMMARY,
    PolicyState, SecretKeyHealth, SelfWriteSuppression, StoreCaptureSink, StoreCaptureSinkParams,
    absent_error, stored_or_gone,
};
use crate::capture_stat_hints::StatHints;
use crate::{
    CAPTURE_MOMENT_RECORDED_EVENT, CAPTURE_NO_ATOMIC_PLACEMENT_EVENT,
    CAPTURE_OPEN_FILE_MOVED_EVENT, CAPTURE_WRITE_DEFERRED_EVENT, EngineEvents,
};
use dohc_engine_collab::{DocKey, LeaseRegistry};
use dohc_engine_domain::{
    COLLECTION_SCHEMA_FILENAME, CaptureManifestSeedEntry, MAX_SECRET_FILE_BYTES,
};
use dohc_engine_files::{
    CancellationToken, CaptureApplyResult, CaptureOp, FileIdentity, FilesActor, FilesError,
    FilesHandle, ImportPriority, IngestReason, MAX_CAPTURE_BINARY_BYTES, ManifestEntry, PoolGauge,
    ReconcilePlan, ReconcileRun, RespelledFolder, ScanBounds, ScanGeneration, ScanManifest,
    apply_reconcile_plan_cancellable, outgrows_history, take_history_name,
};
use dohc_engine_runtime::actor::{
    CapturePassSettlement, CapturePlacementPath, FolderNames, RespelledFolders,
    RespelledFoldersOutcome,
};
use dohc_engine_runtime::{
    ActorHandle, CollectionReconciliation, NoFaults, RuntimeError, SelfWriteRecorder,
    WorkspaceRootGuard,
};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

/// Serializes every capture reconcile+apply with an active-version switch.
/// A switch owns this mutex from before its forced full scan until after the
/// active-version transaction, so no apply can resolve its destination on the
/// opposite side of that transaction.
pub(crate) type ApplyGate = Arc<tokio::sync::Mutex<()>>;

/// Small workspaces finish their baseline quickly and gain nothing from a
/// partially ready shell. Reserve early import for workspaces whose per-file
/// actor work is large enough for the background tail to be user-visible.
pub const EARLY_IMPORT_MIN_ADDED_FILES: usize = 1_000;

/// Test controls for capture, workspace lifecycle, and version fences.
/// The type exists in every build; production builds allocate no probe state.
#[derive(Clone)]
#[cfg_attr(any(test, feature = "harness"), derive(Default))]
pub struct CaptureApplyProbe {
    #[cfg(test)]
    task_stop: Arc<tokio::sync::Notify>,
    #[cfg(test)]
    task_stop_panics: Arc<std::sync::atomic::AtomicBool>,
    #[cfg(test)]
    capture_batch_wait: Option<Arc<dyn Fn(std::time::Duration) + Send + Sync>>,
    #[cfg(test)]
    pub(crate) observation_root: Option<PathBuf>,
    #[cfg(test)]
    open_install_actor: Arc<std::sync::Mutex<Option<ActorHandle>>>,
    #[cfg(feature = "harness")]
    inner: Arc<CaptureApplyProbeInner>,
    #[cfg(any(test, feature = "harness"))]
    open_install_armed: Arc<std::sync::atomic::AtomicBool>,
    #[cfg(any(test, feature = "harness"))]
    open_install_reached: Arc<tokio::sync::Notify>,
    #[cfg(any(test, feature = "harness"))]
    open_install_release: Arc<tokio::sync::Notify>,
    #[cfg(any(test, feature = "harness"))]
    open_budget_armed: Arc<std::sync::atomic::AtomicBool>,
    #[cfg(any(test, feature = "harness"))]
    open_budget_reached: Arc<tokio::sync::Notify>,
    #[cfg(any(test, feature = "harness"))]
    open_budget_release: Arc<tokio::sync::Notify>,
}

#[cfg(any(test, feature = "harness"))]
impl CaptureApplyProbe {
    pub fn pause_next_open_install(&self) {
        self.open_install_armed.store(true, Ordering::Release);
    }

    pub async fn wait_until_open_install_paused(&self) {
        self.open_install_reached.notified().await;
    }

    pub fn release_open_install(&self) {
        self.open_install_release.notify_one();
    }

    pub fn pause_next_open_budget(&self) {
        self.open_budget_armed.store(true, Ordering::Release);
    }

    pub async fn wait_until_open_budget_paused(&self) {
        self.open_budget_reached.notified().await;
    }

    pub fn release_open_budget(&self) {
        self.open_budget_release.notify_one();
    }
}

#[cfg(feature = "harness")]
struct CaptureApplyProbeInner {
    armed: std::sync::atomic::AtomicBool,
    entered: tokio::sync::Semaphore,
    release: tokio::sync::Semaphore,
    open_wait_entered: tokio::sync::Semaphore,
    open_ready: Mutex<Option<tokio::sync::watch::Receiver<bool>>>,
    fence_armed: std::sync::atomic::AtomicBool,
    fence_entered: tokio::sync::Semaphore,
    fence_release: tokio::sync::Semaphore,
    undo_placement_armed: std::sync::atomic::AtomicBool,
    undo_placement_entered: tokio::sync::Semaphore,
    undo_placement_release: tokio::sync::Semaphore,
    undo_after_fence_armed: std::sync::atomic::AtomicBool,
    undo_after_fence_entered: tokio::sync::Semaphore,
    undo_after_fence_release: tokio::sync::Semaphore,
    commit_armed: std::sync::atomic::AtomicBool,
    commit_entered: tokio::sync::Semaphore,
    commit_release: tokio::sync::Semaphore,
    apply_gate_waiting: tokio::sync::watch::Sender<bool>,
    close_gate_waiting: tokio::sync::watch::Sender<bool>,
    worker_armed: std::sync::atomic::AtomicBool,
    worker_entered: tokio::sync::Semaphore,
    worker_release: (Mutex<bool>, std::sync::Condvar),
    import_commit_armed: std::sync::atomic::AtomicBool,
    import_commit_entered: tokio::sync::Semaphore,
    import_commit_release: (Mutex<bool>, std::sync::Condvar),
    fail_before_worker_armed: std::sync::atomic::AtomicU32,
    version_scan_count: std::sync::atomic::AtomicU64,
    second_look_count: std::sync::atomic::AtomicU64,
    manifest_refresh_count: std::sync::atomic::AtomicU64,
    layer_start_count: std::sync::atomic::AtomicU64,
    layer_start_hashed: std::sync::atomic::AtomicU64,
}

#[cfg(feature = "harness")]
impl Default for CaptureApplyProbeInner {
    fn default() -> Self {
        Self {
            armed: std::sync::atomic::AtomicBool::new(false),
            entered: tokio::sync::Semaphore::new(0),
            release: tokio::sync::Semaphore::new(0),
            open_wait_entered: tokio::sync::Semaphore::new(0),
            open_ready: Mutex::new(None),
            fence_armed: std::sync::atomic::AtomicBool::new(false),
            fence_entered: tokio::sync::Semaphore::new(0),
            fence_release: tokio::sync::Semaphore::new(0),
            undo_placement_armed: std::sync::atomic::AtomicBool::new(false),
            undo_placement_entered: tokio::sync::Semaphore::new(0),
            undo_placement_release: tokio::sync::Semaphore::new(0),
            undo_after_fence_armed: std::sync::atomic::AtomicBool::new(false),
            undo_after_fence_entered: tokio::sync::Semaphore::new(0),
            undo_after_fence_release: tokio::sync::Semaphore::new(0),
            commit_armed: std::sync::atomic::AtomicBool::new(false),
            commit_entered: tokio::sync::Semaphore::new(0),
            commit_release: tokio::sync::Semaphore::new(0),
            apply_gate_waiting: tokio::sync::watch::channel(false).0,
            close_gate_waiting: tokio::sync::watch::channel(false).0,
            worker_armed: std::sync::atomic::AtomicBool::new(false),
            worker_entered: tokio::sync::Semaphore::new(0),
            worker_release: (Mutex::new(false), std::sync::Condvar::new()),
            import_commit_armed: std::sync::atomic::AtomicBool::new(false),
            import_commit_entered: tokio::sync::Semaphore::new(0),
            import_commit_release: (Mutex::new(false), std::sync::Condvar::new()),
            fail_before_worker_armed: std::sync::atomic::AtomicU32::new(0),
            version_scan_count: std::sync::atomic::AtomicU64::new(0),
            second_look_count: std::sync::atomic::AtomicU64::new(0),
            manifest_refresh_count: std::sync::atomic::AtomicU64::new(0),
            layer_start_count: std::sync::atomic::AtomicU64::new(0),
            layer_start_hashed: std::sync::atomic::AtomicU64::new(0),
        }
    }
}

#[cfg(feature = "harness")]
impl CaptureApplyProbe {
    pub fn pause_next_apply(&self) {
        self.inner.armed.store(true, Ordering::Release);
    }

    pub async fn wait_until_paused(&self) {
        self.inner
            .entered
            .acquire()
            .await
            .expect("capture apply probe remains open")
            .forget();
    }

    pub fn release(&self) {
        self.inner.release.add_permits(1);
    }

    pub async fn wait_until_open_waiting(&self) {
        self.inner
            .open_wait_entered
            .acquire()
            .await
            .expect("open readiness probe remains open")
            .forget();
    }

    pub fn is_open_ready(&self) -> bool {
        let open_ready = self
            .inner
            .open_ready
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        *open_ready
            .as_ref()
            .expect("capture driver started")
            .borrow()
    }

    pub fn pause_next_version_fence(&self) {
        self.inner.fence_armed.store(true, Ordering::Release);
    }

    pub async fn wait_until_version_fence_paused(&self) {
        self.inner
            .fence_entered
            .acquire()
            .await
            .expect("version fence probe remains open")
            .forget();
    }

    pub fn release_version_fence(&self) {
        self.inner.fence_release.add_permits(1);
    }

    pub fn pause_next_undo_placement(&self) {
        self.inner
            .undo_placement_armed
            .store(true, Ordering::Release);
    }
    pub async fn wait_until_undo_placement_paused(&self) {
        self.inner
            .undo_placement_entered
            .acquire()
            .await
            .expect("Undo probe open")
            .forget();
    }
    pub fn release_undo_placement(&self) {
        self.inner.undo_placement_release.add_permits(1);
    }

    /// Pauses the next Undo after its fence releases the gates, before Undo's turns start.
    pub fn pause_next_undo_after_fence(&self) {
        self.inner
            .undo_after_fence_armed
            .store(true, Ordering::Release);
    }
    pub async fn wait_until_undo_after_fence_paused(&self) {
        self.inner
            .undo_after_fence_entered
            .acquire()
            .await
            .expect("Undo probe open")
            .forget();
    }
    pub fn release_undo_after_fence(&self) {
        self.inner.undo_after_fence_release.add_permits(1);
    }

    pub fn pause_next_version_commit(&self) {
        self.inner.commit_armed.store(true, Ordering::Release);
    }

    pub async fn wait_until_version_commit_paused(&self) {
        self.inner
            .commit_entered
            .acquire()
            .await
            .expect("version commit probe remains open")
            .forget();
    }

    pub fn release_version_commit(&self) {
        self.inner.commit_release.add_permits(1);
    }

    pub async fn wait_until_apply_gate_waiting(&self) {
        self.inner
            .apply_gate_waiting
            .subscribe()
            .wait_for(|waiting| *waiting)
            .await
            .expect("capture apply probe remains open");
    }

    pub fn is_apply_gate_waiting(&self) -> bool {
        *self.inner.apply_gate_waiting.borrow()
    }

    pub async fn wait_until_close_gate_waiting(&self) {
        self.inner
            .close_gate_waiting
            .subscribe()
            .wait_for(|waiting| *waiting)
            .await
            .expect("workspace close probe remains open");
    }

    fn observe_apply_gate_wait(&self) -> CaptureGateWait<'_> {
        CaptureGateWait::new(&self.inner.apply_gate_waiting)
    }

    pub(crate) fn observe_close_gate_wait(&self) -> CaptureGateWait<'_> {
        CaptureGateWait::new(&self.inner.close_gate_waiting)
    }

    /// Pause the next plain apply worker after it starts but before it calls
    /// the capture sink. The blocking release is deliberate: this seam proves
    /// the async driver can time out while its `done_rx` remains pending.
    pub fn pause_next_apply_worker(&self) {
        self.inner.worker_armed.store(true, Ordering::Release);
    }

    pub async fn wait_until_apply_worker_paused(&self) {
        self.inner
            .worker_entered
            .acquire()
            .await
            .expect("capture apply worker probe remains open")
            .forget();
    }

    pub fn release_apply_worker(&self) {
        let (release, wake) = &self.inner.worker_release;
        *release
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
        wake.notify_one();
    }

    /// Pause a fresh import's apply worker after its next durable unit and
    /// that unit's progress wake.
    pub fn pause_after_next_import_commit(&self) {
        self.inner
            .import_commit_armed
            .store(true, Ordering::Release);
    }

    pub async fn wait_until_import_commit_paused(&self) {
        self.inner
            .import_commit_entered
            .acquire()
            .await
            .expect("import commit probe remains open")
            .forget();
    }

    pub fn release_import_commit(&self) {
        let (release, wake) = &self.inner.import_commit_release;
        *release
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = true;
        wake.notify_one();
    }

    /// Fail each of the next `count` applies before its plain worker starts.
    /// The normal all-failed acknowledgment keeps the plan dirty for a retry.
    pub fn fail_next_applies_before_worker(&self, count: u32) {
        self.inner
            .fail_before_worker_armed
            .store(count, Ordering::Release);
    }

    pub fn version_scan_count(&self) -> u64 {
        self.inner.version_scan_count.load(Ordering::Acquire)
    }

    /// How many applies waited for a second look at the moves they pair.
    pub fn second_look_count(&self) -> u64 {
        self.inner.second_look_count.load(Ordering::Acquire)
    }

    pub fn manifest_refresh_count(&self) -> u64 {
        self.inner.manifest_refresh_count.load(Ordering::Acquire)
    }

    pub fn layer_start_count(&self) -> u64 {
        self.inner.layer_start_count.load(Ordering::Acquire)
    }

    /// Files the most recent files layer hashed while it settled its
    /// baseline, read before that layer released `workspace.open`.
    pub fn layer_start_hashed(&self) -> u64 {
        self.inner.layer_start_hashed.load(Ordering::Acquire)
    }
}

#[cfg(feature = "harness")]
pub(crate) struct CaptureGateWait<'a>(&'a tokio::sync::watch::Sender<bool>);

#[cfg(feature = "harness")]
impl<'a> CaptureGateWait<'a> {
    fn new(waiting: &'a tokio::sync::watch::Sender<bool>) -> Self {
        waiting.send_replace(true);
        Self(waiting)
    }
}

#[cfg(feature = "harness")]
impl Drop for CaptureGateWait<'_> {
    fn drop(&mut self) {
        self.0.send_replace(false);
    }
}

impl CaptureApplyProbe {
    pub(crate) fn pause_open_install_if_armed(&self, _actor: &ActorHandle) {
        #[cfg(any(test, feature = "harness"))]
        if self.open_install_armed.swap(false, Ordering::AcqRel) {
            #[cfg(test)]
            {
                *crate::lock(&self.open_install_actor) = Some(_actor.clone());
            }
            self.open_install_reached.notify_one();
            tokio::runtime::Handle::current().block_on(self.open_install_release.notified());
        }
    }

    pub(crate) fn pause_open_budget_if_armed(&self) {
        #[cfg(any(test, feature = "harness"))]
        if self.open_budget_armed.swap(false, Ordering::AcqRel) {
            self.open_budget_reached.notify_one();
            tokio::runtime::Handle::current().block_on(self.open_budget_release.notified());
        }
    }

    async fn pause_if_armed(&self) {
        #[cfg(feature = "harness")]
        {
            if self.inner.armed.swap(false, Ordering::AcqRel) {
                self.inner.entered.add_permits(1);
                self.inner
                    .release
                    .acquire()
                    .await
                    .expect("capture apply probe remains open")
                    .forget();
            }
        }
    }

    async fn pause_initial_if_armed(&self, _cancel: &CancellationToken) {
        #[cfg(feature = "harness")]
        {
            if self.inner.armed.swap(false, Ordering::AcqRel) {
                self.inner.entered.add_permits(1);
                tokio::select! {
                    biased;
                    () = _cancel.cancelled() => {}
                    permit = self.inner.release.acquire() => {
                        permit.expect("capture apply probe remains open").forget();
                    }
                }
            }
        }
    }

    pub(crate) async fn pause_version_fence_if_armed(&self) {
        #[cfg(feature = "harness")]
        {
            if self.inner.fence_armed.swap(false, Ordering::AcqRel) {
                self.inner.fence_entered.add_permits(1);
                self.inner
                    .fence_release
                    .acquire()
                    .await
                    .expect("version fence probe remains open")
                    .forget();
            }
        }
    }

    pub(crate) async fn pause_undo_placement_if_armed(&self) {
        #[cfg(feature = "harness")]
        if self
            .inner
            .undo_placement_armed
            .swap(false, Ordering::AcqRel)
        {
            self.inner.undo_placement_entered.add_permits(1);
            self.inner
                .undo_placement_release
                .acquire()
                .await
                .expect("Undo probe open")
                .forget();
        }
    }

    pub(crate) async fn pause_undo_after_fence_if_armed(&self) {
        #[cfg(feature = "harness")]
        if self
            .inner
            .undo_after_fence_armed
            .swap(false, Ordering::AcqRel)
        {
            self.inner.undo_after_fence_entered.add_permits(1);
            self.inner
                .undo_after_fence_release
                .acquire()
                .await
                .expect("Undo probe open")
                .forget();
        }
    }

    pub(crate) async fn pause_version_commit_if_armed(&self) {
        #[cfg(feature = "harness")]
        {
            if self.inner.commit_armed.swap(false, Ordering::AcqRel) {
                self.inner.commit_entered.add_permits(1);
                self.inner
                    .commit_release
                    .acquire()
                    .await
                    .expect("version commit probe remains open")
                    .forget();
            }
        }
    }

    fn pause_worker_if_armed(&self) {
        #[cfg(feature = "harness")]
        {
            if !self.inner.worker_armed.swap(false, Ordering::AcqRel) {
                return;
            }
            self.inner.worker_entered.add_permits(1);
            let (release, wake) = &self.inner.worker_release;
            let mut released = release
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            while !*released {
                released = wake
                    .wait(released)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            *released = false;
        }
    }

    fn pause_after_import_commit_if_armed(&self) {
        #[cfg(feature = "harness")]
        {
            if !self.inner.import_commit_armed.swap(false, Ordering::AcqRel) {
                return;
            }
            self.inner.import_commit_entered.add_permits(1);
            let (release, wake) = &self.inner.import_commit_release;
            let mut released = release
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            while !*released {
                released = wake
                    .wait(released)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
            *released = false;
        }
    }

    #[cfg(test)]
    pub(crate) fn stop_task_for_test(&self, panic: bool) {
        self.task_stop_panics.store(panic, Ordering::Release);
        self.task_stop.notify_one();
    }

    #[cfg(test)]
    async fn stop_task_if_requested(&self) {
        self.task_stop.notified().await;
        assert!(
            !self.task_stop_panics.load(Ordering::Acquire),
            "capture task test panic"
        );
    }

    fn fail_before_worker_if_armed(&self) -> bool {
        #[cfg(feature = "harness")]
        {
            self.inner
                .fail_before_worker_armed
                .fetch_update(Ordering::AcqRel, Ordering::Acquire, |left| {
                    left.checked_sub(1)
                })
                .is_ok()
        }
        #[cfg(not(feature = "harness"))]
        {
            false
        }
    }

    pub(crate) fn record_version_scan(&self) {
        #[cfg(feature = "harness")]
        {
            self.inner.version_scan_count.fetch_add(1, Ordering::AcqRel);
        }
    }

    fn record_second_look(&self) {
        #[cfg(feature = "harness")]
        {
            self.inner.second_look_count.fetch_add(1, Ordering::AcqRel);
        }
    }

    fn record_manifest_refresh(&self) {
        #[cfg(feature = "harness")]
        {
            self.inner
                .manifest_refresh_count
                .fetch_add(1, Ordering::AcqRel);
        }
    }

    fn record_layer_start(&self) {
        #[cfg(feature = "harness")]
        {
            self.inner.layer_start_count.fetch_add(1, Ordering::AcqRel);
        }
    }

    fn record_layer_start_hashed(&self, _hashed: u64) {
        #[cfg(feature = "harness")]
        {
            self.inner
                .layer_start_hashed
                .store(_hashed, Ordering::Release);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SwitchReconcileError {
    Cancelled,
    Unavailable,
    Degraded(Vec<String>),
    ApplyFailed,
    /// History can't take in this file, protected or under a new name, because
    /// of its size.
    TooLarge {
        path: String,
        bytes: u64,
        limit: u64,
    },
}

/// How often the driver polls the dirty flag. Cheap when converged (one
/// actor round-trip returning `Converged` without touching the filesystem);
/// the watcher's debounce means sub-interval changes coalesce anyway.
const DRIVE_INTERVAL: std::time::Duration = std::time::Duration::from_millis(500);

/// How long after dohc's last delete or move the Collections are checked for
/// a record that went unseen. The watcher settles and a pass runs within it.
const RECORD_DEPARTURE_SETTLE: std::time::Duration = std::time::Duration::from_millis(1_000);

/// The restart backoff schedule after a failed files-layer start or a
/// permanently lost watch. Doubling from [`DRIVE_INTERVAL`] and capped, so a
/// root that cannot be watched at all (deleted, permissions, handle
/// exhaustion) stops burning a scan attempt twice a second forever.
const RESTART_BACKOFF_CAP: std::time::Duration = std::time::Duration::from_secs(8);

/// Consecutive restart failures before the driver declares the watch
/// TERMINAL. Eight escalating attempts is ~30s of widening retries — long
/// enough that no transient condition reaches it, short enough that a real
/// one is reported while the user is still at their desk.
const MAX_RESTART_ATTEMPTS: u32 = 8;

/// How often a TERMINAL driver still probes for recovery. Slow enough to cost
/// nothing, present so a root that comes back is picked up without the caller
/// having to close and reopen the workspace.
const TERMINAL_PROBE_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

/// How often the driver starts another degraded rescan cycle (up to
/// `DEGRADED_RESCAN_BACKOFF` scans) while paths sit in the quarantine. The
/// controller stops rescanning them after a few identical failures, and the
/// watcher ignores the engine's own writes, so a failure that clears without
/// a file event (a lock released, a restored store) needs this retry.
const QUARANTINE_RETRY_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

/// The least time between two writes of `.dohc/engine/capture-stat-hints`
/// after clean passes. The baseline and a layer's stop write whenever the
/// hints changed, so a short session still leaves them for the next open.
const STAT_HINTS_PERSIST_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

/// How long to wait before the next files-layer start attempt, given the
/// number of consecutive failures so far. Pure so the schedule is testable
/// without waiting out a real minute of backoff.
pub(crate) fn restart_delay(consecutive_failures: u32) -> std::time::Duration {
    if consecutive_failures == 0 {
        return DRIVE_INTERVAL;
    }
    if is_terminal(consecutive_failures) {
        return TERMINAL_PROBE_INTERVAL;
    }
    let factor = 1u32
        .checked_shl(consecutive_failures - 1)
        .unwrap_or(u32::MAX);
    DRIVE_INTERVAL
        .checked_mul(factor)
        .unwrap_or(RESTART_BACKOFF_CAP)
        .min(RESTART_BACKOFF_CAP)
}

/// Whether this many consecutive failures means the watch is TERMINAL: the
/// driver stops the fast cadence and stops reporting capture as merely
/// degraded.
fn is_terminal(consecutive_failures: u32) -> bool {
    consecutive_failures >= MAX_RESTART_ATTEMPTS
}

/// How many extra cycles the startup baseline may take to settle before
/// `workspace.open` is released anyway (degraded). Bounds open latency while
/// keeping the common transient-failure case ordered.
const BASELINE_SETTLE_ATTEMPTS: u32 = 3;

/// A fresh workspace may open while its initial import continues, but that
/// background work must not leave the observable phase stuck at `Importing`
/// forever. The apply is cancelled at this edge and still drained in place so
/// its worker, apply gate, and mandatory reconcile acknowledgment stay owned.
const EARLY_IMPORT_APPLY_DEADLINE: std::time::Duration = std::time::Duration::from_secs(120);
/// How long a plan that found files moved waits before it applies. A save
/// that renames the old file aside and then writes the new one has written
/// it by then, so the sink finds the old path back and records no move.
const MOVE_SECOND_LOOK: std::time::Duration = std::time::Duration::from_secs(1);
/// How much longer that plan waits for an open page to let a moved file go.
const MOVED_PAGE_CLOSE: std::time::Duration = std::time::Duration::from_secs(2);

/// What one driver tick observed about the files layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TickObservation {
    /// Reconciled (or converged) with a live watch: the layer works.
    /// `clean` is false when the tick's own apply reported failures, which
    /// must stay visible as degradation rather than being cleared by the very
    /// tick that raised it.
    Healthy { clean: bool },
    /// The OS watch is permanently gone.
    WatchLost,
    /// The files actor died under us.
    ActorLost,
    /// The reconcile itself failed while the layer stayed up.
    ReconcileFailed,
    /// `files.toml`/`visibility.toml` changed: an intentional restart, not a
    /// failure, so it must never feed the backoff.
    PolicyChanged,
}

/// What the loop does with its layer after a tick.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LayerAction {
    Keep,
    /// Stop the layer; the next iteration rebuilds it after the backoff.
    Drop,
}

/// Supervision state for the files layer: how many consecutive times it has
/// failed to start or lost its watch, and what that means for cadence and
/// reported health.
#[derive(Default)]
struct RestartTracker {
    consecutive_failures: u32,
}

impl RestartTracker {
    /// A start failed, or a started layer's watch was found dead. Escalates
    /// the backoff and, past [`MAX_RESTART_ATTEMPTS`], reports TERMINAL.
    fn record_failure(&mut self, status: &DriverStatus) {
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        status.record_failure_transition(is_terminal(self.consecutive_failures));
    }

    /// The layer survived a full tick with a live watch. This is the only
    /// reset: clearing the streak at start time instead would let a watch that
    /// dies immediately after every start flap at the fast cadence forever —
    /// exactly the case the streak exists to bound. It is also the only exit
    /// from TERMINAL, which is what makes the slow probe a recovery path
    /// rather than a graveyard.
    fn record_healthy_tick(&mut self, status: &DriverStatus, clean: bool) {
        self.consecutive_failures = 0;
        status.record_healthy_transition(clean);
    }

    /// How long to wait before the next attempt.
    fn delay(&self) -> std::time::Duration {
        restart_delay(self.consecutive_failures)
    }

    fn failures(&self) -> u32 {
        self.consecutive_failures
    }

    /// Fold one tick's observation into supervision state and say what to do
    /// with the layer. The decision point: every failure mode routes through
    /// here so none can quietly escape the backoff.
    fn observe(&mut self, observation: TickObservation, status: &DriverStatus) -> LayerAction {
        match observation {
            TickObservation::Healthy { clean } => {
                self.record_healthy_tick(status, clean);
                LayerAction::Keep
            }
            // A dead watch or actor is unrecoverable in place: drop the layer
            // and let the backoff govern the rebuild. The failure transition
            // is one store (running off, degraded on, terminal per streak),
            // so no reader can observe it half-applied.
            TickObservation::WatchLost | TickObservation::ActorLost => {
                self.record_failure(status);
                LayerAction::Drop
            }
            // The layer is kept while the failure might be transient, but the
            // tick failed — `running` reads false until a tick completes,
            // which is exactly what a status consumer should see for a layer
            // that exists but is making no progress. Once terminal, rebuild
            // rather than polling a wedged layer forever.
            TickObservation::ReconcileFailed => {
                self.record_failure(status);
                if is_terminal(self.consecutive_failures) {
                    LayerAction::Drop
                } else {
                    LayerAction::Keep
                }
            }
            // A policy edit is deliberate. It must not escalate toward
            // terminal, and it must not reset a real failure streak either.
            TickObservation::PolicyChanged => LayerAction::Drop,
        }
    }
}

/// The current files layer's hash gauge. A restarted layer replaces it, so its
/// count can go down; readers look for movement, not growth.
#[derive(Clone, Default)]
pub(crate) struct ScanGauge(Arc<Mutex<Option<Arc<PoolGauge>>>>);

impl ScanGauge {
    fn set(&self, gauge: &Arc<PoolGauge>) {
        *self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(Arc::clone(gauge));
    }

    /// Files the current layer has hashed. It moves while a scan runs.
    pub(crate) fn hashed(&self) -> u64 {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .map_or(0, |gauge| gauge.hashed() as u64)
    }
}

/// Observable driver state for the `watcher.status` RPC and tests.
///
/// One atomic word, deliberately: with separate atomics per flag, no
/// writer-side store ordering can stop a reader from loading one flag before
/// a transition and the other after it, so a reader could observe
/// `running && terminal`. A single word makes every read a consistent
/// snapshot and every transition one store.
#[derive(Default)]
pub(crate) struct DriverStatus {
    bits: std::sync::atomic::AtomicU8,
    deferred_writes: std::sync::Mutex<DeferredWrites>,
    /// Files past the size History keeps, whose older version it had when
    /// capture last looked. Every start finds them again.
    outgrown: std::sync::Mutex<BTreeSet<String>>,
    /// Which file each path was at the newest look, while that look isn't the
    /// running layer's: a version change's scan, or a layer that stopped. The
    /// next layer's first look replaces it. Protected files' are kept nowhere
    /// else, so one that waits under its old name is followed only while dohc
    /// is open.
    newest_ids: std::sync::Mutex<Option<FileIds>>,
    /// What the current layer's scans found of folders stored under another
    /// name. `None` until its opening scan has looked.
    folders: std::sync::Mutex<Option<LayerFolders>>,
    /// See [`DriverStatus::renamed_folders`].
    folders_renamed: std::sync::Mutex<DiskNames>,
    /// When dohc last deleted or moved a file that can be a record. See
    /// [`DriverStatus::record_file_left`].
    record_file_left_at: std::sync::Mutex<Option<std::time::Instant>>,
    collection_lease_held: std::sync::atomic::AtomicBool,
    collection_release_generation: std::sync::atomic::AtomicU64,
    lease_offer_seen: std::sync::atomic::AtomicU64,
    secret_key: std::sync::Mutex<SecretKeyStatus>,
}

/// What capture knows about the workspace's secret key since it opened the
/// workspace.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) enum SecretKeyStatus {
    /// No run has loaded the key, failed to, or finished clean yet.
    #[default]
    Unchecked,
    /// The key loaded, or a clean run left no protected file waiting on it.
    Clear,
    /// Why protected files can't be captured, as a stable code.
    Unavailable(&'static str),
}

/// The files layer (actor + watcher + loop) is up and driving.
const STATUS_RUNNING: u8 = 1 << 0;
/// The watcher reported a disruption, a reconcile or apply failed, or the
/// files layer could not (re)start. Cleared by the next fully clean tick
/// (reconcile completed, apply clean, no fresh watcher disruption) — current
/// health, not an event log.
const STATUS_DEGRADED: u8 = 1 << 1;
/// The files layer failed [`MAX_RESTART_ATTEMPTS`] times in a row. Capture is
/// not running and not expected to resume on its own timescale; the slow
/// recovery probe still runs, so this is a report, not a grave.
const STATUS_TERMINAL: u8 = 1 << 2;
/// An apply observed an unreadable policy (held ops). Folded into the drive
/// loop's unknown-fingerprint tracking so the policy-recovery rebuild fires
/// even when the blip was visible only inside the apply window.
const STATUS_POLICY_HOLD: u8 = 1 << 3;
/// Collection state may need reconciliation without a membership op in the
/// current file plan (startup, conflict, or version transition). The driver
/// consumes this bit before attempting reconciliation and re-arms it on
/// failure, so a transition racing the attempt remains pending.
const STATUS_COLLECTION_RECONCILE_PENDING: u8 = 1 << 4;
const STATUS_PHASE_SHIFT: u8 = 5;
const STATUS_PHASE_MASK: u8 = 0b11 << STATUS_PHASE_SHIFT;
/// The early-import apply deadline elapsed while `start_layer` was still
/// draining. Bare starts cannot claim running while this bit is set; the next
/// healthy tick clears it while making that claim.
const STATUS_INITIAL_APPLY_TIMED_OUT: u8 = 1 << 7;

/// Truth about the one-time startup capture barrier. Once `Ready`, ordinary
/// later watcher passes never take the workspace back behind this barrier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CapturePhase {
    Starting,
    Importing,
    Ready,
    Degraded,
}

impl CapturePhase {
    fn bits(self) -> u8 {
        let value = match self {
            Self::Starting => 0,
            Self::Importing => 1,
            Self::Ready => 2,
            Self::Degraded => 3,
        };
        value << STATUS_PHASE_SHIFT
    }

    fn from_bits(bits: u8) -> Self {
        match (bits & STATUS_PHASE_MASK) >> STATUS_PHASE_SHIFT {
            1 => Self::Importing,
            2 => Self::Ready,
            3 => Self::Degraded,
            _ => Self::Starting,
        }
    }

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Importing => "importing",
            Self::Ready => "ready",
            Self::Degraded => "degraded",
        }
    }
}

/// A consistent point-in-time view of the driver, decoded from one atomic
/// load. Any consumer that needs more than one flag must go through this —
/// composing the per-flag getters performs separate loads, and a reader
/// interleaving with a transition could still assemble the contradictory
/// running && terminal tuple the single-word representation exists to kill.
#[derive(Debug, Clone, Copy)]
pub(crate) struct StatusSnapshot {
    pub(crate) running: bool,
    pub(crate) degraded: bool,
    pub(crate) terminal: bool,
    pub(crate) phase: CapturePhase,
}

impl DriverStatus {
    pub(crate) fn deferred_writes(&self) -> Vec<String> {
        crate::lock(&self.deferred_writes).keys().cloned().collect()
    }

    pub(crate) fn outgrown(&self) -> Vec<String> {
        crate::lock(&self.outgrown).iter().cloned().collect()
    }

    /// The disk and History agree on these new names for folders: dohc gave
    /// them on disk at the app's request, or History took them from the disk.
    /// The next look starts a new layer that knows them.
    pub(crate) fn renamed_folders(&self, names: DiskNames) {
        crate::lock(&self.folders_renamed).extend(names);
    }

    /// What the disk called its folders at the last look, which saw `paths`.
    fn disk_names<'a>(&self, paths: impl Iterator<Item = &'a str>) -> DiskNames {
        let paths: Vec<String> = match &*crate::lock(&self.folders) {
            Some(folders) => paths
                .filter_map(|path| folders.settled_path(path))
                .collect(),
            None => paths.map(str::to_owned).collect(),
        };
        let mut names = DiskNames::of(paths.iter().map(String::as_str));
        names.extend(crate::lock(&self.folders_renamed).clone());
        names
    }

    pub(crate) fn secret_key(&self) -> SecretKeyStatus {
        *crate::lock(&self.secret_key)
    }

    /// Keep the reason from a failed key load until a run loads the key, or
    /// a clean run shows that no protected file is waiting on it. A busy
    /// store says nothing new about the key, so it keeps the last status.
    fn record_secret_key(&self, health: SecretKeyHealth, clean: bool) {
        let mut status = crate::lock(&self.secret_key);
        match health {
            SecretKeyHealth::Unavailable(failure) => {
                if let Some(code) = failure.code() {
                    *status = SecretKeyStatus::Unavailable(code);
                }
            }
            SecretKeyHealth::Loaded => *status = SecretKeyStatus::Clear,
            SecretKeyHealth::Untried if clean => *status = SecretKeyStatus::Clear,
            SecretKeyHealth::Untried => {}
        }
    }

    /// One load; all flags decoded from the same word.
    pub(crate) fn snapshot(&self) -> StatusSnapshot {
        let bits = self.bits.load(Ordering::Acquire);
        StatusSnapshot {
            running: bits & STATUS_RUNNING != 0,
            degraded: bits & STATUS_DEGRADED != 0,
            terminal: bits & STATUS_TERMINAL != 0,
            phase: CapturePhase::from_bits(bits),
        }
    }

    fn update(&self, transition: impl Fn(u8) -> u8) {
        // fetch_update never fails with a total closure; the Result is noise.
        let _ = self
            .bits
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |bits| {
                Some(transition(bits))
            });
    }
    // SINGLE-flag conveniences. Correct on their own (one flag cannot
    // self-contradict); combinations must use [`DriverStatus::snapshot`] —
    // which is why production consumers (the RPC handler, flush answers)
    // use the snapshot and these are test-only.
    pub(crate) fn degraded(&self) -> bool {
        self.snapshot().degraded
    }
    #[cfg_attr(not(test), expect(dead_code))]
    pub(crate) fn terminal(&self) -> bool {
        self.snapshot().terminal
    }
    fn set_running(&self, running: bool) {
        self.update(|bits| {
            if running {
                bits | STATUS_RUNNING
            } else {
                bits & !STATUS_RUNNING
            }
        });
    }
    pub(crate) fn mark_degraded(&self) {
        self.update(|bits| bits | STATUS_DEGRADED);
    }
    fn set_initial_phase(&self, phase: CapturePhase) {
        self.update(|bits| (bits & !STATUS_PHASE_MASK) | phase.bits());
    }
    fn mark_initial_ready(&self) {
        self.set_initial_phase(CapturePhase::Ready);
    }
    fn mark_initial_degraded(&self) {
        self.update(|bits| {
            if CapturePhase::from_bits(bits) == CapturePhase::Ready {
                return bits | STATUS_DEGRADED;
            }
            ((bits | STATUS_DEGRADED) & !STATUS_PHASE_MASK) | CapturePhase::Degraded.bits()
        });
    }
    /// The early import exceeded its bounded apply window. The worker is
    /// still draining under the apply gate, so this is degraded rather than a
    /// terminal supervision failure, and capture cannot claim to be running.
    fn mark_initial_apply_timed_out(&self) {
        self.update(|bits| {
            ((((bits & !STATUS_RUNNING) | STATUS_DEGRADED) | STATUS_INITIAL_APPLY_TIMED_OUT)
                & !STATUS_PHASE_MASK)
                | CapturePhase::Degraded.bits()
        });
    }
    fn initial_apply_timed_out(&self) -> bool {
        self.bits.load(Ordering::Acquire) & STATUS_INITIAL_APPLY_TIMED_OUT != 0
    }
    /// A failure: not running, degraded, terminal iff the streak says so —
    /// one store, so no reader can see a half-applied transition.
    fn record_failure_transition(&self, terminal: bool) {
        self.update(|bits| {
            let bits = (bits & !STATUS_RUNNING) | STATUS_DEGRADED;
            if terminal {
                bits | STATUS_TERMINAL
            } else {
                bits & !STATUS_TERMINAL
            }
        });
    }
    /// A healthy tick: running, not terminal, and clean clears degradation —
    /// one store.
    fn record_healthy_transition(&self, clean: bool) {
        self.update(|bits| {
            let mut bits =
                ((bits | STATUS_RUNNING) & !STATUS_TERMINAL) & !STATUS_INITIAL_APPLY_TIMED_OUT;
            if clean {
                bits &= !STATUS_DEGRADED;
                if CapturePhase::from_bits(bits) != CapturePhase::Ready {
                    bits = (bits & !STATUS_PHASE_MASK) | CapturePhase::Ready.bits();
                }
            }
            bits
        });
    }
    fn arm_policy_hold(&self) {
        self.update(|bits| bits | STATUS_POLICY_HOLD);
    }
    /// Consume the hold (test-and-clear in one atomic op).
    fn take_policy_hold(&self) -> bool {
        self.bits.fetch_and(!STATUS_POLICY_HOLD, Ordering::AcqRel) & STATUS_POLICY_HOLD != 0
    }
    pub(crate) fn request_collection_reconcile(&self) {
        self.update(|bits| bits | STATUS_COLLECTION_RECONCILE_PENDING);
    }
    /// dohc deleted or moved a file that can be a record. A pass that has seen
    /// the file finds it gone, but one deleted right after its creation was
    /// never seen, so its record needs a reconcile of its own. It waits until
    /// the deletes stop, so a run of them asks for one and not one each.
    pub(crate) fn record_file_left(&self) {
        *crate::lock(&self.record_file_left_at) = Some(std::time::Instant::now());
    }
    fn take_settled_record_departure(&self) -> bool {
        crate::lock(&self.record_file_left_at)
            .take_if(|at| at.elapsed() >= RECORD_DEPARTURE_SETTLE)
            .is_some()
    }
    fn record_collection_reconciliation(&self, lease_held: bool, release_generation: u64) {
        self.collection_release_generation
            .store(release_generation, Ordering::Relaxed);
        self.collection_lease_held
            .store(lease_held, Ordering::Release);
    }
    fn offer_collection_reconcile_after_release(&self, leases: &LeaseRegistry, workspace_id: &str) {
        if self.collection_lease_held.load(Ordering::Acquire)
            && leases.release_generation(workspace_id)
                != self.collection_release_generation.load(Ordering::Relaxed)
        {
            self.collection_lease_held.store(false, Ordering::Release);
            self.request_collection_reconcile();
        }
    }
    #[cfg(test)]
    fn collection_reconcile_pending(&self) -> bool {
        self.bits.load(Ordering::Acquire) & STATUS_COLLECTION_RECONCILE_PENDING != 0
    }
    /// Take the current request before starting the actor call. A concurrent
    /// transition then sets a fresh bit that this attempt cannot erase.
    fn take_collection_reconcile_request(&self) -> bool {
        self.bits
            .fetch_and(!STATUS_COLLECTION_RECONCILE_PENDING, Ordering::AcqRel)
            & STATUS_COLLECTION_RECONCILE_PENDING
            != 0
    }
}

fn may_publish_early_import(status: &DriverStatus) -> bool {
    status.snapshot().phase == CapturePhase::Starting
}

/// Only the look the home's open waits for reads more files at once. A layer
/// rebuilt in an open home scans beside the person's own work.
fn layer_scan_bounds(status: &DriverStatus) -> ScanBounds {
    if status.snapshot().phase == CapturePhase::Starting {
        ScanBounds::for_opening_look()
    } else {
        ScanBounds::default()
    }
}

#[cfg(test)]
mod startup_contract_tests;

#[cfg(test)]
mod supervision_tests;

/// Loop-level tests. These drive the real `drive_loop` against a scripted
/// environment under paused time, so they observe what the loop actually
/// waits on and rebuilds. The earlier suite asserted on `RestartTracker`
/// alone and stayed green when the loop's cadence was reverted to the very
/// bug it was written for; every test here fails under that mutation.
#[cfg(test)]
mod drive_loop_tests;

pub(crate) struct CaptureDriverSpawnParams {
    pub(crate) observation: Arc<crate::file_observation::FileObservation>,
    pub(crate) root: PathBuf,
    pub(crate) actor: ActorHandle,
    pub(crate) workspace_id: String,
    pub(crate) leases: LeaseRegistry,
    pub(crate) self_writes: SelfWriteSuppression,
    pub(crate) apply_gate: ApplyGate,
    pub(crate) store_freshly_created: bool,
    pub(crate) initial_author_json: Option<String>,
    pub(crate) events: EngineEvents,
    pub(crate) apply_probe: Option<CaptureApplyProbe>,
}

/// The daemon-side handle to one workspace's capture driver.
pub(crate) struct CaptureDriver {
    cancel: CancellationToken,
    task: Option<tokio::task::JoinHandle<()>>,
    status: Arc<DriverStatus>,
    author_json: Arc<Mutex<Option<String>>>,
    /// Bounded: a caller flood means capture is already busy doing exactly
    /// what flush asks for; excess callers wait for a slot.
    flush_tx: tokio::sync::mpsc::Sender<tokio::sync::oneshot::Sender<FlushOutcome>>,
    /// Resolves at the first safe open point: before apply only for the strict
    /// fresh all-Added import, otherwise after the startup baseline settles or
    /// degrades. The phase remains the source of truth after this one-shot
    /// readiness edge.
    open_ready: tokio::sync::watch::Receiver<bool>,
    /// Invalidates the live files layer after an out-of-band forced reconcile.
    /// The epoch is sampled into each layer; a mismatch makes the old layer
    /// restart before it may apply again.
    refresh_epoch: Arc<std::sync::atomic::AtomicU64>,
    live_files: LiveFiles,
    apply_probe: Option<CaptureApplyProbe>,
    scan: ScanGauge,
    /// Paths `ydoc.open` is waiting on while a fresh import runs.
    import_priority: Arc<ImportPriority>,
}

/// A dropped-but-untaken driver must never keep running: cancel on Drop (the
/// task then winds itself down detached).
impl Drop for CaptureDriver {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

impl CaptureDriver {
    /// Spawn the files layer for a ROOT-BOUND workspace. Must only be
    /// called after `bind_root` succeeded: the sink writes through the bound
    /// store actor, and an unbound root must never spawn a watcher.
    pub(crate) fn spawn(params: CaptureDriverSpawnParams) -> CaptureDriver {
        Self::spawn_in_phase(params, CapturePhase::Starting)
    }

    /// Spawn a driver that starts in `phase`. A replacement for a stopped
    /// driver passes that driver's [`CaptureDriver::replacement_phase`].
    pub(crate) fn spawn_in_phase(
        params: CaptureDriverSpawnParams,
        phase: CapturePhase,
    ) -> CaptureDriver {
        let CaptureDriverSpawnParams {
            observation,
            root,
            actor,
            workspace_id,
            leases,
            self_writes,
            apply_gate,
            store_freshly_created,
            initial_author_json,
            events,
            apply_probe,
        } = params;
        let initial_links_hold = actor.hold_link_drain();
        let cancel = CancellationToken::new();
        let status = Arc::new(DriverStatus::default());
        status.set_initial_phase(phase);
        let initial_lease_generation = leases.release_generation(&workspace_id);
        status
            .lease_offer_seen
            .store(initial_lease_generation, Ordering::Release);
        let author_json = Arc::new(Mutex::new(initial_author_json));
        let (open_ready_tx, open_ready) = tokio::sync::watch::channel(false);
        #[cfg(feature = "harness")]
        if let Some(probe) = &apply_probe {
            *probe
                .inner
                .open_ready
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(open_ready.clone());
        }
        let (flush_tx, flush_rx) = tokio::sync::mpsc::channel(8);
        let refresh_epoch = Arc::new(std::sync::atomic::AtomicU64::new(0));
        let scan = ScanGauge::default();
        let drive_scan = scan.clone();
        let driver_probe = apply_probe.clone();
        let drive_cancel = cancel.clone();
        let drive_status = Arc::clone(&status);
        let drive_author_json = Arc::clone(&author_json);
        let drive_refresh_epoch = Arc::clone(&refresh_epoch);
        let live_files = LiveFiles::default();
        let drive_live_files = Arc::clone(&live_files);
        let import_priority = Arc::new(ImportPriority::new({
            let events = events.clone();
            let workspace_id = workspace_id.clone();
            let probe = apply_probe.clone();
            move || {
                events.emit_import_progress(&workspace_id);
                if let Some(probe) = &probe {
                    probe.pause_after_import_commit_if_armed();
                }
            }
        }));
        let drive_import_priority = Arc::clone(&import_priority);
        #[cfg(test)]
        let stop_probe = apply_probe.clone();
        let task = tokio::spawn(async move {
            let mut env = RealEnv {
                observation,
                root,
                initial_links_hold: Some(initial_links_hold),
                actor,
                lease_releases_seen: initial_lease_generation,
                workspace_id,
                leases,
                status: Arc::clone(&drive_status),
                author_json: drive_author_json,
                self_writes,
                apply_gate,
                store_freshly_created,
                open_ready_tx: open_ready_tx.clone(),
                refresh_epoch: drive_refresh_epoch,
                live_files: drive_live_files,
                events,
                apply_probe,
                scan: drive_scan,
                import_priority: drive_import_priority,
                no_atomic_placement_announced: false,
                first_import: None,
                carried: None,
                rules: None,
                quarantine_retry_at: None,
                stat_hints: StatHintsState::default(),
                names: LayerNames::default(),
                disk_names: None,
            };
            let run = drive_loop(
                &mut env,
                drive_cancel,
                drive_status,
                open_ready_tx,
                flush_rx,
            );
            #[cfg(not(test))]
            run.await;
            #[cfg(test)]
            tokio::select! {
                () = run => {}
                () = async {
                    let Some(probe) = stop_probe else {
                        return std::future::pending().await;
                    };
                    probe.stop_task_if_requested().await;
                } => {}
            }
        });
        CaptureDriver {
            cancel,
            task: Some(task),
            status,
            author_json,
            flush_tx,
            open_ready,
            refresh_epoch,
            live_files,
            apply_probe: driver_probe,
            scan,
            import_priority,
        }
    }

    /// The files layer's hash gauge, for a caller waiting on the startup scan.
    pub(crate) fn scan_gauge(&self) -> ScanGauge {
        self.scan.clone()
    }

    /// A clonable handle for `capture.flush`: the RPC layer clones it out of
    /// the handle lock and awaits outside, so a long flush never blocks the
    /// daemon's workspace table.
    pub(crate) fn flush_sender(
        &self,
    ) -> tokio::sync::mpsc::Sender<tokio::sync::oneshot::Sender<FlushOutcome>> {
        self.flush_tx.clone()
    }

    pub(crate) fn set_author_json(&self, author_json: Option<String>) {
        *self
            .author_json
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = author_json;
    }

    pub(crate) fn author_json(&self) -> Option<String> {
        self.author_json
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Wait for the first point at which handing out the workspace handle is
    /// safe. This is normally the settled baseline; only a proven fresh import
    /// can publish `Importing` before its bounded actor batches finish.
    pub(crate) async fn wait_for_open_ready(&self) {
        let mut open_ready = self.open_ready.clone();
        while !*open_ready.borrow() {
            let changed = open_ready.changed();
            #[cfg(feature = "harness")]
            let changed = async {
                tokio::pin!(changed);
                let mut observed = false;
                std::future::poll_fn(|cx| {
                    let result = std::future::Future::poll(changed.as_mut(), cx);
                    if result.is_pending() && !observed {
                        observed = true;
                        if let Some(probe) = &self.apply_probe {
                            probe.inner.open_wait_entered.add_permits(1);
                        }
                    }
                    result
                })
                .await
            };
            if changed.await.is_err() {
                return;
            }
        }
    }

    pub(crate) fn status(&self) -> &Arc<DriverStatus> {
        &self.status
    }

    pub(crate) fn is_finished(&self) -> bool {
        self.task.as_ref().is_some_and(|task| task.is_finished())
    }

    /// A finished task cannot update its status or recover on a later tick.
    pub(crate) fn status_snapshot(&self) -> StatusSnapshot {
        let snapshot = self.status.snapshot();
        if self.is_finished() {
            StatusSnapshot {
                running: false,
                degraded: true,
                terminal: true,
                phase: CapturePhase::Degraded,
            }
        } else {
            snapshot
        }
    }

    /// Capture stopped, and Try again replaces the driver: the task ended, or
    /// it reports degraded or terminal, in any phase. A degraded import loses
    /// its import labels to the replacement's rescan, but no changes. A
    /// replacement's first scan has not stopped, as it starts not degraded.
    pub(crate) fn stopped(&self) -> bool {
        let snapshot = self.status_snapshot();
        snapshot.degraded || snapshot.terminal
    }

    /// The phase a replacement for this driver starts in. A workspace that
    /// reached `Ready` never goes back behind the startup fence. Any other
    /// phase means the first import never finished, so the replacement
    /// reports `Degraded` until its own first scan settles.
    pub(crate) fn replacement_phase(&self) -> CapturePhase {
        match self.status.snapshot().phase {
            CapturePhase::Ready => CapturePhase::Ready,
            CapturePhase::Starting | CapturePhase::Importing | CapturePhase::Degraded => {
                CapturePhase::Degraded
            }
        }
    }

    /// Ask a running fresh import to capture `path` next. It does nothing
    /// once the import is over.
    pub(crate) fn request_import_priority(&self, path: &str) {
        self.import_priority.request(path);
    }

    /// Force the live driver to discard its manifest and rehydrate from the
    /// domain before its next apply. Called while the workspace apply gate is
    /// held, so the epoch change is ordered before that next apply.
    pub(crate) fn request_manifest_refresh(&self) {
        self.refresh_epoch.fetch_add(1, Ordering::AcqRel);
        if let Some(probe) = &self.apply_probe {
            probe.record_manifest_refresh();
        }
    }

    /// The running layer's files actor, or `None` while no layer runs.
    pub(crate) fn live_files(&self) -> Option<FilesHandle> {
        self.live_files
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Signal shutdown without taking the driver handle. Close uses this to
    /// release a capture pass that currently owns the apply gate, then takes
    /// and joins the driver after it acquires that same gate.
    pub(crate) fn request_shutdown(&self) {
        self.cancel.cancel();
    }

    /// Close asked this driver to stop and will take it next.
    pub(crate) fn shutdown_requested(&self) -> bool {
        self.cancel.is_cancelled()
    }

    /// Cancel the loop synchronously and hand back the join handle; the
    /// driver winds itself down (watcher joined, files actor closed) whether
    /// or not the caller awaits. Callers that need ordered teardown await
    /// the handle before closing the store actor.
    pub(crate) fn begin_shutdown(mut self) -> Option<tokio::task::JoinHandle<()>> {
        self.cancel.cancel();
        self.task.take()
    }
}

/// The running layer's files actor, shared with the version fence. The layer
/// sets it before its first pass lets go of the apply gate.
type LiveFiles = Arc<Mutex<Option<FilesHandle>>>;

struct FilesLayer {
    files: FilesActor,
    watcher: crate::file_observation::CaptureWatch,
    policy_fingerprint: Option<u64>,
    refresh_epoch: u64,
}

/// A filesystem result and the physical workspace directory that produced it.
/// The binding is taken before the scan starts and stays with the plan through
/// apply, so a replacement directory at the same pathname cannot donate bytes
/// to an older generation.
struct RootBoundRun {
    captured_root: Arc<CapturedRoot>,
    run: ReconcileRun,
}

fn bind_capture_root(root: &Path) -> Result<Arc<CapturedRoot>, FilesError> {
    CapturedRoot::bind(root)
        .map(Arc::new)
        .map_err(|error| FilesError::InvalidRoot {
            reason: error.reason,
        })
}

async fn reconcile_if_dirty_bound(
    root: &Path,
    files: &FilesHandle,
    cancel: CancellationToken,
) -> Result<RootBoundRun, FilesError> {
    let captured_root = bind_capture_root(root)?;
    let run = files.reconcile_if_dirty(cancel).await?;
    Ok(RootBoundRun { captured_root, run })
}

impl FilesLayer {
    /// Spawn the files actor and attach the watcher; the watcher's startup
    /// reconcile (the full baseline scan) is returned for the caller to
    /// apply through the normal capture path.
    /// Start with a CALLER-SUPPLIED policy fingerprint. The driver reads it
    /// before building the seed, so a policy edit that races startup leaves
    /// the layer holding the older fingerprint and the next tick restarts —
    /// recording the newer one would swallow the edit (the seed would
    /// reflect old policy while the layer claimed to be current).
    #[allow(clippy::too_many_arguments)]
    async fn start_with_fingerprint(
        root: &Path,
        cancel: &CancellationToken,
        bounds: ScanBounds,
        seed: Option<(ScanManifest, ScanGeneration)>,
        policy_fingerprint: Option<u64>,
        refresh_epoch: u64,
        scan: &ScanGauge,
        observation: &Arc<crate::file_observation::FileObservation>,
    ) -> Result<(FilesLayer, RootBoundRun), FilesError> {
        let captured_root = bind_capture_root(root)?;
        let files = FilesActor::spawn_async_with_manifest(root.to_path_buf(), bounds, seed).await?;
        // Before the watcher's initial scan, so the scan's count is readable.
        scan.set(files.gauge());
        let handle = files.handle();
        let initial = async {
            let watcher = observation.attach_capture(handle.clone(), cancel).await?;
            let run = handle.reconcile_if_dirty(cancel.child_token()).await?;
            Ok::<_, FilesError>((watcher, run))
        }
        .await;
        match initial {
            Ok((watcher, run)) => Ok((
                FilesLayer {
                    files,
                    watcher,
                    policy_fingerprint,
                    refresh_epoch,
                },
                RootBoundRun { captured_root, run },
            )),
            Err(err) => {
                let mut files = files;
                let _ = tokio::task::spawn_blocking(move || files.close()).await;
                Err(err)
            }
        }
    }

    /// Unregister capture from the binding watcher, then close the files actor.
    async fn stop(mut self) {
        let _ = tokio::task::spawn_blocking(move || {
            drop(self.watcher);
            let _ = self.files.close();
        })
        .await;
    }
}

/// The only initial plan that can safely continue after `workspace.open`
/// returns. Every path is new to a brand-new store, so capture never claims a
/// foreign head; any retire, changed ingest, degraded observation, or retained
/// path requires the traditional full startup barrier.
fn is_safe_fresh_import_plan(run: &ReconcileRun) -> bool {
    let ReconcileRun::Completed(plan) = run else {
        return false;
    };
    plan.ops.len() >= EARLY_IMPORT_MIN_ADDED_FILES
        && !plan.degraded
        && plan.degraded_paths.is_empty()
        && plan.unconfirmed_removed.is_empty()
        && plan.retained_unread.is_empty()
        && plan.ops.iter().all(|op| {
            matches!(
                op,
                CaptureOp::Ingest {
                    reason: IngestReason::Added,
                    ..
                }
            )
        })
}

/// A cheap change-detector over the two policy files. Content-hash based so
/// touch-without-change does not force a re-offer. Absence is a real,
/// hashable state (no files.toml is simply the default policy); any other
/// read error means the current policy is unknown — returned as `None` so
/// the debounce holds position instead of comparing against a fabricated
/// error-hash, which flapped under an intermittently-locked file.
fn policy_fingerprint(root: &Path) -> Option<u64> {
    use std::hash::{DefaultHasher, Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    for name in ["files.toml", "visibility.toml"] {
        let path = root.join(".dohc").join(name);
        // Mirror the policy reader's refusals: it rejects a symlinked or
        // non-regular-file policy as Unreadable without following it, while a
        // plain read() would follow the link and hash the target's content.
        // Diverging here strands recovery — the sink holds (reader refused)
        // but the fingerprint never reads as unknown, so the None->Some
        // recovery rebuild never fires.
        let refused = match std::fs::symlink_metadata(&path) {
            Ok(meta) => {
                meta.file_type().is_symlink()
                    || !meta.file_type().is_file()
                    // The reader refuses oversize files too; hashing one here
                    // would diverge the same way a followed symlink did.
                    || meta.len() > dohc_engine_runtime::search::POLICY_FILE_MAX_BYTES
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                0u8.hash(&mut hasher);
                continue;
            }
            Err(_) => true,
        };
        let read = if refused {
            Err(())
        } else {
            std::fs::read(&path).map_err(|_| ())
        };
        match read {
            Ok(bytes) => {
                1u8.hash(&mut hasher);
                bytes.hash(&mut hasher);
            }
            // Only files.toml governs capture OWNERSHIP, so only its
            // unreadability makes the fingerprint unknown. An unreadable
            // visibility.toml hashes as a stable marker instead — holding on
            // it would block files.toml edits from ever rebuilding, and the
            // worst it can cause is one debounced re-offer when its
            // readability flips.
            Err(()) if name == "files.toml" => return None,
            Err(()) => 2u8.hash(&mut hasher),
        }
    }
    Some(hasher.finish())
}

/// Why the files layer starts with an empty or populated manifest. Keeping
/// `WorkspaceMissing` distinct from an `Existing` with no manifest is part of the
/// early-open proof: an existing empty workspace must never look fresh by accident.
enum ManifestSeed {
    WorkspaceMissing,
    Existing {
        manifest: Option<(ScanManifest, ScanGeneration)>,
        /// The folder names a scan from this seed lists files under.
        folders: Option<FolderNames>,
    },
}

impl ManifestSeed {
    fn into_scan_seed(self) -> Option<(ScanManifest, ScanGeneration)> {
        match self {
            Self::WorkspaceMissing => None,
            Self::Existing { manifest, .. } => manifest,
        }
    }

    fn is_workspace_missing(&self) -> bool {
        matches!(self, Self::WorkspaceMissing)
    }

    fn folders(&self) -> Option<&FolderNames> {
        match self {
            Self::WorkspaceMissing => None,
            Self::Existing { folders, .. } => folders.as_ref(),
        }
    }
}

/// Build the rehydration seed from the domain's captured state for the
/// version capture will target. A missing workspace is represented
/// explicitly; read failures remain errors and can never authorize early open.
///
/// `hints` lets an entry carry the mtime capture last paired with its exact
/// head, so the first scan reuses that hash for a file nobody touched, and
/// the identity of the file it read then. See [`crate::capture_stat_hints`]
/// and [`crate::capture_file_ids`]. An undo seed never uses them.
///
/// The scan before a version change passes hints with no mtimes, so it hashes
/// every file.
///
/// Except for an undo, the seed carries History's folder names, so the scan
/// lists each file under them (see [`dohc_engine_files::folder_names`]).
///
/// With hints, the seed also lists a head the store leaves off when dohc's
/// last write at its path put exactly that head there and capture's last
/// look there saw exactly those bytes (see
/// [`dohc_engine_domain::capture_manifest_seed_with_last_look`]). A file
/// that differs now was then changed outside dohc, so the scan records the
/// edit or the deletion like any other. Such a head is one dohc wrote and
/// capture has not claimed, for example after a version switch.
async fn manifest_seed(
    root: &Path,
    actor: &ActorHandle,
    workspace_id: &str,
    undo: Option<(&str, &std::collections::HashSet<String>)>,
    hints: Option<&SeedHints>,
) -> Result<ManifestSeed, RuntimeError> {
    let version_id = match actor.active_version_id(workspace_id.to_owned()).await {
        Ok(version_id) => version_id,
        Err(RuntimeError::Domain(dohc_engine_domain::DomainError::WorkspaceNotFound)) => {
            return Ok(ManifestSeed::WorkspaceMissing);
        }
        Err(error) => return Err(error),
    };
    let folders = if undo.is_some() {
        None
    } else {
        actor
            .folder_names_since(workspace_id.to_owned(), None)
            .await?
    };
    let names = folders
        .as_ref()
        .map_or_else(Arc::default, |folders| Arc::clone(&folders.names));
    let (mut entries, last_look) = if let Some((operation, excluded)) = undo {
        // Include authored heads so outside edits reconcile into the affected objects.
        let entries = actor
            .history_operation_capture_seed(workspace_id.to_owned(), operation.to_owned())
            .await?
            .into_iter()
            .filter(|entry| !excluded.contains(&entry.path))
            .collect();
        (entries, Vec::new())
    } else if hints.is_some_and(|hints| !hints.stat_hints.is_empty()) {
        actor
            .capture_manifest_seed_with_last_look(workspace_id.to_owned(), version_id)
            .await?
    } else {
        let entries = actor
            .capture_manifest_seed(workspace_id.to_owned(), version_id)
            .await?;
        (entries, Vec::new())
    };
    if entries.is_empty() && last_look.is_empty() && names.is_empty() {
        return Ok(ManifestSeed::Existing {
            manifest: None,
            folders,
        });
    }
    // Every capture-owned entry is seeded — including paths the current
    // policy narrows out, but with a SENTINEL hash. That single choice
    // satisfies both halves of the policy-flip obligation:
    //   * narrowed and still on disk -> the sentinel can never match the
    //     scanned hash, so the path is re-offered as `Changed` and the
    //     sink's policy branch retires it;
    //   * narrowed and deleted while closed -> it is absent from the listing
    //     but present in the manifest, so the diff emits a Retire.
    // Dropping narrowed entries entirely would lose the second case forever
    // (the scanner enumerates by the hard floor, so such a path would appear
    // in neither the listing nor the manifest).
    let snapshot = dohc_engine_runtime::search::read_engine_search_policy(root);
    // Hints wait while the policy that says which paths are narrowed cannot
    // be read.
    let hints = hints.filter(|_| undo.is_none() && !snapshot.holds_file_capture());
    let policy = snapshot.files_policy;
    if let Some(hints) = hints {
        // A narrowed head would seed the sentinel and could then be retired,
        // so only a tracked one capture last paired with these exact bytes.
        let mut added: Vec<_> = last_look
            .into_iter()
            .filter(|entry| {
                !policy_excludes(&policy, &entry.path)
                    && hints.stat_hints.saw(&entry.path, entry.size, &entry.sha256)
            })
            .collect();
        if hints.provable_only && !added.is_empty() {
            let root = root.to_path_buf();
            let heads = entries.iter().chain(&added);
            let heads: std::collections::HashSet<_> =
                heads.map(|entry| entry.path.clone()).collect();
            added = tokio::task::spawn_blocking(move || stored_or_gone(&root, added, &heads))
                .await
                .unwrap_or_default();
        }
        entries.extend(added);
    }
    if entries.is_empty() && names.is_empty() {
        return Ok(ManifestSeed::Existing {
            manifest: None,
            folders,
        });
    }
    let manifest = ScanManifest::from_entries(entries.into_iter().map(|entry| {
        let (size, sha256, mut mtime_ms) =
            seed_identity(&policy, hints.map(|hints| &hints.stat_hints), &entry);
        let file_identity = hints.and_then(|hints| {
            let ids = &hints.file_ids;
            let saved = ids.remembered_identity(&entry.path, size, mtime_ms, &sha256);
            let Some(newest) = &hints.newest_ids else {
                return saved.or_else(|| ids.last_identity(&entry.path).filter(|_| mtime_ms == 0));
            };
            // The saved time belongs to the file saved with it, so it goes
            // once the newest look found another one there.
            let now = newest.last_identity(&entry.path);
            if now != saved {
                mtime_ms = 0;
            }
            now
        });
        (
            entry.path,
            ManifestEntry {
                size,
                sha256,
                mtime_ms,
                file_identity,
            },
        )
    }))
    .with_history_folders(names);
    Ok(ManifestSeed::Existing {
        manifest: Some((manifest, ScanGeneration(1))),
        folders,
    })
}

/// The seeded `(size, sha256, mtime_ms)` for one captured entry. A narrowed
/// entry carries the sentinel hash. The domain stores no mtime, so an entry
/// reuses the hinted one only for its exact head; `0` never authorizes hash
/// reuse, so the first scan hashes every other file.
fn seed_identity(
    policy: &Option<Vec<dohc_engine_runtime::search::FilesPolicyRule>>,
    hints: Option<&StatHints>,
    entry: &dohc_engine_domain::CaptureManifestSeedEntry,
) -> (u64, String, i64) {
    if policy_excludes(policy, &entry.path) {
        return (entry.size, NARROWED_SEED_SENTINEL_SHA.to_owned(), 0);
    }
    let mtime_ms = hints.map_or(0, |hints| {
        hints.seed_mtime_ms(&entry.path, entry.size, &entry.sha256)
    });
    (entry.size, entry.sha256.clone(), mtime_ms)
}

/// Never a valid hex digest, so a seeded entry carrying it always re-offers.
const NARROWED_SEED_SENTINEL_SHA: &str = "policy-narrowed-reoffer";

/// One policy read for a whole apply run's over-cap evaluations.
/// An unavailable policy holds the run dirty for recovery.
fn read_capture_policy(root: &Path) -> PolicyState {
    let snapshot = dohc_engine_runtime::search::read_engine_search_policy(root);
    if snapshot.holds_file_capture() {
        return PolicyState::Unavailable;
    }
    PolicyState::Known(snapshot.files_policy)
}

/// Whether a known policy narrows `path` out of engine ownership (the secret
/// floor is policy-independent and never narrowed).
pub(crate) fn policy_excludes(
    policy: &Option<Vec<dohc_engine_runtime::search::FilesPolicyRule>>,
    path: &str,
) -> bool {
    let Some(rules) = policy else {
        return false;
    };
    if matches!(
        dohc_engine_files::policy::classify_engine_file_path(path),
        dohc_engine_files::policy::PathClassification::Secret
    ) {
        return false;
    }
    !dohc_engine_runtime::search::resolve_effective_policy(path, Some(rules.as_slice()), None)
        .tracked
}

fn is_collection_record_path(root: &Path, path: &str) -> bool {
    let Some((parent, name)) = path.rsplit_once('/') else {
        // v1 does not admit the workspace root as a collection.
        return false;
    };
    if parent.is_empty() || !dohc_engine_domain::collections::is_collection_markdown_path(name) {
        return false;
    }
    match std::fs::symlink_metadata(root.join(parent).join(COLLECTION_SCHEMA_FILENAME)) {
        Ok(metadata) => metadata.file_type().is_file(),
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ) =>
        {
            false
        }
        // Permission/lock/other uncertainty fails toward reconciliation.
        Err(_) => true,
    }
}

/// Whether a settled file plan changes a schema or removes a record, which
/// always needs a collection reconciliation.
fn collection_reconcile_required(root: &Path, plan: &ReconcilePlan) -> bool {
    plan.ops.iter().any(|op| {
        let path = op.path();
        path.rsplit('/').next() == Some(COLLECTION_SCHEMA_FILENAME)
            || matches!(op, CaptureOp::Retire { .. }) && is_collection_record_path(root, path)
    })
}

/// Written collection records whose canonical id needs comparison with the
/// durable binding after capture. A record dohc created is bound already, and
/// body and ordinary field edits keep their binding, so neither schedules the
/// more expensive collection reconciliation by itself.
fn written_collection_record_paths(root: &Path, plan: &ReconcilePlan) -> Vec<String> {
    plan.ops
        .iter()
        .filter_map(|op| match op {
            CaptureOp::Ingest { path, .. } if is_collection_record_path(root, path) => {
                Some(path.clone())
            }
            _ => None,
        })
        .collect()
}

fn wall_now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}

/// The I/O one driver tick performs, behind a seam so the loop's cadence and
/// restart decisions are testable without a filesystem. Tests that assert
/// only on [`RestartTracker`] miss defects in the timing the loop chooses.
/// The loop is generic over this trait so a fake can drive it under paused
/// time and assert what it waited on.
trait DriverEnv {
    type Layer;

    /// The root's current policy fingerprint; `None` when the policy files
    /// could not be read right now (transient lock/permission error). Unknown
    /// is not a distinct state to compare — the debounce holds position on
    /// it, else an intermittently-locked file alternates real/error hashes
    /// and a genuine edit is never confirmed.
    fn policy_fingerprint(&self) -> Option<u64>;
    /// The fingerprint the layer was built against (`None` if the policy was
    /// unreadable at build time).
    fn layer_fingerprint(&self, layer: &Self::Layer) -> Option<u64>;
    /// The OS watch is permanently gone.
    fn watch_lost(&self, layer: &Self::Layer) -> bool;
    /// Monotone count of watch disruptions this layer's watcher has seen.
    /// A bool here can only be edge-triggered once per layer — after the
    /// first report-and-clear, every later disruption on the same live watch
    /// would be silently swallowed. The loop re-reports whenever the count
    /// moves.
    fn watch_disruptions(&self, layer: &Self::Layer) -> u64;
    /// An out-of-band reconcile invalidated this layer's manifest.
    fn refresh_due(&self, _layer: &Self::Layer) -> bool {
        false
    }

    /// Build a fresh layer and drive its startup baseline to settle.
    async fn start_layer(&mut self, cancel: &CancellationToken) -> Result<Self::Layer, ()>;
    /// One reconcile + apply.
    async fn tick(&mut self, layer: &Self::Layer, cancel: &CancellationToken) -> TickIo;
    async fn stop_layer(&mut self, layer: Self::Layer);
}

/// What one reconcile+apply did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TickIo {
    /// Nothing was dirty: the layer is at QUIESCENCE. This is what a flush
    /// caller is waiting for — distinct from `Applied`, which may leave more
    /// work pending (an apply's own side effects, a change that landed
    /// mid-scan).
    Converged,
    /// The reconcile was cancelled mid-scan (teardown): nothing committed,
    /// dirty stays put. Deliberately distinct from `Converged` — a flush
    /// racing teardown must answer `settled: false`, never read a cancelled
    /// scan as quiescence.
    Cancelled,
    /// The layer was invalidated while this tick waited on the apply gate.
    RefreshRequired,
    /// Reconciled and applied one plan; `clean` is false when the apply
    /// reported failures or the scan itself was degraded.
    Applied { clean: bool },
    /// The collection reconcile used its total busy-retry budget.
    CollectionBusyExhausted,
    /// The files actor died under us.
    ActorLost,
    /// The reconcile failed while the layer stayed up.
    Failed,
}

/// How many reconcile cycles one `capture.flush` may drive before giving up
/// on quiescence. A workspace under continuous external writes never
/// converges; flush must return an honest `settled: false` rather than spin.
const MAX_FLUSH_CYCLES: u32 = 32;

/// What one `capture.flush` could actually promise.
#[derive(Debug, Clone, Copy)]
pub(crate) struct FlushOutcome {
    /// Capture is quiet: the reconcile loop reached converged, and every change
    /// the watcher had reported at entry has been captured, acknowledged, or
    /// deferred to a live document session. A change the watcher has yet to
    /// report is not covered. It does not mean every edit is on disk: a
    /// live Y.Doc's edits can still be on their way, and the session's settle
    /// or close writes them. False means the cycle bound was hit, the layer is
    /// down, or teardown raced the flush.
    pub(crate) settled: bool,
    /// The files layer was up when the flush was answered.
    pub(crate) running: bool,
    /// Same meaning as [`DriverStatus::degraded`].
    pub(crate) degraded: bool,
}

/// Decide whether a policy edit should rebuild the layer this tick.
///
/// A policy rebuild is expensive (fresh actor, fresh watcher, full baseline
/// rescan), so a new fingerprint must hold for one tick before it triggers
/// one. Without the debounce, anything rewriting `files.toml` faster than the
/// drive interval — an agent syncing config, an editor autosaving — drives a
/// full rescan every tick forever, and a transient read error (which hashes
/// differently from any successful read) flaps the rebuild indefinitely.
fn policy_rebuild_due(
    fingerprint: Option<u64>,
    layer_fingerprint: Option<u64>,
    pending: &mut Option<u64>,
) -> bool {
    // Takes the tick's one fingerprint sample — re-reading here let a fast
    // policy toggle differ between the two reads and confirm a pending value
    // that never actually held across ticks.
    //
    // Unknown (unreadable policy) holds the debounce in place: it neither
    // confirms nor cancels a pending edit. Treating the error as a distinct
    // hash instead made an intermittently-locked file alternate
    // real/error/real — the same value never held two consecutive ticks, and
    // a genuine edit was ignored forever.
    let Some(current) = fingerprint else {
        return false;
    };
    if Some(current) == layer_fingerprint {
        *pending = None;
        return false;
    }
    if *pending == Some(current) {
        *pending = None;
        return true;
    }
    *pending = Some(current);
    false
}

/// The driver loop. Owns the files layer end to end; a missing layer (initial
/// or restart failure) is rebuilt after the supervision backoff rather than
/// killing the driver.
async fn drive_loop<E: DriverEnv>(
    env: &mut E,
    cancel: CancellationToken,
    status: Arc<DriverStatus>,
    open_ready_tx: tokio::sync::watch::Sender<bool>,
    mut flush_rx: tokio::sync::mpsc::Receiver<tokio::sync::oneshot::Sender<FlushOutcome>>,
) {
    let mut layer: Option<E::Layer> = None;
    let mut restart = RestartTracker::default();
    let mut first_pass = true;
    // The disruption count already seen (and reported) for the current layer.
    let mut seen_disruptions: u64 = 0;
    let mut pending_policy: Option<u64> = None;
    // Whether the previous pass saw an unknown policy fingerprint. Needed at
    // recovery: ops held during the unknown window failed into the
    // quarantine, and if the policy comes back with the same bytes the
    // equality branch would never rebuild — nothing would ever re-offer the
    // held paths.
    let mut policy_was_unknown = false;
    // A flush caller waiting on this pass; answered exactly once per pass.
    let mut pending_flush: Option<tokio::sync::oneshot::Sender<FlushOutcome>> = None;
    let mut flush_closed = false;
    // The pass deadline is an instant, not a fresh sleep: a flush that
    // interrupts the wait must not reset the remaining backoff, or client
    // flush-polling would push a pending rebuild out forever.
    let mut next_pass_at = tokio::time::Instant::now();

    loop {
        // The cadence, and the only sleep: a healthy driver waits
        // DRIVE_INTERVAL (restart_delay(0)), a failing one waits out its
        // backoff — whether it is about to rebuild the layer or retry a
        // reconcile on a layer it kept. Keeping it here, before every branch,
        // is what stops a failure path from `continue`ing around it and
        // rebuilding hot. Skipped once so `workspace.open` pays no latency.
        if !first_pass {
            tokio::select! {
                biased;
                () = cancel.cancelled() => break,
                // A flush skips the remaining wait: the caller is blocked on
                // this pass, and making it sit out a backoff (up to the 30s
                // terminal probe) is indistinguishable from a hang. The
                // `flush_closed` guard stops a closed channel from turning
                // this select into a hot loop.
                request = flush_rx.recv(), if !flush_closed => {
                    match request {
                        Some(reply) => pending_flush = Some(reply),
                        None => flush_closed = true,
                    }
                }
                () = tokio::time::sleep_until(next_pass_at) => {}
            }
        }
        first_pass = false;
        // A flush may cut the wait short only outside a failure streak (a
        // healthy tick is cheap and the caller is blocked). Mid-streak, an
        // early pass would let flush-polling drive rebuild/retry at the
        // client's poll rate — answer honestly (nothing ticked: settled
        // stays false) and leave the deadline standing; the rebuild still
        // happens exactly on its backoff schedule.
        if pending_flush.is_some()
            && restart.failures() > 0
            && tokio::time::Instant::now() < next_pass_at
        {
            answer_flush(&mut pending_flush, &status, false);
            continue;
        }
        // Answered on every exit from this pass; set true only by a tick
        // sequence that reached CONVERGED.
        let mut flush_settled = false;

        if layer.is_none() {
            match env.start_layer(&cancel).await {
                Ok(fresh) => {
                    // `running` is claimed on a bare start only outside a
                    // failure streak. Mid-streak (including terminal recovery
                    // probes) a start proves nothing — the last N layers also
                    // started and then died — and claiming it here made the
                    // status read running=true && terminal=true for the probe
                    // window. The first healthy tick sets it instead.
                    // `degraded` likewise stays until a fully clean tick.
                    if restart.failures() == 0 && !status.initial_apply_timed_out() {
                        status.set_running(true);
                    }
                    // Baseline for the new layer's watcher (a fresh watcher
                    // counts from zero; taking its current value also holds if
                    // it observed a disruption during its own startup scan).
                    seen_disruptions = env.watch_disruptions(&fresh);
                    pending_policy = None;
                    // A fresh layer read the policy at its own build time; the
                    // previous layer's unknown-policy window must not make the
                    // first readable fingerprint look like a recovery and cost
                    // a spurious rebuild.
                    policy_was_unknown = false;
                    layer = Some(fresh);
                }
                Err(()) => {
                    restart.record_failure(&status);
                    status.mark_initial_degraded();
                }
            }
            // Whether the baseline applied or the start failed, the open
            // barrier releases: the workspace opens (possibly degraded), and
            // callers' first writes are ordered after the startup capture.
            let _ = open_ready_tx.send(true);
        }

        let Some(current) = layer.as_ref() else {
            // No layer to drive: answer honestly rather than holding the
            // caller across a rebuild that may be a terminal probe away.
            answer_flush(&mut pending_flush, &status, false);
            next_pass_at = tokio::time::Instant::now() + restart.delay();
            continue;
        };

        // Classify the tick, then let the tracker decide. Routing every
        // outcome through one decision point is what keeps a failure mode
        // from quietly escaping the backoff.
        let fingerprint = env.policy_fingerprint();
        // The apply path can observe an unreadable policy the loop's own read
        // never sees; it arms `policy_hold`, folded in here so recovery fires
        // for that window too.
        let policy_was_held = status.take_policy_hold();
        let policy_recovered = fingerprint.is_some() && (policy_was_unknown || policy_was_held);
        // An unknown fingerprint carries the state forward by itself; a
        // consumed hold under a still-unknown fingerprint needs no re-arm.
        policy_was_unknown = fingerprint.is_none();
        let observation = if env.refresh_due(current) {
            TickObservation::PolicyChanged
        } else if env.watch_lost(current) {
            // A permanently lost watch tears the layer down; the rebuild
            // re-seeds via its own baseline reconcile, so no change is lost
            // across the gap.
            TickObservation::WatchLost
        } else if policy_recovered && status.degraded() {
            // The policy just became readable again after an unknown window.
            // Ops held during that window (the sink fails them) have been
            // quarantined — and if the recovered bytes equal the layer's
            // fingerprint, the debounce would never rebuild, so nothing
            // would re-offer them. A recovery while degraded costs one
            // rebuild; its baseline re-offers every held path.
            TickObservation::PolicyChanged
        } else if policy_rebuild_due(
            fingerprint,
            env.layer_fingerprint(current),
            &mut pending_policy,
        ) {
            // Policy-flip re-offer: narrowed paths retire, widened paths
            // re-ingest. The rebuild seeds from the rehydrated manifest, not
            // an empty one: an empty baseline cannot emit a Retire for a path
            // deleted from disk in the same window as the policy edit.
            TickObservation::PolicyChanged
        } else {
            // EDGE-triggered on the COUNT: report whenever the watcher has
            // seen disruptions we have not. Folding a sticky signal into
            // `clean` every tick latched `degraded` forever after one
            // recovered blip; edge-triggering a bool reported at most once
            // per layer and then went blind to genuinely new disruptions on
            // the same live watch. The count re-reports each one and still
            // clears within a tick once they stop.
            let disruptions = env.watch_disruptions(current);
            let fresh_disruption = disruptions != seen_disruptions;
            if fresh_disruption {
                seen_disruptions = disruptions;
                status.mark_degraded();
            }
            // A flush drives to quiescence, not one cycle: a single
            // reconcile can leave the layer dirty again (an apply's own side
            // effects, a change landing mid-scan), and a differential harness
            // resumed there would compare a half-captured workspace.
            let cycles = if pending_flush.is_some() {
                MAX_FLUSH_CYCLES
            } else {
                1
            };
            let mut all_clean = true;
            let mut outcome = None;
            for _ in 0..cycles {
                match env.tick(current, &cancel).await {
                    TickIo::Converged => {
                        // Quiescence is real for content — but a policy edit
                        // whose new fingerprint was first seen this pass is
                        // mid-debounce, and ownership may be about to
                        // change. A flush must not certify deterministic
                        // state over it: settled stays false, the caller
                        // polls, and the next pass confirms + rebuilds.
                        flush_settled = pending_policy.is_none();
                        outcome = Some(TickObservation::Healthy {
                            clean: all_clean && !fresh_disruption,
                        });
                        break;
                    }
                    TickIo::Cancelled => {
                        // Teardown raced this pass: nothing settled, and the
                        // next loop iteration exits on the cancel token. No
                        // supervision observation either — a cancelled tick
                        // proves nothing about the layer's health.
                        break;
                    }
                    TickIo::RefreshRequired => {
                        outcome = Some(TickObservation::PolicyChanged);
                        break;
                    }
                    TickIo::Applied { clean } => {
                        all_clean &= clean;
                        outcome = Some(TickObservation::Healthy {
                            clean: all_clean && !fresh_disruption,
                        });
                    }
                    TickIo::CollectionBusyExhausted => {
                        outcome = Some(TickObservation::Healthy { clean: false });
                        break;
                    }
                    TickIo::ActorLost => {
                        outcome = Some(TickObservation::ActorLost);
                        break;
                    }
                    TickIo::Failed => {
                        outcome = Some(TickObservation::ReconcileFailed);
                        break;
                    }
                }
                if cancel.is_cancelled() {
                    break;
                }
            }
            match outcome {
                Some(observation) => observation,
                // Every tick this pass was cancelled: answer the flush
                // honestly (settled stays false) and let the next iteration
                // exit on the cancel token — no health claim either way.
                None => {
                    answer_flush(&mut pending_flush, &status, false);
                    next_pass_at = tokio::time::Instant::now() + restart.delay();
                    continue;
                }
            }
        };

        if restart.observe(observation, &status) == LayerAction::Drop {
            // `running` goes false before the teardown await: stop_layer
            // joins the watcher thread and closes the files actor, and a
            // status reader sampling mid-join must not see running while a
            // terminal streak is being reported.
            status.set_running(false);
            if let Some(dead) = layer.take() {
                env.stop_layer(dead).await;
            }
        }
        answer_flush(&mut pending_flush, &status, flush_settled);
        next_pass_at = tokio::time::Instant::now() + restart.delay();
    }

    // Before the joins, same as the Drop path: stop_layer drains threads,
    // and a status reader mid-join must not see a closing driver as running.
    status.set_running(false);
    if let Some(current) = layer.take() {
        env.stop_layer(current).await;
    }
    // A caller blocked on flush across teardown gets an answer, not a
    // dropped channel to interpret.
    answer_flush(&mut pending_flush, &status, false);
    flush_rx.close();
    while let Ok(reply) = flush_rx.try_recv() {
        let _ = reply.send(FlushOutcome {
            settled: false,
            running: false,
            degraded: status.degraded(),
        });
    }
}

/// Answer a pending flush, if one is waiting. Takes the sender, so a pass
/// answers at most once.
fn answer_flush(
    pending: &mut Option<tokio::sync::oneshot::Sender<FlushOutcome>>,
    status: &DriverStatus,
    settled: bool,
) {
    if let Some(reply) = pending.take() {
        // One snapshot: running and degraded must come from the same load.
        let snapshot = status.snapshot();
        let _ = reply.send(FlushOutcome {
            settled,
            running: snapshot.running,
            degraded: snapshot.degraded,
        });
    }
}

/// Record the quarantine a converged pass left, and rescan on
/// [`QUARANTINE_RETRY_INTERVAL`] while it is not empty.
fn retry_quarantine(
    retry_at: &mut Option<tokio::time::Instant>,
    files: &FilesHandle,
    quarantined: usize,
) {
    let now = tokio::time::Instant::now();
    *retry_at = match *retry_at {
        _ if quarantined == 0 => None,
        Some(due) if now < due => Some(due),
        Some(_) => {
            files.request_rescan();
            Some(now + QUARANTINE_RETRY_INTERVAL)
        }
        None => Some(now + QUARANTINE_RETRY_INTERVAL),
    };
}

/// The real filesystem-backed environment.
struct RealEnv {
    initial_links_hold: Option<dohc_engine_runtime::actor::LinkDrainHold>,
    observation: Arc<crate::file_observation::FileObservation>,
    root: PathBuf,
    actor: ActorHandle,
    workspace_id: String,
    leases: LeaseRegistry,
    /// The lease release count at the last check. Deferred and quarantined
    /// paths are offered again once this moves.
    lease_releases_seen: u64,
    status: Arc<DriverStatus>,
    author_json: Arc<Mutex<Option<String>>>,
    self_writes: SelfWriteSuppression,
    apply_gate: ApplyGate,
    store_freshly_created: bool,
    open_ready_tx: tokio::sync::watch::Sender<bool>,
    refresh_epoch: Arc<std::sync::atomic::AtomicU64>,
    live_files: LiveFiles,
    events: EngineEvents,
    apply_probe: Option<CaptureApplyProbe>,
    scan: ScanGauge,
    import_priority: Arc<ImportPriority>,
    /// Whether this driver already announced that the workspace's drive has
    /// no atomic no-replace rename. Announced once; `watcher.status` stays
    /// the backstop for a dropped event.
    no_atomic_placement_announced: bool,
    /// The correlation id of the workspace's unfinished first import, read
    /// at each layer start from a readable seed.
    first_import: Option<String>,
    /// The paths a rescan found that no pass has recorded yet, until a pass
    /// records them or a pass converges with no file held.
    carried: Option<Arc<CarriedPass>>,
    /// The rules the last pass captured under, or the layer was built with.
    /// A pass under other rules records as a rescan.
    rules: Option<Arc<PolicyState>>,
    /// When the driver next rescans for quarantined paths, while any remain.
    quarantine_retry_at: Option<tokio::time::Instant>,
    /// What the driver knows of `.dohc/engine/capture-stat-hints`.
    stat_hints: StatHintsState,
    /// The folder names the current layer lists files under.
    names: LayerNames,
    /// What the disk called each folder at the last layer's last look. `None`
    /// before the first one ends, when the stat hints say it.
    disk_names: Option<DiskNames>,
}

/// What a driver knows of its workspace's stat-hints and file-ids sidecars.
#[derive(Default)]
struct StatHintsState {
    /// The current layer's manifest revision the sidecars last matched.
    /// Revisions belong to one files actor, so each layer starts at `None`.
    revision: Option<u64>,
    /// The digest of the stat hints on disk, as read or last written.
    digest: Option<[u8; 32]>,
    /// The digest of the file ids on disk, as read or last written.
    file_ids_digest: Option<[u8; 32]>,
    /// The identity of the workspace's root folder, read as the layer
    /// starts. Without one, no file ids are read, and the file is written
    /// with none.
    root_identity: Option<FileIdentity>,
    /// When a clean pass last tried to persist.
    last_attempt: Option<tokio::time::Instant>,
}

/// What the sidecars beside the store give a seed.
#[derive(Default)]
struct SeedHints {
    stat_hints: StatHints,
    file_ids: FileIds,
    /// The identities of a look newer than `file_ids`, which it overrules. An
    /// older look can name a file that is no longer the one at its path.
    newest_ids: Option<FileIds>,
    /// Leave off a head only these hints would add when the scan can't prove
    /// what became of its file (see [`stored_or_gone`]). The scan before a
    /// version change sets this, because a deletion it can't prove refuses the
    /// change.
    provable_only: bool,
}

/// The sidecars as a layer starts: what they give the seed, the digest of
/// each file read, and the root folder's identity.
#[derive(Default)]
struct LoadedHints {
    hints: SeedHints,
    stat_hints_digest: Option<[u8; 32]>,
    file_ids_digest: Option<[u8; 32]>,
    root_identity: Option<FileIdentity>,
}

/// Read the stat hints beside the store, and the file ids when the root
/// folder's identity can be read. Every failure is no hints.
async fn load_seed_hints(
    actor: &ActorHandle,
    workspace_id: &str,
    root: &Path,
    status: &DriverStatus,
) -> LoadedHints {
    let location = actor.location();
    let workspace_id = workspace_id.to_owned();
    let root = root.to_path_buf();
    let newest_ids = crate::lock(&status.newest_ids).clone();
    tokio::task::spawn_blocking(move || {
        let (stat_hints, stat_hints_digest) =
            crate::capture_stat_hints::read_stat_hints(location.folder(), &workspace_id);
        let root_identity = FileIdentity::of_dir(&root);
        let (file_ids, file_ids_digest) = match root_identity {
            Some(root_identity) => crate::capture_file_ids::read_file_ids(
                location.folder(),
                &workspace_id,
                root_identity,
            ),
            None => (FileIds::default(), None),
        };
        LoadedHints {
            hints: SeedHints {
                stat_hints,
                file_ids,
                newest_ids,
                provable_only: false,
            },
            stat_hints_digest,
            file_ids_digest,
            root_identity,
        }
    })
    .await
    .unwrap_or_default()
}

/// What capture last saw on disk, for the scan before a version change: from
/// the running layer, or from the look it saved when none runs. A change it
/// has not recorded yet shows as a difference from this look. It holds no
/// mtimes, so the scan still hashes every file.
async fn last_look(
    root: &Path,
    actor: &ActorHandle,
    workspace_id: &str,
    status: &DriverStatus,
    live_files: Option<FilesHandle>,
) -> SeedHints {
    let live = match live_files {
        Some(files) => files.stat_hints(None).await.ok().flatten(),
        None => None,
    };
    // The identities tell a renamed file that waits under its old name from a
    // deleted one.
    let hints = match live {
        Some(live) => {
            let newest = crate::lock(&status.newest_ids).clone();
            SeedHints {
                newest_ids: newest.or_else(|| Some(FileIds::in_memory(&live))),
                stat_hints: crate::capture_stat_hints::seen(live.entries),
                ..SeedHints::default()
            }
        }
        // No layer, or one that stopped after the fence took its handle.
        None => {
            load_seed_hints(actor, workspace_id, root, status)
                .await
                .hints
        }
    };
    SeedHints {
        stat_hints: hints.stat_hints.without_mtimes(),
        provable_only: true,
        ..hints
    }
}

impl RealEnv {
    fn set_live_files(&self, files: Option<FilesHandle>) {
        *self
            .live_files
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = files;
    }

    /// Write the files actor's current hints and file ids when its manifest
    /// moved since the last write (or `force` is set, such as on shutdown so
    /// policy narrowing immediately purges excluded entries), each only when
    /// it differs from the file on disk. Best effort: a failure is logged and
    /// the next chance tries again.
    async fn persist_stat_hints(&mut self, files: &FilesHandle, force: bool) {
        self.stat_hints.last_attempt = Some(tokio::time::Instant::now());
        let unless_revision = if force {
            None
        } else {
            self.stat_hints.revision
        };
        let Ok(Some(mut snapshot)) = files.stat_hints(unless_revision).await else {
            return;
        };
        if let Some(folders) = &*crate::lock(&self.status.folders) {
            snapshot.entries = folders.settled_entries(snapshot.entries);
            snapshot.unread = folders.settled_entries(snapshot.unread);
        }
        // Without the policy, narrowed paths can't be told apart; wait for it.
        let PolicyState::Known(policy) = read_capture_policy(&self.root) else {
            return;
        };
        let location = self.actor.location();
        let workspace_id = self.workspace_id.clone();
        let on_disk = self.stat_hints.digest;
        let file_ids_on_disk = self.stat_hints.file_ids_digest;
        let root_identity = self.stat_hints.root_identity;
        enum PersistOutcome {
            Written {
                stat_hints: Option<[u8; 32]>,
                file_ids: Option<[u8; 32]>,
            },
            TooLarge,
        }
        let written = tokio::task::spawn_blocking(move || {
            use crate::capture_file_ids::{persistable_file_ids, write_file_ids};
            use crate::capture_stat_hints::{
                digest_of, encode, persistable_hints, write_stat_hints,
            };
            let narrowed = |path: &str| policy_excludes(&policy, path);
            let file_ids = persistable_file_ids(&snapshot.entries, &snapshot.unread, narrowed);
            let hints = persistable_hints(snapshot.entries, narrowed);
            let Some(encoded) = encode(&workspace_id, &hints) else {
                return Ok::<_, std::io::Error>(PersistOutcome::TooLarge);
            };
            let digest = digest_of(&encoded);
            if digest.is_none() || digest != on_disk {
                write_stat_hints(location.folder(), &encoded)?;
            }
            // Past the size bound, the file holds no entries rather than
            // stale ones.
            let encoded_ids = crate::capture_file_ids::encode(
                &workspace_id,
                root_identity,
                &file_ids,
            )
            .or_else(|| {
                crate::capture_file_ids::encode(&workspace_id, root_identity, &FileIds::default())
            });
            // A failure here leaves the stat hints written. The file ids are
            // tried again at the next write: when the manifest next moves, or
            // at shutdown.
            let file_ids_digest = match encoded_ids {
                Some(encoded) => {
                    let file_ids_digest = digest_of(&encoded);
                    if file_ids_digest.is_some() && file_ids_digest == file_ids_on_disk {
                        file_ids_digest
                    } else {
                        match write_file_ids(location.folder(), &encoded) {
                            Ok(()) => file_ids_digest,
                            Err(error) => {
                                eprintln!("engine: could not write capture file ids: {error}");
                                None
                            }
                        }
                    }
                }
                None => file_ids_on_disk,
            };
            Ok(PersistOutcome::Written {
                stat_hints: digest,
                file_ids: file_ids_digest,
            })
        })
        .await;
        match written {
            Ok(Ok(PersistOutcome::Written {
                stat_hints,
                file_ids,
            })) => {
                self.stat_hints.revision = Some(snapshot.revision);
                self.stat_hints.digest = stat_hints;
                self.stat_hints.file_ids_digest = file_ids;
            }
            Ok(Ok(PersistOutcome::TooLarge)) => {
                // Record the revision so periodic ticks do not re-encode the
                // same oversized manifest every 30s until it changes.
                self.stat_hints.revision = Some(snapshot.revision);
                eprintln!("engine: capture stat hints exceed their size bound; skipping save");
            }
            Ok(Err(error)) => eprintln!("engine: could not write capture stat hints: {error}"),
            Err(_) => {}
        }
    }

    fn stat_hints_persist_due(&self) -> bool {
        self.stat_hints
            .last_attempt
            .is_none_or(|last| tokio::time::Instant::now() >= last + STAT_HINTS_PERSIST_INTERVAL)
    }

    /// Announce, once, that a placement in this workspace had to fall back
    /// to a check-then-rename.
    fn announce_no_atomic_placement(&mut self) {
        if self.no_atomic_placement_announced
            || !dohc_engine_files::workspace_lacks_atomic_placement(&self.root)
        {
            return;
        }
        self.no_atomic_placement_announced = true;
        self.events.emit(
            CAPTURE_NO_ATOMIC_PLACEMENT_EVENT,
            serde_json::json!({ "workspaceId": self.workspace_id }),
        );
    }

    fn capture_author(&self) -> Option<String> {
        self.author_json
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// Context for a live watcher-batch apply: default provenance (per-file
    /// "Updated <basename>" summaries, no correlation id), except for a file
    /// an unfinished first import has not recorded yet, or one a baseline
    /// found and left. A pass that reads rules other than the last
    /// pass's records as a rescan.
    fn apply_context(&self) -> ApplyRunContext<'_> {
        ApplyRunContext {
            layer_rules: self.rules.clone(),
            ..self.apply_context_with(CaptureProvenance {
                first_import: self.first_import.clone(),
                carried: self.carried.clone(),
                ..CaptureProvenance::default()
            })
        }
    }

    fn apply_context_with(&self, provenance: CaptureProvenance) -> ApplyRunContext<'_> {
        ApplyRunContext {
            root: &self.root,
            actor: &self.actor,
            workspace_id: &self.workspace_id,
            leases: &self.leases,
            status: &self.status,
            self_writes: &self.self_writes,
            author_json: self.capture_author(),
            provenance,
            events: self.events.clone(),
            apply_probe: self.apply_probe.clone(),
            import_priority: None,
            layer_rules: None,
        }
    }

    /// Context for the startup baseline. Only a fresh import lets waiting
    /// callers steer it; every other baseline keeps the full open barrier.
    fn initial_apply_context(
        &self,
        provenance: &CaptureProvenance,
        early_import: bool,
    ) -> ApplyRunContext<'_> {
        ApplyRunContext {
            import_priority: early_import.then(|| Arc::clone(&self.import_priority)),
            ..self.apply_context_with(provenance.clone())
        }
    }

    async fn initial_settle_deadline(&self) {
        tokio::time::sleep(EARLY_IMPORT_APPLY_DEADLINE).await;
    }

    /// Rename in History the folders a person renamed on disk, those whose time
    /// has come. Called where [`follow_disk_names`] may be.
    async fn follow_renames_on_disk(&self) {
        let now = tokio::time::Instant::now();
        let due = crate::lock(&self.status.folders)
            .as_ref()
            .and_then(|folders| folders.due_in_history(now));
        let Some(due) = due else {
            return;
        };
        let refused = follow_disk_names(&self.apply_context(), due).await;
        if let Some(folders) = crate::lock(&self.status.folders).as_mut() {
            folders.tried_in_history(&refused, now);
        }
    }
}

/// Rename the folders on disk whose name changed in History, those whose time
/// has come. Called under the apply gate, after a look has listed their files
/// under History's names. Returns whether any took its name.
async fn follow_history_names(root: &Path, actor: &ActorHandle, status: &DriverStatus) -> bool {
    let now = tokio::time::Instant::now();
    let due = crate::lock(&status.folders)
        .as_ref()
        .and_then(|folders| folders.due(now));
    let Some(due) = due else {
        return false;
    };
    let root = root.to_path_buf();
    let tried = actor.between_writes(move || {
        due.into_iter()
            .map(|folder| {
                let outcome = take_history_name(&root, &folder);
                (folder, outcome)
            })
            .collect()
    });
    let Ok(tried) = tried.await else {
        return false;
    };
    crate::lock(&status.folders)
        .as_mut()
        .is_some_and(|folders| folders.tried(tried, now))
}

/// Rename in History each group of folders a person renamed on disk, as
/// [`LayerFolders::due_in_history`] gives them. Called under the apply gate,
/// after a look has recorded what it could in them. Returns the groups that
/// can't be renamed now.
async fn follow_disk_names(
    context: &ApplyRunContext<'_>,
    groups: Vec<Vec<RespelledFolder>>,
) -> Vec<Vec<RespelledFolder>> {
    let workspace_id = context.workspace_id;
    let Ok(captured_root) = bind_capture_root(context.root) else {
        return groups;
    };
    let mut refused = Vec::new();
    for folders in groups {
        let input = RespelledFolders {
            workspace_id: workspace_id.to_owned(),
            folders: folders.clone(),
            correlation_id: pass_correlation_id("folder-rename"),
            author_json: context.author_json.clone(),
            now_ms: wall_now_ms(),
        };
        let renamed = context.actor.follow_respelled_folders(
            input,
            context.root.to_path_buf(),
            context.leases.clone(),
            Arc::new(NoFaults),
            Arc::clone(&captured_root) as Arc<dyn WorkspaceRootGuard>,
        );
        let files = match renamed.await {
            Ok(RespelledFoldersOutcome::Recorded(files)) => files,
            Ok(RespelledFoldersOutcome::Gone) => continue,
            Ok(RespelledFoldersOutcome::Refused(_)) => {
                refused.push(folders);
                continue;
            }
            Err(error) => {
                eprintln!("engine: a renamed folder could not be recorded: {error}");
                refused.push(folders);
                continue;
            }
        };
        if files.is_empty() {
            continue;
        }
        for (from, _) in &files {
            context.self_writes.forget(workspace_id, from);
        }
        context
            .status
            .renamed_folders(DiskNames::recorded(&folders, &files));
        let paths: Vec<String> = files
            .into_iter()
            .flat_map(|(from, to)| [to, from])
            .collect();
        context.events.emit(
            CAPTURE_MOMENT_RECORDED_EVENT,
            moment_recorded_payload(workspace_id, &paths, &[]),
        );
    }
    refused
}

impl DriverEnv for RealEnv {
    type Layer = FilesLayer;

    fn policy_fingerprint(&self) -> Option<u64> {
        policy_fingerprint(&self.root)
    }
    fn layer_fingerprint(&self, layer: &FilesLayer) -> Option<u64> {
        layer.policy_fingerprint
    }
    fn watch_lost(&self, layer: &FilesLayer) -> bool {
        layer.watcher.is_unavailable()
    }
    fn watch_disruptions(&self, layer: &FilesLayer) -> u64 {
        layer.watcher.disruption_count()
    }
    fn refresh_due(&self, layer: &FilesLayer) -> bool {
        layer.refresh_epoch != self.refresh_epoch.load(Ordering::Acquire)
    }

    async fn start_layer(&mut self, cancel: &CancellationToken) -> Result<FilesLayer, ()> {
        #[cfg(feature = "harness")]
        let mut fence_phase =
            dohc_engine_storage::capture_phase::Phase::new("fenced_capture", None, 0, false);
        let initial_start = matches!(
            self.status.snapshot().phase,
            CapturePhase::Starting | CapturePhase::Importing
        );
        let bounds = layer_scan_bounds(&self.status);
        #[cfg(feature = "harness")]
        let gate_wait = self
            .apply_probe
            .as_ref()
            .map(CaptureApplyProbe::observe_apply_gate_wait);
        let _apply_guard = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                self.status.mark_initial_degraded();
                self.initial_links_hold.take();
                return Err(());
            },
            guard = self.apply_gate.lock() => guard,
        };
        #[cfg(feature = "harness")]
        drop(gate_wait);
        let _links_hold = self.actor.hold_link_drain();
        #[cfg(feature = "harness")]
        let actor_before = self
            .actor
            .capture_phase_totals_for_harness()
            .await
            .map_err(|_| ())?;
        // REHYDRATE the scan manifest from the domain's captured state:
        // against an empty baseline a file deleted while the daemon was down
        // could never emit a Retire and its stale head would stay readable
        // forever. Secrets seed with a sentinel sha (plaintext hashes are
        // never stored) and re-offer once into the encrypted dedupe. A seed
        // failure degrades to the empty baseline (safe: over-capture, never
        // data loss) rather than blocking start.
        //
        // Read the policy fingerprint before the seed: if policy changes
        // between the two, the layer records the older fingerprint and the
        // next tick detects the edit and rebuilds. Recording the newer one
        // would swallow the edit (the seed reflects old policy while the
        // layer claims to be current).
        let fingerprint_before_seed = policy_fingerprint(&self.root);
        self.rules = Some(Arc::new(read_capture_policy(&self.root)));
        let loaded =
            load_seed_hints(&self.actor, &self.workspace_id, &self.root, &self.status).await;
        // A new files actor counts revisions from its own start.
        self.stat_hints.revision = None;
        self.stat_hints.digest = loaded.stat_hints_digest;
        self.stat_hints.file_ids_digest = loaded.file_ids_digest;
        self.stat_hints.root_identity = loaded.root_identity;
        *crate::lock(&self.status.folders) = None;
        let hinted = DiskNames::of(loaded.hints.stat_hints.paths());
        #[cfg(feature = "harness")]
        let mut manifest_phase =
            dohc_engine_storage::capture_phase::Phase::new("manifest_seed", None, 0, false);
        let (seed, seed_loaded) = match manifest_seed(
            &self.root,
            &self.actor,
            &self.workspace_id,
            None,
            Some(&loaded.hints),
        )
        .await
        {
            Ok(seed) => (seed, true),
            Err(_) => {
                // Empty is the conservative capture fallback, but a failed
                // authoritative seed read can never prove a fresh import.
                self.status.mark_degraded();
                let seed = ManifestSeed::Existing {
                    manifest: None,
                    folders: None,
                };
                (seed, false)
            }
        };
        #[cfg(feature = "harness")]
        {
            manifest_phase.finish(if seed_loaded { "loaded" } else { "failed" });
            drop(manifest_phase);
        }
        let workspace_missing = seed.is_workspace_missing();
        self.names = LayerNames::new(seed.folders());
        let refresh_epoch = self.refresh_epoch.load(Ordering::Acquire);
        #[cfg(feature = "harness")]
        let mut scan_phase =
            dohc_engine_storage::capture_phase::Phase::new("initial_scan", None, 0, false);
        let (fresh, initial) = FilesLayer::start_with_fingerprint(
            &self.root,
            cancel,
            bounds,
            seed.into_scan_seed(),
            fingerprint_before_seed,
            refresh_epoch,
            &self.scan,
            &self.observation,
        )
        .await
        .map_err(|_| {
            self.status.mark_initial_degraded();
            self.initial_links_hold.take();
        })?;

        #[cfg(feature = "harness")]
        {
            scan_phase.finish("completed");
            drop(scan_phase);
            if let ReconcileRun::Completed(plan) = &initial.run {
                fence_phase.field("files", plan.ops.len() as u64);
            }
        }
        // EARLY-OPEN PROOF. The binding watcher is attached before the
        // initial capture plan is prepared. Re-read every mutable prerequisite after
        // the scan, then publish Importing in one atomic transition before the
        // first actor batch can be enqueued. Anything uncertain falls back to
        // the settled-baseline barrier below.
        let fingerprint_after_scan = policy_fingerprint(&self.root);
        let refresh_after_scan = self.refresh_epoch.load(Ordering::Acquire);
        let early_import = self.store_freshly_created
            && may_publish_early_import(&self.status)
            && seed_loaded
            && workspace_missing
            && is_safe_fresh_import_plan(&initial.run)
            && fingerprint_before_seed.is_some()
            && fingerprint_after_scan == fingerprint_before_seed
            && refresh_after_scan == refresh_epoch
            && !fresh.watcher.is_unavailable()
            && fresh.watcher.disruption_count() == 0
            && !cancel.is_cancelled();
        if early_import {
            self.status.set_running(true);
            self.status.set_initial_phase(CapturePhase::Importing);
            let _ = self.open_ready_tx.send(true);
        }

        if matches!(&initial.run, ReconcileRun::Completed(_))
            && let Some(probe) = &self.apply_probe
        {
            probe.pause_initial_if_armed(cancel).await;
        }

        if let ReconcileRun::Completed(plan) = &initial.run {
            let mut before = self.disk_names.take().unwrap_or(hinted);
            before.extend(std::mem::take(&mut *crate::lock(
                &self.status.folders_renamed,
            )));
            *crate::lock(&self.status.folders) =
                Some(LayerFolders::new(&plan.respelled_folders, &before));
            self.disk_names = Some(before);
        }

        // The startup baseline is one pass: one correlation id and one
        // summary tie its per-file moments together, retries included, since
        // they finish the same pass. Only the pass that opens the workspace,
        // with a readable seed, knows where its changes came from: a record
        // of the workspace means edits made while dohc was closed. A rebuild
        // while open (lost watch, policy edit) or an unreadable seed only
        // found changes. The first import starts with the pass that finds no
        // record of the workspace and keeps its id across retries, timeouts
        // and restarts until a clean pass ends it (`finish_first_import`).
        // Only a readable seed tells which files capture never recorded. A
        // new layer also performs one collection reconciliation: its
        // in-memory retry bit cannot preserve a failed request across a
        // daemon restart, and a rehydrated manifest may make this plan empty.
        self.status.request_collection_reconcile();
        self.first_import = if !seed_loaded {
            None
        } else if workspace_missing {
            self.actor
                .begin_first_import(self.workspace_id.clone(), pass_correlation_id("reconcile"))
                .await
                .inspect_err(|error| eprintln!("engine: first import start failed: {error}"))
                .ok()
        } else {
            self.actor
                .unfinished_first_import(self.workspace_id.clone())
                .await
                .inspect_err(|error| eprintln!("engine: first import read failed: {error}"))
                .ok()
                .flatten()
        };
        let provenance = startup_provenance(
            initial_start && seed_loaded,
            workspace_missing,
            self.first_import.clone(),
        );
        #[cfg(feature = "harness")]
        fence_phase.field(
            "correlation",
            serde_json::json!(
                provenance
                    .first_import
                    .as_deref()
                    .or(provenance.correlation_id.as_deref())
            ),
        );
        let ((mut settled, left), initial_settle_timed_out) = {
            let initial_cancel = cancel.child_token();
            let initial_settle = async {
                let mut left = BTreeSet::new();
                note_found(&mut left, &initial.run);
                let applied = apply_run(
                    self.initial_apply_context(&provenance, early_import),
                    &fresh.files.handle(),
                    initial,
                    &initial_cancel,
                )
                .await;
                note_recorded(&mut left, &applied.recorded);
                let mut settled = applied.clean;
                // The open barrier must not release on a failed baseline: a
                // caller whose first write lands before the retry could have
                // it overwritten by the retry's capture of stale closed-period
                // disk bytes. Retry a bounded number of times so a persistently
                // failing path degrades the workspace instead of blocking open
                // forever.
                let mut attempts = 0;
                while !settled && attempts < BASELINE_SETTLE_ATTEMPTS {
                    attempts += 1;
                    #[cfg(feature = "harness")]
                    let mut rescan_phase = dohc_engine_storage::capture_phase::Phase::new(
                        "baseline_500ms_rescan",
                        provenance.correlation_id.as_deref(),
                        0,
                        false,
                    );
                    tokio::select! {
                        biased;
                        () = initial_cancel.cancelled() => break,
                        () = tokio::time::sleep(DRIVE_INTERVAL) => {}
                    }
                    #[cfg(feature = "harness")]
                    {
                        rescan_phase.field("attempt", attempts as u64);
                        rescan_phase.finish("waited");
                        drop(rescan_phase);
                    }
                    settled = match reconcile_if_dirty_bound(
                        &self.root,
                        &fresh.files.handle(),
                        initial_cancel.child_token(),
                    )
                    .await
                    {
                        Ok(run) => {
                            note_found(&mut left, &run.run);
                            let applied = apply_run(
                                self.initial_apply_context(&provenance, early_import),
                                &fresh.files.handle(),
                                run,
                                &initial_cancel,
                            )
                            .await;
                            note_recorded(&mut left, &applied.recorded);
                            applied.clean
                        }
                        Err(_) => false,
                    };
                }
                (settled, left)
            };
            tokio::pin!(initial_settle);
            let initial_deadline = self.initial_settle_deadline();
            tokio::pin!(initial_deadline);
            tokio::select! {
                biased;
                result = &mut initial_settle => (result, false),
                () = &mut initial_deadline, if early_import => {
                    initial_cancel.cancel();
                    self.status.mark_initial_apply_timed_out();
                    self.events.emit_initial_settled(&self.workspace_id);
                    // `workspace.open` already received this edge for an early
                    // import. Re-sending is harmless and makes the timeout's
                    // observable transition explicit if that contract changes.
                    let _ = self.open_ready_tx.send(true);
                    (initial_settle.await, true)
                }
            }
        };
        if initial_settle_timed_out {
            settled = false;
        }
        // Later passes record what this baseline found and left with its
        // label.
        self.carried = carry(&provenance, left);
        if settled && !cancel.is_cancelled() {
            finish_first_import(
                &self.actor,
                &self.workspace_id,
                &fresh.files.handle(),
                &mut self.first_import,
            )
            .await;
        }
        let fingerprint_after_apply = policy_fingerprint(&self.root);
        let initial_ready = !initial_settle_timed_out
            && settled
            && seed_loaded
            && !cancel.is_cancelled()
            && fingerprint_before_seed.is_some()
            && fingerprint_after_apply == fingerprint_before_seed
            && self.refresh_epoch.load(Ordering::Acquire) == refresh_epoch
            && !fresh.watcher.is_unavailable()
            && fresh.watcher.disruption_count() == 0;
        #[cfg(feature = "harness")]
        {
            let actor_after = self
                .actor
                .capture_phase_totals_for_harness()
                .await
                .map_err(|_| ())?;
            fence_phase.field("totals", actor_after.delta(&actor_before));
            fence_phase.field("initial_ready", initial_ready);
            fence_phase.finish(if initial_ready { "settled" } else { "degraded" });
        }
        if initial_ready {
            self.status.mark_initial_ready();
        } else {
            self.status.mark_initial_degraded();
        }
        self.initial_links_hold.take();
        if initial_start && !initial_settle_timed_out {
            self.events.emit_initial_settled(&self.workspace_id);
        }
        if let Some(probe) = &self.apply_probe {
            probe.record_layer_start_hashed(self.scan.hashed());
        }
        // Unsafe starts release only here, after the bounded settle attempt.
        // An early import already sent this edge; watch::Sender coalesces it.
        let _ = self.open_ready_tx.send(true);
        if let Some(probe) = &self.apply_probe {
            probe.record_layer_start();
        }
        // This look consumed no identity for a file its seed already matched.
        if self.self_writes.any_pending(&self.workspace_id)
            && let Ok(Some(seen)) = fresh.files.handle().stat_hints(None).await
        {
            let (self_writes, workspace_id) = (self.self_writes.clone(), self.workspace_id.clone());
            let forget = move || self_writes.found_in_place(&workspace_id, &seen.entries);
            // A closed actor makes no more writes, so there is nothing to keep apart.
            let _ = self.actor.between_writes(forget).await;
        }
        self.set_live_files(Some(fresh.files.handle()));
        *crate::lock(&self.status.newest_ids) = None;
        // With the folders this look recorded.
        self.names.changed(&self.actor, &self.workspace_id).await;
        let renamed = !cancel.is_cancelled()
            && follow_history_names(&self.root, &self.actor, &self.status).await;
        if !cancel.is_cancelled() {
            self.follow_renames_on_disk().await;
        }
        // The baseline paired every settled file, so the next open can reuse
        // them even if this session ends before a throttled write.
        drop(_apply_guard);
        drop(_links_hold);
        if renamed || settled && !cancel.is_cancelled() {
            self.persist_stat_hints(&fresh.files.handle(), false).await;
        }
        Ok(fresh)
    }

    async fn tick(&mut self, layer: &FilesLayer, cancel: &CancellationToken) -> TickIo {
        // A write, or a recovery at open, fell back since the last tick; its
        // own rename is what woke this tick.
        self.announce_no_atomic_placement();
        #[cfg(feature = "harness")]
        let gate_wait = self
            .apply_probe
            .as_ref()
            .map(CaptureApplyProbe::observe_apply_gate_wait);
        let _apply_guard = tokio::select! {
            biased;
            () = cancel.cancelled() => return TickIo::Cancelled,
            guard = self.apply_gate.lock() => guard,
        };
        #[cfg(feature = "harness")]
        drop(gate_wait);
        let _links_hold = self.actor.hold_link_drain();
        if self.refresh_due(layer) || !crate::lock(&self.status.folders_renamed).is_empty() {
            return TickIo::RefreshRequired;
        }
        let files = layer.files.handle();
        let release_offer = offer_unrecorded_after_release_with_offer_cursor(
            &self.actor,
            &self.leases,
            &self.workspace_id,
            &mut self.lease_releases_seen,
            &self.status.lease_offer_seen,
            &files,
        )
        .await;
        if release_offer.woke {
            self.actor.offer_released_link_rewrites(&self.workspace_id);
            if let Some(folders) = crate::lock(&self.status.folders).as_mut() {
                folders.page_closed(tokio::time::Instant::now());
            }
        }
        let run = reconcile_if_dirty_bound(&self.root, &files, cancel.child_token()).await;
        let completed = matches!(
            &run,
            Ok(RootBoundRun {
                run: ReconcileRun::Completed(_),
                ..
            })
        );
        if completed && let Some(probe) = &self.apply_probe {
            probe.pause_if_armed().await;
        }
        if let Ok(found) = &run
            && self
                .names
                .are_outdated(&self.actor, &self.workspace_id, &found.run)
                .await
        {
            return TickIo::RefreshRequired;
        }
        if let Ok(found) = &run
            && let ReconcileRun::Completed(plan) = &found.run
            && let Some(folders) = crate::lock(&self.status.folders).as_mut()
        {
            folders.seen(&plan.respelled_folders);
        }
        let tick = match run {
            // Converged means at quiescence — except with a NON-EMPTY
            // quarantine: the controller
            // parks persistently failing paths on its own degraded-rescan
            // backoff and stops self-forcing scans, so "nothing dirty"
            // coexists with "capture has not recovered" — reading that as
            // clean would clear `degraded` over live failures, and would let
            // a flush claim `settled` over them.
            // Cancelled commits nothing (dirty stays put): teardown is
            // racing this tick, and it must not be mistaken for quiescence.
            Ok(RootBoundRun {
                run: ReconcileRun::Cancelled,
                ..
            }) => TickIo::Cancelled,
            Ok(
                run @ RootBoundRun {
                    run: ReconcileRun::Converged,
                    ..
                },
            ) => {
                let applied =
                    apply_run(self.apply_context(), &layer.files.handle(), run, cancel).await;
                after_pass(&mut self.carried, &mut self.rules, &applied);
                if applied.collection_busy_exhausted {
                    return TickIo::CollectionBusyExhausted;
                }
                if !applied.clean || release_offer.offer_pending {
                    return TickIo::Applied { clean: false };
                }
                finish_first_import(
                    &self.actor,
                    &self.workspace_id,
                    &files,
                    &mut self.first_import,
                )
                .await;
                if self.status.degraded() {
                    match layer.files.handle().stats().await {
                        Ok(stats) => {
                            retry_quarantine(
                                &mut self.quarantine_retry_at,
                                &files,
                                stats.quarantined,
                            );
                            if stats.quarantined > 0 {
                                TickIo::Applied { clean: false }
                            } else {
                                TickIo::Converged
                            }
                        }
                        // Same as the Applied arm: a dead actor is reported
                        // as itself, not laundered into an unclean-but-
                        // healthy tick that resets the backoff.
                        Err(_) => TickIo::ActorLost,
                    }
                } else {
                    TickIo::Converged
                }
            }
            Ok(run) => {
                let applied =
                    apply_run(self.apply_context(), &layer.files.handle(), run, cancel).await;
                after_pass(&mut self.carried, &mut self.rules, &applied);
                if applied.collection_busy_exhausted {
                    return TickIo::CollectionBusyExhausted;
                }
                let clean = applied.clean && !release_offer.offer_pending;
                if clean {
                    finish_first_import(
                        &self.actor,
                        &self.workspace_id,
                        &files,
                        &mut self.first_import,
                    )
                    .await;
                }
                // A clean-looking tick with a NON-EMPTY quarantine is not
                // health: the controller parks persistently failing paths on
                // its own degraded-rescan backoff and stops self-forcing
                // scans, so reconcile converges while capture has not
                // recovered — reading that as clean would clear `degraded`
                // over live failures. Only consulted when the tick looks
                // clean while status is degraded (a quarantine cannot form
                // without degraded ticks), so the happy path stays one actor
                // round-trip.
                if clean && self.status.degraded() {
                    match layer.files.handle().stats().await {
                        Ok(stats) => {
                            retry_quarantine(
                                &mut self.quarantine_retry_at,
                                &files,
                                stats.quarantined,
                            );
                            TickIo::Applied {
                                clean: stats.quarantined == 0,
                            }
                        }
                        // The actor died after the reconcile round-trip. An
                        // unclean-but-HEALTHY tick would still reset the
                        // failure streak and re-claim `running` for a dead
                        // layer; report the death itself so the backoff
                        // governs the rebuild.
                        Err(_) => TickIo::ActorLost,
                    }
                } else {
                    TickIo::Applied { clean }
                }
            }
            Err(FilesError::ActorUnavailable) => TickIo::ActorLost,
            Err(_) => TickIo::Failed,
        };
        // A file a live session holds is not recorded yet, so it stays
        // carried until the session lets it go.
        if tick == TickIo::Converged
            && self.carried.is_some()
            && matches!(layer.files.handle().stats().await, Ok(stats) if stats.deferred == 0)
        {
            self.carried = None;
        }
        self.actor
            .retry_pending_link_rewrites(&self.workspace_id)
            .await;
        if completed {
            // With the folders this look recorded.
            self.names.changed(&self.actor, &self.workspace_id).await;
        }
        let renamed = follow_history_names(&self.root, &self.actor, &self.status).await;
        if !cancel.is_cancelled() {
            self.follow_renames_on_disk().await;
        }
        drop(_apply_guard);
        drop(_links_hold);
        if renamed || tick == TickIo::Converged && self.stat_hints_persist_due() {
            self.persist_stat_hints(&files, renamed).await;
        }
        tick
    }

    async fn stop_layer(&mut self, layer: FilesLayer) {
        let files = layer.files.handle();
        self.persist_stat_hints(&files, true).await;
        let seen = files.stat_hints(None).await;
        // A version change may have looked after this layer did.
        if let Ok(Some(seen)) = &seen {
            crate::lock(&self.status.newest_ids).get_or_insert_with(|| FileIds::in_memory(seen));
        }
        if let Some(folders) = &*crate::lock(&self.status.folders)
            && let Ok(Some(seen)) = seen
        {
            let seen = folders.settled_entries(seen.entries);
            self.disk_names = Some(DiskNames::of(seen.iter().map(|entry| entry.path.as_str())));
        }
        self.set_live_files(None);
        layer.stop().await;
    }
}

/// Force the oracle-equivalent pre-switch full scan while the caller owns the
/// workspace's [`ApplyGate`]. A fresh files actor is seeded from the active
/// version so deletions are visible, but no watcher is attached: the normal
/// driver remains alive and simply waits at the gate. `live_files` is that
/// driver's files actor, whose last look (see [`last_look`]) shows a change it
/// has not recorded yet. Degraded listings fail before any safe-subset apply,
/// matching the TypeScript switch path.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn reconcile_full_for_switch(
    root: &Path,
    actor: &ActorHandle,
    workspace_id: &str,
    leases: &LeaseRegistry,
    status: &Arc<DriverStatus>,
    self_writes: &SelfWriteSuppression,
    author_json: Option<String>,
    live_files: Option<FilesHandle>,
    undo: Option<(&str, &std::collections::HashSet<String>)>,
    provenance: CaptureProvenance,
    events: EngineEvents,
    token: CancellationToken,
) -> Result<bool, SwitchReconcileError> {
    let _links_hold = actor.hold_link_drain();
    if token.is_cancelled() {
        return Err(SwitchReconcileError::Cancelled);
    }
    let look = match undo {
        Some(_) => None,
        None => Some(last_look(root, actor, workspace_id, status, live_files).await),
    };
    let seed = manifest_seed(root, actor, workspace_id, undo, look.as_ref())
        .await
        .map_err(|_| SwitchReconcileError::Unavailable)?
        .into_scan_seed();
    let captured_root = bind_capture_root(root).map_err(|_| SwitchReconcileError::Unavailable)?;
    let paths = if let Some((operation, excluded)) = undo {
        let group = actor
            .history_operation(workspace_id.to_owned(), operation.to_owned())
            .await
            .map_err(|_| SwitchReconcileError::Unavailable)?;
        let mut paths: Vec<String> = group
            .moments
            .into_iter()
            .flat_map(|m| std::iter::once(m.path).chain(m.before_path))
            .filter(|path| !excluded.contains(path))
            .collect();
        paths.sort();
        paths.dedup();
        Some(paths)
    } else {
        None
    };
    let files =
        FilesActor::spawn_async_with_paths(root.to_path_buf(), ScanBounds::default(), seed, paths)
            .await
            .map_err(|_| SwitchReconcileError::Unavailable)?;
    let files = FilesActorCloseGuard::new(files);
    let handle = files.handle();
    let mut run = handle
        .reconcile(token.clone())
        .await
        .map_err(|_| SwitchReconcileError::Unavailable);
    let observed = match &run {
        Ok(ReconcileRun::Completed(plan)) => Observed::by(plan),
        _ => Observed::default(),
    };
    let mut recorded = false;
    if undo.is_none()
        && let Ok(ReconcileRun::Completed(plan)) = &mut run
        && !plan.degraded
        && let Err(error) = claim_missed_edits(actor, workspace_id, plan).await
    {
        eprintln!("engine: missed edits could not be checked: {error}");
        run = Err(SwitchReconcileError::ApplyFailed);
    }
    let result = match run {
        Err(error) => Err(error),
        Ok(ReconcileRun::Cancelled) => Err(SwitchReconcileError::Cancelled),
        // `reconcile` is unconditional; only `reconcile_if_dirty` can report
        // Converged. Treat an impossible future contract drift as unavailable
        // rather than silently skipping the mandatory scan.
        Ok(ReconcileRun::Converged) => Err(SwitchReconcileError::Unavailable),
        Ok(ReconcileRun::Completed(plan)) if plan.degraded => {
            status.mark_degraded();
            let mut degraded_paths = plan.degraded_paths;
            degraded_paths.sort();
            degraded_paths.dedup();
            degraded_paths.truncate(8);
            Err(SwitchReconcileError::Degraded(degraded_paths))
        }
        Ok(run) => {
            recorded = true;
            let has_ops = matches!(&run, ReconcileRun::Completed(plan) if !plan.ops.is_empty());
            let respelled = match &run {
                ReconcileRun::Completed(plan) => plan.respelled_folders.clone(),
                _ => Vec::new(),
            };
            let oversized = oversized_secrets(&run);
            let renamed = oversized_moves(&run);
            let context = ApplyRunContext {
                root,
                actor,
                workspace_id,
                leases,
                status,
                self_writes,
                author_json,
                provenance,
                events,
                apply_probe: None,
                import_priority: None,
                layer_rules: None,
            };
            let applied = apply_bound_run_with_handle(
                context.clone(),
                &handle,
                RootBoundRun { captured_root, run },
                &token,
            )
            .await;
            // An unread path changes the manifest only when the policy pass
            // retires it. A pass the policy held fails the apply, and every
            // failure refreshes the manifest.
            let manifest_changed = has_ops || applied.retired_unread;
            let applied = applied.clean;
            // A new file an editor still holds is not recorded yet, and a
            // deleted one is not retired, so the switch would leave it behind.
            let deferred = match handle.stats().await {
                Ok(stats) => stats.deferred > 0,
                Err(_) => true,
            };
            // A version change writes protected files by itself, so one whose
            // text History could not take in stops it.
            let kept_older = {
                let listed = crate::lock(&status.outgrown);
                oversized
                    .into_iter()
                    .find(|(path, _)| !applied || listed.contains(path))
            };
            let kept_older = match kept_older {
                None if undo.is_none() => grown_secret(root, actor, workspace_id).await,
                kept_older => kept_older,
            };
            if let Some((path, bytes)) = kept_older {
                Err(SwitchReconcileError::TooLarge {
                    path,
                    bytes,
                    limit: MAX_SECRET_FILE_BYTES as u64,
                })
            } else if !applied || deferred {
                Err(waiting_under_old_name(actor, workspace_id, status, renamed)
                    .await
                    .unwrap_or(SwitchReconcileError::ApplyFailed))
            } else {
                // A folder a person renamed gets its name in the version about
                // to be left. One that can't be renamed now waits, and gets it
                // in the version that is active by then.
                if let Some(look) = &look
                    && !respelled.is_empty()
                    && !token.is_cancelled()
                {
                    let before = status.disk_names(look.stat_hints.paths());
                    let folders = LayerFolders::new(&respelled, &before);
                    if let Some(due) = folders.due_in_history(tokio::time::Instant::now()) {
                        follow_disk_names(&context, due).await;
                    }
                }
                Ok(manifest_changed)
            }
        }
    };
    // What it saw is newer than the running layer's look, which a new layer now
    // replaces, also when it recorded none of it.
    if undo.is_none()
        && !matches!(result, Ok(false))
        && let Ok(Some(seen)) = handle.stat_hints(None).await
    {
        let mut newest = FileIds::in_memory(&seen);
        newest.add_observed(&observed, recorded);
        *crate::lock(&status.newest_ids) = Some(newest);
    }
    files.close().await;
    result
}

/// Whether the file at `path` is past the size History keeps right now.
pub(crate) fn outgrown_on_disk(root: &Path, path: &str) -> bool {
    std::fs::symlink_metadata(root.join(path))
        .is_ok_and(|entry| entry.is_file() && outgrows_history(path, entry.len()))
}

/// The protected files in `run` that are too large for History to take in.
fn oversized_secrets(run: &ReconcileRun) -> Vec<(String, u64)> {
    let ReconcileRun::Completed(plan) = run else {
        return Vec::new();
    };
    let oversized = plan.ops.iter().filter_map(|op| match op {
        CaptureOp::Ingest { path, size, .. }
            if *size > MAX_SECRET_FILE_BYTES as u64
                && dohc_engine_files::policy::classify_engine_file_path(path)
                    == dohc_engine_files::policy::PathClassification::Secret =>
        {
            Some((path.clone(), *size))
        }
        _ => None,
    });
    oversized.collect()
}

/// The first protected file of the version about to be left that is now too
/// large to save. A scan leaves out one past the size it reads.
async fn grown_secret(
    root: &Path,
    actor: &ActorHandle,
    workspace_id: &str,
) -> Option<(String, u64)> {
    let paths = actor.protected_files(workspace_id.to_owned()).await.ok()?;
    paths.into_iter().find_map(|path| {
        let entry = std::fs::symlink_metadata(root.join(&path)).ok()?;
        (entry.is_file() && outgrows_history(&path, entry.len())).then_some((path, entry.len()))
    })
}

/// The renamed files in `run` past the size History keeps, by new name.
fn oversized_moves(run: &ReconcileRun) -> Vec<(String, u64)> {
    let ReconcileRun::Completed(plan) = run else {
        return Vec::new();
    };
    let moved = plan.ops.iter().filter_map(|op| match op {
        CaptureOp::Ingest { path, size, .. }
            if plan.moves.contains_key(path) && outgrows_history(path, *size) =>
        {
            Some((path.clone(), *size))
        }
        _ => None,
    });
    moved.collect()
}

/// The first of `renamed` that History still has under its old name only. It
/// waits there until a person renames it back or makes it smaller.
async fn waiting_under_old_name(
    actor: &ActorHandle,
    workspace_id: &str,
    status: &DriverStatus,
    renamed: Vec<(String, u64)>,
) -> Option<SwitchReconcileError> {
    let listed: Vec<(String, u64)> = {
        let outgrown = crate::lock(&status.outgrown);
        let listed = renamed
            .into_iter()
            .filter(|(path, _)| outgrown.contains(path));
        listed.collect()
    };
    let paths = listed.iter().map(|(path, _)| path.clone()).collect();
    let synced = actor.synced_files(workspace_id.to_owned(), paths).await;
    let synced = synced.ok()?;
    let (path, bytes) = listed
        .into_iter()
        .find(|(path, _)| !synced.contains(path))?;
    Some(SwitchReconcileError::TooLarge {
        path,
        bytes,
        limit: MAX_CAPTURE_BINARY_BYTES,
    })
}

/// Record an edit capture missed in the version about to be left. The scan
/// offers a file dohc wrote last as `Added`, which capture leaves alone. One
/// with bytes the store lacks becomes `Changed`, so capture records it.
async fn claim_missed_edits(
    actor: &ActorHandle,
    workspace_id: &str,
    plan: &mut ReconcilePlan,
) -> Result<(), RuntimeError> {
    let added: Vec<CaptureManifestSeedEntry> = plan
        .ops
        .iter()
        .filter_map(|op| match op {
            CaptureOp::Ingest {
                path,
                size,
                sha256,
                reason: IngestReason::Added,
                ..
            } => Some(CaptureManifestSeedEntry {
                path: path.clone(),
                size: *size,
                sha256: sha256.clone(),
            }),
            _ => None,
        })
        .collect();
    if added.is_empty() {
        return Ok(());
    }
    let version_id = actor.active_version_id(workspace_id.to_owned()).await?;
    let missed = actor
        .capture_missed_edits(workspace_id.to_owned(), version_id, added)
        .await?;
    for op in &mut plan.ops {
        if let CaptureOp::Ingest { path, reason, .. } = op
            && missed.contains(path)
        {
            *reason = IngestReason::Changed;
        }
    }
    Ok(())
}

/// Cancellation-safe owner for a temporary [`FilesActor`].
///
/// Its `Drop` path must never run `FilesActor::drop` on a Tokio worker because
/// that synchronously joins the actor thread. Ownership is first wrapped in
/// `ManuallyDrop`, then handed to a dedicated plain thread. If thread creation
/// itself fails, the actor is intentionally leaked rather than blocking the
/// runtime during cancellation.
struct FilesActorCloseGuard {
    actor: Option<FilesActor>,
}

impl FilesActorCloseGuard {
    fn new(actor: FilesActor) -> Self {
        Self { actor: Some(actor) }
    }

    fn handle(&self) -> FilesHandle {
        self.actor
            .as_ref()
            .expect("files actor is present")
            .handle()
    }

    fn hand_off_close(&mut self) -> Option<std::thread::JoinHandle<()>> {
        let actor = std::mem::ManuallyDrop::new(self.actor.take()?);
        std::thread::Builder::new()
            .name("dohc-switch-files-close".to_owned())
            .spawn(move || {
                let mut actor = std::mem::ManuallyDrop::into_inner(actor);
                let _ = actor.close();
            })
            .ok()
    }

    async fn close(mut self) {
        if let Some(joiner) = self.hand_off_close() {
            let _ = tokio::task::spawn_blocking(move || joiner.join()).await;
        }
    }
}

impl Drop for FilesActorCloseGuard {
    fn drop(&mut self) {
        let _ = self.hand_off_close();
    }
}

#[derive(Clone)]
struct ApplyRunContext<'a> {
    root: &'a Path,
    actor: &'a ActorHandle,
    workspace_id: &'a str,
    leases: &'a LeaseRegistry,
    status: &'a Arc<DriverStatus>,
    self_writes: &'a SelfWriteSuppression,
    author_json: Option<String>,
    /// Moment provenance stamped on every capture write of this run.
    provenance: CaptureProvenance,
    events: EngineEvents,
    apply_probe: Option<CaptureApplyProbe>,
    /// Set only for a fresh import's baseline.
    import_priority: Option<Arc<ImportPriority>>,
    /// For a live pass, the rules the last pass captured under.
    layer_rules: Option<Arc<PolicyState>>,
}

struct CaptureThreadOutcome {
    unchanged_non_ownable: BTreeSet<String>,
    outgrown: BTreeSet<String>,
    plan: ReconcilePlan,
    result: CaptureApplyResult,
    deferred_writes: DeferredWrites,
    policy_held: bool,
    secret_key: SecretKeyHealth,
    collections: Option<Result<bool, CollectionReconcileFailure>>,
    collection_release_generation: u64,
    /// Automation claims the ordinary file captures committed.
    automation_claims: Vec<dohc_engine_domain::AutomationClaim>,
    pending_placement_paths: Vec<CapturePlacementPath>,
    provenance: CaptureProvenance,
    /// The rules the pass's capture read.
    rules: PolicyState,
}

const OFFLINE_RECONCILE_SUMMARY: &str = "Changed while dohc was closed";
const RESCAN_SUMMARY: &str = "Found changes in the folder";

/// TS parity (`reconcile-${createId()}`): one actor-neutral correlation id
/// ties a startup pass's per-file moments together as a group without
/// inventing an author. The first import's own files take its stored id, so
/// the pass that opens a new workspace mints none: any other change it finds
/// happened while dohc was running.
fn startup_provenance(
    opening: bool,
    workspace_missing: bool,
    first_import: Option<String>,
) -> CaptureProvenance {
    let summary = match (opening, workspace_missing) {
        (true, true) if first_import.is_some() => {
            return CaptureProvenance {
                first_import,
                ..CaptureProvenance::default()
            };
        }
        (true, true) => FIRST_IMPORT_SUMMARY,
        (true, false) => OFFLINE_RECONCILE_SUMMARY,
        (false, _) => RESCAN_SUMMARY,
    };
    CaptureProvenance {
        summary: Some(summary.to_owned()),
        correlation_id: Some(pass_correlation_id("reconcile")),
        first_import,
        carried: None,
    }
}

fn record_as_rescan(provenance: &mut CaptureProvenance) {
    if provenance.summary.is_none() {
        provenance.summary = Some(RESCAN_SUMMARY.to_owned());
        provenance.correlation_id = Some(pass_correlation_id("reconcile"));
    }
}

/// Add the paths a scan found: the ones it plans to capture and the ones it
/// could not read.
fn note_found(left: &mut BTreeSet<String>, run: &ReconcileRun) {
    if let ReconcileRun::Completed(plan) = run {
        left.extend(found_paths(plan));
    }
}

fn found_paths(plan: &ReconcilePlan) -> impl Iterator<Item = String> + '_ {
    plan.ops
        .iter()
        .map(|op| op.path().to_owned())
        .chain(plan.degraded_paths.iter().cloned())
}

/// Remove the paths a pass recorded or found it does not own.
fn note_recorded(left: &mut BTreeSet<String>, recorded: &[String]) {
    for path in recorded {
        left.remove(path);
    }
}

/// Stop carrying a baseline's label for the paths a later pass recorded.
fn carry_past(carried: &mut Option<Arc<CarriedPass>>, recorded: &[String]) {
    let Some(pass) = carried.as_mut() else {
        return;
    };
    let paths = &mut Arc::make_mut(pass).paths;
    note_recorded(paths, recorded);
    if paths.is_empty() {
        *carried = None;
    }
}

/// What a labeled baseline found and left, for later passes to record with
/// its label.
fn carry(provenance: &CaptureProvenance, left: BTreeSet<String>) -> Option<Arc<CarriedPass>> {
    (provenance.summary.is_some() && !left.is_empty()).then(|| {
        Arc::new(CarriedPass {
            summary: provenance.summary.clone(),
            correlation_id: provenance.correlation_id.clone(),
            paths: left,
        })
    })
}

/// Release what a live pass recorded, carry what a rescan left, and
/// remember the rules it read. A tick calls it while it holds the apply
/// gate, so it takes the two fields it changes.
fn after_pass(
    carried: &mut Option<Arc<CarriedPass>>,
    rules: &mut Option<Arc<PolicyState>>,
    applied: &ApplyOutcome,
) {
    carry_past(carried, &applied.recorded);
    if let Some(left) = &applied.left {
        take_over(carried, left);
    }
    if let Some(pass_rules) = &applied.rules {
        *rules = Some(pass_rules.clone());
    }
}

/// A live rescan that left paths takes over the carry. The paths the carry
/// still holds join it, as a rebuild's rescan would find them again.
fn take_over(carried: &mut Option<Arc<CarriedPass>>, left: &CarriedPass) {
    let mut pass = left.clone();
    if let Some(older) = carried.take() {
        pass.paths.extend(older.paths.iter().cloned());
    }
    *carried = Some(Arc::new(pass));
}

/// Finish the first import after a clean, uncancelled pass. Every file it
/// found is then recorded, held for a live session, or quarantined after
/// repeated read failures. A held file keeps the import open. A quarantined
/// file does not: one unreadable file must not label every later new file as
/// imported, so a file that stays unreadable through the import lands later
/// with an ordinary label.
async fn finish_first_import(
    actor: &ActorHandle,
    workspace_id: &str,
    files: &FilesHandle,
    first_import: &mut Option<String>,
) {
    if first_import.is_none() || !matches!(files.stats().await, Ok(stats) if stats.deferred == 0) {
        return;
    }
    match actor.finish_first_import(workspace_id.to_owned()).await {
        Ok(()) => *first_import = None,
        Err(error) => eprintln!("engine: first import finish failed: {error}"),
    }
}

/// One unique correlation id per capture pass (TS ``${prefix}-${createId()}``
/// parity): pid + wall ms + a process counter — unique enough for grouping
/// consecutive moments, which is all history uses it for.
pub(crate) fn pass_correlation_id(prefix: &str) -> String {
    static PASS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let pass = PASS.fetch_add(1, Ordering::Relaxed);
    format!(
        "{prefix}-{:x}-{:x}-{pass:x}",
        std::process::id(),
        wall_now_ms(),
    )
}

/// The most paths one `capture.momentRecorded` event names, the desktop's
/// `MAX_ACTIVITY_EVENT_PATHS`, also bounded by encoded byte budget so long or
/// heavily escaped paths cannot approach the smallest negotiable wire frame.
const MAX_EVENT_PATHS: usize = 512;
const MAX_EVENT_PATH_BYTES: usize = 256 * 1024;

fn estimated_json_path_bytes(path: &str) -> usize {
    let escaped = path
        .bytes()
        .filter(|&b| b < 0x20 || b == b'"' || b == b'\\')
        .count();
    path.len() + escaped * 5 + 3
}

/// Bounded `capture.momentRecorded` payload: the renderer needs the ping and
/// enough context to scope a refresh; a huge baseline pass must never blow
/// the wire frame budget.
pub(crate) fn moment_recorded_payload(
    workspace_id: &str,
    applied_paths: &[String],
    not_owned_paths: &[String],
) -> serde_json::Value {
    let mut paths = Vec::new();
    let mut bytes = 0usize;
    for path in applied_paths
        .iter()
        .chain(not_owned_paths)
        .take(MAX_EVENT_PATHS)
    {
        let next = bytes.saturating_add(estimated_json_path_bytes(path));
        if !paths.is_empty() && next > MAX_EVENT_PATH_BYTES {
            break;
        }
        bytes = next;
        paths.push(path);
    }
    serde_json::json!({
        "workspaceId": workspace_id,
        "appliedCount": applied_paths.len(),
        "notOwnedCount": not_owned_paths.len(),
        "paths": paths,
    })
}

#[derive(Clone)]
struct ApplyOutcome {
    clean: bool,
    collection_busy_exhausted: bool,
    /// The policy pass retired a path the scan retained unread.
    retired_unread: bool,
    /// Only the live driver's acknowledged pass may publish this snapshot.
    deferred_writes: Option<DeferredWrites>,
    /// The paths the pass recorded or found it does not own.
    recorded: Vec<String>,
    /// The rules the pass captured under, if it could read them.
    rules: Option<Arc<PolicyState>>,
    /// What a live pass that recorded as a rescan found and did not record.
    left: Option<Arc<CarriedPass>>,
}

impl ApplyOutcome {
    const CLEAN: Self = Self {
        clean: true,
        collection_busy_exhausted: false,
        retired_unread: false,
        deferred_writes: None,
        recorded: Vec::new(),
        rules: None,
        left: None,
    };
    const FAILED: Self = Self {
        clean: false,
        collection_busy_exhausted: false,
        retired_unread: false,
        deferred_writes: None,
        recorded: Vec::new(),
        rules: None,
        left: None,
    };
}

#[derive(Clone, Copy)]
enum CollectionReconcileFailure {
    Failed,
    BusyBudgetExhausted,
}

impl CollectionReconcileFailure {
    fn apply_outcome(self) -> ApplyOutcome {
        ApplyOutcome {
            clean: false,
            collection_busy_exhausted: matches!(self, Self::BusyBudgetExhausted),
            retired_unread: false,
            deferred_writes: None,
            recorded: Vec::new(),
            rules: None,
            left: None,
        }
    }
}

/// Apply one reconcile run through the capture sink and acknowledge it.
///
/// INVARIANT: a prepared plan is always acknowledged — the controller's
/// `outstanding` latch only resets on ack, so an early return that skipped it
/// would wedge every future reconcile into `StaleReconcilePlan` forever. On
/// abnormal paths (version fetch failure, apply-thread spawn failure or
/// panic) the plan is acked with an ALL-FAILED receipt: the latch clears,
/// the paths stay dirty, and the next cycle retries.
async fn apply_run(
    context: ApplyRunContext<'_>,
    files: &FilesHandle,
    run: RootBoundRun,
    cancel: &CancellationToken,
) -> ApplyOutcome {
    let status = Arc::clone(context.status);
    let events = context.events.clone();
    let workspace_id = context.workspace_id;
    let mut outcome = apply_bound_run_with_handle(context, files, run, cancel).await;
    if let Some(writes) = outcome.deferred_writes.take() {
        let gained = {
            let mut previous = crate::lock(&status.deferred_writes);
            let gained: Vec<_> = writes
                .keys()
                .filter(|path| !previous.contains_key(*path))
                .cloned()
                .collect();
            *previous = writes;
            gained
        };
        for path in gained {
            events.emit(
                CAPTURE_WRITE_DEFERRED_EVENT,
                serde_json::json!({ "workspaceId": workspace_id, "path": path }),
            );
        }
    }
    outcome
}

async fn apply_bound_run_with_handle(
    context: ApplyRunContext<'_>,
    files: &FilesHandle,
    run: RootBoundRun,
    cancel: &CancellationToken,
) -> ApplyOutcome {
    let _links_hold = context.actor.hold_link_drain();
    let ApplyRunContext {
        root,
        actor,
        workspace_id,
        leases,
        status,
        self_writes,
        author_json,
        provenance,
        events,
        apply_probe,
        import_priority,
        layer_rules,
    } = context;
    let live = layer_rules.is_some();
    let now_ms = wall_now_ms();
    let RootBoundRun { captured_root, run } = run;
    status.offer_collection_reconcile_after_release(leases, workspace_id);
    if status.take_settled_record_departure() {
        status.request_collection_reconcile();
    }
    let (mut plan, collection_reconcile_requested) = match run {
        ReconcileRun::Completed(plan) => {
            let requested = status.take_collection_reconcile_request()
                || collection_reconcile_required(root, &plan);
            (*plan, requested)
        }
        ReconcileRun::Converged => {
            if status.take_collection_reconcile_request() {
                // Read before the attempt so a release racing it still wakes a retry.
                let release_generation = leases.release_generation(workspace_id);
                let result = match actor.active_version_id(workspace_id.to_owned()).await {
                    Ok(version_id) => {
                        let collection_actor = actor.clone();
                        let collection_workspace = workspace_id.to_owned();
                        let collection_root = root.to_path_buf();
                        let collection_captured_root = captured_root.clone();
                        let collection_leases = leases.clone();
                        let collection_self_writes = self_writes.clone();
                        let collection_author_json = author_json.clone();
                        let collection_provenance = provenance.clone();
                        let collection_cancel = cancel.clone();
                        let collection_events = events.clone();
                        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
                        let thread = std::thread::Builder::new()
                            .name("dohc-capture-collection-reconcile".to_owned())
                            .spawn(move || {
                                let sink = StoreCaptureSink::new(StoreCaptureSinkParams {
                                    cancel: collection_cancel.clone(),
                                    actor: collection_actor,
                                    workspace_id: collection_workspace.clone(),
                                    version_id,
                                    shadow_root: collection_root,
                                    captured_root: Ok(collection_captured_root),
                                    now_ms,
                                    author_json: collection_author_json,
                                    leases: collection_leases,
                                    self_writes: collection_self_writes,
                                    provenance: collection_provenance,
                                });
                                let reconciled = reconcile_collections_after_backfill(
                                    &sink,
                                    &collection_cancel,
                                    &collection_events,
                                    &collection_workspace,
                                );
                                let _ = done_tx.send(reconciled);
                            });
                        match thread {
                            Ok(joiner) => {
                                let outcome = done_rx
                                    .await
                                    .unwrap_or(Err(CollectionReconcileFailure::Failed));
                                let _ = tokio::task::spawn_blocking(move || joiner.join()).await;
                                outcome
                            }
                            Err(_) => Err(CollectionReconcileFailure::Failed),
                        }
                    }
                    Err(RuntimeError::Domain(
                        dohc_engine_domain::DomainError::WorkspaceNotFound,
                    )) => Ok(false),
                    Err(_) => Err(CollectionReconcileFailure::Failed),
                };
                match result {
                    Ok(lease_held) => {
                        status.record_collection_reconciliation(lease_held, release_generation);
                    }
                    Err(failure) => {
                        status.request_collection_reconcile();
                        status.mark_degraded();
                        return failure.apply_outcome();
                    }
                }
            }
            return match repair_and_materialize_ydoc_recoveries(
                root,
                actor,
                workspace_id,
                self_writes,
                now_ms,
                CapturePassSettlement {
                    paths: Vec::new(),
                    repair_recoveries: true,
                },
                captured_root.clone(),
            )
            .await
            {
                Ok(recovered_paths) => {
                    if !recovered_paths.is_empty() {
                        events.emit(
                            CAPTURE_MOMENT_RECORDED_EVENT,
                            moment_recorded_payload(workspace_id, &recovered_paths, &[]),
                        );
                    }
                    ApplyOutcome::CLEAN
                }
                Err(_) => {
                    status.mark_degraded();
                    ApplyOutcome::FAILED
                }
            };
        }
        ReconcileRun::Cancelled => return ApplyOutcome::CLEAN,
    };
    if apply_probe
        .as_ref()
        .is_some_and(CaptureApplyProbe::fail_before_worker_if_armed)
    {
        if collection_reconcile_requested {
            status.request_collection_reconcile();
        }
        status.mark_degraded();
        ack_all_failed(files, plan, status).await;
        return ApplyOutcome::FAILED;
    }
    // The active version, precisely: only a genuinely uninitialized
    // workspace falls back to "main" (bootstrapped by ensure_main_version).
    // Storage errors and StateCorrupt must not be masked into a silent
    // capture into the wrong version — they fail this run (all-failed ack,
    // retried next cycle) and mark degraded.
    let version_id = match actor.active_version_id(workspace_id.to_owned()).await {
        Ok(version_id) => version_id,
        Err(dohc_engine_runtime::RuntimeError::Domain(
            dohc_engine_domain::DomainError::WorkspaceNotFound,
        )) => "main".to_owned(),
        Err(_) => {
            if collection_reconcile_requested {
                status.request_collection_reconcile();
            }
            status.mark_degraded();
            ack_all_failed(files, plan, status).await;
            return ApplyOutcome::FAILED;
        }
    };
    // A move made in dohc has already renamed the file in History, so it is
    // two separate paths to capture, and needs no second look.
    let mut held_by_pages = Vec::new();
    if !plan.moves.is_empty() {
        let moves: Vec<(String, String)> = plan
            .moves
            .iter()
            .map(|(to, from)| (from.clone(), to.clone()))
            .collect();
        if let Ok(unrecorded) = actor
            .capture_moves_unrecorded(workspace_id.to_owned(), version_id.clone(), moves.clone())
            .await
        {
            for ((from, to), object_id) in moves.into_iter().zip(unrecorded) {
                // The sink looks up a protected file by itself.
                if dohc_engine_files::policy::classify_engine_file_path(&from)
                    == dohc_engine_files::policy::PathClassification::Secret
                {
                    continue;
                }
                let Some(object_id) = object_id else {
                    plan.moves.remove(&to);
                    continue;
                };
                if let Ok(page) = DocKey::new(workspace_id, version_id.as_str(), object_id)
                    && leases.is_held_by_session(&page)
                {
                    held_by_pages.push((from, page));
                }
            }
        }
    }
    // The tick holds the apply gate through this wait, so dohc's own file
    // writes, a version switch and a capture hold wait with it. A cancel
    // ends it, and the apply then leaves every path for the next pass.
    if !plan.moves.is_empty() {
        if let Some(probe) = &apply_probe {
            probe.record_second_look();
        }
        let settled = async {
            tokio::time::sleep(MOVE_SECOND_LOOK).await;
            // An open page holds its file at the old path, so it is asked to
            // let the file go, unless a save has put the file back by now.
            held_by_pages.retain(|(from, _)| {
                std::fs::symlink_metadata(root.join(from)).is_err_and(|error| absent_error(&error))
            });
            for (from, _) in &held_by_pages {
                events.emit(
                    CAPTURE_OPEN_FILE_MOVED_EVENT,
                    serde_json::json!({ "workspaceId": workspace_id, "path": from }),
                );
            }
            let give_up = tokio::time::Instant::now() + MOVED_PAGE_CLOSE;
            while held_by_pages
                .iter()
                .any(|(_, page)| leases.is_held_by_session(page))
                && tokio::time::Instant::now() < give_up
            {
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
        };
        tokio::select! {
            biased;
            () = cancel.cancelled() => {}
            () = settled => {}
        }
    }
    let apply_actor = actor.clone();
    let apply_root = root.to_path_buf();
    let apply_workspace = workspace_id.to_owned();
    let apply_leases = leases.clone();
    let apply_self_writes = self_writes.clone();
    let version_for_retire = version_id.clone();
    let written_collection_paths = written_collection_record_paths(root, &plan);
    let writes_collection_records = !written_collection_paths.is_empty();
    // A dedicated plain thread, not spawn_blocking: the sink's blocking actor
    // calls assert they run outside any tokio runtime context, and
    // spawn_blocking threads carry the runtime handle. Each accepted operation
    // finishes before the worker checks cancellation; the unapplied suffix
    // remains dirty for the next reconcile. Joining the thread is the
    // drain-before-close boundary.
    let (done_tx, done_rx) = tokio::sync::oneshot::channel();
    let apply_plan = plan.clone();
    let apply_author_json = author_json.clone();
    let apply_deferred_writes = crate::lock(&status.deferred_writes).clone();
    let apply_cancel = cancel.clone();
    let apply_events = events.clone();
    let apply_captured_root = Arc::clone(&captured_root);
    let apply_provenance = provenance;
    let apply_thread = std::thread::Builder::new()
        .name("dohc-capture-apply".to_owned())
        .spawn(move || {
            if let Some(probe) = &apply_probe {
                probe.pause_worker_if_armed();
            }
            // A fresh sink per run: the policy snapshot and (lazily loaded)
            // secret key are re-read per reconcile task, matching the TS
            // one-policy-snapshot-per-task rule.
            #[cfg(feature = "harness")]
            let apply_correlation = apply_provenance.correlation_id.clone();
            let mut sink = StoreCaptureSink::new(StoreCaptureSinkParams {
                cancel: apply_cancel.clone(),
                actor: apply_actor,
                workspace_id: apply_workspace.clone(),
                version_id,
                shadow_root: apply_root.clone(),
                captured_root: Ok(apply_captured_root),
                now_ms,
                author_json: apply_author_json,
                leases: apply_leases.clone(),
                self_writes: apply_self_writes,
                provenance: apply_provenance,
            });
            // The sink has read the rules. If they changed since the last
            // pass, this pass records what the change found, as the rebuild
            // after it would, so it records as a rescan.
            if let Some(layer_rules) = layer_rules {
                let rules = sink.files_policy();
                if matches!(rules, PolicyState::Known(_)) && rules != &*layer_rules {
                    record_as_rescan(sink.provenance_mut());
                }
            }
            sink.set_deferred_writes(apply_deferred_writes);
            #[cfg(test)]
            if let Some(wait) = apply_probe
                .as_ref()
                .and_then(|probe| probe.capture_batch_wait.clone())
            {
                sink.set_batch_wait_for_test(move |duration| wait(duration));
            }
            #[cfg(feature = "harness")]
            let mut apply_phase = dohc_engine_storage::capture_phase::Phase::new(
                "capture_apply_pass",
                apply_correlation.as_deref(),
                apply_plan.ops.len(),
                true,
            );
            sink.outgrown_from.clone_from(&apply_plan.outgrown_from);
            let result = apply_reconcile_plan_cancellable(
                &apply_plan,
                &mut sink,
                &NoFaults,
                &apply_cancel,
                import_priority.as_deref(),
            );
            #[cfg(feature = "harness")]
            {
                apply_phase.field("failed_receipts", result.failed_applies.len() as u64);
                apply_phase.finish(if result.degraded {
                    "degraded"
                } else {
                    "completed"
                });
                drop(apply_phase);
            }
            // The scan reads none of these. One a cloud provider took off this
            // computer can be small.
            sink.outgrown.extend(
                apply_plan
                    .retained_unread
                    .iter()
                    .filter(|path| outgrown_on_disk(&apply_root, path))
                    .cloned(),
            );
            let mut collection_release_generation = 0;
            let collections =
                if result.failed_applies.is_empty() && !result.degraded && result.completed() {
                    let reconcile = if collection_reconcile_requested {
                        Ok(true)
                    } else if written_collection_paths.is_empty() {
                        Ok(false)
                    } else {
                        sink.collection_record_id_mismatch(written_collection_paths)
                    };
                    match reconcile {
                        Ok(true) => {
                            collection_release_generation =
                                apply_leases.release_generation(&apply_workspace);
                            Some(reconcile_collections_after_backfill(
                                &sink,
                                &apply_cancel,
                                &apply_events,
                                &apply_workspace,
                            ))
                        }
                        Ok(false) => None,
                        Err(_) => Some(Err(CollectionReconcileFailure::Failed)),
                    }
                } else {
                    None
                };
            let _ = done_tx.send(CaptureThreadOutcome {
                plan: apply_plan,
                result,
                deferred_writes: sink.take_deferred_writes(),
                policy_held: sink.policy_held(),
                secret_key: sink.secret_key_health(),
                collections,
                collection_release_generation,
                automation_claims: sink.take_automation_claims(),
                pending_placement_paths: sink.take_pending_placement_paths(),
                provenance: sink.provenance_mut().clone(),
                rules: sink.files_policy().clone(),
                unchanged_non_ownable: sink.unchanged_non_ownable,
                outgrown: sink.outgrown,
            });
        });
    let applied: Option<CaptureThreadOutcome> = match apply_thread {
        Ok(joiner) => {
            let outcome = done_rx.await.ok();
            let _ = tokio::task::spawn_blocking(move || joiner.join()).await;
            outcome
        }
        Err(_) => None,
    };
    let Some(CaptureThreadOutcome {
        unchanged_non_ownable,
        outgrown,
        plan,
        mut result,
        mut deferred_writes,
        policy_held: sink_policy_held,
        secret_key,
        collections: collection_result,
        collection_release_generation,
        automation_claims,
        mut pending_placement_paths,
        // The retained-unread loop below retires through its own sink; it
        // must carry the same pass provenance or its deletes split the
        // reconcile/fence history group with NULL correlation ids.
        provenance: retire_provenance,
        rules: pass_rules,
    }) = applied
    else {
        // Spawn failure or apply-thread panic: the plan must still resolve.
        if collection_reconcile_requested || writes_collection_records {
            status.request_collection_reconcile();
        }
        status.mark_degraded();
        ack_all_failed(files, plan, status).await;
        return ApplyOutcome::FAILED;
    };
    // Claims are committed whatever else this pass decides: wake the
    // executors now.
    crate::events::emit_automation_claimed(&events, workspace_id, &automation_claims);
    let collection_busy_exhausted = matches!(
        collection_result,
        Some(Err(CollectionReconcileFailure::BusyBudgetExhausted))
    );
    match collection_result {
        Some(Ok(lease_held)) => {
            status.record_collection_reconciliation(lease_held, collection_release_generation);
        }
        Some(Err(_)) => {
            status.request_collection_reconcile();
            result.degraded = true;
            status.mark_degraded();
        }
        None => {
            let settled =
                result.failed_applies.is_empty() && !result.degraded && result.completed();
            if !settled && (collection_reconcile_requested || writes_collection_records) {
                // The file apply did not settle, so the relevant transition
                // has not reached collection reconciliation yet.
                status.request_collection_reconcile();
            }
        }
    }
    // UNREAD + narrowed: a path in the scanner's retained-unread set, over
    // the size cap or evicted by a cloud provider,
    // never appears in the diff (it stays last-known-good, never
    // Retire), so a policy narrow could never reach it through an op. Retire
    // those directly — policy exclusion is an OWNERSHIP decision, distinct
    // from the size-cap false-delete defense that protects still-tracked
    // content.
    // One policy read for the whole loop — a per-path re-read was N disk
    // round-trips for one answer, and could even give different paths a
    // different policy if an edit raced the loop.
    let capture_policy = if plan.retained_unread.is_empty() {
        PolicyState::Known(None)
    } else {
        read_capture_policy(root)
    };
    let mut retired_unread = false;
    for path in &plan.retained_unread {
        let excluded = match &capture_policy {
            PolicyState::Known(policy) => policy_excludes(policy, path),
            // Unknown policy: hold LOUDLY. This loop is the only mechanism
            // that can retire an over-cap narrowed head, so the hold must
            // register as a failure (dirty + degraded) for the recovery
            // rebuild to retry — a silent skip strands the head forever.
            PolicyState::Unavailable => {
                result.failed_applies.push(path.clone());
                result.degraded = true;
                status.mark_degraded();
                // Arm the loop's policy-recovery trigger: this blip may never
                // be visible to the loop's own fingerprint read.
                status.arm_policy_hold();
                false
            }
        };
        if excluded {
            let retire_actor = actor.clone();
            let retire_workspace = workspace_id.to_owned();
            let retire_version = version_for_retire.clone();
            let retire_leases = leases.clone();
            let retire_path = path.clone();
            let retire_root = root.to_path_buf();
            let retire_self_writes = self_writes.clone();
            let retire_author_json = author_json.clone();
            let retire_pass_provenance = retire_provenance.clone();
            let retire_captured_root = Arc::clone(&captured_root);
            let retire_cancel = cancel.clone();
            // A dedicated plain thread, same as the apply above: the sink's
            // blocking actor calls assert they run outside any tokio runtime
            // context, and spawn_blocking threads carry the runtime handle.
            let (retire_tx, retire_rx) = tokio::sync::oneshot::channel();
            let retire_thread = std::thread::Builder::new()
                .name("dohc-capture-overcap-retire".to_owned())
                .spawn(move || {
                    let mut sink = StoreCaptureSink::new(StoreCaptureSinkParams {
                        cancel: retire_cancel,
                        actor: retire_actor,
                        workspace_id: retire_workspace,
                        version_id: retire_version,
                        shadow_root: retire_root,
                        captured_root: Ok(retire_captured_root),
                        now_ms,
                        author_json: retire_author_json,
                        leases: retire_leases,
                        self_writes: retire_self_writes,
                        provenance: retire_pass_provenance,
                    });
                    let outcome = sink
                        .retire_policy_excluded(&retire_path)
                        .map(|()| sink.take_pending_placement_paths());
                    let _ = retire_tx.send(outcome);
                });
            let retired = match retire_thread {
                Ok(joiner) => {
                    let outcome = retire_rx.await.ok();
                    let _ = tokio::task::spawn_blocking(move || joiner.join()).await;
                    outcome
                }
                Err(_) => None,
            };
            // This loop is the only path that can retire an over-cap narrowed
            // head (such a path never appears in the diff), so a swallowed
            // failure would strand it stale-but-authoritative with nothing to
            // re-offer it. Surface it so the driver stays degraded and the
            // next tick retries.
            match retired {
                // Report it in the receipt: the manifest must forget a path
                // whose head this loop just deleted, or a later policy widen
                // would diff clean and never re-ingest it.
                Some(Ok(paths)) => {
                    result.not_owned_paths.push(path.clone());
                    pending_placement_paths.extend(paths);
                    retired_unread = true;
                }
                // A failed over-cap retire must fail the receipt too: this
                // loop is the only thing that can retire such a head, so it
                // must stay dirty and retry. Setting only the sticky status
                // bit let the same tick report itself clean and clear the
                // degradation it had just raised — with nothing left to
                // retry the retire.
                _ => {
                    result.failed_applies.push(path.clone());
                    result.degraded = true;
                    status.mark_degraded();
                }
            }
        }
    }
    if result.completed() {
        let settled_paths = if pending_placement_paths.is_empty() {
            Vec::new()
        } else {
            let settled: std::collections::HashSet<_> = result
                .applied_paths
                .iter()
                .chain(&result.not_owned_paths)
                .collect();
            pending_placement_paths
                .into_iter()
                .filter(|path| settled.contains(&path.path))
                .collect()
        };
        match repair_and_materialize_ydoc_recoveries(
            root,
            actor,
            workspace_id,
            self_writes,
            now_ms,
            CapturePassSettlement {
                paths: settled_paths,
                repair_recoveries: result.failed_applies.is_empty() && !result.degraded,
            },
            captured_root.clone(),
        )
        .await
        {
            Ok(recovered_paths) => result.applied_paths.extend(recovered_paths),
            Err(_) => {
                result.degraded = true;
                status.mark_degraded();
            }
        }
    }
    if result.completed() {
        let observed: Vec<_> = result
            .applied_paths
            .iter()
            .chain(&result.not_owned_paths)
            .cloned()
            .collect();
        actor.offer_captured_link_rewrites(workspace_id, &observed);
    }
    if result.degraded {
        status.mark_degraded();
    }
    // The sink reports its holds directly: a re-read here could miss the
    // very blip that caused the hold (readable again by the time this line
    // runs). The flag comes from the exact decision point instead.
    if sink_policy_held {
        status.arm_policy_hold();
    }
    let clean = result.failed_applies.is_empty() && !result.degraded;
    status.record_secret_key(secret_key, clean);
    {
        let mut listed = crate::lock(&status.outgrown);
        for path in result.applied_paths.iter().chain(&result.not_owned_paths) {
            listed.remove(path);
        }
        listed.extend(outgrown);
    }
    // One event per settled batch/reconcile pass that settled anything. The
    // domain writes are already durable here, so the announce happens even if
    // the files-layer ack below fails — the renderer must never stay stale over bookkeeping.
    //
    // NOT-OWNED settlements count: several of them append retire/delete
    // moments — a policy-narrowed head ("Stopped tracking by policy"),
    // content that stops being engine-ownable ("Stopped tracking non-text
    // content"), a secret that stops being trackable, and the over-cap
    // retained loop above (which reports its retires via not_owned_paths).
    // Gating on applied_paths alone left the renderer permanently stale for
    // exactly those moments.
    // An oversized file settles the manifest but records no moment, with a
    // head or without. Keep the complete receipt for acknowledgement.
    let mut applied = std::borrow::Cow::Borrowed(&result.applied_paths);
    let mut not_owned = std::borrow::Cow::Borrowed(&result.not_owned_paths);
    if !unchanged_non_ownable.is_empty() {
        for announced in [&mut applied, &mut not_owned] {
            announced
                .to_mut()
                .retain(|path| !unchanged_non_ownable.contains(path));
        }
    }
    if !applied.is_empty() || !not_owned.is_empty() {
        events.emit(
            CAPTURE_MOMENT_RECORDED_EVENT,
            moment_recorded_payload(workspace_id, &applied, &not_owned),
        );
    }
    let completed = result.completed();
    // A failed observation retains attribution until a later pass can read it.
    deferred_writes.retain(|path, _| {
        result.deferred_writes.contains(path)
            || result.failed_applies.contains(path)
            || plan.degraded_paths.contains(path)
    });
    // The moments are durable whether or not the acknowledgement lands.
    let recorded = [&result.applied_paths[..], &result.not_owned_paths[..]].concat();
    let rules = matches!(pass_rules, PolicyState::Known(_)).then(|| Arc::new(pass_rules));
    // A live pass that recorded as a rescan carries what it found and did
    // not record, as a baseline does.
    let left = if live && retire_provenance.summary.is_some() {
        let mut left: BTreeSet<String> = found_paths(&plan).collect();
        note_recorded(&mut left, &recorded);
        carry(&retire_provenance, left)
    } else {
        None
    };
    if completed && files.acknowledge_capture(plan, result).await.is_err() {
        status.mark_degraded();
        return ApplyOutcome {
            clean: false,
            collection_busy_exhausted,
            retired_unread,
            deferred_writes: None,
            recorded,
            rules,
            left,
        };
    }
    ApplyOutcome {
        clean,
        collection_busy_exhausted,
        retired_unread,
        deferred_writes: completed.then_some(deferred_writes),
        recorded,
        rules,
        left,
    }
}

const COLLECTION_BUSY_RETRY_LIMIT: std::time::Duration = std::time::Duration::from_secs(5);

fn reconcile_collections_after_backfill(
    sink: &StoreCaptureSink,
    cancel: &CancellationToken,
    events: &EngineEvents,
    workspace_id: &str,
) -> Result<bool, CollectionReconcileFailure> {
    let deadline = std::time::Instant::now() + COLLECTION_BUSY_RETRY_LIMIT;
    let mut delay = std::time::Duration::from_millis(20);
    loop {
        if cancel.is_cancelled() {
            return Err(CollectionReconcileFailure::Failed);
        }
        let committed = Arc::new(std::sync::Mutex::new(CollectionReconciliation::default()));
        let collected = Arc::clone(&committed);
        let listener: dohc_engine_runtime::actor::CollectionCommitListener =
            Arc::new(move |step| {
                let mut collected = collected.lock().expect("collection commit buffer");
                collected
                    .changed_paths
                    .extend(step.changed_paths.iter().cloned());
                collected
                    .automation_claims
                    .extend(step.automation_claims.iter().cloned());
                drop(collected);
            });
        let result = sink.reconcile_collections_observed(Some(listener));
        // A refusal rolls back only its own step. Announce the committed prefix
        // once per pass before retrying, even when the retry budget has expired.
        let committed = committed.lock().expect("collection commit buffer");
        crate::events::emit_automation_claimed(events, workspace_id, &committed.automation_claims);
        if !committed.changed_paths.is_empty() {
            events.emit(
                CAPTURE_MOMENT_RECORDED_EVENT,
                moment_recorded_payload(workspace_id, &committed.changed_paths, &[]),
            );
        }
        drop(committed);
        match result {
            Err(error) if crate::rpc::error::store_busy(&error) => {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                if remaining.is_zero() {
                    return Err(CollectionReconcileFailure::BusyBudgetExhausted);
                }
                std::thread::sleep(delay.min(remaining));
                if std::time::Instant::now() >= deadline {
                    return Err(CollectionReconcileFailure::BusyBudgetExhausted);
                }
                delay = (delay * 2).min(std::time::Duration::from_millis(200));
            }
            Ok(reconciliation) => return Ok(reconciliation.lease_held),
            Err(_) => return Err(CollectionReconcileFailure::Failed),
        }
    }
}

async fn repair_and_materialize_ydoc_recoveries(
    root: &Path,
    actor: &ActorHandle,
    workspace_id: &str,
    self_writes: &SelfWriteSuppression,
    now_ms: i64,
    settlement: CapturePassSettlement,
    captured_root: Arc<CapturedRoot>,
) -> Result<Vec<String>, RuntimeError> {
    let recoveries = actor
        .finish_capture_pass(
            workspace_id.to_owned(),
            root.to_path_buf(),
            settlement,
            Arc::new(self_writes.clone()),
            now_ms,
            captured_root,
        )
        .await?;
    if recoveries.is_empty() {
        return Ok(Vec::new());
    }
    materialize_ydoc_recoveries(root, actor, workspace_id, self_writes, now_ms, recoveries).await
}

async fn materialize_ydoc_recoveries(
    root: &Path,
    actor: &ActorHandle,
    workspace_id: &str,
    self_writes: &SelfWriteSuppression,
    now_ms: i64,
    recoveries: Vec<dohc_engine_sync::YdocRecoveryMaterialization>,
) -> Result<Vec<String>, RuntimeError> {
    let materialization_job_ids = recoveries
        .iter()
        .map(|recovery| recovery.materialization_job_id.clone())
        .collect();
    actor
        .materialize_replay_selected_for_fence(
            root.to_path_buf(),
            workspace_id.to_owned(),
            Arc::new(self_writes.clone()),
            materialization_job_ids,
            now_ms,
        )
        .await?;
    let held: std::collections::HashSet<_> = actor
        .capture_file_holds(workspace_id.to_owned())
        .await?
        .into_iter()
        .map(|hold| hold.path)
        .collect();
    Ok(recoveries
        .into_iter()
        .filter(|recovery| !held.contains(&recovery.path))
        .map(|recovery| recovery.path)
        .collect())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LeaseReleaseOfferOutcome {
    /// Whether a new lease-release generation arrived and woke deferred/
    /// quarantined rescans and link-rewrite offers.
    woke: bool,
    /// Whether retire-candidate offering for the observed release generation
    /// failed and remains pending retry (withholds `settled: true`).
    offer_pending: bool,
}

/// Re-offer unrecorded paths when a document session releases its lease.
/// New files, deleted files, and outside writes wait for sessions. All need a
/// rescan even when nothing on disk changes after the session ends. Also wake
/// quarantined paths: once the WAL is reused in place, nothing else will.
///
/// Uses bounded lease-release object hints when available to query only the
/// released object(s)' candidate paths inside one read-only snapshot
/// transaction, falling back to the full capture manifest seed when capture
/// file holds exist, the release log overflowed, or the narrow reader fails.
///
/// Two cursors separate one-shot wake delivery (`wake_seen`, advancing once per
/// release generation so persistent lookup errors cannot rescan every tick) from
/// durable retire-candidate offering (`offer_seen`, advancing only after lookup
/// and `offer_retire_candidates` both succeed).
async fn offer_unrecorded_after_release_with_offer_cursor(
    actor: &ActorHandle,
    leases: &LeaseRegistry,
    workspace_id: &str,
    wake_seen: &mut u64,
    offer_seen: &std::sync::atomic::AtomicU64,
    files: &FilesHandle,
) -> LeaseReleaseOfferOutcome {
    let current_offer_seen = offer_seen.load(Ordering::Acquire);
    let releases = leases.releases_since(workspace_id, current_offer_seen);
    let (generation, narrow_objects) = match releases {
        dohc_engine_collab::lease::LeaseReleasesSince::None => {
            let latest = leases.release_generation(workspace_id);
            if latest != *wake_seen {
                *wake_seen = latest;
                if matches!(files.stats().await, Ok(stats) if stats.deferred > 0 || stats.quarantined > 0)
                {
                    files.request_rescan();
                }
                return LeaseReleaseOfferOutcome {
                    woke: true,
                    offer_pending: false,
                };
            }
            return LeaseReleaseOfferOutcome {
                woke: false,
                offer_pending: false,
            };
        }
        dohc_engine_collab::lease::LeaseReleasesSince::Objects {
            generation,
            object_ids,
        } => (generation, Some(object_ids)),
        dohc_engine_collab::lease::LeaseReleasesSince::Overflow { generation } => {
            (generation, None)
        }
    };

    let mut woke = false;
    if generation != *wake_seen {
        *wake_seen = generation;
        if matches!(files.stats().await, Ok(stats) if stats.deferred > 0 || stats.quarantined > 0) {
            files.request_rescan();
        }
        woke = true;
    }

    let Ok(version_id) = actor.active_version_id(workspace_id.to_owned()).await else {
        return LeaseReleaseOfferOutcome {
            woke,
            offer_pending: true,
        };
    };

    if let Some(object_ids) = narrow_objects {
        enum NarrowReleaseLookup {
            Paths(Vec<String>),
            FallbackToSeed,
        }
        let location = actor.location();
        let ws_id = workspace_id.to_owned();
        let ver_id = version_id.clone();
        // Reading directly through a WAL read-only connection bypasses the
        // store actor queue; this is safe because `live_close` awaits document
        // settle before dropping the session lease, so the settled head is
        // already durable when `releases_since` observes the release.
        let narrow = tokio::task::spawn_blocking(move || {
            let Ok(store) = location.open_reader() else {
                return NarrowReleaseLookup::FallbackToSeed;
            };
            store
                .read_with(|conn| -> Result<NarrowReleaseLookup, rusqlite::Error> {
                    let tx = conn.unchecked_transaction()?;
                    let holds = dohc_engine_storage::capture_file_holds::list_in(&tx, &ws_id)
                        .map_err(|_| rusqlite::Error::InvalidQuery)?;
                    if !holds.is_empty() {
                        return Ok(NarrowReleaseLookup::FallbackToSeed);
                    }
                    let paths = dohc_engine_domain::CaptureManifestSeedEntry::release_candidate_paths_for_objects(
                        &tx,
                        &ws_id,
                        &ver_id,
                        &object_ids,
                    )
                    .map_err(|_| rusqlite::Error::InvalidQuery)?;
                    Ok(NarrowReleaseLookup::Paths(paths))
                })
                .unwrap_or(NarrowReleaseLookup::FallbackToSeed)
        })
        .await
        .unwrap_or(NarrowReleaseLookup::FallbackToSeed);

        if let NarrowReleaseLookup::Paths(paths) = narrow {
            let offered = paths.is_empty() || files.offer_retire_candidates(paths).await.is_ok();
            if offered {
                offer_seen.store(generation, Ordering::Release);
            }
            return LeaseReleaseOfferOutcome {
                woke,
                offer_pending: !offered,
            };
        }
    }

    let offered = if let Ok(seed) = actor
        .capture_manifest_seed(workspace_id.to_owned(), version_id)
        .await
        && files
            .offer_retire_candidates(release_offer_paths(seed))
            .await
            .is_ok()
    {
        offer_seen.store(generation, Ordering::Release);
        true
    } else {
        false
    };
    LeaseReleaseOfferOutcome {
        woke,
        offer_pending: !offered,
    }
}

/// Compatibility entry point for unit tests exercising release handling with a
/// single cursor.
#[cfg(test)]
async fn offer_unrecorded_after_release(
    actor: &ActorHandle,
    leases: &LeaseRegistry,
    workspace_id: &str,
    releases_seen: &mut u64,
    files: &FilesHandle,
) -> bool {
    let offer_seen = std::sync::atomic::AtomicU64::new(*releases_seen);
    offer_unrecorded_after_release_with_offer_cursor(
        actor,
        leases,
        workspace_id,
        releases_seen,
        &offer_seen,
        files,
    )
    .await
    .woke
}

/// The seed paths a release offers as retire candidates. Secret tips stay out:
/// no document session settles them, and their retire does not wait for a
/// version switch to place the file.
fn release_offer_paths(seed: Vec<dohc_engine_domain::CaptureManifestSeedEntry>) -> Vec<String> {
    seed.into_iter()
        .filter(|entry| entry.sha256 != dohc_engine_domain::SECRET_SEED_SENTINEL_SHA)
        .map(|entry| entry.path)
        .collect()
}

/// Resolve a prepared plan whose apply never ran: acknowledge with every op
/// marked failed, clearing the controller's `outstanding` latch while keeping
/// the paths dirty for the next cycle's retry.
async fn ack_all_failed(files: &FilesHandle, plan: ReconcilePlan, status: &Arc<DriverStatus>) {
    let failed: Vec<String> = plan.ops.iter().map(|op| op.path().to_owned()).collect();
    let receipt = CaptureApplyResult {
        applied_paths: Vec::new(),
        captured: Vec::new(),
        not_owned_paths: Vec::new(),
        failed_applies: failed,
        deferred_paths: Vec::new(),
        deferred_retires: Vec::new(),
        deferred_writes: Vec::new(),
        held_observations: Vec::new(),
        crashed_after_durable_boundary: None,
        degraded: true,
    };
    if files.acknowledge_capture(plan, receipt).await.is_err() {
        status.mark_degraded();
    }
}

#[cfg(test)]
mod collection_reconcile_scheduling_tests;

#[cfg(test)]
mod capture_batch_retry_tests;

#[cfg(test)]
mod live_session_deferral_tests;

#[cfg(test)]
mod stat_hint_seed_tests {
    use super::{NARROWED_SEED_SENTINEL_SHA, seed_identity};
    use crate::capture_stat_hints::{decode, encode, persistable_hints};
    use dohc_engine_domain::{CaptureManifestSeedEntry, SECRET_SEED_SENTINEL_SHA};
    use dohc_engine_files::StatHintEntry;
    use sha2::{Digest, Sha256};

    fn sha_hex(bytes: &[u8]) -> String {
        dohc_engine_storage::hex(&Sha256::digest(bytes))
    }

    fn seed(path: &str, size: u64, sha256: &str) -> CaptureManifestSeedEntry {
        CaptureManifestSeedEntry {
            path: path.to_owned(),
            size,
            sha256: sha256.to_owned(),
        }
    }

    fn hint(path: &str, size: u64, mtime_ms: i64, sha256: &str) -> StatHintEntry {
        StatHintEntry {
            path: path.to_owned(),
            size,
            mtime_ms,
            sha256: sha256.to_owned(),
            file_identity: None,
        }
    }

    /// The seed pairs a hinted mtime only with its exact head, and never for
    /// a narrowed path, a secret, or an entry the hints never paired.
    #[test]
    fn a_seed_entry_reuses_its_hint_only_for_its_exact_owned_head() {
        let scratch = dohc_engine_testkit::ScratchDir::new().unwrap();
        std::fs::create_dir_all(scratch.path().join(".dohc")).unwrap();
        std::fs::write(
            scratch.path().join(".dohc/files.toml"),
            "[[rule]]\npath = \"private/**\"\ntracked = false\n",
        )
        .unwrap();
        let policy =
            dohc_engine_runtime::search::read_engine_search_policy(scratch.path()).files_policy;
        assert!(policy.is_some());
        let hello = sha_hex(b"hello");
        // Persisting already drops the narrowed path; a file written by hand
        // or by an older policy could still name it, so build the hints
        // without that filter.
        let hints = persistable_hints(
            [
                hint("note.md", 5, 1_111, &hello),
                hint("private/journal.md", 5, 2_222, &hello),
                hint("zero.md", 5, 0, &hello),
            ],
            |_| false,
        );
        let hints = decode(&encode("ws", &hints).unwrap(), "ws").unwrap();
        let identity = |entry| seed_identity(&policy, Some(&hints), &entry);

        assert_eq!(
            identity(seed("note.md", 5, &hello)),
            (5, hello.clone(), 1_111)
        );
        assert_eq!(
            identity(seed("note.md", 5, &sha_hex(b"world"))),
            (5, sha_hex(b"world"), 0)
        );
        assert_eq!(identity(seed("note.md", 6, &hello)), (6, hello.clone(), 0));
        assert_eq!(identity(seed("zero.md", 5, &hello)), (5, hello.clone(), 0));
        assert_eq!(
            identity(seed("private/journal.md", 5, &hello)),
            (5, NARROWED_SEED_SENTINEL_SHA.to_owned(), 0)
        );
        assert_eq!(
            identity(seed(".env", 9, SECRET_SEED_SENTINEL_SHA)),
            (9, SECRET_SEED_SENTINEL_SHA.to_owned(), 0)
        );
        // Without hints, as for an undo or a version switch, nothing pairs.
        assert_eq!(
            seed_identity(&policy, None, &seed("note.md", 5, &hello)),
            (5, hello, 0)
        );
    }
}

#[cfg(test)]
mod moment_recorded_payload_tests {
    use super::{MAX_EVENT_PATHS, moment_recorded_payload};

    fn paths(prefix: &str, count: usize) -> Vec<String> {
        (0..count)
            .map(|index| format!("{prefix}/{index}.md"))
            .collect()
    }

    fn named(payload: &serde_json::Value) -> Vec<&str> {
        payload["paths"]
            .as_array()
            .expect("paths")
            .iter()
            .map(|path| path.as_str().expect("path"))
            .collect()
    }

    #[test]
    fn a_burst_names_every_path_up_to_the_desktop_limit() {
        let applied = paths("notes", 40);
        let payload = moment_recorded_payload("workspace", &applied, &[]);
        assert_eq!(payload["appliedCount"], 40);
        assert_eq!(payload["notOwnedCount"], 0);
        assert_eq!(named(&payload), applied);

        let applied = paths("notes", 590);
        let not_owned = paths("private", 10);
        let payload = moment_recorded_payload("workspace", &applied, &not_owned);
        assert_eq!(payload["appliedCount"], 590);
        assert_eq!(payload["notOwnedCount"], 10);
        assert_eq!(MAX_EVENT_PATHS, 512);
        assert_eq!(named(&payload), applied[..MAX_EVENT_PATHS]);

        let long_path = format!("{}.md", "a".repeat(1020));
        let long_applied = vec![long_path; MAX_EVENT_PATHS];
        let payload = moment_recorded_payload("workspace", &long_applied, &[]);
        assert_eq!(payload["appliedCount"], MAX_EVENT_PATHS);
        let wire_bytes = serde_json::to_vec(&payload).expect("serialize").len();
        assert!(wire_bytes <= 300 * 1024, "wire bytes {wire_bytes}");
        assert!(named(&payload).len() < MAX_EVENT_PATHS);
    }
}

#[cfg(test)]
mod lease_release_hint_tests {
    use super::*;
    use dohc_engine_collab::DocKey;
    use dohc_engine_domain::derive_capture_object_id;
    use dohc_engine_runtime::WorkspaceSupervisor;
    use dohc_engine_testkit::ScratchDir;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn release_offer_retries_after_offer_failure_without_repeating_wake_and_handles_overflow()
    {
        let store_scratch = ScratchDir::new().expect("store scratch");
        let root_scratch = ScratchDir::new().expect("root scratch");
        let root = root_scratch.path().to_path_buf();
        std::fs::create_dir_all(root.join("notes")).expect("notes dir");
        std::fs::write(root.join("notes/doc.md"), b"hello").expect("write doc");

        let db = dohc_engine_testkit::engine_db_path(&store_scratch).expect("db path");
        let supervisor = WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).expect("open actor").actor;
        let leases = LeaseRegistry::new();
        let status = Arc::new(DriverStatus::default());
        let self_writes = SelfWriteSuppression::default();
        let workspace_id = "ws-release-hint-tests";

        // Capture `notes/doc.md` into the store first, then create a fresh
        // untracked FilesActor (as if settled before capture recorded it).
        let seed_files = FilesActor::spawn_async(root.clone(), ScanBounds::default())
            .await
            .expect("seed files");
        let seed_files = FilesActorCloseGuard::new(seed_files);
        let run = reconcile_if_dirty_bound(&root, &seed_files.handle(), CancellationToken::new())
            .await
            .expect("seed reconcile");
        let ctx = ApplyRunContext {
            root: &root,
            actor: &actor,
            workspace_id,
            leases: &leases,
            status: &status,
            self_writes: &self_writes,
            author_json: None,
            provenance: CaptureProvenance::default(),
            events: EngineEvents::default(),
            apply_probe: None,
            import_priority: None,
            layer_rules: None,
        };
        assert!(
            apply_run(ctx, &seed_files.handle(), run, &CancellationToken::new())
                .await
                .clean
        );
        seed_files.close().await;

        // Remove the file on disk and start a fresh actor whose manifest does
        // not track `notes/doc.md`, plus a closed handle to simulate offer failure.
        std::fs::remove_file(root.join("notes/doc.md")).expect("remove doc");
        let dead_actor = FilesActor::spawn_async(root.clone(), ScanBounds::default())
            .await
            .expect("dead actor");
        let dead_handle = dead_actor.handle();
        FilesActorCloseGuard::new(dead_actor).close().await;

        let live_files = FilesActor::spawn_async(root.clone(), ScanBounds::default())
            .await
            .expect("live actor");
        let live_files = FilesActorCloseGuard::new(live_files);
        // Settle empty baseline so `live_files` starts clean.
        let base_run =
            reconcile_if_dirty_bound(&root, &live_files.handle(), CancellationToken::new())
                .await
                .expect("empty baseline");
        let ReconcileRun::Completed(base_plan) = base_run.run else {
            panic!("expected completed baseline");
        };
        live_files
            .handle()
            .acknowledge_capture(
                *base_plan,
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
            .expect("ack empty baseline");
        assert!(!live_files.handle().stats().await.expect("stats").dirty);

        // Acquire and release lease on `notes/doc.md`.
        let object_id = derive_capture_object_id(workspace_id, "main", "notes/doc.md");
        let key = DocKey::new(workspace_id, "main", object_id).expect("doc key");
        let lease = leases.acquire(&key).expect("lease");
        let mut wake_seen = leases.release_generation(workspace_id);
        let offer_seen = std::sync::atomic::AtomicU64::new(wake_seen);
        drop(lease);

        // First attempt against closed FilesHandle: wakes once, fails offer,
        // reports `offer_pending: true` (withholding settlement), and keeps
        // `offer_seen` behind so the next tick retries without another release.
        let first = offer_unrecorded_after_release_with_offer_cursor(
            &actor,
            &leases,
            workspace_id,
            &mut wake_seen,
            &offer_seen,
            &dead_handle,
        )
        .await;
        assert_eq!(
            first,
            LeaseReleaseOfferOutcome {
                woke: true,
                offer_pending: true,
            }
        );
        assert_eq!(wake_seen, leases.release_generation(workspace_id));
        assert_eq!(offer_seen.load(Ordering::Acquire), 0);

        // Retry against live handle: does NOT wake again, DOES offer `notes/doc.md`,
        // marks `live_files` dirty, clears `offer_pending`, and advances `offer_seen`.
        let second = offer_unrecorded_after_release_with_offer_cursor(
            &actor,
            &leases,
            workspace_id,
            &mut wake_seen,
            &offer_seen,
            &live_files.handle(),
        )
        .await;
        assert_eq!(
            second,
            LeaseReleaseOfferOutcome {
                woke: false,
                offer_pending: false,
            }
        );
        assert_eq!(
            offer_seen.load(Ordering::Acquire),
            leases.release_generation(workspace_id)
        );
        assert!(live_files.handle().stats().await.expect("stats").dirty);

        // Overflow (>64 releases) falls back cleanly to full manifest seed and advances cursors.
        for idx in 0..70 {
            let overflow_key =
                DocKey::new(workspace_id, "main", format!("overflow-{idx}")).expect("key");
            let lease = leases.acquire(&overflow_key).expect("lease");
            drop(lease);
        }
        let overflow = offer_unrecorded_after_release_with_offer_cursor(
            &actor,
            &leases,
            workspace_id,
            &mut wake_seen,
            &offer_seen,
            &live_files.handle(),
        )
        .await;
        assert_eq!(
            overflow,
            LeaseReleaseOfferOutcome {
                woke: true,
                offer_pending: false,
            }
        );
        assert_eq!(wake_seen, leases.release_generation(workspace_id));
        assert_eq!(
            offer_seen.load(Ordering::Acquire),
            leases.release_generation(workspace_id)
        );

        live_files.close().await;
        supervisor.close(&db).expect("close supervisor");
    }
}
