use super::*;
use crate::backup::RealFreeSpace;
use crate::{BackupOutcome, EngineStore, NoFaults, get_binary_blob};
use dohc_test_scratch::ScratchDir;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

const PART: usize = FILE_PART_BYTES;

/// Content whose parts all differ.
fn content(length: usize) -> Vec<u8> {
    (0..length)
        .map(|at| (at / PART * 31 + at % 251) as u8)
        .collect()
}

fn put(store: &mut EngineStore, bytes: &[u8]) -> String {
    let sha256 = hex_sha256(bytes);
    store
        .write_with(&NoFaults, |tx| {
            put_file_blob(tx, &sha256, bytes.len() as u64, &mut &bytes[..])
        })
        .unwrap();
    sha256
}

fn read(store: &EngineStore, sha256: &str) -> Result<Option<Vec<u8>>, StorageError> {
    let whole = store.read_with(|conn| get_binary_blob(conn, sha256));
    let mut streamed = Vec::new();
    let copied = store.read_with(|conn| copy_binary_blob(conn, sha256, &mut streamed));
    match &whole {
        Ok(bytes) => {
            assert_eq!(copied.unwrap(), bytes.as_ref().map(|b| b.len() as u64));
            assert_eq!(streamed, bytes.clone().unwrap_or_default());
        }
        Err(_) => assert!(matches!(copied, Err(StorageError::BlobIntegrity { .. }))),
    }
    whole
}

fn count(store: &EngineStore, table: &str) -> i64 {
    store.table_row_count(table).unwrap()
}

fn sql(store: &mut EngineStore, sql: &str) {
    store
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(sql).map_err(StorageError::persist)
        })
        .unwrap();
}

fn enabled(dir: &ScratchDir) -> EngineStore {
    let mut store = EngineStore::open(&dir.join("engine.db"), 0).unwrap();
    store.enable_large_files(1).unwrap();
    store
}

#[test]
fn only_an_alias_in_the_same_version_rules_out_a_tracked_delete() {
    let dir = ScratchDir::new_named("large-file-delete").unwrap();
    let mut store = enabled(&dir);
    sql(
        &mut store,
        "INSERT INTO versioned_workspaces VALUES ('ws', 'main');
         INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms)
           VALUES ('ws', 'main', 'main', 'Main', 1), ('ws', 'draft', 'draft', 'Draft', 1);
         INSERT INTO file_objects VALUES ('ws', 'z', 1);
         INSERT INTO large_files VALUES ('ws', 'z');
         INSERT INTO path_aliases VALUES ('ws', 'draft', 'film.mov', 'z');
         INSERT INTO binary_blobs VALUES ('b', 1, X'01');
         INSERT INTO moments (workspace_id, moment_order, moment_id, version_id, object_id,
           path, recorded_at_ms, operation, after_content_kind, after_binary_sha256,
           before_present, metadata_origin)
           VALUES ('ws', 1, 'm', 'main', 'z', 'film.mov', 1, 'delete', 'binary', 'b', 1, 'capture');",
    );
    let deleted = |store: &EngineStore| {
        store
            .read_with(|conn| is_deleted_large_file(conn, "ws", "main", "film.mov", false))
            .unwrap()
    };
    assert!(deleted(&store));
    sql(
        &mut store,
        "INSERT INTO path_aliases VALUES ('ws', 'main', 'renamed.mov', 'z');",
    );
    assert!(!deleted(&store));
    // The deleted file sorts after all 16 live files. The probe must fall
    // back to the full lookup to see it.
    sql(
        &mut store,
        "DELETE FROM path_aliases WHERE version_id = 'main';
         WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n < 16)
         INSERT INTO file_objects SELECT 'ws', 'a' || n, n FROM seq;
         INSERT INTO large_files SELECT workspace_id, object_id FROM file_objects WHERE object_id <> 'z';
         INSERT INTO path_aliases SELECT workspace_id, 'main', object_id, object_id
           FROM file_objects WHERE object_id <> 'z';",
    );
    assert!(deleted(&store));
}

