//! A file tracked past the capture cap keeps whole-file History, and nothing
//! else gets past the cap because of it.

use dohc_engine_domain::{
    CaptureIngestBinary, CaptureIngestBinaryResult, CaptureRetire, CreateNamedVersion, DomainError,
    DuplicateFile, ListMomentsQuery, MAX_CAPTURE_BINARY_FILE_BYTES, MergeTextFileFromVersion,
    MergeTextFileResult, MomentRecord, NoFaults, RenameTextFile, ResolveConflictKind,
    ResolveTextConflict, VersionedTextStore, WriteBinary, derive_capture_object_id,
    duplicate_file_in_tx, write_published_binary_in_tx,
};
use dohc_engine_storage::{
    EngineStore, FILE_PART_BYTES, StorageError, is_large_file, is_stored_in_parts, put_binary_blob,
};
use dohc_engine_testkit::{ScratchDir, engine_db_path, open_empty_store};

const WS: &str = "ws";
const PATH: &str = "film.mov";
const LARGE: usize = MAX_CAPTURE_BINARY_FILE_BYTES + FILE_PART_BYTES;

fn enabled_store() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().unwrap();
    let mut store = open_empty_store(&engine_db_path(&scratch).unwrap(), 1);
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, "main", 1, &NoFaults)
        .unwrap();
    store.enable_large_files(1).unwrap();
    (scratch, store)
}

/// Bytes no text reader accepts, whose parts all differ.
fn content(length: usize, edit: u8) -> Vec<u8> {
    let mut bytes = vec![0xff; length];
    for (at, part) in bytes.chunks_mut(FILE_PART_BYTES).enumerate() {
        part[0] = at as u8;
    }
    bytes[1] = edit;
    bytes
}

fn ingest(path: &str, bytes: &[u8], now_ms: i64) -> CaptureIngestBinary {
    CaptureIngestBinary {
        workspace_id: WS.into(),
        version_id: "main".into(),
        path: path.into(),
        bytes: bytes.to_vec(),
        metadata_origin: "capture-test".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
        claim_foreign_head: true,
        track_large: false,
    }
}

fn capture(
    store: &mut EngineStore,
    path: &str,
    bytes: &[u8],
    now_ms: i64,
) -> Result<CaptureIngestBinaryResult, DomainError> {
    VersionedTextStore::new(store).capture_ingest_binary(&ingest(path, bytes, now_ms), &NoFaults)
}

fn track(store: &mut EngineStore, bytes: &[u8]) -> CaptureIngestBinaryResult {
    track_in(store, "main", bytes)
}

fn track_in(store: &mut EngineStore, version: &str, bytes: &[u8]) -> CaptureIngestBinaryResult {
    let input = CaptureIngestBinary {
        version_id: version.into(),
        track_large: true,
        ..ingest(PATH, bytes, 10)
    };
    VersionedTextStore::new(store)
        .capture_ingest_binary(&input, &NoFaults)
        .unwrap()
}

fn retiring(path: &str, now_ms: i64) -> CaptureRetire {
    CaptureRetire {
        workspace_id: WS.into(),
        version_id: "main".into(),
        path: path.into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        now_ms,
        request_id: None,
        only_if_text_head: false,
        only_if_capture_origin: false,
        allow_ydoc_origin: true,
    }
}

fn delete(store: &mut EngineStore, path: &str, now_ms: i64) {
    let retired = VersionedTextStore::new(store)
        .capture_retire(&retiring(path, now_ms), &NoFaults)
        .unwrap();
    assert!(retired.retired.is_some());
}

