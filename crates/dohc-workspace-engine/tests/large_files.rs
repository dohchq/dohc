//! A file tracked past the capture cap, through the real folder scan, History,
//! undo and version switches. Nothing in the app asks for this yet.
use crate::capture_after_switch::{self, Home, WS, secret, sha, write_secret};
use crate::common::{call_with_busy_retry, request, wait_for_undo_placement};
use crate::rpc_relay::rebuild::hold_unreadable;
use dohc_engine_domain::{RenameTextFile, VersionedTextStore};
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_storage::{EngineStore, FILE_PART_BYTES, NoFaults, StorageError, TxnOutcome};
use dohc_engine_testkit::engine_db_path;
use serde_json::json;

pub(crate) const FILM: &str = "film.mov";
pub(crate) const LARGE: usize = 11 * FILE_PART_BYTES;
const MIB: u64 = 1024 * 1024;

pub(crate) fn content(edit: u8) -> Vec<u8> {
    let mut bytes = vec![0xff; LARGE];
    for (at, part) in bytes.chunks_mut(FILE_PART_BYTES).enumerate() {
        part[0] = at as u8;
    }
    bytes[1] = edit;
    bytes
}

pub(crate) fn store(home: &Home) -> EngineStore {
    EngineStore::open(&engine_db_path(&home.scratch).unwrap(), 1).unwrap()
}

/// Save `bytes` as another program does, and let the scan see it.
pub(crate) async fn save(home: &Home, path: &str, bytes: &[u8]) {
    crate::common::write_file(home.root(), path, bytes);
    home.settle(&[path]);
    home.look().await;
}

pub(crate) fn head(home: &Home, version: &str, path: &str) -> Option<String> {
    home.head(version, path).map(|(sha256, _)| sha256)
}

/// The refusal of a switch that a file past `limit` stops.
fn too_large(path: &str, bytes: u64, limit: u64) -> String {
    let file = json!({"path": path, "byteLength": bytes, "limitBytes": limit});
    json!({"blocked": [{"reason": "too-large", "count": 1, "files": [file]}]}).to_string()
}

/// A folder with the tracked film and an untracked file of the same size.
async fn home_with_film() -> Home {
    let mut home = Home::new().await;
    for path in [FILM, "beside.mov"] {
        save(&home, path, &content(1)).await;
        assert_eq!(head(&home, "main", path), None);
    }
    track_film(&mut home).await;
    home
}

/// Put the film in the folder, where the scan leaves it alone, and track it.
pub(crate) async fn track_film(home: &mut Home) {
    save(home, FILM, &content(1)).await;
    let tracked = home.call("files.trackLarge", track(FILM, true)).await;
    assert_eq!(tracked["byteLength"], LARGE);
    home.look().await;
}

fn track(path: &str, upgrade: bool) -> serde_json::Value {
    json!({"path": path, "upgrade": upgrade})
}

