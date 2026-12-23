use super::*;

#[test]
fn cached_defer_and_drain_match_the_cold_path() {
    let (_warm_scratch, _warm_path, mut warm_store) = open_store();
    let (_cold_scratch, _cold_path, mut cold_store) = open_store();
    let mut warm_cache = dohc_engine_collab::WriterDocCache::new();
    let mut cold_seed_cache = dohc_engine_collab::WriterDocCache::new();
    let key = dohc_engine_collab::DocKey::new("ws", "main", "object-cache-pair").expect("key");

    let author = dohc_engine_collab::Ydoc::wire();
    let local = author.plaintext_insert(0, "local");
    let remote_one = author.plaintext_insert(5, " remote");
    let remote_two = author.plaintext_insert(12, " final");
    let empty_base = dohc_engine_collab::Ydoc::wire().encode_full_state();

    let setup =
        |store: &mut EngineStore, cache: &mut dohc_engine_collab::WriterDocCache| -> String {
            VersionedTextStore::new(store)
                .ensure_main_version("ws", "main", 1_000, &NoFaults)
                .expect("main version");
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                    "INSERT OR IGNORE INTO file_objects (workspace_id, object_id, created_at_ms) \
                     VALUES ('ws','object-cache-pair',1_001)",
                    [],
                )
                .map_err(SyncError::persist)?;
                    Ok::<_, SyncError>(())
                })
                .expect("file object");
            let claim = match dohc_engine_collab::claim_base(
                store,
                &key,
                dohc_engine_collab::ContentKind::Plaintext,
                &empty_base,
                &NoFaults,
                1_002,
            )
            .expect("claim base")
            {
                TxnOutcome::Committed(dohc_engine_collab::ClaimOutcome::Claimed {
                    base_snapshot_sha,
                }) => base_snapshot_sha,
                other => panic!("unexpected claim: {other:?}"),
            };
            dohc_engine_collab::record_local_update(
                store,
                cache,
                &key,
                &local,
                dohc_engine_collab::LocalAppend::default(),
                &NoFaults,
                1_003,
                |_tx, _outcome, _update_sha| Ok(()),
            )
            .expect("warm local append");
            claim
        };
    let warm_claim = setup(&mut warm_store, &mut warm_cache);
    let cold_claim = setup(&mut cold_store, &mut cold_seed_cache);
    assert_eq!(warm_claim, cold_claim);

    let remote_one_sha = warm_store
        .put_binary_blob(&remote_one)
        .expect("warm first remote blob");
    cold_store
        .put_binary_blob(&remote_one)
        .expect("cold first remote blob");
    let remote_two_sha = warm_store
        .put_binary_blob(&remote_two)
        .expect("warm second remote blob");
    cold_store
        .put_binary_blob(&remote_two)
        .expect("cold second remote blob");
    let deferred = [
        envelope(
            "peer",
            0,
            "ydoc.update",
            json!({
                "versionId": "main",
                "objectId": "object-cache-pair",
                "path": "notes/cache-pair.md",
                "contentKind": "plaintext",
                "updateBlobSha256": remote_one_sha,
                "lineageClaimId": warm_claim,
                "isBaseState": false
            }),
        ),
        envelope(
            "peer",
            1,
            "ydoc.update",
            json!({
                "versionId": "main",
                "objectId": "object-cache-pair",
                "path": "notes/cache-pair.md",
                "contentKind": "plaintext",
                "updateBlobSha256": remote_two_sha,
                "lineageClaimId": cold_claim,
                "isBaseState": false
            }),
        ),
    ];

    for operation in &deferred {
        let warm = apply_ydoc_envelope(
            &mut warm_store,
            &mut warm_cache,
            operation,
            &NoFaults,
            &AlwaysLive,
        )
        .expect("warm defer");
        let cold = apply_ydoc_envelope(
            &mut cold_store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            operation,
            &NoFaults,
            &AlwaysLive,
        )
        .expect("cold defer");
        assert_eq!(warm, cold);
    }

    let warm_drain = drain_deferred_ydoc_for_key(&mut warm_store, &mut warm_cache, &key, &NoFaults)
        .expect("warm drain");
    let cold_drain = drain_deferred_ydoc_for_key(
        &mut cold_store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &key,
        &NoFaults,
    )
    .expect("cold drain");
    assert_eq!(warm_drain, cold_drain);

    let warm_doc = dohc_engine_collab::load_persisted(&warm_store, &key)
        .expect("warm persisted")
        .expect("warm doc");
    let cold_doc = dohc_engine_collab::load_persisted(&cold_store, &key)
        .expect("cold persisted")
        .expect("cold doc");
    // One author produced every delta, so no Any::Map or multi-client map
    // iteration can perturb this plaintext full-state encoding: byte equality
    // is the strongest valid assertion here.
    assert_eq!(
        warm_doc.doc.encode_full_state(),
        cold_doc.doc.encode_full_state()
    );
    assert_eq!(
        warm_cache
            .doc_full_state_for_test(&key)
            .expect("warm cache remains resident"),
        cold_doc.doc.encode_full_state()
    );
    assert_eq!(
        warm_cache
            .frontier_matches_doc_for_test(&key)
            .expect("deferred frontier comparison"),
        Some(true),
        "deferred commits keep the companion frontier aligned"
    );
    assert_eq!(
        warm_cache
            .gate_scratch_matches_doc_for_test(&key)
            .expect("deferred scratch comparison"),
        Some(true),
        "deferred commits keep the check-4 scratch aligned"
    );
    let warm_head = VersionedTextStore::new(&mut warm_store)
        .read_text("ws", "main", "notes/cache-pair.md")
        .expect("warm head")
        .expect("warm snapshot");
    let cold_head = VersionedTextStore::new(&mut cold_store)
        .read_text("ws", "main", "notes/cache-pair.md")
        .expect("cold head")
        .expect("cold snapshot");
    assert_eq!(warm_head.text, cold_head.text);
    assert_eq!(warm_head.blob_sha256, cold_head.blob_sha256);
    assert_eq!(warm_head.latest_moment_id, cold_head.latest_moment_id);
    assert_eq!(warm_head.text, "local remote final");

    let stats = warm_cache.stats();
    // A defer gate applies the update to a note of its own to judge it as the
    // drain will: the cache's note must not take an update that is only being
    // asked about. The second defer finds the note the first one left.
    assert_eq!(
        stats.hits, 4,
        "the second defer, both drained deltas and the final drain projection"
    );
    assert_eq!(stats.misses, 1, "only the first local append reconstructs");
    assert_eq!(stats.installs, 1);
    assert_eq!(stats.advances, 2, "both committed drain deltas advance");
}

