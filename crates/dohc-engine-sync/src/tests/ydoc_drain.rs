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

fn queued_title_change(
    record_id: &str,
    object_id: &str,
    path: &str,
    origin: &str,
) -> (
    ScratchDir,
    std::path::PathBuf,
    EngineStore,
    dohc_engine_collab::DocKey,
    String,
) {
    let (scratch, store_path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_300, &NoFaults)
        .expect("main version");
    seed_text_head(
        &mut engine,
        &format!("{object_id}-schema"),
        "tasks/collection.yaml",
        "fields:\n  title:\n    type: text\n",
    );
    let markdown = format!("---\nid: {record_id}\ntitle: Original\n---\n\nBody\n");
    seed_text_head(&mut engine, object_id, path, &markdown);
    engine
        .write_with(&NoFaults, |tx| {
            dohc_engine_domain::reconcile_collections_in_tx(tx, "ws", "main")?;
            dohc_engine_domain::set_collection_adoption_state_in_tx(
                tx, "ws", "main", path, record_id, "adopted",
            )
        })
        .expect("bind adopted collection record");
    let key = dohc_engine_collab::DocKey::new("ws", "main", object_id).expect("key");
    let local = dohc_engine_collab::Ydoc::wire();
    local
        .rewrite_content_to_markdown(dohc_engine_collab::ContentKind::Richdoc, &markdown)
        .expect("seed rich document");
    let base = local.encode_full_state();
    let TxnOutcome::Committed(dohc_engine_collab::ClaimOutcome::Claimed {
        base_snapshot_sha: claim_id,
    }) = dohc_engine_collab::claim_base(
        &mut engine,
        &key,
        dohc_engine_collab::ContentKind::Richdoc,
        &base,
        &NoFaults,
        1_500,
    )
    .expect("claim replicated base")
    else {
        panic!("the base is claimed");
    };
    let remote = dohc_engine_collab::Ydoc::wire();
    remote.apply(&base).expect("remote sees base");
    let update_sha = engine
        .put_binary_blob(&remote.frontmatter_set("title", "Remote").unwrap())
        .expect("store remote update");
    let operation = envelope(
        origin,
        0,
        "ydoc.update",
        json!({
            "versionId": "main", "objectId": object_id, "path": path,
            "contentKind": "richdoc", "updateBlobSha256": update_sha,
            "lineageClaimId": claim_id, "isBaseState": false,
            "actorOriginId": "remote-author"
        }),
    );
    assert!(matches!(
        apply_ydoc_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &operation,
            &NoFaults,
            &AlwaysLive
        ),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(YdocApplyResult { deferred: true, .. }),
            ..
        })
    ));
    (scratch, store_path, engine, key, claim_id)
}

