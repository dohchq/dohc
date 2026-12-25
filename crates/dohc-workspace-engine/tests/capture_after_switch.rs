//! Files dohc itself last wrote, edited or deleted while dohc is closed after
//! a version switch. Capture's startup list leaves such a file off when no
//! job of the version on disk shows it placed there, so the change used to be
//! missed. dohc's own last look at the file (its stat hint) now vouches for
//! it when that look saw exactly the head dohc wrote last.
use crate::common;

use common::*;
use dohc_engine_protocol::{
    transport::{InProcessTransport, RequestContext},
    wire::WorkspaceHandle,
};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::{CaptureApplyProbe, EngineService, root_binding::write_root_binding};
use serde_json::{Value, json};
use sha2::Digest as _;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

pub(crate) const WS: &str = "ws-capture-after-switch";
const STAT_HINTS: &str = ".dohc/engine/capture-stat-hints";

pub(crate) struct Home {
    pub(crate) transport: InProcessTransport<EngineService>,
    pub(crate) handle: WorkspaceHandle,
    id: std::sync::atomic::AtomicU64,
    relay: Option<Value>,
    // Last, so the engine lets go of its files before the folder is deleted.
    pub(crate) scratch: ScratchDir,
}

impl Home {
    pub(crate) async fn new() -> Self {
        Self::open(None).await
    }

    /// A home on the relay `workspace.open` is given.
    pub(crate) async fn on_relay(relay: Value) -> Self {
        Self::open(Some(relay)).await
    }

    async fn open(relay: Option<Value>) -> Self {
        let scratch = ScratchDir::new().expect("scratch");
        write_root_binding(scratch.path(), TOKEN).expect("root binding");
        let transport = InProcessTransport::new(Arc::new(EngineService::new()));
        let handle = Self::open_on(&transport, &scratch, relay.as_ref()).await;
        let home = Self {
            scratch,
            transport,
            handle,
            id: 100.into(),
            relay,
        };
        home.look().await;
        home
    }

    async fn open_on(
        transport: &InProcessTransport<EngineService>,
        scratch: &ScratchDir,
        relay: Option<&Value>,
    ) -> WorkspaceHandle {
        let mut params = json!({"rootDir": scratch.path().to_string_lossy(), "workspaceId": WS});
        if let Some(relay) = relay {
            params["relay"] = relay.clone();
        }
        let opened = call_with_busy_retry(
            transport,
            RequestContext::unbounded(),
            request(1, "workspace.open", None, params),
        )
        .await
        .expect("open");
        serde_json::from_value(opened.result["workspace"].clone()).expect("handle")
    }

    pub(crate) fn root(&self) -> &std::path::Path {
        self.scratch.path()
    }

    pub(crate) async fn call(&self, method: &str, params: Value) -> Value {
        let id = self.id.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        call(&self.transport, &self.handle, id, method, params).await
    }

    pub(crate) async fn try_call(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.id.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        call_with_busy_retry(
            &self.transport,
            RequestContext::unbounded(),
            request(id, method, Some(self.handle.clone()), params),
        )
        .await
        .map_err(|error| format!("{error:?}"))
        .and_then(|response| match response.result {
            files if names_files(&files) => Err(files.to_string()),
            result => Ok(result),
        })
    }

