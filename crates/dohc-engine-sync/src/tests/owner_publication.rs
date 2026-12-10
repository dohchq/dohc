use super::*;
use dohc_engine_collab::{
    ContentKind, DocKey, Ydoc,
    owner_outbox::{
        OwnerOutboxLimits,
        accepted::{OwnerAcceptedFrameInput, apply_frame_in_tx},
        draft::{ObservedOwnerBinding, install_observed_binding_in_tx},
    },
};

pub(crate) fn fixture() -> (ScratchDir, EngineStore, ObservedOwnerBinding, Vec<u8>) {
    fixture_at("owner.md")
}

fn fixture_at(path: &str) -> (ScratchDir, EngineStore, ObservedOwnerBinding, Vec<u8>) {
    let (dir, _, mut store) = open_store();
    seed_identity(&mut store);
    VersionedTextStore::new(&mut store)
        .ensure_main_version("ws", "main", 0, &NoFaults)
        .unwrap();
    let fixture: serde_json::Value = serde_json::from_str(include_str!(
        "../../../dohc-engine-collab/tests/owner-source/owner-source-seed.json"
    ))
    .unwrap();
    let original: Vec<u8> = serde_json::from_value(fixture["bytes"].clone()).unwrap();
    seed_text_head(
        &mut store,
        "owner",
        path,
        fixture["markdown"].as_str().unwrap(),
    );
    let key = DocKey::new("ws", "main", "owner").unwrap();
    dohc_engine_collab::claim_base(
        &mut store,
        &key,
        ContentKind::Richdoc,
        &original,
        &NoFaults,
        2,
    )
    .unwrap();
    let doc = Ydoc::wire();
    doc.apply(&original).unwrap();
    let checkpoint = doc.encode_full_state();
    let head = store
        .read_with(|conn| dohc_engine_collab::read_marker_in(conn, &key))
        .unwrap()
        .unwrap()
        .head_update_seq;
    let observed = ObservedOwnerBinding {
        binding: dohc_engine_collab::LiveObjectBinding {
            workspace_id: "ws".into(),
            main_version_id: "main".into(),
            object_id: "owner".into(),
            lineage_claim_id: dohc_engine_storage::hex_sha256(&original),
            current_path: path.into(),
            selector_paths: vec![path.into()],
            restore_fence_generation: 0,
        },
        relay_database_namespace: "relay".into(),
        revision: 1,
        accepted_cursor: 0,
        native_head_sequence: head,
        checkpoint_digest: dohc_engine_storage::hex_sha256(&checkpoint),
        limits: OwnerOutboxLimits {
            max_pending_bytes: 1_000_000,
            max_pending_age_ms: 60_000,
        },
    };
    store
        .write_with(&NoFaults, |tx| {
            tx.execute("UPDATE ydoc_docs SET path=?1", [path]).unwrap();
            install_observed_binding_in_tx(tx, "ws", &observed, &checkpoint)
        })
        .unwrap();
    (dir, store, observed, checkpoint)
}
fn candidate(
    store: &mut EngineStore,
    observed: &ObservedOwnerBinding,
    bytes: &[u8],
    seq: i64,
) -> ReplicationEnvelope {
    let digest = store
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::put_binary_blob(tx, bytes)
        })
        .unwrap();
    let TxnOutcome::Committed(digest) = digest else {
        panic!("fault");
    };
    envelope(
        "local",
        seq,
        "ydoc.update",
        json!({"versionId":"main","objectId":"owner","path":"owner.md","contentKind":"richdoc","lineageClaimId":observed.binding.lineage_claim_id,"updateBlobSha256":digest}),
    )
}
#[tokio::test]
async fn released_owner_accepts_an_ordinary_peer_update_through_replication() {
    use dohc_engine_collab::owner_outbox::release;
    let (dir, mut store, observed, checkpoint) = fixture();
    let key = DocKey::new("ws", "main", "owner").unwrap();
    store
        .write_with(&NoFaults, |tx| {
            release::request_in_tx(tx, &key, true, 20)?;
            release::release_in_tx(
                tx,
                &observed.binding,
                Some(observed.accepted_cursor),
                None,
                "person",
                21,
                |_, _, _, _, _| Ok(()),
            )
        })
        .unwrap();
    let peer = Ydoc::wire();
    peer.apply(&checkpoint).unwrap();
    let update = peer.richdoc_append_paragraph("ordinary peer after Stop");
    let mut op = candidate(&mut store, &observed, &update, 0);
    op.origin_id = "peer".into();
    op.relay_seq = Some(2);
    let mut cache = dohc_engine_collab::WriterDocCache::new();
    cache.reader_resolver = Some(std::sync::Arc::new(
        dohc_engine_collab::reader_resolver::ReaderResolver::new(std::sync::Arc::new(
            dohc_engine_reader::Reader::new(Some(super::markdown_write_hold::witness_reader(
                &dir,
                "witness-safe",
            ))),
        )),
    ));
    let result = loop {
        match apply_ydoc_envelope(&mut store, &mut cache, &op, &NoFaults, &NoLiveLeases) {
            Ok(result) => break result,
            Err(SyncError::MarkdownWitnessCheckPending { pending, .. }) => pending.resolve().await,
            Err(error) => panic!("{error:?}"),
        }
    };
    assert!(matches!(result.primary, ApplyDisposition::Applied(_)));
    assert!(result.refusals.is_empty());
    store
        .read_with(|conn| {
            let doc = dohc_engine_collab::load_doc_in(conn, &key).unwrap();
            assert!(
                doc.project(ContentKind::Richdoc)
                    .unwrap()
                    .content
                    .contains("ordinary peer after Stop")
            );
            Ok::<_, SyncError>(())
        })
        .unwrap();
}

