use dohc_engine_domain::{
    CaptureIngestBinary, DeleteTextFile, RenameTextFile, RollbackTextFileMutation, WriteBinary,
    binary_rename_delete_job_id, binary_rename_write_job_id, binary_rollback_job_identity,
};
use dohc_engine_files::{
    CaptureOp, ManifestEntry, ReconcileController, ReconcileRun, ScanBounds, ScanGeneration,
    ScanManifest, Scanner,
};
use dohc_engine_runtime::{
    CancellationToken, NoFaults, PostCommitMaterializeOutcome, RuntimeError, SelfWriteRecorder,
    WorkspaceSupervisor,
};
use dohc_engine_storage::FaultPoint;
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::sync::{Arc, Mutex};

const WORKSPACE: &str = "ws-binary-rollback-disk";
const BYTES: &[u8] = &[0, 1, 2, 3, 0xff];
const UPDATED_BYTES: &[u8] = &[9, 8, 7, 6, 0xfe];

fn binary_write(path: &str, moment_id: &str) -> WriteBinary {
    binary_write_for("main", path, moment_id, BYTES)
}

fn binary_write_for(version_id: &str, path: &str, moment_id: &str, bytes: &[u8]) -> WriteBinary {
    WriteBinary {
        workspace_id: WORKSPACE.to_owned(),
        version_id: version_id.to_owned(),
        object_id: format!("object-{moment_id}"),
        path: path.to_owned(),
        bytes: bytes.to_vec(),
        moment_id: moment_id.to_owned(),
        metadata_origin: "api".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 10,
        request_id: None,
    }
}

