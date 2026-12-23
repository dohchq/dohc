use crate::common;

use base64::Engine as _;
use common::*;
use dohc_engine_collab::{
    BaseRelayCoordinate, ClaimOutcome, ContentKind, DocKey, Ydoc, claim_base_at_relay,
};
use dohc_engine_domain::{
    AutomationChangeKind, AutomationSubscription, CaptureIngest, NoFaults, TxnOutcome,
    VersionedTextStore, reconcile_collections_in_tx, set_collection_adoption_state_in_tx,
    subscribe_automation_in_tx,
};
use dohc_engine_protocol::{
    error::ErrorCode,
    transport::{InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_sync::{
    AlwaysLive, ApplyDisposition, ApplyOutcome, ReplicationEnvelope, apply_ydoc_envelope,
};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::{
    AUTOMATION_CLAIMED_EVENT, CAPTURE_MOMENT_RECORDED_EVENT, EngineEventNotice, EngineService,
    root_binding::write_root_binding,
};
use serde_json::{Value, json};

const WORKSPACE_ID: &str = "ws-rpc-collections";
const RECORD_ID: &str = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";

async fn expect_projection_commit(
    notices: &mut tokio::sync::mpsc::Receiver<EngineEventNotice>,
    path: &str,
) {
    tokio::time::timeout(std::time::Duration::from_secs(120), async {
        loop {
            let notice = notices.recv().await.unwrap();
            assert_ne!(notice.name, AUTOMATION_CLAIMED_EVENT);
            if notice.name == dohc_workspace_engine::COLLECTIONS_PROJECTED_EVENT
                && notice.payload["paths"]
                    .as_array()
                    .is_some_and(|paths| paths.contains(&json!(path)))
            {
                break;
            }
        }
    })
    .await
    .expect("projection commit event");
}

#[tokio::test]
async fn received_collection_projection_follows_local_definition_writes_and_announces_commit() {
    let scratch = ScratchDir::new().unwrap();
    let service = Arc::new(EngineService::new());
    let mut notices = service.events().subscribe();
    let transport = InProcessTransport::new(service);
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({ "rootDir": scratch.path().to_string_lossy(), "workspaceId": WORKSPACE_ID,
            "captureMode": "none", "projectCollections": true }),
        ),
    )
    .await
    .unwrap();
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).unwrap();
    call(
        &transport,
        &handle,
        2,
        "versions.ensureMain",
        json!({ "workspaceId": WORKSPACE_ID }),
    )
    .await;
    let db = engine_db_path(&scratch).unwrap();
    let mut connection = rusqlite::Connection::open(&db).unwrap();
    connection
        .execute(
            "INSERT INTO share_view_cursors (workspace_id,share_id,cursor) VALUES (?1,'share','0')",
            [WORKSPACE_ID],
        )
        .unwrap();
    let tx = connection.transaction().unwrap();
    subscribe_automation_in_tx(
        &tx,
        WORKSPACE_ID,
        &AutomationSubscription {
            automation_id: "collection:tasks#stamp".to_owned(),
            prefix: "tasks".to_owned(),
            kinds: vec![AutomationChangeKind::Added, AutomationChangeKind::Changed],
            fields: None,
        },
        1,
    )
    .unwrap();
    tx.commit().unwrap();
    drop(connection);
    for (id, path, text) in [
        (
            3,
            "tasks/collection.yaml",
            "name: Tasks\nfields:\n  Title:\n    type: text\n".to_owned(),
        ),
        (
            4,
            "tasks/a.md",
            format!("---\nid: {RECORD_ID}\nTitle: First\n---\n"),
        ),
        (
            5,
            "tasks/collection.yaml",
            "name: Tasks\nfields:\n  Title:\n    type: text\n  Note:\n    type: text\n".to_owned(),
        ),
        (
            6,
            "tasks/a.md",
            format!("---\nid: {RECORD_ID}\nTitle: Second\n---\n"),
        ),
    ] {
        call(
            &transport,
            &handle,
            id,
            "versionedText.write",
            json!({ "workspaceId": WORKSPACE_ID,
            "versionId": "main", "path": path, "text": text, "origin": "local-file" }),
        )
        .await;
        expect_projection_commit(&mut notices, path).await;
    }
    let listed = call(&transport, &handle, 7, "collections.list", json!({})).await;
    assert_eq!(listed["collections"][0]["path"], json!("tasks"));
    let details = call(
        &transport,
        &handle,
        8,
        "collections.get",
        json!({ "collectionPath": "tasks" }),
    )
    .await;
    assert_eq!(details["schema"]["fields"].as_array().unwrap().len(), 2);
    let queried = call(
        &transport,
        &handle,
        9,
        "collections.query",
        json!({ "collectionPath": "tasks" }),
    )
    .await;
    assert_eq!(queried["records"].as_array().unwrap().len(), 1);
    let record_path = scratch.path().join("tasks/a.md");
    std::fs::create_dir_all(record_path.parent().unwrap()).unwrap();
    let refusal = call_error(
        &transport,
        &handle,
        10,
        "ydoc.open",
        json!({
            "versionId": "main", "path": "tasks/a.md", "contentKind": "richdoc",
        }),
    )
    .await;
    assert_eq!(refusal.code, ErrorCode::Forbidden);
    assert_eq!(
        refusal.message,
        "received shares do not open live document sessions"
    );
    std::fs::write(
        &record_path,
        format!("---\nid: {RECORD_ID}\nTitle: Fourth\n---\n"),
    )
    .unwrap();
    call(
        &transport,
        &handle,
        14,
        "versionedText.write",
        json!({
            "workspaceId": WORKSPACE_ID, "versionId": "main", "path": "tasks/a.md",
            "text": format!("---\nid: {RECORD_ID}\nTitle: Fourth\n---\n"), "origin": "local-file",
        }),
    )
    .await;
    expect_projection_commit(&mut notices, "tasks/a.md").await;
    let queried = call(
        &transport,
        &handle,
        15,
        "collections.query",
        json!({ "collectionPath": "tasks" }),
    )
    .await;
    let title = queried["records"][0]["values"]
        .as_array()
        .unwrap()
        .iter()
        .find(|value| value["field"] == "Title")
        .unwrap();
    assert_eq!(title["value"], json!("Fourth"));
    let connection = rusqlite::Connection::open(&db).unwrap();
    for table in ["automation_claims", "collection_field_history"] {
        assert_eq!(
            connection
                .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0,
            "recipient writes created {table}"
        );
    }
    drop(connection);
    call(&transport, &handle, 16, "workspace.close", json!({})).await;
    let connection = rusqlite::Connection::open(&db).unwrap();
    for table in ["automation_claims", "collection_field_history"] {
        let count: i64 = connection
            .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(count, 0, "recipient writes created {table}");
    }
}

