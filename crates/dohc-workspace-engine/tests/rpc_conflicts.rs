use crate::common;

use common::*;
use dohc_engine_protocol::{
    error::ErrorCode,
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::EngineService;
use serde_json::{Value, json};
use std::sync::Arc;

async fn fixture(
    name: &str,
) -> (
    ScratchDir,
    InProcessTransport<EngineService>,
    WorkspaceHandle,
    String,
) {
    let (scratch, _service, transport, handle, workspace_id) = fixture_with_service(name).await;
    (scratch, transport, handle, workspace_id)
}

async fn fixture_with_service(
    name: &str,
) -> (
    ScratchDir,
    Arc<EngineService>,
    InProcessTransport<EngineService>,
    WorkspaceHandle,
    String,
) {
    let scratch = ScratchDir::new().expect("scratch");
    let workspace_id = format!("ws-conflicts-{name}");
    let service = Arc::new(EngineService::new());
    let transport = InProcessTransport::new(Arc::clone(&service));
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace_id,
            }),
        ),
    )
    .await
    .expect("open");
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        keyed_request(
            2,
            "versionedText.write",
            Some(handle.clone()),
            &format!("{name}-bootstrap"),
            json!({
                "versionId": "main",
                "path": "bootstrap.md",
                "text": "bootstrap",
                "origin": "api",
            }),
        ),
    )
    .await
    .expect("bootstrap versioned workspace");

    (scratch, service, transport, handle, workspace_id)
}

fn conflict_payload(workspace_id: &str, index: usize, text: &str) -> Value {
    let conflict_id = format!("conflict-{index:03}");
    let path = format!("conflict-{index:03}.md");
    let sha256 = dohc_engine_storage::hex_sha256(text.as_bytes());
    let state = json!({
        "path": path,
        "contentKind": "text",
        "snapshot": {
            "workspaceId": workspace_id,
            "versionId": "main",
            "objectId": format!("object-{index:03}"),
            "path": path,
            "text": text,
            "blobSha256": sha256,
            "updatedAtMs": index as i64 + 1,
            "latestMomentId": format!("moment-{index:03}"),
            "metadataOrigin": "sync",
        },
        "metadataSummary": null,
        "metadataCorrelationId": null,
    });
    json!({
        "conflict": {
            "id": conflict_id,
            "workspaceId": workspace_id,
            "path": path,
            "targetVersionId": "main",
            "sourceVersionId": "peer",
            "createdAtMs": index as i64 + 1,
            "updatedAtMs": index as i64 + 1,
            "status": "open",
            "chosenFrom": "current",
            "resolution": null,
            "metadata": {
                "origin": "sync",
                "summary": null,
                "correlationId": null,
            },
            "base": state,
            "current": state,
            "incoming": state,
        }
    })
}

async fn open_conflict(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    workspace_id: &str,
    index: usize,
    text: &str,
) {
    let opened = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            index as u64 + 2,
            "conflicts.open",
            Some(handle.clone()),
            conflict_payload(workspace_id, index, text),
        ),
    )
    .await
    .unwrap_or_else(|error| panic!("seed conflict {index}: {error:?}"));
    assert_eq!(opened.result["inserted"], true);
}

