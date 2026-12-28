use super::*;
use dohc_engine_collab::live_update_application::passive::{
    ReplicaAuthority, ReplicaJournalRow, ReplicaPageResult,
};
use dohc_engine_collab::live_update_application::{
    AdmittedLiveUpdate, AdmittedLiveUpdateMetadata, ApplicationError, LiveUpdateReceipt,
    RelayAcceptedLiveUpdate, ServerDerivedLiveUpdateAuthority, apply_committed,
};
use dohc_engine_storage::{FaultAction, FaultInjector, FaultPoint, StorageError};

fn apply_page(
    store: &mut EngineStore,
    workspace: &str,
    after: i64,
    rows: &[ReplicaJournalRow],
    faults: &dyn FaultInjector,
) -> Result<ReplicaPageResult, ApplicationError> {
    dohc_engine_collab::live_update_application::passive::apply_page(
        store, workspace, after, 0, rows, faults,
    )
}

fn echo(source: &Fixture, replica: &mut EngineStore) {
    copy_blobs(&source.store, replica, TextInsert::IgnoreExisting);
    for op in operations(&source.store) {
        let result = import_op(replica, &op);
        assert!(
            matches!(
                result,
                ApplyDisposition::Applied(_) | ApplyDisposition::Skipped
            ),
            "{}: {:?}",
            op.op_kind,
            result
        );
    }
}

fn receiver(source: &Fixture) -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let scratch = ScratchDir::new().unwrap();
    let path = scratch.path().join("replica.db");
    let mut store = EngineStore::open_passive(&path, 0, None, None).unwrap();
    echo(source, &mut store);
    (scratch, path, store)
}

fn event_evidence(previous: &str, count: i64, metadata: &AdmittedLiveUpdateMetadata) -> String {
    hex_sha256(&serde_json::to_vec(&("accepted-event-v1", previous, count, metadata)).unwrap())
}

fn row(
    source: &mut Fixture,
    cursor: i64,
    previous: &str,
    doc: &dohc_engine_collab::Ydoc,
) -> ReplicaJournalRow {
    let bytes = doc.richdoc_append_paragraph(&format!("Journal row {cursor}."));
    let admitted = AdmittedLiveUpdate {
        metadata: AdmittedLiveUpdateMetadata {
            accepted: RelayAcceptedLiveUpdate {
                receipt: LiveUpdateReceipt {
                    delivery_id: format!("row-{cursor}"),
                    update_digest: hex_sha256(&bytes),
                    journal_cursor: cursor,
                    accepting_host_epoch: 1,
                },
                binding: source.binding.clone(),
                authority: ServerDerivedLiveUpdateAuthority::Owner {
                    principal_id: "owner".into(),
                },
                received_at_ms: cursor,
            },
            first_seen: vec![],
            canonical_version: None,
            author_snapshot: None,
            first_seen_deletes: None,
            checkpoint_coverage: None,
        },
        update_bytes: bytes,
    };
    let evidence_digest = event_evidence(previous, cursor, &admitted.metadata);
    apply_committed(
        &mut source.store,
        &mut WriterDocCache::new(),
        &source.handle,
        admitted.clone(),
        &NoFaults,
        100_000_000,
        |tx, namespace, binding, count| {
            journal_live_event_or_defer_in_tx(tx, namespace, binding, count, 200)
                .map(|_| ())
                .map_err(|e| ApplicationError::Storage(StorageError::persist_public(e)))
        },
    )
    .unwrap();
    ReplicaJournalRow {
        admitted,
        relay_database_namespace: "relay".into(),
        evidence_digest,
        journal_cursor: cursor,
        authority: Some(ReplicaAuthority {
            lineage_claim_id: source.binding.lineage_claim_id.clone(),
            baseline_sequence: 1,
            restore_fence_generation: source.binding.restore_fence_generation,
        }),
        restore: None,
    }
}
fn initial(source: &Fixture) -> String {
    hex_sha256(
        &serde_json::to_vec(&(
            "accepted-history-v1",
            [
                "relay",
                "ws",
                "main",
                "object",
                &source.binding.lineage_claim_id,
            ],
        ))
        .unwrap(),
    )
}
fn state(store: &EngineStore) -> (Vec<u8>, String) {
    store
        .read_with(|c| {
            let doc = dohc_engine_collab::durable::load_doc_in(
                c,
                &dohc_engine_collab::DocKey::new("ws", "main", "object").unwrap(),
            )?;
            Ok::<_, dohc_engine_collab::CollabError>((
                doc.encode_state_vector(),
                doc.project(ContentKind::Richdoc)?.content,
            ))
        })
        .unwrap()
}

