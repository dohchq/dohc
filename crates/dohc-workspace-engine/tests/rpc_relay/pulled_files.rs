//! A pulled page through the calls the desktop makes: `sync.applyPull`, the
//! files written, `capture.reconcile` naming them, then `sync.commitCursor`.
//! Capture must have seen the files before that call returns, so a person's
//! next edit is recorded as theirs, and it must not check the whole home.
use super::folder_case::look;
use super::large_files::{claim, device, push};
use super::rebuild::{link_folder, remove_link};
use super::*;
use crate::capture_after_switch::{Home, WS, sha};
use dohc_workspace_engine::CaptureApplyProbe;

struct Pair {
    there: Home,
    here: Home,
    probe: CaptureApplyProbe,
    relay: FakeRelay,
}

/// One pulled page: what changed, and the cursor to commit.
struct Page {
    changed: Vec<Value>,
    cursor: Value,
}

impl Page {
    fn paths(&self) -> Vec<&str> {
        self.changed
            .iter()
            .map(|change| change["path"].as_str().unwrap())
            .collect()
    }

    fn only_writes(&self) -> bool {
        self.changed
            .iter()
            .all(|change| change["operation"] != "delete")
    }
}

impl Pair {
    /// Two devices that both hold `files`.
    async fn new(files: &[(&str, &[u8])]) -> Self {
        let relay = FakeRelay::start(RelayState::default());
        let there = device(&relay).await;
        let mut here = device(&relay).await;
        claim(&here).await;
        claim(&there).await;
        let probe = CaptureApplyProbe::default();
        here.close().await;
        here.reopen_on(EngineService::with_capture_apply_probe_for_harness(
            probe.clone(),
        ))
        .await;
        let pair = Self {
            there,
            here,
            probe,
            relay,
        };
        let files: Vec<_> = files
            .iter()
            .map(|(path, bytes)| (*path, Some(*bytes)))
            .collect();
        pair.send(&files).await;
        let page = pair.apply().await;
        pair.place(&page).await;
        look(&pair.here).await;
        pair.commit(&page).await;
        pair
    }

    /// The other device saves these files, or deletes the ones with no bytes.
    async fn send(&self, files: &[(&str, Option<&[u8]>)]) {
        for (path, bytes) in files {
            match bytes {
                Some(bytes) => write_file(self.there.root(), path, bytes),
                None => std::fs::remove_file(self.there.root().join(path)).unwrap(),
            }
        }
        look(&self.there).await;
        push(&self.there, &self.relay).await;
    }

    async fn apply(&self) -> Page {
        let fetched = self
            .here
            .call("sync.fetchPull", json!({"workspaceId": WS}))
            .await;
        let page = self
            .here
            .call(
                "sync.applyPull",
                json!({"workspaceId": WS, "pageToken": fetched["pageToken"]}),
            )
            .await;
        assert_eq!(page["hasMore"], false, "{page}");
        Page {
            changed: page["changedPaths"].as_array().unwrap().clone(),
            cursor: page["pendingCursor"].clone(),
        }
    }

    /// Write the page's files as the desktop does: text through the engine,
    /// anything else by its own temp and rename.
    async fn place(&self, page: &Page) {
        let mut heads = Vec::new();
        for change in &page.changed {
            let path = change["path"].as_str().unwrap();
            let file = self.here.root().join(path);
            if change["operation"] == "delete" {
                std::fs::remove_file(file).unwrap();
            } else if change["contentKind"] == "text" {
                let disk = self.here.disk(path).map(|bytes| sha(&bytes));
                heads.push(json!({"path": path, "diskSha256": disk}));
            } else {
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                let temporary = file.with_extension("dohc-tmp");
                std::fs::write(&temporary, self.there.disk(path).unwrap()).unwrap();
                std::fs::rename(temporary, file).unwrap();
            }
        }
        if !heads.is_empty() {
            self.here
                .call("files.materializeHeads", json!({"files": heads}))
                .await;
        }
    }

    /// The desktop's look after a page. How many times capture started over.
    async fn look(&self, page: &Page) -> u64 {
        let before = self.probe.layer_start_count();
        let params = if page.only_writes() {
            json!({"paths": page.paths()})
        } else {
            json!({})
        };
        let mut result = self.here.call("capture.reconcile", params).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        while result["settled"] != true {
            assert!(tokio::time::Instant::now() < deadline, "{result}");
            result = self.here.call("capture.flush", json!({})).await;
        }
        self.probe.layer_start_count() - before
    }