/// Why dohc refuses to track `path`.
async fn refusal(home: &Home, path: &str, upgrade: bool) -> String {
    home.try_call("files.trackLarge", track(path, upgrade))
        .await
        .unwrap_err()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn tracking_a_large_file_changes_the_store_once_it_can_be_kept() {
    let home = Home::new().await;
    save(&home, FILM, &content(1)).await;
    save(&home, "small.mov", b"\xffsmall").await;
    save(&home, "grown.mov", b"\xffsmall").await;
    save(&home, "grown.mov", &content(1)).await;
    save(&home, "notes.md", &vec![b'a'; LARGE]).await;
    // One whose growth no scan has seen.
    save(&home, "synced.mov", b"\xffsmall").await;
    std::fs::write(home.root().join("synced.mov"), content(1)).unwrap();
    // The other side of a conflict, as dohc names it.
    std::fs::write(home.root().join("film.mov.1.conflict"), content(1)).unwrap();
    for folder in [".env", "renders"] {
        std::fs::create_dir(home.root().join(folder)).unwrap();
        std::fs::write(home.root().join(folder).join(FILM), content(1)).unwrap();
    }
    std::fs::write(
        home.root().join(".dohc/files.toml"),
        "[[rule]]\npath = \"renders/film.mov\"\ntracked = false\n",
    )
    .unwrap();
    std::fs::File::create(home.root().join("long.mov"))
        .unwrap()
        .set_len(64 * MIB + 1)
        .unwrap();
    let too_large = format!(
        "large-file-too-large: limit {} bytes, observed {} bytes",
        64 * MIB,
        64 * MIB + 1
    );
    for (path, upgrade, reason) in [
        (FILM, false, "large-files-not-enabled"),
        ("gone.mov", true, "large-file-missing"),
        ("notes.md", true, "large-file-is-text"),
        ("long.mov", true, &too_large),
        ("small.mov", true, "large-file-syncs"),
        ("synced.mov", true, "large-file-replaces-synced"),
        (".env/film.mov", true, "large-file-excluded"),
        ("renders/film.mov", true, "large-file-excluded"),
        #[cfg(windows)]
        ("Renders/film.mov", true, "large-file-excluded"),
        ("film.mov.1.conflict", true, "large-file-excluded"),
    ] {
        let refused = refusal(&home, path, upgrade).await;
        assert!(
            refused.contains(&format!("{reason:?}")),
            "{path}: {refused}"
        );
    }
    let limit = 64 * MIB;
    assert_eq!(
        home.call("files.large", json!({})).await,
        json!({"enabled": false, "limitBytes": limit, "paths": []})
    );

    home.call("files.trackLarge", track(FILM, true)).await;
    assert_eq!(head(&home, "main", FILM), Some(sha(&content(1))));
    // The next one needs no agreement, and tracking twice changes nothing.
    save(&home, "second.mov", &content(2)).await;
    for path in ["second.mov", FILM] {
        home.call("files.trackLarge", track(path, false)).await;
    }
    assert_eq!(
        home.call("files.large", json!({})).await,
        json!({"enabled": true, "limitBytes": limit, "paths": [FILM, "second.mov"]})
    );
    save(&home, FILM, &content(3)).await;
    assert_eq!(head(&home, "main", FILM), Some(sha(&content(3))));
    // This one still syncs, at the size it had before it grew.
    let refused = refusal(&home, "grown.mov", false).await;
    assert!(refused.contains("large-file-replaces-synced"), "{refused}");
    assert_eq!(head(&home, "main", "grown.mov"), Some(sha(b"\xffsmall")));
}

/// A file that grows past the size History keeps stays in History as it was,
/// and dohc lists it until it is small again or gone.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_that_outgrows_the_cap_keeps_its_older_version_and_is_listed() {
    let mut home = Home::new().await;
    let older = b"\xffsmall";
    let listed =
        async |home: &Home| home.call("watcher.status", json!({})).await["outgrownFiles"].clone();
    for path in ["grown.mov", "longer.mov", "gone.mov"] {
        save(&home, path, older).await;
    }
    // One no older version of is anywhere.
    save(&home, "new.mov", &content(1)).await;
    save(&home, "grown.mov", &content(1)).await;
    save(&home, "gone.mov", &content(1)).await;
    // Past the size a look reads at all.
    std::fs::File::options()
        .write(true)
        .open(home.root().join("longer.mov"))
        .unwrap()
        .set_len(64 * MIB + 1)
        .unwrap();
    home.look().await;
    let all = json!(["gone.mov", "grown.mov", "longer.mov"]);
    assert_eq!(listed(&home).await, all);
    for path in ["grown.mov", "longer.mov", "gone.mov"] {
        assert_eq!(head(&home, "main", path), Some(sha(older)), "{path}");
    }

    home.close().await;
    home.reopen().await;
    home.look().await;
    assert_eq!(listed(&home).await, all);
    assert_eq!(head(&home, "main", "grown.mov"), Some(sha(older)));

    save(&home, "grown.mov", b"\xffagain").await;
    std::fs::remove_file(home.root().join("gone.mov")).unwrap();
    home.look().await;
    assert_eq!(listed(&home).await, json!(["longer.mov"]));
    assert_eq!(head(&home, "main", "grown.mov"), Some(sha(b"\xffagain")));
    assert_eq!(head(&home, "main", "gone.mov"), None);
}

