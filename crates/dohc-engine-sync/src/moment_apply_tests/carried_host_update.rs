use super::*;
use crate::ydoc_apply::{LIVE_JOURNAL_CARRIED, LIVE_UNADMITTED_UPDATE};
use dohc_engine_collab::WriterDocCache;

const HOST: &str = "service-host:host";

fn key() -> DocKey {
    DocKey::new("ws", "main", "object").unwrap()
}

fn host_update(owner: &RestoreOwner, seq: i64, bytes: &[u8]) -> ReplicationEnvelope {
    let lineage = owner.observed.binding.lineage_claim_id.clone();
    update_from(owner, HOST, seq, bytes, &lineage, false)
}

fn update_from(
    owner: &RestoreOwner,
    origin: &str,
    seq: i64,
    bytes: &[u8],
    lineage: &str,
    base: bool,
) -> ReplicationEnvelope {
    let digest = owner.store.put_binary_blob(bytes).unwrap();
    ReplicationEnvelope {
        op_kind: "ydoc.update".into(),
        relay_seq: Some(100 + seq),
        payload: crate::ydoc_update_payload(
            &key(),
            "owner.md",
            YdocContentKind::Richdoc,
            &digest,
            lineage,
            None,
            None,
            base,
        ),
        ..envelope(origin, seq, "ws", json!({}))
    }
}

fn digest_of(update: &ReplicationEnvelope) -> String {
    update.payload["updateBlobSha256"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn arrive(
    owner: &mut RestoreOwner,
    cache: &mut WriterDocCache,
    update: &ReplicationEnvelope,
) -> ApplyDisposition<crate::YdocApplyResult> {
    apply_ydoc_envelope(&mut owner.store, cache, update, &NoFaults, &NoLiveLeases)
        .unwrap()
        .primary
}

fn assert_carried(disposition: ApplyDisposition<crate::YdocApplyResult>) {
    assert!(
        matches!(&disposition, ApplyDisposition::Applied(result)
            if !result.deferred && result.reason == Some(LIVE_JOURNAL_CARRIED)),
        "the note's live journal carries the host's update, not {disposition:?}"
    );
}

fn queued(owner: &RestoreOwner) -> Vec<i64> {
    owner
        .store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT origin_seq FROM ydoc_deferred_updates WHERE origin_id=?1 \
                 ORDER BY relay_seq,origin_seq",
            )?;
            statement
                .query_map([HOST], |row| row.get(0))?
                .collect::<Result<Vec<i64>, _>>()
        })
        .unwrap()
}

fn refused(owner: &RestoreOwner) -> Vec<(i64, String)> {
    owner
        .store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT origin_seq,reason_message FROM replication_pending_refusals \
                 ORDER BY origin_seq",
            )?;
            statement
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .unwrap()
}

fn kept(owner: &RestoreOwner, origin: &str, seq: i64) -> Option<String> {
    owner
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT update_sha256 FROM replication_refused_ydoc_blobs \
                 WHERE origin_id=?1 AND origin_seq=?2",
                params![origin, seq],
                |row| row.get(0),
            )
            .optional()
        })
        .unwrap()
}

fn text(owner: &RestoreOwner) -> String {
    dohc_engine_collab::load_persisted(&owner.store, &key())
        .unwrap()
        .unwrap()
        .doc
        .project(YdocContentKind::Richdoc)
        .unwrap()
        .content
}

fn host_edits<const N: usize>(owner: &RestoreOwner, paragraphs: [&str; N]) -> [Vec<u8>; N] {
    let host = Ydoc::wire();
    host.apply(&owner.checkpoint).unwrap();
    paragraphs.map(|paragraph| host.richdoc_append_paragraph(paragraph))
}

fn queued_for_another_reason(owner: &mut RestoreOwner, update: &ReplicationEnvelope) {
    let lineage = owner.observed.binding.lineage_claim_id.clone();
    let relay_seq = update.relay_seq.unwrap();
    crate::apply_envelope_with(&mut owner.store, update, &NoFaults, |tx, op| {
        crate::ydoc_apply::defer_ydoc_update_in_tx(tx, &key(), op, &lineage, relay_seq, None)
    })
    .unwrap();
    assert_eq!(queued(owner), [update.origin_seq]);
}

fn bind(
    owner: &mut RestoreOwner,
) -> Result<(), dohc_engine_collab::owner_outbox::OwnerOutboxError> {
    let observed = owner.observed.clone();
    let checkpoint = owner.checkpoint.clone();
    owner
        .store
        .write_with(&NoFaults, |tx| {
            dohc_engine_collab::owner_outbox::draft::install_observed_binding_in_tx(
                tx,
                "ws",
                &observed,
                &checkpoint,
            )
        })
        .map(|_| ())
}

