//! A tracked large file stays on this computer while the rest of the home
//! syncs: two devices with real folders and capture, and one relay.
use super::folder_case::{push, unclaimed_device, wait_for};
use super::*;
use crate::capture_after_switch::{Home, WS, sha};
use crate::large_files::{FILM, LARGE, content, head, save, store, track_film};

async fn claim(home: &Home) {
    home.call("sync.claim", json!({"workspaceId": WS})).await;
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
            .collect::<Result<_, rusqlite::Error>>()
        })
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
    let mut here = unclaimed_device(&relay).await;
    let there = unclaimed_device(&relay).await;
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

/// Send the large files of `home`, and return how many uploads that took.
async fn send_large(home: &Home, relay: &FakeRelay) -> usize {
    relay.state.lock().unwrap().requests.clear();
    loop {
        let params = json!({"workspaceId": WS});
        let sent = home.call("sync.sendLargeFiles", params).await;
        assert_eq!(sent["accepted"], true, "{sent}");
        assert_eq!(sent["refused"], json!([]), "{sent}");
        if sent["hasMore"] != true {
            break;
        }
    }
    let state = relay.state.lock().unwrap();
    let uploads = state
        .requests
        .iter()
        .filter(|(method, path)| method == "PUT" && path.contains("/blobs/"));
    uploads.count()
}

