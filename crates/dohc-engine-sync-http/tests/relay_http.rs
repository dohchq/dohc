use std::collections::{BTreeSet, VecDeque};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use dohc_engine_storage::{EngineStore, NoFaults, StorageError, TxnOutcome, hex_sha256};
use dohc_engine_sync::{
    BlobDownloadBatchRequest, BlobDownloadSpec, BlobHaveRequest, BlobUploadRequest, ClaimRequest,
    EpochRequest, FileParts, FileUploadRequest, KeyEnvelopeDownloadRequest, KeyEnvelopeRequest,
    LogCoordinateRequest, LogCoordinateResponse, NoLiveLeases, ObservedBytes, ProbeRequest,
    PullRequest, RelayError, RelaySyncClient, RelayTransport, ReplicationEnvelope,
    ShareBlobRequest, ShareLogPushRequest, ShareReachSignatures, ShareReplicationEnvelope,
    ShareViewRequest, SharedChannelRequest, SyncPassOutcome, journal_local_replication_op,
    read_pushed_seq, read_relay_cursor,
};
use dohc_engine_sync_http::HttpRelayTransport;
use dohc_engine_testkit::open_store;
use serde_json::{Value, json};

#[derive(Debug)]
struct TestRequest {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl TestRequest {
    fn path(&self) -> &str {
        self.target.split('?').next().unwrap_or(&self.target)
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn json(&self) -> Value {
        serde_json::from_slice(&self.body).expect("request JSON")
    }
}

struct TestResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl TestResponse {
    fn json(status: u16, body: Value) -> Self {
        Self {
            status,
            headers: vec![("content-type".to_owned(), "application/json".to_owned())],
            body: serde_json::to_vec(&body).expect("response JSON"),
        }
    }

    fn bytes(bytes: impl Into<Vec<u8>>) -> Self {
        Self {
            status: 200,
            headers: vec![(
                "content-type".to_owned(),
                "application/octet-stream".to_owned(),
            )],
            body: bytes.into(),
        }
    }

    fn redirect(location: impl Into<String>) -> Self {
        Self {
            status: 302,
            headers: vec![("location".to_owned(), location.into())],
            body: Vec::new(),
        }
    }

    fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.to_owned(), value.to_owned()));
        self
    }
}

struct FakeServer {
    base_url: String,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl FakeServer {
    fn start(handler: impl Fn(TestRequest) -> TestResponse + Send + Sync + 'static) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind fake relay");
        listener
            .set_nonblocking(true)
            .expect("nonblocking fake relay");
        let address = listener.local_addr().expect("fake relay address");
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let handler = Arc::new(handler);
        let thread = thread::spawn(move || {
            while !thread_stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        if stream.set_nonblocking(false).is_err() {
                            continue;
                        }
                        if let Ok(request) = read_request(&mut stream) {
                            let response = handler(request);
                            let _ = write_response(&mut stream, response);
                        }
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
            stop,
            thread: Some(thread),
        }
    }
}

impl Drop for FakeServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let address = self
            .base_url
            .strip_prefix("http://")
            .expect("fake relay URL");
        let _ = TcpStream::connect(address);
        if let Some(thread) = self.thread.take() {
            let joined = thread.join();
            if !std::thread::panicking() {
                joined.expect("join fake relay");
            }
        }
    }
}

fn read_request(stream: &mut TcpStream) -> std::io::Result<TestRequest> {
    stream.set_read_timeout(Some(Duration::from_secs(5)))?;
    let mut bytes = Vec::new();
    let header_end = loop {
        if let Some(index) = find_subslice(&bytes, b"\r\n\r\n") {
            break index + 4;
        }
        let mut chunk = [0_u8; 8192];
        let count = stream.read(&mut chunk)?;
        if count == 0 {
            return Err(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "request headers ended early",
            ));
        }
        bytes.extend_from_slice(&chunk[..count]);
    };
    let headers_text = std::str::from_utf8(&bytes[..header_end])
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "request headers"))?;
    let mut lines = headers_text.split("\r\n");
    let request_line = lines.next().unwrap_or_default();
    let mut request_parts = request_line.split_whitespace();
    let method = request_parts.next().unwrap_or_default().to_owned();
    let target = request_parts.next().unwrap_or_default().to_owned();
    let headers = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_owned(), value.trim().to_owned()))
        .collect::<Vec<_>>();
    let content_length = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .and_then(|(_, value)| value.parse::<usize>().ok())
        .unwrap_or(0);
    while bytes.len() < header_end + content_length {
        let mut chunk = [0_u8; 8192];
        let count = stream.read(&mut chunk)?;
        if count == 0 {
            break;
        }
        bytes.extend_from_slice(&chunk[..count]);
    }
    if bytes.len() < header_end + content_length {
        return Err(std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "request body ended early",
        ));
    }
    Ok(TestRequest {
        method,
        target,
        headers,
        body: bytes[header_end..header_end + content_length].to_vec(),
    })
}