    /// A forced rescan, as the window asks for after a sync pull or a merge:
    /// capture rebuilds its list and looks at the disk again.
    pub(crate) async fn look(&self) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
        loop {
            let result = self.call("capture.reconcile", json!({})).await;
            let status = self.call("watcher.status", json!({})).await;
            if status["phase"] != "starting"
                && status["phase"] != "importing"
                && (result["settled"] == true || status["degraded"] == true)
            {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "no settle: {status}"
            );
        }
    }

    pub(crate) async fn close(&self) {
        self.call("workspace.close", json!({})).await;
    }

    pub(crate) async fn reopen(&mut self) {
        self.reopen_on(EngineService::new()).await;
    }

    pub(crate) async fn reopen_on(&mut self, service: EngineService) {
        self.transport = InProcessTransport::new(Arc::new(service));
        self.handle = Self::open_on(&self.transport, &self.scratch, self.relay.as_ref()).await;
        self.look().await;
    }

    /// A save through dohc: `api` is an agent's `dohc_write_file`,
    /// `local-file` a person's save in the window.
    pub(crate) async fn write_text(&self, version: &str, path: &str, text: &str, origin: &str) {
        self.try_call(
            "versionedText.write",
            json!({"versionId": version, "path": path, "text": text, "origin": origin, "publish": true}),
        )
        .await
        .expect("write text");
    }

    async fn write_binary(&self, version: &str, path: &str, bytes: &[u8]) {
        self.try_call(
            "versionedBinary.write",
            json!({"versionId": version, "path": path, "bytes": bytes, "origin": "api"}),
        )
        .await
        .expect("write binary");
    }

    /// `dohc_create_version`: fork the active version and switch to it.
    pub(crate) async fn create_version(&self, name: &str) -> String {
        let created = self
            .call(
                "versions.createNamed",
                json!({"workspaceId": WS, "name": name, "fromVersionId": self.active().await}),
            )
            .await;
        let id = created["id"].as_str().expect("version id").to_owned();
        self.switch(&id).await.expect("switch to the new version");
        id
    }

    pub(crate) async fn active(&self) -> String {
        let active = self
            .call("versions.active", json!({"workspaceId": WS}))
            .await;
        active["id"]
            .as_str()
            .or_else(|| active["versionId"].as_str())
            .expect("active version")
            .to_owned()
    }

    pub(crate) async fn switch(&self, version: &str) -> Result<Value, String> {
        self.try_call(
            "versions.setActive",
            json!({"workspaceId": WS, "versionId": version}),
        )
        .await
    }

    /// Age files past the racy-write fence, as the seconds after a save do,
    /// so capture's next look pairs them with their bytes.
    pub(crate) fn settle(&self, paths: &[&str]) {
        for path in paths {
            stamp(
                &self.root().join(path),
                SystemTime::now() - Duration::from_secs(3_600),
            );
        }
    }

    pub(crate) fn disk(&self, path: &str) -> Option<Vec<u8>> {
        std::fs::read(self.root().join(path)).ok()
    }

    /// Names in the folder, so a stray conflict copy shows.
    pub(crate) fn listing(&self) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(self.root())
            .expect("list root")
            .filter_map(Result::ok)
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| !name.starts_with('.'))
            .collect();
        names.sort();
        names
    }

    /// History's head at `path` in `version`: its content's SHA-256 and the
    /// origin of its last change.
    pub(crate) fn head(&self, version: &str, path: &str) -> Option<(String, String)> {
        let conn =
            rusqlite::Connection::open(engine_db_path(&self.scratch).expect("db")).expect("db");
        conn.query_row(
            "SELECT CASE COALESCE(s.content_kind, 'text') \
                    WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END, \
                    s.metadata_origin \
             FROM path_aliases a JOIN snapshots s USING (workspace_id, version_id, object_id) \
             WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3",
            rusqlite::params![WS, version, path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok()
    }
}

fn stamp(file: &std::path::Path, modified: SystemTime) {
    std::fs::File::options()
        .write(true)
        .open(file)
        .expect("open file to stamp")
        .set_modified(modified)
        .expect("stamp file");
}

pub(crate) fn sha(bytes: &[u8]) -> String {
    sha2::Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

pub(crate) fn captured(bytes: &[u8]) -> Option<(String, String)> {
    Some((sha(bytes), "capture".to_owned()))
}

fn saved(bytes: &[u8], origin: &str) -> Option<(String, String)> {
    Some((sha(bytes), origin.to_owned()))
}

/// Saves through dohc in `version`: an agent's text, a person's window save
/// and an agent's binary file, plus one file to delete. Settled and looked at.
async fn save_through_dohc(home: &Home, version: &str, label: &str) {
    home.write_text(version, "plan.md", &format!("{label} plan\n"), "api")
        .await;
    home.write_text(version, "gone.md", &format!("{label} gone\n"), "api")
        .await;
    home.write_text(
        version,
        "rec.yaml",
        &format!("title: {label}\n"),
        "local-file",
    )
    .await;
    home.write_binary(version, "pic.bin", label.as_bytes())
        .await;
    home.settle(&["plan.md", "gone.md", "rec.yaml", "pic.bin"]);
    home.look().await;
}

/// While dohc is closed: edit three of the files and delete the fourth.
fn change_while_closed(home: &Home) {
    write_file(home.root(), "plan.md", b"plan edited while closed\n");
    write_file(home.root(), "rec.yaml", b"title: edited while closed\n");
    write_file(home.root(), "pic.bin", &[0, 1, 2, 3]);
    std::fs::remove_file(home.root().join("gone.md")).expect("delete gone.md");
}

fn assert_changes_recorded(home: &Home, version: &str) {
    assert_eq!(
        home.head(version, "plan.md"),
        captured(b"plan edited while closed\n")
    );
    assert_eq!(
        home.head(version, "rec.yaml"),
        captured(b"title: edited while closed\n")
    );
    assert_eq!(home.head(version, "pic.bin"), captured(&[0, 1, 2, 3]));
    assert_eq!(home.head(version, "gone.md"), None, "the deletion");
}

/// `dohc_create_version` forks the version on disk and switches to it. Its
/// heads keep the moments of the version they came from.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_while_closed_after_create_and_switch_reaches_history() {
    let mut home = Home::new().await;
    save_through_dohc(&home, "main", "Main").await;
    let draft = home.create_version("Draft").await;
    home.look().await;
    home.close().await;
    change_while_closed(&home);
    home.reopen().await;

    assert_changes_recorded(&home, &draft);
    assert_eq!(home.head("main", "plan.md"), saved(b"Main plan\n", "api"));
    assert_eq!(home.head("main", "gone.md"), saved(b"Main gone\n", "api"));

    // The next switch puts main's own files back, and nothing is left over.
    home.switch("main").await.expect("switch back to main");
    home.look().await;
    assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Main plan\n"[..]));
    assert_eq!(home.disk("gone.md").as_deref(), Some(&b"Main gone\n"[..]));
    assert_eq!(
        home.listing(),
        ["gone.md", "pic.bin", "plan.md", "rec.yaml"]
    );
    assert_eq!(home.head("main", "plan.md"), saved(b"Main plan\n", "api"));
    assert_changes_recorded(&home, &draft);
    home.switch(&draft).await.expect("switch to the draft");
    home.look().await;
    assert_eq!(
        home.disk("plan.md").as_deref(),
        Some(&b"plan edited while closed\n"[..])
    );
    assert_eq!(home.disk("gone.md"), None);
    home.close().await;
}

/// Back to main after the draft saved the same paths: the draft's newer jobs
/// there hide main's own, and the switch wrote main's files back.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_while_closed_after_switching_back_reaches_history() {
    let mut home = Home::new().await;
    save_through_dohc(&home, "main", "Main").await;
    let draft = home.create_version("Draft").await;
    save_through_dohc(&home, &draft, "Draft").await;
    home.switch("main").await.expect("switch back to main");
    assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Main plan\n"[..]));
    home.settle(&["plan.md", "gone.md", "rec.yaml", "pic.bin"]);
    home.look().await;
    home.close().await;
    change_while_closed(&home);
    home.reopen().await;

    assert_changes_recorded(&home, "main");
    assert_eq!(home.head(&draft, "plan.md"), saved(b"Draft plan\n", "api"));

    home.switch(&draft).await.expect("switch to the draft");
    home.look().await;
    assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Draft plan\n"[..]));
    assert_eq!(home.disk("gone.md").as_deref(), Some(&b"Draft gone\n"[..]));
    assert_eq!(
        home.listing(),
        ["gone.md", "pic.bin", "plan.md", "rec.yaml"]
    );
    assert_eq!(home.head(&draft, "gone.md"), saved(b"Draft gone\n", "api"));
    assert_changes_recorded(&home, "main");
    home.close().await;
}

