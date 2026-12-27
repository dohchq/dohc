//! Bounded Tokio request supervisor.
//!
//! Properties (each covered by a test):
//!
//! - **Bounded concurrency**: at most `max_in_flight` requests execute
//!   concurrently (semaphore).
//! - **Bounded admission / backpressure**: at most
//!   `max_in_flight + queue_capacity` requests are admitted at once; beyond
//!   that, submission fails immediately with a typed `OVERLOADED` error
//!   (`afterBackoff`) instead of buffering unboundedly.
//! - **Deadlines**: every request gets `default_deadline` unless it asks for
//!   less; requests never exceed `max_deadline`. A request still queued for
//!   an execution slot when it expires answers `DEADLINE_EXCEEDED`: a hung
//!   in-flight handler never pins an expired or cancelled queued request.
//! - **Cooperative cancellation**: `cancel(id)` resolves a queued request to
//!   `CANCELLED`. A started handler may already have landed work, so the
//!   supervisor never drops it: cancellation or expiry signals `ctx.cancel`,
//!   frees its execution slot, and answers with whatever the handler returns.
//!   A handler answers `CANCELLED` only when nothing it started has landed;
//!   after expiry that answer becomes `DEADLINE_EXCEEDED`. The request keeps
//!   its admission until the handler finishes.
//! - **Reads answer at their deadline or cancel**: a request the service
//!   marks [`EngineService::reads_only`] answers `DEADLINE_EXCEEDED` when its
//!   deadline passes, or `CANCELLED` when it is cancelled, without waiting for
//!   its handler. The handler still runs to its end and keeps the request's
//!   admission until then.
//!
//! Execution slots are granted in approximate submission order (tokio's
//! semaphore queues waiters fairly); strict FIFO is not a protocol
//! guarantee — concurrent requests are unordered, only events are ordered.
//!
//! Each supervisor dispatches requests for a single session.

use crate::cancel::CancelSignal;
use crate::error::{ErrorCode, WireError};
use crate::transport::{
    ConnectionHandle, EngineService, ProgressSink, RequestContext, ServiceResponse,
};
#[cfg(test)]
use crate::wire::Response;
use crate::wire::{Request, RequestId};
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{Semaphore, oneshot};
use tokio::time::Instant;

/// Tuning knobs for a supervisor instance.
#[derive(Debug, Clone)]
pub struct SupervisorConfig {
    pub max_in_flight: usize,
    pub queue_capacity: usize,
    pub default_deadline: Duration,
    pub max_deadline: Duration,
}

impl Default for SupervisorConfig {
    fn default() -> Self {
        SupervisorConfig {
            max_in_flight: 8,
            queue_capacity: 64,
            default_deadline: Duration::from_secs(30),
            max_deadline: Duration::from_secs(300),
        }
    }
}

/// Terminal outcome of a submitted request.
pub type RequestOutcome = Result<ServiceResponse, WireError>;

type CancelRegistry = Arc<Mutex<HashMap<RequestId, CancelSignal>>>;

/// Bounded request dispatcher over an [`EngineService`].
pub struct Supervisor<S: EngineService + 'static> {
    service: Arc<S>,
    semaphore: Arc<Semaphore>,
    cancels: CancelRegistry,
    /// Admitted (queued + in-flight) request count; the admission bound.
    admitted: Arc<AtomicUsize>,
    capacity: usize,
    config: SupervisorConfig,
    runtime: tokio::runtime::Handle,
}

