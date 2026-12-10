//! The open and close paths drain the deferred Y.Doc queue, then run a
//! fallible step. The queue rows carry the record facts the drain persisted
//! on them, so an error in that window must leave the rows in place:
//! a retry re-drains content-deduped and can still surface the facts.
//! Consuming them first drops the events with no path left to emit.
//!
//! Record facts derive only for bound collection records; these plaintext
//! tests pin the QUEUE-ROW ordering. The rows-to-events pipeline itself is
//! pinned by the `a_parked_update_drained_on_*` rpc tests.

use dohc_engine_collab::DocKey;
use dohc_engine_runtime::{CancellationToken, CaptureIngest, NoFaults, WorkspaceSupervisor};
use dohc_engine_storage::{EngineStore, FaultPoint, StorageError};
use dohc_engine_sync::{AlwaysLive, NoLiveLeases, ReplicationEnvelope, apply_ydoc_envelope};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::sync::Arc;

const WS: &str = "ws-drain-windows";
const PATH: &str = "notes/live.md";

fn deferred_rows(db: &std::path::Path) -> i64 {
    let store = EngineStore::open_read_only(db).expect("open probe store");
    store
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM ydoc_deferred_updates", [], |row| {
                row.get::<_, i64>(0)
            })
        })
        .expect("count deferred rows")
}

fn applied_update_rows(db: &std::path::Path) -> i64 {
    let store = EngineStore::open_read_only(db).expect("open probe store");
    store
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM ydoc_updates", [], |row| {
                row.get::<_, i64>(0)
            })
        })
        .expect("count applied updates")
}

async fn seed_parked_update(scratch: &ScratchDir) -> DocKey {
    seed_parked_update_kind(scratch, false).await
}

async fn seed_parked_update_kind(scratch: &ScratchDir, markdown: bool) -> DocKey {
    let source = if markdown {
        "Imported source\n"
    } else {
        "before"
    };
    let db = engine_db_path(scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 1).expect("open actor").actor;
    let written = handle
        .capture_ingest(
            CaptureIngest {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: PATH.to_owned(),
                text: source.to_owned(),
                metadata_origin: "capture".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 10,
                request_id: Some("drain-windows-seed".to_owned()),
                claim_foreign_head: true,
            },
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("capture");
    let object_id = written.snapshot.object_id.clone();
    supervisor.close(&db).expect("close actor");
    std::fs::create_dir_all(scratch.path().join("notes")).expect("notes dir");
    std::fs::write(scratch.path().join(PATH), source).expect("disk preimage");

    let key = DocKey::new(WS, "main", &object_id).expect("key");
    let mut store = EngineStore::open(&db, 100).expect("open store");
    let doc = if markdown {
        dohc_engine_collab::ydoc::empty_format_two_note_for_test()
    } else {
        dohc_engine_collab::Ydoc::wire()
    };
    if markdown {
        doc.rewrite_content_to_markdown_preserving_source(
            dohc_engine_collab::ContentKind::Richdoc,
            source,
        )
        .unwrap();
    } else {
        doc.plaintext_insert(0, source);
    }
    let kind = if markdown { "richdoc" } else { "plaintext" };
    let base_bytes = doc.encode_full_state();
    let base_sha = store.put_binary_blob(&base_bytes).expect("base blob");
    let base = ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: WS.to_owned(),
        origin_id: "peer".to_owned(),
        origin_seq: 0,
        relay_seq: Some(0),
        op_kind: "ydoc.update".to_owned(),
        payload: serde_json::json!({
            "versionId": "main",
            "objectId": object_id,
            "path": PATH,
            "contentKind": kind,
            "updateBlobSha256": base_sha.clone(),
            "lineageClaimId": base_sha.clone(),
            "isBaseState": true
        }),
        recorded_at_ms: 110,
    };
    apply_ydoc_envelope(
        &mut store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &base,
        &NoFaults,
        &NoLiveLeases,
    )
    .expect("apply verified base");

    let update_bytes = if markdown {
        doc.richdoc_append_paragraph("Accepted parked Markdown edit");
        doc.encode_full_state()
    } else {
        doc.plaintext_insert(6, " parked")
    };
    let blob_sha = store.put_binary_blob(&update_bytes).expect("blob");
    let envelope = ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: WS.to_owned(),
        origin_id: "peer".to_owned(),
        origin_seq: 1,
        relay_seq: Some(1),
        op_kind: "ydoc.update".to_owned(),
        payload: serde_json::json!({
            "versionId": "main",
            "objectId": object_id,
            "path": PATH,
            "contentKind": kind,
            "updateBlobSha256": blob_sha,
            "lineageClaimId": base_sha,
            "isBaseState": false
        }),
        recorded_at_ms: 120,
    };
    apply_ydoc_envelope(
        &mut store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &envelope,
        &NoFaults,
        &AlwaysLive,
    )
    .expect("park");
    drop(store);
    assert_eq!(deferred_rows(&db), 1, "the envelope starts parked");
    key
}

