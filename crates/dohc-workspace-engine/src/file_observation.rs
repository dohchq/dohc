use crate::events::EngineEvents;
use crate::lock;
use dohc_engine_files::observation::{
    ObservationChanges, ObservationCursor, ObservationFeed, ObservationWalker,
};
use dohc_engine_files::watch::{
    MAX_SCOPED_WATCH_HINTS, WATCH_STARTUP_DEADLINE, WatchBurst, WatchMonitor,
};
use dohc_engine_files::{CancellationToken, FilesError, FilesHandle, NativeWatcher, ScanBounds};
use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, AtomicU64, Ordering},
};

/// What wakes the observation worker. It waits for one of these and keeps no
/// timer, so a workspace nobody changes costs nothing.
enum Wake {
    /// A caller waits for a walk that sees what is on disk now.
    Drain(
        CancellationToken,
        tokio::sync::oneshot::Sender<Result<(), FilesError>>,
    ),
    /// The watcher reported a change or lost its watch, or the worker is to stop.
    Changed,
}

#[derive(Clone)]
pub(crate) struct ObservationHandle {
    requests: std::sync::mpsc::SyncSender<Wake>,
    monitor: WatchMonitor,
}

#[derive(Default)]
enum PendingObservation {
    #[default]
    Clean,
    Paths(BTreeSet<String>),
    Full,
}

impl PendingObservation {
    fn mark_full(&mut self) -> bool {
        let was_clean = matches!(self, PendingObservation::Clean);
        *self = PendingObservation::Full;
        was_clean
    }

    fn mark_paths(&mut self, paths: Vec<String>) -> bool {
        if paths.is_empty() {
            return false;
        }
        let was_clean = matches!(self, PendingObservation::Clean);
        match self {
            PendingObservation::Full => false,
            PendingObservation::Clean => {
                let mut set = BTreeSet::new();
                for path in paths {
                    if path.is_empty() {
                        continue;
                    }
                    set.insert(path);
                    if set.len() > MAX_SCOPED_WATCH_HINTS {
                        *self = PendingObservation::Full;
                        return was_clean;
                    }
                }
                if set.is_empty() {
                    false
                } else {
                    *self = PendingObservation::Paths(set);
                    was_clean
                }
            }
            PendingObservation::Paths(set) => {
                for path in paths {
                    if path.is_empty() {
                        continue;
                    }
                    set.insert(path);
                    if set.len() > MAX_SCOPED_WATCH_HINTS {
                        *self = PendingObservation::Full;
                        return false;
                    }
                }
                false
            }
        }
    }

    fn take(&mut self) -> Self {
        std::mem::take(self)
    }
}

/// Serves one watcher: walks once for the reports since its last walk and
/// once for each drain, until `stopped` or until a walk on the worker's own
/// token fails.
///
/// `stopped` is read after the pending state and before each wait, never before
/// the pending state. A watcher that gives up its watch records that first and
/// then raises pending, and its report sends a wake only on the clean-to-pending
/// transition. So a lost watch is either read here or wakes the wait. Read
/// before pending, a watch given up between the two reads would leave the
/// worker waiting with nothing left to wake it.
fn serve(
    requests: &std::sync::mpsc::Receiver<Wake>,
    pending: &Mutex<PendingObservation>,
    cancel: &CancellationToken,
    stopped: impl Fn() -> bool,
    walk: impl Fn(PendingObservation, &CancellationToken) -> Result<bool, FilesError>,
) {
    loop {
        // Before each wait, so a report that found the queue full, or a
        // failed drain, is still walked.
        let work = lock(pending).take();
        if !matches!(work, PendingObservation::Clean) && !matches!(walk(work, cancel), Ok(true)) {
            return;
        }
        if stopped() {
            return;
        }
        match requests.recv() {
            Ok(Wake::Drain(token, reply)) => {
                let _ = lock(pending).take();
                let result = walk(PendingObservation::Full, &token).and_then(|complete| {
                    if complete {
                        Ok(())
                    } else {
                        Err(FilesError::ActorUnavailable)
                    }
                });
                if result.is_err() {
                    // Restore Full (never stale paths), synchronized under the
                    // same mutex so the next read still follows any lost watch.
                    let _ = lock(pending).mark_full();
                }
                let _ = reply.send(result);
            }
            Ok(Wake::Changed) => {}
            Err(std::sync::mpsc::RecvError) => return,
        }
    }
}

