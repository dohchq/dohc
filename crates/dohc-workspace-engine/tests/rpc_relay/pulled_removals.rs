//! A pull changes History first and the folder after. A file it removed is not
//! a new one when capture finds it in between.
use super::folder_case::{
    apply_pull, disk_ignores_case, files, history, look, push, rename_in_app, rename_on_disk, sync,
    text, two_devices, wait_for_history,
};
use super::*;
use crate::capture_after_switch::{Home, WS};

const REMOVED: [&str; 4] = ["docs/.env", "docs/a.md", "docs/b.md", "docs/pic.png"];
const IN_DRAFT: &str = "from the draft\n";
const SECRET_IN_DRAFT: &str = "KEY=draft\n";

/// `here` has deleted or renamed each of [`REMOVED`] and `there` has the pull
/// in History only. A draft on `there` has text of its own at two of them.
async fn removed_in_history(relay: &FakeRelay) -> (Home, Home, Value) {
    let (here, there) = two_devices(relay).await;
    write_file(here.root(), "docs/.env", b"KEY=one\n");
    look(&here).await;
    // The person has unlocked protected files on the other device.
    let key = ".dohc/engine/secret.key";
    std::fs::copy(here.root().join(key), there.root().join(key)).expect("share the key");
    sync(relay, &here, &there).await;
    let draft = json!({"workspaceId": WS, "name": "Draft", "fromVersionId": "main"});
    let draft = there.call("versions.createNamed", draft).await["id"].clone();
    let plain = json!({"workspaceId": WS, "versionId": draft, "path": "docs/a.md",
        "text": IN_DRAFT, "origin": "api"});
    there.call("versionedText.write", plain).await;
    let secret = json!({"workspaceId": WS, "versionId": draft, "path": "docs/.env",
        "text": SECRET_IN_DRAFT, "origin": "api", "momentId": "secret-in-draft"});
    there.call("secrets.write", secret).await;
    for path in ["docs/.env", "docs/a.md", "docs/pic.png"] {
        std::fs::remove_file(here.root().join(path)).expect("delete");
    }
    rename_on_disk(&here, "docs/b.md", "docs/z.md");
    look(&here).await;
    push(&here, relay).await;
    let page = apply_pull(&there).await;
    assert_eq!(history(&there, "main"), ["docs/sub/c.md", "docs/z.md"]);
    let mut on_disk = REMOVED.to_vec();
    on_disk.push("docs/sub/c.md");
    assert_eq!(files(&there), on_disk);
    (here, there, page)
}

async fn assert_both_have(relay: &FakeRelay, here: &Home, there: &Home, expected: &[&str]) {
    sync(relay, here, there).await;
    for (name, home) in [("here", here), ("there", there)] {
        assert_eq!(history(home, "main"), expected, "History {name}");
        assert_eq!(files(home), expected, "disk {name}");
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_scan_before_the_files_go_keeps_them_removed() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there, page) = removed_in_history(&relay).await;
    write_file(there.root(), "docs/a.md", IN_DRAFT.as_bytes());
    write_file(there.root(), "docs/.env", SECRET_IN_DRAFT.as_bytes());
    look(&there).await;
    // An edit is not the copy the pull removed, even to text only the draft had.
    let kept = ["docs/.env", "docs/a.md", "docs/sub/c.md", "docs/z.md"];
    assert_eq!(history(&there, "main"), kept);

    let cursor = json!({"workspaceId": WS, "pendingCursor": page["pendingCursor"]});
    there
        .call("sync.materializePendingCursor", cursor.clone())
        .await;
    there.call("sync.commitCursor", cursor).await;
    assert_both_have(&relay, &here, &there, &kept).await;
    assert_eq!(text(&here, "docs/a.md"), IN_DRAFT);
    assert_eq!(text(&here, "docs/.env"), SECRET_IN_DRAFT);

    // Once the files are gone, one put back is a file like any other.
    write_file(there.root(), "docs/b.md", b"docs/b.md\n");
    look(&there).await;
    let mut restored = vec!["docs/.env", "docs/a.md", "docs/b.md"];
    restored.extend(["docs/sub/c.md", "docs/z.md"]);
    assert_both_have(&relay, &here, &there, &restored).await;
    here.close().await;
    there.close().await;
}

