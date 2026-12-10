use super::*;
use crate::{owner_outbox::draft::open_draft_in, DocKey};
use dohc_engine_domain::{VersionedTextStore, WriteText};
use dohc_test_scratch::ScratchDir;

#[test]
#[ignore = "paired release measurement"]
fn measure_adopted_owner_apply_per_row() {
    use crate::owner_outbox::accepted::{apply_frame_in_tx, OwnerAcceptedFrameInput};
    let mut samples = Vec::new();
    for _ in 0..21 {
        let (_dir, mut store, observed, baseline) = fixture();
        let enrollment = input(&store, &observed, baseline.clone());
        enroll(&mut store, &enrollment, &observed.limits).unwrap();
        let observed = store
            .read_with(|conn| super::super::draft::read_observed_in(conn, &observed.binding))
            .unwrap()
            .unwrap();
        let doc = crate::Ydoc::wire();
        doc.apply(&baseline).unwrap();
        let mut position = (
            observed.revision,
            observed.native_head_sequence,
            observed.accepted_cursor,
        );
        let mut elapsed = 0.0;
        for _ in 0..100 {
            let input = OwnerAcceptedFrameInput {
                binding: observed.binding.clone(),
                relay_database_namespace: "relay".into(),
                expected_revision: position.0,
                expected_native_head_sequence: position.1,
                previous_accepted_cursor: position.2,
                journal_cursor: position.2 + 1,
                update_bytes: doc.richdoc_append_paragraph("Applied paragraph."),
            };
            let start = std::time::Instant::now();
            let result = store
                .write_with(&NoFaults, |tx| {
                    apply_frame_in_tx(tx, "workspace", &input, 11)
                })
                .unwrap();
            elapsed += start.elapsed().as_secs_f64() * 1_000_000.0;
            let dohc_engine_storage::TxnOutcome::Committed(r) = result else {
                panic!("committed")
            };
            position = (r.revision, r.native_head_sequence, r.accepted_cursor);
        }
        samples.push(elapsed / 100.0);
    }
    samples.sort_by(f64::total_cmp);
    println!(
        "ADOPTED_APPLY_US_PER_ROW median={} p95={} samples=21 rows=100",
        samples[10], samples[19]
    );
}

fn fixture() -> (ScratchDir, EngineStore, ObservedOwnerBinding, Vec<u8>) {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../tests/owner-source/owner-source-seed.json"
    ))
    .unwrap();
    let original: Vec<u8> = serde_json::from_value(fixture["bytes"].clone()).unwrap();
    fixture_with_source(&original, fixture["markdown"].as_str().unwrap(), "owner.md")
}

