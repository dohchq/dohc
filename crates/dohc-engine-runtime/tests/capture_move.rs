//! Capture records a move it saw outside dohc as a rename of the same file,
//! or records nothing and leaves the two paths to the usual add and delete.

use dohc_engine_collab::{DocKey, Lease, LeaseRegistry};
use dohc_engine_domain::{CaptureIngestBinary, VersionedTextStore, derive_capture_object_id};
use dohc_engine_files::{MAX_CAPTURE_TEXT_BYTES, RespelledFolder};
use dohc_engine_runtime::actor::{RespelledFolders, RespelledFoldersOutcome};
use dohc_engine_runtime::{
    ActorHandle, CaptureIngest, CaptureMove, CaptureMoveKind, CaptureMoveOutcome,
    CaptureMoveRefusal, CaptureRetire, NoFaults, RuntimeError, WorkspaceSupervisor,
};
use dohc_engine_storage::{EngineStore, FaultInjector, FaultPoint, StorageError, hex_sha256};
use dohc_engine_testkit::capture::ExistingRootGuard;
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::path::PathBuf;
use std::sync::Arc;

const WS: &str = "ws-capture-move";
const FROM: &str = "notes/a.md";
const TO: &str = "archive/a.md";

/// Every row of every stored table, so a refusal can be shown to change
/// nothing. Virtual tables are read through the tables that hold them.
type Durable = Vec<(String, Vec<String>)>;

struct Fixture {
    scratch: ScratchDir,
    db: PathBuf,
    supervisor: WorkspaceSupervisor,
    handle: ActorHandle,
}

impl Fixture {
    /// A replicating workspace whose `notes/a.md` capture saw move to
    /// `archive/a.md`.
    fn new() -> Self {
        let scratch = ScratchDir::new().expect("scratch");
        let db = engine_db_path(&scratch).expect("db");
        initialize_replicating_workspace(&db);
        let supervisor = WorkspaceSupervisor::new();
        let handle = supervisor.open(&db, 1).expect("open actor").actor;
        let fixture = Fixture {
            scratch,
            db,
            supervisor,
            handle,
        };
        fixture.capture(FROM, "alpha", 10);
        fixture.put(TO, b"alpha");
        fixture
    }

    fn put(&self, path: &str, bytes: &[u8]) {
        let full = self.scratch.path().join(path);
        std::fs::create_dir_all(full.parent().expect("parent")).expect("folder");
        std::fs::write(full, bytes).expect("file on disk");
    }

    fn capture(&self, path: &str, text: &str, now_ms: i64) -> bool {
        self.handle
            .capture_ingest_with_search_policy_blocking(
                &CaptureIngest {
                    workspace_id: WS.to_owned(),
                    version_id: "main".to_owned(),
                    path: path.to_owned(),
                    text: text.to_owned(),
                    metadata_origin: "capture".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms,
                    request_id: None,
                    claim_foreign_head: false,
                },
                self.scratch.path().to_owned(),
                Arc::new(dohc_engine_runtime::search::read_engine_search_policy(
                    self.scratch.path(),
                )),
                LeaseRegistry::new(),
                Arc::new(NoFaults),
                Arc::new(()),
                &mut dohc_engine_runtime::CaptureReader::default(),
            )
            .expect("capture")
            .deduped
    }

    fn retire(&self, path: &str, now_ms: i64) {
        self.handle
            .capture_retire_materialized_blocking_guarded(
                CaptureRetire {
                    workspace_id: WS.to_owned(),
                    version_id: "main".to_owned(),
                    path: path.to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    now_ms,
                    request_id: None,
                    only_if_text_head: false,
                    only_if_capture_origin: false,
                    allow_ydoc_origin: true,
                },
                self.scratch.path().to_path_buf(),
                true,
                None,
                Arc::new(()),
                LeaseRegistry::new(),
                Arc::new(NoFaults),
                Arc::new(ExistingRootGuard),
            )
            .expect("retire");
    }

    fn try_move(
        &self,
        input: CaptureMove,
        leases: &LeaseRegistry,
        faults: Arc<dyn FaultInjector>,
    ) -> Result<CaptureMoveOutcome, RuntimeError> {
        self.handle.capture_move_blocking_guarded(
            input,
            self.scratch.path().to_path_buf(),
            leases.clone(),
            faults,
            Arc::new(ExistingRootGuard),
        )
    }

    fn moved(&self, input: CaptureMove) -> CaptureMoveOutcome {
        self.try_move(input, &LeaseRegistry::new(), Arc::new(NoFaults))
            .expect("move")
    }