/// What the end-of-pass drain removes stays owed to its pass when a later
/// step, the settlement drain, waits and the request never resumes. The
/// transaction that removes the row writes its drain report, so an abandoned
/// request, or a restart, leaves it for the next request to claim, with its
/// file change. A request reports it until a cursor commit acknowledges it
/// under the token it was claimed with; a commit under an abandoned
/// request's token acknowledges nothing.
#[test]
fn a_released_drains_report_outlives_its_request_until_a_commit_acknowledges_it() {
    const RECORD_ID: &str = "rec_jjjjjjjjjjjjjjjjjjjjjjjjjj";
    const OBJECT_ID: &str = "reported-record-object";
    const PATH: &str = "tasks/reported.md";

    fn commit(engine: &mut EngineStore, token: &str) {
        engine
            .write_with(&NoFaults, |tx| {
                crate::cursor::release_settlement_report_in_tx(tx, "ws", token)
            })
            .expect("commit the cursor");
    }

    for restart in [false, true] {
        let (_scratch, store_path, mut engine, _key, _) =
            queued_title_change(RECORD_ID, OBJECT_ID, PATH, "reported-peer");
        engine
            .write_with(&NoFaults, |tx| {
                tx.execute_batch(&format!(
                    "INSERT OR IGNORE INTO sync_identity(workspace_id,origin_id,replication_epoch, \
                       stream_identity,created_at_ms) VALUES ('ws','service-host:ws','epoch','stream',0); \
                     INSERT INTO hosted_replicas(workspace_id,scope_generation,created_at_ms, \
                       main_cursor,last_outbound_seq) VALUES ('ws',1,0,1,-1); \
                     INSERT INTO hosted_documents(workspace_id,object_id,path,state, \
                       held_reason,scope_generation) VALUES ('ws','{OBJECT_ID}','{PATH}', \
                       'held','hosted-backfill-work-waiting',1);"
                ))
                .map_err(SyncError::persist)
            })
            .expect("hold the document for its queued work");
        let state = |engine: &EngineStore| -> (i64, i64, i64) {
            engine
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT (SELECT COUNT(*) FROM collection_field_history WHERE record_id=?1), \
                           (SELECT COUNT(*) FROM ydoc_deferred_updates), \
                           (SELECT COUNT(*) FROM ydoc_drain_reports)",
                        [RECORD_ID],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                })
                .expect("state")
        };

        let released = crate::ydoc_apply::drain_released_holds(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            &BTreeMap::new(),
            &NoFaults,
            &NoLiveLeases,
        )
        .expect("drain the held document");
        assert!(released.waiting.is_none() && released.refusals.is_empty());
        assert!(released.changes.is_empty(), "its change is in the report");
        assert_eq!(
            state(&engine),
            (1, 0, 1),
            "restart={restart}: the row went, its report stays"
        );

        if restart {
            drop(engine);
            engine = EngineStore::open(&store_path, 3_000).expect("reopen");
        }
        let mut first = None;
        let claimed = crate::drain_report::claim(&mut engine, "ws", &mut first, &NoFaults)
            .expect("claim the drain reports");
        assert_eq!(claimed.record_facts.len(), 1, "{claimed:?}");
        assert_eq!(
            claimed
                .extras
                .changes
                .iter()
                .map(|change| (change.path.as_str(), change.operation))
                .collect::<Vec<_>>(),
            [(PATH, "write")],
            "{claimed:?}"
        );
        let first = first.expect("a report token");

        let mut second = None;
        let again = crate::drain_report::claim(&mut engine, "ws", &mut second, &NoFaults)
            .expect("claim again");
        assert_eq!(again.record_facts, claimed.record_facts);
        let second = second.expect("a report token");
        assert_ne!(first, second);
        let mut owned = Some(second.clone());
        assert!(
            crate::drain_report::claim(&mut engine, "ws", &mut owned, &NoFaults)
                .expect("claim what it owns")
                .record_facts
                .is_empty()
        );

        commit(&mut engine, &first);
        assert_eq!(
            state(&engine),
            (1, 0, 1),
            "restart={restart}: an abandoned token acknowledges nothing"
        );
        commit(&mut engine, &second);
        assert_eq!(state(&engine), (1, 0, 0), "restart={restart}: acknowledged");
        assert!(
            crate::drain_report::claim(&mut engine, "ws", &mut None, &NoFaults)
                .expect("claim nothing")
                .record_facts
                .is_empty()
        );
    }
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

