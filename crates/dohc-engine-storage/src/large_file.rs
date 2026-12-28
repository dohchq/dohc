//! Large file content, stored as ordered parts so that versions share the
//! parts an edit left alone.
//!
//! A file keeps one `binary_blobs` row under its whole-file digest, so every
//! foreign key to it holds. The row has the file's true length and empty
//! bytes, and `file_part_order` names its content. A digest is stored inline
//! or in parts, never both. A reader that takes `bytes` straight from the row
//! sees the wrong length and fails closed.
//!
//! The tables exist only in a store that
//! [`crate::EngineStore::enable_large_files`] changed.

use crate::blob::{hex, hex_sha256};
use crate::error::StorageError;
use crate::limits::MAX_BLOB_BYTES;
use rusqlite::{Connection, OptionalExtension, Transaction};
use sha2::{Digest, Sha256};
use std::io::{Read, Write};

/// The size of every part but a file's last. The relay's file layouts use the
/// same size, so a part can be sent as it is stored.
pub const FILE_PART_BYTES: usize = 1024 * 1024;

/// The size up to which every file is recorded. A longer one is a large file.
pub const MAX_ORDINARY_FILE_BYTES: usize = 10 * 1024 * 1024;

/// The tables a store has once large files are enabled.
pub(crate) const LARGE_FILE_TABLES: &[&str] = &[
    "file_parts",
    "file_part_order",
    "large_files",
    "unfinished_file_moves",
];

/// Whether [`crate::EngineStore::enable_large_files`] changed this store.
pub fn has_large_file_tables(conn: &Connection) -> Result<bool, StorageError> {
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='file_part_order')",
    )
    .and_then(|mut select| select.query_row([], |row| row.get(0)))
    .map_err(StorageError::corrupt)
}

/// Whether the store has content in parts, or keeps track of a large file. The
/// content of one can be in one row, if an app's file already had it.
pub fn holds_large_files(conn: &Connection) -> Result<bool, StorageError> {
    if !has_large_file_tables(conn)? {
        return Ok(false);
    }
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM file_part_order) OR EXISTS(SELECT 1 FROM large_files)",
    )
    .and_then(|mut select| select.query_row([], |row| row.get(0)))
    .map_err(StorageError::corrupt)
}

/// The length of the content a `binary_blobs` row holds, for a metadata read
/// that compares it with `byte_length`. Content in parts reports the recorded
/// length, because only reading it can show that the parts are whole. A store
/// without the large file tables has no such content, only damage.
#[macro_export]
macro_rules! stored_binary_length_sql {
    ($table:literal) => {
        concat!(
            "CASE WHEN LENGTH(",
            $table,
            ".bytes) = 0 AND ",
            $table,
            ".byte_length > 1048576 AND EXISTS (SELECT 1 FROM sqlite_schema \
             WHERE type = 'table' AND name = 'file_part_order') THEN ",
            $table,
            ".byte_length ELSE LENGTH(",
            $table,
            ".bytes) END"
        )
    };
}
const _: () = assert!(FILE_PART_BYTES == 1_048_576);

/// Track a file at any size up to [`MAX_BLOB_BYTES`], in every version and
/// under every name it has. Fails in a store without the large file tables.
pub fn track_large_file(
    tx: &Transaction<'_>,
    workspace_id: &str,
    object_id: &str,
) -> Result<(), StorageError> {
    tx.execute(
        "INSERT OR IGNORE INTO large_files (workspace_id, object_id) VALUES (?1, ?2)",
        [workspace_id, object_id],
    )
    .map(drop)
    .map_err(StorageError::persist)
}

/// Take back [`track_large_file`]. The file then has the ordinary limit again.
pub fn untrack_large_file(
    tx: &Transaction<'_>,
    workspace_id: &str,
    object_id: &str,
) -> Result<(), StorageError> {
    tx.execute(
        "DELETE FROM large_files WHERE workspace_id = ?1 AND object_id = ?2",
        [workspace_id, object_id],
    )
    .map(drop)
    .map_err(StorageError::persist)
}

