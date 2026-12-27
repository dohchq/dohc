use super::*;
use dohc_engine_collab::{
    ContentKind, DocKey, Ydoc,
    owner_outbox::draft::{ObservedOwnerBinding, install_observed_binding_in_tx},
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
    let (observed, checkpoint) = claim_observed_owner(&mut store, "owner", path, &original);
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

fn release_owner(store: &mut EngineStore, observed: &ObservedOwnerBinding) -> DocKey {
    use dohc_engine_collab::owner_outbox::release;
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
    key
}

#[tokio::test]
async fn released_owner_accepts_an_ordinary_peer_update_through_replication() {
    let (dir, mut store, observed, checkpoint) = fixture();
    let key = release_owner(&mut store, &observed);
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
    super::bound_device_change::receive_frame(&mut store, &observed, update);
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
fn a_released_owned_page_moves() {
    let (_dir, mut store, observed, _) = fixture_at("notes/owner.md");
    release_owner(&mut store, &observed);
    assert!(!page_check(&store, "notes/owner.md"));
    assert_eq!(folder_check(&store, "notes"), None);
}
