//! What History calls the folders of a version, for capture and for a path
//! that came from the disk.
use super::ActorHandle;
use crate::RuntimeError;
use dohc_engine_files::HistoryFolders;
use dohc_engine_files::folder_names::{history_paths, path_once_gone, spelled_otherwise};
use dohc_engine_storage::{EngineStore, StorageError};
use rusqlite::{OptionalExtension as _, params};
use std::cell::LazyCell;
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;

/// The active version's folder names, with what tells whether History can have
/// changed them since.
#[derive(Debug, Clone)]
pub struct FolderNames {
    pub names: Arc<HistoryFolders>,
    version_id: String,
    revision: (i64, i64),
}

impl ActorHandle {
    /// The folder names of every file the active version has, protected files and
    /// files that have not reached the disk included, or `None` when it has the
    /// same files at the same paths as when `known` was read. An edit costs no
    /// read of them, so capture asks at every look.
    pub async fn folder_names_since(
        &self,
        workspace_id: String,
        known: Option<FolderNames>,
    ) -> Result<Option<FolderNames>, RuntimeError> {
        let read = self
            .run(move |store, _| {
                let version_id = active_version(store, &workspace_id)?;
                let revision = store.read_with(|conn| {
                    crate::links::cache::revision(conn, &workspace_id, &version_id)
                })?;
                if known.is_some_and(|known| {
                    known.version_id == version_id && known.revision == revision
                }) {
                    return Ok(None);
                }
                let files = files_at(store, &workspace_id, &version_id, |_| true)?;
                Ok(Some((files, version_id, revision)))
            })
            .await?;
        let Some((files, version_id, revision)) = read else {
            return Ok(None);
        };
        // Every file of the version, so off the actor.
        let names = tokio::task::spawn_blocking(move || history_folders(&files))
            .await
            .map_err(|_| RuntimeError::ActorUnavailable)?;
        Ok(Some(FolderNames {
            names: Arc::new(names),
            version_id,
            revision,
        }))
    }

    /// History's path for each file a caller names by a path in `asked`, which
    /// may spell its folder as the disk below `root` does, or did. It is the path
    /// asked for when `version_id`, or the active version, has a file there, or
    /// knows no other name for it. For a folder, which ends in `/`, every path
    /// History has for it, as it can have files under several. A file at that
    /// path is no folder, and costs no look at the others.
    pub async fn history_paths(
        &self,
        workspace_id: String,
        version_id: Option<String>,
        root: PathBuf,
        asked: Vec<String>,
    ) -> Result<Vec<Vec<String>>, RuntimeError> {
        let mut found: Vec<Vec<String>> = asked.iter().map(|path| vec![path.clone()]).collect();
        let read = self
            .run(move |store, _| {
                let version_id = match version_id {
                    Some(version_id) => version_id,
                    None => active_version(store, &workspace_id)?,
                };
                let mut unknown = Vec::new();
                for (at, path) in asked.into_iter().enumerate() {
                    if !has_file(
                        store,
                        &workspace_id,
                        &version_id,
                        path.trim_end_matches('/'),
                    )? {
                        unknown.push((at, path));
                    }
                }
                // Nearly every request ends here.
                if !unknown.iter().any(|(_, path)| path.contains('/')) {
                    return Ok(None);
                }
                let folders: HashSet<&str> = unknown
                    .iter()
                    .filter_map(|(_, path)| Some(path.rsplit_once('/')?.0))
                    .collect();
                let elsewhere = files_at(store, &workspace_id, &version_id, |file| {
                    folders.iter().any(|folder| spelled_otherwise(folder, file))
                })?;
                if elsewhere.is_empty() {
                    return Ok(None);
                }
                let files = files_at(store, &workspace_id, &version_id, |_| true)?;
                Ok(Some((unknown, elsewhere, files)))
            })
            .await?;
        let Some((unknown, elsewhere, files)) = read else {
            return Ok(found);
        };
        let mapped = tokio::task::spawn_blocking(move || {
            let names = LazyCell::new(|| Arc::new(history_folders(&files)));
            let elsewhere: Vec<String> = elsewhere.into_iter().map(|(path, _)| path).collect();
            unknown
                .into_iter()
                .map(|(at, path)| {
                    let paths = match path_once_gone(&root, &elsewhere, &path) {
                        Some(only) => vec![only.to_owned()],
                        None => history_paths(&root, &names, &path),
                    };
                    (at, paths)
                })
                .collect::<Vec<_>>()
        })
        .await
        .map_err(|_| RuntimeError::ActorUnavailable)?;
        for (at, paths) in mapped {
            if !paths.is_empty() {
                found[at] = paths;
            }
        }
        Ok(found)
    }
}

fn active_version(store: &EngineStore, workspace_id: &str) -> Result<String, RuntimeError> {
    Ok(store
        .read_with(|conn| dohc_engine_domain::store::get_active_version_in(conn, workspace_id))?
        .version_id)
}

fn has_file(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<bool, RuntimeError> {
    Ok(store.read_with(|conn| {
        conn.query_row(
            "SELECT 1 FROM path_aliases \
              WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3 \
             UNION ALL SELECT 1 FROM secret_files \
              WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3 LIMIT 1",
            params![workspace_id, version_id, path],
            |_| Ok(()),
        )
        .optional()
        .map(|found| found.is_some())
        .map_err(StorageError::corrupt_public)
    })?)
}

/// Of all the files a version has, the paths `wanted` keeps, each with whether
/// the file is protected.
fn files_at(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    wanted: impl Fn(&str) -> bool,
) -> Result<Vec<(String, bool)>, RuntimeError> {
    Ok(store.read_with(|conn| {
        let mut statement = conn
            .prepare_cached(
                "SELECT path, 0 FROM path_aliases WHERE workspace_id = ?1 AND version_id = ?2 \
                 UNION ALL \
                 SELECT path, 1 FROM secret_files WHERE workspace_id = ?1 AND version_id = ?2",
            )
            .map_err(StorageError::corrupt_public)?;
        let mut rows = statement
            .query(params![workspace_id, version_id])
            .map_err(StorageError::corrupt_public)?;
        let mut files = Vec::new();
        while let Some(row) = rows.next().map_err(StorageError::corrupt_public)? {
            let path = row
                .get_ref(0)
                .and_then(|path| path.as_str().map_err(Into::into))
                .map_err(StorageError::corrupt_public)?;
            if wanted(path) {
                let protected = row.get(1).map_err(StorageError::corrupt_public)?;
                files.push((path.to_owned(), protected));
            }
        }
        Ok::<_, StorageError>(files)
    })?)
}

fn history_folders(files: &[(String, bool)]) -> HistoryFolders {
    HistoryFolders::of_files(
        files
            .iter()
            .map(|(path, protected)| (path.as_str(), *protected)),
    )
}
