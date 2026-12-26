use dohc_engine_domain::{AutomationClaim, AutomationGroupMessage, claim_group_message_in_tx};
use dohc_engine_storage::{EngineStore, FaultInjector, FaultPoint, TxnOutcome};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Deserializer};

use dohc_engine_domain::chats::{
    DEFAULT_AGENT_ID, DeletedMessageLine, LINK_ORIGIN_PREFIX, LINK_THREAD_ID_PREFIX,
    MESSAGE_DELETE_ORIGIN_PREFIX, PERSONAL_AGENT_ID_PREFIX, PERSONAL_AGENT_ORIGIN_PREFIX,
    PERSONAL_THREAD_ID_PREFIX, agent_channel_slug, agent_channel_wire_id,
    agent_id_for_channel_wire_id, bump_chat_conversation_revision, channel_collision_slug,
    chat_thread_display_title, deleted_message, erase_deleted_message, free_agent_channel_slug,
    index_replicated_chat_message_search_rows, insert_deleted_message, is_agent_channel_slug,
    is_agent_id, is_well_known_channel_id, normalize_reported_agent, normalize_work_report,
    personal_agent_may_post_in, read_own_replicated_message, record_message_delete,
    replicated_source_origin, truncate_slug_base, upsert_chat_search_index_row,
    well_known_channel_id, work_report_json,
};
use dohc_engine_domain::{
    AGENT_CHANNEL_NAME, AccountThreadReadCell, ArrivedMessage, CHAT_THREAD_HEADER_MESSAGE_ID,
    ChannelGroup, ChatActorKind, ChatChannelKind, ChatChannelType, ChatThreadLane, DomainError,
    FeedCoordinateResolution, FollowTargetKind, FollowTargetResolution, GENERAL_CHANNEL_WIRE_ID,
    LateMessageIds, PageReads, ReplicatedMessageAuthor, ThreadMessageResolution,
    ThreadReadResolution, apply_account_thread_read, attachment_id_for, channel_slug_for_name,
    encode_poll_option_details, encode_poll_options, has_projection_control_char, is_js_trim_ws,
    is_reaction_emoji_verbatim, normalize_agent_owner_name, normalize_author_user_id,
    normalize_body, normalize_channel_group, normalize_channel_name, normalize_display_name,
    normalize_feed_identity, normalize_poll_option_details, normalize_poll_options,
    normalize_reaction_agent_id, normalize_reaction_author_id, normalize_replicated_chat_id,
    parse_mention_handles, record_late_message, replay_ready_pending_chat_coordinates,
    resolve_feed_coordinate, resolve_follow_target, resolve_thread_message,
    resolve_thread_read_coordinate, validate_addressable_plaintext_path,
    validate_replicated_link_author,
};

use crate::error::local_corruption;
use crate::journal::{advance_ack_tx, crashes, read_ack_tx};
use crate::{ReplicationEnvelope, SyncError};

