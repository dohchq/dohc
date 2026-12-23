use dohc_engine_domain::VersionedTextStore;
use dohc_engine_runtime::{
    CancellationToken, CaptureIngest, CaptureRetire, MAX_CAPTURE_INGEST_BATCH_BYTES,
    MAX_CAPTURE_INGEST_BATCH_OPS, NoFaults, RuntimeError, WorkspaceSupervisor,
};
use dohc_engine_storage::{EngineStore, FaultPoint, StorageError};
use dohc_engine_testkit::capture::ExistingRootGuard;
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::path::Path;
use std::sync::Arc;

const BATCH_WORKSPACE_ID: &str = "ws-capture-batch-fault";

fn capture_batch_inputs() -> Vec<CaptureIngest> {
    [
        ("notes/a.md", "alpha"),
        ("notes/b.md", "bravo"),
        ("notes/c.md", "charlie"),
    ]
    .into_iter()
    .map(|(path, text)| CaptureIngest {
        workspace_id: BATCH_WORKSPACE_ID.to_owned(),
        version_id: "main".to_owned(),
        path: path.to_owned(),
        text: text.to_owned(),
        metadata_origin: "capture".to_owned(),
        metadata_summary: Some("Reconciled offline edits".to_owned()),
        metadata_correlation_id: Some("batch-fault".to_owned()),
        author_json: None,
        now_ms: 10,
        request_id: None,
        claim_foreign_head: false,
    })
    .collect()
}

fn initialize_replicating_workspace(db: &Path) {
    let mut store = EngineStore::open(db, 1).expect("open store");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(BATCH_WORKSPACE_ID, "main", 1, &NoFaults)
        .expect("ensure main version");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO sync_identity \
                 (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms) \
                 VALUES (?1, 'origin-local', 'epoch-local', 'stream-local', 1)",
                [BATCH_WORKSPACE_ID],
            )
            .map_err(StorageError::persist_public)?;
            tx.execute(
                "INSERT INTO sync_relay_push_state (workspace_id, origin_id, pushed_seq) \
                 VALUES (?1, 'origin-local', 0)",
                [BATCH_WORKSPACE_ID],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("seed sync state");
}

#[derive(Debug, PartialEq, Eq)]
struct CaptureBatchState {
    storage_rows: i64,
    snapshots: Vec<(String, String)>,
    moments: Vec<String>,
    search: Vec<(String, String)>,
    outbound: Vec<String>,
}

