use crate::EngineService;
use crate::rpc::error::map_runtime;
use crate::rpc::history::moment_json;
use crate::rpc::history::withheld_moment_json;
use crate::rpc::reads::RESPONSE_FRAME_BYTES;
use crate::rpc::reads::TextBody;
use crate::rpc::reads::byte_budget_cut_serialized_with_row_cap;
use crate::rpc::reads::file_object_json;
use crate::rpc::reads::json_string_encoded_len;
use crate::rpc::reads::response_encoded_bytes;
use crate::rpc::reads::snapshot_json;
use crate::rpc::reads::snapshot_metadata_json;
use crate::rpc::relay::sharing_declined_json;
use crate::rpc::request::MAX_METADATA_FIELD_BYTES;
use crate::rpc::request::OperationCancellation;
use crate::rpc::request::now_ms;
use crate::rpc::request::parse;
use crate::rpc::request::validate_metadata_fields;
use crate::rpc::request::validated_origin;
use crate::rpc::workspace::enforce_workspace;
use dohc_engine_domain::ConflictChoice;
use dohc_engine_domain::ConflictContentKind;
use dohc_engine_domain::ConflictFileState;
use dohc_engine_domain::ConflictMetadata;
use dohc_engine_domain::ConflictResolution;
use dohc_engine_domain::ConflictStatus;
use dohc_engine_domain::ListedTextConflict;
use dohc_engine_domain::MomentRecord;
use dohc_engine_domain::ResolveConflictKind;
use dohc_engine_domain::ResolveTextConflict;
use dohc_engine_domain::ResolveTextConflictResult;
use dohc_engine_domain::TextConflict;
use dohc_engine_domain::TextSnapshot;
use dohc_engine_protocol::error::ErrorCode;
use dohc_engine_protocol::error::WireError;
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_protocol::wire::WorkspaceHandle;
use dohc_engine_runtime::ApplyDisposition;
use dohc_engine_runtime::ApplyOutcome;
use dohc_engine_runtime::ConflictApplyResult;
use dohc_engine_runtime::NoFaults;
use dohc_engine_sync::ReplicationEnvelope;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::sync::Arc;

/// What a resolve answer spends on everything the REQUEST supplies, each
/// string counted at the number of places the answer serves it.
///
/// Read off the answer builder and rounded up: the object id rides
/// `object.id`, `snapshot.objectId` and `moment.objectId` in both the write
/// and the delete block; each moment id rides its own block's snapshot and
/// moment; the metadata pair rides both snapshots and both moments; the author
/// rides both moments, and its PARSED form is never longer than the string
/// measured here.
fn resolve_answer_beside_conflict_bytes(local: &LocalResolveDto) -> usize {
    let optional = |value: &Option<String>| value.as_deref().map_or(0, json_string_encoded_len);
    6 * json_string_encoded_len(&local.object_id)
        + 3 * json_string_encoded_len(&local.write_moment_id)
        + 3 * json_string_encoded_len(&local.delete_moment_id)
        + 4 * optional(&local.metadata_summary)
        + 4 * optional(&local.metadata_correlation_id)
        + 2 * optional(&local.author_json)
}

const CONFLICTS_PAGE_BYTE_BUDGET: usize = 256 * 1024;

const CONFLICTS_RESPONSE_ROW_LIMIT: usize =
    dohc_engine_domain::TEXT_CONFLICT_QUERY_LIMIT as usize - 1;

/// Reserve 64 KiB of the response budget for the envelope and continuation.
/// Larger rows omit side bodies for callers to fetch via `versionedText.readBlob`.
const CONFLICT_ROW_HARD_CAP_BYTES: usize = RESPONSE_FRAME_BYTES - 64 * 1024;

/// What a fully withheld resolve answer spends on JSON keys, punctuation and
/// every fixed-width field beside them — 64-hex digests, i64 counters, enum
/// strings, the `inbandLimitBytes` numbers each withheld body leaves behind.
pub const RESOLVE_ANSWER_SCAFFOLDING_BYTES: usize = 64 * 1024;

/// The one part of a resolve answer that no request supplies and no conflict
/// row carries: the metadata pair on the head a resolution REMOVES. The write
/// path that minted it bounded each field at `MAX_METADATA_FIELD_BYTES`
/// decoded, and escaping costs at most six bytes per byte, so both fields
/// together cannot pass this.
const RESOLVE_ANSWER_REMOVED_HEAD_METADATA_BYTES: usize = 2 * (6 * MAX_METADATA_FIELD_BYTES + 2);

