//! A version change checks every file it touches first, and names the ones
//! that cannot change. After it starts, it names the ones it left unwritten.
use dohc_engine_crypto::create_key_file;
use dohc_engine_domain::{
    CaptureIngest, CreateNamedVersion, SecretDiskIntent, SecretFileStore, SecretWrite,
    VersionedTextStore,
};
use dohc_engine_runtime::{
    ActiveVersionSwitch, ActorHandle, BlockedFile, CancellationToken, LeftHolding, NoFaults,
    SelfWriteRecorder, SwitchBlock, UnwrittenFile, VersionSwitch, WorkspaceSupervisor,
};
use dohc_engine_storage::{
    EngineStore,
    held_outside_changes::{self, HeldOutsideChange},
    hex_sha256,
};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::path::{Path, PathBuf};
use std::sync::Arc;

const WS: &str = "ws-switch-unwritten";
const MAIN: [(&str, &str); 3] = [
    ("both.md", "main both\n"),
    ("gone.md", "main only\n"),
    ("same.md", "same\n"),
];
const TARGET: [(&str, &str); 3] = [
    ("both.md", "target both\n"),
    ("new/made.md", "target only\n"),
    ("same.md", "same\n"),
];

fn seed(store: &mut EngineStore, version: &str, path: &str, text: &str, now: i64) -> String {
    VersionedTextStore::new(store)
        .capture_ingest(
            &CaptureIngest {
                workspace_id: WS.into(),
                version_id: version.into(),
                path: path.into(),
                text: text.into(),
                metadata_origin: "capture".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: now,
                request_id: None,
                claim_foreign_head: false,
            },
            &NoFaults,
        )
        .unwrap()
        .snapshot
        .object_id
}

struct Fixture {
    scratch: ScratchDir,
    supervisor: WorkspaceSupervisor,
    actor: ActorHandle,
    both_object: String,
}

