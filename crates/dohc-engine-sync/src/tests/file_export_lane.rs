use super::*;
use dohc_engine_collab::live_update_application::ReleasedTails;
use dohc_engine_collab::{DocKey, LocalAppend, WriterDocCache, Ydoc};
use dohc_engine_domain::WriteText;

fn owner() -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut store) = open_store();
    VersionedTextStore::new(&mut store)
        .ensure_main_version("ws", "main", 1, &NoFaults)
        .unwrap();
    adopt_join_identity(
        &mut store, "ws", "local", "epoch-1", "stream-1", 1, &NoFaults,
    )
    .unwrap();
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO sync_relay_push_state VALUES ('ws','local',-1)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    (scratch, path, store)
}

fn write(
    store: &mut EngineStore,
    object: &str,
    id: &str,
    path: &str,
    text: &str,
    origin: &str,
    now: i64,
) {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: object.into(),
                moment_id: id.into(),
                path: path.into(),
                text: text.into(),
                metadata_origin: origin.into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: now,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
}

fn lane(store: &mut EngineStore, object: &str) {
    store.write_with(&NoFaults,|tx| {
        tx.execute("INSERT INTO ydoc_docs(workspace_id,version_id,object_id,content_kind,regime,lineage_claim_status,updated_at_ms,file_export_lane,path) VALUES ('ws','main',?1,'plaintext','local-only','unclaimed',1,1,?2)",params![object,format!("{object}.md")]).map_err(SyncError::persist)?;
        Ok::<_,SyncError>(())
    }).unwrap();
}
fn drain(store: &mut EngineStore) {
    assert_eq!(
        store
            .write_with(&NoFaults, |tx| {
                crate::enrolment::backfill_file_versions_in_tx(tx, "ws")
            })
            .unwrap(),
        TxnOutcome::Committed(())
    );
}
fn exports(store: &EngineStore) -> Vec<ReplicationEnvelope> {
    store.read_with(|conn| {
        let mut s=conn.prepare("SELECT origin_id,origin_seq,payload_json,recorded_at_ms FROM replication_log WHERE imported=0 AND op_kind='moment.append' ORDER BY rowid")?;
        s.query_map([],|r|Ok(ReplicationEnvelope { settlement_admission: None, admitted_author_snapshot: None, workspace_id:"ws".into(),origin_id:r.get(0)?,origin_seq:r.get(1)?,op_kind:"moment.append".into(),payload:serde_json::from_str(&r.get::<_,String>(2)?).unwrap(),recorded_at_ms:r.get(3)?,relay_seq:None}))?.collect::<Result<_,_>>()
    }).unwrap()
}
fn hydrate(from: &EngineStore, to: &mut EngineStore) {
    let blobs: Vec<(String, i64, String)> = from
        .read_with(|c| {
            c.prepare("SELECT sha256,byte_length,text FROM blobs")?
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<_, _>>()
        })
        .unwrap();
    to.write_with(&NoFaults, |tx| {
        for (sha, len, text) in blobs {
            tx.execute(
                "INSERT OR IGNORE INTO blobs VALUES (?1,?2,?3)",
                params![sha, len, text],
            )
            .map_err(SyncError::persist)?;
        }
        Ok::<_, SyncError>(())
    })
    .unwrap();
}
fn count(store: &EngineStore, table: &str) -> i64 {
    store
        .read_with(|c| c.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |r| r.get(0)))
        .unwrap()
}
fn apply(store: &mut EngineStore, op: &ReplicationEnvelope) {
    let result = apply_moment_envelope(
        store,
        op,
        &NoFaults,
        &NoLiveLeases,
        &ReleasedTails::default(),
    )
    .unwrap();
    let ApplyDisposition::Applied(result) = result.primary else {
        panic!("{result:?}")
    };
    assert_eq!(
        result, 0,
        "moment {} opened a conflict",
        op.payload["momentId"]
    );
}

