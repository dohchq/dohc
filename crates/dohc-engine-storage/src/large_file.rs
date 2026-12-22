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

/// The tables a store has once large files are enabled.
pub(crate) const LARGE_FILE_TABLES: &[&str] = &["file_parts", "file_part_order"];

pub(crate) fn has_large_file_tables(conn: &Connection) -> Result<bool, StorageError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='file_part_order')",
        [],
        |row| row.get(0),
    )
    .map_err(StorageError::corrupt)
}

fn damaged(sha256: &str) -> StorageError {
    StorageError::BlobIntegrity {
        sha256: sha256.to_owned(),
    }
}

/// Store the `byte_length` bytes of `content` under `claimed_sha256`, holding
/// one part in memory at a time. Content that does not match the claim is
/// [`StorageError::BlobIntegrity`], and a failed put leaves `tx` as it was.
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
            .map_err(StorageError::classify_io)?;
        if bytes.len() as u64 != byte_length {
            return Err(damaged(&sha256));
        }
        return crate::put_binary_blob_verified(tx, &sha256, &bytes).map(drop);
    }
    tx.execute_batch("SAVEPOINT put_file_blob")
        .map_err(StorageError::persist)?;
    let stored = put_parts(tx, &sha256, byte_length, &mut content);
    tx.execute_batch(if stored.is_ok() {
        "RELEASE put_file_blob"
    } else {
        "ROLLBACK TO put_file_blob; RELEASE put_file_blob"
    })
    .map_err(StorageError::persist)?;
    stored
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
    let mut whole = Sha256::new();
    let mut total = 0_u64;
    let mut part = Vec::with_capacity(FILE_PART_BYTES);
    for ordinal in 0_i64.. {
        part.clear();
        content
            .take(FILE_PART_BYTES as u64)
            .read_to_end(&mut part)
            .map_err(StorageError::classify_io)?;
        if part.is_empty() {
            break;
        }
        whole.update(&part);
        total += part.len() as u64;
        if added {
            put_part(tx, sha256, ordinal, &part)?;
        }
    }
    if total != byte_length || hex(&whole.finalize()) != sha256 {
        return Err(damaged(sha256));
    }
    // Content already stored keeps its form, once it is known to be whole.
    if !added && copy_binary_blob(tx, sha256, &mut std::io::sink())? != Some(byte_length) {
        return Err(damaged(sha256));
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
    let added = tx
        .prepare_cached("INSERT OR IGNORE INTO file_parts (sha256, bytes) VALUES (?1, ?2)")
        .and_then(|mut insert| insert.execute(rusqlite::params![sha256, bytes]))
        .map_err(StorageError::persist)?;
    if added == 0 {
        // A shared part must still hold these bytes, or this file would be
        // stored damaged.
        let same: bool = tx
            .prepare_cached("SELECT bytes = ?2 FROM file_parts WHERE sha256 = ?1")
            .and_then(|mut select| {
                select.query_row(rusqlite::params![sha256, bytes], |row| row.get(0))
            })
            .map_err(StorageError::corrupt)?;
        if !same {
            return Err(damaged(file_sha256));
        }
    }
    tx.prepare_cached(
        "INSERT INTO file_part_order (file_sha256, ordinal, part_sha256) VALUES (?1, ?2, ?3)",
    )
    .and_then(|mut insert| insert.execute(rusqlite::params![file_sha256, ordinal, sha256]))
    .map(drop)
    .map_err(StorageError::persist)
}

/// Write the content stored under `sha256` to `out` and return its length, or
/// `None` when there is none. The digest is known only after the last byte, so
/// on an error the caller must discard what `out` received.
pub fn copy_binary_blob(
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
    } else if let Some(bytes) = crate::get_binary_blob(conn, sha256)? {
        out.write_all(&bytes).map_err(StorageError::classify_io)?;
    }
    Ok(Some(byte_length as u64))
}

/// Write the parts of `sha256` to `out` in order. Anything but exactly the
/// file they were stored from is [`StorageError::BlobIntegrity`].
pub(crate) fn copy_parts(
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
        out.write_all(bytes).map_err(StorageError::classify_io)?;
    }
    if total != byte_length || hex(&whole.finalize()) != sha256 {
        return Err(damaged(sha256));
    }
    Ok(())
}

/// Keep `bytes` inline for content that was stored in parts, for a writer
/// whose readers take the row's own bytes. The caller has hashed `bytes` to
/// `sha256`. Does nothing to content that is already inline.
pub(crate) fn keep_inline(
    conn: &Connection,
    sha256: &str,
    bytes: &[u8],
) -> Result<(), StorageError> {
    if bytes.is_empty() || !has_large_file_tables(conn)? {
        return Ok(());
    }
    let in_parts = conn
        .execute(
            "UPDATE binary_blobs SET bytes = ?2 \
             WHERE sha256 = ?1 AND byte_length = ?3 AND length(bytes) = 0 \
               AND EXISTS (SELECT 1 FROM file_part_order WHERE file_sha256 = ?1)",
            rusqlite::params![sha256, bytes, bytes.len() as i64],
        )
        .map_err(StorageError::persist)?;
    if in_parts > 0 {
        conn.execute(
            "DELETE FROM file_part_order WHERE file_sha256 = ?1",
            [sha256],
        )
        .map_err(StorageError::persist)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
