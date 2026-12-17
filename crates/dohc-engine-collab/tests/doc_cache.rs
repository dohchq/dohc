use crate::common;

use common::*;
use dohc_engine_collab::{
    ensure_marker, load_persisted, read_marker, record_local_update, CollabError, ContentKind,
    DocKey, LocalAppend, MarkerCreation, Regime, WriterDocCache, Ydoc,
};
use dohc_engine_storage::{EngineStore, NoFaults, TxnOutcome};

fn committed<T>(o: TxnOutcome<T>) -> T {
    match o {
        TxnOutcome::Committed(v) => v,
        TxnOutcome::Crashed { .. } => panic!("expected committed, got crashed"),
    }
}

fn setup(tag: &str, regime: Regime) -> (TempStore, DocKey) {
    let mut ts = fresh_store(tag);
    let key = test_key();
    seed_parents(&mut ts.store, &key, 1_000);
    committed(
        ensure_marker(
            &mut ts.store,
            &key,
            ContentKind::Plaintext,
            regime,
            &NoFaults,
            1_000,
        )
        .expect("marker"),
    );
    (ts, key)
}

/// An insert-at-0 update from a fresh independent client: valid against any
/// base (no origin dependencies), so appends can be sequenced freely.
fn independent_insert(text: &str) -> Vec<u8> {
    Ydoc::wire().plaintext_insert(0, text)
}

fn projected(store: &EngineStore, key: &DocKey) -> String {
    load_persisted(store, key)
        .expect("load")
        .expect("doc")
        .doc
        .project(ContentKind::Plaintext)
        .expect("project")
        .content
}

#[test]
fn local_appends_install_then_hit_and_advance_the_cache() {
    let (mut ts, key) = setup("cache-hit-advance", Regime::LocalOnly);
    // One producer client: a single-client lineage re-encodes
    // deterministically, so the cached-vs-cold comparison below can be
    // byte-for-byte.
    let producer = Ydoc::wire();
    let u1 = producer.plaintext_insert(0, "a");
    let u2 = producer.plaintext_insert(1, "b");
    committed(
        record_local_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &u1,
            LocalAppend::default(),
            &NoFaults,
            1_001,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("u1"),
    );
    let s = ts.cache.stats();
    assert_eq!((s.hits, s.misses, s.installs), (0, 1, 1));

    committed(
        record_local_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &u2,
            LocalAppend::default(),
            &NoFaults,
            1_002,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("u2"),
    );
    let s = ts.cache.stats();
    assert_eq!((s.hits, s.advances), (1, 1));

    let cold = load_persisted(&ts.store, &key).expect("load").expect("doc");
    assert_eq!(
        ts.cache.doc_full_state_for_test(&key),
        Some(cold.doc.encode_full_state()),
        "cached doc must equal the cold rebuild byte-for-byte"
    );

    let before = ts.cache.stats();
    let resend = committed(
        record_local_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &u2,
            LocalAppend::default(),
            &NoFaults,
            1_003,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("resend"),
    );
    assert!(resend.deduped);
    assert_eq!(ts.cache.stats(), before);
}

// ---- T2: ABA and poisoning against the differential check -------------------

// ---- T2: ABA and poisoning against the differential check -------------------

#[test]
fn a_guarded_error_after_the_gate_evicts_only_the_mutated_scratch() {
    let (mut ts, key) = setup("cache-t3-guarded-err", Regime::LocalOnly);
    let u1 = independent_insert("a");
    committed(
        record_local_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &u1,
            LocalAppend::default(),
            &NoFaults,
            1_001,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("u1"),
    );
    assert!(ts.cache.gate_scratch_is_resident_for_test(&key));

    let u2 = independent_insert("b");
    let before = ts.cache.stats();
    record_local_update(
        &mut ts.store,
        &mut ts.cache,
        &key,
        &u2,
        LocalAppend {
            marker: Some(MarkerCreation {
                path: None,
                content_kind: ContentKind::Plaintext,
                regime: Regime::LocalOnly,
            }),
            ..Default::default()
        },
        &NoFaults,
        1_002,
        |_tx, _outcome, _update_sha| {
            Err(CollabError::Corrupt {
                reason: "injected post-append failure".to_owned(),
            })
        },
    )
    .expect_err("the hook failure must roll the append back");
    assert_eq!(
        ts.cache.stats().advances,
        before.advances,
        "no advance on rollback"
    );
    assert_eq!(
        read_marker(&ts.store, &key)
            .expect("marker")
            .expect("row")
            .head_update_seq,
        1,
        "the append rolled back"
    );
    assert!(ts.cache.contains_for_test(&key), "the writer entry remains");
    assert!(
        !ts.cache.gate_scratch_is_resident_for_test(&key),
        "rollback evicts the already-mutated scratch"
    );

    let retry = committed(
        record_local_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &u2,
            LocalAppend::default(),
            &NoFaults,
            1_003,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("retry"),
    );
    assert!(!retry.deduped);
    assert_eq!(
        ts.cache.stats().hits,
        before.hits + 2,
        "the entry stayed valid: the rolled-back attempt and the retry both hit"
    );
    assert!(ts.cache.gate_scratch_is_resident_for_test(&key));
    assert_eq!(
        ts.cache
            .gate_scratch_matches_doc_for_test(&key)
            .expect("scratch comparison"),
        Some(true)
    );
}

