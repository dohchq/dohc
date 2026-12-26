use crate::common::call;
use crate::history_object_page::open;
use dohc_engine_protocol::{transport::InProcessTransport, wire::WorkspaceHandle};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::EngineService;
use serde_json::{Value, json};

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

async fn collect_text_ids(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    mut page: Value,
    limit: usize,
) -> Vec<String> {
    let mut text = Vec::new();
    for _ in 0..1000 {
        for m in page["moments"].as_array().unwrap() {
            assert!(
                m.get("afterText").is_none()
                    && m.get("beforeText").is_none()
                    && m.get("afterBlobSha256").is_none()
            );
            text.push(m["momentId"].as_str().unwrap().to_owned());
        }
        for field in ["protectedMoments", "versionMarkers"] {
            for item in page[field].as_array().unwrap() {
                assert!(item["id"].is_string(), "{field} entry missing id: {item}");
            }
        }
        if page["nextCursor"].is_null() {
            return text;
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
    let text = collect_text_ids(&transport, &handle, first, 1).await;
    assert_eq!(
        text,
        vec![
            "text-7", "text-6", "text-5", "text-4", "text-3", "text-2", "text-1", "text-0"
        ]
    );
    let refreshed = page(&transport, &handle, None, 50).await;
    assert!(refreshed["startCursor"]["textFence"].as_i64().unwrap() > fence.as_i64().unwrap());
    let refreshed = collect_text_ids(&transport, &handle, refreshed, 50).await;
    assert!(refreshed.contains(&"text-20".into()) && refreshed.contains(&"text-21".into()));
    assert!(!refreshed.contains(&"text-7".into()));
}
