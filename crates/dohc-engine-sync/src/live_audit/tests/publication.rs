use super::*;
use dohc_engine_collab::owner_outbox::publication::{
    PublicationContentKind, PublicationProof, contains_in,
};

fn settled_saves_and_rebuild_bytes(saves: i64) -> (Fixture, usize) {
    let mut f = fixture(true);
    bootstrap(&mut f, false).unwrap();
    let mut rebuild = f.bytes.len();
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.apply(&f.bytes).unwrap();
    for save in 1..=saves {
        let text = format!("Accepted save {save}. ").repeat(8_192);
        doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, &text)
            .unwrap();
        f.bytes = doc.encode_full_state();
        rebuild += f.bytes.len();
        accept_enrollment_event(&mut f, 2 * save);
        settle_bootstrap_publication(&mut f, 2 * save, &format!("save-{save}")).unwrap();
    }
    (f, rebuild)
}

fn last(f: &Fixture, kind: &str) -> ReplicationEnvelope {
    operations(&f.store)
        .into_iter()
        .rev()
        .find(|op| op.op_kind == kind && op.payload["isBaseState"] != true)
        .unwrap()
}

fn published(f: &Fixture, op: &ReplicationEnvelope) -> bool {
    matches!(
        crate::owner_publication_prefix(&f.store, "ws", std::slice::from_ref(op), 64 << 20),
        Ok(prefix) if prefix.allowed_ops == 1
    )
}

fn charge(f: &Fixture, kind: PublicationContentKind, digest: &str) -> usize {
    let key = DocKey::new("ws", "main", "object").unwrap();
    let mut remaining = 64 << 20;
    let proof = f
        .store
        .read_with(|conn| {
            Ok::<_, SyncError>(contains_in(
                conn,
                &key,
                "note.md",
                Some(&f.binding.lineage_claim_id),
                kind,
                digest,
                &mut remaining,
            ))
        })
        .unwrap()
        .unwrap();
    assert_eq!(proof, PublicationProof::Contained);
    (64 << 20) - remaining
}

#[test]
fn a_page_of_saves_above_one_rebuild_publishes_in_full() {
    let (f, rebuild) = settled_saves_and_rebuild_bytes(4);
    let queued = operations(&f.store);
    let count = |kind: &str| queued.iter().filter(|op| op.op_kind == kind).count();
    assert_eq!((count("ydoc.update"), count("moment.append")), (5, 4));
    let prefix = crate::owner_publication_prefix(&f.store, "ws", &queued, rebuild - 1).unwrap();
    assert_eq!(prefix.allowed_ops, queued.len(), "{prefix:?}");
}

#[test]
fn the_charge_for_one_save_stays_flat_as_the_history_grows() {
    let charges = |saves| {
        let (f, _) = settled_saves_and_rebuild_bytes(saves);
        let update = last(&f, "ydoc.update");
        let moment = last(&f, "moment.append");
        (
            charge(
                &f,
                PublicationContentKind::Ydoc,
                update.payload["updateBlobSha256"].as_str().unwrap(),
            ),
            charge(
                &f,
                PublicationContentKind::Projection,
                moment.payload["payloadAfterBlobSha256"].as_str().unwrap(),
            ),
        )
    };
    assert_eq!(charges(2), charges(4));
}

#[test]
fn a_save_outside_the_accepted_history_stays_held() {
    let (mut f, _) = settled_saves_and_rebuild_bytes(2);
    let update = last(&f, "ydoc.update");
    let moment = last(&f, "moment.append");
    assert!(published(&f, &update) && published(&f, &moment));
    assert!(
        crate::owner_publication_prefix(&f.store, "ws", std::slice::from_ref(&update), 0)
            .unwrap()
            .pending
            .is_some_and(|pending| pending.history_held.is_some())
    );

    let draft = dohc_engine_collab::Ydoc::wire();
    draft.apply(&f.bytes).unwrap();
    draft
        .rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, "Private draft.")
        .unwrap();
    let private = draft.encode_full_state();
    let digest = hex_sha256(&private);
    f.store
        .write_with(&NoFaults, |tx| {
            put_binary_blob(tx, &private).map_err(SyncError::Storage)
        })
        .unwrap();
    let mut private_update = update.clone();
    private_update.payload["updateBlobSha256"] = json!(digest);
    assert!(!published(&f, &private_update));
    let mut private_moment = moment.clone();
    private_moment.payload["payloadAfterBlobSha256"] = json!(hex_sha256(b"Private draft."));
    assert!(!published(&f, &private_moment));

    let mut foreign = update.clone();
    foreign.payload["path"] = json!("foreign.md");
    assert!(!published(&f, &foreign));
    let mut foreign = moment.clone();
    for side in ["path", "payloadBeforePath", "payloadAfterPath"] {
        foreign.payload[side] = json!("foreign.md");
    }
    assert!(!published(&f, &foreign));

    let other = hex_sha256(b"another lineage");
    f.store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO live_accepted_updates(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,event_count,journal_cursor,delivery_id,metadata_json,update_sha256,suffix_count,suffix_bytes,evidence_digest)
                 SELECT relay_database_namespace,workspace_id,main_version_id,object_id,?2,event_count,3,'other-3',json_set(metadata_json,'$.accepted.receipt.updateDigest',?1,'$.accepted.receipt.journalCursor',3),?1,suffix_count,suffix_bytes,evidence_digest
                 FROM live_accepted_updates WHERE event_count=1",
                params![digest, other],
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
    assert!(!published(&f, &private_update));
    let mut other_lineage = private_update.clone();
    other_lineage.payload["lineageClaimId"] = json!(other);
    assert!(!published(&f, &other_lineage));

    f.store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE live_accepted_updates SET update_sha256=?1 WHERE lineage_claim_id=?2 AND event_count=2",
                params![digest, f.binding.lineage_claim_id],
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
    assert!(!published(&f, &private_update));
}

