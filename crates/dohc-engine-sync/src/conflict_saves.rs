//! The saves behind a question about one file that two computers changed
//! apart. A note joins such saves by letters, so its file can hold text that
//! no computer saved, and only History still has each save.

use std::collections::HashSet;

use dohc_engine_collab::durable::LOGGED_SUCCESSORS;
use dohc_engine_domain::{
    ConflictContentKind, ConflictStatus, ResolveConflictKind, TextConflict, TextSnapshot,
    exclude_capture_recovery_sql, live_state_matches_conflict_current,
    select_snapshot_by_path_in_tx,
};
use dohc_engine_storage::{hex_sha256, text};
use rusqlite::{Connection, OptionalExtension, Transaction, params};

use crate::SyncError;
use crate::deferred::UNAPPLIED;
use crate::moment_apply::{ConflictRole, coalesce_conflict_side};
use crate::owner_private::owner_device_origin;
use crate::ydoc_apply::{map_domain_hard_error, text_snapshot_side};

/// A text that one computer saved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictSave {
    pub moment_id: String,
    pub this_computer: bool,
    pub saved_at_ms: i64,
    pub blob_sha256: String,
}

/// What a listing shows of a question, derived when it is read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictReview {
    /// Names both sides, so an answer to earlier ones can be refused.
    pub id: String,
    /// Whether the file was edited after the question opened.
    pub edited: bool,
    /// Each computer's last save, this computer's first, where the file holds
    /// none of them. Empty unless every one is certain.
    pub saves: Vec<ConflictSave>,
}

/// Review an open question about a synced text file that is still there. Its
/// current side becomes the file as it is now. None for any other conflict.
pub fn review_conflict_in(
    conn: &Connection,
    conflict: &mut TextConflict,
) -> Result<Option<ConflictReview>, SyncError> {
    let text = |kind| kind == ConflictContentKind::Text;
    if conflict.metadata.origin != "sync"
        || conflict.status != ConflictStatus::Open
        || !text(conflict.current.content_kind)
        || !text(conflict.incoming.content_kind)
    {
        return Ok(None);
    }
    let live = select_snapshot_by_path_in_tx(
        conn,
        &conflict.workspace_id,
        &conflict.target_version_id,
        &conflict.path,
    )
    .map_err(map_domain_hard_error)?;
    let same_file = matches!((&live.snapshot, &conflict.current.snapshot),
        (Some(live), Some(asked)) if live.object_id == asked.object_id);
    if !same_file || !text(live.content_kind) {
        return Ok(None);
    }
    let asked = match live_state_matches_conflict_current(&live, &conflict.current) {
        true => live,
        false => std::mem::replace(&mut conflict.current, live),
    };
    let (Some(asked), Some(now)) = (&asked.snapshot, &conflict.current.snapshot) else {
        return Ok(None);
    };
    let version = |side: &TextSnapshot| {
        [&side.path, &side.latest_moment_id, &side.blob_sha256].map(String::clone)
    };
    let incoming = conflict.incoming.snapshot.as_ref();
    let sides = serde_json::json!([version(now), conflict.incoming.path, incoming.map(version)]);
    // The id dohc gives a text it joined itself.
    let joined = now.latest_moment_id.starts_with("moment-ydoc-apply-");
    let edited = !joined && now.blob_sha256 != asked.blob_sha256;
    let mut saves = Vec::new();
    if let (Some(base), Some(incoming)) = (&conflict.base.snapshot, incoming)
        && (joined || edited)
        && [asked, now, incoming].map(|side| (&side.object_id, &side.path))
            == [(&now.object_id, &conflict.path); 3]
        && now.blob_sha256 != incoming.blob_sha256
    {
        saves = certain_saves(conn, conflict, base, asked, &incoming.latest_moment_id)?;
        if saves.iter().any(|save| save.blob_sha256 == now.blob_sha256) {
            saves.clear();
        }
    }
    let id = hex_sha256(sides.to_string().as_bytes())[..32].to_owned();
    Ok(Some(ConflictReview { id, edited, saves }))
}