/// dohc can stop before the files go, and open again with no server to go on
/// with.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_before_the_files_go_keeps_them_removed() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, mut there, _) = removed_in_history(&relay).await;
    there.close().await;
    // An edit, to text only the draft had.
    write_file(there.root(), "docs/a.md", IN_DRAFT.as_bytes());
    there.reopen().await;
    assert_eq!(files(&there), ["docs/a.md", "docs/sub/c.md"]);
    // It reads the whole folder first, so a file that still waited would stop it.
    there.create_version("Other").await;
    there.switch("main").await.expect("switch back");

    let kept = ["docs/a.md", "docs/sub/c.md", "docs/z.md"];
    assert_both_have(&relay, &here, &there, &kept).await;
    assert_eq!(text(&here, "docs/a.md"), IN_DRAFT);
    here.close().await;
    there.close().await;
}

/// The desktop deletes and writes a page's files itself, then commits it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_put_back_before_the_page_is_done_counts_once_it_is() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there, page) = removed_in_history(&relay).await;
    for path in REMOVED {
        std::fs::remove_file(there.root().join(path)).expect("delete");
    }
    write_file(there.root(), "docs/z.md", b"docs/b.md\n");
    // Nothing else on disk makes capture look again: it has seen the last
    // change here.
    write_file(there.root(), "docs/pic.png", &[137, 80, 78, 71, 0, 1, 2]);
    look(&there).await;
    write_file(there.root(), "docs/new.md", b"new\n");
    wait_for_history(&there, &["docs/new.md", "docs/sub/c.md", "docs/z.md"]).await;
    let cursor = json!({"workspaceId": WS, "pendingCursor": page["pendingCursor"]});
    there.call("sync.commitCursor", cursor).await;
    let restored = ["docs/new.md", "docs/pic.png", "docs/sub/c.md", "docs/z.md"];
    wait_for_history(&there, &restored).await;
    assert_both_have(&relay, &here, &there, &restored).await;
    here.close().await;
    there.close().await;
}

/// A server that no longer takes this device ends the pull while the folder is
/// open. Capture has passed the files by then.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_refused_claim_before_the_files_go_keeps_the_files() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there, _) = removed_in_history(&relay).await;
    look(&there).await;
    assert_eq!(history(&there, "main"), ["docs/sub/c.md", "docs/z.md"]);
    relay.state.lock().expect("relay").refuse_claims = true;
    let claim = there.try_call("sync.claim", json!({"workspaceId": WS}));
    claim.await.expect_err("refused");
    let mut expected = REMOVED.to_vec();
    expected.extend(["docs/sub/c.md", "docs/z.md"]);
    wait_for_history(&there, &expected).await;
    here.close().await;
    there.close().await;
}

/// Without sync, nothing deletes the files a pull left, so they are the
/// person's again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_sync_before_the_files_go_keeps_the_files() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, mut there, _) = removed_in_history(&relay).await;
    there.close().await;
    let params = json!({
        "rootDir": there.root().to_string_lossy(), "workspaceId": WS, "abandonOrdinaryPull": true,
    });
    let opened = call_with_busy_retry(
        &there.transport,
        RequestContext::unbounded(),
        request(1, "workspace.open", None, params),
    )
    .await
    .expect("open without sync");
    there.handle = serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    look(&there).await;
    let recorded = history(&there, "main");
    for path in REMOVED {
        assert!(recorded.iter().any(|file| file == path), "{path}");
    }
    here.close().await;
    there.close().await;
}

/// On a disk that ignores case, a scan calls every folder what History does.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_removed_file_stays_removed_when_its_folder_is_renamed_in_case() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, there) = two_devices(&relay).await;
    if !disk_ignores_case(&here) {
        return;
    }
    std::fs::remove_file(here.root().join("docs/a.md")).expect("delete");
    look(&here).await;
    let renamed = ["Docs/b.md", "Docs/pic.png", "Docs/sub/c.md"];
    let kept = ["docs/b.md", "docs/pic.png", "docs/sub/c.md"];
    let pairs: Vec<_> = kept.into_iter().zip(renamed).collect();
    rename_in_app(&here, "main", &pairs).await;
    push(&here, &relay).await;

    apply_pull(&there).await;
    look(&there).await;
    assert_eq!(history(&there, "main"), renamed);
    assert_both_have(&relay, &here, &there, &renamed).await;
    here.close().await;
    there.close().await;
}
