use std::path::{Path, PathBuf};

use dohc_engine_files::search_policy::{
    SearchPolicySnapshot, path_is_search_indexed, read_engine_search_policy,
};
use dohc_engine_files::search_text::extract_search_text;
use dohc_engine_storage::EngineStore;
use rusqlite::{Transaction, params};

use crate::SyncError;

pub(crate) fn search_policy_for_store(store: &EngineStore) -> Option<SearchPolicySnapshot> {
    workspace_root_from_database(store.database_path()).map(|root| read_engine_search_policy(&root))
}

/// [`search_policy_for_store`] for a writer that holds only its connection.
pub(crate) fn search_policy_for_connection(
    conn: &rusqlite::Connection,
) -> Option<SearchPolicySnapshot> {
    conn.path()
        .map(Path::new)
        .and_then(workspace_root_from_database)
        .map(|root| read_engine_search_policy(&root))
}

// FTS5 scans every row to match its unindexed columns, so find the rowids in
// the content table's key index and delete those through FTS5.
const DELETE_FILE_SEARCH_ROW: &str = "DELETE FROM engine_search_files_fts \
    WHERE rowid IN (SELECT id FROM engine_search_files_fts_content \
        WHERE c0=?1 AND c1=?2 AND c2=?3)";

/// Deletes a document's rows in every version. The key index leads with the
/// workspace and version, so this names each version the workspace has.
pub(crate) const DELETE_DOCUMENT_SEARCH_ROWS: &str = "DELETE FROM engine_search_files_fts \
    WHERE rowid IN (SELECT id FROM engine_search_files_fts_content \
        WHERE c0=?1 AND c1 IN (SELECT version_id FROM versions WHERE workspace_id=?1) \
            AND c2=?2)";

