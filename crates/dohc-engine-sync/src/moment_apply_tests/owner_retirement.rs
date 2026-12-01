//! A page retired while this computer owned it closes its owner generation.
use super::*;
use dohc_engine_collab::owner_outbox::{
    OwnerDeliveryReceipt, OwnerOutboxAppendResult, OwnerOutboxError, OwnerOutboxQuarantineInput,
    OwnerOutboxRefuseInput, acknowledge_taken,
    draft::append_draft_in_tx,
    enrollment::{OwnerEnrollmentPreparation, prepare_in},
    list_restore_fenced_in,
    publication::{PublicationContentKind, PublicationProof, contains_in},
    quarantine, read_pending, refuse_entry_in_tx,
    release::{release_in_tx, request_in_tx},
    retirement::{RETIRED_REASON, close_retired_in_tx, retired_in, stranded_in},
};
use dohc_engine_storage::{FaultAction, FaultInjector, FaultPoint, TxnOutcome};

struct CrashBeforePersist;
impl FaultInjector for CrashBeforePersist {
    fn poll(&self, point: FaultPoint) -> FaultAction {
        if point == FaultPoint::StorageBeforePersist {
            FaultAction::Crash
        } else {
            FaultAction::Continue
        }
    }
}

fn key() -> DocKey {
    DocKey::new("ws", "main", "object").unwrap()
}