fn fork(store: &mut EngineStore) {
    VersionedTextStore::new(store)
        .create_named_version(
            &CreateNamedVersion {
                workspace_id: WS.into(),
                new_version_id: "draft".into(),
                name: "Draft".into(),
                from_version_id: "main".into(),
                now_ms: 13,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
}

fn renaming(from: &str, to: &str, now_ms: i64) -> RenameTextFile {
    RenameTextFile {
        workspace_id: WS.into(),
        version_id: "main".into(),
        from_path: from.into(),
        to_path: to.into(),
        moment_id: "rename".into(),
        request_id: None,
        metadata_origin: "api".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
    }
}

fn rename(store: &mut EngineStore, from: &str, to: &str, now_ms: i64) {
    VersionedTextStore::new(store)
        .rename_text_file(&renaming(from, to, now_ms), &NoFaults)
        .unwrap();
}

fn merge(store: &mut EngineStore) -> Result<MergeTextFileResult, DomainError> {
    VersionedTextStore::new(store).merge_text_file_from_version_with(
        &MergeTextFileFromVersion {
            workspace_id: WS.into(),
            target_version_id: "main".into(),
            source_version_id: "draft".into(),
            path: PATH.into(),
            object_id: "object-merge".into(),
            moment_id: "merge".into(),
            request_id: None,
            conflict_id: "conflict".into(),
            metadata_origin: "merge".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 20,
        },
        &NoFaults,
        |_, _| Ok(()),
    )
}

fn apply_incoming(store: &mut EngineStore) -> Result<(), DomainError> {
    VersionedTextStore::new(store)
        .resolve_text_conflict_with(
            &ResolveTextConflict {
                workspace_id: WS.into(),
                conflict_id: "conflict".into(),
                resolution: ResolveConflictKind::ApplyIncoming,
                object_id: "object-resolved".into(),
                write_moment_id: "resolved".into(),
                delete_moment_id: "resolved-delete".into(),
                metadata_origin: "api".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 30,
                request_id: None,
                conflict_answer_budget_bytes: usize::MAX,
            },
            &NoFaults,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .map(|_| ())
}

fn duplicate(to: &str) -> DuplicateFile {
    DuplicateFile {
        workspace_id: WS.into(),
        version_id: "main".into(),
        from_path: PATH.into(),
        to_path: to.into(),
        operation_id: "dohc-operation:copy".into(),
        author_json: None,
        now_ms: 110,
    }
}

fn history(store: &mut EngineStore) -> Vec<MomentRecord> {
    VersionedTextStore::new(store)
        .list_moments(&ListMomentsQuery {
            workspace_id: WS.into(),
            version_id: Some("main".into()),
            object_id: None,
            limit: 100,
            before_moment_order: None,
        })
        .unwrap()
        .moments
}

fn writing(path: &str, bytes: &[u8], id: &str) -> WriteBinary {
    WriteBinary {
        workspace_id: WS.into(),
        version_id: "main".into(),
        object_id: format!("object-{id}"),
        path: path.into(),
        bytes: bytes.to_vec(),
        moment_id: format!("moment-{id}"),
        metadata_origin: "api".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 90,
        request_id: None,
    }
}

/// Put back what `path` held before `moment`, as History and undo do.
fn restore(store: &mut EngineStore, path: &str, moment: &str, bytes: &[u8], id: &str) -> String {
    let input = WriteBinary {
        metadata_origin: "restore".into(),
        ..writing(path, bytes, id)
    };
    store
        .write_with(&NoFaults, |tx| {
            write_published_binary_in_tx(tx, &input, None, Some(moment), true)
        })
        .unwrap();
    head(store, "main", path).0
}

/// The object at `path` and its bytes.
fn head(store: &mut EngineStore, version: &str, path: &str) -> (String, Vec<u8>) {
    let head = VersionedTextStore::new(store)
        .read_binary(WS, version, path)
        .unwrap()
        .unwrap();
    (head.object_id, head.bytes)
}

fn is_tracked(store: &EngineStore, object_id: &str) -> bool {
    store
        .read_with(|conn| is_large_file(conn, WS, object_id))
        .unwrap()
}

fn in_parts(store: &EngineStore, sha256: &str) -> bool {
    store
        .read_with(|conn| is_stored_in_parts(conn, sha256))
        .unwrap()
}

#[test]
fn capturing_an_unchanged_file_again_repairs_its_damaged_copy() {
    let (_scratch, mut store) = enabled_store();
    let bytes = content(LARGE, 1);
    let tracked = track(&mut store, &bytes);
    store
        .write_with(&NoFaults, |tx| {
            tx.execute("UPDATE file_parts SET bytes = X'00'", [])
                .map_err(StorageError::persist_public)
        })
        .unwrap();
    let again = capture(&mut store, PATH, &bytes, 20).unwrap();
    assert!(again.deduped);
    assert_eq!(again.moment_id, tracked.moment_id);
    assert_eq!(head(&mut store, "main", PATH).1, bytes);
}

#[test]
fn damage_that_cannot_be_repaired_does_not_refuse_an_unchanged_file() {
    let (_scratch, mut store) = enabled_store();
    let bytes = content(LARGE, 1);
    let tracked = track(&mut store, &bytes);
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE binary_blobs SET byte_length = byte_length + 1 WHERE LENGTH(bytes) = 0",
                [],
            )
            .map_err(StorageError::persist_public)
        })
        .unwrap();
    let again = capture(&mut store, PATH, &bytes, 20).unwrap();
    assert!(again.deduped);
    assert_eq!(again.moment_id, tracked.moment_id);
}