impl<S: EngineService + 'static> Supervisor<S> {
    /// Build a supervisor bound to the current tokio runtime.
    ///
    /// # Panics
    ///
    /// Panics when called outside a tokio runtime context (the supervisor
    /// dispatches onto the runtime it was created in).
    pub fn new(config: SupervisorConfig, service: Arc<S>) -> Self {
        Supervisor {
            service,
            semaphore: Arc::new(Semaphore::new(config.max_in_flight)),
            cancels: Arc::new(Mutex::new(HashMap::new())),
            admitted: Arc::new(AtomicUsize::new(0)),
            capacity: config.max_in_flight + config.queue_capacity,
            config,
            runtime: tokio::runtime::Handle::current(),
        }
    }

    /// Submit a request. Returns a receiver for its terminal outcome, or a
    /// typed error immediately when the request is rejected at the door
    /// (duplicate id, or admission bound reached → `OVERLOADED`
    /// backpressure).
    pub fn try_submit(
        &self,
        request: Request,
    ) -> Result<oneshot::Receiver<RequestOutcome>, WireError> {
        self.try_submit_input(
            request,
            Arc::from([]),
            crate::limits::WireLimits::default().max_frame_bytes,
            None,
            None,
            ProgressSink::default(),
            |_| {},
        )
    }

    /// Move a service attachment through the bounded request queue.
    /// The completion hook runs before the cancellation registration ends
    /// so the transport can hand cancellation to a response stream.
    /// `progress` reaches the handler as `ctx.progress`.
    #[allow(clippy::too_many_arguments)]
    pub fn try_submit_input<F>(
        &self,
        request: Request,
        capabilities: Arc<[String]>,
        max_frame_bytes: u32,
        connection: Option<ConnectionHandle>,
        input: Option<S::Input>,
        progress: ProgressSink,
        before_cancel_release: F,
    ) -> Result<oneshot::Receiver<RequestOutcome>, WireError>
    where
        F: FnOnce(&RequestOutcome) + Send + 'static,
    {
        let cancel = CancelSignal::new();
        {
            let mut cancels = lock(&self.cancels);
            if cancels.contains_key(&request.id) {
                return Err(WireError::new(
                    ErrorCode::InvalidParams,
                    "duplicate in-flight request id",
                ));
            }
            cancels.insert(request.id, cancel.clone());
        }

        let registration = Registration {
            cancels: self.cancels.clone(),
            id: request.id,
        };
        let capacity = self.capacity;
        if self
            .admitted
            .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |admitted| {
                (admitted < capacity).then_some(admitted + 1)
            })
            .is_err()
        {
            return Err(WireError::new(
                ErrorCode::Overloaded,
                "request queue is full",
            ));
        }

        let admission = Admission(self.admitted.clone());
        let requested = request
            .deadline_ms
            .map(|ms| Duration::from_millis(u64::from(ms)))
            .unwrap_or(self.config.default_deadline)
            .min(self.config.max_deadline);
        let deadline = Instant::now() + requested;
        let (respond, receiver) = oneshot::channel();
        let semaphore = self.semaphore.clone();
        let service = self.service.clone();
        let mut pending = Pending {
            admission,
            answer: Some(Answer {
                registration,
                before_cancel_release,
                respond,
            }),
        };
        let reads_only = self.service.reads_only(&request);
        self.runtime.spawn(async move {
            // Only reads may answer before their handler ends.
            let mut no_early_answer = None;
            let early = if reads_only {
                &mut pending.answer
            } else {
                &mut no_early_answer
            };
            let outcome = acquire_and_run(
                semaphore,
                service.as_ref(),
                &request,
                &cancel,
                deadline,
                capabilities,
                max_frame_bytes,
                connection,
                input,
                progress,
                early,
            )
            .await;
            pending.finish(outcome);
        });
        Ok(receiver)
    }

    /// Request cooperative cancellation of a queued or in-flight request.
    /// Returns false when the id is unknown (already terminal).
    pub fn cancel(&self, id: RequestId) -> bool {
        match lock(&self.cancels).get(&id) {
            Some(signal) => {
                signal.cancel();
                true
            }
            None => false,
        }
    }
}

// Field order matters on unwind. Release admission and the request id
// before dropping the sender, which can wake a caller retrying immediately.
struct Pending<F> {
    admission: Admission,
    answer: Option<Answer<F>>,
}

impl<F: FnOnce(&RequestOutcome)> Pending<F> {
    fn finish(self, outcome: RequestOutcome) {
        drop(self.admission);
        if let Some(answer) = self.answer {
            answer.send(outcome);
        }
    }
}

struct Answer<F> {
    registration: Registration,
    before_cancel_release: F,
    respond: oneshot::Sender<RequestOutcome>,
}

// Reads can answer early. Their request id is free as soon as they answer,
// but admission stays with the handler until it finishes, even on unwind.
struct Registration {
    cancels: CancelRegistry,
    id: RequestId,
}

impl Drop for Registration {
    fn drop(&mut self) {
        lock(&self.cancels).remove(&self.id);
    }
}

struct Admission(Arc<AtomicUsize>);