/// A widget for the film, on both devices: the reference and the film's object.
async fn widget(here: &Home, there: &Home) -> (String, String) {
    let target = json!({"target": {"kind": "file", "path": FILM}});
    let made = here.call("workReferences.make", target).await;
    let reference = made["reference"].as_str().unwrap().to_owned();
    let found = here
        .call("workReferences.resolve", json!({"reference": reference}))
        .await;
    let mapping = serde_json::from_value(json!({
        "reference": reference, "target": found["target"], "createdAtMs": found["createdAtMs"],
    }))
    .unwrap();
    dohc_engine_domain::work_references::learn_work_references(&mut store(there), WS, &[mapping])
        .unwrap();
    let object = found["target"]["objectId"].as_str().unwrap().to_owned();
    (reference, object)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_syncs_both_ways_once_the_server_takes_it() {
    let relay = FakeRelay::start(RelayState::default());
    let mut here = unclaimed_device(&relay).await;
    let there = unclaimed_device(&relay).await;
    claim(&here).await;
    claim(&there).await;
    track_film(&mut here).await;
    save(&here, "note.md", b"for both devices\n").await;
    push(&here, &relay).await;
    let sent = here
        .call("sync.sendLargeFiles", json!({"workspaceId": WS}))
        .await;
    assert_eq!(sent, json!({"accepted": false}));
    pull(&there).await;
    assert_eq!(there.listing(), ["note.md"]);
    assert!(relay.state.lock().unwrap().workspace_blobs.len() < 5);
    let (reference, object) = widget(&here, &there).await;
    let status = async |home: &Home| {
        let references = json!({"references": [reference, "unknown"]});
        home.call("files.largeSync", references).await
    };
    let unsent = |edit| json!([{"path": FILM, "objectId": object, "versionId":"main","sha256":sha(&content(edit)),"byteLength": LARGE}]);
    assert_eq!(
        status(&here).await,
        json!({"unsent": unsent(1), "missing": []})
    );
    let missing = json!([{"reference": reference, "objectId": object, "versionId": "main"}]);
    assert_eq!(
        status(&there).await,
        json!({"unsent": [], "missing": missing})
    );

    relay.state.lock().unwrap().large_files = Some(HashMap::new());
    assert_eq!(send_large(&here, &relay).await, 11);
    push(&here, &relay).await;
    pull(&there).await;
    assert_eq!(there.listing(), [FILM, "note.md"]);
    assert!(there.disk(FILM) == Some(content(1)));
    let settled = json!({"unsent": [], "missing": []});
    assert_eq!(status(&here).await, settled);
    assert_eq!(status(&there).await, settled);

    save(&there, FILM, &content(2)).await;
    assert_eq!(status(&there).await["unsent"], unsent(2));
    assert_eq!(send_large(&there, &relay).await, 1);
    push(&there, &relay).await;
    pull(&here).await;
    assert!(here.disk(FILM) == Some(content(2)));
    assert_eq!(send_large(&here, &relay).await, 0);

    // A deleted file isn't on its way.
    std::fs::remove_file(there.root().join(FILM)).unwrap();
    there.look().await;
    assert_eq!(status(&there).await, settled);
}

/// The other device's file takes the name, and the large file moves beside it.
async fn another_device_takes_the_name(theirs: &str) {
    let relay = FakeRelay::start(RelayState::default());
    let mut here = unclaimed_device(&relay).await;
    let there = unclaimed_device(&relay).await;
    claim(&here).await;
    claim(&there).await;
    track_film(&mut here).await;
    // The first free name is in use.
    save(&here, "film (this computer).mov", b"\xff another file").await;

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

/// The same in a version that both devices have. The other device's copy of it
/// came without the film.
async fn another_device_takes_the_name_in_a_version(theirs: &str) {
    let relay = FakeRelay::start(RelayState::default());
    let mut here = unclaimed_device(&relay).await;
    let there = unclaimed_device(&relay).await;
    claim(&here).await;
    claim(&there).await;
    track_film(&mut here).await;
    let draft = here.create_version("Draft").await;
    push(&here, &relay).await;
    pull(&there).await;
    there.switch(&draft).await.unwrap();
    assert_eq!(there.listing(), Vec::<String>::new());

    save(&there, theirs, b"theirs").await;
    push(&there, &relay).await;
    pull(&here).await;

    let mut names = vec![BESIDE, theirs.split('/').next().unwrap()];
    names.sort_unstable();
    assert_eq!(here.listing(), names);
    assert_eq!(here.disk(theirs), Some(b"theirs".to_vec()));
    assert_eq!(head(&here, &draft, theirs), Some(sha(b"theirs")));
    assert_eq!(here.disk(BESIDE), Some(content(1)));
    assert_eq!(head(&here, &draft, BESIDE), Some(sha(&content(1))));
    assert_eq!(head(&here, "main", FILM), Some(sha(&content(1))));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_in_a_version_moves_beside_another_devices_file() {
    another_device_takes_the_name_in_a_version(FILM).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_in_a_version_moves_beside_a_name_in_another_case() {
    another_device_takes_the_name_in_a_version("Film.MOV").await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_in_a_version_moves_beside_another_devices_folder() {
    another_device_takes_the_name_in_a_version("film.mov/scene.txt").await;
}

/// This device has the film, and another has sent files with these names.
async fn film_and_their_files(relay: &FakeRelay, theirs: &[&str]) -> Home {
    let mut here = unclaimed_device(relay).await;
    let there = unclaimed_device(relay).await;
    claim(&here).await;
    claim(&there).await;
    track_film(&mut here).await;
    for path in theirs {
        save(&there, path, path.as_bytes()).await;
    }
    push(&there, relay).await;
    here
}

/// The film has `bytes` under its new name, and the edit is recorded only there.
/// It is small now and nobody was sent the large one, so it syncs as any file.
async fn assert_edit_stayed_with_the_film(here: &Home, relay: &FakeRelay, bytes: &[u8]) {
    assert_eq!(here.listing(), [BESIDE, FILM]);
    assert_eq!(here.disk(BESIDE).as_deref(), Some(bytes));
    assert_eq!(head(here, "main", BESIDE), Some(sha(bytes)));
    assert_eq!(here.disk(FILM), Some(FILM.as_bytes().to_vec()));
    assert_eq!(head(here, "main", FILM), Some(sha(FILM.as_bytes())));
    push(here, relay).await;
    let sent = serde_json::to_value(&relay.state.lock().unwrap().workspace_ops).unwrap();
    let edit: Vec<_> = sent
        .as_array()
        .unwrap()
        .iter()
        .filter(|op| op.to_string().contains(&sha(bytes)))
        .map(|op| [&op["payload"]["operation"], &op["payload"]["path"]])
        .collect();
    assert_eq!(edit, [["write", BESIDE]], "{sent}");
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

/// Apply the next page, which must fail.
#[cfg(windows)]
async fn pull_fails(here: &Home) {
    let page = here
        .call("sync.fetchPull", json!({"workspaceId": WS}))
        .await;
    let error = here
        .try_call(
            "sync.applyPull",
            json!({"workspaceId": WS, "pageToken": page["pageToken"]}),
        )
        .await
        .unwrap_err();
    assert!(
        error.to_string().contains("workspace operation failed"),
        "{error}"
    );
}

/// Windows refuses to move a file another program has open. Until it is free
/// the page waits, so nothing can write the other device's file over it.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_page_waits_for_a_large_file_in_use() {
    let relay = FakeRelay::start(RelayState::default());
    let mut here = film_and_their_files(&relay, &["before.md", FILM, "after.md"]).await;
    let edit = b"\xffcut down";
    std::fs::write(here.root().join(FILM), edit).unwrap();
    let in_use = folder_case::keep_open(&here, FILM);
    for _ in 0..2 {
        pull_fails(&here).await;
        here.look().await;
        assert_eq!(here.listing(), [FILM]);
        assert_eq!(head(&here, "main", FILM), Some(sha(edit)));
        assert_eq!(head(&here, "main", BESIDE), None);
        here.close().await;
        here.reopen().await;
    }
    drop(in_use);
    pull(&here).await;
    assert_eq!(here.listing(), ["after.md", "before.md", BESIDE, FILM]);
    assert_eq!(here.disk("before.md"), Some(b"before.md".to_vec()));
    std::fs::remove_file(here.root().join("before.md")).unwrap();
    std::fs::remove_file(here.root().join("after.md")).unwrap();
    here.look().await;
    assert_edit_stayed_with_the_film(&here, &relay, edit).await;
}

/// dohc has not recorded the file that has the first free name.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_moves_past_a_file_dohc_has_not_seen() {
    let relay = FakeRelay::start(RelayState::default());
    let here = film_and_their_files(&relay, &[FILM, &format!("{BESIDE}/scene.txt")]).await;
    let second = "film (this computer 2).mov";
    std::fs::write(here.root().join(second), b"\xffunseen").unwrap();
    std::fs::create_dir(here.root().join(BESIDE)).unwrap();
    pull(&here).await;
    let third = "film (this computer 3).mov";
    assert_eq!(here.listing(), [second, third, BESIDE, FILM]);
    assert_eq!(here.disk(third), Some(content(1)));
    assert_eq!(head(&here, "main", third), Some(sha(&content(1))));
    assert_eq!(here.disk(second), Some(b"\xffunseen".to_vec()));
    assert_eq!(head(&here, "main", second), Some(sha(b"\xffunseen")));
    assert_eq!(here.disk(FILM), Some(FILM.as_bytes().to_vec()));
}

/// The folder shows a draft while the other device's file takes the name in
/// main. Only main's film gives way.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_in_another_version_keeps_its_name_on_disk() {
    let relay = FakeRelay::start(RelayState::default());
    let here = film_and_their_files(&relay, &[FILM]).await;
    here.create_version("Draft").await;
    save(&here, FILM, &content(2)).await;
    pull(&here).await;
    assert_eq!(here.listing(), [FILM]);
    assert_eq!(here.disk(FILM), Some(content(2)));
    assert_eq!(head(&here, "main", BESIDE), Some(sha(&content(1))));
    here.switch("main").await.unwrap();
    assert_eq!(here.listing(), [BESIDE, FILM]);
    assert_eq!(here.disk(BESIDE), Some(content(1)));
    assert_eq!(here.disk(FILM), Some(FILM.as_bytes().to_vec()));
}

/// A home that pulled the other device's file after the film was deleted, which
/// dohc had not seen. dohc can look first, and then the film rightly stays
/// deleted. That is another story, so this starts over.
async fn pulled_before_dohc_saw_the_film_go(bytes: Option<&[u8]>) -> Home {
    for _ in 0..5 {
        let relay = FakeRelay::start(RelayState::default());
        let here = film_and_their_files(&relay, &[FILM]).await;
        if let Some(bytes) = bytes {
            save(&here, FILM, bytes).await;
        }
        std::fs::remove_file(here.root().join(FILM)).unwrap();
        pull(&here).await;
        let saw_it_go: bool = crate::capture_after_switch::store(&here)
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM moments WHERE operation='delete')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        if !saw_it_go {
            return here;
        }
        here.close().await;
    }
    panic!("dohc saw the film go before each pull");
}

/// The film was deleted, and dohc has not looked yet. History's copy comes
/// back beside the other device's file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_missing_from_disk_keeps_its_history() {
    let mut here = pulled_before_dohc_saw_the_film_go(None).await;
    here.close().await;
    here.reopen().await;
    assert_eq!(here.disk(FILM), Some(FILM.as_bytes().to_vec()));
    assert_eq!(here.disk(BESIDE), Some(content(1)));
    assert_eq!(head(&here, "main", BESIDE), Some(sha(&content(1))));
}

/// The other device's files take the film's name and then its new one.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_that_moves_twice_ends_at_its_last_name() {
    let relay = FakeRelay::start(RelayState::default());
    let inside = format!("{BESIDE}/scene.txt");
    let here = film_and_their_files(&relay, &[FILM, &inside]).await;
    pull(&here).await;
    let last = "film (this computer) (this computer).mov";
    assert_eq!(here.listing(), [last, BESIDE, FILM]);
    assert_eq!(here.disk(last), Some(content(1)));
    assert_eq!(head(&here, "main", last), Some(sha(&content(1))));
    assert_eq!(here.disk(&inside), Some(inside.clone().into_bytes()));
    assert_eq!(here.disk(FILM), Some(FILM.as_bytes().to_vec()));
}

