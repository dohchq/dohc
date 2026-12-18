use super::*;

#[test]
fn cloned_engines_capture_distinct_moments_and_converge_after_origin_recovery() {
    let (source_scratch, source_path, mut source) = open_store();
    seed_identity(&mut source);
    VersionedTextStore::new(&mut source)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .expect("main version");
    let capture = |engine: &mut EngineStore, text: &str, now_ms: i64| {
        let result = VersionedTextStore::new(engine)
            .capture_ingest(
                &dohc_engine_domain::CaptureIngest {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    path: "notes/cloned.md".to_owned(),
                    text: text.to_owned(),
                    metadata_origin: "capture".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms,
                    request_id: None,
                    claim_foreign_head: true,
                },
                &NoFaults,
            )
            .expect("capture cloned path");
        let journaled = engine
            .write_with(&NoFaults, |tx| {
                journal_moment_append_in_tx(tx, "ws", &result.moment.moment_id)
            })
            .expect("journal captured moment");
        assert_eq!(journaled, TxnOutcome::Committed(()));
        result
    };
    capture(&mut source, "shared base", 1_100);
    drop(source);

    let clone_scratch = ScratchDir::new().expect("clone scratch");
    let clone_path = engine_db_path(&clone_scratch).expect("clone db path");
    std::fs::copy(&source_path, &clone_path).expect("clone engine database");
    let mut left = EngineStore::open(&source_path, 1_200).expect("open original engine");
    let mut right = EngineStore::open(&clone_path, 1_200).expect("open cloned engine");

    let left_capture = capture(&mut left, "edit from original", 1_200);
    let right_capture = capture(&mut right, "edit from clone", 1_200);
    assert_eq!(
        left_capture.moment.moment_order,
        right_capture.moment.moment_order
    );
    assert_ne!(
        left_capture.moment.moment_id, right_capture.moment.moment_id,
        "the content-bound capture id must separate divergent cloned writes before recovery"
    );

    let original_stream =
        list_replication_ops(&left, "ws", "local", -1, 10).expect("original stream");
    let recovery = RelaySyncClient::new(PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            next_cursor: i64::try_from(original_stream.len()).expect("stream cursor"),
            has_more: false,
            ops: original_stream.clone(),
        },
    )]));
    let recovered = recovery
        .recover_origin(&mut right, "ws", "recovered-clone", &NoFaults)
        .expect("recover cloned origin");
    assert_eq!(recovered.shared_prefix_length, 2);
    assert_eq!(recovered.preserved_ops, 1);

    let recovered_op = list_replication_ops(&right, "ws", "recovered-clone", -1, 10)
        .expect("recovered clone stream")
        .into_iter()
        .next()
        .expect("recovered clone moment");
    let shared_probe = original_stream[0].clone();
    let shared_base = original_stream[1].clone();
    let original_op = original_stream
        .iter()
        .find(|operation| operation.origin_seq == 2)
        .cloned()
        .expect("original divergent moment");
    assert_ne!(
        recovered_op.payload["momentId"],
        original_op.payload["momentId"]
    );

    let (_peer_a_scratch, _peer_a_path, mut peer_a) = open_store();
    let (_peer_b_scratch, _peer_b_path, mut peer_b) = open_store();
    for engine in [&mut peer_a, &mut peer_b] {
        seed_replication_version(engine, "main", "main");
        engine
            .read_with(|conn| {
                for text in ["shared base", "edit from clone", "edit from original"] {
                    let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
                    conn.execute(
                        "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                        params![sha, text.len() as i64, text],
                    )?;
                }
                Ok::<_, rusqlite::Error>(())
            })
            .expect("hydrate peer text");
        assert!(matches!(
            apply_envelope_with(engine, &shared_probe, &NoFaults, insert_probe),
            Ok(ApplyOutcome {
                primary: ApplyDisposition::Applied(()),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
        assert!(matches!(
            apply_moment_envelope(engine, &shared_base, &NoFaults, &NoLiveLeases, &dohc_engine_collab::live_update_application::ReleasedTails::default()),
            Ok(ApplyOutcome {
                primary: ApplyDisposition::Applied(_),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
    }
    assert!(matches!(
        apply_moment_envelope(&mut peer_a, &original_op, &NoFaults, &NoLiveLeases, &dohc_engine_collab::live_update_application::ReleasedTails::default()),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    assert!(matches!(
        apply_moment_envelope(&mut peer_a, &recovered_op, &NoFaults, &NoLiveLeases, &dohc_engine_collab::live_update_application::ReleasedTails::default()),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    assert!(matches!(
        apply_moment_envelope(&mut peer_b, &recovered_op, &NoFaults, &NoLiveLeases, &dohc_engine_collab::live_update_application::ReleasedTails::default()),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    assert!(matches!(
        apply_moment_envelope(&mut peer_b, &original_op, &NoFaults, &NoLiveLeases, &dohc_engine_collab::live_update_application::ReleasedTails::default()),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    let conflict_ids = |engine: &EngineStore| {
        engine
            .read_with(|conn| {
                let mut statement = conn.prepare(
                    "SELECT conflict_id FROM conflicts WHERE workspace_id='ws' ORDER BY conflict_id",
                )?;
                statement
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()
            })
            .expect("conflict ids")
    };
    assert_eq!(conflict_ids(&peer_a), conflict_ids(&peer_b));
    assert_eq!(conflict_ids(&peer_a).len(), 1);

    drop((left, right));
    drop((source_scratch, clone_scratch));
}

#[test]
fn recover_origin_rebases_ydoc_suffix_coordinates_before_repair_and_arbitration() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    seed_replication_version(&mut engine, "main", "main");
    seed_text_head(
        &mut engine,
        "object-recovered-base",
        "notes/recovered-base.md",
        "restored draft",
    );
    assert!(matches!(
        journal_local_replication_op(
            &mut engine,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            "probe.shared",
            &json!({}),
            1_001,
            &NoFaults,
        ),
        Ok(TxnOutcome::Committed(1))
    ));

    let key =
        dohc_engine_collab::DocKey::new("ws", "main", "object-recovered-base").expect("doc key");
    let restored = dohc_engine_collab::Ydoc::wire();
    restored.plaintext_insert(0, "restored draft");
    let restored_base = restored.encode_full_state();
    let restored_claim = match dohc_engine_collab::claim_base(
        &mut engine,
        &key,
        dohc_engine_collab::ContentKind::Plaintext,
        &restored_base,
        &NoFaults,
        1_100,
    )
    .expect("claim restored base")
    {
        TxnOutcome::Committed(dohc_engine_collab::ClaimOutcome::Claimed { base_snapshot_sha }) => {
            base_snapshot_sha
        }
        other => panic!("unexpected base claim: {other:?}"),
    };
    let base_payload = crate::ydoc_update_payload(
        &key,
        "notes/recovered-base.md",
        dohc_engine_collab::ContentKind::Plaintext,
        &restored_claim,
        &restored_claim,
        None,
        None,
        true,
    );
    let base_seq = journal_local_replication_op(
        &mut engine,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "ydoc.update",
        &base_payload,
        1_100,
        &NoFaults,
    )
    .expect("journal restored base");
    assert_eq!(base_seq, TxnOutcome::Committed(2));
    let delta_bytes = restored.plaintext_insert(14, " plus local delta");
    let delta_sha = engine
        .put_binary_blob(&delta_bytes)
        .expect("store local delta");
    let delta_payload = crate::ydoc_update_payload(
        &key,
        "notes/recovered-base.md",
        dohc_engine_collab::ContentKind::Plaintext,
        &delta_sha,
        &restored_claim,
        None,
        None,
        false,
    );
    let delta_seq = journal_local_replication_op(
        &mut engine,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "ydoc.update",
        &delta_payload,
        1_101,
        &NoFaults,
    )
    .expect("journal local delta");
    assert_eq!(delta_seq, TxnOutcome::Committed(3));
    engine
        .write_with(&NoFaults, |tx| {
            dohc_engine_collab::record_base_coordinate_in_tx(
                tx,
                dohc_engine_collab::BaseCoordinateRecord {
                    key: &key,
                    lineage_claim_id: &restored_claim,
                    origin_id: "local",
                    origin_seq: 2,
                    relay_seq: Some(99),
                    now_ms: 1_100,
                },
            )
            .map_err(SyncError::corrupt)?;
            tx.execute(
                "INSERT INTO ydoc_base_relay_candidates (
                     workspace_id,version_id,object_id,lineage_claim_id,origin_id,origin_seq
                 ) VALUES ('ws','main','object-recovered-base',?1,'local',2)",
                [&restored_claim],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO ydoc_deferred_updates (
                     workspace_id,version_id,object_id,origin_id,origin_seq,
                     recorded_at_ms,lineage_claim_id,relay_seq
                 ) VALUES ('ws','main','object-recovered-base','local',3,1101,?1,101)",
                [&restored_claim],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("seed suffix coordinate sidecars");

    let shared_prefix = vec![
        ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "ws".to_owned(),
            origin_id: "local".to_owned(),
            origin_seq: 0,
            relay_seq: Some(0),
            op_kind: "probe.local".to_owned(),
            payload: json!({}),
            recorded_at_ms: 1_000,
        },
        ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "ws".to_owned(),
            origin_id: "local".to_owned(),
            origin_seq: 1,
            relay_seq: Some(1),
            op_kind: "probe.shared".to_owned(),
            payload: json!({}),
            recorded_at_ms: 1_001,
        },
    ];
    let relay = PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: shared_prefix,
            next_cursor: 2,
            has_more: false,
        },
    )]);
    let client = RelaySyncClient::new(relay);
    let recovered = client
        .recover_origin(&mut engine, "ws", "recovered-ydoc", &NoFaults)
        .expect("recover Y.Doc suffix");
    assert_eq!(
        (recovered.shared_prefix_length, recovered.preserved_ops),
        (2, 2)
    );

    let rebased = engine
        .read_with(|conn| {
            let marker = conn.query_row(
                "SELECT base_origin_id,base_origin_seq,base_relay_seq,
                        base_relay_confirmed_absent
                   FROM ydoc_docs
                  WHERE workspace_id='ws' AND version_id='main'
                    AND object_id='object-recovered-base'",
                [],
                |row| {
                    Ok((
                        row.get::<_, Option<String>>(0)?,
                        row.get::<_, Option<i64>>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                        row.get::<_, i64>(3)?,
                    ))
                },
            )?;
            let candidate = conn.query_row(
                "SELECT origin_id,origin_seq FROM ydoc_base_relay_candidates
                  WHERE workspace_id='ws' AND version_id='main'
                    AND object_id='object-recovered-base'",
                [],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
            )?;
            let deferred = conn.query_row(
                "SELECT origin_id,origin_seq,relay_seq FROM ydoc_deferred_updates
                  WHERE workspace_id='ws' AND version_id='main'
                    AND object_id='object-recovered-base'",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, Option<i64>>(2)?,
                    ))
                },
            )?;
            Ok::<_, rusqlite::Error>((marker, candidate, deferred))
        })
        .expect("rebased Y.Doc coordinates");
    assert_eq!(
        rebased,
        (
            (Some("recovered-ydoc".to_owned()), Some(0), None, 0),
            ("recovered-ydoc".to_owned(), 0),
            ("recovered-ydoc".to_owned(), 1, None),
        ),
        "every local suffix coordinate must move with the replication log and lose stale relay metadata"
    );

    client
        .push_workspace(&mut engine, "ws", &NoFaults, &crate::NoLiveLeases, 1_200, 0)
        .expect("push recovered suffix");
    client
        .pull_chat_workspace(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            &NoFaults,
            &NoLiveLeases,
            1_300,
        )
        .expect("stamp recovered base relay position");
    let winner = dohc_engine_collab::Ydoc::wire();
    winner.plaintext_insert(0, "relay winner");
    let winner_bytes = winner.encode_full_state();
    let winner_claim = engine
        .put_binary_blob(&winner_bytes)
        .expect("store competing base");
    let mut competing = envelope(
        "winning-peer",
        0,
        "ydoc.update",
        crate::ydoc_update_payload(
            &key,
            "notes/recovered-base.md",
            dohc_engine_collab::ContentKind::Plaintext,
            &winner_claim,
            &winner_claim,
            None,
            None,
            true,
        ),
    );
    competing.relay_seq = Some(50);
    let applied = apply_ydoc_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &competing,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("apply lower relay base");
    assert!(matches!(
        applied,
        ApplyOutcome { primary: ApplyDisposition::Applied(YdocApplyResult {
            lineage_replacement: Some(YdocLineageReplacement {
                winner_lineage_claim_id,
                ..
            }),
            ..
        }), refusals: ref outcome_refusals, sharing_declined: ref outcome_sharing_declined, } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty() && (winner_lineage_claim_id == winner_claim)
    ));
}
