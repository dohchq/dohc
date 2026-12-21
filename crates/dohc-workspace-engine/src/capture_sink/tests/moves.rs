use super::*;

fn pair(from: &str, to: &str, seen: &[u8]) -> MovePair {
    MovePair {
        from: from.to_owned(),
        to: to.to_owned(),
        size: seen.len() as u64,
        sha256: hex_sha256(seen),
        media_type: "text/markdown".to_owned(),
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
        sink.move_seen(&pair("notes/a.md", "archive/a.md", b"alpha")),
        MoveOutcome {
            to: Ok(IngestOutcome::Captured {
                size: 5,
                sha256: hex_sha256(b"alpha"),
            }),
            from: Ok(RetireOutcome::Retired),
            moved: true,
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

    let outcome = sink.move_seen(&pair("notes/a.md", "archive/a.md", b"alpha"));
    assert!(!outcome.moved);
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

    let outcome = sink.move_seen(&pair("notes/a.md", "archive/a.md", b"alpha"));
    assert!(!outcome.moved);
    assert!(matches!(outcome.to, Ok(IngestOutcome::Captured { .. })));

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(object_at(&db, "notes/a.md"), Some(object.clone()));
    let copy = object_at(&db, "archive/a.md").expect("copied file");
    assert_ne!(copy, object, "the copy is a new file");
}