/// Open window: the post-lease open runs its conflict freeze before its
/// deferred drain. A refused open has no event route, so draining first
/// would consume the parked rows with nothing left for the reopen after
/// resolution to drain and emit.
///
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_open_refused_by_a_sync_conflict_keeps_the_parked_queue_for_the_retry() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let key = seed_parked_update(&scratch).await;

    // An open sync conflict on the object, in the shape
    // `open_sync_conflict_for_object` matches. Seeded directly; only the
    // freeze-vs-drain ordering is under test, not the conflict lifecycle.
    let mut store = EngineStore::open(&db, 200).expect("open conflict seed store");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO conflicts (workspace_id, conflict_id, path, target_version_id, \
                 source_version_id, created_at_ms, updated_at_ms, status, chosen_from, \
                 metadata_origin, base_exists, base_path, current_exists, current_path, \
                 incoming_exists, incoming_path, incoming_object_id) \
                 VALUES (?1, 'sync-conflict-parked', ?2, 'main', 'main', 500, 500, \
                 'open', 'none', 'sync', 1, ?2, 1, ?2, 1, ?2, ?3)",
                rusqlite::params![WS, PATH, key.object_id],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("seed open sync conflict");
    drop(store);

    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 2).expect("reopen actor").actor;
    let refused = handle
        .ydoc_open_state(
            WS.to_owned(),
            200,
            true,
            Some(key.clone()),
            "main".to_owned(),
            PATH.to_owned(),
            None,
            CancellationToken::new(),
        )
        .await
        .expect_err("an open sync conflict must freeze the post-lease open");
    assert!(
        format!("{refused:?}").contains("ydoc-conflict-open"),
        "the freeze carries the settle's reason: {refused:?}"
    );
    assert_eq!(
        deferred_rows(&db),
        1,
        "the refused open must not consume the parked queue row"
    );

    let mut store = EngineStore::open(&db, 201).expect("open conflict resolve store");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE conflicts SET status='resolved' \
                 WHERE workspace_id=?1 AND conflict_id='sync-conflict-parked'",
                [WS],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("resolve conflict");
    drop(store);
    handle
        .ydoc_open_state(
            WS.to_owned(),
            300,
            true,
            Some(key),
            "main".to_owned(),
            PATH.to_owned(),
            None,
            CancellationToken::new(),
        )
        .await
        .expect("reopen after resolution");
    supervisor.close(&db).expect("close actor");
    assert_eq!(deferred_rows(&db), 0, "the reopen drains the parked update");
    assert_eq!(
        applied_update_rows(&db),
        1,
        "the drained update lands exactly once"
    );
}

fn lineage_claim(db: &std::path::Path, key: &DocKey) -> Option<String> {
    let store = EngineStore::open_read_only(db).expect("open probe store");
    dohc_engine_collab::read_marker(&store, key)
        .expect("read marker")
        .expect("marker")
        .lineage_claim_id
}

fn park(
    db: &std::path::Path,
    key: &DocKey,
    (origin, origin_seq, relay_seq): (&str, i64, i64),
    lineage: Option<&str>,
    bytes: &[u8],
) -> String {
    let mut store = EngineStore::open(db, 100).expect("open store");
    let blob_sha = store.put_binary_blob(bytes).expect("blob");
    let lineage = lineage.map_or_else(|| blob_sha.clone(), str::to_owned);
    let envelope = ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: WS.to_owned(),
        origin_id: origin.to_owned(),
        origin_seq,
        relay_seq: Some(relay_seq),
        op_kind: "ydoc.update".to_owned(),
        payload: serde_json::json!({
            "versionId": "main",
            "objectId": key.object_id,
            "path": PATH,
            "contentKind": "plaintext",
            "updateBlobSha256": blob_sha.clone(),
            "lineageClaimId": lineage.clone(),
            "isBaseState": lineage == blob_sha
        }),
        recorded_at_ms: 100 + relay_seq,
    };
    apply_ydoc_envelope(
        &mut store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &envelope,
        &NoFaults,
        &AlwaysLive,
    )
    .expect("park");
    lineage
}

fn unfinished_writes(db: &std::path::Path) -> i64 {
    let store = EngineStore::open_read_only(db).expect("open probe store");
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM materialization_jobs \
                 WHERE job_id GLOB 'ydoc-mat_*' AND status IN ('pending','conflict')",
                [],
                |row| row.get::<_, i64>(0),
            )
        })
        .expect("count unfinished writes")
}

fn conflict_files(scratch: &ScratchDir) -> Vec<String> {
    std::fs::read_dir(scratch.path().join("notes"))
        .expect("notes dir")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .filter(|name| name.ends_with(".conflict"))
        .collect()
}

