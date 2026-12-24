//! A tracked large file that no server has stays on this computer, so another
//! device can add a file at its name without knowing about it. The other
//! device's file takes the name, as it does everywhere else, and the large file
//! moves beside it. A large file that synced is in the way of nothing: the
//! other device knew about it.

use std::path::Path;

use dohc_engine_domain::{
    DomainError, RenameTextFile, VersionRecord, binary_rename_delete_job_id,
    binary_rename_write_job_id, enqueue_binary_rename, rename_text_in_tx,
};
use dohc_engine_storage::{EngineStore, NoFaults, Preimage, hex_sha256};
use rusqlite::{Connection, OptionalExtension as _, Transaction, params};

use crate::{ReplicationEnvelope, SyncError};

/// The longest file name every common file system takes, in bytes.
const MAX_NAME_BYTES: usize = 255;

/// A longer ending is part of the name, which can then be cut to fit.
const MAX_EXTENSION_BYTES: usize = 64;

/// The large files that give way to one op, first in the store and then in
/// the workspace folder.
///
/// The folder and the store cannot change together, so [`Self::plan`] commits
/// the moves before the first one runs and [`Self::run_in_tx`] clears them
/// with the op. [`settle_file_moves`] moves back what an op that did not
/// commit had moved, also after a crash.
#[derive(Default)]
pub(crate) struct NameMoves {
    /// Each file's path and the one it moves to.
    names: Vec<(String, String)>,
    renamed: Vec<Renamed>,
    recorded: bool,
    cleared: bool,
}

/// A file renamed in the store that is still to move in the folder.
struct Renamed {
    moment_id: String,
    from_path: String,
    to_path: String,
    /// What the writes that waited at the old path expect to replace.
    waiting: Vec<Preimage>,
    now_ms: i64,
}

impl Renamed {
    /// What the write that still waits replaces at the new name, if one waits.
    /// That is the file on disk when a waiting write expects it. Any other file
    /// is an edit, which the write then keeps beside History's bytes.
    fn replaces(&self, folder: &Path) -> Option<Preimage> {
        use dohc_engine_files::ProjectionTargetState::{Binary, Text};
        let first = self.waiting.first()?;
        if self.waiting.len() == 1 {
            return Some(first.clone());
        }
        let on_disk = match dohc_engine_files::probe_projection_target(
            folder,
            &self.to_path,
            dohc_engine_files::ProjectionTargetKind::LargeFile,
        ) {
            Binary { sha256 } | Text { sha256 } => Some(Preimage::Present(sha256)),
            _ => None,
        };
        let expected = self
            .waiting
            .iter()
            .find(|one| on_disk.as_ref() == Some(*one));
        Some(expected.unwrap_or(first).clone())
    }
}

/// A new name for each tracked large file only this computer has at the path
/// `op` claims, in any case or normalization, or at a folder above it.
fn names_beside(
    conn: &Connection,
    op: &ReplicationEnvelope,
    folder: Option<&Path>,
) -> Result<Vec<(String, String)>, SyncError> {
    let Some((claimed, version_id)) = taken_path(op) else {
        return Ok(Vec::new());
    };
    let workspace_id = &op.workspace_id;
    let large = dohc_engine_storage::large_file_paths(conn, workspace_id, version_id)?;
    let mut in_the_way = Vec::new();
    for held in &large {
        if dohc_engine_files::path_is_held(held, claimed)
            && !is_known_elsewhere(conn, op, version_id, held)?
        {
            in_the_way.push(held);
        }
    }
    if in_the_way.is_empty() {
        return Ok(Vec::new());
    }
    let mut taken: Vec<String> = conn
        .prepare_cached("SELECT path FROM path_aliases WHERE workspace_id=?1 AND version_id=?2")
        .and_then(|mut select| {
            select
                .query_map(params![workspace_id, version_id], |row| row.get(0))?
                .collect()
        })
        .map_err(SyncError::corrupt)?;
    // The op writes to a file already there, beside the large one.
    if !large.iter().any(|held| held == claimed) && taken.iter().any(|path| path == claimed) {
        return Ok(Vec::new());
    }
    taken.push(claimed.to_owned());
    let mut names = Vec::new();
    for held in in_the_way {
        let to_path = free_name_beside(held, &taken, |path| {
            folder.is_some_and(|folder| std::fs::symlink_metadata(folder.join(path)).is_ok())
        });
        taken.push(to_path.clone());
        names.push((held.clone(), to_path));
    }
    Ok(names)
}

