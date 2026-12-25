//! A pulled file that this computer's folder can't hold: the rest of the page
//! arrives, and nothing here ever records that file as deleted or edited.
use dohc_engine_collab::{ContentKind, LeaseRegistry, Regime, Ydoc};
use dohc_engine_domain::{
    CaptureIngest, CaptureRetire, ChangeActorKind, ChangeAttribution, CreateNamedVersion,
    DeleteTextFile, ListMomentsQuery, RenameTextFile, RollbackTextFileMutation, WriteBinary,
    WriteText, write_text_in_tx,
};
use dohc_engine_runtime::{
    ActiveVersionSwitch, ActorHandle, CancellationToken, NoFaults, RollbackExecutionResult,
    RuntimeError, VersionSwitch, WorkspaceSupervisor, YdocOpenState, YdocSettleOutcome,
};
use dohc_engine_storage::{EngineStore, FaultAction, FaultInjector, FaultPoint};
use dohc_engine_sync::MomentMaterializationChange;
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::{path::PathBuf, sync::Arc};

const WS: &str = "set-aside";
const PICTURE: &[u8] = &[0, 1, 2, 0xff];
const RULES: &str = "[[rule]]\npath = \"renders/**\"\ntracked = false\n";

/// Too long for a name on every system.
fn long_name() -> String {
    format!("{}.md", "n".repeat(300))
}

struct Home {
    scratch: ScratchDir,
    db: PathBuf,
    supervisor: WorkspaceSupervisor,
    actor: ActorHandle,
}

impl Drop for Home {
    fn drop(&mut self) {
        let _ = self.supervisor.close(&self.db);
    }
}

