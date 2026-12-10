use dohc_engine_domain::{
    CompareTextFileVersions, ComparisonStatus, ConflictChoice, ConflictContentKind, ConflictStatus,
    CreateNamedVersion, DomainError, MergeTextFileFromVersion, MergeTextFileResult, NoFaults,
    ResolveConflictKind, ResolveTextConflict, VersionedTextStore, WriteBinaryFile, WriteText,
    binary_delete_job_id, write_binary_file_in_tx,
};
use dohc_engine_storage::{
    EngineStore, MaterializationOperation, Preimage, hex_sha256, put_binary_blob,
};
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-binary-merge";
const NO_FAULTS: NoFaults = NoFaults;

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

fn write_binary(
    store: &mut EngineStore,
    version_id: &str,
    path: &str,
    bytes: &[u8],
    object_id: &str,
    moment_id: &str,
) -> String {
    let sha256 = hex_sha256(bytes);
    store
        .write_with(&NO_FAULTS, |tx| {
            let stored = put_binary_blob(tx, bytes)?;
            write_binary_file_in_tx(
                tx,
                &WriteBinaryFile {
                    workspace_id: WS.to_owned(),
                    version_id: version_id.to_owned(),
                    object_id: object_id.to_owned(),
                    path: path.to_owned(),
                    binary_sha256: stored,
                    moment_id: moment_id.to_owned(),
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
        .expect("write binary head");
    sha256
}

fn write_text(store: &mut EngineStore, version_id: &str, path: &str, text: &str, moment: &str) {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: WS.to_owned(),
                version_id: version_id.to_owned(),
                object_id: format!("object-{moment}"),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: moment.to_owned(),
                metadata_origin: "user".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 100,
                request_id: None,
            },
            &NO_FAULTS,
        )
        .expect("write text head");
}

fn merge_input(path: &str, moment: &str, conflict: &str, object: &str) -> MergeTextFileFromVersion {
    MergeTextFileFromVersion {
        workspace_id: WS.to_owned(),
        target_version_id: "main".to_owned(),
        source_version_id: "feat".to_owned(),
        path: path.to_owned(),
        object_id: object.to_owned(),
        moment_id: moment.to_owned(),
        request_id: None,
        conflict_id: conflict.to_owned(),
        metadata_origin: "api".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 500,
    }
}

fn resolve(id: &str, kind: ResolveConflictKind, suffix: &str) -> ResolveTextConflict {
    ResolveTextConflict {
        workspace_id: WS.to_owned(),
        conflict_id: id.to_owned(),
        resolution: kind,
        object_id: format!("resolved-object-{suffix}"),
        write_moment_id: format!("resolve-write-{suffix}"),
        delete_moment_id: format!("resolve-delete-{suffix}"),
        metadata_origin: "api".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 900,
        request_id: None,
        // This caller builds no wire answer, so nothing bounds the row here.
        conflict_answer_budget_bytes: usize::MAX,
    }
}

fn moment_count(store: &EngineStore) -> i64 {
    store
        .read_with(|conn| conn.query_row("SELECT COUNT(*) FROM moments", [], |row| row.get(0)))
        .expect("moment count")
}

fn binary_head_sha(store: &EngineStore, version_id: &str, path: &str) -> String {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT binary_sha256 FROM snapshots WHERE workspace_id = ?1 \
                 AND version_id = ?2 AND path = ?3",
                rusqlite::params![WS, version_id, path],
                |row| row.get(0),
            )
        })
        .expect("binary head")
}