/// Whether [`track_large_file`] tracked this file.
pub fn is_large_file(
    conn: &Connection,
    workspace_id: &str,
    object_id: &str,
) -> Result<bool, StorageError> {
    if !has_large_file_tables(conn)? {
        return Ok(false);
    }
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM large_files WHERE workspace_id = ?1 AND object_id = ?2)",
    )
    .and_then(|mut select| select.query_row([workspace_id, object_id], |row| row.get(0)))
    .map_err(StorageError::corrupt)
}

/// The paths of tracked large files in a version.
pub fn large_file_paths(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<Vec<String>, StorageError> {
    if !has_large_file_tables(conn)? {
        return Ok(Vec::new());
    }
    conn.prepare_cached(
        "SELECT a.path FROM large_files l \
         JOIN path_aliases a ON a.workspace_id = l.workspace_id AND a.object_id = l.object_id \
         WHERE l.workspace_id = ?1 AND a.version_id = ?2",
    )
    .and_then(|mut select| {
        select
            .query_map([workspace_id, version_id], |row| row.get(0))?
            .collect()
    })
    .map_err(StorageError::corrupt)
}

/// Record that files are about to move, as pairs of their old and new paths.
/// Commit it before the first one moves, and [`clear_file_moves`] with the
/// change they belong to. Whatever is still recorded then has to move back.
pub fn record_file_moves(
    tx: &rusqlite::Transaction<'_>,
    moves: &[(String, String)],
) -> Result<(), StorageError> {
    let mut insert = tx
        .prepare_cached("INSERT INTO unfinished_file_moves (from_path, to_path) VALUES (?1, ?2)")
        .map_err(StorageError::persist)?;
    for (from, to) in moves {
        insert.execute([from, to]).map_err(StorageError::persist)?;
    }
    Ok(())
}

/// The moves [`record_file_moves`] recorded that no change has cleared.
pub fn unfinished_file_moves(conn: &Connection) -> Result<Vec<(String, String)>, StorageError> {
    if !has_large_file_tables(conn)? {
        return Ok(Vec::new());
    }
    conn.prepare_cached("SELECT from_path, to_path FROM unfinished_file_moves")
        .and_then(|mut select| {
            select
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect()
        })
        .map_err(StorageError::corrupt)
}

pub fn clear_file_moves(tx: &rusqlite::Transaction<'_>) -> Result<(), StorageError> {
    tx.execute("DELETE FROM unfinished_file_moves", [])
        .map(drop)
        .map_err(StorageError::persist)
}

/// The tracked large files of a workspace.
pub fn large_file_ids(
    conn: &Connection,
    workspace_id: &str,
) -> Result<std::collections::HashSet<String>, StorageError> {
    if !has_large_file_tables(conn)? {
        return Ok(Default::default());
    }
    conn.prepare_cached("SELECT object_id FROM large_files WHERE workspace_id = ?1")
        .and_then(|mut select| {
            select
                .query_map([workspace_id], |row| row.get(0))?
                .collect()
        })
        .map_err(StorageError::corrupt)
}

/// Whether a version's last file at `path` was a tracked large file, now
/// deleted. A program that saves by replacing a file deletes it first.
/// `ignores_case` matches the plain letters of a name in any case.
pub fn is_deleted_large_file(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    ignores_case: bool,
) -> Result<bool, StorageError> {
    if !has_large_file_tables(conn)? {
        return Ok(false);
    }
    // Without statistics SQLite can scan the version's entire history for each
    // new path. If all tracked files still have aliases, none qualifies.
    // Cap that shortcut at 16 alias probes and let SQLite plan larger joins.
    conn.prepare_cached(
        "WITH unbound AS NOT MATERIALIZED ( \
           SELECT l.workspace_id, l.object_id FROM large_files l WHERE l.workspace_id = ?1 \
             AND NOT EXISTS (SELECT 1 FROM path_aliases a INDEXED BY conversation_file_link_alias \
               WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.object_id = l.object_id)) \
         SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM large_files WHERE workspace_id = ?1 LIMIT 1 OFFSET 16) \
           AND NOT EXISTS (SELECT 1 FROM unbound) THEN 0 \
         ELSE EXISTS(SELECT 1 FROM unbound l \
         JOIN moments m ON m.workspace_id = l.workspace_id AND m.object_id = l.object_id \
         WHERE m.version_id = ?2 AND m.operation = 'delete' \
           AND (m.path = ?3 OR ?4 AND m.path = ?3 COLLATE NOCASE) \
           AND m.moment_order = (SELECT MAX(last.moment_order) FROM moments last \
             WHERE last.workspace_id = ?1 AND last.version_id = ?2 \
               AND last.object_id = l.object_id) \
           AND NOT EXISTS (SELECT 1 FROM moments later WHERE later.workspace_id = ?1 \
             AND later.version_id = ?2 AND later.moment_order > m.moment_order \
             AND (later.path = ?3 OR ?4 AND later.path = ?3 COLLATE NOCASE) \
             AND later.object_id NOT IN (SELECT object_id FROM large_files \
               WHERE workspace_id = ?1))) END",
    )
    .and_then(|mut select| {
        select.query_row(
            rusqlite::params![workspace_id, version_id, path, ignores_case],
            |row| row.get(0),
        )
    })
    .map_err(StorageError::corrupt)
}

/// Whether the content stored under `sha256` is in parts.
pub fn is_stored_in_parts(conn: &Connection, sha256: &str) -> Result<bool, StorageError> {
    if !has_large_file_tables(conn)? {
        return Ok(false);
    }
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM binary_blobs \
         WHERE sha256 = ?1 AND byte_length > 0 AND LENGTH(bytes) = 0)",
    )
    .and_then(|mut select| select.query_row([sha256], |row| row.get(0)))
    .map_err(StorageError::corrupt)
}

