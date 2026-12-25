//! A held document's proof runs off the actor, and the actor releases its
//! answer only while what it read still stands, comparing that with bounded
//! reads. Callers that ask the same share one proof; the last to leave stops
//! it, and so does closing the store, which waits for its reader.

use super::*;
use dohc_engine_runtime::RuntimeError;
use dohc_engine_sync::{HeldAnswer, HeldBindingStatus};
use std::time::Duration;

/// A writer connection of its own to the window's store, which waits on the
/// store's lock as long as the store's own connections do.
fn writer(w: &RetainedWindow) -> rusqlite::Connection {
    let raw = rusqlite::Connection::open(engine_db_path(&w.root).unwrap()).unwrap();
    raw.busy_timeout(Duration::from_millis(u64::from(
        dohc_engine_storage::ENGINE_SQLITE_BUSY_TIMEOUT_MS,
    )))
    .unwrap();
    raw
}

fn changed(w: &RetainedWindow, sql: &str) -> usize {
    let raw = writer(w);
    raw.execute_batch("PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON")
        .unwrap();
    raw.execute(sql, []).unwrap()
}

/// Lets every proof of `0` go on when dropped, so a failing test never
/// leaves one held.
struct Resume(dohc_engine_sync::HeldProofs);

impl Drop for Resume {
    fn drop(&mut self) {
        self.0.resume_proofs();
    }
}

type Answer = Result<Option<HeldAnswer>, RuntimeError>;

fn inspection(w: &RetainedWindow, token: &CancellationToken) -> tokio::task::JoinHandle<Answer> {
    let (actor, token) = (w.actor.clone(), token.clone());
    tokio::spawn(async move {
        actor
            .held_document("workspace".into(), "object".into(), token)
            .await
    })
}

/// A read of the window document through the actor, whose proof holds at
/// its snapshot once this returns.
async fn paused_inspection(w: &RetainedWindow) -> (Resume, tokio::task::JoinHandle<Answer>) {
    let proofs = w.actor.held_proofs();
    proofs.pause_proofs();
    let resume = Resume(proofs.clone());
    let request = inspection(w, &CancellationToken::new());
    proofs.paused_proof().await;
    (resume, request)
}

async fn released(resume: Resume, request: tokio::task::JoinHandle<Answer>) -> Option<HeldAnswer> {
    drop(resume);
    request.await.unwrap().unwrap()
}

async fn answered(request: tokio::task::JoinHandle<Answer>) -> Answer {
    tokio::time::timeout(Duration::from_secs(30), request)
        .await
        .expect("the read answers")
        .unwrap()
}

async fn reached(what: &str, reached: impl std::future::Future<Output = ()>) {
    tokio::time::timeout(Duration::from_secs(30), reached)
        .await
        .unwrap_or_else(|_| panic!("{what}"));
}

fn generation(w: &RetainedWindow) -> i64 {
    w.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT generation FROM released_tail_generations
                 WHERE workspace_id='workspace' AND version_id='main' AND object_id='object'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap()
}

/// Once the bytes a contribution names go after the proof's snapshot, through
/// another writer connection, the answer is stale and carries no preservation
/// or artifact.
#[tokio::test]
async fn change_contribution_bytes() {
    let (mut w, desktop, _client) = held_for_a_queued_fold_of(Retained::Carried).await;
    outbox_only(&mut w, "Drafted.");
    rebound(&mut w);
    let before = inspected_window(&w.store);
    assert_eq!(before.status, HeldBindingStatus::Current);
    let (resume, request) = paused_inspection(&w).await;
    let proved = generation(&w);
    let wrote = changed(
        &w,
        "DELETE FROM binary_blobs WHERE sha256=
           (SELECT update_digest FROM owner_ydoc_outbox_entries WHERE delivery_id='outbox-only')",
    );
    assert!(wrote > 0, "the change wrote nothing");
    assert!(generation(&w) > proved, "the generation moved");
    let answer = released(resume, request).await.expect("still held");
    assert_eq!(answer.status, HeldBindingStatus::Stale);
    assert_eq!(answer.preservation, None, "no preservation");
    assert_eq!(answer.contributions, None, "no artifact");
    desktop.close().await;
    w.close().await;
}

/// A proof held at its merge gives way when actor writes press the WAL.
/// Callers retry only storage FileLocked after checkpoint completion, within
/// the client's busy budget. A new proof is busy while the WAL presses; the
/// held proof answers busy and closes its reader. Further writes succeed
/// with the same bounded retries past the length the store refuses writes at
/// while a reader holds the WAL.
#[tokio::test]
async fn a_proof_gives_way_when_the_wal_presses_and_writes_keep_succeeding() {
    async fn write_with_checkpoint_retry(w: &RetainedWindow, sql: &'static str, budget: Duration) {
        tokio::time::timeout(budget, async {
            loop {
                let completed = w
                    .actor
                    .checkpoints_completed_for_test()
                    .await
                    .expect("read the checkpoint sequence");
                match w.actor.write_for_test(sql).await {
                    Ok(()) => return,
                    Err(RuntimeError::Storage(dohc_engine_storage::StorageError::FileLocked)) => {
                        w.actor
                            .wait_for_checkpoint_completion_for_test(completed)
                            .await
                            .expect("the checkpoint completes after write admission refuses");
                    }
                    Err(error) => panic!("write failed: {error:?}"),
                }
            }
        })
        .await
        .expect("write admission resumes within the client's busy budget");
    }

    let budget = client_busy_budget();
    const WRITE: &str = "INSERT INTO binary_blobs(sha256,byte_length,bytes)
        SELECT lower(hex(randomblob(32))),65536,randomblob(65536)";
    let (w, desktop, _client) = held_for_a_queued_fold().await;
    let proofs = w.actor.held_proofs();
    let resume = Resume(proofs.clone());
    proofs.pause_proofs_at(ProofStage::Merge);
    let request = inspection(&w, &CancellationToken::new());
    reached("the proof merges", proofs.paused_proof()).await;
    let mut writes = 0;
    while !proofs.wal_pressed("workspace") {
        assert!(writes < 1_000, "the WAL never pressed");
        write_with_checkpoint_retry(&w, WRITE, budget).await;
        writes += 1;
    }
    let refused = w
        .actor
        .held_document(
            "elsewhere".into(),
            "object".into(),
            CancellationToken::new(),
        )
        .await;
    assert!(
        matches!(refused, Err(RuntimeError::HeldReadBusy)),
        "{refused:?}"
    );
    drop(resume);
    let gave_way = answered(request).await;
    assert!(
        matches!(gave_way, Err(RuntimeError::HeldReadBusy)),
        "{gave_way:?}"
    );
    assert_eq!(proofs.open_readers(), 0, "its reader closed");
    for _ in 0..2 * writes {
        write_with_checkpoint_retry(&w, WRITE, budget).await;
    }
    desktop.close().await;
    w.close().await;
}
