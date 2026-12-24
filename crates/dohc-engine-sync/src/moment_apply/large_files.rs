//! What another computer's change to a large file starts from.
//!
//! A large file's content is sent once a relay has all of it, so what is sent
//! is the file as it then is, not each change made to it. The change names the
//! one before it in the log. This computer may hold that same file under a
//! later change of its own that nobody was sent, such as an undone edit.

use dohc_engine_storage::is_large_file;
use rusqlite::{Connection, OptionalExtension as _, Transaction, params};
use std::collections::{BTreeMap, BTreeSet};

use super::{
    CoalesceAnchor, ConflictRole, ConflictSide, ContentKind, MomentAppendPayload, OpenConflict,
    Snapshot, coalesce_conflict_side, open_or_coalesce, select_snapshot_by_object,
    select_snapshot_by_path, side_from_snapshot, sync_conflict_id,
};
use crate::SyncError;

/// Leaves out of `replication_log r` the writes of a refused resolve. They
/// follow it in its origin's log and changed nothing, but count as applied.
macro_rules! not_of_a_refused_resolve_sql {
    () => {
        "NOT EXISTS(SELECT 1 FROM replication_log p \
           WHERE p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id \
             AND p.origin_seq=r.origin_seq-1-json_extract(r.payload_json,'$.conflictEffectIndex') \
             AND p.op_kind='conflict.resolve' AND p.apply_disposition='refused')"
    };
}
pub(crate) use not_of_a_refused_resolve_sql;

/// The path and content of a file, or `None` for a deleted one.
type Left = Option<(String, String)>;

/// A change to a file in the log, or the file as a version began with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SentChange {
    pub moment_id: String,
    pub left: Left,
}

/// The changes to a file in the log that no other change follows. One is
/// usual. Two were made on two computers at once, and stay two until a change
/// answers which file it is.
///
/// The order of the log can't tell: recovering an origin writes this
/// computer's own changes again, after later ones from elsewhere.
pub(crate) fn last_sent_changes(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<Vec<SentChange>, SyncError> {
    let coordinate = params![workspace_id, version_id, object_id];
    let read = |row: &rusqlite::Row<'_>| {
        Ok(SentChange {
            moment_id: row.get(0)?,
            left: read_left(row, 1)?,
        })
    };
    let changes: Vec<(SentChange, [Option<String>; 2])> = conn
        .prepare_cached(concat!(
            "SELECT json_extract(r.payload_json,'$.momentId'), \
               json_extract(r.payload_json,'$.operation')<>'delete', \
               json_extract(r.payload_json,'$.payloadAfterPath'), \
               json_extract(r.payload_json,'$.payloadAfterBlobSha256'), \
               json_extract(r.payload_json,'$.beforeLatestMomentId'), \
               json_extract(r.payload_json,'$.answersMomentId') \
             FROM replication_log r \
             WHERE r.workspace_id=?1 AND r.op_kind='moment.append' \
               AND json_extract(r.payload_json,'$.versionId')=?2 \
               AND json_extract(r.payload_json,'$.objectId')=?3 \
               AND r.apply_disposition='applied' AND ",
            not_of_a_refused_resolve_sql!()
        ))
        .and_then(|mut select| {
            select
                .query_map(coordinate, |row| {
                    Ok((read(row)?, [row.get(4)?, row.get(5)?]))
                })?
                .collect()
        })
        .map_err(SyncError::corrupt)?;
    if !changes.is_empty() {
        let followed: BTreeSet<&str> = changes
            .iter()
            .flat_map(|(_, follows)| follows.iter().flatten().map(String::as_str))
            .collect();
        let last: BTreeMap<&str, &SentChange> = changes
            .iter()
            .map(|(change, _)| (change.moment_id.as_str(), change))
            .filter(|(moment_id, _)| !followed.contains(moment_id))
            .collect();
        return Ok(last.into_values().cloned().collect());
    }
    conn.prepare_cached(
        "SELECT json_extract(f.value,'$.latestMomentId'),1,json_extract(f.value,'$.path'), \
           json_extract(f.value,'$.blobSha256') \
         FROM replication_log r JOIN json_each(r.payload_json,'$.forkSnapshots') f \
         WHERE r.workspace_id=?1 AND r.op_kind='version.create' \
           AND r.apply_disposition='applied' \
           AND json_extract(r.payload_json,'$.versionId')=?2 \
           AND CASE f.type WHEN 'object' THEN json_extract(f.value,'$.objectId')=?3 \
             AND json_extract(f.value,'$.forkBaseOnly') IS NOT 1 END \
         ORDER BY r.rowid LIMIT 1",
    )
    .and_then(|mut select| select.query_map(coordinate, read)?.collect())
    .map_err(SyncError::corrupt)
}

