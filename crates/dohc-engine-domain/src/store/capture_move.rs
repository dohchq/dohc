//! Whether History can record a move capture saw outside dohc as a rename.

use super::capture_write::{capture_producer_id, refused_recovery_occupies};
use super::{
    CAPTURE_ORIGIN, alias_object_id, derive_capture_moment_id, get_snapshot_meta, hash_fields,
    hash_optional_text_fields, head_on_disk_at, is_set_aside_in, next_moment_order,
    tracked_file_takes_text_name, validate_addressable_plaintext_path,
    validate_plaintext_storable_path, version_is_active,
};
use crate::error::DomainError;
use crate::records::{CaptureMove, CaptureMoveKind, CaptureMoveRefusal, RenameTextFile};
use dohc_engine_files::policy::{PathClassification, classify_engine_file_path_normalized};
use rusqlite::{Connection, Transaction, params};

/// Whether a write waits at either path, capture holds a change there, or the
/// file has an open conflict.
const CLAIMED_SQL: &str = "SELECT \
    EXISTS(SELECT 1 FROM materialization_jobs WHERE workspace_id IN (?1,'') \
        AND status='pending' AND target_path IN (?3,?4)), \
    EXISTS(SELECT 1 FROM capture_file_holds WHERE workspace_id=?1 AND path IN (?3,?4)) \
        OR EXISTS(SELECT 1 FROM held_outside_changes WHERE workspace_id=?1 \
            AND path IN (?3,?4)), \
    EXISTS(SELECT 1 FROM conflicts WHERE workspace_id=?1 AND target_version_id=?2 \
        AND status='open' \
        AND (path IN (?3,?4) OR current_object_id=?5 OR incoming_object_id=?5))";

/// Check, in the caller's transaction, that History can record capture's
/// move of `input.from_path` to `input.to_path` as a rename of the same file,
/// and return that rename. A refusal changes nothing.
///
/// A rename keeps the file's History, so the move must lose nothing by it:
/// the old head is the active version's, counted as on disk by
/// [`head_on_disk_at`] and holding the moved bytes, and nothing else claims
/// either path: no pending write, capture hold, open conflict or file at the
/// new path. A new spelling of the same name needs no such count, because the
/// file is still there and capture saw it hold the head's bytes, unless the
/// head never reached the disk (see [`refused_recovery_occupies`]) or is set
/// aside. A folder's
/// new spelling takes along every file in it, edited or not. The rename counts
/// each as on disk, so one that is not counted yet, such as a pulled change on
/// its way there, must be there by its bytes. The caller checks the disk and
/// live documents, then records the rename with [`super::rename_text_in_tx`] in
/// the same transaction.
pub fn capture_move_admit_in_tx(
    tx: &Transaction<'_>,
    input: &CaptureMove,
) -> Result<Result<RenameTextFile, CaptureMoveRefusal>, DomainError> {
    use CaptureMoveRefusal as Refusal;
    let (ws, ver) = (input.workspace_id.as_str(), input.version_id.as_str());
    let (from, to) = (input.from_path.as_str(), input.to_path.as_str());
    if !version_is_active(tx, ws, ver)? {
        return Ok(Err(Refusal::NotActiveVersion));
    }
    // A folder's access rules move only with their folder.
    let with_folder = input.kind == CaptureMoveKind::WithFolder;
    let movable =
        |path| tracked(path) && (with_folder || !dohc_engine_files::is_access_marker(path));
    if from == to
        || !movable(from)
        || !movable(to)
        || validate_addressable_plaintext_path(from).ok().as_deref() != Some(from)
        || validate_plaintext_storable_path(to).ok().as_deref() != Some(to)
    {
        return Ok(Err(Refusal::NotTrackable));
    }
    let Some(object_id) = alias_object_id(tx, ws, ver, from)? else {
        return Ok(Err(Refusal::NoHead));
    };
    let Some(head) = get_snapshot_meta(tx, ws, ver, &object_id)? else {
        return Ok(Err(Refusal::NoHead));
    };
    let kind = match &input.kind {
        CaptureMoveKind::Moved { content_kind } => {
            if !head_on_disk_at(tx, ws, ver, from)? {
                return Ok(Err(Refusal::NotOnDisk));
            }
            content_kind
        }
        CaptureMoveKind::Respelled | CaptureMoveKind::WithFolder => {
            if is_set_aside_in(tx, ws, ver, from)?
                || refused_recovery_occupies(tx, ws, ver, Some(&object_id), from)?
            {
                return Ok(Err(Refusal::NotOnDisk));
            }
            &head.content_kind
        }
    };
    let sha = if head.content_kind == "binary" {
        head.binary_sha256
    } else {
        head.blob_sha256
    };
    let as_seen = head.content_kind == *kind && sha.as_deref() == Some(input.sha256.as_str());
    if !(as_seen || (with_folder && head_on_disk_at(tx, ws, ver, from)?)) {
        return Ok(Err(Refusal::ContentChanged));
    }
    if alias_object_id(tx, ws, ver, to)?.is_some() {
        return Ok(Err(Refusal::TargetTaken));
    }
    if tracked_file_takes_text_name(tx, ws, &object_id, to)? {
        return Ok(Err(Refusal::TextName));
    }
    let (pending, held, conflict): (bool, bool, bool) = tx
        .query_row(CLAIMED_SQL, params![ws, ver, from, to, object_id], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .map_err(DomainError::sql_corrupt)?;
    if pending {
        return Ok(Err(Refusal::Pending));
    }
    if held {
        return Ok(Err(Refusal::Held));
    }
    if conflict {
        return Ok(Err(Refusal::Conflict));
    }
    let next_order = next_moment_order(tx)?;
    let producer_id = capture_producer_id(tx, ws)?;
    let (correlation_kind, correlation) =
        hash_optional_text_fields(input.metadata_correlation_id.as_deref());
    let now_ms = input.now_ms.to_string();
    let mutation_identity = hash_fields(&[
        from.as_bytes(),
        to.as_bytes(),
        correlation_kind,
        correlation,
        now_ms.as_bytes(),
    ]);
    Ok(Ok(RenameTextFile {
        workspace_id: input.workspace_id.clone(),
        version_id: input.version_id.clone(),
        from_path: input.from_path.clone(),
        to_path: input.to_path.clone(),
        moment_id: derive_capture_moment_id(
            &producer_id,
            ws,
            &object_id,
            next_order,
            "rename",
            &mutation_identity,
        ),
        request_id: None,
        metadata_origin: CAPTURE_ORIGIN.to_owned(),
        // History names a rename with no summary by where the file went.
        metadata_summary: None,
        metadata_correlation_id: input.metadata_correlation_id.clone(),
        author_json: input.author_json.clone(),
        now_ms: input.now_ms,
    }))
}

/// For each of `moves`, an old and a new path, the file History could still
/// record as renamed: one at the old path, with none at the new one. A move
/// made in dohc has already renamed the file, so capture's look at it finds
/// none.
pub fn capture_moves_unrecorded_in(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    moves: &[(String, String)],
) -> Result<Vec<Option<String>>, DomainError> {
    moves
        .iter()
        .map(|(from, to)| {
            if alias_object_id(conn, workspace_id, version_id, to)?.is_some() {
                return Ok(None);
            }
            alias_object_id(conn, workspace_id, version_id, from)
        })
        .collect()
}

/// A plain file capture tracks under exactly this spelling.
fn tracked(path: &str) -> bool {
    matches!(
        classify_engine_file_path_normalized(path),
        (PathClassification::Tracked, Some(normalized)) if normalized == path
    )
}