#[test]
fn prefix_stops_before_private_bytes_then_releases_exact_contained_state() {
    let (_dir, mut store, observed, checkpoint) = fixture();
    let doc = Ydoc::wire();
    doc.apply(&checkpoint).unwrap();
    let update = doc.richdoc_append_paragraph("private edit");
    let op = candidate(&mut store, &observed, &update, 1);
    let safe = envelope("local", 0, "chat.message.append", json!({}));
    let tail = envelope("local", 2, "chat.message.append", json!({}));
    let ops = vec![safe, op.clone(), tail];
    let prefix = owner_publication_prefix(&store, "ws", &ops, 1_000_000).unwrap();
    assert_eq!(prefix.allowed_ops, 1);
    assert_eq!(prefix.pending.unwrap().origin_seq, 1);
    store
        .write_with(&NoFaults, |tx| {
            apply_frame_in_tx(
                tx,
                "ws",
                &OwnerAcceptedFrameInput {
                    binding: observed.binding.clone(),
                    relay_database_namespace: "relay".into(),
                    expected_revision: 1,
                    expected_native_head_sequence: observed.native_head_sequence,
                    previous_accepted_cursor: 0,
                    journal_cursor: 1,
                    update_bytes: update,
                },
                3,
            )
        })
        .unwrap();
    assert_eq!(
        owner_publication_prefix(&store, "ws", &ops, 1_000_000)
            .unwrap()
            .allowed_ops,
        3
    );
    assert_eq!(
        owner_publication_prefix(&store, "ws", &ops, 0)
            .unwrap()
            .allowed_ops,
        1
    );
    let mut named = op;
    named.payload["versionId"] = json!("independent-version");
    assert_eq!(
        owner_publication_prefix(&store, "ws", &[named], 0)
            .unwrap()
            .allowed_ops,
        1
    );
}
#[test]
fn moment_before_and_fork_snapshots_need_exact_projection_proof() {
    let (_dir, store, observed, checkpoint) = fixture();
    let doc = Ydoc::wire();
    doc.apply(&checkpoint).unwrap();
    let accepted = dohc_engine_storage::hex_sha256(
        doc.project(ContentKind::Richdoc)
            .unwrap()
            .content
            .as_bytes(),
    );
    let private = dohc_engine_storage::hex_sha256(b"unadmitted snapshot");
    let moment = envelope(
        "local",
        1,
        "moment.append",
        json!({"versionId":"main","objectId":"owner","path":"owner.md","payloadAfterBlobSha256":accepted,"payloadBeforeBlobSha256":private}),
    );
    assert_eq!(
        owner_publication_prefix(&store, "ws", &[moment], 1_000_000)
            .unwrap()
            .allowed_ops,
        0
    );
    let fork = version_create_with_shipped_snapshots(
        "local",
        "branch",
        vec![shipped_text_snapshot(
            &observed.binding.object_id,
            "owner.md",
            &private,
        )],
    );
    assert_eq!(
        owner_publication_prefix(&store, "ws", &[fork], 1_000_000)
            .unwrap()
            .allowed_ops,
        0
    );
}

