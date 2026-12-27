//! The session host's hosted replica through the daemon RPCs, against a relay
//! that serves only the hosted feed. Any other route fails the test.

use crate::common;

use common::http::{TestRequest, TestResponse, read_request, write_response};
use common::*;
use dohc_engine_protocol::{
    error::{ErrorCode, WireError},
    transport::{ConnectionOwner, EngineService as _, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_storage::hex_sha256;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::{
    ConfiguredLiveHostConfig, EngineService, live_application_ingress::LiveApplicationIngress,
    root_binding::write_root_binding,
};
use rusqlite::Connection;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

const BEARER: &str = "relay-test-token";
const WORKSPACE: &str = "hosted-ws";

#[derive(Default)]
struct HostedRelay {
    log: Vec<Value>,
    blobs: HashMap<String, Vec<u8>>,
    shared: BTreeMap<String, String>,
    revision: usize,
    epoch_log_floor: i64,
    requests: Vec<String>,
    pushed: Vec<Value>,
    /// Every empty push: the origin probe each `sync.createHostedReplica` sends.
    probes: Vec<Value>,
    /// Answer pushes with an origin maximum past what was sent.
    diverge: bool,
}

impl HostedRelay {
    fn new() -> Self {
        Self {
            log: vec![json!({
                "relaySeq": 1, "workspaceId": WORKSPACE, "originId": "owner", "originSeq": 0,
                "opKind": "workspace.init", "payload": {}, "recordedAtMs": 1_001,
            })],
            ..Self::default()
        }
    }

    fn token(&self) -> String {
        format!("scope-{}", self.revision)
    }

    fn share(&mut self, object_id: &str, path: &str) {
        self.shared.insert(object_id.to_owned(), path.to_owned());
        self.revision += 1;
    }

    fn unshare(&mut self, object_id: &str) {
        self.shared.remove(object_id);
        self.revision += 1;
    }

    fn create(&mut self, origin: &str, seq: i64, object_id: &str, path: &str, text: &str) {
        self.write(
            origin,
            seq,
            object_id,
            path,
            text,
            json!({"beforePresent": "absent"}),
        );
    }

    /// A text write of `object_id` at `path` replacing another object's head
    /// there: its id, text and latest moment. The relay holds only the after
    /// bytes.
    fn replace(
        &mut self,
        origin: &str,
        seq: i64,
        object_id: &str,
        path: &str,
        text: &str,
        before: (&str, &str, &str),
    ) {
        let (before_object_id, before_text, before_moment_id) = before;
        let before_sha256 = hex_sha256(before_text.as_bytes());
        self.write(
            origin,
            seq,
            object_id,
            path,
            text,
            json!({
                "payloadBeforeBlobSha256": before_sha256,
                "payloadBeforePath": path,
                "beforePresent": "present",
                "beforeObjectId": before_object_id,
                "beforeVersionId": "main",
                "beforePath": path,
                "beforeBlobSha256": before_sha256,
                "beforeContentKind": "text",
                "beforeUpdatedAtMs": 1_500,
                "beforeLatestMomentId": before_moment_id,
                "beforeMetadata": {"origin": "sync"}
            }),
        );
    }

    fn delete(
        &mut self,
        origin: &str,
        seq: i64,
        object_id: &str,
        path: &str,
        text: &str,
        before_moment_id: &str,
    ) {
        let sha256 = hex_sha256(text.as_bytes());
        self.write(
            origin,
            seq,
            object_id,
            path,
            text,
            json!({
                "operation": "delete",
                "payloadBeforeBlobSha256": sha256,
                "payloadBeforePath": path,
                "beforePresent": "present",
                "beforeObjectId": object_id,
                "beforeVersionId": "main",
                "beforePath": path,
                "beforeBlobSha256": sha256,
                "beforeContentKind": "text",
                "beforeUpdatedAtMs": 1_500,
                "beforeLatestMomentId": before_moment_id,
                "beforeMetadata": {"origin": "sync"}
            }),
        );
    }

    /// An ordinary rich document Y.Doc `update` of `object_id` at `path` on
    /// `lineage`, with its bytes on the relay. A base names its own lineage.
    fn ydoc(
        &mut self,
        origin: &str,
        seq: i64,
        object_id: &str,
        path: &str,
        update: &[u8],
        lineage: &str,
    ) {
        let sha256 = hex_sha256(update);
        self.blobs.insert(sha256.clone(), update.to_vec());
        let relay_seq = self.log.len() as i64 + 1;
        self.log.push(json!({
            "relaySeq": relay_seq, "workspaceId": WORKSPACE, "originId": origin,
            "originSeq": seq, "opKind": "ydoc.update",
            "payload": {"versionId": "main", "objectId": object_id, "path": path,
                "contentKind": "richdoc", "updateBlobSha256": sha256,
                "lineageClaimId": lineage, "isBaseState": sha256 == lineage},
            "recordedAtMs": 1_000 + relay_seq,
        }));
    }

    fn write(
        &mut self,
        origin: &str,
        seq: i64,
        object_id: &str,
        path: &str,
        text: &str,
        before: Value,
    ) {
        let sha256 = hex_sha256(text.as_bytes());
        self.blobs.insert(sha256.clone(), text.as_bytes().to_vec());
        let relay_seq = self.log.len() as i64 + 1;
        let mut payload = json!({
            "momentId": format!("moment-{origin}-{seq}"),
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
            "payloadAfterContentKind": "text",
            "payloadAfterByteLength": text.len(),
            "metadata": {"origin": "sync"}
        });
        for (name, value) in before.as_object().expect("before fields") {
            payload[name] = value.clone();
        }
        self.log.push(json!({
            "relaySeq": relay_seq,
            "workspaceId": WORKSPACE,
            "originId": origin,
            "originSeq": seq,
            "opKind": "moment.append",
            "payload": payload,
            "recordedAtMs": 1_000 + relay_seq,
        }));
    }

    fn respond(&mut self, request: &TestRequest) -> TestResponse {
        let route = request
            .path()
            .strip_prefix(&format!("/sync/{WORKSPACE}/hosted/"))
            .unwrap_or_else(|| panic!("a hosted replica left the hosted feed: {}", request.path()))
            .to_owned();
        match (request.method.as_str(), route.as_str()) {
            ("GET", "log") => self.page(request),
            ("POST", "log") => {
                let body: Value = serde_json::from_slice(&request.body).expect("push JSON");
                let ops = body["ops"].as_array().expect("push ops").clone();
                let origin = body["originId"].clone();
                if ops.is_empty() {
                    self.probes.push(body);
                } else {
                    self.pushed.push(body);
                }
                let last = self
                    .pushed
                    .iter()
                    .filter(|push| push["originId"] == origin)
                    .flat_map(|push| push["ops"].as_array().expect("push ops"))
                    .filter_map(|op| op["originSeq"].as_i64())
                    .max()
                    .unwrap_or(-1);
                TestResponse::json(json!({
                    "ok": true,
                    "accepted": ops.len(),
                    "inserted": ops.len(),
                    "skipped": 0,
                    "currentMaxOriginSeq": if self.diverge { last + 5 } else { last },
                }))
            }
            ("POST", "blobs/have") => {
                let body: Value = serde_json::from_slice(&request.body).expect("have JSON");
                let missing = body["sha256s"]
                    .as_array()
                    .expect("sha256s")
                    .iter()
                    .filter(|sha256| !self.blobs.contains_key(sha256.as_str().unwrap()))
                    .cloned()
                    .collect::<Vec<_>>();
                TestResponse::json(json!({"ok": true, "missing": missing}))
            }
            ("PUT", blob) => {
                let sha256 = blob.strip_prefix("blobs/").expect("blob route").to_owned();
                self.blobs.insert(sha256.clone(), request.body.clone());
                TestResponse::json(json!({
                    "ok": true, "workspaceId": WORKSPACE, "sha256": sha256,
                    "byteLength": request.body.len(), "alreadyHad": false
                }))
            }
            ("GET", blob) if blob.starts_with("blobs/") => {
                match self.blobs.get(blob.trim_start_matches("blobs/")) {
                    Some(bytes) => TestResponse::bytes(bytes.clone()),
                    None => TestResponse::json_with_status(
                        404,
                        json!({"ok": false, "code": "blob_not_found"}),
                    ),
                }
            }
            ("GET", coordinate) if coordinate.starts_with("log/") => {
                TestResponse::json(json!({"ok": true, "status": "absent"}))
            }
            other => panic!("unexpected hosted request {other:?}"),
        }
    }

    /// `GET /hosted/log`, as `serviceHostFeed.ts` answers it.
    fn page(&self, request: &TestRequest) -> TestResponse {
        assert_eq!(request.query("replicationEpoch"), ["epoch-2"]);
        assert_eq!(request.query("streamIdentity"), ["stream-2"]);
        let requested: i64 = request.query("since")[0].parse().expect("since");
        let scope = json!({
            "token": self.token(),
            "documents": self.shared.iter()
                .map(|(object_id, path)| json!({"objectId": object_id, "path": path}))
                .collect::<Vec<_>>(),
        });
        if request.query("scope") != [self.token().as_str()] {
            return TestResponse::json(
                json!({"ok": true, "scope": scope, "ops": [], "nextCursor": requested, "hasMore": false}),
            );
        }
        let object = request.query("object");
        let since = requested.max(self.epoch_log_floor);
        let scanned = self
            .log
            .iter()
            .filter(|row| row["relaySeq"].as_i64().unwrap() > since)
            .collect::<Vec<_>>();
        let ops = scanned
            .iter()
            .filter(|row| {
                let named = row["payload"]["objectId"].as_str();
                match (named, object.first()) {
                    (Some(named), Some(object)) => named == *object,
                    (Some(named), None) => self.shared.contains_key(named),
                    (None, None) => row["opKind"] == "workspace.init",
                    (None, Some(_)) => false,
                }
            })
            .cloned()
            .cloned()
            .collect::<Vec<_>>();
        let next = scanned
            .last()
            .map_or(requested, |row| row["relaySeq"].as_i64().unwrap());
        TestResponse::json(
            json!({"ok": true, "scope": scope, "ops": ops, "nextCursor": next, "hasMore": false}),
        )
    }
}

struct FakeRelay {
    base_url: String,
    state: Arc<Mutex<HostedRelay>>,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl FakeRelay {
    fn start(relay: HostedRelay) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind fake relay");
        listener
            .set_nonblocking(true)
            .expect("nonblocking fake relay");
        let address = listener.local_addr().expect("fake relay address");
        let state = Arc::new(Mutex::new(relay));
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
                        if let Ok(request) = read_request(&mut stream) {
                            assert_eq!(
                                request.header("authorization"),
                                Some("Bearer relay-test-token")
                            );
                            let mut relay = thread_state.lock().expect("relay state");
                            relay
                                .requests
                                .push(format!("{} {}", request.method, request.path()));
                            let response = relay.respond(&request);
                            drop(relay);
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
            state,
            stop,
            thread: Some(thread),
        }
    }

    fn relay(&self) -> std::sync::MutexGuard<'_, HostedRelay> {
        self.state.lock().expect("relay state")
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
            let joined = thread.join();
            if !std::thread::panicking() {
                joined.expect("join fake relay");
            }
        }
    }
}