/// The other device's file has the bytes the film had, and dohc has not seen
/// that the film is gone. Bringing the film back leaves that file alone.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_missing_large_file_does_not_take_the_same_bytes_with_it() {
    let mut here = pulled_before_dohc_saw_the_film_go(Some(FILM.as_bytes())).await;
    here.close().await;
    here.reopen().await;
    assert_eq!(here.listing(), [BESIDE, FILM]);
    assert_eq!(here.disk(FILM), Some(FILM.as_bytes().to_vec()));
    assert_eq!(here.disk(BESIDE), Some(FILM.as_bytes().to_vec()));
}

/// dohc stopped after it moved the film and before it recorded the move.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_move_dohc_did_not_finish_is_undone_when_it_opens() {
    let relay = FakeRelay::start(RelayState::default());
    let mut here = film_and_their_files(&relay, &[FILM]).await;
    // Small enough to sync under a name dohc does not know.
    let edit = b"\xffcut down";
    let stopped = |here: &Home| {
        crate::capture_after_switch::store(here)
            .execute(
                "INSERT INTO unfinished_file_moves VALUES (?1, ?2)",
                [FILM, BESIDE],
            )
            .unwrap();
    };
    let film = here.root().join(FILM);
    let beside = here.root().join(BESIDE);
    here.close().await;
    stopped(&here);
    std::fs::rename(&film, &beside).unwrap();
    std::fs::write(&beside, edit).unwrap();
    here.reopen().await;
    here.look().await;
    assert_eq!(here.listing(), [FILM]);
    assert_eq!(head(&here, "main", FILM), Some(sha(edit)));
    assert_eq!(head(&here, "main", BESIDE), None);

    // It stopped before the move, and someone has since used the other name.
    here.close().await;
    stopped(&here);
    std::fs::write(&beside, b"\xffanother file").unwrap();
    here.reopen().await;
    here.look().await;
    assert_eq!(here.listing(), [BESIDE, FILM]);
    assert_eq!(head(&here, "main", FILM), Some(sha(edit)));
    std::fs::remove_file(&beside).unwrap();
    here.look().await;

    // A pull settles one too, before it moves the film itself.
    stopped(&here);
    std::fs::rename(&film, &beside).unwrap();
    pull(&here).await;
    assert_edit_stayed_with_the_film(&here, &relay, edit).await;
}