async fn open_workspace(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    workspace_id: &str,
    request_id: u64,
) -> WorkspaceHandle {
    let opened = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            request_id,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace_id,
            }),
        ),
    )
    .await
    .expect("open");
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        keyed_request(
            request_id + 1,
            "versionedText.write",
            Some(handle.clone()),
            &format!("{workspace_id}-bootstrap"),
            json!({
                "versionId": "main",
                "path": "bootstrap.md",
                "text": "bootstrap",
                "origin": "api",
            }),
        ),
    )
    .await
    .expect("bootstrap versioned workspace");

    handle
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflict_list_and_resolve_are_isolated_by_workspace() {
    let scratch_a = ScratchDir::new().expect("workspace A scratch");
    let scratch_b = ScratchDir::new().expect("workspace B scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let workspace_a_id = "ws-conflicts-isolation-a";
    let workspace_b_id = "ws-conflicts-isolation-b";
    let handle_a = open_workspace(&transport, &scratch_a, workspace_a_id, 1).await;
    let handle_b = open_workspace(&transport, &scratch_b, workspace_b_id, 10).await;

    open_conflict(&transport, &handle_a, workspace_a_id, 0, "workspace A").await;

    let workspace_b_conflicts = transport
        .call(
            RequestContext::unbounded(),
            request(
                20,
                "conflicts.list",
                Some(handle_b.clone()),
                json!({ "status": "open" }),
            ),
        )
        .await
        .expect("list workspace B conflicts");
    assert_eq!(workspace_b_conflicts.result["conflicts"], json!([]));

    let wrong_workspace_resolve = transport
        .call(
            RequestContext::unbounded(),
            request(
                21,
                "conflicts.resolve",
                Some(handle_b),
                json!({ "local": {
                    "conflictId": "conflict-000",
                    "resolution": "keep-current",
                    "objectId": "wrong-workspace-object",
                    "writeMomentId": "wrong-workspace-write",
                    "deleteMomentId": "wrong-workspace-delete",
                    "metadataOrigin": "api",
                    "nowMs": 100,
                }}),
            ),
        )
        .await
        .expect_err("workspace B must not resolve workspace A's conflict");
    assert_eq!(wrong_workspace_resolve.code, ErrorCode::InvalidParams);
    assert_eq!(wrong_workspace_resolve.message, "conflict-not-found");

    let workspace_a_conflicts = transport
        .call(
            RequestContext::unbounded(),
            request(
                22,
                "conflicts.list",
                Some(handle_a),
                json!({ "status": "open" }),
            ),
        )
        .await
        .expect("list workspace A conflicts after refused resolve");
    assert_eq!(
        workspace_a_conflicts.result["conflicts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        workspace_a_conflicts.result["conflicts"][0]["id"],
        "conflict-000"
    );
    assert_eq!(
        workspace_a_conflicts.result["conflicts"][0]["status"],
        "open"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn absent_path_live_session_blocks_local_resolve_through_rpc() {
    let (_scratch, transport, handle, workspace_id) = fixture("absent-live-resolve").await;
    let path = "absent-live.md";
    let opened = transport
        .call(
            RequestContext::unbounded(),
            request(
                10,
                "ydoc.open",
                Some(handle.clone()),
                json!({
                    "versionId": "main",
                    "path": path,
                    "contentKind": "plaintext"
                }),
            ),
        )
        .await
        .expect("open absent path live");
    assert_eq!(opened.result["head"], "absent");
    let session_id = opened.result["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();
    let incoming_text = "reviewed incoming";
    let incoming_sha = dohc_engine_storage::hex_sha256(incoming_text.as_bytes());
    let absent = json!({
        "path": path,
        "contentKind": "text",
        "snapshot": null,
        "metadataSummary": null,
        "metadataCorrelationId": null
    });
    let incoming = json!({
        "path": path,
        "contentKind": "text",
        "snapshot": {
            "workspaceId": workspace_id,
            "versionId": "main",
            "objectId": "incoming-absent-live",
            "path": path,
            "text": incoming_text,
            "blobSha256": incoming_sha,
            "updatedAtMs": 20,
            "latestMomentId": "incoming-absent-live-moment",
            "metadataOrigin": "sync"
        },
        "metadataSummary": null,
        "metadataCorrelationId": null
    });
    transport
        .call(
            RequestContext::unbounded(),
            request(
                11,
                "conflicts.open",
                Some(handle.clone()),
                json!({ "conflict": {
                    "id": "absent-live-conflict",
                    "workspaceId": workspace_id,
                    "path": path,
                    "targetVersionId": "main",
                    "sourceVersionId": "peer",
                    "createdAtMs": 20,
                    "updatedAtMs": 20,
                    "status": "open",
                    "chosenFrom": "current",
                    "resolution": null,
                    // The engine refuses incoming text over an absent current side in
                    // a sync conflict, so this test uses a non-sync conflict.
                    "metadata": { "origin": "api" },
                    "base": absent,
                    "current": absent,
                    "incoming": incoming
                }}),
            ),
        )
        .await
        .expect("open absent-path conflict");
    let resolve_params = json!({ "local": {
        "conflictId": "absent-live-conflict",
        "resolution": "apply-incoming",
        "objectId": "resolved-absent-live",
        "writeMomentId": "resolved-absent-live-write",
        "deleteMomentId": "resolved-absent-live-delete",
        "metadataOrigin": "api",
        "nowMs": 30
    }});

    let refused = transport
        .call(
            RequestContext::unbounded(),
            request(
                12,
                "conflicts.resolve",
                Some(handle.clone()),
                resolve_params.clone(),
            ),
        )
        .await
        .expect_err("the root-scoped absent-path lease must block resolve");
    assert_eq!(refused.code, ErrorCode::InvalidParams);
    assert_eq!(refused.message, "invalid-input");

    transport
        .call(
            RequestContext::unbounded(),
            request(
                13,
                "ydoc.close",
                Some(handle.clone()),
                json!({ "sessionId": session_id, "settle": false }),
            ),
        )
        .await
        .expect("close absent-path session");
    let resolved = transport
        .call(
            RequestContext::unbounded(),
            request(14, "conflicts.resolve", Some(handle), resolve_params),
        )
        .await
        .expect("resolve retries after session close");
    assert_eq!(resolved.result["conflict"]["status"], "resolved");
    assert_eq!(resolved.result["write"]["snapshot"]["text"], incoming_text);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resolve_refuses_a_stale_target_without_clobbering_the_newer_head() {
    let (_scratch, transport, handle, workspace_id) = fixture("stale-target").await;
    let path = "conflict-000.md";
    let current = transport
        .call(
            RequestContext::unbounded(),
            keyed_request(
                10,
                "versionedText.write",
                Some(handle.clone()),
                "seed-stale-current",
                json!({
                    "versionId": "main",
                    "objectId": "stale-object",
                    "path": path,
                    "text": "recorded current",
                    "momentId": "stale-recorded",
                    "origin": "api",
                    "nowMs": 10,
                }),
            ),
        )
        .await
        .expect("seed recorded current head");
    let snapshot = &current.result["snapshot"];
    let mut payload = conflict_payload(&workspace_id, 0, "incoming");
    payload["conflict"]["current"]["snapshot"] = json!({
        "workspaceId": snapshot["workspaceId"],
        "versionId": snapshot["versionId"],
        "objectId": snapshot["objectId"],
        "path": snapshot["path"],
        "text": snapshot["text"],
        "blobSha256": snapshot["blobSha256"],
        "updatedAtMs": snapshot["updatedAtMs"],
        "latestMomentId": snapshot["latestMomentId"],
        "metadataOrigin": snapshot["metadataOrigin"],
    });
    transport
        .call(
            RequestContext::unbounded(),
            request(11, "conflicts.open", Some(handle.clone()), payload),
        )
        .await
        .expect("open conflict against recorded head");
    transport
        .call(
            RequestContext::unbounded(),
            keyed_request(
                12,
                "versionedText.write",
                Some(handle.clone()),
                "advance-stale-current",
                json!({
                    "versionId": "main",
                    "objectId": "stale-object",
                    "path": path,
                    "text": "newer current",
                    "momentId": "stale-newer",
                    "origin": "api",
                    "nowMs": 20,
                }),
            ),
        )
        .await
        .expect("advance target after conflict opens");

    let stale = transport
        .call(
            RequestContext::unbounded(),
            request(
                13,
                "conflicts.resolve",
                Some(handle.clone()),
                json!({ "local": {
                    "conflictId": "conflict-000",
                    "resolution": "apply-incoming",
                    "objectId": "stale-resolution-object",
                    "writeMomentId": "stale-resolution-write",
                    "deleteMomentId": "stale-resolution-delete",
                    "metadataOrigin": "api",
                    "nowMs": 30,
                }}),
            ),
        )
        .await
        .expect_err("a changed target must make conflict resolution stale");
    assert_eq!(stale.code, ErrorCode::InvalidParams);
    assert_eq!(stale.message, "conflict-stale-target");

    let newer = transport
        .call(
            RequestContext::unbounded(),
            request(
                14,
                "versionedText.read",
                Some(handle.clone()),
                json!({ "versionId": "main", "path": path }),
            ),
        )
        .await
        .expect("read newer target after refused resolve");
    assert_eq!(newer.result["text"], "newer current");

    let conflicts = transport
        .call(
            RequestContext::unbounded(),
            request(
                15,
                "conflicts.list",
                Some(handle),
                json!({ "status": "open" }),
            ),
        )
        .await
        .expect("list open conflict after refused resolve");
    assert_eq!(conflicts.result["conflicts"].as_array().unwrap().len(), 1);
    assert_eq!(conflicts.result["conflicts"][0]["id"], "conflict-000");
    assert_eq!(conflicts.result["conflicts"][0]["status"], "open");
}