impl Fixture {
    /// `main` is active and on disk. `target` changes `both.md`, drops
    /// `gone.md`, adds `new/made.md` and keeps `same.md`.
    fn new() -> Self {
        let scratch = ScratchDir::new().unwrap();
        let database = engine_db_path(&scratch).unwrap();
        let mut store = EngineStore::open(&database, 1).unwrap();
        VersionedTextStore::new(&mut store)
            .ensure_main_version(WS, "main", 1, &NoFaults)
            .unwrap();
        for (path, text) in MAIN {
            seed(&mut store, "main", path, text, 2);
            std::fs::write(scratch.path().join(path), text).unwrap();
        }
        VersionedTextStore::new(&mut store)
            .create_named_version(
                &CreateNamedVersion {
                    workspace_id: WS.into(),
                    new_version_id: "target".into(),
                    name: "Target".into(),
                    from_version_id: "main".into(),
                    now_ms: 3,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        for table in ["snapshots", "path_aliases"] {
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        &format!(
                            "DELETE FROM {table} WHERE version_id = 'target' AND path = 'gone.md'"
                        ),
                        [],
                    )
                    .map_err(dohc_engine_storage::StorageError::persist_public)
                })
                .unwrap();
        }
        let mut both_object = String::new();
        for (path, text) in TARGET {
            let object = seed(&mut store, "target", path, text, 4);
            if path == "both.md" {
                both_object = object;
            }
        }
        drop(store);
        let supervisor = WorkspaceSupervisor::new();
        let actor = supervisor.open(&database, 5).unwrap().actor;
        Self {
            scratch,
            supervisor,
            actor,
            both_object,
        }
    }

    /// Give each version its own text for a protected file, and put main's on
    /// disk.
    fn with_secret(self, main: &str, target: &str) -> Self {
        self.with_store(|store, root| {
            let key = create_key_file(&root.join(".dohc/engine")).unwrap();
            for (version, path) in [("main", main), ("target", target)] {
                SecretFileStore::new(store, &key)
                    .write_secret_file(
                        &SecretWrite {
                            workspace_id: WS.into(),
                            version_id: version.into(),
                            path: path.into(),
                            text: format!("KEY={version}\n"),
                            moment_id: format!("secret-{version}"),
                            metadata_origin: "api".into(),
                            metadata_summary: None,
                            metadata_correlation_id: None,
                            now_ms: 5,
                        },
                        SecretDiskIntent::AlreadyOnDisk,
                        &NoFaults,
                    )
                    .unwrap();
            }
            std::fs::write(root.join(main), "KEY=main\n").unwrap();
        })
    }

    /// Change the store while the workspace is closed.
    fn with_store(self, change: impl FnOnce(&mut EngineStore, &Path)) -> Self {
        self.close();
        let database = engine_db_path(&self.scratch).unwrap();
        let mut store = EngineStore::open(&database, 5).unwrap();
        change(&mut store, self.scratch.path());
        drop(store);
        Self {
            actor: self.supervisor.open(&database, 5).unwrap().actor,
            ..self
        }
    }

    fn file(&self, path: &str) -> PathBuf {
        self.scratch.path().join(path)
    }

    /// The files whose earlier writes still wait, after one more try.
    async fn waiting(&self) -> Vec<BlockedFile> {
        self.actor
            .replay_waiting_writes(
                self.scratch.path().to_path_buf(),
                WS.into(),
                Arc::new(()),
                7,
            )
            .await
            .unwrap()
    }

    async fn switch_with(&self, self_writes: Arc<dyn SelfWriteRecorder>) -> VersionSwitch {
        self.actor
            .set_active_version(
                ActiveVersionSwitch {
                    workspace_id: WS.into(),
                    version_id: "target".into(),
                    root_dir: self.scratch.path().to_path_buf(),
                    self_writes,
                    now_ms: 6,
                },
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap()
    }

    async fn switch(&self) -> VersionSwitch {
        self.switch_with(Arc::new(())).await
    }

    async fn active(&self) -> String {
        self.actor
            .active_version(WS.into())
            .await
            .unwrap()
            .version_id
    }

    /// The switch names exactly `path`, and nothing changed.
    async fn assert_refused(&self, path: &str, block: SwitchBlock) {
        let before = self.on_disk();
        let blocked = VersionSwitch::Blocked(vec![BlockedFile {
            path: path.into(),
            block,
        }]);
        assert_eq!(self.switch().await, blocked);
        assert_eq!(self.active().await, "main");
        assert_eq!(self.on_disk(), before);
        assert_eq!(self.switch_jobs(), 0, "a refused switch leaves no write");
    }

    /// Whether capture can go on without being told every file again.
    async fn capture_can_go_on(&self) -> bool {
        let known = ["both.md", "target.env"].map(|path| (path.to_owned(), String::new()));
        let compared = self
            .actor
            .between_writes_knowing(WS.into(), known.into(), |_| Some(()));
        compared.await.unwrap().is_some()
    }

    async fn assert_switches(&self) {
        let switched = self.switch().await;
        assert_eq!(
            switched.complete().expect("every file switched").version_id,
            "target"
        );
        assert_eq!(self.on_disk(), files(&TARGET));
    }

    fn switch_jobs(&self) -> i64 {
        rusqlite::Connection::open(engine_db_path(&self.scratch).unwrap())
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM materialization_jobs WHERE job_id GLOB 'version-switch-*'",
                [],
                |row| row.get(0),
            )
            .unwrap()
    }

    /// Every file both versions name, with the text one that opens has.
    fn on_disk(&self) -> Vec<(String, String)> {
        ["both.md", "gone.md", "new/made.md", "same.md"]
            .into_iter()
            .filter(|path| self.file(path).exists())
            .map(|path| {
                let text = std::fs::read_to_string(self.file(path)).unwrap_or_default();
                (path.to_owned(), text)
            })
            .collect()
    }

    fn close(&self) {
        self.supervisor
            .close(&engine_db_path(&self.scratch).unwrap())
            .unwrap();
    }
}

fn files(files: &[(&str, &str)]) -> Vec<(String, String)> {
    files
        .iter()
        .map(|(path, text)| ((*path).to_owned(), (*text).to_owned()))
        .collect()
}

fn unwritten(path: &str, holds: LeftHolding) -> Vec<UnwrittenFile> {
    vec![UnwrittenFile {
        path: path.into(),
        holds,
    }]
}