fn seed_text(store: &mut EngineStore, path: &str, text: &str, sequence: i64) {
    VersionedTextStore::new(store)
        .capture_ingest(
            &CaptureIngest {
                workspace_id: WORKSPACE_ID.to_owned(),
                version_id: "main".to_owned(),
                path: path.to_owned(),
                text: text.to_owned(),
                metadata_origin: dohc_engine_domain::store::CAPTURE_ORIGIN.to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: sequence,
                request_id: None,
                claim_foreign_head: false,
            },
            &NoFaults,
        )
        .expect("seed collection text");
}

fn seed_collection_state(scratch: &ScratchDir) {
    let db = engine_db_path(scratch).expect("engine db path");
    let mut store = EngineStore::open(&db, 1).expect("open store");
    store.bind_root_token(TOKEN, &NoFaults).expect("bind token");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WORKSPACE_ID, "main", 1, &NoFaults)
        .expect("main version");
    let schema = "fields: [";
    let record = format!("---\nid: {RECORD_ID}\nRaw: survives\n---\n");
    seed_text(&mut store, "broken/collection.yaml", schema, 2);
    seed_text(&mut store, "broken/record.md", &record, 3);
    let reconciled = store
        .write_with(&NoFaults, |tx| {
            reconcile_collections_in_tx(tx, WORKSPACE_ID, "main")
        })
        .expect("reconcile collection state");
    assert!(matches!(reconciled, TxnOutcome::Committed(_)));
    let collection_dir = scratch.path().join("broken");
    std::fs::create_dir_all(&collection_dir).expect("collection directory");
    std::fs::write(collection_dir.join("collection.yaml"), schema).expect("schema file");
    std::fs::write(collection_dir.join("record.md"), record).expect("record file");
}

fn seed_schema(scratch: &ScratchDir, schema: &str) {
    let db = engine_db_path(scratch).expect("engine db path");
    let mut store = EngineStore::open(&db, 1).expect("open store");
    store.bind_root_token(TOKEN, &NoFaults).expect("bind token");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WORKSPACE_ID, "main", 1, &NoFaults)
        .expect("main version");
    seed_text(&mut store, "tasks/collection.yaml", schema, 2);
    let reconciled = store
        .write_with(&NoFaults, |tx| {
            reconcile_collections_in_tx(tx, WORKSPACE_ID, "main")
        })
        .expect("reconcile collection state");
    assert!(matches!(reconciled, TxnOutcome::Committed(_)));
    let collection_dir = scratch.path().join("tasks");
    std::fs::create_dir_all(&collection_dir).expect("collection directory");
    std::fs::write(collection_dir.join("collection.yaml"), schema).expect("schema file");
}

async fn call_ydoc_with_blob(
    service: &EngineService,
    handle: &WorkspaceHandle,
    id: u64,
    method: &str,
    params: Value,
) -> (Value, Vec<u8>) {
    let output = service_call_with_busy_retry(
        service,
        RequestContext::unbounded().with_capability("blobs"),
        request(id, method, Some(handle.clone()), params),
    )
    .await
    .unwrap_or_else(|error| panic!("{method} failed: {error:?}"));
    let blob = output
        .blob_egress
        .unwrap_or_else(|| panic!("{method} did not return Y.Doc state"));
    (output.response.result, blob.bytes)
}