#[test]
fn a_tracked_file_keeps_every_version_and_only_new_parts() {
    let (_scratch, mut store) = enabled_store();
    let (first, second) = (content(LARGE, 1), content(LARGE, 2));
    let tracked = track(&mut store, &first);
    let edited = capture(&mut store, PATH, &second, 20).unwrap();
    assert_eq!(edited.object_id, tracked.object_id);
    assert!(in_parts(&store, &tracked.binary_sha256));
    assert_eq!(
        store.table_row_count("file_parts").unwrap(),
        (LARGE / FILE_PART_BYTES) as i64 + 1
    );

    let moments = history(&mut store);
    assert_eq!(moments[0].before_byte_length, Some(LARGE as i64));
    assert_eq!(moments[0].after_byte_length, Some(LARGE as i64));
    assert_eq!(
        VersionedTextStore::new(&mut store)
            .get_moment(WS, &edited.moment_id)
            .unwrap()
            .unwrap()
            .after_byte_length,
        Some(LARGE as i64)
    );
    let versioned = VersionedTextStore::new(&mut store);
    let inband = versioned
        .read_binary_inband(WS, "main", PATH, 48 * 1024)
        .unwrap()
        .unwrap();
    assert_eq!((inband.byte_length, inband.bytes), (LARGE as i64, None));
    let blob = versioned
        .read_binary_blob(WS, &tracked.binary_sha256)
        .unwrap()
        .unwrap();
    assert_eq!((blob.byte_length, blob.bytes), (LARGE as i64, None));
    let egress = versioned
        .read_binary_blob_for_egress(WS, &tracked.binary_sha256)
        .unwrap()
        .unwrap();
    assert_eq!(egress.bytes.unwrap(), first);

    restore(&mut store, PATH, &edited.moment_id, &first, "undo");
    assert_eq!(
        head(&mut store, "main", PATH),
        (tracked.object_id, first.clone())
    );
    assert!(in_parts(&store, &tracked.binary_sha256));
    capture(&mut store, PATH, &second, 100).unwrap();
}

