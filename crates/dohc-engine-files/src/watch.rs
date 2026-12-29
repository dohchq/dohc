//! Native watcher lifecycle and bounded change hints.
//!
//! A dedicated thread coalesces events and publishes settled paths. Any
//! uncertainty triggers a full rescan. OS callbacks never run the scan.
//!
//! Ordinary events strictly below `.dohc/engine` do not enter the debounce
//! queue, except `secret.key`: restoring it must retry secret capture. Data
//! scans exclude that subtree. Policy files and ancestor changes still trigger
//! a rescan, as do errors and uncertain events.
//! Symlink notifications are harmless: the scanner uses lstat and never
//! descends through a symlink, so only real in-root content can reach a
//! capture plan.

use crate::reconcile::ReconcileController;
use crate::{CancellationToken, FilesError, FilesHandle, ReconcileRun};
use notify::event::{
    AccessKind, AccessMode, CreateKind, DataChange, MetadataKind, ModifyKind, RemoveKind,
    RenameMode,
};
use notify::{EventKind, RecursiveMode, Watcher};
use std::collections::BTreeSet;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

/// Quiet period after the newest event before one coalesced dirty signal.
pub const WATCH_SETTLE: Duration = Duration::from_millis(500);
/// Hard deadline from the first event in a continuous burst (TS: settle * 8).
pub const WATCH_HARD_DEADLINE: Duration = Duration::from_secs(4);
/// Maximum number of unique workspace-relative path hints retained in one
/// settled watcher burst (or pending scoped dirty set) before degrading
/// cleanly to a full workspace rescan.
pub const MAX_SCOPED_WATCH_HINTS: usize = 64;
/// Bound on raw callback/control messages before further events coalesce into
/// the already-queued evidence that the generation is dirty.
pub const WATCH_EVENT_QUEUE_CAPACITY: usize = 256;
/// Bound on how long [`NativeWatcher::start`] waits for the dedicated watcher
/// thread to attach the OS watch before giving up. `notify` offers no
/// cancellable attach primitive, so a startup that never signals ready would
/// otherwise hang the caller (a workspace open) forever.
pub const WATCH_STARTUP_DEADLINE: Duration = Duration::from_secs(5);
/// Bounded retry count for re-attaching the OS watch after the backend
/// reports an error (including the watched root itself being replaced).
const WATCH_REATTACH_ATTEMPTS: usize = 3;
/// Backoff between reattach attempts, run inline on the dedicated watcher OS
/// thread (never the async runtime).
const WATCH_REATTACH_BACKOFF: Duration = Duration::from_millis(200);
/// How often the idle watcher thread verifies the watched root is still the
/// same directory object the OS watch was attached to. Deleting the watched
/// root produces NO error callback on either real backend we ship on -- not
/// the Windows `ReadDirectoryChangesW` path, and not Linux inotify (which
/// reports the removal as ordinary `DELETE_SELF` events and then quietly drops
/// its own watch). The watch simply goes dead, with no error, ever. Worse, a
/// delete-then-recreate of the root (restore-from-backup, unzip-over,
/// sync-client folder replace) leaves a directory at the path but the OS watch
/// still bound to the DELETED object, so existence alone cannot tell the two
/// apart. The check therefore compares the bound directory OBJECT -- see
/// [`WatchedRoot`] -- and is cheap (one `stat`, once per interval, only while
/// otherwise idle).
const WATCH_ROOT_HEALTH_POLL_INTERVAL: Duration = Duration::from_secs(2);
const OTHER_COMPUTERS_READ_INTERVAL: Duration = Duration::from_secs(10);

#[cfg(windows)]
fn other_computers_write_to(root: &Path) -> bool {
    use std::path::Prefix;
    let network = |path: &Path| {
        matches!(
            path.components().next(),
            Some(Component::Prefix(prefix))
                if matches!(prefix.kind(), Prefix::VerbatimUNC(..) | Prefix::UNC(..))
        )
    };
    std::fs::canonicalize(root).is_ok_and(|path| network(&path))
}

#[cfg(target_os = "linux")]
fn other_computers_write_to(root: &Path) -> bool {
    const SHARED_FILESYSTEMS: [u32; 12] = [
        0x6969,
        0x517b,
        0xff53_4d42,
        0xfe53_4d42,
        0x0102_1997,
        0x6573_5546,
        0x00c3_6400,
        0x5346_414f,
        0x6b41_4653,
        0x786f_4256,
        0x7c7c_6673,
        0x0bd0_0bd0,
    ];
    rustix::fs::statfs(root).is_ok_and(|stat| SHARED_FILESYSTEMS.contains(&(stat.f_type as u32)))
}

#[cfg(target_os = "macos")]
fn other_computers_write_to(root: &Path) -> bool {
    const MNT_LOCAL: u32 = 0x1000;
    rustix::fs::statfs(root).is_ok_and(|stat| stat.f_flags & MNT_LOCAL == 0)
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn other_computers_write_to(_root: &Path) -> bool {
    false
}

fn timed_read_interval(root: &Path) -> Option<Duration> {
    other_computers_write_to(root).then_some(OTHER_COMPUTERS_READ_INTERVAL)
}

/// A watcher event. Both kinds mark the generation dirty (a full
/// rescan supersedes any per-path delta), so the modeled property is
/// coalescing-without-drop, not per-path routing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchEvent {
    /// The native watcher overflowed or dropped events — uncertainty. This is
    /// the canonical dirty-generation trigger.
    Overflow,
    /// A specific path changed. Modeled for completeness.
    Changed { path: String },
}

/// Apply one event to a controller: any event marks the generation dirty. Never
/// drops evidence — the controller's dirty flag stays set until a completed
/// reconcile clears it.
pub fn apply_event(controller: &mut ReconcileController, _event: &WatchEvent) {
    controller.mark_dirty();
}

/// An injectable stub event source: a bounded queue a test loads with events,
/// then drains into a controller. Stands in for the real native watcher.
#[derive(Debug, Default)]
pub struct StubWatchSource {
    // Every event has the same effect when drained. Only the count matters.
    queued: usize,
    capacity: usize,
}

impl StubWatchSource {
    /// A stub source bounded to `capacity` queued events. Pushing beyond the
    /// bound is itself modeled as an overflow (the newest event is coalesced
    /// into an `Overflow`, never silently dropped).
    pub fn new(capacity: usize) -> Self {
        StubWatchSource {
            queued: 0,
            capacity: capacity.max(1),
        }
    }

    /// Push an event. If the bounded queue is full, the queue is collapsed to a
    /// single `Overflow` — coalescing under pressure, never dropping the
    /// evidence that *something* changed.
    pub fn push(&mut self, _event: WatchEvent) {
        self.queued = if self.queued >= self.capacity {
            1
        } else {
            self.queued + 1
        };
    }

    /// Number of queued events.
    pub fn len(&self) -> usize {
        self.queued
    }

    /// Whether the source is empty.
    pub fn is_empty(&self) -> bool {
        self.queued == 0
    }

    /// Drain every queued event into the controller, marking it dirty if any
    /// event was present. Returns whether the controller was marked dirty.
    pub fn drain_into(&mut self, controller: &mut ReconcileController) -> bool {
        let count = std::mem::take(&mut self.queued);
        for _ in 0..count {
            controller.mark_dirty();
        }
        count != 0
    }
}