impl Home {
    /// A folder whose rules leave out `renders/`.
    async fn new() -> Self {
        let scratch = ScratchDir::new().unwrap();
        std::fs::create_dir_all(scratch.path().join(".dohc")).unwrap();
        std::fs::write(scratch.path().join(".dohc/files.toml"), RULES).unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let supervisor = WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).unwrap().actor;
        actor
            .ensure_main_version(WS.into(), 1, Arc::new(NoFaults), CancellationToken::new())
            .await
            .unwrap();
        Home {
            scratch,
            db,
            supervisor,
            actor,
        }
    }

    fn disk(&self, path: &str) -> PathBuf {
        self.scratch.path().join(path)
    }

    fn on_disk(&self, path: &str) -> Option<String> {
        std::fs::read_to_string(self.disk(path)).ok()
    }

    fn allow_everything(&self) {
        std::fs::remove_file(self.disk(".dohc/files.toml")).unwrap();
    }

    /// Record what another computer wrote, as applying a page does.
    async fn receive(&self, version: &str, path: &str, origin: &str) {
        self.actor
            .versioned_text_write(
                written_elsewhere(version, path, origin),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }

    /// Record a protected file whose name the folder can't hold.
    async fn write_protected(&self, path: &str) {
        self.change_protected(path, "KEY=one", "first").await;
    }

    async fn change_protected(&self, path: &str, text: &str, moment: &str) {
        let key = dohc_engine_crypto::create_key_file(&self.disk(".dohc/engine")).unwrap();
        self.actor
            .write_secret_file(
                dohc_engine_domain::SecretWrite {
                    workspace_id: WS.into(),
                    version_id: "main".into(),
                    path: path.into(),
                    text: text.into(),
                    moment_id: moment.into(),
                    metadata_origin: "api".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    now_ms: 40,
                },
                dohc_engine_runtime::SecretWriteDisk::Queue {
                    root_dir: self.scratch.path().into(),
                },
                key,
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }

    async fn delete_protected(&self, version: &str, path: &str) {
        self.actor
            .delete_secret_file(
                self.scratch.path().into(),
                dohc_engine_domain::SecretDelete {
                    workspace_id: WS.into(),
                    version_id: version.into(),
                    path: path.into(),
                    moment_id: format!("gone-{version}"),
                    metadata_origin: "api".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    now_ms: 41,
                },
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }

    /// Write a picture here, in the folder too when `version` is shown.
    async fn add_picture(&self, version: &str, path: &str, moment: &str) {
        self.actor
            .versioned_binary_write(
                WriteBinary {
                    workspace_id: WS.into(),
                    version_id: version.into(),
                    object_id: format!("object-{moment}"),
                    path: path.into(),
                    bytes: PICTURE.into(),
                    moment_id: moment.into(),
                    metadata_origin: "api".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 45,
                    request_id: None,
                },
                self.scratch.path().into(),
                Arc::new(()),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }

    /// Move a file of `main`, in the folder too.
    async fn move_file(&self, from: &str, to: &str, moment: &str) {
        self.actor
            .versioned_text_rename(
                RenameTextFile {
                    workspace_id: WS.into(),
                    version_id: "main".into(),
                    from_path: from.into(),
                    to_path: to.into(),
                    moment_id: moment.into(),
                    request_id: None,
                    metadata_origin: "api".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 45,
                },
                self.scratch.path().into(),
                Arc::new(()),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }

    /// Undo the change `moment` made at `path`.
    async fn undo(
        &self,
        version: &str,
        path: &str,
        moment: &str,
        faults: Arc<dyn FaultInjector>,
    ) -> RollbackExecutionResult {
        self.actor
            .versioned_text_rollback(
                RollbackTextFileMutation {
                    workspace_id: WS.into(),
                    version_id: version.into(),
                    path: path.into(),
                    mutation_moment_id: moment.into(),
                    request_id: Some(format!("undo-{moment}")),
                    metadata_origin: "api".into(),
                    author_json: None,
                },
                self.scratch.path().into(),
                Arc::new(()),
                faults,
                CancellationToken::new(),
            )
            .await
            .unwrap()
    }

    /// Change the store as only another program could, with dohc closed.
    fn edit_store(&mut self, edit: impl FnOnce(&rusqlite::Transaction<'_>)) {
        self.supervisor.close(&self.db).unwrap();
        EngineStore::open(&self.db, 20)
            .unwrap()
            .write_with(&NoFaults, |tx| {
                edit(tx);
                Ok::<_, dohc_engine_storage::StorageError>(())
            })
            .unwrap();
        self.actor = self.supervisor.open(&self.db, 21).unwrap().actor;
    }

    /// The paths with a queued write.
    fn queued(&mut self) -> Vec<String> {
        let mut paths = Vec::new();
        self.edit_store(|tx| {
            paths = tx
                .prepare(
                    "SELECT target_path FROM materialization_jobs \
                     WHERE status = 'pending' ORDER BY target_path",
                )
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
        });
        paths
    }

    async fn replay(&self) {
        self.actor
            .materialize_replay_pending(self.scratch.path().into(), WS.into(), 22)
            .await
            .unwrap();
    }

    /// Write a pulled page of `paths` to the folder.
    async fn page(&self, paths: &[&str]) {
        let changes: Vec<_> = paths.iter().map(|path| (*path, "write")).collect();
        self.page_of(&changes).await;
    }

    async fn page_of(&self, changes: &[(&str, &'static str)]) {
        self.try_page_of(changes).await.expect("the page finishes");
    }

    async fn try_page_of(
        &self,
        changes: &[(&str, &'static str)],
    ) -> Result<(), dohc_engine_runtime::RuntimeError> {
        let changes = changes
            .iter()
            .map(|(path, operation)| MomentMaterializationChange {
                version_id: "main".into(),
                path: (*path).into(),
                operation,
                content_kind: "text",
            })
            .collect();
        self.actor
            .materialize_relay_page(
                WS.into(),
                self.scratch.path().into(),
                changes,
                Arc::new(()),
                30,
                CancellationToken::new(),
            )
            .await
    }

    /// Record that another computer deleted `path`, as applying a page does:
    /// this folder is not touched yet.
    async fn receive_deletion(&self, path: &str) {
        let elsewhere = ScratchDir::new().unwrap();
        self.actor
            .versioned_text_delete(
                DeleteTextFile {
                    workspace_id: WS.into(),
                    version_id: "main".into(),
                    path: path.into(),
                    moment_id: format!("deleted-{path}"),
                    request_id: None,
                    metadata_origin: "sync".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 15,
                },
                elsewhere.path().into(),
                Arc::new(()),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }

    /// Tell History what a look at the folder found at `path`.
    async fn find(&self, path: &str, text: &str) -> bool {
        self.actor
            .capture_ingest(
                CaptureIngest {
                    workspace_id: WS.into(),
                    version_id: "main".into(),
                    path: path.into(),
                    text: text.into(),
                    metadata_origin: "capture".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 40,
                    request_id: None,
                    claim_foreign_head: true,
                },
                LeaseRegistry::new(),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .is_ok()
    }

    async fn named_version(&self, version: &str) {
        self.actor
            .create_named_version(
                CreateNamedVersion {
                    workspace_id: WS.into(),
                    new_version_id: version.into(),
                    name: version.into(),
                    from_version_id: "main".into(),
                    now_ms: 20,
                    request_id: None,
                },
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }

    async fn set_aside(&self) -> Vec<(&'static str, Vec<String>)> {
        self.actor
            .set_aside_files(WS.into(), self.scratch.path().into())
            .await
            .unwrap()
            .into_iter()
            .map(|group| {
                assert_eq!(group.count, group.paths.len());
                (group.reason, group.paths)
            })
            .collect()
    }

    /// Tell History that `path` is gone from the folder, as a look at the
    /// whole folder would, and that the rules leave it out.
    async fn find_missing(&self, version: &str, path: &str) {
        for allow_ydoc_origin in [true, false] {
            let input = CaptureRetire {
                workspace_id: WS.into(),
                version_id: version.into(),
                path: path.into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 50,
                request_id: None,
                only_if_text_head: false,
                only_if_capture_origin: true,
                allow_ydoc_origin,
            };
            let (actor, root) = (self.actor.clone(), self.scratch.path().to_path_buf());
            // Anything in its place, or a name the disk can't look up, keeps it
            // from counting as gone.
            let gone = self
                .scratch
                .path()
                .join(path)
                .symlink_metadata()
                .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound);
            // The blocking calls refuse a thread of the runtime.
            let result = std::thread::spawn(move || {
                actor.capture_retire_materialized_blocking_guarded(
                    input,
                    root,
                    allow_ydoc_origin,
                    None,
                    Arc::new(()),
                    LeaseRegistry::new(),
                    Arc::new(NoFaults),
                    Arc::new(dohc_engine_testkit::capture::ExistingRootGuard),
                )
            })
            .join()
            .unwrap();
            assert!(result.is_ok() || !gone, "{result:?}");
        }
    }

    async fn moments(&self) -> usize {
        self.actor
            .list_moments(ListMomentsQuery {
                workspace_id: WS.into(),
                version_id: None,
                object_id: None,
                limit: 1000,
                before_moment_order: None,
            })
            .await
            .unwrap()
            .moments
            .len()
    }

    async fn switch(&self, version: &str) {
        self.try_switch(version, Arc::new(NoFaults))
            .await
            .unwrap()
            .complete()
            .expect("every file switched");
    }

    async fn try_switch(
        &self,
        version: &str,
        faults: Arc<dyn FaultInjector>,
    ) -> Result<VersionSwitch, RuntimeError> {
        self.actor
            .set_active_version(
                ActiveVersionSwitch {
                    workspace_id: WS.into(),
                    version_id: version.into(),
                    root_dir: self.scratch.path().into(),
                    self_writes: Arc::new(()),
                    now_ms: 60,
                },
                faults,
                CancellationToken::new(),
            )
            .await
    }

    async fn open_page(&self, path: &str) -> YdocOpenState {
        self.actor
            .ydoc_open_state(
                WS.into(),
                40,
                true,
                None,
                "main".into(),
                path.into(),
                Some(ContentKind::Plaintext),
                CancellationToken::new(),
            )
            .await
            .unwrap()
    }

    /// `who` types at the start of an open page.
    async fn type_in(&self, page: &YdocOpenState, path: &str, who: &str, typed: &str) {
        self.actor
            .ydoc_record_update(
                page.key.clone(),
                path.into(),
                ContentKind::Plaintext,
                Regime::LocalOnly,
                Ydoc::wire().plaintext_insert(0, typed),
                Some(who.into()),
                Some(ChangeAttribution {
                    actor_kind: ChangeActorKind::Agent,
                    on_behalf_of: Some("person".into()),
                    depth: 0,
                    run: None,
                    agent_run_id: None,
                }),
                None,
                false,
                None,
                None,
                41,
                Arc::new(NoFaults),
                CancellationToken::new(),
                None,
            )
            .await
            .unwrap();
    }

    async fn save(
        &self,
        page: &YdocOpenState,
        path: &str,
        faults: Arc<dyn FaultInjector>,
    ) -> Result<YdocSettleOutcome, RuntimeError> {
        self.actor
            .ydoc_settle(
                self.scratch.path().into(),
                page.key.clone(),
                path.into(),
                ContentKind::Plaintext,
                page.lineage_claim_id.clone(),
                page.head_blob_sha256.clone(),
                "typing".into(),
                Arc::new(()),
                42,
                faults,
                CancellationToken::new(),
                None,
                None,
            )
            .await
    }

    /// Whether the moment of what bob types next names alice too.
    async fn names_alice_again(&mut self, path: &str) -> bool {
        let page = self.open_page(path).await;
        self.type_in(&page, path, "bob", "more ").await;
        self.save(&page, path, Arc::new(NoFaults)).await.unwrap();
        let mut authors = String::new();
        self.edit_store(|tx| {
            authors = tx
                .query_row(
                    "SELECT author_json FROM moments ORDER BY moment_order DESC LIMIT 1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
        });
        assert!(authors.contains("bob"), "{authors}");
        authors.contains("alice")
    }
}

fn written_elsewhere(version: &str, path: &str, origin: &str) -> WriteText {
    let short: String = path.chars().take(20).collect();
    WriteText {
        workspace_id: WS.into(),
        version_id: version.into(),
        object_id: format!("object-{short}"),
        path: path.into(),
        text: format!("{short} from {version}"),
        moment_id: format!("moment-{version}-{short}"),
        metadata_origin: origin.into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 10,
        request_id: None,
    }
}

/// Stops dohc right after one of the commits a call makes, counted from 1.
struct StopAfterCommit(AtomicUsize);

impl FaultInjector for StopAfterCommit {
    fn poll(&self, point: FaultPoint) -> FaultAction {
        if point == FaultPoint::StorageAfterCommitBeforeAck
            && self.0.fetch_sub(1, Ordering::AcqRel) == 1
        {
            FaultAction::Crash
        } else {
            FaultAction::Continue
        }
    }
}

/// Queue the write that recording a pulled live page queues for each of `paths`.
fn queue_writes(tx: &rusqlite::Transaction<'_>, paths: &[&str]) {
    for path in paths {
        tx.execute(
            "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
               preimage_present, preimage_sha256, target_generation, status, \
               created_at_ms, completed_at_ms, operation, workspace_id) \
             SELECT 'ydoc-mat_' || s.latest_moment_id, a.path, s.blob_sha256, 0, NULL, \
               m.moment_order, 'pending', 10, NULL, 'write', a.workspace_id \
             FROM path_aliases a \
             JOIN snapshots s USING (workspace_id, version_id, object_id) \
             JOIN moments m ON m.workspace_id = s.workspace_id \
               AND m.moment_id = s.latest_moment_id \
             WHERE a.workspace_id = ?1 AND a.path = ?2",
            rusqlite::params![WS, path],
        )
        .unwrap();
    }
}

/// Queue again what was queued before and has ended.
fn queue_again(tx: &rusqlite::Transaction<'_>) {
    tx.execute(
        "UPDATE materialization_jobs SET status = 'pending', completed_at_ms = NULL",
        [],
    )
    .unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_rest_of_the_page_arrives_and_the_file_is_never_deleted_or_edited() {
    let home = Home::new().await;
    let long = long_name();
    for (path, origin) in [
        ("renders/a.md", "sync"),
        ("renders/live.md", "ydoc"),
        (long.as_str(), "ydoc"),
        ("plan.md", "sync"),
    ] {
        home.receive("main", path, origin).await;
    }
    // The person's own file, which their rules keep out of the workspace.
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();

    home.page(&["renders/a.md", "renders/live.md", &long, "plan.md"])
        .await;

    assert_eq!(
        home.on_disk("plan.md").as_deref(),
        Some("plan.md from main")
    );
    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
    assert_eq!(home.on_disk("renders/live.md"), None);
    assert_eq!(
        home.set_aside().await,
        [
            ("name", vec![long.clone()]),
            (
                "rules",
                vec!["renders/a.md".to_owned(), "renders/live.md".to_owned()]
            ),
        ]
    );
    let seed = home
        .actor
        .capture_manifest_seed(WS.into(), "main".into())
        .await
        .unwrap();
    assert_eq!(
        seed.iter().map(|entry| &entry.path).collect::<Vec<_>>(),
        ["plan.md"]
    );

    let before = home.moments().await;
    for path in ["renders/a.md", "renders/live.md", &long] {
        home.find_missing("main", path).await;
    }
    let taken = home.find("renders/a.md", "mine").await;
    assert!(!taken, "the person's own file became an edit");
    assert_eq!(home.moments().await, before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn it_arrives_with_the_next_page_once_it_fits() {
    let home = Home::new().await;
    for path in ["renders/a.md", "renders/blocked.md"] {
        home.receive("main", path, "ydoc").await;
    }
    home.page(&["renders/a.md", "renders/blocked.md"]).await;
    home.allow_everything();
    // Something else of the person's stands where the second one goes.
    std::fs::create_dir_all(home.disk("renders/blocked.md")).unwrap();
    std::fs::write(home.disk("renders/blocked.md/keep.txt"), "mine").unwrap();
    assert_eq!(
        home.set_aside().await,
        [(
            "waiting",
            vec!["renders/a.md".to_owned(), "renders/blocked.md".to_owned()]
        )]
    );

    home.receive("main", "plan.md", "sync").await;
    home.page(&["plan.md"]).await;

    assert!(home.on_disk("plan.md").is_some());
    assert_eq!(
        home.on_disk("renders/a.md").as_deref(),
        Some("renders/a.md from main")
    );
    assert_eq!(
        home.set_aside().await,
        [("waiting", vec!["renders/blocked.md".to_owned()])]
    );
    let before = home.moments().await;
    home.find_missing("main", "renders/blocked.md").await;
    assert_eq!(home.moments().await, before);
    // The one that arrived is an ordinary file again.
    std::fs::remove_file(home.disk("renders/a.md")).unwrap();
    home.find_missing("main", "renders/a.md").await;
    assert_eq!(home.moments().await, before + 1);
}

/// dohc can stop after a page is recorded and before its files are placed. The
/// write then waits in the queue, where it must not hold up the others.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_queued_write_for_one_does_not_stop_the_queue() {
    let mut home = Home::new().await;
    let long = long_name();
    let paths = ["renders/a.md", long.as_str(), "plan.md"];
    for path in paths {
        home.receive("main", path, "ydoc").await;
    }
    // One that has no queued write.
    let bare = format!("{}/note.md", "m".repeat(300));
    home.receive("main", &bare, "ydoc").await;
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();
    home.edit_store(|tx| queue_writes(tx, &paths));

    home.replay().await;

    assert!(home.on_disk("plan.md").is_some());
    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
    assert_eq!(
        home.set_aside().await,
        [
            ("name", vec![bare.clone(), long.clone()]),
            ("rules", vec!["renders/a.md".to_owned()])
        ]
    );
    let before = home.moments().await;
    for path in ["renders/a.md", bare.as_str(), long.as_str()] {
        home.find_missing("main", path).await;
    }
    assert_eq!(home.moments().await, before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_version_change_leaves_them_out_and_keeps_them() {
    let home = Home::new().await;
    let long = long_name();
    let paths = ["renders/a.md", long.as_str(), "plan.md"];
    for path in paths {
        home.receive("main", path, "ydoc").await;
    }
    home.page(&paths).await;
    home.named_version("draft").await;
    home.receive("draft", "renders/new.md", "sync").await;
    std::fs::create_dir_all(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();
    let before = home.moments().await;

    home.switch("draft").await;
    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
    assert_eq!(
        home.set_aside().await,
        [
            ("name", vec![long.clone()]),
            (
                "rules",
                vec!["renders/a.md".to_owned(), "renders/new.md".to_owned()]
            )
        ]
    );
    for path in ["renders/a.md", "renders/new.md", &long] {
        home.find_missing("draft", path).await;
    }
    home.switch("main").await;
    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
    for path in ["renders/a.md", &long] {
        home.find_missing("main", path).await;
    }
    assert_eq!(home.moments().await, before);
    assert!(home.on_disk("plan.md").is_some());
}

/// A pulled deletion of a file the folder never had must not reach the
/// person's own file there, whatever the rules say by then.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn its_deletion_elsewhere_leaves_the_persons_own_file() {
    let home = Home::new().await;
    home.receive("main", "renders/a.md", "sync").await;
    home.page(&["renders/a.md"]).await;
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();
    home.allow_everything();

    home.receive_deletion("renders/a.md").await;
    home.page_of(&[("renders/a.md", "delete")]).await;

    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
    assert_eq!(home.set_aside().await, []);
    // From here it is a file like any other.
    assert!(home.find("renders/a.md", "mine").await);
    let before = home.moments().await;
    std::fs::remove_file(home.disk("renders/a.md")).unwrap();
    home.find_missing("main", "renders/a.md").await;
    assert_eq!(home.moments().await, before + 1);
}

/// The pull is done with a deleted file it leaves alone too, so the same text
/// put there later is a new file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn its_deletion_elsewhere_is_done_with_its_page() {
    let mut home = Home::new().await;
    home.receive("main", "renders/a.md", "sync").await;
    home.page(&["renders/a.md"]).await;
    home.receive_deletion("renders/a.md").await;
    // A pull notes each file it takes out of History.
    home.edit_store(|tx| {
        tx.execute(
            "INSERT INTO pulled_removals VALUES (?1, 'main', ?2, ?2)",
            [WS, "renders/a.md"],
        )
        .unwrap();
    });
    let text = "renders/a.md from main";
    assert!(!home.find("renders/a.md", text).await, "the pull has it");

    home.page_of(&[("renders/a.md", "delete")]).await;

    assert!(home.find("renders/a.md", text).await);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn finding_its_own_text_in_the_folder_ends_it() {
    let home = Home::new().await;
    home.receive("main", "renders/a.md", "sync").await;
    home.page(&["renders/a.md"]).await;
    home.allow_everything();
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "renders/a.md from main").unwrap();
    let before = home.moments().await;

    assert!(home.find("renders/a.md", "renders/a.md from main").await);

    assert_eq!(home.set_aside().await, []);
    assert_eq!(home.moments().await, before);
    std::fs::remove_file(home.disk("renders/a.md")).unwrap();
    home.find_missing("main", "renders/a.md").await;
    assert_eq!(home.moments().await, before + 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn rules_that_cannot_be_read_keep_it_out() {
    let home = Home::new().await;
    home.receive("main", "renders/a.md", "sync").await;
    home.page(&["renders/a.md"]).await;
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();
    std::fs::write(home.disk(".dohc/files.toml"), "not toml [").unwrap();

    home.page(&["renders/a.md"]).await;

    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
    assert_eq!(
        home.set_aside().await,
        [("rules", vec!["renders/a.md".to_owned()])]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_version_change_brings_one_that_fits_now_where_nothing_stands() {
    let home = Home::new().await;
    for path in ["renders/a.md", "renders/b.md"] {
        home.receive("main", path, "sync").await;
    }
    home.page(&["renders/a.md", "renders/b.md"]).await;
    home.named_version("draft").await;
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();
    home.allow_everything();

    for version in ["draft", "main"] {
        home.switch(version).await;
        assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
        assert_eq!(
            home.on_disk("renders/b.md").as_deref(),
            Some("renders/b.md from main")
        );
        assert_eq!(
            home.set_aside().await,
            [("waiting", vec!["renders/a.md".to_owned()])]
        );
    }

    // Once one version's file is in the folder, a change brings the other's.
    std::fs::remove_file(home.disk("renders/a.md")).unwrap();
    home.page(&[]).await;
    home.switch("draft").await;
    assert_eq!(home.set_aside().await, []);
}

/// The other version can spell the name of the person's own file otherwise.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_version_that_spells_it_otherwise_leaves_the_persons_own_file() {
    let home = Home::new().await;
    home.receive("main", "plan.md", "sync").await;
    home.named_version("draft").await;
    home.receive("main", "renders/a.md", "sync").await;
    home.page(&["plan.md", "renders/a.md"]).await;
    home.receive("draft", "renders/A.md", "sync").await;
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();
    home.allow_everything();
    let one_file = home.disk("renders/A.md").exists();

    home.switch("draft").await;

    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
    let waiting = one_file.then(|| ("waiting", vec!["renders/A.md".to_owned()]));
    assert_eq!(home.set_aside().await, Vec::from_iter(waiting));
    home.switch("main").await;
    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
}

/// The row of a file that is gone since must not claim the file that took its
/// place under another spelling.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_version_change_replaces_one_that_came_under_another_spelling() {
    let home = Home::new().await;
    home.receive("main", "plan.md", "sync").await;
    home.named_version("bare").await;
    home.receive("main", "renders/a.md", "sync").await;
    home.named_version("older").await;
    home.page(&["plan.md", "renders/a.md"]).await;
    home.receive_deletion("renders/a.md").await;
    home.receive("main", "renders/A.md", "sync").await;
    home.allow_everything();
    home.page_of(&[("renders/a.md", "delete"), ("renders/A.md", "write")])
        .await;

    for (version, files) in [
        ("main", vec!["A.md"]),
        ("bare", vec![]),
        ("main", vec!["A.md"]),
        ("older", vec!["a.md"]),
        ("main", vec!["A.md"]),
    ] {
        home.switch(version).await;
        let names: Vec<String> = std::fs::read_dir(home.disk("renders"))
            .into_iter()
            .flatten()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(names, files, "{version}");
        assert_eq!(home.set_aside().await, [], "{version}");
    }
}

/// dohc can stop between the switch and the write that brings the file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_that_a_later_start_brings_is_no_longer_set_aside() {
    let mut home = Home::new().await;
    home.receive("main", "renders/a.md", "sync").await;
    home.page(&["renders/a.md"]).await;
    home.named_version("draft").await;
    home.allow_everything();
    let faults = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterJobCommit);
    let _ = home.try_switch("draft", faults.clone()).await;
    assert!(faults.fired());
    assert_eq!(home.on_disk("renders/a.md"), None);

    home.edit_store(|_| {});
    home.replay().await;

    assert!(home.on_disk("renders/a.md").is_some());
    assert_eq!(home.set_aside().await, []);
}

/// A version made on another computer comes without a word about what is set
/// aside here.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_version_made_elsewhere_leaves_the_persons_own_file() {
    let mut home = Home::new().await;
    for path in ["renders/a.md", "renders/b.md"] {
        home.receive("main", path, "sync").await;
    }
    home.page(&["renders/a.md", "renders/b.md"]).await;
    home.named_version("draft").await;
    home.edit_store(|tx| {
        tx.execute("DELETE FROM set_aside_files WHERE version_id = 'draft'", [])
            .unwrap();
    });
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();
    home.allow_everything();
    let before = home.moments().await;

    home.switch("draft").await;

    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
    assert!(home.on_disk("renders/b.md").is_some());
    assert_eq!(
        home.set_aside().await,
        [("waiting", vec!["renders/a.md".to_owned()])]
    );
    assert!(!home.find("renders/a.md", "mine").await);
    assert_eq!(home.moments().await, before);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_marker_follows_no_rule() {
    let home = Home::new().await;
    home.receive("main", "renders/.dohc-access", "sync").await;
    home.page(&["renders/.dohc-access"]).await;
    assert!(home.on_disk("renders/.dohc-access").is_some());
    assert_eq!(home.set_aside().await, []);
}

/// The engine's own pages, as a hosted home has them, keep no copy of a file
/// they replace.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_that_fits_now_never_replaces_the_persons_own_file() {
    let home = Home::new().await;
    for path in ["renders/a.md", "renders/b.md"] {
        home.receive("main", path, "sync").await;
    }
    home.page(&["renders/a.md", "renders/b.md"]).await;
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();
    home.allow_everything();

    home.page(&[]).await;

    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
    assert!(home.on_disk("renders/b.md").is_some());
    assert_eq!(
        home.set_aside().await,
        [("waiting", vec!["renders/a.md".to_owned()])]
    );
}

/// One page can bring a new file to the path and delete it again. The page
/// waits until dohc has looked at the person's own file there.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_file_there_and_gone_again_leaves_the_persons_own_file() {
    let home = Home::new().await;
    home.receive("main", "renders/a.md", "sync").await;
    home.page(&["renders/a.md"]).await;
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();
    home.allow_everything();

    home.receive_deletion("renders/a.md").await;
    home.actor
        .versioned_text_write(
            WriteText {
                workspace_id: WS.into(),
                version_id: "main".into(),
                object_id: "another-object".into(),
                path: "renders/a.md".into(),
                text: "another".into(),
                moment_id: "another".into(),
                metadata_origin: "sync".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 16,
                request_id: None,
            },
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let elsewhere = ScratchDir::new().unwrap();
    home.actor
        .versioned_text_delete(
            DeleteTextFile {
                workspace_id: WS.into(),
                version_id: "main".into(),
                path: "renders/a.md".into(),
                moment_id: "deleted-again".into(),
                request_id: None,
                metadata_origin: "sync".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 17,
            },
            elsewhere.path().into(),
            Arc::new(()),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
        .await
        .unwrap();
    let page = [("renders/a.md", "delete")];
    home.try_page_of(&page).await.unwrap_err();
    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));

    assert!(home.find("renders/a.md", "mine").await);
    home.page_of(&page).await;
    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
}

/// A page's answer has a limit, and one rule can hold thousands of files.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_page_brings_no_more_than_it_has_room_for() {
    let mut home = Home::new().await;
    let files: Vec<String> = (0..1100).map(|n| format!("renders/{n:04}.md")).collect();
    let files: Vec<&str> = files.iter().map(String::as_str).collect();
    home.edit_store(|tx| {
        for path in &files {
            write_text_in_tx(tx, &written_elsewhere("main", path, "sync")).unwrap();
        }
    });
    home.page(&files).await;
    home.allow_everything();

    let mut brought = std::collections::BTreeSet::new();
    for now_ms in [0, 550] {
        let placed = home
            .actor
            .place_pulled_page(
                WS.into(),
                home.scratch.path().into(),
                vec![MomentMaterializationChange {
                    version_id: "main".into(),
                    path: "plan.md".into(),
                    operation: "delete",
                    content_kind: "text",
                }],
                now_ms,
            )
            .await
            .unwrap();
        assert_eq!(placed.len(), 1000);
        brought.extend(placed.into_iter().map(|placed| placed.change.path));
    }
    assert!(files.iter().all(|path| brought.contains(*path)));
}

/// A write queued for a file that is gone since would fail at every start.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_queued_write_for_one_that_is_gone_ends() {
    let mut home = Home::new().await;
    let long = long_name();
    home.receive("main", &long, "ydoc").await;
    home.edit_store(|tx| queue_writes(tx, &[&long]));
    home.receive_deletion(&long).await;
    // Moving the file away leaves the write queued.
    home.edit_store(|tx| {
        tx.execute(
            "UPDATE materialization_jobs SET status = 'pending', completed_at_ms = NULL \
             WHERE operation = 'write'",
            [],
        )
        .unwrap();
        tx.execute(
            "DELETE FROM materialization_jobs WHERE operation = 'delete'",
            [],
        )
        .unwrap();
    });
    assert_eq!(home.queued(), [long.as_str()]);

    home.page_of(&[(&long, "delete")]).await;
    assert_eq!(home.queued(), [""; 0]);

    // dohc can stop before the page is placed.
    home.edit_store(queue_again);
    home.replay().await;
    assert_eq!(home.queued(), [""; 0]);
}

/// The write that failed must not run later, when a rule leaves the file out
/// again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn one_that_could_not_be_written_leaves_no_write_behind() {
    let mut home = Home::new().await;
    home.receive("main", "renders/a.md", "sync").await;
    home.page(&["renders/a.md"]).await;
    home.allow_everything();
    // A file of the person's stands where its folder goes.
    std::fs::write(home.disk("renders"), "mine").unwrap();

    home.page(&[]).await;
    assert_eq!(home.queued(), [""; 0]);
    // The desktop writes some files itself and asks for the rest.
    home.actor
        .materialize_approved_heads(
            WS.into(),
            home.scratch.path().into(),
            [(
                "renders/a.md".to_owned(),
                dohc_engine_storage::Preimage::Absent,
            )]
            .into(),
            Arc::new(()),
            31,
        )
        .await
        .unwrap_err();
    assert_eq!(home.queued(), [""; 0]);

    // dohc can stop before it cancels the write.
    home.edit_store(queue_again);
    std::fs::remove_file(home.disk("renders")).unwrap();
    std::fs::write(home.disk(".dohc/files.toml"), RULES).unwrap();
    home.replay().await;
    assert_eq!(home.on_disk("renders/a.md"), None);
    assert_eq!(home.queued(), [""; 0]);
    assert_eq!(
        home.set_aside().await,
        [("rules", vec!["renders/a.md".to_owned()])]
    );
}

/// Rules that change by then must not let its write bring it back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_queued_write_for_one_that_is_gone_never_brings_it_back() {
    let mut home = Home::new().await;
    let path = "renders/a.md";
    home.receive("main", path, "ydoc").await;
    home.page(&[path]).await;
    home.receive_deletion(path).await;
    home.edit_store(|tx| {
        tx.execute("DELETE FROM materialization_jobs", []).unwrap();
        tx.execute(
            "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
               preimage_present, preimage_sha256, target_generation, status, \
               created_at_ms, completed_at_ms, operation, workspace_id) \
             SELECT 'ydoc-mat_' || moment_id, path, after_blob_sha256, 0, NULL, moment_order, \
               'pending', 10, NULL, 'write', workspace_id \
             FROM moments WHERE path = ?1 AND operation = 'write'",
            [path],
        )
        .unwrap();
    });
    assert_eq!(home.queued(), [path]);
    home.allow_everything();

    home.replay().await;

    assert_eq!(home.on_disk(path), None);
    assert_eq!(home.queued(), [""; 0]);
}

/// A page that is set aside can still be open: another computer edits it live.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn typing_in_one_is_saved_in_history_only() {
    let mut home = Home::new().await;
    for path in ["renders/mine.txt", "renders/none.txt"] {
        home.receive("main", path, "sync").await;
    }
    home.page(&["renders/mine.txt", "renders/none.txt"]).await;
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/mine.txt"), "mine").unwrap();

    for path in ["renders/mine.txt", "renders/none.txt"] {
        let page = home.open_page(path).await;
        for typed in ["one ", "two "] {
            home.type_in(&page, path, "alice", typed).await;
            // Saving again with nothing typed since changes nothing.
            for changes in [1, 0] {
                let before = home.moments().await;
                let saved = home.save(&page, path, Arc::new(NoFaults)).await;
                let YdocSettleOutcome::Settled(saved) = saved.expect("the page is saved") else {
                    panic!("nothing else changed the page");
                };
                assert!(!saved.materialized);
                assert!(saved.content.unwrap().contains(typed));
                assert_eq!(home.moments().await, before + changes);
            }
        }
    }

    assert_eq!(home.on_disk("renders/mine.txt").as_deref(), Some("mine"));
    assert_eq!(home.on_disk("renders/none.txt"), None);
    assert_eq!(home.queued(), [""; 0]);
    assert_eq!(
        home.set_aside().await,
        [(
            "rules",
            vec!["renders/mine.txt".to_owned(), "renders/none.txt".to_owned()]
        )]
    );
}

/// Once a moment has a change, the next one must not name its authors again,
/// wherever dohc stops while it saves the page.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_saved_in_history_names_its_authors_once() {
    let path = "renders/a.txt";
    for commit in 1.. {
        let mut home = Home::new().await;
        home.receive("main", path, "sync").await;
        home.page(&[path]).await;
        let page = home.open_page(path).await;
        home.type_in(&page, path, "alice", "typed ").await;
        let before = home.moments().await;
        let stop = Arc::new(StopAfterCommit(AtomicUsize::new(commit)));
        if home.save(&page, path, stop).await.is_ok() {
            assert!(commit > 1);
            break;
        }
        home.edit_store(|_| {});
        home.replay().await;
        let saved = home.moments().await > before;
        assert_eq!(
            home.names_alice_again(path).await,
            !saved,
            "after commit {commit}"
        );
    }
}

/// A saved change can still wait for its write when a rule leaves the page
/// out.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn setting_a_saved_page_aside_names_its_authors_once() {
    let path = "renders/a.txt";
    for placed_by_page in [false, true] {
        let mut home = Home::new().await;
        home.allow_everything();
        home.receive("main", path, "sync").await;
        home.page(&[path]).await;
        let page = home.open_page(path).await;
        home.type_in(&page, path, "alice", "typed ").await;
        let stop = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterJobCommit);
        assert!(home.save(&page, path, stop).await.is_err());
        assert_eq!(home.queued(), [path]);

        std::fs::write(home.disk(".dohc/files.toml"), RULES).unwrap();
        if placed_by_page {
            home.page(&[path]).await;
        } else {
            home.replay().await;
        }
        assert_eq!(home.queued(), [""; 0]);
        assert!(!home.names_alice_again(path).await);
    }
}

/// Deleted in a version the folder doesn't show, one waits until it does.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn deleting_a_protected_one_never_stops_the_queue() {
    let mut paths = vec![format!("{}/.env", "p".repeat(300))];
    // Only Windows keeps this name out, until the person makes it.
    paths.extend(cfg!(windows).then(|| "names~1/.env".to_owned()));
    for path in paths {
        let mut home = Home::new().await;
        home.receive("main", "plan.md", "sync").await;
        home.write_protected(&path).await;
        home.named_version("draft").await;
        home.delete_protected("draft", &path).await;
        assert_eq!(home.queued(), [path.as_str()]);
        // A folder of the person's own can't be read as a file.
        if path == "names~1/.env" {
            std::fs::create_dir_all(home.disk(&path)).unwrap();
        }

        home.switch("draft").await;
        home.replay().await;

        assert_eq!(home.queued(), [""; 0]);
    }
}

/// A version change can come before a deletion reaches the folder.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_deletion_waits_for_its_own_version() {
    let home = Home::new().await;
    let path = "names~1/.env";
    home.receive("main", "plan.md", "sync").await;
    home.write_protected(path).await;
    home.named_version("draft").await;
    home.delete_protected("main", path).await;
    home.switch("draft").await;
    std::fs::create_dir(home.disk("names~1")).unwrap();
    std::fs::write(home.disk(path), "KEY=one").unwrap();
    home.page(&[]).await;
    assert_eq!(home.set_aside().await, []);
    home.delete_protected("draft", path).await;

    home.switch("main").await;
    home.replay().await;
    home.switch("draft").await;
    home.replay().await;

    assert_eq!(home.on_disk(path), None);
}

/// A change to a version that isn't shown leaves the folder's files be.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn undoing_a_change_elsewhere_sets_nothing_aside() {
    let home = Home::new().await;
    for path in ["plan.md", "renders/a.md"] {
        home.receive("main", path, "sync").await;
    }
    home.page(&["plan.md", "renders/a.md"]).await;
    home.named_version("draft").await;
    home.allow_everything();
    home.page(&[]).await;
    assert_eq!(home.set_aside().await, []);
    let edit = WriteText {
        moment_id: "edited".into(),
        text: "edited".into(),
        ..written_elsewhere("draft", "plan.md", "api")
    };
    home.actor
        .versioned_text_write(edit, Arc::new(NoFaults), CancellationToken::new())
        .await
        .unwrap();

    home.undo("draft", "plan.md", "edited", Arc::new(NoFaults))
        .await;

    assert_eq!(home.set_aside().await, []);
}

