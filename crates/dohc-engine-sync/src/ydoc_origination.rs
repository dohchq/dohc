use dohc_engine_collab::owner_base_source::OwnerSeedSource;
use dohc_engine_collab::{ClaimOutcome, ContentKind, DocKey};
use dohc_engine_domain::ChangeAttribution;
use rusqlite::{Connection, OptionalExtension, Transaction, params};

use crate::SyncError;

/// A partial initial pull reserves remote bases, even if local edits are pushed.
/// A creator that pushed before its first pull already permits local bases.
pub(crate) fn can_originate_local_bases_in_tx(
    conn: &Connection,
    workspace_id: &str,
) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sync_identity WHERE workspace_id=?1) \
           AND COALESCE((SELECT bootstrap_complete FROM sync_relay_cursors WHERE workspace_id=?1), \
             EXISTS(SELECT 1 FROM sync_relay_push_state p \
               JOIN sync_identity i ON i.workspace_id=p.workspace_id \
               WHERE p.workspace_id=?1 AND (p.origin_id=i.origin_id OR p.origin_id IN \
                 (SELECT origin_id FROM hosted_document_lines WHERE workspace_id=?1))))",
        [workspace_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Why a lineage that could otherwise share does not: it is too large to
/// encode as a base. Names the constraint, the configured limit, the unit and
/// the observed size, because the caller cannot act on "it did not happen".
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharingDeclined {
    pub object_id: String,
    pub version_id: String,
    pub lineage_pruned: bool,
    pub head_blob_sha256: Option<String>,
    pub path: String,
    pub constraint: &'static str,
    pub limit_bytes: usize,
    pub observed_bytes: usize,
}

impl std::fmt::Display for SharingDeclined {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "File {} is too large to share. {} allows {} bytes; the encoded base uses {} bytes. \
             The edit is saved. Reduce the file to share it.",
            self.path, self.constraint, self.limit_bytes, self.observed_bytes
        )
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct StoredSharingDeclined {
    head_sha256: Option<String>,
    constraint: String,
    limit_bytes: usize,
    observed_bytes: usize,
}

pub(crate) fn current_sharing_declines_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<Vec<SharingDeclined>, SyncError> {
    let mut statement = tx
        .prepare(
            "SELECT d.object_id,d.version_id,s.path,d.sharing_declined_json,
                d.head_update_seq=0 AND d.head_snapshot_seq=0
         FROM ydoc_docs d JOIN snapshots s USING(workspace_id,version_id,object_id)
         WHERE d.workspace_id=?1 AND d.lineage_claim_status='unclaimed'
           AND d.sharing_declined_json IS NOT NULL AND s.content_kind='text'
           AND (d.file_export_lane IN (1,2)
             OR s.blob_sha256=json_extract(d.sharing_declined_json,'$.head_sha256'))
         ORDER BY d.version_id,d.object_id",
        )
        .map_err(SyncError::corrupt)?;
    let rows = statement
        .query_map([workspace_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, String>(3)?,
                row.get::<_, bool>(4)?,
            ))
        })
        .map_err(SyncError::corrupt)?;
    let mut declines = Vec::new();
    for row in rows {
        let (object_id, version_id, path, json, lineage_pruned) =
            row.map_err(SyncError::corrupt)?;
        // Resolve and admit today's path before disclosing a stored fact.
        if dohc_engine_domain::validate_plaintext_storable_path(&path).is_err() {
            continue;
        }
        let stored: StoredSharingDeclined =
            serde_json::from_str(&json).map_err(SyncError::corrupt)?;
        if stored.constraint != "MAX_YDOC_UPDATE_BYTES"
            || stored.observed_bytes <= stored.limit_bytes
        {
            return Err(SyncError::corrupt(std::io::Error::other(
                "invalid stored sharing decline",
            )));
        }
        declines.push(SharingDeclined {
            object_id,
            version_id,
            path,
            lineage_pruned,
            head_blob_sha256: stored.head_sha256,
            constraint: "MAX_YDOC_UPDATE_BYTES",
            limit_bytes: stored.limit_bytes,
            observed_bytes: stored.observed_bytes,
        });
    }
    Ok(declines)
}