fn seed_warm_and_cold_remote_lineage(
    warm_store: &mut EngineStore,
    warm_cache: &mut dohc_engine_collab::WriterDocCache,
    cold_store: &mut EngineStore,
    object_id: &str,
    path: &str,
    content_kind: &str,
) -> (dohc_engine_collab::DocKey, String) {
    seed_replication_version(warm_store, "main", "main");
    seed_replication_version(cold_store, "main", "main");
    let key = dohc_engine_collab::DocKey::new("ws", "main", object_id).expect("key");
    let empty_base = dohc_engine_collab::Ydoc::wire().encode_full_state();
    let warm_claim = warm_store
        .put_binary_blob(&empty_base)
        .expect("warm empty base");
    let cold_claim = cold_store
        .put_binary_blob(&empty_base)
        .expect("cold empty base");
    assert_eq!(warm_claim, cold_claim);
    let base = envelope(
        "cache-pair-base",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": object_id,
            "path": path,
            "contentKind": content_kind,
            "updateBlobSha256": warm_claim.clone(),
            "lineageClaimId": warm_claim.clone(),
            "isBaseState": true
        }),
    );
    let warm_base = apply_ydoc_envelope(warm_store, warm_cache, &base, &NoFaults, &NoLiveLeases)
        .expect("warm base");
    let cold_base = apply_ydoc_envelope(
        cold_store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &base,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("cold base");
    assert_eq!(warm_base, cold_base);

    // This valid empty-state row changes no content. It establishes identical
    // durable replay paths while retaining only the warm side's installed doc.
    let mut cold_seed_cache = dohc_engine_collab::WriterDocCache::new();
    let warm_seed = dohc_engine_collab::record_local_update(
        warm_store,
        warm_cache,
        &key,
        &empty_base,
        dohc_engine_collab::LocalAppend::default(),
        &NoFaults,
        2_001,
        |_tx, _outcome, _update_sha| Ok(()),
    )
    .expect("warm cache seed");
    let cold_seed = dohc_engine_collab::record_local_update(
        cold_store,
        &mut cold_seed_cache,
        &key,
        &empty_base,
        dohc_engine_collab::LocalAppend::default(),
        &NoFaults,
        2_001,
        |_tx, _outcome, _update_sha| Ok(()),
    )
    .expect("cold cache seed");
    assert_eq!(warm_seed, cold_seed);
    assert!(warm_cache.contains_for_test(&key));
    (key, warm_claim)
}