/// A share someone else owns opens without a folder scan, so no later change
/// to a large file there would be recorded.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_share_does_not_take_in_a_large_file() {
    let mut home = Home::new().await;
    save(&home, FILM, &content(1)).await;
    home.close().await;
    let params = json!({
        "rootDir": home.root().to_string_lossy(), "workspaceId": WS,
        "captureMode": "none", "projectCollections": true,
    });
    let opened = call_with_busy_retry(
        &home.transport,
        RequestContext::unbounded(),
        request(1, "workspace.open", None, params),
    )
    .await
    .unwrap();
    home.handle = serde_json::from_value(opened.result["workspace"].clone()).unwrap();
    let refused = refusal(&home, FILM, true).await;
    assert!(refused.contains("Forbidden"), "{refused}");
    assert_eq!(home.call("files.large", json!({})).await["enabled"], false);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_tracked_large_file_keeps_its_edits_versions_and_deletion() {
    let home = home_with_film().await;
    save(&home, FILM, &content(2)).await;
    assert_eq!(head(&home, "main", FILM), Some(sha(&content(2))));

    let draft = home.create_version("Draft").await;
    save(&home, FILM, &content(3)).await;
    assert_eq!(head(&home, &draft, FILM), Some(sha(&content(3))));
    home.switch("main").await.unwrap();
    assert_eq!(home.disk(FILM), Some(content(2)));

    // An earlier version, by its hash, as History restores it.
    home.call(
        "versionedBinary.writeBlob",
        json!({"versionId": "main", "path": FILM, "sha256": sha(&content(1)), "origin": "restore"}),
    )
    .await;
    assert_eq!(home.disk(FILM), Some(content(1)));
    home.look().await;
    assert_eq!(head(&home, "main", FILM), Some(sha(&content(1))));

    std::fs::remove_file(home.root().join(FILM)).unwrap();
    home.look().await;
    assert_eq!(head(&home, "main", FILM), None);
    let deletion: String = store(&home)
        .read_with(|conn| {
            conn.query_row(
                "SELECT moment_id FROM moments WHERE path = ?1 ORDER BY moment_order DESC LIMIT 1",
                [FILM],
                |row| row.get(0),
            )
        })
        .unwrap();
    home.call(
        "versionedBinary.writeBlob",
        json!({
            "versionId": "main", "path": FILM, "sha256": sha(&content(1)),
            "origin": "restore", "restoreBeforeMomentId": deletion,
        }),
    )
    .await;
    assert_eq!(home.disk(FILM), Some(content(1)));
    save(&home, FILM, &content(4)).await;
    assert_eq!(head(&home, "main", FILM), Some(sha(&content(4))));

    home.switch(&draft).await.unwrap();
    assert_eq!(home.disk(FILM), Some(content(3)));
    assert_eq!(home.disk("beside.mov"), Some(content(1)));
    assert_eq!(head(&home, "main", "beside.mov"), None);
    assert_eq!(home.listing(), ["beside.mov", FILM]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_large_file_keeps_its_last_version_past_the_limit_and_its_name_changes() {
    let mut home = home_with_film().await;
    std::fs::File::options()
        .write(true)
        .open(home.root().join(FILM))
        .unwrap()
        .set_len(65 * FILE_PART_BYTES as u64)
        .unwrap();
    home.settle(&[FILM]);
    home.look().await;
    assert_eq!(head(&home, "main", FILM), Some(sha(&content(1))));
    save(&home, FILM, &content(2)).await;
    assert_eq!(head(&home, "main", FILM), Some(sha(&content(2))));

    std::fs::rename(home.root().join(FILM), home.root().join("final.mov")).unwrap();
    home.look().await;
    assert_eq!(head(&home, "main", "final.mov"), Some(sha(&content(2))));
    save(&home, "final.mov", &content(3)).await;
    assert_eq!(head(&home, "main", "final.mov"), Some(sha(&content(3))));

    // A move dohc made, and its undo.
    home.close().await;
    let operation = "dohc-operation:move";
    VersionedTextStore::new(&mut store(&home))
        .rename_text_file(
            &RenameTextFile {
                workspace_id: WS.into(),
                version_id: "main".into(),
                from_path: "final.mov".into(),
                to_path: "moved.mov".into(),
                moment_id: "move".into(),
                request_id: None,
                metadata_origin: "api".into(),
                metadata_summary: None,
                metadata_correlation_id: Some(operation.into()),
                author_json: None,
                now_ms: 3,
            },
            &NoFaults,
        )
        .unwrap();
    std::fs::rename(home.root().join("final.mov"), home.root().join("moved.mov")).unwrap();
    home.reopen().await;
    wait_for_undo_placement(&home.transport, &home.handle, operation, "undo-move").await;
    assert_eq!(home.disk("final.mov"), Some(content(3)));
    assert_eq!(home.listing(), ["beside.mov", "final.mov"]);
}

/// The active version decides what a rollback elsewhere may take off the disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_rollback_in_another_version_leaves_the_file_on_disk() {
    let home = home_with_film().await;
    let draft = home.create_version("Draft").await;
    home.switch("main").await.unwrap();
    std::fs::remove_file(home.root().join(FILM)).unwrap();
    home.look().await;
    assert_eq!(head(&home, "main", FILM), None);
    // Back on disk, and dohc has not looked yet.
    std::fs::write(home.root().join(FILM), content(1)).unwrap();
    home.call(
        "versionedText.write",
        json!({"versionId": draft, "path": "notes.md", "text": "a\n", "origin": "api"}),
    )
    .await;
    let moment: String = store(&home)
        .read_with(|conn| {
            conn.query_row(
                "SELECT moment_id FROM moments WHERE path = 'notes.md'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    home.call(
        "versionedText.rollback",
        json!({"versionId": draft, "path": "notes.md", "mutationMomentId": moment, "origin": "api"}),
    )
    .await;
    assert_eq!(home.disk(FILM), Some(content(1)));
}

/// The file on disk is the only whole copy once its stored parts are damaged.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_keeps_a_file_whose_stored_parts_are_damaged() {
    let mut home = home_with_film().await;
    home.create_version("Draft").await;
    save(&home, FILM, &content(2)).await;
    home.close().await;
    let damaged = store(&home)
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE file_parts SET bytes = X'00' WHERE sha256 = ?1",
                [sha(&content(2)[..FILE_PART_BYTES])],
            )
            .map_err(StorageError::persist_public)
        })
        .unwrap();
    assert!(matches!(damaged, TxnOutcome::Committed(1)));
    home.reopen().await;
    let _ = home.switch("main").await;
    assert_eq!(home.disk(FILM), Some(content(2)));
}

/// A switch replaces what it can read, and no History holds this file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_untracked_large_file_stops_a_switch_that_would_replace_it() {
    let home = home_with_film().await;
    save(&home, "clip.mov", &[0xff, 1]).await;
    let draft = home.create_version("Draft").await;
    save(&home, "clip.mov", &[0xff, 2]).await;
    save(&home, "clip.mov", &content(7)).await;
    assert_eq!(head(&home, &draft, "clip.mov"), Some(sha(&[0xff, 2])));
    let refused = home.switch("main").await.unwrap_err();
    assert_eq!(refused, too_large("clip.mov", LARGE as u64, 10 * MIB));
    assert_eq!(home.active().await, draft);
    assert_eq!(home.disk("clip.mov"), Some(content(7)));
}