fn write_response(stream: &mut TcpStream, response: TestResponse) -> std::io::Result<()> {
    let reason = match response.status {
        200 => "OK",
        302 => "Found",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        413 => "Payload Too Large",
        415 => "Unsupported Media Type",
        422 => "Unprocessable Content",
        429 => "Too Many Requests",
        _ => "Internal Server Error",
    };
    write!(stream, "HTTP/1.1 {} {}\r\n", response.status, reason)?;
    for (name, value) in response.headers {
        write!(stream, "{name}: {value}\r\n")?;
    }
    write!(
        stream,
        "content-length: {}\r\nconnection: close\r\n\r\n",
        response.body.len()
    )?;
    stream.write_all(&response.body)?;
    stream.flush()
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn transport(server: &FakeServer) -> HttpRelayTransport {
    HttpRelayTransport::new_insecure_loopback_for_tests(&server.base_url, "test-token")
        .expect("HTTP relay transport")
}

fn probe(transport: &HttpRelayTransport) -> Result<dohc_engine_sync::ProbeResponse, RelayError> {
    transport.probe(ProbeRequest {
        workspace_id: "ws".to_owned(),
        replication_epoch: "epoch".to_owned(),
        stream_identity: "stream".to_owned(),
    })
}

fn seed_identity(store: &mut EngineStore, payload: &Value) {
    seed_identity_with_kind(store, "probe.local", payload);
}

fn seed_identity_with_kind(store: &mut EngineStore, op_kind: &str, payload: &Value) {
    dohc_engine_sync::adopt_join_identity(
        store, "ws", "local", "epoch-1", "stream-1", 1_000, &NoFaults,
    )
    .expect("server-issued identity");
    assert_eq!(
        journal_local_replication_op(
            store, "ws", "local", "epoch-1", "stream-1", op_kind, payload, 1_000, &NoFaults,
        )
        .expect("seed sync identity"),
        TxnOutcome::Committed(0)
    );
}

fn remote_row(origin_id: &str, origin_seq: i64, op_kind: &str, payload: Value) -> Value {
    json!({
        "relaySeq": origin_seq + 1,
        "workspaceId": "ws",
        "originId": origin_id,
        "originSeq": origin_seq,
        "opKind": op_kind,
        "payload": payload,
        "recordedAtMs": 2_000
    })
}

fn log_page(ops: Vec<Value>, next_cursor: i64, has_more: bool) -> TestResponse {
    TestResponse::json(
        200,
        json!({
            "ok": true,
            "ops": ops,
            "nextCursor": next_cursor,
            "hasMore": has_more
        }),
    )
}

#[test]
fn push_rewind_is_durable_before_a_failed_retry() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine, &json!({"index": 0}));
    journal_local_replication_op(
        &mut engine,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "probe.local",
        &json!({"index": 1}),
        1_001,
        &NoFaults,
    )
    .expect("second op");
    engine
        .write_with(&NoFaults, |transaction| {
            transaction
                .execute(
                    "INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) \
                     VALUES ('ws','local',0)",
                    [],
                )
                .map_err(StorageError::persist_public)?;
            Ok::<(), StorageError>(())
        })
        .expect("seed pushed cursor");
    let calls = Arc::new(Mutex::new(0_usize));
    let handler_calls = Arc::clone(&calls);
    let server = FakeServer::start(move |request| {
        let call = {
            let mut calls = handler_calls.lock().expect("calls");
            *calls += 1;
            *calls
        };
        match call {
            1 => TestResponse::json(409, json!({"ok": false, "code": "conflict"})),
            2 => TestResponse::json(
                200,
                json!({
                    "ok": true,
                    "accepted": 0,
                    "inserted": 0,
                    "skipped": 0,
                    "currentMaxOriginSeq": -1
                }),
            ),
            3 => {
                assert_eq!(request.json()["ops"].as_array().expect("ops").len(), 2);
                TestResponse::json(500, json!({"ok": false, "code": "internal_error"}))
            }
            _ => panic!("unexpected retry"),
        }
    });

    assert_eq!(
        RelaySyncClient::new(transport(&server)).push_workspace(
            &mut engine,
            "ws",
            &NoFaults,
            &dohc_engine_sync::NoLiveLeases,
            1_000,
            0,
        ),
        Err(RelayError::ServerInternal)
    );
    assert_eq!(
        read_pushed_seq(&engine, "ws", "local").expect("rewound state"),
        -1,
        "the lower probe result must survive a process stop before retry success"
    );
}

#[test]
fn direct_transport_rejects_an_oversized_outbound_payload_before_io() {
    let server = FakeServer::start(|_| panic!("oversized payload reached the network"));
    let overhead = br#"{"data":""}"#.len();
    let payload =
        json!({"data": "x".repeat(dohc_engine_sync::MAX_PAYLOAD_JSON_BYTES - overhead + 1)});
    let error = transport(&server)
        .push(dohc_engine_sync::PushRequest {
            pending_large_files: false,
            work_references: Vec::new(),
            workspace_id: "ws".to_owned(),
            replication_epoch: "epoch".to_owned(),
            stream_identity: "stream".to_owned(),
            origin_id: "local".to_owned(),
            after_seq: -1,
            ops: vec![ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: "ws".to_owned(),
                origin_id: "local".to_owned(),
                origin_seq: 0,
                relay_seq: None,
                op_kind: "workspace.init".to_owned(),
                payload,
                recorded_at_ms: 1,
            }],
        })
        .expect_err("relay-oversized payload");
    assert_eq!(error, RelayError::PayloadTooLarge);
}

#[test]
fn pull_cursor_stays_deferred_across_crash_and_refetches_ops() {
    let (_scratch, path, mut engine) = open_store();
    seed_identity(&mut engine, &json!({}));
    let server = FakeServer::start(move |request| {
        let query = request
            .target
            .split_once('?')
            .map(|(_, query)| query)
            .unwrap_or("");
        let since = query
            .split('&')
            .find_map(|part| part.strip_prefix("since="))
            .and_then(|value| value.parse::<i64>().ok())
            .expect("since query");
        if since == 0 {
            log_page(
                vec![remote_row(
                    "peer",
                    0,
                    "chat.reaction.set",
                    json!({
                        "reactionId": "r",
                        "messageId": "m",
                        "threadId": "t",
                        "emoji": "👍",
                        "authorId": "u",
                        "authorKind": "human",
                        "authorDisplayName": "U",
                        "atMs": 10,
                        "state": "added"
                    }),
                )],
                1,
                false,
            )
        } else {
            log_page(Vec::new(), since, false)
        }
    });
    let client = RelaySyncClient::new(transport(&server));
    let prepared = client
        .fetch_pull(&mut engine, "ws", &NoFaults)
        .expect("fetch first page");
    let first = client
        .apply_pull(
            &mut engine,
            &mut dohc_engine_sync::WriterDocCache::new(),
            "ws",
            &prepared,
            &NoFaults,
            &NoLiveLeases,
            1_000,
        )
        .expect("first pull");
    assert!(matches!(
        first,
        SyncPassOutcome::Complete {
            applied: 1,
            pending_cursor: Some(_),
            ..
        }
    ));
    assert!(
        read_relay_cursor(&engine, "ws")
            .expect("durable cursor before crash")
            .is_none(),
        "pull must not persist the cursor before disk materialization"
    );

    // Discard the in-memory outcome and reopen the same durable store: this is
    // the crash window between database apply and disk materialization.
    drop(first);
    drop(engine);
    let mut reopened = EngineStore::open(&path, 2_000).expect("reopen after simulated crash");
    assert!(
        read_relay_cursor(&reopened, "ws")
            .expect("durable cursor after crash")
            .is_none(),
        "the simulated crash must leave the persisted cursor unchanged"
    );
    let prepared = client
        .fetch_pull(&mut reopened, "ws", &NoFaults)
        .expect("fetch second page");
    let second = client
        .apply_pull(
            &mut reopened,
            &mut dohc_engine_sync::WriterDocCache::new(),
            "ws",
            &prepared,
            &NoFaults,
            &NoLiveLeases,
            1_000,
        )
        .expect("second pull");
    let pending = match second {
        SyncPassOutcome::Complete {
            fetched: 1,
            applied: 0,
            skipped: 1,
            pending_cursor: Some(cursor),
            ..
        } => cursor,
        other => panic!("unexpected second pull: {other:?}"),
    };
    assert!(
        read_relay_cursor(&reopened, "ws")
            .expect("durable cursor before explicit commit")
            .is_none(),
        "redelivery must still leave the cursor pending"
    );
    assert!(matches!(
        client
            .commit_pull_cursor(
                &mut reopened,
                "ws",
                &pending,
                &NoFaults,
                &dohc_engine_sync::NoLiveLeases,
                1_000
            )
            .expect("commit after materialization"),
        TxnOutcome::Committed(ref commit) if commit.sharing_declined.is_empty()
    ));
    assert_eq!(
        read_relay_cursor(&reopened, "ws")
            .expect("cursor")
            .expect("committed cursor")
            .cursor,
        1
    );

    drop(reopened);
    let mut committed = EngineStore::open(&path, 3_000).expect("reopen after cursor commit");
    assert_eq!(
        read_relay_cursor(&committed, "ws")
            .expect("durable cursor after reopen")
            .expect("committed cursor after reopen")
            .cursor,
        1
    );
    let prepared = client
        .fetch_pull(&mut committed, "ws", &NoFaults)
        .expect("fetch third page");
    let third = client
        .apply_pull(
            &mut committed,
            &mut dohc_engine_sync::WriterDocCache::new(),
            "ws",
            &prepared,
            &NoFaults,
            &NoLiveLeases,
            1_000,
        )
        .expect("pull after cursor commit");
    assert!(matches!(
        third,
        SyncPassOutcome::Complete {
            fetched: 0,
            applied: 0,
            skipped: 0,
            pending_cursor: Some(_),
            ..
        }
    ));
}

