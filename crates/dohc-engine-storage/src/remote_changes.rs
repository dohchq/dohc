//! How many changes that did not originate on this computer the engine has
//! applied to each workspace. A caller records the count with a decision
//! and reads it again later: an unchanged count proves nobody else's change
//! arrived in between. The share roster uses it to tell whether a new
//! editor's change could have arrived since its last listing of grants.
//!
//! Each apply path counts in the transaction that commits the change, at the
//! point where it knows the change is new, so a replay or a redelivery never
//! counts twice and a crash never loses a count. The count only grows, except
//! that restoring a backup replaces it with the backup's: compare for
//! equality, never for order.
//!
//! Live reload can also ask which paths changed since its first read on
//! this connection. Losing that evidence falls back to the durable count.

use crate::error::StorageError;
use rusqlite::{Connection, OptionalExtension, params};

const MAX_SCOPE_ROWS: usize = 4096;
const MAX_PATH_BYTES: usize = 4096;

/// Count one applied change that did not originate on this computer.
pub fn count_remote_change_in_tx(
    conn: &Connection,
    workspace_id: &str,
) -> Result<(), StorageError> {
    increment(conn, workspace_id).map(|_| ())
}

fn increment(conn: &Connection, workspace_id: &str) -> Result<i64, StorageError> {
    conn.query_row(
        "INSERT INTO remote_changes (workspace_id, applied) VALUES (?1, 1) \
         ON CONFLICT(workspace_id) DO UPDATE SET applied = applied + 1 RETURNING applied",
        [workspace_id],
        |row| row.get(0),
    )
    .map_err(StorageError::persist_public)
}

/// Count a change whose complete file scope is known. An empty slice is
/// reserved for operations known to touch no file. An unscoped count, a
/// reopened connection or an eviction breaks the run of covered counts.
pub fn count_remote_paths_in_tx(
    conn: &Connection,
    workspace_id: &str,
    paths: &[&str],
) -> Result<(), StorageError> {
    let applied = increment(conn, workspace_id)?;
    if paths.len() >= MAX_SCOPE_ROWS
        || paths
            .iter()
            .any(|path| path.is_empty() || path.len() > MAX_PATH_BYTES)
    {
        return Ok(());
    }
    // The empty key covers (since, last]. Other keys keep just their last
    // touch, even when edits alternate between several documents.
    conn.execute_batch(
        "CREATE TEMP TABLE IF NOT EXISTS remote_paths (
            workspace TEXT, path TEXT, last INTEGER, since INTEGER,
            PRIMARY KEY(workspace, path)
        ) STRICT;",
    )
    .map_err(StorageError::persist_public)?;
    conn.execute(
        "INSERT INTO temp.remote_paths VALUES (?1,'',?2,?2-1)
         ON CONFLICT(workspace,path) DO UPDATE SET
           since=CASE WHEN last=?2-1 THEN since ELSE ?2-1 END, last=?2",
        params![workspace_id, applied],
    )
    .map_err(StorageError::persist_public)?;
    for path in paths {
        conn.execute(
            "INSERT INTO temp.remote_paths VALUES (?1,?2,?3,NULL)
             ON CONFLICT(workspace,path) DO UPDATE SET last=?3",
            params![workspace_id, path, applied],
        )
        .map_err(StorageError::persist_public)?;
    }
    // Bound the cache independently of the number of files in the home.
    if conn
        .query_row("SELECT count(*) FROM temp.remote_paths", [], |row| {
            row.get::<_, i64>(0)
        })
        .map_err(StorageError::corrupt_public)?
        > MAX_SCOPE_ROWS as i64
    {
        conn.execute("DELETE FROM temp.remote_paths", [])
            .map_err(StorageError::persist_public)?;
    }
    Ok(())
}

/// These writes count when parked. A later drain can create a recovery
/// copy at a different path without another count.
fn remote_writes_pending_in(conn: &Connection, workspace_id: &str) -> Result<bool, StorageError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates WHERE workspace_id=?1)
             OR EXISTS(SELECT 1 FROM owner_pending_settlements WHERE workspace_id=?1 AND applied=0)
             OR EXISTS(SELECT 1 FROM replication_refused_ydoc_blobs WHERE workspace_id=?1
                       AND counted=1 AND replayed=0 AND reason='ydoc-note-uses-a-newer-body-format')",
        [workspace_id],
        |row| row.get(0),
    )
    .map_err(StorageError::corrupt_public)
}

/// None unless every count since the baseline has a known scope. Refuse
/// a new baseline between parking a change and applying it.
pub fn remote_paths_since_in(
    conn: &Connection,
    workspace_id: &str,
    since: i64,
    applied: i64,
) -> Result<Option<Vec<String>>, StorageError> {
    if since == applied && since >= 0 {
        return Ok((!remote_writes_pending_in(conn, workspace_id)?).then(Vec::new));
    }
    if since < 0
        || since > applied
        || !conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_temp_master WHERE name='remote_paths')",
                [],
                |row| row.get::<_, bool>(0),
            )
            .map_err(StorageError::corrupt_public)?
    {
        return Ok(None);
    }
    let covered: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM temp.remote_paths
         WHERE workspace=?1 AND path='' AND since<=?2 AND last=?3)",
            params![workspace_id, since, applied],
            |row| row.get(0),
        )
        .map_err(StorageError::corrupt_public)?;
    if !covered {
        return Ok(None);
    }
    let mut stmt = conn
        .prepare("SELECT path FROM temp.remote_paths WHERE workspace=?1 AND path<>'' AND last>?2")
        .map_err(StorageError::corrupt_public)?;
    stmt.query_map(params![workspace_id, since], |row| row.get(0))
        .map_err(StorageError::corrupt_public)?
        .collect::<Result<_, _>>()
        .map(Some)
        .map_err(StorageError::corrupt_public)
}

