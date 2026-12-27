//! A protected-file job queued before the workspace closes keeps an edit made
//! to the file while dohc was closed.

use crate::common::secrets::Workspace;
use serde_json::json;

fn assert_no_conflict_sibling(workspace: &Workspace) {
    let siblings: Vec<String> = std::fs::read_dir(workspace.scratch.path())
        .expect("workspace root")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .filter(|name| name.starts_with(".env") && name != ".env")
        .collect();
    assert!(siblings.is_empty(), "plaintext siblings: {siblings:?}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_queued_restore_keeps_an_edit_made_while_closed() {
    let mut workspace = Workspace::open_new("ws-queued-restore", 2, 3).await;
    workspace
        .write_main(4, ".env", "VALUE=first\n", "first")
        .await;
    workspace.reopen(5, "open").await;
    workspace
        .write_main(7, ".env", "VALUE=second\n", "second")
        .await;
    workspace.reopen(8, "open").await;
    assert_eq!(workspace.env().ok().as_deref(), Some("VALUE=second\n"));
    workspace
        .call(
            10,
            "secrets.restore",
            json!({
                "path": ".env",
                "beforeMomentId": "second",
                "momentId": "restore-first",
                "origin": "api",
            }),
        )
        .await;
    workspace.close(11).await;
    std::fs::write(workspace.scratch.path().join(".env"), "VALUE=edited\n").expect("edit");

    workspace.open(12, "open").await;

    assert_eq!(workspace.env().ok().as_deref(), Some("VALUE=edited\n"));
    assert_no_conflict_sibling(&workspace);
    assert_eq!(
        workspace.job_status("restore-first").expect("job status"),
        "conflict"
    );
    workspace.reconcile(12).await;
    assert!(
        workspace
            .call(
                13,
                "secrets.recorded",
                json!({ "path": ".env", "text": "VALUE=edited\n" })
            )
            .await["recorded"]
            .as_bool()
            .expect("recorded flag")
    );
    workspace.close(14).await;
}
