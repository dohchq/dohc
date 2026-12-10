use crate::live_update_application::retirement::Disposition;

const SUCCESSION_WRITES: [&str; 10] = [
    "live_owner_activations",
    "live_owner_adoptions",
    "live_device_application_bindings",
    "owner_ydoc_outboxes",
    "owner_ydoc_outbox_entries",
    "live_accepted_updates",
    "live_accepted_checkpoints",
    "ydoc_updates",
    "ydoc_owner_activation_sources",
    "binary_blobs",
];

fn importable(f: &mut Fixture) {
    let payload = serde_json::json!({
        "versionId": "main", "objectId": "object", "contentKind": "richdoc", "isBaseState": true,
        "lineageClaimId": f.binding.lineage_claim_id, "updateBlobSha256": f.binding.lineage_claim_id,
    });
    write(
        f,
        &format!(
            "UPDATE ydoc_docs SET base_origin_id='remote',base_origin_seq=7,base_relay_seq=9;
         INSERT OR IGNORE INTO sync_relay_cursors(workspace_id,cursor,replication_epoch,stream_identity)
           VALUES('workspace','9','epoch','stream');
         INSERT OR IGNORE INTO replication_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported)
           VALUES('workspace','remote',7,'ydoc.update','{payload}',1,1)"
        ),
    );
}

fn outboxes_digest(coverage: &[(String, i64, Disposition)]) -> String {
    hex_sha256(&serde_json::to_vec(coverage).unwrap())
}

fn outbox_at(f: &Fixture, path: &str) -> String {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT outbox_id FROM owner_ydoc_outboxes WHERE current_path=?1",
                [path],
                |r| r.get(0),
            )
        })
        .unwrap()
}

fn coverage_digest(f: &Fixture, coverage: &[(i64, Disposition)]) -> String {
    let outbox = outbox_at(f, &f.binding.current_path);
    let coverage: Vec<_> = coverage
        .iter()
        .map(|(sequence, disposition)| (outbox.clone(), *sequence, disposition.clone()))
        .collect();
    outboxes_digest(&coverage)
}

fn query_rows(f: &Fixture, sql: &str) -> Vec<String> {
    f.store
        .read_with(|conn| {
            let mut statement = conn.prepare(sql)?;
            let columns = statement.column_count();
            let mut query = statement.query([])?;
            let mut rows = Vec::new();
            while let Some(row) = query.next()? {
                let values = (0..columns)
                    .map(|column| row.get::<_, rusqlite::types::Value>(column))
                    .collect::<Result<Vec<_>, _>>()?;
                rows.push(format!("{values:?}"));
            }
            Ok::<_, rusqlite::Error>(rows)
        })
        .unwrap()
}

fn release_and_return(f: &mut Fixture) {
    release_parked(f);
    returned(f);
    file_matches_local(f, "returned");
}

fn quarantined_seed_released() -> (Fixture, String) {
    let (mut f, seed, _) = seeded();
    let root = f.cut.adoption_id.clone();
    quarantine(&mut f, "provenance-refused");
    let absent = JournalEvidence {
        receipts: vec![],
        absent: vec![seed],
    };
    reconcile(&mut f, 10, None, Some(&absent)).unwrap();
    release_and_return(&mut f);
    (f, root)
}

fn covered_sequence(f: &Fixture, id: &str) -> i64 {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT covered_outbox_sequence FROM live_owner_activations WHERE activation_id=?1",
                [id],
                |r| r.get(0),
            )
        })
        .unwrap()
}

/// The released document back in the replica's scope and ready, its
/// committed cursor past the imported base.
fn returned(f: &mut Fixture) {
    host_document(f, false, false);
    write(f, "UPDATE hosted_replicas SET main_cursor=9");
}

