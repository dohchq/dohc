use crate::common;

use common::*;
use dohc_engine_protocol::{
    error::ErrorCode,
    transport::{EngineTransport, InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::EngineService;
use serde_json::{Value, json};
use std::sync::Arc;

async fn fixture(
    name: &str,
) -> (
    ScratchDir,
    InProcessTransport<EngineService>,
    WorkspaceHandle,
    String,
) {
    let (scratch, _service, transport, handle, workspace_id) = fixture_with_service(name).await;
    (scratch, transport, handle, workspace_id)
}

async fn fixture_with_service(
    name: &str,
) -> (
    ScratchDir,
    Arc<EngineService>,
    InProcessTransport<EngineService>,
    WorkspaceHandle,
    String,
) {
    let scratch = ScratchDir::new().expect("scratch");
    let workspace_id = format!("ws-conflicts-{name}");
    let service = Arc::new(EngineService::new());
    let transport = InProcessTransport::new(Arc::clone(&service));
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace_id,
            }),
        ),
    )
    .await
    .expect("open");
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        keyed_request(
            2,
            "versionedText.write",
            Some(handle.clone()),
            &format!("{name}-bootstrap"),
            json!({
                "versionId": "main",
                "path": "bootstrap.md",
                "text": "bootstrap",
                "origin": "api",
            }),
        ),
    )
    .await
    .expect("bootstrap versioned workspace");

    (scratch, service, transport, handle, workspace_id)
}

fn conflict_payload(workspace_id: &str, index: usize, text: &str) -> Value {
    let conflict_id = format!("conflict-{index:03}");
    let path = format!("conflict-{index:03}.md");
    let sha256 = dohc_engine_storage::hex_sha256(text.as_bytes());
    let state = json!({
        "path": path,
        "contentKind": "text",
        "snapshot": {
            "workspaceId": workspace_id,
            "versionId": "main",
            "objectId": format!("object-{index:03}"),
            "path": path,
            "text": text,
            "blobSha256": sha256,
            "updatedAtMs": index as i64 + 1,
            "latestMomentId": format!("moment-{index:03}"),
            "metadataOrigin": "sync",
        },
        "metadataSummary": null,
        "metadataCorrelationId": null,
    });
    json!({
        "conflict": {
            "id": conflict_id,
            "workspaceId": workspace_id,
            "path": path,
            "targetVersionId": "main",
            "sourceVersionId": "peer",
            "createdAtMs": index as i64 + 1,
            "updatedAtMs": index as i64 + 1,
            "status": "open",
            "chosenFrom": "current",
            "resolution": null,
            "metadata": {
                "origin": "sync",
                "summary": null,
                "correlationId": null,
            },
            "base": state,
            "current": state,
            "incoming": state,
        }
    })
}

async fn open_conflict(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    workspace_id: &str,
    index: usize,
    text: &str,
) {
    let opened = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            index as u64 + 2,
            "conflicts.open",
            Some(handle.clone()),
            conflict_payload(workspace_id, index, text),
        ),
    )
    .await
    .unwrap_or_else(|error| panic!("seed conflict {index}: {error:?}"));
    assert_eq!(opened.result["inserted"], true);
}

