use crate::common;

use common::*;
use dohc_engine_protocol::{
    transport::{InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::{EngineService, root_binding::write_root_binding};
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

const WORKSPACE_ID: &str = "ws-capture-hold";

async fn open(scratch: &ScratchDir) -> (InProcessTransport<EngineService>, WorkspaceHandle) {
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let params =
        json!({ "rootDir": scratch.path().to_string_lossy(), "workspaceId": WORKSPACE_ID });
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(1, "workspace.open", None, params),
    )
    .await
    .expect("open");
    let handle = serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    let params = json!({ "workspaceId": WORKSPACE_ID });
    call(&transport, &handle, 2, "versions.ensureMain", params).await;
    (transport, handle)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_hold_keeps_capture_out_until_release_and_a_write_under_an_ended_hold_refuses() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_file(scratch.path(), "note.txt", b"note");
    let (transport, handle) = open(&scratch).await;
    reconcile_until_settled(&transport, &handle, 10).await;

    let hold = call(&transport, &handle, 11, "capture.hold", json!({})).await["holdId"].clone();
    write_file(scratch.path(), "outside.txt", b"a person's edit");
    let flush = call(&transport, &handle, 12, "capture.flush", json!({}));
    assert!(
        tokio::time::timeout(Duration::from_secs(3), flush)
            .await
            .is_err(),
        "capture ran during the hold"
    );
    let params = json!({ "holdId": hold });
    call(&transport, &handle, 13, "capture.release", params).await;

    std::fs::remove_file(scratch.path().join("note.txt")).expect("remove note");
    let params = json!({
        "versionId": "main", "path": "note.txt", "onlyIfAbsentOnDisk": true,
        "origin": "api", "captureHoldId": hold,
    });
    let refused = call_error(&transport, &handle, 14, "versionedText.delete", params).await;
    assert_eq!(refused.message, "capture-hold-ended");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn history_operation_minted_group_refuses_forged_and_reused_ids() {
    let scratch = ScratchDir::new().unwrap();
    write_root_binding(scratch.path(), TOKEN).unwrap();
    write_file(scratch.path(), "old.md", b"Before.\n");
    let (transport, handle) = open(&scratch).await;
    reconcile_until_settled(&transport, &handle, 100).await;
    let op = "dohc-operation:minted";
    let hold = call(
        &transport,
        &handle,
        101,
        "capture.hold",
        json!({"operationId":op}),
    )
    .await["holdId"]
        .clone();
    std::fs::rename(scratch.path().join("old.md"), scratch.path().join("new.md")).unwrap();
    call_keyed(
        &transport,
        &handle,
        102,
        "versionedText.rename",
        "caller-request",
        json!({"versionId":"main","origin":"api","fromPath":"old.md","toPath":"new.md","captureHoldId":hold}),
    )
    .await;
    call(
        &transport,
        &handle,
        103,
        "capture.release",
        json!({"holdId":hold}),
    )
    .await;
    let forged = call_error(
        &transport,
        &handle,
        104,
        "versionedText.write",
        json!({"versionId":"main","origin":"api","path":"new.md","text":"Forged","correlationId":op}),
    )
    .await;
    assert_eq!(forged.message, "reserved-operation-id");
    let reuse = call_error(
        &transport,
        &handle,
        105,
        "capture.hold",
        json!({"operationId":op}),
    )
    .await;
    assert_eq!(reuse.message, "invalid-input");
    // A caller's request key is permitted but never joins the operation.
    call_keyed(
        &transport,
        &handle,
        106,
        "versionedText.write",
        op,
        json!({"versionId":"main","origin":"api","path":"other.md","text":"Unrelated"}),
    )
    .await;
    let group = call(
        &transport,
        &handle,
        107,
        "history.operations",
        json!({"operationId":op}),
    )
    .await;
    assert_eq!(group["momentCount"], 1, "caller id must not form a group");
    assert!(group.get("moments").is_none());
    let members = call(
        &transport,
        &handle,
        109,
        "history.page",
        json!({"workspaceId":WORKSPACE_ID,"operationId":op}),
    )
    .await;
    assert_eq!(members["moments"][0]["operation"], "rename");
    assert_eq!(members["moments"][0]["beforePath"], "old.md");
    assert!(members["moments"][0].get("beforeText").is_none());
    assert!(members["moments"][0].get("afterText").is_none());
    call(&transport, &handle, 108, "workspace.close", json!({})).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn history_operation_rpc_fence_reconciles_typing_and_uses_envelope_key() {
    let scratch = ScratchDir::new().unwrap();
    write_root_binding(scratch.path(), TOKEN).unwrap();
    write_file(scratch.path(), "old.md", b"Before.\n");
    let (transport, handle) = open(&scratch).await;
    reconcile_until_settled(&transport, &handle, 100).await;
    let op = "dohc-operation:rename";
    let hold = call(
        &transport,
        &handle,
        101,
        "capture.hold",
        json!({"operationId":op}),
    )
    .await["holdId"]
        .clone();
    std::fs::rename(scratch.path().join("old.md"), scratch.path().join("new.md")).unwrap();
    call_keyed(
        &transport,
        &handle,
        102,
        "versionedText.rename",
        "rename",
        json!({"versionId":"main","origin":"api","fromPath":"old.md","toPath":"new.md","captureHoldId":hold}),
    )
    .await;
    call(
        &transport,
        &handle,
        103,
        "capture.release",
        json!({"holdId":hold}),
    )
    .await;
    write_file(scratch.path(), "new.md", b"Later typing.\n");
    assert!(
        call_error(
            &transport,
            &handle,
            104,
            "history.undo",
            json!({"operationId":op})
        )
        .await
        .message
        .contains("idempotency")
    );
    let result = call_keyed(
        &transport,
        &handle,
        105,
        "history.undo",
        "undo",
        json!({"operationId":op}),
    )
    .await;
    assert_eq!(result["materialized"], false);
    wait_for_undo_placement(&transport, &handle, op, "undo").await;
    assert_eq!(result["deduped"], false);
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("old.md")).unwrap(),
        "Later typing.\n"
    );
    assert!(!scratch.path().join("new.md").exists());
    let replay = call_keyed(
        &transport,
        &handle,
        106,
        "history.undo",
        "undo",
        json!({"operationId":op}),
    )
    .await;
    assert_eq!(replay["deduped"], true);
    assert_eq!(replay["momentCount"], result["momentCount"]);
    assert_eq!(
        replay["compensationOperationId"],
        result["compensationOperationId"]
    );
    call(&transport, &handle, 107, "workspace.close", json!({})).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn undo_after_outside_write_at_old_path_refuses_without_stalling_capture() {
    let scratch = ScratchDir::new().unwrap();
    write_root_binding(scratch.path(), TOKEN).unwrap();
    write_file(scratch.path(), "old.md", b"Moved content.\n");
    let (transport, handle) = open(&scratch).await;
    reconcile_until_settled(&transport, &handle, 100).await;
    let operation = "dohc-operation:outside-write";
    let hold = call(
        &transport,
        &handle,
        101,
        "capture.hold",
        json!({"operationId":operation}),
    )
    .await["holdId"]
        .clone();
    std::fs::rename(scratch.path().join("old.md"), scratch.path().join("new.md")).unwrap();
    call_keyed(
        &transport,
        &handle,
        102,
        "versionedText.rename",
        "rename",
        json!({"versionId":"main","origin":"api","fromPath":"old.md","toPath":"new.md","captureHoldId":hold}),
    )
    .await;
    call(
        &transport,
        &handle,
        103,
        "capture.release",
        json!({"holdId":hold}),
    )
    .await;
    write_file(scratch.path(), "old.md", b"Outside content KEEP.\n");

    let started = std::time::Instant::now();
    let page = call(
        &transport,
        &handle,
        104,
        "history.page",
        json!({"workspaceId":WORKSPACE_ID,"operationId":operation}),
    )
    .await;
    println!("History page after outside write: {:?}", started.elapsed());
    assert_eq!(page["moments"].as_array().unwrap().len(), 1);
    let started = std::time::Instant::now();
    let refusal = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        keyed_request(
            105,
            "history.undo",
            Some(handle.clone()),
            "undo-outside-write",
            json!({"operationId":operation}),
        ),
    )
    .await
    .expect_err("the outside file occupies the old path");
    println!(
        "Undo after outside write: {:?} {refusal:?}",
        started.elapsed()
    );
    assert!(refusal.message.contains("old path occupied"), "{refusal:?}");
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("old.md")).unwrap(),
        "Outside content KEEP.\n"
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("new.md")).unwrap(),
        "Moved content.\n"
    );
    call(&transport, &handle, 106, "workspace.close", json!({})).await;
}