/// Whether the content stored under `sha256` is in parts, or longer than
/// [`MAX_ORDINARY_FILE_BYTES`].
pub fn is_large_content(conn: &Connection, sha256: &str) -> Result<bool, StorageError> {
    let over_the_cap: bool = conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM binary_blobs WHERE sha256 = ?1 AND byte_length > ?2)",
        )
        .and_then(|mut select| {
            select.query_row(
                rusqlite::params![sha256, MAX_ORDINARY_FILE_BYTES as i64],
                |row| row.get(0),
            )
        })
        .map_err(StorageError::corrupt)?;
    Ok(over_the_cap || is_stored_in_parts(conn, sha256)?)
}

fn damaged(sha256: &str) -> StorageError {
    StorageError::BlobIntegrity {
        sha256: sha256.to_owned(),
    }
}

/// Run `write` so that it applies whole or not at all, inside the caller's
/// transaction or without one. SQLite can end the whole transaction itself
/// when the disk is full, and then there is nothing left to roll back. If the
/// rollback fails, its error replaces the first one: a caller can go on after
/// some errors, but not with part of `write` still in its transaction.
fn atomically(
    conn: &Connection,
    write: impl FnOnce() -> Result<(), StorageError>,
) -> Result<(), StorageError> {
    conn.execute_batch("SAVEPOINT large_file")
        .map_err(StorageError::persist)?;
    let written = write().and_then(|()| {
        conn.execute_batch("RELEASE large_file")
            .map_err(StorageError::persist)
    });
    if written.is_err() && !conn.is_autocommit() {
        conn.execute_batch("ROLLBACK TO large_file; RELEASE large_file")
            .map_err(|source| StorageError::PersistFailed {
                source: Some(Box::new(source)),
            })?;
    }
    written
}