    async fn commit(&self, page: &Page) {
        self.here
            .call(
                "sync.commitCursor",
                json!({"workspaceId": WS, "pendingCursor": page.cursor}),
            )
            .await;
    }

    /// Pull what the other device sent, let `edit` change the folder before
    /// capture looks, and finish the page.
    async fn pull(&self, edit: impl FnOnce(&std::path::Path)) -> u64 {
        let page = self.apply().await;
        self.place(&page).await;
        edit(self.here.root());
        let starts = self.look(&page).await;
        self.commit(&page).await;
        starts
    }

    /// Every version of `path` that main's History holds, oldest first.
    fn history(&self, path: &str) -> Vec<String> {
        let db = Connection::open(engine_db_path(&self.here.scratch).unwrap()).unwrap();
        let mut rows = db
            .prepare(
                "SELECT COALESCE(after_binary_sha256, after_blob_sha256) FROM moments \
                 WHERE workspace_id = ?1 AND version_id = 'main' AND path = ?2 \
                 ORDER BY moment_order",
            )
            .unwrap();
        rows.query_map([WS, path], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    fn head(&self, path: &str) -> Option<String> {
        self.here.head("main", path).map(|(sha256, _)| sha256)
    }

    /// Wait for the watcher to report an ordinary edit and capture to record it.
    async fn recorded(&self, path: &str, bytes: &[u8]) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
        while self.head(path) != Some(sha(bytes)) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "{path} not recorded: {:?}",
                self.history(path)
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
            self.here.call("capture.flush", json!({})).await;
        }
    }
}

fn shas(versions: &[&[u8]]) -> Vec<String> {
    versions.iter().map(|bytes| sha(bytes)).collect()
}

