use dohc_engine_domain::{
    CaptureIngestBinary, CaptureRetire, DomainError, NoFaults, VersionedTextStore,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-capture";
const VERSION: &str = "main";
const NO_FAULTS: NoFaults = NoFaults;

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
        track_large: false,
    }
}

#[test]
fn binary_capture_keeps_consecutive_dots_in_history() {
    let (_scratch, mut store) = open_store();
    let mut versions = VersionedTextStore::new(&mut store);
    let path = "notes/v1..draft.bin";
    let captured = versions
        .capture_ingest_binary(&ingest_binary(path, &[1, 2], 10), &NO_FAULTS)
        .unwrap();
    let head = versions.read_binary(WS, VERSION, path).unwrap().unwrap();
    assert_eq!(head.bytes, [1, 2]);
    let moment = versions
        .get_moment(WS, &captured.moment_id)
        .unwrap()
        .unwrap();
    assert_eq!(moment.path, path);
}

#[test]
fn a_text_only_retirement_replays_its_no_op_after_the_binary_head_is_deleted() {
    let (_scratch, mut store) = open_store();
    let mut versions = VersionedTextStore::new(&mut store);
    let path = "photo.bin";
    let captured = versions
        .capture_ingest_binary(&ingest_binary(path, &[1, 2], 10), &NO_FAULTS)
        .unwrap();
    let text_only = CaptureRetire {
        only_if_text_head: true,
        request_id: Some("text-only".into()),
        ..retire(path, 20)
    };
    let skipped = versions.capture_retire(&text_only, &NO_FAULTS).unwrap();
    assert!(skipped.retired.is_none() && !skipped.deduped);
    let delete = CaptureRetire {
        request_id: Some("delete".into()),
        ..retire(path, 30)
    };
    let deleted = versions.capture_retire(&delete, &NO_FAULTS).unwrap();
    let before = deleted.retired.expect("retired binary").before;
    assert_eq!(before.blob_sha256, captured.binary_sha256);
    let replay = versions.capture_retire(&delete, &NO_FAULTS).unwrap();
    assert!(replay.deduped);
    assert_eq!(replay.retired.unwrap().before, before);
    let replay = versions.capture_retire(&text_only, &NO_FAULTS).unwrap();
    assert!(replay.retired.is_none() && replay.deduped);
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