fn file_matches_local(f: &mut Fixture, moment: &str) {
    let local = f
        .store
        .read_with(|conn| durable::load_doc_in(conn, &f.key))
        .unwrap();
    let projection = local.project(ContentKind::Richdoc).unwrap().content;
    let text = local
        .preserved_markdown_source(&projection)
        .unwrap_or(projection);
    VersionedTextStore::new(&mut f.store)
        .write_text(
            &WriteText {
                workspace_id: "workspace".into(),
                version_id: "main".into(),
                object_id: "object".into(),
                path: f.binding.current_path.clone(),
                text,
                moment_id: moment.into(),
                metadata_origin: "sync".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 40,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
}

fn offline_edit(f: &mut Fixture, text: &str, moment: &str) {
    f.doc
        .rewrite_content_to_markdown(ContentKind::Richdoc, text)
        .unwrap();
    let update = f.doc.encode_full_state();
    f.store
        .write_with(&NoFaults, |tx| {
            durable::record_update_in_tx(tx, &f.key, &update, None, None, 40)
        })
        .unwrap();
    file_matches_local(f, moment);
}

fn adopt_root(f: &mut Fixture) -> String {
    let id = capture_imported(f, 1_000_000).unwrap().activation_id;
    f.cut.adoption_id = id.clone();
    f.adopt().unwrap();
    id
}

fn release_parked(f: &mut Fixture) -> Option<RetainedPrefixBody> {
    host_document(f, true, true);
    let Release::Released { replayed: false, boundary } = release_through(f, 10).unwrap() else {
        panic!("released");
    };
    boundary
}

fn successor(f: &mut Fixture) -> String {
    let captured = capture_imported(f, 1_000_000).unwrap();
    follow(f, captured)
}

fn reader_successor(f: &mut Fixture, resolver: &crate::reader_resolver::ReaderResolver) -> String {
    let captured = prove_activation(f, resolver).unwrap();
    follow(f, captured)
}

fn reader_adopt(f: &mut Fixture, resolver: &crate::reader_resolver::ReaderResolver) -> OwnerAdoptionAck {
    reader_application_result(|| {
        adopt_owner_committed(&mut f.store, &f.handle, f.cut.clone(), 1_000_000, 100, 10, &NoFaults, Some(resolver), |_, _, _, _| Ok(()))
    })
    .unwrap()
}

fn follow(f: &mut Fixture, captured: ImportedOwnerActivation) -> String {
    let tail = chain_tail(f, "namespace").unwrap().expect("a released tail");
    assert_eq!(captured.source.predecessor_activation_id.as_deref(), Some(tail.as_str()));
    let boundary = f
        .store
        .read_with(|conn| retirement::released_tail(conn, "namespace", &tail))
        .unwrap()
        .0
        .expect("an adopted chain keeps its boundary");
    f.handle = f
        ._owner
        .register_activation(&mut f.store, "namespace".into(), retirement_host(), f.binding.clone(), captured.activation_id.clone())
        .unwrap();
    f.cut.adoption_id = captured.activation_id.clone();
    f.cut.source_moment_id = captured.source.source_moment_id.clone();
    f.cut.source_digest = captured.source.source_digest.clone();
    f.cut.source_byte_length = captured.source.source_byte_length;
    f.cut.expected_local_sequence = captured.source.native_head_sequence;
    f.cut.events.clear();
    f.cut.terminal_receipt = boundary.terminal_receipt.clone();
    f.cut.retained_prefix = Some(RetainedPrefix {
        terminal_receipt: boundary.terminal_receipt,
        event_count: boundary.event_count,
        history_evidence_digest: boundary.history_evidence_digest,
        predecessor_activation_id: tail,
    });
    captured.activation_id
}

fn succession_row(f: &Fixture, id: &str) -> (Option<String>, Option<String>, Option<String>, bool, String) {
    f.store
        .read_with(|conn| {
            conn.query_row(
                "SELECT origin_adoption_id,predecessor_activation_id,boundary_json,released_at_ms IS NULL,coverage_digest
                 FROM live_owner_activations WHERE activation_id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)),
            )
        })
        .unwrap()
}

fn seeds(f: &Fixture) -> Vec<(String, i64)> {
    f.store
        .read_with(|conn| {
            conn.prepare(
                "SELECT json_extract(native_source_json,'$.adoptionId'),sequence FROM owner_ydoc_outbox_entries
                 WHERE json_extract(native_source_json,'$.origin.kind')='adoptionSeed' ORDER BY sequence",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()
        })
        .unwrap()
}

/// The prefix is the evidence's tenth element, only when
/// present, identically in Rust and TypeScript.
#[test]
fn owner_adoption_evidence_matches_the_shared_vectors() {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../tests/owner-source/owner-adoption-evidence.json"
    ))
    .unwrap();
    let binding: LiveObjectBinding = serde_json::from_value(vectors["binding"].clone()).unwrap();
    let c = &vectors["cut"];
    for case in vectors["cases"].as_array().unwrap() {
        let prefix: Option<RetainedPrefix> = serde_json::from_value(case["retainedPrefix"].clone()).unwrap();
        let cut = OwnerAdoptionCut {
            relay_database_namespace: c["relayDatabaseNamespace"].as_str().unwrap().into(),
            adoption_id: "adoption".into(),
            source_moment_id: c["sourceMomentId"].as_str().unwrap().into(),
            source_digest: c["sourceDigest"].as_str().unwrap().into(),
            source_byte_length: c["sourceByteLength"].as_i64().unwrap(),
            baseline_moment_relay_sequence: c["baselineMomentRelaySequence"].as_i64().unwrap(),
            baseline_registered_at_ms: c["baselineRegisteredAtMs"].as_i64().unwrap(),
            baseline_bytes: serde_json::from_value(c["baselineBytes"].clone()).unwrap(),
            expected_local_sequence: c["expectedLocalSequence"].as_i64().unwrap(),
            events: vec![],
            terminal_receipt: prefix.as_ref().and_then(|prefix| prefix.terminal_receipt.clone()),
            retained_prefix: prefix,
            outbox_limits: crate::OwnerOutboxLimits {
                max_pending_bytes: 1,
                max_pending_age_ms: 1,
            },
            reconstruction: NativeHistoryReconstruction {
                working_reserve_bytes: 1,
            },
        };
        assert_eq!(
            validate_cut(&cut, &binding, 1_000_000, 10).unwrap(),
            case["evidenceDigest"].as_str().unwrap(),
            "{}",
            case["name"]
        );
    }
}