fn left(switched: VersionSwitch) -> Vec<UnwrittenFile> {
    match switched {
        VersionSwitch::Active { version, unwritten } => {
            assert_eq!(version.version_id, "target");
            unwritten
        }
        VersionSwitch::Blocked(blocked) => panic!("refused: {blocked:?}"),
    }
}

/// Runs `then` as the switch starts to write `path`, after its check.
struct AsItWrites<F> {
    path: &'static str,
    then: F,
}

impl<F: Fn() + Send + Sync> SelfWriteRecorder for AsItWrites<F> {
    fn record(&self, _workspace_id: &str, path: &str, _sha256: &str) {
        if path == self.path {
            (self.then)();
        }
    }

    fn retract(&self, _workspace_id: &str, _path: &str, _sha256: &str) {}

    fn forget(&self, _workspace_id: &str, _path: &str) {}
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn text_no_history_holds_refuses_the_switch() {
    let home = Fixture::new();
    for path in ["both.md", "gone.md"] {
        let kept = std::fs::read(home.file(path)).unwrap();
        std::fs::write(home.file(path), "typed after the scan\n").unwrap();
        home.assert_refused(path, SwitchBlock::JustSaved).await;
        std::fs::write(home.file(path), kept).unwrap();
    }
    home.assert_switches().await;
    home.close();
}

/// dohc keeps a live note's outside change for a person to decide on. Asking
/// again would not record it, so the switch does not ask for that.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_held_outside_change_refuses_the_switch_as_one() {
    const OUTSIDE: &str = "changed outside\n";
    let home = Fixture::new();
    let object_id = home.both_object.clone();
    let home = home.with_store(|store, _| {
        store
            .write_with(&NoFaults, |tx| {
                held_outside_changes::record_in(
                    tx,
                    &HeldOutsideChange {
                        workspace_id: WS.into(),
                        version_id: "main".into(),
                        object_id,
                        path: "both.md".into(),
                        observed_sha256: hex_sha256(OUTSIDE.as_bytes()),
                        observed_size: OUTSIDE.len() as u64,
                        first_observed_at_ms: 5,
                        observed_at_ms: 5,
                        taken_sha256: None,
                    },
                )
            })
            .unwrap();
    });
    std::fs::write(home.file("both.md"), OUTSIDE).unwrap();
    home.assert_refused("both.md", SwitchBlock::HeldChange)
        .await;
    // A later save is not the change it holds.
    std::fs::write(home.file("both.md"), "changed again\n").unwrap();
    home.assert_refused("both.md", SwitchBlock::JustSaved).await;
    home.close();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_saved_during_the_switch_is_named_every_time() {
    let home = Fixture::new();
    let both = home.file("both.md");
    let saves = AsItWrites {
        path: "both.md",
        then: move || std::fs::write(&both, "saved during\n").unwrap(),
    };
    let named = unwritten("both.md", LeftHolding::NewEdit);
    assert_eq!(left(home.switch_with(Arc::new(saves)).await), named);
    assert_eq!(home.active().await, "target");
    let mut expected = files(&TARGET);
    expected[0].1 = "saved during\n".into();
    assert_eq!(home.on_disk(), expected);

    // Asking again never turns that into a plain yes.
    assert_eq!(left(home.switch().await), named);
    assert_eq!(home.on_disk(), expected);

    std::fs::write(home.file("both.md"), "target both\n").unwrap();
    home.assert_switches().await;
    home.close();
}

/// The version has no file there, so nothing is missing.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_in_a_deleted_files_place_is_no_missing_file() {
    let home = Fixture::new();
    let gone = home.file("gone.md");
    let replaces = AsItWrites {
        path: "both.md",
        then: move || {
            std::fs::remove_file(&gone).unwrap();
            std::fs::create_dir(&gone).unwrap();
        },
    };
    assert_eq!(left(home.switch_with(Arc::new(replaces)).await), vec![]);
    assert_eq!(left(home.switch().await), vec![]);
    assert!(home.file("gone.md").is_dir(), "the folder stays");
    home.close();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_it_cannot_change_refuses_the_switch() {
    let home = Fixture::new();
    std::fs::create_dir(home.file("new")).unwrap();
    let lock = LockedFolder::new(&home.file("new"));
    if std::fs::write(home.file("new/probe"), "").is_ok() {
        return; // An administrator can write anywhere.
    }
    home.assert_refused("new/made.md", SwitchBlock::Denied)
        .await;
    drop(lock);

    // A write puts a new file in the place of one that is there already.
    std::fs::write(home.file("new/made.md"), "same\n").unwrap();
    let lock = LockedFolder::new(&home.file("new"));
    home.assert_refused("new/made.md", SwitchBlock::Denied)
        .await;
    drop(lock);
    home.assert_switches().await;
    home.close();
}

#[cfg(target_os = "macos")]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_locked_in_finder_refuses_the_switch() {
    let home = Fixture::new();
    for path in ["both.md", "gone.md"] {
        let flag = |flag: &str| {
            let mut chflags = std::process::Command::new("chflags");
            let set = chflags.arg(flag).arg(home.file(path)).status().unwrap();
            assert!(set.success());
        };
        flag("uchg");
        home.assert_refused(path, SwitchBlock::Denied).await;
        flag("nouchg");
    }
    home.assert_switches().await;
    home.close();
}

