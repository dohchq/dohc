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
    let missing = envelope(
        "peer",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-1",
            "path": "notes/live.md",
            "contentKind": "plaintext",
            "updateBlobSha256": "0000000000000000000000000000000000000000000000000000000000000000",
            "lineageClaimId": "1111111111111111111111111111111111111111111111111111111111111111",
            "isBaseState": false
        }),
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
    let op = envelope(
        "peer",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-1",
            "path": "notes/live.md",
            "contentKind": "plaintext",
            "updateBlobSha256": blob_sha,
            "lineageClaimId": "1111111111111111111111111111111111111111111111111111111111111111",
            "isBaseState": false
        }),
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
    let deferred_rows: i64 = engine
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM ydoc_deferred_updates", [], |row| {
                row.get(0)
            })
            .map_err(SyncError::corrupt)
        })
        .expect("count deferred Y.Doc coordinates");
    assert_eq!(
        deferred_rows, 1,
        "the durable replay marker replaces any routed caller action"
    );
    let update_rows: i64 = engine
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM ydoc_updates", [], |row| row.get(0))
                .map_err(SyncError::corrupt)
        })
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
    let mut same_lineage = envelope(
        "peer",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-live-lineage",
            "path": "notes/live-lineage.md",
            "contentKind": "plaintext",
            "updateBlobSha256": current_delta_sha,
            "lineageClaimId": current_claim,
            "isBaseState": false
        }),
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
    let mut foreign_lineage = envelope(
        "peer",
        1,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-live-lineage",
            "path": "notes/live-lineage.md",
            "contentKind": "plaintext",
            "updateBlobSha256": foreign_claim,
            "lineageClaimId": foreign_claim,
            "isBaseState": true
        }),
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
    let update = envelope(
        "early-update-peer",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-out-of-order",
            "path": "notes/out-of-order.md",
            "contentKind": "plaintext",
            "updateBlobSha256": update_sha,
            "lineageClaimId": base_sha.clone(),
            "isBaseState": false
        }),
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
    let parked: i64 = engine
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM ydoc_deferred_updates", [], |row| {
                row.get(0)
            })
            .map_err(SyncError::corrupt)
        })
        .expect("parked row count");
    assert_eq!(parked, 1);

    let base = envelope(
        "late-base-peer",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-out-of-order",
            "path": "notes/out-of-order.md",
            "contentKind": "plaintext",
            "updateBlobSha256": base_sha.clone(),
            "lineageClaimId": base_sha,
            "isBaseState": true
        }),
    );
    apply_ydoc_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &base,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("base arrives and drains");
    let (parked, updates, head): (i64, i64, String) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row("SELECT COUNT(*) FROM ydoc_deferred_updates", [], |row| {
                    row.get(0)
                })?,
                conn.query_row("SELECT COUNT(*) FROM ydoc_updates", [], |row| row.get(0))?,
                conn.query_row(
                    "SELECT b.text FROM snapshots s \
                     JOIN blobs b ON b.sha256=s.blob_sha256 \
                     WHERE s.workspace_id='ws' AND s.version_id='main' \
                       AND s.path='notes/out-of-order.md'",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("drained lineage");
    assert_eq!(parked, 0, "the base arrival drains the parked coordinate");
    assert_eq!(updates, 1, "the dependent update reaches the lineage");
    assert_eq!(head, "before base");
}
