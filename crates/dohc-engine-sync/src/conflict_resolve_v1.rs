use std::{cmp::Ordering, collections::BTreeSet};

use dohc_engine_collab::{
    ContentKind, DocKey, IncomingBase, LineageClaimStatus, SuccessorAuthor, SuccessorBase,
    SuccessorIdentity, SuccessorIdentityInput, SuccessorInstallOutcome, SuccessorReplacement,
    fresh_successor_base,
};
use dohc_engine_domain::{
    CollectionRecordApplyFacts, ConflictChoice, ConflictContentKind, ConflictFileState,
    ConflictResolution, ConflictStatus, MAX_CAPTURE_BINARY_FILE_BYTES, ResolveConflictKind,
    ResolveTextConflict, ResolveTextConflictResult, TextConflict, TextSnapshot, WriteBinaryFile,
    derive_capture_object_id, insert_text_conflict_if_absent, select_snapshot_by_path_in_tx,
    validate_plaintext_storable_path, write_binary_file_in_tx,
};
use dohc_engine_files::{
    MAX_CANONICAL_WORKSPACE_PATH_BYTES, PathClassification,
    canonical_workspace_path_meets_shared_bounds, classify_engine_file_path_normalized,
    search_policy::SearchPolicySnapshot,
};
use dohc_engine_storage::text;
use dohc_engine_storage::{MAX_IDENTIFIER_BYTES, Preimage, StorageError, put_binary_blob};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::{Map, Value, json};

use crate::{
    ConflictApplyResult, LeaseProbe, MAX_PAYLOAD_JSON_BYTES, MAX_WIRE_INTEGER, MomentApplyResult,
    ReplicationEnvelope, SyncError, moment_apply::ConflictRole,
};

pub(crate) mod note_format_two;

pub(crate) use note_format_two::{
    CONVERSION_BASE_PENDING, CONVERSION_ID_PREFIX, CONVERSION_PENDING,
};
pub use note_format_two::{FormatTwoConversion, convert_note_to_format_two_in_tx};

const FORMAT_VERSION: i64 = 1;

