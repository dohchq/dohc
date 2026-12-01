use crate::EngineService;
use crate::capture_driver;
use crate::lock;
use crate::rpc::error::initial_capture_updating;
use crate::rpc::workspace::WorkspaceOpenMode;
use dohc_engine_protocol::error::ErrorCode;
use dohc_engine_protocol::error::WireError;
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_protocol::transport::ServiceResponse;
use dohc_engine_protocol::wire::Request;
use dohc_engine_protocol::wire::Response;
use dohc_engine_protocol::wire::WorkspaceHandle;
use dohc_engine_runtime::LifecycleState;
use serde_json::Value;
use serde_json::json;

fn method_requires_initial_capture_ready(method: &str) -> bool {
    (method.starts_with("sync.")
        && !matches!(
            method,
            "sync.remoteChanges" | "sync.collectionsWaiting" | "sync.firstExportsHeldOpen"
        ))
        || method.starts_with("share.")
        || method.starts_with("links.")
        || method.starts_with("search.")
        || method.starts_with("retrieval.")
        || method.starts_with("collections.")
        // A recovery store has no capture to wait for.
        || (method.starts_with("liveApplication.")
            && method != "liveApplication.closeRecoveryStore")
        || method.starts_with("ydoc.ownerDelivery.")
        || method.starts_with("ydoc.ownerStop.")
        // The main bootstrap is idempotent, and the active version is metadata
        // no version operation can change while the import fences them.
        || (method.starts_with("versions.")
            && !matches!(method, "versions.ensureMain" | "versions.active"))
        || method.starts_with("conflicts.")
        || (method.starts_with("secrets.") && method != "secrets.write")
        || matches!(
            method,
            "files.resolve"
                | "files.materializeHeads"
                | "workReferences.make"
                | "workReferences.resolve"
                | "documents.keepRetainedVersion"
                | "documents.heldChange"
                | "capture.reconcile"
                | "capture.retryHeld"
                | "capture.importRecovery"
                | "versionedText.list"
                | "versionedText.captureSources"
                | "versionedText.read"
                | "versionedText.readBlob"
                | "versionedText.compare"
                | "versionedText.rename"
                | "versionedText.checkMove"
                | "versionedText.delete"
                | "versionedText.rollback"
                | "versionedText.merge"
                | "versionedText.publicationApplied"
                | "versionedBinary.read"
                | "versionedBinary.readBlob"
                | "moments.list"
                | "moments.get"
                | "history.page"
                | "history.operations"
                | "history.undo"
                | "history.rewriteLinks"
        )
}

pub(super) fn initial_capture_phase_requires_fence(phase: capture_driver::CapturePhase) -> bool {
    matches!(
        phase,
        capture_driver::CapturePhase::Starting | capture_driver::CapturePhase::Importing
    )
}

/// Liveness probe. It takes no workspace, reads no store, and touches no
/// filesystem, so it can neither block nor fail. An answer therefore proves
/// the transport reader, the request supervisor, and the writer are all still
/// turning — which is the whole claim a client-side wedge detector needs.
/// It says nothing about any single workspace actor, which runs on its own
/// thread and can stall alone.
fn engine_ping() -> Value {
    json!({ "ok": true })
}

impl EngineService {
    fn ensure_configured_host_method(
        &self,
        ctx: &RequestContext,
        request: &Request,
    ) -> Result<(), WireError> {
        let method = request.method.as_str();
        // An earlier store open for recovery answers page reads and its own
        // close to the configured host, and nothing else to anyone.
        if self.is_recovery_handle(request.workspace.as_ref()) {
            let allowed = matches!(
                method,
                "ydoc.ownerOutbox.readPending" | "liveApplication.closeRecoveryStore"
            );
            if allowed && self.configured_host_caller(ctx).is_ok() {
                return Ok(());
            }
            return Err(WireError::new(
                ErrorCode::Forbidden,
                "a recovery store answers only page reads",
            ));
        }
        if matches!(
            method,
            "sync.claim"
                | "sync.resetClaimRefusal"
                | "sync.adoptJoinIdentity"
                | "sync.fetchPull"
                | "sync.applyPull"
                | "sync.refusalNotices"
                | "sync.dismissRefusal"
                | "sync.ordinary.publicationState"
                | "liveApplication.captureOwnerActivation"
                | "liveApplication.releaseOwnerActivation"
                | "liveApplication.ownerState"
                | "liveApplication.adoptOwner"
                | "ydoc.ownerOutbox.readPending"
                | "ydoc.ownerOutbox.acknowledge"
                | "ydoc.ownerOutbox.quarantine"
                | "ydoc.ownerOutbox.retry"
                | "sync.materializePendingCursor"
                | "sync.commitCursor"
                | "sync.push"
                | "sync.createHostedReplica"
                | "sync.pullHosted"
                // Read only; each handler checks the caller and attachment again.
                | "sync.heldDocuments"
                | "sync.heldDocument"
                // The relay drains, reads, and prunes this host's claim ledger:
                // the field changes it claims when it accepts a live frame.
                // An automation's effects run against the relay's own copy,
                // so nothing here starts a run or makes a press.
                | "automations.subscribe"
                | "automations.unsubscribe"
                | "automations.claimNext"
                | "automations.settle"
                | "automations.release"
                | "automations.retry"
                | "automations.listClaims"
                | "automations.getClaim"
                | "automations.failures"
                | "automations.pruneHistory"
        ) && self.configured_ordinary_request(ctx, request)
        {
            return Ok(());
        }
        if self.configured_live_host.get().is_some()
            && !matches!(
                method,
                "liveApplication.hosts"
                    | "liveApplication.attachWorkspace"
                    | "liveApplication.detachWorkspace"
                    | "liveApplication.openRecoveryStore"
                    | "liveApplication.closeRecoveryStore"
                    | "liveApplication.unloadDocument"
                    | "liveApplication.prepareRetirement"
                    | "liveApplication.releaseRetirementPreparation"
                    | "liveApplication.reconcileActivation"
                    | "liveApplication.releaseActivation"
                    | "liveApplication.register"
                    | "liveApplication.bootstrap"
                    | "liveApplication.apply"
                    | "liveApplication.ack"
                    | "liveApplication.syncOpen"
                    | "liveApplication.appliedRead"
                    | "liveApplication.settle"
            )
        {
            return Err(WireError::new(
                ErrorCode::Forbidden,
                "configured host method is unavailable",
            ));
        }
        Ok(())
    }

    pub(crate) async fn dispatch_input(
        &self,
        ctx: RequestContext,
        mut request: Request,
        input: crate::LiveApplicationInput,
    ) -> Result<ServiceResponse, WireError> {
        self.guard_replica_request(&mut request)?;
        self.guard_rebuilding_request(&mut request)?;
        super::request::validate_request_ids(&request)?;
        self.ensure_configured_host_method(&ctx, &request)?;
        self.ensure_handle_allows_method(request.workspace.as_ref(), &request.method)?;
        self.require_initial_capture_ready(request.workspace.as_ref(), &request.method)?;
        match input {
            crate::LiveApplicationInput::Replica(input) => {
                self.replica_apply(ctx, request, *input).await
            }
            crate::LiveApplicationInput::Admitted(input) => {
                self.live_application_apply(ctx, request, *input).await
            }
            crate::LiveApplicationInput::Owner(input) => {
                self.owner_delivery_apply(ctx, request, *input).await
            }
        }
    }