fn fixture_with_source(
    original: &[u8],
    markdown: &str,
    path: &str,
) -> (ScratchDir, EngineStore, ObservedOwnerBinding, Vec<u8>) {
    let dir = ScratchDir::new_named("observed-owner-draft").unwrap();
    let mut store = EngineStore::open(&dir.join("engine.db"), 0).unwrap();
    VersionedTextStore::new(&mut store)
        .ensure_main_version("workspace", "main", 0, &NoFaults)
        .unwrap();
    VersionedTextStore::new(&mut store)
        .write_text(
            &WriteText {
                workspace_id: "workspace".into(),
                version_id: "main".into(),
                object_id: "object".into(),
                path: path.into(),
                text: markdown.into(),
                moment_id: "original".into(),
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
    let key = DocKey::new("workspace", "main", "object").unwrap();
    crate::claim_base(
        &mut store,
        &key,
        crate::ContentKind::Richdoc,
        original,
        &NoFaults,
        2,
    )
    .unwrap();
    store
        .write_with(&NoFaults, |tx| {
            tx.execute("UPDATE ydoc_docs SET path=?1", [path]).unwrap();
            Ok::<_, OwnerOutboxError>(())
        })
        .unwrap();
    let (head, checkpoint) = store
        .read_with(|conn| {
            Ok::<_, OwnerOutboxError>((
                crate::read_marker_in(conn, &key)
                    .map_err(collab)?
                    .unwrap()
                    .head_update_seq,
                bounded(&crate::load_doc_in(conn, &key).map_err(collab)?)?,
            ))
        })
        .unwrap();
    let observed = ObservedOwnerBinding {
        binding: LiveObjectBinding {
            workspace_id: "workspace".into(),
            main_version_id: "main".into(),
            object_id: "object".into(),
            lineage_claim_id: hex_sha256(original),
            current_path: path.into(),
            selector_paths: vec![path.into()],
            restore_fence_generation: 0,
        },
        relay_database_namespace: "relay".into(),
        revision: 1,
        accepted_cursor: 0,
        native_head_sequence: head,
        checkpoint_digest: hex_sha256(&checkpoint),
        limits: OwnerOutboxLimits {
            max_pending_bytes: 1_000_000,
            max_pending_age_ms: 60_000,
        },
    };
    (dir, store, observed, checkpoint)
}

fn input(
    store: &EngineStore,
    observed: &ObservedOwnerBinding,
    checkpoint: Vec<u8>,
) -> OwnerEnrollmentInput {
    let host = Ydoc::wire();
    host.apply(&checkpoint).unwrap();
    OwnerEnrollmentInput {
        binding: observed.binding.clone(),
        relay_database_namespace: "relay".into(),
        captured: store
            .read_with(|conn| capture_in(conn, &observed.binding))
            .unwrap(),
        journal_cursor: 9,
        checkpoint,
        host_vector: host.encode_state_vector(),
        recovery: false,
    }
}
fn enroll(
    store: &mut EngineStore,
    input: &OwnerEnrollmentInput,
    limits: &OwnerOutboxLimits,
) -> Result<OwnerDraftDescriptor, OwnerOutboxError> {
    match store.write_with(&NoFaults, |tx| {
        enroll_in_tx(tx, "workspace", input, limits, 10)
    })? {
        TxnOutcome::Committed(draft) => Ok(draft),
        _ => panic!("unexpected fault"),
    }
}
fn remote_changes(store: &EngineStore) -> i64 {
    store
        .read_with(|c| dohc_engine_storage::remote_changes_applied_in(c, "workspace"))
        .unwrap()
}

fn collection_fixture() -> (ScratchDir, EngineStore, ObservedOwnerBinding, Vec<u8>, Ydoc) {
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../tests/owner-source/owner-source-seed.json"
    ))
    .unwrap();
    let original: Vec<u8> = serde_json::from_value(fixture["bytes"].clone()).unwrap();
    let local = Ydoc::with_client_id(1);
    local.apply(&original).unwrap();
    local
        .frontmatter_set("id", "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa")
        .unwrap();
    local.frontmatter_set("title", "Original").unwrap();
    local.frontmatter_set("status", "open").unwrap();
    let markdown = local.project(crate::ContentKind::Richdoc).unwrap().content;
    let (dir, mut store, observed, checkpoint) =
        fixture_with_source(&bounded(&local).unwrap(), &markdown, "tasks/owner.md");
    VersionedTextStore::new(&mut store)
        .write_text(
            &WriteText {
                workspace_id: "workspace".into(),
                version_id: "main".into(),
                object_id: "schema".into(),
                path: "tasks/collection.yaml".into(),
                text: "fields:\n  title:\n    type: text\n  status:\n    type: text\n  priority:\n    type: text\n".into(),
                moment_id: "schema".into(),
                metadata_origin: "user".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    store
        .write_with(&NoFaults, |tx| {
            dohc_engine_domain::reconcile_collections_in_tx(tx, "workspace", "main")
        })
        .unwrap();
    let vector = local.encode_state_vector();
    local.frontmatter_set("title", "Edited title").unwrap();
    local.frontmatter_set("status", "done").unwrap();
    store
        .write_with(&NoFaults, |tx| {
            crate::record_update_in_tx(
                tx,
                &key(&observed.binding).unwrap(),
                &local.diff(&vector).unwrap(),
                Some("person"),
                None,
                3,
            )
        })
        .unwrap();
    (dir, store, observed, checkpoint, local)
}

type FieldHistoryRow = (String, Option<String>, Option<String>, Option<String>);

fn field_history(store: &EngineStore) -> Vec<FieldHistoryRow> {
    store
        .read_with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT field_name,previous_value_json,next_value_json,author_origin_id \
             FROM collection_field_history WHERE workspace_id='workspace' \
               AND version_id='main' AND record_id='rec_aaaaaaaaaaaaaaaaaaaaaaaaaa' \
             ORDER BY history_id",
            )?;
            let rows = stmt
                .query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })?
                .collect::<Result<Vec<_>, _>>();
            rows
        })
        .unwrap()
}

