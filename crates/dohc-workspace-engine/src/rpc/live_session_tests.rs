use super::*;
use dohc_engine_collab::LeaseRegistry;
use dohc_engine_testkit::ScratchDir;
use serde_json::json;

#[test]
fn a_name_matches_only_its_exact_spelling_on_disk() {
    let scratch = dohc_engine_testkit::ScratchDir::new().expect("scratch");
    std::fs::create_dir(scratch.path().join("notes")).expect("folder");
    std::fs::write(scratch.path().join("notes/caseOnly.md"), b"").expect("file");
    assert!(names_exactly(scratch.path(), "notes/caseOnly.md"));
    for other in ["notes/CASEONLY.md", "Notes/caseOnly.md", "notes/missing.md"] {
        assert!(!names_exactly(scratch.path(), other), "{other}");
    }
}

#[test]
fn latest_settlement_outranks_the_open_head() {
    assert_eq!(
        settle_preimage(
            &Some("latest-settlement".to_owned()),
            &Some("original-open-head".to_owned())
        ),
        Some("latest-settlement".to_owned())
    );
    assert_eq!(
        settle_preimage(&None, &Some("original-open-head".to_owned())),
        Some("original-open-head".to_owned())
    );
}

#[test]
fn failed_author_settlement_waits_before_retrying() {
    let mut queue = AuthorSettlementQueue::default();
    let now = Instant::now();
    assert!(queue.try_queue(now));
    assert!(
        !queue.try_queue(now),
        "overlapping attempts stay suppressed"
    );
    queue.finish(true, now);
    for offset in [
        Duration::ZERO,
        Duration::from_millis(1),
        Duration::from_secs(4),
    ] {
        assert!(
            !queue.try_queue(now + offset),
            "later appends respect backoff"
        );
    }
    assert!(queue.try_queue(now + AUTHOR_SETTLEMENT_RETRY_DELAY));
    queue.finish(false, now + AUTHOR_SETTLEMENT_RETRY_DELAY);
    assert!(
        queue.try_queue(now + AUTHOR_SETTLEMENT_RETRY_DELAY),
        "success clears backoff"
    );
}

#[test]
fn held_author_settlement_waits_for_changed_inputs_or_explicit_retry() {
    let mut queue = AuthorSettlementQueue::default();
    let now = Instant::now();
    assert!(queue.try_queue(now));
    queue.hold();
    assert!(!queue.try_queue(now + Duration::from_secs(600)));
    assert!(queue.retry_after.is_none());
    queue.changed_inputs();
    assert!(queue.try_queue(now));
}

#[tokio::test]
async fn scene_seed_materialization_keeps_exclusion_when_its_caller_leaves() {
    let session_ops = Arc::new(tokio::sync::Mutex::new(()));
    let serial = Arc::clone(&session_ops).lock_owned().await;
    let leases = LeaseRegistry::new();
    let key = DocKey::new("ws-seed-cancel", "main", "drawing-object").expect("valid document key");
    let lease = leases.acquire(&key).expect("initial lease");
    let (started_tx, started_rx) = tokio::sync::oneshot::channel();
    let (release_tx, release_rx) = tokio::sync::oneshot::channel();
    let waiting = tokio::spawn(complete_scene_seed_materialization(
        async move {
            let _ = started_tx.send(());
            release_rx.await.expect("release materialization");
            Ok(YdocSeedMaterialization {
                materialized: true,
                incomplete_jobs: 0,
                invalid_jobs: 0,
            })
        },
        (serial, lease),
    ));
    started_rx.await.expect("materialization started");
    waiting.abort();
    assert!(waiting.await.expect_err("caller left").is_cancelled());
    assert!(
        session_ops.try_lock().is_err(),
        "the session serial must stay held until actor completion"
    );
    assert!(
        leases.is_held(&key),
        "the document lease must stay held until actor completion"
    );

    release_tx.send(()).expect("release actor completion");
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if session_ops.try_lock().is_ok() && !leases.is_held(&key) {
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("completion released serial and lease");
}

fn refusal<T>(result: Result<T, WireError>) -> String {
    match result {
        Ok(_) => panic!("another workspace reached the session"),
        Err(error) => error.message,
    }
}

async fn workspace(service: &EngineService, scratch: &ScratchDir, id: &str) -> WorkspaceHandle {
    let opened = service
        .workspace_open(
            &RequestContext::unbounded(),
            json!({"rootDir": scratch.path(), "workspaceId": id, "captureMode": "none"}),
        )
        .await
        .expect("workspace opens");
    serde_json::from_value(opened["workspace"].clone()).expect("workspace handle")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_session_answers_only_the_workspace_that_opened_it() {
    let service = EngineService::new();
    let (own_root, other_root) = (ScratchDir::new().unwrap(), ScratchDir::new().unwrap());
    let own = workspace(&service, &own_root, "ws-live-own").await;
    let other = workspace(&service, &other_root, "ws-live-other").await;
    let ctx = RequestContext::unbounded();
    let (opened, _blob) = service
        .ydoc_open(
            &ctx,
            Some(own.clone()),
            json!({"versionId": "main", "path": "note.md", "contentKind": "plaintext"}),
            1,
        )
        .await
        .expect("the note opens");
    let id = opened["sessionId"].as_str().expect("session id");
    let session = json!({"sessionId": id});
    let update = json!({
        "sessionId": id,
        "updateBase64": "AAA=",
        "expectedLineageClaimId": opened["lineageClaimId"],
    });
    let elsewhere = Some(other.clone());
    let refusals = [
        refusal(
            service
                .ydoc_record_update(&ctx, elsewhere.clone(), None, update)
                .await,
        ),
        refusal(
            service
                .ydoc_settle(&ctx, elsewhere.clone(), session.clone())
                .await,
        ),
        refusal(
            service
                .ydoc_resync(&ctx, elsewhere.clone(), session.clone(), 2)
                .await,
        ),
        refusal(
            service
                .ydoc_evict(&ctx, elsewhere.clone(), session.clone())
                .await,
        ),
        refusal(
            service
                .ydoc_close(&ctx, elsewhere, json!({"sessionId": id, "settle": false}))
                .await,
        ),
    ];
    assert_eq!(refusals, ["ydoc-session-not-found"; 5]);
    service
        .ydoc_evict(&ctx, Some(own.clone()), session)
        .await
        .expect("the session is still its own workspace's");
    service.workspace_close(Some(own)).await.unwrap();
    service.workspace_close(Some(other)).await.unwrap();
}
