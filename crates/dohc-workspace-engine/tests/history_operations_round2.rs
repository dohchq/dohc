use crate::common::*;
use crate::history_operations_round3::{Moves, OP, WS, fixture};
use dohc_engine_protocol::transport::RequestContext;
use serde_json::{Value, json};
use std::{collections::HashSet, time::Instant};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "5000-member end-to-end measurement runs separately under the build budget"]
async fn history_operation_5000_member_undo_rpc_budget() {
    let n = 5000;
    let (scratch, transport, handle) = fixture(n, Moves::Folder).await;
    let start = Instant::now();
    let result = call_keyed(
        &transport,
        &handle,
        20,
        "history.undo",
        "undo",
        json!({"operationId":OP}),
    )
    .await;
    println!(
        "{n}-member Undo RPC request-to-result: {:.3} ms",
        start.elapsed().as_secs_f64() * 1000.0
    );
    let bytes = serde_json::to_vec(&result).unwrap().len();
    println!("{n}-member Undo summary: {bytes} bytes");
    assert!(bytes < 16 * 1024, "committed Undo response must be bounded");
    assert_eq!(result["momentCount"], n);
    assert_eq!(result["materialized"], false);
    wait_for_undo_placement(&transport, &handle, OP, "undo").await;
    assert!(result.get("moments").is_none());
    let compensation = result["compensationOperationId"].as_str().unwrap();
    let refused = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        keyed_request(
            24,
            "history.undo",
            Some(handle.clone()),
            "undo-the-undo",
            json!({"operationId":compensation}),
        ),
    )
    .await
    .unwrap_err();
    assert_eq!(refused.message, "invalid-input");

    let mut cursor: Option<Value> = None;
    let mut seen = HashSet::new();
    loop {
        let mut params = json!({"workspaceId":WS,"operationId":compensation,"limit":50});
        if let Some(c) = cursor {
            params["cursor"] = c;
        }
        let page = call(&transport, &handle, 21, "history.page", params).await;
        assert!(serde_json::to_vec(&page).unwrap().len() < 300 * 1024);
        assert!(page["protectedMoments"].as_array().unwrap().is_empty());
        assert!(page["versionMarkers"].as_array().unwrap().is_empty());
        for m in page["moments"].as_array().unwrap() {
            assert_eq!(m["metadataCorrelationId"], compensation);
            assert!(m["beforePath"].as_str().unwrap().starts_with("moved/"));
            assert!(scratch.path().join(m["path"].as_str().unwrap()).is_file());
            assert!(seen.insert(m["momentId"].as_str().unwrap().to_owned()));
        }
        if seen.len() == page["moments"].as_array().unwrap().len() && !page["nextCursor"].is_null()
        {
            let error = call_error(
                &transport,
                &handle,
                25,
                "history.page",
                json!({"workspaceId":WS,"operationId":OP,"cursor":page["nextCursor"]}),
            )
            .await;
            assert_eq!(error.message, "invalid-input");
        }
        cursor = page.get("nextCursor").filter(|c| !c.is_null()).cloned();
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(seen.len(), n);
    assert!(scratch.path().join("moved").is_dir());
    assert_eq!(
        std::fs::read_dir(scratch.path().join("moved"))
            .unwrap()
            .count(),
        0,
        "undo should leave the moved directory empty"
    );
    let replay = call_keyed(
        &transport,
        &handle,
        22,
        "history.undo",
        "undo",
        json!({"operationId":OP}),
    )
    .await;
    assert_eq!(replay["deduped"], true);
    assert_eq!(replay["compensationOperationId"], compensation);
    assert_eq!(replay["momentCount"], n);
    call(&transport, &handle, 23, "workspace.close", json!({})).await;
}
