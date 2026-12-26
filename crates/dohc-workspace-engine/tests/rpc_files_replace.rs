//! `files.replace` writes given bytes over a workspace file whole, through the
//! materializer's temp, flush and rename. On macOS the temp of a replaced file
//! or a secret is created without the folder's inherited ACL entries, and a
//! replaced ordinary file's ACL is copied to it. `create_uninherited` and
//! `copy_acl` in dohc-macos-files have their own tests.

use crate::common;

use base64::Engine as _;
use common::*;
use dohc_engine_protocol::{
    transport::{InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::ScratchDir;
use dohc_workspace_engine::{EngineService, root_binding::write_root_binding};
use serde_json::{Value, json};
use std::{path::Path, sync::Arc};

const TEMP: &str = ".dohc-write-0123456789abcdef.tmp";

async fn fixture(
    name: &str,
) -> (
    ScratchDir,
    InProcessTransport<EngineService>,
    WorkspaceHandle,
) {
    let scratch = ScratchDir::new().expect("scratch");
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let opened = call_with_busy_retry(
        &transport,
        RequestContext::unbounded(),
        request(
            1,
            "workspace.open",
            None,
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": format!("ws-files-replace-{name}"),
            }),
        ),
    )
    .await
    .expect("open");
    let handle = serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    (scratch, transport, handle)
}

fn params(path: &str, temporary: &str, bytes: &[u8]) -> Value {
    json!({
        "path": path,
        "temporary": temporary,
        "bytesBase64": base64::engine::general_purpose::STANDARD.encode(bytes),
    })
}

