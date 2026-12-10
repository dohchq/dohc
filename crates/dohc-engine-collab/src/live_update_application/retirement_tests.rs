fn applied_deliveries(f: &Fixture) -> Vec<String> {
    f.store
        .read_with(|conn| {
            conn.prepare(
                "SELECT delivery_id FROM live_device_update_applications ORDER BY journal_cursor",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap()
}

fn quarantine_state(f: &Fixture, outbox: &str) -> (String, i64) {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT state,(SELECT COUNT(*) FROM owner_ydoc_outbox_refusals r WHERE r.outbox_id=o.outbox_id)
                 FROM owner_ydoc_outboxes o WHERE outbox_id=?1",
                [outbox],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
        })
        .unwrap()
}

fn entry_update(f: &Fixture, delivery: &str) -> Vec<u8> {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT b.bytes FROM owner_ydoc_outbox_entries e JOIN binary_blobs b
                   ON b.sha256=COALESCE(e.update_blob_digest,e.terminal_blob_digest,e.update_digest)
                 WHERE e.delivery_id=?1",
                [delivery],
                |r| r.get(0),
            )
        })
        .unwrap()
}

fn retirement_scope() -> RetirementScope<'static> {
    RetirementScope {
        namespace: "namespace",
        workspace_id: "workspace",
        max_deliveries: 8,
        max_applications: 8,
    }
}

fn retirement_key(f: &Fixture, through: i64) -> RetirementKey {
    RetirementKey {
        object_id: "object".into(),
        lineage_claim_id: f.binding.lineage_claim_id.clone(),
        activation_id: f.cut.adoption_id.clone(),
        restore_fence_generation: f.binding.restore_fence_generation,
        accepted_through: through,
    }
}

fn reconcile(
    f: &mut Fixture,
    through: i64,
    after: Option<&LiveUpdateReceipt>,
    journal: Option<&JournalEvidence>,
) -> Result<Reconciliation, ApplicationError> {
    let key = retirement_key(f, through);
    reconcile_activation(&mut f.store, &retirement_scope(), &key, after, journal, &NoFaults)
}

type EntryState = (
    String,
    bool,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

fn native_entries(f: &Fixture) -> Vec<EntryState> {
    f.store
        .read_with(|conn| {
            conn.prepare(
                "SELECT delivery_id,pending,accepted_receipt_json,update_blob_digest,terminal_blob_digest,terminal_reason
                 FROM owner_ydoc_outbox_entries WHERE native_source_json IS NOT NULL ORDER BY sequence",
            )?
            .query_map([], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap()
}

fn pending_bytes(f: &Fixture) -> i64 {
    f.store
        .read_with(|conn| conn.query_row("SELECT sum(pending_bytes) FROM owner_ydoc_outboxes", [], |r| r.get(0)))
        .unwrap()
}

fn write(f: &mut Fixture, sql: &str) {
    f.store
        .write_with(&NoFaults, |tx| tx.execute_batch(sql).map_err(write_sql))
        .unwrap();
}

fn receipt_of(delivery: &str, digest: &str, cursor: i64) -> LiveUpdateReceipt {
    LiveUpdateReceipt {
        delivery_id: delivery.into(),
        update_digest: digest.into(),
        journal_cursor: cursor,
        accepting_host_epoch: 1,
    }
}

fn acknowledge_entry(f: &mut Fixture, receipt: &LiveUpdateReceipt) {
    let outbox: String = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT outbox_id FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                [&receipt.delivery_id],
                |r| r.get(0),
            )
        })
        .unwrap();
    owner_outbox::acknowledge(
        &mut f.store,
        "workspace",
        &outbox,
        &[owner_outbox::OwnerDeliveryReceipt {
            delivery_id: receipt.delivery_id.clone(),
            update_digest: receipt.update_digest.clone(),
            journal_cursor: receipt.journal_cursor,
            accepting_host_epoch: receipt.accepting_host_epoch,
        }],
    )
    .unwrap();
}

fn apply_event(f: &mut Fixture, event: AdmittedLiveUpdate) -> Result<ApplicationResult, ApplicationError> {
    apply_committed(
        &mut f.store,
        &mut WriterDocCache::new(),
        &f.handle,
        event,
        &NoFaults,
        100_000_000,
        |_, _, _, _| Ok(()),
    )
}

fn full_state(f: &Fixture) -> Vec<u8> {
    full_state_of(f, &f.key)
}

fn full_state_of(f: &Fixture, key: &DocKey) -> Vec<u8> {
    f.store
        .read_with(|conn| durable::load_doc_in(conn, key))
        .unwrap()
        .encode_full_state()
}

fn pending_seed_delivery(f: &Fixture) -> String {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT delivery_id FROM owner_ydoc_outbox_entries WHERE pending=1 AND json_extract(native_source_json,'$.origin.kind')='adoptionSeed'",
                [],
                |r| r.get(0),
            )
        })
        .unwrap()
}

fn device_seeded() -> (Fixture, String, Vec<u8>) {
    let mut f = Fixture::new();
    f.local_edit_before_adoption();
    let full = full_state(&f);
    f.adopt().unwrap();
    let seed = pending_seed_delivery(&f);
    (f, seed, full)
}

