//! A folder renamed only in case has one name in History and on every synced
//! device's disk, each file stays one file, and nothing reads as deleted.
use super::*;
use crate::capture_after_switch::{Home, WS, store};

const DOCS: [&str; 4] = ["docs/a.md", "docs/b.md", "docs/pic.png", "docs/sub/c.md"];
const RENAMED: [&str; 4] = ["Docs/a.md", "Docs/b.md", "Docs/pic.png", "Docs/sub/c.md"];

async fn device(relay: &FakeRelay) -> Home {
    let home = Home::on_relay(json!({
        "baseUrl": relay.base_url,
        "bearerToken": BEARER,
        "allowInsecureLoopbackForTests": true,
    }))
    .await;
    home.call("versions.ensureMain", json!({"workspaceId": WS}))
        .await;
    home.call("sync.claim", json!({"workspaceId": WS})).await;
    home
}

pub(super) async fn push(home: &Home, relay: &FakeRelay) {
    while home.call("sync.push", json!({"workspaceId": WS})).await["hasMore"] == true {}
    publish_pushed_ops(relay, WS, &home.scratch);
}

async fn pull(home: &Home) {
    let mut id = 10_000;
    pull_materialize_and_commit(&home.transport, &home.handle, &mut id, WS).await;
    settled(home).await;
}

/// Wait until capture has nothing left to do and is well. Unlike [`look`], this
/// does not start it afresh: it has to notice by itself what History renamed.
async fn settled(home: &Home) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    loop {
        let flushed = home.call("capture.flush", json!({})).await;
        if flushed["settled"] == true && flushed["degraded"] == false {
            return;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "no settle: {flushed}"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// [`Home::look`], after which capture is well.
pub(super) async fn look(home: &Home) {
    home.look().await;
    settled(home).await;
}

/// Apply a pull to History, and leave the disk for the step after it.
pub(super) async fn apply_pull(home: &Home) -> Value {
    let params = json!({"workspaceId": WS});
    call(
        &home.transport,
        &home.handle,
        &mut 11_000,
        "sync.applyPull",
        params,
    )
    .await
}

/// Send what each device has to the other until neither has news.
pub(super) async fn sync(relay: &FakeRelay, here: &Home, there: &Home) {
    for _ in 0..3 {
        push(here, relay).await;
        pull(there).await;
        push(there, relay).await;
        pull(here).await;
    }
}

/// Every file on disk below the workspace, as the disk spells it.
pub(super) fn files(home: &Home) -> Vec<String> {
    fn walk(dir: &std::path::Path, below: &str, found: &mut Vec<String>) {
        for entry in std::fs::read_dir(dir).expect("list").map(Result::unwrap) {
            let name = entry.file_name().to_string_lossy().into_owned();
            if below.is_empty() && name.starts_with('.') {
                continue;
            }
            let path = format!("{below}{name}");
            if entry.file_type().expect("type").is_dir() {
                walk(&entry.path(), &format!("{path}/"), found);
            } else {
                found.push(path);
            }
        }
    }
    let mut found = Vec::new();
    walk(home.root(), "", &mut found);
    found.sort();
    found
}

fn rows(home: &Home, sql: &str, version: &str) -> Vec<String> {
    store(home)
        .prepare(sql)
        .expect("query")
        .query_map([WS, version], |row| row.get(0))
        .expect("query")
        .collect::<Result<_, _>>()
        .expect("rows")
}

/// Every file the version has in History, protected ones included.
pub(super) fn history(home: &Home, version: &str) -> Vec<String> {
    rows(
        home,
        "SELECT path FROM path_aliases WHERE workspace_id = ?1 AND version_id = ?2 \
         UNION ALL SELECT path FROM secret_files WHERE workspace_id = ?1 AND version_id = ?2 \
         ORDER BY path",
        version,
    )
}

fn object_ids(home: &Home, version: &str) -> Vec<String> {
    rows(
        home,
        "SELECT object_id FROM path_aliases WHERE workspace_id = ?1 AND version_id = ?2 \
         ORDER BY object_id",
        version,
    )
}

/// Each rename History has, by its new name, with the group it belongs to.
fn renames(home: &Home, version: &str) -> Vec<(String, Option<String>)> {
    store(home)
        .prepare(
            "SELECT path, metadata_correlation_id FROM moments \
             WHERE workspace_id = ?1 AND version_id = ?2 AND operation = 'rename' ORDER BY path",
        )
        .expect("query")
        .query_map([WS, version], |row| Ok((row.get(0)?, row.get(1)?)))
        .expect("query")
        .collect::<Result<_, _>>()
        .expect("rows")
}

fn deletions(home: &Home, version: &str) -> Vec<String> {
    rows(
        home,
        "SELECT path FROM moments WHERE workspace_id = ?1 AND version_id = ?2 \
           AND operation = 'delete'",
        version,
    )
}

/// History has these files and no other, and never recorded one as deleted.
fn assert_history(home: &Home, version: &str, expected: &[&str]) {
    assert_eq!(history(home, version), expected, "History of {version}");
    assert!(
        deletions(home, version).is_empty(),
        "recorded as deleted: {:?}",
        deletions(home, version)
    );
}

pub(super) fn text(home: &Home, path: &str) -> String {
    String::from_utf8(
        home.disk(path)
            .unwrap_or_else(|| panic!("{path} is on disk")),
    )
    .expect("text")
}

/// Whether History's head at `path` has the bytes on disk.
fn assert_recorded(home: &Home, version: &str, path: &str, bytes: &str) {
    assert_eq!(
        home.head(version, path).map(|(sha, _)| sha),
        Some(crate::capture_after_switch::sha(bytes.as_bytes())),
        "{path} in {version}"
    );
}

/// These tests put one folder under two spellings, so they need a disk that
/// ignores case, as Windows and macOS have.
pub(super) fn disk_ignores_case(home: &Home) -> bool {
    std::fs::create_dir(home.root().join("probe")).expect("probe");
    let ignores = home.root().join("PROBE").is_dir();
    std::fs::remove_dir(home.root().join("probe")).expect("probe");
    ignores
}

pub(super) fn rename_on_disk(home: &Home, from: &str, to: &str) {
    std::fs::rename(home.root().join(from), home.root().join(to)).expect("rename on disk");
}

/// Record each rename in History, as the app does once the disk has changed.
async fn record_renames(home: &Home, version: &str, files: &[(&str, &str)]) {
    for (from, to) in files {
        home.call(
            "versionedText.rename",
            json!({"versionId": version, "fromPath": from, "toPath": to, "origin": "api"}),
        )
        .await;
    }
}

/// Rename the folder as the app does: capture is held while the disk changes,
/// then History records each file.
pub(super) async fn rename_in_app(home: &Home, version: &str, files: &[(&str, &str)]) {
    rename_in_app_unseen(home, version, files).await;
    settled(home).await;
}

/// [`rename_in_app`], going on before capture has looked at the disk.
async fn rename_in_app_unseen(home: &Home, version: &str, files: &[(&str, &str)]) {
    let folder = |path: &str| path.split('/').next().expect("folder").to_owned();
    let (from, to) = files[0];
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    rename_on_disk(home, &folder(from), &folder(to));
    record_renames(home, version, files).await;
    home.call("capture.release", json!({"holdId": hold})).await;
}

/// Wait until `now` gives exactly these files.
async fn wait_for(what: &str, now: impl Fn() -> Vec<String>, expected: &[&str]) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while now() != expected {
        assert!(
            tokio::time::Instant::now() < deadline,
            "{what} has {:?}, expected {expected:?}",
            now()
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// A folder follows History shortly after the look that found it under another
/// name.
async fn wait_for_files(home: &Home, expected: &[&str]) {
    wait_for("the disk", || files(home), expected).await;
}

/// Capture records a change on disk by itself.
pub(super) async fn wait_for_history(home: &Home, expected: &[&str]) {
    wait_for("History", || history(home, "main"), expected).await;
}

/// A person renames the folder outside dohc while a page in it is open. History
/// keeps the old name until the page closes, and the disk has the new one.
async fn rename_outside_with_a_page_open(home: &Home, from: &str, to: &str) -> Value {
    let page = open_page(home, &format!("{from}/sub/c.md")).await;
    let before = history(home, "main");
    rename_on_disk(home, from, to);
    look(home).await;
    assert_eq!(history(home, "main"), before);
    assert!(files(home).iter().any(|file| file.starts_with(to)));
    page
}

/// Forget what the disk called its folders when dohc last looked. The
/// workspace is closed.
#[cfg(windows)]
fn forget_disk_names(home: &Home) {
    std::fs::remove_file(home.root().join(".dohc/engine/capture-stat-hints")).expect("the record");
}

fn pairs() -> Vec<(&'static str, &'static str)> {
    DOCS.into_iter().zip(RENAMED).collect()
}

async fn fill(home: &Home) {
    write_file(home.root(), "docs/pic.png", &[137, 80, 78, 71, 0, 1, 2]);
    for file in ["docs/a.md", "docs/b.md", "docs/sub/c.md"] {
        home.write_text("main", file, &format!("{file}\n"), "api")
            .await;
    }
    look(home).await;
}

pub(super) async fn two_devices(relay: &FakeRelay) -> (Home, Home) {
    let here = device(relay).await;
    let there = device(relay).await;
    fill(&here).await;
    push(&here, relay).await;
    pull(&there).await;
    assert_history(&there, "main", &DOCS);
    assert_eq!(files(&there), DOCS);
    (here, there)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_renamed_in_the_app_has_its_new_name_on_every_device() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    rename_in_app(&here, "main", &pairs()).await;
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        wait_for_files(home, &RENAMED).await;
        assert_history(home, "main", &RENAMED);
    }

    // Later work on either device reaches the same files.
    write_file(there.root(), "Docs/a.md", b"edited there\n");
    look(&there).await;
    here.write_text("main", "Docs/sub/c.md", "edited here\n", "api")
        .await;
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        assert_eq!(text(home, "Docs/a.md"), "edited there\n");
        assert_eq!(text(home, "Docs/sub/c.md"), "edited here\n");
        assert_history(home, "main", &RENAMED);
    }

    // Renamed back, it follows back.
    let back: Vec<_> = pairs().into_iter().map(|(old, new)| (new, old)).collect();
    rename_in_app(&here, "main", &back).await;
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        wait_for_files(home, &DOCS).await;
        assert_history(home, "main", &DOCS);
    }
    here.close().await;
    there.close().await;
}

/// Rename a file in History, and again with the same request, as when the first
/// answer was lost.
async fn rename_twice(home: &Home, id: u64, from: &str, to: &str) {
    let ask = |again: u64| {
        call_keyed(
            &home.transport,
            &home.handle,
            id + again,
            "versionedText.rename",
            from,
            json!({"versionId": "main", "fromPath": from, "toPath": to, "origin": "api"}),
        )
    };
    let first = ask(0).await;
    let again = ask(1).await;
    assert_eq!(again["moment"], first["moment"], "{from}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rename_asked_for_again_is_answered_as_before() {
    let home = Home::new().await;
    fill(&home).await;
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    rename_on_disk(&home, "docs", "Docs");
    for (id, (from, to)) in (20_000..).step_by(2).zip(pairs()) {
        rename_twice(&home, id, from, to).await;
    }
    home.call("capture.release", json!({"holdId": hold})).await;
    settled(&home).await;
    assert_history(&home, "main", &RENAMED);
    if !disk_ignores_case(&home) {
        return;
    }

    // And inside a folder the disk names otherwise, here while a page is open.
    let page = open_page(&home, "Docs/a.md").await;
    rename_on_disk(&home, "Docs", "DOCS");
    look(&home).await;
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    rename_on_disk(&home, "DOCS/sub", "DOCS/Sub");
    rename_twice(&home, 21_000, "DOCS/sub/c.md", "DOCS/Sub/c.md").await;
    home.call("capture.release", json!({"holdId": hold})).await;
    settled(&home).await;
    assert_history(
        &home,
        "main",
        &["Docs/Sub/c.md", "Docs/a.md", "Docs/b.md", "Docs/pic.png"],
    );
    close_page(&home, &page, false).await;
    home.close().await;
}

/// The folder is new since capture last read the names, and has a file changed
/// and one deleted right after the rename.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_folder_renamed_in_the_app_keeps_recording_changes() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    let with = |new: &[&'static str]| {
        let mut all = [new, &DOCS].concat();
        all.sort();
        all
    };
    for file in ["new/x.md", "new/y.md", "new/z.md"] {
        write_file(here.root(), file, b"new\n");
    }
    wait_for_history(&here, &with(&["new/x.md", "new/y.md", "new/z.md"])).await;
    let renames = [
        ("new/x.md", "New/x.md"),
        ("new/y.md", "New/y.md"),
        ("new/z.md", "New/z.md"),
    ];
    rename_in_app(&here, "main", &renames).await;
    write_file(here.root(), "New/y.md", b"changed\n");
    std::fs::remove_file(here.root().join("New/x.md")).expect("delete");
    let left = with(&["New/y.md", "New/z.md"]);
    wait_for_history(&here, &left).await;
    settled(&here).await;
    assert_recorded(&here, "main", "New/y.md", "changed\n");
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        wait_for_files(home, &left).await;
        assert_eq!(history(home, "main"), left);
        assert_eq!(text(home, "New/y.md"), "changed\n");
    }
    here.close().await;
    there.close().await;
}

