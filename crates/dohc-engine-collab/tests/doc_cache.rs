use crate::common;

use common::*;
use dohc_engine_collab::{
    close_session, ensure_marker, load_persisted, maybe_compact, read_marker, record_local_update,
    record_update_in_tx, CollabError, ContentKind, DocKey, LocalAppend, MarkerCreation, Regime,
    WriterDocCache, Ydoc,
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

fn flip_payload_byte(update: &[u8], from: u8, to: u8) -> Vec<u8> {
    let marker = b"plainText";
    let marker_at = update
        .windows(marker.len())
        .position(|window| window == marker)
        .expect("plainText root marker present");
    let payload_len_at = marker_at + marker.len();
    let payload_start = payload_len_at + 1;
    let payload_end = payload_start + usize::from(update[payload_len_at]);
    let positions: Vec<usize> = update[payload_start..payload_end]
        .iter()
        .enumerate()
        .filter_map(|(offset, byte)| (*byte == from).then_some(payload_start + offset))
        .collect();
    assert_eq!(
        positions.len(),
        1,
        "payload byte must be unambiguous in the plaintext payload"
    );
    let mut hostile = update.to_vec();
    hostile[positions[0]] = to;
    hostile
}

fn inject_row(store: &mut EngineStore, key: &DocKey, bytes: &[u8], seq: i64) {
    let outcome = store
        .write_with(&NoFaults, |tx| -> Result<(), CollabError> {
            dohc_engine_storage::put_binary_blob(tx, bytes)?;
            tx.execute(
                "INSERT INTO ydoc_updates \
                 (workspace_id, version_id, object_id, seq, update_blob_sha256, recorded_at_ms) \
                 VALUES (?1, ?2, ?3, ?4, ?5, 0)",
                rusqlite::params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    seq,
                    dohc_engine_collab::hex_sha256(bytes),
                ],
            )
            .map_err(|e| CollabError::Corrupt {
                reason: e.to_string(),
            })?;
            tx.execute(
                "UPDATE ydoc_docs SET head_update_seq = ?4 \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id, seq],
            )
            .map_err(|e| CollabError::Corrupt {
                reason: e.to_string(),
            })?;
            Ok(())
        })
        .expect("inject row");
    committed(outcome);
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

#[test]
fn tuple_probe_rejects_a_hostile_candidate_after_raw_sql_injection() {
    let (mut ts, key) = setup("cache-t1-injection", Regime::LocalOnly);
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

    let u2 = independent_insert("z");
    inject_row(&mut ts.store, &key, &u2, 2);

    let hostile = flip_payload_byte(&u2, b'z', b'y');
    let before = ts.cache.stats();
    let error = record_local_update(
        &mut ts.store,
        &mut ts.cache,
        &key,
        &hostile,
        LocalAppend::default(),
        &NoFaults,
        1_002,
        |_tx, _outcome, _update_sha| Ok(()),
    )
    .expect_err("a clock redefinition must be rejected");
    assert!(
        matches!(error, CollabError::ReplayParityViolation { .. }),
        "expected ReplayParityViolation, got {error:?}"
    );
    let after = ts.cache.stats();
    assert_eq!(
        after.hits, before.hits,
        "the stale entry must not serve the gate"
    );
    assert_eq!(
        after.misses,
        before.misses + 1,
        "the head mismatch must fall back to a full rebuild"
    );

    let u3 = independent_insert("c");
    committed(
        record_local_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &u3,
            LocalAppend::default(),
            &NoFaults,
            1_003,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("u3"),
    );
    let content = projected(&ts.store, &key);
    assert!(content.contains('z') && content.contains('c'));
}

// ---- T2: ABA and poisoning against the differential check -------------------

#[cfg(debug_assertions)]
#[test]
#[should_panic(expected = "CACHE-VALID")]
fn differential_check_catches_a_prune_aba_that_matches_the_tuple() {
    let (mut ts, key) = setup("cache-t2-aba", Regime::LocalOnly);
    let u1a = independent_insert("a");
    let u2 = independent_insert("b");
    committed(
        record_local_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &u1a,
            LocalAppend::default(),
            &NoFaults,
            1_001,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("u1a"),
    );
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

    raw_prune(&mut ts.store, &key); // reset hook deliberately skipped
    let u1b = independent_insert("c");
    let outcome = ts
        .store
        .write_with(&NoFaults, |tx| -> Result<(), CollabError> {
            record_update_in_tx(tx, &key, &u1b, None, None, 1_003)?;
            record_update_in_tx(tx, &key, &u2, None, None, 1_004)?;
            Ok(())
        })
        .expect("re-append");
    committed(outcome);

    // Tuple matches (head 2, same head-row sha, same claim fields) while the
    // replay bytes differ: the differential check must panic.
    let u3 = independent_insert("d");
    let _ = record_local_update(
        &mut ts.store,
        &mut ts.cache,
        &key,
        &u3,
        LocalAppend::default(),
        &NoFaults,
        1_005,
        |_tx, _outcome, _update_sha| Ok(()),
    );
}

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

#[test]
fn a_warmed_cache_does_not_change_forced_close_corruption_detection() {
    let (mut ts, key) = setup("cache-forced-close-pin", Regime::Replicated);
    let u1 = independent_insert("x");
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
    assert!(ts.cache.contains_for_test(&key), "the cache is warm");
    assert!(
        ts.cache.gate_scratch_is_resident_for_test(&key),
        "the #851 pin runs with the F2 scratch warm"
    );

    committed(maybe_compact(&mut ts.store, &key, 0, &NoFaults, 1_002).expect("forced fold"));

    // Corrupt the snapshot reference (FKs off for one connection-level
    // statement, mirroring durable_regimes' forced-compaction test).
    ts.store
        .read_with(|conn| -> rusqlite::Result<()> {
            conn.pragma_update(None, "foreign_keys", false)?;
            conn.execute(
                "UPDATE ydoc_snapshots SET snapshot_blob_sha256 = 'deadbeef' \
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
            )?;
            conn.pragma_update(None, "foreign_keys", true)?;
            Ok(())
        })
        .expect("corrupt the snapshot reference");

    let error = close_session(&mut ts.store, &key, false, None, &NoFaults, 1_003)
        .expect_err("forced close must surface the corruption, warm cache or not");
    assert!(
        matches!(error, CollabError::Corrupt { .. }),
        "expected Corrupt, got {error:?}"
    );
}

/// Prune every CRDT row and rewind the head to 0 without touching the cache —
/// the raw shape of a local-only prune whose reset hook was skipped.
fn raw_prune(store: &mut EngineStore, key: &DocKey) {
    let outcome = store
        .write_with(&NoFaults, |tx| -> Result<(), CollabError> {
            for sql in [
                "DELETE FROM ydoc_updates \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                "DELETE FROM ydoc_snapshots \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                "UPDATE ydoc_docs SET head_update_seq = 0, head_snapshot_seq = 0 \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
            ] {
                tx.execute(
                    sql,
                    rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                )
                .map_err(|e| CollabError::Corrupt {
                    reason: e.to_string(),
                })?;
            }
            Ok(())
        })
        .expect("raw prune");
    committed(outcome);
}
