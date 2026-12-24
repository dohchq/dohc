use super::*;
#[cfg(any(windows, target_os = "macos"))]
use dohc_engine_collab::DocKey;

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

/// `a.md` captured as `alpha`, then renamed to `A.md` and saved as `text`,
/// with the plan's note of it.
#[cfg(any(windows, target_os = "macos"))]
fn respelled(
    scratch: &ScratchDir,
    supervisor: &WorkspaceSupervisor,
    text: &[u8],
) -> (PathBuf, StoreCaptureSink, String, Respelling) {
    let (db, mut sink) = sink_for(scratch, supervisor);
    write_file(scratch.path(), "a.md", b"alpha");
    ingest(&mut sink, "a.md").expect("capture");
    let object = object_at(&db, "a.md").expect("captured file");
    std::fs::rename(scratch.path().join("a.md"), scratch.path().join("A.md")).expect("rename");
    write_file(scratch.path(), "A.md", text);
    let to = Respelling {
        path: "A.md".to_owned(),
        sha256: hex_sha256(text),
        seen_sha256: Some(hex_sha256(b"alpha")),
    };
    (db, sink, object, to)
}

/// Retiring the old name of an edited file fails, and its new name would then
/// be a second file for good. So capture waits for what settles by itself, and
/// the file is one file after.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_waits_for_what_will_settle() {
    let sha = hex_sha256(b"alpha");
    let rows = [
        (
            "a write waits",
            format!(
                "INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
                 preimage_present, target_generation, created_at_ms, workspace_id) \
                 VALUES ('waiting', 'a.md', '{sha}', 0, 99, 12, '{WORKSPACE_ID}')"
            ),
            "DELETE FROM materialization_jobs",
        ),
        (
            "History can't be written",
            "CREATE TRIGGER full BEFORE INSERT ON moments \
             BEGIN SELECT RAISE(ABORT, 'full'); END"
                .to_owned(),
            "DROP TRIGGER full",
        ),
        ("an editor has it open", String::new(), ""),
        ("it was renamed again", String::new(), ""),
        ("the disk stores another name", String::new(), ""),
    ];
    for (case, waits, settles) in rows {
        let scratch = ScratchDir::new().expect("scratch");
        let supervisor = WorkspaceSupervisor::new();
        let (db, mut sink, object, to) = respelled(&scratch, &supervisor, b"edited");
        let conn = Connection::open(&db).expect("open the store");
        conn.execute_batch(&waits).expect(case);
        let open = (case == "an editor has it open").then(|| {
            let key = DocKey::new(WORKSPACE_ID, VERSION_ID, &object).expect("key");
            sink.leases.acquire(&key).expect("lease")
        });
        let mut planned = to.clone();
        match case {
            "it was renamed again" => planned.path = "a.MD".to_owned(),
            "the disk stores another name" => {
                planned.path = "Other.md".to_owned();
                write_file(scratch.path(), "Other.md", b"edited");
            }
            _ => {}
        }
        assert_eq!(
            sink.retire_respelled("a.md", &planned),
            Ok(RespelledRetire::Waits),
            "{case}"
        );
        assert_eq!(object_at(&db, "a.md").as_ref(), Some(&object), "{case}");
        assert_eq!(object_at(&db, "A.md"), None, "{case}");

        conn.execute_batch(settles).expect(case);
        drop(open);
        let writes = sink.self_writes.clone();
        writes.record(WORKSPACE_ID, "a.md", "written");
        assert_eq!(
            sink.retire_respelled("a.md", &to),
            Ok(RespelledRetire::Retired),
            "{case}"
        );
        assert!(!writes.consume(WORKSPACE_ID, "a.md", "written"), "{case}");
        ingest(&mut sink, "A.md").expect(case);
        drop((conn, sink));
        supervisor.close(&db).expect("close actor");
        assert_eq!(object_at(&db, "a.md"), None, "{case}");
        assert_eq!(object_at(&db, "A.md"), Some(object), "{case}");
        assert_eq!(snapshot(&db, "A.md").expect("text").text, "edited");
        assert_eq!(moment_count(&db, "A.md"), 2, "{case}: a rename, an edit");
    }
}