/// A folder that is new since capture last read the names is renamed in
/// History alone, as an agent can, so nothing on disk tells capture to look.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rename_that_changes_nothing_on_disk_is_noticed() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    look(&home).await;
    for file in DOCS {
        write_file(home.root(), file, b"new\n");
    }
    wait_for_history(&home, &DOCS).await;
    settled(&home).await;
    record_renames(&home, "main", &pairs()).await;
    wait_for_files(&home, &RENAMED).await;
    settled(&home).await;
    assert_history(&home, "main", &RENAMED);
    home.close().await;
}

/// The folder is on disk, empty, under another name than the one the other
/// device's files arrive in.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn files_that_arrive_in_an_empty_folder_are_listed_once() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&there) {
        return;
    }
    std::fs::create_dir(there.root().join("made")).expect("folder");
    settled(&there).await;
    here.write_text("main", "Made/x.md", "x\n", "api").await;
    push(&here, &relay).await;
    pull(&there).await;
    let all = [
        "Made/x.md",
        "docs/a.md",
        "docs/b.md",
        "docs/pic.png",
        "docs/sub/c.md",
    ];
    wait_for_files(&there, &all).await;
    settled(&there).await;
    assert_history(&there, "main", &all);
    here.close().await;
    there.close().await;
}

/// The other device's rename arrives while capture is about to record an edit
/// inside the folder, which it read under the old name.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rename_that_arrives_during_a_look_adds_no_second_name() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, mut there) = two_devices(&relay).await;
    there.close().await;
    let probe = dohc_workspace_engine::CaptureApplyProbe::default();
    there
        .reopen_on(EngineService::with_capture_apply_probe_for_harness(
            probe.clone(),
        ))
        .await;
    rename_in_app(&here, "main", &pairs()).await;
    push(&here, &relay).await;
    probe.pause_next_apply_worker();
    write_file(there.root(), "docs/a.md", b"edited there\n");
    probe.wait_until_apply_worker_paused().await;
    {
        let mut arriving = std::pin::pin!(apply_pull(&there));
        // Long enough for a pull that does not wait for the look.
        let early = tokio::time::timeout(Duration::from_secs(2), &mut arriving).await;
        probe.release_apply_worker();
        if early.is_err() {
            arriving.await;
        }
    }
    sync(&relay, &here, &there).await;
    let kept = history(&there, "main");
    assert_eq!(kept.len(), DOCS.len(), "{kept:?}");
    assert!(deletions(&there, "main").is_empty());
    assert_eq!(files(&there).len(), DOCS.len(), "{:?}", files(&there));
    let edited = kept
        .iter()
        .find(|path| path.eq_ignore_ascii_case("docs/a.md"))
        .expect("the edited file");
    assert_recorded(&there, "main", edited, "edited there\n");
    here.close().await;
    there.close().await;
}

/// A protected file and an ignored one that only this device has go with their
/// folder, and the protected one stays the file it is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn files_only_one_device_has_go_with_their_folder() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&there) {
        return;
    }
    write_file(there.root(), "docs/.env", b"KEY=there\n");
    write_file(there.root(), "docs/node_modules/x.js", b"built\n");
    look(&there).await;
    rename_in_app(&here, "main", &pairs()).await;
    push(&here, &relay).await;
    pull(&there).await;
    let mut all = vec!["Docs/.env", "Docs/node_modules/x.js"];
    all.extend(RENAMED);
    all.sort();
    wait_for_files(&there, &all).await;
    write_file(there.root(), "Docs/.env", b"KEY=changed\n");
    look(&there).await;
    let kept = history(&there, "main");
    assert_eq!(kept.len(), RENAMED.len() + 1, "{kept:?}");
    assert!(deletions(&there, "main").is_empty());
    assert_eq!(text(&there, "Docs/.env"), "KEY=changed\n");
    here.close().await;
    there.close().await;
}

/// The other device's file arrives under the folder's earlier name, where this
/// device has only a protected one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_that_arrives_beside_a_protected_one_is_listed_once() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&here) {
        return;
    }
    write_file(here.root(), "docs/config/.env", b"KEY=here\n");
    look(&here).await;
    // The person has unlocked protected files on the other device.
    let key = ".dohc/engine/secret.key";
    std::fs::copy(here.root().join(key), there.root().join(key)).expect("share the key");
    write_file(there.root(), "docs/config/peer.md", b"peer\n");
    look(&there).await;
    push(&there, &relay).await;
    rename_in_app(&here, "main", &pairs()).await;
    pull(&here).await;
    let mut all = RENAMED.to_vec();
    all.extend(["docs/config/.env", "docs/config/peer.md"]);
    assert_history(&here, "main", &all);

    sync(&relay, &here, &there).await;
    let mut on_disk = RENAMED.to_vec();
    on_disk.extend(["Docs/config/.env", "Docs/config/peer.md"]);
    on_disk.sort();
    for home in [&here, &there] {
        assert_history(home, "main", &all);
        wait_for_files(home, &on_disk).await;
        assert_eq!(text(home, "Docs/config/peer.md"), "peer\n");
        assert_eq!(text(home, "Docs/config/.env"), "KEY=here\n");
    }
    here.close().await;
    there.close().await;
}