/// A draft head written while main was on disk, as a change synced from
/// another device is, reaches the disk only through the switch.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_change_while_closed_to_a_file_only_a_switch_placed_reaches_history() {
    let mut home = Home::new().await;
    save_through_dohc(&home, "main", "Main").await;
    let created = home
        .call(
            "versions.createNamed",
            json!({"workspaceId": WS, "name": "Draft", "fromVersionId": "main"}),
        )
        .await;
    let draft = created["id"].as_str().expect("version id").to_owned();
    home.close().await;
    {
        let db = engine_db_path(&home.scratch).expect("db");
        let mut store = dohc_engine_storage::EngineStore::open(&db, 5).expect("store");
        for (path, text) in [
            ("plan.md", "Draft plan\n"),
            ("gone.md", "Draft gone\n"),
            ("rec.yaml", "title: Draft\n"),
        ] {
            let object_id: String = store
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT object_id FROM path_aliases \
                         WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3",
                        rusqlite::params![WS, draft, path],
                        |row| row.get(0),
                    )
                })
                .expect("object");
            dohc_engine_domain::VersionedTextStore::new(&mut store)
                .write_text(
                    &dohc_engine_domain::WriteText {
                        workspace_id: WS.into(),
                        version_id: draft.clone(),
                        object_id,
                        path: path.into(),
                        text: text.into(),
                        moment_id: format!("synced-{path}"),
                        metadata_origin: "sync".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 5_000,
                        request_id: None,
                    },
                    &dohc_engine_storage::NoFaults,
                )
                .expect("synced write");
        }
    }
    home.reopen().await;
    home.switch(&draft).await.expect("switch to the draft");
    assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Draft plan\n"[..]));
    home.settle(&["plan.md", "gone.md", "rec.yaml", "pic.bin"]);
    home.look().await;
    home.close().await;
    change_while_closed(&home);
    home.reopen().await;

    assert_changes_recorded(&home, &draft);
    assert_eq!(home.head("main", "plan.md"), saved(b"Main plan\n", "api"));
    home.close().await;
}

/// An edit followed at once by a forced rescan, before the watcher reports
/// it: the rescan rebuilds capture's list, and the edit reaches History.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_edit_then_an_immediate_rescan_after_a_switch_reaches_history() {
    let home = Home::new().await;
    save_through_dohc(&home, "main", "Main").await;
    let draft = home.create_version("Draft").await;
    home.look().await;
    write_file(home.root(), "rec.yaml", b"title: edited then rescanned\n");
    write_file(home.root(), "pic.bin", &[7, 7, 7]);
    home.look().await;

    assert_eq!(
        home.head(&draft, "rec.yaml"),
        captured(b"title: edited then rescanned\n")
    );
    assert_eq!(home.head(&draft, "pic.bin"), captured(&[7, 7, 7]));
    assert_eq!(
        home.head("main", "rec.yaml"),
        saved(b"title: Main\n", "local-file")
    );
    home.close().await;
}

/// Without a last look that saw dohc's own bytes, the change stays missed,
/// as before: History keeps dohc's head and the disk keeps the change. A
/// file dohc wrote moments before close is not paired yet, a missing hints
/// file holds no look, and a path the files policy narrowed while dohc was
/// closed is not capture's.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn without_a_last_look_a_change_while_closed_stays_missed() {
    let mut home = Home::new().await;
    save_through_dohc(&home, "main", "Main").await;
    home.write_text("main", "fresh.md", "Main fresh\n", "api")
        .await;
    home.write_text("main", "narrowed.md", "Main narrowed\n", "api")
        .await;
    home.settle(&["narrowed.md"]);
    // Inside the racy-write fence however slowly the test runs.
    stamp(
        &home.root().join("fresh.md"),
        SystemTime::now() + Duration::from_secs(60),
    );
    home.look().await;
    let draft = home.create_version("Draft").await;
    home.look().await;
    home.close().await;
    write_file(home.root(), "fresh.md", b"fresh edited while closed\n");
    write_file(home.root(), "plan.md", b"plan edited while closed\n");
    write_file(
        home.root(),
        ".dohc/files.toml",
        b"[[rule]]\npath = \"narrowed.md\"\ntracked = false\n",
    );
    home.reopen().await;
    assert_eq!(home.head(&draft, "fresh.md"), saved(b"Main fresh\n", "api"));
    assert_eq!(
        home.head(&draft, "narrowed.md"),
        saved(b"Main narrowed\n", "api")
    );
    assert_eq!(
        home.head(&draft, "plan.md"),
        captured(b"plan edited while closed\n"),
        "a file with a last look"
    );
    assert_eq!(
        home.disk("fresh.md").as_deref(),
        Some(&b"fresh edited while closed\n"[..])
    );
    home.close().await;

    std::fs::remove_file(home.root().join(STAT_HINTS)).expect("drop hints");
    write_file(home.root(), "rec.yaml", b"title: edited with no hints\n");
    home.reopen().await;
    assert_eq!(
        home.head(&draft, "rec.yaml"),
        saved(b"title: Main\n", "local-file")
    );
    assert_eq!(
        home.disk("rec.yaml").as_deref(),
        Some(&b"title: edited with no hints\n"[..])
    );
    home.close().await;
}

/// A hints file older than the switch that last wrote the files, as when dohc
/// is killed seconds after switching back: the look it holds saw the other
/// version's bytes, so the change stays missed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_last_look_from_before_a_switch_leaves_a_change_missed() {
    let mut home = Home::new().await;
    save_through_dohc(&home, "main", "Main").await;
    let draft = home.create_version("Draft").await;
    save_through_dohc(&home, &draft, "Draft").await;
    home.close().await;
    let before_switch = std::fs::read(home.root().join(STAT_HINTS)).expect("hints");
    home.reopen().await;
    home.switch("main").await.expect("switch back to main");
    home.settle(&["plan.md", "gone.md", "rec.yaml", "pic.bin"]);
    home.look().await;
    home.close().await;
    std::fs::write(home.root().join(STAT_HINTS), before_switch).expect("old hints");
    write_file(home.root(), "plan.md", b"plan edited while closed\n");
    home.reopen().await;

    assert_eq!(home.head("main", "plan.md"), saved(b"Main plan\n", "api"));
    assert_eq!(
        home.disk("plan.md").as_deref(),
        Some(&b"plan edited while closed\n"[..])
    );
    home.close().await;
}