fn hosted_service() -> EngineService {
    EngineService::with_hosted_feed_for_harness("hosted-relay")
}

struct Host {
    transport: InProcessTransport<EngineService>,
    handle: WorkspaceHandle,
    id: u64,
}

impl Host {
    async fn open(service: EngineService, scratch: &ScratchDir, relay: &FakeRelay) -> Self {
        let transport = InProcessTransport::new(Arc::new(service));
        write_root_binding(scratch.path(), TOKEN).expect("root binding");
        let handle = open_workspace(
            &transport,
            1,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": WORKSPACE,
                "captureMode": "none",
                "relay": {
                    "baseUrl": relay.base_url,
                    "bearerToken": BEARER,
                    "allowInsecureLoopbackForTests": true,
                },
            }),
        )
        .await;
        Self {
            transport,
            handle,
            id: 1,
        }
    }

    async fn reopen(mut self, scratch: &ScratchDir, relay: &FakeRelay) -> Self {
        self.call("workspace.close", json!({})).await;
        drop(self);
        Self::open(hosted_service(), scratch, relay).await
    }

    async fn error(&mut self, method: &str) -> (ErrorCode, String) {
        self.id += 1;
        let error = call_error(
            &self.transport,
            &self.handle,
            self.id,
            method,
            json!({"workspaceId": WORKSPACE}),
        )
        .await;
        (error.code, error.message)
    }
}