/// A settled watcher notification delivered to observation and capture.
///
/// Ordinary in-place file edits carry bounded workspace-relative path hints
/// (`<= MAX_SCOPED_WATCH_HINTS`); any uncertainty, overflow, backend error,
/// folder event, policy/secret/marker touch, hard-deadline flush, or shared
/// filesystem degrades cleanly to [`WatchBurst::Full`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WatchBurst {
    /// Uncertainty or broad change: consumers must run a full bounded walk.
    Full,
    /// Bounded, sorted, deduplicated workspace-relative forward-slash paths.
    Paths(Vec<String>),
    /// Files to look at early, in place of the last ones. A burst that covers
    /// them is still to come, so a consumer never needs a full walk for them.
    Saved(Vec<String>),
}

enum ThreadMessage {
    /// A change, and whether it is [`below_ignored_folder`].
    Event(WatchBurst, bool),
    Stop,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FlushReason {
    HardDeadline,
    Settle,
}

#[derive(Default)]
struct WatchState {
    disruptions: AtomicU64,
    unavailable: AtomicBool,
    hard_deadline_flushes: AtomicU64,
    settle_flushes: AtomicU64,
    timed_reads: AtomicU64,
    scoped_flushes: AtomicU64,
    full_flushes: AtomicU64,
}

impl WatchState {
    fn record_flush(&self, reason: FlushReason, burst: &WatchBurst) {
        let counter = match reason {
            FlushReason::HardDeadline => &self.hard_deadline_flushes,
            FlushReason::Settle => &self.settle_flushes,
        };
        counter.fetch_add(1, Ordering::Relaxed);
        self.record_burst_kind(burst);
    }

    fn record_burst_kind(&self, burst: &WatchBurst) {
        let counter = match burst {
            WatchBurst::Paths(_) | WatchBurst::Saved(_) => &self.scoped_flushes,
            WatchBurst::Full => &self.full_flushes,
        };
        counter.fetch_add(1, Ordering::Relaxed);
    }
}

#[derive(Default)]
enum PendingBurst {
    #[default]
    Empty,
    Paths(BTreeSet<String>),
    Full,
}

impl PendingBurst {
    fn merge(&mut self, incoming: WatchBurst) {
        match incoming {
            WatchBurst::Full => *self = Self::Full,
            WatchBurst::Paths(paths) | WatchBurst::Saved(paths) => {
                if paths.is_empty() {
                    *self = Self::Full;
                    return;
                }
                match self {
                    Self::Full => {}
                    Self::Empty => {
                        let set: BTreeSet<String> = paths.into_iter().collect();
                        if set.len() > MAX_SCOPED_WATCH_HINTS {
                            *self = Self::Full;
                        } else {
                            *self = Self::Paths(set);
                        }
                    }
                    Self::Paths(existing) => {
                        for path in paths {
                            if existing.len() >= MAX_SCOPED_WATCH_HINTS && !existing.contains(&path)
                            {
                                *self = Self::Full;
                                return;
                            }
                            existing.insert(path);
                        }
                    }
                }
            }
        }
    }

    fn take(&mut self) -> Option<WatchBurst> {
        match std::mem::take(self) {
            Self::Empty => None,
            Self::Full => Some(WatchBurst::Full),
            Self::Paths(paths) if paths.is_empty() => Some(WatchBurst::Full),
            Self::Paths(paths) => Some(WatchBurst::Paths(paths.into_iter().collect())),
        }
    }
}

#[derive(Default)]
struct Debounce {
    // First event and the quiet-period deadline for the current burst.
    burst: Option<(Instant, Instant)>,
    pending: PendingBurst,
    /// Files saved in this burst, and when to look at them early. `Full` once
    /// anything else changed, which no save may get ahead of.
    saved: PendingBurst,
    saved_settle: Option<Instant>,
}

impl Debounce {
    fn next_deadline(&self) -> Option<Instant> {
        self.burst
            .map(|(first, settle)| settle.min(first + WATCH_HARD_DEADLINE))
            .map(|due| self.saved_settle.map_or(due, |early| early.min(due)))
    }

    /// [`Self::event`], and an early look at it if it is not in ignored folders.
    fn change(&mut self, now: Instant, incoming: WatchBurst, ignored: bool) -> Option<WatchBurst> {
        let full = self.event(now, incoming.clone());
        if !ignored && !matches!(self.saved, PendingBurst::Full) {
            self.saved.merge(incoming);
            let blocked = matches!(self.saved, PendingBurst::Full);
            self.saved_settle = Some(if blocked { now } else { now + WATCH_SETTLE });
        }
        full
    }

    /// Every save so far to look at early, or none to withdraw them. Call
    /// [`Self::timeout`] first.
    fn early(&mut self, now: Instant) -> Option<WatchBurst> {
        self.saved_settle.take_if(|settle| now >= *settle)?;
        let saved = match &self.saved {
            PendingBurst::Paths(paths) => paths.iter().cloned().collect(),
            _ => Vec::new(),
        };
        self.burst.map(|_| WatchBurst::Saved(saved))
    }

    /// Merge `incoming` into the current burst. Returns `Some(WatchBurst::Full)`
    /// when this event completes a burst at its hard deadline (hard-deadline
    /// flushes always escalate to `Full` so continuous bursts never split a
    /// rename across two scoped passes).
    fn event(&mut self, now: Instant, incoming: WatchBurst) -> Option<WatchBurst> {
        self.pending.merge(incoming);
        if let Some((first, _)) = self.burst {
            if now.saturating_duration_since(first) >= WATCH_HARD_DEADLINE {
                self.burst = None;
                let _ = self.pending.take();
                return Some(WatchBurst::Full);
            }
            self.burst = Some((first, now + WATCH_SETTLE));
        } else {
            self.burst = Some((now, now + WATCH_SETTLE));
            self.saved = PendingBurst::Empty;
            self.saved_settle = None;
        }
        None
    }

    fn flush(&mut self) -> Option<WatchBurst> {
        if self.burst.take().is_some() {
            Some(self.pending.take().unwrap_or(WatchBurst::Full))
        } else {
            self.pending.take()
        }
    }

    fn timeout(&mut self, now: Instant) -> Option<(FlushReason, WatchBurst)> {
        let (first, settle) = self.burst?;
        let hard_deadline = first + WATCH_HARD_DEADLINE;
        if now < settle.min(hard_deadline) {
            return None;
        }
        self.burst = None;
        let pending = self.pending.take().unwrap_or(WatchBurst::Full);
        // Classify by the deadline that won, even if this thread woke late.
        // Hard-deadline flushes always escalate to Full.
        if hard_deadline <= settle {
            Some((FlushReason::HardDeadline, WatchBurst::Full))
        } else {
            Some((FlushReason::Settle, pending))
        }
    }
}

/// A started native watcher plus the initial serialized reconcile result. The
/// watcher is already attached before the scan begins, so changes racing the
/// initial scan leave a subsequent sticky dirty signal rather than disappearing
/// between "scan" and "watch".
pub struct WatchStart {
    pub watcher: NativeWatcher,
    pub initial_reconcile: ReconcileRun,
}

/// Owns the native watch/debounce thread. [`NativeWatcher::stop`] joins it, so
/// no notification can arrive after stop returns.
pub struct NativeWatcher {
    stop_tx: SyncSender<ThreadMessage>,
    state: Arc<WatchState>,
    worker: Option<JoinHandle<()>>,
}

#[derive(Clone)]
pub struct WatchMonitor(Arc<WatchState>);
impl WatchMonitor {
    pub fn is_unavailable(&self) -> bool {
        self.0.unavailable.load(Ordering::Acquire)
    }
    /// Counts backend errors and root replacements, including successful reattachments.
    pub fn disruption_count(&self) -> u64 {
        self.0.disruptions.load(Ordering::Acquire)
    }
}

impl NativeWatcher {
    /// Attach the recursive OS watch, wait until it is ready, then serialize an
    /// initial full reconcile through the files actor. The returned plan still
    /// requires the normal capture apply/ack phase.
    pub async fn start(
        root: PathBuf,
        handle: FilesHandle,
        token: CancellationToken,
    ) -> Result<WatchStart, FilesError> {
        Self::start_within(root, handle, token, WATCH_STARTUP_DEADLINE).await
    }

