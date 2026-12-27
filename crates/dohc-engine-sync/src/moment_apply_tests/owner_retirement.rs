//! A page retired while this computer owned it closes its owner generation.
use super::*;
use dohc_engine_collab::owner_outbox::{
    OwnerOutboxAppendResult, OwnerOutboxError, OwnerOutboxRefuseInput,
    draft::append_draft_in_tx,
    enrollment::{OwnerEnrollmentPreparation, prepare_in},
    list_restore_fenced_in,
    publication::{PublicationContentKind, PublicationProof, PublicationReader},
    read_pending, refuse_entry_in_tx,
    retirement::{RETIRED_REASON, close_retired_in_tx, retired_in, stranded_in},
};
use dohc_engine_storage::{FaultPoint, TxnOutcome};
use dohc_engine_testkit::ScriptedFaults;

fn key() -> DocKey {
    DocKey::new("ws", "main", "object").unwrap()
}

/// An edit made on the owner's accepted checkpoint.
fn edit(owner: &RestoreOwner, paragraph: &str) -> Vec<u8> {
    let edit = Ydoc::wire();
    edit.apply(&owner.checkpoint).unwrap();
    edit.richdoc_append_paragraph(paragraph)
}

fn append_update(
    owner: &mut RestoreOwner,
    append_key: &str,
    update: Vec<u8>,
) -> OwnerOutboxAppendResult {
    let observed = owner.observed.clone();
    let TxnOutcome::Committed(result) = owner
        .store
        .write_with(&NoFaults, |tx| {
            append_draft_in_tx(
                tx,
                "ws",
                &observed.binding,
                observed.revision,
                append_key.into(),
                update.clone(),
                20,
            )
        })
        .unwrap()
    else {
        panic!("draft must commit")
    };
    result
}

fn retire(store: &mut EngineStore) -> Result<(), SyncError> {
    match store.write_with(&NoFaults, |tx| {
        crate::retire_ydoc_lineage_in_tx(tx, "ws", "main", "object")
    })? {
        TxnOutcome::Committed(()) => Ok(()),
        TxnOutcome::Crashed { .. } => panic!("retirement must commit"),
    }
}

/// What a build before the closure left: the lineage gone, its owner rows kept.
fn strand(store: &mut EngineStore) {
    store
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(
                "DELETE FROM ydoc_updates WHERE object_id='object';
                 DELETE FROM ydoc_snapshots WHERE object_id='object';
                 DELETE FROM ydoc_deferred_updates WHERE object_id='object';
                 DELETE FROM ydoc_base_relay_candidates WHERE object_id='object';
                 DELETE FROM ydoc_docs WHERE object_id='object';",
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
}

/// Closes every stranded document in one transaction, so one fault rolls back
/// all of them. The open sweep instead gives each document its own transaction.
fn close_stranded(tx: &rusqlite::Transaction<'_>) -> Result<usize, OwnerOutboxError> {
    let keys = stranded_in(tx)?;
    for key in &keys {
        close_retired_in_tx(tx, key, 40)?;
    }
    Ok(keys.len())
}

type Queue = (String, String, Option<String>, Option<String>, i64);

/// Each queue: id, state, reason, kept checkpoint, pending entries.
fn queues(store: &EngineStore) -> Vec<Queue> {
    store
        .read_with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT outbox_id,state,quarantine_reason,kept_checkpoint_digest,pending_entry_count \
                 FROM owner_ydoc_outboxes ORDER BY outbox_id",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?))
            })?;
            rows.collect::<Result<Vec<Queue>, _>>()
        })
        .unwrap()
}

/// The pending edits a recovery copy reads, in order.
fn pending_digests(store: &EngineStore) -> Vec<String> {
    store
        .read_with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT update_digest FROM owner_ydoc_outbox_entries WHERE pending=1 \
                 AND update_blob_digest=update_digest ORDER BY outbox_id,sequence",
            )?;
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            rows.collect::<Result<Vec<_>, _>>()
        })
        .unwrap()
}

/// What a recovery copy of the queue reads: its kept checkpoint, its base and
/// its pending edits in order, and the Markdown they make together.
fn recovery_copy(store: &EngineStore, outbox_id: &str) -> (Vec<Vec<u8>>, String) {
    let pending = read_pending(store, "ws", outbox_id).unwrap();
    let kept: String = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT kept_checkpoint_digest FROM owner_ydoc_outboxes WHERE outbox_id=?1",
                [outbox_id],
                |row| row.get(0),
            )
        })
        .unwrap();
    let checkpoint = store.get_binary_blob(&kept).unwrap().unwrap();
    let updates: Vec<Vec<u8>> = pending
        .entries
        .into_iter()
        .map(|entry| entry.update)
        .collect();
    let doc = Ydoc::wire();
    for part in [&checkpoint, &pending.base_update]
        .into_iter()
        .chain(&updates)
    {
        doc.apply(part).unwrap();
    }
    (
        updates,
        doc.project(YdocContentKind::Richdoc).unwrap().content,
    )
}