/// After create-and-switch, closed: capture's last look matches every head,
/// and the startup list leaves the files off. The tests below then leave the
/// store as a crash, a conflict or a hold would have, so only the newest job
/// and the holds tell dohc's own bytes from an outside edit.
async fn switched_and_closed() -> (Home, String) {
    let home = Home::new().await;
    save_through_dohc(&home, "main", "Main").await;
    let draft = home.create_version("Draft").await;
    home.look().await;
    home.close().await;
    (home, draft)
}

pub(crate) fn store(home: &Home) -> rusqlite::Connection {
    rusqlite::Connection::open(engine_db_path(&home.scratch).expect("db")).expect("db")
}

/// A write job at `path` in this workspace, planned now.
fn insert_job(
    conn: &rusqlite::Connection,
    id: &str,
    path: &str,
    sha256: &str,
    generation: i64,
    status: &str,
    preimage: Option<&str>,
) {
    let now_ms = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64;
    conn.execute(
        "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
           preimage_present, preimage_sha256, target_generation, status, created_at_ms, \
           operation, workspace_id) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'write', ?9)",
        rusqlite::params![
            id,
            path,
            sha256,
            preimage.is_some(),
            preimage,
            generation,
            status,
            now_ms,
            WS
        ],
    )
    .expect("insert job");
}

/// The object, latest moment order and update time of the head at `path`.
fn head_ids(conn: &rusqlite::Connection, version: &str, path: &str) -> (String, i64, i64) {
    conn.query_row(
        "SELECT a.object_id, m.moment_order, s.updated_at_ms \
         FROM path_aliases a JOIN snapshots s USING (workspace_id, version_id, object_id) \
         JOIN moments m ON m.workspace_id = a.workspace_id AND m.moment_id = s.latest_moment_id \
         WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3",
        rusqlite::params![WS, version, path],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .expect("head ids")
}

fn job_status(home: &Home, id: &str) -> String {
    store(home)
        .query_row(
            "SELECT status FROM materialization_jobs WHERE job_id = ?1",
            [id],
            |row| row.get(0),
        )
        .expect("job status")
}

/// A job of dohc's that puts other bytes at the file is pending at close,
/// numbered with the head's moment as a write of that head would be, while
/// the head stays what the last look saw. Startup replays the job before
/// capture starts, so the newest job there is complete but wrote other
/// bytes, and dohc's own bytes are not taken for an outside edit. This state
/// is made up to reach that one check: after a real crash during a write,
/// the head already holds the written bytes, so the last look no longer
/// matches it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_newest_job_that_wrote_other_bytes_is_not_an_outside_edit() {
    let (mut home, draft) = switched_and_closed().await;
    let written = b"Main gone\n";
    {
        let conn = store(&home);
        let (_, order, _) = head_ids(&conn, &draft, "plan.md");
        insert_job(
            &conn,
            "sync-mat_killed",
            "plan.md",
            &sha(written),
            order,
            "pending",
            Some(&sha(b"Main plan\n")),
        );
    }
    write_file(home.root(), "plan.md", written);
    home.reopen().await;

    assert_eq!(job_status(&home, "sync-mat_killed"), "complete", "replayed");
    assert_eq!(home.head(&draft, "plan.md"), saved(b"Main plan\n", "api"));
    assert_eq!(home.disk("plan.md").as_deref(), Some(&written[..]));
    home.close().await;
}

/// Another version's restore job is pending at the file. Startup replay
/// runs only jobs for the version on disk, so it stays pending and the bytes
/// there may yet move: the change stays missed. The job is planned before and
/// numbered below dohc's last write there, so only the pending check refuses
/// the file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_job_pending_for_another_version_keeps_a_change_missed() {
    let (mut home, draft) = switched_and_closed().await;
    let restore = dohc_engine_domain::binary_rollback_job_identity(WS, "main", "moment-restore");
    {
        let conn = store(&home);
        insert_job(
            &conn,
            &restore,
            "plan.md",
            &sha(b"Main gone\n"),
            1,
            "pending",
            None,
        );
        conn.execute(
            "UPDATE materialization_jobs SET created_at_ms = 1 WHERE job_id = ?1",
            [&restore],
        )
        .expect("plan it first");
    }
    write_file(home.root(), "plan.md", b"plan edited while closed\n");
    home.reopen().await;

    assert_eq!(job_status(&home, &restore), "pending", "left for main");
    assert_eq!(home.head(&draft, "plan.md"), saved(b"Main plan\n", "api"));
    assert_eq!(
        home.disk("plan.md").as_deref(),
        Some(&b"plan edited while closed\n"[..])
    );
    home.close().await;
}

/// dohc's newest job at the file could not write this head because the
/// file had changed. The conflict stays the newest job for the readers that
/// show it, so the change is not recorded at startup, only by a switch.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_whose_newest_job_conflicted_stays_missed_until_a_switch() {
    let (mut home, draft) = switched_and_closed().await;
    {
        let conn = store(&home);
        let (_, order, _) = head_ids(&conn, &draft, "plan.md");
        insert_job(
            &conn,
            "sync-mat_conflicted",
            "plan.md",
            &sha(b"Main plan\n"),
            order,
            "conflict",
            None,
        );
    }
    write_file(home.root(), "plan.md", b"plan edited while closed\n");
    home.reopen().await;

    assert_eq!(home.head(&draft, "plan.md"), saved(b"Main plan\n", "api"));
    assert_eq!(
        home.disk("plan.md").as_deref(),
        Some(&b"plan edited while closed\n"[..])
    );

    // Leaving the version records it, over the head that never got there.
    home.switch("main").await.expect("switch to main");
    assert_eq!(
        home.head(&draft, "plan.md"),
        captured(b"plan edited while closed\n")
    );
    home.close().await;
}