#[test]
fn a_restore_checkpoint_keeps_its_saves_held() {
    let (mut f, _) = settled_saves_and_rebuild_bytes(2);
    let update = last(&f, "ydoc.update");
    let moment = last(&f, "moment.append");
    assert!(published(&f, &update) && published(&f, &moment));
    f.store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO live_restore_fences(workspace_id,main_version_id,object_id,relay_database_namespace,operation_id,input_json,receipt_json) VALUES ('ws','main','elsewhere','relay','restore','{}','{}')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO live_accepted_checkpoints(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,event_count,journal_cursor,terminal_json,binding_json,origin_stamp,state_sha256,evidence_digest,restore_operation_id,restore_stamp)
                 SELECT c.relay_database_namespace,c.workspace_id,c.main_version_id,c.object_id,c.lineage_claim_id,u.event_count,u.journal_cursor,json_extract(u.metadata_json,'$.accepted.receipt'),c.binding_json,c.origin_stamp,c.state_sha256,u.evidence_digest,'restore',?1
                 FROM live_accepted_checkpoints c JOIN live_accepted_updates u USING(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id)
                 WHERE c.event_count=0 AND u.event_count=2",
                ["e".repeat(64)],
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
    assert!(!published(&f, &update) && !published(&f, &moment));
}

#[test]
fn the_save_a_checkpoint_ends_on_is_proven_by_its_record() {
    let (mut f, rebuild) = settled_saves_and_rebuild_bytes(2);
    let update = last(&f, "ydoc.update");
    f.store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO live_accepted_checkpoints(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id,event_count,journal_cursor,terminal_json,binding_json,origin_stamp,state_sha256,evidence_digest)
                 SELECT c.relay_database_namespace,c.workspace_id,c.main_version_id,c.object_id,c.lineage_claim_id,u.event_count,u.journal_cursor,json_extract(u.metadata_json,'$.accepted.receipt'),c.binding_json,c.origin_stamp,?1,u.evidence_digest
                 FROM live_accepted_checkpoints c JOIN live_accepted_updates u USING(relay_database_namespace,workspace_id,main_version_id,object_id,lineage_claim_id)
                 WHERE c.event_count=0 AND u.event_count=2",
                [hex_sha256(&f.bytes)],
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
    let prefix =
        crate::owner_publication_prefix(&f.store, "ws", std::slice::from_ref(&update), rebuild / 4)
            .unwrap();
    assert_eq!(prefix.allowed_ops, 1, "{prefix:?}");
}

#[test]
fn a_second_reference_to_a_rebuilt_note_reuses_the_rebuild() {
    let (mut f, _) = settled_saves_and_rebuild_bytes(2);
    let mut moment = last(&f, "moment.append");
    let after = moment.payload["payloadAfterBlobSha256"]
        .as_str()
        .unwrap()
        .to_owned();
    f.store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE live_device_settlements SET markdown_digest=?2 WHERE markdown_digest=?1",
                params![after, "f".repeat(64)],
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
    let rebuild = charge(&f, PublicationContentKind::Projection, &after);
    moment.payload["payloadBeforeBlobSha256"] = json!(after);
    let prefix =
        crate::owner_publication_prefix(&f.store, "ws", std::slice::from_ref(&moment), rebuild + 1)
            .unwrap();
    assert_eq!(prefix.allowed_ops, 1, "{prefix:?}");
}
