use crate::common;

use common::*;
use dohc_engine_protocol::{
    transport::{InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::{EngineService, root_binding::write_root_binding};
use serde_json::{Value, json};
use std::sync::Arc;

async fn open(scratch: &ScratchDir) -> (InProcessTransport<EngineService>, WorkspaceHandle) {
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({"rootDir": scratch.path().to_string_lossy(), "workspaceId": "history-object"}),
        ),
    )
    .await
    .expect("open");
    let handle = serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    (transport, handle)
}

async fn seed(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    index: u64,
    at: i64,
) {
    call(transport, handle, 100+index, "versionedText.write", json!({"versionId":"main","path":format!("{index}.md"),"text":"body must stay out of pages","origin":"api","momentId":format!("text-{index}"),"nowMs":at})).await;
}
async fn page(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    cursor: Option<Value>,
    limit: usize,
) -> Value {
    let mut params = json!({"workspaceId":"history-object","limit":limit});
    if let Some(cursor) = cursor {
        params["cursor"] = cursor;
    }
    call(transport, handle, 1000, "history.page", params).await
}
async fn collect(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    first: Value,
    limit: usize,
) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut page = first;
    let (mut text, mut protected, mut markers) = (Vec::new(), Vec::new(), Vec::new());
    for _ in 0..1000 {
        for m in page["moments"].as_array().unwrap() {
            assert!(
                m.get("afterText").is_none()
                    && m.get("beforeText").is_none()
                    && m.get("afterBlobSha256").is_none()
            );
            text.push(m["momentId"].as_str().unwrap().to_owned());
        }
        for m in page["protectedMoments"].as_array().unwrap() {
            protected.push(m["id"].as_str().unwrap().to_owned());
        }
        for v in page["versionMarkers"].as_array().unwrap() {
            markers.push(v["id"].as_str().unwrap().to_owned());
        }
        if page["nextCursor"].is_null() {
            return (text, protected, markers);
        }
        let cursor = page["nextCursor"].clone();
        page = self::page(transport, handle, Some(cursor), limit).await;
    }
    panic!("history failed to progress");
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn fenced_pages_do_not_repeat_or_skip_under_concurrent_writes_and_tip_rollback() {
    let scratch = ScratchDir::new().unwrap();
    let (transport, handle) = open(&scratch).await;
    for i in 0..8 {
        seed(&transport, &handle, i, 100 + i as i64 / 2).await;
    }
    let first = page(&transport, &handle, None, 1).await;
    assert_eq!(first["moments"][0]["momentId"], "text-7");
    let fence = first["startCursor"]["textFence"].clone();
    call(
        &transport,
        &handle,
        50,
        "versionedText.rollback",
        json!({"versionId":"main","path":"7.md","mutationMomentId":"text-7","origin":"restore"}),
    )
    .await;
    tokio::join!(
        seed(&transport, &handle, 20, 10000),
        seed(&transport, &handle, 21, 99)
    );
    let (text, _, _) = collect(&transport, &handle, first, 1).await;
    assert_eq!(
        text,
        vec![
            "text-7", "text-6", "text-5", "text-4", "text-3", "text-2", "text-1", "text-0"
        ]
    );
    let refreshed = page(&transport, &handle, None, 50).await;
    assert!(refreshed["startCursor"]["textFence"].as_i64().unwrap() > fence.as_i64().unwrap());
    let refreshed = collect(&transport, &handle, refreshed, 50).await.0;
    assert!(refreshed.contains(&"text-20".into()) && refreshed.contains(&"text-21".into()));
    assert!(!refreshed.contains(&"text-7".into()));
}

#[test]
fn history_migration_provides_the_time_index() {
    let scratch = ScratchDir::new().unwrap();
    let store = dohc_engine_storage::EngineStore::open(
        &dohc_engine_testkit::engine_db_path(&scratch).unwrap(),
        1,
    )
    .unwrap();
    let plan:String=store.read_with(|conn|conn.query_row("EXPLAIN QUERY PLAN SELECT moment_id FROM moments INDEXED BY idx_moments_history_time WHERE workspace_id='ws' AND version_id='main' AND moment_order<=100 AND (recorded_at_ms,moment_order)<(100,10) ORDER BY recorded_at_ms DESC,moment_order DESC LIMIT 51",[],|r|r.get(3))).unwrap();
    assert!(plan.contains("idx_moments_history_time"), "{plan}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn history_rejects_cursors_from_another_workspace_engine_version_or_object() {
    let scratch = ScratchDir::new().unwrap();
    let (transport, handle) = open(&scratch).await;
    seed(&transport, &handle, 0, 100).await;
    let first = page(&transport, &handle, None, 1).await;
    for (field, value) in [
        ("workspaceId", "other-workspace"),
        ("engineUuid", "other-engine"),
        ("versionId", "other-version"),
        ("objectId", "other-object"),
        ("pathPrefix", "other-folder"),
    ] {
        let mut cursor = first["startCursor"].clone();
        cursor[field] = json!(value);
        let error = call_error(
            &transport,
            &handle,
            2000,
            "history.page",
            json!({"workspaceId":"history-object","limit":1,"cursor":cursor}),
        )
        .await;
        assert_eq!(
            error.code,
            dohc_engine_protocol::error::ErrorCode::InvalidParams,
            "{field}: {error:?}"
        );
        assert_eq!(error.message, "invalid-input", "{field}: {error:?}");
    }
}
