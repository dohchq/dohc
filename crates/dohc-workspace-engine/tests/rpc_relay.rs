use crate::common;

#[path = "rpc_relay/artifact_recovery.rs"]
mod artifact_recovery;
#[path = "rpc_relay/folder_case.rs"]
mod folder_case;
#[path = "rpc_relay/joined_notes.rs"]
mod joined_notes;
#[path = "rpc_relay/large_files.rs"]
mod large_files;
#[path = "rpc_relay/offline_typing.rs"]
mod offline_typing;
#[path = "rpc_relay/pulled_removals.rs"]
mod pulled_removals;
#[path = "rpc_relay/rebuild.rs"]
pub(crate) mod rebuild;
#[path = "rpc_relay/scene_images.rs"]
mod scene_images;

use common::http::{TestRequest, TestResponse, read_request, write_response};
use common::*;
use std::collections::HashMap;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use base64::Engine as _;
use dohc_engine_collab::Ydoc;
use dohc_engine_protocol::{
    error::ErrorCode,
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_runtime::WorkspaceSupervisor;
use dohc_engine_storage::hex_sha256;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::{EngineService, root_binding::write_root_binding};
use rusqlite::{Connection, OptionalExtension};
use serde_json::{Value, json};

const BEARER: &str = "relay-test-token";

#[derive(Default)]
struct RelayState {
    workspace_ops: Vec<Value>,
    workspace_blobs: HashMap<String, Vec<u8>>,
    share_ops: HashMap<String, Vec<Value>>,
    share_blobs: HashMap<(String, String), Vec<u8>>,
    requests: Vec<(String, String)>,
    pushed_workspace_ops: Vec<Value>,
    share_posts: HashMap<String, usize>,
    // Every change a share's direct writes sent, in order.
    share_written: Vec<Value>,
    // The reach signatures each share's log pages name, as (signature,
    // visibility signature).
    share_signatures: HashMap<String, (String, String)>,
    // The most ops one share log page holds. Unset, one page holds them all.
    share_page_limit: Option<usize>,
    refuse_claims: bool,
    // Refuses every share log push as unauthorized, storing nothing.
    refuse_share_pushes: bool,
    // The parts of each large file it was sent. Unset, it takes no large files.
    large_files: Option<HashMap<String, Value>>,
}

struct FakeRelay {
    base_url: String,
    state: Arc<Mutex<RelayState>>,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl FakeRelay {
    fn config(&self) -> Value {
        json!({
            "baseUrl": self.base_url,
            "bearerToken": BEARER,
            "allowInsecureLoopbackForTests": true,
        })
    }

    fn start(state: RelayState) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind fake relay");
        listener
            .set_nonblocking(true)
            .expect("nonblocking fake relay");
        let address = listener.local_addr().expect("fake relay address");
        let state = Arc::new(Mutex::new(state));
        let thread_state = Arc::clone(&state);
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let thread = thread::spawn(move || {
            while !thread_stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        if stream.set_nonblocking(false).is_err() {
                            continue;
                        }
                        let state = Arc::clone(&thread_state);
                        thread::spawn(move || {
                            if let Ok(request) = read_request(&mut stream) {
                                let response = handle_request(&state, request);
                                let _ = write_response(&mut stream, response);
                            }
                        });
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(1));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            base_url: format!("http://{address}"),
            state,
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for FakeRelay {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let address = self
            .base_url
            .strip_prefix("http://")
            .expect("fake relay URL");
        let _ = TcpStream::connect(address);
        if let Some(thread) = self.thread.take() {
            thread.join().expect("join fake relay");
        }
    }
}

fn handle_request(state: &Arc<Mutex<RelayState>>, request: TestRequest) -> TestResponse {
    assert_eq!(
        request.header("authorization"),
        Some("Bearer relay-test-token")
    );
    let path = request.path().to_owned();
    let method = request.method.clone();
    let mut state = state.lock().expect("relay state");
    state.requests.push((method.clone(), path.clone()));

    if method == "POST" && path == "/sync/workspaces" {
        if state.refuse_claims {
            return TestResponse::json_with_status(
                409,
                json!({ "code": "stream_identity_mismatch" }),
            );
        }
        return TestResponse::json(json!({ "ok": true }));
    }
    if let Some(rest) = path.strip_prefix("/sync/shares/") {
        let (share_id, suffix) = rest.split_once('/').expect("share route");
        if let Some(sha256) = suffix.strip_prefix("blobs/") {
            if method == "PUT" {
                state
                    .share_blobs
                    .insert((share_id.to_owned(), sha256.to_owned()), request.body);
                return TestResponse::json(json!({ "ok": true }));
            }
            let bytes = state
                .share_blobs
                .get(&(share_id.to_owned(), sha256.to_owned()))
                .cloned()
                .expect("share blob");
            return TestResponse::bytes(bytes);
        }
        if suffix == "collection-writes" {
            let changes = request.json()["changes"]
                .as_array()
                .cloned()
                .expect("changes");
            let paths: Vec<Value> = changes
                .iter()
                .filter_map(|change| change["afterPath"].as_str())
                .map(Value::from)
                .collect();
            state.share_written.extend(changes);
            return TestResponse::json(json!({ "paths": paths }));
        }
        assert_eq!(suffix, "log");
        if method == "POST" {
            let body = request.json();
            let ops = body["ops"].as_array().expect("share push ops");
            *state.share_posts.entry(share_id.to_owned()).or_default() += 1;
            if state.refuse_share_pushes {
                return TestResponse::json_with_status(401, json!({ "error": "unauthorized" }));
            }
            let current = ops
                .last()
                .and_then(|op| op["originSeq"].as_i64())
                .unwrap_or(-1);
            return TestResponse::json(json!({
                "accepted": ops.len(),
                "inserted": ops.len(),
                "skipped": 0,
                "currentMaxOriginSeq": current,
            }));
        }
        let since = request.query_i64("since");
        let rows = state
            .share_ops
            .get(share_id)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|row| row["relaySeq"].as_i64().unwrap_or(0) > since)
            .collect::<Vec<_>>();
        let limit = state.share_page_limit.unwrap_or(usize::MAX);
        let has_more = rows.len() > limit;
        let rows: Vec<Value> = rows.into_iter().take(limit).collect();
        let next = rows
            .last()
            .and_then(|row| row["relaySeq"].as_i64())
            .unwrap_or(since);
        let mut page = json!({
            "ops": rows,
            "ownOriginId": "relay:share-member:authenticated-origin",
            "nextCursor": next,
            "hasMore": has_more,
        });
        if let Some((signature, visibility)) = state.share_signatures.get(share_id) {
            page["reach"] = json!({
                "signature": signature, "visibilitySignature": visibility, "rootLevel": "view", "folders": [], "groupDefault": "view", "groups": [],
            });
            // This fake's log holds only the share's ops.
            page["logHead"] = json!(
                state
                    .share_ops
                    .get(share_id)
                    .into_iter()
                    .flatten()
                    .filter_map(|row| row["relaySeq"].as_i64())
                    .max()
                    .unwrap_or(0)
            );
        }
        return TestResponse::json(page);
    }
    if path.ends_with("/blobs/have") {
        return TestResponse::json(json!({ "missing": [] }));
    }
    if let Some((_, sha256)) = path.rsplit_once("/files/") {
        let RelayState {
            large_files,
            workspace_blobs,
            ..
        } = &mut *state;
        let Some(files) = large_files else {
            return TestResponse {
                status: 404,
                ..TestResponse::json(json!({ "code": "not_found" }))
            };
        };
        let mut file = request.json();
        let parts = file["partSha256s"].as_array().expect("parts");
        let missing: Vec<Value> = parts
            .iter()
            .filter(|part| !workspace_blobs.contains_key(part.as_str().expect("part")))
            .cloned()
            .collect();
        if missing.is_empty() {
            let parts = file["partSha256s"].take();
            let parts = json!({ "byteLength": file["byteLength"], "partSha256s": parts });
            files.insert(sha256.to_owned(), parts);
        }
        return TestResponse::json(json!({ "missing": missing }));
    }
    if method == "PUT"
        && let Some((_, sha256)) = path.rsplit_once("/blobs/")
    {
        state
            .workspace_blobs
            .insert(sha256.to_owned(), request.body);
        return TestResponse::json(json!({ "ok": true }));
    }
    if method == "GET"
        && let Some((_, sha256)) = path.rsplit_once("/blobs/")
    {
        if let Some(file) = state.large_files.as_ref().and_then(|all| all.get(sha256)) {
            let part = request
                .target
                .contains("part=")
                .then(|| usize::try_from(request.query_i64("part")).expect("part"));
            return match part.map(|part| &file["partSha256s"][part]) {
                Some(part) => {
                    TestResponse::bytes(state.workspace_blobs[part.as_str().expect("part")].clone())
                }
                None => TestResponse::json(file.clone()).with_header("x-dohc-file-parts", "1"),
            };
        }
        return TestResponse::bytes(
            state
                .workspace_blobs
                .get(sha256)
                .cloned()
                .expect("workspace blob"),
        );
    }
    if method == "GET"
        && let Some((_, coordinate)) = path.split_once("/log/")
    {
        let (origin, seq) = coordinate.rsplit_once('/').unwrap();
        let seq: i64 = seq.parse().unwrap();
        return TestResponse::json(
            match state
                .workspace_ops
                .iter()
                .find(|op| op["originId"] == origin && op["originSeq"] == seq)
            {
                Some(op) => json!({"status":"present","op":op}),
                None => json!({"status":"absent"}),
            },
        );
    }
    if path.ends_with("/log") {
        if method == "POST" {
            let body = request.json();
            body["originId"].as_str().expect("origin id");
            let ops = body["ops"].as_array().expect("workspace push ops");
            state.pushed_workspace_ops.extend(ops.iter().cloned());
            let current = ops
                .last()
                .and_then(|op| op["originSeq"].as_i64())
                .unwrap_or(-1);
            return TestResponse::json(json!({
                "accepted": ops.len(),
                "inserted": ops.len(),
                "skipped": 0,
                "currentMaxOriginSeq": current,
            }));
        }
        let since = request.query_i64("since");
        let matching = state
            .workspace_ops
            .iter()
            .filter(|row| row["relaySeq"].as_i64().unwrap_or(0) > since)
            .cloned()
            .collect::<Vec<_>>();
        let page_limit = usize::try_from(request.query_i64("limit")).unwrap_or(usize::MAX);
        let has_more = matching.len() > page_limit;
        let rows = matching.into_iter().take(page_limit).collect::<Vec<_>>();
        let next = rows
            .last()
            .and_then(|row| row["relaySeq"].as_i64())
            .unwrap_or(since);
        return TestResponse::json(json!({
            "ops": rows,
            "nextCursor": next,
            "hasMore": has_more,
        }));
    }
    panic!("unexpected fake relay request: {method} {path}");
}

async fn open_workspace(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    relay: &FakeRelay,
    id: u64,
    workspace_id: &str,
) -> WorkspaceHandle {
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    common::open_workspace(
        transport,
        id,
        json!({
            "rootDir": scratch.path().to_string_lossy(),
            "workspaceId": workspace_id,
            "relay": relay.config(),
        }),
    )
    .await
}

async fn call(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: &mut u64,
    method: &str,
    params: Value,
) -> Value {
    *id += 1;
    if method == "sync.applyPull" && params.get("pageToken").is_none() {
        return pull_batch(
            transport,
            RequestContext::unbounded(),
            request(*id, "sync.fetchPull", Some(handle.clone()), params),
        )
        .await
        .unwrap_or_else(|error| panic!("pull batch failed: {error:?}"))
        .result;
    }
    call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(*id, method, Some(handle.clone()), params),
    )
    .await
    .unwrap_or_else(|error| panic!("{method} failed: {error:?}"))
    .result
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn fetched_pull_tokens_reject_replacement_reuse_foreign_handles_and_cursor_changes() {
    let workspace_id = "rpc-relay-fetched-token";
    let relay = FakeRelay::start(RelayState {
        workspace_ops: vec![workspace_row(
            1,
            workspace_id,
            "remote",
            0,
            "workspace.init",
            json!({}),
        )],
        ..RelayState::default()
    });
    let scratch = ScratchDir::new().unwrap();
    let foreign_scratch = ScratchDir::new().unwrap();
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let mut id = 1;
    let handle = open_workspace(&transport, &scratch, &relay, id, workspace_id).await;
    let foreign = open_workspace(&transport, &foreign_scratch, &relay, 2, "foreign").await;
    seed_main(&transport, &handle, &mut id, workspace_id).await;
    seed_sync_identity(&transport, &handle, &mut id, workspace_id).await;
    let first = call(
        &transport,
        &handle,
        &mut id,
        "sync.fetchPull",
        json!({"workspaceId": workspace_id}),
    )
    .await;
    let second = call(
        &transport,
        &handle,
        &mut id,
        "sync.fetchPull",
        json!({"workspaceId": workspace_id}),
    )
    .await;
    assert_ne!(first["pageToken"], second["pageToken"]);
    let apply = |handle: &WorkspaceHandle, token: Value, workspace: &str| {
        transport.call(
            RequestContext::unbounded(),
            request(
                10_000,
                "sync.applyPull",
                Some(handle.clone()),
                json!({"workspaceId": workspace, "pageToken": token}),
            ),
        )
    };
    assert_eq!(
        apply(&handle, first["pageToken"].clone(), workspace_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidParams
    );
    assert_eq!(
        apply(&foreign, second["pageToken"].clone(), "foreign")
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidParams
    );
    let applied = apply(&handle, second["pageToken"].clone(), workspace_id)
        .await
        .unwrap()
        .result;
    assert_eq!(applied["applied"], 1);
    assert_eq!(
        apply(&handle, second["pageToken"].clone(), workspace_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidParams
    );

    let before_commit = call(
        &transport,
        &handle,
        &mut id,
        "sync.fetchPull",
        json!({"workspaceId": workspace_id}),
    )
    .await;
    call(
        &transport,
        &handle,
        &mut id,
        "sync.commitCursor",
        json!({"workspaceId": workspace_id, "pendingCursor": applied["pendingCursor"]}),
    )
    .await;
    let moved = apply(&handle, before_commit["pageToken"].clone(), workspace_id).await;
    assert_eq!(moved.unwrap_err().code, ErrorCode::RelayInvalidResponse);

    let before_close = call(
        &transport,
        &handle,
        &mut id,
        "sync.fetchPull",
        json!({"workspaceId": workspace_id}),
    )
    .await;
    close(&transport, &handle, &mut id).await;
    let reopened = open_workspace(&transport, &scratch, &relay, id + 1, workspace_id).await;
    assert_eq!(
        apply(&reopened, before_close["pageToken"].clone(), workspace_id)
            .await
            .unwrap_err()
            .code,
        ErrorCode::InvalidParams
    );
    close(&transport, &reopened, &mut id).await;
    close(&transport, &foreign, &mut id).await;
}

async fn close(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: &mut u64,
) {
    let _ = call(transport, handle, id, "workspace.close", json!({})).await;
}

async fn seed_main(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: &mut u64,
    workspace_id: &str,
) {
    let _ = call(
        transport,
        handle,
        id,
        "versions.ensureMain",
        json!({ "workspaceId": workspace_id }),
    )
    .await;
}

async fn seed_local_identity(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: &mut u64,
) {
    let _ = call(
        transport,
        handle,
        id,
        "chats.channels.create",
        json!({
            "channelId": "identity-channel",
            "name": "Identity",
            "kind": "channel",
            "nowMs": 10,
        }),
    )
    .await;
}

async fn seed_sync_identity(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: &mut u64,
    workspace_id: &str,
) {
    seed_local_identity(transport, handle, id).await;
    call(
        transport,
        handle,
        id,
        "sync.claim",
        json!({ "workspaceId": workspace_id }),
    )
    .await;
}

async fn flush_capture(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: &mut u64,
) {
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
    loop {
        let state = call(transport, handle, id, "capture.flush", json!({})).await;
        if state["settled"] == json!(true) {
            return;
        }
        if state["degraded"] == json!(true) {
            panic!("capture degraded before settling: {state}");
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "capture did not settle before its deadline: {state}"
        );
        tokio::task::yield_now().await;
    }
}

fn workspace_row(
    relay_seq: i64,
    workspace_id: &str,
    origin_id: &str,
    origin_seq: i64,
    op_kind: &str,
    payload: Value,
) -> Value {
    json!({
        "relaySeq": relay_seq,
        "workspaceId": workspace_id,
        "originId": origin_id,
        "originSeq": origin_seq,
        "opKind": op_kind,
        "payload": payload,
        "recordedAtMs": 1000 + relay_seq,
    })
}

fn share_row(
    relay_seq: i64,
    origin_id: &str,
    origin_seq: i64,
    op_kind: &str,
    payload: Value,
) -> Value {
    json!({
        "relaySeq": relay_seq,
        "originId": origin_id,
        "originSeq": origin_seq,
        "opKind": op_kind,
        "payload": payload,
        "recordedAtMs": 1000 + relay_seq,
    })
}

fn absent_moment_payload(
    moment_id: &str,
    object_id: &str,
    path: &str,
    sha256: &str,
    content_kind: &str,
    byte_length: usize,
) -> Value {
    json!({
        "momentId": moment_id,
        "versionId": "main",
        "objectId": object_id,
        "objectCreatedAtMs": 1,
        "path": path,
        "recordedAtMs": 2_000,
        "operation": "write",
        "payloadBeforeBlobSha256": null,
        "payloadBeforePath": null,
        "payloadAfterBlobSha256": sha256,
        "payloadAfterPath": path,
        "payloadAfterContentKind": content_kind,
        "payloadAfterByteLength": byte_length,
        "metadata": {"origin": "sync"},
        "beforePresent": "absent"
    })
}

/// Opens a relay workspace without the capture driver, so only the RPCs a
/// test sends change the store.
async fn open_uncaptured_workspace(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    relay: &FakeRelay,
    workspace_id: &str,
) -> WorkspaceHandle {
    let params = uncaptured_params(scratch, relay, workspace_id);
    common::open_workspace(transport, 1, params).await
}

fn uncaptured_params(scratch: &ScratchDir, relay: &FakeRelay, workspace_id: &str) -> Value {
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    json!({
        "rootDir": scratch.path().to_string_lossy(),
        "workspaceId": workspace_id,
        "captureMode": "none",
        "reconcileCollections": false,
        "relay": relay.config(),
    })
}

/// Moves what the source device pushed into the log other devices pull, with
/// the blobs its operations name. The fake relay acknowledges a push without
/// keeping it.
fn publish_pushed_ops(relay: &FakeRelay, workspace_id: &str, source: &ScratchDir) {
    let db =
        Connection::open(engine_db_path(source).expect("source db path")).expect("open source db");
    let mut state = relay.state.lock().expect("relay state");
    let origin_id: String = db
        .query_row(
            "SELECT origin_id FROM sync_identity WHERE workspace_id=?1",
            [workspace_id],
            |row| row.get(0),
        )
        .expect("source origin id");
    for op in std::mem::take(&mut state.pushed_workspace_ops) {
        for (field, value) in op["payload"].as_object().into_iter().flatten() {
            let Some(sha256) = value.as_str().filter(|_| field.ends_with("BlobSha256")) else {
                continue;
            };
            let binary: Option<Vec<u8>> = db
                .query_row(
                    "SELECT bytes FROM binary_blobs WHERE sha256=?1",
                    [sha256],
                    |row| row.get(0),
                )
                .optional()
                .expect("read binary blob");
            let bytes = match binary {
                Some(bytes) => bytes,
                None => db
                    .query_row("SELECT text FROM blobs WHERE sha256=?1", [sha256], |row| {
                        row.get::<_, String>(0)
                    })
                    .expect("read text blob")
                    .into_bytes(),
            };
            state.workspace_blobs.insert(sha256.to_owned(), bytes);
        }
        // A protected file is sent encrypted, as the device stores it.
        if op["opKind"] == "secret.file.put" {
            let stored: String = db
                .query_row(
                    "SELECT after_ciphertext_base64 FROM secret_moments \
                     WHERE after_iv_base64=?1 LIMIT 1",
                    [op["payload"]["ivBase64"].as_str().expect("nonce")],
                    |row| row.get(0),
                )
                .expect("read protected file");
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(stored)
                .expect("protected file");
            state.workspace_blobs.insert(hex_sha256(&bytes), bytes);
        }
        let relay_seq = i64::try_from(state.workspace_ops.len()).expect("relay seq") + 1;
        state.workspace_ops.push(json!({
            "relaySeq": relay_seq,
            "workspaceId": workspace_id,
            "originId": origin_id,
            "originSeq": op["originSeq"],
            "opKind": op["opKind"],
            "payload": op["payload"],
            "recordedAtMs": op["recordedAtMs"],
        }));
    }
}

async fn pull_materialize_and_commit(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: &mut u64,
    workspace: &str,
) {
    let pull = call(
        transport,
        handle,
        id,
        "sync.applyPull",
        json!({"workspaceId":workspace}),
    )
    .await;
    assert_eq!(pull["hasMore"], false);
    if pull["pendingCursor"].is_object() {
        call(
            transport,
            handle,
            id,
            "sync.materializePendingCursor",
            json!({"workspaceId":workspace,"pendingCursor":pull["pendingCursor"]}),
        )
        .await;
        call(
            transport,
            handle,
            id,
            "sync.commitCursor",
            json!({"workspaceId":workspace,"pendingCursor":pull["pendingCursor"]}),
        )
        .await;
    }
}

// A replacement engine can attach to the dropped engine's actor until
// teardown removes it from the registry.
async fn wait_for_store_release(scratch: &ScratchDir) {
    let db = engine_db_path(scratch).unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        while WorkspaceSupervisor::global()
            .generation_of(&db)
            .unwrap()
            .is_some()
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("dropped engine must release its store actor");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ended_session_recovers_typing_after_settlement_crash() {
    let workspace = "rpc-artifact-recovery";
    let path = "notes/shared.md";
    let relay = FakeRelay::start(RelayState::default());
    let b_scratch = ScratchDir::new().unwrap();
    let b_transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let b = open_uncaptured_workspace(&b_transport, &b_scratch, &relay, workspace).await;
    let mut b_id = 1;
    seed_main(&b_transport, &b, &mut b_id, workspace).await;
    seed_sync_identity(&b_transport, &b, &mut b_id, workspace).await;
    call(
        &b_transport,
        &b,
        &mut b_id,
        "sync.push",
        json!({"workspaceId":workspace}),
    )
    .await;
    let opened_b = call(
        &b_transport,
        &b,
        &mut b_id,
        "ydoc.open",
        json!({"versionId":"main","path":path,"contentKind":"plaintext"}),
    )
    .await;
    let session = opened_b["sessionId"].as_str().unwrap().to_owned();
    let doc = Ydoc::wire();
    let update = |claim: &Value, index, text: &str| {
        json!({
            "expectedLineageClaimId": claim,
            "sessionId": session,
            "updateBase64": base64::engine::general_purpose::STANDARD.encode(doc.plaintext_insert(index, text)),
        })
    };
    let b_claim = call(
        &b_transport,
        &b,
        &mut b_id,
        "ydoc.recordUpdate",
        update(&opened_b["lineageClaimId"], 0, "Before"),
    )
    .await["lineageClaimId"]
        .clone();
    call(
        &b_transport,
        &b,
        &mut b_id,
        "ydoc.settle",
        json!({"sessionId":session}),
    )
    .await;
    call(
        &b_transport,
        &b,
        &mut b_id,
        "sync.push",
        json!({"workspaceId":workspace}),
    )
    .await;
    publish_pushed_ops(&relay, workspace, &b_scratch);

    let a_scratch = ScratchDir::new().unwrap();
    let a_transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let a = open_uncaptured_workspace(&a_transport, &a_scratch, &relay, workspace).await;
    let mut a_id = 1;
    seed_main(&a_transport, &a, &mut a_id, workspace).await;
    seed_sync_identity(&a_transport, &a, &mut a_id, workspace).await;
    pull_materialize_and_commit(&a_transport, &a, &mut a_id, workspace).await;
    call(
        &a_transport,
        &a,
        &mut a_id,
        "ydoc.open",
        json!({"versionId":"main","path":path,"contentKind":"plaintext"}),
    )
    .await["sessionId"]
        .as_str()
        .expect("A opened a session");
    let b_claim = call(
        &b_transport,
        &b,
        &mut b_id,
        "ydoc.recordUpdate",
        update(&b_claim, 6, " remote"),
    )
    .await["lineageClaimId"]
        .clone();
    call(
        &b_transport,
        &b,
        &mut b_id,
        "ydoc.settle",
        json!({"sessionId":session}),
    )
    .await;
    call(
        &b_transport,
        &b,
        &mut b_id,
        "ydoc.recordUpdate",
        update(&b_claim, 13, " tail"),
    )
    .await;
    call(
        &b_transport,
        &b,
        &mut b_id,
        "sync.push",
        json!({"workspaceId":workspace}),
    )
    .await;
    publish_pushed_ops(&relay, workspace, &b_scratch);
    pull_materialize_and_commit(&a_transport, &a, &mut a_id, workspace).await;
    assert_eq!(
        std::fs::read_to_string(a_scratch.path().join(path)).unwrap(),
        "Before"
    );
    let c_scratch = ScratchDir::new().unwrap();
    let c_transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let c = open_uncaptured_workspace(&c_transport, &c_scratch, &relay, workspace).await;
    let mut c_id = 1;
    seed_main(&c_transport, &c, &mut c_id, workspace).await;
    seed_sync_identity(&c_transport, &c, &mut c_id, workspace).await;
    pull_materialize_and_commit(&c_transport, &c, &mut c_id, workspace).await;
    let remote_text = std::fs::read_to_string(c_scratch.path().join(path)).unwrap();
    assert_eq!(remote_text, "Before remote tail");

    drop(a_transport);
    wait_for_store_release(&a_scratch).await;
    let a_transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let a = open_uncaptured_workspace(&a_transport, &a_scratch, &relay, workspace).await;
    assert_eq!(
        std::fs::read_to_string(a_scratch.path().join(path)).unwrap(),
        remote_text,
        "workspace open must recover without a pull"
    );
    pull_materialize_and_commit(&a_transport, &a, &mut a_id, workspace).await;
    let db = Connection::open(engine_db_path(&a_scratch).unwrap()).unwrap();
    let head: String = db
        .query_row(
            "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.path=?1",
            [path],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(head, remote_text, "head after crash");
    {
        let c_db = Connection::open(engine_db_path(&c_scratch).unwrap()).unwrap();
        let snapshot = |conn: &Connection| {
            conn.query_row(
                "SELECT latest_moment_id,blob_sha256,path FROM snapshots WHERE path=?1",
                [path],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .unwrap()
        };
        assert_eq!(
            snapshot(&db),
            snapshot(&c_db),
            "head matches the never-opened device after crash"
        );
    }
    let index: String = db
        .query_row(
            "SELECT text FROM engine_search_files_fts WHERE path=?1",
            [path],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(index, remote_text, "index after crash");
    assert_eq!(
        std::fs::read_to_string(a_scratch.path().join(path)).unwrap(),
        remote_text,
        "crash"
    );
    let marks = {
        let exists: bool = db
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='ydoc_pending_artifacts')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        if exists {
            db.query_row("SELECT COUNT(*) FROM ydoc_pending_artifacts", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
        } else {
            0
        }
    };
    assert_eq!(marks, 0);
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM ydoc_deferred_updates", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    call(
        &b_transport,
        &b,
        &mut b_id,
        "ydoc.settle",
        json!({"sessionId":session}),
    )
    .await;
    call(
        &b_transport,
        &b,
        &mut b_id,
        "sync.push",
        json!({"workspaceId":workspace}),
    )
    .await;
    publish_pushed_ops(&relay, workspace, &b_scratch);
    pull_materialize_and_commit(&a_transport, &a, &mut a_id, workspace).await;
    assert_eq!(
        std::fs::read_to_string(a_scratch.path().join(path)).unwrap(),
        remote_text
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM conflicts", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM relay_deferred_ops", [], |r| r
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn join_identity_adoption_is_local_idempotent_and_refuses_non_pristine_rebinding() {
    let relay = FakeRelay::start(RelayState::default());
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let workspace_id = "rpc-relay-join-adoption";
    let handle = open_workspace(&transport, &scratch, &relay, 1, workspace_id).await;
    let mut id = 1;

    id += 1;
    let invalid = transport
        .call(
            RequestContext::unbounded(),
            request(
                id,
                "sync.adoptJoinIdentity",
                Some(handle.clone()),
                json!({
                    "workspaceId": workspace_id,
                    "replicationEpoch": " epoch-relay",
                    "streamIdentity": "stream-relay",
                }),
            ),
        )
        .await
        .expect_err("relay identity text must use the canonical form");
    assert_eq!(invalid.code, ErrorCode::InvalidParams);
    let db = Connection::open(engine_db_path(&scratch).expect("engine db path"))
        .expect("open inspection connection");
    let identity_count: i64 = db
        .query_row(
            "SELECT COUNT(*) FROM sync_identity WHERE workspace_id=?1",
            [workspace_id],
            |row| row.get(0),
        )
        .expect("identity count after invalid adoption");
    assert_eq!(identity_count, 0, "invalid adoption must not write a row");

    let adopted = call(
        &transport,
        &handle,
        &mut id,
        "sync.adoptJoinIdentity",
        json!({
            "workspaceId": workspace_id,
            "replicationEpoch": "epoch-relay",
            "streamIdentity": "stream-relay",
        }),
    )
    .await;
    assert_eq!(adopted["adopted"], true);

    let identity: (String, String, String) = db
        .query_row(
            "SELECT origin_id,replication_epoch,stream_identity FROM sync_identity \
             WHERE workspace_id=?1",
            [workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("joined identity");
    assert!(identity.0.starts_with("origin_"));
    assert_eq!(identity.1, "epoch-relay");
    assert_eq!(identity.2, "stream-relay");

    let retry = call(
        &transport,
        &handle,
        &mut id,
        "sync.adoptJoinIdentity",
        json!({
            "workspaceId": workspace_id,
            "replicationEpoch": "epoch-relay",
            "streamIdentity": "stream-relay",
        }),
    )
    .await;
    assert_eq!(retry["adopted"], true);
    let retried_origin: String = db
        .query_row(
            "SELECT origin_id FROM sync_identity WHERE workspace_id=?1",
            [workspace_id],
            |row| row.get(0),
        )
        .expect("retried origin");
    assert_eq!(retried_origin, identity.0);

    seed_local_identity(&transport, &handle, &mut id).await;
    id += 1;
    let refused = transport
        .call(
            RequestContext::unbounded(),
            request(
                id,
                "sync.adoptJoinIdentity",
                Some(handle.clone()),
                json!({
                    "workspaceId": workspace_id,
                    "replicationEpoch": "epoch-other",
                    "streamIdentity": "stream-other",
                }),
            ),
        )
        .await
        .expect_err("non-pristine coordinate replacement must fail closed");
    assert_eq!(refused.code, ErrorCode::InvalidParams);
    let unchanged: (String, String) = db
        .query_row(
            "SELECT replication_epoch,stream_identity FROM sync_identity WHERE workspace_id=?1",
            [workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("unchanged identity");
    assert_eq!(
        unchanged,
        ("epoch-relay".to_owned(), "stream-relay".to_owned())
    );
    assert!(
        relay.state.lock().expect("relay state").requests.is_empty(),
        "identity adoption is a local prerequisite and must not contact the relay"
    );
    drop(db);
    close(&transport, &handle, &mut id).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pull_without_commit_keeps_persisted_cursor_unmoved_and_redelivers() {
    let workspace_id = "rpc-relay-deferred-cursor";
    let relay = FakeRelay::start(RelayState {
        workspace_ops: vec![workspace_row(
            1,
            workspace_id,
            "remote",
            0,
            "workspace.init",
            json!({}),
        )],
        ..RelayState::default()
    });
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let mut id = 1;
    let handle = open_workspace(&transport, &scratch, &relay, id, workspace_id).await;
    seed_main(&transport, &handle, &mut id, workspace_id).await;
    seed_sync_identity(&transport, &handle, &mut id, workspace_id).await;
    let first = call(
        &transport,
        &handle,
        &mut id,
        "sync.applyPull",
        json!({ "workspaceId": workspace_id }),
    )
    .await;
    assert_eq!(first["fetched"], 1);
    close(&transport, &handle, &mut id).await;

    let db_path = engine_db_path(&scratch).expect("engine db path");
    let db = Connection::open(&db_path).expect("open engine db");
    let persisted: Option<String> = db
        .query_row(
            "SELECT cursor FROM sync_relay_cursors WHERE workspace_id=?1",
            [workspace_id],
            |row| row.get(0),
        )
        .optional()
        .expect("read relay cursor");
    assert_eq!(persisted, None);
    drop(db);

    let handle = open_workspace(&transport, &scratch, &relay, id + 1, workspace_id).await;
    let second = call(
        &transport,
        &handle,
        &mut id,
        "sync.applyPull",
        json!({ "workspaceId": workspace_id }),
    )
    .await;
    assert_eq!(second["fetched"], 1);
    assert_eq!(second["skipped"], 1);
    call(
        &transport,
        &handle,
        &mut id,
        "sync.commitCursor",
        json!({ "workspaceId": workspace_id, "pendingCursor": second["pendingCursor"] }),
    )
    .await;
    close(&transport, &handle, &mut id).await;
    let db = Connection::open(db_path).expect("open engine db");
    let persisted: String = db
        .query_row(
            "SELECT cursor FROM sync_relay_cursors WHERE workspace_id=?1",
            [workspace_id],
            |row| row.get(0),
        )
        .expect("persisted relay cursor");
    assert_eq!(persisted, "1");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn every_new_rpc_refuses_a_cross_workspace_handle_before_transport() {
    let relay = FakeRelay::start(RelayState::default());
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, &relay, 1, "bound-workspace").await;
    let methods = [
        ("sync.push", json!({ "workspaceId": "other" })),
        ("sync.fetchPull", json!({ "workspaceId": "other" })),
        (
            "sync.applyPull",
            json!({ "workspaceId": "other", "pageToken": "foreign" }),
        ),
        ("sync.refusalNotices", json!({ "workspaceId": "other" })),
        (
            "sync.dismissRefusal",
            json!({ "workspaceId": "other", "noticeId": "sync-refusal-missing", "refusalCoordinates": [] }),
        ),
        (
            "sync.commitCursor",
            json!({
                "workspaceId": "other",
                "pendingCursor": {
                    "kind": "relay",
                    "token": "not-issued",
                },
            }),
        ),
        ("sync.probe", json!({ "workspaceId": "other" })),
        ("sync.claim", json!({ "workspaceId": "other" })),
        ("sync.resetClaimRefusal", json!({ "workspaceId": "other" })),
        (
            "sync.adoptJoinIdentity",
            json!({
                "workspaceId": "other",
                "replicationEpoch": "epoch",
                "streamIdentity": "stream",
            }),
        ),
        ("sync.recoverOrigin", json!({ "workspaceId": "other" })),
        (
            "keys.upload",
            json!({ "workspaceId": "other", "envelopeJson": "{}" }),
        ),
        ("keys.download", json!({ "workspaceId": "other" })),
        (
            "share.channel.pull",
            json!({ "workspaceId": "other", "shareId": "share", "channelWireId": "wire" }),
        ),
        (
            "share.channel.push",
            json!({ "workspaceId": "other", "shareId": "share", "channelWireId": "wire" }),
        ),
        (
            "share.view.pull",
            json!({ "workspaceId": "other", "shareId": "share", "grantedSelector": { "paths": ["notes"], "versionId": "shared-version", "access": "view" } }),
        ),
        (
            "share.view.pushChat",
            json!({ "workspaceId": "other", "shareId": "share", "grantedSelector": { "paths": [], "wholeWorkspace": true, "access": "comment" } }),
        ),
    ];
    for (index, (method, params)) in methods.into_iter().enumerate() {
        let error = transport
            .call(
                RequestContext::unbounded(),
                request(
                    u64::try_from(index + 2).expect("request id"),
                    method,
                    Some(handle.clone()),
                    params,
                ),
            )
            .await
            .expect_err("cross-workspace RPC must fail");
        assert_eq!(error.code, ErrorCode::InvalidParams, "{method}");
        assert_eq!(error.message, "invalid-workspace", "{method}");
    }
    assert!(relay.state.lock().expect("relay state").requests.is_empty());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn share_view_pull_is_read_only_and_defers_its_persisted_cursor() {
    let workspace_id = "rpc-share-view";
    let share_id = "view-share";
    let bytes = b"shared view body".to_vec();
    let sha = hex_sha256(&bytes);
    let mut state = RelayState::default();
    state.share_ops.insert(
        share_id.to_owned(),
        vec![
            share_row(
                1,
                "granter",
                5,
                "version.create",
                json!({
                    "versionId": "shared-version",
                    "forkSnapshots": [{
                        "path": "notes/view.md",
                        "blobSha256": sha,
                        "contentKind": "text",
                    }],
                }),
            ),
            share_row(
                2,
                "granter",
                6,
                "moment.append",
                json!({
                    // The version this share granted: the secret-path refusal
                    // below must be what stops this op, not the version rule.
                    "versionId": "shared-version",
                    "operation": "write",
                    "path": ".env",
                    "payloadAfterPath": ".env",
                    "payloadAfterBlobSha256": sha,
                }),
            ),
        ],
    );
    state
        .share_blobs
        .insert((share_id.to_owned(), sha.clone()), bytes);
    let relay = FakeRelay::start(state);
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let mut id = 1;
    let handle = open_workspace(&transport, &scratch, &relay, id, workspace_id).await;
    seed_main(&transport, &handle, &mut id, workspace_id).await;
    let pulled = call(
        &transport,
        &handle,
        &mut id,
        "share.view.pull",
        json!({
            "workspaceId": workspace_id,
            "shareId": share_id,
            "grantedSelector": { "paths": ["notes"], "versionId": "shared-version", "access": "view" },
        }),
    )
    .await;
    assert_eq!(pulled["fetched"], 2);
    assert_eq!(pulled["hasMore"], false);
    assert_eq!(pulled["applied"], 1);
    assert_eq!(pulled["changedPaths"][0]["path"], "notes/view.md");
    assert_eq!(pulled["pendingCursor"]["kind"], "shareView");
    // The skipped op's REASON crosses the wire. A pull that skips and keeps
    // going is the right call, and it is also how a shared view quietly stops
    // carrying part of what the granter shares — the client can only tell the
    // user because this rides along.
    assert_eq!(pulled["skipped"], 1);
    assert_eq!(pulled["refusals"][0]["opKind"], "moment.append");
    assert_eq!(
        pulled["refusals"][0]["code"], "share-boundary-violation",
        "dropping refusals from the wire leaves the client a bare count: {}",
        pulled["refusals"]
    );
    assert!(
        pulled["refusals"][0]["detail"]
            .as_str()
            .expect("refusal detail")
            .contains("outside the share boundary")
    );
    assert_eq!(
        relay
            .state
            .lock()
            .expect("relay state")
            .share_posts
            .get(share_id),
        None
    );
    let pending = pulled["pendingCursor"].clone();

    let db_path = engine_db_path(&scratch).expect("engine db path");
    let db = Connection::open(&db_path).expect("open engine db");
    let cursor: Option<String> = db
        .query_row(
            "SELECT cursor FROM share_view_cursors WHERE workspace_id=?1 AND share_id=?2",
            [workspace_id, share_id],
            |row| row.get(0),
        )
        .optional()
        .expect("read share view cursor");
    assert_eq!(cursor, None);
    let materialized: String = db
        .query_row(
            "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
             WHERE s.workspace_id=?1 AND s.version_id='main' AND s.path='notes/view.md'",
            [workspace_id],
            |row| row.get(0),
        )
        .expect("replayed share view content");
    assert_eq!(materialized, "shared view body");
    drop(db);

    call(
        &transport,
        &handle,
        &mut id,
        "sync.commitCursor",
        json!({ "workspaceId": workspace_id, "pendingCursor": pending }),
    )
    .await;
    close(&transport, &handle, &mut id).await;
    let db = Connection::open(db_path).expect("open engine db");
    let cursor: String = db
        .query_row(
            "SELECT cursor FROM share_view_cursors WHERE workspace_id=?1 AND share_id=?2",
            [workspace_id, share_id],
            |row| row.get(0),
        )
        .expect("persisted share view cursor");
    assert_eq!(cursor, "2");
}

/// Four wire states a permissive parser would let through, all refused
/// before the relay is called, so a pull that enforces no containment cannot
/// be requested at all:
///
/// 1. `grantedSelector` absent.
/// 2. `grantedSelector` explicitly `null` — what a permissive `Option` would
///    read as absent while looking declared.
/// 3. `access` absent.
/// 4. `access` naming a level this process cannot read.
///
/// A grant whose level cannot be read is not a narrower grant, it is an
/// unreadable one — see `ShareAccess::parse`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn share_view_pull_refuses_an_unreadable_granted_selector() {
    let workspace_id = "rpc-share-view-no-selector";
    let relay = FakeRelay::start(RelayState::default());
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let mut id = 1;
    let handle = open_workspace(&transport, &scratch, &relay, id, workspace_id).await;
    seed_main(&transport, &handle, &mut id, workspace_id).await;
    let unscoped = [
        json!({ "workspaceId": workspace_id, "shareId": "share" }),
        json!({ "workspaceId": workspace_id, "shareId": "share", "grantedSelector": null }),
        json!({
            "workspaceId": workspace_id,
            "shareId": "share",
            "grantedSelector": { "paths": ["notes"], "versionId": "shared-version" },
        }),
        json!({
            "workspaceId": workspace_id,
            "shareId": "share",
            "grantedSelector": { "paths": ["notes"], "versionId": "shared-version", "access": "View" },
        }),
    ];
    for params in unscoped {
        id += 1;
        let error = transport
            .call(
                RequestContext::unbounded(),
                request(id, "share.view.pull", Some(handle.clone()), params.clone()),
            )
            .await
            .expect_err("an unscoped share view pull is accepted");
        assert_eq!(error.code, ErrorCode::InvalidParams, "{params}");
    }
    assert!(
        relay.state.lock().expect("relay state").requests.is_empty(),
        "the pull reaches the relay before the selector is required"
    );
}

/// A membership's pull whose page the relay selected under another visibility
/// closes the copy before it answers: the manifest is on disk in `closed`,
/// the answer names its rebuild id, and from then on the root answers only
/// requests that carry that id. A page under new levels alone closes nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pull_under_another_visibility_closes_the_copy_before_it_answers() {
    let relay = FakeRelay::start(RelayState::default());
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let workspace_id = "rpc-relay-visibility";
    let handle = open_workspace(&transport, &scratch, &relay, 1, workspace_id).await;
    let mut id = 1;
    let pull = json!({
        "workspaceId": workspace_id,
        "shareId": "membership",
        "grantedSelector": {
            "paths": [], "access": "view", "wholeWorkspace": true,
            "reach": { "signature": "r1", "visibilitySignature": "v1", "rootLevel": "view", "folders": [], "groupDefault": "view", "groups": [] },
        },
    });
    let manifest = scratch.path().join(".dohc/local/rebuild.json");
    let serve = |signature: &str, visibility: &str| {
        relay
            .state
            .lock()
            .expect("relay state")
            .share_signatures
            .insert(
                "membership".to_owned(),
                (signature.to_owned(), visibility.to_owned()),
            );
    };

    serve("r2", "v1");
    let levels_only = call(
        &transport,
        &handle,
        &mut id,
        "share.view.pull",
        pull.clone(),
    )
    .await;
    assert_eq!(
        levels_only["reachChanged"],
        json!({ "signature": "r2", "visibilitySignature": "v1" })
    );
    assert!(levels_only.get("rebuildId").is_none());
    assert!(!manifest.exists());

    serve("r2", "v2");
    let closed = call(
        &transport,
        &handle,
        &mut id,
        "share.view.pull",
        pull.clone(),
    )
    .await;
    assert_eq!(
        closed["reachChanged"],
        json!({ "signature": "r2", "visibilitySignature": "v2" })
    );
    let rebuild_id = closed["rebuildId"].as_str().expect("rebuild id").to_owned();
    assert!(
        closed.get("pendingCursor").is_none(),
        "a closed copy commits no cursor"
    );
    let written: Value =
        serde_json::from_slice(&std::fs::read(&manifest).expect("manifest")).expect("json");
    assert_eq!(
        (
            &written["rebuildId"],
            &written["phase"],
            &written["shareId"],
            &written["visibilitySignature"]
        ),
        (
            &json!(rebuild_id),
            &json!("closed"),
            &json!("membership"),
            &json!("v2")
        )
    );

    id += 1;
    let refused = transport
        .call(
            RequestContext::unbounded(),
            request(id, "share.view.pull", Some(handle.clone()), pull.clone()),
        )
        .await
        .expect_err("a closed copy refuses its pull");
    assert_eq!(
        (refused.code, refused.message.as_str()),
        (ErrorCode::Forbidden, "share-view-updating-access")
    );
    let mut tagged = pull;
    tagged["rebuildId"] = json!(rebuild_id);
    call(&transport, &handle, &mut id, "share.view.pull", tagged).await;
}

async fn start_room_thread(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    id: &mut u64,
    message_id: &str,
    body: &str,
) -> String {
    call(
        transport,
        handle,
        id,
        "chats.channels.create",
        json!({ "channelId": "room", "name": "Room", "kind": "channel", "nowMs": 10 }),
    )
    .await;
    let wire = call(
        transport,
        handle,
        id,
        "chats.channels.getWireId",
        json!({ "channelId": "room" }),
    )
    .await["wireId"]
        .as_str()
        .expect("the Room's wire id")
        .to_owned();
    call(
        transport,
        handle,
        id,
        "chats.threads.start",
        json!({
            "channelId": "room",
            "threadId": "thread",
            "messageId": message_id,
            "authorKind": "human",
            "authorDisplayName": "Alice",
            "authorUserId": "alice",
            "body": body,
            "nowMs": 20,
        }),
    )
    .await;
    wire
}

/// `share.channel.push` with `withhold` sets this view's unsent posts aside
/// and never reaches the relay, and says where each named post stands.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_withheld_channel_push_sets_its_posts_aside_without_the_relay() {
    let relay = FakeRelay::start(RelayState::default());
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, &relay, 1, "rpc-room").await;
    let mut id = 1;
    let wire = start_room_thread(&transport, &handle, &mut id, "m-withheld", "Kept here").await;
    let withheld = call(
        &transport,
        &handle,
        &mut id,
        "share.channel.push",
        json!({
            "workspaceId": "rpc-room",
            "shareId": "room-share",
            "channelWireId": wire,
            "mode": "send",
            "withhold": true,
            "posts": ["m-withheld", "m-unknown"],
        }),
    )
    .await;
    assert_eq!(withheld["pushed"], json!(0));
    assert_eq!(withheld["setAside"], json!(1));
    assert_eq!(
        withheld["posts"],
        json!([{ "messageId": "m-withheld", "state": "withheld" }])
    );
    assert!(relay.state.lock().expect("relay state").requests.is_empty());
    let over = (0..=1_000).map(|n| format!("m-{n}")).collect::<Vec<_>>();
    let unnamed = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            id + 1,
            "share.channel.push",
            Some(handle.clone()),
            json!({
                "workspaceId": "rpc-room",
                "shareId": "room-share",
                "channelWireId": wire,
                "withhold": true,
            }),
        ),
    )
    .await
    .expect_err("only a Room withholds");
    id += 1;
    assert_eq!(unnamed.code, ErrorCode::InvalidParams);
    id += 1;
    let error = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            id,
            "share.channel.push",
            Some(handle.clone()),
            json!({
                "workspaceId": "rpc-room",
                "shareId": "room-share",
                "channelWireId": wire,
                "posts": over,
            }),
        ),
    )
    .await
    .expect_err("too many posts named");
    assert_eq!(error.code, ErrorCode::InvalidParams);
    assert_eq!(
        error.message,
        "share.channel.push reports on at most 1000 posts; this asked about 1001."
    );
    close(&transport, &handle, &mut id).await;
}

/// A Room push the relay refuses still says where each post stands, a
/// reaction behind the post that wasn't sent sends nothing, and a
/// set-aside-only push sends nothing once the Room takes posts again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_room_push_says_where_each_post_stands_and_holds_a_reaction() {
    let relay = FakeRelay::start(RelayState {
        refuse_share_pushes: true,
        ..RelayState::default()
    });
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, &relay, 1, "rpc-room").await;
    let mut id = 1;
    let wire = start_room_thread(&transport, &handle, &mut id, "m-refused", "Not sent").await;
    let push = |mode: &str| {
        json!({
            "workspaceId": "rpc-room",
            "shareId": "room-share",
            "channelWireId": wire,
            "mode": mode,
            "posts": ["m-refused"],
        })
    };
    let refused = call(
        &transport,
        &handle,
        &mut id,
        "share.channel.push",
        push("send"),
    )
    .await;
    assert_eq!(
        refused["posts"],
        json!([{ "messageId": "m-refused", "state": "unsent" }])
    );
    assert_eq!(refused["failed"]["code"], json!("AUTH_FAILED"));
    let sends = || {
        relay
            .state
            .lock()
            .expect("relay state")
            .share_posts
            .get("room-share")
            .copied()
    };
    let tried = sends();
    assert!(tried.is_some_and(|sends| sends > 0));

    id += 1;
    call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        dohc_engine_protocol::wire::Request {
            idempotency_key: Some("react-1".to_owned()),
            ..request(
                id,
                "chats.reactions.set",
                Some(handle.clone()),
                json!({
                    "threadId": "thread",
                    "messageId": "m-refused",
                    "emoji": "👍",
                    "state": "added",
                    "author": { "authorId": "alice", "kind": "human", "displayName": "Alice" },
                    "replicationAuthorId": "alice",
                    "nowMs": 30,
                }),
            )
        },
    )
    .await
    .expect("a reaction");
    let held = call(
        &transport,
        &handle,
        &mut id,
        "share.channel.push",
        push("unlessPostsWait"),
    )
    .await;
    assert_eq!(
        held["posts"],
        json!([{ "messageId": "m-refused", "state": "unsent" }])
    );
    assert!(held.get("failed").is_none(), "{held}");
    assert_eq!(sends(), tried, "the reaction sent nothing");

    // Without a withhold, a set-aside-only push sends nothing, even once the
    // Room takes posts again.
    relay.state.lock().expect("relay state").refuse_share_pushes = false;
    let set_aside_only = call(
        &transport,
        &handle,
        &mut id,
        "share.channel.push",
        push("setAsideOnly"),
    )
    .await;
    assert_eq!(
        set_aside_only["posts"],
        json!([{ "messageId": "m-refused", "state": "unsent" }])
    );
    assert_eq!(set_aside_only["pushed"], json!(0));
    assert_eq!(sends(), tried, "a set-aside-only push sent nothing");
    close(&transport, &handle, &mut id).await;
}