fn imported_source(f: &Fixture, full: &[u8]) -> ImportedOwnerSource {
    ImportedOwnerSource {
        version: 1,
        reader_source: false,
        relay_database_namespace: "namespace".into(),
        workspace_id: "workspace".into(),
        main_version_id: "main".into(),
        object_id: "object".into(),
        lineage_claim_id: f.binding.lineage_claim_id.clone(),
        current_path: "owner.md".into(),
        replication_epoch: "epoch".into(),
        stream_identity: "stream".into(),
        committed_cursor: 9,
        base_origin_id: "remote".into(),
        base_origin_seq: 7,
        base_relay_seq: Some(9),
        source_moment_id: f.cut.source_moment_id.clone(),
        source_digest: f.cut.source_digest.clone(),
        source_byte_length: f.cut.source_byte_length,
        native_head_sequence: f.cut.expected_local_sequence,
        full_state_digest: hex_sha256(full),
        full_state_byte_length: full.len(),
        predecessor_activation_id: None,
    }
}

fn seeded() -> (Fixture, String, Vec<u8>) {
    let mut f = imported_fixture();
    f.local_edit_before_adoption();
    let full = full_state(&f);
    let source = imported_source(&f, &full);
    let descriptor = serde_json::to_string(&source).unwrap();
    f.cut.adoption_id = format!("ordinary-activation-{}", hex_sha256(descriptor.as_bytes()));
    f.store
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::put_binary_blob(tx, &full)?;
            tx.execute(
                "INSERT INTO ydoc_owner_activation_sources VALUES (?1,'namespace','workspace','main','object',?2,?3,?4,?5,?6)",
                params![f.cut.adoption_id, f.binding.lineage_claim_id, source.source_moment_id,
                    source.source_digest, source.full_state_digest, descriptor],
            )
            .map_err(write_sql)?;
            Ok::<_, ApplicationError>(())
        })
        .unwrap();
    f.adopt().unwrap();
    let seed = pending_seed_delivery(&f);
    (f, seed, full)
}

fn retain_captured(f: &mut Fixture) {
    let source = imported_source(f, &f.cut.baseline_bytes);
    let descriptor = serde_json::to_string(&source).unwrap();
    f.store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO ydoc_owner_activation_sources VALUES ('captured','namespace','workspace','main','object',?1,?2,?3,?4,?5)",
                params![source.lineage_claim_id, source.source_moment_id, source.source_digest,
                    source.full_state_digest, descriptor],
            )
            .map_err(write_sql)
        })
        .unwrap();
}

fn remote_event(f: &mut Fixture, cursor: i64) -> AdmittedLiveUpdate {
    let bytes = f
        .doc
        .richdoc_append_paragraph(&format!("Remote paragraph {cursor}"));
    native_tail_event(f, bytes, format!("remote-{cursor}"), cursor)
}

#[test]
fn a_receipt_acknowledged_before_receipts_were_kept_is_recovered_or_refused() {
    let mut f = Fixture::new();
    f.adopt().unwrap();
    let entry = native_tail_edit(&mut f, "# Applied\n", 11);
    native_tail_apply(&mut f, entry.update.clone(), entry.delivery_id.clone(), 3);
    let receipt = receipt_of(&entry.delivery_id, &entry.update_digest, 3);
    acknowledge_entry(&mut f, &receipt);
    write(&mut f, "UPDATE owner_ydoc_outbox_entries SET accepted_receipt_json=NULL");
    assert!(matches!(
        reconcile(&mut f, 10, None, None).unwrap(),
        Reconciliation::Reconciled { .. }
    ));
    assert_eq!(native_entries(&f)[0].2, Some(serde_json::to_string(&receipt).unwrap()));

    let mut f = Fixture::new();
    f.adopt().unwrap();
    let entry = native_tail_edit(&mut f, "# Unapplied\n", 11);
    let receipt = receipt_of(&entry.delivery_id, &entry.update_digest, 3);
    acknowledge_entry(&mut f, &receipt);
    write(&mut f, "UPDATE owner_ydoc_outbox_entries SET accepted_receipt_json=NULL");
    assert_eq!(
        reconcile(&mut f, 10, None, None).unwrap(),
        Reconciliation::PendingDelivery(vec![entry.delivery_id.clone()]),
        "a cleared entry alone proves nothing"
    );
    let before = native_entries(&f);
    for evidence in [
        JournalEvidence { receipts: vec![receipt_of(&entry.delivery_id, &"f".repeat(64), 3)], absent: vec![] },
        JournalEvidence { receipts: vec![], absent: vec![entry.delivery_id.clone()] },
        JournalEvidence { receipts: vec![receipt_of(&entry.delivery_id, &entry.update_digest, 11)], absent: vec![] },
    ] {
        assert!(reconcile(&mut f, 10, None, Some(&evidence)).is_err(), "{evidence:?}");
        assert_eq!(native_entries(&f), before);
    }
    let evidence = JournalEvidence { receipts: vec![receipt.clone()], absent: vec![] };
    assert!(matches!(
        reconcile(&mut f, 10, None, Some(&evidence)).unwrap(),
        Reconciliation::Reconciled { .. }
    ));
    assert_eq!(native_entries(&f)[0].2, Some(serde_json::to_string(&receipt).unwrap()));
}

fn outbox_of(f: &Fixture, delivery: &str) -> String {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT outbox_id FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                [delivery],
                |r| r.get(0),
            )
        })
        .unwrap()
}

fn refuse_head(f: &mut Fixture, delivery: &str, reason: &str) -> String {
    let outbox = outbox_of(f, delivery);
    owner_outbox::record_refusal(
        &mut f.store,
        "workspace",
        owner_outbox::OwnerOutboxQuarantineInput {
            outbox_id: outbox.clone(),
            reason: reason.into(),
            observed_binding: None,
        },
        owner_outbox::OwnerOutboxRefusal {
            delivery_id: delivery.into(),
            key: format!("refusal-{delivery}"),
        },
        5,
    )
    .unwrap();
    outbox
}