/// The app records its rename for the files it can name and leaves protected ones
/// to capture. They do not take the folder's old name back, however many.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_with_more_protected_files_than_others_keeps_its_new_name() {
    let mut home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    home.write_text("main", "docs/readme.md", "read\n", "api")
        .await;
    write_file(home.root(), "docs/.env", b"KEY=one\n");
    write_file(home.root(), "docs/.env.local", b"KEY=two\n");
    write_file(home.root(), "docs/config/.env", b"KEY=three\n");
    look(&home).await;
    rename_in_app(&home, "main", &[("docs/readme.md", "Docs/readme.md")]).await;
    // Files made since are no reason to rename it either, even in a folder that
    // had only a protected file.
    write_file(home.root(), "Docs/config/made.md", b"made\n");
    write_file(home.root(), "Docs/config/more.md", b"more\n");
    let recorded = [
        "Docs/config/made.md",
        "Docs/config/more.md",
        "Docs/readme.md",
        "docs/.env",
        "docs/.env.local",
        "docs/config/.env",
    ];
    wait_for_history(&home, &recorded).await;
    settled(&home).await;
    home.close().await;
    home.reopen().await;
    settled(&home).await;
    let mut on_disk = recorded.map(|path| path.replace("docs", "Docs"));
    on_disk.sort();
    assert_eq!(files(&home), on_disk);
    assert_history(&home, "main", &recorded);
    home.close().await;
}

/// The rename and an edit arrive together, and the files over several pulls.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rename_that_arrives_in_parts_ends_with_one_name() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    let hold = here.call("capture.hold", json!({})).await["holdId"].clone();
    rename_on_disk(&here, "docs", "Docs");
    for (from, to) in pairs() {
        record_renames(&here, "main", &[(from, to)]).await;
        if to == "Docs/a.md" {
            here.write_text("main", to, "edited with the rename\n", "api")
                .await;
        }
        push(&here, &relay).await;
        pull(&there).await;
        assert_eq!(history(&there, "main").len(), DOCS.len());
        assert_eq!(files(&there).len(), DOCS.len());
    }
    here.call("capture.release", json!({"holdId": hold})).await;
    look(&here).await;
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        wait_for_files(home, &RENAMED).await;
        assert_history(home, "main", &RENAMED);
        assert_eq!(text(home, "Docs/a.md"), "edited with the rename\n");
    }
    here.close().await;
    there.close().await;
}

/// Keep a file or folder open as a program does that lets others read and write
/// it but not rename it. Windows then refuses to rename any folder above it.
#[cfg(windows)]
fn keep_open(home: &Home, path: &str) -> std::fs::File {
    use std::os::windows::fs::OpenOptionsExt as _;
    const FILE_SHARE_READ_WRITE: u32 = 3;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    std::fs::OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(home.root().join(path))
        .expect("keep it open")
}

/// A terminal is in the folder, or in one inside it.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_in_use_keeps_working_and_is_renamed_once_free() {
    for (used, stops) in [("docs", false), ("docs/sub", true)] {
        let relay = FakeRelay::start(RelayState::default());
        let (here, mut there) = two_devices(&relay).await;
        let open = keep_open(&there, used);
        rename_in_app(&here, "main", &pairs()).await;
        sync(&relay, &here, &there).await;
        // The disk waits. History has the new name, once.
        assert_eq!(files(&there), DOCS, "{used} open");
        assert_history(&there, "main", &RENAMED);

        // Work in the folder goes on, whichever name it uses.
        write_file(there.root(), "docs/new.md", b"made while waiting\n");
        write_file(there.root(), "docs/b.md", b"edited while waiting\n");
        look(&there).await;
        assert_recorded(&there, "main", "Docs/b.md", "edited while waiting\n");
        there
            .write_text("main", "docs/a.md", "saved by its old name\n", "local-file")
            .await;
        here.write_text("main", "Docs/sub/c.md", "sent while waiting\n", "api")
            .await;
        sync(&relay, &here, &there).await;
        let with_new = [
            "Docs/a.md",
            "Docs/b.md",
            "Docs/new.md",
            "Docs/pic.png",
            "Docs/sub/c.md",
        ];
        for home in [&here, &there] {
            assert_history(home, "main", &with_new);
            assert_eq!(text(home, "Docs/a.md"), "saved by its old name\n");
            assert_eq!(text(home, "Docs/b.md"), "edited while waiting\n");
            assert_eq!(text(home, "Docs/new.md"), "made while waiting\n");
            assert_eq!(text(home, "Docs/sub/c.md"), "sent while waiting\n");
        }
        assert!(files(&there).iter().all(|file| file.starts_with("docs/")));

        // Once it is free, nobody has to ask for the rename, and dohc
        // remembers it across a restart.
        if stops {
            // The next start knows the names of files that were still for a
            // moment.
            there.settle(&files(&there).iter().map(String::as_str).collect::<Vec<_>>());
            look(&there).await;
            there.close().await;
            drop(open);
            there.reopen().await;
        } else {
            drop(open);
        }
        wait_for_files(&there, &with_new).await;
        look(&there).await;
        assert_eq!(files(&there), with_new);
        assert_history(&there, "main", &with_new);
        here.close().await;
        there.close().await;
    }
}

/// A pull cannot replace a file a program keeps from being renamed. It fails,
/// as it does for any change to that file, and finishes once the file is free.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_pull_that_an_open_file_stops_finishes_once_it_is_free() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    let open = keep_open(&there, "docs/b.md");
    rename_in_app(&here, "main", &pairs()).await;
    push(&here, &relay).await;
    let pulled = apply_pull(&there).await;
    let cursor = json!({"workspaceId": WS, "pendingCursor": pulled["pendingCursor"]});
    there
        .try_call("sync.materializePendingCursor", cursor)
        .await
        .expect_err("the file is open");
    for _ in 0..2 {
        look(&there).await;
    }
    assert_history(&there, "main", &RENAMED);
    assert_eq!(files(&there).len(), DOCS.len(), "{:?}", files(&there));
    assert_eq!(text(&there, "docs/b.md"), "docs/b.md\n");
    drop(open);
    pull(&there).await;
    sync(&relay, &here, &there).await;
    wait_for_files(&there, &RENAMED).await;
    assert_history(&there, "main", &RENAMED);
    for (docs, _) in pairs()
        .into_iter()
        .filter(|(file, _)| file.ends_with(".md"))
    {
        assert_eq!(text(&there, docs), format!("{docs}\n"));
    }
    here.close().await;
    there.close().await;
}

/// When nobody saw what the disk called the folder, it takes History's name.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_whose_earlier_name_is_not_known_takes_historys() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, mut there) = two_devices(&relay).await;
    let open = keep_open(&there, "docs");
    rename_in_app(&here, "main", &pairs()).await;
    sync(&relay, &here, &there).await;
    there.close().await;
    drop(open);
    forget_disk_names(&there);
    write_file(there.root(), "docs/a.md", b"edited after the stop\n");
    there.reopen().await;
    wait_for_files(&there, &RENAMED).await;
    assert_history(&there, "main", &RENAMED);
    assert_recorded(&there, "main", "Docs/a.md", "edited after the stop\n");
    here.close().await;
    there.close().await;
}

/// dohc stops after a pull gave History the new name and before the disk has it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_between_history_and_the_disk_loses_nothing() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, mut there) = two_devices(&relay).await;
    if !disk_ignores_case(&there) {
        return;
    }
    there.settle(&DOCS);
    look(&there).await;
    rename_in_app(&here, "main", &pairs()).await;
    push(&here, &relay).await;
    apply_pull(&there).await;
    assert_history(&there, "main", &RENAMED);
    assert_eq!(files(&there), DOCS);
    there.close().await;
    there.reopen().await;
    assert_history(&there, "main", &RENAMED);
    assert_eq!(files(&there).len(), DOCS.len(), "{:?}", files(&there));
    sync(&relay, &here, &there).await;
    wait_for_files(&there, &RENAMED).await;
    write_file(there.root(), "Docs/a.md", b"edited after the stop\n");
    look(&there).await;
    assert_history(&there, "main", &RENAMED);
    assert_recorded(&there, "main", "Docs/a.md", "edited after the stop\n");
    here.close().await;
    there.close().await;
}

/// dohc stops after the app renamed the folder on disk and before History has
/// all of its files under the new name.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stop_partway_through_the_apps_rename_loses_nothing() {
    for recorded in 0..DOCS.len() {
        let mut home = Home::new().await;
        if !disk_ignores_case(&home) {
            return;
        }
        fill(&home).await;
        home.call("capture.hold", json!({})).await;
        rename_on_disk(&home, "docs", "Docs");
        record_renames(&home, "main", &pairs()[..recorded]).await;
        home.close().await;
        home.reopen().await;
        write_file(home.root(), "Docs/b.md", b"edited after the stop\n");
        for _ in 0..2 {
            look(&home).await;
        }
        let kept = history(&home, "main");
        let mut lower: Vec<String> = kept.iter().map(|path| path.to_lowercase()).collect();
        lower.sort();
        assert_eq!(lower, DOCS, "after {recorded}: {kept:?}");
        assert!(deletions(&home, "main").is_empty(), "after {recorded}");
        assert_eq!(files(&home).len(), DOCS.len(), "after {recorded}");
        assert_eq!(text(&home, "docs/b.md"), "edited after the stop\n");
        // Which name it has depends on whether dohc had saved the folder's old one.
        let edited = kept.iter().find(|path| path.to_lowercase() == DOCS[1]);
        assert_recorded(&home, "main", edited.unwrap(), "edited after the stop\n");
        home.close().await;
    }
}

