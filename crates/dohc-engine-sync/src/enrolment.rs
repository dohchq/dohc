//! Backfill rows this workspace locally originated before the live capture
//! path could journal them. Each row class derives its filter from that rule.
//!
//! Named-version payloads always read `fork_base_snapshots`. Named-version
//! creation freezes those rows from the same source as `snapshots` in the same
//! transaction, so the live caller gets identical bytes and delayed backfill
//! keeps the fork-time state.
//!
//! Moment backfill cannot use `metadata_origin` to tell local from imported:
//! `moment_apply.rs` stores the sending peer's wire value verbatim, and the
//! boundary stamp covers `snapshots`/`fork_base_snapshots`, not `moments`. It
//! excludes an imported moment by a matching successfully applied
//! `imported=1` row in `replication_log`, correlated on `momentId`, which the
//! receiver preserves verbatim. A coordinate with a pending refusal created
//! no matching domain row, so it is not import provenance. The backfill also
//! excludes moments whose object has retained or claimed CRDT state, except
//! its current head when durable coverage proves it is the lineage's file
//! artifact. Deferred CRDT input still reserves the path. A pruned local
//! marker has no such state: its saved artifact history remains the source
//! for enrollment. A declined lineage exports one current saved version; its
//! intermediate settles stay local after prune, claim, and later enrollment.
//!
//! A live append stores its path on `ydoc_docs`, so enrollment can originate
//! the lineage before any settle creates a snapshot. Once a snapshot exists,
//! its path is canonical and can change while the document is closed, so the
//! enrollment read prefers the snapshot path and uses the Y.Doc path only for
//! a never-settled lineage. A lineage an open session holds is deferred: the
//! session's next record or its close originates it, and a later sweep
//! claims it once no session holds it.
//!
//! Secret-version payloads always read `secret_fork_bases`, including the
//! source tip's frozen last-edit timestamp. Receivers store `updatedAtMs` in
//! `secret_files`, so exact replay preserves both ciphertext and row metadata.

use dohc_engine_collab::DocKey;
use dohc_engine_domain::{SecretMomentRecord, SecretOp, VersionKind, VersionRecord};
use rusqlite::{OptionalExtension, Row, Transaction, params};

use crate::{
    BaseOrigination, LeaseProbe, SharingDeclined, SyncError, journal_moment_append_in_tx,
    journal_secret_delete_in_tx, journal_secret_put_from_moment_in_tx,
    journal_secret_version_fork_in_tx, journal_version_create_in_tx, originate_ydoc_base_in_tx,
};

pub(crate) fn backfill_enrolment_window_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    leases: &dyn LeaseProbe,
    now_ms: i64,
) -> Result<Vec<SharingDeclined>, SyncError> {
    backfill_versions(tx, workspace_id)?;
    crate::live_audit::enrollment::queue_history_in_tx(tx, workspace_id)?;
    let sharing_declined = if !crate::live_audit::enrollment::pending_in_tx(tx, workspace_id)? {
        let declined = originate_unclaimed_ydoc_bases_in_tx(tx, workspace_id, leases, now_ms)?;
        export_covered_heads_in_tx(tx, workspace_id)?;
        backfill_moments_and_conflict_bundles(tx, workspace_id)?;
        declined
    } else {
        Vec::new()
    };
    backfill_secret_moments(tx, workspace_id)?;
    Ok(sharing_declined)
}

pub(crate) fn finish_live_history_enrolment_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    leases: &dyn LeaseProbe,
    now_ms: i64,
) -> Result<Vec<SharingDeclined>, SyncError> {
    let declined = originate_unclaimed_ydoc_bases_in_tx(tx, workspace_id, leases, now_ms)?;
    export_covered_heads_in_tx(tx, workspace_id)?;
    backfill_moments_and_conflict_bundles(tx, workspace_id)?;
    Ok(declined)
}

/// A lineage with a live session is left unclaimed. The claim is the
/// lineage's durable state, and a session recording into it holds edits the
/// claim would not name, so claiming under it would turn the person's next
/// keystroke into a stale write. The session's own next record originates the
/// base in the same transaction and learns the claim from the result; closing
/// the session originates it too. This sweep claims whatever is left once no
/// session holds it.
pub(crate) fn originate_unclaimed_ydoc_bases_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    leases: &dyn LeaseProbe,
    now_ms: i64,
) -> Result<Vec<SharingDeclined>, SyncError> {
    let mut sharing_declined = Vec::new();
    for (version_id, object_id, path) in unclaimed_bases_in_tx(tx, workspace_id)? {
        let Some(path) = path else {
            // Legacy never-settled rows can predate durable Y.Doc paths. A
            // later local update supplies the path and retries origination.
            continue;
        };
        let key = DocKey {
            workspace_id: workspace_id.to_owned(),
            version_id,
            object_id,
        };
        if leases.is_live(&key) {
            continue;
        }
        if let BaseOrigination::Declined(declined) =
            originate_ydoc_base_in_tx(tx, &key, &path, None, None, now_ms)?
        {
            sharing_declined.push(declined);
        }
    }
    // Stored facts include leased and pruned lineages; reading them never claims a base.
    for declined in crate::ydoc_origination::current_sharing_declines_in_tx(tx, workspace_id)? {
        if let Some(existing) = sharing_declined.iter_mut().find(|item| {
            item.version_id == declined.version_id && item.object_id == declined.object_id
        }) {
            *existing = declined;
        } else {
            sharing_declined.push(declined);
        }
    }
    Ok(sharing_declined)
}