#[test]
fn a_successor_adopts_its_released_prefix_without_touching_the_origin() {
    for edited in [false, true] {
        let mut f = imported_fixture();
        let root = adopt_root(&mut f);
        let boundary = release_parked(&mut f).expect("an adopted release keeps its boundary");
        let origin = root_adoption(&f);
        let history = rows(&f, &["live_accepted_updates", "live_accepted_checkpoints"]);
        returned(&mut f);
        if edited {
            offline_edit(&mut f, "Edited while stopped", "offline");
        }
        let id = successor(&mut f);
        let current = f
            .store
            .read_with(|conn| {
                conn.query_row(
                    &format!(
                        "SELECT count(*) FROM {} WHERE relay_database_namespace='namespace' AND workspace_id=?1 AND main_version_id=?2 AND object_id=?3 AND lineage_claim_id=?4",
                        crate::live_update_application::owner_activations::CURRENT_ACTIVATIONS
                    ),
                    rusqlite::params![f.binding.workspace_id, f.binding.main_version_id, f.binding.object_id, f.binding.lineage_claim_id],
                    |r| r.get::<_, i64>(0),
                )
            })
            .unwrap();
        assert_eq!(current, 0, "edited={edited}");
        let updates = f.store.table_row_count("ydoc_updates").unwrap();
        let ack = f.adopt().unwrap();
        assert!(!ack.adoption_replayed, "edited={edited}");
        assert_eq!((ack.adoption_id.as_str(), ack.terminal_cursor), (id.as_str(), 0));
        assert_eq!(ack.local_ydoc_sequence, f.cut.expected_local_sequence);
        assert_eq!(root_adoption(&f), origin, "the root adoption stays");
        assert_eq!(rows(&f, &["live_accepted_updates", "live_accepted_checkpoints"]), history, "history is not reinitialized");
        let prefix = f.cut.retained_prefix.clone().unwrap();
        assert_eq!(prefix.body(), boundary);
        let (origin_id, predecessor, saved, current, coverage) = succession_row(&f, &id);
        assert_eq!(origin_id.as_deref(), Some(root.as_str()));
        assert_eq!(predecessor.as_deref(), Some(root.as_str()));
        assert_eq!(saved, Some(serde_json::to_string(&prefix).unwrap()));
        assert!(current);
        assert_eq!(coverage, hex_sha256(b"[]"));
        assert_eq!(binding_activation(&f), (Some(id.clone()), 1));
        assert_eq!(f.handle.activation_id().as_deref(), Some(id.as_str()));
        assert_eq!(
            seeds(&f),
            if edited { vec![(id.clone(), 1)] } else { vec![] },
            "a seed only when local state differs from the accepted state"
        );
        assert_eq!(f.store.table_row_count("ydoc_updates").unwrap(), updates, "a seed is no Y.Doc row");
        if edited {
            let seeded: Vec<u8> = f
                .store
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT b.bytes FROM owner_ydoc_outbox_entries e JOIN binary_blobs b ON b.sha256=e.update_blob_digest",
                        [],
                        |r| r.get(0),
                    )
                })
                .unwrap();
            let doc = Ydoc::wire();
            doc.apply(&seeded).unwrap();
            assert!(crate::replay_parity::structurally_equal_v2(&f.doc, &doc).unwrap());
        }
        let written = rows(&f, &SUCCESSION_WRITES);
        assert!(f.adopt().unwrap().adoption_replayed);
        assert_eq!(rows(&f, &SUCCESSION_WRITES), written, "replay writes nothing");
        f.cut.retained_prefix.as_mut().unwrap().history_evidence_digest = "f".repeat(64);
        assert!(matches!(f.adopt(), Err(ApplicationError::Conflict)), "replay only for the prefix it adopted");
        assert_eq!(rows(&f, &SUCCESSION_WRITES), written);
    }
}
type SuccessionDamage = (&'static str, fn(&mut Fixture));

#[test]
fn each_succession_requirement_refuses_without_writes() {
    let cases: [SuccessionDamage; 7] = [
        ("wrong predecessor", |f| {
            f.cut.retained_prefix.as_mut().unwrap().predecessor_activation_id = "another".into()
        }),
        ("stale capture", |f| {
            // A capture released after this one became the tail, keeping the
            // same boundary, and the cut follows it.
            let root = f.cut.retained_prefix.clone().unwrap().predecessor_activation_id;
            release_unadopted(f, "namespace", "object", "later", Some(&root));
            write(f, &format!(
                "UPDATE live_owner_activations SET released_boundary_json=(SELECT released_boundary_json
                   FROM live_owner_activations WHERE activation_id='{root}') WHERE activation_id='later'"
            ));
            f.cut.retained_prefix.as_mut().unwrap().predecessor_activation_id = "later".into();
        }),
        ("sibling successor", |f| {
            let root = f.cut.retained_prefix.clone().unwrap().predecessor_activation_id;
            release_unadopted(f, "namespace", "object", "sibling", Some(&root));
        }),
        ("current in another namespace", |f| {
            // One root per lineage keeps this out of a valid store, so only a
            // connection without foreign keys writes it. The adopter still refuses it.
            let root = f.cut.retained_prefix.clone().unwrap().predecessor_activation_id;
            let raw = rusqlite::Connection::open(f._scratch.join("engine.db")).unwrap();
            raw.pragma_update(None, "foreign_keys", false).unwrap();
            raw.execute(
                "INSERT INTO live_owner_activations (relay_database_namespace,activation_id,workspace_id,
                    main_version_id,object_id,lineage_claim_id,origin_adoption_id,binding_json,source_moment_id,
                    source_digest,source_byte_length,baseline_moment_relay_sequence,baseline_registered_at_ms,
                    host_coordinate_json,evidence_digest,coverage_digest,covered_outbox_sequence,local_ydoc_sequence,
                    terminal_cursor,terminal_receipt_json,max_pending_bytes,max_pending_age_ms)
                 SELECT 'elsewhere','elsewhere-current',workspace_id,main_version_id,object_id,lineage_claim_id,
                    origin_adoption_id,binding_json,source_moment_id,source_digest,source_byte_length,
                    baseline_moment_relay_sequence,baseline_registered_at_ms,host_coordinate_json,evidence_digest,
                    coverage_digest,covered_outbox_sequence,local_ydoc_sequence,terminal_cursor,terminal_receipt_json,
                    max_pending_bytes,max_pending_age_ms
                 FROM live_owner_activations WHERE activation_id=?1",
                [&root],
            )
            .unwrap();
        }),
        ("boundary", |f| {
            let root = f.cut.retained_prefix.clone().unwrap().predecessor_activation_id;
            write(f, &format!(
                "UPDATE live_owner_activations SET released_boundary_json=json_set(released_boundary_json,
                   '$.historyEvidenceDigest','{}') WHERE activation_id='{root}'",
                "f".repeat(64)
            ));
        }),
        ("history endpoint", |f| {
            let root = f.cut.retained_prefix.clone().unwrap().predecessor_activation_id;
            write(f, &format!(
                "UPDATE live_owner_activations SET released_boundary_json=json_set(released_boundary_json,'$.eventCount',5)
                 WHERE activation_id='{root}'"
            ));
            f.cut.retained_prefix.as_mut().unwrap().event_count = 5;
        }),
        ("never adopted", |f| {
            write(f, "UPDATE live_owner_activations SET origin_adoption_id=NULL,evidence_digest=NULL,
                coverage_digest=NULL,covered_outbox_sequence=NULL,local_ydoc_sequence=NULL,terminal_cursor=NULL,
                terminal_receipt_json=NULL,max_pending_bytes=NULL,max_pending_age_ms=NULL;
                DELETE FROM live_owner_adoptions");
        }),
    ];
    for (case, damage) in cases {
        let mut f = imported_fixture();
        adopt_root(&mut f);
        release_parked(&mut f);
        returned(&mut f);
        offline_edit(&mut f, "Edited while stopped", "offline");
        successor(&mut f);
        damage(&mut f);
        let before = rows(&f, &SUCCESSION_WRITES);
        let refused = f.adopt();
        assert!(matches!(refused, Err(ApplicationError::Conflict)), "{case}: {refused:?}");
        assert_eq!(rows(&f, &SUCCESSION_WRITES), before, "{case}");
    }
}