/// Main's text is in History under main's spelling only. The disk has one
/// file for both.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_protected_file_renamed_only_by_case_switches() {
    let home = Fixture::new().with_secret("foo.env", "Foo.env");
    if !home.file("Foo.env").exists() {
        return; // This disk keeps the two apart.
    }
    std::fs::write(home.file("foo.env"), "KEY=typed after the scan\n").unwrap();
    home.assert_refused("Foo.env", SwitchBlock::JustSaved).await;
    std::fs::write(home.file("foo.env"), "KEY=main\n").unwrap();
    home.assert_switches().await;
    let secret = std::fs::read_to_string(home.file("Foo.env")).unwrap();
    assert_eq!(secret, "KEY=target\n");
    home.close();
}

/// It waits like an ordinary file, so asking again finishes it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_folder_in_a_protected_files_place_leaves_its_write_waiting() {
    let home = Fixture::new().with_secret("main.env", "target.env");
    let folder = home.file("target.env");
    let came_in = folder.join("new.md");
    let comes_in = AsItWrites {
        path: "both.md",
        then: move || {
            std::fs::create_dir(&folder).unwrap();
            std::fs::write(&came_in, "came in\n").unwrap();
        },
    };
    let named = unwritten("target.env", LeftHolding::Nothing);
    assert_eq!(left(home.switch_with(Arc::new(comes_in)).await), named);
    assert_eq!(left(home.switch().await), named);
    assert!(home.file("target.env/new.md").is_file(), "it stays");
    assert!(!home.capture_can_go_on().await);

    // An empty folder gives way.
    std::fs::remove_file(home.file("target.env/new.md")).unwrap();
    home.assert_switches().await;
    let secret = std::fs::read_to_string(home.file("target.env")).unwrap();
    assert_eq!(secret, "KEY=target\n");
    assert!(home.capture_can_go_on().await);
    home.close();
}

/// An ordinary file whose write failed for a reason of dohc's own, here a
/// missing key, is not one that History cannot keep.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_waiting_protected_write_does_not_blame_its_file() {
    let home = Fixture::new().with_secret(".env", ".env");
    home.assert_switches().await;
    let home = home.with_store(|store, root| {
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE materialization_jobs SET status = 'pending' \
                     WHERE target_path = '.env'",
                    [],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)
            })
            .unwrap();
        std::fs::write(root.join(".env"), "KEY=main\n").unwrap();
        std::fs::remove_file(root.join(".dohc/engine/secret.key")).unwrap();
    });
    let waits = [BlockedFile {
        path: ".env".into(),
        block: SwitchBlock::Unwritten,
    }];
    assert_eq!(home.waiting().await, waits);

    // A folder in its place is.
    std::fs::remove_file(home.file(".env")).unwrap();
    std::fs::create_dir(home.file(".env")).unwrap();
    let waits = [BlockedFile {
        path: ".env".into(),
        block: SwitchBlock::Unsaveable,
    }];
    assert_eq!(home.waiting().await, waits);
    home.close();
}