/// How many changes that did not originate on this computer the engine has
/// applied to the workspace; 0 before the first.
pub fn remote_changes_applied_in(
    conn: &Connection,
    workspace_id: &str,
) -> Result<i64, StorageError> {
    Ok(conn
        .query_row(
            "SELECT applied FROM remote_changes WHERE workspace_id = ?1",
            params![workspace_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(StorageError::corrupt_public)?
        .unwrap_or(0))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{EngineStore, NoFaults};

    #[test]
    fn evicting_paths_drops_the_proof_but_keeps_the_count() {
        let dir = dohc_test_scratch::ScratchDir::new_named("remote-eviction").unwrap();
        let mut store = EngineStore::open(&dir.join("engine.db"), 1).unwrap();
        store
            .write_with(&NoFaults, |conn| {
                let paths: Vec<_> = (1..MAX_SCOPE_ROWS).map(|i| format!("{i}.md")).collect();
                let refs: Vec<_> = paths.iter().map(String::as_str).collect();
                count_remote_paths_in_tx(conn, "ws", &refs).unwrap();
                count_remote_paths_in_tx(conn, "ws", &["1.md"]).unwrap();
                assert_eq!(
                    remote_paths_since_in(conn, "ws", 1, 2).unwrap().unwrap(),
                    ["1.md"]
                );
                count_remote_paths_in_tx(conn, "ws", &["next.md"]).unwrap();
                assert_eq!(remote_paths_since_in(conn, "ws", 2, 3).unwrap(), None);
                count_remote_paths_in_tx(conn, "ws", &["last.md"]).unwrap();
                assert_eq!(remote_paths_since_in(conn, "ws", 2, 4).unwrap(), None);
                assert_eq!(
                    remote_paths_since_in(conn, "ws", 3, 4).unwrap().unwrap(),
                    ["last.md"]
                );
                assert_eq!(remote_changes_applied_in(conn, "ws").unwrap(), 4);
                Ok::<_, StorageError>(())
            })
            .unwrap();
    }

    #[test]
    fn path_evidence_covers_only_the_contiguous_run_on_this_connection() {
        let dir = dohc_test_scratch::ScratchDir::new_named("remote-paths").unwrap();
        let path = dir.join("engine.db");
        let mut store = EngineStore::open(&path, 1).unwrap();
        let read = |store: &EngineStore, since| {
            store
                .read_with(|conn| {
                    remote_paths_since_in(conn, "ws", since, remote_changes_applied_in(conn, "ws")?)
                })
                .unwrap()
        };
        store
            .write_with(&NoFaults, |tx| {
                count_remote_paths_in_tx(tx, "ws", &["a.md"])?;
                count_remote_paths_in_tx(tx, "ws", &["b.md"])?;
                count_remote_paths_in_tx(tx, "ws", &["a.md"])?;
                count_remote_paths_in_tx(tx, "ws", &[])?;
                count_remote_paths_in_tx(tx, "other", &["unrelated.md"])
            })
            .unwrap();
        let mut paths = read(&store, 0).unwrap();
        paths.sort();
        assert_eq!(paths, ["a.md", "b.md"]);
        assert_eq!(read(&store, 2).unwrap(), ["a.md"]);
        assert!(read(&store, 3).unwrap().is_empty());
        store
            .write_with(&NoFaults, |tx| {
                tx.execute_batch("SAVEPOINT abandoned").unwrap();
                count_remote_paths_in_tx(tx, "ws", &["rolled-back"])?;
                tx.execute_batch("ROLLBACK TO abandoned; RELEASE abandoned")
                    .unwrap();
                count_remote_paths_in_tx(tx, "ws", &["kept"])
            })
            .unwrap();
        assert_eq!(read(&store, 4).unwrap(), ["kept"]);
        store
            .write_with(&NoFaults, |tx| count_remote_change_in_tx(tx, "ws"))
            .unwrap();
        assert_eq!(read(&store, 5), None);
        store
            .write_with(&NoFaults, |tx| {
                count_remote_paths_in_tx(tx, "ws", &["c.md"])
            })
            .unwrap();
        assert_eq!(read(&store, 5), None);
        assert_eq!(read(&store, 6).unwrap(), ["c.md"]);
        drop(store);
        let reopened = EngineStore::open(&path, 2).unwrap();
        assert_eq!(read(&reopened, 6), None);
        assert_eq!(
            reopened
                .read_with(|conn| remote_changes_applied_in(conn, "ws"))
                .unwrap(),
            7
        );
    }

    #[test]
    fn the_count_grows_per_workspace_and_survives_reopening() {
        let dir = dohc_test_scratch::ScratchDir::new_named("remote-changes").expect("scratch");
        let path = dir.join("engine.db");
        {
            let mut store = EngineStore::open(&path, 1).expect("open");
            for workspace_id in ["ws-a", "ws-a", "ws-b"] {
                store
                    .write_with(&NoFaults, |tx| count_remote_change_in_tx(tx, workspace_id))
                    .expect("count");
            }
        }
        let store = EngineStore::open(&path, 2).expect("reopen");
        let read = |workspace_id| {
            store
                .read_with(|conn| remote_changes_applied_in(conn, workspace_id))
                .expect("read")
        };
        assert_eq!((read("ws-a"), read("ws-b"), read("ws-c")), (2, 1, 0));
    }
}