/// Whether someone still has to say which file `object_id` is.
pub(crate) fn waits_for_an_answer(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM conflicts WHERE workspace_id=?1 \
         AND target_version_id=?2 AND status='open' AND metadata_origin='sync' \
         AND ?3 IN (current_object_id,incoming_object_id,base_object_id))",
        params![workspace_id, version_id, object_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether `payload` changes the file `local` is, though this computer knows
/// it under a change of its own that nobody was sent.
pub(super) fn starts_from_the_same_file(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
    local: &Snapshot,
) -> Result<bool, SyncError> {
    let Some(before) = payload.before_latest_moment_id.as_deref() else {
        return Ok(false);
    };
    if payload.before_present != "present"
        || before == local.latest_moment_id
        || local.kind != ContentKind::Binary
        || !is_large_file(tx, workspace_id, &payload.object_id)?
    {
        return Ok(false);
    }
    let same = SentChange {
        moment_id: before.to_owned(),
        left: Some((local.path.clone(), local.digest.clone())),
    };
    let sent = last_sent_changes(tx, workspace_id, &payload.version_id, &payload.object_id)?;
    Ok(sent.contains(&same))
}

/// Whether this computer made the change `payload` names and forgot sending
/// it, as after a restored backup. The file it left must be the same, or two
/// changes have one id. A rename can have been sent as a write, and a delete
/// names the file other computers had.
pub(super) fn is_own_change_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
) -> Result<bool, SyncError> {
    if !is_large_file(tx, workspace_id, &payload.object_id)? {
        return Ok(false);
    }
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM moments WHERE workspace_id=?1 AND moment_id=?2 \
         AND version_id=?3 AND object_id=?4 AND (operation='delete')=(?5='delete') \
         AND (?5='delete' OR payload_after_path=?6 AND payload_after_blob_sha256=?7 \
           AND payload_after_content_kind=?8))",
        params![
            workspace_id,
            payload.moment_id,
            payload.version_id,
            payload.object_id,
            payload.operation,
            payload.payload_after_path,
            payload.payload_after_blob_sha256,
            ContentKind::from_wire(payload.payload_after_content_kind.as_deref()).as_str(),
        ],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether another change in the log already follows the one `payload` starts
/// from, so that the two were made at once. The file here does not always say
/// so: someone who keeps it as an answer keeps it under its earlier change.
pub(super) fn has_another_successor(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
) -> Result<bool, SyncError> {
    if payload.before_latest_moment_id.is_none()
        || !is_large_file(tx, workspace_id, &payload.object_id)?
    {
        return Ok(false);
    }
    tx.prepare_cached(concat!(
        "SELECT EXISTS(SELECT 1 FROM replication_log r \
           WHERE r.workspace_id=?1 AND r.op_kind='moment.append' \
             AND json_extract(r.payload_json,'$.versionId')=?2 \
             AND json_extract(r.payload_json,'$.objectId')=?3 \
             AND ?4 IN (json_extract(r.payload_json,'$.beforeLatestMomentId'), \
               json_extract(r.payload_json,'$.answersMomentId')) \
             AND json_extract(r.payload_json,'$.momentId')<>?5 \
             AND r.apply_disposition='applied' AND ",
        not_of_a_refused_resolve_sql!(),
        ")"
    ))
    .and_then(|mut select| {
        select.query_row(
            params![
                workspace_id,
                payload.version_id,
                payload.object_id,
                payload.before_latest_moment_id,
                payload.moment_id
            ],
            |row| row.get(0),
        )
    })
    .map_err(SyncError::corrupt)
}

