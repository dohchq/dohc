use super::*;

#[test]
fn captured_disk_occupant_relocates_the_recovery_exactly_once() {
    capture_over_recovery(false);
}

#[test]
fn a_renamed_recovery_is_not_recreated_when_its_old_path_is_captured() {
    capture_over_recovery(true);
}

fn capture_over_recovery(rename: bool) {
    let (_scratch, _path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .expect("main version");
    seed_identity(&mut engine);
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO sync_relay_cursors
                 (workspace_id,cursor,replication_epoch,stream_identity)
                 VALUES ('ws','0','epoch-1','stream-1')",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("relay contact");
    seed_text_head(
        &mut engine,
        "object-disk-occupant-recovery",
        "notes/disk-occupant.md",
        "external editor draft",
    );
    let key = dohc_engine_collab::DocKey::new("ws", "main", "object-disk-occupant-recovery")
        .expect("doc key");
    let loser = dohc_engine_collab::Ydoc::wire();
    loser.plaintext_insert(0, "losing local draft");
    let loser_bytes = loser.encode_full_state();
    let loser_claim = dohc_engine_storage::hex_sha256(&loser_bytes);
    assert!(matches!(
        dohc_engine_collab::claim_base_at_relay(
            &mut engine,
            &key,
            dohc_engine_collab::ContentKind::Plaintext,
            &loser_bytes,
            &dohc_engine_collab::BaseRelayCoordinate::new("loser", 0, 20)
                .expect("loser coordinate"),
            &NoFaults,
            1_100,
        ),
        Ok(TxnOutcome::Committed(
            dohc_engine_collab::ClaimOutcome::Claimed { .. }
        ))
    ));
    let winner = dohc_engine_collab::Ydoc::wire();
    winner.plaintext_insert(0, "winning remote lineage");
    let winner_bytes = winner.encode_full_state();
    let winner_claim = engine.put_binary_blob(&winner_bytes).expect("winner blob");
    let mut winner_base = envelope(
        "disk-occupant-winner",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-disk-occupant-recovery",
            "path": "notes/disk-occupant.md",
            "contentKind": "plaintext",
            "updateBlobSha256": winner_claim,
            "lineageClaimId": winner_claim,
            "isBaseState": true
        }),
    );
    winner_base.relay_seq = Some(10);
    let applied = apply_ydoc_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &winner_base,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("winning base");
    assert!(matches!(
        applied,
        ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    let first_recovery_path =
        recovery_names::short_name("notes/disk-occupant.md", &loser_claim, "losing local draft");
    let (first_recovery_object, first_recovery_moment): (String, String) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT recovery_object_id,recovery_moment_id
                   FROM ydoc_recovery_decisions
                  WHERE workspace_id='ws' AND origin_id='disk-occupant-winner'
                    AND origin_seq=0",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .expect("first recovery decision");

    // Model the serialized disk boundary: the absent-preimage write found an
    // unexpected file and capture then made those disk bytes authoritative.
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE materialization_jobs SET status='conflict'
                  WHERE job_id='sync-mat_' || ?1",
                [&first_recovery_moment],
            )
            .map_err(SyncError::persist)?;
            if rename {
                let input = dohc_engine_domain::RenameTextFile {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    from_path: first_recovery_path.clone(),
                    to_path: "notes/kept.md".into(),
                    moment_id: "rename-recovery".into(),
                    request_id: None,
                    metadata_origin: "local-file".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2_000,
                };
                dohc_engine_domain::rename_text_in_tx(tx, &input, |_, _| Ok(()))
                    .map_err(SyncError::corrupt)?;
            }
            dohc_engine_domain::capture_ingest_in_tx(
                tx,
                &dohc_engine_domain::CaptureIngest {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    path: first_recovery_path.clone(),
                    text: "unexpected disk occupant".to_owned(),
                    metadata_origin: dohc_engine_domain::store::CAPTURE_ORIGIN.to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2_100,
                    request_id: None,
                    claim_foreign_head: true,
                },
            )
            .map_err(|error| SyncError::corrupt(std::io::Error::other(error.to_string())))?;
            Ok::<_, SyncError>(())
        })
        .expect("capture unexpected disk occupant");

    if rename {
        let repaired = repair_conflicted_ydoc_recoveries(&mut engine, "ws", &NoFaults).unwrap();
        assert!(
            repaired.is_empty(),
            "the recovered copy was already renamed: {repaired:?}"
        );
        let path: String = engine
            .read_with(|conn| {
                conn.query_row(
                    "SELECT path FROM snapshots WHERE workspace_id='ws' AND object_id=?1",
                    [&first_recovery_object],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert_eq!(path, "notes/kept.md");
        return;
    }

    let after_commit = ScriptedFaults::crash_at(FaultPoint::StorageAfterCommitBeforeAck);
    assert!(matches!(
        repair_conflicted_ydoc_recoveries(&mut engine, "ws", after_commit.as_ref()),
        Err(SyncError::FaultCrash)
    ));
    let repaired = repair_conflicted_ydoc_recoveries(&mut engine, "ws", &NoFaults)
        .expect("resume the committed relocation");
    let second_recovery_path = recovery_names::numbered(&first_recovery_path, 2);
    assert_eq!(repaired.len(), 1);
    assert_eq!(repaired[0].path, second_recovery_path);
    let current_recovery_moment: String = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT recovery_moment_id FROM ydoc_recovery_decisions
                  WHERE workspace_id='ws' AND origin_id='disk-occupant-winner'
                    AND origin_seq=0",
                [],
                |row| row.get(0),
            )
        })
        .expect("current recovery moment");
    assert_eq!(
        repaired[0].materialization_job_id,
        format!("sync-mat_{current_recovery_moment}")
    );
    let state: (String, String, String, String, i64) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row(
                    "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256
                      WHERE s.workspace_id='ws' AND s.version_id='main' AND s.path=?1",
                    [&first_recovery_path],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256
                      WHERE s.workspace_id='ws' AND s.version_id='main' AND s.path=?1",
                    [&second_recovery_path],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT recovered_path FROM ydoc_recovery_decisions
                      WHERE workspace_id='ws' AND origin_id='disk-occupant-winner'
                        AND origin_seq=0",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT status FROM materialization_jobs
                      WHERE job_id='sync-mat_' || (
                        SELECT recovery_moment_id FROM ydoc_recovery_decisions
                         WHERE workspace_id='ws' AND origin_id='disk-occupant-winner'
                           AND origin_seq=0
                      )",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM moments
                      WHERE workspace_id='ws' AND object_id=?1",
                    [&first_recovery_object],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("relocated recovery state");
    assert_eq!(
        state,
        (
            "unexpected disk occupant".to_owned(),
            "losing local draft".to_owned(),
            second_recovery_path.clone(),
            "pending".to_owned(),
            2,
        )
    );
    let replay_changes =
        crate::ydoc_apply::redelivered_materialization_changes(&engine, &winner_base)
            .expect("redelivered relocation ledger");
    assert!(
        replay_changes
            .iter()
            .any(|change| change.path == second_recovery_path)
    );
    assert!(
        replay_changes
            .iter()
            .all(|change| change.path != first_recovery_path)
    );
}

