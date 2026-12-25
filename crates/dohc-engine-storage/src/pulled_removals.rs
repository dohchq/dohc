//! Files a pull took out of History that may still be on disk.
//!
//! A pull changes History first and the folder in a later step. When capture
//! lists the folder afresh in between, or dohc stops there and opens again, it
//! finds a file History no longer has. That file is the old copy. Recorded as
//! new, it would come back on every device. Its path stays here until the step
//! that writes the pull's files has run.
use crate::StorageError;
use rusqlite::{Connection, Transaction, params};

/// A pull took the file at `path` out of History.
pub fn note_in(tx: &Transaction<'_>, workspace_id: &str, path: &str) -> Result<(), StorageError> {
    tx.prepare_cached("INSERT OR IGNORE INTO pulled_removals(workspace_id,path) VALUES (?1,?2)")
        .and_then(|mut statement| statement.execute(params![workspace_id, path]))
        .map_err(StorageError::persist_public)?;
    Ok(())
}

/// Whether a pull's files may still need to change in this workspace.
pub fn any_in(conn: &Connection, workspace_id: &str) -> Result<bool, StorageError> {
    conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM pulled_removals WHERE workspace_id=?1)")
        .and_then(|mut statement| statement.query_row([workspace_id], |row| row.get(0)))
        .map_err(StorageError::corrupt_public)
}

/// The pull's files at `path` are written, so a file there now is a new one.
pub fn clear_in(tx: &Transaction<'_>, workspace_id: &str, path: &str) -> Result<(), StorageError> {
    tx.prepare_cached("DELETE FROM pulled_removals WHERE workspace_id=?1 AND path=?2")
        .and_then(|mut statement| statement.execute(params![workspace_id, path]))
        .map_err(StorageError::persist_public)?;
    Ok(())
}

/// Whether a pull took the file at `path` out of History, may not have taken
/// it off disk yet, and nothing in `version_id` has the path since.
pub fn waits_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<bool, StorageError> {
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM pulled_removals WHERE workspace_id=?1 AND path=?3)
             AND NOT EXISTS(SELECT 1 FROM path_aliases
                 WHERE workspace_id=?1 AND version_id=?2 AND path=?3)
             AND NOT EXISTS(SELECT 1 FROM secret_files
                 WHERE workspace_id=?1 AND version_id=?2 AND path=?3)",
    )
    .and_then(|mut statement| {
        statement.query_row(params![workspace_id, version_id, path], |row| row.get(0))
    })
    .map_err(StorageError::corrupt_public)
}

/// Whether History has the plain file at `path` with exactly this content.
pub fn history_holds_in(
    conn: &Connection,
    workspace_id: &str,
    path: &str,
    sha256: &str,
) -> Result<bool, StorageError> {
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM moments
                 WHERE after_blob_sha256=?3 AND workspace_id=?1 AND path=?2)
             OR EXISTS(SELECT 1 FROM moments
                 WHERE after_binary_sha256=?3 AND workspace_id=?1 AND path=?2)",
    )
    .and_then(|mut statement| {
        statement.query_row(params![workspace_id, path, sha256], |row| row.get(0))
    })
    .map_err(StorageError::corrupt_public)
}
