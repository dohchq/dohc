//! A joined copy closed for a visibility change is rebuilt by
//! `share.view.rebuild`: a new store is built from the relay and swapped in,
//! the files on disk converge to it, and everything of the member's the relay
//! hasn't taken is saved in a recovery folder, except a new file where they
//! can still edit and the relay never took, which stays in place.

use super::*;

const SHARE: &str = "membership";
const A_BYTES: &[u8] = b"open file body";
const B_BYTES: &[u8] = b"hidden file body";
const C_BYTES: &[u8] = b"file the member deletes";
const D_BYTES: &[u8] = b"file the member moves";

fn grant(signature: &str, visibility: &str) -> Value {
    json!({
        "paths": [], "access": "view", "wholeWorkspace": true,
        "reach": { "signature": signature, "visibilitySignature": visibility, "rootLevel": "view", "folders": [], "groupDefault": "view", "groups": [] },
    })
}

fn moment(seq: i64, moment_id: &str, object_id: &str, path: &str, bytes: &[u8]) -> Value {
    share_row(
        seq,
        "granter",
        seq,
        "moment.append",
        absent_moment_payload(
            moment_id,
            object_id,
            path,
            &hex_sha256(bytes),
            "text",
            bytes.len(),
        ),
    )
}

/// The relay's log for the member under one visibility: `open/a.md`, `c.md`
/// and `d.md` always, and `hidden/b.md` when the member reaches it.
fn serve(relay: &FakeRelay, signature: &str, visibility: &str, with_hidden: bool) {
    serve_with(relay, signature, visibility, with_hidden, &[]);
}

