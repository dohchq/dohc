use crate::NoteCheck;
use dohc_engine_collab::DocKey;
use dohc_engine_collab::live_update_application::{ReleasedTails, is_ydoc_settlement_moment_id};
use dohc_engine_domain::MAX_CAPTURE_BINARY_FILE_BYTES;
use dohc_engine_domain::collections::{COLLECTION_SCHEMA_FILENAME, is_collection_markdown_path};
use dohc_engine_files::media::{is_text_media_type, media_type_for_path};
use dohc_engine_files::{
    PathClassification, classify_engine_file_path_normalized, search_policy::SearchPolicySnapshot,
};
use dohc_engine_storage::text;
use dohc_engine_storage::{EngineStore, FaultInjector, get_binary_blob, hex_sha256};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;

use crate::collection_rules::{self, DESCRIPTOR, RuleSources};
use crate::file_search::{
    delete_file_search_index, search_policy_for_store, upsert_file_search_index,
};
use crate::ydoc_apply::ImportedTextHead;
use crate::{ApplyOutcome, LeaseProbe, ReplicationEnvelope, SyncError, apply_envelope_with};

#[cfg(test)]
mod openhold_measurement;

#[cfg(test)]
mod held_claim_tests;
pub(crate) mod large_files;
pub(crate) mod open_artifacts;
pub(crate) mod pending;

/// The stored origin for every replicated snapshot head.
///
/// Wire origins describe the originating peer's provenance. Local capture and
/// close guards treat `snapshots.metadata_origin` as proof of local disk state,
/// so replicated heads must carry the established replication origin instead.
pub(crate) const REPLICATED_SNAPSHOT_ORIGIN: &str = "sync";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MomentAppendPayload {
    #[serde(default)]
    conflict_id: Option<String>,
    #[serde(default)]
    conflict_effect_index: Option<usize>,
    moment_id: String,
    version_id: String,
    object_id: String,
    object_created_at_ms: Option<i64>,
    path: String,
    recorded_at_ms: i64,
    operation: String,
    payload_before_blob_sha256: Option<String>,
    payload_before_path: Option<String>,
    payload_after_blob_sha256: String,
    payload_after_path: String,
    payload_before_content_kind: Option<String>,
    payload_before_byte_length: Option<i64>,
    payload_after_content_kind: Option<String>,
    payload_after_byte_length: Option<i64>,
    metadata: Metadata,
    authors: Option<Vec<MomentAuthor>>,
    before_present: String,
    before_object_id: Option<String>,
    before_version_id: Option<String>,
    before_path: Option<String>,
    before_blob_sha256: Option<String>,
    before_content_kind: Option<String>,
    before_byte_length: Option<i64>,
    before_updated_at_ms: Option<i64>,
    before_latest_moment_id: Option<String>,
    before_metadata: Option<Metadata>,
    /// The other side of the question about a large file this change answers.
    #[serde(default)]
    answers_moment_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ConflictEffectOwner {
    pub(crate) conflict_id: String,
    pub(crate) effect_index: usize,
}

/// How a moment applies. An ordinary one decides released-lineage
/// protection on the tails it carries. A conflict parent's shadow never
/// holds for a released lineage, so it carries none.
/// It can also be one of several steps, such as a delete before a write, so
/// open questions follow the file only once its parent has applied them all.
#[derive(Clone, Copy)]
enum MomentApplyMode<'a> {
    Ordinary(&'a ReleasedTails, NoteCheck<'a>),
    ConflictParent,
}

impl<'a> MomentApplyMode<'a> {
    fn ordinary(self) -> bool {
        matches!(self, Self::Ordinary(..))
    }

    fn note_check(self) -> NoteCheck<'a> {
        match self {
            Self::Ordinary(_, check) => check,
            Self::ConflictParent => NoteCheck::reporting(None),
        }
    }
}

/// A file edit waits for the person to resolve the object's open conflict.
/// A pull retains it, so the rest of sync moves on, and retries it on each
/// pass. People and agents see this code in sync status.
pub(crate) const RESOLVE_EXISTING_CONFLICT: &str = "resolve-existing-conflict";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Metadata {
    pub(crate) origin: String,
    pub(crate) summary: Option<String>,
    pub(crate) correlation_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(tag = "kind")]
enum MomentAuthor {
    #[serde(rename = "unattributed")]
    Unattributed {},
    #[serde(rename = "agent")]
    Agent {
        #[serde(rename = "agentId")]
        agent_id: String,
        /// The name a live author snapshot declared for its agent. One outside
        /// the snapshot's bounds applies as none.
        #[serde(
            rename = "agentName",
            default,
            deserialize_with = "agent_snapshot_name",
            skip_serializing_if = "Option::is_none"
        )]
        agent_name: Option<String>,
        #[serde(
            rename = "onBehalfOf",
            default,
            deserialize_with = "optional_author_principal",
            skip_serializing_if = "Option::is_none"
        )]
        on_behalf_of: Option<String>,
        #[serde(rename = "agentRunId", skip_serializing_if = "Option::is_none")]
        agent_run_id: Option<String>,
        /// Named only past 0, by a run an automation started. An older
        /// build sent any depth unchecked; one outside 1..=64 applies as none.
        #[serde(
            default,
            deserialize_with = "agent_author_depth",
            skip_serializing_if = "Option::is_none"
        )]
        depth: Option<u32>,
    },
    #[serde(rename = "human")]
    Human {
        #[serde(rename = "humanId")]
        human_id: String,
        #[serde(rename = "humanName", skip_serializing_if = "Option::is_none")]
        human_name: Option<String>,
        #[serde(
            rename = "onBehalfOf",
            default,
            deserialize_with = "optional_author_principal",
            skip_serializing_if = "Option::is_none"
        )]
        on_behalf_of: Option<String>,
    },
    #[serde(rename = "public")]
    Public {
        #[serde(rename = "principalId")]
        principal_id: String,
        #[serde(rename = "grantId")]
        grant_id: String,
    },
    /// A named share recipient's direct write to a Collection's own files,
    /// minted by the relay under `relay:collection-file:<grantId>`.
    #[serde(rename = "named")]
    Named {
        #[serde(rename = "userId")]
        user_id: String,
        #[serde(rename = "grantId")]
        grant_id: String,
        #[serde(rename = "grantGeneration")]
        grant_generation: i64,
    },
    /// An Edit share link's direct write to a Collection's own files, minted
    /// by the relay under the same origin. The link's grant is the author;
    /// the server-minted link principal is provenance, never a person.
    #[serde(rename = "link")]
    Link {
        #[serde(flatten)]
        identity: LinkMomentAuthor,
    },
    #[serde(rename = "automation")]
    Automation {
        #[serde(rename = "automationId")]
        automation_id: String,
        #[serde(
            rename = "onBehalfOf",
            default,
            deserialize_with = "optional_author_principal",
            skip_serializing_if = "Option::is_none"
        )]
        on_behalf_of: Option<String>,
        depth: u32,
    },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged, deny_unknown_fields)]
enum LinkMomentAuthor {
    Direct {
        #[serde(rename = "grantId")]
        grant_id: String,
        #[serde(rename = "grantGeneration")]
        grant_generation: i64,
        #[serde(rename = "principalId")]
        principal_id: String,
    },
    Live {
        #[serde(rename = "publicPrincipalId")]
        public_principal_id: String,
        label: String,
    },
}

fn agent_author_depth<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<u32>, D::Error> {
    serde_json::Value::deserialize(deserializer)
        .map(|value| dohc_engine_domain::agent_author_depth(Some(&value)))
}

fn agent_snapshot_name<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    serde_json::Value::deserialize(deserializer).map(|value| match value {
        serde_json::Value::String(name)
            if !name.is_empty()
                && name.len() <= dohc_engine_domain::MAX_AUTHOR_FIELD_BYTES
                && !name.bytes().any(|b| b.is_ascii_control()) =>
        {
            Some(name)
        }
        _ => None,
    })
}

fn optional_author_principal<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    String::deserialize(deserializer).map(Some)
}

/// The relay-owned origin for a grant's direct writes, a named recipient's or
/// an Edit link's. It carries only `moment.append`; the router refuses every
/// other operation from it.
pub(crate) const COLLECTION_FILE_ORIGIN_PREFIX: &str = "relay:collection-file:";
/// The relay-owned origin for one personal agent's Collection writes,
/// `relay:personal-collection:<agentId>`. It carries only `moment.append`.
pub(crate) const PERSONAL_COLLECTION_ORIGIN_PREFIX: &str = "relay:personal-collection:";
const AUTOMATIONS_FILENAME: &str = "automations.yaml";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ContentKind {
    Text,
    Binary,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MomentMaterializationChange {
    pub version_id: String,
    pub path: String,
    pub operation: &'static str,
    pub content_kind: &'static str,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MomentApplyResult {
    pub conflicts_opened: i64,
    pub materialization_changes: Vec<MomentMaterializationChange>,
    /// Field facts derived when this apply changed a bound record's
    /// frontmatter. `None` for a refusal, a non-record write, or no change.
    pub record_facts: Option<dohc_engine_domain::CollectionRecordApplyFacts>,
}

impl ContentKind {
    pub(crate) fn from_wire(value: Option<&str>) -> Self {
        if value == Some("binary") {
            Self::Binary
        } else {
            Self::Text
        }
    }

    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Binary => "binary",
        }
    }

    pub(crate) const fn blob_kind(self) -> crate::BlobKind {
        match self {
            Self::Text => crate::BlobKind::Text,
            Self::Binary => crate::BlobKind::Binary,
        }
    }
}

#[derive(Debug, Clone)]
struct Snapshot {
    object_id: String,
    path: String,
    kind: ContentKind,
    digest: String,
    text: String,
    updated_at_ms: i64,
    latest_moment_id: String,
    metadata: Metadata,
}

#[derive(Debug, Clone)]
enum MomentBefore {
    Absent,
    Null,
    Present(Box<Snapshot>),
}

#[derive(Debug, Clone)]
pub(crate) struct ConflictSide {
    pub(crate) exists: bool,
    pub(crate) path: String,
    pub(crate) object_id: Option<String>,
    pub(crate) kind: Option<ContentKind>,
    pub(crate) digest: Option<String>,
    pub(crate) updated_at_ms: Option<i64>,
    pub(crate) latest_moment_id: Option<String>,
    pub(crate) metadata: Option<Metadata>,
}

impl ConflictSide {
    pub(crate) fn absent(path: impl Into<String>) -> Self {
        Self {
            exists: false,
            path: path.into(),
            object_id: None,
            kind: None,
            digest: None,
            updated_at_ms: None,
            latest_moment_id: None,
            metadata: None,
        }
    }

    fn text_digest(&self) -> Option<&str> {
        (self.kind == Some(ContentKind::Text))
            .then_some(self.digest.as_deref())
            .flatten()
    }

    fn binary_digest(&self) -> Option<&str> {
        (self.kind == Some(ContentKind::Binary))
            .then_some(self.digest.as_deref())
            .flatten()
    }
}

pub(crate) enum CoalesceAnchor<'a> {
    SameObject {
        diverging_object_id: &'a str,
        incoming_branch_base: Option<&'a str>,
        /// The machine that saved the incoming side, and where in its log.
        saved_by: Option<(&'a str, i64)>,
    },
    Occupancy {
        occupant_object_id: &'a str,
        incoming_branch_base: Option<&'a str>,
    },
}

pub(crate) struct OpenConflict<'a> {
    pub(crate) version_id: &'a str,
    pub(crate) anchor: CoalesceAnchor<'a>,
    pub(crate) conflict_id: &'a str,
    pub(crate) path: &'a str,
    pub(crate) base: &'a ConflictSide,
    pub(crate) current: &'a ConflictSide,
    pub(crate) incoming: &'a ConflictSide,
    pub(crate) recorded_at_ms: i64,
}

pub fn apply_moment_envelope(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    leases: &dyn LeaseProbe,
    tails: &ReleasedTails,
) -> Result<ApplyOutcome<i64>, SyncError> {
    apply_moment_envelope_detailed(store, envelope, faults, leases, tails)
        .map(|outcome| outcome.map(|result| result.conflicts_opened))
}

/// `tails` decides released-lineage protection, bound to `store` here; a
/// decision that waits for validation is [`SyncError::ValidationPending`].
pub fn apply_moment_envelope_detailed(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    leases: &dyn LeaseProbe,
    tails: &ReleasedTails,
) -> Result<ApplyOutcome<MomentApplyResult>, SyncError> {
    let tails = tails.bound_to(store);
    apply_moment_envelope_in_batch(
        store,
        envelope,
        faults,
        leases,
        None,
        &tails,
        NoteCheck::reporting(None),
    )
}

/// `relay_namespace` names the feed a pull read `envelope` from, when the
/// pull's trusted configuration names one, and `tails` keeps the protected
/// tails the actor validated.
pub(crate) fn apply_moment_envelope_in_batch(
    store: &mut EngineStore,
    envelope: &ReplicationEnvelope,
    faults: &dyn FaultInjector,
    leases: &dyn LeaseProbe,
    relay_namespace: Option<&str>,
    tails: &ReleasedTails,
    check: NoteCheck<'_>,
) -> Result<ApplyOutcome<MomentApplyResult>, SyncError> {
    if envelope.op_kind != "moment.append" {
        return Err(SyncError::UnsupportedOperation);
    }
    envelope.validate()?;
    let search_policy = search_policy_for_store(store);
    apply_envelope_with(store, envelope, faults, |tx, envelope| {
        let (mut payload, withheld) = applied_payload(tx, envelope)?;
        // An older build captured `.DS_Store` and other paths the floor now
        // ignores. Its moments there apply as nothing, so they never stop
        // sync or file a refusal.
        if crate::path_policy::floor_ignores(&payload.path)
            && crate::path_policy::floor_ignores(&payload.payload_after_path)
        {
            return Ok(MomentApplyResult::default());
        }
        if matches!(
            envelope.settlement_admission,
            Some(crate::SettlementAdmission::Accepted { .. })
        ) {
            // The authenticated snapshot is stored by admission refresh.
            // Ordinary client author shapes grant no authority to that snapshot.
            crate::settlement_publication::admitted_moment_authors(envelope)?.ok_or(
                SyncError::InvalidInput {
                    reason: "accepted settlement has no authors",
                },
            )?;
            payload.authors = None;
        }
        validate_payload_bounds(&payload)?;
        validate_payload(&payload)?;
        if payload.authors.iter().flatten().any(|author| {
            matches!(
                author,
                MomentAuthor::Human {
                    human_name: Some(_),
                    ..
                } | MomentAuthor::Link {
                    identity: LinkMomentAuthor::Live { .. }
                }
            )
        }) {
            return Err(SyncError::InvalidInput {
                reason: "hosted moment authors require relay settlement admission",
            });
        }
        if payload
            .authors
            .iter()
            .flatten()
            .any(|author| matches!(author, MomentAuthor::Public { .. }))
            && !envelope.origin_id.starts_with("relay:collection-create:")
        {
            return Err(SyncError::InvalidInput {
                reason: "public moment author requires a relay collection origin",
            });
        }
        verify_direct_write_author(tx, envelope, &payload)?;
        if payload.conflict_id.is_some() || payload.conflict_effect_index.is_some() {
            return crate::conflict_resolve_v1::verify_imported_conflict_effect_in_tx(tx, envelope);
        }
        if payload.operation != "delete" {
            crate::hosted::wait_for_occupant_in_tx(
                tx,
                &envelope.workspace_id,
                &payload.version_id,
                &payload.object_id,
                &payload.payload_after_path,
            )?;
        }
        let key = DocKey::new(
            &envelope.workspace_id,
            &payload.version_id,
            &payload.object_id,
        )
        .map_err(|_| SyncError::InvalidInput {
            reason: "moment.append Y.Doc coordinates are invalid",
        })?;
        let content_held = leases.is_live(&key)
            && !(payload.operation == "write"
                && is_ydoc_settlement_moment_id(&payload.moment_id)
                && is_bound_owner(tx, &key));
        let applied = apply_moment_append(
            tx,
            envelope,
            &payload,
            search_policy.as_ref(),
            MomentApplyMode::Ordinary(tails, check),
            content_held,
            content_held
                .then(|| leases.bound_claim(&key))
                .flatten()
                .as_deref(),
            relay_namespace,
        )?;
        if let Some(before) = &withheld {
            crate::hosted::record_withheld_before_in_tx(
                tx,
                &envelope.workspace_id,
                &payload.moment_id,
                before,
            )?;
        }
        Ok(applied)
    })
}

/// The moment as this replica applies it, and the before side it withholds.
/// The journal keeps the row as sent; only a hosted replica's history forgets
/// an object the feed withholds.
fn applied_payload(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
) -> Result<(MomentAppendPayload, Option<crate::hosted::WithheldBefore>), SyncError> {
    let withheld = crate::hosted::withheld_before(tx, envelope)?;
    let forgotten = withheld.as_ref().map(|_| {
        let mut payload = envelope.payload.clone();
        crate::hosted::forget_before(&mut payload);
        payload
    });
    let payload = Deserialize::deserialize(forgotten.as_ref().unwrap_or(&envelope.payload))
        .map_err(|_| SyncError::InvalidInput {
            reason: "moment.append payload is malformed",
        })?;
    Ok((payload, withheld))
}

pub(crate) fn redelivered_materialization_changes(
    store: &EngineStore,
    envelope: &ReplicationEnvelope,
) -> Result<Vec<MomentMaterializationChange>, SyncError> {
    if envelope.op_kind != "moment.append" {
        return Ok(Vec::new());
    }
    stored_materialization_changes(store, envelope)
}