/// The version on disk's own switch job at a held file, completed without
/// writing. While the hold lasts the file stays off the list. Once capture
/// has looked at the held bytes and saved that look, it stays off after the
/// hold is cleared. If dohc was killed before that save, the held bytes, an
/// edit made in the version on disk, are recorded in that version.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_held_file_is_missed_unless_the_last_look_predates_the_hold() {
    let (mut home, draft) = switched_and_closed().await;
    // Plain text under the only hold reason the store allows. Bytes that
    // really cannot be represented would be held again at the end, not
    // recorded.
    let outside = b"outside bytes held in the draft\n";
    {
        let mut conn = store(&home);
        let (object_id, _, updated_at_ms) = head_ids(&conn, &draft, "plan.md");
        let head = sha(b"Main plan\n");
        insert_job(
            &conn,
            &dohc_engine_domain::switch_projection_job_id(
                WS,
                &draft,
                "plan.md",
                dohc_engine_storage::MaterializationOperation::Write,
                &head,
                false,
            ),
            "plan.md",
            &head,
            updated_at_ms,
            "complete",
            None,
        );
        let tx = conn.transaction().expect("tx");
        dohc_engine_storage::capture_file_holds::record_in(
            &tx,
            &dohc_engine_storage::capture_file_holds::CaptureFileHold {
                workspace_id: WS.into(),
                source_version_id: draft.clone(),
                object_id,
                path: "plan.md".into(),
                observed_sha256: sha(outside),
                observed_size: outside.len() as u64,
                reason: dohc_engine_storage::capture_file_holds::NOT_REPRESENTABLE.into(),
                observed_at_ms: 1,
                attempt_count: 1,
                retry_requested: false,
            },
        )
        .expect("hold");
        tx.commit().expect("commit hold");
    }
    write_file(home.root(), "plan.md", outside);
    home.settle(&["plan.md"]);
    let before_the_held_look = std::fs::read(home.root().join(STAT_HINTS)).expect("hints");
    home.reopen().await;
    assert_eq!(
        home.head(&draft, "plan.md"),
        saved(b"Main plan\n", "api"),
        "held"
    );
    home.close().await;

    store(&home)
        .execute(
            "DELETE FROM capture_file_holds WHERE workspace_id = ?1 AND path = 'plan.md'",
            [WS],
        )
        .expect("clear hold");
    let after_the_held_look = std::fs::read(home.root().join(STAT_HINTS)).expect("hints");
    assert_ne!(before_the_held_look, after_the_held_look);
    home.reopen().await;
    assert_eq!(
        home.head(&draft, "plan.md"),
        saved(b"Main plan\n", "api"),
        "capture's last look saw the held bytes"
    );
    home.close().await;

    std::fs::write(home.root().join(STAT_HINTS), &before_the_held_look).expect("old hints");
    home.reopen().await;
    assert_eq!(home.head(&draft, "plan.md"), captured(outside));
    home.close().await;
}

/// Main and a draft with its own `plan.md`; the other files came with the
/// fork. A round trip leaves dohc's switch as the last to write them, so
/// with no last look a change made while dohc is closed stays missed.
async fn missed_in_draft(change: impl FnOnce(&Home)) -> (Home, String) {
    let mut home = Home::new().await;
    save_through_dohc(&home, "main", "Main").await;
    let draft = home.create_version("Draft").await;
    home.write_text(&draft, "plan.md", "Draft plan\n", "api")
        .await;
    home.switch("main").await.expect("switch to main");
    home.write_text("main", "plan.md", "Main plan 2\n", "api")
        .await;
    home.switch(&draft).await.expect("switch to the draft");
    home.look().await;
    home.close().await;
    std::fs::remove_file(home.root().join(STAT_HINTS)).expect("drop hints");
    change(&home);
    home.reopen().await;
    assert_eq!(home.head(&draft, "plan.md"), saved(b"Draft plan\n", "api"));
    assert_eq!(
        home.head(&draft, "rec.yaml"),
        saved(b"title: Main\n", "local-file")
    );
    assert_eq!(home.head(&draft, "pic.bin"), saved(b"Main", "api"));
    (home, draft)
}

/// A switch records an edit dohc missed in the version it leaves, before it
/// writes the other version's files. Where both versions held the same text,
/// the edit used to stay in the folder and be recorded in main.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_first_records_missed_edits_in_the_version_it_leaves() {
    let (home, draft) = missed_in_draft(|home| {
        write_file(home.root(), "plan.md", b"plan edited while closed\n");
        write_file(home.root(), "rec.yaml", b"title: edited while closed\n");
        write_file(home.root(), "pic.bin", &[0, 1, 2, 3]);
    })
    .await;
    let assert_heads = |home: &Home| {
        assert_eq!(home.head("main", "plan.md"), saved(b"Main plan 2\n", "api"));
        assert_eq!(
            home.head("main", "rec.yaml"),
            saved(b"title: Main\n", "local-file")
        );
        assert_eq!(home.head("main", "pic.bin"), saved(b"Main", "api"));
        assert_eq!(
            home.head(&draft, "plan.md"),
            captured(b"plan edited while closed\n")
        );
        assert_eq!(
            home.head(&draft, "rec.yaml"),
            captured(b"title: edited while closed\n")
        );
        assert_eq!(home.head(&draft, "pic.bin"), captured(&[0, 1, 2, 3]));
    };

    home.switch("main").await.expect("switch to main");
    home.look().await;
    assert_heads(&home);
    assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Main plan 2\n"[..]));
    assert_eq!(
        home.disk("rec.yaml").as_deref(),
        Some(&b"title: Main\n"[..])
    );
    assert_eq!(home.disk("pic.bin").as_deref(), Some(&b"Main"[..]));

    home.switch(&draft).await.expect("switch to the draft");
    home.look().await;
    assert_heads(&home);
    assert_eq!(
        home.disk("plan.md").as_deref(),
        Some(&b"plan edited while closed\n"[..])
    );
    assert_eq!(home.disk("pic.bin").as_deref(), Some(&[0, 1, 2, 3][..]));
    assert_eq!(
        home.listing(),
        ["gone.md", "pic.bin", "plan.md", "rec.yaml"]
    );
    home.close().await;
}

/// A new version starts from what the folder holds, so an edit dohc missed
/// is recorded first and is in both versions.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_new_version_includes_missed_edits() {
    let (home, draft) = missed_in_draft(|home| {
        write_file(home.root(), "plan.md", b"plan edited while closed\n");
    })
    .await;
    let second = home.create_version("Second").await;
    for version in [&draft, &second] {
        assert_eq!(
            home.head(version, "plan.md"),
            captured(b"plan edited while closed\n")
        );
    }
    home.close().await;
}