/// Each computer's last save of the file after `base` that no later save
/// replaced knowingly, or none at all where one is in doubt: another path, an
/// identity that is not one of the owner's computers now, a refused or missing
/// log row, an earlier question that settled some, or a newer version waiting.
fn certain_saves(
    conn: &Connection,
    conflict: &TextConflict,
    base: &TextSnapshot,
    asked: &TextSnapshot,
    incoming: &str,
) -> Result<Vec<ConflictSave>, SyncError> {
    let (workspace, version) = (&conflict.workspace_id, &conflict.target_version_id);
    let object = &asked.object_id;
    // This computer can know the base by an id of its own, so its text finds it too.
    let known: Option<(Option<i64>, i64, String)> = conn
        .query_row(
            "SELECT IFNULL((SELECT moment_order FROM moments WHERE workspace_id=?1 AND moment_id=?4),\
               (SELECT moment_order FROM moments WHERE workspace_id=?1 AND object_id=?3 \
                AND version_id=?2 AND after_blob_sha256=?5 AND moment_order<=q.moment_order \
                ORDER BY moment_order DESC LIMIT 1)),q.moment_order,i.origin_id \
             FROM moments q JOIN sync_identity i ON i.workspace_id=q.workspace_id \
             WHERE q.workspace_id=?1 AND q.moment_id=?6",
            params![workspace, version, object, base.latest_moment_id, base.blob_sha256, asked.latest_moment_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some((Some(base), asked, own)) = known else {
        return Ok(Vec::new());
    };
    let superseded: bool = conn
        .query_row(
            &format!(
                "SELECT EXISTS(SELECT 1 FROM replication_log WHERE {LOGGED_SUCCESSORS} \
                   AND IFNULL((SELECT moment_order FROM moments WHERE workspace_id=?1 AND moment_id=\
                     json_extract(payload_json,'$.transition.result.latestMomentId')),?4+1)>?4) \
                 OR EXISTS(SELECT 1 FROM relay_deferred_ops d WHERE d.workspace_id=?1 AND {UNAPPLIED} \
                   AND ?3 IN (json_extract(d.envelope_json,'$.payload.objectId'),\
                     json_extract(d.envelope_json,'$.payload.transition.result.objectId')) \
                   AND json_extract(d.envelope_json,'$.opKind') IN ('moment.append','conflict.resolve'))"
            ),
            params![workspace, version, object, base],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if superseded {
        return Ok(Vec::new());
    }
    // What this computer wrote since the question is the file, not a save to go
    // back to. `+` lets the log be searched by the id's index.
    let mut newest_first = conn
        .prepare(concat!(
            "SELECT m.moment_id,r.imported=0,m.recorded_at_ms,m.after_blob_sha256,r.origin_id,\
               IIF(m.moment_order<=?5,m.before_latest_moment_id,NULL),\
               r.apply_disposition='applied' AND m.path=?6 AND r.imported=(r.origin_id<>?7) \
                 AND (r.imported=0 OR NOT EXISTS(SELECT 1 FROM replication_log o WHERE o.workspace_id=?1 \
                   AND o.origin_id=r.origin_id AND o.imported=0)) \
             FROM moments m LEFT JOIN replication_log r ON r.workspace_id=?1 AND r.op_kind='moment.append' \
               AND json_extract(r.payload_json,'$.momentId')=+m.moment_id \
             WHERE m.workspace_id=?1 AND m.version_id=?2 AND m.object_id=?3 AND m.moment_order>?4 \
               AND (m.moment_order<=?5 OR r.imported=1) \
               AND m.operation='write' AND m.moment_id NOT GLOB 'moment-ydoc-apply-*' AND ",
            exclude_capture_recovery_sql!("m"),
            " ORDER BY m.moment_order DESC"
        ))
        .map_err(SyncError::corrupt)?;
    let rows = newest_first
        .query_map(
            params![workspace, version, object, base, asked, conflict.path, own],
            |row| {
                let save = ConflictSave {
                    moment_id: row.get(0)?,
                    this_computer: row.get::<_, Option<bool>>(1)? == Some(true),
                    saved_at_ms: row.get(2)?,
                    blob_sha256: row.get::<_, Option<String>>(3)?.unwrap_or_default(),
                };
                let certain =
                    row.get::<_, Option<bool>>(6)? == Some(true) && !save.blob_sha256.is_empty();
                Ok((save, row.get(4)?, row.get(5)?, certain))
            },
        )
        .map_err(SyncError::corrupt)?;
    let (mut saves, mut replaced, mut origins) = (Vec::new(), HashSet::new(), HashSet::new());
    for row in rows {
        let (save, origin, before, certain): (ConflictSave, Option<String>, Option<String>, _) =
            row.map_err(SyncError::corrupt)?;
        replaced.extend(before);
        if replaced.contains(&save.moment_id) || !origins.insert(origin.clone()) {
            continue;
        }
        if !certain || !origin.is_some_and(|origin| owner_device_origin(&origin)) {
            return Ok(Vec::new());
        }
        saves.push(save);
    }
    let twice = |pair: &[ConflictSave]| pair[0].moment_id == pair[1].moment_id;
    if saves.len() < 2
        || saves.windows(2).any(twice)
        || !saves.iter().any(|save| save.moment_id == incoming)
    {
        saves.clear();
    }
    saves.sort_by_key(|save| (!save.this_computer, save.saved_at_ms));
    Ok(saves)
}

/// Point an open question at the file as it is now, for an answer to what
/// `review_id` names. Answers what a chosen save applies as, or None when the
/// question no longer shows that.
pub fn answer_review_in_tx(
    tx: &Transaction<'_>,
    conflict: &mut TextConflict,
    review_id: &str,
    resolution: &ResolveConflictKind,
    now_ms: i64,
) -> Result<Option<ResolveConflictKind>, SyncError> {
    let asked = conflict.current.clone();
    let review = review_conflict_in(tx, conflict)?.filter(|now| now.id == review_id);
    let Some(review) = review else {
        return Ok(None);
    };
    if conflict.current != asked
        && let Some(now) = &conflict.current.snapshot
    {
        coalesce_conflict_side(
            tx,
            &conflict.workspace_id,
            &conflict.conflict_id,
            ConflictRole::Current,
            &text_snapshot_side(now),
            now_ms,
        )?;
    }
    let ResolveConflictKind::ApplySave(save_id) = resolution else {
        return Ok(Some(resolution.clone()));
    };
    let Some(save) = review.saves.iter().find(|save| save.moment_id == *save_id) else {
        return Ok(None);
    };
    let incoming = conflict.incoming.snapshot.as_ref();
    if incoming.is_some_and(|side| side.latest_moment_id == *save_id) {
        return Ok(Some(ResolveConflictKind::ApplyIncoming));
    }
    let text = text::read(tx, &save.blob_sha256).map_err(SyncError::corrupt)?;
    Ok(Some(ResolveConflictKind::ApplyMerged { text }))
}