/// Store the `byte_length` bytes of `content` under `claimed_sha256`, holding
/// one new part in memory at a time. A damaged copy already in parts is
/// repaired. Content that does not match the claim is
/// [`StorageError::BlobIntegrity`]. A failed put adds nothing. After any other
/// error the caller must also stop writing in `tx`, because a full disk can
/// end the transaction itself. [`StorageError::StateCorrupt`] is the exception
/// while `tx.is_autocommit()` is still false.
pub fn put_file_blob(
    tx: &Transaction<'_>,
    claimed_sha256: &str,
    byte_length: u64,
    content: &mut dyn Read,
) -> Result<(), StorageError> {
    if byte_length > MAX_BLOB_BYTES as u64 {
        return Err(StorageError::BlobTooLarge {
            actual: usize::try_from(byte_length).unwrap_or(usize::MAX),
        });
    }
    let sha256 = claimed_sha256.to_ascii_lowercase();
    // One byte past the claim is enough to see that the content is longer.
    let mut content = content.take(byte_length + 1);
    if byte_length <= FILE_PART_BYTES as u64 {
        let mut bytes = Vec::new();
        content
            .read_to_end(&mut bytes)
            .map_err(StorageError::persist)?;
        if bytes.len() as u64 != byte_length {
            return Err(damaged(&sha256));
        }
        return crate::put_binary_blob_verified(tx, &sha256, &bytes).map(drop);
    }
    atomically(tx, || put_parts(tx, &sha256, byte_length, &mut content))
}

fn put_parts(
    tx: &Transaction<'_>,
    sha256: &str,
    byte_length: u64,
    content: &mut dyn Read,
) -> Result<(), StorageError> {
    let added = tx
        .execute(
            "INSERT OR IGNORE INTO binary_blobs (sha256, byte_length, bytes) VALUES (?1, ?2, X'')",
            rusqlite::params![sha256, byte_length as i64],
        )
        .map_err(StorageError::persist)?
        == 1;
    // A whole stored copy keeps its form, and then `content` only has to match
    // the claim. A damaged one can be repaired if it is in parts.
    let is_whole = !added
        && match copy_binary_blob(tx, sha256, &mut std::io::sink()) {
            Ok(stored) => stored == Some(byte_length),
            Err(StorageError::BlobIntegrity { .. }) => false,
            Err(error) => return Err(error),
        };
    let repairs = !added && !is_whole;
    if repairs && !is_stored_in_parts(tx, sha256)? {
        return Err(damaged(sha256));
    }
    let mut whole = Sha256::new();
    let mut total = 0_u64;
    let mut parts = 0_i64;
    let mut part = Vec::with_capacity(FILE_PART_BYTES);
    for ordinal in 0_i64.. {
        part.clear();
        content
            .take(FILE_PART_BYTES as u64)
            .read_to_end(&mut part)
            .map_err(StorageError::persist)?;
        if part.is_empty() {
            break;
        }
        whole.update(&part);
        total += part.len() as u64;
        if !is_whole {
            put_part(tx, sha256, ordinal, &part)?;
        }
        parts = ordinal + 1;
        // Only the last part may be short, even if the source has more later.
        if part.len() < FILE_PART_BYTES {
            break;
        }
    }
    if total != byte_length || hex(&whole.finalize()) != sha256 {
        return Err(damaged(sha256));
    }
    if repairs {
        tx.execute(
            "DELETE FROM file_part_order WHERE file_sha256 = ?1 AND ordinal >= ?2",
            rusqlite::params![sha256, parts],
        )
        .map_err(StorageError::persist)?;
        if copy_binary_blob(tx, sha256, &mut std::io::sink())? != Some(byte_length) {
            return Err(damaged(sha256));
        }
    }
    Ok(())
}

fn put_part(
    tx: &Transaction<'_>,
    file_sha256: &str,
    ordinal: i64,
    bytes: &[u8],
) -> Result<(), StorageError> {
    let sha256 = hex_sha256(bytes);
    keep_part(tx, &sha256, bytes)?;
    order_part(tx, file_sha256, ordinal, &sha256)
}

/// Store a part whose bytes hash to `sha256`.
fn keep_part(tx: &Transaction<'_>, sha256: &str, bytes: &[u8]) -> Result<(), StorageError> {
    let added = tx
        .prepare_cached("INSERT OR IGNORE INTO file_parts (sha256, bytes) VALUES (?1, ?2)")
        .and_then(|mut insert| insert.execute(rusqlite::params![sha256, bytes]))
        .map_err(StorageError::persist)?;
    if added == 0 {
        // Repair a damaged shared part, for this file and every other that
        // uses it. These bytes hash to its key.
        tx.prepare_cached("UPDATE file_parts SET bytes = ?2 WHERE sha256 = ?1 AND bytes <> ?2")
            .and_then(|mut repair| repair.execute(rusqlite::params![sha256, bytes]))
            .map_err(StorageError::persist)?;
    }
    Ok(())
}

