//! Helpers shared by the RPC integration tests.
#![allow(dead_code)]

use dohc_engine_protocol::{
    error::WireError,
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::{Request, WorkspaceHandle},
};
use dohc_workspace_engine::EngineService;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

pub mod http;
pub mod secrets;
pub mod ydoc;

pub const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

/// Retry only a transaction's busy refusal; other errors retain their meaning.
/// Test hosts may be loaded, so allow a minute with the client's 100–1000 ms ladder.
pub async fn retry_engine_store_busy<T, F>(mut operation: impl FnMut() -> F) -> Result<T, WireError>
where
    F: std::future::Future<Output = Result<T, WireError>>,
{
    let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
    let mut delay = Duration::from_millis(100);
    loop {
        match operation().await {
            Err(error)
                if error.code == dohc_engine_protocol::error::ErrorCode::Overloaded
                    && error.message == "engine-store-busy" =>
            {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    return Err(error);
                }
                tokio::time::sleep(delay.min(remaining)).await;
                if tokio::time::Instant::now() >= deadline {
                    return Err(error);
                }
                delay = (delay * 2).min(Duration::from_secs(1));
            }
            result => return result,
        }
    }
}

pub async fn call_with_busy_retry<S: dohc_engine_protocol::transport::EngineService>(
    transport: &InProcessTransport<S>,
    context: RequestContext,
    input: Request,
) -> Result<dohc_engine_protocol::wire::Response, WireError> {
    retry_engine_store_busy(|| transport.call(context.clone(), input.clone())).await
}

pub async fn pull_batch<S: dohc_engine_protocol::transport::EngineService>(
    transport: &InProcessTransport<S>,
    context: RequestContext,
    mut input: Request,
) -> Result<dohc_engine_protocol::wire::Response, WireError> {
    input.method = "sync.fetchPull".into();
    let fetched = call_with_busy_retry(transport, context.clone(), input.clone()).await?;
    input.method = "sync.applyPull".into();
    input.params["pageToken"] = fetched.result["pageToken"].clone();
    transport.call(context, input).await
}

pub async fn service_call_with_busy_retry(
    service: &EngineService,
    context: RequestContext,
    input: Request,
) -> Result<dohc_engine_protocol::transport::ServiceResponse, WireError> {
    retry_engine_store_busy(|| {
        dohc_engine_protocol::transport::EngineService::call(
            service,
            context.clone(),
            input.clone(),
        )
    })
    .await
}

pub fn request(
    id: u64,
    method: &str,
    workspace: Option<WorkspaceHandle>,
    params: Value,
) -> Request {
    Request {
        id,
        method: method.to_owned(),
        workspace,
        deadline_ms: None,
        idempotency_key: None,
        progress: false,
        params,
    }
}

/// A request whose envelope carries the retry key `key`.
pub fn keyed_request(
    id: u64,
    method: &str,
    workspace: Option<WorkspaceHandle>,
    key: &str,
    params: Value,
) -> Request {
    Request {
        idempotency_key: Some(key.to_owned()),
        ..request(id, method, workspace, params)
    }
}

pub async fn open_workspace(
    transport: &InProcessTransport<EngineService>,
    id: u64,
    params: Value,
) -> WorkspaceHandle {
    let opened = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(id, "workspace.open", None, params),
    )
    .await
    .unwrap_or_else(|error| panic!("workspace.open request {id} failed: {error:?}"));
    serde_json::from_value(opened.result["workspace"].clone()).expect("workspace handle")
}

pub async fn wait_until_capture_ready(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    mut id: u64,
    timeout: Duration,
) -> u64 {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let status = call_with_busy_retry(
            transport,
            RequestContext::unbounded(),
            request(id, "watcher.status", Some(handle.clone()), json!({})),
        )
        .await
        .expect("watcher.status");
        if status.result["phase"] == json!("ready") {
            return id;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "startup capture never became ready: {}",
            status.result
        );
        id += 1;
        tokio::task::yield_now().await;
    }
}

pub async fn write_text(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    version_id: &str,
    path: &str,
    text: &str,
) {
    call_keyed(
        transport,
        handle,
        id,
        "versionedText.write",
        &format!("write-{id}"),
        json!({
            "versionId": version_id,
            "path": path,
            "text": text,
            "origin": "api",
        }),
    )
    .await;
}

pub async fn call(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    method: &str,
    params: Value,
) -> Value {
    let result = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(id, method, Some(handle.clone()), params),
    )
    .await
    .unwrap_or_else(|error| panic!("{method} request {id} failed: {error:?}"))
    .result;
    assert!(
        !names_files(&result),
        "{method} request {id} left files: {result}"
    );
    result
}

/// Whether a version change answered with files it could not write.
pub fn names_files(result: &Value) -> bool {
    result.get("blocked").is_some() || result.get("unwritten").is_some()
}

pub async fn call_keyed<S: dohc_engine_protocol::transport::EngineService>(
    transport: &InProcessTransport<S>,
    handle: &WorkspaceHandle,
    id: u64,
    method: &str,
    key: &str,
    params: Value,
) -> Value {
    call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        keyed_request(id, method, Some(handle.clone()), key, params),
    )
    .await
    .unwrap_or_else(|error| panic!("{method} request {id} failed: {error:?}"))
    .result
}

pub async fn call_error(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: u64,
    method: &str,
    params: Value,
) -> WireError {
    match call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(id, method, Some(handle.clone()), params),
    )
    .await
    {
        Ok(response) => panic!("{method} request {id} unexpectedly succeeded: {response:?}"),
        Err(error) => error,
    }
}

pub fn names_in(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder)
        .expect("folder")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

pub fn write_file(root: &Path, path: &str, bytes: &[u8]) {
    let absolute = root.join(path);
    if let Some(parent) = absolute.parent() {
        std::fs::create_dir_all(parent).expect("create parent");
    }
    std::fs::write(absolute, bytes).expect("write file");
}

/// Force a full capture scan, then flush until the driver reports the scan
/// settled. Request ids start high so they cannot collide with the test's.
pub async fn reconcile_until_settled(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id_base: u64,
) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let mut id = id_base.saturating_add(1_000_000);
    let mut settled = call(transport, handle, id, "capture.reconcile", json!({})).await["settled"]
        .as_bool()
        .expect("capture.reconcile settled flag");
    while !settled {
        assert!(
            tokio::time::Instant::now() < deadline,
            "forced capture scan never settled"
        );
        id += 1;
        settled = call(transport, handle, id, "capture.flush", json!({})).await["settled"]
            .as_bool()
            .expect("capture.flush settled flag");
    }
}

/// Wait on the durable placement outcome, independently of Undo's committed reply.
pub async fn wait_for_undo_placement(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    operation: &str,
    key: &str,
) -> Value {
    tokio::time::timeout(Duration::from_secs(600), async {
        loop {
            let result = call_keyed(
                transport,
                handle,
                900,
                "history.undo",
                key,
                json!({"operationId":operation}),
            )
            .await;
            if result["materialized"] == true {
                return result;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("Undo placement must finish")
}

/// Make `link` a link to the folder `target`: a junction on Windows, which
/// needs no elevation.
pub fn link_folder(link: &Path, target: &Path) {
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(link)
            .arg(target)
            .status()
            .expect("spawn mklink /J");
        assert!(status.success(), "junction");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("symlink");
}