#[test]
fn a_post_commit_crash_removes_the_entry_and_a_rebuild_matches_the_durable_head() {
    use dohc_engine_storage::FaultPoint;
    let (mut ts, key) = setup("cache-t3-crash-committed", Regime::LocalOnly);
    // Single-client lineage: the final cached-vs-cold comparison is
    // byte-for-byte only when the re-encode is deterministic.
    let producer = Ydoc::wire();
    let u1 = producer.plaintext_insert(0, "a");
    let u2 = producer.plaintext_insert(1, "b");
    let u3 = producer.plaintext_insert(2, "c");
    committed(
        record_local_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &u1,
            LocalAppend::default(),
            &NoFaults,
            1_001,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("u1"),
    );
    assert!(ts.cache.gate_scratch_is_resident_for_test(&key));

    let faults = OneShotCrash::at(FaultPoint::StorageAfterCommitBeforeAck);
    let outcome = record_local_update(
        &mut ts.store,
        &mut ts.cache,
        &key,
        &u2,
        LocalAppend::default(),
        &faults,
        1_002,
        |_tx, _outcome, _update_sha| Ok(()),
    )
    .expect("crash surfaces as an outcome");
    assert!(matches!(outcome, TxnOutcome::Crashed { committed: true }));
    assert!(
        !ts.cache.contains_for_test(&key),
        "a durable-but-unacked append removes the entry"
    );

    let retry = committed(
        record_local_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &u2,
            LocalAppend::default(),
            &NoFaults,
            1_003,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("retry"),
    );
    assert!(retry.deduped, "the committed bytes dedupe on retry");
    assert!(
        !ts.cache.contains_for_test(&key),
        "a dedupe installs nothing"
    );

    committed(
        record_local_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &u3,
            LocalAppend::default(),
            &NoFaults,
            1_004,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("u3"),
    );
    let cold = load_persisted(&ts.store, &key).expect("load").expect("doc");
    assert_eq!(
        ts.cache.doc_full_state_for_test(&key),
        Some(cold.doc.encode_full_state()),
        "the rebuilt entry matches the durable head byte-for-byte"
    );
    assert!(ts.cache.gate_scratch_is_resident_for_test(&key));
    assert_eq!(
        ts.cache
            .gate_scratch_matches_doc_for_test(&key)
            .expect("rebuilt scratch comparison"),
        Some(true)
    );
}

#[test]
fn eviction_prefers_unpinned_lru_and_holds_the_entry_cap() {
    let mut ts = fresh_store("cache-t4-eviction");
    let mut cache = WriterDocCache::with_limits_for_test(2, usize::MAX);
    let keys: Vec<DocKey> = (1..=3)
        .map(|i| DocKey::new("ws-1", "ver-1", format!("obj-{i}")).expect("key"))
        .collect();
    for key in &keys {
        seed_parents(&mut ts.store, key, 1_000);
        committed(
            ensure_marker(
                &mut ts.store,
                key,
                ContentKind::Plaintext,
                Regime::LocalOnly,
                &NoFaults,
                1_000,
            )
            .expect("marker"),
        );
    }
    cache.pin(&keys[0]);
    for (i, key) in keys.iter().enumerate() {
        let update = independent_insert(&format!("k{i}"));
        committed(
            record_local_update(
                &mut ts.store,
                &mut cache,
                key,
                &update,
                LocalAppend::default(),
                &NoFaults,
                1_001,
                |_tx, _outcome, _update_sha| Ok(()),
            )
            .expect("append"),
        );
    }
    assert!(
        cache.contains_for_test(&keys[0]),
        "the pinned entry survives"
    );
    assert!(
        !cache.contains_for_test(&keys[1]),
        "the unpinned LRU entry is evicted"
    );
    assert!(cache.contains_for_test(&keys[2]));
}
