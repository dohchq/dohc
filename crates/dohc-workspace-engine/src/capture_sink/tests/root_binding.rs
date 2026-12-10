use super::*;

fn try_symlink_file(link: &Path, target: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        std::os::windows::fs::symlink_file(target, link).is_ok()
    }
}

#[test]
fn scanned_name_that_normalizes_to_a_different_key_is_refused() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    write_file(scratch.path(), "a/b.md", b"real");
    ingest(&mut sink, "a/b.md").expect("capture the real file");
    // A literal `a%2fb.md` on disk decodes to the same durable key as the
    // real `a/b.md`; capturing or retiring through it would clobber the
    // real file's head.
    write_file(scratch.path(), "a%2fb.md", b"evil");

    assert_eq!(
        ingest(&mut sink, "a%2fb.md").expect("refused, settled"),
        IngestOutcome::NotOwned
    );
    sink.retire("a%2fb.md").expect("refused retire is a no-op");

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(
        snapshot(&db, "a/b.md").expect("real head intact").text,
        "real"
    );
    assert_eq!(moment_count(&db, "a/b.md"), 1);
}

#[test]
fn symlink_leaf_swap_is_refused_and_retired() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let outside_scratch = ScratchDir::new().expect("outside scratch");
    let outside = outside_scratch.path().join("outside-target.md");
    std::fs::write(&outside, b"outside secret").expect("outside fixture");
    write_file(scratch.path(), "swap.md", b"honest");
    ingest(&mut sink, "swap.md").expect("seed ingest");

    // Swap the regular file for a symlink pointing outside the workspace
    // (the TOCTOU the no-follow reopen defends against).
    std::fs::remove_file(scratch.path().join("swap.md")).expect("remove original");
    let made = try_symlink_file(&scratch.path().join("swap.md"), &outside);
    if !made {
        eprintln!("note: symlink creation unavailable on this host; asserting the absent path");
    }
    // Symlink leaf (or, without symlink privilege, the now-absent path):
    // either way the path stopped being engine-ownable and must be retired
    // without ever reading the target's bytes.
    assert_eq!(
        ingest(&mut sink, "swap.md").expect("refused"),
        IngestOutcome::NotOwned
    );

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert!(snapshot(&db, "swap.md").is_none());
}

#[test]
fn captured_root_refuses_a_different_directory_at_the_same_path() {
    // Keep the database outside the capture root so the root can move
    // while its workspace actor remains open.
    let store_scratch = ScratchDir::new().expect("store scratch");
    let capture_scratch = ScratchDir::new().expect("capture scratch");
    let root = capture_scratch.path().to_path_buf();
    let moved_root = root.with_file_name(format!(
        "{}-moved",
        root.file_name().expect("root name").to_string_lossy()
    ));
    let db = dohc_engine_testkit::engine_db_path(&store_scratch).expect("engine db path");
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 1).expect("open actor").actor;
    write_file(&root, "first.md", b"first");
    let mut sink = StoreCaptureSink::new(bound_sink_params(
        actor,
        WORKSPACE_ID,
        VERSION_ID,
        &root,
        10,
    ));

    // The first read binds this reconcile generation to the original
    // directory object, not merely to its canonical pathname.
    ingest(&mut sink, "first.md").expect("seed captured root");
    let original_root = sink.captured_root().expect("original root binding");
    std::fs::rename(&root, &moved_root).expect("move original capture root");
    std::fs::create_dir(&root).expect("recreate capture root at the same path");
    write_file(&root, "replacement.md", b"replacement workspace content");

    let candidates = [AddedTextCandidate {
        path: "replacement.md",
        media_type: "text/markdown",
    }];
    let parallel = prepare_added_text_prefix_parallel(&root, original_root, &candidates);
    let single = ingest(&mut sink, "replacement.md");
    let prepared = sink.prepared_text_capture(
        candidates[0],
        PreparedTextContent {
            text: "must not commit".to_owned(),
            size: 15,
            sha256: hex_sha256(b"must not commit"),
        },
    );
    let batch = sink.commit_added_text_batch(vec![prepared]);
    let policy_retire = sink.retire_policy_excluded("first.md");

    std::fs::remove_dir_all(&root).expect("remove replacement capture root");
    std::fs::rename(&moved_root, &root).expect("restore original capture root");
    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert!(matches!(
        parallel,
        PreparedTextPrefix::RootMismatch { attempted: 1 }
    ));
    assert_eq!(single, Err(ESCAPES_ROOT));
    assert_eq!(batch, BatchIngestResult::Uncertain { attempted: 1 });
    assert_eq!(policy_retire, Err(ESCAPES_ROOT));
    assert_eq!(moment_count(&db, "replacement.md"), 0);
    assert_eq!(
        snapshot(&db, "first.md").expect("head retained").text,
        "first"
    );
}

#[cfg(unix)]
#[test]
fn fifo_leaf_neither_blocks_nor_captures() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let fifo_path = scratch.path().join("pipe.md");
    // The workspace forbids unsafe code, so shell out to coreutils
    // instead of calling libc::mkfifo directly.
    let made = std::process::Command::new("mkfifo")
        .arg(&fifo_path)
        .status()
        .map(|status| status.success())
        .unwrap_or(false);
    assert!(made, "mkfifo unavailable on this unix host");

    // The advisory lstat rejects the at-rest FIFO; the O_NONBLOCK open is
    // what guarantees a FIFO swapped in after that check cannot hang the
    // worker — exercise it directly.
    assert!(matches!(
        open_no_follow(&fifo_path),
        NoFollowOpen::Opened(_) | NoFollowOpen::Failed
    ));
    assert_eq!(
        ingest(&mut sink, "pipe.md").expect("fifo is not ownable"),
        IngestOutcome::NotOwned
    );

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(moment_count(&db, "pipe.md"), 0);
}