    fn object(&self, path: &str) -> String {
        self.read(|db| {
            db.query_row(
                "SELECT object_id FROM path_aliases WHERE workspace_id=?1 AND path=?2",
                [WS, path],
                |row| row.get(0),
            )
            .expect("alias")
        })
    }

    /// Write rows the actor has no command for, behind its back. Foreign keys
    /// are off on this connection, so a row needs only what the check reads.
    fn seed(&self, sql: &str, params: impl rusqlite::Params) {
        let db = rusqlite::Connection::open(&self.db).expect("seed connection");
        db.busy_timeout(std::time::Duration::from_secs(5))
            .expect("busy timeout");
        db.pragma_update(None, "foreign_keys", false)
            .expect("foreign keys off");
        db.execute(sql, params).expect("seed");
    }

    fn wait_for_the_link_index(&self) {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while self.read(|db| {
            db.query_row(
                "SELECT EXISTS(SELECT 1 FROM link_pending) OR EXISTS(SELECT 1 FROM link_gc) \
                 OR EXISTS(SELECT 1 FROM link_index_state WHERE seed_phase<>'ready')",
                [],
                |row| row.get::<_, bool>(0),
            )
            .expect("link index work")
        }) {
            assert!(
                std::time::Instant::now() < deadline,
                "the link index never caught up"
            );
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    fn read<T>(&self, f: impl FnOnce(&rusqlite::Connection) -> T) -> T {
        let db = rusqlite::Connection::open_with_flags(
            &self.db,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("read connection");
        f(&db)
    }

    /// Every row of every stored table, once the link index has caught up.
    /// It indexes a new store, and then each capture, on its own thread and
    /// clock, so its rows can change with no command in between.
    fn durable(&self) -> Durable {
        self.wait_for_the_link_index();
        self.read(|db| {
            let tables = db
                .prepare(
                    "SELECT name FROM sqlite_master WHERE type='table' \
                     AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name",
                )
                .expect("tables")
                .query_map([], |row| row.get::<_, String>(0))
                .expect("table names")
                .collect::<rusqlite::Result<Vec<_>>>()
                .expect("table names");
            tables
                .into_iter()
                .map(|table| {
                    let mut statement = db
                        .prepare(&format!("SELECT * FROM \"{table}\""))
                        .expect("select rows");
                    let columns = statement.column_count();
                    let mut rows = statement
                        .query_map([], |row| {
                            (0..columns)
                                .map(|index| Ok(format!("{:?}", row.get_ref(index)?)))
                                .collect::<rusqlite::Result<Vec<_>>>()
                                .map(|values| values.join("|"))
                        })
                        .expect("rows")
                        .collect::<rusqlite::Result<Vec<_>>>()
                        .expect("rows");
                    rows.sort();
                    (table, rows)
                })
                .collect()
        })
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.supervisor.close(&self.db).expect("close actor");
    }
}

fn initialize_replicating_workspace(db: &std::path::Path) {
    let mut store = EngineStore::open(db, 1).expect("open store");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, "main", 1, &NoFaults)
        .expect("ensure main version");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO sync_identity \
                 (workspace_id, origin_id, replication_epoch, stream_identity, created_at_ms) \
                 VALUES (?1, 'origin-local', 'epoch-local', 'stream-local', 1)",
                [WS],
            )
            .map_err(StorageError::persist_public)?;
            tx.execute(
                "INSERT INTO sync_relay_push_state (workspace_id, origin_id, pushed_seq) \
                 VALUES (?1, 'origin-local', 0)",
                [WS],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("seed sync state");
}

fn moved_as(content_kind: &str) -> CaptureMoveKind {
    CaptureMoveKind::Moved {
        content_kind: content_kind.to_owned(),
    }
}

fn text_move(from: &str, to: &str, text: &str) -> CaptureMove {
    CaptureMove {
        workspace_id: WS.to_owned(),
        version_id: "main".to_owned(),
        from_path: from.to_owned(),
        to_path: to.to_owned(),
        sha256: hex_sha256(text.as_bytes()),
        kind: moved_as("text"),
        metadata_correlation_id: Some("pass-1".to_owned()),
        author_json: None,
        now_ms: 20,
    }
}

#[test]
fn a_move_capture_saw_is_a_rename_of_the_same_file() {
    let fixture = Fixture::new();
    let object = fixture.object(FROM);

    let author = r#"[{"kind":"agent","agentId":"agent","onBehalfOf":"local"}]"#;
    let CaptureMoveOutcome::Moved(result) = fixture.moved(CaptureMove {
        author_json: Some(author.to_owned()),
        ..text_move(FROM, TO, "alpha")
    }) else {
        panic!("a move with nothing in its way is recorded");
    };
    assert_eq!(
        result.object.object_id, object,
        "the file keeps its identity"
    );
    assert_eq!(result.after.path, TO);
    assert_eq!(result.moment.author_json.as_deref(), Some(author));

    fixture.read(|db| {
        let aliases = db
            .prepare("SELECT path, object_id FROM path_aliases WHERE workspace_id=?1")
            .unwrap()
            .query_map([WS], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<(String, String)>>>()
            .unwrap();
        assert_eq!(aliases, vec![(TO.to_owned(), object.clone())]);
        let head: (String, String) = db
            .query_row(
                "SELECT s.path, s.metadata_origin FROM snapshots s WHERE s.workspace_id=?1",
                [WS],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(head, (TO.to_owned(), "capture".to_owned()));
        let moments = db
            .prepare(
                "SELECT operation, path, object_id, metadata_origin, metadata_summary, \
                 metadata_correlation_id FROM moments WHERE workspace_id=?1 \
                 ORDER BY moment_order",
            )
            .unwrap()
            .query_map([WS], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(moments.len(), 2, "one write, then one rename: {moments:?}");
        assert_eq!(
            moments[1],
            (
                "rename".to_owned(),
                TO.to_owned(),
                object.clone(),
                "capture".to_owned(),
                None,
                Some("pass-1".to_owned()),
            )
        );
        let jobs: i64 = db
            .query_row("SELECT COUNT(*) FROM materialization_jobs", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(jobs, 0, "the file is already where it went");
        let search = db
            .prepare("SELECT path, text FROM engine_search_files_fts WHERE workspace_id=?1")
            .unwrap()
            .query_map([WS], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<Vec<(String, String)>>>()
            .unwrap();
        assert_eq!(search, vec![(TO.to_owned(), "alpha".to_owned())]);
        let outbound = db
            .prepare(
                "SELECT json_extract(payload_json,'$.momentId') FROM replication_log \
                 WHERE workspace_id=?1 AND imported=0 AND op_kind='moment.append' \
                 ORDER BY origin_seq",
            )
            .unwrap()
            .query_map([WS], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<Option<String>>>>()
            .unwrap();
        assert_eq!(outbound.len(), 2, "the rename is sent: {outbound:?}");
        assert_eq!(
            outbound[1].as_deref(),
            Some(result.moment.moment_id.as_str())
        );
        assert!(
            dohc_engine_domain::head_on_disk_at(db, WS, "main", TO).unwrap(),
            "the moved head is the file on disk"
        );
    });

    // What capture then sees at both paths records nothing more.
    let after = fixture.durable();
    assert!(
        fixture.capture(TO, "alpha", 30),
        "the new path holds the head"
    );
    fixture.retire(FROM, 30);
    assert_eq!(fixture.durable(), after);
}

#[test]
fn a_binary_move_writes_nothing_to_disk() {
    let fixture = Fixture::new();
    let bytes = b"\x89PNG\r\n\x1a\n-not-text".to_vec();
    fixture
        .handle
        .capture_ingest_binary_blocking(
            Arc::new(CaptureIngestBinary {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                path: "media/photo.png".to_owned(),
                bytes: bytes.clone(),
                metadata_origin: "capture".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 11,
                request_id: None,
                claim_foreign_head: false,
                track_large: false,
            }),
            LeaseRegistry::new(),
            Arc::new(NoFaults),
            Arc::new(()),
        )
        .expect("capture binary");
    fixture.put("archive/photo.png", &bytes);
    let object = fixture.object("media/photo.png");
    let jobs = |fixture: &Fixture| {
        fixture
            .durable()
            .into_iter()
            .find(|(table, _)| table == "materialization_jobs")
            .expect("jobs table")
            .1
    };
    let jobs_before = jobs(&fixture);

    let outcome = fixture.moved(CaptureMove {
        sha256: hex_sha256(&bytes),
        kind: moved_as("binary"),
        ..text_move("media/photo.png", "archive/photo.png", "")
    });
    assert!(
        matches!(&outcome, CaptureMoveOutcome::Moved(result) if result.object.object_id == object),
        "{outcome:?}"
    );
    assert_eq!(
        jobs(&fixture),
        jobs_before,
        "nothing copies the bytes again"
    );
    assert_eq!(
        std::fs::read(fixture.scratch.path().join("archive/photo.png")).unwrap(),
        bytes
    );
}

/// Puts the case in place. A lease it takes is held until the case ends.
type Setup = fn(&Fixture, &LeaseRegistry) -> Option<Lease>;

struct Case {
    name: &'static str,
    setup: Setup,
    input: CaptureMove,
    refusal: CaptureMoveRefusal,
}

fn case(name: &'static str, setup: Setup, input: CaptureMove, refusal: CaptureMoveRefusal) -> Case {
    Case {
        name,
        setup,
        input,
        refusal,
    }
}

/// Whatever could lose or misplace History records nothing, so capture
/// treats the two paths as it does any other add and delete.
#[test]
fn a_move_history_cannot_keep_changes_nothing() {
    let none: Setup = |_, _| None;
    let cases = [
        case(
            "the old path is back on disk",
            |fixture, _| {
                fixture.put(FROM, b"alpha");
                None
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::FromPresent,
        ),
        case(
            "a new spelling the disk does not store",
            |fixture, _| {
                fixture.put(FROM, b"alpha");
                None
            },
            CaptureMove {
                kind: CaptureMoveKind::Respelled,
                ..text_move(FROM, "notes/A.md", "alpha")
            },
            CaptureMoveRefusal::FromPresent,
        ),
        case(
            "a version that is not on disk",
            none,
            CaptureMove {
                version_id: "draft".to_owned(),
                ..text_move(FROM, TO, "alpha")
            },
            CaptureMoveRefusal::NotActiveVersion,
        ),
        case(
            "a folder's access rules",
            none,
            text_move(FROM, "archive/.dohc-access", "alpha"),
            CaptureMoveRefusal::NotTrackable,
        ),
        case(
            "a path capture keeps private",
            none,
            text_move(FROM, ".env", "alpha"),
            CaptureMoveRefusal::NotTrackable,
        ),
        case(
            "the same path",
            none,
            text_move(FROM, FROM, "alpha"),
            CaptureMoveRefusal::NotTrackable,
        ),
        case(
            "no file at the old path",
            none,
            text_move("notes/missing.md", TO, "alpha"),
            CaptureMoveRefusal::NoHead,
        ),
        case(
            "a head dohc has not seen on disk",
            |fixture, _| {
                fixture.seed(
                    "UPDATE snapshots SET metadata_origin='api' WHERE workspace_id=?1",
                    [WS],
                );
                None
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::NotOnDisk,
        ),
        case(
            "other bytes",
            none,
            text_move(FROM, TO, "alpha, edited"),
            CaptureMoveRefusal::ContentChanged,
        ),
        case(
            "another kind",
            none,
            CaptureMove {
                kind: moved_as("binary"),
                ..text_move(FROM, TO, "alpha")
            },
            CaptureMoveRefusal::ContentChanged,
        ),
        case(
            "a file already at the new path",
            |fixture, _| {
                fixture.capture(TO, "alpha", 12);
                None
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::TargetTaken,
        ),
        case(
            "a write waiting for the new path",
            |fixture, _| {
                fixture.seed(
                    "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
                     preimage_present, target_generation, created_at_ms, workspace_id) \
                     VALUES ('job-waiting', ?2, ?3, 0, 99, 12, ?1)",
                    [WS, TO, hex_sha256(b"alpha").as_str()],
                );
                None
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::Pending,
        ),
        case(
            "a delete waiting for the old path",
            |fixture, _| {
                fixture.seed(
                    "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
                     preimage_present, preimage_sha256, target_generation, created_at_ms, \
                     operation, workspace_id) \
                     VALUES ('job-delete', ?2, ?3, 1, ?3, 99, 12, 'delete', ?1)",
                    [WS, FROM, hex_sha256(b"alpha").as_str()],
                );
                None
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::Pending,
        ),
        case(
            "capture holds a change at the old path",
            |fixture, _| {
                fixture.seed(
                    "INSERT INTO capture_file_holds (workspace_id, source_version_id, \
                     object_id, path, observed_sha256, observed_size, reason, observed_at_ms, \
                     attempt_count, retry_requested) \
                     VALUES (?1, 'main', ?2, ?3, ?4, 5, 'ydoc-resolution-not-representable', \
                     12, 1, 0)",
                    [
                        WS,
                        fixture.object(FROM).as_str(),
                        FROM,
                        hex_sha256(b"other").as_str(),
                    ],
                );
                None
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::Held,
        ),
        case(
            "a live page's outside change is held at the new path",
            |fixture, _| {
                fixture.seed(
                    "INSERT INTO held_outside_changes (workspace_id, version_id, object_id, \
                     path, observed_sha256, observed_size, first_observed_at_ms, \
                     observed_at_ms) VALUES (?1, 'main', ?2, ?3, ?4, 5, 12, 12)",
                    [
                        WS,
                        fixture.object(FROM).as_str(),
                        TO,
                        hex_sha256(b"other").as_str(),
                    ],
                );
                None
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::Held,
        ),
        case(
            "an open conflict on the file",
            |fixture, _| {
                fixture.seed(
                    "INSERT INTO conflicts (workspace_id, conflict_id, path, \
                     target_version_id, source_version_id, created_at_ms, updated_at_ms, \
                     status, chosen_from, metadata_origin, base_exists, base_path, \
                     current_exists, current_path, current_object_id, incoming_exists, \
                     incoming_path) VALUES (?1, 'conflict-1', 'notes/elsewhere.md', 'main', \
                     'draft', 12, 12, 'open', 'current', 'merge', 0, 'notes/elsewhere.md', \
                     1, 'notes/elsewhere.md', ?2, 0, 'notes/elsewhere.md')",
                    [WS, fixture.object(FROM).as_str()],
                );
                None
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::Conflict,
        ),
        case(
            "an open conflict at the new path",
            |fixture, _| {
                fixture.seed(
                    "INSERT INTO conflicts (workspace_id, conflict_id, path, \
                     target_version_id, source_version_id, created_at_ms, updated_at_ms, \
                     status, chosen_from, metadata_origin, base_exists, base_path, \
                     current_exists, current_path, incoming_exists, incoming_path) \
                     VALUES (?1, 'conflict-2', ?2, 'main', 'draft', 12, 12, 'open', \
                     'current', 'merge', 0, ?2, 0, ?2, 1, ?2)",
                    [WS, TO],
                );
                None
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::Conflict,
        ),
        case(
            "the page is live",
            |fixture, _| {
                fixture.seed(
                    "INSERT INTO ydoc_owner_bindings (workspace_id, main_version_id, \
                     object_id, lineage_claim_id, binding_json, relay_database_namespace, \
                     binding_revision, accepted_cursor, native_head_sequence, \
                     checkpoint_digest, max_pending_bytes, max_pending_age_ms) \
                     VALUES (?1, 'main', ?2, ?3, '{}', 'relay', 1, 0, 0, ?3, 1, 1)",
                    [
                        WS,
                        fixture.object(FROM).as_str(),
                        hex_sha256(b"claim").as_str(),
                    ],
                );
                None
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::LivePage,
        ),
        case(
            "an open document on the file",
            |fixture, leases| {
                let key = DocKey::new(WS, "main", fixture.object(FROM)).unwrap();
                Some(leases.acquire(&key).unwrap())
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::LiveSession,
        ),
        case(
            "an open document for a new file at the new path",
            |_, leases| {
                let key =
                    DocKey::new(WS, "main", derive_capture_object_id(WS, "main", TO)).unwrap();
                Some(leases.acquire(&key).unwrap())
            },
            text_move(FROM, TO, "alpha"),
            CaptureMoveRefusal::LiveSession,
        ),
    ];
    for Case {
        name: case,
        setup,
        input,
        refusal,
    } in cases
    {
        let fixture = Fixture::new();
        let leases = LeaseRegistry::new();
        let _held = setup(&fixture, &leases);
        let before = fixture.durable();
        let outcome = fixture
            .try_move(input, &leases, Arc::new(NoFaults))
            .unwrap_or_else(|error| panic!("{case}: {error:?}"));
        assert_eq!(outcome, CaptureMoveOutcome::NotPaired(refusal), "{case}");
        assert_eq!(
            fixture.durable(),
            before,
            "{case}: a refusal changes nothing"
        );
    }
}

/// A crash after the commit leaves the rename recorded. Capture tries again
/// on its next look, finds nothing at the old path, and its add and delete
/// record nothing more.
#[test]
fn a_move_that_crashed_after_its_commit_is_not_recorded_twice() {
    let fixture = Fixture::new();
    let faults = ScriptedFaults::crash_at(FaultPoint::StorageAfterCommitBeforeAck);
    let crashed = fixture.try_move(
        text_move(FROM, TO, "alpha"),
        &LeaseRegistry::new(),
        faults.clone(),
    );
    assert!(faults.fired());
    assert!(
        matches!(crashed, Err(RuntimeError::OperationCrashed)),
        "{crashed:?}"
    );
    assert_eq!(
        fixture.object(TO),
        fixture.read(|db| {
            db.query_row(
                "SELECT object_id FROM moments WHERE workspace_id=?1 AND operation='rename'",
                [WS],
                |row| row.get::<_, String>(0),
            )
            .unwrap()
        })
    );
    let committed = fixture.durable();

    assert_eq!(
        fixture.moved(text_move(FROM, TO, "alpha")),
        CaptureMoveOutcome::NotPaired(CaptureMoveRefusal::NoHead)
    );
    assert!(
        fixture.capture(TO, "alpha", 30),
        "the new path holds the head"
    );
    fixture.retire(FROM, 30);
    assert_eq!(fixture.durable(), committed);
}

/// A crash before the commit records nothing, and the next look records the
/// move.
#[test]
fn a_move_that_crashed_before_its_commit_is_recorded_on_the_next_look() {
    let fixture = Fixture::new();
    let before = fixture.durable();
    let faults = ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist);
    let crashed = fixture.try_move(
        text_move(FROM, TO, "alpha"),
        &LeaseRegistry::new(),
        faults.clone(),
    );
    assert!(faults.fired());
    assert!(
        matches!(crashed, Err(RuntimeError::OperationCrashed)),
        "{crashed:?}"
    );
    assert_eq!(fixture.durable(), before);

    assert!(matches!(
        fixture.moved(text_move(FROM, TO, "alpha")),
        CaptureMoveOutcome::Moved(_)
    ));
}

// In path order "(" comes before ".", so the access rules are not first by chance.
const FOLDER: [&str; 3] = ["notes/.dohc-access", "notes/(sub)/b.md", "notes/a.md"];

impl Fixture {
    /// The workspace has `notes`, which the disk stores as `Notes`. `None` on a
    /// disk that tells the two apart.
    fn with_folder() -> Option<Self> {
        let fixture = Fixture::new();
        let root = fixture.scratch.path();
        fixture.put(FROM, b"alpha");
        if !root.join("NOTES").is_dir() {
            return None;
        }
        fixture.put("notes/(sub)/b.md", b"beta");
        fixture.capture("notes/(sub)/b.md", "beta", 11);
        fixture.put("notes/.dohc-access", b"version: 1\n");
        fixture.capture("notes/.dohc-access", "version: 1\n", 12);
        // Its name only begins the same.
        fixture.capture("notes-old/c.md", "gamma", 13);
        std::fs::rename(root.join("notes"), root.join("Notes")).expect("rename the folder");
        Some(fixture)
    }

    fn follow_with(
        &self,
        folders: &[(&str, &str)],
        leases: &LeaseRegistry,
        faults: Arc<dyn FaultInjector>,
    ) -> Result<RespelledFoldersOutcome, RuntimeError> {
        let input = RespelledFolders {
            workspace_id: WS.to_owned(),
            folders: folders
                .iter()
                .map(|(history, disk_name)| RespelledFolder {
                    history: (*history).to_owned(),
                    disk_name: (*disk_name).to_owned(),
                })
                .collect(),
            correlation_id: "folder-1".to_owned(),
            author_json: None,
            now_ms: 20,
        };
        tokio::runtime::Runtime::new().expect("runtime").block_on(
            self.handle.follow_respelled_folders(
                input,
                self.scratch.path().to_path_buf(),
                leases.clone(),
                faults,
                Arc::new(ExistingRootGuard),
            ),
        )
    }

    fn follow(&self, folders: &[(&str, &str)]) -> RespelledFoldersOutcome {
        self.follow_with(folders, &LeaseRegistry::new(), Arc::new(NoFaults))
            .expect("follow the folder")
    }

    fn paths(&self) -> Vec<String> {
        self.read(|db| {
            db.prepare("SELECT path FROM path_aliases WHERE workspace_id=?1 ORDER BY path")
                .unwrap()
                .query_map([WS], |row| row.get(0))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap()
        })
    }
}

/// Everything in the folder goes along in one step, its access rules first, and
/// each file stays the file it is.
#[test]
fn a_folder_the_disk_respells_takes_all_its_files_along() {
    let Some(fixture) = Fixture::with_folder() else {
        return;
    };
    let root = fixture.scratch.path();
    std::fs::rename(root.join("Notes/(sub)"), root.join("Notes/(Sub)")).expect("rename inside it");
    // Edited since capture looked. The next look records that.
    fixture.put("Notes/a.md", b"alpha, edited");
    let objects = FOLDER.map(|path| fixture.object(path));
    let renamed = ["Notes/.dohc-access", "Notes/(Sub)/b.md", "Notes/a.md"];
    let files = FOLDER.into_iter().zip(renamed);
    assert_eq!(
        fixture.follow(&[("notes", "Notes"), ("notes/(sub)", "(Sub)")]),
        RespelledFoldersOutcome::Recorded(
            files
                .map(|(from, to)| (from.to_owned(), to.to_owned()))
                .collect()
        )
    );
    assert_eq!(renamed.map(|path| fixture.object(path)), objects);
    assert_eq!(
        fixture.paths(),
        [
            "Notes/(Sub)/b.md",
            "Notes/.dohc-access",
            "Notes/a.md",
            "notes-old/c.md"
        ]
    );
    let moments: Vec<String> = fixture.read(|db| {
        db.prepare(
            "SELECT m.path FROM moments m JOIN replication_log r \
               ON json_extract(r.payload_json,'$.momentId')=m.moment_id AND r.imported=0 \
             WHERE m.workspace_id=?1 AND m.operation='rename' \
               AND m.metadata_correlation_id='folder-1' ORDER BY r.origin_seq",
        )
        .unwrap()
        .query_map([WS], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
    });
    assert_eq!(
        moments, renamed,
        "one rename of each file is sent, in order"
    );
    assert_eq!(
        std::fs::read(root.join("Notes/a.md")).unwrap(),
        b"alpha, edited",
        "nothing is written to disk"
    );

    let after = fixture.durable();
    assert!(!fixture.capture("Notes/a.md", "alpha, edited", 30));
    assert_ne!(fixture.durable(), after, "the edit is recorded");
    // Asked again, as after a crash.
    let after = fixture.durable();
    assert_eq!(
        fixture.follow(&[("notes", "Notes")]),
        RespelledFoldersOutcome::Recorded(Vec::new())
    );
    assert_eq!(
        fixture.follow(&[("Notes", "notes")]),
        RespelledFoldersOutcome::Gone,
        "the disk no longer has that name"
    );
    assert_eq!(fixture.durable(), after);
}

/// One file that can't be renamed keeps the whole folder's name, so the folder
/// never has two.
#[test]
fn a_folder_with_a_file_that_must_wait_keeps_its_name() {
    let cases: [(&str, Setup, CaptureMoveRefusal); 9] = [
        (
            "an open document",
            |fixture, leases| {
                let key = DocKey::new(WS, "main", fixture.object("notes/(sub)/b.md")).unwrap();
                Some(leases.acquire(&key).unwrap())
            },
            CaptureMoveRefusal::LiveSession,
        ),
        (
            "a file already at a new path",
            |fixture, _| {
                fixture.capture("Notes/(sub)/b.md", "beta", 14);
                None
            },
            CaptureMoveRefusal::TargetTaken,
        ),
        (
            "a write waiting for a file",
            |fixture, _| {
                fixture.seed(
                    "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
                     preimage_present, target_generation, created_at_ms, workspace_id) \
                     VALUES ('job-waiting', 'notes/(sub)/b.md', ?2, 0, 99, 14, ?1)",
                    [WS, hex_sha256(b"beta").as_str()],
                );
                None
            },
            CaptureMoveRefusal::Pending,
        ),
        (
            "an open conflict",
            |fixture, _| {
                fixture.seed(
                    "INSERT INTO conflicts (workspace_id, conflict_id, path, \
                     target_version_id, source_version_id, created_at_ms, updated_at_ms, \
                     status, chosen_from, metadata_origin, base_exists, base_path, \
                     current_exists, current_path, incoming_exists, incoming_path) \
                     VALUES (?1, 'conflict-1', ?2, 'main', 'draft', 12, 12, 'open', \
                     'current', 'merge', 0, ?2, 0, ?2, 1, ?2)",
                    [WS, "notes/(sub)/b.md"],
                );
                None
            },
            CaptureMoveRefusal::Conflict,
        ),
        (
            "a change from another device not on disk yet",
            |fixture, _| {
                fixture.seed(
                    "UPDATE snapshots SET metadata_origin='sync' \
                     WHERE workspace_id=?1 AND path='notes/(sub)/b.md'",
                    [WS],
                );
                fixture.put("Notes/(sub)/b.md", b"older");
                None
            },
            CaptureMoveRefusal::ContentChanged,
        ),
        (
            "such a change with no file on disk",
            |fixture, _| {
                fixture.seed(
                    "UPDATE snapshots SET metadata_origin='sync' \
                     WHERE workspace_id=?1 AND path='notes/(sub)/b.md'",
                    [WS],
                );
                std::fs::remove_file(fixture.scratch.path().join("Notes/(sub)/b.md")).unwrap();
                None
            },
            CaptureMoveRefusal::ContentChanged,
        ),
        (
            "a live page",
            |fixture, _| {
                fixture.seed(
                    "INSERT INTO ydoc_owner_bindings (workspace_id, main_version_id, \
                     object_id, lineage_claim_id, binding_json, relay_database_namespace, \
                     binding_revision, accepted_cursor, native_head_sequence, \
                     checkpoint_digest, max_pending_bytes, max_pending_age_ms) \
                     VALUES (?1, 'main', ?2, ?3, '{}', 'relay', 1, 0, 0, ?3, 1, 1)",
                    [
                        WS,
                        fixture.object("notes/(sub)/b.md").as_str(),
                        hex_sha256(b"claim").as_str(),
                    ],
                );
                None
            },
            CaptureMoveRefusal::LivePage,
        ),
        (
            "a file dohc wrote that has grown too large to record",
            |fixture, _| {
                fixture.seed(
                    "UPDATE snapshots SET metadata_origin='api' \
                     WHERE workspace_id=?1 AND path='notes/(sub)/b.md'",
                    [WS],
                );
                std::fs::File::create(fixture.scratch.path().join("Notes/(sub)/b.md"))
                    .and_then(|file| file.set_len(MAX_CAPTURE_TEXT_BYTES + 1))
                    .unwrap();
                None
            },
            CaptureMoveRefusal::NotTrackable,
        ),
        (
            "a rule for files in the folder",
            |fixture, _| {
                fixture.put(
                    ".dohc/files.toml",
                    b"[[rule]]\npath = \"notes/*.md\"\nsearchable = false\n",
                );
                None
            },
            CaptureMoveRefusal::NotTrackable,
        ),
    ];
    for (case, setup, refusal) in cases {
        let Some(fixture) = Fixture::with_folder() else {
            return;
        };
        let leases = LeaseRegistry::new();
        let _held = setup(&fixture, &leases);
        let before = fixture.durable();
        let outcome = fixture
            .follow_with(&[("notes", "Notes")], &leases, Arc::new(NoFaults))
            .unwrap_or_else(|error| panic!("{case}: {error:?}"));
        assert_eq!(outcome, RespelledFoldersOutcome::Refused(refusal), "{case}");
        assert_eq!(
            fixture.durable(),
            before,
            "{case}: a refusal changes nothing"
        );
    }
}

/// A file another device sent counts once the disk has its bytes, whatever job
/// put them there.
#[test]
fn a_folder_with_a_file_from_another_device_is_renamed_once_the_disk_has_it() {
    let Some(fixture) = Fixture::with_folder() else {
        return;
    };
    fixture.seed(
        "UPDATE snapshots SET metadata_origin='sync' WHERE workspace_id=?1",
        [WS],
    );
    let outcome = fixture.follow(&[("notes", "Notes")]);
    assert!(
        matches!(&outcome, RespelledFoldersOutcome::Recorded(files) if files.len() == 3),
        "{outcome:?}"
    );
}

/// A crash leaves the folder under its old name or its new one, never both.
#[test]
fn a_folder_rename_that_crashed_is_whole_or_not_there() {
    for (point, recorded) in [
        (FaultPoint::StorageBeforePersist, false),
        (FaultPoint::StorageAfterCommitBeforeAck, true),
    ] {
        let Some(fixture) = Fixture::with_folder() else {
            return;
        };
        let before = fixture.durable();
        let faults = ScriptedFaults::crash_at(point);
        let folders = [("notes", "Notes")];
        let crashed = fixture.follow_with(&folders, &LeaseRegistry::new(), faults.clone());
        assert!(faults.fired());
        assert!(
            matches!(crashed, Err(RuntimeError::OperationCrashed)),
            "{crashed:?}"
        );
        if !recorded {
            assert_eq!(fixture.durable(), before);
        }
        let outcome = fixture.follow(&folders);
        let left = if recorded { 0 } else { 3 };
        assert!(
            matches!(&outcome, RespelledFoldersOutcome::Recorded(files) if files.len() == left),
            "{outcome:?}"
        );
        assert_eq!(
            fixture.paths(),
            [
                "Notes/(sub)/b.md",
                "Notes/.dohc-access",
                "Notes/a.md",
                "notes-old/c.md"
            ]
        );
    }
}
