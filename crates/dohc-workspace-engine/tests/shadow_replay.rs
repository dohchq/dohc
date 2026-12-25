use crate::common;
use common::call_with_busy_retry;
use dohc_engine_protocol::{
    error::ErrorCode,
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::{Request, WorkspaceHandle},
};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::EngineService;
use serde_json::{Value, json};
use std::sync::Arc;

fn request(id: u64, method: &str, workspace: Option<WorkspaceHandle>, params: Value) -> Request {
    Request {
        id,
        method: method.to_owned(),
        workspace,
        deadline_ms: None,
        idempotency_key: Some(format!("shadow-{id}")),
        progress: false,
        params,
    }
}

fn root_string(scratch: &ScratchDir) -> String {
    scratch.path().to_string_lossy().into_owned()
}

async fn open_bound_root(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    request_id: u64,
) -> WorkspaceHandle {
    let opened = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            request_id,
            "workspace.open",
            None,
            json!({ "rootDir": root_string(scratch), "workspaceId": "ws-shadow" }),
        ),
    )
    .await
    .expect("workspace open");
    serde_json::from_value(opened.result["workspace"].clone()).expect("workspace handle")
}

#[tokio::test]
async fn an_engine_db_copied_to_another_root_is_refused() {
    let source = ScratchDir::new().expect("source");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_bound_root(&transport, &source, 1).await;
    transport
        .call(
            RequestContext::unbounded(),
            request(2, "workspace.close", Some(handle), json!({})),
        )
        .await
        .expect("close source");
    let source_db = engine_db_path(&source).expect("source db");

    let unbound = ScratchDir::new().expect("unbound root");
    copy_store_snapshot(&source_db, &engine_db_path(&unbound).expect("unbound db"));
    let error = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            3,
            "workspace.open",
            None,
            json!({ "rootDir": root_string(&unbound), "workspaceId": "ws-shadow" }),
        ),
    )
    .await
    .expect_err("a copied database under an unbound root must be refused");
    assert_eq!(error.message, "engine database is bound to another root");

    let other = ScratchDir::new().expect("other root");
    let other_handle = open_bound_root(&transport, &other, 4).await;
    transport
        .call(
            RequestContext::unbounded(),
            request(5, "workspace.close", Some(other_handle), json!({})),
        )
        .await
        .expect("close other");
    copy_store_snapshot(&source_db, &engine_db_path(&other).expect("other db"));
    let error = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            6,
            "workspace.open",
            None,
            json!({ "rootDir": root_string(&other), "workspaceId": "ws-shadow" }),
        ),
    )
    .await
    .expect_err("a copied database under another root's binding must be refused");
    assert_eq!(error.message, "engine database is bound to another root");
}

fn copy_store_snapshot(source: &std::path::Path, destination: &std::path::Path) {
    // A closed store can retain committed WAL frames; copy those too.
    for path in [
        destination.to_path_buf(),
        destination.with_extension("db-wal"),
        destination.with_extension("db-shm"),
    ] {
        if path.exists() {
            std::fs::remove_file(path).expect("remove prior test store");
        }
    }
    let connection = rusqlite::Connection::open(source).expect("open source snapshot");
    connection
        .execute(
            "VACUUM INTO ?1",
            [destination.to_str().expect("snapshot path")],
        )
        .expect("copy all committed state");
}

async fn open_error(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    request_id: u64,
    read_only: bool,
) -> dohc_engine_protocol::error::WireError {
    call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            request_id,
            "workspace.open",
            None,
            json!({
                "rootDir": root_string(scratch),
                "workspaceId": "ws-shadow",
                "skipStartupMaintenance": read_only,
            }),
        ),
    )
    .await
    .expect_err("open must be refused")
}

fn engine_files(scratch: &ScratchDir) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(scratch.join(".dohc/engine"))
        .map(|entries| {
            entries
                .map(|entry| {
                    entry
                        .expect("entry")
                        .file_name()
                        .to_string_lossy()
                        .into_owned()
                })
                .collect()
        })
        .unwrap_or_default();
    names.sort();
    names
}

/// A fresh root whose binding is malformed refuses with the binding's
/// cause, both times, and leaves no engine.db behind to turn the second
/// open into a mismatch.
/// A refused open leaves no engine store behind.
#[tokio::test]
async fn a_fresh_root_with_a_malformed_binding_refuses_twice_and_keeps_no_store() {
    let scratch = ScratchDir::new().expect("scratch");
    std::fs::create_dir_all(scratch.join(".dohc/engine")).expect("engine dir");
    std::fs::write(scratch.join(".dohc/engine/ROOT_BINDING"), "0123456789").expect("planted");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));

    for id in [1, 2] {
        let error = open_error(&transport, &scratch, id, false).await;
        assert_eq!(error.code, ErrorCode::InvalidParams);
        assert_eq!(error.message, "workspace root binding is malformed");
        assert_eq!(
            engine_files(&scratch),
            vec!["ROOT_BINDING".to_owned(), "ROOT_BINDING.lock".to_owned()]
        );
        assert_eq!(
            std::fs::read(scratch.join(".dohc/engine/ROOT_BINDING")).expect("marker"),
            b"0123456789"
        );
        assert_eq!(
            std::fs::metadata(scratch.join(".dohc/engine/ROOT_BINDING.lock"))
                .expect("lock anchor")
                .len(),
            0
        );
    }
}
