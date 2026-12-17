//! The base-divergence conflict is LOAD-BEARING.
//!
//! Opening the conflict is not enough. Two paths could still cancel the
//! user's review: a routine open+settle of the document would materialize
//! the sender's projection over the preserved head, and a resolution that
//! kept the current text never reached the durable Y.Doc, so the next
//! inbound delta silently reversed it. The invariant under test:
//!
//! - an open sync conflict on a Y.Doc object freezes the settle
//!   (`ydoc-conflict-open`), and
//! - Resolution folds the chosen text into the lineage in the same
//!   transaction that closes the row, so later deltas merge with the choice.

use dohc_engine_collab::{ContentKind, DocKey};
use dohc_engine_domain::{ResolveConflictKind, ResolveTextConflict, VersionedTextStore, WriteText};
use dohc_engine_runtime::{CancellationToken, NoFaults, RuntimeError, WorkspaceSupervisor};
use dohc_engine_storage::EngineStore;
use dohc_engine_sync::{NoLiveLeases, ReplicationEnvelope, apply_ydoc_envelope};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::sync::Arc;

const WS: &str = "ws-base-conflict";
const PATH: &str = "notes/plan.md";

/// Seed a local plain-file head, then apply a peer's divergent base so the
/// conflict opens. Returns (doc key, winner base bytes, winner doc).
fn seed_divergent_base(
    store: &mut EngineStore,
) -> (DocKey, Vec<u8>, dohc_engine_collab::Ydoc, String) {
    let mut versions = VersionedTextStore::new(&mut *store);
    versions
        .ensure_main_version(WS, "main", 1, &NoFaults)
        .expect("main version");
    versions
        .write_text(
            &WriteText {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                object_id: "object-plan".to_owned(),
                path: PATH.to_owned(),
                text: "local truth".to_owned(),
                moment_id: "m-local-1".to_owned(),
                metadata_origin: "local-file".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("seed local head");
    let key = DocKey::new(WS, "main", "object-plan").expect("key");
    let winner_doc = dohc_engine_collab::Ydoc::wire();
    winner_doc.plaintext_insert(0, "remote truth");
    let winner_base = winner_doc.encode_full_state();
    let winner_sha = store.put_binary_blob(&winner_base).expect("winner blob");
    let base_op = ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: WS.to_owned(),
        origin_id: "winner-origin".to_owned(),
        origin_seq: 0,
        relay_seq: Some(0),
        op_kind: "ydoc.update".to_owned(),
        payload: serde_json::json!({
            "versionId": "main",
            "objectId": "object-plan",
            "path": PATH,
            "contentKind": "plaintext",
            "updateBlobSha256": winner_sha.clone(),
            "lineageClaimId": winner_sha.clone(),
            "isBaseState": true
        }),
        recorded_at_ms: 3,
    };
    apply_ydoc_envelope(
        store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &base_op,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("base applies");
    let conflict_id: String = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT conflict_id FROM conflicts WHERE workspace_id=?1 AND status='open'",
                [WS],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("the divergent base opens a conflict");
    (key, winner_base, winner_doc, conflict_id)
}

fn head_text(db: &std::path::Path) -> String {
    let store = EngineStore::open(db, 9_000).expect("open");
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256 = s.blob_sha256 \
                 WHERE s.workspace_id=?1 AND s.version_id='main' AND s.object_id='object-plan'",
                [WS],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("head")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_open_base_conflict_freezes_the_settle() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let (key, winner_base, _winner_doc, _conflict_id) = {
        let mut store = EngineStore::open(&db, 1).expect("open store");
        seed_divergent_base(&mut store)
    };
    std::fs::create_dir_all(scratch.path().join("notes")).expect("notes dir");
    std::fs::write(scratch.path().join(PATH), "local truth").expect("seed disk");

    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 5).expect("open actor").actor;
    let lineage_claim_id = dohc_engine_storage::hex_sha256(&winner_base);
    let refused = handle
        .ydoc_settle(
            scratch.path().to_path_buf(),
            key.clone(),
            PATH.to_owned(),
            ContentKind::Plaintext,
            Some(lineage_claim_id),
            None,
            "freeze-session".to_owned(),
            Arc::new(()),
            6,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
            None,
        )
        .await
        .expect_err("an open base conflict must freeze the settle");
    assert!(
        matches!(
            refused,
            RuntimeError::Domain(dohc_engine_domain::DomainError::InvalidInput {
                reason: "ydoc-conflict-open"
            })
        ),
        "unexpected settle outcome: {refused:?}"
    );
    supervisor.close(&db).expect("close actor");
    assert_eq!(head_text(&db), "local truth", "the head stays under review");
    let store = EngineStore::open(&db, 7).expect("inspect");
    let open_conflicts: i64 = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM conflicts WHERE workspace_id=?1 AND status='open'",
                [WS],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("count");
    assert_eq!(open_conflicts, 1, "the conflict is still awaiting review");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_reviewed_deletion_retires_the_lineage_instead_of_being_reversed() {
    // The fourth face of the property: the reviewed OUTCOME is what ends up
    // in the lineage. A deletion is the one resolution carrying no bytes to
    // fold, so the write-only path skipped it — the conflict closed, the
    // canonical rows survived, and the next `ydoc.update` found the path
    // absent, accepted it, and projected the retained lineage back into a
    // snapshot. The user's approved deletion was silently reversed.
    //
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let (key, _winner_base, _winner_doc, conflict_id) = {
        let mut store = EngineStore::open(&db, 1).expect("open store");
        seed_divergent_base(&mut store)
    };

    // The incoming side is absent: applying it is a deletion. This is the
    // row shape a delete-side conflict carries.
    {
        let mut store = EngineStore::open(&db, 2).expect("reopen");
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE conflicts SET incoming_exists = 0, \
                     incoming_blob_sha256 = NULL, incoming_binary_sha256 = NULL \
                     WHERE workspace_id = ?1 AND conflict_id = ?2",
                    rusqlite::params![WS, conflict_id],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)?;
                tx.execute(
                    "INSERT INTO ydoc_deferred_updates \
                     (workspace_id, version_id, object_id, origin_id, origin_seq, recorded_at_ms) \
                     VALUES (?1, ?2, ?3, 'deferred-delete-peer', 0, 10)",
                    rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)?;
                Ok::<_, dohc_engine_storage::StorageError>(())
            })
            .expect("make the incoming side absent with a deferred Y.Doc update");
    }

    let state = || {
        let store = EngineStore::open(&db, 9).expect("inspect state");
        store
            .read_with(|conn| {
                let count = |table: &str| -> Result<i64, dohc_engine_storage::StorageError> {
                    conn.query_row(
                        &format!("SELECT COUNT(*) FROM {table} WHERE workspace_id=?1"),
                        [WS],
                        |row| row.get(0),
                    )
                    .map_err(dohc_engine_storage::StorageError::corrupt_public)
                };
                Ok::<_, dohc_engine_storage::StorageError>((
                    conn.query_row(
                        "SELECT status FROM conflicts WHERE workspace_id=?1 AND conflict_id=?2",
                        rusqlite::params![WS, conflict_id],
                        |row| row.get::<_, String>(0),
                    )
                    .map_err(dohc_engine_storage::StorageError::corrupt_public)?,
                    count("snapshots")?,
                    count("moments")?,
                    count("replication_log")?,
                    count("ydoc_docs")?,
                    count("ydoc_updates")?,
                    count("ydoc_snapshots")?,
                    count("ydoc_deferred_updates")?,
                ))
            })
            .expect("read state")
    };
    let before = state();
    let resolve_input = || ResolveTextConflict {
        workspace_id: WS.to_owned(),
        conflict_id: conflict_id.clone(),
        resolution: ResolveConflictKind::ApplyIncoming,
        object_id: "resolution-fresh-object".to_owned(),
        write_moment_id: "m-resolve-del-write".to_owned(),
        delete_moment_id: "m-resolve-del".to_owned(),
        metadata_origin: "api".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 11,
        request_id: None,
        conflict_answer_budget_bytes: usize::MAX,
    };
    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 10).expect("open actor").actor;
    let refused = handle
        .conflict_resolve(
            resolve_input(),
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect_err("the deferred Y.Doc update must block the deletion");
    assert!(matches!(
        refused,
        RuntimeError::Domain(dohc_engine_domain::DomainError::InvalidInput {
            reason: "ydoc-deferred-updates-pending"
        })
    ));
    supervisor.close(&db).expect("close actor");
    assert_eq!(
        state(),
        before,
        "the mapped retry refusal must roll back the conflict, snapshot, history, and lineage"
    );
    let mut store = EngineStore::open(&db, 11).expect("clear deferred row");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "DELETE FROM ydoc_deferred_updates WHERE workspace_id=?1 AND version_id=?2 \
                 AND object_id=?3",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)?;
            Ok::<_, dohc_engine_storage::StorageError>(())
        })
        .expect("clear deferred row");
    drop(store);
    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 12).expect("reopen actor").actor;
    handle
        .conflict_resolve(
            resolve_input(),
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("the deletion resolves after the deferred row clears");
    supervisor.close(&db).expect("close actor after retry");

    let store = EngineStore::open(&db, 12).expect("inspect");
    let (updates, snapshots, markers, deferred): (i64, i64, i64, i64) = store
        .read_with(|conn| {
            let count = |table: &str| -> Result<i64, dohc_engine_storage::StorageError> {
                conn.query_row(
                    &format!("SELECT COUNT(*) FROM {table} WHERE workspace_id=?1 AND object_id=?2"),
                    rusqlite::params![WS, key.object_id],
                    |row| row.get(0),
                )
                .map_err(dohc_engine_storage::StorageError::corrupt_public)
            };
            Ok::<_, dohc_engine_storage::StorageError>((
                count("ydoc_updates")?,
                count("ydoc_snapshots")?,
                count("ydoc_docs")?,
                count("ydoc_deferred_updates")?,
            ))
        })
        .expect("lineage state");
    assert_eq!(
        (updates, snapshots, markers, deferred),
        (0, 0, 0, 0),
        "the reviewed deletion retires the lineage: nothing can project it back"
    );
    let (full_state_sha, state_vector_sha, disposition, successor_rows): (
        String,
        String,
        String,
        i64,
    ) = store
        .read_with(|conn| {
            let archived = conn.query_row(
                "SELECT full_state_blob_sha256,state_vector_blob_sha256,disposition \
                 FROM ydoc_inactive_lineages WHERE workspace_id=?1 AND version_id=?2 \
                   AND object_id=?3",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?;
            let successor_rows = conn.query_row(
                "SELECT COUNT(*) FROM ydoc_inactive_lineages WHERE workspace_id=?1 \
                   AND version_id=?2 AND object_id=?3 AND parent_claim_id IS NOT NULL",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                |row| row.get(0),
            )?;
            Ok::<_, rusqlite::Error>((archived.0, archived.1, archived.2, successor_rows))
        })
        .expect("archived predecessor");
    assert_eq!(disposition, "superseded-predecessor");
    assert_eq!(successor_rows, 0, "a deletion has no successor lineage");
    let full_state = store
        .get_binary_blob(&full_state_sha)
        .expect("read archived full state")
        .expect("archived full state blob");
    let state_vector = store
        .get_binary_blob(&state_vector_sha)
        .expect("read archived state vector")
        .expect("archived state-vector blob");
    let archived = dohc_engine_collab::Ydoc::wire();
    archived
        .apply(&full_state)
        .expect("decode archived full state");
    assert!(!archived.has_pending_dependencies());
    assert_eq!(archived.encode_state_vector(), state_vector);
    assert_eq!(
        archived
            .project(ContentKind::Plaintext)
            .expect("project archived predecessor")
            .content,
        "remote truth"
    );
}