    pub(crate) async fn dispatch(
        &self,
        ctx: RequestContext,
        mut request: Request,
    ) -> Result<ServiceResponse, WireError> {
        self.guard_replica_request(&mut request)?;
        self.guard_rebuilding_request(&mut request)?;
        let id = request.id;
        super::request::validate_request_ids(&request)?;
        self.ensure_admissible_author(&request)?;
        self.ensure_configured_host_method(&ctx, &request)?;
        self.ensure_handle_allows_method(request.workspace.as_ref(), &request.method)?;
        self.require_initial_capture_ready(request.workspace.as_ref(), &request.method)?;
        if request.method == "replica.cut" {
            return Ok(ServiceResponse::response(Response {
                id,
                result: self.replica_cut(request.workspace, request.params).await?,
            }));
        }
        if let Some(action) = request.method.strip_prefix("ydoc.ownerStop.") {
            if !matches!(
                action,
                "request"
                    | "requestRetired"
                    | "release"
                    | "clear"
                    | "list"
                    | "retired"
                    | "pause"
                    | "copyWritten"
            ) {
                return Err(WireError::new(
                    ErrorCode::InvalidParams,
                    "invalid-owner-stop-method",
                ));
            }
            let result = self
                .owner_ydoc_stop(&ctx, request.workspace, request.params, action)
                .await?;
            return Ok(ServiceResponse {
                response: Response { id, result },
                blob_egress: None,
                output_guard: None,
            });
        }
        if request.method == "replica.frontiers" {
            if request.params != serde_json::json!({}) {
                return Err(WireError::new(
                    ErrorCode::InvalidParams,
                    "invalid frontier request",
                ));
            }
            return Ok(ServiceResponse::response(Response {
                id,
                result: self.replica_frontiers(request.workspace).await?,
            }));
        }
        if request.method == "ydoc.ownerDelivery.prepareEnrollment" {
            return self.owner_delivery_prepare_enrollment(ctx, request).await;
        }
        if request.method == "ydoc.ownerDelivery.refuseEntry" {
            return self.owner_delivery_refuse_entry(ctx, request).await;
        }
        if request.method == "ydoc.ownerDelivery.listDrafts" {
            return self.owner_delivery_list_drafts(ctx, request).await;
        }
        if request.method == "ydoc.ownerDelivery.openDraft" {
            return self.owner_delivery_open_draft(ctx, request).await;
        }
        if request.method == "ydoc.ownerDelivery.pausedCopy" {
            return self.owner_delivery_paused_copy(ctx, request).await;
        }
        if request.method == "ydoc.ownerDelivery.restartRows" {
            return self.owner_delivery_restart_rows(ctx, request).await;
        }
        if matches!(
            request.method.as_str(),
            "ydoc.ownerDelivery.readState" | "ydoc.ownerDelivery.isReceiptApplied"
        ) {
            return self.owner_delivery_read(ctx, request).await;
        }
        if request.method == "liveApplication.settle" {
            return self.live_application_settle(ctx, request).await;
        }
        if request.method == "liveApplication.appliedRead" {
            return self.live_application_applied_read(ctx, request).await;
        }
        if request.method == "liveApplication.ack" {
            return self.live_application_ack(ctx, request).await;
        }
        if request.method == "versionedBinary.readBlob" {
            let (result, blob_egress) = self
                .versioned_binary_read_blob(&ctx, request.workspace, request.params, id)
                .await?;
            return Ok(ServiceResponse {
                output_guard: None,
                response: Response { id, result },
                blob_egress,
            });
        }
        if request.method == "sync.heldDocument" {
            return Box::pin(self.sync_held_document(&ctx, request.workspace, request.params, id))
                .await;
        }
        if request.method == "versionedText.readBlob" {
            let (result, blob_egress) = self
                .versioned_text_read_blob(&ctx, request.workspace, request.params, id)
                .await?;
            return Ok(ServiceResponse {
                output_guard: None,
                response: Response { id, result },
                blob_egress,
            });
        }
        if request.method == "liveApplication.captureOwnerActivation" {
            return self.capture_owner_activation(ctx, request).await;
        }
        if request.method == "liveApplication.releaseOwnerActivation" {
            return self.release_owner_activation(ctx, request).await;
        }
        if request.method == "ydoc.open" {
            let (result, blob_egress) = self
                .ydoc_open(&ctx, request.workspace, request.params, id)
                .await?;
            return Ok(ServiceResponse {
                output_guard: None,
                response: Response { id, result },
                blob_egress: Some(blob_egress),
            });
        }
        if request.method == "ydoc.resync" {
            let (result, blob_egress) = self
                .ydoc_resync(&ctx, request.workspace, request.params, id)
                .await?;
            return Ok(ServiceResponse {
                output_guard: None,
                response: Response { id, result },
                blob_egress: Some(blob_egress),
            });
        }
        if request.method == "collections.get" {
            let (result, blob_egress) = self
                .collections_get(&ctx, request.workspace, request.params, id)
                .await?;
            return Ok(ServiceResponse {
                output_guard: None,
                response: Response { id, result },
                blob_egress,
            });
        }
        if request.method == "collections.query" {
            let (result, blob_egress) = self
                .collections_query(&ctx, request.workspace, request.params, id)
                .await?;
            return Ok(ServiceResponse {
                output_guard: None,
                response: Response { id, result },
                blob_egress,
            });
        }
        if request.method == "collections.getRecord" {
            let (result, blob_egress) = self
                .collections_get_record(&ctx, request.workspace, request.params, id)
                .await?;
            return Ok(ServiceResponse {
                output_guard: None,
                response: Response { id, result },
                blob_egress,
            });
        }
        let result = match request.method.as_str() {
            "liveApplication.provisionOwner" => {
                self.ordinary_live_provision(&ctx, request.workspace, request.params)
                    .await?
            }
            "liveApplication.ownerState" => {
                self.live_owner_state(&ctx, request.workspace, request.params)
                    .await?
            }
            "liveApplication.hosts" => self.configured_live_hosts(&ctx, &request)?,
            "liveApplication.attachWorkspace" => {
                Box::pin(self.configured_attach_workspace(&ctx, request)).await?
            }
            "liveApplication.detachWorkspace" => {
                Box::pin(self.configured_detach_workspace(&ctx, request)).await?
            }
            "liveApplication.openRecoveryStore" => {
                Box::pin(self.configured_open_recovery_store(&ctx, request)).await?
            }
            "liveApplication.closeRecoveryStore" => {
                Box::pin(self.configured_close_recovery_store(&ctx, request)).await?
            }
            "liveApplication.unloadDocument" => {
                Box::pin(self.live_application_unload(&ctx, request.workspace, request.params))
                    .await?
            }
            "liveApplication.prepareRetirement" => {
                Box::pin(self.live_application_prepare_retirement(
                    &ctx,
                    request.workspace,
                    request.params,
                ))
                .await?
            }
            "liveApplication.releaseRetirementPreparation" => {
                Box::pin(self.live_application_release_retirement_preparation(
                    &ctx,
                    request.workspace,
                    request.params,
                ))
                .await?
            }
            "liveApplication.reconcileActivation" => {
                Box::pin(self.live_application_reconcile(&ctx, request.workspace, request.params))
                    .await?
            }
            "liveApplication.releaseActivation" => {
                Box::pin(self.live_application_release(&ctx, request.workspace, request.params))
                    .await?
            }
            "liveApplication.register" => {
                self.live_application_register(&ctx, request.workspace, request.params)
                    .await?
            }
            "engine.ping" => {
                if self.replica_mode.is_some() {
                    json!({"ok":true, "mode":"replica", "landlockAbi":crate::replica_sandbox::applied_policy_abi()})
                } else {
                    engine_ping()
                }
            }
            "workspace.open" => Box::pin(self.workspace_open(&ctx, request.params)).await?,
            "share.view.rebuild" => Box::pin(self.share_view_rebuild(&ctx, request.params)).await?,
            "share.view.rebuildFinish" => self.share_view_rebuild_finish(request.params).await?,
            "share.view.rebuildStatus" => self.share_view_rebuild_status(request.params)?,
            "links.in" | "links.resolve" | "links.edges" => {
                self.links_read(&ctx, request.workspace, request.params, &request.method)
                    .await?
            }
            "files.resolve" => {
                self.files_resolve(&ctx, request.workspace, request.params)
                    .await?
            }
            "files.changesSince" => {
                Box::pin(self.files_changes_since(&ctx, request.workspace, request.params, false))
                    .await?
            }
            "files.drain" => {
                Box::pin(self.files_changes_since(&ctx, request.workspace, request.params, true))
                    .await?
            }
            "files.replace" => {
                self.files_replace(request.workspace, request.params)
                    .await?
            }
            "files.materializeHeads" => {
                self.files_materialize_heads(&ctx, request.workspace, request.params)
                    .await?
            }
            "workReferences.make" => {
                self.work_references_make(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.liveChange.begin" | "ydoc.liveChange.finish" | "ydoc.liveChange.list" => {
                let action = request.method.trim_start_matches("ydoc.liveChange.");
                self.live_change(&ctx, request.workspace, request.params, action)
                    .await?
            }
            "workReferences.resolve" => {
                self.work_references_resolve(&ctx, request.workspace, request.params)
                    .await?
            }
            "workspace.close" => self.workspace_close(request.workspace).await?,
            "sync.push" => {
                Box::pin(self.sync_push(&ctx, request.workspace, request.params)).await?
            }
            "sync.fetchPull" => {
                Box::pin(self.sync_fetch_pull(&ctx, request.workspace, request.params)).await?
            }
            "sync.applyPull" => {
                Box::pin(self.sync_apply_pull(&ctx, request.workspace, request.params)).await?
            }
            "sync.materializePendingCursor" => {
                Box::pin(self.sync_materialize_pending_cursor(
                    &ctx,
                    request.workspace,
                    request.params,
                ))
                .await?
            }
            "sync.commitCursor" => {
                Box::pin(self.sync_commit_cursor(&ctx, request.workspace, request.params)).await?
            }
            "sync.probe" => {
                Box::pin(self.sync_probe(&ctx, request.workspace, request.params)).await?
            }
            "sync.remoteChanges" => self.sync_remote_changes(&ctx, request.workspace).await?,
            "sync.firstExportsHeldOpen" => {
                self.sync_first_exports_held_open(&ctx, request.workspace)
                    .await?
            }
            "sync.convertNotes" => {
                self.sync_convert_notes(&ctx, request.workspace, request.params)
                    .await?
            }
            "sync.collectionsWaiting" => {
                self.sync_collections_waiting(&ctx, request.workspace)
                    .await?
            }
            "sync.dismissRefusal" => {
                self.sync_dismiss_refusal(&ctx, request.workspace, request.params)
                    .await?
            }
            "sync.refusalNotices" => {
                self.sync_refusal_notices(&ctx, request.workspace, request.params)
                    .await?
            }
            "sync.ordinary.publicationState" => {
                self.sync_ordinary_publication_state(&ctx, request.workspace, request.params)
                    .await?
            }
            "sync.claim" => {
                Box::pin(self.sync_claim(&ctx, request.workspace, request.params)).await?
            }
            "sync.resetClaimRefusal" => {
                Box::pin(self.sync_reset_claim_refusal(&ctx, request.workspace, request.params))
                    .await?
            }
            "sync.adoptJoinIdentity" => {
                Box::pin(self.sync_adopt_join_identity(&ctx, request.workspace, request.params))
                    .await?
            }
            "sync.recoverOrigin" => {
                Box::pin(self.sync_recover_origin(&ctx, request.workspace, request.params)).await?
            }
            "sync.createHostedReplica" => {
                Box::pin(self.sync_create_hosted_replica(&ctx, request.workspace, request.params))
                    .await?
            }
            "sync.pullHosted" => {
                Box::pin(self.sync_pull_hosted(&ctx, request.workspace, request.params, request.id))
                    .await?
            }
            "sync.heldDocuments" => {
                Box::pin(self.sync_held_documents(
                    &ctx,
                    request.workspace,
                    request.params,
                    request.id,
                ))
                .await?
            }
            "documents.keepRetainedVersion" => {
                Box::pin(self.documents_keep_retained_version(
                    &ctx,
                    request.workspace,
                    request.params,
                ))
                .await?
            }
            "documents.heldChange" => {
                self.held_note_change(request.workspace, request.params)
                    .await?
            }
            "keys.upload" => {
                Box::pin(self.keys_upload(&ctx, request.workspace, request.params)).await?
            }
            "keys.download" => {
                Box::pin(self.keys_download(&ctx, request.workspace, request.params)).await?
            }
            "share.channel.pull" => {
                Box::pin(self.share_channel_pull(&ctx, request.workspace, request.params)).await?
            }
            "share.channel.push" => {
                Box::pin(self.share_channel_push(&ctx, request.workspace, request.params)).await?
            }
            "share.view.pull" => {
                Box::pin(self.share_view_pull(&ctx, request.workspace, request.params)).await?
            }
            "share.view.pushChat" => {
                Box::pin(self.share_view_push_chat(&ctx, request.workspace, request.params)).await?
            }
            "share.view.recordIdentity" => {
                Box::pin(self.share_view_record_identity(&ctx, request.workspace, request.params))
                    .await?
            }
            "share.proposal.submit" => {
                Box::pin(self.share_proposal_submit(&ctx, request.workspace, request.params))
                    .await?
            }
            "share.direct.push" => {
                Box::pin(self.share_direct_push(&ctx, request.workspace, request.params)).await?
            }
            "share.direct.status" => {
                self.share_direct_status(&ctx, request.workspace, request.params)
                    .await?
            }
            "share.direct.statuses" => {
                self.share_direct_statuses(&ctx, request.workspace, request.params)
                    .await?
            }
            "share.direct.waiting" => {
                self.share_direct_waiting(&ctx, request.workspace, request.params)
                    .await?
            }
            "share.records.status" => {
                self.share_record_creation_statuses(&ctx, request.workspace, request.params)
                    .await?
            }
            "versionedText.writeBlob" => {
                Box::pin(self.versioned_text_write_blob(&ctx, request)).await?
            }
            "versionedText.write" => Box::pin(self.versioned_text_write(&ctx, request)).await?,
            "versionedBinary.write" => Box::pin(self.versioned_binary_write(&ctx, request)).await?,
            "versionedBinary.writeBlob" => {
                Box::pin(self.versioned_binary_write_blob(&ctx, request)).await?
            }
            "versionedText.rename" => self.versioned_text_rename(&ctx, request).await?,
            "versionedText.checkMove" => self.versioned_text_check_move(&ctx, request).await?,
            "versionedText.orderFileSteps" => {
                #[derive(serde::Deserialize)]
                struct Step {
                    path: String,
                    delete: bool,
                }
                #[derive(serde::Deserialize)]
                struct Params {
                    steps: Vec<Step>,
                }
                let Params { mut steps } = serde_json::from_value(request.params)
                    .map_err(|_| WireError::new(ErrorCode::InvalidParams, "Invalid file steps"))?;
                steps.sort_by_key(|step| {
                    dohc_engine_files::marker_step_order(&step.path, step.delete)
                });
                json!(steps.into_iter().map(|step| step.path).collect::<Vec<_>>())
            }
            "versionedText.delete" => Box::pin(self.versioned_text_delete(&ctx, request)).await?,
            "versionedText.rollback" => self.versioned_text_rollback(&ctx, request).await?,
            "versionedText.merge" => self.versioned_text_merge(&ctx, request).await?,
            "versionedText.compare" => {
                self.versioned_text_compare(&ctx, request.workspace, request.params)
                    .await?
            }
            "versions.compareFiles" => {
                self.versions_compare_files(&ctx, request.workspace, request.params)
                    .await?
            }
            "versions.createNamed" => self.versions_create_named(&ctx, request).await?,
            "versionedText.read" => {
                self.versioned_text_read(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.recordUpdate" => {
                self.ydoc_record_update(
                    &ctx,
                    request.workspace,
                    request.idempotency_key,
                    request.params,
                )
                .await?
            }
            "ydoc.ownerOutbox.append" => {
                self.owner_ydoc_outbox_append(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.ownerOutbox.readPending" => {
                self.owner_ydoc_outbox_read_pending(&ctx, request.workspace, request.params, id)
                    .await?
            }
            "ydoc.ownerOutbox.listRestoreFenced" => {
                self.owner_ydoc_outbox_list_restore_fenced(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.ownerOutbox.acknowledge" => {
                self.owner_ydoc_outbox_acknowledge(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.ownerOutbox.acknowledgeTaken" => {
                self.owner_ydoc_outbox_acknowledge_taken(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.ownerOutbox.quarantine" => {
                self.owner_ydoc_outbox_quarantine(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.ownerOutbox.retry" => {
                self.owner_ydoc_outbox_retry(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.adoptCollectionRecord" => {
                Box::pin(self.ydoc_adopt_collection_record(&ctx, request.workspace, request.params))
                    .await?
            }
            "ydoc.settle" => {
                self.ydoc_settle(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.heldChange" => {
                self.ydoc_held_change(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.takeOutsideChange" => {
                Box::pin(self.ydoc_take_outside_change(&ctx, request.workspace, request.params))
                    .await?
            }
            "ydoc.close" => {
                self.ydoc_close(&ctx, request.workspace, request.params)
                    .await?
            }
            "ydoc.evict" => {
                self.ydoc_evict(&ctx, request.workspace, request.params)
                    .await?
            }
            "conflicts.list" => {
                self.conflicts_list(&ctx, request.id, request.workspace, request.params)
                    .await?
            }
            "conflicts.open" => {
                Box::pin(self.conflicts_open(&ctx, request.workspace, request.params)).await?
            }
            "conflicts.resolve" => {
                Box::pin(self.conflicts_resolve(
                    &ctx,
                    request.id,
                    request.deadline_ms,
                    request.workspace,
                    request.params,
                    request.idempotency_key,
                ))
                .await?
            }
            "search.queryPage" => {
                self.search_query_page(&ctx, request.workspace, request.params)
                    .await?
            }
            "search.queryChatMessagesGranular" => {
                self.search_query_chat_messages_granular(&ctx, request.workspace, request.params)
                    .await?
            }
            "search.ensureIndex" => {
                self.search_ensure_index(&ctx, request.workspace, request.params)
                    .await?
            }
            "retrieval.query" => {
                self.retrieval_query(&ctx, request.workspace, request.params)
                    .await?
            }
            "collections.list" => {
                self.collections_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "collections.listPendingAdoptions" => {
                self.collections_list_pending_adoptions(&ctx, request.workspace, request.params)
                    .await?
            }
            "watcher.status" => self.watcher_status(request.workspace).await?,
            "capture.outsideChanges" => self.capture_outside_changes(request.workspace).await?,
            "capture.importRecovery" => {
                Box::pin(self.capture_import_recovery(request.workspace, request.params)).await?
            }
            "capture.clearRecovery" => {
                self.capture_clear_recovery(request.workspace, request.params)
                    .await?
            }
            "keptCopies.list" => self.kept_copies_list(&ctx, request.workspace).await?,
            "keptCopies.save" => {
                self.kept_copies_save(request.workspace, request.params)
                    .await?
            }
            "retainedCopies.list" => self.retained_copies_list(request.workspace).await?,
            "retainedCopies.delete" => {
                self.retained_copies_delete(request.workspace, request.params)
                    .await?
            }
            "capture.flush" => self.capture_flush(&ctx, request.workspace).await?,
            "capture.reconcile" => self.capture_reconcile(&ctx, request.workspace).await?,
            "capture.retry" => self.capture_retry(&ctx, request.workspace).await?,
            "capture.retryHeld" => {
                self.capture_retry_held(&ctx, request.workspace, request.params)
                    .await?
            }
            "capture.setAuthor" => {
                self.capture_set_author(&ctx, request.workspace, request.params)
                    .await?
            }
            "capture.hold" => {
                self.capture_hold(&ctx, request.workspace, request.params)
                    .await?
            }
            "capture.renew" => {
                self.capture_renew(request.workspace, request.params)
                    .await?
            }
            "capture.release" => {
                self.capture_release(request.workspace, request.params)
                    .await?
            }
            "capture.duplicateFile" => {
                self.capture_duplicate_file(request.workspace, request.params)
                    .await?
            }
            "capture.moveFile" => {
                self.capture_move_file(request.workspace, request.params)
                    .await?
            }
            "versions.active" => {
                self.versions_active(&ctx, request.workspace, request.params)
                    .await?
            }
            "versions.ensureMain" => {
                self.versions_ensure_main(&ctx, request.workspace, request.params)
                    .await?
            }
            "versions.setActive" => {
                self.versions_set_active(&ctx, request.workspace, request.params)
                    .await?
            }
            "versions.setArchived" => {
                self.versions_set_archived(request.workspace, request.params)
                    .await?
            }
            "versions.list" => {
                self.versions_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "versionedText.list" => {
                self.versioned_text_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "versionedText.captureSources" => {
                self.versioned_text_capture_sources(&ctx, request.workspace, request.params)
                    .await?
            }
            "versionedBinary.read" => {
                self.versioned_binary_read(&ctx, request.workspace, request.params)
                    .await?
            }
            "moments.list" => {
                self.moments_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "history.operations" => {
                self.history_operation(&ctx, request.workspace, request.params)
                    .await?
            }
            "history.undo" => Box::pin(self.history_undo(&ctx, request)).await?,
            "history.rewriteLinks" => Box::pin(self.history_rewrite_links(&ctx, request)).await?,
            "history.page" => {
                self.history_page(&ctx, request.workspace, request.params)
                    .await?
            }
            "moments.get" => {
                self.moments_get(&ctx, request.workspace, request.params)
                    .await?
            }
            "versionedText.publicationApplied" => {
                self.publication_applied(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.list" => {
                self.secrets_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.stateExists" => {
                self.secrets_state_exists(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.write" => {
                self.secrets_write(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.delete" => {
                self.secrets_delete(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.fork" => {
                self.secrets_fork(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.moments.list" => {
                self.secrets_moments_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.moments.get" => {
                self.secrets_moments_get(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.compare" => {
                self.secrets_compare(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.apply" => {
                self.secrets_apply(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.restore" => {
                self.secrets_restore(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.materialize" => {
                self.secrets_materialize(&ctx, request.workspace, request.params)
                    .await?
            }
            "secrets.recorded" => {
                self.secrets_recorded(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.channels.create" => {
                self.chats_channels_create(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.channels.ensureGeneral" => {
                self.chats_channels_ensure_general(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.channels.ensureAgent" => {
                self.chats_channels_ensure_agent(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.channels.list" => {
                self.chats_channels_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.channels.findBySlug" => {
                self.chats_channels_find_by_slug(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.channels.getWireId" => {
                self.chats_channels_get_wire_id(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.threads.start" => {
                Box::pin(self.chats_threads_start(
                    &ctx,
                    request.workspace,
                    request.params,
                    request.idempotency_key,
                ))
                .await?
            }
            "chats.threads.create" => {
                self.chats_threads_create(
                    &ctx,
                    request.workspace,
                    request.params,
                    request.idempotency_key,
                )
                .await?
            }
            "chats.threads.list" => {
                self.chats_threads_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.threads.listForFile" => {
                self.chats_threads_list_for_file(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.threads.listForChannel" => {
                self.chats_threads_list_for_channel(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.threads.findChannelId" => {
                self.chats_threads_find_channel_id(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.threads.get" => {
                self.chats_threads_get(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.stream.list" => {
                self.chats_stream_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.threads.getProjection" => {
                self.chats_threads_get_projection(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.threads.revision" => {
                self.chats_threads_revision(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.messages.send" => {
                Box::pin(self.chats_messages_send(
                    &ctx,
                    request.workspace,
                    request.params,
                    request.idempotency_key,
                ))
                .await?
            }
            "chats.decisions.resolve" => {
                self.chats_decisions_resolve(
                    &ctx,
                    request.workspace,
                    request.params,
                    request.idempotency_key,
                )
                .await?
            }
            "chats.decisions.listForThread" => {
                self.chats_decisions_list_for_thread(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.reactions.set" => {
                self.chats_reactions_set(
                    &ctx,
                    request.workspace,
                    request.params,
                    request.idempotency_key,
                )
                .await?
            }
            "chats.reactions.list" => {
                self.chats_reactions_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.attachments.listForThread" => {
                self.chats_attachments_list_for_thread(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.conversations.listLinks" => {
                self.chats_conversations_list_links(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.attachments.listFileMentions" => {
                self.chats_attachments_list_file_mentions(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.mentions.listForHandle" => {
                self.chats_mentions_list_for_handle(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.messages.get" => {
                self.chats_messages_get(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.messages.list" => {
                self.chats_messages_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.readState.markThreadRead" => {
                self.chats_read_state_mark_thread_read(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.readState.markAccountRead" => {
                self.chats_read_state_mark_account_read(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.readState.get" => {
                self.chats_read_state_get(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.readState.seedAccount" => {
                self.chats_read_state_seed_account(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.readState.listUnreadFileThreads" => {
                self.chats_read_state_list_unread_file_threads(
                    &ctx,
                    request.workspace,
                    request.params,
                )
                .await?
            }
            "chats.agentReadState.listRequestsPage" => {
                self.chats_agent_read_state_list_requests_page(
                    &ctx,
                    request.workspace,
                    request.params,
                )
                .await?
            }
            "chats.agentReadState.listUnreadRequests" => {
                self.chats_agent_read_state_list_unread_requests(
                    &ctx,
                    request.workspace,
                    request.params,
                )
                .await?
            }
            "chats.agentReadState.listUnreadThreads" => {
                self.chats_agent_read_state_list_unread_threads(
                    &ctx,
                    request.workspace,
                    request.params,
                )
                .await?
            }
            "chats.agentReadState.markThreadRead" => {
                self.chats_agent_read_state_mark_thread_read(
                    &ctx,
                    request.workspace,
                    request.params,
                )
                .await?
            }
            "chats.follows.set" => {
                self.chats_follows_set(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.follows.list" => {
                self.chats_follows_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.follows.ensureDefaults" => {
                self.chats_follows_ensure_defaults(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.feed.markSeen" => {
                self.chats_feed_mark_seen(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.feed.listPersonal" => {
                self.chats_feed_list_personal(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.bookmarks.save" => {
                self.chats_bookmarks_save(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.bookmarks.list" => {
                self.chats_bookmarks_list(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.bookmarks.find" => {
                self.chats_bookmarks_find(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.bookmarks.listPending" => {
                self.chats_bookmarks_list_pending(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.bookmarks.markReady" => {
                self.chats_bookmarks_mark_ready(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.bookmarks.archive" => {
                self.chats_bookmarks_archive(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.bookmarks.markPending" => {
                self.chats_bookmarks_mark_pending(
                    &ctx,
                    request.workspace,
                    request.params,
                    request.idempotency_key,
                )
                .await?
            }
            "chats.bookmarks.markFailed" => {
                self.chats_bookmarks_mark_failed(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.bookmarks.retryFailed" => {
                self.chats_bookmarks_retry_failed(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.bookmarks.markStale" => {
                self.chats_bookmarks_mark_stale(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.enqueue" => {
                self.chats_dispatch_enqueue(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.claimNextPending" => {
                self.chats_dispatch_claim_next_pending(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.listPending" => {
                self.chats_dispatch_list_pending(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.openRuns" => {
                self.chats_dispatch_open_runs(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.listRunMessages" => {
                self.chats_dispatch_list_run_messages(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.runIdForMessage" => {
                self.chats_dispatch_run_id_for_message(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.runRecordsForThread" => {
                self.chats_dispatch_run_records_for_thread(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.latestRunForThread" => {
                self.chats_dispatch_latest_run_for_thread(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.getRunRecord" => {
                self.chats_dispatch_get_run_record(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.isThreadPaused" => {
                self.chats_dispatch_thread_paused(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.getThreadPauseState" => {
                self.chats_dispatch_get_thread_pause_state(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.recentCount" => {
                self.chats_dispatch_recent_count(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.coverDelivered" => {
                self.chats_dispatch_cover_delivered(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.failPendingForThread" => {
                self.chats_dispatch_fail_pending_for_thread(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.recordRunMessage" => {
                self.chats_dispatch_record_run_message(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.setThreadPaused" => {
                self.chats_dispatch_set_thread_paused(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.markFailureHandled" => {
                self.chats_dispatch_mark_failure_handled(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.subscribe" => {
                self.automations_subscribe(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.unsubscribe" => {
                self.automations_unsubscribe(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.releaseGroups" => {
                self.automations_release_groups(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.watchGroups" => {
                self.automations_watch_groups(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.claimNext" => {
                self.automations_claim_next(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.failures" => self.automations_failures(&ctx, request.workspace).await?,
            "automations.groupSkips" => {
                self.automations_group_skips(&ctx, request.workspace)
                    .await?
            }
            "automations.listClaims" => {
                self.automations_list_claims(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.getClaim" => {
                self.automations_get_claim(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.pruneHistory" => {
                self.automations_prune_history(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.makeDurable" => {
                self.automations_make_durable(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.settle" => {
                self.automations_settle(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.retry" => {
                self.automations_retry(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.release" => {
                self.automations_release(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.press" => {
                self.automations_press(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.claimSchedule" => {
                self.automations_claim_schedule(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.runNow" => {
                self.automations_run_now(&ctx, request.workspace, request.params)
                    .await?
            }
            "automations.scheduleMarks" => {
                self.automations_schedule_marks(&ctx, request.workspace)
                    .await?
            }
            "chats.dispatch.requeueFailedTrigger" => {
                self.chats_dispatch_requeue_failed_trigger(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.listFailedRunRecoveries" => {
                self.chats_dispatch_list_failed_run_recoveries(
                    &ctx,
                    request.workspace,
                    request.params,
                )
                .await?
            }
            "chats.dispatch.complete" => {
                self.chats_dispatch_complete(&ctx, request.workspace, request.params)
                    .await?
            }
            "chats.dispatch.fail" => {
                self.chats_dispatch_fail(&ctx, request.workspace, request.params)
                    .await?
            }
            _ => return Err(WireError::new(ErrorCode::MethodNotFound, "unknown method")),
        };
        Ok(ServiceResponse::response(Response { id, result }))
    }

    pub(super) fn ensure_handle_allows_method(
        &self,
        handle: Option<&WorkspaceHandle>,
        method: &str,
    ) -> Result<(), WireError> {
        let Some(handle) = handle else {
            return Ok(());
        };
        let (projects_collections, read_only, passive, damaged) = lock(&self.handles)
            .get(handle)
            .map(|open| {
                (
                    open.projects_collections(),
                    open.mode == WorkspaceOpenMode::ReadOnly,
                    open.mode == WorkspaceOpenMode::Passive,
                    open.actor.lifecycle() == LifecycleState::Damaged,
                )
            })
            .unwrap_or_default();
        if damaged && method != "workspace.close" {
            return Err(WireError::new(ErrorCode::Internal, "state-corrupt"));
        }
        if passive
            && !matches!(
                method,
                "workspace.close"
                    | "replica.cut"
                    | "replica.frontiers"
                    | "replica.applyJournalPage"
                    | "sync.adoptJoinIdentity"
                    | "sync.fetchPull"
                    | "sync.applyPull"
                    | "sync.commitCursor"
                    | "versionedText.read"
                    | "versionedText.readBlob"
            )
        {
            return Err(WireError::new(
                ErrorCode::Forbidden,
                "method is unavailable on a passive store",
            ));
        }
        if projects_collections {
            if method.starts_with("ydoc.ownerStop.") || method.starts_with("ydoc.liveChange.") {
                return Err(WireError::new(
                    ErrorCode::Forbidden,
                    "received shares do not stop owner documents",
                ));
            }
            if method.starts_with("automations.") {
                return Err(WireError::new(
                    ErrorCode::Forbidden,
                    "received shares do not execute automations",
                ));
            }
            if matches!(
                method,
                "ydoc.open"
                    | "ydoc.recordUpdate"
                    | "ydoc.resync"
                    | "ydoc.adoptCollectionRecord"
                    | "ydoc.takeOutsideChange"
                    | "ydoc.settle"
                    | "ydoc.close"
                    | "ydoc.evict"
            ) {
                return Err(WireError::new(
                    ErrorCode::Forbidden,
                    "received shares do not open live document sessions",
                ));
            }
            if method == "ydoc.heldChange" {
                return Err(WireError::new(
                    ErrorCode::Forbidden,
                    "received shares hold no saves",
                ));
            }
            if method == "liveApplication.provisionOwner" {
                return Err(WireError::new(
                    ErrorCode::Forbidden,
                    "received shares do not host live applications",
                ));
            }
            if method == "documents.keepRetainedVersion" {
                return Err(WireError::new(
                    ErrorCode::Forbidden,
                    "received shares do not keep retained versions",
                ));
            }
            if method == "workReferences.make" {
                return Err(WireError::new(
                    ErrorCode::Forbidden,
                    "received shares do not make work references",
                ));
            }
            if method == "retrieval.query" {
                return Err(WireError::new(
                    ErrorCode::Forbidden,
                    "received shares do not support workspace retrieval",
                ));
            }
        }
        if read_only
            && !matches!(
                method,
                "workspace.close"
                    | "links.edges"
                    | "links.in"
                    | "links.resolve"
                    | "files.changesSince"
                    | "files.drain"
                    | "retrieval.query"
                    | "search.queryChatMessagesGranular"
                    | "chats.readState.listUnreadFileThreads"
                    | "history.page"
                    | "moments.get"
                    | "versionedText.readBlob"
            )
        {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "method is unavailable on a read-only workspace handle",
            ));
        }
        Ok(())
    }

    /// Fence reads and barriers while the initial file baseline has no declared
    /// outcome. The bounded startup decision releases them in either `Ready` or
    /// explicit `Degraded`; recovery may continue from there, like any later
    /// watcher pass. The classifier is centralized so an early handle cannot
    /// leak an unreported import prefix through one handler while another stays
    /// fenced.
    fn require_initial_capture_ready(
        &self,
        handle: Option<&WorkspaceHandle>,
        method: &str,
    ) -> Result<(), WireError> {
        if !method_requires_initial_capture_ready(method) {
            return Ok(());
        }
        let Some(handle) = handle else {
            return Ok(());
        };
        let open = self.open(Some(handle))?;
        let phase = lock(&open.capture)
            .as_ref()
            .map(|driver| driver.status_snapshot().phase)
            .unwrap_or(capture_driver::CapturePhase::Ready);
        if !initial_capture_phase_requires_fence(phase) {
            return Ok(());
        }
        Err(initial_capture_updating())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_engine_protocol::transport::EngineService as _;

    #[test]
    fn dispatch_future_stays_within_stack_budget() {
        fn future_size<F: std::future::Future>(_: impl FnOnce() -> F) -> usize {
            std::mem::size_of::<F>()
        }
        let service = EngineService::new();
        let request = || Request {
            id: 1,
            method: "engine.ping".into(),
            workspace: None,
            deadline_ms: None,
            idempotency_key: None,
            progress: false,
            params: json!({}),
        };
        let bytes = future_size(|| service.dispatch(RequestContext::unbounded(), request()));
        let input_bytes =
            future_size(|| service.call_with_input(RequestContext::unbounded(), request(), None));
        // InProcessTransport test callers carry dispatch state on the default thread stack.
        // The supervisor spawns request futures on the heap; growth still costs memory per request.
        assert!(bytes <= 5 * 1024, "dispatch future uses {bytes} bytes");
        assert!(
            input_bytes <= 6 * 1024,
            "call_with_input future uses {input_bytes} bytes"
        );
    }

    #[tokio::test]
    async fn configured_ordinary_methods_require_attached_handle_and_current_connection() {
        use dohc_engine_protocol::transport::ConnectionOwner;
        let attached = dohc_engine_testkit::ScratchDir::new().unwrap();
        let private = dohc_engine_testkit::ScratchDir::new().unwrap();
        let config = serde_json::from_value(json!({
            "version": 1, "relayNamespace": "relay",
            "host": {"hostId": "host", "hostEpoch": 1, "instanceId": "instance", "connectionId": "connection"},
            "workspaces": [
                {"root": attached.path(), "workspaceId": "attached", "maxRegistrations": 4,
                    "relay": {"baseUrl": "https://relay.example", "bearerToken": "actual-owner-credential"}},
                {"root": private.path(), "workspaceId": "private", "maxRegistrations": 4}
            ],
            "ingress": {"aggregateBytes": 512 * 1024 * 1024, "applicationWorkingReserveBytes": 8 * 1024 * 1024,
                "maxUploads": 2, "uploadDeadlineMs": 30_000}
        })).unwrap();
        let (service, owner, _ingress) = EngineService::configured_live_host(config).await.unwrap();
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(owner.handle());
        let mut request = Request {
            id: 1,
            method: "liveApplication.hosts".into(),
            workspace: None,
            deadline_ms: None,
            idempotency_key: None,
            progress: false,
            params: json!({}),
        };
        let discovery = service.configured_live_hosts(&ctx, &request).unwrap();
        let attached_handle: WorkspaceHandle =
            serde_json::from_value(discovery["workspaces"][0]["workspaceHandle"].clone()).unwrap();
        let private_handle: WorkspaceHandle =
            serde_json::from_value(discovery["workspaces"][1]["workspaceHandle"].clone()).unwrap();
        for method in [
            "sync.claim",
            "sync.resetClaimRefusal",
            "sync.adoptJoinIdentity",
            "sync.fetchPull",
            "sync.applyPull",
            "sync.materializePendingCursor",
            "sync.commitCursor",
            "sync.ordinary.publicationState",
            "sync.push",
            "sync.createHostedReplica",
            "sync.pullHosted",
            "sync.heldDocuments",
            "sync.heldDocument",
            // The claim ledger the relay's automations use for a hosted
            // workspace: `Ledger` in services/sync-relay/src/automationLiveClaims.ts.
            // A call missing here is refused each time the relay makes it.
            "automations.subscribe",
            "automations.unsubscribe",
            "automations.claimNext",
            "automations.settle",
            "automations.release",
            "automations.retry",
            "automations.listClaims",
            "automations.getClaim",
            "automations.failures",
            "automations.pruneHistory",
        ] {
            request.method = method.into();
            request.workspace = Some(attached_handle.clone());
            assert!(
                service
                    .ensure_configured_host_method(&ctx, &request)
                    .is_ok(),
                "{method}"
            );
            for handle in [
                Some(private_handle.clone()),
                Some(WorkspaceHandle("foreign".into())),
                None,
            ] {
                request.workspace = handle;
                assert_eq!(
                    service
                        .ensure_configured_host_method(&ctx, &request)
                        .unwrap_err()
                        .code,
                    ErrorCode::Forbidden,
                    "{method}"
                );
            }
        }
        request.workspace = Some(attached_handle.clone());
        for method in [
            "workspace.open",
            "documents.heldChange",
            "capture.importRecovery",
            "ydoc.open",
            "sync.recoverOrigin",
            "sync.probe",
            "versionedText.write",
            "versionedText.writeBlob",
            // Every other automation call. None is part of the claim ledger,
            // and several start runs, make presses, or hand Group watching away.
            "automations.press",
            "automations.runNow",
            "automations.claimSchedule",
            "automations.scheduleMarks",
            "automations.makeDurable",
            "automations.watchGroups",
            "automations.releaseGroups",
            "automations.groupSkips",
        ] {
            request.method = method.into();
            assert_eq!(
                service
                    .ensure_configured_host_method(&ctx, &request)
                    .unwrap_err()
                    .code,
                ErrorCode::Forbidden
            );
        }
        // Only the configured host's own connection reaches an owner queue;
        // the relay checks the owner's standing before it asks.
        let other = ConnectionOwner::authenticated();
        ctx.connection = Some(other.handle());
        for method in [
            "sync.fetchPull",
            "sync.applyPull",
            "ydoc.ownerOutbox.readPending",
            "ydoc.ownerOutbox.retry",
        ] {
            request.method = method.into();
            assert_eq!(
                service
                    .ensure_configured_host_method(&ctx, &request)
                    .unwrap_err()
                    .code,
                ErrorCode::Forbidden,
                "{method}"
            );
        }
        request.method = "sync.applyPull".into();
        ctx.connection = Some(owner.handle());
        owner.retire();
        assert_eq!(
            service
                .ensure_configured_host_method(&ctx, &request)
                .unwrap_err()
                .code,
            ErrorCode::Forbidden
        );
        service
            .workspace_close(Some(attached_handle))
            .await
            .unwrap();
        service.workspace_close(Some(private_handle)).await.unwrap();
    }

    #[test]
    fn only_version_bootstrap_and_the_active_version_bypass_the_initial_capture_fence() {
        for method in ["versions.ensureMain", "versions.active"] {
            assert!(!method_requires_initial_capture_ready(method), "{method}");
        }
        for method in [
            "links.edges",
            "links.in",
            "links.resolve",
            "files.resolve",
            "workReferences.make",
            "workReferences.resolve",
            "ydoc.ownerStop.request",
            "ydoc.ownerStop.requestRetired",
            "ydoc.ownerStop.release",
            "ydoc.ownerStop.clear",
            "ydoc.ownerStop.retired",
            "versions.list",
            "versions.createNamed",
            "versions.setActive",
            "collections.list",
            "collections.get",
            "collections.query",
            "collections.getRecord",
            "collections.listPendingAdoptions",
        ] {
            assert!(method_requires_initial_capture_ready(method), "{method}");
        }
    }

    #[test]
    fn only_secret_write_bypasses_the_initial_capture_fence() {
        assert!(!method_requires_initial_capture_ready("secrets.write"));
        for method in [
            "secrets.list",
            "secrets.stateExists",
            "secrets.delete",
            "secrets.fork",
            "secrets.moments.list",
            "secrets.moments.get",
            "secrets.compare",
            "secrets.apply",
            "secrets.restore",
            "secrets.materialize",
            "secrets.recorded",
        ] {
            assert!(method_requires_initial_capture_ready(method), "{method}");
        }
    }

    #[test]
    fn bounded_degraded_startup_releases_safe_reads() {
        assert!(initial_capture_phase_requires_fence(
            capture_driver::CapturePhase::Starting
        ));
        assert!(initial_capture_phase_requires_fence(
            capture_driver::CapturePhase::Importing
        ));
        assert!(!initial_capture_phase_requires_fence(
            capture_driver::CapturePhase::Ready
        ));
        assert!(!initial_capture_phase_requires_fence(
            capture_driver::CapturePhase::Degraded
        ));
    }

    #[tokio::test]
    async fn engine_ping_answers_without_a_workspace_handle() {
        let service = EngineService::new();
        let answer = service
            .call(
                RequestContext::unbounded(),
                Request {
                    id: 1,
                    method: "engine.ping".to_owned(),
                    workspace: None,
                    deadline_ms: None,
                    idempotency_key: None,
                    progress: false,
                    params: Value::Null,
                },
            )
            .await
            .expect("engine.ping must answer");
        assert_eq!(answer.response.id, 1);
        assert_eq!(answer.response.result, json!({ "ok": true }));
    }

    /// Every listed method is registered, and the retired ones are not. A new
    /// arm added without a row here is not caught; that needs the dispatch
    /// table as data.
    ///
    /// Without a workspace handle a registered method fails on the missing
    /// handle or on its params; an unregistered one fails `MethodNotFound`.
    /// That difference is what makes the list checkable from outside.
    #[tokio::test]
    async fn listed_methods_are_registered_and_retired_methods_are_rejected() {
        const METHODS: &[&str] = &[
            "automations.claimNext",
            "automations.claimSchedule",
            "automations.failures",
            "automations.getClaim",
            "automations.groupSkips",
            "automations.listClaims",
            "automations.press",
            "automations.pruneHistory",
            "automations.release",
            "automations.releaseGroups",
            "automations.retry",
            "automations.runNow",
            "automations.scheduleMarks",
            "automations.makeDurable",
            "automations.settle",
            "automations.subscribe",
            "automations.unsubscribe",
            "automations.watchGroups",
            "capture.importRecovery",
            "capture.flush",
            "capture.hold",
            "capture.moveFile",
            "capture.outsideChanges",
            "capture.reconcile",
            "capture.retry",
            "capture.retryHeld",
            "capture.release",
            "capture.renew",
            "capture.setAuthor",
            "capture.clearRecovery",
            "chats.agentReadState.listRequestsPage",
            "chats.agentReadState.listUnreadRequests",
            "chats.agentReadState.listUnreadThreads",
            "chats.agentReadState.markThreadRead",
            "chats.attachments.listFileMentions",
            "chats.conversations.listLinks",
            "chats.attachments.listForThread",
            "chats.bookmarks.archive",
            "chats.bookmarks.find",
            "chats.bookmarks.list",
            "chats.bookmarks.listPending",
            "chats.bookmarks.markFailed",
            "chats.bookmarks.markPending",
            "chats.bookmarks.markReady",
            "chats.bookmarks.markStale",
            "chats.bookmarks.retryFailed",
            "chats.bookmarks.save",
            "chats.channels.create",
            "chats.channels.ensureAgent",
            "chats.channels.ensureGeneral",
            "chats.channels.findBySlug",
            "chats.channels.getWireId",
            "chats.channels.list",
            "chats.decisions.listForThread",
            "chats.decisions.resolve",
            "chats.dispatch.claimNextPending",
            "chats.dispatch.complete",
            "chats.dispatch.coverDelivered",
            "chats.dispatch.enqueue",
            "chats.dispatch.fail",
            "chats.dispatch.failPendingForThread",
            "chats.dispatch.getRunRecord",
            "chats.dispatch.latestRunForThread",
            "chats.dispatch.getThreadPauseState",
            "chats.dispatch.isThreadPaused",
            "chats.dispatch.listFailedRunRecoveries",
            "chats.dispatch.listPending",
            "chats.dispatch.listRunMessages",
            "chats.dispatch.markFailureHandled",
            "chats.dispatch.openRuns",
            "chats.dispatch.recentCount",
            "chats.dispatch.recordRunMessage",
            "chats.dispatch.requeueFailedTrigger",
            "chats.dispatch.runIdForMessage",
            "chats.dispatch.runRecordsForThread",
            "chats.dispatch.setThreadPaused",
            "chats.feed.listPersonal",
            "chats.feed.markSeen",
            "chats.follows.ensureDefaults",
            "chats.follows.list",
            "chats.follows.set",
            "chats.mentions.listForHandle",
            "chats.messages.get",
            "chats.messages.list",
            "chats.messages.send",
            "chats.reactions.list",
            "chats.reactions.set",
            "chats.readState.get",
            "chats.readState.listUnreadFileThreads",
            "chats.readState.markAccountRead",
            "chats.readState.markThreadRead",
            "chats.readState.seedAccount",
            "chats.stream.list",
            "chats.threads.create",
            "chats.threads.findChannelId",
            "chats.threads.get",
            "chats.threads.getProjection",
            "chats.threads.list",
            "chats.threads.listForChannel",
            "chats.threads.listForFile",
            "chats.threads.revision",
            "chats.threads.start",
            "collections.get",
            "collections.getRecord",
            "collections.list",
            "collections.listPendingAdoptions",
            "collections.query",
            "conflicts.list",
            "conflicts.open",
            "conflicts.resolve",
            "documents.keepRetainedVersion",
            "documents.heldChange",
            "engine.ping",
            "files.materializeHeads",
            "files.replace",
            "history.page",
            "keptCopies.list",
            "keptCopies.save",
            "retainedCopies.delete",
            "retainedCopies.list",
            "keys.download",
            "keys.upload",
            "moments.get",
            "moments.list",
            "retrieval.query",
            "search.ensureIndex",
            "search.queryChatMessagesGranular",
            "search.queryPage",
            "secrets.apply",
            "secrets.compare",
            "secrets.delete",
            "secrets.fork",
            "secrets.list",
            "secrets.materialize",
            "secrets.moments.get",
            "secrets.moments.list",
            "secrets.recorded",
            "secrets.restore",
            "secrets.stateExists",
            "secrets.write",
            "share.channel.pull",
            "share.channel.push",
            "share.direct.push",
            "share.direct.status",
            "share.direct.statuses",
            "share.direct.waiting",
            "share.records.status",
            "share.proposal.submit",
            "share.view.pull",
            "share.view.rebuild",
            "share.view.rebuildFinish",
            "share.view.rebuildStatus",
            "share.view.pushChat",
            "share.view.recordIdentity",
            "sync.adoptJoinIdentity",
            "sync.claim",
            "sync.collectionsWaiting",
            "sync.resetClaimRefusal",
            "sync.materializePendingCursor",
            "sync.commitCursor",
            "sync.ordinary.publicationState",
            "sync.createHostedReplica",
            "sync.heldDocument",
            "sync.heldDocuments",
            "sync.probe",
            "sync.fetchPull",
            "sync.applyPull",
            "sync.pullHosted",
            "sync.remoteChanges",
            "sync.firstExportsHeldOpen",
            "sync.convertNotes",
            "sync.push",
            "sync.recoverOrigin",
            "versionedBinary.read",
            "versionedBinary.readBlob",
            "versionedBinary.write",
            "versionedBinary.writeBlob",
            "versionedText.compare",
            "versionedText.checkMove",
            "versionedText.delete",
            "files.resolve",
            "versionedText.list",
            "versionedText.captureSources",
            "versionedText.merge",
            "versionedText.orderFileSteps",
            "versionedText.publicationApplied",
            "versionedText.read",
            "versionedText.readBlob",
            "versionedText.rename",
            "versionedText.rollback",
            "versionedText.write",
            "versionedText.writeBlob",
            "versions.active",
            "versions.compareFiles",
            "versions.createNamed",
            "versions.ensureMain",
            "versions.list",
            "versions.setActive",
            "versions.setArchived",
            "watcher.status",
            "workReferences.make",
            "workReferences.resolve",
            "workspace.close",
            "workspace.open",
            "ydoc.adoptCollectionRecord",
            "ydoc.close",
            "ydoc.evict",
            "ydoc.heldChange",
            "ydoc.liveChange.begin",
            "ydoc.liveChange.finish",
            "ydoc.liveChange.list",
            "ydoc.open",
            "ydoc.recordUpdate",
            "ydoc.resync",
            "ydoc.settle",
            "ydoc.takeOutsideChange",
        ];
        async fn registered(service: &EngineService, method: &str) -> bool {
            service
                .call(
                    RequestContext::unbounded(),
                    Request {
                        id: 1,
                        method: method.to_owned(),
                        workspace: None,
                        deadline_ms: None,
                        idempotency_key: None,
                        progress: false,
                        params: json!({}),
                    },
                )
                .await
                .err()
                .is_none_or(|error| error.code != ErrorCode::MethodNotFound)
        }
        let service = EngineService::new();
        let mut missing = Vec::new();
        for method in METHODS {
            if !registered(&service, method).await {
                missing.push(*method);
            }
        }
        assert!(
            missing.is_empty(),
            "listed methods absent from dispatch: {missing:?}"
        );
        for retired in [
            "share.view.push",
            "ydoc.apply",
            "chats.dispatch.reclaimRunning",
            "chats.dispatch.recordEligibleTriggers",
            "liveApplication.fenceRestore",
            "liveApplication.cancelRestoreFence",
            "liveApplication.prepareRestore",
            "liveApplication.applyRestore",
            "liveApplication.settleRestore",
            "liveApplication.resumeRestore",
        ] {
            assert!(
                !registered(&service, retired).await,
                "{retired} was retired and must stay out of dispatch"
            );
        }
    }
}
