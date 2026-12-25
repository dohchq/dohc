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
fn a_move_past_the_cap_takes_the_version_history_has() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let object = captured(&scratch, &mut sink, &db);
    let big = vec![b'a'; MAX_CAPTURE_TEXT_BYTES as usize + 1];
    write_file(scratch.path(), "notes/a.md", &big);
    ingest(&mut sink, "notes/a.md").expect("too big");
    std::fs::rename(
        scratch.path().join("notes/a.md"),
        scratch.path().join("notes/b.md"),
    )
    .expect("move the file");

    let outcome = sink.move_seen(&pair(scratch.path(), "notes/a.md", "notes/b.md", &big));
    assert!(matches!(outcome.to, Ok(IngestOutcome::Captured { .. })));
    assert_eq!(outcome.from, Ok(RetireOutcome::Retired));
    assert!(sink.outgrown.contains("notes/b.md"));

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(object_at(&db, "notes/b.md"), Some(object));
    assert_eq!(object_at(&db, "notes/a.md"), None);
    assert_eq!(
        snapshot(&db, "notes/b.md").expect("older version").text,
        "alpha"
    );
}

/// A file the scan did not hash, and a protected one, take their older version
/// along too.
#[test]
fn a_move_past_the_cap_follows_what_the_scan_did_not_read_and_protected_files() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    captured(&scratch, &mut sink, &db);
    write_file(scratch.path(), ".env", b"TOKEN=alpha");
    ingest(&mut sink, ".env").expect("secret capture");
    let rename = |from: &str, to: &str, bytes: &[u8]| {
        std::fs::rename(scratch.path().join(from), scratch.path().join(to)).expect("rename");
        write_file(scratch.path(), to, bytes);
        pair(scratch.path(), from, to, bytes)
    };

    let big = vec![b'a'; MAX_CAPTURE_TEXT_BYTES as usize + 1];
    let mut unread = rename("notes/a.md", "notes/b.md", &big);
    unread.sha256 = String::new();
    let outcome = sink.move_seen(&unread);
    assert!(matches!(outcome.to, Ok(IngestOutcome::Captured { .. })));
    assert_eq!(outcome.from, Ok(RetireOutcome::Retired));

    let big = vec![b'a'; MAX_CAPTURE_SECRET_BYTES as usize + 1];
    let outcome = sink.move_seen(&rename(".env", "prod.env", &big));
    assert!(matches!(outcome.to, Ok(IngestOutcome::Captured { .. })));
    assert_eq!(outcome.from, Ok(RetireOutcome::Retired));
    assert!(sink.outgrown.contains("notes/b.md") && sink.outgrown.contains("prod.env"));

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(
        snapshot(&db, "notes/b.md").expect("older version").text,
        "alpha"
    );
    assert_eq!(secret_tip_len(&db, "prod.env"), Some(11));
    assert_eq!(secret_tip_len(&db, ".env"), None);
}

/// History has the new name, and the file left it before capture read it there.
/// The run fails, so a version switch waits for the scan that records what
/// became of it.
#[test]
fn a_move_past_the_cap_is_followed_when_the_file_leaves_its_new_name_at_once() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    captured(&scratch, &mut sink, &db);
    let big = vec![b'a'; MAX_CAPTURE_TEXT_BYTES as usize + 1];
    write_file(scratch.path(), "notes/a.md", &big);
    ingest(&mut sink, "notes/a.md").expect("too big");
    let [from, to] = ["notes/a.md", "notes/b.md"].map(|path| scratch.path().join(path));
    std::fs::rename(from, &to).expect("move the file");
    let moved = pair(scratch.path(), "notes/a.md", "notes/b.md", &big);
    assert_eq!(sink.record_outgrown_move(&moved), Ok(true));
    std::fs::remove_file(to).expect("delete");
    let unread = IngestOutcome::MovedUnread { size: moved.size };
    assert_eq!(sink.settle_outgrown_move(&moved), unread);
    assert!(sink.file_head("notes/b.md", false).expect("head").is_some());
    let gone = sink.retire_seen("notes/b.md", "");
    assert_eq!(gone, Ok(RetireOutcome::Retired));
    assert!(sink.file_head("notes/b.md", false).expect("head").is_none());
    drop(sink);
    supervisor.close(&db).expect("close actor");
}