#[test]
fn another_namespace_never_adopts_or_succeeds_an_adopted_lineage() {
    for (case, succeeds) in [("a first adoption", false), ("a succession", true)] {
        let mut f = imported_fixture();
        adopt_root(&mut f);
        release_parked(&mut f);
        returned(&mut f);
        offline_edit(&mut f, "Edited while stopped", "offline");
        let tail = chain_tail(&f, "namespace").unwrap().expect("a released tail");
        let boundary = f
            .store
            .read_with(|conn| retirement::released_tail(conn, "namespace", &tail))
            .unwrap()
            .0
            .expect("an adopted chain keeps its boundary");
        let path = f.binding.current_path.clone();
        let captured =
            capture_imported_owner_activation(&mut f.store, "other", &f.key, &path, 1_000_000, &NoFaults, None).unwrap();
        f.handle = f
            ._owner
            .register_activation(&mut f.store, "other".into(), retirement_host(), f.binding.clone(), captured.activation_id.clone())
            .unwrap();
        f.cut.adoption_id = captured.activation_id.clone();
        f.cut.source_moment_id = captured.source.source_moment_id.clone();
        f.cut.source_digest = captured.source.source_digest.clone();
        f.cut.source_byte_length = captured.source.source_byte_length;
        f.cut.expected_local_sequence = captured.source.native_head_sequence;
        f.cut.events.clear();
        f.cut.terminal_receipt = boundary.terminal_receipt.clone();
        f.cut.retained_prefix = succeeds.then_some(RetainedPrefix {
            terminal_receipt: boundary.terminal_receipt,
            event_count: boundary.event_count,
            history_evidence_digest: boundary.history_evidence_digest,
            predecessor_activation_id: tail,
        });
        let before = rows(&f, &SUCCESSION_WRITES);
        let refused = f.adopt();
        assert!(matches!(refused, Err(ApplicationError::Conflict)), "{case}: {refused:?}");
        assert_eq!(rows(&f, &SUCCESSION_WRITES), before, "{case}");
    }
}

