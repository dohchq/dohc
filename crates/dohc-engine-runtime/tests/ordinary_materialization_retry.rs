use dohc_engine_domain::{DeleteTextFile, VersionedTextStore, WriteText};
use dohc_engine_runtime::{CancellationToken, NoFaults, WorkspaceSupervisor};
use dohc_engine_storage::EngineStore;
use dohc_engine_sync::MomentMaterializationChange;
use dohc_engine_testkit::{ScratchDir, engine_db_path, try_make_dir_alias};
use std::sync::Arc;

fn write(text: &str, moment: &str, now_ms: i64) -> WriteText {
    WriteText {
        workspace_id: "workspace".into(),
        version_id: "main".into(),
        object_id: "object".into(),
        path: "file.md".into(),
        text: text.into(),
        moment_id: moment.into(),
        metadata_origin: "sync".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
    }
}

fn write_at(path: &str, object: &str, text: &str, moment: &str, now_ms: i64) -> WriteText {
    WriteText {
        path: path.into(),
        object_id: object.into(),
        ..write(text, moment, now_ms)
    }
}

fn delete_at(path: &str, moment: &str, now_ms: i64) -> DeleteTextFile {
    DeleteTextFile {
        workspace_id: "workspace".into(),
        version_id: "main".into(),
        path: path.into(),
        moment_id: moment.into(),
        request_id: None,
        metadata_origin: "sync".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
    }
}

fn change(path: &str, operation: &'static str) -> MomentMaterializationChange {
    MomentMaterializationChange {
        version_id: "main".into(),
        path: path.into(),
        operation,
        content_kind: "text",
    }
}

/// A link to a folder at a path with no head is not a folder of the
/// workspace: the page refuses it rather than counting the delete as done.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_delete_at_a_link_to_a_folder_is_refused() {
    let scratch = ScratchDir::new().unwrap();
    let elsewhere = ScratchDir::new().unwrap();
    std::fs::write(elsewhere.path().join("outside.md"), "outside").unwrap();
    let db = engine_db_path(&scratch).unwrap();
    {
        let mut store = EngineStore::open(&db, 1).unwrap();
        let mut domain = VersionedTextStore::new(&mut store);
        domain
            .ensure_main_version("workspace", "main", 0, &NoFaults)
            .unwrap();
        domain
            .write_text(&write_at("x.md", "o-x", "x", "m1", 1), &NoFaults)
            .unwrap();
        domain
            .delete_text_file(&delete_at("x.md", "m2", 2), &NoFaults)
            .unwrap();
        domain
            .set_active_version("workspace", "main", &NoFaults)
            .unwrap();
    }
    assert!(
        try_make_dir_alias(elsewhere.path(), &scratch.path().join("x.md")).unwrap(),
        "host must create the folder link; this regression cannot skip"
    );
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 3).unwrap().actor;
    let refused = actor
        .materialize_relay_page(
            "workspace".into(),
            scratch.path().to_path_buf(),
            vec![change("x.md", "delete")],
            Arc::new(()),
            4,
            CancellationToken::new(),
        )
        .await;
    assert!(refused.is_err(), "{refused:?}");
    assert_eq!(
        std::fs::read_to_string(elsewhere.path().join("outside.md")).unwrap(),
        "outside"
    );
    supervisor.close(&db).unwrap();
    #[cfg(windows)]
    std::fs::remove_dir(scratch.path().join("x.md")).unwrap();
    #[cfg(not(windows))]
    std::fs::remove_file(scratch.path().join("x.md")).unwrap();
}