#[test]
fn tracking_follows_the_file_and_no_other() {
    let (_scratch, mut store) = enabled_store();
    let bytes = content(LARGE, 1);
    let tracked = track(&mut store, &bytes);
    let error = capture(&mut store, "beside.mov", &bytes, 11).unwrap_err();
    assert!(matches!(error, DomainError::InvalidInput { .. }));
    let small = content(MAX_CAPTURE_BINARY_FILE_BYTES, 1);
    let beside = capture(&mut store, "beside.mov", &small, 12).unwrap();
    assert!(!in_parts(&store, &beside.binary_sha256));
    assert!(!is_tracked(&store, &beside.object_id));

    fork(&mut store);
    let draft = CaptureIngestBinary {
        version_id: "draft".into(),
        ..ingest(PATH, &content(LARGE, 3), 14)
    };
    VersionedTextStore::new(&mut store)
        .capture_ingest_binary(&draft, &NoFaults)
        .unwrap();
    assert_eq!(head(&mut store, "draft", PATH).0, tracked.object_id);

    rename(&mut store, PATH, "final.mov", 15);
    capture(&mut store, "final.mov", &content(LARGE, 4), 16).unwrap();
    // Another file at the old name is another file.
    let error = capture(&mut store, PATH, &bytes, 17).unwrap_err();
    assert!(matches!(error, DomainError::InvalidInput { .. }));
    // Still tracked after it was small for a while.
    capture(&mut store, "final.mov", &content(9, 5), 18).unwrap();
    capture(&mut store, "final.mov", &content(LARGE, 6), 19).unwrap();
}

#[test]
fn a_deleted_file_comes_back_tracked() {
    let (_scratch, mut store) = enabled_store();
    let bytes = content(LARGE, 1);
    let tracked = track(&mut store, &bytes);
    delete(&mut store, PATH, 20);
    let deletion = history(&mut store)[0].moment_id.clone();
    let revived = restore(&mut store, PATH, &deletion, &bytes, "back");
    assert_eq!(revived, tracked.object_id);
    capture(&mut store, PATH, &content(LARGE, 2), 100).unwrap();

    // Programs that save by replacing a file delete it first.
    delete(&mut store, PATH, 110);
    capture(&mut store, PATH, &content(LARGE, 3), 111).unwrap();
}

#[test]
fn a_name_deleted_here_stays_tracked_when_the_file_lives_elsewhere() {
    let (_scratch, mut store) = enabled_store();
    track(&mut store, &content(LARGE, 1));
    fork(&mut store);
    delete(&mut store, PATH, 20);
    // Small first, as a program that writes in steps leaves it.
    let small = capture(&mut store, PATH, &content(9, 2), 21).unwrap();
    assert!(is_tracked(&store, &small.object_id));
    capture(&mut store, PATH, &content(LARGE, 3), 22).unwrap();

    rename(&mut store, PATH, "final.mov", 30);
    delete(&mut store, "final.mov", 31);
    capture(&mut store, "final.mov", &content(LARGE, 4), 32).unwrap();
    assert_eq!(head(&mut store, "draft", PATH).1, content(LARGE, 1));
}

/// A file from another device can take a deleted file's name, and a program
/// can then save it by replacing it.
#[test]
fn a_file_that_took_a_deleted_name_is_not_tracked_when_it_is_replaced() {
    for name in [PATH, "Film.mov"] {
        let (_scratch, mut store) = enabled_store();
        track(&mut store, &content(LARGE, 1));
        delete(&mut store, PATH, 20);
        store
            .write_with(&NoFaults, |tx| {
                write_published_binary_in_tx(
                    tx,
                    &writing(name, b"\xfftheirs", "in"),
                    None,
                    None,
                    true,
                )
            })
            .unwrap();
        delete(&mut store, name, 100);
        let replaced = capture(&mut store, name, b"\xffnewer", 101).unwrap();
        assert!(!is_tracked(&store, &replaced.object_id));

        // Nor once it has moved on to another name.
        rename(&mut store, name, "theirs.mov", 110);
        let another = capture(&mut store, name, b"\xffanother", 111).unwrap();
        assert!(!is_tracked(&store, &another.object_id));
    }
}