fn names(folder: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder)
        .expect("read folder")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    names
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_replace_writes_the_bytes_whole_and_leaves_no_temp() {
    let (scratch, transport, handle) = fixture("whole").await;
    write_file(scratch.path(), "notes/a.md", b"old");
    // A temp that a stopped write left at the same name goes first.
    write_file(scratch.path(), &format!("notes/{TEMP}"), b"left");
    let replaced = call(
        &transport,
        &handle,
        2,
        "files.replace",
        params("notes/a.md", TEMP, b"new\n"),
    )
    .await;
    assert_eq!(replaced, json!({ "replaced": true }));
    assert_eq!(
        std::fs::read(scratch.path().join("notes/a.md")).unwrap(),
        b"new\n"
    );
    assert_eq!(names(&scratch.path().join("notes")), ["a.md"]);

    call(
        &transport,
        &handle,
        3,
        "files.replace",
        params("deep/er/b.bin", TEMP, &[0, 255]),
    )
    .await;
    assert_eq!(
        std::fs::read(scratch.path().join("deep/er/b.bin")).unwrap(),
        [0, 255]
    );
    assert_eq!(names(&scratch.path().join("deep/er")), ["b.bin"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_replace_can_move_a_kept_original_again_for_an_inline_write() {
    let (scratch, transport, handle) = fixture("kept").await;
    let path = "film (kept copy).mov";
    let kept = "film (kept copy 2).mov";
    write_file(scratch.path(), path, b"local");
    let mut editor = std::fs::OpenOptions::new()
        .append(true)
        .open(scratch.path().join(path))
        .unwrap();
    let mut update = params(path, TEMP, b"other");
    update["diskSha256"] = json!(dohc_engine_storage::hex_sha256(b"local"));
    update["keepAs"] = json!(kept);
    let missing = call_error(&transport, &handle, 2, "files.replace", update.clone()).await;
    assert_eq!(missing.message, "invalid-input");
    // A move receipt for another file with the same bytes is stale.
    write_file(scratch.path(), "earlier.mov", b"local");
    let earlier = std::fs::File::open(scratch.path().join("earlier.mov")).unwrap();
    update["diskIdentity"] =
        json!(dohc_engine_files::materialize::disk_identity(&earlier).unwrap());
    let stale = call_error(&transport, &handle, 3, "files.replace", update.clone()).await;
    assert_eq!(stale.message, "conflict-stale-target");
    assert!(!scratch.path().join(kept).exists());
    assert_eq!(std::fs::read(scratch.path().join(path)).unwrap(), b"local");
    let identity = dohc_engine_files::materialize::disk_identity(&editor).unwrap();
    update["diskIdentity"] = json!(identity);
    let id = "8c3f2302-cc3d-42c1-9cee-12e91aba06b0";
    let folder = scratch.path().join(".dohc/local/outside-write-copies");
    std::fs::create_dir_all(&folder).unwrap();
    let prefix = format!("moved-{id}.json.{}", identity.replace(':', "."));
    let receipt = folder.join(format!("{prefix}.moving"));
    std::fs::write(&receipt, b"pending").unwrap();
    update["moveReceiptId"] = json!("../outside");
    call_error(&transport, &handle, 4, "files.replace", update.clone()).await;
    assert!(!scratch.path().join(kept).exists());
    assert!(receipt.is_file());
    update["moveReceiptId"] = json!(id);
    call(&transport, &handle, 5, "files.replace", update).await;
    let installed = std::fs::File::open(scratch.path().join(path)).unwrap();
    let arrival = dohc_engine_files::materialize::disk_identity(&installed).unwrap();
    let stamped = folder.join(format!(
        "{prefix}.{}.{}.moving",
        dohc_engine_storage::hex_sha256(b"other"),
        arrival.replace(':', ".")
    ));
    assert_eq!(std::fs::read(stamped).unwrap(), b"pending");
    assert!(!receipt.exists());
    std::io::Write::write_all(&mut editor, b" edit").unwrap();
    assert_eq!(std::fs::read(scratch.path().join(path)).unwrap(), b"other");
    assert_eq!(
        std::fs::read(scratch.path().join(kept)).unwrap(),
        b"local edit"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_replace_refuses_a_path_or_temp_outside_the_workspace_files() {
    let (scratch, transport, handle) = fixture("refusals").await;
    for (id, (path, temporary)) in [
        ("../outside.md", TEMP),
        ("/outside.md", TEMP),
        ("notes/../../outside.md", TEMP),
        (".dohc/settings.json", TEMP),
        ("a.md", "a.md"),
        ("a.md", "../.dohc-write-0123456789abcdef.tmp"),
        ("a.md", ".dohc-write-.tmp"),
        ("a.md", ".dohc-write-a/b.tmp"),
    ]
    .into_iter()
    .enumerate()
    {
        let error = call_error(
            &transport,
            &handle,
            10 + id as u64,
            "files.replace",
            params(path, temporary, b"x"),
        )
        .await;
        assert_eq!(error.message, "unsafe-target-path", "{path} {temporary}");
    }
    assert!(!scratch.path().join("a.md").exists());
    assert!(!scratch.path().join(".dohc/settings.json").exists());
    assert!(!scratch.path().parent().unwrap().join("outside.md").exists());
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_replace_writes_a_secret_owner_only() {
    use std::os::unix::fs::PermissionsExt as _;
    let (scratch, transport, handle) = fixture("secret").await;
    write_file(scratch.path(), "config/.env.local", b"TOKEN=old\n");
    std::fs::set_permissions(
        scratch.path().join("config/.env.local"),
        std::fs::Permissions::from_mode(0o644),
    )
    .unwrap();
    for (id, path) in [".env", "config/.env.local"].into_iter().enumerate() {
        call(
            &transport,
            &handle,
            10 + id as u64,
            "files.replace",
            params(path, TEMP, b"TOKEN=new\n"),
        )
        .await;
        let file = scratch.path().join(path);
        assert_eq!(std::fs::read(&file).unwrap(), b"TOKEN=new\n", "{path}");
        let mode = std::fs::metadata(&file).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "{path}");
    }
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn files_replace_refuses_a_link_at_the_file_or_a_folder_above_it() {
    let (scratch, transport, handle) = fixture("links").await;
    let outside = ScratchDir::new().expect("outside");
    write_file(outside.path(), "keep.md", b"keep");
    std::os::unix::fs::symlink(
        outside.path().join("keep.md"),
        scratch.path().join("link.md"),
    )
    .unwrap();
    std::os::unix::fs::symlink(outside.path(), scratch.path().join("folder")).unwrap();
    for (id, path) in ["link.md", "folder/keep.md", "folder/new.md"]
        .into_iter()
        .enumerate()
    {
        let error = call_error(
            &transport,
            &handle,
            10 + id as u64,
            "files.replace",
            params(path, TEMP, b"x"),
        )
        .await;
        assert_eq!(error.message, "symlink-target", "{path}");
    }
    assert_eq!(
        std::fs::read(outside.path().join("keep.md")).unwrap(),
        b"keep"
    );
    assert_eq!(names(outside.path()), ["keep.md"]);
    assert!(
        std::fs::symlink_metadata(scratch.path().join("link.md"))
            .unwrap()
            .file_type()
            .is_symlink()
    );
}
