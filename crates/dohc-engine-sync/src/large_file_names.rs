//! A tracked large file stays on this computer, so another device can add a
//! file at its name without knowing about it. The other device's file takes
//! the name, as it does everywhere else, and the large file moves beside it.

use dohc_engine_domain::{DomainError, RenameTextFile, enqueue_binary_rename, rename_text_in_tx};
use dohc_engine_storage::hex_sha256;
use rusqlite::{Transaction, params};

use crate::{ReplicationEnvelope, SyncError};

/// Starts the id of every moment [`free_claimed_name_in_tx`] records.
pub const LARGE_FILE_MOVED_PREFIX: &str = "large-file-moved_";

/// Rename each tracked large file at the path `op` claims, in any case or
/// normalization, or at a folder above it. The rename queues its own disk
/// move and stays off the relay, like every change to a large file.
///
/// One that cannot be renamed keeps its name, and `op` then meets it as it
/// would any other file.
pub(crate) fn free_claimed_name_in_tx(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
) -> Result<(), SyncError> {
    let Some((claimed, version_id)) = taken_path(op) else {
        return Ok(());
    };
    let workspace_id = &op.workspace_id;
    let large = dohc_engine_storage::large_file_paths(tx, workspace_id, version_id)?;
    let in_the_way: Vec<&String> = large
        .iter()
        .filter(|held| dohc_engine_files::path_is_held(held, claimed))
        .collect();
    if in_the_way.is_empty() {
        return Ok(());
    }
    let mut taken: Vec<String> = tx
        .prepare_cached("SELECT path FROM path_aliases WHERE workspace_id=?1 AND version_id=?2")
        .and_then(|mut select| {
            select
                .query_map(params![workspace_id, version_id], |row| row.get(0))?
                .collect()
        })
        .map_err(SyncError::corrupt)?;
    // The op writes to a file already there, beside the large one.
    if !large.iter().any(|held| held == claimed) && taken.iter().any(|path| path == claimed) {
        return Ok(());
    }
    taken.push(claimed.to_owned());
    for held in in_the_way {
        let to_path = free_name_beside(held, &taken);
        let moment_id = format!(
            "{LARGE_FILE_MOVED_PREFIX}{}",
            hex_sha256(
                format!(
                    "{workspace_id}\0{}\0{}\0{version_id}\0{held}",
                    op.origin_id, op.origin_seq
                )
                .as_bytes()
            )
        );
        let renamed = rename_text_in_tx(
            tx,
            &RenameTextFile {
                workspace_id: workspace_id.clone(),
                version_id: version_id.to_owned(),
                from_path: held.clone(),
                to_path: to_path.clone(),
                moment_id,
                request_id: None,
                metadata_origin: "sync".to_owned(),
                metadata_summary: Some(
                    "Renamed because another device added a file with this name".to_owned(),
                ),
                metadata_correlation_id: None,
                author_json: None,
                now_ms: op.recorded_at_ms,
            },
            |tx, result| enqueue_binary_rename(tx, result).map(|_| ()),
        );
        match renamed {
            Ok(_) => taken.push(to_path),
            Err(error @ (DomainError::Storage(_) | DomainError::StateCorrupt { .. })) => {
                return Err(crate::ydoc_apply::map_domain_hard_error(error));
            }
            Err(_) => {}
        }
    }
    Ok(())
}

/// The path and version `op` puts a file at.
fn taken_path(op: &ReplicationEnvelope) -> Option<(&str, &str)> {
    if op.op_kind != "conflict.resolve" {
        return crate::hosted::claimed_path(op);
    }
    // A resolve can leave the file at another path than the conflict's.
    let result = &op.payload["transition"]["result"];
    if result["present"] != true {
        return None;
    }
    let path = usize::try_from(result["pathRef"].as_u64()?).ok()?;
    Some((
        op.payload["paths"][path].as_str()?,
        op.payload["targetVersionId"].as_str()?,
    ))
}

/// `film (this computer).mov` for `film.mov`, or the first numbered one that
/// no path in `taken` uses, holds or is inside of. A path that holds the
/// file's own folder, as `A` holds `a/film.mov`, holds every name beside it.
fn free_name_beside(path: &str, taken: &[String]) -> String {
    let name_start = path.rfind('/').map_or(0, |slash| slash + 1);
    let stem_end = path[name_start..]
        .rfind('.')
        .filter(|dot| *dot > 0)
        .map_or(path.len(), |dot| name_start + dot);
    let (stem, extension) = path.split_at(stem_end);
    let folder = path[..name_start].trim_end_matches('/');
    let taken: Vec<&String> = taken
        .iter()
        .filter(|path| folder.is_empty() || !dohc_engine_files::path_is_held(path, folder))
        .collect();
    let mut number = 1_u32;
    loop {
        let candidate = if number == 1 {
            format!("{stem} (this computer){extension}")
        } else {
            format!("{stem} (this computer {number}){extension}")
        };
        if !taken.iter().any(|path| {
            dohc_engine_files::path_is_held(path, &candidate)
                || dohc_engine_files::path_is_held(&candidate, path)
        }) {
            return candidate;
        }
        number += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_file_the_folder_name_belongs_to_does_not_block_every_name() {
        let taken = ["A.mov", "a.mov/film.mov", "a.mov/film (this computer).mov"];
        assert_eq!(
            free_name_beside("a.mov/film.mov", &taken.map(str::to_owned)),
            "a.mov/film (this computer 2).mov"
        );
    }

    #[test]
    fn a_resolved_conflict_takes_the_path_it_leaves_the_file_at() {
        let resolve = |result: serde_json::Value| ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            relay_seq: Some(1),
            workspace_id: "ws".into(),
            origin_id: "origin".into(),
            origin_seq: 1,
            op_kind: "conflict.resolve".into(),
            payload: json!({
                "paths": ["a.md", "film/b.md"], "targetVersionId": "main",
                "transition": {"result": result},
            }),
            recorded_at_ms: 1,
        };
        assert_eq!(
            taken_path(&resolve(json!({"present": true, "pathRef": 1}))),
            Some(("film/b.md", "main"))
        );
        assert_eq!(
            taken_path(&resolve(json!({"present": false, "pathRef": 1}))),
            None
        );
    }
}