    /// [`Self::start`] with a caller-chosen attach deadline, for tests that
    /// must not fail on a slow attach under load.
    pub async fn start_within(
        root: PathBuf,
        handle: FilesHandle,
        token: CancellationToken,
        startup_deadline: Duration,
    ) -> Result<WatchStart, FilesError> {
        Self::attach(root, handle, token, startup_deadline).await
    }

    pub async fn start_metadata(
        root: PathBuf,
        dirty: Arc<dyn Fn(WatchBurst) + Send + Sync>,
    ) -> Result<NativeWatcher, FilesError> {
        Self::start_thread(WATCH_STARTUP_DEADLINE, move |rx, tx, state, ready| {
            let timed_read = timed_read_interval(&root);
            watcher_thread(root, dirty, rx, tx, state, ready, timed_read);
        })
        .await
    }

    async fn start_thread(
        startup_deadline: Duration,
        run: impl FnOnce(
            Receiver<ThreadMessage>,
            SyncSender<ThreadMessage>,
            Arc<WatchState>,
            tokio::sync::oneshot::Sender<Result<(), FilesError>>,
        ) + Send
        + 'static,
    ) -> Result<NativeWatcher, FilesError> {
        let (message_tx, message_rx) = mpsc::sync_channel(WATCH_EVENT_QUEUE_CAPACITY);
        let stop_tx = message_tx.clone();
        let state = Arc::new(WatchState::default());
        let thread_state = Arc::clone(&state);
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let worker = std::thread::Builder::new()
            .name("dohc-native-watcher".to_owned())
            .spawn(move || run(message_rx, message_tx, thread_state, ready_tx))
            .map_err(|_| FilesError::WatcherUnavailable {
                reason: "could not spawn watcher thread",
            })?;
        let mut watcher = Self {
            stop_tx,
            state,
            worker: Some(worker),
        };
        await_ready_with_deadline(
            startup_deadline,
            ready_rx,
            &mut watcher.worker,
            &watcher.stop_tx,
            &watcher.state.unavailable,
        )
        .await?;
        Ok(watcher)
    }

    pub fn monitor(&self) -> WatchMonitor {
        WatchMonitor(Arc::clone(&self.state))
    }

    async fn attach(
        root: PathBuf,
        handle: FilesHandle,
        token: CancellationToken,
        startup_deadline: Duration,
    ) -> Result<WatchStart, FilesError> {
        let thread_handle = handle.clone();
        let mut watcher = Self::start_thread(startup_deadline, move |rx, tx, state, ready| {
            let timed_read = timed_read_interval(&root);
            watcher_thread(
                root,
                Arc::new(move |burst| match burst {
                    WatchBurst::Full => thread_handle.notify_overflow(),
                    WatchBurst::Paths(paths) => thread_handle.notify_paths(paths),
                    WatchBurst::Saved(paths) => thread_handle.offer_saved(paths),
                }),
                rx,
                tx,
                state,
                ready,
                timed_read,
            );
        })
        .await?;
        let initial = handle.reconcile_if_dirty(token).await;
        let initial_reconcile = match initial {
            Ok(run) => run,
            Err(err) => {
                let _ = watcher.stop();
                return Err(err);
            }
        };
        Ok(WatchStart {
            watcher,
            initial_reconcile,
        })
    }

    /// Stop accepting events, flush one pending burst before shutdown, drop the
    /// OS watch, and join the thread. Idempotent.
    pub fn stop(&mut self) -> Result<(), FilesError> {
        let Some(worker) = self.worker.take() else {
            return Ok(());
        };
        self.state.unavailable.store(true, Ordering::Release);
        let _ = self.stop_tx.send(ThreadMessage::Stop);
        worker.join().map_err(|_| FilesError::WatcherUnavailable {
            reason: "watcher thread panicked",
        })
    }

    /// Monotone count of watch disruptions since startup: each notify
    /// backend error and each root-identity mismatch increments it, even when
    /// the subsequent re-attach succeeds. A supervisor edge-triggers by
    /// comparing counts — a bool here could only ever be reported once per
    /// watcher, silently swallowing every later disruption on the same live
    /// watch.
    pub fn disruption_count(&self) -> u64 {
        self.state.disruptions.load(Ordering::Acquire)
    }

    /// Number of bursts flushed at the hard deadline since startup.
    pub fn hard_deadline_flush_count(&self) -> u64 {
        self.state.hard_deadline_flushes.load(Ordering::Relaxed)
    }

    /// Number of bursts flushed after the quiet period since startup.
    /// Shutdown flushes are excluded from both deadline counters.
    pub fn settle_flush_count(&self) -> u64 {
        self.state.settle_flushes.load(Ordering::Relaxed)
    }

    /// Number of times the folder was read again on the timer, with no
    /// event, because other computers write to it.
    pub fn timed_read_count(&self) -> u64 {
        self.state.timed_reads.load(Ordering::Relaxed)
    }

    /// Number of bursts published as path-scoped [`WatchBurst::Paths`] since startup.
    pub fn scoped_flush_count(&self) -> u64 {
        self.state.scoped_flushes.load(Ordering::Relaxed)
    }

    /// Number of bursts published as [`WatchBurst::Full`] since startup.
    pub fn full_flush_count(&self) -> u64 {
        self.state.full_flushes.load(Ordering::Relaxed)
    }

    /// Whether the OS watch is genuinely, permanently lost: either the
    /// watcher's bounded re-attach retries were exhausted after a backend
    /// error, or startup itself timed out. A caller observing this should
    /// restart the watcher (and, transitively, the workspace it backs)
    /// rather than continue relying on a dead watch. Distinct from
    /// [`NativeWatcher::disruption_count`], which keeps counting even when
    /// re-attach succeeds.
    ///
    /// The PRODUCTION consumer is the capture driver's supervision loop
    /// (`capture_driver.rs`): it polls this every tick, and a lost watch
    /// drops the files layer and rebuilds it on the escalating backoff
    /// schedule — closing the silent-dead-watch class this flag exists for.
    pub fn is_unavailable(&self) -> bool {
        self.state.unavailable.load(Ordering::Acquire)
    }
}

impl Drop for NativeWatcher {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

/// Wait for the watcher thread's startup handshake, bounded by `deadline`.
/// Factored out of [`NativeWatcher::start`] so the bounded-wait/detach-and-
/// reap behavior is directly unit-testable against a fake `ready` channel and
/// a fake worker, without a real `notify` backend.
async fn await_ready_with_deadline(
    deadline: Duration,
    mut ready_rx: tokio::sync::oneshot::Receiver<Result<(), FilesError>>,
    worker: &mut Option<JoinHandle<()>>,
    stop_tx: &SyncSender<ThreadMessage>,
    unavailable: &AtomicBool,
) -> Result<(), FilesError> {
    let answer = match tokio::time::timeout(deadline, &mut ready_rx).await {
        Ok(answer) => Some(answer),
        Err(_) => {
            ready_rx.close();
            ready_rx.try_recv().ok().map(Ok)
        }
    };
    match answer {
        Some(Ok(Ok(()))) => Ok(()),
        Some(Ok(Err(err))) => Err(err),
        Some(Err(_)) => Err(FilesError::WatcherUnavailable {
            reason: "watcher thread ended during startup",
        }),
        None => {
            // The worker has not signaled readiness within the deadline.
            // `notify`'s attach call is not cancellable, so it may genuinely
            // be stuck in a native OS call; synchronously joining it here
            // would risk hanging this caller too. Signal Stop (so if/when the
            // thread does reach its command loop it exits immediately -- it
            // also self-exits via the closed `ready` receiver before the
            // loop), then detach the join onto a background reaper: this
            // caller gets a bounded, observable failure now, and the worker is
            // still eventually reclaimed, rather than a synchronous hang OR a
            // silently forgotten thread that keeps running.
            let _ = stop_tx.try_send(ThreadMessage::Stop);
            if let Some(worker) = worker.take() {
                let _ = std::thread::Builder::new()
                    .name("dohc-native-watcher-startup-reaper".to_owned())
                    .spawn(move || {
                        let _ = worker.join();
                    });
            }
            unavailable.store(true, Ordering::Release);
            Err(FilesError::WatcherUnavailable {
                reason: "native watcher startup timed out",
            })
        }
    }
}

fn strip_root<'a>(root: &Path, canonical_root: Option<&Path>, path: &'a Path) -> Option<&'a Path> {
    path.strip_prefix(root)
        .ok()
        .or_else(|| canonical_root.and_then(|canon| path.strip_prefix(canon).ok()))
}

