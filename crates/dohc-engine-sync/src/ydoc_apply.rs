use dohc_engine_collab::author_coverage::{self as settlement, Coverage, Settlement};
use dohc_engine_collab::limits::DEFAULT_COMPACTION_THRESHOLD;
use dohc_engine_collab::live_update_application::owner_activations::CURRENT_ACTIVATIONS;
use dohc_engine_collab::live_update_application::{
    IncomingCoordinate, ProtectedTails, ReleasedLineageBinding, ReleasedTails,
};
use dohc_engine_collab::{
    CollabError, CompactOutcome, ContentKind, DocKey, LOGGED_SUCCESSORS, RemoteAppendProbe,
    RemoteUpdate, ReplicationApplyOutcome, WriterDocCache, admit_remote_update_in,
    apply_remote_update_with_guard, maybe_compact,
};
use dohc_engine_domain::{
    ConflictFileState, DomainError, MarkdownMergeResult, WriteText, enqueue_write, merge_markdown,
    select_snapshot_by_path_in_tx, write_replicated_projected_text_in_tx,
};
use dohc_engine_storage::text;
use dohc_engine_storage::{
    EngineStore, FaultInjector, Preimage, StorageError, TxnOutcome, get_binary_blob, hex_sha256,
};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Deserialize;
use std::sync::Arc;

use dohc_engine_files::{
    PathClassification, classify_engine_file_path_normalized, search_policy::SearchPolicySnapshot,
};

use crate::error::local_corruption;
use crate::file_search::{search_policy_for_store, upsert_file_search_index};
use crate::moment_apply::OutsideSave;
use crate::refusal_notices::RetainedUpdateRefusal;
use crate::{ApplyDisposition, ApplyOutcome, ReplicationEnvelope, SyncError};

fn projection_too_large_reason(
    content_kind: dohc_engine_collab::ContentKind,
    constraint: &'static str,
    actual_bytes: usize,
    limit_bytes: usize,
) -> String {
    let prefix = RetainedUpdateRefusal::ProjectionTooLarge(content_kind).message_prefix();
    format!(
        "{prefix}{constraint}: limit {limit_bytes} bytes, observed at least {actual_bytes} bytes"
    )
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct YdocUpdatePayload {
    version_id: String,
    object_id: String,
    path: String,
    content_kind: String,
    update_blob_sha256: String,
    lineage_claim_id: String,
    #[serde(default)]
    actor_origin_id: Option<String>,
    #[serde(default)]
    attribution: Option<dohc_engine_domain::ChangeAttribution>,
    #[serde(default)]
    is_base_state: bool,
    /// The file change whose capture wrote this edit, when it came from one.
    #[serde(default)]
    moment_id: Option<String>,
}

pub(crate) const LIVE_UNADMITTED_UPDATE: &str = "ordinary update has no native live admission";
pub(crate) const LIVE_JOURNAL_CARRIED: &str = "live-journal-carried";
/// An owner device's edit of a note this host holds live, queued for the relay as that device's edit.
pub(crate) const LIVE_DEVICE_UPDATE_QUEUED: &str = "ydoc-live-device-update-queued";

/// Queues `payload`, an owner device's edit of a note this host holds live,
/// in the note's owner outbox as that device's edit. The relay then checks
/// and commits it as it does every owner edit. An edit that names its file
/// change records the entry it joined, for that file change to wait on.
/// Writes nothing and returns false for any other origin, a note with no
/// current activation here, or a queue a Stop froze, so today's hold applies.
#[allow(clippy::too_many_arguments)]
fn queue_device_update_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    payload: &YdocUpdatePayload,
    update: &[u8],
    origin_id: &str,
    origin_seq: i64,
    recorded_at_ms: i64,
    preparations: &dohc_engine_collab::live_update_application::RetirementPreparations,
) -> Result<bool, SyncError> {
    if payload.is_base_state
        || payload.content_kind != "richdoc"
        || !crate::owner_private::owner_device_origin(origin_id)
        || !crate::hosted::is_hosted(tx, &key.workspace_id)?
    {
        return Ok(false);
    }
    // A file change the owner queue can't record a wait for, because its id
    // is out of bounds or already waits, takes today's path.
    if let Some(moment_id) = &payload.moment_id {
        let waits: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM live_device_update_covers \
                   WHERE workspace_id=?1 AND update_origin_id=?2 AND moment_id=?3)",
                params![key.workspace_id, origin_id, moment_id],
                |row| row.get(0),
            )
            .map_err(SyncError::persist)?;
        if waits || moment_id.is_empty() || moment_id.len() > 512 {
            return Ok(false);
        }
    }
    tx.execute_batch("SAVEPOINT live_device_update")
        .map_err(SyncError::persist)?;
    match dohc_engine_collab::owner_outbox::queue_imported_device_update_in_tx(
        tx,
        key,
        &payload.path,
        update,
        payload.actor_origin_id.as_deref(),
        payload.attribution.as_ref(),
        preparations,
        recorded_at_ms,
    ) {
        Ok(None) => {
            tx.execute_batch("RELEASE live_device_update")
                .map_err(SyncError::persist)?;
            Ok(false)
        }
        Ok(Some(entry)) => {
            if let Some(moment_id) = &payload.moment_id {
                tx.execute(
                    "INSERT INTO live_device_update_covers (workspace_id,update_origin_id,moment_id, \
                       update_origin_seq,version_id,object_id,delivery_id) \
                     VALUES (?1,?2,?3,?4,?5,?6,?7)",
                    params![
                        key.workspace_id,
                        origin_id,
                        moment_id,
                        origin_seq,
                        key.version_id,
                        key.object_id,
                        entry.delivery_id
                    ],
                )
                .map_err(SyncError::persist)?;
            }
            tx.execute_batch("RELEASE live_device_update")
                .map_err(SyncError::persist)?;
            Ok(true)
        }
        // An update the owner queue cannot take here takes today's path: the
        // queue is frozen or fenced for a restore, as a local edit would find
        // it, the update names an actor a local edit could not, or it brings
        // one more author than a moment can name.
        Err(error) => {
            let refused = matches!(
                error,
                CollabError::OwnerOutboxFrozen
                    | CollabError::RestoreFenced
                    | CollabError::InvalidIdentifier { .. }
            );
            let mapped = map_collab_payload_error(
                error,
                "a device's ydoc.update could not join the owner queue",
            );
            if refused
                || matches!(
                    mapped,
                    SyncError::InvalidInput { .. }
                        | SyncError::CoordinateDiverged
                        | SyncError::RetryableState {
                            reason: "ydoc-author-capacity",
                        }
                )
            {
                tx.execute_batch("ROLLBACK TO live_device_update; RELEASE live_device_update")
                    .map_err(SyncError::persist)?;
                Ok(false)
            } else {
                Err(mapped)
            }
        }
    }
}

/// [`queue_device_update_in_tx`] with no route in front of it.
#[cfg(test)]
pub(crate) fn queue_device_update_for_test(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    payload: serde_json::Value,
    update: &[u8],
    origin_id: &str,
) -> Result<bool, SyncError> {
    let payload: YdocUpdatePayload = serde_json::from_value(payload).expect("ydoc.update payload");
    queue_device_update_in_tx(
        tx,
        key,
        &payload,
        update,
        origin_id,
        1,
        1_000,
        &Default::default(),
    )
}

// Historical audit imports never populate either native binding table.
fn live_ordinary_classification(
    conn: &Connection,
    key: &DocKey,
    payload: &YdocUpdatePayload,
    origin_id: &str,
    update: &[u8],
) -> Result<Option<bool>, SyncError> {
    let bound: bool = conn
        .query_row(
            &format!("SELECT {}", crate::hosted::live_bound("?1", "?2", "?3")),
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !bound {
        return Ok(None);
    }
    if payload.content_kind != "richdoc" {
        return Ok(Some(false));
    }
    if carried_by_live_journal(conn, key, payload, origin_id)? {
        return Ok(Some(true));
    }
    if let Some(contained) =
        dohc_engine_collab::owner_outbox::publication::contains_observed_update_in(
            conn,
            key,
            &payload.path,
            &payload.lineage_claim_id,
            update,
        )
        .unwrap_or(Some(false))
    {
        return Ok(Some(contained));
    }
    let applied: bool = conn.query_row(
        "SELECT EXISTS(
           SELECT 1 FROM live_device_application_bindings b
           WHERE b.workspace_id=?1 AND b.main_version_id=?2 AND b.object_id=?3
             AND b.lineage_claim_id=?4 AND b.current_path=?5 AND (
               EXISTS(SELECT 1 FROM live_device_update_applications a
                 WHERE a.relay_database_namespace=b.relay_database_namespace AND a.workspace_id=b.workspace_id
                   AND a.main_version_id=b.main_version_id AND a.object_id=b.object_id
                   AND a.lineage_claim_id=?4 AND a.update_digest=?6 AND a.current_path=?5)
               OR EXISTS(SELECT 1 FROM live_device_bootstraps a
                 WHERE a.relay_database_namespace=b.relay_database_namespace AND a.workspace_id=b.workspace_id
                   AND a.main_version_id=b.main_version_id AND a.object_id=b.object_id
                   AND a.lineage_claim_id=?4 AND a.baseline_digest=?6)))
",
        params![key.workspace_id,key.version_id,key.object_id,payload.lineage_claim_id,payload.path,payload.update_blob_sha256],
        |row| row.get(0),
    ).map_err(SyncError::corrupt)?;
    Ok(Some(applied))
}

fn carried_by_live_journal(
    conn: &Connection,
    key: &DocKey,
    payload: &YdocUpdatePayload,
    origin_id: &str,
) -> Result<bool, SyncError> {
    if payload.is_base_state
        || !origin_id.starts_with(crate::hosted::SERVICE_HOST_ORIGIN_PREFIX)
        || crate::hosted::is_hosted(conn, &key.workspace_id)?
    {
        return Ok(false);
    }
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_owner_bindings o \
         WHERE o.workspace_id=?1 AND o.main_version_id=?2 AND o.object_id=?3 \
         AND o.lineage_claim_id=?4 AND NOT EXISTS(SELECT 1 FROM live_device_application_bindings h \
           WHERE h.relay_database_namespace=o.relay_database_namespace \
           AND h.workspace_id=o.workspace_id AND h.main_version_id=o.main_version_id \
           AND h.object_id=o.object_id AND h.lineage_claim_id=o.lineage_claim_id))",
        params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            payload.lineage_claim_id
        ],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether this replica keeps `payload`, an update that `key`'s bound
/// session never admitted, queued, holding its document until the binding
/// goes, instead of refusing it: a hosted replica does for an ordinary
/// update of the document's current lineage, whose content here would
/// otherwise miss it. A base of that lineage carries only what the lineage
/// started from.
fn keeps_unadmitted(
    conn: &Connection,
    key: &DocKey,
    payload: &YdocUpdatePayload,
) -> Result<bool, SyncError> {
    if payload.is_base_state || !crate::hosted::is_hosted(conn, &key.workspace_id)? {
        return Ok(false);
    }
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 \
         AND object_id=?3 AND lineage_claim_id=?4)",
        params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            payload.lineage_claim_id
        ],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether any update of `key`'s note waits in its queue.
fn note_queued_in(conn: &Connection, key: &DocKey) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates WHERE workspace_id=?1 \
           AND version_id=?2 AND object_id=?3)",
        params![key.workspace_id, key.version_id, key.object_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

pub(crate) fn retain_refused_ydoc_blob(
    tx: &rusqlite::Transaction<'_>,
    workspace: &str,
    origin: &str,
    sequence: i64,
    reason: &str,
    relay_seq: Option<i64>,
) -> Result<(), SyncError> {
    let changed = tx.execute(
        "INSERT OR IGNORE INTO replication_refused_ydoc_blobs
           (workspace_id,origin_id,origin_seq,update_sha256,reason,relay_seq,replication_epoch,stream_identity,counted)
         SELECT l.workspace_id,l.origin_id,l.origin_seq,COALESCE(json_extract(l.payload_json,'$.updateBlobSha256'),
           json_extract(l.payload_json,'$.lineageTransition.successor.updateBlobSha256')),?4,COALESCE(?5,q.relay_seq),
           COALESCE(q.replication_epoch,s.replication_epoch),COALESCE(q.stream_identity,s.stream_identity),
           q.lineage_claim_id IS NOT NULL
         FROM replication_log l LEFT JOIN ydoc_deferred_updates q USING (workspace_id,origin_id,origin_seq)
           LEFT JOIN sync_identity s ON s.workspace_id=l.workspace_id
         WHERE l.workspace_id=?1 AND l.origin_id=?2 AND l.origin_seq=?3
           AND l.op_kind IN ('ydoc.update','conflict.resolve')",
        params![workspace,origin,sequence,reason,relay_seq],
    ).map_err(SyncError::persist)?;
    if changed == 0 {
        let retained: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM replication_refused_ydoc_blobs WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3)",
            params![workspace,origin,sequence],|row|row.get(0),
        ).map_err(SyncError::corrupt)?;
        if !retained {
            return Err(local_corruption("refused live update coordinate is absent"));
        }
    }
    Ok(())
}

fn valid_lineage_claim_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn valid_actor_origin_id(value: Option<&str>) -> bool {
    match value {
        Some(value) => {
            !value.is_empty() && value.len() <= dohc_engine_storage::MAX_IDENTIFIER_BYTES
        }
        None => true,
    }
}

fn valid_attribution(value: Option<&dohc_engine_domain::ChangeAttribution>) -> bool {
    value.is_none_or(|attribution| attribution.validate().is_ok())
}

/// Only the relay writes a personal agent's changes, so no update names one as its agent.
fn personal_agent_actor(payload: &YdocUpdatePayload, origin_id: &str) -> bool {
    use dohc_engine_domain::chats::PERSONAL_AGENT_ID_PREFIX;
    let kind = payload.attribution.as_ref().map(|a| a.actor_kind);
    let actor = payload.actor_origin_id.as_deref().unwrap_or(origin_id);
    kind == Some(dohc_engine_domain::ChangeActorKind::Agent)
        && actor.starts_with(PERSONAL_AGENT_ID_PREFIX)
}

/// Admit a valid base only for authenticated, exact-coordinate repair.
pub(crate) fn is_exact_repairable_ydoc_base_claim(
    payload: &serde_json::Value,
    key: &DocKey,
    lineage_claim_id: &str,
) -> bool {
    let Ok(payload) = serde_json::from_value::<YdocUpdatePayload>(payload.clone()) else {
        return false;
    };
    let (classification, normalized) = classify_engine_file_path_normalized(&payload.path);
    payload.is_base_state
        && payload.version_id == key.version_id
        && payload.object_id == key.object_id
        && payload.update_blob_sha256 == lineage_claim_id
        && payload.lineage_claim_id == lineage_claim_id
        && valid_lineage_claim_id(lineage_claim_id)
        && valid_actor_origin_id(payload.actor_origin_id.as_deref())
        && valid_attribution(payload.attribution.as_ref())
        && ContentKind::parse(&payload.content_kind).is_ok()
        && classification == PathClassification::Tracked
        && normalized.as_deref() == Some(payload.path.as_str())
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct YdocLineageReplacement {
    pub winner_lineage_claim_id: String,
    pub recovered_paths: Vec<String>,
}

/// Read-only lease seam used by sync apply to avoid mutating a lineage while
/// an interactive daemon session owns it.
pub trait LeaseProbe: Send + Sync {
    fn is_live(&self, key: &DocKey) -> bool;

    /// A live session's consumed claim. Unknown bindings hold changed artifacts.
    fn bound_claim(&self, _key: &DocKey) -> Option<String> {
        None
    }
}

/// Default probe for callers that do not own an interactive session registry.
#[derive(Debug, Default, Clone, Copy)]
pub struct NoLiveLeases;

impl LeaseProbe for NoLiveLeases {
    fn is_live(&self, _key: &DocKey) -> bool {
        false
    }
}

/// Probe that reports every document live, so a pull defers instead of
/// applying. Tests use it to reach the deferred-drain path directly.
#[derive(Debug, Default, Clone, Copy)]
pub struct AlwaysLive;

impl LeaseProbe for AlwaysLive {
    fn is_live(&self, _key: &DocKey) -> bool {
        true
    }
}

impl LeaseProbe for dohc_engine_collab::LeaseRegistry {
    fn is_live(&self, key: &DocKey) -> bool {
        self.is_held(key)
    }

    fn bound_claim(&self, key: &DocKey) -> Option<String> {
        dohc_engine_collab::LeaseRegistry::bound_claim(self, key)
    }
}

/// Direct-applier diagnostic result. A deferred update needs no caller action:
/// its coordinate is durably parked with the ack and is replayed by
/// [`drain_deferred_ydoc_for_key`] on lease teardown/open or before the next
/// non-leased update.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YdocApplyResult {
    pub deferred: bool,
    pub reason: Option<&'static str>,
    /// Sync conflicts this envelope opened (the first-base-over-divergent-head
    /// branch). Counted like the moment lane so the pull pass reports it.
    pub conflicts_opened: i64,
    /// Present only when this apply changed the active immutable lineage.
    pub lineage_replacement: Option<YdocLineageReplacement>,
    /// What this apply did to bound collection records, in commit order: the
    /// envelope's own facts, then any parked updates it let drain.
    pub record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct YdocDrainResult {
    pub drained: usize,
    pub conflicts_opened: i64,
    pub refusals: Vec<crate::ReplicationRefusal>,
    pub sharing_declined: Vec<crate::SharingDeclined>,
    pub lineage_replacements: Vec<YdocLineageReplacement>,
    /// Record facts every drained update committed, in drain order: a parked
    /// update fires the same events an ordinary pull does, post-commit.
    pub record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
    /// The hold the drain persisted for a queued update that could destroy
    /// work a released chain's tail retains. The update stays queued,
    /// neither applied nor refused.
    pub released_hold: Option<crate::HostedHold>,
    /// The hold the document is left with because released tails protect an
    /// archived lineage its queued updates would change. Those updates stay
    /// queued, and the binding names that lineage and the state it keeps.
    pub archived_hold: Option<crate::HostedHold>,
    /// The drain stopped at a row whose decision waits for released-tail
    /// validation. Everything above is the committed prefix before it; that
    /// row and every later one stay queued. Once validation completes, the
    /// caller drains again and adds what that drain reports.
    pub waiting: Option<Box<dohc_engine_collab::live_update_application::PendingValidation>>,
    /// The head moment the drain's last projection keys: a base's own, or the
    /// final projection's, by its last projected row, once that committed. A
    /// drain of the same rows again keys the same one.
    pub(crate) projected_moment: Option<String>,
    /// An outside save's edit leads the queue and waits for its file change.
    pub(crate) save_waits: bool,
}

pub(crate) fn redelivered_materialization_changes(
    store: &EngineStore,
    envelope: &ReplicationEnvelope,
) -> Result<Vec<crate::MomentMaterializationChange>, SyncError> {
    if envelope.op_kind != "ydoc.update" {
        return Ok(Vec::new());
    }
    let Ok(payload) = serde_json::from_value::<YdocUpdatePayload>(envelope.payload.clone()) else {
        // A malformed coordinate can only have a durable refusal, never a
        // Y.Doc projection or recovery moment. Crash-redelivery reaches this
        // helper after that refusal was ACKed, so return an empty ledger
        // instead of wedging the pull by decoding the bad payload again.
        return Ok(Vec::new());
    };
    let Ok(key) = DocKey::new(
        &envelope.workspace_id,
        &payload.version_id,
        &payload.object_id,
    ) else {
        return Ok(Vec::new());
    };
    let change = store.read_with(|conn| {
        let current_path = conn
            .query_row(
                "SELECT path FROM path_aliases WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                params![key.workspace_id, key.version_id, key.object_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(SyncError::corrupt)?
            .unwrap_or_else(|| payload.path.clone());
        let job_id = |path: &str| {
            format!(
                "ydoc-mat_{}",
                ydoc_apply_moment_id(&key, path, &envelope.origin_id, envelope.origin_seq)
            )
        };
        let (named, current) = (job_id(&payload.path), job_id(&current_path));
        conn.query_row(
            "SELECT target_path, operation FROM materialization_jobs WHERE job_id IN (?1,?2,?3,?4) ORDER BY job_id LIMIT 1",
            params![named, format!("{named}-local"), current, format!("{current}-local")],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)
    })?;
    let mut changes = Vec::new();
    if let Some((path, operation)) = change {
        let operation = match operation.as_str() {
            "write" => "write",
            "delete" => "delete",
            _ => {
                return Err(SyncError::InvalidInput {
                    reason: "ydoc materialization operation is invalid",
                });
            }
        };
        changes.push(crate::MomentMaterializationChange {
            version_id: payload.version_id.clone(),
            path,
            operation,
            content_kind: "text",
        });
    }
    if let Some(recovery) = crate::ydoc_recovery::redelivered_change(store, envelope)?
        && !changes.iter().any(|change| change.path == recovery.path)
    {
        changes.push(recovery);
    }
    Ok(changes)
}

/// Recount the conflicts a redelivered `ydoc.update` base opened, keyed by
/// the deterministic incoming-side moment id (moment-lane parity: a crash
/// between commit and cursor advance redelivers the envelope as a skip, and
/// the caller still reports the conflict it opened).
pub(crate) fn redelivered_conflicts_opened(
    store: &EngineStore,
    envelope: &ReplicationEnvelope,
) -> Result<i64, SyncError> {
    if envelope.op_kind != "ydoc.update" {
        return Ok(0);
    }
    // Never reparse the payload here. A malformed `ydoc.update` is refused
    // and ACKED; if the process then crashes before the relay cursor
    // commits, the next pull replays that coordinate as `Skipped` and asks
    // this helper to recount. Decoding the payload again returns
    // InvalidInput and aborts the whole pull, so every retry wedges on an
    // operation already durably handled. The decision record is keyed by
    // the ENVELOPE coordinate, which needs no payload at all: read it, and
    // read its absence as zero.
    let recorded: Option<String> = store.read_with(|conn| {
        conn.query_row(
            "SELECT payload_hash FROM engine_requests \
             WHERE request_id=?1 AND kind='sync-ydoc-conflict'",
            [ydoc_conflict_decision_id(envelope)],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)
    })?;
    match recorded {
        Some(count) => count.parse::<i64>().map_err(|_| SyncError::InvalidInput {
            reason: "recorded ydoc conflict count is invalid",
        }),
        None => Ok(0),
    }
}

/// The immutable per-envelope decision id for the conflicts a base opened
/// (crash-redelivery recount). The CONFLICT row itself is mutable — a later
/// delta coalesces it and rewrites its incoming anchor — so the recount must
/// never depend on it.
fn ydoc_conflict_decision_id(envelope: &ReplicationEnvelope) -> String {
    ydoc_conflict_coordinate_id(
        &envelope.workspace_id,
        &envelope.origin_id,
        envelope.origin_seq,
    )
}

pub(crate) fn ydoc_conflict_coordinate_id(
    workspace_id: &str,
    origin_id: &str,
    origin_seq: i64,
) -> String {
    let coordinate = format!("{workspace_id}\0{origin_id}\0{origin_seq}");
    format!(
        "sync-ydoc-conflict:{}",
        dohc_engine_storage::hex_sha256(coordinate.as_bytes())
    )
}

fn record_ydoc_conflict_count(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    origin_id: &str,
    origin_seq: i64,
    recorded_at_ms: i64,
    conflicts_opened: i64,
) -> Result<(), SyncError> {
    tx.execute(
        "INSERT INTO engine_requests \
         (request_id,payload_hash,result_seq,committed_at,kind) \
         VALUES (?1,?2,?3,?4,'sync-ydoc-conflict')",
        params![
            ydoc_conflict_coordinate_id(workspace_id, origin_id, origin_seq),
            conflicts_opened.to_string(),
            origin_seq,
            recorded_at_ms,
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn apply_deferred_base(
    store: &mut EngineStore,
    key: &DocKey,
    payload: &YdocUpdatePayload,
    bytes: &[u8],
    origin_id: &str,
    origin_seq: i64,
    relay_seq: i64,
    recorded_at_ms: i64,
    faults: &dyn FaultInjector,
    search_policy: Option<&SearchPolicySnapshot>,
    recovery_leases: Option<&dyn crate::LeaseProbe>,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
    gate: impl FnOnce(&rusqlite::Transaction<'_>) -> Result<(), SyncError>,
) -> Result<Option<YdocLineageReplacement>, SyncError> {
    let incoming_base = &dohc_engine_collab::IncomingBase::new(bytes);
    let key = key.clone();
    let payload = payload.clone();
    let origin_id = origin_id.to_owned();
    let outcome = store.write_with(faults, move |tx| {
        if let Some(leases)=recovery_leases { require_recovery_closed(tx,&key,leases)?; }
        gate(tx)?;
        // The queued row keeps the replacement its first apply derived, so a
        // drain that applied it and then waited, crashed or was cancelled
        // reports it once from the drain that removes the row.
        let replacement = (|| -> Result<Option<YdocLineageReplacement>, SyncError> {
        let already_preserved: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM engine_requests WHERE request_id=?1 AND kind='sync-ydoc-conflict')",
            [ydoc_conflict_coordinate_id(&key.workspace_id, &origin_id, origin_seq)],
            |row| row.get(0),
        ).map_err(SyncError::corrupt)?;
        if already_preserved {
            return Ok(None);
        }
        if let Some(unadmitted) =
            queued_base_order_in_tx(tx, &key.workspace_id, &origin_id, origin_seq)?
        {
            order_unadmitted_base_last_in_tx(tx, &key, &unadmitted, recorded_at_ms)?;
        }
        let claim = claim_relay_base_in_tx(
            tx,
            &RelayBase {
                key: &key,
                payload: &payload,
                incoming: incoming_base,
                origin_id: &origin_id,
                origin_seq,
                relay_seq,
                recorded_at_ms,
                search_policy,
                resolver,
                claim_failed: "parked Y.Doc base could not be claimed",
                base_invalid: "parked Y.Doc base is invalid",
            },
        )?;
        // A base this drain installs is a document from elsewhere. A resumed
        // claim was installed by an earlier attempt, and one another base
        // already won installs nothing.
        if matches!(
            claim,
            RelayBaseClaim::Incomplete(_) | RelayBaseClaim::Installed { .. }
        ) {
            dohc_engine_storage::count_remote_change_in_tx(tx, &key.workspace_id)
                .map_err(SyncError::Storage)?;
        }
        match claim {
            RelayBaseClaim::Incomplete(result) => Ok(result.lineage_replacement),
            RelayBaseClaim::AlreadyWon(winner) => {
                // The replaced peer owns the complete losing projection and
                // opens its conflict. This receiver cannot know whether every
                // dependent delta has arrived. The
                // only local result to surface here is a decision this same
                // coordinate committed before a crash left its queue row.
                let recorded = crate::ydoc_recovery::recorded_recovery_in_tx(
                    tx,
                    &key,
                    &payload.path,
                    &crate::ydoc_recovery::RecoveryEnvelopeBinding {
                        content_kind: &payload.content_kind,
                        update_blob_sha256: &payload.update_blob_sha256,
                        lineage_claim_id: &payload.lineage_claim_id,
                        is_base_state: payload.is_base_state,
                    },
                    &origin_id,
                    origin_seq,
                    recorded_at_ms,
                )?;
                let Some(recorded) = recorded else {
                    return Ok(None);
                };
                let winner_lineage_claim_id = winner.lineage_claim_id.ok_or_else(|| {
                    local_corruption("parked winning Y.Doc lineage has no claim identity")
                })?;
                Ok(Some(YdocLineageReplacement {
                    winner_lineage_claim_id,
                    recovered_paths: vec![recorded.path],
                }))
            }
            // The lineage already holds this base, so its state and projection
            // are unchanged; the claim only recorded the base's relay position.
            RelayBaseClaim::Resumed => {
                clear_base_relay_candidates_in_tx(tx, &key)?;
                Ok(None)
            }
            // A conflict reports the winner even when the base replaced no
            // local history, unlike arrival.
            RelayBaseClaim::Installed {
                replacement,
                replaced,
                conflicts_opened,
                held: _,
            } => Ok((replaced || conflicts_opened.is_some()).then_some(replacement)),
        }
        })()?;
        park_lineage_replacement(tx, &key.workspace_id, &origin_id, origin_seq, replacement)
    })?;
    match outcome {
        TxnOutcome::Committed(replacement) => Ok(replacement),
        TxnOutcome::Crashed { .. } => Err(SyncError::FaultCrash),
    }
}

/// Keep the lineage replacement a queued base's apply derived on its queued
/// row, or, when this apply derived none because an earlier one committed,
/// answer the one that apply kept.
fn park_lineage_replacement(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    origin_id: &str,
    origin_seq: i64,
    replacement: Option<YdocLineageReplacement>,
) -> Result<Option<YdocLineageReplacement>, SyncError> {
    if let Some(replacement) = &replacement {
        tx.execute(
            "UPDATE ydoc_deferred_updates SET lineage_replacement_json=?4 \
             WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
            params![
                workspace_id,
                origin_id,
                origin_seq,
                serde_json::to_string(replacement).map_err(SyncError::corrupt)?
            ],
        )
        .map_err(SyncError::persist)?;
        return Ok(Some(replacement.clone()));
    }
    let parked: Option<String> = tx
        .query_row(
            "SELECT lineage_replacement_json FROM ydoc_deferred_updates \
             WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
            params![workspace_id, origin_id, origin_seq],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .flatten();
    parked
        .map(|json| {
            serde_json::from_str(&json)
                .map_err(|_| local_corruption("a parked lineage replacement is malformed"))
        })
        .transpose()
}

/// A relay base on its way into its lineage, as both the arrival of an op and
/// the drain of a queued one see it. `payload.path` is where the base lands.
struct RelayBase<'a> {
    key: &'a DocKey,
    payload: &'a YdocUpdatePayload,
    incoming: &'a dohc_engine_collab::IncomingBase<'a>,
    origin_id: &'a str,
    origin_seq: i64,
    relay_seq: i64,
    recorded_at_ms: i64,
    search_policy: Option<&'a SearchPolicySnapshot>,
    resolver: Option<&'a dohc_engine_collab::reader_resolver::ReaderResolver>,
    /// What a failed claim and invalid base bytes are called on this route.
    /// The drain retries an error unless the base is refused for its note;
    /// arrival refuses the op and acknowledges it.
    claim_failed: &'static str,
    base_invalid: &'static str,
}

/// What claiming a relay base did. Each route reports it its own way.
enum RelayBaseClaim {
    /// The lineage waited on updates that never came. The base was installed
    /// and the local edits were kept beside it.
    Incomplete(YdocApplyResult),
    /// Another base already holds the lineage. Nothing was installed.
    AlreadyWon(dohc_engine_collab::Marker),
    /// The lineage already holds this base. The claim recorded only its relay
    /// position.
    Resumed,
    /// The base now holds the lineage. `replaced` says whether it replaced
    /// local history, and `conflicts_opened` is set when both sides were kept
    /// for review instead of writing the winner's projection.
    Installed {
        replacement: YdocLineageReplacement,
        replaced: bool,
        conflicts_opened: Option<i64>,
        held: bool,
    },
}

/// Claim a relay base's lineage in the order both routes share. Local edits
/// that wait on missing updates are kept beside the base. Otherwise the losing
/// side is captured before any of its rows go, an unpublished lineage starts
/// over, the base claims the lineage, and either both sides open a conflict
/// or the winner's projection is written. Every conflict this opens is
/// recorded against the op's coordinate in the same transaction.
fn claim_relay_base_in_tx(
    tx: &rusqlite::Transaction<'_>,
    base: &RelayBase<'_>,
) -> Result<RelayBaseClaim, SyncError> {
    let &RelayBase {
        key,
        payload,
        incoming,
        origin_id,
        origin_seq,
        relay_seq,
        recorded_at_ms,
        search_policy,
        resolver,
        claim_failed,
        base_invalid,
    } = base;
    let marker_before =
        dohc_engine_collab::read_marker_in(tx, key).map_err(map_collab_hard_error)?;
    let last_settled_sha: Option<String> = tx
        .query_row(
            "SELECT COALESCE(last_settled_sha,seed_source_sha256) FROM ydoc_docs \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .flatten();
    let local_unpublished = marker_before.as_ref().is_some_and(|marker| {
        marker.lineage_claim_status == dohc_engine_collab::LineageClaimStatus::Unclaimed
            && (marker.head_update_seq > 0 || marker.head_snapshot_seq > 0)
    });
    if let Some(result) = preserve_incomplete_base_in_tx(
        tx,
        key,
        payload,
        incoming,
        relay_seq,
        origin_id,
        origin_seq,
        recorded_at_ms,
        search_policy,
        resolver,
    )? {
        record_ydoc_conflict_count(
            tx,
            &key.workspace_id,
            origin_id,
            origin_seq,
            recorded_at_ms,
            result.conflicts_opened,
        )?;
        return Ok(RelayBaseClaim::Incomplete(result));
    }
    // Never union two independent lineages. The relay winner is installed as
    // its own CRDT. A losing local projection is captured here, before any of
    // its rows are purged, and is preserved for conflict review.
    let losing = match marker_before.as_ref() {
        Some(marker)
            if local_unpublished
                || (marker.lineage_claim_status
                    == dohc_engine_collab::LineageClaimStatus::Exact
                    && marker.lineage_claim_id.as_deref()
                        != Some(payload.lineage_claim_id.as_str())) =>
        {
            let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_collab_hard_error)?;
            let projection = project_ydoc_with_store(tx, key, &doc, marker.content_kind)?;
            Some((doc, projection))
        }
        _ => None,
    };
    let losing_authors = if losing.is_some() {
        dohc_engine_collab::author_coverage::reserved_in(tx, key)
            .map_err(map_collab_hard_error)?
            .moment_json()
    } else {
        None
    };
    let unpublished_claim_id = match &losing {
        Some((doc, _)) if local_unpublished => Some(
            dohc_engine_storage::put_binary_blob(tx, &doc.encode_full_state())
                .map_err(SyncError::Storage)?,
        ),
        _ => None,
    };
    // A local-only cache has no relay identity and cannot participate in
    // arbitration. Its projection is kept above. Clear its rows so the
    // winning base starts a clean causal lineage.
    if local_unpublished {
        dohc_engine_collab::author_coverage::reset_in(tx, key, false)
            .map_err(map_collab_hard_error)?;
        tx.execute(
            "DELETE FROM ydoc_updates \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
        )
        .map_err(SyncError::persist)?;
        tx.execute(
            "DELETE FROM ydoc_snapshots \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
        )
        .map_err(SyncError::persist)?;
        // `seed_source_sha256` clears with the rows it described: the
        // winning base holds content the file does not, and the seed-only
        // settle skip must never survive a lineage replacement on the base
        // claim's snapshot insert alone.
        tx.execute(
            "UPDATE ydoc_docs SET head_update_seq=0,head_snapshot_seq=0, \
                settled_update_seq=NULL,seed_source_sha256=NULL, \
                lineage_claim_status='unclaimed',lineage_claim_id=NULL, \
                base_origin_id=NULL,base_origin_seq=NULL,base_relay_seq=NULL, \
                base_relay_confirmed_absent=0 \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
        )
        .map_err(SyncError::persist)?;
    }
    let claim = dohc_engine_collab::claim_base_at_relay_in_tx(
        tx,
        key,
        dohc_engine_collab::ContentKind::parse(&payload.content_kind)
            .map_err(map_collab_hard_error)?,
        incoming,
        &dohc_engine_collab::BaseRelayCoordinate::new(origin_id.to_owned(), origin_seq, relay_seq)
            .map_err(map_collab_hard_error)?,
        recorded_at_ms,
    )
    .map_err(|error| map_base_error(error, claim_failed))?;
    let (winner, losing_claim_id) = match claim {
        dohc_engine_collab::ClaimOutcome::AlreadyWon { winner } => {
            return Ok(RelayBaseClaim::AlreadyWon(winner));
        }
        dohc_engine_collab::ClaimOutcome::Resumed => return Ok(RelayBaseClaim::Resumed),
        dohc_engine_collab::ClaimOutcome::Replaced {
            losing_lineage_claim_id,
            winner,
        } => (winner, Some(losing_lineage_claim_id)),
        dohc_engine_collab::ClaimOutcome::Claimed { .. } => {
            let winner = dohc_engine_collab::read_marker_in(tx, key)
                .map_err(map_collab_hard_error)?
                .ok_or_else(|| local_corruption("claimed Y.Doc lineage has no marker"))?;
            (winner, unpublished_claim_id)
        }
    };
    let winner_lineage_claim_id = winner
        .lineage_claim_id
        .clone()
        .ok_or_else(|| local_corruption("winning Y.Doc lineage has no claim identity"))?;
    let incoming_doc = incoming
        .doc()
        .map_err(|error| map_base_error(error, base_invalid))?;
    let projection = project_ydoc_with_store(tx, key, incoming_doc, winner.content_kind)?;
    let (losing_doc, losing_projection) = losing
        .as_ref()
        .map(|(doc, projection)| (doc, projection))
        .unzip();
    let (conflicts_opened, recovered_paths) = preserve_base_sides_in_tx(
        tx,
        key,
        &payload.path,
        crate::ydoc_recovery::RecoveryEnvelopeBinding {
            content_kind: &payload.content_kind,
            update_blob_sha256: &payload.update_blob_sha256,
            lineage_claim_id: &payload.lineage_claim_id,
            is_base_state: payload.is_base_state,
        },
        losing_claim_id.as_deref(),
        losing_doc,
        losing_projection,
        losing_authors.as_deref(),
        last_settled_sha.as_deref(),
        &projection.content,
        origin_id,
        origin_seq,
        recorded_at_ms,
        search_policy,
        resolver,
    )?;
    let held = match conflicts_opened {
        Some(opened) => {
            record_ydoc_conflict_count(
                tx,
                &key.workspace_id,
                origin_id,
                origin_seq,
                recorded_at_ms,
                opened,
            )?;
            false
        }
        // A fresh base-only replica gets its FILE, not just CRDT rows.
        None => project_retaining_markdown_hold_in_tx(
            tx,
            key,
            &payload.path,
            incoming_doc,
            winner.content_kind,
            origin_id,
            origin_seq,
            recorded_at_ms,
            search_policy,
            resolver,
        )?,
    };
    Ok(RelayBaseClaim::Installed {
        replacement: YdocLineageReplacement {
            winner_lineage_claim_id,
            recovered_paths,
        },
        replaced: losing_claim_id.is_some(),
        conflicts_opened,
        held,
    })
}

/// Drain acked Y.Doc envelopes deferred while `key` was leased. The
/// `ydoc_deferred_updates` table records exactly which coordinates are
/// pending (written in the same transaction as their ack); the imported
/// replication log keeps the payloads. Only those rows replay — never the
/// whole history, which after compaction would re-append non-dedupable
/// updates and cost O(history) per open. Each drained coordinate's marker
/// row is removed after a successful apply/dedup. Terminal payload refusals
/// are returned as well as persisted so the triggering caller can report them.
pub fn drain_deferred_ydoc_for_key(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    faults: &dyn FaultInjector,
) -> Result<YdocDrainResult, SyncError> {
    let (drained, cleanup) =
        drain_deferred_ydoc(store, cache, key, DeferredDrainMode::All, faults, None, &[])?;
    complete_drain(store, drained, cleanup, faults)
}

/// What [`drain_released_holds`] did: the hold each document it examined is
/// left with, by object id, none once nothing its drain decided holds it,
/// what its drains refused, the head a drain that removed no row reports,
/// and the validation a drain waits for. What the others committed, and the
/// heads they wrote, are the drain reports their rows left.
#[derive(Default)]
pub(crate) struct ReleasedDrains {
    pub(crate) holds: std::collections::BTreeMap<String, Option<crate::HostedHold>>,
    pub(crate) refusals: Vec<crate::ReplicationRefusal>,
    pub(crate) changes: Vec<crate::MomentMaterializationChange>,
    pub(crate) waiting: Option<Box<dohc_engine_collab::live_update_application::PendingValidation>>,
}

/// Drain again each held hosted document of the scope that still has queued
/// application work, so a fresh decision admits what no longer needs
/// holding. A document whose queued updates of an archived lineage the
/// pass's inactive drain just held keeps that hold, from `archived`, and one
/// its drain frees has its archived lineages decided again. One a live
/// session holds, or whose drain stops before its held update, keeps the
/// hold its row records, marked stale, and its queued work waits.
/// Everything a drain applies is refused or materialized as any drain's is,
/// and the transaction that removes its rows writes their drain reports for
/// the pass. A drain that waits for validation stops the rest; the answer
/// carries that wait and the holds decided so far, and every drain's rows
/// stay queued for the next one to report.
pub(crate) fn drain_released_holds(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    workspace_id: &str,
    archived: &std::collections::BTreeMap<String, crate::HostedHold>,
    faults: &dyn FaultInjector,
    leases: &dyn LeaseProbe,
) -> Result<ReleasedDrains, SyncError> {
    let keys = store.read_with(|conn| {
        conn.prepare(&format!(
            "SELECT DISTINCT u.version_id,u.object_id FROM hosted_documents d \
             JOIN hosted_replicas h ON h.workspace_id=d.workspace_id \
               AND h.scope_generation=d.scope_generation \
             JOIN ydoc_deferred_updates u ON u.workspace_id=d.workspace_id AND u.object_id=d.object_id \
             WHERE d.workspace_id=?1 AND {} AND {} ORDER BY u.object_id,u.version_id",
            crate::hosted::held_for_drain(),
            crate::hosted::OUTSTANDING_YDOC_UPDATE
        ))
        .and_then(|mut statement| {
            statement
                .query_map(
                    [workspace_id],
                    |row| {
                        Ok(DocKey {
                            workspace_id: workspace_id.to_owned(),
                            version_id: row.get(0)?,
                            object_id: row.get(1)?,
                        })
                    },
                )?
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(SyncError::corrupt)
    })?;
    let mut result = ReleasedDrains::default();
    // A hold any version of a document leaves stands for the document.
    fn examined(
        holds: &mut std::collections::BTreeMap<String, Option<crate::HostedHold>>,
        object_id: String,
        hold: Option<crate::HostedHold>,
    ) {
        let entry = holds.entry(object_id).or_insert(None);
        if hold.is_some() {
            *entry = hold;
        }
    }
    // Each drain's rows stay queued, with what they committed, until no
    // document's drain waits: a request that never resumes, or a restart,
    // then leaves them for the next drain to report.
    let mut completed = Vec::new();
    for key in keys {
        let archived = archived.get(&key.object_id).cloned();
        if leases.is_live(&key) {
            let standing = match archived {
                Some(hold) => Some(hold),
                None => standing_released_hold(store, &key, None)?,
            };
            examined(&mut result.holds, key.object_id, standing);
            continue;
        }
        let before = drained_head(store, &key)?;
        let (mut drained, mut cleanup) = drain_deferred_ydoc(
            store,
            cache,
            &key,
            DeferredDrainMode::Batch,
            faults,
            None,
            &[],
        )?;
        if drained.waiting.is_some() {
            result.waiting = drained.waiting;
            return Ok(result);
        }
        let changes = drained_changes(store, &key, &drained, before.as_ref())?;
        let hold = match drained.released_hold.take().or(archived) {
            Some(hold) => Some(hold),
            None => standing_released_hold(store, &key, Some(&cleanup))?,
        };
        // A document this drain freed still holds for an archived lineage it
        // queues that released tails protect: the pass's inactive drain left
        // that lineage to the hold that stood then. The rows that drain
        // removes leave their reports as they go, so a later document's wait
        // loses none of them.
        let hold = match hold {
            Some(hold) => Some(hold),
            None => match drain_inactive_ydoc_updates(
                store,
                InactiveScope::Document(&key, &cleanup.consumed()),
                &cache.released_tails(store),
                &mut Vec::new(),
                DrainReporting::Durable,
                faults,
            ) {
                Ok(inactive) => {
                    result.refusals.extend(inactive.refusals);
                    inactive.holds.into_values().next()
                }
                Err(SyncError::ValidationPending(pending)) => {
                    result.waiting = Some(pending);
                    return Ok(result);
                }
                Err(error) => return Err(error),
            },
        };
        examined(&mut result.holds, key.object_id, hold);
        // A drain that removes no row reports only a head an earlier attempt
        // wrote, which its pending projection keeps.
        if cleanup.consumed().is_empty() {
            result.changes.extend(changes);
        } else {
            cleanup.report_durably(crate::drain_report::DrainExtras {
                conflicts_opened: drained.conflicts_opened,
                sharing_declined: std::mem::take(&mut drained.sharing_declined),
                changes,
                ..Default::default()
            });
        }
        completed.push((drained.refusals, cleanup));
    }
    for (refusals, cleanup) in completed {
        result.refusals.extend(refusals);
        result.refusals.extend(complete_deferred_ydoc_drain_cleanup(
            store, cleanup, faults,
        )?);
    }
    Ok(result)
}

/// The released hold `key`'s document is left with when a drain decided
/// nothing that holds it: the one its row records, while the queued update
/// that hold names still stands because the drain stopped before it or a
/// session keeps it, and `cleanup`, the drain's, does not remove it. Nothing
/// derived its binding again, so it claims no currency; the first drain that
/// decides that update refreshes it.
pub(crate) fn standing_released_hold(
    store: &EngineStore,
    key: &DocKey,
    cleanup: Option<&YdocDrainCleanup>,
) -> Result<Option<crate::HostedHold>, SyncError> {
    let consumed = cleanup.map_or_else(Vec::new, YdocDrainCleanup::consumed);
    Ok(store
        .read_with(|conn| {
            crate::hosted::queued_released_hold_besides(
                conn,
                &key.workspace_id,
                &key.object_id,
                &consumed,
            )
        })?
        .map(crate::HostedHold::stale))
}

/// The files a drain of `key` that did not wait changed: each side of a
/// lineage it replaced, at its recovered path, and the head it moved from
/// `before`, as [`drained_head`] read it before the drain.
pub(crate) fn drained_changes(
    store: &EngineStore,
    key: &DocKey,
    drained: &YdocDrainResult,
    before: Option<&(String, String)>,
) -> Result<Vec<crate::MomentMaterializationChange>, SyncError> {
    let mut changes = Vec::new();
    for replacement in &drained.lineage_replacements {
        for path in &replacement.recovered_paths {
            changes.push(crate::MomentMaterializationChange {
                version_id: key.version_id.clone(),
                path: path.clone(),
                operation: "write",
                content_kind: "text",
            });
        }
    }
    changes.extend(drained_head_change(
        store,
        key,
        before,
        drained.projected_moment.as_deref(),
    )?);
    Ok(changes)
}

/// `key`'s head, as its path and moment.
pub(crate) fn drained_head(
    store: &EngineStore,
    key: &DocKey,
) -> Result<Option<(String, String)>, SyncError> {
    store.read_with(|conn| {
        conn.query_row(
            "SELECT path,latest_moment_id FROM snapshots \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)
    })
}

/// A write of `key`'s head once a drain moved it from `before`, or once its
/// head is `projected`, the moment the drain's own projection keys: an
/// earlier attempt of the drain may have committed it and then waited while
/// its file was written. Or while the projection that wrote it still waits
/// to be written to its file.
fn drained_head_change(
    store: &EngineStore,
    key: &DocKey,
    before: Option<&(String, String)>,
    projected: Option<&str>,
) -> Result<Option<crate::MomentMaterializationChange>, SyncError> {
    let Some((path, moment)) = drained_head(store, key)? else {
        return Ok(None);
    };
    let changed = before.is_none_or(|(_, before)| *before != moment)
        || projected == Some(moment.as_str())
        || store.read_with(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM materialization_jobs WHERE workspace_id=?1 \
                 AND job_id='ydoc-mat_' || ?2 AND status='pending')",
                params![key.workspace_id, moment],
                |row| row.get::<_, bool>(0),
            )
            .map_err(SyncError::corrupt)
        })?;
    Ok(changed.then(|| crate::MomentMaterializationChange {
        version_id: key.version_id.clone(),
        path,
        operation: "write",
        content_kind: "text",
    }))
}

/// The drain before an envelope of `key` applies. One that waits for
/// validation answers [`SyncError::ValidationPending`]; the envelope's retry
/// drains again and reports what this one committed. In a pass, `batch`,
/// the rows it removes leave their drain reports instead, so a later op's
/// wait, an abandoned pass or a restart loses none of what they committed.
fn drain_deferred_ydoc_in_batch(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    faults: &dyn FaultInjector,
    batch: bool,
    pulled: &[ReplicationEnvelope],
) -> Result<YdocDrainResult, SyncError> {
    let (mode, before) = if batch {
        (DeferredDrainMode::Batch, drained_head(store, key)?)
    } else {
        (DeferredDrainMode::All, None)
    };
    let (mut drained, mut cleanup) =
        drain_deferred_ydoc(store, cache, key, mode, faults, None, pulled)?;
    // Nothing else reports the files this drain changed: the pass reports
    // only the envelope's own, and the queued base's row keeps its
    // replacement only until the cleanup removes it.
    if batch && drained.waiting.is_none() && !cleanup.consumed().is_empty() {
        cleanup.report_durably(crate::drain_report::DrainExtras {
            conflicts_opened: std::mem::take(&mut drained.conflicts_opened),
            sharing_declined: std::mem::take(&mut drained.sharing_declined),
            changes: drained_changes(store, key, &drained, before.as_ref())?,
            ..Default::default()
        });
        drained.record_facts.clear();
    }
    let mut drained = complete_drain(store, drained, cleanup, faults)?;
    match drained.waiting.take() {
        Some(pending) => Err(SyncError::ValidationPending(pending)),
        None => Ok(drained),
    }
}

fn inactive_lineage_exists(
    conn: &Connection,
    key: &DocKey,
    claim: &str,
) -> Result<bool, SyncError> {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM ydoc_inactive_lineages WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4)",
        params![key.workspace_id,key.version_id,key.object_id,claim], |row| row.get(0)).map_err(SyncError::corrupt)
}

/// [`drain_deferred_ydoc_for_key`], holding the final queue-row cleanup for
/// the caller. The drained coordinates — and the record facts persisted on
/// them — stay queued until the caller runs the returned [`YdocDrainCleanup`]
/// through [`complete_deferred_ydoc_drain_cleanup`]. A caller that fails
/// between the drain and the cleanup leaves the rows in place, exactly like a
/// crash before the cleanup transaction: the retry re-drains content-deduped
/// and reads the facts back.
///
/// The pending projection refusal, if any, travels in the cleanup rather
/// than in the result's `refusals`: it is persisted when the cleanup runs,
/// so a caller reading `refusals` here sees one fewer refusal than the
/// immediate drain would report.
pub fn drain_deferred_ydoc_for_key_holding_cleanup(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    faults: &dyn FaultInjector,
) -> Result<(YdocDrainResult, YdocDrainCleanup), SyncError> {
    drain_deferred_ydoc(store, cache, key, DeferredDrainMode::All, faults, None, &[])
}

/// Run the cleanup an immediate drain owes and surface its projection refusal
/// with the drain's own refusals. A drain that waits for validation leaves
/// its committed prefix queued and answers only the wait: the next drain
/// dedupes those rows, reads their record facts back, and reports them once.
fn complete_drain(
    store: &mut EngineStore,
    mut drained: YdocDrainResult,
    cleanup: YdocDrainCleanup,
    faults: &dyn FaultInjector,
) -> Result<YdocDrainResult, SyncError> {
    if drained.waiting.is_some() {
        return Ok(YdocDrainResult {
            waiting: drained.waiting,
            ..YdocDrainResult::default()
        });
    }
    let projection_refusal = complete_deferred_ydoc_drain_cleanup(store, cleanup, faults)?;
    drained.refusals.extend(projection_refusal);
    Ok(drained)
}

/// The final queue-row cleanup a held-cleanup drain still owes: persist the
/// pending projection refusal, then delete the drained rows. Runs the same
/// transaction the immediate drain would have run last. Returns the persisted refusal.
pub fn complete_deferred_ydoc_drain_cleanup(
    store: &mut EngineStore,
    cleanup: YdocDrainCleanup,
    faults: &dyn FaultInjector,
) -> Result<Option<crate::ReplicationRefusal>, SyncError> {
    complete_drain_cleanup(store, cleanup, faults, None)
}

fn complete_drain_cleanup(
    store: &mut EngineStore,
    cleanup: YdocDrainCleanup,
    faults: &dyn FaultInjector,
    recovery: Option<(&DocKey, &dyn crate::LeaseProbe)>,
) -> Result<Option<crate::ReplicationRefusal>, SyncError> {
    if cleanup.coordinates.is_empty()
        && cleanup.off_head_refusals.is_empty()
        && cleanup.live_refusals.is_empty()
        && !cleanup.unadmitted
        && cleanup.projection_refusal.is_none()
        && recovery.is_none()
    {
        return Ok(None);
    }
    let cleared = store.write_with(faults, |tx| {
        if let Some((key, leases)) = recovery {
            require_recovery_closed(tx, key, leases)?;
        }
        for refusal in cleanup
            .projection_refusal
            .iter()
            .chain(&cleanup.applied_refusals)
            .chain(&cleanup.off_head_refusals)
            .chain(&cleanup.live_refusals)
        {
            persist_ydoc_refusal(tx, refusal)?;
        }
        for refusal in &cleanup.live_refusals {
            retain_refused_ydoc_blob(tx, &refusal.workspace_id, &refusal.origin_id, refusal.origin_seq, refusal.reason.message(), None)?;
        }
        if cleanup.unadmitted {
            crate::hosted::hold_unadmitted_in_tx(tx, &cleanup.key.workspace_id, &cleanup.key.object_id)?;
        }
        let consumed = cleanup.consumed();
        let workspace_id = &cleanup.key.workspace_id;
        if let Some(extras) = &cleanup.report {
            crate::drain_report::record_in_tx(tx, workspace_id, &consumed, extras)?;
        }
        let removed = !consumed.is_empty();
        if let Some((key, lineage)) = &cleanup.projected
            && !cleanup.applied_refusals.is_empty()
        {
            crate::refusal_notices::clear_lineage_in_tx(
                tx,
                &key.workspace_id,
                &key.version_id,
                &key.object_id,
                lineage,
            )?;
        }
        for (origin_id, origin_seq) in consumed {
            tx.execute(
                "DELETE FROM ydoc_deferred_updates \
                 WHERE workspace_id = ?1 AND origin_id = ?2 AND origin_seq = ?3",
                params![workspace_id, origin_id, origin_seq],
            )
            .map_err(SyncError::persist)?;
        }
        // A pending artifact the document settled while these rows stood
        // clears once they go.
        if removed {
            crate::moment_apply::open_artifacts::clear_settled_mark_in_tx(tx, &cleanup.key)?;
        }
        if removed
            && let Some(moment) = &cleanup.owner_save
            && dohc_engine_collab::owner_outbox::release::owner_saves_publish_in(tx, &cleanup.key)
                .map_err(map_owner_retirement_error)?
            && crate::workspace_journals_file_moments_in_tx(tx, &cleanup.key.workspace_id)?
        {
            crate::enrolment::journal_owner_save_in_tx(tx, &cleanup.key, moment)?;
        }
        // Recovery a released hold stopped did not fail.
        if let Some((key, _)) = recovery {
            let (waiting, path): (bool, Option<String>) = tx.query_row("SELECT settle_prior_update_seq IS NOT NULL,path FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",params![key.workspace_id,key.version_id,key.object_id],|row|Ok((row.get(0)?,row.get(1)?))).map_err(SyncError::corrupt)?;
            if !waiting {
                crate::moment_apply::open_artifacts::clear_settled_mark_in_tx(tx,key)?;
                crate::moment_apply::open_artifacts::remember_attempt_in_tx(tx,key,false)?;
                let pending_artifact: bool = !cleanup.released_hold && tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM ydoc_pending_artifacts WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
                    params![key.workspace_id,key.version_id,key.object_id], |row|row.get(0),
                ).map_err(SyncError::corrupt)?;
                if pending_artifact {
                    // Its file is written, or still to be, even while
                    // unrelated rows stay queued and keep its mark.
                    let owed: bool = tx.query_row(
                        "SELECT NOT EXISTS(SELECT 1 FROM materialization_jobs WHERE workspace_id=?1 AND target_path=?2 AND status='pending') \
                         AND NOT EXISTS(SELECT 1 FROM ydoc_docs d JOIN snapshots s ON s.workspace_id=d.workspace_id \
                           AND s.version_id=d.version_id AND s.object_id=d.object_id AND s.blob_sha256=d.last_settled_sha \
                           WHERE d.workspace_id=?1 AND d.version_id=?3 AND d.object_id=?4 AND d.settled_update_seq=d.head_update_seq)",
                        params![key.workspace_id,path,key.version_id,key.object_id], |row|row.get(0),
                    ).map_err(SyncError::corrupt)?;
                    if owed {
                        crate::moment_apply::open_artifacts::record_recovery_failure_in_tx(tx,key)?;
                    }
                }
            }
        }
        Ok::<_, SyncError>(())
    })?;
    if matches!(cleared, TxnOutcome::Crashed { .. }) {
        return Err(SyncError::FaultCrash);
    }
    Ok(cleanup.projection_refusal)
}

/// Drain only deferred coordinates that belong to the lineage an open editor
/// is bound to. The first row for another claim is an arbitration boundary:
/// it and every later row remain queued until the session is removed and the
/// ordinary full drain can replace the lineage. This prevents settle/resync
/// from changing the durable generation underneath a still-live editor.
/// Native live bindings classify old coordinates without replacing the lineage.
pub fn drain_deferred_ydoc_for_live_session(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    expected_lineage_claim_id: Option<&str>,
    faults: &dyn FaultInjector,
) -> Result<YdocDrainResult, SyncError> {
    let observed = dohc_engine_collab::read_marker(store, key)
        .map_err(map_collab_hard_error)?
        .and_then(|marker| marker.lineage_claim_id);
    if observed.as_deref() != expected_lineage_claim_id {
        return Err(SyncError::RetryableState {
            reason: "live Y.Doc session lineage changed before deferred drain",
        });
    }
    let (drained, cleanup) = drain_deferred_ydoc(
        store,
        cache,
        key,
        DeferredDrainMode::Live(expected_lineage_claim_id),
        faults,
        None,
        &[],
    )?;
    complete_drain(store, drained, cleanup, faults)
}

/// The drain of `key` once its session ended unpublished, holding its
/// cleanup for [`complete_ended_session_cleanup`]. One that waits for
/// validation leaves its rows queued and owes no cleanup.
pub(crate) fn drain_ended_session_holding_cleanup(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    leases: &dyn crate::LeaseProbe,
    faults: &dyn FaultInjector,
) -> Result<(YdocDrainResult, YdocDrainCleanup), SyncError> {
    let checked = store.write_with(faults, |tx| {
        require_recovery_closed(tx, key, leases)?;
        let now_ms: i64 = tx.query_row("SELECT updated_at_ms FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",params![key.workspace_id,key.version_id,key.object_id],|row|row.get(0)).map_err(SyncError::corrupt)?;
        dohc_engine_collab::author_coverage::reconcile_in(tx,key,now_ms).map_err(map_collab_hard_error)?;
        Ok::<_,SyncError>(())
    })?;
    if matches!(checked, TxnOutcome::Crashed { .. }) {
        return Err(SyncError::FaultCrash);
    }
    drain_deferred_ydoc(
        store,
        cache,
        key,
        DeferredDrainMode::All,
        faults,
        Some(leases),
        &[],
    )
}

/// The cleanup [`drain_ended_session_holding_cleanup`] held for `key`, run
/// with the recovery's own bookkeeping, and the projection refusal it
/// persisted. Recovery that waits runs none, so it remembers no attempt and
/// runs again.
pub(crate) fn complete_ended_session_cleanup(
    store: &mut EngineStore,
    key: &DocKey,
    leases: &dyn crate::LeaseProbe,
    cleanup: YdocDrainCleanup,
    faults: &dyn FaultInjector,
) -> Result<Option<crate::ReplicationRefusal>, SyncError> {
    complete_drain_cleanup(store, cleanup, faults, Some((key, leases)))
}

fn owner_edits_unsettled_in(conn: &Connection, key: &DocKey) -> Result<bool, SyncError> {
    conn.query_row("SELECT last_local_update_seq>COALESCE(settled_update_seq,0) FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        params![key.workspace_id,key.version_id,key.object_id],|row|row.get(0)).map_err(SyncError::corrupt)
}

fn require_recovery_closed(
    conn: &Connection,
    key: &DocKey,
    leases: &dyn crate::LeaseProbe,
) -> Result<(), SyncError> {
    if leases.is_live(key) {
        return Err(SyncError::LiveDocumentBindingActive);
    }
    if owner_edits_unsettled_in(conn, key)? {
        return Err(SyncError::RetryableState {
            reason: "local-document-unsettled",
        });
    }
    dohc_engine_collab::live_update_application::require_restore_open(conn, key)
        .map_err(map_collab_hard_error)
}

/// Whether [`drain_deferred_ydoc_for_live_session`] would drain anything into
/// an open editor bound to `lineage_claim_id`: the replicated lineage is still
/// the one the editor opened, and the first deferred coordinate in relay order
/// belongs to it. A queue that starts with another claim waits for the session
/// to end, so it answers false.
pub fn live_session_has_drainable_deferred_ydoc(
    store: &EngineStore,
    key: &DocKey,
    lineage_claim_id: &str,
) -> Result<bool, SyncError> {
    let marker = dohc_engine_collab::read_marker(store, key).map_err(map_collab_hard_error)?;
    if !marker.is_some_and(|marker| {
        marker.regime == dohc_engine_collab::Regime::Replicated
            && marker.lineage_claim_id.as_deref() == Some(lineage_claim_id)
    }) {
        return Ok(false);
    }
    let first: Option<Option<String>> = store.read_with(|conn| {
        conn.query_row(
            "SELECT deferred.lineage_claim_id \
             FROM ydoc_deferred_updates AS deferred \
             JOIN replication_log AS log \
               ON log.workspace_id = deferred.workspace_id \
              AND log.origin_id = deferred.origin_id \
              AND log.origin_seq = deferred.origin_seq \
             WHERE deferred.workspace_id = ?1 AND deferred.version_id = ?2 \
               AND deferred.object_id = ?3 AND log.op_kind = 'ydoc.update' \
             ORDER BY deferred.relay_seq,log.origin_id,log.origin_seq \
             LIMIT 1",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)
    })?;
    if first.flatten().as_deref() != Some(lineage_claim_id) {
        return Ok(false);
    }
    // An outside save that cannot join what the editor shows waits too.
    first_saved_edit_joins(store, key)
}

/// One queued update a drain replays: its coordinate, relay position (none
/// on a local or legacy row that recorded none), recording time, lineage,
/// payload and the feed it recorded.
type DeferredRow = (
    String,
    i64,
    Option<i64>,
    i64,
    String,
    YdocUpdatePayload,
    DeferredFeed,
);

#[derive(Clone, Copy)]
enum DeferredDrainMode<'a> {
    All,
    Batch,
    Live(Option<&'a str>),
}

/// The queue-row cleanup a drain still owes. See
/// [`drain_deferred_ydoc_for_key_holding_cleanup`].
#[derive(Debug)]
pub struct YdocDrainCleanup {
    key: DocKey,
    coordinates: Vec<(String, i64)>,
    projection_refusal: Option<crate::ReplicationRefusal>,
    /// Refusals of rows whose bytes this drain or an earlier one applied
    /// first. Each persists as its row leaves, so until then the row keeps
    /// its facts.
    applied_refusals: Vec<crate::ReplicationRefusal>,
    /// Refusals of rows of another lineage than the head's that its archive
    /// would not take. Each persists as its row leaves.
    off_head_refusals: Vec<crate::ReplicationRefusal>,
    /// Refusals of rows a device's live session never admitted. Each
    /// persists and keeps its blob as its row leaves, so until then the row
    /// keeps the facts an earlier attempt parked on it.
    live_refusals: Vec<crate::ReplicationRefusal>,
    /// The drain stopped at a row [`keeps_unadmitted`] keeps queued, which
    /// holds its document.
    unadmitted: bool,
    /// What the rows it removes owe a pass that reports durably, with the
    /// drain's own report; `None` for a caller that reports the drain itself.
    report: Option<crate::drain_report::DrainExtras>,
    /// The document and lineage the drain's final projection wrote, which
    /// clears the lineage's notices that projection settles, as it would
    /// have for refusals persisted before it.
    projected: Option<(DocKey, String)>,
    /// The drain kept a row queued for released retained work.
    released_hold: bool,
    owner_save: Option<String>,
}

impl YdocDrainCleanup {
    /// Every queued row the cleanup removes: those the drain applied or
    /// classified, then those it refused.
    pub(crate) fn consumed(&self) -> Vec<(String, i64)> {
        let refused = self
            .off_head_refusals
            .iter()
            .chain(&self.live_refusals)
            .map(|refusal| (refusal.origin_id.clone(), refusal.origin_seq));
        self.coordinates.iter().cloned().chain(refused).collect()
    }

    /// Have the cleanup write what its rows owe, with `extras`, the drain's
    /// own report, and the refusals it persists, for a pass to claim.
    pub(crate) fn report_durably(&mut self, mut extras: crate::drain_report::DrainExtras) {
        extras.refusals.extend(
            self.projection_refusal
                .iter()
                .chain(&self.applied_refusals)
                .chain(&self.off_head_refusals)
                .chain(&self.live_refusals)
                .cloned(),
        );
        self.report = Some(extras);
    }
}

/// The gate a drain runs in the transaction that would apply `row` to the
/// head's `lineage`: the binding and whether the head waits for
/// dependencies when the row must stay queued, none when it applies. A row
/// that applies while earlier ones stay held for `held` changes the head
/// that hold names, so the same transaction marks its binding stale.
#[allow(clippy::too_many_arguments)]
fn drain_gate(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    lineage: &str,
    row: &DeferredRow,
    tails: &ReleasedTails,
    incoming: Incoming<'_>,
    held: Option<&crate::HostedHold>,
) -> Result<Option<(Box<ReleasedLineageBinding>, bool)>, SyncError> {
    let (origin_id, origin_seq, relay_seq, _, _, _, feed) = row;
    let decision = drain_decision(
        tx,
        key,
        lineage,
        feed,
        origin_id,
        *origin_seq,
        *relay_seq,
        tails,
        incoming,
    )?;
    if let ReleasedDecision::Held {
        binding,
        head_pending,
    } = decision
    {
        return Ok(Some((binding, head_pending)));
    }
    if let Some(crate::HostedHold::ReleasedLineageUnsettled {
        binding,
        continuation,
        ..
    }) = held
    {
        crate::hosted::hold_released_in_tx(tx, binding, *continuation, true)?;
    }
    Ok(None)
}

/// Keep `row`, which a drain's gate held with `binding`, queued: the
/// earliest such row names the document's hold. A head with no pending
/// dependencies freezes, so nothing after the row applies; one that waits
/// for dependencies lets later rows the gate admits apply. Answers whether
/// the drain stops.
fn hold_drained_row(
    store: &mut EngineStore,
    faults: &dyn FaultInjector,
    held_rows: &mut Vec<DeferredRow>,
    released_hold: &mut Option<crate::HostedHold>,
    row: DeferredRow,
    binding: Box<ReleasedLineageBinding>,
    head_pending: bool,
) -> Result<bool, SyncError> {
    let continuation = if head_pending {
        crate::ReleasedHoldContinuation::DependencyDrain
    } else {
        crate::ReleasedHoldContinuation::Frozen
    };
    // Only a stored hold names the document's hold, so only one queues what
    // arrives behind it. A row no hosted document records stays queued for
    // the next drain to decide again.
    if held_rows.is_empty() {
        let hold = crate::HostedHold::ReleasedLineageUnsettled {
            binding,
            continuation,
            binding_stale: false,
        };
        if persist_released_hold(store, &hold, faults)? {
            *released_hold = Some(hold);
        }
    }
    held_rows.push(row);
    Ok(continuation == crate::ReleasedHoldContinuation::Frozen)
}

/// Bring the rows a drain held back to the front of its queue once a row
/// applied past them: the head they were decided against changed, so each
/// is decided again, and the earliest still held names a fresh binding.
fn requeue_held(
    queue: &mut std::collections::VecDeque<DeferredRow>,
    held_rows: &mut Vec<DeferredRow>,
    released_hold: &mut Option<crate::HostedHold>,
) {
    for row in held_rows.drain(..).rev() {
        queue.push_front(row);
        *released_hold = None;
    }
}

/// `row`, an update of a lineage that is not the head's, and each later
/// update of that lineage before the queue's next base, taken out of
/// `queue`. An archive keeps its own state, so their order against the
/// head's rows does not matter; a base can move lineages, so none passes one.
fn take_lineage_rows(
    row: DeferredRow,
    queue: &mut std::collections::VecDeque<DeferredRow>,
) -> Vec<DeferredRow> {
    let base = queue
        .iter()
        .position(|later| later.5.is_base_state)
        .unwrap_or(queue.len());
    let mut after = queue.split_off(base);
    let rows = take_claim_rows(row, queue);
    queue.append(&mut after);
    rows
}

fn take_claim_rows(
    row: DeferredRow,
    queue: &mut std::collections::VecDeque<DeferredRow>,
) -> Vec<DeferredRow> {
    let (same, other): (Vec<_>, Vec<_>) = std::mem::take(queue)
        .into_iter()
        .partition(|later| later.4 == row.4);
    queue.extend(other);
    let mut rows = vec![row];
    rows.extend(same);
    rows
}

fn drain_deferred_ydoc(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    mode: DeferredDrainMode<'_>,
    faults: &dyn FaultInjector,
    recovery_leases: Option<&dyn crate::LeaseProbe>,
    pulled: &[ReplicationEnvelope],
) -> Result<(YdocDrainResult, YdocDrainCleanup), SyncError> {
    let tails = cache.released_tails(store);
    let idle = || {
        (
            YdocDrainResult::default(),
            YdocDrainCleanup {
                key: key.clone(),
                coordinates: Vec::new(),
                projection_refusal: None,
                applied_refusals: Vec::new(),
                off_head_refusals: Vec::new(),
                live_refusals: Vec::new(),
                unadmitted: false,
                report: None,
                projected: None,
                released_hold: false,
                owner_save: None,
            },
        )
    };
    let pending: Vec<DeferredRow> =
        store.read_with(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT log.origin_id,log.origin_seq,deferred.relay_seq,log.recorded_at_ms,
                        deferred.lineage_claim_id,log.payload_json,deferred.ingress_kind,
                        deferred.relay_namespace,deferred.replication_epoch,deferred.stream_identity \
                 FROM ydoc_deferred_updates AS deferred \
                 JOIN replication_log AS log \
                   ON log.workspace_id = deferred.workspace_id \
                  AND log.origin_id = deferred.origin_id \
                  AND log.origin_seq = deferred.origin_seq \
                 WHERE deferred.workspace_id = ?1 AND deferred.version_id = ?2 \
                   AND deferred.object_id = ?3 AND log.op_kind = 'ydoc.update' \
                 ORDER BY deferred.relay_seq,log.origin_id,log.origin_seq",
                )
                .map_err(SyncError::corrupt)?;
            let rows = stmt
                .query_map(
                    params![key.workspace_id, key.version_id, key.object_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, Option<i64>>(2)?,
                            row.get::<_, i64>(3)?,
                            row.get::<_, String>(4)?,
                            row.get::<_, String>(5)?,
                            DeferredFeed {
                                ingress_kind: row.get(6)?,
                                relay_namespace: row.get(7)?,
                                replication_epoch: row.get(8)?,
                                stream_identity: row.get(9)?,
                            },
                        ))
                    },
                )
                .map_err(SyncError::corrupt)?;
            let mut pending = Vec::new();
            for row in rows {
                let (
                    origin_id,
                    origin_seq,
                    relay_seq,
                    recorded_at_ms,
                    lineage_claim_id,
                    payload_json,
                    feed,
                ) = row.map_err(SyncError::corrupt)?;
                let payload = serde_json::from_str::<YdocUpdatePayload>(&payload_json)
                    .map_err(|_| local_corruption("parked ydoc.update payload is malformed"))?;
                if lineage_claim_id != payload.lineage_claim_id
                    || !valid_lineage_claim_id(&lineage_claim_id)
                    || !valid_actor_origin_id(payload.actor_origin_id.as_deref())
                    || !valid_attribution(payload.attribution.as_ref())
                {
                    return Err(local_corruption(
                        "parked ydoc.update lineage identity does not match its payload",
                    ));
                }
                pending.push((
                    origin_id,
                    origin_seq,
                    relay_seq,
                    recorded_at_ms,
                    lineage_claim_id,
                    payload,
                    feed,
                ));
            }
            Ok::<_, SyncError>(pending)
        })?;
    if pending.is_empty() {
        return Ok(idle());
    }
    let unresolved: bool = store.read_with(|conn| {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 \
             AND object_id=?3 AND settle_prior_update_seq IS NOT NULL)",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)
    })?;
    let materialization_pending = if unresolved {
        let reconciled = store.write_with(faults, |tx| {
            if let Some(leases) = recovery_leases {
                require_recovery_closed(tx, key, leases)?;
            }
            dohc_engine_collab::author_coverage::reconcile_in(tx, key, pending[0].3)
                .map_err(map_collab_hard_error)
        })?;
        match reconciled {
            TxnOutcome::Committed(resolved) => !resolved,
            TxnOutcome::Crashed { .. } => return Err(SyncError::FaultCrash),
        }
    } else {
        false
    };
    if materialization_pending {
        // Return to the caller so settlement can replay the pending job.
        // Keep every queued coordinate until its projection can commit.
        return Ok(idle());
    }
    let search_policy = search_policy_for_store(store);
    let mut applied = 0usize;
    let mut refusals = Vec::new();
    let mut sharing_declined = Vec::new();
    let mut last_payload: Option<YdocUpdatePayload> = None;
    let mut payload_recorded_at = 0_i64;
    let mut drained_coordinates: Vec<(String, i64)> = Vec::new();
    let mut last_coordinate: Option<(String, i64)> = None;
    let mut projection_coordinates = Vec::new();
    let mut projection_authors = dohc_engine_collab::author_coverage::Authors::default();
    let mut lineage_replacements = Vec::new();
    let mut conflicts_opened = 0;
    let mut record_facts = Vec::new();
    let mut projection_refusal = None;
    let mut applied_refusals = Vec::new();
    let mut off_head_refusals = Vec::new();
    let mut live_refusals = Vec::new();
    let mut unadmitted = false;
    let mut projected_lineage = None;
    let mut projected_moment = None;
    let mut owner_save = None;
    // Rows held for released retained work while the head waits for
    // dependencies, earliest first. Each stays queued, and each row applied
    // past them brings them back to be decided against the new head.
    let mut held_rows: Vec<DeferredRow> = Vec::new();
    let mut released_hold = None;
    let mut archived_hold = None;
    // Whether released tails keep an archived lineage's rows queued.
    let mut archived_held = false;
    let mut waiting = None;
    let mut save_waits = false;
    let mut queue: std::collections::VecDeque<DeferredRow> = pending.into();
    while let Some(row) = queue.pop_front() {
        let (origin_id, origin_seq, relay_seq, recorded_at_ms, lineage_claim_id, mut payload, _) =
            row.clone();
        let named_path = payload.path.clone();
        payload.path = store.read_with(|conn| renamed_ydoc_path_in_tx(conn, key, &named_path))?;
        if let Some(leases) = recovery_leases {
            store.read_with(|conn| require_recovery_closed(conn, key, leases))?;
        }
        if !payload.is_base_state
            && !matches!(mode, DeferredDrainMode::Live(_))
            && store.read_with(|conn| inactive_lineage_exists(conn, key, &lineage_claim_id))?
        {
            // A batch drain leaves archived lineages to its pass's inactive
            // drain. Any other takes this lineage's queued updates together.
            if matches!(mode, DeferredDrainMode::All) {
                let rows = take_lineage_rows(row, &mut queue);
                match drain_off_head_rows(
                    store,
                    key,
                    &rows,
                    &tails,
                    search_policy.as_ref(),
                    faults,
                    recovery_leases,
                    &drained_coordinates,
                ) {
                    Ok(off_head) => {
                        drained_coordinates.extend(off_head.drained);
                        refusals.extend(off_head.refused.iter().cloned());
                        off_head_refusals.extend(off_head.refused);
                        record_facts.extend(off_head.record_facts);
                        archived_held |= off_head.held;
                        archived_hold = archived_hold.or(off_head.hold);
                    }
                    Err(SyncError::ValidationPending(pending)) => {
                        waiting = Some(pending);
                        break;
                    }
                    Err(error) => return Err(error),
                }
            }
            continue;
        }
        let bytes = store
            .get_binary_blob(&payload.update_blob_sha256)?
            .ok_or(SyncError::BlobInvalid)?;
        let live_classification = store.read_with(|conn| {
            live_ordinary_classification(conn, key, &payload, &origin_id, &bytes)
        })?;
        if let DeferredDrainMode::Live(expected_claim_id) = mode
            && Some(lineage_claim_id.as_str()) != expected_claim_id
            && live_classification.is_none()
        {
            break;
        }
        if dohc_engine_storage::hex_sha256(&bytes) != payload.update_blob_sha256 {
            return Err(SyncError::BlobInvalid);
        }
        if let Some(echo) = live_classification {
            let parked = parked_refusal(store, key, &origin_id, origin_seq)?;
            // What follows it stays queued too.
            if !echo
                && parked.is_none()
                && store.read_with(|conn| keeps_unadmitted(conn, key, &payload))?
            {
                // An owner device's edit that nothing queued ahead of it
                // joins the note's owner queue, leaving its row in the
                // same transaction, as it would have on arrival.
                if held_rows.is_empty()
                    && read_parked_record_facts(store, key, &origin_id, origin_seq)?.is_none()
                {
                    let preparations = cache.retirement_preparations();
                    cache.remove(key);
                    let queued = store.write_with(faults, |tx| {
                        if let Some(leases) = recovery_leases {
                            require_recovery_closed(tx, key, leases)?;
                        }
                        if !queue_device_update_in_tx(
                            tx,
                            key,
                            &payload,
                            &bytes,
                            &origin_id,
                            origin_seq,
                            recorded_at_ms,
                            &preparations,
                        )? {
                            return Ok(false);
                        }
                        tx.execute(
                            "DELETE FROM ydoc_deferred_updates \
                                 WHERE workspace_id = ?1 AND origin_id = ?2 AND origin_seq = ?3",
                            params![key.workspace_id, origin_id, origin_seq],
                        )
                        .map_err(SyncError::persist)?;
                        Ok::<_, SyncError>(true)
                    })?;
                    match queued {
                        TxnOutcome::Committed(true) => continue,
                        TxnOutcome::Committed(false) => {}
                        TxnOutcome::Crashed { .. } => return Err(SyncError::FaultCrash),
                    }
                }
                unadmitted = true;
                break;
            }
            record_facts.extend(read_parked_record_facts(
                store, key, &origin_id, origin_seq,
            )?);
            // A refused row leaves with the cleanup, as an applied one does,
            // so a drain that waits first keeps it and what it parked. One
            // whose bytes an earlier drain applied keeps the refusal that
            // apply was owed: a session that later binds neither replaces
            // nor discharges it, and the head already holds those bytes.
            match parked {
                Some(reason) => {
                    let refusal = deferred_ydoc_refusal(key, &origin_id, origin_seq, reason);
                    refusals.push(refusal.clone());
                    applied_refusals.push(refusal);
                    drained_coordinates.push((origin_id, origin_seq));
                }
                None if echo => drained_coordinates.push((origin_id, origin_seq)),
                None => {
                    let refusal =
                        deferred_ydoc_refusal(key, &origin_id, origin_seq, LIVE_UNADMITTED_UPDATE);
                    refusals.push(refusal.clone());
                    live_refusals.push(refusal);
                }
            }
            continue;
        }
        if payload.is_base_state {
            // A base claims its lineage at its relay position, so one that
            // recorded none waits, as a pulled base with none does.
            let Some(relay_seq) = relay_seq else {
                return Err(SyncError::RetryableState {
                    reason: "a queued ydoc base is missing its relay sequence",
                });
            };
            // A base can replace the lineage while reusing durable coordinates.
            // Evict before the transaction so a committed crash cannot leave an
            // ABA-valid entry behind.
            cache.remove(key);
            if lineage_claim_id != payload.update_blob_sha256 {
                return Err(local_corruption(
                    "parked Y.Doc base claim does not match its full-state digest",
                ));
            }
            let head_pending = std::cell::Cell::new(false);
            let held = held_rows.first().and(released_hold.as_ref());
            let based = apply_deferred_base(
                store,
                key,
                &payload,
                &bytes,
                &origin_id,
                origin_seq,
                relay_seq,
                recorded_at_ms,
                faults,
                search_policy.as_ref(),
                recovery_leases,
                cache.reader_resolver.as_deref(),
                |tx| {
                    let lineage = dohc_engine_collab::read_marker_in(tx, key)
                        .map_err(map_collab_hard_error)?
                        .and_then(|marker| marker.lineage_claim_id);
                    let Some(lineage) = lineage else {
                        return Ok(());
                    };
                    match drain_gate(tx, key, &lineage, &row, &tails, Incoming::Replacement, held)?
                    {
                        None => Ok(()),
                        Some((binding, pending)) => {
                            head_pending.set(pending);
                            Err(SyncError::ReleasedLineageUnsettled(binding))
                        }
                    }
                },
            );
            match based {
                Err(SyncError::ReleasedLineageUnsettled(binding)) => {
                    if hold_drained_row(
                        store,
                        faults,
                        &mut held_rows,
                        &mut released_hold,
                        row,
                        binding,
                        head_pending.get(),
                    )? {
                        break;
                    }
                    continue;
                }
                Ok(replacement) => lineage_replacements.extend(replacement),
                Err(SyncError::ValidationPending(pending)) => {
                    waiting = Some(pending);
                    break;
                }
                Err(SyncError::InvalidInput { reason }) if base_refused_for_its_note(reason) => {
                    let rows = lineage_coordinates(take_claim_rows(row, &mut queue));
                    refusals.extend(refuse_deferred_ydoc(store, key, &rows, reason, faults)?);
                    continue;
                }
                Err(error) => return Err(error),
            }
            requeue_held(&mut queue, &mut held_rows, &mut released_hold);
            // A base writes the head itself, keyed by its own coordinate.
            let moment = ydoc_apply_moment_id(key, &payload.path, &origin_id, origin_seq);
            projected_moment = Some(moment);
            conflicts_opened += store.read_with(|conn| {
                conn.query_row("SELECT payload_hash FROM engine_requests WHERE request_id=?1 AND kind='sync-ydoc-conflict'",
                    [ydoc_conflict_coordinate_id(&key.workspace_id, &origin_id, origin_seq)],
                    |row| row.get::<_, String>(0),
                ).optional().map_err(SyncError::corrupt)
            })?.map_or(Ok(0), |count| count.parse::<i64>().map_err(SyncError::corrupt))?;
            drained_coordinates.push((origin_id, origin_seq));
            continue;
        }
        let marker = dohc_engine_collab::read_marker(store, key).map_err(map_collab_hard_error)?;
        if marker
            .as_ref()
            .and_then(|marker| marker.lineage_claim_id.as_deref())
            != Some(lineage_claim_id.as_str())
            && let Some(reason) =
                store.read_with(|conn| kept_base_refusal(conn, key, &lineage_claim_id))?
        {
            let rows = lineage_coordinates(take_claim_rows(row, &mut queue));
            refusals.extend(refuse_deferred_ydoc(store, key, &rows, &reason, faults)?);
            continue;
        }
        let marker = marker.ok_or(SyncError::RetryableState {
            reason: "parked Y.Doc delta is waiting for its base",
        })?;
        let winner_claim_id = marker.lineage_claim_id.ok_or(SyncError::RetryableState {
            reason: "parked Y.Doc delta is waiting for a verified base identity",
        })?;
        // A lineage that lost arbitration keeps nothing of its rows; one
        // archived since the row was checked above takes them as its archive
        // does. Later rows of the head's lineage go on either way.
        if lineage_claim_id != winner_claim_id {
            let rows = take_lineage_rows(row, &mut queue);
            match drain_off_head_rows(
                store,
                key,
                &rows,
                &tails,
                search_policy.as_ref(),
                faults,
                recovery_leases,
                &drained_coordinates,
            ) {
                Ok(off_head) => {
                    drained_coordinates.extend(off_head.drained);
                    refusals.extend(off_head.refused.iter().cloned());
                    off_head_refusals.extend(off_head.refused);
                    record_facts.extend(off_head.record_facts);
                    archived_held |= off_head.held;
                    archived_hold = archived_hold.or(off_head.hold);
                }
                Err(SyncError::ValidationPending(pending)) => {
                    waiting = Some(pending);
                    break;
                }
                Err(error) => return Err(error),
            }
            continue;
        }
        let save = SavedEdit {
            payload: &payload,
            origin_id: &origin_id,
            origin_seq,
            recorded_at_ms,
            bytes: &bytes,
        };
        let live = matches!(mode, DeferredDrainMode::Live(_));
        let judged = judge_saved_edit(store, cache, key, &save, pulled)?;
        // Released work that holds the row decides first, on the path below.
        let released = !matches!(judged, Judged::Joins)
            && !matches!(
                store.read_with(|conn| {
                    drain_decision(
                        conn,
                        key,
                        &winner_claim_id,
                        &row.6,
                        &origin_id,
                        origin_seq,
                        relay_seq,
                        &tails,
                        Incoming::Update {
                            bytes: &bytes,
                            path: &named_path,
                        },
                    )
                }),
                Ok(ReleasedDecision::Unprotected | ReleasedDecision::Admitted(_))
            );
        match judged {
            _ if released => {}
            Judged::Joins => {}
            // An open editor keeps its own text. Its file change waits for
            // the session to end too, and the drain after that asks.
            Judged::Waits => {
                save_waits = true;
                break;
            }
            _ if live => break,
            judged => {
                cache.remove(key);
                let kept = store.write_with(faults, |tx| {
                    if let Some(leases) = recovery_leases {
                        require_recovery_closed(tx, key, leases)?;
                    }
                    let incoming = Incoming::Update {
                        bytes: &bytes,
                        path: &named_path,
                    };
                    let held = held_rows.first().and(released_hold.as_ref());
                    if drain_gate(tx, key, &winner_claim_id, &row, &tails, incoming, held)?
                        .is_some()
                    {
                        return Err(local_corruption("a drain's gate changed its decision"));
                    }
                    let taken =
                        take_saved_edit_in_tx(tx, key, &save, &judged, search_policy.as_ref())?;
                    if matches!(taken.outcome, ReplicationApplyOutcome::Applied { .. }) {
                        dohc_engine_storage::count_remote_change_in_tx(tx, &key.workspace_id)?;
                    }
                    Ok::<_, SyncError>(taken)
                });
                cache.remove(key);
                let coordinate = (origin_id.clone(), origin_seq);
                match kept {
                    Ok(TxnOutcome::Committed(taken)) => {
                        applied += 1;
                        requeue_held(&mut queue, &mut held_rows, &mut released_hold);
                        conflicts_opened += taken.conflicts_opened;
                        record_facts.extend(taken.record_facts);
                        drained_coordinates.push(coordinate);
                        continue;
                    }
                    Ok(TxnOutcome::Crashed { .. }) => return Err(SyncError::FaultCrash),
                    Err(SyncError::InvalidInput { reason }) => {
                        let refused =
                            refuse_deferred_ydoc(store, key, &[coordinate], reason, faults)?;
                        refusals.extend(refused);
                        continue;
                    }
                    Err(SyncError::RetryableState {
                        reason: "ydoc-author-capacity",
                    }) => break,
                    Err(error) => return Err(error),
                }
            }
        }
        let established_kind = dohc_engine_collab::read_marker(store, key)
            .map_err(map_collab_hard_error)?
            .map(|marker| marker.content_kind);
        let content_kind_refusal =
            match dohc_engine_collab::ContentKind::parse(&payload.content_kind) {
                Ok(payload_kind) if established_kind.is_some_and(|kind| kind != payload_kind) => {
                    Some(RetainedUpdateRefusal::ContentKindMismatch.message_prefix())
                }
                Ok(_) => None,
                Err(_) => Some(RetainedUpdateRefusal::InvalidContentKind.message_prefix()),
            };
        // Once the base arrives it establishes the authoritative path. A
        // queued payload naming another path is still refused, but its valid
        // CRDT bytes must enter the lineage first so descendants do not retain
        // an impossible missing-client-clock dependency.
        let identity_refusal =
            match store.read_with(|conn| validate_ydoc_identity(conn, key, &payload.path)) {
                Ok(_) => None,
                Err(SyncError::InvalidInput { reason }) => Some(reason),
                Err(hard) => return Err(hard),
            };
        let mut candidate_authors = dohc_engine_collab::author_coverage::Authors::default();
        candidate_authors
            .union_json(&projection_authors.json())
            .map_err(map_collab_hard_error)?;
        candidate_authors
            .union_json(
                &store
                    .read_with(|conn| {
                        crate::live_audit::drained_coordinate_authors(
                            conn,
                            key,
                            &payload.path,
                            &origin_id,
                            origin_seq,
                        )
                    })?
                    .json(),
            )
            .map_err(map_collab_hard_error)?;
        if !projection_coordinates.is_empty() {
            // Stop before accepting bytes whose combined projection cannot name
            // all contributors, including a missing audit's coverage marker.
            let mut covered = store.read_with(|conn| {
                dohc_engine_collab::author_coverage::reserved_in(conn, key)
                    .map_err(map_collab_hard_error)
            })?;
            covered
                .union_json(&candidate_authors.json())
                .map_err(map_collab_hard_error)?;
            if let Some(author) = dohc_engine_domain::moment_author_json(
                payload.actor_origin_id.as_deref(),
                payload.attribution.as_ref(),
            ) {
                covered.union_json(&author).map_err(map_collab_hard_error)?;
            }
            if covered.len() > dohc_engine_collab::author_coverage::MAX_INTERVAL_AUTHORS
                || covered.journal_bytes()
                    > dohc_engine_collab::author_coverage::MAX_INTERVAL_AUTHOR_BYTES
            {
                break;
            }
        }
        let refusal = content_kind_refusal.or(identity_refusal);
        let remote = RemoteUpdate {
            origin_id: origin_id.clone(),
            origin_seq,
            bytes,
        };
        // What the gate decided when it kept the row out of the head.
        let gated = std::cell::Cell::new(None);
        let held = held_rows.first().and(released_hold.as_ref());
        let apply_result = apply_remote_update_with_guard(
            store,
            cache,
            key,
            &remote,
            payload.actor_origin_id.as_deref(),
            payload.attribution.as_ref(),
            faults,
            recorded_at_ms,
            |tx| {
                if recovery_leases.is_some_and(|leases| leases.is_live(key)) {
                    return Err(CollabError::LeaseHeld);
                }
                let incoming = Incoming::Update {
                    bytes: &remote.bytes,
                    path: &named_path,
                };
                match drain_gate(tx, key, &winner_claim_id, &row, &tails, incoming, held) {
                    // The refusal its bytes are owed commits with them, so a
                    // route that takes the row after its lineage changes
                    // reports it as it was.
                    Ok(None) => {
                        if let Some(reason) = refusal {
                            tx.execute(
                                "UPDATE ydoc_deferred_updates \
                                 SET applied_refusal=COALESCE(applied_refusal,?4) \
                                 WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
                                params![key.workspace_id, origin_id, origin_seq, reason],
                            )
                            .map_err(StorageError::persist_public)?;
                        }
                        Ok(())
                    }
                    decided => {
                        gated.set(Some(decided));
                        Err(CollabError::LeaseHeld)
                    }
                }
            },
        );
        if let Some(decided) = gated.take() {
            let decided = match decided {
                Err(SyncError::ValidationPending(pending)) => {
                    waiting = Some(pending);
                    break;
                }
                decided => decided?,
            };
            let (binding, head_pending) = decided
                .ok_or_else(|| local_corruption("a drain's gate kept out a row it admitted"))?;
            if hold_drained_row(
                store,
                faults,
                &mut held_rows,
                &mut released_hold,
                row,
                binding,
                head_pending,
            )? {
                break;
            }
            continue;
        }
        let (outcome, applied_facts) = match apply_result {
            Ok(applied) => (applied.outcome, applied.record_facts),
            Err(CollabError::LeaseHeld) if recovery_leases.is_some() => {
                return Err(SyncError::LiveDocumentBindingActive);
            }
            Err(error) => {
                match map_collab_payload_error(error, "parked ydoc.update could not be applied") {
                    SyncError::InvalidInput { reason } => {
                        let row = [(origin_id.clone(), origin_seq)];
                        refusals.extend(refuse_deferred_ydoc(store, key, &row, reason, faults)?);
                        continue;
                    }
                    SyncError::RetryableState {
                        reason: "ydoc-author-capacity",
                    } => break,
                    hard => return Err(hard),
                }
            }
        };
        let replayed = match outcome {
            TxnOutcome::Committed(ReplicationApplyOutcome::Applied { .. }) => {
                applied += 1;
                requeue_held(&mut queue, &mut held_rows, &mut released_hold);
                false
            }
            TxnOutcome::Committed(ReplicationApplyOutcome::Deduped { .. }) => true,
            TxnOutcome::Crashed { .. } => return Err(SyncError::FaultCrash),
        };
        match applied_facts {
            // A fresh apply's facts committed with the update, and the same
            // transaction copied them onto this deferred row.
            Some(facts) => record_facts.push(facts),
            // A replay of an already-committed apply derives nothing (its
            // history rows dedupe by coordinate), but an earlier failed
            // drain may have dropped facts it never surfaced. The decision
            // persisted on the deferred row carries them to this retry; the
            // queue cleanup below consumes it, so they surface exactly once.
            None => {
                record_facts.extend(read_parked_record_facts(
                    store, key, &origin_id, origin_seq,
                )?);
            }
        }
        // Even a refused projection can contribute bytes to the final CRDT.
        projection_authors = candidate_authors;
        projection_coordinates.push((origin_id.clone(), origin_seq));
        // A replay keeps the refusal its first apply was owed.
        let refusal = if replayed {
            parked_refusal(store, key, &origin_id, origin_seq)?.or(refusal.map(str::to_owned))
        } else {
            refusal.map(str::to_owned)
        };
        if let Some(reason) = refusal {
            // The CRDT bytes landed even though the established path identity
            // forbids projection. Count the coordinate as drained: a live
            // client's doc has not integrated these bytes, so settle must
            // force a resync instead of materializing unseen remote content.
            // Its already-ACKed queue row becomes a refusal in the cleanup,
            // so a drain that stops first leaves it, and its facts, queued.
            let refusal = deferred_ydoc_refusal(key, &origin_id, origin_seq, reason);
            refusals.push(refusal.clone());
            applied_refusals.push(refusal);
            drained_coordinates.push((origin_id, origin_seq));
            continue;
        }
        // The payload tracks for DEDUPED rows too: a crash between an
        // earlier drain's apply and its marker delete redelivers the row as
        // a dedupe, and the projection below must still run or the visible
        // head stays behind the already-applied CRDT forever.
        payload_recorded_at = recorded_at_ms;
        last_payload = Some(payload);
        last_coordinate = Some((origin_id.clone(), origin_seq));
        drained_coordinates.push((origin_id, origin_seq));
    }
    // Drained content must reach the visible head here, not only the CRDT
    // log: the drain runs outside `apply_envelope_with`, so a redelivery of
    // an already-acked coordinate skips its mutation closure — if the drain
    // did not project, the snapshot/materialization would stay stale until
    // some unrelated open/settle. Same idempotent-by-sha write as the pull
    // path; skipped while cross-origin dependencies are still pending. A
    // drain that waits projects nothing: its applied rows stay queued, and
    // the drain that removes them projects and reports the head once.
    let (drain_origin, drain_seq) = match &last_coordinate {
        Some((origin, seq)) => (origin.as_str(), *seq),
        None => ("deferred-drain", payload_recorded_at),
    };
    let owner_edits_unsettled = store.read_with(|conn| owner_edits_unsettled_in(conn, key))?;
    if waiting.is_none()
        && let Some(payload) = last_payload
        && let Some((projected, projected_kind)) = project_final_drained_doc(
            store,
            cache,
            key,
            &payload,
            drain_origin,
            drain_seq,
            &projection_coordinates,
            payload_recorded_at,
            search_policy.as_ref(),
            faults,
            recovery_leases,
        )?
    {
        if let Ok(TxnOutcome::Committed(_)) = &projected {
            projected_lineage = dohc_engine_collab::read_marker(store, key)
                .map_err(map_collab_hard_error)?
                .and_then(|marker| marker.lineage_claim_id)
                .map(|lineage| (key.clone(), lineage));
            let moment = ydoc_apply_moment_id(key, &payload.path, drain_origin, drain_seq);
            if owner_edits_unsettled {
                owner_save = Some(moment.clone());
            }
            projected_moment = Some(moment);
        }
        match projected {
            Ok(TxnOutcome::Committed(crate::BaseOrigination::Declined(declined))) => {
                sharing_declined.push(declined);
            }
            Ok(TxnOutcome::Committed(_)) => {}
            Ok(TxnOutcome::Crashed { .. }) => return Err(SyncError::FaultCrash),
            Err(error @ SyncError::MarkdownWriteHeld { .. }) => {
                match store.write_with(faults, |tx| {
                    if let Some(leases) = recovery_leases {
                        require_recovery_closed(tx, key, leases)?;
                    }
                    record_markdown_hold_in_tx(
                        tx,
                        &error,
                        MarkdownProjectionRetry {
                            origin_id: drain_origin.to_owned(),
                            origin_seq: drain_seq,
                            provisional_author: false,
                            actor_origin_id: payload.actor_origin_id.clone(),
                            attribution: payload.attribution.clone(),
                        },
                        payload_recorded_at,
                    )
                })? {
                    TxnOutcome::Committed(()) => {}
                    TxnOutcome::Crashed { .. } => return Err(SyncError::FaultCrash),
                }
                projection_refusal = Some(deferred_ydoc_refusal(
                    key,
                    drain_origin,
                    drain_seq,
                    "markdown-write-held",
                ));
            }
            // These rows are already ACKed and therefore cannot be retried
            // from the relay. If an identity pin now blocks projection,
            // retaining the marker would wedge every later drain. The CRDT
            // content is durable above; the visible path legitimately remains
            // governed by its current owner, so consume the marker.
            Err(SyncError::InvalidInput { .. }) if recovery_leases.is_none() => {}
            // A measured size rejection is also terminal, but unlike an
            // identity pin it must stay visible to the peer. Persist it against
            // the last coordinate whose accepted bytes made this projection
            // too large before the queue cleanup below consumes the marker.
            Err(error @ SyncError::ProjectionTooLarge { .. }) if recovery_leases.is_some() => {
                return Err(error);
            }
            Err(SyncError::ProjectionTooLarge {
                constraint,
                actual_bytes,
                limit_bytes,
            }) => {
                projection_refusal = Some(deferred_ydoc_refusal(
                    key,
                    drain_origin,
                    drain_seq,
                    projection_too_large_reason(
                        projected_kind,
                        constraint,
                        actual_bytes,
                        limit_bytes,
                    ),
                ));
            }
            // Anything else (storage) is retryable: keep the markers so the
            // next drain retries the projection.
            Err(other) => return Err(other),
        }
    }
    // The durable markers clear last — after the projection committed or a
    // terminal disposition was persisted. A crash anywhere above leaves the
    // rows in place, and the retry re-runs apply (content-deduped) and the
    // projection; deleting first opened a window where the CRDT held the edit
    // but nothing would ever project it. A held cleanup extends the same
    // contract past the drain: the caller clears the rows only after its own
    // fallible follow-up (close-time materialization) succeeded.
    //
    // The count is DRAINED COORDINATES, not newly-applied rows: a marker
    // surviving an earlier failed drain redelivers its row as a dedupe, and
    // callers (the settle's remote-updates-pending refusal) must still see
    // that remote content landed which the live client has not resynced.
    let _ = applied;
    Ok((
        YdocDrainResult {
            drained: drained_coordinates.len(),
            conflicts_opened,
            refusals,
            sharing_declined,
            lineage_replacements,
            record_facts,
            released_hold,
            archived_hold,
            waiting,
            projected_moment,
            save_waits,
        },
        YdocDrainCleanup {
            key: key.clone(),
            coordinates: drained_coordinates,
            projection_refusal,
            applied_refusals,
            off_head_refusals,
            live_refusals,
            unadmitted,
            report: None,
            projected: projected_lineage,
            released_hold: !held_rows.is_empty() || archived_held,
            owner_save,
        },
    ))
}

/// Whether a queued update of `key` already opened a conflict: a drain
/// applied it and stopped before removing its row, so the next drain still
/// owes that drain's report.
pub fn deferred_ydoc_opened_conflict(conn: &Connection, key: &DocKey) -> Result<bool, SyncError> {
    let mut statement = conn
        .prepare(
            "SELECT origin_id,origin_seq FROM ydoc_deferred_updates \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        )
        .map_err(SyncError::corrupt)?;
    let coordinates = statement
        .query_map(
            params![key.workspace_id, key.version_id, key.object_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    for (origin_id, origin_seq) in coordinates {
        let opened: Option<String> = conn
            .query_row(
                "SELECT payload_hash FROM engine_requests \
                 WHERE request_id=?1 AND kind='sync-ydoc-conflict'",
                [ydoc_conflict_coordinate_id(
                    &key.workspace_id,
                    &origin_id,
                    origin_seq,
                )],
                |row| row.get(0),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        if opened.is_some_and(|count| count != "0") {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The record-event decision an earlier drain committed with this parked
/// coordinate's apply. `None` for a coordinate that never derived
/// facts — or one no longer parked, which cannot happen mid-drain.
fn read_parked_record_facts(
    store: &EngineStore,
    key: &DocKey,
    origin_id: &str,
    origin_seq: i64,
) -> Result<Option<dohc_engine_domain::CollectionRecordApplyFacts>, SyncError> {
    let json: Option<String> = store.read_with(|conn| {
        conn.query_row(
            "SELECT record_facts_json FROM ydoc_deferred_updates \
             WHERE workspace_id = ?1 AND origin_id = ?2 AND origin_seq = ?3",
            params![key.workspace_id, origin_id, origin_seq],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(SyncError::corrupt)
        .map(Option::flatten)
    })?;
    json.as_deref().map(parse_parked_record_facts).transpose()
}

/// The refusal a drain owed this parked coordinate when it applied its bytes
/// to the head: its path or content kind was not the head's. `None` for one
/// that applied without one.
fn parked_refusal(
    store: &EngineStore,
    key: &DocKey,
    origin_id: &str,
    origin_seq: i64,
) -> Result<Option<String>, SyncError> {
    store.read_with(|conn| {
        conn.query_row(
            "SELECT applied_refusal FROM ydoc_deferred_updates \
             WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
            params![key.workspace_id, origin_id, origin_seq],
            |row| row.get::<_, Option<String>>(0),
        )
        .optional()
        .map_err(SyncError::corrupt)
        .map(Option::flatten)
    })
}

pub(crate) fn parse_parked_record_facts(
    json: &str,
) -> Result<dohc_engine_domain::CollectionRecordApplyFacts, SyncError> {
    serde_json::from_str(json)
        .map_err(|_| local_corruption("parked ydoc.update record facts are malformed"))
}

type FinalDrainProjection = Result<TxnOutcome<crate::BaseOrigination>, SyncError>;

#[allow(clippy::too_many_arguments)]
fn project_final_drained_doc(
    store: &mut EngineStore,
    cache: &WriterDocCache,
    key: &DocKey,
    payload: &YdocUpdatePayload,
    drain_origin: &str,
    drain_seq: i64,
    projection_coordinates: &[(String, i64)],
    payload_recorded_at: i64,
    search_policy: Option<&SearchPolicySnapshot>,
    faults: &dyn FaultInjector,
    recovery_leases: Option<&dyn crate::LeaseProbe>,
) -> Result<Option<(FinalDrainProjection, ContentKind)>, SyncError> {
    if let Some(doc) = store
        .read_with(|conn| cache.doc_for_consumer(conn, key))
        .map_err(map_collab_hard_error)?
    {
        let marker = dohc_engine_collab::read_marker(store, key)
            .map_err(map_collab_hard_error)?
            .ok_or_else(|| local_corruption("drained Y.Doc marker disappeared"))?;
        if doc.has_pending_dependencies() {
            return Ok(None);
        }
        let projected = write_final_drained_projection(
            store,
            key,
            payload,
            doc,
            marker.content_kind,
            drain_origin,
            drain_seq,
            projection_coordinates,
            payload_recorded_at,
            search_policy,
            faults,
            recovery_leases,
            cache.reader_resolver.as_deref(),
        );
        return Ok(Some((projected, marker.content_kind)));
    }

    let Some(persisted) =
        dohc_engine_collab::load_persisted(store, key).map_err(map_collab_hard_error)?
    else {
        return Ok(None);
    };
    if persisted.doc.has_pending_dependencies() {
        return Ok(None);
    }
    let kind = persisted.marker.content_kind;
    let projected = write_final_drained_projection(
        store,
        key,
        payload,
        &persisted.doc,
        kind,
        drain_origin,
        drain_seq,
        projection_coordinates,
        payload_recorded_at,
        search_policy,
        faults,
        recovery_leases,
        cache.reader_resolver.as_deref(),
    );
    Ok(Some((projected, kind)))
}

#[allow(clippy::too_many_arguments)]
fn write_final_drained_projection(
    store: &mut EngineStore,
    key: &DocKey,
    payload: &YdocUpdatePayload,
    doc: &dohc_engine_collab::Ydoc,
    content_kind: ContentKind,
    drain_origin: &str,
    drain_seq: i64,
    projection_coordinates: &[(String, i64)],
    payload_recorded_at: i64,
    search_policy: Option<&SearchPolicySnapshot>,
    faults: &dyn FaultInjector,
    recovery_leases: Option<&dyn crate::LeaseProbe>,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
) -> Result<TxnOutcome<crate::BaseOrigination>, SyncError> {
    store.write_with(faults, |tx| {
        if let Some(leases) = recovery_leases {
            require_recovery_closed(tx, key, leases)?;
        }
        project_and_write_in_tx(
            tx,
            key,
            &payload.path,
            doc,
            content_kind,
            // The real last drained coordinate keys the moment id: a synthetic
            // pair can collide when two batches land in one millisecond.
            drain_origin,
            drain_seq,
            payload_recorded_at,
            search_policy,
            resolver,
        )?;
        if projection_coordinates.len() > 1 {
            crate::live_audit::annotate_drained_projection_in_tx(
                tx,
                key,
                &payload.path,
                drain_origin,
                drain_seq,
                projection_coordinates,
            )?;
        }
        // Origination intentionally remains a full cold reconstruction.
        crate::originate_ydoc_base_in_tx(
            tx,
            key,
            &payload.path,
            payload.actor_origin_id.as_deref(),
            payload.attribution.as_ref(),
            payload_recorded_at,
        )
    })
}

/// Permanently dispose one already-ACKed deferred coordinate once the eventual
/// base proves its bytes payload-invalid. The refusal record and queue delete
/// share a transaction: a crash leaves the marker retryable, while a commit
/// guarantees this coordinate can never wedge later valid updates.
fn refuse_deferred_ydoc(
    store: &mut EngineStore,
    key: &DocKey,
    rows: &[(String, i64)],
    reason: &str,
    faults: &dyn FaultInjector,
) -> Result<Vec<crate::ReplicationRefusal>, SyncError> {
    let refusals: Vec<_> = rows
        .iter()
        .map(|(origin_id, origin_seq)| deferred_ydoc_refusal(key, origin_id, *origin_seq, reason))
        .collect();
    match store.write_with(faults, |tx| refuse_deferred_rows_in_tx(tx, &refusals))? {
        TxnOutcome::Committed(()) => Ok(refusals),
        TxnOutcome::Crashed { .. } => Err(SyncError::FaultCrash),
    }
}

fn refuse_deferred_rows_in_tx(
    tx: &rusqlite::Transaction<'_>,
    refusals: &[crate::ReplicationRefusal],
) -> Result<(), SyncError> {
    for refusal in refusals {
        persist_ydoc_refusal(tx, refusal)?;
        tx.execute(
            "DELETE FROM ydoc_deferred_updates \
             WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
            params![refusal.workspace_id, refusal.origin_id, refusal.origin_seq],
        )
        .map_err(SyncError::persist)?;
    }
    Ok(())
}

fn persist_ydoc_refusal(
    tx: &rusqlite::Transaction<'_>,
    refusal: &crate::ReplicationRefusal,
) -> Result<(), SyncError> {
    crate::apply::persist_refusal(tx, refusal)?;
    if refusal.reason.message() == NEWER_BODY_FORMAT {
        retain_refused_ydoc_blob(
            tx,
            &refusal.workspace_id,
            &refusal.origin_id,
            refusal.origin_seq,
            NEWER_BODY_FORMAT,
            None,
        )?;
    }
    Ok(())
}

pub(crate) fn refuse_rows_of_a_kept_base_in_tx(
    tx: &rusqlite::Transaction<'_>,
    envelope: &crate::ReplicationEnvelope,
    reason: &str,
) -> Result<(), SyncError> {
    let field = |pointer: &str| {
        envelope
            .payload
            .pointer(pointer)
            .and_then(serde_json::Value::as_str)
    };
    let kept = if envelope.op_kind == "conflict.resolve" {
        (
            field("/targetVersionId"),
            field("/transition/result/objectId"),
            field("/lineageTransition/successor/lineageClaimId"),
            Some(true),
        )
    } else {
        (
            field("/versionId"),
            field("/objectId"),
            field("/lineageClaimId"),
            envelope
                .payload
                .get("isBaseState")
                .and_then(serde_json::Value::as_bool),
        )
    };
    let (Some(version), Some(object), Some(claim), Some(true)) = kept else {
        return Ok(());
    };
    let key = DocKey::new(envelope.workspace_id.as_str(), version, object)
        .map_err(map_collab_hard_error)?;
    let rows = tx
        .prepare(
            "SELECT origin_id,origin_seq FROM ydoc_deferred_updates \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4 \
             ORDER BY relay_seq,origin_id,origin_seq",
        )
        .and_then(|mut statement| {
            statement
                .query_map(
                    params![key.workspace_id, key.version_id, key.object_id, claim],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                )?
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(SyncError::corrupt)?;
    let refusals: Vec<_> = rows
        .iter()
        .map(|(origin_id, origin_seq)| deferred_ydoc_refusal(&key, origin_id, *origin_seq, reason))
        .collect();
    refuse_deferred_rows_in_tx(tx, &refusals)
}

fn lineage_coordinates(rows: Vec<DeferredRow>) -> Vec<(String, i64)> {
    rows.into_iter()
        .map(|(origin_id, origin_seq, ..)| (origin_id, origin_seq))
        .collect()
}

fn kept_base_refusal(
    conn: &rusqlite::Connection,
    key: &DocKey,
    claim: &str,
) -> Result<Option<String>, SyncError> {
    let kept: Option<Option<String>> = conn
        .query_row(
            "SELECT k.reason FROM replication_refused_ydoc_blobs k \
             JOIN replication_log l USING (workspace_id, origin_id, origin_seq) \
             WHERE k.workspace_id=?1 AND k.update_sha256=?4 \
               AND ((l.op_kind='ydoc.update' \
                 AND json_extract(l.payload_json,'$.versionId')=?2 \
                 AND json_extract(l.payload_json,'$.objectId')=?3 \
                 AND json_extract(l.payload_json,'$.isBaseState')) \
               OR (l.op_kind='conflict.resolve' \
                 AND json_extract(l.payload_json,'$.targetVersionId')=?2 \
                 AND json_extract(l.payload_json,'$.transition.result.objectId')=?3 \
                 AND json_extract(l.payload_json,'$.lineageTransition.successor.lineageClaimId')=?4)) \
               AND k.replayed=0 ORDER BY k.reason IS NULL, k.reason IS ?5 LIMIT 1",
            params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                claim,
                LIVE_UNADMITTED_UPDATE
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    Ok(kept
        .flatten()
        .filter(|reason| reason != LIVE_UNADMITTED_UPDATE))
}

fn deferred_ydoc_refusal(
    key: &DocKey,
    origin_id: &str,
    origin_seq: i64,
    reason: impl Into<String>,
) -> crate::ReplicationRefusal {
    crate::ReplicationRefusal {
        workspace_id: key.workspace_id.clone(),
        origin_id: origin_id.to_owned(),
        origin_seq,
        op_kind: "ydoc.update".to_owned(),
        reason: crate::RefusalReason::InvalidInput {
            reason: reason.into(),
        },
    }
}

/// The deterministic per-envelope moment id the projection mints. Also the
/// incoming-side anchor of a base-divergence conflict, so a crash-redelivery
/// can recount the conflict it opened.
pub(crate) fn ydoc_apply_moment_id(
    key: &DocKey,
    path: &str,
    origin_id: &str,
    origin_seq: i64,
) -> String {
    let fingerprint = format!(
        "{}\0{}\0{}\0{}\0{}\0{}",
        key.workspace_id, key.version_id, key.object_id, path, origin_id, origin_seq
    );
    format!(
        "moment-ydoc-apply-{}",
        dohc_engine_storage::hex_sha256(fingerprint.as_bytes())
    )
}

/// The open sync conflict currently anchored on this object, if any. The
/// daemon's settle freeze reads the same probe the projection guard uses, so
/// the two cannot disagree about whether the head is under review.
pub fn open_sync_conflict_for_object(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<Option<String>, SyncError> {
    conn.query_row(
        "SELECT conflict_id FROM conflicts \
         WHERE workspace_id=?1 AND status='open' AND metadata_origin='sync' \
           AND target_version_id=?2 AND incoming_object_id=?3 \
         ORDER BY created_at_ms, conflict_id LIMIT 1",
        params![workspace_id, version_id, object_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

fn open_sync_conflict_id(
    conn: &rusqlite::Connection,
    key: &DocKey,
) -> Result<Option<String>, SyncError> {
    open_sync_conflict_for_object(conn, &key.workspace_id, &key.version_id, &key.object_id)
}

/// Retire a tracked head's Y.Doc lineage in the transaction that deletes it.
///
/// Removing the CRDT rows and marker prevents a later delta from projecting
/// deleted content back into a snapshot. A later base starts a fresh lineage.
/// Scene lineages stay durable because their delete-time asset authority and
/// rollback both depend on the canonical scene records.
pub fn retire_ydoc_lineage_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<(), SyncError> {
    let key =
        DocKey::new(workspace_id, version_id, object_id).map_err(|_| SyncError::InvalidInput {
            reason: "Y.Doc lineage coordinates are invalid",
        })?;
    let complete = ensure_ydoc_lineage_complete_in_tx(tx, &key)?;
    if complete
        .state
        .as_ref()
        .is_some_and(|(marker, _)| marker.content_kind == dohc_engine_collab::ContentKind::Scene)
    {
        return Ok(());
    }
    retire_complete_ydoc_lineage_in_tx(tx, &complete)
}

/// A destructive History restore must account for canonical live state, not
/// only the file snapshot. Drafts can hold edits with no later History moment.
/// A local-only lineage that closed was pruned to its bare marker, so it holds
/// no live state and its file is the artifact.
pub fn current_ydoc_content_matches_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    expected_sha256: &str,
) -> Result<bool, SyncError> {
    ensure_adopted_owner_binding_unchanged(tx, key, None)?;
    require_unfenced_lineage(tx, key).map_err(|error| match error {
        SyncError::InvalidInput {
            reason: "live document is stopped",
        } => SyncError::LiveDocumentBindingActive,
        other => other,
    })?;
    let complete = match ydoc_lineage_completeness_in_tx(tx, key)? {
        YdocLineageCompleteness::Complete(state) => state,
        YdocLineageCompleteness::DeferredUpdates | YdocLineageCompleteness::PendingDependencies => {
            return Ok(false);
        }
    };
    // A retained outbox can outlive its adopted binding. The descriptor only
    // sees the current binding, so also inspect the durable recovery rows.
    let (has_outbox, unsettled_outbox): (bool, bool) = tx.query_row(
        "SELECT count(*)>0, COALESCE(max(pending_bytes>0 OR state!='active' OR current_path!=?4),0) \
         FROM owner_ydoc_outboxes WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3",
        params![key.workspace_id, key.version_id, key.object_id, path],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).map_err(SyncError::corrupt)?;
    if unsettled_outbox {
        return Ok(false);
    }
    let draft = dohc_engine_collab::owner_outbox::draft::descriptor_for_key_in(tx, key)
        .map_err(SyncError::corrupt)?;
    if let Some(draft) = draft.as_ref()
        && (draft.pending_bytes > 0
            || draft.binding.current_path != path
            || draft
                .state
                .as_deref()
                .is_some_and(|state| state != "active"))
    {
        return Ok(false);
    }
    let Some((marker, doc)) = complete else {
        return Ok(draft.is_none() && !has_outbox);
    };
    let (settled, pruned_to_marker): (bool, bool) = tx
        .query_row(
            "SELECT settled_update_seq IS head_update_seq AND settle_prior_update_seq IS NULL, \
             settled_update_seq IS NULL AND settle_prior_update_seq IS NULL \
             AND head_update_seq=0 AND head_snapshot_seq=0 \
             AND NOT EXISTS (SELECT 1 FROM ydoc_updates u WHERE u.workspace_id=d.workspace_id \
               AND u.version_id=d.version_id AND u.object_id=d.object_id) \
             AND NOT EXISTS (SELECT 1 FROM ydoc_snapshots s WHERE s.workspace_id=d.workspace_id \
               AND s.version_id=d.version_id AND s.object_id=d.object_id) \
             FROM ydoc_docs d WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(SyncError::corrupt)?;
    if pruned_to_marker && marker.regime == dohc_engine_collab::Regime::LocalOnly {
        return Ok(draft.is_none() && !has_outbox);
    }
    if !settled || marker.path.as_deref() != Some(path) {
        return Ok(false);
    }
    let projection = project_ydoc_with_store(tx, key, &doc, marker.content_kind)?;
    Ok(dohc_engine_storage::hex_sha256(projection.content.as_bytes()) == expected_sha256)
}

pub(crate) struct CompleteYdocLineage {
    pub(crate) key: DocKey,
    pub(crate) state: Option<(dohc_engine_collab::Marker, dohc_engine_collab::Ydoc)>,
}

/// A complete lineage and its pre-mutation projection, reused by capture's fold
/// in the same writer transaction. Preparation does not change durable state.
pub struct PreparedLocalYdocLineage {
    complete: CompleteYdocLineage,
    projection: Option<dohc_engine_collab::Projection>,
    prepared: Option<PreparedUpdate>,
}

enum PreparedUpdate {
    Reader(Vec<u8>),
    Native(Box<PreparedNativeFold>),
}

/// An outside save folded off the workspace writer, under a client derived
/// from the note and the save. The write transaction takes its update only
/// while the note, its settled text, and the save are what the fold read.
#[derive(Clone)]
pub struct PreparedNativeFold {
    pub key: DocKey,
    pub path: String,
    marker: dohc_engine_collab::Marker,
    vector: Vec<u8>,
    deletes: Vec<u8>,
    settled_sha: Option<String>,
    source_sha: String,
    update: Vec<u8>,
}

impl PreparedNativeFold {
    /// Fold an outside save of `source` at `path` onto the note `key`, or
    /// `None` when the writer would not fold it there.
    pub fn prepare_in(
        conn: &Connection,
        key: &DocKey,
        path: &str,
        source: &str,
    ) -> Result<Option<Self>, SyncError> {
        let tx = conn.unchecked_transaction().map_err(SyncError::corrupt)?;
        let YdocLineageCompleteness::Complete(Some((marker, doc))) =
            ydoc_lineage_completeness_in_tx(&tx, key)?
        else {
            return Ok(None);
        };
        if !matches!(
            marker.content_kind,
            ContentKind::Richdoc | ContentKind::Plaintext
        ) || !lineage_has_content(&marker)
        {
            return Ok(None);
        }
        let settled = if marker.content_kind == ContentKind::Richdoc {
            last_settled_text_in_tx(&tx, key)?
        } else {
            None
        };
        let settled_sha = last_settled_sha_in(&tx, key)?;
        drop(tx);
        let (vector, deletes) = (doc.encode_state_vector(), doc.encode_delete_set());
        let Ok(update) =
            doc.fold_outside_save_derived(marker.content_kind, source, settled.as_deref())
        else {
            return Ok(None);
        };
        Ok(Some(PreparedNativeFold {
            key: key.clone(),
            path: path.to_owned(),
            marker,
            vector,
            deletes,
            settled_sha,
            source_sha: dohc_engine_storage::hex_sha256(source.as_bytes()),
            update,
        }))
    }

    fn matches(
        &self,
        conn: &Connection,
        key: &DocKey,
        marker: &dohc_engine_collab::Marker,
        doc: &dohc_engine_collab::Ydoc,
        source: &str,
    ) -> Result<bool, SyncError> {
        Ok(self.marker == *marker
            && self.vector == doc.encode_state_vector()
            && self.deletes == doc.encode_delete_set()
            && self.source_sha == dohc_engine_storage::hex_sha256(source.as_bytes())
            && self.settled_sha == last_settled_sha_in(conn, key)?)
    }
}

impl PreparedLocalYdocLineage {
    pub fn accept_outside_fold(
        &mut self,
        conn: &Connection,
        fold: &dohc_engine_collab::reader_resolver::PreparedFold,
        source: &str,
    ) -> Result<(), SyncError> {
        let Some((marker, doc)) = self.complete.state.as_ref() else {
            return Ok(());
        };
        if !fold.matches(&self.complete.key, marker, doc, source) {
            return Err(SyncError::RetryableState {
                reason: "outside-fold-stale",
            });
        }
        if let Ok(candidate) = doc.native_fold_candidate(&fold.delta) {
            let projection = match project_ydoc_with_store(
                conn,
                &self.complete.key,
                &candidate,
                ContentKind::Richdoc,
            ) {
                Ok(projection) => projection,
                Err(SyncError::InvalidInput { .. } | SyncError::ProjectionTooLarge { .. }) => {
                    return Ok(());
                }
                Err(error) => return Err(error),
            };
            if projection.content == source
                || dohc_engine_collab::ydoc::without_final_markdown_newline(&projection.content)
                    == Some(source)
            {
                self.prepared = Some(PreparedUpdate::Reader(fold.delta.clone()));
            }
        }
        Ok(())
    }

    /// Fold with `fold` unless a reader fold was accepted. The write rechecks it.
    pub fn accept_native_fold(&mut self, fold: &PreparedNativeFold) {
        if self.prepared.is_none() {
            self.prepared = Some(PreparedUpdate::Native(Box::new(fold.clone())));
        }
    }
    pub fn projection(&self) -> Option<&dohc_engine_collab::Projection> {
        self.projection.as_ref()
    }
}

pub fn prepare_local_ydoc_lineage_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
) -> Result<PreparedLocalYdocLineage, SyncError> {
    let complete = ensure_ydoc_lineage_complete_in_tx(tx, key)?;
    let projection = match complete.state.as_ref() {
        // An open question shows the saves this note mixes. The mix is nobody's
        // text to keep.
        Some((marker, doc)) if lineage_has_content(marker) && !note_mixes_saves_in(tx, key)? => {
            Some(project_ydoc_with_store(tx, key, doc, marker.content_kind)?)
        }
        _ => None,
    };
    Ok(PreparedLocalYdocLineage {
        complete,
        projection,
        prepared: None,
    })
}

/// What capture does with its prepared lineage.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureLineage {
    Fold,
    /// The file still holds its original empty bytes or the bytes capture
    /// last recorded. Record the file without replacing newer note edits.
    KeepTail,
    /// The file changed outside dohc while its note is live. Capture records
    /// none of it; the change is held until the person decides.
    HeldOutside,
}

/// Whether `path`'s recorded head for `key` is a text write of the bytes
/// with `sha256`: the bytes dohc last recorded for that path.
pub(crate) fn recorded_head_matches_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    sha256: &str,
) -> Result<bool, SyncError> {
    tx.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM snapshots WHERE workspace_id=?1 AND version_id=?2          AND object_id=?3 AND path=?4 AND content_kind='text' AND blob_sha256=?5)",
    )
    .map_err(SyncError::corrupt)?
    .query_row(
        rusqlite::params![key.workspace_id, key.version_id, key.object_id, path, sha256],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Decide, before capture ingests `text` at `path`, what it does with the
/// prepared lineage. A note live for its owner, through a relay host's
/// activation or the owner's own binding, on any lineage of the document,
/// takes no rewrite of it, so a file that differs from the
/// Y.Doc is held here before any other branch, unless it holds the bytes dohc
/// last recorded and is only behind the note. A lineage a released
/// chain left with no current activation folds only as
/// [`released_capture`](dohc_engine_collab::live_update_application::released_capture)
/// allows. Each refusal leaves the capture to roll back.
pub fn admit_capture_in_tx(
    tx: &rusqlite::Transaction<'_>,
    prepared: &PreparedLocalYdocLineage,
    path: &str,
    text: &str,
) -> Result<CaptureLineage, SyncError> {
    use dohc_engine_collab::live_update_application::{
        ApplicationError, RELEASED_CAPTURE_PROOF_BYTES, ReleasedCapture, released_capture,
    };
    let key = &prepared.complete.key;
    let Some((marker, head)) = prepared.complete.state.as_ref() else {
        return Ok(CaptureLineage::Fold);
    };
    if dohc_engine_collab::owner_outbox::owner_holds_live_in(tx, key)
        .map_err(map_collab_hard_error)?
    {
        if prepared
            .projection
            .as_ref()
            .is_some_and(|projection| projection.content != text)
        {
            let sha256 = dohc_engine_storage::hex_sha256(text.as_bytes());
            return Ok(if recorded_head_matches_in_tx(tx, key, path, &sha256)? {
                CaptureLineage::KeepTail
            } else {
                CaptureLineage::HeldOutside
            });
        }
        return Ok(CaptureLineage::Fold);
    }
    let ordinary_capture = || {
        // New File can open its empty file before capture sees it. After a
        // restart, the first capture must not fold that empty file over the
        // edits the session journaled. A later truncation is an outside edit.
        if text.is_empty()
            && tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM ydoc_docs d
                    JOIN ydoc_files_seen USING(workspace_id,version_id,object_id)
                    WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3 AND d.path=?4
                      AND d.content_kind IN ('plaintext','richdoc')
                      AND d.last_settled_sha IS NULL AND d.seed_source_sha256 IS NULL AND d.settle_seq=0
                      AND d.last_local_update_seq>COALESCE(d.settled_update_seq,0)
                      AND NOT EXISTS (SELECT 1 FROM moments WHERE workspace_id=?1
                          AND version_id=?2 AND object_id=?3))",
                params![key.workspace_id,key.version_id,key.object_id,path],
                |row| row.get::<_, bool>(0),
            ).map_err(SyncError::corrupt)?
        {
            return Ok(CaptureLineage::KeepTail);
        }
        Ok(CaptureLineage::Fold)
    };
    let Some(lineage) = marker.lineage_claim_id.as_deref() else {
        return ordinary_capture();
    };
    match released_capture(
        tx,
        key,
        lineage,
        path,
        text,
        head,
        RELEASED_CAPTURE_PROOF_BYTES,
    ) {
        Ok(ReleasedCapture::Ordinary) => ordinary_capture(),
        Ok(ReleasedCapture::Unchanged) => Ok(CaptureLineage::KeepTail),
        Err(ApplicationError::Storage(error)) => Err(SyncError::Storage(error)),
        Err(_) => Err(SyncError::RetryableState {
            reason: "ydoc-released-capture-unproven",
        }),
    }
}

/// What a synced row would do to the head's lineage.
pub(crate) enum Incoming<'a> {
    /// A base state, a delta of another lineage, an imported delete, rename
    /// or binary write, or a text write whose head is not the lineage's yet:
    /// never an ordinary update.
    Replacement,
    /// An imported text write that settles the head at `path`, a replacement
    /// when that moves the document off its binding.
    Write { path: &'a str },
    /// An ordinary update at `path`.
    Update { bytes: &'a [u8], path: &'a str },
}

/// Hold `op` while a released chain's tail protects the head's `lineage` and
/// the row could destroy what the tail retains: any replacement, a write that
/// moves the document, and an update that lands off the tail's binding or
/// that structural inspection does not admit. The hold carries the binding
/// and records no refusal. A row the tail admits returns the binding it was
/// admitted under. `relay_namespace` is the feed's, as the pull's trusted
/// configuration names it, and `tails` keeps the tails the actor validated.
#[allow(clippy::too_many_arguments)]
fn hold_released_lineage(
    tx: &rusqlite::Connection,
    key: &DocKey,
    lineage: &str,
    op: &ReplicationEnvelope,
    relay_seq: Option<i64>,
    relay_namespace: Option<&str>,
    tails: &ReleasedTails,
    incoming: Incoming<'_>,
) -> Result<Option<Box<ReleasedLineageBinding>>, SyncError> {
    let (coordinate, identified, unrecorded) =
        ingress_coordinate(tx, key, op, relay_seq, relay_namespace)?;
    // Retained work whose feed was never recorded holds a protected lineage
    // whatever it does, as a queued Y.Doc row with none does.
    let incoming = if unrecorded {
        Incoming::Replacement
    } else {
        incoming
    };
    let decision = released_decision(tx, key, lineage, &coordinate, tails, incoming)?;
    if matches!(decision, ReleasedDecision::Unprotected) {
        return Ok(None);
    }
    bindable(identified, coordinate.relay_seq)?;
    match decision {
        ReleasedDecision::Held { binding, .. } => Err(SyncError::ReleasedLineageUnsettled(binding)),
        ReleasedDecision::Admitted(binding) => Ok(Some(binding)),
        ReleasedDecision::Unprotected => Ok(None),
    }
}

/// The coordinate an incoming `op` names on the feed `relay_namespace`
/// names, whether the replica has a sync identity, and whether `op` is
/// retained work whose feed was never recorded, which names no namespace. A
/// relay position below 1 is none.
fn ingress_coordinate(
    tx: &rusqlite::Connection,
    key: &DocKey,
    op: &ReplicationEnvelope,
    relay_seq: Option<i64>,
    relay_namespace: Option<&str>,
) -> Result<(IncomingCoordinate, bool, bool), SyncError> {
    let identity: Option<(String, String)> = tx
        .query_row(
            "SELECT replication_epoch,stream_identity FROM sync_identity WHERE workspace_id=?1",
            [&key.workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let identified = identity.is_some();
    let (replication_epoch, stream_identity) = identity.unwrap_or_default();
    let unrecorded = retained_unrecorded(tx, op)?;
    let coordinate = IncomingCoordinate {
        relay_namespace: relay_namespace.filter(|_| !unrecorded).map(str::to_owned),
        replication_epoch,
        stream_identity,
        origin_id: op.origin_id.clone(),
        origin_seq: op.origin_seq,
        relay_seq: relay_seq.filter(|seq| *seq > 0).unwrap_or_default(),
    };
    Ok((coordinate, identified, unrecorded))
}

/// Hold `op`, an update of `key`'s archived `lineage`, while released tails
/// protect that lineage, decided from the tails alone. Any update changes
/// the state the archive keeps, so none is inspected. It is neither
/// acknowledged nor queued: its document's read stops before it, as at a
/// frozen hold, with a binding of the lineage and that state. While the
/// document's hold names a queued update of the same lineage and still
/// describes it, that binding answers, so the update and the queued rows
/// hold the document alike.
fn hold_archived_lineage(
    tx: &rusqlite::Connection,
    key: &DocKey,
    lineage: &str,
    op: &ReplicationEnvelope,
    relay_seq: Option<i64>,
    relay_namespace: Option<&str>,
    tails: &ReleasedTails,
) -> Result<(), SyncError> {
    let Some(protected) = archived_protection(tx, key, lineage, tails)? else {
        return Ok(());
    };
    let standing = crate::hosted::queued_released_hold(tx, &key.workspace_id, &key.object_id)?;
    if let Some(crate::HostedHold::ReleasedLineageUnsettled { binding, .. }) = standing
        && binding.main_version_id == key.version_id
        && binding.lineage_claim_id == lineage
        && released_binding_current(tx, &binding, tails)?
    {
        return Err(SyncError::ReleasedLineageUnsettled(binding));
    }
    let (coordinate, identified, _) = ingress_coordinate(tx, key, op, relay_seq, relay_namespace)?;
    bindable(identified, coordinate.relay_seq)?;
    Err(SyncError::ReleasedLineageUnsettled(archived_binding(
        tx, key, lineage, coordinate, protected,
    )?))
}

enum ReleasedDecision {
    /// No released tail protects the head's lineage.
    Unprotected,
    /// The row destroys nothing a protected tail retains.
    Admitted(Box<ReleasedLineageBinding>),
    /// The row could destroy retained work; `head_pending` says whether the
    /// head it would change waits for dependencies.
    Held {
        binding: Box<ReleasedLineageBinding>,
        head_pending: bool,
    },
}

/// Decide for the row `coordinate` names, which would change `key`'s head
/// `lineage` as `incoming` says: held when it is a replacement, a write that
/// moves the document, or an update that lands off the tail's binding or that
/// structural inspection does not admit. [`SyncError::ValidationPending`]
/// while the lineage's tails wait for validation.
fn released_decision(
    tx: &rusqlite::Connection,
    key: &DocKey,
    lineage: &str,
    coordinate: &dohc_engine_collab::live_update_application::IncomingCoordinate,
    tails: &ReleasedTails,
    incoming: Incoming<'_>,
) -> Result<ReleasedDecision, SyncError> {
    use dohc_engine_collab::live_update_application::{Protection, ProtectionKey, protection};
    let protected = protection(
        tx,
        &ProtectionKey {
            doc: key,
            lineage_claim_id: lineage,
            incoming: coordinate,
        },
        tails,
    )
    .map_err(protection_failure)?;
    let (binding, head) = match protected {
        Protection::Protected { binding, head } => (binding, head),
        Protection::Unprotected => return Ok(ReleasedDecision::Unprotected),
        Protection::Pending(pending) => return Err(SyncError::ValidationPending(pending)),
    };
    let destructive = match incoming {
        Incoming::Replacement => true,
        Incoming::Write { path } => binding.current_path.as_deref() != Some(path),
        Incoming::Update { bytes, path } => {
            let destructive = binding.moved(path)
                || dohc_engine_collab::inspect_update(&head, bytes)
                    != dohc_engine_collab::UpdateInspection::Admissible;
            // Bytes the head cannot replay are refused as anywhere else,
            // never held: the ordinary apply refuses them.
            if destructive
                && let Err(error) = dohc_engine_collab::validate_replay_parity(&head, bytes)
            {
                return match map_collab_payload_error(error, "ydoc.update fails replay parity") {
                    SyncError::InvalidInput { .. } => Ok(ReleasedDecision::Admitted(binding)),
                    hard => Err(hard),
                };
            }
            destructive
        }
    };
    Ok(if destructive {
        ReleasedDecision::Held {
            binding,
            head_pending: head.has_pending_dependencies(),
        }
    } else {
        ReleasedDecision::Admitted(binding)
    })
}

/// The feed a deferred Y.Doc update recorded when it was queued.
#[derive(Debug, Clone)]
struct DeferredFeed {
    ingress_kind: String,
    relay_namespace: Option<String>,
    replication_epoch: Option<String>,
    stream_identity: Option<String>,
}

/// [`released_decision`] for a deferred update a drain replays, under the
/// feed the row recorded, never the current configuration. A local row
/// arrived on this replica's own feed. A row whose feed was never recorded
/// is held on a protected lineage whatever it does: nothing shows the feed
/// it came from, so its binding names no namespace.
#[allow(clippy::too_many_arguments)]
fn drain_decision(
    tx: &rusqlite::Connection,
    key: &DocKey,
    lineage: &str,
    feed: &DeferredFeed,
    origin_id: &str,
    origin_seq: i64,
    relay_seq: Option<i64>,
    tails: &ReleasedTails,
    incoming: Incoming<'_>,
) -> Result<ReleasedDecision, SyncError> {
    let (coordinate, identified) =
        deferred_coordinate(tx, key, feed, origin_id, origin_seq, relay_seq)?;
    let incoming = if feed.ingress_kind == "legacy-unknown" {
        Incoming::Replacement
    } else {
        incoming
    };
    let decision = released_decision(tx, key, lineage, &coordinate, tails, incoming)?;
    if matches!(decision, ReleasedDecision::Unprotected) {
        return Ok(decision);
    }
    bindable(identified, coordinate.relay_seq)?;
    Ok(decision)
}

/// The coordinate a queued update's recorded `feed` names, and whether the
/// replica has a sync identity. A row whose feed was never recorded names
/// no namespace. A relay position below 1 is none.
fn deferred_coordinate(
    tx: &rusqlite::Connection,
    key: &DocKey,
    feed: &DeferredFeed,
    origin_id: &str,
    origin_seq: i64,
    relay_seq: Option<i64>,
) -> Result<(IncomingCoordinate, bool), SyncError> {
    let current: Option<(String, String)> = tx
        .query_row(
            "SELECT replication_epoch,stream_identity FROM sync_identity WHERE workspace_id=?1",
            [&key.workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let hosted = feed.ingress_kind == "hosted";
    let identified = current.is_some();
    let (replication_epoch, stream_identity) =
        match (hosted, &feed.replication_epoch, &feed.stream_identity) {
            (true, Some(epoch), Some(stream)) => (epoch.clone(), stream.clone()),
            _ => current.unwrap_or_default(),
        };
    let coordinate = IncomingCoordinate {
        relay_namespace: feed.relay_namespace.clone().filter(|_| hosted),
        replication_epoch,
        stream_identity,
        origin_id: origin_id.to_owned(),
        origin_seq,
        relay_seq: relay_seq.filter(|seq| *seq > 0).unwrap_or_default(),
    };
    Ok((coordinate, identified))
}

/// Whether a protected lineage's hold can bind the row at `relay_seq` on a
/// replica that is `identified`: a binding names the replica's feed and a
/// relay position from 1.
fn bindable(identified: bool, relay_seq: i64) -> Result<(), SyncError> {
    if !identified {
        return Err(local_corruption(
            "a protected lineage's replica has no sync identity",
        ));
    }
    if relay_seq <= 0 {
        return Err(SyncError::RetryableState {
            reason: "a row held for a released lineage has no relay sequence",
        });
    }
    Ok(())
}

/// Persist `hold` for the document its binding names, unless its row
/// already records exactly that hold: a hold persisted again would count a
/// commit, and no pass could ever commit. Answers whether the row records
/// the hold now.
fn persist_released_hold(
    store: &mut EngineStore,
    hold: &crate::HostedHold,
    faults: &dyn FaultInjector,
) -> Result<bool, SyncError> {
    let crate::HostedHold::ReleasedLineageUnsettled {
        binding,
        continuation,
        binding_stale,
    } = hold
    else {
        return Ok(false);
    };
    let persisted = store.write_with(faults, |tx| {
        if crate::hosted::recorded_hold(tx, &binding.workspace_id, &binding.object_id)?.as_ref()
            == Some(hold)
        {
            return Ok(true);
        }
        crate::hosted::hold_released_in_tx(tx, binding, *continuation, *binding_stale)
    })?;
    match persisted {
        TxnOutcome::Committed(stored) => Ok(stored),
        TxnOutcome::Crashed { .. } => Err(SyncError::FaultCrash),
    }
}

/// Why a hosted replica defers nothing its trusted configuration names no
/// feed for: the row stays unacknowledged before the cursor.
pub(crate) const HOSTED_DEFERRAL_UNNAMED: &str = "a hosted deferral has no trusted feed";

/// Queue `op`, a `ydoc.update` of `key`'s `lineage_claim_id`, for a later
/// drain, in the transaction that acknowledges it. A hosted replica's row
/// records the feed it arrived on: the trusted `relay_namespace`, the
/// replica's epoch and stream, and its relay position from 1. Any other
/// replica's row is local. A row already queued keeps the feed it recorded;
/// one its feed cannot describe fails rather than queueing nothing.
pub(crate) fn defer_ydoc_update_in_tx(
    tx: &Connection,
    key: &DocKey,
    op: &ReplicationEnvelope,
    lineage_claim_id: &str,
    relay_seq: i64,
    relay_namespace: Option<&str>,
) -> Result<(), SyncError> {
    // Retained work whose feed was never recorded moves queues as it is.
    let feed = if retained_unrecorded(tx, op)? {
        ("legacy-unknown", None, None, None)
    } else if crate::hosted::is_hosted(tx, &key.workspace_id)? {
        let identity: Option<(String, String)> = tx
            .query_row(
                "SELECT replication_epoch,stream_identity FROM sync_identity WHERE workspace_id=?1",
                [&key.workspace_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        match (
            relay_namespace.filter(|namespace| !namespace.is_empty()),
            identity,
        ) {
            (Some(namespace), Some((epoch, stream))) if relay_seq > 0 => {
                ("hosted", Some(namespace), Some(epoch), Some(stream))
            }
            _ => {
                return Err(SyncError::RetryableState {
                    reason: HOSTED_DEFERRAL_UNNAMED,
                });
            }
        }
    } else {
        ("local", None, None, None)
    };
    tx.execute(
        "INSERT INTO ydoc_deferred_updates \
         (workspace_id,version_id,object_id,origin_id,origin_seq,recorded_at_ms,lineage_claim_id, \
          relay_seq,ingress_kind,relay_namespace,replication_epoch,stream_identity) \
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12) ON CONFLICT DO NOTHING",
        params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            op.origin_id,
            op.origin_seq,
            op.recorded_at_ms,
            lineage_claim_id,
            relay_seq,
            feed.0,
            feed.1,
            feed.2,
            feed.3
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

/// Whether `op` is retained relay work that recorded no feed: a row from
/// before feeds were recorded. New ingress never writes one.
fn retained_unrecorded(conn: &Connection, op: &ReplicationEnvelope) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM relay_deferred_ops WHERE workspace_id=?1 \
         AND origin_id=?2 AND origin_seq=?3 AND ingress_kind='legacy-unknown')",
        params![op.workspace_id, op.origin_id, op.origin_seq],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

pub(crate) fn protection_failure(
    error: dohc_engine_collab::live_update_application::ApplicationError,
) -> SyncError {
    use dohc_engine_collab::live_update_application::ApplicationError;
    match error {
        ApplicationError::Storage(error) => SyncError::Storage(error),
        ApplicationError::Collab(error) => map_collab_hard_error(error),
        ApplicationError::Cancelled => SyncError::Cancelled,
        _ => local_corruption("released lineage evidence does not read"),
    }
}

/// Whether `binding` names an archived lineage of its document rather than
/// the head's.
pub(crate) fn names_archived_lineage(
    conn: &Connection,
    binding: &ReleasedLineageBinding,
) -> Result<bool, SyncError> {
    let doc = DocKey {
        workspace_id: binding.workspace_id.clone(),
        version_id: binding.main_version_id.clone(),
        object_id: binding.object_id.clone(),
    };
    let head = dohc_engine_collab::read_marker_in(conn, &doc)
        .map_err(map_collab_hard_error)?
        .and_then(|marker| marker.lineage_claim_id);
    if head.as_deref() == Some(binding.lineage_claim_id.as_str()) {
        return Ok(false);
    }
    inactive_lineage_exists(conn, &doc, &binding.lineage_claim_id)
}

/// Whether `binding` still names what its held row would change: the
/// document's lineage, path, restore generation and head, or the archived
/// lineage it names and the state its archive keeps, the replica's feed, and
/// every protected tail with its retained work, as `conn` reads them now.
/// [`SyncError::ValidationPending`] while those tails wait for validation.
pub(crate) fn released_binding_current(
    conn: &rusqlite::Connection,
    binding: &ReleasedLineageBinding,
    tails: &ReleasedTails,
) -> Result<bool, SyncError> {
    use dohc_engine_collab::live_update_application::{Protection, ProtectionKey, protection};
    let doc = DocKey {
        workspace_id: binding.workspace_id.clone(),
        version_id: binding.main_version_id.clone(),
        object_id: binding.object_id.clone(),
    };
    let lineage = dohc_engine_collab::read_marker_in(conn, &doc)
        .map_err(map_collab_hard_error)?
        .and_then(|marker| marker.lineage_claim_id);
    let feed: Option<(String, String)> = conn
        .query_row(
            "SELECT replication_epoch,stream_identity FROM sync_identity WHERE workspace_id=?1",
            [&doc.workspace_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let incoming = &binding.incoming;
    if feed
        .as_ref()
        .map(|(epoch, stream)| (epoch.as_str(), stream.as_str()))
        != Some((&incoming.replication_epoch, &incoming.stream_identity))
    {
        return Ok(false);
    }
    if lineage.as_deref() != Some(binding.lineage_claim_id.as_str()) {
        let archived = &binding.lineage_claim_id;
        if !inactive_lineage_exists(conn, &doc, archived)? {
            return Ok(false);
        }
        return Ok(match archived_protection(conn, &doc, archived, tails)? {
            Some(protected) => {
                *archived_binding(conn, &doc, archived, incoming.clone(), protected)? == *binding
            }
            None => false,
        });
    }
    let key = ProtectionKey {
        doc: &doc,
        lineage_claim_id: &binding.lineage_claim_id,
        incoming,
    };
    match protection(conn, &key, tails).map_err(protection_failure)? {
        Protection::Protected { binding: now, .. } => Ok(*now == *binding),
        Protection::Unprotected => Ok(false),
        Protection::Pending(pending) => Err(SyncError::ValidationPending(pending)),
    }
}

/// [`hold_released_lineage`] for an imported file operation on `key`'s
/// current lineage, if it has one.
pub(crate) fn hold_released_file_operation(
    tx: &rusqlite::Connection,
    key: &DocKey,
    op: &ReplicationEnvelope,
    relay_namespace: Option<&str>,
    tails: &ReleasedTails,
    incoming: Incoming<'_>,
) -> Result<Option<Box<ReleasedLineageBinding>>, SyncError> {
    let Some(lineage) = dohc_engine_collab::read_marker_in(tx, key)
        .map_err(map_collab_hard_error)?
        .and_then(|marker| marker.lineage_claim_id)
    else {
        return Ok(None);
    };
    hold_released_lineage(
        tx,
        key,
        &lineage,
        op,
        op.relay_seq,
        relay_namespace,
        tails,
        incoming,
    )
}

/// The durable file head that must remain canonical after a non-Y.Doc
/// mutation commits.
pub enum ResultingHead<'a> {
    Text { path: &'a str, text: &'a str },
    BinaryOrAbsent,
}

/// A folder move must check durable owner bindings, including owners that
/// have never queued an update. Closing a session does not end adoption;
/// releasing its activation does.
pub fn ensure_no_adopted_owner_under_path(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<(), SyncError> {
    let adopted: bool = conn
        .query_row(
            &format!(
                "SELECT EXISTS(SELECT 1 FROM {CURRENT_ACTIVATIONS}
         WHERE workspace_id=?1 AND main_version_id=?2
           AND (json_extract(binding_json,'$.currentPath')=?3
             OR substr(json_extract(binding_json,'$.currentPath'),1,length(?3)+1)=?3||'/'))"
            ),
            params![workspace_id, version_id, path],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if adopted {
        return Err(SyncError::LiveDocumentBindingActive);
    }
    Ok(())
}

/// Why a folder move must wait: a page under the folder is live on this
/// computer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LivePageUnderFolder {
    /// This computer hosts the page: its activation is current.
    Hosted,
    /// This computer owns the page: it has an owner binding.
    Owned,
}

/// The live page a move of `folder` would split, if any. A folder move
/// changes no Y.Doc, so nothing refuses it later: the watcher then retires
/// the moved page, deleting its Y.Doc and sending a delete. An owned page
/// is found by its head's path, which a rename keeps current, and only
/// strictly under the folder.
pub fn live_page_under_folder(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    folder: &str,
) -> Result<Option<LivePageUnderFolder>, SyncError> {
    match ensure_no_adopted_owner_under_path(conn, workspace_id, version_id, folder) {
        Err(SyncError::LiveDocumentBindingActive) => return Ok(Some(LivePageUnderFolder::Hosted)),
        other => other?,
    }
    let owned: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_owner_bindings b
               JOIN snapshots s ON s.workspace_id=b.workspace_id
                 AND s.version_id=b.main_version_id AND s.object_id=b.object_id
             WHERE b.workspace_id=?1 AND b.main_version_id=?2
               AND substr(s.path,1,length(?3)+1)=?3||'/')",
            params![workspace_id, version_id, folder],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    Ok(owned.then_some(LivePageUnderFolder::Owned))
}

/// Whether this computer owns the page at `path`: its head's object has an
/// owner binding. A rename would leave the binding's path behind.
pub fn live_page_owned(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_owner_bindings b
           JOIN snapshots s ON s.workspace_id=b.workspace_id
             AND s.version_id=b.main_version_id AND s.object_id=b.object_id
         WHERE b.workspace_id=?1 AND b.main_version_id=?2 AND s.path=?3)",
        params![workspace_id, version_id, path],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

fn ensure_adopted_owner_binding_unchanged(
    conn: &Connection,
    key: &DocKey,
    resulting_path: Option<&str>,
) -> Result<(), SyncError> {
    let changes_binding: bool = conn
        .query_row(
            &format!(
                "SELECT EXISTS(SELECT 1 FROM {CURRENT_ACTIVATIONS}
         WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3
           AND (?4 IS NULL OR json_extract(binding_json,'$.currentPath') IS NOT ?4))"
            ),
            params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                resulting_path
            ],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if changes_binding {
        return Err(SyncError::LiveDocumentBindingActive);
    }
    Ok(())
}

pub(crate) fn require_unfenced_lineage(conn: &Connection, key: &DocKey) -> Result<(), SyncError> {
    dohc_engine_collab::live_update_application::require_restore_open(conn, key).map_err(|error| {
        match error {
            CollabError::RestoreFenced => SyncError::InvalidInput {
                reason: "live document is stopped",
            },
            other => map_collab_hard_error(other),
        }
    })
}

pub(crate) fn retire_complete_ydoc_lineage_in_tx(
    tx: &rusqlite::Transaction<'_>,
    complete: &CompleteYdocLineage,
) -> Result<(), SyncError> {
    let key = &complete.key;
    dohc_engine_collab::author_coverage::reset_in(tx, key, false).map_err(map_collab_hard_error)?;
    ensure_adopted_owner_binding_unchanged(tx, key, None)?;
    require_unfenced_lineage(tx, key)?;
    let changed_at_ms: i64 = tx
        .query_row(
            "SELECT updated_at_ms FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .unwrap_or(0);
    dohc_engine_collab::owner_outbox::retirement::close_retired_in_tx(tx, key, changed_at_ms)
        .map_err(map_owner_retirement_error)?;
    for statement in [
        "DELETE FROM ydoc_updates WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        "DELETE FROM ydoc_snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        "DELETE FROM ydoc_deferred_updates \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        "DELETE FROM ydoc_base_relay_candidates \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        "DELETE FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
    ] {
        tx.execute(
            statement,
            params![key.workspace_id, key.version_id, key.object_id],
        )
        .map_err(SyncError::persist)?;
    }
    Ok(())
}

pub(crate) fn map_owner_retirement_error(
    error: dohc_engine_collab::owner_outbox::OwnerOutboxError,
) -> SyncError {
    match error {
        dohc_engine_collab::owner_outbox::OwnerOutboxError::Storage(storage) => {
            SyncError::Storage(storage)
        }
        error => SyncError::corrupt(error),
    }
}

/// A lineage this machine retired when it deleted a note, rebuilt from its
/// base and every update logged for it. Nothing is installed until
/// [`RetiredLineage::reinstall_in_tx`].
pub(crate) struct RetiredLineage {
    content_kind: ContentKind,
    base: Vec<u8>,
    base_origin: dohc_engine_collab::LoggedBaseOrigin,
    updates: Vec<LoggedUpdate>,
    doc: dohc_engine_collab::Ydoc,
}

impl RetiredLineage {
    /// Whether the rebuilt lineage holds exactly the state these hashes name.
    pub(crate) fn has_state(&self, state_vector_sha256: &str, delete_set_sha256: &str) -> bool {
        hex_sha256(&self.doc.encode_state_vector()) == state_vector_sha256
            && hex_sha256(&self.doc.encode_delete_set()) == delete_set_sha256
    }

    /// Install the rebuilt lineage and drop the updates that waited for it.
    pub(crate) fn reinstall_in_tx(
        self,
        tx: &rusqlite::Transaction<'_>,
        key: &DocKey,
        now_ms: i64,
    ) -> Result<(), SyncError> {
        dohc_engine_collab::reinstall_lineage_in_tx(
            tx,
            key,
            self.content_kind,
            &self.base,
            &self.base_origin,
            &self.updates,
            now_ms,
        )
        .map_err(map_collab_hard_error)?;
        tx.execute(
            "DELETE FROM ydoc_deferred_updates WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
        )
        .map_err(SyncError::persist)?;
        Ok(())
    }
}

/// Rebuild the lineage this machine retired when it deleted a note the other
/// machine kept editing: `claim`, else the one its waiting updates name, else
/// the newest one it logged for the note. A proven gap refuses for good, so a
/// partial lineage is never installed. Updates still waiting for another
/// lineage leave it retryable.
pub(crate) fn retired_lineage_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    claim: Option<&str>,
) -> Result<RetiredLineage, SyncError> {
    let refused = || SyncError::SyncedDeletionRevivalRefused;
    let bound = dohc_engine_domain::is_collection_record_bound_in_tx(
        tx,
        &key.workspace_id,
        &key.version_id,
        &key.object_id,
    )
    .map_err(map_domain_hard_error)?;
    let (claims, waiting, unlogged): (i64, Option<String>, bool) = tx
        .query_row(
            "SELECT COUNT(DISTINCT lineage_claim_id),MIN(lineage_claim_id), \
             COALESCE(MAX(ingress_kind!='local' OR lineage_replacement_json IS NOT NULL \
               OR NOT EXISTS(SELECT 1 FROM replication_log r WHERE r.workspace_id=d.workspace_id \
                 AND r.origin_id=d.origin_id AND r.origin_seq=d.origin_seq \
                 AND r.op_kind='ydoc.update' AND r.apply_disposition='applied')),0) \
             FROM ydoc_deferred_updates d WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(SyncError::corrupt)?;
    if bound || unlogged {
        return Err(refused());
    }
    if claims > 1 || claim.is_some_and(|claim| waiting.as_deref().is_some_and(|w| w != claim)) {
        return Err(SyncError::RetryableState {
            reason: "ydoc-deferred-updates-pending",
        });
    }
    let claim = match (claim, waiting) {
        (Some(claim), _) => claim.to_owned(),
        (None, Some(waiting)) => waiting,
        (None, None) => newest_logged_claim(tx, key)?.ok_or_else(refused)?,
    };
    if inactive_lineage_exists(tx, key, &claim)? {
        return Err(refused());
    }
    let (base, updates) = logged_lineage(tx, key, &claim)?;
    let (base_origin, content_kind, base) = base.ok_or_else(refused)?;
    dohc_engine_collab::IncomingBase::new(&base)
        .doc()
        .map_err(|_| refused())?;
    let content_kind = ContentKind::parse(&content_kind).map_err(|_| refused())?;
    // The log may hold an update before one it builds on, so only the end
    // state must be complete.
    let entries: Vec<_> = updates.iter().map(|(_, _, bytes)| bytes.clone()).collect();
    let replay =
        dohc_engine_collab::apply_replay_validated_batch(&base, &entries).map_err(|_| refused())?;
    if replay.outcomes.iter().any(Result::is_err) || replay.doc.has_pending_dependencies() {
        return Err(refused());
    }
    Ok(RetiredLineage {
        content_kind,
        base,
        base_origin,
        updates,
        doc: replay.doc,
    })
}

/// The newest lineage this machine logged for `key`, from an editor change or
/// a resolution's successor, that it has not archived.
fn newest_logged_claim(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
) -> Result<Option<String>, SyncError> {
    tx.query_row(
        &format!(
            "SELECT claim FROM (SELECT rowid AS position, \
               json_extract(payload_json,'$.lineageClaimId') AS claim FROM replication_log \
               WHERE workspace_id=?1 AND op_kind='ydoc.update' AND apply_disposition='applied' \
                 AND json_extract(payload_json,'$.versionId')=?2 \
                 AND json_extract(payload_json,'$.objectId')=?3 \
             UNION ALL SELECT rowid, \
               json_extract(payload_json,'$.lineageTransition.successor.lineageClaimId') \
               FROM replication_log WHERE {LOGGED_SUCCESSORS}) \
             WHERE claim IS NOT NULL AND claim NOT IN (SELECT lineage_claim_id \
               FROM ydoc_inactive_lineages WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3) \
             ORDER BY position DESC LIMIT 1"
        ),
        params![key.workspace_id, key.version_id, key.object_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

type LoggedBase = (dohc_engine_collab::LoggedBaseOrigin, String, Vec<u8>);
type LoggedUpdate = dohc_engine_collab::LoggedUpdate;

/// What this machine logged for `claim`: its base, from a base update or a
/// resolution that installed it as a successor, and every other update in log
/// order. An entry without its bytes refuses.
fn logged_lineage(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    claim: &str,
) -> Result<(Option<LoggedBase>, Vec<LoggedUpdate>), SyncError> {
    let refused = || SyncError::SyncedDeletionRevivalRefused;
    let mut statement = tx
        .prepare(
            "SELECT origin_id,origin_seq,payload_json FROM replication_log \
             WHERE workspace_id=?1 AND op_kind='ydoc.update' AND apply_disposition='applied' \
               AND json_extract(payload_json,'$.versionId')=?2 \
               AND json_extract(payload_json,'$.objectId')=?3 \
               AND json_extract(payload_json,'$.lineageClaimId')=?4 ORDER BY rowid",
        )
        .map_err(SyncError::corrupt)?;
    let rows = statement
        .query_map(
            params![key.workspace_id, key.version_id, key.object_id, claim],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<(String, i64, String)>, _>>()
        .map_err(SyncError::corrupt)?;
    let mut base = None;
    let mut updates = Vec::new();
    for (origin_id, origin_seq, payload_json) in rows {
        let payload: YdocUpdatePayload =
            serde_json::from_str(&payload_json).map_err(SyncError::corrupt)?;
        let bytes = get_binary_blob(tx, &payload.update_blob_sha256)
            .map_err(SyncError::Storage)?
            .filter(|bytes| hex_sha256(bytes) == payload.update_blob_sha256)
            .ok_or_else(refused)?;
        if !payload.is_base_state {
            let actor = payload.actor_origin_id.or(Some(origin_id));
            updates.push((actor, payload.attribution, bytes));
        } else if payload.update_blob_sha256 != claim {
            return Err(refused());
        } else if base.is_none() {
            let origin = dohc_engine_collab::LoggedBaseOrigin::Update {
                origin_id,
                origin_seq,
            };
            base = Some((origin, payload.content_kind, bytes));
        }
    }
    if base.is_none() {
        base = logged_successor_base(tx, key, claim)?;
    }
    Ok((base, updates))
}

/// The base a logged resolution of `key` installed as its successor `claim`.
fn logged_successor_base(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    claim: &str,
) -> Result<Option<LoggedBase>, SyncError> {
    let resolution: Option<(String, String)> = tx
        .query_row(
            &format!(
                "SELECT json_extract(payload_json,'$.lineageTransition.predecessorClaimId'), \
                   json_extract(payload_json,'$.lineageTransition.successor.contentKind') \
                 FROM replication_log WHERE {LOGGED_SUCCESSORS} \
                   AND json_extract(payload_json,'$.lineageTransition.successor.lineageClaimId')=?4 \
                 ORDER BY rowid LIMIT 1"
            ),
            params![key.workspace_id, key.version_id, key.object_id, claim],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some((parent_claim_id, content_kind)) = resolution else {
        return Ok(None);
    };
    // A successor's claim is the address of its base.
    let bytes = get_binary_blob(tx, claim)
        .map_err(SyncError::Storage)?
        .filter(|bytes| hex_sha256(bytes) == claim)
        .ok_or(SyncError::SyncedDeletionRevivalRefused)?;
    let origin = dohc_engine_collab::LoggedBaseOrigin::Successor { parent_claim_id };
    Ok(Some((origin, content_kind, bytes)))
}

/// Drop the local bases still waiting to learn their relay position.
///
/// Called once the lineage's position is known from a pulled base, or when the
/// lineage is gone. The pull resolves pending positions before it applies a
/// page, so a local base still pending then has not reached the relay, and the
/// relay will order it after every base the page holds.
fn clear_base_relay_candidates_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
) -> Result<(), SyncError> {
    tx.execute(
        "DELETE FROM ydoc_base_relay_candidates          WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        params![key.workspace_id, key.version_id, key.object_id],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

/// A document's active base whose coordinates the relay log held none of
/// after the pull fetched its pages, so the relay can admit it only after
/// every base the pull holds.
#[derive(Debug, Clone)]
pub(crate) struct UnadmittedBase {
    pub(crate) lineage_claim_id: String,
    pub(crate) candidates: Vec<(String, i64)>,
}

pub(crate) type UnadmittedBases = std::collections::HashMap<DocKey, UnadmittedBase>;

/// Record the active base's absence before an arriving base claims the
/// document, when that base is still `unadmitted` and has no relay position.
/// The relay admits it only after the arriving base. Call this only in the
/// transaction that claims the arriving base, so the absence lasts only when
/// that base installs.
fn order_unadmitted_base_last_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    unadmitted: &UnadmittedBase,
    now_ms: i64,
) -> Result<(), SyncError> {
    let waiting = dohc_engine_collab::read_marker_in(tx, key)
        .map_err(map_collab_hard_error)?
        .is_some_and(|marker| {
            marker.lineage_claim_status == dohc_engine_collab::LineageClaimStatus::Exact
                && marker.lineage_claim_id.as_ref() == Some(&unadmitted.lineage_claim_id)
                && marker.base_relay_seq.is_none()
                && !marker.base_relay_confirmed_absent
        });
    if waiting {
        confirm_base_absent_in_tx(
            tx,
            key,
            &unadmitted.lineage_claim_id,
            &unadmitted.candidates,
            now_ms,
        )?;
    }
    Ok(())
}

const QUEUED_BASE_ORDER_KIND: &str = "sync-ydoc-base-order";

fn queued_base_order_id(workspace_id: &str, origin_id: &str, origin_seq: i64) -> String {
    let coordinate = format!("{workspace_id}\0{origin_id}\0{origin_seq}");
    format!(
        "{QUEUED_BASE_ORDER_KIND}:{}",
        dohc_engine_storage::hex_sha256(coordinate.as_bytes())
    )
}

/// Keep the pull's proof beside a base it queues, for the drain that claims
/// it. The drain may run before the local base is sent, when nothing else
/// says which of the two came first. The proof holds only for the sync
/// identity it was made under: recovering this origin renames the local base
/// and learns the relay's order again.
fn keep_queued_base_order_in_tx(
    tx: &rusqlite::Transaction<'_>,
    op: &ReplicationEnvelope,
    unadmitted: &UnadmittedBase,
) -> Result<(), SyncError> {
    let Some(identity) = base_order_identity_in_tx(tx, &op.workspace_id)? else {
        return Ok(());
    };
    let proof = serde_json::json!([identity, unadmitted.lineage_claim_id, unadmitted.candidates])
        .to_string();
    tx.execute(
        "INSERT INTO engine_requests \
         (request_id,payload_hash,result_seq,committed_at,kind) \
         VALUES (?1,?2,?3,?4,?5) ON CONFLICT DO NOTHING",
        params![
            queued_base_order_id(&op.workspace_id, &op.origin_id, op.origin_seq),
            proof,
            op.origin_seq,
            op.recorded_at_ms,
            QUEUED_BASE_ORDER_KIND,
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

/// This device's origin, then the relay's epoch and stream.
type BaseOrderIdentity = (String, String, String);

fn base_order_identity_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
) -> Result<Option<BaseOrderIdentity>, SyncError> {
    tx.query_row(
        "SELECT origin_id,replication_epoch,stream_identity FROM sync_identity \
         WHERE workspace_id=?1",
        [workspace_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

/// The local base a pull proved the relay orders after this queued base.
/// `None` when the proof was made under another sync identity.
fn queued_base_order_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    origin_id: &str,
    origin_seq: i64,
) -> Result<Option<UnadmittedBase>, SyncError> {
    let proof: Option<String> = tx
        .query_row(
            "SELECT payload_hash FROM engine_requests WHERE request_id=?1 AND kind=?2",
            params![
                queued_base_order_id(workspace_id, origin_id, origin_seq),
                QUEUED_BASE_ORDER_KIND
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some(proof) = proof else {
        return Ok(None);
    };
    let (proved_under, lineage_claim_id, candidates): (BaseOrderIdentity, _, _) =
        serde_json::from_str(&proof).map_err(SyncError::corrupt)?;
    let current = base_order_identity_in_tx(tx, workspace_id)?;
    Ok((current == Some(proved_under)).then_some(UnadmittedBase {
        lineage_claim_id,
        candidates,
    }))
}

/// Record that the relay log holds none of `candidates`, the coordinates of
/// the active lineage's base, and drop the document's candidates. The marker
/// keeps its stored coordinate when that is one of them.
pub(crate) fn confirm_base_absent_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    lineage_claim_id: &str,
    candidates: &[(String, i64)],
    now_ms: i64,
) -> Result<(), SyncError> {
    let stored = dohc_engine_collab::read_marker_in(tx, key)
        .map_err(map_collab_hard_error)?
        .and_then(|marker| marker.base_origin_id.zip(marker.base_origin_seq));
    let (origin_id, origin_seq) = candidates
        .iter()
        .find(|candidate| stored.as_ref() == Some(*candidate))
        .unwrap_or(&candidates[0]);
    dohc_engine_collab::record_base_coordinate_in_tx(
        tx,
        dohc_engine_collab::BaseCoordinateRecord {
            key,
            lineage_claim_id,
            origin_id,
            origin_seq: *origin_seq,
            relay_seq: None,
            now_ms,
        },
    )
    .map_err(map_collab_hard_error)?;
    dohc_engine_collab::mark_base_coordinate_absent_in_tx(
        tx,
        key,
        lineage_claim_id,
        origin_id,
        *origin_seq,
        now_ms,
    )
    .map_err(map_collab_hard_error)?;
    clear_base_relay_candidates_in_tx(tx, key)
}

pub(crate) fn ydoc_lineage_blocks_absent_delete_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
) -> Result<bool, SyncError> {
    let has_durable_state: bool = tx
        .query_row(
            "SELECT EXISTS(
             SELECT 1 FROM ydoc_updates
              WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3
             UNION ALL
             SELECT 1 FROM ydoc_snapshots
              WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3
             UNION ALL
             SELECT 1 FROM ydoc_deferred_updates
              WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3
             UNION ALL
             SELECT 1 FROM ydoc_docs
              WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3
                AND (head_update_seq > 0 OR head_snapshot_seq > 0
                     OR lineage_claim_status <> 'unclaimed')
         )",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !has_durable_state {
        return Ok(false);
    }

    // A deleted scene keeps its complete lineage for rollback and asset
    // authority. An authority tied to a non-record-only delete is durable
    // proof of retained deleted state, not an unmaterialized local draft.
    let retained_scene: bool = tx
        .query_row(
            concat!(
                "SELECT EXISTS(
                 SELECT 1 FROM ydoc_docs d
                 JOIN scene_asset_delete_authorities a
                   ON a.workspace_id=d.workspace_id
                  AND a.version_id=d.version_id
                  AND a.drawing_object_id=d.object_id
                 JOIN moments m
                   ON m.workspace_id=a.workspace_id
                  AND m.version_id=a.version_id
                  AND m.object_id=a.drawing_object_id
                  AND m.moment_id=a.drawing_delete_moment_id
                WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3
                  AND d.content_kind='scene'
                  AND m.operation='delete'
                  AND COALESCE(m.sync_record_only,0)=0
                  AND NOT EXISTS(
                      SELECT 1 FROM moments later
                       WHERE later.workspace_id=m.workspace_id
                         AND later.version_id=m.version_id
                         AND later.object_id=m.object_id
                         AND later.moment_order > m.moment_order
                         AND COALESCE(later.sync_record_only,0)=0
                         AND ",
                dohc_engine_domain::exclude_capture_recovery_sql!("later"),
                "
                  )
             )"
            ),
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    Ok(!retained_scene)
}

enum YdocLineageCompleteness {
    Complete(Option<(dohc_engine_collab::Marker, dohc_engine_collab::Ydoc)>),
    DeferredUpdates,
    PendingDependencies,
}

/// Whether any object in this workspace version needs Y.Doc reconciliation.
///
/// `ydoc_updates` and `ydoc_snapshots` are foreign-key children of
/// `ydoc_docs`, while a pre-base deferred update may exist without a marker.
/// Those are exactly the two roots read by `ydoc_lineage_completeness_in_tx`.
/// A capture-only transaction creates neither, so a false result remains false
/// for every item in that transaction.
pub fn workspace_has_ydoc_state_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
) -> Result<bool, SyncError> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_docs \
         WHERE workspace_id=?1 AND version_id=?2) \
         OR EXISTS(SELECT 1 FROM ydoc_deferred_updates \
         WHERE workspace_id=?1 AND version_id=?2)",
        params![workspace_id, version_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

fn ydoc_lineage_completeness_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
) -> Result<YdocLineageCompleteness, SyncError> {
    let deferred: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if deferred {
        return Ok(YdocLineageCompleteness::DeferredUpdates);
    }
    let Some(marker) =
        dohc_engine_collab::read_marker_in(tx, key).map_err(map_collab_hard_error)?
    else {
        return Ok(YdocLineageCompleteness::Complete(None));
    };
    let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_collab_hard_error)?;
    if doc.has_pending_dependencies() {
        return Ok(YdocLineageCompleteness::PendingDependencies);
    }
    Ok(YdocLineageCompleteness::Complete(Some((marker, doc))))
}

pub(crate) fn ensure_ydoc_lineage_complete_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
) -> Result<CompleteYdocLineage, SyncError> {
    match ydoc_lineage_completeness_in_tx(tx, key)? {
        YdocLineageCompleteness::Complete(state) => Ok(CompleteYdocLineage {
            key: key.clone(),
            state,
        }),
        YdocLineageCompleteness::DeferredUpdates => Err(SyncError::RetryableState {
            reason: "ydoc-deferred-updates-pending",
        }),
        YdocLineageCompleteness::PendingDependencies => Err(SyncError::RetryableState {
            reason: "ydoc-incomplete-lineage",
        }),
    }
}

pub(crate) struct CompleteYdocProjection {
    pub content: Option<String>,
    pub claim_status: dohc_engine_collab::LineageClaimStatus,
}

/// An observed owner's durable Y.Doc contains accepted state. Pending owner
/// edits live in its separate outbox and must not enter ordinary publication.
pub(crate) fn observed_owner_projection_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
) -> Result<
    Option<(
        dohc_engine_collab::owner_outbox::draft::OwnerDraftDescriptor,
        String,
    )>,
    SyncError,
> {
    let Some(owner) = dohc_engine_collab::owner_outbox::draft::descriptor_for_key_in(tx, key)
        .map_err(|error| match error {
            dohc_engine_collab::owner_outbox::OwnerOutboxError::Storage(storage) => {
                SyncError::Storage(storage)
            }
            error @ dohc_engine_collab::owner_outbox::OwnerOutboxError::Corrupt => {
                SyncError::corrupt(error)
            }
            _ => SyncError::LiveDocumentBindingActive,
        })?
    else {
        return Ok(None);
    };
    if owner.binding.current_path != path {
        return Err(SyncError::LiveDocumentBindingActive);
    }
    require_unfenced_lineage(tx, key)?;
    complete_ydoc_projection_in_tx(tx, key)?
        .and_then(|projection| projection.content)
        .map(|projection| Some((owner, projection)))
        .ok_or(SyncError::LiveDocumentBindingActive)
}

/// Inspect one closed lineage after proving that none of its durable updates
/// are deferred or dependency-incomplete.
pub(crate) fn complete_ydoc_projection_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
) -> Result<Option<CompleteYdocProjection>, SyncError> {
    let complete = ensure_ydoc_lineage_complete_in_tx(tx, key)?;
    let Some((marker, doc)) = complete.state.as_ref() else {
        return Ok(None);
    };
    let content = if lineage_has_content(marker) {
        Some(project_ydoc_with_store(tx, key, doc, marker.content_kind)?.content)
    } else {
        None
    };
    Ok(Some(CompleteYdocProjection {
        content,
        claim_status: marker.lineage_claim_status,
    }))
}

/// Reconcile a strict conflict parent with a receiver-local closed lineage.
/// The parent is the replicated operation, so the local CRDT rewrite must not
/// emit a second `ydoc.update`.
pub(crate) fn reconcile_conflict_parent_resulting_head_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    resulting: ResultingHead<'_>,
    actor_origin_id: Option<&str>,
    now_ms: i64,
) -> Result<Option<dohc_engine_domain::CollectionRecordApplyFacts>, SyncError> {
    let complete = ensure_ydoc_lineage_complete_in_tx(tx, key)?;
    match resulting {
        ResultingHead::Text { path, text } => match fold_complete_ydoc_lineage_in_tx(
            tx,
            &complete,
            path,
            text,
            LineageFoldAuthor {
                actor_origin_id,
                ..LineageFoldAuthor::default()
            },
            now_ms,
            LineageFoldCause::ConflictParent,
        )? {
            LineageFold::Folded { facts, .. } => Ok(facts.map(|facts| *facts)),
            LineageFold::NoContent => dohc_engine_domain::index_collection_record_text_in_tx(
                tx,
                &key.workspace_id,
                &key.version_id,
                &key.object_id,
                path,
                text,
                actor_origin_id,
                None,
                now_ms,
            )
            .map_err(map_domain_hard_error),
        },
        ResultingHead::BinaryOrAbsent => {
            retire_complete_ydoc_lineage_in_tx(tx, &complete).map(|()| None)
        }
    }
}

/// Reconcile a locally-originated file mutation with its closed Y.Doc
/// lineage. The generated CRDT update is journaled before the mutation's
/// artifact operation, so every peer applies one canonical rewrite. Returns
/// the collection record fields the mutation changed, if it wrote a bound
/// record's frontmatter: from the lineage's fold, or, when the lineage holds
/// no content, from the record's index against the written text. Also says
/// whether the fold kept unsettled text as a recovered sibling file.
#[allow(clippy::too_many_arguments)]
pub fn reconcile_local_head_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    resulting: ResultingHead<'_>,
    actor_origin_id: Option<&str>,
    attribution: Option<&dohc_engine_domain::ChangeAttribution>,
    moment_id: Option<&str>,
    now_ms: i64,
) -> Result<LocalHeadReconcile, SyncError> {
    let key =
        DocKey::new(workspace_id, version_id, object_id).map_err(|_| SyncError::InvalidInput {
            reason: "Y.Doc lineage coordinates are invalid",
        })?;
    let complete = ensure_ydoc_lineage_complete_in_tx(tx, &key)?;
    reconcile_local_complete_resulting_head_in_tx(
        tx,
        &complete,
        None,
        None,
        resulting,
        actor_origin_id,
        attribution,
        moment_id,
        now_ms,
    )
}

/// [`reconcile_local_head_in_tx`] over capture's pre-mutation lineage, without
/// loading or projecting it again.
pub fn reconcile_prepared_local_head_in_tx(
    tx: &rusqlite::Transaction<'_>,
    prepared: PreparedLocalYdocLineage,
    resulting: ResultingHead<'_>,
    actor_origin_id: Option<&str>,
    attribution: Option<&dohc_engine_domain::ChangeAttribution>,
    moment_id: Option<&str>,
    now_ms: i64,
) -> Result<LocalHeadReconcile, SyncError> {
    reconcile_local_complete_resulting_head_in_tx(
        tx,
        &prepared.complete,
        prepared.projection.as_ref(),
        prepared.prepared.as_ref(),
        resulting,
        actor_origin_id,
        attribution,
        moment_id,
        now_ms,
    )
}

#[allow(clippy::too_many_arguments)]
fn reconcile_local_complete_resulting_head_in_tx(
    tx: &rusqlite::Transaction<'_>,
    complete: &CompleteYdocLineage,
    projection: Option<&dohc_engine_collab::Projection>,
    prepared: Option<&PreparedUpdate>,
    resulting: ResultingHead<'_>,
    actor_origin_id: Option<&str>,
    attribution: Option<&dohc_engine_domain::ChangeAttribution>,
    moment_id: Option<&str>,
    now_ms: i64,
) -> Result<LocalHeadReconcile, SyncError> {
    let key = &complete.key;
    match resulting {
        ResultingHead::Text { path, text } => {
            // The authors of text this write may replace. Read before the
            // supersede below drops a reserved settle attempt's share of them.
            let unsettled_authors = match complete.state.as_ref() {
                Some((marker, _)) if lineage_has_content(marker) => {
                    dohc_engine_collab::author_coverage::reserved_in(tx, key)
                        .map_err(map_collab_hard_error)?
                        .moment_json()
                }
                _ => None,
            };
            // A blocked settlement write must not refuse this head forever.
            dohc_engine_collab::author_coverage::supersede_in(tx, key, now_ms)
                .map_err(map_collab_hard_error)?;
            let folded = fold_projected_complete_ydoc_lineage_in_tx(
                tx,
                complete,
                path,
                text,
                LineageFoldAuthor {
                    actor_origin_id,
                    attribution,
                    moment_id,
                },
                now_ms,
                LineageFoldCause::LocalMutation { unsettled_authors },
                projection,
                prepared,
            )?;
            match folded {
                LineageFold::Folded {
                    facts,
                    recovered_sibling,
                } => Ok(LocalHeadReconcile {
                    facts: facts.map(|facts| *facts),
                    recovered_sibling,
                }),
                LineageFold::NoContent => dohc_engine_domain::index_collection_record_text_in_tx(
                    tx,
                    &key.workspace_id,
                    &key.version_id,
                    &key.object_id,
                    path,
                    text,
                    actor_origin_id,
                    attribution,
                    now_ms,
                )
                .map(|facts| LocalHeadReconcile {
                    facts,
                    recovered_sibling: false,
                })
                .map_err(map_domain_hard_error),
            }
        }
        ResultingHead::BinaryOrAbsent => {
            retire_complete_ydoc_lineage_in_tx(tx, complete).map(|()| LocalHeadReconcile {
                facts: None,
                recovered_sibling: false,
            })
        }
    }
}

/// [`reconcile_local_head_in_tx`] for a caller that reserves no later moment
/// order in the same transaction and needs only the record facts.
#[allow(clippy::too_many_arguments)]
pub fn reconcile_local_resulting_head_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    resulting: ResultingHead<'_>,
    actor_origin_id: Option<&str>,
    attribution: Option<&dohc_engine_domain::ChangeAttribution>,
    now_ms: i64,
) -> Result<Option<dohc_engine_domain::CollectionRecordApplyFacts>, SyncError> {
    reconcile_local_head_in_tx(
        tx,
        workspace_id,
        version_id,
        object_id,
        resulting,
        actor_origin_id,
        attribution,
        None,
        now_ms,
    )
    .map(|reconciled| reconciled.facts)
}

/// Who wrote the text a fold folds in.
#[derive(Clone, Copy, Default)]
pub(crate) struct LineageFoldAuthor<'a> {
    pub(crate) actor_origin_id: Option<&'a str>,
    pub(crate) attribution: Option<&'a dohc_engine_domain::ChangeAttribution>,
    /// The file change whose capture wrote this text. The journaled edit
    /// names it, so a replica can pair the two.
    pub(crate) moment_id: Option<&'a str>,
}

/// Why a fold folds. The cause decides whether the rewrite is journaled and
/// whether unsettled text the fold would discard is kept.
pub(crate) enum LineageFoldCause {
    /// A locally-originated file mutation or conflict resolution over a
    /// closed lineage. Its rewrite is journaled, and text the lineage held
    /// but no artifact ever recorded becomes a recovered sibling file
    /// credited to these authors. A resolution's reviewed sides are already
    /// in History, so only typing added after the review opened is kept.
    LocalMutation { unsettled_authors: Option<String> },
    /// A replicated conflict parent. The parent is the journaled operation,
    /// so the receiver's rewrite is not.
    ConflictParent,
}

impl LineageFoldCause {
    fn journals(&self) -> bool {
        !matches!(self, LineageFoldCause::ConflictParent)
    }
}

fn lineage_has_content(marker: &dohc_engine_collab::Marker) -> bool {
    marker.lineage_claim_status.has_claimed_base()
        || marker.head_update_seq > 0
        || marker.head_snapshot_seq > 0
}

/// Whether an artifact already holds a closed lineage's projection: the
/// lineage settled it, a moment of this file recorded exactly these bytes,
/// or the lineage is still the untouched seed of the file's own bytes.
pub(crate) fn projection_held_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    content: &str,
) -> Result<bool, SyncError> {
    if note_holds_only_mixed_saves_in(tx, key)?
        || dohc_engine_collab::pristine_seed_lineage_source(tx, key)
            .map_err(map_collab_hard_error)?
            .is_some()
    {
        return Ok(true);
    }
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_docs \
           WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND last_settled_sha=?4) \
         OR EXISTS(SELECT 1 FROM moments \
           WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND after_blob_sha256=?4)",
        params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            hex_sha256(content.as_bytes()),
        ],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// What folding a file's text into its Y.Doc lineage did.
pub(crate) enum LineageFold {
    NoContent,
    /// The lineage holds the text now, with the record fields its append
    /// changed, if any. Boxed, since the facts dwarf the empty variant.
    /// `recovered_sibling` says the fold first kept unsettled text as a
    /// recovered sibling file, whose moment took the next global order.
    Folded {
        facts: Option<Box<dohc_engine_domain::CollectionRecordApplyFacts>>,
        recovered_sibling: bool,
    },
}

/// What reconciling a local text head with its lineage did.
pub struct LocalHeadReconcile {
    /// Collection record fields the head changed, if any.
    pub facts: Option<dohc_engine_domain::CollectionRecordApplyFacts>,
    /// The fold kept unsettled text as a recovered sibling file. Its moment
    /// took the next global order, so a caller that reserved later orders in
    /// this transaction must read the high-water mark again.
    pub recovered_sibling: bool,
}

fn pristine_empty_seed_in_tx(
    tx: &rusqlite::Transaction<'_>,
    complete: &CompleteYdocLineage,
) -> Result<bool, SyncError> {
    let key = &complete.key;
    let Some((marker, doc)) = &complete.state else {
        return Ok(false);
    };
    if marker.content_kind != ContentKind::Richdoc
        || marker.head_update_seq != 1
        || marker.head_snapshot_seq != 0
    {
        return Ok(false);
    }
    let pristine: Option<String> = tx
        .query_row(
            "SELECT b.sha256 FROM ydoc_docs d JOIN blobs b ON b.sha256=d.seed_source_sha256 \
         WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3 \
           AND (d.settle_seq=0 OR EXISTS(SELECT 1 FROM moments m \
             WHERE m.workspace_id=?1 AND m.version_id=?2 AND m.object_id=?3 \
               AND m.moment_order=d.settle_seq AND m.after_blob_sha256=b.sha256)) \
           AND (d.last_settled_sha IS NULL OR d.last_settled_sha=b.sha256) \
           AND (SELECT COUNT(*) FROM ydoc_updates u WHERE u.workspace_id=?1 \
             AND u.version_id=?2 AND u.object_id=?3)=1 \
           AND NOT EXISTS(SELECT 1 FROM ydoc_snapshots s WHERE s.workspace_id=?1 \
             AND s.version_id=?2 AND s.object_id=?3 AND s.up_to_seq<>0)",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    Ok(pristine
        .as_deref()
        .map(|sha| text::equals(tx, sha, ""))
        .transpose()
        .map_err(SyncError::corrupt)?
        .unwrap_or(false)
        && project_ydoc_with_store(tx, key, doc, ContentKind::Richdoc)?
            .content
            .is_empty())
}

fn empty_seed_never_replicated_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
) -> Result<bool, SyncError> {
    // The journal retains both outbound and received updates. A queued base is
    // already replication authority, even before it reaches the relay. The
    // marker and candidate rows also retain relay authority after compaction.
    // Owner and live-device bindings provide independent routes to a peer.
    tx.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM replication_log WHERE workspace_id=?1 \
           AND op_kind='ydoc.update' AND json_extract(payload_json,'$.versionId')=?2 \
           AND json_extract(payload_json,'$.objectId')=?3) \
         AND NOT EXISTS(SELECT 1 FROM ydoc_base_relay_candidates WHERE workspace_id=?1 \
           AND version_id=?2 AND object_id=?3) \
         AND NOT EXISTS(SELECT 1 FROM live_device_application_bindings WHERE workspace_id=?1 \
           AND main_version_id=?2 AND object_id=?3) \
         AND NOT EXISTS(SELECT 1 FROM ydoc_owner_bindings WHERE workspace_id=?1 \
           AND main_version_id=?2 AND object_id=?3) \
         AND EXISTS(SELECT 1 FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 \
           AND object_id=?3 AND base_origin_id IS NULL AND base_origin_seq IS NULL \
           AND base_relay_seq IS NULL)",
        params![key.workspace_id, key.version_id, key.object_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Finalize an imported file mutation without creating a second CRDT edit.
/// A text mutation must follow its origin's ordered Y.Doc rewrite; if that
/// rewrite is not present yet, the envelope remains unacknowledged.
pub fn reconcile_imported_resulting_head_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    resulting: ResultingHead<'_>,
    now_ms: i64,
) -> Result<(), SyncError> {
    let key =
        DocKey::new(workspace_id, version_id, object_id).map_err(|_| SyncError::InvalidInput {
            reason: "Y.Doc lineage coordinates are invalid",
        })?;
    let complete = ensure_ydoc_lineage_complete_in_tx(tx, &key)?;
    reconcile_imported_complete_resulting_head_in_tx(tx, &complete, resulting, now_ms)
}

pub(crate) fn reconcile_imported_complete_resulting_head_in_tx(
    tx: &rusqlite::Transaction<'_>,
    complete: &CompleteYdocLineage,
    resulting: ResultingHead<'_>,
    now_ms: i64,
) -> Result<(), SyncError> {
    match resulting {
        ResultingHead::BinaryOrAbsent => retire_complete_ydoc_lineage_in_tx(tx, complete),
        ResultingHead::Text { path, text } => {
            match imported_text_head_in_tx(tx, complete, path, text, None, false, None)? {
                ImportedTextHead::Conflict(_) | ImportedTextHead::Recover(_) => {
                    Err(SyncError::RetryableState {
                        reason: "ydoc-resulting-head-pending",
                    })
                }
                decision => {
                    apply_imported_text_head_in_tx(tx, complete, &decision, path, text, now_ms)
                }
            }
        }
    }
}

pub(crate) enum ImportedTextHead {
    /// The lineage holds no content the text would replace. Settle its
    /// marker to the text, if there is a marker.
    Settle,
    /// No one else can hold the lineage's content. Retire it; the next open
    /// seeds a fresh lineage from the file.
    Retire,
    /// The text continues the head, and the claimed lineage holds exactly
    /// that head. Archive the lineage, so a late update to it becomes a
    /// recovery copy. The next open seeds a fresh lineage from the file.
    Archive {
        claim_id: String,
        state_vector_sha256: String,
        projection_sha256: String,
    },
    /// The lineage holds other content, which a conflict keeps beside the
    /// text. It names the projection to record as the head, or None when the
    /// head already shows the lineage's side.
    Conflict(Option<String>),
    /// A lossy note's projection fails the witness check, so the head keeps
    /// its exact source. A conflict keeps that source beside the text, and a
    /// recovery copy keeps the projection.
    Recover(String),
}

/// Decide what an imported text head does to a closed lineage, before the
/// moment writes anything. `head_sha256` names the head the text meets.
/// Without it, the lineage is never treated as a disposable seed.
/// `continues_head` says the text's predecessor is proven to be that head.
pub(crate) fn imported_text_head_in_tx(
    tx: &rusqlite::Transaction<'_>,
    complete: &CompleteYdocLineage,
    path: &str,
    text: &str,
    head_sha256: Option<&str>,
    continues_head: bool,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
) -> Result<ImportedTextHead, SyncError> {
    let key = &complete.key;
    ensure_adopted_owner_binding_unchanged(tx, key, Some(path))?;
    require_unfenced_lineage(tx, key)?;
    let Some((marker, doc)) = complete.state.as_ref() else {
        return Ok(ImportedTextHead::Settle);
    };
    if !lineage_has_content(marker) {
        return Ok(ImportedTextHead::Settle);
    }
    if note_mixes_saves_in(tx, key)? {
        return Ok(ImportedTextHead::Conflict(None));
    }
    let projection = project_ydoc_with_store(tx, key, doc, marker.content_kind)?;
    if projection.content == text {
        return Ok(ImportedTextHead::Settle);
    }
    // An adopted owner cannot accept an ordinary rewrite.
    // Retain this moment instead of deciding for that owner.
    ensure_adopted_owner_binding_unchanged(tx, key, None)?;
    if marker.content_kind == ContentKind::Scene {
        // The origin of an external scene edit retires its lineage instead
        // of emitting a Markdown rewrite (a scene has no fold). Converge the
        // same way the origin did: the replicated file moment is canonical,
        // the lineage retires, and the next open seeds a fresh scene from
        // the artifact.
        return Ok(ImportedTextHead::Retire);
    }
    let Some(head) = head_sha256 else {
        return Ok(ImportedTextHead::Conflict(None));
    };
    if disposable_seed_in_tx(tx, key, marker, head)? {
        return Ok(ImportedTextHead::Retire);
    }
    if hex_sha256(projection.content.as_bytes()) == head {
        // The lineage holds only the head the text continues, so the text
        // replaces nothing. While this object has an open conflict, the caller
        // holds back a text that doesn't continue its incoming side.
        if continues_head {
            match marker.lineage_claim_status {
                dohc_engine_collab::LineageClaimStatus::Exact
                    if lineage_unbound_in_tx(tx, key)? =>
                {
                    return Ok(ImportedTextHead::Archive {
                        claim_id: marker.lineage_claim_id.clone().ok_or_else(|| {
                            local_corruption("exact Y.Doc lineage has no claim id")
                        })?,
                        state_vector_sha256: hex_sha256(&doc.encode_state_vector()),
                        projection_sha256: head.to_owned(),
                    });
                }
                dohc_engine_collab::LineageClaimStatus::Unclaimed
                    if empty_seed_never_replicated_in_tx(tx, key)? =>
                {
                    return Ok(ImportedTextHead::Retire);
                }
                _ => {}
            }
        }
        return Ok(ImportedTextHead::Conflict(None));
    }
    // A lossy note's projection replaces its exact source only when the
    // witness check finds it keeps the meaning. Otherwise the head keeps
    // that source, the conflict shows it, and a projection History lacks
    // leaves as a recovery copy.
    use dohc_engine_collab::markdown_write_safety;
    if markdown_write_safety::holds(
        &projection.markdown_write_safety,
        projection.witness_source_sha256.as_deref(),
        Some(head),
    ) && !markdown_write_safety::check_witness(doc, key, path, resolver)
        .map_err(map_collab_hard_error)?
    {
        if projection_held_in_tx(tx, key, &projection.content)? {
            return Ok(ImportedTextHead::Conflict(None));
        }
        return Ok(ImportedTextHead::Recover(projection.content));
    }
    Ok(ImportedTextHead::Conflict(Some(projection.content)))
}

/// Settle, retire, or archive the lineage as `decision` says. A conflict
/// leaves it.
pub(crate) fn apply_imported_text_head_in_tx(
    tx: &rusqlite::Transaction<'_>,
    complete: &CompleteYdocLineage,
    decision: &ImportedTextHead,
    path: &str,
    text: &str,
    now_ms: i64,
) -> Result<(), SyncError> {
    match decision {
        ImportedTextHead::Settle if complete.state.is_some() => {
            settle_ydoc_marker_to_text(tx, &complete.key, path, text, now_ms)
        }
        ImportedTextHead::Retire => retire_complete_ydoc_lineage_in_tx(tx, complete),
        ImportedTextHead::Archive {
            claim_id,
            state_vector_sha256,
            projection_sha256,
        } => dohc_engine_collab::archive_active_lineage_in_tx(
            tx,
            &complete.key,
            claim_id,
            state_vector_sha256,
            Some(projection_sha256.as_str()),
            now_ms,
        )
        .map_err(map_collab_hard_error),
        ImportedTextHead::Settle | ImportedTextHead::Conflict(_) | ImportedTextHead::Recover(_) => {
            Ok(())
        }
    }
}

/// Whether no owner or live device binding names the object. An archive
/// would leave a binding naming a lineage that is gone.
fn lineage_unbound_in_tx(tx: &Connection, key: &DocKey) -> Result<bool, SyncError> {
    tx.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM ydoc_owner_bindings WHERE workspace_id=?1 \
           AND main_version_id=?2 AND object_id=?3) \
         AND NOT EXISTS(SELECT 1 FROM live_device_application_bindings WHERE workspace_id=?1 \
           AND main_version_id=?2 AND object_id=?3)",
        params![key.workspace_id, key.version_id, key.object_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether the lineage is still this device's untouched seed of the head,
/// with no copy anywhere else: unclaimed, never journaled, unbound, and
/// under no open conflict. The pristine witness alone also accepts an exact
/// replicated claim, so the claim is checked separately.
fn disposable_seed_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    marker: &dohc_engine_collab::Marker,
    head_sha256: &str,
) -> Result<bool, SyncError> {
    if marker.lineage_claim_status != dohc_engine_collab::LineageClaimStatus::Unclaimed {
        return Ok(false);
    }
    let seed =
        dohc_engine_collab::pristine_seed_lineage_source(tx, key).map_err(map_collab_hard_error)?;
    if seed.as_deref() != Some(head_sha256) {
        return Ok(false);
    }
    Ok(empty_seed_never_replicated_in_tx(tx, key)? && open_sync_conflict_id(tx, key)?.is_none())
}

/// Fold a conflict resolution's chosen text into the object's canonical
/// Y.Doc, inside the resolution's own transaction.
///
/// The invariant, stated once: an open sync conflict on a Y.Doc object
/// freezes the visible head (`project_and_write_in_tx` coalesces the
/// conflict's incoming side instead of writing, or nothing when the question
/// is about two names) and the settle (the daemon
/// refuses with `ydoc-conflict-open`, the same shape as the refusal of
/// the clobbering settle). Resolution lifts the freeze by making the choice
/// durable here — one update that rewrites the lineage's projection to the
/// chosen bytes, journaled when the workspace replicates — in the same
/// transaction that closes the row, so the next inbound delta merges with
/// the choice instead of silently reversing it. Typing neither reviewed
/// side holds leaves as a recovered sibling first, credited to its authors.
///
/// A non-Y.Doc object, a lineage without content, and a projection that
/// already equals the choice are all no-ops.
pub fn fold_resolution_into_ydoc_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    path: &str,
    chosen_text: &str,
    now_ms: i64,
) -> Result<(), SyncError> {
    fold_authored_resolution_in_tx(
        tx,
        &DocKey::new(workspace_id, version_id, object_id).map_err(|_| SyncError::InvalidInput {
            reason: "conflict resolution coordinates are invalid",
        })?,
        path,
        chosen_text,
        LineageFoldAuthor::default(),
        now_ms,
    )
    .map(drop)
}

pub(crate) fn fold_authored_resolution_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    chosen_text: &str,
    author: LineageFoldAuthor<'_>,
    now_ms: i64,
) -> Result<Option<dohc_engine_domain::CollectionRecordApplyFacts>, SyncError> {
    let complete = match ydoc_lineage_completeness_in_tx(tx, key)? {
        YdocLineageCompleteness::Complete(complete) => complete,
        YdocLineageCompleteness::DeferredUpdates => {
            return Err(SyncError::InvalidInput {
                reason: "ydoc-deferred-updates-pending",
            });
        }
        YdocLineageCompleteness::PendingDependencies => {
            return Err(SyncError::InvalidInput {
                reason: "ydoc-incomplete-lineage",
            });
        }
    };
    let complete = CompleteYdocLineage {
        key: key.clone(),
        state: complete,
    };
    // Read before the supersede drops a reserved settle attempt's authors.
    let unsettled_authors = dohc_engine_collab::author_coverage::reserved_in(tx, &complete.key)
        .map_err(map_collab_hard_error)?
        .moment_json();
    dohc_engine_collab::author_coverage::supersede_in(tx, &complete.key, now_ms)
        .map_err(map_collab_hard_error)?;
    match fold_complete_ydoc_lineage_in_tx(
        tx,
        &complete,
        path,
        chosen_text,
        author,
        now_ms,
        LineageFoldCause::LocalMutation { unsettled_authors },
    ) {
        Err(SyncError::InvalidInput {
            reason: "ydoc-resolution-not-representable",
        }) if complete.state.as_ref().is_some_and(|(marker, _)| {
            marker.lineage_claim_status == dohc_engine_collab::LineageClaimStatus::Unclaimed
        }) && empty_seed_never_replicated_in_tx(tx, &complete.key)? =>
        {
            retire_unclaimed_resolution_lineage_in_tx(tx, &complete.key, now_ms).map(|()| None)
        }
        folded => folded.map(|fold| match fold {
            LineageFold::Folded { facts, .. } => facts.map(|facts| *facts),
            LineageFold::NoContent => None,
        }),
    }
}

/// Preserve unreviewed typing before removing a resolution's local-only lineage.
pub(crate) fn retire_unclaimed_resolution_lineage_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    now_ms: i64,
) -> Result<(), SyncError> {
    let complete = ensure_ydoc_lineage_complete_in_tx(tx, key)?;
    if let Some((marker, doc)) = complete.state.as_ref() {
        if marker.content_kind == ContentKind::Scene {
            return Ok(());
        }
        // A bare lineage holds nothing another computer could have, whatever
        // an earlier lineage of this object journaled.
        if marker.lineage_claim_status != dohc_engine_collab::LineageClaimStatus::Unclaimed
            || (lineage_has_content(marker) && !empty_seed_never_replicated_in_tx(tx, key)?)
        {
            return Err(SyncError::RetryableState {
                reason: "ydoc-unsettled-local-lineage",
            });
        }
        let projection = project_ydoc_with_store(tx, key, doc, marker.content_kind)?;
        if !projection.content.is_empty() && !projection_held_in_tx(tx, key, &projection.content)? {
            recover_lineage_side_in_tx(
                tx,
                &complete,
                marker
                    .path
                    .as_deref()
                    .ok_or_else(|| local_corruption("Y.Doc has no path"))?,
                &projection.content,
                now_ms,
            )?;
        }
    }
    retire_complete_ydoc_lineage_in_tx(tx, &complete)
}

pub(crate) fn fold_complete_ydoc_lineage_in_tx(
    tx: &rusqlite::Transaction<'_>,
    complete: &CompleteYdocLineage,
    path: &str,
    chosen_text: &str,
    author: LineageFoldAuthor<'_>,
    now_ms: i64,
    cause: LineageFoldCause,
) -> Result<LineageFold, SyncError> {
    fold_projected_complete_ydoc_lineage_in_tx(
        tx,
        complete,
        path,
        chosen_text,
        author,
        now_ms,
        cause,
        None,
        None,
    )
}

#[allow(clippy::too_many_arguments)]
fn fold_projected_complete_ydoc_lineage_in_tx(
    tx: &rusqlite::Transaction<'_>,
    complete: &CompleteYdocLineage,
    path: &str,
    chosen_text: &str,
    author: LineageFoldAuthor<'_>,
    now_ms: i64,
    cause: LineageFoldCause,
    projection: Option<&dohc_engine_collab::Projection>,
    prepared: Option<&PreparedUpdate>,
) -> Result<LineageFold, SyncError> {
    let LineageFoldAuthor {
        actor_origin_id,
        attribution,
        moment_id,
    } = author;
    let key = &complete.key;
    require_resolved_local_settlement(tx, key, now_ms)?;
    ensure_adopted_owner_binding_unchanged(tx, key, Some(path))?;
    require_unfenced_lineage(tx, key)?;
    let Some((marker, doc)) = complete.state.as_ref() else {
        return Ok(LineageFold::NoContent);
    };
    if !lineage_has_content(marker) {
        tx.execute(
            "UPDATE ydoc_docs SET path=?4, updated_at_ms=?5 \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                path,
                now_ms,
            ],
        )
        .map_err(SyncError::persist)?;
        return Ok(LineageFold::NoContent);
    }
    let mut record_facts = None;
    let mut recovered_sibling = false;
    // What the rewrite discards. A note that mixes the saves an open question
    // shows holds nothing History lacks, and may be too large to read.
    let loaded_projection;
    let shown = if note_mixes_saves_in(tx, key)? {
        None
    } else if let Some(projection) = projection {
        Some(projection.content.as_str())
    } else {
        loaded_projection = project_ydoc_with_store(tx, key, doc, marker.content_kind)?;
        Some(loaded_projection.content.as_str())
    };
    // Keep this witness from before the rewrite mutates the in-memory doc.
    let pristine_empty = shown == Some("") && pristine_empty_seed_in_tx(tx, complete)?;
    if shown != Some(chosen_text) {
        if marker.content_kind == ContentKind::Scene {
            // A scene has no Markdown fold, and refusing here would roll
            // back the text write that carries an external edit to a closed
            // drawing — the edit would vanish from history and a later
            // materialization could overwrite the file with the older
            // scene. The durable file head is canonical: retire the lineage
            // and let the next open seed a fresh scene from the artifact,
            // exactly like a first open.
            return retire_complete_ydoc_lineage_in_tx(tx, complete).map(|()| {
                LineageFold::Folded {
                    facts: None,
                    recovered_sibling: false,
                }
            });
        }
        // The rewrite below discards this projection. Text no artifact holds
        // leaves as an ordinary sibling file first, in this transaction, so
        // a rollback of the write takes the copy with it.
        if let LineageFoldCause::LocalMutation { unsettled_authors } = &cause
            && let Some(shown) = shown
            && !shown.is_empty()
            && !projection_held_in_tx(tx, key, shown)?
        {
            recovered_sibling = crate::ydoc_recovery::recover_unsettled_local_in_tx(
                tx,
                key,
                marker.lineage_claim_id.as_deref(),
                path,
                shown,
                unsettled_authors.as_deref(),
                now_ms,
            )?
            .is_some();
        }
        let (mut update, source_bound) = match prepared {
            Some(PreparedUpdate::Reader(delta)) => {
                doc.apply(delta).map_err(map_fold_edit_error)?;
                (delta.clone(), false)
            }
            Some(PreparedUpdate::Native(fold)) => {
                if !fold.matches(tx, key, marker, doc, chosen_text)? {
                    return Err(SyncError::RetryableState {
                        reason: "outside-fold-stale",
                    });
                }
                doc.apply(&fold.update).map_err(map_fold_edit_error)?;
                (fold.update.clone(), true)
            }
            None => {
                let retires = pristine_empty && empty_seed_never_replicated_in_tx(tx, key)?;
                // A file that keeps its settled body keeps the body XML. The
                // final proof below checks the retained XML.
                let settled = if retires || marker.content_kind != ContentKind::Richdoc {
                    None
                } else {
                    last_settled_text_in_tx(tx, key)?
                };
                let settled = settled.as_deref();
                let folded = if matches!(cause, LineageFoldCause::ConflictParent)
                    && doc.encode_full_state().len() <= DERIVED_CONFLICT_FOLD_MAX_STATE_BYTES
                {
                    doc.fold_outside_save_derived(marker.content_kind, chosen_text, settled)
                } else {
                    doc.fold_outside_save(marker.content_kind, chosen_text, settled)
                };
                match folded {
                    Err(CollabError::MarkdownNotRepresentable) if retires => {
                        retire_complete_ydoc_lineage_in_tx(tx, complete)?;
                        return Ok(LineageFold::NoContent);
                    }
                    update => (update.map_err(map_fold_edit_error)?, true),
                }
            }
        };
        // Check the delta before projection, which has a separate byte cap.
        if update.len() > dohc_engine_collab::limits::MAX_YDOC_UPDATE_BYTES {
            return Err(SyncError::BlobTooLarge {
                constraint: "MAX_YDOC_UPDATE_BYTES (conflict resolution fold)",
                limit_bytes: dohc_engine_collab::limits::MAX_YDOC_UPDATE_BYTES,
                observed_bytes: update.len(),
            });
        }
        let canonical = doc
            .project(marker.content_kind)
            .map_err(|error| map_projection_error(error, "ydoc projection is invalid"))?;
        // Canonical files use the ordinary rewrite and projection. Only a
        // lexical variant needs source storage, scratch replay, and validation.
        // The frontmatter-only stage already binds this witness.
        // The exact-source projection proof below still applies to both paths.
        if !source_bound
            && marker.content_kind == ContentKind::Richdoc
            && canonical.content != chosen_text
        {
            let source_update = doc
                .preserve_folded_markdown_source(chosen_text)
                .map_err(map_fold_edit_error)?;
            update = dohc_engine_collab::merge_updates(&[update, source_update])
                .map_err(map_fold_edit_error)?;
        }
        // Capture already installed the chosen snapshot here. Peers still
        // hold the lineage's previous settled source, so only that body may
        // use the settled-rule exception. New bodies must pass the strict rule,
        // except in a format-2 note, which keeps any source that rebuilds it.
        let refolded = if canonical.content == chosen_text {
            canonical
        } else {
            doc.settled_markdown(canonical, || last_settled_text_in_tx(tx, key), None)?
        };
        if refolded.content != chosen_text {
            if pristine_empty && empty_seed_never_replicated_in_tx(tx, key)? {
                retire_complete_ydoc_lineage_in_tx(tx, complete)?;
                return Ok(LineageFold::NoContent);
            }
            return Err(SyncError::InvalidInput {
                reason: "ydoc-resolution-not-representable",
            });
        }
        let outcome = dohc_engine_collab::record_update_in_tx(
            tx,
            key,
            &update,
            actor_origin_id,
            attribution,
            now_ms,
        )
        .map_err(map_fold_edit_error)?;
        // Journal only when this workspace actually replicates: a receiver
        // that never enrolled has no sync identity, and its choice needs no
        // peer. `emit_outbound` alone cannot gate this — a claimed lineage
        // exists on identity-less receivers too.
        if cause.journals()
            && marker.lineage_claim_status == dohc_engine_collab::LineageClaimStatus::Exact
            && !outcome.deduped
            && crate::journal::workspace_replicates_with_relay_in_tx(tx, &key.workspace_id)?
        {
            let lineage_claim_id = marker
                .lineage_claim_id
                .as_deref()
                .ok_or_else(|| local_corruption("exact Y.Doc lineage has no claim id"))?;
            let mut payload = crate::ydoc_update_payload(
                key,
                path,
                marker.content_kind,
                &dohc_engine_storage::hex_sha256(&update),
                lineage_claim_id,
                actor_origin_id,
                attribution,
                false,
            );
            if let Some(moment_id) = moment_id {
                payload["momentId"] = serde_json::Value::String(moment_id.to_owned());
            }
            crate::journal::journal_local_op_in_tx(
                tx,
                &key.workspace_id,
                "ydoc.update",
                &payload,
                now_ms,
            )?;
        }
        record_facts = outcome.record_facts;
    }
    // The resolution's head IS the settled artifact now: align the settle
    // expectation so the next session does not refuse ConflictStaleTarget
    // over the very state the user just chose.
    settle_ydoc_marker_to_text(tx, key, path, chosen_text, now_ms)?;
    Ok(LineageFold::Folded {
        facts: record_facts.map(Box::new),
        recovered_sibling,
    })
}

fn settle_ydoc_marker_to_text(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    text: &str,
    now_ms: i64,
) -> Result<(), SyncError> {
    // A verified resulting head replaces this attempt's obsolete disk write.
    // Its committed moment retains credit; advance consumes only the new interval.
    dohc_engine_collab::author_coverage::supersede_in(tx, key, now_ms)
        .map_err(map_collab_hard_error)?;
    // The lineage at its current head projects to `text`, the head it settles
    // to here, so it covers every update up to that head.
    let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
    let settled = Settlement {
        sha256: Some(&sha),
        moment_order: None,
        path: Some(path),
        coverage: Coverage::Head,
    };
    settlement::record_settlement_in(tx, key, &settled, now_ms).map_err(map_collab_hard_error)
}

/// The conflict side that names a text head exactly, as resolution checks it.
fn text_snapshot_side(
    snapshot: &dohc_engine_domain::TextSnapshot,
) -> crate::moment_apply::ConflictSide {
    crate::moment_apply::ConflictSide {
        exists: true,
        path: snapshot.path.clone(),
        object_id: Some(snapshot.object_id.clone()),
        kind: Some(crate::moment_apply::ContentKind::Text),
        digest: Some(snapshot.blob_sha256.clone()),
        updated_at_ms: Some(snapshot.updated_at_ms),
        latest_moment_id: Some(snapshot.latest_moment_id.clone()),
        metadata: Some(crate::moment_apply::Metadata {
            origin: snapshot.metadata_origin.clone(),
            summary: snapshot.metadata_summary.clone(),
            correlation_id: snapshot.metadata_correlation_id.clone(),
        }),
    }
}

#[allow(clippy::too_many_arguments)]
fn open_base_conflict_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    snapshot: &dohc_engine_domain::TextSnapshot,
    content: &str,
    origin_id: &str,
    origin_seq: i64,
    now_ms: i64,
) -> Result<i64, SyncError> {
    let projected_sha = hex_sha256(content.as_bytes());
    put_projection_text_blob(tx, content, &projected_sha)?;
    let incoming_moment_id = ydoc_apply_moment_id(key, path, origin_id, origin_seq);
    let conflict_id = crate::moment_apply::sync_conflict_id(
        &key.workspace_id,
        &key.version_id,
        &key.object_id,
        None,
        Some((
            Some(snapshot.latest_moment_id.as_str()),
            Some(incoming_moment_id.as_str()),
        )),
    );
    let base_side = crate::moment_apply::ConflictSide::absent(path);
    let current_side = text_snapshot_side(snapshot);
    let incoming_side = crate::moment_apply::ConflictSide {
        exists: true,
        path: path.to_owned(),
        object_id: Some(key.object_id.clone()),
        kind: Some(crate::moment_apply::ContentKind::Text),
        digest: Some(projected_sha),
        updated_at_ms: Some(now_ms),
        latest_moment_id: Some(incoming_moment_id.clone()),
        metadata: Some(crate::moment_apply::Metadata {
            origin: "sync".to_owned(),
            summary: None,
            correlation_id: None,
        }),
    };
    let conflicts_opened = crate::moment_apply::open_or_coalesce(
        tx,
        &key.workspace_id,
        crate::moment_apply::OpenConflict {
            version_id: &key.version_id,
            anchor: crate::moment_apply::CoalesceAnchor::SameObject {
                diverging_object_id: &key.object_id,
                incoming_branch_base: None,
            },
            conflict_id: &conflict_id,
            path: &snapshot.path,
            base: &base_side,
            current: &current_side,
            incoming: &incoming_side,
            recorded_at_ms: now_ms,
        },
    )?;
    Ok(conflicts_opened)
}

#[allow(clippy::too_many_arguments)]
fn preserve_base_sides_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    incoming: crate::ydoc_recovery::RecoveryEnvelopeBinding<'_>,
    losing_claim_id: Option<&str>,
    losing_doc: Option<&dohc_engine_collab::Ydoc>,
    losing_projection: Option<&dohc_engine_collab::Projection>,
    losing_authors: Option<&str>,
    last_settled_sha: Option<&str>,
    incoming_content: &str,
    origin_id: &str,
    origin_seq: i64,
    now_ms: i64,
    search_policy: Option<&SearchPolicySnapshot>,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
) -> Result<(Option<i64>, Vec<String>), SyncError> {
    let mut recovered_paths = Vec::new();
    // Equal projections need neither a choice nor a second copy.
    if let (Some(claim), Some(doc), Some(local)) = (losing_claim_id, losing_doc, losing_projection)
        && hex_sha256(local.content.as_bytes()) != hex_sha256(incoming_content.as_bytes())
    {
        if let Some(opened) = conflict_replaced_lineage_in_tx(
            tx,
            key,
            path,
            doc,
            local,
            losing_authors,
            last_settled_sha,
            incoming_content,
            origin_id,
            origin_seq,
            now_ms,
            search_policy,
            resolver,
        )? {
            return Ok((Some(opened), recovered_paths));
        }
        let recovery = crate::ydoc_recovery::recover_lineage_in_tx(
            tx,
            key,
            path,
            incoming,
            claim,
            &local.content,
            losing_authors,
            origin_id,
            origin_seq,
            now_ms,
            search_policy,
        )?;
        recovered_paths.push(recovery.path);
    }
    // A shipped fork snapshot preserves its source metadata in
    // `fork_base_snapshots`. Copy that existing ancestry marker onto
    // the newly claimed target lineage only while the current head is
    // still the exact fork materialization.
    tx.execute(
        "UPDATE ydoc_docs SET last_settled_sha=(
                     SELECT f.blob_sha256 FROM fork_base_snapshots f
                     JOIN snapshots s
                       ON s.workspace_id=f.workspace_id
                      AND s.version_id=f.version_id
                      AND s.object_id=f.object_id
                      AND s.path=f.path
                      AND s.blob_sha256=f.blob_sha256
                      AND s.latest_moment_id=f.latest_moment_id
                    WHERE f.workspace_id=?1 AND f.version_id=?2 AND f.object_id=?3
                      AND f.path=?4 AND f.metadata_origin='ydoc'
                 ) WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3
                       AND last_settled_sha IS NULL",
        params![key.workspace_id, key.version_id, key.object_id, path],
    )
    .map_err(SyncError::persist)?;

    let current = validate_retryable_ydoc_identity(tx, key, path)?;
    let head_settled_by_this_lineage: Option<String> = tx.query_row(
        "SELECT last_settled_sha FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        params![key.workspace_id, key.version_id, key.object_id], |row| row.get(0),
    ).optional().map_err(SyncError::corrupt)?.flatten();
    if let Some(snapshot) = current.snapshot.as_ref() {
        let head_is_preserved = head_settled_by_this_lineage.as_deref()
            == Some(snapshot.blob_sha256.as_str())
            || last_settled_sha == Some(snapshot.blob_sha256.as_str())
            || losing_projection
                .is_some_and(|local| hex_sha256(local.content.as_bytes()) == snapshot.blob_sha256);
        if !head_is_preserved
            && snapshot.blob_sha256 != hex_sha256(incoming_content.as_bytes())
            && open_sync_conflict_id(tx, key)?.is_none()
        {
            let opened = open_base_conflict_in_tx(
                tx,
                key,
                path,
                snapshot,
                incoming_content,
                origin_id,
                origin_seq,
                now_ms,
            )?;
            return Ok((Some(opened), recovered_paths));
        }
    }
    Ok((None, recovered_paths))
}

#[allow(clippy::too_many_arguments)]
fn preserve_incomplete_base_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    payload: &YdocUpdatePayload,
    incoming_base: &dohc_engine_collab::IncomingBase<'_>,
    relay_seq: i64,
    origin_id: &str,
    origin_seq: i64,
    now_ms: i64,
    search_policy: Option<&SearchPolicySnapshot>,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
) -> Result<Option<YdocApplyResult>, SyncError> {
    let Some(marker) =
        dohc_engine_collab::read_marker_in(tx, key).map_err(map_collab_hard_error)?
    else {
        return Ok(None);
    };
    if marker.lineage_claim_id.as_deref() == Some(payload.lineage_claim_id.as_str())
        || (marker.lineage_claim_status == dohc_engine_collab::LineageClaimStatus::Exact
            && !marker.base_relay_confirmed_absent
            && marker.base_relay_seq.is_none_or(|local| local <= relay_seq))
    {
        return Ok(None);
    }
    let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_collab_hard_error)?;
    if !doc.has_pending_dependencies() {
        return Ok(None);
    }
    // Merge the durable updates as wire data: a full-state encode alone omits
    // unresolved insertions and deletions.
    let local_projection = project_ydoc_with_store(tx, key, &doc, marker.content_kind)?;
    let local = &local_projection.content;
    let pending_authors = dohc_engine_collab::author_coverage::reserved_in(tx, key)
        .map_err(map_collab_hard_error)?
        .json();
    let kind = dohc_engine_collab::ContentKind::parse(&payload.content_kind)
        .map_err(map_collab_hard_error)?;
    let incoming_doc = incoming_base
        .doc()
        .map_err(|error| map_base_error(error, BASE_BYTES_INVALID))?;
    let incoming = project_ydoc_with_store(tx, key, incoming_doc, kind)?.content;
    let current = validate_retryable_ydoc_identity(tx, key, &payload.path)?;
    let snapshot = current.snapshot.as_ref();
    let open = open_sync_conflict_id(tx, key)?.is_some();
    let external = snapshot.filter(|snapshot| {
        snapshot.blob_sha256 != hex_sha256(local.as_bytes())
            && snapshot.blob_sha256 != hex_sha256(incoming.as_bytes())
    });
    // The winning lineage owns incoming; the losing projection stays visible.
    let opened = conflict_replaced_lineage_in_tx(
        tx,
        key,
        &payload.path,
        &doc,
        &local_projection,
        (pending_authors != "[]").then_some(pending_authors.as_str()),
        snapshot.map(|snapshot| snapshot.blob_sha256.as_str()),
        &incoming,
        origin_id,
        origin_seq,
        now_ms,
        search_policy,
        resolver,
    )?;
    let local_needs_recovery = !open && opened.is_none() && local != &incoming;
    let mut recovered_paths = Vec::new();
    if open || external.is_some() || local_needs_recovery {
        let preserved = if open || local_needs_recovery {
            local.to_owned()
        } else {
            text::read(tx, &external.unwrap().blob_sha256).map_err(SyncError::corrupt)?
        };
        let recovery = crate::ydoc_recovery::recover_lineage_in_tx(
            tx,
            key,
            &payload.path,
            crate::ydoc_recovery::RecoveryEnvelopeBinding {
                content_kind: &payload.content_kind,
                update_blob_sha256: &payload.update_blob_sha256,
                lineage_claim_id: &payload.lineage_claim_id,
                is_base_state: true,
            },
            if local_needs_recovery {
                marker
                    .lineage_claim_id
                    .as_deref()
                    .unwrap_or(&payload.lineage_claim_id)
            } else {
                &payload.lineage_claim_id
            },
            &preserved,
            ((open || local_needs_recovery) && pending_authors != "[]")
                .then_some(pending_authors.as_str()),
            origin_id,
            origin_seq,
            now_ms,
            search_policy,
        )?;
        recovered_paths.push(recovery.path);
    }
    // A current side the Y.Doc held is already a head moment in History, and
    // it moves with the head. Only an incoming side needs a copy.
    if let Some(conflict_id) = open_sync_conflict_id(tx, key)?
        && !ydoc_holds_current_side_in_tx(tx, &conflict_id)?
    {
        let prior: Option<String> = tx
            .query_row(
                "SELECT b.sha256 FROM conflicts c JOIN blobs b ON b.sha256=c.incoming_blob_sha256 \
            WHERE c.workspace_id=?1 AND c.conflict_id=?2",
                params![key.workspace_id, conflict_id],
                |row| text::from_row(tx, row, 0),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        if let Some(prior) = prior.filter(|prior| prior != &incoming && prior != local) {
            let recovery = crate::ydoc_recovery::create_recovery_in_tx(
                tx,
                key,
                &payload.path,
                marker
                    .lineage_claim_id
                    .as_deref()
                    .unwrap_or(&payload.lineage_claim_id),
                &prior,
                now_ms,
                search_policy,
            )?;
            recovered_paths.push(recovery.path);
        }
    }
    let opened = opened.unwrap_or(0);
    let mut updates = vec![doc.encode_full_state()];
    let mut stmt = tx.prepare(
        "SELECT b.bytes FROM ydoc_updates u JOIN binary_blobs b ON b.sha256=u.update_blob_sha256 \
         WHERE u.workspace_id=?1 AND u.version_id=?2 AND u.object_id=?3 ORDER BY u.seq",
    ).map_err(SyncError::corrupt)?;
    updates.extend(
        stmt.query_map(
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get::<_, Vec<u8>>(0),
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?,
    );
    let retained = dohc_engine_collab::merge_updates(&updates).map_err(map_collab_hard_error)?;
    let full_sha =
        dohc_engine_storage::put_binary_blob(tx, &retained).map_err(SyncError::Storage)?;
    let vector_sha = dohc_engine_storage::put_binary_blob(tx, &doc.encode_state_vector())
        .map_err(SyncError::Storage)?;
    let unpublished_claim = dohc_engine_storage::put_binary_blob(tx, &doc.encode_full_state())
        .map_err(SyncError::Storage)?;
    let claim = marker
        .lineage_claim_id
        .as_deref()
        .unwrap_or(&unpublished_claim);
    let local_sha = hex_sha256(local.as_bytes());
    let interval_named_or_noop = open || opened > 0;
    let retained_authors = if interval_named_or_noop {
        "[]"
    } else {
        pending_authors.as_str()
    };
    put_projection_text_blob(tx, local, &local_sha)?;
    tx.execute(
        "INSERT INTO ydoc_inactive_lineages (workspace_id,version_id,object_id,lineage_claim_id, \
         parent_claim_id,disposition,content_kind,path,epoch_tag,full_state_blob_sha256, \
         state_vector_blob_sha256,last_surfaced_projection_sha256,open_conflict_id,recorded_at_ms,updated_at_ms,pending_authors_json) \
         VALUES (?1,?2,?3,?4,?5,'rejected-base',?6,?7,?8,?9,?10,?11,?12,?13,?13,?14)",
        params![key.workspace_id,key.version_id,key.object_id,claim,marker.lineage_parent_claim_id,
            marker.content_kind.as_str(),payload.path,marker.lineage_epoch_tag,full_sha,vector_sha,
            local_sha,open_sync_conflict_id(tx,key)?,now_ms,retained_authors],
    ).map_err(SyncError::persist)?;
    if marker.lineage_claim_status == dohc_engine_collab::LineageClaimStatus::Unclaimed {
        dohc_engine_collab::author_coverage::reset_in(tx, key, false)
            .map_err(map_collab_hard_error)?;
        tx.execute(
            "DELETE FROM ydoc_updates WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
        )
        .map_err(SyncError::persist)?;
        tx.execute(
            "DELETE FROM ydoc_snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
        )
        .map_err(SyncError::persist)?;
        tx.execute("UPDATE ydoc_docs SET head_update_seq=0,head_snapshot_seq=0,settled_update_seq=NULL,seed_source_sha256=NULL \
            WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id,key.version_id,key.object_id]).map_err(SyncError::persist)?;
    }
    dohc_engine_collab::claim_base_at_relay_in_tx(
        tx,
        key,
        kind,
        incoming_base,
        &dohc_engine_collab::BaseRelayCoordinate::new(origin_id, origin_seq, relay_seq)
            .map_err(map_collab_hard_error)?,
        now_ms,
    )
    .map_err(map_collab_hard_error)?;
    if open {
        project_retaining_markdown_hold_in_tx(
            tx,
            key,
            &payload.path,
            incoming_doc,
            kind,
            origin_id,
            origin_seq,
            now_ms,
            search_policy,
            resolver,
        )?;
    }
    Ok(Some(YdocApplyResult {
        deferred: false,
        reason: Some("ydoc-base-conflict"),
        conflicts_opened: opened,
        lineage_replacement: Some(YdocLineageReplacement {
            winner_lineage_claim_id: payload.lineage_claim_id.clone(),
            recovered_paths,
        }),
        record_facts: Vec::new(),
    }))
}

struct InactiveLineage {
    bytes: Vec<u8>,
    kind: String,
    surfaced: Option<String>,
    path: Option<String>,
    full_sha: String,
    vector_sha: String,
    pending_authors: String,
}

#[derive(Default)]
struct InactiveDeltaOutcome {
    found: bool,
    refusal: Option<String>,
    rejected: Vec<(usize, String)>,
}

/// The archived lineages an inactive drain takes up: a workspace's, or one
/// document's, with the queued rows of it a drain whose cleanup has not run
/// yet consumed.
#[derive(Clone, Copy)]
pub(crate) enum InactiveScope<'a> {
    Workspace(&'a str),
    Document(&'a DocKey, &'a [(String, i64)]),
}

impl InactiveScope<'_> {
    fn workspace_id(&self) -> &str {
        match self {
            Self::Workspace(workspace_id) => workspace_id,
            Self::Document(key, _) => &key.workspace_id,
        }
    }

    fn consumed(&self) -> &[(String, i64)] {
        match self {
            Self::Workspace(_) => &[],
            Self::Document(_, consumed) => consumed,
        }
    }

    /// What keeps a queued row `d` in the scope: a document's version and
    /// object bound from parameter `first`, and none of the rows its pending
    /// cleanup owns, which that cleanup reports and removes.
    fn condition(&self, first: usize) -> String {
        match self {
            Self::Workspace(_) => String::new(),
            Self::Document(..) => format!(
                " AND d.version_id=?{first} AND d.object_id=?{} \
                 AND NOT EXISTS(SELECT 1 FROM json_each(?{}) c \
                   WHERE json_extract(c.value,'$[0]')=d.origin_id \
                   AND json_extract(c.value,'$[1]')=d.origin_seq)",
                first + 1,
                first + 2
            ),
        }
    }

    /// `leading`, then a document's version, object and `consumed`, the
    /// JSON array of [`Self::consumed`].
    fn params<'a>(
        &'a self,
        leading: &[&'a dyn rusqlite::ToSql],
        consumed: &'a dyn rusqlite::ToSql,
    ) -> Vec<&'a dyn rusqlite::ToSql> {
        let mut params = leading.to_vec();
        if let Self::Document(key, _) = self {
            params.push(&key.version_id);
            params.push(&key.object_id);
            params.push(consumed);
        }
        params
    }
}

/// What an inactive drain did.
#[derive(Default)]
pub(crate) struct InactiveDrain {
    pub(crate) refusals: Vec<crate::ReplicationRefusal>,
    /// What the rows it removed had committed to Collection records when a
    /// drain applied them to the head before their lineage was archived.
    pub(crate) record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
    /// The hold each document whose archived lineage released tails protect
    /// is left with, by object id, when a hosted document stores it.
    pub(crate) holds: std::collections::BTreeMap<String, crate::HostedHold>,
    /// The archived lineages whose queued rows it took, by object id, of each
    /// document it left with no hold: a hold that names one of them is gone.
    pub(crate) cleared: std::collections::BTreeMap<String, std::collections::BTreeSet<String>>,
}

/// Where a drain reports what its removed rows owe: in the drain reports
/// their transaction writes, for a pass, or in its answer, for a caller that
/// reports them itself.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum DrainReporting {
    Durable,
    Returned,
}

/// One admitted update is at most 20 MiB, plus a 256 KiB payload.
const ARCHIVED_BATCH_BYTES: usize = 24 * 1024 * 1024;

/// Whether a queued row `d` is of none of the lineages the JSON array `?2`
/// names as `[version, object, lineage]`.
const NOT_PASSED_OVER: &str = "NOT EXISTS(SELECT 1 FROM json_each(?2) x \
     WHERE json_extract(x.value,'$[0]')=d.version_id AND json_extract(x.value,'$[1]')=d.object_id \
     AND json_extract(x.value,'$[2]')=d.lineage_claim_id)";

/// Apply the scope's queued updates of archived lineages, in batches. A
/// lineage released tails protect, decided from the tails before anything of
/// it loads, keeps its rows queued, holds its document with its first row's
/// binding, and joins `protected`, the lineages as `[version, object,
/// lineage]` that the call, and any later one given them, passes over. One
/// no binding can name holds its document by its queued rows alone.
/// [`SyncError::ValidationPending`] while its tails wait for validation,
/// with that batch rolled back; batches before it committed, and `report`
/// decides whether what they removed survives that.
pub(crate) fn drain_inactive_ydoc_updates(
    store: &mut EngineStore,
    scope: InactiveScope<'_>,
    tails: &ReleasedTails,
    protected: &mut Vec<[String; 3]>,
    report: DrainReporting,
    faults: &dyn FaultInjector,
) -> Result<InactiveDrain, SyncError> {
    let workspace_id = scope.workspace_id();
    let consumed = serde_json::to_string(scope.consumed()).map_err(SyncError::corrupt)?;
    let excluded = serde_json::to_string(&*protected).map_err(SyncError::corrupt)?;
    let pending = store.read_with(|conn| conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates d JOIN ydoc_inactive_lineages l \
         ON l.workspace_id=d.workspace_id AND l.version_id=d.version_id AND l.object_id=d.object_id \
         AND l.lineage_claim_id=d.lineage_claim_id WHERE d.workspace_id=?1 AND {NOT_PASSED_OVER}{})", scope.condition(3)),
        scope.params(&[&workspace_id, &excluded], &consumed).as_slice(), |row| row.get::<_,bool>(0),
    )).map_err(SyncError::corrupt)?;
    if !pending {
        return Ok(InactiveDrain::default());
    }
    let search_policy = search_policy_for_store(store);
    let mut drained = InactiveDrain::default();
    loop {
        let excluded = serde_json::to_string(&*protected).map_err(SyncError::corrupt)?;
        let result = store.write_with(faults, |tx| {
        let mut statement = tx.prepare(&format!(
            "SELECT d.origin_id,d.origin_seq,d.relay_seq,r.recorded_at_ms,d.lineage_claim_id,r.payload_json, \
             d.ingress_kind,d.relay_namespace,d.replication_epoch,d.stream_identity,b.byte_length,d.record_facts_json, \
             d.applied_refusal \
             FROM ydoc_deferred_updates d JOIN ydoc_inactive_lineages l \
             ON l.workspace_id=d.workspace_id AND l.version_id=d.version_id \
             AND l.object_id=d.object_id AND l.lineage_claim_id=d.lineage_claim_id \
             JOIN replication_log r ON r.workspace_id=d.workspace_id \
             AND r.origin_id=d.origin_id AND r.origin_seq=d.origin_seq \
             LEFT JOIN binary_blobs b ON b.sha256=json_extract(r.payload_json,'$.updateBlobSha256') \
             WHERE d.workspace_id=?1{} AND {NOT_PASSED_OVER} \
             ORDER BY d.relay_seq,d.origin_id,d.origin_seq LIMIT 256",
            scope.condition(3),
        )).map_err(SyncError::corrupt)?;
        let rows = statement.query_map(scope.params(&[&workspace_id, &excluded], &consumed).as_slice(), |row| Ok((
            (row.get::<_,String>(0)?, row.get::<_,i64>(1)?, row.get::<_,Option<i64>>(2)?, row.get::<_,i64>(3)?, row.get::<_,String>(4)?, row.get::<_,String>(5)?,
             DeferredFeed { ingress_kind: row.get(6)?, relay_namespace: row.get(7)?, replication_epoch: row.get(8)?, stream_identity: row.get(9)? }),
            row.get::<_,Option<i64>>(10)?,
            row.get::<_,Option<String>>(11)?,
            row.get::<_,Option<String>>(12)?,
        ))).map_err(SyncError::corrupt)?.collect::<Result<Vec<_>,_>>().map_err(SyncError::corrupt)?;
        let mut groups = std::collections::BTreeMap::<_, Vec<DeferredRow>>::new();
        let mut parked = std::collections::BTreeMap::new();
        // The refusal each row's head apply was owed, which stands as it was
        // whatever its archive decides.
        let mut owed_refusals = std::collections::BTreeMap::new();
        let mut batch_bytes = 0;
        let mut processed = 0;
        // The one lineage of each document the batch decides. A second waits
        // for a later batch: what deciding the first wrote, its hold or its
        // archive, would leave the second asking for validation of a
        // generation only this transaction holds.
        let mut lineages = std::collections::BTreeMap::<(String, String), String>::new();
        for ((origin, seq, relay_seq, at, lineage, json, feed), byte_length, facts, owed) in rows {
            let cost = usize::try_from(byte_length.ok_or(SyncError::BlobInvalid)?).map_err(SyncError::corrupt)?.saturating_add(json.len());
            let payload: YdocUpdatePayload = serde_json::from_str(&json).map_err(SyncError::corrupt)?;
            let document = (payload.version_id.clone(), payload.object_id.clone());
            if lineages.get(&document).is_some_and(|decided| *decided != payload.lineage_claim_id) {
                continue;
            }
            if batch_bytes + cost > ARCHIVED_BATCH_BYTES {
                if processed == 0 { return Err(SyncError::BlobInvalid); }
                break;
            }
            lineages.entry(document).or_insert_with(|| payload.lineage_claim_id.clone());
            batch_bytes += cost;
            processed += 1;
            if let Some(facts) = facts {
                parked.insert((origin.clone(), seq), facts);
            }
            if let Some(owed) = owed {
                owed_refusals.insert((origin.clone(), seq), owed);
            }
            groups.entry((payload.version_id.clone(),payload.object_id.clone(),payload.lineage_claim_id.clone()))
                .or_default().push((origin,seq,relay_seq,at,lineage,payload,feed));
        }
        let mut refusals = Vec::new();
        let mut record_facts = Vec::new();
        let mut holds = std::collections::BTreeMap::new();
        let mut held = Vec::new();
        let mut freed = Vec::new();
        for ((version,object,lineage), rows) in groups {
            let key = DocKey::new(workspace_id, version.clone(), object.clone()).map_err(map_collab_hard_error)?;
            if let Some(tails) = archived_protection(tx, &key, &lineage, tails)? {
                if let Some(hold) = hold_archived_rows_in_tx(tx, &key, &lineage, &rows[0], tails, scope.consumed())? {
                    holds.insert(object.clone(), hold);
                }
                processed -= rows.len();
                held.push([version, object, lineage]);
                continue;
            }
            let reasons = apply_archived_rows_in_tx(tx, &key, &rows, search_policy.as_ref())?;
            for ((origin,seq,..), reason) in rows.iter().zip(reasons) {
                let refusal = owed_refusals
                    .remove(&(origin.clone(), *seq))
                    .or(reason)
                    .map(|reason| deferred_ydoc_refusal(&key, origin, *seq, reason));
                if let Some(refusal) = &refusal {
                    persist_ydoc_refusal(tx, refusal)?;
                    refusals.push(refusal.clone());
                }
                match report {
                    // A later batch's archive projection can clear the
                    // refusal's notice, so its report keeps it too.
                    DrainReporting::Durable => crate::drain_report::record_in_tx(
                        tx,
                        workspace_id,
                        &[(origin.clone(), *seq)],
                        &crate::drain_report::DrainExtras {
                            refusals: refusal.into_iter().collect(),
                            ..Default::default()
                        },
                    )?,
                    DrainReporting::Returned => {
                        if let Some(facts) = parked.remove(&(origin.clone(), *seq)) {
                            record_facts.push(parse_parked_record_facts(&facts)?);
                        }
                    }
                }
                tx.execute("DELETE FROM ydoc_deferred_updates WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
                    params![workspace_id,origin,seq]).map_err(SyncError::persist)?;
            }
            freed.push((object, lineage));
        }
        Ok::<_,SyncError>((processed,refusals,record_facts,holds,held,freed))
    })?;
        match result {
            TxnOutcome::Committed((processed, refusals, record_facts, holds, held, freed)) => {
                drained.refusals.extend(refusals);
                drained.record_facts.extend(record_facts);
                drained.holds.extend(holds);
                for (object, lineage) in freed {
                    drained.cleared.entry(object).or_default().insert(lineage);
                }
                if processed == 0 && held.is_empty() {
                    let holds = &drained.holds;
                    drained
                        .cleared
                        .retain(|object, _| !holds.contains_key(object));
                    return Ok(drained);
                }
                protected.extend(held);
            }
            TxnOutcome::Crashed { .. } => return Err(SyncError::FaultCrash),
        }
    }
}

/// The tails that protect `key`'s archived `lineage`, decided from the tails
/// alone, before anything of the archive loads; none while nothing does.
/// [`SyncError::ValidationPending`] while they wait for validation.
fn archived_protection(
    conn: &Connection,
    key: &DocKey,
    lineage: &str,
    tails: &ReleasedTails,
) -> Result<Option<Arc<ProtectedTails>>, SyncError> {
    use dohc_engine_collab::live_update_application::{LineageProtection, lineage_protection};
    match lineage_protection(conn, key, lineage, tails).map_err(protection_failure)? {
        LineageProtection::Unprotected => Ok(None),
        LineageProtection::Protected(tails) => Ok(Some(tails)),
        LineageProtection::Pending(pending) => Err(SyncError::ValidationPending(pending)),
    }
}

/// The binding an update at `coordinate` of `key`'s archived `lineage`
/// names while `tails` protect it: that lineage, and the digest of the full
/// state its archive keeps. Never the head's.
fn archived_binding(
    conn: &Connection,
    key: &DocKey,
    lineage: &str,
    coordinate: IncomingCoordinate,
    tails: Arc<ProtectedTails>,
) -> Result<Box<ReleasedLineageBinding>, SyncError> {
    let state_digest: String = conn
        .query_row(
            "SELECT full_state_blob_sha256 FROM ydoc_inactive_lineages \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4",
            params![key.workspace_id, key.version_id, key.object_id, lineage],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    let key = dohc_engine_collab::live_update_application::ProtectionKey {
        doc: key,
        lineage_claim_id: lineage,
        incoming: &coordinate,
    };
    ReleasedLineageBinding::archived(conn, &key, tails, state_digest)
        .map(Box::new)
        .map_err(protection_failure)
}

/// Hold `key`'s document for `row`, the first of its queued updates of the
/// archived `lineage` that `tails` protect, and answer the hold it is left
/// with: a frozen one with `row`'s binding, unless a hold of another lineage
/// whose row is still queued stands there. One already recorded with the
/// same binding stays as it is, so nothing counts a commit again. A document
/// no hosted row stores binds nothing. Nor does a `row` with no relay
/// position: a ready document waits for its queued rows instead, and a hold
/// that stands stays as it is.
fn hold_archived_rows_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    lineage: &str,
    row: &DeferredRow,
    tails: Arc<ProtectedTails>,
    consumed: &[(String, i64)],
) -> Result<Option<crate::HostedHold>, SyncError> {
    let hosted: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM hosted_documents \
             WHERE workspace_id=?1 AND object_id=?2 AND state<>'parked')",
            params![key.workspace_id, key.object_id],
            |found| found.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !hosted {
        return Ok(None);
    }
    let (origin_id, origin_seq, relay_seq, _, _, _, feed) = row;
    let (coordinate, identified) =
        deferred_coordinate(tx, key, feed, origin_id, *origin_seq, *relay_seq)?;
    match bindable(identified, coordinate.relay_seq) {
        Err(SyncError::RetryableState { .. }) => {
            crate::hosted::hold_waiting_in_tx(tx, &key.workspace_id, &key.object_id)?;
            return Ok(None);
        }
        bound => bound?,
    }
    let binding = archived_binding(tx, key, lineage, coordinate, tails)?;
    let standing = crate::hosted::queued_released_hold_besides(
        tx,
        &key.workspace_id,
        &key.object_id,
        consumed,
    )?;
    let continuation = crate::ReleasedHoldContinuation::Frozen;
    match &standing {
        Some(crate::HostedHold::ReleasedLineageUnsettled { binding: held, .. })
            if held.lineage_claim_id != binding.lineage_claim_id =>
        {
            return Ok(None);
        }
        // Derived again just now, it claims currency even where the row
        // recorded it stale.
        Some(crate::HostedHold::ReleasedLineageUnsettled { binding: held, .. })
            if **held == *binding => {}
        _ => {
            if !crate::hosted::hold_released_in_tx(tx, &binding, continuation, false)? {
                return Ok(None);
            }
        }
    }
    Ok(Some(crate::HostedHold::ReleasedLineageUnsettled {
        binding,
        continuation,
        binding_stale: false,
    }))
}

/// Apply `rows`, queued updates of one of `key`'s archived lineages, in
/// order, to the archive that keeps it, and answer each row's refusal.
fn apply_archived_rows_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    rows: &[DeferredRow],
    search_policy: Option<&SearchPolicySnapshot>,
) -> Result<Vec<Option<String>>, SyncError> {
    let Some(last) = rows.last() else {
        return Ok(Vec::new());
    };
    let mut updates = Vec::with_capacity(rows.len());
    for (.., payload, _) in rows {
        let bytes = get_binary_blob(tx, &payload.update_blob_sha256)
            .map_err(SyncError::Storage)?
            .ok_or(SyncError::BlobInvalid)?;
        if hex_sha256(&bytes) != payload.update_blob_sha256 {
            return Err(SyncError::BlobInvalid);
        }
        updates.push(InactiveUpdate {
            bytes,
            names_save: payload.moment_id.is_some(),
        });
    }
    let outcome = apply_inactive_batch_in_tx(tx, key, &last.5, &updates, last.3, search_policy)?;
    // A projection refusal names the last update it accepted.
    let last_accepted = (0..rows.len()).rev().find(|index| {
        !outcome
            .rejected
            .iter()
            .any(|(rejected, _)| rejected == index)
    });
    Ok((0..rows.len())
        .map(|index| {
            outcome
                .rejected
                .iter()
                .find(|(rejected, _)| *rejected == index)
                .map(|(_, reason)| reason.clone())
                .or_else(|| {
                    (Some(index) == last_accepted)
                        .then(|| outcome.refusal.clone())
                        .flatten()
                })
        })
        .collect())
}

/// What a drain did with queued updates of one lineage that is not the
/// head's.
#[derive(Default)]
struct OffHeadRows {
    /// Rows applied to their archive, or kept by no lineage, that the
    /// drain's cleanup removes.
    drained: Vec<(String, i64)>,
    /// Refusals of rows the archive would not take, which the drain's
    /// cleanup persists as it removes their rows.
    refused: Vec<crate::ReplicationRefusal>,
    /// What those rows committed to Collection records when a drain applied
    /// them to the head, before their lineage changed.
    record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
    /// Released tails protect the archived lineage, so the rest stay queued.
    held: bool,
    /// The hold the document is left with for them, when one stands.
    hold: Option<crate::HostedHold>,
}

/// Apply `rows`, queued updates of one of `key`'s lineages that is not the
/// head's, in order and a batch at a time, to the archive that keeps it. A
/// lineage with no archive keeps nothing of them. Released tails that
/// protect the archived lineage, decided from the tails before anything of
/// it loads, keep the rest queued and hold the document with the first
/// one's binding. [`SyncError::ValidationPending`] while those tails wait for
/// validation. `consumed` are the rows the drain already took.
#[allow(clippy::too_many_arguments)]
fn drain_off_head_rows(
    store: &mut EngineStore,
    key: &DocKey,
    rows: &[DeferredRow],
    tails: &ReleasedTails,
    search_policy: Option<&SearchPolicySnapshot>,
    faults: &dyn FaultInjector,
    recovery_leases: Option<&dyn crate::LeaseProbe>,
    consumed: &[(String, i64)],
) -> Result<OffHeadRows, SyncError> {
    enum Decided {
        Absent,
        Held(Option<crate::HostedHold>),
        Applied(Vec<Option<String>>),
    }
    let mut result = OffHeadRows::default();
    let mut next = 0;
    while next < rows.len() {
        let rest = &rows[next..];
        let decided = store.write_with(faults, |tx| {
            if let Some(leases) = recovery_leases {
                require_recovery_closed(tx, key, leases)?;
            }
            let lineage = &rest[0].4;
            if !inactive_lineage_exists(tx, key, lineage)? {
                return Ok(Decided::Absent);
            }
            if let Some(tails) = archived_protection(tx, key, lineage, tails)? {
                return hold_archived_rows_in_tx(tx, key, lineage, &rest[0], tails, consumed)
                    .map(Decided::Held);
            }
            let (mut taken, mut bytes) = (0, 0);
            for (.., payload, _) in rest {
                let length: Option<i64> = tx
                    .query_row(
                        "SELECT byte_length FROM binary_blobs WHERE sha256=?1",
                        [&payload.update_blob_sha256],
                        |row| row.get(0),
                    )
                    .optional()
                    .map_err(SyncError::corrupt)?;
                let length = usize::try_from(length.ok_or(SyncError::BlobInvalid)?)
                    .map_err(SyncError::corrupt)?;
                if taken > 0 && bytes + length > ARCHIVED_BATCH_BYTES {
                    break;
                }
                (taken, bytes) = (taken + 1, bytes + length);
            }
            apply_archived_rows_in_tx(tx, key, &rest[..taken], search_policy).map(Decided::Applied)
        })?;
        match decided {
            TxnOutcome::Crashed { .. } => return Err(SyncError::FaultCrash),
            TxnOutcome::Committed(Decided::Absent) => {
                for (origin_id, origin_seq, ..) in rest {
                    result.record_facts.extend(read_parked_record_facts(
                        store,
                        key,
                        origin_id,
                        *origin_seq,
                    )?);
                    match parked_refusal(store, key, origin_id, *origin_seq)? {
                        Some(reason) => result.refused.push(deferred_ydoc_refusal(
                            key,
                            origin_id,
                            *origin_seq,
                            reason,
                        )),
                        None => result.drained.push((origin_id.clone(), *origin_seq)),
                    }
                }
                break;
            }
            TxnOutcome::Committed(Decided::Held(hold)) => {
                (result.held, result.hold) = (true, hold);
                break;
            }
            TxnOutcome::Committed(Decided::Applied(reasons)) => {
                next += reasons.len();
                for ((origin_id, origin_seq, ..), reason) in rest.iter().zip(reasons) {
                    result.record_facts.extend(read_parked_record_facts(
                        store,
                        key,
                        origin_id,
                        *origin_seq,
                    )?);
                    // A refusal its head apply was owed stands as it was,
                    // whatever the archive decides.
                    let parked = parked_refusal(store, key, origin_id, *origin_seq)?;
                    match parked.or(reason) {
                        Some(reason) => result.refused.push(deferred_ydoc_refusal(
                            key,
                            origin_id,
                            *origin_seq,
                            reason,
                        )),
                        None => result.drained.push((origin_id.clone(), *origin_seq)),
                    }
                }
            }
        }
    }
    Ok(result)
}

/// Apply `bytes` to the archived lineage `payload` names, if it has one; its
/// refusal names the update. The caller has decided its protection.
fn apply_inactive_delta_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    payload: &YdocUpdatePayload,
    bytes: &[u8],
    now_ms: i64,
    search_policy: Option<&SearchPolicySnapshot>,
) -> Result<InactiveDeltaOutcome, SyncError> {
    let update = InactiveUpdate {
        bytes: bytes.to_vec(),
        names_save: payload.moment_id.is_some(),
    };
    let mut outcome =
        apply_inactive_batch_in_tx(tx, key, payload, &[update], now_ms, search_policy)?;
    if let Some((_, reason)) = outcome.rejected.pop() {
        outcome.refusal = Some(reason);
    }
    Ok(outcome)
}

/// Apply `updates` to the archived lineage `payload` names, if it has one.
/// Its caller decides first whether released tails protect that lineage.
/// Nothing inspects it against the active head, which is another lineage.
/// An update of a lineage that is not the head's, and whether it is an outside
/// save's edit, which names its file change.
struct InactiveUpdate {
    bytes: Vec<u8>,
    names_save: bool,
}

fn apply_inactive_batch_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    payload: &YdocUpdatePayload,
    updates: &[InactiveUpdate],
    now_ms: i64,
    search_policy: Option<&SearchPolicySnapshot>,
) -> Result<InactiveDeltaOutcome, SyncError> {
    let archived: Option<InactiveLineage> = tx.query_row(
        "SELECT b.bytes,l.content_kind,l.last_surfaced_projection_sha256,l.path,l.full_state_blob_sha256,l.state_vector_blob_sha256,l.pending_authors_json FROM ydoc_inactive_lineages l \
         JOIN binary_blobs b ON b.sha256=l.full_state_blob_sha256 \
         WHERE l.workspace_id=?1 AND l.version_id=?2 AND l.object_id=?3 AND l.lineage_claim_id=?4",
        params![key.workspace_id,key.version_id,key.object_id,payload.lineage_claim_id],
        |row| Ok(InactiveLineage { bytes:row.get(0)?,kind:row.get(1)?,surfaced:row.get(2)?,path:row.get(3)?,full_sha:row.get(4)?,vector_sha:row.get(5)?,pending_authors:row.get(6)? }),
    ).optional().map_err(SyncError::corrupt)?;
    let Some(InactiveLineage {
        bytes: prior,
        kind,
        surfaced,
        path,
        full_sha: old_full_sha,
        vector_sha: old_vector_sha,
        pending_authors,
    }) = archived
    else {
        return Ok(InactiveDeltaOutcome::default());
    };
    let path = path.as_deref().unwrap_or(&payload.path);
    let kind = ContentKind::parse(&kind).map_err(map_collab_hard_error)?;
    let dohc_engine_collab::ReplayBatch { doc, outcomes } =
        dohc_engine_collab::apply_replay_validated_batch(
            &prior,
            &updates
                .iter()
                .map(|update| update.bytes.clone())
                .collect::<Vec<_>>(),
        )
        .map_err(map_collab_hard_error)?;
    let mut retained = vec![prior];
    let mut typing = Vec::new();
    let mut rejected = Vec::new();
    for (index, (update, result)) in updates.iter().zip(outcomes).enumerate() {
        if let Err(error) = result {
            let error =
                map_collab_payload_error(error, "inactive Y.Doc update fails replay validation");
            if let Some(reason) = crate::apply::refusal_reason(&error) {
                rejected.push((index, reason.message().to_owned()));
                continue;
            }
            return Err(error);
        }
        if !update.names_save {
            typing.push(update.bytes.clone());
        }
        retained.push(update.bytes.clone());
    }
    if retained.len() == 1 {
        return Ok(InactiveDeltaOutcome {
            found: true,
            refusal: None,
            rejected,
        });
    }
    // A copy keeps typing no file holds. An outside save's own file change
    // brings its text, and a note that mixed two saves would copy the mix.
    let copied = if typing.is_empty()
        || mixed_saves_recorded_at(tx, key, &payload.lineage_claim_id)?.is_some()
    {
        None
    } else if typing.len() + 1 == retained.len() {
        Some(None)
    } else {
        let typed = dohc_engine_collab::Ydoc::wire();
        for bytes in std::iter::once(&retained[0]).chain(&typing) {
            typed.apply(bytes).map_err(map_collab_hard_error)?;
        }
        Some((!typed.has_pending_dependencies()).then_some(typed))
    };
    if typing.len() + 1 < retained.len() {
        record_mixed_saves_in_tx(tx, key, &payload.lineage_claim_id, 0, now_ms)?;
    }
    let merged = dohc_engine_collab::merge_updates(&retained).map_err(map_collab_hard_error)?;
    let full_sha = dohc_engine_storage::put_binary_blob(tx, &merged).map_err(SyncError::Storage)?;
    let vector_sha = dohc_engine_storage::put_binary_blob(tx, &doc.encode_state_vector())
        .map_err(SyncError::Storage)?;
    // Keep the archive's original vector rooted: a conflict.resolve journal
    // entry can still name it after the compacted vector advances.
    tx.execute(
        "UPDATE ydoc_inactive_lineages SET full_state_blob_sha256=?5,state_vector_blob_sha256=?6, \
        last_surfaced_state_vector_blob_sha256=COALESCE(last_surfaced_state_vector_blob_sha256,state_vector_blob_sha256), \
        last_surfaced_projection_sha256=?7,updated_at_ms=?8 \
        WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4",
        params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            payload.lineage_claim_id,
            full_sha,
            vector_sha,
            surfaced,
            now_ms
        ],
    )
    .map_err(SyncError::persist)?;
    for sha in [&old_full_sha, &old_vector_sha] {
        if sha != &full_sha && sha != &vector_sha {
            delete_replaced_inactive_blob(tx, key, &payload.lineage_claim_id, sha)?;
        }
    }
    if doc.has_pending_dependencies() {
        return Ok(InactiveDeltaOutcome {
            found: true,
            refusal: None,
            rejected,
        });
    }
    tx.execute_batch("SAVEPOINT dohc_inactive_projection")
        .map_err(SyncError::persist)?;
    let projection = (|| {
        let content = match &copied {
            Some(Some(typed)) => project_ydoc_with_store(tx, key, typed, kind)?.content,
            Some(None) => project_ydoc_with_store(tx, key, &doc, kind)?.content,
            None => return Ok(()),
        };
        let sha = hex_sha256(content.as_bytes());
        if surfaced.as_deref() != Some(sha.as_str()) {
            crate::ydoc_recovery::recover_inactive_projection_in_tx(
                tx,
                key,
                path,
                &payload.lineage_claim_id,
                &content,
                Some(surfaced.as_deref().unwrap_or("")),
                &full_sha,
                (pending_authors != "[]").then_some(pending_authors.as_str()),
                now_ms,
                search_policy,
            )?;
            tx.execute(
                "UPDATE ydoc_inactive_lineages SET last_surfaced_projection_sha256=?5,pending_authors_json='[]' \
                WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4",
                params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    payload.lineage_claim_id,
                    sha
                ],
            )
            .map_err(SyncError::persist)?;
        } else if pending_authors != "[]" {
            tx.execute(
                "UPDATE ydoc_inactive_lineages SET pending_authors_json='[]' \
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4",
                params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    payload.lineage_claim_id
                ],
            )
            .map_err(SyncError::persist)?;
        }
        Ok::<_, SyncError>(())
    })();
    let refusal = match projection {
        Ok(()) => {
            if rejected.len() < updates.len() {
                crate::refusal_notices::clear_lineage_in_tx(
                    tx,
                    &key.workspace_id,
                    &key.version_id,
                    &key.object_id,
                    &payload.lineage_claim_id,
                )?;
            }
            None
        }
        Err(SyncError::ProjectionTooLarge {
            constraint,
            actual_bytes,
            limit_bytes,
        }) => Some(projection_too_large_reason(
            kind,
            constraint,
            actual_bytes,
            limit_bytes,
        )),
        Err(SyncError::InvalidInput { reason } | SyncError::RetryableState { reason }) => {
            Some(reason.to_owned())
        }
        Err(error) => return Err(error),
    };
    if refusal.is_some() {
        tx.execute_batch("ROLLBACK TO dohc_inactive_projection")
            .map_err(SyncError::persist)?;
    }
    tx.execute_batch("RELEASE dohc_inactive_projection")
        .map_err(SyncError::persist)?;
    Ok(InactiveDeltaOutcome {
        found: true,
        refusal,
        rejected,
    })
}

fn delete_replaced_inactive_blob(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    claim: &str,
    sha: &str,
) -> Result<(), SyncError> {
    match tx.execute(
        "DELETE FROM binary_blobs WHERE sha256=?1 AND NOT EXISTS \
        (SELECT 1 FROM replication_log WHERE op_kind='ydoc.update' AND workspace_id=?2 \
         AND json_extract(payload_json,'$.versionId')=?3 AND json_extract(payload_json,'$.objectId')=?4 \
         AND json_extract(payload_json,'$.lineageClaimId')=?5 AND json_extract(payload_json,'$.updateBlobSha256')=?1)",
        params![sha,key.workspace_id,key.version_id,key.object_id,claim],
    ) {
        Ok(_) => Ok(()),
        Err(rusqlite::Error::SqliteFailure(error, message))
            if error.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY
                || (error.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_TRIGGER
                    && message.as_deref() == Some("FOREIGN KEY constraint failed")) =>
        {
            Ok(())
        }
        Err(error) => Err(SyncError::persist(error)),
    }
}

#[allow(clippy::too_many_arguments)]
fn conflict_replaced_lineage_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    local_doc: &dohc_engine_collab::Ydoc,
    local_projection: &dohc_engine_collab::Projection,
    author_json: Option<&str>,
    last_settled_sha: Option<&str>,
    incoming_content: &str,
    origin_id: &str,
    origin_seq: i64,
    now_ms: i64,
    search_policy: Option<&SearchPolicySnapshot>,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
) -> Result<Option<i64>, SyncError> {
    if open_sync_conflict_id(tx, key)?.is_some() {
        return Ok(None);
    }
    let current = validate_retryable_ydoc_identity(tx, key, path)?;
    let local_content = local_projection.content.as_str();
    let local_sha = hex_sha256(local_content.as_bytes());
    if current.snapshot.as_ref().is_some_and(|snapshot| {
        snapshot.blob_sha256 != local_sha && Some(snapshot.blob_sha256.as_str()) != last_settled_sha
    }) {
        // The external head, local draft and incoming lineage need three copies.
        return Ok(None);
    }
    if let Some(snapshot) = current
        .snapshot
        .as_ref()
        .filter(|snapshot| snapshot.blob_sha256 == local_sha)
    {
        return open_base_conflict_in_tx(
            tx,
            key,
            path,
            snapshot,
            incoming_content,
            origin_id,
            origin_seq,
            now_ms,
        )
        .map(Some);
    }
    use dohc_engine_collab::markdown_write_safety;
    let head_sha256 = current
        .snapshot
        .as_ref()
        .map(|snapshot| snapshot.blob_sha256.as_str());
    if markdown_write_safety::holds(
        &local_projection.markdown_write_safety,
        local_projection.witness_source_sha256.as_deref(),
        head_sha256,
    ) && !markdown_write_safety::check_witness(local_doc, key, path, resolver)
        .map_err(map_collab_hard_error)?
    {
        return Ok(None);
    }
    let result = write_lineage_head_in_tx(
        tx,
        &current,
        key,
        path,
        local_content,
        format!(
            "{}-local",
            ydoc_apply_moment_id(key, path, origin_id, origin_seq)
        ),
        author_json.map(str::to_owned),
        now_ms,
        search_policy,
        map_domain_hard_error,
    )?;
    open_base_conflict_in_tx(
        tx,
        key,
        path,
        &result.snapshot,
        incoming_content,
        origin_id,
        origin_seq,
        now_ms,
    )
    .map(Some)
}

/// Write `text` as the head's History moment over `current`, then queue its
/// disk write and index it.
#[allow(clippy::too_many_arguments)]
fn write_lineage_head_in_tx(
    tx: &rusqlite::Transaction<'_>,
    current: &ConflictFileState,
    key: &DocKey,
    path: &str,
    text: &str,
    moment_id: String,
    author_json: Option<String>,
    now_ms: i64,
    search_policy: Option<&SearchPolicySnapshot>,
    map_write: fn(DomainError) -> SyncError,
) -> Result<dohc_engine_domain::WriteResult, SyncError> {
    let preimage = current
        .snapshot
        .as_ref()
        .map_or(Preimage::Absent, |snapshot| {
            Preimage::Present(snapshot.blob_sha256.clone())
        });
    let result = write_replicated_projected_text_in_tx(
        tx,
        &WriteText {
            workspace_id: key.workspace_id.clone(),
            version_id: key.version_id.clone(),
            object_id: key.object_id.clone(),
            path: path.to_owned(),
            text: text.to_owned(),
            moment_id,
            metadata_origin: "ydoc".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json,
            now_ms,
            request_id: None,
        },
    )
    .map_err(map_write)?;
    if !result.deduped {
        upsert_file_search_index(
            tx,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
            path,
            Some(text),
            search_policy,
        )?;
    }
    enqueue_write(tx, &result, preimage, "ydoc").map_err(map_domain_hard_error)?;
    Ok(result)
}

/// Record a lineage projection the head does not hold as the head's History
/// moment, with the authors its interval reserved, so a conflict shows it as
/// the current side. The lineage keeps its updates and outbox, and its
/// marker settles to the recorded head.
#[allow(clippy::too_many_arguments)]
pub(crate) fn record_lineage_side_in_tx(
    tx: &rusqlite::Transaction<'_>,
    complete: &CompleteYdocLineage,
    path: &str,
    content: &str,
    origin_id: &str,
    origin_seq: i64,
    now_ms: i64,
    search_policy: Option<&SearchPolicySnapshot>,
) -> Result<(), SyncError> {
    let key = &complete.key;
    let current = validate_retryable_ydoc_identity(tx, key, path)?;
    let authors = dohc_engine_collab::author_coverage::reserved_in(tx, key)
        .map_err(map_collab_hard_error)?
        .moment_json();
    // This moment names the reserved authors, so an unresolved settle
    // attempt must not credit them again.
    dohc_engine_collab::author_coverage::supersede_in(tx, key, now_ms)
        .map_err(map_collab_hard_error)?;
    let result = write_lineage_head_in_tx(
        tx,
        &current,
        key,
        path,
        content,
        format!(
            "{}-local",
            ydoc_apply_moment_id(key, path, origin_id, origin_seq)
        ),
        authors,
        now_ms,
        search_policy,
        map_domain_hard_error,
    )?;
    if let Some((marker, doc)) = complete.state.as_ref()
        && marker.content_kind == ContentKind::Richdoc
    {
        dohc_engine_domain::synchronize_collection_frontmatter_index_in_tx(
            tx,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
            &doc.frontmatter_json(),
        )
        .map_err(map_domain_hard_error)?;
    }
    let sha = hex_sha256(content.as_bytes());
    let settled = Settlement {
        sha256: Some(&sha),
        moment_order: Some(result.moment.moment_order),
        path: Some(path),
        coverage: Coverage::Head,
    };
    settlement::record_settlement_in(tx, key, &settled, now_ms).map_err(map_collab_hard_error)
}

/// Keep a lineage projection the head cannot show as a recovery copy beside
/// `path`, naming the authors its interval reserved. The lineage keeps its
/// updates, and the head keeps its exact source.
pub(crate) fn recover_lineage_side_in_tx(
    tx: &rusqlite::Transaction<'_>,
    complete: &CompleteYdocLineage,
    path: &str,
    content: &str,
    now_ms: i64,
) -> Result<(), SyncError> {
    let key = &complete.key;
    let authors = dohc_engine_collab::author_coverage::reserved_in(tx, key)
        .map_err(map_collab_hard_error)?
        .moment_json();
    crate::ydoc_recovery::recover_unsettled_local_in_tx(
        tx,
        key,
        complete
            .state
            .as_ref()
            .and_then(|(marker, _)| marker.lineage_claim_id.as_deref()),
        path,
        content,
        authors.as_deref(),
        now_ms,
    )?;
    // The copy names these authors, so neither an unresolved settle attempt
    // nor a later projection may credit them again. The head holds other
    // text, so the settled hash stays the file's last settled text.
    dohc_engine_collab::author_coverage::supersede_in(tx, key, now_ms)
        .map_err(map_collab_hard_error)?;
    let settled = Settlement {
        sha256: None,
        moment_order: None,
        path: None,
        coverage: Coverage::Head,
    };
    settlement::record_settlement_in(tx, key, &settled, now_ms).map_err(map_collab_hard_error)
}

fn ydoc_current_side_request_id(conflict_id: &str) -> String {
    format!("sync-ydoc-conflict-side:{conflict_id}")
}

/// Record that `conflict_id` shows the object's Y.Doc as its current side,
/// so projection coalescing moves that side and keeps the incoming file.
pub(crate) fn record_ydoc_current_side_in_tx(
    tx: &rusqlite::Transaction<'_>,
    conflict_id: &str,
    origin_seq: i64,
    recorded_at_ms: i64,
) -> Result<(), SyncError> {
    tx.execute(
        "INSERT INTO engine_requests (request_id,payload_hash,result_seq,committed_at,kind) \
         VALUES (?1,?2,?3,?4,'sync-ydoc-conflict-side')",
        params![
            ydoc_current_side_request_id(conflict_id),
            conflict_id,
            origin_seq,
            recorded_at_ms,
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

fn ydoc_holds_current_side_in_tx(
    conn: &rusqlite::Connection,
    conflict_id: &str,
) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM engine_requests WHERE request_id=?1)",
        [ydoc_current_side_request_id(conflict_id)],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether an open question is about two names for this document.
pub(crate) fn asks_about_two_names_in_tx(
    conn: &rusqlite::Connection,
    key: &DocKey,
) -> Result<bool, SyncError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM conflicts WHERE workspace_id=?1 AND target_version_id=?2 \
           AND status='open' AND metadata_origin='sync' \
           AND current_exists=1 AND incoming_exists=1 \
           AND current_object_id=?3 AND incoming_object_id=?3 AND current_path<>incoming_path)",
        params![key.workspace_id, key.version_id, key.object_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// The edit an outside save's capture wrote. It names the save's file change,
/// which follows it in the origin's log.
struct SavedEdit<'a> {
    payload: &'a YdocUpdatePayload,
    origin_id: &'a str,
    origin_seq: i64,
    recorded_at_ms: i64,
    bytes: &'a [u8],
}

/// An outside save's edit waits, unacknowledged, for the file change it names.
/// Only that says which lines the save changed.
pub(crate) const FILE_CHANGE_PENDING: &str = "ydoc-file-change-pending";

/// What an outside save's edit does here. Yjs merges two saves of one line by
/// letters, so this is decided before the note takes the edit.
enum Judged {
    /// The note reads with the edit as a merge by whole lines.
    Joins,
    /// The file change has not arrived.
    Waits,
    /// The note would read as neither save. It takes the edit, which every
    /// replica of it needs, in the transaction that asks about the save. An
    /// open question freezes the note. None joins a question already open.
    Keeps(Option<Box<OutsideSave>>),
    /// Both computers made this save, under different clients, so the edit
    /// would write its lines a second time.
    Repeats,
}

enum NamedSave {
    /// The edit names no file change, or one that says nothing about it: an
    /// older build named the change before it when the save changed no bytes,
    /// and it may never send one.
    Absent,
    Pending,
    Arrived(Box<OutsideSave>),
}

/// The file change `edit` names, from this pull, from retained work, or from
/// the journal.
fn named_save_in(
    conn: &Connection,
    key: &DocKey,
    edit: &SavedEdit<'_>,
    pulled: &[ReplicationEnvelope],
) -> Result<NamedSave, SyncError> {
    let Some(moment_id) = edit.payload.moment_id.as_deref() else {
        return Ok(NamedSave::Absent);
    };
    let later: Vec<&ReplicationEnvelope> = pulled
        .iter()
        .filter(|op| {
            op.workspace_id == key.workspace_id
                && op.origin_id == edit.origin_id
                && op.origin_seq > edit.origin_seq
        })
        .collect();
    let named = |op: &ReplicationEnvelope| {
        op.op_kind == "moment.append" && op.payload["momentId"] == moment_id
    };
    let mut found = later.iter().find(|op| named(op)).map(|op| (*op).clone());
    if found.is_none() {
        found = conn
            .query_row(
                "SELECT envelope_json FROM relay_deferred_ops \
                 WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq>?3 \
                   AND json_extract(envelope_json,'$.opKind')='moment.append' \
                   AND json_extract(envelope_json,'$.payload.momentId')=?4 LIMIT 1",
                params![key.workspace_id, edit.origin_id, edit.origin_seq, moment_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(SyncError::corrupt)?
            .map(|json| serde_json::from_str(&json).map_err(SyncError::corrupt))
            .transpose()?;
    }
    if found.is_none() {
        let logged: Option<(i64, String, i64)> = conn
            .query_row(
                "SELECT origin_seq,payload_json,recorded_at_ms FROM replication_log \
                 WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq>?3 \
                   AND op_kind='moment.append' \
                   AND json_extract(payload_json,'$.momentId')=?4 LIMIT 1",
                params![key.workspace_id, edit.origin_id, edit.origin_seq, moment_id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        if let Some((origin_seq, payload, recorded_at_ms)) = logged {
            found = Some(ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: key.workspace_id.clone(),
                origin_id: edit.origin_id.to_owned(),
                origin_seq,
                op_kind: "moment.append".to_owned(),
                payload: serde_json::from_str(&payload).map_err(SyncError::corrupt)?,
                recorded_at_ms,
                relay_seq: None,
            });
        }
    }
    if let Some(op) = found {
        return Ok(OutsideSave::read(conn, &op, key)?
            .map_or(NamedSave::Absent, |save| NamedSave::Arrived(Box::new(save))));
    }
    // A capture journals its edit and its file change in one transaction, at
    // one time. A later one from the same origin shows none is coming.
    let absent = later
        .iter()
        .any(|op| op.recorded_at_ms > edit.recorded_at_ms)
        || conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM moments WHERE workspace_id=?1 AND moment_id=?5) \
                 OR EXISTS(SELECT 1 FROM replication_log WHERE workspace_id=?1 AND origin_id=?2 \
                   AND origin_seq>?3 AND recorded_at_ms>?4) \
                 OR EXISTS(SELECT 1 FROM relay_deferred_ops WHERE workspace_id=?1 AND origin_id=?2 \
                   AND origin_seq>?3 AND json_extract(envelope_json,'$.recordedAtMs')>?4)",
                params![
                    key.workspace_id,
                    edit.origin_id,
                    edit.origin_seq,
                    edit.recorded_at_ms,
                    moment_id
                ],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
    Ok(if absent {
        NamedSave::Absent
    } else {
        NamedSave::Pending
    })
}

/// Decide what `edit` does to the note `key` before the note takes it.
fn judge_saved_edit(
    store: &EngineStore,
    cache: &WriterDocCache,
    key: &DocKey,
    edit: &SavedEdit<'_>,
    pulled: &[ReplicationEnvelope],
) -> Result<Judged, SyncError> {
    if edit.payload.moment_id.is_none() || crate::kept_replay::replaying_now() {
        return Ok(Judged::Joins);
    }
    store.read_with(|conn| judge_saved_edit_in(conn, cache, key, edit, pulled))
}

fn judge_saved_edit_in(
    conn: &Connection,
    cache: &WriterDocCache,
    key: &DocKey,
    edit: &SavedEdit<'_>,
    pulled: &[ReplicationEnvelope],
) -> Result<Judged, SyncError> {
    // A live host's queue, or the ordinary path's own refusal, decides these.
    if !lineage_unbound_in_tx(conn, key)? {
        return Ok(Judged::Joins);
    }
    let path = renamed_ydoc_path_in_tx(conn, key, &edit.payload.path)?;
    let file = match validate_ydoc_identity(conn, key, &path) {
        Ok(current) => current.snapshot,
        Err(SyncError::InvalidInput { .. }) => return Ok(Judged::Joins),
        Err(error) => return Err(error),
    };
    let marker = dohc_engine_collab::read_marker_in(conn, key).map_err(map_collab_hard_error)?;
    let (Some(_), Some(marker)) = (file, marker) else {
        return Ok(Judged::Joins);
    };
    let kind = marker.content_kind;
    if kind == ContentKind::Scene || kind.as_str() != edit.payload.content_kind {
        return Ok(Judged::Joins);
    }
    let asked = open_sync_conflict_id(conn, key)?.is_some();
    if asked && note_mixes_saves_in(conn, key)? {
        return Ok(Judged::Keeps(None));
    }
    let save = match named_save_in(conn, key, edit, pulled)? {
        NamedSave::Absent => return Ok(Judged::Joins),
        NamedSave::Pending => return Ok(Judged::Waits),
        NamedSave::Arrived(save) => save,
    };
    let loaded;
    let note = match cache
        .doc_for_consumer(conn, key)
        .map_err(map_collab_hard_error)?
    {
        Some(note) => note,
        None => {
            loaded = dohc_engine_collab::load_doc_in(conn, key).map_err(map_collab_hard_error)?;
            &loaded
        }
    };
    if note.has_pending_dependencies() {
        return Ok(Judged::Joins);
    }
    // Only the save changed the text, so the note takes it as it is.
    let shown = projection_that_fits(conn, key, note, kind)?;
    if let (Some(shown), Some(before)) = (&shown, &save.before)
        && shown.content == *before
    {
        return Ok(Judged::Joins);
    }
    let with_edit = dohc_engine_collab::Ydoc::wire();
    with_edit
        .apply(&note.encode_full_state())
        .map_err(map_collab_hard_error)?;
    if with_edit.apply(edit.bytes).is_err() || with_edit.has_pending_dependencies() {
        return Ok(Judged::Joins);
    }
    let joined = projection_that_fits(conn, key, &with_edit, kind)?;
    let (Some(shown), Some(joined)) = (shown, joined) else {
        return Ok(Judged::Keeps((!asked).then_some(save)));
    };
    if shown.content == save.saved {
        return Ok(if joined.content == save.saved {
            Judged::Joins
        } else {
            Judged::Repeats
        });
    }
    if let Some(before) = &save.before
        && let MarkdownMergeResult::Merged(lines) =
            merge_markdown(before, &shown.content, &save.saved)
        && keeps_its_spelling(&with_edit, &joined, key, &path, cache)?
        && with_edit
            .rewrite_content_to_markdown_for_fold(kind, &lines)
            .is_ok()
        && projection_that_fits(conn, key, &with_edit, kind)?
            .is_some_and(|merged| merged.content == joined.content)
    {
        return Ok(Judged::Joins);
    }
    Ok(Judged::Keeps((!asked).then_some(save)))
}

/// What the note reads as, or None past the size one file can hold.
fn projection_that_fits(
    conn: &Connection,
    key: &DocKey,
    note: &dohc_engine_collab::Ydoc,
    kind: ContentKind,
) -> Result<Option<dohc_engine_collab::Projection>, SyncError> {
    match project_ydoc_with_store(conn, key, note, kind) {
        Ok(projection) => Ok(Some(projection)),
        Err(SyncError::ProjectionTooLarge { .. }) => Ok(None),
        Err(error) => Err(error),
    }
}

/// Whether writing the note keeps what the saves' own spelling means.
fn keeps_its_spelling(
    note: &dohc_engine_collab::Ydoc,
    projection: &dohc_engine_collab::Projection,
    key: &DocKey,
    path: &str,
    cache: &WriterDocCache,
) -> Result<bool, SyncError> {
    use dohc_engine_collab::markdown_write_safety::{MarkdownWriteSafety, check_witness};
    if projection.markdown_write_safety != MarkdownWriteSafety::UnsafeWitness {
        return Ok(true);
    }
    check_witness(note, key, path, cache.reader_resolver.as_deref()).map_err(map_collab_hard_error)
}

struct TakenEdit {
    outcome: ReplicationApplyOutcome,
    conflicts_opened: i64,
    record_facts: Option<dohc_engine_domain::CollectionRecordApplyFacts>,
}

/// Take an edit [`judge_saved_edit`] kept out of the file. The note takes it
/// and the question about it opens in this one transaction, so nothing can
/// open or settle the note between them.
fn take_saved_edit_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    edit: &SavedEdit<'_>,
    judged: &Judged,
    search_policy: Option<&SearchPolicySnapshot>,
) -> Result<TakenEdit, SyncError> {
    let now_ms = edit.recorded_at_ms;
    require_resolved_local_settlement(tx, key, now_ms)?;
    let marker = dohc_engine_collab::read_marker_in(tx, key)
        .map_err(map_collab_hard_error)?
        .ok_or_else(|| local_corruption("an outside save's note has no marker"))?;
    let note = dohc_engine_collab::load_doc_in(tx, key).map_err(map_collab_hard_error)?;
    let shown = projection_that_fits(tx, key, &note, marker.content_kind)?;
    let Judged::Keeps(save) = judged else {
        let claim = marker
            .lineage_claim_id
            .as_deref()
            .ok_or_else(|| local_corruption("an outside save's note has no lineage"))?;
        // The file holds this text already. The next open starts a new
        // lineage from it, as both computers' files do.
        dohc_engine_collab::archive_active_lineage_in_tx(
            tx,
            key,
            claim,
            &hex_sha256(&note.encode_state_vector()),
            shown
                .map(|shown| hex_sha256(shown.content.as_bytes()))
                .as_deref(),
            now_ms,
        )
        .map_err(map_collab_hard_error)?;
        return Ok(TakenEdit {
            outcome: ReplicationApplyOutcome::Deduped {
                seq: marker.head_update_seq,
            },
            conflicts_opened: 0,
            record_facts: None,
        });
    };
    let path = renamed_ydoc_path_in_tx(tx, key, &edit.payload.path)?;
    let file = validate_ydoc_identity(tx, key, &path)?
        .snapshot
        .ok_or_else(|| local_corruption("an outside save's note has no file"))?;
    // Typing the file does not hold yet is this computer's side of the
    // question, or a copy beside a question that already shows its sides.
    if let Some(shown) = shown.map(|shown| shown.content)
        && shown != file.text
        && !projection_held_in_tx(tx, key, &shown)?
    {
        let complete = CompleteYdocLineage {
            key: key.clone(),
            state: Some((marker, note)),
        };
        if save.is_some() {
            record_lineage_side_in_tx(
                tx,
                &complete,
                &file.path,
                &shown,
                edit.origin_id,
                edit.origin_seq,
                now_ms,
                search_policy,
            )?;
        } else {
            recover_lineage_side_in_tx(tx, &complete, &file.path, &shown, now_ms)?;
        }
    }
    let admitted = admit_remote_update_in(
        tx,
        &WriterDocCache::new(),
        &mut RemoteAppendProbe::default(),
        key,
        &RemoteUpdate {
            origin_id: edit.origin_id.to_owned(),
            origin_seq: edit.origin_seq,
            bytes: edit.bytes.to_vec(),
        },
        edit.payload.actor_origin_id.as_deref(),
        edit.payload.attribution.as_ref(),
        now_ms,
    )
    .map_err(|error| map_collab_payload_error(error, "ydoc.update could not be applied"))?;
    record_mixed_note_in_tx(tx, key, now_ms)?;
    // The saves' own History moments name their authors.
    let covered = Settlement {
        sha256: None,
        moment_order: None,
        path: None,
        coverage: Coverage::Head,
    };
    settlement::record_settlement_in(tx, key, &covered, now_ms).map_err(map_collab_hard_error)?;
    let conflicts_opened = match save {
        Some(save) => save.open_conflict_in_tx(tx, key)?,
        None => {
            if let Some(conflict_id) = open_sync_conflict_id(tx, key)? {
                tx.execute(
                    "DELETE FROM engine_requests WHERE request_id=?1",
                    [ydoc_current_side_request_id(&conflict_id)],
                )
                .map_err(SyncError::persist)?;
            }
            0
        }
    };
    if conflicts_opened > 0 {
        record_ydoc_conflict_count(
            tx,
            &key.workspace_id,
            edit.origin_id,
            edit.origin_seq,
            now_ms,
            conflicts_opened,
        )?;
    }
    Ok(TakenEdit {
        outcome: admitted.outcome,
        conflicts_opened,
        record_facts: admitted.record_facts,
    })
}

/// The record that `claim`, a lineage of the note `key`, mixes saves by
/// letters. It holds the head update it was last recorded at.
fn mixed_saves_request_id(key: &DocKey, claim: &str) -> String {
    format!(
        "sync-ydoc-mixed-saves:{}",
        serde_json::json!([key.workspace_id, key.version_id, key.object_id, claim])
    )
}

fn mixed_saves_recorded_at(
    conn: &Connection,
    key: &DocKey,
    claim: &str,
) -> Result<Option<i64>, SyncError> {
    conn.query_row(
        "SELECT result_seq FROM engine_requests WHERE request_id=?1",
        [mixed_saves_request_id(key, claim)],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

fn record_mixed_saves_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    claim: &str,
    head_update_seq: i64,
    now_ms: i64,
) -> Result<(), SyncError> {
    tx.execute(
        "INSERT INTO engine_requests (request_id,payload_hash,result_seq,committed_at,kind) \
         VALUES (?1,?2,?3,?4,'sync-ydoc-mixed-saves') ON CONFLICT(request_id) DO UPDATE \
         SET result_seq=excluded.result_seq,committed_at=excluded.committed_at",
        params![
            mixed_saves_request_id(key, claim),
            claim,
            head_update_seq,
            now_ms
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

/// Record that the note `key` mixes saves, as it stands at its head.
fn record_mixed_note_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    now_ms: i64,
) -> Result<(), SyncError> {
    let marker = dohc_engine_collab::read_marker_in(tx, key)
        .map_err(map_collab_hard_error)?
        .ok_or_else(|| local_corruption("a note that mixes saves has no marker"))?;
    let claim = marker
        .lineage_claim_id
        .ok_or_else(|| local_corruption("a note that mixes saves has no lineage"))?;
    record_mixed_saves_in_tx(tx, key, &claim, marker.head_update_seq, now_ms)
}

/// The note's lineage and head update, when a record says it mixes saves.
fn mixed_note_in(conn: &Connection, key: &DocKey) -> Result<Option<(String, i64, i64)>, SyncError> {
    let Some(marker) =
        dohc_engine_collab::read_marker_in(conn, key).map_err(map_collab_hard_error)?
    else {
        return Ok(None);
    };
    let Some(claim) = marker.lineage_claim_id else {
        return Ok(None);
    };
    let recorded = mixed_saves_recorded_at(conn, key, &claim)?;
    Ok(recorded.map(|recorded| (claim, marker.head_update_seq, recorded)))
}

/// Whether the note mixes saves that its open question shows apart.
pub(crate) fn note_mixes_saves_in(conn: &Connection, key: &DocKey) -> Result<bool, SyncError> {
    Ok(open_sync_conflict_id(conn, key)?.is_some() && mixed_note_in(conn, key)?.is_some())
}

/// Whether the note holds exactly the saves it mixed, each of which History
/// has. Answering a question closes it before the note is replaced.
pub(crate) fn note_holds_only_mixed_saves_in(
    conn: &Connection,
    key: &DocKey,
) -> Result<bool, SyncError> {
    Ok(mixed_note_in(conn, key)?.is_some_and(|(_, head, recorded)| head == recorded))
}

/// Whether the outside save's edit that leads the queue can join what an open
/// editor shows. Any other update can.
fn first_saved_edit_joins(store: &EngineStore, key: &DocKey) -> Result<bool, SyncError> {
    let first: Option<(String, i64, i64, String)> = store.read_with(|conn| {
        conn.query_row(
            "SELECT log.origin_id,log.origin_seq,log.recorded_at_ms,log.payload_json \
             FROM ydoc_deferred_updates AS deferred JOIN replication_log AS log \
               ON log.workspace_id=deferred.workspace_id AND log.origin_id=deferred.origin_id \
              AND log.origin_seq=deferred.origin_seq \
             WHERE deferred.workspace_id=?1 AND deferred.version_id=?2 \
               AND deferred.object_id=?3 AND log.op_kind='ydoc.update' \
             ORDER BY deferred.relay_seq,log.origin_id,log.origin_seq LIMIT 1",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)
    })?;
    let Some((origin_id, origin_seq, recorded_at_ms, payload)) = first else {
        return Ok(true);
    };
    let payload: YdocUpdatePayload = serde_json::from_str(&payload)
        .map_err(|_| local_corruption("parked ydoc.update payload is malformed"))?;
    if payload.moment_id.is_none() || payload.is_base_state {
        return Ok(true);
    }
    let bytes = store
        .get_binary_blob(&payload.update_blob_sha256)?
        .ok_or(SyncError::BlobInvalid)?;
    let edit = SavedEdit {
        payload: &payload,
        origin_id: &origin_id,
        origin_seq,
        recorded_at_ms,
        bytes: &bytes,
    };
    let judged = judge_saved_edit(store, &WriterDocCache::new(), key, &edit, &[])?;
    Ok(matches!(judged, Judged::Joins))
}

/// Whether the note already took the edit that names the file change
/// `moment_id`, so the change adds only its History. Either the file reads
/// with the save, or a question shows the save. `same_path` says the change
/// names the file where this device has it.
pub(crate) fn outside_save_joined_in_tx(
    tx: &rusqlite::Transaction<'_>,
    envelope: &ReplicationEnvelope,
    version_id: &str,
    object_id: &str,
    moment_id: &str,
    same_path: bool,
) -> Result<bool, SyncError> {
    let on_head: Option<bool> = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_docs d WHERE d.workspace_id=?1 AND d.version_id=?2 \
               AND d.object_id=?3 AND d.lineage_claim_status='exact' \
               AND d.lineage_claim_id=json_extract(r.payload_json,'$.lineageClaimId')) \
             FROM replication_log r WHERE r.workspace_id=?1 AND r.origin_id=?4 AND r.origin_seq=(\
               SELECT MAX(origin_seq) FROM replication_log INDEXED BY replication_ydoc_origin_document \
               WHERE workspace_id=?1 AND origin_id=?4 AND origin_seq<?5 AND op_kind='ydoc.update' \
                 AND json_extract(payload_json,'$.versionId')=?2 AND json_extract(payload_json,'$.objectId')=?3) \
               AND r.apply_disposition='applied' AND json_extract(r.payload_json,'$.momentId')=?6 \
               AND NOT EXISTS(SELECT 1 FROM ydoc_deferred_updates q WHERE q.workspace_id=?1 \
                 AND q.origin_id=r.origin_id AND q.origin_seq=r.origin_seq)",
            params![
                envelope.workspace_id,
                version_id,
                object_id,
                envelope.origin_id,
                envelope.origin_seq,
                moment_id
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some(on_head) = on_head else {
        return Ok(false);
    };
    let asks_about_it: Option<bool> = tx
        .query_row(
            "SELECT MAX(incoming_latest_moment_id IS ?4) FROM conflicts WHERE workspace_id=?1 \
               AND target_version_id=?2 AND incoming_object_id=?3 AND metadata_origin='sync' \
               AND (status='open' OR incoming_latest_moment_id IS ?4)",
            params![envelope.workspace_id, version_id, object_id, moment_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    Ok(asks_about_it.unwrap_or(on_head && same_path))
}

/// Drain a closed note whose queue holds the edit that names the file change
/// `envelope`, before the change itself applies.
pub(crate) fn drain_for_file_change(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    leases: &dyn LeaseProbe,
    batch: bool,
) -> Result<YdocDrainResult, SyncError> {
    let field = |name: &str| envelope.payload[name].as_str().unwrap_or_default();
    let Ok(key) = DocKey::new(
        envelope.workspace_id.as_str(),
        field("versionId"),
        field("objectId"),
    ) else {
        return Ok(YdocDrainResult::default());
    };
    let queued: bool = store.read_with(|conn| {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates q JOIN replication_log l \
               ON l.workspace_id=q.workspace_id AND l.origin_id=q.origin_id \
                 AND l.origin_seq=q.origin_seq \
             WHERE q.workspace_id=?1 AND q.version_id=?2 AND q.object_id=?3 AND q.origin_id=?4 \
               AND json_extract(l.payload_json,'$.momentId')=?5)",
            params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                envelope.origin_id,
                field("momentId")
            ],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)
    })?;
    if !queued || leases.is_live(&key) {
        return Ok(YdocDrainResult::default());
    }
    drain_deferred_ydoc_in_batch(
        store,
        cache,
        &key,
        faults,
        batch,
        std::slice::from_ref(envelope),
    )
}

/// Store projected content for the conflict UI to hydrate from `blobs`.
fn put_projection_text_blob(
    tx: &rusqlite::Transaction<'_>,
    content: &str,
    sha256: &str,
) -> Result<(), SyncError> {
    text::insert(tx, sha256, content.len() as i64, content, true).map_err(SyncError::persist)?;
    Ok(())
}

struct AuthorizedSceneAsset {
    bytes: Vec<u8>,
    byte_length: usize,
}

pub(crate) enum SceneAssetWait {
    Head { path: String, sha256: String },
    Blob { sha256: String },
}

pub(crate) struct SceneProjectionError {
    pub error: SyncError,
    pub waiting_asset: Option<Box<SceneAssetWait>>,
}

impl From<SyncError> for SceneProjectionError {
    fn from(error: SyncError) -> Self {
        Self {
            error,
            waiting_asset: None,
        }
    }
}

impl SceneProjectionError {
    fn head_pending(asset: &dohc_engine_collab::SceneAsset) -> Self {
        Self {
            error: SyncError::RetryableState {
                reason: "scene asset head is pending",
            },
            waiting_asset: Some(Box::new(SceneAssetWait::Head {
                path: asset.path.clone(),
                sha256: asset.sha256.clone(),
            })),
        }
    }

    fn blob_pending(asset: &dohc_engine_collab::SceneAsset) -> Self {
        Self {
            error: SyncError::RetryableState {
                reason: "scene asset blob is pending",
            },
            waiting_asset: Some(Box::new(SceneAssetWait::Blob {
                sha256: asset.sha256.clone(),
            })),
        }
    }
}

fn authorize_scene_asset_with_store(
    conn: &Connection,
    key: &DocKey,
    asset: &dohc_engine_collab::SceneAsset,
) -> Result<AuthorizedSceneAsset, SceneProjectionError> {
    let expected = dohc_engine_collab::scene_asset_ref(
        &key.workspace_id,
        &key.version_id,
        &key.object_id,
        &asset.sha256,
        &asset.mime_type,
    )
    .map_err(|_| SyncError::InvalidInput {
        reason: "scene asset authority is invalid",
    })?;
    let (classification, normalized) = classify_engine_file_path_normalized(&asset.path);
    if asset.path != expected
        || classification != PathClassification::Tracked
        || normalized.as_deref() != Some(asset.path.as_str())
    {
        return Err(SyncError::InvalidInput {
            reason: "scene asset authority is invalid",
        }
        .into());
    }
    let head: Option<(String, Option<String>, Option<i64>)> = conn
        .query_row(
            "SELECT COALESCE(s.content_kind, 'text'), s.binary_sha256, b.byte_length \
                 FROM path_aliases a JOIN snapshots s \
                    ON s.workspace_id=a.workspace_id AND s.version_id=a.version_id \
                   AND s.object_id=a.object_id \
                 LEFT JOIN binary_blobs b ON b.sha256=s.binary_sha256 \
                  WHERE a.workspace_id=?1 AND a.version_id=?2 AND a.path=?3",
            params![key.workspace_id, key.version_id, asset.path],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let byte_length = match head {
        Some((kind, sha256, byte_length)) => {
            if kind != "binary" || sha256.as_deref() != Some(asset.sha256.as_str()) {
                return Err(SyncError::InvalidInput {
                    reason: "scene asset authority is invalid",
                }
                .into());
            }
            byte_length.ok_or_else(|| SceneProjectionError::blob_pending(asset))?
        }
        None => retired_scene_asset_byte_length(conn, key, &asset.path, &asset.sha256)?
            .ok_or_else(|| SceneProjectionError::head_pending(asset))?,
    }
    .try_into()
    .map_err(|_| SyncError::InvalidInput {
        reason: "scene asset authority is invalid",
    })?;
    let bytes = get_binary_blob(conn, &asset.sha256)
        .map_err(SyncError::from)?
        .ok_or_else(|| SceneProjectionError::blob_pending(asset))?;
    if hex_sha256(&bytes) != asset.sha256 {
        return Err(SyncError::InvalidInput {
            reason: "scene asset authority is invalid",
        }
        .into());
    }
    Ok(AuthorizedSceneAsset { bytes, byte_length })
}

/// Verify that a scene asset belongs to this lineage and has its exact blob.
pub fn validate_scene_asset_with_store(
    conn: &Connection,
    key: &DocKey,
    asset: &dohc_engine_collab::SceneAsset,
) -> Result<(), SyncError> {
    authorize_scene_asset_with_store(conn, key, asset)
        .map(|_| ())
        .map_err(|failure| failure.error)
}

/// The text of the object's current snapshot in its version: the file the
/// last settle or capture left on disk.
fn local_snapshot_text(conn: &Connection, key: &DocKey) -> Result<Option<String>, SyncError> {
    conn.query_row(
        "SELECT b.sha256 FROM snapshots s JOIN blobs b ON b.sha256 = s.blob_sha256 \
         WHERE s.workspace_id = ?1 AND s.version_id = ?2 AND s.object_id = ?3 \
           AND s.content_kind = 'text'",
        params![key.workspace_id, key.version_id, key.object_id],
        |row| text::optional_from_row(conn, row, 0),
    )
    .optional()
    .map(Option::flatten)
    .map_err(SyncError::corrupt)
}

/// Project one canonical live document through authoritative versioned state.
/// Scene bytes never enter the Y.Doc; they resolve from the same workspace and
/// version as its lineage and are injected only into the portable artifact.
pub fn project_ydoc_with_store(
    conn: &Connection,
    key: &DocKey,
    doc: &dohc_engine_collab::Ydoc,
    content_kind: dohc_engine_collab::ContentKind,
) -> Result<dohc_engine_collab::Projection, SyncError> {
    project_ydoc_inner(conn, key, doc, content_kind, None)
}

/// [`project_ydoc_with_store`], with the Node Markdown reader proving a note
/// whose source it built against the version's current file.
pub fn project_ydoc_with_reader(
    conn: &Connection,
    key: &DocKey,
    doc: &dohc_engine_collab::Ydoc,
    content_kind: dohc_engine_collab::ContentKind,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
) -> Result<dohc_engine_collab::Projection, SyncError> {
    let reader = |doc: &dohc_engine_collab::Ydoc, canonical: &str| {
        dohc_engine_collab::reader_resolver::resolve(conn, key, doc, canonical, resolver)
            .map_err(map_collab_hard_error)
    };
    project_ydoc_inner(conn, key, doc, content_kind, Some(&reader))
}

fn project_ydoc_inner(
    conn: &Connection,
    key: &DocKey,
    doc: &dohc_engine_collab::Ydoc,
    content_kind: dohc_engine_collab::ContentKind,
    reader: Option<&dyn dohc_engine_collab::ydoc::MarkdownReader<SyncError>>,
) -> Result<dohc_engine_collab::Projection, SyncError> {
    if content_kind == dohc_engine_collab::ContentKind::Scene {
        return project_scene_with_store(conn, key, doc).map_err(|failure| failure.error);
    }
    let projection = doc
        .project(content_kind)
        .map_err(|error| map_projection_error(error, "ydoc projection is invalid"))?;
    doc.settled_markdown(projection, || local_snapshot_text(conn, key), reader)
}

/// Validate a pre-folded scene against authoritative versioned asset state and
/// the exact bounded portable projection cap without folding the Y.Doc again.
pub fn validate_folded_scene_with_store(
    conn: &Connection,
    key: &DocKey,
    folded: &dohc_engine_collab::FoldedScene,
) -> Result<(), SyncError> {
    project_folded_scene_with_store(conn, key, folded)
        .map(|_| ())
        .map_err(|failure| failure.error)
}

pub(crate) fn project_scene_with_store(
    conn: &Connection,
    key: &DocKey,
    doc: &dohc_engine_collab::Ydoc,
) -> Result<dohc_engine_collab::Projection, SceneProjectionError> {
    let folded = doc.fold_scene();
    let content = project_folded_scene_with_store(conn, key, &folded)?;
    Ok(dohc_engine_collab::Projection {
        content,
        content_kind: dohc_engine_collab::ContentKind::Scene,
        source_state_vector_sha256: hex_sha256(&doc.encode_state_vector()),
        destructive: false,
        markdown_write_safety: dohc_engine_collab::ydoc::MarkdownWriteSafety::NotMarkdown,
        witness_source_sha256: None,
    })
}

fn project_folded_scene_with_store(
    conn: &Connection,
    key: &DocKey,
    folded: &dohc_engine_collab::FoldedScene,
) -> Result<String, SceneProjectionError> {
    // The unhydrated portable form bounds the scene-owned JSON before any
    // binary reads. Track a lower bound for the final data URLs as each asset
    // is resolved so repeated files cannot accumulate unbounded raw blobs only
    // to be refused by the serializer afterward.
    let mut projected_bytes = folded
        .portable_json()
        .map_err(|error| map_projection_error(error, "scene projection is invalid"))?
        .len();
    let referenced: std::collections::BTreeSet<&str> = folded
        .elements
        .iter()
        .filter(|element| element.get("type").and_then(serde_json::Value::as_str) == Some("image"))
        .filter_map(|element| element.get("fileId").and_then(serde_json::Value::as_str))
        .collect();
    let mut bytes_by_id = std::collections::BTreeMap::new();
    for id in referenced {
        let asset = folded.assets.get(id).ok_or(SyncError::InvalidInput {
            reason: "scene asset record is invalid",
        })?;
        let authorized = authorize_scene_asset_with_store(conn, key, asset)?;
        let data_url_len =
            dohc_engine_collab::scene_data_url_len(&asset.mime_type, authorized.byte_length)
                .map_err(|error| map_projection_error(error, "scene projection is invalid"))?;
        projected_bytes =
            projected_bytes
                .checked_add(data_url_len)
                .ok_or(SyncError::ProjectionTooLarge {
                    constraint: "MAX_PROJECTION_BYTES",
                    actual_bytes: usize::MAX,
                    limit_bytes: dohc_engine_collab::limits::MAX_PROJECTION_BYTES,
                })?;
        if projected_bytes > dohc_engine_collab::limits::MAX_PROJECTION_BYTES {
            return Err(SyncError::ProjectionTooLarge {
                constraint: "MAX_PROJECTION_BYTES",
                actual_bytes: projected_bytes,
                limit_bytes: dohc_engine_collab::limits::MAX_PROJECTION_BYTES,
            }
            .into());
        }
        bytes_by_id.insert(id.to_owned(), authorized.bytes);
    }
    folded
        .portable_json_with_asset_bytes(&bytes_by_id)
        .map_err(|error| map_projection_error(error, "scene projection is invalid").into())
}

macro_rules! retired_scene_asset_sql {
    ($workspace:literal, $version:literal, $path:literal, $sha256:literal) => {
        concat!(
            "SELECT b.byte_length FROM moments deleted \
         JOIN moments producer ON producer.workspace_id=deleted.workspace_id \
           AND producer.moment_id=deleted.before_latest_moment_id \
         JOIN binary_blobs b ON b.sha256=deleted.before_binary_sha256 \
         WHERE deleted.workspace_id=",
            $workspace,
            " AND deleted.version_id=",
            $version,
            " AND deleted.path=",
            $path,
            // Repeat the partial-index predicate; all scene asset refs have this prefix, so results are unchanged.
            " \
           AND deleted.path GLOB 'assets/excalidraw/*' \
           AND deleted.operation='delete' AND COALESCE(deleted.sync_record_only,0)=0 \
           AND deleted.before_present=2 AND deleted.before_content_kind='binary' \
           AND deleted.before_binary_sha256=",
            $sha256,
            " AND deleted.payload_before_path=",
            $path,
            " \
           AND deleted.payload_before_content_kind='binary' \
           AND deleted.payload_before_blob_sha256=",
            $sha256,
            " \
           AND producer.version_id=deleted.version_id \
           AND producer.object_id=deleted.object_id \
           AND producer.operation='write' AND COALESCE(producer.sync_record_only,0)=0 \
           AND producer.after_content_kind='binary' \
           AND producer.after_binary_sha256=",
            $sha256,
            " AND producer.path=",
            $path,
            " \
           AND producer.payload_after_path=",
            $path,
            " \
           AND producer.payload_after_content_kind='binary' \
           AND producer.payload_after_blob_sha256=",
            $sha256,
            " \
           AND NOT EXISTS (SELECT 1 FROM moments newer \
             WHERE newer.workspace_id=deleted.workspace_id \
               AND newer.version_id=deleted.version_id AND newer.path=deleted.path ",
            // Repeat the partial-index predicate; all scene asset refs have this prefix, so results are unchanged.
            "AND newer.path GLOB 'assets/excalidraw/*' \
               AND COALESCE(newer.sync_record_only,0)=0 \
               AND ",
            dohc_engine_domain::exclude_capture_recovery_sql!("newer"),
            " \
               AND newer.moment_order>deleted.moment_order) \
         "
        )
    };
}
pub(crate) use retired_scene_asset_sql;

/// Resolve a scene asset whose generated sidecar head was retired after the
/// file disappeared from disk. The current delete and its exact producer are
/// the authority; a blob referenced elsewhere in the workspace is not.
fn retired_scene_asset_byte_length(
    conn: &Connection,
    key: &DocKey,
    path: &str,
    sha256: &str,
) -> Result<Option<i64>, SyncError> {
    conn.query_row(
        concat!(
            retired_scene_asset_sql!("?1", "?2", "?3", "?4"),
            " ORDER BY deleted.moment_order DESC LIMIT 1"
        ),
        params![key.workspace_id, key.version_id, path, sha256],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

fn map_projection_error(
    error: dohc_engine_collab::CollabError,
    invalid_reason: &'static str,
) -> SyncError {
    match error {
        dohc_engine_collab::CollabError::ProjectionTooLarge { actual, max } => {
            SyncError::ProjectionTooLarge {
                constraint: "MAX_PROJECTION_BYTES",
                actual_bytes: actual,
                limit_bytes: max,
            }
        }
        _ => SyncError::InvalidInput {
            reason: invalid_reason,
        },
    }
}

/// Oracle parity for applied `ydoc.update` ops (`projectYDocUpdate` →
/// `writeTextFileInDb` → CRDT rows): every NON-DEFERRED apply materializes
/// its projection — moment, snapshot, and durable materialization job — in
/// the same admission transaction, so `versionedText.read`, search, and the
/// disk pipeline advance with the relay cursor instead of trailing it until
/// someone manually opens and settles the doc.
fn require_resolved_local_settlement(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    now_ms: i64,
) -> Result<(), SyncError> {
    let unresolved: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 \
         AND object_id=?3 AND settle_prior_update_seq IS NOT NULL)",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if unresolved
        && !dohc_engine_collab::author_coverage::reconcile_in(tx, key, now_ms)
            .map_err(map_collab_hard_error)?
    {
        return Err(SyncError::RetryableState {
            reason: "settlement-materialization-pending",
        });
    }
    Ok(())
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MarkdownProjectionRetry {
    origin_id: String,
    origin_seq: i64,
    provisional_author: bool,
    actor_origin_id: Option<String>,
    attribution: Option<dohc_engine_domain::ChangeAttribution>,
}

fn record_markdown_hold_in_tx(
    tx: &rusqlite::Transaction<'_>,
    error: &SyncError,
    inputs: MarkdownProjectionRetry,
    now_ms: i64,
) -> Result<(), SyncError> {
    let SyncError::MarkdownWriteHeld {
        key,
        path,
        head_sha256,
        checkpoint_sha256,
    } = error
    else {
        return Err(local_corruption("expected a held Markdown projection"));
    };
    let marker = dohc_engine_collab::read_marker_in(tx, key)
        .map_err(map_collab_hard_error)?
        .ok_or_else(|| local_corruption("held Markdown projection has no lineage"))?;
    dohc_engine_collab::markdown_write_obligations::record_in(
        tx,
        &dohc_engine_collab::markdown_write_obligations::Obligation {
            order: 0,
            key: (**key).clone(),
            lineage_claim_id: marker.lineage_claim_id.unwrap_or_default(),
            operation_id: format!("{}:{}", inputs.origin_id, inputs.origin_seq),
            kind: dohc_engine_collab::markdown_write_obligations::Kind::SyncProjection,
            path: path.clone(),
            retry_inputs: serde_json::to_value(inputs).map_err(SyncError::corrupt)?,
            held_checkpoint_sha256: Some(checkpoint_sha256.clone()),
            held_head_sha256: head_sha256.clone(),
            source_sha256: None,
            settled_head_sha256: None,
        },
        now_ms,
    )
    .map_err(map_collab_hard_error)
}

#[allow(clippy::too_many_arguments)]
fn project_retaining_markdown_hold_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    doc: &dohc_engine_collab::Ydoc,
    content_kind: ContentKind,
    origin_id: &str,
    origin_seq: i64,
    now_ms: i64,
    search_policy: Option<&SearchPolicySnapshot>,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
) -> Result<bool, SyncError> {
    tx.execute_batch("SAVEPOINT markdown_base_projection")
        .map_err(SyncError::persist)?;
    match project_and_write_in_tx(
        tx,
        key,
        path,
        doc,
        content_kind,
        origin_id,
        origin_seq,
        now_ms,
        search_policy,
        resolver,
    ) {
        Ok(_) => {
            tx.execute_batch("RELEASE markdown_base_projection")
                .map_err(SyncError::persist)?;
            Ok(false)
        }
        Err(error @ SyncError::MarkdownWriteHeld { .. }) => {
            tx.execute_batch(
                "ROLLBACK TO markdown_base_projection; RELEASE markdown_base_projection",
            )
            .map_err(SyncError::persist)?;
            record_markdown_hold_in_tx(
                tx,
                &error,
                MarkdownProjectionRetry {
                    origin_id: origin_id.to_owned(),
                    origin_seq,
                    provisional_author: false,
                    actor_origin_id: None,
                    attribution: None,
                },
                now_ms,
            )?;
            crate::apply::persist_refusal(
                tx,
                &deferred_ydoc_refusal(key, origin_id, origin_seq, "markdown-write-held"),
            )?;
            Ok(true)
        }
        Err(error) => Err(error),
    }
}

/// Retry the original projection and its remaining audit and sharing work together.
pub fn retry_markdown_projection_in_tx(
    tx: &rusqlite::Transaction<'_>,
    owed: &dohc_engine_collab::markdown_write_obligations::Obligation,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
    search_policy: Option<&SearchPolicySnapshot>,
    now_ms: i64,
) -> Result<crate::BaseOrigination, SyncError> {
    let key = &owed.key;
    let marker = dohc_engine_collab::read_marker_in(tx, key)
        .map_err(map_collab_hard_error)?
        .ok_or_else(|| local_corruption("held Markdown projection has no lineage"))?;
    if marker.lineage_claim_id.as_deref().unwrap_or("") != owed.lineage_claim_id
        || marker.path.as_deref().is_some_and(|path| path != owed.path)
    {
        return Err(SyncError::RetryableState {
            reason: "ydoc-lineage-changed",
        });
    }
    require_unfenced_lineage(tx, key)?;
    dohc_engine_collab::owner_outbox::require_ordinary_settlement(tx, key)
        .map_err(map_collab_hard_error)?;
    let inputs: MarkdownProjectionRetry =
        serde_json::from_value(owed.retry_inputs.clone()).map_err(SyncError::corrupt)?;
    let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_collab_hard_error)?;
    if doc.has_pending_dependencies() {
        return Err(SyncError::RetryableState {
            reason: "missing Y.Doc dependencies",
        });
    }
    let created = project_and_write_in_tx(
        tx,
        key,
        &owed.path,
        &doc,
        marker.content_kind,
        &inputs.origin_id,
        inputs.origin_seq,
        now_ms,
        search_policy,
        resolver,
    )?;
    if created && inputs.provisional_author {
        let moment = ydoc_apply_moment_id(key, &owed.path, &inputs.origin_id, inputs.origin_seq);
        tx.execute("INSERT INTO engine_requests(request_id,payload_hash,result_seq,committed_at,kind) \
            VALUES ('sync-ydoc-provisional-author:'||json_array(?1,?2,?3),?4,?5,?6,'sync-ydoc-provisional-author') \
            ON CONFLICT(request_id) DO UPDATE SET payload_hash=excluded.payload_hash,result_seq=excluded.result_seq,\
            committed_at=excluded.committed_at WHERE engine_requests.kind='sync-ydoc-provisional-author'",
            params![key.workspace_id,key.version_id,key.object_id,moment,inputs.origin_seq,now_ms])
            .map_err(SyncError::persist)?;
    }
    let sharing = crate::originate_ydoc_base_in_tx(
        tx,
        key,
        &owed.path,
        inputs.actor_origin_id.as_deref(),
        inputs.attribution.as_ref(),
        now_ms,
    )?;
    dohc_engine_collab::markdown_write_obligations::complete_in(tx, owed, now_ms)
        .map_err(map_collab_hard_error)?;
    crate::refusal_notices::clear_lineage_in_tx(
        tx,
        &key.workspace_id,
        &key.version_id,
        &key.object_id,
        &owed.lineage_claim_id,
    )?;
    Ok(sharing)
}

/// Returns whether this projection created a History moment.
#[allow(clippy::too_many_arguments)]
pub fn project_and_write_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    doc: &dohc_engine_collab::Ydoc,
    content_kind: dohc_engine_collab::ContentKind,
    origin_id: &str,
    origin_seq: i64,
    now_ms: i64,
    search_policy: Option<&SearchPolicySnapshot>,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
) -> Result<bool, SyncError> {
    require_resolved_local_settlement(tx, key, now_ms)?;
    let current = validate_ydoc_identity(tx, key, path)?;
    let mut projection = project_ydoc_with_store(tx, key, doc, content_kind)?;
    let lineage: Option<String> = tx.query_row(
        "SELECT lineage_claim_id FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        params![key.workspace_id, key.version_id, key.object_id], |row| row.get(0),
    ).optional().map_err(SyncError::corrupt)?.flatten();
    // An open sync conflict owns the head. Coalesce the Y.Doc's side to this
    // projection, unless it asks about two names. An incoming side leaves the
    // head until resolution. A current side writes the head and moves with it,
    // so the incoming file stays under review.
    let mut ydoc_current_side = None;
    if let Some(conflict_id) = open_sync_conflict_id(tx, key)? {
        if ydoc_holds_current_side_in_tx(tx, &conflict_id)? {
            ydoc_current_side = Some(conflict_id);
        } else if note_mixes_saves_in(tx, key)? {
            // The question shows both saves. The note's mix of them is
            // neither, and an answer replaces it. Typing that arrives now has
            // its own saved version on its way.
            record_mixed_note_in_tx(tx, key, now_ms)?;
            return Ok(false);
        } else {
            let projected_sha = dohc_engine_storage::hex_sha256(projection.content.as_bytes());
            put_projection_text_blob(tx, &projection.content, &projected_sha)?;
            let matches_reviewed_side: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM conflicts \
                     WHERE workspace_id=?1 AND conflict_id=?2 AND (\
                       (current_exists=1 AND current_content_kind='text' \
                        AND current_blob_sha256=?3) OR \
                       (incoming_exists=1 AND incoming_content_kind='text' \
                        AND incoming_blob_sha256=?3)))",
                    params![key.workspace_id, conflict_id, projected_sha],
                    |row| row.get(0),
                )
                .map_err(SyncError::corrupt)?;
            // A resolution rewrite names bytes the open conflict already shows.
            // Keep both side anchors stable for the ordered resolve that follows.
            // Typing doesn't say which of two names it belongs to, so that
            // question shows saved versions only. An answer keeps the typing.
            if !matches_reviewed_side && !asks_about_two_names_in_tx(tx, key)? {
                crate::moment_apply::coalesce_conflict_side(
                    tx,
                    &key.workspace_id,
                    &conflict_id,
                    crate::moment_apply::ConflictRole::Incoming,
                    &crate::moment_apply::ConflictSide {
                        exists: true,
                        path: path.to_owned(),
                        object_id: Some(key.object_id.clone()),
                        kind: Some(crate::moment_apply::ContentKind::Text),
                        digest: Some(projected_sha),
                        updated_at_ms: Some(now_ms),
                        latest_moment_id: Some(ydoc_apply_moment_id(
                            key, path, origin_id, origin_seq,
                        )),
                        metadata: Some(crate::moment_apply::Metadata {
                            origin: "sync".to_owned(),
                            summary: None,
                            correlation_id: None,
                        }),
                    },
                    now_ms,
                )?;
            }
            return Ok(false);
        }
    }
    // A deterministic per-envelope id keeps a retained drain's retry on its
    // original History row, even after another write advances the head.
    let moment_id = ydoc_apply_moment_id(key, path, origin_id, origin_seq);
    // A retained drain can replay after its coverage was consumed or audited.
    // Reuse the recorded authors; the domain still checks all write identity fields.
    let recorded_authors: Option<Option<String>> = tx
        .query_row(
            "SELECT author_json FROM moments WHERE workspace_id=?1 AND moment_id=?2 \
             AND version_id=?3 AND object_id=?4 AND path=?5 AND metadata_origin='ydoc' \
             AND operation='write' AND COALESCE(sync_record_only,0)=0",
            params![
                key.workspace_id,
                moment_id,
                key.version_id,
                key.object_id,
                path
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let replayed = recorded_authors.is_some();
    // Converged content needs no new moment/job. Refresh the settled digest:
    // capture may have reached these bytes while that digest stayed behind,
    // which would leave the next settlement in ConflictStaleTarget.
    let projected_sha = dohc_engine_storage::hex_sha256(projection.content.as_bytes());
    if let Some(snapshot) = current
        .snapshot
        .as_ref()
        .filter(|snapshot| snapshot.blob_sha256 == projected_sha)
    {
        // The original projection already consumed its interval. A retry must
        // leave edits made afterward for their own settlement.
        let settled = Settlement {
            sha256: Some(&snapshot.blob_sha256),
            moment_order: None,
            path: Some(path),
            coverage: if replayed {
                Coverage::Untouched
            } else {
                Coverage::Head
            },
        };
        settlement::record_settlement_in(tx, key, &settled, now_ms)
            .map_err(map_collab_hard_error)?;
        if content_kind == dohc_engine_collab::ContentKind::Richdoc {
            dohc_engine_domain::synchronize_collection_frontmatter_index_in_tx(
                tx,
                &key.workspace_id,
                &key.version_id,
                &key.object_id,
                &doc.frontmatter_json(),
            )
            .map_err(map_domain_hard_error)?;
        }
        if let Some(lineage) = lineage.as_deref() {
            crate::refusal_notices::clear_lineage_in_tx(
                tx,
                &key.workspace_id,
                &key.version_id,
                &key.object_id,
                lineage,
            )?;
        }
        return Ok(false);
    }
    use dohc_engine_collab::markdown_write_safety::{self, MarkdownWriteSafety};
    let head_sha256 = current
        .snapshot
        .as_ref()
        .map(|snapshot| snapshot.blob_sha256.as_str());
    if markdown_write_safety::holds(
        &projection.markdown_write_safety,
        projection.witness_source_sha256.as_deref(),
        head_sha256,
    ) {
        if !markdown_write_safety::check_witness(doc, key, path, resolver)
            .map_err(map_collab_hard_error)?
        {
            return Err(SyncError::MarkdownWriteHeld {
                key: Box::new(key.clone()),
                path: path.to_owned(),
                head_sha256: head_sha256.map(ToOwned::to_owned),
                checkpoint_sha256: hex_sha256(&doc.encode_full_state()),
            });
        }
        projection.markdown_write_safety = MarkdownWriteSafety::SafeWitness;
    }
    if content_kind == dohc_engine_collab::ContentKind::Richdoc {
        dohc_engine_domain::synchronize_collection_frontmatter_index_in_tx(
            tx,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
            &doc.frontmatter_json(),
        )
        .map_err(map_domain_hard_error)?;
    }
    if let Some(lineage) = lineage.as_deref() {
        crate::refusal_notices::clear_lineage_in_tx(
            tx,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
            lineage,
        )?;
    }
    let authors = match recorded_authors {
        Some(authors) => authors,
        None => dohc_engine_collab::author_coverage::interval_in(tx, key, i64::MAX)
            .map_err(map_collab_hard_error)?
            .moment_json(),
    };
    let result = write_lineage_head_in_tx(
        tx,
        &current,
        key,
        path,
        &projection.content,
        moment_id,
        authors,
        now_ms,
        search_policy,
        |error| map_domain_payload_error(error, "ydoc.update projection write failed"),
    )?;
    crate::live_audit::annotate_projected_moment_in_tx(tx, key, path, origin_id, origin_seq)?;
    dohc_engine_collab::markdown_write_obligations::advance_refresh_head_in(
        tx,
        key,
        lineage.as_deref(),
        head_sha256,
        &result.snapshot.blob_sha256,
        now_ms,
    )
    .map_err(map_collab_hard_error)?;
    let settles_owner_edits = !result.deduped
        && owner_edits_unsettled_in(tx, key)?
        && dohc_engine_collab::owner_outbox::release::owner_saves_publish_in(tx, key)
            .map_err(map_owner_retirement_error)?;
    // Later envelopes may supersede this disk projection; the history moment already covers its interval.
    if !(replayed && result.deduped) {
        let consumed = Settlement {
            sha256: None,
            moment_order: None,
            path: None,
            coverage: Coverage::Head,
        };
        settlement::record_settlement_in(tx, key, &consumed, now_ms)
            .map_err(map_collab_hard_error)?;
    }
    if settles_owner_edits && crate::workspace_journals_file_moments_in_tx(tx, &key.workspace_id)? {
        crate::enrolment::journal_owner_save_in_tx(tx, key, &result.moment.moment_id)?;
    }
    // The pulled projection IS the settled artifact (its job materializes
    // it): advance the marker exactly like a local settle would. Leaving the
    // old locally-settled sha behind would make the next session's settle
    // expectation trail the remote head — permanent ConflictStaleTarget.
    // The journal above reads the artifact refusals this hash clears, so it
    // lands after the journal.
    let settled = Settlement {
        sha256: Some(&projected_sha),
        moment_order: Some(result.moment.moment_order),
        path: Some(path),
        coverage: Coverage::Untouched,
    };
    settlement::record_settlement_in(tx, key, &settled, now_ms).map_err(map_collab_hard_error)?;
    if let Some(conflict_id) = ydoc_current_side.as_deref() {
        crate::moment_apply::coalesce_conflict_side(
            tx,
            &key.workspace_id,
            conflict_id,
            crate::moment_apply::ConflictRole::Current,
            &text_snapshot_side(&result.snapshot),
            now_ms,
        )?;
    }
    Ok(!result.deduped)
}

pub fn apply_ydoc_envelope(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    leases: &dyn LeaseProbe,
) -> Result<ApplyOutcome<YdocApplyResult>, SyncError> {
    apply_ydoc_envelope_in_batch(
        store,
        cache,
        envelope,
        faults,
        leases,
        false,
        None,
        &UnadmittedBases::new(),
        &[],
    )
}

/// `relay_namespace` names the feed a pull read `envelope` from, when the
/// pull's trusted configuration names one. `unadmitted` holds the pull's
/// documents whose base the relay can admit only after `envelope`. `pulled`
/// is the pull's other work, where an outside save's edit finds its file change.
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_ydoc_envelope_in_batch(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    leases: &dyn LeaseProbe,
    batch_inactive: bool,
    relay_namespace: Option<&str>,
    unadmitted: &UnadmittedBases,
    pulled: &[ReplicationEnvelope],
) -> Result<ApplyOutcome<YdocApplyResult>, SyncError> {
    const REDELIVERY_PROBE: &str = "ydoc-redelivery-probe";
    let tails = &cache.released_tails(store);
    if envelope.op_kind != "ydoc.update" {
        return Err(SyncError::UnsupportedOperation);
    }
    let payload: YdocUpdatePayload = match Deserialize::deserialize(&envelope.payload) {
        Ok(payload) => payload,
        Err(_) => {
            return refuse_ydoc(store, envelope, faults, "ydoc.update payload is malformed");
        }
    };
    if !valid_lineage_claim_id(&payload.lineage_claim_id)
        || (payload.is_base_state && payload.lineage_claim_id != payload.update_blob_sha256)
    {
        return refuse_ydoc(
            store,
            envelope,
            faults,
            "ydoc.update lineage claim is invalid",
        );
    }
    if !valid_actor_origin_id(payload.actor_origin_id.as_deref()) {
        return refuse_ydoc(
            store,
            envelope,
            faults,
            "ydoc.update actor origin is invalid",
        );
    }
    if !valid_attribution(payload.attribution.as_ref()) {
        return refuse_ydoc(
            store,
            envelope,
            faults,
            "ydoc.update attribution is invalid",
        );
    }
    if personal_agent_actor(&payload, &envelope.origin_id) {
        return refuse_ydoc(
            store,
            envelope,
            faults,
            "ydoc.update agent cannot be a personal agent",
        );
    }
    let search_policy = search_policy_for_store(store);
    // Gate on the same floor the projection sink applies
    // (`validate_plaintext_storable_path`) rather than the narrow
    // share-boundary classifier, which misses reserved 8.3 aliases (`dohc~1`
    // aliases `.dohc`) and dots-and-spaces segments. The path is persisted as a
    // durable alias key, so it must already be canonical.
    let (classification, normalized) = classify_engine_file_path_normalized(&payload.path);
    if classification != PathClassification::Tracked
        || normalized.as_deref() != Some(payload.path.as_str())
        || ContentKind::parse(&payload.content_kind).is_err()
    {
        return refuse_ydoc(
            store,
            envelope,
            faults,
            "ydoc.update path or content kind is invalid",
        );
    }
    let key = match DocKey::new(
        envelope.workspace_id.clone(),
        payload.version_id.clone(),
        payload.object_id.clone(),
    ) {
        Ok(key) => key,
        Err(_) => {
            return refuse_ydoc(
                store,
                envelope,
                faults,
                "ydoc.update coordinates are invalid",
            );
        }
    };
    if payload.is_base_state {
        // Claim/arbitration can replace a lineage with ABA-equal coordinates.
        // Invalidate before any transaction so a committed crash stays safe.
        cache.remove(&key);
    }
    let Some(relay_seq) = envelope.relay_seq else {
        return Err(SyncError::RetryableState {
            reason: "pulled ydoc.update is missing its relay sequence",
        });
    };
    let has_deferred_updates = store.read_with(|conn| {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get::<_, bool>(0),
        )
        .map_err(SyncError::corrupt)
    })?;
    let live_lease = !payload.is_base_state && leases.is_live(&key);
    let cheap_probe_allowed = !payload.is_base_state
        && dohc_engine_collab::read_marker(store, &key)
            .map_err(map_collab_hard_error)?
            .is_some_and(|marker| {
                marker.regime == dohc_engine_collab::Regime::Replicated
                    && marker.lineage_claim_status == dohc_engine_collab::LineageClaimStatus::Exact
                    && marker.lineage_claim_id.as_deref() == Some(payload.lineage_claim_id.as_str())
            });
    if !has_deferred_updates
        && cheap_probe_allowed
        && crate::apply::is_acknowledged_envelope(store, envelope)?
    {
        // Live admission checks blob integrity before its transactional skip.
        // Keep that check while avoiding full-document replay of a durable echo.
        if live_lease {
            let bytes: Option<Vec<u8>> = store.read_with(|conn| {
                conn.query_row(
                    "SELECT bytes FROM binary_blobs WHERE sha256=?1",
                    [&payload.update_blob_sha256],
                    |row| row.get(0),
                )
                .optional()
                .map_err(SyncError::corrupt)
            })?;
            if bytes.is_none_or(|bytes| hex_sha256(&bytes) != payload.update_blob_sha256) {
                return Err(SyncError::BlobInvalid);
            }
        }
        let probe = crate::apply::apply_envelope_with_mutation_outcome::<()>(
            store,
            envelope,
            faults,
            |_tx, _op| {
                Err(SyncError::RetryableState {
                    reason: REDELIVERY_PROBE,
                })
            },
        );
        match probe {
            Ok(outcome) => {
                // The probe closure always returns RetryableState, so Applied
                // cannot occur unless admission semantics change.
                return Ok(outcome.map(|()| unreachable!("redelivery probe applied")));
            }
            Err(SyncError::RetryableState { reason }) if reason == REDELIVERY_PROBE => {}
            Err(error) => return Err(error),
        }
    }
    // A non-acknowledged or divergent row takes the full integrity path.
    // Normal blob writes verify their claimed digest, so a changed payload
    // cannot enter the cheap exact-envelope path.
    // Missing or corrupt blobs, and all divergent envelopes, remain on the
    // full path so their coordinate stays retryable.
    let bytes: Vec<u8> = store.read_with(|conn| {
        conn.query_row(
            "SELECT bytes FROM binary_blobs WHERE sha256=?1",
            [&payload.update_blob_sha256],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .ok_or(SyncError::BlobInvalid)
    })?;
    if dohc_engine_storage::hex_sha256(&bytes) != payload.update_blob_sha256 {
        return Err(SyncError::BlobInvalid);
    }
    if !payload.is_base_state
        && let Err(error) = dohc_engine_collab::Ydoc::validate_update(&bytes)
    {
        return match map_collab_payload_error(error, "ydoc.update bytes fail durable validation") {
            SyncError::InvalidInput { reason } => refuse_ydoc(store, envelope, faults, reason),
            hard => Err(hard),
        };
    }
    if let Some(echo) = store.read_with(|conn| {
        live_ordinary_classification(conn, &key, &payload, &envelope.origin_id, &bytes)
    })? {
        let preparations = cache.retirement_preparations();
        if !echo && crate::owner_private::owner_device_origin(&envelope.origin_id) {
            // An owner device's edit may join the note here. Evict before the
            // transaction so a committed crash cannot leave a stale entry behind.
            cache.remove(&key);
        }
        return crate::apply::apply_envelope_with_mutation_outcome(
            store,
            envelope,
            faults,
            |tx, op| {
                if live_ordinary_classification(tx, &key, &payload, &op.origin_id, &bytes)?
                    != Some(echo)
                {
                    return Err(SyncError::RetryableState {
                        reason: "native live binding changed",
                    });
                }
                let unadmitted = !echo && keeps_unadmitted(tx, &key, &payload)?;
                // It joins the queue only behind nothing the note still holds.
                if unadmitted
                    && !note_queued_in(tx, &key)?
                    && queue_device_update_in_tx(
                        tx,
                        &key,
                        &payload,
                        &bytes,
                        &op.origin_id,
                        op.origin_seq,
                        op.recorded_at_ms,
                        &preparations,
                    )?
                {
                    return Ok(crate::apply::MutationOutcome::Applied(YdocApplyResult {
                        deferred: false,
                        reason: Some(LIVE_DEVICE_UPDATE_QUEUED),
                        conflicts_opened: 0,
                        lineage_replacement: None,
                        record_facts: Vec::new(),
                    }));
                }
                if echo {
                    let carried = carried_by_live_journal(tx, &key, &payload, &op.origin_id)?;
                    Ok(crate::apply::MutationOutcome::Applied(YdocApplyResult {
                        deferred: false,
                        reason: Some(if carried {
                            LIVE_JOURNAL_CARRIED
                        } else {
                            "native-live-content-echo"
                        }),
                        conflicts_opened: 0,
                        lineage_replacement: None,
                        record_facts: Vec::new(),
                    }))
                } else if unadmitted {
                    defer_ydoc_update_in_tx(
                        tx,
                        &key,
                        op,
                        &payload.lineage_claim_id,
                        relay_seq,
                        relay_namespace,
                    )?;
                    crate::hosted::hold_unadmitted_in_tx(tx, &key.workspace_id, &key.object_id)?;
                    Ok(crate::apply::MutationOutcome::Applied(YdocApplyResult {
                        deferred: true,
                        reason: Some("ydoc-live-edit-unadmitted"),
                        conflicts_opened: 0,
                        lineage_replacement: None,
                        record_facts: Vec::new(),
                    }))
                } else if crate::kept_replay::replaying_now() {
                    Err(SyncError::InvalidInput {
                        reason: LIVE_UNADMITTED_UPDATE,
                    })
                } else {
                    Ok(crate::apply::MutationOutcome::RefusedRetainingMutation {
                        reason: LIVE_UNADMITTED_UPDATE.into(),
                    })
                }
            },
        );
    }
    if !payload.is_base_state
        && store.read_with(|conn| inactive_lineage_exists(conn, &key, &payload.lineage_claim_id))?
    {
        // What a protected archive would take stays in the feed, unqueued.
        let mut outcome = crate::apply_envelope_with(store, envelope, faults, |tx, op| {
            hold_archived_lineage(
                tx,
                &key,
                &payload.lineage_claim_id,
                op,
                Some(relay_seq),
                relay_namespace,
                tails,
            )?;
            defer_ydoc_update_in_tx(
                tx,
                &key,
                op,
                &payload.lineage_claim_id,
                relay_seq,
                relay_namespace,
            )?;
            Ok(YdocApplyResult {
                deferred: true,
                reason: Some("ydoc-inactive-lineage"),
                conflicts_opened: 0,
                lineage_replacement: None,
                record_facts: Vec::new(),
            })
        })?;
        if !batch_inactive && !leases.is_live(&key) && !crate::kept_replay::replaying_now() {
            let drained = drain_inactive_ydoc_updates(
                store,
                InactiveScope::Document(&key, &[]),
                tails,
                &mut Vec::new(),
                DrainReporting::Returned,
                faults,
            )?;
            // The envelope's own refusal decides its disposition first; the
            // other rows the drain removed still report what they parked.
            let (own, others): (Vec<_>, Vec<_>) =
                drained.refusals.into_iter().partition(|refusal| {
                    refusal.origin_id == envelope.origin_id
                        && refusal.origin_seq == envelope.origin_seq
                });
            if let Some(refusal) = own.into_iter().next() {
                outcome.primary = ApplyDisposition::Refused(refusal);
            }
            outcome.refusals.extend(others);
            outcome = merge_drained(outcome, drained.record_facts);
        }
        return Ok(outcome);
    }
    if leases.is_live(&key) {
        if !payload.is_base_state
            && dohc_engine_collab::read_marker(store, &key)
                .map_err(map_collab_hard_error)?
                .and_then(|marker| marker.lineage_claim_id)
                .as_deref()
                != Some(payload.lineage_claim_id.as_str())
        {
            store.read_with(|conn| {
                crate::deferred::wait_for_conversion(conn, &key, &payload.lineage_claim_id)
            })?;
        }
        // Full durable validation before admission: byte caps, abort-safe
        // prevalidation, and the replay-parity gate — replayed on top of the
        // ALREADY-QUEUED deferred predecessors, because a later update can
        // only become invalid after they apply, and the drain will apply
        // them first. Anything the drain would reject becomes a refusal, not a
        // deferred update.
        let queued: Vec<dohc_engine_collab::QueuedUpdate> = {
            let mut queued = Vec::new();
            let rows: Vec<(String, String)> = store.read_with(|conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT deferred.lineage_claim_id,log.payload_json
                           FROM ydoc_deferred_updates AS deferred
                           JOIN replication_log AS log
                             ON log.workspace_id = deferred.workspace_id
                            AND log.origin_id = deferred.origin_id
                            AND log.origin_seq = deferred.origin_seq
                          WHERE deferred.workspace_id = ?1 AND deferred.version_id = ?2
                            AND deferred.object_id = ?3
                          ORDER BY deferred.relay_seq,log.origin_id,log.origin_seq",
                    )
                    .map_err(SyncError::corrupt)?;
                let mapped = stmt
                    .query_map(
                        params![key.workspace_id, key.version_id, key.object_id],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                    )
                    .map_err(SyncError::corrupt)?;
                mapped
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(SyncError::corrupt)
            })?;
            for (queued_claim_id, payload_json) in rows {
                let queued_payload = serde_json::from_str::<YdocUpdatePayload>(&payload_json)
                    .map_err(|_| local_corruption("parked ydoc.update payload is malformed"))?;
                if queued_claim_id != queued_payload.lineage_claim_id
                    || !valid_actor_origin_id(queued_payload.actor_origin_id.as_deref())
                {
                    return Err(local_corruption(
                        "parked ydoc.update lineage identity does not match its payload",
                    ));
                }
                if queued_claim_id != payload.lineage_claim_id {
                    continue;
                }
                let queued_bytes = store
                    .get_binary_blob(&queued_payload.update_blob_sha256)?
                    .ok_or(SyncError::BlobInvalid)?;
                queued.push(dohc_engine_collab::QueuedUpdate {
                    sha256: queued_payload.update_blob_sha256,
                    bytes: queued_bytes,
                });
            }
            queued
        };
        let active_claim = dohc_engine_collab::read_marker(store, &key)
            .map_err(map_collab_hard_error)?
            .and_then(|marker| marker.lineage_claim_id);
        let validation = if active_claim.as_deref() == Some(payload.lineage_claim_id.as_str()) {
            dohc_engine_collab::validate_remote_update(store, cache, &key, &queued, &bytes)
        } else {
            // A foreign queued lineage is validated only against its own
            // relay-ordered prefix. Replaying it on the active winner even in
            // scratch state would conflate generations and can falsely admit
            // or reject its later deltas.
            let scratch = dohc_engine_collab::Ydoc::wire();
            let mut validation = Ok(());
            for queued in &queued {
                if let Err(error) =
                    dohc_engine_collab::validate_replay_parity(&scratch, &queued.bytes)
                {
                    validation = Err(error);
                    break;
                }
                if let Err(error) = scratch.apply(&queued.bytes) {
                    validation = Err(error);
                    break;
                }
            }
            // The drain judges the update on the note it appends it to.
            validation
                .and_then(|()| dohc_engine_collab::validate_replay_parity(&scratch, &bytes))
                .and_then(|()| dohc_engine_collab::apply_keeping_note_sound(&scratch, &bytes))
                .map(|()| None)
        };
        let queued_note = match validation {
            Ok(queued_note) => queued_note,
            Err(error) => {
                return match map_collab_payload_error(
                    error,
                    "ydoc.update bytes fail durable validation",
                ) {
                    SyncError::InvalidInput { reason } => {
                        refuse_ydoc(store, envelope, faults, reason)
                    }
                    hard => Err(hard),
                };
            }
        };
        // A deferred coordinate is ACKED — it must be drainable later, which
        // the close/open drains only do for replicated markers. A live lease
        // over a local-only lineage is a transient local-state race. It stays
        // hard and unacked so the peer coordinate can be retried after the
        // session settles or closes.
        let marker = dohc_engine_collab::read_marker(store, &key).map_err(map_collab_hard_error)?;
        if !marker.is_some_and(|marker| marker.regime == dohc_engine_collab::Regime::Replicated) {
            return Err(SyncError::RetryableState {
                reason: "live lease on a non-replicated Y.Doc lineage",
            });
        }
        let deferred_key = key.clone();
        let base_order = unadmitted.get(&key).filter(|unadmitted| {
            payload.is_base_state && unadmitted.lineage_claim_id != payload.lineage_claim_id
        });
        let outcome = crate::apply_envelope_with(store, envelope, faults, move |tx, op| {
            if let Some(unadmitted) = base_order {
                keep_queued_base_order_in_tx(tx, op, unadmitted)?;
            }
            // Record which coordinate is pending in the same transaction as
            // the ack: drains replay exactly these rows, never the whole
            // imported history (which after compaction would re-append
            // non-dedupable updates and cost O(history) per open).
            defer_ydoc_update_in_tx(
                tx,
                &deferred_key,
                op,
                &payload.lineage_claim_id,
                relay_seq,
                relay_namespace,
            )?;
            Ok(YdocApplyResult {
                deferred: true,
                reason: Some("ydoc-session-live"),
                conflicts_opened: 0,
                lineage_replacement: None,
                record_facts: Vec::new(),
            })
        })?;
        // Only an update that joined the queue belongs in the note kept for
        // the next one. Every other way out drops it.
        if let (ApplyDisposition::Applied(_), Some(queued_note)) = (&outcome.primary, queued_note) {
            cache.keep_queued_note(queued_note);
        }
        return Ok(outcome);
    }
    // Base bootstrap: a fresh replica's first op for a replicated doc is the
    // base full-state — apply_remote_update requires an existing marker, so
    // without this branch the pull wedges on NoMarker before the ack. The
    // claim is idempotent (an existing claimed base resumes), so a crash
    // between claim and ack replays safely; the coordinate then acks below.
    if payload.is_base_state {
        // The claim runs inside the admission transaction: a standalone claim
        // before apply_envelope_with would persist the marker/base for an
        // envelope the sequence/divergence checks then reject (out-of-order
        // or divergent redelivery), leaving state for an unacked coordinate.
        let kind = dohc_engine_collab::ContentKind::parse(&payload.content_kind)
            .map_err(map_collab_hard_error)?;
        let claim_key = key.clone();
        let incoming_base = dohc_engine_collab::IncomingBase::new(&bytes);
        let base_path = payload.path.clone();
        let base_payload = &payload;
        let reader_resolver = cache.reader_resolver.clone();
        let unadmitted = unadmitted.get(&key);
        let outcome = crate::apply_envelope_with(store, envelope, faults, move |tx, op| {
            if let Some(lineage) = dohc_engine_collab::read_marker_in(tx, &claim_key)
                .map_err(map_collab_hard_error)?
                .and_then(|marker| marker.lineage_claim_id)
            {
                hold_released_lineage(
                    tx,
                    &claim_key,
                    &lineage,
                    op,
                    Some(relay_seq),
                    relay_namespace,
                    tails,
                    Incoming::Replacement,
                )?;
            }
            let coordinate = dohc_engine_collab::BaseRelayCoordinate::new(
                op.origin_id.clone(),
                op.origin_seq,
                relay_seq,
            )
            .map_err(map_collab_hard_error)?;
            // Another device seeded the same head, or the relay redelivered
            // this base. The lineage already holds it, so the base adds only
            // its relay position, and the file keeps every edit made since.
            // This runs before the path check: the object may have moved
            // since the other device sent the base.
            if dohc_engine_collab::read_marker_in(tx, &claim_key)
                .map_err(map_collab_hard_error)?
                .is_some_and(|marker| {
                    marker.lineage_claim_status == dohc_engine_collab::LineageClaimStatus::Exact
                        && marker.lineage_claim_id.as_deref()
                            == Some(base_payload.lineage_claim_id.as_str())
                })
            {
                let resumed = dohc_engine_collab::claim_base_at_relay_in_tx(
                    tx,
                    &claim_key,
                    kind,
                    &incoming_base,
                    &coordinate,
                    op.recorded_at_ms,
                )
                .map_err(|error| {
                    map_collab_payload_error(error, "ydoc.update base could not be claimed")
                })?;
                if !matches!(resumed, dohc_engine_collab::ClaimOutcome::Resumed) {
                    return Err(local_corruption(
                        "a Y.Doc base matching the active claim did not resume",
                    ));
                }
                clear_base_relay_candidates_in_tx(tx, &claim_key)?;
                return Ok(YdocApplyResult {
                    deferred: false,
                    reason: Some("ydoc-base-resumed"),
                    conflicts_opened: 0,
                    lineage_replacement: None,
                    record_facts: Vec::new(),
                });
            }
            // Cross-origin file edits can temporarily occupy this path before
            // the base arrives. Retrying after the later delete/rename is
            // convergence-safe; refusing and ACKing would lose the base
            // forever on this receiver.
            let base_path = renamed_ydoc_path_in_tx(tx, &claim_key, &base_path)?;
            validate_retryable_ydoc_identity(tx, &claim_key, &base_path)?;
            let base_payload = &YdocUpdatePayload {
                path: base_path.clone(),
                ..base_payload.clone()
            };
            tx.execute(
                "INSERT OR IGNORE INTO file_objects (workspace_id, object_id, created_at_ms)                  VALUES (?1, ?2, ?3)",
                rusqlite::params![claim_key.workspace_id, claim_key.object_id, op.recorded_at_ms],
            )
            .map_err(SyncError::persist)?;
            // A non-base update can preallocate the FK parent before the base
            // establishes the lineage. That bare placeholder is not the
            // object's provenance: the base coordinate is. Match the daemon's
            // preallocated-object rule by correcting only an unbound,
            // markerless object that actually has a pre-base queue entry.
            tx.execute(
                "UPDATE file_objects SET created_at_ms=?3 \
                 WHERE workspace_id=?1 AND object_id=?2 \
                   AND EXISTS(SELECT 1 FROM ydoc_deferred_updates \
                     WHERE workspace_id=?1 AND version_id=?4 AND object_id=?2) \
                   AND NOT EXISTS(SELECT 1 FROM ydoc_docs \
                     WHERE workspace_id=?1 AND version_id=?4 AND object_id=?2) \
                   AND NOT EXISTS(SELECT 1 FROM path_aliases \
                     WHERE workspace_id=?1 AND object_id=?2) \
                   AND NOT EXISTS(SELECT 1 FROM snapshots \
                     WHERE workspace_id=?1 AND object_id=?2)",
                params![
                    claim_key.workspace_id,
                    claim_key.object_id,
                    op.recorded_at_ms,
                    claim_key.version_id,
                ],
            )
            .map_err(SyncError::persist)?;
            if let Some(unadmitted) = unadmitted {
                order_unadmitted_base_last_in_tx(tx, &claim_key, unadmitted, op.recorded_at_ms)?;
            }
            let claim = claim_relay_base_in_tx(
                tx,
                &RelayBase {
                    key: &claim_key,
                    payload: base_payload,
                    incoming: &incoming_base,
                    origin_id: &op.origin_id,
                    origin_seq: op.origin_seq,
                    relay_seq,
                    recorded_at_ms: op.recorded_at_ms,
                    search_policy: search_policy.as_ref(),
                    resolver: reader_resolver.as_deref(),
                    claim_failed: BASE_BYTES_INVALID,
                    base_invalid: BASE_BYTES_INVALID,
                },
            )?;
            match claim {
                RelayBaseClaim::Incomplete(result) => Ok(result),
                // Only the replaced peer has its complete local projection.
                // It opens the conflict; the winner must not invent a side
                // from an incomplete incoming base.
                RelayBaseClaim::AlreadyWon(_) => Ok(YdocApplyResult {
                    deferred: false,
                    reason: Some("ydoc-base-already-won"),
                    conflicts_opened: 0,
                    lineage_replacement: None,
                    record_facts: Vec::new(),
                }),
                // The matching active claim resumed above, in this transaction.
                RelayBaseClaim::Resumed => Err(local_corruption(
                    "a Y.Doc base matching the active claim was not resumed first",
                )),
                RelayBaseClaim::Installed {
                    replacement,
                    replaced,
                    conflicts_opened,
                    held,
                } => Ok(YdocApplyResult {
                    deferred: false,
                    reason: match conflicts_opened {
                        Some(_) => Some("ydoc-base-conflict"),
                        None => held.then_some("markdown-write-held"),
                    },
                    conflicts_opened: conflicts_opened.unwrap_or(0),
                    lineage_replacement: replaced.then_some(replacement),
                    record_facts: Vec::new(),
                }),
            }
        });
        let outcome = match outcome {
            Ok(outcome) => outcome,
            Err(SyncError::InvalidInput { reason }) => {
                return refuse_ydoc(store, envelope, faults, reason);
            }
            Err(SyncError::ProjectionTooLarge {
                constraint,
                actual_bytes,
                limit_bytes,
            }) => {
                return refuse_ydoc_with_reason(
                    store,
                    envelope,
                    faults,
                    projection_too_large_reason(kind, constraint, actual_bytes, limit_bytes),
                );
            }
            Err(hard) => return Err(hard),
        };
        if matches!(
            outcome.primary,
            ApplyDisposition::Applied(_) | ApplyDisposition::Skipped
        ) && !crate::kept_replay::replaying_now()
            && dohc_engine_collab::read_marker(store, &key)
                .map_err(map_collab_hard_error)?
                .is_some_and(|marker| marker.regime == dohc_engine_collab::Regime::Replicated)
        {
            let drain =
                drain_deferred_ydoc_in_batch(store, cache, &key, faults, batch_inactive, pulled)?;
            let mut outcome = merge_drained(
                merge_lineage_replacements(
                    outcome,
                    drain.lineage_replacements,
                    drain.conflicts_opened,
                ),
                drain.record_facts,
            );
            outcome.sharing_declined.extend(drain.sharing_declined);
            outcome.refusals.extend(drain.refusals);
            return Ok(outcome);
        }
        return Ok(outcome);
    }
    // The lease is not live: any coordinates parked by an earlier live
    // phase drain first, so the projection below reconstructs the complete
    // applied lineage (a partial projection would materialize a file missing
    // parked content).
    let drain = if !crate::kept_replay::replaying_now()
        && dohc_engine_collab::read_marker(store, &key)
            .map_err(map_collab_hard_error)?
            .is_some_and(|marker| marker.regime == dohc_engine_collab::Regime::Replicated)
    {
        drain_deferred_ydoc_in_batch(store, cache, &key, faults, batch_inactive, pulled)?
    } else {
        YdocDrainResult::default()
    };
    let acknowledged = crate::apply::is_acknowledged_envelope(store, envelope)?;
    // What arrives behind an outside save's edit waits for its file change too.
    if drain.save_waits && !acknowledged {
        return Err(SyncError::RetryableState {
            reason: FILE_CHANGE_PENDING,
        });
    }
    // What arrives behind queued work the drain held queues behind it, in
    // order, so nothing changes the head the hold names before its turn.
    if drain.released_hold.is_some() {
        let deferred_key = key.clone();
        let outcome = crate::apply_envelope_with(store, envelope, faults, |tx, op| {
            defer_ydoc_update_in_tx(
                tx,
                &deferred_key,
                op,
                &payload.lineage_claim_id,
                relay_seq,
                relay_namespace,
            )?;
            Ok(YdocApplyResult {
                deferred: true,
                reason: Some("ydoc-released-hold-queued"),
                conflicts_opened: 0,
                lineage_replacement: None,
                record_facts: Vec::new(),
            })
        })?;
        let mut outcome = merge_drained_first(
            merge_lineage_replacements(outcome, drain.lineage_replacements, drain.conflicts_opened),
            drain.record_facts,
        );
        outcome.sharing_declined.extend(drain.sharing_declined);
        outcome.refusals.extend(drain.refusals);
        return Ok(outcome);
    }
    // Only the marker is read before admission. The update is judged, and
    // applied to the note, inside the transaction.
    {
        let Some(marker) =
            dohc_engine_collab::read_marker(store, &key).map_err(map_collab_hard_error)?
        else {
            if let Err(error) = dohc_engine_collab::Ydoc::wire().apply(&bytes) {
                return match map_collab_payload_error(
                    error,
                    "ydoc.update bytes fail durable validation",
                ) {
                    SyncError::InvalidInput { reason } => {
                        refuse_ydoc(store, envelope, faults, reason)
                    }
                    hard => Err(hard),
                };
            }
            let deferred_key = key.clone();
            return crate::apply::apply_envelope_with_mutation_outcome(
                store,
                envelope,
                faults,
                move |tx, op| {
                    if let Some(reason) =
                        kept_base_refusal(tx, &deferred_key, &payload.lineage_claim_id)?
                    {
                        return Err(SyncError::BaseRefused { reason });
                    }
                    crate::deferred::wait_for_conversion(
                        tx,
                        &deferred_key,
                        &payload.lineage_claim_id,
                    )?;
                    if inactive_lineage_exists(tx, &deferred_key, &payload.lineage_claim_id)? {
                        hold_archived_lineage(
                            tx,
                            &deferred_key,
                            &payload.lineage_claim_id,
                            op,
                            Some(relay_seq),
                            relay_namespace,
                            tails,
                        )?;
                    }
                    let inactive = apply_inactive_delta_in_tx(
                        tx,
                        &deferred_key,
                        &payload,
                        &bytes,
                        op.recorded_at_ms,
                        search_policy.as_ref(),
                    )?;
                    if let Some(reason) = inactive.refusal {
                        return Ok(crate::apply::MutationOutcome::RefusedRetainingMutation {
                            reason,
                        });
                    }
                    if inactive.found {
                        return Ok(crate::apply::MutationOutcome::Applied(YdocApplyResult {
                            deferred: false,
                            reason: Some("ydoc-inactive-lineage"),
                            conflicts_opened: 0,
                            lineage_replacement: None,
                            record_facts: Vec::new(),
                        }));
                    }
                    let version_exists: bool = tx
                        .query_row(
                            "SELECT EXISTS(SELECT 1 FROM versions \
                         WHERE workspace_id=?1 AND version_id=?2)",
                            params![deferred_key.workspace_id, deferred_key.version_id],
                            |row| row.get(0),
                        )
                        .map_err(SyncError::corrupt)?;
                    if !version_exists {
                        return Err(SyncError::RetryableState {
                            reason: "ydoc.update version is missing",
                        });
                    }
                    // Validate every identity fact already knowable from this
                    // payload before its coordinate is ACKed and parked. For a
                    // genuinely new object the eventual base path is unknown; the
                    // drain repeats this gate after the base establishes it.
                    validate_retryable_ydoc_identity(tx, &deferred_key, &payload.path)?;
                    tx.execute(
                        "INSERT OR IGNORE INTO file_objects \
                     (workspace_id, object_id, created_at_ms) VALUES (?1, ?2, ?3)",
                        params![
                            deferred_key.workspace_id,
                            deferred_key.object_id,
                            op.recorded_at_ms
                        ],
                    )
                    .map_err(SyncError::persist)?;
                    defer_ydoc_update_in_tx(
                        tx,
                        &deferred_key,
                        op,
                        &payload.lineage_claim_id,
                        relay_seq,
                        relay_namespace,
                    )?;
                    Ok(crate::apply::MutationOutcome::Applied(YdocApplyResult {
                        deferred: true,
                        reason: Some("ydoc-lineage-absent"),
                        conflicts_opened: 0,
                        lineage_replacement: None,
                        record_facts: Vec::new(),
                    }))
                },
            );
        };
        if marker.lineage_claim_status != dohc_engine_collab::LineageClaimStatus::Exact {
            return Err(SyncError::RetryableState {
                reason: "ydoc.update delta is waiting for a verified base identity",
            });
        }
        if marker.lineage_claim_id.as_deref() != Some(payload.lineage_claim_id.as_str()) {
            // The relay winner is already known. This coordinate still gets
            // its normal durable ack/log record, but its causal bytes must not
            // enter a different immutable lineage.
            let outcome = crate::apply::apply_envelope_with_mutation_outcome(
                store,
                envelope,
                faults,
                |tx, op| {
                    if let Some(reason) = kept_base_refusal(tx, &key, &payload.lineage_claim_id)? {
                        return Err(SyncError::BaseRefused { reason });
                    }
                    crate::deferred::wait_for_conversion(tx, &key, &payload.lineage_claim_id)?;
                    if let Some(lineage) = marker.lineage_claim_id.as_deref() {
                        hold_released_lineage(
                            tx,
                            &key,
                            lineage,
                            op,
                            Some(relay_seq),
                            relay_namespace,
                            tails,
                            Incoming::Replacement,
                        )?;
                    }
                    if inactive_lineage_exists(tx, &key, &payload.lineage_claim_id)? {
                        hold_archived_lineage(
                            tx,
                            &key,
                            &payload.lineage_claim_id,
                            op,
                            Some(relay_seq),
                            relay_namespace,
                            tails,
                        )?;
                    }
                    let inactive = apply_inactive_delta_in_tx(
                        tx,
                        &key,
                        &payload,
                        &bytes,
                        op.recorded_at_ms,
                        search_policy.as_ref(),
                    )?;
                    if let Some(reason) = inactive.refusal {
                        return Ok(crate::apply::MutationOutcome::RefusedRetainingMutation {
                            reason,
                        });
                    }
                    Ok(crate::apply::MutationOutcome::Applied(YdocApplyResult {
                        deferred: false,
                        reason: Some("ydoc-lineage-lost"),
                        conflicts_opened: 0,
                        lineage_replacement: None,
                        record_facts: Vec::new(),
                    }))
                },
            )?;
            // The drain above ran before this apply, so its facts lead.
            let mut outcome = merge_drained_first(
                merge_lineage_replacements(
                    outcome,
                    drain.lineage_replacements,
                    drain.conflicts_opened,
                ),
                drain.record_facts,
            );
            outcome.sharing_declined.extend(drain.sharing_declined);
            outcome.refusals.extend(drain.refusals);
            return Ok(outcome);
        }
    }
    if !acknowledged {
        let edit = SavedEdit {
            payload: &payload,
            origin_id: &envelope.origin_id,
            origin_seq: envelope.origin_seq,
            recorded_at_ms: envelope.recorded_at_ms,
            bytes: &bytes,
        };
        let judged = judge_saved_edit(store, cache, &key, &edit, pulled)?;
        if !matches!(judged, Judged::Joins) {
            // Released work that holds the update decides first.
            store.read_with(|conn| {
                hold_released_lineage(
                    conn,
                    &key,
                    &payload.lineage_claim_id,
                    envelope,
                    Some(relay_seq),
                    relay_namespace,
                    tails,
                    Incoming::Update {
                        bytes: &bytes,
                        path: &payload.path,
                    },
                )
            })?;
        }
        match judged {
            Judged::Joins => {}
            Judged::Waits => {
                return Err(SyncError::RetryableState {
                    reason: FILE_CHANGE_PENDING,
                });
            }
            judged => {
                cache.remove(&key);
                let outcome = crate::apply_envelope_with(store, envelope, faults, |tx, _op| {
                    let taken =
                        take_saved_edit_in_tx(tx, &key, &edit, &judged, search_policy.as_ref())?;
                    Ok(YdocApplyResult {
                        deferred: false,
                        reason: Some("ydoc-save-kept-apart"),
                        conflicts_opened: taken.conflicts_opened,
                        lineage_replacement: None,
                        record_facts: taken.record_facts.into_iter().collect(),
                    })
                })?;
                cache.remove(&key);
                let mut outcome = merge_drained_first(
                    merge_lineage_replacements(
                        outcome,
                        drain.lineage_replacements,
                        drain.conflicts_opened,
                    ),
                    drain.record_facts,
                );
                outcome.sharing_declined.extend(drain.sharing_declined);
                outcome.refusals.extend(drain.refusals);
                return Ok(outcome);
            }
        }
    }
    let remote = RemoteUpdate {
        origin_id: envelope.origin_id.clone(),
        origin_seq: envelope.origin_seq,
        bytes,
    };
    let mut sharing_declined = None;
    let mut record_facts = None;
    let mut cache_probe = RemoteAppendProbe::default();
    let gate_cache: &WriterDocCache = cache;
    let outcome_result = crate::apply::apply_envelope_with_mutation_outcome(
        store,
        envelope,
        faults,
        |tx, op| {
            let update_path = renamed_ydoc_path_in_tx(tx, &key, &payload.path)?;
            hold_released_lineage(
                tx,
                &key,
                &payload.lineage_claim_id,
                op,
                Some(relay_seq),
                relay_namespace,
                tails,
                Incoming::Update {
                    bytes: &remote.bytes,
                    path: &payload.path,
                },
            )?;
            let admitted = admit_remote_update_in(
                tx,
                gate_cache,
                &mut cache_probe,
                &key,
                &remote,
                payload.actor_origin_id.as_deref(),
                payload.attribution.as_ref(),
                op.recorded_at_ms,
            )
            .map_err(|error| map_collab_payload_error(error, "ydoc.update could not be applied"))?;
            let applied = admitted.outcome;
            let provisional_author = admitted.introduced_unattributed;
            let update_kind = admitted.content_kind;
            record_facts = admitted.record_facts;
            let loaded;
            let note = match cache_probe
                .applied_note(tx, gate_cache, &key)
                .map_err(map_collab_hard_error)?
            {
                Some(note) => note,
                None => {
                    loaded =
                        dohc_engine_collab::load_doc_in(tx, &key).map_err(map_collab_hard_error)?;
                    &loaded
                }
            };
            // An out-of-order cross-origin update parks durably with missing
            // dependencies; a projection taken now would omit the pending remote
            // content and materialize an incomplete view. Skip — the envelope
            // that completes the dependency projects the full doc.
            let mutation = if note.has_pending_dependencies() {
                crate::apply::MutationOutcome::Applied(applied)
            } else {
                tx.execute_batch("SAVEPOINT dohc_ydoc_projection")
                    .map_err(SyncError::persist)?;
                let projection_moment_id =
                    ydoc_apply_moment_id(&key, &update_path, &op.origin_id, op.origin_seq);
                match project_and_write_in_tx(
                    tx,
                    &key,
                    &update_path,
                    note,
                    update_kind,
                    &op.origin_id,
                    op.origin_seq,
                    op.recorded_at_ms,
                    search_policy.as_ref(),
                    gate_cache.reader_resolver.as_deref(),
                ) {
                    Ok(created) => {
                        if created && provisional_author {
                            // One outstanding audit request per document. The next
                            // interval advance, reset, audit or rollback removes it.
                            tx.execute(
                                "INSERT INTO engine_requests(request_id,payload_hash,result_seq,committed_at,kind) \
                                 VALUES ('sync-ydoc-provisional-author:'||json_array(?1,?2,?3),?4,?5,?6,'sync-ydoc-provisional-author') \
                                 ON CONFLICT(request_id) DO UPDATE SET payload_hash=excluded.payload_hash, \
                                 result_seq=excluded.result_seq,committed_at=excluded.committed_at \
                                 WHERE engine_requests.kind='sync-ydoc-provisional-author'",
                                params![key.workspace_id,key.version_id,key.object_id,projection_moment_id,op.origin_seq,op.recorded_at_ms],
                            ).map_err(SyncError::persist)?;
                        }
                        if let crate::BaseOrigination::Declined(declined) =
                            crate::originate_ydoc_base_in_tx(
                                tx,
                                &key,
                                &update_path,
                                payload.actor_origin_id.as_deref(),
                                payload.attribution.as_ref(),
                                op.recorded_at_ms,
                            )?
                        {
                            sharing_declined = Some(declined);
                        }
                        tx.execute_batch("RELEASE dohc_ydoc_projection")
                            .map_err(SyncError::persist)?;
                        crate::apply::MutationOutcome::Applied(applied)
                    }
                    Err(error @ SyncError::MarkdownWriteHeld { .. }) => {
                        tx.execute_batch(
                            "ROLLBACK TO dohc_ydoc_projection; RELEASE dohc_ydoc_projection",
                        )
                        .map_err(SyncError::persist)?;
                        record_markdown_hold_in_tx(
                            tx,
                            &error,
                            MarkdownProjectionRetry {
                                origin_id: op.origin_id.clone(),
                                origin_seq: op.origin_seq,
                                provisional_author,
                                actor_origin_id: payload.actor_origin_id.clone(),
                                attribution: payload.attribution.clone(),
                            },
                            op.recorded_at_ms,
                        )?;
                        crate::apply::MutationOutcome::RefusedRetainingMutation {
                            reason: "markdown-write-held".to_owned(),
                        }
                    }
                    Err(SyncError::InvalidInput { reason }) => {
                        tx.execute_batch(
                            "ROLLBACK TO dohc_ydoc_projection; \
                         RELEASE dohc_ydoc_projection",
                        )
                        .map_err(SyncError::persist)?;
                        crate::apply::MutationOutcome::RefusedRetainingMutation {
                            reason: reason.to_owned(),
                        }
                    }
                    Err(SyncError::ProjectionTooLarge {
                        constraint,
                        actual_bytes,
                        limit_bytes,
                    }) => {
                        tx.execute_batch(
                            "ROLLBACK TO dohc_ydoc_projection; \
                         RELEASE dohc_ydoc_projection",
                        )
                        .map_err(SyncError::persist)?;
                        crate::apply::MutationOutcome::RefusedRetainingMutation {
                            reason: projection_too_large_reason(
                                update_kind,
                                constraint,
                                actual_bytes,
                                limit_bytes,
                            ),
                        }
                    }
                    Err(hard) => return Err(hard),
                }
            };
            cache_probe.capture_commit(tx, &key);
            Ok(mutation)
        },
    );
    let outcome = match outcome_result {
        Ok(outcome) => outcome,
        Err(error) => {
            cache.finish_remote_gate_error(&key, &cache_probe);
            return Err(error);
        }
    };
    match &outcome.primary {
        ApplyDisposition::Applied(_) | ApplyDisposition::Refused(_) => {
            cache.finish_remote_append(&key, &remote.bytes, cache_probe);
        }
        ApplyDisposition::Crashed { committed: true } => cache.remove(&key),
        ApplyDisposition::Crashed { committed: false } => {
            cache.finish_remote_gate_error(&key, &cache_probe);
        }
        ApplyDisposition::Skipped => {}
    }
    if matches!(
        outcome.primary,
        ApplyDisposition::Applied(ReplicationApplyOutcome::Applied { .. })
    ) {
        let compacted = maybe_compact(
            store,
            &key,
            DEFAULT_COMPACTION_THRESHOLD,
            faults,
            envelope.recorded_at_ms,
        )
        .map_err(|_| SyncError::InvalidInput {
            reason: "ydoc.update compaction failed",
        })?;
        match compacted {
            TxnOutcome::Committed(CompactOutcome::Compacted {
                up_to_seq,
                snapshot_sha,
                ..
            }) => cache.note_compacted(store, &key, up_to_seq, &snapshot_sha),
            TxnOutcome::Committed(CompactOutcome::Skipped { .. }) => {}
            TxnOutcome::Crashed { .. } => cache.remove(&key),
        }
    }
    // This path drained before the primary apply, so the drained facts
    // committed first and lead the emission order.
    let mut outcome = merge_drained_first(
        merge_lineage_replacements(
            map_applied_ydoc_outcome(outcome, sharing_declined, record_facts),
            drain.lineage_replacements,
            drain.conflicts_opened,
        ),
        drain.record_facts,
    );
    outcome.sharing_declined.extend(drain.sharing_declined);
    outcome.refusals.extend(drain.refusals);
    Ok(outcome)
}

fn collapse_lineage_replacements(
    replacements: Vec<YdocLineageReplacement>,
) -> Option<YdocLineageReplacement> {
    let mut collapsed: Option<YdocLineageReplacement> = None;
    for replacement in replacements {
        match collapsed.as_mut() {
            Some(current) => {
                current.winner_lineage_claim_id = replacement.winner_lineage_claim_id;
                current.recovered_paths.extend(replacement.recovered_paths);
            }
            None => collapsed = Some(replacement),
        }
    }
    collapsed
}

/// Appends the facts a deferred drain committed to the envelope's own, in
/// commit order, so the pull pass reports every record change this apply
/// caused. A skipped primary still carries the drain's facts: those rows
/// are committed whatever the primary did. Use this where the drain ran
/// after the primary apply.
fn merge_drained(
    outcome: ApplyOutcome<YdocApplyResult>,
    drained: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
) -> ApplyOutcome<YdocApplyResult> {
    merge_drained_ordered(outcome, drained, false)
}

/// The same merge where the drain ran before the primary apply: the drained
/// facts committed first, so they lead.
fn merge_drained_first(
    outcome: ApplyOutcome<YdocApplyResult>,
    drained: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
) -> ApplyOutcome<YdocApplyResult> {
    merge_drained_ordered(outcome, drained, true)
}

fn merge_drained_ordered(
    mut outcome: ApplyOutcome<YdocApplyResult>,
    drained: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
    drained_first: bool,
) -> ApplyOutcome<YdocApplyResult> {
    if drained.is_empty() {
        return outcome;
    }
    outcome.primary = match outcome.primary {
        ApplyDisposition::Applied(mut result) => {
            if drained_first {
                let own = std::mem::take(&mut result.record_facts);
                result.record_facts = drained;
                result.record_facts.extend(own);
            } else {
                result.record_facts.extend(drained);
            }
            ApplyDisposition::Applied(result)
        }
        ApplyDisposition::Skipped => ApplyDisposition::Applied(YdocApplyResult {
            deferred: false,
            reason: Some("ydoc-deferred-drained"),
            conflicts_opened: 0,
            lineage_replacement: None,
            record_facts: drained,
        }),
        // The primary refusal precedes diagnostics from other drained work.
        ApplyDisposition::Refused(refusal) => {
            outcome.refusals.insert(0, refusal);
            ApplyDisposition::Applied(YdocApplyResult {
                deferred: false,
                reason: Some("ydoc-deferred-drained"),
                conflicts_opened: 0,
                lineage_replacement: None,
                record_facts: drained,
            })
        }
        // A crash ends the pull pass before post-commit emission; retry recovers the facts.
        crashed @ ApplyDisposition::Crashed { .. } => crashed,
    };
    outcome
}

fn merge_lineage_replacements(
    mut outcome: ApplyOutcome<YdocApplyResult>,
    replacements: Vec<YdocLineageReplacement>,
    conflicts_opened: i64,
) -> ApplyOutcome<YdocApplyResult> {
    let replacement = collapse_lineage_replacements(replacements);
    if replacement.is_none() && conflicts_opened == 0 {
        return outcome;
    }
    outcome.primary = match outcome.primary {
        ApplyDisposition::Applied(mut result) => {
            result.conflicts_opened += conflicts_opened;
            result.lineage_replacement = collapse_lineage_replacements(
                result
                    .lineage_replacement
                    .into_iter()
                    .chain(replacement)
                    .collect(),
            );
            ApplyDisposition::Applied(result)
        }
        ApplyDisposition::Skipped => ApplyDisposition::Applied(YdocApplyResult {
            deferred: false,
            reason: Some("ydoc-deferred-lineage-replaced"),
            conflicts_opened,
            lineage_replacement: replacement,
            record_facts: Vec::new(),
        }),
        hard @ (ApplyDisposition::Refused(_) | ApplyDisposition::Crashed { .. }) => hard,
    };
    outcome
}

fn map_applied_ydoc_outcome(
    outcome: ApplyOutcome<ReplicationApplyOutcome>,
    sharing_declined: Option<crate::SharingDeclined>,
    record_facts: Option<dohc_engine_domain::CollectionRecordApplyFacts>,
) -> ApplyOutcome<YdocApplyResult> {
    let mut outcome = outcome.map(|_| YdocApplyResult {
        deferred: false,
        reason: None,
        conflicts_opened: 0,
        lineage_replacement: None,
        record_facts: record_facts.into_iter().collect(),
    });
    if matches!(outcome.primary, ApplyDisposition::Applied(_))
        && let Some(declined) = sharing_declined
    {
        outcome.sharing_declined.insert(0, declined);
    }
    outcome
}

fn refuse_ydoc(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    reason: &'static str,
) -> Result<ApplyOutcome<YdocApplyResult>, SyncError> {
    crate::apply_envelope_with(store, envelope, faults, move |_tx, _op| {
        Err(SyncError::InvalidInput { reason })
    })
}

fn refuse_ydoc_with_reason(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    reason: String,
) -> Result<ApplyOutcome<YdocApplyResult>, SyncError> {
    if crate::kept_replay::replaying_now()
        || store.read_with(|conn| {
            let hosted = crate::hosted::is_hosted(conn, &envelope.workspace_id)?;
            crate::kept_replay::kept_candidate(conn, envelope, hosted)
        })?
    {
        return crate::apply_envelope_with(store, envelope, faults, move |_tx, _op| {
            Err(SyncError::BaseRefused { reason })
        });
    }
    crate::apply::apply_envelope_with_mutation_outcome(store, envelope, faults, move |_tx, _op| {
        Ok(crate::apply::MutationOutcome::RefusedRetainingMutation { reason })
    })
}

/// The lineage's last settled text, or its seed source before any settle.
fn last_settled_text_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
) -> Result<Option<String>, SyncError> {
    tx.query_row(
        "SELECT b.sha256 FROM ydoc_docs d JOIN blobs b \
         ON b.sha256=COALESCE(d.last_settled_sha, \
           CASE WHEN d.settle_seq=0 THEN d.seed_source_sha256 END) \
         WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3",
        params![key.workspace_id, key.version_id, key.object_id],
        |row| text::optional_from_row(tx, row, 0),
    )
    .optional()
    .map(Option::flatten)
    .map_err(SyncError::corrupt)
}

const DERIVED_CONFLICT_FOLD_MAX_STATE_BYTES: usize = 256 * 1024;

fn last_settled_sha_in(conn: &Connection, key: &DocKey) -> Result<Option<String>, SyncError> {
    conn.query_row(
        "SELECT COALESCE(last_settled_sha, CASE WHEN settle_seq=0 THEN seed_source_sha256 END) \
         FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        params![key.workspace_id, key.version_id, key.object_id],
        |row| row.get(0),
    )
    .optional()
    .map(Option::flatten)
    .map_err(SyncError::corrupt)
}

fn map_fold_edit_error(error: CollabError) -> SyncError {
    match error {
        CollabError::UpdateTooLarge { actual, max } => SyncError::BlobTooLarge {
            constraint: "MAX_YDOC_UPDATE_BYTES (conflict resolution fold)",
            limit_bytes: max,
            observed_bytes: actual,
        },
        CollabError::ProjectionTooLarge { actual, max } => SyncError::BlobTooLarge {
            constraint: "MAX_TEXT_BYTES (conflict resolution fold)",
            limit_bytes: max,
            observed_bytes: actual,
        },
        CollabError::MarkdownQuoteDepthExceeded | CollabError::MarkdownNotRepresentable => {
            SyncError::InvalidInput {
                reason: "ydoc-resolution-not-representable",
            }
        }
        CollabError::MarkdownRewriteUnsupported { .. } => SyncError::InvalidInput {
            reason: "the content kind does not support Markdown conflict resolution",
        },
        other => map_collab_payload_error(other, "Markdown conflict resolution fold failed"),
    }
}

const BASE_FAILS_REPLAY_CHECK: &str = "ydoc.update base fails the replay check";

pub(crate) const NEWER_BODY_FORMAT: &str = "ydoc-note-uses-a-newer-body-format";

const OUTSIDE_FORMAT_TWO_ROOTS: &str = "ydoc-update-outside-format-two-roots";

fn base_refused_for_its_note(reason: &str) -> bool {
    [
        BASE_FAILS_REPLAY_CHECK,
        NEWER_BODY_FORMAT,
        OUTSIDE_FORMAT_TWO_ROOTS,
    ]
    .contains(&reason)
}

fn map_base_error(error: CollabError, reason: &'static str) -> SyncError {
    match error {
        CollabError::ReplayParityViolation { .. } => SyncError::InvalidInput {
            reason: BASE_FAILS_REPLAY_CHECK,
        },
        other => map_collab_payload_error(other, reason),
    }
}

const BASE_BYTES_INVALID: &str = "ydoc.update base bytes fail validation";

fn map_collab_payload_error(error: CollabError, reason: &'static str) -> SyncError {
    match error {
        CollabError::AuthorCapacity => SyncError::RetryableState {
            reason: "ydoc-author-capacity",
        },
        CollabError::AuthorEntryTooLarge => SyncError::InvalidInput {
            reason: "Y.Doc author entry exceeds its metadata limit",
        },
        CollabError::MalformedUpdate { .. }
        | CollabError::BaselineSchemaVersionMissing
        | CollabError::ReplayParityViolation { .. }
        | CollabError::EmptyUpdate
        | CollabError::UpdateTooLarge { .. }
        | CollabError::ProjectionTooLarge { .. }
        | CollabError::ProjectionTooComplex { .. }
        | CollabError::MarkdownRewriteUnsupported { .. } => SyncError::InvalidInput { reason },
        CollabError::NewerBodyFormat => SyncError::InvalidInput {
            reason: NEWER_BODY_FORMAT,
        },
        CollabError::OutsideFormatTwoRoots => SyncError::InvalidInput {
            reason: OUTSIDE_FORMAT_TWO_ROOTS,
        },
        CollabError::BaseStateDiverged => SyncError::CoordinateDiverged,
        CollabError::BaseRelaySequenceCollision { .. } if crate::kept_replay::replaying_now() => {
            SyncError::CoordinateDiverged
        }
        CollabError::BaseRelaySequencePending => SyncError::RetryableState {
            reason: "Y.Doc base is waiting for its authenticated relay position",
        },
        hard => map_collab_hard_error(hard),
    }
}

/// A Y.Doc update names a path where this replica holds another object.
pub(crate) const PATH_OCCUPIED: &str = "ydoc.update path is occupied by another object";

fn validate_ydoc_identity(
    conn: &rusqlite::Connection,
    key: &DocKey,
    path: &str,
) -> Result<ConflictFileState, SyncError> {
    let current = select_snapshot_by_path_in_tx(conn, &key.workspace_id, &key.version_id, path)
        .map_err(map_domain_hard_error)?;
    // Identity pins (the oracle's fix-2): never write through a path occupied
    // by a different object, and never project an object into a path it does
    // not own — a hostile op would otherwise mutate the wrong plaintext file.
    if current.binary_sha256.is_some() {
        return Err(SyncError::InvalidInput {
            reason: "ydoc.update targets a binary head",
        });
    }
    if let Some(snapshot) = current.snapshot.as_ref()
        && snapshot.object_id != key.object_id
    {
        return Err(SyncError::InvalidInput {
            reason: PATH_OCCUPIED,
        });
    }
    let other_alias: Option<String> = conn
        .query_row(
            "SELECT path FROM path_aliases \
             WHERE workspace_id = ?1 AND version_id = ?2 \
               AND object_id = ?3 AND path != ?4",
            params![key.workspace_id, key.version_id, key.object_id, path],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    if other_alias.is_some() {
        return Err(SyncError::InvalidInput {
            reason: "ydoc.update object already occupies another path",
        });
    }
    Ok(current)
}

pub(crate) fn renamed_ydoc_path_in_tx(
    conn: &rusqlite::Connection,
    key: &DocKey,
    named: &str,
) -> Result<String, SyncError> {
    let mut statement = conn
        .prepare_cached(
            "SELECT path FROM path_aliases \
             WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 \
               AND NOT EXISTS(SELECT 1 FROM path_aliases \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?4) \
               AND NOT EXISTS(SELECT 1 FROM snapshots \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?4)",
        )
        .map_err(SyncError::corrupt)?;
    let paths = statement
        .query_map(
            params![key.workspace_id, key.version_id, key.object_id, named],
            |row| row.get::<_, String>(0),
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    Ok(match paths.as_slice() {
        [current] => current.clone(),
        _ => named.to_owned(),
    })
}

fn validate_retryable_ydoc_identity(
    conn: &rusqlite::Connection,
    key: &DocKey,
    path: &str,
) -> Result<ConflictFileState, SyncError> {
    validate_ydoc_identity(conn, key, path).map_err(|error| match error {
        SyncError::InvalidInput { reason } => SyncError::RetryableState { reason },
        hard => hard,
    })
}

/// Why a document's change waits when the reader could not check it.
pub(crate) const READER_UNAVAILABLE: &str = "dohc could not verify this file. Try again.";

pub(crate) fn map_collab_hard_error(error: CollabError) -> SyncError {
    match error {
        CollabError::MarkdownReaderPending(pending) => SyncError::MarkdownReaderPending(pending),
        CollabError::MarkdownWitnessCheckPending { key, path, pending } => {
            SyncError::MarkdownWitnessCheckPending { key, path, pending }
        }
        CollabError::MarkdownReaderUnavailable => SyncError::RetryableState {
            reason: READER_UNAVAILABLE,
        },
        CollabError::MarkdownReaderRetryable => SyncError::RetryableState {
            reason: "markdown-reader-retryable",
        },
        CollabError::MarkdownReaderCapacity => SyncError::MarkdownReaderCapacity,
        CollabError::OwnerOutboxFrozen => SyncError::LiveDocumentBindingActive,
        CollabError::RestoreFenced => SyncError::RetryableState {
            reason: "live document is stopped",
        },
        CollabError::Storage(storage) => SyncError::Storage(storage),
        hard => SyncError::Storage(StorageError::corrupt_public(hard)),
    }
}

fn map_domain_payload_error(error: DomainError, reason: &'static str) -> SyncError {
    match error {
        // The one hard exception living inside `InvalidInput`: an object-alias
        // collision names corrupt state, not a caller mistake, so it must be
        // checked before the variant-wide arm below would catch it.
        hard @ DomainError::InvalidInput {
            reason: "object_id is already bound to another object",
        } => map_domain_hard_error(hard),
        DomainError::PayloadTooLarge {
            constraint,
            limit_bytes,
            observed_bytes,
        } => SyncError::ProjectionTooLarge {
            constraint,
            actual_bytes: observed_bytes,
            limit_bytes,
        },
        // The acknowledged caller-mistake union. A size refusal joins
        // it for the same reason `InvalidText`/`InvalidPath` are here: only
        // `InvalidInput` is acknowledged — the apply path answers it with
        // `RefusedRetainingMutation` and `share_disposition` skips it. A
        // measured variant would instead abort the transaction, and the
        // relay would redeliver the same coordinate forever with every later
        // operation stuck behind it.
        DomainError::InvalidText { .. }
        | DomainError::InvalidPath { .. }
        | DomainError::InvalidInput { .. } => SyncError::InvalidInput { reason },
        hard => map_domain_hard_error(hard),
    }
}

pub(crate) fn map_domain_hard_error(error: DomainError) -> SyncError {
    match error {
        DomainError::Storage(storage) => SyncError::Storage(storage),
        hard => SyncError::Storage(StorageError::corrupt_public(hard)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_live_admission_preserves_human_automation_attribution() {
        let human = dohc_engine_domain::ChangeAttribution {
            actor_kind: dohc_engine_domain::ChangeActorKind::Human,
            on_behalf_of: Some("forged-person".into()),
            depth: 0,
            run: None,
            agent_run_id: None,
        };
        assert!(valid_attribution(Some(&human)));
        let agent = dohc_engine_domain::ChangeAttribution {
            actor_kind: dohc_engine_domain::ChangeActorKind::Agent,
            agent_run_id: Some("run-1".into()),
            ..human.clone()
        };
        assert!(valid_attribution(Some(&agent)));
        // A replicated update cannot name an agent run for a person.
        assert!(!valid_attribution(Some(
            &dohc_engine_domain::ChangeAttribution {
                agent_run_id: Some("run-1".into()),
                ..human
            }
        )));
        assert!(valid_attribution(None));
    }

    /// A receiver that holds no local snapshot or blob for the document.
    fn receiver_database() -> Connection {
        let connection = Connection::open_in_memory().expect("open empty receiver database");
        connection
            .execute_batch(
                "CREATE TABLE snapshots (workspace_id TEXT, version_id TEXT, object_id TEXT, \
                 blob_sha256 TEXT, content_kind TEXT); \
                 CREATE TABLE blobs (sha256 TEXT, text TEXT);",
            )
            .expect("create empty snapshot tables");
        connection
    }

    #[test]
    fn preserved_markdown_source_crosses_the_ydoc_update_without_a_local_blob() {
        // The settle keeps the blank lines under frontmatter, so the lexical
        // variant the projector changes sits between two body blocks.
        const ORIGINAL: &str =
            "\n\n| Key | Value |\n| --- | --- |\n| generated |  |\n\n\n\n**bold** _italic_ `code`";
        const RECORD_ID: &str = "01j00000000000000000000000";

        let sender = dohc_engine_collab::Ydoc::wire();
        let seed = sender
            .rewrite_content_to_markdown(ContentKind::Richdoc, ORIGINAL)
            .expect("seed sender");
        let adopted = format!("---\nid: {RECORD_ID}\n---\n\n{ORIGINAL}");
        let adoption = sender
            .frontmatter_set_preserving_markdown_source("id", RECORD_ID, &adopted)
            .expect("adopt sender");
        assert_ne!(
            sender
                .project(ContentKind::Richdoc)
                .expect("canonical sender projection")
                .content,
            adopted,
            "the regression requires lexical bytes the canonical projector changes"
        );

        let receiver = dohc_engine_collab::Ydoc::wire();
        receiver.apply(&seed).expect("apply seed on receiver");
        receiver
            .apply(&adoption)
            .expect("apply adoption on receiver");
        let connection = receiver_database();
        let key = DocKey::new("workspace", "main", "record").expect("receiver key");
        let projection =
            project_ydoc_with_store(&connection, &key, &receiver, ContentKind::Richdoc)
                .expect("project receiver without source blob");

        assert_eq!(projection.content, adopted);
    }
}