/// Owns the observation worker and its native watcher through a joinable thread.
/// That thread has its own runtime, so Drop can join even during runtime teardown.
pub(crate) struct FileObservation {
    pub(crate) feed: ObservationFeed,
    events: EngineEvents,
    workspace_id: String,
    pub(crate) files: tokio::sync::watch::Sender<Option<ObservationHandle>>,
    startup_finished: tokio::sync::watch::Sender<bool>,
    capture: Arc<Mutex<Option<(u64, FilesHandle)>>>,
    next_capture: AtomicU64,
    cancel: CancellationToken,
    runtime: tokio::runtime::Handle,
    shutdown_started: AtomicBool,
    worker: Mutex<Option<std::thread::JoinHandle<()>>>,
    wake: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

pub(crate) struct CaptureWatch {
    binding: Arc<FileObservation>,
    id: u64,
    monitor: WatchMonitor,
}
impl CaptureWatch {
    pub(crate) fn is_unavailable(&self) -> bool {
        self.monitor.is_unavailable()
    }
    pub(crate) fn disruption_count(&self) -> u64 {
        self.monitor.disruption_count()
    }
}
impl Drop for CaptureWatch {
    fn drop(&mut self) {
        let mut slot = lock(&self.binding.capture);
        if slot.as_ref().is_some_and(|(id, _)| *id == self.id) {
            *slot = None;
        }
    }
}

impl FileObservation {
    pub(crate) fn new(events: EngineEvents, workspace_id: String) -> Arc<Self> {
        let binding = Arc::new(Self {
            feed: ObservationFeed::new(),
            events: events.clone(),
            workspace_id: workspace_id.clone(),
            files: tokio::sync::watch::channel(None).0,
            startup_finished: tokio::sync::watch::channel(false).0,
            capture: Arc::new(Mutex::new(None)),
            next_capture: AtomicU64::new(0),
            cancel: CancellationToken::new(),
            runtime: tokio::runtime::Handle::current(),
            shutdown_started: AtomicBool::new(false),
            worker: Mutex::new(None),
            wake: Mutex::new(None),
        });
        let mut wake = binding.feed.subscribe();
        let mut attached = binding.files.subscribe();
        let cancel = binding.cancel.clone();
        *lock(&binding.wake) = Some(tokio::spawn(async move {
            loop {
                tokio::select! {
                    () = cancel.cancelled() => break,
                    changed = wake.changed() => { if changed.is_err() { break; } }
                    changed = attached.changed() => { if changed.is_err() { break; } }
                }
                let cursor = wake.borrow_and_update().clone();
                if attached.borrow_and_update().is_some() {
                    events.emit_files_changed(&workspace_id, cursor);
                }
            }
            events.remove_files_wake(&workspace_id, &wake.borrow().generation);
        }));
        binding
    }