/// dohc can stop between undoing a new file and deleting it from the folder.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn undoing_a_new_file_that_is_set_aside_leaves_the_persons_own() {
    let home = Home::new().await;
    let path = "renders/picture.png";
    home.receive("main", "plan.md", "sync").await;
    home.named_version("draft").await;
    home.allow_everything();
    home.add_picture("main", path, "added").await;
    home.switch("draft").await;
    std::fs::write(home.disk(".dohc/files.toml"), RULES).unwrap();
    home.switch("main").await;
    assert_eq!(home.set_aside().await, [("rules", vec![path.to_owned()])]);
    let stop = ScriptedFaults::crash_at(FaultPoint::RollbackBeforeActiveVersionLookup);
    home.undo("main", path, "added", stop).await;
    std::fs::create_dir_all(home.disk("renders")).unwrap();
    std::fs::write(home.disk(path), PICTURE).unwrap();

    home.replay().await;

    assert_eq!(std::fs::read(home.disk(path)).unwrap(), PICTURE);
}

/// Two versions can each have a deletion waiting at one path.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn moving_one_back_never_ends_another_versions_deletion() {
    let home = Home::new().await;
    let path = "renders/picture.png";
    home.receive("main", "plan.md", "sync").await;
    home.named_version("draft").await;
    home.allow_everything();
    home.add_picture("main", "picture.png", "added").await;
    home.move_file("picture.png", path, "moved").await;
    home.switch("draft").await;
    std::fs::write(home.disk(".dohc/files.toml"), RULES).unwrap();
    home.switch("main").await;
    assert_eq!(home.set_aside().await, [("rules", vec![path.to_owned()])]);
    home.switch("draft").await;
    home.allow_everything();
    home.add_picture("draft", path, "other").await;
    assert!(home.disk(path).exists());
    let stop = ScriptedFaults::crash_at(FaultPoint::RollbackBeforeActiveVersionLookup);
    home.undo("draft", path, "other", stop).await;
    home.undo("main", path, "moved", Arc::new(NoFaults)).await;
    assert!(home.disk(path).exists());

    home.replay().await;

    assert!(!home.disk(path).exists());
}