/// The scan saw another size than the file has when capture reads it. Neither
/// name is recorded as deleted, and the next scan decides.
#[test]
fn a_move_that_crosses_the_cap_after_the_scan_waits() {
    let small = b"alpha";
    let big = vec![b'a'; MAX_CAPTURE_TEXT_BYTES as usize + 1];
    for (seen, now) in [(&small[..], &big[..]), (&big, small)] {
        let scratch = ScratchDir::new().expect("scratch");
        let supervisor = WorkspaceSupervisor::new();
        let (db, mut sink) = sink_for(&scratch, &supervisor);
        let object = captured(&scratch, &mut sink, &db);
        std::fs::rename(
            scratch.path().join("notes/a.md"),
            scratch.path().join("notes/b.md"),
        )
        .expect("move the file");
        let planned = pair(scratch.path(), "notes/a.md", "notes/b.md", seen);
        write_file(scratch.path(), "notes/b.md", now);
        let outcome = sink.move_seen(&planned);
        assert!(outcome.to.is_err() && outcome.from.is_err(), "{outcome:?}");
        drop(sink);
        supervisor.close(&db).expect("close actor");
        assert_eq!(object_at(&db, "notes/a.md"), Some(object));
        assert_eq!(object_at(&db, "notes/b.md"), None);
    }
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
        seen_outgrown: false,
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
        assert_eq!(
            sink.retire_respelled("a.md", &to),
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

/// The version from before the file outgrew History goes with its name,
/// whether capture saw it grow or not.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_past_the_cap_keeps_the_version_history_has() {
    let supervisor = WorkspaceSupervisor::new();
    let big = vec![b'a'; MAX_CAPTURE_TEXT_BYTES as usize + 1];
    // The last one was past the cap and is small again.
    for (seen, now) in [(&b"alpha"[..], &big[..]), (&big, &big), (&big, b"small")] {
        let scratch = ScratchDir::new().expect("scratch");
        let (db, mut sink, object, mut to) = respelled(&scratch, &supervisor, now);
        to.seen_sha256 = Some(hex_sha256(seen));
        to.seen_outgrown = seen.len() == big.len();
        assert_eq!(
            sink.retire_respelled("a.md", &to),
            Ok(RespelledRetire::Retired)
        );
        ingest(&mut sink, "A.md").expect("too big");
        assert_eq!(object_at(&db, "a.md"), None);
        assert_eq!(object_at(&db, "A.md"), Some(object));
        let kept = if now.len() == big.len() {
            "alpha"
        } else {
            "small"
        };
        assert_eq!(snapshot(&db, "A.md").expect("a version").text, kept);
        assert_eq!(sink.outgrown.contains("A.md"), kept == "alpha");
        supervisor.close(&db).expect("close actor");
    }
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

/// The older version of a protected file goes only to the file the scan paired
/// it with, never to another one that took that name since.
#[test]
fn a_protected_move_past_the_cap_checks_which_file_it_finds() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    write_file(scratch.path(), ".env", b"TOKEN=alpha");
    ingest(&mut sink, ".env").expect("secret capture");
    let big = vec![b'a'; MAX_CAPTURE_SECRET_BYTES as usize + 1];
    let at = |path: &str| scratch.path().join(path);
    std::fs::rename(at(".env"), at("prod.env")).expect("rename");
    write_file(scratch.path(), "prod.env", &big);
    let planned = pair(scratch.path(), ".env", "prod.env", &big);
    write_file(scratch.path(), "other.txt", &big);
    std::fs::rename(at("other.txt"), at("prod.env")).expect("replace");

    let outcome = sink.move_seen(&planned);
    assert!(outcome.to.is_err() && outcome.from.is_err(), "{outcome:?}");

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(secret_tip_len(&db, ".env"), Some(11));
    assert_eq!(secret_tip_len(&db, "prod.env"), None);
}

/// A protected file another device wrote stays under its old name when its
/// file, now too large, is renamed. Capture cannot retire that name, so a move
/// would leave the file in History twice.
#[test]
fn a_protected_file_another_device_wrote_is_not_doubled_by_a_rename() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    write_file(scratch.path(), ".env", b"TOKEN=alpha");
    ingest(&mut sink, ".env").expect("secret capture");
    drop(sink);
    supervisor.close(&db).expect("close actor");
    Connection::open(&db)
        .expect("store")
        .execute("UPDATE secret_moments SET capture_owned = 0", [])
        .expect("another device wrote it");

    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let big = vec![b'a'; MAX_CAPTURE_SECRET_BYTES as usize + 1];
    std::fs::rename(scratch.path().join(".env"), scratch.path().join("prod.env")).expect("rename");
    write_file(scratch.path(), "prod.env", &big);
    sink.move_seen(&pair(scratch.path(), ".env", "prod.env", &big));

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(secret_tip_len(&db, ".env"), Some(11));
    assert_eq!(secret_tip_len(&db, "prod.env"), None);
}