/// `serve`, with more ops after those, each with its file's bytes.
fn serve_with(
    relay: &FakeRelay,
    signature: &str,
    visibility: &str,
    with_hidden: bool,
    more: &[(Value, &'static [u8])],
) {
    let mut state = relay.state.lock().expect("relay state");
    let mut ops = vec![
        moment(1, "moment-a", "object-a", "open/a.md", A_BYTES),
        moment(2, "moment-c", "object-c", "open/c.md", C_BYTES),
        moment(3, "moment-d", "object-d", "open/d.md", D_BYTES),
    ];
    if with_hidden {
        ops.push(moment(4, "moment-b", "object-b", "hidden/b.md", B_BYTES));
    }
    ops.extend(more.iter().map(|(op, _)| op.clone()));
    state.share_ops.insert(SHARE.to_owned(), ops);
    let more_bytes = more.iter().map(|(_, bytes)| *bytes);
    for bytes in [A_BYTES, B_BYTES, C_BYTES, D_BYTES]
        .into_iter()
        .chain(more_bytes)
    {
        state
            .share_blobs
            .insert((SHARE.to_owned(), hex_sha256(bytes)), bytes.to_vec());
    }
    state.share_signatures.insert(
        SHARE.to_owned(),
        (signature.to_owned(), visibility.to_owned()),
    );
}

struct ClosedCopy {
    relay: FakeRelay,
    scratch: ScratchDir,
    workspace_id: String,
    rebuild_id: String,
    /// The live drafts main passes the rebuild.
    live_drafts: Value,
}

/// A copy that pulled under `v1`, holds its files on disk as main writes
/// them, and was closed by a pull the relay served under `v2`.
async fn closed_copy(workspace_id: &str, hidden_before: bool, hidden_after: bool) -> ClosedCopy {
    closed_copy_with(workspace_id, hidden_before, hidden_after, |_, _, _| {
        Box::pin(async {})
    })
    .await
}

async fn closed_copy_with<F>(
    workspace_id: &str,
    hidden_before: bool,
    hidden_after: bool,
    edit: F,
) -> ClosedCopy
where
    F: for<'b> FnOnce(
        &'b InProcessTransport<EngineService>,
        &'b WorkspaceHandle,
        &'b ScratchDir,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'b>>,
{
    closed_copy_serving(workspace_id, hidden_before, hidden_after, &[], edit).await
}

/// `closed_copy_with`, with the relay serving `more` ops under both
/// visibilities.
async fn closed_copy_serving<F>(
    workspace_id: &str,
    hidden_before: bool,
    hidden_after: bool,
    more: &[(Value, &'static [u8])],
    edit: F,
) -> ClosedCopy
where
    F: for<'b> FnOnce(
        &'b InProcessTransport<EngineService>,
        &'b WorkspaceHandle,
        &'b ScratchDir,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send + 'b>>,
{
    let relay = FakeRelay::start(RelayState::default());
    serve_with(&relay, "r1", "v1", hidden_before, more);
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, &relay, 1, workspace_id).await;
    let mut id = 1;
    seed_main(&transport, &handle, &mut id, workspace_id).await;
    let pull = json!({ "workspaceId": workspace_id, "shareId": SHARE, "grantedSelector": grant("r1", "v1") });
    let pulled = call(
        &transport,
        &handle,
        &mut id,
        "share.view.pull",
        pull.clone(),
    )
    .await;
    call(
        &transport,
        &handle,
        &mut id,
        "sync.commitCursor",
        json!({ "workspaceId": workspace_id, "pendingCursor": pulled["pendingCursor"] }),
    )
    .await;
    // Main writes a share view's files itself.
    let write = |path: &str, bytes: &[u8]| {
        let target = scratch.path().join(path);
        std::fs::create_dir_all(target.parent().expect("parent")).expect("folder");
        std::fs::write(target, bytes).expect("file");
    };
    write("open/a.md", A_BYTES);
    write("open/c.md", C_BYTES);
    write("open/d.md", D_BYTES);
    if hidden_before {
        write("hidden/b.md", B_BYTES);
    }
    edit(&transport, &handle, &scratch).await;

    serve_with(&relay, "r2", "v2", hidden_after, more);
    let closed = call(&transport, &handle, &mut id, "share.view.pull", pull).await;
    let rebuild_id = closed["rebuildId"].as_str().expect("closed").to_owned();
    close(&transport, &handle, &mut id).await;
    ClosedCopy {
        relay,
        scratch,
        workspace_id: workspace_id.to_owned(),
        rebuild_id,
        live_drafts: json!([]),
    }
}

fn rebuild_params(copy: &ClosedCopy) -> Value {
    let mut params = json!({
        "rootDir": copy.scratch.path().to_string_lossy(),
        "workspaceId": copy.workspace_id,
        "rebuildId": copy.rebuild_id,
        "shareId": SHARE,
        "grantedSelector": grant("r2", "v2"),
        "relay": {
            "baseUrl": copy.relay.base_url,
            "bearerToken": BEARER,
            "allowInsecureLoopbackForTests": true,
        },
    });
    if copy
        .live_drafts
        .as_array()
        .is_some_and(|drafts| !drafts.is_empty())
    {
        params["liveDrafts"] = copy.live_drafts.clone();
    }
    params
}

async fn rebuild_on(
    service: &Arc<EngineService>,
    copy: &ClosedCopy,
) -> Result<Value, WireErrorView> {
    let transport = InProcessTransport::new(Arc::clone(service));
    transport
        .call(
            RequestContext::unbounded(),
            request(90, "share.view.rebuild", None, rebuild_params(copy)),
        )
        .await
        .map(|response| response.result)
        .map_err(|error| WireErrorView {
            code: error.code,
            message: error.message,
        })
}

#[derive(Debug)]
struct WireErrorView {
    code: ErrorCode,
    message: String,
}

async fn rebuild(copy: &ClosedCopy) -> Value {
    rebuild_on(&Arc::new(EngineService::new()), copy)
        .await
        .expect("rebuild")
}

async fn finish(copy: &ClosedCopy) -> Value {
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    transport
        .call(
            RequestContext::unbounded(),
            request(
                91,
                "share.view.rebuildFinish",
                None,
                json!({ "rootDir": copy.scratch.path().to_string_lossy(), "rebuildId": copy.rebuild_id }),
            ),
        )
        .await
        .expect("finish")
        .result
}

fn manifest(copy: &ClosedCopy) -> Option<Value> {
    std::fs::read(copy.scratch.path().join(".dohc/local/rebuild.json"))
        .ok()
        .map(|bytes| serde_json::from_slice(&bytes).expect("manifest json"))
}

/// Every text value anywhere in the store, so a test can say a path or hash
/// is in no table at all: History, search, file reads, Comments and Groups
/// all read these tables.
fn store_mentions(scratch: &ScratchDir, needle: &str) -> Vec<String> {
    let db = Connection::open(engine_db_path(scratch).expect("engine db")).expect("open db");
    let tables: Vec<String> = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .expect("tables")
        .query_map([], |row| row.get(0))
        .expect("table rows")
        .map(|row| row.expect("table"))
        .collect();
    let mut found = Vec::new();
    for table in tables {
        let columns: Vec<String> = db
            .prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))
            .expect("columns")
            .query_map([], |row| row.get(0))
            .expect("column rows")
            .map(|row| row.expect("column"))
            .collect();
        for column in columns {
            let hits: i64 = db
                .query_row(
                    &format!(
                        "SELECT COUNT(*) FROM \"{table}\" WHERE CAST(\"{column}\" AS TEXT) LIKE ?1"
                    ),
                    [format!("%{needle}%")],
                    |row| row.get(0),
                )
                .unwrap_or(0);
            if hits > 0 {
                found.push(format!("{table}.{column}"));
            }
        }
    }
    found
}

/// The engine's folder holds no store but the live one.
fn assert_no_old_store(scratch: &ScratchDir) {
    let local = scratch.path().join(".dohc/local");
    for leftover in ["rebuild", "rebuild-aside"] {
        assert!(
            !local.join(leftover).exists(),
            "{leftover} is left after the rebuild"
        );
    }
}

/// Open the rebuilt copy as main does and read it.
async fn reopen(copy: &ClosedCopy) -> (InProcessTransport<EngineService>, WorkspaceHandle) {
    // The new store carries its own root binding, so this open writes none.
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let opened = transport
        .call(
            RequestContext::unbounded(),
            request(
                1,
                "workspace.open",
                None,
                json!({
                    "rootDir": copy.scratch.path().to_string_lossy(),
                    "workspaceId": copy.workspace_id,
                    "relay": {
                        "baseUrl": copy.relay.base_url,
                        "bearerToken": BEARER,
                        "allowInsecureLoopbackForTests": true,
                    },
                }),
            ),
        )
        .await
        .expect("reopen");
    let handle = serde_json::from_value(opened.result["workspace"].clone()).expect("handle");
    (transport, handle)
}

/// The names in a folder, sorted.
fn names_in(folder: &std::path::Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(folder)
        .expect("folder")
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

/// Narrowing a copy with an unsent edit, a new file, an unsent delete and an
/// unsent move: the disk ends equal to the new store, the edit and the new
/// file are in the recovery folder, and the delete and the move are undone
/// and listed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_narrowing_saves_unsent_work_and_undoes_unsent_deletes_and_moves() {
    let copy = closed_copy_with(
        "rpc-rebuild-unsent",
        true,
        false,
        |transport, handle, scratch| {
            Box::pin(async move {
                let mut id = 50;
                let root = scratch.path();
                call(
                    transport,
                    handle,
                    &mut id,
                    "versionedText.write",
                    json!({
                        "versionId": "main", "objectId": "object-a", "path": "open/a.md",
                        "text": "my edit", "momentId": "edit-a", "origin": "api", "nowMs": 3_000,
                    }),
                )
                .await;
                std::fs::write(root.join("open/a.md"), "my edit").expect("edit");
                call(
                transport,
                handle,
                &mut id,
                "versionedText.write",
                json!({
                    "versionId": "main", "objectId": "mine", "path": "open/new.md",
                    "text": "my new file", "momentId": "new-file", "origin": "api", "nowMs": 3_001,
                }),
            )
            .await;
                std::fs::write(root.join("open/new.md"), "my new file").expect("new");
                call(
                    transport,
                    handle,
                    &mut id,
                    "versionedText.delete",
                    json!({ "versionId": "main", "path": "open/c.md", "origin": "api" }),
                )
                .await;
                std::fs::remove_file(root.join("open/c.md")).expect("delete");
                call(
                    transport,
                    handle,
                    &mut id,
                    "versionedText.rename",
                    json!({
                        "versionId": "main", "fromPath": "open/d.md", "toPath": "open/moved.md",
                        "origin": "api",
                    }),
                )
                .await;
                std::fs::rename(root.join("open/d.md"), root.join("open/moved.md")).expect("move");
            })
        },
    )
    .await;
    let result = rebuild(&copy).await;
    assert_eq!(result["state"], "rebuilt", "{result}");
    let root = copy.scratch.path();
    // The disk equals the new store.
    assert_eq!(std::fs::read(root.join("open/a.md")).expect("a"), A_BYTES);
    assert_eq!(std::fs::read(root.join("open/c.md")).expect("c"), C_BYTES);
    assert_eq!(std::fs::read(root.join("open/d.md")).expect("d"), D_BYTES);
    for gone in ["open/new.md", "open/moved.md", "hidden/b.md"] {
        assert!(!root.join(gone).exists(), "{gone}");
    }
    let recovery = root.join(result["recoveryFolder"].as_str().expect("recovery"));
    // The edit and the new file were on disk, so each is saved once.
    assert_eq!(
        names_in(&recovery),
        ["0001 b.md", "0002 a.md", "0003 new.md", "contents.md"]
    );
    assert_eq!(result["recovered"], 3, "{result}");
    assert_eq!(
        std::fs::read(recovery.join("0002 a.md")).expect("edit"),
        b"my edit"
    );
    assert_eq!(
        std::fs::read(recovery.join("0003 new.md")).expect("new"),
        b"my new file"
    );
    let contents = std::fs::read_to_string(recovery.join("contents.md")).expect("contents");
    for line in [
        "| 0001 b.md | hidden/b.md | No longer shared with you. |",
        "| 0002 a.md | open/a.md | Your change wasn't sent.",
        "| 0003 new.md | open/new.md | Not sent. |",
        "- `open/c.md`, which you deleted",
        "- `open/moved.md` moved back to `open/d.md`",
    ] {
        assert!(contents.contains(line), "{line}\n{contents}");
    }
    assert!(!contents.contains("| 0004 "), "{contents}");
    finish(&copy).await;
    assert_no_old_store(&copy.scratch);
}

/// A grant whose reach hides the root and gives Edit in each of `edit`.
fn edit_in(edit: &[&str]) -> Value {
    edit_in_under("r2", "v2", edit)
}

/// `edit_in`, under the reach `signature` and `visibility` name.
fn edit_in_under(signature: &str, visibility: &str, edit: &[&str]) -> Value {
    let mut granted = grant(signature, visibility);
    granted["access"] = json!("edit");
    granted["reach"]["rootLevel"] = Value::Null;
    granted["reach"]["folders"] = edit
        .iter()
        .map(|path| json!({ "path": path, "level": "edit" }))
        .collect();
    granted
}

/// `rebuild`, under `granted` rather than the View grant.
async fn rebuild_under(copy: &ClosedCopy, granted: &Value) -> Value {
    let mut params = rebuild_params(copy);
    params["grantedSelector"] = granted.clone();
    InProcessTransport::new(Arc::new(EngineService::new()))
        .call(
            RequestContext::unbounded(),
            request(90, "share.view.rebuild", None, params),
        )
        .await
        .expect("rebuild")
        .result
}

/// Narrowing a copy where the member still edits `open` and `hidden/mine`:
/// their new files there stay in place, whether the engine recorded them as
/// unsent or never saw them, and capture then records them and their lane
/// sends them. Their edit to a shared file, and a new file in the folder
/// they no longer reach, go to recovery as before. The hidden folder keeps
/// the folder below it that still holds a file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_member_s_new_files_stay_where_they_can_still_edit() {
    let copy = closed_copy_with(
        "rpc-rebuild-keeps-new",
        true,
        false,
        |transport, handle, scratch| {
            Box::pin(async move {
                let mut id = 50;
                let root = scratch.path();
                for (object, path, text) in [
                    ("object-a", "open/a.md", "my edit"),
                    ("mine", "open/new.md", "my new file"),
                    ("mine-copy", "open/copy.md", "open file body"),
                ] {
                    call(
                        transport,
                        handle,
                        &mut id,
                        "versionedText.write",
                        json!({
                            "versionId": "main", "objectId": object, "path": path,
                            "text": text, "momentId": format!("write-{object}"), "origin": "api",
                            "nowMs": 3_000,
                        }),
                    )
                    .await;
                    std::fs::write(root.join(path), text).expect("write");
                }
                std::fs::create_dir_all(root.join("hidden/mine")).expect("mine");
                for (path, text) in [
                    ("open/ideas.md", "a rain barrel"),
                    ("hidden/ideas.md", "a hidden idea"),
                    ("hidden/mine/notes.md", "my notes"),
                ] {
                    std::fs::write(root.join(path), text).expect("unrecorded");
                }
            })
        },
    )
    .await;
    let granted = edit_in(&["open", "hidden/mine"]);
    let result = rebuild_under(&copy, &granted).await;
    assert_eq!(result["state"], "rebuilt", "{result}");
    let root = copy.scratch.path();
    for (path, text) in [
        ("open/new.md", "my new file"),
        ("open/copy.md", "open file body"),
        ("open/ideas.md", "a rain barrel"),
        ("hidden/mine/notes.md", "my notes"),
    ] {
        assert_eq!(
            std::fs::read_to_string(root.join(path)).expect("kept"),
            text,
            "{path}"
        );
    }
    assert_eq!(std::fs::read(root.join("open/a.md")).expect("a"), A_BYTES);
    assert_eq!(names_in(&root.join("hidden")), ["mine"]);
    let recovery = root.join(result["recoveryFolder"].as_str().expect("recovery"));
    assert_eq!(
        names_in(&recovery),
        ["0001 b.md", "0002 ideas.md", "0003 a.md", "contents.md"]
    );
    assert_eq!(
        std::fs::read(recovery.join("0002 ideas.md")).expect("hidden idea"),
        b"a hidden idea"
    );
    let contents = std::fs::read_to_string(recovery.join("contents.md")).expect("contents");
    for line in [
        "| 0001 b.md | hidden/b.md | No longer shared with you. |",
        "| 0002 ideas.md | hidden/ideas.md | Not sent. |",
        "| 0003 a.md | open/a.md | Your change wasn't sent.",
    ] {
        assert!(contents.contains(line), "{line}\n{contents}");
    }
    for kept in ["open/new.md", "open/copy.md", "open/ideas.md", "notes.md"] {
        assert!(!contents.contains(kept), "{kept}\n{contents}");
    }
    finish(&copy).await;

    let (transport, handle) = reopen(&copy).await;
    let mut id = 10;
    flush_capture(&transport, &handle, &mut id).await;
    for (path, text) in [
        ("open/new.md", "my new file"),
        ("open/ideas.md", "a rain barrel"),
        ("hidden/mine/notes.md", "my notes"),
    ] {
        let read = call(
            &transport,
            &handle,
            &mut id,
            "versionedText.read",
            json!({ "versionId": "main", "path": path }),
        )
        .await;
        assert_eq!(read["text"], text, "{path}: {read}");
    }
    call(
        &transport,
        &handle,
        &mut id,
        "share.direct.push",
        json!({ "workspaceId": copy.workspace_id, "shareId": SHARE, "grantedSelector": granted }),
    )
    .await;
    // Each goes out as a file the member created.
    let written = copy
        .relay
        .state
        .lock()
        .expect("relay state")
        .share_written
        .clone();
    for path in ["open/new.md", "open/ideas.md", "hidden/mine/notes.md"] {
        assert!(
            written.iter().any(|change| change["afterPath"] == path
                && change["basedOnPath"].is_null()
                && change["operation"] == "write"),
            "{path}
{written:?}"
        );
    }
    close(&transport, &handle, &mut id).await;
}