#[test]
fn first_inbound_base_over_divergent_plain_head_opens_conflict_not_overwrite() {
    let (_scratch, _path, mut engine) = open_store();
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_300, &NoFaults)
        .expect("main version");
    let local_write = engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO file_objects (workspace_id, object_id, created_at_ms) \
                 VALUES ('ws','object-div',1_400)",
                [],
            )
            .map_err(SyncError::persist)?;
            dohc_engine_domain::write_projected_text_in_tx(
                tx,
                &dohc_engine_domain::WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "object-div".to_owned(),
                    path: "notes/plan.md".to_owned(),
                    text: "local truth".to_owned(),
                    moment_id: "m-local-1".to_owned(),
                    metadata_origin: "local-file".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 1_500,
                    request_id: None,
                },
            )
            .map_err(|error| SyncError::corrupt(std::io::Error::other(error.to_string())))
        })
        .expect("local head");
    assert!(matches!(
        local_write,
        dohc_engine_storage::TxnOutcome::Committed(_)
    ));
    let local_sha = dohc_engine_storage::hex_sha256("local truth".as_bytes());

    let base_doc = dohc_engine_collab::Ydoc::wire();
    base_doc.plaintext_insert(0, "remote truth");
    let base_bytes = base_doc.encode_full_state();
    let base_sha = engine.put_binary_blob(&base_bytes).expect("base blob");
    let base_op = envelope(
        "peer",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-div",
            "path": "notes/plan.md",
            "contentKind": "plaintext",
            "updateBlobSha256": base_sha.clone(),
            "lineageClaimId": base_sha.clone(),
            "isBaseState": true
        }),
    );
    let outcome = apply_ydoc_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &base_op,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("base applies");
    assert_eq!(
        outcome,
        ApplyOutcome::new(ApplyDisposition::Applied(YdocApplyResult {
            deferred: false,
            reason: Some("ydoc-base-conflict"),
            conflicts_opened: 1,
            lineage_replacement: None,
            record_facts: Vec::new(),
        }))
    );
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "peer").expect("ack"),
        0,
        "the divergent base still acks — the lineage must keep advancing"
    );

    let head_text: String = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256 = s.blob_sha256 \
                 WHERE s.workspace_id='ws' AND s.version_id='main' AND s.object_id='object-div'",
                [],
                |r| r.get(0),
            )
            .map_err(SyncError::corrupt)
        })
        .expect("head");
    assert_eq!(
        head_text, "local truth",
        "the base must not clobber the head"
    );

    let key = dohc_engine_collab::DocKey::new("ws", "main", "object-div").expect("key");
    let marker = dohc_engine_collab::read_marker(&engine, &key)
        .expect("marker read")
        .expect("marker");
    assert_eq!(marker.regime, dohc_engine_collab::Regime::Replicated);
    assert_eq!(
        marker.lineage_claim_status,
        dohc_engine_collab::LineageClaimStatus::Exact,
        "the base claim still lands"
    );

    let remote_sha = dohc_engine_storage::hex_sha256("remote truth".as_bytes());
    let (status, origin, current_blob, incoming_blob): (String, String, String, String) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT status, metadata_origin, current_blob_sha256, incoming_blob_sha256 \
                 FROM conflicts WHERE workspace_id='ws'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
            .map_err(SyncError::corrupt)
        })
        .expect("conflict row");
    assert_eq!((status.as_str(), origin.as_str()), ("open", "sync"));
    assert_eq!(current_blob, local_sha);
    assert_eq!(incoming_blob, remote_sha);
    let incoming_text: String = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT text FROM blobs WHERE sha256=?1",
                [&remote_sha],
                |r| r.get(0),
            )
            .map_err(SyncError::corrupt)
        })
        .expect("incoming blob text");
    assert_eq!(incoming_text, "remote truth");

    // A later delta must not sneak past the open conflict either: the head
    // stays, and the conflict's incoming side coalesces to the freshest
    // remote projection. Mutation check: drop the open-conflict guard in
    // `project_and_write_in_tx` — the head assertion below fails.
    let delta = base_doc.plaintext_insert(0, "more ");
    let delta_sha = engine.put_binary_blob(&delta).expect("delta blob");
    let delta_op = envelope(
        "peer",
        1,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-div",
            "path": "notes/plan.md",
            "contentKind": "plaintext",
            "updateBlobSha256": delta_sha,
            "lineageClaimId": base_sha,
            "isBaseState": false
        }),
    );
    apply_ydoc_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &delta_op,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("delta applies");
    let head_after_delta: String = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256 = s.blob_sha256 \
                 WHERE s.workspace_id='ws' AND s.version_id='main' AND s.object_id='object-div'",
                [],
                |r| r.get(0),
            )
            .map_err(SyncError::corrupt)
        })
        .expect("head after delta");
    assert_eq!(head_after_delta, "local truth");
    let merged_sha = dohc_engine_storage::hex_sha256("more remote truth".as_bytes());
    let (conflict_count, incoming_after): (i64, String) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*), MAX(incoming_blob_sha256) FROM conflicts \
                 WHERE workspace_id='ws' AND status='open'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(SyncError::corrupt)
        })
        .expect("coalesced conflict");
    assert_eq!(
        conflict_count, 1,
        "the delta coalesces, it opens nothing new"
    );
    assert_eq!(incoming_after, merged_sha);
}