#[test]
fn workspace_push_reports_and_resumes_an_accepted_prefix_limited_by_proof_budget() {
    let (_dir, mut store, observed, checkpoint) = fixture();
    for sequence in 0..2 {
        let op = candidate(&mut store, &observed, &checkpoint, sequence);
        journal_local_replication_op(
            &mut store,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            "ydoc.update",
            &op.payload,
            10 + sequence,
            &NoFaults,
        )
        .unwrap();
    }
    let client = RelaySyncClient::new(FakeRelay::default());
    for (pass, expected_more) in [(0, true), (1, false)] {
        let outcome = client
            .push_workspace(
                &mut store,
                "ws",
                &NoFaults,
                &crate::NoLiveLeases,
                12 + pass,
                checkpoint.len() * 2,
            )
            .unwrap();
        let SyncPassOutcome::Complete {
            pushed,
            has_more,
            owner_admission_pending,
            ..
        } = outcome
        else {
            panic!("push did not complete");
        };
        assert_eq!(pushed, if expected_more { 2 } else { 1 });
        assert_eq!(has_more, expected_more);
        assert!(owner_admission_pending.is_empty());
        assert_eq!(read_pushed_seq(&store, "ws", "local").unwrap(), pass + 1);
    }
    let pushes = client.transport().pushes.lock().unwrap();
    let sent: Vec<_> = pushes
        .iter()
        .flat_map(|push| &push.ops)
        .map(|op| op.origin_seq)
        .collect();
    assert_eq!(sent, [0, 1, 2]);
}

#[test]
fn kept_current_resolution_checks_each_heads_own_content() {
    use crate::conflict_resolve_v1::*;
    use dohc_engine_storage::hex_sha256;
    let (_dir, store, _observed, checkpoint) = fixture();
    let doc = Ydoc::wire();
    doc.apply(&checkpoint).unwrap();
    let text = doc.project(ContentKind::Richdoc).unwrap().content;
    let current = HeadV1::Present(PresentHeadV1 {
        path_ref: 0,
        object_id: "owner".into(),
        latest_moment_id: "current".into(),
        content_kind: HeadContentKindV1::Text,
        blob_sha256: hex_sha256(text.as_bytes()),
        byte_length: text.len() as i64,
        updated_at_ms: 1,
    });
    let incoming = HeadV1::Present(PresentHeadV1 {
        path_ref: 0,
        object_id: "incoming-object".into(),
        latest_moment_id: "incoming".into(),
        content_kind: HeadContentKindV1::Text,
        blob_sha256: hex_sha256(b"other device"),
        byte_length: 12,
        updated_at_ms: 2,
    });
    let payload = ConflictResolveV1 {
        workspace_id: "ws".into(),
        conflict_id: "conflict".into(),
        chosen_from: ResolveChoiceV1::Current,
        resolution: ResolutionV1::KeptCurrent,
        target_version_id: "main".into(),
        source_version_id: "peer".into(),
        paths: vec!["owner.md".into()],
        current: current.clone(),
        incoming,
        result: current,
        effect_context: EffectContextV1 {
            recorded_at_ms: 3,
            metadata: MetadataV1 {
                origin: "sync".into(),
                summary: None,
                correlation_id: None,
            },
            author: None,
            current_object_created_at_ms: Some(0),
            result_object_created_at_ms: Some(0),
        },
        effects: vec![],
        lineage_transition: None,
        exported_before: None,
    };
    let built = build_conflict_resolve_v1(payload.clone()).unwrap();
    let mut op = envelope("local", 1, "conflict.resolve", built.value);
    op.recorded_at_ms = 3;
    assert_eq!(
        owner_publication_prefix(&store, "ws", &[op], 1_000_000)
            .unwrap()
            .allowed_ops,
        1
    );

    let mut private = payload;
    if let HeadV1::Present(head) = &mut private.current {
        head.blob_sha256 = hex_sha256(b"private owner work");
    }
    private.result = private.current.clone();
    let mut op = envelope(
        "local",
        2,
        "conflict.resolve",
        build_conflict_resolve_v1(private).unwrap().value,
    );
    op.recorded_at_ms = 3;
    assert_eq!(
        owner_publication_prefix(&store, "ws", &[op], 1_000_000)
            .unwrap()
            .allowed_ops,
        0
    );
}

