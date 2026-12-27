use super::*;

#[test]
fn a_batch_commits_only_the_prefix_before_a_missing_file() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let ops = ["first.md", "missing.md", "last.md"].map(|path| CaptureOp::Ingest {
        path: path.to_owned(),
        size: 1,
        sha256: hex_sha256(b"x"),
        mtime_ms: 0,
        media_type: "text/markdown",
        reason: IngestReason::Added,
    });
    write_file(scratch.path(), "first.md", b"x");
    write_file(scratch.path(), "last.md", b"x");
    assert_eq!(sink.ingest_batch(&ops[1..]), None);
    assert_eq!(
        sink.ingest_batch(&ops),
        Some(BatchIngestResult::Committed(vec![Ok(
            IngestOutcome::Captured {
                size: 1,
                sha256: hex_sha256(b"x"),
            }
        )]))
    );
    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(moment_count(&db, "first.md"), 1);
    assert_eq!(moment_count(&db, "last.md"), 0);
}

#[test]
fn held_text_clears_suppression_but_held_binary_preserves_it() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (_, sink) = sink_for(&scratch, &supervisor);
    for (kind, keep) in [(IngestKind::Text, false), (IngestKind::Binary, true)] {
        let path = "note.md";
        sink.self_writes.record(WORKSPACE_ID, path, "pending");
        let held = RuntimeError::CaptureFileHeld {
            path: path.to_owned(),
        };
        assert_eq!(
            sink.ingest_error(path, 3, "new".to_owned(), kind, held),
            Ok(IngestOutcome::Held {
                size: 3,
                sha256: "new".to_owned()
            })
        );
        assert_eq!(
            sink.self_writes.consume(WORKSPACE_ID, path, "pending"),
            keep
        );
    }
}

#[test]
fn only_outside_writes_keep_their_author_while_a_session_is_live() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (_, mut sink) = sink_for(&scratch, &supervisor);
    for (reason, size, expected) in [
        (CAPTURE_NEW_FILE_LIVE, 0, IngestOutcome::Deferred),
        (CAPTURE_NEW_FILE_LIVE, 1, IngestOutcome::WriteDeferred),
        (
            CAPTURE_WRITE_WAITS_FOR_SESSION,
            0,
            IngestOutcome::WriteDeferred,
        ),
        (CAPTURE_WAITS_FOR_PULL, 1, IngestOutcome::Deferred),
    ] {
        let path = "note.md";
        sink.author_json = Some("original".to_owned());
        let error = RuntimeError::Sync(RetryableState { reason });
        let outcome = sink.ingest_error(path, size, "seen".to_owned(), IngestKind::Text, error);
        let deferred = expected == IngestOutcome::WriteDeferred;
        assert_eq!(outcome, Ok(expected));
        sink.author_json = None;
        assert_eq!(
            sink.author_for_write(path, "seen").as_deref(),
            deferred.then_some("original")
        );
        assert_eq!(sink.author_for_write(path, "other"), None);
        assert_eq!(sink.take_deferred_writes().contains_key(path), deferred);
    }
}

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
fn a_file_past_the_cap_keeps_the_version_history_has() {
    // Pins the sink wiring directly. The rpc test covers the same rule end to
    // end, but only while the driver keeps offering that path. This test does
    // not depend on the driver at all.
    //
    // Retiring a head here would delete the file on every other computer,
    // while it is still on this one. The scan keeps following an ordinary
    // file, so its deletion is seen. A settled Y.Doc past
    // MAX_CAPTURE_TEXT_BYTES arrives the same way, as the engine's own output.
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
        IngestOutcome::Captured { .. }
    ));

    for path in ["notes/settled.md", "notes/plain.md"] {
        assert!(sink.unchanged_non_ownable.contains(path), "{path}");
        assert!(sink.outgrown.contains(path), "{path}");
    }
    assert!(
        snapshot(&db, "notes/settled.md").is_some(),
        "a settled Y.Doc head must survive a not-engine-ownable ingest"
    );
    assert_eq!(
        snapshot(&db, "notes/plain.md").map(|head| head.text),
        Some("plain body".to_owned())
    );

    // A file that is really gone is still deleted.
    std::fs::remove_file(scratch.path().join("notes/plain.md")).expect("delete");
    sink.retire_seen("notes/plain.md", "advisory-sha")
        .expect("retire");
    assert!(snapshot(&db, "notes/plain.md").is_none());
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
            sink.ingest_text("note.md", text, hex_sha256(seen), true, provenance)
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
    assert!(matches!(read(false), Ok(CurrentContent::TooLarge)));
    assert!(matches!(read(true), Err(READ_FAILED)));
}

