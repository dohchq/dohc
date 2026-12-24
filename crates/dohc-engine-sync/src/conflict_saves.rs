//! The saves behind a question about one file that two computers changed
//! apart. A note joins such saves by letters, so its file can hold text that
//! neither computer saved, and only History still has each save.

use dohc_engine_domain::{
    ConflictContentKind, ConflictFileState, ConflictStatus, ResolveConflictKind,
    ResolveTextConflict, TextConflict, TextSnapshot, exclude_capture_recovery_sql,
    live_state_matches_conflict_current, load_text_conflict_in_tx, select_snapshot_by_path_in_tx,
};
use dohc_engine_storage::{EngineStore, FaultInjector, TxnOutcome, text};
use rusqlite::{Connection, params};

use crate::SyncError;
use crate::moment_apply::{ConflictRole, coalesce_conflict_side};
use crate::ydoc_apply::{map_domain_hard_error, text_snapshot_side};

/// A text that one computer saved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictSave {
    pub moment_id: String,
    pub this_computer: bool,
    pub saved_at_ms: i64,
    pub blob_sha256: String,
    pub byte_length: i64,
}

/// What the file of a question holds now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictFile {
    /// A side of the question.
    Side,
    /// Text dohc joined from changes made apart. No computer saved it.
    Joined,
    /// Text the file got after the question opened.
    Edited,
}

/// What a listing shows of a question, derived when it is read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictReview {
    /// Names the two texts shown, so an answer to other texts can be refused.
    pub id: String,
    pub file: ConflictFile,
    /// Each computer's last save, this computer's first. Empty unless
    /// History and the log show which computer saved it.
    pub saves: Vec<ConflictSave>,
}

fn text_sha(side: &ConflictFileState) -> Option<&str> {
    side.snapshot
        .as_ref()
        .map(|snapshot| snapshot.blob_sha256.as_str())
}

/// Whether dohc wrote this moment's text itself, joining an edit into a note.
fn joined_by_dohc(moment_id: &str) -> bool {
    moment_id.starts_with("moment-ydoc-apply-")
}

/// Review an open question about a synced file, or None for any other
/// conflict. Its current side becomes the file as it is now.
pub fn review_conflict_in(
    conn: &Connection,
    conflict: &mut TextConflict,
) -> Result<Option<ConflictReview>, SyncError> {
    if conflict.metadata.origin != "sync" || conflict.status != ConflictStatus::Open {
        return Ok(None);
    }
    let asked = conflict.current.snapshot.clone();
    let live = select_snapshot_by_path_in_tx(
        conn,
        &conflict.workspace_id,
        &conflict.target_version_id,
        &conflict.path,
    )
    .map_err(map_domain_hard_error)?;
    if let (Some(asked), Some(now)) = (&asked, &live.snapshot)
        && asked.object_id == now.object_id
        && [&live, &conflict.current].map(|side| side.content_kind)
            == [ConflictContentKind::Text; 2]
        && !live_state_matches_conflict_current(&live, &conflict.current)
    {
        conflict.current = live;
    }
    let (now, incoming) = (text_sha(&conflict.current), text_sha(&conflict.incoming));
    let mut review = ConflictReview {
        id: [now, incoming]
            .map(|sha| sha.and_then(|sha| sha.get(..16)).unwrap_or("none"))
            .join("-"),
        file: ConflictFile::Side,
        saves: Vec::new(),
    };
    let live = match &conflict.current.snapshot {
        Some(live) => live.latest_moment_id.as_str(),
        None => return Ok(Some(review)),
    };
    let (Some(asked), Some(now), Some(incoming)) = (asked, now, &conflict.incoming.snapshot) else {
        return Ok(Some(review));
    };
    if asked.object_id != incoming.object_id || asked.path != incoming.path {
        return Ok(Some(review));
    }
    if let Some(base) = &conflict.base.snapshot {
        review.saves = saves_since(conn, conflict, base, &asked.latest_moment_id)?;
        if !review
            .saves
            .iter()
            .any(|save| save.moment_id == incoming.latest_moment_id)
        {
            review.saves.clear();
        }
    }
    let saved =
        now == incoming.blob_sha256 || review.saves.iter().any(|save| save.blob_sha256 == now);
    let same = now == asked.blob_sha256;
    review.file = if saved {
        ConflictFile::Side
    } else if joined_by_dohc(live) || (same && joined_by_dohc(&asked.latest_moment_id)) {
        ConflictFile::Joined
    } else if same {
        ConflictFile::Side
    } else {
        ConflictFile::Edited
    };
    Ok(Some(review))
}