fn append(owner: &mut RestoreOwner, append_key: &str, paragraph: &str) -> OwnerOutboxAppendResult {
    let update = edit(owner, paragraph);
    append_update(owner, append_key, update)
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

/// Every owner binding left has a text head in its main version, at its
/// object and its current path.
fn assert_bindings_have_text_heads(store: &EngineStore) {
    let headless: i64 = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM ydoc_owner_bindings b WHERE NOT EXISTS(SELECT 1 FROM snapshots s \
                 WHERE s.workspace_id=b.workspace_id AND s.version_id=b.main_version_id AND s.object_id=b.object_id \
                   AND s.content_kind='text' AND s.path=json_extract(b.binding_json,'$.currentPath'))",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    assert_eq!(headless, 0, "an owner binding outlived its text head");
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

fn count(store: &EngineStore, table: &str) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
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
    assert_eq!(count(&owner.store, "ydoc_owner_bindings"), 0);
    assert_bindings_have_text_heads(&owner.store);
    assert_eq!(count(&owner.store, "ydoc_owner_applied_frames"), 0);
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
                contains_in(
                    conn,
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
    let settlements = count(&owner.store, "owner_pending_settlements");
    let devices = count(&owner.store, "live_device_application_bindings");
    retire(&mut owner.store).unwrap();
    assert_eq!(count(&owner.store, "ydoc_docs"), 0);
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
        count(&owner.store, "owner_pending_settlements"),
        settlements
    );
    assert_eq!(
        count(&owner.store, "live_device_application_bindings"),
        devices
    );
}

/// The relay took the owner's edit and no save holds it, so no queue entry
/// keeps its bytes. Retirement keeps them for the recovery copy.
#[test]
fn retiring_a_page_keeps_an_edit_the_relay_took_but_has_not_saved() {
    let mut owner = restore_owner();
    let taken_edit = edit(&owner, "taken edit");
    let taken = append_update(&mut owner, "taken", taken_edit.clone());
    acknowledge_taken(
        &mut owner.store,
        &mut dohc_engine_collab::WriterDocCache::default(),
        "ws",
        &taken.outbox_id,
        &OwnerDeliveryReceipt {
            delivery_id: taken.delivery_id.clone(),
            update_digest: taken.update_digest.clone(),
            journal_cursor: owner.observed.accepted_cursor + 1,
            accepting_host_epoch: 1,
        },
    )
    .unwrap();
    assert_eq!(count(&owner.store, "ydoc_owner_taken_rows"), 1);
    assert!(pending_digests(&owner.store).is_empty());
    retire(&mut owner.store).unwrap();
    assert_eq!(count(&owner.store, "ydoc_owner_taken_rows"), 0);
    assert_eq!(
        pending_digests(&owner.store),
        vec![taken.update_digest.clone()]
    );
    assert_retired(
        &owner,
        &taken.outbox_id,
        &owner.observed.checkpoint_digest,
        1,
    );
    let (updates, markdown) = recovery_copy(&owner.store, &taken.outbox_id);
    assert_eq!(updates, vec![taken_edit]);
    assert!(markdown.contains("taken edit"));
}

#[test]
fn a_restore_successor_another_lineage_or_a_revived_page_is_evaluated_again() {
    let mut owner = restore_owner();
    append(&mut owner, "unsent", "unsent edit");
    retire(&mut owner.store).unwrap();
    let binding = owner.observed.binding.clone();
    let mut successor = binding.clone();
    successor.restore_fence_generation += 1;
    let mut other = binding.clone();
    other.lineage_claim_id = "f".repeat(64);
    owner
        .store
        .read_with(|conn| {
            assert!(retired_in(conn, &binding)?);
            assert!(!retired_in(conn, &successor)?);
            assert!(!retired_in(conn, &other)?);
            Ok::<_, OwnerOutboxError>(())
        })
        .unwrap();
    dohc_engine_collab::claim_base(
        &mut owner.store,
        &key(),
        YdocContentKind::Richdoc,
        &owner.checkpoint,
        &NoFaults,
        30,
    )
    .unwrap();
    owner
        .store
        .read_with(|conn| {
            assert!(!retired_in(conn, &binding)?);
            assert!(!matches!(
                prepare_in(conn, &binding, "relay", false),
                Ok(OwnerEnrollmentPreparation::Retired)
            ));
            Ok::<_, OwnerOutboxError>(())
        })
        .unwrap();
}

#[test]
fn retiring_a_page_whose_stop_waits_closes_its_generation() {
    let mut owner = restore_owner();
    let unsent = append(&mut owner, "unsent", "unsent edit");
    let binding = owner.observed.binding.clone();
    let cursor = owner.observed.accepted_cursor;
    let TxnOutcome::Committed(stop) = owner
        .store
        .write_with(&NoFaults, |tx| {
            request_in_tx(tx, &key(), true, 21)?;
            release_in_tx(
                tx,
                &binding,
                Some(cursor + 1),
                None,
                "person",
                22,
                |_, _, _, _, _| Ok(()),
            )
        })
        .unwrap()
    else {
        panic!("Stop must commit")
    };
    assert_eq!(
        (stop.state.as_str(), stop.answered),
        ("requested", true),
        "the Stop waits for the server's last save"
    );
    retire(&mut owner.store).unwrap();
    assert_eq!(count(&owner.store, "owner_live_stops"), 0);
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
}

/// The store a 167.1 build left after it deleted an owner-bound page: the
/// owner rows outlived the lineage. A writable open closes it once.
#[test]
fn the_open_sweep_closes_a_stranded_owner_binding_once_and_a_crash_keeps_it() {
    let mut owner = restore_owner();
    let unsent = append(&mut owner, "unsent", "unsent edit");
    let before = queues(&owner.store);
    strand(&mut owner.store);
    assert_eq!(count(&owner.store, "ydoc_owner_bindings"), 1);
    let adoptions = count(&owner.store, "live_owner_adoptions");
    let activations = count(&owner.store, "live_owner_activations");

    assert!(matches!(
        owner
            .store
            .write_with(&CrashBeforePersist, close_stranded)
            .unwrap(),
        TxnOutcome::Crashed { .. }
    ));
    assert_eq!(count(&owner.store, "ydoc_owner_bindings"), 1);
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
    assert_eq!(count(&owner.store, "live_owner_adoptions"), adoptions);
    assert_eq!(count(&owner.store, "live_owner_activations"), activations);
}

#[test]
fn the_open_sweep_leaves_bound_pages_and_scene_lineages_alone() {
    let mut owner = restore_owner();
    append(&mut owner, "unsent", "unsent edit");
    seed_text_moment(
        &mut owner.store,
        "scene",
        "scene.excalidraw",
        "{}",
        &format!("moment-ydoc-{}", "d".repeat(64)),
        None,
        true,
    );
    let scene = DocKey::new("ws", "main", "scene").unwrap();
    let base = Ydoc::wire();
    let _ = base.richdoc_append_paragraph("scene");
    dohc_engine_collab::claim_base(
        &mut owner.store,
        &scene,
        YdocContentKind::Scene,
        &base.encode_full_state(),
        &NoFaults,
        30,
    )
    .unwrap();
    let before = queues(&owner.store);
    let TxnOutcome::Committed(closed) = owner.store.write_with(&NoFaults, close_stranded).unwrap()
    else {
        panic!("the sweep must commit")
    };
    assert_eq!(closed, 0);
    assert_eq!(count(&owner.store, "ydoc_owner_bindings"), 1);
    assert_bindings_have_text_heads(&owner.store);
    assert_eq!(count(&owner.store, "ydoc_docs"), 2);
    assert_eq!(queues(&owner.store), before);
}

/// A delivery pass that waited on the server while capture retired the page
/// then reports its binding as changed. The queue stays retired.
#[test]
fn a_late_quarantine_keeps_a_retired_queue_retired() {
    let mut owner = restore_owner();
    let unsent = append(&mut owner, "unsent", "unsent edit");
    retire(&mut owner.store).unwrap();
    let observed_binding = |store: &EngineStore| -> Option<String> {
        store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT observed_binding_json FROM owner_ydoc_outboxes WHERE outbox_id=?1",
                    [&unsent.outbox_id],
                    |row| row.get(0),
                )
            })
            .unwrap()
    };
    let before = observed_binding(&owner.store);
    let mut moved = owner.observed.binding.clone();
    moved.current_path = "moved.md".into();
    moved.selector_paths = vec!["moved.md".into()];
    quarantine(
        &mut owner.store,
        "ws",
        OwnerOutboxQuarantineInput {
            outbox_id: unsent.outbox_id.clone(),
            reason: "binding-changed".into(),
            observed_binding: Some(moved),
        },
        50,
    )
    .unwrap();
    assert_eq!(observed_binding(&owner.store), before);
    assert_retired(
        &owner,
        &unsent.outbox_id,
        &owner.observed.checkpoint_digest,
        1,
    );
}