#[test]
fn status_classes_and_all_transport_endpoints_preserve_auth_and_wire_shapes() {
    let seen = Arc::new(Mutex::new(BTreeSet::new()));
    let handler_seen = Arc::clone(&seen);
    let etag = "a".repeat(64);
    let handler_etag = etag.clone();
    let server = FakeServer::start(move |request| {
        assert_eq!(request.header("authorization"), Some("Bearer test-token"));
        assert_eq!(request.header("x-dohc-api-version"), Some("5"));
        let mut seen = handler_seen.lock().expect("seen endpoints");
        seen.insert(format!("{} {}", request.method, request.path()));
        seen.insert(format!("TARGET {}", request.target));
        drop(seen);
        match (request.method.as_str(), request.path()) {
            ("POST", "/sync/workspaces") => {
                let body = request.json();
                assert_eq!(body["workspaceId"], "ws");
                assert_eq!(body["replicationEpoch"], "epoch-1");
                TestResponse::json(200, json!({"ok": true}))
            }
            ("POST", "/sync/ws/epoch") => TestResponse::json(
                200,
                json!({
                    "ok": true,
                    "rotated": true,
                    "replicationEpoch": "epoch-2",
                    "streamIdentity": "stream-2"
                }),
            ),
            ("POST", "/sync/ws/log") | ("POST", "/sync/shares/share-1/log") => {
                let ops = request.json()["ops"].as_array().expect("ops").len();
                TestResponse::json(
                    200,
                    json!({
                        "ok": true,
                        "accepted": ops,
                        "inserted": ops,
                        "skipped": 0,
                        "currentMaxOriginSeq": if ops == 0 { -1 } else { 0 }
                    }),
                )
            }
            ("GET", "/sync/ws/log") => log_page(Vec::new(), 0, false),
            ("GET", "/sync/shares/share-1/log") => TestResponse::json(
                200,
                json!({
                    "ok": true,
                    "ownOriginId": "relay:share-member:authenticated-origin",
                    "ops": [{
                        "relaySeq": 1,
                        "originId": "peer",
                        "originSeq": 0,
                        "opKind": "probe",
                        "payload": {},
                        "recordedAtMs": 1
                    }],
                    "nextCursor": 1,
                    "hasMore": false
                }),
            ),
            ("POST", "/sync/ws/blobs/have") => {
                TestResponse::json(200, json!({"ok": true, "missing": []}))
            }
            ("PUT", path) if path.starts_with("/sync/ws/blobs/") => {
                TestResponse::json(200, json!({"ok": true}))
            }
            ("GET", path) if path.starts_with("/sync/ws/blobs/") => TestResponse::bytes(b"blob"),
            ("PUT", "/sync/ws/keys") => TestResponse::json(200, json!({"ok": true}))
                .with_header("etag", &format!("\"{handler_etag}\"")),
            ("GET", "/sync/ws/keys") => TestResponse::bytes(br#"{"wrapped":"key"}"#)
                .with_header("content-type", "application/json")
                .with_header("etag", &format!("\"{handler_etag}\"")),
            ("GET", path) if path.starts_with("/sync/shares/share-1/blobs/") => {
                TestResponse::bytes(b"shared")
            }
            _ => TestResponse::json(500, json!({"code": "internal_error"})),
        }
    });
    let transport = transport(&server);
    let coordinate = || ("ws".to_owned(), "epoch-1".to_owned(), "stream-1".to_owned());
    let (workspace_id, replication_epoch, stream_identity) = coordinate();
    transport
        .claim_workspace(ClaimRequest {
            workspace_id,
            replication_epoch,
            stream_identity,
        })
        .expect("claim");
    let (workspace_id, _, _) = coordinate();
    transport
        .rotate_epoch(EpochRequest {
            workspace_id,
            replication_epoch: "epoch-2".to_owned(),
            stream_identity: "stream-2".to_owned(),
        })
        .expect("epoch");
    let (workspace_id, replication_epoch, stream_identity) = coordinate();
    transport
        .push(dohc_engine_sync::PushRequest {
            pending_large_files: false,
            work_references: Vec::new(),
            workspace_id,
            replication_epoch,
            stream_identity,
            origin_id: "local".to_owned(),
            after_seq: -1,
            ops: vec![ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: "ws".to_owned(),
                origin_id: "local".to_owned(),
                origin_seq: 0,
                relay_seq: None,
                op_kind: "probe".to_owned(),
                payload: json!({}),
                recorded_at_ms: 1,
            }],
        })
        .expect("workspace push");
    let (workspace_id, replication_epoch, stream_identity) = coordinate();
    transport
        .pull(PullRequest {
            include_work_references: true,
            reference_after: None,
            workspace_id,
            replication_epoch,
            stream_identity,
            cursor: 0,
            limit: 1,
        })
        .expect("workspace pull");
    let (workspace_id, replication_epoch, stream_identity) = coordinate();
    transport
        .blobs_have(BlobHaveRequest {
            workspace_id,
            replication_epoch,
            stream_identity,
            sha256s: vec!["b".repeat(64)],
        })
        .expect("blob have");
    let (workspace_id, replication_epoch, stream_identity) = coordinate();
    transport
        .upload_blob(BlobUploadRequest {
            workspace_id,
            replication_epoch,
            stream_identity,
            sha256: "b".repeat(64),
            bytes: b"blob".to_vec(),
        })
        .expect("blob upload");
    let (workspace_id, replication_epoch, stream_identity) = coordinate();
    transport
        .download_blobs(BlobDownloadBatchRequest {
            workspace_id,
            replication_epoch,
            stream_identity,
            likely_small: false,
            blobs: vec![BlobDownloadSpec {
                sha256: "b".repeat(64),
                limit_bytes: dohc_engine_sync::MAX_INGEST_BLOB_BYTES,
                part: None,
            }],
        })
        .expect("blob download batch")
        .results
        .into_iter()
        .next()
        .expect("one blob result")
        .expect("blob download");
    let (workspace_id, replication_epoch, stream_identity) = coordinate();
    transport
        .upload_key_envelope(KeyEnvelopeRequest {
            workspace_id,
            replication_epoch,
            stream_identity,
            envelope_json: "{}".to_owned(),
            if_match: Some(etag.clone()),
        })
        .expect("key upload");
    let (workspace_id, replication_epoch, stream_identity) = coordinate();
    transport
        .download_key_envelope(KeyEnvelopeDownloadRequest {
            workspace_id,
            replication_epoch,
            stream_identity,
        })
        .expect("key download");
    transport
        .share_log_push(ShareLogPushRequest {
            share_id: "share-1".to_owned(),
            origin_id: "member".to_owned(),
            ops: vec![ShareReplicationEnvelope {
                relay_seq: None,
                origin_id: "member".to_owned(),
                origin_seq: 0,
                op_kind: "probe".to_owned(),
                payload: json!({}),
                recorded_at_ms: 1,
            }],
        })
        .expect("share push");
    let shared = transport
        .shared_channel_pull(SharedChannelRequest {
            include_work_references: true,
            reference_after: None,
            share_id: "share-1".to_owned(),
            channel_wire_id: "wire-1".to_owned(),
            origin_id: "member".to_owned(),
            cursor: 0,
            ops: Vec::new(),
        })
        .expect("share pull");
    assert_eq!(
        shared.own_origin_id.as_deref(),
        Some("relay:share-member:authenticated-origin")
    );
    transport
        .share_view_pull(ShareViewRequest {
            include_work_references: true,
            reference_after: None,
            share_id: "share-1".to_owned(),
            cursor: 0,
            limit: usize::MAX,
        })
        .expect("share view pull");
    transport
        .share_blob(ShareBlobRequest {
            share_id: "share-1".to_owned(),
            sha256: "b".repeat(64),
        })
        .expect("share blob");

    transport
        .shared_channel_pull(SharedChannelRequest {
            include_work_references: false,
            reference_after: Some("mapping-tail".into()),
            share_id: "share-1".into(),
            channel_wire_id: "wire-1".into(),
            origin_id: "member".into(),
            cursor: 1,
            ops: Vec::new(),
        })
        .unwrap();
    transport
        .share_view_pull(ShareViewRequest {
            include_work_references: false,
            reference_after: Some("mapping-tail".into()),
            share_id: "share-1".into(),
            cursor: 1,
            limit: 500,
        })
        .unwrap();
    let seen = seen.lock().expect("seen endpoints");
    for endpoint in [
        "POST /sync/workspaces",
        "POST /sync/ws/log",
        "GET /sync/ws/log",
        "POST /sync/ws/epoch",
        "POST /sync/ws/blobs/have",
        "PUT /sync/ws/blobs/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "GET /sync/ws/blobs/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        "PUT /sync/ws/keys",
        "GET /sync/ws/keys",
        "POST /sync/shares/share-1/log",
        "GET /sync/shares/share-1/log",
        "GET /sync/shares/share-1/blobs/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    ] {
        assert!(seen.contains(endpoint), "missing endpoint {endpoint}");
    }
    assert!(seen.contains(
        "TARGET /sync/shares/share-1/log?since=0&limit=500&channelWireId=wire-1&originId=member&referenceAfter=&includeReferences=true"
    ));
    assert!(
        seen.contains("TARGET /sync/shares/share-1/log?since=0&limit=500&referenceAfter=&includeReferences=true"),
        "forwarding an unbounded share-view limit exceeds the response budget"
    );
    assert!(seen.contains("TARGET /sync/shares/share-1/log?since=1&limit=500&channelWireId=wire-1&originId=member&referenceAfter=mapping-tail&includeReferences=false"));
    assert!(seen.contains("TARGET /sync/shares/share-1/log?since=1&limit=500&referenceAfter=mapping-tail&includeReferences=false"));
}

