use super::*;
use dohc_engine_testkit::ScratchDir;
use serde_json::json;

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