/// `.dohc/files.toml` keeps a folder out of dohc, so no store holds its files
/// and dohc never sends them. The rebuild leaves them where they are.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_dohc_does_not_track_stays_in_place() {
    a_left_out_file_stays_in_place("rpc-rebuild-untracked", "private").await;
}

/// The same for a rule under another spelling, on a disk that ignores case.
#[cfg(any(windows, target_os = "macos"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_file_left_out_under_another_spelling_stays_in_place() {
    a_left_out_file_stays_in_place("rpc-rebuild-respelled", "Private").await;
}

async fn a_left_out_file_stays_in_place(workspace_id: &str, folder: &'static str) {
    let copy = closed_copy_with(workspace_id, true, false, |_, _, scratch| {
        Box::pin(async move {
            let root = scratch.path();
            std::fs::write(
                root.join(".dohc/files.toml"),
                format!("[[rule]]\npath = \"{folder}/**\"\ntracked = false\n"),
            )
            .expect("policy");
            std::fs::create_dir_all(root.join("private")).expect("private");
            std::fs::write(root.join("private/journal.md"), "personal").expect("journal");
        })
    })
    .await;
    let result = rebuild(&copy).await;
    assert_eq!(result["state"], "rebuilt", "{result}");
    let root = copy.scratch.path();
    assert_eq!(
        std::fs::read(root.join("private/journal.md")).expect("journal"),
        b"personal"
    );
    let recovery = root.join(result["recoveryFolder"].as_str().expect("recovery"));
    assert_eq!(names_in(&recovery), ["0001 b.md", "contents.md"]);
    finish(&copy).await;
}