fn order_part(
    tx: &Transaction<'_>,
    file_sha256: &str,
    ordinal: i64,
    part_sha256: &str,
) -> Result<(), StorageError> {
    tx.prepare_cached(
        "INSERT INTO file_part_order (file_sha256, ordinal, part_sha256) VALUES (?1, ?2, ?3) \
         ON CONFLICT (file_sha256, ordinal) DO UPDATE SET part_sha256 = excluded.part_sha256 \
         WHERE part_sha256 <> excluded.part_sha256",
    )
    .and_then(|mut insert| insert.execute(rusqlite::params![file_sha256, ordinal, part_sha256]))
    .map(drop)
    .map_err(StorageError::persist)
}

/// Keep one part of a file that is still arriving, so that an interrupted
/// download goes on from it. [`put_file_from_parts`] uses it, and
/// [`drop_unused_file_parts`] removes it if no file does.
pub fn put_file_part(
    tx: &Transaction<'_>,
    claimed_sha256: &str,
    bytes: &[u8],
) -> Result<(), StorageError> {
    if bytes.is_empty() || bytes.len() > FILE_PART_BYTES || hex_sha256(bytes) != claimed_sha256 {
        return Err(damaged(claimed_sha256));
    }
    keep_part(tx, claimed_sha256, bytes)
}

/// Store a file whose parts are already here, in the order given. The answer
/// lists the positions of parts that are missing or damaged, and then nothing
/// changed. In a store without the large file tables every part is missing.
/// When the answer is empty the file is stored whole. Parts that are each
/// whole but don't make up the claimed file are
/// [`StorageError::BlobIntegrity`].
pub fn put_file_from_parts(
    tx: &Transaction<'_>,
    sha256: &str,
    byte_length: u64,
    parts: &[String],
) -> Result<Vec<usize>, StorageError> {
    if byte_length > MAX_BLOB_BYTES as u64 {
        return Err(StorageError::BlobTooLarge {
            actual: usize::try_from(byte_length).unwrap_or(usize::MAX),
        });
    }
    let length = usize::try_from(byte_length).map_err(|_| damaged(sha256))?;
    if length <= FILE_PART_BYTES || parts.len() != length.div_ceil(FILE_PART_BYTES) {
        return Err(damaged(sha256));
    }
    if !has_large_file_tables(tx)? {
        return Ok((0..parts.len()).collect());
    }
    let mut absent = Vec::new();
    let mut whole = Sha256::new();
    let mut select = tx
        .prepare_cached("SELECT bytes FROM file_parts WHERE sha256 = ?1")
        .map_err(StorageError::corrupt)?;
    for (position, part) in parts.iter().enumerate() {
        let expected = FILE_PART_BYTES.min(length - position * FILE_PART_BYTES);
        let mut rows = select.query([part]).map_err(StorageError::corrupt)?;
        let bytes = match rows.next().map_err(StorageError::corrupt)? {
            Some(row) => row
                .get_ref(0)
                .map_err(StorageError::corrupt)?
                .as_blob()
                .map_err(StorageError::corrupt)?,
            None => &[],
        };
        if bytes.is_empty() || hex_sha256(bytes) != *part {
            absent.push(position);
        } else if bytes.len() != expected {
            return Err(damaged(sha256));
        } else {
            whole.update(bytes);
        }
    }
    drop(select);
    if !absent.is_empty() {
        return Ok(absent);
    }
    if hex(&whole.finalize()) != sha256 {
        return Err(damaged(sha256));
    }
    // Content already stored keeps its form, unless it is damaged.
    match copy_binary_blob(tx, sha256, &mut std::io::sink()) {
        Ok(Some(_)) => return Ok(absent),
        Ok(None) | Err(StorageError::BlobIntegrity { .. }) => {}
        Err(error) => return Err(error),
    }
    atomically(tx, || {
        tx.execute(
            "INSERT INTO binary_blobs (sha256, byte_length, bytes) VALUES (?1, ?2, X'') \
             ON CONFLICT (sha256) DO UPDATE SET byte_length = excluded.byte_length, bytes = X''",
            rusqlite::params![sha256, byte_length as i64],
        )
        .and_then(|_| {
            tx.execute(
                "DELETE FROM file_part_order WHERE file_sha256 = ?1",
                [sha256],
            )
        })
        .map_err(StorageError::persist)?;
        for (position, part) in parts.iter().enumerate() {
            order_part(tx, sha256, position as i64, part)?;
        }
        Ok(())
    })?;
    Ok(absent)
}

