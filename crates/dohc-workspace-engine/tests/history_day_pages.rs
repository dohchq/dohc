use crate::common;

use common::*;
use dohc_engine_protocol::{ErrorCode, transport::InProcessTransport};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::{EngineService, root_binding::write_root_binding};
use serde_json::{Value, json};
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn day_pages_report_each_main_page_once_with_its_sizes_and_authors() {
    let scratch = ScratchDir::new().unwrap();
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = common::open_workspace(
        &transport,
        1,
        json!({"rootDir": scratch.path().to_string_lossy(), "workspaceId": "day"}),
    )
    .await;
    let alice = json!({"kind":"human","humanId":"alice"});
    let agent = json!({"kind":"agent","agentId":"helper","onBehalfOf":"alice"});
    let mut id = 10;
    let mut write = async |path: &str, text: String, author: &Value, at: i64| {
        id += 1;
        call(&transport, &handle, id, "versionedText.write", json!({"versionId":"main","path":path,"text":text,"origin":"api","author":author,"nowMs":at})).await;
    };
    write("grown.md", "a".repeat(100), &alice, 100).await;
    write("grown.md", "a".repeat(300), &alice, 1_000).await;
    write("grown.md", "a".repeat(500), &alice, 2_000).await;
    write("by-agent.md", "b".repeat(400), &agent, 1_500).await;
    write("mixed.md", "c".repeat(10), &alice, 1_100).await;
    write("mixed.md", "c".repeat(20), &agent, 1_200).await;
    write("later.md", "d".repeat(400), &alice, 9_000).await;
    write("notes.txt", "e".repeat(400), &alice, 1_000).await;
    write("gone.md", "f".repeat(50), &alice, 100).await;
    call(
        &transport,
        &handle,
        90,
        "versionedText.delete",
        json!({"versionId":"main","path":"gone.md","origin":"api","author":alice,"nowMs":3_000}),
    )
    .await;

    let day = call(
        &transport,
        &handle,
        91,
        "history.dayPages",
        json!({"startMs": 1_000, "endMs": 5_000}),
    )
    .await;
    let mut pages = day["pages"].as_array().unwrap().clone();
    pages.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    let summary = pages
        .iter()
        .map(|page| {
            (
                page["path"].as_str().unwrap().to_owned(),
                page["beforeByteLength"].clone(),
                page["afterByteLength"].clone(),
                page["authors"].clone(),
            )
        })
        .collect::<Vec<_>>();
    assert_eq!(
        summary,
        vec![
            ("by-agent.md".into(), json!(0), json!(400), json!([[agent]])),
            ("gone.md".into(), json!(50), Value::Null, json!([[alice]])),
            ("grown.md".into(), json!(100), json!(500), json!([[alice]])),
            (
                "mixed.md".into(),
                json!(0),
                json!(20),
                json!([[alice], [agent]])
            ),
        ]
    );
    assert!(pages.iter().all(|page| page["objectId"].is_string()));

    let refused = call_error(
        &transport,
        &handle,
        92,
        "history.dayPages",
        json!({"startMs": 0, "endMs": 27 * 3_600_000}),
    )
    .await;
    assert_eq!(refused.code, ErrorCode::InvalidParams);
    assert_eq!(
        refused.message, "invalid-input",
        "a window over 26 hours is refused"
    );
}