/// Both devices rename the folder before either hears of the other. Which name
/// wins is for sync to say. The disk has the one its History has.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_renamed_on_both_devices_loses_nothing() {
    for (name, outside) in [("Docs", false), ("DOCS", false), ("DOCS", true)] {
        let relay = FakeRelay::start(RelayState::default());
        let (here, there) = two_devices(&relay).await;
        if !disk_ignores_case(&here) {
            return;
        }
        rename_in_app(&here, "main", &pairs()).await;
        let theirs = DOCS.map(|file| file.replacen("docs", name, 1));
        let theirs: Vec<_> = DOCS
            .into_iter()
            .zip(theirs.iter().map(String::as_str))
            .collect();
        if outside {
            rename_on_disk(&there, "docs", name);
            look(&there).await;
        } else {
            rename_in_app(&there, "main", &theirs).await;
        }
        sync(&relay, &here, &there).await;
        for home in [&here, &there] {
            let kept = history(home, "main");
            assert_eq!(kept.len(), DOCS.len(), "{kept:?}");
            wait_for_files(home, &kept.iter().map(String::as_str).collect::<Vec<_>>()).await;
            assert_history(
                home,
                "main",
                &files(home).iter().map(String::as_str).collect::<Vec<_>>(),
            );
            assert_eq!(text(home, "docs/a.md"), "docs/a.md\n");
            assert!(home.disk("docs/pic.png").is_some());
        }
        if name == "Docs" {
            assert_history(&here, "main", &RENAMED);
            assert_history(&there, "main", &RENAMED);
        }
        here.close().await;
        there.close().await;
    }
}

/// The file that says who can open a folder is renamed with it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folders_access_rule_keeps_its_folder() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    let rule = "docs/.dohc-access";
    write_file(here.root(), rule, b"version: 1\n");
    look(&here).await;
    assert!(here.head("main", rule).is_some());
    sync(&relay, &here, &there).await;
    let mut renames = vec![(rule, "Docs/.dohc-access")];
    renames.extend(pairs());
    rename_in_app(&here, "main", &renames).await;
    sync(&relay, &here, &there).await;
    let mut expected = vec!["Docs/.dohc-access"];
    expected.extend(RENAMED);
    for home in [&here, &there] {
        wait_for_files(home, &expected).await;
        assert_history(home, "main", &expected);
        assert_eq!(text(home, "Docs/.dohc-access"), "version: 1\n");
    }
    here.close().await;
    there.close().await;
}

/// Each version keeps its own name for the folder, and the disk takes the
/// name of the version it shows.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn versions_that_spell_a_folder_differently_can_be_switched() {
    let home = Home::new().await;
    fill(&home).await;
    let draft = home.create_version("Draft").await;
    look(&home).await;
    rename_in_app(&home, &draft, &pairs()).await;
    home.write_text(&draft, "Docs/a.md", "draft text\n", "api")
        .await;
    home.settle(&RENAMED);
    look(&home).await;
    for _ in 0..2 {
        home.switch("main").await.expect("switch to main");
        look(&home).await;
        wait_for_files(&home, &DOCS).await;
        assert_eq!(text(&home, "docs/a.md"), "docs/a.md\n");
        home.switch(&draft).await.expect("switch to the draft");
        look(&home).await;
        wait_for_files(&home, &RENAMED).await;
        assert_eq!(text(&home, "Docs/a.md"), "draft text\n");
    }
    // Without a look between them.
    for to in ["main", draft.as_str(), "main"] {
        home.switch(to).await.expect("switch at once");
    }
    look(&home).await;
    wait_for_files(&home, &DOCS).await;
    assert_history(&home, "main", &DOCS);
    assert_history(&home, &draft, &RENAMED);
    home.close().await;
}

/// The folder is renamed outside dohc. History takes the name, and so does every
/// other device's disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_renamed_outside_dohc_has_its_new_name_on_every_device() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&here) {
        return;
    }
    let ids = object_ids(&here, "main");
    // Nobody asks for a look.
    rename_on_disk(&here, "docs", "Docs");
    wait_for_history(&here, &RENAMED).await;
    settled(&here).await;
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        wait_for_files(home, &RENAMED).await;
        look(home).await;
        assert_history(home, "main", &RENAMED);
        assert_eq!(object_ids(home, "main"), ids);
        // One entry in History, with one rename of each file.
        let renames = renames(home, "main");
        let paths: Vec<_> = renames.iter().map(|(path, _)| path.as_str()).collect();
        assert_eq!(paths, RENAMED);
        assert!(renames[0].1.is_some());
        assert!(renames.iter().all(|(_, group)| *group == renames[0].1));
    }

    // Later work on either device reaches the same files.
    write_file(here.root(), "Docs/a.md", b"edited after the rename\n");
    look(&here).await;
    there
        .write_text("main", "Docs/b.md", "edited there\n", "api")
        .await;
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        assert_eq!(text(home, "Docs/a.md"), "edited after the rename\n");
        assert_eq!(text(home, "Docs/b.md"), "edited there\n");
        assert_history(home, "main", &RENAMED);
    }
    let draft = here.create_version("Draft").await;
    for to in ["main", draft.as_str(), "main"] {
        here.switch(to).await.expect("the version change");
        look(&here).await;
        assert_history(&here, to, &RENAMED);
    }

    // The other device's person gives it its old name back.
    rename_on_disk(&there, "Docs", "docs");
    look(&there).await;
    sync(&relay, &there, &here).await;
    for home in [&here, &there] {
        wait_for_files(home, &DOCS).await;
        assert_history(home, "main", &DOCS);
        assert_eq!(object_ids(home, "main"), ids);
    }
    here.close().await;
    there.close().await;
}

/// The folder, or one inside it, is renamed with other work in it, while dohc
/// runs or while it is closed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn work_done_along_with_an_outside_rename_is_recorded() {
    for closed in [false, true] {
        for (folder, sub) in [("Docs", "Sub"), ("Docs", "sub"), ("docs", "Sub")] {
            let mut home = Home::new().await;
            if !disk_ignores_case(&home) {
                return;
            }
            fill(&home).await;
            home.settle(&DOCS);
            look(&home).await;
            let kept = home.head("main", "docs/sub/c.md");
            let hold = if closed {
                home.close().await;
                None
            } else {
                Some(home.call("capture.hold", json!({})).await["holdId"].clone())
            };
            if folder != "docs" {
                rename_on_disk(&home, "docs", folder);
            }
            if sub != "sub" {
                rename_on_disk(&home, "docs/sub", &format!("docs/{sub}"));
            }
            write_file(home.root(), "docs/a.md", b"edited\n");
            write_file(home.root(), "docs/new.md", b"new\n");
            std::fs::remove_file(home.root().join("docs/b.md")).expect("delete");
            match hold {
                Some(hold) => {
                    home.call("capture.release", json!({"holdId": hold})).await;
                }
                None => home.reopen().await,
            }
            let expected = ["a.md", "new.md", "pic.png"].map(|file| format!("{folder}/{file}"));
            let mut expected = expected.to_vec();
            expected.push(format!("{folder}/{sub}/c.md"));
            expected.sort();
            let expected: Vec<&str> = expected.iter().map(String::as_str).collect();
            wait_for_history(&home, &expected).await;
            settled(&home).await;
            let what = format!("{folder}/{sub}, closed: {closed}");
            assert_eq!(history(&home, "main"), expected, "{what}");
            assert_eq!(files(&home), expected, "{what}");
            assert_recorded(&home, "main", &format!("{folder}/a.md"), "edited\n");
            assert_recorded(&home, "main", &format!("{folder}/new.md"), "new\n");
            assert_eq!(
                home.head("main", &format!("{folder}/{sub}/c.md"))
                    .map(|(sha, _)| sha),
                kept.map(|(sha, _)| sha)
            );
            let deleted = deletions(&home, "main");
            assert_eq!(deleted.len(), 1, "{what}: {deleted:?}");
            assert!(deleted[0].ends_with("/b.md"), "{what}: {deleted:?}");
            home.close().await;
        }
    }
}

/// A page in the folder is open, so its name in History can't change yet. Work
/// goes on, and the folder's new name is recorded once the page closes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_renamed_outside_dohc_waits_for_an_open_page() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&here) {
        return;
    }
    let page = rename_outside_with_a_page_open(&here, "docs", "Docs").await;
    assert_history(&here, "main", &DOCS);
    write_file(here.root(), "Docs/a.md", b"edited while waiting\n");
    look(&here).await;
    assert_history(&here, "main", &DOCS);
    assert_recorded(&here, "main", "docs/a.md", "edited while waiting\n");
    there
        .write_text("main", "docs/b.md", "edited there\n", "api")
        .await;
    sync(&relay, &here, &there).await;
    // A pull does not take the person's name off the disk.
    assert_eq!(files(&here), RENAMED);
    assert_eq!(files(&there), DOCS);
    type_in(&here, &page, "docs/sub/c.md\n").await;
    close_page(&here, &page, true).await;
    look(&here).await;
    wait_for_history(&here, &RENAMED).await;
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        wait_for_files(home, &RENAMED).await;
        assert_history(home, "main", &RENAMED);
        assert_eq!(text(home, "Docs/a.md"), "edited while waiting\n");
        assert_eq!(text(home, "Docs/b.md"), "edited there\n");
        assert_eq!(text(home, "Docs/sub/c.md"), "typed docs/sub/c.md\n");
    }
    here.close().await;
    there.close().await;
}