fn write_unchecked(f: &mut Fixture, sql: &str) {
    let raw = rusqlite::Connection::open(f._scratch.join("engine.db")).unwrap();
    raw.pragma_update(None, "ignore_check_constraints", true).unwrap();
    raw.execute_batch(sql).unwrap();
}

fn refuse(f: &mut Fixture, delivery: &str, reason: &str) {
    let (outbox_id, update_digest): (String, String) = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT outbox_id,update_digest FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                [delivery],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
        })
        .unwrap();
    let input = owner_outbox::OwnerOutboxRefuseInput {
        outbox_id,
        delivery_id: delivery.into(),
        update_digest,
        reason: reason.into(),
    };
    let refused = f
        .store
        .write_with(&NoFaults, |tx| owner_outbox::refuse_entry_in_tx(tx, "workspace", &input, 40).map(|_| ()))
        .unwrap();
    assert!(matches!(refused, TxnOutcome::Committed(())));
}

fn quarantine(f: &mut Fixture, reason: &str) {
    let outbox_id: String = f
        .store
        .read_with(|conn| conn.query_row("SELECT outbox_id FROM owner_ydoc_outboxes", [], |r| r.get(0)))
        .unwrap();
    owner_outbox::quarantine(
        &mut f.store,
        "workspace",
        owner_outbox::OwnerOutboxQuarantineInput { outbox_id, reason: reason.into(), observed_binding: None },
        5,
    )
    .unwrap();
}

fn refused_root_with_accepted_prefix() -> (Fixture, LiveUpdateReceipt) {
    let (f, covered) = refused_root_setup(false, true);
    (f, covered.unwrap())
}

fn refused_root_setup(dependent: bool, accepted_prefix: bool) -> (Fixture, Option<LiveUpdateReceipt>) {
    let mut f = imported_fixture();
    adopt_root(&mut f);
    let covered = accepted_prefix.then(|| {
        let remote = remote_event(&mut f, 3);
        let receipt = remote.metadata.accepted.receipt.clone();
        applies(&mut f, remote);
        receipt
    });
    let refused = native_tail_edit(&mut f, "# Refused\n", 11);
    if dependent {
        let update = f
            .doc
            .rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, "# Refused, then built on\n")
            .unwrap();
        owner_outbox::append(
            &mut f.store,
            "workspace",
            owner_outbox::OwnerOutboxAppendInput {
                binding: f.binding.clone(),
                base_update: f.cut.baseline_bytes.clone(),
                append_key: "dependent".into(),
                update,
                limits: f.cut.outbox_limits.clone(),
                created_at_ms: 12,
            },
        )
        .unwrap();
    }
    refuse(&mut f, &refused.delivery_id, "terminal-source-refused");
    (f, covered)
}

fn native_append_key(source: &owner_outbox::OwnerOutboxNativeSource) -> String {
    match source.origin {
        owner_outbox::OwnerOutboxNativeOrigin::AdoptionSeed => format!(
            "owner-adoption:{}",
            hex_sha256(&serde_json::to_vec(&(&source.adoption_id, source.native_sequence, &source.update_digest)).unwrap())
        ),
        _ => format!("adopted-local:{}", hex_sha256(&serde_json::to_vec(source).unwrap())),
    }
}