/// A file no other program can read until this drops: on Windows a handle
/// open on it that shares nothing, elsewhere a file with no permissions.
#[cfg(windows)]
pub(crate) struct Unreadable {
    _held: std::fs::File,
}
#[cfg(unix)]
pub(crate) struct Unreadable {
    path: std::path::PathBuf,
}
#[cfg(unix)]
impl Drop for Unreadable {
    fn drop(&mut self) {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(0o644));
    }
}

/// None when this process can read the file anyway (root on Unix).
pub(crate) fn hold_unreadable(path: &std::path::Path) -> Option<Unreadable> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let held = std::fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(path)
            .expect("hold");
        Some(Unreadable { _held: held })
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o000)).expect("chmod");
        let guard = Unreadable {
            path: path.to_path_buf(),
        };
        std::fs::read(path).is_err().then_some(guard)
    }
}

/// The member's unrecorded file can't be read when the rebuild looks, so the
/// disk listing is incomplete. The rebuild stops with the copy closed, names
/// the file and moves nothing. Once the file can be read, Try again saves it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unreadable_file_stops_the_rebuild_until_it_can_be_read() {
    let copy = closed_copy_with("rpc-rebuild-unreadable", true, false, |_, _, scratch| {
        Box::pin(async move {
            std::fs::write(scratch.path().join("hidden/ideas.md"), "a rain barrel").expect("ideas");
        })
    })
    .await;
    let root = copy.scratch.path();
    let Some(held) = hold_unreadable(&root.join("hidden/ideas.md")) else {
        return;
    };
    let outcome = rebuild_on(&Arc::new(EngineService::new()), &copy).await;
    drop(held);
    assert_eq!(
        outcome.expect("stopped"),
        json!({
            "state": "stopped",
            "code": "share-view-rebuild-disk-unreadable",
            "path": "hidden/ideas.md",
        })
    );
    assert_eq!(manifest(&copy).expect("manifest")["phase"], "closed");
    assert_eq!(
        std::fs::read(root.join("hidden/ideas.md")).expect("ideas"),
        b"a rain barrel"
    );
    assert!(!root.join(".dohc/local/recovery").exists());

    let result = rebuild(&copy).await;
    assert_eq!(result["state"], "rebuilt", "{result}");
    assert!(!root.join("hidden").exists());
    let recovery = root.join(result["recoveryFolder"].as_str().expect("recovery"));
    assert_eq!(
        std::fs::read(recovery.join("0002 ideas.md")).expect("ideas"),
        b"a rain barrel"
    );
    finish(&copy).await;
}

