use super::*;

#[test]
fn text_ingest_rereads_updates_and_dedupes_equal_content() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    write_file(scratch.path(), "notes/a.md", b"first");

    assert!(matches!(
        ingest(&mut sink, "notes/a.md").expect("first ingest"),
        IngestOutcome::Captured { .. }
    ));
    assert!(matches!(
        ingest(&mut sink, "notes/a.md").expect("equal ingest"),
        IngestOutcome::Captured { .. }
    ));
    write_file(scratch.path(), "notes/a.md", b"latest");
    let updated = ingest(&mut sink, "notes/a.md").expect("updated ingest");
    assert_eq!(
        updated,
        IngestOutcome::Captured {
            size: 6,
            sha256: hex_sha256(b"latest"),
        }
    );

    drop(sink);
    supervisor.close(&db).expect("close actor");
    let captured = snapshot(&db, "notes/a.md").expect("captured snapshot");
    assert_eq!(captured.text, "latest");
    assert_eq!(
        captured.metadata_origin,
        dohc_engine_domain::store::CAPTURE_ORIGIN
    );
    assert_eq!(moment_count(&db, "notes/a.md"), 2);
}

#[test]
fn non_text_media_never_lands_in_the_plaintext_store() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    // Valid UTF-8 bytes under a binary media type: UTF-8 sniffing alone
    // would capture this as text.
    write_file(scratch.path(), "photo.png", b"plain ascii bytes");

    assert!(matches!(
        ingest_as(&mut sink, "photo.png", "image/png").expect("binary capture"),
        IngestOutcome::Captured { .. }
    ));
    assert!(matches!(
        ingest_as(&mut sink, "photo.png", "image/png").expect("equal binary"),
        IngestOutcome::Captured { .. }
    ));

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(
        binary_head(&db, "photo.png").as_deref(),
        Some(hex_sha256(b"plain ascii bytes").as_str())
    );
    assert_eq!(moment_count(&db, "photo.png"), 1, "equal re-ingest deduped");
}

#[test]
fn reconcile_settles_deferred_and_raced_paths_without_degrading() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    write_file(scratch.path(), ".env", b"TOKEN=x");
    write_file(scratch.path(), "b-good.md", b"good");
    let ingest_op = |path: &str| CaptureOp::Ingest {
        path: path.to_owned(),
        size: 1,
        sha256: "stale".to_owned(),
        mtime_ms: 0,
        media_type: "text/markdown",
        reason: IngestReason::Added,
    };
    let plan = ReconcilePlan {
        from_generation: ScanGeneration(0),
        to_generation: ScanGeneration(1),
        ops: vec![
            ingest_op(".env"),
            ingest_op("b-good.md"),
            ingest_op("c-gone.md"),
        ],
        retained_unread: Vec::new(),
        unconfirmed_removed: Vec::new(),
        respelled_retires: Default::default(),
        moves: Default::default(),
        removed_sha256: Default::default(),
        file_identities: Default::default(),
        degraded: false,
        degraded_paths: Vec::new(),
        prepared_from_dirty: true,
        dirty_epoch: 0,
    };

    let result = apply_reconcile_plan(&plan, &mut sink, &FilesNoFaults);
    assert_eq!(result.applied_paths, [".env", "b-good.md"]);
    assert_eq!(result.not_owned_paths, ["c-gone.md"]);
    assert!(result.failed_applies.is_empty());
    assert!(!result.degraded);

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert!(snapshot(&db, ".env").is_none());
    assert!(snapshot(&db, "c-gone.md").is_none());
    assert_eq!(
        snapshot(&db, "b-good.md").expect("sibling snapshot").text,
        "good"
    );
}

#[test]
fn non_ownable_ingest_spares_a_ydoc_head_but_retires_a_capture_head() {
    // Pins the sink wiring directly: that the NonOwnable branch passes
    // allow_ydoc_origin=false. The rpc test covers the same rule end to end,
    // but only while the driver keeps offering that path. This test does not
    // depend on the driver at all.
    //
    // A settled Y.Doc past MAX_CAPTURE_TEXT_BYTES arrives here as
    // NonOwnable. Retiring it destroys a document the user just saved.
    // An ordinary CAPTURE head of the same shape must still retire.
    let scratch = ScratchDir::new().expect("scratch");
    let db = dohc_engine_testkit::engine_db_path(&scratch).expect("db");
    let mut store = EngineStore::open(&db, 1).expect("store");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WORKSPACE_ID, VERSION_ID, 1, &FilesNoFaults)
        .expect("main");

    // A materialized Y.Doc head, exactly as a settle leaves it.
    store
        .write_with(&FilesNoFaults, |tx| {
            dohc_engine_domain::write_projected_text_in_tx(
                tx,
                &dohc_engine_domain::WriteText {
                    workspace_id: WORKSPACE_ID.to_owned(),
                    version_id: VERSION_ID.to_owned(),
                    object_id: "obj-sink-ydoc".to_owned(),
                    path: "notes/settled.md".to_owned(),
                    text: "settled body".to_owned(),
                    moment_id: "m-sink-ydoc".to_owned(),
                    metadata_origin: "ydoc".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2,
                    request_id: None,
                },
            )?;
            Ok::<(), dohc_engine_domain::DomainError>(())
        })
        .expect("ydoc head");
    drop(store);

    let supervisor = WorkspaceSupervisor::new();
    let (_db, mut seed_sink) = sink_for(&scratch, &supervisor);
    write_file(scratch.path(), "notes/plain.md", b"plain body");
    assert!(matches!(
        ingest(&mut seed_sink, "notes/plain.md").expect("seed ingest"),
        IngestOutcome::Captured { .. }
    ));
    assert!(snapshot(&db, "notes/plain.md").is_some());

    let over_cap = vec![b'x'; (MAX_CAPTURE_TEXT_BYTES + 1) as usize];
    write_file(scratch.path(), "notes/settled.md", &over_cap);
    write_file(scratch.path(), "notes/plain.md", &over_cap);

    let (_db2, mut sink) = sink_for(&scratch, &supervisor);
    assert!(matches!(
        ingest(&mut sink, "notes/settled.md").expect("ydoc ingest"),
        IngestOutcome::NotOwned
    ));
    assert!(matches!(
        ingest(&mut sink, "notes/plain.md").expect("capture ingest"),
        IngestOutcome::NotOwned
    ));

    assert!(sink.unchanged_non_ownable.contains("notes/settled.md"));
    assert!(!sink.unchanged_non_ownable.contains("notes/plain.md"));
    assert!(
        snapshot(&db, "notes/settled.md").is_some(),
        "a settled Y.Doc head must survive a not-engine-ownable ingest"
    );
    assert!(
        snapshot(&db, "notes/plain.md").is_none(),
        "an ordinary capture head must still retire when it stops being ownable"
    );
}
