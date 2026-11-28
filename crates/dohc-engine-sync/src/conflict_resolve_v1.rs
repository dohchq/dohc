use std::collections::BTreeSet;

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
use rusqlite::{OptionalExtension, Transaction, params};
use serde_json::{Map, Value, json};

use crate::{
    ConflictApplyResult, LeaseProbe, MAX_PAYLOAD_JSON_BYTES, MAX_WIRE_INTEGER, MomentApplyResult,
    ReplicationEnvelope, SyncError,
};

pub(crate) mod note_format_two;

pub(crate) use note_format_two::{
    CONVERSION_BASE_PENDING, CONVERSION_ID_PREFIX, CONVERSION_PENDING,
};
pub use note_format_two::{
    FormatTwoConversion, FormatTwoPass, convert_note_to_format_two_in_tx,
    convert_notes_to_format_two,
};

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

fn path_ref(value: &Value, path_count: usize) -> Result<usize, SyncError> {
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
    let (mut disposition, live) = classify_imported_head(tx, payload)?;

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
            let record_facts = commit_imported_lineage(tx, envelope, payload, Some(key))?;
            tx.execute("UPDATE ydoc_docs SET path=?4 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                params![key.workspace_id,key.version_id,key.object_id,path]).map_err(SyncError::persist)?;
            let (review_id, inserted) =
                open_divergent_result_review(tx, &review_payload, &renamed_head)?;
            return Ok(ConflictApplyResult {
                conflict_id: review_id,
                inserted: Some(inserted),
                matched: false,
                record_facts,
            });
        }
        disposition = ImportedHeadDisposition::ReviewedSide;
    }
    if rival.is_none()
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
    if disposition != ImportedHeadDisposition::Diverged
        && let Err(error) = preflight_imported_lineage(tx, payload, key.as_ref(), disposition)
    {
        match error {
            SyncError::RetryableState { .. } => {
                retired = retired_kept_predecessor(tx, payload, key.as_ref(), disposition)?;
                if retired.is_none() {
                    disposition = ImportedHeadDisposition::Diverged;
                }
            }
            error => return Err(error),
        }
    }

    let mut materialization_changes = Vec::new();
    let mut record_facts = None;
    match disposition {
        ImportedHeadDisposition::ExactCurrent => {
            for shadow in &validated.shadows {
                let result = crate::moment_apply::apply_conflict_parent_shadow_in_tx(
                    tx,
                    envelope,
                    shadow,
                    search_policy,
                )?;
                materialization_changes.extend(result.materialization_changes);
            }
            record_facts = commit_imported_lineage(tx, envelope, payload, key.as_ref())?;
            close_imported_conflict(tx, payload, false)?;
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
            record_facts = commit_imported_lineage(tx, envelope, payload, key.as_ref())?;
            // This machine's conflict holds the kept copy as its incoming side.
            let receiver_deleted = payload.incoming.present().is_none();
            let named_mirrored =
                (revived || receiver_deleted) && payload.chosen_from == ResolveChoiceV1::Current;
            close_imported_conflict(tx, payload, named_mirrored)?;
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
                record_facts = commit_imported_lineage(tx, envelope, payload, key.as_ref())?;
            }
            close_imported_conflict(tx, payload, false)?;
        }
        ImportedHeadDisposition::Diverged => {
            for shadow in &validated.shadows {
                crate::moment_apply::record_conflict_parent_shadow_in_tx(
                    tx,
                    &payload.workspace_id,
                    shadow,
                )?;
            }
            // A note this machine moved is reviewed at the path it has now.
            let moved_review = moved
                .map(|path| {
                    let mut review = payload.clone();
                    let path_ref = intern_path(&mut review.paths, &path);
                    review.result = with_path_ref(review.result.clone(), path_ref);
                    imported_live_head(tx, &review, path_ref).map(|head| (review, head))
                })
                .transpose()?;
            let (review_payload, review_live) = moved_review
                .as_ref()
                .map_or((payload, &live), |(review, head)| (review, head));
            let (review_conflict_id, inserted) =
                open_divergent_result_review(tx, review_payload, review_live)?;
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
            0,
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
        // and kept this receiver's own object and bytes.
        let claimed = lineage.claim_status.has_claimed_base();
        if claimed && payload.current.present().is_some() {
            return Ok(false);
        }
        let Some(projection) = lineage.content else {
            if claimed {
                return Ok(false);
            }
            continue;
        };
        let projection_sha256 = dohc_engine_storage::hex_sha256(projection.as_bytes());
        let matches_reviewed_side = [&payload.current, &payload.result].iter().any(|head| {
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
            } else if receiver_holds_reviewed_incoming(tx, payload, &current_live)?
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

/// The path this machine holds the reviewed note at when its reviewed path
/// here is free: this machine moved the note after the review.
fn reviewed_note_moved_here(
    tx: &Transaction<'_>,
    payload: &ConflictResolveV1,
    live: &HeadV1,
) -> Result<Option<String>, SyncError> {
    let (None, Some(result)) = (live.present(), payload.result.present()) else {
        return Ok(None);
    };
    tx.query_row(
        "SELECT path FROM path_aliases \
           WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 ORDER BY path LIMIT 1",
        params![
            payload.workspace_id,
            payload.target_version_id,
            result.object_id
        ],
        |row| row.get(0),
    )
    .optional()
    .map_err(SyncError::corrupt)
}

fn receiver_holds_reviewed_incoming(
    tx: &Transaction<'_>,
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
    let other_review_open: bool = tx
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM conflicts WHERE workspace_id=?1 \
              AND target_version_id=?2 AND path=?3 AND status='open' AND conflict_id<>?4)",
            params![
                payload.workspace_id,
                payload.target_version_id,
                payload.paths[payload.incoming.path_ref()],
                payload.conflict_id
            ],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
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
    Ok(reviewed_delete_open && !other_review_open)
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
) -> Result<(), SyncError> {
    let Some(transition) = payload.lineage_transition.as_ref() else {
        return Ok(());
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
        return Ok(());
    }
    if disposition == ImportedHeadDisposition::AlreadyResult && transition.successor.is_none() {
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
            Ok(())
        } else {
            Err(SyncError::RetryableState {
                reason: "ydoc-lineage-result-missing",
            })
        };
    }
    let marker = dohc_engine_collab::read_marker_in(tx, key)
        .map_err(map_local_collab_error)?
        .ok_or(SyncError::RetryableState {
            reason: "ydoc-lineage-missing",
        })?;
    if marker.lineage_claim_status != LineageClaimStatus::Exact
        || marker.lineage_claim_id.as_deref() != Some(transition.predecessor_claim_id.as_str())
    {
        if reviewed_rival_successor(tx, payload, key)?.is_some()
            || reviewed_local_predecessor(tx, payload, key)?.is_some()
        {
            return Ok(());
        }
        return Err(SyncError::RetryableState {
            reason: "ydoc-lineage-predecessor-mismatch",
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
    // Replacing or archiving the lineage needs the note's queue empty, so
    // the owner decides what it holds for its service host, last: an import
    // that diverges decides nothing, and the binding it keeps still holds.
    let deferred: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND deferred_while_bound=0)",
        params![key.workspace_id, key.version_id, key.object_id],
        |row| row.get(0),
    ).map_err(SyncError::corrupt)?;
    if deferred {
        return Err(SyncError::RetryableState {
            reason: "ydoc-deferred-updates-pending",
        });
    }
    crate::ydoc_apply::decide_owner_holds_in_tx(tx, key)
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
        return Ok(None);
    }
    let deferred: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
        params![key.workspace_id, key.version_id, key.object_id], |row| row.get(0),
    ).map_err(SyncError::corrupt)?;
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
    if deferred
        || doc.has_pending_dependencies()
        || !matches_stored_lineage_state(tx, &doc, &base_sha)?
        || dohc_engine_storage::hex_sha256(&doc.encode_state_vector()) != vector_sha
    {
        return Ok(None);
    }
    Ok(Some((claim.clone(), vector_sha)))
}

