use std::sync::atomic::{AtomicU64, Ordering};

use dohc_engine_domain::{
    CompareTextFileVersions, CreateNamedVersion, DeleteTextFile, DomainError, FileResolution,
    FileResolveTarget, MergeTextFileFromVersion, MergeTextFileResult, MergeUnchangedReason,
    NoFaults, RenameTextFile, ResolveConflictKind, ResolveTextConflict, VersionedTextStore,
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
    fork_as(store, "feat");
}

fn fork_as(store: &mut EngineStore, version: &str) {
    VersionedTextStore::new(store)
        .create_named_version(
            &CreateNamedVersion {
                workspace_id: WS.to_owned(),
                new_version_id: version.to_owned(),
                name: version.to_owned(),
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

fn merge(store: &mut EngineStore, from: &str, into: &str, path: &str) -> MergeTextFileResult {
    let mut input = merge_request(path);
    input.source_version_id = from.to_owned();
    input.target_version_id = into.to_owned();
    merge_with(store, &input)
}

fn delete(store: &mut EngineStore, version: &str, path: &str) {
    VersionedTextStore::new(store)
        .delete_text_file(
            &DeleteTextFile {
                workspace_id: WS.to_owned(),
                version_id: version.to_owned(),
                path: path.to_owned(),
                moment_id: id("delete"),
                request_id: None,
                metadata_origin: "user".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 200,
            },
            &NO_FAULTS,
        )
        .expect("delete");
}

fn rename(store: &mut EngineStore, version: &str, from: &str, to: &str) {
    VersionedTextStore::new(store)
        .rename_text_file(
            &RenameTextFile {
                workspace_id: WS.to_owned(),
                version_id: version.to_owned(),
                from_path: from.to_owned(),
                to_path: to.to_owned(),
                moment_id: id("rename"),
                request_id: None,
                metadata_origin: "user".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 200,
            },
            &NO_FAULTS,
        )
        .expect("rename");
}

/// The id of the file at `path`, or where the file with that id is.
fn at(store: &mut EngineStore, version: &str, path: &str) -> Option<String> {
    match resolve_one(store, version, FileResolveTarget::Path(path.to_owned())) {
        FileResolution::Found { object_id, .. } => Some(object_id),
        _ => None,
    }
}

fn path_of(store: &mut EngineStore, version: &str, object_id: &str) -> Option<String> {
    match resolve_one(
        store,
        version,
        FileResolveTarget::ObjectId(object_id.to_owned()),
    ) {
        FileResolution::Found { path, .. } => Some(path),
        _ => None,
    }
}

fn resolve_one(
    store: &mut EngineStore,
    version: &str,
    target: FileResolveTarget,
) -> FileResolution {
    VersionedTextStore::new(store)
        .resolve_files(WS, Some(version), &[target])
        .expect("resolve")
        .1
        .remove(0)
}

#[test]
fn undo_in_both_directions_restores_the_earliest_reverted_base() {
    let (_scratch, mut store) = open();
    let path = "plan.md";
    put(&mut store, "main", path, "original");
    fork(&mut store);
    put(&mut store, "main", path, "parent edit");
    put(&mut store, "feat", path, "named edit");
    let conflict = conflict_id(&merge(&mut store, "feat", "main", path));
    resolve(
        &mut store,
        &conflict,
        ResolveConflictKind::ApplyMerged {
            text: "combined".into(),
        },
    );
    assert_eq!(outcome(&update(&mut store, path)), "write");

    // Undo only the update. Both tips now agree with the update's prior base.
    put(&mut store, "feat", path, "named edit");
    put(&mut store, "main", path, "named edit");
    let page = VersionedTextStore::new(&mut store)
        .compare_version_files_page_with_drift(WS, "feat", "main", None, 10, true)
        .expect("list with drift");
    assert!(page.entries.is_empty());

    // Undo the first merge too. Each tip now matches its own pre-merge state.
    put(&mut store, "main", path, "parent edit");
    let comparison = VersionedTextStore::new(&mut store)
        .compare_text_file_versions(&CompareTextFileVersions {
            workspace_id: WS.into(),
            target_version_id: "feat".into(),
            source_version_id: "main".into(),
            path: path.into(),
        })
        .expect("compare");
    assert_eq!(
        comparison.base.expect("fork base").snapshot.text,
        "original"
    );
}

#[test]
fn a_new_file_keeps_its_identity_through_merges_updates_and_later_versions() {
    let (_scratch, mut store) = open();
    fork(&mut store);
    put(&mut store, "feat", "seats.md", "two");
    let seats = at(&mut store, "feat", "seats.md").expect("seats");
    put(&mut store, "main", "bags.md", "one");
    let bags = at(&mut store, "main", "bags.md").expect("bags");

    assert_eq!(
        outcome(&merge(&mut store, "feat", "main", "seats.md")),
        "write"
    );
    assert_eq!(
        outcome(&merge(&mut store, "main", "feat", "bags.md")),
        "write"
    );
    for version in ["main", "feat"] {
        assert_eq!(at(&mut store, version, "seats.md").as_ref(), Some(&seats));
        assert_eq!(at(&mut store, version, "bags.md").as_ref(), Some(&bags));
    }

    // Edits that come back the other way, and a version made afterwards, are still that file.
    put(&mut store, "main", "seats.md", "three");
    assert_eq!(
        outcome(&merge(&mut store, "main", "feat", "seats.md")),
        "write"
    );
    fork_as(&mut store, "later");
    for version in ["main", "feat", "later"] {
        assert_eq!(at(&mut store, version, "seats.md").as_ref(), Some(&seats));
    }
}

#[test]
fn a_file_renamed_on_one_side_stays_that_file_and_never_becomes_another() {
    let (_scratch, mut store) = open();
    put(&mut store, "main", "old.md", "plan");
    let plan = at(&mut store, "main", "old.md").expect("plan");
    fork(&mut store);
    rename(&mut store, "feat", "old.md", "a-new.md");
    // The merge removes the old name first, so the file can take the new one.
    assert_eq!(
        outcome(&merge(&mut store, "feat", "main", "old.md")),
        "delete"
    );
    assert_eq!(
        outcome(&merge(&mut store, "feat", "main", "a-new.md")),
        "write"
    );
    assert_eq!(
        path_of(&mut store, "main", &plan).as_deref(),
        Some("a-new.md")
    );

    // Main still holds the file under its old name, so the new name is a file of its own there.
    fork_as(&mut store, "second");
    rename(&mut store, "second", "a-new.md", "b-new.md");
    assert_eq!(
        outcome(&merge(&mut store, "second", "main", "b-new.md")),
        "write"
    );
    assert_eq!(
        path_of(&mut store, "main", &plan).as_deref(),
        Some("a-new.md")
    );
    assert_ne!(at(&mut store, "main", "b-new.md"), Some(plan));
}

#[test]
fn two_files_at_one_path_never_share_an_identity() {
    let (_scratch, mut store) = open();
    fork(&mut store);
    put(&mut store, "feat", "plan.md", "trip");
    let trip = at(&mut store, "feat", "plan.md").expect("trip");
    merge(&mut store, "feat", "main", "plan.md");
    rename(&mut store, "main", "plan.md", "trip.md");

    // Another version brings its own plan to the path the first one left.
    fork_as(&mut store, "second");
    put(&mut store, "second", "plan.md", "budget");
    let budget = at(&mut store, "second", "plan.md").expect("budget");
    merge(&mut store, "second", "main", "plan.md");
    assert_eq!(at(&mut store, "main", "plan.md"), Some(budget));
    assert_eq!(
        path_of(&mut store, "main", &trip).as_deref(),
        Some("trip.md")
    );

    // Deleted and made again in a version, then refused on Main: Main keeps its file, not the new one.
    put(&mut store, "main", "trip.md", "trip, edited");
    fork_as(&mut store, "third");
    put(&mut store, "main", "trip.md", "trip, edited on main");
    delete(&mut store, "third", "trip.md");
    put(&mut store, "third", "trip.md", "other");
    let other = at(&mut store, "third", "trip.md").expect("other");
    assert_ne!(other, trip);
    let conflict = conflict_id(&merge(&mut store, "third", "main", "trip.md"));
    resolve(&mut store, &conflict, ResolveConflictKind::KeepCurrent);
    assert_eq!(at(&mut store, "main", "trip.md"), Some(trip));
    assert_eq!(path_of(&mut store, "main", &other), None);
}