#[derive(Debug, Clone, Copy)]
pub(crate) struct ConflictResolveEnvelopeContext<'a> {
    pub workspace_id: &'a str,
    pub recorded_at_ms: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResolveChoiceV1 {
    Current,
    Incoming,
    Merged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ResolutionV1 {
    KeptCurrent,
    AppliedIncoming,
    AppliedMerged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HeadContentKindV1 {
    Text,
    Binary,
}

impl HeadContentKindV1 {
    const fn as_str(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Binary => "binary",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PresentHeadV1 {
    pub path_ref: usize,
    pub object_id: String,
    pub latest_moment_id: String,
    pub content_kind: HeadContentKindV1,
    pub blob_sha256: String,
    pub byte_length: i64,
    pub updated_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum HeadV1 {
    Absent { path_ref: usize },
    Present(PresentHeadV1),
}

impl HeadV1 {
    pub const fn path_ref(&self) -> usize {
        match self {
            Self::Absent { path_ref } => *path_ref,
            Self::Present(head) => head.path_ref,
        }
    }

    pub const fn present(&self) -> Option<&PresentHeadV1> {
        match self {
            Self::Absent { .. } => None,
            Self::Present(head) => Some(head),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MetadataV1 {
    pub origin: String,
    pub summary: Option<String>,
    pub correlation_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AgentAuthorV1 {
    pub agent_id: String,
    pub on_behalf_of: Option<String>,
    pub agent_run_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EffectContextV1 {
    pub recorded_at_ms: i64,
    pub metadata: MetadataV1,
    pub author: Option<AgentAuthorV1>,
    pub current_object_created_at_ms: Option<i64>,
    pub result_object_created_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EffectKindV1 {
    Delete,
    Write,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct EffectV1 {
    pub kind: EffectKindV1,
    pub moment_id: String,
    pub payload_sha256: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SuccessorContentKindV1 {
    Plaintext,
    Richdoc,
    Scene,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SuccessorV1 {
    pub lineage_claim_id: String,
    pub epoch_tag: String,
    pub content_kind: SuccessorContentKindV1,
    pub result_sha256: String,
    pub update_blob_sha256: String,
    pub state_vector_blob_sha256: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LineageTransitionV1 {
    pub predecessor_claim_id: String,
    pub predecessor_state_vector_sha256: String,
    pub predecessor_delete_set_sha256: String,
    pub artifact_preimage_sha256: String,
    pub successor: Option<SuccessorV1>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ConflictResolveV1 {
    pub workspace_id: String,
    pub conflict_id: String,
    pub chosen_from: ResolveChoiceV1,
    pub resolution: ResolutionV1,
    pub target_version_id: String,
    pub source_version_id: String,
    pub paths: Vec<String>,
    pub current: HeadV1,
    pub incoming: HeadV1,
    pub result: HeadV1,
    pub effect_context: EffectContextV1,
    pub effects: Vec<EffectV1>,
    pub lineage_transition: Option<LineageTransitionV1>,
    pub exported_before: Option<HeadV1>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ValidatedConflictResolveV1 {
    pub payload: ConflictResolveV1,
    pub shadows: Vec<Value>,
    pub shadow_sha256s: Vec<String>,
    pub text_blob_sha256s: Vec<String>,
    pub binary_blob_sha256s: Vec<String>,
    pub ydoc_blob_sha256s: Vec<String>,
    pub encoded_payload_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct BuiltConflictResolveV1 {
    pub value: Value,
    pub validated: ValidatedConflictResolveV1,
}

/// A local resolution carrier prepared against the exact pre-effect head.
/// Fields stay private so callers cannot separate its lineage CAS from the
/// validated carrier that names it.
pub struct PreparedLocalConflictResolveV1 {
    built: BuiltConflictResolveV1,
    pre_effect_moment_order: i64,
    lineage: LocalLineagePlan,
    author_json: Option<String>,
}

impl PreparedLocalConflictResolveV1 {
    /// Refuse before domain effects if either object named by this resolution
    /// is owned by a live editor session.
    pub fn ensure_no_live_ydoc_session(&self, leases: &dyn LeaseProbe) -> Result<(), SyncError> {
        ensure_no_live_ydoc_session(&self.built.validated.payload, leases)
    }
}

enum LocalLineagePlan {
    None,
    ExactSuccessor {
        key: DocKey,
        predecessor_claim_id: String,
        predecessor_state_vector_sha256: String,
        predecessor_delete_set_sha256: String,
        path: String,
        successor: Box<SuccessorBase>,
        reviewed_local_predecessor: Option<(String, String)>,
    },
    ExactArchive {
        key: DocKey,
        predecessor_claim_id: String,
        predecessor_state_vector_sha256: String,
        predecessor_delete_set_sha256: String,
        artifact_preimage_sha256: String,
        last_surfaced_projection_sha256: Option<String>,
    },
    UnclaimedText {
        key: DocKey,
        path: String,
        text: String,
    },
    UnclaimedRetire {
        key: DocKey,
    },
    RetiredIncoming {
        key: DocKey,
        path: String,
        text: String,
    },
}

pub(crate) fn build_conflict_resolve_v1(
    mut payload: ConflictResolveV1,
) -> Result<BuiltConflictResolveV1, SyncError> {
    validate_bindings(&payload)?;
    for effect_index in 0..payload.effects.len() {
        let shadow = effect_shadow(&payload, &payload.effects[effect_index], effect_index)?;
        let canonical = crate::relay::canonical_json_bytes(&shadow)?;
        ensure_limit(
            "MAX_PAYLOAD_JSON_BYTES",
            MAX_PAYLOAD_JSON_BYTES,
            canonical.len(),
        )?;
        payload.effects[effect_index].payload_sha256 = dohc_engine_storage::hex_sha256(&canonical);
    }
    let value = payload_value(&payload);
    let validated = validate_conflict_resolve_v1(
        &value,
        ConflictResolveEnvelopeContext {
            workspace_id: &payload.workspace_id,
            recorded_at_ms: payload.effect_context.recorded_at_ms,
        },
    )?;
    Ok(BuiltConflictResolveV1 { value, validated })
}

pub(crate) fn validate_conflict_resolve_v1(
    value: &Value,
    envelope: ConflictResolveEnvelopeContext<'_>,
) -> Result<ValidatedConflictResolveV1, SyncError> {
    let encoded_payload_bytes = serde_json::to_vec(value)
        .map_err(|_| invalid("conflict.resolve v1 payload is not JSON"))?
        .len();
    ensure_limit(
        "MAX_PAYLOAD_JSON_BYTES",
        MAX_PAYLOAD_JSON_BYTES,
        encoded_payload_bytes,
    )?;
    let required = [
        "formatVersion",
        "workspaceId",
        "conflictId",
        "status",
        "chosenFrom",
        "resolution",
        "targetVersionId",
        "sourceVersionId",
        "paths",
        "transition",
        "effectContext",
        "effects",
        "lineageTransition",
    ];
    let record = value
        .as_object()
        .ok_or_else(|| invalid("conflict.resolve v1 payload is not an object"))?;
    if required.iter().any(|key| !record.contains_key(*key))
        || record
            .keys()
            .any(|key| !required.contains(&key.as_str()) && key != "exportedBefore")
    {
        return Err(invalid(
            "conflict.resolve v1 payload has unknown or missing fields",
        ));
    }
    if wire_integer(field(record, "formatVersion")?)? != FORMAT_VERSION {
        return Err(invalid("conflict.resolve formatVersion must be 1"));
    }
    if string(field(record, "status")?)? != "resolved" {
        return Err(invalid("conflict.resolve status must be resolved"));
    }
    let workspace_id = identifier(field(record, "workspaceId")?)?;
    if workspace_id != envelope.workspace_id {
        return Err(invalid(
            "conflict.resolve workspaceId does not match its envelope",
        ));
    }
    let conflict_id = identifier(field(record, "conflictId")?)?;
    let chosen_from = choice(field(record, "chosenFrom")?)?;
    let resolution = resolution(field(record, "resolution")?)?;
    let target_version_id = identifier(field(record, "targetVersionId")?)?;
    let source_version_id = identifier(field(record, "sourceVersionId")?)?;
    let paths = parse_paths(field(record, "paths")?)?;
    let transition = exact_object(
        field(record, "transition")?,
        &["current", "incoming", "result"],
        "conflict.resolve transition has unknown or missing fields",
    )?;
    let current = parse_head(field(transition, "current")?, paths.len())?;
    let incoming = parse_head(field(transition, "incoming")?, paths.len())?;
    let result = parse_head(field(transition, "result")?, paths.len())?;
    let exported_before = record
        .get("exportedBefore")
        .map(|head| parse_head(head, paths.len()))
        .transpose()?;
    let effect_context = parse_effect_context(field(record, "effectContext")?)?;
    if effect_context.recorded_at_ms != envelope.recorded_at_ms {
        return Err(invalid(
            "conflict.resolve effectContext.recordedAtMs does not match its envelope",
        ));
    }
    let effects = parse_effects(field(record, "effects")?)?;
    let lineage_transition = parse_lineage_transition(field(record, "lineageTransition")?)?;
    let payload = ConflictResolveV1 {
        workspace_id,
        conflict_id,
        chosen_from,
        resolution,
        target_version_id,
        source_version_id,
        paths,
        current,
        incoming,
        result,
        effect_context,
        effects,
        lineage_transition,
        exported_before,
    };
    validate_bindings(&payload)?;

    let mut shadows = Vec::with_capacity(payload.effects.len());
    let mut shadow_sha256s = Vec::with_capacity(payload.effects.len());
    for (effect_index, effect) in payload.effects.iter().enumerate() {
        let shadow = effect_shadow(&payload, effect, effect_index)?;
        let canonical = crate::relay::canonical_json_bytes(&shadow)?;
        ensure_limit(
            "MAX_PAYLOAD_JSON_BYTES",
            MAX_PAYLOAD_JSON_BYTES,
            canonical.len(),
        )?;
        let observed = dohc_engine_storage::hex_sha256(&canonical);
        if observed != effect.payload_sha256 {
            return Err(invalid(
                "conflict.resolve effect hash does not match its canonical moment shadow",
            ));
        }
        shadows.push(shadow);
        shadow_sha256s.push(observed);
    }

    let (text_blob_sha256s, binary_blob_sha256s, ydoc_blob_sha256s) = blob_roots(&payload);
    Ok(ValidatedConflictResolveV1 {
        payload,
        shadows,
        shadow_sha256s,
        text_blob_sha256s,
        binary_blob_sha256s,
        ydoc_blob_sha256s,
        encoded_payload_bytes,
    })
}

fn invalid(reason: &'static str) -> SyncError {
    SyncError::InvalidInput { reason }
}

/// Only the relay writes a personal agent's moments, so a new resolution cannot
/// name one. The relay logged such resolutions before it refused them, so the
/// shared validator still accepts one as history.
fn refuse_personal_agent(agent_id: &str) -> Result<(), SyncError> {
    if agent_id.starts_with(dohc_engine_domain::chats::PERSONAL_AGENT_ID_PREFIX) {
        return Err(invalid(
            "conflict.resolve author cannot be a personal agent",
        ));
    }
    Ok(())
}

fn ensure_limit(
    constraint: &'static str,
    limit_bytes: usize,
    observed_bytes: usize,
) -> Result<(), SyncError> {
    if observed_bytes > limit_bytes {
        return Err(SyncError::InputTooLarge {
            constraint,
            limit_bytes,
            observed_bytes,
        });
    }
    Ok(())
}

fn exact_object<'a>(
    value: &'a Value,
    expected: &[&str],
    reason: &'static str,
) -> Result<&'a Map<String, Value>, SyncError> {
    let Some(record) = value.as_object() else {
        return Err(invalid(reason));
    };
    if record.len() != expected.len() || expected.iter().any(|key| !record.contains_key(*key)) {
        return Err(invalid(reason));
    }
    Ok(record)
}

fn field<'a>(record: &'a Map<String, Value>, key: &str) -> Result<&'a Value, SyncError> {
    record
        .get(key)
        .ok_or_else(|| invalid("conflict.resolve v1 payload is missing a required field"))
}

fn string(value: &Value) -> Result<&str, SyncError> {
    value
        .as_str()
        .ok_or_else(|| invalid("conflict.resolve v1 field must be a string"))
}

fn identifier(value: &Value) -> Result<String, SyncError> {
    let value = string(value)?;
    if value.is_empty() {
        return Err(invalid("conflict.resolve identifier must not be empty"));
    }
    ensure_limit("MAX_IDENTIFIER_BYTES", MAX_IDENTIFIER_BYTES, value.len())?;
    if value.bytes().any(|byte| byte.is_ascii_control()) {
        return Err(invalid(
            "conflict.resolve identifier contains an ASCII control character",
        ));
    }
    Ok(value.to_owned())
}

fn sha256(value: &Value) -> Result<String, SyncError> {
    let value = string(value)?;
    if value.len() != 64
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(invalid(
            "conflict.resolve SHA-256 must be 64 lowercase hexadecimal characters",
        ));
    }
    Ok(value.to_owned())
}

fn wire_integer(value: &Value) -> Result<i64, SyncError> {
    let parsed = if let Some(value) = value.as_i64() {
        value
    } else if let Some(value) = value.as_u64() {
        i64::try_from(value).map_err(|_| {
            invalid("conflict.resolve integer is outside the non-negative wire range")
        })?
    } else if let Some(value) = value.as_f64()
        && value.is_finite()
        && value.fract() == 0.0
        && value >= 0.0
        && value <= MAX_WIRE_INTEGER as f64
    {
        value as i64
    } else {
        return Err(invalid(
            "conflict.resolve integer must be a non-negative safe integer",
        ));
    };
    if !(0..=MAX_WIRE_INTEGER).contains(&parsed) {
        return Err(invalid(
            "conflict.resolve integer must be a non-negative safe integer",
        ));
    }
    Ok(parsed)
}

fn choice(value: &Value) -> Result<ResolveChoiceV1, SyncError> {
    match string(value)? {
        "current" => Ok(ResolveChoiceV1::Current),
        "incoming" => Ok(ResolveChoiceV1::Incoming),
        "merged" => Ok(ResolveChoiceV1::Merged),
        _ => Err(invalid("conflict.resolve chosenFrom is invalid")),
    }
}

fn resolution(value: &Value) -> Result<ResolutionV1, SyncError> {
    match string(value)? {
        "kept-current" => Ok(ResolutionV1::KeptCurrent),
        "applied-incoming" => Ok(ResolutionV1::AppliedIncoming),
        "applied-merged" => Ok(ResolutionV1::AppliedMerged),
        _ => Err(invalid("conflict.resolve resolution is invalid")),
    }
}

fn parse_paths(value: &Value) -> Result<Vec<String>, SyncError> {
    let Some(values) = value.as_array() else {
        return Err(invalid("conflict.resolve paths must be an array"));
    };
    if !(1..=3).contains(&values.len()) {
        return Err(invalid(
            "conflict.resolve paths must contain one to three entries",
        ));
    }
    let mut paths = Vec::with_capacity(values.len());
    for value in values {
        let path = string(value)?;
        if path.is_empty() {
            return Err(invalid("conflict.resolve path must not be empty"));
        }
        ensure_limit(
            "MAX_CANONICAL_WORKSPACE_PATH_BYTES",
            MAX_CANONICAL_WORKSPACE_PATH_BYTES,
            path.len(),
        )?;
        if !canonical_workspace_path_meets_shared_bounds(path) {
            return Err(invalid(
                "conflict.resolve path contains an ASCII control character",
            ));
        }
        let (classification, normalized) = classify_engine_file_path_normalized(path);
        if classification != PathClassification::Tracked || normalized.as_deref() != Some(path) {
            return Err(invalid(
                "conflict.resolve path is not a canonical tracked workspace path",
            ));
        }
        paths.push(path.to_owned());
    }
    if paths.iter().collect::<BTreeSet<_>>().len() != paths.len() {
        return Err(invalid("conflict.resolve paths must be distinct"));
    }
    Ok(paths)
}

pub(crate) fn path_ref(value: &Value, path_count: usize) -> Result<usize, SyncError> {
    let value = usize::try_from(wire_integer(value)?)
        .map_err(|_| invalid("conflict.resolve pathRef is outside the wire range"))?;
    if value >= path_count {
        return Err(invalid(
            "conflict.resolve pathRef does not reference the path table",
        ));
    }
    Ok(value)
}

fn parse_head(value: &Value, path_count: usize) -> Result<HeadV1, SyncError> {
    let Some(record) = value.as_object() else {
        return Err(invalid("conflict.resolve head must be an object"));
    };
    match record.get("present").and_then(Value::as_bool) {
        Some(false) => {
            let record = exact_object(
                value,
                &["present", "pathRef"],
                "conflict.resolve absent head has unknown or missing fields",
            )?;
            Ok(HeadV1::Absent {
                path_ref: path_ref(field(record, "pathRef")?, path_count)?,
            })
        }
        Some(true) => {
            let record = exact_object(
                value,
                &[
                    "present",
                    "pathRef",
                    "objectId",
                    "latestMomentId",
                    "contentKind",
                    "blobSha256",
                    "byteLength",
                    "updatedAtMs",
                ],
                "conflict.resolve present head has unknown or missing fields",
            )?;
            let content_kind = match string(field(record, "contentKind")?)? {
                "text" => HeadContentKindV1::Text,
                "binary" => HeadContentKindV1::Binary,
                _ => return Err(invalid("conflict.resolve head contentKind is invalid")),
            };
            Ok(HeadV1::Present(PresentHeadV1 {
                path_ref: path_ref(field(record, "pathRef")?, path_count)?,
                object_id: identifier(field(record, "objectId")?)?,
                latest_moment_id: identifier(field(record, "latestMomentId")?)?,
                content_kind,
                blob_sha256: sha256(field(record, "blobSha256")?)?,
                byte_length: wire_integer(field(record, "byteLength")?)?,
                updated_at_ms: wire_integer(field(record, "updatedAtMs")?)?,
            }))
        }
        None => Err(invalid(
            "conflict.resolve head present field must be a boolean",
        )),
    }
}

fn optional_bounded_text(
    value: &Value,
    constraint: &'static str,
    limit: usize,
) -> Result<Option<String>, SyncError> {
    if value.is_null() {
        return Ok(None);
    }
    let value = string(value)?;
    ensure_limit(constraint, limit, value.len())?;
    Ok(Some(value.to_owned()))
}

fn parse_metadata(value: &Value) -> Result<MetadataV1, SyncError> {
    let record = exact_object(
        value,
        &["origin", "summary", "correlationId"],
        "conflict.resolve metadata has unknown or missing fields",
    )?;
    let origin = string(field(record, "origin")?)?;
    if !matches!(
        origin,
        "api" | "local-file" | "restore" | "sync" | "unknown"
    ) {
        return Err(invalid("conflict.resolve metadata origin is invalid"));
    }
    Ok(MetadataV1 {
        origin: origin.to_owned(),
        summary: optional_bounded_text(
            field(record, "summary")?,
            "MAX_METADATA_FIELD_BYTES",
            dohc_engine_domain::MAX_METADATA_FIELD_BYTES,
        )?,
        correlation_id: optional_bounded_text(
            field(record, "correlationId")?,
            "MAX_METADATA_FIELD_BYTES",
            dohc_engine_domain::MAX_METADATA_FIELD_BYTES,
        )?,
    })
}

fn author_field(value: &Value) -> Result<String, SyncError> {
    let value = string(value)?;
    if value.is_empty() {
        return Err(invalid("conflict.resolve author field must not be empty"));
    }
    ensure_limit(
        "MAX_AUTHOR_FIELD_BYTES",
        dohc_engine_domain::MAX_AUTHOR_FIELD_BYTES,
        value.len(),
    )?;
    if value.bytes().any(|byte| byte.is_ascii_control()) {
        return Err(invalid(
            "conflict.resolve author field contains an ASCII control character",
        ));
    }
    Ok(value.to_owned())
}

fn parse_author(value: &Value) -> Result<Option<AgentAuthorV1>, SyncError> {
    if value.is_null() {
        return Ok(None);
    }
    let record = exact_object(
        value,
        &["kind", "agentId", "onBehalfOf", "agentRunId"],
        "conflict.resolve author has unknown or missing fields",
    )?;
    if string(field(record, "kind")?)? != "agent" {
        return Err(invalid("conflict.resolve author kind must be agent"));
    }
    Ok(Some(AgentAuthorV1 {
        agent_id: author_field(field(record, "agentId")?)?,
        on_behalf_of: if field(record, "onBehalfOf")?.is_null() {
            None
        } else {
            Some(author_field(field(record, "onBehalfOf")?)?)
        },
        agent_run_id: if field(record, "agentRunId")?.is_null() {
            None
        } else {
            Some(author_field(field(record, "agentRunId")?)?)
        },
    }))
}

fn nullable_wire_integer(value: &Value) -> Result<Option<i64>, SyncError> {
    if value.is_null() {
        Ok(None)
    } else {
        wire_integer(value).map(Some)
    }
}

fn parse_effect_context(value: &Value) -> Result<EffectContextV1, SyncError> {
    let record = exact_object(
        value,
        &[
            "recordedAtMs",
            "metadata",
            "author",
            "currentObjectCreatedAtMs",
            "resultObjectCreatedAtMs",
        ],
        "conflict.resolve effectContext has unknown or missing fields",
    )?;
    Ok(EffectContextV1 {
        recorded_at_ms: wire_integer(field(record, "recordedAtMs")?)?,
        metadata: parse_metadata(field(record, "metadata")?)?,
        author: parse_author(field(record, "author")?)?,
        current_object_created_at_ms: nullable_wire_integer(field(
            record,
            "currentObjectCreatedAtMs",
        )?)?,
        result_object_created_at_ms: nullable_wire_integer(field(
            record,
            "resultObjectCreatedAtMs",
        )?)?,
    })
}

fn parse_effects(value: &Value) -> Result<Vec<EffectV1>, SyncError> {
    let Some(values) = value.as_array() else {
        return Err(invalid("conflict.resolve effects must be an array"));
    };
    if values.len() > 2 {
        return Err(invalid(
            "conflict.resolve effects must contain at most two entries",
        ));
    }
    values
        .iter()
        .map(|value| {
            let record = exact_object(
                value,
                &["kind", "momentId", "payloadSha256"],
                "conflict.resolve effect has unknown or missing fields",
            )?;
            let kind = match string(field(record, "kind")?)? {
                "delete" => EffectKindV1::Delete,
                "write" => EffectKindV1::Write,
                _ => return Err(invalid("conflict.resolve effect kind is invalid")),
            };
            Ok(EffectV1 {
                kind,
                moment_id: identifier(field(record, "momentId")?)?,
                payload_sha256: sha256(field(record, "payloadSha256")?)?,
            })
        })
        .collect()
}

fn parse_successor(value: &Value) -> Result<Option<SuccessorV1>, SyncError> {
    if value.is_null() {
        return Ok(None);
    }
    let record = exact_object(
        value,
        &[
            "lineageClaimId",
            "epochTag",
            "contentKind",
            "resultSha256",
            "updateBlobSha256",
            "stateVectorBlobSha256",
        ],
        "conflict.resolve successor has unknown or missing fields",
    )?;
    let content_kind = match string(field(record, "contentKind")?)? {
        "plaintext" => SuccessorContentKindV1::Plaintext,
        "richdoc" => SuccessorContentKindV1::Richdoc,
        "scene" => SuccessorContentKindV1::Scene,
        _ => return Err(invalid("conflict.resolve successor contentKind is invalid")),
    };
    Ok(Some(SuccessorV1 {
        lineage_claim_id: sha256(field(record, "lineageClaimId")?)?,
        epoch_tag: sha256(field(record, "epochTag")?)?,
        content_kind,
        result_sha256: sha256(field(record, "resultSha256")?)?,
        update_blob_sha256: sha256(field(record, "updateBlobSha256")?)?,
        state_vector_blob_sha256: sha256(field(record, "stateVectorBlobSha256")?)?,
    }))
}

fn parse_lineage_transition(value: &Value) -> Result<Option<LineageTransitionV1>, SyncError> {
    if value.is_null() {
        return Ok(None);
    }
    let record = exact_object(
        value,
        &[
            "predecessorClaimId",
            "predecessorStateVectorSha256",
            "predecessorDeleteSetSha256",
            "artifactPreimageSha256",
            "successor",
        ],
        "conflict.resolve lineageTransition has unknown or missing fields",
    )?;
    Ok(Some(LineageTransitionV1 {
        predecessor_claim_id: sha256(field(record, "predecessorClaimId")?)?,
        predecessor_state_vector_sha256: sha256(field(record, "predecessorStateVectorSha256")?)?,
        predecessor_delete_set_sha256: sha256(field(record, "predecessorDeleteSetSha256")?)?,
        artifact_preimage_sha256: sha256(field(record, "artifactPreimageSha256")?)?,
        successor: parse_successor(field(record, "successor")?)?,
    }))
}

fn same_projected_content(left: &HeadV1, right: &HeadV1) -> bool {
    match (left, right) {
        (HeadV1::Absent { .. }, HeadV1::Absent { .. }) => true,
        (HeadV1::Present(left), HeadV1::Present(right)) => {
            left.path_ref == right.path_ref
                && left.content_kind == right.content_kind
                && left.blob_sha256 == right.blob_sha256
                && left.byte_length == right.byte_length
        }
        _ => false,
    }
}

fn same_object_and_projected_content(left: &HeadV1, right: &HeadV1) -> bool {
    same_projected_content(left, right)
        && match (left.present(), right.present()) {
            (None, None) => true,
            (Some(left), Some(right)) => left.object_id == right.object_id,
            _ => false,
        }
}

fn validate_bindings(payload: &ConflictResolveV1) -> Result<(), SyncError> {
    let pair_matches = matches!(
        (payload.chosen_from, payload.resolution),
        (ResolveChoiceV1::Current, ResolutionV1::KeptCurrent)
            | (ResolveChoiceV1::Incoming, ResolutionV1::AppliedIncoming)
            | (ResolveChoiceV1::Merged, ResolutionV1::AppliedMerged)
    );
    if !pair_matches {
        return Err(invalid(
            "conflict.resolve chosenFrom and resolution do not match",
        ));
    }
    if payload.current.path_ref() != 0 {
        return Err(invalid(
            "conflict.resolve current head must reference paths[0]",
        ));
    }
    let used_paths = [
        payload.current.path_ref(),
        payload.incoming.path_ref(),
        payload.result.path_ref(),
    ]
    .into_iter()
    .chain(payload.exported_before.iter().map(HeadV1::path_ref))
    .collect::<BTreeSet<_>>();
    if used_paths.len() != payload.paths.len() {
        return Err(invalid("conflict.resolve path table has an unused entry"));
    }
    if let Some(exported) = &payload.exported_before
        && (payload.lineage_transition.is_some()
            || payload.current.present().is_none()
            || exported.present().is_some_and(|head| {
                Some(&head.object_id) != payload.current.present().map(|head| &head.object_id)
            }))
    {
        return Err(invalid(
            "conflict.resolve exported preimage must name its unclaimed object",
        ));
    }
    if payload.current.present().is_some()
        != payload
            .effect_context
            .current_object_created_at_ms
            .is_some()
    {
        return Err(invalid(
            "conflict.resolve current creation time does not match its head",
        ));
    }
    if payload.result.present().is_some()
        != payload.effect_context.result_object_created_at_ms.is_some()
    {
        return Err(invalid(
            "conflict.resolve result creation time does not match its head",
        ));
    }
    if let (Some(current), Some(result)) = (payload.current.present(), payload.result.present())
        && current.object_id == result.object_id
        && payload.effect_context.current_object_created_at_ms
            != payload.effect_context.result_object_created_at_ms
    {
        return Err(invalid(
            "conflict.resolve gives one object conflicting creation times",
        ));
    }
    match payload.resolution {
        ResolutionV1::KeptCurrent
            if !same_object_and_projected_content(&payload.current, &payload.result) =>
        {
            return Err(invalid(
                "conflict.resolve kept-current result does not equal current",
            ));
        }
        ResolutionV1::AppliedIncoming
            if !same_projected_content(&payload.incoming, &payload.result) =>
        {
            return Err(invalid(
                "conflict.resolve applied-incoming result does not match incoming content",
            ));
        }
        ResolutionV1::AppliedMerged => match payload.result.present() {
            Some(result)
                if result.content_kind == HeadContentKindV1::Text && result.path_ref == 0 => {}
            _ => {
                return Err(invalid(
                    "conflict.resolve applied-merged requires text on the current path",
                ));
            }
        },
        _ => {}
    }

    let expected_effects = expected_effect_kinds(&payload.current, &payload.result);
    if payload.effects.len() != expected_effects.len()
        || payload
            .effects
            .iter()
            .zip(expected_effects)
            .any(|(effect, expected)| effect.kind != *expected)
    {
        return Err(invalid(
            "conflict.resolve effects do not match the ordered state transition",
        ));
    }
    if payload
        .effects
        .iter()
        .map(|effect| effect.moment_id.as_str())
        .collect::<BTreeSet<_>>()
        .len()
        != payload.effects.len()
    {
        return Err(invalid("conflict.resolve effect moment IDs must be unique"));
    }
    if let Some(write) = payload
        .effects
        .iter()
        .find(|effect| effect.kind == EffectKindV1::Write)
    {
        let Some(result) = payload.result.present() else {
            return Err(invalid(
                "conflict.resolve write effect requires a present result",
            ));
        };
        if result.latest_moment_id != write.moment_id {
            return Err(invalid(
                "conflict.resolve write effect does not match result latestMomentId",
            ));
        }
        if result.updated_at_ms != payload.effect_context.recorded_at_ms {
            return Err(invalid(
                "conflict.resolve write result timestamp does not match effectContext",
            ));
        }
    }

    if let Some(lineage) = payload.lineage_transition.as_ref() {
        let Some(current) = payload.current.present() else {
            return Err(invalid(
                "conflict.resolve lineage transition requires a present current head",
            ));
        };
        if lineage.artifact_preimage_sha256 != current.blob_sha256 {
            return Err(invalid(
                "conflict.resolve lineage artifact preimage does not match current",
            ));
        }
        match lineage.successor.as_ref() {
            Some(successor) => {
                let Some(result) = payload.result.present() else {
                    return Err(invalid(
                        "conflict.resolve successor requires a present text result",
                    ));
                };
                if current.content_kind != HeadContentKindV1::Text
                    || result.content_kind != HeadContentKindV1::Text
                    || current.object_id != result.object_id
                {
                    return Err(invalid(
                        "conflict.resolve successor must replace the same text object",
                    ));
                }
                if successor.lineage_claim_id != successor.update_blob_sha256 {
                    return Err(invalid(
                        "conflict.resolve successor claim does not equal its update blob",
                    ));
                }
                if successor.result_sha256 != result.blob_sha256 {
                    return Err(invalid(
                        "conflict.resolve successor result does not match the result head",
                    ));
                }
            }
            None if payload.result.present().is_some_and(|head| {
                head.content_kind == HeadContentKindV1::Text && head.object_id == current.object_id
            }) =>
            {
                return Err(invalid(
                    "conflict.resolve text lineage transition requires a successor",
                ));
            }
            None => {}
        }
    }
    Ok(())
}

fn metadata_value(metadata: &MetadataV1) -> Value {
    json!({
        "origin": metadata.origin,
        "summary": metadata.summary,
        "correlationId": metadata.correlation_id,
    })
}

fn wire_author_value(author: Option<&AgentAuthorV1>) -> Value {
    let Some(author) = author else {
        return Value::Null;
    };
    json!({
        "kind": "agent",
        "agentId": author.agent_id,
        "onBehalfOf": author.on_behalf_of.as_deref().and_then(crate::outbound::relay_person_id),
        "agentRunId": author.agent_run_id,
    })
}

/// The effect moment's authors: the resolving agent as a list of one.
fn authors_value(author: Option<&AgentAuthorV1>) -> Value {
    let Some(author) = author else {
        return Value::Null;
    };
    let mut value = json!({
        "kind": "agent",
        "agentId": author.agent_id,
    });
    if let Some(person_id) = author
        .on_behalf_of
        .as_deref()
        .and_then(crate::outbound::relay_person_id)
    {
        value
            .as_object_mut()
            .expect("agent author is an object")
            .insert("onBehalfOf".to_owned(), json!(person_id));
    }
    if let Some(agent_run_id) = author.agent_run_id.as_ref() {
        value
            .as_object_mut()
            .expect("agent author is an object")
            .insert("agentRunId".to_owned(), json!(agent_run_id));
    }
    json!([value])
}

fn delete_shadow(
    payload: &ConflictResolveV1,
    effect: &EffectV1,
    effect_index: usize,
) -> Result<Value, SyncError> {
    let current = payload
        .current
        .present()
        .ok_or_else(|| invalid("conflict.resolve delete effect requires a present current head"))?;
    let created_at_ms = payload
        .effect_context
        .current_object_created_at_ms
        .ok_or_else(|| invalid("conflict.resolve delete effect has no object creation time"))?;
    let path = &payload.paths[current.path_ref];
    Ok(json!({
        "conflictId": payload.conflict_id,
        "conflictEffectIndex": effect_index,
        "momentId": effect.moment_id,
        "versionId": payload.target_version_id,
        "objectId": current.object_id,
        "objectCreatedAtMs": created_at_ms,
        "path": path,
        "recordedAtMs": payload.effect_context.recorded_at_ms,
        "operation": "delete",
        "payloadBeforeBlobSha256": current.blob_sha256,
        "payloadBeforePath": path,
        "payloadAfterBlobSha256": current.blob_sha256,
        "payloadAfterPath": path,
        "payloadBeforeContentKind": current.content_kind.as_str(),
        "payloadBeforeByteLength": current.byte_length,
        "payloadAfterContentKind": current.content_kind.as_str(),
        "payloadAfterByteLength": current.byte_length,
        "metadata": metadata_value(&payload.effect_context.metadata),
        "authors": authors_value(payload.effect_context.author.as_ref()),
        "beforePresent": "present",
        "beforeObjectId": current.object_id,
        "beforeVersionId": payload.target_version_id,
        "beforePath": path,
        "beforeBlobSha256": current.blob_sha256,
        "beforeContentKind": current.content_kind.as_str(),
        "beforeByteLength": current.byte_length,
        "beforeUpdatedAtMs": current.updated_at_ms,
        "beforeLatestMomentId": current.latest_moment_id,
        "beforeMetadata": Value::Null,
    }))
}

fn effect_shadow(
    payload: &ConflictResolveV1,
    effect: &EffectV1,
    effect_index: usize,
) -> Result<Value, SyncError> {
    let mut shadow = match effect.kind {
        EffectKindV1::Delete => delete_shadow(payload, effect, effect_index)?,
        EffectKindV1::Write => write_shadow(payload, effect, effect_index)?,
    };
    if let Some(exported) = &payload.exported_before
        && shadow["objectId"].as_str()
            == payload
                .current
                .present()
                .map(|head| head.object_id.as_str())
    {
        let absent = HeadV1::Absent {
            path_ref: payload.result.path_ref(),
        };
        let before = if effect.kind == EffectKindV1::Write
            && payload.effects[..effect_index]
                .iter()
                .any(|effect| effect.kind == EffectKindV1::Delete)
        {
            &absent
        } else {
            exported
        };
        portable_head_before(payload, before).apply_to(&mut shadow);
        shadow["beforeMetadata"] = Value::Null;
    }
    Ok(shadow)
}

fn portable_head_before(
    payload: &ConflictResolveV1,
    head: &HeadV1,
) -> crate::outbound::PortableBefore {
    let published = match head {
        HeadV1::Absent { .. } => json!({"operation":"delete"}),
        HeadV1::Present(head) => json!({
            "operation":"write", "versionId":payload.target_version_id, "objectId":head.object_id,
            "momentId":head.latest_moment_id, "recordedAtMs":head.updated_at_ms,
            "payloadAfterPath":payload.paths[head.path_ref], "payloadAfterContentKind":head.content_kind.as_str(),
            "payloadAfterBlobSha256":head.blob_sha256, "payloadAfterByteLength":head.byte_length,
            "metadata":Value::Null,
        }),
    };
    crate::outbound::PortableBefore::published(&published)
}

fn write_shadow(
    payload: &ConflictResolveV1,
    effect: &EffectV1,
    effect_index: usize,
) -> Result<Value, SyncError> {
    let result = payload
        .result
        .present()
        .ok_or_else(|| invalid("conflict.resolve write effect requires a present result head"))?;
    let created_at_ms = payload
        .effect_context
        .result_object_created_at_ms
        .ok_or_else(|| invalid("conflict.resolve write effect has no object creation time"))?;
    let path = &payload.paths[result.path_ref];
    let before = payload
        .current
        .present()
        .filter(|current| current.path_ref == result.path_ref);
    Ok(json!({
        "conflictId": payload.conflict_id,
        "conflictEffectIndex": effect_index,
        "momentId": effect.moment_id,
        "versionId": payload.target_version_id,
        "objectId": result.object_id,
        "objectCreatedAtMs": created_at_ms,
        "path": path,
        "recordedAtMs": payload.effect_context.recorded_at_ms,
        "operation": "write",
        "payloadBeforeBlobSha256": before.map(|head| head.blob_sha256.as_str()),
        "payloadBeforePath": before.map(|head| payload.paths[head.path_ref].as_str()),
        "payloadAfterBlobSha256": result.blob_sha256,
        "payloadAfterPath": path,
        "payloadBeforeContentKind": before.map(|head| head.content_kind.as_str()),
        "payloadBeforeByteLength": before.map(|head| head.byte_length),
        "payloadAfterContentKind": result.content_kind.as_str(),
        "payloadAfterByteLength": result.byte_length,
        "metadata": metadata_value(&payload.effect_context.metadata),
        "authors": authors_value(payload.effect_context.author.as_ref()),
        "beforePresent": if before.is_some() { "present" } else { "null" },
        "beforeObjectId": before.map(|head| head.object_id.as_str()),
        "beforeVersionId": before.map(|_| payload.target_version_id.as_str()),
        "beforePath": before.map(|head| payload.paths[head.path_ref].as_str()),
        "beforeBlobSha256": before.map(|head| head.blob_sha256.as_str()),
        "beforeContentKind": before.map(|head| head.content_kind.as_str()),
        "beforeByteLength": before.map(|head| head.byte_length),
        "beforeUpdatedAtMs": before.map(|head| head.updated_at_ms),
        "beforeLatestMomentId": before.map(|head| head.latest_moment_id.as_str()),
        "beforeMetadata": Value::Null,
    }))
}

fn blob_roots(payload: &ConflictResolveV1) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut text = BTreeSet::new();
    let mut binary = BTreeSet::new();
    let mut ydoc = BTreeSet::new();
    for head in [&payload.current, &payload.incoming, &payload.result]
        .into_iter()
        .chain(payload.exported_before.iter())
        .filter_map(HeadV1::present)
    {
        match head.content_kind {
            HeadContentKindV1::Text => {
                text.insert(head.blob_sha256.clone());
            }
            HeadContentKindV1::Binary => {
                binary.insert(head.blob_sha256.clone());
            }
        }
    }
    if let Some(successor) = payload
        .lineage_transition
        .as_ref()
        .and_then(|transition| transition.successor.as_ref())
    {
        ydoc.insert(successor.update_blob_sha256.clone());
        ydoc.insert(successor.state_vector_blob_sha256.clone());
    }
    (
        text.into_iter().collect(),
        binary.into_iter().collect(),
        ydoc.into_iter().collect(),
    )
}

fn head_value(head: &HeadV1) -> Value {
    match head {
        HeadV1::Absent { path_ref } => json!({
            "present": false,
            "pathRef": path_ref,
        }),
        HeadV1::Present(head) => json!({
            "present": true,
            "pathRef": head.path_ref,
            "objectId": head.object_id,
            "latestMomentId": head.latest_moment_id,
            "contentKind": head.content_kind.as_str(),
            "blobSha256": head.blob_sha256,
            "byteLength": head.byte_length,
            "updatedAtMs": head.updated_at_ms,
        }),
    }
}

fn lineage_transition_value(transition: Option<&LineageTransitionV1>) -> Value {
    let Some(transition) = transition else {
        return Value::Null;
    };
    let successor = transition
        .successor
        .as_ref()
        .map_or(Value::Null, |successor| {
            json!({
                "lineageClaimId": successor.lineage_claim_id,
                "epochTag": successor.epoch_tag,
                "contentKind": match successor.content_kind {
                    SuccessorContentKindV1::Plaintext => "plaintext",
                    SuccessorContentKindV1::Richdoc => "richdoc",
                    SuccessorContentKindV1::Scene => "scene",
                },
                "resultSha256": successor.result_sha256,
                "updateBlobSha256": successor.update_blob_sha256,
                "stateVectorBlobSha256": successor.state_vector_blob_sha256,
            })
        });
    json!({
        "predecessorClaimId": transition.predecessor_claim_id,
        "predecessorStateVectorSha256": transition.predecessor_state_vector_sha256,
        "predecessorDeleteSetSha256": transition.predecessor_delete_set_sha256,
        "artifactPreimageSha256": transition.artifact_preimage_sha256,
        "successor": successor,
    })
}

fn payload_value(payload: &ConflictResolveV1) -> Value {
    let chosen_from = match payload.chosen_from {
        ResolveChoiceV1::Current => "current",
        ResolveChoiceV1::Incoming => "incoming",
        ResolveChoiceV1::Merged => "merged",
    };
    let resolution = match payload.resolution {
        ResolutionV1::KeptCurrent => "kept-current",
        ResolutionV1::AppliedIncoming => "applied-incoming",
        ResolutionV1::AppliedMerged => "applied-merged",
    };
    let effects = payload
        .effects
        .iter()
        .map(|effect| {
            json!({
                "kind": match effect.kind {
                    EffectKindV1::Delete => "delete",
                    EffectKindV1::Write => "write",
                },
                "momentId": effect.moment_id,
                "payloadSha256": effect.payload_sha256,
            })
        })
        .collect::<Vec<_>>();
    let mut value = json!({
        "formatVersion": FORMAT_VERSION,
        "workspaceId": payload.workspace_id,
        "conflictId": payload.conflict_id,
        "status": "resolved",
        "chosenFrom": chosen_from,
        "resolution": resolution,
        "targetVersionId": payload.target_version_id,
        "sourceVersionId": payload.source_version_id,
        "paths": payload.paths,
        "transition": {
            "current": head_value(&payload.current),
            "incoming": head_value(&payload.incoming),
            "result": head_value(&payload.result),
        },
        "effectContext": {
            "recordedAtMs": payload.effect_context.recorded_at_ms,
            "metadata": metadata_value(&payload.effect_context.metadata),
            "author": wire_author_value(payload.effect_context.author.as_ref()),
            "currentObjectCreatedAtMs": payload.effect_context.current_object_created_at_ms,
            "resultObjectCreatedAtMs": payload.effect_context.result_object_created_at_ms,
        },
        "effects": effects,
        "lineageTransition": lineage_transition_value(payload.lineage_transition.as_ref()),
    });
    if let Some(exported) = &payload.exported_before {
        value["exportedBefore"] = head_value(exported);
    }
    value
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ImportedHeadDisposition {
    ExactCurrent,
    ReviewedSide,
    AlreadyResult,
    Diverged,
}

pub(crate) fn apply_imported_conflict_resolve_v1_in_tx(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    search_policy: Option<&SearchPolicySnapshot>,
    leases: &dyn LeaseProbe,
) -> Result<ConflictApplyResult, SyncError> {
    let validated = validate_conflict_resolve_v1(
        &envelope.payload,
        ConflictResolveEnvelopeContext {
            workspace_id: &envelope.workspace_id,
            recorded_at_ms: envelope.recorded_at_ms,
        },
    )?;
    if let Some(author) = &validated.payload.effect_context.author {
        refuse_personal_agent(&author.agent_id)?;
    }
    require_imported_roots(tx, &validated)?;
    let payload = &validated.payload;
    // A resolution can name the file without a write that would check the name.
    if let Some(result) = payload.result.present()
        && result.content_kind == HeadContentKindV1::Binary
    {
        let path = &payload.paths[result.path_ref];
        crate::moment_apply::is_received_large_file(tx, &result.blob_sha256, Some(path))?;
    }
    let conversion = match note_format_two::received(tx, payload)? {
        note_format_two::Received::NotAConversion => false,
        note_format_two::Received::Conversion => true,
        note_format_two::Received::NothingToInstall => {
            return Ok(ConflictApplyResult {
                conflict_id: payload.conflict_id.clone(),
                inserted: None,
                matched: true,
                record_facts: None,
            });
        }
    };
    let (mut disposition, live) = classify_imported_head(tx, envelope, payload)?;
    if payload.result.present().is_none()
        && live.present().is_none()
        && reviewed_note_moved_here(tx, payload, &live)?.is_some()
    {
        // The deletion that was kept is of a file with another name here.
        disposition = ImportedHeadDisposition::Diverged;
    }

    let key = payload
        .current
        .present()
        .map(|current| {
            DocKey::new(
                &payload.workspace_id,
                &payload.target_version_id,
                &current.object_id,
            )
            .map_err(|_| SyncError::InvalidInput {
                reason: "conflict.resolve Y.Doc coordinates are invalid",
            })
        })
        .transpose()?;
    ensure_no_live_ydoc_session(payload, leases)?;
    let rival = key
        .as_ref()
        .map(|key| reviewed_rival_successor(tx, payload, key))
        .transpose()?
        .flatten();
    if let Some(rival) = rival.as_ref().filter(|rival| !rival.import_wins) {
        for shadow in &validated.shadows {
            crate::moment_apply::record_conflict_parent_shadow_in_tx(
                tx,
                &payload.workspace_id,
                shadow,
            )?;
        }
        archive_conflicting_successor(tx, payload, &rival.review_id, envelope.recorded_at_ms)?;
        return Ok(ConflictApplyResult {
            conflict_id: payload.conflict_id.clone(),
            inserted: None,
            matched: true,
            record_facts: None,
        });
    }
    if rival.is_some() {
        preserve_unreviewed_local_text(tx, payload, key.as_ref(), envelope, search_policy)?;
        let key = key.as_ref().unwrap();
        let renamed: Option<String> = tx.query_row(
            "SELECT s.path FROM snapshots s JOIN ydoc_docs d \
             ON d.workspace_id=s.workspace_id AND d.version_id=s.version_id AND d.object_id=s.object_id \
             WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3 AND s.path=d.path AND s.path<>?4",
            params![key.workspace_id,key.version_id,key.object_id,payload.paths[payload.current.path_ref()]],
            |row| row.get(0),
        ).optional().map_err(SyncError::corrupt)?;
        if let Some(path) = renamed {
            for shadow in &validated.shadows {
                crate::moment_apply::record_conflict_parent_shadow_in_tx(
                    tx,
                    &payload.workspace_id,
                    shadow,
                )?;
            }
            let mut review_payload = payload.clone();
            let path_ref = intern_path(&mut review_payload.paths, &path);
            let renamed_head = imported_live_head(tx, &review_payload, path_ref)?;
            let note_here =
                replaced_local_note(tx, payload, key)?.unwrap_or(LiveNoteHere::AsReviewed);
            let record_facts =
                commit_imported_lineage(tx, envelope, payload, Some(key), &note_here, false)?;
            tx.execute("UPDATE ydoc_docs SET path=?4 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                params![key.workspace_id,key.version_id,key.object_id,path]).map_err(SyncError::persist)?;
            let (review_id, inserted) =
                open_divergent_result_review(tx, envelope, &review_payload, &renamed_head)?;
            return Ok(ConflictApplyResult {
                conflict_id: review_id,
                inserted: Some(inserted),
                matched: false,
                record_facts,
            });
        }
        disposition = ImportedHeadDisposition::ReviewedSide;
    }
    let same_text = if disposition == ImportedHeadDisposition::AlreadyResult && rival.is_none() {
        key.as_ref()
            .map(|key| same_text_note(tx, payload, key))
            .transpose()?
            .flatten()
    } else {
        None
    };
    if reviewed_names_apart(payload) {
        show_this_file_as_it_is_in_tx(tx, payload, false)?;
    }
    // A device that answered before an edit arrived asks again under a new id.
    let asked_here = open_question_about_the_names(tx, payload)?.map(|conflict_id| {
        let mut asked = payload.clone();
        asked.conflict_id = conflict_id;
        asked
    });
    let payload = asked_here.as_ref().unwrap_or(payload);
    let mut materialization_changes = Vec::new();
    let AskedAboutNames {
        mirrored,
        missed_an_edit,
    } = asked_about_names(tx, envelope, payload)?;
    let name_is_taken = kept_name_is_taken(tx, payload)?;
    let takes_kept_name =
        rival.is_none() && reviewed_under_another_name(tx, payload, &live, missed_an_edit)?;
    if takes_kept_name {
        // The file moves below, once nothing else asks for a review.
        disposition = ImportedHeadDisposition::ExactCurrent;
    }
    if !missed_an_edit && same_text.as_ref().is_some_and(|note| !note.import_wins) {
        for shadow in &validated.shadows {
            crate::moment_apply::record_conflict_parent_shadow_in_tx(
                tx,
                &payload.workspace_id,
                shadow,
            )?;
        }
        archive_conflicting_successor(tx, payload, &payload.conflict_id, envelope.recorded_at_ms)?;
        if asks_about_an_unseen_version(tx, envelope, payload)? {
            ask_from_the_reviewed_version(tx, payload)?;
            keep_asking_in_tx(tx, payload)?;
        } else {
            close_imported_conflict(tx, payload, mirrored)?;
        }
        close_settled_questions(tx, payload, Some(envelope))?;
        return Ok(ConflictApplyResult {
            conflict_id: payload.conflict_id.clone(),
            inserted: None,
            matched: true,
            record_facts: None,
        });
    }
    if rival.is_none()
        && same_text.is_none()
        && let (Some(key), Some(transition)) = (key.as_ref(), payload.lineage_transition.as_ref())
        && let Some(marker) =
            dohc_engine_collab::read_marker_in(tx, key).map_err(map_local_collab_error)?
        && marker.lineage_parent_claim_id.as_deref()
            == Some(transition.predecessor_claim_id.as_str())
        && marker.lineage_claim_id.as_deref()
            != transition
                .successor
                .as_ref()
                .map(|successor| successor.lineage_claim_id.as_str())
    {
        // A different local resolution is a new decision, even if it kept a reviewed side.
        disposition = ImportedHeadDisposition::Diverged;
    }
    if name_is_taken {
        // Another file here has the kept name. Neither may replace the other.
        disposition = ImportedHeadDisposition::Diverged;
    }
    let moved = if disposition == ImportedHeadDisposition::ReviewedSide {
        reviewed_note_moved_here(tx, payload, &live)?
    } else {
        None
    };
    if moved.is_some() {
        // Taking the result up would give the note a second path here.
        disposition = ImportedHeadDisposition::Diverged;
    }
    if disposition != ImportedHeadDisposition::Diverged
        && payload.lineage_transition.is_none()
        && !unbound_receiver_lineages_match_reviewed_sides(tx, payload)?
    {
        disposition = ImportedHeadDisposition::Diverged;
    }
    let successor_already_installed = if let (Some(key), Some(successor)) = (
        key.as_ref(),
        payload
            .lineage_transition
            .as_ref()
            .and_then(|transition| transition.successor.as_ref()),
    ) {
        dohc_engine_collab::read_marker_in(tx, key)
            .map_err(map_local_collab_error)?
            .is_some_and(|marker| {
                marker.lineage_claim_id.as_deref() == Some(successor.lineage_claim_id.as_str())
            })
    } else {
        false
    };
    let mut retired = None;
    // Read once: applying the answer below changes what this looks at.
    let mut note_here = LiveNoteHere::AsReviewed;
    if disposition != ImportedHeadDisposition::Diverged {
        match preflight_imported_lineage(tx, payload, key.as_ref(), disposition) {
            Ok(here) => note_here = here,
            Err(SyncError::RetryableState { .. }) => {
                retired = retired_kept_predecessor(tx, payload, key.as_ref(), disposition)?;
                if retired.is_none() {
                    disposition = ImportedHeadDisposition::Diverged;
                }
            }
            Err(error) => return Err(error),
        }
    }

    if disposition != ImportedHeadDisposition::Diverged
        && reviewed_names_apart(payload)
        && payload.lineage_transition.is_some()
        && !successor_already_installed
        && let Some(key) = key.as_ref()
    {
        keep_unsaved_typing_in_tx(
            tx,
            key,
            &payload.paths[payload.current.path_ref()],
            envelope.recorded_at_ms,
            search_policy,
        )?;
    }
    let mut record_facts = None;
    // Only the name may tell which side of the shared question was kept.
    let unseen_version = asks_about_an_unseen_version(tx, envelope, payload)?;
    let missed_a_version = missed_an_edit || unseen_version;
    let settled_below = missed_a_version || reviewed_names_apart(payload);
    if unseen_version && disposition != ImportedHeadDisposition::Diverged {
        ask_from_the_reviewed_version(tx, payload)?;
    }
    match disposition {
        ImportedHeadDisposition::ExactCurrent => {
            if takes_kept_name {
                // The resolution's own write brings the file to its new name.
                let writes = payload.effects.is_empty();
                materialization_changes = take_kept_name_in_tx(
                    tx,
                    payload,
                    &payload.incoming,
                    &payload.current,
                    writes,
                    search_policy,
                )?;
            }
            for shadow in &validated.shadows {
                let result = crate::moment_apply::apply_conflict_parent_shadow_in_tx(
                    tx,
                    envelope,
                    shadow,
                    search_policy,
                )?;
                materialization_changes.extend(result.materialization_changes);
            }
            record_facts = commit_imported_lineage(
                tx,
                envelope,
                payload,
                key.as_ref(),
                &note_here,
                settled_below,
            )?;
            if missed_a_version {
                keep_asking_in_tx(tx, payload)?;
            } else {
                close_imported_conflict(tx, payload, mirrored)?;
            }
        }
        ImportedHeadDisposition::ReviewedSide => {
            let (shadow, preceding) = validated
                .shadows
                .split_last()
                .ok_or_else(|| invalid("reviewed text resolution has no write effect"))?;
            for shadow in preceding {
                crate::moment_apply::record_conflict_parent_shadow_in_tx(
                    tx,
                    &payload.workspace_id,
                    shadow,
                )?;
            }
            if reviewed_names_apart(payload)
                && payload.result.path_ref() != payload.current.path_ref()
                && let Some(left) = payload.current.present()
            {
                // This machine kept the other name, and that answer lost.
                materialization_changes.extend(leave_name_in_tx(tx, payload, left)?);
            }
            materialization_changes.extend(
                crate::moment_apply::adopt_conflict_parent_text_result_in_tx(
                    tx,
                    envelope,
                    shadow,
                    search_policy,
                    true,
                )?,
            );
            let revived = retired.is_some();
            if let (Some(lineage), Some(key)) = (retired, key.as_ref()) {
                lineage.reinstall_in_tx(tx, key, envelope.recorded_at_ms)?;
            }
            record_facts = commit_imported_lineage(
                tx,
                envelope,
                payload,
                key.as_ref(),
                &note_here,
                settled_below,
            )?;
            // This machine's conflict holds the kept copy as its incoming side.
            let receiver_deleted = payload.incoming.present().is_none();
            let named_mirrored = mirrored
                || (revived || receiver_deleted) && payload.chosen_from == ResolveChoiceV1::Current;
            if missed_a_version {
                keep_asking_in_tx(tx, payload)?;
            } else {
                close_imported_conflict(tx, payload, named_mirrored)?;
            }
        }
        ImportedHeadDisposition::AlreadyResult => {
            for shadow in &validated.shadows {
                crate::moment_apply::record_conflict_parent_shadow_in_tx(
                    tx,
                    &payload.workspace_id,
                    shadow,
                )?;
            }
            if !conversion
                && (payload
                    .lineage_transition
                    .as_ref()
                    .is_some_and(|transition| transition.successor.is_some())
                    || (payload.exported_before.is_some()
                        && payload
                            .effects
                            .last()
                            .is_some_and(|effect| effect.kind == EffectKindV1::Write)))
                && let Some(result) = payload.result.present()
                && let Some(current) = live.present()
                && current.latest_moment_id != result.latest_moment_id
                && (!successor_already_installed
                    || result.latest_moment_id < current.latest_moment_id)
            {
                let shadow = validated
                    .shadows
                    .last()
                    .ok_or_else(|| invalid("resolved text has no write effect"))?;
                materialization_changes.extend(
                    crate::moment_apply::adopt_conflict_parent_text_result_in_tx(
                        tx,
                        envelope,
                        shadow,
                        search_policy,
                        false,
                    )?,
                );
            }
            if payload
                .lineage_transition
                .as_ref()
                .is_none_or(|transition| transition.successor.is_some())
            {
                record_facts = commit_imported_lineage(
                    tx,
                    envelope,
                    payload,
                    key.as_ref(),
                    &note_here,
                    settled_below,
                )?;
            }
            if missed_a_version {
                keep_asking_about_the_result_in_tx(tx, payload, &live)?;
            } else {
                close_imported_conflict(tx, payload, mirrored)?;
            }
        }
        ImportedHeadDisposition::Diverged => {
            for shadow in &validated.shadows {
                crate::moment_apply::record_conflict_parent_shadow_in_tx(
                    tx,
                    &payload.workspace_id,
                    shadow,
                )?;
            }
            // The text here is a reviewed one, but its live note can't be replaced.
            let other_name = if takes_kept_name {
                Some(&payload.incoming)
            } else {
                Some(&payload.current).filter(|current| {
                    live == **current && live.path_ref() != payload.result.path_ref()
                })
            };
            if missed_an_edit
                && !name_is_taken
                && payload.result.present().is_some()
                && (other_name.is_some()
                    || live.path_ref() == payload.result.path_ref()
                        && same_object_and_projected_content(&live, &payload.result))
            {
                if let Some(left) = other_name {
                    let changes = take_kept_name_in_tx(
                        tx,
                        payload,
                        left,
                        &payload.result,
                        true,
                        search_policy,
                    )?;
                    crate::moment_apply::record_materialization_changes(tx, envelope, &changes)?;
                    if let Some(key) = &key {
                        tx.execute(
                            "UPDATE ydoc_docs SET path=?4 \
                             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                            params![
                                key.workspace_id,
                                key.version_id,
                                key.object_id,
                                payload.paths[payload.result.path_ref()]
                            ],
                        )
                        .map_err(SyncError::persist)?;
                    }
                    keep_asking_in_tx(tx, payload)?;
                } else {
                    keep_asking_about_the_result_in_tx(tx, payload, &live)?;
                }
                archive_conflicting_successor(
                    tx,
                    payload,
                    &payload.conflict_id,
                    envelope.recorded_at_ms,
                )?;
                show_answered_files_in_tx(tx, payload, &validated.shadows)?;
                return Ok(ConflictApplyResult {
                    conflict_id: payload.conflict_id.clone(),
                    inserted: Some(false),
                    matched: false,
                    record_facts: None,
                });
            }
            // A file this machine moved is reviewed at the path it has now.
            let names_apart = reviewed_names_apart(payload);
            let moved = if names_apart || payload.result.present().is_none() {
                reviewed_note_moved_here(tx, payload, &live)?
            } else {
                moved
            };
            let moved_review = moved
                .map(|path| {
                    let mut review = payload.clone();
                    let path_ref = intern_path(&mut review.paths, &path);
                    // The other name stays in the question when both moved it.
                    if !names_apart {
                        review.result = with_path_ref(review.result.clone(), path_ref);
                    }
                    imported_live_head(tx, &review, path_ref).map(|head| (review, head))
                })
                .transpose()?;
            let (review_payload, review_live) = moved_review
                .as_ref()
                .map_or((payload, &live), |(review, head)| (review, head));
            let (review_conflict_id, inserted) =
                open_divergent_result_review(tx, envelope, review_payload, review_live)?;
            preserve_unreviewed_local_text(tx, payload, key.as_ref(), envelope, search_policy)?;
            archive_conflicting_successor(
                tx,
                payload,
                &review_conflict_id,
                envelope.recorded_at_ms,
            )?;
            return Ok(ConflictApplyResult {
                conflict_id: review_conflict_id,
                inserted: Some(inserted),
                matched: false,
                record_facts: None,
            });
        }
    }
    show_answered_files_in_tx(tx, payload, &validated.shadows)?;
    if reviewed_names_apart(payload) {
        show_this_file_as_it_is_in_tx(tx, payload, true)?;
    }
    close_settled_questions(tx, payload, Some(envelope))?;
    if !materialization_changes.is_empty() {
        crate::moment_apply::record_materialization_changes(
            tx,
            envelope,
            &materialization_changes,
        )?;
    }
    Ok(ConflictApplyResult {
        conflict_id: payload.conflict_id.clone(),
        inserted: None,
        matched: true,
        record_facts,
    })
}

/// Show the files of an answer in the other open questions about them, as the
/// whole answer leaves them.
fn show_answered_files_in_tx(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    steps: &[serde_json::Value],
) -> Result<(), SyncError> {
    let files: std::collections::BTreeSet<_> =
        [&payload.current, &payload.incoming, &payload.result]
            .into_iter()
            .filter_map(|side| side.present().map(|file| file.object_id.as_str()))
            .chain(steps.iter().filter_map(|step| step["objectId"].as_str()))
            .collect();
    for object_id in files {
        crate::moment_apply::large_files::show_file_here_in_tx(
            tx,
            &payload.workspace_id,
            &payload.target_version_id,
            object_id,
        )?;
    }
    Ok(())
}

fn preserve_unreviewed_local_text(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    key: Option<&DocKey>,
    envelope: &ReplicationEnvelope,
    search_policy: Option<&SearchPolicySnapshot>,
) -> Result<(), SyncError> {
    let Some(key) = key else {
        return Ok(());
    };
    let Some(marker) =
        dohc_engine_collab::read_marker_in(tx, key).map_err(map_local_collab_error)?
    else {
        return Ok(());
    };
    let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_local_collab_error)?;
    let local = crate::project_ydoc_with_store(tx, key, &doc, marker.content_kind)?.content;
    let sha = dohc_engine_storage::hex_sha256(local.as_bytes());
    if payload
        .result
        .present()
        .is_some_and(|head| head.content_kind == HeadContentKindV1::Text && head.blob_sha256 == sha)
    {
        return Ok(());
    }
    let reviewed: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM conflicts WHERE workspace_id=?1 AND target_version_id=?2 \
         AND status='open' AND ((current_object_id=?3 AND current_blob_sha256=?4) \
         OR (incoming_object_id=?3 AND incoming_blob_sha256=?4)))",
            params![key.workspace_id, key.version_id, key.object_id, sha],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !reviewed && let Some(claim) = marker.lineage_claim_id.as_deref() {
        crate::ydoc_recovery::create_recovery_in_tx(
            tx,
            key,
            &payload.paths[payload.current.path_ref()],
            claim,
            &local,
            envelope.recorded_at_ms,
            search_policy,
        )?;
    }
    Ok(())
}

fn present_head_ydoc_keys(payload: &ConflictResolveV1) -> Result<Vec<DocKey>, SyncError> {
    let mut keys = Vec::with_capacity(2);
    for head in [&payload.current, &payload.result] {
        let Some(head) = head.present() else {
            continue;
        };
        let key = DocKey::new(
            &payload.workspace_id,
            &payload.target_version_id,
            &head.object_id,
        )
        .map_err(|_| SyncError::InvalidInput {
            reason: "conflict.resolve Y.Doc coordinates are invalid",
        })?;
        if !keys.iter().any(|candidate| candidate == &key) {
            keys.push(key);
        }
    }
    Ok(keys)
}

fn unbound_receiver_ydoc_keys(payload: &ConflictResolveV1) -> Result<Vec<DocKey>, SyncError> {
    let mut keys = present_head_ydoc_keys(payload)?;
    if payload.current.present().is_none() {
        let current_path_key = DocKey::new(
            &payload.workspace_id,
            &payload.target_version_id,
            derive_capture_object_id(
                &payload.workspace_id,
                &payload.target_version_id,
                &payload.paths[payload.current.path_ref()],
            ),
        )
        .map_err(|_| SyncError::InvalidInput {
            reason: "conflict.resolve Y.Doc coordinates are invalid",
        })?;
        if !keys.iter().any(|candidate| candidate == &current_path_key) {
            keys.push(current_path_key);
        }
    }
    Ok(keys)
}

fn conflict_resolve_ydoc_keys(payload: &ConflictResolveV1) -> Result<Vec<DocKey>, SyncError> {
    let mut keys = unbound_receiver_ydoc_keys(payload)?;
    let result_path_key = DocKey::new(
        &payload.workspace_id,
        &payload.target_version_id,
        derive_capture_object_id(
            &payload.workspace_id,
            &payload.target_version_id,
            &payload.paths[payload.result.path_ref()],
        ),
    )
    .map_err(|_| SyncError::InvalidInput {
        reason: "conflict.resolve Y.Doc coordinates are invalid",
    })?;
    if !keys.iter().any(|candidate| candidate == &result_path_key) {
        keys.push(result_path_key);
    }
    Ok(keys)
}

fn ensure_no_live_ydoc_session(
    payload: &ConflictResolveV1,
    leases: &dyn LeaseProbe,
) -> Result<(), SyncError> {
    if conflict_resolve_ydoc_keys(payload)?
        .iter()
        .any(|key| leases.is_live(key))
    {
        return Err(SyncError::RetryableState {
            reason: "ydoc-session-live",
        });
    }
    Ok(())
}

fn unbound_receiver_lineages_match_reviewed_sides(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
) -> Result<bool, SyncError> {
    for key in unbound_receiver_ydoc_keys(payload)? {
        if live_document_bound(tx, &key)? {
            return Ok(false);
        }
        let Some(lineage) = crate::ydoc_apply::complete_ydoc_projection_in_tx(tx, &key)? else {
            continue;
        };
        // A claimed lineage matches only when the resolver had no current side
        // and kept this receiver's own object and bytes, or chose between two
        // names for the text this lineage already has.
        let claimed = lineage.claim_status.has_claimed_base();
        let names_apart = reviewed_names_apart(payload);
        if claimed && payload.current.present().is_some() && !names_apart {
            return Ok(false);
        }
        let Some(projection) = lineage.content else {
            if claimed {
                return Ok(false);
            }
            continue;
        };
        let projection_sha256 = dohc_engine_storage::hex_sha256(projection.as_bytes());
        let sides = [&payload.result, &payload.current];
        let sides = if claimed && names_apart {
            &sides[..1]
        } else {
            &sides[..]
        };
        let matches_reviewed_side = sides.iter().any(|head| {
            head.present().is_some_and(|head| {
                head.object_id == key.object_id
                    && head.content_kind == HeadContentKindV1::Text
                    && head.blob_sha256 == projection_sha256
            })
        });
        if !matches_reviewed_side {
            return Ok(false);
        }
    }
    Ok(true)
}

/// The origin sequence of the `conflict.resolve` whose effect `effect_index`
/// the conflict child `envelope` is.
fn conflict_parent_seq(
    envelope: &ReplicationEnvelope,
    effect_index: usize,
) -> Result<i64, SyncError> {
    i64::try_from(effect_index)
        .ok()
        .and_then(|index| index.checked_add(1))
        .and_then(|offset| envelope.origin_seq.checked_sub(offset))
        .ok_or(SyncError::CoordinateDiverged)
}

/// The conflict a conflict child on a hosted replica resolves, when no
/// imported `conflict.resolve` stands where the child names its parent: the
/// feed withheld it. `None` for any other op.
pub(crate) fn withheld_parent_conflict(
    conn: &rusqlite::Connection,
    envelope: &ReplicationEnvelope,
) -> Result<Option<String>, SyncError> {
    if envelope.op_kind != "moment.append" {
        return Ok(None);
    }
    let Ok(owner) = crate::moment_apply::validate_tagged_shadow_payload(&envelope.payload) else {
        return Ok(None);
    };
    let Ok(parent_seq) = conflict_parent_seq(envelope, owner.effect_index) else {
        return Ok(None);
    };
    let parent_present: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM replication_log \
             WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3 \
               AND op_kind='conflict.resolve' AND imported=1)",
            params![envelope.workspace_id, envelope.origin_id, parent_seq],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    Ok((!parent_present).then_some(owner.conflict_id))
}

pub(crate) fn verify_imported_conflict_effect_in_tx(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
) -> Result<MomentApplyResult, SyncError> {
    let owner = crate::moment_apply::validate_tagged_shadow_payload(&envelope.payload)
        .map_err(|_| SyncError::CoordinateDiverged)?;
    let parent_seq = conflict_parent_seq(envelope, owner.effect_index)?;
    let parent: Option<(String, i64, String)> = tx
        .query_row(
            "SELECT payload_json,recorded_at_ms,apply_disposition FROM replication_log \
             WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3 \
               AND op_kind='conflict.resolve' AND imported=1",
            params![envelope.workspace_id, envelope.origin_id, parent_seq],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some((parent_json, parent_recorded_at_ms, parent_disposition)) = parent else {
        // A hosted replica is never served the parent, so its absence proves
        // nothing there; the child waits instead of applying half a resolution.
        if crate::hosted::is_hosted(tx, &envelope.workspace_id)? {
            return Err(SyncError::RetryableState {
                reason: crate::hosted::CONFLICT_PARENT_WITHHELD,
            });
        }
        return Err(SyncError::CoordinateDiverged);
    };
    let parent_value: Value =
        serde_json::from_str(&parent_json).map_err(|_| SyncError::CoordinateDiverged)?;
    let parent = validate_conflict_resolve_v1(
        &parent_value,
        ConflictResolveEnvelopeContext {
            workspace_id: &envelope.workspace_id,
            recorded_at_ms: parent_recorded_at_ms,
        },
    )?;
    if parent.payload.conflict_id != owner.conflict_id || owner.effect_index >= parent.shadows.len()
    {
        return Err(SyncError::CoordinateDiverged);
    }
    let expected = crate::relay::canonical_json_bytes(&parent.shadows[owner.effect_index])?;
    let observed = crate::relay::canonical_json_bytes(&envelope.payload)?;
    if expected != observed
        || dohc_engine_storage::hex_sha256(&observed) != parent.shadow_sha256s[owner.effect_index]
    {
        return Err(SyncError::CoordinateDiverged);
    }
    if parent_disposition == "refused" {
        return Ok(MomentApplyResult {
            conflicts_opened: 0,
            materialization_changes: Vec::new(),
            record_facts: None,
        });
    }
    if parent_disposition != "applied" {
        return Err(corrupt_local(
            "conflict parent has an invalid apply disposition",
        ));
    }
    let moment_id = parent.payload.effects[owner.effect_index]
        .moment_id
        .as_str();
    let recorded: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM moments WHERE workspace_id=?1 AND moment_id=?2)",
            params![envelope.workspace_id, moment_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !recorded {
        return Err(corrupt_local(
            "accepted conflict parent has no owned moment history",
        ));
    }
    Ok(MomentApplyResult {
        conflicts_opened: 0,
        materialization_changes: Vec::new(),
        record_facts: None,
    })
}

fn require_imported_roots(
    tx: &Transaction<'_>,
    validated: &ValidatedConflictResolveV1,
) -> Result<(), SyncError> {
    for sha in &validated.text_blob_sha256s {
        let text: Option<String> = text::read(tx, sha).optional().map_err(SyncError::corrupt)?;
        let Some(text) = text else {
            return Err(SyncError::BlobInvalid);
        };
        if dohc_engine_storage::hex_sha256(text.as_bytes()) != *sha {
            return Err(SyncError::BlobInvalid);
        }
    }
    for sha in validated
        .binary_blob_sha256s
        .iter()
        .chain(&validated.ydoc_blob_sha256s)
    {
        if dohc_engine_storage::is_stored_in_parts(tx, sha)? {
            match dohc_engine_storage::copy_binary_blob(tx, sha, &mut std::io::sink()) {
                Ok(Some(_)) => continue,
                Ok(None) | Err(StorageError::BlobIntegrity { .. }) => {
                    return Err(SyncError::BlobInvalid);
                }
                Err(error) => return Err(error.into()),
            }
        }
        let bytes: Option<Vec<u8>> = tx
            .query_row(
                "SELECT bytes FROM binary_blobs WHERE sha256=?1",
                [sha],
                |row| row.get(0),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        let Some(bytes) = bytes else {
            return Err(SyncError::BlobInvalid);
        };
        if dohc_engine_storage::hex_sha256(&bytes) != *sha {
            return Err(SyncError::BlobInvalid);
        }
    }
    Ok(())
}

fn classify_imported_head(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &ConflictResolveV1,
) -> Result<(ImportedHeadDisposition, HeadV1), SyncError> {
    let current_path_ref = payload.current.path_ref();
    let current_live = imported_live_head(tx, payload, current_path_ref)?;
    if let Some(exported) = &payload.exported_before {
        let exported_live = imported_live_head(tx, payload, exported.path_ref())?;
        if exported_live == *exported {
            return Ok((ImportedHeadDisposition::ExactCurrent, exported_live));
        }
    }
    if current_live == payload.current {
        return Ok((ImportedHeadDisposition::ExactCurrent, current_live));
    }
    let result_path_ref = payload.result.path_ref();
    if result_path_ref == current_path_ref {
        return Ok((
            if current_live == payload.result
                || same_object_and_projected_content(&current_live, &payload.result)
            {
                ImportedHeadDisposition::AlreadyResult
            } else if receiver_holds_reviewed_incoming(tx, envelope, payload, &current_live)?
                || (payload
                    .lineage_transition
                    .as_ref()
                    .is_some_and(|transition| transition.successor.is_some())
                    && [&payload.current, &payload.incoming]
                        .iter()
                        .any(|side| same_object_and_projected_content(&current_live, side)))
            {
                ImportedHeadDisposition::ReviewedSide
            } else {
                ImportedHeadDisposition::Diverged
            },
            current_live,
        ));
    }
    if current_live.present().is_some() {
        return Ok((ImportedHeadDisposition::Diverged, current_live));
    }
    let result_live = imported_live_head(tx, payload, result_path_ref)?;
    Ok((
        if result_live == payload.result
            || same_object_and_projected_content(&result_live, &payload.result)
        {
            ImportedHeadDisposition::AlreadyResult
        } else {
            ImportedHeadDisposition::Diverged
        },
        if result_live.present().is_some() {
            result_live
        } else {
            current_live
        },
    ))
}

/// The path this machine holds the reviewed file at when its reviewed path
/// here is free: this machine moved the file after the review.
fn reviewed_note_moved_here(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    live: &HeadV1,
) -> Result<Option<String>, SyncError> {
    let Some(reviewed) = [&payload.result, &payload.current, &payload.incoming]
        .iter()
        .find_map(|head| head.present())
    else {
        return Ok(None);
    };
    if live
        .present()
        .is_some_and(|live| live.object_id == reviewed.object_id)
    {
        return Ok(None);
    }
    tx.query_row(
        "SELECT path FROM path_aliases \
           WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 ORDER BY path LIMIT 1",
        params![
            payload.workspace_id,
            payload.target_version_id,
            reviewed.object_id
        ],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

/// Whether the resolution chose between two names for one file.
fn reviewed_names_apart(payload: &ConflictResolveV1) -> bool {
    matches!(
        (payload.current.present(), payload.incoming.present()),
        (Some(current), Some(incoming))
            if current.object_id == incoming.object_id && current.path_ref != incoming.path_ref
    )
}

/// The open question here about the two names the resolution reviewed. Once
/// this machine has a third name, or the same one, it is the one about a
/// version the resolution reviewed, which the result replaces.
fn open_question_about_the_names(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
) -> Result<Option<String>, SyncError> {
    let (true, Some(current), Some(incoming)) = (
        reviewed_names_apart(payload),
        payload.current.present(),
        payload.incoming.present(),
    ) else {
        return Ok(None);
    };
    tx.query_row(
        "SELECT conflict_id FROM conflicts WHERE workspace_id=?1 AND target_version_id=?2 \
           AND status='open' AND metadata_origin='sync' \
           AND current_exists=1 AND incoming_exists=1 \
           AND current_object_id=?3 AND incoming_object_id=?3 \
           AND CASE WHEN current_path IN (?4,?5) AND current_path<>incoming_path \
             THEN incoming_path IN (?4,?5) \
             ELSE incoming_latest_moment_id IN (?7,?8) END \
         ORDER BY current_path NOT IN (?4,?5) OR current_path=incoming_path, \
           conflict_id<>?6,created_at_ms,conflict_id LIMIT 1",
        params![
            payload.workspace_id,
            payload.target_version_id,
            current.object_id,
            payload.paths[payload.current.path_ref()],
            payload.paths[payload.incoming.path_ref()],
            payload.conflict_id,
            current.latest_moment_id,
            incoming.latest_moment_id
        ],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

/// Show this machine's file under the name it has now in every open question
/// about two names for it. It may have moved since. With `new_version`, also
/// show a version made since.
fn show_this_file_as_it_is_in_tx(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    new_version: bool,
) -> Result<(), SyncError> {
    let Some(file) = payload.current.present() else {
        return Ok(());
    };
    let stale = tx
        .prepare(
            "SELECT c.conflict_id,s.path FROM conflicts c JOIN snapshots s \
               ON s.workspace_id=c.workspace_id AND s.version_id=c.target_version_id \
               AND s.object_id=c.current_object_id \
             WHERE c.workspace_id=?1 AND c.target_version_id=?2 AND c.status='open' \
               AND c.metadata_origin='sync' AND c.current_exists=1 AND c.incoming_exists=1 \
               AND c.current_object_id=?3 AND c.incoming_object_id=?3 \
               AND (c.current_path<>c.incoming_path OR s.path<>c.current_path) \
               AND (s.path<>c.current_path \
                 OR ?4 AND s.latest_moment_id IS NOT c.current_latest_moment_id) \
             ORDER BY c.conflict_id",
        )
        .map_err(SyncError::corrupt)?
        .query_map(
            params![
                payload.workspace_id,
                payload.target_version_id,
                file.object_id,
                new_version
            ],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    for (conflict_id, path) in stale {
        let mut asked = payload.clone();
        asked.conflict_id = conflict_id;
        let path_ref = intern_path(&mut asked.paths, &path);
        let held = imported_live_head(tx, &asked, path_ref)?;
        show_current_side(tx, &asked, &held)?;
    }
    Ok(())
}

/// How the question here relates to the resolution about its two names.
#[derive(Default)]
struct AskedAboutNames {
    /// This machine's side is the one the resolution calls incoming.
    mirrored: bool,
    /// It asks about a version or a name the resolution never saw.
    missed_an_edit: bool,
}

fn asked_about_names(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &ConflictResolveV1,
) -> Result<AskedAboutNames, SyncError> {
    if !reviewed_names_apart(payload) {
        return Ok(AskedAboutNames::default());
    }
    let Some(row) = dohc_engine_domain::load_text_conflict_in_tx(
        tx,
        &payload.workspace_id,
        &payload.conflict_id,
    )
    .map_err(map_local_domain_error)?
    .filter(|row| row.status == dohc_engine_domain::ConflictStatus::Open) else {
        return Ok(AskedAboutNames::default());
    };
    let asked = row.incoming.snapshot.as_ref().map_or(
        row.incoming.binary_latest_moment_id.as_deref(),
        |snapshot| Some(snapshot.latest_moment_id.as_str()),
    );
    // The other machine may have reviewed a version it never sent.
    let current = payload.exported_before.as_ref().unwrap_or(&payload.current);
    // The same bytes may be a newer version nobody has reviewed.
    let saw_it = [current, &payload.incoming]
        .iter()
        .filter(|side| payload.paths[side.path_ref()] == row.incoming.path)
        .filter_map(|side| side.present())
        .any(|side| asked == Some(side.latest_moment_id.as_str()));
    Ok(AskedAboutNames {
        mirrored: row.current.path == payload.paths[payload.incoming.path_ref()],
        missed_an_edit: !saw_it
            && asked
                .map(|moment| made_by_the_resolver(tx, envelope, moment).map(|made| !made))
                .transpose()?
                .unwrap_or_default(),
    })
}

/// Whether the machine that sent `envelope` had saved `moment_id` itself before
/// it. An answer kept here for later can apply after that machine's next saves.
pub(crate) fn made_by_the_resolver(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    moment_id: &str,
) -> Result<bool, SyncError> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM replication_log INDEXED BY replication_log_moment \
           WHERE workspace_id=?1 \
           AND op_kind='moment.append' AND json_extract(payload_json,'$.momentId')=?2 \
           AND origin_id=?3 AND origin_seq<?4 AND apply_disposition='applied')",
        params![
            envelope.workspace_id,
            moment_id,
            envelope.origin_id,
            envelope.origin_seq
        ],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether another file here has the name the resolution keeps.
fn kept_name_is_taken(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
) -> Result<bool, SyncError> {
    let Some(kept) = payload
        .result
        .present()
        .filter(|_| reviewed_names_apart(payload))
    else {
        return Ok(false);
    };
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM path_aliases \
           WHERE workspace_id=?1 AND version_id=?2 AND path=?3 AND object_id<>?4)",
        params![
            payload.workspace_id,
            payload.target_version_id,
            payload.paths[kept.path_ref],
            kept.object_id
        ],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Keep typing in a live note that no saved version holds, before an answer
/// replaces it. The question never showed it.
fn keep_unsaved_typing_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    path: &str,
    now_ms: i64,
    search_policy: Option<&SearchPolicySnapshot>,
) -> Result<(), SyncError> {
    let Some(marker) =
        dohc_engine_collab::read_marker_in(tx, key).map_err(map_local_collab_error)?
    else {
        return Ok(());
    };
    let Some(claim) = marker.lineage_claim_id.as_deref() else {
        return Ok(());
    };
    let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_local_collab_error)?;
    let text = crate::project_ydoc_with_store(tx, key, &doc, marker.content_kind)?.content;
    if crate::ydoc_apply::projection_held_in_tx(tx, key, &text)? {
        return Ok(());
    }
    // Later edits to the replaced note continue the same copy.
    crate::ydoc_recovery::recover_inactive_projection_in_tx(
        tx,
        key,
        path,
        claim,
        &text,
        Some(""),
        &dohc_engine_storage::hex_sha256(&doc.encode_full_state()),
        None,
        now_ms,
        search_policy,
    )
}

/// Keep asking on a machine whose file already is what the resolution kept.
fn keep_asking_about_the_result_in_tx(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    live: &HeadV1,
) -> Result<(), SyncError> {
    // The next answer reviews the version this one made. The bytes are the same.
    if let (Some(kept), Some(live)) = (payload.result.present(), live.present())
        && [&payload.current, &payload.incoming]
            .iter()
            .filter_map(|side| side.present())
            .any(|side| side.latest_moment_id == live.latest_moment_id)
    {
        record_kept_version_in_tx(tx, payload, kept)?;
    }
    keep_asking_in_tx(tx, payload)
}

/// Leave the shared question open about the file as the resolution left it.
fn keep_asking_in_tx(tx: &Transaction<'_>, payload: &ConflictResolveV1) -> Result<(), SyncError> {
    let kept = imported_live_head(tx, payload, payload.result.path_ref())?;
    show_current_side(tx, payload, &kept).map(drop)
}

/// Whether both machines moved one file, the resolution keeps the name it has
/// on the other machine, and this machine still asks about just those two.
fn reviewed_under_another_name(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    live: &HeadV1,
    missed_an_edit: bool,
) -> Result<bool, SyncError> {
    let (None, Some(current), Some(incoming)) = (
        live.present(),
        payload.current.present(),
        payload.incoming.present(),
    ) else {
        return Ok(false);
    };
    let held = imported_live_head(tx, payload, incoming.path_ref)?;
    if payload.result.path_ref() != current.path_ref
        || !reviewed_names_apart(payload)
        || payload.exported_before.is_some()
        || !same_object_and_projected_content(&held, &payload.incoming)
        // The same bytes may be a newer version nobody has reviewed.
        || held.present().map(|head| &head.latest_moment_id) != Some(&incoming.latest_moment_id)
    {
        return Ok(false);
    }
    let kept_moment_is_here: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM moments WHERE workspace_id=?1 AND moment_id=?2 \
               AND version_id=?3 AND object_id=?4)",
            params![
                payload.workspace_id,
                current.latest_moment_id,
                payload.target_version_id,
                current.object_id
            ],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    let open = tx
        .prepare(
            "SELECT conflict_id FROM conflicts WHERE workspace_id=?1 AND target_version_id=?2 \
              AND status='open' AND (path IN (?3,?4) OR current_object_id=?5 \
                OR incoming_object_id=?5)",
        )
        .map_err(SyncError::corrupt)?
        .query_map(
            params![
                payload.workspace_id,
                payload.target_version_id,
                payload.paths[current.path_ref],
                payload.paths[incoming.path_ref],
                current.object_id
            ],
            |row| row.get::<_, String>(0),
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    for conflict_id in &open {
        // The question both machines share may still show this machine's file
        // as it was before an edit the resolution has seen.
        let answered =
            dohc_engine_domain::load_text_conflict_in_tx(tx, &payload.workspace_id, conflict_id)
                .map_err(map_local_domain_error)?
                .is_some_and(|row| {
                    // A missed edit under the kept name is asked about there.
                    let shared = *conflict_id == payload.conflict_id;
                    (shared && missed_an_edit
                        || side_is_head(&row.incoming, payload, &payload.current))
                        && (shared || side_is_head(&row.current, payload, &payload.incoming))
                });
        if !answered {
            return Ok(false);
        }
    }
    Ok(kept_moment_is_here && !open.is_empty())
}

/// Bring this machine's copy to the reviewed version the resolution keeps,
/// under its name. The version this machine had stays in History.
fn take_kept_name_in_tx(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    left: &HeadV1,
    kept: &HeadV1,
    writes: bool,
    search_policy: Option<&SearchPolicySnapshot>,
) -> Result<Vec<crate::moment_apply::MomentMaterializationChange>, SyncError> {
    let (Some(kept), Some(left)) = (kept.present(), left.present()) else {
        return Err(invalid("a kept name needs both sides"));
    };
    let (ws, ver) = (&payload.workspace_id, &payload.target_version_id);
    let to = &payload.paths[kept.path_ref];
    let mut changes: Vec<_> = leave_name_in_tx(tx, payload, left)?.into_iter().collect();
    crate::moment_apply::bind_path_alias(tx, ws, ver, to, &kept.object_id)?;
    record_kept_version_in_tx(tx, payload, kept)?;
    let text: Option<String> = (kept.content_kind == HeadContentKindV1::Text)
        .then(|| text::read(tx, &kept.blob_sha256).map_err(SyncError::corrupt))
        .transpose()?;
    crate::file_search::upsert_file_search_index(
        tx,
        ws,
        ver,
        &kept.object_id,
        to,
        text.as_deref(),
        search_policy,
    )?;
    if writes && crate::moment_apply::is_active_version(tx, ws, ver)? {
        changes.push(materialization_change(payload, kept, "write"));
    }
    Ok(changes)
}

/// Take the file's name at `left` away. Returns the file to remove from disk.
fn leave_name_in_tx(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    left: &PresentHeadV1,
) -> Result<Option<crate::moment_apply::MomentMaterializationChange>, SyncError> {
    let (ws, ver) = (&payload.workspace_id, &payload.target_version_id);
    let path = &payload.paths[left.path_ref];
    tx.execute(
        "DELETE FROM path_aliases \
         WHERE workspace_id=?1 AND version_id=?2 AND path=?3 AND object_id=?4",
        params![ws, ver, path, left.object_id],
    )
    .map_err(SyncError::persist)?;
    dohc_engine_storage::capture_file_holds::clear_orphaned_in(tx, ws, ver, path)?;
    Ok(crate::moment_apply::is_active_version(tx, ws, ver)?
        .then(|| materialization_change(payload, left, "delete")))
}

fn materialization_change(
    payload: &ConflictResolveV1,
    head: &PresentHeadV1,
    operation: &'static str,
) -> crate::moment_apply::MomentMaterializationChange {
    crate::moment_apply::MomentMaterializationChange {
        version_id: payload.target_version_id.clone(),
        path: payload.paths[head.path_ref].clone(),
        operation,
        content_kind: content_kind_name(head),
    }
}

fn content_kind_name(head: &PresentHeadV1) -> &'static str {
    match head.content_kind {
        HeadContentKindV1::Text => "text",
        HeadContentKindV1::Binary => "binary",
    }
}

/// Make `kept` the version this machine's file is at.
fn record_kept_version_in_tx(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    kept: &PresentHeadV1,
) -> Result<(), SyncError> {
    let (text_sha, binary_sha) = match kept.content_kind {
        HeadContentKindV1::Text => (Some(&kept.blob_sha256), None),
        HeadContentKindV1::Binary => (None, Some(&kept.blob_sha256)),
    };
    tx.execute(
        "UPDATE snapshots SET path=?4,content_kind=?5,blob_sha256=?6,binary_sha256=?7, \
           updated_at_ms=?8,latest_moment_id=?9,metadata_origin='sync', \
           metadata_summary=NULL,metadata_correlation_id=NULL \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        params![
            payload.workspace_id,
            payload.target_version_id,
            kept.object_id,
            payload.paths[kept.path_ref],
            content_kind_name(kept),
            text_sha,
            binary_sha,
            kept.updated_at_ms,
            kept.latest_moment_id
        ],
    )
    .map_err(SyncError::persist)?;
    tx.execute(
        "UPDATE moments SET sync_record_only=NULL WHERE workspace_id=?1 AND moment_id=?2",
        params![payload.workspace_id, kept.latest_moment_id],
    )
    .map_err(SyncError::persist)?;
    Ok(())
}

fn receiver_holds_reviewed_incoming(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &ConflictResolveV1,
    live: &HeadV1,
) -> Result<bool, SyncError> {
    if payload.lineage_transition.is_some()
        || payload.effects.len() != 1
        || payload.effects[0].kind != EffectKindV1::Write
        || !payload
            .result
            .present()
            .is_some_and(|head| head.content_kind == HeadContentKindV1::Text)
        || !match (payload.current.present(), payload.incoming.present()) {
            (Some(current), Some(incoming)) => {
                incoming.content_kind == HeadContentKindV1::Text
                    && current.object_id == incoming.object_id
            }
            (Some(current), None) => current.content_kind == HeadContentKindV1::Text,
            (None, _) => false,
        }
        || *live != payload.incoming
    {
        return Ok(false);
    }
    let others = tx
        .prepare(
            "SELECT conflict_id FROM conflicts WHERE workspace_id=?1 \
              AND target_version_id=?2 AND path=?3 AND status='open' AND conflict_id<>?4",
        )
        .map_err(SyncError::corrupt)?
        .query_map(
            params![
                payload.workspace_id,
                payload.target_version_id,
                payload.paths[payload.incoming.path_ref()],
                payload.conflict_id
            ],
            |row| row.get::<_, String>(0),
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    for other in others {
        let row = dohc_engine_domain::load_text_conflict_in_tx(tx, &payload.workspace_id, &other)
            .map_err(map_local_domain_error)?;
        if row
            .map(|row| answer_covers(tx, envelope, payload, &row))
            .transpose()?
            == Some(false)
        {
            return Ok(false);
        }
    }
    let reviewed_delete_open = payload.incoming.present().is_some()
        || tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM conflicts WHERE workspace_id=?1 \
                  AND target_version_id=?2 AND conflict_id=?3 AND status='open' AND current_exists=0)",
                params![
                    payload.workspace_id,
                    payload.target_version_id,
                    payload.conflict_id
                ],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
    Ok(reviewed_delete_open)
}

fn imported_live_head(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    path_ref: usize,
) -> Result<HeadV1, SyncError> {
    let state = select_snapshot_by_path_in_tx(
        tx,
        &payload.workspace_id,
        &payload.target_version_id,
        &payload.paths[path_ref],
    )
    .map_err(map_local_domain_error)?;
    let updated = state
        .binary_object_id
        .as_deref()
        .map(|object_id| {
            snapshot_updated_at_ms(
                tx,
                &payload.workspace_id,
                &payload.target_version_id,
                object_id,
            )
        })
        .transpose()?;
    head_from_conflict_side(&state, path_ref, updated)
}

fn preflight_imported_lineage(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    key: Option<&DocKey>,
    disposition: ImportedHeadDisposition,
) -> Result<LiveNoteHere, SyncError> {
    let Some(transition) = payload.lineage_transition.as_ref() else {
        return Ok(LiveNoteHere::AsReviewed);
    };
    let key = key.ok_or(SyncError::InvalidInput {
        reason: "conflict.resolve lineage transition has no current object",
    })?;
    let marker = dohc_engine_collab::read_marker_in(tx, key).map_err(map_local_collab_error)?;
    if let (Some(marker), Some(successor)) = (marker.as_ref(), transition.successor.as_ref())
        && marker.lineage_claim_status == LineageClaimStatus::Exact
        && marker.lineage_claim_id.as_deref() == Some(successor.lineage_claim_id.as_str())
    {
        let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_local_collab_error)?;
        if doc.has_pending_dependencies()
            || dohc_engine_storage::hex_sha256(&doc.encode_state_vector())
                != successor.state_vector_blob_sha256
            || !matches_stored_lineage_state(tx, &doc, &successor.update_blob_sha256)?
        {
            return Err(SyncError::RetryableState {
                reason: "ydoc-lineage-result-mismatch",
            });
        }
        return Ok(LiveNoteHere::AsReviewed);
    }
    if disposition == ImportedHeadDisposition::AlreadyResult && transition.successor.is_none() {
        if marker.is_none() && payload.result.present().is_none() {
            // Both machines deleted the file.
            return Ok(LiveNoteHere::AsReviewed);
        }
        let archived: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM ydoc_inactive_lineages \
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
                   AND lineage_claim_id=?4 AND disposition='superseded-predecessor' \
                   AND state_vector_blob_sha256=?5)",
                params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    transition.predecessor_claim_id,
                    transition.predecessor_state_vector_sha256,
                ],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)?;
        return if archived {
            Ok(LiveNoteHere::AsReviewed)
        } else {
            Err(SyncError::RetryableState {
                reason: "ydoc-lineage-result-missing",
            })
        };
    }
    let Some(marker) = marker else {
        return if can_take_up_the_answered_note(tx, key, transition)? {
            Ok(LiveNoteHere::Missing)
        } else {
            Err(SyncError::RetryableState {
                reason: "ydoc-lineage-missing",
            })
        };
    };
    if marker.lineage_claim_status != LineageClaimStatus::Exact
        || marker.lineage_claim_id.as_deref() != Some(transition.predecessor_claim_id.as_str())
    {
        if let Some(replaced) = replaced_local_note(tx, payload, key)? {
            return Ok(replaced);
        }
        return Err(SyncError::RetryableState {
            reason: "ydoc-lineage-predecessor-mismatch",
        });
    }
    if crate::ydoc_apply::note_queued_in(tx, key)? {
        return Err(SyncError::RetryableState {
            reason: "ydoc-deferred-updates-pending",
        });
    }
    let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_local_collab_error)?;
    if doc.has_pending_dependencies() {
        return Err(SyncError::RetryableState {
            reason: "ydoc-incomplete-lineage",
        });
    }
    if dohc_engine_storage::hex_sha256(&doc.encode_state_vector())
        != transition.predecessor_state_vector_sha256
    {
        return Err(SyncError::RetryableState {
            reason: "ydoc-lineage-state-vector-changed",
        });
    }
    if dohc_engine_storage::hex_sha256(&doc.encode_delete_set())
        != transition.predecessor_delete_set_sha256
    {
        return Err(SyncError::RetryableState {
            reason: "ydoc-lineage-delete-set-changed",
        });
    }
    Ok(LiveNoteHere::AsReviewed)
}

/// The live note here that a resolution's successor replaces.
enum LiveNoteHere {
    /// The one the resolution names, or the successor itself.
    AsReviewed,
    /// Another one, whose text the resolution covers.
    Other {
        claim: String,
        state_vector_sha256: String,
    },
    /// None. The file is here without a live note.
    Missing,
}

fn replaced_local_note(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    key: &DocKey,
) -> Result<Option<LiveNoteHere>, SyncError> {
    let replaced = if let Some(rival) = reviewed_rival_successor(tx, payload, key)? {
        let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_local_collab_error)?;
        Some((
            rival.local_claim,
            dohc_engine_storage::hex_sha256(&doc.encode_state_vector()),
        ))
    } else {
        reviewed_local_predecessor(tx, payload, key)?
    };
    Ok(
        replaced.map(|(claim, state_vector_sha256)| LiveNoteHere::Other {
            claim,
            state_vector_sha256,
        }),
    )
}

/// Whether the history an answer installs can be taken up here. It can't once
/// this machine's note went on from it, when an edit to it came first and was
/// left out here, or before the history it continues is here.
fn arrives_whole(
    tx: &Transaction<'_>,
    key: &DocKey,
    transition: &LineageTransitionV1,
) -> Result<bool, SyncError> {
    tx.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM ydoc_inactive_lineages WHERE workspace_id=?1 \
           AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4 \
           AND disposition='superseded-predecessor') \
         AND NOT EXISTS(SELECT 1 FROM replication_log WHERE workspace_id=?1 \
           AND op_kind='ydoc.update' AND json_extract(payload_json,'$.versionId')=?2 \
           AND json_extract(payload_json,'$.objectId')=?3 \
           AND json_extract(payload_json,'$.lineageClaimId')=?4) \
         AND EXISTS(SELECT 1 FROM binary_blobs WHERE sha256=?5)",
        params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            transition
                .successor
                .as_ref()
                .map(|successor| successor.lineage_claim_id.as_str()),
            transition.predecessor_claim_id
        ],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

/// Whether this machine has the file, no live note for it, and nothing that
/// waits for one. It can then take the answered note as it is.
fn can_take_up_the_answered_note(
    tx: &Transaction<'_>,
    key: &DocKey,
    transition: &LineageTransitionV1,
) -> Result<bool, SyncError> {
    if transition.successor.is_none() || live_document_bound(tx, key)? {
        return Ok(false);
    }
    let ready: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM snapshots \
               WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3) \
             AND NOT EXISTS(SELECT 1 FROM ydoc_deferred_updates \
               WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    Ok(ready
        && arrives_whole(tx, key, transition)?
        && !dohc_engine_domain::is_collection_record_bound_in_tx(
            tx,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
        )
        .map_err(map_local_domain_error)?)
}

/// The other machine kept its copy over this machine's deletion, which
/// retired the lineage its resolution replaces. Rebuild that lineage, as a
/// machine that kept the note holds it, so the import installs the successor
/// and closes this machine's open conflict, if one opened. None leaves a
/// review to open.
fn retired_kept_predecessor(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    key: Option<&DocKey>,
    disposition: ImportedHeadDisposition,
) -> Result<Option<crate::ydoc_apply::RetiredLineage>, SyncError> {
    let (Some(key), Some(transition)) = (key, payload.lineage_transition.as_ref()) else {
        return Ok(None);
    };
    // Either this machine's own conflict is open, or none opened here because
    // the other machine's edit waited for the history this deletion retired.
    // A second deletion here may be one the other machine never reviewed. A
    // rollback leaves no row for the change it undoes, so any rollback of the
    // note here asks too. Its row's id comes from
    // `rollback_compensating_moment_id`.
    let deletion_reviewed: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM conflicts WHERE workspace_id=?1 AND conflict_id=?2 \
               AND status='open' AND current_exists=0 AND incoming_object_id=?3) \
             OR (NOT EXISTS(SELECT 1 FROM conflicts WHERE workspace_id=?1 AND (conflict_id=?2 \
                   OR (status='open' AND target_version_id=?5 \
                     AND (path=?4 OR current_object_id=?3 OR incoming_object_id=?3)))) \
               AND (SELECT COUNT(*) FROM moments WHERE workspace_id=?1 AND version_id=?5 \
                   AND object_id=?3 AND operation='delete')=1 \
               AND NOT EXISTS(SELECT 1 FROM moments WHERE workspace_id=?1 AND version_id=?5 \
                   AND object_id=?3 AND substr(moment_id,1,9)='rollback-'))",
            params![
                payload.workspace_id,
                payload.conflict_id,
                key.object_id,
                payload.paths[payload.result.path_ref()],
                key.version_id,
            ],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if disposition != ImportedHeadDisposition::ReviewedSide
        || transition.successor.is_none()
        || payload.incoming.present().is_some()
        || !deletion_reviewed
        || dohc_engine_collab::read_marker_in(tx, key)
            .map_err(map_local_collab_error)?
            .is_some()
        || live_document_bound(tx, key)?
    {
        return Ok(None);
    }
    let claim = Some(transition.predecessor_claim_id.as_str());
    let lineage = match crate::ydoc_apply::retired_lineage_in_tx(tx, key, claim) {
        Err(SyncError::SyncedDeletionRevivalRefused) => return Ok(None),
        Err(SyncError::RetryableState { .. }) => return Ok(None),
        rebuilt => rebuilt?,
    };
    let replaced = lineage.has_state(
        &transition.predecessor_state_vector_sha256,
        &transition.predecessor_delete_set_sha256,
    );
    Ok(replaced.then_some(lineage))
}

struct RivalSuccessor {
    import_wins: bool,
    review_id: String,
    local_claim: String,
}

fn reviewed_rival_successor(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    key: &DocKey,
) -> Result<Option<RivalSuccessor>, SyncError> {
    let Some(transition) = payload.lineage_transition.as_ref() else {
        return Ok(None);
    };
    let Some(successor) = transition.successor.as_ref() else {
        return Ok(None);
    };
    let Some(marker) =
        dohc_engine_collab::read_marker_in(tx, key).map_err(map_local_collab_error)?
    else {
        return Ok(None);
    };
    let Some(local_claim) = marker.lineage_claim_id else {
        return Ok(None);
    };
    if local_claim == successor.lineage_claim_id || local_claim == transition.predecessor_claim_id {
        return Ok(None);
    }
    let review_id: Option<String> = tx.query_row(
        "SELECT c.conflict_id FROM ydoc_inactive_lineages l JOIN conflicts c \
         ON c.workspace_id=l.workspace_id AND c.conflict_id=l.open_conflict_id \
         WHERE l.workspace_id=?1 AND l.version_id=?2 AND l.object_id=?3 \
         AND (l.lineage_claim_id=?4 OR l.open_conflict_id=?5) AND l.disposition='conflicting-successor' AND c.status='resolved'",
        params![key.workspace_id,key.version_id,key.object_id,transition.predecessor_claim_id,payload.conflict_id],
        |row| row.get(0),
    ).optional().map_err(SyncError::corrupt)?;
    let Some(review_id) = review_id else {
        return Ok(None);
    };
    // Match both original review heads, not merely a previously resolved conflict.
    // A later decision can review a successor of this decision and must supersede it.
    let local_payload: Option<String> = tx.query_row(
        "SELECT payload_json FROM (SELECT payload_json FROM replication_pending_conflict_ops \
          WHERE op_kind='conflict.resolve' UNION ALL SELECT payload_json FROM replication_log \
          WHERE workspace_id=?1 AND op_kind='conflict.resolve') \
         WHERE json_extract(payload_json,'$.workspaceId')=?1 \
           AND json_extract(payload_json,'$.lineageTransition.successor.lineageClaimId')=?2 LIMIT 1",
        params![key.workspace_id,local_claim], |row| row.get(0),
    ).optional().map_err(SyncError::corrupt)?;
    let Some(local_payload) = local_payload else {
        return Ok(None);
    };
    let local: Value = serde_json::from_str(&local_payload).map_err(SyncError::corrupt)?;
    let local_heads = [
        local["transition"]["current"]["latestMomentId"].as_str(),
        local["transition"]["incoming"]["latestMomentId"].as_str(),
    ];
    let incoming_heads = [
        payload
            .current
            .present()
            .map(|head| head.latest_moment_id.as_str()),
        payload
            .incoming
            .present()
            .map(|head| head.latest_moment_id.as_str()),
    ];
    if local_heads.iter().any(Option::is_none)
        || !(local_heads == incoming_heads || local_heads == [incoming_heads[1], incoming_heads[0]])
    {
        return Ok(None);
    }
    Ok(Some(RivalSuccessor {
        import_wins: successor.lineage_claim_id < local_claim,
        review_id,
        local_claim,
    }))
}

fn reviewed_local_predecessor(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    key: &DocKey,
) -> Result<Option<(String, String)>, SyncError> {
    let Some(transition) = payload.lineage_transition.as_ref() else {
        return Ok(None);
    };
    let Some(marker) =
        dohc_engine_collab::read_marker_in(tx, key).map_err(map_local_collab_error)?
    else {
        return Ok(None);
    };
    let Some(claim) = marker.lineage_claim_id.as_ref() else {
        return Ok(None);
    };
    if marker.lineage_claim_status != LineageClaimStatus::Exact
        || claim == &transition.predecessor_claim_id
        || transition.successor.is_none()
    {
        return Ok(None);
    }
    let related: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_inactive_lineages l JOIN conflicts c \
         ON c.workspace_id=l.workspace_id AND c.conflict_id=l.open_conflict_id \
         WHERE l.workspace_id=?1 AND l.version_id=?2 AND l.object_id=?3 \
           AND l.lineage_claim_id=?4 AND l.disposition='conflicting-successor' \
           AND c.target_version_id=?2 AND c.current_object_id=?3 \
           AND c.incoming_object_id=?3 AND c.status IN ('open','resolved'))",
            params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                transition.predecessor_claim_id
            ],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !related {
        return Ok(same_text_note(tx, payload, key)?
            .filter(|note| note.import_wins)
            .map(|note| (note.claim, note.state_vector_sha256)));
    }
    let deferred = crate::ydoc_apply::note_queued_in(tx, key)?;
    let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_local_collab_error)?;
    let base: Option<(String, String)> = tx
        .query_row(
            "SELECT snapshot_blob_sha256,state_vector_blob_sha256 FROM ydoc_snapshots \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND up_to_seq=0",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some((base_sha, vector_sha)) = base else {
        return Ok(None);
    };
    if deferred || doc.has_pending_dependencies() {
        return Ok(None);
    }
    let local_vector_sha = dohc_engine_storage::hex_sha256(&doc.encode_state_vector());
    let unedited =
        matches_stored_lineage_state(tx, &doc, &base_sha)? && local_vector_sha == vector_sha;
    // An edit since then is covered when the resolution reviewed that text.
    let covered = unedited
        || reviewed_names_apart(payload)
            && note_shows_reviewed_side(tx, payload, key, &doc, marker.content_kind)?;
    if !covered {
        return Ok(same_text_note(tx, payload, key)?
            .filter(|note| note.import_wins)
            .map(|note| (note.claim, note.state_vector_sha256)));
    }
    Ok(Some((claim.clone(), local_vector_sha)))
}

/// This machine's live note when it already reads as the resolution's result,
/// under a history of its own.
struct SameTextNote {
    claim: String,
    state_vector_sha256: String,
    import_wins: bool,
}

/// Two machines can reach the same text through different answers. There is
/// nothing left to ask, so both take the same one of the two histories.
fn same_text_note(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    key: &DocKey,
) -> Result<Option<SameTextNote>, SyncError> {
    let (Some(transition), Some(result)) = (
        payload.lineage_transition.as_ref(),
        payload.result.present(),
    ) else {
        return Ok(None);
    };
    let Some(successor) = transition.successor.as_ref() else {
        return Ok(None);
    };
    let crate::ydoc_apply::YdocLineageCompleteness::Complete(Some((marker, doc))) =
        crate::ydoc_apply::ydoc_lineage_completeness_in_tx(tx, key)?
    else {
        return Ok(None);
    };
    let live = imported_live_head(tx, payload, result.path_ref)?;
    let claim = match marker.lineage_claim_id {
        Some(claim)
            if marker.lineage_claim_status == LineageClaimStatus::Exact
                && claim != successor.lineage_claim_id
                && claim != transition.predecessor_claim_id
                && same_object_and_projected_content(&live, &payload.result) =>
        {
            claim
        }
        _ => return Ok(None),
    };
    let text = crate::project_ydoc_with_store(tx, key, &doc, marker.content_kind)?.content;
    if live_document_bound(tx, key)?
        || dohc_engine_storage::hex_sha256(text.as_bytes()) != result.blob_sha256
    {
        return Ok(None);
    }
    // An answer's history replaces a plain one, as the device that gave the
    // answer decides too (`keep_answer_over_same_text_in_tx`).
    let plain = marker.lineage_parent_claim_id.is_none();
    // Two answers to the same history were given apart. Otherwise the other
    // machine answered later when it had this version in front of it.
    let given_apart =
        marker.lineage_parent_claim_id.as_deref() == Some(transition.predecessor_claim_id.as_str());
    let had_this_version = live.present().is_some_and(|live| {
        [&payload.current, &payload.incoming]
            .iter()
            .filter_map(|side| side.present())
            .any(|side| side.latest_moment_id == live.latest_moment_id)
    });
    Ok(Some(SameTextNote {
        import_wins: arrives_whole(tx, key, transition)?
            && (plain || !given_apart && had_this_version || successor.lineage_claim_id < claim),
        state_vector_sha256: dohc_engine_storage::hex_sha256(&doc.encode_state_vector()),
        claim,
    }))
}

/// An answer can leave another question about the same file with one version on
/// both sides. Another machine's answer that was `taken` here also settles the
/// questions it covers.
fn close_settled_questions(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    taken: Option<&ReplicationEnvelope>,
) -> Result<(), SyncError> {
    let covers = |row: &TextConflict| match taken {
        Some(envelope) if !reviewed_names_apart(payload) => {
            answer_covers(tx, envelope, payload, row)
        }
        _ => Ok(false),
    };
    let files: BTreeSet<&str> = [&payload.current, &payload.incoming, &payload.result]
        .iter()
        .filter_map(|head| head.present())
        .map(|head| head.object_id.as_str())
        .collect();
    for file in files {
        crate::conflict_review::close_settled_questions_in_tx(
            tx,
            &payload.workspace_id,
            &payload.target_version_id,
            file,
            payload.effect_context.recorded_at_ms,
            true,
            &covers,
        )?;
    }
    Ok(())
}

/// Whether the live note reads exactly as one side of the resolution does.
fn note_shows_reviewed_side(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    key: &DocKey,
    doc: &dohc_engine_collab::Ydoc,
    content_kind: ContentKind,
) -> Result<bool, SyncError> {
    let text = crate::project_ydoc_with_store(tx, key, doc, content_kind)?.content;
    let sha = dohc_engine_storage::hex_sha256(text.as_bytes());
    Ok([&payload.current, &payload.incoming].iter().any(|side| {
        side.present().is_some_and(|head| {
            head.content_kind == HeadContentKindV1::Text && head.blob_sha256 == sha
        })
    }))
}

fn lineage_blob(tx: &Transaction<'_>, sha: &str) -> Result<Vec<u8>, SyncError> {
    dohc_engine_storage::get_binary_blob(tx, sha)?
        .ok_or_else(|| SyncError::corrupt(rusqlite::Error::QueryReturnedNoRows))
}

fn matches_stored_lineage_state(
    tx: &Transaction<'_>,
    doc: &dohc_engine_collab::Ydoc,
    base_sha: &str,
) -> Result<bool, SyncError> {
    let bytes = lineage_blob(tx, base_sha)?;
    let base = dohc_engine_collab::Ydoc::wire();
    base.apply(&bytes).map_err(map_local_collab_error)?;
    Ok(doc.encode_state_vector() == base.encode_state_vector()
        && doc.encode_delete_set() == base.encode_delete_set())
}

fn imported_successor(
    tx: &Transaction<'_>,
    transition: &LineageTransitionV1,
    successor: &SuccessorV1,
) -> Result<SuccessorBase, SyncError> {
    let update = lineage_blob(tx, &successor.update_blob_sha256)?;
    let state_vector = lineage_blob(tx, &successor.state_vector_blob_sha256)?;
    Ok(SuccessorBase {
        lineage_claim_id: successor.lineage_claim_id.clone(),
        epoch_tag: successor.epoch_tag.clone(),
        content_kind: match successor.content_kind {
            SuccessorContentKindV1::Plaintext => ContentKind::Plaintext,
            SuccessorContentKindV1::Richdoc => ContentKind::Richdoc,
            SuccessorContentKindV1::Scene => ContentKind::Scene,
        },
        predecessor_state_vector_sha256: transition.predecessor_state_vector_sha256.clone(),
        artifact_preimage_sha256: transition.artifact_preimage_sha256.clone(),
        result_sha256: successor.result_sha256.clone(),
        update,
        state_vector,
        does_not_fit: None,
    })
}

fn scene_successor_result(
    tx: &Transaction<'_>,
    successor: &SuccessorBase,
) -> Result<Option<String>, SyncError> {
    if successor.content_kind != ContentKind::Scene {
        return Ok(None);
    }
    let text: String = text::read(tx, &successor.result_sha256).map_err(SyncError::corrupt)?;
    if dohc_engine_storage::hex_sha256(text.as_bytes()) != successor.result_sha256 {
        return Err(SyncError::BlobInvalid);
    }
    Ok(Some(text))
}

fn validate_scene_successor_with_store(
    tx: &Transaction<'_>,
    key: &DocKey,
    successor: &SuccessorBase,
    scene_result: Option<&str>,
) -> Result<(), SyncError> {
    if successor.content_kind != ContentKind::Scene {
        return Ok(());
    }
    let scene_result = scene_result.ok_or(SyncError::InvalidInput {
        reason: "scene conflict successor has no portable artifact",
    })?;
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.apply(&successor.update)
        .map_err(map_successor_collab_error)?;
    let projected = crate::project_ydoc_with_store(tx, key, &doc, ContentKind::Scene)?;
    if projected.content != scene_result {
        return Err(SyncError::InvalidInput {
            reason: "scene conflict successor does not match its portable artifact",
        });
    }
    Ok(())
}

fn install_scene_successor_assets(
    tx: &Transaction<'_>,
    key: &DocKey,
    successor: &SuccessorBase,
    scene_result: Option<&str>,
    now_ms: i64,
) -> Result<(), SyncError> {
    if successor.content_kind != ContentKind::Scene {
        return Ok(());
    }
    let scene_result = scene_result.ok_or(SyncError::InvalidInput {
        reason: "scene conflict successor has no portable artifact",
    })?;
    let imported = dohc_engine_collab::import_portable_scene(scene_result).map_err(|error| {
        let dohc_engine_collab::SceneImportError::Invalid { reason } = error;
        SyncError::InvalidInput { reason }
    })?;
    for file in imported.files.into_values() {
        if file.bytes.len() > MAX_CAPTURE_BINARY_FILE_BYTES {
            return Err(SyncError::InputTooLarge {
                constraint: "MAX_CAPTURE_BINARY_FILE_BYTES (scene conflict asset)",
                limit_bytes: MAX_CAPTURE_BINARY_FILE_BYTES,
                observed_bytes: file.bytes.len(),
            });
        }
        let sha256 = dohc_engine_storage::hex_sha256(&file.bytes);
        let path = dohc_engine_collab::scene_asset_ref(
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
            &sha256,
            &file.mime_type,
        )
        .map_err(|error| {
            let dohc_engine_collab::SceneImportError::Invalid { reason } = error;
            SyncError::InvalidInput { reason }
        })?;
        let path = validate_plaintext_storable_path(&path).map_err(map_local_domain_error)?;
        let existing: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT COALESCE(s.content_kind, 'text'), s.binary_sha256 \
                 FROM path_aliases a JOIN snapshots s \
                   ON s.workspace_id = a.workspace_id \
                  AND s.version_id = a.version_id AND s.object_id = a.object_id \
                 WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3",
                params![key.workspace_id, key.version_id, path],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(SyncError::corrupt)?;
        if let Some((kind, stored_sha256)) = existing {
            if kind == "binary" && stored_sha256.as_deref() == Some(sha256.as_str()) {
                continue;
            }
            return Err(SyncError::InvalidInput {
                reason: "scene conflict asset path is already bound to different content",
            });
        }
        let stored_sha256 = put_binary_blob(tx, &file.bytes)?;
        if stored_sha256 != sha256 {
            return Err(corrupt_local(
                "scene conflict asset content address changed while storing bytes",
            ));
        }
        let object_id = format!(
            "scene-asset-object-{}",
            dohc_engine_storage::hex_sha256(
                format!(
                    "{}\0{}\0{}\0{}\0{}",
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    successor.lineage_claim_id,
                    path,
                )
                .as_bytes(),
            )
        );
        let moment_id = format!(
            "moment-scene-conflict-asset-{}",
            dohc_engine_storage::hex_sha256(
                format!(
                    "{}\0{}\0{}\0{}\0{}",
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    successor.lineage_claim_id,
                    file.id,
                )
                .as_bytes(),
            )
        );
        write_binary_file_in_tx(
            tx,
            &WriteBinaryFile {
                workspace_id: key.workspace_id.clone(),
                version_id: key.version_id.clone(),
                object_id,
                path,
                binary_sha256: sha256,
                moment_id,
                metadata_origin: "ydoc".to_owned(),
                metadata_summary: Some("Imported drawing asset".to_owned()),
                metadata_correlation_id: Some(successor.lineage_claim_id.clone()),
                author_json: None,
                materialize: Some(Preimage::Absent),
                now_ms,
            },
        )
        .map_err(map_local_domain_error)?;
    }
    Ok(())
}

fn commit_imported_lineage(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &ConflictResolveV1,
    key: Option<&DocKey>,
    note_here: &LiveNoteHere,
    settled_by_caller: bool,
) -> Result<Option<CollectionRecordApplyFacts>, SyncError> {
    let now_ms = envelope.recorded_at_ms;
    // The caller closes this question, or keeps it open about a missed edit.
    let settled_by_caller = if settled_by_caller {
        payload.conflict_id.as_str()
    } else {
        ""
    };
    let Some(transition) = payload.lineage_transition.as_ref() else {
        return reconcile_unbound_receiver_lineages(tx, payload, &envelope.origin_id, now_ms);
    };
    let key = key.ok_or(SyncError::InvalidInput {
        reason: "conflict.resolve lineage transition has no current object",
    })?;
    // The lineage this resolution replaces closes its observed-owner binding
    // first, keeping its edits. A replay finds its successor already active.
    let successor_claim = transition
        .successor
        .as_ref()
        .map(|successor| successor.lineage_claim_id.as_str());
    let marker = dohc_engine_collab::read_marker_in(tx, key).map_err(map_local_collab_error)?;
    if marker.is_some_and(|marker| marker.lineage_claim_id.as_deref() != successor_claim) {
        dohc_engine_collab::owner_outbox::retirement::close_retired_in_tx(tx, key, now_ms)
            .map_err(crate::ydoc_apply::map_owner_retirement_error)?;
    }
    if let Some(successor) = transition.successor.as_ref() {
        let successor_base = imported_successor(tx, transition, successor)?;
        let result = payload.result.present().ok_or(SyncError::InvalidInput {
            reason: "conflict.resolve successor has no result",
        })?;
        let scene_result = scene_successor_result(tx, &successor_base)?;
        install_scene_successor_assets(tx, key, &successor_base, scene_result.as_deref(), now_ms)?;
        validate_scene_successor_with_store(tx, key, &successor_base, scene_result.as_deref())?;
        let path = &payload.paths[result.path_ref];
        let reviewed = match note_here {
            LiveNoteHere::AsReviewed => None,
            LiveNoteHere::Other {
                claim,
                state_vector_sha256,
            } => Some((claim.as_str(), state_vector_sha256.as_str())),
            LiveNoteHere::Missing => {
                dohc_engine_collab::reinstall_lineage_in_tx(
                    tx,
                    key,
                    successor_base.content_kind,
                    &successor_base.update,
                    &dohc_engine_collab::LoggedBaseOrigin::Successor {
                        parent_claim_id: transition.predecessor_claim_id.clone(),
                    },
                    &[],
                    now_ms,
                )
                .map_err(map_successor_collab_error)?;
                tx.execute(
                    "UPDATE ydoc_docs SET path=?4,last_settled_sha=?5 \
                     WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                    params![
                        key.workspace_id,
                        key.version_id,
                        key.object_id,
                        path,
                        successor.result_sha256
                    ],
                )
                .map_err(SyncError::persist)?;
                None
            }
        };
        let installed = dohc_engine_collab::replace_reviewed_lineage_with_successor_in_tx(
            tx,
            SuccessorReplacement {
                key,
                expected_predecessor_claim_id: &transition.predecessor_claim_id,
                expected_predecessor_state_vector_sha256: &transition
                    .predecessor_state_vector_sha256,
                path,
                successor: &successor_base,
                scene_result: scene_result.as_deref(),
                author: SuccessorAuthor {
                    origin_id: Some(&envelope.origin_id),
                    attribution: None,
                    source: Some((&envelope.origin_id, envelope.origin_seq)),
                },
                now_ms,
            },
            reviewed,
        )
        .map_err(map_successor_collab_error)?;
        if reviewed.is_some() || matches!(note_here, LiveNoteHere::Missing) {
            // An answer about two names says nothing about a third one.
            let names_apart = reviewed_names_apart(payload);
            let [current_path, incoming_path] =
                [&payload.current, &payload.incoming].map(|side| &payload.paths[side.path_ref()]);
            let review: Option<String> = tx
                .query_row(
                    "SELECT l.open_conflict_id FROM ydoc_inactive_lineages l JOIN conflicts c \
                 ON c.workspace_id=l.workspace_id AND c.conflict_id=l.open_conflict_id \
                 WHERE l.workspace_id=?1 AND l.version_id=?2 AND l.object_id=?3 \
                 AND l.lineage_claim_id=?4 AND c.status='open' AND c.conflict_id<>?5 \
                 AND (NOT ?6 OR c.current_path IN (?7,?8) AND c.incoming_path IN (?7,?8))",
                    params![
                        key.workspace_id,
                        key.version_id,
                        key.object_id,
                        transition.predecessor_claim_id,
                        settled_by_caller,
                        names_apart,
                        current_path,
                        incoming_path
                    ],
                    |row| row.get(0),
                )
                .optional()
                .map_err(SyncError::corrupt)?;
            if let Some(review) = review {
                crate::refusal_notices::clear_conflict_in_tx(tx, &key.workspace_id, &review)?;
            }
            tx.execute(
                "UPDATE conflicts SET status='resolved',updated_at_ms=?5, \
                 chosen_from=CASE WHEN current_blob_sha256=?6 THEN 'current' \
                   WHEN incoming_blob_sha256=?6 THEN 'incoming' ELSE 'merged' END, \
                 resolution=CASE WHEN current_blob_sha256=?6 THEN 'kept-current' \
                   WHEN incoming_blob_sha256=?6 THEN 'applied-incoming' ELSE 'applied-merged' END \
                 WHERE workspace_id=?1 AND conflict_id IN (SELECT open_conflict_id \
                 FROM ydoc_inactive_lineages WHERE workspace_id=?1 AND version_id=?2 \
                 AND object_id=?3 AND lineage_claim_id=?4) AND status='open' AND conflict_id<>?7 \
                 AND (NOT ?8 OR current_path IN (?9,?10) AND incoming_path IN (?9,?10))",
                params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    transition.predecessor_claim_id,
                    now_ms,
                    successor.result_sha256,
                    settled_by_caller,
                    names_apart,
                    current_path,
                    incoming_path
                ],
            )
            .map_err(SyncError::persist)?;
        }
        Ok(installed_record_facts(installed))
    } else {
        dohc_engine_collab::archive_active_lineage_in_tx(
            tx,
            key,
            &transition.predecessor_claim_id,
            &transition.predecessor_state_vector_sha256,
            payload
                .current
                .present()
                .map(|head| head.blob_sha256.as_str()),
            now_ms,
        )
        .map_err(map_local_collab_error)?;
        Ok(None)
    }
}