async fn reconcile_capture(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    mut id: u64,
) {
    let mut status = call(transport, handle, id, "capture.reconcile", json!({})).await;
    for _ in 0..20 {
        if status["settled"] == json!(true) {
            return;
        }
        id += 1;
        status = call(transport, handle, id, "capture.flush", json!({})).await;
    }
    panic!("capture did not settle: {status}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn every_collection_request_answers_for_a_degraded_schema() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    seed_collection_state(&scratch);
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": WORKSPACE_ID,
            }),
        ),
    )
    .await
    .expect("open workspace");
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).expect("workspace handle");

    let listed = call(&transport, &handle, 100, "collections.list", json!({})).await;

    assert_eq!(listed["collections"][0]["path"], json!("broken"));
    assert_eq!(listed["collections"][0]["status"], json!("degraded"));
    assert_eq!(
        listed["collections"][0]["reasons"][0]["code"],
        json!("invalid-yaml")
    );

    let collection = call(
        &transport,
        &handle,
        101,
        "collections.get",
        json!({ "collectionPath": "broken" }),
    )
    .await;
    assert_eq!(collection["status"], json!("degraded"));
    assert_eq!(collection["recordCount"], json!(1));

    let query = call(
        &transport,
        &handle,
        102,
        "collections.query",
        json!({
            "collectionPath": "broken",
            "groupBy": "Raw",
            "resolveRelations": true,
        }),
    )
    .await;
    assert_eq!(query["collection"]["status"], json!("degraded"));
    let raw_value = query["records"][0]["values"]
        .as_array()
        .expect("indexed values")
        .iter()
        .find(|value| value["field"] == "Raw")
        .expect("Raw indexed value");
    assert_eq!(raw_value["value"], json!("survives"));
    assert_eq!(raw_value["validation"]["status"], json!("untyped"));
    assert_eq!(query["groups"][0]["value"], json!("survives"));

    let record = call(
        &transport,
        &handle,
        103,
        "collections.getRecord",
        json!({
            "collectionPath": "broken",
            "recordId": RECORD_ID,
            "historyLimit": 10,
        }),
    )
    .await;
    assert_eq!(record["collection"]["status"], json!("degraded"));
    assert_eq!(record["record"]["id"], json!(RECORD_ID));
    assert_eq!(record["history"], json!([]));

    let named = call(
        &transport,
        &handle,
        104,
        "versions.createNamed",
        json!({
            "workspaceId": WORKSPACE_ID,
            "name": "collection-copy",
            "fromVersionId": "main",
        }),
    )
    .await;
    let named_id = named["id"].as_str().expect("named version id");
    call(
        &transport,
        &handle,
        105,
        "versions.setActive",
        json!({ "workspaceId": WORKSPACE_ID, "versionId": named_id }),
    )
    .await;
    let switched_list = call(&transport, &handle, 106, "collections.list", json!({})).await;
    assert_eq!(switched_list["collections"][0]["path"], json!("broken"));
    let switched_query = call(
        &transport,
        &handle,
        107,
        "collections.query",
        json!({ "collectionPath": "broken" }),
    )
    .await;
    assert_eq!(switched_query["records"][0]["id"], json!(RECORD_ID));
}

/// Harness: an adopted, replicated collection record whose one synced
/// `status` update is durably parked behind the live session's lease, with an
/// automation subscribed to the collection so the drain's no-claim rule
/// (ADR 0008) is observable.
struct ParkedRecordUpdate {
    scratch: ScratchDir,
    service: Arc<EngineService>,
    transport: InProcessTransport<EngineService>,
    handle: WorkspaceHandle,
    live_session_id: String,
}

const PARKED_REMOTE_ORIGIN: &str = "remote-parked-editor";