fn write_source(f: &mut Fixture, sequence: i64, source: &owner_outbox::OwnerOutboxNativeSource) {
    let (key, json) = (native_append_key(source), serde_json::to_string(source).unwrap());
    write(f, &format!(
        "UPDATE owner_ydoc_outbox_entries SET append_key='{key}',native_source_json='{json}' WHERE sequence={sequence}"
    ));
}

fn owner_event(binding: &LiveObjectBinding, receipt: LiveUpdateReceipt, update_bytes: Vec<u8>) -> AdmittedLiveUpdate {
    AdmittedLiveUpdate {
        metadata: AdmittedLiveUpdateMetadata {
            accepted: RelayAcceptedLiveUpdate {
                receipt,
                binding: binding.clone(),
                authority: ServerDerivedLiveUpdateAuthority::Owner { principal_id: "owner".into() },
                received_at_ms: 4,
            },
            first_seen: vec![],
            canonical_version: None,
            author_snapshot: None,
            first_seen_deletes: None,
            checkpoint_coverage: None,
        },
        update_bytes,
    }
}

fn owner_draft(
    store: &mut EngineStore,
    binding: &LiveObjectBinding,
    index: usize,
) -> Result<(owner_outbox::accepted::OwnerAcceptedState, owner_outbox::OwnerOutboxAppendResult, Vec<u8>), owner_outbox::OwnerOutboxError> {
    let key = DocKey::new("workspace", "main", "object").unwrap();
    let state = store.read_with(|conn| owner_outbox::accepted::read_state_in(conn, binding, "namespace"))?;
    let draft = Ydoc::wire();
    draft
        .apply(&store.read_with(|conn| durable::load_doc_in(conn, &key)).unwrap().encode_full_state())
        .unwrap();
    let update = draft.richdoc_append_paragraph(&format!("Draft {index}"));
    let entry = owner_outbox::draft::append_draft_cached(
        store,
        &mut WriterDocCache::new(),
        "workspace",
        owner_outbox::draft::OwnerDraftAppendInput {
            person_edit: false,
            binding: binding.clone(),
            expected_revision: Some(state.revision),
            append_key: format!("draft-{index}"),
            update: update.clone(),
            now_ms: 20,
            agent_declaration: None,
            agent_run_id: None,
            automation_declaration: None,
        },
        &NoFaults,
    )?;
    Ok((state, entry, update))
}

/// The owner's delivery of one draft per `plan` entry, through the real
/// writers, before any host registered the document: enrollment at the local
/// state, then each draft accepted (its frame applied, then acknowledged) or
/// refused as automation delivery refuses one. Each refusal lands before the
/// next draft, so no later draft builds on refused bytes. Returns the
/// accepted drafts' events.
fn owner_drafts(store: &mut EngineStore, binding: &LiveObjectBinding, plan: &[bool]) -> Vec<AdmittedLiveUpdate> {
    use owner_outbox::accepted::{apply_frame_in_tx, OwnerAcceptedFrameInput};
    use owner_outbox::enrollment::{capture_in, enroll_in_tx, OwnerEnrollmentInput};
    let key = DocKey::new("workspace", "main", "object").unwrap();
    let local = store.read_with(|conn| durable::load_doc_in(conn, &key)).unwrap();
    let input = OwnerEnrollmentInput {
        binding: binding.clone(),
        relay_database_namespace: "namespace".into(),
        captured: store.read_with(|conn| capture_in(conn, binding)).unwrap(),
        journal_cursor: 0,
        checkpoint: local.encode_full_state(),
        host_vector: local.encode_state_vector(),
        recovery: false,
    };
    let limits = owner_outbox::OwnerOutboxLimits { max_pending_bytes: 1_000_000, max_pending_age_ms: 100_000 };
    store.write_with(&NoFaults, |tx| enroll_in_tx(tx, "workspace", &input, &limits, 10)).unwrap();
    let mut events = Vec::new();
    for (index, accepted) in plan.iter().enumerate() {
        let (state, entry, update) = owner_draft(store, binding, index).unwrap();
        if !accepted {
            let refusal = owner_outbox::OwnerOutboxRefuseInput {
                outbox_id: entry.outbox_id,
                delivery_id: entry.delivery_id,
                update_digest: entry.update_digest,
                reason: "authority-refused".into(),
            };
            store
                .write_with(&NoFaults, |tx| owner_outbox::refuse_entry_in_tx(tx, "workspace", &refusal, 25))
                .unwrap();
            continue;
        }
        let receipt = receipt_of(&entry.delivery_id, &entry.update_digest, state.accepted_cursor + 1);
        let frame = OwnerAcceptedFrameInput {
            binding: binding.clone(),
            relay_database_namespace: "namespace".into(),
            expected_revision: state.revision,
            expected_native_head_sequence: state.native_head_sequence,
            previous_accepted_cursor: state.accepted_cursor,
            journal_cursor: receipt.journal_cursor,
            update_bytes: update.clone(),
        };
        store.write_with(&NoFaults, |tx| apply_frame_in_tx(tx, "workspace", &frame, 30)).unwrap();
        owner_outbox::acknowledge(
            store,
            "workspace",
            &entry.outbox_id,
            &[owner_outbox::OwnerDeliveryReceipt {
                delivery_id: receipt.delivery_id.clone(),
                update_digest: receipt.update_digest.clone(),
                journal_cursor: receipt.journal_cursor,
                accepting_host_epoch: receipt.accepting_host_epoch,
            }],
        )
        .unwrap();
        events.push(owner_event(binding, receipt, update));
    }
    events
}