/// What History can't record as a rename keeps the old handling: text that did
/// not change moves to the new name. With new text the old name stays, and
/// capture is told so.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_that_is_no_rename_only_retires_the_same_text() {
    let held = "INSERT INTO held_outside_changes (workspace_id, version_id, object_id, path, \
         observed_sha256, observed_size, first_observed_at_ms, observed_at_ms) \
         SELECT workspace_id, version_id, object_id, path, blob_sha256, 5, 12, 12 FROM snapshots";
    let conflict = "INSERT INTO conflicts (workspace_id, conflict_id, path, target_version_id, \
         source_version_id, created_at_ms, updated_at_ms, status, chosen_from, metadata_origin, \
         base_exists, base_path, current_exists, current_path, incoming_exists, incoming_path) \
         SELECT workspace_id, 'conflict', path, version_id, 'draft', 12, 12, 'open', 'current', \
         'merge', 0, path, 0, path, 1, path FROM path_aliases";
    // A recovered copy, refused because another program's file is there.
    let recovered = "UPDATE moments SET metadata_correlation_id = 'ydoc-local-recovery:1'; \
         UPDATE snapshots SET metadata_origin = 'ydoc'; \
         INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
         preimage_present, target_generation, created_at_ms, workspace_id, operation, status) \
         SELECT 'sync-mat_' || moment_id, path, after_blob_sha256, 0, moment_order, 12, \
         workspace_id, 'write', 'conflict' FROM moments";
    for text in [&b"alpha"[..], b"edited"] {
        let same = text == b"alpha";
        for (case, rows) in [
            ("several old names", ""),
            ("a newer head", ""),
            ("A.md", ""),
            ("a.md", ""),
            ("a held change", held),
            ("an open conflict", conflict),
            ("a file that never was on disk", recovered),
        ] {
            let scratch = ScratchDir::new().expect("scratch");
            let supervisor = WorkspaceSupervisor::new();
            let (db, mut sink, object, mut to) = respelled(&scratch, &supervisor, text);
            let conn = Connection::open(&db).expect("open the store");
            conn.execute_batch(rows).expect(case);
            match case {
                "several old names" => to.seen_sha256 = None,
                "a newer head" => to.seen_sha256 = Some(hex_sha256(b"older")),
                "A.md" | "a.md" => {
                    drop(sink);
                    let untracked =
                        format!("version = 1\n[[rule]]\npath = \"{case}\"\ntracked = false\n");
                    write_file(scratch.path(), ".dohc/files.toml", untracked.as_bytes());
                    sink = sink_for(&scratch, &supervisor).1;
                }
                _ => {}
            }
            assert_eq!(sink.retire_respelled("a.md", &to).is_ok(), same, "{case}");
            assert_eq!(object_at(&db, "a.md"), (!same).then_some(object), "{case}");
            assert_eq!(object_at(&db, "A.md"), None, "{case}");
        }
    }
}

/// A file History has stays in it under its new spelling when a rule for
/// another spelling leaves out new files.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_stays_in_history_under_a_rule_for_another() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, sink, _, mut to) = respelled(&scratch, &supervisor, b"alpha");
    drop(sink);
    to.seen_sha256 = None;
    write_file(
        scratch.path(),
        ".dohc/files.toml",
        b"[[rule]]\npath = \"*.MD\"\ntracked = false\n",
    );
    write_file(scratch.path(), "new.md", b"new");
    let mut sink = sink_for(&scratch, &supervisor).1;
    assert_eq!(
        sink.retire_respelled("a.md", &to),
        Ok(RespelledRetire::Retired)
    );
    ingest(&mut sink, "A.md").expect("the new spelling");
    ingest(&mut sink, "new.md").expect("a new file");
    assert_eq!(object_at(&db, "a.md"), None);
    assert!(object_at(&db, "A.md").is_some());
    assert_eq!(object_at(&db, "new.md"), None);
}

