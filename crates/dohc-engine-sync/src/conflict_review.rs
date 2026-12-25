//! A question about a file that changed again after it was asked. The listing
//! shows the file as it is now, and an answer names what it was given to.

use dohc_engine_collab::DocKey;
use dohc_engine_domain::{
    CONFLICT_METADATA_BUDGET_BYTES, ConflictContentKind, ConflictFileState, ConflictReview,
    ConflictStatus, TextConflict, live_state_matches_conflict_current, load_text_conflict_in_tx,
    non_withheld_encoded_bytes, select_snapshot_by_path_in_tx,
};
use dohc_engine_storage::hex_sha256;
use rusqlite::{Connection, OptionalExtension, Transaction, params};

use crate::SyncError;
use crate::conflict_resolve_v1::newest_incoming_text;
use crate::moment_apply::{
    ConflictRole, ConflictSide, ContentKind, Metadata, coalesce_conflict_side, join_of_save,
};
use crate::ydoc_apply::map_domain_hard_error;

/// Show an open question from sync as its file is now, and name what it shows.
/// None leaves the question as it was asked: another file has taken the path,
/// or neither side has a file.
pub fn review_conflict_in(
    conn: &Connection,
    conflict: &mut TextConflict,
) -> Result<Option<ConflictReview>, SyncError> {
    if conflict.metadata.origin != "sync" || conflict.status != ConflictStatus::Open {
        return Ok(None);
    }
    let [base, current, incoming] =
        [&conflict.base, &conflict.current, &conflict.incoming].map(object_of);
    let Some(asked) = current.or(incoming).or(base).map(str::to_owned) else {
        return Ok(None);
    };
    // Two files that want one path are asked about at that path. A question
    // about one file follows it.
    let one_file = incoming.is_none_or(|incoming| incoming == asked);
    let path: Option<String> = conn
        .query_row(
            "SELECT path FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![conflict.workspace_id, conflict.target_version_id, asked],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .filter(|_| one_file);
    let at = |path: &str| {
        select_snapshot_by_path_in_tx(
            conn,
            &conflict.workspace_id,
            &conflict.target_version_id,
            path,
        )
        .map_err(map_domain_hard_error)
    };
    let mut live = at(path.as_deref().unwrap_or(&conflict.path))?;
    if one_file && !live.is_present() && conflict.incoming.path != live.path {
        // A file that is gone here is missing where the other side has it.
        let there = at(&conflict.incoming.path)?;
        if !there.is_present() {
            live = there;
        }
    }
    if object_of(&live).is_some_and(|object| object != asked)
        || !live.is_present() && !conflict.incoming.is_present()
    {
        return Ok(None);
    }
    let mut shown = conflict.clone();
    if !live_state_matches_conflict_current(&live, &shown.current) {
        // What the save said about itself is no part of the question.
        if let Some(snapshot) = live.snapshot.as_mut() {
            snapshot.metadata_summary = None;
            snapshot.metadata_correlation_id = None;
        }
        shown.path.clone_from(&live.path);
        shown.current = live;
    }
    let typed_on = newest_incoming_text(conn, &shown)?;
    let typed_state = typed_on.map(|typed_on| {
        if let Some(snapshot) = shown.incoming.snapshot.as_mut() {
            snapshot.blob_sha256 = hex_sha256(typed_on.text.as_bytes());
            snapshot.text = typed_on.text;
        }
        typed_on.state
    });
    if non_withheld_encoded_bytes(&shown) > CONFLICT_METADATA_BUDGET_BYTES {
        return Ok(None);
    }
    let key = DocKey::new(&shown.workspace_id, &shown.target_version_id, &asked)
        .map_err(SyncError::corrupt)?;
    let lineage = dohc_engine_collab::read_marker_in(conn, &key)
        .map_err(SyncError::corrupt)?
        .and_then(|marker| marker.lineage_claim_id);
    let named = serde_json::json!([
        shown.conflict_id,
        version_of(&shown.base),
        version_of(&shown.current),
        version_of(&shown.incoming),
        lineage,
        typed_state,
    ]);
    let own_text_moment_id = match one_file {
        true => own_text_moment(conn, &shown, &key)?,
        false => None,
    };
    *conflict = shown;
    Ok(Some(ConflictReview {
        id: hex_sha256(named.to_string().as_bytes()),
        own_text_moment_id,
    }))
}

/// The change in History that joined the other computer's text into this one's
/// and that this question asked about, while the text this computer had before
/// it is nowhere else: neither shown, nor back since.
fn own_text_moment(
    conn: &Connection,
    shown: &TextConflict,
    key: &DocKey,
) -> Result<Option<String>, SyncError> {
    let (Some(_), Some(incoming)) = (&shown.current.snapshot, &shown.incoming.snapshot) else {
        return Ok(None);
    };
    // The question opened with a save of the computer it shows, at its time.
    let opened: Option<(String, i64)> = conn
        .query_row(
            "SELECT opened.origin_id,opened.origin_seq FROM replication_log shown \
             JOIN replication_log opened ON opened.workspace_id=shown.workspace_id \
               AND opened.origin_id=shown.origin_id AND opened.op_kind='moment.append' \
               AND json_extract(opened.payload_json,'$.versionId')=?3 \
               AND json_extract(opened.payload_json,'$.objectId')=?4 \
               AND json_extract(opened.payload_json,'$.recordedAtMs')=?5 \
             WHERE shown.workspace_id=?1 AND shown.op_kind='moment.append' \
               AND json_extract(shown.payload_json,'$.momentId')=?2",
            params![
                shown.workspace_id,
                incoming.latest_moment_id,
                key.version_id,
                key.object_id,
                shown.created_at_ms
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some((origin, seq)) = opened else {
        return Ok(None);
    };
    // Other computers' changes can have come in a row. This computer's own text
    // is from before the first of them.
    let join = join_of_save(conn, key, &shown.base.path, &origin, seq)?;
    conn.query_row(
        "WITH RECURSIVE joined(id,own,previous,place) AS (\
           SELECT moment_id,before_blob_sha256,before_latest_moment_id,moment_order FROM moments \
             WHERE workspace_id=?1 AND moment_id=?2 AND COALESCE(sync_record_only,0)=0 \
           UNION ALL SELECT m.moment_id,m.before_blob_sha256,m.before_latest_moment_id,m.moment_order \
             FROM joined JOIN moments m ON m.workspace_id=?1 AND m.moment_id=joined.previous \
               AND m.moment_order<joined.place AND COALESCE(m.sync_record_only,0)=0 \
             WHERE m.moment_id GLOB 'moment-ydoc-apply-*' AND m.moment_id NOT GLOB '*-local') \
         SELECT id FROM (SELECT * FROM joined ORDER BY place LIMIT 1) first \
         WHERE own<>?4 AND NOT EXISTS(SELECT 1 FROM moments back WHERE back.workspace_id=?1 \
           AND back.object_id=?3 AND back.moment_order>=place AND back.after_blob_sha256=own)",
        params![shown.workspace_id, join, key.object_id, incoming.blob_sha256],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

/// Point an open question at the file as it is now, for an answer given to
/// what `review_id` names. False when the question no longer shows that.
pub fn answer_review_in_tx(
    tx: &Transaction<'_>,
    conflict: &mut TextConflict,
    review_id: &str,
    now_ms: i64,
) -> Result<bool, SyncError> {
    let mut shown = conflict.clone();
    let review = review_conflict_in(tx, &mut shown)?;
    if review.is_none_or(|review| review.id != review_id) {
        return Ok(false);
    }
    if shown.current != conflict.current {
        coalesce_conflict_side(
            tx,
            &shown.workspace_id,
            &shown.conflict_id,
            ConflictRole::Current,
            &stored_side(&shown.current),
            now_ms,
        )?;
        tx.execute(
            "UPDATE conflicts SET path=?3 WHERE workspace_id=?1 AND conflict_id=?2",
            params![shown.workspace_id, shown.conflict_id, shown.path],
        )
        .map_err(SyncError::persist)?;
        conflict.path = shown.path;
        conflict.current = shown.current;
    }
    Ok(true)
}

/// This machine saved or deleted a file. A question about it has nothing left
/// to ask once the other machine has the same. Edits to a live note merge, so
/// its question asks about more than one save. A new name alone leaves the
/// choice open, since the other machine may still be asked about the first one.
pub(crate) fn settle_after_local_change_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
) -> Result<(), SyncError> {
    let changed: Option<(String, String, i64)> = tx
        .query_row(
            "SELECT m.version_id,m.object_id,m.recorded_at_ms FROM moments m \
             WHERE m.workspace_id=?1 AND m.moment_id=?2 AND m.operation<>'rename' \
               AND (m.operation='delete' OR NOT EXISTS(SELECT 1 FROM ydoc_docs d WHERE d.workspace_id=m.workspace_id \
                 AND d.version_id=m.version_id AND d.object_id=m.object_id))",
            params![workspace_id, moment_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some((version_id, object_id, now_ms)) = changed else {
        return Ok(());
    };
    close_settled_questions_in_tx(tx, workspace_id, &version_id, &object_id, now_ms, &|_| {
        Ok(false)
    })
}

/// Close the open questions about `object_id` that have one version on both
/// sides now, or that an answer already `covers`, so there is nothing left to
/// choose.
pub(crate) fn close_settled_questions_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    now_ms: i64,
    covers: &dyn Fn(&TextConflict) -> Result<bool, SyncError>,
) -> Result<(), SyncError> {
    let open = tx
        .prepare(
            "SELECT conflict_id FROM conflicts WHERE workspace_id=?1 AND target_version_id=?2 \
               AND status='open' AND metadata_origin='sync' \
               AND (current_object_id=?3 OR incoming_object_id=?3) ORDER BY conflict_id",
        )
        .map_err(SyncError::corrupt)?
        .query_map(params![workspace_id, version_id, object_id], |row| {
            row.get::<_, String>(0)
        })
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    for conflict_id in open {
        let Some(mut conflict) = load_text_conflict_in_tx(tx, workspace_id, &conflict_id)
            .map_err(map_domain_hard_error)?
        else {
            continue;
        };
        let mut shown = conflict.clone();
        let covered = covers(&conflict)?;
        // Once the file is gone on both, the deletion is what was kept.
        let mut kept = ("current", "kept-current");
        let settled = match review_conflict_in(tx, &mut shown)? {
            Some(review) => {
                let [current, incoming] = [&shown.current, &shown.incoming].map(version_of);
                let same = shown.current.content_kind == shown.incoming.content_kind
                    && (current[0], current[1], current[3])
                        == (incoming[0], incoming[1], incoming[3]);
                (same || covered) && answer_review_in_tx(tx, &mut conflict, &review.id, now_ms)?
            }
            None => {
                let gone: bool = tx
                    .query_row(
                        "SELECT NOT EXISTS(SELECT 1 FROM snapshots \
                           WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
                        params![workspace_id, version_id, object_id],
                        |row| row.get(0),
                    )
                    .map_err(SyncError::corrupt)?;
                let settled = gone
                    && !conflict.incoming.is_present()
                    && object_of(&conflict.current) == Some(object_id);
                if settled {
                    kept = ("incoming", "applied-incoming");
                }
                settled
            }
        };
        if settled || covered {
            tx.execute(
                "UPDATE conflicts SET status='resolved',chosen_from=?4, \
                   resolution=?5,updated_at_ms=?3 \
                 WHERE workspace_id=?1 AND conflict_id=?2 AND status='open'",
                params![workspace_id, conflict_id, now_ms, kept.0, kept.1],
            )
            .map_err(SyncError::persist)?;
            crate::refusal_notices::clear_conflict_in_tx(tx, workspace_id, &conflict_id)?;
        }
    }
    Ok(())
}

pub(crate) fn object_of(side: &ConflictFileState) -> Option<&str> {
    side.snapshot
        .as_ref()
        .map_or(side.binary_object_id.as_deref(), |snapshot| {
            Some(&snapshot.object_id)
        })
}

/// Where a side is, and which version of which file it holds.
pub(crate) fn version_of(side: &ConflictFileState) -> [Option<&str>; 4] {
    let (moment, content) = side.snapshot.as_ref().map_or(
        (
            side.binary_latest_moment_id.as_deref(),
            side.binary_sha256.as_deref(),
        ),
        |snapshot| {
            (
                Some(snapshot.latest_moment_id.as_str()),
                Some(snapshot.blob_sha256.as_str()),
            )
        },
    );
    [Some(&side.path), object_of(side), moment, content]
}

fn stored_side(side: &ConflictFileState) -> ConflictSide {
    let [_, object, moment, content] = version_of(side).map(|value| value.map(str::to_owned));
    if !side.is_present() {
        return ConflictSide::absent(&side.path);
    }
    ConflictSide {
        exists: true,
        path: side.path.clone(),
        object_id: object,
        kind: Some(match side.content_kind {
            ConflictContentKind::Text => ContentKind::Text,
            ConflictContentKind::Binary => ContentKind::Binary,
        }),
        digest: content,
        updated_at_ms: side
            .snapshot
            .as_ref()
            .map_or(side.binary_updated_at_ms, |snapshot| {
                Some(snapshot.updated_at_ms)
            }),
        latest_moment_id: moment,
        metadata: Some(Metadata {
            origin: side
                .snapshot
                .as_ref()
                .map_or("sync", |snapshot| &snapshot.metadata_origin)
                .to_owned(),
            summary: None,
            correlation_id: None,
        }),
    }
}
