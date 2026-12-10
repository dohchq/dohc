use dohc_engine_domain::{
    CaptureIngest, CaptureIngestBinary, CaptureRetire, DomainError, ListMomentsQuery, NoFaults,
    VersionedTextStore,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-capture";
const VERSION: &str = "main";
const NO_FAULTS: NoFaults = NoFaults;

fn ingest(path: &str, text: &str, now_ms: i64) -> CaptureIngest {
    CaptureIngest {
        workspace_id: WS.to_owned(),
        version_id: VERSION.to_owned(),
        path: path.to_owned(),
        text: text.to_owned(),
        metadata_origin: "capture-test".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
        claim_foreign_head: true,
    }
}

fn retire(path: &str, now_ms: i64) -> CaptureRetire {
    CaptureRetire {
        workspace_id: WS.to_owned(),
        version_id: VERSION.to_owned(),
        path: path.to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        now_ms,
        request_id: None,
        only_if_text_head: false,
        only_if_capture_origin: false,
        allow_ydoc_origin: true,
    }
}

fn open_store() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = dohc_engine_testkit::open_empty_store(&db, 1);
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WS, VERSION, 1, &NO_FAULTS)
        .expect("ensure main");
    (scratch, store)
}

fn moment_count(store: &mut EngineStore) -> usize {
    VersionedTextStore::new(store)
        .list_moments(&ListMomentsQuery {
            workspace_id: WS.to_owned(),
            version_id: Some(VERSION.to_owned()),
            object_id: None,
            limit: 100,
            before_moment_order: None,
        })
        .expect("list moments")
        .moments
        .len()
}

#[test]
fn object_ids_are_scoped_between_workspaces_in_one_store() {
    const OTHER_WS: &str = "ws-capture-other";

    let (_scratch, mut store) = open_store();
    VersionedTextStore::new(&mut store)
        .ensure_main_version(OTHER_WS, VERSION, 2, &NO_FAULTS)
        .expect("ensure other workspace");

    let first = VersionedTextStore::new(&mut store)
        .capture_ingest(&ingest("same.md", "first", 10), &NO_FAULTS)
        .expect("first workspace capture");
    let mut other = ingest("same.md", "second", 20);
    other.workspace_id = OTHER_WS.to_owned();
    let second = VersionedTextStore::new(&mut store)
        .capture_ingest(&other, &NO_FAULTS)
        .expect("second workspace capture");

    assert_ne!(first.snapshot.object_id, second.snapshot.object_id);
    assert_eq!(first.snapshot.path, second.snapshot.path);
}

#[test]
fn request_ids_replay_ingest_and_retire_exactly_once() {
    let (_scratch, mut store) = open_store();
    let mut write = ingest("a.md", "A", 10);
    write.request_id = Some("capture-write-request".to_owned());
    let first = VersionedTextStore::new(&mut store)
        .capture_ingest(&write, &NO_FAULTS)
        .expect("first capture");
    let mut write_replay = write.clone();
    write_replay.now_ms = 999;
    let replay = VersionedTextStore::new(&mut store)
        .capture_ingest(&write_replay, &NO_FAULTS)
        .expect("capture replay");
    let mut expected_replay = first.clone();
    expected_replay.deduped = true;
    assert_eq!(replay, expected_replay);

    let mut write_mismatch = write;
    write_mismatch.text = "changed request body".to_owned();
    let error = VersionedTextStore::new(&mut store)
        .capture_ingest(&write_mismatch, &NO_FAULTS)
        .expect_err("changed capture request must not replay");
    assert!(matches!(error, DomainError::IdempotencyKeyReuseMismatch));

    let mut delete = retire("a.md", 20);
    delete.request_id = Some("capture-retire-request".to_owned());
    let first_delete = VersionedTextStore::new(&mut store)
        .capture_retire(&delete, &NO_FAULTS)
        .expect("first retire");
    let mut delete_replay = delete.clone();
    delete_replay.now_ms = 1_999;
    let replay_delete = VersionedTextStore::new(&mut store)
        .capture_retire(&delete_replay, &NO_FAULTS)
        .expect("retire replay");
    assert!(replay_delete.deduped);
    let mut expected = first_delete.retired.clone();
    if let Some(expected) = expected.as_mut() {
        expected.deduped = true;
    }
    assert_eq!(replay_delete.retired, expected);
    assert_eq!(moment_count(&mut store), 2);
}

#[test]
fn retire_only_if_text_head_never_deletes_a_binary_head() {
    use dohc_engine_domain::{WriteBinaryFile, write_binary_file_in_tx};
    use dohc_engine_storage::{Preimage, hex_sha256, put_binary_blob};

    let (_scratch, mut store) = open_store();
    let bytes = [0xffu8, 0x00, 0xfe];
    let sha = hex_sha256(&bytes);
    store
        .write_with(&NO_FAULTS, |tx| {
            put_binary_blob(tx, &bytes).map_err(DomainError::from)?;
            write_binary_file_in_tx(
                tx,
                &WriteBinaryFile {
                    workspace_id: WS.to_owned(),
                    version_id: VERSION.to_owned(),
                    object_id: "bin-object-1".to_owned(),
                    path: "photo.png".to_owned(),
                    binary_sha256: sha.clone(),
                    moment_id: "binjob-1".to_owned(),
                    metadata_origin: "sync".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    materialize: Some(Preimage::Absent),
                    now_ms: 10,
                },
            )
        })
        .expect("binary head");

    // The plaintext sink's text-only retire must be a no-op on a live binary
    // head — the binary owner's state is not the text plane's to delete.
    let result = VersionedTextStore::new(&mut store)
        .capture_retire(
            &CaptureRetire {
                only_if_text_head: true,
                ..retire("photo.png", 20)
            },
            &NO_FAULTS,
        )
        .expect("text-only retire settles as a no-op");
    assert!(result.retired.is_none());
    assert!(!result.deduped);

    let result = VersionedTextStore::new(&mut store)
        .capture_retire(&retire("photo.png", 30), &NO_FAULTS)
        .expect("full retire");
    assert!(result.retired.is_some());
}