pub(crate) fn delete_file_search_index(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<(), SyncError> {
    tx.prepare_cached(DELETE_FILE_SEARCH_ROW)
        .map_err(SyncError::persist)?
        .execute(params![workspace_id, version_id, object_id])
        .map_err(SyncError::persist)?;
    Ok(())
}

pub(crate) fn upsert_file_search_index(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    path: &str,
    text: Option<&str>,
    policy: Option<&SearchPolicySnapshot>,
) -> Result<(), SyncError> {
    let Some(policy) = policy.filter(|policy| !policy.is_degraded()) else {
        tx.execute(
            "UPDATE engine_search_index_state SET file_policy_degraded=1 \
             WHERE workspace_id=?1 AND version_id=?2",
            params![workspace_id, version_id],
        )
        .map_err(SyncError::persist)?;
        return Ok(());
    };
    delete_file_search_index(tx, workspace_id, version_id, object_id)?;
    if let Some(text) = text
        && path_is_search_indexed(policy, path)
    {
        let search_text = extract_search_text(path, text);
        tx.execute(
            "INSERT INTO engine_search_files_fts (workspace_id,version_id,object_id,path,text) \
             VALUES (?1,?2,?3,?4,?5)",
            params![
                workspace_id,
                version_id,
                object_id,
                path,
                search_text.as_ref()
            ],
        )
        .map_err(SyncError::persist)?;
    }
    Ok(())
}

fn workspace_root_from_database(database_path: &Path) -> Option<PathBuf> {
    let engine_dir = database_path.parent()?;
    // The store opens through its checked folder, by its ID on a Mac and by a
    // held descriptor on Linux. Neither names a workspace, so the folder's
    // current path does.
    #[cfg(target_vendor = "apple")]
    let engine_dir = &dohc_macos_files::path_by_name(engine_dir).ok()?;
    #[cfg(target_os = "linux")]
    let engine_dir = &dohc_linux_files::held::path_by_name(engine_dir).ok()?;
    let dohc_dir = engine_dir.parent()?;
    if database_path.file_name()? != "engine.db"
        || engine_dir.file_name()? != "engine"
        || dohc_dir.file_name()? != ".dohc"
    {
        return None;
    }
    dohc_dir.parent().map(Path::to_owned)
}

#[cfg(test)]
mod tests {
    use dohc_engine_storage::{EngineStore, NoFaults};
    use dohc_engine_testkit::ScratchDir;
    use serde_json::json;

    use super::{
        DELETE_DOCUMENT_SEARCH_ROWS, DELETE_FILE_SEARCH_ROW, delete_file_search_index,
        search_policy_for_store, upsert_file_search_index,
    };

    #[test]
    fn deletes_find_their_rows_through_the_key_index() {
        let (_scratch, _path, store) = dohc_engine_testkit::open_store();
        for (sql, bound) in [
            (DELETE_FILE_SEARCH_ROW, &["ws", "main", "object"][..]),
            (DELETE_DOCUMENT_SEARCH_ROWS, &["ws", "object"][..]),
        ] {
            let plan = store
                .read_with(|conn| {
                    conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}"))?
                        .query_map(rusqlite::params_from_iter(bound), |row| {
                            row.get::<_, String>(3)
                        })?
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .expect("query plan");
            assert!(
                plan.iter().any(|line| line.contains(
                    "USING COVERING INDEX idx_engine_search_files_key (c0=? AND c1=? AND c2=?)"
                )),
                "{plan:?}"
            );
            // FTS5 names a lookup by rowid `0:=` and a scan of every row `0:`.
            assert!(
                plan.iter()
                    .all(|line| !line.ends_with("VIRTUAL TABLE INDEX 0:")),
                "{plan:?}"
            );
        }
    }

    #[test]
    fn replicated_changes_leave_exactly_the_right_search_rows() {
        let (_scratch, path, mut store) = dohc_engine_testkit::open_store();
        let dohc_dir = path.parent().unwrap().parent().unwrap();
        std::fs::write(
            dohc_dir.join("visibility.toml"),
            "[[rule]]\npath = \"private/**\"\nvisibility = \"hidden\"\n",
        )
        .expect("write visibility");
        let policy = search_policy_for_store(&store).expect("search policy");
        let matches = |store: &EngineStore, term: &str| {
            store
                .read_with(|conn| {
                    conn.prepare(
                        "SELECT workspace_id||'/'||version_id||'/'||object_id||'/'||path \
                         FROM engine_search_files_fts \
                         WHERE engine_search_files_fts MATCH ?1 ORDER BY 1",
                    )?
                    .query_map([term], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()
                })
                .expect("search rows")
        };
        let upsert = |store: &mut EngineStore,
                      version: &str,
                      object: &str,
                      path: &str,
                      text: Option<&str>| {
            store
                .write_with(&NoFaults, |tx| {
                    upsert_file_search_index(tx, "ws", version, object, path, text, Some(&policy))
                })
                .expect("index file");
        };
        // Neighbours share every key column but one, and `file` is indexed twice.
        store
            .write_with(&NoFaults, |tx| {
                tx.execute_batch(
                    "INSERT INTO versioned_workspaces (workspace_id,main_version_id) \
                       VALUES ('ws','main'),('other','main');
                     INSERT INTO versions (workspace_id,version_id,kind,name,created_at_ms) \
                       VALUES ('ws','main','main','main',1),('ws','branch','named','branch',1), \
                              ('other','main','main','main',1);
                     INSERT INTO engine_search_files_fts \
                       (workspace_id,version_id,object_id,path,text) VALUES \
                       ('ws','main','file','old.md','original'), \
                       ('ws','main','file','old.md','original'), \
                       ('ws','branch','file','old.md','original'), \
                       ('ws','main','neighbour','near.md','original'), \
                       ('other','main','file','far.md','original');",
                )
                .map_err(crate::SyncError::persist)
            })
            .expect("seed rows");
        let others = [
            "other/main/file/far.md",
            "ws/branch/file/old.md",
            "ws/main/neighbour/near.md",
        ];

        upsert(&mut store, "main", "file", "old.md", Some("updated"));
        assert_eq!(matches(&store, "original"), others);
        assert_eq!(matches(&store, "updated"), ["ws/main/file/old.md"]);

        upsert(&mut store, "main", "file", "new.md", Some("updated"));
        assert_eq!(matches(&store, "updated"), ["ws/main/file/new.md"]);

        upsert(
            &mut store,
            "main",
            "file",
            "private/new.md",
            Some("updated"),
        );
        assert!(matches(&store, "updated").is_empty(), "hidden path");

        upsert(&mut store, "main", "file", "new.md", Some("updated"));
        upsert(&mut store, "main", "file", "new.md", None);
        assert!(matches(&store, "updated").is_empty(), "binary file");

        upsert(&mut store, "main", "file", "new.md", Some("updated"));
        store
            .write_with(&NoFaults, |tx| {
                delete_file_search_index(tx, "ws", "main", "file")
            })
            .expect("delete file");
        assert!(matches(&store, "updated").is_empty(), "deleted file");
        assert_eq!(matches(&store, "original"), others);

        upsert(&mut store, "main", "file", "new.md", Some("updated"));
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(DELETE_DOCUMENT_SEARCH_ROWS, ["ws", "file"])
                    .map_err(crate::SyncError::persist)
            })
            .expect("delete document");
        assert!(matches(&store, "updated").is_empty(), "every version");
        assert_eq!(
            matches(&store, "original"),
            ["other/main/file/far.md", "ws/main/neighbour/near.md"]
        );
    }

    #[test]
    fn replicated_write_indexes_only_excalidraw_text() {
        let scratch = ScratchDir::new().expect("scratch");
        let database = dohc_engine_testkit::engine_db_path(&scratch).expect("database path");
        let mut store = EngineStore::open(&database, 1).expect("open store");
        let policy = search_policy_for_store(&store).expect("search policy");
        let scene = json!({
            "type": "excalidraw",
            "elements": [
                {
                    "type": "text",
                    "text": "synclivetextneedle",
                    "originalText": "synclivetextneedle",
                    "isDeleted": false
                },
                {
                    "type": "text",
                    "text": "syncdeletedtextneedle",
                    "originalText": "syncdeletedtextneedle",
                    "isDeleted": true
                }
            ],
            "files": {
                "image": { "dataURL": "data:image/png;base64,SYNCBASE64SECRET" }
            }
        })
        .to_string();

        store
            .write_with(&NoFaults, |tx| {
                upsert_file_search_index(
                    tx,
                    "workspace",
                    "main",
                    "drawing-object",
                    "board.excalidraw",
                    Some(&scene),
                    Some(&policy),
                )
            })
            .expect("index replicated drawing");
        let indexed: String = store
            .read_with(|connection| {
                connection.query_row(
                    "SELECT text FROM engine_search_files_fts WHERE object_id='drawing-object'",
                    [],
                    |row| row.get(0),
                )
            })
            .expect("read drawing index");
        assert_eq!(indexed, "synclivetextneedle");

        let invalid = r#"{"type":"excalidraw","elements":["syncinvalidrawneedle"#;
        store
            .write_with(&NoFaults, |tx| {
                upsert_file_search_index(
                    tx,
                    "workspace",
                    "main",
                    "drawing-object",
                    "board.excalidraw",
                    Some(invalid),
                    Some(&policy),
                )
            })
            .expect("index invalid replicated drawing");
        let indexed: String = store
            .read_with(|connection| {
                connection.query_row(
                    "SELECT text FROM engine_search_files_fts WHERE object_id='drawing-object'",
                    [],
                    |row| row.get(0),
                )
            })
            .expect("read invalid drawing index");
        assert!(indexed.is_empty(), "invalid drawing body leaked: {indexed}");
    }
}