/// Whether other devices know the file at `path`: `op` is about that file, or
/// the log has a change to it or a version that began with it, from this
/// computer or another one. A version's own record here is not enough, because
/// what is sent of a version leaves out the large files no server has. A
/// refused op counts for nothing, and can hold anything. The same goes for the
/// writes of a refused resolve, though the log has them as applied.
fn is_known_elsewhere(
    conn: &Connection,
    op: &ReplicationEnvelope,
    version_id: &str,
    path: &str,
) -> Result<bool, SyncError> {
    let known: bool = conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM path_aliases a \
             WHERE a.workspace_id=?1 AND a.version_id=?2 AND a.path=?3 AND a.object_id=?4) \
             OR EXISTS(SELECT 1 FROM path_aliases a JOIN replication_log r \
               ON r.workspace_id=a.workspace_id AND r.op_kind='moment.append' \
               AND r.apply_disposition='applied' \
               AND json_extract(r.payload_json,'$.versionId')=a.version_id \
               AND json_extract(r.payload_json,'$.objectId')=a.object_id \
             WHERE a.workspace_id=?1 AND a.version_id=?2 AND a.path=?3 \
               AND NOT EXISTS(SELECT 1 FROM replication_log p \
                 WHERE p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id \
                 AND p.origin_seq=r.origin_seq-1 \
                   -json_extract(r.payload_json,'$.conflictEffectIndex') \
                 AND p.op_kind='conflict.resolve' AND p.apply_disposition='refused')) \
             OR EXISTS(SELECT 1 FROM path_aliases a JOIN replication_log r \
               ON r.workspace_id=a.workspace_id AND r.op_kind='version.create' \
               AND r.apply_disposition='applied' \
               AND json_extract(r.payload_json,'$.versionId')=a.version_id \
               JOIN json_each(r.payload_json,'$.forkSnapshots') f \
               ON CASE f.type WHEN 'object' THEN json_extract(f.value,'$.objectId') END=a.object_id \
             WHERE a.workspace_id=?1 AND a.version_id=?2 AND a.path=?3)",
        )
        .and_then(|mut select| {
            select.query_row(
                params![
                    op.workspace_id,
                    version_id,
                    path,
                    op.payload["objectId"].as_str()
                ],
                |row| row.get(0),
            )
        })
        .map_err(SyncError::corrupt)?;
    Ok(known)
}

/// Rename each large file in the way of `op`. The rename stays off the relay,
/// like every change to a large file.
///
/// One that cannot be renamed keeps its name, and `op` then meets it as it
/// would any other file.
pub(crate) fn free_claimed_name_in_tx(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    moves: &mut NameMoves,
) -> Result<(), SyncError> {
    let Some((_, version_id)) = taken_path(op) else {
        return Ok(());
    };
    let workspace_id = &op.workspace_id;
    for (held, to_path) in &moves.names {
        let moment_id = format!(
            "large-file-moved_{}",
            hex_sha256(
                format!(
                    "{workspace_id}\0{}\0{}\0{version_id}\0{held}",
                    op.origin_id, op.origin_seq
                )
                .as_bytes()
            )
        );
        // The rename cancels a write that waits at the old path.
        let waiting = match large_file_sha256(tx, workspace_id, version_id, held)? {
            Some(head) => {
                dohc_engine_storage::pending_write_preimages(tx, workspace_id, held, &head)?
            }
            None => Vec::new(),
        };
        let mut on_disk = false;
        let renamed = rename_text_in_tx(
            tx,
            &RenameTextFile {
                workspace_id: workspace_id.clone(),
                version_id: version_id.to_owned(),
                from_path: held.clone(),
                to_path: to_path.clone(),
                moment_id: moment_id.clone(),
                request_id: None,
                metadata_origin: "sync".to_owned(),
                metadata_summary: Some(
                    "Renamed because another device added a file with this name".to_owned(),
                ),
                metadata_correlation_id: None,
                author_json: None,
                now_ms: op.recorded_at_ms,
            },
            |tx, result| {
                on_disk = enqueue_binary_rename(tx, result)?;
                Ok(())
            },
        );
        match renamed {
            Ok(_) if on_disk => moves.renamed.push(Renamed {
                moment_id,
                from_path: held.clone(),
                to_path: to_path.clone(),
                waiting,
                now_ms: op.recorded_at_ms,
            }),
            Ok(_) => {}
            Err(error @ (DomainError::Storage(_) | DomainError::StateCorrupt { .. })) => {
                return Err(crate::ydoc_apply::map_domain_hard_error(error));
            }
            Err(_) => {}
        }
    }
    Ok(())
}

