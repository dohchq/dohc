use super::*;
use std::sync::Mutex;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Script {
    StartFails,
    WatchLost,
    Healthy,
    CancelledTick,
    HealthyButDirtyApply,
    /// A healthy tick during which the watcher records one more
    /// disruption (backend error / root-identity blip that re-attached).
    Disrupted,
    PolicyChanged,
    PolicyHeld,
    IdleWhileHeld,
}

struct FakeLayer {
    fingerprint: Option<u64>,
    /// The global disruption count when this watcher was built — a fresh
    /// watcher counts from zero, exactly like the real one.
    base_disruptions: u64,
}

#[derive(Default)]
struct Journal {
    starts: Vec<std::time::Duration>,
    /// `status.degraded` sampled during each tick — what a `watcher.status`
    /// RPC arriving at that moment would see.
    degraded_seen: Vec<bool>,
}

struct FakeEnv {
    script: Vec<Script>,
    step: usize,
    origin: tokio::time::Instant,
    journal: Arc<Mutex<Journal>>,
    policy: u64,
    /// Disruptions emitted so far. Bumped at TICK END, so a `Disrupted`
    /// entry becomes visible at the next pass's check — like a real
    /// watcher whose events land between polls.
    emitted: u64,
    /// The real `apply_run` marks the driver degraded when an apply
    /// fails; the fake mirrors that, or a test asserting on degradation
    /// would only be testing the fake.
    status: Arc<DriverStatus>,
}

impl FakeEnv {
    fn new(script: Vec<Script>, journal: Arc<Mutex<Journal>>, status: Arc<DriverStatus>) -> Self {
        FakeEnv {
            script,
            step: 0,
            origin: tokio::time::Instant::now(),
            journal,
            policy: 1,
            emitted: 0,
            status,
        }
    }
    /// The script entry governing the current pass; the last entry repeats
    /// so a script can describe a steady state.
    fn current(&self) -> Script {
        let index = self.step.min(self.script.len().saturating_sub(1));
        self.script[index]
    }
    fn elapsed(&self) -> std::time::Duration {
        tokio::time::Instant::now().duration_since(self.origin)
    }
}

impl DriverEnv for FakeEnv {
    type Layer = FakeLayer;

    fn policy_fingerprint(&self) -> Option<u64> {
        match self.current() {
            Script::PolicyChanged => Some(self.policy + 1),
            _ => Some(self.policy),
        }
    }
    fn policy_holds_capture(&self) -> bool {
        matches!(self.current(), Script::PolicyHeld | Script::IdleWhileHeld)
    }
    fn layer_fingerprint(&self, layer: &FakeLayer) -> Option<u64> {
        layer.fingerprint
    }
    fn watch_lost(&self, _layer: &FakeLayer) -> bool {
        self.current() == Script::WatchLost
    }
    fn watch_disruptions(&self, layer: &FakeLayer) -> u64 {
        self.emitted - layer.base_disruptions
    }

    async fn start_layer(&mut self, _cancel: &CancellationToken) -> Result<FakeLayer, ()> {
        self.journal
            .lock()
            .expect("journal")
            .starts
            .push(self.elapsed());
        if self.current() == Script::StartFails {
            self.step += 1;
            return Err(());
        }
        // Adopt the current fingerprint before building the seed, as RealEnv does.
        Ok(FakeLayer {
            fingerprint: self.policy_fingerprint(),
            base_disruptions: self.emitted,
        })
    }

    async fn tick(&mut self, _layer: &FakeLayer, _cancel: &CancellationToken) -> TickIo {
        {
            let mut journal = self.journal.lock().expect("journal");
            journal.degraded_seen.push(self.status.degraded());
        }
        let script = self.current();
        self.step += 1;
        match script {
            Script::IdleWhileHeld => TickIo::Converged,
            Script::PolicyHeld | Script::HealthyButDirtyApply => {
                if script == Script::PolicyHeld {
                    self.status.arm_policy_hold();
                }
                self.status.mark_degraded();
                TickIo::Applied { clean: false }
            }
            Script::Disrupted => {
                // The disruption lands during this tick's window; the
                // watcher's counter reflects it at the next check.
                self.emitted += 1;
                TickIo::Applied { clean: true }
            }
            Script::CancelledTick => TickIo::Cancelled,
            _ => TickIo::Applied { clean: true },
        }
    }

    async fn stop_layer(&mut self, _layer: FakeLayer) {
        self.step += 1;
    }
}

type FlushSender = tokio::sync::mpsc::Sender<tokio::sync::oneshot::Sender<FlushOutcome>>;

fn spawn_loop(
    script: Vec<Script>,
) -> (
    tokio::task::JoinHandle<()>,
    CancellationToken,
    Arc<Mutex<Journal>>,
    Arc<DriverStatus>,
    FlushSender,
) {
    let journal = Arc::new(Mutex::new(Journal::default()));
    let status = Arc::new(DriverStatus::default());
    let cancel = CancellationToken::new();
    let (baseline_tx, _baseline_rx) = tokio::sync::watch::channel(false);
    let (flush_tx, flush_rx) = tokio::sync::mpsc::channel(8);
    let mut env = FakeEnv::new(script, Arc::clone(&journal), Arc::clone(&status));
    let loop_status = Arc::clone(&status);
    let loop_cancel = cancel.clone();
    let handle = tokio::spawn(async move {
        drive_loop(&mut env, loop_cancel, loop_status, baseline_tx, flush_rx).await
    });
    (handle, cancel, journal, status, flush_tx)
}

