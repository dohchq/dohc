use super::*;
use base64::Engine as _;
use dohc_engine_collab::{ContentKind, Ydoc};

async fn fixture() -> RewriteFixture {
    let (fixture, links_hold) = RewriteFixture::renamed(&[BODY; 3]).await;
    drop(links_hold);
    fixture
}

impl RewriteFixture {
    async fn open_document(&self) -> String {
        self.open_path("source-0000.md").await
    }
    async fn open_path(&self, path: &str) -> String {
        let (session, blob) = self
            .service
            .ydoc_open(
                &RequestContext::unbounded(),
                Some(self.handle.clone()),
                json!({"versionId":"main","path":path,"contentKind":"richdoc"}),
                101,
            )
            .await
            .unwrap();
        let doc = Ydoc::wire();
        doc.apply(&blob.bytes).unwrap();
        if let Some(seed) = session["seedContent"].as_str() {
            let update = doc.richdoc_wikilinks_for_test(seed).unwrap();
            self.service
                .ydoc_record_update(
                    &RequestContext::unbounded(),
                    Some(self.handle.clone()),
                    Some("ordinary-seed".into()),
                    json!({"sessionId":session["sessionId"],"seed":true,
                    "expectedLineageClaimId":session["lineageClaimId"],
                    "updateBase64":base64::engine::general_purpose::STANDARD.encode(update)}),
                )
                .await
                .unwrap();
        }
        session["sessionId"].as_str().unwrap().into()
    }
    async fn edit(&self, sid: &str, text: &str) {
        let key = self
            .service
            .sessions
            .lock_for_test()
            .get(sid)
            .unwrap()
            .key
            .clone();
        let reader = EngineStore::open_read_only(&engine_db_path(&self.root).unwrap()).unwrap();
        let doc = reader
            .read_with(|conn| dohc_engine_collab::load_doc_in(conn, &key))
            .unwrap();
        let update = doc.richdoc_wikilinks_for_test(text).unwrap();
        let claim = self
            .service
            .sessions
            .lock_for_test()
            .get(sid)
            .unwrap()
            .lineage_claim_id
            .clone();
        self.service
            .ydoc_record_update(
                &RequestContext::unbounded(),
                Some(self.handle.clone()),
                Some("typing".into()),
                json!({"sessionId":sid,"expectedLineageClaimId":claim,
                "updateBase64":base64::engine::general_purpose::STANDARD.encode(update)}),
            )
            .await
            .unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rpc_open_source_stays_open_through_rewrite_and_undo() {
    let f = fixture().await;
    let sid = f.open_document().await;
    let mut events = f.service.events().subscribe();
    let rewritten = f.rpc("history.rewriteLinks", "open-forward").await;
    assert_eq!(rewritten["documents"], 3);
    assert_eq!(rewritten["complete"], true);
    assert!(f.service.sessions.lock_for_test().contains_key(&sid));
    let mut forward_resync = false;
    while let Ok(event) = events.try_recv() {
        forward_resync |= event.name == "ydoc.remoteUpdate"
            && event.payload["sessionId"] == sid
            && event.payload["resyncRequired"] == true;
    }
    assert!(forward_resync);
    f.edit(
        &sid,
        "typing [[new#part|edited label]] [[./new.md]] [old](new.md) [[new]]",
    )
    .await;
    let undone = f.rpc("history.undo", "open-undo").await;
    assert_eq!(undone["notRestored"], json!([]));
    assert_eq!(undone["momentCount"], 4);
    let stays_open = f.service.sessions.lock_for_test().contains_key(&sid);
    let mut inverse_resync = false;
    while let Ok(event) = events.try_recv() {
        inverse_resync |= event.name == "ydoc.remoteUpdate"
            && event.payload["sessionId"] == sid
            && event.payload["resyncRequired"] == true;
    }
    let text = f.text_at("source-0000.md").await;
    assert_eq!(
        text,
        "typing [[old#part|edited label]] [[./old.md]] [old](old.md) [[new]]\n"
    );
    {
        let key = f
            .service
            .sessions
            .lock_for_test()
            .get(&sid)
            .unwrap()
            .key
            .clone();
        let reader = EngineStore::open_read_only(&engine_db_path(&f.root).unwrap()).unwrap();
        let doc = reader
            .read_with(|conn| dohc_engine_collab::load_doc_in(conn, &key))
            .unwrap();
        assert!(
            doc.project(ContentKind::Richdoc)
                .unwrap()
                .content
                .contains(&text)
        );
    }
    f.service.workspace_close(Some(f.handle)).await.unwrap();
    assert!(stays_open, "Undo closed the write member's session");
    assert!(inverse_resync);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn duplicate_undo_closes_an_edited_copy_and_preserves_mains_guard() {
    let f = fixture().await;
    let operation = "dohc-operation:open-copy";
    let copy = f
        .open
        .actor
        .duplicate_file(
            dohc_engine_domain::DuplicateFile {
                workspace_id: WS.into(),
                version_id: "main".into(),
                from_path: "source-0000.md".into(),
                to_path: "copy.md".into(),
                operation_id: operation.into(),
                author_json: None,
                now_ms: 5,
            },
            f.open.root.clone(),
            Arc::new(NoFaults),
        )
        .await
        .unwrap();
    let object = copy.moments[0].object_id.clone();
    let original = copy.moments[0].moment_id.clone();
    let placed = f
        .open
        .actor
        .history_undo_place(
            WS.into(),
            dohc_engine_runtime::HistoryUndoResult {
                operation_id: operation.into(),
                version_id: copy.version_id,
                moments: copy.moments,
                compensation_operation_id: operation.into(),
                deduped: false,
                materialized: false,
                not_restored: vec![],
            },
            f.open.root.clone(),
            Arc::new(f.service.self_writes.scoped(&f.open.root)),
            6,
            |_| {},
        )
        .await;
    assert!(placed.materialized);
    let sid = f.open_path("copy.md").await;
    f.edit(&sid, "typed copy [[old#part|label]]").await;
    let key = f
        .service
        .sessions
        .lock_for_test()
        .get(&sid)
        .unwrap()
        .key
        .clone();
    let reader = EngineStore::open_read_only(&engine_db_path(&f.root).unwrap()).unwrap();
    let projection = reader
        .read_with(|c| dohc_engine_collab::load_doc_in(c, &key))
        .unwrap()
        .project(ContentKind::Richdoc)
        .unwrap();
    let expected_settle = format!(
        "moment-ydoc-{}",
        dohc_engine_storage::hex_sha256(
            format!(
                "{}\0main\0{}\0copy.md\0{}\0{}\0{}",
                WS, object, sid, original, projection.source_state_vector_sha256
            )
            .as_bytes()
        )
    );
    let result = f
        .transport
        .call(
            RequestContext::unbounded(),
            Request {
                id: 110,
                method: "history.undo".into(),
                workspace: Some(f.handle.clone()),
                deadline_ms: None,
                idempotency_key: Some("undo-open-copy".into()),
                progress: false,
                params: json!({"operationId": operation}),
            },
        )
        .await;
    let closed = !f.service.sessions.lock_for_test().contains_key(&sid);
    let exists = f.root.join("copy.md").exists();
    let moments: Vec<String> = reader
        .read_with(|c| {
            c.prepare(
                "SELECT moment_id FROM moments WHERE object_id=?1 AND metadata_origin='ydoc'",
            )?
            .query_map([object], |r| r.get(0))?
            .collect::<Result<_, _>>()
        })
        .unwrap();
    drop(reader);
    f.service.workspace_close(Some(f.handle)).await.unwrap();
    assert!(closed, "Duplicate Undo left the copy's session open");
    assert_eq!(
        moments,
        vec![expected_settle],
        "Duplicate must only settle in its closing fence, never as a link baseline"
    );
    let error = result.expect_err("changed copy must retain main's guarded delete");
    assert!(
        error.message.contains("copy changed after Duplicate"),
        "{error:?}"
    );
    assert!(exists);
}