pub(crate) fn stored_materialization_changes(
    store: &EngineStore,
    envelope: &ReplicationEnvelope,
) -> Result<Vec<MomentMaterializationChange>, SyncError> {
    let decision_id = materialization_decision_id(envelope);
    let encoded = store.read_with(|conn| {
        conn.query_row(
            "SELECT payload_hash FROM engine_requests \
             WHERE request_id=?1 AND kind='sync-materialization'",
            [&decision_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(SyncError::corrupt)
    })?;
    let Some(encoded) = encoded else {
        return Ok(Vec::new());
    };
    let values: Vec<serde_json::Value> =
        serde_json::from_str(&encoded).map_err(|_| SyncError::CoordinateDiverged)?;
    values
        .into_iter()
        .map(|value| {
            let version_id = value
                .get("versionId")
                .and_then(serde_json::Value::as_str)
                .ok_or(SyncError::CoordinateDiverged)?
                .to_owned();
            let path = value
                .get("path")
                .and_then(serde_json::Value::as_str)
                .ok_or(SyncError::CoordinateDiverged)?
                .to_owned();
            let operation = match value.get("operation").and_then(serde_json::Value::as_str) {
                Some("write") => "write",
                Some("delete") => "delete",
                _ => return Err(SyncError::CoordinateDiverged),
            };
            let content_kind = match value.get("contentKind").and_then(serde_json::Value::as_str) {
                Some("text") => "text",
                Some("binary") => "binary",
                Some("secret") => "secret",
                _ => return Err(SyncError::CoordinateDiverged),
            };
            Ok(MomentMaterializationChange {
                version_id,
                path,
                operation,
                content_kind,
            })
        })
        .collect()
}

fn materialization_decision_id(envelope: &ReplicationEnvelope) -> String {
    materialization_decision_id_at(
        &envelope.workspace_id,
        &envelope.origin_id,
        envelope.origin_seq,
    )
}

pub(crate) fn materialization_decision_id_at(
    workspace_id: &str,
    origin_id: &str,
    origin_seq: i64,
) -> String {
    let coordinate = format!("{workspace_id}\0{origin_id}\0{origin_seq}");
    format!(
        "sync-materialization:{}",
        dohc_engine_storage::hex_sha256(coordinate.as_bytes())
    )
}

/// Keep the files `envelope` changed for the step that writes them to disk, and
/// for a pull that arrives again because that step has not run.
pub(crate) fn record_materialization_changes(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    changes: &[MomentMaterializationChange],
) -> Result<(), SyncError> {
    if changes.is_empty() {
        return Ok(());
    }
    for change in changes.iter().filter(|change| change.operation == "delete") {
        dohc_engine_storage::pulled_removals::note_in(
            tx,
            &envelope.workspace_id,
            &change.version_id,
            &change.path,
            &dohc_engine_files::floor::path_collision_key(&change.path),
        )?;
    }
    let encoded = serde_json::to_string(
        &changes
            .iter()
            .map(|change| {
                serde_json::json!({
                    "versionId": change.version_id,
                    "path": change.path,
                    "operation": change.operation,
                    "contentKind": change.content_kind,
                })
            })
            .collect::<Vec<_>>(),
    )
    .map_err(|_| SyncError::CoordinateDiverged)?;
    tx.execute(
        "INSERT INTO engine_requests \
         (request_id,payload_hash,result_seq,committed_at,kind) \
         VALUES (?1,?2,?3,?4,'sync-materialization')",
        params![
            materialization_decision_id(envelope),
            encoded,
            envelope.origin_seq,
            envelope.recorded_at_ms,
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

pub(crate) fn redelivered_conflicts_opened(
    store: &EngineStore,
    envelope: &ReplicationEnvelope,
) -> Result<i64, SyncError> {
    if envelope.op_kind != "moment.append" {
        return Ok(0);
    }
    // A malformed operation can be redelivered after its refusal was
    // committed. It never opened a conflict, so don't stop the pull.
    let Ok(payload) = MomentAppendPayload::deserialize(&envelope.payload) else {
        return Ok(0);
    };
    store.read_with(|conn| {
        conn.query_row(
            "SELECT COUNT(*) FROM conflicts \
             WHERE workspace_id=?1 AND metadata_origin='sync' \
               AND incoming_latest_moment_id=?2 AND created_at_ms=?3",
            params![
                envelope.workspace_id,
                payload.moment_id,
                payload.recorded_at_ms
            ],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)
    })
}

/// `relay_namespace` names the feed a pull read `envelope` from, when the
/// pull's trusted configuration names one.
#[allow(clippy::too_many_arguments)]
fn apply_moment_append(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
    search_policy: Option<&SearchPolicySnapshot>,
    mode: MomentApplyMode<'_>,
    content_held: bool,
    live_claim: Option<&str>,
    relay_namespace: Option<&str>,
) -> Result<MomentApplyResult, SyncError> {
    require_version(tx, &envelope.workspace_id, &payload.version_id)?;

    let duplicate: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM moments WHERE workspace_id=?1 AND moment_id=?2) \
                 OR EXISTS(SELECT 1 FROM secret_moments \
                           WHERE workspace_id=?1 AND moment_id=?2)",
            params![envelope.workspace_id, payload.moment_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if duplicate {
        let creation = crate::ydoc_recovery::ReceivedCreation {
            moment_id: &payload.moment_id,
            version_id: &payload.version_id,
            object_id: &payload.object_id,
            operation: &payload.operation,
            before_present: &payload.before_present,
            after_content_kind: payload.payload_after_content_kind.as_deref(),
            after_blob_sha256: &payload.payload_after_blob_sha256,
            after_byte_length: payload.payload_after_byte_length,
            correlation_id: payload.metadata.correlation_id.as_deref(),
        };
        if crate::ydoc_recovery::same_recovery_in_tx(
            tx,
            &envelope.workspace_id,
            &creation,
            payload.before_blob_sha256.as_deref(),
        )? || large_files::is_own_change_in_tx(tx, &envelope.workspace_id, payload)?
        {
            return Ok(MomentApplyResult {
                conflicts_opened: 0,
                materialization_changes: Vec::new(),
                record_facts: None,
            });
        }
        return Err(SyncError::InvalidInput {
            reason: "replicated plaintext moment id collides with existing history",
        });
    }
    let pending_duplicate: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM owner_pending_settlements p JOIN replication_log l \
         ON l.workspace_id=p.workspace_id AND l.origin_id=p.origin_id AND l.origin_seq=p.origin_seq \
         WHERE p.workspace_id=?1 AND l.op_kind='moment.append' AND json_extract(l.payload_json,'$.momentId')=?2 \
         AND (p.origin_id != ?3 OR p.origin_seq != ?4))",
        params![envelope.workspace_id,payload.moment_id,envelope.origin_id,envelope.origin_seq],
        |r| r.get(0),
    ).map_err(SyncError::corrupt)?;
    if pending_duplicate {
        return Err(SyncError::InvalidInput {
            reason: "replicated plaintext moment id collides with pending history",
        });
    }

    let local = select_snapshot_by_object(
        tx,
        &envelope.workspace_id,
        &payload.version_id,
        &payload.object_id,
    )?;
    let path_occupant = if payload.operation == "delete" {
        None
    } else {
        select_snapshot_by_path(
            tx,
            &envelope.workspace_id,
            &payload.version_id,
            &payload.payload_after_path,
        )?
    };
    let conflicting_occupant =
        path_occupant.filter(|snapshot| snapshot.object_id != payload.object_id);

    let origin_saw_absent = matches!(payload.before_present.as_str(), "absent" | "null");
    let recorded_preimage = match local.as_ref() {
        Some(snapshot) => {
            recorded_preimage_matches(tx, &envelope.workspace_id, payload, snapshot)?
                || large_files::starts_from_the_same_file(
                    tx,
                    &envelope.workspace_id,
                    payload,
                    snapshot,
                )?
        }
        None => false,
    };
    let answers_question = conflicting_occupant.is_none()
        && large_files::take_answer_in_tx(tx, &envelope.workspace_id, payload, local.as_ref())?;
    if payload.answers_moment_id.is_some() {
        // Each question about one of the two versions that someone chose
        // between is out of date. If the file here is a third version, the
        // change opens one question about what was chosen.
        close_questions_about_an_earlier_save(tx, envelope, payload)?;
    }
    let equivalent_preimage = !origin_saw_absent
        && local.as_ref().is_some_and(|snapshot| {
            Some(snapshot.latest_moment_id.as_str()) != payload.before_latest_moment_id.as_deref()
                && equivalent_ydoc_settlement_preimage(snapshot, payload)
        });
    let mut head_fast_forward = if origin_saw_absent {
        local.is_none() && conflicting_occupant.is_none()
    } else {
        local.as_ref().is_some_and(|snapshot| {
            Some(snapshot.latest_moment_id.as_str()) == payload.before_latest_moment_id.as_deref()
                || equivalent_preimage
                || recorded_preimage
        }) && conflicting_occupant.is_none()
            // An answer was checked against the file here as a whole.
            && !(mode.ordinary()
                && large_files::has_another_successor(tx, &envelope.workspace_id, payload)?)
    } || answers_question
        && (local.is_some() || payload.operation != "delete");
    let after_kind = ContentKind::from_wire(payload.payload_after_content_kind.as_deref());
    let after_text = if after_kind == ContentKind::Text {
        Some(require_blob_text(tx, &payload.payload_after_blob_sha256)?)
    } else {
        require_binary_blob(tx, &payload.payload_after_blob_sha256)?;
        None
    };
    let mut content_fast_forward = !head_fast_forward
        && if payload.operation == "delete" {
            local.is_none() && conflicting_occupant.is_none()
        } else {
            local.as_ref().is_some_and(|snapshot| {
                conflicting_occupant.is_none()
                    && snapshot.path == payload.payload_after_path
                    && snapshot.kind == after_kind
                    && match after_kind {
                        ContentKind::Text => Some(snapshot.text.as_str()) == after_text.as_deref(),
                        ContentKind::Binary => snapshot.digest == payload.payload_after_blob_sha256,
                    }
            })
        };

    validate_payload_sides(tx, payload)?;
    let remote_before = moment_before_from_payload(tx, payload)?;

    // An owner device's edit of a note this host holds live joined the note's
    // owner queue. The file change it came from waits for the relay's answer.
    // Once the relay accepts the edit, the change is history and the note's
    // settlement writes the file. A refused edit takes the ordinary path.
    // On the computer bound to the note's live session, a file change whose
    // text the live note already holds is history too, whichever edit
    // brought the note there.
    if mode.ordinary() {
        let history_only = match take_device_update_answer(tx, envelope, payload, after_kind)? {
            Some(DeviceUpdateAnswer::Pending) => {
                return Err(SyncError::RetryableState {
                    reason: "ydoc-session-live",
                });
            }
            Some(DeviceUpdateAnswer::Accepted) => true,
            Some(DeviceUpdateAnswer::Refused) | None => {
                payload.operation == "write"
                    && payload.path == payload.payload_after_path
                    && conflicting_occupant.is_none()
                    && !is_ydoc_settlement_moment_id(&payload.moment_id)
                    && match after_text.as_deref() {
                        Some(text) => live_text_is(tx, envelope, payload, text)?,
                        None => false,
                    }
            }
        };
        if history_only {
            ensure_file_object(tx, &envelope.workspace_id, payload)?;
            insert_moment(tx, &envelope.workspace_id, payload, &remote_before, true)?;
            return Ok(MomentApplyResult {
                conflicts_opened: 0,
                materialization_changes: Vec::new(),
                record_facts: None,
            });
        }
        tx.execute_batch("SAVEPOINT moment_resulting_head")
            .map_err(SyncError::persist)?;
    }

    if mode.ordinary()
        && payload.operation == "write"
        && !answers_question
        && conflicting_occupant.is_none()
        && !is_bound_owner(
            tx,
            &DocKey::new(
                &envelope.workspace_id,
                &payload.version_id,
                &payload.object_id,
            )
            .map_err(|_| SyncError::CoordinateDiverged)?,
        )
        && local.as_ref().is_some_and(|snapshot| {
            snapshot.path == payload.payload_after_path && snapshot.kind == after_kind
        })
        && (local
            .as_ref()
            .is_some_and(|snapshot| snapshot.digest == payload.payload_after_blob_sha256)
            || if content_held {
                live_claim.is_some_and(|_| {
                    is_ydoc_settlement_moment_id(&payload.moment_id)
                        && after_kind == ContentKind::Text
                        && payload.path == payload.payload_after_path
                        && payload
                            .payload_before_path
                            .as_deref()
                            .is_none_or(|path| path == payload.payload_after_path)
                        && payload
                            .before_path
                            .as_deref()
                            .is_none_or(|path| path == payload.payload_after_path)
                }) && holds_earlier_lineage_artifact(tx, envelope, payload, live_claim)?
            } else {
                holds_earlier_lineage_artifact(tx, envelope, payload, None)?
                    || origin_settled_on_held_claim(tx, envelope, payload)?
            })
    {
        ensure_file_object(tx, &envelope.workspace_id, payload)?;
        insert_moment(tx, &envelope.workspace_id, payload, &remote_before, true)?;
        if content_held
            && let Some(claim) = live_claim
            && local
                .as_ref()
                .is_some_and(|head| head.digest != payload.payload_after_blob_sha256)
        {
            open_artifacts::enqueue(tx, envelope, payload, claim)?;
        }
        if local
            .as_ref()
            .is_some_and(|head| head.digest == payload.payload_after_blob_sha256)
        {
            close_questions_about_an_earlier_save(tx, envelope, payload)?;
        }
        return Ok(MomentApplyResult {
            conflicts_opened: 0,
            materialization_changes: Vec::new(),
            record_facts: None,
        });
    }
    if content_held {
        return Err(SyncError::RetryableState {
            reason: "ydoc-session-live",
        });
    }
    // A delete, rename or binary write retires or rebinds the lineage, and a
    // text write rebinds it when it moves the document. This is the moment's
    // one decision, made before it writes anything.
    let protected = match mode {
        MomentApplyMode::Ordinary(tails, _) => {
            let key = DocKey::new(
                &envelope.workspace_id,
                &payload.version_id,
                &payload.object_id,
            )
            .map_err(|_| SyncError::InvalidInput {
                reason: "moment.append Y.Doc coordinates are invalid",
            })?;
            let incoming = if payload.operation == "write" && after_kind == ContentKind::Text {
                crate::ydoc_apply::Incoming::Write {
                    path: &payload.payload_after_path,
                }
            } else {
                crate::ydoc_apply::Incoming::Replacement
            };
            crate::ydoc_apply::hold_released_file_operation(
                tx,
                &key,
                envelope,
                relay_namespace,
                tails,
                incoming,
            )?
        }
        _ => None,
    };

    let mut owner_settlement = None;
    if mode.ordinary() {
        let key = DocKey::new(
            &envelope.workspace_id,
            &payload.version_id,
            &payload.object_id,
        )
        .map_err(|_| SyncError::InvalidInput {
            reason: "moment.append Y.Doc coordinates are invalid",
        })?;
        if let Some((owner, accepted)) = crate::ydoc_apply::observed_owner_projection_in_tx(
            tx,
            &key,
            &payload.payload_after_path,
        )? {
            if payload.operation != "write"
                || after_kind != ContentKind::Text
                || payload.path != payload.payload_after_path
                || conflicting_occupant.is_some()
                || !is_ydoc_settlement_moment_id(&payload.moment_id)
                || local.as_ref().is_none_or(|snapshot| {
                    snapshot.path != owner.binding.current_path
                        || snapshot.kind != ContentKind::Text
                })
            {
                return Err(SyncError::LiveDocumentBindingActive);
            }
            let cursor = crate::live_audit::owner_settlement_cursor_in(
                tx,
                &owner,
                &payload.moment_id,
                &payload.payload_after_blob_sha256,
            )?
            .ok_or(SyncError::LiveDocumentBindingActive)?;
            if cursor > owner.accepted_cursor {
                pending::enqueue(
                    tx,
                    envelope,
                    payload,
                    &owner.relay_database_namespace,
                    &owner.binding,
                    cursor,
                )?;
                return Ok(MomentApplyResult {
                    conflicts_opened: 0,
                    materialization_changes: Vec::new(),
                    record_facts: None,
                });
            }
            if after_text.as_deref() != Some(accepted.as_str()) {
                if cursor == owner.accepted_cursor {
                    return Err(SyncError::LiveDocumentBindingActive);
                }
                // The authenticated live feed can pass several settlements
                // before ordinary sync imports their history. Never rewind it
                // to an intermediate projection or wait for that past state.
                ensure_file_object(tx, &envelope.workspace_id, payload)?;
                insert_moment(tx, &envelope.workspace_id, payload, &remote_before, true)?;
                return Ok(MomentApplyResult {
                    conflicts_opened: 0,
                    materialization_changes: Vec::new(),
                    record_facts: None,
                });
            }
            // Equality with native accepted state permits publication even
            // when the authored predecessor was retained as history only.
            // Use the local snapshot as the adopted-before side. The remote
            // predecessor may be history-only and was never materialized.
            head_fast_forward = false;
            content_fast_forward = true;
            owner_settlement = Some(owner);
        }
    }

    if mode.ordinary() && payload.operation == "delete" {
        let key = DocKey::new(
            &envelope.workspace_id,
            &payload.version_id,
            &payload.object_id,
        )
        .map_err(|_| SyncError::InvalidInput {
            reason: "moment.append Y.Doc coordinates are invalid",
        })?;
        // An edit held back from the file is text the file never showed, so
        // the delete can come from a computer that never saw it. Keep it as a
        // recovery copy and let the delete go on. A delete that ends in a
        // question asks about the file, so the edit would not be shown there.
        let applies = local.is_none() || head_fast_forward;
        let kept = crate::ydoc_apply::keep_held_edit_before_delete_in_tx(
            tx,
            &key,
            local
                .as_ref()
                .map_or(payload.path.as_str(), |snapshot| snapshot.path.as_str()),
            payload.payload_before_blob_sha256.as_deref(),
            applies,
            envelope.recorded_at_ms,
        )?;
        if !kept
            && local.is_none()
            && crate::ydoc_apply::ydoc_lineage_blocks_absent_delete_in_tx(tx, &key)?
        {
            return Err(SyncError::RetryableState {
                reason: "ydoc-lineage-unsettled",
            });
        }
    }

    // A text write or move that is not a Y.Doc settlement comes with no
    // rewrite of this object's lineage. Decide before the moment writes
    // anything whether the lineage settles, retires, is archived, or meets it
    // in a conflict. Only a write that continues the head can archive it.
    let ydoc_decision = if mode.ordinary()
        && protected.is_none()
        && owner_settlement.is_none()
        && conflicting_occupant.is_none()
        && after_kind == ContentKind::Text
        && match payload.operation.as_str() {
            "write" => payload.path == payload.payload_after_path,
            "rename" => true,
            _ => false,
        }
        && !is_ydoc_settlement_moment_id(&payload.moment_id)
        && let (Some(snapshot), Some(text)) = (local.as_ref(), after_text.as_deref())
        && snapshot.kind == ContentKind::Text
    {
        let key = DocKey::new(
            &envelope.workspace_id,
            &payload.version_id,
            &payload.object_id,
        )
        .map_err(|_| SyncError::InvalidInput {
            reason: "moment.append Y.Doc coordinates are invalid",
        })?;
        let complete = crate::ydoc_apply::ensure_ydoc_lineage_complete_in_tx(tx, &key)?;
        let continues_head = payload.operation == "write"
            && snapshot.path == payload.payload_after_path
            && (Some(snapshot.latest_moment_id.as_str())
                == payload.before_latest_moment_id.as_deref()
                || recorded_preimage);
        let decision = crate::ydoc_apply::imported_text_head_in_tx(
            tx,
            &complete,
            &payload.payload_after_path,
            text,
            Some(&snapshot.digest),
            continues_head,
            mode.note_check(),
        );
        // A diverged file can open a conflict without changing the active binding.
        match decision {
            Err(SyncError::LiveDocumentBindingActive) if !content_fast_forward => {
                crate::ydoc_apply::require_unfenced_lineage(tx, &key)?;
                None
            }
            decision => Some((complete, decision?)),
        }
    } else {
        None
    };
    // One conflict per object, so resolution meets the head it shows. A file
    // from another branch than an open conflict on an object with a lineage
    // waits for the person to resolve it, whatever the lineage decides. A
    // file that continues the conflict's incoming side goes on, and so does
    // one that continues this machine's side of a question about two names.
    let mut ydoc_holds_current = false;
    if !content_fast_forward
        && let (Some(snapshot), Some((complete, decision))) =
            (local.as_ref(), ydoc_decision.as_ref())
        && complete.state.is_some()
    {
        let same_branch: Option<bool> = tx
            .query_row(
                &format!(
                    "SELECT MAX(incoming_latest_moment_id IS ?4 OR {SHOWS_AN_EARLIER_SAVE}) \
                     FROM conflicts WHERE workspace_id=?1 AND status='open' \
                       AND metadata_origin='sync' AND target_version_id=?2 \
                       AND incoming_object_id=?3"
                ),
                params![
                    envelope.workspace_id,
                    payload.version_id,
                    payload.object_id,
                    payload.before_latest_moment_id,
                    envelope.origin_id,
                    envelope.origin_seq,
                ],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
        let continues_current = head_fast_forward
            && matches!(decision, ImportedTextHead::Settle)
            && payload.operation == "write"
            && crate::ydoc_apply::asks_about_two_names_in_tx(tx, &complete.key)?;
        if same_branch == Some(false) && !continues_current {
            return Err(SyncError::RetryableState {
                reason: RESOLVE_EXISTING_CONFLICT,
            });
        }
        // The lineage holds content the file would replace. Record that
        // content as the head, or keep a projection the head cannot show as a
        // recovery copy, and the file meets the head in a conflict below. A
        // file the head already holds leaves the lineage's later edits alone.
        if !matches!(
            decision,
            ImportedTextHead::Settle | ImportedTextHead::Retire | ImportedTextHead::Archive { .. }
        ) {
            if same_branch.is_none() {
                match decision {
                    ImportedTextHead::Conflict(Some(content)) => {
                        crate::ydoc_apply::record_lineage_side_in_tx(
                            tx,
                            complete,
                            &snapshot.path,
                            content,
                            &envelope.origin_id,
                            envelope.origin_seq,
                            envelope.recorded_at_ms,
                            search_policy,
                        )?;
                    }
                    ImportedTextHead::Recover(content) => {
                        crate::ydoc_apply::recover_lineage_side_in_tx(
                            tx,
                            complete,
                            &snapshot.path,
                            content,
                            envelope.recorded_at_ms,
                        )?;
                    }
                    _ => {}
                }
                ydoc_holds_current = true;
            }
            head_fast_forward = false;
        }
    }

    if content_fast_forward && payload.operation == "delete" {
        ensure_file_object(tx, &envelope.workspace_id, payload)?;
        insert_moment(tx, &envelope.workspace_id, payload, &remote_before, true)?;
        // No durable CRDT state remains; remove a possible empty marker so a
        // later base starts a fresh lineage.
        if mode.ordinary() {
            crate::retire_ydoc_lineage_in_tx(
                tx,
                &envelope.workspace_id,
                &payload.version_id,
                &payload.object_id,
            )?;
        }
        close_questions_about_an_earlier_save(tx, envelope, payload)?;
        return Ok(MomentApplyResult {
            conflicts_opened: 0,
            materialization_changes: Vec::new(),
            record_facts: None,
        });
    }

    if head_fast_forward || content_fast_forward {
        let active = is_active_version(tx, &envelope.workspace_id, &payload.version_id)?;
        let adopted_before = if answers_question && local.is_none() {
            MomentBefore::Absent
        } else if recorded_preimage
            || answers_question
            || equivalent_preimage
            || (content_fast_forward && !head_fast_forward)
        {
            local.as_ref().map_or(remote_before.clone(), |snapshot| {
                MomentBefore::Present(Box::new(snapshot.clone()))
            })
        } else {
            remote_before.clone()
        };
        ensure_file_object(tx, &envelope.workspace_id, payload)?;
        insert_moment(tx, &envelope.workspace_id, payload, &adopted_before, false)?;
        if payload.operation == "delete" {
            if mode.ordinary() {
                freeze_incoming_scene_delete_authority(tx, envelope, payload)?;
            }
            let alias_path = local
                .as_ref()
                .map_or(payload.path.as_str(), |snapshot| snapshot.path.as_str());
            tx.execute(
                "DELETE FROM path_aliases \
                 WHERE workspace_id=?1 AND version_id=?2 AND path=?3 AND object_id=?4",
                params![
                    envelope.workspace_id,
                    payload.version_id,
                    alias_path,
                    payload.object_id
                ],
            )
            .map_err(SyncError::persist)?;
            dohc_engine_storage::capture_file_holds::clear_orphaned_in(
                tx,
                &envelope.workspace_id,
                &payload.version_id,
                alias_path,
            )?;
            tx.execute(
                "DELETE FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                params![envelope.workspace_id, payload.version_id, payload.object_id],
            )
            .map_err(SyncError::persist)?;
            if mode.ordinary() {
                crate::retire_ydoc_lineage_in_tx(
                    tx,
                    &envelope.workspace_id,
                    &payload.version_id,
                    &payload.object_id,
                )?;
            }
            delete_file_search_index(
                tx,
                &envelope.workspace_id,
                &payload.version_id,
                &payload.object_id,
            )?;
            if mode.ordinary() {
                large_files::show_file_here_in_tx(
                    tx,
                    &envelope.workspace_id,
                    &payload.version_id,
                    &payload.object_id,
                )?;
                // Another deletion is what this one leaves, so nobody has to
                // choose between them.
                crate::conflict_review::close_settled_questions_in_tx(
                    tx,
                    &envelope.workspace_id,
                    &payload.version_id,
                    &payload.object_id,
                    envelope.recorded_at_ms,
                    true,
                    &|_| Ok(false),
                )?;
            }
            let materialization_changes = active
                .then(|| MomentMaterializationChange {
                    version_id: payload.version_id.clone(),
                    path: alias_path.to_owned(),
                    operation: "delete",
                    content_kind: after_kind.as_str(),
                })
                .into_iter()
                .collect::<Vec<_>>();
            if mode.ordinary() {
                record_materialization_changes(tx, envelope, &materialization_changes)?;
            }
            return Ok(MomentApplyResult {
                conflicts_opened: 0,
                materialization_changes,
                record_facts: None,
            });
        }

        if payload.operation == "rename" || answers_question {
            let before_path = local.as_ref().map_or_else(
                || payload.payload_before_path.as_deref(),
                |snapshot| Some(snapshot.path.as_str()),
            );
            if let Some(before_path) = before_path {
                tx.execute(
                    "DELETE FROM path_aliases \
                 WHERE workspace_id=?1 AND version_id=?2 AND path=?3 AND object_id=?4",
                    params![
                        envelope.workspace_id,
                        payload.version_id,
                        before_path,
                        payload.object_id
                    ],
                )
                .map_err(SyncError::persist)?;
                dohc_engine_storage::capture_file_holds::clear_orphaned_in(
                    tx,
                    &envelope.workspace_id,
                    &payload.version_id,
                    before_path,
                )?;
            }
        }
        bind_path_alias(
            tx,
            &envelope.workspace_id,
            &payload.version_id,
            &payload.payload_after_path,
            &payload.object_id,
        )?;
        let byte_length = match after_kind {
            ContentKind::Text => after_text
                .as_ref()
                .map(|text| text.len() as i64)
                .ok_or(SyncError::BlobInvalid)?,
            ContentKind::Binary => payload
                .payload_after_byte_length
                .unwrap_or(require_binary_blob(tx, &payload.payload_after_blob_sha256)?),
        };
        upsert_snapshot(tx, &envelope.workspace_id, payload, after_kind, byte_length)?;
        if mode.ordinary() {
            large_files::show_file_here_in_tx(
                tx,
                &envelope.workspace_id,
                &payload.version_id,
                &payload.object_id,
            )?;
            show_this_name_in_tx(
                tx,
                &envelope.workspace_id,
                &payload.version_id,
                &incoming_side(payload),
                envelope.recorded_at_ms,
            )?;
        }
        // The audited host settlement is now this owner's committed head.
        // Complete its matching binding even while the editor retains its lease.
        if owner_settlement.is_some()
            && !dohc_engine_domain::collection_record_id_mismatch_in_tx(
                tx,
                &envelope.workspace_id,
                &payload.version_id,
                std::slice::from_ref(&payload.payload_after_path),
            )
            .map_err(crate::ydoc_apply::map_domain_hard_error)?
        {
            tx.execute(
                "UPDATE collection_records SET adoption_state='adopted'
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND file_path=?4
                   AND adoption_state IN ('pending','pending-lossless')",
                params![
                    envelope.workspace_id,
                    payload.version_id,
                    payload.object_id,
                    payload.payload_after_path
                ],
            )
            .map_err(SyncError::persist)?;
        }

        let mut record_facts = None;
        if mode.ordinary() {
            if let Some((complete, decision)) = ydoc_decision.as_ref() {
                crate::ydoc_apply::apply_imported_text_head_in_tx(
                    tx,
                    complete,
                    decision,
                    &payload.payload_after_path,
                    after_text.as_deref().ok_or(SyncError::BlobInvalid)?,
                    envelope.recorded_at_ms,
                )?;
            } else {
                let resulting = match after_kind {
                    ContentKind::Text => crate::ResultingHead::Text {
                        path: &payload.payload_after_path,
                        text: after_text.as_deref().ok_or(SyncError::BlobInvalid)?,
                    },
                    ContentKind::Binary => crate::ResultingHead::BinaryOrAbsent,
                };
                match crate::reconcile_imported_resulting_head_in_tx(
                    tx,
                    &envelope.workspace_id,
                    &payload.version_id,
                    &payload.object_id,
                    resulting,
                    envelope.recorded_at_ms,
                ) {
                    // A head the lineage does not project would replace it,
                    // so a protected lineage holds the moment as its own,
                    // with the binding its decision named.
                    Err(
                        pending @ SyncError::RetryableState {
                            reason: "ydoc-resulting-head-pending",
                        },
                    ) => {
                        let Some(claim) = saved_on_replaced_claim(tx, envelope, payload)? else {
                            return Err(
                                protected.map_or(pending, SyncError::ReleasedLineageUnsettled)
                            );
                        };
                        return record_replaced_save(tx, envelope, payload, &claim, search_policy);
                    }
                    reconciled => reconciled?,
                }
            }
            // A frontmatter edit can replicate as a bare moment.append when
            // the sender journaled no ydoc.update. The materialized disk
            // write is a suppressed self-write, so no capture apply indexes
            // it later: a bound record's index must ride this transaction.
            if let Some(text) = after_text.as_deref() {
                // Moment-only edits diff the prior file snapshot. Owner
                // settlements preserve the visible draft over the checkpoint.
                // Unparseable frontmatter must still clear the index.
                let empty = || serde_json::Value::Object(serde_json::Map::new());
                let (mut frontmatter, provenance) =
                    dohc_engine_domain::collections::markdown_frontmatter_json_with_provenance(
                        text,
                    )
                    .unwrap_or_else(|| (empty(), Default::default()));
                let mut provenance = Some(provenance);
                let before_frontmatter = if let Some(owner) = &owner_settlement {
                    // The index follows the visible draft, including pending
                    // edits that this settled checkpoint does not contain.
                    let indexed = dohc_engine_domain::collections::indexed_collection_record_frontmatter_in_tx(
                        tx,
                        &envelope.workspace_id,
                        &payload.version_id,
                        &payload.object_id,
                    )
                    .map_err(crate::ydoc_apply::map_domain_hard_error)?;
                    if let Some(indexed_fields) = indexed.as_ref()
                        && (owner.pending_bytes > 0
                            || dohc_engine_collab::owner_outbox::draft::has_taken_edits_in(
                                tx,
                                &owner.binding,
                            )
                            .map_err(|error| match error {
                                dohc_engine_collab::OwnerOutboxError::Storage(error) => {
                                    SyncError::Storage(error)
                                }
                                other => SyncError::corrupt(other),
                            })?)
                    {
                        let key = DocKey::new(
                            &envelope.workspace_id,
                            &payload.version_id,
                            &payload.object_id,
                        )
                        .map_err(SyncError::corrupt)?;
                        let visible = dohc_engine_collab::load_doc_in(tx, &key)
                            .map_err(SyncError::corrupt)?;
                        let replayed = match dohc_engine_collab::owner_outbox::draft::apply_pending_to_checkpoint_in(
                            tx,
                            &owner.binding,
                            &visible,
                        ) {
                            Ok(()) => visible.frontmatter_provenance().ok(),
                            Err(dohc_engine_collab::OwnerOutboxError::Storage(error)) => {
                                return Err(error.into());
                            }
                            Err(_) => None,
                        };
                        frontmatter = if replayed.is_some() {
                            visible.frontmatter_json()
                        } else {
                            indexed_fields.clone()
                        };
                        provenance = replayed;
                    }
                    indexed.unwrap_or_else(empty)
                } else {
                    local
                        .as_ref()
                        .filter(|snapshot| snapshot.kind == ContentKind::Text)
                        .and_then(|snapshot| {
                            dohc_engine_domain::collections::markdown_frontmatter_json(
                                &snapshot.text,
                            )
                        })
                        .unwrap_or_else(empty)
                };
                record_facts = dohc_engine_domain::index_collection_frontmatter_apply_in_tx(
                    tx,
                    &envelope.workspace_id,
                    &payload.version_id,
                    &payload.object_id,
                    &before_frontmatter,
                    &frontmatter,
                    &before_frontmatter,
                    &frontmatter,
                    provenance.as_ref(),
                    Some(&envelope.origin_id),
                    None,
                    Some((&envelope.origin_id, envelope.origin_seq)),
                    envelope.recorded_at_ms,
                )
                .map_err(crate::ydoc_apply::map_domain_hard_error)?;
                if let Some(facts) = record_facts.as_mut() {
                    // verify_direct_write_author already checked this relay
                    // origin and the sole server-derived author together.
                    facts.shared_author = match payload.authors.as_deref() {
                        Some(
                            [
                                MomentAuthor::Named {
                                    user_id,
                                    grant_id,
                                    grant_generation,
                                },
                            ],
                        ) => Some(dohc_engine_domain::SharedChangeAuthor::Named {
                            user_id: user_id.clone(),
                            grant_id: grant_id.clone(),
                            grant_generation: *grant_generation,
                        }),
                        Some(
                            [
                                MomentAuthor::Link {
                                    identity:
                                        LinkMomentAuthor::Direct {
                                            grant_id,
                                            grant_generation,
                                            principal_id,
                                        },
                                },
                            ],
                        ) => Some(dohc_engine_domain::SharedChangeAuthor::Link {
                            grant_id: grant_id.clone(),
                            grant_generation: *grant_generation,
                            principal_id: principal_id.clone(),
                        }),
                        _ => None,
                    };
                }
            }
        }
        upsert_search_row(
            tx,
            &envelope.workspace_id,
            payload,
            after_kind,
            after_text.as_deref().unwrap_or(""),
            search_policy,
        )?;
        let mut materialization_changes = Vec::new();
        if active {
            // An answer can start from the side that is not the file here.
            let before_path = if answers_question {
                local.as_ref().map(|snapshot| snapshot.path.as_str())
            } else if payload.operation == "rename" {
                payload.payload_before_path.as_deref()
            } else {
                None
            };
            if let Some(before_path) = before_path
                && before_path != payload.payload_after_path
            {
                materialization_changes.push(MomentMaterializationChange {
                    version_id: payload.version_id.clone(),
                    path: before_path.to_owned(),
                    operation: "delete",
                    content_kind: after_kind.as_str(),
                });
            }
            materialization_changes.push(MomentMaterializationChange {
                version_id: payload.version_id.clone(),
                path: payload.payload_after_path.clone(),
                operation: "write",
                content_kind: after_kind.as_str(),
            });
        }
        if mode.ordinary() {
            record_materialization_changes(tx, envelope, &materialization_changes)?;
        }
        return Ok(MomentApplyResult {
            conflicts_opened: 0,
            materialization_changes,
            record_facts,
        });
    }

    if mode.ordinary()
        && conflicting_occupant.is_none()
        && let Some(claim) = merged_on_replaced_claim(tx, envelope, payload)?
    {
        return record_replaced_save(tx, envelope, payload, &claim, search_policy);
    }
    // A text settlement of the protected lineage's own document that would
    // open a conflict holds before the conflict writes anything: the conflict
    // would strand retained work no host could settle. An occupant's
    // conflict, or any other change, keeps its ordinary behaviour.
    if let Some(binding) = protected
        && payload.operation == "write"
        && after_kind == ContentKind::Text
        && payload.path == payload.payload_after_path
        && conflicting_occupant.is_none()
        && is_ydoc_settlement_moment_id(&payload.moment_id)
    {
        return Err(SyncError::ReleasedLineageUnsettled(binding));
    }
    ensure_file_object(tx, &envelope.workspace_id, payload)?;
    insert_moment(tx, &envelope.workspace_id, payload, &remote_before, true)?;
    let recorded_head = if ydoc_holds_current {
        select_snapshot_by_object(
            tx,
            &envelope.workspace_id,
            &payload.version_id,
            &payload.object_id,
        )?
    } else {
        None
    };
    let current_snapshot = recorded_head
        .as_ref()
        .or(local.as_ref())
        .or(conflicting_occupant.as_ref());
    if mode.ordinary()
        && payload.operation == "write"
        && conflicting_occupant.is_none()
        && let (Some(here), Some(text)) = (current_snapshot, after_text.as_deref())
        && let MomentBefore::Present(shared) = &remote_before
        && [&shared.path, &here.path]
            .iter()
            .all(|path| **path == payload.payload_after_path)
        && joined_without_a_clash(tx, envelope, payload, shared, here, text)?
    {
        return Ok(MomentApplyResult::default());
    }
    let current = current_snapshot.map_or_else(
        || {
            ConflictSide::absent(
                payload
                    .before_path
                    .as_deref()
                    .or(payload.payload_before_path.as_deref())
                    .unwrap_or(&payload.path),
            )
        },
        side_from_snapshot,
    );
    let incoming = incoming_side(payload);
    let base_moment_id = payload.before_latest_moment_id.as_deref();
    let local_root = local_branch_root(
        tx,
        &envelope.workspace_id,
        &payload.version_id,
        &payload.object_id,
        base_moment_id,
    )?;
    let conflict_id = sync_conflict_id(
        &envelope.workspace_id,
        &payload.version_id,
        &payload.object_id,
        base_moment_id,
        Some((local_root.as_deref(), Some(payload.moment_id.as_str()))),
    );
    let base = before_conflict_side(payload);
    let mut opened = open_or_coalesce(
        tx,
        &envelope.workspace_id,
        OpenConflict {
            version_id: &payload.version_id,
            anchor: CoalesceAnchor::SameObject {
                diverging_object_id: &payload.object_id,
                incoming_branch_base: base_moment_id,
                saved_by: Some((&envelope.origin_id, envelope.origin_seq)),
            },
            conflict_id: &conflict_id,
            path: &current.path,
            base: &base,
            current: &current,
            incoming: &incoming,
            recorded_at_ms: payload.recorded_at_ms,
        },
    )?;
    if ydoc_holds_current && opened > 0 {
        crate::ydoc_apply::record_ydoc_current_side_in_tx(
            tx,
            &conflict_id,
            envelope.origin_seq,
            envelope.recorded_at_ms,
        )?;
    }

    if let (Some(_), Some(occupant)) = (local.as_ref(), conflicting_occupant.as_ref()) {
        let occupancy_id = sync_conflict_id(
            &envelope.workspace_id,
            &payload.version_id,
            &occupant.object_id,
            Some(&occupant.latest_moment_id),
            Some((
                Some(occupant.latest_moment_id.as_str()),
                Some(payload.moment_id.as_str()),
            )),
        );
        let occupancy_base = ConflictSide::absent(&occupant.path);
        let occupancy_current = side_from_snapshot(occupant);
        opened += open_or_coalesce(
            tx,
            &envelope.workspace_id,
            OpenConflict {
                version_id: &payload.version_id,
                anchor: CoalesceAnchor::Occupancy {
                    occupant_object_id: &occupant.object_id,
                    incoming_branch_base: base_moment_id,
                },
                conflict_id: &occupancy_id,
                path: &occupant.path,
                base: &occupancy_base,
                current: &occupancy_current,
                incoming: &incoming,
                recorded_at_ms: payload.recorded_at_ms,
            },
        )?;
    }
    if mode.ordinary() {
        large_files::show_file_here_in_tx(
            tx,
            &envelope.workspace_id,
            &payload.version_id,
            &payload.object_id,
        )?;
    }
    Ok(MomentApplyResult {
        conflicts_opened: opened,
        materialization_changes: Vec::new(),
        record_facts: None,
    })
}

/// Whether the note here is exactly both computers' changes to the text they
/// shared, each to other words. The save that arrived then says nothing that
/// isn't here, so there is nothing to ask. Only a note is joined word by word,
/// and an open question about it shows this save.
fn joined_without_a_clash(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
    shared: &Snapshot,
    here: &Snapshot,
    text: &str,
) -> Result<bool, SyncError> {
    let (workspace, version, object) = (
        &envelope.workspace_id,
        &payload.version_id,
        &payload.object_id,
    );
    let key = DocKey::new(workspace, version, object).map_err(|_| SyncError::CoordinateDiverged)?;
    let marker = dohc_engine_collab::read_marker_in(tx, &key).map_err(SyncError::corrupt)?;
    if marker.is_none_or(|marker| marker.content_kind != dohc_engine_collab::ContentKind::Richdoc)
        || shared.kind != ContentKind::Text
        || crate::ydoc_apply::open_sync_conflict_for_object(tx, workspace, version, object)?
            .is_some()
    {
        return Ok(false);
    }
    // The save's edits came in since the save before it on that computer. This
    // computer's own text is from before the first of them.
    let mut log = tx
        .prepare(
            "SELECT origin_seq FROM replication_log INDEXED BY replication_ydoc_origin_document \
             WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq<?3 AND op_kind='ydoc.update' \
               AND json_extract(payload_json,'$.versionId')=?4 AND json_extract(payload_json,'$.objectId')=?5 \
               AND origin_seq>(SELECT IFNULL(MAX(origin_seq),-1) FROM replication_log \
                 INDEXED BY replication_log_moment_object \
                 WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq<?3 AND op_kind='moment.append' \
                   AND json_extract(payload_json,'$.versionId')=?4 AND json_extract(payload_json,'$.objectId')=?5) \
             ORDER BY origin_seq DESC",
        )
        .map_err(SyncError::corrupt)?;
    let (origin, seq) = (&envelope.origin_id, envelope.origin_seq);
    let edits = log
        .query_map(params![workspace, origin, seq, version, object], |row| {
            row.get(0)
        })
        .map_err(SyncError::corrupt)?;
    let (mut own, mut latest) = (None::<String>, Some(here.latest_moment_id.clone()));
    for edit in edits {
        let seq = edit.map_err(SyncError::corrupt)?;
        let join = crate::ydoc_apply::ydoc_apply_moment_id(&key, &here.path, origin, seq);
        let before = tx
            .query_row(
                "SELECT before_blob_sha256,before_latest_moment_id FROM moments \
                 WHERE workspace_id=?1 AND moment_id=?2",
                params![workspace, join],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        // An edit that changed no text here isn't in History.
        let Some(before) = before else { continue };
        if latest != Some(join) {
            return Ok(false);
        }
        (own, latest) = before;
    }
    let Some(own) = own else { return Ok(false) };
    let own = require_blob_text(tx, &own)?;
    Ok(dohc_engine_domain::holds_both_changes(
        &shared.text,
        &own,
        text,
        &here.text,
    ))
}

/// Show `current` in a question about this file's two names. A question about
/// an older version of this machine's own file can't be answered.
fn show_this_name_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    current: &ConflictSide,
    now_ms: i64,
) -> Result<(), SyncError> {
    // This file may be asked about once for each other name it has.
    let asked = tx
        .prepare(
            "SELECT conflict_id FROM conflicts WHERE workspace_id=?1 AND target_version_id=?2 \
               AND status='open' AND metadata_origin='sync' \
               AND current_exists=1 AND incoming_exists=1 \
               AND current_object_id=?3 AND incoming_object_id=?3 \
               AND current_path=?4 AND incoming_path<>?4",
        )
        .map_err(SyncError::corrupt)?
        .query_map(
            params![workspace_id, version_id, current.object_id, current.path],
            |row| row.get::<_, String>(0),
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    for conflict_id in asked {
        large_files::show_side_in_tx(
            tx,
            workspace_id,
            &conflict_id,
            ConflictRole::Current,
            current,
            now_ms,
        )?;
    }
    Ok(())
}

fn recorded_preimage_matches(
    tx: &Transaction<'_>,
    workspace: &str,
    payload: &MomentAppendPayload,
    snapshot: &Snapshot,
) -> Result<bool, SyncError> {
    if payload.before_present != "present"
        || payload.before_latest_moment_id.as_deref() == Some(snapshot.latest_moment_id.as_str())
        || payload.before_object_id.as_deref() != Some(snapshot.object_id.as_str())
        || payload.before_version_id.as_deref() != Some(payload.version_id.as_str())
        || payload.before_path.as_deref() != Some(snapshot.path.as_str())
        || payload.before_blob_sha256.as_deref() != Some(snapshot.digest.as_str())
        || ContentKind::from_wire(payload.before_content_kind.as_deref()) != snapshot.kind
    {
        return Ok(false);
    }
    // A history-only predecessor never became the head. Its successor adopts
    // the equal local preimage so rollback still returns to the actual head.
    // An open conflict still holds the predecessor for the person to review.
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM moments m WHERE m.workspace_id=?1 AND m.moment_id=?2 \
         AND m.version_id=?3 AND m.object_id=?4 AND m.operation IN ('write','rename') AND m.sync_record_only=1 \
         AND m.payload_after_path=?5 AND m.payload_after_content_kind=?6 AND m.payload_after_blob_sha256=?7 \
         AND NOT EXISTS(SELECT 1 FROM conflicts c WHERE c.workspace_id=m.workspace_id \
           AND c.status='open' AND c.incoming_latest_moment_id=m.moment_id))",
        params![workspace,payload.before_latest_moment_id,payload.version_id,payload.object_id,
            snapshot.path,snapshot.kind.as_str(),snapshot.digest],
        |row| row.get(0),
    ).map_err(SyncError::corrupt)
}

fn origin_update_is_on_live_claim(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
    live_claim: &str,
) -> Result<bool, SyncError> {
    // Select the latest coordinate from the covering index, then read one
    // primary-key row. Refusal and claim checks cannot select an older update.
    let claim: Option<String> = tx.query_row(
        "SELECT json_extract(r.payload_json,'$.lineageClaimId') FROM \
         replication_log r \
         JOIN ydoc_docs d ON d.workspace_id=?1 AND d.version_id=?3 AND d.object_id=?4 \
         WHERE r.workspace_id=?1 AND r.origin_id=?2 AND r.origin_seq=(\
           SELECT MAX(origin_seq) FROM replication_log INDEXED BY replication_ydoc_origin_document \
           WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq<?5 AND op_kind='ydoc.update' \
             AND json_extract(payload_json,'$.versionId')=?3 AND json_extract(payload_json,'$.objectId')=?4) \
           AND r.apply_disposition='applied' AND d.lineage_claim_status='exact' \
           AND json_extract(r.payload_json,'$.lineageClaimId')=d.lineage_claim_id \
           AND d.lineage_claim_id=?6 AND d.content_kind IN ('plaintext','richdoc') \
           AND NOT EXISTS (SELECT 1 FROM ydoc_deferred_updates p \
             WHERE p.workspace_id=?1 AND p.version_id=?3 AND p.object_id=?4 AND p.lineage_claim_id IS NOT ?6)",
        params![envelope.workspace_id,envelope.origin_id,payload.version_id,payload.object_id,envelope.origin_seq,live_claim],
        |row| row.get(0),
    ).optional().map_err(SyncError::corrupt)?.flatten();
    Ok(claim.is_some())
}

/// Whether `envelope` comes from one of the owner's devices, and `payload`'s
/// note is bound to a live session here whose accepted text is `text`. Only
/// a storage failure is an error: the checks after this one decide every
/// other answer the binding gives.
fn live_text_is(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
    text: &str,
) -> Result<bool, SyncError> {
    if !crate::owner_private::owner_device_origin(&envelope.origin_id) {
        return Ok(false);
    }
    let key = DocKey::new(
        &envelope.workspace_id,
        &payload.version_id,
        &payload.object_id,
    )
    .map_err(|_| SyncError::CoordinateDiverged)?;
    match crate::ydoc_apply::observed_owner_projection_in_tx(tx, &key, &payload.payload_after_path)
    {
        Ok(Some((_, accepted))) => Ok(accepted == text),
        Ok(None) => Ok(false),
        Err(SyncError::Storage(error)) => Err(SyncError::Storage(error)),
        Err(_) => Ok(false),
    }
}

/// The relay's answer to the owner queue entry a device's edit joined.
enum DeviceUpdateAnswer {
    Pending,
    Accepted,
    Refused,
}

/// The relay's answer to the owner queue entry that `payload`'s edit joined,
/// or `None` when it joined none. Reading an answer removes its row, unless
/// the change that reads it rolls back.
fn take_device_update_answer(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
    after_kind: ContentKind,
) -> Result<Option<DeviceUpdateAnswer>, SyncError> {
    if payload.operation != "write"
        || after_kind != ContentKind::Text
        || payload.path != payload.payload_after_path
    {
        return Ok(None);
    }
    let found: Option<(bool, bool)> = tx
        .query_row(
            "SELECT COALESCE(e.accepted_receipt_json IS NOT NULL,0),COALESCE(e.pending=1,0) \
             FROM live_device_update_covers c LEFT JOIN owner_ydoc_outbox_entries e \
               ON e.delivery_id=c.delivery_id \
             WHERE c.workspace_id=?1 AND c.update_origin_id=?2 AND c.moment_id=?3 \
               AND c.version_id=?4 AND c.object_id=?5",
            params![
                envelope.workspace_id,
                envelope.origin_id,
                payload.moment_id,
                payload.version_id,
                payload.object_id
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let answer = match found {
        None => return Ok(None),
        Some((true, _)) => DeviceUpdateAnswer::Accepted,
        Some((false, true)) => return Ok(Some(DeviceUpdateAnswer::Pending)),
        // Refused, or gone without a receipt.
        Some((false, false)) => DeviceUpdateAnswer::Refused,
    };
    tx.execute(
        "DELETE FROM live_device_update_covers \
         WHERE workspace_id=?1 AND update_origin_id=?2 AND moment_id=?3",
        params![envelope.workspace_id, envelope.origin_id, payload.moment_id],
    )
    .map_err(SyncError::persist)?;
    Ok(Some(answer))
}

fn holds_earlier_lineage_artifact(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
    live_claim: Option<&str>,
) -> Result<bool, SyncError> {
    if let Some(claim) = live_claim {
        return origin_update_is_on_live_claim(tx, envelope, payload, claim);
    }
    // The ordered origin log identifies the claim this artifact follows.
    // Never use equal bytes from a replaced or independently claimed base.
    let claim: Option<String> = tx.query_row(
        "SELECT json_extract(r.payload_json,'$.lineageClaimId') FROM replication_log r \
         JOIN ydoc_docs d ON d.workspace_id=r.workspace_id AND d.version_id=?3 AND d.object_id=?4 \
         WHERE r.workspace_id=?1 AND r.origin_id=?2 AND r.origin_seq<?5 \
           AND r.op_kind='ydoc.update' AND json_extract(r.payload_json,'$.versionId')=?3 \
           AND json_extract(r.payload_json,'$.objectId')=?4 \
           AND r.origin_seq=(SELECT MAX(prior.origin_seq) FROM replication_log prior \
             WHERE prior.workspace_id=r.workspace_id AND prior.origin_id=r.origin_id AND prior.origin_seq<?5 \
               AND prior.op_kind='ydoc.update' AND json_extract(prior.payload_json,'$.versionId')=?3 \
               AND json_extract(prior.payload_json,'$.objectId')=?4) \
           AND d.lineage_claim_status='exact' \
           AND json_extract(r.payload_json,'$.lineageClaimId')=d.lineage_claim_id \
           AND NOT EXISTS (SELECT 1 FROM replication_pending_refusals p \
             WHERE p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id AND p.origin_seq=r.origin_seq) \
         ORDER BY r.origin_seq DESC LIMIT 1",
        params![envelope.workspace_id,envelope.origin_id,payload.version_id,payload.object_id,envelope.origin_seq],
        |row| row.get(0),
    ).optional().map_err(SyncError::corrupt)?.flatten();
    let Some(claim) = claim else {
        return Ok(false);
    };
    let held: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM moments m JOIN replication_log r \
           ON r.workspace_id=m.workspace_id AND r.op_kind='moment.append' \
             AND json_extract(r.payload_json,'$.momentId')=m.moment_id \
         WHERE m.workspace_id=?1 AND m.version_id=?2 AND m.object_id=?3 AND m.operation='write' \
           AND m.payload_after_path=?4 AND m.payload_after_content_kind=?5 AND m.payload_after_blob_sha256=?6 \
           AND NOT EXISTS(SELECT 1 FROM conflicts c WHERE c.workspace_id=m.workspace_id \
             AND c.incoming_latest_moment_id=m.moment_id) \
           AND ?7=(SELECT json_extract(u.payload_json,'$.lineageClaimId') FROM replication_log u \
             WHERE u.workspace_id=r.workspace_id AND u.origin_id=r.origin_id AND u.origin_seq<r.origin_seq \
               AND u.op_kind='ydoc.update' AND json_extract(u.payload_json,'$.versionId')=?2 \
               AND json_extract(u.payload_json,'$.objectId')=?3 ORDER BY u.origin_seq DESC LIMIT 1))",
        params![envelope.workspace_id,payload.version_id,payload.object_id,payload.payload_after_path,
            ContentKind::from_wire(payload.payload_after_content_kind.as_deref()).as_str(),payload.payload_after_blob_sha256,claim],
        |row| row.get(0),
    ).map_err(SyncError::corrupt)?;
    if held {
        return Ok(true);
    }
    let key = DocKey::new(
        &envelope.workspace_id,
        &payload.version_id,
        &payload.object_id,
    )
    .map_err(|_| SyncError::CoordinateDiverged)?;
    let content_kind =
        ContentKind::from_wire(payload.payload_after_content_kind.as_deref()).as_str();
    let candidate_moments: std::collections::HashSet<String> = {
        let mut moments_stmt = tx
            .prepare_cached(
                "SELECT moment_id FROM moments WHERE workspace_id=?1 AND version_id=?2 \
                 AND object_id=?3 AND operation='write' AND COALESCE(sync_record_only,0)=0 \
                 AND payload_after_path=?4 AND payload_after_content_kind=?5 \
                 AND payload_after_blob_sha256=?6 AND moment_id GLOB 'moment-ydoc-apply-*'",
            )
            .map_err(SyncError::corrupt)?;
        moments_stmt
            .query_map(
                params![
                    envelope.workspace_id,
                    payload.version_id,
                    payload.object_id,
                    payload.payload_after_path,
                    content_kind,
                    payload.payload_after_blob_sha256
                ],
                |row| row.get::<_, String>(0),
            )
            .map_err(SyncError::corrupt)?
            .collect::<Result<std::collections::HashSet<_>, _>>()
            .map_err(SyncError::corrupt)?
    };
    if candidate_moments.is_empty() {
        return Ok(false);
    }
    let mut stmt = tx
        .prepare_cached(
            "SELECT origin_id,origin_seq,json_extract(payload_json,'$.path') FROM replication_log \
         WHERE workspace_id=?1 AND op_kind='ydoc.update' \
           AND json_extract(payload_json,'$.versionId')=?2 \
           AND json_extract(payload_json,'$.objectId')=?3 \
           AND json_extract(payload_json,'$.lineageClaimId')=?4",
        )
        .map_err(SyncError::corrupt)?;
    let rows = stmt
        .query_map(
            params![
                envelope.workspace_id,
                payload.version_id,
                payload.object_id,
                claim
            ],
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
        let (origin, seq, logged_path) = row.map_err(SyncError::corrupt)?;
        let id = crate::ydoc_apply::ydoc_apply_moment_id(&key, &logged_path, &origin, seq);
        if candidate_moments.contains(&id) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn record_replaced_save(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
    claim: &str,
    search_policy: Option<&SearchPolicySnapshot>,
) -> Result<MomentApplyResult, SyncError> {
    tx.execute_batch("ROLLBACK TO moment_resulting_head; RELEASE moment_resulting_head")
        .map_err(SyncError::persist)?;
    ensure_file_object(tx, &envelope.workspace_id, payload)?;
    let before = moment_before_from_payload(tx, payload)?;
    insert_moment(tx, &envelope.workspace_id, payload, &before, true)?;
    let hidden: Option<(String, Option<String>)> = tx.query_row(
        "SELECT b.text,m.author_json FROM blobs b JOIN moments m ON m.workspace_id=?1 AND m.moment_id=?7 WHERE b.sha256=?6 \
           AND NOT EXISTS(SELECT 1 FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND (object_id=?3 OR path=?4) AND blob_sha256=?6) \
           AND NOT EXISTS(SELECT 1 FROM ydoc_inactive_lineages WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
             AND lineage_claim_id=?5 AND last_surfaced_projection_sha256=?6)",
        params![envelope.workspace_id, payload.version_id, payload.object_id, payload.path, claim,
            payload.payload_after_blob_sha256, payload.moment_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(SyncError::corrupt)?;
    if let Some((text, authors)) = hidden {
        let authors = crate::settlement_publication::admitted_moment_authors(envelope)?
            .or_else(|| authors.and_then(|json| serde_json::from_str(&json).ok()))
            .and_then(|authors| unflagged_authors(&authors));
        let key = DocKey::new(
            &envelope.workspace_id,
            &payload.version_id,
            &payload.object_id,
        )
        .map_err(|_| SyncError::CoordinateDiverged)?;
        crate::ydoc_recovery::recover_inactive_projection_in_tx(
            tx,
            &key,
            &payload.path,
            claim,
            &text,
            None,
            &payload.payload_after_blob_sha256,
            authors.as_deref(),
            envelope.recorded_at_ms,
            search_policy,
        )?;
    }
    Ok(MomentApplyResult {
        conflicts_opened: 0,
        materialization_changes: Vec::new(),
        record_facts: None,
    })
}

fn unflagged_authors(authors: &serde_json::Value) -> Option<String> {
    let mut kept = authors.as_array()?.clone();
    kept.retain(|author| !matches!(author["kind"].as_str(), Some("public" | "named" | "link")));
    for author in kept.iter_mut().filter_map(serde_json::Value::as_object_mut) {
        author.remove("humanName");
    }
    (!kept.is_empty()).then(|| serde_json::Value::Array(kept).to_string())
}

fn merged_on_replaced_claim(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
) -> Result<Option<String>, SyncError> {
    let Some(claim) = saved_on_replaced_claim(tx, envelope, payload)? else {
        return Ok(None);
    };
    if envelope.payload["settlementReference"]["record"]["binding"]["lineageClaimId"].is_string()
        || payload.moment_id.starts_with("moment-ydoc-apply-")
    {
        return Ok(Some(claim));
    }
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM replication_log INDEXED BY replication_ydoc_origin_document \
           WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq<?5 AND op_kind='ydoc.update' \
             AND json_extract(payload_json,'$.versionId')=?3 AND json_extract(payload_json,'$.objectId')=?4 \
             AND apply_disposition='applied' \
             AND origin_seq>(SELECT COALESCE(MAX(origin_seq),-1) FROM replication_log INDEXED BY replication_log_moment_object \
               WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq<?5 AND op_kind='moment.append' \
                 AND json_extract(payload_json,'$.versionId')=?3 AND json_extract(payload_json,'$.objectId')=?4))",
        params![envelope.workspace_id, envelope.origin_id, payload.version_id, payload.object_id,
            envelope.origin_seq],
        |row| row.get::<_, bool>(0),
    )
    .map(|merged| merged.then_some(claim))
    .map_err(SyncError::corrupt)
}

fn saved_on_replaced_claim(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
) -> Result<Option<String>, SyncError> {
    if !is_ydoc_settlement_moment_id(&payload.moment_id)
        || payload.operation != "write"
        || payload.path != payload.payload_after_path
        || ContentKind::from_wire(payload.payload_after_content_kind.as_deref())
            != ContentKind::Text
    {
        return Ok(None);
    }
    let replaced = |claim: &str| -> Result<Option<String>, SyncError> {
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_inactive_lineages i JOIN ydoc_docs d \
               ON d.workspace_id=i.workspace_id AND d.version_id=i.version_id AND d.object_id=i.object_id \
               AND d.lineage_claim_status='exact' AND d.lineage_claim_id<>i.lineage_claim_id \
             WHERE i.workspace_id=?1 AND i.version_id=?2 AND i.object_id=?3 AND i.lineage_claim_id=?4)",
            params![envelope.workspace_id, payload.version_id, payload.object_id, claim],
            |row| row.get::<_, bool>(0),
        )
        .map(|found| found.then(|| claim.to_owned()))
        .map_err(SyncError::corrupt)
    };
    if let Some(claim) =
        envelope.payload["settlementReference"]["record"]["binding"]["lineageClaimId"].as_str()
    {
        return replaced(claim);
    }
    if payload.moment_id.starts_with("moment-ydoc-apply-") {
        let key = DocKey::new(
            &envelope.workspace_id,
            &payload.version_id,
            &payload.object_id,
        )
        .map_err(|_| SyncError::CoordinateDiverged)?;
        let mut stmt = tx
            .prepare(
                "SELECT origin_id,origin_seq,json_extract(payload_json,'$.path'), \
                 json_extract(payload_json,'$.lineageClaimId') FROM replication_log \
                 WHERE workspace_id=?1 AND op_kind='ydoc.update' AND apply_disposition='applied' \
                   AND json_extract(payload_json,'$.versionId')=?2 AND json_extract(payload_json,'$.objectId')=?3",
            )
            .map_err(SyncError::corrupt)?;
        let rows = stmt
            .query_map(
                params![envelope.workspace_id, payload.version_id, payload.object_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .map_err(SyncError::corrupt)?;
        for row in rows {
            let (origin, seq, path, claim) = row.map_err(SyncError::corrupt)?;
            if crate::ydoc_apply::ydoc_apply_moment_id(&key, &path, &origin, seq)
                == payload.moment_id
            {
                return replaced(&claim);
            }
        }
        return Ok(None);
    }
    let claim: Option<String> = tx
        .query_row(
            "SELECT json_extract(payload_json,'$.lineageClaimId') FROM replication_log \
             WHERE workspace_id=?1 AND origin_id=?2 AND apply_disposition='applied' AND origin_seq=(\
               SELECT MAX(origin_seq) FROM replication_log INDEXED BY replication_ydoc_origin_document \
               WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq<?5 AND op_kind='ydoc.update' \
                 AND json_extract(payload_json,'$.versionId')=?3 AND json_extract(payload_json,'$.objectId')=?4)",
            params![envelope.workspace_id, envelope.origin_id, payload.version_id, payload.object_id,
                envelope.origin_seq],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .flatten();
    claim.map_or(Ok(None), |claim| replaced(&claim))
}

fn origin_settled_on_held_claim(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
) -> Result<bool, SyncError> {
    if !is_ydoc_settlement_moment_id(&payload.moment_id)
        || payload.path != payload.payload_after_path
        || ContentKind::from_wire(payload.payload_after_content_kind.as_deref())
            != ContentKind::Text
    {
        return Ok(false);
    }
    let claim: Option<String> = tx
        .query_row(
            "SELECT lineage_claim_id FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_status='exact'",
            params![envelope.workspace_id, payload.version_id, payload.object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .flatten();
    let Some(claim) = claim else {
        return Ok(false);
    };
    if !origin_update_is_on_live_claim(tx, envelope, payload, &claim)? {
        return Ok(false);
    }
    let missing_edits: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates \
               WHERE workspace_id=?1 AND version_id=?3 AND object_id=?4) \
             OR EXISTS(SELECT 1 FROM replication_log INDEXED BY replication_ydoc_origin_document \
               WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq<?5 AND op_kind='ydoc.update' \
                 AND json_extract(payload_json,'$.versionId')=?3 AND json_extract(payload_json,'$.objectId')=?4 \
                 AND apply_disposition='refused' AND json_extract(payload_json,'$.lineageClaimId')=?6)",
            params![envelope.workspace_id, envelope.origin_id, payload.version_id, payload.object_id,
                envelope.origin_seq, claim],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    Ok(!missing_edits)
}

fn freeze_incoming_scene_delete_authority(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
) -> Result<(), SyncError> {
    if ContentKind::from_wire(payload.before_content_kind.as_deref()) != ContentKind::Text {
        return Ok(());
    }
    let key = dohc_engine_collab::DocKey::new(
        &envelope.workspace_id,
        &payload.version_id,
        &payload.object_id,
    )
    .map_err(|_| SyncError::InvalidInput {
        reason: "moment.append scene delete identity is invalid",
    })?;
    dohc_engine_collab::freeze_scene_asset_delete_authority_in_tx(tx, &key, &payload.moment_id)
        .map(|_| ())
        .map_err(|error| match error {
            dohc_engine_collab::CollabError::Storage(error) => SyncError::Storage(error),
            dohc_engine_collab::CollabError::MissingDependencies => SyncError::RetryableState {
                reason: "scene asset authority is waiting for the complete Y.Doc lineage",
            },
            _ => SyncError::CoordinateDiverged,
        })
}

pub(crate) fn conflict_effect_owner(
    payload: &MomentAppendPayload,
) -> Result<Option<ConflictEffectOwner>, SyncError> {
    match (&payload.conflict_id, payload.conflict_effect_index) {
        (None, None) => Ok(None),
        (Some(conflict_id), Some(effect_index)) if !conflict_id.is_empty() => {
            Ok(Some(ConflictEffectOwner {
                conflict_id: conflict_id.clone(),
                effect_index,
            }))
        }
        _ => Err(SyncError::InvalidInput {
            reason: "moment.append conflict owner tag is incomplete",
        }),
    }
}

pub(crate) fn apply_conflict_parent_shadow_in_tx(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    shadow: &serde_json::Value,
    search_policy: Option<&SearchPolicySnapshot>,
) -> Result<MomentApplyResult, SyncError> {
    let (payload, _) = parse_tagged_shadow(
        shadow,
        "conflict.resolve moment shadow is malformed",
        "conflict.resolve moment shadow has no owner",
    )?;
    apply_moment_append(
        tx,
        envelope,
        &payload,
        search_policy,
        MomentApplyMode::ConflictParent,
        false,
        None,
        None,
    )
}

/// Adopt a reviewed text result after its parent validated the head and lineage.
pub(crate) fn adopt_conflict_parent_text_result_in_tx(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    shadow: &serde_json::Value,
    search_policy: Option<&SearchPolicySnapshot>,
    local_preimage: bool,
) -> Result<Vec<MomentMaterializationChange>, SyncError> {
    let (payload, _) = parse_tagged_shadow(
        shadow,
        "conflict.resolve write is malformed",
        "conflict.resolve write has no owner",
    )?;
    if payload.operation != "write"
        || ContentKind::from_wire(payload.payload_after_content_kind.as_deref())
            != ContentKind::Text
    {
        return Err(SyncError::InvalidInput {
            reason: "reviewed lineage result must be a text write",
        });
    }
    let text = require_blob_text(tx, &payload.payload_after_blob_sha256)?;
    if local_preimage {
        let local = select_snapshot_by_object(
            tx,
            &envelope.workspace_id,
            &payload.version_id,
            &payload.object_id,
        )?;
        let before = local.map_or_else(
            || moment_before_from_payload(tx, &payload),
            |snapshot| Ok(MomentBefore::Present(Box::new(snapshot))),
        )?;
        record_conflict_parent_shadow_with_preimage_in_tx(
            tx,
            &envelope.workspace_id,
            shadow,
            Some(&before),
        )?;
    }
    // Deleting the note here removed its path, and the kept copy needs it back.
    bind_path_alias(
        tx,
        &envelope.workspace_id,
        &payload.version_id,
        &payload.payload_after_path,
        &payload.object_id,
    )?;
    upsert_snapshot(
        tx,
        &envelope.workspace_id,
        &payload,
        ContentKind::Text,
        text.len() as i64,
    )?;
    tx.execute(
        "UPDATE moments SET sync_record_only=NULL WHERE workspace_id=?1 AND moment_id=?2",
        params![envelope.workspace_id, payload.moment_id],
    )
    .map_err(SyncError::persist)?;
    upsert_search_row(
        tx,
        &envelope.workspace_id,
        &payload,
        ContentKind::Text,
        &text,
        search_policy,
    )?;
    Ok(
        is_active_version(tx, &envelope.workspace_id, &payload.version_id)?
            .then_some(MomentMaterializationChange {
                version_id: payload.version_id,
                path: payload.payload_after_path,
                operation: "write",
                content_kind: "text",
            })
            .into_iter()
            .collect(),
    )
}

pub(crate) fn record_conflict_parent_shadows_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    shadows: &[serde_json::Value],
) -> Result<(), SyncError> {
    for shadow in shadows {
        record_conflict_parent_shadow_with_preimage_in_tx(tx, workspace_id, shadow, None)?;
    }
    Ok(())
}

fn record_conflict_parent_shadow_with_preimage_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    shadow: &serde_json::Value,
    local_before: Option<&MomentBefore>,
) -> Result<(), SyncError> {
    let (payload, owner) = parse_tagged_shadow(
        shadow,
        "conflict.resolve moment shadow is malformed",
        "conflict.resolve moment shadow has no owner",
    )?;
    require_version(tx, workspace_id, &payload.version_id)?;
    let duplicate: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM moments WHERE workspace_id=?1 AND moment_id=?2) \
             OR EXISTS(SELECT 1 FROM secret_moments WHERE workspace_id=?1 AND moment_id=?2)",
            params![workspace_id, payload.moment_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if duplicate {
        let stored_moment: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM moments WHERE workspace_id=?1 AND moment_id=?2)",
                params![workspace_id, payload.moment_id],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
        if !stored_moment {
            return Err(SyncError::CoordinateDiverged);
        }
        let durable = crate::conflict_resolve_v1::durable_effect_shadow_in_tx(
            tx,
            workspace_id,
            &payload.moment_id,
            &owner.conflict_id,
            owner.effect_index,
        )?;
        if durable == *shadow {
            return Ok(());
        }
        return Err(SyncError::CoordinateDiverged);
    }
    validate_payload_sides(tx, &payload)?;
    let remote_before = moment_before_from_payload(tx, &payload)?;
    ensure_file_object(tx, workspace_id, &payload)?;
    insert_moment(
        tx,
        workspace_id,
        &payload,
        local_before.unwrap_or(&remote_before),
        local_before.is_none(),
    )
}

pub(crate) fn validate_tagged_shadow_payload(
    value: &serde_json::Value,
) -> Result<ConflictEffectOwner, SyncError> {
    parse_tagged_shadow(
        value,
        "moment.append payload is malformed",
        "moment.append has no conflict owner tag",
    )
    .map(|(_, owner)| owner)
}

fn parse_tagged_shadow(
    value: &serde_json::Value,
    malformed_reason: &'static str,
    missing_owner_reason: &'static str,
) -> Result<(MomentAppendPayload, ConflictEffectOwner), SyncError> {
    let payload: MomentAppendPayload =
        Deserialize::deserialize(value).map_err(|_| SyncError::InvalidInput {
            reason: malformed_reason,
        })?;
    validate_payload_bounds(&payload)?;
    validate_payload(&payload)?;
    let owner = conflict_effect_owner(&payload)?.ok_or(SyncError::InvalidInput {
        reason: missing_owner_reason,
    })?;
    Ok((payload, owner))
}

fn equivalent_ydoc_settlement_preimage(snapshot: &Snapshot, payload: &MomentAppendPayload) -> bool {
    snapshot.kind == ContentKind::Text
        && is_ydoc_settlement_moment_id(&snapshot.latest_moment_id)
        && payload
            .before_latest_moment_id
            .as_deref()
            .is_some_and(is_ydoc_settlement_moment_id)
        && payload.before_object_id.as_deref() == Some(snapshot.object_id.as_str())
        && payload.before_version_id.as_deref() == Some(payload.version_id.as_str())
        && payload.before_path.as_deref() == Some(snapshot.path.as_str())
        && payload.before_blob_sha256.as_deref() == Some(snapshot.digest.as_str())
        && ContentKind::from_wire(payload.before_content_kind.as_deref()) == snapshot.kind
        && payload.payload_before_path.as_deref() == Some(snapshot.path.as_str())
        && payload.payload_before_blob_sha256.as_deref() == Some(snapshot.digest.as_str())
        && ContentKind::from_wire(payload.payload_before_content_kind.as_deref()) == snapshot.kind
}

/// A bound owner never settles its own file: the admitted host's settlement is
/// the only way its accepted state reaches disk, so an open owner editor does
/// not defer that settlement. `apply_moment_append` still checks it against the
/// owner's native accepted state. A failed lookup keeps the live deferral.
pub(crate) fn is_bound_owner(conn: &rusqlite::Connection, key: &DocKey) -> bool {
    matches!(
        dohc_engine_collab::owner_outbox::draft::descriptor_for_key_in(conn, key),
        Ok(Some(_))
    )
}

pub(crate) fn is_active_version(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
) -> Result<bool, SyncError> {
    let active: Option<String> = tx
        .query_row(
            "SELECT COALESCE( \
               (SELECT version_id FROM active_versions WHERE workspace_id=?1), \
               (SELECT main_version_id FROM versioned_workspaces WHERE workspace_id=?1) \
             )",
            [workspace_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    Ok(active.as_deref() == Some(version_id))
}

fn validate_payload(payload: &MomentAppendPayload) -> Result<(), SyncError> {
    if !matches!(payload.operation.as_str(), "write" | "rename" | "delete")
        || !matches!(
            payload.before_present.as_str(),
            "absent" | "null" | "present"
        )
        || payload.version_id.is_empty()
        || payload.path.is_empty()
        || payload.payload_after_path.is_empty()
        || !valid_replicated_origin(&payload.metadata.origin)
        || payload
            .before_metadata
            .as_ref()
            .is_some_and(|metadata| !valid_replicated_origin(&metadata.origin))
        || payload.authors.as_ref().is_some_and(|authors| {
            // The relay mints a public or named author alone.
            authors.is_empty()
                || (authors.len() > 1
                    && authors.iter().any(|author| {
                        matches!(
                            author,
                            MomentAuthor::Public { .. }
                                | MomentAuthor::Named { .. }
                                | MomentAuthor::Link {
                                    identity: LinkMomentAuthor::Direct { .. }
                                }
                        )
                    }))
        })
        || payload.authors.iter().flatten().any(|author| match author {
            MomentAuthor::Unattributed {} => false,
            MomentAuthor::Agent {
                agent_id,
                on_behalf_of,
                agent_run_id,
                ..
            } => {
                agent_id.is_empty()
                    || on_behalf_of.as_ref().is_some_and(String::is_empty)
                    || agent_run_id.as_ref().is_some_and(String::is_empty)
            }
            MomentAuthor::Human {
                human_id,
                human_name,
                on_behalf_of,
            } => {
                human_id.is_empty()
                    || human_name.as_ref().is_some_and(|name| {
                        name.is_empty() || name.len() > dohc_engine_domain::MAX_AUTHOR_FIELD_BYTES
                    })
                    || on_behalf_of.as_ref().is_some_and(String::is_empty)
            }
            MomentAuthor::Public {
                principal_id,
                grant_id,
            } => [principal_id, grant_id]
                .iter()
                .any(|v| v.is_empty() || v.len() > 500),
            MomentAuthor::Named {
                user_id,
                grant_id,
                grant_generation,
            } => {
                [user_id, grant_id]
                    .iter()
                    .any(|v| v.is_empty() || v.len() > 500)
                    || *grant_generation < 1
            }
            MomentAuthor::Link {
                identity:
                    LinkMomentAuthor::Direct {
                        grant_id,
                        grant_generation,
                        principal_id,
                    },
            } => {
                [grant_id, principal_id]
                    .iter()
                    .any(|v| v.is_empty() || v.len() > 500)
                    || *grant_generation < 1
            }
            MomentAuthor::Link {
                identity:
                    LinkMomentAuthor::Live {
                        public_principal_id,
                        label,
                    },
            } => [public_principal_id, label].iter().any(|value| {
                value.is_empty() || value.len() > dohc_engine_domain::MAX_AUTHOR_FIELD_BYTES
            }),
            MomentAuthor::Automation {
                automation_id,
                on_behalf_of,
                depth,
            } => {
                automation_id.is_empty()
                    || on_behalf_of.as_ref().is_some_and(String::is_empty)
                    || *depth > dohc_engine_domain::MAX_CHANGE_ATTRIBUTION_DEPTH
            }
        })
    {
        return Err(SyncError::InvalidInput {
            reason: "moment.append payload is invalid",
        });
    }
    match (
        payload.payload_before_path.as_deref(),
        payload.payload_before_blob_sha256.as_deref(),
    ) {
        (None, None) => {}
        (Some(path), Some(sha)) if !path.is_empty() && !sha.is_empty() => {}
        _ => {
            return Err(SyncError::InvalidInput {
                reason: "moment.append payload-before path and digest must appear together",
            });
        }
    }
    validate_every_path_field(payload)?;
    Ok(())
}

/// The owner's own check on the direct lane (ADR 0013). A named or link
/// author and the relay's `relay:collection-file:<grantId>` origin travel only
/// together, with the same grant, and write only a Collection's own files.
fn verify_direct_write_author(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
) -> Result<(), SyncError> {
    if let Some(agent) = envelope
        .origin_id
        .strip_prefix(PERSONAL_COLLECTION_ORIGIN_PREFIX)
    {
        return verify_personal_collection_author(tx, envelope, payload, agent);
    }
    // Only the relay writes a personal agent's moments, from its own origin.
    // An accepted settlement's authors were cleared before this check.
    if payload.authors.iter().flatten().any(|author| {
        matches!(author, MomentAuthor::Agent { agent_id, .. }
            if agent_id.starts_with(dohc_engine_domain::chats::PERSONAL_AGENT_ID_PREFIX))
    }) {
        return Err(SyncError::InvalidInput {
            reason: "personal agent author requires its relay personal-collection origin",
        });
    }
    let lane_grant = envelope
        .origin_id
        .strip_prefix(COLLECTION_FILE_ORIGIN_PREFIX);
    let (author_grant, author_keys): (Option<&str>, &[&str]) = match payload.authors.as_deref() {
        Some([MomentAuthor::Named { grant_id, .. }]) => (
            Some(grant_id.as_str()),
            &["kind", "userId", "grantId", "grantGeneration"],
        ),
        Some(
            [
                MomentAuthor::Link {
                    identity: LinkMomentAuthor::Direct { grant_id, .. },
                },
            ],
        ) => (
            Some(grant_id.as_str()),
            &["kind", "grantId", "grantGeneration", "principalId"],
        ),
        _ => (None, &[]),
    };
    // Deserializing drops unknown fields, but the replication log keeps the
    // payload as it arrived. So a claimed name, a user on a link author, or
    // a credential never rides a direct write in.
    if author_grant.is_some()
        && !envelope
            .payload
            .get("authors")
            .and_then(serde_json::Value::as_array)
            .filter(|authors| authors.len() == 1)
            .and_then(|authors| authors[0].as_object())
            .is_some_and(|author| {
                author.len() == author_keys.len()
                    && author_keys.iter().all(|key| author.contains_key(*key))
            })
    {
        return Err(SyncError::InvalidInput {
            reason: "direct-write author carries only its own fields",
        });
    }
    match (lane_grant, author_grant) {
        (None, None) => return Ok(()),
        (Some(lane), Some(author)) if lane == author => {}
        _ => {
            return Err(SyncError::InvalidInput {
                reason: "direct-write author requires its grant's relay collection-file origin",
            });
        }
    }
    // A version this device has not imported yet is a retry, not a refusal.
    require_version(tx, &envelope.workspace_id, &payload.version_id)?;
    let allowed = match (
        envelope.payload.get("collectionRulesFolder"),
        payload.authors.as_deref(),
    ) {
        (Some(serde_json::Value::String(folder)), Some([MomentAuthor::Named { .. }])) => {
            writes_collection_rule(tx, &envelope.workspace_id, payload, folder)?
        }
        (None, _) => writes_collection_own_file(tx, &envelope.workspace_id, payload, true)?,
        _ => false,
    };
    if !allowed {
        return Err(SyncError::InvalidInput {
            reason: "direct-write author may write only a Collection's own files",
        });
    }
    Ok(())
}

fn writes_collection_rule(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
    folder: &str,
) -> Result<bool, SyncError> {
    let path = &payload.path;
    if payload.version_id != "main" || folder.is_empty() || !collection_rules::safe_path(path) {
        return Ok(false);
    }
    let Some(creates) = direct_text_write_coordinates(tx, workspace_id, payload)? else {
        return Ok(false);
    };
    if *path == format!("{folder}/{DESCRIPTOR}") {
        let next = RuleSources::read(tx, &payload.payload_after_blob_sha256, folder)
            .map_err(SyncError::corrupt)?;
        if creates {
            return Ok(next.is_some() && !folder_holds_any_file(tx, workspace_id, "main", folder)?);
        }
        let Some(current) = select_snapshot_by_path(tx, workspace_id, "main", path)? else {
            return Ok(false);
        };
        let before = RuleSources::read(tx, &current.digest, folder).map_err(SyncError::corrupt)?;
        return Ok(next.is_some() && next == before);
    }
    let Some((nearest, digest)) =
        collection_rules::descriptor_at(tx, workspace_id, path).map_err(SyncError::corrupt)?
    else {
        return Ok(false);
    };
    Ok(nearest == folder
        && RuleSources::read(tx, &digest, folder)
            .map_err(SyncError::corrupt)?
            .is_some_and(|sources| sources.allows(folder, path)))
}

/// A personal agent's write from `relay:personal-collection:<agentId>`: its
/// one author is that agent, by the name it had, on behalf of the workspace
/// owner, with no other field, and it writes only a Collection's own files.
/// This engine does not know the workspace owner or the agent's name, so the
/// relay alone vouches for them; no push may use this origin.
fn verify_personal_collection_author(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
    lane_agent: &str,
) -> Result<(), SyncError> {
    let typed = matches!(
        payload.authors.as_deref(),
        Some([MomentAuthor::Agent {
            agent_id,
            agent_name: Some(name),
            on_behalf_of: Some(owner),
            agent_run_id: None,
            depth: None,
        }]) if agent_id == lane_agent && !owner.is_empty() && !name.is_empty()
    );
    let exact = envelope
        .payload
        .get("authors")
        .and_then(serde_json::Value::as_array)
        .filter(|authors| authors.len() == 1)
        .and_then(|authors| authors[0].as_object())
        .is_some_and(|author| {
            author.len() == 4
                && ["kind", "agentId", "agentName", "onBehalfOf"]
                    .iter()
                    .all(|key| author.contains_key(*key))
        });
    if !lane_agent.starts_with(dohc_engine_domain::chats::PERSONAL_AGENT_ID_PREFIX)
        || !typed
        || !exact
    {
        return Err(SyncError::InvalidInput {
            reason: "personal-collection origin carries only its agent's author",
        });
    }
    require_version(tx, &envelope.workspace_id, &payload.version_id)?;
    if !writes_collection_own_file(tx, &envelope.workspace_id, payload, false)? {
        return Err(SyncError::InvalidInput {
            reason: "personal agent may write only a Collection's own files",
        });
    }
    Ok(())
}

/// An in-place text write to `<C>/collection.yaml`, or to `<C>/automations.yaml`
/// beside it or `dataset.json`, or the creation of a record directly inside a folder that holds
/// `collection.yaml`. A new Collection's `collection.yaml` goes only into a
/// folder that holds nothing yet, and has to arrive before its records.
/// With `pages`, also the creation of a Markdown page at the top level or in
/// a folder that holds neither `collection.yaml` nor `dataset.json`: a person
/// in the workspace with Edit creates pages this way, and the relay decides
/// who may.
fn writes_collection_own_file(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
    pages: bool,
) -> Result<bool, SyncError> {
    let path = payload.path.as_str();
    let version_id = payload.version_id.as_str();
    let Some(creates) = direct_text_write_coordinates(tx, workspace_id, payload)? else {
        return Ok(false);
    };
    let creates_page = creates && is_collection_markdown_path(path);
    let Some((folder, file_name)) = path.rsplit_once('/') else {
        return Ok(pages && creates_page);
    };
    let folder_holds_dataset = || {
        select_snapshot_by_path(
            tx,
            workspace_id,
            version_id,
            &format!("{folder}/dataset.json"),
        )
        .map(|dataset| dataset.is_some())
    };
    let folder_holds_schema = || {
        select_snapshot_by_path(
            tx,
            workspace_id,
            version_id,
            &format!("{folder}/{COLLECTION_SCHEMA_FILENAME}"),
        )
        .map(|schema| schema.is_some())
    };
    Ok(match file_name {
        // A schema created in a folder that already holds files would turn
        // those files into records.
        COLLECTION_SCHEMA_FILENAME => {
            !creates || !folder_holds_any_file(tx, workspace_id, version_id, folder)?
        }
        AUTOMATIONS_FILENAME => folder_holds_schema()? || folder_holds_dataset()?,
        _ => creates_page && (folder_holds_schema()? || pages && !folder_holds_dataset()?),
    })
}

fn direct_text_write_coordinates(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
) -> Result<Option<bool>, SyncError> {
    let path = payload.path.as_str();
    let in_place = |side: Option<&str>| side.is_none_or(|side| side == path);
    if payload.operation != "write"
        || payload.payload_after_path != path
        || !in_place(payload.payload_before_path.as_deref())
        || !in_place(payload.before_path.as_deref())
        || payload.conflict_id.is_some()
        || payload.conflict_effect_index.is_some()
        || ContentKind::from_wire(payload.payload_after_content_kind.as_deref())
            != ContentKind::Text
    {
        return Ok(None);
    }
    let creates = matches!(payload.before_present.as_str(), "absent" | "null");
    let object_agrees = if creates {
        !workspace_holds_object(tx, workspace_id, &payload.object_id)?
    } else {
        select_snapshot_by_object(tx, workspace_id, &payload.version_id, &payload.object_id)?
            .is_some_and(|snapshot| snapshot.path == path)
    };
    Ok(object_agrees.then_some(creates))
}

fn workspace_holds_object(
    tx: &Transaction<'_>,
    workspace_id: &str,
    object_id: &str,
) -> Result<bool, SyncError> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM file_objects WHERE workspace_id=?1 AND object_id=?2)",
        params![workspace_id, object_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether any file, plain or secret, sits at `folder` or anywhere under it.
fn folder_holds_any_file(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    folder: &str,
) -> Result<bool, SyncError> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM snapshots WHERE workspace_id=?1 AND version_id=?2 \
                       AND (path=?3 OR substr(path,1,length(?4))=?4)) \
             OR EXISTS(SELECT 1 FROM secret_files WHERE workspace_id=?1 AND version_id=?2 \
                       AND (path=?3 OR substr(path,1,length(?4))=?4))",
        params![workspace_id, version_id, folder, format!("{folder}/")],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

fn validate_payload_bounds(payload: &MomentAppendPayload) -> Result<(), SyncError> {
    crate::model::bounded(
        &payload.moment_id,
        "moment.append moment id must be non-empty and bounded",
    )?;
    crate::model::bounded(
        &payload.object_id,
        "moment.append object id must be non-empty and bounded",
    )?;
    Ok(())
}

pub(crate) fn valid_replicated_origin(origin: &str) -> bool {
    matches!(
        origin,
        "api" | "local-file" | "restore" | "sync" | "unknown"
    )
}

fn validate_every_path_field(payload: &MomentAppendPayload) -> Result<(), SyncError> {
    let MomentAppendPayload {
        moment_id: _,
        version_id: _,
        object_id: _,
        object_created_at_ms: _,
        path,
        recorded_at_ms: _,
        operation: _,
        payload_before_blob_sha256: _,
        payload_before_path,
        payload_after_blob_sha256: _,
        payload_after_path,
        payload_before_content_kind: _,
        payload_before_byte_length: _,
        payload_after_content_kind: _,
        payload_after_byte_length: _,
        metadata: _,
        authors: _,
        before_present: _,
        before_object_id: _,
        before_version_id: _,
        before_path,
        before_blob_sha256: _,
        before_content_kind: _,
        before_byte_length: _,
        before_updated_at_ms: _,
        before_latest_moment_id: _,
        before_metadata: _,
        answers_moment_id: _,
        conflict_id: _,
        conflict_effect_index: _,
    } = payload;

    [
        Some(path.as_str()),
        payload_before_path.as_deref(),
        Some(payload_after_path.as_str()),
        before_path.as_deref(),
    ]
    .into_iter()
    .flatten()
    .try_for_each(validate_canonical_tracked_path)
}

fn validate_canonical_tracked_path(path: &str) -> Result<(), SyncError> {
    let (classification, normalized) = classify_engine_file_path_normalized(path);
    if classification != PathClassification::Tracked || normalized.as_deref() != Some(path) {
        return Err(SyncError::InvalidInput {
            reason: "moment.append path must be canonical tracked plaintext",
        });
    }
    Ok(())
}

fn require_version(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
) -> Result<(), SyncError> {
    require_version_with_reason(
        tx,
        workspace_id,
        version_id,
        "moment.append target version is missing",
    )
}

pub(crate) fn require_version_with_reason(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    reason: &'static str,
) -> Result<(), SyncError> {
    let exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM versions WHERE workspace_id=?1 AND version_id=?2)",
            params![workspace_id, version_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if exists {
        return Ok(());
    }
    // A cross-origin moment can arrive before its version.create. Refusing and
    // acking here would make that ordering race permanent instead of retryable.
    Err(SyncError::RetryableState { reason })
}

fn validate_payload_sides(
    tx: &Transaction<'_>,
    payload: &MomentAppendPayload,
) -> Result<(), SyncError> {
    if let (Some(sha), Some(_path)) = (
        payload.payload_before_blob_sha256.as_deref(),
        payload.payload_before_path.as_deref(),
    ) {
        hydrate_wire_side(
            tx,
            sha,
            ContentKind::from_wire(payload.payload_before_content_kind.as_deref()),
            payload.payload_before_byte_length,
        )?;
    }
    hydrate_wire_side(
        tx,
        &payload.payload_after_blob_sha256,
        ContentKind::from_wire(payload.payload_after_content_kind.as_deref()),
        payload.payload_after_byte_length,
    )?;
    Ok(())
}

fn hydrate_wire_side(
    tx: &Transaction<'_>,
    sha: &str,
    kind: ContentKind,
    _byte_length: Option<i64>,
) -> Result<(), SyncError> {
    if kind == ContentKind::Binary {
        require_binary_blob(tx, sha)?;
    } else {
        require_blob_text(tx, sha)?;
    }
    Ok(())
}

fn moment_before_from_payload(
    tx: &Transaction<'_>,
    payload: &MomentAppendPayload,
) -> Result<MomentBefore, SyncError> {
    match payload.before_present.as_str() {
        "absent" => Ok(MomentBefore::Absent),
        "null" => Ok(MomentBefore::Null),
        "present" => {
            let kind = ContentKind::from_wire(payload.before_content_kind.as_deref());
            let digest = payload.before_blob_sha256.clone().unwrap_or_default();
            let (text, byte_length) = match kind {
                ContentKind::Text => {
                    let text = require_blob_text(tx, &digest)?;
                    let length = text.len() as i64;
                    (text, length)
                }
                ContentKind::Binary => {
                    let length = match payload.before_byte_length {
                        Some(length) => length,
                        None => require_binary_blob(tx, &digest)?,
                    };
                    (String::new(), length)
                }
            };
            payload
                .before_version_id
                .as_ref()
                .ok_or(SyncError::InvalidInput {
                    reason: "moment.append before version is missing",
                })?;
            let _ = byte_length;
            Ok(MomentBefore::Present(Box::new(Snapshot {
                object_id: payload
                    .before_object_id
                    .clone()
                    .ok_or(SyncError::InvalidInput {
                        reason: "moment.append before object is missing",
                    })?,
                path: payload.before_path.clone().ok_or(SyncError::InvalidInput {
                    reason: "moment.append before path is missing",
                })?,
                kind,
                digest,
                text,
                updated_at_ms: payload
                    .before_updated_at_ms
                    .ok_or(SyncError::InvalidInput {
                        reason: "moment.append before timestamp is missing",
                    })?,
                latest_moment_id: payload.before_latest_moment_id.clone().ok_or(
                    SyncError::InvalidInput {
                        reason: "moment.append before head is missing",
                    },
                )?,
                metadata: payload.before_metadata.clone().unwrap_or(Metadata {
                    origin: "unknown".to_owned(),
                    summary: None,
                    correlation_id: None,
                }),
            })))
        }
        _ => Err(SyncError::InvalidInput {
            reason: "moment.append before presence is invalid",
        }),
    }
}

pub(crate) fn retain_refused_moment_blobs(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
) -> Result<(), SyncError> {
    let (payload, _) = applied_payload(tx, envelope)?;
    for (role, digest, kind) in [
        (
            "payload-before",
            payload.payload_before_blob_sha256.as_deref(),
            payload.payload_before_content_kind.as_deref(),
        ),
        (
            "payload-after",
            Some(payload.payload_after_blob_sha256.as_str()),
            payload.payload_after_content_kind.as_deref(),
        ),
        (
            "before",
            payload.before_blob_sha256.as_deref(),
            payload.before_content_kind.as_deref(),
        ),
    ] {
        let Some(digest) = digest else { continue };
        let (text_sha256, binary_sha256) = match ContentKind::from_wire(kind) {
            ContentKind::Text => {
                require_blob_text(tx, digest)?;
                (Some(digest), None)
            }
            ContentKind::Binary => {
                require_binary_blob(tx, digest)?;
                (None, Some(digest))
            }
        };
        tx.execute(
            "INSERT INTO replication_refused_moment_blobs \
             (workspace_id,origin_id,origin_seq,role,text_sha256,binary_sha256) \
             VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                envelope.workspace_id,
                envelope.origin_id,
                envelope.origin_seq,
                role,
                text_sha256,
                binary_sha256
            ],
        )
        .map_err(SyncError::persist)?;
    }
    Ok(())
}

pub(crate) fn require_blob_text(tx: &Transaction<'_>, sha: &str) -> Result<String, SyncError> {
    let row: Option<(i64, String)> = text::with_length(tx, sha)
        .optional()
        .map_err(SyncError::corrupt)?;
    let (byte_length, text) = row.ok_or(SyncError::BlobInvalid)?;
    if usize::try_from(byte_length).ok() != Some(text.len()) {
        return Err(SyncError::corrupt(std::io::Error::other(
            "text blob byte length mismatch",
        )));
    }
    if hex_sha256(text.as_bytes()) != sha {
        return Err(SyncError::BlobInvalid);
    }
    Ok(text)
}

fn require_binary_blob(tx: &Transaction<'_>, sha: &str) -> Result<i64, SyncError> {
    // The pull that brought this content read every part of it. Reading a file
    // over the ordinary limit again here would hold it all in memory.
    if dohc_engine_storage::is_stored_in_parts(tx, sha)? {
        let byte_length: i64 = tx
            .query_row(
                "SELECT byte_length FROM binary_blobs WHERE sha256=?1",
                [sha],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
        if byte_length > MAX_CAPTURE_BINARY_FILE_BYTES as i64 {
            return Ok(byte_length);
        }
    }
    get_binary_blob(tx, sha)?
        .map(|bytes| bytes.len() as i64)
        .ok_or(SyncError::BlobInvalid)
}

fn select_snapshot_by_object(
    tx: &rusqlite::Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<Option<Snapshot>, SyncError> {
    let snapshot = text::ReadSnapshot::new(tx).map_err(SyncError::corrupt)?;
    let row = tx.query_row(
        "SELECT s.object_id,s.version_id,s.path,COALESCE(s.content_kind,'text'), \
                s.blob_sha256,s.binary_sha256,b.sha256,COALESCE(b.byte_length,bb.byte_length), \
                s.updated_at_ms,s.latest_moment_id,s.metadata_origin,
                s.metadata_summary,s.metadata_correlation_id \
         FROM snapshots s \
         LEFT JOIN blobs b ON b.sha256=s.blob_sha256 AND COALESCE(s.content_kind,'text')='text' \
         LEFT JOIN binary_blobs bb ON bb.sha256=s.binary_sha256 AND COALESCE(s.content_kind,'text')='binary' \
         WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3",
        params![workspace_id, version_id, object_id],
        snapshot_from_row,
    )
    .optional()
    .map_err(SyncError::corrupt)?
    .transpose()?;
    snapshot.finish(
        hydrate_snapshots(tx, row.into_iter().collect()).map(|rows| rows.into_iter().next()),
        SyncError::corrupt,
    )
}

fn select_snapshot_by_path(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<Option<Snapshot>, SyncError> {
    let aliased = tx
        .query_row(
            "SELECT s.object_id,s.version_id,s.path,COALESCE(s.content_kind,'text'), \
                    s.blob_sha256,s.binary_sha256,b.sha256,COALESCE(b.byte_length,bb.byte_length), \
                    s.updated_at_ms,s.latest_moment_id,s.metadata_origin,
                    s.metadata_summary,s.metadata_correlation_id \
             FROM path_aliases a \
             JOIN snapshots s ON s.workspace_id=a.workspace_id AND s.version_id=a.version_id AND s.object_id=a.object_id \
             LEFT JOIN blobs b ON b.sha256=s.blob_sha256 AND COALESCE(s.content_kind,'text')='text' \
             LEFT JOIN binary_blobs bb ON bb.sha256=s.binary_sha256 AND COALESCE(s.content_kind,'text')='binary' \
             WHERE a.workspace_id=?1 AND a.version_id=?2 AND a.path=?3",
            params![workspace_id, version_id, path],
            snapshot_from_row,
        )
        .optional()
        .map_err(SyncError::corrupt)?
        .transpose()?;
    if let Some(snapshot) = aliased {
        if snapshot.path != path {
            return Err(SyncError::CoordinateDiverged);
        }
        return hydrate_snapshots(tx, vec![snapshot]).map(|rows| rows.into_iter().next());
    }
    let mut statement = tx
        .prepare(
            "SELECT s.object_id,s.version_id,s.path,COALESCE(s.content_kind,'text'), \
                    s.blob_sha256,s.binary_sha256,b.sha256,COALESCE(b.byte_length,bb.byte_length), \
                    s.updated_at_ms,s.latest_moment_id,s.metadata_origin,
                    s.metadata_summary,s.metadata_correlation_id \
             FROM snapshots s \
             LEFT JOIN blobs b ON b.sha256=s.blob_sha256 AND COALESCE(s.content_kind,'text')='text' \
             LEFT JOIN binary_blobs bb ON bb.sha256=s.binary_sha256 AND COALESCE(s.content_kind,'text')='binary' \
             WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.path=?3 LIMIT 2",
        )
        .map_err(SyncError::corrupt)?;
    let rows = statement
        .query_map(params![workspace_id, version_id, path], snapshot_from_row)
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    if rows.len() > 1 {
        return Err(SyncError::CoordinateDiverged);
    }
    let rows = rows.into_iter().collect::<Result<Vec<_>, _>>()?;
    hydrate_snapshots(tx, rows).map(|rows| rows.into_iter().next())
}

fn hydrate_snapshots(
    conn: &rusqlite::Connection,
    mut rows: Vec<Snapshot>,
) -> Result<Vec<Snapshot>, SyncError> {
    let mut bodies = text::read_batch(
        conn,
        rows.iter()
            .filter(|row| row.kind == ContentKind::Text)
            .map(|row| row.digest.as_str()),
        None,
    )
    .map_err(SyncError::corrupt)?;
    for row in &mut rows {
        if row.kind == ContentKind::Text {
            row.text = text::take(&mut bodies, &row.digest);
        }
    }
    Ok(rows)
}

fn snapshot_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<Result<Snapshot, SyncError>> {
    let kind: String = row.get(3)?;
    let kind = match kind.as_str() {
        "text" => ContentKind::Text,
        "binary" => ContentKind::Binary,
        _ => {
            return Ok(Err(SyncError::CoordinateDiverged));
        }
    };
    let text: Option<String> = row.get(6)?;
    let digest = match kind {
        ContentKind::Text => row.get::<_, Option<String>>(4)?,
        ContentKind::Binary => row.get::<_, Option<String>>(5)?,
    };
    let Some(digest) = digest else {
        return Ok(Err(SyncError::CoordinateDiverged));
    };
    let text = match (kind, text) {
        (ContentKind::Text, Some(_)) => String::new(),
        (ContentKind::Binary, _) => String::new(),
        _ => return Ok(Err(SyncError::CoordinateDiverged)),
    };
    let byte_length: Option<i64> = row.get(7)?;
    if byte_length.is_none() {
        return Ok(Err(SyncError::CoordinateDiverged));
    }
    let _version_id: String = row.get(1)?;
    Ok(Ok(Snapshot {
        object_id: row.get(0)?,
        path: row.get(2)?,
        kind,
        digest,
        text,
        updated_at_ms: row.get(8)?,
        latest_moment_id: row.get(9)?,
        metadata: Metadata {
            origin: row.get(10)?,
            summary: row.get(11)?,
            correlation_id: row.get(12)?,
        },
    }))
}

fn ensure_file_object(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
) -> Result<(), SyncError> {
    tx.execute(
        "INSERT OR IGNORE INTO file_objects (workspace_id,object_id,created_at_ms) \
         VALUES (?1,?2,?3)",
        params![
            workspace_id,
            payload.object_id,
            payload
                .object_created_at_ms
                .unwrap_or(payload.recorded_at_ms)
        ],
    )
    .map_err(SyncError::persist)?;
    if ContentKind::from_wire(payload.payload_after_content_kind.as_deref()) == ContentKind::Binary
    {
        track_received_large_file(
            tx,
            workspace_id,
            &payload.object_id,
            &payload.payload_after_blob_sha256,
            (payload.operation != "delete").then_some(payload.payload_after_path.as_str()),
        )?;
    }
    Ok(())
}

/// Track a file another computer sent when it [`is_received_large_file`], so
/// this computer reads and writes it at that size too.
pub(crate) fn track_received_large_file(
    tx: &Transaction<'_>,
    workspace_id: &str,
    object_id: &str,
    sha256: &str,
    path: Option<&str>,
) -> Result<(), SyncError> {
    if !is_received_large_file(tx, sha256, path)? {
        return Ok(());
    }
    // Content that was here in one row brought no parts, and so no tables.
    dohc_engine_storage::enable_large_files_in_tx(tx, crate::relay::now_ms())?;
    dohc_engine_storage::track_large_file(tx, workspace_id, object_id)?;
    Ok(())
}

/// Whether `sha256` is past the size every other file stops at. Refuse such a
/// file at a text file's `path`: text keeps its limit, so capture would record
/// a deletion there. dohc itself never puts one there.
pub(crate) fn is_received_large_file(
    tx: &Transaction<'_>,
    sha256: &str,
    path: Option<&str>,
) -> Result<bool, SyncError> {
    if !dohc_engine_storage::is_large_content(tx, sha256)?
        || require_binary_blob(tx, sha256)? <= MAX_CAPTURE_BINARY_FILE_BYTES as i64
    {
        return Ok(false);
    }
    if path.is_some_and(|path| is_text_media_type(media_type_for_path(path), path)) {
        return Err(SyncError::InvalidInput {
            reason: "a large file cannot take the name of a text file",
        });
    }
    Ok(true)
}

fn insert_moment(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
    before: &MomentBefore,
    record_only: bool,
) -> Result<(), SyncError> {
    let order: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(moment_order),-1)+1 FROM moments WHERE workspace_id=?1",
            [workspace_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    let after_kind = ContentKind::from_wire(payload.payload_after_content_kind.as_deref());
    let (after_text_sha, after_binary_sha) = match after_kind {
        ContentKind::Text => (Some(payload.payload_after_blob_sha256.as_str()), None),
        ContentKind::Binary if payload.payload_after_blob_sha256.is_empty() => {
            return Err(SyncError::BlobInvalid);
        }
        ContentKind::Binary => (None, Some(payload.payload_after_blob_sha256.as_str())),
    };
    let (before_present, before_kind, before_text_sha, before_binary_sha, before_latest) =
        match before {
            MomentBefore::Absent => (0_i64, ContentKind::Text, None, None, None),
            MomentBefore::Null => (1_i64, ContentKind::Text, None, None, None),
            MomentBefore::Present(snapshot) => match snapshot.kind {
                ContentKind::Text => (
                    2,
                    snapshot.kind,
                    Some(snapshot.digest.as_str()),
                    None,
                    Some(snapshot.latest_moment_id.as_str()),
                ),
                ContentKind::Binary if snapshot.digest.is_empty() => {
                    return Err(SyncError::BlobInvalid);
                }
                ContentKind::Binary => (
                    2,
                    snapshot.kind,
                    None,
                    Some(snapshot.digest.as_str()),
                    Some(snapshot.latest_moment_id.as_str()),
                ),
            },
        };
    let (
        before_object_id,
        before_version_id,
        before_path,
        before_updated_at_ms,
        before_metadata_origin,
        before_metadata_summary,
        before_metadata_correlation_id,
    ) = match before {
        MomentBefore::Present(snapshot) => (
            Some(snapshot.object_id.as_str()),
            Some(payload.version_id.as_str()),
            Some(snapshot.path.as_str()),
            Some(snapshot.updated_at_ms),
            Some(snapshot.metadata.origin.as_str()),
            snapshot.metadata.summary.as_deref(),
            snapshot.metadata.correlation_id.as_deref(),
        ),
        MomentBefore::Absent | MomentBefore::Null => (None, None, None, None, None, None, None),
    };
    let author_json = payload
        .authors
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| SyncError::InvalidInput {
            reason: "moment.append authors are invalid",
        })?;
    let payload_before_kind = payload
        .payload_before_path
        .as_ref()
        .map(|_| ContentKind::from_wire(payload.payload_before_content_kind.as_deref()).as_str());
    tx.execute(
        "INSERT INTO moments (
           workspace_id,moment_order,moment_id,version_id,object_id,path,recorded_at_ms,
           operation,after_blob_sha256,before_present,before_blob_sha256,
           before_latest_moment_id,metadata_origin,metadata_summary,
           metadata_correlation_id,author_json,sync_record_only,
           after_content_kind,after_binary_sha256,before_content_kind,before_binary_sha256,
           payload_before_path,payload_before_content_kind,payload_before_blob_sha256,
           payload_after_path,payload_after_content_kind,payload_after_blob_sha256,
           before_object_id,before_version_id,before_path,before_updated_at_ms,
           before_metadata_origin,before_metadata_summary,before_metadata_correlation_id
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,
                   ?20,?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31,?32,?33,?34)",
        params![
            workspace_id,
            order,
            payload.moment_id,
            payload.version_id,
            payload.object_id,
            payload.path,
            payload.recorded_at_ms,
            payload.operation,
            after_text_sha,
            before_present,
            before_text_sha,
            before_latest,
            payload.metadata.origin,
            payload.metadata.summary,
            payload.metadata.correlation_id,
            author_json,
            record_only.then_some(1_i64),
            after_kind.as_str(),
            after_binary_sha,
            before_kind.as_str(),
            before_binary_sha,
            payload.payload_before_path,
            payload_before_kind,
            payload.payload_before_blob_sha256,
            payload.payload_after_path,
            after_kind.as_str(),
            payload.payload_after_blob_sha256,
            before_object_id,
            before_version_id,
            before_path,
            before_updated_at_ms,
            before_metadata_origin,
            before_metadata_summary,
            before_metadata_correlation_id,
        ],
    )
    .map_err(SyncError::persist)?;
    dohc_engine_domain::collections::index_historical_record_owner_moment_in_tx(
        tx,
        workspace_id,
        order,
    )?;
    Ok(())
}

/// Bind `path` to `object_id`, as a written file's head needs.
pub(crate) fn bind_path_alias(
    tx: &Transaction<'_>,
    workspace: &str,
    version: &str,
    path: &str,
    object_id: &str,
) -> Result<(), SyncError> {
    tx.execute(
        "INSERT INTO path_aliases (workspace_id,version_id,path,object_id) \
         VALUES (?1,?2,?3,?4) \
         ON CONFLICT(workspace_id,version_id,path) DO UPDATE SET object_id=excluded.object_id",
        params![workspace, version, path, object_id],
    )
    .map_err(SyncError::persist)?;
    dohc_engine_storage::capture_file_holds::clear_orphaned_in(tx, workspace, version, path)?;
    Ok(())
}

fn upsert_snapshot(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
    kind: ContentKind,
    _byte_length: i64,
) -> Result<(), SyncError> {
    let (text_sha, binary_sha) = match kind {
        ContentKind::Text => (Some(payload.payload_after_blob_sha256.as_str()), None),
        ContentKind::Binary => (None, Some(payload.payload_after_blob_sha256.as_str())),
    };
    tx.execute(
        "INSERT INTO snapshots (
           workspace_id,version_id,object_id,path,blob_sha256,updated_at_ms,
           latest_moment_id,metadata_origin,metadata_summary,
           metadata_correlation_id,content_kind,binary_sha256
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
         ON CONFLICT(workspace_id,version_id,object_id) DO UPDATE SET
           path=excluded.path,blob_sha256=excluded.blob_sha256,
           updated_at_ms=excluded.updated_at_ms,latest_moment_id=excluded.latest_moment_id,
           metadata_origin=excluded.metadata_origin,
           metadata_summary=excluded.metadata_summary,
           metadata_correlation_id=excluded.metadata_correlation_id,
           content_kind=excluded.content_kind,
           binary_sha256=excluded.binary_sha256",
        params![
            workspace_id,
            payload.version_id,
            payload.object_id,
            payload.payload_after_path,
            text_sha,
            payload.recorded_at_ms,
            payload.moment_id,
            REPLICATED_SNAPSHOT_ORIGIN,
            payload.metadata.summary,
            payload.metadata.correlation_id,
            kind.as_str(),
            binary_sha
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

fn upsert_search_row(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: &MomentAppendPayload,
    kind: ContentKind,
    text: &str,
    policy: Option<&SearchPolicySnapshot>,
) -> Result<(), SyncError> {
    upsert_file_search_index(
        tx,
        workspace_id,
        &payload.version_id,
        &payload.object_id,
        &payload.payload_after_path,
        (kind == ContentKind::Text).then_some(text),
        policy,
    )
}

fn side_from_snapshot(snapshot: &Snapshot) -> ConflictSide {
    ConflictSide {
        exists: true,
        path: snapshot.path.clone(),
        object_id: Some(snapshot.object_id.clone()),
        kind: Some(snapshot.kind),
        digest: Some(snapshot.digest.clone()),
        updated_at_ms: Some(snapshot.updated_at_ms),
        latest_moment_id: Some(snapshot.latest_moment_id.clone()),
        metadata: Some(snapshot.metadata.clone()),
    }
}

fn before_conflict_side(payload: &MomentAppendPayload) -> ConflictSide {
    if payload.before_present != "present" {
        return ConflictSide::absent(
            payload
                .payload_before_path
                .as_deref()
                .unwrap_or(&payload.path),
        );
    }
    ConflictSide {
        exists: true,
        path: payload
            .before_path
            .clone()
            .unwrap_or_else(|| payload.path.clone()),
        object_id: payload.before_object_id.clone(),
        kind: Some(ContentKind::from_wire(
            payload.before_content_kind.as_deref(),
        )),
        digest: Some(payload.before_blob_sha256.clone().unwrap_or_default()),
        updated_at_ms: payload.before_updated_at_ms,
        latest_moment_id: payload.before_latest_moment_id.clone(),
        metadata: Some(payload.before_metadata.clone().unwrap_or(Metadata {
            origin: "unknown".to_owned(),
            summary: None,
            correlation_id: None,
        })),
    }
}

fn incoming_side(payload: &MomentAppendPayload) -> ConflictSide {
    if payload.operation == "delete" {
        return ConflictSide::absent(&payload.payload_after_path);
    }
    ConflictSide {
        exists: true,
        path: payload.payload_after_path.clone(),
        object_id: Some(payload.object_id.clone()),
        kind: Some(ContentKind::from_wire(
            payload.payload_after_content_kind.as_deref(),
        )),
        digest: Some(payload.payload_after_blob_sha256.clone()),
        updated_at_ms: Some(payload.recorded_at_ms),
        latest_moment_id: Some(payload.moment_id.clone()),
        metadata: Some(payload.metadata.clone()),
    }
}

fn local_branch_root(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    base_moment_id: Option<&str>,
) -> Result<Option<String>, SyncError> {
    tx.query_row(
        concat!(
            "SELECT moment_id FROM moments \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
           AND before_latest_moment_id IS ?4 \
           AND (sync_record_only IS NULL OR sync_record_only=0) \
           AND ",
            dohc_engine_domain::exclude_capture_recovery_sql!(),
            " \
         ORDER BY moment_order LIMIT 1"
        ),
        params![workspace_id, version_id, object_id, base_moment_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

pub(crate) fn sync_conflict_id(
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    base_moment_id: Option<&str>,
    roots: Option<(Option<&str>, Option<&str>)>,
) -> String {
    let mut input = format!(
        "{workspace_id}\0{version_id}\0{object_id}\0{}",
        base_moment_id.unwrap_or("\0absent-base")
    );
    if let Some((local, incoming)) = roots {
        let local = local.unwrap_or("\0absent-local-root");
        let incoming = incoming.unwrap_or("\0absent-incoming-root");
        let (low, high) = if js_string_cmp(local, incoming) != Ordering::Greater {
            (local, incoming)
        } else {
            (incoming, local)
        };
        input.push('\0');
        input.push_str(low);
        input.push('\0');
        input.push_str(high);
    }
    let digest = hex_sha256(input.as_bytes());
    format!("conflict_sync_{}", &digest[..32])
}

fn js_string_cmp(left: &str, right: &str) -> Ordering {
    left.encode_utf16().cmp(right.encode_utf16())
}

/// Whether a question's other side is an earlier save by the machine (?5) whose
/// save (?6) arrives now. That machine's later save is the newer version, also
/// when it was made on top of a change this machine sent it. The `+` drops the
/// column's text affinity, which the index needs.
pub(crate) const SHOWS_AN_EARLIER_SAVE: &str = "EXISTS(SELECT 1 FROM replication_log l INDEXED BY replication_log_moment \
   WHERE l.workspace_id=?1 AND l.op_kind='moment.append' \
     AND json_extract(l.payload_json,'$.momentId')=+incoming_latest_moment_id \
     AND l.origin_id=?5 AND l.origin_seq<?6 AND l.apply_disposition='applied')";

/// The save that arrives leaves the other machine's file as this machine has
/// it. A question that offers that machine's earlier version has nothing left to
/// ask. Edits to a note merge, so its question asks about more than one save.
/// An answer leaves nothing to ask about both versions that it names. Neither
/// side of a deletion says which one it was, and one is like another: whoever
/// deleted the file has this change to choose about too.
fn close_questions_about_an_earlier_save(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &MomentAppendPayload,
) -> Result<(), SyncError> {
    let key = DocKey::new(
        &envelope.workspace_id,
        &payload.version_id,
        &payload.object_id,
    )
    .map_err(|_| SyncError::CoordinateDiverged)?;
    // The saved text of an open note can be behind the note itself, so only an
    // answer closes a question about one.
    let is_open_note = dohc_engine_collab::read_marker_in(tx, &key)
        .map_err(SyncError::corrupt)?
        .is_some();
    if is_open_note && payload.answers_moment_id.is_none() {
        return Ok(());
    }
    let about_a_deletion = match payload.answers_moment_id.as_deref() {
        Some(other) => {
            payload.before_present != "present"
                || large_files::is_a_deletion(tx, &envelope.workspace_id, other)?
        }
        None => false,
    };
    crate::conflict_review::close_settled_questions_in_tx(
        tx,
        &envelope.workspace_id,
        &payload.version_id,
        &payload.object_id,
        envelope.recorded_at_ms,
        !is_open_note,
        &|question| {
            if !question.incoming.is_present() {
                return Ok(about_a_deletion);
            }
            let [_, object, offered, _] = crate::conflict_review::version_of(&question.incoming);
            let Some(offered) = offered.filter(|_| object == Some(&payload.object_id)) else {
                return Ok(false);
            };
            Ok(payload.before_latest_moment_id.as_deref() == Some(offered)
                || payload.answers_moment_id.as_deref() == Some(offered)
                || crate::conflict_resolve_v1::made_by_the_resolver(tx, envelope, offered)?)
        },
    )
}

pub(crate) fn open_or_coalesce(
    tx: &Transaction<'_>,
    workspace_id: &str,
    conflict: OpenConflict<'_>,
) -> Result<i64, SyncError> {
    let existing = match conflict.anchor {
        CoalesceAnchor::SameObject {
            diverging_object_id,
            incoming_branch_base,
            saved_by,
        } => tx
            .query_row(
                &format!(
                    "SELECT conflict_id FROM conflicts \
                     WHERE workspace_id=?1 AND status='open' AND metadata_origin='sync' \
                       AND target_version_id=?2 AND incoming_object_id IS ?3 \
                       AND (incoming_latest_moment_id IS ?4 OR {SHOWS_AN_EARLIER_SAVE}) \
                     ORDER BY (incoming_latest_moment_id IS ?4) DESC, \
                       (current_object_id IS ?3) DESC,created_at_ms,conflict_id LIMIT 1"
                ),
                params![
                    workspace_id,
                    conflict.version_id,
                    diverging_object_id,
                    incoming_branch_base,
                    saved_by.map(|(origin_id, _)| origin_id),
                    saved_by.map(|(_, origin_seq)| origin_seq)
                ],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(SyncError::corrupt)?,
        CoalesceAnchor::Occupancy {
            occupant_object_id,
            incoming_branch_base,
        } => tx
            .query_row(
                "SELECT conflict_id FROM conflicts \
                 WHERE workspace_id=?1 AND status='open' AND metadata_origin='sync' \
                   AND target_version_id=?2 AND current_object_id IS ?3 \
                   AND incoming_latest_moment_id IS ?4 \
                 ORDER BY created_at_ms,conflict_id LIMIT 1",
                params![
                    workspace_id,
                    conflict.version_id,
                    occupant_object_id,
                    incoming_branch_base
                ],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(SyncError::corrupt)?,
    };
    if let Some(conflict_id) = existing {
        large_files::show_side_in_tx(
            tx,
            workspace_id,
            &conflict_id,
            ConflictRole::Incoming,
            conflict.incoming,
            conflict.recorded_at_ms,
        )?;
        // This machine may have edited its own file since the question opened.
        show_this_name_in_tx(
            tx,
            workspace_id,
            conflict.version_id,
            conflict.current,
            conflict.recorded_at_ms,
        )?;
        return Ok(0);
    }

    let duplicate: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM conflicts WHERE workspace_id=?1 AND conflict_id=?2)",
            params![workspace_id, conflict.conflict_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if duplicate {
        return Ok(0);
    }
    insert_conflict(tx, workspace_id, &conflict)?;
    Ok(1)
}

/// Which side of a conflict a coalesce moves.
#[derive(Clone, Copy)]
pub(crate) enum ConflictRole {
    Current,
    Incoming,
}

pub(crate) fn coalesce_conflict_side(
    tx: &Transaction<'_>,
    workspace_id: &str,
    conflict_id: &str,
    role: ConflictRole,
    side: &ConflictSide,
    updated_at_ms: i64,
) -> Result<(), SyncError> {
    let column = match role {
        ConflictRole::Current => "current",
        ConflictRole::Incoming => "incoming",
    };
    write_conflict_side(tx, workspace_id, conflict_id, column, side, updated_at_ms)
}

/// Show `base` as the version that both sides of a question came from.
pub(crate) fn move_conflict_base(
    tx: &Transaction<'_>,
    workspace_id: &str,
    conflict_id: &str,
    base: &ConflictSide,
    updated_at_ms: i64,
) -> Result<(), SyncError> {
    write_conflict_side(tx, workspace_id, conflict_id, "base", base, updated_at_ms)
}

fn write_conflict_side(
    tx: &Transaction<'_>,
    workspace_id: &str,
    conflict_id: &str,
    column: &str,
    side: &ConflictSide,
    updated_at_ms: i64,
) -> Result<(), SyncError> {
    tx.execute(
        &format!(
            "UPDATE conflicts SET updated_at_ms=?3,
               {column}_exists=?4,{column}_path=?5,{column}_object_id=?6,
               {column}_content_kind=?7,{column}_blob_sha256=?8,{column}_binary_sha256=?9,
               {column}_updated_at_ms=?10,{column}_latest_moment_id=?11,
               {column}_metadata_origin=?12,{column}_metadata_summary=?13,
               {column}_metadata_correlation_id=?14
             WHERE workspace_id=?1 AND conflict_id=?2"
        ),
        params![
            workspace_id,
            conflict_id,
            updated_at_ms,
            i64::from(side.exists),
            side.path,
            side.object_id,
            side.kind.map(ContentKind::as_str),
            side.text_digest(),
            side.binary_digest(),
            side.updated_at_ms,
            side.latest_moment_id,
            side.metadata.as_ref().map(|value| value.origin.as_str()),
            side.metadata
                .as_ref()
                .and_then(|value| value.summary.as_deref()),
            side.metadata
                .as_ref()
                .and_then(|value| value.correlation_id.as_deref()),
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

fn insert_conflict(
    tx: &Transaction<'_>,
    workspace_id: &str,
    conflict: &OpenConflict<'_>,
) -> Result<(), SyncError> {
    let b = conflict.base;
    let c = conflict.current;
    let i = conflict.incoming;
    tx.execute(
        "INSERT INTO conflicts (
          workspace_id,conflict_id,path,target_version_id,source_version_id,
          created_at_ms,updated_at_ms,status,chosen_from,resolution,
          metadata_origin,metadata_summary,metadata_correlation_id,
          base_exists,base_path,base_object_id,base_content_kind,base_blob_sha256,
          base_updated_at_ms,base_latest_moment_id,base_metadata_origin,
          base_metadata_summary,base_metadata_correlation_id,
          current_exists,current_path,current_object_id,current_content_kind,current_blob_sha256,
          current_updated_at_ms,current_latest_moment_id,current_metadata_origin,
          current_metadata_summary,current_metadata_correlation_id,
          incoming_exists,incoming_path,incoming_object_id,incoming_content_kind,incoming_blob_sha256,
          incoming_updated_at_ms,incoming_latest_moment_id,incoming_metadata_origin,
          incoming_metadata_summary,incoming_metadata_correlation_id,
          base_binary_sha256,current_binary_sha256,incoming_binary_sha256
        ) VALUES (
          ?1,?2,?3,?4,?4,?5,?5,'open','current',NULL,'sync',NULL,NULL,
          ?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,
          ?16,?17,?18,?19,?20,?21,?22,?23,?24,?25,
          ?26,?27,?28,?29,?30,?31,?32,?33,?34,?35,
          ?36,?37,?38)",
        params![
            workspace_id,
            conflict.conflict_id,
            conflict.path,
            conflict.version_id,
            conflict.recorded_at_ms,
            i64::from(b.exists),
            b.path,
            b.object_id,
            b.kind.map(ContentKind::as_str),
            b.text_digest(),
            b.updated_at_ms,
            b.latest_moment_id,
            b.metadata.as_ref().map(|value| value.origin.as_str()),
            b.metadata
                .as_ref()
                .and_then(|value| value.summary.as_deref()),
            b.metadata
                .as_ref()
                .and_then(|value| value.correlation_id.as_deref()),
            i64::from(c.exists),
            c.path,
            c.object_id,
            c.kind.map(ContentKind::as_str),
            c.text_digest(),
            c.updated_at_ms,
            c.latest_moment_id,
            c.metadata.as_ref().map(|value| value.origin.as_str()),
            c.metadata
                .as_ref()
                .and_then(|value| value.summary.as_deref()),
            c.metadata
                .as_ref()
                .and_then(|value| value.correlation_id.as_deref()),
            i64::from(i.exists),
            i.path,
            i.object_id,
            i.kind.map(ContentKind::as_str),
            i.text_digest(),
            i.updated_at_ms,
            i.latest_moment_id,
            i.metadata.as_ref().map(|value| value.origin.as_str()),
            i.metadata
                .as_ref()
                .and_then(|value| value.summary.as_deref()),
            i.metadata
                .as_ref()
                .and_then(|value| value.correlation_id.as_deref()),
            b.binary_digest(),
            c.binary_digest(),
            i.binary_digest(),
        ],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}
