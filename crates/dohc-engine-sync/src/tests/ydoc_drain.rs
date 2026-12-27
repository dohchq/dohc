use super::*;

#[test]
fn leased_ydoc_envelope_acks_and_defers_without_mutating_the_ydoc_log() {
    let (_scratch, _path, mut engine) = open_store();
    // The defer path refuses non-replicated lineages (they can never drain),
    // so the test needs the replicated marker scaffolding first.
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO versioned_workspaces (workspace_id, main_version_id)                  VALUES ('ws','main')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT OR IGNORE INTO file_objects (workspace_id, object_id, created_at_ms)                  VALUES ('ws','object-1',1_400)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("workspace scaffolding");
    let marker_key = dohc_engine_collab::DocKey::new("ws", "main", "object-1").expect("key");
    dohc_engine_collab::ensure_marker(
        &mut engine,
        &marker_key,
        dohc_engine_collab::ContentKind::Plaintext,
        dohc_engine_collab::Regime::Replicated,
        &NoFaults,
        1_500,
    )
    .expect("replicated marker");
    // A missing blob must refuse before any ack — a deferred coordinate is
    // already acknowledged, and a blob that can never load would strand the
    // drain forever while the peer cursor is past the row.
    let missing = plaintext_update(
        "peer",
        0,
        "object-1",
        "notes/live.md",
        "1111111111111111111111111111111111111111111111111111111111111111",
        Some("0000000000000000000000000000000000000000000000000000000000000000"),
    );
    assert!(matches!(
        apply_ydoc_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &missing,
            &NoFaults,
            &AlwaysLive
        ),
        Err(SyncError::BlobInvalid)
    ));
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "peer").expect("ack"),
        -1,
        "an unloadable blob must leave the coordinate unacked"
    );
    let update_bytes = dohc_engine_collab::Ydoc::wire().plaintext_insert(0, "live edit");
    let blob_sha = engine.put_binary_blob(&update_bytes).expect("store blob");
    let op = plaintext_update(
        "peer",
        0,
        "object-1",
        "notes/live.md",
        "1111111111111111111111111111111111111111111111111111111111111111",
        Some(&blob_sha),
    );
    let outcome = apply_replication_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &op,
        &NoFaults,
        &AlwaysLive,
    )
    .expect("live lineage defers");
    assert_eq!(
        outcome,
        ApplyOutcome::new(ApplyDisposition::Applied(RoutedApply::default()))
    );
    let deferred_rows = engine
        .table_row_count("ydoc_deferred_updates")
        .expect("count deferred Y.Doc coordinates");
    assert_eq!(
        deferred_rows, 1,
        "the durable replay marker replaces any routed caller action"
    );
    let update_rows = engine
        .table_row_count("ydoc_updates")
        .expect("count Y.Doc updates");
    assert_eq!(update_rows, 0, "defer must not append remote Y.Doc bytes");
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "peer").expect("ack"),
        0,
        "the poison-pill coordinate is acknowledged"
    );
}