/// Everything a resolve answer carries that is neither the conflict row nor
/// this request's own fields.
const RESOLVE_ANSWER_STRUCTURAL_BYTES: usize =
    RESOLVE_ANSWER_SCAFFOLDING_BYTES + RESOLVE_ANSWER_REMOVED_HEAD_METADATA_BYTES;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConflictListParams {
    status: Option<String>,
    #[serde(default)]
    after_conflict_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConflictOpenParams {
    conflict: Option<ConflictDto>,
    envelope: Option<ReplicationEnvelope>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConflictResolveParams {
    local: Option<LocalResolveDto>,
    envelope: Option<ReplicationEnvelope>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LocalResolveDto {
    conflict_id: String,
    resolution: String,
    merged_text: Option<String>,
    review_id: Option<String>,
    object_id: String,
    write_moment_id: String,
    delete_moment_id: String,
    metadata_origin: String,
    metadata_summary: Option<String>,
    metadata_correlation_id: Option<String>,
    author_json: Option<String>,
    now_ms: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConflictDto {
    id: String,
    workspace_id: String,
    path: String,
    target_version_id: String,
    source_version_id: String,
    created_at_ms: i64,
    updated_at_ms: i64,
    status: String,
    chosen_from: String,
    resolution: Option<String>,
    metadata: ConflictMetadataDto,
    base: ConflictStateDto,
    current: ConflictStateDto,
    incoming: ConflictStateDto,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConflictMetadataDto {
    origin: String,
    summary: Option<String>,
    correlation_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ConflictStateDto {
    path: String,
    content_kind: String,
    snapshot: Option<SnapshotDto>,
    metadata_summary: Option<String>,
    metadata_correlation_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SnapshotDto {
    workspace_id: String,
    version_id: String,
    object_id: String,
    path: String,
    text: String,
    blob_sha256: String,
    updated_at_ms: i64,
    latest_moment_id: String,
    metadata_origin: String,
}

impl ConflictDto {
    fn into_domain(self) -> Result<TextConflict, WireError> {
        // No size gate here on purpose. Everything a conflict row carries
        // that withholding cannot shrink is bounded once, at the shared
        // pre-persistence path both conflict opens funnel through
        // (`insert_text_conflict_if_absent`) — this DTO is only the local
        // route, and a peer's replicated open never passes through it.
        Ok(TextConflict {
            conflict_id: self.id,
            workspace_id: self.workspace_id,
            path: self.path,
            target_version_id: self.target_version_id,
            source_version_id: self.source_version_id,
            created_at_ms: self.created_at_ms,
            updated_at_ms: self.updated_at_ms,
            status: parse_status(&self.status)?,
            chosen_from: parse_choice(&self.chosen_from)?,
            resolution: self
                .resolution
                .as_deref()
                .map(parse_resolution)
                .transpose()?,
            metadata: ConflictMetadata {
                origin: self.metadata.origin,
                summary: self.metadata.summary,
                correlation_id: self.metadata.correlation_id,
            },
            base: self.base.into_domain()?,
            current: self.current.into_domain()?,
            incoming: self.incoming.into_domain()?,
        })
    }
}

impl ConflictStateDto {
    fn into_domain(self) -> Result<ConflictFileState, WireError> {
        let content_kind = match self.content_kind.as_str() {
            "text" => ConflictContentKind::Text,
            "binary" => ConflictContentKind::Binary,
            _ => {
                return Err(WireError::new(
                    ErrorCode::InvalidParams,
                    "unknown conflict content kind",
                ));
            }
        };
        Ok(ConflictFileState {
            path: self.path,
            snapshot: self.snapshot.map(SnapshotDto::into_domain).transpose()?,
            // This wire DTO carries no binary payload yet; a `content_kind:
            // "binary"` side arriving here has no blob reference and fails
            // closed downstream (`insert_text_conflict_if_absent`). Wiring an
            // actual binary payload through this RPC surface is out of scope
            // for BINCONFLICT (schema + persistence only).
            binary_sha256: None,
            binary_byte_length: None,
            binary_object_id: None,
            binary_latest_moment_id: None,
            binary_updated_at_ms: None,
            content_kind,
            metadata_summary: self.metadata_summary,
            metadata_correlation_id: self.metadata_correlation_id,
        })
    }
}

impl SnapshotDto {
    fn into_domain(self) -> Result<TextSnapshot, WireError> {
        let actual = dohc_engine_storage::hex_sha256(self.text.as_bytes());
        if self.blob_sha256 != actual {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "snapshot hash does not match text",
            ));
        }
        Ok(TextSnapshot {
            workspace_id: self.workspace_id,
            version_id: self.version_id,
            object_id: self.object_id,
            path: self.path,
            text: self.text,
            blob_sha256: self.blob_sha256,
            updated_at_ms: self.updated_at_ms,
            latest_moment_id: self.latest_moment_id,
            metadata_origin: self.metadata_origin,
            metadata_summary: None,
            metadata_correlation_id: None,
        })
    }
}

fn parse_status(raw: &str) -> Result<ConflictStatus, WireError> {
    match raw {
        "open" => Ok(ConflictStatus::Open),
        "resolved" => Ok(ConflictStatus::Resolved),
        _ => Err(WireError::new(
            ErrorCode::InvalidParams,
            "unknown conflict status",
        )),
    }
}

fn parse_choice(raw: &str) -> Result<ConflictChoice, WireError> {
    match raw {
        "current" => Ok(ConflictChoice::Current),
        "incoming" => Ok(ConflictChoice::Incoming),
        "merged" => Ok(ConflictChoice::Merged),
        _ => Err(WireError::new(
            ErrorCode::InvalidParams,
            "unknown conflict choice",
        )),
    }
}

fn parse_resolution(raw: &str) -> Result<ConflictResolution, WireError> {
    match raw {
        "kept-current" => Ok(ConflictResolution::KeptCurrent),
        "applied-incoming" => Ok(ConflictResolution::AppliedIncoming),
        "applied-merged" => Ok(ConflictResolution::AppliedMerged),
        _ => Err(WireError::new(
            ErrorCode::InvalidParams,
            "unknown conflict resolution",
        )),
    }
}

/// The answer to one local resolution, each body withheld past the in-band
/// cap, or every body withheld when `withhold_all` is set.
///
/// Cap each side, snapshot and moment body individually. When their sum
/// with metadata exceeds the response budget, withhold all bodies together.
fn resolve_answer_json(
    result: &ResolveTextConflictResult,
    placed: bool,
    withhold_all: bool,
) -> Value {
    let body = if withhold_all {
        TextBody::Withheld
    } else {
        TextBody::Capped
    };
    let moment = |record: &MomentRecord| {
        if withhold_all {
            withheld_moment_json(record)
        } else {
            moment_json(record)
        }
    };
    json!({
        "conflict": conflict_json(&result.conflict, body),
        "placed": placed,
        "write": result.write.as_ref().map(|write| json!({
            "object": file_object_json(&write.object),
            "snapshot": snapshot_json(&write.snapshot, body),
            "moment": moment(&write.moment),
        })),
        // The preimage is described by the MOMENT, not by the text view of
        // the head it removed. A resolution can remove a binary head, whose
        // view carries empty text and the binary hash in `blob_sha256` —
        // `snapshot_json` would report that as an empty TEXT file. So
        // `delete.before` carries no body to withhold.
        "delete": result.delete.as_ref().map(|delete| json!({
            "object": file_object_json(&delete.object),
            "before": snapshot_metadata_json(
                &delete.before,
                &delete.moment.before_content_kind,
                delete.moment.before_binary_sha256.as_deref(),
                delete.moment.before_byte_length,
            ),
            "moment": moment(&delete.moment),
        })),
    })
}

fn conflict_json(conflict: &TextConflict, body: TextBody) -> Value {
    json!({
        "id": conflict.conflict_id,
        "workspaceId": conflict.workspace_id,
        "path": conflict.path,
        "targetVersionId": conflict.target_version_id,
        "sourceVersionId": conflict.source_version_id,
        "createdAtMs": conflict.created_at_ms,
        "updatedAtMs": conflict.updated_at_ms,
        "status": conflict.status.as_str(),
        "chosenFrom": conflict.chosen_from.as_str(),
        "resolution": conflict.resolution.map(ConflictResolution::as_str),
        "metadata": {
            "origin": conflict.metadata.origin,
            "summary": conflict.metadata.summary,
            "correlationId": conflict.metadata.correlation_id
        },
        "base": conflict_state_json(&conflict.base, body),
        "current": conflict_state_json(&conflict.current, body),
        "incoming": conflict_state_json(&conflict.incoming, body)
    })
}

/// A listing's row: the conflict, and the newer version another computer
/// saved that waits behind it, or null.
fn listed_conflict_json(listed: &ListedTextConflict, body: TextBody) -> Value {
    let mut row = conflict_json(&listed.conflict, body);
    row["waitingVersion"] = listed
        .waiting_version
        .as_ref()
        .map_or(Value::Null, |waiting| {
            json!({
                "code": dohc_engine_sync::WAITING_VERSION_CODE,
                "objectId": waiting.object_id,
                "originId": waiting.origin_id,
                "originSeq": waiting.origin_seq,
            })
        });
    row["review"] = listed
        .review_id
        .as_ref()
        .map_or(Value::Null, |id| json!({ "id": id }));
    row
}

fn conflict_state_json(state: &ConflictFileState, body: TextBody) -> Value {
    json!({
        "path": state.path,
        "contentKind": state.content_kind.as_str(),
        "snapshot": state.snapshot.as_ref().map(|snapshot| snapshot_json(snapshot, body)),
        "binarySha256": state.binary_sha256,
        "binaryByteLength": state.binary_byte_length,
        "binaryObjectId": state.binary_object_id,
        "binaryLatestMomentId": state.binary_latest_moment_id,
        "metadataSummary": state.metadata_summary,
        "metadataCorrelationId": state.metadata_correlation_id
    })
}

fn replicated_conflict_json(outcome: ApplyOutcome<ConflictApplyResult>) -> Value {
    let mut value = match outcome.primary {
        ApplyDisposition::Applied(result) => {
            json!({
                "replicated": true,
                "status": "applied",
                "conflictId": result.conflict_id,
                "inserted": result.inserted,
                "matched": result.matched
            })
        }
        ApplyDisposition::Refused(refusal) => json!({
            "replicated": true,
            "status": "refused",
            "workspaceId": refusal.workspace_id,
            "originId": refusal.origin_id,
            "originSeq": refusal.origin_seq,
            "opKind": refusal.op_kind,
            "code": refusal.reason.code(),
            "reason": refusal.reason.message()
        }),
        ApplyDisposition::Skipped => json!({ "replicated": true, "status": "skipped" }),
        ApplyDisposition::Crashed { committed } => json!({
            "replicated": true,
            "status": "crashed",
            "committed": committed
        }),
    };
    if let Some(object) = value.as_object_mut() {
        if !outcome.refusals.is_empty() {
            object.insert(
                "refusals".to_owned(),
                Value::Array(
                    outcome
                        .refusals
                        .into_iter()
                        .map(|refusal| {
                            json!({
                                "workspaceId": refusal.workspace_id,
                                "originId": refusal.origin_id,
                                "originSeq": refusal.origin_seq,
                                "opKind": refusal.op_kind,
                                "code": refusal.reason.code(),
                                "reason": refusal.reason.message()
                            })
                        })
                        .collect(),
                ),
            );
        }
        if !outcome.sharing_declined.is_empty() {
            object.insert(
                "sharingDeclined".to_owned(),
                Value::Array(sharing_declined_json(outcome.sharing_declined)),
            );
        }
    }
    value
}

impl EngineService {
    pub(super) async fn conflicts_list(
        &self,
        ctx: &RequestContext,
        id: u64,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ConflictListParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let conflicts = open
            .actor
            .conflict_list(
                open.workspace_id.clone(),
                params.status,
                params.after_conflict_id,
                cancellation.token(),
            )
            .await
            .map_err(map_runtime)?;
        // The domain query returns sixteen candidates plus one lookahead, with
        // LIMIT applied before its blob joins hydrate the three text sides.
        let candidates = conflicts.len().min(CONFLICTS_RESPONSE_ROW_LIMIT);
        let mut rows: Vec<Value> = conflicts[..candidates]
            .iter()
            .map(|conflict| listed_conflict_json(conflict, TextBody::Full))
            .collect();
        // A row past the hard cap can never ship in band, and refusing it
        // would refuse its healthy neighbors and dead-end the cursor: an
        // over-cap row that is not first ends the page, the cursor advances
        // to it, and the next request makes it the leading row. Degrade that
        // row instead: withhold each side body, so the `blobSha256` and
        // `inbandLimitBytes` beside it route the caller to
        // `versionedText.readBlob` — the hydration `versionedText.read`
        // already uses.
        for (row, conflict) in rows.iter_mut().zip(&conflicts) {
            if serde_json::to_string(row).map_or(0, |s| s.len()) > CONFLICT_ROW_HARD_CAP_BYTES {
                // Every body, not just the over-cap ones: three sides of
                // 128 KiB each are individually in band, and beside metadata
                // near `CONFLICT_METADATA_BUDGET_BYTES` their sum still
                // carries the row past the cap. With every body withheld,
                // what remains is bounded at open, so the row fits.
                *row = listed_conflict_json(conflict, TextBody::Withheld);
            }
        }
        let included = byte_budget_cut_serialized_with_row_cap(
            &rows,
            CONFLICTS_PAGE_BYTE_BUDGET,
            CONFLICT_ROW_HARD_CAP_BYTES,
        );
        if included == 0 && !conflicts.is_empty() {
            // Only side bodies can be withheld. The shared conflict insert
            // path bounds the remaining strings before persistence.
            let observed = rows
                .first()
                .and_then(|row| serde_json::to_string(row).ok())
                .map_or(0, |serialized| serialized.len());
            return Err(WireError::new(
                ErrorCode::LimitExceeded,
                format!(
                    "conflict-row-exceeds-wire-limit: a conflicts.list row is capped at \
                     CONFLICT_ROW_HARD_CAP_BYTES = {CONFLICT_ROW_HARD_CAP_BYTES} serialized \
                     bytes; observed {observed} bytes after withholding"
                ),
            ));
        }
        let next_after_conflict_id = (included < conflicts.len())
            .then(|| {
                conflicts[..included]
                    .last()
                    .map(|listed| listed.conflict.conflict_id.clone())
            })
            .flatten();
        let page_json = |rows: &[Value]| {
            json!({
                "conflicts": rows,
                "nextAfterConflictId": next_after_conflict_id,
            })
        };
        let mut page = page_json(&rows[..included]);
        // The continuation repeats the last id outside the row. Measure the
        // entire page and drop all bodies if it exceeds the response budget.
        //
        // The withheld page fits. A fully withheld row costs its non-withheld
        // strings plus scaffolding — `CONFLICT_METADATA_BUDGET_BYTES` plus
        // `CONFLICT_ROW_STRUCTURAL_HEADROOM_BYTES`, both bounded before
        // persistence — and that budget counts the conflict id twice, which is
        // precisely the continuation's copy. A page of several rows is bounded
        // instead by `CONFLICTS_PAGE_BYTE_BUDGET`, which admits a row after the
        // first only while the running total stays inside it, and its
        // continuation is one of those rows' ids.
        if response_encoded_bytes(id, &page) > RESPONSE_FRAME_BYTES {
            let withheld: Vec<Value> = conflicts[..included]
                .iter()
                .map(|conflict| listed_conflict_json(conflict, TextBody::Withheld))
                .collect();
            page = page_json(&withheld);
            let observed = response_encoded_bytes(id, &page);
            if observed > RESPONSE_FRAME_BYTES {
                return Err(WireError::new(
                    ErrorCode::LimitExceeded,
                    format!(
                        "conflict-page-exceeds-wire-limit: a conflicts.list response is capped \
                         at {RESPONSE_FRAME_BYTES} encoded \
                         bytes; observed {observed} encoded bytes after withholding every body"
                    ),
                ));
            }
        }
        Ok(page)
    }

    pub(super) async fn conflicts_open(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ConflictOpenParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        if let Some(envelope) = params.envelope {
            enforce_workspace(&open, &envelope.workspace_id)?;
            let result = open
                .actor
                .conflict_apply_replicated(
                    envelope,
                    Arc::new(NoFaults),
                    self.leases.scoped(&open.root),
                    cancellation.token(),
                )
                .await
                .map_err(map_runtime)?;
            // A replay reconciles too: the update its original owed may not
            // have run.
            if matches!(&result.primary, ApplyDisposition::Applied(_))
                || self.reconciles_collections_itself(&open)
            {
                self.collections_changed(ctx, &open).await;
            }
            return Ok(replicated_conflict_json(result));
        }
        let conflict = params
            .conflict
            .ok_or_else(|| {
                WireError::new(ErrorCode::InvalidParams, "missing conflict or envelope")
            })?
            .into_domain()?;
        enforce_workspace(&open, &conflict.workspace_id)?;
        let inserted = open
            .actor
            .conflict_open(Box::new(conflict), Arc::new(NoFaults), cancellation.token())
            .await
            .map_err(map_runtime)?;
        if inserted || self.reconciles_collections_itself(&open) {
            self.collections_changed(ctx, &open).await;
        }
        Ok(json!({ "inserted": inserted }))
    }

    pub(super) async fn conflicts_resolve(
        &self,
        ctx: &RequestContext,
        id: u64,
        handle: Option<WorkspaceHandle>,
        params: Value,
        request_id: Option<String>,
    ) -> Result<Value, WireError> {
        let params: ConflictResolveParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        if let Some(envelope) = params.envelope {
            enforce_workspace(&open, &envelope.workspace_id)?;
            // It can move a large file, as a pull can.
            let capture = if open
                .actor
                .can_track_large_files()
                .await
                .map_err(map_runtime)?
            {
                Some(tokio::select! {
                    biased;
                    () = cancellation.token.cancelled() => {
                        return Err(cancellation.interruption("conflicts.resolve"));
                    }
                    guard = open.capture_apply_gate.lock() => guard,
                })
            } else {
                None
            };
            let result = open
                .actor
                .conflict_apply_replicated(
                    envelope,
                    Arc::new(NoFaults),
                    self.leases.scoped(&open.root),
                    cancellation.token(),
                )
                .await
                .map_err(map_runtime);
            drop(capture);
            let result = result?;
            // A replay reconciles too: the update its original owed may not
            // have run.
            if matches!(&result.primary, ApplyDisposition::Applied(_))
                || self.reconciles_collections_itself(&open)
            {
                self.collections_changed(ctx, &open).await;
            }
            return Ok(replicated_conflict_json(result));
        }
        let local = params.local.ok_or_else(|| {
            WireError::new(
                ErrorCode::InvalidParams,
                "missing local resolve or envelope",
            )
        })?;
        validate_metadata_fields(
            local.metadata_summary.as_deref(),
            local.metadata_correlation_id.as_deref(),
        )?;
        let metadata_origin = validated_origin(Some(&local.metadata_origin))?;
        // Reserve space for the withheld answer before committing. If a
        // response exceeds the negotiated frame, the daemon sends
        // `response-wire-limit-exceeded` and keeps the connection open,
        // but the caller loses the acknowledgement of the committed write.
        //
        // The reservation is an upper bound, not an estimate. Every string a
        // withheld answer serves is one of three things:
        //   1. the conflict row's own strings, measured against this budget in
        //      the transaction that serves them (`non_withheld_encoded_bytes`);
        //   2. this request's identifiers and metadata, counted here at every
        //      place the answer repeats them;
        //   3. scaffolding, fixed-width fields, and the removed head's
        //      metadata pair — `RESOLVE_ANSWER_STRUCTURAL_BYTES`.
        // The write and delete blocks describe the live head, which
        // `live_state_matches_conflict_current` requires to match the recorded
        // current side on path, object and latest moment, so (1) already
        // counts those identifiers.
        //
        // A large legitimate resolve measured 655,980 encoded bytes against
        // a budget of about 8.13 MB.
        let conflict_answer_budget_bytes = RESPONSE_FRAME_BYTES
            .saturating_sub(resolve_answer_beside_conflict_bytes(&local))
            .saturating_sub(RESOLVE_ANSWER_STRUCTURAL_BYTES);
        let resolution = match local.resolution.as_str() {
            "keep-current" => ResolveConflictKind::KeepCurrent,
            "apply-incoming" => ResolveConflictKind::ApplyIncoming,
            "apply-merged" => {
                let text = local.merged_text.ok_or_else(|| {
                    WireError::new(ErrorCode::InvalidParams, "missing merged text")
                })?;
                ResolveConflictKind::ApplyMerged { text }
            }
            _ => {
                return Err(WireError::new(
                    ErrorCode::InvalidParams,
                    "unknown conflict resolution",
                ));
            }
        };
        let scoped_leases = self.leases.scoped(&open.root);
        let (result, placed) = open
            .actor
            .conflict_resolve_indexed(
                ResolveTextConflict {
                    workspace_id: open.workspace_id.clone(),
                    conflict_id: local.conflict_id,
                    resolution,
                    object_id: local.object_id,
                    write_moment_id: local.write_moment_id,
                    delete_moment_id: local.delete_moment_id,
                    metadata_origin,
                    metadata_summary: local.metadata_summary,
                    metadata_correlation_id: local.metadata_correlation_id,
                    author_json: local.author_json,
                    now_ms: local.now_ms.unwrap_or(now_ms()?),
                    request_id,
                    conflict_answer_budget_bytes,
                },
                local.review_id,
                scoped_leases,
                open.root.clone(),
                Arc::new(self.self_writes.scoped(&open.root)),
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await
            .map_err(map_runtime)?;
        if let Some(write) = result.write.as_ref() {
            crate::events::emit_automation_claimed(
                &self.events,
                &open.workspace_id,
                &write.automation_claims,
            );
        }
        self.collections_changed(ctx, &open).await;
        let mut answer = resolve_answer_json(&result, placed, false);
        // The transaction reserved room for the withheld answer. If the
        // bodies push it over budget, keep their digests for hydration
        // through `versionedText.readBlob`.
        if response_encoded_bytes(id, &answer) > RESPONSE_FRAME_BYTES {
            answer = resolve_answer_json(&result, placed, true);
        }
        Ok(answer)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_engine_runtime::ApplyDisposition;
    use dohc_engine_runtime::ApplyOutcome;
    use serde_json::json;

    #[test]
    fn replicated_conflict_json_surfaces_an_acked_refusal() {
        let value = replicated_conflict_json(ApplyOutcome::new(ApplyDisposition::Refused(
            dohc_engine_sync::ReplicationRefusal {
                workspace_id: "ws".to_owned(),
                origin_id: "peer".to_owned(),
                origin_seq: 7,
                op_kind: "conflict.open".to_owned(),
                reason: dohc_engine_sync::RefusalReason::InvalidInput {
                    reason: "conflict.open must describe an unresolved conflict".to_owned(),
                },
            },
        )));

        assert_eq!(
            value,
            json!({
                "replicated": true,
                "status": "refused",
                "workspaceId": "ws",
                "originId": "peer",
                "originSeq": 7,
                "opKind": "conflict.open",
                "code": "invalid-input",
                "reason": "conflict.open must describe an unresolved conflict"
            })
        );
    }

    /// Capture may be reading a large file that the resolve would move.
    #[tokio::test]
    async fn a_replicated_resolve_waits_for_capture_in_a_home_with_large_files() {
        let scratch = dohc_engine_testkit::ScratchDir::new().expect("scratch");
        let supervisor: &'static crate::WorkspaceSupervisor =
            Box::leak(Box::new(crate::WorkspaceSupervisor::new()));
        let service = EngineService::with_supervisor(supervisor);
        let opened = service
            .workspace_open(
                &RequestContext::unbounded(),
                json!({
                    "rootDir": scratch.path().to_string_lossy(),
                    "workspaceId": "ws",
                    "captureMode": "none",
                }),
            )
            .await
            .expect("open");
        let handle: WorkspaceHandle =
            serde_json::from_value(opened["workspace"].clone()).expect("handle");
        let open = service.open(Some(&handle)).expect("open handle");
        let resolve = async |deadline: Option<std::time::Instant>| {
            let mut ctx = RequestContext::unbounded();
            ctx.deadline = deadline;
            let envelope = json!({
                "workspaceId": "ws", "originId": "peer", "originSeq": 1, "relaySeq": 1,
                "opKind": "conflict.resolve", "payload": {}, "recordedAtMs": 1,
            });
            service
                .conflicts_resolve(
                    &ctx,
                    1,
                    Some(handle.clone()),
                    json!({ "envelope": envelope }),
                    None,
                )
                .await
                .map_err(|error| error.code)
        };
        let soon = || Some(std::time::Instant::now() + std::time::Duration::from_millis(200));
        let capture = open.capture_apply_gate.lock().await;
        assert_ne!(resolve(None).await.err(), Some(ErrorCode::DeadlineExceeded));
        dohc_engine_storage::EngineStore::open(open.actor.database_path(), 1)
            .expect("store")
            .enable_large_files(1)
            .expect("large files");
        assert_eq!(
            resolve(soon()).await.err(),
            Some(ErrorCode::DeadlineExceeded)
        );
        drop(capture);
        assert_ne!(resolve(None).await.err(), Some(ErrorCode::DeadlineExceeded));
        service.workspace_close(Some(handle)).await.expect("close");
    }
}