/// A refused seed with work applied after it may still have reached a
/// collaborator, so retirement holds without abandoning it or failing.
#[test]
fn a_refused_seed_with_later_applied_work_holds_its_retirement() {
    let (mut f, seed, _) = device_seeded();
    refuse_head(&mut f, &seed, "delivery-conflict");
    let event = remote_event(&mut f, 1);
    assert!(matches!(
        apply_event(&mut f, event).unwrap(),
        ApplicationResult::Applied(..)
    ));
    let before = (native_entries(&f), pending_bytes(&f));
    let absent = JournalEvidence {
        receipts: vec![],
        absent: vec![seed.clone()],
    };
    assert_eq!(
        reconcile(&mut f, 10, None, Some(&absent)).unwrap(),
        Reconciliation::SeedQuarantined(vec![seed])
    );
    assert_eq!((native_entries(&f), pending_bytes(&f)), before);
}

fn other_document(f: &mut Fixture) -> LiveObjectBinding {
    let fixture: Value =
        serde_json::from_str(include_str!("../../tests/owner-source/owner-source-seed.json"))
            .unwrap();
    let bytes: Vec<u8> = serde_json::from_value(fixture["bytes"].clone()).unwrap();
    VersionedTextStore::new(&mut f.store)
        .write_text(
            &WriteText {
                workspace_id: "workspace".into(),
                version_id: "main".into(),
                object_id: "other".into(),
                path: "other.md".into(),
                text: fixture["markdown"].as_str().unwrap().to_owned(),
                moment_id: "other-original".into(),
                metadata_origin: "user".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 1,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    let other = DocKey::new("workspace", "main", "other").unwrap();
    durable::claim_base(&mut f.store, &other, ContentKind::Richdoc, &bytes, &NoFaults, 2).unwrap();
    LiveObjectBinding {
        object_id: "other".into(),
        current_path: "other.md".into(),
        selector_paths: vec!["other.md".into()],
        ..f.binding.clone()
    }
}

#[test]
fn retiring_an_activation_ends_only_its_own_registrations_and_cache_entry() {
    let mut f = Fixture::new();
    f.adopt().unwrap();
    let coordinate = ApplicationHostCoordinate {
        host_id: "host".into(),
        host_epoch: 1,
        instance_id: "instance".into(),
        connection_id: "connection".into(),
    };
    let other_binding = other_document(&mut f);
    let other = DocKey::new("workspace", "main", "other").unwrap();
    let other_handle = f
        ._owner
        .register(&mut f.store, "namespace".into(), coordinate.clone(), other_binding)
        .unwrap();
    assert_eq!(other_handle.activation_id(), None);
    let mut cache = WriterDocCache::new();
    for key in [f.key.clone(), other.clone()] {
        let doc = Ydoc::wire();
        doc.apply(&full_state_of(&f, &key)).unwrap();
        doc.rewrite_content_to_markdown(ContentKind::Richdoc, "cached").unwrap();
        crate::record_local_update(
            &mut f.store,
            &mut cache,
            &key,
            &doc.encode_full_state(),
            crate::LocalAppend::default(),
            &NoFaults,
            4,
            |_, _, _| Ok(()),
        )
        .unwrap();
    }
    assert!(cache.contains_for_test(&f.key) && cache.contains_for_test(&other));
    let binding_row = |f: &Fixture| -> (i64, Option<String>) {
        f.store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT available,activation_id FROM live_device_application_bindings WHERE object_id='object'",
                    [],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
            })
            .unwrap()
    };
    let before = binding_row(&f);
    let key = f.key.clone();
    f._owner.retire_activation(&mut cache, "namespace", &coordinate, &key, "adoption");
    assert!(!cache.contains_for_test(&f.key), "its document's entry goes");
    assert!(cache.contains_for_test(&other), "another document's entry stays");
    let live: Vec<(String, bool)> = f
        ._owner
        .current
        .iter()
        .map(|current| {
            let held = current.lock().unwrap();
            (held.binding.object_id.clone(), held.live)
        })
        .collect();
    assert_eq!(live, [("other".to_owned(), true)]);
    assert!(f._owner.retired_activations().contains("adoption"));
    assert_eq!(binding_row(&f), before, "its binding stays");
    let event = remote_event(&mut f, 2);
    assert!(matches!(
        apply_event(&mut f, event).unwrap(),
        ApplicationResult::Pending(ApplicationPending::ApplicabilityUnavailable)
    ));
    let binding = f.binding.clone();
    for named in [None, Some("adoption".to_owned())] {
        let result = match named {
            None => f._owner.register(&mut f.store, "namespace".into(), coordinate.clone(), binding.clone()),
            Some(id) => f._owner.register_activation(&mut f.store, "namespace".into(), coordinate.clone(), binding.clone(), id),
        };
        assert!(matches!(result, Err(ApplicationError::Conflict)));
    }
    assert!(matches!(
        validate_registration_activation(&f.store, "namespace", &binding, None, &f._owner.retired_activations()),
        Err(ApplicationError::Conflict)
    ));
    assert_eq!(f._owner.current.len(), 1);
    assert_eq!(binding_row(&f), before);
}