/// The unclaimed lineages the first sweep would originate, with their paths.
fn unclaimed_bases_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<Vec<(String, String, Option<String>)>, SyncError> {
    if !crate::ydoc_origination::can_originate_local_bases_in_tx(tx, workspace_id)? {
        return Ok(Vec::new());
    }
    collect_rows(
        tx,
        "SELECT d.version_id, d.object_id, COALESCE(s.path,d.path) \
         FROM ydoc_docs d LEFT JOIN snapshots s \
           ON s.workspace_id=d.workspace_id AND s.version_id=d.version_id \
          AND s.object_id=d.object_id \
         WHERE d.workspace_id=?1 AND d.lineage_claim_status = 'unclaimed' AND d.file_export_lane!=1 \
         ORDER BY d.version_id, d.object_id",
        workspace_id,
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
}

/// Originate the lineage a live session holds, once enrollment is ready. The
/// sweep leaves such a lineage alone because the session's next write would
/// expect the old claim. The daemon calls this for each live session instead,
/// serialized with that session's writes, and hands the session the claim.
/// Reads the path the way the sweep does.
pub fn originate_live_ydoc_base_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    now_ms: i64,
) -> Result<BaseOrigination, SyncError> {
    if crate::live_audit::enrollment::pending_in_tx(tx, &key.workspace_id)? {
        return Ok(BaseOrigination::NothingToDo);
    }
    let path: Option<String> = tx
        .query_row(
            "SELECT COALESCE(s.path,d.path) \
             FROM ydoc_docs d LEFT JOIN snapshots s \
               ON s.workspace_id=d.workspace_id AND s.version_id=d.version_id \
              AND s.object_id=d.object_id \
             WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3 \
               AND d.lineage_claim_status = 'unclaimed' AND d.file_export_lane IN (0,3)",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .flatten();
    match path {
        Some(path) => originate_ydoc_base_in_tx(tx, key, &path, None, None, now_ms),
        None => Ok(BaseOrigination::NothingToDo),
    }
}

/// Originate the lineage a closing session held, when the sweep left it for
/// that session. A local-only close prunes the lineage, so this is the last
/// point its history can reach the relay. The file's current path comes
/// from its snapshot. A deleted file has none, and a claim would let peers
/// bring it back, so it originates nothing.
pub fn originate_closing_ydoc_base_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    now_ms: i64,
) -> Result<BaseOrigination, SyncError> {
    let path: Option<String> = tx
        .query_row(
            "SELECT s.path FROM ydoc_docs d JOIN snapshots s \
             ON s.workspace_id=d.workspace_id AND s.version_id=d.version_id \
             AND s.object_id=d.object_id \
             WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3 \
             AND d.lineage_claim_status = 'unclaimed' AND d.file_export_lane IN (0,3)",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    match path {
        Some(path) => originate_ydoc_base_in_tx(tx, key, &path, None, None, now_ms),
        None => Ok(BaseOrigination::NothingToDo),
    }
}

fn backfill_moments_and_conflict_bundles(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<(), SyncError> {
    let bundles = crate::conflict_outbox::pending_conflict_bundle_cuts_in_tx(tx, workspace_id)?;
    let mut after_moment_order = -1;
    for bundle in bundles {
        backfill_moments_between(
            tx,
            workspace_id,
            after_moment_order,
            Some(bundle.pre_effect_moment_order),
        )?;
        crate::conflict_outbox::journal_pending_conflict_bundle_in_tx(
            tx,
            workspace_id,
            bundle.bundle_order,
        )?;
        after_moment_order = bundle.pre_effect_moment_order;
    }
    backfill_moments_between(tx, workspace_id, after_moment_order, None)
}

macro_rules! head_export_exclusions_sql {
    () => {
        "                     AND NOT EXISTS (SELECT 1 FROM live_device_application_bindings b \
                       WHERE b.workspace_id=s.workspace_id AND b.main_version_id=s.version_id \
                         AND b.object_id=s.object_id) \
                     AND NOT EXISTS (SELECT 1 FROM ydoc_owner_bindings b \
                       WHERE b.workspace_id=s.workspace_id AND b.main_version_id=s.version_id \
                         AND b.object_id=s.object_id) \
                     AND NOT EXISTS (SELECT 1 FROM conflicts c \
                       WHERE c.workspace_id=s.workspace_id AND c.status='open' \
                         AND (c.target_version_id=s.version_id OR c.source_version_id=s.version_id) \
                         AND (c.path=s.path OR s.object_id IN \
                           (c.base_object_id,c.current_object_id,c.incoming_object_id))) \
                     AND COALESCE((SELECT j.status='conflict' AND j.content_sha256=s.blob_sha256 \
                       FROM materialization_jobs j \
                       WHERE j.workspace_id IN (?1,'') AND j.target_path=s.path \
                       ORDER BY j.created_at_ms DESC,j.rowid DESC LIMIT 1),0)=0 \
                     AND NOT EXISTS (SELECT 1 FROM replication_pending_conflict_moments p \
                       WHERE p.workspace_id=?1 AND p.moment_id=s.latest_moment_id) \
                     AND NOT EXISTS (SELECT 1 FROM ydoc_deferred_updates u \
                       WHERE u.workspace_id=s.workspace_id AND u.version_id=s.version_id \
                         AND u.object_id=s.object_id) \
"
    };
}

// Unary + removes the correlated keys' TEXT affinity, allowing SQLite to
// use all columns of the JSON expression indexes.
const COVERED_HEADS_SQL: &str = concat!(
    "SELECT s.latest_moment_id,s.version_id,s.object_id,s.blob_sha256,d.content_kind, \
                     d.head_update_seq,d.head_snapshot_seq,d.lineage_claim_id,s.path FROM snapshots s JOIN ydoc_docs d \
                     ON d.workspace_id=s.workspace_id AND d.version_id=s.version_id \
                       AND d.object_id=s.object_id \
                   JOIN moments h ON h.workspace_id=s.workspace_id \
                     AND h.version_id=s.version_id AND h.object_id=s.object_id \
                     AND h.moment_id=s.latest_moment_id \
                     AND h.payload_after_blob_sha256=s.blob_sha256 AND h.payload_after_path=s.path \
                   WHERE s.workspace_id=?1 AND s.content_kind='text' AND ",
    dohc_engine_domain::exclude_capture_recovery_sql!("h"),
    " \
                     AND d.lineage_claim_status != 'unclaimed' \
                     AND d.lineage_parent_claim_id IS NULL AND d.base_origin_id = ( \
                       SELECT origin_id FROM sync_identity WHERE workspace_id=?1) \
                     AND CASE WHEN d.export_attempt_moment_id IS NOT s.latest_moment_id \
                       OR d.export_attempt_update_seq IS NOT d.head_update_seq \
                       OR d.export_attempt_snapshot_seq IS NOT d.head_snapshot_seq \
                       OR d.export_attempt_lineage_claim_id IS NOT d.lineage_claim_id \
                       THEN 1 WHEN d.export_wait_asset_sha256 IS NULL THEN 0 \
                         WHEN NOT EXISTS (SELECT 1 FROM binary_blobs waiting_blob \
                           WHERE waiting_blob.sha256=d.export_wait_asset_sha256) THEN 0 \
                         WHEN d.export_wait_asset_path IS NULL THEN 1 \
                         ELSE EXISTS (SELECT 1 FROM path_aliases a JOIN snapshots asset \
                           ON asset.workspace_id=a.workspace_id AND asset.version_id=a.version_id \
                             AND asset.object_id=a.object_id \
                           WHERE a.workspace_id=d.workspace_id AND a.version_id=d.version_id \
                             AND a.path=d.export_wait_asset_path AND asset.content_kind='binary' \
                             AND asset.binary_sha256=d.export_wait_asset_sha256 \
                           UNION ALL ",
    crate::ydoc_apply::retired_scene_asset_sql!(
        "d.workspace_id",
        "d.version_id",
        "d.export_wait_asset_path",
        "d.export_wait_asset_sha256"
    ),
    ") END \
                     AND ((d.settled_update_seq=d.head_update_seq \
                       AND d.last_settled_sha=s.blob_sha256) OR ( \
                       d.last_settled_sha IS NULL AND d.seed_source_sha256=s.blob_sha256 \
                       AND d.head_update_seq=1 AND d.head_snapshot_seq IN (0,1) \
                       AND (SELECT COUNT(*) FROM ydoc_updates u \
                         WHERE u.workspace_id=d.workspace_id AND u.version_id=d.version_id \
                           AND u.object_id=d.object_id)=1-d.head_snapshot_seq \
                       AND EXISTS (SELECT 1 FROM ydoc_snapshots b \
                         WHERE b.workspace_id=d.workspace_id AND b.version_id=d.version_id \
                           AND b.object_id=d.object_id AND b.up_to_seq=d.head_snapshot_seq) \
                       AND NOT EXISTS (SELECT 1 FROM ydoc_snapshots b \
                         WHERE b.workspace_id=d.workspace_id AND b.version_id=d.version_id \
                           AND b.object_id=d.object_id AND b.up_to_seq NOT IN (0,1)))) \
",
    head_export_exclusions_sql!(),
    "                     AND NOT EXISTS (SELECT 1 FROM replication_log r \
                       WHERE r.workspace_id=?1 AND r.op_kind='moment.append' \
                         AND json_extract(r.payload_json,'$.versionId')=+s.version_id \
                         AND json_extract(r.payload_json,'$.objectId')=+s.object_id) \
                     AND NOT EXISTS (SELECT 1 FROM replication_log r \
                       WHERE r.workspace_id=?1 AND r.op_kind='moment.append' \
                         AND json_extract(r.payload_json,'$.momentId')=+s.latest_moment_id \
                         AND (r.imported=0 OR NOT EXISTS ( \
                           SELECT 1 FROM replication_pending_refusals p \
                           WHERE p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id \
                             AND p.origin_seq=r.origin_seq))) \
                     ORDER BY h.moment_order"
);

type CoveredHead = (
    String,
    String,
    String,
    String,
    String,
    i64,
    i64,
    String,
    String,
);

/// The heads the second sweep would export, each with its path last.
fn covered_heads_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<Vec<CoveredHead>, SyncError> {
    let mut statement = tx
        .prepare_cached(COVERED_HEADS_SQL)
        .map_err(SyncError::corrupt)?;
    statement
        .query_map([workspace_id], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
                row.get(7)?,
                row.get(8)?,
            ))
        })
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)
}

/// The new notes whose first file record waits because an open editing
/// session holds their unclaimed lineage. The session's next record, or
/// leaving the note, claims it, and the next pass sends the record.
pub fn first_exports_held_open_in(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    leases: &dyn LeaseProbe,
) -> Result<Vec<String>, SyncError> {
    let tx = conn.unchecked_transaction().map_err(SyncError::corrupt)?;
    first_exports_held_open_in_tx(&tx, workspace_id, leases)
}

fn first_exports_held_open_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    leases: &dyn LeaseProbe,
) -> Result<Vec<String>, SyncError> {
    let held = |version_id: String, object_id: String| {
        leases.is_live(&DocKey {
            workspace_id: workspace_id.to_owned(),
            version_id,
            object_id,
        })
    };
    let mut journaled = tx
        .prepare_cached(
            "SELECT EXISTS (SELECT 1 FROM replication_log r \
               WHERE r.workspace_id=?1 AND r.op_kind='moment.append' \
                 AND json_extract(r.payload_json,'$.versionId')=+?2 \
                 AND json_extract(r.payload_json,'$.objectId')=+?3)",
        )
        .map_err(SyncError::corrupt)?;
    let mut paths = Vec::new();
    for (version_id, object_id, path) in unclaimed_bases_in_tx(tx, workspace_id)? {
        let Some(path) = path else { continue };
        // An unclaimed lineage can already have a file record, such as one
        // that arrived from the server.
        let recorded: bool = journaled
            .query_row(params![workspace_id, version_id, object_id], |row| {
                row.get(0)
            })
            .map_err(SyncError::corrupt)?;
        if !recorded && held(version_id, object_id) {
            paths.push(path);
        }
    }
    paths.sort();
    paths.dedup();
    Ok(paths)
}