#[test]
fn ydoc_storage_failure_is_hard_unacked_and_retryable() {
    let (_scratch, _path, mut engine) = open_store();
    let install_abort_trigger = |engine: &mut EngineStore, trigger_name: &str, table_name: &str| {
        let sql = format!(
            "CREATE TRIGGER {trigger_name} BEFORE INSERT ON {table_name} \
                 BEGIN SELECT RAISE(ABORT, 'injected Y.Doc storage failure'); END"
        );
        engine
            .write_with(&NoFaults, |tx| {
                tx.execute_batch(&sql).map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("install fault trigger");
    };
    let drop_trigger = |engine: &mut EngineStore, trigger_name: &str| {
        let sql = format!("DROP TRIGGER {trigger_name}");
        engine
            .write_with(&NoFaults, |tx| {
                tx.execute_batch(&sql).map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("clear fault trigger");
    };
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_300, &NoFaults)
        .expect("main version");
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                 VALUES ('ws', 'object-storage-fault', 1_400)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("file object");

    let doc = dohc_engine_collab::Ydoc::wire();
    doc.plaintext_insert(0, "base");
    let base_sha = engine
        .put_binary_blob(&doc.encode_full_state())
        .expect("base blob");
    let base = envelope(
        "storage-base-peer",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-storage-fault",
            "path": "notes/storage-fault.md",
            "contentKind": "plaintext",
            "updateBlobSha256": base_sha.clone(),
            "lineageClaimId": base_sha.clone(),
            "isBaseState": true
        }),
    );
    install_abort_trigger(
        &mut engine,
        "inject_ydoc_base_storage_failure",
        "ydoc_snapshots",
    );
    assert!(matches!(
        apply_ydoc_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &base,
            &NoFaults,
            &NoLiveLeases
        ),
        Err(SyncError::Storage(_))
    ));
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "storage-base-peer").expect("base ack"),
        -1,
        "a base-claim storage failure must leave the coordinate retryable"
    );
    drop_trigger(&mut engine, "inject_ydoc_base_storage_failure");
    apply_ydoc_envelope(
        &mut engine,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &base,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("base applies");

    let update_sha = engine
        .put_binary_blob(&doc.plaintext_insert(0, "updated "))
        .expect("update blob");
    let update = envelope(
        "storage-update-peer",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": "object-storage-fault",
            "path": "notes/storage-fault.md",
            "contentKind": "plaintext",
            "updateBlobSha256": update_sha,
            "lineageClaimId": base_sha,
            "isBaseState": false
        }),
    );
    for (trigger_name, table_name) in [
        ("inject_ydoc_update_storage_failure", "ydoc_updates"),
        ("inject_ydoc_projection_storage_failure", "moments"),
        (
            "inject_ydoc_materialization_storage_failure",
            "materialization_jobs",
        ),
    ] {
        install_abort_trigger(&mut engine, trigger_name, table_name);
        assert!(matches!(
            apply_ydoc_envelope(
                &mut engine,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &update,
                &NoFaults,
                &NoLiveLeases
            ),
            Err(SyncError::Storage(_))
        ));
        assert_eq!(
            read_replication_acked_seq(&engine, "ws", "storage-update-peer").expect("ack"),
            -1,
            "a local storage failure must not retire the remote coordinate"
        );
        let imported: i64 = engine
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_log \
                     WHERE workspace_id='ws' AND origin_id='storage-update-peer'",
                    [],
                    |row| row.get(0),
                )
                .map_err(SyncError::corrupt)
            })
            .expect("imported row count");
        assert_eq!(imported, 0, "a hard failure must not be journaled");
        drop_trigger(&mut engine, trigger_name);
    }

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
                deferred: false,
                reason: None,
                conflicts_opened: 0,
                lineage_replacement: None,
                record_facts: _,
            }),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "storage-update-peer").expect("retry ack"),
        0
    );
}

