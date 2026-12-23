//! A tracked large file stays on this computer while the rest of the home
//! syncs: two devices with real folders and capture, and one relay.
use super::*;
use crate::capture_after_switch::{Home, WS, sha};
use crate::large_files::{FILM, LARGE, content, head, save, store, track_film};

async fn device(relay: &FakeRelay) -> Home {
    let home = Home::on_relay(json!({
        "baseUrl": relay.base_url,
        "bearerToken": BEARER,
        "allowInsecureLoopbackForTests": true,
    }))
    .await;
    home.call("versions.ensureMain", json!({"workspaceId": WS}))
        .await;
    home
}

async fn claim(home: &Home) {
    home.call("sync.claim", json!({"workspaceId": WS})).await;
}

/// Send everything `home` has, and let the other device pull it.
async fn push(home: &Home, relay: &FakeRelay) {
    loop {
        let sent = home.call("sync.push", json!({"workspaceId": WS})).await;
        if sent["hasMore"] != true {
            break;
        }
    }
    publish_pushed_ops(relay, WS, &home.scratch);
}

async fn pull(home: &Home) {
    let mut id = 10_000;
    pull_materialize_and_commit(&home.transport, &home.handle, &mut id, WS).await;
    home.look().await;
}

/// Edit, fork, merge with a conflict, rename, delete and restore the film, and
/// save a note beside it.
async fn work_on_the_film(home: &Home) {
    save(home, "note.md", b"for both devices\n").await;
    save(home, FILM, &content(2)).await;
    let draft = home.create_version("Draft").await;
    save(home, FILM, &content(3)).await;
    home.switch("main").await.unwrap();
    save(home, FILM, &content(4)).await;
    let merged = home
        .call(
            "versionedText.merge",
            json!({
                "path": FILM, "sourceVersionId": draft, "targetVersionId": "main", "origin": "api",
            }),
        )
        .await;
    assert_eq!(merged["status"], "conflict", "{merged}");
    home.call(
        "conflicts.resolve",
        json!({"local": {
            "conflictId": merged["conflictId"], "resolution": "apply-incoming", "objectId": "resolved",
            "writeMomentId": "resolved-write", "deleteMomentId": "resolved-delete",
            "metadataOrigin": "api", "nowMs": 100,
        }}),
    )
    .await;
    assert_eq!(head(home, "main", FILM), Some(sha(&content(3))));
    home.look().await;

    home.call(
        "versionedText.rename",
        json!({"versionId": "main", "fromPath": FILM, "toPath": "cut.mov", "origin": "api"}),
    )
    .await;
    home.look().await;
    // It stays here at any size.
    let small = &content(5)[..1_000];
    save(home, "cut.mov", small).await;
    std::fs::remove_file(home.root().join("cut.mov")).unwrap();
    home.look().await;
    assert_eq!(head(home, "main", "cut.mov"), None);
    let deletion: String = store(home)
        .read_with(|conn| {
            conn.query_row(
                "SELECT moment_id FROM moments ORDER BY moment_order DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    home.call(
        "versionedBinary.writeBlob",
        json!({
            "versionId": "main", "path": "cut.mov", "sha256": sha(small),
            "origin": "restore", "restoreBeforeMomentId": deletion,
        }),
    )
    .await;
    assert_eq!(home.disk("cut.mov").as_deref(), Some(small));
    save(home, "cut.mov", &content(3)).await;
    assert_eq!(head(home, "main", "cut.mov"), Some(sha(&content(3))));
}

/// Nothing sent names a large file, its versions or its bytes.
fn assert_film_not_sent(home: &Home, relay: &FakeRelay) {
    let large: Vec<String> = store(home)
        .read_with(|conn| {
            conn.prepare(
                "SELECT object_id FROM large_files \
                 UNION SELECT m.moment_id FROM moments m JOIN large_files USING (object_id) \
                 UNION SELECT m.after_binary_sha256 FROM moments m \
                   JOIN large_files USING (object_id) WHERE m.after_binary_sha256 IS NOT NULL",
            )?
            .query_map([], |row| row.get(0))?
            .collect()
        })
        .map_err(|error: rusqlite::Error| error)
        .unwrap();
    assert!(large.len() > 10, "{large:?}");
    let waiting: i64 = store(home)
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM replication_pending_conflict_bundles",
                [],
                |row| row.get(0),
            )
        })
        .map_err(|error: rusqlite::Error| error)
        .unwrap();
    assert_eq!(waiting, 0);
    let sent = serde_json::to_string(&relay.state.lock().unwrap().workspace_ops).unwrap();
    assert!(sent.contains("note.md"));
    for part in large.iter().map(String::as_str).chain([FILM, "cut.mov"]) {
        assert!(!sent.contains(part), "the relay was sent {part}");
    }
}

