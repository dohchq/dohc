use super::*;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use dohc_engine_collab::{LeaseRegistry, Ydoc, reader_resolver};
use dohc_engine_domain::WriteText;
use dohc_engine_reader::Reader;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use yrs::{Map, ReadTxn, Transact, updates::decoder::Decode};

struct Fixture {
    db: PathBuf,
    supervisor: crate::WorkspaceSupervisor,
    actor: ActorHandle,
    key: DocKey,
    claim: String,
    source: String,
    scratch: ScratchDir,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_reader_source(false).await
    }

    async fn with_reader_source(keep_reader: bool) -> Self {
        let data: serde_json::Value = serde_json::from_str(include_str!(
            "../../../dohc-engine-collab/tests/reader-resolver.json"
        ))
        .unwrap();
        let source = data["source"].as_str().unwrap().to_owned();
        let wire = yrs::Doc::new();
        wire.transact_mut()
            .apply_update(
                yrs::Update::decode_v1(
                    &STANDARD
                        .decode(data["checkpoint"].as_str().unwrap())
                        .unwrap(),
                )
                .unwrap(),
            )
            .unwrap();
        wire.get_or_insert_map("meta")
            .remove(&mut wire.transact_mut(), "dohcLineageEpoch");
        let checkpoint = wire
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let key = DocKey::new("w", "main", "note").unwrap();
        let mut store = EngineStore::open(&db, 1).unwrap();
        VersionedTextStore::new(&mut store)
            .ensure_main_version("w", "main", 1, &NoFaults)
            .unwrap();
        VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "w".into(),
                    version_id: "main".into(),
                    object_id: "note".into(),
                    path: "note.md".into(),
                    text: source.clone(),
                    moment_id: "source".into(),
                    metadata_origin: "test".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        dohc_engine_collab::claim_base(
            &mut store,
            &key,
            ContentKind::Richdoc,
            &checkpoint,
            &NoFaults,
            3,
        )
        .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute("UPDATE ydoc_docs SET path='note.md'", [])
                    .map_err(StorageError::persist_public)
            })
            .unwrap();
        let original = dohc_engine_collab::load_persisted(&store, &key)
            .unwrap()
            .unwrap()
            .doc;
        let before = wire.transact().state_vector();
        if !keep_reader {
            wire.get_or_insert_map("meta")
                .remove(&mut wire.transact_mut(), "dohcMarkdownSourceReader");
        }
        let doc = Ydoc::wire();
        doc.apply(&original.encode_full_state()).unwrap();
        doc.apply(&wire.transact().encode_state_as_update_v1(&before))
            .unwrap();
        doc.richdoc_append_paragraph("Accepted text remains available");
        store
            .write_with(&NoFaults, |tx| {
                dohc_engine_collab::record_update_in_tx(
                    tx,
                    &key,
                    &doc.encode_full_state(),
                    None,
                    None,
                    4,
                )
            })
            .unwrap();
        let claim = dohc_engine_collab::read_marker(&store, &key)
            .unwrap()
            .unwrap()
            .lineage_claim_id
            .unwrap();
        drop(store);
        std::fs::write(scratch.path().join("note.md"), &source).unwrap();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 5).unwrap().actor;
        let config = super::super::reader_tests::fake_reader(&scratch, "witness-unsafe");
        actor
            .configure_reader_resolver(Arc::new(reader_resolver::ReaderResolver::new(Arc::new(
                Reader::new(Some(config)),
            ))))
            .await
            .unwrap();
        Self {
            scratch,
            db,
            supervisor,
            actor,
            key,
            claim,
            source,
        }
    }

    fn consent(&self) -> Arc<MarkdownConversionConsent> {
        Arc::new(MarkdownConversionConsent::new(
            self.key.clone(),
            "owner-session".into(),
            Some(self.claim.clone()),
            None,
            hex_sha256(self.source.as_bytes()),
            Some(hex_sha256(self.source.as_bytes())),
        ))
    }

    async fn settle(
        &self,
        queued: bool,
        consent: Option<Arc<MarkdownConversionConsent>>,
    ) -> Result<YdocSettleOutcome, RuntimeError> {
        if queued {
            self.actor
                .ydoc_settle_queued(
                    self.scratch.path().to_owned(),
                    self.key.clone(),
                    "note.md".into(),
                    ContentKind::Richdoc,
                    Some(self.claim.clone()),
                    Some(hex_sha256(self.source.as_bytes())),
                    "owner-session".into(),
                    Arc::new(()),
                    10,
                    Arc::new(NoFaults),
                    CancellationToken::new(),
                    None,
                    consent,
                )
                .await
        } else {
            self.actor
                .ydoc_settle(
                    self.scratch.path().to_owned(),
                    self.key.clone(),
                    "note.md".into(),
                    ContentKind::Richdoc,
                    Some(self.claim.clone()),
                    Some(hex_sha256(self.source.as_bytes())),
                    "owner-session".into(),
                    Arc::new(()),
                    10,
                    Arc::new(NoFaults),
                    CancellationToken::new(),
                    None,
                    consent,
                )
                .await
        }
    }

    async fn unchanged(&self) {
        let source = self.source.clone();
        let key = self.key.clone();
        self.actor
            .run(move |store, _| {
                assert_eq!(store.table_row_count("moments")?, 1);
                assert_eq!(store.table_row_count("materialization_jobs")?, 0);
                assert_eq!(store.table_row_count("live_device_settlements")?, 0);
                let snapshot = VersionedTextStore::new(store)
                    .read_text("w", "main", "note.md")?
                    .unwrap();
                assert_eq!(snapshot.text, source);
                let doc = dohc_engine_collab::load_persisted(store, &key)?
                    .unwrap()
                    .doc;
                assert!(
                    doc.project(ContentKind::Richdoc)?
                        .content
                        .contains("Accepted text remains available")
                );
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(
            std::fs::read_to_string(self.scratch.path().join("note.md")).unwrap(),
            self.source
        );
    }

    async fn adopt(&self) {
        let key = self.key.clone();
        let source_sha = hex_sha256(self.source.as_bytes());
        let source_length = self.source.len() as i64;
        let binding = dohc_engine_collab::live_object_binding::LiveObjectBinding {
            workspace_id: "w".into(),
            main_version_id: "main".into(),
            object_id: "note".into(),
            lineage_claim_id: self.claim.clone(),
            current_path: "note.md".into(),
            selector_paths: vec!["note.md".into()],
            restore_fence_generation: 0,
        };
        self.actor.run(move |store, _| {
            let marker = dohc_engine_collab::read_marker(store, &key)?.unwrap();
            store.write_with(&NoFaults, |tx| {
                tx.execute("INSERT INTO ydoc_owner_base_sources(workspace_id,version_id,object_id,lineage_claim_id,\
                    path,source_moment_id,source_blob_sha256,source_byte_length) VALUES ('w','main','note',?1,\
                    'note.md','source',?2,?3)", params![binding.lineage_claim_id,source_sha,source_length])
                    .map_err(StorageError::persist_public)?;
                tx.execute(
                "INSERT INTO live_owner_adoptions(relay_database_namespace,adoption_id,workspace_id,main_version_id,\
                 object_id,lineage_claim_id,binding_json,source_moment_id,source_digest,source_byte_length,\
                 baseline_moment_relay_sequence,baseline_registered_at_ms,evidence_digest,coverage_digest,\
                 covered_outbox_sequence,local_ydoc_sequence,terminal_cursor,terminal_receipt_json,host_coordinate_json,\
                 max_pending_bytes,max_pending_age_ms) VALUES ('relay','adoption','w','main','note',?1,?2,'source',?3,?4,\
                 0,0,?3,?3,0,?5,0,'null','{\"hostId\":\"host\",\"hostEpoch\":1,\"instanceId\":\"instance\",\"connectionId\":\"connection\"}',1000000,1000000)",
                params![binding.lineage_claim_id, serde_json::to_string(&binding).unwrap(), source_sha,
                    source_length, marker.head_update_seq]).map_err(StorageError::persist_public)?;
                tx.execute(dohc_engine_collab::live_update_application::owner_activations::ACTIVATE_ADOPTION,
                    rusqlite::params!["relay", "adoption", None::<String>]).map_err(StorageError::persist_public)?;
                dohc_engine_collab::live_update_application::initialize_adopted_history_for_test(tx, "relay", &binding)
                    .map_err(StorageError::persist_public)
            })?;
            Ok(())
        }).await.unwrap();
    }
}

#[tokio::test]
async fn markdown_hold_no_reader_session_and_queue_keep_durable_edits_until_consent() {
    for queued in [false, true] {
        let mut f = Fixture::new().await;
        f.supervisor.close(&f.db).unwrap();
        f.actor = f.supervisor.open(&f.db, 6).unwrap().actor;
        for _ in 0..2 {
            assert!(matches!(
                f.settle(queued, None).await,
                Err(RuntimeError::MarkdownWriteHeld { .. })
            ));
            f.unchanged().await;
        }
        f.supervisor.close(&f.db).unwrap();
        let store = EngineStore::open(&f.db, 20).unwrap();
        let owed = store
            .read_with(|conn| write_obligations::pending_in(conn, "w"))
            .unwrap();
        assert_eq!(owed.len(), 1);
        assert!(owed[0].held_checkpoint_sha256.is_some());
        assert_eq!(
            dohc_engine_sync::list_refusal_notices(&store, "w")
                .unwrap()
                .len(),
            1
        );
        drop(store);
        f.actor = f.supervisor.open(&f.db, 21).unwrap().actor;
        let grant = f.consent();
        assert!(
            f.settle(queued, Some(grant.clone()))
                .await
                .unwrap()
                .settled()
                .unwrap()
                .materialized
        );
        assert!(grant.is_consumed());
        f.supervisor.close(&f.db).unwrap();
    }
}

struct RecoveryRoot(PathBuf);
impl WorkspaceRootGuard for RecoveryRoot {
    fn validate(&self, root: &std::path::Path) -> Result<(), RuntimeError> {
        assert_eq!(root, self.0);
        assert!(root.is_dir());
        Ok(())
    }
}

#[tokio::test]
async fn markdown_hold_recovery_replays_a_row_stored_before_the_retry_had_a_type() {
    let mut f = Fixture::new().await;
    assert!(matches!(
        f.settle(false, None).await,
        Err(RuntimeError::MarkdownWriteHeld { .. })
    ));
    f.supervisor.close(&f.db).unwrap();
    f.actor = f.supervisor.open(&f.db, 20).unwrap().actor;
    let resolver = reader_resolver::ReaderResolver::new(Arc::new(Reader::new(Some(
        super::super::reader_tests::fake_reader(&f.scratch, "witness-unsafe"),
    ))));
    f.actor
        .configure_reader_resolver(Arc::new(resolver))
        .await
        .unwrap();
    let key = f.key.clone();
    f.actor
        .run(move |store, _| {
            let doc = dohc_engine_collab::load_persisted(store, &key)?
                .unwrap()
                .doc;
            let clear = doc.clear_markdown_source_witness();
            store.write_with(&NoFaults, |tx| {
                // A settle that waited on the reader stored its retry without `headUpdateSeq`.
                tx.execute(
                    "UPDATE markdown_write_obligations SET retry_inputs_json=?1",
                    [r#"{"expectedHeadSha256":null,"restoreGeneration":null,"useReader":true}"#],
                )
                .map_err(StorageError::persist_public)?;
                dohc_engine_collab::record_update_in_tx(tx, &key, &clear, None, None, 21)
            })?;
            Ok(())
        })
        .await
        .unwrap();
    let candidates = f
        .actor
        .markdown_recovery_candidates("w".into())
        .await
        .unwrap();
    assert_eq!(candidates.len(), 1);
    let owed = candidates[0].obligation.clone();
    assert_eq!(
        owed.settle_retry().unwrap(),
        SettleRetry {
            use_reader: true,
            ..SettleRetry::default()
        }
    );
    let root = f.scratch.path().to_owned();
    assert!(
        f.actor
            .recover_markdown_write(
                owed,
                root.clone(),
                Arc::new(RecoveryRoot(root.clone())),
                LeaseRegistry::new(),
                Arc::new(()),
                22,
                CancellationToken::new()
            )
            .await
            .unwrap()
    );
    let pending = f
        .actor
        .run(|store, _| Ok(store.read_with(|conn| write_obligations::pending_in(conn, "w"))?))
        .await
        .unwrap();
    assert!(pending.is_empty());
    let saved = std::fs::read_to_string(root.join("note.md")).unwrap();
    assert_eq!(saved.matches("Accepted text remains available").count(), 1);
    f.supervisor.close(&f.db).unwrap();
}

#[tokio::test]
async fn markdown_hold_absent_reader_snapshot_refuses_before_the_hold_and_keeps_consent_unused() {
    for unsafe_witness in [false, true] {
        let f = Fixture::with_reader_source(true).await;
        let mode = if unsafe_witness {
            "witness-unsafe"
        } else {
            "witness-safe"
        };
        f.actor
            .configure_reader_resolver(Arc::new(reader_resolver::ReaderResolver::new(Arc::new(
                Reader::new(Some(super::super::reader_tests::fake_reader(
                    &f.scratch, mode,
                ))),
            ))))
            .await
            .unwrap();
        f.actor
            .run(|store, _| {
                store.write_with(&NoFaults, |tx| {
                    tx.execute("DELETE FROM snapshots", [])
                        .map_err(StorageError::persist_public)
                })?;
                Ok(())
            })
            .await
            .unwrap();
        std::fs::remove_file(f.scratch.path().join("note.md")).unwrap();
        let grant = Arc::new(MarkdownConversionConsent::new(
            f.key.clone(),
            "owner-session".into(),
            Some(f.claim.clone()),
            None,
            hex_sha256(f.source.as_bytes()),
            None,
        ));
        assert!(matches!(
            f.actor
                .ydoc_settle(
                    f.scratch.path().to_owned(),
                    f.key.clone(),
                    "note.md".into(),
                    ContentKind::Richdoc,
                    Some(f.claim.clone()),
                    None,
                    "owner-session".into(),
                    Arc::new(()),
                    20,
                    Arc::new(NoFaults),
                    CancellationToken::new(),
                    None,
                    Some(grant.clone())
                )
                .await,
            Err(RuntimeError::Sync(
                dohc_engine_sync::SyncError::RetryableState {
                    reason: "dohc could not verify this file. Try again."
                }
            ))
        ));
        assert!(!grant.is_consumed());
        assert!(!f.scratch.path().join("note.md").exists());
        let key = f.key.clone();
        f.actor
            .run(move |store, _| {
                assert_eq!(store.table_row_count("snapshots")?, 0);
                assert_eq!(store.table_row_count("moments")?, 1);
                assert_eq!(store.table_row_count("materialization_jobs")?, 0);
                assert_eq!(store.table_row_count("live_device_settlements")?, 0);
                assert!(
                    store
                        .read_with(|conn| write_obligations::pending_in(conn, "w"))?
                        .is_empty()
                );
                let doc = dohc_engine_collab::load_persisted(store, &key)?
                    .unwrap()
                    .doc;
                assert!(
                    doc.project(ContentKind::Richdoc)?
                        .content
                        .contains("Accepted text remains available")
                );
                Ok(())
            })
            .await
            .unwrap();
        f.supervisor.close(&f.db).unwrap();
    }
}

#[tokio::test]
async fn markdown_hold_reopened_or_other_device_session_cannot_reuse_the_old_grant() {
    for session_id in ["reopened-owner", "other-device"] {
        let f = Fixture::new().await;
        let grant = f.consent();
        let modified = std::fs::metadata(f.scratch.path().join("note.md"))
            .unwrap()
            .modified()
            .unwrap();
        assert!(matches!(
            f.actor
                .ydoc_settle(
                    f.scratch.path().to_owned(),
                    f.key.clone(),
                    "note.md".into(),
                    ContentKind::Richdoc,
                    Some(f.claim.clone()),
                    Some(hex_sha256(f.source.as_bytes())),
                    session_id.into(),
                    Arc::new(()),
                    10,
                    Arc::new(NoFaults),
                    CancellationToken::new(),
                    None,
                    Some(grant.clone())
                )
                .await,
            Err(RuntimeError::MarkdownWriteHeld { .. })
        ));
        assert!(!grant.is_consumed());
        f.unchanged().await;
        assert_eq!(
            std::fs::metadata(f.scratch.path().join("note.md"))
                .unwrap()
                .modified()
                .unwrap(),
            modified
        );
        f.supervisor.close(&f.db).unwrap();
    }
}

impl Fixture {
    async fn held_action(
        &self,
        action: crate::actor::HeldChangeAction,
    ) -> Result<crate::actor::HeldChangeResult, RuntimeError> {
        self.held_action_as(action, r#"[{"kind":"human","humanId":"drop-owner"}]"#)
            .await
    }

    async fn held_action_as(
        &self,
        action: crate::actor::HeldChangeAction,
        author_json: &str,
    ) -> Result<crate::actor::HeldChangeResult, RuntimeError> {
        self.actor
            .held_note_change(
                self.key.clone(),
                "note.md".into(),
                self.scratch.path().to_owned(),
                action,
                Some(author_json.to_owned()),
                40,
            )
            .await
    }

    async fn hold_and_review(&self) -> crate::actor::HeldChangeResult {
        self.actor
            .run(|store, _| {
                dohc_engine_sync::create_claim_identity(
                    store,
                    "w",
                    "drop-owner",
                    "epoch",
                    "stream",
                    8,
                    &NoFaults,
                )?;
                Ok(())
            })
            .await
            .unwrap();
        assert!(matches!(
            self.settle(false, None).await,
            Err(RuntimeError::MarkdownWriteHeld { .. })
        ));
        self.held_action(crate::actor::HeldChangeAction::Review)
            .await
            .unwrap()
    }
}

#[tokio::test]
async fn held_drop_undo_survives_restart_and_refuses_a_later_edit() {
    use crate::actor::HeldChangeAction;
    let mut f = Fixture::new().await;
    let review = f.hold_and_review().await;
    let dropped = f
        .held_action(HeldChangeAction::Drop {
            token: review.token,
        })
        .await
        .unwrap();
    f.supervisor.close(&f.db).unwrap();
    f.actor = f.supervisor.open(&f.db, 50).unwrap().actor;
    assert!(
        f.held_action(HeldChangeAction::Undo {
            token: dropped.token.clone()
        })
        .await
        .unwrap()
        .held
    );
    let review = f.held_action(HeldChangeAction::Review).await.unwrap();
    let dropped = f
        .held_action(HeldChangeAction::Drop {
            token: review.token,
        })
        .await
        .unwrap();
    let key = f.key.clone();
    f.actor
        .run(move |store, _| {
            let doc = dohc_engine_collab::load_persisted(store, &key)?
                .unwrap()
                .doc;
            let delta = doc.richdoc_append_paragraph("Later work must survive a stale Undo");
            store.write_with(&NoFaults, |tx| {
                dohc_engine_collab::record_update_in_tx(tx, &key, &delta, None, None, 60)
            })?;
            Ok(())
        })
        .await
        .unwrap();
    assert!(
        f.held_action(HeldChangeAction::Undo {
            token: dropped.token
        })
        .await
        .is_err()
    );
    let key = f.key.clone();
    f.actor
        .run(move |store, _| {
            assert!(
                dohc_engine_collab::load_persisted(store, &key)?
                    .unwrap()
                    .doc
                    .project(ContentKind::Richdoc)?
                    .content
                    .contains("Later work must survive")
            );
            Ok(())
        })
        .await
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(f.scratch.path().join("note.md")).unwrap(),
        f.source
    );
    f.supervisor.close(&f.db).unwrap();
}

#[tokio::test]
async fn held_drop_does_not_bypass_the_adopted_owner_audit() {
    use crate::actor::HeldChangeAction;
    let f = Fixture::new().await;
    let review = f.hold_and_review().await;
    f.adopt().await;
    for action in [
        HeldChangeAction::Drop {
            token: review.token.clone(),
        },
        HeldChangeAction::Undo {
            token: review.token,
        },
    ] {
        assert!(matches!(
            f.held_action(action).await,
            Err(RuntimeError::Domain(DomainError::InvalidInput {
                reason: "held-change-shared-owner"
            }))
        ));
    }
    f.unchanged().await;
    f.supervisor.close(&f.db).unwrap();
}