/// Export an object's first file artifact only after this origin has journaled
/// its base. Durable coverage and the strict peer projection must both agree
/// with the head; disk materialization is not part of either proof.
pub(crate) fn export_covered_heads_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<(), SyncError> {
    for (
        moment_id,
        version_id,
        object_id,
        sha,
        kind,
        update_seq,
        snapshot_seq,
        lineage_claim_id,
        _,
    ) in covered_heads_in_tx(tx, workspace_id)?
    {
        let key = DocKey {
            workspace_id: workspace_id.to_owned(),
            version_id,
            object_id,
        };
        // Keep attempts and asset waits in this transaction so rollback
        // cannot suppress a retry.
        tx.execute(
            "UPDATE ydoc_docs SET export_attempt_moment_id=?4,export_attempt_update_seq=?5, \
             export_attempt_snapshot_seq=?6,export_attempt_lineage_claim_id=?7, \
             export_wait_asset_sha256=NULL,export_wait_asset_path=NULL WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![workspace_id, key.version_id, key.object_id, moment_id, update_seq, snapshot_seq, lineage_claim_id],
        ).map_err(SyncError::persist)?;
        let doc = match dohc_engine_collab::load_doc_in(tx, &key) {
            Ok(doc) => doc,
            Err(dohc_engine_collab::CollabError::Storage(error)) => return Err(error.into()),
            Err(_) => continue,
        };
        let Ok(kind) = dohc_engine_collab::ContentKind::parse(&kind) else {
            continue;
        };
        let projection = if kind == dohc_engine_collab::ContentKind::Scene {
            crate::ydoc_apply::project_scene_with_store(tx, &key, &doc)
        } else {
            doc.project(kind)
                .map_err(|error| match error {
                    dohc_engine_collab::CollabError::Storage(error) => SyncError::Storage(error),
                    _ => SyncError::InvalidInput {
                        reason: "export projection is unavailable",
                    },
                })
                .map_err(crate::ydoc_apply::SceneProjectionError::from)
        };
        let projection = match projection {
            Ok(projection) => projection,
            Err(failure) => {
                if let SyncError::Storage(_) = failure.error {
                    return Err(failure.error);
                }
                if let Some(wait) = failure.waiting_asset {
                    let (path, sha256) = match *wait {
                        crate::ydoc_apply::SceneAssetWait::Head { path, sha256 } => {
                            (Some(path), sha256)
                        }
                        crate::ydoc_apply::SceneAssetWait::Blob { sha256 } => (None, sha256),
                    };
                    tx.execute(
                        "UPDATE ydoc_docs SET export_wait_asset_path=?4,export_wait_asset_sha256=?5 \
                         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                        params![workspace_id, key.version_id, key.object_id, path, sha256],
                    ).map_err(SyncError::persist)?;
                }
                continue;
            }
        };
        let mut projection = projection.content;
        if kind == dohc_engine_collab::ContentKind::Richdoc
            && let Some(source) = doc.preserved_markdown_source(&projection)
        {
            projection = source;
        }
        if dohc_engine_storage::hex_sha256(projection.as_bytes()) == sha {
            match journal_moment_append_in_tx(tx, workspace_id, &moment_id) {
                Ok(()) => {}
                Err(error @ SyncError::Storage(_)) => return Err(error),
                Err(_) => continue,
            }
        }
    }
    Ok(())
}

fn backfill_moments_between(
    tx: &Transaction<'_>,
    workspace_id: &str,
    after_moment_order: i64,
    through_moment_order: Option<i64>,
) -> Result<(), SyncError> {
    // `metadata_origin` alone cannot tell a locally-authored moment from an
    // imported one: `moment_apply.rs`'s `INSERT INTO moments` stores the
    // WIRE payload's `metadata.origin` verbatim (the sending peer's own
    // value — "api", "capture", "local-file", whatever that peer used), not
    // a boundary stamp. Only `snapshots`/`fork_base_snapshots` get the
    // "sync" stamp. The reliable discriminator is real import provenance:
    // `moment_apply.rs` preserves the sender's `moment_id` verbatim (unlike
    // secrets, which re-mint theirs), and every applied envelope lands a
    // matching `imported=1` row in `replication_log` in the same transaction.
    // A refused coordinate is logged and ACKed too, but its pending refusal
    // still exists while first-position backfill runs. Exclude only a matching
    // coordinate with no refusal. Retained CRDT state supersedes file history,
    // so covered heads have their own strict projection proof.
    let moment_ids: Vec<String> = {
        let mut statement = tx
            .prepare(concat!(
                "SELECT m.moment_id FROM moments m \
                 WHERE m.workspace_id=?1 AND ",
                dohc_engine_domain::exclude_capture_recovery_sql!("m"),
                " \
                   AND ((m.metadata_origin != 'ydoc' OR EXISTS ( \
                     SELECT 1 FROM ydoc_docs p \
                     WHERE p.workspace_id=m.workspace_id AND p.version_id=m.version_id \
                       AND p.object_id=m.object_id AND p.lineage_claim_status='unclaimed' \
                       AND p.head_update_seq=0 AND p.head_snapshot_seq=0 AND p.file_export_lane=0 \
                       AND EXISTS(SELECT 1 FROM snapshots s WHERE s.workspace_id=p.workspace_id AND s.version_id=p.version_id AND s.object_id=p.object_id))) \
                     AND NOT EXISTS (SELECT 1 FROM ydoc_docs d \
                       WHERE d.workspace_id=m.workspace_id AND d.version_id=m.version_id \
                         AND d.object_id=m.object_id \
                         AND (d.head_update_seq>0 OR d.head_snapshot_seq>0 \
                           OR d.lineage_claim_status != 'unclaimed' OR d.file_export_lane IN (1,2)))) \
                   AND m.moment_order > ?2 \
                   AND (?3 IS NULL OR m.moment_order <= ?3) \
                   AND NOT EXISTS (SELECT 1 FROM replication_pending_conflict_moments p \
                     WHERE p.workspace_id=m.workspace_id AND p.moment_id=m.moment_id) \
                   AND NOT EXISTS (SELECT 1 FROM replication_log r \
                     WHERE r.workspace_id=?1 AND r.op_kind='moment.append' \
                       AND json_extract(r.payload_json,'$.momentId')=m.moment_id \
                       AND (r.imported=0 OR NOT EXISTS ( \
                         SELECT 1 FROM replication_pending_refusals p \
                         WHERE p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id \
                           AND p.origin_seq=r.origin_seq))) \
                   AND NOT EXISTS (SELECT 1 FROM ydoc_deferred_updates d \
                     WHERE d.workspace_id=m.workspace_id AND d.version_id=m.version_id \
                       AND d.object_id=m.object_id) \
                 ORDER BY m.moment_order"
            ))
            .map_err(SyncError::corrupt)?;
        statement
            .query_map(
                params![workspace_id, after_moment_order, through_moment_order],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(SyncError::corrupt)?
    };
    for moment_id in moment_ids {
        journal_moment_append_in_tx(tx, workspace_id, &moment_id)?;
    }
    Ok(())
}

pub(crate) fn file_version_is_publishable_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    moment_id: &str,
) -> Result<bool, SyncError> {
    tx.query_row(
        concat!("SELECT EXISTS(SELECT 1 FROM moments h JOIN snapshots s USING(workspace_id,version_id,object_id)
           WHERE h.workspace_id=?1 AND h.version_id=?2 AND h.object_id=?3 AND h.moment_id=?4
             AND s.latest_moment_id=h.moment_id AND s.content_kind='text'
             AND h.payload_after_blob_sha256=s.blob_sha256 AND h.payload_after_path=s.path ",
             head_export_exclusions_sql!(), " AND ", dohc_engine_domain::exclude_capture_recovery_sql!("h"), ")"),
        params![key.workspace_id,key.version_id,key.object_id,moment_id],|r|r.get(0)
    ).map_err(SyncError::corrupt)
}

pub fn journal_owner_save_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    moment_id: &str,
) -> Result<(), SyncError> {
    if file_version_is_publishable_in_tx(tx, key, moment_id)? {
        journal_file_version_in_tx(
            tx,
            key,
            moment_id,
            &mut FileExportBudget::default(),
            crate::outbound::omit_unproven_hosted_authors,
        )?;
    }
    Ok(())
}