impl Drop for Admission {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl<F: FnOnce(&RequestOutcome)> Answer<F> {
    fn send(self, outcome: RequestOutcome) {
        (self.before_cancel_release)(&outcome);
        drop(self.registration);
        let _ = self.respond.send(outcome);
    }
}

/// Wait for an execution slot, then run. A queued request resolves its own
/// cancellation or deadline instead of waiting behind in-flight handlers.
#[allow(clippy::too_many_arguments)]
async fn acquire_and_run<S: EngineService, F: FnOnce(&RequestOutcome)>(
    semaphore: Arc<Semaphore>,
    service: &S,
    request: &Request,
    cancel: &CancelSignal,
    deadline: Instant,
    capabilities: Arc<[String]>,
    max_frame_bytes: u32,
    connection: Option<ConnectionHandle>,
    input: Option<S::Input>,
    progress: ProgressSink,
    early: &mut Option<Answer<F>>,
) -> RequestOutcome {
    let permit = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            return Err(WireError::new(ErrorCode::Cancelled, "cancelled while queued"));
        }
        () = tokio::time::sleep_until(deadline) => {
            return Err(WireError::new(
                ErrorCode::DeadlineExceeded,
                "request deadline elapsed while queued",
            ));
        }
        permit = semaphore.acquire_owned() => match permit {
            Ok(permit) => permit,
            Err(_) => return Err(WireError::new(ErrorCode::Internal, "supervisor is shut down")),
        },
    };
    if cancel.is_cancelled() {
        return Err(WireError::new(
            ErrorCode::Cancelled,
            "cancelled while queued",
        ));
    }
    let ctx = RequestContext {
        cancel: cancel.clone(),
        deadline: Some(deadline.into_std()),
        capabilities,
        max_frame_bytes,
        connection,
        progress,
    };
    let handler = service.call_with_input(ctx, request.clone(), input);
    tokio::pin!(handler);
    let expired = tokio::select! {
        biased;
        outcome = &mut handler => return outcome,
        () = cancel.cancelled() => false,
        () = tokio::time::sleep_until(deadline) => true,
    };
    cancel.cancel();
    drop(permit);
    if let Some(answer) = early.take() {
        answer.send(Err(if expired {
            WireError::new(ErrorCode::DeadlineExceeded, "request deadline elapsed")
        } else {
            WireError::new(ErrorCode::Cancelled, "request cancelled")
        }));
    }
    match handler.await {
        Err(error) if expired && error.code == ErrorCode::Cancelled => Err(WireError::new(
            ErrorCode::DeadlineExceeded,
            "request deadline elapsed",
        )),
        outcome => outcome,
    }
}