/// The old place of a moved file can fail to take it back until a later try.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn moving_one_back_again_says_it_is_done() {
    let mut home = Home::new().await;
    let path = "renders/picture.png";
    home.receive("main", "plan.md", "sync").await;
    home.named_version("draft").await;
    home.allow_everything();
    home.add_picture("main", "picture.png", "added").await;
    home.move_file("picture.png", path, "moved").await;
    home.switch("draft").await;
    std::fs::write(home.disk(".dohc/files.toml"), RULES).unwrap();
    home.switch("main").await;
    assert_eq!(home.set_aside().await, [("rules", vec![path.to_owned()])]);
    let stop = ScriptedFaults::crash_at(FaultPoint::RollbackBeforeActiveVersionLookup);
    home.undo("main", path, "moved", stop).await;
    home.replay().await;
    std::fs::remove_file(home.disk("picture.png")).unwrap();
    home.edit_store(|tx| {
        let queued = tx
            .execute(
                "UPDATE materialization_jobs SET status = 'pending', completed_at_ms = NULL \
                 WHERE job_id GLOB 'binary-rename-0-write-mat_*' AND target_path = 'picture.png'",
                [],
            )
            .unwrap();
        assert_eq!(queued, 1);
    });

    let again = home.undo("main", path, "moved", Arc::new(NoFaults)).await;

    assert_eq!(std::fs::read(home.disk("picture.png")).unwrap(), PICTURE);
    assert!(again.deduped && again.materialized, "{again:?}");
}

