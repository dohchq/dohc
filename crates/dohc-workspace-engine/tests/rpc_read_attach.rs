use crate::common;

use common::*;
use std::sync::Arc;

use dohc_engine_protocol::{
    error::ErrorCode,
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::EngineService;
use serde_json::{Value, json};

const WORKSPACE_ID: &str = "cli-read-attach";

async fn open(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    id: u64,
    workspace_id: &str,
    params: Value,
) -> Result<WorkspaceHandle, dohc_engine_protocol::error::WireError> {
    let mut open_params = json!({
        "rootDir": scratch.path().to_string_lossy(),
        "workspaceId": workspace_id,
    });
    open_params
        .as_object_mut()
        .expect("open params")
        .extend(params.as_object().expect("extra open params").clone());
    call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(id, "workspace.open", None, open_params),
    )
    .await
    .map(|response| {
        serde_json::from_value(response.result["workspace"].clone()).expect("workspace handle")
    })
}

async fn call(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    method: &str,
) -> Value {
    call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(id, method, Some(handle.clone()), json!({})),
    )
    .await
    .unwrap_or_else(|error| panic!("{method} failed: {error:?}"))
    .result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn read_attachment_over_a_full_owner_cannot_reach_mutating_methods() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let workspace_id = "ws-attach-write-isolation";
    let desktop = open(&transport, &scratch, 1, workspace_id, json!({}))
        .await
        .expect("desktop full open");
    let cli = open(
        &transport,
        &scratch,
        2,
        workspace_id,
        json!({ "skipStartupMaintenance": true }),
    )
    .await
    .expect("CLI read attach");
    assert_ne!(cli, desktop);

    let error = transport
        .call(
            RequestContext::unbounded(),
            keyed_request(
                3,
                "versionedText.write",
                Some(cli.clone()),
                "attach-write-1",
                json!({
                    "versionId": "main",
                    "path": "notes/isolated.md",
                    "text": "a read handle must not write",
                    "origin": "api",
                }),
            ),
        )
        .await
        .expect_err("a mutating method through a read attachment must refuse");
    assert_eq!(error.code, ErrorCode::InvalidParams);
    assert_eq!(
        error.message,
        "method is unavailable on a read-only workspace handle"
    );
    // The same write through the OWNER handle proceeds — the refusal above is
    // the attachment's mode, not a broken method.
    let written = transport
        .call(
            RequestContext::unbounded(),
            keyed_request(
                4,
                "versionedText.write",
                Some(desktop.clone()),
                "attach-write-2",
                json!({
                    "versionId": "main",
                    "path": "notes/isolated.md",
                    "text": "the owner still writes",
                    "origin": "api",
                }),
            ),
        )
        .await
        .expect("owner write")
        .result;
    assert!(written["moment"]["momentId"].is_string());

    let history = common::call(
        &transport,
        &cli,
        5,
        "history.page",
        json!({ "workspaceId": workspace_id }),
    )
    .await;
    assert_eq!(history["activeVersion"]["id"], "main");
    assert_eq!(
        history["moments"][0]["momentId"],
        written["moment"]["momentId"]
    );
    let detail = common::call(
        &transport,
        &cli,
        6,
        "moments.get",
        json!({ "momentId": written["moment"]["momentId"] }),
    )
    .await;
    assert_eq!(detail["afterText"], "the owner still writes");

    for (index, method) in [
        "capture.flush",
        "capture.reconcile",
        "versionedText.rollback",
        "versions.ensureMain",
        "versions.setActive",
        "sync.fetchPull",
        "sync.applyPull",
        "secrets.write",
    ]
    .into_iter()
    .enumerate()
    {
        let error = common::call_error(&transport, &cli, 7 + index as u64, method, json!({})).await;
        assert_eq!(error.code, ErrorCode::InvalidParams, "{method}");
        assert_eq!(
            error.message, "method is unavailable on a read-only workspace handle",
            "{method}"
        );
    }
    call(&transport, &cli, 14, "workspace.close").await;
    call(&transport, &desktop, 15, "workspace.close").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn read_attach_preserves_workspace_id_binding() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let desktop = open(&transport, &scratch, 1, WORKSPACE_ID, json!({}))
        .await
        .expect("desktop open");

    let mismatch = open(
        &transport,
        &scratch,
        2,
        "another-workspace",
        json!({ "skipStartupMaintenance": true }),
    )
    .await
    .expect_err("workspace-id mismatch must reject");
    assert_eq!(mismatch.code, ErrorCode::InvalidParams);
    assert_eq!(
        mismatch.message,
        "workspace root is already bound to another workspace"
    );

    call(&transport, &desktop, 3, "workspace.close").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn full_write_intent_still_rejects_a_live_read_only_owner() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let seed = open(&transport, &scratch, 1, WORKSPACE_ID, json!({}))
        .await
        .expect("seed full open");
    call(&transport, &seed, 2, "workspace.close").await;
    let read_only = open(
        &transport,
        &scratch,
        3,
        WORKSPACE_ID,
        json!({ "skipStartupMaintenance": true }),
    )
    .await
    .expect("read-only owner open");

    let write_intent = open(&transport, &scratch, 4, WORKSPACE_ID, json!({}))
        .await
        .expect_err("full write intent must preserve ownership conflict");
    assert_eq!(write_intent.code, ErrorCode::InvalidParams);
    assert_eq!(
        write_intent.message,
        "workspace root is already open in a different mode"
    );

    call(&transport, &read_only, 5, "workspace.close").await;
}
