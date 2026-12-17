use dohc_engine_crypto::{SecretDataKey, create_key_file};
use dohc_engine_domain::{
    CreateNamedVersion, DomainError, SecretDelete, SecretWrite, VersionedTextStore,
};
use dohc_engine_files::{
    DurabilityPolicy, JobOutcome, MaterializeOptions, StdBackoff, StdReplacer,
    materialize_secret_one,
};
use dohc_engine_runtime::{
    ActorHandle, CancellationToken, NoFaults, RuntimeError, SecretWriteDisk, WorkspaceSupervisor,
};
use dohc_engine_storage::{EngineStore, FaultPoint, JobStatus};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const WS: &str = "secret-queued-jobs";

struct Workspace {
    root: ScratchDir,
    db: PathBuf,
    key: SecretDataKey,
    supervisor: WorkspaceSupervisor,
}

impl Workspace {
    fn new() -> Self {
        Self::in_root(ScratchDir::new().unwrap())
    }

    fn in_root(root: ScratchDir) -> Self {
        let db = engine_db_path(&root).unwrap();
        let key = create_key_file(&root.join(".dohc/engine")).unwrap();
        let mut store = EngineStore::open(&db, 1).unwrap();
        VersionedTextStore::new(&mut store)
            .ensure_main_version(WS, "main", 1, &NoFaults)
            .unwrap();
        Workspace {
            root,
            db,
            key,
            supervisor: WorkspaceSupervisor::new(),
        }
    }

    fn open(&self, now_ms: i64) -> ActorHandle {
        self.supervisor.open(&self.db, now_ms).unwrap().actor
    }

    fn close(&self) {
        self.supervisor.close(&self.db).unwrap();
    }

    fn fork(&self, version: &str) {
        self.fork_from(version, "main");
    }