/// The bytes History has for the large file at `path`.
fn large_file_sha256(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<Option<String>, SyncError> {
    conn.query_row(
        "SELECT binary_sha256 FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND path=?3",
        params![workspace_id, version_id, path],
        |row| row.get(0),
    )
    .optional()
    .map(Option::flatten)
    .map_err(SyncError::corrupt)
}

impl NameMoves {
    pub(crate) fn plan(
        store: &mut EngineStore,
        op: &ReplicationEnvelope,
    ) -> Result<Self, SyncError> {
        if taken_path(op).is_none() {
            return Ok(Self::default());
        }
        settle_file_moves(store, &op.workspace_id)?;
        let folder = crate::journal::workspace_folder();
        let names = store.read_with(|conn| names_beside(conn, op, folder.as_deref()))?;
        let recorded = folder.is_some() && !names.is_empty();
        if recorded {
            store.write_durable_with(&NoFaults, |tx| {
                dohc_engine_storage::record_file_moves(tx, &names).map_err(SyncError::from)
            })?;
        }
        Ok(Self {
            names,
            recorded,
            ..Self::default()
        })
    }

    /// The op's changes were rolled back, and the renames with them.
    pub(crate) fn forget_renames(&mut self) {
        self.renamed.clear();
    }

    /// Move each file to its new name and mark the rename's file jobs done.
    /// The file itself moves, so an edit that capture has not recorded stays
    /// with it. A write that was waiting for the file still waits. A file that
    /// is not on disk leaves one job, which writes History's copy at the new
    /// name.
    ///
    /// A file that cannot move, as when a program has it open, holds the op.
    /// The other device's file must not reach disk while this one has its name.
    pub(crate) fn run_in_tx(&mut self, tx: &Transaction<'_>) -> Result<(), SyncError> {
        let Some(folder) = crate::journal::workspace_folder().filter(|_| self.recorded) else {
            return Ok(());
        };
        if !self.renamed.is_empty() {
            crate::journal::check_store(true)?;
        }
        for file in self.renamed.drain(..) {
            let from = folder.join(&file.from_path);
            let moved = is_file_in(&folder, &from)
                .and_then(|on_disk| {
                    if on_disk {
                        move_file(&from, &folder.join(&file.to_path))?;
                    }
                    Ok(on_disk)
                })
                .map_err(cannot_move)?;
            // Only the move takes the old name off the disk. Another device's
            // file has it next.
            let delete = binary_rename_delete_job_id(&file.moment_id);
            dohc_engine_storage::mark_job_complete(tx, &delete, file.now_ms)?;
            let write = binary_rename_write_job_id(&file.moment_id);
            if !moved {
                continue;
            }
            match file.replaces(&folder) {
                Some(preimage) => dohc_engine_storage::set_job_preimage(tx, &write, &preimage)?,
                None => dohc_engine_storage::mark_job_complete(tx, &write, file.now_ms)?,
            }
        }
        dohc_engine_storage::clear_file_moves(tx)?;
        self.cleared = true;
        Ok(())
    }

    /// Settle the moves of an op that did not commit, or never ran them.
    pub(crate) fn finish(self, store: &mut EngineStore, workspace_id: &str, committed: bool) {
        if !self.recorded || committed && self.cleared {
            return;
        }
        // Otherwise the next op that claims a name, or the next start, does.
        if let Err(error) = settle_file_moves(store, workspace_id) {
            eprintln!("engine: a large file could not move back: {error}");
        }
    }
}

/// Move back each file that moved for an op that did not commit. Runs when a
/// workspace opens, before anything reads its folder, and before each op that
/// could move another file.
///
/// One that could not move back at first may have its new name in History by
/// now, and then keeps it.
pub fn settle_file_moves(store: &mut EngineStore, workspace_id: &str) -> Result<(), SyncError> {
    let Some(folder) = crate::journal::workspace_folder() else {
        return Ok(());
    };
    let moves = store.read_with(dohc_engine_storage::unfinished_file_moves)?;
    if moves.is_empty() {
        return Ok(());
    }
    crate::journal::check_store(true)?;
    let active = store
        .read_with(|conn| dohc_engine_domain::get_active_version_in(conn, workspace_id))
        .map_err(crate::ydoc_apply::map_domain_hard_error)?;
    for (from, to) in moves {
        if store.read_with(|conn| is_in_history(conn, &active, &to))? {
            continue;
        }
        let (from, to) = (folder.join(from), folder.join(to));
        let moved = !exists(&from).map_err(cannot_move)?
            && is_file_in(&folder, &to).map_err(cannot_move)?;
        if moved {
            move_file(&to, &from).map_err(cannot_move)?;
        }
    }
    store.write_with(&NoFaults, |tx| {
        dohc_engine_storage::clear_file_moves(tx).map_err(SyncError::from)
    })?;
    Ok(())
}

fn is_in_history(
    conn: &Connection,
    version: &VersionRecord,
    path: &str,
) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM path_aliases \
         WHERE workspace_id=?1 AND version_id=?2 AND path=?3)",
        params![version.workspace_id, version.version_id, path],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

