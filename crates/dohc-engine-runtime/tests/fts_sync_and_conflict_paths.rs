use std::path::Path;

use dohc_engine_domain::{TextSnapshot, VersionedTextStore, WriteText};
use dohc_engine_runtime::search::{ensure_search_index_for_version, search_workspace_page};
use dohc_engine_runtime::{NoFaults, SearchResult};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_sync::{
    ApplyDisposition, ApplyOutcome, NoLiveLeases, ReplicationEnvelope, SyncError,
    apply_envelope_with, apply_ydoc_envelope,
};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use rusqlite::params;
use serde_json::json;

const WS: &str = "ws";
const VERSION: &str = "main";

fn open_store() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db path");
    let mut store = EngineStore::open(&db, 1_000).expect("open store");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, VERSION, 1_000, &NoFaults)
        .expect("main version");
    (scratch, store)
}

fn write_text(
    store: &mut EngineStore,
    object_id: &str,
    path: &str,
    text: &str,
    moment_id: &str,
    now_ms: i64,
) -> TextSnapshot {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: WS.to_owned(),
                version_id: VERSION.to_owned(),
                object_id: object_id.to_owned(),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: moment_id.to_owned(),
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("write text")
        .snapshot
}

fn certify(store: &EngineStore, root: &Path, now_ms: i64) {
    certify_version(store, root, VERSION, now_ms);
}

fn certify_version(store: &EngineStore, root: &Path, version_id: &str, now_ms: i64) {
    store
        .read_with(|connection| {
            ensure_search_index_for_version(connection, root, WS, version_id, now_ms, &NoFaults)
        })
        .expect("certify search index");
}

fn search_store(store: &EngineStore, root: &Path, query: &str, now_ms: i64) -> Vec<SearchResult> {
    search_store_version(store, root, VERSION, query, now_ms)
}

fn search_store_version(
    store: &EngineStore,
    root: &Path,
    version_id: &str,
    query: &str,
    now_ms: i64,
) -> Vec<SearchResult> {
    store
        .read_with(|connection| {
            search_workspace_page(
                connection,
                root,
                WS,
                version_id,
                query,
                Some(100),
                now_ms,
                None,
                None,
                &dohc_engine_runtime::search::SearchOptions::default(),
            )
        })
        .expect("search workspace")
        .results
        .into_iter()
        .map(|keyed| keyed.result)
        .collect()
}

fn envelope(
    origin_id: &str,
    origin_seq: i64,
    op_kind: &str,
    payload: serde_json::Value,
    recorded_at_ms: i64,
) -> ReplicationEnvelope {
    ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: WS.to_owned(),
        origin_id: origin_id.to_owned(),
        origin_seq,
        relay_seq: Some(origin_seq),
        op_kind: op_kind.to_owned(),
        payload,
        recorded_at_ms,
    }
}

#[test]
fn replicated_ydoc_base_projection_updates_certified_search_index() {
    const PATH: &str = "notes/replicated.md";
    const NEEDLE: &str = "replicatedydocmutationneedle";
    let (scratch, mut store) = open_store();
    certify(&store, scratch.path(), 1_100);

    let doc = dohc_engine_collab::Ydoc::wire();
    doc.plaintext_insert(0, NEEDLE);
    let blob_sha = store
        .put_binary_blob(&doc.encode_full_state())
        .expect("store Y.Doc base");
    let operation = envelope(
        "ydoc-peer",
        0,
        "ydoc.update",
        json!({
            "versionId": VERSION,
            "objectId": "replicated-ydoc-object",
            "path": PATH,
            "contentKind": "plaintext",
            "updateBlobSha256": blob_sha.clone(),
            "lineageClaimId": blob_sha,
            "isBaseState": true
        }),
        1_200,
    );

    assert!(matches!(
        apply_ydoc_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &operation,
            &NoFaults,
            &NoLiveLeases
        ),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    let hits = search_store(&store, scratch.path(), NEEDLE, 1_300);
    assert_eq!(
        hits.iter()
            .map(|result| result.path.as_str())
            .collect::<Vec<_>>(),
        [PATH],
        "replicated Y.Doc projection must update an already-certified index"
    );
}

#[test]
fn refused_replicated_mutation_rolls_back_fts_writes() {
    const PATH: &str = "baseline.md";
    const BASELINE: &str = "refusalbaselineindexneedle";
    const RESIDUE: &str = "refusalresidueindexneedle";
    let (scratch, mut store) = open_store();
    let baseline = write_text(
        &mut store,
        "baseline-object",
        PATH,
        BASELINE,
        "baseline-moment",
        1_100,
    );
    certify(&store, scratch.path(), 1_200);

    let refused = envelope(
        "refusal-peer",
        0,
        "moment.append",
        json!({ "probe": "fts-savepoint" }),
        1_300,
    );
    let outcome = apply_envelope_with(&mut store, &refused, &NoFaults, |tx, _| {
        // Exercise the same admission savepoint that wraps every replicated
        // mutation: both a destructive FTS edit and a fresh row must disappear
        // when the operation returns a refusal-class error.
        tx.execute(
            "DELETE FROM engine_search_files_fts \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![WS, VERSION, baseline.object_id],
        )
        .map_err(StorageError::persist_public)?;
        tx.execute(
            "INSERT INTO engine_search_files_fts \
             (workspace_id,version_id,object_id,path,text) VALUES (?1,?2,?3,?4,?5)",
            params![WS, VERSION, "refusal-residue-object", "residue.md", RESIDUE],
        )
        .map_err(StorageError::persist_public)?;
        Err::<(), SyncError>(SyncError::InvalidInput {
            reason: "probe refusal after FTS mutation",
        })
    })
    .expect("refusal is acknowledged");
    assert!(matches!(
        outcome,
        ApplyOutcome {
            primary: ApplyDisposition::Refused(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));

    assert_eq!(
        search_store(&store, scratch.path(), BASELINE, 1_400)
            .iter()
            .map(|result| result.path.as_str())
            .collect::<Vec<_>>(),
        [PATH],
        "the refusal savepoint must restore an FTS row deleted by the mutation"
    );
    assert!(
        search_store(&store, scratch.path(), RESIDUE, 1_401).is_empty(),
        "the refusal savepoint must leave no newly inserted FTS residue"
    );
}