fn ingest_binary(path: &str, bytes: &[u8], now_ms: i64) -> CaptureIngestBinary {
    CaptureIngestBinary {
        workspace_id: WS.to_owned(),
        version_id: VERSION.to_owned(),
        path: path.to_owned(),
        bytes: bytes.to_vec(),
        metadata_origin: "capture-test".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
        claim_foreign_head: true,
    }
}

#[test]
fn binary_capture_over_cap_and_bad_paths_are_refused() {
    let (_scratch, mut store) = open_store();
    let oversized = vec![0u8; dohc_engine_domain::MAX_CAPTURE_BINARY_FILE_BYTES + 1];
    let err = VersionedTextStore::new(&mut store)
        .capture_ingest_binary(&ingest_binary("big.bin", &oversized, 10), &NO_FAULTS)
        .expect_err("over-cap bytes are refused");
    assert!(matches!(err, DomainError::InvalidInput { .. }));

    for bad in [".env", ".dohc/x.bin", "a\u{0}b.bin", "../escape.bin"] {
        let err = VersionedTextStore::new(&mut store)
            .capture_ingest_binary(&ingest_binary(bad, &[1], 10), &NO_FAULTS)
            .expect_err("non-storable path refused");
        assert!(matches!(err, DomainError::InvalidPath { .. }), "{bad}");
    }
}

#[test]
fn the_capture_origin_is_reserved_on_the_public_write_path() {
    use dohc_engine_domain::{WriteText, validate_write_input};

    // A caller must not be able to forge capture ownership: a write claiming
    // the reserved origin would be seeded as capture-owned on the next open
    // and retired for having no disk counterpart.
    let forged = WriteText {
        workspace_id: WS.to_owned(),
        version_id: VERSION.to_owned(),
        object_id: "obj-forged".to_owned(),
        path: "forged.md".to_owned(),
        text: "written by an RPC caller".to_owned(),
        moment_id: "m-forged".to_owned(),
        metadata_origin: "capture".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 10,
        request_id: None,
    };
    let err = validate_write_input(&forged).expect_err("reserved origin must be refused");
    assert!(matches!(err, DomainError::InvalidInput { .. }));

    // And — the case that matters — the real write path must refuse it too.
    // A guard living only in the validator would never see the RPC surface,
    // which reaches write_text_in_tx through the normalizer instead.
    let (_scratch, mut store) = open_store();
    let err = VersionedTextStore::new(&mut store)
        .write_text(&forged, &NO_FAULTS)
        .expect_err("the real write path must reserve the capture origin");
    assert!(matches!(err, DomainError::InvalidInput { .. }));

    let ordinary = WriteText {
        metadata_origin: "api".to_owned(),
        ..forged
    };
    validate_write_input(&ordinary).expect("ordinary origins are unaffected");
}

#[test]
fn a_non_ownable_retire_must_not_destroy_a_materialized_ydoc_head() {
    // The origin gate admits Y.Doc heads so a file deleted while the daemon
    // was down still retires. A settled Y.Doc past the 128 KiB capture cap
    // is reported as "no longer engine-ownable". If that reason retired it
    // too, a user who pasted 131 KB and saw "Saved" would reopen to
    // "Stopped tracking non-text content" over a document they are editing.
    // The reason must decide, not the origin alone.
    let (_scratch, mut store) = open_store();
    store
        .write_with(&NO_FAULTS, |tx| {
            dohc_engine_domain::write_projected_text_in_tx(
                tx,
                &dohc_engine_domain::WriteText {
                    workspace_id: WS.to_owned(),
                    version_id: VERSION.to_owned(),
                    object_id: "obj-ydoc-overcap".to_owned(),
                    path: "notes/huge.md".to_owned(),
                    text: "settled body past the capture cap".to_owned(),
                    moment_id: "m-ydoc-overcap".to_owned(),
                    metadata_origin: "ydoc".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
            )
        })
        .expect("ydoc head");

    let refused = VersionedTextStore::new(&mut store)
        .capture_retire(
            &CaptureRetire {
                only_if_capture_origin: true,
                // The "stopped being ownable" reason: a Y.Doc's own artifact
                // is never that.
                allow_ydoc_origin: false,
                ..retire("notes/huge.md", 20)
            },
            &NO_FAULTS,
        )
        .expect("non-ownable retire settles");
    assert!(
        refused.retired.is_none(),
        "a settled Y.Doc head must survive a not-engine-ownable retire"
    );

    let head = VersionedTextStore::new(&mut store)
        .read_text(WS, VERSION, "notes/huge.md")
        .expect("read head");
    assert!(
        head.is_some(),
        "the Y.Doc head must still be there after the refused retire"
    );

    // And the DELETE reason still retires it, so a file removed while the
    // daemon was down does not leave a stale snapshot readable forever.
    let deleted = VersionedTextStore::new(&mut store)
        .capture_retire(
            &CaptureRetire {
                only_if_capture_origin: true,
                allow_ydoc_origin: true,
                ..retire("notes/huge.md", 30)
            },
            &NO_FAULTS,
        )
        .expect("delete-driven retire");
    assert!(
        deleted.retired.is_some(),
        "the delete reason must still own materialized ydoc heads"
    );
}