/// Once the page closes, the folder does not wait for its next try.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_that_closes_frees_its_folder_at_once() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    let page = rename_outside_with_a_page_open(&home, "docs", "Docs").await;
    close_page(&home, &page, false).await;
    settled(&home).await;
    assert_history(&home, "main", &RENAMED);
    home.close().await;
}

/// Capture does not record what dohc writes. Text a person brings back is
/// theirs, though dohc once wrote the same under that name.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn text_brought_back_after_outside_renames_is_recorded() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    // Capture sees neither write, because the file ends as it was.
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    for written in ["draft\n", "docs/a.md\n"] {
        home.write_text("main", "docs/a.md", written, "api").await;
        wait_for("the file", || vec![text(&home, "docs/a.md")], &[written]).await;
    }
    home.call("capture.release", json!({"holdId": hold})).await;
    settled(&home).await;
    rename_on_disk(&home, "docs", "Docs");
    wait_for_history(&home, &RENAMED).await;
    write_file(home.root(), "Docs/a.md", b"edited between\n");
    look(&home).await;
    assert_recorded(&home, "main", "Docs/a.md", "edited between\n");
    rename_on_disk(&home, "Docs", "docs");
    wait_for_history(&home, &DOCS).await;
    settled(&home).await;
    write_file(home.root(), "docs/a.md", b"draft\n");
    look(&home).await;
    assert_recorded(&home, "main", "docs/a.md", "draft\n");
    home.close().await;
}

/// The folder's access rule goes with it. A protected file keeps the entry it
/// has, once, and stays on disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_outside_rename_takes_the_access_rule_and_keeps_protected_files() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    write_file(home.root(), "docs/.dohc-access", b"version: 1\n");
    write_file(home.root(), "docs/.env", b"KEY=one\n");
    write_file(home.root(), "keys/.env", b"KEY=two\n");
    look(&home).await;
    rename_on_disk(&home, "docs", "Docs");
    rename_on_disk(&home, "keys", "Keys");
    let mut expected = vec!["Docs/.dohc-access"];
    expected.extend(RENAMED);
    expected.extend(["docs/.env", "keys/.env"]);
    wait_for_history(&home, &expected).await;
    write_file(home.root(), "Docs/.env", b"KEY=changed\n");
    for _ in 0..2 {
        look(&home).await;
        assert_history(&home, "main", &expected);
    }
    let mut on_disk = vec!["Docs/.dohc-access", "Docs/.env"];
    on_disk.extend(RENAMED);
    on_disk.push("Keys/.env");
    assert_eq!(files(&home), on_disk);
    assert_eq!(text(&home, "Docs/.env"), "KEY=changed\n");
    let draft = home.create_version("Draft").await;
    for to in ["main", draft.as_str(), "main"] {
        home.switch(to).await.expect("the version change");
        look(&home).await;
        assert_history(&home, to, &expected);
        assert_eq!(files(&home), on_disk);
    }
    home.close().await;
}

/// A rule of the workspace names files in the folder, so the folder keeps its
/// name in History and the rule keeps its files. Work goes on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_with_a_rule_for_its_files_keeps_its_name() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    let ids = object_ids(&home, "main");
    write_file(
        home.root(),
        ".dohc/files.toml",
        b"[[rule]]\npath = \"docs/private/**\"\ntracked = false\n",
    );
    write_file(home.root(), "docs/private/journal.md", b"personal\n");
    look(&home).await;
    rename_on_disk(&home, "docs", "Docs");
    look(&home).await;
    write_file(home.root(), "docs/a.md", b"edited\n");
    let draft = home.create_version("Draft").await;
    for to in ["main", draft.as_str(), "main"] {
        home.switch(to).await.expect("the version change");
        look(&home).await;
        assert_history(&home, to, &DOCS);
        assert_recorded(&home, to, "docs/a.md", "edited\n");
        assert_eq!(text(&home, "docs/private/journal.md"), "personal\n");
    }

    // Once a rule says the same for the new name, nothing keeps the old one.
    write_file(
        home.root(),
        ".dohc/files.toml",
        b"[[rule]]\npath = \"docs/private/**\"\ntracked = false\n\
          [[rule]]\npath = \"Docs/private/**\"\ntracked = false\n",
    );
    wait_for_history(&home, &RENAMED).await;
    look(&home).await;
    assert_history(&home, "main", &RENAMED);
    assert_eq!(object_ids(&home, "main"), ids);
    assert_eq!(text(&home, "Docs/private/journal.md"), "personal\n");
    home.close().await;
}

/// A file dohc wrote has since grown past what it records. It stays in History
/// under the folder's old name, which the folder keeps until the file is
/// smaller.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_with_a_file_too_large_to_record_keeps_its_name() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    let ids = object_ids(&home, "main");
    std::fs::File::create(home.root().join("docs/a.md"))
        .and_then(|file| file.set_len(dohc_engine_files::MAX_CAPTURE_TEXT_BYTES + 1))
        .expect("grow the file");
    rename_on_disk(&home, "docs", "Docs");
    for _ in 0..2 {
        home.look().await;
        assert_history(&home, "main", &DOCS);
    }
    write_file(home.root(), "docs/a.md", b"smaller\n");
    look(&home).await;
    wait_for_history(&home, &RENAMED).await;
    look(&home).await;
    assert_history(&home, "main", &RENAMED);
    assert_recorded(&home, "main", "Docs/a.md", "smaller\n");
    assert_eq!(object_ids(&home, "main"), ids);
    home.close().await;
}

/// The app can give the folder its old name back.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_outside_rename_can_be_taken_back_in_the_app() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    let ids = object_ids(&home, "main");
    rename_on_disk(&home, "docs", "Docs");
    wait_for_history(&home, &RENAMED).await;
    settled(&home).await;
    let back: Vec<_> = pairs().into_iter().map(|(old, new)| (new, old)).collect();
    rename_in_app(&home, "main", &back).await;
    for _ in 0..2 {
        look(&home).await;
        assert_history(&home, "main", &DOCS);
        assert_eq!(files(&home), DOCS);
    }
    assert_eq!(object_ids(&home, "main"), ids);
    for file in ["docs/a.md", "docs/b.md", "docs/sub/c.md"] {
        assert_eq!(text(&home, file), format!("{file}\n"));
    }
    home.close().await;
}

/// The folder is renamed outside dohc while a version change is under way. The
/// version being left takes the name, and the other keeps its own.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_version_change_goes_through_while_the_folder_is_renamed() {
    let mut home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    home.close().await;
    let probe = dohc_workspace_engine::CaptureApplyProbe::default();
    home.reopen_on(EngineService::with_capture_apply_probe_for_harness(
        probe.clone(),
    ))
    .await;
    let draft = home.create_version("Draft").await;
    write_file(home.root(), "docs/captured.md", b"captured\n");
    home.write_text(&draft, "docs/placed.md", "placed\n", "api")
        .await;
    home.settle(&["docs/captured.md", "docs/placed.md"]);
    look(&home).await;
    probe.pause_next_version_fence();
    let (switched, ()) = tokio::join!(home.switch("main"), async {
        probe.wait_until_version_fence_paused().await;
        rename_on_disk(&home, "docs", "Docs");
        probe.release_version_fence();
    });
    switched.expect("the version change");
    let drafted = [
        "Docs/a.md",
        "Docs/b.md",
        "Docs/captured.md",
        "Docs/pic.png",
        "Docs/placed.md",
        "Docs/sub/c.md",
    ];
    assert_history(&home, &draft, &drafted);
    look(&home).await;
    wait_for_files(&home, &DOCS).await;
    look(&home).await;
    assert_history(&home, "main", &DOCS);
    home.switch(&draft).await.expect("switch back");
    look(&home).await;
    wait_for_files(&home, &drafted).await;
    assert_history(&home, &draft, &drafted);
    assert_history(&home, "main", &DOCS);
    assert_eq!(text(&home, "Docs/captured.md"), "captured\n");
    assert_eq!(text(&home, "Docs/placed.md"), "placed\n");
    home.close().await;
}

async fn open_page(home: &Home, path: &str) -> Value {
    home.call(
        "ydoc.open",
        json!({"versionId": "main", "path": path, "contentKind": "plaintext"}),
    )
    .await
}

/// Type "typed " at the start of an open page. As the app does, first give the
/// page `text`, which its file has.
async fn type_in(home: &Home, page: &Value, text: &str) {
    let document = Ydoc::wire();
    let mut claim = page["lineageClaimId"].clone();
    for inserted in [text, "typed "] {
        let update = document.plaintext_insert(0, inserted);
        let update = base64::engine::general_purpose::STANDARD.encode(update);
        let recorded = home
            .call(
                "ydoc.recordUpdate",
                json!({"sessionId": page["sessionId"], "updateBase64": update,
                    "expectedLineageClaimId": claim}),
            )
            .await;
        claim = recorded["lineageClaimId"].clone();
    }
}

async fn close_page(home: &Home, page: &Value, typed: bool) {
    home.call(
        "ydoc.close",
        json!({"sessionId": page["sessionId"], "settle": typed}),
    )
    .await;
}