#[test]
fn a_seed_missing_any_condition_is_not_abandoned() {
    let damage: [(&str, &str); 12] = [
        ("not a seed", ""),
        ("source activation", ""),
        (
            "document",
            "UPDATE owner_ydoc_outbox_entries SET native_source_json=json_set(native_source_json,'$.binding.objectId','other')",
        ),
        (
            "append identity",
            "UPDATE owner_ydoc_outbox_entries SET append_key='owner-adoption:'||update_digest",
        ),
        (
            "receipt",
            "UPDATE owner_ydoc_outbox_entries SET accepted_receipt_json=json_object('deliveryId',delivery_id,
                'updateDigest',update_digest,'journalCursor',1,'acceptingHostEpoch',1)",
        ),
        (
            "adopted sequence",
            "UPDATE live_owner_activations SET local_ydoc_sequence=local_ydoc_sequence+1",
        ),
        ("retained source", "DELETE FROM ydoc_owner_activation_sources"),
        (
            "captured digest",
            "UPDATE ydoc_owner_activation_sources SET full_state_digest=lineage_claim_id",
        ),
        (
            "local sequence",
            "UPDATE ydoc_owner_activation_sources SET descriptor_json=json_set(descriptor_json,'$.nativeHeadSequence',99)",
        ),
        ("accepted history", ""),
        ("application", ""),
        ("later application", ""),
    ];
    for (condition, sql) in damage {
        let (mut f, seed, full) = seeded();
        match condition {
            "not a seed" | "source activation" => {
                let json: String = f
                    .store
                    .read_with(|conn| {
                        conn.query_row(
                            "SELECT native_source_json FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                            [&seed],
                            |r| r.get(0),
                        )
                    })
                    .unwrap();
                let mut source: owner_outbox::OwnerOutboxNativeSource =
                    serde_json::from_str(&json).unwrap();
                let key = if condition == "not a seed" {
                    source.origin = owner_outbox::OwnerOutboxNativeOrigin::NativeUpdate {
                        actor_origin_id: None,
                        actor_kind: None,
                        on_behalf_of: None,
                        chain_depth: None,
                        recorded_at_ms: 1,
                        agent_run_id: None,
                    };
                    format!("adopted-local:{}", hex_sha256(&serde_json::to_vec(&source).unwrap()))
                } else {
                    source.adoption_id = "other".into();
                    format!(
                        "owner-adoption:{}",
                        hex_sha256(&serde_json::to_vec(&(&source.adoption_id, source.native_sequence,
                            &source.update_digest)).unwrap())
                    )
                };
                f.store
                    .write_with(&NoFaults, |tx| {
                        tx.execute(
                            "UPDATE owner_ydoc_outbox_entries SET native_source_json=?1,append_key=?2 WHERE delivery_id=?3",
                            params![serde_json::to_string(&source).unwrap(), key, seed],
                        )
                        .map_err(write_sql)
                    })
                    .unwrap();
            }
            "accepted history" | "application" => {
                let event = native_tail_event(&f, full, seed.clone(), 1);
                apply_event(&mut f, event).unwrap();
                // Each keeps only its own evidence. The application sits at
                // the cut, so only its delivery names it.
                write(&mut f, if condition == "application" {
                    "DELETE FROM live_accepted_updates; UPDATE live_owner_activations SET terminal_cursor=1"
                } else {
                    "DELETE FROM live_device_application_first_seen; DELETE FROM live_device_update_applications"
                });
            }
            "later application" => {
                write(&mut f, "UPDATE owner_ydoc_outbox_entries SET pending=0,update_blob_digest=NULL");
                let event = remote_event(&mut f, 2);
                apply_event(&mut f, event).unwrap();
                write(&mut f, "UPDATE owner_ydoc_outbox_entries SET pending=1,update_blob_digest=update_digest");
            }
            _ => {
                f.store
                    .write_with(&NoFaults, |tx| {
                        tx.execute_batch("PRAGMA defer_foreign_keys=ON").map_err(write_sql)?;
                        tx.execute_batch(sql).map_err(write_sql)
                    })
                    .unwrap();
            }
        }
        let before = (native_entries(&f), pending_bytes(&f));
        let absent = JournalEvidence { receipts: vec![], absent: vec![seed.clone()] };
        let result = reconcile(&mut f, 10, None, Some(&absent));
        if condition == "source activation" {
            // Another activation's entry is not this retirement's to judge.
            assert!(result.is_ok(), "{condition}");
        } else {
            assert!(result.is_err(), "{condition}");
        }
        assert_eq!((native_entries(&f), pending_bytes(&f)), before, "{condition}");
    }
}

fn never_adopted() -> Fixture {
    let mut f = Fixture::new();
    f.cut.adoption_id = "captured".into();
    retain_captured(&mut f);
    f
}

fn retirement_host() -> ApplicationHostCoordinate {
    ApplicationHostCoordinate {
        host_id: "host".into(),
        host_epoch: 1,
        instance_id: "instance".into(),
        connection_id: "connection".into(),
    }
}

/// The document as a hosted replica holds it: in its scope or departed
/// from it, and parked or not. It parks only with an empty interval, so a
/// settlement took in what its interval named first.
fn host_document(f: &mut Fixture, departed: bool, parked: bool) {
    if parked {
        settle_accepted_prefix(f);
    }
    let sql = format!(
        "INSERT OR IGNORE INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms)
           VALUES ('workspace','origin','epoch','stream',0);
         INSERT OR IGNORE INTO hosted_replicas(workspace_id,scope_generation,created_at_ms) VALUES ('workspace',1,0);
         INSERT OR REPLACE INTO hosted_documents(workspace_id,object_id,path,state,scope_generation)
           VALUES ('workspace','object','owner.md','{}',{})",
        if parked { "parked" } else { "ready" },
        if departed { 0 } else { 1 }
    );
    write(f, &sql);
}