/// The cut and all candidate admissions share the actor's writer transaction.
pub(crate) fn backfill_file_versions_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<(), SyncError> {
    if !crate::ydoc_origination::can_originate_local_bases_in_tx(tx, workspace_id)? {
        return Ok(());
    }
    let cut: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(moment_order),-1) FROM moments WHERE workspace_id=?1",
            [workspace_id],
            |r| r.get(0),
        )
        .map_err(SyncError::corrupt)?;
    let mut file_budget = FileExportBudget::default();
    let candidates: Vec<(String, String, String)> = {
        let mut statement = tx.prepare(concat!(
            "SELECT m.moment_id,m.version_id,m.object_id
             FROM moments m JOIN snapshots s USING(workspace_id,version_id,object_id)
             JOIN ydoc_docs d USING(workspace_id,version_id,object_id)
             WHERE m.workspace_id=?1 AND d.file_export_lane IN (1,2) AND d.lineage_claim_status='unclaimed'
               AND s.latest_moment_id=m.moment_id AND s.content_kind='text'
               AND m.payload_after_blob_sha256=s.blob_sha256 AND m.payload_after_path=s.path
               AND m.moment_order<=?2
               AND NOT EXISTS(SELECT 1 FROM replication_log r WHERE r.workspace_id=m.workspace_id AND r.op_kind='moment.append' AND json_extract(r.payload_json,'$.momentId')=+m.moment_id AND (r.imported=0 OR NOT EXISTS(SELECT 1 FROM replication_pending_refusals p WHERE p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id AND p.origin_seq=r.origin_seq)))
             AND ", dohc_engine_domain::exclude_capture_recovery_sql!("m"), " ORDER BY m.moment_order"
        )).map_err(SyncError::corrupt)?;
        statement
            .query_map(params![workspace_id, cut], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .map_err(SyncError::corrupt)?
            .collect::<Result<_, _>>()
            .map_err(SyncError::corrupt)?
    };
    for (moment_id, version_id, object_id) in candidates {
        let key = DocKey {
            workspace_id: workspace_id.to_owned(),
            version_id,
            object_id,
        };
        if file_version_is_publishable_in_tx(tx, &key, &moment_id)? {
            journal_file_version_in_tx(
                tx,
                &key,
                &moment_id,
                &mut file_budget,
                crate::outbound::mark_unproven_hosted_authors,
            )?;
        }
    }
    Ok(())
}

pub(crate) const LAST_FILE_EXPORT_SQL: &str = concat!("SELECT r.payload_json,m.moment_order,r.rowid FROM replication_log r
         JOIN moments m ON m.workspace_id=r.workspace_id
           AND m.moment_id=json_extract(r.payload_json,'$.momentId')
         WHERE r.workspace_id=?1 AND r.op_kind='moment.append'
           AND json_extract(r.payload_json,'$.versionId')=+?2
           AND json_extract(r.payload_json,'$.objectId')=+?3
           AND (r.imported=0 OR ((COALESCE(m.sync_record_only,0)=0 OR m.moment_id GLOB 'moment-ydoc-*') AND NOT EXISTS(SELECT 1 FROM replication_pending_refusals p
             WHERE p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id AND p.origin_seq=r.origin_seq)))
         AND ", dohc_engine_domain::exclude_capture_recovery_sql!("m"), " ORDER BY m.moment_order DESC,r.rowid DESC LIMIT 1");

pub(crate) enum LastFileExport {
    Known(Option<serde_json::Value>),
    UnexplainedGap,
}

pub(crate) fn last_file_export_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
) -> Result<LastFileExport, SyncError> {
    let mut last: Option<(String, (i64, bool, i64))> = tx
        .query_row(
            LAST_FILE_EXPORT_SQL,
            params![key.workspace_id, key.version_id, key.object_id],
            |row| Ok((row.get(0)?, (row.get(1)?, true, row.get(2)?))),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    // Rollback replaces its target moment but leaves the published operation.
    // Its compensating moment orders that export immediately before the replacement.
    let mut missing = tx.prepare(
        "SELECT r.payload_json,r.rowid,json_extract(r.payload_json,'$.momentId')
         FROM replication_log r LEFT JOIN moments m ON m.workspace_id=r.workspace_id
           AND m.moment_id=json_extract(r.payload_json,'$.momentId')
         WHERE r.workspace_id=?1 AND r.op_kind='moment.append'
           AND json_extract(r.payload_json,'$.versionId')=+?2 AND json_extract(r.payload_json,'$.objectId')=+?3
           AND m.moment_id IS NULL AND (r.imported=0 OR NOT EXISTS(SELECT 1 FROM replication_pending_refusals p
             WHERE p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id AND p.origin_seq=r.origin_seq))"
    ).map_err(SyncError::corrupt)?;
    let rows = missing
        .query_map(
            params![key.workspace_id, key.version_id, key.object_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                ))
            },
        )
        .map_err(SyncError::corrupt)?;
    for row in rows {
        let (json, rowid, id) = row.map_err(SyncError::corrupt)?;
        let replacement = dohc_engine_domain::rollback_compensating_moment_id(
            &key.workspace_id,
            &key.version_id,
            &id,
        );
        let order: Option<i64> = tx
            .query_row(
                "SELECT moment_order FROM moments WHERE workspace_id=?1 AND moment_id=?2",
                params![key.workspace_id, replacement],
                |row| row.get(0),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        let Some(order) = order else {
            eprintln!(
                "engine: published moment {id} is missing without its rollback compensator in {}/{}/{}; publishing the real preimage",
                key.workspace_id, key.version_id, key.object_id
            );
            return Ok(LastFileExport::UnexplainedGap);
        };
        let rank = (order, false, rowid);
        if last.as_ref().is_none_or(|(_, previous)| rank > *previous) {
            last = Some((json, rank));
        }
    }
    last.map(|(json, _)| serde_json::from_str(&json).map_err(SyncError::corrupt))
        .transpose()
        .map(LastFileExport::Known)
}

pub(crate) fn file_version_before_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    last: Option<&serde_json::Value>,
) -> Result<crate::outbound::PortableBefore, SyncError> {
    if let Some(last) = last {
        return Ok(crate::outbound::PortableBefore::published(last));
    }
    let first: String = tx.query_row(concat!("SELECT m.moment_id FROM moments m WHERE ", dohc_engine_domain::exclude_capture_recovery_sql!("m"), " AND m.workspace_id=?1 AND m.version_id=?2 AND m.object_id=?3 AND NOT EXISTS(SELECT 1 FROM materialization_jobs j WHERE j.workspace_id=m.workspace_id AND j.job_id='restore-delete-mat_'||m.moment_id) AND NOT EXISTS(SELECT 1 FROM replication_log r WHERE r.workspace_id=m.workspace_id AND r.op_kind='moment.append' AND r.imported=1 AND json_extract(r.payload_json,'$.momentId')=+m.moment_id AND NOT EXISTS(SELECT 1 FROM replication_pending_refusals p WHERE p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id AND p.origin_seq=r.origin_seq)) ORDER BY m.moment_order LIMIT 1"), params![key.workspace_id,key.version_id,key.object_id], |r|r.get(0)).map_err(SyncError::corrupt)?;
    let (bootstrap, _) =
        crate::outbound::moment_append_payload_in_tx(tx, &key.workspace_id, &first)?;
    Ok(crate::outbound::PortableBefore::bootstrap(&bootstrap))
}

#[derive(Default)]
pub(crate) struct FileExportBudget {
    blobs: std::collections::BTreeMap<String, i64>,
}

pub(crate) fn journal_file_version_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    moment_id: &str,
    budget: &mut FileExportBudget,
    unproven: fn(&mut serde_json::Value) -> bool,
) -> Result<bool, SyncError> {
    let last = last_file_export_in_tx(tx, key)?;
    let (current, _) =
        crate::outbound::moment_append_payload_in_tx(tx, &key.workspace_id, moment_id)?;
    if let LastFileExport::Known(Some(last)) = &last
        && last["operation"] != "delete"
        && [
            "payloadAfterBlobSha256",
            "payloadAfterPath",
            "payloadAfterContentKind",
        ]
        .iter()
        .all(|field| last[*field] == current[*field])
    {
        return Ok(true);
    }
    let before = match &last {
        LastFileExport::Known(last) => file_version_before_in_tx(tx, key, last.as_ref())?,
        LastFileExport::UnexplainedGap => crate::outbound::PortableBefore::bootstrap(&current),
    };
    let payload = crate::outbound::moment_append_payload_from_in_tx(
        tx,
        &key.workspace_id,
        moment_id,
        &before,
    )?;
    let mut blobs = budget.blobs.clone();
    for (field, kind) in [
        ("payloadBeforeBlobSha256", "payloadBeforeContentKind"),
        ("payloadAfterBlobSha256", "payloadAfterContentKind"),
        ("beforeBlobSha256", "beforeContentKind"),
    ] {
        if payload[kind] == "text"
            && let Some(sha) = payload[field].as_str()
        {
            let length: i64 = tx
                .query_row(
                    "SELECT byte_length FROM blobs WHERE sha256=?1",
                    [sha],
                    |r| r.get(0),
                )
                .map_err(SyncError::corrupt)?;
            blobs.insert(sha.to_owned(), length);
        }
    }
    if blobs.values().sum::<i64>() > 20 * 1024 * 1024 {
        return Ok(false);
    }
    crate::outbound::journal_moment_append_from_in_tx(
        tx,
        &key.workspace_id,
        moment_id,
        &before,
        unproven,
    )?;
    budget.blobs = blobs;
    Ok(true)
}