fn is_dohc_segment_key(key: &str) -> bool {
    key == crate::floor::ENGINE_STORAGE_SEGMENT
        || crate::floor::is_reserved_83_alias(key, crate::floor::ENGINE_STORAGE_SEGMENT)
}

/// Whether a normalized workspace-relative path touches `.dohc` itself, policy
/// files (`files.toml`, `visibility.toml`), `.dohc/engine` itself, or
/// `.dohc/engine/secret.key` (matched case- and alias-insensitively) and must
/// therefore force a full workspace rescan.
///
/// Ordinary files strictly below `.dohc/` (such as `.dohc/chats/*`,
/// `.dohc/local/*`, `.dohc/manifest.json`) return `false` so writes there do
/// not force full workspace walks.
pub(crate) fn is_dohc_full_rescan_path(rel: &str) -> bool {
    let mut segments = rel.split('/');
    let Some(first) = segments.next() else {
        return true;
    };
    let first_key = crate::floor::reserved_key(first);
    if !is_dohc_segment_key(&first_key) {
        return false;
    }
    let Some(second) = segments.next() else {
        // `.dohc` directory itself (created, deleted, renamed, or swapped for a link).
        return true;
    };
    let second_key = crate::floor::reserved_key(second);
    let third = segments.next();
    let fourth = segments.next();
    if third.is_none() {
        return matches!(
            second_key.as_str(),
            "files.toml" | "visibility.toml" | "engine"
        ) || crate::floor::is_reserved_83_alias(&second_key, "files.toml")
            || crate::floor::is_reserved_83_alias(&second_key, "visibility.toml")
            || crate::floor::is_reserved_83_alias(&second_key, "engine");
    }
    if fourth.is_none()
        && (second_key == "engine" || crate::floor::is_reserved_83_alias(&second_key, "engine"))
        && let Some(third) = third
    {
        let third_key = crate::floor::reserved_key(third);
        return third_key == "secret.key"
            || crate::floor::is_reserved_83_alias(&third_key, "secret.key");
    }
    false
}

fn engine_storage_event(root: &Path, canonical_root: Option<&Path>, event: &notify::Event) -> bool {
    let ordinary = match event.kind {
        EventKind::Access(AccessKind::Any | AccessKind::Read)
        | EventKind::Create(CreateKind::Any | CreateKind::File | CreateKind::Folder)
        | EventKind::Modify(ModifyKind::Any)
        | EventKind::Modify(ModifyKind::Data(
            DataChange::Any | DataChange::Size | DataChange::Content,
        ))
        | EventKind::Modify(ModifyKind::Metadata(
            MetadataKind::Any
            | MetadataKind::AccessTime
            | MetadataKind::WriteTime
            | MetadataKind::Permissions
            | MetadataKind::Ownership
            | MetadataKind::Extended,
        ))
        | EventKind::Modify(ModifyKind::Name(
            RenameMode::Any | RenameMode::From | RenameMode::To | RenameMode::Both,
        ))
        | EventKind::Remove(RemoveKind::Any | RemoveKind::File | RemoveKind::Folder) => true,
        EventKind::Access(AccessKind::Open(mode) | AccessKind::Close(mode)) => {
            mode != AccessMode::Other
        }
        _ => false,
    };
    if !ordinary || event.need_rescan() || event.paths.is_empty() || !root.is_absolute() {
        return false;
    }
    event.paths.iter().all(|path| {
        let Some(relative) = strip_root(root, canonical_root, path) else {
            return false;
        };
        let mut components = relative.components();
        for expected in [crate::floor::ENGINE_STORAGE_SEGMENT, "engine"] {
            let Some(Component::Normal(name)) = components.next() else {
                return false;
            };
            let Some(name) = name.to_str() else {
                return false;
            };
            if crate::floor::normalize_segment(name) != expected {
                return false;
            }
        }
        let Some(Component::Normal(name)) = components.next() else {
            return false;
        };
        let Some(name) = name.to_str() else {
            return false;
        };
        if components.clone().next().is_none()
            && crate::floor::normalize_segment(name) == "secret.key"
        {
            return false;
        }
        components.all(
            |component| matches!(component, Component::Normal(name) if name.to_str().is_some()),
        )
    })
}

fn classify_event_burst(
    root: &Path,
    canonical_root: Option<&Path>,
    event: &notify::Event,
) -> WatchBurst {
    if event.need_rescan() || event.paths.is_empty() || !root.is_absolute() {
        return WatchBurst::Full;
    }
    let escalates_kind = matches!(
        event.kind,
        EventKind::Any
            | EventKind::Other
            | EventKind::Create(_)
            | EventKind::Remove(_)
            | EventKind::Modify(ModifyKind::Name(_))
    );
    if escalates_kind {
        return WatchBurst::Full;
    }
    let mut paths = BTreeSet::new();
    for path in &event.paths {
        let Some(relative) = strip_root(root, canonical_root, path) else {
            return WatchBurst::Full;
        };
        let mut rel = String::new();
        for component in relative.components() {
            let Component::Normal(name) = component else {
                return WatchBurst::Full;
            };
            let Some(segment) = name.to_str() else {
                return WatchBurst::Full;
            };
            if segment.is_empty() || segment.contains(['/', '\\']) {
                return WatchBurst::Full;
            }
            #[cfg(windows)]
            if segment.contains('~') {
                return WatchBurst::Full;
            }
            if !rel.is_empty() {
                rel.push('/');
            }
            rel.push_str(segment);
        }
        if rel.is_empty()
            || is_dohc_full_rescan_path(&rel)
            || crate::reconcile::is_access_marker(&rel)
        {
            return WatchBurst::Full;
        }
        paths.insert(rel);
        if paths.len() > MAX_SCOPED_WATCH_HINTS {
            return WatchBurst::Full;
        }
    }
    if paths.is_empty() {
        WatchBurst::Full
    } else {
        WatchBurst::Paths(paths.into_iter().collect())
    }
}

/// Whether an event is certainly inside folders every scan skips, such as
/// `.git`. A write may also name that folder itself. Not `.dohc`, which has its
/// own rules, and not a short Windows name, which may stand for another folder.
fn below_ignored_folder(
    root: &Path,
    canonical_root: Option<&Path>,
    event: &notify::Event,
    write: bool,
) -> bool {
    use crate::floor;
    !event.need_rescan()
        && !event.paths.is_empty()
        && event.paths.iter().all(|path| {
            strip_root(root, canonical_root, path)
                .and_then(|path| if write { Some(path) } else { path.parent() })
                .and_then(|folder| folder.iter().map(|name| name.to_str()).collect())
                .is_some_and(|names: Vec<&str>| {
                    names.iter().all(|name| {
                        !name.contains('~')
                            && floor::reserved_key(name) != floor::ENGINE_STORAGE_SEGMENT
                    }) && names
                        .iter()
                        .any(|name| floor::segment_is_ignored(&floor::normalize_segment(name)))
                })
        })
}