const NOTE: &str = "notes/a.md";
const OLD: &[u8] = b"# Before\n";
const PULLED: &[u8] = b"# From the other device\n";
const MINE: &[u8] = b"# From the other device\n\nand mine\n";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pulled_edit_is_seen_without_starting_over() {
    let pair = Pair::new(&[(NOTE, OLD), ("notes/b.md", b"beside\n")]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    let starts = pair.pull(|_| {}).await;
    assert_eq!(pair.here.disk(NOTE).as_deref(), Some(PULLED));
    assert_eq!(pair.history(NOTE), shas(&[OLD, PULLED]));
    assert_eq!(starts, 0, "capture started over");

    // The next edits are the person's, the pulled text put back included.
    write_file(pair.here.root(), NOTE, MINE);
    pair.recorded(NOTE, MINE).await;
    write_file(pair.here.root(), NOTE, PULLED);
    pair.recorded(NOTE, PULLED).await;
    assert_eq!(pair.history(NOTE), shas(&[OLD, PULLED, MINE, PULLED]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_edit_made_before_the_look_is_recorded() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    let starts = pair.pull(|root| write_file(root, NOTE, MINE)).await;
    assert_eq!(pair.history(NOTE), shas(&[OLD, PULLED, MINE]));
    assert_eq!(starts, 0, "capture started over");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_old_text_put_back_before_the_look_is_recorded() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    let starts = pair.pull(|root| write_file(root, NOTE, OLD)).await;
    assert_eq!(pair.history(NOTE), shas(&[OLD, PULLED, OLD]));
    assert_eq!(starts, 0, "capture started over");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pulled_file_deleted_before_the_look_is_deleted() {
    let pair = Pair::new(&[(NOTE, OLD), (BESIDE, b"beside\n")]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    pair.pull(|root| std::fs::remove_file(root.join(NOTE)).unwrap())
        .await;
    assert_eq!(pair.head(NOTE), None);
}

const NEW: &str = "notes/new.md";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_pulled_file_is_seen_without_starting_over() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[(NEW, Some(PULLED))]).await;
    let starts = pair.pull(|_| {}).await;
    assert_eq!(pair.history(NEW), shas(&[PULLED]));
    assert_eq!(starts, 0, "capture started over");
    write_file(pair.here.root(), NEW, MINE);
    pair.recorded(NEW, MINE).await;
    assert_eq!(pair.history(NEW), shas(&[PULLED, MINE]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_pulled_file_edited_before_the_look_is_recorded() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[(NEW, Some(PULLED))]).await;
    let starts = pair.pull(|root| write_file(root, NEW, MINE)).await;
    assert_eq!(pair.history(NEW), shas(&[PULLED, MINE]));
    assert_eq!(starts, 0, "capture started over");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_pulled_file_emptied_before_the_look_is_recorded() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[(NEW, Some(PULLED))]).await;
    let starts = pair.pull(|root| write_file(root, NEW, b"")).await;
    assert_eq!(pair.history(NEW), shas(&[PULLED, b""]));
    assert_eq!(starts, 0, "capture started over");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_pulled_file_deleted_before_the_look_is_deleted() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[(NEW, Some(PULLED))]).await;
    let starts = pair
        .pull(|root| std::fs::remove_file(root.join(NEW)).unwrap())
        .await;
    assert_eq!(pair.head(NEW), None);
    assert_eq!(starts, 0, "capture started over");
}

/// The disk has the folder under a name a person gave it, and History keeps its
/// own, because a rule names a file in it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_in_a_folder_the_disk_names_otherwise_keeps_its_path() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    let root = pair.here.root();
    write_file(
        root,
        ".dohc/files.toml",
        b"[[rule]]\npath = \"notes/private/**\"\ntracked = false\n",
    );
    write_file(root, "notes/private/journal.md", b"personal\n");
    look(&pair.here).await;
    std::fs::rename(root.join("notes"), root.join("Notes")).unwrap();
    if !root.join("notes").exists() {
        return;
    }
    look(&pair.here).await;
    pair.send(&[(NOTE, Some(PULLED)), (NEW, Some(PULLED))])
        .await;
    let starts = pair.pull(|root| write_file(root, NOTE, MINE)).await;
    assert_eq!(pair.history(NOTE), shas(&[OLD, PULLED, MINE]));
    assert_eq!(pair.history(NEW), shas(&[PULLED]));
    assert_eq!(pair.head("Notes/a.md"), None);
    assert_eq!(pair.head("Notes/new.md"), None);
    assert_eq!(starts, 0, "capture started over");
}

/// A folder capture has no file in could be a new name for one it knows, so
/// that page checks the whole home, unless the watcher has found it by then.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_in_a_new_folder_is_seen() {
    const FIRST: &str = "plans/first.md";
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[(FIRST, Some(PULLED))]).await;
    pair.pull(|_| {}).await;
    assert_eq!(pair.history(FIRST), shas(&[PULLED]));
    write_file(pair.here.root(), FIRST, MINE);
    pair.recorded(FIRST, MINE).await;
    assert_eq!(pair.history(FIRST), shas(&[PULLED, MINE]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pulled_delete_checks_the_whole_home() {
    let pair = Pair::new(&[(NOTE, OLD), ("notes/b.md", b"beside\n")]).await;
    pair.send(&[(NOTE, None)]).await;
    let starts = pair.pull(|_| {}).await;
    assert_eq!(pair.head(NOTE), None);
    assert_eq!(pair.here.disk(NOTE), None);
    assert_eq!(starts, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_put_back_after_a_pulled_delete_is_recorded() {
    let pair = Pair::new(&[(NOTE, OLD), ("notes/b.md", b"beside\n")]).await;
    pair.send(&[(NOTE, None)]).await;
    pair.pull(|root| write_file(root, NOTE, OLD)).await;
    assert_eq!(pair.head(NOTE), Some(sha(OLD)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pulled_rename_moves_the_file() {
    let pair = Pair::new(&[(NOTE, OLD), ("notes/b.md", b"beside\n")]).await;
    pair.send(&[(NOTE, None), ("notes/renamed.md", Some(OLD))])
        .await;
    pair.pull(|_| {}).await;
    assert_eq!(pair.head(NOTE), None);
    assert_eq!(pair.head("notes/renamed.md"), Some(sha(OLD)));
    write_file(pair.here.root(), "notes/renamed.md", MINE);
    pair.recorded("notes/renamed.md", MINE).await;
    assert_eq!(pair.head(NOTE), None);
}

const IMAGE: &str = "notes/pic.png";

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pulled_image_is_seen_without_starting_over() {
    let (old, pulled, mine) = (b"\x89PNG\xff1", b"\x89PNG\xff22", b"\x89PNG\xff333");
    let pair = Pair::new(&[(NOTE, OLD), (IMAGE, old)]).await;
    pair.send(&[(IMAGE, Some(pulled))]).await;
    let starts = pair.pull(|_| {}).await;
    assert_eq!(pair.history(IMAGE), shas(&[old, pulled]));
    assert_eq!(starts, 0, "capture started over");
    write_file(pair.here.root(), IMAGE, mine);
    pair.recorded(IMAGE, mine).await;
    assert_eq!(pair.history(IMAGE), shas(&[old, pulled, mine]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_image_edited_before_the_look_is_recorded() {
    let (old, pulled, mine) = (b"\x89PNG\xff1", b"\x89PNG\xff22", b"\x89PNG\xff333");
    let pair = Pair::new(&[(NOTE, OLD), (IMAGE, old)]).await;
    pair.send(&[(IMAGE, Some(pulled))]).await;
    let starts = pair.pull(|root| write_file(root, IMAGE, mine)).await;
    assert_eq!(pair.history(IMAGE), shas(&[old, pulled, mine]));
    assert_eq!(starts, 0, "capture started over");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_old_image_put_back_before_the_look_is_recorded() {
    let (old, pulled) = (b"\x89PNG\xff1", b"\x89PNG\xff22");
    let pair = Pair::new(&[(NOTE, OLD), (IMAGE, old)]).await;
    pair.send(&[(IMAGE, Some(pulled))]).await;
    let starts = pair.pull(|root| write_file(root, IMAGE, old)).await;
    assert_eq!(pair.history(IMAGE), shas(&[old, pulled, old]));
    assert_eq!(starts, 0, "capture started over");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_pulled_image_is_seen_without_starting_over() {
    let (pulled, mine) = (b"\x89PNG\xff22", b"\x89PNG\xff333");
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[(IMAGE, Some(pulled))]).await;
    let starts = pair.pull(|_| {}).await;
    assert_eq!(pair.history(IMAGE), shas(&[pulled]));
    assert_eq!(starts, 0, "capture started over");
    write_file(pair.here.root(), IMAGE, mine);
    pair.recorded(IMAGE, mine).await;
    assert_eq!(pair.history(IMAGE), shas(&[pulled, mine]));
}

/// The image may have gone elsewhere if its folder was a link while it was
/// written, so nothing says someone deleted it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pulled_image_that_is_not_there_is_not_recorded_as_deleted() {
    let (old, pulled) = (b"\x89PNG\xff1", b"\x89PNG\xff22");
    for before in [&[(NOTE, OLD), (IMAGE, old)][..], &[(NOTE, OLD)]] {
        let pair = Pair::new(before).await;
        pair.send(&[(IMAGE, Some(pulled))]).await;
        let starts = pair
            .pull(|root| std::fs::remove_file(root.join(IMAGE)).unwrap())
            .await;
        assert_eq!(pair.head(IMAGE), Some(sha(pulled)));
        assert_eq!(starts, 1);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pulled_image_behind_a_link_checks_the_whole_home() {
    const PICTURE: &str = "pics/a.png";
    let (old, pulled) = (b"\x89PNG\xff1", b"\x89PNG\xff22");
    let pair = Pair::new(&[(NOTE, OLD), (PICTURE, old)]).await;
    pair.send(&[(PICTURE, Some(pulled))]).await;
    let elsewhere = ScratchDir::new().unwrap();
    let there = elsewhere.path().join("pics");
    let starts = pair
        .pull(|root| {
            std::fs::rename(root.join("pics"), &there).unwrap();
            link_folder(&root.join("pics"), &there);
        })
        .await;
    assert_eq!(starts, 1);
    remove_link(&pair.here.root().join("pics"));
    look(&pair.here).await;
    assert_eq!(pair.head(PICTURE), Some(sha(pulled)));
}

/// The watcher reports the files before the desktop asks about them.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_look_after_the_watcher_changes_nothing() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[
        (NOTE, Some(PULLED)),
        ("notes/new.md", Some(PULLED)),
        (IMAGE, Some(b"\x89PNG\xff1")),
    ])
    .await;
    let page = pair.apply().await;
    pair.place(&page).await;
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    pair.here.call("capture.flush", json!({})).await;
    let starts = pair.look(&page).await;
    pair.commit(&page).await;
    assert_eq!(pair.history(NOTE), shas(&[OLD, PULLED]));
    assert_eq!(pair.history("notes/new.md"), shas(&[PULLED]));
    assert_eq!(pair.history(IMAGE), shas(&[b"\x89PNG\xff1"]));
    for path in [NOTE, "notes/new.md"] {
        write_file(pair.here.root(), path, MINE);
        pair.recorded(path, MINE).await;
    }
    assert_eq!(starts, 0, "capture started over");
}

/// More files than one scoped scan takes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_page_is_seen_without_starting_over() {
    let paths: Vec<String> = (0..70).map(|n| format!("notes/{n}.md")).collect();
    let old: Vec<_> = paths.iter().map(|path| (path.as_str(), OLD)).collect();
    let new: Vec<_> = paths
        .iter()
        .map(|path| (path.as_str(), Some(PULLED)))
        .collect();
    let pair = Pair::new(&old).await;
    pair.send(&new).await;
    let starts = pair
        .pull(|root| {
            write_file(root, "notes/3.md", OLD);
            write_file(root, "notes/69.md", MINE);
        })
        .await;
    assert_eq!(pair.history("notes/2.md"), shas(&[OLD, PULLED]));
    assert_eq!(pair.history("notes/3.md"), shas(&[OLD, PULLED, OLD]));
    assert_eq!(pair.history("notes/69.md"), shas(&[OLD, PULLED, MINE]));
    assert_eq!(starts, 0, "capture started over");
}

/// An edit elsewhere that nothing has reported yet still reaches History.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_edit_to_another_file_during_a_pull_is_recorded() {
    let pair = Pair::new(&[(NOTE, OLD), ("notes/b.md", b"beside\n")]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    pair.pull(|root| write_file(root, "notes/b.md", b"beside, edited\n"))
        .await;
    pair.recorded("notes/b.md", b"beside, edited\n").await;
    assert_eq!(pair.history(NOTE), shas(&[OLD, PULLED]));
}

/// The version changes after the page's files are written and before the look.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_switch_before_the_look_keeps_both_versions() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    let draft = pair.here.create_version("Draft").await;
    pair.here.switch("main").await.unwrap();
    look(&pair.here).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    let page = pair.apply().await;
    pair.place(&page).await;
    pair.here.switch(&draft).await.unwrap();
    assert_eq!(pair.here.disk(NOTE).as_deref(), Some(OLD));
    pair.look(&page).await;
    pair.commit(&page).await;
    assert_eq!(pair.history(NOTE), shas(&[OLD, PULLED]));
    assert_eq!(
        pair.here.head(&draft, NOTE).map(|(sha256, _)| sha256),
        Some(sha(OLD))
    );
    pair.here.switch("main").await.unwrap();
    assert_eq!(pair.here.disk(NOTE).as_deref(), Some(PULLED));
}

/// The draft doesn't have the file, which is away while the switch looks.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_put_back_after_a_version_switch_is_recorded() {
    let pair = Pair::new(&[(NOTE, OLD), (BESIDE, b"first\n")]).await;
    let draft = pair.here.create_version("Draft").await;
    let file = pair.here.root().join(BESIDE);
    std::fs::remove_file(&file).unwrap();
    look(&pair.here).await;
    pair.here.switch("main").await.unwrap();
    look(&pair.here).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;

    let elsewhere = ScratchDir::new().unwrap();
    let away = elsewhere.path().join("away.md");
    pair.probe.pause_next_version_commit();
    let (switched, ()) = tokio::join!(pair.here.switch(&draft), async {
        pair.probe.wait_until_version_commit_paused().await;
        std::fs::rename(&file, &away).unwrap();
        pair.probe.release_version_commit();
    });
    std::fs::rename(&away, &file).unwrap();
    switched.unwrap();
    let starts = pair.pull(|_| {}).await;
    assert_eq!(
        pair.here.head(&draft, BESIDE).map(|(sha256, _)| sha256),
        Some(sha(b"first\n"))
    );
    assert_eq!(starts, 1);
}

/// dohc stops after the page's files are written and before the look. The page
/// is served again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restart_before_the_look_finishes_the_page() {
    let mut pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[(NOTE, Some(PULLED)), (NEW, Some(PULLED))])
        .await;
    let page = pair.apply().await;
    pair.place(&page).await;
    pair.here.close().await;
    pair.here
        .reopen_on(EngineService::with_capture_apply_probe_for_harness(
            pair.probe.clone(),
        ))
        .await;
    pair.pull(|_| {}).await;
    for (path, expected) in [(NOTE, shas(&[OLD, PULLED])), (NEW, shas(&[PULLED]))] {
        assert_eq!(pair.here.disk(path).as_deref(), Some(PULLED));
        assert_eq!(pair.history(path), expected);
        write_file(pair.here.root(), path, MINE);
        pair.recorded(path, MINE).await;
    }
}

/// A note open on the other device. Its pulled text is written by two jobs.
struct LiveNote {
    session: Value,
    doc: Ydoc,
    claim: Value,
}

impl LiveNote {
    async fn open(pair: &Pair, path: &str) -> Self {
        let opened = pair
            .there
            .call(
                "ydoc.open",
                json!({"versionId": "main", "path": path, "contentKind": "plaintext"}),
            )
            .await;
        Self {
            session: opened["sessionId"].clone(),
            doc: Ydoc::wire(),
            claim: opened["lineageClaimId"].clone(),
        }
    }

    /// Record one edit, and send it.
    async fn send(&mut self, pair: &Pair, update: Vec<u8>) {
        let update = base64::engine::general_purpose::STANDARD.encode(update);
        let recorded = pair
            .there
            .call(
                "ydoc.recordUpdate",
                json!({
                    "expectedLineageClaimId": self.claim,
                    "sessionId": self.session,
                    "updateBase64": update,
                }),
            )
            .await;
        self.claim = recorded["lineageClaimId"].clone();
        pair.there
            .call("ydoc.settle", json!({"sessionId": self.session}))
            .await;
        push(&pair.there, &pair.relay).await;
    }
}

/// The first page's text put back over the second page's, before capture has
/// looked at the second.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_earlier_live_text_put_back_before_the_look_is_recorded() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    let mut live = LiveNote::open(&pair, NEW).await;
    let first = live.doc.plaintext_insert(0, "First");
    live.send(&pair, first).await;
    pair.pull(|_| {}).await;
    assert_eq!(pair.here.disk(NEW).as_deref(), Some(&b"First"[..]));

    let second = live.doc.plaintext_insert(5, ", second");
    live.send(&pair, second).await;
    let starts = pair.pull(|root| write_file(root, NEW, b"First")).await;
    pair.recorded(NEW, b"First").await;
    // A live edit's text can be in History twice, from its edits and its save.
    let mut history = pair.history(NEW);
    history.dedup();
    assert_eq!(history, shas(&[b"First", b"First, second", b"First"]));
    assert_eq!(starts, 0, "capture started over");
}

const BESIDE: &str = "notes/b.md";

/// dohc saved another file just before the look, and someone put its old text
/// back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_dohc_just_saved_can_be_put_back_before_the_look() {
    let pair = Pair::new(&[(NOTE, OLD), (BESIDE, b"first\n")]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    let page = pair.apply().await;
    pair.place(&page).await;
    pair.here
        .write_text("main", BESIDE, "second\n", "local-file")
        .await;
    assert_eq!(pair.here.disk(BESIDE).as_deref(), Some(&b"second\n"[..]));
    write_file(pair.here.root(), BESIDE, b"first\n");
    let starts = pair.look(&page).await;
    pair.commit(&page).await;
    assert_eq!(
        pair.history(BESIDE),
        shas(&[b"first\n", b"second\n", b"first\n"])
    );
    assert_eq!(starts, 0, "capture started over");
}

const MOVED: &str = "notes/moved.png";
const RENAME: &str = "dohc-operation:rename";

impl Pair {
    /// Pull one page, with `change` made in dohc on this device before the look.
    async fn pull_after(&self, change: impl Future<Output = ()>) -> u64 {
        let page = self.apply().await;
        self.place(&page).await;
        change.await;
        let starts = self.look(&page).await;
        self.commit(&page).await;
        starts
    }

    async fn delete(&self, path: &str) {
        self.here
            .call(
                "versionedText.delete",
                json!({"versionId": "main", "path": path, "origin": "local-file"}),
            )
            .await;
        let _ = std::fs::remove_file(self.here.root().join(path));
    }

    /// Save text without putting it on disk.
    async fn save_to_history(&self, path: &str, text: &str) {
        self.here
            .call(
                "versionedText.write",
                json!({"versionId": "main", "path": path, "text": text, "origin": "api"}),
            )
            .await;
    }

    /// Rename the image in dohc, as one operation that can be undone.
    async fn rename_image(&self) {
        let hold = self
            .here
            .call("capture.hold", json!({"operationId": RENAME}))
            .await["holdId"]
            .clone();
        let root = self.here.root();
        std::fs::rename(root.join(IMAGE), root.join(MOVED)).unwrap();
        self.here
            .call(
                "versionedText.rename",
                json!({
                    "versionId": "main", "origin": "api", "fromPath": IMAGE, "toPath": MOVED,
                    "captureHoldId": hold,
                }),
            )
            .await;
        self.here
            .call("capture.release", json!({"holdId": hold}))
            .await;
        look(&self.here).await;
    }

    async fn undo_rename(&self) {
        call_keyed(
            &self.here.transport,
            &self.here.handle,
            900,
            "history.undo",
            "undo-rename",
            json!({"operationId": RENAME}),
        )
        .await;
    }

    /// The next page is read by name again.
    async fn starts_over_no_more(&self) {
        self.send(&[(NOTE, Some(MINE))]).await;
        let starts = self.pull(|_| {}).await;
        assert_eq!(starts, 0, "capture started over");
    }
}

/// dohc saved a new file just before the look, and then deleted it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_dohc_saved_and_deleted_starts_capture_over_once() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    let starts = pair
        .pull_after(async {
            pair.here
                .write_text("main", BESIDE, "short\n", "local-file")
                .await;
            pair.delete(BESIDE).await;
        })
        .await;
    assert_eq!(pair.head(BESIDE), None);
    assert_eq!(pair.history(NOTE), shas(&[OLD, PULLED]));
    assert_eq!(starts, 1);
    pair.starts_over_no_more().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_deleted_in_dohc_can_be_put_back_before_the_look() {
    let pair = Pair::new(&[(NOTE, OLD), (BESIDE, b"first\n")]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    let starts = pair
        .pull_after(async {
            pair.delete(BESIDE).await;
            write_file(pair.here.root(), BESIDE, b"first\n");
        })
        .await;
    assert_eq!(pair.head(BESIDE), Some(sha(b"first\n")));
    assert_eq!(starts, 1);
    pair.starts_over_no_more().await;
}

/// A folder's marker saved to History alone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_marker_saved_in_dohc_starts_capture_over_once() {
    // The second is another way to write the same name.
    for marker in ["notes/.dohc-access", "notes/%2edohc-access"] {
        let pair = Pair::new(&[(NOTE, OLD)]).await;
        pair.send(&[(NOTE, Some(PULLED))]).await;
        let starts = pair
            .pull_after(async {
                pair.save_to_history(marker, "{}\n").await;
            })
            .await;
        assert_eq!(pair.head("notes/.dohc-access"), None);
        assert_eq!(starts, 1);
        pair.starts_over_no_more().await;
    }
}

/// The same text dohc once deleted there, with no file on disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_saved_to_history_alone_is_kept() {
    const TOP: &str = "top.md";
    let pair = Pair::new(&[(NOTE, OLD), (TOP, b"first\n")]).await;
    pair.here
        .call(
            "versionedText.delete",
            json!({
                "versionId": "main", "path": TOP, "origin": "api",
                "expectedSha256": sha(b"first\n"),
            }),
        )
        .await;
    assert_eq!(pair.here.disk(TOP), None);
    pair.send(&[(NOTE, Some(PULLED))]).await;
    assert_eq!(pair.pull(|_| {}).await, 1);
    pair.save_to_history(TOP, "first\n").await;
    pair.send(&[(NOTE, Some(MINE))]).await;
    pair.pull(|_| {}).await;
    assert_eq!(pair.here.disk(TOP), None);
    assert_eq!(pair.head(TOP), Some(sha(b"first\n")));
}

/// The undo has begun, and has yet to change anything.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_during_an_undo_starts_capture_over() {
    let pair = Pair::new(&[(NOTE, OLD), (IMAGE, b"\x89PNG\xff1")]).await;
    pair.rename_image().await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    pair.probe.pause_next_undo_after_fence();
    let during = async {
        pair.probe.wait_until_undo_after_fence_paused().await;
        let starts = pair.pull(|_| {}).await;
        pair.probe.release_undo_after_fence();
        starts
    };
    let ((), starts) = tokio::join!(pair.undo_rename(), during);
    assert_eq!(starts, 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_image_saved_in_dohc_can_be_put_back_before_the_look() {
    let (old, new) = (b"\x89PNG\xff1", b"\x89PNG\xff22");
    let pair = Pair::new(&[(NOTE, OLD), (IMAGE, old)]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    let starts = pair
        .pull_after(async {
            pair.here
                .call(
                    "versionedBinary.write",
                    json!({"versionId": "main", "path": IMAGE, "bytes": new, "origin": "api"}),
                )
                .await;
            write_file(pair.here.root(), IMAGE, old);
        })
        .await;
    assert_eq!(pair.history(IMAGE), shas(&[old, new, old]));
    assert_eq!(starts, 1);
    pair.starts_over_no_more().await;
}

/// Two pages close together: `edit` changes another file before the first
/// page's look, and the second page brings that file from the other device.
/// Capture fails to record the first `failures` times it tries in between.
async fn another_file_before_the_next_page(
    failures: u32,
    edit: impl FnOnce(&std::path::Path),
) -> Pair {
    let pair = Pair::new(&[(NOTE, OLD), (BESIDE, b"first\n")]).await;
    pair.send(&[(BESIDE, Some(b"second\n"))]).await;
    pair.pull(|_| {}).await;
    // Let the watcher finish with that page.
    tokio::time::sleep(Duration::from_millis(1_500)).await;
    look(&pair.here).await;

    pair.send(&[(NOTE, Some(PULLED))]).await;
    write_file(pair.there.root(), BESIDE, b"theirs\n");
    look(&pair.there).await;
    pair.there
        .call("sync.push", json!({"workspaceId": WS}))
        .await;
    pair.pull(edit).await;
    pair.probe.fail_next_applies_before_worker(failures);
    publish_pushed_ops(&pair.relay, WS, &pair.there.scratch);
    pair.pull(|_| {}).await;
    pair
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_put_back_is_recorded_before_the_next_page() {
    for failures in [0, 2] {
        let pair = another_file_before_the_next_page(failures, |root| {
            write_file(root, BESIDE, b"first\n");
        })
        .await;
        assert_eq!(pair.here.disk(BESIDE).as_deref(), Some(&b"first\n"[..]));
        assert_eq!(pair.head(BESIDE), Some(sha(b"first\n")));
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_deleted_file_is_recorded_before_the_next_page() {
    let pair = another_file_before_the_next_page(0, |root| {
        std::fs::remove_file(root.join(BESIDE)).unwrap();
    })
    .await;
    assert_eq!(pair.here.disk(BESIDE), None);
    assert_eq!(pair.head(BESIDE), None);
}

/// A page still applies while capture can't record an edit to another file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_is_applied_while_capture_cannot_record() {
    let pair = Pair::new(&[(NOTE, OLD), (BESIDE, b"first\n")]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    let page = pair.apply().await;
    pair.place(&page).await;
    pair.probe.fail_next_applies_before_worker(u32::MAX);
    write_file(pair.here.root(), BESIDE, b"mine\n");
    let failed = pair
        .here
        .call("capture.reconcile", json!({"paths": page.paths()}))
        .await;
    assert_eq!(failed["settled"], false, "{failed}");
    // The page did not finish, so it is pulled again. An agent can start too.
    let page = pair.apply().await;
    pair.here
        .call("capture.setAuthor", json!({"author": null}))
        .await;
    pair.probe.fail_next_applies_before_worker(0);
    pair.place(&page).await;
    pair.look(&page).await;
    pair.commit(&page).await;
    look(&pair.here).await;
    assert_eq!(pair.history(BESIDE), shas(&[b"first\n", b"mine\n"]));
    assert_eq!(pair.history(NOTE), shas(&[OLD, PULLED]));
}

/// Capture starts over after several pages, and the next one still applies.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_after_capture_starts_over_is_applied() {
    let pair = Pair::new(&[(NOTE, OLD)]).await;
    for text in [MINE, OLD, MINE, PULLED] {
        pair.send(&[(NOTE, Some(text))]).await;
        pair.pull(|_| {}).await;
    }
    look(&pair.here).await;
    pair.send(&[(NOTE, Some(OLD))]).await;
    let starts = pair.pull(|_| {}).await;
    assert_eq!(pair.head(NOTE), Some(sha(OLD)));
    assert_eq!(starts, 0, "capture started over");
}

/// An edit made before the look is not an agent's that starts after it,
/// whichever call names the agent.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_edit_before_the_look_is_not_credited_to_a_later_agent() {
    let agent =
        json!({"kind": "agent", "agentId": "agent", "onBehalfOf": "person", "agentRunId": "run"});
    for reopens in [false, true] {
        credited_before_the_look(&agent, reopens).await;
    }
}

async fn credited_before_the_look(agent: &Value, reopens: bool) {
    let pair = Pair::new(&[(NOTE, OLD), (BESIDE, b"beside\n")]).await;
    pair.send(&[(NOTE, Some(PULLED))]).await;
    pair.pull(|root| write_file(root, BESIDE, b"mine\n")).await;
    let (method, params) = if reopens {
        (
            "workspace.open",
            json!({
                "rootDir": pair.here.root().to_string_lossy(),
                "workspaceId": WS,
                "relay": pair.here.relay,
                "captureAuthor": agent,
            }),
        )
    } else {
        ("capture.setAuthor", json!({"author": agent}))
    };
    pair.here.call(method, params).await;
    pair.recorded(BESIDE, b"mine\n").await;
    let db = Connection::open(engine_db_path(&pair.here.scratch).unwrap()).unwrap();
    let author: Option<String> = db
        .query_row(
            "SELECT author_json FROM moments WHERE path = ?1 AND after_blob_sha256 = ?2",
            [BESIDE, &sha(b"mine\n")],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        !author.unwrap_or_default().contains("agent"),
        "credited to the agent"
    );
}