/// A copy whose member edited `open/a.md` to "my edit" and didn't send it.
async fn edited_copy(workspace_id: &str) -> ClosedCopy {
    closed_copy_with(workspace_id, true, false, |transport, handle, scratch| {
        Box::pin(async move {
            let mut id = 50;
            call(
                transport,
                handle,
                &mut id,
                "versionedText.write",
                json!({
                    "versionId": "main", "objectId": "object-a", "path": "open/a.md",
                    "text": "my edit", "momentId": "edit-a", "origin": "api", "nowMs": 3_000,
                }),
            )
            .await;
            std::fs::write(scratch.path().join("open/a.md"), "my edit").expect("edit");
        })
    })
    .await
}

/// Make `link` a link to the folder `target`: a junction on Windows, which
/// needs no elevation.
fn link_folder(link: &std::path::Path, target: &std::path::Path) {
    #[cfg(windows)]
    {
        let status = std::process::Command::new("cmd")
            .arg("/C")
            .arg("mklink")
            .arg("/J")
            .arg(link)
            .arg(target)
            .status()
            .expect("spawn mklink /J");
        assert!(status.success(), "junction");
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).expect("symlink");
}

fn remove_link(link: &std::path::Path) {
    #[cfg(windows)]
    std::fs::remove_dir(link).expect("remove junction");
    #[cfg(unix)]
    std::fs::remove_file(link).expect("remove symlink");
}

/// The member replaces `open` with a link to another workspace's folder,
/// which holds an `a.md` of its own, before the rebuild. The rebuild must not
/// read or move anything through the link: it stops, and the other folder's
/// file stays. Once the link is gone, the rebuild finishes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_folder_linked_elsewhere_stops_the_rebuild_and_moves_nothing() {
    let copy = edited_copy("rpc-rebuild-linked-folder").await;
    let elsewhere = ScratchDir::new().expect("other workspace");
    std::fs::write(elsewhere.path().join("a.md"), "another workspace's file").expect("theirs");
    let root = copy.scratch.path();
    std::fs::rename(root.join("open"), root.join("open-before")).expect("set aside");
    link_folder(&root.join("open"), elsewhere.path());

    let outcome = rebuild_on(&Arc::new(EngineService::new()), &copy).await;
    assert_eq!(
        std::fs::read(elsewhere.path().join("a.md")).expect("theirs"),
        b"another workspace's file"
    );
    assert_eq!(names_in(elsewhere.path()), ["a.md"]);
    assert!(!root.join(".dohc/local/recovery").exists());
    // It names the link, not the file below it.
    assert_eq!(
        outcome.expect("stopped"),
        json!({
            "state": "stopped",
            "code": "share-view-rebuild-linked-folder",
            "path": "open",
        })
    );

    remove_link(&root.join("open"));
    std::fs::rename(root.join("open-before"), root.join("open")).expect("restore");
    let result = rebuild(&copy).await;
    assert_eq!(result["state"], "rebuilt", "{result}");
    assert_eq!(std::fs::read(root.join("open/a.md")).expect("a"), A_BYTES);
    finish(&copy).await;
}

/// Chat the relay hasn't taken is saved as one Markdown file per thread,
/// with what each message replies to, its decision and its attachments.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn unsent_chat_is_saved_with_its_replies_decisions_and_attachments() {
    let copy = closed_copy_with("rpc-rebuild-chat", true, false, |transport, handle, _| {
        Box::pin(async move {
            let mut id = 50;
            call(
                transport,
                handle,
                &mut id,
                "chats.channels.create",
                json!({ "channelId": "channel", "name": "General", "kind": "channel", "nowMs": 10 }),
            )
            .await;
            call(
                transport,
                handle,
                &mut id,
                "chats.threads.start",
                json!({
                    "channelId": "channel", "threadId": "thread", "messageId": "question",
                    "authorKind": "human", "authorDisplayName": "Ada", "authorUserId": "ada",
                    "body": "Which venue?", "needsDecision": true, "nowMs": 20,
                }),
            )
            .await;
            call(
                transport,
                handle,
                &mut id,
                "chats.messages.send",
                json!({
                    "threadId": "thread", "messageId": "reply", "parentMessageId": "question",
                    "authorKind": "human", "authorDisplayName": "Ada", "authorUserId": "ada",
                    "body": "The hall, see the plan", "nowMs": 21,
                    "attachments": [{ "objectId": "object-a", "pathHint": "open/a.md" }],
                }),
            )
            .await;
        })
    })
    .await;
    let result = rebuild(&copy).await;
    assert_eq!(result["state"], "rebuilt", "{result}");
    let recovery = copy
        .scratch
        .path()
        .join(result["recoveryFolder"].as_str().expect("recovery"));
    let names = names_in(&recovery);
    let chat = names
        .iter()
        .find(|name| name.starts_with("0002 chat "))
        .unwrap_or_else(|| panic!("no chat file in {names:?}"));
    let text = std::fs::read_to_string(recovery.join(chat)).expect("chat");
    for line in [
        "## Ada, 1970-01-01 00:00 UTC\n\nWhich venue?\n",
        "Decision: open",
        "The hall, see the plan",
        "Replying to Ada: \"Which venue?\"",
        "Attached: open/a.md",
    ] {
        assert!(text.contains(line), "{line}\n{text}");
    }
    let contents = std::fs::read_to_string(recovery.join("contents.md")).expect("contents");
    assert!(
        contents.contains("Chat messages that weren't sent."),
        "{contents}"
    );
    finish(&copy).await;
}