/// Close the open question `payload` answers here, and return whether there was
/// one. The caller then takes the change as this file's next one.
///
/// Someone was asked about the same two files on another computer and chose. A
/// large file's answer travels as the change it led to, because a resolve could
/// name content no relay has yet. The change starts from one of the two files
/// and names the other in `answersMomentId`, which can be the one a delete left.
///
/// The two are compared as files, because each computer can know the same file
/// under a change of its own. If the file here is no longer the one the
/// question shows, nobody has seen it beside the other, and the change answers
/// nothing.
pub(super) fn take_answer_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
    local: Option<&Snapshot>,
) -> Result<bool, SyncError> {
    let Some(other) = payload.answers_moment_id.as_deref() else {
        return Ok(false);
    };
    if !is_large_file(tx, workspace_id, &payload.object_id)? {
        return Ok(false);
    }
    let other: Option<Left> = tx
        .prepare_cached(concat!(
            "SELECT json_extract(r.payload_json,'$.operation')<>'delete', \
               json_extract(r.payload_json,'$.payloadAfterPath'), \
               json_extract(r.payload_json,'$.payloadAfterBlobSha256') \
             FROM replication_log r WHERE r.workspace_id=?1 AND r.op_kind='moment.append' \
               AND json_extract(r.payload_json,'$.momentId')=?2 \
               AND json_extract(r.payload_json,'$.versionId')=?3 \
               AND json_extract(r.payload_json,'$.objectId')=?4 \
               AND r.apply_disposition='applied' AND ",
            not_of_a_refused_resolve_sql!(),
            " LIMIT 1"
        ))
        .and_then(|mut select| {
            select
                .query_row(
                    params![workspace_id, other, payload.version_id, payload.object_id],
                    |row| read_left(row, 0),
                )
                .optional()
        })
        .map_err(SyncError::corrupt)?;
    let Some(other) = other else {
        return Ok(false);
    };
    let before = (payload.before_present == "present")
        .then(|| {
            payload
                .before_path
                .clone()
                .zip(payload.before_blob_sha256.clone())
        })
        .flatten();
    let shown: Vec<(String, Option<String>, Left, Left)> = tx
        .prepare_cached(
            "SELECT conflict_id, \
               CASE current_exists WHEN 1 THEN current_latest_moment_id END, \
               current_exists,current_path, \
               COALESCE(current_binary_sha256,current_blob_sha256), \
               incoming_exists,incoming_path, \
               COALESCE(incoming_binary_sha256,incoming_blob_sha256) \
             FROM conflicts WHERE workspace_id=?1 AND target_version_id=?2 \
               AND status='open' AND metadata_origin='sync' \
               AND (current_exists=0 OR current_object_id=?3) \
               AND (incoming_exists=0 OR incoming_object_id=?3) \
               AND (current_object_id=?3 OR incoming_object_id=?3)",
        )
        .and_then(|mut select| {
            select
                .query_map(
                    params![workspace_id, payload.version_id, payload.object_id],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            read_left(row, 2)?,
                            read_left(row, 5)?,
                        ))
                    },
                )?
                .collect()
        })
        .map_err(SyncError::corrupt)?;
    let here = local.map(|local| local.latest_moment_id.as_str());
    let mut answered = false;
    for (conflict_id, shown_here, current, incoming) in &shown {
        let same_two =
            (current, incoming) == (&before, &other) || (current, incoming) == (&other, &before);
        if same_two && shown_here.as_deref() == here {
            close_question(tx, workspace_id, conflict_id, payload)?;
            answered = true;
        }
    }
    Ok(answered)
}