#[derive(Clone, Copy)]
struct RemoteDeltaTarget<'a> {
    object_id: &'a str,
    path: &'a str,
    content_kind: &'a str,
    claim: &'a str,
}

fn remote_delta_operation(
    store: &mut EngineStore,
    target: RemoteDeltaTarget<'_>,
    origin: &str,
    origin_seq: i64,
    bytes: &[u8],
) -> ReplicationEnvelope {
    let update_sha = store.put_binary_blob(bytes).expect("remote update blob");
    envelope(
        origin,
        origin_seq,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": target.object_id,
            "path": target.path,
            "contentKind": target.content_kind,
            "updateBlobSha256": update_sha,
            "lineageClaimId": target.claim,
            "isBaseState": false
        }),
    )
}

fn apply_remote_cache_pair(
    warm_store: &mut EngineStore,
    warm_cache: &mut dohc_engine_collab::WriterDocCache,
    cold_store: &mut EngineStore,
    target: RemoteDeltaTarget<'_>,
    origin: &str,
    origin_seq: i64,
    bytes: &[u8],
) -> ApplyOutcome<YdocApplyResult> {
    let operation = remote_delta_operation(warm_store, target, origin, origin_seq, bytes);
    let cold_sha = cold_store
        .put_binary_blob(bytes)
        .expect("cold remote update blob");
    assert_eq!(
        operation.payload["updateBlobSha256"],
        json!(cold_sha),
        "paired stores address the same remote bytes"
    );
    let warm = apply_ydoc_envelope(warm_store, warm_cache, &operation, &NoFaults, &NoLiveLeases)
        .expect("warm remote apply");
    let cold = apply_ydoc_envelope(
        cold_store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &operation,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("cold remote apply");
    assert_eq!(warm, cold, "cached and cold remote verdicts");
    assert!(
        matches!(
            &warm,
            ApplyOutcome {
                primary: ApplyDisposition::Applied(_),
                refusals: outcome_refusals,
                sharing_declined: outcome_sharing_declined,
            } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ),
        "ordinary remote candidate must apply: {warm:?}"
    );
    warm
}

fn assert_remote_cache_matches_cold(
    warm_store: &EngineStore,
    warm_cache: &dohc_engine_collab::WriterDocCache,
    cold_store: &EngineStore,
    key: &dohc_engine_collab::DocKey,
) {
    let warm = dohc_engine_collab::load_persisted(warm_store, key)
        .expect("warm persisted")
        .expect("warm lineage");
    let cold = dohc_engine_collab::load_persisted(cold_store, key)
        .expect("cold persisted")
        .expect("cold lineage");
    assert!(
        dohc_engine_collab::replay_parity::structurally_equal_v2_for_test(&warm.doc, &cold.doc)
            .expect("warm/cold remote structure")
    );
    assert_eq!(
        warm_cache
            .frontier_matches_doc_for_test(key)
            .expect("remote frontier comparison"),
        Some(true)
    );
    assert_eq!(
        warm_cache
            .gate_scratch_matches_doc_for_test(key)
            .expect("remote scratch comparison"),
        Some(true)
    );
}

#[test]
fn cached_remote_frontier_refusal_leaves_the_persistent_scratch_untouched() {
    let (_warm_scratch, _warm_path, mut warm_store) = open_store();
    let (_cold_scratch, _cold_path, mut cold_store) = open_store();
    let mut warm_cache = dohc_engine_collab::WriterDocCache::new();
    let object_id = "object-remote-frontier-refusal";
    let path = "cache/remote-frontier-refusal.md";
    let (key, claim) = seed_warm_and_cold_remote_lineage(
        &mut warm_store,
        &mut warm_cache,
        &mut cold_store,
        object_id,
        path,
        "plaintext",
    );
    let target = RemoteDeltaTarget {
        object_id,
        path,
        content_kind: "plaintext",
        claim: &claim,
    };
    let base = dohc_engine_collab::Ydoc::wire().plaintext_insert(0, "z");
    apply_remote_cache_pair(
        &mut warm_store,
        &mut warm_cache,
        &mut cold_store,
        target,
        "remote-frontier-refusal",
        0,
        &base,
    );
    assert!(warm_cache.gate_scratch_is_resident_for_test(&key));

    let hostile = flip_byte(&base, b'z', b'y');
    let operation = remote_delta_operation(
        &mut warm_store,
        target,
        "remote-frontier-refusal",
        1,
        &hostile,
    );
    cold_store
        .put_binary_blob(&hostile)
        .expect("cold hostile blob");
    let warm = apply_ydoc_envelope(
        &mut warm_store,
        &mut warm_cache,
        &operation,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("warm frontier refusal");
    let cold = apply_ydoc_envelope(
        &mut cold_store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &operation,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("cold frontier refusal");
    assert_eq!(warm, cold);
    assert!(matches!(
        warm,
        ApplyOutcome {
            primary: ApplyDisposition::Refused(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    assert!(
        warm_cache.gate_scratch_is_resident_for_test(&key),
        "checks 1-3 refuse before mutating the remote scratch"
    );
    assert_remote_cache_matches_cold(&warm_store, &warm_cache, &cold_store, &key);
}

/// A keyed value under one root and a letter under the plain text.
fn keyed_value_and_letter() -> Vec<u8> {
    let mut update = vec![2, 1, 20, 0, 0x24, 1, 1, b'm', 1, b'k', 1, b'v'];
    update.extend_from_slice(&[1, 10, 0, 0x04, 1, 9]);
    update.extend_from_slice(b"plainText");
    update.extend_from_slice(&[1, b'a', 0]);
    update
}

/// One letter placed after that letter and before that keyed value.
fn letter_between_the_two() -> Vec<u8> {
    vec![1, 1, 5, 0, 0xC4, 10, 0, 20, 0, 1, b'x', 0]
}

#[test]
fn a_remote_update_refused_on_the_cached_note_leaves_the_cache_as_the_cold_path() {
    let (_warm_scratch, _warm_path, mut warm_store) = open_store();
    let (_cold_scratch, _cold_path, mut cold_store) = open_store();
    let mut warm_cache = dohc_engine_collab::WriterDocCache::new();
    let object_id = "object-remote-note-refusal";
    let path = "cache/remote-note-refusal.md";
    let (key, claim) = seed_warm_and_cold_remote_lineage(
        &mut warm_store,
        &mut warm_cache,
        &mut cold_store,
        object_id,
        path,
        "plaintext",
    );
    let target = RemoteDeltaTarget {
        object_id,
        path,
        content_kind: "plaintext",
        claim: &claim,
    };
    apply_remote_cache_pair(
        &mut warm_store,
        &mut warm_cache,
        &mut cold_store,
        target,
        "remote-note-refusal",
        0,
        &keyed_value_and_letter(),
    );
    assert!(warm_cache.contains_for_test(&key));

    // The gate admits this one. The note it would be appended to does not
    // keep its shape, which only shows once the note has taken it.
    let refused = letter_between_the_two();
    let operation =
        remote_delta_operation(&mut warm_store, target, "remote-note-refusal", 1, &refused);
    cold_store
        .put_binary_blob(&refused)
        .expect("cold refused blob");
    let warm = apply_ydoc_envelope(
        &mut warm_store,
        &mut warm_cache,
        &operation,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("warm refusal");
    let cold = apply_ydoc_envelope(
        &mut cold_store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &operation,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("cold refusal");
    assert_eq!(warm, cold);
    assert!(
        matches!(warm.primary, ApplyDisposition::Refused(_)),
        "the update was answered {warm:?}"
    );
    // The refusal committed and only the update's own writes rolled back.
    // The cached note had taken the update by then.
    assert!(
        !warm_cache.contains_for_test(&key),
        "the cache kept a note holding an update the store refused"
    );

    let honest = dohc_engine_collab::Ydoc::wire().plaintext_insert(0, "z");
    apply_remote_cache_pair(
        &mut warm_store,
        &mut warm_cache,
        &mut cold_store,
        target,
        "remote-note-refusal-honest",
        0,
        &honest,
    );
    assert_remote_cache_matches_cold(&warm_store, &warm_cache, &cold_store, &key);
}

#[test]
fn an_update_the_drain_would_refuse_on_the_note_is_refused_before_it_is_acknowledged() {
    let (_warm_scratch, _warm_path, mut warm_store) = open_store();
    let (_cold_scratch, _cold_path, mut cold_store) = open_store();
    let mut warm_cache = dohc_engine_collab::WriterDocCache::new();
    let object_id = "object-defer-note-refusal";
    let path = "cache/defer-note-refusal.md";
    let (key, claim) = seed_warm_and_cold_remote_lineage(
        &mut warm_store,
        &mut warm_cache,
        &mut cold_store,
        object_id,
        path,
        "plaintext",
    );
    let target = RemoteDeltaTarget {
        object_id,
        path,
        content_kind: "plaintext",
        claim: &claim,
    };
    // A live session defers every remote update. The first is acknowledged
    // and queued; the second is judged on the note with the first applied.
    let mut answers = Vec::new();
    for (origin_seq, bytes) in [keyed_value_and_letter(), letter_between_the_two()]
        .iter()
        .enumerate()
    {
        let operation = remote_delta_operation(
            &mut warm_store,
            target,
            "defer-note-refusal",
            origin_seq as i64,
            bytes,
        );
        cold_store.put_binary_blob(bytes).expect("cold blob");
        let warm = apply_ydoc_envelope(
            &mut warm_store,
            &mut warm_cache,
            &operation,
            &NoFaults,
            &AlwaysLive,
        )
        .expect("warm defer");
        let cold = apply_ydoc_envelope(
            &mut cold_store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &operation,
            &NoFaults,
            &AlwaysLive,
        )
        .expect("cold defer");
        assert_eq!(warm, cold);
        answers.push(warm);
    }
    assert!(
        matches!(answers[0].primary, ApplyDisposition::Applied(_)),
        "the first update was answered {:?}",
        answers[0]
    );
    assert!(
        matches!(answers[1].primary, ApplyDisposition::Refused(_)),
        "the second update was answered {:?}",
        answers[1]
    );

    let warm_drain = drain_deferred_ydoc_for_key(&mut warm_store, &mut warm_cache, &key, &NoFaults)
        .expect("warm drain");
    let cold_drain = drain_deferred_ydoc_for_key(
        &mut cold_store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &key,
        &NoFaults,
    )
    .expect("cold drain");
    assert_eq!(warm_drain, cold_drain);
    let note = dohc_engine_collab::load_persisted(&warm_store, &key)
        .expect("persisted")
        .expect("note");
    assert_eq!(note.doc.plaintext_string(), "a");
}

#[test]
fn an_update_queued_for_another_lineage_is_judged_on_what_is_queued_for_it() {
    let (_scratch, _path, mut store) = open_store();
    let (_cold_scratch, _cold_path, mut cold_store) = open_store();
    let mut cache = dohc_engine_collab::WriterDocCache::new();
    let object_id = "object-other-lineage-refusal";
    let path = "cache/other-lineage-refusal.md";
    seed_warm_and_cold_remote_lineage(
        &mut store,
        &mut cache,
        &mut cold_store,
        object_id,
        path,
        "plaintext",
    );
    // A lineage of the same note other than the one the store holds.
    let other = dohc_engine_collab::Ydoc::wire();
    other.plaintext_insert(0, "other");
    let other_claim = store
        .put_binary_blob(&other.encode_full_state())
        .expect("another base");
    let target = RemoteDeltaTarget {
        object_id,
        path,
        content_kind: "plaintext",
        claim: &other_claim,
    };
    let mut answers = Vec::new();
    for (origin_seq, bytes) in [keyed_value_and_letter(), letter_between_the_two()]
        .iter()
        .enumerate()
    {
        let operation = remote_delta_operation(
            &mut store,
            target,
            "other-lineage-refusal",
            origin_seq as i64,
            bytes,
        );
        answers.push(
            apply_ydoc_envelope(&mut store, &mut cache, &operation, &NoFaults, &AlwaysLive)
                .expect("defer"),
        );
    }
    assert!(
        matches!(answers[0].primary, ApplyDisposition::Applied(_)),
        "the first update was answered {:?}",
        answers[0]
    );
    assert!(
        matches!(answers[1].primary, ApplyDisposition::Refused(_)),
        "the second update was answered {:?}",
        answers[1]
    );
}

fn assert_remote_cache_crash_seam(point: FaultPoint, committed: bool) {
    let (_warm_scratch, _warm_path, mut warm_store) = open_store();
    let (_cold_scratch, _cold_path, mut cold_store) = open_store();
    let mut warm_cache = dohc_engine_collab::WriterDocCache::new();
    let object_id = format!("object-cache-crash-{}", point.as_str().replace('.', "-"));
    let path = format!("notes/{object_id}.md");
    let (key, claim) = seed_warm_and_cold_remote_lineage(
        &mut warm_store,
        &mut warm_cache,
        &mut cold_store,
        &object_id,
        &path,
        "plaintext",
    );
    let source = dohc_engine_collab::Ydoc::wire();
    let first = source.plaintext_insert(0, "first");
    let second = source.plaintext_insert(5, " second");
    let warm_sha = warm_store.put_binary_blob(&first).expect("warm crash blob");
    let cold_sha = cold_store.put_binary_blob(&first).expect("cold crash blob");
    assert_eq!(warm_sha, cold_sha);
    let operation = envelope(
        "cache-crash-peer",
        0,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": object_id,
            "path": path,
            "contentKind": "plaintext",
            "updateBlobSha256": warm_sha,
            "lineageClaimId": claim.clone(),
            "isBaseState": false
        }),
    );
    let before = warm_cache.stats();
    let warm_faults = ScriptedFaults::crash_at(point);
    let cold_faults = ScriptedFaults::crash_at(point);
    let warm_outcome = apply_ydoc_envelope(
        &mut warm_store,
        &mut warm_cache,
        &operation,
        warm_faults.as_ref(),
        &NoLiveLeases,
    )
    .expect("warm crash outcome");
    let cold_outcome = apply_ydoc_envelope(
        &mut cold_store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &operation,
        cold_faults.as_ref(),
        &NoLiveLeases,
    )
    .expect("cold crash outcome");
    assert_eq!(warm_outcome, cold_outcome);
    assert_eq!(
        warm_outcome,
        ApplyOutcome::new(ApplyDisposition::Crashed { committed })
    );
    assert_eq!(warm_cache.stats().hits, before.hits + 1);
    assert_eq!(
        warm_cache.stats().advances,
        before.advances,
        "a cache cannot advance before an acknowledged commit"
    );

    if committed {
        assert!(
            !warm_cache.contains_for_test(&key),
            "a durable-but-unacked append evicts the cache"
        );
        let warm = dohc_engine_collab::load_persisted(&warm_store, &key)
            .expect("warm durable crash state")
            .expect("warm lineage");
        let cold = dohc_engine_collab::load_persisted(&cold_store, &key)
            .expect("cold durable crash state")
            .expect("cold lineage");
        assert!(
            dohc_engine_collab::replay_parity::structurally_equal_v2_for_test(&warm.doc, &cold.doc)
                .expect("post-commit crash parity")
        );
        assert_eq!(
            apply_ydoc_envelope(
                &mut warm_store,
                &mut warm_cache,
                &operation,
                &NoFaults,
                &NoLiveLeases,
            )
            .expect("warm crash retry"),
            ApplyOutcome::new(ApplyDisposition::Skipped)
        );
        assert!(!warm_cache.contains_for_test(&key));

        let warm_second_sha = warm_store
            .put_binary_blob(&second)
            .expect("warm post-crash blob");
        let cold_second_sha = cold_store
            .put_binary_blob(&second)
            .expect("cold post-crash blob");
        assert_eq!(warm_second_sha, cold_second_sha);
        let second_operation = envelope(
            "cache-crash-peer",
            1,
            "ydoc.update",
            json!({
                "versionId": "main",
                "objectId": object_id,
                "path": path,
                "contentKind": "plaintext",
                "updateBlobSha256": warm_second_sha,
                "lineageClaimId": claim,
                "isBaseState": false
            }),
        );
        let before_rebuild = warm_cache.stats();
        let warm_second = apply_ydoc_envelope(
            &mut warm_store,
            &mut warm_cache,
            &second_operation,
            &NoFaults,
            &NoLiveLeases,
        )
        .expect("warm post-crash append");
        let cold_second = apply_ydoc_envelope(
            &mut cold_store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &second_operation,
            &NoFaults,
            &NoLiveLeases,
        )
        .expect("cold post-crash append");
        assert_eq!(warm_second, cold_second);
        assert_eq!(warm_cache.stats().misses, before_rebuild.misses + 1);
        assert_eq!(warm_cache.stats().installs, before_rebuild.installs + 1);
        assert!(warm_cache.contains_for_test(&key));
        assert_eq!(
            warm_cache
                .frontier_matches_doc_for_test(&key)
                .expect("post-crash rebuilt frontier"),
            Some(true)
        );
        assert_eq!(
            warm_cache
                .gate_scratch_matches_doc_for_test(&key)
                .expect("post-crash rebuilt scratch"),
            Some(true)
        );
    } else {
        assert!(
            warm_cache.contains_for_test(&key),
            "a rolled-back transaction preserves the validated cache entry"
        );
        assert_eq!(
            warm_cache
                .frontier_matches_doc_for_test(&key)
                .expect("frontier after remote rollback"),
            Some(true),
            "the read-only writer doc and frontier survive rollback"
        );
        assert!(
            !warm_cache.gate_scratch_is_resident_for_test(&key),
            "the accepted candidate mutated the rollback-less scratch"
        );
        let retry_before = warm_cache.stats();
        let warm_retry = apply_ydoc_envelope(
            &mut warm_store,
            &mut warm_cache,
            &operation,
            &NoFaults,
            &NoLiveLeases,
        )
        .expect("warm rollback retry");
        let cold_retry = apply_ydoc_envelope(
            &mut cold_store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &operation,
            &NoFaults,
            &NoLiveLeases,
        )
        .expect("cold rollback retry");
        assert_eq!(warm_retry, cold_retry);
        assert!(matches!(
            warm_retry,
            ApplyOutcome {
                primary: ApplyDisposition::Applied(_),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
        assert_eq!(warm_cache.stats().hits, retry_before.hits + 1);
        assert_eq!(warm_cache.stats().advances, retry_before.advances + 1);
        assert_eq!(
            warm_cache
                .frontier_matches_doc_for_test(&key)
                .expect("frontier after remote rollback retry"),
            Some(true)
        );
        assert_eq!(
            warm_cache
                .gate_scratch_matches_doc_for_test(&key)
                .expect("scratch after remote rollback retry"),
            Some(true),
            "the retry rebuilds the missing scratch and commits it"
        );
    }
}

#[test]
fn storage_committed_crash_evicts_and_rebuilds_the_remote_cache() {
    assert_remote_cache_crash_seam(FaultPoint::StorageAfterCommitBeforeAck, true);
}