/// `claim_first` makes each change live on a synced home. Otherwise the home
/// joins sync with all of it already in its History.
async fn a_large_file_stays_here(claim_first: bool) {
    let relay = FakeRelay::start(RelayState::default());
    let mut here = device(&relay).await;
    let there = device(&relay).await;
    claim(&there).await;
    if claim_first {
        claim(&here).await;
    }
    track_film(&mut here).await;
    work_on_the_film(&here).await;
    if !claim_first {
        claim(&here).await;
    }
    push(&here, &relay).await;
    assert_film_not_sent(&here, &relay);

    pull(&there).await;
    assert_eq!(there.listing(), ["note.md"]);
    // The version forked after an edit to the film starts from a change this
    // device has, or undo in it would find its History damaged.
    let forked_from: String = store(&there)
        .read_with(|conn| {
            conn.query_row(
                "SELECT m.path FROM versions v JOIN moments m \
                   ON m.workspace_id = v.workspace_id AND m.moment_id = v.fork_moment_id",
                [],
                |row| row.get(0),
            )
        })
        .map_err(|error: rusqlite::Error| error)
        .unwrap();
    assert_eq!(forked_from, "note.md");
    save(&there, "reply.md", b"from the other device\n").await;
    push(&there, &relay).await;
    pull(&here).await;
    assert_eq!(here.listing(), ["cut.mov", "note.md", "reply.md"]);
    assert_eq!(here.disk("cut.mov"), Some(content(3)));
    save(&here, "cut.mov", &content(6)).await;
    assert_eq!(head(&here, "main", "cut.mov"), Some(sha(&content(6))));
    push(&here, &relay).await;
    assert_film_not_sent(&here, &relay);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_stays_on_this_computer_while_the_rest_syncs() {
    a_large_file_stays_here(true).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_home_with_a_large_file_joins_sync_without_it() {
    a_large_file_stays_here(false).await;
}

/// The other device's file takes the name, and the large file moves beside it.
async fn another_device_takes_the_name(theirs: &str) {
    let relay = FakeRelay::start(RelayState::default());
    let mut here = device(&relay).await;
    let there = device(&relay).await;
    claim(&here).await;
    claim(&there).await;
    track_film(&mut here).await;
    // The first free name is in use.
    save(&here, "film (this computer).mov", b"\xff another file").await;

    if let Some((folder, _)) = theirs.split_once('/') {
        std::fs::create_dir(there.root().join(folder)).unwrap();
    }
    save(&there, theirs, b"theirs").await;
    push(&there, &relay).await;
    pull(&here).await;

    let beside = "film (this computer 2).mov";
    let mut names = vec![beside, "film (this computer).mov"];
    names.push(theirs.split('/').next().unwrap());
    names.sort_unstable();
    assert_eq!(here.listing(), names);
    assert_eq!(here.disk(theirs), Some(b"theirs".to_vec()));
    assert_eq!(head(&here, "main", theirs), Some(sha(b"theirs")));
    assert_eq!(here.disk(beside), Some(content(1)));
    assert_eq!(head(&here, "main", beside), Some(sha(&content(1))));

    // It keeps its History, and still stays here.
    assert_eq!(content(2).len(), LARGE);
    save(&here, beside, &content(2)).await;
    assert_eq!(head(&here, "main", beside), Some(sha(&content(2))));
    here.close().await;
    here.reopen().await;
    assert_eq!(here.listing(), names);
    assert_eq!(head(&here, "main", theirs), Some(sha(b"theirs")));
    push(&here, &relay).await;
    let sent = serde_json::to_string(&relay.state.lock().unwrap().workspace_ops).unwrap();
    assert!(!sent.contains(beside), "{sent}");
    pull(&there).await;
    assert_eq!(there.disk(theirs), Some(b"theirs".to_vec()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_moves_beside_another_devices_file() {
    another_device_takes_the_name(FILM).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_moves_beside_a_name_in_another_case() {
    another_device_takes_the_name("Film.MOV").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_moves_beside_another_devices_folder() {
    another_device_takes_the_name("film.mov/scene.txt").await;
}

const BESIDE: &str = "film (this computer).mov";

/// This device has the film, and another has sent files with these names.
async fn film_and_their_files(relay: &FakeRelay, theirs: &[&str]) -> Home {
    let mut here = device(relay).await;
    let there = device(relay).await;
    claim(&here).await;
    claim(&there).await;
    track_film(&mut here).await;
    for path in theirs {
        if let Some((folder, _)) = path.split_once('/') {
            std::fs::create_dir(there.root().join(folder)).unwrap();
        }
        save(&there, path, path.as_bytes()).await;
    }
    push(&there, relay).await;
    here
}

/// The film has `bytes` under its new name, and the edit is recorded only there.
async fn assert_edit_stayed_with_the_film(here: &Home, relay: &FakeRelay, bytes: &[u8]) {
    assert_eq!(here.listing(), [BESIDE, FILM]);
    assert_eq!(here.disk(BESIDE).as_deref(), Some(bytes));
    assert_eq!(head(here, "main", BESIDE), Some(sha(bytes)));
    assert_eq!(here.disk(FILM), Some(FILM.as_bytes().to_vec()));
    assert_eq!(head(here, "main", FILM), Some(sha(FILM.as_bytes())));
    push(here, relay).await;
    let sent = serde_json::to_string(&relay.state.lock().unwrap().workspace_ops).unwrap();
    assert!(!sent.contains(&sha(bytes)), "{sent}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unsaved_edit_stays_with_a_large_file_that_moves() {
    let relay = FakeRelay::start(RelayState::default());
    let here = film_and_their_files(&relay, &[FILM]).await;
    // Small enough to sync, and dohc has not looked at it yet.
    let edit = b"\xffcut down";
    std::fs::write(here.root().join(FILM), edit).unwrap();
    pull(&here).await;
    assert_edit_stayed_with_the_film(&here, &relay, edit).await;
}

/// Windows refuses to move a file another program has open.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_in_use_moves_once_it_is_free() {
    use std::os::windows::fs::OpenOptionsExt;
    const SHARE_READ_AND_WRITE: u32 = 3;
    let relay = FakeRelay::start(RelayState::default());
    let mut here = film_and_their_files(&relay, &[FILM]).await;
    let edit = b"\xffcut down";
    std::fs::write(here.root().join(FILM), edit).unwrap();
    here.settle(&[FILM]);
    let in_use = std::fs::File::options()
        .read(true)
        .share_mode(SHARE_READ_AND_WRITE)
        .open(here.root().join(FILM))
        .unwrap();
    call(
        &here.transport,
        &here.handle,
        &mut 10_000,
        "sync.applyPull",
        json!({"workspaceId": WS}),
    )
    .await;
    for _ in 0..3 {
        here.call("capture.reconcile", json!({})).await;
        assert_eq!(here.listing(), [FILM]);
        assert_eq!(head(&here, "main", FILM), Some(sha(FILM.as_bytes())));
        assert_eq!(head(&here, "main", BESIDE), Some(sha(&content(1))));
    }
    drop(in_use);
    here.close().await;
    here.reopen().await;
    pull(&here).await;
    assert_edit_stayed_with_the_film(&here, &relay, edit).await;
}

/// The other device's files take the film's name and then its new one, with
/// times that say the opposite.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_that_moves_twice_ends_at_its_last_name() {
    let relay = FakeRelay::start(RelayState::default());
    let inside = format!("{BESIDE}/scene.txt");
    let here = film_and_their_files(&relay, &[FILM, &inside]).await;
    {
        let mut state = relay.state.lock().unwrap();
        let count = i64::try_from(state.workspace_ops.len()).unwrap();
        for (at, op) in (0..).zip(&mut state.workspace_ops) {
            op["recordedAtMs"] = json!(1_000 + count - at);
        }
    }
    pull(&here).await;
    let last = "film (this computer) (this computer).mov";
    assert_eq!(here.listing(), [last, BESIDE, FILM]);
    assert_eq!(here.disk(last), Some(content(1)));
    assert_eq!(head(&here, "main", last), Some(sha(&content(1))));
    assert_eq!(here.disk(&inside), Some(inside.clone().into_bytes()));
    assert_eq!(here.disk(FILM), Some(FILM.as_bytes().to_vec()));
}