#[test]
fn passive_journal_echo_both_orders_have_one_history_and_equal_owner_evidence_and_content() {
    for journal_first in [true, false] {
        let mut source = fixture_with_binding_generation(true, None, 1);
        bootstrap(&mut source, false).unwrap();
        let (_scratch, _path, mut replica) = receiver(&source);
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(&source.bytes).unwrap();
        let previous = initial(&source);
        let first = row(&mut source, 1, &previous, &doc);
        let before_snapshots = count(&replica, "snapshots");
        if !journal_first {
            echo(&source, &mut replica);
            let mut collision = first.clone();
            collision.admitted.metadata.accepted.receipt.delivery_id = "cursor-collision".into();
            collision.evidence_digest = event_evidence(&previous, 1, &collision.admitted.metadata);
            assert!(matches!(
                apply_page(&mut replica, "ws", 0, &[collision], &NoFaults),
                Err(ApplicationError::Conflict)
            ));
        }
        let native_before = count(&replica, "ydoc_updates");
        let result = apply_page(
            &mut replica,
            "ws",
            0,
            std::slice::from_ref(&first),
            &NoFaults,
        )
        .unwrap();
        assert_eq!(result.applied, 1);
        if journal_first {
            assert_eq!(count(&replica, "snapshots"), before_snapshots);
            echo(&source, &mut replica);
        } else {
            assert_eq!(count(&replica, "ydoc_updates"), native_before);
        }
        let native_count = count(&replica, "ydoc_updates");
        let replay = apply_page(
            &mut replica,
            "ws",
            0,
            std::slice::from_ref(&first),
            &NoFaults,
        )
        .unwrap();
        assert_eq!(replay.journal_cursor, 1);
        assert!(replay.revision >= result.revision);
        assert_eq!(count(&replica, "ydoc_updates"), native_count);
        assert_eq!(count(&replica, "live_audit_events"), 1);
        assert_eq!(count(&replica, "live_accepted_updates"), 1);
        assert_eq!(state(&replica), state(&source.store));
        let evidence: String = replica
            .read_with(|c| {
                c.query_row("SELECT evidence_digest FROM live_audit_events", [], |r| {
                    r.get(0)
                })
            })
            .unwrap();
        assert_eq!(evidence, first.evidence_digest);
        replica
            .read_with(|c| {
                for table in [
                    "live_audit_pending_exports",
                    "automation_claims",
                    "owner_ydoc_outboxes",
                    "live_device_update_applications",
                    "materialization_jobs",
                ] {
                    assert_eq!(
                        c.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| r
                            .get::<_, i64>(0))
                            .unwrap(),
                        0,
                        "{table}"
                    );
                }
                assert_eq!(
                    c.query_row(
                        "SELECT count(*) FROM replication_log WHERE imported=0",
                        [],
                        |r| r.get::<_, i64>(0)
                    )
                    .unwrap(),
                    0
                );
                Ok::<_, StorageError>(())
            })
            .unwrap();
        let mut wrong = first.clone();
        wrong.evidence_digest = "0".repeat(64);
        assert!(matches!(
            apply_page(&mut replica, "ws", 0, &[wrong], &NoFaults),
            Err(ApplicationError::Conflict)
        ));
        let mut retired_mismatch = first.clone();
        retired_mismatch.authority = None;
        retired_mismatch
            .admitted
            .metadata
            .accepted
            .binding
            .lineage_claim_id = "f".repeat(64);
        assert!(matches!(
            apply_page(&mut replica, "ws", 0, &[retired_mismatch], &NoFaults),
            Err(ApplicationError::Conflict)
        ));
    }
}