fn assert_visible_fields(
    store: &EngineStore,
    binding: &LiveObjectBinding,
    expected: serde_json::Value,
) {
    store
        .read_with(|conn| {
            let indexed =
                dohc_engine_domain::collections::indexed_collection_record_frontmatter_in_tx(
                    conn,
                    "workspace",
                    "main",
                    "object",
                )
                .unwrap()
                .unwrap();
            assert_eq!(indexed, expected);
            let observed = super::super::draft::read_observed_in(conn, binding)?.unwrap();
            let draft = open_draft_in(conn, binding, observed.revision)?;
            let mut visible = draft.doc.frontmatter_json();
            visible.as_object_mut().unwrap().remove("id");
            assert_eq!(indexed, visible, "the index must follow the visible draft");
            Ok::<_, OwnerOutboxError>(())
        })
        .unwrap();
}

fn accept_field_frame(store: &mut EngineStore, binding: &LiveObjectBinding, bytes: Vec<u8>) {
    use crate::owner_outbox::accepted::{apply_frame_in_tx, OwnerAcceptedFrameInput};
    let observed = store
        .read_with(|conn| super::super::draft::read_observed_in(conn, binding))
        .unwrap()
        .unwrap();
    let input = OwnerAcceptedFrameInput {
        binding: binding.clone(),
        relay_database_namespace: "relay".into(),
        expected_revision: observed.revision,
        expected_native_head_sequence: observed.native_head_sequence,
        previous_accepted_cursor: observed.accepted_cursor,
        journal_cursor: observed.accepted_cursor + 1,
        update_bytes: bytes,
    };
    for _ in 0..2 {
        store
            .write_with(&NoFaults, |tx| {
                apply_frame_in_tx(tx, "workspace", &input, 11)
            })
            .unwrap();
    }
}

