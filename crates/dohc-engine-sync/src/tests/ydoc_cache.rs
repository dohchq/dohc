use super::*;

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