async fn park_remote_status_update(
    service: Option<Arc<EngineService>>,
    base_relay_seq: i64,
) -> ParkedRecordUpdate {
    let markdown = format!("---\nid: {RECORD_ID}\nstatus: open\n---\n\nAlpha\n");
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    seed_schema(
        &scratch,
        "name: Tasks\nfields:\n  status:\n    type: text\n",
    );
    let db = engine_db_path(&scratch).expect("engine db path");
    let mut store = EngineStore::open(&db, 1).expect("open store");
    store.bind_root_token(TOKEN, &NoFaults).expect("bind token");
    seed_text(&mut store, "tasks/alpha.md", &markdown, 3);
    store
        .write_with(&NoFaults, |tx| {
            reconcile_collections_in_tx(tx, WORKSPACE_ID, "main")?;
            set_collection_adoption_state_in_tx(
                tx,
                WORKSPACE_ID,
                "main",
                "tasks/alpha.md",
                RECORD_ID,
                "adopted",
            )
        })
        .expect("bind adopted collection record");
    drop(store);
    let connection = rusqlite::Connection::open(&db).expect("open identity connection");
    connection
        .execute(
            "INSERT INTO sync_identity \
             (workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) \
             VALUES (?1,'local-origin','epoch','stream',1)",
            [WORKSPACE_ID],
        )
        .expect("seed sync identity");
    connection
        .execute(
            "INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) \
             VALUES (?1,'local-origin',0)",
            [WORKSPACE_ID],
        )
        .expect("enable sync");
    drop(connection);
    std::fs::write(scratch.path().join("tasks/alpha.md"), &markdown).expect("record file");

    let service = service.unwrap_or_else(|| Arc::new(EngineService::new()));
    let transport = InProcessTransport::new(Arc::clone(&service));
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            100,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": WORKSPACE_ID,
            }),
        ),
    )
    .await
    .expect("open workspace");
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).expect("workspace handle");

    let seed_doc = Ydoc::wire();
    seed_doc
        .rewrite_content_to_markdown(ContentKind::Richdoc, &markdown)
        .expect("seed shared rich document");
    let seeded = call(
        &transport,
        &handle,
        101,
        "ydoc.open",
        json!({ "versionId": "main", "path": "tasks/alpha.md", "contentKind": "richdoc" }),
    )
    .await;
    call(
        &transport,
        &handle,
        102,
        "ydoc.recordUpdate",
        json!({
            "expectedLineageClaimId": seeded["lineageClaimId"],
            "sessionId": seeded["sessionId"],
            "updateBase64":
                base64::engine::general_purpose::STANDARD.encode(seed_doc.encode_full_state()),
            "seed": true,
        }),
    )
    .await;
    call(
        &transport,
        &handle,
        103,
        "ydoc.close",
        json!({ "sessionId": seeded["sessionId"] }),
    )
    .await;

    // Resume the lineage at the relay so a synced update can enter it.
    let object_id = seeded["objectId"].as_str().expect("seeded object id");
    let key = DocKey::new(WORKSPACE_ID, "main", object_id).expect("document key");
    let mut store = EngineStore::open(&db, 2).expect("open base claim store");
    let persisted = dohc_engine_collab::load_persisted(&store, &key)
        .expect("load local collection lineage")
        .expect("collection lineage exists");
    let base = persisted.doc.encode_full_state();
    let base_origin = persisted.marker.base_origin_id.expect("local base origin");
    let base_seq = persisted
        .marker
        .base_origin_seq
        .expect("local base sequence");
    assert!(matches!(
        claim_base_at_relay(
            &mut store,
            &key,
            ContentKind::Richdoc,
            &base,
            &BaseRelayCoordinate::new(base_origin, base_seq, base_relay_seq)
                .expect("base coordinate"),
            &NoFaults,
            10,
        ),
        Ok(TxnOutcome::Committed(ClaimOutcome::Resumed))
    ));
    drop(store);

    let (live, initial_update) = call_ydoc_with_blob(
        service.as_ref(),
        &handle,
        104,
        "ydoc.open",
        json!({ "versionId": "main", "path": "tasks/alpha.md", "contentKind": "richdoc" }),
    )
    .await;
    let remote = Ydoc::wire();
    remote.apply(&initial_update).expect("load shared base");
    let update = remote.frontmatter_set("status", "remote").unwrap();
    let lineage_claim_id = live["lineageClaimId"]
        .as_str()
        .expect("replicated lineage claim")
        .to_owned();
    let mut store = EngineStore::open(&db, 2).expect("open remote apply store");
    let update_sha = store.put_binary_blob(&update).expect("store remote update");
    let envelope = ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: WORKSPACE_ID.to_owned(),
        origin_id: PARKED_REMOTE_ORIGIN.to_owned(),
        origin_seq: 0,
        relay_seq: Some(10),
        op_kind: "ydoc.update".to_owned(),
        payload: json!({
            "versionId": "main",
            "objectId": object_id,
            "path": "tasks/alpha.md",
            "contentKind": "richdoc",
            "updateBlobSha256": update_sha,
            "lineageClaimId": lineage_claim_id,
            "isBaseState": false,
            "actorOriginId": PARKED_REMOTE_ORIGIN,
        }),
        recorded_at_ms: 200,
    };
    let applied = apply_ydoc_envelope(
        &mut store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &envelope,
        &NoFaults,
        &AlwaysLive,
    )
    .expect("queue remote collection update");
    assert!(
        matches!(applied, ApplyOutcome { primary: ApplyDisposition::Applied(result), refusals: ref outcome_refusals, sharing_declined: ref outcome_sharing_declined, } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty() && (result.deferred)),
        "the live device must defer the remote update"
    );
    // ADR 0008 pin: a subscribed automation must not be claimed by the drain
    // of this synced update; only its origin device claims.
    store
        .write_with(&NoFaults, |tx| {
            subscribe_automation_in_tx(
                tx,
                WORKSPACE_ID,
                &AutomationSubscription {
                    automation_id: "collection:tasks#triage".to_owned(),
                    prefix: "tasks".to_owned(),
                    kinds: vec![AutomationChangeKind::Added, AutomationChangeKind::Changed],
                    fields: None,
                },
                20,
            )
        })
        .expect("subscribe automation");
    drop(store);

    ParkedRecordUpdate {
        scratch,
        service,
        transport,
        handle,
        live_session_id: live["sessionId"].as_str().expect("session id").to_owned(),
    }
}

/// The drain records the parked update's one field change, credited to
/// the remote editor at its replication coordinate.
fn assert_parked_drain_history(scratch: &ScratchDir) {
    let db = engine_db_path(scratch).expect("engine db path");
    let store = EngineStore::open(&db, 10).expect("open history probe store");
    let rows: Vec<(String, String, String, String, i64)> = store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT field_name,previous_value_json,next_value_json,source_origin_id,source_origin_seq
                   FROM collection_field_history WHERE workspace_id=?1 AND record_id=?2
                    AND source_origin_id=?3",
            )?;
            statement
                .query_map(
                    rusqlite::params![WORKSPACE_ID, RECORD_ID, PARKED_REMOTE_ORIGIN],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
                )?
                .collect()
        })
        .expect("read field history");
    assert_eq!(
        rows,
        vec![(
            "status".to_owned(),
            "\"open\"".to_owned(),
            "\"remote\"".to_owned(),
            PARKED_REMOTE_ORIGIN.to_owned(),
            0,
        )],
        "the drain records one field change"
    );
}

fn assert_no_automation_claims(scratch: &ScratchDir) {
    let db = engine_db_path(scratch).expect("engine db path");
    let store = EngineStore::open(&db, 9).expect("open claim probe store");
    let claims: i64 = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM automation_claims WHERE workspace_id=?1",
                [WORKSPACE_ID],
                |row| row.get(0),
            )
        })
        .expect("count automation claims");
    assert_eq!(
        claims, 0,
        "a drained synced update never inserts a claim (ADR 0008)"
    );
}