fn row_with_count(
    template: &ReplicaJournalRow,
    cursor: i64,
    event_count: i64,
    previous: &str,
    bytes: Vec<u8>,
) -> ReplicaJournalRow {
    let mut next = template.clone();
    next.admitted.update_bytes = bytes;
    let accepted = &mut next.admitted.metadata.accepted;
    accepted.receipt.delivery_id = format!("row-{cursor}");
    accepted.receipt.journal_cursor = cursor;
    accepted.receipt.update_digest = hex_sha256(&next.admitted.update_bytes);
    accepted.received_at_ms = cursor;
    next.journal_cursor = cursor;
    next.evidence_digest = event_evidence(previous, event_count, &next.admitted.metadata);
    next
}

struct WideFixture {
    store: EngineStore,
    path: std::path::PathBuf,
    rows: Vec<ReplicaJournalRow>,
    expected: Vec<(dohc_engine_collab::DocKey, dohc_engine_collab::Ydoc)>,
    _scratch: ScratchDir,
}

fn wide_fixture(documents: usize, total_rows: usize, missing_first: bool) -> WideFixture {
    use dohc_engine_collab::{DocKey, Ydoc, durable};
    let mut source = fixture_with_binding_generation(true, None, 1);
    bootstrap(&mut source, false).unwrap();
    let (scratch, path, mut store) = receiver(&source);
    let doc = Ydoc::wire();
    doc.apply(&source.bytes).unwrap();
    let previous = initial(&source);
    let template = row(&mut source, 1, &previous, &doc);
    let mut rows = Vec::new();
    let mut expected = Vec::new();
    for index in 0..documents {
        let key = DocKey::new("ws", "main", format!("wide-{index}")).unwrap();
        store.write_with(&NoFaults, |tx| {
            tx.execute("INSERT INTO file_objects(workspace_id,object_id,created_at_ms) VALUES('ws',?1,0)", [&key.object_id]).unwrap();
            Ok::<_, StorageError>(())
        }).unwrap();
        durable::claim_base(
            &mut store,
            &key,
            ContentKind::Richdoc,
            &source.bytes,
            &NoFaults,
            0,
        )
        .unwrap();
        let doc = Ydoc::wire();
        doc.apply(&source.bytes).unwrap();
        let mut template = template.clone();
        let binding = &mut template.admitted.metadata.accepted.binding;
        binding.object_id = key.object_id.clone();
        binding.current_path = format!("wide-{index}.md");
        binding.selector_paths = vec![binding.current_path.clone()];
        let mut previous = hex_sha256(
            &serde_json::to_vec(&(
                "accepted-history-v1",
                [
                    "relay",
                    "ws",
                    "main",
                    &binding.object_id,
                    &binding.lineage_claim_id,
                ],
            ))
            .unwrap(),
        );
        let count = total_rows / documents + usize::from(index < total_rows % documents);
        for event_count in 1..=count {
            if missing_first && index == 0 && event_count == 1 {
                doc.richdoc_append_paragraph("Predecessor absent from the replica.");
            }
            let bytes =
                doc.richdoc_append_paragraph(&format!("Wide document {index} row {event_count}."));
            let next = row_with_count(
                &template,
                rows.len() as i64 + 1,
                event_count as i64,
                &previous,
                bytes,
            );
            previous = next.evidence_digest.clone();
            rows.push(next);
        }
        expected.push((key, doc));
    }
    WideFixture {
        store,
        path,
        rows,
        expected,
        _scratch: scratch,
    }
}