/// A page is open when its folder's new name arrives. It stays that page.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_open_while_its_folder_is_renamed_is_the_same_page() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&there) {
        return;
    }
    let page = open_page(&there, "docs/a.md").await;
    rename_in_app(&here, "main", &pairs()).await;
    push(&here, &relay).await;
    pull(&there).await;
    close_page(&there, &page, false).await;
    pull(&there).await;
    // The page's old name opens it, not a second one.
    let again = open_page(&there, "docs/a.md").await;
    assert_eq!(again["objectId"], page["objectId"]);
    type_in(&there, &again, "docs/a.md\n").await;
    close_page(&there, &again, true).await;
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        wait_for_files(home, &RENAMED).await;
        assert_history(home, "main", &RENAMED);
    }
    assert_eq!(text(&there, "Docs/a.md"), "typed docs/a.md\n");
    here.close().await;
    there.close().await;
}

/// The page has typing the other device never saw. As when any file is renamed
/// there, the person is asked. Until then the page keeps its name in History,
/// and its folder has one name on disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_typed_in_while_its_folder_is_renamed_asks_and_loses_nothing() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&there) {
        return;
    }
    let page = open_page(&there, "docs/a.md").await;
    type_in(&there, &page, "docs/a.md\n").await;
    rename_in_app(&here, "main", &pairs()).await;
    push(&here, &relay).await;
    pull(&there).await;
    close_page(&there, &page, true).await;
    sync(&relay, &here, &there).await;
    let open = there
        .call("conflicts.list", json!({"status": "open"}))
        .await;
    assert_eq!(
        open["conflicts"].as_array().map(Vec::len),
        Some(1),
        "{open}"
    );
    wait_for_files(&there, &RENAMED).await;
    let kept = ["Docs/b.md", "Docs/pic.png", "Docs/sub/c.md", "docs/a.md"];
    assert_history(&there, "main", &kept);
    assert_eq!(text(&there, "Docs/a.md"), "typed docs/a.md\n");
    assert_history(&here, "main", &RENAMED);
    assert_eq!(files(&here), RENAMED);
    here.close().await;
    there.close().await;
}

/// An agent can name a file as the disk does while History has the folder's
/// other name.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_named_as_the_disk_does_is_the_file_history_has() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    write_file(home.root(), "docs/.env", b"KEY=one\n");
    look(&home).await;
    rename_outside_with_a_page_open(&home, "docs", "Docs").await;
    assert_eq!(files(&home)[1], "Docs/a.md");

    home.write_text("main", "Docs/a.md", "saved\n", "api").await;
    home.write_text("main", "Docs/made.md", "made\n", "api")
        .await;
    let read = home
        .call(
            "versionedText.read",
            json!({"versionId": "main", "path": "Docs/a.md"}),
        )
        .await;
    assert!(read.to_string().contains("saved"), "{read}");
    let operation = "dohc-operation:move-out";
    let hold = home
        .call("capture.hold", json!({"operationId": operation}))
        .await["holdId"]
        .clone();
    rename_on_disk(&home, "Docs/b.md", "moved.md");
    home.call(
        "versionedText.rename",
        json!({"versionId": "main", "fromPath": "Docs/b.md", "toPath": "moved.md",
            "origin": "api", "captureHoldId": hold}),
    )
    .await;
    home.call("capture.release", json!({"holdId": hold})).await;
    look(&home).await;
    assert_history(
        &home,
        "main",
        &[
            "docs/.env",
            "docs/a.md",
            "docs/made.md",
            "docs/pic.png",
            "docs/sub/c.md",
            "moved.md",
        ],
    );
    assert_eq!(text(&home, "Docs/a.md"), "saved\n");
    // Undoing the move puts the file back in the folder.
    call_keyed(
        &home.transport,
        &home.handle,
        20_000,
        "history.undo",
        "undo-move",
        json!({"operationId": operation}),
    )
    .await;
    wait_for_undo_placement(&home.transport, &home.handle, operation, "undo-move").await;
    look(&home).await;
    assert_recorded(&home, "main", "docs/b.md", "docs/b.md\n");
    assert_eq!(text(&home, "Docs/b.md"), "docs/b.md\n");
    assert_eq!(home.disk("moved.md"), None);

    // So do a move and a copy inside it.
    let hold = home
        .call(
            "capture.hold",
            json!({"operationId": "dohc-operation:inside"}),
        )
        .await["holdId"]
        .clone();
    rename_on_disk(&home, "Docs/made.md", "Docs/kept.md");
    record_renames(&home, "main", &[("Docs/made.md", "Docs/kept.md")]).await;
    home.call(
        "capture.duplicateFile",
        json!({"holdId": hold, "fromPath": "Docs/a.md", "toPath": "Docs/copy.md"}),
    )
    .await;
    home.call("capture.release", json!({"holdId": hold})).await;
    look(&home).await;
    assert_history(
        &home,
        "main",
        &[
            "docs/.env",
            "docs/a.md",
            "docs/b.md",
            "docs/copy.md",
            "docs/kept.md",
            "docs/pic.png",
            "docs/sub/c.md",
        ],
    );
    assert_eq!(text(&home, "Docs/copy.md"), "saved\n");

    // And a file's own new capitals, which leave its folder's name alone.
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    rename_on_disk(&home, "Docs/copy.md", "Docs/Copy.md");
    record_renames(&home, "main", &[("Docs/copy.md", "Docs/Copy.md")]).await;
    home.call("capture.release", json!({"holdId": hold})).await;
    look(&home).await;
    assert_history(
        &home,
        "main",
        &[
            "docs/.env",
            "docs/Copy.md",
            "docs/a.md",
            "docs/b.md",
            "docs/kept.md",
            "docs/pic.png",
            "docs/sub/c.md",
        ],
    );

    // A lookup finds each file, and says what History calls it.
    let targets = ["Docs/a.md", "docs/a.md", "DOCS/Sub/c.md", "Docs/none.md"];
    let resolved = home
        .call(
            "files.resolve",
            json!({"targets": targets.map(|path| json!({"path": path}))}),
        )
        .await;
    let found: Vec<_> = resolved["results"]
        .as_array()
        .expect("results")
        .iter()
        .map(|result| result["path"].as_str())
        .collect();
    let expected = [
        Some("docs/a.md"),
        Some("docs/a.md"),
        Some("docs/sub/c.md"),
        None,
    ];
    assert_eq!(found, expected, "{resolved}");
    let links = home
        .call(
            "links.resolve",
            json!({"source": "Docs/a.md", "literals": [{"kind": "markdown", "literal": "#top"}]}),
        )
        .await;
    assert_eq!(links["results"][0]["path"], "docs/a.md", "{links}");
    let [disk, recorded, none] = [
        home.call("links.in", json!({"subject": {"path": "Docs/a.md"}}))
            .await,
        home.call("links.in", json!({"subject": {"path": "docs/a.md"}}))
            .await,
        home.call("links.in", json!({"subject": {"path": "Docs/none.md"}}))
            .await,
    ];
    assert_eq!(disk, recorded);
    assert_ne!(disk, none);
    home.close().await;
}

/// The app moves or deletes a folder on disk first and records each file after,
/// by the name the folder had there. History has another name for it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_the_disk_names_otherwise_can_be_moved_and_deleted() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    let page = rename_outside_with_a_page_open(&home, "docs", "Docs").await;
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    close_page(&home, &page, false).await;
    rename_on_disk(&home, "Docs", "papers");
    let moved = [
        "papers/a.md",
        "papers/b.md",
        "papers/pic.png",
        "papers/sub/c.md",
    ];
    let renames: Vec<_> = RENAMED.into_iter().zip(moved).collect();
    record_renames(&home, "main", &renames).await;
    home.call("capture.release", json!({"holdId": hold})).await;
    settled(&home).await;
    assert_history(&home, "main", &moved);
    assert_eq!(files(&home), moved);

    let page = rename_outside_with_a_page_open(&home, "papers", "Papers").await;
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    close_page(&home, &page, false).await;
    rename_on_disk(&home, "Papers", ".dohc/removed");
    for path in moved {
        home.call(
            "versionedText.delete",
            json!({"versionId": "main", "path": path.replace("papers", "Papers"),
                "origin": "api", "onlyIfAbsentOnDisk": true, "captureHoldId": hold}),
        )
        .await;
    }
    home.call("capture.release", json!({"holdId": hold})).await;
    settled(&home).await;
    assert!(history(&home, "main").is_empty());
    let mut deleted = deletions(&home, "main");
    deleted.sort();
    assert_eq!(deleted, moved);
    home.close().await;
}