/// The columns from `at`: whether the file exists, its path and its content.
fn read_left(row: &rusqlite::Row<'_>, at: usize) -> rusqlite::Result<Left> {
    let exists: bool = row.get(at)?;
    exists
        .then(|| Ok((row.get(at + 1)?, row.get(at + 2)?)))
        .transpose()
}

/// The file that keeps another one from `path` in a version: at that name in any
/// case, or at one above or below it.
pub(crate) fn holder_of(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<Option<String>, SyncError> {
    if let Some(holder) = select_snapshot_by_path(tx, workspace_id, version_id, path)? {
        return Ok(Some(holder.object_id));
    }
    tx.prepare_cached(
        "SELECT path,object_id FROM path_aliases WHERE workspace_id=?1 AND version_id=?2",
    )
    .and_then(|mut select| {
        select
            .query_map([workspace_id, version_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get(1)?))
            })?
            .find_map(|row| match row {
                Ok((held, object_id)) => (dohc_engine_files::path_is_held(&held, path)
                    || dohc_engine_files::path_is_held(path, &held))
                .then_some(Ok(object_id)),
                Err(error) => Some(Err(error)),
            })
            .transpose()
    })
    .map_err(SyncError::corrupt)
}

/// Show `side` in an open question, and return the question's id.
///
/// Once a question with a large file on a side shows another file, or the same
/// one with another name or content, it gets another id, so that an answer to
/// the one someone saw can't be taken for this one.
pub(crate) fn show_side_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    conflict_id: &str,
    role: ConflictRole,
    side: &ConflictSide,
    updated_at_ms: i64,
) -> Result<String, SyncError> {
    let has_tables = dohc_engine_storage::has_large_file_tables(tx)?;
    // What each side shows, and whether one of them is a large file.
    let shown = || -> Result<Option<(String, bool)>, SyncError> {
        if !has_tables {
            return Ok(None);
        }
        tx.prepare_cached(
            "SELECT json_array( \
               CASE current_exists WHEN 1 THEN json_array(current_object_id,current_path, \
                 current_blob_sha256,current_binary_sha256) END, \
               CASE incoming_exists WHEN 1 THEN json_array(incoming_object_id,incoming_path, \
                 incoming_blob_sha256,incoming_binary_sha256) END), \
               EXISTS(SELECT 1 FROM large_files l WHERE l.workspace_id=c.workspace_id \
                 AND l.object_id IN (c.current_object_id,c.incoming_object_id,c.base_object_id)) \
             FROM conflicts c WHERE workspace_id=?1 AND conflict_id=?2",
        )
        .and_then(|mut select| {
            select
                .query_row([workspace_id, conflict_id], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .optional()
        })
        .map_err(SyncError::corrupt)
    };
    let before = shown()?;
    coalesce_conflict_side(tx, workspace_id, conflict_id, role, side, updated_at_ms)?;
    match (before, shown()?) {
        (Some((before, was_large)), Some((now, is_large)))
            if before != now && (was_large || is_large) =>
        {
            ask_anew_in_tx(tx, workspace_id, conflict_id)
        }
        _ => Ok(conflict_id.to_owned()),
    }
}

/// Give a question another id, and everything that names it.
fn ask_anew_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    conflict_id: &str,
) -> Result<String, SyncError> {
    let id = tx
        .query_row(
            "SELECT target_version_id,current_latest_moment_id,incoming_latest_moment_id \
             FROM conflicts WHERE workspace_id=?1 AND conflict_id=?2",
            [workspace_id, conflict_id],
            |row| {
                let version_id: String = row.get(0)?;
                let current: Option<String> = row.get(1)?;
                let incoming: Option<String> = row.get(2)?;
                Ok(sync_conflict_id(
                    workspace_id,
                    &version_id,
                    conflict_id,
                    None,
                    Some((current.as_deref(), incoming.as_deref())),
                ))
            },
        )
        .map_err(SyncError::corrupt)?;
    // A note that became a large file can have a lineage that names this row.
    tx.execute_batch("PRAGMA defer_foreign_keys=ON")
        .map_err(SyncError::persist)?;
    for update in [
        "UPDATE conflicts SET conflict_id=?3 WHERE workspace_id=?1 AND conflict_id=?2",
        "UPDATE ydoc_inactive_lineages SET open_conflict_id=?3 \
         WHERE workspace_id=?1 AND open_conflict_id=?2",
        "UPDATE hosted_documents SET held_conflict_id=?3 \
         WHERE workspace_id=?1 AND held_conflict_id=?2",
    ] {
        tx.execute(update, [workspace_id, conflict_id, &id])
            .map_err(SyncError::persist)?;
    }
    tx.execute_batch("PRAGMA defer_foreign_keys=OFF")
        .map_err(SyncError::persist)?;
    crate::ydoc_apply::rename_ydoc_current_side_in_tx(tx, conflict_id, &id)?;
    Ok(id)
}