#[test]
fn lane_conflict_resolution_after_unsynced_settle_uses_the_exported_preimage() {
    let (_scratch, _, mut source) = owner();
    write(&mut source, "doc", "v1", "doc.md", "exported", "ydoc", 10);
    lane(&mut source, "doc");
    drain(&mut source);
    write(&mut source, "doc", "v2", "doc.md", "owner-only", "ydoc", 20);
    let (_peer_scratch, _, mut peer) = open_store();
    seed_replication_version(&mut peer, "main", "main");
    adopt_join_identity(
        &mut peer,
        "ws",
        "recipient",
        "epoch-1",
        "stream-1",
        1,
        &NoFaults,
    )
    .unwrap();
    hydrate(&source, &mut peer);
    apply(&mut peer, &exports(&source)[0]);
    write(
        &mut peer,
        "doc",
        "peer-edit",
        "doc.md",
        "peer version",
        "api",
        30,
    );
    peer.write_with(&NoFaults, |tx| {
        journal_moment_append_in_tx(tx, "ws", "peer-edit")
    })
    .unwrap();
    hydrate(&peer, &mut source);
    let imported = apply_moment_envelope(
        &mut source,
        &exports(&peer)[0],
        &NoFaults,
        &NoLiveLeases,
        &ReleasedTails::default(),
    )
    .unwrap();
    assert_eq!(imported.primary, ApplyDisposition::Applied(1));
    let conflicts = VersionedTextStore::new(&mut source)
        .list_text_conflicts_page("ws", Some("open"), None)
        .unwrap();
    assert_eq!(conflicts.len(), 1);
    let input = dohc_engine_domain::ResolveTextConflict {
        workspace_id: "ws".into(),
        conflict_id: conflicts[0].conflict_id.clone(),
        resolution: dohc_engine_domain::ResolveConflictKind::ApplyIncoming,
        object_id: "doc".into(),
        write_moment_id: "resolved".into(),
        delete_moment_id: "unused-delete".into(),
        metadata_origin: "api".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 40,
        request_id: None,
        conflict_answer_budget_bytes: usize::MAX,
    };
    VersionedTextStore::new(&mut source)
        .resolve_text_conflict_with(
            &input,
            &NoFaults,
            |tx, conflict, _| {
                Ok(
                    crate::conflict_resolve_v1::prepare_local_conflict_resolve_v1_in_tx(
                        tx, &input, conflict,
                    )
                    .unwrap(),
                )
            },
            |tx, result, prepared| {
                crate::conflict_resolve_v1::commit_local_conflict_resolve_v1_in_tx(
                    tx, &prepared, result,
                )
                .unwrap();
                Ok(())
            },
        )
        .unwrap();
    let ops = list_replication_ops(&source, "ws", "local", -1, 20).unwrap();
    let shadow = ops
        .iter()
        .find(|op| op.op_kind == "moment.append" && op.payload["momentId"] == "resolved")
        .unwrap();
    assert_eq!(shadow.payload["beforeLatestMomentId"], "v1");
    let real_before: String = source
        .read_with(|conn| {
            conn.query_row(
                "SELECT before_latest_moment_id FROM moments WHERE moment_id='resolved'",
                [],
                |r| r.get(0),
            )
        })
        .unwrap();
    assert_eq!(real_before, "v2", "owner rollback keeps the real preimage");
    hydrate(&source, &mut peer);
    for op in ops
        .iter()
        .filter(|op| op.op_kind == "conflict.resolve" || op.payload["momentId"] == "resolved")
    {
        let result = apply_replication_envelope(
            &mut peer,
            &mut WriterDocCache::new(),
            op,
            &NoFaults,
            &NoLiveLeases,
        )
        .unwrap();
        assert!(
            matches!(result.primary, ApplyDisposition::Applied(_)),
            "{result:?}"
        );
    }
    assert_eq!(count(&peer, "conflicts"), 0);
    for diverged in [false, true] {
        let (_recipient_scratch, _, mut recipient) = open_store();
        seed_replication_version(&mut recipient, "main", "main");
        adopt_join_identity(
            &mut recipient,
            "ws",
            "another-recipient",
            "epoch-1",
            "stream-1",
            1,
            &NoFaults,
        )
        .unwrap();
        hydrate(&source, &mut recipient);
        apply(&mut recipient, &exports(&source)[0]);
        if diverged {
            write(
                &mut recipient,
                "doc",
                "private-recipient",
                "doc.md",
                "unreviewed local edit",
                "api",
                35,
            );
        }
        for op in ops
            .iter()
            .filter(|op| op.op_kind == "conflict.resolve" || op.payload["momentId"] == "resolved")
        {
            let result = apply_replication_envelope(
                &mut recipient,
                &mut WriterDocCache::new(),
                op,
                &NoFaults,
                &NoLiveLeases,
            )
            .unwrap();
            assert!(
                matches!(result.primary, ApplyDisposition::Applied(_)),
                "{result:?}"
            );
        }
        assert_eq!(count(&recipient, "conflicts"), i64::from(diverged));
        let current = VersionedTextStore::new(&mut recipient)
            .read_text("ws", "main", "doc.md")
            .unwrap()
            .unwrap();
        assert_eq!(
            current.text,
            if diverged {
                "unreviewed local edit"
            } else {
                "peer version"
            }
        );
    }
    write(
        &mut peer,
        "doc",
        "continued-peer-edit",
        "doc.md",
        "peer continued",
        "api",
        50,
    );
    peer.write_with(&NoFaults, |tx| {
        journal_moment_append_in_tx(tx, "ws", "continued-peer-edit")
    })
    .unwrap();
    hydrate(&peer, &mut source);
    let continued = apply_moment_envelope(
        &mut source,
        exports(&peer).last().unwrap(),
        &NoFaults,
        &NoLiveLeases,
        &ReleasedTails::default(),
    )
    .unwrap();
    assert_eq!(continued.primary, ApplyDisposition::Applied(0));
    write(
        &mut source,
        "doc",
        "later-publication",
        "doc.md",
        "later owner version",
        "api",
        60,
    );
    source
        .write_with(&NoFaults, |tx| {
            journal_moment_append_in_tx(tx, "ws", "later-publication")?;
            let duplicate = crate::conflict_resolve_v1::durable_effect_shadow_in_tx(
                tx,
                "ws",
                "resolved",
                &input.conflict_id,
                0,
            )?;
            assert_eq!(
                duplicate, shadow.payload,
                "a later export must not change the original shadow"
            );
            Ok::<_, SyncError>(())
        })
        .unwrap();
    let key = DocKey::new("ws", "main", "doc").unwrap();
    fresh_seed(&mut source, &key, "later owner version");
    source
        .write_with(&NoFaults, |tx| {
            assert!(matches!(
                originate_ydoc_base_in_tx(tx, &key, "doc.md", None, None, 70)?,
                BaseOrigination::Originated { .. }
            ));
            let flag: i64 = tx
                .query_row(
                    "SELECT file_export_lane FROM ydoc_docs WHERE object_id='doc'",
                    [],
                    |row| row.get(0),
                )
                .map_err(SyncError::corrupt)?;
            assert_eq!(flag, 0);
            let duplicate = crate::conflict_resolve_v1::durable_effect_shadow_in_tx(
                tx,
                "ws",
                "resolved",
                &input.conflict_id,
                0,
            )?;
            assert_eq!(
                duplicate, shadow.payload,
                "promotion must retain the signed shadow's preimage"
            );
            Ok::<_, SyncError>(())
        })
        .unwrap();
}

