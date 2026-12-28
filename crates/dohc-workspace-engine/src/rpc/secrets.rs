use crate::EngineService;
use crate::rpc::error::map_runtime;
use crate::rpc::reads::VersionPathParams;
use crate::rpc::reads::listing_cut;
use crate::rpc::request::OperationCancellation;
use crate::rpc::request::after_landing;
use crate::rpc::request::now_ms;
use crate::rpc::request::parse;
use crate::rpc::request::validate_metadata_fields;
use crate::rpc::request::validated_origin;
use crate::rpc::versions::WorkspaceOnlyParams;
use crate::rpc::workspace::OpenWorkspace;
use crate::rpc::workspace::validate_workspace_param;
use dohc_engine_domain::DomainError;
use dohc_engine_domain::SecretDelete;
use dohc_engine_domain::SecretMomentRecord;
use dohc_engine_domain::SecretWrite;
use dohc_engine_domain::VersionFileChangeStatus;
use dohc_engine_protocol::error::ErrorCode;
use dohc_engine_protocol::error::WireError;
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_protocol::wire::WorkspaceHandle;
use dohc_engine_runtime::NoFaults;
use dohc_engine_runtime::RuntimeError;
use dohc_engine_runtime::SecretWriteDisk;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsListParams {
    version_id: String,
    #[serde(default)]
    after_path: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsWriteParams {
    workspace_id: String,
    version_id: String,
    path: String,
    text: String,
    origin: String,
    moment_id: String,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsRecordedParams {
    workspace_id: String,
    path: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsSetAsideParams {
    workspace_id: String,
    version_id: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsDeleteParams {
    workspace_id: String,
    version_id: String,
    path: String,
    origin: String,
    moment_id: String,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsForkParams {
    workspace_id: String,
    from_version_id: String,
    to_version_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsMomentsListParams {
    workspace_id: String,
    #[serde(default)]
    version_id: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    before_moment_order: Option<i64>,
    #[serde(default)]
    limit: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsMomentsGetParams {
    workspace_id: String,
    moment_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsCompareParams {
    workspace_id: String,
    source_version_id: String,
    target_version_id: String,
    #[serde(default)]
    after_path: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    include_base_drift: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsApplyParams {
    workspace_id: String,
    path: String,
    source_version_id: String,
    target_version_id: String,
    moment_id: String,
    origin: String,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretsRestoreParams {
    workspace_id: String,
    path: String,
    before_moment_id: String,
    moment_id: String,
    origin: String,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    correlation_id: Option<String>,
}

pub(super) fn secret_moment_json(moment: &SecretMomentRecord) -> Value {
    json!({
        "id": moment.moment_id,
        "workspaceId": moment.workspace_id,
        "versionId": moment.version_id,
        "path": moment.path,
        "recordedAtMs": moment.recorded_at_ms,
        "operation": moment.operation.as_str(),
        "metadata": {
            "origin": moment.metadata_origin,
            "summary": moment.metadata_summary,
            "correlationId": moment.metadata_correlation_id,
        },
        "momentOrder": moment.moment_order,
        "protected": true,
    })
}

enum KeyLoadErrors {
    Detailed,
    Unavailable,
}

fn key_unavailable() -> WireError {
    WireError::new(ErrorCode::Internal, "secret key unavailable")
}

async fn load_secret_key(
    cancellation: &OperationCancellation,
    open: &OpenWorkspace,
    operation: &str,
    errors: KeyLoadErrors,
) -> Result<Option<dohc_engine_crypto::SecretDataKey>, WireError> {
    let held = open.actor.location();
    let key_task =
        tokio::task::spawn_blocking(move || dohc_engine_crypto::load_key_file(held.folder()));
    let loaded = tokio::select! {
        biased;
        () = cancellation.token.cancelled() => return Err(cancellation.interruption(operation)),
        loaded = key_task => loaded,
    };
    match (loaded, errors) {
        (Ok(Ok(key)), _) => Ok(key),
        (_, KeyLoadErrors::Unavailable) => Err(key_unavailable()),
        (Err(_), _) => Err(WireError::new(ErrorCode::Internal, "key-corrupt")),
        (Ok(Err(error)), _) => Err(map_runtime(RuntimeError::Domain(DomainError::Crypto(
            error,
        )))),
    }
}

/// Materialize and recorded report the same error for a failed load and for
/// protected History whose key is missing. An empty workspace needs no key.
async fn read_history_key(
    cancellation: &OperationCancellation,
    open: &OpenWorkspace,
    operation: &str,
) -> Result<Option<dohc_engine_crypto::SecretDataKey>, WireError> {
    let key = load_secret_key(
        cancellation,
        open,
        &format!("{operation} (key load)"),
        KeyLoadErrors::Unavailable,
    )
    .await?;
    if key.is_none()
        && EngineService::read_under_ctx(
            cancellation,
            operation,
            open.actor.secret_state_exists(open.workspace_id.clone()),
        )
        .await?
    {
        return Err(key_unavailable());
    }
    Ok(key)
}

impl EngineService {
    #[cfg(windows)]
    pub(super) async fn secrets_place_pull(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Placement {
            version_id: String,
            path: String,
            delete: bool,
            observed: Option<String>,
            copy_id: Option<String>,
        }
        let open = self.open(handle.as_ref())?;
        if !open.is_local_owner() || !open.has_private_local_state() {
            return Err(WireError::new(
                ErrorCode::Forbidden,
                "protected placement needs the local owner",
            ));
        }
        let params: Placement = parse(params)?;
        let observed = params
            .observed
            .map(|s| dohc_engine_crypto::SecretPlaintext::new(s.into_bytes()));
        let cancellation = OperationCancellation::new(ctx);
        let _gate = cancellation
            .lock_gate(&open.capture_apply_gate, "secrets.placePull")
            .await?;
        // An absent-file acknowledgement cannot read or remove a file.
        // All other requests require the workspace key as before.
        let key = if params.delete && observed.is_none() && params.copy_id.is_none() {
            None
        } else {
            Some(
                read_history_key(&cancellation, &open, "secrets.placePull")
                    .await?
                    .ok_or_else(key_unavailable)?,
            )
        };
        let placed = open
            .actor
            .place_protected_pull(
                open.workspace_id.clone(),
                open.root.clone(),
                dohc_engine_runtime::actor::ProtectedPull {
                    now_ms: now_ms()?,
                    version: params.version_id,
                    path: params.path,
                    delete: params.delete,
                    observed,
                    copy_id: params.copy_id,
                },
                key,
            )
            .await
            .map_err(map_runtime)?;
        use dohc_engine_runtime::actor::ProtectedPlacement;
        let status = match placed {
            ProtectedPlacement::Done => "done",
            ProtectedPlacement::Changed => "changed",
            ProtectedPlacement::Keep => "keep",
        };
        Ok(json!({"status":status}))
    }

    pub(super) async fn secrets_list(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsListParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        // Paged at the DOMAIN (keyset by path): a many-secret workspace
        // never loads every tip per request just for the RPC to discard
        // the overflow.
        let limit = params.limit.unwrap_or(200).clamp(1, 500);
        let secrets = Self::read_under_ctx(
            &cancellation,
            "secrets.list",
            open.actor.list_secret_files_page(
                open.workspace_id.clone(),
                params.version_id,
                params.after_path,
                limit + 1,
            ),
        )
        .await?;
        let has_more = secrets.len() > limit;
        let secrets = &secrets[..secrets.len().min(limit)];
        // Metadata-only and keyset-paged (afterPath/nextAfterPath); the
        // byte budget is the second bound so no page can outgrow the
        // frame even when rows are string-heavy.
        let row_values: Vec<Value> = secrets
            .iter()
            .map(|stat| {
                json!({
                    "path": stat.path,
                    "byteLength": stat.byte_length,
                    "updatedAtMs": stat.updated_at_ms,
                    "latestMomentId": stat.latest_moment_id,
                })
            })
            .collect();
        let included = listing_cut(&row_values)?;
        let byte_truncated = included < row_values.len();
        let next_after_path = (has_more || byte_truncated)
            .then(|| secrets[..included].last().map(|stat| stat.path.clone()))
            .flatten();
        Ok(json!({
            "secrets": row_values[..included].to_vec(),
            "nextAfterPath": next_after_path,
        }))
    }

    pub(super) async fn secrets_state_exists(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: WorkspaceOnlyParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(params.workspace_id.as_deref(), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let exists = Self::read_under_ctx(
            &cancellation,
            "secrets.stateExists",
            open.actor.secret_state_exists(open.workspace_id.clone()),
        )
        .await?;
        Ok(json!(exists))
    }

    /// The workspace's secret key, and whether this call minted it. A mint
    /// waits for `before_mint`, and an error there leaves no key.
    async fn load_or_create_secret_key(
        &self,
        cancellation: &OperationCancellation,
        open: &OpenWorkspace,
        operation: &'static str,
        before_mint: impl std::future::Future<Output = Result<(), WireError>>,
    ) -> Result<(dohc_engine_crypto::SecretDataKey, bool), WireError> {
        let loaded =
            load_secret_key(cancellation, open, operation, KeyLoadErrors::Detailed).await?;
        if let Some(key) = loaded {
            return Ok((key, false));
        }

        let has_state = Self::read_under_ctx(
            cancellation,
            operation,
            open.actor.secret_state_exists(open.workspace_id.clone()),
        )
        .await?;
        if has_state {
            return Err(WireError::new(ErrorCode::Internal, "key-corrupt"));
        }
        before_mint.await?;

        if cancellation.token.is_cancelled() {
            return Err(cancellation.interruption(operation));
        }
        // A started mint finishes even if its caller leaves, so wait for it.
        let held = open.actor.location();
        let created =
            tokio::task::spawn_blocking(move || dohc_engine_crypto::create_key_file(held.folder()))
                .await
                .map_err(|_| WireError::new(ErrorCode::Internal, "key-corrupt"))?
                .map_err(|error| map_runtime(RuntimeError::Domain(DomainError::Crypto(error))))?;
        Ok((created, true))
    }

    pub(super) async fn secrets_write(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsWriteParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let path = params.path;
        let text = params.text;
        if text.len() > dohc_engine_domain::MAX_SECRET_FILE_BYTES {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "content-exceeds-inband-cap",
            ));
        }
        let origin = validated_origin(Some(&params.origin))?;
        validate_metadata_fields(params.summary.as_deref(), params.correlation_id.as_deref())?;
        let cancellation = OperationCancellation::new(ctx);
        // Prove the version reference and secret-floor routing keylessly before
        // any key-file load/mint. Invalid calls must remain side-effect-free.
        Self::read_under_ctx(
            &cancellation,
            "secrets.write (validate)",
            open.actor.secret_file_len(
                open.workspace_id.clone(),
                params.version_id.clone(),
                path.clone(),
            ),
        )
        .await?;
        let (key, minted) = self
            .load_or_create_secret_key(
                &cancellation,
                &open,
                "secrets.write (key load)",
                Self::read_under_ctx(
                    &cancellation,
                    "secrets.write (disk check)",
                    open.actor.check_secret_write_target(
                        open.root.clone(),
                        open.workspace_id.clone(),
                        params.version_id.clone(),
                        path.clone(),
                    ),
                ),
            )
            .await?;
        // The minted key landed, so the write runs to its answer.
        let cancellation = if minted {
            OperationCancellation::new(&after_landing(ctx))
        } else {
            cancellation
        };
        let result = open
            .actor
            .write_secret_file(
                SecretWrite {
                    workspace_id: open.workspace_id.clone(),
                    version_id: params.version_id,
                    path,
                    text,
                    moment_id: params.moment_id,
                    metadata_origin: origin,
                    metadata_summary: params.summary,
                    metadata_correlation_id: params.correlation_id,
                    now_ms: now_ms()?,
                },
                SecretWriteDisk::Queue {
                    root_dir: open.root.clone(),
                },
                key,
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await
            .map_err(map_runtime)?;
        Ok(json!({
            "changed": result.changed,
            "moment": result.moment.as_ref().map(secret_moment_json),
        }))
    }

    pub(super) async fn secrets_delete(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsDeleteParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let origin = validated_origin(Some(&params.origin))?;
        validate_metadata_fields(params.summary.as_deref(), params.correlation_id.as_deref())?;
        let cancellation = OperationCancellation::new(ctx);
        let moment = open
            .actor
            .delete_secret_file(
                open.root.clone(),
                SecretDelete {
                    workspace_id: open.workspace_id.clone(),
                    version_id: params.version_id,
                    path: params.path,
                    moment_id: params.moment_id,
                    metadata_origin: origin,
                    metadata_summary: params.summary,
                    metadata_correlation_id: params.correlation_id,
                    now_ms: now_ms()?,
                },
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await
            .map_err(map_runtime)?;
        Ok(json!({ "moment": moment.as_ref().map(secret_moment_json) }))
    }

    pub(super) async fn secrets_fork(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsForkParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        open.actor
            .fork_secret_version(
                open.workspace_id.clone(),
                params.from_version_id,
                params.to_version_id,
                now_ms()?,
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await
            .map_err(map_runtime)?;
        Ok(json!({}))
    }

    pub(super) async fn secrets_moments_list(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsMomentsListParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let limit = params.limit.unwrap_or(200).clamp(1, 500);
        let mut page = Self::read_under_ctx(
            &cancellation,
            "secrets.moments.list",
            open.actor.list_secret_moments(
                open.workspace_id.clone(),
                params.version_id,
                params.path,
                params.before_moment_order,
                limit,
            ),
        )
        .await?;
        let rows: Vec<Value> = page.moments.iter().map(secret_moment_json).collect();
        let included = listing_cut(&rows)?;
        if included < rows.len() {
            page.next_before_moment_order = page.moments[..included]
                .last()
                .map(|moment| moment.moment_order);
        }
        Ok(json!({
            "moments": rows[..included].to_vec(),
            "nextBeforeMomentOrder": page.next_before_moment_order,
        }))
    }

    pub(super) async fn secrets_moments_get(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsMomentsGetParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let moment = Self::read_under_ctx(
            &cancellation,
            "secrets.moments.get",
            open.actor
                .get_secret_moment(open.workspace_id.clone(), params.moment_id),
        )
        .await?;
        Ok(moment.as_ref().map_or(Value::Null, secret_moment_json))
    }

    pub(super) async fn secrets_compare(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsCompareParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        // Validate both version references before key state can affect error
        // precedence. These one-row keyless probes never hydrate ciphertext.
        Self::read_under_ctx(
            &cancellation,
            "secrets.compare (source version)",
            open.actor.list_secret_files_page(
                open.workspace_id.clone(),
                params.source_version_id.clone(),
                None,
                1,
            ),
        )
        .await?;
        Self::read_under_ctx(
            &cancellation,
            "secrets.compare (target version)",
            open.actor.list_secret_files_page(
                open.workspace_id.clone(),
                params.target_version_id.clone(),
                None,
                1,
            ),
        )
        .await?;
        let has_state = Self::read_under_ctx(
            &cancellation,
            "secrets.compare",
            open.actor.secret_state_exists(open.workspace_id.clone()),
        )
        .await?;
        let key = if has_state {
            let loaded = load_secret_key(
                &cancellation,
                &open,
                "secrets.compare (key load)",
                KeyLoadErrors::Detailed,
            )
            .await?;
            Some(loaded.ok_or_else(|| WireError::new(ErrorCode::Internal, "key-corrupt"))?)
        } else {
            None
        };
        let limit = params.limit.unwrap_or(200).clamp(1, 500);
        let page = Self::read_under_ctx(
            &cancellation,
            "secrets.compare",
            open.actor.compare_secret_files(
                open.workspace_id.clone(),
                params.source_version_id,
                params.target_version_id,
                params.after_path,
                limit,
                key,
                params.include_base_drift,
            ),
        )
        .await?;
        let rows: Vec<Value> = page
            .entries
            .iter()
            .map(|entry| {
                json!({
                    "path": entry.path,
                    "status": match entry.status {
                        VersionFileChangeStatus::Added => "added",
                        VersionFileChangeStatus::Modified => "modified",
                        VersionFileChangeStatus::Deleted => "deleted",
                    },
                })
            })
            .collect();
        let included = listing_cut(&rows)?;
        let byte_truncated = included < rows.len();
        let next_after_path = if byte_truncated {
            page.entries[..included]
                .last()
                .map(|entry| entry.path.clone())
        } else {
            page.next_after_path
        };
        Ok(json!({
            "entries": rows[..included].to_vec(),
            "nextAfterPath": next_after_path,
        }))
    }

    pub(super) async fn secrets_apply(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsApplyParams = parse(params)?;
        // Secret-path gate UP front so the error surface is identical across
        // key states (a non-secret path refuses the same way with or without
        // a key on disk).
        if dohc_engine_files::policy::classify_engine_file_path(&params.path)
            != dohc_engine_files::policy::PathClassification::Secret
        {
            return Err(WireError::new(ErrorCode::InvalidParams, "not-secret-path"));
        }
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let origin = validated_origin(Some(&params.origin))?;
        validate_metadata_fields(params.summary.as_deref(), params.correlation_id.as_deref())?;
        let cancellation = OperationCancellation::new(ctx);
        for (operation, version_id) in [
            ("secrets.apply (source version)", &params.source_version_id),
            ("secrets.apply (target version)", &params.target_version_id),
        ] {
            Self::read_under_ctx(
                &cancellation,
                operation,
                open.actor.list_secret_files_page(
                    open.workspace_id.clone(),
                    version_id.clone(),
                    None,
                    1,
                ),
            )
            .await?;
        }
        let key = load_secret_key(
            &cancellation,
            &open,
            "secrets.apply (key load)",
            KeyLoadErrors::Detailed,
        )
        .await?;
        let Some(key) = key else {
            let has_state = Self::read_under_ctx(
                &cancellation,
                "secrets.apply (key state)",
                open.actor.secret_state_exists(open.workspace_id.clone()),
            )
            .await?;
            if has_state {
                return Err(WireError::new(ErrorCode::Internal, "key-corrupt"));
            }
            return Ok(json!({ "changed": false, "moment": Value::Null, "diverged": false }));
        };
        let result = open
            .actor
            .apply_secret_file(
                open.root.clone(),
                open.workspace_id.clone(),
                params.path,
                params.source_version_id,
                params.target_version_id,
                params.moment_id,
                origin,
                params.summary,
                params.correlation_id,
                now_ms()?,
                key,
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await
            .map_err(map_runtime)?;
        Ok(json!({
            "changed": result.changed,
            "moment": result.moment.as_ref().map(secret_moment_json),
            "diverged": result.diverged,
        }))
    }

    pub(super) async fn secrets_restore(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsRestoreParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let origin = validated_origin(Some(&params.origin))?;
        validate_metadata_fields(params.summary.as_deref(), params.correlation_id.as_deref())?;
        let cancellation = OperationCancellation::new(ctx);
        let result = open
            .actor
            .restore_secret_file(
                open.root.clone(),
                open.workspace_id.clone(),
                params.path,
                params.before_moment_id,
                params.moment_id,
                origin,
                params.summary,
                params.correlation_id,
                now_ms()?,
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await
            .map_err(map_runtime)?;
        Ok(json!({
            "restored": result.restored,
            "restoredMomentId": result.restored_moment_id,
            "path": result.path,
        }))
    }

    /// The single authorized plaintext accessor over RPC (TS parity:
    /// `materializeSecretFile`). The key is loaded from the workspace root
    /// per call — the daemon holds no key custody — and a missing key with
    /// live secret state fails closed rather than returning nothing.
    pub(super) async fn secrets_materialize(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: VersionPathParams = parse(params)?;
        // Classify the path before checking workspace or key state.
        if dohc_engine_files::policy::classify_engine_file_path(&params.path)
            != dohc_engine_files::policy::PathClassification::Secret
        {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "not a secret path",
            ));
        }
        // Look up the exact spelling returned by secrets.list.
        let secret_path = params.path;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        // Precedence stat (keyless): validates the secret path and the
        // version before any key work, so caller mistakes error
        // identically regardless of local key-file state — and an absent
        // secret answers null right here: no key material is needed to
        // say "nothing stored", and a stale malformed key file must not
        // turn that answer into an error. The in-band cap itself is
        // decided later, inside the decrypting actor turn.
        let stat = Self::read_under_ctx(
            &cancellation,
            "secrets.materialize",
            open.actor.secret_file_len(
                open.workspace_id.clone(),
                params.version_id.clone(),
                secret_path.clone(),
            ),
        )
        .await?;
        if stat.is_none() {
            return Ok(Value::Null);
        }
        let Some(key) = read_history_key(&cancellation, &open, "secrets.materialize").await? else {
            return Ok(Value::Null);
        };
        // The actor applies the response cap to the tip it authenticates.
        let secret = Self::read_under_ctx(
            &cancellation,
            "secrets.materialize",
            open.actor.materialize_secret_inband(
                open.workspace_id.clone(),
                params.version_id,
                secret_path,
                key,
                dohc_engine_domain::MAX_SECRET_FILE_BYTES,
            ),
        )
        .await?;
        Ok(match secret {
            None => Value::Null,
            Some(secret) => match secret.text {
                Some(text) => json!({ "text": text }),
                None => json!({
                    "text": Value::Null,
                    "byteLength": secret.byte_length,
                    "inbandLimitBytes": dohc_engine_domain::MAX_SECRET_FILE_BYTES,
                }),
            },
        })
    }

    /// Whether the folder can't hold a version's protected file, so History
    /// alone has it. Desktop main asks before it reads or writes the file:
    /// what is at the path then is the person's own.
    pub(super) async fn secrets_set_aside(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsSetAsideParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        if dohc_engine_files::policy::classify_engine_file_path(&params.path)
            != dohc_engine_files::policy::PathClassification::Secret
        {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "not a secret path",
            ));
        }
        let set_aside = Self::read_under_ctx(
            &OperationCancellation::new(ctx),
            "secrets.setAside",
            open.actor.secret_file_set_aside(
                open.root.clone(),
                open.workspace_id.clone(),
                params.version_id,
                params.path,
            ),
        )
        .await?;
        Ok(json!({ "setAside": set_aside }))
    }

    /// Whether protected History for a path, in any version, holds this exact
    /// text. Desktop main asks before a sync replaces a protected file, so it
    /// keeps a copy only of text History lacks. The
    /// answer is a boolean; the text never reaches a log or an error.
    pub(super) async fn secrets_recorded(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SecretsRecordedParams = parse(params)?;
        let text = dohc_engine_crypto::SecretPlaintext::new(params.text.into_bytes());
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        if dohc_engine_files::policy::classify_engine_file_path(&params.path)
            != dohc_engine_files::policy::PathClassification::Secret
        {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "not a secret path",
            ));
        }
        // Protected History holds nothing larger than this.
        if text.len() > dohc_engine_domain::MAX_SECRET_FILE_BYTES {
            return Ok(json!({ "recorded": false }));
        }
        let cancellation = OperationCancellation::new(ctx);
        let Some(key) = read_history_key(&cancellation, &open, "secrets.recorded").await? else {
            return Ok(json!({ "recorded": false }));
        };
        let recorded = Self::read_under_ctx(
            &cancellation,
            "secrets.recorded",
            open.actor
                .secret_text_recorded(open.workspace_id.clone(), params.path, text, key),
        )
        .await?;
        Ok(json!({ "recorded": recorded }))
    }
}
