use dohc_engine_domain::conflicts::hydrate_binary_conflict_blob;
use dohc_engine_domain::{
    BINARY_COMBINED_TEXT_REFUSAL, ConflictChoice, ConflictFileState, ConflictMetadata,
    ConflictStatus, DomainError, EngineStore, NoFaults, ResolveConflictKind, ResolveTextConflict,
    TextConflict, TextSnapshot, VersionedTextStore, WriteBinaryFile, WriteText,
    insert_text_conflict_if_absent, write_binary_file_in_tx,
};
use dohc_engine_storage::{Preimage, hex_sha256, put_binary_blob};
use dohc_engine_testkit::{ScratchDir, engine_db_path};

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
            None,
            &NoFaults,
            |_, _, _| Ok(()),
            |_, _, ()| Ok(()),
        )
        .expect_err("ApplyMerged must reject binary sides");
    assert_combined_text_refused(&err);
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
            None,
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