#[test]
fn lane_prune_reenrollment_and_epoch_reset_never_leak_intermediate_settles() {
    let (_scratch, _, mut source) = owner();
    write(&mut source, "doc", "seed", "doc.md", "seed", "ydoc", 10);
    lane(&mut source, "doc");
    for n in 0..3 {
        write(
            &mut source,
            "doc",
            &format!("settle-{n}"),
            "doc.md",
            &format!("saved {n}"),
            "ydoc",
            20 + n,
        );
    }
    drain(&mut source);
    let selected = exports(&source);
    let (_scratch_peer, _, mut peer) = open_store();
    seed_replication_version(&mut peer, "main", "main");
    adopt_join_identity(
        &mut peer,
        "ws",
        "recipient",
        "epoch-1",
        "stream-1",
        1,
        &NoFaults,
    )
    .unwrap();
    hydrate(&source, &mut peer);
    apply(&mut peer, &selected[0]);
    for epoch in ["epoch-1", "epoch-reset"] {
        source
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE ydoc_docs SET head_update_seq=0,head_snapshot_seq=0",
                    [],
                )
                .map_err(SyncError::persist)?;
                crate::enrolment::backfill_enrolment_window_in_tx(tx, "ws", &NoLiveLeases, 200)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        commit_relay_cursor(
            &mut source,
            "ws",
            &RelayCursor {
                cursor: 0,
                replication_epoch: epoch.into(),
                stream_identity: "stream-1".into(),
                bootstrap_complete: true,
                settlement_report_id: None,
                ordinary_pull: None,
            },
            &NoFaults,
            &NoLiveLeases,
            201,
        )
        .unwrap();
        assert_eq!(exports(&source).len(), 1);
        assert_eq!(count(&peer, "moments"), 1);
    }
}