    fn fork_from(&self, version: &str, from: &str) {
        VersionedTextStore::new(&mut EngineStore::open(&self.db, 2).unwrap())
            .create_named_version(
                &CreateNamedVersion {
                    workspace_id: WS.into(),
                    new_version_id: version.into(),
                    name: version.into(),
                    from_version_id: from.into(),
                    now_ms: 2,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
    }

    async fn write(
        &self,
        actor: &ActorHandle,
        version: &str,
        path: &str,
        text: &str,
        moment: &str,
        disk: SecretWriteDisk,
    ) -> Result<bool, RuntimeError> {
        actor
            .write_secret_file(
                SecretWrite {
                    workspace_id: WS.into(),
                    version_id: version.into(),
                    path: path.into(),
                    text: text.into(),
                    moment_id: moment.into(),
                    metadata_origin: "api".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    now_ms: 3,
                },
                disk,
                self.key.clone(),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .map(|result| result.changed)
    }

    fn queue(&self) -> SecretWriteDisk {
        SecretWriteDisk::Queue {
            root_dir: self.root.path().into(),
        }
    }

    async fn delete(
        &self,
        actor: &ActorHandle,
        version: &str,
        path: &str,
        moment: &str,
    ) -> Result<(), RuntimeError> {
        actor
            .delete_secret_file(
                self.root.path().into(),
                SecretDelete {
                    workspace_id: WS.into(),
                    version_id: version.into(),
                    path: path.into(),
                    moment_id: moment.into(),
                    metadata_origin: "api".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    now_ms: 3,
                },
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .map(|moment| assert!(moment.is_some()))
    }

    async fn apply(
        &self,
        actor: &ActorHandle,
        path: &str,
        from: &str,
        to: &str,
        moment: &str,
    ) -> Result<(), RuntimeError> {
        actor
            .apply_secret_file(
                self.root.path().into(),
                WS.into(),
                path.into(),
                from.into(),
                to.into(),
                moment.into(),
                "api".into(),
                None,
                None,
                3,
                self.key.clone(),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .map(|result| assert!(result.changed))
    }

    async fn replay(&self, actor: &ActorHandle) {
        actor
            .materialize_replay_pending(self.root.path().into(), WS.into(), 5)
            .await
            .unwrap();
    }

    fn job(&self, moment: &str) -> dohc_engine_storage::MaterializationJob {
        EngineStore::open(&self.db, 6)
            .unwrap()
            .load_materialization_job(&format!("secret-mat_{moment}"))
            .unwrap()
            .unwrap_or_else(|| panic!("no job for {moment}"))
    }

    fn file(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(self.root.join(path)).ok()
    }

    fn names(&self) -> Vec<String> {
        let mut names: Vec<_> = std::fs::read_dir(&self.root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name != ".dohc")
            .collect();
        names.sort();
        names
    }

    fn recorded(&self) -> usize {
        let store = EngineStore::open(&self.db, 6).unwrap();
        store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT (SELECT count(*) FROM secret_moments) + \
                     (SELECT count(*) FROM materialization_jobs WHERE job_id GLOB 'secret-mat_*')",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .map_err(dohc_engine_storage::StorageError::corrupt_public)
            })
            .unwrap() as usize
    }
}

fn refused(result: Result<impl std::fmt::Debug, RuntimeError>) {
    assert!(
        matches!(
            result,
            Err(RuntimeError::Domain(DomainError::InvalidPath { .. }))
        ),
        "{result:?}"
    );
}

#[tokio::test]
async fn a_skipped_older_write_removes_the_temp_its_crash_left() {
    let workspace = Workspace::new();
    let actor = workspace.open(2);
    workspace
        .write(
            &actor,
            "main",
            ".env",
            "VALUE=first\n",
            "first",
            workspace.queue(),
        )
        .await
        .unwrap();
    workspace.close();
    {
        let store = EngineStore::open(&workspace.db, 3).unwrap();
        let crash = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterFlushBeforeRename);
        let outcome = materialize_secret_one(
            &store,
            workspace.root.path(),
            &workspace.job("first"),
            b"VALUE=first\n",
            &MaterializeOptions {
                policy: DurabilityPolicy::per_os(),
                replacer: &StdReplacer,
                backoff: &StdBackoff,
                now_ms: 3,
                faults: crash.as_ref(),
                holds: None,
            },
        )
        .unwrap();
        assert!(matches!(outcome, JobOutcome::Crashed(_)), "{outcome:?}");
    }
    let names = workspace.names();
    assert!(
        names.len() == 1 && names[0].starts_with(".dohc-write-"),
        "{names:?}"
    );

    let actor = workspace.open(4);
    workspace
        .write(
            &actor,
            "main",
            ".env",
            "VALUE=second\n",
            "second",
            workspace.queue(),
        )
        .await
        .unwrap();
    workspace.replay(&actor).await;
    workspace.close();

    assert_eq!(workspace.names(), [".env"]);
    assert_eq!(workspace.file(".env").as_deref(), Some("VALUE=second\n"));
    assert_eq!(workspace.job("first").status, JobStatus::Complete);
    assert_eq!(workspace.job("second").status, JobStatus::Complete);
}

#[tokio::test]
async fn a_refused_write_records_nothing() {
    let workspace = Workspace::new();
    std::fs::write(workspace.root.join(".env"), [0xff, 0xfe, b'\n']).unwrap();
    let actor = workspace.open(2);

    refused(
        workspace
            .write(
                &actor,
                "main",
                ".env",
                "VALUE=new\n",
                "new",
                workspace.queue(),
            )
            .await,
    );
    workspace.close();

    assert_eq!(workspace.recorded(), 0);
    assert_eq!(
        std::fs::read(workspace.root.join(".env")).unwrap(),
        [0xff, 0xfe, b'\n']
    );
}

async fn fence_settles_a_conflict(delete: bool) {
    let workspace = Workspace::new();
    let actor = workspace.open(2);
    if delete {
        std::fs::write(workspace.root.join(".env"), "VALUE=first\n").unwrap();
        workspace
            .write(
                &actor,
                "main",
                ".env",
                "VALUE=first\n",
                "first",
                SecretWriteDisk::AlreadyOnDisk,
            )
            .await
            .unwrap();
        workspace
            .delete(&actor, "main", ".env", "queued")
            .await
            .unwrap();
    } else {
        workspace
            .write(
                &actor,
                "main",
                ".env",
                "VALUE=queued\n",
                "queued",
                workspace.queue(),
            )
            .await
            .unwrap();
    }
    std::fs::write(workspace.root.join(".env"), "VALUE=edited\n").unwrap();

    actor
        .materialize_replay_pending_for_fence(
            workspace.root.path().into(),
            WS.into(),
            Arc::new(()),
            4,
        )
        .await
        .unwrap();
    workspace.close();

    assert_eq!(workspace.file(".env").as_deref(), Some("VALUE=edited\n"));
    assert_eq!(workspace.names(), [".env"]);
    assert_eq!(workspace.job("queued").status, JobStatus::Conflict);
}

#[tokio::test]
async fn a_fence_settles_a_protected_write_over_a_newer_edit() {
    fence_settles_a_conflict(false).await;
}

fn ignores_case(root: &Path) -> bool {
    std::fs::write(root.join("probe.md"), "probe").unwrap();
    let ignores_case = std::fs::metadata(root.join("PROBE.md")).is_ok();
    std::fs::remove_file(root.join("probe.md")).unwrap();
    ignores_case
}
