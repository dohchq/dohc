use std::collections::{BTreeSet, VecDeque};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use dohc_engine_storage::{EngineStore, NoFaults, StorageError, TxnOutcome, hex_sha256};
use dohc_engine_sync::{
    BlobDownloadBatchRequest, BlobDownloadSpec, BlobHaveRequest, BlobKind, BlobUploadRequest,
    ClaimRequest, EpochRequest, HostedPullRequest, HostedPullResponse, HostedScope,
    HostedScopeDocument, KeyEnvelopeDownloadRequest, KeyEnvelopeRequest, LogCoordinateRequest,
    LogCoordinateResponse, NoLiveLeases, ObservedBytes, ProbeRequest, PullRequest, RelayError,
    RelaySyncClient, RelayTransport, ReplicationEnvelope, ShareBlobRequest, ShareLogPushRequest,
    ShareReachSignatures, ShareReplicationEnvelope, ShareViewRequest, SharedChannelRequest,
    SyncPassOutcome, blob_ceiling, journal_local_replication_op, read_pushed_seq,
    read_relay_cursor,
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
        Self::start_with_workers(handler, false)
    }

    fn concurrent(handler: impl Fn(TestRequest) -> TestResponse + Send + Sync + 'static) -> Self {
        Self::start_with_workers(handler, true)
    }

    fn start_with_workers(
        handler: impl Fn(TestRequest) -> TestResponse + Send + Sync + 'static,
        concurrent: bool,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind fake relay");
        listener
            .set_nonblocking(true)
            .expect("nonblocking fake relay");
        let address = listener.local_addr().expect("fake relay address");
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let handler = Arc::new(handler);
        let thread = thread::spawn(move || {
            let mut workers = Vec::new();
            while !thread_stop.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        if stream.set_nonblocking(false).is_err() {
                            continue;
                        }
                        if let Ok(request) = read_request(&mut stream) {
                            let handler = Arc::clone(&handler);
                            let serve = move || {
                                let response = handler(request);
                                let _ = write_response(&mut stream, response);
                            };
                            if concurrent {
                                workers.push(thread::spawn(serve));
                            } else {
                                serve();
                            }
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(1));
                    }
                    Err(_) => break,
                }
            }
            for worker in workers {
                worker.join().expect("join fake relay worker");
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

#[test]
fn work_reference_mappings_round_trip_with_log_registration_and_pagination() {
    use dohc_engine_sync::{PushRequest, WorkReferenceMapping};
    let reference = "R".repeat(43);
    let mapping: WorkReferenceMapping = serde_json::from_value(json!({
        "reference": reference,
        "target": {"kind":"file", "versionId":"main", "objectId":"object"},
        "createdAtMs": 1,
    }))
    .unwrap();
    let expected = mapping.clone();
    let server = FakeServer::start(move |request| {
        assert_eq!(request.path(), "/sync/ws/log");
        if request.method == "POST" {
            assert_eq!(request.json()["workReferences"], json!([expected]));
            TestResponse::json(
                200,
                json!({
                    "accepted":0, "inserted":0, "skipped":0, "currentMaxOriginSeq":-1,
                    "registeredReferences":[expected.reference],
                }),
            )
        } else {
            assert!(request.target.contains("referenceAfter=page-cursor"));
            assert!(request.target.contains("includeReferences=true"));
            TestResponse::json(
                200,
                json!({
                    "ops":[], "nextCursor":0, "hasMore":false,
                    "workReferences":[expected], "nextReferenceAfter":"next-page", "referenceHasMore":true,
                }),
            )
        }
    });
    let relay = transport(&server);
    let pushed = relay
        .push(PushRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            origin_id: "device".into(),
            after_seq: -1,
            ops: Vec::new(),
            work_references: vec![mapping.clone()],
        })
        .unwrap();
    assert_eq!(pushed.registered_references, vec![reference]);
    let pulled = relay
        .pull(PullRequest {
            include_work_references: true,
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            cursor: 0,
            limit: 128,
            reference_after: Some("page-cursor".into()),
        })
        .unwrap();
    assert_eq!(pulled.work_references, vec![mapping]);
    assert_eq!(pulled.next_reference_after.as_deref(), Some("next-page"));
    assert!(pulled.reference_has_more);
}

fn batch_uploads() -> Vec<BlobUploadRequest> {
    (0..4)
        .map(|index| {
            let bytes = format!("batch blob {index}").into_bytes();
            BlobUploadRequest {
                workspace_id: "ws".into(),
                replication_epoch: "epoch".into(),
                stream_identity: "stream".into(),
                sha256: hex_sha256(&bytes),
                bytes,
            }
        })
        .collect()
}