#[test]
fn lane_journal_transaction_survives_crash_and_offline_restart() {
    for point in [
        FaultPoint::StorageBeforePersist,
        FaultPoint::StorageAfterCommitBeforeAck,
    ] {
        let (_scratch, path, mut source) = owner();
        write(&mut source, "doc", "a", "doc.md", "A", "ydoc", 10);
        lane(&mut source, "doc");
        let crash = ScriptedFaults::crash_at(point);
        assert!(matches!(
            source
                .write_with(crash.as_ref(), |tx| {
                    crate::enrolment::backfill_file_versions_in_tx(tx, "ws")
                })
                .unwrap(),
            TxnOutcome::Crashed { .. }
        ));
        drop(source);
        let mut source = EngineStore::open(&path, 100).unwrap();
        drain(&mut source);
        assert_eq!(exports(&source).len(), 1);
        write(&mut source, "doc", "b", "doc.md", "B", "ydoc", 110);
        drain(&mut source);
        assert_eq!(exports(&source)[1].payload["beforeLatestMomentId"], "a");
    }
}

fn fresh_seed(store: &mut EngineStore, key: &DocKey, text: &str) -> Ydoc {
    let doc = Ydoc::wire();
    doc.plaintext_insert(0, text);
    let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
    dohc_engine_collab::record_local_update(
        store,
        &mut WriterDocCache::new(),
        key,
        &doc.encode_full_state(),
        LocalAppend {
            is_seed: true,
            seed_source_sha256: Some(&sha),
            require_empty_lineage: true,
            ..Default::default()
        },
        &NoFaults,
        100,
        |_, _, _| Ok(()),
    )
    .unwrap();
    doc
}

#[test]
fn lane_catchup_and_claim_roll_back_together_and_dirty_heads_wait() {
    let (_scratch, _, mut source) = owner();
    write(&mut source, "doc", "a", "doc.md", "A", "ydoc", 10);
    lane(&mut source, "doc");
    drain(&mut source);
    write(&mut source, "doc", "b", "doc.md", "B", "ydoc", 20);
    let key = DocKey::new("ws", "main", "doc").unwrap();
    fresh_seed(&mut source, &key, "B");
    let result = source.write_with(&NoFaults, |tx| {
        originate_ydoc_base_in_tx(tx, &key, "doc.md", None, None, 110)?;
        Err::<(), _>(SyncError::InvalidInput {
            reason: "rollback after claim",
        })
    });
    assert!(result.is_err());
    assert_eq!(exports(&source).len(), 1);
    assert_eq!(
        dohc_engine_collab::read_marker(&source, &key)
            .unwrap()
            .unwrap()
            .lineage_claim_status,
        dohc_engine_collab::LineageClaimStatus::Unclaimed
    );
    source
        .write_with(&NoFaults, |tx| {
            tx.execute("UPDATE ydoc_docs SET seed_source_sha256=NULL", [])
                .map_err(SyncError::persist)?;
            assert_eq!(
                originate_ydoc_base_in_tx(tx, &key, "doc.md", None, None, 120)?,
                BaseOrigination::NothingToDo
            );
            Ok::<_, SyncError>(())
        })
        .unwrap();
    assert_eq!(exports(&source).len(), 1);
}