/// Remove the parts that no stored file uses. A download that is still under
/// way fetches again what it loses here.
pub fn drop_unused_file_parts(tx: &Transaction<'_>) -> Result<(), StorageError> {
    if !has_large_file_tables(tx)? {
        return Ok(());
    }
    tx.execute(
        "DELETE FROM file_parts WHERE sha256 NOT IN (SELECT part_sha256 FROM file_part_order)",
        [],
    )
    .map(drop)
    .map_err(StorageError::persist)
}

/// The digests of the parts of a stored file, in order, also for content that
/// is stored whole. `None` when it is not stored.
pub fn file_part_digests(
    conn: &Connection,
    sha256: &str,
) -> Result<Option<Vec<String>>, StorageError> {
    if !is_stored_in_parts(conn, sha256)? {
        let bytes = crate::get_binary_blob(conn, sha256)?;
        return Ok(bytes.map(|bytes| bytes.chunks(FILE_PART_BYTES).map(hex_sha256).collect()));
    }
    let digests: Vec<String> = conn
        .prepare_cached(
            "SELECT part_sha256 FROM file_part_order WHERE file_sha256 = ?1 ORDER BY ordinal",
        )
        .and_then(|mut select| select.query_map([sha256], |row| row.get(0))?.collect())
        .map_err(StorageError::corrupt)?;
    let parts: i64 = conn
        .prepare_cached("SELECT (byte_length + ?2 - 1) / ?2 FROM binary_blobs WHERE sha256 = ?1")
        .and_then(|mut select| {
            select.query_row(rusqlite::params![sha256, FILE_PART_BYTES as i64], |row| {
                row.get(0)
            })
        })
        .map_err(StorageError::corrupt)?;
    if digests.len() as i64 != parts {
        return Err(damaged(sha256));
    }
    Ok(Some(digests))
}

/// The part of the file `sha256` at `position`, which hashes to `part_sha256`.
/// Anything else is [`StorageError::BlobIntegrity`].
pub fn read_file_part(
    conn: &Connection,
    sha256: &str,
    position: usize,
    part_sha256: &str,
) -> Result<Vec<u8>, StorageError> {
    let sql = if is_stored_in_parts(conn, sha256)? {
        "SELECT p.bytes FROM file_part_order o JOIN file_parts p ON p.sha256 = o.part_sha256 \
         WHERE o.file_sha256 = ?1 AND o.ordinal = ?2"
    } else {
        "SELECT substr(bytes, ?2 * 1048576 + 1, 1048576) FROM binary_blobs WHERE sha256 = ?1"
    };
    conn.prepare_cached(sql)
        .and_then(|mut select| {
            select
                .query_row(rusqlite::params![sha256, position as i64], |row| {
                    row.get::<_, Vec<u8>>(0)
                })
                .optional()
        })
        .map_err(StorageError::corrupt)?
        .filter(|bytes| hex_sha256(bytes) == part_sha256)
        .ok_or_else(|| damaged(sha256))
}

/// Write the content stored under `sha256` to `out` and return its length, or
/// `None` when there is none. Parts are read one at a time, inline content
/// whole. The digest is known only after the last byte, so on an error the
/// caller must discard what `out` received.
pub fn copy_binary_blob(
    conn: &Connection,
    sha256: &str,
    out: &mut dyn Write,
) -> Result<Option<u64>, StorageError> {
    // Another connection can move the content inline between these reads.
    let snapshot = crate::text::ReadSnapshot::new(conn).map_err(StorageError::corrupt)?;
    snapshot.finish(copy_in_snapshot(conn, sha256, out), StorageError::corrupt)
}