// A membership's share log pages list the reach the relay selected them
// under, and the pull compares both signatures with the stored reach. A path
// share's pages list none. A reach without both signatures can't be compared,
// so it is refused rather than read as "no reach". The page names the log's
// head beside the reach, and the newest seq it marks as a move across the
// reach's edge. A mark the engine can't read or place, one on a page with no
// reach, or a reach without a head, is refused.
#[test]
fn share_view_pages_carry_both_reach_signatures_and_their_moves() {
    let reach = json!({"signature": "r-2", "visibilitySignature": "v-1", "rootLevel": "view",
        "folders": [{"path": "docs", "level": "edit"}], "groupDefault": "view", "groups": []});
    let marked = |mark: &str, seq: Option<i64>| {
        let mut op = json!({"originId": "owner", "originSeq": 1, "opKind": "moment.append", "recordedAtMs": 1,
            "payload": {"path": "docs/a.md"}, "reachMove": mark});
        if let Some(seq) = seq {
            op["relaySeq"] = json!(seq);
        }
        op
    };
    let page = |ops: Vec<Value>, reach: Option<Value>, head: Option<i64>| {
        let mut body = json!({"ok": true, "ops": ops, "nextCursor": 1, "hasMore": false});
        if let Some(reach) = reach {
            body["reach"] = reach;
        }
        if let Some(head) = head {
            body["logHead"] = json!(head);
        }
        TestResponse::json(200, body)
    };
    let pages = Arc::new(Mutex::new(VecDeque::from([
        page(Vec::new(), Some(reach.clone()), Some(9)),
        page(
            vec![marked("departure", Some(3)), marked("arrival", Some(7))],
            Some(reach.clone()),
            Some(9),
        ),
        page(
            vec![marked("arrival", Some(9))],
            Some(reach.clone()),
            Some(9),
        ),
        log_page(Vec::new(), 0, false),
        page(Vec::new(), Some(json!({"signature": "r-2"})), Some(9)),
        page(
            Vec::new(),
            Some(json!({"visibilitySignature": "v-1"})),
            Some(9),
        ),
        page(
            vec![marked("sideways", Some(3))],
            Some(reach.clone()),
            Some(9),
        ),
        page(vec![marked("departure", Some(3))], None, None),
        page(Vec::new(), Some(reach.clone()), None),
        page(
            vec![marked("departure", None)],
            Some(reach.clone()),
            Some(9),
        ),
        page(
            vec![marked("departure", Some(10))],
            Some(reach.clone()),
            Some(9),
        ),
    ])));
    let served = Arc::clone(&pages);
    let server = FakeServer::start(move |_| {
        served
            .lock()
            .expect("pages")
            .pop_front()
            .expect("planned page")
    });
    let transport = transport(&server);
    let pull = || {
        transport.share_view_pull(ShareViewRequest {
            include_work_references: false,
            reference_after: None,
            share_id: "share-1".to_owned(),
            cursor: 0,
            limit: 500,
        })
    };
    let listed = |newest_move| {
        Some(ShareReachSignatures {
            signature: "r-2".to_owned(),
            visibility_signature: "v-1".to_owned(),
            log_head: 9,
            newest_move,
        })
    };
    assert_eq!(
        pull().expect("membership page").reach_signatures,
        listed(None)
    );
    assert_eq!(pull().expect("two moves").reach_signatures, listed(Some(7)));
    assert_eq!(
        pull().expect("a move at the head").reach_signatures,
        listed(Some(9))
    );
    assert_eq!(pull().expect("path share page").reach_signatures, None);
    for refused in [
        "level signature alone",
        "visibility signature alone",
        "an unknown mark",
        "a mark without a reach",
        "a reach without a head",
        "a mark without a seq",
        "a mark past the head",
    ] {
        assert_eq!(
            pull().expect_err(refused),
            RelayError::InvalidResponse,
            "{refused}"
        );
    }
}