#[test]
fn versions_share_the_parts_an_edit_left_alone() {
    let dir = ScratchDir::new_named("large-file-share").unwrap();
    let mut store = enabled(&dir);
    let first = content(3 * PART + 10);
    let mut second = first.clone();
    second.extend_from_slice(b"annotation");
    let (a, b) = (put(&mut store, &first), put(&mut store, &second));
    assert_eq!(count(&store, "file_part_order"), 8);
    assert_eq!(count(&store, "file_parts"), 5);
    // Storing the same content again adds nothing.
    put(&mut store, &first);
    assert_eq!(count(&store, "file_part_order"), 8);
    drop(store);
    let store = EngineStore::open(&dir.join("engine.db"), 2).unwrap();
    assert_eq!(read(&store, &a).unwrap().unwrap(), first);
    assert_eq!(read(&store, &b).unwrap().unwrap(), second);
}

#[test]
fn content_that_does_not_match_its_claim_leaves_nothing() {
    let dir = ScratchDir::new_named("large-file-claim").unwrap();
    let mut store = enabled(&dir);
    let bytes = content(2 * PART + 1);
    let sha256 = hex_sha256(&bytes);
    let mut changed = bytes.clone();
    changed[PART + 5] ^= 1;
    let longer = [&bytes[..], b"x"].concat();
    for wrong in [&changed[..], &longer[..], &bytes[..2 * PART]] {
        store
            .write_with(&NoFaults, |tx| {
                let error = put_file_blob(tx, &sha256, bytes.len() as u64, &mut &wrong[..]);
                assert!(matches!(error, Err(StorageError::BlobIntegrity { .. })));
                // The caller may still commit its other work.
                Ok::<_, StorageError>(())
            })
            .unwrap();
        assert_eq!(read(&store, &sha256).unwrap(), None);
        assert_eq!(count(&store, "file_parts"), 0);
    }
    put(&mut store, &bytes);
    // A wrong claim fails even when the claimed content is stored.
    store
        .write_with(&NoFaults, |tx| {
            let error = put_file_blob(tx, &sha256, bytes.len() as u64, &mut &changed[..]);
            assert!(matches!(error, Err(StorageError::BlobIntegrity { .. })));
            Ok::<_, StorageError>(())
        })
        .unwrap();
    assert_eq!(read(&store, &sha256).unwrap().unwrap(), bytes);
}

#[test]
fn a_file_over_the_limit_is_refused_before_it_is_read() {
    struct Unread;
    impl Read for Unread {
        fn read(&mut self, _: &mut [u8]) -> std::io::Result<usize> {
            panic!("an over-limit file must not be read")
        }
    }
    let dir = ScratchDir::new_named("large-file-limit").unwrap();
    let mut store = enabled(&dir);
    store
        .write_with(&NoFaults, |tx| {
            let length = MAX_BLOB_BYTES as u64 + 1;
            assert!(matches!(
                put_file_blob(tx, &"0".repeat(64), length, &mut Unread),
                Err(StorageError::BlobTooLarge { actual }) if actual as u64 == length
            ));
            Ok::<_, StorageError>(())
        })
        .unwrap();
}

