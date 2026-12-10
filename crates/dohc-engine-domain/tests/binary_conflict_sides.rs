use dohc_engine_domain::conflicts::hydrate_binary_conflict_blob;
use dohc_engine_domain::{
    BINARY_COMBINED_TEXT_REFUSAL, ConflictChoice, ConflictFileState, ConflictMetadata,
    ConflictStatus, DomainError, EngineStore, NoFaults, ResolveConflictKind, ResolveTextConflict,
    TextConflict, TextSnapshot, VersionedTextStore, WriteBinaryFile, WriteText,
    insert_text_conflict_if_absent, write_binary_file_in_tx,
};
use dohc_engine_storage::blob::get_binary_blob;
use dohc_engine_storage::{Preimage, StorageError, hex_sha256, put_binary_blob};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use rusqlite::params;

const WS: &str = "probe-ws";

/// Assert the exact `InvalidInput` reason, not just the shared code — an
/// unrelated validation failure must not satisfy a binary-gate probe.
#[track_caller]
fn assert_invalid_input(err: &DomainError, expected_reason: &str) {
    match err {
        DomainError::InvalidInput { reason } => assert_eq!(*reason, expected_reason),
        other => panic!("expected InvalidInput({expected_reason:?}), got {other:?}"),
    }
}

#[track_caller]
fn assert_combined_text_refused(err: &DomainError) {
    assert_invalid_input(err, BINARY_COMBINED_TEXT_REFUSAL);
}

fn open_store() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch dir");
    let path = engine_db_path(&scratch).expect("db path");
    let mut store = dohc_engine_testkit::open_empty_store(&path, 1_000);
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, "main", 1_000, &NoFaults)
        .expect("workspace");
    (scratch, store)
}

fn write_file(store: &mut EngineStore, path: &str, text: &str) -> TextSnapshot {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: WS.to_owned(),
                version_id: "main".to_owned(),
                object_id: format!("object-{path}"),
                path: path.to_owned(),
                text: text.to_owned(),
                moment_id: format!("moment-{path}"),
                metadata_origin: "user".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 1_500,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("write text")
        .snapshot
}

fn conflict(
    id: &str,
    path: &str,
    base: ConflictFileState,
    current: ConflictFileState,
    incoming: ConflictFileState,
) -> TextConflict {
    TextConflict {
        conflict_id: id.to_owned(),
        workspace_id: WS.to_owned(),
        path: path.to_owned(),
        target_version_id: "main".to_owned(),
        source_version_id: "feature".to_owned(),
        created_at_ms: 2_000,
        updated_at_ms: 2_000,
        status: ConflictStatus::Open,
        chosen_from: ConflictChoice::Current,
        resolution: None,
        metadata: ConflictMetadata::origin("merge"),
        base,
        current,
        incoming,
    }
}

fn resolve_input(id: &str, kind: ResolveConflictKind) -> ResolveTextConflict {
    ResolveTextConflict {
        workspace_id: WS.to_owned(),
        conflict_id: id.to_owned(),
        resolution: kind,
        object_id: format!("resolve-object-{id}"),
        write_moment_id: format!("resolve-write-{id}"),
        delete_moment_id: format!("resolve-delete-{id}"),
        metadata_origin: "user".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 3_000,
        request_id: None,
        // This caller builds no wire answer, so nothing bounds the row here.
        conflict_answer_budget_bytes: usize::MAX,
    }
}

fn write_binary_head(store: &mut EngineStore, object_id: &str, path: &str, bytes: &[u8]) -> String {
    let sha = hex_sha256(bytes);
    store
        .write_with(&NoFaults, |tx| {
            put_binary_blob(tx, bytes).map_err(DomainError::from)?;
            write_binary_file_in_tx(
                tx,
                &WriteBinaryFile {
                    workspace_id: WS.to_owned(),
                    version_id: "main".to_owned(),
                    object_id: object_id.to_owned(),
                    path: path.to_owned(),
                    binary_sha256: sha.clone(),
                    moment_id: format!("binjob-{object_id}"),
                    metadata_origin: "sync".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    materialize: Some(Preimage::Absent),
                    now_ms: 2_500,
                },
            )
        })
        .expect("write binary head");
    sha
}