fn enrolled_drafts(plan: &[bool]) -> Fixture {
    let mut events = Vec::new();
    let mut f = Fixture::new_before_host(|store, binding| events = owner_drafts(store, binding, plan));
    f.cut.expected_local_sequence = f
        .store
        .read_with(|conn| conn.query_row("SELECT head_update_seq FROM ydoc_docs WHERE object_id='object'", [], |r| r.get(0)))
        .unwrap();
    f.cut.terminal_receipt = events.last().map(|event| event.metadata.accepted.receipt.clone());
    f.cut.events = events;
    f
}

fn reopen(f: &mut Fixture) {
    f.store = EngineStore::open(&f._scratch.join("engine.db"), 0).unwrap();
}

/// Make the refused draft at sequence 2 a native entry of an activation the
/// lineage never adopted, keyed as its append key would be. It refuses the
/// journal row and bytes of the first accepted draft, so a native update's
/// provenance holds and only its adoption can refuse it; a seed has no
/// capture to prove it.
fn unadopted_source(f: &mut Fixture, seed: bool) {
    type Journaled = (String, Option<String>, Option<String>, Option<String>, Option<i64>, i64);
    let (update_digest, actor_origin_id, actor_kind, on_behalf_of, chain_depth, recorded_at_ms): Journaled = f
        .store
        .read_with(|conn| {
            conn.query_row(
                "SELECT update_blob_sha256,actor_origin_id,actor_kind,on_behalf_of,chain_depth,recorded_at_ms
                 FROM ydoc_updates WHERE object_id='object' AND seq=1",
                [],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
        })
        .unwrap();
    write(f, &format!(
        "UPDATE owner_ydoc_outbox_entries SET draft_binding_revision=NULL,update_digest='{update_digest}',
           terminal_blob_digest='{update_digest}',byte_length=(SELECT byte_length FROM binary_blobs WHERE sha256='{update_digest}')
         WHERE sequence=2"
    ));
    let origin = if seed {
        owner_outbox::OwnerOutboxNativeOrigin::AdoptionSeed
    } else {
        owner_outbox::OwnerOutboxNativeOrigin::NativeUpdate { actor_origin_id, actor_kind, on_behalf_of, chain_depth, recorded_at_ms, agent_run_id: None }
    };
    let source = owner_outbox::OwnerOutboxNativeSource {
        binding: f.binding.clone(),
        adoption_id: "never-adopted".into(),
        native_sequence: 1,
        update_digest,
        origin,
    };
    write_source(f, 2, &source);
}

#[test]
fn a_first_adoption_refuses_what_its_coverage_cannot_account_for() {
    let cases: [SuccessionDamage; 8] = [
        ("no terminal blob", |f| write(f, "UPDATE owner_ydoc_outbox_entries SET terminal_blob_digest=NULL WHERE sequence=2")),
        ("invalid reason", |f| write(f, "UPDATE owner_ydoc_outbox_entries SET terminal_reason='refused'||char(10) WHERE sequence=2")),
        ("saved receipt", |f| write_unchecked(f,
            "UPDATE owner_ydoc_outbox_entries SET accepted_receipt_json=json_object('deliveryId',delivery_id,
               'updateDigest',update_digest,'journalCursor',5,'acceptingHostEpoch',1) WHERE sequence=2",
        )),
        ("native refusal", |f| unadopted_source(f, false)),
        ("seed refusal", |f| unadopted_source(f, true)),
        ("terminal beside a receipt", |f| write_unchecked(f,
            "UPDATE owner_ydoc_outbox_entries SET terminal_reason='authority-refused' WHERE sequence=1",
        )),
        ("receipt order", |f| {
            let (mut first, mut third) = (f.cut.events[0].clone(), f.cut.events[1].clone());
            let cursors = (first.metadata.accepted.receipt.journal_cursor, third.metadata.accepted.receipt.journal_cursor);
            first.metadata.accepted.receipt.journal_cursor = cursors.1;
            third.metadata.accepted.receipt.journal_cursor = cursors.0;
            f.cut.terminal_receipt = Some(first.metadata.accepted.receipt.clone());
            f.cut.events = vec![third, first];
        }),
        ("capacity", |_| {}),
    ];
    for (case, damage) in cases {
        let mut f = enrolled_drafts(&[true, false, true]);
        damage(&mut f);
        if case == "native refusal" {
            // Strictly refused but for its source, so only the first
            // adoption's own rule refuses it.
            let outbox: String = f
                .store
                .read_with(|conn| conn.query_row("SELECT outbox_id FROM owner_ydoc_outboxes", [], |r| r.get(0)))
                .unwrap();
            let refused = f
                .store
                .read_with(|conn| retirement::refused_entry(conn, "namespace", &f.key, &f.binding.lineage_claim_id, &outbox, 2))
                .unwrap();
            assert!(refused.is_some_and(|refusal| refusal.source.is_some()), "{case}");
        }
        let max_events = if case == "capacity" { 2 } else { 100 };
        let before = rows(&f, &SUCCESSION_WRITES);
        let adopted = adopt_owner_committed(&mut f.store, &f.handle, f.cut.clone(), 1_000_000, max_events, 10, &NoFaults, None, |_, _, _, _| Ok(()));
        assert!(adopted.is_err(), "{case}: {adopted:?}");
        assert_eq!(rows(&f, &SUCCESSION_WRITES), before, "{case}");
    }
}

