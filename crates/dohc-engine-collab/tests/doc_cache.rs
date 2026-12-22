use crate::common;

use common::*;
use dohc_engine_collab::{
    ensure_marker, load_persisted, read_marker, record_local_update, CollabError, ContentKind,
    DocKey, LocalAppend, MarkerCreation, Regime, WriterDocCache, Ydoc,
};
use dohc_engine_storage::{NoFaults, TxnOutcome};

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

// ---- A legacy JSON item ------------------------------------------------------

/// Record `update` as the next edit of the note, through the cache.
fn append(ts: &mut TempStore, key: &DocKey, update: &[u8]) -> Result<(), CollabError> {
    record_local_update(
        &mut ts.store,
        &mut ts.cache,
        key,
        update,
        LocalAppend::default(),
        &NoFaults,
        2_000,
        |_tx, _outcome, _update_sha| Ok(()),
    )
    .map(|outcome| drop(committed(outcome)))
}

/// One legacy JSON item of client 1 under its own root.
fn legacy_json_item() -> Vec<u8> {
    let mut update = vec![1, 1, 1, 0, 0x02, 1, 6];
    update.extend_from_slice(b"legacy");
    update.extend_from_slice(&[0, 3]);
    update.extend_from_slice(b"\"b\"");
    update.push(0);
    update
}

#[test]
fn an_update_holding_a_legacy_json_item_is_refused_and_nothing_is_stored() {
    let (mut ts, key) = setup("legacy-json-item", Regime::LocalOnly);
    append(&mut ts, &key, &independent_insert("base")).expect("base");
    let update = legacy_json_item();
    let refused = append(&mut ts, &key, &update);
    assert!(
        matches!(refused, Err(CollabError::ReplayParityViolation { .. })),
        "a legacy JSON item was answered {refused:?}"
    );
    assert!(Ydoc::validate_update(&update).is_err());
    assert!(Ydoc::wire().apply(&update).is_err());
    let marker = read_marker(&ts.store, &key).expect("marker").expect("row");
    assert_eq!(marker.head_update_seq, 1);
    // The note takes its next edit.
    append(&mut ts, &key, &independent_insert("next")).expect("the next edit");
}

#[test]
fn a_note_that_already_holds_a_legacy_json_item_does_not_load_and_keeps_its_rows() {
    use dohc_engine_collab::close_session;
    let (mut ts, key) = setup("legacy-json-stored", Regime::Replicated);
    append(&mut ts, &key, &independent_insert("base")).expect("base");
    // A row an earlier engine admitted: written as that engine wrote it.
    let update = legacy_json_item();
    committed(
        ts.store
            .write_with(&NoFaults, |tx| -> Result<(), CollabError> {
                let sha = dohc_engine_storage::put_binary_blob(tx, &update)?;
                tx.execute(
                    "INSERT INTO ydoc_updates \
                     (workspace_id,version_id,object_id,seq,update_blob_sha256,recorded_at_ms) \
                     VALUES (?1,?2,?3,2,?4,2000)",
                    rusqlite::params![key.workspace_id, key.version_id, key.object_id, sha],
                )
                .and_then(|_| {
                    tx.execute(
                        "UPDATE ydoc_docs SET head_update_seq=2 \
                         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                        rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                    )
                })
                .map_err(|error| CollabError::Corrupt {
                    reason: error.to_string(),
                })?;
                Ok(())
            })
            .expect("a stored row"),
    );
    ts.cache.clear();
    assert!(matches!(
        load_persisted(&ts.store, &key),
        Err(CollabError::ReplayParityViolation { .. })
    ));
    // A close folds a replicated note. It cannot read this one, so it folds
    // nothing and every row stays.
    let closed = close_session(&mut ts.store, &key, false, None, &NoFaults, 3_000);
    assert!(
        matches!(closed, Err(CollabError::ReplayParityViolation { .. })),
        "the close answered {closed:?}"
    );
    assert_eq!(count(&ts.store, "ydoc_updates", &key), 2);
    assert_eq!(count(&ts.store, "ydoc_snapshots", &key), 0);
}

// ---- A clock past the ones yrs orders -----------------------------------------

/// `text` as one item of `client` at clock 0, at the start of the plain text.
fn text_by(client: u8, text: &str) -> Vec<u8> {
    let mut update = vec![1, 1, client, 0, 0x04, 1, 9];
    update.extend_from_slice(b"plainText");
    update.push(u8::try_from(text.len()).expect("a short text"));
    update.extend_from_slice(text.as_bytes());
    update.push(0);
    update
}

#[test]
fn an_update_holding_or_naming_a_clock_past_the_ones_yrs_orders_is_refused() {
    let (mut ts, key) = setup("past-ordered-clocks", Regime::LocalOnly);
    append(&mut ts, &key, &text_by(5, "base")).expect("base");
    // One letter of client 9 at clock 0x8000_0001, under the plain text root.
    let mut held = vec![1, 1, 9, 0x81, 0x80, 0x80, 0x80, 0x08, 0x04, 1, 9];
    held.extend_from_slice(b"plainText");
    held.extend_from_slice(&[1, b'a', 0]);
    // A delete of client 9's clock 0x7FFF_FFFF, which no block can hold.
    let deleted = vec![0, 1, 9, 1, 0xFF, 0xFF, 0xFF, 0xFF, 0x07, 1];
    // One letter of client 3 placed after that clock.
    let placed = vec![
        1, 1, 3, 0, 0x84, 9, 0xFF, 0xFF, 0xFF, 0xFF, 0x07, 1, b'a', 0,
    ];
    // One letter of client 9 at clock 2^32, written wider than yrs reads.
    let mut wide = vec![1, 1, 9, 0x80, 0x80, 0x80, 0x80, 0x10, 0x04, 1, 9];
    wide.extend_from_slice(b"plainText");
    wide.extend_from_slice(&[1, b'a', 0]);
    for update in [&held, &deleted, &placed, &wide] {
        let refused = append(&mut ts, &key, update);
        assert!(
            matches!(refused, Err(CollabError::ReplayParityViolation { .. })),
            "a clock past the bound was answered {refused:?}"
        );
        assert!(Ydoc::validate_update(update).is_err());
    }
    let marker = read_marker(&ts.store, &key).expect("marker").expect("row");
    assert_eq!(marker.head_update_seq, 1);
    // The same client's first clocks are still its to write.
    append(&mut ts, &key, &text_by(9, "zz")).expect("the client's first clocks");
    let note = load_persisted(&ts.store, &key)
        .expect("load")
        .expect("note");
    assert_eq!(note.doc.plaintext_string(), "basezz");
}

#[test]
fn a_delete_that_arrives_before_its_text_still_waits_and_then_applies() {
    let (mut ts, key) = setup("delete-before-text", Regime::LocalOnly);
    append(&mut ts, &key, &text_by(5, "base")).expect("base");
    // A delete of client 9's first clock, then the text it deletes from.
    append(&mut ts, &key, &[0, 1, 9, 1, 0, 1]).expect("an early delete");
    append(&mut ts, &key, &text_by(9, "zz")).expect("its text");
    let note = load_persisted(&ts.store, &key)
        .expect("load")
        .expect("note");
    assert_eq!(note.doc.plaintext_string(), "basez");
    assert!(!note.doc.has_pending_dependencies());
}