#[test]
fn damaged_parts_never_read_as_the_file_and_saving_it_again_repairs_them() {
    let wrong_length =
        "UPDATE binary_blobs SET byte_length = byte_length + 1 WHERE length(bytes) = 0";
    for damage in [
        "DELETE FROM file_part_order WHERE ordinal = 2",
        "DELETE FROM file_part_order WHERE ordinal = 0",
        "UPDATE file_part_order SET ordinal = ordinal + 5; \
         UPDATE file_part_order SET ordinal = CASE ordinal WHEN 5 THEN 1 WHEN 6 THEN 0 ELSE 2 END",
        "UPDATE file_parts SET bytes = zeroblob(length(bytes)) \
         WHERE sha256 = (SELECT part_sha256 FROM file_part_order WHERE ordinal = 1)",
        "INSERT INTO file_part_order SELECT file_sha256, 3, part_sha256 \
         FROM file_part_order WHERE ordinal = 0",
        "DELETE FROM file_part_order",
        wrong_length,
    ] {
        let dir = ScratchDir::new_named("large-file-damage").unwrap();
        let mut store = enabled(&dir);
        let bytes = content(2 * PART + 9);
        let sha256 = put(&mut store, &bytes);
        sql(&mut store, damage);
        assert!(
            matches!(
                read(&store, &sha256),
                Err(StorageError::BlobIntegrity { .. })
            ),
            "{damage}"
        );
        // Nor does an inline put accept the damaged copy, or hide it.
        assert!(
            matches!(
                store.put_binary_blob(&bytes),
                Err(StorageError::BlobIntegrity { .. })
            ),
            "{damage}"
        );
        if damage == wrong_length {
            store
                .write_with(&NoFaults, |tx| {
                    let again = put_file_blob(tx, &sha256, bytes.len() as u64, &mut &bytes[..]);
                    assert!(matches!(again, Err(StorageError::BlobIntegrity { .. })));
                    Ok::<_, StorageError>(())
                })
                .unwrap();
            continue;
        }
        put(&mut store, &bytes);
        assert_eq!(read(&store, &sha256).unwrap().unwrap(), bytes, "{damage}");
        assert_eq!(count(&store, "file_part_order"), 3, "{damage}");
    }
}

#[test]
fn a_file_moved_inline_leaves_only_the_parts_others_use() {
    let dir = ScratchDir::new_named("large-file-unused").unwrap();
    let mut store = enabled(&dir);
    let first = content(2 * PART + 3);
    let second = [&first[..], b"later"].concat();
    let a = put(&mut store, &first);
    let b = put(&mut store, &second);
    assert_eq!(count(&store, "file_parts"), 4);
    store.put_binary_blob(&first).unwrap();
    assert_eq!(count(&store, "file_parts"), 3);
    assert_eq!(read(&store, &a).unwrap().unwrap(), first);
    assert_eq!(read(&store, &b).unwrap().unwrap(), second);
    store.put_binary_blob(&second).unwrap();
    assert_eq!(count(&store, "file_parts"), 0);
    assert_eq!(read(&store, &b).unwrap().unwrap(), second);
}

#[test]
fn content_is_inline_or_in_parts_whichever_came_first() {
    let dir = ScratchDir::new_named("large-file-forms").unwrap();
    let mut store = enabled(&dir);
    let bytes = content(PART + 7);
    let inline_length = "SELECT length(bytes) FROM binary_blobs WHERE sha256 = ?1";
    let inline = |store: &EngineStore, sha256: &str| -> i64 {
        store
            .read_with(|conn| conn.query_row(inline_length, [sha256], |row| row.get(0)))
            .unwrap()
    };
    let sha256 = put(&mut store, &bytes);
    assert_eq!(inline(&store, &sha256), 0);
    // A document writer's readers take the row's own bytes. This put has no
    // transaction of its own.
    store.put_binary_blob(&bytes).unwrap();
    assert_eq!(inline(&store, &sha256), bytes.len() as i64);
    assert_eq!(count(&store, "file_part_order"), 0);
    // A file put finds the content inline and leaves it so.
    put(&mut store, &bytes);
    assert_eq!(inline(&store, &sha256), bytes.len() as i64);
    assert_eq!(count(&store, "file_part_order"), 0);
    assert_eq!(read(&store, &sha256).unwrap().unwrap(), bytes);
}

#[test]
fn a_move_to_inline_that_fails_halfway_leaves_the_parts() {
    for halfway in [
        "file_part_order",
        // The first part is already removed.
        "file_parts WHEN (SELECT COUNT(*) FROM file_parts) = 1",
    ] {
        let dir = ScratchDir::new_named("large-file-halfway").unwrap();
        let mut store = enabled(&dir);
        let bytes = content(PART + 7);
        let sha256 = put(&mut store, &bytes);
        sql(
            &mut store,
            &format!(
                "CREATE TRIGGER halfway BEFORE DELETE ON {halfway} \
                 BEGIN SELECT RAISE(ABORT, 'halfway'); END"
            ),
        );
        store.put_binary_blob(&bytes).unwrap_err();
        assert_eq!(count(&store, "file_part_order"), 2, "{halfway}");
        assert_eq!(count(&store, "file_parts"), 2, "{halfway}");
        assert!(
            store
                .read_with(|conn| is_stored_in_parts(conn, &sha256))
                .unwrap()
        );
        assert_eq!(read(&store, &sha256).unwrap().unwrap(), bytes);
    }
}