#[test]
fn live_drain_stops_before_a_foreign_lineage_without_replacing_the_session() {
    let (_scratch, _path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .expect("main version");
    seed_text_head(
        &mut engine,
        "object-live-lineage",
        "notes/live-lineage.md",
        "base",
    );
    let key =
        dohc_engine_collab::DocKey::new("ws", "main", "object-live-lineage").expect("doc key");
    let current = dohc_engine_collab::Ydoc::wire();
    current.plaintext_insert(0, "base");
    let current_base = current.encode_full_state();
    let current_claim = dohc_engine_storage::hex_sha256(&current_base);
    assert!(matches!(
        dohc_engine_collab::claim_base_at_relay(
            &mut engine,
            &key,
            dohc_engine_collab::ContentKind::Plaintext,
            &current_base,
            &dohc_engine_collab::BaseRelayCoordinate::new("current", 0, 5)
                .expect("current coordinate"),
            &NoFaults,
            1_100,
        ),
        Ok(TxnOutcome::Committed(
            dohc_engine_collab::ClaimOutcome::Claimed { .. }
        ))
    ));

    let current_delta = current.plaintext_insert(4, " live");
    let current_delta_sha = engine
        .put_binary_blob(&current_delta)
        .expect("same-lineage delta blob");
    let mut same_lineage = plaintext_update(
        "peer",
        0,
        "object-live-lineage",
        "notes/live-lineage.md",
        &current_claim,
        Some(&current_delta_sha),
    );
    same_lineage.relay_seq = Some(10);
    assert!(matches!(
        apply_ydoc_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &same_lineage,
            &NoFaults,
            &AlwaysLive
        ),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(YdocApplyResult { deferred: true, .. }),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));

    let foreign = dohc_engine_collab::Ydoc::wire();
    foreign.plaintext_insert(0, "foreign");
    let foreign_base = foreign.encode_full_state();
    let foreign_claim = engine
        .put_binary_blob(&foreign_base)
        .expect("foreign base blob");
    let mut foreign_lineage = plaintext_update(
        "peer",
        1,
        "object-live-lineage",
        "notes/live-lineage.md",
        &foreign_claim,
        None,
    );
    foreign_lineage.relay_seq = Some(20);
    assert!(matches!(
        apply_ydoc_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &foreign_lineage,
            &NoFaults,
            &AlwaysLive
        ),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(YdocApplyResult { deferred: true, .. }),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));

    let drained = drain_deferred_ydoc_for_live_session(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &key,
        Some(&current_claim),
        &NoFaults,
    )
    .expect("live-session drain");
    assert_eq!(drained.drained, 1, "the current-lineage delta drains");
    assert!(drained.lineage_replacements.is_empty());
    let state: (String, i64, i64, String) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row(
                    "SELECT lineage_claim_id FROM ydoc_docs
                     WHERE workspace_id='ws' AND version_id='main'
                       AND object_id='object-live-lineage'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM ydoc_deferred_updates
                     WHERE workspace_id='ws' AND version_id='main'
                       AND object_id='object-live-lineage'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row("SELECT COUNT(*) FROM ydoc_recovery_decisions", [], |row| {
                    row.get(0)
                })?,
                conn.query_row(
                    "SELECT lineage_claim_id FROM ydoc_deferred_updates
                     WHERE workspace_id='ws' AND version_id='main'
                       AND object_id='object-live-lineage'",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("live drain state");
    assert_eq!(state, (current_claim, 1, 0, foreign_claim));
    let persisted = dohc_engine_collab::load_persisted(&engine, &key)
        .expect("persisted doc")
        .expect("current lineage");
    assert_eq!(
        persisted
            .doc
            .project(dohc_engine_collab::ContentKind::Plaintext)
            .expect("projection")
            .content,
        "base live"
    );
}

fn multipart_update() -> (ScratchDir, EngineStore, ReplicationEnvelope, String) {
    use dohc_engine_storage::{FILE_PART_BYTES, hex_sha256, is_stored_in_parts, put_file_blob};

    let (scratch, _path, mut engine) = open_store();
    engine.enable_large_files(1_000).unwrap();
    seed_replication_version(&mut engine, "main", "main");
    let mut cache = dohc_engine_collab::WriterDocCache::new();
    let doc = dohc_engine_collab::Ydoc::wire();
    let claim = engine.put_binary_blob(&doc.encode_full_state()).unwrap();
    let base = plaintext_update("peer", 0, "note", "note.txt", &claim, None);
    applied(apply_ydoc_envelope(
        &mut engine,
        &mut cache,
        &base,
        &NoFaults,
        &NoLiveLeases,
    ));

    let text = "a".repeat(FILE_PART_BYTES + 1);
    let bytes = doc.plaintext_insert(0, &text);
    let sha = hex_sha256(&bytes);
    engine
        .write_with(&NoFaults, |tx| {
            put_file_blob(tx, &sha, bytes.len() as u64, &mut bytes.as_slice())
        })
        .unwrap();
    assert!(
        engine
            .read_with(|conn| is_stored_in_parts(conn, &sha))
            .unwrap()
    );
    let update = plaintext_update("peer", 1, "note", "note.txt", &claim, Some(&sha));
    (scratch, engine, update, text)
}

#[test]
fn a_multipart_update_projects_the_whole_note() {
    let (_scratch, mut engine, update, text) = multipart_update();
    let mut cache = dohc_engine_collab::WriterDocCache::new();
    applied(apply_ydoc_envelope(
        &mut engine,
        &mut cache,
        &update,
        &NoFaults,
        &NoLiveLeases,
    ));
    assert!(head_text(&engine, "note").as_deref() == Some(text.as_str()));
}

#[test]
fn a_multipart_update_can_be_redelivered_live() {
    let (_scratch, mut engine, update, _) = multipart_update();
    // Journal the coordinate without appending to the document. An append
    // would store the bytes inline before the live redelivery check.
    applied(apply_envelope_with(
        &mut engine,
        &update,
        &NoFaults,
        |_, _| Ok(()),
    ));
    let sha = update.payload["updateBlobSha256"].as_str().unwrap();
    assert!(
        engine
            .read_with(|conn| dohc_engine_storage::is_stored_in_parts(conn, sha))
            .unwrap()
    );
    let mut cache = dohc_engine_collab::WriterDocCache::new();
    assert_eq!(
        apply_ydoc_envelope(&mut engine, &mut cache, &update, &NoFaults, &AlwaysLive).unwrap(),
        ApplyOutcome::new(ApplyDisposition::Skipped)
    );
}

#[test]
fn ydoc_update_before_base_is_parked_then_drained_when_lineage_arrives() {
    let (_scratch, _path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_300, &NoFaults)
        .expect("main version");

    let doc = dohc_engine_collab::Ydoc::wire();
    doc.plaintext_insert(0, "base");
    let base_sha = engine
        .put_binary_blob(&doc.encode_full_state())
        .expect("base blob");
    let update_sha = engine
        .put_binary_blob(&doc.plaintext_insert(0, "before "))
        .expect("dependent update blob");
    let update = plaintext_update(
        "early-update-peer",
        0,
        "object-out-of-order",
        "notes/out-of-order.md",
        &base_sha,
        Some(&update_sha),
    );
    assert_eq!(
        apply_ydoc_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &update,
            &NoFaults,
            &NoLiveLeases
        )
        .expect("early update parks"),
        ApplyOutcome::new(ApplyDisposition::Applied(YdocApplyResult {
            deferred: true,
            reason: Some("ydoc-lineage-absent"),
            conflicts_opened: 0,
            lineage_replacement: None,
            record_facts: Vec::new(),
        }))
    );
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "early-update-peer").expect("update ack"),
        0
    );
    let parked = engine
        .table_row_count("ydoc_deferred_updates")
        .expect("parked row count");
    assert_eq!(parked, 1);

    let base = plaintext_update(
        "late-base-peer",
        0,
        "object-out-of-order",
        "notes/out-of-order.md",
        &base_sha,
        None,
    );
    apply_ydoc_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &base,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("base arrives and drains");
    let parked = engine.table_row_count("ydoc_deferred_updates").unwrap();
    let updates = engine.table_row_count("ydoc_updates").unwrap();
    let head: String = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT b.text FROM snapshots s \
                     JOIN blobs b ON b.sha256=s.blob_sha256 \
                     WHERE s.workspace_id='ws' AND s.version_id='main' \
                       AND s.path='notes/out-of-order.md'",
                [],
                |row| row.get(0),
            )
        })
        .expect("drained lineage");
    assert_eq!(parked, 0, "the base arrival drains the parked coordinate");
    assert_eq!(updates, 1, "the dependent update reaches the lineage");
    assert_eq!(head, "before base");
}