/// The file grew past the cap after the scan read it, so the scan's size and
/// hash are not the file's. The next scan looks again.
#[test]
fn a_file_that_outgrew_the_cap_after_the_scan_is_read_again_later() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    write_file(scratch.path(), "a.md", b"alpha");
    ingest(&mut sink, "a.md").expect("capture");
    let big = vec![b'a'; MAX_CAPTURE_TEXT_BYTES as usize + 1];
    write_file(scratch.path(), "a.md", &big);
    let seen = sink.ingest("a.md", 4, "sha", "text/markdown", IngestReason::Changed);
    assert_eq!(seen, Err(READ_FAILED));
    assert!(!sink.outgrown.contains("a.md"));
    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(snapshot(&db, "a.md").expect("older version").text, "alpha");
}

/// A large file can have another name by the time capture reads it. Its older
/// version stays until a scan has looked for that name.
#[test]
fn a_large_file_that_is_gone_when_capture_reads_it_is_not_deleted_yet() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    for (path, cap) in [
        ("film.mov", MAX_CAPTURE_BINARY_BYTES),
        (".env", MAX_CAPTURE_SECRET_BYTES),
    ] {
        write_file(scratch.path(), path, b"older");
        ingest(&mut sink, path).expect("capture");
        std::fs::remove_file(scratch.path().join(path)).expect("rename");
        let seen = sink.ingest(path, cap + 1, "sha", "text/plain", IngestReason::Changed);
        assert_eq!(seen, Err(READ_FAILED), "{path}");
        let head = sink.file_head(path, path == ".env").expect("head");
        assert!(head.is_some(), "{path}");
        // One that never grew is deleted at once.
        let seen = sink.ingest(path, 5, "sha", "text/plain", IngestReason::Changed);
        assert_eq!(seen, Ok(IngestOutcome::NotOwned), "{path}");
    }
    drop(sink);
    supervisor.close(&db).expect("close actor");
}

/// Another device's version counts as on this disk only when capture saw it
/// here before the file grew. One still on its way must not be deleted with
/// the file.
#[test]
fn a_file_that_outgrew_the_cap_owns_only_a_version_that_was_on_this_disk() {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .build()
        .expect("runtime");
    for (last_seen, gone) in [(&b"an earlier one"[..], false), (b"sent", true)] {
        let scratch = ScratchDir::new().expect("scratch");
        let supervisor = WorkspaceSupervisor::new();
        let (db, mut sink) = sink_for(&scratch, &supervisor);
        runtime
            .block_on(sink.actor.ensure_main_version(
                WORKSPACE_ID.into(),
                1,
                Arc::new(NoFaults),
                CancellationToken::new(),
            ))
            .expect("main version");
        let mut store = dohc_engine_storage::EngineStore::open(&db, 1).expect("store");
        store
            .write_with(&NoFaults, |tx| {
                dohc_engine_domain::store::write_text_in_tx(
                    tx,
                    &dohc_engine_domain::WriteText {
                        workspace_id: WORKSPACE_ID.to_owned(),
                        version_id: VERSION_ID.to_owned(),
                        object_id: "obj-sent".to_owned(),
                        path: "sent.md".to_owned(),
                        text: "sent".to_owned(),
                        moment_id: "m-sent".to_owned(),
                        metadata_origin: "sync".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2,
                        request_id: None,
                    },
                )
                .map(|_| ())
            })
            .expect("another device's version");
        drop(store);

        let big = vec![b'x'; MAX_CAPTURE_TEXT_BYTES as usize + 1];
        write_file(scratch.path(), "sent.md", &big);
        sink.outgrown_from
            .insert("sent.md".to_owned(), hex_sha256(last_seen));
        ingest(&mut sink, "sent.md").expect("too big");
        std::fs::remove_file(scratch.path().join("sent.md")).expect("delete");
        sink.retire_seen("sent.md", &hex_sha256(&big))
            .expect("retire");
        drop(sink);
        supervisor.close(&db).expect("close actor");
        assert_eq!(snapshot(&db, "sent.md").is_none(), gone);
    }
}