/// The move could not be undone, and dohc then recorded the new name itself.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_move_history_has_recorded_since_is_not_undone() {
    let relay = FakeRelay::start(RelayState::default());
    let here = film_and_their_files(&relay, &[FILM]).await;
    let edit = b"\xffcut down";
    let beside = here.root().join(BESIDE);
    std::fs::rename(here.root().join(FILM), &beside).unwrap();
    std::fs::write(&beside, edit).unwrap();
    here.look().await;
    assert_eq!(head(&here, "main", BESIDE), Some(sha(edit)));
    crate::capture_after_switch::store(&here)
        .execute(
            "INSERT INTO unfinished_file_moves VALUES (?1, ?2)",
            [FILM, BESIDE],
        )
        .unwrap();
    pull(&here).await;
    assert_eq!(here.listing(), [BESIDE, FILM]);
    assert_eq!(here.disk(BESIDE), Some(edit.to_vec()));
    assert_eq!(here.disk(FILM), Some(FILM.as_bytes().to_vec()));
}

/// A write still waits for the film, but the film was saved again since. What
/// the write would replace is then an edit like any other.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_outdated_write_does_not_follow_a_large_file_that_moves() {
    let relay = FakeRelay::start(RelayState::default());
    let mut here = film_and_their_files(&relay, &[FILM]).await;
    here.create_version("Edited").await;
    save(&here, FILM, &content(2)).await;
    here.switch("main").await.unwrap();
    save(&here, FILM, &content(3)).await;
    let waits = crate::capture_after_switch::store(&here)
        .execute(
            "UPDATE materialization_jobs SET status = 'pending' \
             WHERE rowid = (SELECT MAX(rowid) FROM materialization_jobs \
               WHERE target_path = ?1 AND job_id GLOB 'version-switch-*')",
            [FILM],
        )
        .unwrap();
    assert_eq!(waits, 1);
    std::fs::write(here.root().join(FILM), content(2)).unwrap();
    pull(&here).await;
    here.close().await;
    here.reopen().await;
    here.look().await;
    assert_eq!(here.listing(), [BESIDE, FILM]);
    assert_eq!(
        here.disk(BESIDE).map(|bytes| sha(&bytes)),
        Some(sha(&content(2)))
    );
    assert_eq!(head(&here, "main", BESIDE), Some(sha(&content(2))));
}

