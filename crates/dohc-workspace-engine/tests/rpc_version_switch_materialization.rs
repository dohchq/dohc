use crate::common;

use common::*;
use dohc_engine_protocol::{
    transport::{InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::EngineService;
use serde_json::json;
use std::sync::Arc;

async fn fixture(
    name: &str,
) -> (
    ScratchDir,
    InProcessTransport<EngineService>,
    WorkspaceHandle,
    String,
) {
    let scratch = ScratchDir::new().expect("scratch");
    let workspace_id = format!("ws-switch-{name}");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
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
    let handle = serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    (scratch, transport, handle, workspace_id)
}

async fn create_feature(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    workspace_id: &str,
) -> String {
    call(
        transport,
        handle,
        id,
        "versions.createNamed",
        json!({
            "workspaceId": workspace_id,
            "name": format!("feature-{id}"),
            "fromVersionId": "main",
        }),
    )
    .await["id"]
        .as_str()
        .expect("feature id")
        .to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn version_fork_replays_pending_secret_write_before_capture_scan() {
    let (scratch, transport, handle, workspace_id) = fixture("pending-secret-before-fork").await;
    call(
        &transport,
        &handle,
        2,
        "versions.ensureMain",
        json!({ "workspaceId": workspace_id }),
    )
    .await;
    call(
        &transport,
        &handle,
        3,
        "secrets.write",
        json!({
            "workspaceId": workspace_id,
            "versionId": "main",
            "path": ".env",
            "text": "MODE=old\n",
            "origin": "api",
            "momentId": "pending-before-fork-old",
        }),
    )
    .await;
    std::fs::write(scratch.path().join(".env"), "MODE=old\n").expect("seed old disk secret");
    call(&transport, &handle, 4, "capture.flush", json!({})).await;

    call(
        &transport,
        &handle,
        5,
        "secrets.write",
        json!({
            "workspaceId": workspace_id,
            "versionId": "main",
            "path": ".env",
            "text": "MODE=new\n",
            "origin": "api",
            "momentId": "pending-before-fork-new",
        }),
    )
    .await;
    let connection =
        rusqlite::Connection::open(scratch.path().join(".dohc/engine/engine.db")).expect("sqlite");
    let status: String = connection
        .query_row(
            "SELECT status FROM materialization_jobs WHERE job_id = ?1",
            ["secret-mat_pending-before-fork-new"],
            |row| row.get(0),
        )
        .expect("pending secret job");
    assert_eq!(status, "pending", "the regression requires stale disk");
    drop(connection);

    create_feature(&transport, &handle, 6, &workspace_id).await;

    assert_eq!(
        std::fs::read_to_string(scratch.path().join(".env")).expect("replayed disk secret"),
        "MODE=new\n"
    );
    let materialized = call(
        &transport,
        &handle,
        7,
        "secrets.materialize",
        json!({ "versionId": "main", "path": ".env" }),
    )
    .await;
    assert_eq!(
        materialized["text"], "MODE=new\n",
        "the stale scan must not roll back the committed API head"
    );
}