/// A rule for another spelling still covers a file whose bytes are not those
/// History has under the old name, which stays.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_with_other_bytes_stays_out_under_a_rule_for_another() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, sink, object, mut to) = respelled(&scratch, &supervisor, b"edited");
    drop(sink);
    to.seen_sha256 = None;
    Connection::open(&db)
        .expect("open the store")
        .execute_batch("UPDATE snapshots SET metadata_origin = 'api'")
        .expect("a file from elsewhere");
    write_file(
        scratch.path(),
        ".dohc/files.toml",
        b"[[rule]]\npath = \"*.MD\"\ntracked = false\n",
    );
    let mut sink = sink_for(&scratch, &supervisor).1;
    assert_eq!(
        sink.retire_respelled("a.md", &to),
        Ok(RespelledRetire::Retired)
    );
    ingest(&mut sink, "A.md").expect("the new spelling");
    assert_eq!(object_at(&db, "a.md"), Some(object));
    assert_eq!(object_at(&db, "A.md"), None);
}

/// A head capture does not count as on disk stays, and so does what is held or
/// waits for its file: renamed only in case, the file is still there.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_leaves_what_waits_for_the_file() {
    let waits = "UPDATE snapshots SET metadata_origin = 'api'; \
         INSERT INTO capture_file_holds SELECT workspace_id, version_id, object_id, path, \
         blob_sha256, 5, 'ydoc-resolution-not-representable', 12, 1, 0 FROM snapshots; \
         INSERT INTO held_outside_changes (workspace_id, version_id, object_id, path, \
         observed_sha256, observed_size, first_observed_at_ms, observed_at_ms) \
         SELECT workspace_id, version_id, object_id, path, blob_sha256, 5, 12, 12 FROM snapshots; \
         INSERT INTO materialization_jobs (job_id, target_path, content_sha256, \
         preimage_present, preimage_sha256, target_generation, created_at_ms, workspace_id) \
         SELECT 'version-switch-1', path, blob_sha256, 1, blob_sha256, 1, 12, workspace_id \
         FROM snapshots";
    let left = "SELECT count(*) FROM materialization_jobs j \
         JOIN capture_file_holds h ON h.path = j.target_path \
         JOIN held_outside_changes o ON o.path = j.target_path \
         WHERE j.status = 'pending' AND j.preimage_present = 1 AND j.target_path = 'a.md'";
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink, object, mut to) = respelled(&scratch, &supervisor, b"edited");
    to.seen_sha256 = None;
    let conn = Connection::open(&db).expect("open the store");
    conn.execute_batch(waits).expect("what waits");
    assert_eq!(
        sink.retire_respelled("a.md", &to),
        Ok(RespelledRetire::Retired)
    );
    assert_eq!(object_at(&db, "a.md"), Some(object));
    let left: i64 = conn.query_row(left, [], |row| row.get(0)).expect("count");
    assert_eq!(left, 1);
}

/// Capture deletes a file of its own once it can't take in the content, and a
/// rename would make the file capture's.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_with_content_capture_cannot_take_in_deletes_nothing() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let big = vec![b'a'; MAX_CAPTURE_TEXT_BYTES as usize + 1];
    let (db, mut sink, object, to) = respelled(&scratch, &supervisor, &big);
    assert!(sink.retire_respelled("a.md", &to).is_err());
    ingest(&mut sink, "A.md").expect("too big");
    assert_eq!(object_at(&db, "a.md"), Some(object));
    assert_eq!(object_at(&db, "A.md"), None);
}

/// A device whose disk tells case apart can have two files with names this
/// disk can't. The one that is not on disk here stays.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_that_is_another_file_leaves_both() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink, object, to) = respelled(&scratch, &supervisor, b"edited");
    ingest(&mut sink, "A.md").expect("the other file");
    let other = object_at(&db, "A.md").expect("the other file");
    assert_ne!(other, object);
    assert!(sink.retire_respelled("a.md", &to).is_err());
    assert_eq!(object_at(&db, "a.md"), Some(object));
    assert_eq!(object_at(&db, "A.md"), Some(other));
}
