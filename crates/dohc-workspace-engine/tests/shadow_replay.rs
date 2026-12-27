use crate::common::{call_with_busy_retry, names_in, open_workspace, request};
use dohc_engine_protocol::{
    error::{ErrorCode, WireError},
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::Response,
};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::EngineService;
use serde_json::{Value, json};
use std::sync::Arc;

fn open_params(scratch: &ScratchDir) -> Value {
    json!({ "rootDir": scratch.path().to_string_lossy(), "workspaceId": "ws-shadow" })
}

#[tokio::test]
async fn an_engine_db_copied_to_another_root_is_refused() {
    let source = ScratchDir::new().expect("source");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, 1, open_params(&source)).await;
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
    let error = open_root(&transport, &unbound, 3)
        .await
        .expect_err("a copied database under an unbound root must be refused");
    assert_eq!(error.message, "engine database is bound to another root");

    let other = ScratchDir::new().expect("other root");
    let other_handle = open_workspace(&transport, 4, open_params(&other)).await;
    transport
        .call(
            RequestContext::unbounded(),
            request(5, "workspace.close", Some(other_handle), json!({})),
        )
        .await
        .expect("close other");
    copy_store_snapshot(&source_db, &engine_db_path(&other).expect("other db"));
    let error = open_root(&transport, &other, 6)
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

async fn open_root(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    request_id: u64,
) -> Result<Response, WireError> {
    call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(request_id, "workspace.open", None, open_params(scratch)),
    )
    .await
}

/// A fresh root whose binding is malformed refuses with the binding's
/// cause, both times, and leaves no engine.db behind to turn the second
/// open into a mismatch.
#[tokio::test]
async fn a_fresh_root_with_a_malformed_binding_refuses_twice_and_keeps_no_store() {
    let scratch = ScratchDir::new().expect("scratch");
    let engine = scratch.join(".dohc/engine");
    std::fs::create_dir_all(&engine).expect("engine dir");
    std::fs::write(engine.join("ROOT_BINDING"), "0123456789").expect("planted");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));

    for id in [1, 2] {
        let error = open_root(&transport, &scratch, id)
            .await
            .expect_err("open must be refused");
        assert_eq!(error.code, ErrorCode::InvalidParams);
        assert_eq!(error.message, "workspace root binding is malformed");
        assert_eq!(
            if engine.exists() {
                names_in(&engine)
            } else {
                Vec::new()
            },
            vec!["ROOT_BINDING".to_owned(), "ROOT_BINDING.lock".to_owned()]
        );
        assert_eq!(
            std::fs::read(engine.join("ROOT_BINDING")).expect("marker"),
            b"0123456789"
        );
        assert_eq!(
            std::fs::metadata(engine.join("ROOT_BINDING.lock"))
                .expect("lock anchor")
                .len(),
            0
        );
    }
}
