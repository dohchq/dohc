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

pub(in crate::owner_outbox) fn fixture() -> (ScratchDir, EngineStore, ObservedOwnerBinding, Vec<u8>)
{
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
            .read_with(|conn| capture(conn, &observed.binding, false))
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
fn accepting_a_retry_restores_the_waiting_draft_fields() {
    use crate::owner_outbox::draft::{append_draft_cached, OwnerDraftAppendInput};

    let (_dir, mut store, observed, checkpoint, local) = collection_fixture();
    let enrollment = input(&store, &observed, checkpoint);
    let enrolled = enroll(&mut store, &enrollment, &observed.limits).unwrap();
    let other = Ydoc::with_client_id(2);
    other.apply(&bounded(&local).unwrap()).unwrap();
    let mut cache = crate::WriterDocCache::new();
    append_draft_cached(
        &mut store,
        &mut cache,
        "workspace",
        OwnerDraftAppendInput {
            person_edit: true,
            binding: observed.binding.clone(),
            expected_revision: Some(enrolled.revision),
            append_key: "waiting".into(),
            update: other.frontmatter_set("status", "blocked").unwrap(),
            now_ms: 11,
            agent_declaration: None,
            agent_run_id: None,
            automation_declaration: None,
        },
        &NoFaults,
    )
    .unwrap();
    let parent = store
        .read_with(|conn| find_parent_for_binding(conn, &observed.binding))
        .unwrap()
        .unwrap();
    let pending = read_pending(&store, "workspace", &parent.outbox_id).unwrap();
    assert_eq!(pending.entries.len(), 2);
    let head = &pending.entries[0];
    quarantine(
        &mut store,
        "workspace",
        OwnerOutboxQuarantineInput {
            outbox_id: parent.outbox_id.clone(),
            reason: "invalid-update".into(),
            observed_binding: None,
        },
        12,
    )
    .unwrap();
    retry(
        &mut store,
        "workspace",
        OwnerOutboxRetryInput {
            outbox_id: parent.outbox_id.clone(),
            binding: observed.binding.clone(),
        },
    )
    .unwrap();
    let receipt = OwnerDeliveryReceipt {
        delivery_id: head.delivery_id.clone(),
        update_digest: head.update_digest.clone(),
        journal_cursor: enrollment.journal_cursor + 1,
        accepting_host_epoch: 1,
    };
    let result = acknowledge_taken(
        &mut store,
        &mut cache,
        "workspace",
        &parent.outbox_id,
        &receipt,
    )
    .unwrap();
    assert!(result.pending_bytes > 0);
    assert_visible_fields(
        &store,
        &observed.binding,
        serde_json::json!({"title":"Edited title","status":"blocked"}),
    );
    // A later title needs the taken title's clocks, but is independent
    // of the waiting status from another client.
    let title = local.frontmatter_set("title", "Newest").unwrap();
    store
        .write_with(&NoFaults, |tx| {
            draft::append_draft_in_tx(
                tx,
                "workspace",
                &observed.binding,
                enrolled.revision,
                "newest".into(),
                title.clone(),
                12,
            )
        })
        .unwrap();
    assert_visible_fields(
        &store,
        &observed.binding,
        serde_json::json!({"title":"Newest","status":"blocked"}),
    );
    let history = field_history(&store);
    refuse_field_entry(&mut store, &parent.outbox_id, &pending.entries[1]);
    assert_visible_fields(
        &store,
        &observed.binding,
        serde_json::json!({"title":"Newest","status":"done"}),
    );
    assert_eq!(field_history(&store).len(), history.len() + 1);
}

#[test]
fn taken_fields_stay_indexed_until_the_host_saves_them() {
    let (_dir, mut store, observed, checkpoint, _local) = collection_fixture();
    let host = Ydoc::wire();
    host.apply(&checkpoint).unwrap();
    let enrollment = input(&store, &observed, checkpoint);
    enroll(&mut store, &enrollment, &observed.limits).unwrap();
    let parent = store
        .read_with(|conn| find_parent_for_binding(conn, &observed.binding))
        .unwrap()
        .unwrap();
    let pending = read_pending(&store, "workspace", &parent.outbox_id).unwrap();
    let edit = &pending.entries[0];
    let receipt = OwnerDeliveryReceipt {
        delivery_id: edit.delivery_id.clone(),
        update_digest: edit.update_digest.clone(),
        journal_cursor: enrollment.journal_cursor + 2,
        accepting_host_epoch: 1,
    };
    let mut cache = crate::WriterDocCache::new();
    acknowledge_taken(
        &mut store,
        &mut cache,
        "workspace",
        &parent.outbox_id,
        &receipt,
    )
    .unwrap();
    let history = field_history(&store);
    accept_field_frame(
        &mut store,
        &observed.binding,
        host.frontmatter_set("priority", "high").unwrap(),
    );
    assert_visible_fields(
        &store,
        &observed.binding,
        serde_json::json!({"title":"Edited title","status":"done","priority":"high"}),
    );
    assert_eq!(field_history(&store).len(), history.len() + 1);

    // Pausing puts the unsaved fields in the copy, not the original record.
    let pause = release::OwnerPauseInput {
        binding: observed.binding.clone(),
        applied_cursor: enrollment.journal_cursor + 1,
        row_cursor: enrollment.journal_cursor + 1,
        copy_path: "tasks/owner (unsaved edits).md".into(),
        kept_snapshot: None,
        room_copy: None,
        now_ms: 15,
    };
    release::pause_cached(&mut store, &mut cache, &pause, &NoFaults).unwrap();
    let (_, bytes) = store
        .read_with(|conn| release::paused_copy_in(conn, &key(&observed.binding)?))
        .unwrap()
        .unwrap();
    assert!(String::from_utf8(bytes).unwrap().contains("Edited title"));
    let fields = store
        .read_with(|conn| {
            dohc_engine_domain::collections::indexed_collection_record_frontmatter_in_tx(
                conn,
                "workspace",
                "main",
                "object",
            )
        })
        .unwrap()
        .unwrap();
    assert_eq!(
        fields,
        serde_json::json!({"title":"Original","status":"open","priority":"high"})
    );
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