/// Capture can see a name that changed only in case as a deletion and a new file.
#[test]
fn a_name_that_changed_in_case_stays_tracked_where_disks_ignore_case() {
    let (_scratch, mut store) = enabled_store();
    track(&mut store, &content(LARGE, 1));
    delete(&mut store, PATH, 20);
    let respelled = capture(&mut store, "Film.mov", &content(LARGE, 1), 21);
    assert_eq!(respelled.is_ok(), cfg!(any(windows, target_os = "macos")));
    // No disk takes a full-width letter for the plain one.
    capture(&mut store, "ｆilm.mov", &content(LARGE, 1), 22).unwrap_err();

    // These two lowercase to the same text, and Windows keeps them apart.
    let (_scratch, mut store) = enabled_store();
    track(&mut store, &content(LARGE, 1));
    rename(&mut store, PATH, "\u{130}.mov", 20);
    delete(&mut store, "\u{130}.mov", 21);
    capture(&mut store, "i\u{307}.mov", &content(LARGE, 1), 22).unwrap_err();
}

#[test]
fn a_merge_and_a_duplicate_are_tracked_at_any_size() {
    for length in [9, LARGE] {
        let (_scratch, mut store) = enabled_store();
        fork(&mut store);
        track_in(&mut store, "draft", &content(length, 1));
        let merged = merge(&mut store).unwrap();
        assert!(matches!(merged, MergeTextFileResult::BinaryWrite { .. }));
        let (object_id, _) = head(&mut store, "main", PATH);
        assert_eq!(object_id, head(&mut store, "draft", PATH).0);
        assert!(is_tracked(&store, &object_id));
        capture(&mut store, PATH, &content(LARGE, 2), 100).unwrap();

        store
            .write_with(&NoFaults, |tx| {
                duplicate_file_in_tx(tx, &duplicate("copy.mov"))
            })
            .unwrap();
        capture(&mut store, "copy.mov", &content(LARGE, 3), 120).unwrap();
    }
}

#[test]
fn a_file_chosen_in_a_conflict_is_tracked_at_any_size() {
    for length in [9, LARGE] {
        let (_scratch, mut store) = enabled_store();
        track(&mut store, &content(9, 1));
        fork(&mut store);
        delete(&mut store, PATH, 15);
        track_in(&mut store, "draft", &content(length, 2));
        assert!(matches!(
            merge(&mut store).unwrap(),
            MergeTextFileResult::Conflict { .. }
        ));
        apply_incoming(&mut store).unwrap();
        let (object_id, bytes) = head(&mut store, "main", PATH);
        assert_eq!(bytes, content(length, 2));
        assert!(is_tracked(&store, &object_id));
        capture(&mut store, PATH, &content(LARGE, 3), 100).unwrap();
        assert_eq!(head(&mut store, "main", PATH).1, content(LARGE, 3));
    }
}

/// Text has its own cap, so capture would drop such a file on its next look.
#[test]
fn large_content_is_not_written_to_a_text_path() {
    text_path_refuses_large_content(false);
    // Something else can have stored the same bytes in one row before.
    text_path_refuses_large_content(true);
}

fn text_path_refuses_large_content(inline: bool) {
    let (_scratch, mut store) = enabled_store();
    let bytes = content(LARGE, 1);
    if inline {
        store
            .write_with(&NoFaults, |tx| put_binary_blob(tx, &bytes))
            .unwrap();
    }
    let tracked = track(&mut store, &bytes);
    assert_eq!(in_parts(&store, &tracked.binary_sha256), !inline);
    let input = WriteBinary {
        workspace_id: WS.into(),
        version_id: "main".into(),
        object_id: "object-notes".into(),
        path: "notes.md".into(),
        bytes,
        moment_id: "notes".into(),
        metadata_origin: "api".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 20,
        request_id: None,
    };
    let error = store
        .write_with(&NoFaults, |tx| {
            write_published_binary_in_tx(tx, &input, None, None, true)
        })
        .unwrap_err();
    assert!(matches!(error, DomainError::InvalidInput { .. }));
    let copy = WriteBinary {
        object_id: "object-copy".into(),
        path: "copy.mov".into(),
        moment_id: "copy".into(),
        ..input
    };
    VersionedTextStore::new(&mut store)
        .write_binary(&copy, &NoFaults)
        .unwrap();
    assert!(is_tracked(&store, "object-copy"));
    let error = store
        .write_with(&NoFaults, |tx| {
            duplicate_file_in_tx(tx, &duplicate("notes.md"))
        })
        .unwrap_err();
    assert!(matches!(error, DomainError::InvalidInput { .. }));
    let error = VersionedTextStore::new(&mut store)
        .rename_text_file(&renaming(PATH, "notes.md", 30), &NoFaults)
        .unwrap_err();
    assert!(matches!(error, DomainError::InvalidInput { .. }));
}