/// A folder that takes no new files, until this drops.
struct LockedFolder(PathBuf);

impl LockedFolder {
    fn new(folder: &Path) -> Self {
        let locked = Self(folder.to_path_buf());
        locked.set(true);
        locked
    }

    #[cfg(unix)]
    fn set(&self, locked: bool) {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = if locked { 0o555 } else { 0o755 };
        std::fs::set_permissions(&self.0, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    #[cfg(windows)]
    fn set(&self, locked: bool) {
        let mut icacls = std::process::Command::new("icacls");
        icacls.arg(&self.0);
        if locked {
            icacls.args(["/deny", "*S-1-1-0:(WD)"]);
        } else {
            icacls.args(["/remove:d", "*S-1-1-0"]);
        }
        assert!(icacls.output().unwrap().status.success());
    }
}

impl Drop for LockedFolder {
    fn drop(&mut self) {
        self.set(false);
    }
}

#[cfg(windows)]
mod held_open {
    use super::*;
    use dohc_engine_domain::CaptureIngestBinary;
    use dohc_engine_storage::capture_file_holds::{self, CaptureFileHold};
    use std::os::windows::fs::OpenOptionsExt as _;

    const READ: u32 = 0x1;
    const WRITE: u32 = 0x2;
    const DELETE: u32 = 0x4;

    fn hold(file: &Path, writes: bool, share: u32) -> std::fs::File {
        std::fs::OpenOptions::new()
            .read(true)
            .write(writes)
            .share_mode(share)
            .open(file)
            .unwrap()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_file_another_program_has_open_refuses_the_switch() {
        let home = Fixture::new();
        for path in ["both.md", "gone.md"] {
            for (writes, share) in [
                (false, READ),
                (false, 0),
                // As Node opens a file to write it.
                (true, READ | WRITE | DELETE),
            ] {
                let held = hold(&home.file(path), writes, share);
                home.assert_refused(path, SwitchBlock::Open).await;
                drop(held);
            }
        }
        // Both versions agree on this file, so nothing needs it.
        let _same = hold(&home.file("same.md"), false, READ);
        home.assert_switches().await;
        home.close();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_closed_file_both_versions_agree_on_stops_nothing() {
        let home = Fixture::new();
        let same = hold(&home.file("same.md"), false, 0);
        assert_eq!(left(home.switch().await), []);
        drop(same);
        assert_eq!(home.on_disk(), files(&TARGET));
        home.close();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_read_only_file_is_deleted_but_not_replaced() {
        let home = Fixture::new();
        let read_only = |path: &str, on: bool| {
            let mut permissions = std::fs::metadata(home.file(path)).unwrap().permissions();
            permissions.set_readonly(on);
            std::fs::set_permissions(home.file(path), permissions).unwrap();
        };
        read_only("both.md", true);
        read_only("gone.md", true);
        home.assert_refused("both.md", SwitchBlock::Denied).await;
        read_only("both.md", false);
        home.assert_switches().await;
        home.close();
    }

    /// A scanner that holds a file for a moment stops nothing, even one that
    /// keeps it from being read, as the plan needs.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_file_that_closes_during_the_check_is_switched() {
        for share in [READ, 0] {
            let home = Fixture::new();
            let held = hold(&home.file("both.md"), false, share);
            let (switched, ()) = tokio::join!(home.switch(), async {
                tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                drop(held);
            });
            assert_eq!(left(switched), []);
            assert_eq!(home.on_disk(), files(&TARGET));
            home.close();
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn asking_again_finishes_what_another_program_stopped() {
        for (writes, share) in [
            (false, READ),
            // As Node opens a file to write it.
            (true, READ | WRITE | DELETE),
        ] {
            let home = Fixture::new();
            let held = Arc::new(std::sync::Mutex::new(Vec::new()));
            let opens = AsItWrites {
                path: "both.md",
                then: {
                    let files = [home.file("both.md"), home.file("gone.md")];
                    let held = Arc::clone(&held);
                    move || {
                        *held.lock().unwrap() = files
                            .each_ref()
                            .map(|file| hold(file, writes, share))
                            .into();
                    }
                },
            };
            let named = ["both.md", "gone.md"].map(|path| UnwrittenFile {
                path: path.into(),
                holds: LeftHolding::OldText,
            });
            assert_eq!(left(home.switch_with(Arc::new(opens)).await), named);
            assert_eq!(home.active().await, "target");
            assert_eq!(left(home.switch().await), named, "still open");
            let copies = std::fs::read_dir(home.scratch.path())
                .unwrap()
                .map(|entry| entry.unwrap().file_name().into_string().unwrap())
                .filter(|name| name.contains(".conflict"));
            assert_eq!(copies.collect::<Vec<_>>(), Vec::<String>::new());

            held.lock().unwrap().clear();
            home.assert_switches().await;
            home.close();
        }
    }

    /// A file too large for History is new, even while it cannot be read.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_closed_file_too_large_for_history_is_a_new_edit() {
        let home = Fixture::new().with_store(|store, root| {
            for (version, byte) in [("target", 2), ("main", 1)] {
                let photo = CaptureIngestBinary {
                    workspace_id: WS.into(),
                    version_id: version.into(),
                    path: "photo.png".into(),
                    bytes: vec![0, byte],
                    metadata_origin: "capture".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 5,
                    request_id: None,
                    claim_foreign_head: false,
                    track_large: false,
                };
                VersionedTextStore::new(store)
                    .capture_ingest_binary(&photo, &NoFaults)
                    .unwrap();
            }
            std::fs::write(root.join("photo.png"), [0, 1]).unwrap();
        });
        let held = Arc::new(std::sync::Mutex::new(None));
        let grows = AsItWrites {
            path: "photo.png",
            then: {
                let (photo, held) = (home.file("photo.png"), Arc::clone(&held));
                move || {
                    let file = hold(&photo, true, 0);
                    file.set_len(11 * 1024 * 1024).unwrap();
                    *held.lock().unwrap() = Some(file);
                }
            },
        };
        let named = unwritten("photo.png", LeftHolding::NewEdit);
        assert_eq!(left(home.switch_with(Arc::new(grows)).await), named);
        held.lock().unwrap().take();
        home.close();
    }

    /// dohc leaves a file History cannot keep where it is. Only the write to that
    /// file waits, so a program that has it open stops nothing.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_file_dohc_holds_stops_no_switch() {
        const OUTSIDE: &str = "changed outside\n";
        let home = Fixture::new();
        let kept_back = CaptureFileHold {
            workspace_id: WS.into(),
            source_version_id: "main".into(),
            object_id: home.both_object.clone(),
            path: "both.md".into(),
            observed_sha256: hex_sha256(OUTSIDE.as_bytes()),
            observed_size: OUTSIDE.len() as u64,
            reason: capture_file_holds::NOT_REPRESENTABLE.into(),
            observed_at_ms: 5,
            attempt_count: 1,
            retry_requested: false,
        };
        let home = home.with_store(|store, root| {
            store
                .write_with(&NoFaults, |tx| {
                    capture_file_holds::record_in(tx, &kept_back)
                })
                .unwrap();
            std::fs::write(root.join("both.md"), OUTSIDE).unwrap();
        });
        let _open = hold(&home.file("both.md"), false, READ);
        assert_eq!(left(home.switch().await), vec![]);
        let mut expected = files(&TARGET);
        expected[0].1 = OUTSIDE.into();
        assert_eq!(home.on_disk(), expected);
        home.close();
    }

    /// A write that waited from before stops the next version change, and is
    /// named the same way.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_write_that_already_waits_is_named() {
        let home = Fixture::new();
        let held = Arc::new(std::sync::Mutex::new(None));
        let opens = AsItWrites {
            path: "both.md",
            then: {
                let (both, held) = (home.file("both.md"), Arc::clone(&held));
                move || *held.lock().unwrap() = Some(hold(&both, false, READ))
            },
        };
        let _ = home.switch_with(Arc::new(opens)).await;
        assert_eq!(
            home.waiting().await,
            [BlockedFile {
                path: "both.md".into(),
                block: SwitchBlock::Open,
            }]
        );
        held.lock().unwrap().take();
        assert_eq!(home.waiting().await, []);
        assert_eq!(home.on_disk(), files(&TARGET));
        home.close();
    }
}