/// What an origination attempt decided.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BaseOrigination {
    /// The lineage originated and its base was journaled.
    Originated { base_snapshot_sha: String },
    /// Nothing to originate, and nothing to report: no marker, a base already
    /// claimed, a workspace that does not replicate, or an unresolved dependency.
    NothingToDo,
    /// The lineage could have originated and did not. The edit still commits.
    Declined(SharingDeclined),
}

/// Whether this device claimed `marker`'s lineage from the lineage's own
/// unclaimed history. Origination records this workspace's sync origin as the
/// base origin, and a first claim has no parent. A base imported from the
/// relay carries its sender's origin, and a successor names its parent, so
/// neither reads as originated here.
///
/// A session that opened the lineage unclaimed reads this as its own claim:
/// the base is that lineage's durable state, so the session's unrecorded
/// edits extend it.
pub fn lineage_originated_here(
    conn: &Connection,
    key: &DocKey,
    marker: &dohc_engine_collab::Marker,
) -> Result<bool, SyncError> {
    if !marker.lineage_claim_status.has_claimed_base() || marker.lineage_parent_claim_id.is_some() {
        return Ok(false);
    }
    let Some(base_origin) = marker.base_origin_id.as_deref() else {
        return Ok(false);
    };
    let local_origin: Option<String> = conn
        .query_row(
            "SELECT origin_id FROM sync_identity WHERE workspace_id=?1",
            [&key.workspace_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    Ok(local_origin.is_some_and(|local| crate::hosted::is_own_line(&local, base_origin)))
}

/// The most bases one page of seed claims reads, and the most claims one
/// request sends, as the relay accepts them.
pub const MAX_SEED_CLAIMS: usize = 64;

/// The file version that seeded a base this device originated on main, for a
/// base whose journaled payload names no seed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedClaim {
    pub object_id: String,
    pub lineage_claim_id: String,
    pub seed_moment_id: String,
    pub seed_blob_sha256: String,
}

/// The owner's seed claims for one workspace, which the relay keeps only when
/// the named version seeds one of the base's own editor ids.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeedClaimRequest {
    pub workspace_id: String,
    pub claims: Vec<SeedClaim>,
}

/// The relay's answer to one seed claim.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SeedClaimResult {
    Kept,
    Unverified,
    Unknown,
}

/// A page of bases this device originated on main that reached the relay
/// naming no seed, as an engine before seed names journaled them, and are not
/// yet claimed, with whether the page was full. A base none of the note's file
/// versions seeded is marked here, so it is decoded once.
pub(crate) fn pending_seed_claims_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    now_ms: i64,
) -> Result<(Vec<SeedClaim>, bool), SyncError> {
    let mut statement = tx
        .prepare(
            "SELECT d.version_id,d.object_id,d.lineage_claim_id,b.bytes FROM ydoc_docs d
             JOIN versioned_workspaces w ON w.workspace_id=d.workspace_id AND w.main_version_id=d.version_id
             JOIN sync_identity i ON i.workspace_id=d.workspace_id AND i.origin_id=d.base_origin_id
             JOIN replication_log l ON l.workspace_id=d.workspace_id AND l.origin_id=d.base_origin_id
               AND l.origin_seq=d.base_origin_seq
             JOIN binary_blobs b ON b.sha256=d.lineage_claim_id
             WHERE d.workspace_id=?1 AND d.content_kind='richdoc' AND d.lineage_claim_status='exact'
               AND d.lineage_parent_claim_id IS NULL AND d.base_relay_seq IS NOT NULL
               AND l.op_kind='ydoc.update' AND json_extract(l.payload_json,'$.seedMomentId') IS NULL
               AND NOT EXISTS(SELECT 1 FROM engine_requests r WHERE r.kind='ydoc-seed-claim'
                 AND r.request_id='ydoc-seed-claim:'||json_array(d.workspace_id,d.object_id,d.lineage_claim_id))
             ORDER BY d.object_id LIMIT ?2",
        )
        .map_err(SyncError::corrupt)?;
    let rows = statement
        .query_map(params![workspace_id, MAX_SEED_CLAIMS as i64], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Vec<u8>>(3)?,
            ))
        })
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    let full = rows.len() == MAX_SEED_CLAIMS;
    let mut claims = Vec::new();
    for (version_id, object_id, lineage_claim_id, base) in rows {
        let key = DocKey {
            workspace_id: workspace_id.to_owned(),
            version_id,
            object_id,
        };
        match dohc_engine_collab::owner_base_source::file_seed_source_in_tx(tx, &key, &base)
            .map_err(SyncError::corrupt)?
        {
            Some(seed) => claims.push(SeedClaim {
                object_id: key.object_id,
                lineage_claim_id,
                seed_moment_id: seed.moment_id,
                seed_blob_sha256: seed.blob_sha256,
            }),
            None => mark_seed_claimed_in_tx(
                tx,
                workspace_id,
                &key.object_id,
                &lineage_claim_id,
                now_ms,
            )?,
        }
    }
    Ok((claims, full))
}