fn capture_batch_state(db: &Path) -> CaptureBatchState {
    let store = EngineStore::open(db, 100).expect("inspect batch state");
    store
        .read_with(|conn| {
            let storage_rows = conn.query_row(
                "SELECT \
                   (SELECT COUNT(*) FROM path_aliases WHERE workspace_id=?1) + \
                   (SELECT COUNT(*) FROM snapshots WHERE workspace_id=?1) + \
                   (SELECT COUNT(*) FROM moments WHERE workspace_id=?1) + \
                   (SELECT COUNT(*) FROM file_objects WHERE workspace_id=?1)",
                [BATCH_WORKSPACE_ID],
                |row| row.get(0),
            )?;
            let snapshots = conn
                .prepare(
                    "SELECT s.path,b.text FROM snapshots s \
                     JOIN blobs b ON b.sha256=s.blob_sha256 \
                     WHERE s.workspace_id=?1 ORDER BY s.path",
                )?
                .query_map([BATCH_WORKSPACE_ID], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let moments = conn
                .prepare("SELECT path FROM moments WHERE workspace_id=?1 ORDER BY moment_order")?
                .query_map([BATCH_WORKSPACE_ID], |row| row.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let search = conn
                .prepare(
                    "SELECT path,text FROM engine_search_files_fts \
                     WHERE workspace_id=?1 ORDER BY path",
                )?
                .query_map([BATCH_WORKSPACE_ID], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let outbound = conn
                .prepare(
                    "SELECT json_extract(payload_json,'$.path') FROM replication_log \
                     WHERE workspace_id=?1 AND imported=0 AND op_kind='moment.append' \
                     ORDER BY origin_seq",
                )?
                .query_map([BATCH_WORKSPACE_ID], |row| row.get(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            Ok::<_, rusqlite::Error>(CaptureBatchState {
                storage_rows,
                snapshots,
                moments,
                search,
                outbound,
            })
        })
        .expect("query batch state")
}

fn expected_capture_batch_state() -> CaptureBatchState {
    CaptureBatchState {
        storage_rows: 12,
        snapshots: vec![
            ("notes/a.md".to_owned(), "alpha".to_owned()),
            ("notes/b.md".to_owned(), "bravo".to_owned()),
            ("notes/c.md".to_owned(), "charlie".to_owned()),
        ],
        moments: vec![
            "notes/a.md".to_owned(),
            "notes/b.md".to_owned(),
            "notes/c.md".to_owned(),
        ],
        search: vec![
            ("notes/a.md".to_owned(), "alpha".to_owned()),
            ("notes/b.md".to_owned(), "bravo".to_owned()),
            ("notes/c.md".to_owned(), "charlie".to_owned()),
        ],
        outbound: vec![
            "notes/a.md".to_owned(),
            "notes/b.md".to_owned(),
            "notes/c.md".to_owned(),
        ],
    }
}

#[test]
fn capture_batch_refuses_invalid_shapes_before_mutation() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let before = capture_batch_state(&db);
    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 1).expect("open actor").actor;
    let policy = Arc::new(dohc_engine_runtime::search::read_engine_search_policy(
        scratch.path(),
    ));
    let leases = dohc_engine_collab::LeaseRegistry::new();
    let empty = handle
        .capture_ingest_batch_blocking(
            Vec::new(),
            Arc::clone(&policy),
            leases.clone(),
            Arc::new(NoFaults),
            scratch.path().to_path_buf(),
            Arc::new(ExistingRootGuard),
        )
        .expect("empty batch is a no-op");
    assert!(empty.is_empty());

    let template = capture_batch_inputs().remove(0);
    let error = handle
        .capture_ingest_batch_blocking(
            vec![template.clone(); MAX_CAPTURE_INGEST_BATCH_OPS + 1],
            Arc::clone(&policy),
            leases.clone(),
            Arc::new(NoFaults),
            scratch.path().to_path_buf(),
            Arc::new(ExistingRootGuard),
        )
        .expect_err("overlong batch must be refused");
    assert!(matches!(
        error,
        RuntimeError::Domain(dohc_engine_domain::DomainError::InvalidInput {
            reason: "capture batch exceeds actor bounds"
        })
    ));

    let mut oversized = template.clone();
    oversized.text = "x".repeat(MAX_CAPTURE_INGEST_BATCH_BYTES + 1);
    let error = handle
        .capture_ingest_batch_blocking(
            vec![oversized],
            Arc::clone(&policy),
            leases.clone(),
            Arc::new(NoFaults),
            scratch.path().to_path_buf(),
            Arc::new(ExistingRootGuard),
        )
        .expect_err("oversized batch must be refused");
    assert!(matches!(
        error,
        RuntimeError::Domain(dohc_engine_domain::DomainError::InvalidInput {
            reason: "capture batch exceeds actor bounds"
        })
    ));

    let mut mismatched = template.clone();
    mismatched.version_id = "another-version".to_owned();
    let error = handle
        .capture_ingest_batch_blocking(
            vec![template, mismatched],
            policy,
            leases,
            Arc::new(NoFaults),
            scratch.path().to_path_buf(),
            Arc::new(ExistingRootGuard),
        )
        .expect_err("mixed coordinates must be refused");
    assert!(matches!(
        error,
        RuntimeError::Domain(dohc_engine_domain::DomainError::InvalidInput {
            reason: "capture batch coordinates do not match"
        })
    ));

    supervisor.close(&db).expect("close actor");
    assert_eq!(capture_batch_state(&db), before);
}

#[test]
fn capture_batch_storage_before_persist_rolls_back_the_whole_chunk() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    initialize_replicating_workspace(&db);
    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 1).expect("open actor").actor;
    let policy = Arc::new(dohc_engine_runtime::search::read_engine_search_policy(
        scratch.path(),
    ));
    let faults = ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist);

    let error = handle
        .capture_ingest_batch_blocking(
            capture_batch_inputs(),
            Arc::clone(&policy),
            dohc_engine_collab::LeaseRegistry::new(),
            faults.clone(),
            scratch.path().to_path_buf(),
            Arc::new(ExistingRootGuard),
        )
        .expect_err("pre-persist fault reports an uncertain batch");
    assert!(matches!(error, RuntimeError::OperationCrashed));
    assert!(faults.fired());
    supervisor.close(&db).expect("close after rollback");
    assert_eq!(
        capture_batch_state(&db),
        CaptureBatchState {
            storage_rows: 0,
            snapshots: Vec::new(),
            moments: Vec::new(),
            search: Vec::new(),
            outbound: Vec::new(),
        },
        "snapshots, history, FTS, and outbound rows roll back together"
    );

    let handle = supervisor.open(&db, 2).expect("reopen actor").actor;
    let replay = handle
        .capture_ingest_batch_blocking(
            capture_batch_inputs(),
            policy,
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            scratch.path().to_path_buf(),
            Arc::new(ExistingRootGuard),
        )
        .expect("replay rolled-back batch");
    assert!(
        replay
            .iter()
            .all(|result| result.as_ref().is_ok_and(|write| !write.deduped))
    );
    supervisor.close(&db).expect("close after replay");
    assert_eq!(capture_batch_state(&db), expected_capture_batch_state());
}