fn backfill_versions(tx: &Transaction<'_>, workspace_id: &str) -> Result<(), SyncError> {
    type VersionRow = (String, String, String, i64, Option<String>, Option<String>);
    // The JSON lookup scans the workspace log once for each named version.
    // Enrollment runs once per workspace, so this bounded startup cost does
    // not justify another durable index or an in-memory shadow of the log.
    let raw_records: Vec<VersionRow> = collect_rows(
        tx,
        "SELECT v.version_id, v.kind, v.name, v.created_at_ms, \
                    v.fork_version_id, v.fork_moment_id \
             FROM versions v \
             WHERE v.workspace_id=?1 AND v.kind='named' \
                AND NOT EXISTS (SELECT 1 FROM replication_log r \
                  WHERE r.workspace_id=?1 AND r.op_kind='version.create' \
                    AND json_extract(r.payload_json,'$.versionId')=v.version_id \
                    AND (r.imported=0 OR NOT EXISTS ( \
                      SELECT 1 FROM replication_pending_refusals p \
                      WHERE p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id \
                        AND p.origin_seq=r.origin_seq))) \
             ORDER BY v.created_at_ms, v.version_id",
        workspace_id,
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        },
    )?;
    let records = raw_records
        .into_iter()
        .map(
            |(version_id, raw_kind, name, created_at_ms, fork_version_id, fork_moment_id)| {
                Ok(VersionRecord {
                    workspace_id: workspace_id.to_owned(),
                    version_id,
                    kind: VersionKind::from_db(&raw_kind).map_err(SyncError::corrupt)?,
                    name,
                    created_at_ms,
                    fork_version_id,
                    fork_moment_id,
                    archived_at_ms: None,
                })
            },
        )
        .collect::<Result<Vec<_>, SyncError>>()?;
    let mut pending = records;
    let mut ordered = Vec::with_capacity(pending.len());
    while !pending.is_empty() {
        let next = pending.iter().position(|record| {
            record.fork_version_id.as_ref().is_none_or(|parent_id| {
                !pending
                    .iter()
                    .any(|candidate| candidate.version_id == *parent_id)
            })
        });
        let Some(next) = next else {
            return Err(SyncError::corrupt(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("named version fork graph contains a cycle in workspace {workspace_id}"),
            )));
        };
        ordered.push(pending.remove(next));
    }
    for record in ordered {
        journal_version_create_in_tx(tx, &record)?;
        if let Some(from_version_id) = &record.fork_version_id {
            journal_secret_version_fork_in_tx(
                tx,
                &record.workspace_id,
                from_version_id,
                &record.version_id,
                record.created_at_ms,
            )?;
        }
    }
    Ok(())
}

fn backfill_secret_moments(tx: &Transaction<'_>, workspace_id: &str) -> Result<(), SyncError> {
    type SecretRow = (
        i64,
        String,
        String,
        String,
        String,
        i64,
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<i64>,
    );
    let rows: Vec<SecretRow> = collect_rows(
        tx,
        "SELECT moment_order, moment_id, workspace_id, version_id, path, recorded_at_ms, \
                operation, metadata_origin, metadata_summary, metadata_correlation_id, \
                after_iv_base64, after_auth_tag_base64, after_ciphertext_base64, \
                after_byte_length \
         FROM secret_moments sm \
         WHERE sm.workspace_id=?1 AND sm.source_origin_id IS NULL \
         ORDER BY sm.moment_order",
        workspace_id,
        |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
                row.get(7)?,
                row.get(8)?,
                row.get(9)?,
                row.get(10)?,
                row.get(11)?,
                row.get(12)?,
                row.get(13)?,
            ))
        },
    )?;
    for row in rows {
        let record = SecretMomentRecord {
            moment_order: row.0,
            moment_id: row.1,
            workspace_id: row.2,
            version_id: row.3,
            path: row.4,
            recorded_at_ms: row.5,
            operation: SecretOp::from_db(&row.6).map_err(SyncError::corrupt)?,
            metadata_origin: row.7,
            metadata_summary: row.8,
            metadata_correlation_id: row.9,
        };
        match record.operation {
            SecretOp::Write => journal_secret_put_from_moment_in_tx(
                tx,
                &record,
                row.10.as_deref().ok_or_else(|| {
                    SyncError::corrupt(std::io::Error::other(
                        "secret write moment has no retained iv",
                    ))
                })?,
                row.11.as_deref().ok_or_else(|| {
                    SyncError::corrupt(std::io::Error::other(
                        "secret write moment has no retained auth tag",
                    ))
                })?,
                row.12.as_deref().ok_or_else(|| {
                    SyncError::corrupt(std::io::Error::other(
                        "secret write moment has no retained ciphertext",
                    ))
                })?,
                row.13.ok_or_else(|| {
                    SyncError::corrupt(std::io::Error::other(
                        "secret write moment has no retained byte length",
                    ))
                })?,
            )?,
            SecretOp::Delete => journal_secret_delete_in_tx(tx, &record)?,
        }
    }
    Ok(())
}

fn collect_rows<T, F>(
    tx: &Transaction<'_>,
    sql: &str,
    workspace_id: &str,
    map: F,
) -> Result<Vec<T>, SyncError>
where
    F: FnMut(&Row<'_>) -> rusqlite::Result<T>,
{
    let mut statement = tx.prepare(sql).map_err(SyncError::corrupt)?;
    statement
        .query_map([workspace_id], map)
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)
}

#[cfg(test)]
mod tests {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use dohc_engine_collab::{ContentKind, DocKey, Regime, Ydoc};
    use dohc_engine_crypto::{SECRET_KEY_BYTES, SecretDataKey};
    use dohc_engine_domain::{
        SecretDiskIntent, SecretFileStore, SecretWrite, VersionedTextStore, WriteText,
    };
    use dohc_engine_storage::{EngineStore, NoFaults};
    use dohc_engine_testkit::open_store;
    use rusqlite::params;

    use super::*;

    fn seed_main(store: &mut EngineStore) {
        VersionedTextStore::new(store)
            .ensure_main_version("ws", "main", 1, &NoFaults)
            .expect("main version");
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO sync_identity \
                     (workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) \
                     VALUES ('ws','local','epoch','stream',1)",
                    [],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("identity");
    }