impl HostedReplica for Host {
    const MAX_PASSES: usize = 64;

    async fn call(&mut self, method: &str, params: Value) -> Value {
        self.id += 1;
        call(&self.transport, &self.handle, self.id, method, params).await
    }
}

trait HostedReplica {
    const MAX_PASSES: usize;

    async fn call(&mut self, method: &str, params: Value) -> Value;

    async fn create(&mut self) -> Value {
        self.call(
            "sync.createHostedReplica",
            json!({"workspaceId": WORKSPACE, "replicationEpoch": "epoch-2", "streamIdentity": "stream-2"}),
        )
        .await
    }

    async fn pull(&mut self) -> Value {
        self.call("sync.pullHosted", json!({"workspaceId": WORKSPACE}))
            .await
    }

    async fn commit_answer(&mut self, pending: &Value) -> Value {
        let params = json!({"workspaceId": WORKSPACE, "pendingCursor": pending});
        assert_eq!(
            self.call("sync.materializePendingCursor", params.clone())
                .await,
            json!({"materialized": true})
        );
        self.call("sync.commitCursor", params).await
    }

    /// Pass, materialize and commit until neither the feed nor a commit has
    /// anything more.
    async fn sync(&mut self) {
        // A pass backfills one document, so a scope of many takes a pass each.
        for _ in 0..Self::MAX_PASSES {
            let pass = self.pull().await;
            let mut more = pass["hasMore"] == true;
            if pass["pendingCursor"].is_object() {
                let commit = self.commit_answer(&pass["pendingCursor"]).await;
                assert_eq!(commit["committed"], true, "{commit}");
                assert_eq!(commit["retirement"], Value::Null, "{commit}");
                more |= commit["hasMore"] == true;
            }
            if !more {
                return;
            }
        }
        panic!("the hosted replica did not catch up");
    }
}