/// Each computer's last save of the file after `base` that no later save
/// replaced knowingly. This computer can know `base` by an id of its own, so
/// its text finds it too. This computer's own is one from before `asked`, the
/// text the question opened with.
fn saves_since(
    conn: &Connection,
    conflict: &TextConflict,
    base: &TextSnapshot,
    asked: &str,
) -> Result<Vec<ConflictSave>, SyncError> {
    let object = conflict
        .current
        .snapshot
        .as_ref()
        .map(|snapshot| snapshot.object_id.as_str());
    conn.prepare(concat!(
        "SELECT m.moment_id,r.imported=0,m.recorded_at_ms,m.after_blob_sha256,t.byte_length, \
         MAX(m.moment_order) \
         FROM replication_log r JOIN moments m ON m.workspace_id=r.workspace_id \
           AND m.moment_id=json_extract(r.payload_json,'$.momentId') \
         JOIN blobs t ON t.sha256=m.after_blob_sha256 \
         JOIN moments q ON q.workspace_id=m.workspace_id AND q.moment_id=?5 \
         WHERE r.workspace_id=?1 AND r.op_kind='moment.append' \
           AND json_extract(r.payload_json,'$.versionId')=?2 \
           AND json_extract(r.payload_json,'$.objectId')=?3 \
           AND m.operation='write' AND m.after_blob_sha256 IS NOT NULL \
           AND m.moment_id NOT GLOB 'moment-ydoc-apply-*' AND ",
        exclude_capture_recovery_sql!("m"),
        " AND m.moment_order>(SELECT b.moment_order FROM moments b \
             WHERE b.workspace_id=m.workspace_id AND b.version_id=m.version_id \
               AND b.object_id=m.object_id AND b.moment_order<=q.moment_order \
               AND (b.moment_id=?4 OR b.after_blob_sha256=?6) \
             ORDER BY b.moment_id=?4 DESC,b.moment_order DESC LIMIT 1) \
           AND (r.imported=1 OR m.moment_order<=q.moment_order) \
           AND NOT EXISTS(SELECT 1 FROM moments n WHERE n.workspace_id=m.workspace_id \
             AND n.version_id=m.version_id AND n.object_id=m.object_id \
             AND n.moment_order<=q.moment_order \
             AND n.before_latest_moment_id=m.moment_id AND n.moment_id NOT GLOB 'moment-ydoc-apply-*') \
         GROUP BY CASE r.imported WHEN 0 THEN '' ELSE r.origin_id END \
         ORDER BY r.imported,m.recorded_at_ms,m.moment_id"
    ))
    .map_err(SyncError::corrupt)?
    .query_map(
        params![
            conflict.workspace_id,
            conflict.target_version_id,
            object,
            base.latest_moment_id,
            asked,
            base.blob_sha256
        ],
        |row| {
            Ok(ConflictSave {
                moment_id: row.get(0)?,
                this_computer: row.get(1)?,
                saved_at_ms: row.get(2)?,
                blob_sha256: row.get(3)?,
                byte_length: row.get(4)?,
            })
        },
    )
    .map_err(SyncError::corrupt)?
    .collect::<Result<_, _>>()
    .map_err(SyncError::corrupt)
}

/// Point `input` at the save `save_id` names, and the question at the file as
/// it is now. False when the question no longer shows what `review_id` names.
pub fn prepare_reviewed_answer(
    store: &mut EngineStore,
    input: &mut ResolveTextConflict,
    review_id: &str,
    save_id: Option<&str>,
    faults: &dyn FaultInjector,
) -> Result<bool, SyncError> {
    let prepared = store.write_with(faults, |tx| -> Result<bool, SyncError> {
        let Some(mut conflict) =
            load_text_conflict_in_tx(tx, &input.workspace_id, &input.conflict_id)
                .map_err(map_domain_hard_error)?
        else {
            return Ok(false);
        };
        // An answer sent twice finds the question closed, and replays later.
        if conflict.status != ConflictStatus::Open {
            return Ok(true);
        }
        let asked = conflict.current.clone();
        let review = review_conflict_in(tx, &mut conflict)?;
        let Some(review) = review.filter(|now| now.id == review_id) else {
            return Ok(false);
        };
        if let Some(id) = save_id {
            let Some(save) = review.saves.iter().find(|save| save.moment_id == id) else {
                return Ok(false);
            };
            let incoming = conflict.incoming.snapshot.as_ref();
            input.resolution = if incoming.is_some_and(|side| side.latest_moment_id == id) {
                ResolveConflictKind::ApplyIncoming
            } else {
                let text = text::read(tx, &save.blob_sha256).map_err(SyncError::corrupt)?;
                ResolveConflictKind::ApplyMerged { text }
            };
        }
        if let Some(now) = &conflict.current.snapshot
            && conflict.current != asked
        {
            coalesce_conflict_side(
                tx,
                &input.workspace_id,
                &input.conflict_id,
                ConflictRole::Current,
                &text_snapshot_side(now),
                input.now_ms,
            )?;
        }
        Ok(true)
    })?;
    match prepared {
        TxnOutcome::Committed(current) => Ok(current),
        TxnOutcome::Crashed { .. } => Err(SyncError::FaultCrash),
    }
}