#[tokio::test]
async fn live_lease_blocks_text_and_binary_capture_without_mutation_until_retry() {
    use dohc_engine_runtime::CaptureIngestBinary;

    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let workspace_id = "ws-live-capture";
    let path = "notes/live.md";
    let object_id = dohc_engine_domain::derive_capture_object_id(workspace_id, "main", path);
    let key = dohc_engine_collab::DocKey::new(workspace_id, "main", &object_id)
        .expect("capture Y.Doc key");
    let leases = dohc_engine_collab::LeaseRegistry::new();
    let state = || {
        let store = EngineStore::open(&db, 100).expect("inspect capture state");
        store
            .read_with(|conn| {
                let count = |table: &str| -> rusqlite::Result<i64> {
                    conn.query_row(
                        &format!("SELECT COUNT(*) FROM {table} WHERE workspace_id=?1"),
                        [workspace_id],
                        |row| row.get(0),
                    )
                };
                let request_count =
                    conn.query_row("SELECT COUNT(*) FROM engine_requests", [], |row| {
                        row.get::<_, i64>(0)
                    })?;
                Ok::<_, rusqlite::Error>((
                    count("snapshots")?,
                    count("moments")?,
                    count("replication_log")?,
                    count("engine_search_files_fts")?,
                    count("materialization_jobs")?,
                    count("ydoc_docs")?,
                    count("ydoc_updates")?,
                    count("ydoc_snapshots")?,
                    count("ydoc_deferred_updates")?,
                    request_count,
                ))
            })
            .expect("capture state")
    };
    let durable_state = || {
        let store = EngineStore::open(&db, 100).expect("inspect exact capture state");
        store
            .read_with(|conn| {
                let rows = |table: &str, workspace_scoped: bool| {
                    let sql = if workspace_scoped {
                        format!("SELECT * FROM {table} WHERE workspace_id=?1 ORDER BY rowid")
                    } else {
                        format!("SELECT * FROM {table} ORDER BY rowid")
                    };
                    let mut statement = conn.prepare(&sql)?;
                    let column_count = statement.column_count();
                    let mut query = if workspace_scoped {
                        statement.query([workspace_id])?
                    } else {
                        statement.query([])?
                    };
                    let mut result = Vec::new();
                    while let Some(row) = query.next()? {
                        let mut values = Vec::with_capacity(column_count);
                        for column in 0..column_count {
                            let value = match row.get_ref(column)? {
                                rusqlite::types::ValueRef::Null => "null".to_owned(),
                                rusqlite::types::ValueRef::Integer(value) => {
                                    format!("integer:{value}")
                                }
                                rusqlite::types::ValueRef::Real(value) => {
                                    format!("real:{value}")
                                }
                                rusqlite::types::ValueRef::Text(value) => {
                                    format!("text:{}", String::from_utf8_lossy(value))
                                }
                                rusqlite::types::ValueRef::Blob(value) => {
                                    format!("blob:{value:?}")
                                }
                            };
                            values.push(value);
                        }
                        result.push(values);
                    }
                    Ok::<_, rusqlite::Error>(result)
                };
                [
                    ("file_objects", true),
                    ("path_aliases", true),
                    ("blobs", false),
                    ("binary_blobs", false),
                    ("snapshots", true),
                    ("moments", true),
                    ("replication_log", true),
                    ("engine_search_files_fts", true),
                    ("materialization_jobs", true),
                    ("engine_requests", false),
                    ("ydoc_docs", true),
                    ("ydoc_updates", true),
                    ("ydoc_snapshots", true),
                    ("ydoc_deferred_updates", true),
                ]
                .into_iter()
                .map(|(table, scoped)| Ok((table, rows(table, scoped)?)))
                .collect::<rusqlite::Result<Vec<_>>>()
            })
            .expect("exact capture state")
    };
    let text_input = |request_id: &str| CaptureIngest {
        workspace_id: workspace_id.to_owned(),
        version_id: "main".to_owned(),
        path: path.to_owned(),
        text: "captured text".to_owned(),
        metadata_origin: "capture".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 10,
        request_id: Some(request_id.to_owned()),
        claim_foreign_head: true,
    };
    let binary_input = |request_id: &str| CaptureIngestBinary {
        workspace_id: workspace_id.to_owned(),
        version_id: "main".to_owned(),
        path: path.to_owned(),
        bytes: b"binary replacement".to_vec(),
        metadata_origin: "capture".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 20,
        request_id: Some(request_id.to_owned()),
        claim_foreign_head: true,
        track_large: false,
    };
    let supervisor = WorkspaceSupervisor::new();
    let handle = supervisor.open(&db, 1).expect("open actor").actor;

    let text_lease = leases.acquire(&key).expect("hold absent text path live");
    let before_text = durable_state();
    let refused = handle
        .capture_ingest_indexed(
            text_input("text-capture"),
            scratch.path().to_path_buf(),
            leases.clone(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect_err("live lease must block text capture");
    assert!(matches!(
        refused,
        RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState { reason })
            if reason == dohc_engine_runtime::CAPTURE_NEW_FILE_LIVE
    ));
    assert_eq!(state(), (0, 0, 0, 0, 0, 0, 0, 0, 0, 0));
    assert_eq!(durable_state(), before_text);
    drop(text_lease);
    handle
        .capture_ingest_indexed(
            text_input("text-capture"),
            scratch.path().to_path_buf(),
            leases.clone(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("text capture retries after lease release");
    let after_text = state();
    assert_eq!(after_text, (1, 1, 0, 1, 0, 0, 0, 0, 0, 1));

    let text_lease = leases.acquire(&key).expect("hold recorded text head live");
    let before_text_replay = durable_state();
    let replay = handle
        .capture_ingest_indexed(
            text_input("text-capture"),
            scratch.path().to_path_buf(),
            leases.clone(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("a committed text request replays while its lease is live");
    assert!(replay.deduped);
    assert_eq!(state(), after_text);
    assert_eq!(durable_state(), before_text_replay);
    let refused = handle
        .capture_ingest_indexed(
            text_input("text-new"),
            scratch.path().to_path_buf(),
            leases.clone(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect_err("a new equal-text request must not bypass the live lease");
    assert!(matches!(
        refused,
        RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState {
            reason: dohc_engine_runtime::actor::CAPTURE_WRITE_WAITS_FOR_SESSION
        })
    ));
    assert_eq!(state(), after_text);
    assert_eq!(durable_state(), before_text_replay);
    drop(text_lease);

    let binary_lease = leases.acquire(&key).expect("hold text head live");
    let before_binary = durable_state();
    let refused = handle
        .capture_ingest_binary(
            binary_input("binary-capture"),
            leases.clone(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect_err("live lease must block binary capture");
    assert!(matches!(
        refused,
        RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState {
            reason: dohc_engine_runtime::actor::CAPTURE_WRITE_WAITS_FOR_SESSION
        })
    ));
    assert_eq!(state(), after_text);
    assert_eq!(durable_state(), before_binary);
    drop(binary_lease);
    handle
        .capture_ingest_binary(
            binary_input("binary-capture"),
            leases.clone(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("binary capture retries after lease release");
    let after_binary = state();
    assert_eq!(after_binary, (1, 2, 0, 0, 1, 0, 0, 0, 0, 2));

    let binary_lease = leases
        .acquire(&key)
        .expect("hold recorded binary head live");
    let before_binary_replay = durable_state();
    let replay = handle
        .capture_ingest_binary(
            binary_input("binary-capture"),
            leases.clone(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("a committed binary request replays while its lease is live");
    assert!(replay.deduped);
    assert_eq!(state(), after_binary);
    assert_eq!(durable_state(), before_binary_replay);
    let refused = handle
        .capture_ingest_binary(
            binary_input("binary-new"),
            leases,
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect_err("a new equal-binary request must not bypass the live lease");
    assert!(matches!(
        refused,
        RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState {
            reason: dohc_engine_runtime::actor::CAPTURE_WRITE_WAITS_FOR_SESSION
        })
    ));
    assert_eq!(state(), after_binary);
    assert_eq!(durable_state(), before_binary_replay);
    drop(binary_lease);

    supervisor.close(&db).expect("close actor");
}

/// A capture that saw a path missing asks the actor to confirm it. The
/// materializer runs on the actor's thread, so a replace caught between its
/// two renames is finished by then and the retire is refused.
#[test]
fn an_absence_retire_is_refused_while_the_file_is_on_disk_or_displaced() {
    const WORKSPACE_ID: &str = "ws-absence-retire";
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let retire = || CaptureRetire {
        workspace_id: WORKSPACE_ID.to_owned(),
        version_id: "main".to_owned(),
        path: "notes/a.md".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        now_ms: 20,
        request_id: None,
        only_if_text_head: false,
        only_if_capture_origin: false,
        allow_ydoc_origin: true,
    };
    let retire_absent = |handle: &dohc_engine_runtime::ActorHandle| {
        handle.capture_retire_materialized_blocking_guarded(
            retire(),
            scratch.path().to_path_buf(),
            true,
            None,
            Arc::new(()),
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            Arc::new(ExistingRootGuard),
        )
    };
    let refused = |result: Result<_, RuntimeError>| {
        matches!(
            result,
            Err(RuntimeError::Sync(
                dohc_engine_sync::SyncError::RetryableState { .. }
            ))
        )
    };

    let handle = supervisor.open(&db, 1).expect("open actor").actor;
    handle
        .capture_ingest_with_search_policy_blocking(
            &CaptureIngest {
                workspace_id: WORKSPACE_ID.to_owned(),
                version_id: "main".to_owned(),
                path: "notes/a.md".to_owned(),
                text: "captured".to_owned(),
                metadata_origin: "capture".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 10,
                request_id: None,
                claim_foreign_head: true,
            },
            scratch.path().to_owned(),
            Arc::new(dohc_engine_runtime::search::read_engine_search_policy(
                scratch.path(),
            )),
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            Arc::new(()),
        )
        .expect("capture");
    std::fs::create_dir_all(scratch.path().join("notes")).expect("notes dir");
    std::fs::write(scratch.path().join("notes/a.md"), "captured").expect("file on disk");
    assert!(
        refused(retire_absent(&handle)),
        "a file on disk is not a delete"
    );
    supervisor.close(&db).expect("close actor");

    // A replace staged the target and could not put it back: the file sits
    // in staging, under the name that spells job `job`, with the target name
    // empty.
    let staging = scratch.path().join(".dohc/engine/displaced");
    std::fs::create_dir_all(&staging).expect("staging dir");
    std::fs::rename(scratch.path().join("notes/a.md"), staging.join("6a6f62.0"))
        .expect("empty the name");
    let store = EngineStore::open(&db, 15).expect("store");
    store.put_binary_blob(b"ours").expect("job content");
    store
        .open_displacement(&dohc_engine_storage::DisplacementSpec {
            job_id: "job".to_owned(),
            workspace_id: WORKSPACE_ID.to_owned(),
            target_path: "notes/a.md".to_owned(),
            displaced_name: "6a6f62.0".to_owned(),
            expected_sha256: dohc_engine_storage::hex_sha256(b"captured"),
            content_sha256: Some(dohc_engine_storage::hex_sha256(b"ours")),
            now_ms: 15,
        })
        .expect("open displacement");
    drop(store);
    let handle = supervisor.open(&db, 16).expect("reopen actor").actor;
    assert!(
        refused(retire_absent(&handle)),
        "a path an unfinished replace moved aside is not a delete"
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("notes/a.md")).expect("returned"),
        "captured",
        "the refused confirmation put the displaced file back"
    );
    assert!(!staging.join("6a6f62.0").exists());
    supervisor.close(&db).expect("close actor");

    std::fs::remove_file(scratch.path().join("notes/a.md")).expect("a real delete");
    let handle = supervisor.open(&db, 18).expect("reopen actor").actor;
    let retired = retire_absent(&handle).expect("a confirmed absence retires");
    assert!(retired.retired.is_some(), "the head was intact until now");
    supervisor.close(&db).expect("close actor");
}

/// Notes the thread each recorder call runs on.
#[derive(Default)]
struct CallThreads(std::sync::Mutex<Vec<(&'static str, std::thread::ThreadId)>>);

impl CallThreads {
    fn note(&self, call: &'static str) {
        let thread = std::thread::current().id();
        self.0.lock().expect("calls").push((call, thread));
    }
}

impl dohc_engine_runtime::SelfWriteRecorder for CallThreads {
    fn record(&self, _: &str, _: &str, _: &str) {
        self.note("record");
    }
    fn retract(&self, _: &str, _: &str, _: &str) {
        self.note("retract");
    }
    fn forget(&self, _: &str, _: &str) {
        self.note("forget");
    }
}

/// A capture forgets dohc's earlier writes on the thread that records new
/// ones, before that thread takes its next command. Forgetting after the reply
/// could drop a write dohc made in between, and its bytes would then be
/// captured as someone else's edit.
#[test]
fn captures_forget_earlier_writes_before_the_next_command() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("engine db path");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("open actor").actor;
    let calls = Arc::new(CallThreads::default());
    let leases = dohc_engine_collab::LeaseRegistry::new;
    let policy = Arc::new(dohc_engine_runtime::search::read_engine_search_policy(
        scratch.path(),
    ));
    let [first, second, written] = <[CaptureIngest; 3]>::try_from(capture_batch_inputs())
        .unwrap_or_else(|_| panic!("three inputs"));
    tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("runtime")
        .block_on(async {
            let token = CancellationToken::new;
            actor
                .ensure_main_version(BATCH_WORKSPACE_ID.into(), 1, Arc::new(NoFaults), token())
                .await
                .expect("main version");
            let input = dohc_engine_domain::WriteText {
                workspace_id: written.workspace_id,
                version_id: written.version_id,
                object_id: "object".into(),
                path: written.path,
                text: written.text,
                moment_id: "moment".into(),
                metadata_origin: "api".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 10,
                request_id: None,
            };
            actor
                .versioned_text_publish(
                    input,
                    scratch.path().into(),
                    dohc_engine_runtime::WriteConditions::default(),
                    None,
                    calls.clone(),
                    Arc::new(NoFaults),
                    token(),
                )
                .await
                .expect("write from dohc");
        });
    let binary = dohc_engine_domain::CaptureIngestBinary {
        workspace_id: BATCH_WORKSPACE_ID.into(),
        version_id: "main".into(),
        path: "media/photo.png".into(),
        bytes: vec![0, 255],
        metadata_origin: "capture".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 11,
        request_id: None,
        claim_foreign_head: false,
        track_large: false,
    };

    actor
        .capture_ingest_with_search_policy_blocking(
            &first,
            scratch.path().into(),
            policy.clone(),
            leases(),
            Arc::new(NoFaults),
            calls.clone(),
        )
        .expect("capture text");
    actor
        .capture_ingest_batch_reusing_reads_blocking(
            vec![second],
            policy,
            leases(),
            Arc::new(NoFaults),
            scratch.path().into(),
            Arc::new(ExistingRootGuard),
            calls.clone(),
            &mut dohc_engine_runtime::CaptureBatchReads::default(),
        )
        .expect("capture batch")
        .remove(0)
        .expect("capture batch item");
    actor
        .capture_ingest_binary_blocking(
            Arc::new(binary),
            leases(),
            Arc::new(NoFaults),
            calls.clone(),
        )
        .expect("capture binary");

    let calls = calls.0.lock().expect("calls");
    let engine = calls[0].1;
    assert_ne!(engine, std::thread::current().id());
    assert_eq!(
        *calls,
        [
            ("record", engine),
            ("forget", engine),
            ("forget", engine),
            ("forget", engine)
        ]
    );
}
