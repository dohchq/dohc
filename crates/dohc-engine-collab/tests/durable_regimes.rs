//! Durable lineage changes, replay, and recovery of committed writes after a lost acknowledgement.

use crate::common;

use common::*;
use dohc_engine_collab::ContentKind;
use dohc_engine_collab::WriterDocCache;
use dohc_engine_collab::{
    claim_base, claim_base_at_relay, close_session, ensure_marker, fresh_successor_base,
    load_persisted, maybe_compact, read_marker, record_base_coordinate_in_tx, record_local_update,
    replace_lineage_with_successor, replace_reviewed_lineage_with_successor_in_tx,
    BaseCoordinateRecord, BaseRelayCoordinate, ClaimOutcome, CloseOutcome, CollabError, DocKey,
    LineageClaimStatus, LineageGuard, LocalAppend, MarkerCreation, Regime, SuccessorAuthor,
    SuccessorIdentity, SuccessorIdentityInput, SuccessorInstallOutcome, SuccessorReplacement, Ydoc,
};
use dohc_engine_storage::{EngineStore, NoFaults, TxnOutcome};

fn committed<T>(o: TxnOutcome<T>) -> T {
    match o {
        TxnOutcome::Committed(v) => v,
        TxnOutcome::Crashed { .. } => panic!("expected committed, got crashed"),
    }
}

fn plaintext_base_and_delta() -> (Vec<u8>, Vec<u8>) {
    let doc = Ydoc::wire();
    doc.plaintext_insert(0, "hello ");
    let base = doc.encode_full_state();
    let peer = Ydoc::wire();
    peer.apply(&base).expect("peer base");
    let delta = peer.plaintext_insert(6, "world");
    (base, delta)
}

fn set_base_digest(store: &mut EngineStore, key: &DocKey, column: &str, sha: &str) {
    committed(
        store
            .write_with(&NoFaults, |tx| {
                let changed = tx
                    .execute(
                        &format!(
                            "UPDATE ydoc_snapshots SET {column}=?4 \
                WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND up_to_seq=0"
                        ),
                        rusqlite::params![key.workspace_id, key.version_id, key.object_id, sha],
                    )
                    .map_err(sql_err)?;
                assert_eq!(changed, 1, "set base {column}");
                Ok::<_, CollabError>(())
            })
            .expect("set base digest"),
    );
}

fn storage_fingerprint(store: &EngineStore, key: &DocKey) -> Vec<String> {
    store
        .read_with(|conn| -> Result<Vec<String>, CollabError> {
            let mut statement = conn
                .prepare(
                    "SELECT row_state FROM ( \
                     SELECT 'doc|' || quote(path) || '|' || content_kind || '|' || regime || '|' || \
                            head_update_seq || '|' || head_snapshot_seq || '|' || \
                            lineage_claim_status || '|' || quote(lineage_claim_id) || '|' || \
                            quote(base_origin_id) || '|' || quote(base_origin_seq) || '|' || \
                            quote(base_relay_seq) || '|' || base_relay_confirmed_absent || '|' || \
                            updated_at_ms AS row_state \
                     FROM ydoc_docs \
                     WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
                     UNION ALL \
                     SELECT 'inactive|' || lineage_claim_id || '|' || disposition || '|' || \
                            full_state_blob_sha256 || '|' || state_vector_blob_sha256 \
                     FROM ydoc_inactive_lineages \
                     WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
                     UNION ALL \
                     SELECT 'update|' || seq || '|' || update_blob_sha256 || '|' || \
                            quote(actor_origin_id) || '|' || recorded_at_ms \
                     FROM ydoc_updates \
                     WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
                     UNION ALL \
                     SELECT 'snapshot|' || up_to_seq || '|' || snapshot_blob_sha256 || '|' || \
                            state_vector_blob_sha256 || '|' || recorded_at_ms \
                     FROM ydoc_snapshots \
                     WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
                     UNION ALL \
                     SELECT 'request|' || request_id || '|' || payload_hash || '|' || \
                            result_seq || '|' || committed_at || '|' || quote(kind) \
                     FROM engine_requests \
                     UNION ALL \
                     SELECT 'binary|' || sha256 || '|' || byte_length || '|' || hex(bytes) \
                     FROM binary_blobs \
                     UNION ALL \
                     SELECT 'log|' || workspace_id || '|' || origin_id || '|' || origin_seq || '|' || \
                            op_kind || '|' || payload_json || '|' || recorded_at_ms || '|' || imported \
                     FROM replication_log \
                     ) ORDER BY row_state",
                )
                .map_err(sql_err)?;
            let rows = statement
                .query_map(
                    rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                    |row| row.get(0),
                )
                .map_err(sql_err)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(sql_err)?;
            Ok(rows)
        })
        .expect("storage fingerprint")
}