fn deferred_update_rows(scratch: &ScratchDir) -> i64 {
    let db = engine_db_path(scratch).expect("engine db path");
    let store = EngineStore::open(&db, 8).expect("open deferred probe store");
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM ydoc_deferred_updates WHERE workspace_id=?1",
                [WORKSPACE_ID],
                |row| row.get::<_, i64>(0),
            )
        })
        .expect("count deferred updates")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn resync_drains_a_parked_record_update_once_after_a_claim_mismatch() {
    let parked = park_remote_status_update(None, 10).await;
    let db = engine_db_path(&parked.scratch).expect("engine db");
    let mut events = parked.service.events().subscribe();
    let connection = rusqlite::Connection::open(&db).expect("fixture connection");
    let claim: String = connection
        .query_row(
            "SELECT lineage_claim_id FROM ydoc_docs WHERE workspace_id=?1 AND path='tasks/alpha.md'",
            [WORKSPACE_ID],
            |row| row.get(0),
        )
        .expect("original claim");
    // As in the lineage replacement tests, move the durable claim ahead of
    // the session without letting that fixture write drain the queue.
    let replacement_doc = Ydoc::wire();
    replacement_doc
        .rewrite_content_to_markdown(
            ContentKind::Richdoc,
            &format!("---\nid: {RECORD_ID}\nstatus: open\n---\n\nAlpha\n"),
        )
        .expect("replacement base");
    let store = EngineStore::open(&db, 300).expect("open replacement store");
    let replacement = store
        .put_binary_blob(&replacement_doc.encode_full_state())
        .expect("store replacement base");
    drop(store);
    assert_ne!(replacement, claim);
    connection
        .execute(
            "UPDATE ydoc_docs SET lineage_claim_id=?1 WHERE workspace_id=?2 AND path='tasks/alpha.md'",
            rusqlite::params![replacement, WORKSPACE_ID],
        )
        .expect("replace claim");
    let (state, _) = call_ydoc_with_blob(
        parked.service.as_ref(),
        &parked.handle,
        300,
        "ydoc.resync",
        json!({ "sessionId": parked.live_session_id }),
    )
    .await;
    assert_eq!(state["lineageClaimId"], json!(replacement));
    assert_eq!(deferred_update_rows(&parked.scratch), 1);
    while let Ok(notice) = events.try_recv() {
        assert_ne!(notice.name, AUTOMATION_CLAIMED_EVENT);
    }
    connection
        .execute(
            "UPDATE ydoc_docs SET lineage_claim_id=?1 WHERE workspace_id=?2 AND path='tasks/alpha.md'",
            rusqlite::params![claim, WORKSPACE_ID],
        )
        .expect("restore original claim");
    drop(connection);
    call_ydoc_with_blob(
        parked.service.as_ref(),
        &parked.handle,
        301,
        "ydoc.resync",
        json!({ "sessionId": parked.live_session_id }),
    )
    .await;
    assert_eq!(deferred_update_rows(&parked.scratch), 1);
    while let Ok(notice) = events.try_recv() {
        assert_ne!(notice.name, AUTOMATION_CLAIMED_EVENT);
    }

    let (_, bytes) = call_ydoc_with_blob(
        parked.service.as_ref(),
        &parked.handle,
        302,
        "ydoc.resync",
        json!({ "sessionId": parked.live_session_id }),
    )
    .await;
    let doc = Ydoc::wire();
    doc.apply(&bytes).expect("resynced document");
    assert!(
        doc.project(ContentKind::Richdoc)
            .unwrap()
            .content
            .contains("status: remote")
    );
    assert_eq!(deferred_update_rows(&parked.scratch), 0);
    assert_parked_drain_history(&parked.scratch);
    call(
        &parked.transport,
        &parked.handle,
        303,
        "ydoc.settle",
        json!({ "sessionId": parked.live_session_id }),
    )
    .await;
    call(
        &parked.transport,
        &parked.handle,
        304,
        "ydoc.close",
        json!({ "sessionId": parked.live_session_id, "settle": false }),
    )
    .await;
    while let Ok(notice) = events.try_recv() {
        assert_ne!(notice.name, AUTOMATION_CLAIMED_EVENT);
    }
    assert_parked_drain_history(&parked.scratch);
    assert_no_automation_claims(&parked.scratch);
    call(
        &parked.transport,
        &parked.handle,
        399,
        "workspace.close",
        json!({}),
    )
    .await;
}

/// A folder that becomes a Collection gets its records from a pass that saw no
/// change in their files, so that pass has only the records to announce.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn capture_announces_a_record_it_adds_without_a_file_change() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    let service = Arc::new(EngineService::new());
    let mut notices = service.events().subscribe();
    let transport = InProcessTransport::new(service);
    let handle = open_watched(&transport, &scratch).await;
    write_file(
        scratch.path(),
        "tasks/a.md",
        format!("---\nid: {RECORD_ID}\nTitle: First\n---\n").as_bytes(),
    );
    reconcile_capture(&transport, &handle, 10).await;
    assert_eq!(
        bound_records(&scratch),
        0,
        "the folder is no Collection yet"
    );
    announced_paths(&mut notices);

    write_file(
        scratch.path(),
        "tasks/collection.yaml",
        b"name: Tasks\nfields:\n  Title:\n    type: text\n",
    );
    reconcile_capture(&transport, &handle, 50).await;
    assert_eq!(bound_records(&scratch), 1, "the reconcile added the record");
    let first = announced_paths(&mut notices);
    assert!(
        first.contains(&json!("tasks/a.md")),
        "no announcement named the added record: {first:?}"
    );
    reconcile_capture(&transport, &handle, 80).await;
    assert_eq!(
        announced_paths(&mut notices),
        Vec::<Value>::new(),
        "nothing more was added"
    );
    call(&transport, &handle, 110, "workspace.close", json!({})).await;
}