/// Another computer derives the same id for the same path and syncs it.
#[test]
fn a_tracked_file_shares_no_id_with_a_file_that_syncs() {
    let (_scratch, mut store) = enabled_store();
    let shared = derive_capture_object_id(WS, "main", PATH);
    let tracked = track(&mut store, &content(9, 1));
    assert_ne!(tracked.object_id, shared);
    fork(&mut store);
    delete(&mut store, PATH, 20);
    let again = capture(&mut store, PATH, &content(9, 2), 21).unwrap();
    assert!(is_tracked(&store, &again.object_id));
    assert!(![shared, tracked.object_id].contains(&again.object_id));
}

#[test]
fn a_file_that_syncs_is_never_tracked() {
    let refused = |error| assert!(matches!(error, DomainError::InvalidInput { .. }), "{error}");
    let (_scratch, mut store) = enabled_store();
    let small = capture(&mut store, PATH, &content(9, 1), 10).unwrap();
    let place = CaptureIngestBinary {
        track_large: true,
        ..ingest(PATH, &content(LARGE, 2), 20)
    };
    refused(
        VersionedTextStore::new(&mut store)
            .capture_ingest_binary(&place, &NoFaults)
            .unwrap_err(),
    );

    // Neither a merge nor a restore puts a tracked file in its place.
    fork(&mut store);
    let draft = CaptureRetire {
        version_id: "draft".into(),
        ..retiring(PATH, 21)
    };
    VersionedTextStore::new(&mut store)
        .capture_retire(&draft, &NoFaults)
        .unwrap();
    track_in(&mut store, "draft", &content(9, 3));
    refused(merge(&mut store).unwrap_err());
    assert_eq!(
        head(&mut store, "main", PATH),
        (small.object_id.clone(), content(9, 1))
    );

    // Nor does choosing it in a conflict.
    let (_scratch, mut store) = enabled_store();
    fork(&mut store);
    let small = capture(&mut store, PATH, &content(9, 1), 14).unwrap();
    track_in(&mut store, "draft", &content(9, 3));
    assert!(matches!(
        merge(&mut store).unwrap(),
        MergeTextFileResult::Conflict { .. }
    ));
    refused(apply_incoming(&mut store).unwrap_err());
    assert_eq!(
        head(&mut store, "main", PATH),
        (small.object_id.clone(), content(9, 1))
    );

    let (_scratch, mut store) = enabled_store();
    track(&mut store, &content(9, 1));
    delete(&mut store, PATH, 20);
    let deletion = history(&mut store)[0].moment_id.clone();
    VersionedTextStore::new(&mut store)
        .write_binary(&writing(PATH, &content(9, 2), "other"), &NoFaults)
        .unwrap();
    let input = WriteBinary {
        metadata_origin: "restore".into(),
        ..writing(PATH, &content(9, 1), "back")
    };
    refused(
        store
            .write_with(&NoFaults, |tx| {
                write_published_binary_in_tx(tx, &input, None, Some(&deletion), true)
            })
            .unwrap_err(),
    );
    assert!(!is_tracked(&store, "object-other"));
}