/// Programs that use the engine choose the ids of their own changes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn undoing_a_new_file_is_never_taken_for_another_change() {
    let home = Home::new().await;
    let path = "renders/a.md";
    home.receive("main", "plan.md", "sync").await;
    home.named_version("draft").await;
    home.receive("draft", path, "sync").await;
    home.switch("draft").await;
    assert_eq!(home.set_aside().await, [("rules", vec![path.to_owned()])]);
    home.switch("main").await;
    home.allow_everything();
    let moment = format!("mat_moment-draft-{path}");
    home.add_picture("main", path, &moment).await;
    assert!(home.disk(path).exists());

    home.undo("main", path, &moment, Arc::new(NoFaults)).await;

    assert!(!home.disk(path).exists());
}

/// dohc can stop between writing the file and ending its row.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_protected_one_replaces_text_that_history_holds() {
    let home = Home::new().await;
    let path = "names~1/.env";
    home.write_protected(path).await;
    home.change_protected(path, "KEY=two", "second").await;
    std::fs::create_dir(home.disk("names~1")).unwrap();
    std::fs::write(home.disk(path), "KEY=one").unwrap();

    home.page(&[]).await;

    assert_eq!(home.on_disk(path).as_deref(), Some("KEY=two"));
    assert_eq!(home.set_aside().await, []);
}

