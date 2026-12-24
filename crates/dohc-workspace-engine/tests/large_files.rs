//! A file tracked past the capture cap, through the real folder scan, History,
//! undo and version switches. Nothing in the app asks for this yet.
use crate::capture_after_switch::{Home, WS, sha};
use crate::common::{call_with_busy_retry, request, wait_for_undo_placement};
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
    std::fs::write(home.root().join(path), bytes).unwrap();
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
    // History let go of this one when it grew, so it can start again as large.
    home.call("files.trackLarge", track("grown.mov", false))
        .await;
    assert_eq!(head(&home, "main", "grown.mov"), Some(sha(&content(1))));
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

/// Windows and macOS disks keep one file under both spellings.
#[cfg(any(windows, target_os = "macos"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_case_in_the_name_keeps_the_file_tracked() {
    let home = home_with_film().await;
    std::fs::rename(home.root().join(FILM), home.root().join("Film.mov")).unwrap();
    home.look().await;
    assert_eq!(head(&home, "main", FILM), None);
    assert_eq!(head(&home, "main", "Film.mov"), Some(sha(&content(1))));
    save(&home, "Film.mov", &content(2)).await;
    assert_eq!(head(&home, "main", "Film.mov"), Some(sha(&content(2))));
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
    save(&home, "clip.mov", &content(7)).await;
    assert_eq!(head(&home, &draft, "clip.mov"), None);
    let refused = home.switch("main").await.unwrap_err();
    assert_eq!(refused, too_large("clip.mov", LARGE as u64, 10 * MIB));
    assert_eq!(home.active().await, draft);
    assert_eq!(home.disk("clip.mov"), Some(content(7)));
}

/// The limit in the refusal is the one a tracked file has.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_tracked_file_past_its_limit_stops_a_switch_that_would_replace_it() {
    const PAST: u64 = 65 * MIB;
    let home = home_with_film().await;
    let draft = home.create_version("Draft").await;
    save(&home, FILM, &content(2)).await;
    std::fs::File::options()
        .write(true)
        .open(home.root().join(FILM))
        .unwrap()
        .set_len(PAST)
        .unwrap();
    home.settle(&[FILM]);
    let refused = home.switch("main").await.unwrap_err();
    assert_eq!(refused, too_large(FILM, PAST, 64 * MIB));
    assert_eq!(home.active().await, draft);
    assert_eq!(
        std::fs::metadata(home.root().join(FILM)).unwrap().len(),
        PAST
    );
}

/// A switch still has to replace or delete the film, which a player has open.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_large_file_in_use_is_named_as_open() {
    use std::os::windows::fs::OpenOptionsExt;
    const SHARE_READ: u32 = 1;
    let mut home = home_with_film().await;
    let edited = home.create_version("Edited").await;
    save(&home, FILM, &content(2)).await;
    let without = home.create_version("Without").await;
    std::fs::remove_file(home.root().join(FILM)).unwrap();
    home.look().await;
    assert_eq!(head(&home, &without, FILM), None);
    for (from, to, shows) in [
        (&edited, "main", Some(content(1))),
        (&edited, &without, None),
    ] {
        home.switch(from).await.unwrap();
        home.switch(to).await.unwrap();
        home.close().await;
        let waits = crate::capture_after_switch::store(&home)
            .execute(
                "UPDATE materialization_jobs SET status = 'pending' \
                 WHERE rowid = (SELECT MAX(rowid) FROM materialization_jobs \
                   WHERE target_path = ?1 AND job_id GLOB 'version-switch-*')",
                [FILM],
            )
            .unwrap();
        assert_eq!(waits, 1);
        std::fs::write(home.root().join(FILM), content(2)).unwrap();
        let in_use = std::fs::File::options()
            .read(true)
            .share_mode(SHARE_READ)
            .open(home.root().join(FILM))
            .unwrap();
        home.reopen().await;

        let same = json!({"workspaceId": WS, "versionId": to});
        let answer = home
            .try_call("versions.setActive", same.clone())
            .await
            .unwrap_err();
        let answer: serde_json::Value = serde_json::from_str(&answer).unwrap();
        let files = json!([{"path": FILM}]);
        assert_eq!(
            answer["unwritten"],
            json!([{"reason": "old-text", "count": 1, "files": files}])
        );
        let next = json!({"workspaceId": WS, "name": "Next", "fromVersionId": to});
        let refused = home
            .try_call("versions.createNamed", next)
            .await
            .unwrap_err();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&refused).unwrap(),
            json!({"blocked": [{"reason": "open", "count": 1, "files": files}]})
        );
        drop(in_use);
        home.call("versions.setActive", same).await;
        assert_eq!(home.disk(FILM), shows);
    }
}

/// Another program renames the folder a large file is in.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_renamed_folder_keeps_its_large_file_tracked() {
    let home = Home::new().await;
    std::fs::create_dir(home.root().join("clips")).unwrap();
    save(&home, "clips/film.mov", &content(1)).await;
    home.call("files.trackLarge", track("clips/film.mov", true))
        .await;
    home.look().await;

    std::fs::rename(home.root().join("clips"), home.root().join("films")).unwrap();
    home.look().await;
    assert_eq!(
        head(&home, "main", "films/film.mov"),
        Some(sha(&content(1)))
    );

    // The same after a move dohc made.
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    home.call(
        "capture.moveFile",
        json!({"holdId": hold, "fromPath": "films/film.mov", "toPath": "films/final.mov"}),
    )
    .await;
    home.call("capture.release", json!({"holdId": hold})).await;
    home.look().await;
    std::fs::rename(home.root().join("films"), home.root().join("cuts")).unwrap();
    home.look().await;
    assert_eq!(
        head(&home, "main", "cuts/final.mov"),
        Some(sha(&content(1)))
    );
}