    fn write_text(
        store: &mut EngineStore,
        version_id: &str,
        object_id: &str,
        moment_id: &str,
        text: &str,
        origin: &str,
        now_ms: i64,
    ) {
        VersionedTextStore::new(store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: version_id.to_owned(),
                    object_id: object_id.to_owned(),
                    path: format!("{object_id}.md"),
                    text: text.to_owned(),
                    moment_id: moment_id.to_owned(),
                    metadata_origin: if origin == "capture" {
                        "api".to_owned()
                    } else {
                        origin.to_owned()
                    },
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("write text");
        if origin == "capture" {
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "UPDATE moments SET metadata_origin='capture' \
                         WHERE workspace_id='ws' AND moment_id=?1",
                        [moment_id],
                    )
                    .map_err(SyncError::persist)?;
                    tx.execute(
                        "UPDATE snapshots SET metadata_origin='capture' \
                         WHERE workspace_id='ws' AND version_id=?1 AND object_id=?2",
                        params![version_id, object_id],
                    )
                    .map_err(SyncError::persist)?;
                    Ok::<_, SyncError>(())
                })
                .expect("stamp autonomous capture origin");
        }
    }

    fn enroll(store: &mut EngineStore) -> Result<(), SyncError> {
        match store.write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) \
                 VALUES ('ws','local',-1)",
                [],
            )
            .map_err(SyncError::persist)?;
            backfill_enrolment_window_in_tx(tx, "ws", &crate::NoLiveLeases, 1_000)
        })? {
            dohc_engine_storage::TxnOutcome::Committed(_) => Ok(()),
            dohc_engine_storage::TxnOutcome::Crashed { .. } => panic!("no injected crash"),
        }
    }

    fn local_ops(store: &EngineStore) -> Vec<(String, serde_json::Value)> {
        store
            .read_with(|conn| {
                let mut statement = conn.prepare(
                    "SELECT op_kind,payload_json FROM replication_log \
                     WHERE workspace_id='ws' AND imported=0 ORDER BY origin_seq",
                )?;
                statement
                    .query_map([], |row| {
                        let payload: String = row.get(1)?;
                        Ok((
                            row.get::<_, String>(0)?,
                            serde_json::from_str(&payload).expect("payload json"),
                        ))
                    })?
                    .collect::<Result<Vec<_>, _>>()
            })
            .expect("local ops")
    }

    fn record_unsettled_ydoc(
        store: &mut EngineStore,
        key: &DocKey,
        update: &[u8],
        path: Option<&str>,
        request_id: Option<&str>,
    ) -> dohc_engine_collab::AppendOutcome {
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT OR IGNORE INTO file_objects
                     (workspace_id, object_id, created_at_ms) VALUES ('ws', ?1, 2)",
                    [&key.object_id],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("file object");
        match dohc_engine_collab::record_local_update(
            store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            key,
            update,
            dohc_engine_collab::LocalAppend {
                marker: Some(dohc_engine_collab::MarkerCreation {
                    path,
                    content_kind: ContentKind::Plaintext,
                    regime: Regime::LocalOnly,
                }),
                require_empty_lineage: true,
                request_id,
                ..Default::default()
            },
            &NoFaults,
            3,
            |_, _, _update_sha| Ok(()),
        )
        .expect("record unsettled Y.Doc")
        {
            dohc_engine_storage::TxnOutcome::Committed(outcome) => outcome,
            dohc_engine_storage::TxnOutcome::Crashed { .. } => panic!("no injected crash"),
        }
    }

    fn secret_key() -> SecretDataKey {
        SecretDataKey::from_bytes(&[7_u8; SECRET_KEY_BYTES]).expect("test secret key")
    }

    fn write_secret(
        store: &mut EngineStore,
        key: &SecretDataKey,
        version_id: &str,
        moment_id: &str,
        text: &str,
        now_ms: i64,
    ) {
        SecretFileStore::new(store, key)
            .write_secret_file(
                &SecretWrite {
                    workspace_id: "ws".to_owned(),
                    version_id: version_id.to_owned(),
                    path: ".env".to_owned(),
                    text: text.to_owned(),
                    moment_id: moment_id.to_owned(),
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    now_ms,
                },
                SecretDiskIntent::Materialize {
                    check: &|_, _, _, _| Ok(dohc_engine_storage::Preimage::Absent),
                },
                &NoFaults,
            )
            .expect("write secret");
    }

    #[test]
    fn malformed_pending_bundle_rolls_back_position_and_every_log_append() {
        let (_scratch, _, mut store) = open_store();
        seed_main(&mut store);
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO replication_pending_conflict_bundles \
                     (workspace_id,conflict_id,format_version,pre_effect_moment_order,created_at_ms) \
                     VALUES ('ws','conflict-gap',1,0,20)",
                    [],
                )
                .map_err(SyncError::persist)?;
                let bundle_order = tx.last_insert_rowid();
                tx.execute(
                    "INSERT INTO replication_pending_conflict_ops \
                     (bundle_order,op_index,op_kind,payload_json,recorded_at_ms) VALUES \
                     (?1,0,'conflict.resolve',?2,20), \
                     (?1,2,'moment.append',?3,20)",
                    params![
                        bundle_order,
                        serde_json::json!({
                            "formatVersion": 1,
                            "workspaceId": "ws",
                            "conflictId": "conflict-gap",
                        })
                        .to_string(),
                        serde_json::json!({"momentId": "moment-gap"}).to_string(),
                    ],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO replication_pending_conflict_moments \
                     (workspace_id,bundle_order,op_index,moment_id) \
                     VALUES ('ws',?1,2,'moment-gap')",
                    [bundle_order],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("seed corrupt pending bundle");

        let error = enroll(&mut store).expect_err("a child-index gap must abort enrolment");
        assert!(
            format!("{error:?}").contains("operation indexes are not contiguous"),
            "{error:?}"
        );
        let fingerprint: (i64, i64, i64, i64) = store
            .read_with(|conn| {
                Ok::<_, rusqlite::Error>((
                    conn.query_row(
                        "SELECT COUNT(*) FROM replication_pending_conflict_bundles \
                         WHERE workspace_id='ws' AND conflict_id='conflict-gap'",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM replication_pending_conflict_ops",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM replication_log WHERE workspace_id='ws'",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM sync_relay_push_state WHERE workspace_id='ws'",
                        [],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("post-refusal fingerprint");
        assert_eq!(fingerprint, (1, 2, 0, 0));
    }

    #[test]
    fn first_remote_base_claim_prevents_local_ydoc_origination() {
        let (_source_scratch, _, mut source) = open_store();
        seed_main(&mut source);
        let key = DocKey::new("ws", "main", "same-coordinate").expect("key");
        let source_doc = Ydoc::wire();
        let source_update = source_doc.plaintext_insert(0, "remote edit");
        record_unsettled_ydoc(
            &mut source,
            &key,
            &source_update,
            Some("same-coordinate.md"),
            None,
        );
        enroll(&mut source).expect("source enrolls");
        let source_ops = local_ops(&source);
        let remote_payload = source_ops
            .iter()
            .find_map(|(kind, payload)| (kind == "ydoc.update").then_some(payload.clone()))
            .expect("remote base payload");
        let remote_sha = remote_payload["updateBlobSha256"]
            .as_str()
            .expect("remote base sha")
            .to_owned();
        let remote_bytes = source
            .get_binary_blob(&remote_sha)
            .expect("read remote base")
            .expect("remote base exists");

        let (_local_scratch, _, mut local) = open_store();
        seed_main(&mut local);
        let local_doc = Ydoc::wire();
        let local_update = local_doc.plaintext_insert(0, "local edit");
        record_unsettled_ydoc(
            &mut local,
            &key,
            &local_update,
            Some("same-coordinate.md"),
            None,
        );
        assert_eq!(
            local
                .put_binary_blob(&remote_bytes)
                .expect("copy remote base"),
            remote_sha
        );
        let outcome = crate::apply_ydoc_envelope(
            &mut local,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &crate::ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: "ws".to_owned(),
                origin_id: "peer".to_owned(),
                origin_seq: 0,
                relay_seq: Some(1),
                op_kind: "ydoc.update".to_owned(),
                payload: remote_payload,
                recorded_at_ms: 4,
            },
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("first pull applies remote base");
        let crate::ApplyDisposition::Applied(result) = outcome.primary else {
            panic!("remote base was not applied");
        };
        assert!(outcome.refusals.is_empty());
        assert!(outcome.sharing_declined.is_empty());
        let replacement = result
            .lineage_replacement
            .expect("remote base replaces the offline lineage");
        assert!(replacement.recovered_paths.is_empty());
        assert_eq!(result.conflicts_opened, 1);

        let (claim_status, base_sha, local_updates): (String, String, i64) = local
            .read_with(|conn| {
                Ok::<_, rusqlite::Error>((
                    conn.query_row(
                        "SELECT lineage_claim_status FROM ydoc_docs
                         WHERE workspace_id='ws' AND version_id='main'
                           AND object_id='same-coordinate'",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT snapshot_blob_sha256 FROM ydoc_snapshots
                         WHERE workspace_id='ws' AND version_id='main'
                           AND object_id='same-coordinate' AND up_to_seq=0",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM ydoc_updates
                         WHERE workspace_id='ws' AND version_id='main'
                           AND object_id='same-coordinate'",
                        [],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("local lineage after remote claim");
        assert_eq!(
            claim_status, "exact",
            "the remote base consumed the unclaimed slot"
        );
        assert_eq!(base_sha, remote_sha, "the claimed base is the remote base");
        assert_eq!(
            local_updates, 0,
            "the offline update must not remain in the remote lineage"
        );
        let recovered_text: String = local
            .read_with(|conn| {
                conn.query_row(
                    "SELECT b.text FROM conflicts c JOIN blobs b ON b.sha256=c.current_blob_sha256 WHERE c.status='open'",
                    [],
                    |row| row.get(0),
                )
            })
            .expect("recovered offline edit");
        assert_eq!(recovered_text, "local edit");

        enroll(&mut local).expect("first-position backfill");
        let local_ydoc_ops = local_ops(&local)
            .into_iter()
            .filter(|(kind, _)| kind == "ydoc.update")
            .count();
        assert_eq!(
            local_ydoc_ops, 0,
            "enrollment must not originate a second lineage after the remote claim"
        );
        let persisted = dohc_engine_collab::load_persisted(&local, &key)
            .expect("load remote lineage after enrollment")
            .expect("remote lineage exists");
        assert_eq!(persisted.marker.lineage_claim_id, Some(remote_sha));
        assert_eq!(persisted.doc.plaintext_string(), "remote edit");
        assert!(!persisted.doc.has_pending_dependencies());
    }

    fn claim_status(store: &EngineStore, object_id: &str) -> (String, Option<String>) {
        store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT lineage_claim_status, lineage_claim_id FROM ydoc_docs
                     WHERE workspace_id='ws' AND version_id='main' AND object_id=?1",
                    [object_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
            })
            .expect("claim status")
    }

    // Turning sync on while a document is open must not claim its lineage
    // under the open session: the claim names durable state, and the session
    // holds edits that are not durable yet.
    #[test]
    fn enrolment_leaves_a_live_lineage_unclaimed_and_a_later_sweep_claims_it() {
        let (_scratch, _, mut store) = open_store();
        seed_main(&mut store);
        let key = DocKey::new("ws", "main", "open-plan").expect("key");
        let doc = Ydoc::wire();
        let update = doc.plaintext_insert(0, "typed while open");
        record_unsettled_ydoc(&mut store, &key, &update, Some("open-plan.md"), None);
        let leases = dohc_engine_collab::LeaseRegistry::new();
        let lease = leases.acquire(&key).expect("open session lease");

        match store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) \
                     VALUES ('ws','local',-1)",
                    [],
                )
                .map_err(SyncError::persist)?;
                backfill_enrolment_window_in_tx(tx, "ws", &leases, 1_000)
            })
            .expect("enroll")
        {
            dohc_engine_storage::TxnOutcome::Committed(_) => {}
            dohc_engine_storage::TxnOutcome::Crashed { .. } => panic!("no injected crash"),
        }
        assert_eq!(
            claim_status(&store, "open-plan"),
            ("unclaimed".to_owned(), None)
        );
        assert!(
            local_ops(&store)
                .iter()
                .all(|(kind, _)| kind != "ydoc.update"),
            "no base may be journaled while the session holds the lineage"
        );

        drop(lease);
        let cursor = crate::RelayCursor {
            bootstrap_complete: true,
            cursor: 1,
            replication_epoch: "epoch".to_owned(),
            stream_identity: "stream".to_owned(),
            settlement_report_id: None,
            ordinary_pull: None,
        };
        crate::commit_relay_cursor(&mut store, "ws", &cursor, &NoFaults, &leases, 1_001)
            .expect("cursor commit");
        let (status, claim) = claim_status(&store, "open-plan");
        assert_eq!(status, "exact");
        assert!(claim.is_some());
        let marker = dohc_engine_collab::read_marker(&store, &key)
            .expect("marker")
            .expect("claimed marker");
        let originated_here = |marker: &dohc_engine_collab::Marker| {
            store
                .read_with(|conn| crate::lineage_originated_here(conn, &key, marker))
                .expect("origin check")
        };
        assert!(
            originated_here(&marker),
            "a session that opened this lineage unclaimed may keep its document"
        );
        let relay_base = dohc_engine_collab::Marker {
            base_origin_id: Some("peer".to_owned()),
            ..marker.clone()
        };
        let successor = dohc_engine_collab::Marker {
            lineage_parent_claim_id: Some("f".repeat(64)),
            ..marker.clone()
        };
        assert!(
            !originated_here(&relay_base),
            "a relay base is another lineage"
        );
        assert!(
            !originated_here(&successor),
            "a successor is another lineage"
        );
        assert_eq!(
            local_ops(&store)
                .iter()
                .filter(|(kind, payload)| {
                    kind == "ydoc.update" && payload["objectId"] == "open-plan"
                })
                .count(),
            1,
            "the next sweep originates the released lineage once"
        );
    }

    fn seed_retained_artifact(store: &mut EngineStore) {
        seed_retained_artifact_as(store, "original seed bytes\n", ContentKind::Plaintext);
    }

    fn seed_retained_artifact_as(store: &mut EngineStore, text: &str, kind: ContentKind) {
        seed_retained_artifact_named(store, "seed-object", "seed-moment", text, kind);
    }

    fn seed_retained_artifact_named(
        store: &mut EngineStore,
        object_id: &str,
        moment_id: &str,
        text: &str,
        kind: ContentKind,
    ) {
        write_text(store, "main", object_id, moment_id, text, "capture", 10);
        let key = DocKey::new("ws", "main", object_id).expect("key");
        let path = format!("{object_id}.md");
        let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
        let doc = Ydoc::wire();
        let seed = doc
            .rewrite_content_to_markdown_preserving_source(kind, text)
            .expect("seed");
        dohc_engine_collab::record_local_update(
            store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &key,
            &seed,
            dohc_engine_collab::LocalAppend {
                marker: Some(dohc_engine_collab::MarkerCreation {
                    path: Some(&path),
                    content_kind: kind,
                    regime: Regime::LocalOnly,
                }),
                is_seed: true,
                seed_source_sha256: Some(&sha),
                ..Default::default()
            },
            &NoFaults,
            11,
            |_, _, _| Ok(()),
        )
        .expect("retain seed lineage");
    }

    fn sweep(store: &mut EngineStore, now_ms: i64) {
        crate::commit_relay_cursor(
            store,
            "ws",
            &crate::RelayCursor {
                bootstrap_complete: true,
                cursor: now_ms,
                replication_epoch: "epoch".to_owned(),
                stream_identity: "stream".to_owned(),
                settlement_report_id: None,
                ordinary_pull: None,
            },
            &NoFaults,
            &crate::NoLiveLeases,
            now_ms,
        )
        .expect("recurring sweep");
    }

    #[test]
    #[ignore = "release cursor sweep measurement"]
    fn cursor_sweep_many_retained_heads() {
        let (_scratch, _, mut store) = open_store();
        seed_main(&mut store);
        seed_retained_artifact_as(&mut store, "- parent\n  - nested\n", ContentKind::Richdoc);
        enroll(&mut store).expect("enroll benchmark seed");
        store.write_with(&NoFaults, |tx| (|| {
            tx.execute_batch("CREATE TEMP TABLE benchmark_ids AS WITH RECURSIVE ids(n) AS \
                (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<9999) SELECT n FROM ids;")?;
            for table in ["file_objects", "moments", "snapshots", "ydoc_docs", "ydoc_updates"] {
                let columns = tx.prepare(&format!("PRAGMA table_info({table})"))?
                    .query_map([], |r| r.get::<_, String>(1))?
                    .collect::<Result<Vec<_>, _>>()?;
                let expressions = columns.iter().map(|column| match column.as_str() {
                    "object_id" => "'bench-'||n".to_owned(),
                    "moment_id" | "latest_moment_id" => "'bench-moment-'||n".to_owned(),
                    "moment_order" => "n+1".to_owned(),
                    "path" | "payload_after_path" => "'bench-'||n||'.md'".to_owned(),
                    _ => format!("source.{column}"),
                }).collect::<Vec<_>>().join(",");
                tx.execute_batch(&format!("INSERT INTO {table} ({}) SELECT {expressions} \
                    FROM {table} source CROSS JOIN benchmark_ids WHERE source.object_id='seed-object'",
                    columns.join(",")))?;
            }
            tx.execute_batch("INSERT INTO replication_log \
                (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) \
                SELECT 'ws','other',n,'moment.append',json_object('versionId','main', \
                    'objectId','other-'||n,'momentId','other-moment-'||n),1,0 FROM benchmark_ids;")?;
            Ok::<_, rusqlite::Error>(())
        })().map_err(SyncError::persist)).expect("bulk fixture");
        // Separate first-use cost from recurring unchanged-head cost.
        for pass in 0..4 {
            let start = std::time::Instant::now();
            sweep(&mut store, 200 + pass);
            println!(
                "CURSOR_BENCH documents=10000 moments=10000 journal_moments=9999 pass={pass} elapsed_ms={:.3}",
                start.elapsed().as_secs_f64() * 1000.0
            );
        }
    }

    #[test]
    fn export_storage_failure_rolls_back_the_pull_cursor_and_attempt() {
        let (_scratch, _, mut store) = open_store();
        seed_main(&mut store);
        seed_retained_artifact(&mut store);
        store.write_with(&NoFaults, |tx| {
            tx.execute("INSERT INTO sync_relay_push_state VALUES ('ws','local',-1)", [])
                .map_err(SyncError::persist)?;
            originate_live_ydoc_base_in_tx(tx, &DocKey::new("ws", "main", "seed-object").unwrap(), 100)?;
            tx.execute_batch("CREATE TRIGGER fail_export BEFORE INSERT ON replication_log \
                WHEN NEW.op_kind='moment.append' BEGIN SELECT RAISE(ABORT,'storage write failed'); END;")
                .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        }).expect("prepare export write failure");
        let result = crate::commit_relay_cursor(
            &mut store,
            "ws",
            &crate::RelayCursor {
                cursor: 1,
                replication_epoch: "epoch".into(),
                stream_identity: "stream".into(),
                bootstrap_complete: true,
                settlement_report_id: None,
                ordinary_pull: None,
            },
            &NoFaults,
            &crate::NoLiveLeases,
            101,
        );
        assert!(matches!(result, Err(SyncError::Storage(_))));
        assert!(
            crate::read_relay_cursor(&store, "ws")
                .expect("cursor")
                .is_none()
        );
        let attempted: Option<String> = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT export_attempt_moment_id FROM ydoc_docs",
                    [],
                    |row| row.get(0),
                )
            })
            .expect("attempt");
        assert!(attempted.is_none());
        assert_eq!(
            local_ops(&store).len(),
            1,
            "only the committed base remains"
        );
    }

    #[test]
    fn enrollment_does_not_export_an_unproved_or_live_bound_retained_head() {
        for invalidate in [
            "UPDATE ydoc_docs SET seed_source_sha256=NULL",
            "UPDATE ydoc_docs SET head_update_seq=2",
            "UPDATE ydoc_docs SET head_snapshot_seq=1",
            "UPDATE snapshots SET blob_sha256=(SELECT sha256 FROM blobs WHERE text='rival')",
            "INSERT INTO live_device_application_bindings VALUES \
             ('relay','ws','main','seed-object','lineage','seed-object.md','[\"seed-object.md\"]',0,'host',1,'instance','connection',1,NULL)",
            "INSERT INTO replication_log \
             (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) \
             VALUES ('ws','peer',0,'moment.append','{\"momentId\":\"seed-moment\"}',12,1)",
            "INSERT INTO ydoc_deferred_updates \
             (workspace_id,version_id,object_id,origin_id,origin_seq,recorded_at_ms) \
             VALUES ('ws','main','seed-object','peer',0,12)",
            "INSERT INTO ydoc_owner_bindings \
             SELECT 'ws','main','seed-object',update_blob_sha256,'{}','relay',1,0,1,update_blob_sha256,1024,1000 \
             FROM ydoc_updates WHERE object_id='seed-object'",
            "INSERT INTO materialization_jobs \
             (job_id,workspace_id,target_path,content_sha256,preimage_present,target_generation,status,created_at_ms) \
             SELECT 'conflict','ws',path,blob_sha256,0,1,'conflict',12 FROM snapshots",
            "INSERT INTO conflicts \
             (workspace_id,conflict_id,path,target_version_id,source_version_id,created_at_ms,updated_at_ms, \
              status,chosen_from,metadata_origin,base_exists,base_path,current_exists,current_path, \
              current_object_id,incoming_exists,incoming_path) \
             VALUES ('ws','sync-conflict','seed-object.md','main','peer',12,12,'open','current','sync', \
              0,'seed-object.md',1,'seed-object.md','seed-object',0,'seed-object.md')",
        ] {
            let (_scratch, _, mut store) = open_store();
            seed_main(&mut store);
            seed_retained_artifact(&mut store);
            let key = DocKey::new("ws", "main", "seed-object").expect("key");
            let leases = dohc_engine_collab::LeaseRegistry::new();
            let _lease = leases.acquire(&key).expect("lease");
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT INTO sync_relay_push_state VALUES ('ws','local',-1)",
                        [],
                    )
                    .map_err(SyncError::persist)?;
                    backfill_enrolment_window_in_tx(tx, "ws", &leases, 100)
                })
                .expect("enroll leased document");
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT OR IGNORE INTO blobs(sha256,byte_length,text) VALUES (?1,5,'rival')",
                        [dohc_engine_storage::hex_sha256(b"rival")],
                    )
                    .map_err(SyncError::persist)?;
                    tx.execute(invalidate, []).map_err(SyncError::persist)?;
                    originate_live_ydoc_base_in_tx(tx, &key, 101)?;
                    export_covered_heads_in_tx(tx, "ws")
                })
                .expect("backfill unproved artifact");
            assert!(
                local_ops(&store)
                    .iter()
                    .all(|(kind, _)| kind != "moment.append"),
                "{invalidate}"
            );
        }
    }

    #[test]
    fn secret_backfill_uses_each_moments_retained_ciphertext() {
        let (_scratch, _, mut store) = open_store();
        seed_main(&mut store);
        let first = b"historical secret";
        let latest = b"current secret";
        store
            .write_with(&NoFaults, |tx| {
                for (order, id, bytes) in [
                    (1_i64, "moment-first", first.as_slice()),
                    (2_i64, "moment-latest", latest.as_slice()),
                ] {
                    tx.execute(
                        "INSERT INTO secret_moments \
                         (workspace_id,moment_order,moment_id,version_id,path,recorded_at_ms,operation,metadata_origin,after_present,after_iv_base64,after_auth_tag_base64,after_ciphertext_base64,after_byte_length) \
                         VALUES ('ws',?1,?2,'main','.env',?1,'write','api',1,?3,?4,?5,?6)",
                        params![
                            order,
                            id,
                            STANDARD.encode([1_u8; 12]),
                            STANDARD.encode([2_u8; 16]),
                            STANDARD.encode(bytes),
                            bytes.len() as i64,
                        ],
                    )
                    .map_err(SyncError::persist)?;
                }
                tx.execute(
                    "INSERT INTO secret_files \
                     (workspace_id,version_id,path,iv_base64,auth_tag_base64,ciphertext_base64,byte_length,updated_at_ms,latest_moment_id) \
                     VALUES ('ws','main','.env',?1,?2,?3,?4,2,'moment-latest')",
                    params![
                        STANDARD.encode([1_u8; 12]),
                        STANDARD.encode([2_u8; 16]),
                        STANDARD.encode(latest),
                        latest.len() as i64,
                    ],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("seed secret history");

        enroll(&mut store).expect("enroll");

        let shas = local_ops(&store)
            .into_iter()
            .filter(|(kind, _)| kind == "secret.file.put")
            .map(|(_, payload)| {
                payload["ciphertextSha256"]
                    .as_str()
                    .expect("ciphertext sha")
                    .to_owned()
            })
            .collect::<Vec<_>>();
        assert_eq!(
            shas,
            [
                dohc_engine_storage::hex_sha256(first),
                dohc_engine_storage::hex_sha256(latest),
            ]
        );
    }

    #[test]
    fn enrollment_uploads_no_env_template_an_older_build_kept_as_a_secret() {
        let (_scratch, path, mut store) = open_store();
        seed_main(&mut store);
        let key = secret_key();
        write_secret(
            &mut store,
            &key,
            "main",
            "older-template",
            "TOKEN=
",
            10,
        );
        store
            .write_with(&NoFaults, |tx| {
                for table in ["secret_files", "secret_moments"] {
                    tx.execute(
                        &format!("UPDATE {table} SET path='.env.example' WHERE path='.env'"),
                        [],
                    )
                    .map_err(SyncError::persist)?;
                }
                tx.execute(
                    "DELETE FROM engine_migrations WHERE id='v2-legacy-env-template-secrets'",
                    [],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("store the template as an older build did");
        write_secret(
            &mut store,
            &key,
            "main",
            "real-secret",
            "TOKEN=1
",
            11,
        );
        drop(store);
        let mut store = EngineStore::open(&path, 2_000).expect("reopen");

        enroll(&mut store).expect("enroll");

        let uploaded: Vec<serde_json::Value> = local_ops(&store)
            .into_iter()
            .filter(|(kind, _)| kind.starts_with("secret."))
            .map(|(_, payload)| payload["path"].clone())
            .collect();
        assert_eq!(uploaded, [serde_json::json!(".env")]);
    }

    #[test]
    fn imported_secret_coordinates_cannot_hide_an_unrelated_local_moment() {
        let (_scratch, _, mut store) = open_store();
        seed_main(&mut store);
        let key = secret_key();
        write_secret(
            &mut store,
            &key,
            "main",
            "local-secret-collision",
            "genuinely local content",
            10,
        );
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO replication_log \
                     (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) \
                     VALUES ('ws','unrelated-peer',91,'secret.file.put',?1,10,1)",
                    [serde_json::json!({
                        "versionId": "main",
                        "path": ".env",
                        "metadata": {"origin": "sync"},
                        "ciphertextSha256": "unrelated-imported-content",
                    })
                    .to_string()],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("seed colliding imported coordinate");

        enroll(&mut store).expect("enroll");

        assert_eq!(
            local_ops(&store)
                .iter()
                .filter(|(kind, payload)| {
                    kind == "secret.file.put" && payload["versionId"] == "main"
                })
                .count(),
            1,
            "an imported timestamp and payload correlation must not hide a local secret moment"
        );
    }
}