#[test]
fn passive_new_append_with_missing_predecessor_refuses_and_rolls_back_the_page() {
    let mut source = fixture_with_binding_generation(true, None, 1);
    bootstrap(&mut source, false).unwrap();
    let (_scratch, _path, mut replica) = receiver(&source);
    let before = state(&replica);
    let frontier_before = replica
        .read_with(|c| dohc_engine_storage::replica::read_frontiers(c, "ws"))
        .unwrap();
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.apply(&source.bytes).unwrap();
    let previous = initial(&source);
    let first = row(&mut source, 1, &previous, &doc);
    doc.richdoc_append_paragraph("Predecessor the replica never received.");
    let pending = doc.richdoc_append_paragraph("Successor waiting for that predecessor.");
    let second = row_with_count(&first, 2, 2, &first.evidence_digest, pending);
    let probe = dohc_engine_collab::Ydoc::wire();
    probe.apply(&source.bytes).unwrap();
    probe.apply(&first.admitted.update_bytes).unwrap();
    probe.apply(&second.admitted.update_bytes).unwrap();
    assert_ne!(probe.encode_state_vector(), doc.encode_state_vector());
    assert!(
        !probe
            .project(ContentKind::Richdoc)
            .unwrap()
            .content
            .contains("Successor waiting")
    );
    assert!(matches!(
        apply_page(&mut replica, "ws", 0, &[first, second], &NoFaults),
        Err(ApplicationError::Conflict)
    ));
    assert_eq!(state(&replica), before);
    for table in [
        "live_accepted_updates",
        "replica_documents",
        "replica_first_seen",
    ] {
        assert_eq!(count(&replica, table), 0, "rollback {table}");
    }
    assert_eq!(
        replica
            .read_with(|c| dohc_engine_storage::replica::read_frontiers(c, "ws"))
            .unwrap(),
        frontier_before
    );
}

struct Crash(std::sync::atomic::AtomicUsize);
impl FaultInjector for Crash {
    fn poll(&self, p: FaultPoint) -> FaultAction {
        if p == FaultPoint::SyncBeforeApplyCommit
            && self.0.fetch_sub(1, std::sync::atomic::Ordering::SeqCst) == 1
        {
            FaultAction::Crash
        } else {
            FaultAction::Continue
        }
    }
}

#[test]
fn passive_refuses_a_row_at_another_generation() {
    let mut source = fixture_with_binding_generation(true, None, 1);
    bootstrap(&mut source, false).unwrap();
    let (_scratch, _path, mut replica) = receiver(&source);
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.apply(&source.bytes).unwrap();
    let previous = initial(&source);
    let first = row(&mut source, 1, &previous, &doc);
    apply_page(
        &mut replica,
        "ws",
        0,
        std::slice::from_ref(&first),
        &NoFaults,
    )
    .unwrap();
    let mut later = first.clone();
    later.journal_cursor = 2;
    later.admitted.metadata.accepted.receipt.delivery_id = "later".into();
    later.admitted.metadata.accepted.receipt.journal_cursor = 2;
    later
        .admitted
        .metadata
        .accepted
        .binding
        .restore_fence_generation = 2;
    later.authority.as_mut().unwrap().restore_fence_generation = 2;
    later.admitted.update_bytes = doc.richdoc_append_paragraph("Later paragraph.");
    later.admitted.metadata.accepted.receipt.update_digest =
        hex_sha256(&later.admitted.update_bytes);
    later.evidence_digest = event_evidence(&first.evidence_digest, 2, &later.admitted.metadata);
    assert!(matches!(
        apply_page(&mut replica, "ws", 1, &[later], &NoFaults),
        Err(ApplicationError::Conflict)
    ));
    let generation: i64 = replica
        .read_with(|c| {
            c.query_row(
                "SELECT restore_generation FROM replica_documents",
                [],
                |r| r.get(0),
            )
        })
        .unwrap();
    assert_eq!(generation, 1);
}

