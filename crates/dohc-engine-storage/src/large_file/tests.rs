use super::*;
use crate::backup::RealFreeSpace;
use crate::{BackupOutcome, EngineStore, NoFaults, get_binary_blob, put_binary_blob};
use dohc_test_scratch::ScratchDir;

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
fn damaged_parts_never_read_as_the_file() {
    for damage in [
        "DELETE FROM file_part_order WHERE ordinal = 2",
        "DELETE FROM file_part_order WHERE ordinal = 0",
        "UPDATE file_part_order SET ordinal = ordinal + 5; \
         UPDATE file_part_order SET ordinal = CASE ordinal WHEN 5 THEN 1 WHEN 6 THEN 0 ELSE 2 END",
        "UPDATE file_parts SET bytes = zeroblob(length(bytes)) \
         WHERE sha256 = (SELECT part_sha256 FROM file_part_order WHERE ordinal = 1)",
        "UPDATE binary_blobs SET byte_length = byte_length + 1 WHERE length(bytes) = 0",
        "DELETE FROM file_part_order",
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
        // Nor does storing the file again accept the damaged copy.
        store
            .write_with(&NoFaults, |tx| {
                let again = put_file_blob(tx, &sha256, bytes.len() as u64, &mut &bytes[..]);
                assert!(
                    matches!(again, Err(StorageError::BlobIntegrity { .. })),
                    "{damage}"
                );
                Ok::<_, StorageError>(())
            })
            .unwrap();
    }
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
    // A document writer's readers take the row's own bytes.
    store
        .write_with(&NoFaults, |tx| put_binary_blob(tx, &bytes))
        .unwrap();
    assert_eq!(inline(&store, &sha256), bytes.len() as i64);
    assert_eq!(count(&store, "file_part_order"), 0);
    // A file put finds the content inline and leaves it so.
    put(&mut store, &bytes);
    assert_eq!(inline(&store, &sha256), bytes.len() as i64);
    assert_eq!(count(&store, "file_part_order"), 0);
    assert_eq!(read(&store, &sha256).unwrap().unwrap(), bytes);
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