/// Making the folder by its very name makes the pulled file fit.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_protected_one_that_fits_now_never_replaces_the_persons_own_file() {
    let home = Home::new().await;
    let path = "names~1/.env";
    home.write_protected(path).await;
    std::fs::create_dir(home.disk("names~1")).unwrap();
    std::fs::write(home.disk(path), "KEY=mine").unwrap();

    home.page(&[]).await;

    assert_eq!(home.on_disk(path).as_deref(), Some("KEY=mine"));
    assert_eq!(home.set_aside().await, [("waiting", vec![path.to_owned()])]);
}

/// A protected file whose name this disk can't hold is changed in History.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_protected_change_where_the_folder_has_no_file_is_kept() {
    let mut home = Home::new().await;
    let key =
        dohc_engine_crypto::create_key_file(&home.scratch.path().join(".dohc/engine")).unwrap();
    let path = format!("{}/.env", "p".repeat(300));
    let write = |text: &str, moment: &str| {
        home.actor.write_secret_file(
            dohc_engine_domain::SecretWrite {
                workspace_id: WS.into(),
                version_id: "main".into(),
                path: path.clone(),
                text: text.into(),
                moment_id: moment.into(),
                metadata_origin: "api".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 40,
            },
            dohc_engine_runtime::SecretWriteDisk::Queue {
                root_dir: home.scratch.path().into(),
            },
            key.clone(),
            Arc::new(NoFaults),
            CancellationToken::new(),
        )
    };
    write("KEY=one", "first").await.unwrap();
    assert_eq!(home.set_aside().await, [("name", vec![path.clone()])]);
    write("KEY=two", "second").await.unwrap();
    for (undone, moment) in [("second", "back-to-one"), ("first", "back-to-none")] {
        home.actor
            .restore_secret_file(
                home.scratch.path().into(),
                WS.into(),
                path.clone(),
                undone.into(),
                moment.into(),
                "restore".into(),
                None,
                None,
                41,
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }
    assert_eq!(home.set_aside().await, []);
    assert_eq!(home.queued(), [""; 0]);
}
