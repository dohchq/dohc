use super::*;
use crate::rpc::test_common::request;
use crate::rpc::test_fixtures::{OwnerEditor, open_owner_editor};
use dohc_engine_collab::Ydoc;
use dohc_engine_storage::{EngineStore, hex_sha256};

#[tokio::test]
async fn observed_editor_reopens_pending_work_without_publishing_it() {
    accepted_frame_editor_case(EditorCase::Peer).await;
}

#[tokio::test]
async fn accepted_frame_does_not_adopt_replacement_binding() {
    accepted_frame_editor_case(EditorCase::Replaced).await;
}

#[tokio::test]
async fn accepted_frame_does_not_unfreeze_quarantined_editor() {
    accepted_frame_editor_case(EditorCase::Quarantined).await;
}

#[tokio::test]
async fn edit_after_a_frame_the_session_has_not_seen_is_recorded() {
    accepted_frame_editor_case(EditorCase::Lagging).await;
}

#[derive(Clone, Copy)]
enum EditorCase {
    Peer,
    Replaced,
    Quarantined,
    Lagging,
}

async fn accepted_frame_editor_case(case: EditorCase) {
    let scratch = dohc_engine_testkit::ScratchDir::new().unwrap();
    let OwnerEditor {
        service,
        connection,
        ingress: _ingress,
        handle,
        bytes,
        mut binding,
        doc,
        opened,
        db,
        key,
        text,
        initial_moments: before,
        open_params,
    } = open_owner_editor(&scratch).await;
    let update = doc.richdoc_append_paragraph("durable pending edit");
    let sid = opened["sessionId"].as_str().unwrap();
    let claim = opened["lineageClaimId"].as_str().unwrap();
    let encoded = base64::engine::general_purpose::STANDARD.encode(&update);
    let attribution = json!({"actorKind":"agent","onBehalfOf":"local-person","depth":0});
    for stale in [json!(null), json!("replaced-claim")] {
        let error = service
            .ydoc_record_update(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                Some("stale-edit".into()),
                json!({"sessionId":sid,"updateBase64":encoded,"expectedLineageClaimId":stale}),
            )
            .await
            .unwrap_err();
        assert_eq!(error.message, "ydoc-lineage-stale");
    }
    let record = json!({"sessionId":sid,"updateBase64":encoded,"expectedLineageClaimId":claim,"actorOriginId":"trip-agent","attribution":attribution});
    let result = service
        .ydoc_record_update(
            &RequestContext::unbounded(),
            Some(handle.clone()),
            Some("edit-1".into()),
            record.clone(),
        )
        .await
        .unwrap();
    assert!(result.get("seq").is_none());
    assert_eq!(result["ownerDraft"]["sequence"], 1);
    assert_eq!(result["lineageClaimId"], claim);
    assert_eq!(result["lineageOriginatedHere"], false);
    assert_eq!(
        result,
        service
            .ydoc_record_update(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                Some("edit-1".into()),
                record
            )
            .await
            .unwrap()
    );
    // The append key names the agent the edit declared, so a retry that
    // names another agent, or none, is a different edit.
    for changed in [
        json!({"sessionId":sid,"updateBase64":encoded,"expectedLineageClaimId":claim,"actorOriginId":"other-agent","attribution":attribution}),
        json!({"sessionId":sid,"updateBase64":encoded,"expectedLineageClaimId":claim}),
    ] {
        let error = service
            .ydoc_record_update(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                Some("edit-1".into()),
                changed,
            )
            .await
            .unwrap_err();
        assert_eq!(error.message, "owner-outbox-append-key-mismatch");
    }
    let typed = doc.richdoc_append_paragraph("typed pending edit");
    let typed = json!({
        "sessionId":sid,
        "updateBase64":base64::engine::general_purpose::STANDARD.encode(&typed),
        "expectedLineageClaimId":claim,
        "actorOriginId":"local-person",
        "attribution":{"actorKind":"human","onBehalfOf":"local-person"}
    });
    service
        .ydoc_record_update(
            &RequestContext::unbounded(),
            Some(handle.clone()),
            Some("edit-2".into()),
            typed,
        )
        .await
        .unwrap();
    let error = service
        .ydoc_settle(
            &RequestContext::unbounded(),
            Some(handle.clone()),
            json!({"sessionId":sid}),
        )
        .await
        .unwrap_err();
    assert_eq!(error.message, "owner-outbox-frozen");
    let mut events = service.events.subscribe();
    let remote = Ydoc::wire();
    remote.apply(&bytes).unwrap();
    let update = remote.richdoc_append_paragraph("accepted peer edit");
    if matches!(case, EditorCase::Replaced) {
        // Replace the durable binding while the editor retains its old
        // descriptor. No actor operation runs during this fixture write.
        binding.restore_fence_generation += 1;
        let mut store = EngineStore::open(&db, 10).unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE ydoc_owner_bindings SET binding_json=?1",
                    [serde_json::to_string(&binding).unwrap()],
                )
                .unwrap();
                Ok::<_, dohc_engine_collab::OwnerOutboxError>(())
            })
            .unwrap();
    }
    if matches!(case, EditorCase::Quarantined) {
        service
            .owner_ydoc_outbox_quarantine(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({"outboxId":result["ownerDraft"]["outboxId"],"reason":"test quarantine"}),
            )
            .await
            .unwrap();
    }
    let mut ctx = RequestContext::unbounded();
    ctx.connection = Some(connection.handle());
    let input = crate::rpc::owner_delivery::OwnerInput {
        params: crate::rpc::owner_delivery::OwnerUpload::Accepted(
            crate::rpc::owner_delivery::OwnerUploadParams {
                binding: binding.clone(),
                relay_database_namespace: "relay".into(),
                expected_revision: 1,
                expected_native_head_sequence: 0,
                previous_accepted_cursor: 0,
                journal_cursor: 1,
                stream_id: 4,
                byte_length: update.len(),
                digest: hex_sha256(&update),
                host_vector_byte_length: None,
                rows_through: None,
            },
        ),
        bytes: update,
        reservation: std::sync::Arc::new(()),
    };
    let request = request(
        4,
        "ydoc.ownerDelivery.applyAcceptedFrame",
        Some(handle.clone()),
        json!({}),
    );
    let response = service
        .owner_delivery_apply(ctx, request, input)
        .await
        .unwrap();
    assert_eq!(response.response.result["acceptedCursor"], 1);
    let notice = events.try_recv().unwrap();
    assert_eq!(notice.name, "ydoc.remoteUpdate");
    assert_eq!(
        notice.payload,
        json!({"sessionId":sid,"resyncRequired":true})
    );
    assert!(events.try_recv().is_err());
    drop(response);
    if matches!(case, EditorCase::Lagging) {
        // The session's copy of the binding fell behind the frame. The
        // binding is unchanged, so the edit still belongs in its draft.
        for session in service.sessions.lock_for_test().values_mut() {
            if let Some(draft) = &mut session.owner_draft {
                draft.revision = 1;
            }
        }
    }
    // The client has not processed the accepted-frame resync yet. Its next
    // local edit still belongs to the same owner binding.
    let typed = doc.richdoc_append_paragraph("typed before accepted-frame resync");
    let recorded = service
        .ydoc_record_update(
            &RequestContext::unbounded(),
            Some(handle.clone()),
            Some("edit-3".into()),
            json!({
                "sessionId":sid,
                "updateBase64":base64::engine::general_purpose::STANDARD.encode(&typed),
                "expectedLineageClaimId":claim,
            }),
        )
        .await;
    if matches!(case, EditorCase::Replaced | EditorCase::Quarantined) {
        let error = recorded.unwrap_err();
        assert_eq!(
            error.message,
            match case {
                EditorCase::Replaced => "owner-outbox-parent-mismatch",
                _ => "owner-outbox-frozen",
            }
        );
        service.workspace_close(Some(handle)).await.unwrap();
        let store = EngineStore::open(&db, 40).unwrap();
        assert_eq!(
            store.table_row_count("owner_ydoc_outbox_entries").unwrap(),
            2
        );
        return;
    }
    let recorded =
        recorded.expect("accepted-frame revision must not refuse a local edit before resync");
    assert_eq!(recorded["ownerDraft"]["sequence"], 3);
    // Merge the remote frame only after the local append, as the client does.
    doc.apply(&remote.encode_full_state()).unwrap();
    let (_, resync) = service
        .ydoc_resync(
            &RequestContext::unbounded(),
            Some(handle.clone()),
            json!({"sessionId":sid}),
            2,
        )
        .await
        .unwrap();
    let resumed = Ydoc::wire();
    resumed.apply(&resync.bytes).unwrap();
    drop(resync);
    assert_eq!(
        resumed.project(ContentKind::Richdoc).unwrap().content,
        doc.project(ContentKind::Richdoc).unwrap().content
    );
    service
        .ydoc_close(
            &RequestContext::unbounded(),
            Some(handle.clone()),
            json!({"sessionId":sid,"settle":false}),
        )
        .await
        .unwrap();
    let (_, reopen) = service
        .ydoc_open(
            &RequestContext::unbounded(),
            Some(handle.clone()),
            open_params,
            3,
        )
        .await
        .unwrap();
    let reopened_doc = Ydoc::wire();
    reopened_doc.apply(&reopen.bytes).unwrap();
    drop(reopen);
    assert_eq!(
        reopened_doc.project(ContentKind::Richdoc).unwrap().content,
        doc.project(ContentKind::Richdoc).unwrap().content
    );
    service.workspace_close(Some(handle)).await.unwrap();
    let store = EngineStore::open(&db, 40).unwrap();
    assert_eq!(store.table_row_count("moments").unwrap(), before);
    assert_eq!(store.table_row_count("replication_log").unwrap(), 0);
    let declarations = store
        .read_with(|conn| {
            conn.prepare(
                "SELECT append_key,agent_declaration_json FROM owner_ydoc_outbox_entries ORDER BY sequence",
            )?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<Vec<(String, Option<String>)>>>()
        })
        .unwrap();
    assert_eq!(
        declarations,
        vec![
            (
                "edit-1".to_owned(),
                Some(
                    r#"{"agentId":"trip-agent","onBehalfOf":"local-person","depth":0}"#.to_owned()
                ),
            ),
            ("edit-2".to_owned(), None),
            ("edit-3".to_owned(), None),
        ]
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("owner.md")).unwrap(),
        text
    );
    assert_eq!(
        dohc_engine_collab::read_marker(&store, &key)
            .unwrap()
            .unwrap()
            .head_update_seq,
        1
    );
}