fn installed_record_facts(
    installed: SuccessorInstallOutcome,
) -> Option<CollectionRecordApplyFacts> {
    match installed {
        SuccessorInstallOutcome::Installed { record_facts, .. } => record_facts.map(|facts| *facts),
        SuccessorInstallOutcome::Replayed { .. } => None,
    }
}

fn reconcile_unbound_receiver_lineages(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    resolver_origin_id: &str,
    now_ms: i64,
) -> Result<Option<CollectionRecordApplyFacts>, SyncError> {
    let current_key = payload
        .current
        .present()
        .map(|head| {
            DocKey::new(
                &payload.workspace_id,
                &payload.target_version_id,
                &head.object_id,
            )
            .map_err(|_| SyncError::InvalidInput {
                reason: "conflict.resolve Y.Doc coordinates are invalid",
            })
        })
        .transpose()?;
    let result_key = payload
        .result
        .present()
        .map(|head| {
            DocKey::new(
                &payload.workspace_id,
                &payload.target_version_id,
                &head.object_id,
            )
            .map_err(|_| SyncError::InvalidInput {
                reason: "conflict.resolve Y.Doc coordinates are invalid",
            })
        })
        .transpose()?;

    if let Some(result_key) = result_key.as_ref() {
        if let Some(current_key) = current_key.as_ref()
            && result_key != current_key
        {
            crate::ydoc_apply::reconcile_conflict_parent_resulting_head_in_tx(
                tx,
                current_key,
                crate::ResultingHead::BinaryOrAbsent,
                None,
                now_ms,
            )?;
        }
        reconcile_unbound_result_head(tx, payload, result_key, resolver_origin_id, now_ms)
    } else if let Some(current_key) = current_key.as_ref() {
        crate::ydoc_apply::reconcile_conflict_parent_resulting_head_in_tx(
            tx,
            current_key,
            crate::ResultingHead::BinaryOrAbsent,
            None,
            now_ms,
        )
    } else {
        Ok(None)
    }
}

