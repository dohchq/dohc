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
        respelled_folders: Vec::new(),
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

/// dohc wrote a file, and capture recorded other bytes over it. Finding dohc's
/// own bytes there afterwards is then a change: someone undid the save, or
/// dohc wrote the file after capture had read it.
#[test]
fn dohcs_own_bytes_are_a_change_once_capture_recorded_others() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("runtime");
    let mut missed = Vec::new();
    for (route, seen) in [
        ("alone", &b"seen first"[..]),
        ("binary", &b"\xff\x00"[..]),
        ("batch", &b"seen first"[..]),
        ("known file", &b"seen first"[..]),
    ] {
        let scratch = ScratchDir::new().expect("scratch");
        let supervisor = WorkspaceSupervisor::new();
        let (db, mut sink) = sink_for(&scratch, &supervisor);
        runtime.block_on(async {
            let token = CancellationToken::new;
            sink.actor
                .ensure_main_version(WORKSPACE_ID.into(), 1, Arc::new(NoFaults), token())
                .await
                .expect("main version");
            let input = dohc_engine_domain::WriteText {
                workspace_id: WORKSPACE_ID.into(),
                version_id: VERSION_ID.into(),
                object_id: "object".into(),
                path: "note.md".into(),
                text: "from dohc".into(),
                moment_id: "moment".into(),
                metadata_origin: "api".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 10,
                request_id: None,
            };
            sink.actor
                .versioned_text_publish(
                    input,
                    scratch.path().into(),
                    dohc_engine_runtime::WriteConditions::default(),
                    None,
                    Arc::new(sink.self_writes.clone()),
                    Arc::new(NoFaults),
                    token(),
                )
                .await
                .expect("write from dohc");
        });

        if route == "batch" {
            let candidate = AddedTextCandidate {
                path: "note.md",
                media_type: "text/markdown",
            };
            let read = PreparedTextContent {
                text: String::from_utf8(seen.to_vec()).expect("text"),
                size: seen.len() as u64,
                sha256: hex_sha256(seen),
            };
            let batch = vec![sink.prepared_text_capture(candidate, read)];
            assert!(matches!(
                sink.commit_added_text_batch(batch),
                BatchIngestResult::Committed(_)
            ));
        } else if route == "known file" {
            // Capture read this edit before dohc's write and commits it after.
            let text = String::from_utf8(seen.to_vec()).expect("text");
            let provenance = sink.provenance.for_path("note.md");
            let provenance = provenance.for_ingest(IngestReason::Changed);
            sink.ingest_text("note.md", text, &hex_sha256(seen), true, provenance)
                .expect("late commit");
        } else {
            write_file(scratch.path(), "note.md", seen);
            sink.ingest("note.md", 0, "", "text/markdown", IngestReason::Added)
                .expect("first look");
        }
        let recorded = if route == "binary" {
            binary_head(&db, "note.md")
        } else {
            snapshot(&db, "note.md").map(|head| hex_sha256(head.text.as_bytes()))
        };
        assert_eq!(recorded, Some(hex_sha256(seen)), "{route}: recorded");

        write_file(scratch.path(), "note.md", b"from dohc");
        ingest(&mut sink, "note.md").expect("dohc's bytes again");
        if binary_head(&db, "note.md").is_some()
            || snapshot(&db, "note.md").is_none_or(|head| head.text != "from dohc")
        {
            missed.push(route);
        }
        drop(sink);
        supervisor.close(&db).expect("close actor");
    }
    assert!(missed.is_empty(), "dohc's bytes not recorded: {missed:?}");
}

/// Such a file stopped being readable after the scan listed it, and a
/// non-ownable read would record its deletion.
#[test]
fn a_tracked_file_that_outgrew_its_limit_is_read_again_later() {
    let scratch = ScratchDir::new().expect("scratch");
    let root = scratch.path().canonicalize().expect("canonical root");
    let film = std::fs::File::create(root.join("film.mov")).expect("create film");
    film.set_len(dohc_engine_storage::MAX_BLOB_BYTES as u64 + 1)
        .expect("grow film");
    let read = |tracked| {
        read_contained_current(&root, &root, "film.mov", "video/quicktime", None, || {
            Ok(tracked)
        })
    };
    assert!(matches!(read(false), Ok(CurrentContent::NonOwnable)));
    assert!(matches!(read(true), Err(READ_FAILED)));
}