fn release_through(f: &mut Fixture, through: i64) -> Result<Release, ApplicationError> {
    let key = retirement_key(f, through);
    release_activation(
        &mut f.store,
        &mut WriterDocCache::new(),
        &retirement_scope(),
        &key,
        &retirement_host(),
        30,
        &NoFaults,
    )
}

fn retirement_settle(
    f: &mut Fixture,
    through: i64,
    terminal: Option<LiveUpdateReceipt>,
) -> Result<LiveSettlementResult, ApplicationError> {
    retirement_settle_as(f, through, terminal, "retired")
}

fn retirement_settle_as(
    f: &mut Fixture,
    through: i64,
    terminal: Option<LiveUpdateReceipt>,
    moment: &str,
) -> Result<LiveSettlementResult, ApplicationError> {
    let key = retirement_key(f, through);
    let doc_key = f.key.clone();
    with_retirement_settlement(
        &mut f.store,
        &retirement_scope(),
        &key,
        &retirement_host(),
        terminal,
        128,
        NativeHistoryReconstruction {
            working_reserve_bytes: 8 * 1024 * 1024,
        },
        |store, audit| record_projection(store, audit, &doc_key, moment),
    )
}

fn settle_as(
    f: &mut Fixture,
    terminal: Option<LiveUpdateReceipt>,
    moment: &str,
) -> Result<LiveSettlementResult, ApplicationError> {
    let doc_key = f.key.clone();
    with_settlement(
        &mut f.store,
        &f.handle,
        terminal,
        128,
        NativeHistoryReconstruction {
            working_reserve_bytes: 8 * 1024 * 1024,
        },
        |store, audit| record_projection(store, audit, &doc_key, moment),
    )
}

fn record_projection(
    store: &mut EngineStore,
    audit: &LiveSettlementAudit,
    doc_key: &DocKey,
    moment: &str,
) -> Result<LiveSettlementResult, ApplicationError> {
    let (text, vector) = match audit.accepted_prefix() {
        Some(doc) => (
            doc.project(ContentKind::Richdoc)?.content,
            hex_sha256(&doc.encode_state_vector()),
        ),
        None => {
            let doc = store.read_with(|conn| durable::load_doc_in(conn, doc_key))?;
            (
                doc.project(ContentKind::Richdoc)?.content,
                hex_sha256(&doc.encode_state_vector()),
            )
        }
    };
    record_text(store, audit, moment, &text, &vector)
}

/// Write `text` as the settled file and record the settlement as `moment`,
/// with `vector` the state vector digest of the document it projects. As the
/// host's settlement does, it takes in the interval.
fn record_text(
    store: &mut EngineStore,
    audit: &LiveSettlementAudit,
    moment: &str,
    text: &str,
    vector: &str,
) -> Result<LiveSettlementResult, ApplicationError> {
    let key = DocKey::new("workspace", "main", "object")?;
    let result = store.write_with(&NoFaults, |tx| -> Result<_, ApplicationError> {
        let written = dohc_engine_domain::write_projected_text_in_tx(
            tx,
            dohc_engine_domain::ProjectedWriteText {
                workspace_id: "workspace",
                version_id: "main",
                object_id: "object",
                path: std::borrow::Cow::Borrowed("owner.md"),
                text: std::borrow::Cow::Borrowed(text),
                moment_id: moment,
                metadata_origin: "ydoc",
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 30,
                request_id: None,
            },
        )
        .map_err(|_| ApplicationError::Corrupt)?;
        tx.execute(
            "UPDATE ydoc_docs SET last_settled_sha=?1 WHERE object_id='object'",
            [&written.snapshot.blob_sha256],
        )
        .map_err(write_sql)?;
        crate::author_coverage::advance_moment_in(
            tx,
            &key,
            moment,
            audit.accepted_prefix().is_some(),
        )?;
        let id = audit.record_in_tx(tx, moment, &written.snapshot.blob_sha256, vector, 30)?;
        Ok(audit.result(Some(id), moment.into(), written.snapshot.blob_sha256, false))
    })?;
    let TxnOutcome::Committed(result) = result else {
        return Err(ApplicationError::Interrupted);
    };
    Ok(result)
}

fn rows(f: &Fixture, tables: &[&str]) -> Vec<String> {
    f.store
        .read_with(|conn| {
            let mut rows = Vec::new();
            for table in tables {
                let mut statement = conn.prepare(&format!("SELECT * FROM {table} ORDER BY 1"))?;
                let columns = statement.column_count();
                let mut query = statement.query([])?;
                while let Some(row) = query.next()? {
                    let values = (0..columns)
                        .map(|column| row.get::<_, rusqlite::types::Value>(column))
                        .collect::<Result<Vec<_>, _>>()?;
                    rows.push(format!("{table} {values:?}"));
                }
            }
            Ok::<_, rusqlite::Error>(rows)
        })
        .unwrap()
}

const RELEASE_KEEPS: [&str; 11] = [
    "live_owner_adoptions",
    "ydoc_owner_activation_sources",
    "live_device_update_applications",
    "live_accepted_updates",
    "live_accepted_checkpoints",
    "live_device_settlements",
    "live_restore_fences",
    "ydoc_deferred_updates",
    "owner_ydoc_outboxes",
    "owner_ydoc_outbox_entries",
    "moments",
];