fn copy_in_snapshot(
    conn: &Connection,
    sha256: &str,
    out: &mut dyn Write,
) -> Result<Option<u64>, StorageError> {
    let row: Option<(i64, i64)> = conn
        .query_row(
            "SELECT byte_length, length(bytes) FROM binary_blobs WHERE sha256 = ?1",
            [sha256],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(StorageError::corrupt)?;
    let Some((byte_length, inline_length)) = row else {
        return Ok(None);
    };
    if inline_length == 0 && byte_length > 0 {
        copy_parts(conn, sha256, byte_length, out)?;
    } else {
        let bytes = crate::get_binary_blob(conn, sha256)?.ok_or_else(|| damaged(sha256))?;
        out.write_all(&bytes).map_err(StorageError::persist)?;
    }
    Ok(Some(byte_length as u64))
}

/// Write the parts of `sha256` to `out` in order. Anything but exactly the
/// file they were stored from is [`StorageError::BlobIntegrity`].
fn copy_parts(
    conn: &Connection,
    sha256: &str,
    byte_length: i64,
    out: &mut dyn Write,
) -> Result<(), StorageError> {
    if byte_length > MAX_BLOB_BYTES as i64 || !has_large_file_tables(conn)? {
        return Err(damaged(sha256));
    }
    let mut statement = conn
        .prepare_cached(
            "SELECT o.ordinal, p.bytes FROM file_part_order o \
             JOIN file_parts p ON p.sha256 = o.part_sha256 \
             WHERE o.file_sha256 = ?1 ORDER BY o.ordinal",
        )
        .map_err(StorageError::corrupt)?;
    let mut rows = statement.query([sha256]).map_err(StorageError::corrupt)?;
    let mut whole = Sha256::new();
    let mut total = 0_i64;
    while let Some(row) = rows.next().map_err(StorageError::corrupt)? {
        let ordinal: i64 = row.get(0).map_err(StorageError::corrupt)?;
        let bytes = row
            .get_ref(1)
            .map_err(StorageError::corrupt)?
            .as_blob()
            .map_err(StorageError::corrupt)?;
        // Every part before this one was full, or the file is not whole.
        if ordinal.checked_mul(FILE_PART_BYTES as i64) != Some(total) || bytes.is_empty() {
            return Err(damaged(sha256));
        }
        total += bytes.len() as i64;
        if total > byte_length {
            return Err(damaged(sha256));
        }
        whole.update(bytes);
        out.write_all(bytes).map_err(StorageError::persist)?;
    }
    if total != byte_length || hex(&whole.finalize()) != sha256 {
        return Err(damaged(sha256));
    }
    Ok(())
}

/// Keep `bytes` inline for content that was stored in parts, for a writer
/// whose readers take the row's own bytes. The caller has hashed `bytes` to
/// `sha256` and found the stored content whole. Does nothing to content that
/// is already inline. Parts that another file shares stay.
pub(crate) fn keep_inline(
    conn: &Connection,
    sha256: &str,
    bytes: &[u8],
) -> Result<(), StorageError> {
    if !is_stored_in_parts(conn, sha256)? {
        return Ok(());
    }
    atomically(conn, || {
        conn.execute(
            "UPDATE binary_blobs SET bytes = ?2 WHERE sha256 = ?1",
            rusqlite::params![sha256, bytes],
        )
        .and_then(|_| {
            conn.prepare(
                "DELETE FROM file_part_order WHERE file_sha256 = ?1 RETURNING part_sha256",
            )?
            .query_map([sha256], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<std::collections::BTreeSet<_>>>()
        })
        .and_then(|parts| {
            let mut remove = conn.prepare(
                "DELETE FROM file_parts WHERE sha256 = ?1 \
                 AND NOT EXISTS (SELECT 1 FROM file_part_order WHERE part_sha256 = ?1)",
            )?;
            parts
                .iter()
                .try_for_each(|part| remove.execute([part]).map(drop))
        })
        .map_err(StorageError::persist)
    })
}

#[cfg(test)]
mod tests;