#[test]
fn redirect_to_plaintext_destination_is_refused_without_following() {
    let destination_hit = Arc::new(AtomicBool::new(false));
    let destination_hit_for_handler = Arc::clone(&destination_hit);
    let destination = FakeServer::start(move |_| {
        destination_hit_for_handler.store(true, Ordering::SeqCst);
        log_page(Vec::new(), 0, false)
    });
    let location = format!("{}/sync/ws/log", destination.base_url);
    let source = FakeServer::start(move |_| TestResponse::redirect(location.clone()));

    assert_eq!(
        probe(&transport(&source)).expect_err("redirect must be refused"),
        RelayError::BadRequest
    );
    assert!(
        !destination_hit.load(Ordering::SeqCst),
        "allowing redirects sends the bearer request over plaintext"
    );
}

#[test]
fn shared_channel_pull_requires_authenticated_origin_metadata() {
    let server = FakeServer::start(|request| {
        assert!(request.target.contains("originId=member"));
        assert!(request.target.contains("channelWireId=wire"));
        TestResponse::json(200, json!({"ops": [], "nextCursor": 0, "hasMore": false}))
    });
    let result = transport(&server).shared_channel_pull(SharedChannelRequest {
        include_work_references: true,
        reference_after: None,
        share_id: "share".into(),
        channel_wire_id: "wire".into(),
        origin_id: "member".into(),
        cursor: 0,
        ops: Vec::new(),
    });
    assert!(matches!(result, Err(RelayError::InvalidResponse)));
}