/// Whether an event says only that something was opened or read.
///
/// Linux reports every open, and a scan opens each folder it walks. If an
/// open counted as a change, every scan would ask for the next one, for as
/// long as the workspace stays open. A write, a new name and a removal each
/// arrive as their own event.
fn reads_only(event: &notify::Event) -> bool {
    !event.need_rescan()
        && matches!(
            event.kind,
            EventKind::Access(
                AccessKind::Open(_) | AccessKind::Read | AccessKind::Close(AccessMode::Read)
            )
        )
}

/// Whether an error may mean the watch on the root is gone.
///
/// A folder below the root that the backend cannot read is reported with its
/// own path while the watch on everything else keeps working. Attaching again
/// would meet the same folder and report it again, without end. Reaching the
/// limit on watches names a folder too, but the rest of the tree goes unwatched.
/// The callback remembers each unreadable folder and attaches again once a
/// change names it or a folder above it, because only a new watch reaches
/// inside it.
fn watch_lost(root: &Path, canonical_root: Option<&Path>, error: &notify::Error) -> bool {
    matches!(error.kind, notify::ErrorKind::MaxFilesWatch)
        || error.paths.is_empty()
        || error.paths.iter().any(|path| {
            path == root
                || canonical_root.is_some_and(|canon| path == canon)
                || strip_root(root, canonical_root, path).is_none()
        })
}

fn event_callback(
    root: PathBuf,
    canonical_root: Option<PathBuf>,
    dirty: Arc<dyn Fn(WatchBurst) + Send + Sync>,
    tx: SyncSender<ThreadMessage>,
    state: Arc<WatchState>,
    backend_error: Arc<AtomicBool>,
    overflow_pending: Arc<AtomicBool>,
) -> impl FnMut(Result<notify::Event, notify::Error>) + Send {
    let mut unreadable: Vec<PathBuf> = Vec::new();
    move |event| {
        if event.as_ref().is_ok_and(|event| {
            reads_only(event) || engine_storage_event(&root, canonical_root.as_deref(), event)
        }) {
            return;
        }
        let attach_again = match &event {
            Err(error) if watch_lost(&root, canonical_root.as_deref(), error) => true,
            Err(error) => {
                for path in &error.paths {
                    if !unreadable.contains(path) {
                        unreadable.push(path.clone());
                    }
                }
                false
            }
            Ok(event) => event
                .paths
                .iter()
                .any(|path| unreadable.iter().any(|folder| folder.starts_with(path))),
        };
        let burst = if attach_again {
            unreadable.clear();
            state.disruptions.fetch_add(1, Ordering::AcqRel);
            backend_error.store(true, Ordering::Release);
            overflow_pending.store(true, Ordering::Release);
            dirty(WatchBurst::Full);
            WatchBurst::Full
        } else {
            match &event {
                Ok(event) => classify_event_burst(&root, canonical_root.as_deref(), event),
                Err(_) => WatchBurst::Full,
            }
        };
        let write = matches!(burst, WatchBurst::Paths(_));
        let ignored = event.as_ref().is_ok_and(|event| {
            !attach_again && below_ignored_folder(&root, canonical_root.as_deref(), event, write)
        });
        // A full queue drops the message, so escalate the non-droppable
        // overflow bit so no dropped path can ever leave a partial burst.
        if tx.try_send(ThreadMessage::Event(burst, ignored)).is_err() {
            overflow_pending.store(true, Ordering::Release);
        }
    }
}

/// Inject one path change through the callback and settle it without an OS
/// backend or wall-clock wait. Available only with the test fault seam.
#[cfg(feature = "fault-injection")]
#[doc(hidden)]
pub fn notify_settled_change_for_harness(root: PathBuf, path: PathBuf, handle: &FilesHandle) {
    let (tx, rx) = mpsc::sync_channel(1);
    let dirty_handle = handle.clone();
    let dirty: Arc<dyn Fn(WatchBurst) + Send + Sync> = Arc::new(move |burst| match burst {
        WatchBurst::Full => dirty_handle.notify_overflow(),
        WatchBurst::Paths(paths) => dirty_handle.notify_paths(paths),
        WatchBurst::Saved(paths) => dirty_handle.offer_saved(paths),
    });
    let canonical_root = std::fs::canonicalize(&root).ok();
    let overflow_pending = Arc::new(AtomicBool::new(false));
    let mut callback = event_callback(
        root,
        canonical_root,
        Arc::clone(&dirty),
        tx,
        Arc::new(WatchState::default()),
        Arc::new(AtomicBool::new(false)),
        Arc::clone(&overflow_pending),
    );
    callback(Ok(
        notify::Event::new(EventKind::Modify(ModifyKind::Any)).add_path(path)
    ));
    let mut debounce = Debounce::default();
    let now = Instant::now();
    if overflow_pending.swap(false, Ordering::AcqRel)
        && let Some(burst) = debounce.event(now, WatchBurst::Full)
    {
        dirty(burst);
    }
    for message in rx.try_iter() {
        if let ThreadMessage::Event(incoming, _) = message
            && let Some(burst) = debounce.event(now, incoming)
        {
            dirty(burst);
        }
    }
    if let Some((_, burst)) = debounce.timeout(now + WATCH_SETTLE) {
        dirty(burst);
    }
}