/// The version left has the file and the other has none, so it stays on disk
/// as it is, and a switch back finds it there.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_that_outgrew_the_cap_stays_through_a_switch_away_and_back() {
    let home = Home::new().await;
    save(&home, "plan.mov", &[0xff]).await;
    let draft = home.create_version("Draft").await;
    save(&home, "clip.mov", &[0xff, 1]).await;
    save(&home, "clip.mov", &content(7)).await;
    for version in ["main", draft.as_str()] {
        home.switch(version).await.unwrap();
        home.look().await;
        assert_eq!(home.disk("clip.mov"), Some(content(7)), "{version}");
        assert_eq!(head(&home, "main", "clip.mov"), None, "{version}");
        let older = Some(sha(&[0xff, 1]));
        assert_eq!(head(&home, &draft, "clip.mov"), older, "{version}");
    }
    std::fs::remove_file(home.root().join("clip.mov")).unwrap();
    home.look().await;
    assert_eq!(head(&home, &draft, "clip.mov"), None);
}

/// A rename outside dohc takes the older version to the new name, whether dohc
/// is running or not.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_renamed_file_that_outgrew_the_cap_keeps_its_older_version() {
    let mut home = Home::new().await;
    let older = Some(sha(b"\xffsmall"));
    let rename = |home: &Home, from: &str, to: &str| {
        std::fs::rename(home.root().join(from), home.root().join(to)).unwrap();
    };
    for (from, to) in [("grown.mov", "a.mov"), ("longer.mov", "b.mov")] {
        save(&home, from, b"\xffsmall").await;
        // Renamed before any look sees that it grew.
        rename(&home, from, to);
        let bytes = if to == "a.mov" { 10 * MIB } else { 64 * MIB } + 1;
        let file = std::fs::File::options()
            .write(true)
            .open(home.root().join(to));
        file.unwrap().set_len(bytes).unwrap();
        home.look().await;
        assert_eq!(head(&home, "main", from), None, "{from}");
        assert_eq!(head(&home, "main", to), older, "{to}");
    }
    // Closed twice, and the second time after a save that replaced the file.
    for renames in [
        [("a.mov", "again.mov"), ("b.mov", "back.mov")],
        [("again.mov", "c.mov"), ("back.mov", "d.mov")],
    ] {
        home.close().await;
        for (from, to) in renames {
            rename(&home, from, to);
        }
        home.reopen().await;
        home.look().await;
        for (from, to) in renames {
            assert_eq!(head(&home, "main", from), None, "{from}");
            assert_eq!(head(&home, "main", to), older, "{to}");
        }
        if renames[1].1 == "back.mov" {
            let copy = home.root().join("back.mov.tmp");
            let file = std::fs::File::create(&copy).unwrap();
            file.set_len(64 * MIB + 2).unwrap();
            drop(file);
            rename(&home, "back.mov.tmp", "back.mov");
            home.look().await;
            assert_eq!(head(&home, "main", "back.mov"), older);
        }
    }
    // A new spelling of its name is still the same file.
    let mut names = ["c.mov", "d.mov"];
    if cfg!(any(windows, target_os = "macos")) {
        rename(&home, "c.mov", "C.mov");
        rename(&home, "d.mov", "D.mov");
        home.look().await;
        names = ["C.mov", "D.mov"];
        for path in names {
            assert_eq!(head(&home, "main", path), older, "{path}");
        }
        for path in ["c.mov", "d.mov"] {
            assert_eq!(head(&home, "main", path), None, "{path}");
        }
    }
    let status = home.call("watcher.status", json!({})).await;
    assert_eq!(status["outgrownFiles"], json!(names));

    // The list follows the disk at once.
    for path in names {
        std::fs::write(home.root().join(path), b"\xffsmall").unwrap();
    }
    let status = home.call("watcher.status", json!({})).await;
    assert_eq!(status["outgrownFiles"], json!([]));
}

/// A file dohc wrote itself, as it does with one another device sent, grows
/// here and is then deleted here. Its deletion is recorded.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_dohc_wrote_that_outgrew_the_cap_is_deleted_when_the_person_deletes_it() {
    let mut home = Home::new().await;
    save(&home, "plan.mov", &[0xff]).await;
    let draft = home.create_version("Draft").await;
    home.write_text(&draft, "sent.txt", "sent\n", "api").await;
    home.look().await;
    save(&home, "sent.txt", &vec![b'a'; LARGE]).await;
    assert_eq!(head(&home, &draft, "sent.txt"), Some(sha(b"sent\n")));
    home.close().await;
    home.reopen().await;
    home.look().await;
    assert_eq!(head(&home, &draft, "sent.txt"), Some(sha(b"sent\n")));
    std::fs::remove_file(home.root().join("sent.txt")).unwrap();
    home.look().await;
    assert_eq!(head(&home, &draft, "sent.txt"), None);
}

