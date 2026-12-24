use crate::EngineService;
use crate::rpc::capture::MAX_DESKTOP_CAPTURE_TEXT_BYTES;
use crate::rpc::error::map_runtime;
use crate::rpc::history::moment_json;
use crate::rpc::reads::MAX_INBAND_CONTENT_BYTES;
use crate::rpc::reads::TextBody;
use crate::rpc::reads::file_object_json;
use crate::rpc::reads::snapshot_json;
use crate::rpc::reads::snapshot_metadata_json;
use crate::rpc::request::OperationCancellation;
use crate::rpc::request::now_ms;
use crate::rpc::request::parse;
use crate::rpc::request::validate_metadata_fields;
use crate::rpc::request::validated_author;
use crate::rpc::request::validated_origin;
use crate::rpc::workspace::validate_workspace_param;
use base64::Engine as _;
use dohc_engine_domain::CompareTextFileVersions;
use dohc_engine_domain::ComparisonStatus;
use dohc_engine_domain::DeleteTextFile;
use dohc_engine_domain::MergeTextFileFromVersion;
use dohc_engine_domain::MergeTextFileResult;
use dohc_engine_domain::MergeUnchangedReason;
use dohc_engine_domain::MomentOp;
use dohc_engine_domain::RenameTextFile;
use dohc_engine_domain::RollbackTextFileMutation;
use dohc_engine_domain::WriteBinary;
use dohc_engine_domain::WriteText;
use dohc_engine_domain::validate_addressable_plaintext_path;
use dohc_engine_protocol::error::ErrorCode;
use dohc_engine_protocol::error::WireError;
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_protocol::wire::Request;
use dohc_engine_protocol::wire::WorkspaceHandle;
use dohc_engine_runtime::NoFaults;
use dohc_engine_runtime::PostCommitMaterializeOutcome;
use dohc_engine_runtime::RuntimeError;
use dohc_engine_sync::LivePageUnderFolder;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionedTextWriteParams {
    #[serde(default)]
    workspace_id: Option<String>,
    version_id: String,
    #[serde(default)]
    object_id: Option<String>,
    path: String,
    text: String,
    #[serde(default)]
    publish: bool,
    #[serde(default)]
    restore_before_moment_id: Option<String>,
    #[serde(default)]
    create_only: bool,
    #[serde(default)]
    expected_sha256: Option<String>,
    #[serde(default)]
    expected_path_clear_since_order: Option<i64>,
    #[serde(default)]
    expected_path_clear_object_id: Option<String>,
    #[serde(default)]
    expected_path_clear_head_moment_id: Option<String>,
    #[serde(default)]
    moment_id: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default)]
    author: Option<Value>,
    #[serde(default)]
    now_ms: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionedTextWriteBlobParams {
    #[serde(default)]
    workspace_id: Option<String>,
    version_id: String,
    #[serde(default)]
    object_id: Option<String>,
    path: String,
    sha256: String,
    bytes_base64: String,
    #[serde(default)]
    publish: bool,
    #[serde(default)]
    restore_before_moment_id: Option<String>,
    #[serde(default)]
    create_only: bool,
    #[serde(default)]
    expected_sha256: Option<String>,
    #[serde(default)]
    expected_path_clear_since_order: Option<i64>,
    #[serde(default)]
    expected_path_clear_object_id: Option<String>,
    #[serde(default)]
    expected_path_clear_head_moment_id: Option<String>,
    #[serde(default)]
    moment_id: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default)]
    author: Option<Value>,
    #[serde(default)]
    now_ms: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionedBinaryWriteParams {
    #[serde(default)]
    workspace_id: Option<String>,
    version_id: String,
    #[serde(default)]
    create_only: bool,
    #[serde(default)]
    expected_sha256: Option<String>,
    #[serde(default)]
    expected_path_clear_since_order: Option<i64>,
    #[serde(default)]
    expected_path_clear_object_id: Option<String>,
    #[serde(default)]
    expected_path_clear_head_moment_id: Option<String>,
    #[serde(default)]
    restore_before_moment_id: Option<String>,
    #[serde(default)]
    object_id: Option<String>,
    path: String,
    #[serde(default)]
    bytes: Option<Vec<u8>>,
    #[serde(default)]
    bytes_base64: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default)]
    author: Option<Value>,
    #[serde(default)]
    moment_id: Option<String>,
    #[serde(default)]
    now_ms: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionedBinaryWriteBlobParams {
    #[serde(default)]
    workspace_id: Option<String>,
    version_id: String,
    #[serde(default)]
    create_only: bool,
    #[serde(default)]
    expected_sha256: Option<String>,
    #[serde(default)]
    expected_path_clear_since_order: Option<i64>,
    #[serde(default)]
    expected_path_clear_object_id: Option<String>,
    #[serde(default)]
    expected_path_clear_head_moment_id: Option<String>,
    #[serde(default)]
    restore_before_moment_id: Option<String>,
    #[serde(default)]
    object_id: Option<String>,
    path: String,
    sha256: String,
    #[serde(default)]
    bytes_base64: Option<String>,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default)]
    author: Option<Value>,
    #[serde(default)]
    moment_id: Option<String>,
    #[serde(default)]
    now_ms: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionedTextRenameParams {
    #[serde(default)]
    workspace_id: Option<String>,
    version_id: String,
    from_path: String,
    to_path: String,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default)]
    author: Option<Value>,
    #[serde(default)]
    now_ms: Option<i64>,
    /// The `capture.hold` this rename records under; refused once it ended.
    #[serde(default)]
    capture_hold_id: Option<String>,
}

/// Preflight the author before settling documents or changing the disk.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionedTextCheckMoveParams {
    version_id: String,
    path: String,
    #[serde(default)]
    author: Option<Value>,
    /// The change that takes the path away. A duplicate leaves it out and
    /// checks only this computer's hosted pages.
    #[serde(default)]
    change: Option<PathChange>,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