const RELEASE_WRITES: [&str; 13] = [
    "live_owner_activations",
    "live_device_application_bindings",
    "live_owner_adoptions",
    "ydoc_owner_activation_sources",
    "live_device_update_applications",
    "live_accepted_updates",
    "live_accepted_checkpoints",
    "live_device_settlements",
    "live_restore_fences",
    "ydoc_deferred_updates",
    "owner_ydoc_outboxes",
    "owner_ydoc_outbox_entries",
    "moments",
];

fn covered_and_carried() -> (Fixture, LiveUpdateReceipt, LiveUpdateReceipt, i64) {
    let mut f = Fixture::new();
    f.adopt().unwrap();
    let covered = native_tail_edit(&mut f, "# Covered\n", 11);
    native_tail_apply(&mut f, covered.update.clone(), covered.delivery_id.clone(), 3);
    let covered = receipt_of(&covered.delivery_id, &covered.update_digest, 3);
    acknowledge_entry(&mut f, &covered);
    let carried_entry = native_tail_edit(&mut f, "# Carried\n", 12);
    let carried = receipt_of(&carried_entry.delivery_id, &carried_entry.update_digest, 5);
    acknowledge_entry(&mut f, &carried);
    let sequence: i64 = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT json_extract(native_source_json,'$.nativeSequence') FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                [&carried.delivery_id],
                |r| r.get(0),
            )
        })
        .unwrap();
    retain_captured(&mut f);
    write(
        &mut f,
        "INSERT INTO ydoc_deferred_updates(workspace_id,version_id,object_id,origin_id,origin_seq,recorded_at_ms)
           VALUES ('workspace','main','object','remote-origin',1,5)",
    );
    (f, covered, carried, sequence)
}

#[test]
fn an_adopted_activation_releases_once_parked_and_reconciled() {
    let (mut f, covered, carried, sequence) = covered_and_carried();
    host_document(&mut f, false, false);
    let before = rows(&f, &RELEASE_WRITES);
    assert!(matches!(release_through(&mut f, 10), Err(ApplicationError::Conflict)), "still in the scope");
    host_document(&mut f, true, false);
    assert_eq!(release_through(&mut f, 10).unwrap(), Release::Pending(ReleasePending::Parking));
    assert_eq!(rows(&f, &RELEASE_WRITES), before);
    host_document(&mut f, true, true);
    assert_eq!(
        release_through(&mut f, 10).unwrap(),
        Release::Pending(ReleasePending::Reconciliation),
        "its application at 3 is not settled"
    );
    assert!(matches!(
        retirement_settle(&mut f, 10, Some(carried.clone())),
        Err(ApplicationError::InvalidInput(_))
    ), "only the latest application is its terminal");
    let settled = retirement_settle(&mut f, 10, Some(covered.clone())).unwrap();
    assert_eq!((settled.previous_cursor, settled.terminal_cursor), (0, 3));
    let text: String = f
        .store
        .read_with(|conn| conn.query_row("SELECT b.text FROM moments m JOIN blobs b ON b.sha256=m.after_blob_sha256 WHERE m.moment_id='retired'", [], |r| r.get(0)))
        .unwrap();
    assert!(text.contains("Covered") && !text.contains("Carried"), "{text}");
    let kept = rows(&f, &RELEASE_KEEPS);
    let Release::Released { replayed: false, boundary: Some(boundary) } = release_through(&mut f, 10).unwrap() else {
        panic!("released");
    };
    assert_eq!(boundary.terminal_receipt.as_ref(), Some(&covered));
    assert_eq!(boundary.event_count, 1);
    let stored: (i64, i64, String, String) = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT released_restore_generation,released_accepted_cursor,released_boundary_json,carried_manifest_json
                 FROM live_owner_activations WHERE activation_id='adoption' AND released_at_ms=30",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
            )
        })
        .unwrap();
    assert_eq!((stored.0, stored.1), (0, 10));
    assert_eq!(serde_json::from_str::<RetainedPrefixBody>(&stored.2).unwrap(), boundary);
    assert_eq!(
        serde_json::from_str::<Vec<CarriedDelivery>>(&stored.3).unwrap(),
        vec![CarriedDelivery { receipt: carried, native_sequence: sequence }]
    );
    assert_eq!(f.store.table_row_count("live_device_application_bindings").unwrap(), 0);
    assert_eq!(rows(&f, &RELEASE_KEEPS), kept, "sources, history, settlements and input stay");
    assert!(!f
        .store
        .read_with(|conn| settlement_pending(conn, "namespace", &f.key, &f.binding.lineage_claim_id, None))
        .unwrap());
    assert_eq!(f.store.read_with(|conn| park_pending(conn, "workspace", "object")).unwrap(), None);
    let released = rows(&f, &RELEASE_WRITES);
    assert_eq!(
        release_through(&mut f, 10).unwrap(),
        Release::Released { replayed: true, boundary: Some(boundary) }
    );
    let Reconciliation::Reconciled { adoption, applications, has_more_applications: false, settle: false } =
        reconcile(&mut f, 10, None, None).unwrap()
    else {
        panic!("a released reconciliation replays");
    };
    assert!(adoption.is_some());
    assert_eq!(applications.iter().map(|ack| ack.journal_cursor).collect::<Vec<_>>(), [3]);
    assert_eq!(rows(&f, &RELEASE_WRITES), released);
}