/// A large file at a path where the other version has a file is that version's
/// own only when a switch left it there. A person decides about any other, and
/// neither version's file changes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_asks_about_a_large_file_it_did_not_leave() {
    let home = Home::new().await;
    save(&home, "plan.mov", &[0xff]).await;
    let draft = home.create_version("Draft").await;
    save(&home, "clip.mov", &[0xff, 1]).await;
    home.switch("main").await.unwrap();
    assert_eq!(home.disk("clip.mov"), None);
    let refused = Err(too_large("clip.mov", LARGE as u64, 10 * MIB));

    save(&home, "clip.mov", &content(7)).await;
    assert_eq!(home.switch(&draft).await, refused);
    std::fs::remove_file(home.root().join("clip.mov")).unwrap();
    home.look().await;
    home.switch(&draft).await.unwrap();

    // The version's own stays, but another then takes its place.
    save(&home, "clip.mov", &content(7)).await;
    home.switch("main").await.unwrap();
    save(&home, "other.mov", &content(8)).await;
    std::fs::rename(home.root().join("other.mov"), home.root().join("clip.mov")).unwrap();
    home.look().await;
    assert_eq!(home.switch(&draft).await, refused);
    assert_eq!(home.disk("clip.mov"), Some(content(8)));
    assert_eq!(head(&home, &draft, "clip.mov"), Some(sha(&[0xff, 1])));
}

/// As for other files, with the size a protected file has a version up to. dohc
/// has no copy of one past it, so a switch never replaces or removes it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_never_replaces_a_protected_file_too_large_to_save() {
    let mut home = Home::new().await;
    save(&home, "plan.mov", &[0xff]).await;
    let draft = home.create_version("Draft").await;
    write_secret(&mut home, &draft, "KEY=draft\n").await;
    home.look().await;
    home.switch("main").await.unwrap();
    assert_eq!(home.disk(".env"), None);

    let typed = vec![b'k'; 2 * MIB as usize];
    save(&home, ".env", &typed).await;
    let refused = Err(too_large(".env", 2 * MIB, MIB));
    assert_eq!(home.switch(&draft).await, refused);
    assert_eq!(home.disk(".env").as_deref(), Some(&typed[..]));
    std::fs::remove_file(home.root().join(".env")).unwrap();
    home.look().await;

    // One that grew too large also keeps its version active.
    home.switch(&draft).await.unwrap();
    save(&home, ".env", &typed).await;
    assert_eq!(home.switch("main").await, refused);
    assert_eq!(home.disk(".env").as_deref(), Some(&typed[..]));
    assert_eq!(secret(&home, &draft).await, "KEY=draft\n");

    // So does one past what a scan reads.
    let file = std::fs::File::options()
        .write(true)
        .open(home.root().join(".env"));
    file.unwrap().set_len(64 * MIB + 1).unwrap();
    let refused = Err(too_large(".env", 64 * MIB + 1, MIB));
    assert_eq!(home.switch("main").await, refused);
    assert_eq!(home.active().await, draft);
}

/// A protected file that grew and got a new name just before a version change
/// takes its older version to that name, and the change stops.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_follows_a_protected_file_that_grew_and_was_renamed() {
    let home = Home::new().await;
    save(&home, "plan.mov", &[0xff]).await;
    home.create_version("Draft").await;
    save(&home, ".env", b"KEY=typed\n").await;
    let file = std::fs::File::options()
        .write(true)
        .open(home.root().join(".env"));
    file.unwrap().set_len(64 * MIB + 1).unwrap();
    std::fs::rename(home.root().join(".env"), home.root().join("prod.env")).unwrap();
    let refused = Err(too_large("prod.env", 64 * MIB + 1, MIB));
    assert_eq!(home.switch("main").await, refused);
}

/// The protected text History has at `path`.
async fn stored(home: &Home, version: &str, path: &str) -> Option<String> {
    let at = json!({"versionId": version, "path": path});
    let found = home.try_call("secrets.materialize", at).await.ok()?;
    found["text"].as_str().map(str::to_owned)
}

/// A protected file that grew waits under its old name when History can't store
/// the new one, also after a refused version change makes capture start again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_protected_file_that_waits_under_its_old_name_outlasts_a_refused_switch() {
    let home = Home::new().await;
    save(&home, "plan.mov", &[0xff]).await;
    let draft = home.create_version("Draft").await;
    save(&home, "prod.env", b"KEY=typed\n").await;
    let kept = stored(&home, &draft, "prod.env").await;
    assert!(kept.is_some());
    let file = std::fs::File::options()
        .write(true)
        .open(home.root().join("prod.env"));
    file.unwrap().set_len(MIB + 1).unwrap();
    home.look().await;
    std::fs::rename(home.root().join("prod.env"), home.root().join("%2eenv")).unwrap();
    // Right away, and once capture has started again and settled.
    for settles in [false, false, true, true] {
        home.switch("main").await.unwrap_err();
        if settles {
            home.look().await;
        }
        assert_eq!(stored(&home, &draft, "prod.env").await, kept);
    }
    std::fs::rename(home.root().join("%2eenv"), home.root().join("test.env")).unwrap();
    home.look().await;
    assert_eq!(stored(&home, &draft, "prod.env").await, None);
    assert_eq!(stored(&home, &draft, "test.env").await, kept);
}