/// Two writes still wait for the film. The first expects the bytes on disk. The
/// second puts back what a rolled back edit replaced, and expects that edit.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_that_moves_gets_its_version_after_a_waiting_edit_is_rolled_back() {
    use dohc_engine_storage::{MaterializationJobSpec, Preimage, enqueue_job};
    let relay = FakeRelay::start(RelayState::default());
    let mut here = film_and_their_files(&relay, &[FILM]).await;
    for bytes in [content(2), content(3), content(1)] {
        save(&here, FILM, &bytes).await;
    }
    let mut db = crate::capture_after_switch::store(&here);
    let tx = db.transaction().unwrap();
    for (now_ms, job_id, expects) in [
        (1, "waits-first", content(2)),
        (2, "rollback-restore_1", content(3)),
    ] {
        let spec = MaterializationJobSpec {
            job_id: job_id.to_owned(),
            workspace_id: WS.to_owned(),
            target_path: FILM.to_owned(),
            content_sha256: sha(&content(1)),
            preimage: Preimage::Present(sha(&expects)),
            target_generation: i64::from(u32::MAX),
            now_ms,
        };
        enqueue_job(&tx, &spec).unwrap();
    }
    tx.commit().unwrap();
    drop(db);
    std::fs::write(here.root().join(FILM), content(2)).unwrap();
    pull(&here).await;
    here.close().await;
    here.reopen().await;
    here.look().await;
    assert_eq!(here.listing(), [BESIDE, FILM]);
    // The write that waited lands on its own after the home opens.
    let film = || here.disk(BESIDE).iter().map(|bytes| sha(bytes)).collect();
    wait_for("the film", film, &[&sha(&content(1))]).await;
}

/// The film still has older bytes, because a player had it open when History
/// wanted to write newer ones. They are not an edit, under either name.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_large_file_that_moves_still_gets_the_version_it_waits_for() {
    use std::os::windows::fs::OpenOptionsExt;
    const SHARE_READ: u32 = 1;
    let relay = FakeRelay::start(RelayState::default());
    let mut here = film_and_their_files(&relay, &[FILM]).await;
    here.create_version("Edited").await;
    save(&here, FILM, &content(2)).await;
    here.switch("main").await.unwrap();
    here.close().await;
    let waits = crate::capture_after_switch::store(&here)
        .execute(
            "UPDATE materialization_jobs SET status = 'pending' \
             WHERE rowid = (SELECT MAX(rowid) FROM materialization_jobs \
               WHERE target_path = ?1 AND job_id GLOB 'version-switch-*')",
            [FILM],
        )
        .unwrap();
    assert_eq!(waits, 1);
    std::fs::write(here.root().join(FILM), content(2)).unwrap();
    let in_use = std::fs::File::options()
        .read(true)
        .share_mode(SHARE_READ)
        .open(here.root().join(FILM))
        .unwrap();
    here.reopen().await;
    drop(in_use);
    pull(&here).await;
    assert_eq!(head(&here, "main", BESIDE), Some(sha(&content(1))));
    here.close().await;
    here.reopen().await;
    assert_eq!(here.disk(BESIDE), Some(content(1)));
    assert_eq!(head(&here, "main", BESIDE), Some(sha(&content(1))));
    assert_eq!(here.disk(FILM), Some(FILM.as_bytes().to_vec()));
}