/// A live draft main passes and the old store's displaced folder are saved.
/// The folder moves with one rename, so its files keep their inodes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_live_draft_and_the_displaced_folder_are_saved() {
    let mut copy = closed_copy_with("rpc-rebuild-displaced", true, false, |_, _, scratch| {
        Box::pin(async move {
            let displaced = scratch.path().join(".dohc/engine/displaced");
            std::fs::create_dir_all(&displaced).expect("displaced");
            std::fs::write(displaced.join("kept.md"), "set aside before").expect("kept");
        })
    })
    .await;
    copy.live_drafts =
        json!([{ "recordId": "draft-1", "path": "open/a.md", "text": "typed but not sent" }]);
    let root = copy.scratch.path().to_path_buf();
    #[cfg(unix)]
    let inode = {
        use std::os::unix::fs::MetadataExt;
        std::fs::metadata(root.join(".dohc/engine/displaced/kept.md"))
            .expect("kept")
            .ino()
    };
    let result = rebuild(&copy).await;
    assert_eq!(result["state"], "rebuilt", "{result}");
    assert_eq!(result["savedDrafts"], json!(["draft-1"]), "{result}");
    let recovery = root.join(result["recoveryFolder"].as_str().expect("recovery"));
    assert_eq!(
        names_in(&recovery),
        [
            "0001 b.md",
            "0002 a (open page).md",
            "0003 displaced",
            "contents.md"
        ]
    );
    assert_eq!(
        std::fs::read_to_string(recovery.join("0002 a (open page).md")).expect("draft"),
        "typed but not sent"
    );
    let kept = recovery.join("0003 displaced/kept.md");
    assert_eq!(
        std::fs::read_to_string(&kept).expect("kept"),
        "set aside before"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(std::fs::metadata(&kept).expect("kept").ino(), inode);
    }
    assert!(!root.join(".dohc/engine/displaced").exists());
    // A finish main retries after losing the answer still names the drafts.
    assert_eq!(finish(&copy).await["savedDrafts"], json!(["draft-1"]));
}

/// Stop the rebuild at `point` as a crash would, then run it again on a new
/// service, as after a restart. It must finish as if nothing had stopped it.
async fn crash_then_resume(workspace_id: &str, point: &str, phase: &str) -> ClosedCopy {
    let mut copy = closed_copy(workspace_id, true, false).await;
    copy.live_drafts =
        json!([{ "recordId": "draft-1", "path": "open/a.md", "text": "typed but not sent" }]);
    let service = Arc::new(EngineService::new());
    service.crash_rebuild_at_for_harness(point);
    let crashed = rebuild_on(&service, &copy).await.expect_err("crashed");
    assert_eq!(crashed.message, "rebuild-crash-for-harness", "{point}");
    assert_eq!(
        manifest(&copy).expect("manifest")["phase"],
        phase,
        "{point}"
    );
    drop(service);
    let result = rebuild(&copy).await;
    assert_eq!(result["state"], "rebuilt", "{point}: {result}");
    let root = copy.scratch.path();
    assert_eq!(
        std::fs::read(root.join("open/a.md")).expect("a"),
        A_BYTES,
        "{point}"
    );
    assert!(!root.join("hidden/b.md").exists(), "{point}");
    let recovery = root.join(result["recoveryFolder"].as_str().expect("recovery"));
    assert_eq!(
        std::fs::read(recovery.join("0001 b.md")).expect("recovered"),
        B_BYTES,
        "{point}"
    );
    assert_eq!(
        std::fs::read_dir(root.join(".dohc/local/recovery"))
            .expect("recovery root")
            .count(),
        1,
        "{point}: a restart made a second recovery folder"
    );
    // Nothing lost and nothing twice.
    assert_eq!(
        names_in(&recovery),
        ["0001 b.md", "0002 a (open page).md", "contents.md"],
        "{point}"
    );
    assert_eq!(
        std::fs::read_to_string(recovery.join("0002 a (open page).md")).expect("draft"),
        "typed but not sent",
        "{point}"
    );
    assert_eq!(result["savedDrafts"], json!(["draft-1"]), "{point}");
    finish(&copy).await;
    assert_no_old_store(&copy.scratch);
    assert_eq!(
        store_mentions(&copy.scratch, "hidden/b.md"),
        Vec::<String>::new(),
        "{point}"
    );
    copy
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rebuild_stopped_in_swapping_resumes_from_each_valid_state() {
    // Before either store rename: live and staging. After the first: staging
    // and aside. After the second: live and aside.
    for (index, point) in ["rename-0", "rename-1", "rename-2"].into_iter().enumerate() {
        crash_then_resume(
            &format!("rpc-rebuild-crash-swapping-{index}"),
            point,
            "swapping",
        )
        .await;
    }
}

/// In `swapping`, folders in no state the renames pass through stop the
/// rebuild and change nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_swap_in_an_unknown_state_stops_and_changes_nothing() {
    let copy = closed_copy("rpc-rebuild-swap-unknown", true, false).await;
    let service = Arc::new(EngineService::new());
    service.crash_rebuild_at_for_harness("rename-0");
    rebuild_on(&service, &copy).await.expect_err("crashed");
    let root = copy.scratch.path();
    // Only the live store is left.
    std::fs::remove_dir_all(root.join(".dohc/local/rebuild")).expect("drop staging");
    let refused = rebuild_on(&Arc::new(EngineService::new()), &copy)
        .await
        .expect_err("refused");
    assert_eq!(
        (refused.code, refused.message.as_str()),
        (ErrorCode::Conflict, "share-view-rebuild-swap-unrecognized")
    );
    assert_eq!(manifest(&copy).expect("manifest")["phase"], "swapping");
    assert!(root.join(".dohc/engine").is_dir());
    assert_eq!(std::fs::read(root.join("hidden/b.md")).expect("b"), B_BYTES);
}