fn reconcile_unbound_result_head(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    key: &DocKey,
    resolver_origin_id: &str,
    now_ms: i64,
) -> Result<Option<CollectionRecordApplyFacts>, SyncError> {
    let result = payload.result.present().ok_or(SyncError::InvalidInput {
        reason: "conflict.resolve result object is absent",
    })?;
    match result.content_kind {
        HeadContentKindV1::Binary => {
            crate::ydoc_apply::reconcile_conflict_parent_resulting_head_in_tx(
                tx,
                key,
                crate::ResultingHead::BinaryOrAbsent,
                None,
                now_ms,
            )
        }
        HeadContentKindV1::Text => {
            let text: String = text::read(tx, &result.blob_sha256).map_err(SyncError::corrupt)?;
            crate::ydoc_apply::reconcile_conflict_parent_resulting_head_in_tx(
                tx,
                key,
                crate::ResultingHead::Text {
                    path: &payload.paths[result.path_ref],
                    text: &text,
                },
                Some(resolver_origin_id),
                now_ms,
            )
        }
    }
}

fn close_imported_conflict(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    named_mirrored: bool,
) -> Result<(), SyncError> {
    let mut closing = vec![(payload.conflict_id.clone(), named_mirrored)];
    closing.extend(local_reviews_of_same_heads(tx, payload)?);
    for (conflict_id, mirrored) in closing {
        let (choice, resolution) = if payload.resolution == ResolutionV1::AppliedMerged {
            ("merged", "applied-merged")
        } else {
            let takes_incoming = (payload.resolution == ResolutionV1::AppliedIncoming) != mirrored;
            match show_the_kept_side(tx, payload, &conflict_id, takes_incoming)? {
                ConflictRole::Current => ("current", "kept-current"),
                ConflictRole::Incoming => ("incoming", "applied-incoming"),
            }
        };
        let changed = tx
            .execute(
                "UPDATE conflicts SET status='resolved',chosen_from=?3,resolution=?4,updated_at_ms=?5 \
                 WHERE workspace_id=?1 AND conflict_id=?2 AND status='open'",
                params![
                    payload.workspace_id,
                    conflict_id,
                    choice,
                    resolution,
                    payload.effect_context.recorded_at_ms
                ],
            )
            .map_err(SyncError::persist)?;
        if changed > 0 {
            crate::refusal_notices::clear_conflict_in_tx(tx, &payload.workspace_id, &conflict_id)?;
        }
    }
    close_reviews_of_the_same_merge(tx, payload)
}