#[test]
fn ydoc_prebase_drain_refuses_invalid_update_and_continues_in_order() {
    let (_scratch, _path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_300, &NoFaults)
        .expect("main version");

    // Both updates are individually valid, but they redefine client 12 clock
    // 0 with different content. The second must become a terminal refusal only
    // after the first arrives as the base.
    let (base_bytes, invalid_bytes) = clock_collision_pair();
    let valid_before = dohc_engine_collab::Ydoc::wire().plaintext_insert(0, "valid-before ");
    let valid_after = dohc_engine_collab::Ydoc::wire().plaintext_insert(0, " valid-after");
    let base_sha = engine.put_binary_blob(&base_bytes).expect("base blob");
    let updates = [
        (
            "a-valid-before",
            engine
                .put_binary_blob(&valid_before)
                .expect("first valid blob"),
        ),
        (
            "b-invalid-collision",
            engine
                .put_binary_blob(&invalid_bytes)
                .expect("invalid-against-base blob"),
        ),
        (
            "c-valid-after",
            engine
                .put_binary_blob(&valid_after)
                .expect("second valid blob"),
        ),
    ];
    for (origin, sha) in updates {
        let update = envelope(
            origin,
            0,
            "ydoc.update",
            json!({
                "versionId": "main",
                "objectId": "object-drain-refusal",
                "path": "notes/drain-refusal.md",
                "contentKind": "plaintext",
                "updateBlobSha256": sha,
                "lineageClaimId": base_sha.clone(),
                "isBaseState": false
            }),
        );
        assert!(matches!(
            apply_ydoc_envelope(
                &mut engine,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &update,
                &NoFaults,
                &NoLiveLeases
            ),
            Ok(ApplyOutcome {
                primary: ApplyDisposition::Applied(YdocApplyResult {
                    deferred: true,
                    reason: Some("ydoc-lineage-absent"),
                    conflicts_opened: 0,
                    lineage_replacement: None,
                    record_facts: _,
                }),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
    }

    let base = envelope(
        "base-after-three",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-drain-refusal",
            "path": "notes/drain-refusal.md",
            "contentKind": "plaintext",
            "updateBlobSha256": base_sha.clone(),
            "lineageClaimId": base_sha,
            "isBaseState": true
        }),
    );
    let base_outcome = apply_ydoc_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &base,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("base applies and drains");
    let ApplyOutcome {
        primary: base_primary,
        refusals: drain_refusals,
        sharing_declined,
    } = base_outcome;
    assert!(sharing_declined.is_empty());
    assert!(matches!(base_primary, ApplyDisposition::Applied(_)));
    assert_eq!(
        drain_refusals,
        vec![ReplicationRefusal {
            workspace_id: "ws".to_owned(),
            origin_id: "b-invalid-collision".to_owned(),
            origin_seq: 0,
            op_kind: "ydoc.update".to_owned(),
            reason: RefusalReason::InvalidInput {
                reason: "parked ydoc.update could not be applied".to_owned(),
            },
        }],
        "persisting without returning the drain refusal hides it from the base caller"
    );

    let key =
        dohc_engine_collab::DocKey::new("ws", "main", "object-drain-refusal").expect("doc key");
    let persisted = dohc_engine_collab::load_persisted(&engine, &key)
        .expect("load lineage")
        .expect("persisted lineage");
    let text = persisted.doc.plaintext_string();
    assert!(
        text.contains("valid-before "),
        "the valid update before the refusal must apply: {text:?}"
    );
    assert!(
        text.contains(" valid-after"),
        "the valid update after the refusal must still apply: {text:?}"
    );
    let (queued, applied_updates, refusal_rows): (i64, i64, i64) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row("SELECT COUNT(*) FROM ydoc_deferred_updates", [], |row| {
                    row.get(0)
                })?,
                conn.query_row("SELECT COUNT(*) FROM ydoc_updates", [], |row| row.get(0))?,
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_pending_refusals \
                     WHERE workspace_id='ws' AND origin_id='b-invalid-collision' AND origin_seq=0 \
                       AND reason_message='parked ydoc.update could not be applied'",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("drain disposition");
    assert_eq!(queued, 0, "all three deferred markers must be consumed");
    assert_eq!(
        applied_updates, 2,
        "only the two valid parked updates may enter the lineage"
    );
    assert_eq!(
        refusal_rows, 1,
        "the rejected update never entered the lineage, so its refusal must survive"
    );
    assert_eq!(
        drain_deferred_ydoc_for_key(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &key,
            &NoFaults
        )
        .expect("redrain")
        .drained,
        0,
        "retaining the invalid marker wedges every later drain"
    );
    assert_durable_update_refusals_after_dismissal(&mut engine);
}

fn assert_durable_update_refusals_after_dismissal(engine: &mut EngineStore) {
    let notices = crate::list_refusal_notices(engine, "ws").unwrap();
    assert!(!notices.is_empty());
    for notice in notices {
        crate::dismiss_refusal_notice(
            engine,
            "ws",
            &notice.notice_id,
            &notice.refusal_coordinates,
            &NoFaults,
        )
        .unwrap();
        for coordinate in notice.refusal_coordinates {
            let crate::RefusalCoordinate::Replication {
                origin_id,
                origin_seq,
                ..
            } = coordinate
            else {
                panic!("expected a replication refusal coordinate");
            };
            let disposition: String = engine.read_with(|conn| conn.query_row(
                "SELECT apply_disposition FROM replication_log WHERE workspace_id='ws' AND origin_id=?1 AND origin_seq=?2",
                rusqlite::params![origin_id, origin_seq], |row| row.get(0))).unwrap();
            assert_eq!(
                disposition, "refused",
                "refusal must survive notice dismissal"
            );
        }
    }
}
