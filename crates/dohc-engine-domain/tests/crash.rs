//! Crash-injection traces at the version-create and restore transaction
//! boundaries. Durability is proven by reopening, never by trusting an
//! in-process flag. The named storage fault points
//! (`storage.before-persist`, `storage.after-commit-before-ack`) are the same
//! seam the storage crate pins; the versioning compound commits ride it via
//! `EngineStore::write_with`.

use dohc_engine_domain::{CreateNamedVersion, NoFaults, VersionedTextStore, WriteText};
use dohc_engine_storage::{EngineStore, FaultPoint};
use dohc_engine_testkit::{ScratchDir, ScriptedFaults, engine_db_path};

const NO_FAULTS: NoFaults = NoFaults;
const WS: &str = "ws-1";

fn seed_main_with_file(db: &std::path::Path) {
    let mut store = EngineStore::open(db, 1).expect("open");
    let mut vt = VersionedTextStore::new(&mut store);
    vt.ensure_main_version(WS, "main", 1, &NO_FAULTS)
        .expect("main");
    vt.write_text(
        &WriteText {
            workspace_id: WS.to_owned(),
            version_id: "main".to_owned(),
            object_id: "o1".to_owned(),
            path: "a.md".to_owned(),
            text: "base".to_owned(),
            moment_id: "m1".to_owned(),
            metadata_origin: "user".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 10,
            request_id: None,
        },
        &NO_FAULTS,
    )
    .expect("seed write");
}

fn fork_input(request_id: Option<&str>) -> CreateNamedVersion {
    CreateNamedVersion {
        workspace_id: WS.to_owned(),
        new_version_id: "feat".to_owned(),
        name: "feature".to_owned(),
        from_version_id: "main".to_owned(),
        now_ms: 20,
        request_id: request_id.map(str::to_owned),
    }
}

#[test]
fn version_create_crash_before_persist_rolls_back() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    seed_main_with_file(&db);

    {
        let mut store = EngineStore::open(&db, 2).expect("reopen");
        let mut vt = VersionedTextStore::new(&mut store);
        let faults = ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist);
        let err = vt
            .create_named_version(&fork_input(Some("req-fork")), faults.as_ref())
            .expect_err("crash before persist");
        assert_eq!(err.code(), "persist-failed");
    }

    let mut store = EngineStore::open(&db, 3).expect("reopen after crash");
    let mut vt = VersionedTextStore::new(&mut store);
    assert!(
        vt.list_versions(WS)
            .expect("versions")
            .iter()
            .all(|v| v.version_id != "feat"),
        "rolled-back fork must not survive"
    );
    let fork = vt
        .create_named_version(&fork_input(Some("req-fork")), &NO_FAULTS)
        .expect("retry applies");
    assert_eq!(fork.version_id, "feat");
    assert_eq!(
        vt.read_text(WS, "feat", "a.md").unwrap().unwrap().text,
        "base"
    );
}

#[test]
fn version_create_crash_after_commit_is_exactly_once() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    seed_main_with_file(&db);

    {
        let mut store = EngineStore::open(&db, 2).expect("reopen");
        let mut vt = VersionedTextStore::new(&mut store);
        let faults = ScriptedFaults::crash_at(FaultPoint::StorageAfterCommitBeforeAck);
        let err = vt
            .create_named_version(&fork_input(Some("req-fork")), faults.as_ref())
            .expect_err("crash after commit");
        assert_eq!(err.code(), "persist-failed");
    }

    let mut store = EngineStore::open(&db, 3).expect("reopen after crash");
    let mut vt = VersionedTextStore::new(&mut store);
    let versions = vt.list_versions(WS).expect("versions");
    assert_eq!(
        versions.iter().filter(|v| v.version_id == "feat").count(),
        1
    );

    let replayed = vt
        .create_named_version(&fork_input(Some("req-fork")), &NO_FAULTS)
        .expect("retry replays");
    assert_eq!(replayed.version_id, "feat");
    let versions = vt.list_versions(WS).expect("versions");
    assert_eq!(
        versions.iter().filter(|v| v.version_id == "feat").count(),
        1,
        "exactly-once: retry must not fork twice"
    );
}
