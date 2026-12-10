use std::sync::atomic::{AtomicU64, Ordering};

use dohc_engine_domain::{
    CreateNamedVersion, DeleteTextFile, DomainError, MergeTextFileFromVersion, MergeTextFileResult,
    MergeUnchangedReason, NoFaults, ResolveConflictKind, ResolveTextConflict, VersionedTextStore,
    WriteBinaryFile, WriteText, write_binary_file_in_tx,
};
use dohc_engine_storage::{EngineStore, hex_sha256, put_binary_blob};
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

fn put_binary(store: &mut EngineStore, version: &str, path: &str, bytes: &[u8]) -> String {
    store
        .write_with(&NO_FAULTS, |tx| {
            let stored = put_binary_blob(tx, bytes)?;
            write_binary_file_in_tx(
                tx,
                &WriteBinaryFile {
                    workspace_id: WS.to_owned(),
                    version_id: version.to_owned(),
                    object_id: id("object"),
                    path: path.to_owned(),
                    binary_sha256: stored,
                    moment_id: id("binary"),
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    materialize: None,
                    now_ms: 120,
                },
            )?;
            Ok::<_, DomainError>(())
        })
        .expect("write binary");
    hex_sha256(bytes)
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

fn merge(store: &mut EngineStore, path: &str) -> MergeTextFileResult {
    merge_with(store, &merge_request(path))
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

fn main_text(store: &mut EngineStore, path: &str) -> Option<String> {
    VersionedTextStore::new(store)
        .read_text(WS, "main", path)
        .expect("read main")
        .map(|snapshot| snapshot.text)
}

fn main_binary(store: &EngineStore, path: &str) -> Option<String> {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT s.binary_sha256 FROM path_aliases a JOIN snapshots s \
                 USING (workspace_id, version_id, object_id, path) \
                 WHERE a.workspace_id = ?1 AND a.version_id = 'main' AND a.path = ?2",
                rusqlite::params![WS, path],
                |row| row.get(0),
            )
        })
        .expect("read main bytes")
}

fn open_conflicts(store: &mut EngineStore) -> usize {
    VersionedTextStore::new(store)
        .list_text_conflicts_page(WS, Some("open"), None)
        .expect("list conflicts")
        .len()
}

const LINES: &str = "1\n2\n3\n4\n5";

/// (c) A resolved conflict counts as merged whichever side it kept. The
/// version's next change is on line 5, which no resolution touched, so it
/// merges cleanly and keeps line 1 as resolved.
#[test]
fn a_resolved_conflict_is_not_asked_again() {
    let (_scratch, mut store) = open();
    // Applying the version's side leaves Main equal to it, so the repeat
    // merge finds nothing to do before it consults the base at all.
    let cases = [
        (
            "keep.md",
            ResolveConflictKind::KeepCurrent,
            "main",
            "source unchanged",
        ),
        (
            "apply.md",
            ResolveConflictKind::ApplyIncoming,
            "feat",
            "already same",
        ),
        (
            "merged.md",
            ResolveConflictKind::ApplyMerged {
                text: "both\n2\n3\n4\n5".to_owned(),
            },
            "both",
            "source unchanged",
        ),
    ];
    for (path, ..) in &cases {
        put(&mut store, "main", path, LINES);
    }
    fork(&mut store);
    for (path, resolution, first_line, repeat) in cases {
        put(&mut store, "main", path, "main\n2\n3\n4\n5");
        put(&mut store, "feat", path, "feat\n2\n3\n4\n5");
        let conflict = conflict_id(&merge(&mut store, path));
        resolve(&mut store, &conflict, resolution);

        assert_eq!(
            outcome(&merge(&mut store, path)),
            repeat,
            "{path}: the resolved change is not asked about again"
        );
        put(&mut store, "feat", path, "feat\n2\n3\n4\nfive");
        assert_eq!(outcome(&merge(&mut store, path)), "write", "{path}");
        assert_eq!(
            main_text(&mut store, path),
            Some(format!("{first_line}\n2\n3\n4\nfive")),
            "{path}"
        );
    }
    assert_eq!(open_conflicts(&mut store), 0);
}

#[test]
fn binary_merges_compare_against_the_last_merged_bytes() {
    let (_scratch, mut store) = open();
    put_binary(&mut store, "main", "take.png", b"\x89PNG-base");
    put_binary(&mut store, "main", "conflict.png", b"\x89PNG-base");
    fork(&mut store);

    let taken = put_binary(&mut store, "feat", "take.png", b"\x89PNG-feat");
    assert_eq!(outcome(&merge(&mut store, "take.png")), "binary write");
    assert_eq!(main_binary(&store, "take.png"), Some(taken));
    let main_bytes = put_binary(&mut store, "main", "take.png", b"\x89PNG-main");
    assert_eq!(outcome(&merge(&mut store, "take.png")), "source unchanged");
    assert_eq!(main_binary(&store, "take.png"), Some(main_bytes));

    let kept = put_binary(&mut store, "main", "conflict.png", b"\x89PNG-main");
    put_binary(&mut store, "feat", "conflict.png", b"\x89PNG-feat");
    let conflict = conflict_id(&merge(&mut store, "conflict.png"));
    resolve(&mut store, &conflict, ResolveConflictKind::KeepCurrent);
    assert_eq!(
        outcome(&merge(&mut store, "conflict.png")),
        "source unchanged"
    );
    assert_eq!(main_binary(&store, "conflict.png"), Some(kept));

    put_binary(&mut store, "feat", "conflict.png", b"\x89PNG-feat-2");
    assert_eq!(outcome(&merge(&mut store, "conflict.png")), "conflict");
}

fn update(store: &mut EngineStore, path: &str) -> MergeTextFileResult {
    let mut input = merge_request(path);
    input.source_version_id = "main".to_owned();
    input.target_version_id = "feat".to_owned();
    merge_with(store, &input)
}

fn feat_text(store: &mut EngineStore, path: &str) -> Option<String> {
    VersionedTextStore::new(store)
        .read_text(WS, "feat", path)
        .expect("read feat")
        .map(|snapshot| snapshot.text)
}

#[test]
fn agreed_deletion_advances_merge_base_when_base_drift_is_included() {
    let (_scratch, mut store) = open();
    put(&mut store, "main", "gone.md", "A");
    fork(&mut store);
    for version in ["main", "feat"] {
        VersionedTextStore::new(&mut store)
            .delete_text_file(
                &DeleteTextFile {
                    workspace_id: WS.to_owned(),
                    version_id: version.to_owned(),
                    path: "gone.md".to_owned(),
                    moment_id: id("del"),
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
    let plain = VersionedTextStore::new(&mut store)
        .compare_version_files_page_with_drift(WS, "feat", "main", None, 50, false)
        .expect("plain compare");
    assert!(plain.entries.is_empty());
    let drifted = VersionedTextStore::new(&mut store)
        .compare_version_files_page_with_drift(WS, "feat", "main", None, 50, true)
        .expect("drift compare");
    assert_eq!(
        drifted
            .entries
            .iter()
            .map(|e| e.path.as_str())
            .collect::<Vec<_>>(),
        vec!["gone.md"]
    );
    assert_eq!(outcome(&merge(&mut store, "gone.md")), "already same");
    put(&mut store, "main", "gone.md", "recreated");
    assert_eq!(outcome(&update(&mut store, "gone.md")), "write");
    assert_eq!(
        feat_text(&mut store, "gone.md").as_deref(),
        Some("recreated")
    );
    assert_eq!(open_conflicts(&mut store), 0);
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