async fn drive_for(
    script: Vec<Script>,
    budget: std::time::Duration,
) -> (Journal, Arc<DriverStatus>) {
    let (handle, cancel, journal, status, _flush_tx) = spawn_loop(script);
    tokio::time::sleep(budget).await;
    cancel.cancel();
    handle.await.expect("driver loop");

    let journal = Arc::try_unwrap(journal)
        .map(|m| m.into_inner().expect("journal"))
        .unwrap_or_else(|_| panic!("journal still shared"));
    (journal, status)
}

async fn flush_after(
    script: Vec<Script>,
    lead: std::time::Duration,
) -> (FlushOutcome, std::time::Duration) {
    let (handle, cancel, _journal, _status, flush_tx) = spawn_loop(script);
    tokio::time::sleep(lead).await;
    let (reply_tx, reply_rx) = tokio::sync::oneshot::channel();
    flush_tx.send(reply_tx).await.expect("flush queued");
    let asked = tokio::time::Instant::now();
    let outcome = reply_rx.await.expect("flush answered");
    let waited = tokio::time::Instant::now().duration_since(asked);
    cancel.cancel();
    handle.await.expect("driver loop");
    (outcome, waited)
}

fn gaps(stamps: &[std::time::Duration]) -> Vec<std::time::Duration> {
    stamps.windows(2).map(|w| w[1] - w[0]).collect()
}

#[tokio::test(start_paused = true)]
async fn a_failing_start_is_retried_on_the_escalating_backoff() {
    let (journal, status) =
        drive_for(vec![Script::StartFails], std::time::Duration::from_secs(20)).await;
    assert_eq!(
        gaps(&journal.starts),
        vec![
            std::time::Duration::from_millis(500),
            std::time::Duration::from_secs(1),
            std::time::Duration::from_secs(2),
            std::time::Duration::from_secs(4),
            std::time::Duration::from_secs(8),
        ],
        "rebuild attempts must widen, not repeat at the drive interval"
    );
    assert!(status.degraded());
}

#[tokio::test(start_paused = true)]
async fn a_recovered_watch_disruption_does_not_latch_degraded_forever() {
    // Only a change in the disruption count should degrade the tick.
    let (_, status) = drive_for(
        vec![Script::Disrupted, Script::Healthy],
        std::time::Duration::from_secs(5),
    )
    .await;
    assert!(
        !status.degraded(),
        "a recovered disruption must be reported once, not latched"
    );
}

#[tokio::test(start_paused = true)]
async fn a_readable_policy_that_still_holds_capture_does_not_restart_the_layer() {
    let (journal, status) =
        drive_for(vec![Script::PolicyHeld], std::time::Duration::from_secs(5)).await;
    assert_eq!(journal.starts.len(), 1);
    assert!(status.degraded());
}

#[tokio::test(start_paused = true)]
async fn a_hold_survives_idle_ticks_until_same_fingerprint_recovery() {
    let held = vec![Script::PolicyHeld, Script::IdleWhileHeld];
    let (outcome, _) = flush_after(held.clone(), std::time::Duration::from_secs(2)).await;
    assert!(!outcome.settled);
    assert!(outcome.degraded);

    let mut script = held;
    script.extend([Script::IdleWhileHeld, Script::Healthy]);
    let (journal, status) = drive_for(script, std::time::Duration::from_secs(5)).await;
    assert_eq!(journal.starts.len(), 2);
    assert!(!status.degraded());
}

#[tokio::test(start_paused = true)]
async fn a_settled_policy_edit_does_rebuild_exactly_once() {
    let (journal, _) = drive_for(
        vec![Script::Healthy, Script::PolicyChanged],
        std::time::Duration::from_secs(5),
    )
    .await;
    assert_eq!(
        journal.starts.len(),
        2,
        "a held policy edit costs exactly one rebuild, then settles"
    );
}

#[tokio::test(start_paused = true)]
async fn a_flush_racing_teardown_never_claims_settled() {
    // A cancelled reconcile commits nothing (dirty stays put), so a
    // flush answered off one must say settled:false — reading the
    // cancelled scan as quiescence would hand the differential a
    // half-captured workspace as "clean".
    let (outcome, waited) = flush_after(
        vec![Script::CancelledTick],
        std::time::Duration::from_secs(2),
    )
    .await;
    assert!(
        !outcome.settled,
        "a teardown-raced flush must never claim quiescence"
    );
    assert!(
        waited < std::time::Duration::from_secs(1),
        "and it answers promptly, waited {waited:?}"
    );
}

#[tokio::test(start_paused = true)]
async fn a_flush_that_never_converges_is_bounded() {
    let (outcome, waited) = flush_after(
        vec![Script::HealthyButDirtyApply],
        std::time::Duration::from_secs(2),
    )
    .await;
    assert!(!outcome.settled, "an unconverged flush must say so");
    assert!(outcome.degraded, "the failing applies stay visible");
    assert!(
        waited < std::time::Duration::from_secs(1),
        "the cycle bound answers without further sleeps, waited {waited:?}"
    );
}