#[test]
#[ignore = "the Rust gate's reader phase runs it with DOHC_ENGINE_READER_CONFIG"]
fn a_reader_built_lineage_adopts_its_successor() {
    let mut f = reader_fixture_case("valid");
    let resolver = reader_resolver();
    let root = prove_activation(&mut f, &resolver).unwrap().activation_id;
    f.cut.adoption_id = root.clone();
    reader_adopt(&mut f, &resolver);
    release_parked(&mut f).expect("an adopted release keeps its boundary");
    returned(&mut f);
    let id = reader_successor(&mut f, &resolver);
    let ack = reader_adopt(&mut f, &resolver);
    assert!(!ack.adoption_replayed);
    assert_eq!(ack.adoption_id, id);
    let (origin, predecessor, _, current, _) = succession_row(&f, &id);
    assert_eq!(origin.as_deref(), Some(root.as_str()));
    assert_eq!(predecessor.as_deref(), Some(root.as_str()));
    assert!(current);
}

#[test]
#[ignore = "the Rust gate's reader phase runs it with DOHC_ENGINE_READER_CONFIG"]
fn a_reader_built_lineage_checkpoints_at_the_native_cadence() {
    let mut f = reader_fixture_case("valid");
    let resolver = reader_resolver();
    f.cut.adoption_id = prove_activation(&mut f, &resolver).unwrap().activation_id;
    reader_adopt(&mut f, &resolver);
    let bytes = f.doc.encode_full_state();
    let held = f.handle.registration.lock().unwrap();
    let appended = f
        .store
        .write_with(&NoFaults, |tx| -> Result<(), ApplicationError> {
            for cursor in 1..=accepted_history::CHECKPOINT_EVENTS {
                let event = AdmittedLiveUpdate {
                    metadata: AdmittedLiveUpdateMetadata {
                        accepted: RelayAcceptedLiveUpdate {
                            receipt: LiveUpdateReceipt {
                                delivery_id: format!("cadence-{cursor}"),
                                update_digest: hex_sha256(&bytes),
                                journal_cursor: cursor,
                                accepting_host_epoch: 1,
                            },
                            binding: f.binding.clone(),
                            authority: ServerDerivedLiveUpdateAuthority::Owner { principal_id: "owner".into() },
                            received_at_ms: cursor,
                        },
                        first_seen: vec![],
                        canonical_version: Some(2),
                        author_snapshot: Some(vec![]),
                        first_seen_deletes: Some(vec![]),
                        checkpoint_coverage: None,
                    },
                    update_bytes: bytes.clone(),
                };
                accepted_history::append_native(tx, &held, &event, 8 * 1024 * 1024)?;
            }
            Ok(())
        })
        .unwrap();
    assert!(matches!(appended, TxnOutcome::Committed(())));
    // The event or the byte cadence, whichever the updates reach first.
    let checkpoint: i64 = f
        .store
        .read_with(|conn| conn.query_row("SELECT max(event_count) FROM live_accepted_checkpoints", [], |r| r.get(0)))
        .unwrap();
    assert!(checkpoint > 0, "a checkpoint past the adoption's");
    let replayed = f
        .store
        .read_with(|conn| {
            accepted_history::read_state(
                conn,
                &held,
                accepted_history::CHECKPOINT_EVENTS,
                NativeHistoryReconstruction { working_reserve_bytes: 8 * 1024 * 1024 },
            )
        })
        .unwrap();
    assert!(replayed.has_reader_source());
    assert!(crate::replay_parity::structurally_equal_v2(&replayed, &f.doc).unwrap());
}