async fn open_workspace(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    workspace_id: &str,
    request_id: u64,
) -> WorkspaceHandle {
    let opened = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            request_id,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace_id,
            }),
        ),
    )
    .await
    .expect("open");
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        keyed_request(
            request_id + 1,
            "versionedText.write",
            Some(handle.clone()),
            &format!("{workspace_id}-bootstrap"),
            json!({
                "versionId": "main",
                "path": "bootstrap.md",
                "text": "bootstrap",
                "origin": "api",
            }),
        ),
    )
    .await
    .expect("bootstrap versioned workspace");

    handle
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflict_list_and_resolve_are_isolated_by_workspace() {
    let scratch_a = ScratchDir::new().expect("workspace A scratch");
    let scratch_b = ScratchDir::new().expect("workspace B scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let workspace_a_id = "ws-conflicts-isolation-a";
    let workspace_b_id = "ws-conflicts-isolation-b";
    let handle_a = open_workspace(&transport, &scratch_a, workspace_a_id, 1).await;
    let handle_b = open_workspace(&transport, &scratch_b, workspace_b_id, 10).await;

    open_conflict(&transport, &handle_a, workspace_a_id, 0, "workspace A").await;

    let workspace_b_conflicts = transport
        .call(
            RequestContext::unbounded(),
            request(
                20,
                "conflicts.list",
                Some(handle_b.clone()),
                json!({ "status": "open" }),
            ),
        )
        .await
        .expect("list workspace B conflicts");
    assert_eq!(workspace_b_conflicts.result["conflicts"], json!([]));

    let wrong_workspace_resolve = transport
        .call(
            RequestContext::unbounded(),
            request(
                21,
                "conflicts.resolve",
                Some(handle_b),
                json!({ "local": {
                    "conflictId": "conflict-000",
                    "resolution": "keep-current",
                    "objectId": "wrong-workspace-object",
                    "writeMomentId": "wrong-workspace-write",
                    "deleteMomentId": "wrong-workspace-delete",
                    "metadataOrigin": "api",
                    "nowMs": 100,
                }}),
            ),
        )
        .await
        .expect_err("workspace B must not resolve workspace A's conflict");
    assert_eq!(wrong_workspace_resolve.code, ErrorCode::InvalidParams);
    assert_eq!(wrong_workspace_resolve.message, "conflict-not-found");

    let workspace_a_conflicts = transport
        .call(
            RequestContext::unbounded(),
            request(
                22,
                "conflicts.list",
                Some(handle_a),
                json!({ "status": "open" }),
            ),
        )
        .await
        .expect("list workspace A conflicts after refused resolve");
    assert_eq!(
        workspace_a_conflicts.result["conflicts"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        workspace_a_conflicts.result["conflicts"][0]["id"],
        "conflict-000"
    );
    assert_eq!(
        workspace_a_conflicts.result["conflicts"][0]["status"],
        "open"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn absent_path_live_session_blocks_local_resolve_through_rpc() {
    let (_scratch, transport, handle, workspace_id) = fixture("absent-live-resolve").await;
    let path = "absent-live.md";
    let opened = transport
        .call(
            RequestContext::unbounded(),
            request(
                10,
                "ydoc.open",
                Some(handle.clone()),
                json!({
                    "versionId": "main",
                    "path": path,
                    "contentKind": "plaintext"
                }),
            ),
        )
        .await
        .expect("open absent path live");
    assert_eq!(opened.result["head"], "absent");
    let session_id = opened.result["sessionId"]
        .as_str()
        .expect("session id")
        .to_owned();
    let incoming_text = "reviewed incoming";
    let incoming_sha = dohc_engine_storage::hex_sha256(incoming_text.as_bytes());
    let absent = json!({
        "path": path,
        "contentKind": "text",
        "snapshot": null,
        "metadataSummary": null,
        "metadataCorrelationId": null
    });
    let incoming = json!({
        "path": path,
        "contentKind": "text",
        "snapshot": {
            "workspaceId": workspace_id,
            "versionId": "main",
            "objectId": "incoming-absent-live",
            "path": path,
            "text": incoming_text,
            "blobSha256": incoming_sha,
            "updatedAtMs": 20,
            "latestMomentId": "incoming-absent-live-moment",
            "metadataOrigin": "sync"
        },
        "metadataSummary": null,
        "metadataCorrelationId": null
    });
    transport
        .call(
            RequestContext::unbounded(),
            request(
                11,
                "conflicts.open",
                Some(handle.clone()),
                json!({ "conflict": {
                    "id": "absent-live-conflict",
                    "workspaceId": workspace_id,
                    "path": path,
                    "targetVersionId": "main",
                    "sourceVersionId": "peer",
                    "createdAtMs": 20,
                    "updatedAtMs": 20,
                    "status": "open",
                    "chosenFrom": "current",
                    "resolution": null,
                    // The engine refuses incoming text over an absent current side in
                    // a sync conflict, so this test uses a non-sync conflict.
                    "metadata": { "origin": "api" },
                    "base": absent,
                    "current": absent,
                    "incoming": incoming
                }}),
            ),
        )
        .await
        .expect("open absent-path conflict");
    let resolve_params = json!({ "local": {
        "conflictId": "absent-live-conflict",
        "resolution": "apply-incoming",
        "objectId": "resolved-absent-live",
        "writeMomentId": "resolved-absent-live-write",
        "deleteMomentId": "resolved-absent-live-delete",
        "metadataOrigin": "api",
        "nowMs": 30
    }});

    let refused = transport
        .call(
            RequestContext::unbounded(),
            request(
                12,
                "conflicts.resolve",
                Some(handle.clone()),
                resolve_params.clone(),
            ),
        )
        .await
        .expect_err("the root-scoped absent-path lease must block resolve");
    assert_eq!(refused.code, ErrorCode::InvalidParams);
    assert_eq!(refused.message, "invalid-input");

    transport
        .call(
            RequestContext::unbounded(),
            request(
                13,
                "ydoc.close",
                Some(handle.clone()),
                json!({ "sessionId": session_id, "settle": false }),
            ),
        )
        .await
        .expect("close absent-path session");
    let resolved = transport
        .call(
            RequestContext::unbounded(),
            request(14, "conflicts.resolve", Some(handle), resolve_params),
        )
        .await
        .expect("resolve retries after session close");
    assert_eq!(resolved.result["conflict"]["status"], "resolved");
    assert_eq!(resolved.result["write"]["snapshot"]["text"], incoming_text);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn resolve_refuses_a_stale_target_without_clobbering_the_newer_head() {
    let (_scratch, transport, handle, workspace_id) = fixture("stale-target").await;
    let path = "conflict-000.md";
    let current = transport
        .call(
            RequestContext::unbounded(),
            keyed_request(
                10,
                "versionedText.write",
                Some(handle.clone()),
                "seed-stale-current",
                json!({
                    "versionId": "main",
                    "objectId": "stale-object",
                    "path": path,
                    "text": "recorded current",
                    "momentId": "stale-recorded",
                    "origin": "api",
                    "nowMs": 10,
                }),
            ),
        )
        .await
        .expect("seed recorded current head");
    let snapshot = &current.result["snapshot"];
    let mut payload = conflict_payload(&workspace_id, 0, "incoming");
    payload["conflict"]["current"]["snapshot"] = json!({
        "workspaceId": snapshot["workspaceId"],
        "versionId": snapshot["versionId"],
        "objectId": snapshot["objectId"],
        "path": snapshot["path"],
        "text": snapshot["text"],
        "blobSha256": snapshot["blobSha256"],
        "updatedAtMs": snapshot["updatedAtMs"],
        "latestMomentId": snapshot["latestMomentId"],
        "metadataOrigin": snapshot["metadataOrigin"],
    });
    transport
        .call(
            RequestContext::unbounded(),
            request(11, "conflicts.open", Some(handle.clone()), payload),
        )
        .await
        .expect("open conflict against recorded head");
    transport
        .call(
            RequestContext::unbounded(),
            keyed_request(
                12,
                "versionedText.write",
                Some(handle.clone()),
                "advance-stale-current",
                json!({
                    "versionId": "main",
                    "objectId": "stale-object",
                    "path": path,
                    "text": "newer current",
                    "momentId": "stale-newer",
                    "origin": "api",
                    "nowMs": 20,
                }),
            ),
        )
        .await
        .expect("advance target after conflict opens");

    let stale = transport
        .call(
            RequestContext::unbounded(),
            request(
                13,
                "conflicts.resolve",
                Some(handle.clone()),
                json!({ "local": {
                    "conflictId": "conflict-000",
                    "resolution": "apply-incoming",
                    "objectId": "stale-resolution-object",
                    "writeMomentId": "stale-resolution-write",
                    "deleteMomentId": "stale-resolution-delete",
                    "metadataOrigin": "api",
                    "nowMs": 30,
                }}),
            ),
        )
        .await
        .expect_err("a changed target must make conflict resolution stale");
    assert_eq!(stale.code, ErrorCode::InvalidParams);
    assert_eq!(stale.message, "conflict-stale-target");

    let newer = transport
        .call(
            RequestContext::unbounded(),
            request(
                14,
                "versionedText.read",
                Some(handle.clone()),
                json!({ "versionId": "main", "path": path }),
            ),
        )
        .await
        .expect("read newer target after refused resolve");
    assert_eq!(newer.result["text"], "newer current");

    let conflicts = transport
        .call(
            RequestContext::unbounded(),
            request(
                15,
                "conflicts.list",
                Some(handle),
                json!({ "status": "open" }),
            ),
        )
        .await
        .expect("list open conflict after refused resolve");
    assert_eq!(conflicts.result["conflicts"].as_array().unwrap().len(), 1);
    assert_eq!(conflicts.result["conflicts"][0]["id"], "conflict-000");
    assert_eq!(conflicts.result["conflicts"][0]["status"], "open");
}

/// A question about a note whose file holds two joined saves, as sync leaves
/// it, and everything the wire says about it.
struct Asked {
    scratch: ScratchDir,
    transport: InProcessTransport<EngineService>,
    handle: WorkspaceHandle,
    next: std::cell::Cell<u64>,
}

const JOINED: &str = "- Suitcase, small bag\n";

impl Asked {
    async fn new(name: &str) -> Asked {
        let (scratch, transport, handle, workspace_id) = fixture(name).await;
        let next = std::cell::Cell::new(100);
        let asked = Asked {
            scratch,
            transport,
            handle,
            next,
        };
        let mut snapshots = Vec::new();
        for (moment, text) in [
            ("base", "- Bag\n"),
            ("mine", "- Suitcase\n"),
            ("moment-ydoc-apply-joined", JOINED),
        ] {
            snapshots.push(asked.writes(moment, text).await["snapshot"].clone());
        }
        let theirs = "- Small bag\n";
        let sha = dohc_engine_storage::hex_sha256(theirs.as_bytes());
        asked.sql(&format!(
            "INSERT INTO blobs VALUES ('{sha}',{},'{theirs}');
             INSERT INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms)
               VALUES ('{workspace_id}','me','epoch','stream',1)
               ON CONFLICT(workspace_id) DO UPDATE SET origin_id='me';
             CREATE TEMP TABLE theirs AS SELECT * FROM moments WHERE moment_id='mine';
             UPDATE theirs SET moment_id='theirs',after_blob_sha256='{sha}',
               moment_order=(SELECT MAX(moment_order)+1 FROM moments);
             INSERT INTO moments SELECT * FROM theirs;
             DELETE FROM replication_log;
             INSERT INTO replication_log SELECT workspace_id,
               CASE moment_id WHEN 'mine' THEN 'me' ELSE 'other' END,moment_order,'moment.append',
               json_object('momentId',moment_id,'versionId',version_id,'objectId',object_id),1,
               moment_id='theirs','applied' FROM moments WHERE moment_id IN ('mine','theirs');",
            theirs.len(),
        ));
        let side = |snapshot: &Value, moment: &str, text: &str| {
            json!({ "path": "plan.md", "contentKind": "text", "metadataSummary": null,
            "metadataCorrelationId": null, "snapshot": {
                "workspaceId": workspace_id, "versionId": "main", "objectId": "plan",
                "path": "plan.md", "text": text, "updatedAtMs": snapshot["updatedAtMs"],
                "blobSha256": dohc_engine_storage::hex_sha256(text.as_bytes()),
                "latestMomentId": moment, "metadataOrigin": snapshot["metadataOrigin"] } })
        };
        let mut payload = conflict_payload(&workspace_id, 0, theirs);
        payload["conflict"]["path"] = json!("plan.md");
        payload["conflict"]["base"] = side(&snapshots[0], "base", "- Bag\n");
        payload["conflict"]["current"] = side(&snapshots[2], "moment-ydoc-apply-joined", JOINED);
        payload["conflict"]["incoming"] = side(&snapshots[1], "theirs", theirs);
        asked
            .call("conflicts.open", None, payload)
            .await
            .expect("ask");
        asked
    }

    async fn call(
        &self,
        method: &str,
        key: Option<&str>,
        params: Value,
    ) -> Result<Value, dohc_engine_protocol::error::WireError> {
        let id = self.next.replace(self.next.get() + 1);
        let handle = Some(self.handle.clone());
        let request = match key {
            Some(key) => keyed_request(id, method, handle, key, params),
            None => request(id, method, handle, params),
        };
        let answered = self.transport.call(RequestContext::unbounded(), request);
        answered.await.map(|answer| answer.result)
    }

    async fn writes(&self, moment: &str, text: &str) -> Value {
        let params = json!({ "versionId": "main", "objectId": "plan", "path": "plan.md",
            "text": text, "momentId": moment, "origin": "api", "nowMs": 10 });
        let written = self.call("versionedText.write", Some(moment), params);
        written.await.expect("write the note")
    }

    fn sql(&self, statements: &str) {
        let db = engine_db_path(&self.scratch).expect("db path");
        let conn = rusqlite::Connection::open(db).expect("open the engine's database");
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .expect("wait");
        conn.execute_batch(statements).expect(statements);
    }

    async fn listed(&self) -> Value {
        let listed = self.call("conflicts.list", None, json!({ "status": "open" }));
        listed.await.expect("list")["conflicts"][0].clone()
    }

    async fn answers(
        &self,
        key: &str,
        resolution: &str,
        review: &Value,
        save: Option<&str>,
    ) -> Result<Value, dohc_engine_protocol::error::WireError> {
        let mut local = json!({ "conflictId": "conflict-000", "resolution": resolution,
            "objectId": "plan", "writeMomentId": "answer", "deleteMomentId": "answer-delete",
            "metadataOrigin": "api", "nowMs": 30, "reviewId": review });
        if let Some(save) = save {
            local["saveId"] = json!(save);
        }
        self.call("conflicts.resolve", Some(key), json!({ "local": local }))
            .await
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_answer_leaves_the_question_as_it_was() {
    let asked = Asked::new("refused-answer").await;
    asked.writes("edited", "- One bag\n").await;
    let before = asked.listed().await;
    // The write is the last step to refuse: History has its id already.
    let answer = json!({ "local": { "conflictId": "conflict-000",
        "resolution": "apply-incoming", "objectId": "plan", "writeMomentId": "base",
        "deleteMomentId": "answer-delete", "metadataOrigin": "api", "nowMs": 30,
        "reviewId": before["review"]["id"] } });
    asked
        .call("conflicts.resolve", Some("refused"), answer)
        .await
        .expect_err("the answer's id is taken");
    assert_eq!(asked.listed().await, before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_kept_save_sent_twice_is_answered_twice() {
    let asked = Asked::new("save-twice").await;
    let review = asked.listed().await["review"]["id"].clone();
    for _ in 0..2 {
        let answer = asked.answers("twice", "apply-save", &review, Some("mine"));
        let answer = answer.await.expect("keep this computer's save");
        assert_eq!(answer["conflict"]["status"], "resolved");
    }
    let other = asked.answers("twice", "apply-save", &review, Some("theirs"));
    let other = other.await.expect_err("one key, another answer");
    assert_eq!(other.message, "idempotency-key-reuse-mismatch");
}

/// The text can stay while the version behind it is another one.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_answer_to_an_earlier_version_of_either_side_is_refused() {
    for change in [
        "UPDATE conflicts SET incoming_latest_moment_id='theirs-again'",
        "UPDATE conflicts SET incoming_path='moved.md'",
        "UPDATE conflicts SET incoming_exists=0,incoming_blob_sha256=NULL,incoming_object_id=NULL,\
         incoming_content_kind=NULL,incoming_updated_at_ms=NULL,incoming_latest_moment_id=NULL,\
         incoming_metadata_origin=NULL",
        "UPDATE conflicts SET current_latest_moment_id='mine';
         UPDATE snapshots SET latest_moment_id='mine' WHERE object_id='plan'",
    ] {
        let asked = Asked::new("other-version").await;
        let review = asked.listed().await["review"]["id"].clone();
        assert!(review.is_string());
        asked.sql(change);
        let answer = asked.answers("late", "apply-incoming", &review, None);
        let refused = answer.await.expect_err(change);
        assert_eq!(refused.message, "conflict-stale-target", "{change}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_that_is_gone_or_another_one_has_no_review() {
    let asked = Asked::new("gone").await;
    let gone = json!({ "versionId": "main", "path": "plan.md", "origin": "api", "nowMs": 20 });
    asked
        .call("versionedText.delete", Some("gone"), gone)
        .await
        .expect("delete the note");
    assert_eq!(asked.listed().await["review"], Value::Null);
    let again = json!({ "versionId": "main", "objectId": "another", "path": "plan.md",
        "text": "Another note\n", "momentId": "again", "origin": "api", "nowMs": 21 });
    asked
        .call("versionedText.write", Some("again"), again)
        .await
        .expect("write another note there");
    assert_eq!(asked.listed().await["review"], Value::Null);
}