#[test]
fn lane_open_recipient_retains_pending_pull_across_restart_and_local_edits_survive_close() {
    let (_source_scratch, _, mut source) = owner();
    write(&mut source, "doc", "a", "doc.md", "A", "ydoc", 10);
    lane(&mut source, "doc");
    drain(&mut source);
    let (_peer_scratch, path, mut peer) = open_store();
    seed_replication_version(&mut peer, "main", "main");
    adopt_join_identity(
        &mut peer,
        "ws",
        "recipient",
        "epoch-1",
        "stream-1",
        1,
        &NoFaults,
    )
    .unwrap();
    hydrate(&source, &mut peer);
    apply(&mut peer, &exports(&source)[0]);
    write(
        &mut peer,
        "doc",
        "local",
        "doc.md",
        "local edits",
        "api",
        21,
    );
    write(&mut source, "doc", "b", "doc.md", "B", "ydoc", 30);
    drain(&mut source);
    hydrate(&source, &mut peer);
    let client = RelaySyncClient::new(PagedRelay::new([
        (
            0,
            PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: vec![exports(&source)[1].clone()],
                next_cursor: 2,
                has_more: false,
            },
        ),
        (
            2,
            PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: Vec::new(),
                next_cursor: 2,
                has_more: false,
            },
        ),
    ]));
    let first = client
        .pull_chat_workspace(
            &mut peer,
            &mut WriterDocCache::new(),
            "ws",
            &NoFaults,
            &AlwaysLive,
            40,
        )
        .unwrap();
    let SyncPassOutcome::Complete {
        pending_cursor: Some(cursor),
        ..
    } = first
    else {
        panic!("{first:?}")
    };
    client
        .commit_pull_cursor(&mut peer, "ws", &cursor, &NoFaults, &AlwaysLive, 41)
        .unwrap();
    assert_eq!(count(&peer, "relay_deferred_ops"), 1);
    assert_eq!(count(&peer, "moments"), 2);
    drop(peer);
    let mut peer = EngineStore::open(&path, 50).unwrap();
    client
        .pull_chat_workspace(
            &mut peer,
            &mut WriterDocCache::new(),
            "ws",
            &NoFaults,
            &AlwaysLive,
            51,
        )
        .unwrap();
    assert_eq!(count(&peer, "relay_deferred_ops"), 1);
    let closed = client
        .pull_chat_workspace(
            &mut peer,
            &mut WriterDocCache::new(),
            "ws",
            &NoFaults,
            &NoLiveLeases,
            60,
        )
        .unwrap();
    let SyncPassOutcome::Complete {
        pending_cursor: Some(cursor),
        conflicts_opened,
        ..
    } = closed
    else {
        panic!("{closed:?}")
    };
    assert_eq!(conflicts_opened, 1);
    client
        .commit_pull_cursor(&mut peer, "ws", &cursor, &NoFaults, &NoLiveLeases, 61)
        .unwrap();
    assert_eq!(count(&peer, "relay_deferred_ops"), 0);
    drop(peer);
    let peer = EngineStore::open(&path, 70).unwrap();
    let text:String=peer.read_with(|c|c.query_row("SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.object_id='doc'",[],|r|r.get(0))).unwrap();
    assert_eq!(text, "local edits");
    assert_eq!(count(&peer, "conflicts"), 1);
}