fn rollback(version_id: &str, path: &str, moment_id: &str) -> RollbackTextFileMutation {
    RollbackTextFileMutation {
        workspace_id: WORKSPACE.to_owned(),
        version_id: version_id.to_owned(),
        path: path.to_owned(),
        mutation_moment_id: moment_id.to_owned(),
        request_id: None,
        metadata_origin: "restore".to_owned(),
        author_json: None,
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn conflicted_rename_rollback_terminates_delete_and_capture_sees_survivor() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("open actor").actor;

    actor
        .versioned_binary_write(
            binary_write("conflict-old.bin", "conflict-rename-seed"),
            scratch.path().to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("binary seed");
    actor
        .versioned_text_rename(
            RenameTextFile {
                workspace_id: WORKSPACE.to_owned(),
                version_id: "main".to_owned(),
                from_path: "conflict-old.bin".to_owned(),
                to_path: "conflict-new.bin".to_owned(),
                moment_id: "conflicted-rollback".to_owned(),
                request_id: None,
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 20,
            },
            scratch.path().to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("completed rename");
    std::fs::write(scratch.path().join("conflict-old.bin"), UPDATED_BYTES)
        .expect("external occupant at rollback destination");

    let rolled_back = actor
        .versioned_text_rollback(
            rollback("main", "conflict-new.bin", "conflicted-rollback"),
            scratch.path().to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("rollback commits despite disk conflict");
    assert!(!rolled_back.materialized);
    assert_eq!(
        rolled_back.materialize_outcome,
        PostCommitMaterializeOutcome::Conflict
    );
    assert_eq!(
        std::fs::read(scratch.path().join("conflict-old.bin")).expect("external occupant"),
        UPDATED_BYTES
    );
    assert_eq!(
        std::fs::read(scratch.path().join("conflict-new.bin")).expect("surviving renamed file"),
        BYTES
    );

    let rollback_identity = binary_rollback_job_identity(WORKSPACE, "main", "conflicted-rollback");
    let write_job_id = binary_rename_write_job_id(&rollback_identity);
    let delete_job_id = binary_rename_delete_job_id(&rollback_identity);
    let connection = rusqlite::Connection::open(&db).expect("read rollback jobs");
    let (write_status, delete_status): (String, String) = connection
        .query_row(
            "SELECT write.status, delete_job.status \
             FROM materialization_jobs write, materialization_jobs delete_job \
             WHERE write.job_id = ?1 AND delete_job.job_id = ?2",
            rusqlite::params![write_job_id, delete_job_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .expect("paired rollback statuses");
    assert_eq!(write_status, "conflict");
    assert_eq!(
        delete_status, "conflict",
        "the delete half must be terminal when its prerequisite conflicts"
    );
    drop(connection);

    let seed = actor
        .capture_manifest_seed(WORKSPACE.to_owned(), "main".to_owned())
        .await
        .expect("capture seed");
    assert!(
        !seed.iter().any(|entry| entry.path == "conflict-new.bin"),
        "a terminal rollback delete must not seed the surviving renamed path"
    );
    let manifest = ScanManifest::from_entries(seed.into_iter().map(|entry| {
        (
            entry.path,
            ManifestEntry {
                size: entry.size,
                sha256: entry.sha256,
                mtime_ms: 0,
                file_identity: None,
            },
        )
    }));
    let mut capture = ReconcileController::rehydrated(manifest, ScanGeneration::default());
    let scanner = Scanner::new(ScanBounds::default()).expect("scanner");
    let plan = match capture
        .reconcile(&scanner, scratch.path(), &CancellationToken::new())
        .expect("capture surviving file")
    {
        ReconcileRun::Completed(plan) => *plan,
        other => panic!("unexpected capture run: {other:?}"),
    };
    assert!(plan.ops.iter().any(|op| matches!(
        op,
        CaptureOp::Ingest { path, .. } if path == "conflict-new.bin"
    )));
    actor
        .capture_ingest_binary(
            CaptureIngestBinary {
                workspace_id: WORKSPACE.to_owned(),
                version_id: "main".to_owned(),
                path: "conflict-new.bin".to_owned(),
                bytes: BYTES.to_vec(),
                metadata_origin: "capture".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 30,
                request_id: None,
                claim_foreign_head: false,
                track_large: false,
            },
            dohc_engine_collab::LeaseRegistry::new(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("capture surviving renamed file");
    assert_eq!(
        actor
            .read_binary(
                WORKSPACE.to_owned(),
                "main".to_owned(),
                "conflict-new.bin".to_owned(),
            )
            .await
            .expect("read captured survivor")
            .expect("survivor head")
            .bytes,
        BYTES
    );
    supervisor.close(&db).expect("close actor");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rollback_replay_cannot_delete_another_workspaces_file() {
    const WORKSPACE_A: &str = "ws-rollback-owner";
    const WORKSPACE_B: &str = "ws-replay-root";

    let database = ScratchDir::new().expect("database scratch");
    let root_a = ScratchDir::new().expect("workspace A root");
    let root_b = ScratchDir::new().expect("workspace B root");
    let db = engine_db_path(&database).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("open actor").actor;
    for workspace_id in [WORKSPACE_A, WORKSPACE_B] {
        actor
            .ensure_main_version(
                workspace_id.to_owned(),
                1,
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .expect("main version");
    }

    actor
        .versioned_binary_write(
            WriteBinary {
                workspace_id: WORKSPACE_A.to_owned(),
                version_id: "main".to_owned(),
                object_id: "workspace-a-object".to_owned(),
                path: "shared.bin".to_owned(),
                bytes: BYTES.to_vec(),
                moment_id: "workspace-a-write".to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 10,
                request_id: None,
            },
            root_a.path().to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("workspace A write");
    let faults = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterJobCommit);
    actor
        .versioned_text_rollback(
            RollbackTextFileMutation {
                workspace_id: WORKSPACE_A.to_owned(),
                version_id: "main".to_owned(),
                path: "shared.bin".to_owned(),
                mutation_moment_id: "workspace-a-write".to_owned(),
                request_id: None,
                metadata_origin: "restore".to_owned(),
                author_json: None,
            },
            root_a.path().to_path_buf(),
            Arc::new(()),
            faults.clone(),
            CancellationToken::new(),
        )
        .await
        .expect("committed workspace A rollback");
    assert!(faults.fired());
    assert_eq!(
        std::fs::read(root_a.path().join("shared.bin")).expect("pending A delete"),
        BYTES
    );

    std::fs::write(root_b.path().join("shared.bin"), UPDATED_BYTES).expect("workspace B file");
    actor
        .materialize_replay_pending_for_fence(
            root_b.path().to_path_buf(),
            WORKSPACE_B.to_owned(),
            Arc::new(()),
            20,
        )
        .await
        .expect("workspace B replay");
    assert_eq!(
        std::fs::read(root_b.path().join("shared.bin")).expect("workspace B file survives"),
        UPDATED_BYTES
    );

    let connection = rusqlite::Connection::open(&db).expect("read pending A restore");
    let restore_job_id = binary_rollback_job_identity(WORKSPACE_A, "main", "workspace-a-write");
    let status: String = connection
        .query_row(
            "SELECT status FROM materialization_jobs WHERE job_id = ?1",
            [restore_job_id],
            |row| row.get(0),
        )
        .expect("workspace A restore job");
    assert_eq!(status, "pending");
    drop(connection);
    supervisor.close(&db).expect("close actor");
}

/// The files dohc told capture it wrote, each with its hash.
#[derive(Default)]
struct Noted(Mutex<Vec<(String, String)>>);

impl SelfWriteRecorder for Noted {
    fn record(&self, _: &str, path: &str, sha256: &str) {
        let note = (path.to_owned(), sha256.to_owned());
        self.0.lock().expect("noted").push(note);
    }
    fn retract(&self, _: &str, path: &str, sha256: &str) {
        let mut noted = self.0.lock().expect("noted");
        noted.retain(|(p, sha)| p != path || sha != sha256);
    }
    fn forget(&self, _: &str, _: &str) {}
}

/// Another program saves `changed` while a rename waits to reach the disk. How
/// many of the rename's two jobs then fail, and what capture was told.
async fn waiting_rename_meets(changed: &str) -> (usize, Vec<(String, String)>) {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("open actor").actor;
    actor
        .versioned_binary_write(
            binary_write("old.bin", "waiting-rename-seed"),
            scratch.path().to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("binary seed");
    let faults = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterJobCommit);
    actor
        .versioned_text_rename(
            RenameTextFile {
                workspace_id: WORKSPACE.to_owned(),
                version_id: "main".to_owned(),
                from_path: "old.bin".to_owned(),
                to_path: "new.bin".to_owned(),
                moment_id: "waiting-rename".to_owned(),
                request_id: None,
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 20,
            },
            scratch.path().to_path_buf(),
            Arc::new(()),
            faults.clone(),
            CancellationToken::new(),
        )
        .await
        .expect("committed rename with waiting jobs");
    assert!(faults.fired());
    std::fs::write(scratch.path().join(changed), UPDATED_BYTES).expect("another file");

    let noted = Arc::new(Noted::default());
    let replay = actor
        .materialize_replay_pending_for_fence(
            scratch.path().to_path_buf(),
            WORKSPACE.to_owned(),
            noted.clone(),
            30,
        )
        .await;
    let Err(RuntimeError::ActiveVersionMaterializationIncomplete { failed_jobs }) = replay else {
        panic!("{replay:?}");
    };
    for path in ["old.bin", "new.bin"] {
        let expected = if path == changed {
            UPDATED_BYTES
        } else {
            BYTES
        };
        assert_eq!(
            std::fs::read(scratch.path().join(path)).expect(path),
            expected
        );
    }
    supervisor.close(&db).expect("close actor");
    let noted = noted.0.lock().expect("noted").clone();
    (failed_jobs, noted)
}

/// Either file changing stops the old one's delete. That file stays, and
/// capture gets a hash no file has for it, so it looks at the file again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_a_waiting_rename_left_behind_is_looked_at_again() {
    let left = ("old.bin".to_owned(), String::new());
    for (changed, jobs) in [("new.bin", 2), ("old.bin", 1)] {
        let (failed, noted) = waiting_rename_meets(changed).await;
        assert_eq!((failed, noted.last()), (jobs, Some(&left)), "{changed}");
    }
}

/// The same for a delete that runs as soon as it is saved.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_changed_file_a_delete_left_is_looked_at_again() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("open actor").actor;
    actor
        .versioned_binary_write(
            binary_write("old.bin", "delete-seed"),
            scratch.path().to_path_buf(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("binary seed");
    std::fs::write(scratch.path().join("old.bin"), UPDATED_BYTES).expect("another program");
    let noted = Arc::new(Noted::default());
    actor
        .versioned_text_delete(
            DeleteTextFile {
                workspace_id: WORKSPACE.to_owned(),
                version_id: "main".to_owned(),
                path: "old.bin".to_owned(),
                moment_id: "delete".to_owned(),
                request_id: None,
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 20,
            },
            scratch.path().to_path_buf(),
            noted.clone(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .expect("committed delete");
    let kept = std::fs::read(scratch.path().join("old.bin")).expect("kept");
    assert_eq!(kept, UPDATED_BYTES);
    assert_eq!(
        *noted.0.lock().expect("noted"),
        [("old.bin".to_owned(), String::new())]
    );
    supervisor.close(&db).expect("close actor");
}