/// A refused version change saw and recorded a new file under the name of one
/// that grew and moved. Once that new file is deleted, its text doesn't go to
/// the one that moved.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_switch_remembers_that_another_file_took_a_name() {
    let home = Home::new().await;
    save(&home, "plan.mov", &[0xff]).await;
    let draft = home.create_version("Draft").await;
    for path in [".env", "prod.env"] {
        save(&home, path, b"KEY=typed\n").await;
    }
    save(&home, "film.mov", &[0xff, 1]).await;
    let grow = |path: &str, bytes: u64| {
        let file = std::fs::File::options()
            .write(true)
            .open(home.root().join(path));
        file.unwrap().set_len(bytes).unwrap();
    };
    // This one keeps stopping the version change.
    grow(".env", MIB + 1);
    grow("prod.env", MIB + 1);
    grow("film.mov", 11 * MIB);
    home.look().await;

    let refused = Err(too_large(".env", MIB + 1, MIB));
    for (from, to, text) in [
        ("prod.env", "backup.env", &b"KEY=other\n"[..]),
        ("film.mov", "clip.mov", &[0xff, 2]),
    ] {
        std::fs::rename(home.root().join(from), home.root().join(to)).unwrap();
        std::fs::write(home.root().join(from), text).unwrap();
    }
    assert_eq!(home.switch("main").await, refused);
    for path in ["prod.env", "film.mov"] {
        std::fs::remove_file(home.root().join(path)).unwrap();
    }
    assert_eq!(home.switch("main").await, refused);
    home.look().await;
    for path in ["prod.env", "backup.env"] {
        assert_eq!(stored(&home, &draft, path).await, None, "{path}");
    }
    for path in ["film.mov", "clip.mov"] {
        assert_eq!(head(&home, &draft, path), None, "{path}");
    }
}

/// A refused version change saw a much larger file replace a synced one. When
/// that file then gets a new name, the older version goes along.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_refused_switch_remembers_the_large_file_that_replaced_a_synced_one() {
    // What stops the change: a file too large to save, or one it can't read,
    // which keeps it from recording anything.
    for unreadable in [false, true] {
        let home = Home::new().await;
        save(&home, "plan.mov", &[0xff]).await;
        let draft = home.create_version("Draft").await;
        save(&home, ".env", b"KEY=typed\n").await;
        save(&home, "film.mov", &[0xff, 1]).await;
        save(&home, "song.wav", &[0xff, 2]).await;
        save(&home, "tape.mov", &[0xff, 7]).await;
        // A file dohc keeps at this size, and one that grew into its double.
        save(&home, "kept.mov", &content(1)).await;
        home.call("files.trackLarge", track("kept.mov", true)).await;
        save(&home, "twin.mov", &[0xff, 8]).await;
        save(&home, "twin.mov", &content(1)).await;
        // Each will take the next one's name: one a scan reads, one past that,
        // and one whose own name then goes to a new file.
        let taken = [
            ("left.mov", "right.mov", "both.mov", 11 * MIB),
            ("tall.mov", "wide.mov", "huge.mov", 65 * MIB),
            ("used.mov", "next.mov", "last.mov", 11 * MIB),
        ];
        for (at, (from, onto, _, bytes)) in (3_u8..).zip(taken) {
            save(&home, from, &[0xff, at]).await;
            save(&home, onto, &[0xfe, at]).await;
            let file = std::fs::File::options()
                .write(true)
                .open(home.root().join(from));
            file.unwrap().set_len(bytes).unwrap();
        }
        home.look().await;
        if !unreadable {
            let file = std::fs::File::options()
                .write(true)
                .open(home.root().join(".env"));
            file.unwrap().set_len(MIB + 1).unwrap();
            home.look().await;
        }
        std::fs::write(home.root().join("fresh.mov"), [0xff, 9]).unwrap();
        home.look().await;
        let held = unreadable.then(|| hold_unreadable(&home.root().join("plan.mov")));
        if matches!(held, Some(None)) {
            return; // This process can read it anyway.
        }

        // One past what a scan reads, one it reads, and one just written.
        for (path, bytes) in [
            ("film.mov", 65 * MIB),
            ("song.wav", 11 * MIB),
            ("fresh.mov", 11 * MIB),
        ] {
            let new = home.root().with_file_name(path);
            let file = std::fs::File::create(&new).unwrap();
            file.set_len(bytes).unwrap();
            drop(file);
            std::fs::rename(new, home.root().join(path)).unwrap();
        }
        for (from, onto, ..) in taken {
            std::fs::rename(home.root().join(from), home.root().join(onto)).unwrap();
        }
        std::fs::write(home.root().join("used.mov"), [0xfd]).unwrap();
        // Two without a time, as when they are written while a scan reads them.
        for (path, bytes) in [("tape.mov", 11 * MIB), ("twin.mov", LARGE as u64)] {
            let file = std::fs::File::options()
                .write(true)
                .open(home.root().join(path))
                .unwrap();
            file.set_len(bytes).unwrap();
            dohc_engine_testkit::set_modified(&file, std::time::SystemTime::UNIX_EPOCH).unwrap();
        }
        std::fs::rename(home.root().join("twin.mov"), home.root().join("kept.mov")).unwrap();
        let refused = home.switch("main").await.unwrap_err();
        if unreadable {
            assert!(
                refused.contains("Could not scan workspace paths"),
                "{refused}"
            );
        } else {
            assert_eq!(refused, too_large(".env", MIB + 1, MIB));
        }
        for (from, to) in [
            ("film.mov", "clip.mov"),
            ("song.wav", "tune.wav"),
            ("fresh.mov", "new.mov"),
            ("tape.mov", "reel.mov"),
            ("kept.mov", "copy.mov"),
            ("right.mov", "both.mov"),
            ("wide.mov", "huge.mov"),
            ("next.mov", "last.mov"),
        ] {
            std::fs::rename(home.root().join(from), home.root().join(to)).unwrap();
        }
        drop(held);
        // Until capture has read the file it could not.
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(30);
        loop {
            home.look().await;
            let status = home.call("watcher.status", json!({})).await;
            if status["degraded"] == false {
                break;
            }
            assert!(tokio::time::Instant::now() < deadline, "{status}");
        }
        for (from, to, older) in [
            ("film.mov", "clip.mov", [0xff, 1]),
            ("song.wav", "tune.wav", [0xff, 2]),
            ("fresh.mov", "new.mov", [0xff, 9]),
            ("tape.mov", "reel.mov", [0xff, 7]),
        ] {
            assert_eq!(head(&home, &draft, from), None, "{from}");
            assert_eq!(head(&home, &draft, to), Some(sha(&older)), "{to}");
        }
        assert_eq!(head(&home, &draft, "twin.mov"), None);
        assert_eq!(head(&home, &draft, "kept.mov"), None);
        assert_eq!(head(&home, &draft, "copy.mov"), Some(sha(&content(1))));
        // The older version of the name it took goes along.
        for (at, (from, onto, to, _)) in (3_u8..).zip(taken) {
            let new = (from == "used.mov").then(|| sha(&[0xfd]));
            assert_eq!(head(&home, &draft, from), new, "{from}");
            assert_eq!(head(&home, &draft, onto), None, "{onto}");
            assert_eq!(head(&home, &draft, to), Some(sha(&[0xfe, at])), "{to}");
        }
    }
}