fn document_state(scratch: &ScratchDir, object_id: &str) -> Option<String> {
    let conn = Connection::open(engine_db_path(scratch).expect("db path")).expect("open db");
    conn.query_row(
        "SELECT state FROM hosted_documents WHERE workspace_id=?1 AND object_id=?2",
        [WORKSPACE, object_id],
        |row| row.get(0),
    )
    .ok()
}

fn journal_live_update(scratch: &ScratchDir, object_id: &str, path: &str, update: &[u8]) -> i64 {
    let mut conn = Connection::open(engine_db_path(scratch).expect("db path")).expect("open db");
    let tx = conn.transaction().expect("transaction");
    let sha256 = dohc_engine_storage::put_binary_blob(&tx, update).expect("update blob");
    let key = dohc_engine_collab::DocKey::new(WORKSPACE, "main", object_id).expect("doc key");
    let payload = dohc_engine_sync::ydoc_update_payload(
        &key,
        path,
        dohc_engine_collab::ContentKind::Richdoc,
        &sha256,
        &"0".repeat(64),
        None,
        None,
        false,
    );
    let seq: i64 = tx
        .query_row(
            "UPDATE hosted_replicas SET last_outbound_seq=last_outbound_seq+1 \
             WHERE workspace_id=?1 RETURNING last_outbound_seq",
            [WORKSPACE],
            |row| row.get(0),
        )
        .expect("next outbound sequence");
    tx.execute(
        "INSERT INTO replication_log \
         (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) \
         SELECT workspace_id,origin_id,?2,'ydoc.update',?3,3000,0 FROM sync_identity \
         WHERE workspace_id=?1",
        rusqlite::params![WORKSPACE, seq, payload.to_string()],
    )
    .expect("journal live update");
    tx.commit().expect("commit");
    seq
}