#[test]
fn a_store_without_large_files_is_current_and_reads_an_emptied_row_as_damaged() {
    let dir = ScratchDir::new_named("large-file-absent").unwrap();
    let path = dir.join("engine.db");
    let mut store = EngineStore::open(&path, 0).unwrap();
    let sha256 = put(&mut store, b"photo");
    sql(&mut store, "UPDATE binary_blobs SET bytes = X''");
    assert!(matches!(
        read(&store, &sha256),
        Err(StorageError::BlobIntegrity { .. })
    ));
    drop(store);
    assert!(
        !EngineStore::open_read_only(&path)
            .unwrap()
            .read_with(has_large_file_tables)
            .unwrap()
    );
}

#[test]
fn an_enabled_store_reopens_every_way_and_one_with_another_definition_does_not() {
    let dir = ScratchDir::new_named("large-file-reopen").unwrap();
    let path = dir.join("engine.db");
    let mut store = enabled(&dir);
    store.enable_large_files(2).unwrap();
    let bytes = content(2 * PART);
    let sha256 = put(&mut store, &bytes);
    drop(store);
    assert_eq!(
        read(&EngineStore::open(&path, 3).unwrap(), &sha256).unwrap(),
        Some(bytes.clone())
    );
    assert_eq!(
        read(&EngineStore::open_read_only(&path).unwrap(), &sha256).unwrap(),
        Some(bytes.clone())
    );
    let recovered = crate::open_for_recovery(
        &path,
        |_| Ok(true),
        || panic!("a current store is not copied"),
        &RealFreeSpace,
        &std::sync::Arc::default(),
        4,
    )
    .unwrap();
    assert_eq!(read(recovered.store(), &sha256).unwrap(), Some(bytes));
    drop(recovered);
    Connection::open(&path)
        .unwrap()
        .execute_batch("UPDATE engine_migrations SET checksum='other' WHERE ordinal=1000000")
        .unwrap();
    for refused in [
        EngineStore::open(&path, 5),
        EngineStore::open_read_only(&path),
    ] {
        assert!(matches!(
            refused.map(drop),
            Err(StorageError::MigrationFailed { .. })
        ));
    }
}

#[test]
fn a_verified_backup_restores_a_large_file_and_its_earlier_version() {
    let dir = ScratchDir::new_named("large-file-backup").unwrap();
    let mut store = enabled(&dir);
    let first = content(2 * PART + 3);
    let second = [&first[..], b"later"].concat();
    let (a, b) = (put(&mut store, &first), put(&mut store, &second));
    let BackupOutcome::Verified(backup) = crate::create_verified_backup(
        &store,
        &dir.join("recovery"),
        "large",
        "test",
        2,
        &RealFreeSpace,
        &NoFaults,
    )
    .unwrap() else {
        panic!("the backup must verify");
    };
    let restored = EngineStore::open(&backup.backup_path, 3).unwrap();
    assert_eq!(read(&restored, &a).unwrap().unwrap(), first);
    assert_eq!(read(&restored, &b).unwrap().unwrap(), second);
}

#[test]
fn a_new_version_repairs_a_damaged_part_it_shares() {
    let dir = ScratchDir::new_named("large-file-repair").unwrap();
    let mut store = enabled(&dir);
    let first = content(2 * PART + 3);
    let second = [&first[..], b"later"].concat();
    let a = put(&mut store, &first);
    sql(
        &mut store,
        "UPDATE file_parts SET bytes = zeroblob(length(bytes)) \
         WHERE sha256 = (SELECT part_sha256 FROM file_part_order WHERE ordinal = 1)",
    );
    assert!(read(&store, &a).is_err());
    let b = put(&mut store, &second);
    assert_eq!(read(&store, &b).unwrap().unwrap(), second);
    assert_eq!(read(&store, &a).unwrap().unwrap(), first);
}