/// A file dohc keeps at a large size can grow past what a scan reads, and is
/// still followed to a new name.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_kept_large_file_past_the_scan_limit_keeps_its_history_through_a_rename() {
    let home = home_with_film().await;
    let grow = |path: &str| {
        let file = std::fs::File::options()
            .write(true)
            .open(home.root().join(path));
        file.unwrap().set_len(64 * MIB + 1).unwrap();
    };
    grow(FILM);
    home.look().await;
    std::fs::rename(home.root().join(FILM), home.root().join("clip.mov")).unwrap();
    home.look().await;
    assert_eq!(head(&home, "main", FILM), None);
    assert_eq!(head(&home, "main", "clip.mov"), Some(sha(&content(1))));
    let status = home.call("watcher.status", json!({})).await;
    assert_eq!(status["degraded"], false, "{status}");
}

/// Text is kept only up to the size of a synced file, so a large file dohc
/// keeps can't take a name for text. It waits under its old name with its
/// History, and is followed once its name is for other files again.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_kept_large_file_renamed_to_a_text_name_waits_under_its_old_name() {
    let home = home_with_film().await;
    let draft = home.create_version("Draft").await;
    let kept = Some(sha(&content(1)));
    std::fs::rename(home.root().join(FILM), home.root().join("film.txt")).unwrap();
    home.look().await;
    assert_eq!(head(&home, &draft, FILM), kept);
    assert_eq!(head(&home, &draft, "film.txt"), None);
    // A version change names it, and records nothing as deleted.
    let refused = Err(too_large("film.txt", LARGE as u64, 10 * MIB));
    // Asking again right away doesn't change that.
    for _ in 0..3 {
        assert_eq!(home.switch("main").await, refused);
        assert_eq!(head(&home, &draft, FILM), kept);
    }
    std::fs::rename(home.root().join("film.txt"), home.root().join("clip.mov")).unwrap();
    home.look().await;
    assert_eq!(head(&home, &draft, FILM), None);
    assert_eq!(head(&home, &draft, "clip.mov"), kept);
}