/// A relay whose epoch rotated after the workspace began: the feed reads
/// above its floor and never serves the original `workspace.init`.
fn rotated_relay() -> FakeRelay {
    let mut relay = HostedRelay::new();
    relay.epoch_log_floor = 1;
    relay.create("owner", 1, "doc-a", "a.md", "hosted a");
    relay.create("owner", 2, "private", "private.md", "private");
    relay.create("owner", 3, "doc-b", "b.md", "hosted b");
    relay.share("doc-a", "a.md");
    FakeRelay::start(relay)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_hosted_replica_pulls_its_documents_and_pushes_live_writes_to_the_hosted_feed() {
    let relay = rotated_relay();
    let scratch = ScratchDir::new().expect("scratch");
    let mut host = Host::open(hosted_service(), &scratch, &relay).await;
    assert_eq!(host.create().await, json!({"hosted": true}));
    assert_eq!(
        host.create().await,
        json!({"hosted": true}),
        "the same coordinate answers the same"
    );
    {
        let relay = relay.relay();
        assert_eq!(
            relay.requests,
            vec![format!("POST /sync/{WORKSPACE}/hosted/log"); 2],
            "each create probes the hosted log, and nothing else"
        );
        let origins = relay
            .probes
            .iter()
            .map(|probe| {
                assert_eq!(probe["ops"], json!([]));
                probe["originId"].as_str().expect("probe origin").to_owned()
            })
            .collect::<Vec<_>>();
        assert!(origins[0].starts_with("service-host:host_"), "{origins:?}");
        assert_eq!(origins[0], origins[1], "the replica keeps its origin");
    }

    let learned = host.pull().await;
    assert_eq!(
        (
            &learned["pendingCursor"],
            &learned["hasMore"],
            &learned["departed"]
        ),
        (&Value::Null, &json!(true), &json!([]))
    );
    host.sync().await;
    assert_eq!(document_state(&scratch, "doc-a").as_deref(), Some("ready"));
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("a.md")).expect("a.md"),
        "hosted a"
    );
    assert!(!scratch.path().join("private.md").exists());
    assert!(!scratch.path().join("b.md").exists());

    // A pass fetched before the scope moved commits nothing; the next pass
    // learns the new scope, and the document that joined backfills.
    let stale = host.pull().await;
    assert!(stale["pendingCursor"].is_object());
    relay.relay().share("doc-b", "b.md");
    let adopted = host.pull().await;
    assert_eq!(
        (&adopted["pendingCursor"], &adopted["hasMore"]),
        (&Value::Null, &json!(true))
    );
    let commit = host.commit_answer(&stale["pendingCursor"]).await;
    assert_eq!(commit["committed"], false, "{commit}");
    host.sync().await;
    assert_eq!(document_state(&scratch, "doc-b").as_deref(), Some("ready"));
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("b.md")).expect("b.md"),
        "hosted b"
    );

    assert_eq!(
        journal_live_update(&scratch, "doc-a", "a.md", b"live update"),
        0
    );
    let pushed = host
        .call("sync.push", json!({"workspaceId": WORKSPACE}))
        .await;
    assert_eq!(pushed["pushed"], 1);
    {
        let relay = relay.relay();
        let [push] = relay.pushed.as_slice() else {
            panic!("one hosted push: {:?}", relay.pushed);
        };
        assert!(
            push["originId"]
                .as_str()
                .is_some_and(|origin| origin.starts_with("service-host:host_")),
            "{push}"
        );
        assert_eq!(push["ops"][0]["opKind"], "ydoc.update");
        assert!(relay.blobs.contains_key(&hex_sha256(b"live update")));
        assert!(
            relay
                .requests
                .iter()
                .any(|request| request.starts_with("PUT /sync/hosted-ws/hosted/blobs/"))
        );
    }

    // The relay holds more of this origin than the replica wrote: a hard
    // failure, since a hosted origin is never rebased.
    relay.relay().diverge = true;
    journal_live_update(&scratch, "doc-a", "a.md", b"second live update");
    assert_eq!(
        host.error("sync.push").await,
        (ErrorCode::InvalidParams, "relay-origin-diverged".to_owned())
    );
    for method in ["sync.recoverOrigin", "sync.fetchPull"] {
        assert_eq!(
            host.error(method).await,
            (ErrorCode::InvalidParams, HOSTED_FEED_ONLY.to_owned()),
            "{method}"
        );
    }
}

const HOSTED_FEED_ONLY: &str = "invalid-input: a hosted replica uses only its hosted feed";

