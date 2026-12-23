use dohc_engine_domain::{VersionedTextStore, WriteText};
use dohc_engine_runtime::{CancellationToken, NoFaults, WorkspaceSupervisor};
use dohc_engine_storage::EngineStore;
use dohc_engine_sync::MomentMaterializationChange;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::sync::Arc;

fn change(version: &str, path: &str, operation: &'static str) -> MomentMaterializationChange {
    MomentMaterializationChange {
        version_id: version.into(),
        path: path.into(),
        operation,
        content_kind: "text",
    }
}

/// A database whose main version holds each of `texts` in turn at `path`.
fn accepted(path: &str, texts: &[&str]) -> (ScratchDir, std::path::PathBuf) {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("database");
    {
        let mut store = EngineStore::open(&db, 1).expect("store");
        let mut versions = VersionedTextStore::new(&mut store);
        versions
            .ensure_main_version("workspace", "main", 1, &NoFaults)
            .expect("main");
        for text in texts {
            versions
                .write_text(
                    &WriteText {
                        workspace_id: "workspace".into(),
                        version_id: "main".into(),
                        object_id: "object".into(),
                        path: path.into(),
                        text: (*text).into(),
                        moment_id: format!("moment {text}"),
                        metadata_origin: "test".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .expect("head");
        }
    }
    (scratch, db)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn relay_page_materializes_native_state_and_preserves_retry_after_blocked_path() {
    let (scratch, db) = accepted("notes/work.md", &["native accepted text"]);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 3).expect("actor").actor;
    std::fs::write(scratch.path().join("notes"), "foreign blocker").expect("blocker");
    let paths = vec![change("main", "notes/work.md", "write")];
    assert!(
        actor
            .materialize_relay_page(
                "workspace".into(),
                scratch.path().into(),
                paths.clone(),
                Arc::new(()),
                4,
                CancellationToken::new()
            )
            .await
            .is_err()
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("notes")).expect("retained blocker"),
        "foreign blocker"
    );
    std::fs::remove_file(scratch.path().join("notes")).expect("remove fixture blocker");
    actor
        .materialize_relay_page(
            "workspace".into(),
            scratch.path().into(),
            paths.clone(),
            Arc::new(()),
            5,
            CancellationToken::new(),
        )
        .await
        .expect("retry");
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("notes/work.md")).expect("projection"),
        "native accepted text"
    );
    actor
        .materialize_relay_page(
            "workspace".into(),
            scratch.path().into(),
            paths,
            Arc::new(()),
            6,
            CancellationToken::new(),
        )
        .await
        .expect("idempotent replay");
    std::fs::write(scratch.path().join("notes/work.md"), "current disk state")
        .expect("current disk");
    actor
        .materialize_relay_page(
            "workspace".into(),
            scratch.path().into(),
            vec![change("old-version", "notes/work.md", "delete")],
            Arc::new(()),
            7,
            CancellationToken::new(),
        )
        .await
        .expect("skip inactive page");
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("notes/work.md"))
            .expect("retained active projection"),
        "current disk state"
    );
    let cancelled = CancellationToken::new();
    cancelled.cancel();
    assert!(
        actor
            .materialize_relay_page(
                "workspace".into(),
                scratch.path().into(),
                vec![change("main", "notes/work.md", "write")],
                Arc::new(()),
                8,
                cancelled
            )
            .await
            .is_err()
    );
    assert_eq!(
        std::fs::read_to_string(scratch.path().join("notes/work.md"))
            .expect("cancelled projection"),
        "current disk state"
    );
    supervisor.close(&db).expect("close actor");
}

/// Sync tries the page again until the file closes, and sets no copy beside it.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_pulled_page_waits_for_a_file_a_program_has_open_to_write() {
    const OLD: &str = "before the pull";
    let (scratch, db) = accepted("work.md", &[OLD, "native accepted text"]);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 3).expect("actor").actor;
    let file = scratch.path().join("work.md");
    std::fs::write(&file, OLD).expect("old text");
    let writer = std::fs::OpenOptions::new()
        .write(true)
        .open(&file)
        .expect("writer");
    let page = || {
        actor.materialize_relay_page(
            "workspace".into(),
            scratch.path().into(),
            vec![change("main", "work.md", "write")],
            Arc::new(()),
            4,
            CancellationToken::new(),
        )
    };
    for _ in 0..2 {
        page().await.expect_err("the file is open");
        let copies: Vec<_> = std::fs::read_dir(scratch.path())
            .expect("list")
            .map(|entry| {
                entry
                    .expect("entry")
                    .file_name()
                    .into_string()
                    .expect("name")
            })
            .filter(|name| name.contains(".conflict"))
            .collect();
        assert_eq!(copies, Vec::<String>::new());
        assert_eq!(std::fs::read_to_string(&file).expect("kept"), OLD);
    }
    drop(writer);
    page().await.expect("the file closed");
    assert_eq!(
        std::fs::read_to_string(&file).expect("written"),
        "native accepted text"
    );
    supervisor.close(&db).expect("close actor");
}