#[test]
fn current_checkpoint_echo_requires_exact_binding_and_retained_blob_integrity() {
    use dohc_engine_collab::owner_outbox::publication::contains_observed_update_in;
    let (_dir, mut store, observed, checkpoint) = fixture();
    let key = DocKey::new("ws", "main", "owner").unwrap();
    store
        .read_with(|conn| {
            assert_eq!(
                contains_observed_update_in(
                    conn,
                    &key,
                    "owner.md",
                    &observed.binding.lineage_claim_id,
                    &checkpoint
                )
                .unwrap(),
                Some(true)
            );
            assert_eq!(
                contains_observed_update_in(
                    conn,
                    &key,
                    "other.md",
                    &observed.binding.lineage_claim_id,
                    &checkpoint
                )
                .unwrap(),
                Some(false)
            );
            assert_eq!(
                contains_observed_update_in(conn, &key, "owner.md", &"f".repeat(64), &checkpoint)
                    .unwrap(),
                Some(false)
            );
            Ok::<_, SyncError>(())
        })
        .unwrap();
    let op = candidate(&mut store, &observed, &checkpoint, 0);
    assert_eq!(
        owner_publication_prefix(
            &store,
            "ws",
            std::slice::from_ref(&op),
            checkpoint.len() * 2
        )
        .unwrap()
        .allowed_ops,
        1
    );
    // Same declared digest and byte length, changed persisted bytes: digest-only lookup is unsafe.
    let mut corrupt = checkpoint.clone();
    corrupt[0] ^= 1;
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE binary_blobs SET bytes=?1 WHERE sha256=?2",
                rusqlite::params![corrupt, observed.checkpoint_digest],
            )
            .unwrap();
            Ok::<_, SyncError>(())
        })
        .unwrap();
    store
        .read_with(|conn| {
            assert!(
                contains_observed_update_in(
                    conn,
                    &key,
                    "owner.md",
                    &observed.binding.lineage_claim_id,
                    &checkpoint
                )
                .is_err()
            );
            Ok::<_, SyncError>(())
        })
        .unwrap();
    let refused = owner_publication_prefix(&store, "ws", &[op], checkpoint.len() * 2).unwrap();
    assert_eq!(refused.allowed_ops, 0);
    assert!(refused.pending.is_some());
    assert!(!refused.budget_exhausted);
}

fn folder_check(store: &EngineStore, folder: &str) -> Option<crate::LivePageUnderFolder> {
    store
        .read_with(|conn| crate::live_page_under_folder(conn, "ws", "main", folder))
        .unwrap()
}

#[test]
fn an_owned_page_refuses_a_move_of_each_folder_above_it() {
    let (_dir, store, _, _) = fixture_at("notes/box/inner/owner.md");
    for folder in ["notes/box/inner", "notes/box", "notes"] {
        assert_eq!(
            folder_check(&store, folder),
            Some(crate::LivePageUnderFolder::Owned),
            "{folder}"
        );
    }
    for path in [
        "notes/box/inner/owner.md",
        "notes/bo",
        "notes/box/in",
        "other",
    ] {
        assert_eq!(folder_check(&store, path), None, "{path}");
    }
    let (_dir, store, _, _) = fixture_at("notes/box2/owner.md");
    assert_eq!(folder_check(&store, "notes/box"), None);
}

fn page_check(store: &EngineStore, path: &str) -> bool {
    store
        .read_with(|conn| crate::live_page_owned(conn, "ws", "main", path))
        .unwrap()
}

#[test]
fn an_owned_page_refuses_its_own_move() {
    let (_dir, mut store, _, _) = fixture_at("notes/box/owner.md");
    seed_text_head(&mut store, "plain", "notes/box/plain.md", "plain");
    assert!(page_check(&store, "notes/box/owner.md"));
    for path in [
        "notes/box/plain.md",
        "notes/box",
        "notes/box/owner",
        "other.md",
    ] {
        assert!(!page_check(&store, path), "{path}");
    }
    assert_eq!(
        folder_check(&store, "notes/box"),
        Some(crate::LivePageUnderFolder::Owned)
    );
}

#[test]
fn a_released_owned_page_moves() {
    use dohc_engine_collab::owner_outbox::release;
    let (_dir, mut store, observed, _) = fixture_at("notes/owner.md");
    let key = DocKey::new("ws", "main", "owner").unwrap();
    store
        .write_with(&NoFaults, |tx| {
            release::request_in_tx(tx, &key, true, 20)?;
            release::release_in_tx(
                tx,
                &observed.binding,
                Some(observed.accepted_cursor),
                None,
                "person",
                21,
                |_, _, _, _, _| Ok(()),
            )
        })
        .unwrap();
    assert!(!page_check(&store, "notes/owner.md"));
    assert_eq!(folder_check(&store, "notes"), None);
}