/// A base from elsewhere waits in the queue while this computer still holds
/// a lineage it never published: a local-only cache with no relay claim. The
/// drain keeps that local text as the file and the base's text as the other
/// side of a conflict, starts the winning lineage clean, and counts the base
/// as a change from elsewhere.
///
/// Mutation checks: skip the local-unpublished reset in
/// `claim_relay_base_in_tx` and the local rows and seed witness survive into
/// the winner. Drop the
/// drain's remote-change count and the share roster cannot tell that the
/// document changed. Skip `preserve_base_sides_in_tx` and no conflict opens.
#[test]
fn a_deferred_base_preserves_local_only_rows_in_a_conflict() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_300, &NoFaults)
        .expect("main version");
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO file_objects (workspace_id,object_id,created_at_ms) \
                 VALUES ('ws','object-deferred-promote',1_400)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("file object");
    let key =
        dohc_engine_collab::DocKey::new("ws", "main", "object-deferred-promote").expect("key");
    dohc_engine_collab::ensure_marker(
        &mut engine,
        &key,
        dohc_engine_collab::ContentKind::Plaintext,
        dohc_engine_collab::Regime::Replicated,
        &NoFaults,
        1_450,
    )
    .expect("unclaimed replicated marker");
    let local_update = dohc_engine_collab::Ydoc::wire().plaintext_insert(0, "local-part ");
    dohc_engine_collab::record_local_update(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &key,
        &local_update,
        dohc_engine_collab::LocalAppend::default(),
        &NoFaults,
        1_460,
        |_tx, _outcome, _update_sha| Ok(()),
    )
    .expect("local row");
    // The replacement must clear the seed witness with the rows it described.
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE ydoc_docs SET seed_source_sha256='caffee00' \
                 WHERE workspace_id='ws' AND version_id='main' \
                   AND object_id='object-deferred-promote'",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed source stamp");

    let base_doc = dohc_engine_collab::Ydoc::wire();
    base_doc.plaintext_insert(0, "base-part");
    let base_bytes = base_doc.encode_full_state();
    let base_sha = engine.put_binary_blob(&base_bytes).expect("base blob");
    let payload = json!({
        "versionId": "main",
        "objectId": "object-deferred-promote",
        "path": "notes/deferred-promoted.md",
        "contentKind": "plaintext",
        "updateBlobSha256": base_sha,
        "lineageClaimId": base_sha,
        "isBaseState": true
    });
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO replication_peers (workspace_id,origin_id,acked_seq) VALUES ('ws','deferred-base-peer',0)",
                [],
            ).map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO replication_log \
                 (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported,apply_disposition) \
                 VALUES ('ws','deferred-base-peer',0,'ydoc.update',?1,2_000,1,'applied')",
                [payload.to_string()],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO ydoc_deferred_updates \
                 (workspace_id,version_id,object_id,origin_id,origin_seq,recorded_at_ms,lineage_claim_id,relay_seq) \
                 VALUES ('ws','main','object-deferred-promote','deferred-base-peer',0,2_000,?1,10)",
                [&base_sha],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("deferred base row");

    let (drained, mut cleanup) = crate::ydoc_apply::drain_deferred_ydoc_for_key_holding_cleanup(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &key,
        &NoFaults,
    )
    .expect("drain deferred base");
    assert_eq!((drained.drained, drained.conflicts_opened), (1, 1));
    // As for an interrupted pass, keep the drain report but not the cursor.
    cleanup.report_durably(crate::drain_report::DrainExtras {
        conflicts_opened: drained.conflicts_opened,
        ..Default::default()
    });
    crate::ydoc_apply::complete_deferred_ydoc_drain_cleanup(&mut engine, cleanup, &NoFaults)
        .unwrap();
    assert_eq!(
        engine
            .read_with(|conn| dohc_engine_storage::remote_changes_applied_in(conn, "ws"))
            .expect("read the count"),
        1,
        "the drained base replaces this computer's lineage with one from elsewhere"
    );
    let replacement = drained
        .lineage_replacements
        .first()
        .expect("local-only lineage replacement");
    assert_eq!(replacement.winner_lineage_claim_id, base_sha);
    assert!(replacement.recovered_paths.is_empty());
    let head = head_text(&engine, "object-deferred-promote").expect("local head");
    let (incoming, update_rows, seed_source): (String, i64, Option<String>) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row(
                    "SELECT b.text FROM conflicts c JOIN blobs b ON b.sha256=c.incoming_blob_sha256 \
                     WHERE c.status='open'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM ydoc_updates \
                     WHERE workspace_id='ws' AND version_id='main' \
                       AND object_id='object-deferred-promote'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT seed_source_sha256 FROM ydoc_docs \
                     WHERE workspace_id='ws' AND version_id='main' \
                       AND object_id='object-deferred-promote'",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("deferred replacement state");
    assert_eq!(head, "local-part ");
    assert_eq!(incoming, "base-part");
    assert_eq!(
        update_rows, 0,
        "the local lineage must not remain in the winner"
    );
    assert_eq!(
        seed_source, None,
        "the lineage replacement must clear the seed-source witness"
    );
    let marker = dohc_engine_collab::read_marker(&engine, &key)
        .expect("marker read")
        .expect("marker");
    assert_eq!(
        (marker.lineage_claim_status, marker.lineage_claim_id),
        (
            dohc_engine_collab::LineageClaimStatus::Exact,
            Some(base_sha)
        ),
        "the base from elsewhere wins the lineage"
    );

    // An abandoned pass sees the drain once without any replay, too.
    let first =
        crate::drain_report::claim(&mut engine, "ws", &mut None, &Default::default(), &NoFaults)
            .unwrap();
    assert_eq!(first.extras.conflicts_opened, 1);

    let relay = FakeRelay::default();
    *relay.pull.lock().unwrap() = Some(page(
        vec![envelope("deferred-base-peer", 0, "ydoc.update", payload)],
        10,
        false,
    ));
    let pass = RelaySyncClient::new(relay)
        .pull_chat_workspace(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            &NoFaults,
            &NoLiveLeases,
            2_001,
        )
        .unwrap();
    let SyncPassOutcome::Complete {
        skipped,
        conflicts_opened,
        ..
    } = pass
    else {
        panic!("expected the redelivered base to finish");
    };
    assert_eq!(
        (skipped, conflicts_opened),
        (1, 1),
        "the drain and replay report the same conflict"
    );
}

