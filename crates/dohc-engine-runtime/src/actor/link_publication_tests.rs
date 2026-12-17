use super::*;
use std::sync::mpsc::{Receiver, Sender};

#[derive(Default)]
struct Probe {
    turns: Vec<(usize, u128)>,
    pause: Option<(Arc<tokio::sync::Notify>, Receiver<()>)>,
    faults: Option<Arc<dyn FaultInjector>>,
    work: Vec<StoreWork>,
    before_attempt: Option<Arc<dyn Fn(usize) + Send + Sync>>,
}
fn placements() -> &'static Mutex<HashMap<String, Probe>> {
    static DATA: OnceLock<Mutex<HashMap<String, Probe>>> = OnceLock::new();
    DATA.get_or_init(Mutex::default)
}
pub(in crate::actor) struct Turn {
    ws: String,
    start: Instant,
    paused_ns: u128,
    staging_before: u64,
    pub(in crate::actor) jobs: usize,
}
impl Turn {
    pub(in crate::actor) fn start(ws: &str) -> Self {
        STORE_WORK.with(|cell| cell.set(Some(StoreWork::default())));
        Self {
            ws: ws.into(),
            start: Instant::now(),
            paused_ns: 0,
            staging_before: dohc_engine_storage::capture_phase::snapshot()
                .count("publication_staging_entries"),
            jobs: 0,
        }
    }
    pub(in crate::actor) fn ready(&mut self) {
        let (hook, attempt) = {
            let mut data = placements().lock().unwrap();
            let probe = data.entry(self.ws.clone()).or_default();
            (
                probe.before_attempt.clone(),
                probe.turns.iter().map(|(n, _)| n).sum::<usize>() + 1,
            )
        };
        if let Some(hook) = hook {
            hook(attempt);
        }
        let pause = placements()
            .lock()
            .unwrap()
            .entry(self.ws.clone())
            .or_default()
            .pause
            .take();
        if let Some((entered, release)) = pause {
            let start = Instant::now();
            entered.notify_one();
            release.recv().unwrap();
            self.paused_ns += start.elapsed().as_nanos();
        }
    }
}
impl Drop for Turn {
    fn drop(&mut self) {
        let mut work = STORE_WORK.with(|cell| cell.take()).unwrap();
        work.staging_entries = dohc_engine_storage::capture_phase::snapshot()
            .count("publication_staging_entries")
            - self.staging_before;
        placements()
            .lock()
            .unwrap()
            .entry(self.ws.clone())
            .or_default()
            .work
            .push(work);
        placements()
            .lock()
            .unwrap()
            .entry(self.ws.clone())
            .or_default()
            .turns
            .push((self.jobs, self.start.elapsed().as_nanos() - self.paused_ns));
    }
}
pub(in crate::actor) fn faults(ws: &str) -> Arc<dyn FaultInjector> {
    placements()
        .lock()
        .unwrap()
        .get(ws)
        .and_then(|p| p.faults.clone())
        .unwrap_or_else(|| Arc::new(NoFaults))
}
pub(in crate::actor) fn remove(ws: &str) {
    placements().lock().unwrap().remove(ws);
}
fn pause(ws: &str) -> (Arc<tokio::sync::Notify>, Sender<()>) {
    let entered = Arc::new(tokio::sync::Notify::new());
    let (tx, rx) = std::sync::mpsc::channel();
    placements()
        .lock()
        .unwrap()
        .entry(ws.into())
        .or_default()
        .pause = Some((entered.clone(), rx));
    (entered, tx)
}
impl Fixture {
    async fn wait_disk(&self, sources: usize) {
        // A busy machine slows publication down without stopping it, so only a
        // minute in which no file lands and no pending job finishes counts as a
        // stall. A retried attempt changes neither. Reading the pending jobs
        // costs a query over the whole operation, so it runs at most once a second.
        let quiet = Duration::from_secs(60);
        let (mut next, mut since, mut read_at) = (0, Instant::now(), None::<Instant>);
        let mut pending: Option<Vec<String>> = None;
        let stalled = loop {
            let landed = next;
            while next < sources
                && std::fs::read_to_string(self.root.join(format!("source-{next:04}.md")))
                    .ok()
                    .as_deref()
                    == Some("[[new#part|label]] [[./new.md]] [old](new.md)\n")
            {
                next += 1;
            }
            if next == sources {
                break false;
            }
            if next != landed {
                since = Instant::now();
            }
            if read_at.is_none_or(|at| at.elapsed() >= Duration::from_secs(1)) {
                let read = self
                    .actor
                    .history_operation_pending_jobs(self.ws.clone(), OP.into());
                let Ok(jobs) = tokio::time::timeout(quiet, read).await else {
                    break true;
                };
                let jobs = jobs.unwrap();
                read_at = Some(Instant::now());
                if pending.as_ref() != Some(&jobs) {
                    (pending, since) = (Some(jobs), Instant::now());
                }
            }
            if since.elapsed() >= quiet {
                break true;
            }
            match tokio::time::timeout(quiet, self.actor.run(|_, _| Ok(()))).await {
                Ok(result) => result.unwrap(),
                Err(_) => break true,
            }
            tokio::task::yield_now().await;
        };
        if stalled {
            // The actor may be the thing that stopped, so report the last list it gave.
            let pending = pending.map_or_else(|| "never read".into(), |jobs| format!("{jobs:?}"));
            let turns = placements()
                .lock()
                .unwrap()
                .get(&self.ws)
                .map(|p| p.turns.clone())
                .unwrap_or_default();
            let remaining: Vec<_> = (0..sources)
                .filter(|i| {
                    std::fs::read_to_string(self.root.join(format!("source-{i:04}.md")))
                        .ok()
                        .as_deref()
                        != Some("[[new#part|label]] [[./new.md]] [old](new.md)\n")
                })
                .collect();
            panic!(
                "automatic publication stalled: pending={pending}, remaining={remaining:?}, turns={}",
                turns.len()
            );
        }
        tokio::time::timeout(quiet, self.actor.run(|_, _| Ok(())))
            .await
            .expect("the actor stopped answering after publication wrote every file")
            .unwrap();
        for i in 0..sources {
            assert_eq!(
                std::fs::read_to_string(self.root.join(format!("source-{i:04}.md"))).unwrap(),
                "[[new#part|label]] [[./new.md]] [old](new.md)\n"
            );
        }
    }
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publishes_three_closed_sources_and_an_open_document_without_a_placement_caller() {
    for open in [false, true] {
        let f = Fixture::new(3, 3).await;
        let lease = if open {
            Some(f.open_document("source-0001").await.0)
        } else {
            None
        };
        assert_eq!(
            f.pass("disk", Arc::new(NoFaults)).await.unwrap()["documents"],
            3
        );
        f.wait_disk(3).await;
        if open {
            assert!(
                f.leases
                    .is_held_by_session(&DocKey::new(&f.ws, "main", "source-0001").unwrap())
            );
        }
        drop(lease);
        f.close().await;
    }
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn completed_receipt_restarts_unpublished_work_after_actor_restart() {
    let mut f = Fixture::new(3, 3).await;
    let hold = f.capture.clone().lock_owned().await;
    let reply = f.pass("receipt-debt", Arc::new(NoFaults)).await.unwrap();
    assert_eq!(
        std::fs::read_to_string(f.root.join("source-0000.md")).unwrap(),
        BODY
    );
    f.restart().await;
    drop(hold);
    assert_eq!(
        f.pass("receipt-debt", Arc::new(NoFaults)).await.unwrap(),
        reply
    );
    f.wait_disk(3).await;
    f.close().await;
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq, serde::Serialize)]
struct StoreWork {
    reads: usize,
    writes: usize,
    rows: usize,
    staging_entries: u64,
}
thread_local! {
    static STORE_WORK: std::cell::Cell<Option<StoreWork>> = const { std::cell::Cell::new(None) };
}
