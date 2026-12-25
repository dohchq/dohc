//! Files a pull took out of History that may still be on disk.
//!
//! A pull changes History first and the folder in a later step. When capture
//! lists the folder afresh in between, or dohc stops there and opens again, it
//! finds a file History no longer has. That file is the old copy. Recorded as
//! new, it would come back on every device. Its path stays here until the step
//! that writes the pull's files has run, or the pull is over without it.
//!
//! `key` is the path as a disk that ignores case or Unicode normalization names
//! it, since capture can find the file under another spelling of its folder.
use crate::StorageError;
use rusqlite::{Connection, Transaction, params};

/// Another device's change took the file at `path` out of `version_id`. Only a
/// pull under way has a step that takes files off disk, and only its end
/// forgets the path, so outside one this notes nothing.
pub fn note_in(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    key: &str,
) -> Result<(), StorageError> {
    tx.prepare_cached(
        "INSERT OR IGNORE INTO pulled_removals(workspace_id,version_id,path_key,path)
             SELECT workspace_id,?2,?3,?4 FROM sync_identity
             WHERE workspace_id=?1 AND ordinary_pull_token IS NOT NULL",
    )
    .and_then(|mut statement| statement.execute(params![workspace_id, version_id, key, path]))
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
pub fn clear_in(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    key: &str,
) -> Result<(), StorageError> {
    tx.prepare_cached(
        "DELETE FROM pulled_removals
             WHERE workspace_id=?1 AND version_id=?2 AND path_key=?3 AND path=?4",
    )
    .and_then(|mut statement| statement.execute(params![workspace_id, version_id, key, path]))
    .map_err(StorageError::persist_public)?;
    Ok(())
}

/// The paths a pull took out of `version_id`, and may not have taken off disk
/// yet, that a disk can name `path`. None when the version has a file there.
pub fn waiting_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    key: &str,
) -> Result<Vec<String>, StorageError> {
    conn.prepare_cached(
        "SELECT path FROM pulled_removals
             WHERE workspace_id=?1 AND version_id=?2 AND path_key=?3
             AND NOT EXISTS(SELECT 1 FROM path_aliases
                 WHERE workspace_id=?1 AND version_id=?2 AND path=?4)
             AND NOT EXISTS(SELECT 1 FROM secret_files
                 WHERE workspace_id=?1 AND version_id=?2 AND path=?4)",
    )
    .and_then(|mut statement| {
        statement
            .query_map(params![workspace_id, version_id, key, path], |row| {
                row.get(0)
            })?
            .collect()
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{EngineStore, NoFaults};

    #[test]
    fn a_removal_waits_in_its_version_while_the_pull_runs() {
        let dir = dohc_test_scratch::ScratchDir::new_named("pulled-removals").unwrap();
        let mut store = EngineStore::open(&dir.join("engine.db"), 1).unwrap();
        let mut removed = |setup: &str| {
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute_batch(setup).unwrap();
                    note_in(tx, "ws", "main", "Docs/a.md", "docs/a.md")
                })
                .unwrap();
            store
                .read_with(|conn| waiting_in(conn, "ws", "main", "docs/a.md", "docs/a.md"))
                .unwrap()
        };
        // Nothing takes this one off disk, and nothing would forget it.
        let outside_a_pull = removed(
            "INSERT INTO versioned_workspaces VALUES ('ws','main'); \
             INSERT INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) \
             VALUES ('ws','origin','epoch','stream',0);",
        );
        assert!(outside_a_pull.is_empty());
        assert_eq!(
            removed("UPDATE sync_identity SET ordinary_pull_token='pull'"),
            ["Docs/a.md"]
        );
        let waits = |store: &EngineStore, version| {
            store
                .read_with(|conn| waiting_in(conn, "ws", version, "docs/a.md", "docs/a.md"))
                .unwrap()
        };
        assert!(waits(&store, "draft").is_empty());
        store
            .write_with(&NoFaults, |tx| {
                tx.execute_batch("UPDATE sync_identity SET ordinary_pull_token=NULL")
                    .map_err(StorageError::persist_public)
            })
            .unwrap();
        assert!(waits(&store, "main").is_empty());
    }
}
