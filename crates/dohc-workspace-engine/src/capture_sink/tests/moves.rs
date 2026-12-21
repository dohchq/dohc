use super::*;

/// The pair a scan would plan for the file now at `to`, which held `seen`
/// when capture last saw it at `from`.
fn pair(root: &Path, from: &str, to: &str, seen: &[u8]) -> MovePair {
    let file = std::fs::File::open(root.join(to)).expect("open the moved file");
    let metadata = file.metadata().expect("its metadata");
    MovePair {
        from: from.to_owned(),
        to: to.to_owned(),
        size: seen.len() as u64,
        sha256: hex_sha256(seen),
        media_type: "text/markdown".to_owned(),
        file_identity: FileIdentity::of_file(&file).expect("an identity"),
        mtime_ms: metadata
            .modified()
            .ok()
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |since| since.as_millis() as i64),
    }
}

/// Wait until a file made in `folder` now is born after `born`, so a file
/// made again at a freed inode has another birth time.
fn wait_for_a_later_birth(folder: &Path, born: Option<std::time::SystemTime>) {
    let Some(born) = born else { return };
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    // A fresh name each pass: Windows gives a file made where another was
    // just removed that file's creation time.
    for attempt in 0_u32.. {
        let probe = folder.join(format!("birth-probe-{attempt}"));
        std::fs::write(&probe, b"").expect("probe");
        let later = std::fs::metadata(&probe)
            .and_then(|meta| meta.created())
            .is_ok_and(|probe_born| probe_born > born);
        std::fs::remove_file(&probe).expect("remove the probe");
        if later {
            return;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "no file was born after the old one"
        );
    }
}

fn object_at(db: &Path, path: &str) -> Option<String> {
    Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .expect("read connection")
        .query_row(
            "SELECT object_id FROM path_aliases WHERE workspace_id = ?1 AND path = ?2",
            [WORKSPACE_ID, path],
            |row| row.get(0),
        )
        .optional()
        .expect("alias query")
}

fn captured(scratch: &ScratchDir, sink: &mut StoreCaptureSink, db: &Path) -> String {
    write_file(scratch.path(), "notes/a.md", b"alpha");
    ingest(sink, "notes/a.md").expect("capture");
    object_at(db, "notes/a.md").expect("captured file")
}

#[test]
fn a_move_capture_saw_keeps_the_file_and_its_history() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let object = captured(&scratch, &mut sink, &db);
    std::fs::create_dir_all(scratch.path().join("archive")).expect("folder");
    std::fs::rename(
        scratch.path().join("notes/a.md"),
        scratch.path().join("archive/a.md"),
    )
    .expect("move the file");

    assert_eq!(
        sink.move_seen(&pair(
            scratch.path(),
            "notes/a.md",
            "archive/a.md",
            b"alpha"
        )),
        MoveOutcome {
            to: Ok(IngestOutcome::Captured {
                size: 5,
                sha256: hex_sha256(b"alpha"),
            }),
            from: Ok(RetireOutcome::Retired),
        }
    );

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(object_at(&db, "archive/a.md"), Some(object));
    assert_eq!(object_at(&db, "notes/a.md"), None);
    assert_eq!(moment_count(&db, "archive/a.md"), 1, "one rename");
    assert_eq!(moment_count(&db, "notes/a.md"), 1, "the first write");
}

#[test]
fn a_move_that_changed_the_bytes_is_an_add_and_a_delete() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let object = captured(&scratch, &mut sink, &db);
    std::fs::remove_file(scratch.path().join("notes/a.md")).expect("delete");
    write_file(scratch.path(), "archive/a.md", b"alpha, edited");

    let outcome = sink.move_seen(&pair(
        scratch.path(),
        "notes/a.md",
        "archive/a.md",
        b"alpha",
    ));
    assert_eq!(
        outcome.to,
        Ok(IngestOutcome::Captured {
            size: 13,
            sha256: hex_sha256(b"alpha, edited"),
        })
    );
    assert_eq!(outcome.from, Ok(RetireOutcome::Retired));

    drop(sink);
    supervisor.close(&db).expect("close actor");
    let added = object_at(&db, "archive/a.md").expect("added file");
    assert_ne!(added, object, "a new file");
    assert_eq!(object_at(&db, "notes/a.md"), None);
}

#[test]
fn a_copy_is_not_a_move() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let object = captured(&scratch, &mut sink, &db);
    write_file(scratch.path(), "archive/a.md", b"alpha");

    let outcome = sink.move_seen(&pair(
        scratch.path(),
        "notes/a.md",
        "archive/a.md",
        b"alpha",
    ));
    assert!(matches!(outcome.to, Ok(IngestOutcome::Captured { .. })));
    assert!(outcome.from.is_err(), "the original is still there");

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(object_at(&db, "notes/a.md"), Some(object.clone()));
    let copy = object_at(&db, "archive/a.md").expect("copied file");
    assert_ne!(copy, object, "the copy is a new file");
}

/// The file at the new path is no longer the one the scan found there, as
/// after a save that wrote the same bytes to a new file. History keeps the
/// old file's record apart from the new one.
#[test]
fn a_new_file_with_the_same_bytes_is_not_a_move() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let object = captured(&scratch, &mut sink, &db);
    std::fs::create_dir_all(scratch.path().join("archive")).expect("folder");
    std::fs::rename(
        scratch.path().join("notes/a.md"),
        scratch.path().join("archive/a.md"),
    )
    .expect("move the file");
    let seen = pair(scratch.path(), "notes/a.md", "archive/a.md", b"alpha");
    let moved = scratch.path().join("archive/a.md");
    let mtime = std::fs::metadata(&moved)
        .and_then(|meta| meta.modified())
        .expect("mtime");
    let born = std::fs::metadata(&moved).and_then(|meta| meta.created());
    std::fs::remove_file(&moved).expect("delete");
    // Linux may give the new file the freed inode, born in the same tick
    // of an older kernel's clock unless this waits one out.
    wait_for_a_later_birth(&scratch.path().join("archive"), born.ok());
    write_file(scratch.path(), "archive/a.md", b"alpha");
    std::fs::File::options()
        .write(true)
        .open(&moved)
        .and_then(|file| file.set_modified(mtime))
        .expect("keep the mtime");

    let outcome = sink.move_seen(&seen);
    assert!(matches!(outcome.to, Ok(IngestOutcome::Captured { .. })));
    assert_eq!(outcome.from, Ok(RetireOutcome::Retired));

    drop(sink);
    supervisor.close(&db).expect("close actor");
    let added = object_at(&db, "archive/a.md").expect("added file");
    assert_ne!(added, object, "a new file");
    assert_eq!(object_at(&db, "notes/a.md"), None);
}

/// A file that has another name too is not taken for a move.
#[test]
fn a_file_with_a_second_name_is_not_a_move() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let object = captured(&scratch, &mut sink, &db);
    std::fs::create_dir_all(scratch.path().join("archive")).expect("folder");
    std::fs::rename(
        scratch.path().join("notes/a.md"),
        scratch.path().join("archive/a.md"),
    )
    .expect("move the file");
    let seen = pair(scratch.path(), "notes/a.md", "archive/a.md", b"alpha");
    std::fs::hard_link(
        scratch.path().join("archive/a.md"),
        scratch.path().join("archive/b.md"),
    )
    .expect("a second name");

    let outcome = sink.move_seen(&seen);
    assert!(matches!(outcome.to, Ok(IngestOutcome::Captured { .. })));
    assert_eq!(outcome.from, Ok(RetireOutcome::Retired));

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_ne!(object_at(&db, "archive/a.md"), Some(object));
}
