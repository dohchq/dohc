// Startup configuration has no protocol reader caller.
use super::*;
use dohc_engine_protocol::transport::{EngineService as _, RequestContext};
use dohc_engine_protocol::wire::Request;
use serde_json::json;

async fn open_unchanged_notes(root: &std::path::Path) {
    let service = EngineService::new();
    service.configure_reader(dohc_engine_reader::Config {
        node: root.join("absent-node"),
        bundle: root.join("absent-bundle"),
        manifest: root.join("absent-manifest"),
    });
    let request = |id, method: &str, workspace, params| Request {
        id,
        method: method.into(),
        workspace,
        params,
        deadline_ms: None,
        idempotency_key: None,
        progress: false,
    };
    let opened = service
        .call(
            RequestContext::unbounded(),
            request(
                1,
                "workspace.open",
                None,
                json!({"rootDir": root, "workspaceId": "w"}),
            ),
        )
        .await
        .unwrap();
    let workspace: dohc_engine_protocol::wire::WorkspaceHandle =
        serde_json::from_value(opened.response.result["workspace"].clone()).unwrap();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
    loop {
        let status = service
            .call(
                RequestContext::unbounded(),
                request(2, "watcher.status", Some(workspace.clone()), json!({})),
            )
            .await
            .unwrap();
        if status.response.result["phase"] == "ready" {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "initial capture never completed: {:?}",
            status.response.result
        );
        tokio::task::yield_now().await;
    }
    assert_eq!(
        service.reader.get().unwrap().dispatch_count(),
        0,
        "full workspace open must stay lazy"
    );
    service
        .call(
            RequestContext::unbounded(),
            request(3, "workspace.close", Some(workspace), json!({})),
        )
        .await
        .unwrap();
    assert_eq!(service.reader.get().unwrap().dispatch_count(), 0);
    println!("OPEN_DISPATCHES 0");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "new-process helper for opening_200_reader_documents"]
async fn opening_child() {
    open_unchanged_notes(std::path::Path::new(
        &std::env::var_os("DOHC_READER_OPEN_ROOT").unwrap(),
    ))
    .await;
}

#[tokio::test]
#[ignore = "requires DOHC_ENGINE_READER_CONFIG from the staged packaged/image layout"]
async fn staged_reader_starts_from_engine_configuration() {
    use dohc_engine_reader::{Config, Document, Method, Outcome, RefusalReason, Request};
    let config: Config =
        serde_json::from_str(&std::env::var("DOHC_ENGINE_READER_CONFIG").unwrap()).unwrap();
    let service = EngineService::new();
    service.configure_reader(config);
    let reader = service.reader.get().unwrap();
    let result = reader
        .request(Request {
            method: Method::Construct,
            document: Document {
                workspace_id: "w".into(),
                main_version_id: "main".into(),
                object_id: "fixture".into(),
                lineage_claim_id: "l".into(),
            },
            current_path: "note.md".into(),
            source: vec![255],
            checkpoint: vec![0, 0],
        })
        .await;
    assert!(
        matches!(
            result,
            Ok(Outcome::Refused {
                reason: RefusalReason::InvalidSource,
                ..
            })
        ),
        "{result:?}"
    );
}
