//! Tracking a file over the capture cap, which its owner asks for one file at a
//! time. A store changes for good when it takes in its first one, so the
//! caller has to say that the person agreed to that.

use crate::EngineService;
use crate::capture_driver::policy_excludes;
use crate::capture_sink::{LargeFileRead, read_large_file};
use crate::rpc::error::map_runtime;
use crate::rpc::request::{OperationCancellation, now_ms, parse, validated_author};
use dohc_engine_domain::{CaptureIngestBinary, MAX_CAPTURE_BINARY_FILE_BYTES};
use dohc_engine_protocol::error::{ErrorCode, WireError};
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_protocol::wire::WorkspaceHandle;
use dohc_engine_runtime::RuntimeError;
use dohc_engine_runtime::search::read_engine_search_policy;
use dohc_engine_storage::{MAX_BLOB_BYTES, NoFaults};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TrackParams {
    path: String,
    /// The person agreed that an older dohc can no longer open this workspace.
    #[serde(default)]
    upgrade: bool,
    author: Option<Value>,
}

/// Enough for the widgets of every canvas that is open at once.
const MAX_LARGE_SYNC_REFERENCES: usize = 512;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LargeSyncParams {
    references: Vec<String>,
}

fn refused(reason: &str) -> WireError {
    WireError::new(ErrorCode::InvalidParams, reason)
}

impl EngineService {
    /// `files.large`: whether this workspace can keep large files, the largest
    /// one, and those in the version on disk.
    pub(super) async fn files_large(
        &self,
        handle: Option<WorkspaceHandle>,
    ) -> Result<Value, WireError> {
        let open = self.open(handle.as_ref())?;
        let (enabled, paths) = open
            .actor
            .large_files(open.workspace_id.clone())
            .await
            .map_err(map_runtime)?;
        Ok(json!({ "enabled": enabled, "limitBytes": MAX_BLOB_BYTES, "paths": paths }))
    }

    /// `files.largeSync`: the large files in the version on disk that other
    /// computers don't have as they are here, and which of `references` name a
    /// file that never reached this computer.
    pub(super) async fn files_large_sync(
        &self,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: LargeSyncParams = parse(params)?;
        if params.references.len() > MAX_LARGE_SYNC_REFERENCES {
            return Err(refused("too-many-references"));
        }
        let open = self.open(handle.as_ref())?;
        let (unsent, missing) = open
            .actor
            .large_file_sync(open.workspace_id.clone(), params.references)
            .await
            .map_err(map_runtime)?;
        Ok(json!({
            "unsent": unsent.iter().map(|file| {
                let mut row = json!({
                    "path": file.path,
                    "objectId": file.object_id,
                    "versionId": file.version_id,
                    "sha256": file.sha256,
                    "byteLength": file.byte_length,
                });
                if open.is_local_owner() && let Some(copy) = &file.required_copy {
                    row["requiredCopy"] = json!({
                        "versionId": copy.version_id,
                        "sha256": copy.sha256,
                        "byteLength": copy.byte_length,
                    });
                }
                row
            }).collect::<Vec<_>>(),
            "missing": missing.iter().map(|(reference, object_id, version_id)| json!({
                "reference": reference,
                "versionId": version_id,
                "objectId": object_id,
            })).collect::<Vec<_>>(),
        }))
    }

    /// `files.trackLarge`: record a file over the capture cap in the version
    /// on disk, and each later change to it.
    pub(super) async fn files_track_large(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: TrackParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        // Without the scan, as in a share someone else owns, no later change to
        // the file would be recorded.
        if !open.is_local_owner() || !open.capture_enabled {
            return Err(WireError::new(
                ErrorCode::Forbidden,
                "files.trackLarge needs the owner's workspace and its folder scan",
            ));
        }
        // What the scan leaves alone stays that way: secrets, ignored files,
        // copies from a conflict and names it would record as another path.
        let path = params.path;
        if dohc_engine_domain::store::validate_plaintext_storable_path(&path)
            .map_or(true, |stored| stored != path)
            || dohc_engine_files::floor::is_excluded_file(&path)
        {
            return Err(refused("large-file-excluded"));
        }
        let author_json = validated_author(params.author.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        // The scan, a switch and a pull wait, so the bytes read here are the
        // ones recorded, in the version the folder shows.
        let _capture = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("files.trackLarge (queued)"));
            }
            guard = Arc::clone(&open.capture_apply_gate).lock_owned() => guard,
        };
        let (enabled, tracked) = open
            .actor
            .large_files(open.workspace_id.clone())
            .await
            .map_err(map_runtime)?;
        if !enabled && !params.upgrade {
            return Err(refused("large-files-not-enabled"));
        }
        let version_id = open
            .actor
            .active_version_id(open.workspace_id.clone())
            .await
            .map_err(map_runtime)?;
        let recorded = open
            .actor
            .has_file(open.workspace_id.clone(), version_id.clone(), path.clone())
            .await
            .map_err(map_runtime)?;
        let (root, file) = (open.root.clone(), path.clone());
        let read = tokio::task::spawn_blocking(move || {
            let policy = read_engine_search_policy(&root);
            if policy.holds_file_capture()
                || policy_excludes(&policy.files_policy, &file)
                || !(recorded || policy.admits_new_file(&file))
            {
                return Ok(LargeFileRead::Excluded);
            }
            read_large_file(&root, &file)
        })
        .await
        .map_err(|_| WireError::new(ErrorCode::Internal, "workspace operation failed"))?
        .map_err(|_| refused("large-file-unreadable"))?;
        let bytes = match read {
            LargeFileRead::Bytes(bytes) => bytes,
            LargeFileRead::Excluded => return Err(refused("large-file-excluded")),
            LargeFileRead::Missing => return Err(refused("large-file-missing")),
            LargeFileRead::Text => return Err(refused("large-file-is-text")),
            LargeFileRead::TooLarge { byte_length } => {
                return Err(WireError::new(
                    ErrorCode::LimitExceeded,
                    format!(
                        "large-file-too-large: limit {MAX_BLOB_BYTES} bytes, observed {byte_length} bytes"
                    ),
                ));
            }
        };
        // A smaller file syncs, and tracking it would stop that.
        if bytes.len() <= MAX_CAPTURE_BINARY_FILE_BYTES && !tracked.contains(&path) {
            return Err(refused("large-file-syncs"));
        }
        let byte_length = bytes.len();
        let recorded = open
            .actor
            .capture_ingest_binary(
                CaptureIngestBinary {
                    workspace_id: open.workspace_id.clone(),
                    version_id,
                    path,
                    bytes,
                    metadata_origin: dohc_engine_domain::store::CAPTURE_ORIGIN.to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json,
                    now_ms: now_ms()?,
                    request_id: None,
                    claim_foreign_head: true,
                    track_large: true,
                },
                self.leases.scoped(&open.root),
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await
            .map_err(|error| match error {
                RuntimeError::Domain(dohc_engine_domain::DomainError::InvalidInput {
                    reason: dohc_engine_domain::store::LARGE_FILE_REPLACES_SYNCED,
                }) => refused("large-file-replaces-synced"),
                error => map_runtime(error),
            })?;
        // The scan remembers this file as one to leave alone.
        if let Some(driver) = crate::lock(&open.capture).as_ref() {
            driver.request_manifest_refresh();
        }
        Ok(json!({ "objectId": recorded.object_id, "byteLength": byte_length }))
    }
}