/// The closed generation is save-only, unbound, and skipped by delivery.
fn assert_retired(owner: &RestoreOwner, outbox_id: &str, checkpoint_digest: &str, pending: i64) {
    assert_eq!(
        owner.store.table_row_count("ydoc_owner_bindings").unwrap(),
        0
    );
    assert_eq!(
        owner
            .store
            .table_row_count("ydoc_owner_applied_frames")
            .unwrap(),
        0
    );
    assert_eq!(
        queues(&owner.store),
        vec![(
            outbox_id.to_owned(),
            "quarantined".to_owned(),
            Some(RETIRED_REASON.to_owned()),
            Some(checkpoint_digest.to_owned()),
            pending,
        )]
    );
    let listed = owner
        .store
        .read_with(|conn| list_restore_fenced_in(conn, "ws", None, 64))
        .unwrap();
    assert_eq!(
        listed
            .iter()
            .map(|queue| queue.outbox_id.as_str())
            .collect::<Vec<_>>(),
        vec![outbox_id]
    );
    let binding = &owner.observed.binding;
    owner
        .store
        .read_with(|conn| {
            assert_eq!(
                PublicationReader::new(&conn.unchecked_transaction().unwrap()).contains(
                    &key(),
                    &binding.current_path,
                    Some(&binding.lineage_claim_id),
                    PublicationContentKind::Projection,
                    &hex_sha256(b"next text"),
                    &mut 8,
                )?,
                PublicationProof::Unbound
            );
            assert!(retired_in(conn, binding)?);
            assert!(matches!(
                prepare_in(conn, binding, "relay", false)?,
                OwnerEnrollmentPreparation::Retired
            ));
            Ok::<_, OwnerOutboxError>(())
        })
        .unwrap();
}

#[test]
fn retiring_an_owner_bound_page_closes_its_generation_and_keeps_every_edit() {
    let mut owner = restore_owner();
    let refused_edit = edit(&owner, "refused edit");
    let unsent_edit = edit(&owner, "unsent edit");
    let refused = append_update(&mut owner, "refused", refused_edit.clone());
    let unsent = append_update(&mut owner, "unsent", unsent_edit.clone());
    assert_eq!(refused.outbox_id, unsent.outbox_id);
    owner
        .store
        .write_with(&NoFaults, |tx| {
            refuse_entry_in_tx(
                tx,
                "ws",
                &OwnerOutboxRefuseInput {
                    outbox_id: refused.outbox_id.clone(),
                    delivery_id: refused.delivery_id.clone(),
                    update_digest: refused.update_digest.clone(),
                    reason: "provenance-refused".into(),
                },
                21,
            )
        })
        .unwrap();
    let settlements = owner
        .store
        .table_row_count("owner_pending_settlements")
        .unwrap();
    let devices = owner
        .store
        .table_row_count("live_device_application_bindings")
        .unwrap();
    retire(&mut owner.store).unwrap();
    assert_eq!(owner.store.table_row_count("ydoc_docs").unwrap(), 0);
    // The refused edit is pending again, so the recovery copy holds both.
    assert_eq!(
        pending_digests(&owner.store),
        vec![refused.update_digest.clone(), unsent.update_digest.clone()]
    );
    assert_retired(
        &owner,
        &unsent.outbox_id,
        &owner.observed.checkpoint_digest,
        2,
    );
    // The page is gone, so the queue holds the only copy of both edits.
    let expected = Ydoc::wire();
    for part in [&owner.checkpoint, &refused_edit, &unsent_edit] {
        expected.apply(part).unwrap();
    }
    let (updates, markdown) = recovery_copy(&owner.store, &unsent.outbox_id);
    assert_eq!(updates, vec![refused_edit, unsent_edit]);
    assert!(markdown.contains("refused edit") && markdown.contains("unsent edit"));
    assert_eq!(
        markdown,
        expected.project(YdocContentKind::Richdoc).unwrap().content
    );
    assert_eq!(
        owner
            .store
            .table_row_count("owner_pending_settlements")
            .unwrap(),
        settlements
    );
    assert_eq!(
        owner
            .store
            .table_row_count("live_device_application_bindings")
            .unwrap(),
        devices
    );
}

/// The store a 167.1 build left after it deleted an owner-bound page: the
/// owner rows outlived the lineage. A writable open closes it once.
#[test]
fn the_open_sweep_closes_a_stranded_owner_binding_once_and_a_crash_keeps_it() {
    let mut owner = restore_owner();
    let update = edit(&owner, "unsent edit");
    let unsent = append_update(&mut owner, "unsent", update);
    let before = queues(&owner.store);
    strand(&mut owner.store);
    assert_eq!(
        owner.store.table_row_count("ydoc_owner_bindings").unwrap(),
        1
    );
    let adoptions = owner.store.table_row_count("live_owner_adoptions").unwrap();
    let activations = owner
        .store
        .table_row_count("live_owner_activations")
        .unwrap();

    assert!(matches!(
        owner
            .store
            .write_with(
                ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist).as_ref(),
                close_stranded
            )
            .unwrap(),
        TxnOutcome::Crashed { .. }
    ));
    assert_eq!(
        owner.store.table_row_count("ydoc_owner_bindings").unwrap(),
        1
    );
    assert_eq!(queues(&owner.store), before);

    let mut closed = Vec::new();
    for _ in 0..2 {
        let TxnOutcome::Committed(count) =
            owner.store.write_with(&NoFaults, close_stranded).unwrap()
        else {
            panic!("the sweep must commit")
        };
        closed.push(count);
    }
    assert_eq!(closed, vec![1, 0]);
    // The prefix the relay never accepted is still whole for the recovery copy.
    assert_eq!(
        pending_digests(&owner.store),
        vec![unsent.update_digest.clone()]
    );
    assert_retired(
        &owner,
        &unsent.outbox_id,
        &owner.observed.checkpoint_digest,
        1,
    );
    assert_eq!(
        owner.store.table_row_count("live_owner_adoptions").unwrap(),
        adoptions
    );
    assert_eq!(
        owner
            .store
            .table_row_count("live_owner_activations")
            .unwrap(),
        activations
    );
}