#[test]
fn a_hosted_transport_sends_the_log_blobs_and_coordinates_to_the_hosted_feed() {
    let bytes = b"hosted bytes".to_vec();
    let sha256 = hex_sha256(&bytes);
    let requests = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&requests);
    let served = bytes.clone();
    let server = FakeServer::start(move |request| {
        let path = request.path().to_owned();
        seen.lock()
            .unwrap()
            .push(format!("{} {path}", request.method));
        let route = path.strip_prefix("/sync/ws").expect("a workspace route");
        let route = route.strip_prefix("/hosted").unwrap_or(route);
        match (request.method.as_str(), route) {
            ("POST", "/blobs/have") => TestResponse::json(200, json!({"ok": true, "missing": []})),
            ("PUT", _) => TestResponse::json(
                200,
                json!({"ok": true, "workspaceId": "ws", "sha256": route.trim_start_matches("/blobs/"),
                    "byteLength": request.body.len(), "alreadyHad": false}),
            ),
            ("GET", blob) if blob.starts_with("/blobs/") => TestResponse::bytes(served.clone()),
            ("GET", coordinate) if coordinate.starts_with("/log/") => {
                TestResponse::json(200, json!({"ok": true, "status": "absent"}))
            }
            ("POST", "/log") => {
                assert_eq!(request.json()["originId"], "service-host:host");
                TestResponse::json(
                    200,
                    json!({"ok": true, "accepted": 0, "inserted": 0, "skipped": 0, "currentMaxOriginSeq": -1}),
                )
            }
            other => panic!("unexpected request {other:?}"),
        }
    });
    let exercise = |transport: &HttpRelayTransport, hosted: bool| {
        transport
            .blobs_have(BlobHaveRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
                sha256s: vec![sha256.clone()],
            })
            .expect("blob have");
        transport
            .upload_blob(BlobUploadRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
                sha256: sha256.clone(),
                bytes: bytes.clone(),
            })
            .expect("blob upload");
        let downloaded = transport
            .download_blobs(BlobDownloadBatchRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
                likely_small: false,
                blobs: vec![BlobDownloadSpec {
                    sha256: sha256.clone(),
                    limit_bytes: 1024,
                    part: None,
                }],
            })
            .expect("blob download");
        assert_eq!(
            downloaded.results[0].as_ref().map(|blob| &blob.bytes),
            Ok(&bytes)
        );
        assert_eq!(
            transport.lookup_log_coordinate(LogCoordinateRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
                origin_id: "owner".to_owned(),
                origin_seq: 2,
            }),
            Ok(LogCoordinateResponse::Absent)
        );
        let push = dohc_engine_sync::PushRequest {
            pending_large_files: false,
            work_references: Vec::new(),
            workspace_id: "ws".to_owned(),
            replication_epoch: "epoch".to_owned(),
            stream_identity: "stream".to_owned(),
            origin_id: "service-host:host".to_owned(),
            after_seq: -1,
            ops: Vec::new(),
        };
        if hosted {
            transport.push_hosted(push).expect("hosted push");
        } else {
            transport.push(push).expect("ordinary push");
        }
        std::mem::take(&mut *requests.lock().unwrap())
    };
    let routes = |prefix: &str| {
        [
            format!("POST {prefix}/blobs/have"),
            format!("PUT {prefix}/blobs/{sha256}"),
            format!("GET {prefix}/blobs/{sha256}"),
            format!("GET {prefix}/log/owner/2"),
            format!("POST {prefix}/log"),
        ]
    };
    assert_eq!(
        exercise(&transport(&server).hosted(), true),
        routes("/sync/ws/hosted")
    );
    assert_eq!(
        exercise(&transport(&server), false),
        routes("/sync/ws"),
        "an ordinary transport keeps the workspace routes"
    );
}

#[test]
fn a_hosted_transport_sends_nothing_to_an_ordinary_route() {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&requests);
    let server = FakeServer::start(move |request| {
        seen.lock().unwrap().push(request.target);
        TestResponse::json(500, json!({"ok": false}))
    });
    let hosted = transport(&server).hosted();
    let refused = Err::<(), _>(dohc_engine_sync::hosted_feed_only());
    let refusals = [
        hosted
            .push(dohc_engine_sync::PushRequest {
                pending_large_files: false,
                work_references: Vec::new(),
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
                origin_id: "service-host:host".to_owned(),
                after_seq: -1,
                ops: Vec::new(),
            })
            .map(drop),
        hosted
            .pull(PullRequest {
                include_work_references: true,
                reference_after: None,
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
                cursor: 0,
                limit: 1,
            })
            .map(drop),
        hosted
            .probe(ProbeRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
            })
            .map(drop),
        hosted
            .claim_workspace(ClaimRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
            })
            .map(drop),
        hosted
            .rotate_epoch(EpochRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
            })
            .map(drop),
        hosted
            .upload_key_envelope(KeyEnvelopeRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
                envelope_json: "{}".to_owned(),
                if_match: None,
            })
            .map(drop),
        hosted
            .download_key_envelope(KeyEnvelopeDownloadRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
            })
            .map(drop),
        hosted
            .share_log_push(ShareLogPushRequest {
                share_id: "share-1".to_owned(),
                origin_id: "member".to_owned(),
                ops: Vec::new(),
            })
            .map(drop),
        hosted
            .shared_channel_pull(SharedChannelRequest {
                include_work_references: true,
                reference_after: None,
                share_id: "share-1".to_owned(),
                channel_wire_id: "wire-1".to_owned(),
                origin_id: "member".to_owned(),
                cursor: 0,
                ops: Vec::new(),
            })
            .map(drop),
        hosted
            .share_view_pull(ShareViewRequest {
                include_work_references: true,
                reference_after: None,
                share_id: "share-1".to_owned(),
                cursor: 0,
                limit: 1,
            })
            .map(drop),
        hosted
            .share_blob(ShareBlobRequest {
                share_id: "share-1".to_owned(),
                sha256: "b".repeat(64),
            })
            .map(drop),
        hosted
            .share_blob_upload(dohc_engine_sync::ShareBlobUploadRequest {
                share_id: "share-1".to_owned(),
                sha256: "b".repeat(64),
                bytes: b"bytes".to_vec(),
            })
            .map(drop),
        hosted
            .share_proposal_submit(dohc_engine_sync::ShareProposalSubmitRequest {
                share_id: "share-1".to_owned(),
                submit_id: "submit".to_owned(),
                ops: Vec::new(),
            })
            .map(drop),
        hosted
            .share_collection_write(dohc_engine_sync::ShareCollectionWriteRequest {
                share_id: "share-1".to_owned(),
                submit_id: "submit".to_owned(),
                changes: Vec::new(),
            })
            .map(drop),
    ];
    for (index, refusal) in refusals.into_iter().enumerate() {
        assert_eq!(refusal, refused, "ordinary route {index}");
    }
    assert!(requests.lock().unwrap().is_empty(), "{requests:?}");
}

fn gzip_bytes(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(5));
    encoder.write_all(bytes).expect("gzip write");
    encoder.finish().expect("gzip finish")
}