/// A file takes new capitals in a folder the disk names otherwise. It stays one
/// file, and capture has nothing left to do.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_files_new_capitals_are_recorded_in_a_folder_the_disk_names_otherwise() {
    let mut home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    home.settle(&DOCS);
    look(&home).await;
    let page = rename_outside_with_a_page_open(&home, "docs", "Docs").await;
    let ids = object_ids(&home, "main");

    // Outside dohc, with new text.
    rename_on_disk(&home, "Docs/a.md", "Docs/A.md");
    write_file(home.root(), "Docs/A.md", b"edited\n");
    let mut expected = ["docs/A.md", "docs/b.md", "docs/pic.png", "docs/sub/c.md"];
    wait_for_history(&home, &expected).await;
    settled(&home).await;
    assert_history(&home, "main", &expected);
    assert_recorded(&home, "main", "docs/A.md", "edited\n");

    // In the app.
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    rename_on_disk(&home, "Docs/b.md", "Docs/B.md");
    record_renames(&home, "main", &[("Docs/b.md", "Docs/B.md")]).await;
    home.call("capture.release", json!({"holdId": hold})).await;
    settled(&home).await;
    expected[1] = "docs/B.md";
    assert_history(&home, "main", &expected);
    assert_eq!(object_ids(&home, "main"), ids);

    // While dohc is closed. No page is open now, so the folder's name follows.
    close_page(&home, &page, false).await;
    home.close().await;
    rename_on_disk(&home, "Docs/A.md", "Docs/a.md");
    home.reopen().await;
    expected = ["Docs/B.md", "Docs/a.md", "Docs/pic.png", "Docs/sub/c.md"];
    wait_for_history(&home, &expected).await;
    settled(&home).await;
    assert_history(&home, "main", &expected);
    assert_eq!(object_ids(&home, "main"), ids);

    // And with a version change that has the other capitals.
    let draft = home.create_version("Draft").await;
    look(&home).await;
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    rename_on_disk(&home, "Docs/a.md", "Docs/A.md");
    record_renames(&home, &draft, &[("Docs/a.md", "Docs/A.md")]).await;
    home.call("capture.release", json!({"holdId": hold})).await;
    settled(&home).await;
    let drafted = ["Docs/A.md", "Docs/B.md", "Docs/pic.png", "Docs/sub/c.md"];
    for (version, listed) in [("main", expected), (&draft, drafted), ("main", expected)] {
        home.switch(version).await.expect("switch");
        settled(&home).await;
        assert_history(&home, version, &listed);
        assert_eq!(files(&home), listed, "{version}");
        assert_eq!(text(&home, "docs/a.md"), "edited\n");
    }
    home.close().await;
}

/// They also arrive from another device.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_files_new_capitals_arrive_in_a_folder_the_disk_names_otherwise() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&there) {
        return;
    }
    look(&there).await;
    rename_outside_with_a_page_open(&there, "docs", "Docs").await;
    let hold = here.call("capture.hold", json!({})).await["holdId"].clone();
    for (from, to) in [("docs/a.md", "docs/A.md"), ("docs/pic.png", "docs/Pic.png")] {
        rename_on_disk(&here, from, to);
        record_renames(&here, "main", &[(from, to)]).await;
    }
    here.call("capture.release", json!({"holdId": hold})).await;
    settled(&here).await;
    sync(&relay, &here, &there).await;
    settled(&there).await;
    let renamed = ["docs/A.md", "docs/Pic.png", "docs/b.md", "docs/sub/c.md"];
    for home in [&here, &there] {
        assert_history(home, "main", &renamed);
        assert_eq!(text(home, "docs/a.md"), "docs/a.md\n");
    }
    assert_eq!(files(&here), renamed);
    assert_eq!(
        files(&there),
        renamed.map(|file| file.replacen("docs", "Docs", 1))
    );
    here.close().await;
    there.close().await;
}

/// The same where History has files under both names of the folder.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_files_new_capitals_are_recorded_in_a_folder_with_two_names() {
    for file in ["a.md", "pic.png"] {
        let home = Home::new().await;
        if !disk_ignores_case(&home) {
            return;
        }
        fill(&home).await;
        let ids = object_ids(&home, "main");
        // Two of the four files, as after a stop partway.
        record_renames(&home, "main", &pairs()[..2]).await;
        look(&home).await;
        let mixed = ["Docs/a.md", "Docs/b.md", "docs/pic.png", "docs/sub/c.md"];
        assert_history(&home, "main", &mixed);
        let new = file.replace("a.md", "A.md").replace("pic.png", "Pic.png");
        rename_on_disk(&home, &format!("docs/{file}"), &format!("docs/{new}"));
        let mut expected = mixed.map(|path| path.replace(file, &new));
        expected.sort();
        let expected: Vec<&str> = expected.iter().map(String::as_str).collect();
        wait_for_history(&home, &expected).await;
        settled(&home).await;
        assert_history(&home, "main", &expected);
        assert_eq!(object_ids(&home, "main"), ids, "{file}");
        home.close().await;
    }
}

/// The app renames a folder, and History gives it back its old name before
/// capture has looked. The disk follows: no person chose the name it has.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_app_rename_undone_before_a_look_is_not_a_persons() {
    let home = Home::new().await;
    fill(&home).await;
    let draft = home.create_version("Draft").await;
    look(&home).await;
    if !disk_ignores_case(&home) {
        return;
    }
    settled(&home).await;
    rename_in_app_unseen(&home, &draft, &pairs()).await;
    home.switch("main").await.expect("switch to main");
    wait_for_files(&home, &DOCS).await;
    assert_history(&home, "main", &DOCS);
    assert_history(&home, &draft, &RENAMED);
    home.close().await;
}

/// A workspace that already lists one file under both names keeps both. Neither
/// is taken for a deletion, which would remove the file they share.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_names_already_listed_for_one_file_both_stay() {
    let mut home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    home.close().await;
    {
        let db = engine_db_path(&home.scratch).expect("db");
        let mut store = dohc_engine_storage::EngineStore::open(&db, 5).expect("store");
        for file in ["a.md", "b.md"] {
            dohc_engine_domain::VersionedTextStore::new(&mut store)
                .write_text(
                    &dohc_engine_domain::WriteText {
                        workspace_id: WS.into(),
                        version_id: "main".into(),
                        object_id: format!("file-second-{file}"),
                        path: format!("Docs/{file}"),
                        text: format!("docs/{file}\n"),
                        moment_id: format!("second-{file}"),
                        metadata_origin: "sync".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 5_000,
                        request_id: None,
                    },
                    &dohc_engine_storage::NoFaults,
                )
                .expect("the second name");
        }
    }
    // As capture recorded them.
    store(&home)
        .execute(
            "UPDATE snapshots SET metadata_origin = 'capture' WHERE metadata_origin = 'sync'",
            [],
        )
        .expect("capture's own");
    home.reopen().await;
    let both = [
        "Docs/a.md",
        "Docs/b.md",
        "docs/a.md",
        "docs/b.md",
        "docs/pic.png",
        "docs/sub/c.md",
    ];
    assert_history(&home, "main", &both);
    write_file(home.root(), "docs/a.md", b"edited\n");
    for _ in 0..2 {
        home.look().await;
    }
    assert_history(&home, "main", &both);
    assert_eq!(files(&home), DOCS);
    assert_eq!(text(&home, "docs/a.md"), "edited\n");

    // Deleting one of the two leaves the file to the other.
    home.call(
        "versionedText.delete",
        json!({"versionId": "main", "path": "Docs/b.md", "origin": "api"}),
    )
    .await;
    for _ in 0..2 {
        home.look().await;
    }
    let left = [
        "Docs/a.md",
        "docs/a.md",
        "docs/b.md",
        "docs/pic.png",
        "docs/sub/c.md",
    ];
    assert_eq!(history(&home, "main"), left);
    assert_eq!(text(&home, "docs/b.md"), "docs/b.md\n");

    // A person can end it by giving the folder a name that differs in more
    // than case. Every file is then listed once, with its text.
    rename_on_disk(&home, "docs", "papers");
    for _ in 0..2 {
        look(&home).await;
    }
    let papers = DOCS.map(|file| file.replacen("docs", "papers", 1));
    assert_eq!(history(&home, "main"), papers);
    assert_eq!(files(&home), papers);
    assert_eq!(text(&home, "papers/a.md"), "edited\n");
    home.close().await;
}

/// A picture is recorded with its bytes, which a rename writes again under the
/// new name before it removes the old one. Here both names reach one file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_picture_renamed_only_in_case_stays_on_disk() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    fill(&home).await;
    let bytes = home.disk("docs/pic.png");
    assert!(bytes.is_some());
    for (from, to) in [
        ("docs/pic.png", "docs/Pic.png"),
        ("docs/Pic.png", "docs/pic.png"),
    ] {
        let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
        rename_on_disk(&home, from, to);
        home.call(
            "versionedText.rename",
            json!({"versionId": "main", "fromPath": from, "toPath": to, "origin": "api"}),
        )
        .await;
        home.call("capture.release", json!({"holdId": hold})).await;
        look(&home).await;
        assert_eq!(home.disk(to), bytes, "{to}");
        let mut expected = DOCS.map(|file| if file == "docs/pic.png" { to } else { file });
        expected.sort();
        assert_history(&home, "main", &expected);
    }
    home.close().await;
}

/// On a disk that keeps `docs` beside `Docs` they are two folders, and a file
/// in one is never taken for the other's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_real_folders_stay_two() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, mut there) = two_devices(&relay).await;
    if disk_ignores_case(&here) {
        return;
    }
    write_file(here.root(), "Docs/a.md", b"the other folder\n");
    look(&here).await;
    sync(&relay, &here, &there).await;
    let mut both = vec!["Docs/a.md"];
    both.extend(DOCS);
    for home in [&here, &there] {
        assert_history(home, "main", &both);
        assert_eq!(files(home), both);
        assert_eq!(text(home, "Docs/a.md"), "the other folder\n");
        assert_eq!(text(home, "docs/a.md"), "docs/a.md\n");
    }
    // A request, an edit and a deletion each reach the folder they name.
    here.write_text("main", "Docs/b.md", "second\n", "api")
        .await;
    std::fs::remove_file(there.root().join("docs/a.md")).expect("delete");
    write_file(there.root(), "Docs/a.md", b"edited\n");
    look(&there).await;
    sync(&relay, &here, &there).await;
    there.close().await;
    there.reopen().await;
    look(&there).await;
    let left = [
        "Docs/a.md",
        "Docs/b.md",
        "docs/b.md",
        "docs/pic.png",
        "docs/sub/c.md",
    ];
    for home in [&here, &there] {
        assert_eq!(history(home, "main"), left);
        assert_eq!(files(home), left);
        assert_eq!(text(home, "Docs/a.md"), "edited\n");
        assert_eq!(text(home, "Docs/b.md"), "second\n");
        assert_eq!(text(home, "docs/b.md"), "docs/b.md\n");
    }
    // A pulled rename of one folder to the other's name moves only its files.
    rename_on_disk(&here, "docs/b.md", "Docs/c.md");
    look(&here).await;
    sync(&relay, &here, &there).await;
    let left = [
        "Docs/a.md",
        "Docs/b.md",
        "Docs/c.md",
        "docs/pic.png",
        "docs/sub/c.md",
    ];
    for home in [&here, &there] {
        assert_eq!(history(home, "main"), left);
        assert_eq!(files(home), left);
    }
    here.close().await;
    there.close().await;
}

