use crate::common;

use common::*;
use dohc_engine_protocol::{transport::InProcessTransport, wire::WorkspaceHandle};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::{EngineService, root_binding::write_root_binding};
use serde_json::json;
use std::sync::Arc;

async fn open_workspace(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    id: u64,
    workspace_id: &str,
) -> WorkspaceHandle {
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    common::open_workspace(
        transport,
        id,
        json!({"rootDir": scratch.path().to_string_lossy(), "workspaceId": workspace_id}),
    )
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn query_page_returns_ranked_snippets_from_the_active_version() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let workspace_id = "ws-search-page-active";
    let handle = open_workspace(&transport, &scratch, 1, workspace_id).await;
    write_text(
        &transport,
        &handle,
        2,
        "main",
        "notes/main.md",
        "first line\nprefix NEEDLE suffix\n",
    )
    .await;
    let feature = call(
        &transport,
        &handle,
        3,
        "versions.createNamed",
        json!({
            "workspaceId": workspace_id,
            "name": "feature",
            "fromVersionId": "main",
        }),
    )
    .await;
    let feature_id = feature["id"].as_str().expect("feature id");
    write_text(
        &transport,
        &handle,
        4,
        feature_id,
        "notes/feature.md",
        "active version needle",
    )
    .await;

    let before_switch = call(
        &transport,
        &handle,
        5,
        "search.queryPage",
        json!({ "query": "needle", "limit": 50 }),
    )
    .await;
    assert_eq!(before_switch["versionId"], "main");
    assert!(
        before_switch["results"]
            .as_array()
            .expect("results")
            .iter()
            .all(|row| row["path"] != "notes/feature.md")
    );

    call(
        &transport,
        &handle,
        6,
        "versions.setActive",
        json!({ "workspaceId": workspace_id, "versionId": feature_id }),
    )
    .await;
    let active = call(
        &transport,
        &handle,
        7,
        "search.queryPage",
        json!({ "query": "needle", "limit": 50 }),
    )
    .await;
    assert_eq!(active["versionId"], feature_id);
    let results = active["results"].as_array().expect("results");
    let feature_hit = results
        .iter()
        .find(|row| row["path"] == "notes/feature.md")
        .expect("feature hit");
    assert_eq!(feature_hit["surface"], "file");
    assert_eq!(feature_hit["title"], "notes/feature.md");
    assert_eq!(feature_hit["line"], 1);
    assert_eq!(feature_hit["preview"], "active version needle");
    assert_eq!(feature_hit["matchStart"], 15);
    assert_eq!(feature_hit["matchEnd"], 21);
    assert!(active["nextCursor"].is_null());

    call(
        &transport,
        &handle,
        8,
        "chats.channels.ensureGeneral",
        json!({ "nowMs": 100 }),
    )
    .await;
    call(
        &transport,
        &handle,
        9,
        "chats.threads.start",
        json!({
            "channelId": "channel-general",
            "threadId": "projection-thread",
            "messageId": "projection-message",
            "authorKind": "human",
            "authorDisplayName": "Alice",
            "body": "projection sentinel\nrest",
            "nowMs": 101,
        }),
    )
    .await;
    let chat = call(
        &transport,
        &handle,
        10,
        "search.queryPage",
        json!({ "query": "projection sentinel", "limit": 50 }),
    )
    .await;
    let chat_results = chat["results"].as_array().expect("chat results");
    assert_eq!(chat_results.len(), 1);
    assert_eq!(chat_results[0]["surface"], "chat");
    assert_eq!(chat_results[0]["threadId"], "projection-thread");
    assert_eq!(chat_results[0]["line"], 7);
    assert_eq!(chat_results[0]["preview"], "projection sentinel");
    assert!(
        chat_results[0]["path"]
            .as_str()
            .expect("projection path")
            .starts_with(".dohc/chats/v1-")
    );
}
