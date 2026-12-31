use dohc_engine_crypto::create_key_file;
use dohc_engine_domain::{
    CreateNamedVersion, SecretDelete, SecretDiskIntent, SecretFileStore, SecretWrite,
    VersionedTextStore, WriteText,
};
use dohc_engine_runtime::{ActiveVersionSwitch, CancellationToken, NoFaults, WorkspaceSupervisor};
use dohc_engine_storage::{EngineStore, FaultPoint, JobStatus, Preimage, hex_sha256};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};
use std::path::Path;
use std::sync::Arc;

const WS: &str = "merge-case-alias";

fn ignores_case(root: &Path) -> bool {
    std::fs::write(root.join("probe.md"), "probe").unwrap();
    let ignores_case = std::fs::metadata(root.join("PROBE.md")).is_ok();
    std::fs::remove_file(root.join("probe.md")).unwrap();
    if !ignores_case {
        eprintln!("skipping case-only merge: this disk keeps case apart");
    }
    ignores_case
}

fn fork(store: &mut EngineStore) {
    VersionedTextStore::new(store)
        .create_named_version(
            &CreateNamedVersion {
                workspace_id: WS.into(),
                new_version_id: "draft".into(),
                name: "Draft".into(),
                from_version_id: "main".into(),
                now_ms: 2,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
}

fn secret_write(version: &str, path: &str, moment: &str, now_ms: i64) -> SecretWrite {
    SecretWrite {
        workspace_id: WS.into(),
        version_id: version.into(),
        path: path.into(),
        text: "TOKEN=target".into(),
        moment_id: moment.into(),
        metadata_origin: "api".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        now_ms,
    }
}

#[tokio::test]
async fn secret_case_only_merge_survives_reopen_replay() {
    let root = ScratchDir::new().unwrap();
    if !ignores_case(&root) {
        return;
    }
    let db = engine_db_path(&root).unwrap();
    let key = create_key_file(&root.join(".dohc/engine")).unwrap();
    {
        let mut store = EngineStore::open(&db, 1).unwrap();
        VersionedTextStore::new(&mut store)
            .ensure_main_version(WS, "main", 1, &NoFaults)
            .unwrap();
        let mut base = secret_write("main", "foo.env", "base", 1);
        base.text = "TOKEN=base".into();
        SecretFileStore::new(&mut store, &key)
            .write_secret_file(&base, SecretDiskIntent::AlreadyOnDisk, &NoFaults)
            .unwrap();
        fork(&mut store);
        let mut secrets = SecretFileStore::new(&mut store, &key);
        secrets
            .delete_secret_file(
                &SecretDelete {
                    workspace_id: WS.into(),
                    version_id: "draft".into(),
                    path: "foo.env".into(),
                    moment_id: "draft-delete".into(),
                    metadata_origin: "api".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    now_ms: 3,
                },
                &|_, _, _, _| Ok(Some(Preimage::Absent)),
                &NoFaults,
            )
            .unwrap();
        secrets
            .write_secret_file(
                &secret_write("draft", "Foo.env", "draft-write", 3),
                SecretDiskIntent::AlreadyOnDisk,
                &NoFaults,
            )
            .unwrap();
    }
    std::fs::write(root.join("foo.env"), "TOKEN=base").unwrap();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 4).unwrap().actor;
    for (index, path) in ["Foo.env", "foo.env"].into_iter().enumerate() {
        assert!(
            actor
                .apply_secret_file(
                    root.path().to_path_buf(),
                    WS.into(),
                    path.into(),
                    "draft".into(),
                    "main".into(),
                    format!("merge-{path}"),
                    "api".into(),
                    None,
                    None,
                    4 + index as i64,
                    key.clone(),
                    Arc::new(NoFaults),
                    CancellationToken::new(),
                )
                .await
                .unwrap()
                .changed
        );
    }
    supervisor.close(&db).unwrap();
    {
        let store = EngineStore::open(&db, 5).unwrap();
        let jobs = store.list_pending_materialization_jobs().unwrap();
        let merge_jobs: Vec<_> = jobs
            .iter()
            .filter(|job| job.job_id.starts_with("secret-mat_merge-"))
            .map(|job| (job.target_path.as_str(), &job.preimage))
            .collect();
        let delete = ("foo.env", &Preimage::Present(hex_sha256(b"TOKEN=base")));
        let write = ("Foo.env", &Preimage::Absent);
        assert_eq!(merge_jobs, [write, delete]);
    }
    let actor = supervisor.open(&db, 6).unwrap().actor;
    actor
        .materialize_replay_pending(root.path().into(), WS.into(), 6)
        .await
        .unwrap();
    supervisor.close(&db).unwrap();
    let mut store = EngineStore::open(&db, 7).unwrap();
    assert!(
        SecretFileStore::new(&mut store, &key)
            .materialize_secret_file(WS, "main", "Foo.env")
            .unwrap()
            .is_some()
    );
    for job in ["secret-mat_merge-foo.env", "secret-mat_merge-Foo.env"] {
        assert_eq!(
            store.load_materialization_job(job).unwrap().unwrap().status,
            JobStatus::Complete,
            "{job}"
        );
    }
    let names: Vec<_> = std::fs::read_dir(&root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .filter(|name| name.ends_with(".env") || name.starts_with(".dohc-write-"))
        .collect();
    assert_eq!(names, ["Foo.env"]);
    assert_eq!(
        std::fs::read(root.join("Foo.env")).unwrap(),
        b"TOKEN=target"
    );
}

#[tokio::test]
async fn secret_delete_with_live_exact_tip_keeps_main_behavior() {
    // Main's tip-present check completes this delete before alias retirement runs.
    let root = ScratchDir::new().unwrap();
    let db = engine_db_path(&root).unwrap();
    let key = create_key_file(&root.join(".dohc/engine")).unwrap();
    {
        let mut store = EngineStore::open(&db, 1).unwrap();
        VersionedTextStore::new(&mut store)
            .ensure_main_version(WS, "main", 1, &NoFaults)
            .unwrap();
        let mut secrets = SecretFileStore::new(&mut store, &key);
        secrets
            .write_secret_file(
                &secret_write("main", "foo.env", "base", 1),
                SecretDiskIntent::AlreadyOnDisk,
                &NoFaults,
            )
            .unwrap();
        secrets
            .delete_secret_file(
                &SecretDelete {
                    workspace_id: WS.into(),
                    version_id: "main".into(),
                    path: "foo.env".into(),
                    moment_id: "delete".into(),
                    metadata_origin: "api".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    now_ms: 2,
                },
                &|_, _, _, _| Ok(Some(Preimage::Absent)),
                &NoFaults,
            )
            .unwrap();
        secrets
            .write_secret_file(
                &secret_write("main", "foo.env", "restore", 3),
                SecretDiskIntent::AlreadyOnDisk,
                &NoFaults,
            )
            .unwrap();
        assert_eq!(
            store
                .load_materialization_job("secret-mat_delete")
                .unwrap()
                .unwrap()
                .status,
            JobStatus::Pending
        );
    }
    std::fs::write(root.join("foo.env"), "TOKEN=disk").unwrap();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 4).unwrap().actor;
    actor
        .materialize_replay_pending(root.path().into(), WS.into(), 4)
        .await
        .unwrap();
    supervisor.close(&db).unwrap();
    assert_eq!(std::fs::read(root.join("foo.env")).unwrap(), b"TOKEN=disk");
    let store = EngineStore::open(&db, 5).unwrap();
    assert_eq!(
        store
            .load_materialization_job("secret-mat_delete")
            .unwrap()
            .unwrap()
            .status,
        JobStatus::Complete
    );
}

fn text_write(version: &str, path: &str, text: &str, moment: &str) -> WriteText {
    WriteText {
        workspace_id: WS.into(),
        version_id: version.into(),
        object_id: format!("object-{moment}"),
        path: path.into(),
        text: text.into(),
        moment_id: moment.into(),
        metadata_origin: "api".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 1,
        request_id: None,
    }
}

fn complete_pending_jobs(store: &mut EngineStore) {
    for job in store.list_pending_materialization_jobs().unwrap() {
        store.mark_materialization_complete(&job.job_id, 1).unwrap();
    }
}

fn disk_names(root: &Path) -> Vec<String> {
    let mut names: Vec<_> = std::fs::read_dir(root)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .filter(|name| name != ".dohc")
        .collect();
    names.sort();
    names
}

#[tokio::test]
async fn pending_switch_delete_keeps_a_file_renamed_by_case() {
    let path = "notes.md";
    let renamed = "Notes.md";
    let root = ScratchDir::new().unwrap();
    if !ignores_case(&root) {
        return;
    }
    let db = engine_db_path(&root).unwrap();
    {
        let mut store = EngineStore::open(&db, 1).unwrap();
        let mut texts = VersionedTextStore::new(&mut store);
        texts.ensure_main_version(WS, "main", 1, &NoFaults).unwrap();
        fork(&mut store);
        VersionedTextStore::new(&mut store)
            .write_text(&text_write("main", path, "text", "base"), &NoFaults)
            .unwrap();
        complete_pending_jobs(&mut store);
    }
    std::fs::write(root.join(path), "text").unwrap();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 2).unwrap().actor;
    let crash = ScriptedFaults::crash_at(FaultPoint::MaterializeAfterJobCommit);
    let _ = actor
        .set_active_version(
            ActiveVersionSwitch {
                workspace_id: WS.into(),
                version_id: "draft".into(),
                root_dir: root.path().into(),
                self_writes: Arc::new(()),
                now_ms: 2,
            },
            crash.clone(),
            CancellationToken::new(),
        )
        .await;
    assert!(crash.fired());
    supervisor.close(&db).unwrap();
    {
        let mut store = EngineStore::open(&db, 3).unwrap();
        let pending = store.list_pending_materialization_jobs().unwrap();
        assert_eq!(pending.len(), 1);
        assert!(pending[0].job_id.starts_with("version-switch-mat_"));
        std::fs::rename(root.join(path), root.join(renamed)).unwrap();
        let mut capture = text_write("draft", renamed, "text", "renamed");
        capture.now_ms = 3;
        VersionedTextStore::new(&mut store)
            .write_text(&capture, &NoFaults)
            .unwrap();
    }
    let actor = supervisor.open(&db, 4).unwrap().actor;
    actor
        .materialize_replay_pending(root.path().into(), WS.into(), 4)
        .await
        .unwrap();
    supervisor.close(&db).unwrap();
    assert_eq!(disk_names(&root), [renamed]);
    assert_eq!(std::fs::read(root.join(renamed)).unwrap(), b"text");
    let store = EngineStore::open(&db, 5).unwrap();
    assert!(
        store
            .list_pending_materialization_jobs()
            .unwrap()
            .is_empty()
    );
}