/// `.dohc/files.toml` that keeps everything in these folders out of dohc.
fn leave_out(home: &Home, folders: &[&str]) {
    let rules: String = folders
        .iter()
        .map(|folder| format!("[[rule]]\npath = \"{folder}/**\"\ntracked = false\n"))
        .collect();
    write_file(home.root(), ".dohc/files.toml", rules.as_bytes());
}

/// Every path History ever had below a folder named `private`.
fn left_out(home: &Home) -> Vec<String> {
    store(home)
        .prepare("SELECT DISTINCT path FROM moments WHERE lower(path) LIKE '%/private/%'")
        .expect("query")
        .query_map([], |row| row.get(0))
        .expect("query")
        .collect::<Result<_, _>>()
        .expect("rows")
}

async fn found(home: &Home, query: &str) -> Vec<String> {
    let page = home
        .call("search.queryPage", json!({"query": query, "limit": 50}))
        .await;
    let results = page["results"].as_array().expect("results").iter();
    results
        .filter_map(|row| row["path"].as_str().map(str::to_owned))
        .collect()
}

/// A rule for `folders` applies to the folder under either spelling of its
/// name, and the files outside it stay.
async fn a_rule_covers_its_folder(folders: &[&str]) {
    for closed in [false, true] {
        let what = format!("rule for {folders:?}, closed: {closed}");
        let relay = FakeRelay::start(RelayState::default());
        let (mut here, there) = two_devices(&relay).await;
        if !disk_ignores_case(&here) {
            return;
        }
        let ids = object_ids(&here, "main");
        leave_out(&here, &["docs/private"]);
        write_file(here.root(), "docs/private/journal.md", b"personal one\n");
        look(&here).await;
        if closed {
            here.close().await;
        }
        rename_on_disk(&here, "docs", "Docs");
        if !closed {
            look(&here).await;
        }
        leave_out(&here, folders);
        write_file(here.root(), "Docs/private/later.md", b"personal two\n");
        write_file(here.root(), "Docs/a.md", b"edited\n");
        if closed {
            here.reopen().await;
        }
        for _ in 0..2 {
            look(&here).await;
            assert_eq!(left_out(&here), Vec::<String>::new(), "{what}");
            assert_eq!(found(&here, "personal").await, Vec::<String>::new());
        }
        sync(&relay, &here, &there).await;
        assert_eq!(left_out(&there), Vec::<String>::new(), "{what}");
        for home in [&here, &there] {
            assert_eq!(object_ids(home, "main"), ids, "{what}");
            assert!(deletions(home, "main").is_empty(), "{what}");
            assert_eq!(text(home, "Docs/a.md"), "edited\n", "{what}");
        }
        assert_eq!(text(&here, "Docs/private/journal.md"), "personal one\n");
        assert_eq!(text(&here, "Docs/private/later.md"), "personal two\n");
        here.close().await;
        there.close().await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rule_covers_a_renamed_folder_by_its_old_name() {
    a_rule_covers_its_folder(&["docs/private"]).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rule_covers_a_renamed_folder_by_its_new_name() {
    a_rule_covers_its_folder(&["Docs/private"]).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rule_covers_a_renamed_folder_by_both_names() {
    a_rule_covers_its_folder(&["docs/private", "Docs/private"]).await;
}

/// A rule for a folder applies under either spelling of its name.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rule_covers_a_folder_history_has_no_name_for() {
    for closed in [false, true] {
        let mut home = Home::new().await;
        fill(&home).await;
        if !disk_ignores_case(&home) {
            return;
        }
        leave_out(&home, &["docs/private", "private"]);
        for path in ["docs/private/a.md", "docs/private/b.md", "private/pic.png"] {
            write_file(home.root(), path, b"personal\xff");
        }
        write_file(home.root(), "docs/private/c.md", b"personal\n");
        look(&home).await;
        if closed {
            home.close().await;
        }
        rename_on_disk(&home, "docs/private", "docs/Private");
        rename_on_disk(&home, "private", "Private");
        write_file(home.root(), "docs/Private/d.md", b"personal\n");
        if closed {
            home.reopen().await;
        }
        for _ in 0..2 {
            look(&home).await;
            assert_history(&home, "main", &DOCS);
        }
        // Without the rule they are files like any other.
        std::fs::remove_file(home.root().join(".dohc/files.toml")).expect("remove the rule");
        look(&home).await;
        assert!(history(&home, "main").contains(&"docs/Private/c.md".to_owned()));
        home.close().await;
    }
}

/// The same when another device renames the folder.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rule_covers_a_folder_another_device_renamed() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&here) {
        return;
    }
    leave_out(&there, &["docs/private"]);
    write_file(there.root(), "docs/private/journal.md", b"personal\n");
    look(&there).await;
    rename_in_app(&here, "main", &pairs()).await;
    sync(&relay, &here, &there).await;
    wait_for_files(
        &there,
        &[
            "Docs/a.md",
            "Docs/b.md",
            "Docs/pic.png",
            "Docs/private/journal.md",
            "Docs/sub/c.md",
        ],
    )
    .await;
    look(&there).await;
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        assert_history(home, "main", &RENAMED);
    }
    here.close().await;
    there.close().await;
}

/// A rule under another spelling only stops new files. The ones History has
/// carry on, in the folder and on the other device.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rule_under_another_spelling_keeps_what_history_has() {
    let relay = FakeRelay::start(RelayState::default());
    let (mut here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&here) {
        return;
    }
    for name in ["a.md", "b.md"] {
        let path = format!("kept/{name}");
        write_file(here.root(), &path, name.as_bytes());
        // Old enough for capture to tell the file from another when it moves.
        std::fs::File::options()
            .write(true)
            .open(here.root().join(&path))
            .and_then(|file| {
                file.set_modified(std::time::SystemTime::now() - Duration::from_secs(3_600))
            })
            .expect("backdate the file");
    }
    look(&here).await;
    sync(&relay, &here, &there).await;
    let ids = object_ids(&here, "main");

    here.close().await;
    leave_out(&here, &["Kept"]);
    here.reopen().await;
    write_file(here.root(), "kept/a.md", b"edited\n");
    write_file(here.root(), "kept/new.md", b"new\n");
    look(&here).await;
    // A move inside the folder is still that file's.
    rename_on_disk(&here, "kept/b.md", "kept/moved.md");
    look(&here).await;
    sync(&relay, &here, &there).await;
    for home in [&here, &there] {
        assert_eq!(object_ids(home, "main"), ids, "{:?}", history(home, "main"));
        let deleted = deletions(home, "main");
        assert!(deleted.is_empty(), "{deleted:?}");
        assert_eq!(text(home, "kept/a.md"), "edited\n");
        assert_eq!(text(home, "kept/moved.md"), "b.md");
    }
    assert!(there.disk("kept/new.md").is_none());
    // The other device's edit still arrives.
    write_file(there.root(), "kept/moved.md", b"from there\n");
    look(&there).await;
    sync(&relay, &here, &there).await;
    assert_eq!(text(&here, "kept/moved.md"), "from there\n");

    // A file moved in from elsewhere leaves dohc, as under any rule.
    rename_on_disk(&here, "docs/a.md", "kept/from-docs.md");
    look(&here).await;
    assert_eq!(deletions(&here, "main"), ["docs/a.md"]);
    let kept = history(&here, "main");
    assert!(!kept.contains(&"kept/from-docs.md".to_owned()), "{kept:?}");
    here.close().await;
    there.close().await;
}

/// Search leaves a file out by a rule for either spelling, and finds the others.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn search_leaves_out_a_folder_under_any_spelling() {
    let home = Home::new().await;
    if !disk_ignores_case(&home) {
        return;
    }
    write_file(home.root(), "docs/hidden/a.md", b"findme\n");
    write_file(home.root(), "docs/open/b.md", b"findme\n");
    look(&home).await;
    assert_eq!(found(&home, "findme").await.len(), 2);
    for (file, line) in [
        ("files.toml", "searchable = false"),
        ("visibility.toml", "visibility = \"hidden\""),
    ] {
        let rule = format!("[[rule]]\npath = \"docs/Hidden/**\"\n{line}\n");
        let file = format!(".dohc/{file}");
        write_file(home.root(), &file, rule.as_bytes());
        look(&home).await;
        assert_eq!(found(&home, "findme").await, ["docs/open/b.md"], "{file}");
        std::fs::remove_file(home.root().join(&file)).expect("remove the rule");
    }
    home.close().await;
}