/// A shared page keeps its name in History. One renamed past the size History
/// keeps stops a version change, which names it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_names_a_shared_page_that_waits_under_its_old_name() {
    let mut home = Home::new().await;
    save(&home, "plan.md", b"plan").await;
    let draft = home.create_version("Draft").await;
    home.switch("main").await.unwrap();
    home.look().await;
    home.close().await;
    let store = capture_after_switch::store(&home);
    store.pragma_update(None, "foreign_keys", false).unwrap();
    let claim = sha(b"claim");
    let shared = store
        .execute(
            "INSERT INTO ydoc_owner_bindings (workspace_id, main_version_id, object_id, \
             lineage_claim_id, binding_json, relay_database_namespace, binding_revision, \
             accepted_cursor, native_head_sequence, checkpoint_digest, max_pending_bytes, \
             max_pending_age_ms) \
             SELECT workspace_id, version_id, object_id, ?1, '{}', 'relay', 1, 0, 0, ?1, 1, 1 \
             FROM path_aliases WHERE version_id = 'main' AND path = 'plan.md'",
            [&claim],
        )
        .unwrap();
    assert_eq!(shared, 1);
    drop(store);
    home.reopen().await;

    std::fs::rename(home.root().join("plan.md"), home.root().join("long.md")).unwrap();
    std::fs::write(home.root().join("long.md"), vec![b'a'; LARGE]).unwrap();
    home.settle(&["long.md"]);
    let refused = Err(too_large("long.md", LARGE as u64, 10 * MIB));
    assert_eq!(home.switch(&draft).await, refused);
    assert_eq!(home.active().await, "main");
    assert_eq!(head(&home, "main", "plan.md"), Some(sha(b"plan")));
}

/// A file dohc keeps, now past what a scan reads, is followed to a new
/// spelling of its name, and its deletion there is recorded.
#[cfg(any(windows, target_os = "macos"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_kept_large_file_past_the_scan_limit_is_followed_after_a_new_spelling() {
    let home = home_with_film().await;
    std::fs::File::options()
        .write(true)
        .open(home.root().join(FILM))
        .unwrap()
        .set_len(64 * MIB + 1)
        .unwrap();
    home.look().await;
    std::fs::rename(home.root().join(FILM), home.root().join("Film.mov")).unwrap();
    home.look().await;
    assert_eq!(head(&home, "main", FILM), None);
    assert_eq!(head(&home, "main", "Film.mov"), Some(sha(&content(1))));
    std::fs::remove_file(home.root().join("Film.mov")).unwrap();
    home.look().await;
    assert_eq!(head(&home, "main", "Film.mov"), None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_large_file_can_arrive_over_a_local_file_past_the_capture_limit() {
    let home = home_with_film().await;
    let disk = home.root().join("beside.mov");
    let original = vec![0x45; 65 * 1024 * 1024];
    std::fs::write(&disk, &original).unwrap();
    home.try_call("files.replace", json!({
        "path": "beside.mov", "temporary": ".dohc-write-0a.tmp",
        "diskIdentity": dohc_engine_files::materialize::disk_identity(&std::fs::File::open(&disk).unwrap()).unwrap(),
        "sha256": sha(&content(1)), "diskSha256": sha(&original), "keepAs": "beside (kept copy).mov",
    })).await.unwrap();
    assert!(std::fs::read(&disk).unwrap() == content(1));
    assert!(std::fs::read(home.root().join("beside (kept copy).mov")).unwrap() == original);
}

/// The desktop names content by digest when it can't bring its bytes along.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_is_replaced_with_content_the_store_holds() {
    let home = home_with_film().await;
    let film = sha(&content(1));
    let replace = |extra: serde_json::Value| {
        let mut params = json!({"path": "beside.mov", "temporary": ".dohc-write-0a.tmp"});
        params
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        home.try_call("files.replace", params)
    };
    std::fs::write(home.root().join("beside.mov"), b"old").unwrap();
    for (extra, refusal) in [
        (json!({"sha256": sha(b"never stored")}), "file-not-found"),
        (json!({"sha256": film, "bytesBase64": ""}), "invalid-input"),
        (json!({}), "invalid-input"),
    ] {
        let refused = replace(extra).await.unwrap_err();
        assert!(refused.contains(refusal), "{refused}");
        assert_eq!(
            std::fs::read(home.root().join("beside.mov")).unwrap(),
            b"old"
        );
    }
    // The desktop asked to keep "old". Another save followed its read.
    let disk = home.root().join("beside.mov");
    std::fs::write(&disk, b"newer").unwrap();
    assert!(replace(json!({"sha256": film})).await.is_err());
    assert_eq!(std::fs::read(&disk).unwrap(), b"newer");
    let kept = "beside (kept copy).mov";
    let identity =
        dohc_engine_files::materialize::disk_identity(&std::fs::File::open(&disk).unwrap())
            .unwrap();
    let refused = replace(json!({"sha256": film, "diskSha256": sha(b"old"), "diskIdentity": identity, "keepAs": kept}))
        .await
        .unwrap_err();
    assert!(refused.contains("conflict-stale-target"), "{refused}");
    assert_eq!(std::fs::read(&disk).unwrap(), b"newer");
    assert!(!home.root().join(".dohc-write-0a.tmp").exists());
    replace(json!({"sha256": film, "diskSha256": sha(b"newer"), "diskIdentity": identity, "keepAs": kept}))
        .await
        .unwrap();
    assert!(std::fs::read(home.root().join("beside.mov")).unwrap() == content(1));
    assert_eq!(std::fs::read(home.root().join(kept)).unwrap(), b"newer");
}