/// Bytes History already holds may only be old. With no last look at the draft
/// that shows otherwise, a switch does not take them for an edit, and does not
/// notice a deletion.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_leaves_text_history_holds_and_deletions_missed() {
    let (home, draft) = missed_in_draft(|home| {
        write_file(home.root(), "plan.md", b"Main plan\n");
        std::fs::remove_file(home.root().join("gone.md")).expect("delete gone.md");
    })
    .await;
    home.switch("main").await.expect("switch to main");
    assert_eq!(home.head(&draft, "plan.md"), saved(b"Draft plan\n", "api"));
    assert_eq!(home.head(&draft, "gone.md"), saved(b"Main gone\n", "api"));
    assert_eq!(home.disk("gone.md").as_deref(), Some(&b"Main gone\n"[..]));
    home.close().await;
}

/// Switch to `version` after a `change` that running capture had no chance to
/// record. The change is made while the switch holds capture's gate.
async fn switch_right_after(
    home: &Home,
    probe: &CaptureApplyProbe,
    version: &str,
    change: impl FnOnce(&std::path::Path),
) -> Result<Value, String> {
    probe.pause_next_version_fence();
    let (switched, ()) = tokio::join!(home.switch(version), async {
        probe.wait_until_version_fence_paused().await;
        change(home.root());
        probe.release_version_fence();
    });
    switched
}

async fn reopen_with_probe(home: &mut Home) -> CaptureApplyProbe {
    home.close().await;
    let probe = CaptureApplyProbe::default();
    home.reopen_on(EngineService::with_capture_apply_probe_for_harness(
        probe.clone(),
    ))
    .await;
    probe
}

/// A file deleted or put back to older text just before a version change,
/// before running capture recorded it, belongs to the version being left.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_first_records_what_running_capture_had_not_yet() {
    let mut home = Home::new().await;
    save_through_dohc(&home, "main", "Older").await;
    save_through_dohc(&home, "main", "Main").await;
    let probe = reopen_with_probe(&mut home).await;
    // Too new for the look capture saves, however slowly the test runs, so
    // only the running one has it.
    home.write_text("main", "new.md", "Main new\n", "api").await;
    stamp(
        &home.root().join("new.md"),
        SystemTime::now() + Duration::from_secs(60),
    );
    let draft = home.create_version("Draft").await;
    home.look().await;

    switch_right_after(&home, &probe, "main", |root| {
        for path in ["gone.md", "new.md"] {
            std::fs::remove_file(root.join(path)).expect("delete");
        }
        write_file(root, "plan.md", b"Older plan\n");
    })
    .await
    .expect("switch to main");
    for (path, text) in [
        ("gone.md", "Main gone\n"),
        ("new.md", "Main new\n"),
        ("plan.md", "Main plan\n"),
    ] {
        assert_eq!(home.disk(path).as_deref(), Some(text.as_bytes()), "{path}");
        assert_eq!(home.head("main", path), saved(text.as_bytes(), "api"));
    }
    assert_eq!(home.head(&draft, "gone.md"), None, "the deletion");
    assert_eq!(home.head(&draft, "new.md"), None, "the new file's deletion");
    assert_eq!(home.head(&draft, "plan.md"), captured(b"Older plan\n"));

    home.switch(&draft).await.expect("switch to the draft");
    home.look().await;
    assert_eq!(home.listing(), ["pic.bin", "plan.md", "rec.yaml"]);
    assert_eq!(home.disk("plan.md").as_deref(), Some(&b"Older plan\n"[..]));
    home.close().await;
}

/// A name that changed only in case still reaches its file. History follows a
/// renamed folder in the version it was renamed in. When it can't follow a
/// file, a version change goes ahead and an inherited file stays: content
/// capture can't take in or scan, and a new name that History already has.
#[cfg(any(windows, target_os = "macos"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_name_that_only_changed_case_does_not_refuse_a_switch() {
    let mut home = Home::new().await;
    let probe = reopen_with_probe(&mut home).await;
    let inherited = ["big.md", "huge.md", "two.md"];
    let large = [("Big.md", (10 << 20) + 1), ("Huge.md", (64 << 20) + 1)];
    for path in inherited.into_iter().chain(["docs/a.md"]) {
        home.write_text("main", path, "Main text\n", "api").await;
    }
    home.look().await;
    let draft = home.create_version("Draft").await;
    write_file(home.root(), "other.md", b"Draft text\n");
    home.look().await;

    switch_right_after(&home, &probe, "main", |root| {
        for (from, to) in [
            ("docs", "Docs"),
            ("big.md", "Big.md"),
            ("huge.md", "Huge.md"),
        ] {
            std::fs::rename(root.join(from), root.join(to)).expect("rename");
        }
        for (path, size) in large {
            let file = std::fs::File::options().write(true).open(root.join(path));
            file.and_then(|file| file.set_len(size)).expect("grow");
        }
        // As an earlier dohc left it, with the new name as a second file.
        std::fs::remove_file(root.join("two.md")).expect("remove the old name");
        std::fs::rename(root.join("other.md"), root.join("Two.md")).expect("rename");
        store(&home)
            .execute_batch(
                "PRAGMA foreign_keys = OFF; \
                 UPDATE path_aliases SET path = 'Two.md' WHERE path = 'other.md'; \
                 UPDATE snapshots SET path = 'Two.md' WHERE path = 'other.md'",
            )
            .expect("record the second file");
    })
    .await
    .expect("switch to main");
    assert_eq!(home.head(&draft, "Two.md"), captured(b"Draft text\n"));
    for path in inherited {
        assert_eq!(home.head("main", path), saved(b"Main text\n", "api"));
    }
    // Too large to save, so History keeps the text under the new name, or under
    // the old one while nothing tells that the unread file is the same.
    assert_eq!(home.head(&draft, "Big.md"), captured(b"Main text\n"));
    assert_eq!(home.head(&draft, "big.md"), None);
    for path in ["huge.md", "two.md"] {
        assert_eq!(home.head(&draft, path), saved(b"Main text\n", "api"));
    }
    assert_eq!(home.head(&draft, "docs/a.md"), None);
    assert_eq!(home.head(&draft, "Docs/a.md"), captured(b"Main text\n"));
    assert_eq!(home.head("main", "Docs/a.md"), None);
    assert_eq!(home.head("main", "docs/a.md"), saved(b"Main text\n", "api"));
    for path in ["docs/a.md", "two.md"] {
        assert_eq!(home.disk(path).as_deref(), Some(&b"Main text\n"[..]));
    }
    for (path, size) in large {
        let on_disk = std::fs::metadata(home.root().join(path)).expect("large file");
        assert_eq!(on_disk.len(), size, "{path}");
    }
    home.close().await;
}