#[test]
fn a_source_that_pauses_mid_part_is_refused() {
    struct Pauses<'a>(&'a [u8], bool);
    impl Read for Pauses<'_> {
        fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
            let left = self.0.len();
            if left == PART && !std::mem::replace(&mut self.1, true) {
                return Ok(0);
            }
            let until_pause = if left > PART { left - PART } else { left };
            self.0.take(until_pause as u64).read(out).inspect(|read| {
                self.0 = &self.0[*read..];
            })
        }
    }
    let dir = ScratchDir::new_named("large-file-pause").unwrap();
    let mut store = enabled(&dir);
    let bytes = content(PART + PART / 2);
    let sha256 = hex_sha256(&bytes);
    let paused = store.write_with(&NoFaults, |tx| {
        let mut source = Pauses(&bytes, false);
        put_file_blob(tx, &sha256, bytes.len() as u64, &mut source)
    });
    assert!(matches!(paused, Err(StorageError::BlobIntegrity { .. })));
    assert_eq!(read(&store, &sha256).unwrap(), None);
}

#[test]
fn a_full_disk_is_named_and_leaves_the_store_as_it_was() {
    let dir = ScratchDir::new_named("large-file-full").unwrap();
    let mut store = enabled(&dir);
    let kept = put(&mut store, b"small");
    let pages: i64 = store
        .read_with(|conn| conn.query_row("PRAGMA page_count", [], |row| row.get(0)))
        .unwrap();
    store
        .read_with(|conn| {
            conn.query_row(
                &format!("PRAGMA max_page_count = {}", pages + 400),
                [],
                |_| Ok(()),
            )
        })
        .unwrap();
    let bytes = content(8 * PART);
    let sha256 = hex_sha256(&bytes);
    let full = store.write_with(&NoFaults, |tx| {
        put_file_blob(tx, &sha256, bytes.len() as u64, &mut &bytes[..])
    });
    assert!(matches!(full, Err(StorageError::DiskFull { .. })));
    assert_eq!(count(&store, "file_parts"), 0);
    assert_eq!(read(&store, &sha256).unwrap(), None);
    assert_eq!(read(&store, &kept).unwrap().unwrap(), b"small");
}

/// Capture goes on after damage it cannot repair. It must not when the partial
/// repair is still in its transaction.
#[test]
fn a_failed_rollback_is_not_reported_as_damage() {
    let conn = Connection::open_in_memory().unwrap();
    let tx = conn.unchecked_transaction().unwrap();
    let rolled_back = atomically(&tx, || Err(damaged("sha")));
    assert!(matches!(
        rolled_back,
        Err(StorageError::BlobIntegrity { .. })
    ));
    let still_there = atomically(&tx, || {
        // The savepoint is gone, so nothing can roll back to it.
        tx.execute_batch("RELEASE large_file").unwrap();
        Err(damaged("sha"))
    });
    assert!(!tx.is_autocommit());
    assert!(matches!(
        still_there,
        Err(StorageError::PersistFailed { .. })
    ));
}