/// A record dohc creates is in its Collection, announced and claimed for its
/// author when the write answers. A retry changes nothing, and the pass that
/// later sees its file has nothing to reconcile.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_created_record_is_in_its_collection_when_the_write_answers() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    seed_schema(&scratch, "name: Tasks\nfields:\n  Title:\n    type: text\n");
    let db = engine_db_path(&scratch).unwrap();
    let subscribed = EngineStore::open(&db, 1)
        .expect("open store")
        .write_with(&NoFaults, |tx| {
            subscribe_automation_in_tx(
                tx,
                WORKSPACE_ID,
                &AutomationSubscription {
                    automation_id: "collection:tasks#stamp".to_owned(),
                    prefix: "tasks".to_owned(),
                    kinds: vec![AutomationChangeKind::Added],
                    fields: None,
                },
                1,
            )
        })
        .expect("subscribe automation");
    assert!(matches!(subscribed, TxnOutcome::Committed(_)));
    let service = Arc::new(EngineService::new());
    let mut notices = service.events().subscribe();
    let transport = InProcessTransport::new(service);
    let handle = open_watched(&transport, &scratch).await;
    reconcile_capture(&transport, &handle, 10).await;
    announced_paths(&mut notices);

    let create = |id| {
        keyed_request(
            id,
            "versionedText.write",
            Some(handle.clone()),
            "create-a",
            json!({
                "versionId": "main", "path": "tasks/a.md", "origin": "api",
                "publish": true, "createOnly": true,
                "author": {
                    "kind": "automation", "automationId": "collection:other#add",
                    "onBehalfOf": "human-1", "depth": 2,
                },
                "text": format!("---\nid: {RECORD_ID}\n---\n"),
            }),
        )
    };
    let claims = || -> Vec<(String, i64)> {
        rusqlite::Connection::open(&db)
            .unwrap()
            .prepare("SELECT change_kind, depth FROM automation_claims")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    };
    // Only a pass over the whole workspace replaces every saved digest.
    let marked = |sql: &str| -> bool {
        let db = rusqlite::Connection::open(&db).unwrap();
        db.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
        db.query_row(sql, [], |row| row.get(0)).unwrap()
    };
    assert!(marked(
        "UPDATE collection_reconcile_state \
         SET schema_digests_json=json_set(schema_digests_json,'$.marker','kept') \
         RETURNING 1"
    ));
    call_with_busy_retry(&transport, RequestContext::unbounded(), create(40))
        .await
        .expect("create the record");
    assert_eq!(bound_records(&scratch), 1, "the write added the record");
    assert_eq!(announced_paths(&mut notices), vec![json!("tasks/a.md")]);
    let claimed = claims();
    assert_eq!(claimed.len(), 1, "one claim for the added record");
    assert_eq!(claimed[0].0, "added");
    assert!(claimed[0].1 >= 2, "the claim carries on its author's chain");

    let retried = call_with_busy_retry(&transport, RequestContext::unbounded(), create(41))
        .await
        .expect("retry the create");
    assert_eq!(retried.result["deduped"], json!(true));
    assert_eq!(announced_paths(&mut notices), Vec::<Value>::new());
    // A pass that has seen this later file has seen the created one too.
    write_file(scratch.path(), "notes/later.md", b"Later");
    let mut id = 1_000;
    while !marked("SELECT EXISTS(SELECT 1 FROM snapshots WHERE path='notes/later.md')") {
        assert!(id < 1_400, "no pass saw the later file");
        call(&transport, &handle, id, "capture.flush", json!({})).await;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        id += 1;
    }
    assert!(
        marked(
            "SELECT json_extract(schema_digests_json,'$.marker') IS NOT NULL \
             FROM collection_reconcile_state"
        ),
        "the pass that saw the file had nothing to reconcile"
    );
    reconcile_capture(&transport, &handle, 2_000).await;
    assert!(
        marked(
            "SELECT json_extract(schema_digests_json,'$.marker') IS NULL \
             FROM collection_reconcile_state"
        ),
        "a reconcile replaces the mark"
    );
    assert_eq!(bound_records(&scratch), 1);
    assert_eq!(claims(), claimed, "nothing claims the record again");
    call(&transport, &handle, 9_000, "workspace.close", json!({})).await;
}

async fn open_watched(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
) -> WorkspaceHandle {
    let opened = call_with_busy_retry(
        transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({ "rootDir": scratch.path().to_string_lossy(), "workspaceId": WORKSPACE_ID }),
        ),
    )
    .await
    .expect("open watched workspace");
    serde_json::from_value(opened.result["workspace"].clone()).unwrap()
}

/// Bound records as `(path, record id)`, by path.
fn records(scratch: &ScratchDir) -> Vec<(String, String)> {
    rusqlite::Connection::open(engine_db_path(scratch).unwrap())
        .unwrap()
        .prepare("SELECT file_path, record_id FROM collection_records ORDER BY file_path")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
}