fn lock(registry: &CancelRegistry) -> std::sync::MutexGuard<'_, HashMap<RequestId, CancelSignal>> {
    registry
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    use serde_json::{Value, json};
    use tokio::sync::Notify;

    fn request(id: RequestId) -> Request {
        Request {
            id,
            method: "test.echo".to_string(),
            workspace: None,
            deadline_ms: None,
            idempotency_key: None,
            params: Value::Null,
            progress: false,
        }
    }

    fn config(max_in_flight: usize, queue_capacity: usize) -> SupervisorConfig {
        SupervisorConfig {
            max_in_flight,
            queue_capacity,
            default_deadline: Duration::from_secs(5),
            max_deadline: Duration::from_secs(10),
        }
    }

    #[tokio::test]
    async fn a_panicking_handler_releases_its_request_id_and_admission() {
        struct PanicOnce;
        impl EngineService for PanicOnce {
            type Input = ();
            async fn call(&self, _: RequestContext, request: Request) -> RequestOutcome {
                if request.method == "test.panic" {
                    panic!("injected handler failure");
                }
                Ok(ServiceResponse::response(Response {
                    id: request.id,
                    result: Value::Null,
                }))
            }
        }

        // Capture the exact state a different worker could see when the
        // reply channel closes, before this task gets scheduled again.
        struct OnClose {
            cancels: CancelRegistry,
            admitted: Arc<AtomicUsize>,
            observed: Mutex<Option<(bool, usize)>>,
            ready: Notify,
        }
        impl std::task::Wake for OnClose {
            fn wake(self: Arc<Self>) {
                let registered = lock(&self.cancels).contains_key(&7);
                let count = self.admitted.load(Ordering::SeqCst);
                *self.observed.lock().unwrap() = Some((registered, count));
                self.ready.notify_one();
            }
        }

        let supervisor = Supervisor::new(config(1, 0), Arc::new(PanicOnce));
        let mut first = request(7);
        first.method = "test.panic".into();
        let on_close = Arc::new(OnClose {
            cancels: supervisor.cancels.clone(),
            admitted: supervisor.admitted.clone(),
            observed: Mutex::new(None),
            ready: Notify::new(),
        });
        let mut reply = supervisor.try_submit(first).unwrap();
        let waker = std::task::Waker::from(on_close.clone());
        assert!(
            std::pin::Pin::new(&mut reply)
                .poll(&mut std::task::Context::from_waker(&waker))
                .is_pending()
        );
        on_close.ready.notified().await;
        assert_eq!(*on_close.observed.lock().unwrap(), Some((false, 0)));
        assert!(reply.await.is_err());
        assert!(!supervisor.cancel(7));
        assert!(
            supervisor
                .try_submit(request(7))
                .unwrap()
                .await
                .unwrap()
                .is_ok()
        );
    }

    /// Service that parks until released, cooperating with cancellation.
    struct Gate {
        release: Notify,
        started: Notify,
    }

    impl EngineService for Gate {
        type Input = ();
        async fn call(&self, ctx: RequestContext, request: Request) -> RequestOutcome {
            self.started.notify_one();
            tokio::select! {
                () = self.release.notified() => Ok(ServiceResponse::response(Response { id: request.id, result: Value::Null })),
                () = ctx.cancel.cancelled() => Err(WireError::new(ErrorCode::Cancelled, "handler observed cancellation")),
            }
        }
    }

    #[tokio::test]
    async fn admission_beyond_capacity_yields_typed_overload_backpressure() {
        let service = Arc::new(Gate {
            release: Notify::new(),
            started: Notify::new(),
        });
        // max_in_flight 1 + queue_capacity 2 = exactly 3 admitted.
        let supervisor = Supervisor::new(config(1, 2), service.clone());
        let in_flight = supervisor.try_submit(request(0)).expect("accepted");
        service.started.notified().await;
        let mut accepted = vec![in_flight];
        for id in 1..=2 {
            accepted.push(supervisor.try_submit(request(id)).expect("within bounds"));
        }
        let error = supervisor
            .try_submit(request(3))
            .expect_err("submission beyond bounds must be rejected");
        assert_eq!(error.code, ErrorCode::Overloaded);
        assert_eq!(error.retry, crate::error::Retryability::AfterBackoff);

        // Backpressure is not deadlock: released requests all complete, and
        // completion frees admission slots for new submissions.
        // Release sequentially — Notify stores at most one permit.
        for receiver in accepted {
            service.release.notify_one();
            assert!(receiver.await.expect("responded").is_ok());
        }
        let receiver = supervisor.try_submit(request(3)).expect("slot freed");
        service.started.notified().await;
        service.release.notify_one();
        assert!(receiver.await.expect("responded").is_ok());
    }

    /// Request 1 waits for `release` and never looks at cancellation, as a
    /// read queued on a stuck workspace does. Every request is a read.
    struct StuckRead {
        entered: Notify,
        release: Notify,
        finished: std::sync::atomic::AtomicBool,
    }

    impl EngineService for StuckRead {
        type Input = ();
        async fn call(&self, _ctx: RequestContext, request: Request) -> RequestOutcome {
            if request.id == 1 {
                self.entered.notify_one();
                self.release.notified().await;
                self.finished.store(true, Ordering::SeqCst);
            }
            Ok(ServiceResponse::response(Response {
                id: request.id,
                result: json!("read"),
            }))
        }

        fn reads_only(&self, _request: &Request) -> bool {
            true
        }
    }

    #[tokio::test(start_paused = true)]
    async fn a_read_answers_at_its_deadline_or_cancel_while_its_handler_is_stuck() {
        for cancelled in [false, true] {
            let service = Arc::new(StuckRead {
                entered: Notify::new(),
                release: Notify::new(),
                finished: std::sync::atomic::AtomicBool::new(false),
            });
            // One execution slot, two admitted requests.
            let supervisor = Supervisor::new(config(1, 1), service.clone());
            let mut stuck = request(1);
            if !cancelled {
                stuck.deadline_ms = Some(50);
            }
            let receiver = supervisor.try_submit(stuck).expect("accepted");
            service.entered.notified().await;
            if cancelled {
                assert!(supervisor.cancel(1));
            }
            let error = tokio::time::timeout(Duration::from_secs(1), receiver)
                .await
                .expect("a read answers at its deadline or cancel")
                .expect("responded")
                .expect_err("the read did not finish");
            let expected = if cancelled {
                ErrorCode::Cancelled
            } else {
                ErrorCode::DeadlineExceeded
            };
            assert_eq!(error.code, expected);
            assert!(!service.finished.load(Ordering::SeqCst));
            assert!(!supervisor.cancel(1), "an answered id is released");

            // The stuck handler gave up its slot but keeps its admission.
            let next = supervisor.try_submit(request(2)).expect("accepted");
            assert_eq!(
                next.await.expect("responded").expect("ran").response.result,
                json!("read")
            );
            let queued = supervisor.try_submit(request(3)).expect("accepted");
            assert_eq!(
                supervisor
                    .try_submit(request(4))
                    .expect_err("the stuck handler still counts")
                    .code,
                ErrorCode::Overloaded
            );
            queued.await.expect("responded").expect("ran");

            // Once the handler ends, its admission comes back.
            service.release.notify_one();
            for _ in 0..100 {
                if service.finished.load(Ordering::SeqCst) {
                    break;
                }
                tokio::task::yield_now().await;
            }
            assert!(service.finished.load(Ordering::SeqCst));
            let _fifth = supervisor.try_submit(request(5)).expect("accepted");
            let _sixth = supervisor
                .try_submit(request(6))
                .expect("the finished handler released its admission");
        }
    }
}