fn cannot_move(error: std::io::Error) -> SyncError {
    eprintln!("engine: a large file could not move: {error}");
    SyncError::RetryableState {
        reason: "large-file-cannot-move",
    }
}

/// Rename a file within its folder, before anything the store commits next.
fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    dohc_engine_files::move_file_no_replace(from, to)?;
    #[cfg(unix)]
    if let Some(folder) = to.parent() {
        std::fs::File::open(folder)?.sync_all()?;
    }
    Ok(())
}

fn exists(path: &Path) -> std::io::Result<bool> {
    use std::io::ErrorKind::{NotADirectory, NotFound};
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if matches!(error.kind(), NotFound | NotADirectory) => Ok(false),
        Err(error) => Err(error),
    }
}

/// Whether `path` is a file, and no link in its folders leads out of `folder`.
fn is_file_in(folder: &Path, path: &Path) -> std::io::Result<bool> {
    if !exists(path)? || !std::fs::symlink_metadata(path)?.is_file() {
        return Ok(false);
    }
    let parent = path.parent().unwrap_or(folder);
    Ok(std::fs::canonicalize(parent)?.starts_with(std::fs::canonicalize(folder)?))
}

/// The path and version `op` puts a file at. A write that belongs to a resolve
/// puts it nowhere: the resolve before it did, or was refused.
fn taken_path(op: &ReplicationEnvelope) -> Option<(&str, &str)> {
    if op.op_kind == "moment.append" && !op.payload["conflictId"].is_null() {
        return None;
    }
    if op.op_kind != "conflict.resolve" {
        return crate::hosted::claimed_path(op);
    }
    // A resolve can leave the file at another path than the conflict's.
    let result = &op.payload["transition"]["result"];
    if result["present"] != true {
        return None;
    }
    let path = crate::conflict_resolve_v1::path_ref(&result["pathRef"], usize::MAX).ok()?;
    Some((
        op.payload["paths"][path].as_str()?,
        op.payload["targetVersionId"].as_str()?,
    ))
}

/// `film (this computer).mov` for `film.mov`, or the first numbered one that
/// no path in `taken` uses, holds or is inside of. A path that holds the
/// file's own folder, as `A` holds `a/film.mov`, holds every name beside it.
/// `on_disk` says whether a file dohc has not recorded has a name.
fn free_name_beside(path: &str, taken: &[String], on_disk: impl Fn(&str) -> bool) -> String {
    let name_start = path.rfind('/').map_or(0, |slash| slash + 1);
    let stem_end = path[name_start..]
        .rfind('.')
        .filter(|dot| *dot > 0 && path.len() - name_start - dot <= MAX_EXTENSION_BYTES)
        .map_or(path.len(), |dot| name_start + dot);
    let (stem, extension) = path.split_at(stem_end);
    let folder = path[..name_start].trim_end_matches('/');
    let taken: Vec<&String> = taken
        .iter()
        .filter(|path| folder.is_empty() || !dohc_engine_files::path_is_held(path, folder))
        .collect();
    let mut number = 1_u32;
    loop {
        let suffix = if number == 1 {
            format!(" (this computer){extension}")
        } else {
            format!(" (this computer {number}){extension}")
        };
        let longest = name_start + MAX_NAME_BYTES.saturating_sub(suffix.len());
        let stem = &stem[..stem.floor_char_boundary(longest)];
        let candidate = format!("{stem}{suffix}");
        if !taken.iter().any(|path| {
            dohc_engine_files::path_is_held(path, &candidate)
                || dohc_engine_files::path_is_held(&candidate, path)
        }) && !on_disk(&candidate)
        {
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
            free_name_beside("a.mov/film.mov", &taken.map(str::to_owned), |_| false),
            "a.mov/film (this computer 2).mov"
        );
    }

    #[test]
    fn a_name_beside_fits_a_file_system() {
        let long = format!("cuts/{}.mov", "\u{e9}".repeat(125));
        let beside = free_name_beside(&long, &[], |_| false);
        assert_eq!(
            beside,
            format!("cuts/{} (this computer).mov", "\u{e9}".repeat(117))
        );
        assert_eq!(beside.len() - "cuts/".len(), 254);

        let long_ending = format!("x.{}", "y".repeat(240));
        assert_eq!(
            free_name_beside(&long_ending, &[], |_| false),
            format!("x.{} (this computer)", "y".repeat(237))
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
        // The resolve itself is read with both ways to write a number.
        for path in [json!(1), json!(1.0)] {
            assert_eq!(
                taken_path(&resolve(json!({"present": true, "pathRef": path}))),
                Some(("film/b.md", "main"))
            );
        }
        assert_eq!(
            taken_path(&resolve(json!({"present": false, "pathRef": 1}))),
            None
        );
    }
}