fn refuse_field_entry(
    store: &mut EngineStore,
    outbox: &str,
    entry: &super::super::OwnerOutboxEntry,
) {
    let refusal = super::super::OwnerOutboxRefuseInput {
        outbox_id: outbox.into(),
        delivery_id: entry.delivery_id.clone(),
        update_digest: entry.update_digest.clone(),
        reason: "The presser no longer has edit access.".into(),
    };
    for _ in 0..2 {
        store
            .write_with(&NoFaults, |tx| {
                super::super::refuse_entry_in_tx(tx, "workspace", &refusal, 12)
            })
            .unwrap();
    }
    store
        .read_with(|conn| {
            let reason: String = conn
                .query_row(
                    "SELECT terminal_reason FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                    [&entry.delivery_id],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(reason, refusal.reason);
            Ok::<_, OwnerOutboxError>(())
        })
        .unwrap();
}

#[test]
fn first_enrollment_accept_echo_preserves_later_draft_fields_until_refusal() {
    use crate::owner_outbox::draft::{append_draft_cached, OwnerDraftAppendInput};
    let (_dir, mut store, observed, checkpoint, local) = collection_fixture();
    let enrollment = input(&store, &observed, checkpoint);
    let enrolled = enroll(&mut store, &enrollment, &observed.limits).unwrap();
    let initial = bounded(&local).unwrap();
    let mut cache = crate::WriterDocCache::new();
    let input = OwnerDraftAppendInput {
        person_edit: false,
        binding: observed.binding.clone(),
        expected_revision: Some(enrolled.revision),
        append_key: "agent-status".into(),
        update: local.frontmatter_set("status", "blocked").unwrap(),
        now_ms: 11,
        agent_declaration: Some(dohc_engine_domain::AgentDeclaration {
            agent_id: "writer".into(),
            on_behalf_of: Some("person".into()),
            depth: 1,
        }),
        agent_run_id: None,
        automation_declaration: None,
    };
    let entry = append_draft_cached(
        &mut store,
        &mut cache,
        "workspace",
        input.clone(),
        &NoFaults,
    )
    .unwrap();
    append_draft_cached(&mut store, &mut cache, "workspace", input, &NoFaults).unwrap();
    assert_visible_fields(
        &store,
        &observed.binding,
        serde_json::json!({"title":"Edited title", "status":"blocked"}),
    );
    let history = field_history(&store);
    assert_eq!(history.len(), 3);
    assert_eq!(
        history[2],
        (
            "status".into(),
            Some("\"done\"".into()),
            Some("\"blocked\"".into()),
            Some("writer".into())
        )
    );
    accept_field_frame(&mut store, &observed.binding, initial);
    assert_eq!(field_history(&store), history);
    assert_visible_fields(
        &store,
        &observed.binding,
        serde_json::json!({"title":"Edited title", "status":"blocked"}),
    );
    let host = store
        .read_with(|conn| crate::load_doc_in(conn, &key(&observed.binding).unwrap()))
        .unwrap();
    accept_field_frame(
        &mut store,
        &observed.binding,
        host.frontmatter_set("priority", "high").unwrap(),
    );
    let after_remote = field_history(&store);
    assert_eq!(&after_remote[..3], &history);
    assert_eq!(after_remote.len(), 4);
    assert_eq!(
        after_remote[3],
        ("priority".into(), None, Some("\"high\"".into()), None)
    );
    assert_visible_fields(
        &store,
        &observed.binding,
        serde_json::json!({"title":"Edited title", "status":"blocked", "priority":"high"}),
    );
    let pending = super::super::read_pending(&store, "workspace", &entry.outbox_id).unwrap();
    let later = pending
        .entries
        .iter()
        .find(|pending| pending.delivery_id == entry.delivery_id)
        .unwrap();
    refuse_field_entry(&mut store, &entry.outbox_id, later);
    assert_visible_fields(
        &store,
        &observed.binding,
        serde_json::json!({"title":"Edited title", "status":"done", "priority":"high"}),
    );
    let after_refusal = field_history(&store);
    assert_eq!(&after_refusal[..4], &after_remote);
    assert_eq!(after_refusal.len(), 5);
    assert_eq!(
        after_refusal[4],
        (
            "status".into(),
            Some("\"blocked\"".into()),
            Some("\"done\"".into()),
            Some("owner-draft-refusal".into())
        )
    );
}

#[test]
fn converged_enrollment_reopens_without_pending_and_uncertain_retry_discovers_commit() {
    let (dir, mut store, observed, checkpoint) = fixture();
    let input = input(&store, &observed, checkpoint.clone());
    let result = enroll(&mut store, &input, &observed.limits).unwrap();
    assert_eq!(result.pending_bytes, 0);
    assert!(result.outbox_id.is_none());
    assert_eq!(remote_changes(&store), 0, "the host had nothing new");
    assert!(enroll(&mut store, &input, &observed.limits).is_err());
    drop(store);
    let store = EngineStore::open(&dir.join("engine.db"), 11).unwrap();
    assert!(matches!(
        store
            .read_with(|conn| prepare_in(conn, &observed.binding, "relay", false))
            .unwrap(),
        OwnerEnrollmentPreparation::Observed { .. }
    ));
    assert_eq!(
        store
            .read_with(|conn| bounded(&open_draft_in(conn, &observed.binding, 1)?.doc))
            .unwrap(),
        checkpoint
    );
}
#[test]
fn divergent_enrollment_retains_exact_local_state_and_replaces_only_accepted_native_state() {
    let (_dir, mut store, observed, checkpoint) = fixture();
    let key = key(&observed.binding).unwrap();
    let local = Ydoc::wire();
    local.apply(&checkpoint).unwrap();
    let delta = local.richdoc_append_paragraph("private pending edit");
    store
        .write_with(&NoFaults, |tx| {
            crate::record_update_in_tx(tx, &key, &delta, None, None, 3)
        })
        .unwrap();
    let input = input(&store, &observed, checkpoint.clone());
    let local_bytes = bounded(&local).unwrap();
    let result = enroll(&mut store, &input, &observed.limits).unwrap();
    assert_eq!(result.pending_bytes, local_bytes.len() as i64);
    assert_eq!(
        remote_changes(&store),
        0,
        "only this computer's pending edit differs"
    );
    assert!(result.native_head_sequence > input.captured.native_head_sequence);
    store
        .read_with(|conn| {
            assert_eq!(
                bounded(&crate::load_doc_in(conn, &key).map_err(collab)?).unwrap(),
                checkpoint
            );
            assert_eq!(
                bounded(&open_draft_in(conn, &observed.binding, 1)?.doc).unwrap(),
                local_bytes
            );
            let digest: String = conn
                .query_row(
                    "SELECT update_digest FROM owner_ydoc_outbox_entries",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(bounded_blob(conn, &digest).unwrap(), local_bytes);
            let snapshots: i64 = conn
                .query_row(
                    "SELECT count(*) FROM ydoc_snapshots WHERE up_to_seq=0",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(snapshots, 1);
            Ok::<_, OwnerOutboxError>(())
        })
        .unwrap();
}
fn enrolled_with_unsent_draft() -> (
    ScratchDir,
    EngineStore,
    ObservedOwnerBinding,
    Vec<u8>,
    Vec<u8>,
    Vec<u8>,
) {
    let (dir, mut store, observed, checkpoint) = fixture();
    let first = input(&store, &observed, checkpoint.clone());
    enroll(&mut store, &first, &observed.limits).unwrap();
    let draft = Ydoc::wire();
    draft.apply(&checkpoint).unwrap();
    let unsent = draft.richdoc_append_paragraph("unsent before restore");
    store
        .write_with(&NoFaults, |tx| {
            super::super::draft::append_draft_in_tx(
                tx,
                "workspace",
                &observed.binding,
                1,
                "unsent".into(),
                unsent.clone(),
                5,
            )
        })
        .unwrap();
    let host = Ydoc::wire();
    host.apply(&checkpoint).unwrap();
    host.richdoc_append_paragraph("restored on the host");
    (
        dir,
        store,
        observed,
        checkpoint,
        unsent,
        bounded(&host).unwrap(),
    )
}

#[test]
fn explicit_recovery_keeps_old_writes_refused_and_installs_only_the_host_checkpoint() {
    use super::super::draft::{append_draft_in_tx, write_states_in, OwnerDraftWrite};
    let (dir, mut store, observed, checkpoint, unsent, host) = enrolled_with_unsent_draft();
    let (outbox_id, sequence): (String, i64) = store.read_with(|conn| conn.query_row(
        "SELECT outbox_id,sequence FROM owner_ydoc_outbox_entries WHERE append_key='unsent'", [], |r| Ok((r.get(0)?,r.get(1)?)),
    )).unwrap();
    let write = OwnerDraftWrite {
        outbox_id: Some(outbox_id.clone()),
        binding: observed.binding.clone(),
        native_head_sequence: observed.native_head_sequence,
        append_key: "unsent".into(),
    };
    super::super::quarantine(
        &mut store,
        "workspace",
        OwnerOutboxQuarantineInput {
            outbox_id: outbox_id.clone(),
            reason: "stale-binding".into(),
            observed_binding: None,
        },
        20,
    )
    .unwrap();
    assert!(matches!(
        store
            .read_with(|conn| prepare_in(conn, &observed.binding, "relay", false))
            .unwrap(),
        OwnerEnrollmentPreparation::Observed { .. }
    ));
    let captured = match store
        .read_with(|conn| prepare_in(conn, &observed.binding, "relay", true))
        .unwrap()
    {
        OwnerEnrollmentPreparation::Capture { captured } => captured,
        _ => panic!("recovery needs a fresh authenticated cut"),
    };
    let accepted = Ydoc::wire();
    accepted.apply(&host).unwrap();
    let mut recovery = OwnerEnrollmentInput {
        binding: observed.binding.clone(),
        relay_database_namespace: "relay".into(),
        captured,
        journal_cursor: 12,
        checkpoint: host.clone(),
        host_vector: accepted.encode_state_vector(),
        recovery: true,
    };
    recovery.captured.native_head_sequence += 1;
    assert!(enroll(&mut store, &recovery, &observed.limits).is_err());
    assert_eq!(
        super::super::read_pending(&store, "workspace", &outbox_id)
            .unwrap()
            .entries
            .len(),
        1
    );
    recovery.captured.native_head_sequence -= 1;
    recovery.host_vector = vec![0];
    assert!(enroll(&mut store, &recovery, &observed.limits).is_err());
    recovery.host_vector = accepted.encode_state_vector();
    let draft = enroll(&mut store, &recovery, &observed.limits).unwrap();
    assert_eq!(draft.state.as_deref(), Some("active"));
    assert_eq!(draft.pending_bytes, 0);
    let restored = store
        .read_with(|conn| open_draft_in(conn, &observed.binding, draft.revision))
        .unwrap();
    assert_eq!(bounded(&restored.doc).unwrap(), host);
    assert_ne!(bounded(&restored.doc).unwrap(), checkpoint);
    assert_eq!(
        store
            .read_with(|conn| write_states_in(conn, "workspace", std::slice::from_ref(&write)))
            .unwrap(),
        ["not-accepted"]
    );
    let retained: (String, Vec<u8>) = store.read_with(|conn| {
        let (reason, digest): (String, String) = conn.query_row("SELECT terminal_reason,terminal_blob_digest FROM owner_ydoc_outbox_entries WHERE append_key='unsent'", [], |r| Ok((r.get(0)?,r.get(1)?))).unwrap();
        Ok::<_,OwnerOutboxError>((reason, bounded_blob(conn, &digest)?))
    }).unwrap();
    assert_eq!(retained, ("stale-binding".into(), unsent));
    let fresh = restored
        .doc
        .richdoc_append_paragraph("fresh after recovery");
    let appended = committed(
        store
            .write_with(&NoFaults, |tx| {
                append_draft_in_tx(
                    tx,
                    "workspace",
                    &observed.binding,
                    draft.revision,
                    "fresh".into(),
                    fresh,
                    13,
                )
            })
            .unwrap(),
    )
    .unwrap();
    assert!(appended.sequence > sequence);
    let pending = super::super::read_pending(&store, "workspace", &outbox_id).unwrap();
    assert_eq!(pending.entries.len(), 1);
    assert_eq!(pending.entries[0].append_key, "fresh");
    drop(store);
    let reopened = EngineStore::open(&dir.join("engine.db"), 14).unwrap();
    assert_eq!(
        reopened
            .read_with(|conn| write_states_in(conn, "workspace", &[write]))
            .unwrap(),
        ["not-accepted"]
    );
    assert!(
        enroll(
            &mut EngineStore::open(&dir.join("engine.db"), 15).unwrap(),
            &recovery,
            &observed.limits
        )
        .is_err(),
        "an active queue cannot silently reset"
    );
}

fn next_generation(observed: &ObservedOwnerBinding) -> LiveObjectBinding {
    LiveObjectBinding {
        restore_fence_generation: observed.binding.restore_fence_generation + 1,
        ..observed.binding.clone()
    }
}

#[test]
#[ignore = "manual first-enrollment guard timing"]
fn measure_prepare_stop_guard() {
    let (_dir, store, observed, _) = fixture();
    let binding = &observed.binding;
    store.read_with(|conn| {
        let baseline = || {
            validate_identifier("relay", "invalid relay namespace").unwrap();
            assert!(super::super::draft::descriptor_for_key_in(conn, &key(binding).unwrap()).unwrap().is_none());
            binding.validate_canonical().unwrap();let key = key(binding).unwrap();
            let configured:bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM live_device_application_bindings WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3)",params![key.workspace_id,key.version_id,key.object_id],|r|r.get(0)).unwrap();
            assert!(!configured && !super::super::has_adopted_owner_in(conn,&key).unwrap());
            super::super::draft::require_ordinary_write(conn,&key).unwrap();
            crate::live_update_application::require_restore_open(conn,&key).unwrap();
            let marker = crate::read_marker_in(conn,&key).unwrap().unwrap();
            assert_eq!(marker.content_kind,crate::ContentKind::Richdoc);assert_eq!(marker.regime,crate::Regime::Replicated);
            assert_eq!(marker.lineage_claim_id.as_ref(),Some(&binding.lineage_claim_id));assert_eq!(marker.path.as_ref(),Some(&binding.current_path));
            let doc = crate::load_doc_in(conn,&key).unwrap();assert!(!doc.has_pending_dependencies());
            std::hint::black_box(OwnerEnrollmentCapture {native_head_sequence:marker.head_update_seq,local_state_digest:hex_sha256(&bounded(&doc).unwrap())});
        };
        for _ in 0..100 {baseline();std::hint::black_box(prepare_in(conn,binding,"relay",false).unwrap());}
        for round in 0..5 {
            let time = |guard: bool| {let start = std::time::Instant::now();for _ in 0..1_000 {if guard {std::hint::black_box(prepare_in(conn,binding,"relay",false).unwrap());} else {baseline();}} start.elapsed().as_secs_f64()*1_000.0};
            let (before,after) = if round%2==0 {(time(false),time(true))} else {let after=time(true);(time(false),after)};
            println!("prepare_stop_guard round={round} samples=1000 baseline_ms={before:.3} guarded_ms={after:.3}");
        }
        Ok::<_, OwnerOutboxError>(())
    }).unwrap();
}

#[test]
fn restore_generation_refuses_another_namespace_or_document_identity() {
    let (_dir, store, observed, ..) = enrolled_with_unsent_draft();
    let next = next_generation(&observed);
    let moved = LiveObjectBinding {
        current_path: "other.md".into(),
        selector_paths: vec!["other.md".into()],
        ..next.clone()
    };
    let same_generation = LiveObjectBinding {
        restore_fence_generation: observed.binding.restore_fence_generation,
        ..moved.clone()
    };
    store
        .read_with(|conn| {
            assert!(prepare_in(conn, &next, "other-relay", false).is_err());
            assert!(prepare_in(conn, &moved, "relay", false).is_err());
            assert!(prepare_in(conn, &same_generation, "relay", false).is_err());
            Ok::<_, OwnerOutboxError>(())
        })
        .unwrap();
}

#[test]
fn accepted_collection_replay_storage_error_rolls_back_the_frame() {
    use crate::owner_outbox::accepted::{apply_frame_in_tx, OwnerAcceptedFrameInput};
    use rusqlite::hooks::{AuthAction, AuthContext, Authorization};
    use std::sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    };
    let (_dir, mut store, observed, checkpoint, _) = collection_fixture();
    let enrollment = input(&store, &observed, checkpoint.clone());
    enroll(&mut store, &enrollment, &observed.limits).unwrap();
    let history = field_history(&store);
    let before = store
        .read_with(|conn| super::super::draft::read_observed_in(conn, &observed.binding))
        .unwrap()
        .unwrap();
    let host = Ydoc::wire();
    host.apply(&checkpoint).unwrap();
    let frame = OwnerAcceptedFrameInput {
        binding: observed.binding.clone(),
        relay_database_namespace: "relay".into(),
        expected_revision: before.revision,
        expected_native_head_sequence: before.native_head_sequence,
        previous_accepted_cursor: before.accepted_cursor,
        journal_cursor: before.accepted_cursor + 1,
        update_bytes: host.frontmatter_set("priority", "high").unwrap(),
    };
    let denied = Arc::new(AtomicBool::new(false));
    let captured = denied.clone();
    store
        .hooks_with(|conn| {
            conn.authorizer(Some(move |ctx: AuthContext<'_>| {
                if matches!(
                    ctx.action,
                    AuthAction::Read {
                        table_name: "owner_ydoc_outbox_entries",
                        column_name: "byte_length"
                    }
                ) && !captured.swap(true, Ordering::SeqCst)
                {
                    Authorization::Deny
                } else {
                    Authorization::Allow
                }
            }))
        })
        .unwrap();
    let result = store.write_with(&NoFaults, |tx| {
        apply_frame_in_tx(tx, "workspace", &frame, 20)
    });
    store
        .hooks_with(|conn| conn.authorizer(None::<fn(AuthContext<'_>) -> Authorization>))
        .unwrap();
    assert!(denied.load(Ordering::SeqCst));
    assert!(matches!(result, Err(OwnerOutboxError::Storage(_))));
    let after = store
        .read_with(|conn| super::super::draft::read_observed_in(conn, &observed.binding))
        .unwrap()
        .unwrap();
    assert_eq!(
        (
            after.revision,
            after.accepted_cursor,
            after.native_head_sequence,
            after.checkpoint_digest
        ),
        (
            before.revision,
            before.accepted_cursor,
            before.native_head_sequence,
            before.checkpoint_digest
        )
    );
    assert_eq!(field_history(&store), history);
    assert_eq!(
        store.table_row_count("ydoc_owner_applied_frames").unwrap(),
        0
    );
    assert_visible_fields(
        &store,
        &observed.binding,
        serde_json::json!({"title":"Edited title","status":"done"}),
    );
    accept_field_frame(&mut store, &observed.binding, frame.update_bytes);
    assert_visible_fields(
        &store,
        &observed.binding,
        serde_json::json!({"title":"Edited title","status":"done","priority":"high"}),
    );
}

fn edited_elsewhere(state: &[u8], edit: impl FnOnce(&yrs::Doc)) -> Vec<u8> {
    use yrs::updates::decoder::Decode as _;
    use yrs::{ReadTxn, Transact};
    let other = yrs::Doc::with_client_id(7);
    other
        .transact_mut()
        .apply_update(yrs::Update::decode_v1(state).unwrap())
        .unwrap();
    let before = other.transact().state_vector();
    edit(&other);
    let after = other.transact();
    after.encode_state_as_update_v1(&before)
}

fn draft_edit(
    observed: &ObservedOwnerBinding,
    revision: i64,
    append_key: &str,
    update: Vec<u8>,
) -> crate::owner_outbox::draft::OwnerDraftAppendInput {
    crate::owner_outbox::draft::OwnerDraftAppendInput {
        person_edit: true,
        binding: observed.binding.clone(),
        expected_revision: Some(revision),
        append_key: append_key.into(),
        update,
        now_ms: 11,
        agent_declaration: None,
        agent_run_id: None,
        automation_declaration: None,
    }
}

#[test]
fn a_format_two_owner_draft_refuses_an_edit_under_body_and_takes_a_typed_letter() {
    use crate::owner_outbox::draft::append_draft_cached;
    use yrs::{Text, Transact, XmlFragment};
    let note = crate::ydoc::format_two_note_for_test("A note.\n");
    let markdown = note.project(crate::ContentKind::Richdoc).unwrap().content;
    let (_dir, mut store, observed, checkpoint) =
        fixture_with_source(&note.encode_full_state(), &markdown, "owner.md");
    let enrollment = input(&store, &observed, checkpoint.clone());
    let enrolled = enroll(&mut store, &enrollment, &observed.limits).unwrap();
    let mut cache = crate::WriterDocCache::new();
    let under_body = edited_elsewhere(&checkpoint, |doc| {
        let body = doc.get_or_insert_xml_fragment(crate::ROOT_BODY);
        body.insert(&mut doc.transact_mut(), 0, yrs::XmlTextPrelim::new("Typed"));
    });
    let entries = store.table_row_count("owner_ydoc_outbox_entries").unwrap();
    let refused = append_draft_cached(
        &mut store,
        &mut cache,
        "workspace",
        draft_edit(&observed, enrolled.revision, "under-body", under_body),
        &NoFaults,
    );
    assert!(
        matches!(refused, Err(OwnerOutboxError::InvalidInput(_))),
        "{refused:?}"
    );
    assert_eq!(
        store.table_row_count("owner_ydoc_outbox_entries").unwrap(),
        entries
    );
    let typed = edited_elsewhere(&checkpoint, |doc| {
        let sequence = doc.get_or_insert_text(crate::ydoc::ROOT_SEQUENCE);
        sequence.insert(&mut doc.transact_mut(), 1, "z");
    });
    append_draft_cached(
        &mut store,
        &mut cache,
        "workspace",
        draft_edit(&observed, enrolled.revision, "typed", typed),
        &NoFaults,
    )
    .expect("a typed letter appends");
}