/// Show the file `object_id` as it is here now in every open question about it
/// that has a large file on a side. A question about an older one can't be
/// answered, and until it is, nothing about the file is sent. It closes when
/// the other side is the same file.
pub(crate) fn show_file_here_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<(), SyncError> {
    if !dohc_engine_storage::has_large_file_tables(tx)? {
        return Ok(());
    }
    // The question, whether it is about this file, the name it is about, the
    // file each side is, and the change that the side here shows.
    type Shown = (
        String,
        bool,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
    );
    let shown: Vec<Shown> = tx
        .prepare_cached(
            "WITH asked AS (SELECT *, \
               CASE incoming_exists WHEN 1 THEN incoming_path ELSE current_path END AS name \
               FROM conflicts c WHERE workspace_id=?1 AND target_version_id=?2 \
                 AND status='open' AND metadata_origin='sync' \
                 AND EXISTS(SELECT 1 FROM large_files l WHERE l.workspace_id=c.workspace_id \
                   AND l.object_id IN (c.current_object_id,c.incoming_object_id,c.base_object_id))) \
             SELECT conflict_id, \
               COALESCE(?3 IN (current_object_id,incoming_object_id,base_object_id),0),name, \
               CASE current_exists WHEN 1 THEN current_object_id END, \
               CASE incoming_exists WHEN 1 THEN incoming_object_id END, \
               CASE current_exists WHEN 1 THEN current_latest_moment_id END \
             FROM asked",
        )
        .and_then(|mut select| {
            select
                .query_map([workspace_id, version_id, object_id], |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                    ))
                })?
                .collect()
        })
        .map_err(SyncError::corrupt)?;
    for (mut conflict_id, is_about_it, name, current, incoming, shown) in shown {
        let holder = match holder_of(tx, workspace_id, version_id, &name)? {
            Some(holder) => select_snapshot_by_object(tx, workspace_id, version_id, &holder)?,
            None => None,
        };
        // It can also have taken the name that a question is about.
        if !is_about_it
            && holder
                .as_ref()
                .is_none_or(|holder| holder.object_id != object_id)
        {
            continue;
        }
        let file = incoming.as_deref().or(current.as_deref());
        let file_here = match file {
            Some(file) => select_snapshot_by_object(tx, workspace_id, version_id, file)?,
            None => None,
        };
        let now = if incoming.is_none() {
            // Another file at that name is not the one that was deleted.
            file_here
        } else if current == incoming {
            file_here.or(holder)
        } else {
            // Two files want one name, so the question stays with the name.
            holder.or(file_here)
        };
        let side = now
            .as_ref()
            .map_or_else(|| ConflictSide::absent(&name), side_from_snapshot);
        if side.latest_moment_id != shown {
            conflict_id = show_side_in_tx(
                tx,
                workspace_id,
                &conflict_id,
                ConflictRole::Current,
                &side,
                crate::relay::now_ms(),
            )?;
        }
        // The question is about the file here. A delete says the name the file
        // had elsewhere, and another file can have that name here.
        tx.execute(
            "UPDATE conflicts SET path=?3,current_path=?3, \
               incoming_path=CASE incoming_exists WHEN 1 THEN incoming_path ELSE ?3 END \
             WHERE workspace_id=?1 AND conflict_id=?2",
            params![workspace_id, conflict_id, side.path],
        )
        .map_err(SyncError::persist)?;
        // With the same file on both sides there is nothing left to ask.
        tx.execute(
            "UPDATE conflicts SET status='resolved',chosen_from='current', \
               resolution='kept-current' \
             WHERE workspace_id=?1 AND conflict_id=?2 AND current_exists=incoming_exists \
               AND (current_exists=0 OR current_object_id=incoming_object_id \
                 AND current_path=incoming_path \
                 AND current_binary_sha256=incoming_binary_sha256)",
            params![workspace_id, conflict_id],
        )
        .map_err(SyncError::persist)?;
    }
    Ok(())
}