#[test]
fn upload_batch_joins_every_worker_after_a_failure() {
    use std::sync::{Condvar, mpsc};
    let (started, starts) = mpsc::channel();
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let held = Arc::clone(&gate);
    let finished = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let completed = Arc::clone(&finished);
    let server = FakeServer::concurrent(move |request| {
        started.send(()).unwrap();
        if request.body == b"batch blob 0" {
            return TestResponse::json(403, json!({"ok": false}));
        }
        let (lock, ready) = &*held;
        let (open, timeout) = ready
            .wait_timeout_while(lock.lock().unwrap(), Duration::from_secs(5), |open| !*open)
            .unwrap();
        assert!(*open && !timeout.timed_out(), "worker was not released");
        completed.fetch_add(1, Ordering::SeqCst);
        TestResponse::json(200, json!({"ok": true}))
    });
    let transport = transport(&server);
    let (sent, result) = mpsc::channel();
    let upload = thread::spawn(move || sent.send(transport.upload_blobs(batch_uploads())).unwrap());
    for _ in 0..4 {
        starts
            .recv_timeout(Duration::from_secs(5))
            .expect("all workers start");
    }
    let early = result.try_recv();
    *gate.0.lock().unwrap() = true;
    gate.1.notify_all();
    upload.join().unwrap();
    assert!(
        matches!(early, Err(mpsc::TryRecvError::Empty)),
        "batch returned while PUTs were held"
    );
    assert_eq!(result.recv().unwrap(), Err(RelayError::Forbidden));
    assert_eq!(finished.load(Ordering::SeqCst), 3);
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
fn push_conflict_probes_empty_ops_rewinds_and_retries_once() {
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
    let calls = Arc::new(Mutex::new(Vec::new()));
    let handler_calls = Arc::clone(&calls);
    let server = FakeServer::start(move |request| {
        let body = request.json();
        let ops = body["ops"].as_array().expect("ops");
        let call_index = {
            let mut calls = handler_calls.lock().expect("calls");
            calls.push(ops.len());
            calls.len()
        };
        match call_index {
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
            _ => {
                let current = ops.last().and_then(|op| op["originSeq"].as_i64()).unwrap();
                TestResponse::json(
                    200,
                    json!({
                        "ok": true,
                        "accepted": ops.len(),
                        "inserted": ops.len(),
                        "skipped": 0,
                        "currentMaxOriginSeq": current
                    }),
                )
            }
        }
    });
    let outcome = RelaySyncClient::new(transport(&server))
        .push_workspace(
            &mut engine,
            "ws",
            &NoFaults,
            &dohc_engine_sync::NoLiveLeases,
            1_000,
            0,
        )
        .expect("rewind retry");
    assert!(matches!(
        outcome,
        SyncPassOutcome::Complete { pushed: 2, .. }
    ));
    assert_eq!(*calls.lock().expect("calls"), [1, 0, 2]);
    assert_eq!(
        read_pushed_seq(&engine, "ws", "local").expect("pushed seq"),
        1
    );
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
fn pull_rejects_rows_without_the_mandatory_relay_sequence() {
    let server = FakeServer::start(|_| {
        log_page(
            vec![json!({
                "workspaceId": "ws",
                "originId": "peer",
                "originSeq": 0,
                "opKind": "workspace.init",
                "payload": {},
                "recordedAtMs": 1
            })],
            1,
            false,
        )
    });
    let error = transport(&server)
        .pull(PullRequest {
            include_work_references: true,
            reference_after: None,
            workspace_id: "ws".to_owned(),
            replication_epoch: "epoch".to_owned(),
            stream_identity: "stream".to_owned(),
            cursor: 0,
            limit: 1,
        })
        .expect_err("every pulled workspace row needs a relaySeq");
    assert_eq!(error, RelayError::InvalidResponse);
}

#[test]
fn exact_log_coordinate_lookup_is_authenticated_and_preserves_relay_order() {
    let server = FakeServer::start(|request| {
        assert_eq!(request.method, "GET");
        assert_eq!(request.path(), "/sync/ws/log/peer%2Fdevice/7");
        assert_eq!(request.header("authorization"), Some("Bearer test-token"));
        assert!(request.target.contains("replicationEpoch=epoch"));
        assert!(request.target.contains("streamIdentity=stream"));
        TestResponse::json(
            200,
            json!({
                "ok": true,
                "status": "present",
                "op": {
                    "relaySeq": 11,
                    "workspaceId": "ws",
                    "originId": "peer/device",
                    "originSeq": 7,
                    "opKind": "workspace.init",
                    "payload": {},
                    "recordedAtMs": 1
                }
            }),
        )
    });
    let response = transport(&server)
        .lookup_log_coordinate(LogCoordinateRequest {
            workspace_id: "ws".to_owned(),
            replication_epoch: "epoch".to_owned(),
            stream_identity: "stream".to_owned(),
            origin_id: "peer/device".to_owned(),
            origin_seq: 7,
        })
        .expect("lookup exact relay coordinate");
    let LogCoordinateResponse::Present(envelope) = response else {
        panic!("expected a present coordinate");
    };
    assert_eq!(envelope.relay_seq, Some(11));
}

#[test]
fn direct_transport_rejects_an_oversized_outbound_payload_before_io() {
    let server = FakeServer::start(|_| panic!("oversized payload reached the network"));
    let overhead = br#"{"data":""}"#.len();
    let payload =
        json!({"data": "x".repeat(dohc_engine_sync::MAX_PAYLOAD_JSON_BYTES - overhead + 1)});
    let error = transport(&server)
        .push(dohc_engine_sync::PushRequest {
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
fn every_relay_fixture_code_maps_to_its_rust_variant() {
    let fixture: Vec<Value> = serde_json::from_str(include_str!(
        "../../../services/sync-relay/relay-error-codes.json"
    ))
    .expect("relay error-code fixture");
    let cases = fixture
        .iter()
        .map(|entry| {
            let status = entry["status"].as_u64().expect("fixture status");
            let status = u16::try_from(status).expect("fixture status fits u16");
            let code = entry["code"].as_str().expect("fixture code").to_owned();
            (status, code)
        })
        .collect::<VecDeque<_>>();
    let expected = cases
        .iter()
        .map(|(_, code)| expected_relay_error(code))
        .collect::<Vec<_>>();
    let cases = Arc::new(Mutex::new(cases));
    let handler_cases = Arc::clone(&cases);
    let server = FakeServer::start(move |_| {
        let (status, code) = handler_cases
            .lock()
            .expect("error cases")
            .pop_front()
            .expect("planned error");
        TestResponse::json(status, json!({"ok": false, "code": code}))
    });
    let transport = transport(&server);
    for expected in expected {
        let actual = transport
            .probe(ProbeRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch-1".to_owned(),
                stream_identity: "stream-1".to_owned(),
            })
            .expect_err("planned relay error");
        assert_eq!(actual, expected);
    }
    assert!(cases.lock().expect("error cases").is_empty());
}

fn expected_relay_error(code: &str) -> RelayError {
    match code {
        "ambiguous_selector" => RelayError::AmbiguousSelector,
        "api_version_too_new" => RelayError::ApiVersionTooNew,
        "api_version_too_old" => RelayError::ApiVersionTooOld,
        "app_collection_missing" => RelayError::HttpStatus(410),
        "authorship_mismatch" => RelayError::AuthorshipMismatch,
        "bad_request" | "empty_selector" | "invalid_access" | "invalid_path"
        | "invalid_version" | "secret_path" | "too_many_paths" => RelayError::BadRequest,
        "workspace_name_required" => RelayError::BadRequest,
        "blob_missing" => RelayError::BlobReferenceMissing,
        "blob_not_found" => RelayError::BlobMissing,
        "conflict"
        | "dependents_changed"
        | "direct_message_id_taken"
        | "direct_staged_limit_reached"
        | "link_name_already_set"
        | "member_exists"
        | "member_removed"
        | "notice_list_full"
        | "restore-in-progress"
        | "edits-pending"
        | "host-diverged"
        | "host-paused"
        | "host-no-edit-grant"
        | "host-moved"
        | "host-start-failed"
        | "host-not-loaded"
        | "proposal-file-live"
        | "stale"
        | "workspace_full"
        | "workspace_share_managed" => RelayError::Conflict,
        "collection_write_rate_limited" | "direct_rate_limited" | "held_read_busy" => {
            RelayError::HttpStatus(429)
        }
        "direct_attachment_limit_reached" | "direct_limit_reached" | "discussion_limit_reached" => {
            RelayError::QuotaExceeded
        }
        "discussion_rate_limited" => RelayError::DiscussionRateLimited,
        "epoch_superseded" => RelayError::EpochSuperseded,
        "identity_not_recognized" => RelayError::IdentityNotRecognized,
        "identity_required" => RelayError::IdentityRequired,
        "internal_error" => RelayError::ServerInternal,
        "invalid_chat" => RelayError::InvalidChannel,
        "key_envelope_not_found" => RelayError::KeyEnvelopeMissing,
        "direct_blocked"
        | "link_discussion_blocked"
        | "link_discussion_paused"
        | "members_forbidden"
        | "notice_refused"
        | "personal_agent_edit_needed"
        | "personal_agent_not_collection"
        | "personal_agent_out_of_reach"
        | "personal_agent_view_only"
        | "sign_in_again" => RelayError::Forbidden,
        "link_read_rate_limited" => RelayError::LinkReadRateLimited,
        "method_not_allowed" => RelayError::MethodNotAllowed,
        "not_found" | "server_copies_off" | "share_access_removed" => {
            RelayError::WorkspaceUnavailable
        }
        "automation_host_rate_limited" | "notice_rate_limited" => RelayError::HttpStatus(429),
        "automation_press_rate_limited" => RelayError::HttpStatus(429),
        "dataset_kept_by_owner" => RelayError::HttpStatus(404),
        "payload_too_large" => RelayError::PayloadTooLarge,
        "personal_agent_unavailable" => RelayError::HttpStatus(503),
        "presence_capacity" => RelayError::PresenceCapacity,
        "quota_exceeded" => RelayError::QuotaExceeded,
        "self_share" => RelayError::SelfShare,
        "server_busy" => RelayError::ServerBusy,
        "settlement_proof_budget" => RelayError::SettlementProofBudget,
        "share_access_rate_limited" => RelayError::ShareAccessRateLimited,
        "share_op_rejected" => RelayError::ShareOperationRejected,
        "share_read_only" => RelayError::ShareReadOnly,
        "stream_identity_mismatch" => RelayError::StreamIdentityMismatch,
        "unknown_chat_op" => RelayError::UnknownChatOperation,
        unknown => panic!("fixture code {unknown} needs an expected Rust variant"),
    }
}

#[test]
fn status_classes_and_all_transport_endpoints_preserve_auth_and_wire_shapes() {
    let seen = Arc::new(Mutex::new(BTreeSet::new()));
    let handler_seen = Arc::clone(&seen);
    let etag = "a".repeat(64);
    let handler_etag = etag.clone();
    let server = FakeServer::start(move |request| {
        assert_eq!(request.header("authorization"), Some("Bearer test-token"));
        assert_eq!(request.header("x-dohc-api-version"), Some("2"));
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
            blobs: vec![BlobDownloadSpec {
                sha256: "b".repeat(64),
                limit_bytes: dohc_engine_sync::MAX_INGEST_BLOB_BYTES,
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
fn only_body_coded_claim_404_is_a_refusal() {
    for (body, expected) in [
        (json!({}), RelayError::HttpStatus(404)),
        (
            json!({"code": "not_found"}),
            RelayError::WorkspaceUnavailable,
        ),
    ] {
        let server = FakeServer::start(move |_| TestResponse::json(404, body.clone()));
        assert_eq!(
            transport(&server).claim_workspace(ClaimRequest {
                workspace_id: "ws".to_owned(),
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
            }),
            Err(expected)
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
fn key_envelope_upload_rejects_an_oversized_ack_body() {
    let server = FakeServer::start(|_| {
        TestResponse::bytes(vec![b'x'; 64 * 1024 + 1]).with_header("etag", "\"etag\"")
    });
    let error = transport(&server)
        .upload_key_envelope(KeyEnvelopeRequest {
            workspace_id: "ws".to_owned(),
            replication_epoch: "epoch".to_owned(),
            stream_identity: "stream".to_owned(),
            envelope_json: "{}".to_owned(),
            if_match: None,
        })
        .expect_err("oversized key ack");
    assert_eq!(
        error,
        RelayError::InvalidResponse,
        "restoring the log-page budget accepts a ~133 MiB key ack"
    );
}

#[test]
fn pull_names_the_text_ceiling_for_an_oversized_relay_blob() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine, &json!({}));
    let (constraint, limit_bytes) = blob_ceiling(BlobKind::Text);
    let oversized = vec![b'a'; limit_bytes + 1];
    let sha256 = hex_sha256(&oversized);
    let handler_sha = sha256.clone();
    let server = FakeServer::start(move |request| match request.path() {
        "/sync/ws/log" => log_page(
            vec![remote_row(
                "peer",
                0,
                "version.create",
                json!({
                    "versionId": "oversized-blob-version",
                    "name": "oversized-blob-version",
                    "kind": "named",
                    "forkVersionId": "main",
                    "forkMomentId": "fork-moment",
                    "createdAtMs": 1_500,
                    "forkSnapshots": [{
                        "objectId": "oversized-blob-object",
                        "objectCreatedAtMs": 1_100,
                        "path": "oversized-blob.md",
                        "blobSha256": handler_sha,
                        "byteLength": 7,
                        "updatedAtMs": 1_200,
                        "latestMomentId": "oversized-blob-object-moment",
                        "metadata": {"origin": "sync"}
                    }]
                }),
            )],
            1,
            false,
        ),
        path if path.starts_with("/sync/ws/blobs/") => TestResponse::bytes(oversized.clone()),
        _ => TestResponse::json(500, json!({"code": "internal_error"})),
    });
    // The served bytes hash to the requested sha256, so only the ceiling can
    // refuse them.
    assert_eq!(
        RelaySyncClient::new(transport(&server))
            .fetch_pull(&mut engine, "ws", &NoFaults)
            .map(|_| ()),
        Err(RelayError::BlobTooLarge {
            constraint,
            limit_bytes,
            observed: ObservedBytes::AtLeast(limit_bytes + 1),
        })
    );
    assert!(read_relay_cursor(&engine, "ws").expect("cursor").is_none());
}

#[test]
fn a_binary_blob_past_the_read_limit_names_the_binary_ceiling() {
    // The transport bounds a body without knowing the kind, so it can only name
    // the loosest ingest ceiling. The caller asked for a binary blob and knows
    // better. Reporting 10485760 here would send an agent to shrink its payload
    // to a size binary ingest still refuses.
    //
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine, &json!({}));
    let ingest_limit = dohc_engine_sync::MAX_INGEST_BLOB_BYTES;
    let (binary_constraint, binary_limit) = blob_ceiling(BlobKind::Binary);
    assert!(
        binary_limit < ingest_limit,
        "this test is only meaningful while the binary ceiling is tighter than \
         the loosest ingest ceiling"
    );
    let claimed = hex_sha256(b"a binary blob the relay serves far too much of");
    let handler_claimed = claimed.clone();
    let server = FakeServer::start(move |request| match request.path() {
        "/sync/ws/log" => log_page(
            vec![remote_row(
                "peer",
                0,
                "secret.file.put",
                json!({"ciphertextSha256": handler_claimed}),
            )],
            1,
            false,
        ),
        path if path.starts_with("/sync/ws/blobs/") => {
            TestResponse::bytes(vec![b'a'; ingest_limit + 4096])
        }
        _ => TestResponse::json(500, json!({"code": "internal_error"})),
    });
    let error = RelaySyncClient::new(transport(&server))
        .fetch_pull(&mut engine, "ws", &NoFaults)
        .expect_err("a binary body past the read limit is refused");
    assert_eq!(
        error,
        RelayError::BlobTooLarge {
            constraint: binary_constraint,
            limit_bytes: binary_limit,
            observed: ObservedBytes::AtLeast(binary_limit + 1),
        }
    );
    assert_ne!(
        binary_constraint, "MAX_INGEST_BLOB_BYTES",
        "the refusal must not name the transport's loosest ceiling"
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

const SCOPE_TOKEN: &str = "scope-2";

fn query(target: &str, key: &str) -> Vec<String> {
    target
        .split_once('?')
        .map_or("", |(_, query)| query)
        .split('&')
        .filter_map(|part| part.split_once('='))
        .filter(|(name, _)| *name == key)
        .map(|(_, value)| value.to_owned())
        .collect()
}

fn hosted_scope() -> Value {
    json!({"token": SCOPE_TOKEN, "documents": [{"objectId": "doc-a", "path": "a.md"}]})
}

/// `GET /hosted/log` as the relay's scoped feed answers it: a request without
/// the current scope learns it before any row, and a backfill of a document
/// outside the scope is a bad request.
fn hosted_feed(request: &TestRequest) -> TestResponse {
    assert_eq!(
        (request.method.as_str(), request.path()),
        ("GET", "/sync/ws/hosted/log")
    );
    let query = |key| query(&request.target, key);
    assert_eq!(request.header("authorization"), Some("Bearer test-token"));
    assert_eq!(query("replicationEpoch"), ["epoch"]);
    assert_eq!(query("streamIdentity"), ["stream"]);
    assert_eq!(query("limit"), ["50"]);
    let since: i64 = query("since")[0].parse().expect("since");
    if query("scope") != [SCOPE_TOKEN] {
        return TestResponse::json(
            200,
            json!({"ok": true, "scope": hosted_scope(), "ops": [], "nextCursor": since, "hasMore": false}),
        );
    }
    if query("object").iter().any(|object| object != "doc-a") {
        return TestResponse::json(
            400,
            json!({"ok": false, "code": "bad_request", "error": "object is not in this scope"}),
        );
    }
    // The page passed rows the feed withholds, so its cursor is past its last row.
    TestResponse::json(
        200,
        json!({
            "ok": true,
            "scope": hosted_scope(),
            "ops": [remote_row("owner", 4, "live.audit.application", json!({"objectId": "doc-a"}))],
            "nextCursor": 9,
            "hasMore": true
        }),
    )
}

fn hosted_pull(scope_token: Option<&str>, object_id: Option<&str>) -> HostedPullRequest {
    HostedPullRequest {
        workspace_id: "ws".to_owned(),
        replication_epoch: "epoch".to_owned(),
        stream_identity: "stream".to_owned(),
        scope_token: scope_token.map(str::to_owned),
        object_id: object_id.map(str::to_owned),
        cursor: 3,
        limit: 50,
    }
}

#[test]
fn a_hosted_pull_learns_the_scope_then_reads_its_rows_and_backfills() {
    let targets = Arc::new(Mutex::new(Vec::new()));
    let seen = Arc::clone(&targets);
    let server = FakeServer::start(move |request| {
        seen.lock().unwrap().push(request.target.clone());
        hosted_feed(&request)
    });
    let transport = transport(&server).hosted();
    let scope = HostedScope {
        token: SCOPE_TOKEN.to_owned(),
        documents: vec![HostedScopeDocument {
            object_id: "doc-a".to_owned(),
            path: "a.md".to_owned(),
        }],
    };

    for (learning, sent) in [
        (None, Vec::<String>::new()),
        (Some("scope-1"), vec!["scope-1".to_owned()]),
    ] {
        assert_eq!(
            transport.pull_hosted(hosted_pull(learning, None)),
            Ok(HostedPullResponse {
                scope: scope.clone(),
                ops: Vec::new(),
                next_cursor: 3,
                has_more: false,
            }),
            "a request under {learning:?} applies nothing and keeps its cursor"
        );
        let target = targets.lock().unwrap().last().unwrap().clone();
        assert_eq!(query(&target, "scope"), sent);
    }

    for backfill in [None, Some("doc-a")] {
        let page = transport
            .pull_hosted(hosted_pull(Some(SCOPE_TOKEN), backfill))
            .expect("a page under the current scope");
        assert_eq!(page.scope, scope);
        assert_eq!((page.next_cursor, page.has_more), (9, true));
        assert_eq!(page.ops.len(), 1);
        assert_eq!(
            (page.ops[0].workspace_id.as_str(), page.ops[0].relay_seq),
            ("ws", Some(5))
        );
        let target = targets.lock().unwrap().last().unwrap().clone();
        assert_eq!(
            query(&target, "object"),
            backfill.map(str::to_owned).into_iter().collect::<Vec<_>>()
        );
    }
    assert_eq!(
        transport.pull_hosted(hosted_pull(Some(SCOPE_TOKEN), Some("private"))),
        Err(RelayError::BadRequest)
    );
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
                blobs: vec![BlobDownloadSpec {
                    sha256: sha256.clone(),
                    limit_bytes: 1024,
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
fn hosted_feed_refusals_map_to_their_errors() {
    let server = FakeServer::start(|request| match (request.method.as_str(), request.path()) {
        ("POST", "/sync/ws/hosted/log") => TestResponse::json(
            403,
            json!({"ok": false, "code": "share_op_rejected", "error": "an op is outside the hosted documents"}),
        ),
        ("GET", "/sync/ws/hosted/log") => TestResponse::json(
            404,
            json!({"ok": false, "code": "not_found", "error": "not found"}),
        ),
        ("GET", _) => TestResponse::json(
            404,
            json!({"ok": false, "code": "blob_not_found", "error": "blob not found"}),
        ),
        other => panic!("unexpected request {other:?}"),
    });
    let hosted = transport(&server).hosted();
    let push = dohc_engine_sync::PushRequest {
        work_references: Vec::new(),
        workspace_id: "ws".to_owned(),
        replication_epoch: "epoch".to_owned(),
        stream_identity: "stream".to_owned(),
        origin_id: "service-host:host".to_owned(),
        after_seq: -1,
        ops: Vec::new(),
    };
    assert_eq!(
        hosted.push_hosted(push.clone()),
        Err(RelayError::ShareOperationRejected)
    );
    assert_eq!(
        hosted.pull_hosted(hosted_pull(None, None)),
        Err(RelayError::WorkspaceUnavailable),
        "a workspace the relay does not host"
    );
    let outside = hosted
        .download_blobs(BlobDownloadBatchRequest {
            workspace_id: "ws".to_owned(),
            replication_epoch: "epoch".to_owned(),
            stream_identity: "stream".to_owned(),
            blobs: vec![BlobDownloadSpec {
                sha256: "a".repeat(64),
                limit_bytes: 1024,
            }],
        })
        .expect("a batch answers per blob");
    assert_eq!(outside.results, vec![Err(RelayError::BlobMissing)]);

    let ordinary = transport(&server);
    assert_eq!(
        ordinary.pull_hosted(hosted_pull(None, None)),
        Err(dohc_engine_sync::no_hosted_feed())
    );
    assert_eq!(
        ordinary.push_hosted(push),
        Err(dohc_engine_sync::no_hosted_feed())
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

#[test]
fn share_blobs_widens_after_small_blobs_and_narrows_after_a_large_blob_or_a_failed_call() {
    const LARGE: std::ops::Range<usize> = 100..200;
    const MISSING: usize = 200;
    let asked = Arc::new(Mutex::new(0_usize));
    let served = Arc::clone(&asked);
    let server = FakeServer::concurrent(move |request| {
        let blob = usize::from_str_radix(request.path().rsplit('/').next().unwrap(), 16).unwrap();
        *served.lock().unwrap() += 1;
        if blob >= MISSING {
            return TestResponse::json(404, json!({"code": "not_found"}));
        }
        TestResponse::bytes(vec![
            0;
            if LARGE.contains(&blob) {
                1024 * 1024 + 1
            } else {
                1024
            }
        ])
    });
    let transport = transport(&server);
    let answers = |blobs: std::ops::Range<usize>| {
        transport
            .share_blobs(
                blobs
                    .map(|blob| ShareBlobRequest {
                        share_id: "share-1".to_owned(),
                        sha256: format!("{blob:064x}"),
                    })
                    .collect(),
            )
            .expect("share blobs")
            .into_iter()
            .map(|blob| blob.map(|blob| blob.bytes.len()).ok())
            .collect::<Vec<_>>()
    };

    assert_eq!(answers(0..8), [Some(1024)], "a transport's first call");
    assert_eq!(answers(1..9), [Some(1024); 8], "after a small blob");
    assert_eq!(
        answers(100..102),
        [Some(1024 * 1024 + 1); 2],
        "after small blobs"
    );
    assert_eq!(
        answers(102..110),
        [Some(1024 * 1024 + 1)],
        "after a blob over 1 MiB"
    );
    assert_eq!(answers(9..17), [Some(1024)], "after a blob over 1 MiB");
    assert_eq!(answers(200..208), [None; 8], "after a small blob");
    assert_eq!(
        answers(10..18),
        [Some(1024)],
        "after a call that read no blob"
    );
    assert_eq!(
        *asked.lock().unwrap(),
        22,
        "the transport asked the relay for a blob it did not answer"
    );
}

fn gzip_bytes(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::new(5));
    encoder.write_all(bytes).expect("gzip write");
    encoder.finish().expect("gzip finish")
}

fn gunzip_bytes(bytes: &[u8]) -> Vec<u8> {
    let mut decoder = flate2::read::GzDecoder::new(bytes);
    let mut out = Vec::new();
    decoder.read_to_end(&mut out).expect("gunzip read");
    out
}

#[test]
fn gzip_response_is_requested_and_decompressed_for_json_and_blobs() {
    let tiny_blob = b"tinyblob".to_vec();
    let shared_blob = "shared markdown line\n".repeat(200).into_bytes();
    let tiny_gz = gzip_bytes(&tiny_blob);
    let shared_gz = gzip_bytes(&shared_blob);
    assert!(
        tiny_gz.len() > tiny_blob.len(),
        "tiny gzipped blob should exceed uncompressed limit_bytes to prove wire overhead is allowed"
    );
    let log_json = serde_json::to_vec(&json!({
        "ok": true,
        "ops": [remote_row("peer", 0, "workspace.init", json!({"note": "a".repeat(2048)}))],
        "nextCursor": 1,
        "hasMore": false
    }))
    .unwrap();
    let log_gz = gzip_bytes(&log_json);
    let seen_accept = Arc::new(Mutex::new(Vec::new()));
    let recorded_accept = Arc::clone(&seen_accept);
    let server = FakeServer::start(move |request| {
        recorded_accept
            .lock()
            .unwrap()
            .push(request.header("accept-encoding").map(str::to_owned));
        match request.path() {
            "/sync/ws/log" => TestResponse {
                status: 200,
                headers: vec![
                    ("content-type".to_owned(), "application/json".to_owned()),
                    ("content-encoding".to_owned(), "gzip".to_owned()),
                ],
                body: log_gz.clone(),
            },
            path if path.starts_with("/sync/ws/blobs/") => {
                TestResponse::bytes(tiny_gz.clone()).with_header("content-encoding", "gzip")
            }
            path if path.starts_with("/sync/shares/share-1/blobs/") => {
                TestResponse::bytes(shared_gz.clone()).with_header("content-encoding", "gzip")
            }
            other => panic!("unexpected path {other}"),
        }
    });
    let relay = transport(&server);
    let page = relay
        .pull(PullRequest {
            include_work_references: false,
            reference_after: None,
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            cursor: 0,
            limit: 10,
        })
        .expect("gzipped JSON pull");
    assert_eq!(page.ops.len(), 1);
    assert_eq!(page.ops[0].payload["note"], "a".repeat(2048));

    let batch = relay
        .download_blobs(BlobDownloadBatchRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            blobs: vec![BlobDownloadSpec {
                sha256: hex_sha256(&tiny_blob),
                limit_bytes: tiny_blob.len(),
            }],
        })
        .expect("gzipped tiny blob download");
    assert_eq!(
        batch.results[0].as_ref().map(|blob| blob.bytes.as_slice()),
        Ok(tiny_blob.as_slice())
    );

    let shared = relay
        .share_blob(ShareBlobRequest {
            share_id: "share-1".into(),
            sha256: hex_sha256(&shared_blob),
        })
        .expect("gzipped share blob");
    assert_eq!(shared.bytes, shared_blob);

    let accepts = seen_accept.lock().unwrap();
    assert_eq!(accepts.len(), 3);
    assert!(
        accepts
            .iter()
            .all(|header| header.as_deref().is_some_and(|v| v.contains("gzip"))),
        "every request must advertise gzip in Accept-Encoding: {accepts:?}"
    );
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
            blobs: vec![BlobDownloadSpec {
                sha256: "b".repeat(64),
                limit_bytes: 1024,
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
fn outbound_request_gzip_is_negotiated_and_skips_small_and_incompressible_bodies() {
    use dohc_engine_sync::{
        PushRequest, ShareBlobUploadRequest, ShareCollectionWriteRequest, ShareProposalChange,
        ShareProposalSubmitRequest,
    };

    struct Captured {
        route: String,
        encoding: Option<String>,
        content_type: Option<String>,
        body: Vec<u8>,
    }

    let advertise_gzip = Arc::new(AtomicBool::new(false));
    let server_advertise = Arc::clone(&advertise_gzip);
    let captured = Arc::new(Mutex::new(Vec::<Captured>::new()));
    let recorded = Arc::clone(&captured);
    let server = FakeServer::start(move |request| {
        recorded.lock().unwrap().push(Captured {
            route: format!("{} {}", request.method, request.path()),
            encoding: request.header("content-encoding").map(str::to_owned),
            content_type: request.header("content-type").map(str::to_owned),
            body: request.body.clone(),
        });
        let mut response = match (request.method.as_str(), request.path()) {
            ("GET", "/sync/ws/log") => log_page(Vec::new(), 0, false),
            ("GET", "/sync/ws/hosted/log") => TestResponse::json(
                200,
                json!({"ok": true, "scope": hosted_scope(), "ops": [], "nextCursor": 0, "hasMore": false}),
            ),
            ("POST", "/sync/ws/log")
            | ("POST", "/sync/ws/hosted/log")
            | ("POST", "/sync/shares/share-1/log") => TestResponse::json(
                200,
                json!({"ok": true, "accepted": 1, "inserted": 1, "skipped": 0, "currentMaxOriginSeq": 0}),
            ),
            ("POST", "/sync/ws/blobs/have") => {
                TestResponse::json(200, json!({"ok": true, "missing": []}))
            }
            ("POST", "/sync/shares/share-1/proposals") => {
                TestResponse::json(200, json!({"ok": true, "proposalId": "p1", "ops": 1}))
            }
            ("POST", "/sync/shares/share-1/collection-writes") => {
                TestResponse::json(200, json!({"ok": true, "paths": ["docs/a.md"]}))
            }
            ("PUT", path) if path.contains("/blobs/") => {
                TestResponse::json(200, json!({"ok": true}))
            }
            other => panic!("unexpected request {other:?}"),
        };
        if server_advertise.load(Ordering::SeqCst) {
            response = response.with_header("accept-encoding", "gzip, zstd");
        } else {
            response = response.with_header("accept-encoding", "gzip;q=0, deflate");
        }
        response
    });

    let big_text = "compressible markdown content line\n".repeat(120);
    let big_blob = big_text.as_bytes().to_vec();
    let big_op = |payload: Value| ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: "ws".into(),
        origin_id: "local".into(),
        origin_seq: 0,
        relay_seq: None,
        op_kind: "probe".into(),
        payload,
        recorded_at_ms: 1,
    };

    // Before the relay advertises Accept-Encoding: gzip, uploads stay uncompressed.
    let relay = transport(&server);
    probe(&relay).expect("probe with q=0 header");
    relay
        .push(PushRequest {
            work_references: Vec::new(),
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            origin_id: "local".into(),
            after_seq: -1,
            ops: vec![big_op(json!({"text": big_text}))],
        })
        .expect("uncompressed push");
    relay
        .upload_blob(BlobUploadRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            sha256: hex_sha256(&big_blob),
            bytes: big_blob.clone(),
        })
        .expect("uncompressed blob");
    {
        let log = captured.lock().unwrap();
        assert_eq!(
            log[1].encoding, None,
            "push must stay raw before negotiation"
        );
        assert_eq!(
            log[2].encoding, None,
            "blob PUT must stay raw before negotiation"
        );
        assert_eq!(log[2].body, big_blob);
    }

    // Relay starts advertising Accept-Encoding: gzip, zstd.
    advertise_gzip.store(true, Ordering::SeqCst);
    probe(&relay).expect("learn relay accepts gzip");
    captured.lock().unwrap().clear();

    // Large JSON POSTs compress with Content-Encoding: gzip.
    relay
        .push(PushRequest {
            work_references: Vec::new(),
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            origin_id: "local".into(),
            after_seq: -1,
            ops: vec![big_op(json!({"text": big_text}))],
        })
        .expect("gzipped push");
    relay
        .share_log_push(ShareLogPushRequest {
            share_id: "share-1".into(),
            origin_id: "member".into(),
            ops: vec![ShareReplicationEnvelope {
                origin_id: "member".into(),
                origin_seq: 0,
                op_kind: "probe".into(),
                payload: json!({"text": big_text}),
                recorded_at_ms: 1,
            }],
        })
        .expect("gzipped share log push");
    let big_change = ShareProposalChange {
        based_on_path: Some(format!("docs/{}.md", "a".repeat(600))),
        based_on_blob_sha256: Some("a".repeat(64)),
        operation: "write".into(),
        after_path: Some(format!("docs/{}.md", "b".repeat(600))),
        after_blob_sha256: Some("b".repeat(64)),
        after_content_kind: Some("text".into()),
        after_byte_length: Some(42),
        recorded_at_ms: 1,
    };
    relay
        .share_proposal_submit(ShareProposalSubmitRequest {
            share_id: "share-1".into(),
            submit_id: "sub-1".into(),
            ops: vec![big_change.clone()],
        })
        .expect("gzipped proposal submit");
    relay
        .share_collection_write(ShareCollectionWriteRequest {
            share_id: "share-1".into(),
            submit_id: "sub-2".into(),
            changes: vec![big_change],
        })
        .expect("gzipped collection write");
    relay
        .blobs_have(BlobHaveRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            sha256s: (0..25).map(|i| format!("{i:064x}")).collect(),
        })
        .expect("gzipped blobs_have");

    // Hosted transport learns gzip from pull_hosted and compresses push_hosted.
    let hosted = transport(&server).hosted();
    hosted
        .pull_hosted(hosted_pull(None, None))
        .expect("hosted pull learns gzip");
    hosted
        .push_hosted(PushRequest {
            work_references: Vec::new(),
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            origin_id: "service-host:host".into(),
            after_seq: -1,
            ops: vec![big_op(json!({"text": big_text}))],
        })
        .expect("gzipped hosted push");

    // Small JSON stays uncompressed.
    relay
        .push(PushRequest {
            work_references: Vec::new(),
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            origin_id: "local".into(),
            after_seq: -1,
            ops: Vec::new(),
        })
        .expect("small push");

    // Large compressible blobs compress; magic-header & high-entropy blobs stay raw.
    relay
        .upload_blob(BlobUploadRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            sha256: hex_sha256(&big_blob),
            bytes: big_blob.clone(),
        })
        .expect("gzipped workspace blob");
    relay
        .share_blob_upload(ShareBlobUploadRequest {
            share_id: "share-1".into(),
            sha256: hex_sha256(&big_blob),
            bytes: big_blob.clone(),
        })
        .expect("gzipped share blob");

    let magic_samples: Vec<Vec<u8>> = [
        b"\x89PNG\r\n\x1a\n".as_slice(),
        b"\xFF\xD8\xFF\xE0",
        b"GIF89a",
        b"RIFF\x00\x00\x00\x00WEBP",
        b"\x1F\x8B\x08\x00",
        b"\x28\xB5\x2F\xFD",
        b"PK\x03\x04",
        b"%PDF-1.7",
        b"wOF2",
        b"\x00\x00\x00\x18ftypmp42",
        b"OggS",
        b"fLaC",
    ]
    .into_iter()
    .map(|prefix| {
        let mut bytes = prefix.to_vec();
        bytes.resize(4096, 0);
        bytes
    })
    .collect();
    for sample in &magic_samples {
        relay
            .upload_blob(BlobUploadRequest {
                workspace_id: "ws".into(),
                replication_epoch: "epoch".into(),
                stream_identity: "stream".into(),
                sha256: hex_sha256(sample),
                bytes: sample.clone(),
            })
            .expect("magic-header blob");
    }

    // Deterministic high-entropy incompressible bytes (chained SHA-256).
    let mut high_entropy = b"DATA".to_vec();
    let mut seed = b"entropy-seed".to_vec();
    while high_entropy.len() < 4096 {
        let digest = hex_sha256(&seed);
        for pair in digest.as_bytes().chunks_exact(2) {
            high_entropy.push(u8::from_str_radix(std::str::from_utf8(pair).unwrap(), 16).unwrap());
        }
        seed = digest.into_bytes();
    }
    relay
        .upload_blob(BlobUploadRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            sha256: hex_sha256(&high_entropy),
            bytes: high_entropy.clone(),
        })
        .expect("high-entropy blob");

    let log = captured.lock().unwrap();
    // Indices: 0..5 = 5 JSON POSTs, 5 = hosted pull, 6 = hosted push, 7 = small push,
    // 8 = workspace blob, 9 = share blob, 10..22 = 12 magic blobs, 22 = high-entropy blob.
    for index in [0_usize, 1, 2, 3, 4, 6] {
        let entry = &log[index];
        assert_eq!(
            entry.encoding.as_deref(),
            Some("gzip"),
            "{} should gzip",
            entry.route
        );
        assert_eq!(
            entry.content_type.as_deref(),
            Some("application/json"),
            "{}",
            entry.route
        );
        let decoded = gunzip_bytes(&entry.body);
        assert!(
            entry.body.len() < decoded.len(),
            "{} compressed must shrink",
            entry.route
        );
        let parsed: Value = serde_json::from_slice(&decoded).expect("decompressed valid JSON");
        assert!(parsed.is_object(), "{}", entry.route);
    }
    assert_eq!(
        log[7].encoding, None,
        "small JSON push must stay uncompressed"
    );
    for index in [8_usize, 9] {
        let entry = &log[index];
        assert_eq!(
            entry.encoding.as_deref(),
            Some("gzip"),
            "{} should gzip",
            entry.route
        );
        assert_eq!(
            entry.content_type.as_deref(),
            Some("application/octet-stream"),
            "{}",
            entry.route
        );
        assert!(entry.body.len() < big_blob.len(), "{}", entry.route);
        assert_eq!(gunzip_bytes(&entry.body), big_blob, "{}", entry.route);
    }
    for (offset, sample) in magic_samples.iter().enumerate() {
        let entry = &log[10 + offset];
        assert_eq!(
            entry.encoding, None,
            "magic sample {offset} on {} must skip gzip",
            entry.route
        );
        assert_eq!(&entry.body, sample);
    }
    let entropy_entry = &log[10 + magic_samples.len()];
    assert_eq!(
        entropy_entry.encoding, None,
        "incompressible high-entropy blob must stay uncompressed"
    );
    assert_eq!(entropy_entry.body, high_entropy);
}

#[test]
fn outbound_gzip_capability_persists_across_transports_and_falls_back_on_415() {
    use dohc_engine_sync::PushRequest;

    #[derive(Clone)]
    enum Mode {
        Advertise(String),
        RejectGzip415,
        RejectGzip400Rollback,
        Reject400WithAccept,
        NoAcceptHeader,
    }

    struct Seen {
        route: String,
        encoding: Option<String>,
        body: Vec<u8>,
    }

    let mode = Arc::new(Mutex::new(Mode::NoAcceptHeader));
    let server_mode = Arc::clone(&mode);
    let seen = Arc::new(Mutex::new(Vec::<Seen>::new()));
    let recorded = Arc::clone(&seen);
    let server = FakeServer::start(move |request| {
        let encoding = request.header("content-encoding").map(str::to_owned);
        recorded.lock().unwrap().push(Seen {
            route: format!("{} {}", request.method, request.path()),
            encoding: encoding.clone(),
            body: request.body.clone(),
        });
        let current = server_mode.lock().unwrap().clone();
        if matches!(current, Mode::RejectGzip415) && encoding.as_deref() == Some("gzip") {
            return TestResponse::json(415, json!({"ok": false, "code": "bad_request"}));
        }
        if matches!(current, Mode::RejectGzip400Rollback) && encoding.as_deref() == Some("gzip") {
            return TestResponse::json(400, json!({"ok": false, "code": "bad_request"}));
        }
        if matches!(current, Mode::Reject400WithAccept) {
            return TestResponse::json(400, json!({"ok": false, "code": "bad_request"}))
                .with_header("accept-encoding", "gzip, zstd");
        }
        let mut response = match (request.method.as_str(), request.path()) {
            ("GET", "/sync/ws/log") => log_page(Vec::new(), 0, false),
            ("POST", "/sync/ws/log") => TestResponse::json(
                200,
                json!({"ok": true, "accepted": 1, "inserted": 1, "skipped": 0, "currentMaxOriginSeq": 0}),
            ),
            ("PUT", path) if path.starts_with("/sync/ws/blobs/") => {
                TestResponse::json(200, json!({"ok": true}))
            }
            other => panic!("unexpected request {other:?}"),
        };
        if let Mode::Advertise(header) = current {
            response = response.with_header("accept-encoding", &header);
        }
        response
    });

    let big_text = "cross-transport gzip negotiation body\n".repeat(120);
    let big_blob = big_text.as_bytes().to_vec();
    let push_req = || PushRequest {
        work_references: Vec::new(),
        workspace_id: "ws".into(),
        replication_epoch: "epoch".into(),
        stream_identity: "stream".into(),
        origin_id: "local".into(),
        after_seq: -1,
        ops: vec![ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "ws".into(),
            origin_id: "local".into(),
            origin_seq: 0,
            relay_seq: None,
            op_kind: "probe".into(),
            payload: json!({"text": big_text}),
            recorded_at_ms: 1,
        }],
    };
    let blob_req = || BlobUploadRequest {
        workspace_id: "ws".into(),
        replication_epoch: "epoch".into(),
        stream_identity: "stream".into(),
        sha256: hex_sha256(&big_blob),
        bytes: big_blob.clone(),
    };

    // Malformed, NaN, zero, and out-of-range q-values must never opt into gzip.
    for header in [
        "gzip;q=0",
        "gzip;q=NaN",
        "gzip;q=bogus",
        "gzip;q=inf",
        "gzip;q=2.0",
    ] {
        *mode.lock().unwrap() = Mode::Advertise(header.to_owned());
        probe(&transport(&server)).expect("probe malformed q header");
        seen.lock().unwrap().clear();
        transport(&server)
            .push(push_req())
            .expect("uncompressed push after malformed q header");
        let log = seen.lock().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(
            log[0].encoding, None,
            "Accept-Encoding: {header} must not opt into outbound gzip"
        );
    }

    // Transport #1 learns gzip from pull; a brand-new Transport #2 to the same
    // URL immediately compresses its very first push without a warm-up request.
    *mode.lock().unwrap() = Mode::Advertise("gzip;q=0.5, zstd".to_owned());
    let first_transport = transport(&server);
    first_transport
        .pull(PullRequest {
            include_work_references: false,
            reference_after: None,
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            cursor: 0,
            limit: 10,
        })
        .expect("pull learns gzip capability");
    drop(first_transport);
    seen.lock().unwrap().clear();

    transport(&server)
        .push(push_req())
        .expect("fresh transport compresses first push");
    {
        let log = seen.lock().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].route, "POST /sync/ws/log");
        assert_eq!(
            log[0].encoding.as_deref(),
            Some("gzip"),
            "brand-new transport must reuse cached endpoint gzip capability"
        );
        let decoded: Value = serde_json::from_slice(&gunzip_bytes(&log[0].body)).unwrap();
        assert_eq!(decoded["ops"][0]["payload"]["text"], big_text);
    }

    // 415 fallback on JSON POST: retries once uncompressed and clears cache so
    // the next fresh transport sends raw on its first attempt.
    *mode.lock().unwrap() = Mode::RejectGzip415;
    seen.lock().unwrap().clear();
    transport(&server)
        .push(push_req())
        .expect("push succeeds via uncompressed retry after 415");
    {
        let log = seen.lock().unwrap();
        assert_eq!(
            log.len(),
            2,
            "415 must trigger exactly one uncompressed retry"
        );
        assert_eq!(log[0].encoding.as_deref(), Some("gzip"));
        assert_eq!(log[1].encoding, None);
        let decoded: Value = serde_json::from_slice(&log[1].body).unwrap();
        assert_eq!(decoded["ops"][0]["payload"]["text"], big_text);
    }
    seen.lock().unwrap().clear();
    transport(&server)
        .push(push_req())
        .expect("subsequent fresh transport sends uncompressed immediately");
    {
        let log = seen.lock().unwrap();
        assert_eq!(
            log.len(),
            1,
            "cached capability must be cleared after 415 so no second 415 occurs"
        );
        assert_eq!(log[0].encoding, None);
    }

    // 415 fallback on blob PUT works identically and clears cache.
    *mode.lock().unwrap() = Mode::Advertise("gzip, zstd".to_owned());
    probe(&transport(&server)).expect("re-learn gzip");
    *mode.lock().unwrap() = Mode::RejectGzip415;
    seen.lock().unwrap().clear();
    transport(&server)
        .upload_blob(blob_req())
        .expect("blob PUT succeeds via uncompressed retry after 415");
    {
        let log = seen.lock().unwrap();
        assert_eq!(log.len(), 2);
        assert_eq!(log[0].encoding.as_deref(), Some("gzip"));
        assert_eq!(log[1].encoding, None);
        assert_eq!(log[1].body, big_blob);
    }
    seen.lock().unwrap().clear();
    transport(&server)
        .upload_blob(blob_req())
        .expect("next fresh blob PUT sends uncompressed immediately");
    {
        let log = seen.lock().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].encoding, None);
        assert_eq!(log[0].body, big_blob);
    }

    // A 2xx response without Accept-Encoding: gzip (rolled-back relay) clears
    // cached capability for subsequent fresh transports.
    *mode.lock().unwrap() = Mode::Advertise("gzip, zstd".to_owned());
    probe(&transport(&server)).expect("re-learn gzip before rollback");
    *mode.lock().unwrap() = Mode::NoAcceptHeader;
    probe(&transport(&server)).expect("2xx without Accept-Encoding clears capability");
    seen.lock().unwrap().clear();
    transport(&server)
        .push(push_req())
        .expect("fresh transport after rollback stays uncompressed");
    {
        let log = seen.lock().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(
            log[0].encoding, None,
            "2xx without Accept-Encoding must clear cached gzip capability"
        );
    }

    // Rolled-back relay returning 400 (without Accept-Encoding: gzip) on a
    // compressed push retries uncompressed once and clears cached capability.
    *mode.lock().unwrap() = Mode::Advertise("gzip, zstd".to_owned());
    probe(&transport(&server)).expect("re-learn gzip before 400 rollback");
    *mode.lock().unwrap() = Mode::RejectGzip400Rollback;
    seen.lock().unwrap().clear();
    transport(&server)
        .push(push_req())
        .expect("push succeeds via uncompressed retry after 400 without Accept-Encoding");
    {
        let log = seen.lock().unwrap();
        assert_eq!(
            log.len(),
            2,
            "400 without Accept-Encoding must trigger exactly one uncompressed retry"
        );
        assert_eq!(log[0].encoding.as_deref(), Some("gzip"));
        assert_eq!(log[1].encoding, None);
    }
    seen.lock().unwrap().clear();
    transport(&server)
        .push(push_req())
        .expect("next fresh push after 400 rollback sends uncompressed immediately");
    {
        let log = seen.lock().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].encoding, None);
    }

    // A genuine 400 from a gzip-capable relay (carrying Accept-Encoding: gzip)
    // must neither retry nor clear the cached capability.
    *mode.lock().unwrap() = Mode::Advertise("gzip, zstd".to_owned());
    probe(&transport(&server)).expect("re-learn gzip before genuine 400");
    *mode.lock().unwrap() = Mode::Reject400WithAccept;
    seen.lock().unwrap().clear();
    assert!(transport(&server).push(push_req()).is_err());
    {
        let log = seen.lock().unwrap();
        assert_eq!(
            log.len(),
            1,
            "400 carrying Accept-Encoding: gzip must not retry uncompressed"
        );
        assert_eq!(log[0].encoding.as_deref(), Some("gzip"));
    }
    *mode.lock().unwrap() = Mode::Advertise("gzip, zstd".to_owned());
    seen.lock().unwrap().clear();
    transport(&server)
        .push(push_req())
        .expect("cached gzip capability survives a genuine 400");
    {
        let log = seen.lock().unwrap();
        assert_eq!(log.len(), 1);
        assert_eq!(log[0].encoding.as_deref(), Some("gzip"));
    }
}