pub(crate) const DIRECT_RPC_REFUSAL_REPORT_ID: &str = "direct-rpc";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyOutcome<T> {
    pub primary: ApplyDisposition<T>,
    pub refusals: Vec<ReplicationRefusal>,
    pub sharing_declined: Vec<crate::SharingDeclined>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ApplyDisposition<T> {
    Applied(T),
    Refused(ReplicationRefusal),
    Skipped,
    Crashed { committed: bool },
}

impl<T> ApplyOutcome<T> {
    pub fn new(primary: ApplyDisposition<T>) -> Self {
        Self {
            primary,
            refusals: Vec::new(),
            sharing_declined: Vec::new(),
        }
    }

    pub(crate) fn map<U>(self, map: impl FnOnce(T) -> U) -> ApplyOutcome<U> {
        ApplyOutcome {
            primary: match self.primary {
                ApplyDisposition::Applied(value) => ApplyDisposition::Applied(map(value)),
                ApplyDisposition::Refused(refusal) => ApplyDisposition::Refused(refusal),
                ApplyDisposition::Skipped => ApplyDisposition::Skipped,
                ApplyDisposition::Crashed { committed } => ApplyDisposition::Crashed { committed },
            },
            refusals: self.refusals,
            sharing_declined: self.sharing_declined,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplicationRefusal {
    pub workspace_id: String,
    pub origin_id: String,
    pub origin_seq: i64,
    pub op_kind: String,
    pub reason: RefusalReason,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefusalReason {
    InvalidInput { reason: String },
}

impl RefusalReason {
    pub const fn code(&self) -> &'static str {
        match self {
            Self::InvalidInput { .. } => "invalid-input",
        }
    }

    pub fn message(&self) -> &str {
        match self {
            Self::InvalidInput { reason } => reason,
        }
    }
}

enum Admission<T> {
    Applied(T),
    Refused(ReplicationRefusal),
    Skipped,
    RetainedQuietly,
}

pub(crate) enum MutationOutcome<T> {
    Applied(T),
    RefusedRetainingMutation {
        reason: String,
    },
    /// An owner-private record this build can't read yet. It is journaled as
    /// refused and acknowledged, with no Notice, for a later build to apply
    /// (`owner_private`).
    RetainedQuietly,
}

/// Return whether the imported coordinate is already acknowledged with the
/// same durable envelope. The caller still runs `apply_envelope_with_*` for a
/// transactional skip, which refreshes refusal and audit state and detects a
/// coordinate divergence without invoking the mutation path.
pub(crate) fn is_acknowledged_envelope(
    store: &EngineStore,
    envelope: &ReplicationEnvelope,
) -> Result<bool, SyncError> {
    store.read_with(|conn| {
        let acked: i64 = conn
            .query_row(
                "SELECT COALESCE((SELECT acked_seq FROM replication_peers \
                 WHERE workspace_id=?1 AND origin_id=?2), -1)",
                params![envelope.workspace_id, envelope.origin_id],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
        if envelope.origin_seq > acked.saturating_add(1) {
            return Ok(false);
        }
        let existing: Option<(String, String, i64)> = conn
            .query_row(
                "SELECT op_kind, payload_json, recorded_at_ms FROM replication_log \
                 WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
                params![
                    envelope.workspace_id,
                    envelope.origin_id,
                    envelope.origin_seq
                ],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        match existing {
            Some(row) => coordinate_matches(&row, envelope),
            None => Ok(false),
        }
    })
}

/// Validate and atomically handle one imported coordinate. Ordinary
/// mutation-level invalid input is rolled back to a savepoint, then journaled
/// and acked as a refusal. `RefusedRetainingMutation` is the deliberate
/// exception: its domain mutation stays committed while only its nested
/// projection savepoint is rolled back. Structural, ordering, storage, and
/// hydration failures abort.
pub fn apply_envelope_with<T>(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    mutation: impl FnOnce(&Transaction<'_>, &ReplicationEnvelope) -> Result<T, SyncError>,
) -> Result<ApplyOutcome<T>, SyncError> {
    apply_envelope_with_mutation_outcome(store, envelope, faults, |tx, op| {
        mutation(tx, op).map(MutationOutcome::Applied)
    })
}

const MAX_DOCUMENT_PATHS: usize = 64;

// A remote update can resolve to a different spelling here, or create a
// recovery sibling that isn't in the materialization list. Include the
// local object's paths on both sides and all moments this transaction adds.
fn document_paths(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
) -> Result<Vec<String>, SyncError> {
    let payload = &op.payload;
    let mut stmt = tx.prepare_cached(
        "SELECT path FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3
         UNION ALL SELECT path FROM path_aliases WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3
         UNION ALL SELECT path FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND path IS NOT NULL",
    ).map_err(SyncError::corrupt)?;
    stmt.query_map(
        params![
            op.workspace_id,
            payload["versionId"].as_str(),
            payload["objectId"].as_str()
        ],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)?
    .take(MAX_DOCUMENT_PATHS + 1)
    .collect::<Result<_, _>>()
    .map_err(SyncError::corrupt)
}

fn count_applied(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    before: Option<(i64, Vec<String>)>,
) -> Result<(), SyncError> {
    let ws = &op.workspace_id;
    if let Some((order, mut paths)) = before {
        paths.extend(document_paths(tx, op)?);
        let mut stmt = tx
            .prepare_cached("SELECT path FROM moments WHERE workspace_id=?1 AND moment_order>?2")
            .map_err(SyncError::corrupt)?;
        for path in stmt
            .query_map(params![ws, order], |row| row.get::<_, String>(0))
            .map_err(SyncError::corrupt)?
            .take(MAX_DOCUMENT_PATHS + 1)
        {
            paths.push(path.map_err(SyncError::corrupt)?);
        }
        // A deferred Y.Doc can recover elsewhere. An owner settlement,
        // however, binds the payload path on enqueue and refuses a changed
        // binding on drain. The original session must keep that path.
        let parked: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates
                 WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3)",
                params![ws, op.origin_id, op.origin_seq],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
        if parked || paths.len() > MAX_DOCUMENT_PATHS {
            dohc_engine_storage::count_remote_change_in_tx(tx, ws)?;
            return Ok(());
        }
        let mut touched: Vec<_> = paths.iter().map(String::as_str).collect();
        for field in [
            "path",
            "beforePath",
            "payloadBeforePath",
            "payloadAfterPath",
        ] {
            touched.extend(op.payload[field].as_str());
        }
        touched.sort_unstable();
        touched.dedup();
        if !touched.is_empty() {
            return Ok(
                dohc_engine_storage::remote_changes::count_remote_paths_in_tx(tx, ws, &touched)?,
            );
        }
    }
    // Only the historical audit rows are independent of file writes. Even
    // a chat read mark can replay a parked message and claim an automation.
    if op.op_kind == crate::live_audit::BASE_OP || crate::live_audit::is_audit(op) {
        dohc_engine_storage::remote_changes::count_remote_paths_in_tx(tx, ws, &[])?;
    } else {
        dohc_engine_storage::count_remote_change_in_tx(tx, ws)?;
    }
    Ok(())
}

pub(crate) fn apply_envelope_with_mutation_outcome<T>(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    mutation: impl FnOnce(
        &Transaction<'_>,
        &ReplicationEnvelope,
    ) -> Result<MutationOutcome<T>, SyncError>,
) -> Result<ApplyOutcome<T>, SyncError> {
    envelope.validate()?;
    crate::settlement_publication::validate(envelope)?;
    let payload_json = envelope.payload_json()?;
    let passive = store.is_passive();
    let mut moves = crate::large_file_names::NameMoves::plan(store, envelope)?;
    let result = store.write_with(faults, |tx| {
        if passive && let Some(cursor) = envelope.relay_seq {
            dohc_engine_storage::replica::advance_frontiers(tx, &envelope.workspace_id, cursor, 0)?;
        }
        // A hosted replica receives each origin sparsely, so the journal alone
        // says whether a coordinate applied, and its ack never moves.
        let hosted = crate::hosted::is_hosted(tx, &envelope.workspace_id)?;
        let kept = crate::kept_replay::kept_candidate(tx, envelope, hosted)?;
        if kept {
            let row = journaled_coordinate(tx, envelope)?.ok_or(SyncError::CoordinateDiverged)?;
            if !coordinate_matches(&row, envelope)? {
                return Err(SyncError::CoordinateDiverged);
            }
            if crate::kept_replay::held_behind_its_base(tx, envelope)? {
                return redelivered(tx, envelope, Some(row));
            }
        } else if hosted {
            if let Some(row) = journaled_coordinate(tx, envelope)? {
                return redelivered(tx, envelope, Some(row));
            }
        } else {
            let acked = read_ack_tx(tx, &envelope.workspace_id, &envelope.origin_id)?;
            if envelope.origin_seq <= acked {
                return redelivered(tx, envelope, journaled_coordinate(tx, envelope)?);
            }
            let expected = acked.checked_add(1).ok_or(SyncError::CoordinateDiverged)?;
            // A coordinate past the ack may have applied ahead of held work.
            if let Some(row) = journaled_coordinate(tx, envelope)? {
                if !coordinate_matches(&row, envelope)? {
                    return Err(SyncError::CoordinateDiverged);
                }
                advance_ack_tx(tx, &envelope.workspace_id, &envelope.origin_id, acked)?;
                return redelivered(tx, envelope, Some(row));
            }
            if envelope.origin_seq != expected
                && !crate::deferred::passes_held_work(tx, envelope, acked)?
            {
                return Err(SyncError::SequenceGap);
            }
        }
        tx.execute_batch("SAVEPOINT dohc_replication_mutation")
            .map_err(SyncError::persist)?;
        // Whether this op changed the workspace: it applied, or its refusal
        // kept its mutation.
        let mut mutation_committed = true;
        // Refused audits a held audit waits on, held with it.
        let mut recovered = Vec::new();
        let server_refusal = crate::settlement_publication::refresh_in_tx(tx,envelope);
        let invalid_mark = envelope.settlement_admission.is_none()
            && matches!(server_refusal, Err(SyncError::InvalidInput { .. }));
        let before = if matches!(envelope.op_kind.as_str(), "moment.append" | "ydoc.update") {
            let order = tx.query_row(
                "SELECT COALESCE(MAX(moment_order), -1) FROM moments WHERE workspace_id=?1",
                [&envelope.workspace_id], |row| row.get(0),
            ).map_err(SyncError::corrupt)?;
            Some((order, document_paths(tx, envelope)?))
        } else {
            None
        };
        let mutation_result = match server_refusal {
            Err(error) if invalid_mark => Err(error),
            Err(error) => return Err(error),
            Ok(Some(refusal)) => Ok(MutationOutcome::RefusedRetainingMutation { reason: refusal.reason.message().to_owned() }),
            Ok(None) => crate::large_file_names::free_claimed_name_in_tx(tx, envelope, &mut moves)
                .and_then(|()| mutation(tx, envelope))
                .map_err(|error| match error {
                    SyncError::CoordinateDiverged if kept => SyncError::InvalidInput { reason: crate::kept_replay::CANNOT_SETTLE },
                    error => error,
                }),
        };
        let admission = match mutation_result {
            Ok(MutationOutcome::Applied(value)) => {
                tx.execute_batch("RELEASE dohc_replication_mutation")
                    .map_err(SyncError::persist)?;
                Admission::Applied(value)
            }
            Ok(MutationOutcome::RefusedRetainingMutation { reason }) => {
                tx.execute_batch("RELEASE dohc_replication_mutation")
                    .map_err(SyncError::persist)?;
                Admission::Refused(ReplicationRefusal {
                    workspace_id: envelope.workspace_id.clone(),
                    origin_id: envelope.origin_id.clone(),
                    origin_seq: envelope.origin_seq,
                    op_kind: envelope.op_kind.clone(),
                    reason: RefusalReason::InvalidInput {
                        reason,
                    },
                })
            }
            Ok(MutationOutcome::RetainedQuietly) => {
                mutation_committed = false;
                tx.execute_batch("RELEASE dohc_replication_mutation")
                    .map_err(SyncError::persist)?;
                Admission::RetainedQuietly
            }
            Err(error) => {
                mutation_committed = false;
                tx.execute_batch(
                    "ROLLBACK TO dohc_replication_mutation; \
                     RELEASE dohc_replication_mutation",
                )
                .map_err(SyncError::persist)?;
                moves.forget_renames();
                let reason = match refusal_reason(&error) {
                    Some(reason) => {
                        recovered = crate::live_audit::refused_before(tx, envelope)?;
                        reason
                    }
                    // An audit that waits on a held audit of its lineage is
                    // held with it.
                    None => match crate::live_audit::waits_on_held(tx, envelope, &error)? {
                        Some(refused) => {
                            recovered = refused;
                            RefusalReason::InvalidInput {
                                reason: crate::live_audit::WAITS_ON_HELD.to_owned(),
                            }
                        }
                        None => return Err(error),
                    },
                };
                Admission::Refused(ReplicationRefusal {
                    workspace_id: envelope.workspace_id.clone(),
                    origin_id: envelope.origin_id.clone(),
                    origin_seq: envelope.origin_seq,
                    op_kind: envelope.op_kind.clone(),
                    reason,
                })
            }
        };
        // A held audit waits in its own table. No refused audit leaves a
        // pending refusal.
        let held = matches!(&admission, Admission::Refused(_))
            && !mutation_committed
            && crate::live_audit::holds(envelope);
        if let Admission::Refused(refusal) = &admission
            && !crate::live_audit::is_audit(envelope)
        {
            let exists: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM replication_pending_refusals WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3)",params![refusal.workspace_id,refusal.origin_id,refusal.origin_seq],|r|r.get(0)).map_err(SyncError::corrupt)?;
            if !exists || kept { persist_refusal(tx, refusal)?; }
        }
        // A quietly retained record is not applied either.
        let apply_disposition = if matches!(&admission, Admission::Refused(_) | Admission::RetainedQuietly) {
            "refused"
        } else {
            "applied"
        };
        tx.execute(
            if kept {
                "UPDATE replication_log SET apply_disposition=?7 \
                 WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3"
            } else {
                "INSERT INTO replication_log \
                 (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, imported, \
                  apply_disposition) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, ?7)"
            },
            params![
                envelope.workspace_id,
                envelope.origin_id,
                envelope.origin_seq,
                envelope.op_kind,
                payload_json,
                envelope.recorded_at_ms,
                apply_disposition,
            ],
        )
        .map_err(SyncError::persist)?;
        if let Admission::Refused(refusal) = &admission
            && held
        {
            crate::live_audit::hold_in_tx(tx, envelope, refusal.reason.message(), &recovered)?;
        }
        // Every op another computer made reaches this computer here, once:
        // the coordinate is new, and this computer's own ops echo back
        // against their journal rows above. A parked op counts now, not
        // when a later drain applies it.
        if mutation_committed && !(kept && crate::kept_replay::counted_when_parked(tx, envelope)?) {
            if matches!(admission, Admission::Applied(_)) {
                count_applied(tx, envelope, before)?;
            } else {
                dohc_engine_storage::count_remote_change_in_tx(tx, &envelope.workspace_id)?;
            }
        }
        if let Admission::Refused(refusal) = &admission
            && envelope.op_kind == "moment.append"
            && matches!(
                refusal.reason.message(),
                "live document is stopped" | "live document binding is still active"
            )
        {
            crate::moment_apply::retain_refused_moment_blobs(tx, envelope)?;
        }
        if let Admission::Refused(refusal) = &admission
            && match envelope.op_kind.as_str() {
                "ydoc.update" => true,
                "conflict.resolve" => envelope
                    .payload
                    .pointer("/lineageTransition/successor")
                    .is_some_and(serde_json::Value::is_object),
                _ => false,
            }
            && matches!(
                refusal.reason.message(),
                crate::ydoc_apply::LIVE_UNADMITTED_UPDATE | crate::ydoc_apply::NEWER_BODY_FORMAT
            )
        {
            crate::ydoc_apply::retain_refused_ydoc_blob(tx, &envelope.workspace_id, &envelope.origin_id, envelope.origin_seq, refusal.reason.message(), envelope.relay_seq)?;
            if refusal.reason.message() == crate::ydoc_apply::NEWER_BODY_FORMAT {
                crate::ydoc_apply::refuse_rows_of_a_kept_base_in_tx(tx, envelope, crate::ydoc_apply::NEWER_BODY_FORMAT)?;
            }
        }
        match &admission {
            Admission::Refused(refusal) if kept && !mutation_committed => {
                if refusal.reason.message() != crate::ydoc_apply::NEWER_BODY_FORMAT {
                    crate::kept_replay::refuse_claim_in_tx(tx, envelope, refusal.reason.message())?;
                }
            }
            _ if kept => crate::kept_replay::mark_replayed_in_tx(tx, envelope)?,
            _ => {}
        }
        if !invalid_mark {
            crate::settlement_publication::refresh_in_tx(tx,envelope)?;
        }
        if hosted {
            crate::hosted::record_unmaterialized_in_tx(tx, envelope)?;
        } else {
            let acked = read_ack_tx(tx, &envelope.workspace_id, &envelope.origin_id)?;
            advance_ack_tx(tx, &envelope.workspace_id, &envelope.origin_id, acked)?;
        }
        if crashes(faults, FaultPoint::SyncBeforeApplyCommit) {
            return Err(SyncError::FaultCrash);
        }
        // Last, so nothing after it but the commit can fail.
        moves.run_in_tx(tx)?;
        Ok(admission)
    });
    moves.finish(
        store,
        &envelope.workspace_id,
        matches!(
            &result,
            Ok(TxnOutcome::Committed(_) | TxnOutcome::Crashed { committed: true })
        ),
    );
    let primary = match result {
        Ok(TxnOutcome::Committed(Admission::Applied(value))) => ApplyDisposition::Applied(value),
        Ok(TxnOutcome::Committed(Admission::Refused(refusal))) => {
            ApplyDisposition::Refused(refusal)
        }
        // A retained record took its coordinate and changed nothing, as a
        // skipped one does, so a pull neither counts it applied nor reports it.
        Ok(TxnOutcome::Committed(Admission::Skipped | Admission::RetainedQuietly)) => {
            ApplyDisposition::Skipped
        }
        Ok(TxnOutcome::Crashed { committed }) => ApplyDisposition::Crashed { committed },
        Err(SyncError::FaultCrash) => ApplyDisposition::Crashed { committed: false },
        Err(err) => return Err(err),
    };
    Ok(ApplyOutcome::new(primary))
}

pub(crate) fn refusal_reason(error: &SyncError) -> Option<RefusalReason> {
    match error {
        SyncError::Shared(original) => refusal_reason(original),
        SyncError::LiveDocumentBindingActive => Some(RefusalReason::InvalidInput {
            reason: "live document binding is still active".to_owned(),
        }),
        SyncError::InvalidInput { reason } => Some(RefusalReason::InvalidInput {
            reason: (*reason).to_owned(),
        }),
        SyncError::BaseRefused { reason } => Some(RefusalReason::InvalidInput {
            reason: reason.clone(),
        }),
        SyncError::InputTooLarge {
            constraint,
            limit_bytes,
            observed_bytes,
        } => Some(RefusalReason::InvalidInput {
            reason: format!(
                "replication input exceeds {constraint}: limit {limit_bytes} bytes, observed {observed_bytes} bytes"
            ),
        }),
        SyncError::UnsupportedOperation => Some(RefusalReason::InvalidInput {
            reason: "operation kind is not supported by this client".to_owned(),
        }),
        SyncError::Storage(_)
        | SyncError::MarkdownReaderPending(_)
        | SyncError::MarkdownWitnessCheckPending { .. }
        | SyncError::MarkdownWriteHeld { .. }
        | SyncError::SequenceGap
        | SyncError::CoordinateDiverged
        | SyncError::RetryableState { .. }
        | SyncError::ReleasedLineageUnsettled(_)
        | SyncError::ValidationPending(_)
        | SyncError::ProjectionTooLarge { .. }
        | SyncError::MarkdownReaderCapacity
        | SyncError::ShareBoundaryViolation
        | SyncError::ShareVersionMismatch { .. }
        | SyncError::ShareVersionUnusable { .. }
        | SyncError::BlobInvalid
        | SyncError::BlobTooLarge { .. }
        | SyncError::FaultCrash
        | SyncError::SyncedDeletionRevivalRefused
        | SyncError::Cancelled => None,
    }
}

pub(crate) fn persist_refusal(
    tx: &Transaction<'_>,
    refusal: &ReplicationRefusal,
) -> Result<(), SyncError> {
    tx.execute(
        "INSERT INTO replication_pending_refusals \
         (workspace_id,origin_id,origin_seq,op_kind,reason_code,reason_message) \
         VALUES (?1,?2,?3,?4,?5,?6) \
         ON CONFLICT(workspace_id,origin_id,origin_seq) DO UPDATE SET op_kind=excluded.op_kind, \
           reason_code=excluded.reason_code, reason_message=excluded.reason_message, report_id=NULL",
        params![
            refusal.workspace_id,
            refusal.origin_id,
            refusal.origin_seq,
            refusal.op_kind,
            refusal.reason.code(),
            refusal.reason.message(),
        ],
    )
    .map_err(SyncError::persist)?;
    if refusal.op_kind == "ydoc.update" {
        tx.execute(
            "UPDATE replication_log SET apply_disposition='refused' WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
            params![refusal.workspace_id,refusal.origin_id,refusal.origin_seq],
        ).map_err(SyncError::persist)?;
    }
    Ok(())
}

pub fn read_replayed_refusal(
    store: &EngineStore,
    envelope: &ReplicationEnvelope,
) -> Result<Option<ReplicationRefusal>, SyncError> {
    store.read_with(|conn| {
        conn.query_row(
            "SELECT op_kind, reason_code, reason_message \
             FROM replication_pending_refusals \
             WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3 AND reason_code='invalid-input'",
            params![
                envelope.workspace_id,
                envelope.origin_id,
                envelope.origin_seq
            ],
            |row| {
                let op_kind: String = row.get(0)?;
                let code: String = row.get(1)?;
                let message: String = row.get(2)?;
                let reason = match (code.as_str(), message.as_str()) {
                    ("invalid-input", _) => RefusalReason::InvalidInput { reason: message },
                    _ => return Err(rusqlite::Error::InvalidQuery),
                };
                Ok(ReplicationRefusal {
                    workspace_id: envelope.workspace_id.clone(),
                    origin_id: envelope.origin_id.clone(),
                    origin_seq: envelope.origin_seq,
                    op_kind,
                    reason,
                })
            },
        )
        .optional()
        .map_err(SyncError::corrupt)
    })
}

pub fn retain_refusal_for_direct_retry(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
) -> Result<(), SyncError> {
    match store.write_with(faults, |tx| {
        tx.execute(
            "UPDATE replication_pending_refusals SET report_id=?4 \
             WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
            params![
                envelope.workspace_id,
                envelope.origin_id,
                envelope.origin_seq,
                DIRECT_RPC_REFUSAL_REPORT_ID
            ],
        )
        .map_err(SyncError::persist)?;
        Ok::<_, SyncError>(())
    })? {
        TxnOutcome::Committed(()) => Ok(()),
        TxnOutcome::Crashed { .. } => Err(SyncError::FaultCrash),
    }
}

pub(crate) fn read_pending_refusals(
    store: &EngineStore,
    workspace_id: &str,
) -> Result<Vec<ReplicationRefusal>, SyncError> {
    store.read_with(|conn| {
        let mut stmt = conn.prepare(
            "SELECT origin_id, origin_seq, op_kind, reason_message FROM replication_pending_refusals \
             WHERE workspace_id=?1 AND reason_code='invalid-input' AND COALESCE(report_id,'') != ?2 ORDER BY origin_id, origin_seq",
        ).map_err(SyncError::corrupt)?;
        stmt.query_map(params![workspace_id, DIRECT_RPC_REFUSAL_REPORT_ID], |row| {
            Ok(ReplicationRefusal {
                workspace_id: workspace_id.to_owned(), origin_id: row.get(0)?, origin_seq: row.get(1)?,
                op_kind: row.get(2)?, reason: RefusalReason::InvalidInput { reason: row.get(3)? },
            })
        }).map_err(SyncError::corrupt)?.collect::<Result<Vec<_>,_>>().map_err(SyncError::corrupt)
    })
}

fn journaled_coordinate(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
) -> Result<Option<(String, String, i64)>, SyncError> {
    tx.query_row(
        "SELECT op_kind, payload_json, recorded_at_ms FROM replication_log \
         WHERE workspace_id = ?1 AND origin_id = ?2 AND origin_seq = ?3",
        params![
            envelope.workspace_id,
            envelope.origin_id,
            envelope.origin_seq
        ],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

/// Admit a coordinate that already applied: it must match its journal row,
/// and only its admission facts refresh.
fn redelivered<T>(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    journaled: Option<(String, String, i64)>,
) -> Result<Admission<T>, SyncError> {
    if let Some(row) = journaled {
        if !coordinate_matches(&row, envelope)? {
            return Err(SyncError::CoordinateDiverged);
        }
        // The relay's tombstone of the message this journal appended there.
        if row.0 != envelope.op_kind {
            record_tombstone_in_tx(tx, envelope, decode(&envelope.payload)?, true)?;
        }
        keep_relay_place(tx, envelope)?;
    }
    match crate::settlement_publication::refresh_in_tx(tx, envelope) {
        Ok(Some(refusal)) => return Ok(Admission::Refused(refusal)),
        // An invalid mark was already refused with the matching payload.
        Err(SyncError::InvalidInput { .. }) if envelope.settlement_admission.is_none() => {
            return Ok(Admission::Skipped);
        }
        Err(error) => return Err(error),
        Ok(None) => {}
    }
    crate::live_audit::refresh_confirmed_application_in_tx(tx, envelope)?;
    Ok(Admission::Skipped)
}

/// Give the parked record or the stored message of a chat record the relay's
/// place for it. A page that stopped partway may have applied it before dohc
/// kept one, and a message written here has none until the relay hands it back.
fn keep_relay_place(tx: &Transaction<'_>, envelope: &ReplicationEnvelope) -> Result<(), SyncError> {
    if envelope.relay_seq.is_none() || !envelope.op_kind.starts_with("chat.") {
        return Ok(());
    }
    tx.prepare_cached(
        "UPDATE chat_pending_replication SET relay_seq = ?4 \
         WHERE workspace_id = ?1 AND origin_id = ?2 AND origin_seq = ?3",
    )
    .map_err(SyncError::persist)?
    .execute(params![
        envelope.workspace_id,
        envelope.origin_id,
        envelope.origin_seq,
        envelope.relay_seq
    ])
    .map_err(SyncError::persist)?;
    if envelope.op_kind == "chat.message.append" {
        let field = |name: &str| envelope.payload[name].as_str();
        tx.prepare_cached(
            "UPDATE chat_messages SET relay_seq = ?5 \
             WHERE workspace_id = ?1 AND message_id = ?2 AND thread_id = ?3 \
               AND created_at_ms = ?4 AND relay_seq IS NULL",
        )
        .map_err(SyncError::persist)?
        .execute(params![
            envelope.workspace_id,
            field("messageId"),
            field("threadId"),
            envelope.payload["createdAtMs"].as_i64(),
            envelope.relay_seq
        ])
        .map_err(SyncError::persist)?;
    }
    Ok(())
}

fn coordinate_matches(
    existing: &(String, String, i64),
    envelope: &ReplicationEnvelope,
) -> Result<bool, SyncError> {
    let existing_payload: serde_json::Value =
        serde_json::from_str(&existing.1).map_err(|_| SyncError::CoordinateDiverged)?;
    crate::relay::relay_op_matches_journal(&existing.0, &existing_payload, existing.2, envelope)
}

/// The built-in `chat.*` receiver apply dispatch. Structural rows use
/// first-authoritative-writer semantics; reaction/decision/follow/feed cells
/// use deterministic LWW tuples that include the remote origin coordinate.
/// An applied op returns the Group automation claims its messages took, for
/// the caller to announce after commit.
pub fn apply_chat_envelope(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
) -> Result<ApplyOutcome<Vec<AutomationClaim>>, SyncError> {
    apply_chat_envelope_in_page(store, envelope, faults, &PageReads::default())
}

/// [`apply_chat_envelope`] for a record of a pulled page, with what the page's
/// relay order says about its read marks.
pub(crate) fn apply_chat_envelope_in_page(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    page: &PageReads,
) -> Result<ApplyOutcome<Vec<AutomationClaim>>, SyncError> {
    if !envelope.op_kind.starts_with("chat.") {
        return Err(SyncError::UnsupportedOperation);
    }
    apply_envelope_with(store, envelope, faults, |tx, op| {
        apply_chat_in_page_tx(tx, op, page)
    })
    .map(|outcome| {
        let mut replay_refusals = Vec::new();
        let mut outcome = outcome.map(|applied| {
            replay_refusals = applied.refusals;
            applied.automation_claims
        });
        outcome.refusals.extend(replay_refusals);
        outcome
    })
}

fn decode<T: for<'de> Deserialize<'de>>(value: &serde_json::Value) -> Result<T, SyncError> {
    Deserialize::deserialize(value).map_err(|_| SyncError::InvalidInput {
        reason: "chat replication payload is malformed",
    })
}

fn deserialize_present_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    String::deserialize(deserializer).map(Some)
}

pub(crate) fn map_chat_rule(error: DomainError, reason: &'static str) -> SyncError {
    match error {
        DomainError::Storage(storage) => SyncError::Storage(storage),
        hard @ (DomainError::StateCorrupt { .. } | DomainError::Crypto(_)) => {
            SyncError::Storage(dohc_engine_storage::StorageError::corrupt_public(hard))
        }
        _ => SyncError::InvalidInput { reason },
    }
}

fn is_bounded_replicated_id(value: &str, max_utf16_units: usize) -> bool {
    !value.is_empty()
        && value.encode_utf16().count() <= max_utf16_units
        && value.trim_matches(is_js_trim_ws) == value
        && !has_projection_control_char(value)
}

fn is_replicated_timestamp(value: i64) -> bool {
    (0..=crate::MAX_WIRE_INTEGER).contains(&value)
}

fn is_persisted_safe_integer(value: i64) -> bool {
    (-crate::MAX_WIRE_INTEGER..=crate::MAX_WIRE_INTEGER).contains(&value)
}

pub(crate) fn is_replicated_channel_slug(value: &str) -> bool {
    dohc_engine_domain::chats::is_replicated_channel_slug(value)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChannelCreate {
    channel_id: String,
    name: String,
    slug: String,
    kind: String,
    created_at_ms: i64,
    wire_id: Option<String>,
    /// Group fields, absent from ops written before the groups migration.
    #[serde(rename = "type", default)]
    channel_type: Option<String>,
    #[serde(default)]
    purpose: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    folder_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ThreadCreate {
    thread_id: String,
    title: String,
    created_at_ms: i64,
    linked_object_id: Option<String>,
    /// The file this thread is about, named by PATH. This is the
    /// shape a thread's link takes across a SHARE boundary in both
    /// directions: object ids are minted per replica, so neither end can read
    /// the other's. Whoever applies it resolves the path to its own local
    /// object — see `linked_object_for_apply`.
    linked_path: Option<String>,
    linked_path_hint: Option<String>,
    linked_at_ms: Option<i64>,
    channel_slug: Option<String>,
    channel_wire_id: Option<String>,
    /// Absent from ops written before the groups migration: a post.
    #[serde(default)]
    lane: Option<String>,
    /// Set by an owner's computer when the thread's Group was joined from
    /// another person's share. Absent on older records and on any record a
    /// share serves.
    #[serde(default)]
    channel_joined: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageAppend {
    message_id: String,
    thread_id: String,
    author_kind: String,
    author_display_name: String,
    author_owner_display_name: Option<String>,
    body: String,
    created_at_ms: i64,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    author_user_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    parent_message_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    origin: Option<String>,
    /// The chain depth of an automation's message, or of an agent's written
    /// during a run an automation started, so a chain stops at the cap across
    /// computers. A person's message never carries one.
    #[serde(default)]
    chain_depth: Option<u32>,
    /// The link grant and link principal of a link message, which only the
    /// relay writes.
    #[serde(default, deserialize_with = "deserialize_present_string")]
    link_grant_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    link_principal_id: Option<String>,
    /// The agent connection of an agent that signed in with the link, on a
    /// link message, which only the relay writes.
    #[serde(default, deserialize_with = "deserialize_present_string")]
    agent_connection_id: Option<String>,
    /// The agent that wrote an agent message.
    #[serde(default, deserialize_with = "deserialize_present_string")]
    author_agent_id: Option<String>,
    /// What an agent reported about itself. Absent from older messages.
    #[serde(default)]
    author_reported: Option<dohc_engine_domain::ChatReportedAgent>,
    /// What an agent reported about its work. Absent from most messages.
    #[serde(default)]
    work: Option<dohc_engine_domain::ChatWorkReport>,
}

/// The line the relay keeps at a deleted message's coordinate.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MessageTombstone {
    message_id: String,
    thread_id: String,
    author_kind: String,
    author_display_name: String,
    author_owner_display_name: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    author_user_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    parent_message_id: Option<String>,
    created_at_ms: i64,
    deleted_at_ms: i64,
}

/// The relay's delete of a message, from a `relay:message-delete:` origin.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct MessageDelete {
    message_id: String,
    thread_id: String,
    deleted_at_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DecisionSet {
    thread_id: String,
    message_id: String,
    state: String,
    at_ms: i64,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    resolved_by_message_id: Option<String>,
    #[serde(default)]
    options: Option<Vec<String>>,
    #[serde(default)]
    option_details: Option<Vec<Option<String>>>,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    chosen_option: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReactionSet {
    reaction_id: String,
    message_id: String,
    thread_id: String,
    emoji: String,
    author_id: String,
    author_kind: String,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    author_agent_id: Option<String>,
    author_display_name: String,
    at_ms: i64,
    state: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FollowSet {
    owner_user_id: String,
    target_kind: String,
    target_id: String,
    state: String,
    at_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeedReadSet {
    owner_user_id: String,
    last_seen_created_at_ms: i64,
    last_seen_message_id: String,
    at_ms: i64,
    // Missing is fine; a present null is malformed.
    #[serde(default, deserialize_with = "deserialize_present_string")]
    owner_private_account_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadReadSet {
    pub(crate) account_user_id: String,
    pub(crate) thread_id: String,
    pub(crate) last_read_created_at_ms: i64,
    pub(crate) last_read_message_id: String,
    at_ms: i64,
    // The late messages this read covers. An older dohc leaves it out.
    #[serde(default, deserialize_with = "LateMessageIds::deserialize_present")]
    pub(crate) late_message_ids: Option<LateMessageIds>,
    #[serde(default, deserialize_with = "deserialize_present_string")]
    owner_private_account_id: Option<String>,
}

/// A known owner-private kind may carry the owner-private marker, and when it
/// does the marker must name the same account as the record.
fn marker_names(marker: Option<&str>, account_user_id: &str) -> bool {
    marker.is_none_or(|marked| marked == account_user_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AttachmentAdd {
    attachment_id: String,
    thread_id: String,
    message_id: String,
    target_kind: String,
    object_id: Option<String>,
    path_hint: Option<String>,
    heading_text: Option<String>,
    heading_anchor: Option<String>,
    heading_occurrence: Option<i64>,
    created_at_ms: i64,
}

/// What one applied chat op did beyond its own rows: the parked coordinates
/// its replay refused, and the Group automation claims its messages took.
pub(crate) struct ChatApply {
    pub(crate) refusals: Vec<ReplicationRefusal>,
    pub(crate) automation_claims: Vec<AutomationClaim>,
}

pub(crate) fn apply_chat_tx(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
) -> Result<ChatApply, SyncError> {
    apply_chat_in_page_tx(tx, op, &PageReads::default())
}

fn apply_chat_in_page_tx(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    page: &PageReads,
) -> Result<ChatApply, SyncError> {
    let mut automation_claims = apply_chat_mutation(tx, op, page)?;
    let replay = replay_ready_pending_chat_coordinates(tx, &op.workspace_id, page)
        .map_err(|error| map_chat_rule(error, "pending chat coordinate replay failed"))?;
    automation_claims.extend(replay.automation_claims);
    Ok(ChatApply {
        refusals: replay
            .refusals
            .into_iter()
            .map(|refusal| ReplicationRefusal {
                workspace_id: op.workspace_id.clone(),
                origin_id: refusal.origin_id,
                origin_seq: refusal.origin_seq,
                op_kind: refusal.op_kind,
                reason: RefusalReason::InvalidInput {
                    reason: refusal.reason.to_owned(),
                },
            })
            .collect(),
        automation_claims,
    })
}

fn apply_chat_mutation(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    page: &PageReads,
) -> Result<Vec<AutomationClaim>, SyncError> {
    let none = |result: Result<(), SyncError>| result.map(|()| Vec::new());
    match op.op_kind.as_str() {
        "chat.channel.create" => none(apply_channel(tx, op, decode(&op.payload)?)),
        "chat.thread.create" => none(apply_thread(tx, op, decode(&op.payload)?)),
        "chat.message.append" => apply_message(tx, op, decode(&op.payload)?, page),
        "chat.message.tombstone" => {
            none(record_tombstone_in_tx(tx, op, decode(&op.payload)?, false))
        }
        "chat.message.delete" => none(apply_message_delete(tx, op, decode(&op.payload)?)),
        "chat.decision.set" | "chat.reaction.set" | "chat.follow.set" | "chat.feed.read.set" => {
            none(apply_chat_lww_projection_tx(tx, op))
        }
        "chat.thread.read.set" => none(apply_thread_read(tx, op, decode(&op.payload)?, page)),
        "chat.attachment.add" => none(apply_attachment(tx, op, decode(&op.payload)?)),
        _ => Err(SyncError::UnsupportedOperation),
    }
}

pub(crate) fn apply_chat_lww_projection_tx(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
) -> Result<(), SyncError> {
    match op.op_kind.as_str() {
        "chat.decision.set" => apply_decision(tx, op, decode(&op.payload)?),
        "chat.reaction.set" => apply_reaction(tx, op, decode(&op.payload)?),
        "chat.follow.set" => apply_follow(tx, op, decode(&op.payload)?),
        "chat.feed.read.set" => apply_feed_read(tx, op, decode(&op.payload)?),
        "chat.thread.read.set" => {
            apply_thread_read(tx, op, decode(&op.payload)?, &PageReads::default())
        }
        _ => Err(SyncError::UnsupportedOperation),
    }
}

fn park_chat_coordinate(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    dependency_kind: &'static str,
    dependency_id: &str,
) -> Result<(), SyncError> {
    tx.execute(
        "INSERT OR IGNORE INTO chat_pending_replication \
         (workspace_id,origin_id,origin_seq,dependency_kind,dependency_id,relay_seq) \
         VALUES (?1,?2,?3,?4,?5,?6)",
        params![
            op.workspace_id,
            op.origin_id,
            op.origin_seq,
            dependency_kind,
            dependency_id,
            op.relay_seq
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

fn apply_channel(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    payload: ChannelCreate,
) -> Result<(), SyncError> {
    let channel_id = normalize_replicated_chat_id(&payload.channel_id, "channel id is invalid")
        .map_err(|error| map_chat_rule(error, "chat channel id is invalid"))?;
    if channel_id != payload.channel_id
        || channel_id == GENERAL_CHANNEL_WIRE_ID
        || agent_id_for_channel_wire_id(&channel_id).is_some()
        || (is_well_known_channel_id(&channel_id)
            && payload
                .wire_id
                .as_deref()
                .and_then(well_known_channel_id)
                .as_deref()
                != Some(channel_id.as_str()))
    {
        return Err(SyncError::InvalidInput {
            reason: "chat channel id is invalid",
        });
    }
    let name = normalize_channel_name(&payload.name)
        .map_err(|error| map_chat_rule(error, "chat channel name is invalid"))?;
    if !is_replicated_channel_slug(&payload.slug) {
        return Err(SyncError::InvalidInput {
            reason: "chat channel slug is invalid",
        });
    }
    let requested_slug = channel_slug_for_name(&name);
    if requested_slug.is_empty() {
        return Err(SyncError::InvalidInput {
            reason: "chat channel name has no usable slug",
        });
    }
    if !matches!(payload.kind.as_str(), "channel" | "dm" | "agent") {
        return Err(SyncError::InvalidInput {
            reason: "chat channel kind is invalid",
        });
    }
    let kind = match payload.kind.as_str() {
        "channel" => ChatChannelKind::Channel,
        "dm" => ChatChannelKind::Dm,
        _ => ChatChannelKind::Agent,
    };
    let channel_type = match payload.channel_type.as_deref() {
        None => ChatChannelType::default(),
        Some(raw) => ChatChannelType::parse(raw).ok_or(SyncError::InvalidInput {
            reason: "chat channel type is invalid",
        })?,
    };
    let group = normalize_channel_group(
        ChannelGroup {
            channel_type,
            purpose: payload.purpose.clone().unwrap_or_default(),
            folder_path: payload.folder_path.clone(),
        },
        kind,
    )
    .map_err(|error| map_chat_rule(error, "chat channel group is invalid"))?;
    if !is_replicated_timestamp(payload.created_at_ms) {
        return Err(SyncError::InvalidInput {
            reason: "chat channel timestamp is invalid",
        });
    }
    // An agent's chat is named by its wire id. The default agent's chat keeps
    // its fixed name and slug; another agent's chat has its own reserved slug.
    let agent_id = payload
        .wire_id
        .as_deref()
        .and_then(agent_id_for_channel_wire_id);
    // A personal agent's origin creates only that agent's own chat.
    if replicated_source_origin(&op.origin_id)
        .strip_prefix(PERSONAL_AGENT_ORIGIN_PREFIX)
        .is_some_and(|origin_agent| {
            !origin_agent.starts_with(PERSONAL_AGENT_ID_PREFIX)
                || payload.wire_id.as_deref() != Some(agent_channel_wire_id(origin_agent).as_str())
        })
    {
        return Err(SyncError::InvalidInput {
            reason: "personal agent origin creates only its own chat",
        });
    }
    let default_agent_slug = agent_channel_slug(DEFAULT_AGENT_ID);
    let reserved_violated = match agent_id {
        Some(agent_id) => {
            payload.kind != "agent"
                || payload.slug != agent_channel_slug(agent_id)
                || (agent_id == DEFAULT_AGENT_ID && name != AGENT_CHANNEL_NAME)
        }
        None => {
            payload.kind == "agent"
                || payload.slug == default_agent_slug
                || requested_slug == default_agent_slug
        }
    };
    if reserved_violated {
        return Err(SyncError::InvalidInput {
            reason: "reserved agent-channel invariant violated",
        });
    }
    let requested_slug = match agent_id {
        Some(agent_id) => agent_channel_slug(agent_id),
        // An older build's group may have a name only agent chats may now
        // use. It keeps the name and takes a slug no agent chat can have.
        None if is_agent_channel_slug(&requested_slug) => {
            channel_collision_slug(&requested_slug, &channel_id, 0)
        }
        None => requested_slug,
    };
    let wire_id = match payload.wire_id.as_deref() {
        Some(value) => {
            let normalized = normalize_replicated_chat_id(value, "channel wire id is invalid")
                .map_err(|error| map_chat_rule(error, "chat channel wire id is invalid"))?;
            if normalized != value {
                return Err(SyncError::InvalidInput {
                    reason: "chat channel wire id is invalid",
                });
            }
            normalized
        }
        None => channel_id.clone(),
    };
    let mapped: Option<String> = tx
        .query_row(
            "SELECT channel_id FROM chat_channel_wire_ids WHERE workspace_id = ?1 AND wire_id = ?2",
            params![op.workspace_id, wire_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    if let Some(channel_id) = mapped {
        let placeholder: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM chat_channel_placeholders WHERE workspace_id = ?1 AND channel_id = ?2)",
                params![op.workspace_id, channel_id],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
        if placeholder {
            let slug = match agent_id {
                Some(agent_id) => agent_chat_slug(tx, &op.workspace_id, agent_id)?,
                None => allocate_channel_slug(
                    tx,
                    &op.workspace_id,
                    &requested_slug,
                    &channel_id,
                    &wire_id,
                )?,
            };
            debug_assert!(is_replicated_channel_slug(&slug));
            tx.execute(
                "UPDATE chat_channels SET name = ?3, slug = ?4, kind = ?5, created_at_ms = ?6, updated_at_ms = ?6, \
                     type = ?7, purpose = ?8, folder_path = ?9 \
                 WHERE workspace_id = ?1 AND channel_id = ?2",
                params![
                    op.workspace_id,
                    channel_id,
                    name,
                    slug,
                    payload.kind,
                    payload.created_at_ms,
                    group.channel_type.as_str(),
                    group.purpose,
                    group.folder_path
                ],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "DELETE FROM chat_channel_placeholders WHERE workspace_id = ?1 AND channel_id = ?2",
                params![op.workspace_id, channel_id],
            )
            .map_err(SyncError::persist)?;
        }
        return Ok(());
    }
    let slug = match agent_id {
        Some(agent_id) => agent_chat_slug(tx, &op.workspace_id, agent_id)?,
        None => {
            allocate_channel_slug(tx, &op.workspace_id, &requested_slug, &channel_id, &wire_id)?
        }
    };
    debug_assert!(is_replicated_channel_slug(&slug));
    tx.execute(
        "INSERT OR IGNORE INTO chat_channels \
         (workspace_id, channel_id, name, slug, kind, created_at_ms, updated_at_ms, \
          type, purpose, folder_path, agent_id) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7, ?8, ?9, ?10)",
        params![
            op.workspace_id,
            channel_id,
            name,
            slug,
            payload.kind,
            payload.created_at_ms,
            group.channel_type.as_str(),
            group.purpose,
            group.folder_path,
            agent_id
        ],
    )
    .map_err(SyncError::persist)?;
    tx.execute(
        "INSERT OR IGNORE INTO chat_channel_wire_ids (workspace_id, wire_id, channel_id) VALUES (?1, ?2, ?3)",
        params![op.workspace_id, wire_id, channel_id],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

/// An agent's chat holds its agent's slug. Any other chat there moves off it,
/// as provisioning does.
fn agent_chat_slug(
    tx: &Transaction<'_>,
    workspace_id: &str,
    agent_id: &str,
) -> Result<String, SyncError> {
    let slug = agent_channel_slug(agent_id);
    free_agent_channel_slug(tx, workspace_id, agent_id, &slug)
        .map_err(|error| map_chat_rule(error, "chat channel slug is invalid"))?;
    Ok(slug)
}

fn allocate_channel_slug(
    tx: &Transaction<'_>,
    workspace_id: &str,
    requested: &str,
    channel_id: &str,
    allocation_identity: &str,
) -> Result<String, SyncError> {
    let base = channel_allocation_base(requested);
    // Slugs are local occupancy aliases, not replicated identity. Excluding the
    // materializing row lets it rename itself; no other channel is ever moved.
    if !channel_slug_is_occupied(tx, workspace_id, &base, channel_id)? {
        debug_assert!(is_replicated_channel_slug(&base));
        return Ok(base);
    }
    let mut attempt = 0;
    loop {
        let candidate = channel_collision_slug(&base, allocation_identity, attempt);
        if !channel_slug_is_occupied(tx, workspace_id, &candidate, channel_id)? {
            debug_assert!(is_replicated_channel_slug(&candidate));
            return Ok(candidate);
        }
        attempt = attempt.saturating_add(1);
    }
}

fn channel_slug_is_occupied(
    tx: &Transaction<'_>,
    workspace_id: &str,
    slug: &str,
    allocating_channel_id: &str,
) -> Result<bool, SyncError> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM chat_channels \
         WHERE workspace_id=?1 AND slug=?2 AND channel_id<>?3)",
        params![workspace_id, slug, allocating_channel_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

fn channel_allocation_base(name: &str) -> String {
    let slug = channel_slug_for_name(name);
    let base = if slug.is_empty() {
        format!(
            "channel-{}",
            dohc_engine_storage::hex_sha256(name.as_bytes())
        )
    } else {
        slug
    };
    let bounded = truncate_slug_base(&base, 200);
    debug_assert!(is_replicated_channel_slug(&bounded));
    bounded
}

/// The LOCAL object a thread create binds to, plus the path hint to display
/// beside it.
///
/// An op naming its file by object id is a replica's own op and its id is
/// already local. An op naming it by PATH crossed a share boundary
/// — in either direction, a recipient replaying the granter's thread or a
/// granter applying the recipient's — and the path is resolved here, against
/// this store's main version, because that is the only place the two replicas
/// agree.
///
/// A path this workspace does not track is refused, not stored. A thread bound
/// to no file would then read as a channel thread with no channel, and the
/// refusal is recorded through the caller's existing lane rather than left as
/// a silent skip.
fn linked_object_for_apply(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    payload: &ThreadCreate,
) -> Result<(Option<String>, Option<String>), SyncError> {
    let Some(path) = payload.linked_path.as_deref() else {
        return Ok((
            payload.linked_object_id.clone(),
            payload.linked_path_hint.clone(),
        ));
    };
    // The SECRET floor, applied where this op is applied. A `linkedPath` op
    // reaches a granter over the ordinary owner lane, with no share and no
    // grant in scope, so the relay's filter is the authority on what a share
    // covers and remains so. This is the one rule this surface can state on
    // its own: a secret path is never a file a thread may bind to, whoever
    // asked. `validate_addressable_plaintext_path` refuses `Ignored` and
    // accepts `Secret`, so it does not cover this.
    if crate::classify_share_path(path) != crate::PathClass::Tracked {
        return Err(SyncError::InvalidInput {
            reason: "chat thread linked path is not a tracked file",
        });
    }
    let object_id: Option<String> = tx
        .query_row(
            "SELECT object_id FROM path_aliases \
             WHERE workspace_id = ?1 AND path = ?2 \
               AND version_id = (SELECT main_version_id FROM versioned_workspaces \
                                 WHERE workspace_id = ?1)",
            params![op.workspace_id, path],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let object_id = object_id.ok_or(SyncError::InvalidInput {
        reason: "chat thread linked path names no file in this workspace",
    })?;
    // The hint is display-only and never authorization, so writing the path
    // just resolved is the honest value: it is the one this apply proved.
    Ok((Some(object_id), Some(path.to_owned())))
}

fn apply_thread(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    payload: ThreadCreate,
) -> Result<(), SyncError> {
    if !is_bounded_replicated_id(&payload.thread_id, 256)
        || payload.title.encode_utf16().count() > 200
        || (!payload.title.is_empty() && payload.title.trim_matches(is_js_trim_ws) != payload.title)
        || !is_replicated_timestamp(payload.created_at_ms)
        || payload
            .linked_object_id
            .as_deref()
            .is_some_and(|value| !is_bounded_replicated_id(value, 200))
        || payload
            .linked_at_ms
            .is_some_and(|value| !is_replicated_timestamp(value))
        || payload
            .channel_slug
            .as_deref()
            .is_some_and(|value| !is_replicated_channel_slug(value))
        || payload
            .channel_wire_id
            .as_deref()
            .is_some_and(|value| !is_bounded_replicated_id(value, 256))
    {
        return Err(SyncError::InvalidInput {
            reason: "chat thread payload is invalid",
        });
    }
    // Only the relay names a link post's new thread, so no device can take
    // one first and leave the link post on a thread of its own making.
    if payload.thread_id.starts_with(LINK_THREAD_ID_PREFIX)
        && !replicated_source_origin(&op.origin_id).starts_with(LINK_ORIGIN_PREFIX)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat thread id is reserved for link posts",
        });
    }
    // The same holds for a personal agent's new thread, and its origin makes
    // no other thread.
    if payload.thread_id.starts_with(PERSONAL_THREAD_ID_PREFIX)
        != replicated_source_origin(&op.origin_id).starts_with(PERSONAL_AGENT_ORIGIN_PREFIX)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat thread id is reserved for personal agent posts",
        });
    }
    let channel_shape = payload.channel_slug.is_some() || payload.channel_wire_id.is_some();
    // A file-linked thread names its file one way: by object id (a replica's
    // own op) or by path (an op that crossed a share boundary).
    // Carrying both is malformed — reading either half would let one op bind
    // one thread to two files.
    if payload.linked_object_id.is_some() && payload.linked_path.is_some() {
        return Err(SyncError::InvalidInput {
            reason: "chat thread names its linked file twice",
        });
    }
    let file_shape = payload.linked_object_id.is_some() || payload.linked_path.is_some();
    if channel_shape == file_shape {
        return Err(SyncError::InvalidInput {
            reason: "chat thread owner shape is invalid",
        });
    }
    if !file_shape && (payload.linked_path_hint.is_some() || payload.linked_at_ms.is_some()) {
        return Err(SyncError::InvalidInput {
            reason: "chat thread linked owner shape is invalid",
        });
    }
    if let Some(path) = payload.linked_path.as_deref()
        && !matches!(validate_addressable_plaintext_path(path), Ok(normalized) if normalized == path)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat thread linked path is invalid",
        });
    }
    // A file-linked thread must carry its linkedAtMs. The oracle accepts this
    // op (storing linked_at_ms NULL) but then its own reader throws corruptStore
    // (threadFromRow numberValue(null)) — a latent oracle bug that bricks the
    // read surface on both engines. We reject the malformed op at apply
    // (fail-closed), which is deliberately stricter than the oracle; honest
    // mint always pairs the fields, so only a corrupt/hostile op is refused.
    if file_shape && payload.linked_at_ms.is_none() {
        return Err(SyncError::InvalidInput {
            reason: "chat thread linked owner requires a linked timestamp",
        });
    }
    if let Some(path) = payload.linked_path_hint.as_deref()
        && !matches!(validate_addressable_plaintext_path(path), Ok(normalized) if normalized == path)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat thread linked path is invalid",
        });
    }
    // A joined Group keeps local read counts on every copy of the owner's
    // workspace, so the flag is kept even for a thread this copy already has.
    if payload.channel_joined {
        let Some(wire_id) = payload.channel_wire_id.as_deref() else {
            return Err(SyncError::InvalidInput {
                reason: "chat thread joined flag needs a channel",
            });
        };
        tx.execute(
            "INSERT OR IGNORE INTO chat_joined_channels (workspace_id, wire_id) VALUES (?1, ?2)",
            params![op.workspace_id, wire_id],
        )
        .map_err(SyncError::persist)?;
    }
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_threads WHERE workspace_id = ?1 AND thread_id = ?2)",
            params![op.workspace_id, payload.thread_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if exists {
        return Ok(());
    }
    let channel_id = if channel_shape {
        Some(resolve_or_create_placeholder(tx, op, &payload)?)
    } else {
        None
    };
    let (linked_object_id, linked_path_hint) = linked_object_for_apply(tx, op, &payload)?;
    let lane = match payload.lane.as_deref() {
        None => ChatThreadLane::default(),
        Some(raw) => ChatThreadLane::parse(raw).ok_or(SyncError::InvalidInput {
            reason: "chat thread lane is invalid",
        })?,
    };
    // A file-linked thread has no lane of its own; it is always a post. The
    // owner shape above already refuses a thread that names both a channel
    // and a file, so a chat lane needs a channel and nothing linked.
    if lane == ChatThreadLane::Chat && (channel_id.is_none() || linked_object_id.is_some()) {
        return Err(SyncError::InvalidInput {
            reason: "only a channel thread has a chat lane",
        });
    }
    tx.execute(
        "INSERT OR IGNORE INTO chat_threads \
         (workspace_id, thread_id, title, created_at_ms, updated_at_ms, linked_object_id, linked_path_hint, linked_at_ms, channel_id, lane) \
          VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?8, ?9)",
        params![op.workspace_id, payload.thread_id, payload.title, payload.created_at_ms, linked_object_id, linked_path_hint, payload.linked_at_ms, channel_id, lane.as_str()],
    )
    .map_err(SyncError::persist)?;
    upsert_chat_search_index_row(
        tx,
        &op.workspace_id,
        &payload.thread_id,
        CHAT_THREAD_HEADER_MESSAGE_ID,
        &chat_thread_display_title(&payload.title, None),
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

fn resolve_or_create_placeholder(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    payload: &ThreadCreate,
) -> Result<String, SyncError> {
    let agent_id = payload
        .channel_wire_id
        .as_deref()
        .and_then(agent_id_for_channel_wire_id);
    let default_agent_slug = agent_channel_slug(DEFAULT_AGENT_ID);
    if payload
        .channel_slug
        .as_deref()
        .is_some_and(|slug| match agent_id {
            Some(agent_id) => slug != agent_channel_slug(agent_id),
            None => slug == default_agent_slug,
        })
    {
        return Err(SyncError::InvalidInput {
            reason: "reserved agent-channel invariant violated",
        });
    }

    let mapped_channel_id = if let Some(wire_id) = payload.channel_wire_id.as_deref() {
        tx.query_row(
            "SELECT m.channel_id FROM chat_channel_wire_ids m \
             JOIN chat_channels c ON c.workspace_id = m.workspace_id AND c.channel_id = m.channel_id \
             WHERE m.workspace_id = ?1 AND m.wire_id = ?2",
            params![op.workspace_id, wire_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
    } else {
        None
    };
    if let Some(channel_id) = mapped_channel_id {
        // An agent's wire id that maps to another chat refuses the thread, so
        // sync goes on past it.
        if let Some(agent_id) = agent_id {
            let mapped: Option<(String, Option<String>)> = tx
                .query_row(
                    "SELECT kind, agent_id FROM chat_channels \
                     WHERE workspace_id = ?1 AND channel_id = ?2",
                    params![op.workspace_id, channel_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(SyncError::corrupt)?;
            if !matches!(
                mapped,
                Some((ref kind, Some(ref mapped_agent)))
                    if kind == "agent" && mapped_agent == agent_id
            ) {
                return Err(SyncError::InvalidInput {
                    reason: "agent chat wire id names another chat",
                });
            }
        }
        return Ok(channel_id);
    }

    if payload.channel_wire_id.is_none()
        && let Some(channel_slug) = payload.channel_slug.as_deref()
        && let Some(channel_id) = tx
            .query_row(
                "SELECT channel_id FROM chat_channels WHERE workspace_id = ?1 AND slug = ?2",
                params![op.workspace_id, channel_slug],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(SyncError::corrupt)?
    {
        return Ok(channel_id);
    }

    if let (Some(agent_id), Some(wire_id)) = (agent_id, payload.channel_wire_id.as_deref())
        && let Some((channel_id, kind)) = tx
            .query_row(
                "SELECT channel_id, kind FROM chat_channels \
                 WHERE workspace_id = ?1 AND agent_id = ?2",
                params![op.workspace_id, agent_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(SyncError::corrupt)?
    {
        if kind != "agent" {
            return Err(local_corruption("reserved agent-channel owner is corrupt"));
        }
        tx.execute(
            "INSERT OR IGNORE INTO chat_channel_wire_ids \
             (workspace_id, wire_id, channel_id) VALUES (?1, ?2, ?3)",
            params![op.workspace_id, wire_id, channel_id],
        )
        .map_err(SyncError::persist)?;
        return Ok(channel_id);
    }

    let identity = payload
        .channel_wire_id
        .as_deref()
        .or(payload.channel_slug.as_deref())
        .ok_or(SyncError::InvalidInput {
            reason: "channel thread lacks an identity",
        })?;
    let channel_id = payload
        .channel_wire_id
        .as_deref()
        .and_then(well_known_channel_id)
        .unwrap_or_else(|| format!("placeholder:{}:{}", op.origin_id, identity));
    let requested_slug = payload.channel_slug.as_deref().unwrap_or(identity);
    let placeholder_name = channel_allocation_base(requested_slug);
    let allocation_identity = payload.channel_wire_id.as_deref().unwrap_or(&channel_id);
    let (slug, name, kind) = match agent_id {
        // Only the default agent's chat can hold its slug, so it is free.
        Some(DEFAULT_AGENT_ID) => (default_agent_slug, AGENT_CHANNEL_NAME.to_owned(), "agent"),
        Some(agent_id) => (
            agent_chat_slug(tx, &op.workspace_id, agent_id)?,
            agent_id.to_owned(),
            "agent",
        ),
        // A group keeps its name and takes a slug no agent chat can have, as
        // its create does.
        None if is_agent_channel_slug(&placeholder_name) => (
            allocate_channel_slug(
                tx,
                &op.workspace_id,
                &channel_collision_slug(&placeholder_name, allocation_identity, 0),
                &channel_id,
                allocation_identity,
            )?,
            placeholder_name,
            "channel",
        ),
        None => (
            allocate_channel_slug(
                tx,
                &op.workspace_id,
                &placeholder_name,
                &channel_id,
                allocation_identity,
            )?,
            placeholder_name,
            "channel",
        ),
    };
    debug_assert!(is_replicated_channel_slug(&slug));
    tx.execute(
        "INSERT OR IGNORE INTO chat_channels \
         (workspace_id, channel_id, name, slug, kind, created_at_ms, updated_at_ms, agent_id) \
          VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6, ?7)",
        params![
            op.workspace_id,
            channel_id,
            name,
            slug,
            kind,
            payload.created_at_ms,
            agent_id
        ],
    )
    .map_err(SyncError::persist)?;
    if let Some(wire_id) = payload.channel_wire_id.as_deref() {
        tx.execute(
            "INSERT OR IGNORE INTO chat_channel_wire_ids \
             (workspace_id, wire_id, channel_id) VALUES (?1, ?2, ?3)",
            params![op.workspace_id, wire_id, channel_id],
        )
        .map_err(SyncError::persist)?;
        tx.execute(
            "INSERT OR IGNORE INTO chat_channel_placeholders \
             (workspace_id, channel_id, wire_id) VALUES (?1, ?2, ?3)",
            params![op.workspace_id, channel_id, wire_id],
        )
        .map_err(SyncError::persist)?;
    }
    Ok(channel_id)
}

/// A message record's values as they are stored.
struct CheckedMessage {
    author_reported: Option<dohc_engine_domain::ChatReportedAgent>,
    work: Option<dohc_engine_domain::ChatWorkReport>,
    owner_name: Option<String>,
    author_display_name: String,
    author_user_id: Option<String>,
    body: String,
    relay_author: ReplicatedMessageAuthor,
}

/// Check what a message record says, apart from what this copy holds.
fn check_message(origin_id: &str, payload: &MessageAppend) -> Result<CheckedMessage, SyncError> {
    if dohc_engine_domain::chats::validate_message_id(&payload.message_id).is_err()
        || payload.message_id == CHAT_THREAD_HEADER_MESSAGE_ID
        || payload.thread_id.is_empty()
        // Another computer's automation posts as an automation, without its local provenance.
        || !matches!(payload.author_kind.as_str(), "human" | "agent" | "automation" | "link")
        || payload
            .parent_message_id
            .as_ref()
            .is_some_and(String::is_empty)
        || payload
            .origin
            .as_deref()
            .is_some_and(|origin| origin != "cli" && origin != "app")
        || !is_persisted_safe_integer(payload.created_at_ms)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat message payload is invalid",
        });
    }
    // An automation's message, or an agent's written during a run an
    // automation started, carries its chain depth; a person's never does.
    if payload.chain_depth.is_some_and(|depth| {
        !matches!(payload.author_kind.as_str(), "automation" | "agent")
            || !(1..=dohc_engine_domain::collections::MAX_CHANGE_ATTRIBUTION_DEPTH).contains(&depth)
    }) {
        return Err(SyncError::InvalidInput {
            reason: "chat message chain depth is invalid",
        });
    }
    if payload
        .author_agent_id
        .as_deref()
        .is_some_and(|agent_id| payload.author_kind != "agent" || !is_agent_id(agent_id))
    {
        return Err(SyncError::InvalidInput {
            reason: "chat message agent id is invalid",
        });
    }
    let author_reported = normalize_reported_agent(
        payload.author_kind == "agent",
        payload.author_reported.as_ref(),
    )
    .map_err(|_| SyncError::InvalidInput {
        reason: "chat message reported agent is invalid",
    })?;
    let work = normalize_work_report(payload.author_kind == "agent", payload.work.as_ref())
        .map_err(|_| SyncError::InvalidInput {
            reason: "chat message work report is invalid",
        })?;
    let owner_name = normalize_agent_owner_name(
        payload.author_kind != "human",
        payload.author_owner_display_name.as_deref(),
    )
    .map_err(|_| SyncError::InvalidInput {
        reason: "chat message owner display name is invalid",
    })?;
    let author_display_name = normalize_display_name(&payload.author_display_name)
        .map_err(|error| map_chat_rule(error, "chat message display name is invalid"))?;
    let author_user_id = normalize_author_user_id(payload.author_user_id.as_deref())
        .map_err(|error| map_chat_rule(error, "chat message author id is invalid"))?;
    if author_user_id != payload.author_user_id {
        return Err(SyncError::InvalidInput {
            reason: "chat message author id is invalid",
        });
    }
    let body = normalize_body(&payload.body)
        .map_err(|error| map_chat_rule(error, "chat message body is invalid"))?;
    let relay_author = validate_replicated_link_author(
        origin_id,
        &payload.message_id,
        &payload.author_kind,
        payload.link_grant_id.as_deref(),
        payload.link_principal_id.as_deref(),
        payload.agent_connection_id.as_deref(),
        author_user_id.as_deref(),
        payload.author_agent_id.as_deref(),
        owner_name.is_some(),
        payload.origin.is_some()
            || payload.chain_depth.is_some()
            || author_reported.is_some()
            || work.is_some(),
        &body,
    )
    .map_err(|error| map_chat_rule(error, "chat message link author is invalid"))?;
    Ok(CheckedMessage {
        author_reported,
        work,
        owner_name,
        author_display_name,
        author_user_id,
        body,
        relay_author,
    })
}

/// Whether a record carries a message, live or deleted, that this build takes
/// as far as the record itself says.
pub(crate) fn carries_a_message(op: &ReplicationEnvelope) -> bool {
    match op.op_kind.as_str() {
        "chat.message.append" => decode::<MessageAppend>(&op.payload)
            .is_ok_and(|payload| check_message(&op.origin_id, &payload).is_ok()),
        "chat.message.tombstone" => decode::<MessageTombstone>(&op.payload).is_ok_and(|payload| {
            dohc_engine_domain::chats::validate_message_id(&payload.message_id).is_ok()
                && check_tombstone(&payload).is_ok()
        }),
        _ => false,
    }
}

/// Store one replicated message. A new message on this computer is claimed by
/// the Group automations watching its thread's Group, in this transaction.
fn apply_message(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    payload: MessageAppend,
    page: &PageReads,
) -> Result<Vec<AutomationClaim>, SyncError> {
    let CheckedMessage {
        author_reported,
        work,
        owner_name,
        author_display_name,
        author_user_id,
        body,
        relay_author,
    } = check_message(&op.origin_id, &payload)?;
    let (link_author, personal_connection) = match &relay_author {
        ReplicatedMessageAuthor::Device => (None, None),
        ReplicatedMessageAuthor::Link(link) => (Some(link), None),
        ReplicatedMessageAuthor::PersonalAgent { connection_id, .. } => (None, Some(connection_id)),
    };
    let thread_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_threads WHERE workspace_id = ?1 AND thread_id = ?2)",
            params![op.workspace_id, payload.thread_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !thread_exists {
        return park_chat_coordinate(tx, op, "message-thread", &payload.thread_id)
            .map(|()| Vec::new());
    }
    // A personal agent posts only where the relay lets it, never in a
    // person's DM or another agent's chat. Until the create of the thread's
    // chat arrives, the post waits for it.
    if let ReplicatedMessageAuthor::PersonalAgent { agent_id, .. } = &relay_author {
        match personal_agent_may_post_in(tx, &op.workspace_id, &payload.thread_id, agent_id)
            .map_err(SyncError::corrupt)?
        {
            Some(true) => {}
            Some(false) => {
                return Err(SyncError::InvalidInput {
                    reason: "personal agent post is in a chat it can't post in",
                });
            }
            None => {
                return park_chat_coordinate(tx, op, "message-thread", &payload.thread_id)
                    .map(|()| Vec::new());
            }
        }
    }
    // The relay deleted it before this append applied: it goes in deleted.
    if let Some((thread_id, deleted_at_ms)) =
        deleted_message(tx, &op.workspace_id, &payload.message_id)
            .map_err(|error| map_chat_rule(error, "chat message delete is invalid"))?
    {
        if thread_id != payload.thread_id {
            return Err(SyncError::InvalidInput {
                reason: "a message delete names another thread",
            });
        }
        insert_deleted_message(
            tx,
            &op.workspace_id,
            &DeletedMessageLine {
                thread_id: &payload.thread_id,
                message_id: &payload.message_id,
                author_kind: &payload.author_kind,
                author_display_name: &author_display_name,
                author_user_id: author_user_id.as_deref(),
                author_owner_display_name: owner_name.as_deref(),
                author_agent_id: payload.author_agent_id.as_deref(),
                parent_message_id: payload.parent_message_id.as_deref(),
                created_at_ms: payload.created_at_ms,
                deleted_at_ms,
            },
        )
        .map_err(|error| map_chat_rule(error, "deleted chat message is invalid"))?;
        return Ok(Vec::new());
    }
    let previous: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(message_order), -1) FROM chat_messages WHERE workspace_id = ?1 AND thread_id = ?2",
            params![op.workspace_id, payload.thread_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    let order = previous
        .checked_add(1)
        .ok_or(SyncError::CoordinateDiverged)?;
    let parent_exists = if let Some(parent) = &payload.parent_message_id {
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE workspace_id = ?1 AND thread_id = ?2 AND message_id = ?3)",
            params![op.workspace_id, payload.thread_id, parent],
            |row| row.get::<_, bool>(0),
        )
        .map_err(SyncError::corrupt)?
    } else {
        false
    };
    let stored_parent = if parent_exists {
        payload.parent_message_id.as_deref()
    } else {
        None
    };
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO chat_messages \
         (workspace_id, thread_id, message_order, message_id, author_kind, author_display_name, author_user_id, parent_message_id, origin, body, created_at_ms, author_owner_display_name, link_grant_id, link_principal_id, author_agent_id, author_reported, agent_connection_id, personal_agent_connection_id, work, relay_seq) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
        params![op.workspace_id, payload.thread_id, order, payload.message_id, payload.author_kind, author_display_name, author_user_id, stored_parent, payload.origin, body, payload.created_at_ms, owner_name,
            link_author.map(|link| &link.grant_id), link_author.map(|link| &link.principal_id), payload.author_agent_id,
            author_reported.as_ref().map(|reported| serde_json::to_string(reported).expect("a reported agent serializes")),
            link_author.and_then(|link| link.agent_connection_id.as_ref()), personal_connection,
            work_report_json(work.as_ref()), op.relay_seq],
    )
    .map_err(SyncError::persist)?;
    if inserted == 0 {
        return Ok(Vec::new());
    }
    for handle in parse_mention_handles(&body) {
        tx.execute(
            "INSERT OR IGNORE INTO chat_mentions \
             (workspace_id, thread_id, message_id, handle, author_kind, created_at_ms) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                op.workspace_id,
                payload.thread_id,
                payload.message_id,
                handle,
                payload.author_kind,
                payload.created_at_ms
            ],
        )
        .map_err(SyncError::persist)?;
    }
    if let Some(parent) = payload
        .parent_message_id
        .as_deref()
        .filter(|_| !parent_exists)
        && parent != payload.message_id
    {
        tx.execute(
            "INSERT OR IGNORE INTO chat_pending_message_parents \
             (workspace_id, child_message_id, thread_id, parent_message_id) VALUES (?1, ?2, ?3, ?4)",
            params![op.workspace_id, payload.message_id, payload.thread_id, parent],
        )
        .map_err(SyncError::persist)?;
    }
    tx.execute(
        "UPDATE chat_messages SET parent_message_id = ?3 WHERE workspace_id = ?1 AND thread_id = ?2 \
         AND message_id IN (SELECT child_message_id FROM chat_pending_message_parents \
             WHERE workspace_id = ?1 AND thread_id = ?2 AND parent_message_id = ?3)",
        params![op.workspace_id, payload.thread_id, payload.message_id],
    )
    .map_err(SyncError::persist)?;
    tx.execute(
        "DELETE FROM chat_pending_message_parents WHERE workspace_id = ?1 AND thread_id = ?2 AND parent_message_id = ?3",
        params![op.workspace_id, payload.thread_id, payload.message_id],
    )
    .map_err(SyncError::persist)?;
    tx.execute(
        "UPDATE chat_threads SET updated_at_ms = MAX(updated_at_ms, ?3) WHERE workspace_id = ?1 AND thread_id = ?2",
        params![op.workspace_id, payload.thread_id, payload.created_at_ms],
    )
    .map_err(SyncError::persist)?;
    mark_live_bookmarks_pending(
        tx,
        &op.workspace_id,
        &payload.thread_id,
        payload.created_at_ms,
    )?;
    index_replicated_chat_message_search_rows(
        tx,
        &op.workspace_id,
        &payload.thread_id,
        &payload.message_id,
        &author_display_name,
        &payload.author_kind,
        &body,
    )
    .map_err(|error| map_chat_rule(error, "replicated chat search index maintenance failed"))?;
    bump_chat_conversation_revision(tx, &op.workspace_id, &payload.thread_id)
        .map_err(|error| map_chat_rule(error, "chat conversation revision update failed"))?;
    record_late_message(
        tx,
        &ArrivedMessage {
            workspace_id: &op.workspace_id,
            thread_id: &payload.thread_id,
            message_id: &payload.message_id,
            created_at_ms: payload.created_at_ms,
            author_kind: &payload.author_kind,
            author_user_id: author_user_id.as_deref(),
            written_here: false,
        },
        page,
    )
    .map_err(|error| map_chat_rule(error, "late chat message could not be stored"))?;
    read_own_replicated_message(
        tx,
        &op.workspace_id,
        &payload.thread_id,
        &payload.author_kind,
        author_user_id.as_deref(),
        order,
        payload.created_at_ms,
    )
    .map_err(|error| map_chat_rule(error, "chat read state update failed"))?;
    claim_group_message_in_tx(
        tx,
        &op.workspace_id,
        &AutomationGroupMessage {
            message_id: &payload.message_id,
            thread_id: &payload.thread_id,
            parent_message_id: payload.parent_message_id.as_deref(),
            author_kind: &payload.author_kind,
            author_display_name: &author_display_name,
            author_owner_display_name: owner_name.as_deref(),
            author_user_id: author_user_id.as_deref(),
            body: &body,
            created_at_ms: payload.created_at_ms,
            automation_id: None,
            chain_depth: payload.chain_depth,
        },
    )
    .map_err(|error| map_chat_rule(error, "Group automation claim failed"))
}

/// A tombstone's author as it is stored.
struct CheckedTombstone {
    owner_name: Option<String>,
    author_display_name: String,
    author_user_id: Option<String>,
}

/// Check what a tombstone says, apart from what this copy holds.
fn check_tombstone(payload: &MessageTombstone) -> Result<CheckedTombstone, SyncError> {
    let invalid = || SyncError::InvalidInput {
        reason: "chat message tombstone is invalid",
    };
    if payload.message_id.is_empty()
        || payload.message_id == CHAT_THREAD_HEADER_MESSAGE_ID
        || payload.thread_id.is_empty()
        || !matches!(
            payload.author_kind.as_str(),
            "human" | "agent" | "automation" | "link"
        )
        || payload
            .parent_message_id
            .as_ref()
            .is_some_and(String::is_empty)
        || !is_persisted_safe_integer(payload.created_at_ms)
        || !is_persisted_safe_integer(payload.deleted_at_ms)
    {
        return Err(invalid());
    }
    let owner_name = normalize_agent_owner_name(
        payload.author_kind != "human",
        payload.author_owner_display_name.as_deref(),
    )
    .map_err(|_| invalid())?;
    let author_display_name =
        normalize_display_name(&payload.author_display_name).map_err(|_| invalid())?;
    let author_user_id =
        normalize_author_user_id(payload.author_user_id.as_deref()).map_err(|_| invalid())?;
    if author_user_id != payload.author_user_id
        || (payload.author_kind == "link" && (author_user_id.is_some() || owner_name.is_some()))
    {
        return Err(invalid());
    }
    Ok(CheckedTombstone {
        owner_name,
        author_display_name,
        author_user_id,
    })
}

/// Stores a message the relay deleted as its line, or clears the stored
/// message. A fresh copy pulls the tombstone in place of the append; the
/// journal that wrote the append gets it as a redelivery.
fn record_tombstone_in_tx(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    payload: MessageTombstone,
    redelivered_append: bool,
) -> Result<(), SyncError> {
    let CheckedTombstone {
        owner_name,
        author_display_name,
        author_user_id,
    } = check_tombstone(&payload)?;
    let fits_cursor = dohc_engine_domain::chats::validate_message_id(&payload.message_id).is_ok();
    // A rewind can deliver the deletion of a stored legacy message at
    // a new local coordinate. It may erase only in the matching thread.
    if !fits_cursor
        && !redelivered_append
        && !matches!(
            resolve_thread_message(
                tx,
                &op.workspace_id,
                &payload.thread_id,
                &payload.message_id
            )
            .map_err(|error| map_chat_rule(error, "chat message tombstone is invalid"))?,
            ThreadMessageResolution::Present
        )
    {
        return Err(SyncError::InvalidInput {
            reason: "chat message tombstone is invalid",
        });
    }
    if !record_message_delete(
        tx,
        &op.workspace_id,
        &payload.thread_id,
        &payload.message_id,
        payload.deleted_at_ms,
    )
    .map_err(|error| map_chat_rule(error, "chat message tombstone is invalid"))?
    {
        return Err(SyncError::InvalidInput {
            reason: "a message delete names another thread",
        });
    }
    // Never insert a new line that cannot be a feed cursor.
    if !fits_cursor {
        return erase_stored(
            tx,
            &op.workspace_id,
            &payload.thread_id,
            &payload.message_id,
            payload.deleted_at_ms,
        );
    }
    let thread_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_threads WHERE workspace_id = ?1 AND thread_id = ?2)",
            params![op.workspace_id, payload.thread_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !thread_exists {
        return park_chat_coordinate(tx, op, "message-thread", &payload.thread_id);
    }
    insert_deleted_message(
        tx,
        &op.workspace_id,
        &DeletedMessageLine {
            thread_id: &payload.thread_id,
            message_id: &payload.message_id,
            author_kind: &payload.author_kind,
            author_display_name: &author_display_name,
            author_user_id: author_user_id.as_deref(),
            author_owner_display_name: owner_name.as_deref(),
            author_agent_id: None,
            parent_message_id: payload.parent_message_id.as_deref(),
            created_at_ms: payload.created_at_ms,
            deleted_at_ms: payload.deleted_at_ms,
        },
    )
    .map_err(|error| map_chat_rule(error, "chat message tombstone is invalid"))?;
    erase_stored(
        tx,
        &op.workspace_id,
        &payload.thread_id,
        &payload.message_id,
        payload.deleted_at_ms,
    )
}

/// The relay's delete. It clears the message if this copy holds it, and is
/// kept so an append that applies later goes in deleted.
fn apply_message_delete(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    payload: MessageDelete,
) -> Result<(), SyncError> {
    if !replicated_source_origin(&op.origin_id).starts_with(MESSAGE_DELETE_ORIGIN_PREFIX) {
        return Err(SyncError::InvalidInput {
            reason: "only the relay deletes a message",
        });
    }
    if payload.message_id.is_empty()
        || payload.message_id == CHAT_THREAD_HEADER_MESSAGE_ID
        || payload.thread_id.is_empty()
        || !is_persisted_safe_integer(payload.deleted_at_ms)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat message delete is invalid",
        });
    }
    if !record_message_delete(
        tx,
        &op.workspace_id,
        &payload.thread_id,
        &payload.message_id,
        payload.deleted_at_ms,
    )
    .map_err(|error| map_chat_rule(error, "chat message delete is invalid"))?
    {
        return Err(SyncError::InvalidInput {
            reason: "a message delete names another thread",
        });
    }
    erase_stored(
        tx,
        &op.workspace_id,
        &payload.thread_id,
        &payload.message_id,
        payload.deleted_at_ms,
    )
}

fn erase_stored(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    message_id: &str,
    deleted_at_ms: i64,
) -> Result<(), SyncError> {
    if erase_deleted_message(tx, workspace_id, thread_id, message_id, deleted_at_ms)
        .map_err(|error| map_chat_rule(error, "chat message delete is invalid"))?
    {
        Ok(())
    } else {
        Err(SyncError::InvalidInput {
            reason: "a message delete names another thread",
        })
    }
}

fn apply_decision(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    p: DecisionSet,
) -> Result<(), SyncError> {
    if p.thread_id.is_empty()
        || p.message_id.is_empty()
        || !matches!(p.state.as_str(), "open" | "resolved")
        || !is_persisted_safe_integer(p.at_ms)
        || p.resolved_by_message_id
            .as_ref()
            .is_some_and(String::is_empty)
        || (p.state == "open" && p.resolved_by_message_id.is_some())
    {
        return Err(SyncError::InvalidInput {
            reason: "chat decision payload is invalid",
        });
    }
    let options = normalize_poll_options(p.options.as_deref().unwrap_or(&[]))
        .map_err(|error| map_chat_rule(error, "chat decision options are invalid"))?;
    let option_details =
        normalize_poll_option_details(&options, p.option_details.as_deref().unwrap_or(&[]))
            .map_err(|error| map_chat_rule(error, "chat decision options are invalid"))?;
    let chosen_option = match p.chosen_option.as_deref() {
        None => None,
        Some(chosen) => {
            if p.state != "resolved" || !options.iter().any(|option| option == chosen) {
                return Err(SyncError::InvalidInput {
                    reason: "chat decision choice is invalid",
                });
            }
            Some(chosen.to_owned())
        }
    };
    // A deleted message keeps no poll, whether its delete or its tombstone
    // came first.
    let tombstoned: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_messages \
             WHERE workspace_id=?1 AND message_id=?2 AND deleted_at_ms IS NOT NULL)",
            params![op.workspace_id, p.message_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if tombstoned
        || deleted_message(tx, &op.workspace_id, &p.message_id)
            .map_err(|error| map_chat_rule(error, "chat decision target is invalid"))?
            .is_some()
    {
        return Ok(());
    }
    let options_json = encode_poll_options(&options);
    let option_details_json = encode_poll_option_details(&option_details);
    let prior_thread_id = tx
        .query_row(
            "SELECT thread_id FROM chat_decisions WHERE workspace_id=?1 AND message_id=?2",
            params![op.workspace_id, p.message_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let updated = tx.execute(
        "INSERT INTO chat_decisions \
         (workspace_id, thread_id, message_id, state, resolved_by_message_id, at_ms, origin_id, origin_seq, \
          options_json, chosen_option, option_details_json) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11) \
         ON CONFLICT(workspace_id, message_id) DO UPDATE SET \
           thread_id=excluded.thread_id, state=excluded.state, resolved_by_message_id=excluded.resolved_by_message_id, \
           at_ms=excluded.at_ms, origin_id=excluded.origin_id, origin_seq=excluded.origin_seq, \
           options_json=excluded.options_json, chosen_option=excluded.chosen_option, \
           option_details_json=CASE WHEN excluded.options_json IS options_json \
             THEN COALESCE(excluded.option_details_json, option_details_json) \
             ELSE excluded.option_details_json END \
         WHERE (excluded.at_ms, excluded.state='resolved', excluded.origin_id, excluded.origin_seq) > \
               (at_ms, state='resolved', origin_id, origin_seq)",
        params![op.workspace_id, p.thread_id, p.message_id, p.state, p.resolved_by_message_id, p.at_ms, op.origin_id, op.origin_seq, options_json, chosen_option, option_details_json],
    )
    .map_err(SyncError::persist)?;
    let filled = match option_details_json {
        Some(details) => tx
            .execute(
                "UPDATE chat_decisions SET option_details_json=?3 \
                 WHERE workspace_id=?1 AND message_id=?2 \
                   AND option_details_json IS NULL AND options_json IS ?4",
                params![op.workspace_id, p.message_id, details, options_json],
            )
            .map_err(SyncError::persist)?,
        None => 0,
    };
    if updated > 0 || filled > 0 {
        if let Some(prior_thread_id) = prior_thread_id
            && prior_thread_id != p.thread_id
        {
            bump_chat_conversation_revision(tx, &op.workspace_id, &prior_thread_id).map_err(
                |error| map_chat_rule(error, "chat conversation revision update failed"),
            )?;
        }
        bump_chat_conversation_revision(tx, &op.workspace_id, &p.thread_id)
            .map_err(|error| map_chat_rule(error, "chat conversation revision update failed"))?;
    }
    Ok(())
}

fn apply_reaction(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    p: ReactionSet,
) -> Result<(), SyncError> {
    if p.reaction_id.is_empty()
        || p.message_id.is_empty()
        || p.thread_id.is_empty()
        || p.emoji.is_empty()
        || p.author_id.is_empty()
        || !is_reaction_emoji_verbatim(&p.emoji)
        || !matches!(p.author_kind.as_str(), "human" | "agent")
        || !matches!(p.state.as_str(), "added" | "removed")
        || !is_persisted_safe_integer(p.at_ms)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat reaction payload is invalid",
        });
    }
    let author_id = normalize_reaction_author_id(&p.author_id)
        .map_err(|error| map_chat_rule(error, "chat reaction author id is invalid"))?;
    if author_id != p.author_id {
        return Err(SyncError::InvalidInput {
            reason: "chat reaction author id is invalid",
        });
    }
    let author_kind = if p.author_kind == "agent" {
        ChatActorKind::Agent
    } else {
        ChatActorKind::Human
    };
    let author_agent_id = normalize_reaction_agent_id(author_kind, p.author_agent_id.as_deref())
        .map_err(|error| map_chat_rule(error, "chat reaction agent is invalid"))?;
    let author_display_name = normalize_display_name(&p.author_display_name)
        .map_err(|error| map_chat_rule(error, "chat reaction display name is invalid"))?;
    let prior_thread_id = tx
        .query_row(
            "SELECT thread_id FROM chat_reactions \
             WHERE workspace_id=?1 AND message_id=?2 AND emoji=?3 AND author_id=?4 \
               AND author_kind=?5 AND author_agent_id=?6",
            params![
                op.workspace_id,
                p.message_id,
                p.emoji,
                author_id,
                p.author_kind,
                author_agent_id
            ],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let updated = tx.execute(
        "INSERT INTO chat_reactions \
         (workspace_id,reaction_id,thread_id,message_id,emoji,author_id,author_kind,author_agent_id,author_display_name,state,at_ms,origin_id,origin_seq) \
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13) \
         ON CONFLICT(workspace_id,message_id,emoji,author_id,author_kind,author_agent_id) DO UPDATE SET \
           reaction_id=excluded.reaction_id,thread_id=excluded.thread_id,
           author_display_name=excluded.author_display_name,state=excluded.state,at_ms=excluded.at_ms,
           origin_id=excluded.origin_id,origin_seq=excluded.origin_seq \
         WHERE (excluded.at_ms, excluded.state, excluded.origin_id, excluded.origin_seq) > \
               (at_ms, state, origin_id, origin_seq)",
        params![op.workspace_id,p.reaction_id,p.thread_id,p.message_id,p.emoji,author_id,p.author_kind,author_agent_id,author_display_name,p.state,p.at_ms,op.origin_id,op.origin_seq],
    )
    .map_err(SyncError::persist)?;
    if updated > 0 {
        if let Some(prior_thread_id) = prior_thread_id
            && prior_thread_id != p.thread_id
        {
            bump_chat_conversation_revision(tx, &op.workspace_id, &prior_thread_id).map_err(
                |error| map_chat_rule(error, "chat conversation revision update failed"),
            )?;
        }
        bump_chat_conversation_revision(tx, &op.workspace_id, &p.thread_id)
            .map_err(|error| map_chat_rule(error, "chat conversation revision update failed"))?;
    }
    Ok(())
}

fn apply_follow(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    p: FollowSet,
) -> Result<(), SyncError> {
    let target_kind = match p.target_kind.as_str() {
        "person" => FollowTargetKind::Person,
        "agent" => FollowTargetKind::Agent,
        "channel" => FollowTargetKind::Channel,
        "thread" => FollowTargetKind::Thread,
        _ => {
            return Err(SyncError::InvalidInput {
                reason: "chat follow payload is invalid",
            });
        }
    };
    if !matches!(p.state.as_str(), "following" | "unfollowed")
        || !is_persisted_safe_integer(p.at_ms)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat follow payload is invalid",
        });
    }
    let owner_user_id = normalize_feed_identity(&p.owner_user_id, "Feed owner")
        .map_err(|error| map_chat_rule(error, "chat follow owner is invalid"))?;
    let target_id = normalize_feed_identity(&p.target_id, "Follow target")
        .map_err(|error| map_chat_rule(error, "chat follow target is invalid"))?;
    if owner_user_id != p.owner_user_id || target_id != p.target_id {
        return Err(SyncError::InvalidInput {
            reason: "chat follow identity is invalid",
        });
    }
    match resolve_follow_target(tx, &op.workspace_id, target_kind, &target_id)
        .map_err(|error| map_chat_rule(error, "chat follow target is not followable"))?
    {
        FollowTargetResolution::Followable => {}
        FollowTargetResolution::Missing => {
            return park_chat_coordinate(tx, op, "follow-target", &target_id);
        }
        FollowTargetResolution::Disallowed => {
            return Err(SyncError::InvalidInput {
                reason: "chat follow target is not followable",
            });
        }
    }
    tx.execute(
        "INSERT INTO chat_follows \
         (workspace_id,owner_user_id,target_kind,target_id,state,updated_at_ms,origin_id,origin_seq) \
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8) \
         ON CONFLICT(workspace_id,owner_user_id,target_kind,target_id) DO UPDATE SET \
           state=excluded.state,updated_at_ms=excluded.updated_at_ms,origin_id=excluded.origin_id,origin_seq=excluded.origin_seq \
         WHERE (excluded.updated_at_ms, excluded.state, excluded.origin_id, excluded.origin_seq) > \
               (updated_at_ms, state, origin_id, origin_seq)",
        params![op.workspace_id,owner_user_id,p.target_kind,target_id,p.state,p.at_ms,op.origin_id,op.origin_seq],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

fn apply_feed_read(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    p: FeedReadSet,
) -> Result<(), SyncError> {
    if p.last_seen_message_id.is_empty()
        || p.last_seen_message_id.encode_utf16().count() > 256
        || !is_persisted_safe_integer(p.last_seen_created_at_ms)
        || !is_persisted_safe_integer(p.at_ms)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat feed read payload is invalid",
        });
    }
    let owner_user_id = normalize_feed_identity(&p.owner_user_id, "Feed owner")
        .map_err(|error| map_chat_rule(error, "chat feed read owner is invalid"))?;
    if owner_user_id != p.owner_user_id
        || !marker_names(p.owner_private_account_id.as_deref(), &owner_user_id)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat feed read owner is invalid",
        });
    }
    let resolution = resolve_feed_coordinate(
        tx,
        &op.workspace_id,
        &owner_user_id,
        p.last_seen_created_at_ms,
        &p.last_seen_message_id,
    )
    .map_err(|error| map_chat_rule(error, "chat feed read coordinate is invalid"))?;
    match resolution {
        FeedCoordinateResolution::Visible => {}
        FeedCoordinateResolution::Missing => {
            return park_chat_coordinate(tx, op, "feed-message", &p.last_seen_message_id);
        }
        FeedCoordinateResolution::Disallowed => {
            return Err(SyncError::InvalidInput {
                reason: "chat feed read coordinate is not visible",
            });
        }
    }
    tx.execute(
        "INSERT INTO chat_feed_read_state \
         (workspace_id,owner_user_id,last_seen_created_at_ms,last_seen_message_id,updated_at_ms,origin_id,origin_seq) \
         VALUES (?1,?2,?3,?4,?5,?6,?7) \
         ON CONFLICT(workspace_id,owner_user_id) DO UPDATE SET \
           last_seen_created_at_ms=excluded.last_seen_created_at_ms,last_seen_message_id=excluded.last_seen_message_id,
           updated_at_ms=excluded.updated_at_ms,origin_id=excluded.origin_id,origin_seq=excluded.origin_seq \
         WHERE (excluded.last_seen_created_at_ms, excluded.last_seen_message_id, excluded.updated_at_ms, excluded.origin_id, excluded.origin_seq) > \
               (last_seen_created_at_ms, last_seen_message_id, updated_at_ms, origin_id, origin_seq)",
        params![op.workspace_id,owner_user_id,p.last_seen_created_at_ms,p.last_seen_message_id,p.at_ms,op.origin_id,op.origin_seq],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

/// Whether a read record is one this build applies, beside where its message is.
fn check_thread_read(p: &ThreadReadSet) -> Result<(), SyncError> {
    if p.thread_id.is_empty()
        || p.thread_id.encode_utf16().count() > 256
        || p.last_read_message_id.is_empty()
        || p.last_read_message_id.encode_utf16().count() > 256
        || !is_persisted_safe_integer(p.last_read_created_at_ms)
        || !is_persisted_safe_integer(p.at_ms)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat thread read payload is invalid",
        });
    }
    let account_user_id = normalize_feed_identity(&p.account_user_id, "Read account")
        .map_err(|error| map_chat_rule(error, "chat thread read account is invalid"))?;
    if account_user_id != p.account_user_id
        || !marker_names(p.owner_private_account_id.as_deref(), &account_user_id)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat thread read account is invalid",
        });
    }
    Ok(())
}