#[test]
fn merge_removal_text_stays_on_the_engine_that_kept_it() {
    let (_scratch, _, mut store) = owner();
    write(&mut store, "note", "saved", "note.md", "Hello\n", "user", 2);
    let before = exports(&store).len();
    let record = |store: &mut EngineStore| {
        store
            .write_with(&NoFaults, |tx| {
                let saved =
                    dohc_engine_domain::store::recovery_snapshot_in(tx, "ws", "main", "note")
                        .unwrap()
                        .unwrap();
                dohc_engine_domain::record_merge_removal_in(
                    tx,
                    "ws",
                    &saved,
                    " world",
                    "removal",
                    Some(r#"[{"kind":"human"}]"#),
                    3,
                )
                .unwrap();
                journal_moment_append_in_tx(tx, "ws", "removal")
            })
            .unwrap();
    };
    record(&mut store);
    assert_eq!(
        exports(&store).len(),
        before,
        "the removal is not journaled"
    );
    let refused = store.write_with(&NoFaults, |tx| {
        crate::outbound::moment_append_payload_in_tx(tx, "ws", "removal")
    });
    assert!(refused.is_err(), "the outbound payload refuses the removal");
    let removals = store
        .read_with(|conn| dohc_engine_domain::merge_removals_in(conn, "ws"))
        .unwrap();
    assert_eq!(removals.len(), 1);
    assert_eq!(removals[0].quote, " world");
    assert!(removals[0].author_known);
    store
        .read_with(|conn| dohc_engine_domain::clear_capture_recovery_in(conn, "ws", "removal"))
        .unwrap();
    assert!(
        store
            .read_with(|conn| dohc_engine_domain::merge_removals_in(conn, "ws"))
            .unwrap()
            .is_empty()
    );
    store
        .write_with(&NoFaults, |tx| {
            journal_moment_append_in_tx(tx, "ws", "removal")
        })
        .unwrap();
    assert_eq!(
        exports(&store).len(),
        before,
        "a dismissed removal stays local"
    );
}

#[test]
fn an_owner_save_after_another_computer_saved_names_that_computer_file() {
    let key = DocKey::new("ws", "main", "doc").unwrap();
    let journal = |store: &mut EngineStore, id: &str| {
        store
            .write_with(&NoFaults, |tx| {
                crate::enrolment::journal_owner_save_in_tx(tx, &key, id)
            })
            .unwrap();
    };
    let saved = |n: char| format!("moment-ydoc-{}", n.to_string().repeat(64));
    let (_owner_scratch, _, mut first) = owner();
    write(&mut first, "doc", &saved('1'), "doc.md", "one", "ydoc", 10);
    journal(&mut first, &saved('1'));
    write(
        &mut first,
        "doc",
        &saved('2'),
        "doc.md",
        "one\ntwo",
        "ydoc",
        20,
    );
    journal(&mut first, &saved('2'));
    let (_peer_scratch, _, mut second) = open_store();
    seed_replication_version(&mut second, "main", "main");
    adopt_join_identity(
        &mut second,
        "ws",
        "second",
        "epoch-1",
        "stream-1",
        1,
        &NoFaults,
    )
    .unwrap();
    second
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO sync_relay_push_state VALUES ('ws','second',-1)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    hydrate(&first, &mut second);
    let sent = exports(&first);
    for op in &sent {
        apply(&mut second, op);
    }
    second
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE moments SET sync_record_only=1 WHERE moment_id=?1",
                [saved('2')],
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
    write(
        &mut second,
        "doc",
        &saved('3'),
        "doc.md",
        "one\ntwo\nthree",
        "ydoc",
        30,
    );
    journal(&mut second, &saved('3'));
    let next = exports(&second);
    assert_eq!(next.len(), 1);
    assert_eq!(
        next[0].payload["payloadBeforeBlobSha256"], sent[1].payload["payloadAfterBlobSha256"],
        "the save names the file the other computer sent last"
    );
}
