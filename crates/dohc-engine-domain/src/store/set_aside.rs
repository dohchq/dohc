//! Files History has that this computer's folder does not hold, because its
//! disk can't use their names or its rules leave them out. Capture must never
//! read such a file's absence as a deletion, nor a file of the person's own at
//! that path as an edit of it. See `set_aside_files.sql`.
use crate::DomainError;
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetAsideFile {
    pub path: String,
    /// `name` or `rules`.
    pub reason: String,
    pub content_kind: FileContentKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileContentKind {
    Text,
    Binary,
    Secret,
}

impl FileContentKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Binary => "binary",
            Self::Secret => "secret",
        }
    }
}

/// SQL that holds when the file at alias `a` is set aside.
pub(super) const SET_ASIDE_SQL: &str = "EXISTS (SELECT 1 FROM set_aside_files f \
     WHERE f.workspace_id = a.workspace_id AND f.version_id = a.version_id \
       AND f.path = a.path)";

/// What the version has at a path. No row when it has no file there.
const FILE_AT_SQL: &str = "\
SELECT COALESCE(s.content_kind, 'text') FROM path_aliases a \
  JOIN snapshots s USING (workspace_id, version_id, object_id) \
 WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3 \
UNION ALL \
SELECT 'secret' FROM secret_files \
 WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3 LIMIT 1";

/// The kind of file the version has at `path`, if any.
pub fn file_kind_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<Option<FileContentKind>, DomainError> {
    conn.prepare_cached(FILE_AT_SQL)
        .map_err(DomainError::sql_corrupt)?
        .query_row(params![workspace_id, version_id, path], |row| {
            Ok(match row.get::<_, String>(0)?.as_str() {
                "secret" => FileContentKind::Secret,
                "binary" => FileContentKind::Binary,
                _ => FileContentKind::Text,
            })
        })
        .optional()
        .map_err(DomainError::sql_corrupt)
}

/// Every file of the version that is set aside, by path.
pub fn set_aside_files_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<Vec<SetAsideFile>, DomainError> {
    let rows = conn
        .prepare_cached(
            "SELECT path, reason FROM set_aside_files \
             WHERE workspace_id = ?1 AND version_id = ?2 ORDER BY path",
        )
        .map_err(DomainError::sql_corrupt)?
        .query_map(params![workspace_id, version_id], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(DomainError::sql_corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(DomainError::sql_corrupt)?;
    let mut files = Vec::with_capacity(rows.len());
    for (path, reason) in rows {
        if let Some(content_kind) = file_kind_in(conn, workspace_id, version_id, &path)? {
            files.push(SetAsideFile {
                path,
                reason,
                content_kind,
            });
        }
    }
    Ok(files)
}

/// Every path of the version with a row, including those whose file is gone
/// since. What the folder has at one is the person's own.
pub fn set_aside_paths_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<HashSet<String>, DomainError> {
    conn.prepare_cached(
        "SELECT path FROM set_aside_files WHERE workspace_id = ?1 AND version_id = ?2",
    )
    .map_err(DomainError::sql_corrupt)?
    .query_map(params![workspace_id, version_id], |row| row.get(0))
    .map_err(DomainError::sql_corrupt)?
    .collect::<Result<_, _>>()
    .map_err(DomainError::sql_corrupt)
}

/// Every file of the version that isn't set aside, by path.
pub fn held_paths_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<Vec<String>, DomainError> {
    conn.prepare_cached(&format!(
        "SELECT a.path FROM (\
           SELECT workspace_id, version_id, path FROM path_aliases \
           UNION ALL SELECT workspace_id, version_id, path FROM secret_files) a \
         WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND NOT {SET_ASIDE_SQL}"
    ))
    .map_err(DomainError::sql_corrupt)?
    .query_map(params![workspace_id, version_id], |row| row.get(0))
    .map_err(DomainError::sql_corrupt)?
    .collect::<Result<_, _>>()
    .map_err(DomainError::sql_corrupt)
}

/// Whether the version has a file at `path` that is set aside.
pub fn is_set_aside_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<bool, DomainError> {
    Ok(was_set_aside_in(conn, workspace_id, version_id, path)?
        && file_kind_in(conn, workspace_id, version_id, path)?.is_some())
}

/// Whether `path` has a row, even one whose file is gone since.
pub fn was_set_aside_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<bool, DomainError> {
    conn.prepare_cached(
        "SELECT EXISTS (SELECT 1 FROM set_aside_files \
         WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3)",
    )
    .map_err(DomainError::sql_corrupt)?
    .query_row(params![workspace_id, version_id, path], |row| row.get(0))
    .map_err(DomainError::sql_corrupt)
}

/// Rule exclusions hide the head from local file queries. Files set aside
/// solely for their names remain addressable by their shared spelling.
pub fn excluded_by_rules_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<bool, DomainError> {
    conn.prepare_cached(
        "SELECT EXISTS (SELECT 1 FROM set_aside_files \
         WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3 AND reason = 'rules')",
    )
    .map_err(DomainError::sql_corrupt)?
    .query_row(params![workspace_id, version_id, path], |row| row.get(0))
    .map_err(DomainError::sql_corrupt)
}

/// Whether `path` has a row in the version whose `moment_id` deleted its file.
pub fn deleted_while_set_aside_in(
    conn: &Connection,
    workspace_id: &str,
    moment_id: &str,
    path: &str,
) -> Result<bool, DomainError> {
    conn.prepare_cached(
        "SELECT EXISTS (SELECT 1 FROM set_aside_files \
         WHERE workspace_id = ?1 AND path = ?3 AND version_id IN (\
           SELECT version_id FROM moments WHERE workspace_id = ?1 AND moment_id = ?2 \
           UNION ALL \
           SELECT version_id FROM secret_moments WHERE workspace_id = ?1 AND moment_id = ?2))",
    )
    .map_err(DomainError::sql_corrupt)?
    .query_row(params![workspace_id, moment_id, path], |row| row.get(0))
    .map_err(DomainError::sql_corrupt)
}

/// Set the file at `path` aside. Returns false, and changes nothing, when the
/// version has no file there. The caller cancels the writes queued for it.
pub fn set_aside_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    reason: &str,
) -> Result<bool, DomainError> {
    if file_kind_in(tx, workspace_id, version_id, path)?.is_none() {
        return Ok(false);
    }
    tx.prepare_cached(
        "INSERT INTO set_aside_files(workspace_id, version_id, path, reason) \
         VALUES (?1, ?2, ?3, ?4) \
         ON CONFLICT(workspace_id, version_id, path) DO UPDATE SET reason = excluded.reason",
    )
    .map_err(DomainError::sql_persist)?
    .execute(params![workspace_id, version_id, path, reason])
    .map_err(DomainError::sql_persist)?;
    Ok(true)
}

/// End the row at `path`: the caller saw the disk hold the file's own bytes
/// there.
pub fn end_set_aside_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<(), DomainError> {
    tx.prepare_cached(
        "DELETE FROM set_aside_files \
         WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3",
    )
    .map_err(DomainError::sql_persist)?
    .execute(params![workspace_id, version_id, path])
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// A new version keeps out of the folder what the one it came from does.
pub(super) fn copy_set_aside_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    from_version_id: &str,
    to_version_id: &str,
) -> Result<(), DomainError> {
    tx.execute(
        "INSERT INTO set_aside_files(workspace_id, version_id, path, reason) \
         SELECT workspace_id, ?3, path, reason FROM set_aside_files \
         WHERE workspace_id = ?1 AND version_id = ?2",
        params![workspace_id, from_version_id, to_version_id],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}