/// A document that leaves the scope parks once nothing of it is pending: its
/// head and file go, and the document that replaced it at its path takes it.
/// A file holding anything but its head is a bug in a service root, so
/// parking stops and names it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_departed_document_parks_and_frees_its_file_for_its_replacement() {
    let mut relay = HostedRelay::new();
    relay.create("owner", 1, "doc-b", "a.md", "hosted b");
    relay.share("doc-b", "a.md");
    let relay = FakeRelay::start(relay);
    let scratch = ScratchDir::new().expect("scratch");
    let mut host = Host::open(hosted_service(), &scratch, &relay).await;
    host.create().await;
    host.sync().await;
    let file = scratch.path().join("a.md");
    assert_eq!(std::fs::read_to_string(&file).expect("a.md"), "hosted b");

    {
        let mut relay = relay.relay();
        relay.unshare("doc-b");
        relay.replace(
            "owner",
            2,
            "doc-a",
            "a.md",
            "hosted a",
            ("doc-b", "hosted b", "moment-owner-1"),
        );
        relay.share("doc-a", "a.md");
    }
    std::fs::write(&file, "not the head").expect("write a.md");
    let (code, message) = host.error("sync.pullHosted").await;
    assert_eq!(code, ErrorCode::Internal);
    assert!(
        message.contains("hosted-file-unexpected: a.md"),
        "{message}"
    );
    assert_eq!(document_state(&scratch, "doc-b").as_deref(), Some("ready"));
    assert_eq!(
        std::fs::read_to_string(&file).expect("a.md"),
        "not the head"
    );

    // A commit lands whether or not parking after it fails, and says both.
    let commits = || {
        Connection::open(engine_db_path(&scratch).expect("db path"))
            .expect("open db")
            .query_row("SELECT cursor_commits FROM hosted_replicas", [], |row| {
                row.get::<_, i64>(0)
            })
            .expect("cursor commits")
    };
    let before = commits();
    for _ in 0..2 {
        let pass = host.pull().await;
        assert_eq!(pass["departed"], json!(["doc-b"]));
        let commit = host.commit_answer(&pass["pendingCursor"]).await;
        assert_eq!(commit["committed"], true, "{commit}");
        assert_eq!(commit["departed"], json!(["doc-b"]));
        assert_eq!(commit["retirement"]["code"], json!(ErrorCode::Internal));
        assert!(
            commit["retirement"]["message"]
                .as_str()
                .is_some_and(|message| message.contains("hosted-file-unexpected: a.md")),
            "{commit}"
        );
    }
    assert_eq!(commits(), before + 2);

    // With its head back on disk, doc-b parks after the next commit, and
    // doc-a's waiting write applies and takes the path. doc-b keeps its
    // object and history for its return.
    std::fs::write(&file, "hosted b").expect("write a.md");
    host.sync().await;
    assert_eq!(std::fs::read_to_string(&file).expect("a.md"), "hosted a");
    assert_eq!(document_state(&scratch, "doc-b").as_deref(), Some("parked"));
    assert_eq!(host.pull().await["departed"], json!([]));
    assert_eq!(document_state(&scratch, "doc-a").as_deref(), Some("ready"));
    let conn = Connection::open(engine_db_path(&scratch).expect("db path")).expect("open db");
    let (objects, heads, conflicts): (i64, i64, i64) = conn
        .query_row(
            "SELECT (SELECT COUNT(*) FROM file_objects WHERE object_id='doc-b'), \
                    (SELECT COUNT(*) FROM snapshots WHERE object_id='doc-b'), \
                    (SELECT COUNT(*) FROM conflicts)",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .expect("count");
    assert_eq!((objects, heads, conflicts), (1, 0, 0));
}

fn head_path(scratch: &ScratchDir, object_id: &str) -> Option<String> {
    let conn = Connection::open(engine_db_path(scratch).expect("db path")).expect("open db");
    conn.query_row(
        "SELECT path FROM snapshots WHERE workspace_id=?1 AND object_id=?2",
        [WORKSPACE, object_id],
        |row| row.get(0),
    )
    .ok()
}

/// The host applies the deletion of `x.md` and closes before materializing
/// it, then `doc-x` leaves the scope. `doc-x` has no heads for parking to
/// check, so parking finishes the deletion first. Otherwise `x.md` stays on
/// disk with no document.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_deletion_applied_before_a_restart_lands_when_its_document_parks() {
    let mut relay = HostedRelay::new();
    relay.create("owner", 1, "doc-x", "x.md", "hosted x");
    relay.share("doc-x", "x.md");
    let relay = FakeRelay::start(relay);
    let scratch = ScratchDir::new().expect("scratch");
    let mut host = Host::open(hosted_service(), &scratch, &relay).await;
    host.create().await;
    host.sync().await;
    let visible_entries = || {
        let mut names = names_in(scratch.path());
        names.retain(|name| !name.starts_with('.'));
        names
    };
    let file = scratch.path().join("x.md");
    assert_eq!(visible_entries(), ["x.md"]);
    assert_eq!(std::fs::read_to_string(&file).expect("x.md"), "hosted x");

    relay
        .relay()
        .delete("owner", 2, "doc-x", "x.md", "hosted x", "moment-owner-1");
    assert!(host.pull().await["pendingCursor"].is_object());
    assert_eq!(head_path(&scratch, "doc-x"), None, "the deletion applied");
    assert_eq!(visible_entries(), ["x.md"]);
    assert_eq!(
        std::fs::read_to_string(&file).expect("x.md"),
        "hosted x",
        "and never landed"
    );
    host = host.reopen(&scratch, &relay).await;

    relay.relay().unshare("doc-x");
    host.sync().await;
    assert_eq!(document_state(&scratch, "doc-x").as_deref(), Some("parked"));
    assert_eq!(visible_entries(), Vec::<String>::new());
}

