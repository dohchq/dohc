use crate::common;

use base64::Engine as _;
use common::*;
use dohc_engine_collab::Ydoc;
use dohc_engine_protocol::{
    error::ErrorCode,
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::{EngineService, LiveApplicationHostConfig};
use serde_json::{Value, json};
use std::sync::Arc;

async fn open(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    received: bool,
) -> WorkspaceHandle {
    let response = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": if received { "received" } else { "owned" },
                "captureMode": "none",
                "projectCollections": received,
            }),
        ),
    )
    .await
    .expect("open handle");
    serde_json::from_value(response.result["workspace"].clone()).unwrap()
}

#[tokio::test]
async fn received_ydoc_record_update() {
    let workspace = ScratchDir::new().unwrap();
    let received = ScratchDir::new().unwrap();
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let workspace_handle = open(&transport, &workspace, false).await;
    let received_handle = open(&transport, &received, true).await;
    let context = || RequestContext::unbounded().with_capability("blobs");
    let session = call_with_busy_retry(
        &transport,
        context(),
        request(
            2,
            "ydoc.open",
            Some(workspace_handle.clone()),
            json!({ "versionId": "main", "path": "note.md", "contentKind": "richdoc" }),
        ),
    )
    .await
    .expect("workspace live session");
    let session_id = session.result["sessionId"].clone();
    call(
        &transport,
        &workspace_handle,
        20,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": null,
            "sessionId": session_id,
            "updateBase64": base64::engine::general_purpose::STANDARD
                .encode(Ydoc::wire().richdoc_append_paragraph("Workspace body.")),
        }),
    )
    .await;
    let params = json!({
        "expectedLineageClaimId": null,
        "sessionId": session_id,
        "updateBase64": base64::engine::general_purpose::STANDARD
            .encode(Ydoc::wire().richdoc_append_paragraph("Shared guard test.")),
    });
    let received_result = transport
        .call(
            context(),
            request(
                3,
                "ydoc.recordUpdate",
                Some(received_handle.clone()),
                params.clone(),
            ),
        )
        .await;

    call_with_busy_retry(
        &transport,
        context(),
        request(
            4,
            "ydoc.recordUpdate",
            Some(workspace_handle.clone()),
            params,
        ),
    )
    .await
    .expect("ydoc.recordUpdate must still work on a workspace");
    call(
        &transport,
        &workspace_handle,
        5,
        "workspace.close",
        json!({}),
    )
    .await;
    call(
        &transport,
        &received_handle,
        6,
        "workspace.close",
        json!({}),
    )
    .await;
    let error =
        received_result.expect_err("received share must refuse the method before session lookup");
    assert_eq!(error.code, ErrorCode::Forbidden);
    assert_eq!(
        error.message,
        "received shares do not open live document sessions"
    );
}

#[tokio::test]
async fn received_ydoc_put_scene_asset() {
    let scratch = ScratchDir::new().unwrap();
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open(&transport, &scratch, true).await;
    let error = transport
        .call(
            RequestContext::unbounded(),
            request(2, "ydoc.putSceneAsset", Some(handle), json!({})),
        )
        .await
        .expect_err("a received share must refuse an image");
    assert_eq!(error.code, ErrorCode::Forbidden);
}

async fn received_live_application_provision(trusted: bool) {
    let workspace = ScratchDir::new().unwrap();
    let received = ScratchDir::new().unwrap();
    let (service, owner, _ingress) = EngineService::ordinary_live_host(
        serde_json::from_value(json!({
            "ingress": {
                "aggregateBytes": 536_870_912,
                "applicationWorkingReserveBytes": 8_388_608,
                "maxUploads": 2,
                "uploadDeadlineMs": 30_000,
            },
            "maxRegistrations": 4,
            "maxAdoptionBytes": 4_194_304,
            "maxAdoptionEvents": 16,
            "maxApplicationsPerSettlement": 4,
            "ownerOutbox": {"maxPendingBytes": 1_000, "maxPendingAgeMs": 1_000},
        }))
        .unwrap(),
    )
    .unwrap();
    let transport = InProcessTransport::new(service.clone());
    let workspace_handle = open(&transport, &workspace, false).await;
    let received_handle = open(&transport, &received, true).await;
    let host = json!({
        "hostId": "host", "hostEpoch": 1,
        "instanceId": "instance", "connectionId": "connection",
    });
    let provision = async |handle: WorkspaceHandle| {
        if trusted {
            service
                .provision_live_application(
                    owner.handle(),
                    LiveApplicationHostConfig {
                        workspace: handle,
                        namespace: "relay-history".into(),
                        coordinate: serde_json::from_value(host.clone()).unwrap(),
                        max_registrations: 4,
                    },
                )
                .await
        } else {
            let mut context = RequestContext::unbounded();
            context.connection = Some(owner.handle());
            call_with_busy_retry(
                &transport,
                context,
                request(
                    2,
                    "liveApplication.provisionOwner",
                    Some(handle),
                    json!({"relayNamespace": "relay-history", "host": host}),
                ),
            )
            .await
            .map(|response| assert_eq!(response.result["provisioned"], true))
        }
    };
    let received_result = provision(received_handle.clone()).await;
    let workspace_result = provision(workspace_handle.clone()).await;
    call(
        &transport,
        &workspace_handle,
        3,
        "workspace.close",
        json!({}),
    )
    .await;
    call(
        &transport,
        &received_handle,
        4,
        "workspace.close",
        json!({}),
    )
    .await;
    workspace_result.expect("workspace must still provision an owner");
    let error = received_result.expect_err("received share must refuse owner provisioning");
    assert_eq!(error.code, ErrorCode::Forbidden);
    assert_eq!(
        error.message,
        "received shares do not host live applications"
    );
}

#[tokio::test]
async fn received_live_application_provision_owner_dispatch() {
    received_live_application_provision(false).await;
}

#[tokio::test]
async fn received_share_refuses_held_change_reads() {
    let workspace = ScratchDir::new().unwrap();
    let received = ScratchDir::new().unwrap();
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let workspace_handle = open(&transport, &workspace, false).await;
    let received_handle = open(&transport, &received, true).await;
    let params = json!({ "path": "note.md" });
    let owned = call(
        &transport,
        &workspace_handle,
        2,
        "ydoc.heldChange",
        params.clone(),
    )
    .await;
    assert_eq!(owned["change"], Value::Null);
    let error = call_error(&transport, &received_handle, 3, "ydoc.heldChange", params).await;
    assert_eq!(error.code, ErrorCode::Forbidden);
    assert_eq!(error.message, "received shares hold no saves");
    call(
        &transport,
        &workspace_handle,
        4,
        "workspace.close",
        json!({}),
    )
    .await;
    call(
        &transport,
        &received_handle,
        5,
        "workspace.close",
        json!({}),
    )
    .await;
}