/// When an older write fails for a passing reason, the settle stops before
/// the head's write, which expects the file to hold the older one. Both stay
/// owed, and a retried settle lands them in order.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_settle_whose_older_write_fails_keeps_the_head_for_the_retry() {
    use dohc_engine_collab::{ContentKind, Ydoc};
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let key = seed_parked_update(&scratch).await;
    let file = scratch.path().join(PATH);
    let claim = lineage_claim(&db, &key);

    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 200).expect("open actor").actor;
    let first = actor
        .ydoc_resync(key.clone(), claim.clone(), CancellationToken::new(), None)
        .await
        .expect("first resync");
    supervisor.close(&db).expect("close actor");

    let peer = Ydoc::wire();
    peer.apply(&first.initial_update).expect("peer state");
    let end = u32::try_from(peer.plaintext_string().encode_utf16().count()).expect("length");
    let again = peer.plaintext_insert(end, " again");
    park(
        &db,
        &key,
        ("peer", 2, 2),
        Some(claim.as_deref().expect("lineage")),
        &again,
    );

    let actor = supervisor.open(&db, 300).expect("reopen actor").actor;
    let second = actor
        .ydoc_resync(key.clone(), claim.clone(), CancellationToken::new(), None)
        .await
        .expect("second resync");
    assert_eq!(unfinished_writes(&db), 2);
    let settle = |faults: Arc<dyn dohc_engine_storage::FaultInjector>, now| {
        actor.ydoc_settle(
            scratch.path().to_path_buf(),
            key.clone(),
            PATH.into(),
            ContentKind::Plaintext,
            claim.clone(),
            second.head_blob_sha256.clone(),
            "older-write-fails".into(),
            Arc::new(()),
            now,
            faults,
            CancellationToken::new(),
            None,
            None,
        )
    };
    let faults = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterJobCommit);
    let refused = settle(faults.clone(), 301)
        .await
        .expect_err("the older write fails, so the settle stops");
    assert!(
        matches!(
            refused,
            dohc_engine_runtime::RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState {
                reason: "settlement-materialization-pending"
            })
        ),
        "a passing failure asks the caller to retry: {refused:?}"
    );
    assert!(faults.fired(), "the older write reaches the injected fault");
    assert_eq!(
        std::fs::read_to_string(&file).expect("file"),
        "before",
        "nothing is written"
    );
    assert_eq!(unfinished_writes(&db), 2, "both writes stay owed");
    assert_eq!(conflict_files(&scratch), Vec::<String>::new());

    settle(Arc::new(NoFaults), 302)
        .await
        .expect("the retried settle writes the file");
    assert_eq!(
        std::fs::read_to_string(&file).expect("file"),
        "before parked again"
    );
    assert_eq!(unfinished_writes(&db), 0);
    supervisor.close(&db).expect("close actor");
}

/// Three resyncs owe three writes, and an outside edit leaves the file holding
/// what the second would write. The first then conflicts and the second stays
/// owed, but the head's write would find the file it expects. The settle must
/// stop rather than write the head past the owed one, and report the file as
/// changed on disk, as the head's own conflict would.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_settle_whose_older_write_conflicts_does_not_pass_it() {
    use dohc_engine_collab::{ContentKind, Ydoc};
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let key = seed_parked_update(&scratch).await;
    let file = scratch.path().join(PATH);
    let claim = lineage_claim(&db, &key);

    let supervisor = WorkspaceSupervisor::new();
    let mut previous = {
        let actor = supervisor.open(&db, 200).expect("open actor").actor;
        actor
            .ydoc_resync(key.clone(), claim.clone(), CancellationToken::new(), None)
            .await
            .expect("first resync")
    };
    supervisor.close(&db).expect("close actor");
    for (seq, text) in [(2, " again"), (3, " more")] {
        let peer = Ydoc::wire();
        peer.apply(&previous.initial_update).expect("peer state");
        let end = u32::try_from(peer.plaintext_string().encode_utf16().count()).expect("length");
        let edit = peer.plaintext_insert(end, text);
        park(
            &db,
            &key,
            ("peer", seq, seq),
            Some(claim.as_deref().expect("lineage")),
            &edit,
        );
        let actor = supervisor
            .open(&db, 100 + 100 * seq)
            .expect("reopen actor")
            .actor;
        previous = actor
            .ydoc_resync(key.clone(), claim.clone(), CancellationToken::new(), None)
            .await
            .expect("resync");
        supervisor.close(&db).expect("close actor");
    }
    assert_eq!(unfinished_writes(&db), 3);
    std::fs::write(&file, "before parked again").expect("outside edit");

    let actor = supervisor.open(&db, 400).expect("reopen actor").actor;
    let refused = actor
        .ydoc_settle(
            scratch.path().to_path_buf(),
            key,
            PATH.into(),
            ContentKind::Plaintext,
            claim,
            previous.head_blob_sha256.clone(),
            "older-write-conflicts".into(),
            Arc::new(()),
            401,
            Arc::new(NoFaults),
            CancellationToken::new(),
            None,
            None,
        )
        .await
        .expect_err("an older write didn't land, so the settle stops");
    assert!(
        matches!(
            refused,
            dohc_engine_runtime::RuntimeError::Domain(
                dohc_engine_domain::DomainError::ConflictStaleTarget
            )
        ),
        "the outside edit makes the file changed on disk: {refused:?}"
    );
    assert_eq!(
        std::fs::read_to_string(&file).expect("file"),
        "before parked again",
        "the head's write does not pass the owed one"
    );
    supervisor.close(&db).expect("close actor");
}