/// Main lost the answer that closed the copy: it quit, or failed to store the
/// id, before it recorded it. A restarted engine still names the rebuild from
/// the manifest, and the rebuild under that id finishes. Once it has, no
/// rebuild is named.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_restarted_engine_names_a_rebuild_whose_closing_answer_was_lost() {
    let mut copy = closed_copy("rpc-rebuild-lost-answer", true, false).await;
    let closed_with = std::mem::take(&mut copy.rebuild_id);
    let root = copy.scratch.path().to_string_lossy().into_owned();
    let status = || async {
        InProcessTransport::new(Arc::new(EngineService::new()))
            .call(
                RequestContext::unbounded(),
                request(
                    92,
                    "share.view.rebuildStatus",
                    None,
                    json!({ "rootDir": root }),
                ),
            )
            .await
            .expect("status")
            .result
    };
    let named = status().await;
    assert_eq!(
        named,
        json!({ "rebuildId": closed_with, "phase": "closed" })
    );
    copy.rebuild_id = named["rebuildId"].as_str().expect("id").to_owned();
    let result = rebuild(&copy).await;
    assert_eq!(result["state"], "rebuilt", "{result}");
    assert_eq!(
        status().await,
        json!({ "rebuildId": closed_with, "phase": "converged" })
    );
    finish(&copy).await;
    assert_eq!(status().await, json!({ "rebuildId": null, "phase": null }));
    assert!(!copy.scratch.path().join("hidden/b.md").exists());
}

/// The departure form of the test above. The owner moves `open/a.md`, which
/// the first page brought in, out of the member's reach while the first pull
/// is still paging. The page that marks the move closes the copy, and the
/// rebuild leaves nothing of the file in the store: no History, path, object
/// or bytes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_departure_marked_after_a_first_pulls_first_page_leaves_nothing_after_the_rebuild() {
    let workspace_id = "rpc-relay-first-pull-departed-later";
    let (relay, scratch, transport, handle, pull) = paged_copy(workspace_id).await;
    let mut id = 10;
    // The first page, seq 1 and 2, names the head at 3.
    let first = call(
        &transport,
        &handle,
        &mut id,
        "share.view.pull",
        pull.clone(),
    )
    .await;
    assert!(first.get("rebuildId").is_none(), "{first}");
    assert_eq!(first["hasMore"], json!(true), "{first}");
    call(
        &transport,
        &handle,
        &mut id,
        "sync.commitCursor",
        json!({ "workspaceId": workspace_id, "pendingCursor": first["pendingCursor"] }),
    )
    .await;
    // Main writes a share view's files itself.
    std::fs::create_dir_all(scratch.path().join("open")).expect("folder");
    for (path, bytes) in [("open/a.md", A_BYTES), ("open/c.md", C_BYTES)] {
        std::fs::write(scratch.path().join(path), bytes).expect("file");
    }
    move_a_out(&mut relay.state.lock().expect("relay state"));
    // The second page holds seq 3 and the move at 5.
    let closed = call(&transport, &handle, &mut id, "share.view.pull", pull).await;
    assert_closed_at_the_move(&closed, &scratch);
    close(&transport, &handle, &mut id).await;

    let copy = ClosedCopy {
        relay,
        scratch,
        workspace_id: workspace_id.to_owned(),
        rebuild_id: closed["rebuildId"].as_str().expect("closed").to_owned(),
        live_drafts: json!([]),
    };
    // A move leaves the reach's signatures as they were.
    let result = rebuild_under(&copy, &grant("r1", "v1")).await;
    assert_eq!(result["state"], "rebuilt", "{result}");
    let root = copy.scratch.path();
    assert!(!root.join("open/a.md").exists());
    assert_eq!(std::fs::read(root.join("open/c.md")).expect("c"), C_BYTES);
    assert_eq!(std::fs::read(root.join("open/d.md")).expect("d"), D_BYTES);
    // Its bytes on disk leave for the recovery folder, as a hidden file's do.
    let recovery = root.join(result["recoveryFolder"].as_str().expect("recovery"));
    assert_eq!(names_in(&recovery), ["0001 a.md", "contents.md"]);
    assert_eq!(
        std::fs::read(recovery.join("0001 a.md")).expect("a"),
        A_BYTES
    );
    let contents = std::fs::read_to_string(recovery.join("contents.md")).expect("contents");
    assert!(
        contents.contains("| 0001 a.md | open/a.md | No longer shared with you. |"),
        "{contents}"
    );
    finish(&copy).await;
    assert_no_old_store(&copy.scratch);
    for needle in ["open/a.md", "moment-a", "object-a", &hex_sha256(A_BYTES)] {
        assert_eq!(
            store_mentions(&copy.scratch, needle),
            Vec::<String>::new(),
            "{needle}"
        );
    }
    let (transport, handle) = reopen(&copy).await;
    let mut id = 10;
    let moments = call(
        &transport,
        &handle,
        &mut id,
        "moments.list",
        json!({ "versionId": "main", "limit": 10 }),
    )
    .await;
    let paths: Vec<&str> = moments["moments"]
        .as_array()
        .expect("moments")
        .iter()
        .filter_map(|moment| moment["path"].as_str())
        .collect();
    assert_eq!(
        paths,
        ["open/d.md", "open/c.md"],
        "History holds only shared files"
    );
    close(&transport, &handle, &mut id).await;
}

/// The owner's move of `path` out of the member's reach, marked at `seq`.
fn departure(seq: i64, path: &str) -> Value {
    let mut row = share_row(
        seq,
        "granter",
        seq,
        "moment.append",
        json!({
            "operation": "delete", "versionId": "main", "path": path,
            "payloadBeforePath": path, "payloadBeforeBlobSha256": null,
        }),
    );
    row["reachMove"] = json!("departure");
    row
}

/// The owner moves `open/a.md` out of the member's reach at seq 5. The relay
/// withholds its write at seq 1 and serves the departure.
fn move_a_out(state: &mut RelayState) {
    let ops = state.share_ops.get_mut(SHARE).expect("ops");
    ops.retain(|op| op["relaySeq"] != json!(1));
    ops.push(departure(5, "open/a.md"));
}