/// The session host as it runs: a configured live host whose own connection
/// syncs the hosted replica under a real publication budget.
struct SessionHost {
    service: Arc<EngineService>,
    owner: ConnectionOwner,
    _ingress: LiveApplicationIngress,
    workspace: WorkspaceHandle,
    id: u64,
}

impl SessionHost {
    async fn start(scratch: &ScratchDir, relay: &FakeRelay) -> Self {
        let config: ConfiguredLiveHostConfig = serde_json::from_value(json!({
            "version": 1, "relayNamespace": "hosted-relay",
            "host": {"hostId": "host", "hostEpoch": 1, "instanceId": "instance",
                "connectionId": "connection"},
            "workspaces": [{"root": scratch.path(), "workspaceId": WORKSPACE, "maxRegistrations": 4,
                "relay": {"baseUrl": relay.base_url, "bearerToken": BEARER,
                    "allowInsecureLoopbackForTests": true}}],
            "ingress": {"aggregateBytes": 512 * 1024 * 1024,
                "applicationWorkingReserveBytes": 8 * 1024 * 1024, "maxUploads": 2,
                "uploadDeadlineMs": 30_000},
            "sync": {"policy": {"maxClientVectorBytes": 100_000, "maxHostVectorBytes": 100_000,
                "maxOutputBytes": 1_000_000, "maxReadBytes": 4_000_000},
                "workingReserveBytes": 4_000_000},
        }))
        .expect("host configuration");
        let (service, owner, ingress) = EngineService::configured_live_host(config)
            .await
            .expect("session host");
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(owner.handle());
        let hosts = service
            .call(ctx, request(1, "liveApplication.hosts", None, json!({})))
            .await
            .expect("hosts")
            .response
            .result;
        let workspace = serde_json::from_value(hosts["workspaces"][0]["workspaceHandle"].clone())
            .expect("workspace handle");
        Self {
            service,
            owner,
            _ingress: ingress,
            workspace,
            id: 1,
        }
    }

    fn context(&self) -> RequestContext {
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(self.owner.handle());
        ctx
    }

    async fn try_call(&mut self, method: &str, params: Value) -> Result<Value, WireError> {
        self.id += 1;
        let call = request(self.id, method, Some(self.workspace.clone()), params);
        service_call_with_busy_retry(&self.service, self.context(), call)
            .await
            .map(|response| response.response.result)
    }

    async fn register(&mut self, binding: &Value) -> Result<Value, WireError> {
        self.try_call("liveApplication.register", json!({"binding": binding}))
            .await
            .map(|registered| registered["registrationId"].clone())
    }

    async fn capture(&mut self, path: &str) -> Result<Value, (ErrorCode, String)> {
        let params = json!({"path": path, "maxBytes": 1_000_000});
        self.try_call("liveApplication.captureOwnerActivation", params)
            .await
            .map_err(|error| (error.code, error.message))
    }

    async fn stop(mut self) {
        self.try_call("liveApplication.detachWorkspace", json!({}))
            .await
            .expect("detach");
    }
}

impl HostedReplica for SessionHost {
    const MAX_PASSES: usize = 16;

    async fn call(&mut self, method: &str, params: Value) -> Value {
        self.try_call(method, params)
            .await
            .unwrap_or_else(|error| panic!("{method} request {} failed: {error:?}", self.id))
    }
}