fn stop(owner: &mut RestoreOwner) {
    use dohc_engine_collab::owner_outbox::release;
    let binding = owner.observed.binding.clone();
    let cut = owner.observed.accepted_cursor;
    let dohc_engine_storage::TxnOutcome::Committed(stop) = owner
        .store
        .write_with(&NoFaults, |tx| {
            release::request_in_tx(tx, &key(), true, 21)?;
            release::release_in_tx(
                tx,
                &binding,
                Some(cut),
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
    assert_eq!(stop.state, "released", "the Stop releases the binding");
    assert_eq!(
        owner.store.table_row_count("ydoc_owner_bindings").unwrap(),
        0
    );
}

fn drain(owner: &mut RestoreOwner, cache: &mut WriterDocCache) -> crate::YdocDrainResult {
    crate::ydoc_apply::drain_deferred_ydoc_for_key(&mut owner.store, cache, &key(), &NoFaults)
        .unwrap()
}

#[test]
fn a_bound_owner_takes_any_number_of_host_updates_ahead_of_its_feed_as_carried() {
    let mut owner = restore_owner();
    let mut cache = WriterDocCache::new();
    let paragraphs: [String; 65] = std::array::from_fn(|index| format!("edit {index}"));
    let edits = host_edits(&owner, paragraphs.each_ref().map(String::as_str));
    for (seq, edit) in edits.iter().enumerate() {
        let update = host_update(&owner, seq as i64, edit);
        assert_carried(arrive(&mut owner, &mut cache, &update));
    }
    assert!(queued(&owner).is_empty());
    assert!(refused(&owner).is_empty());
    let applied: i64 = owner
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM replication_log WHERE origin_id=?1 \
                 AND apply_disposition='applied'",
                [HOST],
                |row| row.get(0),
            )
        })
        .unwrap();
    assert_eq!(applied, 65);
    for (index, edit) in edits.into_iter().enumerate() {
        apply_test_owner_frame(&mut owner, edit, index as i64 + 1);
    }
    assert!(text(&owner).contains("edit 64"));
}

#[test]
fn an_update_from_another_origin_the_checkpoint_lacks_is_still_refused() {
    let mut owner = restore_owner();
    let mut cache = WriterDocCache::new();
    let [edit] = host_edits(&owner, ["never accepted"]);
    let lineage = owner.observed.binding.lineage_claim_id.clone();
    let update = update_from(&owner, "peer", 0, &edit, &lineage, false);
    assert!(matches!(
        arrive(&mut owner, &mut cache, &update),
        ApplyDisposition::Refused(refusal) if refusal.reason.message() == LIVE_UNADMITTED_UPDATE
    ));
    assert_eq!(kept(&owner, "peer", 0), Some(digest_of(&update)));
    assert!(!text(&owner).contains("never accepted"));
}

#[test]
fn carried_host_updates_survive_stop_and_the_host_settlement_applies() {
    let mut owner = restore_owner();
    let mut cache = WriterDocCache::new();
    let paragraphs = ["first carried", "second carried", "third carried"];
    let edits = host_edits(&owner, paragraphs);
    for (seq, edit) in edits.iter().enumerate() {
        let update = host_update(&owner, seq as i64, edit);
        assert_carried(arrive(&mut owner, &mut cache, &update));
    }
    for (index, edit) in edits.into_iter().enumerate() {
        apply_test_owner_frame(&mut owner, edit, index as i64 + 1);
    }
    stop(&mut owner);
    let released = text(&owner);
    for paragraph in paragraphs {
        assert!(released.contains(paragraph), "{paragraph}");
    }
    hydrate_texts(&mut owner.store, &[&released]);
    let id = format!("moment-ydoc-{}", "d".repeat(64));
    let settlement = ReplicationEnvelope {
        origin_seq: 3,
        relay_seq: Some(103),
        ..restore_settlement(
            HOST,
            &id,
            &owner.initial_text,
            &owner.initial_moment,
            &released,
        )
    };
    assert_eq!(
        apply_moment_envelope(&mut owner.store, &settlement, &NoFaults).unwrap(),
        ApplyOutcome::new(ApplyDisposition::Applied(0))
    );
    assert!(conflict_ids(&owner.store).is_empty());
    assert!(refused(&owner).is_empty());
}

#[test]
fn a_row_an_older_build_marked_held_drains_as_carried_and_the_note_binds() {
    let mut owner = unbound_restore_owner();
    let mut cache = WriterDocCache::new();
    let [edit] = host_edits(&owner, ["marked by an older build"]);
    let update = host_update(&owner, 0, &edit);
    queued_for_another_reason(&mut owner, &update);
    owner
        .store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE ydoc_deferred_updates SET deferred_while_bound=1",
                [],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)
        })
        .unwrap();
    bind(&mut owner).unwrap();
    assert!(drain(&mut owner, &mut cache).refusals.is_empty());
    assert!(queued(&owner).is_empty());
    assert!(refused(&owner).is_empty());
}