/// The side of a question that holds the version that was kept. It takes the
/// kept name if it was renamed since. A question that missed that version, or
/// shows only that version, shows the two versions the answer was about instead.
fn show_the_kept_side(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    conflict_id: &str,
    takes_incoming: bool,
) -> Result<ConflictRole, SyncError> {
    let answered = if takes_incoming {
        ConflictRole::Incoming
    } else {
        ConflictRole::Current
    };
    let Some(result) = payload.result.present() else {
        return Ok(answered);
    };
    let one_file = |side: &ConflictFileState| {
        let object = side
            .snapshot
            .as_ref()
            .map_or(side.binary_object_id.as_deref(), |snapshot| {
                Some(snapshot.object_id.as_str())
            });
        object == Some(result.object_id.as_str())
    };
    let Some(row) =
        dohc_engine_domain::load_text_conflict_in_tx(tx, &payload.workspace_id, conflict_id)
            .map_err(map_local_domain_error)?
            .filter(|row| row.status == dohc_engine_domain::ConflictStatus::Open)
            .filter(|row| one_file(&row.current) && one_file(&row.incoming))
    else {
        return Ok(answered);
    };
    let mut asked = payload.clone();
    conflict_id.clone_into(&mut asked.conflict_id);
    // Content first: a version can be renamed after it was asked about.
    let shows = |side: &ConflictFileState| {
        (
            side_holds(side, result),
            side.path == payload.paths[result.path_ref],
        )
    };
    let (current, incoming) = (shows(&row.current), shows(&row.incoming));
    let rejected = if payload.resolution == ResolutionV1::AppliedIncoming {
        &payload.current
    } else {
        &payload.incoming
    };
    let turned_down = |side| {
        rejected
            .present()
            .is_some_and(|head| side_holds(side, head))
    };
    let (kept, shown) = match current.cmp(&incoming) {
        Ordering::Greater if current.0 => (ConflictRole::Current, current),
        Ordering::Less if incoming.0 => (ConflictRole::Incoming, incoming),
        _ if current.0 => (answered, current),
        _ => {
            let kept = match (turned_down(&row.current), turned_down(&row.incoming)) {
                (true, false) => ConflictRole::Incoming,
                (false, true) => ConflictRole::Current,
                _ => answered,
            };
            (kept, (false, false))
        }
    };
    // With the kept version on neither side, or on both, the other side shows
    // the version that was turned down.
    if current.0 == incoming.0
        && !(current.0 && turned_down(&row.current))
        && rejected
            .present()
            .is_some_and(|head| head.object_id == result.object_id)
    {
        let other = match kept {
            ConflictRole::Current => ConflictRole::Incoming,
            ConflictRole::Incoming => ConflictRole::Current,
        };
        show_side(tx, &asked, other, rejected)?;
    }
    if shown != (true, true) {
        show_side(tx, &asked, kept, &payload.result)?;
    }
    Ok(kept)
}

fn close_reviews_of_the_same_merge(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
) -> Result<(), SyncError> {
    let (Some(transition), Some(result), Some(merged)) = (
        payload.lineage_transition.as_ref(),
        payload.result.present(),
        payload.current.present(),
    ) else {
        return Ok(());
    };
    let closed = tx
        .prepare(
            "UPDATE conflicts SET status='resolved',updated_at_ms=?5,              chosen_from=CASE WHEN current_blob_sha256=?4 THEN 'current'                WHEN incoming_blob_sha256=?4 THEN 'incoming' ELSE 'merged' END,              resolution=CASE WHEN current_blob_sha256=?4 THEN 'kept-current'                WHEN incoming_blob_sha256=?4 THEN 'applied-incoming' ELSE 'applied-merged' END              WHERE workspace_id=?1 AND target_version_id=?2 AND status='open' AND metadata_origin='sync'                AND current_object_id=?3 AND incoming_object_id=?3 AND current_path=?7 AND incoming_path=?7                AND current_blob_sha256=?6                AND EXISTS(SELECT 1 FROM replication_log m JOIN replication_log u ON u.workspace_id=m.workspace_id AND u.origin_id=m.origin_id AND u.origin_seq<m.origin_seq                  WHERE m.workspace_id=?1 AND m.op_kind='moment.append' AND m.apply_disposition='applied'                    AND json_extract(m.payload_json,'$.momentId')=conflicts.incoming_latest_moment_id                    AND u.op_kind='ydoc.update' AND u.apply_disposition='applied'                    AND json_extract(u.payload_json,'$.momentId')=conflicts.incoming_latest_moment_id                    AND json_extract(u.payload_json,'$.lineageClaimId')=?8                    AND json_extract(u.payload_json,'$.versionId')=?2 AND json_extract(u.payload_json,'$.objectId')=?3)              RETURNING conflict_id",
        )
        .map_err(SyncError::corrupt)?
        .query_map(
            params![
                payload.workspace_id,
                payload.target_version_id,
                result.object_id,
                result.blob_sha256,
                payload.effect_context.recorded_at_ms,
                merged.blob_sha256,
                payload.paths[merged.path_ref],
                transition.predecessor_claim_id
            ],
            |row| row.get::<_, String>(0),
        )
        .map_err(SyncError::persist)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::persist)?;
    for conflict_id in closed {
        crate::refusal_notices::clear_conflict_in_tx(tx, &payload.workspace_id, &conflict_id)?;
    }
    Ok(())
}

fn local_reviews_of_same_heads(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
) -> Result<Vec<(String, bool)>, SyncError> {
    let heads = [&payload.current, &payload.incoming];
    let [current_path, incoming_path] = heads.map(|head| payload.paths[head.path_ref()].as_str());
    let [current_sha, incoming_sha] =
        heads.map(|head| head.present().map_or("", |head| head.blob_sha256.as_str()));
    let mut statement = tx
        .prepare(
            "SELECT conflict_id FROM conflicts WHERE workspace_id=?1 AND target_version_id=?2 \
              AND status='open' AND conflict_id<>?3 \
              AND current_path IN (?4,?5) AND incoming_path IN (?4,?5) \
              AND (current_exists=0 OR COALESCE(current_blob_sha256,current_binary_sha256) IN (?6,?7)) \
              AND (incoming_exists=0 OR COALESCE(incoming_blob_sha256,incoming_binary_sha256) IN (?6,?7))",
        )
        .map_err(SyncError::corrupt)?;
    let ids = statement
        .query_map(
            params![
                payload.workspace_id,
                payload.target_version_id,
                payload.conflict_id,
                current_path,
                incoming_path,
                current_sha,
                incoming_sha
            ],
            |row| row.get::<_, String>(0),
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(SyncError::corrupt)?;
    let mut reviews = Vec::new();
    for conflict_id in ids {
        let Some(row) =
            dohc_engine_domain::load_text_conflict_in_tx(tx, &payload.workspace_id, &conflict_id)
                .map_err(map_local_domain_error)?
        else {
            continue;
        };
        let same = |state, head| side_is_head(state, payload, head);
        if same(&row.current, &payload.current) && same(&row.incoming, &payload.incoming) {
            reviews.push((conflict_id, false));
        } else if same(&row.current, &payload.incoming) && same(&row.incoming, &payload.current) {
            reviews.push((conflict_id, true));
        }
    }
    Ok(reviews)
}

/// Whether a stored conflict side is `head`: its path, object and content.
fn side_is_head(state: &ConflictFileState, payload: &ConflictResolveV1, head: &HeadV1) -> bool {
    state.path == payload.paths[head.path_ref()]
        && head
            .present()
            .map_or(!state.is_present(), |head| side_holds(state, head))
}

/// Whether a stored conflict side is `head`'s object and content, whatever its
/// path.
fn side_holds(state: &ConflictFileState, head: &PresentHeadV1) -> bool {
    match head.content_kind {
        HeadContentKindV1::Text => state.snapshot.as_ref().is_some_and(|snapshot| {
            snapshot.object_id == head.object_id && snapshot.blob_sha256 == head.blob_sha256
        }),
        HeadContentKindV1::Binary => {
            state.binary_object_id.as_deref() == Some(head.object_id.as_str())
                && state.binary_sha256.as_deref() == Some(head.blob_sha256.as_str())
        }
    }
}

fn conflict_state_from_head(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    head: &HeadV1,
) -> Result<ConflictFileState, SyncError> {
    let path = payload.paths[head.path_ref()].clone();
    let Some(head) = head.present() else {
        return Ok(ConflictFileState::text(path, None));
    };
    match head.content_kind {
        HeadContentKindV1::Text => {
            let text: String = text::read(tx, &head.blob_sha256).map_err(SyncError::corrupt)?;
            Ok(ConflictFileState::text(
                path.clone(),
                Some(TextSnapshot {
                    workspace_id: payload.workspace_id.clone(),
                    version_id: payload.target_version_id.clone(),
                    object_id: head.object_id.clone(),
                    path,
                    text,
                    blob_sha256: head.blob_sha256.clone(),
                    updated_at_ms: head.updated_at_ms,
                    latest_moment_id: head.latest_moment_id.clone(),
                    metadata_origin: "sync".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                }),
            ))
        }
        HeadContentKindV1::Binary => Ok(ConflictFileState::binary_head(
            path,
            &head.blob_sha256,
            head.byte_length,
            &head.object_id,
            &head.latest_moment_id,
            head.updated_at_ms,
        )),
    }
}

/// Show the file this machine has now in the question both machines share. A
/// question about an older version of it can't be answered.
fn show_current_side(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    live: &HeadV1,
) -> Result<bool, SyncError> {
    let refreshed = tx
        .execute(
            "UPDATE conflicts SET path=?3 \
             WHERE workspace_id=?1 AND conflict_id=?2 AND status='open'",
            params![
                payload.workspace_id,
                payload.conflict_id,
                payload.paths[live.path_ref()]
            ],
        )
        .map_err(SyncError::persist)?;
    if refreshed == 0 {
        return Ok(false);
    }
    show_side(tx, payload, ConflictRole::Current, live)?;
    Ok(true)
}

fn show_side(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    role: ConflictRole,
    head: &HeadV1,
) -> Result<(), SyncError> {
    crate::moment_apply::coalesce_conflict_side(
        tx,
        &payload.workspace_id,
        &payload.conflict_id,
        role,
        &conflict_side_from_head(payload, head),
        payload.effect_context.recorded_at_ms,
    )
}

fn conflict_side_from_head(
    payload: &ConflictResolveV1,
    head: &HeadV1,
) -> crate::moment_apply::ConflictSide {
    let mut side =
        crate::moment_apply::ConflictSide::absent(payload.paths[head.path_ref()].clone());
    if let Some(head) = head.present() {
        side.exists = true;
        side.object_id = Some(head.object_id.clone());
        side.kind = Some(match head.content_kind {
            HeadContentKindV1::Text => crate::moment_apply::ContentKind::Text,
            HeadContentKindV1::Binary => crate::moment_apply::ContentKind::Binary,
        });
        side.digest = Some(head.blob_sha256.clone());
        side.updated_at_ms = Some(head.updated_at_ms);
        side.latest_moment_id = Some(head.latest_moment_id.clone());
        side.metadata = Some(crate::moment_apply::Metadata {
            origin: "sync".to_owned(),
            summary: None,
            correlation_id: None,
        });
    }
    side
}

/// The other machine answered with a version this machine had in front of it, and
/// this machine changed that version since. What each did is told apart from
/// there, so a change taken back here is not one that is missing here.
fn show_where_they_parted(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    conflict_id: &str,
    known: bool,
) -> Result<(), SyncError> {
    let mut parted: Option<(i64, crate::moment_apply::ConflictSide)> = None;
    for head in payload
        .exported_before
        .iter()
        .chain([&payload.current, &payload.incoming])
    {
        if let Some(saved) = saved_side(tx, payload, head)?
            && saved.held_here
            && parted
                .as_ref()
                .is_none_or(|(newest, _)| saved.order > *newest)
        {
            parted = Some((saved.order, saved.side));
        }
    }
    // The question may already tell. Otherwise the copy the other machine answered
    // from says that this machine's own changes can't be told apart.
    if parted.is_none() && known {
        return Ok(());
    }
    let side = parted.map_or_else(
        || conflict_side_from_head(payload, &payload.current),
        |(_, side)| side,
    );
    crate::moment_apply::move_conflict_base(
        tx,
        &payload.workspace_id,
        conflict_id,
        &side,
        payload.effect_context.recorded_at_ms,
    )
}

/// The open question offers a version the resolution never saw. What it changed
/// is told from the reviewed version it was made on, which the result answers.
fn ask_from_the_reviewed_version(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
) -> Result<(), SyncError> {
    let reviewed = [&payload.current, &payload.incoming]
        .map(|head| head.present().map(|head| head.latest_moment_id.as_str()));
    let made_on: Option<String> = tx
        .query_row(
            "WITH RECURSIVE line(moment_id) AS ( \
               SELECT incoming_latest_moment_id FROM conflicts \
                 WHERE workspace_id=?1 AND conflict_id=?2 \
               UNION SELECT m.before_latest_moment_id FROM line l JOIN moments m \
                 ON m.workspace_id=?1 AND m.moment_id=l.moment_id \
                 WHERE l.moment_id NOT IN (IFNULL(?3,''),IFNULL(?4,'')) \
               LIMIT 1000) \
             SELECT moment_id FROM line WHERE moment_id IN (?3,?4)",
            params![
                payload.workspace_id,
                payload.conflict_id,
                reviewed[0],
                reviewed[1]
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let mut base = None;
    for (head, moment) in [&payload.current, &payload.incoming]
        .into_iter()
        .zip(reviewed)
    {
        if moment.is_some() && moment == made_on.as_deref() {
            base = saved_side(tx, payload, head)?.map(|saved| saved.side);
        }
    }
    // Without one, the copy the other machine answered from says that the
    // changes can't be told apart.
    let base = base.unwrap_or_else(|| conflict_side_from_head(payload, &payload.current));
    crate::moment_apply::move_conflict_base(
        tx,
        &payload.workspace_id,
        &payload.conflict_id,
        &base,
        payload.effect_context.recorded_at_ms,
    )
}

/// A reviewed version as this machine recorded it.
struct SavedSide {
    order: i64,
    /// Whether it was the file here, not only one that a question showed.
    held_here: bool,
    side: crate::moment_apply::ConflictSide,
}

fn saved_side(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    head: &HeadV1,
) -> Result<Option<SavedSide>, SyncError> {
    let Some(present) = head.present() else {
        return Ok(None);
    };
    tx.query_row(
        "SELECT moment_order,IFNULL(sync_record_only,0)=0,metadata_origin,metadata_summary, \
           metadata_correlation_id FROM moments \
         WHERE workspace_id=?1 AND moment_id=?2 AND version_id=?3 AND object_id=?4 \
           AND IFNULL(after_blob_sha256,after_binary_sha256)=?5",
        params![
            payload.workspace_id,
            present.latest_moment_id,
            payload.target_version_id,
            present.object_id,
            present.blob_sha256
        ],
        |row| {
            let mut side = conflict_side_from_head(payload, head);
            side.metadata = Some(crate::moment_apply::Metadata {
                origin: row.get(2)?,
                summary: row.get(3)?,
                correlation_id: row.get(4)?,
            });
            Ok(SavedSide {
                order: row.get(0)?,
                held_here: row.get(1)?,
                side,
            })
        },
    )
    .optional()
    .map_err(SyncError::corrupt)
}

/// Whether the question both machines share is about one file by one name, is
/// still open here, and shows no version of it that the resolution never saw.
fn answer_saw_the_question(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &ConflictResolveV1,
    live: &HeadV1,
) -> Result<bool, SyncError> {
    let mut files = [&payload.current, &payload.incoming, &payload.result, live]
        .into_iter()
        .filter_map(|head| head.present())
        .map(|head| head.object_id.as_str());
    let file = files.next();
    if reviewed_names_apart(payload) || !files.all(|other| Some(other) == file) {
        return Ok(false);
    }
    let Some(row) = dohc_engine_domain::load_text_conflict_in_tx(
        tx,
        &payload.workspace_id,
        &payload.conflict_id,
    )
    .map_err(map_local_domain_error)?
    .filter(|row| row.status == dohc_engine_domain::ConflictStatus::Open) else {
        return Ok(false);
    };
    answer_covers(tx, envelope, payload, &row)
}

/// Whether the question both machines share offers content of the file here
/// that the resolution never saw, as when a third machine saved it. Another
/// name for content it saw leaves nothing to ask.
fn asks_about_an_unseen_version(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &ConflictResolveV1,
) -> Result<bool, SyncError> {
    if reviewed_names_apart(payload) {
        return Ok(false);
    }
    let Some(row) = dohc_engine_domain::load_text_conflict_in_tx(
        tx,
        &payload.workspace_id,
        &payload.conflict_id,
    )
    .map_err(map_local_domain_error)?
    .filter(|row| {
        row.status == dohc_engine_domain::ConflictStatus::Open && asks_about_the_file(row, payload)
    }) else {
        return Ok(false);
    };
    Ok(![&payload.current, &payload.incoming].iter().any(|side| {
        side.present().map_or(!row.incoming.is_present(), |head| {
            side_holds(&row.incoming, head)
        })
    }) && !answer_covers(tx, envelope, payload, &row)?)
}

/// Whether this is a question from sync about the file the resolution is about.
fn asks_about_the_file(row: &TextConflict, payload: &ConflictResolveV1) -> bool {
    let file = [&payload.current, &payload.incoming, &payload.result]
        .iter()
        .find_map(|head| head.present())
        .map(|head| head.object_id.as_str());
    row.metadata.origin == "sync"
        && [&row.current, &row.incoming]
            .into_iter()
            .filter_map(crate::conflict_review::object_of)
            .all(|object| Some(object) == file)
}

/// Whether the machine that sent this resolution knew the other side of an
/// open question about the same file: it reviewed that version or saved it.
fn answer_covers(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &ConflictResolveV1,
    row: &TextConflict,
) -> Result<bool, SyncError> {
    if !asks_about_the_file(row, payload) {
        return Ok(false);
    }
    let asked = row.incoming.snapshot.as_ref().map_or(
        row.incoming.binary_latest_moment_id.as_deref(),
        |snapshot| Some(snapshot.latest_moment_id.as_str()),
    );
    // The other machine may have reviewed a version it never sent.
    let current = payload.exported_before.as_ref().unwrap_or(&payload.current);
    let reviewed = [current, &payload.incoming]
        .iter()
        .any(|side| side.present().map(|side| side.latest_moment_id.as_str()) == asked);
    Ok(reviewed
        || match asked {
            Some(moment) => made_by_the_resolver(tx, envelope, moment)?,
            None => false,
        })
}

fn open_divergent_result_review(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
    payload: &ConflictResolveV1,
    live: &HeadV1,
) -> Result<(String, bool), SyncError> {
    if let (Some(reviewed), Some(result), Some(head)) = (
        payload.current.present(),
        payload.result.present(),
        live.present(),
    ) && result.object_id == head.object_id
    {
        let open: Option<String> = tx
            .query_row(
                "UPDATE conflicts SET incoming_latest_moment_id=?7,incoming_updated_at_ms=?8,updated_at_ms=?9 \
                 WHERE conflict_id=(SELECT conflict_id FROM conflicts WHERE workspace_id=?1 AND status='open' \
                   AND metadata_origin='sync' AND target_version_id=?2 AND current_object_id=?3 \
                   AND current_latest_moment_id=?4 AND incoming_object_id=?3 \
                   AND incoming_latest_moment_id=?5 AND incoming_blob_sha256=?6 \
                   AND source_version_id=?10 AND path=?11 AND current_path=?11 AND incoming_path=?12 \
                   ORDER BY created_at_ms,conflict_id LIMIT 1) AND workspace_id=?1 \
                 RETURNING conflict_id",
                params![
                    payload.workspace_id,
                    payload.target_version_id,
                    head.object_id,
                    head.latest_moment_id,
                    reviewed.latest_moment_id,
                    result.blob_sha256,
                    result.latest_moment_id,
                    result.updated_at_ms,
                    payload.effect_context.recorded_at_ms,
                    payload.source_version_id,
                    payload.paths[live.path_ref()],
                    payload.paths[payload.result.path_ref()],
                ],
                |row| row.get(0),
            )
            .optional()
            .map_err(SyncError::persist)?;
        if let Some(conflict_id) = open {
            show_where_they_parted(tx, payload, &conflict_id, true)?;
            return Ok((conflict_id, false));
        }
    }
    if answer_saw_the_question(tx, envelope, payload, live)? {
        // One question is enough. The one both machines share moves on to what
        // the other machine kept.
        show_where_they_parted(tx, payload, &payload.conflict_id, false)?;
        show_current_side(tx, payload, live)?;
        show_side(tx, payload, ConflictRole::Incoming, &payload.result)?;
        return Ok((payload.conflict_id.clone(), false));
    }
    let missed_an_edit = asked_about_names(tx, envelope, payload)?.missed_an_edit;
    if reviewed_names_apart(payload) && show_current_side(tx, payload, live)? {
        // An edit the answer missed is newer than the text it kept.
        if !missed_an_edit {
            show_side(tx, payload, ConflictRole::Incoming, &payload.result)?;
        }
        // That question can't also show text written from both sides.
        if !missed_an_edit || payload.resolution != ResolutionV1::AppliedMerged {
            return Ok((payload.conflict_id.clone(), false));
        }
    }
    let seed = format!(
        "{}\0{}\0{}\0{}",
        payload.workspace_id,
        payload.conflict_id,
        live.present()
            .map(|head| head.latest_moment_id.as_str())
            .unwrap_or("absent"),
        payload
            .result
            .present()
            .map(|head| head.latest_moment_id.as_str())
            .unwrap_or("absent"),
    );
    let review_id = format!(
        "conflict_sync_{}",
        &dohc_engine_storage::hex_sha256(seed.as_bytes())[..32]
    );
    let conflict = TextConflict {
        conflict_id: review_id.clone(),
        workspace_id: payload.workspace_id.clone(),
        path: payload.paths[live.path_ref()].clone(),
        target_version_id: payload.target_version_id.clone(),
        source_version_id: payload.source_version_id.clone(),
        created_at_ms: payload.effect_context.recorded_at_ms,
        updated_at_ms: payload.effect_context.recorded_at_ms,
        status: dohc_engine_domain::ConflictStatus::Open,
        chosen_from: ConflictChoice::Current,
        resolution: None,
        metadata: dohc_engine_domain::ConflictMetadata::origin("sync"),
        base: conflict_state_from_head(tx, payload, &payload.current)?,
        current: conflict_state_from_head(tx, payload, live)?,
        incoming: conflict_state_from_head(tx, payload, &payload.result)?,
    };
    let inserted = insert_text_conflict_if_absent(tx, &conflict).map_err(map_local_domain_error)?;
    Ok((review_id, inserted))
}

pub(crate) fn archive_refused_successor_in_tx(
    tx: &Transaction<'_>,
    envelope: &ReplicationEnvelope,
) -> Result<String, SyncError> {
    let validated = validate_conflict_resolve_v1(
        &envelope.payload,
        ConflictResolveEnvelopeContext {
            workspace_id: &envelope.workspace_id,
            recorded_at_ms: envelope.recorded_at_ms,
        },
    )?;
    require_imported_roots(tx, &validated)?;
    let payload = &validated.payload;
    if payload
        .lineage_transition
        .as_ref()
        .is_some_and(|transition| transition.successor.is_some())
    {
        let (_, live) = classify_imported_head(tx, envelope, payload)?;
        let (review_id, _) = open_divergent_result_review(tx, envelope, payload, &live)?;
        archive_conflicting_successor(tx, payload, &review_id, envelope.recorded_at_ms)?;
    }
    Ok(payload.paths[payload.result.path_ref()].clone())
}

/// Keep the other machine's answered note as history. It belongs to the open
/// question about it, when this machine has one. The note it continues may not
/// have arrived yet.
fn archive_conflicting_successor(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    review_conflict_id: &str,
    now_ms: i64,
) -> Result<(), SyncError> {
    let Some(transition) = payload.lineage_transition.as_ref() else {
        return Ok(());
    };
    let Some(successor) = transition.successor.as_ref() else {
        return Ok(());
    };
    let Some(current) = payload.current.present() else {
        return Ok(());
    };
    let key = DocKey::new(
        &payload.workspace_id,
        &payload.target_version_id,
        &current.object_id,
    )
    .map_err(map_local_collab_error)?;
    if dohc_engine_collab::read_marker_in(tx, &key)
        .map_err(map_local_collab_error)?
        .is_some_and(|marker| {
            marker.lineage_claim_id.as_deref() == Some(successor.lineage_claim_id.as_str())
        })
    {
        return Ok(());
    }
    let base = imported_successor(tx, transition, successor)?;
    let doc = dohc_engine_collab::IncomingBase::new(&base.update)
        .into_doc()
        .map_err(map_successor_collab_error)?;
    if doc.has_pending_dependencies()
        || dohc_engine_storage::hex_sha256(&doc.encode_state_vector())
            != successor.state_vector_blob_sha256
    {
        return Err(SyncError::InvalidInput {
            reason: "conflict.resolve successor bytes are invalid",
        });
    }
    tx.execute(
        "INSERT OR IGNORE INTO ydoc_inactive_lineages (workspace_id,version_id,object_id, \
         lineage_claim_id,parent_claim_id,disposition,content_kind,path,epoch_tag, \
         full_state_blob_sha256,state_vector_blob_sha256,open_conflict_id,recorded_at_ms,updated_at_ms,last_surfaced_projection_sha256) \
         SELECT ?1,?2,?3,?4,b.sha256,'conflicting-successor',?6,?7,IIF(b.sha256 IS NULL,NULL,?8),?9,?10, \
           (SELECT conflict_id FROM conflicts WHERE workspace_id=?1 AND conflict_id=?11), \
           ?12,?12,?13 \
         FROM file_objects f LEFT JOIN binary_blobs b ON b.sha256=?5 \
         WHERE f.workspace_id=?1 AND f.object_id=?3",
        params![
            payload.workspace_id,
            payload.target_version_id,
            current.object_id,
            successor.lineage_claim_id,
            transition.predecessor_claim_id,
            match successor.content_kind {
                SuccessorContentKindV1::Plaintext => "plaintext",
                SuccessorContentKindV1::Richdoc => "richdoc",
                SuccessorContentKindV1::Scene => "scene",
            },
            payload.paths[payload.result.path_ref()],
            successor.epoch_tag,
            successor.update_blob_sha256,
            successor.state_vector_blob_sha256,
            review_conflict_id,
            now_ms,
            successor.result_sha256,
        ],
    ).map_err(SyncError::persist)?;
    Ok(())
}

/// Preflight one local resolution before its domain effects run.
///
/// The returned plan binds the exact artifact head, lineage state vector,
/// canonical successor bytes, effect shadows, and payload limits. The caller
/// must commit it in the same transaction after the domain mutation.
/// `reviewed` says that `answer_review_in_tx` accepted the answer, so the
/// person saw the newest text of both sides.
pub fn prepare_local_conflict_resolve_v1_in_tx(
    tx: &Transaction<'_>,
    input: &ResolveTextConflict,
    conflict: &mut TextConflict,
    reviewed: bool,
) -> Result<PreparedLocalConflictResolveV1, SyncError> {
    let successor = reviewed_successor(tx, input, conflict, reviewed)?;
    let conflict = &*conflict;
    let [current_object, incoming_object] = [&conflict.current, &conflict.incoming].map(|side| {
        side.snapshot
            .as_ref()
            .map_or(side.binary_object_id.as_deref(), |snapshot| {
                Some(snapshot.object_id.as_str())
            })
    });
    let two_names =
        current_object == incoming_object && conflict.current.path != conflict.incoming.path;
    if let Some(object_id) = current_object.filter(|_| two_names || reviewed) {
        let key = DocKey::new(
            &conflict.workspace_id,
            &conflict.target_version_id,
            object_id,
        )
        .map_err(|_| corrupt_local("conflict.resolve current coordinates are invalid"))?;
        keep_unsaved_typing_in_tx(
            tx,
            &key,
            &conflict.current.path,
            input.now_ms,
            crate::file_search::search_policy_for_connection(tx).as_ref(),
        )?;
    }
    let (current_binary_updated_at_ms, incoming_binary_updated_at_ms) = tx
        .query_row(
            "SELECT current_updated_at_ms,incoming_updated_at_ms FROM conflicts \
             WHERE workspace_id=?1 AND conflict_id=?2",
            params![input.workspace_id, input.conflict_id],
            |row| Ok((row.get::<_, Option<i64>>(0)?, row.get::<_, Option<i64>>(1)?)),
        )
        .map_err(SyncError::corrupt)?;

    let mut paths = vec![conflict.current.path.clone()];
    let incoming_path_ref = intern_path(&mut paths, &conflict.incoming.path);
    let current = head_from_conflict_side(&conflict.current, 0, current_binary_updated_at_ms)?;
    let incoming = head_from_conflict_side(
        &conflict.incoming,
        incoming_path_ref,
        incoming_binary_updated_at_ms,
    )?;
    let (result_path, result, result_text) = planned_result(input, conflict, &current)?;
    let result_path_ref = intern_path(&mut paths, &result_path);
    let result = with_path_ref(result, result_path_ref);
    let effects = planned_effects(input, &current, &result);

    let current_object_created_at_ms = current
        .present()
        .map(|head| object_created_at_ms(tx, &input.workspace_id, &head.object_id))
        .transpose()?;
    let result_object_created_at_ms = result
        .present()
        .map(|head| {
            if current
                .present()
                .is_some_and(|current| current.object_id == head.object_id)
            {
                current_object_created_at_ms.ok_or_else(|| {
                    SyncError::Storage(StorageError::corrupt_public(std::io::Error::other(
                        "conflict.resolve current object has no creation time",
                    )))
                })
            } else {
                optional_object_created_at_ms(tx, &input.workspace_id, &head.object_id)
                    .map(|created| created.unwrap_or(input.now_ms))
            }
        })
        .transpose()?;

    let pre_effect_moment_order = tx
        .query_row(
            "SELECT COALESCE(MAX(moment_order),0) FROM moments WHERE workspace_id=?1",
            [&input.workspace_id],
            |row| row.get::<_, i64>(0),
        )
        .map_err(SyncError::corrupt)?;
    let mut payload = ConflictResolveV1 {
        workspace_id: input.workspace_id.clone(),
        conflict_id: input.conflict_id.clone(),
        chosen_from: planned_choice(&input.resolution),
        resolution: planned_resolution(&input.resolution),
        target_version_id: conflict.target_version_id.clone(),
        source_version_id: conflict.source_version_id.clone(),
        paths,
        current,
        incoming,
        result,
        effect_context: EffectContextV1 {
            recorded_at_ms: input.now_ms,
            metadata: MetadataV1 {
                origin: local_replicated_moment_origin(&input.metadata_origin)?.to_owned(),
                summary: input.metadata_summary.clone(),
                correlation_id: input.metadata_correlation_id.clone(),
            },
            author: local_author(input.author_json.as_deref())?,
            current_object_created_at_ms,
            result_object_created_at_ms,
        },
        effects,
        lineage_transition: None,
        exported_before: None,
    };
    let lineage =
        prepare_local_lineage_in_tx(tx, conflict, &payload, result_text.as_deref(), successor)?;
    payload.lineage_transition = lineage_transition(&lineage)?;
    if payload.lineage_transition.is_none()
        && let Some(current) = payload.current.present()
    {
        let key = DocKey::new(
            &payload.workspace_id,
            &payload.target_version_id,
            &current.object_id,
        )
        .map_err(|_| corrupt_local("conflict.resolve current coordinates are invalid"))?;
        if let Some(before) = crate::outbound::lane_before_in_tx(tx, &key)? {
            let mut fields = json!({});
            before.apply_to(&mut fields);
            let path = fields["beforePath"]
                .as_str()
                .unwrap_or(&payload.paths[0])
                .to_owned();
            let path_ref = intern_path(&mut payload.paths, &path);
            let head = if fields["beforePresent"] == "present" {
                json!({"present":true,"pathRef":path_ref,"objectId":fields["beforeObjectId"],
                    "latestMomentId":fields["beforeLatestMomentId"],"contentKind":fields["beforeContentKind"],
                    "blobSha256":fields["beforeBlobSha256"],"byteLength":fields["beforeByteLength"],
                    "updatedAtMs":fields["beforeUpdatedAtMs"]})
            } else {
                json!({"present":false,"pathRef":path_ref})
            };
            payload.exported_before = Some(parse_head(&head, payload.paths.len())?);
        }
    }
    let built = build_conflict_resolve_v1(payload)?;
    Ok(PreparedLocalConflictResolveV1 {
        built,
        pre_effect_moment_order,
        lineage,
        author_json: input.author_json.clone(),
    })
}

/// Commit a preflighted local resolution after its domain effects.
///
/// This verifies the resulting head, performs the admitted lineage transition,
/// and persists the resolve-first bundle. Any failure rolls back the domain
/// mutation because the caller still owns the outer transaction.
pub fn commit_local_conflict_resolve_v1_in_tx(
    tx: &Transaction<'_>,
    prepared: &PreparedLocalConflictResolveV1,
    result: &ResolveTextConflictResult,
) -> Result<Option<CollectionRecordApplyFacts>, SyncError> {
    let (actor, attribution) =
        dohc_engine_domain::moment_author_attribution(prepared.author_json.as_deref());
    let mut local_expected = prepared.built.validated.payload.clone();
    local_expected.exported_before = None;
    verify_local_result_in_tx(tx, &local_expected, result)?;
    crate::refusal_notices::clear_conflict_in_tx(
        tx,
        &prepared.built.validated.payload.workspace_id,
        &prepared.built.validated.payload.conflict_id,
    )?;
    let record_facts = match &prepared.lineage {
        LocalLineagePlan::None => None,
        LocalLineagePlan::ExactSuccessor {
            key,
            predecessor_claim_id,
            predecessor_state_vector_sha256,
            path,
            successor,
            reviewed_local_predecessor,
            ..
        } => {
            let scene_result = scene_successor_result(tx, successor)?;
            installed_record_facts(
                dohc_engine_collab::replace_reviewed_lineage_with_successor_in_tx(
                    tx,
                    SuccessorReplacement {
                        key,
                        expected_predecessor_claim_id: predecessor_claim_id,
                        expected_predecessor_state_vector_sha256: predecessor_state_vector_sha256,
                        path,
                        successor,
                        scene_result: scene_result.as_deref(),
                        author: SuccessorAuthor {
                            origin_id: actor.as_deref(),
                            attribution: attribution.as_ref(),
                            source: None,
                        },
                        now_ms: result.conflict.updated_at_ms,
                    },
                    reviewed_local_predecessor
                        .as_ref()
                        .map(|(claim, vector)| (claim.as_str(), vector.as_str())),
                )
                .map_err(map_successor_collab_error)?,
            )
        }
        LocalLineagePlan::ExactArchive {
            key,
            predecessor_claim_id,
            predecessor_state_vector_sha256,
            last_surfaced_projection_sha256,
            ..
        } => {
            dohc_engine_collab::archive_active_lineage_in_tx(
                tx,
                key,
                predecessor_claim_id,
                predecessor_state_vector_sha256,
                last_surfaced_projection_sha256.as_deref(),
                result.conflict.updated_at_ms,
            )
            .map_err(map_local_collab_error)?;
            None
        }
        LocalLineagePlan::UnclaimedText { key, path, text } => {
            crate::ydoc_apply::fold_authored_resolution_in_tx(
                tx,
                key,
                path,
                text,
                crate::ydoc_apply::LineageFoldAuthor {
                    actor_origin_id: actor.as_deref(),
                    attribution: attribution.as_ref(),
                    moment_id: None,
                },
                result.conflict.updated_at_ms,
            )?
        }
        LocalLineagePlan::UnclaimedRetire { key } => {
            crate::ydoc_apply::retire_unclaimed_resolution_lineage_in_tx(
                tx,
                key,
                result.conflict.updated_at_ms,
            )?;
            None
        }
        LocalLineagePlan::RetiredIncoming { key, path, text } => {
            let now_ms = result.conflict.updated_at_ms;
            let typed_since = crate::ydoc_apply::note_queued_in(tx, key)?;
            crate::ydoc_apply::retired_lineage_in_tx(tx, key, None)?
                .reinstall_in_tx(tx, key, now_ms)?;
            match crate::reconcile_imported_resulting_head_in_tx(
                tx,
                &key.workspace_id,
                &key.version_id,
                &key.object_id,
                crate::ResultingHead::Text { path, text },
                now_ms,
            ) {
                // Both machines had typed in the note before it was deleted, so
                // its history holds more than the kept copy. The file returns
                // as that copy, and the next open starts a new history from it.
                Err(SyncError::RetryableState {
                    reason: "ydoc-resulting-head-pending",
                }) if !typed_since => {
                    keep_unsaved_typing_in_tx(
                        tx,
                        key,
                        path,
                        now_ms,
                        crate::file_search::search_policy_for_connection(tx).as_ref(),
                    )?;
                    crate::ydoc_apply::archive_lineage_in_tx(tx, key, now_ms)?;
                    None
                }
                reconciled => {
                    reconciled?;
                    None
                }
            }
        }
    };
    crate::conflict_outbox::persist_local_conflict_resolve_v1_in_tx(
        tx,
        &prepared.built,
        prepared.pre_effect_moment_order,
    )?;
    show_answered_files_in_tx(tx, &local_expected, &prepared.built.validated.shadows)?;
    close_settled_questions(tx, &local_expected, None)?;
    Ok(record_facts)
}

fn planned_choice(resolution: &ResolveConflictKind) -> ResolveChoiceV1 {
    match resolution {
        ResolveConflictKind::KeepCurrent => ResolveChoiceV1::Current,
        ResolveConflictKind::ApplyIncoming => ResolveChoiceV1::Incoming,
        ResolveConflictKind::ApplyMerged { .. } => ResolveChoiceV1::Merged,
    }
}

fn planned_resolution(resolution: &ResolveConflictKind) -> ResolutionV1 {
    match resolution {
        ResolveConflictKind::KeepCurrent => ResolutionV1::KeptCurrent,
        ResolveConflictKind::ApplyIncoming => ResolutionV1::AppliedIncoming,
        ResolveConflictKind::ApplyMerged { .. } => ResolutionV1::AppliedMerged,
    }
}

fn intern_path(paths: &mut Vec<String>, path: &str) -> usize {
    if let Some(index) = paths.iter().position(|candidate| candidate == path) {
        index
    } else {
        paths.push(path.to_owned());
        paths.len() - 1
    }
}

fn with_path_ref(head: HeadV1, path_ref: usize) -> HeadV1 {
    match head {
        HeadV1::Absent { .. } => HeadV1::Absent { path_ref },
        HeadV1::Present(mut head) => {
            head.path_ref = path_ref;
            HeadV1::Present(head)
        }
    }
}

fn head_from_conflict_side(
    side: &ConflictFileState,
    path_ref: usize,
    binary_updated_at_ms: Option<i64>,
) -> Result<HeadV1, SyncError> {
    if let Some(snapshot) = side.snapshot.as_ref() {
        if side.content_kind != ConflictContentKind::Text || side.binary_sha256.is_some() {
            return Err(corrupt_local(
                "text conflict side has inconsistent content fields",
            ));
        }
        return Ok(HeadV1::Present(PresentHeadV1 {
            path_ref,
            object_id: snapshot.object_id.clone(),
            latest_moment_id: snapshot.latest_moment_id.clone(),
            content_kind: HeadContentKindV1::Text,
            blob_sha256: snapshot.blob_sha256.clone(),
            byte_length: i64::try_from(snapshot.text.len()).map_err(|_| {
                SyncError::InputTooLarge {
                    constraint: "MAX_WIRE_INTEGER",
                    limit_bytes: usize::try_from(MAX_WIRE_INTEGER).unwrap_or(usize::MAX),
                    observed_bytes: snapshot.text.len(),
                }
            })?,
            updated_at_ms: snapshot.updated_at_ms,
        }));
    }
    if let Some(binary_sha256) = side.binary_sha256.as_ref() {
        if side.content_kind != ConflictContentKind::Binary {
            return Err(corrupt_local(
                "binary conflict side has inconsistent content kind",
            ));
        }
        return Ok(HeadV1::Present(PresentHeadV1 {
            path_ref,
            object_id: side.binary_object_id.clone().ok_or_else(|| {
                corrupt_local("binary conflict side is missing its object identity")
            })?,
            latest_moment_id: side.binary_latest_moment_id.clone().ok_or_else(|| {
                corrupt_local("binary conflict side is missing its latest moment")
            })?,
            content_kind: HeadContentKindV1::Binary,
            blob_sha256: binary_sha256.clone(),
            byte_length: side
                .binary_byte_length
                .ok_or_else(|| corrupt_local("binary conflict side is missing its byte length"))?,
            updated_at_ms: binary_updated_at_ms
                .ok_or_else(|| corrupt_local("binary conflict side is missing its update time"))?,
        }));
    }
    Ok(HeadV1::Absent { path_ref })
}

fn planned_result(
    input: &ResolveTextConflict,
    conflict: &TextConflict,
    current: &HeadV1,
) -> Result<(String, HeadV1, Option<String>), SyncError> {
    match &input.resolution {
        ResolveConflictKind::KeepCurrent => {
            let mut result = current.clone();
            if dohc_engine_domain::conflicts::keep_current_needs_write_effect(conflict)
                && let HeadV1::Present(head) = &mut result
            {
                head.latest_moment_id = input.write_moment_id.clone();
                head.updated_at_ms = input.now_ms;
            }
            Ok((
                conflict.current.path.clone(),
                result,
                conflict
                    .current
                    .snapshot
                    .as_ref()
                    .map(|head| head.text.clone()),
            ))
        }
        ResolveConflictKind::ApplyIncoming => {
            let side = &conflict.incoming;
            let object_id = if let Some(object_id) =
                dohc_engine_domain::conflicts::revived_incoming_object_id(conflict)
            {
                object_id.to_owned()
            } else if side.path == conflict.current.path {
                current
                    .present()
                    .map_or_else(|| input.object_id.clone(), |head| head.object_id.clone())
            } else {
                input.object_id.clone()
            };
            if let Some(snapshot) = side.snapshot.as_ref() {
                let text = snapshot.text.clone();
                Ok((
                    side.path.clone(),
                    HeadV1::Present(PresentHeadV1 {
                        path_ref: 0,
                        object_id,
                        latest_moment_id: input.write_moment_id.clone(),
                        content_kind: HeadContentKindV1::Text,
                        blob_sha256: snapshot.blob_sha256.clone(),
                        byte_length: i64::try_from(text.len()).map_err(|_| {
                            SyncError::InputTooLarge {
                                constraint: "MAX_WIRE_INTEGER",
                                limit_bytes: usize::try_from(MAX_WIRE_INTEGER)
                                    .unwrap_or(usize::MAX),
                                observed_bytes: text.len(),
                            }
                        })?,
                        updated_at_ms: input.now_ms,
                    }),
                    Some(text),
                ))
            } else if let Some(binary_sha256) = side.binary_sha256.as_ref() {
                Ok((
                    side.path.clone(),
                    HeadV1::Present(PresentHeadV1 {
                        path_ref: 0,
                        object_id,
                        latest_moment_id: input.write_moment_id.clone(),
                        content_kind: HeadContentKindV1::Binary,
                        blob_sha256: binary_sha256.clone(),
                        byte_length: side.binary_byte_length.ok_or_else(|| {
                            corrupt_local("binary conflict result is missing its byte length")
                        })?,
                        updated_at_ms: input.now_ms,
                    }),
                    None,
                ))
            } else {
                Ok((side.path.clone(), HeadV1::Absent { path_ref: 0 }, None))
            }
        }
        ResolveConflictKind::ApplyMerged { text } => {
            let object_id = current
                .present()
                .map_or_else(|| input.object_id.clone(), |head| head.object_id.clone());
            Ok((
                conflict.current.path.clone(),
                HeadV1::Present(PresentHeadV1 {
                    path_ref: 0,
                    object_id,
                    latest_moment_id: input.write_moment_id.clone(),
                    content_kind: HeadContentKindV1::Text,
                    blob_sha256: dohc_engine_storage::hex_sha256(text.as_bytes()),
                    byte_length: i64::try_from(text.len()).map_err(|_| {
                        SyncError::InputTooLarge {
                            constraint: "MAX_WIRE_INTEGER",
                            limit_bytes: usize::try_from(MAX_WIRE_INTEGER).unwrap_or(usize::MAX),
                            observed_bytes: text.len(),
                        }
                    })?,
                    updated_at_ms: input.now_ms,
                }),
                Some(text.clone()),
            ))
        }
    }
}

fn planned_effects(
    input: &ResolveTextConflict,
    current: &HeadV1,
    result: &HeadV1,
) -> Vec<EffectV1> {
    expected_effect_kinds(current, result)
        .iter()
        .map(|kind| EffectV1 {
            kind: *kind,
            moment_id: match kind {
                EffectKindV1::Delete => input.delete_moment_id.clone(),
                EffectKindV1::Write => input.write_moment_id.clone(),
            },
            payload_sha256: "0".repeat(64),
        })
        .collect()
}

fn expected_effect_kinds(current: &HeadV1, result: &HeadV1) -> &'static [EffectKindV1] {
    if current == result {
        &[]
    } else if current.present().is_some() && result.present().is_none() {
        &[EffectKindV1::Delete]
    } else if current.present().is_some()
        && result.present().is_some()
        && current.path_ref() != result.path_ref()
    {
        &[EffectKindV1::Delete, EffectKindV1::Write]
    } else if result.present().is_some() {
        &[EffectKindV1::Write]
    } else {
        &[]
    }
}

fn prepare_local_lineage_in_tx(
    tx: &Transaction<'_>,
    conflict: &TextConflict,
    payload: &ConflictResolveV1,
    result_text: Option<&str>,
    reviewed: Option<ReviewedSuccessor>,
) -> Result<LocalLineagePlan, SyncError> {
    let Some(current) = payload.current.present() else {
        return prepare_retired_incoming_lineage_in_tx(tx, payload, result_text);
    };
    let key = DocKey::new(
        &payload.workspace_id,
        &payload.target_version_id,
        &current.object_id,
    )
    .map_err(|_| SyncError::InvalidInput {
        reason: "conflict.resolve Y.Doc coordinates are invalid",
    })?;
    if live_document_bound(tx, &key)? {
        return Err(SyncError::LiveDocumentBindingActive);
    }
    let Some(marker) =
        dohc_engine_collab::read_marker_in(tx, &key).map_err(map_local_collab_error)?
    else {
        return Ok(LocalLineagePlan::None);
    };
    if crate::ydoc_apply::note_queued_in(tx, &key)? {
        return Err(SyncError::RetryableState {
            reason: "ydoc-deferred-updates-pending",
        });
    }
    let doc = dohc_engine_collab::load_doc_in(tx, &key).map_err(map_local_collab_error)?;
    if doc.has_pending_dependencies() {
        return Err(SyncError::RetryableState {
            reason: "ydoc-incomplete-lineage",
        });
    }
    if marker
        .path
        .as_deref()
        .is_some_and(|path| path != conflict.current.path)
    {
        return Err(SyncError::RetryableState {
            reason: "ydoc-lineage-path-changed",
        });
    }

    let result_is_same_text_object = payload.result.present().is_some_and(|result| {
        result.content_kind == HeadContentKindV1::Text && result.object_id == current.object_id
    });
    match marker.lineage_claim_status {
        LineageClaimStatus::Unclaimed if result_is_same_text_object => {
            Ok(LocalLineagePlan::UnclaimedText {
                key,
                path: payload.paths[payload.result.path_ref()].clone(),
                text: result_text
                    .ok_or_else(|| corrupt_local("text conflict result has no canonical body"))?
                    .to_owned(),
            })
        }
        LineageClaimStatus::Unclaimed => {
            let moved_text = payload.result.present().is_some_and(|result| {
                result.content_kind == HeadContentKindV1::Text
                    && result.path_ref != current.path_ref
            });
            if (marker.head_update_seq > 0 || marker.head_snapshot_seq > 0) && !moved_text {
                return Err(SyncError::RetryableState {
                    reason: "ydoc-unsettled-local-lineage",
                });
            }
            Ok(LocalLineagePlan::UnclaimedRetire { key })
        }
        LineageClaimStatus::Exact => {
            let local_claim_id = marker
                .lineage_claim_id
                .clone()
                .ok_or_else(|| corrupt_local("exact Y.Doc lineage is missing its claim ID"))?;
            let reviewed = match reviewed.filter(|_| result_is_same_text_object) {
                None => answered_with_the_same_text(tx, &key, &local_claim_id, &payload.result)?,
                reviewed => reviewed,
            };
            let predecessor = reviewed.as_ref().map_or(&doc, |reviewed| &reviewed.doc);
            let predecessor_delete_set_sha256 =
                dohc_engine_storage::hex_sha256(&predecessor.encode_delete_set());
            let predecessor_state_vector_sha256 =
                dohc_engine_storage::hex_sha256(&predecessor.encode_state_vector());
            let schema_version = doc
                .note_schema_version()
                .max(predecessor.note_schema_version());
            let (predecessor_claim_id, content_kind, reviewed_local_predecessor) = match reviewed {
                Some(reviewed) => (
                    reviewed.claim,
                    reviewed.content_kind,
                    Some((
                        local_claim_id,
                        dohc_engine_storage::hex_sha256(&doc.encode_state_vector()),
                    )),
                ),
                None => (local_claim_id, marker.content_kind, None),
            };
            if result_is_same_text_object {
                if current.content_kind != HeadContentKindV1::Text {
                    return Err(corrupt_local(
                        "text successor is attached to a non-text artifact head",
                    ));
                }
                let result = payload
                    .result
                    .present()
                    .ok_or_else(|| corrupt_local("text successor has no result head"))?;
                let identity = SuccessorIdentity::derive_with_schema_version(
                    SuccessorIdentityInput {
                        key: &key,
                        predecessor_claim_id: &predecessor_claim_id,
                        predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
                        artifact_op_kind: "conflict.resolve",
                        artifact_id: &payload.conflict_id,
                        artifact_preimage_sha256: &current.blob_sha256,
                        content_kind,
                        result_sha256: &result.blob_sha256,
                    },
                    schema_version,
                );
                let successor = fresh_successor_base(
                    &identity,
                    result_text
                        .ok_or_else(|| corrupt_local("text successor has no canonical body"))?,
                )
                .map_err(map_local_collab_error)?;
                install_scene_successor_assets(
                    tx,
                    &key,
                    &successor,
                    result_text,
                    payload.effect_context.recorded_at_ms,
                )?;
                validate_scene_successor_with_store(tx, &key, &successor, result_text)?;
                Ok(LocalLineagePlan::ExactSuccessor {
                    key,
                    predecessor_claim_id,
                    predecessor_state_vector_sha256,
                    predecessor_delete_set_sha256,
                    path: payload.paths[result.path_ref].clone(),
                    successor: Box::new(successor),
                    reviewed_local_predecessor,
                })
            } else {
                Ok(LocalLineagePlan::ExactArchive {
                    key,
                    predecessor_claim_id,
                    predecessor_state_vector_sha256,
                    predecessor_delete_set_sha256,
                    artifact_preimage_sha256: current.blob_sha256.clone(),
                    last_surfaced_projection_sha256: (current.content_kind
                        == HeadContentKindV1::Text)
                        .then(|| current.blob_sha256.clone()),
                })
            }
        }
    }
}

fn live_document_bound(conn: &rusqlite::Connection, key: &DocKey) -> Result<bool, SyncError> {
    conn.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM ydoc_owner_bindings WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3)
         OR EXISTS(SELECT 1 FROM {} WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3)
         OR EXISTS(SELECT 1 FROM live_device_application_bindings WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3)",
            dohc_engine_collab::live_update_application::owner_activations::CURRENT_ACTIVATIONS),
        params![key.workspace_id, key.version_id, key.object_id], |row| row.get(0),
    ).map_err(SyncError::corrupt)
}