#[test]
fn drain_reports_discount_only_the_replayed_base_and_keep_trailing_refusals() {
    use crate::drain_report::{DrainExtras, claim, record_in_tx};

    let (_scratch, _path, mut engine) = open_store();
    let base = ("peer".to_owned(), 1);
    let other = ("other".to_owned(), 1);
    let tail = ("peer".to_owned(), 2);
    let refusal = crate::ReplicationRefusal {
        workspace_id: "ws".into(),
        origin_id: tail.0.clone(),
        origin_seq: tail.1,
        op_kind: "ydoc.update".into(),
        reason: crate::RefusalReason::InvalidInput {
            reason: "unavailable".into(),
        },
    };
    engine
        .write_with(&NoFaults, |tx| {
            record_in_tx(
                tx,
                "ws",
                &[base.clone(), other.clone(), tail.clone()],
                &[(base.clone(), 1), (other, 1)].into(),
                &DrainExtras {
                    conflicts_opened: 2,
                    refusals: vec![refusal.clone()],
                    ..Default::default()
                },
            )
        })
        .unwrap();
    let replayed = [(base, 1)].into();
    let mut token = None;
    let report = claim(&mut engine, "ws", &mut token, &replayed, &NoFaults).unwrap();
    assert_eq!(report.extras.conflicts_opened, 1);
    assert_eq!(report.extras.refusals, [refusal]);
    let again = claim(&mut engine, "ws", &mut token, &replayed, &NoFaults).unwrap();
    assert_eq!(again.extras.conflicts_opened, 0);
    assert!(again.extras.refusals.is_empty());
}

