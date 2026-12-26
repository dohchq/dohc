use super::*;
use std::sync::OnceLock;

fn turns() -> &'static Mutex<HashMap<String, usize>> {
    static TURNS: OnceLock<Mutex<HashMap<String, usize>>> = OnceLock::new();
    TURNS.get_or_init(Mutex::default)
}
pub(in crate::actor) fn count_turn(ws: &str) {
    *turns().lock().unwrap().entry(ws.to_owned()).or_default() += 1;
}
pub(super) fn remove(ws: &str) {
    turns().lock().unwrap().remove(ws);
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
            let attempts = turns()
                .lock()
                .unwrap()
                .get(&self.ws)
                .copied()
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
                "automatic publication stalled: pending={pending}, remaining={remaining:?}, turns={attempts}"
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