/// The ready hold. Pause leaves `doc-b`'s live binding on the session host,
/// which keeps the owner's ordinary edit of its lineage queued, so its copy
/// here misses that edit. The queued edit holds it before the pass commits:
/// the pass reports it held, registration and capture say it is not ready,
/// and a restart keeps all of that. A refused edit of another lineage holds
/// nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unadmitted_owner_edit_holds_a_ready_document_across_a_restart() {
    let ydoc = dohc_engine_collab::Ydoc::wire();
    ydoc.richdoc_append_paragraph("hosted b");
    let base = ydoc.encode_full_state();
    let lineage = hex_sha256(&base);
    let mut relay = HostedRelay::new();
    relay.ydoc("owner", 1, "doc-b", "b.md", &base, &lineage);
    relay.share("doc-b", "b.md");
    let relay = FakeRelay::start(relay);
    let scratch = ScratchDir::new().expect("scratch");
    let mut host = SessionHost::start(&scratch, &relay).await;
    host.create().await;
    host.sync().await;
    assert_eq!(document_state(&scratch, "doc-b").as_deref(), Some("ready"));
    let binding = json!({
        "workspaceId": WORKSPACE, "mainVersionId": "main", "objectId": "doc-b",
        "lineageClaimId": lineage, "currentPath": "b.md",
        "selectorPaths": ["b.md"], "restoreFenceGeneration": 0,
    });
    host.register(&binding).await.expect("register");
    let rows = |scratch: &ScratchDir, table: &str| -> i64 {
        Connection::open(engine_db_path(scratch).expect("db path"))
            .expect("open db")
            .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .expect("rows")
    };
    let refused = |scratch: &ScratchDir| rows(scratch, "replication_refused_ydoc_blobs");
    let queued = |scratch: &ScratchDir| rows(scratch, "ydoc_deferred_updates");
    let unready = || Err((ErrorCode::Conflict, "hosted-document-unready".to_owned()));

    let elsewhere = dohc_engine_collab::Ydoc::wire().richdoc_append_paragraph("elsewhere");
    relay
        .relay()
        .ydoc("owner", 2, "doc-b", "b.md", &elsewhere, &"f".repeat(64));
    host.sync().await;
    assert_eq!(refused(&scratch), 1);
    assert_eq!(document_state(&scratch, "doc-b").as_deref(), Some("ready"));

    let edit = ydoc.richdoc_append_paragraph("edited while stopped");
    relay
        .relay()
        .ydoc("owner", 3, "doc-b", "b.md", &edit, &lineage);
    let pass = host.pull().await;
    let held = json!([{"objectId": "doc-b", "reason": "hosted-live-edit-unadmitted"}]);
    assert_eq!(pass["held"], held);
    assert_eq!((refused(&scratch), queued(&scratch)), (1, 1));
    assert_eq!(document_state(&scratch, "doc-b").as_deref(), Some("held"));
    assert_eq!(
        host.register(&binding)
            .await
            .map_err(|error| (error.code, error.message)),
        unready()
    );
    assert_eq!(host.capture("b.md").await, unready());
    host.stop().await;

    let mut host = SessionHost::start(&scratch, &relay).await;
    assert_eq!(document_state(&scratch, "doc-b").as_deref(), Some("held"));
    assert_eq!(host.capture("b.md").await, unready());
    let again = host.pull().await;
    assert_eq!(again["held"], held);
    host.sync().await;
    assert_eq!(document_state(&scratch, "doc-b").as_deref(), Some("held"));
    assert_eq!((refused(&scratch), queued(&scratch)), (1, 1));
}

fn hosted_store_state(scratch: &ScratchDir) -> String {
    let conn = Connection::open(engine_db_path(scratch).expect("db path")).expect("open db");
    conn.query_row(
        "SELECT json_array( \
           (SELECT json_group_array(json_array(scope_token,scope_generation,main_cursor,cursor_commits)) \
            FROM hosted_replicas), \
           (SELECT json_group_array(json_array(object_id,state,backfill_cursor)) FROM hosted_documents), \
           (SELECT COUNT(*) FROM replication_log), \
           (SELECT COUNT(*) FROM relay_deferred_ops), \
           (SELECT COUNT(*) FROM ydoc_deferred_updates))",
        [],
        |row| row.get(0),
    )
    .expect("hosted store state")
}

/// A hosted pull no live host names a feed for is refused before it reads
/// the feed or changes the store, so it cannot adopt a scope or apply work.
/// The same replica pulls once a feed is named.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_hosted_pull_no_live_host_configures_is_refused_before_it_reads_or_changes_anything() {
    let relay = rotated_relay();
    let scratch = ScratchDir::new().expect("scratch");
    let mut host = Host::open(EngineService::new(), &scratch, &relay).await;
    assert_eq!(host.create().await, json!({"hosted": true}));
    let requests = relay.relay().requests.len();
    let before = hosted_store_state(&scratch);
    assert_eq!(
        host.error("sync.pullHosted").await,
        (
            ErrorCode::Forbidden,
            "live host is not configured".to_owned()
        )
    );
    assert_eq!(
        relay.relay().requests.len(),
        requests,
        "the refused pull read nothing"
    );
    assert_eq!(
        hosted_store_state(&scratch),
        before,
        "the refused pull changed nothing"
    );

    host = host.reopen(&scratch, &relay).await;
    host.sync().await;
    assert_eq!(document_state(&scratch, "doc-a").as_deref(), Some("ready"));
}
