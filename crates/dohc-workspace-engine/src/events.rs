use crate::EngineService;
use crate::lock;
use crate::rpc::automations::automation_claimed_event_json;
use dohc_engine_domain::AutomationClaim;
use serde_json::Value;
use serde_json::json;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::Ordering;

/// Emitted once per settled capture batch / reconcile pass that settled any
/// path — a repaint ping, not a moment ledger. Most emissions follow new
/// moment rows (ingests, retires, policy/non-ownable/secret untracks), but
/// content-equality dedupes and no-op retires fire it too: the renderer
/// re-lists cheaply, and under-notifying is the staleness bug this event
/// exists to prevent. In daemon mode no TS write path runs, so nothing else
/// announces these writes.
pub const CAPTURE_MOMENT_RECORDED_EVENT: &str = "capture.momentRecorded";

/// Received Collection snapshot projection committed; no moment was recorded.
pub const COLLECTIONS_PROJECTED_EVENT: &str = "collections.projected";

/// Local Markdown holds changed; callers re-read the durable refusals.
pub const SYNC_REFUSALS_CHANGED_EVENT: &str = "sync.refusalsChanged";

/// Wake-up after initial capture leaves Starting or Importing. The payload
/// identifies the workspace; callers retry their fenced read. A receiver from
/// `subscribe_with_wakes` gets it as a retained wake, once per workspace, even
/// when the notice queue is full. A plain `subscribe` receiver gets it as an
/// ordinary notice, which a full queue sheds.
pub const CAPTURE_INITIAL_SETTLED_EVENT: &str = "capture.initialSettled";

/// Wake-up when a fresh import commits files or a retry scan keeps hashing.
/// Waiting callers can retry, though their file may still be pending. Delivered like
/// `capture.initialSettled`, which still follows the whole import.
pub const CAPTURE_IMPORT_PROGRESS_EVENT: &str = "capture.importProgress";

/// Sent once per workspace per engine process when a placement there had to
/// fall back to a check-then-rename, because the drive has no atomic rename
/// that refuses to replace. The payload names the workspace. Delivery can be
/// dropped; `watcher.status` reports the same fact as `noAtomicPlacement`.
pub const CAPTURE_NO_ATOMIC_PLACEMENT_EVENT: &str = "capture.noAtomicPlacement";

/// A path gained an outside write while a live session held it. Delivery is
/// at most once; `watcher.status` supplies the deferred paths if a wake is lost.
pub const CAPTURE_WRITE_DEFERRED_EVENT: &str = "capture.writeDeferred";

/// A file looks moved outside dohc while a live session holds it at the old
/// path the payload names. Capture can record a rename only if the session
/// lets the file go within the moment it waits. Delivery is at most once: a
/// lost event leaves the two paths recorded apart.
pub const CAPTURE_OPEN_FILE_MOVED_EVENT: &str = "capture.openFileMoved";

/// Emitted post-commit, once per automation claim a local record apply
/// inserted (ADR 0008: only the origin device claims). A wake-up, not the
/// claim transport: delivery is at most once, and the durable claim row is
/// what `automations.claimNext` and `automations.failures` serve — a missed
/// event costs a poll, never a claim. The payload is the claim without its
/// field facts. A pending claim wakes the desktop's drain loop; a claim
/// inserted already failed (`chain-stopped`, the depth cap's stop report)
/// tells the owner surface to re-read `automations.failures`.
pub const AUTOMATION_CLAIMED_EVENT: &str = "automation.claimed";

/// An engine-initiated notification for the transport host to deliver as a
/// wire `Event` envelope. The service assigns only the NAME and PAYLOAD;
/// the per-session `seq`/`sessionGeneration` belong to the transport.
#[derive(Debug, Clone, PartialEq)]
pub struct EngineEventNotice {
    pub name: String,
    pub payload: Value,
}

/// How many undelivered notices the service-to-transport queue holds before
/// new ones are DROPPED. Subscribers recover through reads or retry timers;
/// a stalled transport must not grow the daemon without bound.
pub(super) const ENGINE_EVENT_QUEUE_CAPACITY: usize = 256;

/// Cloneable emitter handle shared between the service and its background
/// tasks (the capture driver). At most one subscriber (the stdio host); with
/// no subscriber, notices are dropped — an embedded in-process host that
/// never subscribes owes no drain.
#[derive(Clone, Default)]
pub struct EngineEvents {
    pub(super) subscriber: Arc<Mutex<Option<tokio::sync::mpsc::Sender<EngineEventNotice>>>>,
    wakes: Arc<RetainedWakes>,
}