/// Every file `version` has: its path, its object, and whether a step of its
/// History is a deletion.
#[cfg(any(windows, target_os = "macos"))]
fn files(home: &Home, version: &str) -> Vec<(String, String, bool)> {
    store(home)
        .prepare(
            "SELECT path, object_id, EXISTS (SELECT 1 FROM moments m \
               WHERE m.workspace_id = a.workspace_id AND m.version_id = a.version_id \
                 AND m.object_id = a.object_id AND m.operation = 'delete') \
             FROM path_aliases a WHERE workspace_id = ?1 AND version_id = ?2 ORDER BY path",
        )
        .expect("files")
        .query_map([WS, version], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .expect("files")
        .collect::<Result<_, _>>()
        .expect("files")
}

/// A file renamed only in case outside dohc stays one file with its History,
/// also with new text, whether running capture sees that first or a version
/// change does. Versions can still change, and each keeps its own name.
#[cfg(any(windows, target_os = "macos"))]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_renamed_only_in_case_stays_one_file() {
    for captured_first in [true, false] {
        let mut home = Home::new().await;
        let probe = reopen_with_probe(&mut home).await;
        home.write_text("main", "inherited.md", "Old text\n", "api")
            .await;
        let draft = home.create_version("Draft").await;
        for path in ["captured.md", "same.md"] {
            write_file(home.root(), path, b"Old text\n");
        }
        home.write_text(&draft, "placed.md", "Old text\n", "api")
            .await;
        home.settle(&["captured.md", "inherited.md", "placed.md", "same.md"]);
        home.look().await;
        let before = files(&home, &draft);
        assert_eq!(before.len(), 4);
        let rename = |root: &std::path::Path| {
            for (from, to) in [
                ("captured.md", "Captured.md"),
                ("inherited.md", "Inherited.md"),
                ("placed.md", "Placed.md"),
                ("same.md", "Same.md"),
            ] {
                std::fs::rename(root.join(from), root.join(to)).expect("rename");
                if to != "Same.md" {
                    write_file(root, to, b"New text\n");
                }
            }
        };

        if captured_first {
            rename(home.root());
            home.look().await;
            home.switch("main").await
        } else {
            switch_right_after(&home, &probe, "main", rename).await
        }
        .expect("switch to main");

        let renamed = ["Captured.md", "Inherited.md", "Placed.md", "Same.md"];
        let expected: Vec<_> = renamed
            .iter()
            .zip(before)
            .map(|(path, (_, object, _))| ((*path).to_owned(), object, false))
            .collect();
        for _ in 0..2 {
            assert_eq!(home.listing(), ["inherited.md"]);
            assert_eq!(
                home.disk("inherited.md").as_deref(),
                Some(&b"Old text\n"[..])
            );
            home.look().await;
            home.switch(&draft).await.expect("switch to the draft");
            assert_eq!(home.listing(), renamed);
            for path in &renamed[..3] {
                assert_eq!(home.disk(path).as_deref(), Some(&b"New text\n"[..]));
                assert_eq!(home.head(&draft, path), captured(b"New text\n"));
            }
            home.look().await;
            home.switch("main").await.expect("switch to main again");
        }
        assert_eq!(files(&home, &draft), expected);
        assert_eq!(files(&home, "main").len(), 1);
        home.close().await;
    }
}

pub(crate) async fn write_secret(home: &mut Home, version: &str, text: &str) {
    home.call(
        "secrets.write",
        json!({"workspaceId": WS, "versionId": version, "path": ".env", "text": text,
            "origin": "api", "momentId": format!("secret-{version}")}),
    )
    .await;
    // Opening runs the queued write.
    home.close().await;
    home.reopen().await;
    assert_eq!(home.disk(".env").as_deref(), Some(text.as_bytes()));
}

pub(crate) async fn secret(home: &Home, version: &str) -> Value {
    home.call(
        "secrets.materialize",
        json!({"versionId": version, "path": ".env"}),
    )
    .await["text"]
        .clone()
}

/// A protected file with its own text in main and in a draft, last written
/// by dohc and then changed to `text` while dohc was closed.
async fn protected_missed_in_draft(text: &[u8]) -> (Home, String) {
    let mut home = Home::new().await;
    home.write_text("main", "plan.md", "Main plan\n", "api")
        .await;
    write_secret(&mut home, "main", "KEY=main\n").await;
    let draft = home.create_version("Draft").await;
    write_secret(&mut home, &draft, "KEY=draft\n").await;
    home.close().await;
    write_file(home.root(), ".env", text);
    home.reopen().await;
    assert_eq!(secret(&home, &draft).await, "KEY=draft\n", "missed");
    (home, draft)
}

/// A switch replaces a protected file and keeps no copy, so an edit dohc
/// missed there used to be lost.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_first_records_a_missed_edit_to_a_protected_file() {
    let edit = "KEY=typed while closed\n";
    let (home, draft) = protected_missed_in_draft(edit.as_bytes()).await;
    home.switch("main").await.expect("switch to main");
    assert_eq!(home.disk(".env").as_deref(), Some(&b"KEY=main\n"[..]));
    assert_eq!(secret(&home, "main").await, "KEY=main\n");
    assert_eq!(secret(&home, &draft).await, edit);

    home.switch(&draft).await.expect("switch to the draft");
    assert_eq!(home.disk(".env").as_deref(), Some(edit.as_bytes()));
    home.close().await;
}