fn watcher_thread(
    root: PathBuf,
    dirty: Arc<dyn Fn(WatchBurst) + Send + Sync>,
    rx: Receiver<ThreadMessage>,
    callback_tx: SyncSender<ThreadMessage>,
    state: Arc<WatchState>,
    ready: tokio::sync::oneshot::Sender<Result<(), FilesError>>,
    timed_read: Option<Duration>,
) {
    let config = notify::Config::default().with_follow_symlinks(false);
    let unavailable = &state.unavailable;
    // Sticky, NON-DROPPABLE backend-error and overflow signals. The bounded
    // `callback_tx` event queue can drop a `try_send` under load, so neither
    // a re-attach request nor a dropped path-hint escalation may ride on it.
    let backend_error_pending = Arc::new(AtomicBool::new(false));
    let overflow_pending = Arc::new(AtomicBool::new(false));
    let canonical_root = std::fs::canonicalize(&root).ok();
    let mut watcher = match notify::RecommendedWatcher::new(
        event_callback(
            root.clone(),
            canonical_root,
            Arc::clone(&dirty),
            callback_tx,
            Arc::clone(&state),
            Arc::clone(&backend_error_pending),
            Arc::clone(&overflow_pending),
        ),
        config,
    ) {
        Ok(watcher) => watcher,
        Err(_) => {
            let _ = ready.send(Err(FilesError::WatcherUnavailable {
                reason: "native watcher backend could not be created",
            }));
            return;
        }
    };
    // Bind to the exact directory object before attaching, so the health poll
    // can detect a delete-then-recreate that existence alone would miss.
    // Binding first is deliberate: a swap landing between these two lines
    // leaves the bound object different from what the path now names, and the
    // poll resolves that with a re-attach. Binding afterwards would record the
    // new object while the watch still sat on the old one -- a dead watch the
    // poll could never see.
    let mut watched_root = WatchedRoot::bind(&root);
    if watcher.watch(&root, RecursiveMode::Recursive).is_err() {
        let _ = ready.send(Err(FilesError::WatcherUnavailable {
            reason: "workspace root could not be watched",
        }));
        return;
    }
    if ready.send(Ok(())).is_err() {
        return;
    }

    let force_full = timed_read.is_some();
    let publish = |reason: Option<FlushReason>, burst: WatchBurst| {
        let burst = if force_full { WatchBurst::Full } else { burst };
        match reason {
            Some(reason) => state.record_flush(reason, &burst),
            None => state.record_burst_kind(&burst),
        }
        dirty(burst);
    };

    let mut debounce = Debounce::default();
    let now = Instant::now();
    let mut next_timed_read = timed_read.map(|interval| now + interval);
    let mut next_health_check = now + WATCH_ROOT_HEALTH_POLL_INTERVAL;
    loop {
        // Consume non-droppable backend-error and overflow signals first.
        if backend_error_pending.swap(false, Ordering::AcqRel)
            && !unavailable.load(Ordering::Acquire)
        {
            watched_root = WatchedRoot::bind(&root);
            attempt_reattach(&mut watcher, &root, unavailable, dirty.as_ref());
            state.record_burst_kind(&WatchBurst::Full);
        }
        if overflow_pending.swap(false, Ordering::AcqRel)
            && let Some(burst) = debounce.change(Instant::now(), WatchBurst::Full, false)
        {
            publish(Some(FlushReason::HardDeadline), burst);
        }
        let now = Instant::now();
        if let Some((reason, burst)) = debounce.timeout(now) {
            publish(Some(reason), burst);
        }
        // Every look at a shared folder is a full one, so it gets no early one.
        if let Some(burst) = debounce.early(now).filter(|_| !force_full) {
            publish(Some(FlushReason::Settle), burst);
        }
        if let (Some(interval), Some(at)) = (timed_read, next_timed_read)
            && now >= at
        {
            state.timed_reads.fetch_add(1, Ordering::Relaxed);
            publish(None, WatchBurst::Full);
            next_timed_read = Some(now + interval);
        }
        if now >= next_health_check {
            next_health_check = now + WATCH_ROOT_HEALTH_POLL_INTERVAL;
            if !unavailable.load(Ordering::Acquire) && !watched_root.still_bound(&root) {
                state.disruptions.fetch_add(1, Ordering::AcqRel);
                watched_root = WatchedRoot::bind(&root);
                attempt_reattach(&mut watcher, &root, unavailable, dirty.as_ref());
                state.record_burst_kind(&WatchBurst::Full);
            }
        }
        let wait_until = [
            debounce.next_deadline(),
            next_timed_read,
            Some(next_health_check),
        ]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or(next_health_check);
        let message = match rx.recv_timeout(wait_until.saturating_duration_since(Instant::now())) {
            Ok(message) => Some(message),
            Err(RecvTimeoutError::Timeout) => None,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        match message {
            Some(ThreadMessage::Event(incoming, ignored)) => {
                let (incoming, ignored) = if overflow_pending.swap(false, Ordering::AcqRel) {
                    (WatchBurst::Full, false)
                } else {
                    (incoming, ignored)
                };
                if let Some(burst) = debounce.change(Instant::now(), incoming, ignored) {
                    // A ready queued event must not postpone the hard bound:
                    // publish the whole burst as Full even when the queue never drains.
                    publish(Some(FlushReason::HardDeadline), burst);
                }
            }
            Some(ThreadMessage::Stop) => {
                // Final-flush parity: pending evidence (including any queued
                // overflow) is published before the thread exits; join
                // guarantees it cannot publish afterward.
                let overflowed = overflow_pending.swap(false, Ordering::AcqRel);
                match (overflowed, debounce.flush()) {
                    (true, _) => dirty(WatchBurst::Full),
                    (false, Some(burst)) => {
                        dirty(if force_full { WatchBurst::Full } else { burst });
                    }
                    (false, None) => {}
                }
                break;
            }
            None => {}
        }
    }
    drop(watcher);
}

fn attempt_reattach(
    watcher: &mut notify::RecommendedWatcher,
    root: &Path,
    unavailable: &AtomicBool,
    dirty: &dyn Fn(WatchBurst),
) {
    // Drop any stale watch first. On a delete-then-recreate the backend may
    // still hold a path-keyed watch bound to the DELETED directory object, so
    // a bare `watch()` can be a no-op that never re-points at the new inode;
    // an explicit unwatch (ignored if there is nothing to drop) forces a
    // genuine rebind. Harmless on the backend-error path too.
    let _ = watcher.unwatch(root);
    let attached = (0..WATCH_REATTACH_ATTEMPTS).any(|attempt| {
        if attempt > 0 {
            std::thread::sleep(WATCH_REATTACH_BACKOFF);
        }
        watcher.watch(root, RecursiveMode::Recursive).is_ok()
    });
    if !attached {
        unavailable.store(true, Ordering::Release);
    }
    // Reported last, in both cases. A change made while no watch was attached
    // raised no event, so a scan must follow the new watch. And whoever waits
    // on this watcher must look again to find a lost watch unavailable.
    dirty(WatchBurst::Full);
}

/// The directory object the OS watch is bound to: its file identity, plus --
/// on Unix -- an open handle that PINS it.
///
/// Recorded identity alone is not sound on Linux, because inode numbers are
/// RECYCLED. On ext4 an `rmdir` immediately followed by `mkdir` at the same
/// path hands the new directory the very same `(st_dev, st_ino)` the deleted
/// one had (measured here: every iteration), and `file_id`'s own documentation
/// warns that "IDs may be re-used". Comparing a number recorded at attach time
/// against a freshly read one is then a use-after-free of an identifier: it
/// answers "same directory object" for a root that was replaced. Since inotify
/// watches INODES rather than paths, the watch stays bound to the dead object
/// forever -- no event, no error, `disruption_count` still 0 and
/// `is_unavailable` still false -- which is exactly the silent-dead-watch this
/// check exists to prevent.
///
/// Holding the directory open closes that hole: the kernel cannot free, and so
/// cannot recycle, an inode that is still referenced, so a recreated root is
/// guaranteed a different number and the comparison becomes sound. Only the
/// root directory's own inode is pinned (not its contents), and the pin is
/// released the moment we rebind. The handle is Unix-only: on Windows an open
/// directory handle would block the very `rmdir` this is meant to observe, and
/// NTFS file IDs are not recycled this way.
struct WatchedRoot {
    /// `None` (unreadable) forces the next poll to treat the root as changed
    /// and re-attach, rather than silently skipping the check.
    identity: Option<file_id::FileId>,
    /// Unix inode pin; see the type docs. Its lifetime is the guarantee, so it
    /// is deliberately never read after construction.
    #[cfg(unix)]
    _pin: Option<std::fs::File>,
}

impl WatchedRoot {
    /// Bind to whatever directory object `root` names right now.
    #[cfg(unix)]
    fn bind(root: &Path) -> Self {
        use std::os::unix::fs::MetadataExt;
        // Read the identity through the pinned handle rather than with a
        // second path lookup, so the recorded identity always describes the
        // object actually held open.
        let pin = std::fs::File::open(root).ok();
        let identity = pin
            .as_ref()
            .and_then(|dir| dir.metadata().ok())
            .map(|meta| file_id::FileId::new_inode(meta.dev(), meta.ino()));
        WatchedRoot {
            identity,
            _pin: pin,
        }
    }

    /// Bind to whatever directory object `root` names right now.
    #[cfg(not(unix))]
    fn bind(root: &Path) -> Self {
        WatchedRoot {
            identity: file_id::get_file_id(root).ok(),
        }
    }

    /// Whether `root` still resolves to the bound directory object -- not mere
    /// existence, which cannot distinguish the original directory from a
    /// delete-then-recreate that leaves the OS watch pointing at a dead
    /// object. Any ambiguity (the root is unreadable now, or was unreadable
    /// when bound) counts as not bound, so it feeds a re-attach attempt rather
    /// than a silent skip.
    fn still_bound(&self, root: &Path) -> bool {
        match (self.identity, file_id::get_file_id(root).ok()) {
            (Some(bound), Some(current)) => bound == current,
            _ => false,
        }
    }
}

#[cfg(test)]
mod callback_tests {
    use super::*;

    use dohc_test_scratch::ScratchDir;

    struct Callback {
        send: Box<dyn FnMut(Result<notify::Event, notify::Error>) + Send>,
        messages: Receiver<ThreadMessage>,
        dirty_calls: Arc<AtomicU64>,
        state: Arc<WatchState>,
        backend_error: Arc<AtomicBool>,
        overflow_pending: Arc<AtomicBool>,
    }

    impl Callback {
        fn new(root: &Path, capacity: usize) -> Self {
            let (tx, messages) = mpsc::sync_channel(capacity);
            let dirty_calls = Arc::new(AtomicU64::new(0));
            let calls = Arc::clone(&dirty_calls);
            let state = Arc::new(WatchState::default());
            let backend_error = Arc::new(AtomicBool::new(false));
            let overflow_pending = Arc::new(AtomicBool::new(false));
            let canonical_root = std::fs::canonicalize(root).ok();
            Self {
                send: Box::new(event_callback(
                    root.to_path_buf(),
                    canonical_root,
                    Arc::new(move |_| {
                        calls.fetch_add(1, Ordering::AcqRel);
                    }),
                    tx,
                    Arc::clone(&state),
                    Arc::clone(&backend_error),
                    Arc::clone(&overflow_pending),
                )),
                messages,
                dirty_calls,
                state,
                backend_error,
                overflow_pending,
            }
        }

        fn expect_queued(&mut self, event: notify::Event) -> WatchBurst {
            (self.send)(Ok(event.clone()));
            let burst = match self.messages.try_recv() {
                Ok(ThreadMessage::Event(burst, _)) => burst,
                _ => panic!("event was dropped: {event:?}"),
            };
            self.expect_quiet();
            burst
        }

        fn expect_quiet(&self) {
            assert!(matches!(
                self.messages.try_recv(),
                Err(mpsc::TryRecvError::Empty)
            ));
            assert_eq!(self.dirty_calls.load(Ordering::Acquire), 0);
            assert_eq!(self.state.disruptions.load(Ordering::Acquire), 0);
            assert!(!self.backend_error.load(Ordering::Acquire));
        }
    }

    #[test]
    fn ordinary_engine_descendant_events_never_queue_or_mark_dirty() {
        let root = ScratchDir::new_named("watch-callback").unwrap();
        let mut callback = Callback::new(root.path(), 1);
        for kind in [
            EventKind::Access(AccessKind::Read),
            EventKind::Access(AccessKind::Close(AccessMode::Write)),
            EventKind::Create(CreateKind::Any),
            EventKind::Create(CreateKind::Folder),
            EventKind::Modify(ModifyKind::Any),
            EventKind::Modify(ModifyKind::Data(DataChange::Content)),
            EventKind::Modify(ModifyKind::Metadata(MetadataKind::WriteTime)),
            EventKind::Modify(ModifyKind::Name(RenameMode::From)),
            EventKind::Modify(ModifyKind::Name(RenameMode::To)),
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
            EventKind::Remove(RemoveKind::Any),
            EventKind::Remove(RemoveKind::File),
        ] {
            (callback.send)(Ok(notify::Event::new(kind)
                .add_path(root.join(".dohc/engine/engine.db-wal"))
                .add_path(root.join(".dohc/engine/blobs/new"))));
            callback.expect_quiet();
        }
    }

    #[test]
    fn scoped_burst_classification_escalates_policy_markers_folders_overflow_and_hard_deadline() {
        let root = ScratchDir::new_named("watch-scoped-classify").unwrap();
        let mut callback = Callback::new(root.path(), 4);

        // Ordinary file edit -> Paths.
        let edit = callback.expect_queued(
            notify::Event::new(EventKind::Modify(ModifyKind::Data(DataChange::Content)))
                .add_path(root.join("notes/todo.md")),
        );
        assert_eq!(edit, WatchBurst::Paths(vec!["notes/todo.md".to_owned()]));

        // Non-policy `.dohc/chats/*` stays in Paths (does not force Full).
        let chat = callback.expect_queued(
            notify::Event::new(EventKind::Modify(ModifyKind::Data(DataChange::Content)))
                .add_path(root.join(".dohc/chats/thread.json")),
        );
        assert_eq!(
            chat,
            WatchBurst::Paths(vec![".dohc/chats/thread.json".to_owned()])
        );

        // Policy files, `.dohc` itself, `.dohc/engine` itself, and access markers -> Full.
        for path in [
            ".dohc",
            ".DOHC/files.toml",
            ".do\u{200b}hc/visibility.toml",
            ".dohc/engine",
            "DOHC~1/files.toml",
            "shared/.dohc-access",
            "shared/.DOHC-ACCESS",
        ] {
            let burst = callback.expect_queued(
                notify::Event::new(EventKind::Modify(ModifyKind::Any)).add_path(root.join(path)),
            );
            assert_eq!(burst, WatchBurst::Full, "must escalate: {path}");
        }

        // Membership-changing events (create/remove/rename), Any, Other, and need_rescan -> Full.
        for event in [
            notify::Event::new(EventKind::Create(CreateKind::Folder))
                .add_path(root.join("notes/sub")),
            notify::Event::new(EventKind::Create(CreateKind::File))
                .add_path(root.join("notes/new.md")),
            notify::Event::new(EventKind::Remove(RemoveKind::Folder))
                .add_path(root.join("notes/sub")),
            notify::Event::new(EventKind::Remove(RemoveKind::File))
                .add_path(root.join("notes/old.md")),
            notify::Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::From)))
                .add_path(root.join("notes/old.md")),
            notify::Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::To)))
                .add_path(root.join("notes/new.md")),
            notify::Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Any)))
                .add_path(root.join("notes/any.md")),
            notify::Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both)))
                .add_path(root.join("notes/old.md"))
                .add_path(root.join("notes/new.md")),
            notify::Event::new(EventKind::Any).add_path(root.join("notes/todo.md")),
            notify::Event::new(EventKind::Other).add_path(root.join("notes/todo.md")),
            notify::Event::new(EventKind::Modify(ModifyKind::Data(DataChange::Content)))
                .add_path(root.join("notes/todo.md"))
                .set_flag(notify::event::Flag::Rescan),
        ] {
            assert_eq!(callback.expect_queued(event), WatchBurst::Full);
        }

        // Recreated hard-link alias under an ignored directory: Create + Modify +
        // Remove + Create within one debounce window must stay Full before dedup.
        let alias = root.join("node_modules/alias.md");
        let mut alias_debounce = Debounce::default();
        let t_alias = Instant::now();
        for kind in [
            EventKind::Create(CreateKind::File),
            EventKind::Modify(ModifyKind::Data(DataChange::Content)),
            EventKind::Remove(RemoveKind::File),
            EventKind::Create(CreateKind::File),
        ] {
            let burst = callback.expect_queued(notify::Event::new(kind).add_path(alias.clone()));
            assert_eq!(alias_debounce.event(t_alias, burst), None);
        }
        assert_eq!(
            alias_debounce.timeout(t_alias + WATCH_SETTLE),
            Some((FlushReason::Settle, WatchBurst::Full))
        );

        // Queue saturation sets non-droppable overflow_pending.
        let mut full_cb = Callback::new(root.path(), 1);
        (full_cb.send)(Ok(notify::Event::new(EventKind::Modify(ModifyKind::Data(
            DataChange::Content,
        )))
        .add_path(root.join("notes/a.md"))));
        assert!(!full_cb.overflow_pending.load(Ordering::Acquire));
        (full_cb.send)(Ok(notify::Event::new(EventKind::Modify(ModifyKind::Data(
            DataChange::Content,
        )))
        .add_path(root.join("notes/b.md"))));
        assert!(full_cb.overflow_pending.load(Ordering::Acquire));

        // Debounce cap (64 fits, 65 overflows) and hard-deadline always yields Full.
        let mut debounce = Debounce::default();
        let t0 = Instant::now();
        for i in 0..MAX_SCOPED_WATCH_HINTS {
            assert_eq!(
                debounce.event(t0, WatchBurst::Paths(vec![format!("notes/f-{i}.md")])),
                None
            );
        }
        assert_eq!(
            debounce.timeout(t0 + WATCH_SETTLE).map(|(_, b)| match b {
                WatchBurst::Paths(p) => p.len(),
                _ => 0,
            }),
            Some(MAX_SCOPED_WATCH_HINTS)
        );

        let mut overflow_debounce = Debounce::default();
        for i in 0..=MAX_SCOPED_WATCH_HINTS {
            assert_eq!(
                overflow_debounce.event(t0, WatchBurst::Paths(vec![format!("notes/f-{i}.md")])),
                None
            );
        }
        assert_eq!(
            overflow_debounce.timeout(t0 + WATCH_SETTLE),
            Some((FlushReason::Settle, WatchBurst::Full))
        );

        let mut hard_debounce = Debounce::default();
        assert_eq!(
            hard_debounce.event(t0, WatchBurst::Paths(vec!["notes/a.md".to_owned()])),
            None
        );
        assert_eq!(
            hard_debounce.event(
                t0 + WATCH_HARD_DEADLINE,
                WatchBurst::Paths(vec!["notes/b.md".to_owned()])
            ),
            Some(WatchBurst::Full)
        );
    }

    #[test]
    fn an_early_look_at_a_save_waits_for_no_ignored_folder_and_passes_no_other_change() {
        const CREATE: EventKind = EventKind::Create(CreateKind::File);
        const WRITE: EventKind = EventKind::Modify(ModifyKind::Any);
        const REMOVE: EventKind = EventKind::Remove(RemoveKind::File);
        const TO: EventKind = EventKind::Modify(ModifyKind::Name(RenameMode::To));
        let root = ScratchDir::new_named("watch-early").unwrap();
        let mut callback = Callback::new(root.path(), 4);
        // Git works without a pause while `changes` arrive at their
        // millisecond. An empty path is an overflow. Returns every burst.
        let mut run = |changes: &[(u64, EventKind, &str)]| {
            let start = Instant::now();
            let mut debounce = Debounce::default();
            let mut bursts = Vec::new();
            for ms in (0..=4_000).step_by(100) {
                let now = start + Duration::from_millis(ms);
                bursts.extend(debounce.timeout(now).map(|(_, burst)| (ms, burst)));
                bursts.extend(debounce.early(now).map(|burst| (ms, burst)));
                let git = [
                    (ms, CREATE, ".git/index.lock"),
                    (ms, WRITE, ".git"),
                    (ms, TO, ".git/index"),
                ];
                for (_, kind, path) in changes.iter().filter(|(at, ..)| *at == ms).chain(&git) {
                    let (burst, ignored) = if path.is_empty() {
                        (WatchBurst::Full, false)
                    } else {
                        (callback.send)(Ok(notify::Event::new(*kind).add_path(root.join(path))));
                        match callback.messages.try_recv() {
                            Ok(ThreadMessage::Event(burst, ignored)) => (burst, ignored),
                            _ => panic!("event was dropped: {kind:?} {path}"),
                        }
                    };
                    assert_eq!(debounce.change(now, burst, ignored), None);
                }
            }
            bursts
        };
        let full = (4_000, WatchBurst::Full);
        let saved = |ms| (ms, WatchBurst::Saved(vec!["note.md".to_owned()]));

        assert_eq!(
            run(&[(0, WRITE, "note.md"), (1_000, WRITE, "note.md")]),
            [saved(500), saved(1_500), full.clone()]
        );
        // Each look has every save so far, so one that was declined keeps the
        // later ones waiting. Another change withdraws them all.
        assert_eq!(
            run(&[
                (0, WRITE, "note.md"),
                (600, WRITE, "other.md"),
                (1_200, CREATE, "new.md"),
                (1_800, WRITE, "note.md"),
            ]),
            [
                saved(500),
                (
                    1_100,
                    WatchBurst::Saved(vec!["note.md".to_owned(), "other.md".to_owned()])
                ),
                (1_300, WatchBurst::Saved(Vec::new())),
                full.clone(),
            ]
        );
        // Inotify can report a delete in a folder just moved out of an ignored
        // one under its old name, so an ignored event keeps its full scan too.
        assert_eq!(
            run(&[(0, REMOVE, "node_modules/moved/a.md")]),
            std::slice::from_ref(&full)
        );
        let many: Vec<_> = (0..=MAX_SCOPED_WATCH_HINTS)
            .map(|i| format!("{i}.md"))
            .collect();
        let mut many: Vec<_> = many.iter().map(|path| (0, WRITE, path.as_str())).collect();
        many.push((600, WRITE, "note.md"));
        let withdrawn = |ms| (ms, WatchBurst::Saved(Vec::new()));
        assert_eq!(run(&many), [withdrawn(100), full.clone()]);
        for (kind, path) in [
            (CREATE, "new.md"),
            (TO, "note.md"),
            (CREATE, ".git"),
            (REMOVE, "GIT~1/a.md"),
            (WRITE, "shared/.dohc-access"),
            (WRITE, ".dohc/visibility.toml"),
            (WRITE, ""),
        ] {
            assert_eq!(
                run(&[(0, kind, path), (600, WRITE, "note.md")]),
                [withdrawn(100), full.clone()],
                "{kind:?} {path}"
            );
        }

        // Stopping passes on ignored work that has not settled.
        let (tx, rx) = mpsc::sync_channel(4);
        let (ready, _attached) = tokio::sync::oneshot::channel();
        tx.send(ThreadMessage::Event(WatchBurst::Full, true))
            .unwrap();
        tx.send(ThreadMessage::Stop).unwrap();
        let bursts = Arc::new(std::sync::Mutex::new(Vec::new()));
        let seen = Arc::clone(&bursts);
        watcher_thread(
            root.to_path_buf(),
            Arc::new(move |burst| seen.lock().unwrap().push(burst)),
            rx,
            tx,
            Arc::default(),
            ready,
            None,
        );
        assert_eq!(*bursts.lock().unwrap(), [WatchBurst::Full]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_test_scratch::ScratchDir;

    /// The defect [`WatchedRoot`]'s pin exists for: on ext4, `rmdir` followed
    /// by `mkdir` at the same path is handed the same inode number, so an
    /// unpinned identity comparison answers "still the same directory object"
    /// for a root that was replaced -- leaving inotify bound to the dead one,
    /// with no error and no event, forever.
    #[test]
    fn a_recreated_root_is_never_reported_as_the_object_the_watch_is_bound_to() {
        let root = ScratchDir::new_named("r14-watch").expect("create temp root");
        let bound = WatchedRoot::bind(&root);
        assert!(
            bound.still_bound(&root),
            "an untouched root must stay bound, or the poll would reattach forever"
        );

        std::fs::remove_dir_all(&root).expect("delete root");
        std::fs::create_dir(&root).expect("recreate root");

        assert!(
            !bound.still_bound(&root),
            "a recreated root must not be mistaken for the directory object the watch is bound to"
        );
    }
}