enum PathChange {
    MovePage,
    MoveFolder,
    /// A delete of a page or a folder: both checks run.
    Delete,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionedTextDeleteParams {
    #[serde(default)]
    workspace_id: Option<String>,
    version_id: String,
    path: String,
    #[serde(default)]
    expected_object_id: Option<String>,
    #[serde(default)]
    expected_sha256: Option<String>,
    #[serde(default)]
    expected_path_clear_since_order: Option<i64>,
    #[serde(default)]
    expected_path_clear_object_id: Option<String>,
    #[serde(default)]
    expected_path_clear_head_moment_id: Option<String>,
    /// Delete only if the path is still missing on disk when the engine
    /// applies the delete: the caller saw it missing, and a replace can empty
    /// the name for a moment.
    #[serde(default)]
    only_if_absent_on_disk: bool,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default)]
    author: Option<Value>,
    #[serde(default)]
    now_ms: Option<i64>,
    /// The `capture.hold` this delete records under; refused once it ended.
    #[serde(default)]
    capture_hold_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionedTextRollbackParams {
    #[serde(default)]
    workspace_id: Option<String>,
    version_id: String,
    path: String,
    mutation_moment_id: String,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    author: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionedTextCompareParams {
    #[serde(default)]
    workspace_id: Option<String>,
    path: String,
    source_version_id: String,
    target_version_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct VersionedTextMergeParams {
    #[serde(default)]
    workspace_id: Option<String>,
    path: String,
    source_version_id: String,
    target_version_id: String,
    #[serde(default)]
    origin: Option<String>,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
    #[serde(default)]
    author: Option<Value>,
    #[serde(default)]
    now_ms: Option<i64>,
}

/// One comparison side as a versioned read value. A binary side reports the
/// same shape `versionedText.read` gives a binary head: empty text, the binary
/// content address in both hash fields, and the blob's byte length.
fn comparison_side_json(side: &dohc_engine_domain::ComparisonSide) -> Value {
    if !side.binary {
        return snapshot_json(&side.snapshot, TextBody::Full);
    }
    json!({
        "workspaceId": side.snapshot.workspace_id,
        "versionId": side.snapshot.version_id,
        "objectId": side.snapshot.object_id,
        "path": side.snapshot.path,
        "text": "",
        "contentKind": "binary",
        "sha256": side.snapshot.blob_sha256,
        "byteLength": side.byte_length,
        "blobSha256": side.snapshot.blob_sha256,
        "updatedAtMs": side.snapshot.updated_at_ms,
        "latestMomentId": side.snapshot.latest_moment_id,
        "metadataOrigin": side.snapshot.metadata_origin,
        "metadataSummary": side.snapshot.metadata_summary,
        "metadataCorrelationId": side.snapshot.metadata_correlation_id
    })
}

fn comparison_json(comparison: &dohc_engine_domain::VersionedTextComparison) -> Value {
    json!({
        "workspaceId": comparison.workspace_id,
        "path": comparison.path,
        "targetVersionId": comparison.target_version_id,
        "sourceVersionId": comparison.source_version_id,
        "base": comparison.base.as_ref().map(comparison_side_json),
        "current": comparison.current.as_ref().map(comparison_side_json),
        "incoming": comparison.incoming.as_ref().map(comparison_side_json),
        "status": match comparison.status {
            ComparisonStatus::Same => "same",
            ComparisonStatus::IncomingChanged => "incoming-changed",
            ComparisonStatus::CurrentChanged => "current-changed",
            ComparisonStatus::Diverged => "diverged",
        },
    })
}

fn parse_path_clear_since(
    order: Option<i64>,
    object_id: Option<String>,
    head_moment_id: Option<String>,
) -> Result<Option<dohc_engine_runtime::PathClearSince>, WireError> {
    if matches!(head_moment_id.as_deref(), Some("")) {
        return Err(WireError::new(
            ErrorCode::InvalidParams,
            "expectedPathClearHeadMomentId must not be empty",
        ));
    }
    match (order, object_id) {
        (None, None) => {
            if head_moment_id.is_some() {
                return Err(WireError::new(
                    ErrorCode::InvalidParams,
                    "expectedPathClearHeadMomentId requires expectedPathClearSinceOrder and expectedPathClearObjectId",
                ));
            }
            Ok(None)
        }
        (Some(after_moment_order), Some(allowed_object_id)) if !allowed_object_id.is_empty() => {
            Ok(Some(dohc_engine_runtime::PathClearSince {
                after_moment_order,
                allowed_object_id,
                expected_head_moment_id: head_moment_id,
            }))
        }
        _ => Err(WireError::new(
            ErrorCode::InvalidParams,
            "expectedPathClearSinceOrder and expectedPathClearObjectId must be provided together",
        )),
    }
}

fn materialize_outcome_name(outcome: PostCommitMaterializeOutcome) -> &'static str {
    match outcome {
        PostCommitMaterializeOutcome::Applied => "applied",
        PostCommitMaterializeOutcome::Parked => "parked",
        PostCommitMaterializeOutcome::Skipped => "skipped",
        PostCommitMaterializeOutcome::Conflict => "conflict",
        PostCommitMaterializeOutcome::Superseded => "superseded",
        PostCommitMaterializeOutcome::Error => "error",
    }
}

/// Whether a text write can need a Collection reconcile: a new record to
/// adopt, or a schema. An edit to an existing record needs none.
fn can_move_collections(path: &str, created: bool) -> bool {
    (created && dohc_engine_domain::collections::is_collection_markdown_path(path))
        || path.rsplit('/').next()
            == Some(dohc_engine_domain::collections::COLLECTION_SCHEMA_FILENAME)
}

impl EngineService {
    pub(super) async fn versioned_text_write(
        &self,
        ctx: &RequestContext,
        request: Request,
    ) -> Result<Value, WireError> {
        let params: VersionedTextWriteParams = parse(request.params)?;
        if params.text.len() > MAX_DESKTOP_CAPTURE_TEXT_BYTES {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "content-exceeds-inband-cap",
            ));
        }
        self.publish_text(
            ctx,
            request.workspace.as_ref(),
            request.id,
            request.idempotency_key,
            params,
        )
        .await
    }

    async fn publish_text(
        &self,
        ctx: &RequestContext,
        handle: Option<&WorkspaceHandle>,
        wire_request_id: u64,
        request_id: Option<String>,
        params: VersionedTextWriteParams,
    ) -> Result<Value, WireError> {
        let open = self.open(handle)?;
        validate_workspace_param(params.workspace_id.as_deref(), &open.workspace_id)?;
        let path = params.path.clone();
        let text = params.text;
        let origin = validated_origin(params.origin.as_deref())?;
        validate_metadata_fields(params.summary.as_deref(), params.correlation_id.as_deref())?;
        let author_json = validated_author(params.author.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let session_serial = self
            .mutation_session_guard(&open, &cancellation, "versionedText.write (queued)")
            .await?;
        self.ensure_path_not_leased(&open, &params.version_id, &path)
            .await?;
        let object_id = params.object_id.unwrap_or_else(|| {
            self.generated_rpc_id("object", wire_request_id, request_id.as_deref(), &path)
        });
        let moment_id = params.moment_id.unwrap_or_else(|| {
            self.generated_rpc_id("moment", wire_request_id, request_id.as_deref(), &path)
        });
        let input = WriteText {
            workspace_id: open.workspace_id.clone(),
            version_id: params.version_id,
            object_id,
            path,
            text,
            moment_id,
            request_id,
            metadata_origin: origin,
            metadata_summary: params.summary,
            metadata_correlation_id: params.correlation_id,
            author_json,
            now_ms: params.now_ms.unwrap_or(now_ms()?),
        };
        let path_clear_since = parse_path_clear_since(
            params.expected_path_clear_since_order,
            params.expected_path_clear_object_id,
            params.expected_path_clear_head_moment_id,
        )?;
        if !params.publish
            && (params.create_only
                || params.expected_sha256.is_some()
                || path_clear_since.is_some())
        {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "write conditions require publication",
            ));
        }
        let result = if params.publish {
            open.actor
                .versioned_text_publish(
                    input,
                    open.root.clone(),
                    dohc_engine_runtime::WriteConditions {
                        create_only: params.create_only,
                        expected_sha256: params.expected_sha256,
                        path_clear_since,
                    },
                    params.restore_before_moment_id,
                    Arc::new(self.self_writes.scoped(&open.root)),
                    Arc::new(NoFaults),
                    cancellation.token(),
                )
                .await
        } else {
            open.actor
                .versioned_text_write_indexed_with_history(
                    input,
                    open.root.clone(),
                    params.restore_before_moment_id,
                    Arc::new(NoFaults),
                    cancellation.token(),
                )
                .await
                .map(|write| dohc_engine_runtime::TextWriteExecutionResult {
                    write,
                    materialized: false,
                    materialize_outcome: PostCommitMaterializeOutcome::Skipped,
                })
        };
        drop(session_serial);
        let execution = result.map_err(map_runtime)?;
        let result = execution.write;
        crate::events::emit_automation_claimed(
            &self.events,
            &open.workspace_id,
            &result.automation_claims,
        );
        if result.added_record {
            self.events.emit(
                crate::CAPTURE_MOMENT_RECORDED_EVENT,
                crate::capture_driver::moment_recorded_payload(
                    &open.workspace_id,
                    std::slice::from_ref(&result.snapshot.path),
                    &[],
                ),
            );
        }
        // With capture, the pass that sees the file adopts any other new record or
        // reads a changed schema. Without it, that happens now, or the next
        // text write, push, or terminal page's commit runs it. A replay of
        // the same request reconciles too, and any text write runs an update
        // still owed unless a pull is between pages.
        if self.reconciles_collections_itself(&open) {
            if can_move_collections(&result.snapshot.path, !result.moment.before_present) {
                self.collections_landed(&open);
            }
            self.settle_owed_collections(ctx, &open).await;
        }
        if open.projects_collections() && can_move_collections(&result.snapshot.path, true) {
            open.request_collection_reconcile();
        }
        Ok(json!({
            "object": file_object_json(&result.object),
            "snapshot": snapshot_json(&result.snapshot, TextBody::Capped),
            "moment": moment_json(&result.moment),
            "deduped": result.deduped,
            "materialized": execution.materialized,
            "materializeOutcome": materialize_outcome_name(execution.materialize_outcome),
        }))
    }

    pub(super) async fn versioned_text_write_blob(
        &self,
        ctx: &RequestContext,
        request: Request,
    ) -> Result<Value, WireError> {
        let parsed: VersionedTextWriteBlobParams = parse(request.params)?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&parsed.bytes_base64)
            .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid-input"))?;
        if bytes.len() > dohc_engine_domain::MAX_TEXT_BYTES {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "content-exceeds-capture-cap",
            ));
        }
        if dohc_engine_storage::hex_sha256(&bytes) != parsed.sha256 {
            return Err(WireError::new(ErrorCode::InvalidParams, "invalid-input"));
        }
        let text = String::from_utf8(bytes)
            .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid-utf8"))?;
        self.publish_text(
            ctx,
            request.workspace.as_ref(),
            request.id,
            request.idempotency_key,
            VersionedTextWriteParams {
                workspace_id: parsed.workspace_id,
                version_id: parsed.version_id,
                object_id: parsed.object_id,
                path: parsed.path,
                text,
                publish: parsed.publish,
                restore_before_moment_id: parsed.restore_before_moment_id,
                create_only: parsed.create_only,
                expected_sha256: parsed.expected_sha256,
                expected_path_clear_since_order: parsed.expected_path_clear_since_order,
                expected_path_clear_object_id: parsed.expected_path_clear_object_id,
                expected_path_clear_head_moment_id: parsed.expected_path_clear_head_moment_id,
                moment_id: parsed.moment_id,
                origin: parsed.origin,
                summary: parsed.summary,
                correlation_id: parsed.correlation_id,
                author: parsed.author,
                now_ms: parsed.now_ms,
            },
        )
        .await
    }

    pub(super) async fn versioned_binary_write(
        &self,
        ctx: &RequestContext,
        request: Request,
    ) -> Result<Value, WireError> {
        let params: VersionedBinaryWriteParams = parse(request.params)?;
        let open = self.open(request.workspace.as_ref())?;
        validate_workspace_param(params.workspace_id.as_deref(), &open.workspace_id)?;
        let path = params.path.clone();
        let bytes = match (params.bytes, params.bytes_base64) {
            (Some(bytes), None) => bytes,
            (None, Some(encoded)) => base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid-input"))?,
            _ => return Err(WireError::new(ErrorCode::InvalidParams, "invalid-input")),
        };
        if bytes.len() > MAX_INBAND_CONTENT_BYTES {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "content-exceeds-inband-cap",
            ));
        }
        let origin = validated_origin(params.origin.as_deref())?;
        validate_metadata_fields(params.summary.as_deref(), params.correlation_id.as_deref())?;
        let author_json = validated_author(params.author.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let session_serial = self
            .mutation_session_guard(&open, &cancellation, "versionedBinary.write (queued)")
            .await?;
        self.ensure_path_not_leased(&open, &params.version_id, &path)
            .await?;
        let request_id = request.idempotency_key;
        let object_id = params.object_id.unwrap_or_else(|| {
            self.generated_rpc_id("object", request.id, request_id.as_deref(), &path)
        });
        let moment_id = params.moment_id.unwrap_or_else(|| {
            self.generated_rpc_id("moment", request.id, request_id.as_deref(), &path)
        });
        let path_clear_since = parse_path_clear_since(
            params.expected_path_clear_since_order,
            params.expected_path_clear_object_id,
            params.expected_path_clear_head_moment_id,
        )?;
        let execution = open
            .actor
            .versioned_binary_write_with_conditions(
                WriteBinary {
                    workspace_id: open.workspace_id.clone(),
                    version_id: params.version_id,
                    object_id,
                    path,
                    bytes,
                    moment_id,
                    metadata_origin: origin,
                    metadata_summary: params.summary,
                    metadata_correlation_id: params.correlation_id,
                    author_json,
                    now_ms: params.now_ms.unwrap_or(now_ms()?),
                    request_id,
                },
                open.root.clone(),
                dohc_engine_runtime::WriteConditions {
                    create_only: params.create_only,
                    expected_sha256: params.expected_sha256,
                    path_clear_since,
                },
                params.restore_before_moment_id,
                Arc::new(self.self_writes.scoped(&open.root)),
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await;
        drop(session_serial);
        let execution = execution.map_err(map_runtime)?;
        let result = execution.write;
        Ok(json!({
            "object": file_object_json(&result.object),
            "snapshot": {
                "objectId": result.object_id,
                "path": result.path,
                "contentKind": "binary",
                "text": "",
                "sha256": result.sha256,
                "byteLength": result.byte_length,
                "updatedAtMs": result.updated_at_ms,
                "latestMomentId": result.moment.moment_id,
            },
            "moment": moment_json(&result.moment),
            "deduped": result.deduped,
            "materializeEnqueued": result.materialize_enqueued,
            "materialized": execution.materialized,
            "materializeOutcome": materialize_outcome_name(execution.materialize_outcome),
        }))
    }

    pub(super) async fn versioned_binary_write_blob(
        &self,
        ctx: &RequestContext,
        request: Request,
    ) -> Result<Value, WireError> {
        let params: VersionedBinaryWriteBlobParams = parse(request.params)?;
        let open = self.open(request.workspace.as_ref())?;
        validate_workspace_param(params.workspace_id.as_deref(), &open.workspace_id)?;
        if params.sha256.len() != 64 || !params.sha256.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(WireError::new(ErrorCode::InvalidParams, "invalid-input"));
        }
        let sha256 = params.sha256.to_ascii_lowercase();
        let path = params.path.clone();
        let origin = validated_origin(params.origin.as_deref())?;
        validate_metadata_fields(params.summary.as_deref(), params.correlation_id.as_deref())?;
        let author_json = validated_author(params.author.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let bytes = match params.bytes_base64 {
            Some(encoded) => {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(encoded)
                    .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid-input"))?;
                if bytes.len() > dohc_engine_domain::MAX_CAPTURE_BINARY_FILE_BYTES {
                    return Err(WireError::new(
                        ErrorCode::InvalidParams,
                        "content-exceeds-capture-cap",
                    ));
                }
                let actual = dohc_engine_storage::hex_sha256(&bytes);
                if actual != sha256 {
                    return Err(WireError::new(ErrorCode::InvalidParams, "invalid-input"));
                }
                bytes
            }
            None => {
                let blob = Self::read_under_ctx(
                    &cancellation,
                    "versionedBinary.writeBlob",
                    open.actor
                        .read_binary_blob_for_egress(open.workspace_id.clone(), sha256),
                )
                .await?
                .ok_or_else(|| WireError::new(ErrorCode::InvalidParams, "file-not-found"))?;
                blob.bytes
                    .ok_or_else(|| WireError::new(ErrorCode::Internal, "state-corrupt"))?
            }
        };
        let session_serial = self
            .mutation_session_guard(&open, &cancellation, "versionedBinary.writeBlob (queued)")
            .await?;
        self.ensure_path_not_leased(&open, &params.version_id, &path)
            .await?;
        let request_id = request.idempotency_key;
        let object_id = params.object_id.unwrap_or_else(|| {
            self.generated_rpc_id("object", request.id, request_id.as_deref(), &path)
        });
        let moment_id = params.moment_id.unwrap_or_else(|| {
            self.generated_rpc_id("moment", request.id, request_id.as_deref(), &path)
        });
        let path_clear_since = parse_path_clear_since(
            params.expected_path_clear_since_order,
            params.expected_path_clear_object_id,
            params.expected_path_clear_head_moment_id,
        )?;
        let execution = open
            .actor
            .versioned_binary_write_with_conditions(
                WriteBinary {
                    workspace_id: open.workspace_id.clone(),
                    version_id: params.version_id,
                    object_id,
                    path,
                    bytes,
                    moment_id,
                    metadata_origin: origin,
                    metadata_summary: params.summary,
                    metadata_correlation_id: params.correlation_id,
                    author_json,
                    now_ms: params.now_ms.unwrap_or(now_ms()?),
                    request_id,
                },
                open.root.clone(),
                dohc_engine_runtime::WriteConditions {
                    create_only: params.create_only,
                    expected_sha256: params.expected_sha256,
                    path_clear_since,
                },
                params.restore_before_moment_id,
                Arc::new(self.self_writes.scoped(&open.root)),
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await;
        drop(session_serial);
        let execution = execution.map_err(map_runtime)?;
        let result = execution.write;
        Ok(json!({
            "object": file_object_json(&result.object),
            "snapshot": {
                "objectId": result.object_id,
                "path": result.path,
                "contentKind": "binary",
                "text": "",
                "sha256": result.sha256,
                "byteLength": result.byte_length,
                "updatedAtMs": result.updated_at_ms,
                "latestMomentId": result.moment.moment_id,
            },
            "moment": moment_json(&result.moment),
            "deduped": result.deduped,
            "materializeEnqueued": result.materialize_enqueued,
            "materialized": execution.materialized,
            "materializeOutcome": materialize_outcome_name(execution.materialize_outcome),
        }))
    }

    pub(super) async fn versioned_text_check_move(
        &self,
        ctx: &RequestContext,
        request: Request,
    ) -> Result<Value, WireError> {
        let params: VersionedTextCheckMoveParams = parse(request.params)?;
        validated_author(params.author.as_ref())?;
        let open = self.open(request.workspace.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let refuse = |code: &'static str| Err(WireError::new(ErrorCode::InvalidParams, code));
        // The disk can have a folder under another name than History, which can
        // have files under several.
        let mut paths = vec![params.path.clone()];
        if dohc_engine_domain::validate_addressable_plaintext_path(&params.path).is_ok() {
            let named = Self::read_under_ctx(
                &cancellation,
                "versionedText.checkMove",
                open.actor.history_paths(
                    open.workspace_id.clone(),
                    Some(params.version_id.clone()),
                    open.root.clone(),
                    vec![params.path.clone(), format!("{}/", params.path)],
                ),
            )
            .await?;
            for path in named.concat() {
                let path = path.trim_end_matches('/').to_owned();
                if !paths.contains(&path) {
                    paths.push(path);
                }
            }
        }
        for path in paths {
            if matches!(
                params.change,
                Some(PathChange::MoveFolder | PathChange::Delete)
            ) {
                let live = Self::read_under_ctx(
                    &cancellation,
                    "versionedText.checkMove",
                    open.actor.live_page_under_folder(
                        open.workspace_id.clone(),
                        params.version_id.clone(),
                        path.clone(),
                    ),
                )
                .await?;
                match live {
                    None if params.change == Some(PathChange::MoveFolder) => continue,
                    None => {}
                    Some(LivePageUnderFolder::Hosted) => {
                        return refuse("live-document-binding-active");
                    }
                    Some(LivePageUnderFolder::Owned) => return refuse("live-folder-page-owned"),
                }
            } else {
                Self::read_under_ctx(
                    &cancellation,
                    "versionedText.checkMove",
                    open.actor.ensure_no_adopted_owner_under_path(
                        open.workspace_id.clone(),
                        params.version_id.clone(),
                        path.clone(),
                    ),
                )
                .await?;
            }
            if params.change.is_none() {
                continue;
            }
            let owned = Self::read_under_ctx(
                &cancellation,
                "versionedText.checkMove",
                open.actor.live_page_owned(
                    open.workspace_id.clone(),
                    params.version_id.clone(),
                    path,
                ),
            )
            .await?;
            if owned {
                return refuse("live-page-owned");
            }
        }
        Ok(json!({"allowed":true}))
    }

    pub(super) async fn versioned_text_rename(
        &self,
        ctx: &RequestContext,
        request: Request,
    ) -> Result<Value, WireError> {
        let params: VersionedTextRenameParams = parse(request.params)?;
        let open = self.open(request.workspace.as_ref())?;
        validate_workspace_param(params.workspace_id.as_deref(), &open.workspace_id)?;
        let from_path = params.from_path.clone();
        let to_path = params.to_path.clone();
        let origin = validated_origin(params.origin.as_deref())?;
        validate_metadata_fields(params.summary.as_deref(), params.correlation_id.as_deref())?;
        let author_json = validated_author(params.author.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let session_serial = self
            .mutation_session_guard(&open, &cancellation, "versionedText.rename (queued)")
            .await?;
        let operation_id =
            crate::rpc::capture::capture_operation_id(&open, params.capture_hold_id.as_deref())?;
        self.ensure_path_not_leased(&open, &params.version_id, &from_path)
            .await?;
        self.ensure_path_not_leased(&open, &params.version_id, &to_path)
            .await?;
        let request_id = request.idempotency_key;
        let moment_id =
            self.generated_rpc_id("moment", request.id, request_id.as_deref(), &to_path);
        let result = open
            .actor
            .versioned_text_rename(
                RenameTextFile {
                    workspace_id: open.workspace_id.clone(),
                    version_id: params.version_id,
                    from_path,
                    to_path,
                    moment_id,
                    request_id,
                    metadata_origin: origin,
                    metadata_summary: params.summary,
                    metadata_correlation_id: operation_id.or(params.correlation_id),
                    author_json,
                    now_ms: params.now_ms.unwrap_or(now_ms()?),
                },
                open.root.clone(),
                Arc::new(self.self_writes.scoped(&open.root)),
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await;
        drop(session_serial);
        let result = result.map_err(map_runtime)?;
        open.record_file_left(&result.before.path);
        Ok(json!({
            "object": file_object_json(&result.object),
            "before": snapshot_metadata_json(
                &result.before,
                &result.moment.before_content_kind,
                result.moment.before_binary_sha256.as_deref(),
                result.moment.before_byte_length,
            ),
            "after": snapshot_metadata_json(
                &result.after,
                &result.moment.after_content_kind,
                result.moment.after_binary_sha256.as_deref(),
                result.moment.after_byte_length,
            ),
            "moment": moment_json(&result.moment),
            "deduped": result.deduped,
        }))
    }

    pub(super) async fn versioned_text_delete(
        &self,
        ctx: &RequestContext,
        request: Request,
    ) -> Result<Value, WireError> {
        let params: VersionedTextDeleteParams = parse(request.params)?;
        let open = self.open(request.workspace.as_ref())?;
        validate_workspace_param(params.workspace_id.as_deref(), &open.workspace_id)?;
        let path = params.path.clone();
        let origin = validated_origin(params.origin.as_deref())?;
        validate_metadata_fields(params.summary.as_deref(), params.correlation_id.as_deref())?;
        let author_json = validated_author(params.author.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let session_serial = self
            .mutation_session_guard(&open, &cancellation, "versionedText.delete (queued)")
            .await?;
        let operation_id =
            crate::rpc::capture::capture_operation_id(&open, params.capture_hold_id.as_deref())?;
        self.ensure_path_not_leased(&open, &params.version_id, &path)
            .await?;
        let request_id = request.idempotency_key;
        let moment_id = self.generated_rpc_id("moment", request.id, request_id.as_deref(), &path);
        let path_clear_since = parse_path_clear_since(
            params.expected_path_clear_since_order,
            params.expected_path_clear_object_id,
            params.expected_path_clear_head_moment_id,
        )?;
        if path_clear_since.is_some() && params.expected_sha256.is_none() {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "expectedPathClearSinceOrder requires expectedSha256",
            ));
        }
        let result = open
            .actor
            .versioned_text_delete_expected_object(
                DeleteTextFile {
                    workspace_id: open.workspace_id.clone(),
                    version_id: params.version_id,
                    path,
                    moment_id,
                    request_id,
                    metadata_origin: origin,
                    metadata_summary: params.summary,
                    metadata_correlation_id: operation_id.or(params.correlation_id),
                    author_json,
                    now_ms: params.now_ms.unwrap_or(now_ms()?),
                },
                params.expected_object_id,
                params.expected_sha256,
                path_clear_since,
                params.only_if_absent_on_disk,
                open.root.clone(),
                Arc::new(self.self_writes.scoped(&open.root)),
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await;
        drop(session_serial);
        let result = result.map_err(map_runtime)?;
        open.record_file_left(&result.before.path);
        Ok(json!({
            "object": file_object_json(&result.object),
            "before": snapshot_metadata_json(
                &result.before,
                &result.moment.before_content_kind,
                result.moment.before_binary_sha256.as_deref(),
                result.moment.before_byte_length,
            ),
            "moment": moment_json(&result.moment),
            "deduped": result.deduped,
        }))
    }

    pub(super) async fn versioned_text_rollback(
        &self,
        ctx: &RequestContext,
        request: Request,
    ) -> Result<Value, WireError> {
        let params: VersionedTextRollbackParams = parse(request.params)?;
        let open = self.open(request.workspace.as_ref())?;
        validate_workspace_param(params.workspace_id.as_deref(), &open.workspace_id)?;
        let path = validate_addressable_plaintext_path(&params.path)
            .map_err(|error| map_runtime(RuntimeError::Domain(error)))?;
        let rolled_back = path.clone();
        let origin = validated_origin(params.origin.as_deref())?;
        let author_json = validated_author(params.author.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let session_serial = self
            .mutation_session_guard(&open, &cancellation, "versionedText.rollback (queued)")
            .await?;
        self.ensure_path_not_leased(&open, &params.version_id, &path)
            .await?;
        let restore_path = open
            .actor
            .get_moment(open.workspace_id.clone(), params.mutation_moment_id.clone())
            .await
            .map_err(map_runtime)?
            .filter(|moment| {
                moment.version_id == params.version_id
                    && moment.path == path
                    && moment.operation == MomentOp::Rename
            });
        if let Some(before_moment_id) =
            restore_path.and_then(|moment| moment.before_latest_moment_id)
            && let Some(before) = open
                .actor
                .get_moment(open.workspace_id.clone(), before_moment_id)
                .await
                .map_err(map_runtime)?
            && before.path != path
        {
            self.ensure_path_not_leased(&open, &params.version_id, &before.path)
                .await?;
        }
        let result = open
            .actor
            .versioned_text_rollback(
                RollbackTextFileMutation {
                    workspace_id: open.workspace_id.clone(),
                    version_id: params.version_id,
                    path,
                    mutation_moment_id: params.mutation_moment_id,
                    request_id: request.idempotency_key,
                    metadata_origin: origin,
                    author_json,
                },
                open.root.clone(),
                Arc::new(self.self_writes.scoped(&open.root)),
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await;
        drop(session_serial);
        let result = result.map_err(map_runtime)?;
        open.record_file_left(&rolled_back);
        crate::events::emit_automation_claimed(
            &self.events,
            &open.workspace_id,
            &result.automation_claims,
        );
        Ok(json!({
            "rolledBack": true,
            "deduped": result.deduped,
            "materializeEnqueued": result.materialize_enqueued,
            "materialized": result.materialized,
            "materializeOutcome": materialize_outcome_name(result.materialize_outcome),
        }))
    }

    pub(super) async fn versioned_text_compare(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: VersionedTextCompareParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(params.workspace_id.as_deref(), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let comparison = Self::read_under_ctx(
            &cancellation,
            "versionedText.compare",
            open.actor.versioned_text_compare(CompareTextFileVersions {
                workspace_id: open.workspace_id.clone(),
                target_version_id: params.target_version_id,
                source_version_id: params.source_version_id,
                path: params.path.clone(),
            }),
        )
        .await?;
        Ok(comparison_json(&comparison))
    }

    pub(super) async fn versioned_text_merge(
        &self,
        ctx: &RequestContext,
        request: Request,
    ) -> Result<Value, WireError> {
        let params: VersionedTextMergeParams = parse(request.params)?;
        let open = self.open(request.workspace.as_ref())?;
        validate_workspace_param(params.workspace_id.as_deref(), &open.workspace_id)?;
        let path = params.path.clone();
        let origin = validated_origin(params.origin.as_deref())?;
        validate_metadata_fields(params.summary.as_deref(), params.correlation_id.as_deref())?;
        let author_json = validated_author(params.author.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let session_serial = self
            .mutation_session_guard(&open, &cancellation, "versions.merge (queued)")
            .await?;
        self.ensure_path_not_leased(&open, &params.target_version_id, &path)
            .await?;
        let request_id = request.idempotency_key;
        let object_id = self.generated_rpc_id("object", request.id, request_id.as_deref(), &path);
        let moment_id = self.generated_rpc_id("moment", request.id, request_id.as_deref(), &path);
        let conflict_id =
            self.generated_rpc_id("conflict", request.id, request_id.as_deref(), &path);
        let result = open
            .actor
            .versioned_text_merge(
                MergeTextFileFromVersion {
                    workspace_id: open.workspace_id.clone(),
                    target_version_id: params.target_version_id,
                    source_version_id: params.source_version_id,
                    path,
                    object_id,
                    moment_id,
                    request_id,
                    conflict_id,
                    metadata_origin: origin,
                    metadata_summary: params.summary,
                    metadata_correlation_id: params.correlation_id,
                    author_json,
                    now_ms: params.now_ms.unwrap_or(now_ms()?),
                },
                open.root.clone(),
                Arc::new(self.self_writes.scoped(&open.root)),
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await;
        drop(session_serial);
        let execution = result.map_err(map_runtime)?;
        if let MergeTextFileResult::Delete { delete, .. } = &execution.merge {
            open.record_file_left(&delete.before.path);
        }
        let materialize_enqueued = execution.materialize_enqueued;
        let materialized = execution.materialized;
        let materialize_outcome = materialize_outcome_name(execution.materialize_outcome);
        Ok(match execution.merge {
            MergeTextFileResult::Unchanged {
                reason,
                comparison,
                deduped,
            } => json!({
                "status": "unchanged",
                "reason": match reason {
                    MergeUnchangedReason::AlreadySame => "already-same",
                    MergeUnchangedReason::SourceUnchanged => "source-unchanged",
                },
                "comparison": comparison_json(&comparison),
                "deduped": deduped,
                "materializeEnqueued": materialize_enqueued,
                "materialized": materialized,
                "materializeOutcome": materialize_outcome,
            }),
            MergeTextFileResult::Write { comparison, write } => json!({
                "status": "merged",
                "comparison": comparison_json(&comparison),
                "writeKind": "write",
                "object": file_object_json(&write.object),
                "snapshot": snapshot_metadata_json(&write.snapshot, "text", None, None),
                "moment": moment_json(&write.moment),
                "deduped": write.deduped,
                "materializeEnqueued": materialize_enqueued,
                "materialized": materialized,
                "materializeOutcome": materialize_outcome,
            }),
            MergeTextFileResult::BinaryWrite { comparison, write } => json!({
                "status": "merged",
                "comparison": comparison_json(&comparison),
                "writeKind": "binary-write",
                "object": file_object_json(&write.object),
                "snapshot": snapshot_metadata_json(
                    &write.head.snapshot,
                    "binary",
                    Some(&write.head.snapshot.blob_sha256),
                    Some(write.head.byte_length),
                ),
                "moment": moment_json(&write.moment),
                "deduped": write.deduped,
                "materializeEnqueued": materialize_enqueued,
                "materialized": materialized,
                "materializeOutcome": materialize_outcome,
            }),
            MergeTextFileResult::Delete { comparison, delete } => json!({
                "status": "merged",
                "comparison": comparison_json(&comparison),
                "writeKind": "delete",
                "object": file_object_json(&delete.object),
                "before": snapshot_metadata_json(&delete.before, "text", None, None),
                "moment": moment_json(&delete.moment),
                "deduped": delete.deduped,
                "materializeEnqueued": materialize_enqueued,
                "materialized": materialized,
                "materializeOutcome": materialize_outcome,
            }),
            MergeTextFileResult::Conflict {
                comparison,
                conflict,
                deduped,
            } => json!({
                "status": "conflict",
                "conflictId": conflict.conflict_id,
                "comparison": comparison_json(&comparison),
                "deduped": deduped,
                "materializeEnqueued": materialize_enqueued,
                "materialized": materialized,
                "materializeOutcome": materialize_outcome,
            }),
        })
    }
}

#[cfg(test)]
mod tests {
    use crate::EngineService;
    use dohc_engine_protocol::error::ErrorCode;
    use dohc_engine_protocol::transport::RequestContext;
    use dohc_engine_protocol::wire::Request;
    use dohc_engine_protocol::wire::WorkspaceHandle;
    use dohc_engine_testkit::ScratchDir;
    use serde_json::json;

    async fn open_for_test(service: &EngineService, root: &std::path::Path) -> WorkspaceHandle {
        let opened = service
            .workspace_open(
                &RequestContext::unbounded(),
                json!({ "rootDir": root.to_string_lossy(), "workspaceId": "rpc-publish" }),
            )
            .await
            .unwrap();
        let handle = serde_json::from_value(opened["workspace"].clone()).unwrap();
        service
            .open(Some(&handle))
            .unwrap()
            .shutdown_capture()
            .await;
        handle
    }

    async fn write_for_test(
        service: &EngineService,
        handle: &WorkspaceHandle,
        id: u64,
        key: &str,
        method: &str,
        params: serde_json::Value,
    ) -> Result<serde_json::Value, dohc_engine_protocol::error::WireError> {
        let mut params = params;
        params
            .as_object_mut()
            .unwrap()
            .entry("origin")
            .or_insert(json!("api"));
        let request = Request {
            id,
            method: method.into(),
            workspace: Some(handle.clone()),
            deadline_ms: None,
            idempotency_key: Some(key.into()),
            progress: false,
            params,
        };
        dohc_engine_protocol::wire::encode_control(
            &dohc_engine_protocol::wire::Envelope::Request(request.clone()),
            &dohc_engine_protocol::limits::WireLimits::default(),
        )
        .expect("request fits transport limits");
        if method == "versionedText.writeBlob" {
            service
                .versioned_text_write_blob(&RequestContext::unbounded(), request)
                .await
        } else if method == "versionedBinary.write" {
            service
                .versioned_binary_write(&RequestContext::unbounded(), request)
                .await
        } else {
            service
                .versioned_text_write(&RequestContext::unbounded(), request)
                .await
        }
    }

    async fn check_move(
        service: &EngineService,
        handle: &WorkspaceHandle,
        path: &str,
        change: Option<&str>,
    ) -> Result<serde_json::Value, String> {
        let mut params = json!({ "versionId": "main", "path": path });
        if let Some(change) = change {
            params["change"] = json!(change);
        }
        let request = Request {
            id: 1,
            method: "versionedText.checkMove".into(),
            workspace: Some(handle.clone()),
            deadline_ms: None,
            idempotency_key: None,
            progress: false,
            params,
        };
        service
            .versioned_text_check_move(&RequestContext::unbounded(), request)
            .await
            .map_err(|error| error.message)
    }

    /// checkMove's `change` says what the caller is about to do. A move or
    /// delete of a page this computer owns live, or a delete of its folder, is
    /// refused. A duplicate sends no change and passes, as does anything else.
    #[tokio::test]
    async fn check_move_refuses_moving_or_deleting_a_page_this_computer_owns_live() {
        let scratch = ScratchDir::new().unwrap();
        let service = EngineService::new();
        let handle = open_for_test(&service, scratch.path()).await;
        for (id, path) in [(1, "notes/owned.md"), (2, "drafts/plain.md")] {
            write_for_test(&service, &handle, id, path, "versionedText.write",
                json!({ "versionId": "main", "path": path, "text": "page\n", "publish": true, "createOnly": true }))
                .await
                .unwrap();
        }
        service.workspace_close(Some(handle)).await.unwrap();
        let mut store = dohc_engine_storage::EngineStore::open(
            &scratch.path().join(".dohc/engine/engine.db"),
            2,
        )
        .unwrap();
        let claim = store.put_binary_blob(b"lineage").unwrap();
        store
            .write_with(&dohc_engine_storage::NoFaults, |tx| {
                tx.execute("INSERT INTO ydoc_owner_bindings SELECT workspace_id,version_id,object_id,?1,'{}','relay',1,0,0,?1,100,100 FROM snapshots WHERE path='notes/owned.md'", [&claim])
                    .map_err(dohc_engine_storage::StorageError::persist_public)
            })
            .unwrap();
        drop(store);
        let handle = open_for_test(&service, scratch.path()).await;
        let refused = [
            ("notes/owned.md", Some("movePage"), "live-page-owned"),
            ("notes/owned.md", Some("delete"), "live-page-owned"),
            ("notes", Some("delete"), "live-folder-page-owned"),
            ("notes", Some("moveFolder"), "live-folder-page-owned"),
            // The disk can have the folder under another name than History.
            ("Notes/owned.md", Some("movePage"), "live-page-owned"),
            ("Notes/owned.md", Some("delete"), "live-page-owned"),
            ("Notes", Some("delete"), "live-folder-page-owned"),
            ("Notes", Some("moveFolder"), "live-folder-page-owned"),
        ];
        let ignores_case = scratch.path().join("Notes").is_dir();
        for (path, change, code) in refused {
            if path.starts_with('N') && !ignores_case {
                continue;
            }
            assert_eq!(
                check_move(&service, &handle, path, change)
                    .await
                    .unwrap_err(),
                code,
                "{path} {change:?}"
            );
        }
        for (path, change) in [
            ("notes/owned.md", None),
            ("drafts/plain.md", Some("movePage")),
            ("drafts/plain.md", Some("delete")),
            ("drafts", Some("delete")),
            ("drafts", Some("moveFolder")),
        ] {
            assert_eq!(
                check_move(&service, &handle, path, change).await.unwrap(),
                json!({ "allowed": true }),
                "{path} {change:?}"
            );
        }
        assert!(
            check_move(&service, &handle, "notes/owned.md", Some("rename"))
                .await
                .is_err()
        );
        service.workspace_close(Some(handle)).await.unwrap();
    }

    #[tokio::test]
    async fn binary_history_restore_keeps_the_deleted_object_identity() {
        let scratch = ScratchDir::new().unwrap();
        let service = EngineService::new();
        let handle = open_for_test(&service, scratch.path()).await;
        let bytes: Vec<u8> = b"%PDF-1.7 flyer".to_vec();
        let created = write_for_test(
            &service,
            &handle,
            1,
            "create",
            "versionedBinary.write",
            json!({"versionId": "main", "path": "flyer.pdf", "bytes": bytes, "createOnly": true}),
        )
        .await
        .unwrap();
        let request = Request {
            id: 2,
            method: "versionedText.delete".into(),
            workspace: Some(handle.clone()),
            deadline_ms: None,
            idempotency_key: Some("delete".into()),
            progress: false,
            params: json!({"versionId": "main", "path": "flyer.pdf", "origin": "restore",
                "expectedObjectId": created["snapshot"]["objectId"],
                "expectedSha256": dohc_engine_storage::hex_sha256(&bytes)}),
        };
        let removed = service
            .versioned_text_delete(&RequestContext::unbounded(), request)
            .await
            .unwrap();
        assert!(!scratch.path().join("flyer.pdf").exists());
        let other = write_for_test(
            &service,
            &handle,
            3,
            "other",
            "versionedBinary.write",
            json!({"versionId": "main", "path": "flyer.pdf", "bytes": b"other".to_vec(),
                "origin": "restore", "createOnly": true,
                "restoreBeforeMomentId": removed["moment"]["momentId"]}),
        )
        .await;
        assert!(
            other.is_err(),
            "bytes that differ from the preimage are refused"
        );
        let params = json!({"versionId": "main", "path": "flyer.pdf", "bytes": bytes,
            "origin": "restore", "createOnly": true,
            "restoreBeforeMomentId": removed["moment"]["momentId"]});
        let restored = write_for_test(
            &service,
            &handle,
            4,
            "undo",
            "versionedBinary.write",
            params.clone(),
        )
        .await
        .unwrap();
        assert_eq!(
            restored["snapshot"]["objectId"],
            created["snapshot"]["objectId"]
        );
        assert_eq!(
            std::fs::read(scratch.path().join("flyer.pdf")).unwrap(),
            bytes
        );
        let replay = write_for_test(
            &service,
            &handle,
            5,
            "undo",
            "versionedBinary.write",
            params,
        )
        .await
        .unwrap();
        assert_eq!(replay["moment"], restored["moment"]);
        service.workspace_close(Some(handle)).await.unwrap();
    }

    #[tokio::test]
    async fn binary_history_restore_copies_a_file_renamed_since() {
        let scratch = ScratchDir::new().unwrap();
        let service = EngineService::new();
        let handle = open_for_test(&service, scratch.path()).await;
        let draft: Vec<u8> = b"%PDF-1.7 draft".to_vec();
        let created = write_for_test(
            &service,
            &handle,
            1,
            "create",
            "versionedBinary.write",
            json!({"versionId": "main", "path": "report.pdf", "bytes": draft, "createOnly": true}),
        )
        .await
        .unwrap();
        let edited = write_for_test(
            &service,
            &handle,
            2,
            "edit",
            "versionedBinary.write",
            json!({"versionId": "main", "path": "report.pdf", "bytes": b"%PDF-1.7 final".to_vec(),
                "expectedSha256": dohc_engine_storage::hex_sha256(&draft)}),
        )
        .await
        .unwrap();
        let request = Request {
            id: 3,
            method: "versionedText.rename".into(),
            workspace: Some(handle.clone()),
            deadline_ms: None,
            idempotency_key: Some("rename".into()),
            progress: false,
            params: json!({"versionId": "main", "fromPath": "report.pdf", "toPath": "final.pdf",
                "origin": "api"}),
        };
        service
            .versioned_text_rename(&RequestContext::unbounded(), request)
            .await
            .unwrap();
        let restored = write_for_test(
            &service,
            &handle,
            4,
            "undo",
            "versionedBinary.write",
            json!({"versionId": "main", "path": "report.pdf", "bytes": draft,
                "origin": "restore", "createOnly": true,
                "restoreBeforeMomentId": edited["moment"]["momentId"]}),
        )
        .await
        .unwrap();
        assert_ne!(
            restored["snapshot"]["objectId"], created["snapshot"]["objectId"],
            "the renamed file keeps its identity, so the restore is a copy"
        );
        assert_eq!(
            std::fs::read(scratch.path().join("report.pdf")).unwrap(),
            draft
        );
        service.workspace_close(Some(handle)).await.unwrap();
    }

    #[tokio::test]
    async fn guarded_history_undo_preserves_identity_and_refuses_occupied_paths() {
        for occupied in ["absent", "disk", "snapshot"] {
            let scratch = ScratchDir::new().unwrap();
            let service = EngineService::new();
            let handle = open_for_test(&service, scratch.path()).await;
            let text = "recipient text\n";
            let created = write_for_test(&service, &handle, 1, "create", "versionedText.write",
                json!({"versionId": "main", "path": "record.md", "text": text, "publish": true, "createOnly": true}))
                .await.unwrap();
            let params = json!({"versionId": "main", "path": "record.md", "origin": "restore",
                "expectedObjectId": created["snapshot"]["objectId"],
                "expectedSha256": dohc_engine_storage::hex_sha256(text.as_bytes())});
            let request = Request {
                id: 2,
                method: "versionedText.delete".into(),
                workspace: Some(handle.clone()),
                deadline_ms: None,
                idempotency_key: Some("delete".into()),
                progress: false,
                params,
            };
            let removed = service
                .versioned_text_delete(&RequestContext::unbounded(), request)
                .await
                .unwrap();
            assert!(!scratch.path().join("record.md").exists());
            if occupied == "disk" {
                std::fs::write(scratch.path().join("record.md"), "Owner text KEEP").unwrap();
            } else if occupied == "snapshot" {
                write_for_test(&service, &handle, 3, "replacement", "versionedText.write",
                    json!({"versionId": "main", "path": "record.md", "text": "Owner text KEEP", "publish": true}))
                    .await.unwrap();
                // The engine must also refuse an occupied canonical path with absent disk bytes.
                std::fs::remove_file(scratch.path().join("record.md")).unwrap();
            }
            let params = json!({"versionId": "main", "path": "record.md", "text": text,
                "origin": "restore", "publish": true, "createOnly": true,
                "restoreBeforeMomentId": removed["moment"]["momentId"]});
            let restored = write_for_test(
                &service,
                &handle,
                4,
                "undo",
                "versionedText.write",
                params.clone(),
            )
            .await;
            if occupied == "absent" {
                let restored = restored.unwrap();
                assert_eq!(
                    restored["snapshot"]["objectId"],
                    created["snapshot"]["objectId"]
                );
                assert_eq!(restored["materializeOutcome"], "applied");
                assert_eq!(
                    std::fs::read_to_string(scratch.path().join("record.md")).unwrap(),
                    text
                );
                let replay =
                    write_for_test(&service, &handle, 5, "undo", "versionedText.write", params)
                        .await
                        .unwrap();
                assert_eq!(replay["deduped"], true);
                assert_eq!(replay["moment"], restored["moment"]);
            } else {
                assert!(restored.is_err());
                if occupied == "disk" {
                    assert_eq!(
                        std::fs::read_to_string(scratch.path().join("record.md")).unwrap(),
                        "Owner text KEEP"
                    );
                } else {
                    assert!(!scratch.path().join("record.md").exists());
                }
            }
            let rows = service
                .open(Some(&handle))
                .unwrap()
                .actor
                .list_moments(dohc_engine_domain::ListMomentsQuery {
                    workspace_id: "rpc-publish".into(),
                    version_id: None,
                    object_id: None,
                    limit: 10,
                    before_moment_order: None,
                })
                .await
                .unwrap();
            assert_eq!(rows.moments.len(), if occupied == "disk" { 2 } else { 3 });
            service.workspace_close(Some(handle)).await.unwrap();
        }
    }

    #[tokio::test]
    async fn disk_sourced_text_writes_leave_newer_disk_bytes_untouched() {
        let scratch = ScratchDir::new().unwrap();
        let service = EngineService::new();
        let handle = open_for_test(&service, scratch.path()).await;
        for (index, origin) in ["local-file", "api"].into_iter().enumerate() {
            let path = format!("capture-{index}.txt");
            std::fs::write(scratch.path().join(&path), "read by capture").unwrap();
            let read = std::fs::read_to_string(scratch.path().join(&path)).unwrap();
            std::fs::write(scratch.path().join(&path), "newer outside write").unwrap();
            let identity = file_id::get_file_id(scratch.path().join(&path)).unwrap();
            let params =
                json!({ "versionId": "main", "path": path, "text": read, "origin": origin });
            let request = Request {
                id: index as u64,
                method: "versionedText.write".into(),
                workspace: Some(handle.clone()),
                deadline_ms: None,
                idempotency_key: None,
                progress: false,
                params,
            };
            let result = service
                .versioned_text_write(&RequestContext::unbounded(), request)
                .await
                .unwrap();
            assert_eq!(result["materializeOutcome"], "skipped");
            assert_eq!(result["snapshot"]["text"], read);
            assert_eq!(
                std::fs::read_to_string(scratch.path().join(&path)).unwrap(),
                "newer outside write"
            );
            assert_eq!(
                file_id::get_file_id(scratch.path().join(&path)).unwrap(),
                identity
            );
        }
        service.workspace_close(Some(handle)).await.unwrap();
        let store = dohc_engine_storage::EngineStore::open(
            &scratch.path().join(".dohc/engine/engine.db"),
            2,
        )
        .unwrap();
        let jobs: i64 = store
            .read_with(|conn| {
                conn.query_row("SELECT count(*) FROM materialization_jobs", [], |row| {
                    row.get(0)
                })
                .map_err(dohc_engine_storage::StorageError::corrupt_public)
            })
            .unwrap();
        assert_eq!(jobs, 0);
        assert!(!std::fs::read_dir(scratch.path()).unwrap().any(|entry| {
            entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .ends_with(".conflict")
        }));
    }

    /// A file changed outside dohc that History has not taken in. A write
    /// that does not name its bytes changes nothing; one that does lands over
    /// them after History records that version.
    #[tokio::test]
    async fn write_naming_outside_bytes_takes_them_in_first() {
        let scratch = ScratchDir::new().unwrap();
        let service = EngineService::new();
        let handle = open_for_test(&service, scratch.path()).await;
        let file = scratch.path().join("plan.md");
        let write = |text: &str| {
            json!({
                "versionId": "main", "path": "plan.md", "text": text, "publish": true,
                "author": { "kind": "agent", "agentId": "writer", "onBehalfOf": "local" },
            })
        };
        let mut first = write("first");
        first["createOnly"] = json!(true);
        let placed = write_for_test(&service, &handle, 1, "first", "versionedText.write", first);
        assert_eq!(placed.await.unwrap()["materializeOutcome"], "applied");
        std::fs::write(&file, "edited outside").unwrap();

        let blind = write("agent text");
        let refused = write_for_test(&service, &handle, 2, "blind", "versionedText.write", blind);
        let refused = refused.await.unwrap_err();
        assert_eq!(
            (refused.code, refused.message.as_str()),
            (ErrorCode::Conflict, "history-behind-disk")
        );
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "edited outside");

        let mut named = write("agent text");
        named["expectedSha256"] = json!(dohc_engine_storage::hex_sha256(b"edited outside"));
        let landed = write_for_test(&service, &handle, 3, "named", "versionedText.write", named);
        assert_eq!(landed.await.unwrap()["materializeOutcome"], "applied");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "agent text");
        service.workspace_close(Some(handle)).await.unwrap();

        let store = dohc_engine_storage::EngineStore::open(
            &scratch.path().join(".dohc/engine/engine.db"),
            2,
        )
        .unwrap();
        let history: Vec<(String, Option<String>)> = store
            .read_with(|conn| {
                let mut rows = conn.prepare(
                    "SELECT metadata_origin, after_blob_sha256 FROM moments
                     WHERE path='plan.md' ORDER BY moment_order",
                )?;
                rows.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                    .collect::<Result<_, _>>()
            })
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
            .unwrap();
        let sha = |text: &str| Some(dohc_engine_storage::hex_sha256(text.as_bytes()));
        assert_eq!(
            history,
            [
                ("api".to_owned(), sha("first")),
                ("capture".to_owned(), sha("edited outside")),
                ("api".to_owned(), sha("agent text")),
            ]
        );
        assert!(!std::fs::read_dir(scratch.path()).unwrap().any(|entry| {
            let name = entry.unwrap().file_name();
            name.to_string_lossy().ends_with(".conflict")
        }));
    }

    /// The take-in reads the file at the path the write stores, however the
    /// request spells it, and only over a file History tracks at that path.
    #[tokio::test]
    async fn write_takes_in_only_the_file_at_its_stored_path() {
        let scratch = ScratchDir::new().unwrap();
        let service = EngineService::new();
        let handle = open_for_test(&service, scratch.path()).await;
        let sha = |text: &str| dohc_engine_storage::hex_sha256(text.as_bytes());
        let write = |path: &str, text: &str, expected: Option<String>| {
            let mut params = json!({
                "versionId": "main", "path": path, "text": text, "publish": true,
                "author": { "kind": "agent", "agentId": "writer", "onBehalfOf": "local" },
            });
            if let Some(expected) = expected {
                params["expectedSha256"] = json!(expected);
            }
            params
        };
        let call = |id: u64, params: serde_json::Value| {
            let key = format!("spelling-{id}");
            let (service, handle) = (&service, &handle);
            async move { write_for_test(service, handle, id, &key, "versionedText.write", params).await }
        };
        assert_eq!(
            call(1, write("plan.md", "first", None)).await.unwrap()["materializeOutcome"],
            "applied"
        );
        std::fs::write(scratch.path().join("plan.md"), "edited outside").unwrap();
        std::fs::write(scratch.path().join("plan%2Emd"), "another file").unwrap();

        // `plan%2Emd` stores as plan.md, so the other file's bytes are not plan.md's.
        let other = write("plan%2Emd", "agent text", Some(sha("another file")));
        call(2, other).await.unwrap_err();
        // Another spelling of a path History has never tracked is not taken in.
        let case = write("PLAN.md", "agent text", Some(sha("edited outside")));
        call(3, case).await.unwrap_err();
        let dotted = write("./plan.md", "agent text", Some(sha("edited outside")));
        assert_eq!(
            call(4, dotted).await.unwrap()["materializeOutcome"],
            "applied"
        );
        assert_eq!(
            std::fs::read_to_string(scratch.path().join("plan.md")).unwrap(),
            "agent text"
        );
        service.workspace_close(Some(handle)).await.unwrap();

        let store = dohc_engine_storage::EngineStore::open(
            &scratch.path().join(".dohc/engine/engine.db"),
            2,
        )
        .unwrap();
        let history: Vec<(String, String, Option<String>)> = store
            .read_with(|conn| {
                let mut rows = conn.prepare(
                    "SELECT path, metadata_origin, after_blob_sha256 FROM moments
                     ORDER BY moment_order",
                )?;
                rows.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                    .collect::<Result<_, _>>()
            })
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
            .unwrap();
        let row =
            |origin: &str, text: &str| ("plan.md".to_owned(), origin.to_owned(), Some(sha(text)));
        assert_eq!(
            history,
            [
                row("api", "first"),
                row("capture", "edited outside"),
                row("api", "agent text"),
            ]
        );
    }

    #[tokio::test]
    async fn text_rpc_lost_reply_uses_stable_ids_across_service_restart() {
        let scratch = ScratchDir::new().unwrap();
        let service = EngineService::new();
        let handle = open_for_test(&service, scratch.path()).await;
        let params = json!({ "versionId": "main", "path": "note.txt", "text": "original", "publish": true, "createOnly": true, "author": { "kind": "agent", "agentId": "writer", "onBehalfOf": "local" } });
        let first = write_for_test(
            &service,
            &handle,
            5,
            "stable",
            "versionedText.write",
            params.clone(),
        )
        .await
        .unwrap();
        service.workspace_close(Some(handle)).await.unwrap();
        drop(service);
        let service = EngineService::new();
        let handle = open_for_test(&service, scratch.path()).await;
        let replay = write_for_test(
            &service,
            &handle,
            99,
            "stable",
            "versionedText.write",
            params.clone(),
        )
        .await
        .unwrap();
        assert_eq!(first["moment"], replay["moment"]);
        assert_eq!(replay["deduped"], true);
        assert_eq!(replay["materializeOutcome"], "applied");
        for (field, value) in [
            ("text", json!("changed")),
            ("path", json!("other.txt")),
            ("createOnly", json!(false)),
            ("expectedSha256", json!("a".repeat(64))),
            (
                "author",
                json!({ "kind": "agent", "agentId": "different", "onBehalfOf": "local" }),
            ),
        ] {
            let mut changed = params.clone();
            changed[field] = value;
            assert!(
                write_for_test(
                    &service,
                    &handle,
                    100,
                    "stable",
                    "versionedText.write",
                    changed
                )
                .await
                .is_err()
            );
        }
        let rows = service
            .open(Some(&handle))
            .unwrap()
            .actor
            .list_moments(dohc_engine_domain::ListMomentsQuery {
                workspace_id: "rpc-publish".into(),
                version_id: None,
                object_id: None,
                limit: 10,
                before_moment_order: None,
            })
            .await
            .unwrap();
        assert_eq!(rows.moments.len(), 1);
        service.workspace_close(Some(handle)).await.unwrap();
    }

    #[tokio::test]
    async fn restore_guard_wire_errors_and_metadata_only_moments_list() {
        let scratch = ScratchDir::new().unwrap();
        let service = EngineService::new();
        let handle = open_for_test(&service, scratch.path()).await;

        // 1. Metadata-only moments.list returns all edits of 120 KiB files in one page
        // ordered by moment_order DESC, while full moments.list cuts at the 256 KiB frame budget.
        let large_a = format!("A{}\n", "x".repeat(120 * 1024));
        let large_b = format!("B{}\n", "y".repeat(120 * 1024));
        for index in 0..5 {
            let text = if index % 2 == 0 { &large_a } else { &large_b };
            write_for_test(
                &service,
                &handle,
                (10 + index) as u64,
                &format!("large-{index}"),
                "versionedText.write",
                json!({
                    "versionId": "main",
                    "path": "notes/large.md",
                    "text": text,
                    "publish": true,
                }),
            )
            .await
            .unwrap();
        }
        let full_page = service
            .moments_list(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({ "versionId": "main", "limit": 200 }),
            )
            .await
            .unwrap();
        assert!(
            full_page["moments"].as_array().unwrap().len() < 5,
            "full moments.list should cut large-body rows at the frame budget"
        );
        let meta_page = service
            .moments_list(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({ "versionId": "main", "limit": 200, "metadataOnly": true }),
            )
            .await
            .unwrap();
        let meta_rows = meta_page["moments"].as_array().unwrap();
        assert_eq!(meta_rows.len(), 5);
        assert!(meta_page["nextBeforeMomentOrder"].is_null());
        for pair in meta_rows.windows(2) {
            assert!(
                pair[0]["momentOrder"].as_i64().unwrap() > pair[1]["momentOrder"].as_i64().unwrap()
            );
        }
        for row in meta_rows {
            assert!(row["afterText"].is_null());
            assert!(row["beforeText"].is_null());
        }

        // 2. Wire surfaces restore-head-changed when same object is edited and reverted to same bytes.
        let orig = write_for_test(
            &service,
            &handle,
            20,
            "orig",
            "versionedText.write",
            json!({ "versionId": "main", "path": "notes/head.md", "text": "Before\n", "publish": true }),
        )
        .await
        .unwrap();
        let agent = write_for_test(
            &service,
            &handle,
            21,
            "agent",
            "versionedText.write",
            json!({ "versionId": "main", "path": "notes/head.md", "text": "Agent\n", "publish": true }),
        )
        .await
        .unwrap();
        write_for_test(
            &service,
            &handle,
            22,
            "human-1",
            "versionedText.write",
            json!({ "versionId": "main", "path": "notes/head.md", "text": "Human\n", "publish": true }),
        )
        .await
        .unwrap();
        write_for_test(
            &service,
            &handle,
            23,
            "human-revert",
            "versionedText.write",
            json!({ "versionId": "main", "path": "notes/head.md", "text": "Agent\n", "publish": true }),
        )
        .await
        .unwrap();
        let head_err = write_for_test(
            &service,
            &handle,
            24,
            "restore-head-changed",
            "versionedText.write",
            json!({
                "versionId": "main",
                "path": "notes/head.md",
                "text": "Before\n",
                "origin": "restore",
                "publish": true,
                "restoreBeforeMomentId": agent["moment"]["momentId"],
                "expectedSha256": dohc_engine_storage::hex_sha256(b"Agent\n"),
                "expectedPathClearSinceOrder": agent["moment"]["momentOrder"].as_i64().unwrap() - 1,
                "expectedPathClearObjectId": orig["snapshot"]["objectId"],
                "expectedPathClearHeadMomentId": agent["moment"]["momentId"],
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(head_err.code, ErrorCode::InvalidParams);
        assert_eq!(head_err.message, "restore-head-changed");

        // 3. Wire surfaces restore-path-collision when another object creates and deletes the path.
        let raced = write_for_test(
            &service,
            &handle,
            30,
            "raced-create",
            "versionedText.write",
            json!({ "versionId": "main", "path": "notes/raced.md", "text": "Orig\n", "publish": true }),
        )
        .await
        .unwrap();
        let raced_del = service
            .versioned_text_delete(
                &RequestContext::unbounded(),
                Request {
                    id: 31,
                    method: "versionedText.delete".into(),
                    workspace: Some(handle.clone()),
                    deadline_ms: None,
                    idempotency_key: Some("raced-del".into()),
                    progress: false,
                    params: json!({
                        "versionId": "main",
                        "path": "notes/raced.md",
                        "origin": "api",
                        "expectedObjectId": raced["snapshot"]["objectId"],
                        "expectedSha256": dohc_engine_storage::hex_sha256(b"Orig\n"),
                    }),
                },
            )
            .await
            .unwrap();
        let interloper = write_for_test(
            &service,
            &handle,
            32,
            "interloper-create",
            "versionedText.write",
            json!({
                "versionId": "main",
                "path": "notes/Raced.md",
                "text": "Other\n",
                "publish": true,
                "nowMs": 1,
            }),
        )
        .await
        .unwrap();
        service
            .versioned_text_delete(
                &RequestContext::unbounded(),
                Request {
                    id: 33,
                    method: "versionedText.delete".into(),
                    workspace: Some(handle.clone()),
                    deadline_ms: None,
                    idempotency_key: Some("interloper-del".into()),
                    progress: false,
                    params: json!({
                        "versionId": "main",
                        "path": "notes/Raced.md",
                        "origin": "api",
                        "expectedObjectId": interloper["snapshot"]["objectId"],
                        "expectedSha256": dohc_engine_storage::hex_sha256(b"Other\n"),
                        "nowMs": 2,
                    }),
                },
            )
            .await
            .unwrap();
        let collision_err = write_for_test(
            &service,
            &handle,
            34,
            "restore-collision",
            "versionedText.write",
            json!({
                "versionId": "main",
                "path": "notes/raced.md",
                "text": "Orig\n",
                "origin": "restore",
                "publish": true,
                "createOnly": true,
                "restoreBeforeMomentId": raced_del["moment"]["momentId"],
                "expectedPathClearSinceOrder": raced_del["moment"]["momentOrder"].as_i64().unwrap() - 1,
                "expectedPathClearObjectId": raced["snapshot"]["objectId"],
                "expectedPathClearHeadMomentId": raced_del["moment"]["momentId"],
            }),
        )
        .await
        .unwrap_err();
        assert_eq!(collision_err.code, ErrorCode::InvalidParams);
        assert_eq!(collision_err.message, "restore-path-collision");

        service.workspace_close(Some(handle)).await.unwrap();
    }
}