/// Keeping the other machine's copy after this machine deleted the note takes
/// up the lineage the other machine still edits, once its updates wait here
/// for a lineage this machine retired.
fn prepare_retired_incoming_lineage_in_tx(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    result_text: Option<&str>,
) -> Result<LocalLineagePlan, SyncError> {
    let Some(result) = payload.result.present().filter(|result| {
        result.content_kind == HeadContentKindV1::Text
            && payload
                .incoming
                .present()
                .is_some_and(|incoming| incoming.object_id == result.object_id)
    }) else {
        return Ok(LocalLineagePlan::None);
    };
    let key = DocKey::new(
        &payload.workspace_id,
        &payload.target_version_id,
        &result.object_id,
    )
    .map_err(|_| SyncError::InvalidInput {
        reason: "conflict.resolve Y.Doc coordinates are invalid",
    })?;
    if live_document_bound(tx, &key)? {
        return Err(SyncError::LiveDocumentBindingActive);
    }
    let retired: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates \
               WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3) \
             OR EXISTS(SELECT 1 FROM replication_log WHERE workspace_id=?1 \
               AND op_kind='ydoc.update' AND apply_disposition='applied' \
               AND json_extract(payload_json,'$.versionId')=?2 \
               AND json_extract(payload_json,'$.objectId')=?3)",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if !retired
        || dohc_engine_collab::read_marker_in(tx, &key)
            .map_err(map_local_collab_error)?
            .is_some()
    {
        return Ok(LocalLineagePlan::None);
    }
    Ok(LocalLineagePlan::RetiredIncoming {
        key,
        path: payload.paths[result.path_ref].clone(),
        text: result_text
            .ok_or_else(|| corrupt_local("kept text has no canonical body"))?
            .to_owned(),
    })
}

struct ReviewedSuccessor {
    claim: String,
    content_kind: ContentKind,
    doc: dohc_engine_collab::Ydoc,
}

/// The note the other machine's answer to this question installed there.
struct ArchivedSuccessor {
    claim: String,
    content_kind: ContentKind,
    /// The note as it is there now. Its claim is the note as it was answered.
    full_state: String,
    /// The answer may have kept the note under its other name.
    keeps_incoming_name: bool,
}

fn archived_successor(
    conn: &Connection,
    conflict: &TextConflict,
) -> Result<Option<ArchivedSuccessor>, SyncError> {
    let object_id = match (
        conflict.current.snapshot.as_ref(),
        conflict.incoming.snapshot.as_ref(),
    ) {
        (Some(current), Some(incoming)) if current.object_id == incoming.object_id => {
            &current.object_id
        }
        _ => return Ok(None),
    };
    let key = DocKey::new(
        &conflict.workspace_id,
        &conflict.target_version_id,
        object_id,
    )
    .map_err(|_| SyncError::InvalidInput {
        reason: "conflict.resolve Y.Doc coordinates are invalid",
    })?;
    let Some(marker) =
        dohc_engine_collab::read_marker_in(conn, &key).map_err(map_local_collab_error)?
    else {
        return Ok(None);
    };
    let Some(local_claim_id) = marker.lineage_claim_id.filter(|_| {
        marker.lineage_claim_status == LineageClaimStatus::Exact
            && marker
                .path
                .as_deref()
                .is_none_or(|path| path == conflict.current.path)
    }) else {
        return Ok(None);
    };
    let Some((claim, kind, full_state, path)) = conn
        .query_row(
            "SELECT lineage_claim_id,content_kind,full_state_blob_sha256,path \
             FROM ydoc_inactive_lineages \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
               AND open_conflict_id=?4 AND parent_claim_id=?5 \
               AND disposition='conflicting-successor' AND content_kind<>'scene' \
             ORDER BY rowid DESC LIMIT 1",
            params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                conflict.conflict_id,
                local_claim_id
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            },
        )
        .optional()
        .map_err(SyncError::corrupt)?
    else {
        return Ok(None);
    };
    Ok(Some(ArchivedSuccessor {
        claim,
        content_kind: ContentKind::parse(&kind).map_err(map_local_collab_error)?,
        full_state,
        keeps_incoming_name: path.is_none_or(|path| path == conflict.incoming.path),
    }))
}

/// The most text a question may show when some of it is nowhere on this
/// computer but in a live note. A listing past its frame leaves text out for the
/// caller to read by its hash, and nothing holds that text under a hash yet.
/// A control character takes six bytes in the listing.
const UNSAVED_REVIEW_TEXT_BYTES: usize = 1024 * 1024;

/// The other machine's note where it typed on after its answer.
pub(crate) struct TypedOn {
    pub(crate) state: String,
    pub(crate) text: String,
    doc: dohc_engine_collab::Ydoc,
}

/// What the other machine typed after its answer, when a question can show it.
/// Otherwise the question shows the answer, and so does what a person keeps.
pub(crate) fn newest_incoming_text(
    conn: &Connection,
    conflict: &TextConflict,
) -> Result<Option<TypedOn>, SyncError> {
    let Some(archived) = archived_successor(conn, conflict)?
        .filter(|archived| archived.full_state != archived.claim && archived.keeps_incoming_name)
    else {
        return Ok(None);
    };
    let Some(doc) = readable_doc(conn, &archived.full_state)? else {
        return Ok(None);
    };
    let Some(text) = readable(incoming_text(&doc, archived.content_kind, conflict))? else {
        return Ok(None);
    };
    let others: usize = [&conflict.base, &conflict.current]
        .iter()
        .filter_map(|side| side.snapshot.as_ref())
        .map(|snapshot| snapshot.text.len())
        .sum();
    Ok(
        (others + text.len() <= UNSAVED_REVIEW_TEXT_BYTES).then_some(TypedOn {
            state: archived.full_state,
            text,
            doc,
        }),
    )
}

/// None for a note that is too large or too deep to read. A question about it
/// can still be shown and answered.
fn readable<T>(read: Result<T, SyncError>) -> Result<Option<T>, SyncError> {
    match read {
        Err(SyncError::InvalidInput { .. } | SyncError::BlobTooLarge { .. }) => Ok(None),
        read => read.map(Some),
    }
}

fn readable_doc(
    conn: &Connection,
    sha: &str,
) -> Result<Option<dohc_engine_collab::Ydoc>, SyncError> {
    Ok(readable(reviewed_doc(conn, sha))?.filter(|doc| !doc.has_pending_dependencies()))
}

fn incoming_text(
    doc: &dohc_engine_collab::Ydoc,
    content_kind: ContentKind,
    conflict: &TextConflict,
) -> Result<String, SyncError> {
    let stored = conflict
        .incoming
        .snapshot
        .as_ref()
        .map(|snapshot| snapshot.text.clone());
    let projection = doc
        .project(content_kind)
        .map_err(map_successor_collab_error)?;
    let settled = doc.settled_markdown(projection, || Ok::<_, SyncError>(stored), None)?;
    Ok(settled.content)
}

fn reviewed_successor(
    tx: &Transaction<'_>,
    input: &ResolveTextConflict,
    conflict: &mut TextConflict,
    reviewed: bool,
) -> Result<Option<ReviewedSuccessor>, SyncError> {
    let Some(archived) = archived_successor(tx, conflict)? else {
        return Ok(None);
    };
    // The archived note may be the one kept under the other name.
    let two_names = conflict.current.path != conflict.incoming.path;
    let shows_its_text = archived.keeps_incoming_name
        && (reviewed || matches!(input.resolution, ResolveConflictKind::ApplyIncoming));
    let typed_on = if shows_its_text {
        newest_incoming_text(tx, conflict)?.map(|TypedOn { text, doc, .. }| (doc, Some(text)))
    } else if two_names || reviewed {
        readable_doc(tx, &archived.full_state)?.map(|doc| (doc, None))
    } else {
        None
    };
    if let Some((_, Some(text))) = &typed_on
        && let Some(incoming) = conflict.incoming.snapshot.as_mut()
    {
        incoming.blob_sha256 = dohc_engine_storage::hex_sha256(text.as_bytes());
        incoming.text.clone_from(text);
        // The answer names this text, also when it keeps the other side.
        text::insert(tx, &incoming.blob_sha256, text.len() as i64, text, true)
            .map_err(SyncError::persist)?;
        tx.execute(
            "UPDATE conflicts SET incoming_blob_sha256=?3 WHERE workspace_id=?1 AND conflict_id=?2",
            params![
                conflict.workspace_id,
                conflict.conflict_id,
                incoming.blob_sha256
            ],
        )
        .map_err(SyncError::persist)?;
    }
    let doc = match typed_on {
        Some((doc, _)) => doc,
        None => reviewed_doc(tx, &archived.claim)?,
    };
    Ok(Some(ReviewedSuccessor {
        doc,
        claim: archived.claim,
        content_kind: archived.content_kind,
    }))
}

