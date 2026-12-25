//! A pulled file that this computer's folder can't hold: the rest of the page
//! arrives, and nothing here ever records that file as deleted or edited.
use dohc_engine_collab::LeaseRegistry;
use dohc_engine_domain::{
    CaptureIngest, CaptureRetire, CreateNamedVersion, DeleteTextFile, ListMomentsQuery, WriteText,
};
use dohc_engine_runtime::{
    ActiveVersionSwitch, ActorHandle, CancellationToken, NoFaults, WorkspaceSupervisor,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_sync::MomentMaterializationChange;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::{path::PathBuf, sync::Arc};

const WS: &str = "set-aside";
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
        let short: String = path.chars().take(20).collect();
        self.actor
            .versioned_text_write(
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
                },
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
    }

    /// Write a pulled page of `paths` to the folder.
    async fn page(&self, paths: &[&str]) {
        let changes: Vec<_> = paths.iter().map(|path| (*path, "write")).collect();
        self.page_of(&changes).await;
    }

    async fn page_of(&self, changes: &[(&str, &'static str)]) {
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
            .expect("the page finishes");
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
        self.actor
            .set_active_version(
                ActiveVersionSwitch {
                    workspace_id: WS.into(),
                    version_id: version.into(),
                    root_dir: self.scratch.path().into(),
                    self_writes: Arc::new(()),
                    now_ms: 60,
                },
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap()
            .complete()
            .expect("every file switched");
    }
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
    home.supervisor.close(&home.db).unwrap();
    {
        let mut store = EngineStore::open(&home.db, 20).unwrap();
        store
            .write_with(&NoFaults, |tx| {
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
                    .map_err(dohc_engine_storage::StorageError::corrupt_public)?;
                }
                Ok::<_, dohc_engine_storage::StorageError>(())
            })
            .unwrap();
    }
    home.actor = home.supervisor.open(&home.db, 21).unwrap().actor;

    home.actor
        .materialize_replay_pending(home.scratch.path().into(), WS.into(), 22)
        .await
        .unwrap();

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
    home.supervisor.close(&home.db).unwrap();
    EngineStore::open(&home.db, 20)
        .unwrap()
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO pulled_removals VALUES (?1, 'main', ?2, ?2)",
                [WS, "renders/a.md"],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)
        })
        .unwrap();
    home.actor = home.supervisor.open(&home.db, 21).unwrap().actor;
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
async fn a_version_change_leaves_one_that_fits_now_to_the_next_page() {
    let home = Home::new().await;
    for path in ["renders/a.md", "renders/b.md"] {
        home.receive("main", path, "sync").await;
    }
    home.page(&["renders/a.md", "renders/b.md"]).await;
    home.named_version("draft").await;
    std::fs::create_dir(home.disk("renders")).unwrap();
    std::fs::write(home.disk("renders/a.md"), "mine").unwrap();
    home.allow_everything();

    home.switch("draft").await;
    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));
    assert_eq!(home.on_disk("renders/b.md"), None);
    home.switch("main").await;
    assert_eq!(home.on_disk("renders/a.md").as_deref(), Some("mine"));

    // Once one version's file is in the folder, a change brings the other's.
    std::fs::remove_file(home.disk("renders/a.md")).unwrap();
    home.page(&[]).await;
    assert!(home.on_disk("renders/b.md").is_some());
    home.switch("draft").await;
    assert_eq!(home.set_aside().await, []);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_marker_follows_no_rule() {
    let home = Home::new().await;
    home.receive("main", "renders/.dohc-access", "sync").await;
    home.page(&["renders/.dohc-access"]).await;
    assert!(home.on_disk("renders/.dohc-access").is_some());
    assert_eq!(home.set_aside().await, []);
}