/// A base from elsewhere waits in the queue, but another base already holds
/// the lineage at an earlier relay position. The drain removes the row and
/// changes nothing: the winner stays, the file keeps its text, no conflict
/// opens and nothing counts as a change from elsewhere. The device whose
/// base lost opens the conflict, because only it holds its complete side.
///
/// Mutation checks: count a lost claim as a remote change, or treat it as a
/// replacement, and the count or the lineage below changes.
#[test]
fn a_deferred_base_that_lost_the_lineage_changes_nothing() {
    let (_scratch, _path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_300, &NoFaults)
        .expect("main version");
    let base = |text: &str| {
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.plaintext_insert(0, text);
        doc.encode_full_state()
    };
    let payload = |sha: &str| {
        json!({
            "versionId": "main",
            "objectId": "object-lost-base",
            "path": "notes/lost-base.md",
            "contentKind": "plaintext",
            "updateBlobSha256": sha,
            "lineageClaimId": sha,
            "isBaseState": true
        })
    };
    let winner_sha = engine
        .put_binary_blob(&base("winner text"))
        .expect("winner blob");
    apply_ydoc_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &envelope("winner-peer", 0, "ydoc.update", payload(&winner_sha)),
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("the winning base claims the lineage");
    let remote_changes = |engine: &EngineStore| {
        engine
            .read_with(|conn| dohc_engine_storage::remote_changes_applied_in(conn, "ws"))
            .expect("read the count")
    };
    let counted = remote_changes(&engine);

    let loser_sha = engine
        .put_binary_blob(&base("late text"))
        .expect("late blob");
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO replication_log \
                 (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported,apply_disposition) \
                 VALUES ('ws','late-peer',0,'ydoc.update',?1,2_000,1,'applied')",
                [payload(&loser_sha).to_string()],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO ydoc_deferred_updates \
                 (workspace_id,version_id,object_id,origin_id,origin_seq,recorded_at_ms,lineage_claim_id,relay_seq) \
                 VALUES ('ws','main','object-lost-base','late-peer',0,2_000,?1,10)",
                [&loser_sha],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("deferred late base");

    let key = dohc_engine_collab::DocKey::new("ws", "main", "object-lost-base").expect("key");
    let drained = drain_deferred_ydoc_for_key(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &key,
        &NoFaults,
    )
    .expect("drain the late base");
    assert_eq!((drained.drained, drained.conflicts_opened), (1, 0));
    assert!(drained.lineage_replacements.is_empty());
    assert!(drained.refusals.is_empty());
    assert_eq!(
        remote_changes(&engine),
        counted,
        "a base that lost installs nothing from elsewhere"
    );
    let marker = dohc_engine_collab::read_marker(&engine, &key)
        .expect("marker read")
        .expect("marker");
    assert_eq!(marker.lineage_claim_id, Some(winner_sha));
    let head = head_text(&engine, "object-lost-base").expect("winner head");
    let conflicts = engine.table_row_count("conflicts").unwrap();
    let parked = engine.table_row_count("ydoc_deferred_updates").unwrap();
    assert_eq!((head.as_str(), conflicts, parked), ("winner text", 0, 0));
}