/// Records that the relay answered the seed claim for `lineage_claim_id`, or
/// that it has none to send.
pub(crate) fn mark_seed_claimed_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    object_id: &str,
    lineage_claim_id: &str,
    now_ms: i64,
) -> Result<(), SyncError> {
    tx.execute(
        "INSERT OR IGNORE INTO engine_requests(request_id,payload_hash,result_seq,committed_at,kind)
         VALUES('ydoc-seed-claim:'||json_array(?1,?2,?3),?3,0,?4,'ydoc-seed-claim')",
        params![workspace_id, object_id, lineage_claim_id, now_ms],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

/// Claim and journal the base that originates `key`'s replicated lineage.
pub fn originate_ydoc_base_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    path: &str,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    now_ms: i64,
) -> Result<BaseOrigination, SyncError> {
    originate_ydoc_base_inner(tx, key, path, actor_origin_id, attribution, None, now_ms)
}

fn originate_ydoc_base_inner(
    tx: &Transaction<'_>,
    key: &DocKey,
    path: &str,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    seed: Option<&OwnerSeedSource>,
    now_ms: i64,
) -> Result<BaseOrigination, SyncError> {
    let Some(marker) = dohc_engine_collab::read_marker_in(tx, key).map_err(SyncError::corrupt)?
    else {
        return Ok(BaseOrigination::NothingToDo);
    };
    if marker.lineage_claim_status.has_claimed_base()
        || marker.file_export_lane == dohc_engine_collab::FileExportLane::Declined
    {
        return Ok(BaseOrigination::NothingToDo);
    }
    // Check replication before the claim. A later refusal in the caller's
    // append or backfill transaction would otherwise roll back real work with
    // a claim that should never have started.
    let can_originate = if seed.is_some_and(|source| source.require_exact)
        && crate::hosted::is_hosted(tx, &key.workspace_id)?
    {
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM hosted_documents d JOIN hosted_replicas r
               USING(workspace_id,scope_generation) WHERE d.workspace_id=?1 AND d.object_id=?2
                 AND d.path=?3 AND d.state='ready')",
            params![key.workspace_id, key.object_id, path],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?
    } else {
        can_originate_local_bases_in_tx(tx, &key.workspace_id)?
    };
    if !can_originate {
        return Ok(BaseOrigination::NothingToDo);
    }
    let catch_up: Option<String> = if marker.file_export_lane
        != dohc_engine_collab::FileExportLane::Off
    {
        let head: Option<String> = tx.query_row(
            "SELECT s.latest_moment_id FROM snapshots s JOIN ydoc_docs d USING(workspace_id,version_id,object_id)
             WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3 AND s.content_kind='text'
               AND ((d.settled_update_seq=d.head_update_seq AND d.last_settled_sha=s.blob_sha256)
                 OR (d.head_update_seq=1 AND d.head_snapshot_seq=0 AND d.seed_source_sha256=s.blob_sha256
                   AND EXISTS(SELECT 1 FROM ydoc_updates u WHERE u.workspace_id=d.workspace_id AND u.version_id=d.version_id AND u.object_id=d.object_id AND u.seq=1 AND u.is_seed=1)))",
            params![key.workspace_id,key.version_id,key.object_id], |r|r.get(0),
        ).optional().map_err(SyncError::corrupt)?;
        if !head
            .as_deref()
            .map(|id| crate::enrolment::file_version_is_publishable_in_tx(tx, key, id))
            .transpose()?
            .unwrap_or(false)
        {
            return Ok(BaseOrigination::NothingToDo);
        }
        head
    } else {
        None
    };
    // After the catch-up check, which needs the head settled, and before the
    // encode, so the first version names its schema version.
    if !dohc_engine_collab::add_missing_schema_version_in_tx(tx, key, now_ms)
        .map_err(SyncError::corrupt)?
    {
        return Ok(BaseOrigination::NothingToDo);
    }
    let Some(encoded) =
        dohc_engine_collab::encode_origination_base_in_tx(tx, key).map_err(SyncError::corrupt)?
    else {
        return Ok(BaseOrigination::NothingToDo);
    };
    // The decline is reported, not silent: it is the one branch here a
    // user can act on, and it is indistinguishable from the four benign ones
    // unless it says so.
    if encoded.base.len() > dohc_engine_collab::limits::MAX_YDOC_UPDATE_BYTES {
        let mut declined = SharingDeclined {
            object_id: key.object_id.clone(),
            version_id: key.version_id.clone(),
            lineage_pruned: false,
            head_blob_sha256: None,
            path: path.to_owned(),
            constraint: "MAX_YDOC_UPDATE_BYTES",
            limit_bytes: dohc_engine_collab::limits::MAX_YDOC_UPDATE_BYTES,
            observed_bytes: encoded.base.len(),
        };
        let head: Option<String> = tx.query_row(
            "SELECT CASE WHEN d.file_export_lane IN (1,2) AND d.sharing_declined_json IS NOT NULL
                THEN json_extract(d.sharing_declined_json,'$.head_sha256')
                ELSE (SELECT s.blob_sha256 FROM snapshots s WHERE s.workspace_id=d.workspace_id
                  AND s.version_id=d.version_id AND s.object_id=d.object_id) END
             FROM ydoc_docs d WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id], |row| row.get(0),
        ).map_err(SyncError::corrupt)?;
        declined.head_blob_sha256 = head.clone();
        let stored = serde_json::to_string(&StoredSharingDeclined {
            head_sha256: head,
            constraint: declined.constraint.to_owned(),
            limit_bytes: declined.limit_bytes,
            observed_bytes: declined.observed_bytes,
        })
        .map_err(SyncError::corrupt)?;
        tx.execute(
                "UPDATE ydoc_docs SET file_export_lane=1,sharing_declined_json=?4 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND (file_export_lane!=1 OR sharing_declined_json IS NOT ?4)",
                params![key.workspace_id, key.version_id, key.object_id, stored],
            ).map_err(SyncError::persist)?;
        return Ok(BaseOrigination::Declined(declined));
    }
    if let Some(moment_id) = catch_up
        && !crate::enrolment::journal_file_version_in_tx(
            tx,
            key,
            &moment_id,
            &mut crate::enrolment::FileExportBudget::default(),
            crate::outbound::mark_unproven_hosted_authors,
        )?
    {
        return Ok(BaseOrigination::NothingToDo);
    }
    match dohc_engine_collab::claim_base_in_tx(
        tx,
        key,
        marker.content_kind,
        &dohc_engine_collab::IncomingBase::new(&encoded.base),
        now_ms,
    )
    .map_err(SyncError::corrupt)?
    {
        ClaimOutcome::Claimed { base_snapshot_sha } => {
            let found = match seed {
                None if marker.content_kind == ContentKind::Richdoc => {
                    dohc_engine_collab::owner_base_source::file_seed_source_in_tx(
                        tx,
                        key,
                        &encoded.base,
                    )
                    .map_err(SyncError::corrupt)?
                }
                _ => None,
            };
            let seed = seed.or(found.as_ref());
            let mut payload = ydoc_update_payload(
                key,
                path,
                marker.content_kind,
                &base_snapshot_sha,
                &base_snapshot_sha,
                actor_origin_id,
                attribution,
                true,
            );
            if let Some(seed) = seed {
                payload["seedMomentId"] = serde_json::Value::String(seed.moment_id.clone());
                payload["seedBlobSha256"] = serde_json::Value::String(seed.blob_sha256.clone());
            }
            let (origin_id, origin_seq) = crate::journal_local_op_coordinate_in_tx(
                tx,
                &key.workspace_id,
                "ydoc.update",
                &payload,
                now_ms,
            )?;
            dohc_engine_collab::record_base_coordinate_in_tx(
                tx,
                dohc_engine_collab::BaseCoordinateRecord {
                    key,
                    lineage_claim_id: &base_snapshot_sha,
                    origin_id: &origin_id,
                    origin_seq,
                    relay_seq: None,
                    now_ms,
                },
            )
            .map_err(SyncError::corrupt)?;
            tx.execute(
                "INSERT INTO ydoc_base_relay_candidates (
                     workspace_id,version_id,object_id,lineage_claim_id,origin_id,origin_seq
                 ) VALUES (?1,?2,?3,?4,?5,?6)",
                params![
                    &key.workspace_id,
                    &key.version_id,
                    &key.object_id,
                    &base_snapshot_sha,
                    &origin_id,
                    origin_seq,
                ],
            )
            .map_err(SyncError::persist)?;
            Ok(BaseOrigination::Originated { base_snapshot_sha })
        }
        ClaimOutcome::Resumed => Ok(BaseOrigination::NothingToDo),
        ClaimOutcome::Replaced { .. } | ClaimOutcome::AlreadyWon { .. } => {
            Err(SyncError::corrupt(std::io::Error::other(
                "local Y.Doc origination returned a relay-only arbitration outcome",
            )))
        }
    }
}