/// Record a change of a version that nobody made as such, and that was sent, as
/// the one that made the file what it is there.
pub(crate) fn record_made_change_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: serde_json::Value,
) -> Result<(), SyncError> {
    let payload: MomentAppendPayload =
        serde_json::from_value(payload).map_err(SyncError::corrupt)?;
    let before = super::moment_before_from_payload(tx, &payload)?;
    super::insert_moment(tx, workspace_id, &payload, &before, false)?;
    tx.execute(
        "UPDATE snapshots SET latest_moment_id=?4 \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        params![
            workspace_id,
            payload.version_id,
            payload.object_id,
            payload.moment_id
        ],
    )
    .map(drop)
    .map_err(SyncError::persist)
}

/// Whether one of `ops` brings the first large file, whose content was here in
/// one row, so that the store has nothing in parts and tracks no file yet.
pub(crate) fn bring_a_large_file(
    conn: &Connection,
    ops: &[crate::ReplicationEnvelope],
) -> Result<bool, SyncError> {
    let files = |op: &crate::ReplicationEnvelope| {
        let rows = match op.op_kind.as_str() {
            "moment.append" => return vec![op.payload["payloadAfterBlobSha256"].clone()],
            "version.create" => op.payload["forkSnapshots"].as_array(),
            _ => None,
        };
        rows.into_iter()
            .flatten()
            .map(|row| row["blobSha256"].clone())
            .collect()
    };
    for sha256 in ops.iter().flat_map(files) {
        if let Some(sha256) = sha256.as_str()
            && dohc_engine_storage::is_large_content(conn, sha256)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Close each question about a name between a file here, or one that is gone by
/// now, and the one that `payload` deletes, which never got that name here.
/// While an ordinary file still has the name, a question with another ordinary
/// one stays.
pub(super) fn close_lost_claims_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
) -> Result<(), SyncError> {
    if !dohc_engine_storage::has_large_file_tables(tx)? {
        return Ok(());
    }
    tx.execute(
        "UPDATE conflicts SET status='resolved',updated_at_ms=?6, \
           chosen_from='current',resolution='kept-current' \
         WHERE workspace_id=?1 AND target_version_id=?2 AND status='open' \
           AND metadata_origin='sync' AND incoming_exists=1 AND incoming_object_id=?3 \
           AND incoming_latest_moment_id IN (?4,?5) \
           AND (current_exists=0 OR current_object_id<>?3 \
             AND EXISTS(SELECT 1 FROM large_files l WHERE l.workspace_id=?1 \
               AND l.object_id IN (incoming_object_id,current_object_id)))",
        params![
            workspace_id,
            payload.version_id,
            payload.object_id,
            payload.before_latest_moment_id,
            payload.answers_moment_id,
            payload.recorded_at_ms,
        ],
    )
    .map(drop)
    .map_err(SyncError::persist)
}

/// The incoming side of an open question that `payload` goes on from or
/// answers. The question then shows `payload` instead of a second one opening.
pub(super) fn incoming_side_it_follows(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
) -> Result<Option<String>, SyncError> {
    if payload.answers_moment_id.is_none() {
        return Ok(payload.before_latest_moment_id.clone());
    }
    tx.prepare_cached(
        "SELECT incoming_latest_moment_id FROM conflicts WHERE workspace_id=?1 \
           AND target_version_id=?2 AND status='open' AND metadata_origin='sync' \
           AND incoming_object_id IS ?3 AND incoming_latest_moment_id IN (?4,?5) \
         ORDER BY incoming_latest_moment_id=?4 DESC LIMIT 1",
    )
    .and_then(|mut select| {
        select
            .query_row(
                params![
                    workspace_id,
                    payload.version_id,
                    payload.object_id,
                    payload.before_latest_moment_id,
                    payload.answers_moment_id
                ],
                |row| row.get(0),
            )
            .optional()
    })
    .map(|found| found.or_else(|| payload.before_latest_moment_id.clone()))
    .map_err(SyncError::corrupt)
}

/// Close a question with the file `payload` leaves as its answer.
fn close_question(
    tx: &Transaction<'_>,
    workspace_id: &str,
    conflict_id: &str,
    payload: &MomentAppendPayload,
) -> Result<(), SyncError> {
    tx.prepare_cached(
        "WITH answer AS (SELECT CASE \
           WHEN current_exists=?3 AND (?3=0 OR current_path=?4 \
             AND COALESCE(current_binary_sha256,current_blob_sha256)=?5) THEN 'current' \
           WHEN incoming_exists=?3 AND (?3=0 OR incoming_path=?4 \
             AND COALESCE(incoming_binary_sha256,incoming_blob_sha256)=?5) THEN 'incoming' \
           ELSE 'merged' END AS side \
         FROM conflicts WHERE workspace_id=?1 AND conflict_id=?2) \
         UPDATE conflicts SET status='resolved',updated_at_ms=?6, \
           chosen_from=(SELECT side FROM answer), \
           resolution=(SELECT CASE side WHEN 'current' THEN 'kept-current' \
             WHEN 'incoming' THEN 'applied-incoming' ELSE 'applied-merged' END FROM answer) \
         WHERE workspace_id=?1 AND conflict_id=?2",
    )
    .and_then(|mut update| {
        update.execute(params![
            workspace_id,
            conflict_id,
            payload.operation != "delete",
            payload.payload_after_path,
            payload.payload_after_blob_sha256,
            payload.recorded_at_ms,
        ])
    })
    .map(drop)
    .map_err(SyncError::persist)
}

/// Ask which file gets a name in `version_id`: the one that has it, `held_by`,
/// or `incoming`, which that version began with and arrived later.
pub(crate) fn ask_about_name_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    held_by: &str,
    incoming: &ConflictSide,
    recorded_at_ms: i64,
) -> Result<i64, SyncError> {
    let Some(occupant) = select_snapshot_by_object(tx, workspace_id, version_id, held_by)? else {
        return Ok(0);
    };
    let incoming_id = incoming.latest_moment_id.as_deref();
    open_or_coalesce(
        tx,
        workspace_id,
        OpenConflict {
            version_id,
            anchor: CoalesceAnchor::Occupancy {
                occupant_object_id: &occupant.object_id,
                incoming_branch_base: incoming_id,
            },
            conflict_id: &sync_conflict_id(
                workspace_id,
                version_id,
                &occupant.object_id,
                Some(&occupant.latest_moment_id),
                Some((Some(&occupant.latest_moment_id), incoming_id)),
            ),
            path: &occupant.path,
            base: &ConflictSide::absent(&occupant.path),
            current: &side_from_snapshot(&occupant),
            incoming,
            recorded_at_ms,
        },
    )
}