    pub(crate) fn start(self: &Arc<Self>, root: PathBuf) -> Result<(), FilesError> {
        let files = self.files.clone();
        let startup_finished = self.startup_finished.clone();
        let cancel = self.cancel.clone();
        let feed = self.feed.clone();
        let capture = Arc::clone(&self.capture);
        let worker = std::thread::Builder::new()
            .name("dohc-file-observation".to_owned())
            .spawn(move || {
                let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                else {
                    startup_finished.send_replace(true);
                    return;
                };
                let walker = ObservationWalker::new(ScanBounds::default(), feed);
                let mut failures: u32 = 0;
                while !cancel.is_cancelled() {
                    let pending = Arc::new(Mutex::new(PendingObservation::Full));
                    let watch_pending = Arc::clone(&pending);
                    let (tx, rx) = std::sync::mpsc::sync_channel::<Wake>(256);
                    let changed = tx.clone();
                    let capture = Arc::clone(&capture);
                    let started = runtime.block_on(NativeWatcher::start_metadata(
                        root.clone(),
                        Arc::new(move |burst| {
                            // One wake on each clean-to-pending transition, so
                            // reports never fill the queue that drains share.
                            // A full queue wakes the worker by itself, and the
                            // worker reads pending state before each wait.
                            match burst {
                                WatchBurst::Full => {
                                    if lock(&watch_pending).mark_full() {
                                        let _ = changed.try_send(Wake::Changed);
                                    }
                                    if let Some((_, files)) = lock(&capture).as_ref() {
                                        files.notify_overflow();
                                    }
                                }
                                WatchBurst::Paths(paths) => {
                                    if lock(&watch_pending).mark_paths(paths.clone()) {
                                        let _ = changed.try_send(Wake::Changed);
                                    }
                                    if let Some((_, files)) = lock(&capture).as_ref() {
                                        files.notify_paths(paths);
                                    }
                                }
                            }
                        }),
                    ));
                    if started.is_err() {
                        startup_finished.send_replace(true);
                    }
                    if let Ok(mut watcher) = started {
                        files.send_replace(Some(ObservationHandle {
                            requests: tx,
                            monitor: watcher.monitor(),
                        }));
                        startup_finished.send_replace(true);
                        let _ = lock(&pending).take();
                        if matches!(walker.observe(&root, &cancel), Ok(true)) {
                            failures = 0;
                            serve(
                                &rx,
                                &pending,
                                &cancel,
                                || cancel.is_cancelled() || watcher.is_unavailable(),
                                |work, token| match work {
                                    PendingObservation::Clean => Ok(true),
                                    PendingObservation::Full => walker.observe(&root, token),
                                    PendingObservation::Paths(paths) => {
                                        let paths: Vec<String> = paths.into_iter().collect();
                                        walker.observe_paths(&root, &paths, token)
                                    }
                                },
                            );
                        }
                        files.send_replace(None);
                        let _ = watcher.stop();
                    }
                    // A drain still queued fails now, not after the wait below.
                    drop(rx);
                    failures = failures.saturating_add(1);
                    runtime.block_on(async { tokio::select! {
                    () = cancel.cancelled() => {},
                    () = tokio::time::sleep(crate::capture_driver::restart_delay(failures)) => {},
                }});
                }
                files.send_replace(None);
                startup_finished.send_replace(true);
            })
            .map_err(|_| {
                self.startup_finished.send_replace(true);
                FilesError::ActorUnavailable
            })?;
        *lock(&self.worker) = Some(worker);
        Ok(())
    }

    pub(crate) async fn attach_capture(
        self: &Arc<Self>,
        handle: FilesHandle,
        cancel: &CancellationToken,
    ) -> Result<CaptureWatch, FilesError> {
        if cancel.is_cancelled() || self.cancel.is_cancelled() {
            return Err(FilesError::ActorUnavailable);
        }
        let id = self.next_capture.fetch_add(1, Ordering::Relaxed);
        handle.notify_overflow();
        *lock(&self.capture) = Some((id, handle));
        let mut startup_finished = self.startup_finished.subscribe();
        // The first attempt publishes its outcome before the walk or backoff.
        // Later capture restarts use the current watcher without waiting for retries.
        tokio::select! {
            () = cancel.cancelled() => return Err(FilesError::ActorUnavailable),
            () = self.cancel.cancelled() => return Err(FilesError::ActorUnavailable),
            result = tokio::time::timeout(WATCH_STARTUP_DEADLINE, startup_finished.wait_for(|done| *done)) => {
                match result {
                    Ok(Ok(_)) => {},
                    Ok(Err(_)) => return Err(FilesError::ActorUnavailable),
                    Err(_) => return Err(FilesError::WatcherUnavailable {
                        reason: "file-observation startup timed out",
                    }),
                }
            }
        }
        let monitor = self
            .files
            .borrow()
            .as_ref()
            .filter(|handle| !handle.monitor.is_unavailable())
            .map(|handle| handle.monitor.clone())
            .ok_or(FilesError::WatcherUnavailable {
                reason: "file-observation-unavailable",
            })?;
        Ok(CaptureWatch {
            binding: Arc::clone(self),
            id,
            monitor,
        })
    }

    pub(crate) async fn drain(&self, token: CancellationToken) -> Result<(), FilesError> {
        let handle = self
            .files
            .borrow()
            .clone()
            .ok_or(FilesError::ActorUnavailable)?;
        if self.cancel.is_cancelled() || handle.monitor.is_unavailable() {
            return Err(FilesError::ActorUnavailable);
        }
        let (reply, response) = tokio::sync::oneshot::channel();
        handle
            .requests
            .try_send(Wake::Drain(token.clone(), reply))
            .map_err(|error| match error {
                std::sync::mpsc::TrySendError::Full(_) => FilesError::Overloaded,
                std::sync::mpsc::TrySendError::Disconnected(_) => FilesError::ActorUnavailable,
            })?;
        tokio::select! {
            () = token.cancelled() => Err(FilesError::ActorUnavailable),
            () = self.cancel.cancelled() => Err(FilesError::ActorUnavailable),
            result = response => result.map_err(|_| FilesError::ActorUnavailable)?,
        }
    }