#[test]
fn a_tracked_file_takes_no_text_name_at_any_size() {
    let (_scratch, mut store) = enabled_store();
    track(&mut store, &content(9, 1));
    VersionedTextStore::new(&mut store)
        .rename_text_file(&renaming(PATH, "notes.md", 30), &NoFaults)
        .unwrap_err();
    store
        .write_with(&NoFaults, |tx| {
            duplicate_file_in_tx(tx, &duplicate("notes.md"))
        })
        .unwrap_err();
    let text = CaptureIngestBinary {
        track_large: true,
        ..ingest("notes.md", &content(9, 1), 40)
    };
    VersionedTextStore::new(&mut store)
        .capture_ingest_binary(&text, &NoFaults)
        .unwrap_err();
}

#[test]
fn an_emptied_row_is_damage_in_a_store_without_large_files() {
    let scratch = ScratchDir::new().unwrap();
    let mut plain = open_empty_store(&engine_db_path(&scratch).unwrap(), 1);
    VersionedTextStore::new(&mut plain)
        .ensure_main_version(WS, "main", 1, &NoFaults)
        .unwrap();
    capture(&mut plain, PATH, &content(2 * FILE_PART_BYTES, 1), 10).unwrap();
    plain
        .write_with(&NoFaults, |tx| {
            tx.execute_batch("UPDATE binary_blobs SET bytes = X''")
                .map_err(StorageError::persist_public)
        })
        .unwrap();
    let error = VersionedTextStore::new(&mut plain)
        .read_binary_inband(WS, "main", PATH, 1024)
        .unwrap_err();
    assert!(matches!(error, DomainError::StateCorrupt { .. }), "{error}");
}

#[test]
fn an_old_version_restored_as_a_copy_is_tracked_too() {
    let (_scratch, mut store) = enabled_store();
    let small = content(100, 1);
    let tracked = track(&mut store, &small);
    let grown = capture(&mut store, PATH, &content(LARGE, 1), 20).unwrap();
    rename(&mut store, PATH, "final.mov", 30);
    // The file lives on under its new name, so this is a second file.
    let copy = restore(&mut store, PATH, &grown.moment_id, &small, "copy");
    assert_ne!(copy, tracked.object_id);
    assert!(is_tracked(&store, &copy));
}

#[test]
fn nothing_passes_the_storage_limit_or_a_store_without_large_files() {
    let (_scratch, mut store) = enabled_store();
    track(&mut store, &content(LARGE, 1));
    let too_big = vec![0xff; dohc_engine_storage::MAX_BLOB_BYTES + 1];
    let error = capture(&mut store, PATH, &too_big, 20).unwrap_err();
    assert!(matches!(error, DomainError::InvalidInput { .. }));
    assert_eq!(head(&mut store, "main", PATH).1.len(), LARGE);

    let scratch = ScratchDir::new().unwrap();
    let mut plain = open_empty_store(&engine_db_path(&scratch).unwrap(), 1);
    VersionedTextStore::new(&mut plain)
        .ensure_main_version(WS, "main", 1, &NoFaults)
        .unwrap();
    let input = CaptureIngestBinary {
        track_large: true,
        ..ingest(PATH, &content(LARGE, 1), 10)
    };
    VersionedTextStore::new(&mut plain)
        .capture_ingest_binary(&input, &NoFaults)
        .unwrap_err();
    assert_eq!(plain.table_row_count("binary_blobs").unwrap(), 0);

    // As before large files existed, the size is refused before anything else.
    let nowhere = CaptureIngestBinary {
        version_id: "nowhere".into(),
        ..ingest(PATH, &content(LARGE, 1), 10)
    };
    let error = VersionedTextStore::new(&mut plain)
        .capture_ingest_binary(&nowhere, &NoFaults)
        .unwrap_err();
    assert!(matches!(error, DomainError::InvalidInput { .. }));
}
