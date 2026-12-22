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
fn a_guarded_error_after_the_gate_drops_the_entry_whose_note_took_the_update() {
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
    assert!(
        !ts.cache.contains_for_test(&key),
        "the entry's note took an update the store did not keep"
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
    let after = ts.cache.stats();
    assert_eq!(
        (after.hits, after.misses, after.installs),
        (before.hits + 1, before.misses + 1, before.installs + 1),
        "the rolled-back attempt hit; the retry read the note from its rows"
    );
    assert!(ts.cache.gate_scratch_is_resident_for_test(&key));
    assert_eq!(
        ts.cache
            .gate_scratch_matches_doc_for_test(&key)
            .expect("scratch comparison"),
        Some(true)
    );
    let stored = load_persisted(&ts.store, &key).expect("load").expect("doc");
    assert_eq!(
        reads(&ts.cache.doc_full_state_for_test(&key).expect("an entry")),
        reads(&stored.doc.encode_full_state()),
        "the retry's entry is the note its rows rebuild"
    );
}

/// What a full state reads as: its text and its clocks.
fn reads(state: &[u8]) -> (String, Vec<u8>) {
    let note = Ydoc::wire();
    note.apply(state).expect("a full state applies");
    (note.plaintext_string(), note.encode_state_vector())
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

#[test]
fn a_crash_before_the_commit_drops_the_entry_whose_note_took_the_update() {
    use dohc_engine_storage::FaultPoint;
    let (mut ts, key) = setup("cache-crash-before-commit", Regime::LocalOnly);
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
    assert!(ts.cache.contains_for_test(&key));

    let faults = OneShotCrash::at(FaultPoint::StorageBeforePersist);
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
    assert!(matches!(outcome, TxnOutcome::Crashed { committed: false }));
    assert!(
        !ts.cache.contains_for_test(&key),
        "the entry's note took an update the store did not keep"
    );
    let stored = load_persisted(&ts.store, &key).expect("load").expect("doc");
    assert_eq!(stored.doc.plaintext_string(), "a");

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
    let stored = load_persisted(&ts.store, &key).expect("load").expect("doc");
    assert_eq!(
        ts.cache.doc_full_state_for_test(&key),
        Some(stored.doc.encode_full_state()),
        "the retry's entry is the note its rows rebuild"
    );
}

/// One committed letter with its entry resident, and that entry's note then
/// holding a second letter no commit stands behind.
fn entry_whose_note_took_an_unverified_update(tag: &str, regime: Regime) -> (TempStore, DocKey) {
    let (mut ts, key) = setup(tag, regime);
    append(&mut ts, &key, &text_at(1, 0, "a")).expect("a committed letter");
    assert!(ts.cache.contains_for_test(&key));
    ts.cache
        .note_takes_update_for_test(&key, &text_after(1, 1, (1, 0), "b"));
    (ts, key)
}

#[test]
fn an_entry_whose_note_took_an_update_no_commit_verified_is_served_to_nobody() {
    let (mut ts, key) =
        entry_whose_note_took_an_unverified_update("unverified-served", Regime::LocalOnly);
    let before = ts.cache.stats();
    let served = ts
        .store
        .read_with(|conn| {
            ts.cache
                .doc_for_consumer(conn, &key)
                .map(|note| note.map(Ydoc::plaintext_string))
        })
        .expect("read");
    assert_eq!(served, None);
    assert_eq!(ts.cache.stats().hits, before.hits);

    // The next append reads the note from its rows and replaces the entry.
    append(&mut ts, &key, &text_at(2, 0, "z")).expect("an ordinary edit");
    let stored = load_persisted(&ts.store, &key)
        .expect("load")
        .expect("note");
    assert_eq!(stored.doc.encode_state_vector(), {
        let rows_only = Ydoc::wire();
        rows_only.apply(&text_at(1, 0, "a")).expect("a");
        rows_only.apply(&text_at(2, 0, "z")).expect("z");
        rows_only.encode_state_vector()
    });
    assert_eq!(
        ts.cache
            .doc_full_state_for_test(&key)
            .map(|state| reads(&state)),
        Some(reads(&stored.doc.encode_full_state()))
    );
}

#[test]
fn a_deferred_append_replaces_an_entry_whose_note_took_an_update_no_commit_verified() {
    let (mut ts, key) =
        entry_whose_note_took_an_unverified_update("unverified-deferred", Regime::Replicated);
    let remote = dohc_engine_collab::RemoteUpdate {
        origin_id: "peer".into(),
        origin_seq: 1,
        bytes: text_at(2, 0, "z"),
    };
    let applied = dohc_engine_collab::apply_remote_update(
        &mut ts.store,
        &mut ts.cache,
        &key,
        &remote,
        None,
        None,
        &NoFaults,
        3_000,
    )
    .expect("the deferred append");
    assert!(matches!(applied.outcome, TxnOutcome::Committed(_)));
    let stored = load_persisted(&ts.store, &key)
        .expect("load")
        .expect("note");
    assert!(!stored.doc.plaintext_string().contains('b'));
    assert_eq!(
        ts.cache
            .doc_full_state_for_test(&key)
            .map(|state| reads(&state)),
        Some(reads(&stored.doc.encode_full_state())),
        "a commit that never saw the note's extra letter kept it"
    );
}

/// `updates` appended with the cache kept, and with every append reading the
/// note from its rows: the answers and the notes are the same.
fn assert_kept_facts_answer_as_the_rows_do(tag: &str, updates: &[Vec<u8>]) {
    let (mut kept, key) = setup(&format!("{tag}-kept"), Regime::Replicated);
    let (mut each, _) = setup(&format!("{tag}-each"), Regime::Replicated);
    for (at, update) in updates.iter().enumerate() {
        each.cache.clear();
        for local in [true, false] {
            // The local path and the drain's take turns with the same bytes:
            // the second finds the row already there, or is refused alike.
            let remote = dohc_engine_collab::RemoteUpdate {
                origin_id: "peer".into(),
                origin_seq: at as i64,
                bytes: update.clone(),
            };
            let offer = |ts: &mut TempStore| {
                if local == (at % 2 == 0) {
                    format!("{:?}", append(ts, &key, update))
                } else {
                    let answer = dohc_engine_collab::apply_remote_update(
                        &mut ts.store,
                        &mut ts.cache,
                        &key,
                        &remote,
                        None,
                        None,
                        &NoFaults,
                        3_000,
                    );
                    format!("{answer:?}")
                }
            };
            let (kept, each) = (offer(&mut kept), offer(&mut each));
            assert_eq!(kept, each, "{tag}: update {at}");
        }
    }
    let note = |ts: &TempStore| {
        load_persisted(&ts.store, &key)
            .expect("load")
            .expect("note")
            .doc
    };
    assert_eq!(
        reads(&note(&kept).encode_full_state()),
        reads(&note(&each).encode_full_state()),
        "{tag}"
    );
}

/// Storing an update can delete more than its bytes name: a letter placed
/// after a collected one is collected too. What the cache knows about the
/// note has to follow, or it answers the next update from a letter that is
/// no longer there.
#[test]
fn an_update_that_deletes_more_than_it_names_leaves_no_stale_facts() {
    assert_kept_facts_answer_as_the_rows_do(
        "collected-neighbour",
        &[
            collected(1, 0, 1),
            text_after(2, 0, (1, 0), "x"),
            text_at(2, 0, "y"),
            text_at(3, 0, "z"),
        ],
    );
    assert_kept_facts_answer_as_the_rows_do(
        "collected-over-text",
        &[
            text_at(1, 0, "a"),
            collected(2, 0, 1),
            text_after(1, 1, (2, 0), "b"),
            text_at(1, 1, "c"),
            text_at(3, 0, "z"),
        ],
    );
}

/// The same when an update names what storing it deletes, or when what it
/// brings was waiting: yrs then keeps something else than the bytes say.
#[test]
fn an_update_that_meets_collected_or_waiting_content_leaves_no_stale_facts() {
    let deleting = |mut update: Vec<u8>, client: u8, clock: u8| {
        update.pop();
        update.extend_from_slice(&[1, client, 1, clock, 1]);
        update
    };
    assert_kept_facts_answer_as_the_rows_do(
        "named-collected-neighbour",
        &[
            collected(1, 0, 1),
            deleting(text_after(2, 0, (1, 0), "x"), 2, 0),
            text_at(2, 0, "y"),
            text_at(3, 0, "z"),
        ],
    );
    let mut letter_and_what_waited = vec![2, 1, 2, 0, 0x84, 1, 0, 1, b'x', 1, 1, 0, 0x04, 1, 9];
    letter_and_what_waited.extend_from_slice(b"plainText");
    letter_and_what_waited.extend_from_slice(&[1, b'a', 1, 2, 1, 0, 1]);
    assert_kept_facts_answer_as_the_rows_do(
        "waiting-deletion",
        &[
            vec![1, 1, 2, 0, 0x81, 1, 0, 1, 1, 2, 1, 0, 1],
            letter_and_what_waited,
            text_at(2, 0, "y"),
            text_at(3, 0, "z"),
        ],
    );
    assert_kept_facts_answer_as_the_rows_do(
        "waiting-collected-content",
        &[
            vec![1, 1, 2, 0, 0x81, 1, 0, 1, 0],
            text_at(3, 0, "z"),
            text_at(1, 0, "a"),
            text_at(3, 1, "y"),
        ],
    );
    assert_kept_facts_answer_as_the_rows_do(
        "waiting-letter-collected",
        &[
            text_after(2, 0, (1, 0), "x"),
            collected(2, 0, 1),
            text_at(1, 0, "a"),
            text_at(2, 0, "y"),
            text_at(3, 0, "z"),
        ],
    );
}

/// Updates no editor writes, but any device could send: collected and deleted
/// blocks, neighbours that are missing, known clocks again, sometimes with
/// other letters. Each client cuts its clocks into the same blocks every time.
fn random_updates(seed: u64) -> Vec<Vec<u8>> {
    let mut state = seed;
    let mut below = |limit: u8| {
        state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut mixed = state;
        mixed = (mixed ^ (mixed >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((mixed ^ (mixed >> 31)) % u64::from(limit)) as u8
    };
    let blocks: Vec<Vec<(u8, u8)>> = (0..4)
        .map(|_| {
            let mut clock = 0;
            (0..26)
                .map(|_| {
                    let block = (clock, 1 + below(2));
                    clock += block.1;
                    block
                })
                .collect()
        })
        .collect();
    let mut next = [0_u8; 4];
    (0..12)
        .map(|_| {
            let first = 1 + below(3);
            let clients = if below(3) == 0 && first > 1 {
                vec![first, first - 1]
            } else {
                vec![first]
            };
            let mut update = vec![clients.len() as u8];
            for client in clients {
                let at = usize::from(client);
                let block = match below(5) {
                    0 => below(next[at] + 1),
                    1 => next[at] + 1,
                    _ => next[at],
                };
                next[at] = next[at].max(block + 1);
                let (clock, len) = blocks[at][usize::from(block)];
                update.extend_from_slice(&[1, client, clock]);
                let content = match below(6) {
                    0 => {
                        update.extend_from_slice(&[0, len]);
                        continue;
                    }
                    1 => 0x01,
                    _ => 0x04,
                };
                let (left, right) = (below(2) == 0, below(4) == 0);
                update.push(content | if left { 0x80 } else { 0 } | if right { 0x40 } else { 0 });
                for _ in 0..u8::from(left) + u8::from(right) {
                    update.extend_from_slice(&[1 + below(3), below(4)]);
                }
                if !left && !right {
                    update.extend_from_slice(&[1, 9]);
                    update.extend_from_slice(b"plainText");
                }
                update.push(len);
                if content == 0x04 {
                    let other = u8::from(below(12) == 0);
                    update.extend((0..len).map(|unit| b'a' + (clock + unit) % 25 + other));
                }
            }
            if below(2) == 0 {
                update.extend_from_slice(&[1, 1 + below(3), 1, below(4), 1 + below(2)]);
            } else {
                update.push(0);
            }
            update
        })
        .collect()
}

#[test]
fn random_updates_no_editor_writes_are_answered_as_the_rows_do() {
    let seeds = std::env::var("DOHC_CACHE_SEEDS").map_or(40, |seeds| seeds.parse().expect("seeds"));
    for seed in 0..seeds {
        assert_kept_facts_answer_as_the_rows_do(&format!("random-{seed}"), &random_updates(seed));
    }
}

#[test]
fn a_fold_drops_an_entry_whose_note_took_an_update_no_commit_verified() {
    use dohc_engine_collab::{maybe_compact, CompactOutcome};
    let (mut ts, key) =
        entry_whose_note_took_an_unverified_update("unverified-fold", Regime::LocalOnly);
    let folded = committed(maybe_compact(&mut ts.store, &key, 1, &NoFaults, 9_000).expect("fold"));
    let CompactOutcome::Compacted {
        up_to_seq,
        snapshot_sha,
        ..
    } = folded
    else {
        panic!("the fold answered {folded:?}");
    };
    ts.cache
        .note_compacted(&ts.store, &key, up_to_seq, &snapshot_sha);
    assert!(!ts.cache.contains_for_test(&key));
}

// ---- What an update must leave true of the note -------------------------------

/// `text` as one item of `client` at `clock`, at the start of the plain text.
fn text_at(client: u8, clock: u8, text: &str) -> Vec<u8> {
    let mut update = vec![1, 1, client, clock, 0x04, 1, 9];
    update.extend_from_slice(b"plainText");
    update.push(u8::try_from(text.len()).expect("a short text"));
    update.extend_from_slice(text.as_bytes());
    update.push(0);
    update
}

/// `text` as one item of `client` at `clock`, placed after the item `left`.
fn text_after(client: u8, clock: u8, left: (u8, u8), text: &str) -> Vec<u8> {
    let mut update = vec![1, 1, client, clock, 0x84, left.0, left.1];
    update.push(u8::try_from(text.len()).expect("a short text"));
    update.extend_from_slice(text.as_bytes());
    update.push(0);
    update
}

/// `text` as one item of `client` at `clock`, placed before the item `right`.
fn text_before(client: u8, clock: u8, right: (u8, u8), text: &str) -> Vec<u8> {
    let mut update = vec![1, 1, client, clock, 0x44, right.0, right.1];
    update.push(u8::try_from(text.len()).expect("a short text"));
    update.extend_from_slice(text.as_bytes());
    update.push(0);
    update
}

/// One collected block of `client` over `len` clocks from `clock`, named by
/// no delete set.
fn collected(client: u8, clock: u8, len: u8) -> Vec<u8> {
    vec![1, 1, client, clock, 0, len, 0]
}

const EMOJI_AND_X: &str = "\u{1f600}x";

/// Record `admitted` in order, then offer `refused`: it is refused with
/// nothing stored, the note goes on taking edits, and it folds once nothing
/// waits in it. `warm` keeps the writer cache between appends; otherwise
/// every append reads the note from its rows.
fn assert_refused_and_the_note_goes_on(
    tag: &str,
    warm: bool,
    admitted: &[Vec<u8>],
    refused: &[u8],
) {
    use dohc_engine_collab::{maybe_compact, CompactOutcome};

    let (mut ts, key) = setup(tag, Regime::LocalOnly);
    for (at, update) in admitted.iter().enumerate() {
        if !warm {
            ts.cache.clear();
        }
        append(&mut ts, &key, update)
            .unwrap_or_else(|error| panic!("{tag}: update {at} was answered {error:?}"));
    }
    let rows = i64::try_from(admitted.len()).expect("a short run");
    let stood = load_persisted(&ts.store, &key)
        .expect("load")
        .expect("note");

    if !warm {
        ts.cache.clear();
    }
    let answer = append(&mut ts, &key, refused);
    assert!(
        matches!(answer, Err(CollabError::ReplayParityViolation { .. })),
        "{tag}: the update was answered {answer:?}"
    );
    let marker = read_marker(&ts.store, &key).expect("marker").expect("row");
    assert_eq!(marker.head_update_seq, rows, "{tag}: a row was stored");
    let stands = load_persisted(&ts.store, &key)
        .expect("load")
        .expect("note");
    assert_eq!(
        reads(&stands.doc.encode_full_state()),
        reads(&stood.doc.encode_full_state()),
        "{tag}: the note changed"
    );

    // An ordinary edit from someone new lands, cached or not.
    if !warm {
        ts.cache.clear();
    }
    append(&mut ts, &key, &text_at(77, 0, "z")).expect("an ordinary edit");
    let stored = load_persisted(&ts.store, &key)
        .expect("load")
        .expect("note");
    if let Some(cached) = ts.cache.doc_full_state_for_test(&key) {
        assert_eq!(
            reads(&cached),
            reads(&stored.doc.encode_full_state()),
            "{tag}: the cache holds another note than the rows rebuild"
        );
    }
    if !stored.doc.has_pending_dependencies() {
        let folded = maybe_compact(&mut ts.store, &key, 1, &NoFaults, 9_000).expect("fold");
        assert!(
            matches!(
                folded,
                TxnOutcome::Committed(CompactOutcome::Compacted { .. })
            ),
            "{tag}: the fold answered {folded:?}"
        );
    }
}

/// Record `updates` in order, cached and not: each is admitted, and the note
/// then folds.
fn assert_admitted_and_folds(tag: &str, updates: &[Vec<u8>]) {
    use dohc_engine_collab::{maybe_compact, CompactOutcome};

    for warm in [false, true] {
        let tag = format!("{tag}-{}", if warm { "warm" } else { "cold" });
        let (mut ts, key) = setup(&tag, Regime::LocalOnly);
        for (at, update) in updates.iter().enumerate() {
            if !warm {
                ts.cache.clear();
            }
            append(&mut ts, &key, update)
                .unwrap_or_else(|error| panic!("{tag}: update {at} was answered {error:?}"));
        }
        let folded = maybe_compact(&mut ts.store, &key, 1, &NoFaults, 9_000).expect("fold");
        assert!(
            matches!(
                folded,
                TxnOutcome::Committed(CompactOutcome::Compacted { .. })
            ),
            "{tag}: the fold answered {folded:?}"
        );
    }
}

#[test]
fn a_collected_block_that_ends_inside_a_waiting_emoji_is_refused() {
    // An emoji and a letter of client 1 wait for client 2's first item.
    let waiting = text_before(1, 0, (2, 0), EMOJI_AND_X);
    // A collected block over the emoji's first clock alone.
    let alone = collected(1, 0, 1);
    // The same block beside the item the text waits for.
    let mut with_the_awaited_item = vec![2, 1, 2, 0, 0x04, 1, 9];
    with_the_awaited_item.extend_from_slice(b"plainText");
    with_the_awaited_item.extend_from_slice(&[1, b'b', 1, 1, 0, 0, 1, 0]);
    for warm in [false, true] {
        let mode = if warm { "warm" } else { "cold" };
        assert_refused_and_the_note_goes_on(
            &format!("collected-edge-alone-{mode}"),
            warm,
            std::slice::from_ref(&waiting),
            &alone,
        );
        assert_refused_and_the_note_goes_on(
            &format!("collected-edge-awaited-{mode}"),
            warm,
            std::slice::from_ref(&waiting),
            &with_the_awaited_item,
        );
    }
}

#[test]
fn the_item_a_waiting_emoji_waits_for_still_lands_after_a_refused_collected_block() {
    let (mut ts, key) = setup("collected-edge-then-awaited", Regime::LocalOnly);
    append(&mut ts, &key, &text_before(1, 0, (2, 0), EMOJI_AND_X)).expect("waiting text");
    assert!(append(&mut ts, &key, &collected(1, 0, 1)).is_err());
    ts.cache.clear();
    append(&mut ts, &key, &text_at(2, 0, "t")).expect("the awaited item");
    let note = load_persisted(&ts.store, &key)
        .expect("load")
        .expect("note");
    assert_eq!(note.doc.plaintext_string(), format!("{EMOJI_AND_X}t"));
    assert!(!note.doc.has_pending_dependencies());
}

#[test]
fn text_cut_inside_an_emoji_where_the_note_already_holds_a_block_is_refused() {
    // A collected block over client 1's first clock, and a delete of its
    // first three clocks: two of them wait for their text.
    let collected_and_delete = vec![1, 1, 1, 0, 0, 1, 1, 1, 1, 0, 3];
    for warm in [false, true] {
        assert_refused_and_the_note_goes_on(
            &format!("cut-at-held-block-{}", if warm { "warm" } else { "cold" }),
            warm,
            std::slice::from_ref(&collected_and_delete),
            &text_at(1, 0, EMOJI_AND_X),
        );
    }
}

#[test]
fn an_item_that_fills_a_gap_and_leans_on_what_came_after_it_is_refused() {
    for warm in [false, true] {
        let mode = if warm { "warm" } else { "cold" };
        // Client 1's second letter is stored past a gap. Its first letter
        // then names the second as its right neighbour.
        let mut first_and_second = vec![1, 2, 1, 0, 0x44, 1, 1, 1, b'a'];
        first_and_second.extend_from_slice(&[0x44, 2, 0, 1, b'b', 0]);
        assert_refused_and_the_note_goes_on(
            &format!("gap-leans-forward-{mode}"),
            warm,
            &[text_before(1, 1, (2, 0), "b"), text_at(2, 0, "t")],
            &first_and_second,
        );
        // The same through a third client: its item sits after client 1's
        // second letter, and client 1's first letter sits after that item.
        assert_refused_and_the_note_goes_on(
            &format!("gap-leans-forward-through-another-{mode}"),
            warm,
            &[
                text_before(1, 1, (2, 0), "b"),
                text_at(2, 0, "t"),
                text_after(3, 0, (1, 1), "c"),
            ],
            &text_after(1, 0, (3, 0), "a"),
        );
    }
}

#[test]
fn an_item_placed_between_two_collections_is_refused() {
    // A keyed value under one root and a letter under the plain text.
    let mut keyed_and_letter = vec![2, 1, 20, 0, 0x24, 1, 1, b'm', 1, b'k', 1, b'v'];
    keyed_and_letter.extend_from_slice(&[1, 10, 0, 0x04, 1, 9]);
    keyed_and_letter.extend_from_slice(b"plainText");
    keyed_and_letter.extend_from_slice(&[1, b'a', 0]);
    // Placed after the letter and before the keyed value.
    let between = vec![1, 1, 5, 0, 0xC4, 10, 0, 20, 0, 1, b'x', 0];
    for warm in [false, true] {
        assert_refused_and_the_note_goes_on(
            &format!("between-collections-{}", if warm { "warm" } else { "cold" }),
            warm,
            std::slice::from_ref(&keyed_and_letter),
            &between,
        );
    }
}

#[test]
fn a_base_that_places_an_item_between_two_collections_is_refused() {
    use dohc_engine_collab::claim_base;

    let mut ts = fresh_store("base-between-collections");
    let key = test_key();
    seed_parents(&mut ts.store, &key, 1_000);
    // One update: a keyed value under one root, a letter under the plain
    // text, and a letter placed after that letter and before that value.
    let mut base = vec![3, 1, 20, 0, 0x24, 1, 1, b'm', 1, b'k', 1, b'v'];
    base.extend_from_slice(&[1, 10, 0, 0x04, 1, 9]);
    base.extend_from_slice(b"plainText");
    base.extend_from_slice(&[1, b'a']);
    base.extend_from_slice(&[1, 5, 0, 0xC4, 10, 0, 20, 0, 1, b'x', 0]);

    let answer = claim_base(
        &mut ts.store,
        &key,
        ContentKind::Plaintext,
        &base,
        &NoFaults,
        2_000,
    );
    assert!(
        matches!(answer, Err(CollabError::ReplayParityViolation { .. })),
        "the base was answered {answer:?}"
    );
    assert!(read_marker(&ts.store, &key).expect("marker").is_none());
}

#[test]
fn a_lineage_installed_again_from_its_log_refuses_what_an_append_refuses() {
    use dohc_engine_collab::{reinstall_lineage_in_tx, LoggedBaseOrigin, LoggedUpdate};

    let install = |tag: &str, updates: &[Vec<u8>]| {
        let mut ts = fresh_store(tag);
        let key = test_key();
        seed_parents(&mut ts.store, &key, 1_000);
        let base = Ydoc::wire();
        base.apply(&text_at(9, 0, "s")).expect("a base");
        let base = base.encode_full_state();
        let logged: Vec<LoggedUpdate> = updates
            .iter()
            .map(|update| (None, None, update.clone()))
            .collect();
        let origin = LoggedBaseOrigin::Update {
            origin_id: "peer".into(),
            origin_seq: 1,
        };
        let installed = ts.store.write_with(&NoFaults, |tx| {
            reinstall_lineage_in_tx(
                tx,
                &key,
                ContentKind::Plaintext,
                &base,
                &origin,
                &logged,
                2_000,
            )
        });
        let marker = read_marker(&ts.store, &key).expect("marker");
        (installed, marker)
    };

    // A keyed value under one root and a letter under the plain text.
    let mut keyed_and_letter = vec![2, 1, 20, 0, 0x24, 1, 1, b'm', 1, b'k', 1, b'v'];
    keyed_and_letter.extend_from_slice(&[1, 10, 0, 0x04, 1, 9]);
    keyed_and_letter.extend_from_slice(b"plainText");
    keyed_and_letter.extend_from_slice(&[1, b'a', 0]);
    // Placed after the letter and before the keyed value.
    let between = vec![1, 1, 5, 0, 0xC4, 10, 0, 20, 0, 1, b'x', 0];

    let (installed, marker) = install(
        "reinstall-admitted",
        &[keyed_and_letter.clone(), text_at(2, 0, "z")],
    );
    assert!(matches!(installed, Ok(TxnOutcome::Committed(()))));
    assert_eq!(marker.expect("a lineage").head_update_seq, 2);

    let (installed, marker) = install("reinstall-refused", &[keyed_and_letter, between]);
    assert!(
        matches!(installed, Err(CollabError::ReplayParityViolation { .. })),
        "the install was answered {installed:?}"
    );
    assert!(marker.is_none(), "a refused install left a lineage");
}

#[test]
fn an_append_under_a_snapshot_past_the_head_warms_no_note_its_rows_do_not_rebuild() {
    let (mut ts, key) = setup("snapshot-past-the-head", Regime::LocalOnly);
    append(&mut ts, &key, &text_at(1, 0, "a")).expect("a letter");
    // A torn store: a snapshot one past the head. A load reads it and no row
    // after it, so it never reads the row the next append writes there.
    let ahead = Ydoc::wire();
    ahead.apply(&text_at(1, 0, "a")).expect("a");
    ahead.apply(&text_at(3, 0, "s")).expect("s");
    committed(
        ts.store
            .write_with(&NoFaults, |tx| -> Result<(), CollabError> {
                let snapshot =
                    dohc_engine_storage::put_binary_blob(tx, &ahead.encode_full_state())?;
                let vector =
                    dohc_engine_storage::put_binary_blob(tx, &ahead.encode_state_vector())?;
                tx.execute(
                    "INSERT INTO ydoc_snapshots VALUES (?1,?2,?3,2,?4,?5,2000)",
                    rusqlite::params![
                        key.workspace_id,
                        key.version_id,
                        key.object_id,
                        snapshot,
                        vector
                    ],
                )
                .map_err(|error| CollabError::Corrupt {
                    reason: error.to_string(),
                })?;
                Ok(())
            })
            .expect("a stored snapshot"),
    );
    ts.cache.clear();
    append(&mut ts, &key, &text_at(2, 0, "z")).expect("an ordinary edit");
    let stored = load_persisted(&ts.store, &key)
        .expect("load")
        .expect("note");
    assert!(!stored.doc.plaintext_string().contains('z'));
    if let Some(cached) = ts.cache.doc_full_state_for_test(&key) {
        assert_eq!(reads(&cached), reads(&stored.doc.encode_full_state()));
    }
}

#[test]
fn updates_honest_writers_send_out_of_order_or_again_are_admitted_and_fold() {
    // Client 7's later text arrives first and waits; the item it follows
    // arrives and it is stored past a gap; the gap then fills.
    assert_admitted_and_folds(
        "out-of-order",
        &[
            text_at(7, 0, "aaaaa"),
            text_after(7, 10, (8, 3), "bbbbb"),
            text_at(8, 0, "ddddd"),
            text_at(9, 0, "o"),
            text_after(7, 5, (7, 4), "ccccc"),
        ],
    );
    // The same block, grown, sent again.
    assert_admitted_and_folds("grown-block", &[text_at(1, 0, "ab"), text_at(1, 0, "abcd")]);
    // A writer that collects what it deletes: an emoji typed, deleted whole
    // and collected, then that writer's full state.
    let (typed, full) = {
        use yrs::{ReadTxn, Text, Transact};
        let peer = yrs::Doc::with_options(yrs::Options {
            client_id: yrs::ClientID::new(7),
            offset_kind: yrs::OffsetKind::Utf16,
            skip_gc: false,
            ..yrs::Options::default()
        });
        let text = peer.get_or_insert_text("plainText");
        let typed = {
            let mut txn = peer.transact_mut();
            text.insert(&mut txn, 0, "a\u{1f600}b");
            txn.encode_update_v1()
        };
        text.remove_range(&mut peer.transact_mut(), 1, 2);
        let full = peer
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        (typed, full)
    };
    assert_admitted_and_folds("collected-emoji", &[typed, full]);
}