/// The other machine's note when its answer to another question about this file
/// kept the text this answer keeps. Continuing it leaves one history.
fn answered_with_the_same_text(
    tx: &Transaction<'_>,
    key: &DocKey,
    local_claim_id: &str,
    result: &HeadV1,
) -> Result<Option<ReviewedSuccessor>, SyncError> {
    let Some(result) = result.present() else {
        return Ok(None);
    };
    let archived: Option<(String, String)> = tx
        .query_row(
            "SELECT lineage_claim_id,content_kind FROM ydoc_inactive_lineages \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND parent_claim_id=?4 \
               AND disposition='conflicting-successor' AND content_kind<>'scene' \
               AND full_state_blob_sha256=lineage_claim_id \
               AND last_surfaced_projection_sha256=?5 \
             ORDER BY rowid DESC LIMIT 1",
            params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                local_claim_id,
                result.blob_sha256
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    archived
        .map(|(claim, kind)| {
            Ok(ReviewedSuccessor {
                doc: reviewed_doc(tx, &claim)?,
                claim,
                content_kind: ContentKind::parse(&kind).map_err(map_local_collab_error)?,
            })
        })
        .transpose()
}

fn reviewed_doc(conn: &Connection, sha: &str) -> Result<dohc_engine_collab::Ydoc, SyncError> {
    let bytes = dohc_engine_storage::get_binary_blob(conn, sha)
        .map_err(SyncError::Storage)?
        .ok_or_else(|| corrupt_local("reviewed successor state is missing"))?;
    IncomingBase::new(&bytes)
        .into_doc()
        .map_err(map_successor_collab_error)
}

fn lineage_transition(plan: &LocalLineagePlan) -> Result<Option<LineageTransitionV1>, SyncError> {
    Ok(match plan {
        LocalLineagePlan::ExactSuccessor {
            predecessor_claim_id,
            predecessor_state_vector_sha256,
            predecessor_delete_set_sha256,
            successor,
            ..
        } => Some(LineageTransitionV1 {
            predecessor_claim_id: predecessor_claim_id.clone(),
            predecessor_state_vector_sha256: predecessor_state_vector_sha256.clone(),
            predecessor_delete_set_sha256: predecessor_delete_set_sha256.clone(),
            artifact_preimage_sha256: successor.artifact_preimage_sha256.clone(),
            successor: Some(SuccessorV1 {
                lineage_claim_id: successor.lineage_claim_id.clone(),
                epoch_tag: successor.epoch_tag.clone(),
                content_kind: match successor.content_kind {
                    ContentKind::Plaintext => SuccessorContentKindV1::Plaintext,
                    ContentKind::Richdoc => SuccessorContentKindV1::Richdoc,
                    ContentKind::Scene => SuccessorContentKindV1::Scene,
                },
                result_sha256: successor.result_sha256.clone(),
                update_blob_sha256: successor.lineage_claim_id.clone(),
                state_vector_blob_sha256: dohc_engine_storage::hex_sha256(&successor.state_vector),
            }),
        }),
        LocalLineagePlan::ExactArchive {
            predecessor_claim_id,
            predecessor_state_vector_sha256,
            predecessor_delete_set_sha256,
            artifact_preimage_sha256,
            ..
        } => Some(LineageTransitionV1 {
            predecessor_claim_id: predecessor_claim_id.clone(),
            predecessor_state_vector_sha256: predecessor_state_vector_sha256.clone(),
            predecessor_delete_set_sha256: predecessor_delete_set_sha256.clone(),
            artifact_preimage_sha256: artifact_preimage_sha256.clone(),
            successor: None,
        }),
        _ => None,
    })
}

fn verify_local_result_in_tx(
    tx: &Transaction<'_>,
    expected: &ConflictResolveV1,
    result: &ResolveTextConflictResult,
) -> Result<(), SyncError> {
    let expected_choice = match expected.chosen_from {
        ResolveChoiceV1::Current => ConflictChoice::Current,
        ResolveChoiceV1::Incoming => ConflictChoice::Incoming,
        ResolveChoiceV1::Merged => ConflictChoice::Merged,
    };
    let expected_resolution = match expected.resolution {
        ResolutionV1::KeptCurrent => ConflictResolution::KeptCurrent,
        ResolutionV1::AppliedIncoming => ConflictResolution::AppliedIncoming,
        ResolutionV1::AppliedMerged => ConflictResolution::AppliedMerged,
    };
    if result.conflict.chosen_from != expected_choice
        || result.conflict.resolution != Some(expected_resolution)
        || result.conflict.status != ConflictStatus::Resolved
        || result.conflict.workspace_id != expected.workspace_id
        || result.conflict.conflict_id != expected.conflict_id
        || result.conflict.target_version_id != expected.target_version_id
        || result.conflict.source_version_id != expected.source_version_id
        || result.conflict.updated_at_ms != expected.effect_context.recorded_at_ms
    {
        return Err(corrupt_local(
            "conflict.resolve domain outcome does not match its preflight",
        ));
    }
    let actual_effects = result
        .delete
        .iter()
        .map(|delete| (EffectKindV1::Delete, delete.moment.moment_id.as_str()))
        .chain(
            result
                .write
                .iter()
                .map(|write| (EffectKindV1::Write, write.moment.moment_id.as_str())),
        )
        .chain(
            result
                .binary_write
                .iter()
                .map(|write| (EffectKindV1::Write, write.moment_id.as_str())),
        )
        .collect::<Vec<_>>();
    if actual_effects.len() != expected.effects.len()
        || actual_effects
            .iter()
            .zip(&expected.effects)
            .any(|((kind, moment_id), effect)| {
                *kind != effect.kind || *moment_id != effect.moment_id
            })
    {
        return Err(corrupt_local(
            "conflict.resolve domain effects do not match their preflight",
        ));
    }
    for (effect_index, effect) in expected.effects.iter().enumerate() {
        let (actual, _) = crate::outbound::moment_append_payload_in_tx(
            tx,
            &expected.workspace_id,
            &effect.moment_id,
        )?;
        let actual = tag_effect_shadow(actual, &expected.conflict_id, effect_index)?;
        let shadow = match effect.kind {
            EffectKindV1::Delete => delete_shadow(expected, effect, effect_index)?,
            EffectKindV1::Write => write_shadow(expected, effect, effect_index)?,
        };
        if actual != shadow {
            return Err(corrupt_local(
                "conflict.resolve durable effect does not match its preflight",
            ));
        }
    }

    let result_path = &expected.paths[expected.result.path_ref()];
    let live = select_snapshot_by_path_in_tx(
        tx,
        &expected.workspace_id,
        &expected.target_version_id,
        result_path,
    )
    .map_err(map_local_domain_error)?;
    let binary_updated_at_ms = live
        .binary_object_id
        .as_ref()
        .map(|object_id| {
            snapshot_updated_at_ms(
                tx,
                &expected.workspace_id,
                &expected.target_version_id,
                object_id,
            )
        })
        .transpose()?;
    let actual = head_from_conflict_side(&live, expected.result.path_ref(), binary_updated_at_ms)?;
    if actual != expected.result {
        return Err(corrupt_local(
            "conflict.resolve resulting head does not match its preflight",
        ));
    }
    if expected.current.path_ref() != expected.result.path_ref()
        && expected.current.present().is_some()
    {
        let old_path = &expected.paths[expected.current.path_ref()];
        if select_snapshot_by_path_in_tx(
            tx,
            &expected.workspace_id,
            &expected.target_version_id,
            old_path,
        )
        .map_err(map_local_domain_error)?
        .is_present()
        {
            return Err(corrupt_local(
                "conflict.resolve path change left the old head present",
            ));
        }
    }
    Ok(())
}

pub(crate) fn durable_effect_shadow_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
    conflict_id: &str,
    effect_index: usize,
) -> Result<Value, SyncError> {
    let (shadow, _) =
        crate::outbound::published_moment_append_payload_in_tx(tx, workspace_id, moment_id)?;
    tag_effect_shadow(shadow, conflict_id, effect_index)
}

fn tag_effect_shadow(
    mut shadow: Value,
    conflict_id: &str,
    effect_index: usize,
) -> Result<Value, SyncError> {
    shadow["beforeMetadata"] = Value::Null;
    let record = shadow
        .as_object_mut()
        .ok_or_else(|| corrupt_local("conflict.resolve durable effect is not a JSON object"))?;
    record.insert("conflictId".to_owned(), json!(conflict_id));
    record.insert("conflictEffectIndex".to_owned(), json!(effect_index));
    Ok(shadow)
}

fn object_created_at_ms(
    tx: &Transaction<'_>,
    workspace_id: &str,
    object_id: &str,
) -> Result<i64, SyncError> {
    optional_object_created_at_ms(tx, workspace_id, object_id)?
        .ok_or_else(|| corrupt_local("conflict.resolve head points at a missing file object"))
}