#[test]
fn scene_base_permanently_refuses_forged_asset_authority() {
    let sha = "11".repeat(32);
    let other_sha = "22".repeat(32);
    let png_ref =
        dohc_engine_collab::scene_asset_ref("ws", "main", "scene-forged", &sha, "image/png")
            .expect("PNG ref");
    let mismatched_hash_ref =
        dohc_engine_collab::scene_asset_ref("ws", "main", "scene-forged", &other_sha, "image/png")
            .expect("other hash ref");
    let cross_workspace_ref = dohc_engine_collab::scene_asset_ref(
        "other-workspace",
        "main",
        "scene-forged",
        &sha,
        "image/png",
    )
    .expect("cross-workspace ref");
    let cross_version_ref = dohc_engine_collab::scene_asset_ref(
        "ws",
        "other-version",
        "scene-forged",
        &sha,
        "image/png",
    )
    .expect("cross-version ref");
    for (case, mime_type, asset_ref) in [
        ("unrelated", "image/png", "user/image.png".to_owned()),
        ("hash-filename", "image/png", mismatched_hash_ref),
        ("mime-extension", "image/jpeg", png_ref.clone()),
        ("cross-workspace", "image/png", cross_workspace_ref),
        ("cross-version", "image/png", cross_version_ref),
    ] {
        let (_scratch, _path, mut engine) = open_store();
        seed_replication_version(&mut engine, "main", "main");
        let portable = json!({
            "type": "excalidraw", "version": 2, "source": "https://excalidraw.com",
            "elements": [{ "id": "image", "type": "image", "version": 1,
                "versionNonce": 1, "isDeleted": false, "index": "a0", "fileId": "file" }],
            "appState": {},
            "files": { "file": { "id": "file", "mimeType": "image/png", "created": 1,
                "dataURL": "data:image/png;base64,AQIDBA==" } }
        })
        .to_string();
        let imported = dohc_engine_collab::import_portable_scene(&portable).expect("scene import");
        let records = BTreeMap::from([(
            "file".to_owned(),
            json!({
                "created": 1, "id": "file", "mimeType": mime_type,
                "ref": asset_ref, "sha256": sha
            })
            .to_string(),
        )]);
        let asset_update = dohc_engine_collab::encode_scene_asset_records(&records)
            .expect("structurally valid forged record");
        let update = dohc_engine_collab::merge_updates(&[imported.initial_update, asset_update])
            .expect("merge scene");
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(&update).expect("scene applies");
        let update_sha = engine
            .put_binary_blob(&doc.encode_full_state())
            .expect("scene blob");
        let operation = envelope(
            &format!("forged-{case}"),
            0,
            "ydoc.update",
            json!({
                "versionId": "main", "objectId": "scene-forged",
                "path": "drawings/forged.excalidraw", "contentKind": "scene",
                "updateBlobSha256": update_sha, "isBaseState": true
            }),
        );
        assert!(
            matches!(
                apply_replication_envelope(
                    &mut engine,
                    &mut dohc_engine_collab::WriterDocCache::new(),
                    &operation,
                    &NoFaults,
                    &NoLiveLeases
                ),
                Ok(ApplyOutcome {
                    primary: ApplyDisposition::Refused(ReplicationRefusal {
                        reason: RefusalReason::InvalidInput { .. },
                        ..
                    }),
                    refusals: ref outcome_refusals,
                    sharing_declined: ref outcome_sharing_declined,
                }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
            ),
            "{case}"
        );
        assert_eq!(
            read_replication_acked_seq(&engine, "ws", &format!("forged-{case}"))
                .expect("refusal ack"),
            0,
            "{case} must be terminal instead of retrying forever"
        );
        assert!(
            dohc_engine_collab::read_marker(
                &engine,
                &dohc_engine_collab::DocKey::new("ws", "main", "scene-forged").expect("key")
            )
            .expect("marker read")
            .is_none(),
            "{case} must not retain a refused lineage"
        );
    }
}

fn resolve_seed_conflict_with_faults(
    engine: &mut EngineStore,
    key: &dohc_engine_collab::DocKey,
    keep_current: bool,
    faults: &dyn dohc_engine_storage::FaultInjector,
    crash_after_commit: bool,
    write_moment_id: &str,
    now_ms: i64,
) {
    use dohc_engine_domain::{ResolveConflictKind, ResolveTextConflict};
    let conflict_id = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT conflict_id FROM conflicts WHERE status='open'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    let input = ResolveTextConflict {
        workspace_id: key.workspace_id.clone(),
        conflict_id,
        resolution: if keep_current {
            ResolveConflictKind::KeepCurrent
        } else {
            ResolveConflictKind::ApplyIncoming
        },
        object_id: key.object_id.clone(),
        write_moment_id: write_moment_id.into(),
        delete_moment_id: "resolved-seed-delete".into(),
        metadata_origin: "sync".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
        conflict_answer_budget_bytes: usize::MAX,
    };
    let map_error = |error| {
        dohc_engine_domain::DomainError::Storage(dohc_engine_storage::StorageError::corrupt_public(
            error,
        ))
    };
    let result = VersionedTextStore::new(engine).resolve_text_conflict_with(
        &input,
        faults,
        |tx, conflict, _| {
            crate::prepare_local_conflict_resolve_v1_in_tx(tx, &input, conflict, false)
                .map_err(map_error)
        },
        |tx, result, prepared| {
            crate::commit_local_conflict_resolve_v1_in_tx(tx, &prepared, result)
                .map(drop)
                .map_err(map_error)
        },
    );
    if crash_after_commit {
        assert!(
            result.is_err(),
            "the committed resolution must lose its acknowledgement"
        );
        return;
    }
    let result = result.expect("either version-conflict choice must resolve");
    assert_eq!(
        result.conflict.status,
        dohc_engine_domain::ConflictStatus::Resolved
    );
}

fn seed_resolution_head(store: &mut EngineStore, object: &str, path: &str, text: &str) {
    use dohc_engine_domain::WriteText;
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: object.into(),
                path: path.into(),
                text: text.into(),
                moment_id: format!("seed-{}", dohc_engine_storage::hex_sha256(text.as_bytes())),
                metadata_origin: "sync".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 1,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
}

pub(super) fn copy_seed_blobs(source: &EngineStore, target: &mut EngineStore) {
    let text: Vec<(String, String)> = source
        .read_with(|conn| {
            conn.prepare("SELECT sha256,text FROM blobs")?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<_, _>>()
        })
        .unwrap();
    let binary: Vec<Vec<u8>> = source
        .read_with(|conn| {
            conn.prepare("SELECT bytes FROM binary_blobs")?
                .query_map([], |row| row.get(0))?
                .collect::<Result<_, _>>()
        })
        .unwrap();
    target
        .write_with(&NoFaults, |tx| {
            for bytes in binary {
                dohc_engine_storage::blob::put_binary_blob(tx, &bytes)?;
            }
            for (sha, text) in text {
                tx.execute(
                    "INSERT OR IGNORE INTO blobs(sha256,byte_length,text) VALUES (?1,?2,?3)",
                    params![sha, text.len() as i64, text],
                )
                .map_err(SyncError::persist)?;
            }
            Ok::<_, SyncError>(())
        })
        .unwrap();
}

fn seed_resolution_ops(store: &EngineStore, origin: &str) -> Vec<ReplicationEnvelope> {
    let rows: Vec<(String,String,i64)> = store.read_with(|conn| {
        conn.prepare("SELECT op_kind,payload_json,recorded_at_ms FROM replication_pending_conflict_ops ORDER BY bundle_order,op_index")?
            .query_map([], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?.collect::<Result<_,_>>()
    }).unwrap();
    assert!(!rows.is_empty());
    rows.into_iter()
        .enumerate()
        .map(|(seq, (kind, payload, at))| {
            let mut op = envelope(
                origin,
                seq as i64,
                &kind,
                serde_json::from_str(&payload).unwrap(),
            );
            op.recorded_at_ms = at;
            op
        })
        .collect()
}

#[test]
fn seed_resolution_converges_on_both_peers_in_both_delivery_orders_after_restart() {
    use dohc_engine_collab::{ContentKind, DocKey, WriterDocCache, Ydoc};
    for keep_current in [false, true] {
        for resolve_first in [false, true] {
            let (_a_scratch, a_path, mut a) = open_store();
            let (_b_scratch, _b_path, mut b) = open_store();
            let key = DocKey::new("ws", "main", "two-seeds").unwrap();
            let path = "notes/two-seeds.md";
            let a_doc = Ydoc::wire();
            a_doc.plaintext_insert(0, "local seed");
            let b_doc = Ydoc::wire();
            b_doc.plaintext_insert(0, "remote seed");
            let a_bytes = a_doc.encode_full_state();
            let b_bytes = b_doc.encode_full_state();
            let mut bases = Vec::new();
            for (store, doc, origin, relay, text) in [
                (&mut a, &a_bytes, "loser", 20, "local seed"),
                (&mut b, &b_bytes, "winner", 10, "remote seed"),
            ] {
                seed_identity(store);
                VersionedTextStore::new(store)
                    .ensure_main_version("ws", "main", 1000, &NoFaults)
                    .unwrap();
                seed_resolution_head(store, &key.object_id, path, text);
                dohc_engine_collab::claim_base_at_relay(
                    store,
                    &key,
                    ContentKind::Plaintext,
                    doc,
                    &dohc_engine_collab::BaseRelayCoordinate::new(origin, 0, relay).unwrap(),
                    &NoFaults,
                    1100,
                )
                .unwrap();
                let sha = store.put_binary_blob(doc).unwrap();
                let mut op = envelope(
                    origin,
                    0,
                    "ydoc.update",
                    json!({
                        "versionId":"main","objectId":key.object_id,"path":path,"contentKind":"plaintext",
                        "updateBlobSha256":sha,"lineageClaimId":sha,"isBaseState":true
                    }),
                );
                op.relay_seq = Some(relay);
                bases.push(op);
            }
            copy_seed_blobs(&b, &mut a);
            copy_seed_blobs(&a, &mut b);
            apply_ydoc_envelope(
                &mut a,
                &mut WriterDocCache::new(),
                &bases[1],
                &NoFaults,
                &NoLiveLeases,
            )
            .unwrap();
            if !resolve_first {
                apply_ydoc_envelope(
                    &mut b,
                    &mut WriterDocCache::new(),
                    &bases[0],
                    &NoFaults,
                    &NoLiveLeases,
                )
                .unwrap();
            }
            resolve_seed_conflict_with_faults(
                &mut a,
                &key,
                keep_current,
                ScriptedFaults::crash_at(FaultPoint::StorageAfterCommitBeforeAck).as_ref(),
                true,
                "resolved-seed",
                10_000,
            );
            drop(a);
            let mut a = EngineStore::open(&a_path, 11000).unwrap();
            let ops = seed_resolution_ops(&a, "resolver");
            copy_seed_blobs(&a, &mut b);
            for op in &ops {
                let outcome = crate::apply_replication_envelope(
                    &mut b,
                    &mut WriterDocCache::new(),
                    op,
                    &NoFaults,
                    &NoLiveLeases,
                )
                .unwrap();
                assert!(
                    matches!(outcome.primary, ApplyDisposition::Applied(_)),
                    "{outcome:?}"
                );
                assert!(outcome.refusals.is_empty());
            }
            if resolve_first {
                apply_ydoc_envelope(
                    &mut b,
                    &mut WriterDocCache::new(),
                    &bases[0],
                    &NoFaults,
                    &NoLiveLeases,
                )
                .unwrap();
            }
            for op in &ops {
                let outcome = crate::apply_replication_envelope(
                    &mut b,
                    &mut WriterDocCache::new(),
                    op,
                    &NoFaults,
                    &NoLiveLeases,
                )
                .unwrap();
                assert!(matches!(outcome.primary, ApplyDisposition::Skipped));
            }
            assert_eq!(
                dohc_engine_collab::read_marker(&a, &key)
                    .unwrap()
                    .unwrap()
                    .lineage_claim_id,
                dohc_engine_collab::read_marker(&b, &key)
                    .unwrap()
                    .unwrap()
                    .lineage_claim_id
            );
            for store in [&a, &b] {
                let (text,conflicts):(String,i64)=store.read_with(|conn| conn.query_row(
                    "SELECT b.text,(SELECT COUNT(*) FROM conflicts WHERE status='open') FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.object_id='two-seeds'", [],
                    |row| Ok((row.get(0)?,row.get(1)?)))).unwrap();
                assert_eq!(
                    text,
                    if keep_current {
                        "local seed"
                    } else {
                        "remote seed"
                    }
                );
                assert_eq!(conflicts, 0);
            }

            assert_seed_heads_and_delete_converge(&mut a, &mut b, &key, path);
        }
    }
}

fn assert_seed_heads_and_delete_converge(
    a: &mut EngineStore,
    b: &mut EngineStore,
    key: &dohc_engine_collab::DocKey,
    path: &str,
) {
    let head = |store: &EngineStore| {
        store.read_with(|conn| conn.query_row("SELECT latest_moment_id FROM snapshots WHERE workspace_id='ws' AND object_id=?1",[&key.object_id],|row| row.get::<_,String>(0))).unwrap()
    };
    assert_eq!(head(a), head(b), "resolution adopts the same history head");
    VersionedTextStore::new(a)
        .delete_text_file(
            &DeleteTextFile {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                path: path.into(),
                moment_id: "after-resolution-delete".into(),
                request_id: None,
                metadata_origin: "sync".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 12_000,
            },
            &NoFaults,
        )
        .unwrap();
    let payload = a
        .write_with(&NoFaults, |tx| {
            crate::outbound::moment_append_payload_in_tx(tx, "ws", "after-resolution-delete")
        })
        .unwrap();
    let TxnOutcome::Committed((payload, at)) = payload else {
        panic!("delete payload")
    };
    let mut op = envelope("after-resolution", 0, "moment.append", payload);
    op.recorded_at_ms = at;
    let result = crate::apply_replication_envelope(
        b,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &op,
        &NoFaults,
        &NoLiveLeases,
    )
    .unwrap();
    assert!(
        matches!(result.primary, ApplyDisposition::Applied(_)),
        "{result:?}"
    );
    let (heads, conflicts): (i64, i64) = b
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row(
                    "SELECT COUNT(*) FROM snapshots WHERE object_id=?1",
                    [&key.object_id],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM conflicts WHERE status='open'",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .unwrap();
    assert_eq!((heads, conflicts), (0, 0));
}