/// macOS replaces a protected file without changing its name, so a version that
/// has the same one under other capitals leaves the file alone.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_version_with_other_capitals_leaves_a_protected_file_alone() {
    use std::os::unix::fs::MetadataExt;
    let root = ScratchDir::new().unwrap();
    if !ignores_case(&root) {
        return;
    }
    let db = engine_db_path(&root).unwrap();
    let key = create_key_file(&root.join(".dohc/engine")).unwrap();
    {
        let mut store = EngineStore::open(&db, 1).unwrap();
        VersionedTextStore::new(&mut store)
            .ensure_main_version(WS, "main", 1, &NoFaults)
            .unwrap();
        fork(&mut store);
        for (version, path) in [("main", "foo.env"), ("draft", "Foo.env")] {
            SecretFileStore::new(&mut store, &key)
                .write_secret_file(
                    &secret_write(version, path, version, 3),
                    SecretDiskIntent::AlreadyOnDisk,
                    &NoFaults,
                )
                .unwrap();
        }
        complete_pending_jobs(&mut store);
    }
    std::fs::write(root.join("foo.env"), "TOKEN=target").unwrap();
    let inode = std::fs::metadata(root.join("foo.env")).unwrap().ino();
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 4).unwrap().actor;
    for (now_ms, version) in [(5, "draft"), (6, "main")] {
        let active = actor
            .set_active_version(
                ActiveVersionSwitch {
                    workspace_id: WS.into(),
                    version_id: version.into(),
                    root_dir: root.path().into(),
                    self_writes: Arc::new(()),
                    now_ms,
                },
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap()
            .complete()
            .expect("protected file needs no write");
        assert_eq!(active.version_id, version);
    }
    supervisor.close(&db).unwrap();
    assert_eq!(disk_names(&root), ["foo.env"]);
    let file = std::fs::metadata(root.join("foo.env")).unwrap();
    assert_eq!(file.ino(), inode);
    let planned: i64 = rusqlite::Connection::open(&db)
        .unwrap()
        .query_row(
            "SELECT count(*) FROM materialization_jobs \
             WHERE job_id GLOB 'version-switch-secret-mat_*'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(planned, 0);
}