/// A new copy over a relay that serves two ops a page.
async fn paged_copy(
    workspace_id: &str,
) -> (
    FakeRelay,
    ScratchDir,
    InProcessTransport<EngineService>,
    WorkspaceHandle,
    Value,
) {
    let relay = FakeRelay::start(RelayState {
        share_page_limit: Some(2),
        ..RelayState::default()
    });
    serve(&relay, "r1", "v1", false);
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_workspace(&transport, &scratch, &relay, 1, workspace_id).await;
    let mut id = 1;
    seed_main(&transport, &handle, &mut id, workspace_id).await;
    let pull = json!({ "workspaceId": workspace_id, "shareId": SHARE, "grantedSelector": grant("r1", "v1") });
    (relay, scratch, transport, handle, pull)
}

/// A page that marks a move closed the copy: it applied nothing, so the copy
/// still holds the moved file's write and no delete.
fn assert_closed_at_the_move(closed: &Value, scratch: &ScratchDir) {
    assert!(closed["rebuildId"].is_string(), "{closed}");
    assert!(closed.get("pendingCursor").is_none(), "{closed}");
    let db = Connection::open(engine_db_path(scratch).expect("engine db")).expect("open db");
    let operations: Vec<String> = db
        .prepare("SELECT operation FROM moments WHERE path = 'open/a.md' ORDER BY moment_order")
        .expect("moments")
        .query_map([], |row| row.get(0))
        .expect("moment rows")
        .map(|row| row.expect("moment"))
        .collect();
    assert_eq!(operations, ["write"], "the move applied");
}

/// A first page is read again before its cursor commits, after the owner
/// moved a file it brought in out of the member's reach. The copy stored the
/// head the first page named, so the page that marks the move closes it,
/// although the cursor is still at the start. With `restart`, the engine
/// restarts between the two reads.
async fn first_page_read_again(workspace_id: &str, restart: bool) {
    let (relay, scratch, mut transport, mut handle, pull) = paged_copy(workspace_id).await;
    let mut id = 10;
    // The first page, seq 1 and 2, names the head at 3.
    let first = call(
        &transport,
        &handle,
        &mut id,
        "share.view.pull",
        pull.clone(),
    )
    .await;
    assert!(first.get("rebuildId").is_none(), "{first}");
    assert_eq!(first["hasMore"], json!(true), "{first}");
    {
        let mut state = relay.state.lock().expect("relay state");
        move_a_out(&mut state);
        // One page: seq 2, 3 and the move at 5.
        state.share_page_limit = Some(3);
    }
    if restart {
        close(&transport, &handle, &mut id).await;
        transport = InProcessTransport::new(Arc::new(EngineService::new()));
        handle = open_workspace(&transport, &scratch, &relay, 20, workspace_id).await;
    }
    let closed = call(&transport, &handle, &mut id, "share.view.pull", pull).await;
    assert_closed_at_the_move(&closed, &scratch);
    close(&transport, &handle, &mut id).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_first_page_read_again_after_a_restart_closes_the_copy_at_a_later_move() {
    first_page_read_again("rpc-relay-first-page-restart", true).await;
}

/// A comment stands in the log before its file. The rebuild reads on until the
/// new copy has it, and what the member had read and marked in it comes along.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_rebuild_keeps_comments_that_come_before_their_file() {
    const E_BYTES: &[u8] = b"file with an early comment";
    let object = format!("share-object:v1:{}", "e".repeat(64));
    let chat = |seq: i64, kind: &str, payload: Value| {
        (share_row(seq, "granter", seq, kind, payload), E_BYTES)
    };
    let more = [
        chat(
            5,
            "chat.thread.create",
            json!({ "threadId": "early", "title": "", "createdAtMs": 5, "linkedAtMs": 5,
                "linkedObjectId": object, "linkedPathHint": "open/e.md" }),
        ),
        chat(
            6,
            "chat.message.append",
            json!({ "messageId": "early-1", "threadId": "early", "authorKind": "human",
                "authorDisplayName": "Granter", "authorUserId": "granter", "body": "early words",
                "createdAtMs": 6 }),
        ),
        (
            moment(7, "moment-e", &object, "open/e.md", E_BYTES),
            E_BYTES,
        ),
    ];
    let workspace_id = "rpc-relay-rebuild-early-comment";
    let copy = closed_copy_serving(
        workspace_id,
        true,
        false,
        &more,
        move |transport, handle, scratch| {
            Box::pin(async move {
                let pull = json!({ "workspaceId": workspace_id, "shareId": SHARE,
                    "grantedSelector": grant("r1", "v1") });
                let mut id = 40;
                let pulled = call(transport, handle, &mut id, "share.view.pull", pull).await;
                assert_eq!(pulled["goesBack"], json!(false), "{pulled}");
                let cursor = json!({ "workspaceId": workspace_id,
                    "pendingCursor": pulled["pendingCursor"] });
                call(transport, handle, &mut id, "sync.commitCursor", cursor).await;
                std::fs::write(scratch.path().join("open/e.md"), E_BYTES).expect("file");
                let read = json!({ "threadId": "early", "upToSequence": 1, "nowMs": 9 });
                call(
                    transport,
                    handle,
                    &mut id,
                    "chats.readState.markThreadRead",
                    read,
                )
                .await;
            })
        },
    )
    .await;
    let held = |table: &str| {
        let db = Connection::open(engine_db_path(&copy.scratch).expect("db")).expect("open");
        let sql = format!("SELECT count(*) FROM {table} WHERE thread_id='early'");
        db.query_row(&sql, [], |row| row.get::<_, i64>(0))
            .expect("count")
    };
    assert_eq!(
        (held("chat_messages"), held("chat_thread_read_state")),
        (1, 1)
    );
    assert_eq!(rebuild(&copy).await["state"], "rebuilt");
    finish(&copy).await;
    assert_eq!(
        (held("chat_messages"), held("chat_thread_read_state")),
        (1, 1)
    );
}