fn hydrate(store: &mut EngineStore, bytes: &[u8]) -> String {
    let sha = hex_sha256(bytes);
    let claimed = sha.clone();
    let bytes = bytes.to_vec();
    store
        .write_with(&NoFaults, move |tx| {
            hydrate_binary_conflict_blob(tx, &claimed, &bytes)
        })
        .expect("hydrate blob");
    sha
}

fn incoming_text_snapshot(path: &str, text: &str) -> TextSnapshot {
    TextSnapshot {
        workspace_id: WS.to_owned(),
        version_id: "feature".to_owned(),
        object_id: format!("incoming-object-{path}"),
        path: path.to_owned(),
        text: text.to_owned(),
        blob_sha256: hex_sha256(text.as_bytes()),
        updated_at_ms: 1_900,
        latest_moment_id: format!("incoming-moment-{path}"),
        metadata_origin: "user".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
    }
}

#[test]
fn apply_merged_with_binary_side_fails_closed() {
    let (_scratch, mut store) = open_store();
    let current = write_file(&mut store, "merged.dat", "current text");
    let sha = hydrate(&mut store, b"binary incoming for merged");
    let c = conflict(
        "am-binary",
        "merged.dat",
        ConflictFileState::text("merged.dat", None),
        ConflictFileState::text("merged.dat", Some(current)),
        ConflictFileState::binary("merged.dat", sha),
    );
    store
        .write_with(&NoFaults, |tx| insert_text_conflict_if_absent(tx, &c))
        .expect("open conflict");

    let err = VersionedTextStore::new(&mut store)
        .resolve_text_conflict_with(
            &resolve_input(
                "am-binary",
                ResolveConflictKind::ApplyMerged {
                    text: "merged".to_owned(),
                },
            ),
            &NoFaults,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .expect_err("ApplyMerged must reject binary sides");
    assert_combined_text_refused(&err);
}

/// A conflict whose recorded current side no longer describes the live head
/// must fail closed on every resolve path. Nothing was ever written at
/// `asset.bin`, so this all-binary row is stale on arrival — except for
/// combined text, which bytes refuse before the head is ever measured.
#[test]
fn all_binary_resolve_over_an_absent_live_head_fails_closed() {
    let (_scratch, mut store) = open_store();
    let base = hydrate(&mut store, b"bin base");
    let cur = hydrate(&mut store, b"bin current");
    let inc = hydrate(&mut store, b"bin incoming");
    let c = conflict(
        "all-binary",
        "asset.bin",
        ConflictFileState::binary("asset.bin", base),
        ConflictFileState::binary("asset.bin", cur),
        ConflictFileState::binary("asset.bin", inc),
    );
    store
        .write_with(&NoFaults, |tx| insert_text_conflict_if_absent(tx, &c))
        .expect("open all-binary conflict");

    for (label, kind) in [
        ("keep-current", ResolveConflictKind::KeepCurrent),
        ("apply-incoming", ResolveConflictKind::ApplyIncoming),
    ] {
        let err = VersionedTextStore::new(&mut store)
            .resolve_text_conflict_with(
                &resolve_input("all-binary", kind),
                &NoFaults,
                |_, _, _| Ok(()),
                |_, _, ()| Ok(()),
            )
            .expect_err("a stale all-binary resolve must fail closed");
        assert!(
            matches!(&err, DomainError::ConflictStaleTarget),
            "{label}: expected a stale-target refusal, got {err:?}",
        );
    }
    let err = VersionedTextStore::new(&mut store)
        .resolve_text_conflict_with(
            &resolve_input(
                "all-binary",
                ResolveConflictKind::ApplyMerged {
                    text: "m".to_owned(),
                },
            ),
            &NoFaults,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .expect_err("combined text must never resolve bytes");
    assert_combined_text_refused(&err);
}

#[test]
fn binary_sha_only_in_text_blobs_table_is_rejected() {
    let (_scratch, mut store) = open_store();
    let bytes = b"impostor payload";
    let sha = hex_sha256(bytes);
    let sha_for_insert = sha.clone();
    store
        .write_with(&NoFaults, move |tx| {
            tx.execute(
                "INSERT INTO blobs (sha256, byte_length, text) VALUES (?1, ?2, ?3)",
                params![sha_for_insert, bytes.len() as i64, "impostor payload"],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("seed text blob");
    let c = conflict(
        "wrong-table",
        "imp.bin",
        ConflictFileState::text("imp.bin", None),
        ConflictFileState::text("imp.bin", None),
        ConflictFileState::binary("imp.bin", sha),
    );
    let err = store
        .write_with(&NoFaults, |tx| insert_text_conflict_if_absent(tx, &c))
        .expect_err("sha present only in text blobs must be rejected");
    assert_invalid_input(
        &err,
        "binary conflict side references a missing binary blob",
    );
}

#[test]
fn hydrate_fails_closed_when_existing_row_is_corrupt() {
    let (_scratch, mut store) = open_store();
    let bytes = b"original bytes";
    let sha = hydrate(&mut store, bytes);
    let sha_corrupt = sha.clone();
    store
        .write_with(&NoFaults, move |tx| {
            tx.execute(
                "UPDATE binary_blobs SET bytes = ?2, byte_length = ?3 WHERE sha256 = ?1",
                params![sha_corrupt, b"rotted".as_slice(), 6_i64],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("corrupt row");
    let sha_for_rehydrate = sha.clone();
    let bytes_for_rehydrate = bytes.to_vec();
    let err = store
        .write_with(&NoFaults, move |tx| {
            hydrate_binary_conflict_blob(tx, &sha_for_rehydrate, &bytes_for_rehydrate)
        })
        .expect_err("re-hydrate over a corrupt canonical row must fail closed");
    assert_eq!(err.code(), "blob-integrity");
    // The corrupt row is left as evidence (no silent repair/overwrite), and
    // the read path fails closed on it too.
    let err = store
        .read_with(|conn| get_binary_blob(conn, &sha))
        .expect_err("corrupt row must fail closed on read");
    assert_eq!(err.code(), "blob-integrity");
}

#[test]
fn text_resolve_over_now_binary_path_is_stale_not_clobber() {
    let (_scratch, mut store) = open_store();
    let c = conflict(
        "text-over-binary",
        "occupied.md",
        ConflictFileState::text("occupied.md", None),
        ConflictFileState::text("occupied.md", None),
        ConflictFileState::text(
            "occupied.md",
            Some(incoming_text_snapshot("occupied.md", "incoming body")),
        ),
    );
    store
        .write_with(&NoFaults, |tx| insert_text_conflict_if_absent(tx, &c))
        .expect("open text conflict over absent path");

    let binary_sha = write_binary_head(&mut store, "occupied-obj", "occupied.md", b"\x00pic\xff");

    let err = VersionedTextStore::new(&mut store)
        .resolve_text_conflict_with(
            &resolve_input("text-over-binary", ResolveConflictKind::ApplyIncoming),
            &NoFaults,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .expect_err("a binary head at the path must make the resolve stale");
    assert_eq!(err.code(), "conflict-stale-target");

    let (kind, bin_sha): (String, Option<String>) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT content_kind, binary_sha256 FROM snapshots \
                 WHERE workspace_id = ?1 AND version_id = 'main' AND path = 'occupied.md'",
                [WS],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
        })
        .expect("live head");
    assert_eq!(kind, "binary");
    assert_eq!(bin_sha.as_deref(), Some(binary_sha.as_str()));
}
