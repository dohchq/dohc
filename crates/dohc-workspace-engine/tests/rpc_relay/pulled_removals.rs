//! A pull changes History first and the folder after. A file it removed is not
//! a new one when capture finds it in between.
use super::folder_case::{
    apply_pull, files, history, look, push, rename_on_disk, sync, text, two_devices,
};
use super::*;
use crate::capture_after_switch::{Home, WS};

const REMOVED: [&str; 4] = ["docs/.env", "docs/a.md", "docs/b.md", "docs/pic.png"];

/// `here` has deleted or renamed each of [`REMOVED`] and `there` has the pull
/// in History only.
async fn removed_in_history(relay: &FakeRelay) -> (Home, Home, Value) {
    let (here, there) = two_devices(relay).await;
    write_file(here.root(), "docs/.env", b"KEY=one\n");
    look(&here).await;
    // The person has unlocked protected files on the other device.
    let key = ".dohc/engine/secret.key";
    std::fs::copy(here.root().join(key), there.root().join(key)).expect("share the key");
    sync(relay, &here, &there).await;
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
    write_file(there.root(), "docs/a.md", b"edited there\n");
    look(&there).await;
    // An edit is not the copy the pull removed.
    let kept = ["docs/a.md", "docs/sub/c.md", "docs/z.md"];
    assert_eq!(history(&there, "main"), kept);

    let cursor = json!({"workspaceId": WS, "pendingCursor": page["pendingCursor"]});
    there
        .call("sync.materializePendingCursor", cursor.clone())
        .await;
    there.call("sync.commitCursor", cursor).await;
    assert_both_have(&relay, &here, &there, &kept).await;
    assert_eq!(text(&here, "docs/a.md"), "edited there\n");

    // Once the files are gone, one put back is a file like any other.
    write_file(there.root(), "docs/b.md", b"docs/b.md\n");
    write_file(there.root(), "docs/.env", b"KEY=one\n");
    look(&there).await;
    let mut restored = vec!["docs/.env", "docs/a.md", "docs/b.md"];
    restored.extend(["docs/sub/c.md", "docs/z.md"]);
    assert_both_have(&relay, &here, &there, &restored).await;
    here.close().await;
    there.close().await;
}

/// The desktop deletes and writes a page's files itself, then commits it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stopping_before_the_files_go_keeps_them_removed() {
    let relay = FakeRelay::start(RelayState::default());
    let (here, mut there, _) = removed_in_history(&relay).await;
    there.close().await;
    there.reopen().await;
    let left = ["docs/sub/c.md", "docs/z.md"];
    assert_eq!(history(&there, "main"), left);

    let page = apply_pull(&there).await;
    for path in REMOVED {
        std::fs::remove_file(there.root().join(path)).expect("delete");
    }
    write_file(there.root(), "docs/z.md", b"docs/b.md\n");
    let cursor = json!({"workspaceId": WS, "pendingCursor": page["pendingCursor"]});
    there.call("sync.commitCursor", cursor).await;
    look(&there).await;
    assert_both_have(&relay, &here, &there, &left).await;

    write_file(there.root(), "docs/pic.png", &[137, 80, 78, 71, 0, 1, 2]);
    look(&there).await;
    let restored = ["docs/pic.png", "docs/sub/c.md", "docs/z.md"];
    assert_both_have(&relay, &here, &there, &restored).await;
    here.close().await;
    there.close().await;
}