/// A 167.1 build deleted an owner-bound page and its lineage but kept its
/// owner rows. The queued delete waited for owner admission and held back the
/// moments after it. The writable open's sweep closes the binding, and then
/// the delete, B and C publish.
#[test]
fn a_stuck_167_1_delete_and_the_moments_after_it_publish_after_the_sweep() {
    use dohc_engine_collab::owner_outbox::{
        OwnerOutboxError,
        retirement::{close_retired_in_tx, stranded_in},
    };
    let (_dir, mut store, _observed, _checkpoint) = fixture();
    let owner_text: String = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT blob_sha256 FROM snapshots WHERE object_id='owner'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    let journal = |store: &mut EngineStore, payload: serde_json::Value, now_ms: i64| {
        let TxnOutcome::Committed(seq) = journal_local_replication_op(
            store,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            "moment.append",
            &payload,
            now_ms,
            &NoFaults,
        )
        .unwrap() else {
            panic!("the moment must commit")
        };
        seq
    };
    let delete = journal(
        &mut store,
        json!({
            "versionId": "main", "objectId": "owner", "path": "owner.md", "operation": "delete",
            "payloadBeforePath": "owner.md", "payloadBeforeBlobSha256": owner_text,
            "payloadAfterPath": "owner.md", "payloadAfterBlobSha256": owner_text,
            "beforePath": "owner.md", "beforeBlobSha256": owner_text,
        }),
        10,
    );
    let mut later = Vec::new();
    for (object, path, text) in [("b", "notes/b.md", "# B\n"), ("c", "notes/c.md", "# C\n")] {
        let digest = seed_text_head(&mut store, object, path, text);
        later.push((
            digest.clone(),
            journal(
                &mut store,
                json!({
                    "versionId": "main", "objectId": object, "path": path, "operation": "write",
                    "payloadBeforePath": null, "payloadBeforeBlobSha256": null,
                    "payloadAfterBlobSha256": digest, "beforeBlobSha256": "",
                }),
                11,
            ),
        ));
    }
    store
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(
                "DELETE FROM ydoc_updates WHERE object_id='owner';
                 DELETE FROM ydoc_snapshots WHERE object_id='owner';
                 DELETE FROM ydoc_deferred_updates WHERE object_id='owner';
                 DELETE FROM ydoc_base_relay_candidates WHERE object_id='owner';
                 DELETE FROM ydoc_docs WHERE object_id='owner';
                 DELETE FROM snapshots WHERE object_id='owner';",
            )
            .map_err(SyncError::persist)
        })
        .unwrap();
    let client = RelaySyncClient::new(FakeRelay::default());
    let push = |store: &mut EngineStore| {
        let SyncPassOutcome::Complete {
            owner_admission_pending,
            ..
        } = client
            .push_workspace(store, "ws", &NoFaults, &crate::NoLiveLeases, 12, 1_000_000)
            .unwrap()
        else {
            panic!("push failed")
        };
        owner_admission_pending
    };
    let stuck = push(&mut store);
    assert_eq!(
        stuck
            .iter()
            .map(|pending| (pending.object_id.as_str(), pending.origin_seq))
            .collect::<Vec<_>>(),
        vec![("owner", delete)]
    );
    assert!(read_pushed_seq(&store, "ws", "local").unwrap() < delete);

    store
        .write_with(&NoFaults, |tx| {
            for key in stranded_in(tx)? {
                close_retired_in_tx(tx, &key, 20)?;
            }
            Ok::<_, OwnerOutboxError>(())
        })
        .unwrap();
    assert!(push(&mut store).is_empty());
    assert_eq!(
        read_pushed_seq(&store, "ws", "local").unwrap(),
        later.last().unwrap().1
    );
    let pushes = client.transport().pushes.lock().unwrap();
    let published = |digest: &str| {
        pushes.iter().flat_map(|push| &push.ops).any(|op| {
            op.payload
                .get("payloadAfterBlobSha256")
                .and_then(|value| value.as_str())
                == Some(digest)
        })
    };
    assert!(
        pushes
            .iter()
            .flat_map(|push| &push.ops)
            .any(|op| op.origin_seq == delete)
    );
    for (digest, _) in &later {
        assert!(published(digest), "{digest} reaches the relay");
    }
}