/// Seed an engine write with a job, then a capture of the same bytes.
/// Both moments name the path checked for pending disk writes on close.
fn seed_head(
    store: &mut dohc_engine_storage::EngineStore,
    key: &DocKey,
    text: &str,
    engine_write_status: Option<&str>,
) {
    let (order, moment, metadata_origin) = if engine_write_status.is_some() {
        (1, "head-moment", "ydoc")
    } else {
        (2, "captured-moment", "capture")
    };
    store
        .write_with(&NoFaults, |tx| {
            let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
            tx.execute(
                "INSERT OR IGNORE INTO blobs (sha256, byte_length, text) VALUES (?1, ?2, ?3)",
                rusqlite::params![sha, text.len() as i64, text],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)?;
            tx.execute(
                "INSERT OR IGNORE INTO versions \
                 (workspace_id, version_id, kind, name, created_at_ms) \
                 VALUES (?1, ?2, 'main', 'main', 1)",
                rusqlite::params![key.workspace_id, key.version_id],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)?;
            tx.execute(
                "INSERT INTO moments (workspace_id, version_id, object_id, path, moment_id, \
                 moment_order, recorded_at_ms, operation, after_blob_sha256, before_present, metadata_origin) \
                 VALUES (?1, ?2, ?3, 'notes/doc.md', ?4, ?5, ?5, 'write', ?6, 0, ?7)",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id, moment, order, sha, metadata_origin],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)?;
            tx.execute(
                "INSERT OR REPLACE INTO snapshots \
                 (workspace_id, version_id, object_id, path, blob_sha256, updated_at_ms, \
                  latest_moment_id, metadata_origin) \
                 VALUES (?1, ?2, ?3, 'notes/doc.md', ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    sha,
                    order,
                    moment,
                    metadata_origin
                ],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)?;
            if let Some(status) = engine_write_status {
                let binary_sha = dohc_engine_storage::put_binary_blob(tx, text.as_bytes())?;
                tx.execute(
                    "INSERT OR REPLACE INTO materialization_jobs \
                     (job_id, workspace_id, target_path, content_sha256, preimage_present, \
                      target_generation, status, created_at_ms, operation) \
                     VALUES ('ydoc-mat_head-moment', ?1, 'notes/doc.md', ?2, 0, 1, ?3, 1, 'write')",
                    rusqlite::params![key.workspace_id, binary_sha, status],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)?;
            }
            Ok::<_, dohc_engine_storage::StorageError>(())
        })
        .expect("seed the head");
}

#[test]
fn a_head_the_engine_wrote_but_never_landed_still_refuses_the_local_close() {
    for status in ["conflict", "complete"] {
        let mut ts = fresh_store("engine-head-never-landed");
        let key = test_key();
        seed_parents(&mut ts.store, &key, 1_000);
        committed(
            ensure_marker(
                &mut ts.store,
                &key,
                ContentKind::Plaintext,
                Regime::LocalOnly,
                &NoFaults,
                1_000,
            )
            .expect("marker"),
        );
        let doc = Ydoc::wire();
        let delta = doc.plaintext_insert(0, "what the user typed");
        committed(append_local(&mut ts.store, &mut ts.cache, &key, &delta, 1_100).expect("rec"));
        // Isolate the origin guard. Unresolved authors would independently
        // prevent pruning even if the captured bytes matched.
        committed(
            ts.store
                .write_with(&NoFaults, |tx| {
                    dohc_engine_collab::author_coverage::reset_in(tx, &key, false)
                })
                .expect("clear the pending author"),
        );
        seed_head(&mut ts.store, &key, "what the user typed", Some(status));
        assert!(
            matches!(
                close_session(&mut ts.store, &key, false, None, &NoFaults, 1_400),
                Err(CollabError::UnsettledClose)
            ),
            "an engine write ({status}) needs a settle marker"
        );
        assert_eq!(count(&ts.store, "ydoc_updates", &key), 1);

        // Same bytes, with a capture proving they were read from disk.
        // The terminal job from the earlier write must not prevent pruning.
        seed_head(&mut ts.store, &key, "what the user typed", None);
        assert!(matches!(
            committed(
                close_session(&mut ts.store, &key, false, None, &NoFaults, 1_500)
                    .expect("matching capture covers this close")
            ),
            CloseOutcome::Pruned {
                removed_updates: 1,
                removed_snapshots: 0
            }
        ));
    }
}

#[test]
fn base_is_claimed_exactly_once() {
    let mut ts = fresh_store("base-once");
    let key = test_key();
    seed_parents(&mut ts.store, &key, 1_000);
    let (base, delta) = plaintext_base_and_delta();

    let first = committed(
        claim_base(
            &mut ts.store,
            &key,
            ContentKind::Plaintext,
            &base,
            &NoFaults,
            1_000,
        )
        .expect("first"),
    );
    let first_sha = match first {
        ClaimOutcome::Claimed { base_snapshot_sha } => base_snapshot_sha,
        ClaimOutcome::Resumed => panic!("first claim must mint the base"),
        other => panic!("local first claim cannot arbitrate: {other:?}"),
    };
    assert_eq!(
        read_marker(&ts.store, &key)
            .expect("m")
            .expect("marker")
            .lineage_claim_status,
        LineageClaimStatus::Exact
    );
    assert_eq!(
        count(&ts.store, "ydoc_snapshots", &key),
        1,
        "exactly one base"
    );

    let second = committed(
        claim_base(
            &mut ts.store,
            &key,
            ContentKind::Plaintext,
            &base,
            &NoFaults,
            1_400,
        )
        .expect("second"),
    );
    assert!(
        matches!(second, ClaimOutcome::Resumed),
        "identical base retry → resume"
    );
    committed(
        apply_remote(&mut ts.store, &key, "peer-compact-base", 1, delta, 1_450)
            .expect("append before base-proof compaction")
            .outcome,
    );
    let compacted = committed(
        close_session(&mut ts.store, &key, false, None, &NoFaults, 1_475)
            .expect("compact claimed lineage"),
    );
    assert!(matches!(compacted, CloseOutcome::Compacted(_)));
    assert_eq!(
        count(&ts.store, "ydoc_snapshots", &key),
        2,
        "compaction keeps seq 0 beside the folded head"
    );
    let after_compaction = committed(
        claim_base(
            &mut ts.store,
            &key,
            ContentKind::Plaintext,
            &base,
            &NoFaults,
            1_480,
        )
        .expect("retry the base after compaction"),
    );
    assert!(
        matches!(after_compaction, ClaimOutcome::Resumed),
        "the permanent seq-0 proof survives compaction"
    );
    // A claim with different base bytes must refuse — silently resuming (and
    // acking) a divergent base would drop that lineage while the relay
    // cursor advances past it. Mutation check: drop the stored-sha
    // comparison in `claim_base_in_tx`'s resumed branch — this claim then
    // resumes and the error assertion fails.
    let other = Ydoc::wire();
    other.plaintext_insert(0, "different seed");
    let other_base = other.encode_full_state();
    let diverged = claim_base(
        &mut ts.store,
        &key,
        ContentKind::Plaintext,
        &other_base,
        &NoFaults,
        1_500,
    )
    .expect_err("divergent base must refuse");
    assert!(
        matches!(diverged, CollabError::BaseStateDiverged),
        "expected BaseStateDiverged, got {diverged:?}"
    );
    assert_eq!(
        count(&ts.store, "ydoc_snapshots", &key),
        2,
        "the rejected claim changes neither proof nor folded head"
    );
    let base_sha_now = ts
        .store
        .read_with(|c| -> Result<String, CollabError> {
            c.query_row(
                "SELECT snapshot_blob_sha256 FROM ydoc_snapshots \
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND up_to_seq=0",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                |r| r.get(0),
            )
            .map_err(sql_err)
        })
        .expect("sha");
    assert_eq!(base_sha_now, first_sha, "first base survives");
}