/// A shared page keeps its name in History. One past the size capture records,
/// renamed outside dohc, waits: nothing is recorded as deleted, and the run is
/// clean.
#[test]
fn a_shared_page_past_the_cap_waits_under_its_old_name() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let object = captured(&scratch, &mut sink, &db);
    drop(sink);
    supervisor.close(&db).expect("close actor");
    let store = Connection::open(&db).expect("store");
    store
        .pragma_update(None, "foreign_keys", false)
        .expect("no claim is stored");
    store
        .execute(
            "INSERT INTO ydoc_owner_bindings (workspace_id, main_version_id, object_id, \
             lineage_claim_id, binding_json, relay_database_namespace, binding_revision, \
             accepted_cursor, native_head_sequence, checkpoint_digest, max_pending_bytes, \
             max_pending_age_ms) \
             VALUES (?1, ?2, ?3, ?4, '{}', 'relay', 1, 0, 0, ?4, 1, 1)",
            rusqlite::params![WORKSPACE_ID, VERSION_ID, object, hex_sha256(b"claim")],
        )
        .expect("share the page");

    let (db, mut sink) = sink_for(&scratch, &supervisor);
    let big = vec![b'a'; MAX_CAPTURE_TEXT_BYTES as usize + 1];
    std::fs::rename(
        scratch.path().join("notes/a.md"),
        scratch.path().join("notes/b.md"),
    )
    .expect("rename");
    write_file(scratch.path(), "notes/b.md", &big);
    let outcome = sink.move_seen(&pair(scratch.path(), "notes/a.md", "notes/b.md", &big));
    assert_eq!(
        outcome,
        MoveOutcome {
            to: Ok(IngestOutcome::Deferred),
            from: Ok(RetireOutcome::Deferred),
        }
    );
    assert!(sink.outgrown.contains("notes/b.md"));

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(object_at(&db, "notes/a.md"), Some(object));
}

/// Another device's version that never got to this disk is not the older
/// version of the file here, so it keeps its own name.
#[cfg(any(windows, target_os = "macos"))]
#[test]
fn a_new_spelling_past_the_cap_leaves_a_version_this_disk_never_had() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let big = vec![b'a'; MAX_CAPTURE_TEXT_BYTES as usize + 1];
    let (db, mut sink, object, mut to) = respelled(&scratch, &supervisor, &big);
    to.seen_sha256 = Some(hex_sha256(b"what was here"));
    Connection::open(&db)
        .expect("store")
        .execute("UPDATE snapshots SET metadata_origin = 'sync'", [])
        .expect("another device's version");
    sink.retire_respelled("a.md", &to).expect("nothing to do");
    ingest(&mut sink, "A.md").expect("too big");
    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(object_at(&db, "a.md"), Some(object));
    assert_eq!(object_at(&db, "A.md"), None);
}

/// A protected file is recorded only under a name History stores as it is. It
/// waits under its old name, and the file its new name stands for keeps its text.
#[test]
fn a_protected_move_past_the_cap_leaves_the_file_its_new_name_stands_for() {
    let scratch = ScratchDir::new().expect("scratch");
    let supervisor = WorkspaceSupervisor::new();
    let (db, mut sink) = sink_for(&scratch, &supervisor);
    write_file(scratch.path(), ".env", b"TOKEN=alpha");
    write_file(scratch.path(), "prod.env", b"TOKEN=a longer one");
    ingest(&mut sink, ".env").expect("secret capture");
    ingest(&mut sink, "prod.env").expect("secret capture");
    let big = vec![b'a'; MAX_CAPTURE_SECRET_BYTES as usize + 1];
    let at = |path: &str| scratch.path().join(path);
    std::fs::rename(at("prod.env"), at("%2eenv")).expect("rename");
    write_file(scratch.path(), "%2eenv", &big);
    sink.move_seen(&pair(scratch.path(), "prod.env", "%2eenv", &big));

    drop(sink);
    supervisor.close(&db).expect("close actor");
    assert_eq!(secret_tip_len(&db, ".env"), Some(11));
    assert_eq!(secret_tip_len(&db, "prod.env"), Some(18));
}