fn matches_stored_lineage_state(
    tx: &Transaction<'_>,
    doc: &dohc_engine_collab::Ydoc,
    base_sha: &str,
) -> Result<bool, SyncError> {
    let bytes: Vec<u8> = tx
        .query_row(
            "SELECT bytes FROM binary_blobs WHERE sha256=?1",
            [base_sha],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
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
    let update: Vec<u8> = tx
        .query_row(
            "SELECT bytes FROM binary_blobs WHERE sha256=?1",
            [&successor.update_blob_sha256],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    let state_vector: Vec<u8> = tx
        .query_row(
            "SELECT bytes FROM binary_blobs WHERE sha256=?1",
            [&successor.state_vector_blob_sha256],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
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
) -> Result<Option<CollectionRecordApplyFacts>, SyncError> {
    let now_ms = envelope.recorded_at_ms;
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
        crate::ydoc_apply::unbind_owner_in_tx(
            tx,
            key,
            |error| error,
            |tx| {
                dohc_engine_collab::owner_outbox::retirement::close_retired_in_tx(tx, key, now_ms)
                    .map_err(crate::ydoc_apply::map_owner_retirement_error)
            },
        )?;
    }
    if let Some(successor) = transition.successor.as_ref() {
        let successor_base = imported_successor(tx, transition, successor)?;
        let result = payload.result.present().ok_or(SyncError::InvalidInput {
            reason: "conflict.resolve successor has no result",
        })?;
        let scene_result = scene_successor_result(tx, &successor_base)?;
        install_scene_successor_assets(tx, key, &successor_base, scene_result.as_deref(), now_ms)?;
        validate_scene_successor_with_store(tx, key, &successor_base, scene_result.as_deref())?;
        let reviewed = if let Some(rival) = reviewed_rival_successor(tx, payload, key)? {
            let doc = dohc_engine_collab::load_doc_in(tx, key).map_err(map_local_collab_error)?;
            Some((
                rival.local_claim,
                dohc_engine_storage::hex_sha256(&doc.encode_state_vector()),
            ))
        } else {
            reviewed_local_predecessor(tx, payload, key)?
        };
        let installed = dohc_engine_collab::replace_reviewed_lineage_with_successor_in_tx(
            tx,
            SuccessorReplacement {
                key,
                expected_predecessor_claim_id: &transition.predecessor_claim_id,
                expected_predecessor_state_vector_sha256: &transition
                    .predecessor_state_vector_sha256,
                path: &payload.paths[result.path_ref],
                successor: &successor_base,
                scene_result: scene_result.as_deref(),
                author: SuccessorAuthor {
                    origin_id: Some(&envelope.origin_id),
                    attribution: None,
                    source: Some((&envelope.origin_id, envelope.origin_seq)),
                },
                now_ms,
            },
            reviewed
                .as_ref()
                .map(|(claim, vector)| (claim.as_str(), vector.as_str())),
        )
        .map_err(map_successor_collab_error)?;
        if reviewed.is_some() {
            let review: Option<String> = tx
                .query_row(
                    "SELECT l.open_conflict_id FROM ydoc_inactive_lineages l JOIN conflicts c \
                 ON c.workspace_id=l.workspace_id AND c.conflict_id=l.open_conflict_id \
                 WHERE l.workspace_id=?1 AND l.version_id=?2 AND l.object_id=?3 \
                 AND l.lineage_claim_id=?4 AND c.status='open'",
                    params![
                        key.workspace_id,
                        key.version_id,
                        key.object_id,
                        transition.predecessor_claim_id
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
                 AND object_id=?3 AND lineage_claim_id=?4) AND status='open'",
                params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    transition.predecessor_claim_id,
                    now_ms,
                    successor.result_sha256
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
        let (choice, resolution) = match (payload.resolution, mirrored) {
            (ResolutionV1::KeptCurrent, false) | (ResolutionV1::AppliedIncoming, true) => {
                ("current", "kept-current")
            }
            (ResolutionV1::AppliedIncoming, false) | (ResolutionV1::KeptCurrent, true) => {
                ("incoming", "applied-incoming")
            }
            (ResolutionV1::AppliedMerged, _) => ("merged", "applied-merged"),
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
    let same = |state: &ConflictFileState, head: &HeadV1| {
        state.path == payload.paths[head.path_ref()]
            && match head.present() {
                None => !state.is_present(),
                Some(head) => match head.content_kind {
                    HeadContentKindV1::Text => state.snapshot.as_ref().is_some_and(|snapshot| {
                        snapshot.object_id == head.object_id
                            && snapshot.blob_sha256 == head.blob_sha256
                    }),
                    HeadContentKindV1::Binary => {
                        state.binary_object_id.as_deref() == Some(head.object_id.as_str())
                            && state.binary_sha256.as_deref() == Some(head.blob_sha256.as_str())
                    }
                },
            }
    };
    let mut reviews = Vec::new();
    for conflict_id in ids {
        let Some(row) =
            dohc_engine_domain::load_text_conflict_in_tx(tx, &payload.workspace_id, &conflict_id)
                .map_err(map_local_domain_error)?
        else {
            continue;
        };
        if same(&row.current, &payload.current) && same(&row.incoming, &payload.incoming) {
            reviews.push((conflict_id, false));
        } else if same(&row.current, &payload.incoming) && same(&row.incoming, &payload.current) {
            reviews.push((conflict_id, true));
        }
    }
    Ok(reviews)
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

fn open_divergent_result_review(
    tx: &Transaction<'_>,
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
            return Ok((conflict_id, false));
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
        let (_, live) = classify_imported_head(tx, payload)?;
        let (review_id, _) = open_divergent_result_review(tx, payload, &live)?;
        archive_conflicting_successor(tx, payload, &review_id, envelope.recorded_at_ms)?;
    }
    Ok(payload.paths[payload.result.path_ref()].clone())
}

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
         VALUES (?1,?2,?3,?4,?5,'conflicting-successor',?6,?7,?8,?9,?10,?11,?12,?12,?13)",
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
pub fn prepare_local_conflict_resolve_v1_in_tx(
    tx: &Transaction<'_>,
    input: &ResolveTextConflict,
    conflict: &mut TextConflict,
) -> Result<PreparedLocalConflictResolveV1, SyncError> {
    let reviewed = reviewed_successor(tx, input, conflict)?;
    let conflict = &*conflict;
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
        prepare_local_lineage_in_tx(tx, conflict, &payload, result_text.as_deref(), reviewed)?;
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
            crate::ydoc_apply::retired_lineage_in_tx(tx, key, None)?
                .reinstall_in_tx(tx, key, now_ms)?;
            crate::reconcile_imported_resulting_head_in_tx(
                tx,
                &key.workspace_id,
                &key.version_id,
                &key.object_id,
                crate::ResultingHead::Text { path, text },
                now_ms,
            )?;
            None
        }
    };
    crate::conflict_outbox::persist_local_conflict_resolve_v1_in_tx(
        tx,
        &prepared.built,
        prepared.pre_effect_moment_order,
    )?;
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
    let deferred: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)?;
    if deferred {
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
            let reviewed = reviewed.filter(|_| result_is_same_text_object);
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

fn reviewed_successor(
    tx: &Transaction<'_>,
    input: &ResolveTextConflict,
    conflict: &mut TextConflict,
) -> Result<Option<ReviewedSuccessor>, SyncError> {
    let (object_id, stored_text) = match (
        conflict.current.snapshot.as_ref(),
        conflict.incoming.snapshot.as_ref(),
    ) {
        (Some(current), Some(incoming))
            if current.object_id == incoming.object_id
                && conflict.current.path == conflict.incoming.path =>
        {
            (current.object_id.clone(), incoming.text.clone())
        }
        _ => return Ok(None),
    };
    let key = DocKey::new(
        &conflict.workspace_id,
        &conflict.target_version_id,
        &object_id,
    )
    .map_err(|_| SyncError::InvalidInput {
        reason: "conflict.resolve Y.Doc coordinates are invalid",
    })?;
    let Some(marker) =
        dohc_engine_collab::read_marker_in(tx, &key).map_err(map_local_collab_error)?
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
    let Some((claim, kind, full_state)) = tx
        .query_row(
            "SELECT lineage_claim_id,content_kind,full_state_blob_sha256 \
             FROM ydoc_inactive_lineages \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
               AND open_conflict_id=?4 AND parent_claim_id=?5 \
               AND disposition='conflicting-successor' AND content_kind<>'scene' \
             ORDER BY lineage_claim_id LIMIT 1",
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
                ))
            },
        )
        .optional()
        .map_err(SyncError::corrupt)?
    else {
        return Ok(None);
    };
    let content_kind = ContentKind::parse(&kind).map_err(map_local_collab_error)?;
    if matches!(input.resolution, ResolveConflictKind::ApplyIncoming) && full_state != claim {
        let doc = reviewed_doc(tx, &full_state)?;
        if !doc.has_pending_dependencies() {
            let projection = doc
                .project(content_kind)
                .map_err(map_successor_collab_error)?
                .content;
            let text = if content_kind == ContentKind::Richdoc {
                doc.settled_markdown_source(&projection, || Ok::<_, SyncError>(Some(stored_text)))?
                    .unwrap_or(projection)
            } else {
                projection
            };
            if let Some(incoming) = conflict.incoming.snapshot.as_mut() {
                incoming.blob_sha256 = dohc_engine_storage::hex_sha256(text.as_bytes());
                incoming.text = text;
            }
            return Ok(Some(ReviewedSuccessor {
                claim,
                content_kind,
                doc,
            }));
        }
    }
    Ok(Some(ReviewedSuccessor {
        doc: reviewed_doc(tx, &claim)?,
        claim,
        content_kind,
    }))
}

fn reviewed_doc(tx: &Transaction<'_>, sha: &str) -> Result<dohc_engine_collab::Ydoc, SyncError> {
    let bytes = dohc_engine_storage::get_binary_blob(tx, sha)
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

fn map_local_domain_error(error: dohc_engine_domain::DomainError) -> SyncError {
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
    use std::collections::BTreeMap;

    use serde_json::{Value, json};

    use super::*;
    use dohc_engine_domain::{
        ConflictFileState, ConflictMetadata, ConflictStatus, DeleteTextFile,
        ResolveTextConflictResult, VersionedTextStore, WriteText,
    };
    use dohc_engine_storage::{EngineStore, NoFaults};
    use dohc_engine_testkit::ScratchDir;

    fn canonical_scene(element_id: &str) -> String {
        let source = serde_json::to_string(&json!({
            "type": "excalidraw",
            "version": 2,
            "source": "https://excalidraw.com",
            "elements": [{
                "id": element_id,
                "type": "rectangle",
                "version": 1,
                "versionNonce": 1,
                "isDeleted": false,
                "index": "a0"
            }],
            "appState": {},
            "files": {}
        }))
        .expect("scene source");
        let imported = dohc_engine_collab::import_portable_scene(&source).expect("import scene");
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(&imported.initial_update)
            .expect("apply scene seed");
        doc.project(ContentKind::Scene)
            .expect("project canonical scene")
            .content
    }

    fn canonical_image_scene(element_id: &str) -> String {
        let (seed, bytes) = image_scene_seed(element_id);
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(&seed).expect("apply scene seed");
        doc.fold_scene()
            .portable_json_with_asset_bytes(&BTreeMap::from([("image-file".to_owned(), bytes)]))
            .expect("project canonical scene")
    }

    fn image_scene_seed(element_id: &str) -> (Vec<u8>, Vec<u8>) {
        let source = serde_json::to_string(&json!({
            "type": "excalidraw",
            "version": 2,
            "source": "https://excalidraw.com",
            "elements": [{
                "id": element_id,
                "type": "image",
                "version": 1,
                "versionNonce": 1,
                "isDeleted": false,
                "index": "a0",
                "fileId": "image-file"
            }],
            "appState": {},
            "files": {
                "image-file": {
                    "id": "image-file",
                    "mimeType": "image/png",
                    "created": 10,
                    "dataURL": "data:image/png;base64,AQID"
                }
            }
        }))
        .expect("scene source");
        let imported = dohc_engine_collab::import_portable_scene(&source).expect("import scene");
        let file = imported.files.get("image-file").expect("image file");
        let sha256 = dohc_engine_storage::hex_sha256(&file.bytes);
        let asset_ref = dohc_engine_collab::scene_asset_ref(
            "ws",
            "main",
            "drawing-object",
            &sha256,
            &file.mime_type,
        )
        .expect("asset ref");
        let record =
            dohc_engine_collab::encode_scene_asset_record(&dohc_engine_collab::SceneAsset {
                id: file.id.clone(),
                mime_type: file.mime_type.clone(),
                created: file.created,
                path: asset_ref,
                sha256,
                last_retrieved: file.last_retrieved,
                version: file.version,
            })
            .expect("asset record");
        let asset_update = dohc_engine_collab::encode_scene_asset_records(&BTreeMap::from([(
            "image-file".to_owned(),
            record,
        )]))
        .expect("asset update");
        let seed = dohc_engine_collab::merge_updates(&[imported.initial_update, asset_update])
            .expect("scene seed");
        (seed, file.bytes.clone())
    }

    fn scene_conflict_store(
        current_text: &str,
        incoming_text: &str,
        predecessor_update: Option<&[u8]>,
    ) -> (ScratchDir, EngineStore, DocKey) {
        content_conflict_store(
            current_text,
            incoming_text,
            predecessor_update,
            ContentKind::Scene,
        )
    }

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

    /// Drain the workspace's queued updates of archived lineages, deciding
    /// released protection on fresh tails of `store`.
    fn drain_inactive(
        store: &mut EngineStore,
        faults: &dyn dohc_engine_storage::FaultInjector,
    ) -> Result<Vec<crate::ReplicationRefusal>, SyncError> {
        let tails =
            dohc_engine_collab::live_update_application::ReleasedTails::default().bound_to(store);
        crate::ydoc_apply::drain_inactive_ydoc_updates(
            store,
            crate::ydoc_apply::InactiveScope::Workspace("ws"),
            &tails,
            &mut Vec::new(),
            crate::ydoc_apply::DrainReporting::Returned,
            faults,
        )
        .map(|drained| drained.refusals)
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

    fn open_scene_conflict(
        store: &mut EngineStore,
        conflict_id: &str,
        incoming_text: &str,
        ordinal: i64,
    ) {
        let current = VersionedTextStore::new(store)
            .read_text("ws", "main", "drawing.excalidraw")
            .expect("read current scene")
            .expect("current scene");
        let incoming = TextSnapshot {
            workspace_id: "ws".to_owned(),
            version_id: "peer".to_owned(),
            object_id: "peer-drawing-object".to_owned(),
            path: "drawing.excalidraw".to_owned(),
            text: incoming_text.to_owned(),
            blob_sha256: dohc_engine_storage::hex_sha256(incoming_text.as_bytes()),
            updated_at_ms: ordinal,
            latest_moment_id: format!("moment-incoming-{ordinal}"),
            metadata_origin: "sync".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
        };
        let conflict = TextConflict {
            conflict_id: conflict_id.to_owned(),
            workspace_id: "ws".to_owned(),
            path: "drawing.excalidraw".to_owned(),
            target_version_id: "main".to_owned(),
            source_version_id: "peer".to_owned(),
            created_at_ms: ordinal,
            updated_at_ms: ordinal,
            status: ConflictStatus::Open,
            chosen_from: ConflictChoice::Current,
            resolution: None,
            metadata: ConflictMetadata::origin("sync"),
            base: ConflictFileState::text("drawing.excalidraw", None),
            current: ConflictFileState::text("drawing.excalidraw", Some(current)),
            incoming: ConflictFileState::text("drawing.excalidraw", Some(incoming)),
        };
        store
            .write_with(&NoFaults, |tx| {
                insert_text_conflict_if_absent(tx, &conflict).map(|_| ())
            })
            .expect("open scene conflict");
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
                    prepare_local_conflict_resolve_v1_in_tx(tx, &prepare_input, conflict)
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

    fn copy_resolution_roots(
        sender: &EngineStore,
        receiver: &mut EngineStore,
        built: &BuiltConflictResolveV1,
    ) {
        for sha256 in &built.validated.text_blob_sha256s {
            let text: String = sender
                .read_with(|tx| {
                    tx.query_row("SELECT text FROM blobs WHERE sha256=?1", [sha256], |row| {
                        row.get(0)
                    })
                    .map_err(StorageError::corrupt_public)
                })
                .expect("read replicated text root");
            receiver
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                        params![sha256, i64::try_from(text.len()).unwrap(), text],
                    )
                    .map_err(StorageError::persist_public)?;
                    Ok::<_, StorageError>(())
                })
                .expect("copy replicated text root");
        }
        for sha256 in built
            .validated
            .binary_blob_sha256s
            .iter()
            .chain(&built.validated.ydoc_blob_sha256s)
        {
            let bytes: Vec<u8> = sender
                .read_with(|tx| {
                    tx.query_row(
                        "SELECT bytes FROM binary_blobs WHERE sha256=?1",
                        [sha256],
                        |row| row.get(0),
                    )
                    .map_err(StorageError::corrupt_public)
                })
                .expect("read replicated binary root");
            receiver
                .write_with(&NoFaults, |tx| put_binary_blob(tx, &bytes).map(|_| ()))
                .expect("copy replicated binary root");
        }
    }

    fn scene_asset_head(store: &EngineStore) -> (String, String, String, String) {
        store
            .read_with(|tx| {
                tx.query_row(
                    "SELECT a.path,a.object_id,s.latest_moment_id,s.metadata_origin \
                     FROM path_aliases a JOIN snapshots s ON s.workspace_id=a.workspace_id \
                       AND s.version_id=a.version_id AND s.object_id=a.object_id \
                     WHERE a.workspace_id='ws' AND a.version_id='main' \
                       AND a.path GLOB 'assets/excalidraw/*'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .map_err(StorageError::corrupt_public)
            })
            .expect("read installed scene asset")
    }

    fn delete_scene_asset(store: &mut EngineStore, path: &str, ordinal: i64) {
        VersionedTextStore::new(store)
            .delete_text_file(
                &DeleteTextFile {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    path: path.to_owned(),
                    moment_id: format!("moment-delete-asset-{ordinal}"),
                    request_id: None,
                    metadata_origin: "ydoc".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: ordinal,
                },
                &NoFaults,
            )
            .expect("delete installed scene asset");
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

    #[test]
    fn lane_exported_preimage_has_its_own_path_and_binds_the_ordered_shadows() {
        let context = ConflictResolveEnvelopeContext {
            workspace_id: "workspace-a",
            recorded_at_ms: 21,
        };
        for content_kind in [HeadContentKindV1::Text, HeadContentKindV1::Binary] {
            let mut payload = validate_conflict_resolve_v1(&compact_path_change(), context)
                .unwrap()
                .payload;
            payload.lineage_transition = None;
            payload.paths.push("docs/exported.md".to_owned());
            let mut exported = payload.current.present().unwrap().clone();
            exported.path_ref = 2;
            exported.latest_moment_id = "moment-exported".to_owned();
            exported.blob_sha256 = dohc_engine_storage::hex_sha256(b"last exported text");
            exported.content_kind = content_kind;
            exported.byte_length = 18;
            exported.updated_at_ms = 5;
            payload.exported_before = Some(HeadV1::Present(exported));
            let built = build_conflict_resolve_v1(payload).unwrap();
            let validated = validate_conflict_resolve_v1(&built.value, context).unwrap();
            assert_eq!(validated.shadows[0]["beforePath"], "docs/exported.md");
            let expected_kind = match content_kind {
                HeadContentKindV1::Text => "text",
                HeadContentKindV1::Binary => "binary",
            };
            assert_eq!(validated.shadows[0]["beforeContentKind"], expected_kind);
            let exported_sha = dohc_engine_storage::hex_sha256(b"last exported text");
            assert_eq!(
                validated.text_blob_sha256s.contains(&exported_sha),
                content_kind == HeadContentKindV1::Text
            );
            assert_eq!(
                validated.binary_blob_sha256s.contains(&exported_sha),
                content_kind == HeadContentKindV1::Binary
            );
            assert_eq!(
                validated.shadows[0]["beforeLatestMomentId"],
                "moment-exported"
            );
            assert_eq!(validated.shadows[1]["beforePresent"], "null");
            let mut too_many_paths = built.value;
            too_many_paths["paths"]
                .as_array_mut()
                .unwrap()
                .push(json!("docs/fourth.md"));
            assert!(validate_conflict_resolve_v1(&too_many_paths, context).is_err());
        }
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

    fn split_successor_fixture() -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        let split = dohc_engine_collab::replay_parity::base_splitting_an_emoji_for_test();
        rich_text_successor_merged_with(split)
    }

    fn rich_text_successor_merged_with(
        update: Vec<u8>,
    ) -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        receiver_fixture_shaped(false, ContentKind::Richdoc, |mut successor| {
            let merged =
                dohc_engine_collab::merge_updates(&[successor.update, update]).expect("merge");
            let doc = dohc_engine_collab::Ydoc::wire();
            doc.apply(&merged).expect("the successor applies");
            successor.state_vector = doc.encode_state_vector();
            successor.lineage_claim_id = dohc_engine_storage::hex_sha256(&merged);
            successor.update = merged;
            successor
        })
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
        let build = || fresh_successor_base(&identity, "resolved text");
        let successor = if schema_version == 2 {
            dohc_engine_collab::ydoc::reading_body_sequence_here(build)
        } else {
            build()
        }
        .expect("successor");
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

    fn open_review(
        tx: &Transaction<'_>,
        conflict_id: &str,
        current: ConflictFileState,
        incoming: ConflictFileState,
    ) -> Result<(), SyncError> {
        insert_text_conflict_if_absent(
            tx,
            &TextConflict {
                conflict_id: conflict_id.to_owned(),
                workspace_id: "ws".to_owned(),
                path: "doc.md".to_owned(),
                target_version_id: "main".to_owned(),
                source_version_id: "main".to_owned(),
                created_at_ms: 15,
                updated_at_ms: 15,
                status: ConflictStatus::Open,
                chosen_from: ConflictChoice::Current,
                resolution: None,
                metadata: ConflictMetadata::origin("sync"),
                base: ConflictFileState::text("doc.md", None),
                current,
                incoming,
            },
        )
        .map(drop)
        .map_err(map_local_domain_error)
    }

    fn open_own_review(tx: &Transaction<'_>, payload: &ConflictResolveV1) -> Result<(), SyncError> {
        let mut own_current = conflict_state_from_head(tx, payload, &payload.incoming)?;
        let mut own_incoming = conflict_state_from_head(tx, payload, &payload.current)?;
        for side in [&mut own_current, &mut own_incoming] {
            if let Some(snapshot) = side.snapshot.as_mut() {
                snapshot.latest_moment_id = format!("{}-here", snapshot.latest_moment_id);
            }
        }
        open_review(tx, "own-review", own_current, own_incoming)
    }

    #[test]
    fn a_decision_finds_this_computers_own_review_of_the_same_heads() {
        let (_scratch, mut store, built) = text_keep_receiver_fixture();
        let payload = &built.validated.payload;
        let dohc_engine_storage::TxnOutcome::Committed(reviews) = store
            .write_with(&NoFaults, |tx| {
                let bytes = b"picture bytes".to_vec();
                let sha = put_binary_blob(tx, &bytes)?;
                let binary = ConflictFileState::binary_head(
                    "doc.md",
                    sha,
                    i64::try_from(bytes.len()).unwrap(),
                    "object-picture",
                    "picture-moment",
                    15,
                );
                open_review(tx, "binary-review", binary.clone(), binary)?;
                open_own_review(tx, payload)?;
                local_reviews_of_same_heads(tx, payload)
            })
            .unwrap()
        else {
            panic!("the lookup did not commit");
        };
        assert_eq!(reviews, vec![("own-review".to_owned(), true)]);
    }

    #[derive(Clone, Copy, PartialEq)]
    enum OtherReview {
        SameMerge,
        AnotherMerge,
        PlainNote,
        AnotherFile,
        DiskEdit,
        DiskAfterLive,
        RefusedSettlement,
        OtherLineage,
    }

    fn review_after_decision(case: OtherReview) -> Vec<(String, String, String, Option<String>)> {
        let (_scratch, mut store, built) = text_keep_receiver_fixture();
        let mut payload = built.validated.payload;
        let incoming = format!("moment-{}", "e".repeat(64));
        if case != OtherReview::PlainNote {
            payload.lineage_transition = Some(LineageTransitionV1 {
                predecessor_claim_id: "a".repeat(64),
                predecessor_state_vector_sha256: "a".repeat(64),
                predecessor_delete_set_sha256: "a".repeat(64),
                artifact_preimage_sha256: "a".repeat(64),
                successor: None,
            });
        }
        store
            .write_with(&NoFaults, |tx| {
                let mut merged = conflict_state_from_head(tx, &payload, &payload.current)?;
                let mut other_side = merged.clone();
                if let (Some(merged), Some(other)) =
                    (merged.snapshot.as_mut(), other_side.snapshot.as_mut())
                {
                    merged.latest_moment_id = "merged-here".to_owned();
                    match case {
                        OtherReview::AnotherMerge => merged.blob_sha256 = "c".repeat(64),
                        OtherReview::AnotherFile => merged.object_id = "occupant".to_owned(),
                        _ => {}
                    }
                    other.latest_moment_id = incoming.clone();
                    other.blob_sha256 = "b".repeat(64);
                }
                let settle = |moment: &str, lineage: String, disposition| {
                    let write = json!({"lineageClaimId": lineage, "momentId": moment});
                    ("ydoc.update", write, disposition)
                };
                let moment = |moment: &str| ("moment.append", json!({"momentId": moment}), "applied");
                let live = "a".repeat(64);
                let writes = match case {
                    OtherReview::DiskEdit => vec![
                        settle("settled-before", live, "applied"),
                        moment("settled-before"),
                        moment(&incoming),
                    ],
                    OtherReview::DiskAfterLive => vec![
                        ("ydoc.update", json!({"lineageClaimId": live}), "applied"),
                        moment(&incoming),
                    ],
                    OtherReview::RefusedSettlement => {
                        vec![settle(&incoming, live, "refused"), moment(&incoming)]
                    }
                    OtherReview::OtherLineage => {
                        vec![settle(&incoming, "d".repeat(64), "applied"), moment(&incoming)]
                    }
                    _ => vec![settle(&incoming, live, "applied"), moment(&incoming)],
                };
                for (seq, (kind, mut write, disposition)) in writes.into_iter().enumerate() {
                    write["versionId"] = json!(payload.target_version_id);
                    write["objectId"] = json!(payload.result.present().unwrap().object_id);
                    tx.execute(
                        "INSERT INTO replication_log (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported,apply_disposition) VALUES (?1,'other-computer',?2,?3,?4,0,1,?5)",
                        params![payload.workspace_id, seq as i64, kind, write.to_string(), disposition],
                    )
                    .map_err(SyncError::persist)?;
                }
                open_review(tx, "other-review", merged, other_side)?;
                close_imported_conflict(tx, &payload, false)
            })
            .unwrap();
        store
            .read_with(|conn| {
                conn.prepare(
                    "SELECT conflict_id,status,chosen_from,resolution FROM conflicts WHERE conflict_id='other-review'",
                )?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?
                .collect()
            })
            .unwrap()
    }

    #[test]
    fn a_decision_closes_another_computers_review_of_the_same_merge() {
        assert_eq!(
            review_after_decision(OtherReview::SameMerge),
            vec![(
                "other-review".to_owned(),
                "resolved".to_owned(),
                "current".to_owned(),
                Some("kept-current".to_owned())
            )]
        );
    }

    #[test]
    fn a_decision_leaves_open_a_review_it_did_not_decide() {
        for case in [
            OtherReview::AnotherMerge,
            OtherReview::PlainNote,
            OtherReview::AnotherFile,
            OtherReview::DiskEdit,
            OtherReview::DiskAfterLive,
            OtherReview::RefusedSettlement,
            OtherReview::OtherLineage,
        ] {
            assert_eq!(
                review_after_decision(case)
                    .into_iter()
                    .map(|row| row.1)
                    .collect::<Vec<_>>(),
                vec!["open".to_owned()]
            );
        }
    }

    #[test]
    fn a_revived_decision_closes_each_review_here_with_the_copy_it_kept() {
        let (_scratch, mut store, built) = text_keep_receiver_fixture();
        let payload = &built.validated.payload;
        store
            .write_with(&NoFaults, |tx| {
                open_own_review(tx, payload)?;
                close_imported_conflict(tx, payload, true)
            })
            .unwrap();
        let closed: Vec<(String, String, String)> = store
            .read_with(|conn| {
                conn.prepare("SELECT conflict_id,chosen_from,resolution FROM conflicts ORDER BY 1")?
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect()
            })
            .unwrap();
        let kept = |conflict_id: &str| {
            (
                conflict_id.to_owned(),
                "incoming".to_owned(),
                "applied-incoming".to_owned(),
            )
        };
        assert_eq!(closed, vec![kept(&payload.conflict_id), kept("own-review")]);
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

    fn resolve_text_keep_locally(
        store: &mut EngineStore,
        choice: ResolveConflictKind,
        moment: &str,
    ) -> BuiltConflictResolveV1 {
        let input = text_keep_input(choice, moment);
        let built = RefCell::new(None);
        VersionedTextStore::new(store)
            .resolve_text_conflict_with(
                &input,
                &NoFaults,
                |tx, conflict, _| {
                    prepare_local_conflict_resolve_v1_in_tx(tx, &input, conflict)
                        .map_err(sync_as_domain)
                },
                |tx, result, prepared| {
                    *built.borrow_mut() = Some(prepared.built.clone());
                    commit_local_conflict_resolve_v1_in_tx(tx, &prepared, result)
                        .map(drop)
                        .map_err(sync_as_domain)
                },
            )
            .unwrap();
        built.into_inner().unwrap()
    }

    #[test]
    fn text_keep_offline_decisions_preserve_different_results_and_converge_equal_results() {
        for scenario in ["both-keep", "keep-incoming", "same-merged"] {
            let (_left_scratch, mut left, fixture) = text_keep_receiver_fixture();
            let (_right_scratch, mut right, _) = text_keep_receiver_fixture();
            VersionedTextStore::new(&mut right)
                .write_text(
                    &WriteText {
                        workspace_id: "ws".to_owned(),
                        version_id: "main".to_owned(),
                        object_id: "object-a".to_owned(),
                        path: "doc.md".to_owned(),
                        text: "resolved text".to_owned(),
                        moment_id: "resolver-head".to_owned(),
                        metadata_origin: "sync".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 15,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .unwrap();
            right
                .write_with(&NoFaults, |tx| {
                    let payload = &fixture.validated.payload;
                    let mut row =
                        dohc_engine_domain::load_text_conflict_in_tx(tx, "ws", "conflict-1")
                            .map_err(map_local_domain_error)?
                            .unwrap();
                    row.current = conflict_state_from_head(tx, payload, &payload.current)?;
                    row.incoming = conflict_state_from_head(tx, payload, &payload.incoming)?;
                    tx.execute("DELETE FROM conflicts", []).unwrap();
                    insert_text_conflict_if_absent(tx, &row).map_err(map_local_domain_error)?;
                    Ok::<_, SyncError>(())
                })
                .unwrap();
            let (left_choice, right_choice) = match scenario {
                "both-keep" => (
                    ResolveConflictKind::KeepCurrent,
                    ResolveConflictKind::KeepCurrent,
                ),
                "keep-incoming" => (
                    ResolveConflictKind::KeepCurrent,
                    ResolveConflictKind::ApplyIncoming,
                ),
                _ => (
                    ResolveConflictKind::ApplyMerged {
                        text: "agreed".to_owned(),
                    },
                    ResolveConflictKind::ApplyMerged {
                        text: "agreed".to_owned(),
                    },
                ),
            };
            let left_result = resolve_text_keep_locally(&mut left, left_choice, "left-result");
            let right_result = resolve_text_keep_locally(&mut right, right_choice, "right-result");
            copy_resolution_roots(&left, &mut right, &left_result);
            copy_resolution_roots(&right, &mut left, &right_result);
            import_text_keep(&mut left, &right_result);
            import_text_keep(&mut right, &left_result);
            if scenario == "both-keep" {
                for (store, own, other) in [
                    (&mut left, "current text", "resolved text"),
                    (&mut right, "resolved text", "current text"),
                ] {
                    assert_eq!(text_keep_head(store).text, own);
                    assert_eq!(text_keep_open_rows(store), 1);
                    let sides: (String, String) = store.read_with(|conn| conn.query_row(
                        "SELECT c.text,i.text FROM conflicts r JOIN blobs c ON c.sha256=r.current_blob_sha256 JOIN blobs i ON i.sha256=r.incoming_blob_sha256 WHERE r.status='open'", [],
                        |row| Ok((row.get(0)?, row.get(1)?)))).unwrap();
                    assert_eq!(sides, (own.to_owned(), other.to_owned()));
                }
            } else {
                let expected = if scenario == "keep-incoming" {
                    "current text"
                } else {
                    "agreed"
                };
                for store in [&mut left, &mut right] {
                    assert_eq!(text_keep_head(store).text, expected);
                    assert_eq!(text_keep_open_rows(store), 0);
                }
            }
        }
    }

    fn path_change_receiver_fixture() -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        path_changed(receiver_fixture())
    }

    /// The receiver's resolution, moved to `moved.md`.
    fn path_changed(
        (scratch, store, key, built): (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1),
    ) -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        let mut payload = built.validated.payload;
        payload.paths.push("moved.md".to_owned());
        let mut result = payload.result.clone();
        match &mut result {
            HeadV1::Present(result) => result.path_ref = 1,
            HeadV1::Absent { .. } => unreachable!("receiver result is present"),
        }
        payload.incoming = result.clone();
        payload.result = result;
        payload.effects = vec![
            EffectV1 {
                kind: EffectKindV1::Delete,
                moment_id: "moment-delete".to_owned(),
                payload_sha256: String::new(),
            },
            EffectV1 {
                kind: EffectKindV1::Write,
                moment_id: "moment-result".to_owned(),
                payload_sha256: String::new(),
            },
        ];
        let built = build_conflict_resolve_v1(payload).expect("path-change carrier");
        (scratch, store, key, built)
    }
    fn absent_result_receiver_fixture() -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1)
    {
        absent_result(receiver_fixture())
    }

    /// The receiver's resolution, with the page deleted.
    fn absent_result(
        (scratch, store, key, built): (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1),
    ) -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        let mut payload = built.validated.payload;
        payload.incoming = HeadV1::Absent { path_ref: 0 };
        payload.result = HeadV1::Absent { path_ref: 0 };
        payload.effect_context.result_object_created_at_ms = None;
        payload.effects = vec![EffectV1 {
            kind: EffectKindV1::Delete,
            moment_id: "moment-delete".to_owned(),
            payload_sha256: String::new(),
        }];
        payload
            .lineage_transition
            .as_mut()
            .expect("lineage transition")
            .successor = None;
        let built = build_conflict_resolve_v1(payload).expect("absent-result carrier");
        (scratch, store, key, built)
    }

    fn binary_result_receiver_fixture() -> (
        ScratchDir,
        EngineStore,
        DocKey,
        BuiltConflictResolveV1,
        Vec<u8>,
    ) {
        let (scratch, store, key, built) = receiver_fixture();
        let bytes = b"\0resolved binary\xff".to_vec();
        let binary_sha = store.put_binary_blob(&bytes).expect("binary result blob");
        let mut payload = built.validated.payload;
        let result = HeadV1::Present(PresentHeadV1 {
            path_ref: 0,
            object_id: "object-a".to_owned(),
            latest_moment_id: "moment-result".to_owned(),
            content_kind: HeadContentKindV1::Binary,
            blob_sha256: binary_sha,
            byte_length: i64::try_from(bytes.len()).expect("binary length"),
            updated_at_ms: 21,
        });
        payload.incoming = result.clone();
        payload.result = result;
        payload.effects = vec![EffectV1 {
            kind: EffectKindV1::Write,
            moment_id: "moment-result".to_owned(),
            payload_sha256: String::new(),
        }];
        payload
            .lineage_transition
            .as_mut()
            .expect("lineage transition")
            .successor = None;
        let built = build_conflict_resolve_v1(payload).expect("binary-result carrier");
        (scratch, store, key, built, bytes)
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

    fn matching_keep_current_result(expected: &ConflictResolveV1) -> ResolveTextConflictResult {
        let current_sha = dohc_engine_storage::hex_sha256(b"current text");
        let current = dohc_engine_domain::TextSnapshot {
            workspace_id: "ws".to_owned(),
            version_id: "main".to_owned(),
            object_id: "object-a".to_owned(),
            path: "doc.md".to_owned(),
            text: "current text".to_owned(),
            blob_sha256: current_sha,
            updated_at_ms: 10,
            latest_moment_id: "moment-current".to_owned(),
            metadata_origin: "sync".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
        };
        ResolveTextConflictResult {
            conflict: TextConflict {
                conflict_id: expected.conflict_id.clone(),
                workspace_id: expected.workspace_id.clone(),
                path: "doc.md".to_owned(),
                target_version_id: expected.target_version_id.clone(),
                source_version_id: expected.source_version_id.clone(),
                created_at_ms: 11,
                updated_at_ms: expected.effect_context.recorded_at_ms,
                status: ConflictStatus::Resolved,
                chosen_from: ConflictChoice::Current,
                resolution: Some(ConflictResolution::KeptCurrent),
                metadata: ConflictMetadata::origin("sync"),
                base: ConflictFileState::text("doc.md", None),
                current: ConflictFileState::text("doc.md", Some(current)),
                incoming: ConflictFileState::text("doc.md", None),
            },
            write: None,
            delete: None,
            binary_write: None,
        }
    }

    fn keep_current_expected() -> ConflictResolveV1 {
        let current_sha = dohc_engine_storage::hex_sha256(b"current text");
        let current = HeadV1::Present(PresentHeadV1 {
            path_ref: 0,
            object_id: "object-a".to_owned(),
            latest_moment_id: "moment-current".to_owned(),
            content_kind: HeadContentKindV1::Text,
            blob_sha256: current_sha,
            byte_length: 12,
            updated_at_ms: 10,
        });
        ConflictResolveV1 {
            workspace_id: "ws".to_owned(),
            conflict_id: "conflict-1".to_owned(),
            chosen_from: ResolveChoiceV1::Current,
            resolution: ResolutionV1::KeptCurrent,
            target_version_id: "main".to_owned(),
            source_version_id: "peer".to_owned(),
            paths: vec!["doc.md".to_owned()],
            current: current.clone(),
            incoming: HeadV1::Absent { path_ref: 0 },
            result: current,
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
            effects: Vec::new(),
            lineage_transition: None,
            exported_before: None,
        }
    }

    #[test]
    fn an_engine_that_does_not_read_format_two_refuses_to_resolve_a_format_two_note() {
        use yrs::{Map as _, ReadTxn as _, Transact as _};
        let current = "Current text
";
        let (_scratch, mut store, key) =
            dohc_engine_collab::ydoc::reading_body_sequence_here(|| {
                let marked = yrs::Doc::new();
                let meta = marked.get_or_insert_map("meta");
                meta.insert(&mut marked.transact_mut(), "schemaVersion", 2.0);
                let doc = dohc_engine_collab::Ydoc::wire();
                doc.apply(
                    &marked
                        .transact()
                        .encode_state_as_update_v1(&yrs::StateVector::default()),
                )
                .expect("format 2");
                doc.rewrite_content_to_markdown_for_fold(ContentKind::Richdoc, current)
                    .expect("format-2 note");
                assert_eq!(doc.note_schema_version(), 2);
                content_conflict_store(
                    current,
                    "Incoming text
",
                    Some(&doc.encode_full_state()),
                    ContentKind::Richdoc,
                )
            });
        let state = |store: &EngineStore| {
            let marker = dohc_engine_collab::read_marker(store, &key)
                .unwrap()
                .unwrap();
            let note = dohc_engine_collab::load_persisted(store, &key)
                .unwrap()
                .unwrap();
            (marker.lineage_claim_id, note.doc.encode_full_state())
        };
        let before = state(&store);
        let result = try_resolve_content_conflict(
            &mut store,
            "document-conflict",
            "document-object",
            20,
            None,
        );
        assert!(
            matches!(
                result,
                Err(dohc_engine_domain::DomainError::InvalidInput {
                    reason: "ydoc-note-uses-a-newer-body-format"
                })
            ),
            "{result:?}"
        );
        assert_eq!(state(&store), before);
    }

    #[test]
    fn same_path_scene_resolution_installs_an_exact_scene_successor() {
        let current_text = canonical_scene("current-box");
        let incoming_text = canonical_image_scene("incoming-image");
        let (_scratch, mut store, key) = scene_conflict_store(&current_text, &incoming_text, None);
        let predecessor_claim = dohc_engine_collab::read_marker(&store, &key)
            .expect("read predecessor marker")
            .and_then(|marker| marker.lineage_claim_id)
            .expect("predecessor claim");
        let predecessor_update = store
            .get_binary_blob(&predecessor_claim)
            .expect("read predecessor update")
            .expect("predecessor update");
        let built = resolve_content_conflict(&mut store, "scene-conflict", "drawing-object", 20);
        assert!(matches!(
            built
                .validated
                .payload
                .lineage_transition
                .as_ref()
                .and_then(|transition| transition.successor.as_ref())
                .map(|successor| successor.content_kind),
            Some(SuccessorContentKindV1::Scene)
        ));
        let marker = dohc_engine_collab::read_marker(&store, &key)
            .expect("read scene marker")
            .expect("scene successor marker");
        assert_eq!(marker.content_kind, ContentKind::Scene);
        let loaded = dohc_engine_collab::load_persisted(&store, &key)
            .expect("load scene successor")
            .expect("active scene successor");
        assert_eq!(
            store
                .read_with(|tx| crate::project_ydoc_with_store(
                    tx,
                    &key,
                    &loaded.doc,
                    ContentKind::Scene,
                ))
                .expect("project resolved scene")
                .content,
            incoming_text,
        );
        assert!(incoming_text.contains("data:image/png;base64,AQID"));

        let (_receiver_scratch, mut receiver, receiver_key) =
            scene_conflict_store(&current_text, &incoming_text, Some(&predecessor_update));
        copy_resolution_roots(&store, &mut receiver, &built);
        let replicated = ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "ws".to_owned(),
            origin_id: "resolution-peer".to_owned(),
            origin_seq: 0,
            relay_seq: None,
            op_kind: "conflict.resolve".to_owned(),
            payload: built.value,
            recorded_at_ms: 20,
        };
        let applied = crate::apply_replication_envelope(
            &mut receiver,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &replicated,
            &NoFaults,
            &crate::NoLiveLeases,
        );
        assert!(
            matches!(
                applied,
                Ok(crate::ApplyOutcome {
                    primary: crate::ApplyDisposition::Applied(_),
                    refusals: ref outcome_refusals,
                    sharing_declined: ref outcome_sharing_declined,
                }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
            ),
            "scene resolution replay failed: {applied:?}",
        );
        assert_eq!(
            dohc_engine_collab::read_marker(&receiver, &receiver_key)
                .expect("read replayed scene marker")
                .and_then(|marker| marker.lineage_claim_id),
            Some(loaded.marker.lineage_claim_id.expect("exact scene claim")),
            "replication installs the exact scene successor",
        );
        let replayed = dohc_engine_collab::load_persisted(&receiver, &receiver_key)
            .expect("load replayed scene successor")
            .expect("active replayed scene successor");
        assert_eq!(
            receiver
                .read_with(|tx| crate::project_ydoc_with_store(
                    tx,
                    &receiver_key,
                    &replayed.doc,
                    ContentKind::Scene,
                ))
                .expect("project replayed scene")
                .content,
            incoming_text,
        );

        let first_sender_asset = scene_asset_head(&store);
        let first_receiver_asset = scene_asset_head(&receiver);
        assert_eq!(first_receiver_asset, first_sender_asset);
        assert_eq!(first_sender_asset.3, "ydoc");
        delete_scene_asset(&mut store, &first_sender_asset.0, 30);
        delete_scene_asset(&mut receiver, &first_receiver_asset.0, 30);

        open_scene_conflict(&mut store, "scene-conflict-reinstall", &incoming_text, 31);
        open_scene_conflict(
            &mut receiver,
            "scene-conflict-reinstall",
            &incoming_text,
            31,
        );
        let reinstall =
            resolve_content_conflict(&mut store, "scene-conflict-reinstall", "drawing-object", 32);
        let second_sender_asset = scene_asset_head(&store);
        assert_eq!(second_sender_asset.0, first_sender_asset.0);
        assert_ne!(second_sender_asset.1, first_sender_asset.1);
        assert_ne!(second_sender_asset.2, first_sender_asset.2);
        assert_eq!(second_sender_asset.3, "ydoc");

        copy_resolution_roots(&store, &mut receiver, &reinstall);
        let replayed_reinstall = ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "ws".to_owned(),
            origin_id: "resolution-peer".to_owned(),
            origin_seq: 1,
            relay_seq: None,
            op_kind: "conflict.resolve".to_owned(),
            payload: reinstall.value,
            recorded_at_ms: 32,
        };
        let applied = crate::apply_replication_envelope(
            &mut receiver,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &replayed_reinstall,
            &NoFaults,
            &crate::NoLiveLeases,
        );
        assert!(
            matches!(
                applied,
                Ok(crate::ApplyOutcome {
                    primary: crate::ApplyDisposition::Applied(_),
                    refusals: ref outcome_refusals,
                    sharing_declined: ref outcome_sharing_declined,
                }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
            ),
            "scene asset reinstall replay failed: {applied:?}",
        );
        assert_eq!(scene_asset_head(&receiver), second_sender_asset);
        for (store, key) in [(&store, &key), (&receiver, &receiver_key)] {
            let loaded = dohc_engine_collab::load_persisted(store, key)
                .expect("load reinstalled scene successor")
                .expect("active reinstalled scene successor");
            assert_eq!(
                store
                    .read_with(|tx| crate::project_ydoc_with_store(
                        tx,
                        key,
                        &loaded.doc,
                        ContentKind::Scene,
                    ))
                    .expect("project reinstalled scene")
                    .content,
                incoming_text,
            );
        }
    }

    #[test]
    fn a_reviewed_drawing_successor_installs_from_the_portable_drawing() {
        let current_text = canonical_scene("current-box");
        let incoming_text = canonical_image_scene("incoming-image");
        let (_scratch, mut store, key) = scene_conflict_store(&current_text, &incoming_text, None);
        let local_claim = dohc_engine_collab::read_marker(&store, &key)
            .expect("read local marker")
            .and_then(|marker| marker.lineage_claim_id)
            .expect("local claim");
        let (reviewed, _) = image_scene_seed("incoming-image");
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(&reviewed).expect("apply reviewed drawing");
        store
            .write_with(&NoFaults, |tx| {
                let claim = dohc_engine_storage::put_binary_blob(tx, &reviewed)?;
                let vector = dohc_engine_storage::put_binary_blob(tx, &doc.encode_state_vector())?;
                tx.execute(
                    "UPDATE conflicts SET incoming_object_id='drawing-object' \
                     WHERE conflict_id='scene-conflict'",
                    [],
                )
                .map_err(StorageError::corrupt_public)?;
                tx.execute(
                    "INSERT INTO ydoc_inactive_lineages (workspace_id,version_id,object_id, \
                     lineage_claim_id,parent_claim_id,disposition,content_kind,path,epoch_tag, \
                     full_state_blob_sha256,state_vector_blob_sha256,open_conflict_id, \
                     recorded_at_ms,updated_at_ms) VALUES ('ws','main','drawing-object',?1,?2, \
                     'conflicting-successor','scene','drawing.excalidraw',?3,?1,?4, \
                     'scene-conflict',12,12)",
                    params![claim, local_claim, "e".repeat(64), vector],
                )
                .map_err(StorageError::corrupt_public)?;
                Ok::<_, StorageError>(())
            })
            .expect("archive reviewed drawing");
        let built = resolve_content_conflict(&mut store, "scene-conflict", "drawing-object", 20);
        assert_eq!(
            built
                .validated
                .payload
                .lineage_transition
                .as_ref()
                .map(|transition| transition.predecessor_claim_id.as_str()),
            Some(local_claim.as_str())
        );
        let loaded = dohc_engine_collab::load_persisted(&store, &key)
            .expect("load drawing successor")
            .expect("active drawing successor");
        assert_eq!(
            store
                .read_with(|tx| crate::project_ydoc_with_store(
                    tx,
                    &key,
                    &loaded.doc,
                    ContentKind::Scene,
                ))
                .expect("project resolved drawing")
                .content,
            incoming_text,
        );
    }

    fn open_conflict_ids(store: &EngineStore) -> Vec<String> {
        store
            .read_with(|conn| {
                conn.prepare("SELECT conflict_id FROM conflicts WHERE status='open'")?
                    .query_map([], |row| row.get(0))?
                    .collect::<Result<Vec<String>, _>>()
            })
            .expect("open conflicts")
    }

    fn local_claim(store: &EngineStore, key: &DocKey) -> String {
        dohc_engine_collab::read_marker(store, key)
            .expect("read marker")
            .and_then(|marker| marker.lineage_claim_id)
            .expect("local claim")
    }

    #[test]
    fn an_applied_review_of_an_unedited_raw_html_note_keeps_its_bytes_and_is_adopted() {
        const CURRENT: &str = "Current note.\n";
        const HTML: &str = "<div>Source meaning stays in this file</div>\n";
        let (_a_scratch, mut a, key) =
            content_conflict_store(CURRENT, HTML, None, ContentKind::Richdoc);
        let predecessor = a
            .get_binary_blob(&local_claim(&a, &key))
            .expect("read predecessor")
            .expect("predecessor");
        let built = resolve_content_conflict(&mut a, "document-conflict", "document-object", 20);
        let (_b_scratch, mut b, _) =
            content_conflict_store(CURRENT, HTML, Some(&predecessor), ContentKind::Richdoc);
        b.write_with(&NoFaults, |tx| {
            tx.execute(
                "DELETE FROM conflicts WHERE conflict_id='document-conflict'",
                [],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("B never saw A's conflict");
        VersionedTextStore::new(&mut b)
            .write_text(
                &WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "document-object".to_owned(),
                    path: "doc.md".to_owned(),
                    text: "Edited on B.\n".to_owned(),
                    moment_id: "moment-b-edit".to_owned(),
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 15,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("edit on B");
        copy_resolution_roots(&a, &mut b, &built);
        import_text_keep(&mut b, &built);
        let [review] = open_conflict_ids(&b).try_into().expect("one review on B");
        let answer = resolve_content_conflict(&mut b, &review, "document-object", 30);
        let file = |store: &mut EngineStore| {
            VersionedTextStore::new(store)
                .read_text("ws", "main", "doc.md")
                .expect("read file")
                .expect("file")
                .text
        };
        assert_eq!(file(&mut b), HTML);
        copy_resolution_roots(&b, &mut a, &answer);
        import_text_keep(&mut a, &answer);
        assert_eq!(open_conflict_ids(&a), Vec::<String>::new());
        assert_eq!(local_claim(&a, &key), local_claim(&b, &key));
        assert_eq!(file(&mut a), HTML);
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
                let reviewed = reviewed_successor(tx, &input, conflict);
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
    fn signed_out_agent_resolution_preserves_local_history_and_syncs_without_installation_id() {
        let current_text = canonical_scene("current");
        let incoming_text = canonical_scene("incoming");
        for person_id in ["local:installation", "account-person"] {
            let (_scratch, mut sender, key) =
                scene_conflict_store(&current_text, &incoming_text, None);
            let predecessor_claim = dohc_engine_collab::read_marker(&sender, &key)
                .unwrap()
                .unwrap()
                .lineage_claim_id
                .unwrap();
            let predecessor_update = sender.get_binary_blob(&predecessor_claim).unwrap().unwrap();
            let (_peer_scratch, mut receiver, _peer_key) =
                scene_conflict_store(&current_text, &incoming_text, Some(&predecessor_update));
            let authors = json!([{
                "kind": "agent", "agentId": "agent-1",
                "onBehalfOf": person_id, "agentRunId": "run-1"
            }]);
            let built = resolve_content_conflict_with_author(
                &mut sender,
                "scene-conflict",
                "drawing-object",
                20,
                Some(authors.to_string()),
            );
            let expected_person = crate::outbound::relay_person_id(person_id);
            assert_eq!(
                built.value["effectContext"]["author"]["onBehalfOf"],
                json!(expected_person)
            );
            let history = VersionedTextStore::new(&mut sender)
                .get_moment("ws", "moment-resolved-20")
                .unwrap()
                .unwrap();
            assert_eq!(
                serde_json::from_str::<Value>(history.author_json.as_deref().unwrap()).unwrap(),
                authors
            );
            for shadow in &built.validated.shadows {
                assert_eq!(
                    shadow["authors"][0].get("onBehalfOf"),
                    expected_person.map(|id| json!(id)).as_ref()
                );
                assert_eq!(shadow["authors"][0]["agentId"], "agent-1");
            }
            copy_resolution_roots(&sender, &mut receiver, &built);
            let mut parent = imported_envelope(0, "conflict.resolve", built.value);
            parent.recorded_at_ms = 20;
            crate::apply_replication_envelope(
                &mut receiver,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &parent,
                &NoFaults,
                &crate::NoLiveLeases,
            )
            .expect("peer accepts the agent's resolution");
            assert_eq!(
                VersionedTextStore::new(&mut receiver)
                    .read_text("ws", "main", "drawing.excalidraw")
                    .unwrap()
                    .unwrap()
                    .text,
                incoming_text
            );
        }
    }

    #[test]
    fn local_result_verifier_rejects_open_or_misbound_conflict_result() {
        let (_scratch, mut store, _key, _built) = receiver_fixture();
        let expected = keep_current_expected();
        let matching = matching_keep_current_result(&expected);
        store
            .write_with(&NoFaults, |tx| {
                verify_local_result_in_tx(tx, &expected, &matching)?;

                let mut open = matching.clone();
                open.conflict.status = ConflictStatus::Open;
                verify_local_result_in_tx(tx, &expected, &open)
                    .expect_err("an open result must not pass resolved-result verification");

                for field in ["workspace", "conflict", "target", "source", "updated-at"] {
                    let mut altered = matching.clone();
                    match field {
                        "workspace" => altered.conflict.workspace_id = "other-workspace".to_owned(),
                        "conflict" => altered.conflict.conflict_id = "other-conflict".to_owned(),
                        "target" => altered.conflict.target_version_id = "other-target".to_owned(),
                        "source" => altered.conflict.source_version_id = "other-source".to_owned(),
                        "updated-at" => altered.conflict.updated_at_ms += 1,
                        _ => unreachable!(),
                    }
                    verify_local_result_in_tx(tx, &expected, &altered)
                        .expect_err("a misbound result must not pass preflight verification");
                }
                Ok::<_, SyncError>(())
            })
            .expect("verify result bindings");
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
    fn mismatched_and_nonadjacent_tagged_children_hard_fail_without_advancing_their_coordinate() {
        let (_scratch, mut mismatch_store, _key, built) = receiver_fixture();
        let parent = imported_envelope(0, "conflict.resolve", built.value.clone());
        crate::apply_replication_envelope(
            &mut mismatch_store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &parent,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("apply mismatch parent");
        let mut mismatched = built.validated.shadows[0].clone();
        mismatched["metadata"]["summary"] = json!("tampered");
        let child = imported_envelope(1, "moment.append", mismatched);
        assert!(matches!(
            crate::apply_replication_envelope(
                &mut mismatch_store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &child,
                &NoFaults,
                &crate::NoLiveLeases,
            ),
            Err(SyncError::CoordinateDiverged)
        ));
        assert_eq!(
            crate::read_replication_acked_seq(&mismatch_store, "ws", "peer").expect("mismatch ack"),
            0
        );

        let (_scratch, mut nonadjacent_store, _key, built) = receiver_fixture();
        let parent = imported_envelope(0, "conflict.resolve", built.value.clone());
        crate::apply_replication_envelope(
            &mut nonadjacent_store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &parent,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("apply nonadjacent parent");
        let intervening = imported_envelope(1, "future.operation", json!({"ignored": true}));
        assert!(matches!(
            crate::apply_replication_envelope(
                &mut nonadjacent_store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &intervening,
                &NoFaults,
                &crate::NoLiveLeases,
            ),
            Ok(crate::ApplyOutcome {
                primary: crate::ApplyDisposition::Refused(_),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
        let child = imported_envelope(2, "moment.append", built.validated.shadows[0].clone());
        assert!(matches!(
            crate::apply_replication_envelope(
                &mut nonadjacent_store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &child,
                &NoFaults,
                &crate::NoLiveLeases,
            ),
            Err(SyncError::CoordinateDiverged)
        ));
        assert_eq!(
            crate::read_replication_acked_seq(&nonadjacent_store, "ws", "peer")
                .expect("nonadjacent ack"),
            1
        );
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
    fn path_change_reports_delete_then_write_on_first_delivery_and_replays_record_only() {
        let (_scratch, mut store, _key, built) = path_change_receiver_fixture();
        let parent = imported_envelope(0, "conflict.resolve", built.value.clone());
        crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &parent,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("apply path-change parent");
        let changes = crate::conflict_apply::redelivered_materialization_changes(&store, &parent)
            .expect("first-delivery materialization changes");
        assert_eq!(
            changes
                .iter()
                .map(|change| (change.operation, change.path.as_str()))
                .collect::<Vec<_>>(),
            [("delete", "doc.md"), ("write", "moved.md")]
        );
        let text = VersionedTextStore::new(&mut store);
        assert!(
            text.read_text("ws", "main", "doc.md")
                .expect("old path")
                .is_none()
        );
        assert_eq!(
            text.read_text("ws", "main", "moved.md")
                .expect("moved path")
                .expect("moved result")
                .text,
            "resolved text"
        );
        let moments_before: i64 = store
            .read_with(|conn| conn.query_row("SELECT COUNT(*) FROM moments", [], |row| row.get(0)))
            .expect("moments before replay");
        let mut replay = imported_envelope(0, "conflict.resolve", built.value.clone());
        replay.origin_id = "other-peer".to_owned();
        assert!(matches!(
            crate::apply_replication_envelope(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &replay,
                &NoFaults,
                &crate::NoLiveLeases,
            ),
            Ok(crate::ApplyOutcome {
                primary: crate::ApplyDisposition::Applied(_),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
        let moments_after: i64 = store
            .read_with(|conn| conn.query_row("SELECT COUNT(*) FROM moments", [], |row| row.get(0)))
            .expect("moments after replay");
        assert_eq!(moments_after, moments_before);
        let (open_reviews, conflicting_successors): (i64, i64) = store
            .read_with(|conn| {
                Ok::<_, rusqlite::Error>((
                    conn.query_row(
                        "SELECT COUNT(*) FROM conflicts WHERE workspace_id='ws' AND status='open'",
                        [],
                        |row| row.get(0),
                    )?,
                    conn.query_row(
                        "SELECT COUNT(*) FROM ydoc_inactive_lineages WHERE workspace_id='ws' \
                         AND disposition='conflicting-successor'",
                        [],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("path replay disposition");
        assert_eq!(
            (open_reviews, conflicting_successors),
            (0, 0),
            "an already-applied move must not be reclassified as divergence",
        );
    }

    #[test]
    fn missing_inactive_update_blob_is_reported_without_deleting_the_queue_row() {
        let (_scratch, mut store, key, built) = receiver_fixture();
        let old = dohc_engine_collab::load_persisted(&store, &key)
            .unwrap()
            .unwrap();
        let claim = old.marker.lineage_claim_id.unwrap();
        crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &imported_envelope(0, "conflict.resolve", built.value),
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .unwrap();
        let sha = store
            .put_binary_blob(&old.doc.plaintext_insert(0, "late "))
            .unwrap();
        let mut op = imported_envelope(
            1,
            "ydoc.update",
            json!({"versionId":"main","objectId":"object-a","path":"doc.md",
            "contentKind":"plaintext","updateBlobSha256":sha,"lineageClaimId":claim,"isBaseState":false}),
        );
        op.relay_seq = Some(2);
        crate::router::apply_replication_envelope_in_batch(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &op,
            &NoFaults,
            &crate::NoLiveLeases,
            true,
            None,
            &Default::default(),
        )
        .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute("DELETE FROM binary_blobs WHERE sha256=?1", [&sha])
                    .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        assert!(matches!(
            drain_inactive(&mut store, &NoFaults),
            Err(SyncError::BlobInvalid)
        ));
        let queued: i64 = store
            .read_with(|conn| {
                conn.query_row("SELECT COUNT(*) FROM ydoc_deferred_updates", [], |row| {
                    row.get(0)
                })
            })
            .unwrap();
        assert_eq!(queued, 1);
    }

    #[test]
    fn inactive_updates_follow_relay_order_across_origins() {
        let (_scratch, mut store, key, built) = receiver_fixture();
        let old = dohc_engine_collab::load_persisted(&store, &key)
            .unwrap()
            .unwrap();
        let claim = old.marker.lineage_claim_id.unwrap();
        crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &imported_envelope(0, "conflict.resolve", built.value),
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .unwrap();
        let first = old.doc.plaintext_insert(0, "first ");
        let second_machine = dohc_engine_collab::Ydoc::wire();
        second_machine.apply(&old.doc.encode_full_state()).unwrap();
        let second = second_machine.plaintext_insert(0, "second ");
        for (index, (origin, update)) in [("z-first", first), ("a-second", second)]
            .into_iter()
            .enumerate()
        {
            let sha = store.put_binary_blob(&update).unwrap();
            let op = ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: "ws".into(),
                origin_id: origin.into(),
                origin_seq: 0,
                relay_seq: Some(100 + index as i64),
                op_kind: "ydoc.update".into(),
                recorded_at_ms: 30,
                payload: json!({"versionId":"main","objectId":"object-a","path":"doc.md","contentKind":"plaintext",
                    "updateBlobSha256":sha,"lineageClaimId":claim,"isBaseState":false}),
            };
            crate::router::apply_replication_envelope_in_batch(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &op,
                &NoFaults,
                &crate::NoLiveLeases,
                true,
                None,
                &Default::default(),
            )
            .unwrap();
        }
        assert!(drain_inactive(&mut store, &NoFaults).unwrap().is_empty());
        let text: String = store.read_with(|conn| conn.query_row(
            "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.object_id LIKE 'ydoc-recovery-object-%'",
            [], |row| row.get(0))).unwrap();
        assert_eq!(text, second_machine.plaintext_string());
    }

    #[test]
    fn rejected_last_archive_update_does_not_hide_an_oversized_projection_refusal() {
        let (_scratch, mut store, key, built) = receiver_fixture();
        let old = dohc_engine_collab::load_persisted(&store, &key)
            .unwrap()
            .unwrap();
        let claim = old.marker.lineage_claim_id.unwrap();
        let mut poison = old.doc.encode_full_state();
        let offset = poison
            .windows(12)
            .position(|bytes| bytes == b"current text")
            .unwrap();
        poison[offset..offset + 12].copy_from_slice(b"corrupt text");
        crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &imported_envelope(0, "conflict.resolve", built.value),
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .unwrap();
        let oversized = old
            .doc
            .plaintext_insert(0, &"x".repeat(dohc_engine_domain::MAX_TEXT_BYTES));
        for (seq, bytes) in [oversized, poison].into_iter().enumerate() {
            let sha = store.put_binary_blob(&bytes).unwrap();
            let op = ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: "ws".into(),
                origin_id: "archive-rejections".into(),
                origin_seq: seq as i64,
                relay_seq: Some(100 + seq as i64),
                op_kind: "ydoc.update".into(),
                recorded_at_ms: 30 + seq as i64,
                payload: json!({"versionId":"main","objectId":"object-a","path":"doc.md","contentKind":"plaintext",
                    "updateBlobSha256":sha,"lineageClaimId":claim,"isBaseState":false}),
            };
            crate::router::apply_replication_envelope_in_batch(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &op,
                &NoFaults,
                &crate::NoLiveLeases,
                true,
                None,
                &Default::default(),
            )
            .unwrap();
        }
        let refusals = drain_inactive(&mut store, &NoFaults).unwrap();
        assert_eq!(refusals.len(), 2);
        assert_eq!(refusals[0].origin_seq, 0);
        assert_eq!(refusals[1].origin_seq, 1);
        assert!(refusals[1].reason.message().contains("replay validation"));
        assert!(drain_inactive(&mut store, &NoFaults).unwrap().is_empty());
    }

    #[test]
    fn unsettled_insertions_and_deletions_review_every_result_without_retrying() {
        for result_kind in 0..3 {
            for deletion in [false, true] {
                let (_scratch, mut store, key, built) = match result_kind {
                    0 => receiver_fixture(),
                    1 => absent_result_receiver_fixture(),
                    _ => {
                        let (scratch, store, key, built, _) = binary_result_receiver_fixture();
                        (scratch, store, key, built)
                    }
                };
                let doc = dohc_engine_collab::load_persisted(&store, &key)
                    .unwrap()
                    .unwrap()
                    .doc;
                let vector = doc.encode_state_vector();
                let update = if deletion {
                    doc.plaintext_delete(0, 1)
                } else {
                    doc.plaintext_insert(0, "extra ")
                };
                if deletion {
                    assert_eq!(vector, doc.encode_state_vector());
                }
                dohc_engine_collab::record_local_update(
                    &mut store,
                    &mut dohc_engine_collab::WriterDocCache::new(),
                    &key,
                    &update,
                    dohc_engine_collab::LocalAppend::default(),
                    &NoFaults,
                    20,
                    |_tx, _outcome, _sha| Ok(()),
                )
                .unwrap();
                let before = doc.encode_full_state();
                let parent = imported_envelope(0, "conflict.resolve", built.value);
                let outcome = crate::apply_replication_envelope(
                    &mut store,
                    &mut dohc_engine_collab::WriterDocCache::new(),
                    &parent,
                    &NoFaults,
                    &crate::NoLiveLeases,
                )
                .unwrap();
                assert!(
                    matches!(outcome.primary, crate::ApplyDisposition::Applied(_)),
                    "{outcome:?}"
                );
                assert_eq!(
                    crate::read_replication_acked_seq(&store, "ws", "peer").unwrap(),
                    0
                );
                assert_eq!(
                    dohc_engine_collab::load_persisted(&store, &key)
                        .unwrap()
                        .unwrap()
                        .doc
                        .encode_full_state(),
                    before
                );
                let (reviews,recovered): (i64,String) = store.read_with(|conn| Ok::<_,rusqlite::Error>((
                    conn.query_row("SELECT COUNT(*) FROM conflicts WHERE status='open'", [], |row| row.get(0))?,
                    conn.query_row("SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.object_id LIKE 'ydoc-recovery-object-%'", [], |row| row.get(0))?,
                ))).unwrap();
                assert_eq!(reviews, 1);
                assert_eq!(recovered, doc.plaintext_string());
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
        }
    }

    #[test]
    fn absent_and_binary_results_archive_the_lineage_and_replay_record_only() {
        let (_scratch, mut absent_store, absent_key, absent_built) =
            absent_result_receiver_fixture();
        let absent_parent = imported_envelope(0, "conflict.resolve", absent_built.value.clone());
        crate::apply_replication_envelope(
            &mut absent_store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &absent_parent,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("apply absent result");
        assert!(
            VersionedTextStore::new(&mut absent_store)
                .read_text("ws", "main", "doc.md")
                .expect("deleted path")
                .is_none()
        );
        assert!(
            dohc_engine_collab::read_marker(&absent_store, &absent_key)
                .expect("absent marker")
                .is_none()
        );
        let mut absent_replay =
            imported_envelope(0, "conflict.resolve", absent_built.value.clone());
        absent_replay.origin_id = "other-peer".to_owned();
        let outcome = crate::apply_replication_envelope(
            &mut absent_store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &absent_replay,
            &NoFaults,
            &crate::NoLiveLeases,
        );
        assert!(
            matches!(
                outcome,
                Ok(crate::ApplyOutcome {
                    primary: crate::ApplyDisposition::Applied(_),
                    refusals: ref outcome_refusals,
                    sharing_declined: ref outcome_sharing_declined,
                }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
            ),
            "unexpected absent replay outcome: {outcome:?}",
        );

        let (_scratch, mut binary_store, binary_key, binary_built, bytes) =
            binary_result_receiver_fixture();
        let binary_parent = imported_envelope(0, "conflict.resolve", binary_built.value.clone());
        crate::apply_replication_envelope(
            &mut binary_store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &binary_parent,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("apply binary result");
        let (kind, sha, latest): (String, String, String) = binary_store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT content_kind,binary_sha256,latest_moment_id FROM snapshots \
                     WHERE workspace_id='ws' AND version_id='main' AND object_id='object-a'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
            })
            .expect("binary result head");
        assert_eq!(kind, "binary");
        assert_eq!(sha, dohc_engine_storage::hex_sha256(&bytes));
        assert_eq!(latest, "moment-result");
        assert!(
            dohc_engine_collab::read_marker(&binary_store, &binary_key)
                .expect("binary marker")
                .is_none()
        );
        let mut binary_replay =
            imported_envelope(0, "conflict.resolve", binary_built.value.clone());
        binary_replay.origin_id = "other-peer".to_owned();
        assert!(matches!(
            crate::apply_replication_envelope(
                &mut binary_store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &binary_replay,
                &NoFaults,
                &crate::NoLiveLeases,
            ),
            Ok(crate::ApplyOutcome {
                primary: crate::ApplyDisposition::Applied(_),
                refusals: ref outcome_refusals,
                sharing_declined: ref outcome_sharing_declined,
            }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
        ));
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

    /// The other machine's "Keep this machine's copy" of `text` over this
    /// machine's deletion, with the successor it installed over
    /// `predecessor`. Its roots are stored here, as a pull leaves them.
    fn peer_kept_its_copy(
        store: &mut EngineStore,
        key: &DocKey,
        predecessor: (&str, &dohc_engine_collab::Ydoc),
        text: &str,
    ) -> BuiltConflictResolveV1 {
        let (predecessor_claim_id, predecessor) = predecessor;
        let predecessor_state_vector_sha256 =
            dohc_engine_storage::hex_sha256(&predecessor.encode_state_vector());
        let text_sha = dohc_engine_storage::hex_sha256(text.as_bytes());
        let identity = SuccessorIdentity::derive(SuccessorIdentityInput {
            key,
            predecessor_claim_id,
            predecessor_state_vector_sha256: &predecessor_state_vector_sha256,
            artifact_op_kind: "conflict.resolve",
            artifact_id: "conflict-1",
            artifact_preimage_sha256: &text_sha,
            content_kind: ContentKind::Plaintext,
            result_sha256: &text_sha,
        });
        let successor = fresh_successor_base(&identity, text).unwrap();
        let update_blob_sha256 = store.put_binary_blob(&successor.update).unwrap();
        let state_vector_blob_sha256 = store.put_binary_blob(&successor.state_vector).unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT OR IGNORE INTO blobs (sha256,byte_length,text) VALUES (?1,?2,?3)",
                    params![text_sha, i64::try_from(text.len()).unwrap(), text],
                )
                .map_err(SyncError::persist)?;
                Ok::<_, SyncError>(())
            })
            .unwrap();
        let head = |moment: &str, updated_at_ms: i64| {
            HeadV1::Present(PresentHeadV1 {
                path_ref: 0,
                object_id: "object-a".to_owned(),
                latest_moment_id: moment.to_owned(),
                content_kind: HeadContentKindV1::Text,
                blob_sha256: text_sha.clone(),
                byte_length: i64::try_from(text.len()).unwrap(),
                updated_at_ms,
            })
        };
        build_conflict_resolve_v1(ConflictResolveV1 {
            workspace_id: "ws".to_owned(),
            conflict_id: "conflict-1".to_owned(),
            chosen_from: ResolveChoiceV1::Current,
            resolution: ResolutionV1::KeptCurrent,
            target_version_id: key.version_id.clone(),
            source_version_id: "peer".to_owned(),
            paths: vec!["doc.md".to_owned()],
            current: head("moment-peer-edit", 25),
            incoming: HeadV1::Absent { path_ref: 0 },
            result: head("moment-peer-kept", 26),
            effect_context: EffectContextV1 {
                recorded_at_ms: 26,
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
                moment_id: "moment-peer-kept".to_owned(),
                payload_sha256: String::new(),
            }],
            exported_before: None,
            lineage_transition: Some(LineageTransitionV1 {
                predecessor_claim_id: predecessor_claim_id.to_owned(),
                predecessor_state_vector_sha256,
                predecessor_delete_set_sha256: dohc_engine_storage::hex_sha256(
                    &predecessor.encode_delete_set(),
                ),
                artifact_preimage_sha256: text_sha.clone(),
                successor: Some(SuccessorV1 {
                    lineage_claim_id: successor.lineage_claim_id.clone(),
                    epoch_tag: successor.epoch_tag.clone(),
                    content_kind: SuccessorContentKindV1::Plaintext,
                    result_sha256: text_sha.clone(),
                    update_blob_sha256,
                    state_vector_blob_sha256,
                }),
            }),
        })
        .unwrap()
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
                    let prepared = prepare_local_conflict_resolve_v1_in_tx(tx, &input, conflict);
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

    fn stored_blob(store: &EngineStore, sha: &str) -> Vec<u8> {
        let sql = "SELECT bytes FROM binary_blobs WHERE sha256=?1";
        store
            .read_with(|conn| conn.query_row(sql, [sha], |row| row.get(0)))
            .unwrap()
    }

    /// H2c on the deleting machine. The other machine kept its copy over this
    /// machine's deletion, then typed again in the history its choice made.
    /// Both changes arrive here. The import rebuilds the history this machine
    /// retired and installs the other machine's history over it, as on a
    /// machine that kept the note, so the typing applies with no choice here.
    #[test]
    fn the_peers_kept_copy_and_its_next_edit_converge_without_a_choice() {
        let (base, first, _, _) = peer_editor_history();
        let (_scratch, mut store, key) =
            deleter_with_retired_history(&base, &[("peer", 1, &first[..])], 0);
        let edited = "base text\nTokyo";
        open_deletion_conflict(&mut store, None, Some(peer_snapshot(edited)));
        let predecessor = dohc_engine_collab::Ydoc::wire();
        predecessor.apply(&base).unwrap();
        predecessor.apply(&first).unwrap();
        let claim = dohc_engine_storage::hex_sha256(&base);
        let built = peer_kept_its_copy(&mut store, &key, (&claim, &predecessor), edited);
        let transition = built.validated.payload.lineage_transition.as_ref();
        let successor = transition.unwrap().successor.clone().unwrap();
        let typing = dohc_engine_collab::Ydoc::wire();
        let successor_base = stored_blob(&store, &successor.update_blob_sha256);
        typing.apply(&successor_base).unwrap();
        let later = typing.plaintext_insert(15, "\nLater");
        let mut envelope = imported_envelope(0, "conflict.resolve", built.value.clone());
        envelope.origin_id = "peer-resolver".to_owned();
        envelope.recorded_at_ms = 26;
        crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &envelope,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .unwrap();
        let successor_claim = successor.lineage_claim_id;
        let typed = ("peer-resolver", 1, 11);
        apply_peer_ydoc(&mut store, typed, &successor_claim, &later, false);

        let text = "base text\nTokyo\nLater";
        assert_eq!(active_claim(&store, &key), Some(successor_claim));
        assert_eq!(projected_ydoc_text(&mut store, &key), text);
        assert_eq!(text_keep_head(&mut store).text, text);
        assert_eq!(text_keep_open_rows(&store), 0);
        assert_eq!(deferred_rows(&store), 0);
        let sql = "SELECT chosen_from FROM conflicts WHERE conflict_id='conflict-1'";
        let chosen: String = store
            .read_with(|conn| conn.query_row(sql, [], |row| row.get(0)))
            .unwrap();
        assert_eq!(chosen, "incoming");
    }

    /// This machine holds the history the other machine's choice replaced,
    /// but moved the note to `moved.md`. The import asks instead of giving
    /// the note back its old path beside the new one.
    #[test]
    fn a_kept_copy_over_a_deletion_asks_when_this_machine_moved_the_note() {
        let (base, first, _, _) = peer_editor_history();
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
        let claim = dohc_engine_storage::hex_sha256(&base);
        apply_peer_ydoc(&mut store, ("peer", 0, 1), &claim, &base, true);
        apply_peer_ydoc(&mut store, ("peer", 1, 2), &claim, &first, false);
        // Move it the way the runtime does, so its editor history moves too.
        VersionedTextStore::new(&mut store)
            .rename_text_file_with(
                &dohc_engine_domain::RenameTextFile {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    from_path: "doc.md".to_owned(),
                    to_path: "moved.md".to_owned(),
                    moment_id: "moment-moved".to_owned(),
                    request_id: None,
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 24,
                },
                &NoFaults,
                |tx, result| {
                    let resulting = crate::ResultingHead::Text {
                        path: &result.after.path,
                        text: &result.after.text,
                    };
                    crate::reconcile_local_resulting_head_in_tx(
                        tx, "ws", "main", "object-a", resulting, None, None, 24,
                    )
                    .map(drop)
                    .map_err(sync_as_domain)
                },
            )
            .unwrap();
        let predecessor = dohc_engine_collab::Ydoc::wire();
        predecessor.apply(&base).unwrap();
        predecessor.apply(&first).unwrap();
        let key = DocKey::new("ws", "main", "object-a").unwrap();
        let edited = "base text\nTokyo";
        let built = peer_kept_its_copy(&mut store, &key, (&claim, &predecessor), edited);
        let mut envelope = imported_envelope(0, "conflict.resolve", built.value.clone());
        envelope.origin_id = "peer-resolver".to_owned();
        envelope.recorded_at_ms = 26;
        crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &envelope,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .unwrap();

        let paths = |store: &EngineStore| -> Vec<String> {
            let sql = "SELECT path FROM path_aliases \
                       WHERE workspace_id='ws' AND version_id='main' AND object_id='object-a'";
            store
                .read_with(|conn| {
                    conn.prepare(sql)?
                        .query_map([], |row| row.get(0))?
                        .collect::<Result<_, _>>()
                })
                .unwrap()
        };
        assert_eq!(paths(&store), ["moved.md"]);
        assert_eq!(text_keep_open_rows(&store), 1);
        let sql = "SELECT conflict_id, path FROM conflicts WHERE status='open'";
        let (review, review_path): (String, String) = store
            .read_with(|conn| conn.query_row(sql, [], |row| Ok((row.get(0)?, row.get(1)?))))
            .unwrap();
        assert_eq!(review_path, "moved.md");

        // Keeping the other machine's copy puts its text where the note is now.
        apply_incoming_of(&mut store, &review).unwrap();
        let moved = VersionedTextStore::new(&mut store)
            .read_text("ws", "main", "moved.md")
            .unwrap()
            .unwrap();
        assert_eq!(
            (moved.object_id.as_str(), moved.text.as_str()),
            ("object-a", edited)
        );
        assert_eq!(paths(&store), ["moved.md"]);
        assert_eq!(text_keep_open_rows(&store), 0);
    }

    /// The log holds the second edit before the first edit it builds on. The
    /// rebuild applies both and needs only the end state to be complete.
    #[test]
    fn keeping_the_other_copy_rebuilds_history_logged_out_of_causal_order() {
        let (base, first, second, both) = peer_editor_history();
        let updates = [("peer-2", 0, &second[..]), ("peer", 1, &first[..])];
        let (_scratch, mut store, key) = deleter_with_retired_history(&base, &updates, 0);
        open_deletion_conflict(&mut store, None, Some(peer_snapshot(both)));
        keep_other_copy(&mut store).unwrap();
        let claim = dohc_engine_storage::hex_sha256(&base);
        assert_eq!(active_claim(&store, &key), Some(claim));
        assert_eq!(projected_ydoc_text(&mut store, &key), both);
        assert_eq!(text_keep_head(&mut store).text, both);
        assert_eq!(text_keep_open_rows(&store), 0);
        assert_eq!(deferred_rows(&store), 0);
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
    fn keeping_the_other_copy_never_revives_a_lost_base_that_splits_an_emoji() {
        let (_scratch, mut store) = store_with_doc();
        let (base, _, _, _) = peer_editor_history();
        let claim = dohc_engine_storage::hex_sha256(&base);
        apply_peer_ydoc(&mut store, ("peer", 0, 1), &claim, &base, true);
        let split = dohc_engine_collab::replay_parity::base_splitting_an_emoji_for_test();
        let split_claim = dohc_engine_storage::hex_sha256(&split);
        apply_peer_ydoc(&mut store, ("second", 0, 5), &split_claim, &split, true);
        delete_doc(&mut store);
        open_deletion_conflict(&mut store, None, Some(peer_snapshot("base text")));
        let refusal = keep_other_copy(&mut store);
        assert_eq!(refusal, Err("synced-deletion-revival-refused"));
        let key = DocKey::new("ws", "main", "object-a").unwrap();
        assert_eq!(active_claim(&store, &key), None);
        assert_eq!(text_keep_open_rows(&store), 1);
    }

    fn projected_ydoc_text(store: &mut EngineStore, key: &DocKey) -> String {
        let marker = dohc_engine_collab::read_marker(store, key)
            .expect("read receiver marker")
            .expect("receiver lineage remains present");
        let projected = store
            .write_with(&NoFaults, |tx| {
                let doc =
                    dohc_engine_collab::load_doc_in(tx, key).map_err(map_local_collab_error)?;
                doc.project(marker.content_kind)
                    .map(|projection| projection.content)
                    .map_err(map_local_collab_error)
            })
            .expect("project receiver Y.Doc");
        let dohc_engine_storage::TxnOutcome::Committed(projected) = projected else {
            panic!("projection transaction cannot crash without an injected fault");
        };
        projected
    }

    fn refuses_the_successor(store: &mut EngineStore, key: &DocKey, value: Value, reason: &str) {
        let before = active_claim(store, key);
        let parent = imported_envelope(0, "conflict.resolve", value);
        let leases = crate::NoLiveLeases;
        let outcome = crate::apply_conflict_envelope(store, &parent, &NoFaults, &leases);
        let outcome = outcome.expect("the pull goes on");
        let refused = match outcome.primary {
            crate::ApplyDisposition::Refused(refusal) => refusal.reason.message().to_owned(),
            other => panic!("the successor was not refused: {other:?}"),
        };
        assert_eq!(refused, reason);
        assert_eq!(active_claim(store, key), before);
        let notices = crate::list_refusal_notices(store, "ws").expect("notices");
        let named = notices.iter().any(|notice| {
            notice
                .document
                .as_ref()
                .is_some_and(|document| document.object_id == "object-a")
        });
        assert!(named, "{notices:?}");
    }

    const NOT_REPRESENTABLE: &str = "ydoc-resolution-not-representable";
    const NEWER_BODY_FORMAT: &str = "ydoc-note-uses-a-newer-body-format";

    fn format_two_successor_fixture() -> (ScratchDir, EngineStore, DocKey, BuiltConflictResolveV1) {
        receiver_fixture_in_format(false, ContentKind::Richdoc, 2, |successor| {
            let doc = dohc_engine_collab::Ydoc::wire();
            doc.apply(&successor.update).expect("the successor applies");
            assert_eq!(doc.note_schema_version(), 2);
            successor
        })
    }

    fn diverge(store: &mut EngineStore) {
        VersionedTextStore::new(store)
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
    }

    fn divergence_state(store: &EngineStore) -> (i64, i64) {
        store
            .read_with(|conn| {
                Ok::<_, rusqlite::Error>((
                    conn.query_row(
                        "SELECT COUNT(*) FROM conflicts WHERE workspace_id='ws' AND status='open'",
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
            .expect("divergence state")
    }

    #[test]
    fn an_engine_that_does_not_read_format_two_refuses_a_format_two_successor() {
        let (_scratch, mut store, key, built) = format_two_successor_fixture();
        refuses_the_successor(&mut store, &key, built.value, NEWER_BODY_FORMAT);
    }

    #[test]
    fn a_diverged_note_refuses_a_format_two_successor_on_an_engine_that_does_not_read_it() {
        let (_scratch, mut store, key, built) = format_two_successor_fixture();
        diverge(&mut store);
        refuses_the_successor(&mut store, &key, built.value, NEWER_BODY_FORMAT);
        assert_eq!(divergence_state(&store), (0, 0));
    }

    #[test]
    fn an_edit_of_a_refused_format_two_successor_is_kept_with_it() {
        use yrs::updates::decoder::Decode;
        use yrs::{ReadTxn, Text, Transact};
        let (_scratch, mut store, key, built) = format_two_successor_fixture();
        let successor = built.value["lineageTransition"]["successor"]["lineageClaimId"]
            .as_str()
            .expect("successor claim")
            .to_owned();
        refuses_the_successor(&mut store, &key, built.value, NEWER_BODY_FORMAT);
        let raw = yrs::Doc::with_client_id(11);
        let successor_bytes = store
            .get_binary_blob(&successor)
            .expect("read successor")
            .expect("successor blob");
        raw.transact_mut()
            .apply_update(yrs::Update::decode_v1(&successor_bytes).expect("decode"))
            .expect("load successor");
        let before = raw.transact().state_vector();
        raw.get_or_insert_text(dohc_engine_collab::ydoc::ROOT_SEQUENCE)
            .insert(&mut raw.transact_mut(), 0, "z");
        let edit = store
            .put_binary_blob(&raw.transact().encode_state_as_update_v1(&before))
            .expect("edit blob");
        let mut next = imported_envelope(
            1,
            "ydoc.update",
            json!({"versionId":"main","objectId":"object-a","path":"doc.md","contentKind":"richdoc","updateBlobSha256":edit,"lineageClaimId":successor,"isBaseState":false}),
        );
        next.relay_seq = Some(1);
        let applied = crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &next,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("the pull goes on");
        match applied.primary {
            crate::ApplyDisposition::Refused(refusal) => {
                assert_eq!(refusal.reason.message(), NEWER_BODY_FORMAT)
            }
            other => panic!("the edit was not refused as newer: {other:?}"),
        }
        let kept: Vec<(i64, String)> = store
            .read_with(|conn| {
                conn.prepare(
                    "SELECT origin_seq,update_sha256 FROM replication_refused_ydoc_blobs \
                     WHERE origin_id='peer' ORDER BY origin_seq",
                )?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<Vec<_>, rusqlite::Error>>()
            })
            .expect("kept blobs");
        assert_eq!(kept, [(0, successor), (1, edit)]);
    }

    struct KeptSuccessor {
        _scratch: ScratchDir,
        store: EngineStore,
        key: DocKey,
        successor: String,
        predecessor: Option<String>,
        child: ReplicationEnvelope,
    }

    fn kept_rows_and_notices(store: &EngineStore) -> (i64, Vec<(i64, String)>) {
        store
            .read_with(|conn| {
                let kept = conn.query_row(
                    "SELECT COUNT(*) FROM replication_refused_ydoc_blobs",
                    [],
                    |row| row.get(0),
                )?;
                let notices = conn
                    .prepare(
                        "SELECT origin_seq, reason_message FROM replication_pending_refusals \
                         WHERE origin_id='peer' ORDER BY origin_seq",
                    )?
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok::<_, rusqlite::Error>((kept, notices))
            })
            .expect("kept rows")
    }

    fn format_two_successor_edit(store: &mut EngineStore, successor: &str) -> String {
        use yrs::updates::decoder::Decode;
        use yrs::{ReadTxn, Text, Transact};
        let raw = yrs::Doc::with_client_id(11);
        let sequence = raw.get_or_insert_text(dohc_engine_collab::ydoc::ROOT_SEQUENCE);
        let successor_bytes = store
            .get_binary_blob(successor)
            .expect("read successor")
            .expect("successor blob");
        raw.transact_mut()
            .apply_update(yrs::Update::decode_v1(&successor_bytes).expect("decode"))
            .expect("load successor");
        let before = raw.transact().state_vector();
        sequence.insert(&mut raw.transact_mut(), 1, "z");
        store
            .put_binary_blob(&raw.transact().encode_state_as_update_v1(&before))
            .expect("edit blob")
    }

    fn successor_edit_envelope(
        store: &mut EngineStore,
        successor: &str,
        with_field: bool,
    ) -> ReplicationEnvelope {
        let edit = format_two_successor_edit(store, successor);
        let mut payload = json!({"versionId":"main","objectId":"object-a","path":"doc.md","contentKind":"richdoc","updateBlobSha256":edit,"lineageClaimId":successor,"isBaseState":false});
        if !with_field {
            payload
                .as_object_mut()
                .expect("payload")
                .remove("isBaseState");
        }
        let mut next = imported_envelope(2, "ydoc.update", payload);
        next.relay_seq = Some(3);
        next
    }

    fn always_reading(with_field: bool) -> (Vec<(i64, String)>, String) {
        let (_scratch, mut store, key, built) = format_two_successor_fixture();
        let successor = built.value["lineageTransition"]["successor"]["lineageClaimId"]
            .as_str()
            .expect("successor claim")
            .to_owned();
        dohc_engine_collab::ydoc::reading_body_sequence_here(|| {
            let parent = imported_envelope(0, "conflict.resolve", built.value);
            crate::apply_conflict_envelope(&mut store, &parent, &NoFaults, &crate::NoLiveLeases)
                .expect("the successor installs");
            let child = imported_envelope(1, "moment.append", built.validated.shadows[0].clone());
            let next = successor_edit_envelope(&mut store, &successor, with_field);
            for op in [child, next] {
                crate::apply_replication_envelope(
                    &mut store,
                    &mut dohc_engine_collab::WriterDocCache::new(),
                    &op,
                    &NoFaults,
                    &crate::NoLiveLeases,
                )
                .expect("the op applies");
            }
            assert_eq!(active_claim(&store, &key), Some(successor));
            (
                kept_rows_and_notices(&store).1,
                projected_ydoc_text(&mut store, &key),
            )
        })
    }

    fn kept_successor_with_edit(
        moved: bool,
        arrive_reading: bool,
        with_field: bool,
    ) -> KeptSuccessor {
        let (scratch, mut store, key, built) = format_two_successor_fixture();
        let successor = built.value["lineageTransition"]["successor"]["lineageClaimId"]
            .as_str()
            .expect("successor claim")
            .to_owned();
        let predecessor = active_claim(&store, &key);
        if moved {
            diverge(&mut store);
        }
        refuses_the_successor(&mut store, &key, built.value, NEWER_BODY_FORMAT);
        let child = imported_envelope(1, "moment.append", built.validated.shadows[0].clone());
        let verified = crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &child,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("the child of a refused parent changes nothing");
        assert!(matches!(
            verified.primary,
            crate::ApplyDisposition::Applied(_)
        ));
        let next = successor_edit_envelope(&mut store, &successor, with_field);
        let arrive = |store: &mut EngineStore| {
            crate::apply_replication_envelope(
                store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &next,
                &NoFaults,
                &crate::NoLiveLeases,
            )
        };
        let arrived = if arrive_reading {
            dohc_engine_collab::ydoc::reading_body_sequence_here(|| arrive(&mut store))
        } else {
            arrive(&mut store)
        };
        match arrived.expect("the edit is kept").primary {
            crate::ApplyDisposition::Refused(refusal) => {
                assert_eq!(refusal.reason.message(), NEWER_BODY_FORMAT)
            }
            other => panic!("the edit was not kept: {other:?}"),
        }
        assert_eq!(
            kept_rows_and_notices(&store),
            (
                2,
                vec![
                    (0, NEWER_BODY_FORMAT.to_owned()),
                    (2, NEWER_BODY_FORMAT.to_owned())
                ]
            )
        );
        KeptSuccessor {
            _scratch: scratch,
            store,
            key,
            successor,
            predecessor,
            child,
        }
    }

    fn replay_reading(store: &mut EngineStore) -> usize {
        dohc_engine_collab::ydoc::reading_body_sequence_here(|| {
            crate::replay_kept_format_two(
                store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &NoFaults,
            )
        })
        .expect("the replay goes on")
    }

    fn moments(store: &EngineStore, moment_id: &str) -> i64 {
        store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM moments WHERE moment_id=?1",
                    [moment_id],
                    |row| row.get(0),
                )
            })
            .expect("moments")
    }

    fn archived_successor_text(store: &EngineStore) -> String {
        use yrs::updates::decoder::Decode;
        use yrs::{GetString, Transact};
        let full: String = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT full_state_blob_sha256 FROM ydoc_inactive_lineages \
                     WHERE workspace_id='ws' AND disposition='conflicting-successor'",
                    [],
                    |row| row.get(0),
                )
            })
            .expect("archived successor");
        let bytes = store
            .get_binary_blob(&full)
            .expect("read archived state")
            .expect("archived state blob");
        let raw = yrs::Doc::new();
        let sequence = raw.get_or_insert_text(dohc_engine_collab::ydoc::ROOT_SEQUENCE);
        raw.transact_mut()
            .apply_update(yrs::Update::decode_v1(&bytes).expect("decode"))
            .expect("load archived state");
        sequence.get_string(&raw.transact())
    }

    #[test]
    fn a_kept_format_two_successor_replays_and_its_edit_lands_on_the_lineage_it_ends_on() {
        for (moved, arrive_reading, with_field) in [
            (false, false, true),
            (false, false, false),
            (false, true, true),
            (true, false, true),
        ] {
            let case = format!("moved {moved}, reading {arrive_reading}, field {with_field}");
            let KeptSuccessor {
                _scratch,
                mut store,
                key,
                successor,
                predecessor,
                child,
            } = kept_successor_with_edit(moved, arrive_reading, with_field);
            assert_eq!(replay_reading(&mut store), 2, "{case}");
            assert_eq!(kept_rows_and_notices(&store).0, 0, "{case}");
            assert_eq!(deferred_rows(&store), 0, "{case}");
            if moved {
                assert_eq!(kept_rows_and_notices(&store).1, vec![], "{case}");
                assert_eq!(active_claim(&store, &key), predecessor, "{case}");
                assert_eq!(divergence_state(&store), (1, 1), "{case}");
                let archived = archived_successor_text(&store);
                assert!(archived.contains('z'), "{case}: {archived}");
            } else {
                assert_eq!(active_claim(&store, &key), Some(successor), "{case}");
                assert_eq!(divergence_state(&store), (0, 0), "{case}");
                assert_eq!(moments(&store, "moment-result"), 1, "{case}");
                let text = dohc_engine_collab::ydoc::reading_body_sequence_here(|| {
                    projected_ydoc_text(&mut store, &key)
                });
                assert!(
                    text.contains('z') && text.contains("resolved"),
                    "{case}: {text}"
                );
                assert_eq!(
                    (kept_rows_and_notices(&store).1, text),
                    always_reading(with_field),
                    "{case}"
                );
            }
            let result = moments(&store, "moment-result");
            let again = crate::apply_replication_envelope(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &child,
                &NoFaults,
                &crate::NoLiveLeases,
            )
            .expect("the child is redelivered");
            assert!(
                matches!(again.primary, crate::ApplyDisposition::Skipped),
                "{case}"
            );
            assert_eq!(moments(&store, "moment-result"), result, "{case}");
            assert_eq!(replay_reading(&mut store), 0, "{case}");
        }
    }

    #[test]
    fn a_replayed_successor_leaves_nothing_to_write_at_the_next_open() {
        let KeptSuccessor {
            _scratch,
            mut store,
            ..
        } = kept_successor_with_edit(false, false, true);
        replay_reading(&mut store);
        let commits = store.commit_count_for_harness();
        assert_eq!(replay_reading(&mut store), 0);
        assert_eq!(store.commit_count_for_harness(), commits);
    }

    struct CrashAtCommit {
        nth: usize,
        seen: std::sync::atomic::AtomicUsize,
    }

    impl dohc_engine_storage::FaultInjector for CrashAtCommit {
        fn poll(&self, point: dohc_engine_storage::FaultPoint) -> dohc_engine_storage::FaultAction {
            use std::sync::atomic::Ordering;
            if point == dohc_engine_storage::FaultPoint::StorageBeforePersist
                && self.seen.fetch_add(1, Ordering::SeqCst) == self.nth
            {
                dohc_engine_storage::FaultAction::Crash
            } else {
                dohc_engine_storage::FaultAction::Continue
            }
        }
    }

    #[test]
    fn a_crash_at_each_commit_of_a_successor_replay_lands_its_edit_once() {
        use std::sync::atomic::Ordering;
        for moved in [false, true] {
            let crash = |nth| CrashAtCommit {
                nth,
                seen: std::sync::atomic::AtomicUsize::new(0),
            };
            let counted = crash(usize::MAX);
            let KeptSuccessor {
                _scratch,
                mut store,
                ..
            } = kept_successor_with_edit(moved, false, true);
            dohc_engine_collab::ydoc::reading_body_sequence_here(|| {
                crate::replay_kept_format_two(
                    &mut store,
                    &mut dohc_engine_collab::WriterDocCache::new(),
                    &counted,
                )
            })
            .expect("the replay goes on");
            let commits = counted.seen.load(Ordering::SeqCst);
            assert!(commits >= 3, "moved {moved}: {commits} commits");
            for nth in 0..commits {
                let case = format!("moved {moved}, crash at commit {nth}");
                let KeptSuccessor {
                    _scratch,
                    mut store,
                    key,
                    successor,
                    ..
                } = kept_successor_with_edit(moved, false, true);
                let crashed = crash(nth);
                let _ = dohc_engine_collab::ydoc::reading_body_sequence_here(|| {
                    crate::replay_kept_format_two(
                        &mut store,
                        &mut dohc_engine_collab::WriterDocCache::new(),
                        &crashed,
                    )
                });
                assert!(crashed.seen.load(Ordering::SeqCst) > nth, "{case}");
                replay_reading(&mut store);
                assert_eq!(kept_rows_and_notices(&store).0, 0, "{case}");
                assert_eq!(deferred_rows(&store), 0, "{case}");
                let text = if moved {
                    archived_successor_text(&store)
                } else {
                    assert_eq!(active_claim(&store, &key), Some(successor), "{case}");
                    dohc_engine_collab::ydoc::reading_body_sequence_here(|| {
                        projected_ydoc_text(&mut store, &key)
                    })
                };
                assert_eq!(text.matches('z').count(), 1, "{case}: {text}");
            }
        }
    }

    #[test]
    fn a_refused_resolution_with_no_successor_lets_the_pull_go_on() {
        use yrs::{Map as _, ReadTxn as _, Text as _, Transact as _};
        let (_scratch, mut store, key, built) =
            receiver_fixture_shaped(false, ContentKind::Plaintext, |successor| successor);
        store
            .write_with(&NoFaults, |tx| {
                crate::retire_ydoc_lineage_in_tx(tx, "ws", "main", "object-a")?;
                Ok::<_, SyncError>(())
            })
            .expect("retire the claimed lineage");
        let raw = yrs::Doc::new();
        raw.get_or_insert_map(dohc_engine_collab::ydoc::ROOT_META)
            .insert(&mut raw.transact_mut(), "schemaVersion", 2.0);
        raw.get_or_insert_text(dohc_engine_collab::ydoc::ROOT_PLAINTEXT)
            .insert(&mut raw.transact_mut(), 0, "current text");
        let note = raw
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        let seeded = dohc_engine_storage::hex_sha256(b"current text");
        dohc_engine_collab::ydoc::reading_body_sequence_here(|| {
            dohc_engine_collab::record_local_update(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &key,
                &note,
                dohc_engine_collab::LocalAppend {
                    marker: Some(dohc_engine_collab::MarkerCreation {
                        path: Some("doc.md"),
                        content_kind: ContentKind::Plaintext,
                        regime: dohc_engine_collab::Regime::LocalOnly,
                    }),
                    require_empty_lineage: true,
                    is_seed: true,
                    seed_source_sha256: Some(&seeded),
                    ..Default::default()
                },
                &NoFaults,
                12,
                |_tx, _outcome, _sha| Ok(()),
            )
        })
        .expect("seed a format-2 note");
        let mut payload = built.validated.payload;
        payload.lineage_transition = None;
        let built = build_conflict_resolve_v1(payload).expect("carrier");
        let mut envelope = imported_envelope(0, "conflict.resolve", built.value);
        envelope.recorded_at_ms = 21;
        let outcome = crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &envelope,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("the pull goes on");
        match outcome.primary {
            crate::ApplyDisposition::Refused(refusal) => {
                assert_eq!(refusal.reason.message(), NEWER_BODY_FORMAT)
            }
            other => panic!("the resolution was not refused as newer: {other:?}"),
        }
    }

    #[test]
    fn an_edit_parked_before_its_format_two_successor_is_kept_with_it() {
        use yrs::updates::decoder::Decode;
        use yrs::{ReadTxn, Text, Transact};
        let (_scratch, mut store, key, built) = format_two_successor_fixture();
        let successor = built.value["lineageTransition"]["successor"]["lineageClaimId"]
            .as_str()
            .expect("successor claim")
            .to_owned();
        let raw = yrs::Doc::with_client_id(11);
        let successor_bytes = store
            .get_binary_blob(&successor)
            .expect("read successor")
            .expect("successor blob");
        raw.transact_mut()
            .apply_update(yrs::Update::decode_v1(&successor_bytes).expect("decode"))
            .expect("load successor");
        let before = raw.transact().state_vector();
        raw.get_or_insert_text(dohc_engine_collab::ydoc::ROOT_SEQUENCE)
            .insert(&mut raw.transact_mut(), 0, "z");
        let edit = store
            .put_binary_blob(&raw.transact().encode_state_as_update_v1(&before))
            .expect("edit blob");
        let mut parked = imported_envelope(
            0,
            "ydoc.update",
            json!({"versionId":"main","objectId":"object-a","path":"doc.md","contentKind":"richdoc","updateBlobSha256":edit,"lineageClaimId":successor,"isBaseState":false}),
        );
        parked.origin_id = "editor".to_owned();
        parked.relay_seq = Some(1);
        crate::apply_envelope_with(&mut store, &parked, &NoFaults, |tx, op| {
            crate::ydoc_apply::defer_ydoc_update_in_tx(tx, &key, op, &successor, 1, None)
        })
        .expect("park the edit");
        refuses_the_successor(&mut store, &key, built.value, NEWER_BODY_FORMAT);
        let (refused, kept, queued): (Option<String>, Option<String>, i64) = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT (SELECT reason_message FROM replication_pending_refusals \
                              WHERE origin_id='editor' AND origin_seq=0), \
                            (SELECT update_sha256 FROM replication_refused_ydoc_blobs \
                              WHERE origin_id='editor' AND origin_seq=0), \
                            (SELECT COUNT(*) FROM ydoc_deferred_updates)",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
            })
            .expect("parked edit state");
        assert_eq!(
            (refused.as_deref(), kept, queued),
            (Some(NEWER_BODY_FORMAT), Some(edit), 0)
        );
    }

    #[test]
    fn a_successor_that_splits_an_emoji_is_refused_and_the_pull_goes_on() {
        let (_scratch, mut store, key, built) = split_successor_fixture();
        refuses_the_successor(&mut store, &key, built.value, NOT_REPRESENTABLE);
        let other = dohc_engine_collab::Ydoc::wire();
        other.plaintext_insert(0, "other");
        let claim = store
            .put_binary_blob(&other.encode_full_state())
            .expect("other base");
        let mut next = imported_envelope(
            1,
            "ydoc.update",
            json!({"versionId":"main","objectId":"object-b","path":"other.md","contentKind":"plaintext","updateBlobSha256":claim,"lineageClaimId":claim,"isBaseState":true}),
        );
        next.relay_seq = Some(1);
        let applied = crate::apply_replication_envelope(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &next,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("the next note applies");
        assert!(matches!(
            applied.primary,
            crate::ApplyDisposition::Applied(_)
        ));
        let other_key = DocKey::new("ws", "main", "object-b").expect("key");
        assert_eq!(active_claim(&store, &other_key), Some(claim));
    }

    #[test]
    fn a_diverged_note_refuses_a_successor_that_splits_an_emoji() {
        let (_scratch, mut store, key, built) = split_successor_fixture();
        diverge(&mut store);
        refuses_the_successor(&mut store, &key, built.value, NOT_REPRESENTABLE);
        assert_eq!(divergence_state(&store), (0, 0));
    }

    #[test]
    fn a_successor_that_deletes_a_whole_emoji_installs() {
        let whole = dohc_engine_collab::replay_parity::base_deleting_a_whole_emoji_for_test();
        let (_scratch, mut store, key, built) = rich_text_successor_merged_with(whole);
        let transition = built.validated.payload.lineage_transition.as_ref();
        let successor = transition.unwrap().successor.clone().unwrap();
        import_resolution(&mut store, &built);
        let claim = successor.lineage_claim_id;
        assert_eq!(active_claim(&store, &key), Some(claim));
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
                    prepare_local_conflict_resolve_v1_in_tx(tx, &input, conflict)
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
    #[test]
    fn local_author_reads_a_list_of_one_agent() {
        let agent = r#"{"kind":"agent","agentId":"agent-1","onBehalfOf":"user-1"}"#;
        assert!(local_author(Some(&format!("[{agent}]"))).is_ok_and(|author| author.is_some()));
        for refused in [
            agent.to_owned(),
            format!("[{agent},{agent}]"),
            "[]".to_owned(),
        ] {
            assert!(matches!(
                local_author(Some(&refused)),
                Err(SyncError::InvalidInput {
                    reason: "conflict.resolve author must be a list of one object"
                })
            ));
        }
    }

    #[test]
    fn nested1b_claimed_successor_keeps_divergent_agent_body_and_conflict_open() {
        let agent = "- agent\n  ---";
        let (_scratch, mut store, key) =
            content_conflict_store(agent, "- incoming\n  ---", None, ContentKind::Richdoc);
        let before = dohc_engine_collab::read_marker(&store, &key)
            .unwrap()
            .unwrap();
        let state = dohc_engine_collab::load_persisted(&store, &key)
            .unwrap()
            .unwrap()
            .doc
            .encode_full_state();
        let result = try_resolve_content_conflict(
            &mut store,
            "document-conflict",
            "document-object",
            21,
            None,
        );
        assert!(
            matches!(
                result,
                Err(dohc_engine_domain::DomainError::InvalidInput {
                    reason: "ydoc-resolution-not-representable"
                })
            ),
            "{result:?}"
        );
        let after = dohc_engine_collab::read_marker(&store, &key)
            .unwrap()
            .unwrap();
        assert_eq!(after.lineage_claim_id, before.lineage_claim_id);
        assert_eq!(
            dohc_engine_collab::load_persisted(&store, &key)
                .unwrap()
                .unwrap()
                .doc
                .encode_full_state(),
            state
        );
        assert_eq!(
            VersionedTextStore::new(&mut store)
                .read_text("ws", "main", "doc.md")
                .unwrap()
                .unwrap()
                .text,
            agent
        );
        let status: String = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT status FROM conflicts WHERE conflict_id='document-conflict'",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert_eq!(status, "open");
    }

    /// Binds `object-a`'s lineage to this computer as its live owner, with no
    /// editor open, and queues one unsent edit. Returns that queue.
    fn bind_owner(store: &mut EngineStore, key: &DocKey) -> String {
        use dohc_engine_collab::live_object_binding::LiveObjectBinding;
        use dohc_engine_collab::owner_outbox::{
            OwnerOutboxLimits,
            draft::{ObservedOwnerBinding, append_draft_in_tx, install_observed_binding_in_tx},
        };
        crate::adopt_join_identity(store, "ws", "local", "epoch", "stream", 1, &NoFaults).unwrap();
        store
            .read_with(|conn| {
                conn.execute("UPDATE ydoc_docs SET path='doc.md',regime='replicated'", [])
            })
            .unwrap();
        let marker = dohc_engine_collab::read_marker(store, key)
            .unwrap()
            .unwrap();
        let checkpoint = store
            .read_with(|conn| dohc_engine_collab::load_doc_in(conn, key))
            .unwrap()
            .encode_full_state();
        let observed = ObservedOwnerBinding {
            binding: LiveObjectBinding {
                workspace_id: "ws".into(),
                main_version_id: "main".into(),
                object_id: "object-a".into(),
                lineage_claim_id: marker.lineage_claim_id.unwrap(),
                current_path: "doc.md".into(),
                selector_paths: vec!["doc.md".into()],
                restore_fence_generation: 0,
            },
            relay_database_namespace: "relay".into(),
            revision: 1,
            accepted_cursor: 0,
            native_head_sequence: marker.head_update_seq,
            checkpoint_digest: dohc_engine_storage::hex_sha256(&checkpoint),
            limits: OwnerOutboxLimits {
                max_pending_bytes: 1_000_000,
                max_pending_age_ms: 60_000,
            },
        };
        let edit = dohc_engine_collab::Ydoc::wire();
        edit.apply(&checkpoint).unwrap();
        let update = edit.richdoc_append_paragraph("unsent edit");
        let dohc_engine_storage::TxnOutcome::Committed(appended) = store
            .write_with(&NoFaults, |tx| {
                install_observed_binding_in_tx(tx, "ws", &observed, &checkpoint)?;
                append_draft_in_tx(tx, "ws", &observed.binding, 1, "unsent".into(), update, 12)
            })
            .unwrap()
        else {
            panic!("the owner binding must commit")
        };
        appended.outbox_id
    }

    fn import_resolution(store: &mut EngineStore, built: &BuiltConflictResolveV1) {
        let outcome = crate::apply_replication_envelope(
            store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &imported_envelope(0, "conflict.resolve", built.value.clone()),
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .expect("import the resolution");
        assert!(
            matches!(outcome.primary, crate::ApplyDisposition::Applied(_)),
            "{outcome:?}"
        );
    }

    /// No binding is left, so none lacks its text head, and the unsent edit's
    /// queue is closed and listed for a recovery copy.
    fn assert_owner_closed(store: &EngineStore, outbox_id: &str) {
        let (bindings, retired): (i64, i64) = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT (SELECT COUNT(*) FROM ydoc_owner_bindings), \
                     (SELECT COUNT(*) FROM owner_ydoc_outboxes WHERE outbox_id=?1 \
                       AND state='quarantined' AND quarantine_reason='retired')",
                    [outbox_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
            })
            .unwrap();
        assert_eq!((bindings, retired), (0, 1));
        let listed = store
            .read_with(|conn| {
                dohc_engine_collab::owner_outbox::list_restore_fenced_in(conn, "ws", None, 64)
            })
            .unwrap();
        assert_eq!(
            listed
                .iter()
                .map(|queue| queue.outbox_id.as_str())
                .collect::<Vec<_>>(),
            vec![outbox_id]
        );
    }

    /// The service host's update of `object-a`, which ordinary sync delivered
    /// before the owner's feed: the owner holds it. Returns its digest and
    /// bytes.
    fn hold_host_update(store: &mut EngineStore, key: &DocKey) -> (String, Vec<u8>) {
        let lineage = dohc_engine_collab::read_marker(store, key)
            .unwrap()
            .unwrap()
            .lineage_claim_id
            .unwrap();
        let edit = host_edit(store, key, "the host's held update");
        let digest = store.put_binary_blob(&edit).unwrap();
        let update = ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "ws".into(),
            origin_id: "service-host:host".into(),
            origin_seq: 0,
            op_kind: "ydoc.update".into(),
            payload: crate::ydoc_update_payload(
                key,
                "doc.md",
                dohc_engine_collab::ContentKind::Richdoc,
                &digest,
                &lineage,
                None,
                None,
                false,
            ),
            recorded_at_ms: 5,
            relay_seq: Some(100),
        };
        let outcome = crate::apply_ydoc_envelope(
            store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &update,
            &NoFaults,
            &crate::NoLiveLeases,
        )
        .unwrap();
        assert!(
            matches!(&outcome.primary, crate::ApplyDisposition::Applied(result) if result.deferred),
            "{outcome:?}"
        );
        (digest, edit)
    }

    fn host_edit(store: &EngineStore, key: &DocKey, paragraph: &str) -> Vec<u8> {
        let host = dohc_engine_collab::Ydoc::wire();
        host.apply(
            &store
                .read_with(|conn| dohc_engine_collab::load_doc_in(conn, key))
                .unwrap()
                .encode_full_state(),
        )
        .unwrap();
        host.richdoc_append_paragraph(paragraph)
    }

    /// The owner's feed accepts `update` as its next event.
    fn deliver_to_owner(store: &mut EngineStore, key: &DocKey, update: Vec<u8>) {
        use dohc_engine_collab::owner_outbox::accepted::{
            OwnerAcceptedFrameInput, apply_frame_in_tx,
        };
        let (binding_json, revision, cursor, head): (String, i64, i64, i64) = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT binding_json,binding_revision,accepted_cursor,native_head_sequence \
                     FROM ydoc_owner_bindings WHERE object_id=?1",
                    [&key.object_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
            })
            .unwrap();
        let binding = serde_json::from_str(&binding_json).unwrap();
        let outcome = store
            .write_with(&NoFaults, |tx| {
                apply_frame_in_tx(
                    tx,
                    "ws",
                    &OwnerAcceptedFrameInput {
                        binding,
                        relay_database_namespace: "relay".into(),
                        expected_revision: revision,
                        expected_native_head_sequence: head,
                        previous_accepted_cursor: cursor,
                        journal_cursor: cursor + 1,
                        update_bytes: update,
                    },
                    30,
                )
            })
            .unwrap();
        assert!(matches!(
            outcome,
            dohc_engine_storage::TxnOutcome::Committed(_)
        ));
    }

    /// The host's queued rows, its refusals and the bytes kept for them.
    fn host_holds(store: &EngineStore) -> (i64, Vec<(i64, String)>, Vec<String>) {
        store
            .read_with(|conn| {
                let queued = conn.query_row(
                    "SELECT COUNT(*) FROM ydoc_deferred_updates WHERE origin_id='service-host:host'",
                    [],
                    |row| row.get(0),
                )?;
                let refused = conn
                    .prepare(
                        "SELECT origin_seq,reason_message FROM replication_pending_refusals \
                         WHERE origin_id='service-host:host' ORDER BY origin_seq",
                    )?
                    .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                let kept = conn
                    .prepare(
                        "SELECT update_sha256 FROM replication_refused_ydoc_blobs \
                         WHERE origin_id='service-host:host' ORDER BY origin_seq",
                    )?
                    .query_map([], |row| row.get(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok::<_, rusqlite::Error>((queued, refused, kept))
            })
            .unwrap()
    }

    /// An imported archive or replacement of an owned note proceeds while the
    /// owner holds the service host's update and its feed may never catch up:
    /// the preflight decides the hold once its other checks pass. One the
    /// feed never reached is refused as on arrival and its bytes are kept.
    /// If the note moved on since the resolution, because the feed accepted
    /// another event, or another update waits in the note's queue, the import
    /// diverges as on main and decides nothing: the update stays held under
    /// the binding it keeps.
    #[test]
    fn an_imported_archive_or_replacement_decides_what_the_owner_holds() {
        for replace in [false, true] {
            for (moved_on, queued_other) in [(false, false), (true, false), (false, true)] {
                let fixture = receiver_fixture_of(false, ContentKind::Richdoc);
                let (_scratch, mut store, key, built) = if replace {
                    path_changed(fixture)
                } else {
                    absent_result(fixture)
                };
                let outbox = bind_owner(&mut store, &key);
                let (digest, _) = hold_host_update(&mut store, &key);
                assert_eq!(host_holds(&store).0, 1);
                if moved_on {
                    let other = host_edit(&store, &key, "another accepted event");
                    deliver_to_owner(&mut store, &key, other);
                }
                if queued_other {
                    // An update the owner does not hold, queued for the note.
                    store
                        .write_with(&NoFaults, |tx| {
                            tx.execute(
                                "INSERT INTO ydoc_deferred_updates(workspace_id,version_id,object_id,origin_id,origin_seq,recorded_at_ms) \
                                 SELECT workspace_id,version_id,object_id,'peer',0,recorded_at_ms \
                                 FROM ydoc_deferred_updates WHERE origin_id='service-host:host'",
                                [],
                            )
                            .map_err(SyncError::persist)?;
                            Ok::<_, SyncError>(())
                        })
                        .unwrap();
                }
                import_resolution(&mut store, &built);
                let (queued, refused, kept) = host_holds(&store);
                if moved_on || queued_other {
                    assert_eq!(
                        store.table_row_count("ydoc_owner_bindings").unwrap(),
                        1,
                        "replace {replace}"
                    );
                    assert_eq!(
                        queued, 1,
                        "replace {replace}: a diverged import decides nothing"
                    );
                    assert!(refused.is_empty() && kept.is_empty(), "replace {replace}");
                } else {
                    assert_owner_closed(&store, &outbox);
                    assert_eq!(queued, 0, "replace {replace}");
                    assert_eq!(
                        refused,
                        [(0, crate::ydoc_apply::LIVE_UNADMITTED_UPDATE.to_owned())],
                        "replace {replace}"
                    );
                    assert_eq!(kept, [digest]);
                }
            }
        }
    }
}