#[test]
fn a_competing_base_waits_for_relay_order_then_the_earliest_base_wins() {
    let mut ts = fresh_store("base-order");
    let store = &mut ts.store;
    let key = test_key();
    let kind = ContentKind::Plaintext;
    seed_parents(store, &key, 1_000);
    let (local, _) = plaintext_base_and_delta();
    let ClaimOutcome::Claimed { base_snapshot_sha } = committed(
        claim_base(store, &key, kind, &local, &NoFaults, 1_001).expect("claim local base"),
    ) else {
        panic!("expected a new base")
    };
    let remote = Ydoc::wire();
    remote.plaintext_insert(0, "remote");
    let rival = remote.encode_full_state();
    let claim = |store: &mut EngineStore, bytes: &[u8], origin: &str, seq| {
        let coordinate = BaseRelayCoordinate::new(origin, 1, seq).expect("relay position");
        claim_base_at_relay(store, &key, kind, bytes, &coordinate, &NoFaults, 1_010).map(committed)
    };

    let pending = storage_fingerprint(store, &key);
    assert!(matches!(
        claim(store, &rival, "peer", 8),
        Err(CollabError::BaseRelaySequencePending)
    ));
    assert_eq!(storage_fingerprint(store, &key), pending);
    committed(
        store
            .write_with(&NoFaults, |tx| {
                record_base_coordinate_in_tx(
                    tx,
                    BaseCoordinateRecord {
                        key: &key,
                        lineage_claim_id: &base_snapshot_sha,
                        origin_id: "local",
                        origin_seq: 1,
                        relay_seq: None,
                        now_ms: 1_005,
                    },
                )?;
                dohc_engine_collab::mark_base_coordinate_absent_in_tx(
                    tx,
                    &key,
                    &base_snapshot_sha,
                    "local",
                    1,
                    1_006,
                )
            })
            .expect("the local base never reached the relay"),
    );
    let ClaimOutcome::Replaced {
        losing_lineage_claim_id,
        winner,
    } = claim(store, &rival, "peer", 8).expect("replace absent base")
    else {
        panic!("the confirmed absent base must lose")
    };
    assert_eq!(losing_lineage_claim_id, base_snapshot_sha);
    assert_eq!(winner.place(), Some(8));
    let reload = |store: &EngineStore| {
        load_persisted(store, &key)
            .expect("reload")
            .expect("winning base")
    };
    assert_eq!(reload(store).doc.encode_full_state(), rival);
    let held = storage_fingerprint(store, &key);
    assert!(matches!(
        claim(store, &local, "third", 8),
        Err(CollabError::BaseRelaySequenceCollision { relay_seq: 8 })
    ));
    let later = claim(store, &local, "third", 9).expect("later base");
    assert!(matches!(later, ClaimOutcome::AlreadyWon { winner } if winner.place() == Some(8)));
    assert_eq!(storage_fingerprint(store, &key), held);
    let earlier = claim(store, &local, "third", 7).expect("earlier base");
    assert!(matches!(earlier, ClaimOutcome::Replaced { winner, .. } if winner.place() == Some(7)));
    let loaded = reload(store);
    assert_eq!(loaded.marker.lineage_claim_id, Some(base_snapshot_sha));
    assert_eq!(loaded.doc.encode_full_state(), local);
    assert_eq!(count(store, "ydoc_snapshots", &key), 1);
}