#[derive(Default)]
struct RetainedWakes {
    files: Mutex<
        std::collections::BTreeMap<
            (String, String),
            dohc_engine_files::observation::ObservationCursor,
        >,
    >,
    /// (event name, workspace id): one pending workspace wake of each kind.
    workspaces: Mutex<std::collections::BTreeSet<(&'static str, String)>>,
    /// The current subscriber came from `subscribe_with_wakes`.
    subscribed: AtomicBool,
    wake: tokio::sync::Notify,
}

pub struct EngineEventReceiver {
    ordinary: tokio::sync::mpsc::Receiver<EngineEventNotice>,
    wakes: Option<Arc<RetainedWakes>>,
}

impl From<tokio::sync::mpsc::Receiver<EngineEventNotice>> for EngineEventReceiver {
    fn from(ordinary: tokio::sync::mpsc::Receiver<EngineEventNotice>) -> Self {
        Self {
            ordinary,
            wakes: None,
        }
    }
}

impl EngineEventReceiver {
    pub async fn recv(&mut self) -> Option<EngineEventNotice> {
        let Some(wakes) = &self.wakes else {
            return self.ordinary.recv().await;
        };
        loop {
            if let Some(((workspace_id, _generation), cursor)) = lock(&wakes.files).pop_first() {
                return Some(EngineEventNotice {
                    name: "workspace.filesChanged".to_owned(),
                    payload: json!({ "workspaceId": workspace_id, "cursor": cursor }),
                });
            }
            if let Some((name, workspace_id)) = lock(&wakes.workspaces).pop_first() {
                return Some(EngineEventNotice {
                    name: name.to_owned(),
                    payload: json!({ "workspaceId": workspace_id }),
                });
            }
            if let Ok(notice) = self.ordinary.try_recv() {
                return Some(notice);
            }
            tokio::select! {
                biased;
                () = wakes.wake.notified() => {},
                notice = self.ordinary.recv() => return notice,
            }
        }
    }
}

impl EngineEvents {
    /// `subscribe`, plus the retained wakes: `workspace.filesChanged`,
    /// `capture.initialSettled`, `capture.importProgress` and
    /// `sync.refusalsChanged`, delivered before ordinary notices.
    pub fn subscribe_with_wakes(&self) -> EngineEventReceiver {
        let ordinary = self.subscribe();
        self.wakes.subscribed.store(true, Ordering::Release);
        EngineEventReceiver {
            ordinary,
            wakes: Some(Arc::clone(&self.wakes)),
        }
    }

    pub(crate) fn emit_files_changed(
        &self,
        workspace: &str,
        cursor: dohc_engine_files::observation::ObservationCursor,
    ) {
        lock(&self.wakes.files).insert((workspace.to_owned(), cursor.generation.clone()), cursor);
        self.wakes.wake.notify_one();
    }

    pub(crate) fn remove_files_wake(&self, workspace: &str, generation: &str) {
        lock(&self.wakes.files).remove(&(workspace.to_owned(), generation.to_owned()));
    }

    /// Announce that `workspace` left its initial capture phase.
    pub(crate) fn emit_initial_settled(&self, workspace: &str) {
        self.emit_workspace_wake(CAPTURE_INITIAL_SETTLED_EVENT, workspace);
    }

    /// Announce progress during `workspace`'s fresh import.
    pub(crate) fn emit_import_progress(&self, workspace: &str) {
        self.emit_workspace_wake(CAPTURE_IMPORT_PROGRESS_EVENT, workspace);
    }

    pub(crate) fn emit_refusals_changed(&self, workspace: &str) {
        self.emit_workspace_wake(SYNC_REFUSALS_CHANGED_EVENT, workspace);
    }

    /// A receiver from `subscribe_with_wakes` keeps one wake of each kind per
    /// workspace until it takes it; any other subscriber gets an ordinary
    /// notice. A wake stays after its workspace closes: removing it by
    /// workspace could take a reopened workspace's newer wake, and a stale
    /// wake only makes the client retry a read.
    fn emit_workspace_wake(&self, name: &'static str, workspace: &str) {
        if !self.wakes.subscribed.load(Ordering::Acquire) {
            self.emit(name, json!({ "workspaceId": workspace }));
            return;
        }
        lock(&self.wakes.workspaces).insert((name, workspace.to_owned()));
        self.wakes.wake.notify_one();
    }

    /// Route subsequent notices to the returned receiver, replacing any
    /// previous subscriber. The channel is BOUNDED: a transport that stops
    /// draining (blocked Electron main thread) sheds notices instead of
    /// accumulating them, and the ones already queued make the eventual
    /// drain repaint anyway.
    pub fn subscribe(&self) -> tokio::sync::mpsc::Receiver<EngineEventNotice> {
        let (tx, rx) = tokio::sync::mpsc::channel(ENGINE_EVENT_QUEUE_CAPACITY);
        *lock(&self.subscriber) = Some(tx);
        self.wakes.subscribed.store(false, Ordering::Release);
        rx
    }

    pub(crate) fn emit_ydoc_resync(&self, session_id: &str) {
        self.emit(
            "ydoc.remoteUpdate",
            json!({ "sessionId": session_id, "resyncRequired": true }),
        );
    }

    pub(crate) fn emit(&self, name: &str, payload: Value) {
        let mut subscriber = lock(&self.subscriber);
        let Some(tx) = subscriber.as_ref() else {
            return;
        };
        match tx.try_send(EngineEventNotice {
            name: name.to_owned(),
            payload,
        }) {
            // A full queue sheds the notice (see `subscribe`); the emitter
            // must never block a capture apply on a stalled transport.
            Ok(()) | Err(tokio::sync::mpsc::error::TrySendError::Full(_)) => {}
            Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => {
                // The receiver is gone; drop it so later emits stop cloning
                // payloads into a dead channel.
                *subscriber = None;
            }
        }
    }
}

/// Emit `automation.claimed` post-commit for each claim a local apply
/// inserted or a retry requeued, in order. The payload is the claim row plus its
/// workspace — enough for the desktop to route the wake-up without a read.
pub(super) fn emit_automation_claimed(
    events: &EngineEvents,
    workspace_id: &str,
    claims: &[AutomationClaim],
) {
    for claim in claims {
        events.emit(
            AUTOMATION_CLAIMED_EVENT,
            automation_claimed_event_json(workspace_id, claim),
        );
    }
}

impl EngineService {
    /// The service's event emitter. The transport host subscribes once and
    /// forwards notices to the connected client as wire `Event` envelopes.
    pub fn events(&self) -> EngineEvents {
        self.events.clone()
    }
}