/// A record's read mark, when it is one [`check_thread_read`] takes.
pub(crate) fn thread_read(payload: &serde_json::Value) -> Option<ThreadReadSet> {
    decode::<ThreadReadSet>(payload)
        .ok()
        .filter(|p| check_thread_read(p).is_ok())
}

// An account's read mark in one thread. Unlike a feed mark, any thread
// qualifies, DMs included. The message must sit in the named thread at the
// named time, and the later coordinate wins. A late message the record names
// that isn't here yet holds the record, which applies again once it arrives.
fn apply_thread_read(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    p: ThreadReadSet,
    page: &PageReads,
) -> Result<(), SyncError> {
    check_thread_read(&p)?;
    let resolution = resolve_thread_read_coordinate(
        tx,
        &op.workspace_id,
        &p.thread_id,
        p.last_read_created_at_ms,
        &p.last_read_message_id,
    )
    .map_err(|error| map_chat_rule(error, "chat thread read coordinate is invalid"))?;
    match resolution {
        ThreadReadResolution::Visible => {}
        ThreadReadResolution::Missing => {
            return park_chat_coordinate(tx, op, "thread-read-message", &p.last_read_message_id);
        }
        ThreadReadResolution::Disallowed => {
            return Err(SyncError::InvalidInput {
                reason: "chat thread read coordinate is not in its thread",
            });
        }
    }
    let missing = apply_account_thread_read(
        tx,
        &AccountThreadReadCell {
            workspace_id: &op.workspace_id,
            account_user_id: &p.account_user_id,
            thread_id: &p.thread_id,
            created_at_ms: p.last_read_created_at_ms,
            message_id: &p.last_read_message_id,
            updated_at_ms: p.at_ms,
            origin_id: &op.origin_id,
            origin_seq: op.origin_seq,
        },
        p.late_message_ids.as_deref(),
        page,
    )
    .map_err(|error| map_chat_rule(error, "chat thread read could not be stored"))?;
    match missing {
        Some(message_id) => park_chat_coordinate(tx, op, "thread-read-message", &message_id),
        None => Ok(()),
    }
}