/// Let ordinary capture passes run until the records are as `wanted`. It asks
/// for no reconcile, so a pass that owes one has to know that by itself.
async fn flush_until_records(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    scratch: &ScratchDir,
    first_id: u64,
    wanted: impl Fn(&[(String, String)]) -> bool,
) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    for id in first_id.. {
        call(transport, handle, id, "capture.flush", json!({})).await;
        let records = records(scratch);
        if wanted(&records) {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "records stayed {records:?}"
        );
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

fn created_file(path: &str, text: &str) -> Value {
    json!({
        "versionId": "main", "path": path, "origin": "api",
        "publish": true, "createOnly": true, "text": text,
    })
}

/// A record can be deleted, or moved out of its Collection, before any pass
/// sees its file. No scan can then tell that its record has to go.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_created_record_that_leaves_before_a_pass_sees_it_leaves_its_collection() {
    // The caller changes the file first, then has the engine record it.
    let delete = |path: &'static str| (path, None);
    let rename = |to: &'static str| ("tasks/a.md", Some(to));
    for steps in [
        vec![delete("tasks/a.md")],
        vec![rename("notes/a.md")],
        vec![rename("tasks/moved.md"), delete("tasks/moved.md")],
    ] {
        let scratch = ScratchDir::new().expect("scratch");
        write_root_binding(scratch.path(), TOKEN).expect("root binding");
        seed_schema(&scratch, "name: Tasks\nfields:\n  Title:\n    type: text\n");
        write_file(scratch.path(), "notes/first.md", b"First\n");
        let service = Arc::new(EngineService::new());
        let mut notices = service.events().subscribe();
        let transport = InProcessTransport::new(service);
        let handle = open_watched(&transport, &scratch).await;
        reconcile_capture(&transport, &handle, 10).await;
        let file = created_file("tasks/a.md", &format!("---\nid: {RECORD_ID}\n---\n"));
        call(&transport, &handle, 40, "versionedText.write", file).await;
        assert_eq!(bound_records(&scratch), 1, "the write added the record");
        for (id, (from, to)) in (41..).zip(steps) {
            let on_disk = scratch.path().join(from);
            let (method, params) = if let Some(to) = to {
                std::fs::rename(on_disk, scratch.path().join(to)).expect("move the file");
                (
                    "versionedText.rename",
                    json!({
                        "versionId": "main", "fromPath": from, "toPath": to, "origin": "api",
                    }),
                )
            } else {
                std::fs::remove_file(on_disk).expect("delete the file");
                (
                    "versionedText.delete",
                    json!({
                        "versionId": "main", "path": from, "origin": "api",
                        "onlyIfAbsentOnDisk": true,
                    }),
                )
            };
            call(&transport, &handle, id, method, params).await;
        }
        announced_paths(&mut notices);
        flush_until_records(&transport, &handle, &scratch, 50, <[_]>::is_empty).await;
        call(&transport, &handle, 9_000, "workspace.close", json!({})).await;
        let announced = announced_paths(&mut notices);
        assert!(
            announced.contains(&json!("tasks/a.md")),
            "a list open on the Collection still shows the record: {announced:?}"
        );
    }
}

/// Merging another version can delete a created record too, once its file holds
/// what both versions started from.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_created_record_a_merge_deletes_leaves_its_collection() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    write_file(scratch.path(), "tasks/a.md", b"Plain\n");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_watched(&transport, &scratch).await;
    reconcile_capture(&transport, &handle, 10).await;
    let draft = call(
        &transport,
        &handle,
        40,
        "versions.createNamed",
        json!({ "workspaceId": WORKSPACE_ID, "name": "Draft", "fromVersionId": "main" }),
    )
    .await["id"]
        .clone();
    std::fs::remove_file(scratch.path().join("tasks/a.md")).expect("delete the file");
    for (id, version) in [(41, &draft), (42, &json!("main"))] {
        let params = json!({ "versionId": version, "path": "tasks/a.md", "origin": "api" });
        call(&transport, &handle, id, "versionedText.delete", params).await;
    }
    write_file(
        scratch.path(),
        "tasks/collection.yaml",
        b"name: Tasks\nfields:\n  Title:\n    type: text\n",
    );
    // Reopening forgets the deletions above, so only the merge can ask for the
    // record to go.
    call(&transport, &handle, 49, "workspace.close", json!({})).await;
    let handle = open_watched(&transport, &scratch).await;
    reconcile_capture(&transport, &handle, 50).await;

    let file = created_file("tasks/a.md", &format!("---\nid: {RECORD_ID}\n---\n"));
    call(&transport, &handle, 80, "versionedText.write", file).await;
    let plain = json!({
        "versionId": "main", "path": "tasks/a.md", "origin": "api", "publish": true,
        "text": "Plain\n",
    });
    call(&transport, &handle, 81, "versionedText.write", plain).await;
    assert_eq!(
        bound_records(&scratch),
        1,
        "the first write added the record"
    );
    let merge = json!({
        "path": "tasks/a.md", "sourceVersionId": draft, "targetVersionId": "main", "origin": "api",
    });
    let merged = call(&transport, &handle, 82, "versionedText.merge", merge).await;
    assert_eq!(merged["writeKind"], "delete", "{merged}");
    flush_until_records(&transport, &handle, &scratch, 90, <[_]>::is_empty).await;
    call(&transport, &handle, 9_000, "workspace.close", json!({})).await;
}

/// The write leaves a file with fields, or with an id that is taken, to the
/// next pass. A file changed outside dohc right after its creation keeps the
/// record it was created with.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_next_pass_adds_what_a_write_leaves_and_reads_an_outside_edit() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    seed_schema(&scratch, "name: Tasks\nfields:\n  Title:\n    type: text\n");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_watched(&transport, &scratch).await;
    reconcile_capture(&transport, &handle, 10).await;
    let other = format!("rec_{}", "b".repeat(26));
    let first = format!("---\nid: {RECORD_ID}\n---\n");
    let fields = format!("---\nid: {other}\nTitle: Second\n---\n");
    for (id, path, text) in [(40, "tasks/a.md", &first), (41, "tasks/b.md", &fields)] {
        let file = created_file(path, text);
        call(&transport, &handle, id, "versionedText.write", file).await;
    }
    assert_eq!(
        records(&scratch),
        [("tasks/a.md".to_owned(), RECORD_ID.to_owned())]
    );
    write_file(
        scratch.path(),
        "tasks/a.md",
        format!("---\nid: {RECORD_ID}\nTitle: Outside\n---\n").as_bytes(),
    );
    flush_until_records(&transport, &handle, &scratch, 50, |records| {
        records
            == [
                ("tasks/a.md".to_owned(), RECORD_ID.to_owned()),
                ("tasks/b.md".to_owned(), other.clone()),
            ]
    })
    .await;

    let title: String = rusqlite::Connection::open(engine_db_path(&scratch).unwrap())
        .unwrap()
        .query_row(
            "SELECT value_json FROM collection_record_fields \
             WHERE record_id=?1 AND field_name='Title'",
            [RECORD_ID],
            |row| row.get(0),
        )
        .expect("the outside edit's field");
    assert_eq!(title, "\"Outside\"");

    let taken = created_file("tasks/c.md", &first);
    call(&transport, &handle, 1_000, "versionedText.write", taken).await;
    assert_eq!(records(&scratch).len(), 2, "its id is another record's");
    flush_until_records(&transport, &handle, &scratch, 1_001, |records| {
        records.len() == 3
    })
    .await;
    let all = records(&scratch);
    assert_eq!(all[0].1, RECORD_ID);
    assert_ne!(all[2].1, RECORD_ID, "the next pass gave it its own id");
    call(&transport, &handle, 9_000, "workspace.close", json!({})).await;
}