#[test]
fn differing_bytes_open_a_conflict_resolvable_by_side() {
    let (_scratch, mut store) = open();
    write_binary(
        &mut store,
        "main",
        "logo.png",
        b"\x89PNG\x00\x01",
        "obj-logo",
        "m-1",
    );
    fork(&mut store);
    let main_bytes = b"\x89PNG\xaa";
    let main_sha = write_binary(
        &mut store,
        "main",
        "logo.png",
        main_bytes,
        "obj-main-2",
        "m-2",
    );
    let feat_bytes = b"\x89PNG\xbb\xbb";
    let feat_sha = write_binary(
        &mut store,
        "feat",
        "logo.png",
        feat_bytes,
        "obj-feat-1",
        "f-1",
    );

    let result = VersionedTextStore::new(&mut store)
        .merge_text_file_from_version_with(
            &merge_input("logo.png", "merge-1", "conflict-1", "obj-merge-1"),
            &NO_FAULTS,
            |_, _| Ok(()),
        )
        .expect("differing bytes merge");
    let conflict = match result {
        MergeTextFileResult::Conflict {
            conflict,
            comparison,
            ..
        } => {
            assert_eq!(comparison.status, ComparisonStatus::Diverged);
            *conflict
        }
        other => panic!("expected a binary conflict, got {other:?}"),
    };
    assert_eq!(conflict.current.content_kind, ConflictContentKind::Binary);
    assert_eq!(
        conflict.current.binary_sha256.as_deref(),
        Some(main_sha.as_str())
    );
    assert_eq!(
        conflict.current.binary_byte_length,
        Some(main_bytes.len() as i64)
    );
    // The recorded current side carries head identity, so a head that lands at
    // this path later cannot pass the exact-head gate on resolve.
    assert_eq!(
        conflict.current.binary_latest_moment_id.as_deref(),
        Some("m-2")
    );
    assert_eq!(
        conflict.incoming.binary_sha256.as_deref(),
        Some(feat_sha.as_str())
    );
    assert_eq!(
        conflict.incoming.binary_byte_length,
        Some(feat_bytes.len() as i64)
    );

    let before = moment_count(&store);
    let kept = VersionedTextStore::new(&mut store)
        .resolve_text_conflict_with(
            &resolve("conflict-1", ResolveConflictKind::KeepCurrent, "keep"),
            &NO_FAULTS,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .expect("keep the current binary side");
    assert_eq!(kept.conflict.status, ConflictStatus::Resolved);
    assert_eq!(kept.conflict.chosen_from, ConflictChoice::Current);
    assert!(kept.write.is_none() && kept.delete.is_none() && kept.binary_write.is_none());
    assert_eq!(moment_count(&store), before);
    assert_eq!(binary_head_sha(&store, "main", "logo.png"), main_sha);

    let comparison_after_keeping_current = VersionedTextStore::new(&mut store)
        .compare_text_file_versions(&CompareTextFileVersions {
            workspace_id: WS.to_owned(),
            target_version_id: "main".to_owned(),
            source_version_id: "feat".to_owned(),
            path: "logo.png".to_owned(),
        })
        .expect("compare after keeping current");
    assert_eq!(
        comparison_after_keeping_current
            .base
            .unwrap()
            .snapshot
            .blob_sha256,
        feat_sha
    );
    let feat_sha = write_binary(
        &mut store,
        "feat",
        "logo.png",
        b"\x89PNG\xcc\xcc\xcc",
        "obj-feat-2",
        "f-2",
    );
    let reopened = VersionedTextStore::new(&mut store)
        .merge_text_file_from_version_with(
            &merge_input("logo.png", "merge-2", "conflict-2", "obj-merge-2"),
            &NO_FAULTS,
            |_, _| Ok(()),
        )
        .expect("second merge reopens the conflict");
    assert!(matches!(reopened, MergeTextFileResult::Conflict { .. }));
    let applied = VersionedTextStore::new(&mut store)
        .resolve_text_conflict_with(
            &resolve("conflict-2", ResolveConflictKind::ApplyIncoming, "apply"),
            &NO_FAULTS,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .expect("apply the incoming binary side");
    assert_eq!(applied.conflict.chosen_from, ConflictChoice::Incoming);
    let binary_write = applied
        .binary_write
        .expect("an applied binary side reports the head it wrote");
    assert_eq!(binary_write.binary_sha256, feat_sha);
    assert_eq!(binary_write.path, "logo.png");
    assert_eq!(binary_write.moment_id, "resolve-write-apply");
    assert!(
        applied.write.is_none(),
        "binary bytes never ride in a text write result"
    );
    assert_eq!(binary_head_sha(&store, "main", "logo.png"), feat_sha);
}

#[test]
fn applying_an_absent_incoming_side_removes_the_binary_head_and_its_file() {
    let (_scratch, mut store) = open();
    // Seed a second file so the fork carries durable fork-base snapshots.
    write_text(&mut store, "main", "seed.md", "seed", "seed-moment");
    let bytes = b"\x89PNG\xaa\xaa";
    let sha = write_binary(&mut store, "main", "logo.png", bytes, "obj-logo", "m-1");
    fork(&mut store);
    VersionedTextStore::new(&mut store)
        .delete_text_file(
            &dohc_engine_domain::DeleteTextFile {
                workspace_id: WS.to_owned(),
                version_id: "feat".to_owned(),
                path: "logo.png".to_owned(),
                moment_id: "feat-delete".to_owned(),
                request_id: None,
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 200,
            },
            &NO_FAULTS,
        )
        .expect("the source removes the binary asset");

    let result = VersionedTextStore::new(&mut store)
        .merge_text_file_from_version_with(
            &merge_input("logo.png", "merge-1", "conflict-1", "obj-merge-1"),
            &NO_FAULTS,
            |_, _| Ok(()),
        )
        .expect("a removed binary asset merges into a conflict");
    let conflict = match result {
        MergeTextFileResult::Conflict { conflict, .. } => *conflict,
        other => panic!("expected a binary conflict, got {other:?}"),
    };
    assert_eq!(conflict.current.content_kind, ConflictContentKind::Binary);
    assert!(!conflict.incoming.is_present(), "the source removed it");

    let resolved = VersionedTextStore::new(&mut store)
        .resolve_text_conflict_with(
            &resolve("conflict-1", ResolveConflictKind::ApplyIncoming, "removal"),
            &NO_FAULTS,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .expect("apply the removal");
    let delete = resolved.delete.expect("the binary head is removed");
    assert_eq!(delete.moment.before_content_kind, "binary");
    assert!(resolved.write.is_none() && resolved.binary_write.is_none());
    assert!(
        head_is_absent(&store, "main", "logo.png"),
        "the target head must be gone"
    );

    let job = store
        .load_materialization_job(&binary_delete_job_id("resolve-delete-removal"))
        .expect("load the removal job")
        .expect("main is active, so the file must leave the folder");
    assert_eq!(job.operation, MaterializationOperation::Delete);
    assert_eq!(job.target_path, "logo.png");
    assert_eq!(job.content_sha256, sha);
    assert_eq!(job.preimage, Preimage::Present(sha.clone()));
}

fn head_is_absent(store: &EngineStore, version_id: &str, path: &str) -> bool {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM snapshots WHERE workspace_id = ?1 \
                 AND version_id = ?2 AND path = ?3",
                rusqlite::params![WS, version_id, path],
                |row| row.get::<_, i64>(0),
            )
        })
        .expect("head count")
        == 0
}