fn apply_attachment(
    tx: &Transaction<'_>,
    op: &ReplicationEnvelope,
    p: AttachmentAdd,
) -> Result<(), SyncError> {
    let heading_parts_present = [
        p.heading_text.is_some(),
        p.heading_anchor.is_some(),
        p.heading_occurrence.is_some(),
    ];
    let has_heading = heading_parts_present.iter().any(|present| *present);
    let all_heading = heading_parts_present.iter().all(|present| *present);
    let valid_path = p.path_hint.as_deref().is_none_or(|path| {
        matches!(validate_addressable_plaintext_path(path), Ok(normalized) if normalized == path)
    });
    let valid_object = p.object_id.as_deref().is_none_or(|object_id| {
        !object_id.is_empty()
            && object_id.encode_utf16().count() <= 200
            && p.attachment_id
                == attachment_id_for(
                    &p.message_id,
                    object_id,
                    p.heading_anchor.as_deref(),
                    p.heading_occurrence,
                )
    });
    let valid_heading = !has_heading
        || (all_heading
            && p.object_id.is_some()
            && p.heading_text.as_deref().is_some_and(|value| {
                !value.is_empty()
                    && value.encode_utf16().count() <= 300
                    && !has_projection_control_char(value)
            })
            && p.heading_anchor.as_deref().is_some_and(|value| {
                !value.is_empty()
                    && value.encode_utf16().count() <= 400
                    && !has_projection_control_char(value)
            })
            && p.heading_occurrence
                .is_some_and(|value| (0..=crate::MAX_WIRE_INTEGER).contains(&value)));
    if p.attachment_id.is_empty()
        || p.thread_id.is_empty()
        || p.message_id.is_empty()
        || p.target_kind != "file"
        || !valid_object
        || !valid_path
        || !valid_heading
        || !is_persisted_safe_integer(p.created_at_ms)
    {
        return Err(SyncError::InvalidInput {
            reason: "chat attachment payload is invalid",
        });
    }
    let target = resolve_thread_message(tx, &op.workspace_id, &p.thread_id, &p.message_id)
        .map_err(|error| map_chat_rule(error, "chat attachment target is invalid"))?;
    match target {
        ThreadMessageResolution::Present => {}
        ThreadMessageResolution::Missing => {
            return park_chat_coordinate(tx, op, "attachment-message", &p.message_id);
        }
        ThreadMessageResolution::DifferentThread => {
            return Err(SyncError::InvalidInput {
                reason: "chat attachment target message belongs to another thread",
            });
        }
    }
    // A deleted message keeps no attachment.
    if deleted_message(tx, &op.workspace_id, &p.message_id)
        .map_err(|error| map_chat_rule(error, "chat attachment target is invalid"))?
        .is_some()
    {
        return Ok(());
    }
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO chat_attachments \
         (workspace_id,attachment_id,thread_id,message_id,target_kind,object_id,path_hint,heading_text,heading_anchor,heading_occurrence,created_at_ms) \
         VALUES (?1,?2,?3,?4,'file',?5,?6,?7,?8,?9,?10)",
        params![op.workspace_id,p.attachment_id,p.thread_id,p.message_id,p.object_id,p.path_hint,p.heading_text,p.heading_anchor,p.heading_occurrence,p.created_at_ms],
    )
    .map_err(SyncError::persist)?;
    if inserted > 0 {
        bump_chat_conversation_revision(tx, &op.workspace_id, &p.thread_id)
            .map_err(|error| map_chat_rule(error, "chat conversation revision update failed"))?;
    }
    mark_live_bookmarks_pending(tx, &op.workspace_id, &p.thread_id, p.created_at_ms)?;
    Ok(())
}

fn mark_live_bookmarks_pending(
    tx: &Transaction<'_>,
    workspace_id: &str,
    thread_id: &str,
    at_ms: i64,
) -> Result<(), SyncError> {
    tx.execute(
        "UPDATE chat_bookmark_outbox \
         SET generation = generation + 1, projection_state = 'pending', \
             failure_reason = NULL, updated_at_ms = ?3 \
         WHERE workspace_id = ?1 AND bookmark_id IN ( \
           SELECT bookmark_id FROM chat_bookmarks \
           WHERE workspace_id = ?1 AND thread_id = ?2 AND mode = 'live' AND state = 'active')",
        params![workspace_id, thread_id, at_ms],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}