#[test]
fn gzip_zip_bomb_exceeding_response_limits_is_rejected() {
    let bomb = gzip_bytes(&vec![0_u8; 256 * 1024]);
    assert!(
        bomb.len() < 1024,
        "test bomb must compress below the smallest response limit"
    );
    let oversized_error_gz = gzip_bytes(
        format!(
            r#"{{"code":"blob_not_found","padding":"{}"}}"#,
            "x".repeat(128 * 1024)
        )
        .as_bytes(),
    );
    assert!(oversized_error_gz.len() < 1024);
    let etag = "a".repeat(64);
    let server =
        FakeServer::start(
            move |request| match (request.method.as_str(), request.path()) {
                ("GET", path) if path.starts_with("/sync/ws/blobs/") => {
                    TestResponse::bytes(bomb.clone()).with_header("content-encoding", "gzip")
                }
                ("GET", "/sync/ws/keys") => TestResponse::bytes(bomb.clone())
                    .with_header("content-type", "application/json")
                    .with_header("content-encoding", "gzip")
                    .with_header("etag", &format!("\"{etag}\"")),
                ("PUT", "/sync/ws/keys") => TestResponse::bytes(bomb.clone())
                    .with_header("content-encoding", "gzip")
                    .with_header("etag", &format!("\"{etag}\"")),
                ("GET", "/sync/ws/log") => TestResponse {
                    status: 500,
                    headers: vec![
                        ("content-type".to_owned(), "application/json".to_owned()),
                        ("content-encoding".to_owned(), "gzip".to_owned()),
                    ],
                    body: oversized_error_gz.clone(),
                },
                other => panic!("unexpected request {other:?}"),
            },
        );
    let relay = transport(&server);
    let batch = relay
        .download_blobs(BlobDownloadBatchRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            likely_small: false,
            blobs: vec![BlobDownloadSpec {
                sha256: "b".repeat(64),
                limit_bytes: 1024,
                part: None,
            }],
        })
        .expect("batch returns per-blob result");
    assert_eq!(
        batch.results,
        vec![Err(RelayError::BlobTooLarge {
            constraint: "MAX_INGEST_BLOB_BYTES",
            limit_bytes: 1024,
            observed: ObservedBytes::AtLeast(1025),
        })]
    );
    assert_eq!(
        relay.download_key_envelope(KeyEnvelopeDownloadRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
        }),
        Err(RelayError::InvalidResponse)
    );
    assert_eq!(
        relay.upload_key_envelope(KeyEnvelopeRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            envelope_json: "{}".into(),
            if_match: None,
        }),
        Err(RelayError::InvalidResponse)
    );
    assert_eq!(
        probe(&relay),
        Err(RelayError::ServerInternal),
        "gzipped error body expanding past 64 KiB must be discarded rather than parsed"
    );
}

#[test]
fn a_file_kept_in_parts_comes_as_its_list_and_then_one_part_at_a_time() {
    let targets = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&targets);
    let server = FakeServer::start(move |request| {
        assert_eq!(request.header("x-dohc-file-parts"), Some("1"));
        seen.lock().unwrap().push(request.target.clone());
        let list =
            |body: Value| TestResponse::json(200, body).with_header("x-dohc-file-parts", "1");
        match request.path().trim_start_matches("/sync/ws/blobs/") {
            "film" if request.target.contains("part=1") => TestResponse::bytes(*b"second"),
            "film" => list(json!({"ok": true, "byteLength": 11, "partSha256s": ["a", "b"]})),
            "unreadable" => list(json!({"ok": true})),
            "endless" => list(json!({
                "ok": true, "byteLength": 11, "partSha256s": vec!["a"; 8 * 1024],
            })),
            // An ordinary JSON file, which only the header would make a list.
            "json" => TestResponse::json(200, json!({"byteLength": 1, "partSha256s": []})),
            other => panic!("unexpected blob {other}"),
        }
    });
    let blob = |sha256: &str, part| BlobDownloadSpec {
        sha256: sha256.to_owned(),
        limit_bytes: 1024 * 1024,
        part,
    };
    let results = transport(&server)
        .download_blobs(BlobDownloadBatchRequest {
            workspace_id: "ws".to_owned(),
            replication_epoch: "epoch".to_owned(),
            stream_identity: "stream".to_owned(),
            likely_small: false,
            blobs: vec![
                blob("film", None),
                blob("film", Some(1)),
                blob("unreadable", None),
                blob("json", None),
                blob("endless", None),
            ],
        })
        .expect("downloads")
        .results;

    let film = results[0].as_ref().unwrap();
    assert!(film.bytes.is_empty());
    let parts = film.parts.as_ref().expect("a list of parts");
    assert_eq!(parts.byte_length, 11);
    assert_eq!(parts.part_sha256s, ["a", "b"]);
    let second = results[1].as_ref().unwrap();
    assert_eq!(second.bytes, b"second");
    assert!(second.parts.is_none());
    assert!(matches!(results[2], Err(RelayError::InvalidResponse)));
    let json = results[3].as_ref().unwrap();
    assert!(json.parts.is_none() && json.bytes.starts_with(b"{"));
    assert!(matches!(results[4], Err(RelayError::InvalidResponse)));

    let targets = targets.lock().unwrap();
    assert!(!targets[0].contains("part="));
    assert!(targets[1].contains("part=1"));
}

#[test]
fn a_file_is_offered_by_its_parts_and_a_relay_without_them_says_so() {
    let server = FakeServer::start(|request| {
        assert_eq!(request.method, "PUT");
        assert_eq!(request.header("authorization"), Some("Bearer test-token"));
        assert_eq!(
            request.json(),
            json!({
                "objectId": "film-id", "versionId": "main",
                "byteLength": 11, "partSha256s": ["a", "b"],
            })
        );
        let refusal = |status, code: &str| {
            TestResponse::json(status, json!({"ok": false, "error": code, "code": code}))
        };
        match request.path().trim_start_matches("/sync/ws/files/") {
            "film" => TestResponse::json(200, json!({"ok": true, "missing": ["b"]})),
            "old-relay" => refusal(404, "not_found"),
            "no-room" => refusal(413, "quota_exceeded"),
            other => panic!("unexpected file {other}"),
        }
    });
    let offer = |sha256: &str| {
        transport(&server)
            .upload_file(FileUploadRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
                version_id: "main".to_owned(),
                object_id: "film-id".to_owned(),
                sha256: sha256.to_owned(),
                parts: FileParts {
                    byte_length: 11,
                    part_sha256s: vec!["a".to_owned(), "b".to_owned()],
                },
            })
            .map(|response| response.missing)
    };
    assert_eq!(offer("film").unwrap(), ["b"]);
    assert_eq!(offer("old-relay"), Err(RelayError::LargeFilesUnsupported));
    assert_eq!(offer("no-room"), Err(RelayError::QuotaExceeded));
}

/// A page of typed updates, with the bytes of each in its row when `sent` gives them.
fn typed_page(updates: &[Vec<u8>], sent: impl Fn(&[u8]) -> Option<String>) -> TestResponse {
    let rows = updates.iter().enumerate().map(|(seq, bytes)| {
        let mut row = remote_row(
            "peer",
            seq as i64,
            "ydoc.update",
            json!({
                "versionId": "main",
                "objectId": "note",
                "path": "note.md",
                "contentKind": "richdoc",
                "updateBlobSha256": hex_sha256(bytes),
                "lineageClaimId": "a".repeat(64),
                "isBaseState": false
            }),
        );
        if let Some(update) = sent(bytes) {
            row["update"] = json!(update);
        }
        row
    });
    log_page(rows.collect(), updates.len() as i64, false)
}