#[test]
fn successor_cas_archives_the_exact_predecessor_and_replays_without_mutation() {
    let scratch = unique_dir("successor-cas");
    let mut store = open_at(&scratch, 1_000);
    let key = test_key();
    seed_parents(&mut store, &key, 1_000);
    let (base, delta) = plaintext_base_and_delta();
    let predecessor_claim_id = match committed(
        claim_base(
            &mut store,
            &key,
            ContentKind::Plaintext,
            &base,
            &NoFaults,
            1_000,
        )
        .expect("claim predecessor"),
    ) {
        ClaimOutcome::Claimed { base_snapshot_sha } => base_snapshot_sha,
        ClaimOutcome::Resumed => panic!("the first base must be claimed"),
        other => panic!("local first claim cannot arbitrate: {other:?}"),
    };
    committed(
        apply_remote(&mut store, &key, "peer-a", 1, delta, 1_100)
            .expect("extend predecessor")
            .outcome,
    );
    committed(
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE ydoc_docs SET path='notes/a.txt' \
                     WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                    rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)?;
                Ok::<_, dohc_engine_storage::StorageError>(())
            })
            .expect("set predecessor path"),
    );
    let predecessor = load_persisted(&store, &key)
        .expect("load predecessor")
        .expect("predecessor marker");
    assert_eq!(
        predecessor
            .doc
            .project(ContentKind::Plaintext)
            .expect("project predecessor")
            .content,
        "hello world"
    );
    let predecessor_state_vector_sha256 =
        dohc_engine_collab::hex_sha256(&predecessor.doc.encode_state_vector());
    assert_eq!(
        predecessor.marker.lineage_claim_id.as_deref(),
        Some(predecessor_claim_id.as_str())
    );

    let successor_text = "the reviewed result\n";
    let predecessor_preimage = dohc_engine_collab::hex_sha256(b"hello world");
    let successor_result = dohc_engine_collab::hex_sha256(successor_text.as_bytes());
    let successor_identity = SuccessorIdentity::derive(SuccessorIdentityInput {
        key: &key,
        predecessor_claim_id: &predecessor_claim_id,
        predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
        artifact_op_kind: "moment.append",
        artifact_id: "moment-successor",
        artifact_preimage_sha256: &predecessor_preimage,
        content_kind: ContentKind::Plaintext,
        result_sha256: &successor_result,
    });
    let successor = fresh_successor_base(&successor_identity, successor_text)
        .expect("construct successor base");
    let cross_bound_state_vector = "0".repeat(64);
    assert_ne!(cross_bound_state_vector, predecessor_state_vector_sha256);
    let cross_bound_text = "descriptor belongs to another predecessor state\n";
    let cross_bound_result = dohc_engine_collab::hex_sha256(cross_bound_text.as_bytes());
    let cross_bound_identity = SuccessorIdentity::derive(SuccessorIdentityInput {
        key: &key,
        predecessor_claim_id: &predecessor_claim_id,
        predecessor_state_vector_sha256: &cross_bound_state_vector,
        artifact_op_kind: "moment.append",
        artifact_id: "moment-cross-bound-successor",
        artifact_preimage_sha256: &predecessor_preimage,
        content_kind: ContentKind::Plaintext,
        result_sha256: &cross_bound_result,
    });
    let cross_bound = fresh_successor_base(&cross_bound_identity, cross_bound_text)
        .expect("construct cross-bound successor");
    let before_cross_bound = storage_fingerprint(&store, &key);
    let cross_bound_error = replace_lineage_with_successor(
        &mut store,
        SuccessorReplacement {
            key: &key,
            expected_predecessor_claim_id: &predecessor_claim_id,
            expected_predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
            path: "notes/a.txt",
            successor: &cross_bound,
            scene_result: None,
            author: SuccessorAuthor::default(),
            now_ms: 1_150,
        },
        &NoFaults,
    )
    .expect_err("the successor descriptor must bind the same predecessor vector as the CAS");
    assert!(
        matches!(
            &cross_bound_error,
            CollabError::InvalidSuccessorBase {
                constraint: "predecessor state vector matches the successor CAS",
                expected,
                observed,
            } if expected == &predecessor_state_vector_sha256
                && observed == &cross_bound_state_vector
        ),
        "unexpected cross-binding error: {cross_bound_error:?}"
    );
    assert_eq!(
        storage_fingerprint(&store, &key),
        before_cross_bound,
        "a cross-bound descriptor must not mutate any lineage row"
    );
    let installed = committed(
        replace_lineage_with_successor(
            &mut store,
            SuccessorReplacement {
                key: &key,
                expected_predecessor_claim_id: &predecessor_claim_id,
                expected_predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
                path: "notes/a.txt",
                successor: &successor,
                scene_result: None,
                author: SuccessorAuthor::default(),
                now_ms: 1_200,
            },
            &NoFaults,
        )
        .expect("install successor"),
    );
    assert_eq!(
        installed,
        SuccessorInstallOutcome::Installed {
            predecessor_claim_id: predecessor_claim_id.clone(),
            successor_claim_id: successor.lineage_claim_id.clone(),
            record_facts: None,
        }
    );
    let active = read_marker(&store, &key)
        .expect("read active marker")
        .expect("active marker");
    assert_eq!(
        active.lineage_claim_id.as_deref(),
        Some(successor.lineage_claim_id.as_str())
    );
    assert_eq!(
        active.lineage_parent_claim_id.as_deref(),
        Some(predecessor_claim_id.as_str())
    );
    assert_eq!(
        active.lineage_epoch_tag.as_deref(),
        Some(successor.epoch_tag.as_str())
    );
    assert_eq!(active.path.as_deref(), Some("notes/a.txt"));
    assert_eq!(count(&store, "ydoc_updates", &key), 0);
    assert_eq!(count(&store, "ydoc_snapshots", &key), 1);
    assert_eq!(count(&store, "ydoc_inactive_lineages", &key), 1);
    assert_eq!(
        load_persisted(&store, &key)
            .expect("load successor")
            .expect("successor marker")
            .doc
            .project(ContentKind::Plaintext)
            .expect("project successor")
            .content,
        successor_text
    );

    let successor_peer = Ydoc::wire();
    successor_peer
        .apply(&successor.update)
        .expect("load the installed successor base");
    let successor_delta =
        successor_peer.plaintext_insert(successor_text.chars().count() as u32, "after install\n");
    committed(
        apply_remote(
            &mut store,
            &key,
            "peer-successor",
            2,
            successor_delta,
            1_225,
        )
        .expect("append to the successor")
        .outcome,
    );
    let compacted = committed(
        close_session(&mut store, &key, false, None, &NoFaults, 1_250)
            .expect("compact the successor"),
    );
    assert!(matches!(compacted, CloseOutcome::Compacted(_)));
    let snapshot_shape: (i64, i64, i64) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*), MIN(up_to_seq), MAX(up_to_seq) \
                 FROM ydoc_snapshots \
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)
        })
        .expect("read compacted successor snapshots");
    assert_eq!(
        snapshot_shape,
        (2, 0, 1),
        "successor compaction retains its permanent seq-0 replay proof"
    );

    drop(store);
    let mut store = reopen(&scratch);
    struct ArchivedLineageRow {
        claim_id: String,
        parent_claim_id: Option<String>,
        disposition: String,
        content_kind: String,
        path: Option<String>,
        epoch_tag: Option<String>,
        full_state_blob_sha256: String,
        state_vector_blob_sha256: String,
    }
    let archived = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT lineage_claim_id, parent_claim_id, disposition, content_kind, path, \
                        epoch_tag, full_state_blob_sha256, state_vector_blob_sha256 \
                 FROM ydoc_inactive_lineages \
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                |row| {
                    Ok(ArchivedLineageRow {
                        claim_id: row.get(0)?,
                        parent_claim_id: row.get(1)?,
                        disposition: row.get(2)?,
                        content_kind: row.get(3)?,
                        path: row.get(4)?,
                        epoch_tag: row.get(5)?,
                        full_state_blob_sha256: row.get(6)?,
                        state_vector_blob_sha256: row.get(7)?,
                    })
                },
            )
            .map_err(sql_err)
        })
        .expect("read archived lineage after reopen");
    assert_eq!(archived.claim_id, predecessor_claim_id);
    assert_eq!(
        archived.parent_claim_id, None,
        "a root predecessor has no parent"
    );
    assert_eq!(archived.disposition, "superseded-predecessor");
    assert_eq!(archived.content_kind, "plaintext");
    assert_eq!(archived.path.as_deref(), Some("notes/a.txt"));
    assert_eq!(
        archived.epoch_tag, None,
        "a root predecessor has no epoch tag"
    );
    let archived_full_state = store
        .get_binary_blob(&archived.full_state_blob_sha256)
        .expect("read archived full state")
        .expect("archived full state blob");
    let archived_state_vector = store
        .get_binary_blob(&archived.state_vector_blob_sha256)
        .expect("read archived state vector")
        .expect("archived state vector blob");
    let archived_doc = Ydoc::wire();
    archived_doc
        .apply(&archived_full_state)
        .expect("replay archived full state");
    assert_eq!(
        archived_doc
            .project(ContentKind::Plaintext)
            .expect("project archived predecessor")
            .content,
        "hello world"
    );
    assert_eq!(archived_doc.encode_state_vector(), archived_state_vector);

    let successor_state_vector_sha256 = dohc_engine_collab::hex_sha256(&successor.state_vector);
    assert_ne!(archived.full_state_blob_sha256, successor.lineage_claim_id);
    set_base_digest(
        &mut store,
        &key,
        "snapshot_blob_sha256",
        &archived.full_state_blob_sha256,
    );
    let before_wrong_base_replay = storage_fingerprint(&store, &key);
    let wrong_base_replay = replace_lineage_with_successor(
        &mut store,
        SuccessorReplacement {
            key: &key,
            expected_predecessor_claim_id: &predecessor_claim_id,
            expected_predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
            path: "notes/a.txt",
            successor: &successor,
            scene_result: None,
            author: SuccessorAuthor::default(),
            now_ms: 1_275,
        },
        &NoFaults,
    )
    .expect_err("marker-only replay must not accept a different seq-0 base");
    assert!(matches!(wrong_base_replay, CollabError::Corrupt { .. }));
    assert_eq!(
        storage_fingerprint(&store, &key),
        before_wrong_base_replay,
        "replay validation must not rewrite the divergent snapshot"
    );
    set_base_digest(
        &mut store,
        &key,
        "snapshot_blob_sha256",
        &successor.lineage_claim_id,
    );
    assert_ne!(
        archived.state_vector_blob_sha256,
        successor_state_vector_sha256
    );
    set_base_digest(
        &mut store,
        &key,
        "state_vector_blob_sha256",
        &archived.state_vector_blob_sha256,
    );
    let before_wrong_vector_replay = storage_fingerprint(&store, &key);
    let wrong_vector_replay = replace_lineage_with_successor(
        &mut store,
        SuccessorReplacement {
            key: &key,
            expected_predecessor_claim_id: &predecessor_claim_id,
            expected_predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
            path: "notes/a.txt",
            successor: &successor,
            scene_result: None,
            author: SuccessorAuthor::default(),
            now_ms: 1_280,
        },
        &NoFaults,
    )
    .expect_err("marker-only replay must not accept a different seq-0 state vector");
    assert!(matches!(wrong_vector_replay, CollabError::Corrupt { .. }));
    assert_eq!(
        storage_fingerprint(&store, &key),
        before_wrong_vector_replay,
        "replay validation must not rewrite the divergent state vector"
    );
    set_base_digest(
        &mut store,
        &key,
        "state_vector_blob_sha256",
        &successor_state_vector_sha256,
    );

    let before_replay = storage_fingerprint(&store, &key);
    let replay = committed(
        replace_lineage_with_successor(
            &mut store,
            SuccessorReplacement {
                key: &key,
                expected_predecessor_claim_id: &predecessor_claim_id,
                expected_predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
                path: "notes/a.txt",
                successor: &successor,
                scene_result: None,
                author: SuccessorAuthor::default(),
                now_ms: 1_300,
            },
            &NoFaults,
        )
        .expect("replay successor"),
    );
    assert_eq!(
        replay,
        SuccessorInstallOutcome::Replayed {
            successor_claim_id: successor.lineage_claim_id.clone(),
        }
    );
    assert_eq!(storage_fingerprint(&store, &key), before_replay);

    let next_text = "must wait for the exact predecessor state\n";
    let wrong_state_vector = "0".repeat(64);
    let next_result = dohc_engine_collab::hex_sha256(next_text.as_bytes());
    let next_identity = SuccessorIdentity::derive(SuccessorIdentityInput {
        key: &key,
        predecessor_claim_id: &successor.lineage_claim_id,
        predecessor_state_vector_sha256: &wrong_state_vector,
        artifact_op_kind: "moment.append",
        artifact_id: "moment-wrong-state-vector",
        artifact_preimage_sha256: &successor.result_sha256,
        content_kind: ContentKind::Plaintext,
        result_sha256: &next_result,
    });
    let next = fresh_successor_base(&next_identity, next_text).expect("construct next base");
    let actual_state_vector = dohc_engine_collab::hex_sha256(
        &load_persisted(&store, &key)
            .expect("load current predecessor")
            .expect("current predecessor marker")
            .doc
            .encode_state_vector(),
    );
    assert_ne!(wrong_state_vector, actual_state_vector);
    let before_state_mismatch = storage_fingerprint(&store, &key);
    let state_mismatch = replace_lineage_with_successor(
        &mut store,
        SuccessorReplacement {
            key: &key,
            expected_predecessor_claim_id: &successor.lineage_claim_id,
            expected_predecessor_state_vector_sha256: &wrong_state_vector,
            path: "notes/a.txt",
            successor: &next,
            scene_result: None,
            author: SuccessorAuthor::default(),
            now_ms: 1_350,
        },
        &NoFaults,
    )
    .expect_err("a wrong predecessor state vector must not mutate storage");
    assert!(
        matches!(
            &state_mismatch,
            CollabError::LineageStateVectorMismatch { expected, observed }
                if expected == &wrong_state_vector && observed == &actual_state_vector
        ),
        "unexpected state-vector mismatch: {state_mismatch:?}"
    );
    assert_eq!(storage_fingerprint(&store, &key), before_state_mismatch);

    let wrong_predecessor = "f".repeat(64);
    let other_text = "must not land\n";
    let unmatched_preimage = dohc_engine_collab::hex_sha256(b"unmatched preimage");
    let other_result = dohc_engine_collab::hex_sha256(other_text.as_bytes());
    let other_identity = SuccessorIdentity::derive(SuccessorIdentityInput {
        key: &key,
        predecessor_claim_id: &wrong_predecessor,
        predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
        artifact_op_kind: "moment.append",
        artifact_id: "moment-wrong-predecessor",
        artifact_preimage_sha256: &unmatched_preimage,
        content_kind: ContentKind::Plaintext,
        result_sha256: &other_result,
    });
    let other = fresh_successor_base(&other_identity, other_text).expect("construct other base");
    let before_mismatch = storage_fingerprint(&store, &key);
    let mismatch = replace_lineage_with_successor(
        &mut store,
        SuccessorReplacement {
            key: &key,
            expected_predecessor_claim_id: &wrong_predecessor,
            expected_predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
            path: "notes/a.txt",
            successor: &other,
            scene_result: None,
            author: SuccessorAuthor::default(),
            now_ms: 1_400,
        },
        &NoFaults,
    )
    .expect_err("a wrong predecessor claim must not mutate storage");
    assert!(
        matches!(
            &mismatch,
            CollabError::LineagePredecessorMismatch {
                expected,
                observed: Some(observed),
            } if expected == &wrong_predecessor && observed == &successor.lineage_claim_id
        ),
        "unexpected predecessor mismatch: {mismatch:?}"
    );
    assert_eq!(storage_fingerprint(&store, &key), before_mismatch);
}