/// Another connection changes the stored form after each step of a read in
/// turn. The read returns the whole content or none, never a false error.
#[test]
fn a_read_survives_another_connection_changing_the_content_at_any_step() {
    let dir = ScratchDir::new_named("large-file-race").unwrap();
    let path = dir.join("engine.db");
    drop(enabled(&dir));
    let bytes = b"photo";
    let sha256 = hex_sha256(bytes);
    let clear = "DELETE FROM binary_blobs; DELETE FROM file_parts;";
    let in_parts = format!(
        "{clear} INSERT INTO binary_blobs VALUES ('{sha256}', 5, X''); \
         INSERT INTO file_parts VALUES ('{sha256}', CAST('photo' AS BLOB)); \
         INSERT INTO file_part_order VALUES ('{sha256}', 0, '{sha256}');"
    );
    let inline =
        format!("{clear} INSERT INTO binary_blobs VALUES ('{sha256}', 5, CAST('photo' AS BLOB));");
    let to_inline = "UPDATE binary_blobs SET bytes = CAST('photo' AS BLOB); \
                     DELETE FROM file_part_order;";
    let connect = || {
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = OFF;")
            .unwrap();
        conn
    };
    let writer = connect();
    let mut reader = EngineStore::open_read_only(&path).unwrap();
    // Counts down to the step that runs the change; zero when it has run.
    let countdown = Arc::new(AtomicUsize::new(0));
    for (before, change) in [(&in_parts[..], to_inline), (&inline[..], clear)] {
        let (other, steps_left) = (connect(), countdown.clone());
        reader
            .set_read_progress_handler(
                1,
                Some(move || {
                    let left = steps_left.load(Ordering::Relaxed);
                    steps_left.store(left.saturating_sub(1), Ordering::Relaxed);
                    if left == 1 {
                        other
                            .execute_batch(&format!("BEGIN; {change} COMMIT;"))
                            .unwrap();
                    }
                    false
                }),
            )
            .unwrap();
        for copies in [false, true] {
            // Every early step, then a sample of the long table lookup.
            for step in (1..200).chain((200..).step_by(25)) {
                writer
                    .execute_batch(&format!("BEGIN; {before} COMMIT;"))
                    .unwrap();
                countdown.store(step, Ordering::Relaxed);
                let found = if copies {
                    let mut out = Vec::new();
                    reader
                        .read_with(|conn| copy_binary_blob(conn, &sha256, &mut out))
                        .unwrap()
                        .map(|length| {
                            assert_eq!(length, bytes.len() as u64);
                            out
                        })
                } else {
                    reader.get_binary_blob(&sha256).unwrap()
                };
                assert!(
                    found.as_deref() == Some(&bytes[..]) || (change == clear && found.is_none()),
                    "step {step}"
                );
                if countdown.swap(0, Ordering::Relaxed) > 0 {
                    assert!(step > 1, "the change must run during some read");
                    break;
                }
            }
        }
    }
}

fn parts_of(bytes: &[u8]) -> Vec<String> {
    bytes.chunks(PART).map(hex_sha256).collect()
}

fn receive(store: &mut EngineStore, bytes: &[u8], positions: &[usize]) {
    for &position in positions {
        let part = bytes.chunks(PART).nth(position).unwrap();
        store
            .write_with(&NoFaults, |tx| put_file_part(tx, &hex_sha256(part), part))
            .unwrap();
    }
}

fn assemble(
    store: &mut EngineStore,
    sha256: &str,
    length: usize,
    parts: &[String],
) -> Result<Vec<usize>, StorageError> {
    match store.write_with(&NoFaults, |tx| {
        put_file_from_parts(tx, sha256, length as u64, parts)
    })? {
        crate::TxnOutcome::Committed(absent) => Ok(absent),
        crate::TxnOutcome::Crashed { .. } => unreachable!(),
    }
}

#[test]
fn a_file_arriving_in_parts_goes_on_after_a_restart_and_is_stored_when_whole() {
    let dir = ScratchDir::new_named("large-file-receive").unwrap();
    let mut store = enabled(&dir);
    let bytes = content(3 * PART + 10);
    let (sha256, parts) = (hex_sha256(&bytes), parts_of(&bytes));
    receive(&mut store, &bytes, &[1, 3]);
    drop(store);
    let mut store = EngineStore::open(&dir.join("engine.db"), 2).unwrap();
    let absent = assemble(&mut store, &sha256, bytes.len(), &parts).unwrap();
    assert_eq!(absent, [0, 2]);
    assert_eq!(read(&store, &sha256).unwrap(), None);
    receive(&mut store, &bytes, &absent);
    assert!(
        assemble(&mut store, &sha256, bytes.len(), &parts)
            .unwrap()
            .is_empty()
    );
    assert_eq!(read(&store, &sha256).unwrap().unwrap(), bytes);
}