#[test]
fn passive_compaction_failure_preserves_the_committed_page() {
    use dohc_engine_collab::{durable, limits::DEFAULT_COMPACTION_THRESHOLD};
    let count = DEFAULT_COMPACTION_THRESHOLD as usize;
    let WideFixture {
        _scratch,
        mut store,
        path,
        rows,
        expected,
    } = wide_fixture(2, 2 * count, false);
    // Fail the first fold regardless of the order of the document map.
    store
        .read_with(|conn| {
            let first = std::sync::atomic::AtomicBool::new(true);
            conn.create_scalar_function(
                "first_fold",
                0,
                rusqlite::functions::FunctionFlags::SQLITE_UTF8,
                move |_| Ok(first.swap(false, std::sync::atomic::Ordering::Relaxed)),
            )?;
            conn.execute_batch(
                "CREATE TEMP TRIGGER fail_one_fold BEFORE INSERT ON ydoc_snapshots
             WHEN NEW.up_to_seq>0 AND first_fold()
             BEGIN SELECT RAISE(ABORT, 'test fold failed'); END;",
            )
        })
        .unwrap();

    let result =
        apply_page(&mut store, "ws", 0, &rows, &NoFaults).expect("page committed before folding");
    assert_eq!(result.applied, rows.len());
    assert_eq!(result.journal_cursor, rows.len() as i64);
    assert_eq!(result.blocked_cursor, None);
    drop(store);

    let mut reopened = EngineStore::open_passive(&path, 1, None, None).unwrap();
    let replay = apply_page(&mut reopened, "ws", 0, &rows, &NoFaults).unwrap();
    assert_eq!((replay.applied, replay.skipped), (0, rows.len()));
    assert_eq!(replay.revision, result.revision);
    assert_eq!(replay.log_cursor, result.log_cursor);
    assert_eq!(replay.journal_cursor, result.journal_cursor);
    let mut deferred = None;
    for (key, owner) in &expected {
        let marker = durable::read_marker(&reopened, key).unwrap().unwrap();
        if marker.head_update_seq > marker.head_snapshot_seq {
            assert!(
                deferred.replace(key).is_none(),
                "the second fold must succeed"
            );
        }
        let actual = reopened
            .read_with(|conn| durable::load_doc_in(conn, key))
            .unwrap();
        assert_eq!(
            actual.project(ContentKind::Richdoc).unwrap().content,
            owner.project(ContentKind::Richdoc).unwrap().content
        );
    }
    let key = deferred.expect("the first fold must have failed");
    durable::compact_after_commit(&mut reopened, key, &NoFaults, 1_000);
    let marker = durable::read_marker(&reopened, key).unwrap().unwrap();
    assert_eq!(marker.head_update_seq, marker.head_snapshot_seq);
}

#[test]
fn passive_crash_between_apply_and_frontier_rolls_back_and_restarts_once() {
    let mut source = fixture_with_binding_generation(true, None, 1);
    bootstrap(&mut source, false).unwrap();
    let (_scratch, path, mut replica) = receiver(&source);
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.apply(&source.bytes).unwrap();
    let previous = initial(&source);
    let first = row(&mut source, 1, &previous, &doc);
    let second = row(&mut source, 2, &first.evidence_digest, &doc);
    let rows = [first, second];
    let crash = Crash(std::sync::atomic::AtomicUsize::new(2));
    assert!(matches!(
        apply_page(&mut replica, "ws", 0, &rows, &crash),
        Err(ApplicationError::Interrupted)
    ));
    drop(replica);
    let mut replica = EngineStore::open_passive(&path, 1, None, None).unwrap();
    assert_eq!(count(&replica, "live_accepted_updates"), 0);
    let result = apply_page(&mut replica, "ws", 0, &rows, &NoFaults).unwrap();
    let replay = apply_page(&mut replica, "ws", 0, &rows, &NoFaults).unwrap();
    assert_eq!(result.journal_cursor, 2);
    assert_eq!(result.revision, replay.revision);
    assert_eq!(count(&replica, "live_accepted_updates"), 2);
    assert_eq!(state(&replica), state(&source.store));
}