fn begin(f: &mut Fixture, through: i64) -> Result<RetirementTarget, ApplicationError> {
    let key = retirement_key(f, through);
    begin_retirement(&mut f.store, &retirement_scope(), &key, false, &NoFaults)
}

fn intents(f: &Fixture) -> Vec<(String, i64)> {
    f.store
        .read_with(|conn| {
            conn.prepare("SELECT activation_id,restore_fence_generation FROM live_owner_retirements ORDER BY 1")?
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap()
}

#[test]
fn a_released_activation_never_regains_live_authority() {
    for adopted in [true, false] {
        let mut f = if adopted {
            let mut f = Fixture::new();
            f.adopt().unwrap();
            f
        } else {
            never_adopted()
        };
        host_document(&mut f, true, true);
        assert!(matches!(release_through(&mut f, 10).unwrap(), Release::Released { .. }), "adopted={adopted}");
        host_document(&mut f, true, false);
        drop(f.store);
        f.store = EngineStore::open(&f._scratch.join("engine.db"), 31).unwrap();
        let mut owner = ApplicationOwner::new("workspace".into()).unwrap();
        let id = f.cut.adoption_id.clone();
        assert!(matches!(
            owner.register_activation(&mut f.store, "namespace".into(), retirement_host(), f.binding.clone(), id),
            Err(ApplicationError::Conflict)
        ), "adopted={adopted}");
        let unnamed = owner.register(&mut f.store, "namespace".into(), retirement_host(), f.binding.clone());
        if adopted {
            assert!(matches!(unnamed, Err(ApplicationError::Conflict)));
            assert_eq!(f.store.table_row_count("live_device_application_bindings").unwrap(), 0);
        } else {
            assert_eq!(unnamed.unwrap().activation_id(), None);
        }
    }
}

#[test]
fn a_retiring_activation_never_serves_again_after_a_restart() {
    let writes = [&RELEASE_WRITES[..], &["binary_blobs", "live_owner_retirements"]].concat();
    for adopted in [true, false] {
        let mut f = imported_fixture();
        let other = other_document(&mut f);
        let payload = serde_json::json!({
            "versionId":"main", "objectId":"other", "contentKind":"richdoc", "isBaseState":true,
            "lineageClaimId":other.lineage_claim_id, "updateBlobSha256":other.lineage_claim_id,
        });
        write(&mut f, &format!(
            "UPDATE ydoc_docs SET path='other.md',base_origin_id='remote',base_origin_seq=8,base_relay_seq=9
               WHERE object_id='other';
             INSERT INTO replication_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported)
               VALUES('workspace','remote',8,'ydoc.update','{payload}',1,1)"
        ));
        let other_key = DocKey::new("workspace", "main", "other").unwrap();
        let id = capture_imported(&mut f, 1_000_000).unwrap().activation_id;
        f.cut.adoption_id = id.clone();
        if adopted {
            f.adopt().unwrap();
        }
        begin(&mut f, 10).unwrap();
        let before = rows(&f, &writes);
        assert!(matches!(f.adopt(), Err(ApplicationError::Conflict)), "adopted={adopted}");
        assert_eq!(rows(&f, &writes), before, "adopted={adopted}");
        drop(f.store);
        f.store = EngineStore::open(&f._scratch.join("engine.db"), 31).unwrap();
        f._owner = ApplicationOwner::new("workspace".into()).unwrap();
        let unrelated =
            capture_imported_owner_activation(&mut f.store, "namespace", &other_key, "other.md", 1_000_000, &NoFaults, None)
                .unwrap()
                .activation_id;
        resume_imported_owner_activation(&mut f.store, "namespace", &other_key, "other.md", &unrelated, 1_000_000, None)
            .unwrap();
        let unrelated_handle = f
            ._owner
            .register_activation(&mut f.store, "namespace".into(), retirement_host(), other, unrelated.clone())
            .unwrap();
        let live = || unrelated_handle.registration.lock().unwrap().live;
        // On another connection, a registration that went on would first
        // retire the unrelated one.
        let before = rows(&f, &writes);
        let elsewhere = ApplicationHostCoordinate { connection_id: "elsewhere".into(), ..retirement_host() };
        for coordinate in [retirement_host(), elsewhere] {
            let named = f._owner.register_activation(&mut f.store, "namespace".into(), coordinate, f.binding.clone(), id.clone());
            assert!(matches!(named, Err(ApplicationError::Conflict)), "adopted={adopted}");
            assert!(live(), "adopted={adopted}");
        }
        assert!(matches!(capture_imported(&mut f, 1_000_000), Err(ApplicationError::Conflict)), "adopted={adopted}");
        assert!(matches!(resume_imported(&mut f, &id, 1_000_000), Err(ApplicationError::Conflict)), "adopted={adopted}");
        assert_eq!(rows(&f, &writes), before, "adopted={adopted}");
        // Unnamed, an adopted activation's registration would serve it; a
        // never-adopted one's serves nothing, and adopts nothing.
        let unnamed = f._owner.register(&mut f.store, "namespace".into(), retirement_host(), f.binding.clone());
        if adopted {
            assert!(matches!(unnamed, Err(ApplicationError::Conflict)));
        } else {
            f.handle = unnamed.unwrap();
            assert_eq!(f.handle.activation_id(), None);
            assert!(matches!(f.adopt(), Err(ApplicationError::Conflict)));
        }
        assert_eq!(rows(&f, &writes), before, "adopted={adopted}");
        let cut = OwnerAdoptionCut {
            adoption_id: unrelated.clone(),
            source_moment_id: "other-original".into(),
            ..f.cut.clone()
        };
        adopt_owner_committed(&mut f.store, &unrelated_handle, cut, 1_000_000, 100, 10, &NoFaults, None, |_, _, _, _| Ok(()))
            .unwrap();
        host_document(&mut f, true, adopted);
        assert!(
            matches!(release_through(&mut f, 10).unwrap(), Release::Released { replayed: false, .. }),
            "adopted={adopted}"
        );
        assert!(intents(&f).is_empty());
        assert!(live(), "adopted={adopted}");
        assert_eq!(unrelated_handle.activation_id().as_deref(), Some(unrelated.as_str()));
    }
}

fn preparation_key(f: &Fixture) -> PreparationKey {
    PreparationKey {
        object_id: "object".into(),
        lineage_claim_id: f.binding.lineage_claim_id.clone(),
        activation_id: f.cut.adoption_id.clone(),
        restore_fence_generation: 0,
    }
}

fn prepare(
    f: &Fixture,
    preparations: &RetirementPreparations,
    owner: &std::sync::Arc<std::sync::atomic::AtomicBool>,
) -> Result<Option<PreparationPending>, ApplicationError> {
    prepare_retirement(&f.store, &retirement_scope(), &preparation_key(f), preparations, owner)
}

fn owner() -> std::sync::Arc<std::sync::atomic::AtomicBool> {
    std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true))
}