/// An established lane skips append origination until its next seed.
#[allow(clippy::too_many_arguments)]
pub fn originate_appended_ydoc_base_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    path: &str,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    seed: Option<&OwnerSeedSource>,
    now_ms: i64,
) -> Result<BaseOrigination, SyncError> {
    if seed.is_none()
        && dohc_engine_collab::read_marker_in(tx, key)
            .map_err(SyncError::corrupt)?
            .is_some_and(|marker| marker.file_export_lane.is_enabled())
    {
        return Ok(BaseOrigination::NothingToDo);
    }
    originate_ydoc_base_inner(tx, key, path, actor_origin_id, attribution, seed, now_ms)
}

/// Build the one wire payload used by every locally journaled Y.Doc update.
#[allow(clippy::too_many_arguments)]
pub fn ydoc_update_payload(
    key: &DocKey,
    path: &str,
    content_kind: ContentKind,
    update_blob_sha256: &str,
    lineage_claim_id: &str,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    is_base_state: bool,
) -> serde_json::Value {
    let mut payload = serde_json::json!({
        "versionId": key.version_id,
        "objectId": key.object_id,
        "path": path,
        "contentKind": content_kind.as_str(),
        "updateBlobSha256": update_blob_sha256,
        "lineageClaimId": lineage_claim_id,
        "isBaseState": is_base_state,
    });
    if let Some(actor_origin_id) = actor_origin_id {
        payload["actorOriginId"] = serde_json::Value::String(actor_origin_id.to_owned());
    }
    if let Some(attribution) = attribution {
        payload["attribution"] =
            serde_json::to_value(attribution).expect("a bounded attribution encodes as JSON");
        if !is_base_state
            && attribution.actor_kind == dohc_engine_domain::ChangeActorKind::Human
            && let Some(account_id) = actor_origin_id
            && let Some(context) = crate::outbound::ordinary_account_context(account_id)
        {
            payload["authorContext"] = context;
        }
    }
    payload
}