fn optional_object_created_at_ms(
    tx: &Transaction<'_>,
    workspace_id: &str,
    object_id: &str,
) -> Result<Option<i64>, SyncError> {
    tx.query_row(
        "SELECT created_at_ms FROM file_objects WHERE workspace_id=?1 AND object_id=?2",
        params![workspace_id, object_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

fn snapshot_updated_at_ms(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<i64, SyncError> {
    tx.query_row(
        "SELECT updated_at_ms FROM snapshots \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        params![workspace_id, version_id, object_id],
        |row| row.get(0),
    )
    .map_err(SyncError::corrupt)
}

fn local_author(author_json: Option<&str>) -> Result<Option<AgentAuthorV1>, SyncError> {
    let Some(author_json) = author_json else {
        return Ok(None);
    };
    let value: Value = serde_json::from_str(author_json).map_err(|_| SyncError::InvalidInput {
        reason: "conflict.resolve author is not valid JSON",
    })?;
    // A resolution declares one agent, stored as a list of one.
    let record = match value.as_array().map(Vec::as_slice) {
        Some([author]) => author.as_object(),
        _ => None,
    }
    .ok_or(SyncError::InvalidInput {
        reason: "conflict.resolve author must be a list of one object",
    })?;
    if record.keys().any(|field| {
        !matches!(
            field.as_str(),
            "kind" | "agentId" | "onBehalfOf" | "agentRunId"
        )
    }) {
        return Err(SyncError::InvalidInput {
            reason: "conflict.resolve author has unknown fields",
        });
    }
    if record.get("kind").and_then(Value::as_str) != Some("agent") {
        return Err(SyncError::InvalidInput {
            reason: "conflict.resolve author kind must be agent",
        });
    }
    let required = |field: &'static str| -> Result<String, SyncError> {
        record
            .get(field)
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
            .ok_or(SyncError::InvalidInput {
                reason: "conflict.resolve author field must be a non-empty string",
            })
    };
    let agent_run_id = match record.get("agentRunId") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_str()
                .filter(|value| !value.is_empty())
                .map(str::to_owned)
                .ok_or(SyncError::InvalidInput {
                    reason: "conflict.resolve agentRunId must be null or a non-empty string",
                })?,
        ),
    };
    let agent_id = required("agentId")?;
    refuse_personal_agent(&agent_id)?;
    Ok(Some(AgentAuthorV1 {
        agent_id,
        on_behalf_of: Some(required("onBehalfOf")?),
        agent_run_id,
    }))
}

fn local_replicated_moment_origin(origin: &str) -> Result<&str, SyncError> {
    match origin {
        "api" | "local-file" | "restore" | "sync" | "unknown" => Ok(origin),
        "capture" | "ydoc" => Ok("local-file"),
        _ => Err(SyncError::InvalidInput {
            reason: "conflict.resolve metadata origin is invalid",
        }),
    }
}

pub(crate) fn map_local_domain_error(error: dohc_engine_domain::DomainError) -> SyncError {
    match error {
        dohc_engine_domain::DomainError::Storage(storage) => SyncError::Storage(storage),
        other => SyncError::Storage(StorageError::corrupt_public(other)),
    }
}

fn map_local_collab_error(error: dohc_engine_collab::CollabError) -> SyncError {
    use dohc_engine_collab::CollabError;
    match error {
        CollabError::Storage(storage) => SyncError::Storage(storage),
        CollabError::LineageIncomplete { reason } => SyncError::RetryableState {
            reason: if reason.contains("deferred") {
                "ydoc-deferred-updates-pending"
            } else {
                "ydoc-incomplete-lineage"
            },
        },
        CollabError::LineagePredecessorMismatch { .. }
        | CollabError::LineageStateVectorMismatch { .. }
        | CollabError::NoMarker => SyncError::RetryableState {
            reason: "ydoc-lineage-changed",
        },
        CollabError::ProjectionTooLarge { actual, max } => SyncError::BlobTooLarge {
            constraint: "MAX_YDOC_PROJECTION_BYTES (conflict successor)",
            limit_bytes: max,
            observed_bytes: actual,
        },
        CollabError::UpdateTooLarge { actual, max } => SyncError::BlobTooLarge {
            constraint: "MAX_YDOC_UPDATE_BYTES (conflict successor)",
            limit_bytes: max,
            observed_bytes: actual,
        },
        CollabError::NewerBodyFormat => SyncError::InvalidInput {
            reason: crate::ydoc_apply::NEWER_BODY_FORMAT,
        },
        CollabError::MarkdownNotRepresentable
        | CollabError::MarkdownQuoteDepthExceeded
        | CollabError::SuccessorProjectionMismatch { .. }
        | CollabError::SuccessorResultMismatch { .. }
        | CollabError::InvalidSuccessorBase { .. }
        | CollabError::ProjectionTooComplex { .. } => SyncError::InvalidInput {
            reason: "ydoc-resolution-not-representable",
        },
        other => SyncError::Storage(StorageError::corrupt_public(other)),
    }
}

fn map_successor_collab_error(error: dohc_engine_collab::CollabError) -> SyncError {
    match error {
        dohc_engine_collab::CollabError::ReplayParityViolation { .. }
        | dohc_engine_collab::CollabError::MalformedUpdate { .. }
        | dohc_engine_collab::CollabError::OutsideFormatTwoRoots => SyncError::InvalidInput {
            reason: "ydoc-resolution-not-representable",
        },
        other => map_local_collab_error(other),
    }
}

fn corrupt_local(reason: &'static str) -> SyncError {
    SyncError::Storage(StorageError::corrupt_public(std::io::Error::other(reason)))
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use serde_json::{Value, json};

    use super::*;
    use dohc_engine_domain::{
        ConflictFileState, ConflictMetadata, ConflictStatus, DeleteTextFile, VersionedTextStore,
        WriteText,
    };
    use dohc_engine_storage::{EngineStore, NoFaults};
    use dohc_engine_testkit::ScratchDir;

    fn content_conflict_store(
        current_text: &str,
        incoming_text: &str,
        predecessor_update: Option<&[u8]>,
        content_kind: ContentKind,
    ) -> (ScratchDir, EngineStore, DocKey) {
        let path = if content_kind == ContentKind::Scene {
            "drawing.excalidraw"
        } else {
            "doc.md"
        };
        let (object_id, peer_object_id, conflict_id) = if content_kind == ContentKind::Scene {
            ("drawing-object", "peer-drawing-object", "scene-conflict")
        } else {
            (
                "document-object",
                "peer-document-object",
                "document-conflict",
            )
        };
        let scratch = ScratchDir::new().expect("scratch");
        let mut store = EngineStore::open(
            &dohc_engine_testkit::engine_db_path(&scratch).expect("db path"),
            1_000,
        )
        .expect("store");
        VersionedTextStore::new(&mut store)
            .ensure_main_version("ws", "main", 1_000, &NoFaults)
            .expect("workspace");
        let current = VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: object_id.to_owned(),
                    path: path.to_owned(),
                    text: current_text.to_owned(),
                    moment_id: "moment-current".to_owned(),
                    metadata_origin: "sync".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("current content");
        let key = DocKey::new("ws", "main", object_id).expect("content key");
        let imported_update = predecessor_update.is_none().then(|| {
            if content_kind == ContentKind::Scene {
                dohc_engine_collab::import_portable_scene(current_text)
                    .expect("import current content")
                    .initial_update
            } else {
                let doc = dohc_engine_collab::Ydoc::wire();
                doc.rewrite_content_to_markdown(content_kind, current_text)
                    .expect("import current text");
                doc.encode_full_state()
            }
        });
        let initial_update = predecessor_update
            .or(imported_update.as_deref())
            .expect("one predecessor source");
        dohc_engine_collab::claim_base(
            &mut store,
            &key,
            content_kind,
            initial_update,
            &NoFaults,
            11,
        )
        .expect("claim content base");
        let incoming = TextSnapshot {
            workspace_id: "ws".to_owned(),
            version_id: "peer".to_owned(),
            object_id: peer_object_id.to_owned(),
            path: path.to_owned(),
            text: incoming_text.to_owned(),
            blob_sha256: dohc_engine_storage::hex_sha256(incoming_text.as_bytes()),
            updated_at_ms: 12,
            latest_moment_id: "moment-incoming".to_owned(),
            metadata_origin: "sync".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
        };
        let conflict = TextConflict {
            conflict_id: conflict_id.to_owned(),
            workspace_id: "ws".to_owned(),
            path: path.to_owned(),
            target_version_id: "main".to_owned(),
            source_version_id: "peer".to_owned(),
            created_at_ms: 12,
            updated_at_ms: 12,
            status: ConflictStatus::Open,
            chosen_from: ConflictChoice::Current,
            resolution: None,
            metadata: ConflictMetadata::origin("sync"),
            base: ConflictFileState::text(path, None),
            current: ConflictFileState::text(path, Some(current.snapshot)),
            incoming: ConflictFileState::text(path, Some(incoming)),
        };
        store
            .write_with(&NoFaults, |tx| {
                insert_text_conflict_if_absent(tx, &conflict).map(|_| ())
            })
            .expect("open content conflict");
        (scratch, store, key)
    }

    fn sync_as_domain(error: SyncError) -> dohc_engine_domain::DomainError {
        match error {
            SyncError::Storage(storage) => dohc_engine_domain::DomainError::Storage(storage),
            SyncError::InvalidInput { reason } => {
                dohc_engine_domain::DomainError::InvalidInput { reason }
            }
            other => dohc_engine_domain::DomainError::Storage(StorageError::corrupt_public(other)),
        }
    }

    fn resolve_content_conflict(
        store: &mut EngineStore,
        conflict_id: &str,
        object_id: &str,
        ordinal: i64,
    ) -> BuiltConflictResolveV1 {
        resolve_content_conflict_with_author(store, conflict_id, object_id, ordinal, None)
    }

    fn resolve_content_conflict_with_author(
        store: &mut EngineStore,
        conflict_id: &str,
        object_id: &str,
        ordinal: i64,
        author_json: Option<String>,
    ) -> BuiltConflictResolveV1 {
        try_resolve_content_conflict(store, conflict_id, object_id, ordinal, author_json)
            .expect("resolve content conflict")
    }

    fn try_resolve_content_conflict(
        store: &mut EngineStore,
        conflict_id: &str,
        object_id: &str,
        ordinal: i64,
        author_json: Option<String>,
    ) -> Result<BuiltConflictResolveV1, dohc_engine_domain::DomainError> {
        let input = ResolveTextConflict {
            workspace_id: "ws".to_owned(),
            conflict_id: conflict_id.to_owned(),
            resolution: ResolveConflictKind::ApplyIncoming,
            object_id: object_id.to_owned(),
            write_moment_id: format!("moment-resolved-{ordinal}"),
            delete_moment_id: format!("moment-delete-unused-{ordinal}"),
            metadata_origin: "sync".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json,
            now_ms: ordinal,
            request_id: Some(format!("resolve-content-{ordinal}")),
            conflict_answer_budget_bytes: usize::MAX,
        };
        let prepare_input = input.clone();
        let built = RefCell::new(None);
        let result = VersionedTextStore::new(store).resolve_text_conflict_with(
            &input,
            &NoFaults,
            |tx, conflict, _| {
                let prepared =
                    prepare_local_conflict_resolve_v1_in_tx(tx, &prepare_input, conflict, false)
                        .map_err(sync_as_domain)?;
                prepared
                    .ensure_no_live_ydoc_session(&crate::NoLiveLeases)
                    .map_err(sync_as_domain)?;
                Ok(prepared)
            },
            |tx, result, prepared| {
                *built.borrow_mut() = Some(prepared.built.clone());
                commit_local_conflict_resolve_v1_in_tx(tx, &prepared, result)
                    .map(drop)
                    .map_err(sync_as_domain)
            },
        )?;
        assert_eq!(result.conflict.status, ConflictStatus::Resolved);
        Ok(built.into_inner().expect("captured replicated carrier"))
    }

    fn compact_path_change() -> Value {
        let current_sha = dohc_engine_storage::hex_sha256(b"current text");
        let result_sha = dohc_engine_storage::hex_sha256(b"resolved text");
        let successor_sha = dohc_engine_storage::hex_sha256(b"successor ydoc state");
        let state_vector_sha = dohc_engine_storage::hex_sha256(b"successor state vector");
        let artifact_preimage_sha = current_sha.clone();
        let current = json!({
            "present": true,
            "pathRef": 0,
            "objectId": "object-a",
            "latestMomentId": "moment-current",
            "contentKind": "text",
            "blobSha256": current_sha,
            "byteLength": 12,
            "updatedAtMs": 10,
        });
        let incoming = json!({
            "present": true,
            "pathRef": 1,
            "objectId": "object-peer",
            "latestMomentId": "moment-incoming",
            "contentKind": "text",
            "blobSha256": result_sha,
            "byteLength": 13,
            "updatedAtMs": 11,
        });
        let result = json!({
            "present": true,
            "pathRef": 1,
            "objectId": "object-a",
            "latestMomentId": "moment-write",
            "contentKind": "text",
            "blobSha256": result_sha,
            "byteLength": 13,
            "updatedAtMs": 21,
        });
        json!({
            "formatVersion": 1,
            "workspaceId": "workspace-a",
            "conflictId": "conflict-1",
            "status": "resolved",
            "chosenFrom": "incoming",
            "resolution": "applied-incoming",
            "targetVersionId": "main",
            "sourceVersionId": "peer",
            "paths": ["docs/a.md", "docs/b.md"],
            "transition": {
                "current": current,
                "incoming": incoming,
                "result": result,
            },
            "effectContext": {
                "recordedAtMs": 21,
                "metadata": {
                    "origin": "sync",
                    "summary": null,
                    "correlationId": "resolve-request-1",
                },
                "author": {
                    "kind": "agent",
                    "agentId": "agent-1",
                    "onBehalfOf": "user-1",
                    "agentRunId": null,
                },
                "currentObjectCreatedAtMs": 1,
                "resultObjectCreatedAtMs": 1,
            },
            "effects": [
                {
                    "kind": "delete",
                    "momentId": "moment-delete",
                    "payloadSha256": "6565626bd98b1ba635e6261f86f333829436bcb19b8953632aedc23f93862da6",
                },
                {
                    "kind": "write",
                    "momentId": "moment-write",
                    "payloadSha256": "a640c8eb7e29218c60ae210ab4fc66a792ae1b89582cb019a0e2177139398e2b",
                },
            ],
            "lineageTransition": {
                "predecessorClaimId": "a".repeat(64),
                "predecessorStateVectorSha256": "b".repeat(64),
                "predecessorDeleteSetSha256": "c".repeat(64),
                "artifactPreimageSha256": artifact_preimage_sha,
                "successor": {
                    "lineageClaimId": successor_sha,
                    "epochTag": "e".repeat(64),
                    "contentKind": "plaintext",
                    "resultSha256": result_sha,
                    "updateBlobSha256": successor_sha,
                    "stateVectorBlobSha256": state_vector_sha,
                },
            },
        })
    }

    /// Only the relay writes a personal agent's moments, so a resolution this
    /// engine imports or records that names one is refused. The relay logged
    /// such resolutions before it refused them, so a pull still validates one
    /// and collects its blobs.
    #[test]
    fn a_resolution_cannot_name_a_personal_agent() {
        let personal = format!("p-{}", "a".repeat(26));
        for (agent_id, refused) in [("agent-1", false), (personal.as_str(), true)] {
            let (_scratch, mut store, built) = text_keep_receiver_fixture();
            let mut payload = built.validated.payload;
            payload.effect_context.author = Some(AgentAuthorV1 {
                agent_id: agent_id.to_owned(),
                on_behalf_of: Some("user-1".to_owned()),
                agent_run_id: None,
            });
            let built = build_conflict_resolve_v1(payload).unwrap();
            let mut envelope = imported_envelope(0, "conflict.resolve", built.value.clone());
            envelope.recorded_at_ms = built.validated.payload.effect_context.recorded_at_ms;
            let context = ConflictResolveEnvelopeContext {
                workspace_id: &envelope.workspace_id,
                recorded_at_ms: envelope.recorded_at_ms,
            };
            assert!(validate_conflict_resolve_v1(&envelope.payload, context).is_ok());
            let refs = crate::relay::collect_blob_refs(std::slice::from_ref(&envelope)).unwrap();
            assert!(!refs.is_empty());
            let outcome = crate::apply_replication_envelope(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &envelope,
                &NoFaults,
                &crate::NoLiveLeases,
            )
            .unwrap();
            if refused {
                assert!(
                    matches!(
                        &outcome.primary,
                        crate::ApplyDisposition::Refused(crate::ReplicationRefusal {
                            reason: crate::RefusalReason::InvalidInput { reason },
                            ..
                        }) if reason == "conflict.resolve author cannot be a personal agent"
                    ),
                    "{outcome:?}"
                );
                assert_ne!(text_keep_open_rows(&store), 0);
            } else {
                assert!(
                    matches!(outcome.primary, crate::ApplyDisposition::Applied(_)),
                    "{outcome:?}"
                );
                assert_eq!(text_keep_open_rows(&store), 0);
            }
        }
        let local = |agent_id: &str| {
            json!([{"kind": "agent", "agentId": agent_id, "onBehalfOf": "user-1"}]).to_string()
        };
        assert!(local_author(Some(&local("agent-1"))).is_ok());
        assert!(matches!(
            local_author(Some(&local(&personal))),
            Err(SyncError::InvalidInput {
                reason: "conflict.resolve author cannot be a personal agent"
            })
        ));
    }

    fn receiver_fixture() -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        receiver_fixture_with_role(false)
    }

    fn receiver_fixture_with_role(
        passive: bool,
    ) -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        receiver_fixture_of(passive, ContentKind::Plaintext)
    }

    fn receiver_fixture_of(
        passive: bool,
        kind: ContentKind,
    ) -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        receiver_fixture_shaped(passive, kind, |successor| successor)
    }

    fn receiver_fixture_shaped(
        passive: bool,
        kind: ContentKind,
        shape: impl FnOnce(SuccessorBase) -> SuccessorBase,
    ) -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        receiver_fixture_in_format(passive, kind, 1, shape)
    }

    fn receiver_fixture_in_format(
        passive: bool,
        kind: ContentKind,
        schema_version: u8,
        shape: impl FnOnce(SuccessorBase) -> SuccessorBase,
    ) -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        let scratch = ScratchDir::new().expect("scratch");
        let path = dohc_engine_testkit::engine_db_path(&scratch).expect("db path");
        let mut store = if passive {
            EngineStore::open_passive(&path, 1_000, None, None)
        } else {
            EngineStore::open(&path, 1_000)
        }
        .expect("store");
        VersionedTextStore::new(&mut store)
            .ensure_main_version("ws", "main", 1_000, &NoFaults)
            .expect("workspace");
        VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "object-a".to_owned(),
                    path: "doc.md".to_owned(),
                    text: "current text".to_owned(),
                    moment_id: "moment-current".to_owned(),
                    metadata_origin: "sync".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("current head");
        let key = DocKey::new("ws", "main", "object-a").expect("key");
        let predecessor = dohc_engine_collab::Ydoc::wire();
        if kind == ContentKind::Richdoc {
            predecessor
                .rewrite_content_to_markdown(kind, "current text")
                .expect("richdoc predecessor");
        } else {
            predecessor.plaintext_insert(0, "current text");
        }
        dohc_engine_collab::claim_base(
            &mut store,
            &key,
            kind,
            &predecessor.encode_full_state(),
            &NoFaults,
            11,
        )
        .expect("claim predecessor");
        let marker = dohc_engine_collab::read_marker(&store, &key)
            .expect("marker")
            .expect("claimed marker");
        let predecessor_claim_id = marker.lineage_claim_id.expect("claim id");
        let predecessor_state_vector_sha256 =
            dohc_engine_storage::hex_sha256(&predecessor.encode_state_vector());
        let current_sha = dohc_engine_storage::hex_sha256(b"current text");
        let result_sha = dohc_engine_storage::hex_sha256(b"resolved text");
        let identity = SuccessorIdentity::derive_with_schema_version(
            SuccessorIdentityInput {
                key: &key,
                predecessor_claim_id: &predecessor_claim_id,
                predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
                artifact_op_kind: "conflict.resolve",
                artifact_id: "conflict-1",
                artifact_preimage_sha256: &current_sha,
                content_kind: kind,
                result_sha256: &result_sha,
            },
            schema_version,
        );
        let successor = fresh_successor_base(&identity, "resolved text").expect("successor");
        let successor = shape(successor);
        let update_blob_sha256 = store
            .put_binary_blob(&successor.update)
            .expect("successor update");
        let state_vector_blob_sha256 = store
            .put_binary_blob(&successor.state_vector)
            .expect("successor vector");
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                    params![result_sha, "resolved text".len() as i64, "resolved text"],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .expect("result blob");
        let current = HeadV1::Present(PresentHeadV1 {
            path_ref: 0,
            object_id: "object-a".to_owned(),
            latest_moment_id: "moment-current".to_owned(),
            content_kind: HeadContentKindV1::Text,
            blob_sha256: current_sha.clone(),
            byte_length: 12,
            updated_at_ms: 10,
        });
        let result = HeadV1::Present(PresentHeadV1 {
            path_ref: 0,
            object_id: "object-a".to_owned(),
            latest_moment_id: "moment-result".to_owned(),
            content_kind: HeadContentKindV1::Text,
            blob_sha256: result_sha.clone(),
            byte_length: 13,
            updated_at_ms: 21,
        });
        let built = build_conflict_resolve_v1(ConflictResolveV1 {
            workspace_id: "ws".to_owned(),
            conflict_id: "conflict-1".to_owned(),
            chosen_from: ResolveChoiceV1::Incoming,
            resolution: ResolutionV1::AppliedIncoming,
            target_version_id: "main".to_owned(),
            source_version_id: "peer".to_owned(),
            paths: vec!["doc.md".to_owned()],
            current,
            incoming: result.clone(),
            result,
            effect_context: EffectContextV1 {
                recorded_at_ms: 21,
                metadata: MetadataV1 {
                    origin: "sync".to_owned(),
                    summary: None,
                    correlation_id: None,
                },
                author: None,
                current_object_created_at_ms: Some(10),
                result_object_created_at_ms: Some(10),
            },
            effects: vec![EffectV1 {
                kind: EffectKindV1::Write,
                moment_id: "moment-result".to_owned(),
                payload_sha256: String::new(),
            }],
            exported_before: None,
            lineage_transition: Some(LineageTransitionV1 {
                predecessor_claim_id,
                predecessor_state_vector_sha256,
                predecessor_delete_set_sha256: dohc_engine_storage::hex_sha256(
                    &predecessor.encode_delete_set(),
                ),
                artifact_preimage_sha256: current_sha,
                successor: Some(SuccessorV1 {
                    lineage_claim_id: successor.lineage_claim_id.clone(),
                    epoch_tag: successor.epoch_tag.clone(),
                    content_kind: if kind == ContentKind::Richdoc {
                        SuccessorContentKindV1::Richdoc
                    } else {
                        SuccessorContentKindV1::Plaintext
                    },
                    result_sha256: result_sha,
                    update_blob_sha256,
                    state_vector_blob_sha256,
                }),
            }),
        })
        .expect("carrier");
        (scratch, store, key, built)
    }

    fn text_keep_receiver_fixture() -> (ScratchDir, EngineStore, BuiltConflictResolveV1) {
        text_keep_receiver_fixture_with_role(false)
    }

    fn text_keep_receiver_fixture_with_role(
        passive: bool,
    ) -> (ScratchDir, EngineStore, BuiltConflictResolveV1) {
        let (scratch, mut store, _, built) = receiver_fixture_with_role(passive);
        let mut payload = built.validated.payload;
        payload.lineage_transition = None;
        payload.chosen_from = ResolveChoiceV1::Current;
        payload.resolution = ResolutionV1::KeptCurrent;
        payload.incoming = payload.current.clone();
        payload.current = payload.result.clone();
        if let HeadV1::Present(head) = &mut payload.current {
            head.latest_moment_id = "resolver-head".to_owned();
            head.updated_at_ms = 15;
        }
        let built = build_conflict_resolve_v1(payload).unwrap();
        store
            .write_with(&NoFaults, |tx| {
                crate::retire_ydoc_lineage_in_tx(tx, "ws", "main", "object-a")?;
                let payload = &built.validated.payload;
                let conflict = TextConflict {
                    conflict_id: payload.conflict_id.clone(),
                    workspace_id: "ws".to_owned(),
                    path: "doc.md".to_owned(),
                    target_version_id: "main".to_owned(),
                    source_version_id: "peer".to_owned(),
                    created_at_ms: 15,
                    updated_at_ms: 15,
                    status: ConflictStatus::Open,
                    chosen_from: ConflictChoice::Current,
                    resolution: None,
                    metadata: ConflictMetadata::origin("sync"),
                    base: ConflictFileState::text("doc.md", None),
                    current: conflict_state_from_head(tx, payload, &payload.incoming)?,
                    incoming: conflict_state_from_head(tx, payload, &payload.current)?,
                };
                insert_text_conflict_if_absent(tx, &conflict).map_err(map_local_domain_error)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        (scratch, store, built)
    }

    fn import_text_keep(store: &mut EngineStore, built: &BuiltConflictResolveV1) {
        let mut envelope = imported_envelope(0, "conflict.resolve", built.value.clone());
        envelope.recorded_at_ms = built.validated.payload.effect_context.recorded_at_ms;
        let outcome = crate::apply_replication_envelope(
            store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &envelope,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .unwrap();
        assert!(
            matches!(outcome.primary, crate::ApplyDisposition::Applied(_)),
            "{outcome:?}"
        );
        assert!(outcome.refusals.is_empty(), "{outcome:?}");
    }

    fn text_keep_head(store: &mut EngineStore) -> TextSnapshot {
        VersionedTextStore::new(store)
            .read_text("ws", "main", "doc.md")
            .unwrap()
            .unwrap()
    }

    fn text_keep_open_rows(store: &EngineStore) -> i64 {
        store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM conflicts WHERE status='open'",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap()
    }

    #[test]
    fn text_keep_history_restores_the_receivers_overwritten_copy() {
        let (scratch, mut store, built) = text_keep_receiver_fixture();
        import_text_keep(&mut store, &built);
        assert_eq!(text_keep_head(&mut store).latest_moment_id, "moment-result");
        let history = VersionedTextStore::new(&mut store)
            .get_moment("ws", "moment-result")
            .unwrap()
            .unwrap();
        assert_eq!(history.before_text.as_deref(), Some("current text"));
        assert_eq!(history.after_text.as_deref(), Some("resolved text"));
        drop(store);
        let mut store =
            EngineStore::open(&dohc_engine_testkit::engine_db_path(&scratch).unwrap(), 50).unwrap();
        VersionedTextStore::new(&mut store)
            .rollback_text_file_mutation(
                &dohc_engine_domain::RollbackTextFileMutation {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    path: "doc.md".to_owned(),
                    mutation_moment_id: "moment-result".to_owned(),
                    request_id: None,
                    metadata_origin: "restore".to_owned(),
                    author_json: None,
                },
                &NoFaults,
            )
            .unwrap();
        let restored = text_keep_head(&mut store);
        assert_eq!(restored.text, "current text");
    }

    fn text_keep_input(resolution: ResolveConflictKind, moment_id: &str) -> ResolveTextConflict {
        ResolveTextConflict {
            workspace_id: "ws".to_owned(),
            conflict_id: "conflict-1".to_owned(),
            resolution,
            object_id: "object-a".to_owned(),
            write_moment_id: moment_id.to_owned(),
            delete_moment_id: format!("{moment_id}-delete"),
            metadata_origin: "sync".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 30,
            request_id: None,
            conflict_answer_budget_bytes: usize::MAX,
        }
    }

    fn imported_envelope(seq: i64, kind: &str, payload: Value) -> ReplicationEnvelope {
        ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "ws".to_owned(),
            origin_id: "peer".to_owned(),
            origin_seq: seq,
            relay_seq: None,
            op_kind: kind.to_owned(),
            payload,
            recorded_at_ms: 21,
        }
    }

    fn local_claim(store: &EngineStore, key: &DocKey) -> String {
        dohc_engine_collab::read_marker(store, key)
            .expect("read marker")
            .and_then(|marker| marker.lineage_claim_id)
            .expect("local claim")
    }

    fn finds_reviewed_successor(store: &mut EngineStore) -> bool {
        let input = ResolveTextConflict {
            workspace_id: "ws".to_owned(),
            conflict_id: "document-conflict".to_owned(),
            resolution: ResolveConflictKind::ApplyIncoming,
            object_id: "document-object".to_owned(),
            write_moment_id: "moment-look".to_owned(),
            delete_moment_id: "moment-look-delete".to_owned(),
            metadata_origin: "sync".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 20,
            request_id: None,
            conflict_answer_budget_bytes: usize::MAX,
        };
        let found = RefCell::new(None);
        let looked = VersionedTextStore::new(store).resolve_text_conflict_with(
            &input,
            &NoFaults,
            |tx, conflict, _| {
                let reviewed = reviewed_successor(tx, &input, conflict, false);
                *found.borrow_mut() = Some(reviewed.map_err(sync_as_domain)?.is_some());
                Err::<(), _>(dohc_engine_domain::DomainError::InvalidInput {
                    reason: "only look",
                })
            },
            |_, _, ()| Ok(()),
        );
        assert!(looked.is_err());
        found
            .into_inner()
            .expect("looked up the reviewed successor")
    }

    #[test]
    fn a_successor_off_this_review_or_lineage_keeps_the_local_predecessor() {
        for case in [
            "this review",
            "another review",
            "another lineage",
            "unclaimed here",
            "moved here",
        ] {
            let (_scratch, mut store, key) = content_conflict_store(
                "Current note.\n",
                "Incoming note.\n",
                None,
                ContentKind::Richdoc,
            );
            let local = local_claim(&store, &key);
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "UPDATE conflicts SET incoming_object_id='document-object' \
                         WHERE conflict_id='document-conflict'",
                        [],
                    )
                    .map_err(StorageError::corrupt_public)?;
                    let doc = dohc_engine_collab::Ydoc::wire();
                    doc.rewrite_content_to_markdown(ContentKind::Richdoc, "Reviewed there.\n")
                        .expect("reviewed text");
                    let claim = dohc_engine_storage::put_binary_blob(tx, &doc.encode_full_state())?;
                    let vector =
                        dohc_engine_storage::put_binary_blob(tx, &doc.encode_state_vector())?;
                    let parent = if case == "another lineage" {
                        &vector
                    } else {
                        &local
                    };
                    let review = (case != "another review").then_some("document-conflict");
                    tx.execute(
                        "INSERT INTO ydoc_inactive_lineages (workspace_id,version_id,object_id, \
                         lineage_claim_id,parent_claim_id,disposition,content_kind,path,epoch_tag, \
                         full_state_blob_sha256,state_vector_blob_sha256,open_conflict_id, \
                         recorded_at_ms,updated_at_ms) VALUES ('ws','main','document-object',?1, \
                         ?2,'conflicting-successor','richdoc','doc.md',?3,?1,?4,?5,12,12)",
                        params![claim, parent, "e".repeat(64), vector, review],
                    )
                    .map_err(StorageError::corrupt_public)?;
                    let marker = match case {
                        "unclaimed here" => {
                            "lineage_claim_status='unclaimed',lineage_claim_id=NULL, \
                             lineage_parent_claim_id=NULL,lineage_epoch_tag=NULL"
                        }
                        "moved here" => "path='moved.md'",
                        _ => "path=path",
                    };
                    tx.execute(
                        &format!("UPDATE ydoc_docs SET {marker} WHERE object_id='document-object'"),
                        [],
                    )
                    .map_err(StorageError::corrupt_public)?;
                    Ok::<_, StorageError>(())
                })
                .expect(case);
            assert_eq!(
                finds_reviewed_successor(&mut store),
                case == "this review",
                "{case}"
            );
            if case.starts_with("another") {
                let built = resolve_content_conflict(
                    &mut store,
                    "document-conflict",
                    "document-object",
                    20,
                );
                assert_eq!(
                    built
                        .validated
                        .payload
                        .lineage_transition
                        .as_ref()
                        .map(|transition| transition.predecessor_claim_id.as_str()),
                    Some(local.as_str()),
                    "{case}"
                );
            }
        }
    }

    #[test]
    fn conflict_lineage_and_successor_read_a_multipart_update() {
        use dohc_engine_storage::{FILE_PART_BYTES, hex_sha256, is_stored_in_parts, put_file_blob};

        let (_scratch, mut store, key, built) = receiver_fixture();
        store.enable_large_files(1_000).unwrap();
        let mut transition = built.validated.payload.lineage_transition.unwrap();
        let text = "x".repeat(FILE_PART_BYTES + 1);
        let result_sha = hex_sha256(text.as_bytes());
        let identity = SuccessorIdentity::derive(SuccessorIdentityInput {
            key: &key,
            predecessor_claim_id: &transition.predecessor_claim_id,
            predecessor_state_vector_sha256: &transition.predecessor_state_vector_sha256,
            artifact_op_kind: "conflict.resolve",
            artifact_id: "conflict-1",
            artifact_preimage_sha256: &transition.artifact_preimage_sha256,
            content_kind: ContentKind::Plaintext,
            result_sha256: &result_sha,
        });
        let base = fresh_successor_base(&identity, &text).unwrap();
        let successor = transition.successor.as_mut().unwrap();
        successor.lineage_claim_id = base.lineage_claim_id.clone();
        successor.epoch_tag = base.epoch_tag;
        successor.result_sha256 = result_sha;
        successor.update_blob_sha256 = base.lineage_claim_id;
        successor.state_vector_blob_sha256 = store.put_binary_blob(&base.state_vector).unwrap();
        let successor = transition.successor.as_ref().unwrap();
        let update = base.update;
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(&update).unwrap();

        store
            .write_with(&NoFaults, |tx| {
                let sha = &successor.update_blob_sha256;
                put_file_blob(tx, sha, update.len() as u64, &mut update.as_slice())?;
                assert!(is_stored_in_parts(tx, sha)?);
                let imported = imported_successor(tx, &transition, successor)?;
                assert_eq!(imported.update.len(), update.len());
                assert!(imported.update == update);
                assert_eq!(imported.state_vector, base.state_vector);
                assert!(matches_stored_lineage_state(tx, &doc, sha)?);
                Ok::<_, SyncError>(())
            })
            .unwrap();
    }

    #[test]
    fn exact_parent_applies_result_and_successor_then_child_only_verifies_history() {
        let (_scratch, mut store, key, built) = receiver_fixture();
        let parent = imported_envelope(0, "conflict.resolve", built.value.clone());
        let outcome = crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &parent,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("apply parent");
        assert!(matches!(
            outcome,
            crate::ApplyOutcome {
                primary: crate::ApplyDisposition::Applied(_),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
        let (text, latest): (String, String) = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT b.text,s.latest_moment_id FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                     WHERE s.workspace_id='ws' AND s.version_id='main' AND s.object_id='object-a'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(dohc_engine_storage::StorageError::corrupt_public)
            })
            .expect("result head");
        assert_eq!(
            (text.as_str(), latest.as_str()),
            ("resolved text", "moment-result")
        );
        let marker = dohc_engine_collab::read_marker(&store, &key)
            .expect("marker")
            .expect("successor marker");
        assert_eq!(
            marker.lineage_claim_id.as_deref(),
            built
                .validated
                .payload
                .lineage_transition
                .as_ref()
                .unwrap()
                .successor
                .as_ref()
                .map(|successor| successor.lineage_claim_id.as_str())
        );

        let child = imported_envelope(1, "moment.append", built.validated.shadows[0].clone());
        let moments_before: i64 = store
            .read_with(|conn| {
                conn.query_row("SELECT COUNT(*) FROM moments", [], |row| row.get(0))
                    .map_err(dohc_engine_storage::StorageError::corrupt_public)
            })
            .expect("moment count");
        assert!(matches!(
            crate::apply_replication_envelope(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &child,
                &NoFaults,
                &crate::NoLiveLeases
            ),
            Ok(crate::ApplyOutcome {
                primary: crate::ApplyDisposition::Applied(_),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
        let moments_after: i64 = store
            .read_with(|conn| {
                conn.query_row("SELECT COUNT(*) FROM moments", [], |row| row.get(0))
                    .map_err(dohc_engine_storage::StorageError::corrupt_public)
            })
            .expect("moment count after child");
        assert_eq!(moments_after, moments_before, "the child is verify-only");
    }

    #[test]
    fn incomplete_lineage_acks_the_parent_and_preserves_pending_updates_for_review() {
        let (_scratch, mut store, key, built) = receiver_fixture();
        let dependent_doc = dohc_engine_collab::Ydoc::wire();
        let _predecessor = dependent_doc.plaintext_insert(0, "dependency");
        let dependent = dependent_doc.plaintext_insert(0, "more ");
        let dependent_sha = store.put_binary_blob(&dependent).expect("dependent update");
        let lineage_claim_id = dohc_engine_collab::read_marker(&store, &key)
            .expect("read active marker")
            .expect("active marker")
            .lineage_claim_id
            .expect("active lineage claim");
        let update = ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "ws".to_owned(),
            origin_id: "dependency-peer".to_owned(),
            origin_seq: 0,
            relay_seq: Some(10),
            op_kind: "ydoc.update".to_owned(),
            payload: json!({
                "versionId": "main",
                "objectId": "object-a",
                "path": "doc.md",
                "contentKind": "plaintext",
                "updateBlobSha256": dependent_sha,
                "lineageClaimId": lineage_claim_id,
                "isBaseState": false,
            }),
            recorded_at_ms: 20,
        };
        crate::apply_ydoc_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &update,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("park dependent update");
        assert!(
            dohc_engine_collab::load_persisted(&store, &key)
                .expect("load lineage")
                .expect("active lineage")
                .doc
                .has_pending_dependencies()
        );
        let parent = imported_envelope(0, "conflict.resolve", built.value.clone());
        assert!(matches!(
            crate::apply_replication_envelope(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &parent,
                &NoFaults,
                &crate::NoLiveLeases,
            ),
            Ok(crate::ApplyOutcome {
                primary: crate::ApplyDisposition::Applied(_),
                ..
            })
        ));
        assert_eq!(
            crate::read_replication_acked_seq(&store, "ws", "peer").expect("parent ack"),
            0
        );
        let (latest, effect_rows): (String, i64) = store
            .read_with(|conn| {
                Ok::<_, rusqlite::Error>((
                    conn.query_row(
                        "SELECT latest_moment_id FROM snapshots WHERE workspace_id='ws' \
                         AND version_id='main' AND object_id='object-a'",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM moments WHERE workspace_id='ws' AND moment_id='moment-result'",
                        [],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("state after review opened");
        assert_eq!((latest.as_str(), effect_rows), ("moment-current", 1));
        assert!(
            dohc_engine_collab::load_persisted(&store, &key)
                .unwrap()
                .unwrap()
                .doc
                .has_pending_dependencies()
        );
        let reviews: i64 = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM conflicts WHERE status='open'",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert_eq!(reviews, 1);
        let replay = crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &parent,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .unwrap();
        assert!(matches!(replay.primary, crate::ApplyDisposition::Skipped));
    }

    #[test]
    fn live_parent_retries_without_ack_or_mutation_then_applies_after_close() {
        let (_scratch, mut store, key, built) = receiver_fixture();
        let parent = imported_envelope(0, "conflict.resolve", built.value.clone());
        let leases = dohc_engine_collab::LeaseRegistry::new();
        let held = leases.acquire(&key).expect("hold live");
        assert!(matches!(
            crate::apply_replication_envelope(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &parent,
                &NoFaults,
                &leases
            ),
            Err(SyncError::RetryableState {
                reason: "ydoc-session-live"
            })
        ));
        assert_eq!(
            crate::read_replication_acked_seq(&store, "ws", "peer").expect("ack"),
            -1
        );
        let live_text: String = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                     WHERE s.workspace_id='ws' AND s.version_id='main' AND s.object_id='object-a'",
                    [],
                    |row| row.get(0),
                )
                .map_err(dohc_engine_storage::StorageError::corrupt_public)
            })
            .expect("live head");
        assert_eq!(live_text, "current text");
        drop(held);
        assert!(matches!(
            crate::apply_replication_envelope(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &parent,
                &NoFaults,
                &leases
            ),
            Ok(crate::ApplyOutcome {
                primary: crate::ApplyDisposition::Applied(_),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
        assert_eq!(
            crate::read_replication_acked_seq(&store, "ws", "peer").expect("retry ack"),
            0
        );
    }

    fn open_deletion_conflict(
        store: &mut EngineStore,
        current: Option<TextSnapshot>,
        incoming: Option<TextSnapshot>,
    ) {
        let conflict = TextConflict {
            conflict_id: "conflict-1".to_owned(),
            workspace_id: "ws".to_owned(),
            path: "doc.md".to_owned(),
            target_version_id: "main".to_owned(),
            source_version_id: "peer".to_owned(),
            created_at_ms: 15,
            updated_at_ms: 15,
            status: ConflictStatus::Open,
            chosen_from: ConflictChoice::Current,
            resolution: None,
            metadata: ConflictMetadata::origin("sync"),
            base: ConflictFileState::text("doc.md", None),
            current: ConflictFileState::text("doc.md", current),
            incoming: ConflictFileState::text("doc.md", incoming),
        };
        store
            .write_with(&NoFaults, |tx| {
                insert_text_conflict_if_absent(tx, &conflict)
            })
            .unwrap();
    }

    /// The other machine's editor history for `doc.md`: a base showing
    /// "base text", an edit, and a second edit typed on another copy that had
    /// already seen the first. Also returns the text after both edits.
    fn peer_editor_history() -> (Vec<u8>, Vec<u8>, Vec<u8>, &'static str) {
        let peer = dohc_engine_collab::Ydoc::wire();
        peer.plaintext_insert(0, "base text");
        let base = peer.encode_full_state();
        let first = peer.plaintext_insert(9, "\nTokyo");
        let other = dohc_engine_collab::Ydoc::wire();
        other.apply(&peer.encode_full_state()).unwrap();
        let second = other.plaintext_insert(15, "\nParis");
        (base, first, second, "base text\nTokyo\nParis")
    }

    /// Apply one of the other machine's editor changes to `doc.md` here.
    fn apply_peer_ydoc(
        store: &mut EngineStore,
        sender: (&str, i64, i64),
        claim: &str,
        bytes: &[u8],
        is_base_state: bool,
    ) {
        apply_peer_ydoc_in(store, "main", sender, claim, bytes, is_base_state);
    }

    /// The editor change above, to `doc.md` in `version`.
    fn apply_peer_ydoc_in(
        store: &mut EngineStore,
        version: &str,
        (origin, seq, relay): (&str, i64, i64),
        claim: &str,
        bytes: &[u8],
        is_base_state: bool,
    ) {
        let sha = store.put_binary_blob(bytes).unwrap();
        let mut op = imported_envelope(
            seq,
            "ydoc.update",
            json!({
                "versionId": version, "objectId": "object-a", "path": "doc.md",
                "contentKind": "plaintext", "updateBlobSha256": sha,
                "lineageClaimId": claim, "isBaseState": is_base_state,
            }),
        );
        op.origin_id = origin.to_owned();
        op.relay_seq = Some(relay);
        let outcome = crate::apply_replication_envelope(
            store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &op,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .unwrap();
        assert!(
            matches!(outcome.primary, crate::ApplyDisposition::Applied(_)),
            "{outcome:?}"
        );
        assert!(outcome.refusals.is_empty(), "{outcome:?}");
    }

    /// This machine stored `doc.md`, took up the other machine's editor
    /// history for it from `base`, and deleted the note, which retires that
    /// history. The first `applied` of `updates` arrive before the deletion
    /// and the rest after it, each from its `(origin, seq)`.
    fn deleter_with_retired_history(
        base: &[u8],
        updates: &[(&str, i64, &[u8])],
        applied: usize,
    ) -> (ScratchDir, EngineStore, DocKey) {
        let (scratch, mut store) = store_with_doc();
        let claim = dohc_engine_storage::hex_sha256(base);
        apply_peer_ydoc(&mut store, ("peer", 0, 1), &claim, base, true);
        for (index, (origin, seq, update)) in updates.iter().enumerate() {
            if index == applied {
                delete_doc(&mut store);
            }
            let relay = i64::try_from(index).unwrap() + 2;
            apply_peer_ydoc(&mut store, (*origin, *seq, relay), &claim, update, false);
        }
        if applied == updates.len() {
            delete_doc(&mut store);
        }
        let key = DocKey::new("ws", "main", "object-a").unwrap();
        (scratch, store, key)
    }

    /// This machine stored "base text" in `doc.md` in `main`.
    fn store_with_doc() -> (ScratchDir, EngineStore) {
        let scratch = ScratchDir::new().unwrap();
        let path = dohc_engine_testkit::engine_db_path(&scratch).unwrap();
        let mut store = EngineStore::open(&path, 1_000).unwrap();
        let mut files = VersionedTextStore::new(&mut store);
        files
            .ensure_main_version("ws", "main", 1_000, &NoFaults)
            .unwrap();
        files
            .write_text(
                &WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "object-a".to_owned(),
                    path: "doc.md".to_owned(),
                    text: "base text".to_owned(),
                    moment_id: "moment-base".to_owned(),
                    metadata_origin: "sync".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        (scratch, store)
    }

    /// This machine deletes `doc.md`, which retires its editor history.
    fn delete_doc(store: &mut EngineStore) {
        delete_doc_as(store, "moment-deleted", 25);
    }

    fn delete_doc_as(store: &mut EngineStore, moment_id: &str, now_ms: i64) {
        delete_doc_in(store, "main", moment_id, now_ms);
    }

    fn delete_doc_in(store: &mut EngineStore, version: &str, moment_id: &str, now_ms: i64) {
        VersionedTextStore::new(store)
            .delete_text_file(
                &DeleteTextFile {
                    workspace_id: "ws".to_owned(),
                    version_id: version.to_owned(),
                    path: "doc.md".to_owned(),
                    moment_id: moment_id.to_owned(),
                    request_id: None,
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms,
                },
                &NoFaults,
            )
            .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                crate::retire_ydoc_lineage_in_tx(tx, "ws", version, "object-a")
            })
            .unwrap();
    }

    /// The other machine's `text` in `doc.md`, as this machine's conflict
    /// shows it.
    fn peer_snapshot(text: &str) -> TextSnapshot {
        TextSnapshot {
            workspace_id: "ws".to_owned(),
            version_id: "main".to_owned(),
            object_id: "object-a".to_owned(),
            path: "doc.md".to_owned(),
            text: text.to_owned(),
            blob_sha256: dohc_engine_storage::hex_sha256(text.as_bytes()),
            updated_at_ms: 25,
            latest_moment_id: "moment-peer-edit".to_owned(),
            metadata_origin: "sync".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
        }
    }

    /// "Keep your other machine's copy" of conflict-1 through the runtime's
    /// resolve hooks. A refusal returns the sync code that refused it.
    fn keep_other_copy(store: &mut EngineStore) -> Result<(), &'static str> {
        apply_incoming_of(store, "conflict-1")
    }

    /// "Keep your other machine's copy" of `conflict_id`, as above.
    fn apply_incoming_of(store: &mut EngineStore, conflict_id: &str) -> Result<(), &'static str> {
        let mut input = text_keep_input(ResolveConflictKind::ApplyIncoming, "kept-other-copy");
        input.conflict_id = conflict_id.to_owned();
        let refusal = std::cell::Cell::new(None);
        let refuse = |error: SyncError| {
            refusal.set(Some(error.code()));
            sync_as_domain(error)
        };
        VersionedTextStore::new(store)
            .resolve_text_conflict_with(
                &input,
                &NoFaults,
                |tx, conflict, _| {
                    let prepared =
                        prepare_local_conflict_resolve_v1_in_tx(tx, &input, conflict, false);
                    prepared.map_err(refuse)
                },
                |tx, result, prepared| {
                    let committed = commit_local_conflict_resolve_v1_in_tx(tx, &prepared, result);
                    committed.map(drop).map_err(refuse)
                },
            )
            .map(drop)
            .map_err(|error| refusal.get().unwrap_or_else(|| error.code()))
    }

    fn active_claim(store: &EngineStore, key: &DocKey) -> Option<String> {
        dohc_engine_collab::read_marker(store, key)
            .unwrap()
            .and_then(|marker| marker.lineage_claim_id)
    }

    fn deferred_rows(store: &EngineStore) -> i64 {
        let sql = "SELECT COUNT(*) FROM ydoc_deferred_updates";
        store
            .read_with(|conn| conn.query_row(sql, [], |row| row.get(0)))
            .unwrap()
    }

    /// A logged edit without its bytes refuses the choice for good. The file
    /// write, the history, the conflict close and the removal of the waiting
    /// edits roll back together.
    #[test]
    fn keeping_the_other_copy_refuses_and_rolls_back_without_a_logged_edit() {
        let (base, first, second, both) = peer_editor_history();
        let updates = [("peer-2", 0, &second[..]), ("peer", 1, &first[..])];
        let (_scratch, mut store, key) = deleter_with_retired_history(&base, &updates, 0);
        open_deletion_conflict(&mut store, None, Some(peer_snapshot(both)));
        let first_sha = dohc_engine_storage::hex_sha256(&first);
        store
            .write_with(&NoFaults, |tx| {
                let sql = "DELETE FROM binary_blobs WHERE sha256=?1";
                tx.execute(sql, [&first_sha]).map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        let refusal = keep_other_copy(&mut store);
        assert_eq!(refusal, Err("synced-deletion-revival-refused"));
        let head = VersionedTextStore::new(&mut store)
            .read_text("ws", "main", "doc.md")
            .unwrap();
        assert!(head.is_none());
        assert_eq!(active_claim(&store, &key), None);
        assert_eq!(text_keep_open_rows(&store), 1);
        assert_eq!(deferred_rows(&store), 2);
    }

    #[test]
    fn divergent_parent_preserves_active_head_and_archives_incoming_successor_for_review() {
        let (_scratch, mut store, key, built) = receiver_fixture();
        let active_claim_before = dohc_engine_collab::read_marker(&store, &key)
            .expect("marker")
            .expect("active")
            .lineage_claim_id;
        VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "object-a".to_owned(),
                    path: "doc.md".to_owned(),
                    text: "local newer".to_owned(),
                    moment_id: "moment-local-newer".to_owned(),
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 20,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("advance local head");
        let parent = imported_envelope(0, "conflict.resolve", built.value.clone());
        let outcome = crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &parent,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("preserve divergent result");
        assert!(matches!(
            outcome,
            crate::ApplyOutcome {
                primary: crate::ApplyDisposition::Applied(_),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            } if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
        let (text, latest, open, inactive): (String, String, i64, i64) = store
            .read_with(|conn| {
                Ok::<_, rusqlite::Error>((
                    conn.query_row(
                        "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 \
                         WHERE s.workspace_id='ws' AND s.version_id='main' AND s.object_id='object-a'",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT latest_moment_id FROM snapshots WHERE workspace_id='ws' AND version_id='main' AND object_id='object-a'",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM conflicts WHERE workspace_id='ws' AND status='open' AND metadata_origin='sync'",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM ydoc_inactive_lineages WHERE workspace_id='ws' AND disposition='conflicting-successor'",
                        [],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("divergence state");
        assert_eq!(
            (text.as_str(), latest.as_str()),
            ("local newer", "moment-local-newer")
        );
        assert_eq!((open, inactive), (1, 1));
        assert_eq!(
            dohc_engine_collab::read_marker(&store, &key)
                .expect("marker after")
                .expect("active after")
                .lineage_claim_id,
            active_claim_before,
            "the active lineage must remain untouched"
        );
        let (review, claim): (String, String) = store.read_with(|conn| conn.query_row(
            "SELECT open_conflict_id,lineage_claim_id FROM ydoc_inactive_lineages WHERE workspace_id='ws' AND object_id='object-a' AND disposition='conflicting-successor'",
            [], |row| Ok((row.get(0)?,row.get(1)?)),
        )).unwrap();
        let refused = imported_envelope(
            1,
            "ydoc.update",
            json!({
                "versionId":"main", "objectId":"object-a", "lineageClaimId":claim, "path":"doc.md",
            }),
        );
        crate::apply_envelope_with(&mut store, &refused, &NoFaults, |_, _| {
            Err::<(), _>(SyncError::InvalidInput {
                reason: "projection exceeds limit",
            })
        })
        .unwrap();
        for (seq, claim) in [
            (2, active_claim_before.unwrap()),
            (3, "unrelated-inactive".into()),
        ] {
            let refused = imported_envelope(
                seq,
                "ydoc.update",
                json!({
                    "versionId":"main", "objectId":"object-a", "lineageClaimId":claim, "path":"doc.md",
                }),
            );
            crate::apply_envelope_with(&mut store, &refused, &NoFaults, |_, _| {
                Err::<(), _>(SyncError::InvalidInput {
                    reason: "projection exceeds limit",
                })
            })
            .unwrap();
        }
        assert_eq!(crate::list_refusal_notices(&store, "ws").unwrap().len(), 3);
        let input = ResolveTextConflict {
            workspace_id: "ws".into(),
            conflict_id: review,
            resolution: ResolveConflictKind::KeepCurrent,
            object_id: "object-a".into(),
            write_moment_id: "review-write".into(),
            delete_moment_id: "review-delete".into(),
            metadata_origin: "sync".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 50,
            request_id: Some("review-request".into()),
            conflict_answer_budget_bytes: usize::MAX,
        };
        VersionedTextStore::new(&mut store)
            .resolve_text_conflict_with(
                &input,
                &NoFaults,
                |tx, conflict, _| {
                    prepare_local_conflict_resolve_v1_in_tx(tx, &input, conflict, false)
                        .map_err(sync_as_domain)
                },
                |tx, result, prepared| {
                    commit_local_conflict_resolve_v1_in_tx(tx, &prepared, result)
                        .map(drop)
                        .map_err(sync_as_domain)
                },
            )
            .unwrap();
        let remaining = crate::list_refusal_notices(&store, "ws").unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(
            remaining[0].document.as_ref().unwrap().lineage_claim_id,
            "unrelated-inactive"
        );
    }

    #[test]
    fn strict_v1_carrier_matches_the_relay_shadow_vectors() {
        let payload = compact_path_change();
        let validated = validate_conflict_resolve_v1(
            &payload,
            ConflictResolveEnvelopeContext {
                workspace_id: "workspace-a",
                recorded_at_ms: 21,
            },
        )
        .expect("strict D-double-prime carrier");

        assert_eq!(validated.shadows.len(), 2);
        assert_eq!(validated.shadows[0]["conflictId"], "conflict-1");
        assert_eq!(validated.shadows[0]["conflictEffectIndex"], 0);
        assert_eq!(validated.shadows[0]["beforeMetadata"], Value::Null);
        assert_eq!(validated.shadows[1]["conflictEffectIndex"], 1);
        assert_eq!(validated.shadows[1]["beforeMetadata"], Value::Null);
        assert_eq!(
            validated.shadow_sha256s,
            [
                "6565626bd98b1ba635e6261f86f333829436bcb19b8953632aedc23f93862da6",
                "a640c8eb7e29218c60ae210ab4fc66a792ae1b89582cb019a0e2177139398e2b",
            ]
        );
    }

    fn exported_before_relay_vector() -> Value {
        let mut payload = validate_conflict_resolve_v1(
            &compact_path_change(),
            ConflictResolveEnvelopeContext {
                workspace_id: "workspace-a",
                recorded_at_ms: 21,
            },
        )
        .unwrap()
        .payload;
        payload.lineage_transition = None;
        payload.paths.push("docs/exported.md".to_owned());
        let mut exported = payload.current.present().unwrap().clone();
        exported.path_ref = 2;
        exported.latest_moment_id = "moment-exported".to_owned();
        exported.blob_sha256 = dohc_engine_storage::hex_sha256(b"last exported text");
        exported.byte_length = 18;
        exported.updated_at_ms = 5;
        payload.exported_before = Some(HeadV1::Present(exported));
        let built = build_conflict_resolve_v1(payload).unwrap();
        json!({"payload":built.value,"shadows":built.validated.shadows})
    }

    const RELAY_VECTOR_PATH: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../services/sync-relay/src/server.test.ts"
    );
    const RELAY_VECTOR_BEGIN: &str = "// BEGIN RUST EXPORTED-BEFORE VECTOR\n";
    const RELAY_VECTOR_END: &str = "// END RUST EXPORTED-BEFORE VECTOR";
    const RELAY_VECTOR_DECLARATION: &str = "const RUST_EXPORTED_BEFORE_VECTOR = ";

    #[test]
    fn exported_before_carrier_matches_the_shared_rust_relay_vector() {
        let source = std::fs::read_to_string(RELAY_VECTOR_PATH)
            .unwrap()
            .replace("\r\n", "\n");
        let (_, vector) = source.split_once(RELAY_VECTOR_BEGIN).unwrap();
        let (vector, _) = vector.split_once(RELAY_VECTOR_END).unwrap();
        let encoded = vector
            .trim()
            .strip_prefix(RELAY_VECTOR_DECLARATION)
            .unwrap()
            .strip_suffix(';')
            .unwrap();
        let checked_in: Value = serde_json::from_str(encoded).unwrap();
        assert_eq!(
            checked_in,
            exported_before_relay_vector(),
            "regenerate with update_exported_before_relay_vector"
        );
    }

    // Like protocol/examples/update_fixtures.rs, Rust is the fixture's only writer.
    #[test]
    #[ignore = "regenerates the Rust-owned vector in relay server.test.ts"]
    fn update_exported_before_relay_vector() {
        let source = std::fs::read_to_string(RELAY_VECTOR_PATH)
            .unwrap()
            .replace("\r\n", "\n");
        let (prefix, rest) = source.split_once(RELAY_VECTOR_BEGIN).unwrap();
        let (_, suffix) = rest.split_once(RELAY_VECTOR_END).unwrap();
        let generated = serde_json::to_string_pretty(&exported_before_relay_vector()).unwrap();
        std::fs::write(RELAY_VECTOR_PATH, format!("{prefix}{RELAY_VECTOR_BEGIN}{RELAY_VECTOR_DECLARATION}{generated};\n{RELAY_VECTOR_END}{suffix}")).unwrap();
    }

    #[test]
    fn lineage_artifact_preimage_mismatch_is_refused_without_mutating_input() {
        let mut payload = compact_path_change();
        payload["lineageTransition"]["artifactPreimageSha256"] = json!("d".repeat(64));
        let before = payload.clone();

        let error = validate_conflict_resolve_v1(
            &payload,
            ConflictResolveEnvelopeContext {
                workspace_id: "workspace-a",
                recorded_at_ms: 21,
            },
        )
        .expect_err("a successor CAS must bind the exact current artifact");

        assert!(matches!(
            error,
            SyncError::InvalidInput {
                reason: "conflict.resolve lineage artifact preimage does not match current"
            }
        ));
        assert_eq!(payload, before);
    }
}