fn prepared_append(
    f: &mut Fixture,
    update: &[u8],
    now: i64,
    preparations: &RetirementPreparations,
) -> Result<owner_outbox::OwnerOutboxEntry, crate::CollabError> {
    let key = f.key.clone();
    let path = f.binding.current_path.clone();
    let attribution = dohc_engine_domain::ChangeAttribution {
        actor_kind: dohc_engine_domain::ChangeActorKind::Agent,
        on_behalf_of: Some("owner".into()),
        depth: 1,
        run: None,
        agent_run_id: None,
    };
    crate::record_local_update(
        &mut f.store,
        &mut WriterDocCache::new(),
        &f.key,
        update,
        crate::LocalAppend {
            actor_origin_id: Some("native-agent"),
            attribution: Some(&attribution),
            ..Default::default()
        },
        &NoFaults,
        now,
        |tx, outcome, _| {
            owner_outbox::append_adopted_local_update_in_tx(tx, &key, &path, outcome.seq, update, preparations, now)
        },
    )?;
    let delivery = native_entries(f).last().unwrap().0.clone();
    let outbox = outbox_of(f, &delivery);
    Ok(owner_outbox::read_pending(&f.store, "workspace", &outbox).unwrap().entries.last().unwrap().clone())
}

fn appended(f: &Fixture) -> (Vec<u8>, i64, Vec<EntryState>) {
    (full_state(f), f.store.table_row_count("ydoc_updates").unwrap(), native_entries(f))
}

#[test]
fn a_local_append_and_a_stop_preparation_never_interleave() {
    // The gap without a block: the check passed, the edit landed, and the
    // journal never accepted it.
    let mut f = Fixture::new();
    f.adopt().unwrap();
    let (preparations, owner) = (RetirementPreparations::default(), owner());
    assert_eq!(prepare(&f, &preparations, &owner).unwrap(), None);
    assert!(preparations.release(&preparation_key(&f), &owner));
    let late = native_tail_edit(&mut f, "# Late\n", 11);
    let absent = JournalEvidence { receipts: vec![], absent: vec![late.delivery_id] };
    assert!(matches!(reconcile(&mut f, 10, None, Some(&absent)), Err(ApplicationError::Conflict)));

    let mut f = Fixture::new();
    f.adopt().unwrap();
    let first = native_tail_edit(&mut f, "# First\n", 11);
    assert_eq!(prepare(&f, &preparations, &owner).unwrap(), Some(PreparationPending::NativePending));
    assert!(!preparations.blocks(&f.cut.adoption_id, 0));
    let update = f.doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, "# Second\n").unwrap();
    let second = prepared_append(&mut f, &update, 12, &preparations).unwrap();
    assert_eq!(prepare(&f, &preparations, &owner).unwrap(), Some(PreparationPending::NativePending));
    acknowledge_entry(&mut f, &receipt_of(&first.delivery_id, &first.update_digest, 3));
    acknowledge_entry(&mut f, &receipt_of(&second.delivery_id, &second.update_digest, 4));

    assert_eq!(prepare(&f, &preparations, &owner).unwrap(), None);
    let before = appended(&f);
    let third = f.doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, "# Third\n").unwrap();
    assert!(matches!(prepared_append(&mut f, &third, 13, &preparations), Err(crate::CollabError::OwnerOutboxFrozen)));
    assert_eq!(appended(&f), before);
    assert_eq!(prepare(&f, &preparations, &owner).unwrap(), None);

    begin(&mut f, 10).unwrap();
    preparations.end(&f.cut.adoption_id);
    assert!(!preparations.blocks(&f.cut.adoption_id, 0));
    assert!(matches!(
        prepared_append(&mut f, &third, 13, &preparations),
        Err(crate::CollabError::OwnerOutboxFrozen)
    ), "the intent refuses it from here");
    assert_eq!(appended(&f), before);
    assert!(matches!(prepare(&f, &preparations, &owner), Err(ApplicationError::Conflict)));
    assert!(matches!(reconcile(&mut f, 10, None, None).unwrap(), Reconciliation::Reconciled { .. }));
}