fn base64_of(bytes: &[u8]) -> String {
    base64::Engine::encode(&base64::engine::general_purpose::STANDARD, bytes)
}

/// Answers every download from `updates`, and counts the downloads.
fn typed_server(
    updates: Vec<Vec<u8>>,
    sent: impl Fn(&[u8]) -> Option<String> + Send + Sync + 'static,
) -> (FakeServer, Arc<Mutex<usize>>) {
    let downloads = Arc::new(Mutex::new(0));
    let counted = Arc::clone(&downloads);
    let server = FakeServer::start(move |request| {
        if let Some((_, digest)) = request.path().split_once("/blobs/") {
            *counted.lock().unwrap() += 1;
            let found = updates.iter().find(|bytes| hex_sha256(bytes) == digest);
            return TestResponse::bytes(found.expect("a known update").clone());
        }
        assert!(request.target.contains("updates=true"));
        typed_page(&updates, &sent)
    });
    (server, downloads)
}

#[test]
fn typed_updates_that_come_with_their_page_are_not_downloaded() {
    let updates: Vec<Vec<u8>> = (0..500).map(|key| format!("key {key}").into()).collect();
    let fetch = |sent: fn(&[u8]) -> Option<String>| {
        let (_scratch, path, mut engine) = open_store();
        seed_identity(&mut engine, &json!({}));
        let (server, downloads) = typed_server(updates.clone(), sent);
        RelaySyncClient::new(transport(&server))
            .fetch_pull(&mut engine, "ws", &NoFaults)
            .expect("fetch the page");
        // What a page brought is stored, and the cursor waits for its rows to apply.
        drop(engine);
        let engine = EngineStore::open(&path, 2_000).expect("reopen");
        assert!(read_relay_cursor(&engine, "ws").expect("cursor").is_none());
        for bytes in &updates {
            let stored = engine.get_binary_blob(&hex_sha256(bytes)).expect("read");
            assert_eq!(stored.as_ref(), Some(bytes));
        }
        *downloads.lock().unwrap()
    };
    assert_eq!(fetch(|bytes| Some(base64_of(bytes))), 0);
    // An older relay sends none, and one that can't be read counts as not sent.
    assert_eq!(fetch(|_| None), 500);
    assert_eq!(
        fetch(|bytes| Some(if bytes == b"key 7" {
            "not base64".to_owned()
        } else {
            base64_of(bytes)
        })),
        1
    );
}

#[test]
fn updates_over_the_page_or_row_limit_download_normally() {
    let mut updates = vec![vec![0; 1025]];
    updates.extend((1..=129).map(|n| vec![n; 1024]));
    let (server, downloads) = typed_server(updates, |b| Some(base64_of(b)));
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine, &json!({}));
    RelaySyncClient::new(transport(&server))
        .fetch_pull(&mut engine, "ws", &NoFaults)
        .expect("download the oversized row and the last update");
    assert_eq!(*downloads.lock().unwrap(), 2);
}

#[test]
fn a_page_only_supplies_downloads_for_its_own_stream_until_the_next_pull() {
    let bytes = b"typed".to_vec();
    let (server, downloads) = typed_server(vec![bytes.clone()], |b| Some(base64_of(b)));
    let relay = transport(&server);
    let page = PullRequest {
        workspace_id: "ws".into(),
        replication_epoch: "epoch".into(),
        stream_identity: "stream".into(),
        cursor: 0,
        limit: 1,
        include_work_references: false,
        reference_after: None,
    };
    let fetch = |ws: &str, epoch: &str, stream: &str, limit_bytes| {
        relay
            .download_blobs(BlobDownloadBatchRequest {
                workspace_id: ws.into(),
                replication_epoch: epoch.into(),
                stream_identity: stream.into(),
                likely_small: true,
                blobs: vec![BlobDownloadSpec {
                    sha256: hex_sha256(&bytes),
                    limit_bytes,
                    part: None,
                }],
            })
            .unwrap()
            .results
            .pop()
            .unwrap()
    };
    relay.pull(page.clone()).unwrap();
    assert_eq!(fetch("ws", "epoch", "stream", 5).unwrap().bytes, bytes);
    assert_eq!(*downloads.lock().unwrap(), 0);
    for (ws, epoch, stream) in [
        ("other", "epoch", "stream"),
        ("ws", "later", "stream"),
        ("ws", "epoch", "new"),
    ] {
        assert_eq!(fetch(ws, epoch, stream, 5).unwrap().bytes, bytes);
    }
    assert_eq!(*downloads.lock().unwrap(), 3);
    assert!(matches!(
        fetch("ws", "epoch", "stream", 4),
        Err(RelayError::BlobTooLarge { .. })
    ));
    // The server still returns rows for ws. Neither the old page nor the
    // rejected one can supply a later download on this transport.
    let before = *downloads.lock().unwrap();
    assert_eq!(
        relay.pull(PullRequest {
            workspace_id: "other".into(),
            ..page
        }),
        Err(RelayError::InvalidResponse)
    );
    for ws in ["ws", "other"] {
        assert_eq!(fetch(ws, "epoch", "stream", 5).unwrap().bytes, bytes);
    }
    assert_eq!(*downloads.lock().unwrap(), before + 2);
}

#[test]
fn a_typed_update_that_is_not_the_one_its_row_names_is_refused() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine, &json!({}));
    let update = b"typed".to_vec();
    let digest = hex_sha256(&update);
    let (server, downloads) = typed_server(vec![update], |_| Some(base64_of(b"wrong")));
    let fetched = RelaySyncClient::new(transport(&server)).fetch_pull(&mut engine, "ws", &NoFaults);
    assert!(matches!(fetched, Err(RelayError::BlobInvalid)));
    assert_eq!(*downloads.lock().unwrap(), 0);
    for name in [digest, hex_sha256(b"wrong")] {
        assert!(!engine.has_binary_blob(&name).expect("read"));
    }
    assert!(read_relay_cursor(&engine, "ws").expect("cursor").is_none());
}