#[test]
fn damaged_parts_and_a_damaged_order_are_received_again() {
    let dir = ScratchDir::new_named("large-file-receive-damage").unwrap();
    let mut store = enabled(&dir);
    let bytes = content(2 * PART + 10);
    let parts = parts_of(&bytes);
    let sha256 = put(&mut store, &bytes);
    sql(
        &mut store,
        &format!(
            "UPDATE file_parts SET bytes = X'00' WHERE sha256 = '{}'",
            parts[1]
        ),
    );
    sql(&mut store, "DELETE FROM file_part_order WHERE ordinal = 2");
    let absent = assemble(&mut store, &sha256, bytes.len(), &parts).unwrap();
    assert_eq!(absent, [1]);
    receive(&mut store, &bytes, &absent);
    assert!(
        assemble(&mut store, &sha256, bytes.len(), &parts)
            .unwrap()
            .is_empty()
    );
    assert_eq!(read(&store, &sha256).unwrap().unwrap(), bytes);
}

#[test]
fn parts_that_do_not_make_the_claimed_file_are_refused() {
    let dir = ScratchDir::new_named("large-file-receive-claim").unwrap();
    let mut store = enabled(&dir);
    let bytes = content(2 * PART + 10);
    let (sha256, parts) = (hex_sha256(&bytes), parts_of(&bytes));
    let wrong_part = store.write_with(&NoFaults, |tx| put_file_part(tx, &parts[0], b"other"));
    assert!(matches!(
        wrong_part,
        Err(StorageError::BlobIntegrity { .. })
    ));
    receive(&mut store, &bytes, &[0, 1, 2]);
    let mut swapped = parts.clone();
    swapped.swap(0, 1);
    for (length, parts) in [
        (bytes.len(), &swapped[..]),
        (bytes.len(), &parts[..2]),
        (bytes.len() + 1, &parts[..]),
    ] {
        assert!(matches!(
            assemble(&mut store, &sha256, length, parts),
            Err(StorageError::BlobIntegrity { .. })
        ));
        assert_eq!(read(&store, &sha256).unwrap(), None);
    }
}

#[test]
fn only_parts_that_no_file_uses_are_dropped() {
    let dir = ScratchDir::new_named("large-file-unused").unwrap();
    let mut store = enabled(&dir);
    let bytes = content(2 * PART + 10);
    let sha256 = put(&mut store, &bytes);
    let other = vec![7_u8; 100];
    receive(&mut store, &other, &[0]);
    assert_eq!(count(&store, "file_parts"), 4);
    store.write_with(&NoFaults, drop_unused_file_parts).unwrap();
    assert_eq!(count(&store, "file_parts"), 3);
    assert_eq!(read(&store, &sha256).unwrap().unwrap(), bytes);
}

#[test]
fn a_file_reads_back_part_by_part_however_it_is_stored() {
    let dir = ScratchDir::new_named("large-file-read-parts").unwrap();
    let mut store = enabled(&dir);
    let bytes = content(2 * PART + 10);
    let sha256 = put(&mut store, &bytes);
    let digests = |store: &EngineStore| store.read_with(|conn| file_part_digests(conn, &sha256));
    let part = |store: &EngineStore, position: usize, digest: &str| {
        store.read_with(|conn| read_file_part(conn, &sha256, position, digest))
    };
    let parts = parts_of(&bytes);
    let reads_whole = |store: &EngineStore| {
        assert_eq!(digests(store).unwrap().unwrap(), parts);
        let read: Vec<_> = (0..3)
            .flat_map(|at| part(store, at, &parts[at]).unwrap())
            .collect();
        assert!(read == bytes);
        for (at, digest) in [(1, &parts[0]), (3, &parts[2])] {
            assert!(matches!(
                part(store, at, digest),
                Err(StorageError::BlobIntegrity { .. })
            ));
        }
    };
    reads_whole(&store);
    sql(&mut store, "UPDATE file_parts SET bytes=zeroblob(1048576)");
    assert!(matches!(
        part(&store, 1, &parts[1]),
        Err(StorageError::BlobIntegrity { .. })
    ));

    // The same content also stored inline, as an app's file is.
    put(&mut store, &bytes);
    store.put_binary_blob(&bytes).unwrap();
    assert_eq!(count(&store, "file_part_order"), 0);
    reads_whole(&store);
    let unknown = store.read_with(|conn| file_part_digests(conn, &hex_sha256(b"unknown")));
    assert_eq!(unknown.unwrap(), None);
}