/// As for other files, protected text History holds may only be old.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_switch_leaves_protected_text_history_holds_missed() {
    let (home, draft) = protected_missed_in_draft(b"KEY=main\n").await;
    home.switch("main").await.expect("switch to main");
    assert_eq!(secret(&home, &draft).await, "KEY=draft\n");
    home.close().await;
}

/// Where dohc cannot save a missed edit to a protected file, because it is
/// too large or the key is lost, it refuses to change versions rather than
/// replace the file later, and nothing changes.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_protected_file_it_cannot_record_refuses_a_version_change() {
    let (large, over) = (vec![b'k'; 2 << 20], vec![b'k'; (1 << 20) + 1]);
    for (edit, reason) in [
        (
            &large[..],
            r#"{"blocked":[{"count":1,"files":[{"byteLength":2097152,"limitBytes":1048576,"path":".env"}],"reason":"too-large"}]}"#,
        ),
        (&over[..], r#""byteLength":1048577,"limitBytes":1048576"#),
        (b"KEY=typed while closed\n", "pre-version-reconcile-failed"),
    ] {
        let (home, draft) = protected_missed_in_draft(edit).await;
        if edit.len() < 1 << 20 {
            std::fs::remove_file(home.root().join(".dohc/engine/secret.key")).expect("lose key");
        }
        let versions = home.call("versions.list", json!({})).await;
        let refusals = [
            home.switch("main").await,
            home.try_call(
                "versions.createNamed",
                json!({"workspaceId": WS, "name": "Second", "fromVersionId": draft}),
            )
            .await,
        ];
        for refusal in refusals {
            let refusal = refusal.expect_err("refuse the version change");
            assert!(refusal.contains(reason), "{refusal}");
        }
        assert_eq!(home.active().await, draft);
        assert_eq!(home.call("versions.list", json!({})).await, versions);
        assert!(home.disk(".env").as_deref() == Some(edit));
        home.close().await;
    }
}

/// Move a file as the app does: with capture held, on disk, then in History.
async fn move_in_dohc(home: &Home, from: &str, to: &str) {
    home.call("capture.flush", json!({})).await;
    let hold = home.call("capture.hold", json!({})).await["holdId"].clone();
    let moved = home
        .call(
            "capture.moveFile",
            json!({"holdId": hold, "fromPath": from, "toPath": to}),
        )
        .await;
    assert_eq!(moved["moved"], true, "{moved}");
    home.call(
        "versionedText.rename",
        json!({"versionId": "main", "origin": "api", "fromPath": from, "toPath": to,
            "captureHoldId": hold}),
    )
    .await;
    home.call("capture.release", json!({"holdId": hold})).await;
}

/// Another program can save a file before capture first looks at the path
/// dohc just moved it to or wrote it at. The running watcher records that
/// save, and then its undo, by itself. The save used to wait for a rescan or
/// a restart.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_save_straight_after_dohc_moves_or_writes_a_file_reaches_history() {
    let home = Home::new().await;
    write_file(home.root(), "old.txt", b"before\n");
    write_file(home.root(), "old.md", b"before\n");
    std::fs::create_dir(home.root().join("sub")).expect("create sub");
    home.settle(&["old.txt", "old.md"]);
    home.look().await;

    let mut missed = Vec::new();
    for path in ["sub/new.txt", "sub/new.md", "written.md", "written.bin"] {
        let (before, saved) = if path == "written.bin" {
            (vec![0, 1], vec![0, 1, 2, 3])
        } else {
            let saved = format!("{path} saved straight after\n");
            (b"before\n".to_vec(), saved.into_bytes())
        };
        match path {
            "sub/new.txt" => move_in_dohc(&home, "old.txt", path).await,
            "sub/new.md" => move_in_dohc(&home, "old.md", path).await,
            "written.md" => home.write_text("main", path, "before\n", "api").await,
            _ => home.write_binary("main", path, &before).await,
        }
        for (what, bytes) in [("save", saved), ("undo", before)] {
            write_file(home.root(), path, &bytes);
            let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
            while home.head("main", path) != captured(&bytes) {
                if tokio::time::Instant::now() > deadline {
                    missed.push(format!("{path} {what}"));
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            assert_eq!(
                home.disk(path).as_deref(),
                Some(&bytes[..]),
                "{path} {what}"
            );
        }
    }
    assert!(missed.is_empty(), "not in History: {missed:?}");
    home.close().await;
}

/// A version change notes the text it writes to each file, so capture does not
/// take dohc's own write for an edit. Once capture has looked, that text put
/// in the file by someone else is an edit like any other.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn another_versions_text_put_in_a_file_after_a_switch_reaches_history() {
    let home = Home::new().await;
    save_through_dohc(&home, "main", "Main").await;
    write_file(home.root(), "typed.md", b"Main typed\n");
    home.look().await;
    let draft = home.create_version("Draft").await;
    save_through_dohc(&home, &draft, "Draft").await;
    write_file(home.root(), "typed.md", b"Draft typed\n");
    home.look().await;
    for version in ["main", &draft, "main"] {
        home.switch(version).await.expect("switch");
        home.look().await;
    }
    assert_eq!(home.disk("typed.md").as_deref(), Some(&b"Main typed\n"[..]));

    let edits = [
        ("plan.md", &b"Draft plan\n"[..]),
        ("typed.md", &b"Draft typed\n"[..]),
    ];
    for (path, text) in edits {
        write_file(home.root(), path, text);
    }
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    let missed = loop {
        let missed: Vec<_> = edits
            .iter()
            .filter(|(path, text)| home.head("main", path) != captured(text))
            .map(|(path, _)| *path)
            .collect();
        if missed.is_empty() || tokio::time::Instant::now() > deadline {
            break missed;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    home.switch(&draft).await.expect("switch away");
    home.switch("main").await.expect("switch back");
    let replaced: Vec<_> = edits
        .iter()
        .filter(|(path, text)| home.disk(path).as_deref() != Some(*text))
        .map(|(path, _)| *path)
        .collect();
    assert_eq!((missed, replaced), (vec![], vec![]));
    home.close().await;
}
