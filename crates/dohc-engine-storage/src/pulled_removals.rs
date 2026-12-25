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

/// Every path a pull took out of `version_id` and may have left on disk.
pub fn left_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<Vec<String>, StorageError> {
    conn.prepare_cached("SELECT path FROM pulled_removals WHERE workspace_id=?1 AND version_id=?2")
        .and_then(|mut statement| {
            statement
                .query_map([workspace_id, version_id], |row| row.get(0))?
                .collect()
        })
        .map_err(StorageError::corrupt_public)
}

/// The paths a pull took out of `version_id`, and may not have taken off disk
/// yet, that a disk can name `path`. None when the version has a file there.
/// Each comes with every version whose History can hold the copy on disk:
/// `version_id`, and the ones it was made from.
pub fn waiting_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    key: &str,
) -> Result<Vec<(String, String)>, StorageError> {
    conn.prepare_cached(
        "WITH RECURSIVE line(version_id) AS (
             SELECT ?2 UNION
             SELECT v.fork_version_id FROM line JOIN versions v
                 ON v.workspace_id=?1 AND v.version_id=line.version_id
             WHERE v.fork_version_id IS NOT NULL)
             SELECT line.version_id,r.path FROM pulled_removals r CROSS JOIN line
             WHERE r.workspace_id=?1 AND r.version_id=?2 AND r.path_key=?3
             AND NOT EXISTS(SELECT 1 FROM path_aliases
                 WHERE workspace_id=?1 AND version_id=?2 AND path=?4)
             AND NOT EXISTS(SELECT 1 FROM secret_files
                 WHERE workspace_id=?1 AND version_id=?2 AND path=?4)",
    )
    .and_then(|mut statement| {
        statement
            .query_map(params![workspace_id, version_id, key, path], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?
            .collect()
    })
    .map_err(StorageError::corrupt_public)
}

/// Whether `version_id`'s History has the plain file at `path` with exactly
/// this content.
pub fn history_holds_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    sha256: &str,
) -> Result<bool, StorageError> {
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM moments
                 WHERE after_blob_sha256=?4 AND workspace_id=?1 AND version_id=?2 AND path=?3)
             OR EXISTS(SELECT 1 FROM moments
                 WHERE after_binary_sha256=?4 AND workspace_id=?1 AND version_id=?2 AND path=?3)",
    )
    .and_then(|mut statement| {
        statement.query_row(params![workspace_id, version_id, path, sha256], |row| {
            row.get(0)
        })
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
        let waits = |store: &EngineStore, version| {
            store
                .read_with(|conn| waiting_in(conn, "ws", version, "docs/a.md", "docs/a.md"))
                .unwrap()
        };
        let removed = |store: &mut EngineStore, version, setup: &str| {
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute_batch(setup).unwrap();
                    note_in(tx, "ws", version, "Docs/a.md", "docs/a.md")
                })
                .unwrap();
            waits(store, version)
        };
        // Nothing takes this one off disk, and nothing would forget it.
        let outside_a_pull = removed(
            &mut store,
            "main",
            "INSERT INTO versioned_workspaces VALUES ('ws','main'); \
             INSERT INTO versions(workspace_id,version_id,kind,name,created_at_ms,fork_version_id) \
             VALUES ('ws','main','main','Main',0,NULL),('ws','draft','named','Draft',0,'main'); \
             INSERT INTO sync_identity(workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) \
             VALUES ('ws','origin','epoch','stream',0);",
        );
        assert!(outside_a_pull.is_empty());
        // Main's copy never came from the draft. The draft's can be Main's.
        let at = |version: &str| (version.to_owned(), "Docs/a.md".to_owned());
        assert_eq!(
            removed(
                &mut store,
                "main",
                "UPDATE sync_identity SET ordinary_pull_token='pull'"
            ),
            [at("main")]
        );
        assert!(waits(&store, "draft").is_empty());
        let mut from_draft = removed(&mut store, "draft", "");
        from_draft.sort();
        assert_eq!(from_draft, [at("draft"), at("main")]);
        store
            .write_with(&NoFaults, |tx| {
                tx.execute_batch("UPDATE sync_identity SET ordinary_pull_token=NULL")
                    .map_err(StorageError::persist_public)
            })
            .unwrap();
        assert!(waits(&store, "main").is_empty());
    }
}
