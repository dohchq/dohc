use std::sync::atomic::{AtomicU64, Ordering};

use dohc_engine_domain::{
    CreateNamedVersion, DomainError, MergeTextFileFromVersion, MergeTextFileResult,
    MergeUnchangedReason, NoFaults, ResolveConflictKind, ResolveTextConflict, VersionedTextStore,
    WriteText,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-merge-bases";
const NO_FAULTS: NoFaults = NoFaults;

fn id(prefix: &str) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    format!("{prefix}-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

fn open() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = EngineStore::open(&db, 1).expect("open");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, "main", 1, &NO_FAULTS)
        .expect("main");
    (scratch, store)
}

fn fork(store: &mut EngineStore) {
    VersionedTextStore::new(store)
        .create_named_version(
            &CreateNamedVersion {
                workspace_id: WS.to_owned(),
                new_version_id: "feat".to_owned(),
                name: "feature".to_owned(),
                from_version_id: "main".to_owned(),
                now_ms: 50,
                request_id: None,
            },
            &NO_FAULTS,
        )
        .expect("fork");
}

fn put(store: &mut EngineStore, version: &str, path: &str, text: &str) {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: WS.to_owned(),
                version_id: version.to_owned(),
                object_id: id("object"),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: id("write"),
                metadata_origin: "user".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 100,
                request_id: None,
            },
            &NO_FAULTS,
        )
        .expect("write text");
}

fn merge_request(path: &str) -> MergeTextFileFromVersion {
    MergeTextFileFromVersion {
        workspace_id: WS.to_owned(),
        target_version_id: "main".to_owned(),
        source_version_id: "feat".to_owned(),
        path: path.to_owned(),
        object_id: id("merged-object"),
        moment_id: id("merge"),
        request_id: None,
        conflict_id: id("conflict"),
        metadata_origin: "user".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 500,
    }
}

fn merge_with(store: &mut EngineStore, input: &MergeTextFileFromVersion) -> MergeTextFileResult {
    VersionedTextStore::new(store)
        .merge_text_file_from_version_with(input, &NO_FAULTS, |_, _| Ok(()))
        .expect("merge")
}

fn outcome(result: &MergeTextFileResult) -> &'static str {
    match result {
        MergeTextFileResult::Write { .. } => "write",
        MergeTextFileResult::BinaryWrite { .. } => "binary write",
        MergeTextFileResult::Delete { .. } => "delete",
        MergeTextFileResult::Unchanged {
            reason: MergeUnchangedReason::AlreadySame,
            ..
        } => "already same",
        MergeTextFileResult::Unchanged {
            reason: MergeUnchangedReason::SourceUnchanged,
            ..
        } => "source unchanged",
        MergeTextFileResult::Conflict { .. } => "conflict",
    }
}

fn conflict_id(result: &MergeTextFileResult) -> String {
    match result {
        MergeTextFileResult::Conflict { conflict, .. } => conflict.conflict_id.clone(),
        other => panic!("expected a conflict, got {}", outcome(other)),
    }
}

fn resolve(store: &mut EngineStore, conflict_id: &str, resolution: ResolveConflictKind) {
    VersionedTextStore::new(store)
        .resolve_text_conflict_with(
            &ResolveTextConflict {
                workspace_id: WS.to_owned(),
                conflict_id: conflict_id.to_owned(),
                resolution,
                object_id: id("resolved-object"),
                write_moment_id: id("resolve-write"),
                delete_moment_id: id("resolve-delete"),
                metadata_origin: "user".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 900,
                request_id: None,
                conflict_answer_budget_bytes: usize::MAX,
            },
            None,
            &NO_FAULTS,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .expect("resolve");
}

fn update(store: &mut EngineStore, path: &str) -> MergeTextFileResult {
    let mut input = merge_request(path);
    input.source_version_id = "main".to_owned();
    input.target_version_id = "feat".to_owned();
    merge_with(store, &input)
}

#[test]
fn archiving_a_version_with_open_conflicts_is_refused_and_archived_cannot_write() {
    let (_scratch, mut store) = open();
    put(&mut store, "main", "x.md", "base");
    fork(&mut store);
    put(&mut store, "main", "x.md", "main-1");
    put(&mut store, "feat", "x.md", "feat-1");
    let cid = conflict_id(&update(&mut store, "x.md"));

    let err = VersionedTextStore::new(&mut store)
        .set_version_archived(WS, "feat", Some(999), &NO_FAULTS)
        .expect_err("version with open conflicts cannot be archived");
    assert!(matches!(
        err,
        DomainError::InvalidInput {
            reason: "version-has-open-conflicts"
        }
    ));

    resolve(&mut store, &cid, ResolveConflictKind::KeepCurrent);
    VersionedTextStore::new(&mut store)
        .set_version_archived(WS, "feat", Some(999), &NO_FAULTS)
        .expect("archive after resolve");

    let write_err = VersionedTextStore::new(&mut store)
        .write_text(
            &WriteText {
                workspace_id: WS.to_owned(),
                version_id: "feat".to_owned(),
                object_id: id("obj"),
                path: "x.md".to_owned(),
                text: "blocked".to_owned(),
                moment_id: id("m"),
                metadata_origin: "user".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 1000,
                request_id: None,
            },
            &NO_FAULTS,
        )
        .expect_err("write into archived version must fail");
    assert!(matches!(
        write_err,
        DomainError::InvalidInput {
            reason: "version-archived"
        }
    ));
    let active_err = VersionedTextStore::new(&mut store)
        .set_active_version(WS, "feat", &NO_FAULTS)
        .expect_err("activating archived version must fail");
    assert!(matches!(
        active_err,
        DomainError::InvalidInput {
            reason: "version-archived"
        }
    ));
    let fork_err = VersionedTextStore::new(&mut store)
        .create_named_version(
            &CreateNamedVersion {
                workspace_id: WS.to_owned(),
                new_version_id: "child".to_owned(),
                name: "child".to_owned(),
                from_version_id: "feat".to_owned(),
                now_ms: 1001,
                request_id: None,
            },
            &NO_FAULTS,
        )
        .expect_err("forking archived version must fail");
    assert!(matches!(
        fork_err,
        DomainError::InvalidInput {
            reason: "version-archived"
        }
    ));
}