    pub(crate) fn changes_since(&self, cursor: Option<&ObservationCursor>) -> ObservationChanges {
        let mut changes = self.feed.changes_since(cursor);
        changes.ready &= self
            .files
            .borrow()
            .as_ref()
            .is_some_and(|handle| !handle.monitor.is_unavailable())
            && !self.cancel.is_cancelled();
        changes
    }
    pub(crate) fn request_shutdown(&self) {
        self.cancel.cancel();
        if let Some(handle) = self.files.borrow().as_ref() {
            // Wake a waiting worker. A full queue wakes it by itself.
            let _ = handle.requests.try_send(Wake::Changed);
        }
    }
    pub(crate) fn close_synchronously(&self) {
        self.request_shutdown();
        if let Some(worker) = lock(&self.worker).take() {
            let _ = worker.join();
        }
        if let Some(wake) = lock(&self.wake).take() {
            wake.abort();
        }
        self.events.remove_files_wake(
            &self.workspace_id,
            &self.feed.changes_since(None).cursor.generation,
        );
    }
    pub(crate) fn begin_shutdown(self: &Arc<Self>) -> Option<tokio::task::JoinHandle<()>> {
        self.request_shutdown();
        if self.shutdown_started.swap(true, Ordering::AcqRel) || lock(&self.worker).is_none() {
            return None;
        }
        let binding = Arc::clone(self);
        Some(
            self.runtime
                .spawn_blocking(move || binding.close_synchronously()),
        )
    }
}
impl Drop for FileObservation {
    fn drop(&mut self) {
        self.close_synchronously();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    /// The watcher gives up its watch between two of the worker's steps, while
    /// the flag is still raised, so its report sends no wake. A worker that
    /// looked for a lost watch before it read the flag would wait for ever.
    #[test]
    fn a_watch_given_up_while_the_flag_is_raised_still_ends_the_wait() {
        let (tx, rx) = std::sync::mpsc::sync_channel(4);
        let pending = Mutex::new(PendingObservation::Full);
        let (ended, end) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let gave_up = AtomicBool::new(false);
            serve(
                &rx,
                &pending,
                &CancellationToken::new(),
                || {
                    let lost = gave_up.swap(true, Ordering::AcqRel);
                    // Right after the worker first looks, the watcher gives up
                    // and reports as its callback does.
                    if !lost && lock(&pending).mark_full() {
                        let _ = tx.try_send(Wake::Changed);
                    }
                    lost
                },
                |_, _| Ok(true),
            );
            let _ = ended.send(());
        });
        // Bounds the failure. A worker that leaves its wait does so at once.
        end.recv_timeout(std::time::Duration::from_secs(10))
            .expect("the worker left its wait");
    }

    #[tokio::test]
    async fn capture_attachment_cancels_during_the_first_watcher_start() {
        let root = dohc_engine_testkit::ScratchDir::new().unwrap();
        let binding = FileObservation::new(EngineEvents::default(), "cancelled".to_owned());
        let actor = dohc_engine_files::FilesActor::spawn_async(
            root.path().to_owned(),
            ScanBounds::default(),
        )
        .await
        .unwrap();
        for observation_cancel in [false, true] {
            *lock(&binding.capture) = None;
            let attaching = Arc::clone(&binding);
            let handle = actor.handle();
            let cancel = CancellationToken::new();
            let waiting = cancel.clone();
            let attach =
                tokio::spawn(async move { attaching.attach_capture(handle, &waiting).await });
            while lock(&binding.capture).is_none() {
                tokio::task::yield_now().await;
            }
            assert!(!attach.is_finished());
            if observation_cancel {
                binding.request_shutdown();
            } else {
                cancel.cancel();
            }
            assert!(matches!(
                attach.await.unwrap(),
                Err(FilesError::ActorUnavailable)
            ));
        }
        tokio::task::spawn_blocking(move || drop(actor))
            .await
            .unwrap();
    }
}