mod crash {
    use super::*;
    use dohc_engine_storage::FaultPoint;
    use dohc_engine_testkit::ScriptedFaults;

    #[test]
    fn append_crash_after_commit_before_ack_is_exactly_once() {
        let dir = unique_dir("crash-append");
        let key = test_key();
        let mut store = open_at(&dir, 1_000);
        seed_parents(&mut store, &key, 1_000);
        committed(
            ensure_marker(
                &mut store,
                &key,
                ContentKind::Plaintext,
                Regime::LocalOnly,
                &NoFaults,
                1_000,
            )
            .expect("m"),
        );
        let doc = Ydoc::wire();
        let update = doc.plaintext_insert(0, "committed-but-unacked");
        let faults = ScriptedFaults::crash_at(FaultPoint::StorageAfterCommitBeforeAck);
        let out = record_local_update(
            &mut store,
            &mut WriterDocCache::new(),
            &key,
            &update,
            LocalAppend::default(),
            faults.as_ref(),
            1_000,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("rec");
        assert_eq!(out, TxnOutcome::Crashed { committed: true });
        drop(store);
        let mut store = reopen(&dir);
        assert_eq!(
            count(&store, "ydoc_updates", &key),
            1,
            "append durable after reopen"
        );
        let retry = append_local(&mut store, &mut WriterDocCache::new(), &key, &update, 1_000)
            .expect("retry");
        assert!(
            matches!(retry, TxnOutcome::Committed(a) if a.deduped),
            "retry deduped"
        );
        assert_eq!(
            count(&store, "ydoc_updates", &key),
            1,
            "no duplicate append"
        );
    }
}

/// The history an answer continues may not have arrived. The note then begins
/// with that answer, taking the answer again changes nothing, and a history
/// that arrives later neither replaces it nor waits for good.
#[test]
fn a_successor_without_its_predecessor_begins_with_the_answer() {
    for sent_at in [Some(3), None] {
        begins_with_the_answer(sent_at);
    }
}

fn begins_with_the_answer(sent_at: Option<i64>) {
    let scratch = unique_dir("successor-without-predecessor");
    let mut store = open_at(&scratch, 1_000);
    let key = test_key();
    seed_parents(&mut store, &key, 1_000);
    let base = plaintext_base_and_delta().0;
    let ClaimOutcome::Claimed { base_snapshot_sha } = committed(
        claim_base(
            &mut store,
            &key,
            ContentKind::Plaintext,
            &base,
            &NoFaults,
            1_000,
        )
        .expect("this machine's note"),
    ) else {
        panic!("the first base must be claimed");
    };
    let here = load_persisted(&store, &key).expect("load").expect("note");
    let vector = dohc_engine_collab::hex_sha256(&here.doc.encode_state_vector());
    let missing = "f".repeat(64);
    let text = "the reviewed result\n";
    let identity = SuccessorIdentity::derive(SuccessorIdentityInput {
        key: &key,
        predecessor_claim_id: &missing,
        predecessor_state_vector_sha256: &vector,
        artifact_op_kind: "moment.append",
        artifact_id: "moment-successor",
        artifact_preimage_sha256: &dohc_engine_collab::hex_sha256(b"hello "),
        content_kind: ContentKind::Plaintext,
        result_sha256: &dohc_engine_collab::hex_sha256(text.as_bytes()),
    });
    let successor = fresh_successor_base(&identity, text).expect("successor");
    let mut install = |first: bool| {
        committed(
            store
                .write_with(&NoFaults, |tx| {
                    if first {
                        record_base_coordinate_in_tx(
                            tx,
                            BaseCoordinateRecord {
                                key: &key,
                                lineage_claim_id: &base_snapshot_sha,
                                origin_id: "here",
                                origin_seq: 1,
                                relay_seq: sent_at,
                                now_ms: 1_100,
                            },
                        )?;
                    }
                    replace_reviewed_lineage_with_successor_in_tx(
                        tx,
                        SuccessorReplacement {
                            key: &key,
                            expected_predecessor_claim_id: &missing,
                            expected_predecessor_state_vector_sha256: &vector,
                            path: "notes/a.txt",
                            successor: &successor,
                            scene_result: None,
                            author: SuccessorAuthor {
                                source: Some(("peer", 4)),
                                ..SuccessorAuthor::default()
                            },
                            now_ms: 1_200,
                        },
                        Some((&base_snapshot_sha, &vector)),
                    )
                })
                .expect("take the answer"),
        )
    };
    assert!(matches!(
        install(true),
        SuccessorInstallOutcome::Installed { .. }
    ));
    assert!(matches!(
        install(false),
        SuccessorInstallOutcome::Replayed { .. }
    ));
    let other = Ydoc::wire();
    other.plaintext_insert(0, "from a third machine");
    let later = claim_base_at_relay(
        &mut store,
        &key,
        ContentKind::Plaintext,
        &other.encode_full_state(),
        &BaseRelayCoordinate::new("third", 0, 5).expect("a position"),
        &NoFaults,
        1_300,
    );
    assert!(matches!(
        committed(later.expect("a base that arrives later")),
        ClaimOutcome::AlreadyWon { .. }
    ));
    let marker = read_marker(&store, &key).expect("read").expect("note");
    assert_eq!(marker.lineage_claim_id, Some(successor.lineage_claim_id));
    assert_eq!(marker.lineage_parent_claim_id, None);
    assert_eq!(marker.lineage_epoch_tag, None);
    assert_eq!(marker.base_origin_id.as_deref(), Some("peer"));
    assert_eq!(marker.base_origin_seq, Some(4));
}

#[test]
fn original_record_replay_after_compaction_and_restart_binds_complete_attribution() {
    use dohc_engine_domain::{AutomationRunAttribution, ChangeActorKind, ChangeAttribution};

    let dir = unique_dir("original-record-replay");
    let mut store = open_at(dir.path(), 1_000);
    let mut cache = WriterDocCache::new();
    let key = test_key();
    seed_parents(&mut store, &key, 1_000);
    let doc = Ydoc::wire();
    let update = doc.plaintext_insert(0, "original");
    let attribution = ChangeAttribution {
        actor_kind: ChangeActorKind::Automation,
        on_behalf_of: Some("alice".into()),
        depth: 2,
        run: Some(AutomationRunAttribution {
            claim_id: "run-a".into(),
            automation_name: "Original name".into(),
        }),
        agent_run_id: None,
    };
    let marker = Some(MarkerCreation {
        path: Some("notes/original.txt"),
        content_kind: ContentKind::Plaintext,
        regime: Regime::LocalOnly,
    });
    let append = LocalAppend {
        marker,
        actor_origin_id: Some("automation-a"),
        attribution: Some(&attribution),
        request_id: Some("original-request"),
        lineage_guard: LineageGuard::Expect(None),
        ..Default::default()
    };
    let first = committed(
        record_local_update(
            &mut store,
            &mut cache,
            &key,
            &update,
            append,
            &NoFaults,
            1_100,
            |tx, _, _| {
                dohc_engine_collab::claim_base_in_tx(
                    tx,
                    &key,
                    ContentKind::Plaintext,
                    &dohc_engine_collab::IncomingBase::new(&doc.encode_full_state()),
                    1_100,
                )?;
                Ok(())
            },
        )
        .expect("original append"),
    );
    let claim = read_marker(&store, &key)
        .unwrap()
        .unwrap()
        .lineage_claim_id
        .unwrap();
    let deletion = doc.plaintext_delete(0, 1);
    let delete_attribution = ChangeAttribution {
        actor_kind: ChangeActorKind::Agent,
        on_behalf_of: Some("bob".into()),
        depth: 1,
        run: None,
        agent_run_id: None,
    };
    let delete_append = LocalAppend {
        marker,
        actor_origin_id: Some("deleting-agent"),
        attribution: Some(&delete_attribution),
        request_id: Some("original-deletion"),
        lineage_guard: LineageGuard::Expect(Some(&claim)),
        ..Default::default()
    };
    let deleted = committed(
        record_local_update(
            &mut store,
            &mut cache,
            &key,
            &deletion,
            delete_append,
            &NoFaults,
            1_150,
            |_, _, _| Ok(()),
        )
        .expect("original deletion"),
    );
    committed(maybe_compact(&mut store, &key, 0, &NoFaults, 1_200).expect("compact originals"));
    drop(store);
    let mut store = reopen(dir.path());
    let mut cache = WriterDocCache::new();
    let before = storage_fingerprint(&store, &key);
    let replay = committed(
        record_local_update(
            &mut store,
            &mut cache,
            &key,
            &update,
            LocalAppend {
                marker,
                actor_origin_id: Some("automation-a"),
                attribution: Some(&attribution),
                request_id: Some("original-request"),
                lineage_guard: LineageGuard::Expect(Some(&claim)),
                ..Default::default()
            },
            &NoFaults,
            2_100,
            |_, _, _| Ok(()),
        )
        .expect("lost acknowledgement retry"),
    );
    assert!(replay.deduped);
    assert_eq!(replay.seq, first.seq);
    assert_eq!(storage_fingerprint(&store, &key), before);

    let recovered = committed(
        store
            .write_with(&NoFaults, |tx| {
                dohc_engine_collab::durable::record_recovery_update_in_tx(
                    tx,
                    &key,
                    "notes/original.txt",
                    "original-request",
                    &update,
                    Some("automation-a"),
                    Some(&attribution),
                    2_125,
                )
            })
            .expect("recovery retries the original live request"),
    );
    assert_eq!(recovered, replay);
    assert_eq!(storage_fingerprint(&store, &key), before);

    let delete_replay = committed(
        record_local_update(
            &mut store,
            &mut cache,
            &key,
            &deletion,
            delete_append,
            &NoFaults,
            2_150,
            |_, _, _| panic!("replay must not append"),
        )
        .expect("deletion lost-ack replay after compaction and restart"),
    );
    assert!(delete_replay.deduped);
    assert_eq!(delete_replay.seq, deleted.seq);
    assert_eq!(storage_fingerprint(&store, &key), before);
    assert_eq!(
        load_persisted(&store, &key)
            .unwrap()
            .unwrap()
            .doc
            .plaintext_string(),
        "riginal"
    );

    let changed_bytes = doc.plaintext_insert(7, " changed");
    for change in [
        "actor",
        "kind",
        "delegation",
        "depth",
        "run",
        "name",
        "bytes",
        "missing attribution",
    ] {
        let mut changed = attribution.clone();
        match change {
            "kind" => {
                changed.actor_kind = ChangeActorKind::Agent;
                changed.run = None;
            }
            "delegation" => changed.on_behalf_of = Some("bob".into()),
            "depth" => changed.depth = 3,
            "run" => changed.run.as_mut().expect("run").claim_id = "run-b".into(),
            "name" => changed.run.as_mut().expect("run").automation_name = "New name".into(),
            _ => {}
        }
        let error = record_local_update(
            &mut store,
            &mut cache,
            &key,
            if change == "bytes" {
                &changed_bytes
            } else {
                &update
            },
            LocalAppend {
                marker,
                actor_origin_id: Some(if change == "actor" {
                    "automation-b"
                } else {
                    "automation-a"
                }),
                attribution: if change == "missing attribution" {
                    None
                } else {
                    Some(&changed)
                },
                request_id: Some("original-request"),
                lineage_guard: LineageGuard::Expect(Some(&claim)),
                ..Default::default()
            },
            &NoFaults,
            2_200,
            |_, _, _| panic!("changed reuse must not admit a record"),
        )
        .expect_err(change);
        assert!(
            matches!(error, CollabError::IdempotencyKeyReused),
            "{change}"
        );
        assert_eq!(storage_fingerprint(&store, &key), before, "{change}");
    }
}

/// Rot the canonical stored blob for `bytes` out-of-band (bit-rot
/// simulation). Returns the blob's sha.
fn rot_stored_blob(store: &mut EngineStore, bytes: &[u8]) -> String {
    let sha = dohc_engine_collab::hex_sha256(bytes);
    let outcome = store
        .write_with(&NoFaults, |tx| -> Result<usize, CollabError> {
            tx.execute(
                "UPDATE binary_blobs SET bytes = ?2, byte_length = ?3 WHERE sha256 = ?1",
                rusqlite::params![sha, b"rotted".as_slice(), 6_i64],
            )
            .map_err(sql_err)
        })
        .expect("rot blob");
    assert_eq!(committed(outcome), 1, "the canonical blob row must exist");
    sha
}

fn claimed_plaintext(tag: &str) -> (TempStore, DocKey, Vec<u8>) {
    let mut ts = fresh_store(tag);
    let key = test_key();
    seed_parents(&mut ts.store, &key, 1_000);
    let (base, delta) = plaintext_base_and_delta();
    committed(
        claim_base(
            &mut ts.store,
            &key,
            ContentKind::Plaintext,
            &base,
            &NoFaults,
            1_000,
        )
        .expect("claim base"),
    );
    (ts, key, delta)
}

#[test]
fn remote_edits_record_the_supplied_actor_or_fall_back_to_the_peer() {
    use dohc_engine_collab::{apply_remote_update, RemoteUpdate, ReplicationApplyOutcome};

    for (actor, expected) in [(Some("writer"), "writer"), (None, "peer-A")] {
        let (mut ts, key, bytes) = claimed_plaintext("remote-actor");
        let remote = RemoteUpdate {
            origin_id: "peer-A".into(),
            origin_seq: 1,
            bytes,
        };
        let applied = apply_remote_update(
            &mut ts.store,
            &mut ts.cache,
            &key,
            &remote,
            actor,
            None,
            &NoFaults,
            1_100,
        )
        .unwrap();
        let ReplicationApplyOutcome::Applied { seq, emit_outbound } = committed(applied.outcome)
        else {
            panic!("expected a new remote edit");
        };
        assert!(!emit_outbound);
        let stored: String = ts
            .store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT actor_origin_id FROM ydoc_updates WHERE seq=?1",
                    [seq],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert_eq!(stored, expected);
    }
}

#[test]
fn a_rotted_canonical_blob_fails_the_remote_dedup_as_corrupt() {
    let (mut ts, key, delta) = claimed_plaintext("dedupe-hoist-rot-remote");
    let apply =
        |store: &mut EngineStore, at| apply_remote(store, &key, "peer-A", 1, delta.clone(), at);
    assert!(matches!(
        committed(apply(&mut ts.store, 1_100).expect("apply").outcome),
        dohc_engine_collab::ReplicationApplyOutcome::Applied { .. }
    ));
    let sha = rot_stored_blob(&mut ts.store, &delta);
    let refused = apply(&mut ts.store, 1_200)
        .expect_err("a redelivery over a rotted blob must surface Corrupt, not a false ack");
    assert!(
        matches!(&refused, CollabError::Corrupt { reason } if reason.contains(&sha)),
        "expected Corrupt naming the sha: {refused:?}"
    );
}
