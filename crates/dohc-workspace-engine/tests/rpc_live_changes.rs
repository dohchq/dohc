use crate::common;

use common::*;
use dohc_engine_protocol::{
    error::ErrorCode, transport::InProcessTransport, wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::EngineService;
use serde_json::{Value, json};
use std::sync::Arc;

async fn open(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    received: bool,
) -> WorkspaceHandle {
    open_workspace(
        transport,
        1,
        json!({
            "rootDir": scratch.path().to_string_lossy(),
            "workspaceId": "workspace",
            "captureMode": "none",
            "projectCollections": received,
        }),
    )
    .await
}

fn person() -> Value {
    json!({ "kind": "person", "personId": "person-1" })
}

fn agent() -> Value {
    json!({ "kind": "agent", "agentId": "agent-1", "agentName": "Planner", "onBehalfOf": "person-1", "depth": 1 })
}

async fn list(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    objects: &[&str],
) -> Value {
    call(
        transport,
        handle,
        12,
        "ydoc.liveChange.list",
        json!({ "objectIds": objects }),
    )
    .await["changes"]
        .clone()
}

#[tokio::test]
async fn an_interrupted_change_stays_pending_across_a_reopen() {
    let scratch = ScratchDir::new().unwrap();
    let change = {
        let transport = InProcessTransport::new(Arc::new(EngineService::new()));
        let handle = open(&transport, &scratch, false).await;
        let change = call(
            &transport,
            &handle,
            10,
            "ydoc.liveChange.begin",
            json!({
                "objectId": "doc", "path": "notes/plan.md", "action": "resumed",
                "author": agent(), "before": "retired",
            }),
        )
        .await;
        call(&transport, &handle, 13, "workspace.close", json!({})).await;
        change
    };
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open(&transport, &scratch, false).await;
    // Listed with no object named, so the desktop finds it after a restart.
    let listed = list(&transport, &handle, &[]).await;
    assert_eq!(listed[0]["objectId"], "doc");
    assert_eq!(listed[0]["pending"]["changeId"], change["changeId"]);
    let result = call(
        &transport,
        &handle,
        11,
        "ydoc.liveChange.finish",
        json!({ "objectId": "doc", "changeId": change["changeId"], "outcome": "applied" }),
    )
    .await;
    assert_eq!(result["finished"], true);
    assert_eq!(
        list(&transport, &handle, &["doc"]).await,
        json!([{ "objectId": "doc", "last": {
            "action": "resumed", "path": "notes/plan.md", "atMs": change["atMs"], "author": agent(),
        }}])
    );
}

#[tokio::test]
async fn a_received_share_records_no_live_changes() {
    let scratch = ScratchDir::new().unwrap();
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open(&transport, &scratch, true).await;
    for (method, params) in [
        (
            "ydoc.liveChange.begin",
            json!({ "objectId": "doc", "path": "a.md", "action": "stopped", "author": person(), "before": "ready" }),
        ),
        (
            "ydoc.liveChange.finish",
            json!({ "objectId": "doc", "changeId": "c", "outcome": "applied" }),
        ),
        ("ydoc.liveChange.list", json!({ "objectIds": [] })),
    ] {
        let error = call_error(&transport, &handle, 20, method, params).await;
        assert_eq!(error.code, ErrorCode::Forbidden, "{method}");
    }
}

#[tokio::test]
async fn malformed_requests_are_refused_without_echoing_the_author() {
    let scratch = ScratchDir::new().unwrap();
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open(&transport, &scratch, false).await;
    let secret = "person-name-that-must-not-appear";
    let base = json!({ "objectId": "doc", "path": "a.md", "action": "stopped", "before": "ready" });
    let with = |author: Value| {
        let mut params = base.clone();
        params["author"] = author;
        params
    };
    for params in [
        with(json!({ "kind": "person", "personId": secret, "extra": true })),
        with(json!({ "kind": "robot", "personId": secret })),
        with(json!({ "kind": "person", "personId": "" })),
        with(
            json!({ "kind": "agent", "agentId": secret, "agentName": "x".repeat(65), "onBehalfOf": "p", "depth": 0 }),
        ),
        with(json!({ "kind": "agent", "agentId": secret, "onBehalfOf": "p", "depth": -1 })),
        json!({ "objectId": "doc", "path": "../a.md", "action": "stopped", "author": person(), "before": "ready" }),
        json!({ "objectId": "doc", "path": "a.md", "action": "paused", "author": person(), "before": "ready" }),
        json!({ "objectId": "doc", "path": "a.md", "action": "stopped", "author": person(), "before": "gone" }),
    ] {
        let error = call_error(
            &transport,
            &handle,
            21,
            "ydoc.liveChange.begin",
            params.clone(),
        )
        .await;
        assert_eq!(error.code, ErrorCode::InvalidParams, "{params}");
        assert!(!error.message.contains(secret), "{}", error.message);
    }
    let ids: Vec<String> = (0..201).map(|index| format!("doc-{index}")).collect();
    let error = call_error(
        &transport,
        &handle,
        22,
        "ydoc.liveChange.list",
        json!({ "objectIds": ids }),
    )
    .await;
    assert_eq!(error.code, ErrorCode::InvalidParams);
    assert_eq!(list(&transport, &handle, &[]).await, json!([]));
}