/// A server's replica runs no capture, so its write has to add the record.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_workspace_without_capture_adds_a_created_record_with_its_write() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    seed_schema(&scratch, "name: Tasks\nfields:\n  Title:\n    type: text\n");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(), "workspaceId": WORKSPACE_ID,
                "captureMode": "none", "reconcileCollections": true,
            }),
        ),
    )
    .await
    .expect("open without capture");
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).unwrap();
    let other = format!("rec_{}", "b".repeat(26));
    for (id, path, text) in [
        (10, "tasks/a.md", format!("---\nid: {RECORD_ID}\n---\n")),
        (
            11,
            "tasks/b.md",
            format!("---\nid: {other}\nTitle: Second\n---\n"),
        ),
    ] {
        let file = created_file(path, &text);
        call(&transport, &handle, id, "versionedText.write", file).await;
    }
    assert_eq!(
        records(&scratch),
        [
            ("tasks/a.md".to_owned(), RECORD_ID.to_owned()),
            ("tasks/b.md".to_owned(), other)
        ]
    );
    call(&transport, &handle, 20, "workspace.close", json!({})).await;
}

/// How many records are bound to `tasks/a.md`.
fn bound_records(scratch: &ScratchDir) -> i64 {
    rusqlite::Connection::open(engine_db_path(scratch).unwrap())
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM collection_records WHERE file_path='tasks/a.md'",
            [],
            |row| row.get(0),
        )
        .unwrap()
}

/// Every path announced since the last call.
fn announced_paths(notices: &mut tokio::sync::mpsc::Receiver<EngineEventNotice>) -> Vec<Value> {
    let mut paths = Vec::new();
    while let Ok(notice) = notices.try_recv() {
        if notice.name == CAPTURE_MOMENT_RECORDED_EVENT {
            paths.extend(
                notice.payload["paths"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default(),
            );
        }
    }
    paths
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn capture_leaves_collections_to_an_unfinished_pull_until_it_is_abandoned() {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    seed_schema(&scratch, "name: Tasks\nfields:\n  Title:\n    type: text\n");
    let db = engine_db_path(&scratch).unwrap();
    rusqlite::Connection::open(&db)
        .unwrap()
        .execute(
            "INSERT INTO sync_identity \
             (workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms,ordinary_pull_token) \
             VALUES (?1,'local-origin','epoch','stream',1,'unfinished')",
            [WORKSPACE_ID],
        )
        .unwrap();
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let params =
        json!({ "rootDir": scratch.path().to_string_lossy(), "workspaceId": WORKSPACE_ID });
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(1, "workspace.open", None, params.clone()),
    )
    .await
    .expect("open watched workspace");
    let handle: WorkspaceHandle =
        serde_json::from_value(opened.result["workspace"].clone()).unwrap();
    let count = |query: &str| -> i64 {
        rusqlite::Connection::open(&db)
            .unwrap()
            .query_row(query, [], |row| row.get(0))
            .unwrap()
    };
    let bound = || count("SELECT COUNT(*) FROM collection_records");

    write_file(
        scratch.path(),
        "tasks/a.md",
        format!("---\nid: {RECORD_ID}\nTitle: First\n---\n").as_bytes(),
    );
    reconcile_capture(&transport, &handle, 10).await;
    let status = call(&transport, &handle, 40, "capture.flush", json!({})).await;
    assert_eq!(status["degraded"], false, "{status}");
    assert_eq!(
        count("SELECT COUNT(*) FROM snapshots WHERE path='tasks/a.md'"),
        1,
        "capture saved the file"
    );
    let created = format!("---\nid: rec_{}\n---\n", "b".repeat(26));
    call(
        &transport,
        &handle,
        39,
        "versionedText.write",
        json!({
            "versionId": "main", "path": "tasks/b.md", "origin": "api",
            "publish": true, "createOnly": true, "text": created,
        }),
    )
    .await;
    assert_eq!(
        count("SELECT COUNT(*) FROM collection_records"),
        0,
        "the Collections update waits for the pull"
    );
    assert_eq!(
        call(
            &transport,
            &handle,
            41,
            "sync.collectionsWaiting",
            json!({})
        )
        .await,
        json!({ "waiting": true })
    );

    let mut abandoning = params;
    abandoning["abandonOrdinaryPull"] = json!(true);
    let reopened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(42, "workspace.open", None, abandoning),
    )
    .await
    .expect("abandon on the open binding");
    assert_eq!(reopened.result["workspace"], json!(handle));
    assert_eq!(
        call(
            &transport,
            &handle,
            43,
            "sync.collectionsWaiting",
            json!({})
        )
        .await,
        json!({ "waiting": false })
    );
    let mut id = 50;
    while bound() < 2 {
        assert!(id < 90, "capture never ran the woken update");
        call(&transport, &handle, id, "capture.flush", json!({})).await;
        id += 1;
    }
}

use std::sync::Arc;
