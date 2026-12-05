use crate::EngineService;
use crate::capture_driver;
use crate::events::emit_automation_claimed;
use crate::events::emit_record_events;
use crate::lock;
use crate::rpc::collections::collection_in_band_cap;
use crate::rpc::dispatch::initial_capture_phase_requires_fence;
use crate::rpc::error::initial_capture_degraded;
use crate::rpc::error::initial_capture_updating;
use crate::rpc::error::map_owner_outbox;
use crate::rpc::error::map_runtime;
use crate::rpc::error::workspace_unavailable;
use crate::rpc::reads::MAX_INBAND_CONTENT_BYTES;
use crate::rpc::request::OperationCancellation;
use crate::rpc::request::after_landing;
use crate::rpc::request::landed_wait_until;
use crate::rpc::request::now_ms;
use crate::rpc::request::parse;
use crate::rpc::workspace::OpenWorkspace;
use base64::Engine as _;
use dohc_engine_collab::CollabError;
use dohc_engine_collab::ContentKind;
use dohc_engine_collab::DocKey;
use dohc_engine_collab::Lease;
use dohc_engine_collab::Regime;
use dohc_engine_collab::markdown_write_safety::MarkdownConversionConsent;
use dohc_engine_collab::owner_outbox::draft::{OwnerDraftDescriptor, OwnerDraftSnapshot};
use dohc_engine_protocol::error::ErrorCode;
use dohc_engine_protocol::error::WireError;
use dohc_engine_protocol::transport::BlobEgress;
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_protocol::wire::Response;
use dohc_engine_protocol::wire::WorkspaceHandle;
use dohc_engine_runtime::CancellationToken;
use dohc_engine_runtime::NoFaults;
use dohc_engine_runtime::RuntimeError;
use dohc_engine_runtime::YdocWriteState;
use dohc_engine_runtime::actor::YdocCloseMaterialization;
use dohc_engine_runtime::actor::YdocSeedMaterialization;
use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;
use serde_json::json;
use std::sync::Arc;
use std::time::{Duration, Instant};

const AUTHOR_SETTLEMENT_RETRY_DELAY: Duration = Duration::from_secs(5);

#[derive(Default)]
struct AuthorSettlementQueue {
    queued: bool,
    held: bool,
    retry_after: Option<Instant>,
}

impl AuthorSettlementQueue {
    fn try_queue(&mut self, now: Instant) -> bool {
        if self.queued
            || self.held
            || self
                .retry_after
                .is_some_and(|retry_after| now < retry_after)
        {
            return false;
        }
        self.queued = true;
        true
    }

    fn finish(&mut self, failed: bool, now: Instant) {
        self.queued = false;
        self.retry_after = failed.then(|| now + AUTHOR_SETTLEMENT_RETRY_DELAY);
    }

    fn changed_inputs(&mut self) {
        self.held = false;
    }

    fn hold(&mut self) {
        self.queued = false;
        self.held = true;
        self.retry_after = None;
    }
}

type EditorDraftRead = (Option<OwnerDraftSnapshot>, Option<Arc<dyn Send + Sync>>);

fn validate_conversion_source(source: Option<&str>) -> Result<(), WireError> {
    if source.is_some_and(|source| {
        source.len() != 64
            || !source
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    }) {
        return Err(WireError::new(
            ErrorCode::InvalidParams,
            "invalid-source-digest",
        ));
    }
    Ok(())
}

pub(crate) struct YdocSession {
    pub(super) conversion_consent: Option<Arc<MarkdownConversionConsent>>,
    pub(super) owner_draft: Option<OwnerDraftDescriptor>,
    pub(super) workspace: WorkspaceHandle,
    pub(super) key: DocKey,
    pub(super) path: String,
    pub(super) content_kind: ContentKind,
    pub(super) regime: Regime,
    pub(super) lineage_claim_id: Option<String>,
    pub(super) restore_generation: Option<i64>,
    /// The owner activation an imported session serves.
    pub(super) activation_id: Option<String>,
    pub(super) lineage_absent: bool,
    pub(super) first_update_pending: bool,
    author_settlement: AuthorSettlementQueue,
    pub(super) last_settled_sha: Option<String>,
    /// The head sha observed at open — the settle preimage expectation
    /// until the session's first settle replaces it. With no head, the empty
    /// file's sha when the open found one or continues a document whose file
    /// has existed.
    pub(super) open_head_sha: Option<String>,
    pub(super) owner_seed_source: Option<dohc_engine_collab::owner_base_source::OwnerSeedSource>,
    _lease: Lease,
}

impl YdocSession {
    pub(super) fn set_lineage_claim(&mut self, claim: Option<String>) -> Result<(), CollabError> {
        if self.lineage_claim_id != claim {
            self._lease.bind_claim(claim.as_deref())?;
            self.lineage_claim_id = claim;
        }
        Ok(())
    }

    pub(super) fn imported_owner(
        workspace: WorkspaceHandle,
        key: DocKey,
        captured: &dohc_engine_collab::live_update_application::ImportedOwnerActivation,
        lease: Lease,
    ) -> Result<Self, CollabError> {
        lease.bind_claim(Some(&captured.source.lineage_claim_id))?;
        Ok(Self {
            conversion_consent: None,
            owner_draft: None,
            workspace,
            key,
            path: captured.source.current_path.clone(),
            content_kind: ContentKind::Richdoc,
            regime: Regime::Replicated,
            lineage_claim_id: Some(captured.source.lineage_claim_id.clone()),
            restore_generation: captured.restore_generation,
            activation_id: Some(captured.activation_id.clone()),
            lineage_absent: false,
            first_update_pending: false,
            author_settlement: AuthorSettlementQueue::default(),
            last_settled_sha: None,
            open_head_sha: Some(captured.source.source_digest.clone()),
            owner_seed_source: None,
            _lease: lease,
        })
    }
}

#[derive(Clone)]
pub(super) struct YdocSessionView {
    pub(super) conversion_consent: Option<Arc<MarkdownConversionConsent>>,
    pub(super) owner_draft: Option<OwnerDraftDescriptor>,
    pub(super) key: DocKey,
    pub(super) path: String,
    pub(super) content_kind: ContentKind,
    pub(super) regime: Regime,
    pub(super) lineage_claim_id: Option<String>,
    pub(super) restore_generation: Option<i64>,
    pub(super) activation_id: Option<String>,
    pub(super) lineage_absent: bool,
    pub(super) first_update_pending: bool,
    pub(super) last_settled_sha: Option<String>,
    pub(super) open_head_sha: Option<String>,
    pub(super) owner_seed_source: Option<dohc_engine_collab::owner_base_source::OwnerSeedSource>,
}

/// Whether each part of `path` is on disk under `root` with exactly that name.
fn names_exactly(root: &std::path::Path, path: &str) -> bool {
    let mut directory = root.to_path_buf();
    for name in path.split('/') {
        let Ok(entries) = std::fs::read_dir(&directory) else {
            return false;
        };
        if !entries.flatten().any(|entry| entry.file_name() == name) {
            return false;
        }
        directory.push(name);
    }
    true
}

fn map_ydoc_open_runtime(error: RuntimeError) -> WireError {
    match error {
        RuntimeError::YdocOpenConflict { .. } => {
            WireError::new(ErrorCode::InvalidParams, "ydoc-conflict-open")
        }
        RuntimeError::YdocArtifactAssetsPending => {
            WireError::new(ErrorCode::Overloaded, "ydoc-artifact-assets-pending")
        }
        RuntimeError::YdocArtifactAssetsInvalid => {
            WireError::new(ErrorCode::Internal, "ydoc-artifact-assets-invalid")
        }
        error @ RuntimeError::Storage(dohc_engine_storage::StorageError::FileLocked) => {
            map_runtime(error)
        }
        RuntimeError::Storage(_) => WireError::new(ErrorCode::Internal, "ydoc-open-storage-failed"),
        RuntimeError::OperationCrashed => {
            WireError::new(ErrorCode::Internal, "ydoc-open-operation-crashed")
        }
        other => map_runtime(other),
    }
}

fn scene_seed_materialization_error(materialization: YdocSeedMaterialization) -> WireError {
    const REFUSAL_DETAIL_DELIMITER: &str = ": ";
    let (code, message) = if materialization.invalid_jobs > 0 {
        (ErrorCode::Internal, "ydoc-artifact-assets-invalid")
    } else {
        (ErrorCode::Overloaded, "ydoc-artifact-assets-pending")
    };
    WireError::new(
        code,
        format!(
            "{message}{REFUSAL_DETAIL_DELIMITER}invalid_jobs={}, incomplete_jobs={}",
            materialization.invalid_jobs, materialization.incomplete_jobs
        ),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerYDocOutboxLimitsParams {
    max_pending_bytes: i64,
    max_pending_age_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerYDocOutboxAppendParams {
    binding: dohc_engine_collab::LiveObjectBinding,
    base_update_base64: String,
    append_key: String,
    update_base64: String,
    limits: OwnerYDocOutboxLimitsParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerYDocOutboxIdParams {
    outbox_id: String,
    cursor: Option<dohc_engine_collab::OwnerOutboxReadCursor>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerYDocDeliveryReceiptParams {
    delivery_id: String,
    update_digest: String,
    journal_cursor: i64,
    accepting_host_epoch: i64,
}

fn owner_delivery_receipt(
    receipt: OwnerYDocDeliveryReceiptParams,
) -> Result<dohc_engine_collab::OwnerDeliveryReceipt, WireError> {
    let wire = 1..=dohc_engine_protocol::MAX_WIRE_INTEGER as i64;
    if !wire.contains(&receipt.accepting_host_epoch) || !wire.contains(&receipt.journal_cursor) {
        return Err(WireError::new(
            ErrorCode::InvalidParams,
            "invalid-owner-outbox-receipt",
        ));
    }
    Ok(dohc_engine_collab::OwnerDeliveryReceipt {
        delivery_id: receipt.delivery_id,
        update_digest: receipt.update_digest,
        journal_cursor: receipt.journal_cursor,
        accepting_host_epoch: receipt.accepting_host_epoch,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerYDocOutboxAcknowledgeParams {
    outbox_id: String,
    receipts: Vec<OwnerYDocDeliveryReceiptParams>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerYDocOutboxAcknowledgeTakenParams {
    outbox_id: String,
    receipt: OwnerYDocDeliveryReceiptParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerYDocOutboxQuarantineParams {
    outbox_id: String,
    reason: String,
    #[serde(default)]
    observed_binding: Option<dohc_engine_collab::LiveObjectBinding>,
    /// Present when delivery received a terminal refusal of the head.
    #[serde(default)]
    refusal: Option<dohc_engine_collab::OwnerOutboxRefusal>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OwnerYDocOutboxRetryParams {
    outbox_id: String,
    binding: dohc_engine_collab::LiveObjectBinding,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct YdocOpenParams {
    #[serde(default)]
    allow_lossy_source_sha256: Option<String>,
    version_id: String,
    path: String,
    /// The document this open continues. The open refuses when the path
    /// names another object. With no head, settles may not create a file the
    /// document had.
    #[serde(default)]
    expected_object_id: Option<String>,
    #[serde(default)]
    content_kind: Option<String>,
    #[serde(default)]
    seed_from_artifact: bool,
    /// The largest seed this client reads through `versionedText.readBlob`
    /// when it is past the in-band cap. Without it, such a seed refuses the
    /// open.
    #[serde(default)]
    seed_limit_bytes: Option<usize>,
    #[serde(default)]
    require_exact_seed: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct YdocOpenResult {
    head_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner_draft: Option<OwnerDraftDescriptor>,
    session_id: String,
    object_id: String,
    path: String,
    content_kind: &'static str,
    lineage: &'static str,
    /// The resumed lineage holds updates its workspace file may not: the client
    /// settles it before it reports the document saved.
    unsettled: bool,
    lineage_claim_id: Option<String>,
    /// Whether this device claimed the lineage from its own unclaimed
    /// history. A client that opened the lineage unclaimed keeps its document
    /// under such a claim; any other new claim replaces it.
    lineage_originated_here: bool,
    /// Whether the ENTERED VERSION has a committed snapshot for this path.
    /// "absent" means the daemon bound an empty doc over a path the version
    /// does not contain — legitimate only while the caller is creating the
    /// file. The consumer owns that decision; the contract it applies is
    /// stated on `WorkspaceEngineCapture.openYDocSession`
    /// (apps/desktop/src/workspaces/workspaceEngineCapture.ts).
    head: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    seed_content: Option<String>,
    /// The Yjs client the client must seed `seed_content` under, so every
    /// device seeding the same head originates the same base.
    #[serde(skip_serializing_if = "Option::is_none")]
    seed_client_id: Option<u32>,
    /// Set to 2 when the client must seed in format 2, or, with no head and
    /// no lineage, must start the note it creates in format 2; see
    /// `YdocOpenState::first_state_schema_version`.
    #[serde(skip_serializing_if = "Option::is_none")]
    seed_schema_version: Option<u8>,
    /// Set instead of `seed_content` for a seed past the in-band cap: the
    /// digest the client reads the seed by through `versionedText.readBlob`.
    #[serde(skip_serializing_if = "Option::is_none")]
    seed_blob_sha256: Option<String>,
    /// Where the open kept edits an old-format note's file never received.
    #[serde(skip_serializing_if = "Option::is_none")]
    kept_edits_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    artifact_assets: Option<Vec<ArtifactAssetDescriptorResult>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactAssetDescriptorResult {
    id: String,
    mime_type: String,
    created: u64,
    r#ref: String,
    sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    last_retrieved: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct YdocRecordUpdateParams {
    session_id: String,
    update_base64: String,
    /// The lineage claim the client's document was built on, as the client
    /// last observed it from open, record, or resync. Required: `null`
    /// expects an unclaimed lineage and never matches a claimed one.
    #[serde(deserialize_with = "Option::deserialize")]
    expected_lineage_claim_id: Option<String>,
    #[serde(default)]
    actor_origin_id: Option<String>,
    /// Declared write provenance: actor kind, `onBehalfOf` principal, and
    /// automation-chain depth. Optional; recorded beside the author origin on
    /// the update row and every history row the apply derives.
    #[serde(default)]
    attribution: Option<dohc_engine_domain::ChangeAttribution>,
    /// Only the server delivery path supplies the automation declaration at admission.
    #[serde(default)]
    trusted_automation_draft: bool,
    /// The client declares this update as the SEED: a faithful import of the
    /// `seedContent` the open returned, built before any user input could
    /// reach the session. Only the adapter's seed path sends it; a
    /// crash-replay of prior state must not. The engine accepts it only for
    /// the first update of a lineage-absent session, and records the open
    /// head as the lineage's seed source.
    #[serde(default)]
    seed: bool,
}

impl YdocRecordUpdateParams {
    fn automation_declaration(&self) -> Option<dohc_engine_domain::AutomationDeclaration> {
        self.trusted_automation_draft
            .then(|| {
                dohc_engine_domain::AutomationDeclaration::from_change(
                    self.actor_origin_id.as_deref(),
                    self.attribution.as_ref(),
                )
            })
            .flatten()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct YdocRecordUpdateResult {
    /// Durable per-lineage head sequence (not a session-local counter).
    seq: i64,
    deduped: bool,
    lineage_claim_id: Option<String>,
    lineage_originated_here: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HeldChangeParams {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct YdocSettleParams {
    #[serde(default)]
    allow_lossy_source_sha256: Option<String>,
    session_id: String,
    #[serde(default)]
    summary: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct YdocProjectionProvenance {
    content_kind: &'static str,
    source_state_vector_sha256: String,
    destructive: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct YdocSettleResult {
    moment_id: String,
    path: String,
    /// `null` once the settled content is past the in-band cap. The settle
    /// still committed and the daemon wrote the file — the client reads it
    /// from disk rather than echoing it back over the wire.
    content: Option<String>,
    sha256: String,
    /// `false` when the settle committed but materialization was blocked by
    /// containment: the file on disk is still the old artifact and the write
    /// is pending a retry. Nothing may report the document as saved on this.
    materialized: bool,
    projection: YdocProjectionProvenance,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct YdocCloseParams {
    session_id: String,
    #[serde(default)]
    settle: Option<bool>,
    #[serde(default)]
    summary: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct YdocCloseResult {
    closed: bool,
}

pub(super) type UnfinishedCloses =
    Arc<std::sync::Mutex<std::collections::HashMap<String, UnfinishedClose>>>;

/// A close that ended its session but could not write the note's file.
#[derive(Clone)]
pub(super) struct UnfinishedClose {
    key: DocKey,
    /// The moment whose write the file was owed when the close failed.
    head: Option<String>,
    failure: WireError,
    /// A retry already reported that the write will never land.
    reported: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct YdocEvictParams {
    session_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct YdocEvictResult {
    evicted: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct YdocResyncParams {
    session_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct YdocResyncResult {
    head_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    owner_draft: Option<OwnerDraftDescriptor>,
    lineage_claim_id: Option<String>,
    lineage_originated_here: bool,
    recovered_paths: Vec<String>,
    artifact_assets: Vec<ArtifactAssetDescriptorResult>,
}

fn validate_owner_outbox_wire_binding(
    binding: &dohc_engine_collab::LiveObjectBinding,
) -> Result<(), WireError> {
    if binding.restore_fence_generation < 0
        || binding.restore_fence_generation > dohc_engine_protocol::MAX_WIRE_INTEGER as i64
    {
        return Err(WireError::new(
            ErrorCode::InvalidParams,
            "invalid-owner-outbox-binding",
        ));
    }
    Ok(())
}

fn validate_owner_outbox_limit(value: i64) -> Result<(), WireError> {
    if value <= 0 || value > dohc_engine_protocol::MAX_WIRE_INTEGER as i64 {
        return Err(WireError::new(
            ErrorCode::InvalidParams,
            "invalid-owner-outbox-limit",
        ));
    }
    Ok(())
}

fn decode_owner_outbox_base64(value: &str) -> Result<Vec<u8>, WireError> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(value)
        .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid-owner-outbox-base64"))?;
    if base64::engine::general_purpose::STANDARD.encode(&bytes) != value {
        return Err(WireError::new(
            ErrorCode::InvalidParams,
            "invalid-owner-outbox-base64",
        ));
    }
    Ok(bytes)
}

fn restore_fenced_page(
    rows: Vec<dohc_engine_collab::owner_outbox::OwnerOutboxRestoreFenced>,
    limit: usize,
    max_frame_bytes: usize,
) -> Result<Value, WireError> {
    let corrupt = |_| WireError::new(ErrorCode::Internal, "owner-outbox-state-corrupt");
    let too_large = || {
        WireError::new(
            ErrorCode::LimitExceeded,
            "owner-outbox-page-exceeds-wire-limit",
        )
    };
    let mut bytes = 256usize;
    let fetched = rows.len();
    let mut queues = Vec::new();
    let mut next = None;
    let mut truncated = false;
    for row in rows {
        let row_bytes = serde_json::to_vec(&row).map_err(corrupt)?.len();
        let cursor_bytes = serde_json::to_vec(&row.outbox_id).map_err(corrupt)?.len();
        if bytes.saturating_add(row_bytes).saturating_add(cursor_bytes) > max_frame_bytes {
            truncated = true;
            break;
        }
        bytes += row_bytes + 1;
        next = Some(row.outbox_id.clone());
        queues.push(row);
    }
    if truncated && queues.is_empty() {
        return Err(too_large());
    }
    if !truncated && fetched < limit {
        next = None;
    }
    Ok(json!({"queues": queues, "next": next}))
}

fn parse_ydoc_content_kind(raw: &str) -> Result<ContentKind, WireError> {
    match raw {
        "plaintext" => Ok(ContentKind::Plaintext),
        "richdoc" => Ok(ContentKind::Richdoc),
        "scene" => Ok(ContentKind::Scene),
        _ => Err(WireError::new(
            ErrorCode::InvalidParams,
            "unknown Y.Doc content kind",
        )),
    }
}

fn ydoc_content_kind_name(kind: ContentKind) -> &'static str {
    match kind {
        ContentKind::Plaintext => "plaintext",
        ContentKind::Richdoc => "richdoc",
        ContentKind::Scene => "scene",
    }
}

fn validate_ydoc_path(path: &str) -> Result<(), WireError> {
    match dohc_engine_files::classify_engine_file_path_normalized(path) {
        (dohc_engine_files::PathClassification::Tracked, Some(normalized))
            if normalized == path =>
        {
            Ok(())
        }
        _ => Err(WireError::new(
            ErrorCode::InvalidParams,
            "invalid Y.Doc path",
        )),
    }
}

impl EngineService {
    /// The daemon's reconstruction permit. A rebuild takes it before its
    /// writer command and moves it into a task that ends with that command,
    /// so a caller that stops waiting never frees it early.
    pub(super) async fn reconstruction_permit(&self) -> tokio::sync::OwnedSemaphorePermit {
        #[cfg(test)]
        if self.reconstructions.available_permits() == 0 {
            self.reconstruction_waits.notify_one();
        }
        Arc::clone(&self.reconstructions)
            .acquire_owned()
            .await
            .expect("the reconstruction permit is never closed")
    }

    async fn ydoc_editor_draft(
        &self,
        open: &Arc<OpenWorkspace>,
        key: &DocKey,
        cancellation: &OperationCancellation,
        room: &OperationCancellation,
    ) -> Result<EditorDraftRead, WireError> {
        let descriptor = open
            .actor
            .owner_ydoc_draft_for_key(key.clone(), cancellation.token())
            .await
            .map_err(map_runtime)?
            .map_err(map_owner_outbox)?;
        let Some(descriptor) = descriptor else {
            return Ok((None, None));
        };
        let reservation = self.reserve_owner_delivery(room).await?;
        let draft = open
            .actor
            .owner_ydoc_open_draft(
                descriptor.binding,
                descriptor.revision,
                cancellation.token(),
                Arc::clone(&reservation),
            )
            .await
            .map_err(map_runtime)?
            .map_err(map_owner_outbox)?;
        Ok((Some(draft), Some(reservation)))
    }

    /// Keep scene-open exclusion owned by the detached completion: a queued
    /// actor command still runs after its caller is dropped. The request
    /// waits for it, since materialization ignores cancellation once queued.
    async fn complete_scene_seed_materialization(
        materialization: impl std::future::Future<
            Output = Result<YdocSeedMaterialization, RuntimeError>,
        > + Send
        + 'static,
        serial: tokio::sync::OwnedMutexGuard<()>,
        lease: Lease,
    ) -> Result<
        (
            YdocSeedMaterialization,
            tokio::sync::OwnedMutexGuard<()>,
            Lease,
        ),
        WireError,
    > {
        let (materialization, serial, lease) = tokio::spawn(async move {
            let materialization = materialization.await;
            (materialization, serial, lease)
        })
        .await
        .map_err(|_| {
            WireError::new(
                ErrorCode::Internal,
                "ydoc scene asset materialization task failed",
            )
        })?;
        Ok((materialization.map_err(map_runtime)?, serial, lease))
    }

    pub(super) async fn owner_ydoc_stop(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
        action: &str,
    ) -> Result<Value, WireError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Params {
            path: Option<String>,
            binding: Option<dohc_engine_collab::LiveObjectBinding>,
            document: Option<dohc_engine_collab::owner_outbox::release::OwnerStopDocument>,
            accepted_cursor: Option<i64>,
            kept_snapshot: Option<String>,
            person_id: Option<String>,
        }
        if matches!(action, "pause" | "copyWritten") {
            let handle = handle.ok_or_else(workspace_unavailable)?;
            return self.owner_ydoc_pause(ctx, handle, params, action).await;
        }
        let params: Params = parse(params)?;
        // A release names its relay cut, a Try again only its kept edits.
        if (action == "release") != params.binding.is_some()
            || (action == "release") != params.person_id.is_some()
            || params
                .person_id
                .as_deref()
                .is_some_and(|person| dohc_engine_collab::validate_actor_origin_id(person).is_err())
            || (action == "release")
                != (params.accepted_cursor.is_some() || params.kept_snapshot.is_some())
            || params.kept_snapshot.as_deref().is_some_and(|digest| {
                digest.len() != 64
                    || !digest
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            })
            || params
                .accepted_cursor
                .is_some_and(|cursor| !(0..=9_007_199_254_740_991).contains(&cursor))
            || (matches!(action, "request" | "requestRetired" | "clear" | "retired"))
                != (params.path.is_some() || params.document.is_some())
            || (params.path.is_some() && params.document.is_some())
        {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "invalid-owner-stop-input",
            ));
        }
        let handle = handle.ok_or_else(workspace_unavailable)?;
        let open = self.open(Some(&handle))?;
        if let Some(b) = &params.binding {
            validate_owner_outbox_wire_binding(b)?;
            if b.workspace_id != open.workspace_id {
                return Err(workspace_unavailable());
            }
        }
        if let Some(path) = &params.path {
            dohc_engine_domain::validate_plaintext_storable_path(path)
                .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid-owner-stop-path"))?;
        }
        let cancellation = OperationCancellation::new(ctx);
        let _serial = self
            .mutation_session_guard(&open, &cancellation, "owner Stop (queued)")
            .await?;
        let rows = open
            .actor
            .owner_ydoc_stop(
                open.workspace_id.clone(),
                params.path,
                params.binding,
                params.document,
                params.accepted_cursor,
                params.kept_snapshot,
                params.person_id,
                action.into(),
                now_ms()?,
                Arc::new(NoFaults),
                cancellation.token(),
            )
            .await
            .map_err(map_runtime)?
            .map_err(map_owner_outbox)?;
        // A released row says whether its settlement wrote the file, so the
        // desktop claims recovered edits only when they reached it.
        let mut materialized = vec![false; rows.len()];
        let mut settlement_reasons = vec![None; rows.len()];
        if action == "release" {
            for (index, row) in rows.iter().enumerate() {
                if row.state != "released" {
                    continue;
                }
                for facts in &row.record_facts {
                    emit_record_events(&self.events, &open.workspace_id, facts);
                }
                let (wrote, reason) = self
                    .settle_owner_release(&open, &handle, row, &cancellation)
                    .await?;
                materialized[index] = wrote;
                settlement_reasons[index] = reason;
            }
        }
        let mut stops = json!(rows);
        if action == "release"
            && let Some(values) = stops.as_array_mut()
        {
            for ((value, materialized), reason) in
                values.iter_mut().zip(materialized).zip(settlement_reasons)
            {
                value["materialized"] = json!(materialized);
                if let Some(reason) = reason {
                    value["settlementReason"] = json!(reason);
                }
            }
        }
        Ok(json!({"stops":stops}))
    }

    /// Settle a released note from its accepted state, as a release does:
    /// every session drops its owner draft and resyncs, and the file is
    /// written. Says whether the file was written, or why not.
    async fn settle_owner_release(
        &self,
        open: &OpenWorkspace,
        handle: &WorkspaceHandle,
        row: &dohc_engine_collab::owner_outbox::release::OwnerLiveStop,
        cancellation: &OperationCancellation,
    ) -> Result<(bool, Option<&'static str>), WireError> {
        let Some(b) = &row.binding else {
            return Ok((false, None));
        };
        for session in crate::lock(&self.sessions).values_mut() {
            if session.workspace == *handle
                && session.key.object_id == b.object_id
                && session.key.version_id == b.main_version_id
            {
                session.owner_draft = None;
            }
        }
        self.notify_owner_sessions(handle, b);
        let key =
            dohc_engine_collab::DocKey::new(&b.workspace_id, &b.main_version_id, &b.object_id)
                .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid-owner-stop-key"))?;
        let state = open
            .actor
            .ydoc_open_state(
                open.workspace_id.clone(),
                now_ms()?,
                false,
                Some(key.clone()),
                b.main_version_id.clone(),
                row.document.current_path.clone(),
                Some(ContentKind::Richdoc),
                cancellation.token(),
            )
            .await
            .map_err(map_runtime)?;
        let settled = open
            .actor
            .ydoc_settle(
                open.root.clone(),
                key,
                row.document.current_path.clone(),
                ContentKind::Richdoc,
                Some(b.lineage_claim_id.clone()),
                state.head_blob_sha256,
                "owner-live-stop".into(),
                Arc::new(self.self_writes.scoped(&open.root)),
                now_ms()?,
                Arc::new(NoFaults),
                cancellation.token(),
                None,
                None,
            )
            .await;
        let settled = match settled {
            Ok(outcome) => outcome.settled(),
            Err(RuntimeError::MarkdownWriteHeld { .. }) => {
                return Ok((false, Some("markdown-write-held")));
            }
            Err(error) => return Err(map_runtime(error)),
        };
        if settled
            .as_ref()
            .is_some_and(|s| s.collection_reconcile_required)
        {
            open.request_collection_reconcile();
        }
        Ok((settled.is_some_and(|s| s.materialized), None))
    }

    /// The pause road's engine half. `pause` keeps what the owner's screen
    /// showed as the copy's blob and releases the note at A in one
    /// transaction, then settles it. `copyWritten` records the file on disk.
    async fn owner_ydoc_pause(
        &self,
        ctx: &RequestContext,
        handle: WorkspaceHandle,
        params: Value,
        action: &str,
    ) -> Result<Value, WireError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Params {
            binding: Option<dohc_engine_collab::LiveObjectBinding>,
            main_version_id: Option<String>,
            object_id: Option<String>,
            applied_cursor: Option<i64>,
            row_cursor: Option<i64>,
            copy_path: String,
            kept_snapshot: Option<String>,
            room_copy_base64: Option<String>,
        }
        let params: Params = parse(params)?;
        let invalid = || WireError::new(ErrorCode::InvalidParams, "invalid-owner-pause-input");
        let pause = action == "pause";
        let cursor = |c: Option<i64>| c.is_some_and(|c| (0..=9_007_199_254_740_991).contains(&c));
        let pause_shape = params.binding.is_some()
            && cursor(params.applied_cursor)
            && cursor(params.row_cursor)
            && params.main_version_id.is_none()
            && params.object_id.is_none();
        let written_shape = params.binding.is_none()
            && params.applied_cursor.is_none()
            && params.row_cursor.is_none()
            && params.kept_snapshot.is_none()
            && params.room_copy_base64.is_none()
            && params.main_version_id.is_some()
            && params.object_id.is_some();
        if !(if pause { pause_shape } else { written_shape })
            || params.kept_snapshot.as_deref().is_some_and(|digest| {
                digest.len() != 64
                    || !digest
                        .bytes()
                        .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
            })
        {
            return Err(invalid());
        }
        dohc_engine_domain::validate_plaintext_storable_path(&params.copy_path)
            .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid-owner-stop-path"))?;
        let open = self.open(Some(&handle))?;
        let cancellation = OperationCancellation::new(ctx);
        let _serial = self
            .mutation_session_guard(&open, &cancellation, "owner pause (queued)")
            .await?;
        let stop = if let Some(binding) = params.binding {
            validate_owner_outbox_wire_binding(&binding)?;
            if binding.workspace_id != open.workspace_id {
                return Err(workspace_unavailable());
            }
            open.actor
                .owner_ydoc_pause(
                    dohc_engine_collab::owner_outbox::release::OwnerPauseInput {
                        binding,
                        applied_cursor: params.applied_cursor.ok_or_else(invalid)?,
                        row_cursor: params.row_cursor.ok_or_else(invalid)?,
                        copy_path: params.copy_path,
                        kept_snapshot: params.kept_snapshot,
                        room_copy: params
                            .room_copy_base64
                            .as_deref()
                            .map(decode_owner_outbox_base64)
                            .transpose()?,
                        now_ms: now_ms()?,
                    },
                    Arc::new(NoFaults),
                    cancellation.token(),
                )
                .await
                .map_err(map_runtime)?
                .map_err(map_owner_outbox)?
        } else {
            let key = DocKey::new(
                &open.workspace_id,
                params.main_version_id.as_deref().ok_or_else(invalid)?,
                params.object_id.as_deref().ok_or_else(invalid)?,
            )
            .map_err(|_| invalid())?;
            open.actor
                .owner_ydoc_copy_written(
                    key,
                    params.copy_path,
                    now_ms()?,
                    Arc::new(NoFaults),
                    cancellation.token(),
                )
                .await
                .map_err(map_runtime)?
                .map_err(map_owner_outbox)?
        };
        let mut value = json!(stop);
        if pause {
            let (wrote, reason) = self
                .settle_owner_release(&open, &handle, &stop, &cancellation)
                .await?;
            value["materialized"] = json!(wrote);
            if let Some(reason) = reason {
                value["settlementReason"] = json!(reason);
            }
        }
        Ok(json!({ "stops": [value] }))
    }

    pub(super) async fn owner_ydoc_outbox_append(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: OwnerYDocOutboxAppendParams = parse(params)?;
        validate_owner_outbox_wire_binding(&params.binding)?;
        validate_owner_outbox_limit(params.limits.max_pending_bytes)?;
        validate_owner_outbox_limit(params.limits.max_pending_age_ms)?;
        let handle = handle.ok_or_else(workspace_unavailable)?;
        let open = self.open(Some(&handle))?;
        #[cfg(test)]
        if let Some((reached, release, armed)) = &self.owner_outbox_append_probe
            && armed.swap(false, std::sync::atomic::Ordering::AcqRel)
        {
            reached.notify_one();
            release.notified().await;
        }
        let base_update = decode_owner_outbox_base64(&params.base_update_base64)?;
        let update = decode_owner_outbox_base64(&params.update_base64)?;
        let cancellation = OperationCancellation::new(ctx);
        let _serial = self
            .mutation_session_guard(&open, &cancellation, "ydoc.ownerOutbox.append (queued)")
            .await?;
        let open = self.open(Some(&handle))?;
        let result = open
            .actor
            .owner_ydoc_outbox_append(
                open.workspace_id.clone(),
                dohc_engine_collab::OwnerOutboxAppendInput {
                    binding: params.binding,
                    base_update,
                    append_key: params.append_key,
                    update,
                    limits: dohc_engine_collab::OwnerOutboxLimits {
                        max_pending_bytes: params.limits.max_pending_bytes,
                        max_pending_age_ms: params.limits.max_pending_age_ms,
                    },
                    created_at_ms: now_ms()?,
                },
                cancellation.token(),
            )
            .await
            .map_err(|error| match error {
                RuntimeError::Cancelled => cancellation.interruption("ydoc.ownerOutbox.append"),
                error => map_runtime(error),
            })?
            .map_err(map_owner_outbox)?;
        Ok(json!({
            "outboxId": result.outbox_id,
            "sequence": result.sequence,
            "deliveryId": result.delivery_id,
            "updateDigest": result.update_digest,
            "pendingBytes": result.pending_bytes,
            "oldestEntryAtMs": result.oldest_entry_at_ms,
            "state": result.state.as_str(),
        }))
    }

    pub(super) async fn owner_ydoc_outbox_list_restore_fenced(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Params {
            after: Option<String>,
            limit: usize,
        }
        let params: Params = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let rows = open
            .actor
            .owner_ydoc_list_restore_fenced(
                open.workspace_id.clone(),
                params.after,
                params.limit,
                cancellation.token(),
            )
            .await
            .map_err(map_runtime)?
            .map_err(map_owner_outbox)?;
        restore_fenced_page(rows, params.limit, ctx.max_frame_bytes as usize)
    }

    pub(super) async fn owner_ydoc_outbox_read_pending(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
        request_id: u64,
    ) -> Result<Value, WireError> {
        let params: OwnerYDocOutboxIdParams = parse(params)?;
        // Base64 consumes four bytes per three input bytes. The existing
        // collection cap reserves envelope space; the final check below uses
        // the actual response envelope and this request's negotiated limit.
        let max_bytes = collection_in_band_cap(ctx) / 4 * 3;
        if max_bytes == 0 {
            return Err(WireError::new(
                ErrorCode::LimitExceeded,
                "owner-outbox-page-exceeds-wire-limit",
            ));
        }
        // An earlier store open for recovery has no workspace actor; its handle
        // names the store, prepared once, and its identity. Until it is
        // prepared, a read answers `preparing`. The read's lease moves into
        // the worker, so the store stays open for recovery until the worker
        // ends, even once this request is cancelled. An earlier store is never
        // written, so its pages are read as they are, and a frozen queue whose
        // recovery checkpoint was never built at its final cursor refuses the
        // copy instead of answering a change forever.
        enum Source {
            Recovery(crate::rpc::configured_live_host::RecoveryRead),
            Current(Arc<OpenWorkspace>),
        }
        use crate::rpc::configured_live_host::RecoveryPage;
        let source = match self.recovery_read(handle.as_ref()).transpose()? {
            Some(RecoveryPage::Preparing) => return Ok(json!({ "kind": "preparing" })),
            Some(RecoveryPage::Read(read)) => Source::Recovery(read),
            None => Source::Current(self.open(handle.as_ref())?),
        };
        let cancellation = OperationCancellation::new(ctx);
        let token = cancellation.token();
        let read_page = move |open: Arc<OpenWorkspace>, cursor: Option<_>, outbox_id: String| async move {
            tokio::task::spawn_blocking(move || {
                let store = open.actor.open_reader()?;
                dohc_engine_collab::read_pending_owner_outbox_page(
                    &store,
                    &open.workspace_id,
                    &outbox_id,
                    cursor,
                    max_bytes,
                )
            })
            .await
            .map_err(|_| WireError::new(ErrorCode::Internal, "owner-outbox-worker-failed"))
        };
        let read = async move {
            let open = match source {
                Source::Current(open) => open,
                Source::Recovery(read) => {
                    let (outbox_id, cursor) = (params.outbox_id, params.cursor);
                    return tokio::task::spawn_blocking(move || {
                        let page = dohc_engine_collab::read_pending_hosted_owner_outbox_page(
                            crate::lock(&read.store).store(),
                            &read.workspace_id,
                            &read.identity,
                            &outbox_id,
                            cursor,
                            max_bytes,
                        );
                        // Its store goes before its lease.
                        drop(read);
                        page
                    })
                    .await
                    .map_err(|_| WireError::new(ErrorCode::Internal, "owner-outbox-worker-failed"))?
                    .map_err(|error| match error {
                        dohc_engine_collab::OwnerOutboxError::RecoveryCheckpointOutdated => {
                            WireError::new(
                                ErrorCode::InvalidParams,
                                "owner-outbox-recovery-checkpoint-unavailable",
                            )
                        }
                        error => map_owner_outbox(error),
                    });
                }
            };
            let first = read_page(
                open.clone(),
                params.cursor.clone(),
                params.outbox_id.clone(),
            )
            .await?;
            if !matches!(
                first,
                Err(dohc_engine_collab::OwnerOutboxError::RecoveryCheckpointOutdated)
            ) {
                return first.map_err(map_owner_outbox);
            }
            // A frozen lineage's recovery checkpoint is built on the writer, once per applied cursor.
            let permit = self.reconstruction_permit().await;
            let (actor, workspace_id, outbox_id) = (
                open.actor.clone(),
                open.workspace_id.clone(),
                params.outbox_id.clone(),
            );
            tokio::spawn(async move {
                let _permit = permit;
                actor
                    .owner_ydoc_outbox_prepare_recovery_checkpoint(workspace_id, outbox_id, token)
                    .await
            })
            .await
            .map_err(|_| WireError::new(ErrorCode::Internal, "owner-outbox-worker-failed"))?
            .map_err(map_runtime)?
            .map_err(map_owner_outbox)?;
            match read_page(open, params.cursor, params.outbox_id).await? {
                // Another acceptance moved the cursor meanwhile; the reader starts over.
                Err(dohc_engine_collab::OwnerOutboxError::RecoveryCheckpointOutdated) => {
                    Ok(dohc_engine_collab::OwnerOutboxPageResult::ReadChanged)
                }
                page => page.map_err(map_owner_outbox),
            }
        };
        let pending = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("ydoc.ownerOutbox.readPending"));
            }
            result = read => result?,
        };
        let result = match pending {
            dohc_engine_collab::OwnerOutboxPageResult::ReadChanged => {
                json!({ "kind": "readChanged" })
            }
            dohc_engine_collab::OwnerOutboxPageResult::Page(page) => json!({
                "kind": "page",
                "snapshot": page.cursor.snapshot,
                "part": page.cursor.part,
                "sequence": page.cursor.sequence,
                "offset": page.cursor.offset,
                "totalBytes": page.total_bytes,
                "digest": page.digest,
                "bytesBase64": base64::engine::general_purpose::STANDARD.encode(page.bytes),
                "nextCursor": page.next_cursor,
            }),
        };
        let envelope = dohc_engine_protocol::wire::Envelope::Response(Response {
            id: request_id,
            result,
        });
        if serde_json::to_vec(&envelope)
            .map_err(|_| WireError::new(ErrorCode::Internal, "owner-outbox-state-corrupt"))?
            .len()
            > ctx.max_frame_bytes as usize
        {
            return Err(WireError::new(
                ErrorCode::LimitExceeded,
                "owner-outbox-page-exceeds-wire-limit",
            ));
        }
        let dohc_engine_protocol::wire::Envelope::Response(response) = envelope else {
            unreachable!()
        };
        Ok(response.result)
    }

    pub(super) async fn owner_ydoc_outbox_acknowledge(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: OwnerYDocOutboxAcknowledgeParams = parse(params)?;
        let receipts = params
            .receipts
            .into_iter()
            .map(owner_delivery_receipt)
            .collect::<Result<Vec<_>, _>>()?;
        let handle = handle.ok_or_else(workspace_unavailable)?;
        let open = self.open(Some(&handle))?;
        let cancellation = OperationCancellation::new(ctx);
        let _serial = self
            .mutation_session_guard(
                &open,
                &cancellation,
                "ydoc.ownerOutbox.acknowledge (queued)",
            )
            .await?;
        let open = self.open(Some(&handle))?;
        let result = open
            .actor
            .owner_ydoc_outbox_acknowledge(
                open.workspace_id.clone(),
                params.outbox_id,
                receipts,
                cancellation.token(),
            )
            .await
            .map_err(|error| match error {
                RuntimeError::Cancelled => {
                    cancellation.interruption("ydoc.ownerOutbox.acknowledge")
                }
                error => map_runtime(error),
            })?
            .map_err(map_owner_outbox)?;
        Ok(json!({
            "acknowledged": result.acknowledged,
            "pendingBytes": result.pending_bytes,
            "oldestEntryAtMs": result.oldest_entry_at_ms,
        }))
    }

    /// The relay took the queue's first delivery: a live room wrote it down
    /// unsaved, or the journal committed it before its frame arrived.
    pub(super) async fn owner_ydoc_outbox_acknowledge_taken(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: OwnerYDocOutboxAcknowledgeTakenParams = parse(params)?;
        let receipt = owner_delivery_receipt(params.receipt)?;
        let handle = handle.ok_or_else(workspace_unavailable)?;
        // Nothing in the engine proves the relay took it, so only the
        // connection that delivers the owner's edits may say so.
        let connection = ctx.connection.as_ref().ok_or_else(workspace_unavailable)?;
        self.owner_delivery_connection(connection, Some(&handle))?;
        let open = self.open(Some(&handle))?;
        let cancellation = OperationCancellation::new(ctx);
        let _serial = self
            .mutation_session_guard(
                &open,
                &cancellation,
                "ydoc.ownerOutbox.acknowledgeTaken (queued)",
            )
            .await?;
        let open = self.open(Some(&handle))?;
        let result = open
            .actor
            .owner_ydoc_outbox_acknowledge_taken(
                open.workspace_id.clone(),
                params.outbox_id,
                receipt,
                cancellation.token(),
            )
            .await
            .map_err(|error| match error {
                RuntimeError::Cancelled => {
                    cancellation.interruption("ydoc.ownerOutbox.acknowledgeTaken")
                }
                error => map_runtime(error),
            })?
            .map_err(map_owner_outbox)?;
        Ok(json!({
            "acknowledged": result.acknowledged,
            "pendingBytes": result.pending_bytes,
            "oldestEntryAtMs": result.oldest_entry_at_ms,
        }))
    }

    pub(super) async fn owner_ydoc_outbox_quarantine(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: OwnerYDocOutboxQuarantineParams = parse(params)?;
        if let Some(binding) = &params.observed_binding {
            validate_owner_outbox_wire_binding(binding)?;
        }
        let handle = handle.ok_or_else(workspace_unavailable)?;
        let open = self.open(Some(&handle))?;
        let cancellation = OperationCancellation::new(ctx);
        let _serial = self
            .mutation_session_guard(&open, &cancellation, "ydoc.ownerOutbox.quarantine (queued)")
            .await?;
        let open = self.open(Some(&handle))?;
        let input = dohc_engine_collab::OwnerOutboxQuarantineInput {
            outbox_id: params.outbox_id,
            reason: params.reason,
            observed_binding: params.observed_binding,
        };
        let workspace_id = open.workspace_id.clone();
        let outcome = match params.refusal {
            Some(refusal) => {
                open.actor
                    .owner_ydoc_outbox_record_refusal(
                        workspace_id,
                        input,
                        refusal,
                        now_ms()?,
                        cancellation.token(),
                    )
                    .await
            }
            None => {
                open.actor
                    .owner_ydoc_outbox_quarantine(
                        workspace_id,
                        input,
                        now_ms()?,
                        cancellation.token(),
                    )
                    .await
            }
        };
        outcome
            .map_err(|error| match error {
                RuntimeError::Cancelled => cancellation.interruption("ydoc.ownerOutbox.quarantine"),
                error => map_runtime(error),
            })?
            .map_err(map_owner_outbox)?;
        Ok(json!({ "quarantined": true }))
    }

    /// The owner's Try again for one quarantined outbox. The workspace handle
    /// is the caller's authority; the engine checks the binding generation.
    pub(super) async fn owner_ydoc_outbox_retry(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: OwnerYDocOutboxRetryParams = parse(params)?;
        validate_owner_outbox_wire_binding(&params.binding)?;
        let handle = handle.ok_or_else(workspace_unavailable)?;
        let open = self.open(Some(&handle))?;
        let cancellation = OperationCancellation::new(ctx);
        let _serial = self
            .mutation_session_guard(&open, &cancellation, "ydoc.ownerOutbox.retry (queued)")
            .await?;
        let open = self.open(Some(&handle))?;
        let delivery_id = open
            .actor
            .owner_ydoc_outbox_retry(
                open.workspace_id.clone(),
                dohc_engine_collab::OwnerOutboxRetryInput {
                    outbox_id: params.outbox_id,
                    binding: params.binding,
                },
                cancellation.token(),
            )
            .await
            .map_err(|error| match error {
                RuntimeError::Cancelled => cancellation.interruption("ydoc.ownerOutbox.retry"),
                error => map_runtime(error),
            })?
            .map_err(map_owner_outbox)?;
        Ok(json!({ "retryDeliveryId": delivery_id }))
    }

    pub(super) fn configured_seed_request(&self, request: &dohc_engine_protocol::Request) -> bool {
        let params = &request.params;
        if request.method == "ydoc.open" {
            return params["requireExactSeed"] == true
                && params["contentKind"] == "richdoc"
                && params["versionId"] == "main"
                && params["expectedObjectId"].is_string()
                && params["allowLossySourceSha256"].is_null()
                && params["seedFromArtifact"] != true;
        }
        if !matches!(
            request.method.as_str(),
            "versionedText.readBlob" | "ydoc.recordUpdate" | "ydoc.close" | "ydoc.evict"
        ) {
            return false;
        }
        let sessions = lock(&self.sessions);
        sessions.iter().any(|(id, session)| {
            Some(&session.workspace) == request.workspace.as_ref()
                && session.owner_seed_source.as_ref().is_some_and(|source| {
                    source.require_exact
                        && match request.method.as_str() {
                            "versionedText.readBlob" => params["sha256"] == source.blob_sha256,
                            "ydoc.recordUpdate" => {
                                params["sessionId"] == *id && params["seed"] == true
                            }
                            "ydoc.close" => params["sessionId"] == *id && params["settle"] == false,
                            "ydoc.evict" => params["sessionId"] == *id,
                            _ => false,
                        }
                })
        })
    }

    pub(super) async fn ydoc_open(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
        request_id: u64,
    ) -> Result<(Value, BlobEgress), WireError> {
        let params: YdocOpenParams = parse(params)?;
        validate_conversion_source(params.allow_lossy_source_sha256.as_deref())?;
        validate_ydoc_path(&params.path)?;
        let handle = handle.ok_or_else(workspace_unavailable)?;
        let open = self.open(Some(&handle))?;
        let requested_kind = params
            .content_kind
            .as_deref()
            .map(parse_ydoc_content_kind)
            .transpose()?;
        if params.require_exact_seed && requested_kind != Some(ContentKind::Richdoc) {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "requireExactSeed requires contentKind richdoc",
            ));
        }
        if params.seed_from_artifact && requested_kind != Some(ContentKind::Scene) {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "seedFromArtifact requires contentKind scene",
            ));
        }
        let cancellation = OperationCancellation::new(ctx);
        let serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("ydoc.open (queued)"));
            }
            serial = Arc::clone(&open.session_ops).lock_owned() => serial,
        };
        // The first read only derives the key (head resolution can't happen
        // without it). The lease is then taken on that key and the state is
        // RE-READ under it, so the second read is authoritative for the
        // acquired session.
        let probe = open
            .actor
            .ydoc_open_state(
                open.workspace_id.clone(),
                now_ms()?,
                false,
                None,
                params.version_id.clone(),
                params.path.clone(),
                requested_kind,
                cancellation.token(),
            )
            .await
            .map_err(map_ydoc_open_runtime)?;
        if params
            .expected_object_id
            .as_deref()
            .is_some_and(|expected| expected != probe.key.object_id.as_str())
        {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "ydoc-object-changed",
            ));
        }
        let capture_phase = lock(&open.capture)
            .as_ref()
            .map(|driver| driver.status_snapshot().phase)
            .unwrap_or(capture_driver::CapturePhase::Ready);
        if probe.head_blob_sha256.is_none() && capture_phase != capture_driver::CapturePhase::Ready
        {
            let artifact_path = open.root.join(&params.path);
            let artifact_probe = tokio::task::spawn_blocking(move || {
                matches!(
                    std::fs::symlink_metadata(artifact_path),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound
                )
            });
            let artifact_is_proven_absent = tokio::select! {
                biased;
                () = cancellation.token.cancelled() => {
                    return Err(cancellation.interruption("ydoc.open (artifact probe)"));
                }
                probed = artifact_probe => {
                    probed.map_err(|_| WireError::new(ErrorCode::Internal, "state-corrupt"))?
                }
            };
            if !artifact_is_proven_absent {
                // The initial scan has seen this artifact but has not installed
                // its head yet. Refuse before lease acquisition; otherwise a new
                // absent-lineage session can block capture and turn disk bytes
                // into a misleading uncaptured-artifact failure.
                if !initial_capture_phase_requires_fence(capture_phase) {
                    // Degraded: nothing will wake a caller that waits.
                    return Err(initial_capture_degraded());
                }
                // A running import captures the path next, and its progress
                // wake tells the caller to open again.
                if let Some(driver) = lock(&open.capture).as_ref() {
                    driver.request_import_priority(&params.path);
                }
                return Err(initial_capture_updating());
            }
        }
        let lease =
            self.leases
                .scoped(&open.root)
                .acquire(&probe.key)
                .map_err(|error| match error {
                    CollabError::LeaseHeld => {
                        WireError::new(ErrorCode::InvalidParams, "ydoc-session-busy")
                    }
                    other => map_runtime(RuntimeError::Collab(other)),
                })?;
        if params.require_exact_seed && self.configured_live_host.get().is_some() {
            let held = open.actor.location();
            let key = probe.key.clone();
            let path = params.path.clone();
            let ready = tokio::task::spawn_blocking(move || {
                held.open_reader()
                    .map_err(|_| workspace_unavailable())?
                    .read_with(|conn| dohc_engine_sync::ready_seed_target(conn, &key, &path))
                    .map_err(|_| workspace_unavailable())
            })
            .await
            .map_err(|_| workspace_unavailable())??;
            self.configured_ordinary_workspace(ctx, &handle)?;
            if !ready {
                return Err(WireError::new(
                    ErrorCode::Conflict,
                    "hosted-document-unready",
                ));
            }
        }
        let mut state = open
            .actor
            .ydoc_open_state_with_artifact_seed(
                open.workspace_id.clone(),
                now_ms()?,
                true,
                Some(probe.key.clone()),
                params.version_id,
                params.path.clone(),
                requested_kind,
                params.seed_from_artifact,
                cancellation.token(),
            )
            .await
            .map_err(|error| {
                if let RuntimeError::YdocOpenConflict { record_facts } = &error {
                    for facts in record_facts {
                        emit_record_events(&self.events, &open.workspace_id, facts);
                    }
                }
                map_ydoc_open_runtime(error)
            })?;
        if state.key != probe.key {
            // The path's owner changed between the probe and the lease: the
            // held lease guards the wrong key. Refuse; the client retries.
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "ydoc-session-busy",
            ));
        }
        if params.require_exact_seed
            && (state.lineage_existing || state.owner_seed_source.is_none())
        {
            return Err(map_runtime(RuntimeError::Collab(
                CollabError::SeedSourceChanged,
            )));
        }
        // Post-commit: the open's drain committed these history rows, and no
        // other path fires a parked update's events. Never claims —
        // drained updates are synced, and only the origin device claims its
        // automation triggers (ADR 0008).
        for facts in &state.record_facts {
            emit_record_events(&self.events, &open.workspace_id, facts);
        }
        // With no head, the session expects an empty file when it finds New
        // File's empty file, or when it continues a document whose file has
        // existed. Its settles may then replace the file but not create it, so
        // a file deleted outside dohc stays deleted. An open continues the
        // document when it names the object, as the desktop's replacement
        // after a restart does, or resumes the document's Y.Doc state. Any
        // other open may start a new document at a path whose file was
        // deleted: it expects nothing, so its first settle creates the file.
        let open_head_sha = match state.head_blob_sha256.clone() {
            Some(head) => Some(head),
            None => {
                let root = open.root.clone();
                let path = params.path.clone();
                // Whether the file is there, whether it is empty, and whether
                // it is there under exactly this path. A case-insensitive
                // volume also finds it under another spelling, which names
                // another document.
                let file = tokio::task::spawn_blocking(move || {
                    let metadata = std::fs::symlink_metadata(root.join(&path))
                        .ok()
                        .filter(|metadata| metadata.file_type().is_file())?;
                    Some((metadata.len() == 0, names_exactly(&root, &path)))
                })
                .await
                .map_err(|_| WireError::new(ErrorCode::Internal, "state-corrupt"))?;
                let empty = file.is_some_and(|(empty, _)| empty);
                let seen = file.is_some_and(|(_, exact)| exact);
                let continues = params.expected_object_id.is_some() || state.lineage_existing;
                // A known limit: with no head, the object comes from the path,
                // so an earlier file at this path counts for a new document
                // there. Journaled and reopened before its first save, that
                // document is refused like a deleted file, and Save it again
                // writes it.
                let existed = (seen || continues)
                    && open
                        .actor
                        .ydoc_file_has_existed(state.key.clone(), seen)
                        .await
                        .map_err(map_runtime)?;
                (empty || (continues && existed)).then(|| dohc_engine_storage::hex_sha256(b""))
            }
        };
        // The read committed the document's pulled edits, so the open runs to
        // its answer, its blob included. If the blob cannot have its egress
        // budget by the deadline, the open answers OVERLOADED without a
        // session, and the next open shows the edits.
        let budget_until = landed_wait_until(ctx);
        let ctx = after_landing(ctx);
        let cancellation = OperationCancellation::new(&ctx);
        let (serial, lease) = if state.seed_materialization_jobs.is_empty() {
            (serial, lease)
        } else {
            let actor = open.actor.clone();
            let root = open.root.clone();
            let workspace_id = open.workspace_id.clone();
            let job_ids = state.seed_materialization_jobs.clone();
            let self_writes = Arc::new(self.self_writes.scoped(&open.root));
            let materialization_now_ms = now_ms()?;
            let materialization = async move {
                actor
                    .ydoc_materialize_scene_seed_assets(
                        root,
                        workspace_id,
                        job_ids,
                        self_writes,
                        materialization_now_ms,
                    )
                    .await
            };
            let (materialization, serial, lease) =
                Self::complete_scene_seed_materialization(materialization, serial, lease).await?;
            if !materialization.materialized {
                return Err(scene_seed_materialization_error(materialization));
            }
            (serial, lease)
        };
        let sequence = self
            .next_session
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let session_id = format!("ydoc-{}-{sequence:016x}", self.session_epoch);
        // The landed open has no deadline, so its wait for owner room ends
        // when the blob's budget does.
        let room = OperationCancellation::new(&RequestContext {
            deadline: Some(budget_until.into_std()),
            ..ctx.clone()
        });
        let (draft, _draft_reservation) = self
            .ydoc_editor_draft(&open, &state.key, &cancellation, &room)
            .await?;
        if draft.as_ref().is_some_and(|draft| {
            draft.descriptor.binding.current_path != params.path
                || Some(&draft.descriptor.binding.lineage_claim_id)
                    != state.lineage_claim_id.as_ref()
                || state.content_kind != ContentKind::Richdoc
                || state.restore_generation.is_some()
        }) {
            return Err(map_owner_outbox(
                dohc_engine_collab::OwnerOutboxError::ParentMismatch,
            ));
        }
        let owner_draft = draft.map(|draft| {
            state.initial_update = draft.initial_update;
            draft.descriptor
        });
        if owner_draft.is_none() && state.restore_generation.is_none() {
            self.ydoc_write_owed(&open, state.key.clone(), "open").await;
        }
        let conversion_consent = if let Some(source) = params.allow_lossy_source_sha256 {
            Some(
                open.actor
                    .ydoc_conversion_consent(
                        state.key.clone(),
                        params.path.clone(),
                        session_id.clone(),
                        state.lineage_claim_id.clone(),
                        state.restore_generation,
                        source,
                        cancellation.token(),
                    )
                    .await
                    .map_err(map_runtime)?,
            )
        } else {
            None
        };
        let seed_schema_version = state.first_state_schema_version();
        let initial_update = state.initial_update;
        let byte_permit = self
            .blob_egress_budget
            .reserve_landed(
                i64::try_from(initial_update.len())
                    .map_err(|_| WireError::new(ErrorCode::Internal, "state-corrupt"))?,
                budget_until,
            )
            .await?;
        let initial_update_sha256 = dohc_engine_storage::hex_sha256(&initial_update);
        // A seed past the in-band cap cannot cross the wire as one string. The
        // client reads it as a blob when it accepts a seed that large. A
        // client that can't seed can't edit, so a larger seed refuses the open.
        let (seed_content, seed_blob_sha256) = match state.seed_content {
            Some(seed) if seed.len() > MAX_INBAND_CONTENT_BYTES => {
                if params
                    .seed_limit_bytes
                    .is_none_or(|limit| seed.len() > limit)
                {
                    return Err(WireError::new(
                        ErrorCode::InvalidParams,
                        "ydoc-seed-too-large",
                    ));
                }
                (None, Some(dohc_engine_storage::hex_sha256(seed.as_bytes())))
            }
            seed => (seed, None),
        };
        let result = YdocOpenResult {
            head_sha256: state.head_blob_sha256.clone(),
            owner_draft: owner_draft.clone(),
            session_id: session_id.clone(),
            object_id: state.key.object_id.clone(),
            path: params.path.clone(),
            content_kind: ydoc_content_kind_name(state.content_kind),
            lineage: if state.lineage_existing {
                "existing"
            } else {
                "absent"
            },
            unsettled: state.unsettled,
            lineage_claim_id: state.lineage_claim_id.clone(),
            lineage_originated_here: state.lineage_originated_here,
            head: if state.head_blob_sha256.is_some() {
                "present"
            } else {
                "absent"
            },
            seed_content,
            seed_client_id: state.seed_client_id,
            seed_schema_version,
            seed_blob_sha256,
            kept_edits_path: state.kept_edits_path.clone(),
            artifact_assets: (!state.artifact_assets.is_empty()).then(|| {
                state
                    .artifact_assets
                    .into_iter()
                    .map(|asset| ArtifactAssetDescriptorResult {
                        id: asset.id,
                        mime_type: asset.mime_type,
                        created: asset.created,
                        r#ref: asset.path,
                        sha256: asset.sha256,
                        last_retrieved: asset.last_retrieved,
                        version: asset.version,
                    })
                    .collect()
            }),
        };
        lease
            .bind_claim(state.lineage_claim_id.as_deref())
            .map_err(|error| map_runtime(RuntimeError::Collab(error)))?;
        lock(&self.sessions).insert(
            session_id.clone(),
            YdocSession {
                conversion_consent,
                owner_draft,
                workspace: handle,
                key: state.key,
                path: params.path,
                content_kind: state.content_kind,
                regime: state.regime,
                lineage_claim_id: state.lineage_claim_id,
                restore_generation: state.restore_generation,
                activation_id: None,
                lineage_absent: !state.lineage_existing,
                first_update_pending: !state.lineage_existing,
                author_settlement: AuthorSettlementQueue::default(),
                last_settled_sha: None,
                open_head_sha,
                owner_seed_source: state.owner_seed_source.map(|mut source| {
                    source.require_exact = params.require_exact_seed;
                    source
                }),
                _lease: lease,
            },
        );
        drop(serial);
        let result = serde_json::to_value(result)
            .map_err(|_| WireError::new(ErrorCode::Internal, "response encode failed"))?;
        Ok((
            result,
            BlobEgress {
                stream_id: request_id,
                sha256: initial_update_sha256,
                bytes: initial_update,
                cancel: ctx.cancel.clone(),
                deadline: ctx.deadline,
                byte_permit: Some(byte_permit),
            },
        ))
    }

    pub(super) async fn ydoc_record_update(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        idempotency_key: Option<String>,
        params: Value,
    ) -> Result<Value, WireError> {
        let mut params: YdocRecordUpdateParams = parse(params)?;
        let cancellation = OperationCancellation::new(ctx);
        let open = self.open(handle.as_ref())?;
        // An owned guard: it moves INTO the spawned task below, so a dropped
        // RPC future cannot release the session serial while the record (and
        // its first_update_pending transition) is still running — a second
        // recordUpdate would otherwise read the stale flag and refuse
        // seed-onto-existing-lineage after the first write committed.
        let serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("ydoc.recordUpdate (queued)"));
            }
            serial = Arc::clone(&open.session_ops).lock_owned() => serial,
        };
        let (open, session) = self.ydoc_session(handle.as_ref(), &params.session_id)?;
        // A resync moves the session to a replacement claim before its reply
        // reaches the client. An edit made on the earlier claim's document
        // must not enter the replacement, so the client's claim decides.
        if params.expected_lineage_claim_id != session.lineage_claim_id {
            return Err(map_runtime(RuntimeError::Collab(
                CollabError::LineageWriteStale {
                    expected: params.expected_lineage_claim_id,
                    observed: session.lineage_claim_id,
                },
            )));
        }
        let update = base64::engine::general_purpose::STANDARD
            .decode(&params.update_base64)
            .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid update encoding"))?;
        if let Some(attribution) = &params.attribution
            && let Err(reason) = attribution.validate()
        {
            return Err(WireError::new(ErrorCode::InvalidParams, reason));
        }
        let require_empty = params.seed || (session.lineage_absent && session.first_update_pending);
        // A declared seed on anything but the first update of a
        // lineage-absent session is a client bug: accepting it would record a
        // false seed source and let a later settle skip a write that carried
        // real edits. Refuse instead — a seed can only be the first update.
        // The durable request ledger permits an exact lost-ack retry before
        // checking the empty-lineage guard. A new seed still fails that guard.
        if params.seed && !session.lineage_absent {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "seed-not-first-update",
            ));
        }
        if params.seed {
            params.actor_origin_id = None;
            params.attribution = None;
        }
        let seed_source = params
            .seed
            .then(|| session.owner_seed_source.clone())
            .flatten();
        if let Some(draft) = &session.owner_draft {
            if draft.binding.current_path != session.path
                || Some(&draft.binding.lineage_claim_id) != session.lineage_claim_id.as_ref()
                || params.seed
                || require_empty
                || session.restore_generation.is_some()
            {
                return Err(map_owner_outbox(
                    dohc_engine_collab::OwnerOutboxError::ParentMismatch,
                ));
            }
            let append_key = idempotency_key.ok_or_else(|| {
                WireError::new(
                    ErrorCode::InvalidParams,
                    "owner-draft-requires-idempotency-key",
                )
            })?;
            let agent_declaration = dohc_engine_domain::AgentDeclaration::from_change(
                params.actor_origin_id.as_deref(),
                params.attribution.as_ref(),
            );
            // The run stays beside the declaration, never in it.
            let agent_run_id = agent_declaration
                .as_ref()
                .and(params.attribution.as_ref())
                .and_then(|a| a.agent_run_id.clone());
            let input = dohc_engine_collab::owner_outbox::draft::OwnerDraftAppendInput {
                person_edit: params
                    .attribution
                    .as_ref()
                    .is_some_and(|a| a.actor_kind == dohc_engine_domain::ChangeActorKind::Human),
                binding: draft.binding.clone(),
                expected_revision: None,
                append_key,
                update,
                now_ms: now_ms()?,
                agent_declaration,
                agent_run_id,
                automation_declaration: params.automation_declaration(),
            };
            let actor = open.actor.clone();
            let workspace = open.workspace_id.clone();
            let token = cancellation.token();
            let reservation = self.reserve_owner_delivery(&cancellation).await?;
            let append = tokio::spawn(async move {
                let _serial = serial;
                actor
                    .owner_ydoc_append_draft(workspace, input, token, reservation)
                    .await
            })
            .await
            .map_err(|_| WireError::new(ErrorCode::Internal, "ydoc record task failed"))?
            .map_err(map_runtime)?
            .map_err(map_owner_outbox)?;
            return Ok(json!({
                "lineageClaimId": session.lineage_claim_id,
                "lineageOriginatedHere": false,
                "ownerDraft": {
                    "outboxId": append.outbox_id,
                    "sequence": append.sequence,
                    "deliveryId": append.delivery_id,
                    "updateDigest": append.update_digest,
                    "pendingBytes": append.pending_bytes,
                    "state": append.state.as_str()
                }
            }));
        }
        // The record and the first-seed flag transition run in a spawned
        // task: if the seed commits but a deadline/cancel drops this future
        // before the post-await assignment, the session would keep
        // `first_update_pending` and send its next distinct edit with
        // `require_empty_lineage = true` — a spurious
        // seed-onto-existing-lineage quarantine for a healthy session. The
        // spawned task runs to completion regardless of this future.
        let outcome = {
            let sessions = Arc::clone(&self.sessions);
            let session_id = params.session_id.clone();
            let actor = open.actor.clone();
            let now = now_ms()?;
            let token = cancellation.token();
            let settle_open = Arc::clone(&open);
            let settle_writes = Arc::new(self.self_writes.scoped(&open.root));
            let settle_events = self.events.clone();
            let record_task = tokio::spawn(async move {
                let _serial = serial;
                let outcome = actor
                    .ydoc_record_update(
                        session.key,
                        session.path,
                        session.content_kind,
                        session.regime,
                        update,
                        params.actor_origin_id,
                        params.attribution,
                        params.expected_lineage_claim_id,
                        require_empty,
                        seed_source,
                        idempotency_key,
                        now,
                        Arc::new(NoFaults),
                        token,
                        session.restore_generation,
                    )
                    .await;
                if let Ok(append) = &outcome
                    && let Some(session) = lock(&sessions).get_mut(&session_id)
                {
                    if !append.outcome.deduped {
                        session.author_settlement.changed_inputs();
                    }
                    if session.first_update_pending
                        && require_empty
                        && append.lineage_originated_here
                        && let Some(claim) = append.lineage_claim_id.clone()
                        && let Some(consent) = session
                            .conversion_consent
                            .as_ref()
                            .and_then(|consent| consent.for_originated_claim(claim))
                    {
                        session.conversion_consent = Some(Arc::new(consent));
                    }
                    session.first_update_pending = false;
                    session
                        .set_lineage_claim(append.lineage_claim_id.clone())
                        .map_err(RuntimeError::Collab)?;
                }
                let settlement_requested = match &outcome {
                    Ok(append) => append.settlement_requested,
                    Err(RuntimeError::Collab(CollabError::AuthorCapacity)) => true,
                    Err(_) => false,
                };
                let queue_settlement = settlement_requested
                    && lock(&sessions)
                        .get_mut(&session_id)
                        .is_some_and(|session| session.author_settlement.try_queue(Instant::now()));
                if queue_settlement {
                    tokio::spawn(async move {
                        let _serial = settle_open.session_ops.lock().await;
                        let pending = lock(&sessions).get(&session_id).map(|session| {
                            (
                                session.key.clone(),
                                session.path.clone(),
                                session.content_kind,
                                session.lineage_claim_id.clone(),
                                session.open_head_sha.clone(),
                                session.restore_generation,
                                session.conversion_consent.clone(),
                            )
                        });
                        let Some((key, path, kind, lineage, head, restore, consent)) = pending
                        else {
                            return;
                        };
                        let settle_now = match now_ms() {
                            Ok(now) => now,
                            Err(error) => {
                                eprintln!(
                                    "engine: queued author coverage settlement clock failed: {error}"
                                );
                                if let Some(session) = lock(&sessions).get_mut(&session_id) {
                                    session.author_settlement.finish(true, Instant::now());
                                }
                                return;
                            }
                        };
                        let failed = match settle_open
                            .actor
                            .ydoc_settle_queued(
                                settle_open.root.clone(),
                                key,
                                path,
                                kind,
                                lineage,
                                head,
                                session_id.clone(),
                                settle_writes,
                                settle_now,
                                Arc::new(NoFaults),
                                CancellationToken::new(),
                                restore,
                                consent,
                            )
                            .await
                        {
                            Ok(dohc_engine_runtime::YdocSettleOutcome::Settled(settled)) => {
                                if settled.collection_reconcile_required {
                                    settle_open.request_collection_reconcile();
                                }
                                if let Some(session) = lock(&sessions).get_mut(&session_id) {
                                    session.last_settled_sha = Some(settled.sha256.clone());
                                }
                                false
                            }
                            Ok(dohc_engine_runtime::YdocSettleOutcome::RemoteUpdatesPending {
                                record_facts,
                            }) => {
                                for facts in &record_facts {
                                    emit_record_events(
                                        &settle_events,
                                        &settle_open.workspace_id,
                                        facts,
                                    );
                                }
                                true
                            }
                            Err(error @ RuntimeError::MarkdownWriteHeld { .. }) => {
                                eprintln!(
                                    "engine: queued author coverage settlement held: {error}"
                                );
                                if let Some(session) = lock(&sessions).get_mut(&session_id) {
                                    session.author_settlement.hold();
                                }
                                return;
                            }
                            Err(error) => {
                                eprintln!(
                                    "engine: queued author coverage settlement failed: {error}"
                                );
                                true
                            }
                        };
                        if let Some(session) = lock(&sessions).get_mut(&session_id) {
                            session.author_settlement.finish(failed, Instant::now());
                        }
                    });
                }
                outcome
            });
            record_task
                .await
                .map_err(|_| WireError::new(ErrorCode::Internal, "ydoc record task failed"))?
                .map_err(|error| {
                    if matches!(
                        error,
                        RuntimeError::Collab(CollabError::SeedOntoExistingLineage)
                    ) {
                        WireError::new(ErrorCode::InvalidParams, "seed-onto-existing-lineage")
                    } else {
                        map_runtime(error)
                    }
                })?
        };
        if let Some(declined) = &outcome.sharing_declined {
            eprintln!("engine: {declined}");
        }
        let lineage_claim_id = outcome.lineage_claim_id;
        let lineage_originated_here = outcome.lineage_originated_here;
        let automation_claims = outcome.automation_claims;
        let outcome = outcome.outcome;
        // Post-commit: the append transaction already holds the history rows
        // these facts mirror — and the automation claims it inserted
        // (pending, or failed `chain-stopped` at the depth cap).
        if let Some(facts) = &outcome.record_facts {
            emit_record_events(&self.events, &open.workspace_id, facts);
        }
        emit_automation_claimed(&self.events, &open.workspace_id, &automation_claims);
        serde_json::to_value(YdocRecordUpdateResult {
            seq: outcome.seq,
            deduped: outcome.deduped,
            lineage_claim_id,
            lineage_originated_here,
        })
        .map_err(|_| WireError::new(ErrorCode::Internal, "response encode failed"))
    }

    pub(super) async fn ydoc_adopt_collection_record(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: YdocResyncParams = parse(params)?;
        let cancellation = OperationCancellation::new(ctx);
        let open = self.open(handle.as_ref())?;
        let serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => return Err(cancellation.interruption("ydoc.adoptCollectionRecord (queued)")),
            serial = Arc::clone(&open.session_ops).lock_owned() => serial,
        };
        let (_, session) = self.ydoc_session(handle.as_ref(), &params.session_id)?;
        if session.content_kind != ContentKind::Richdoc || session.restore_generation.is_some() {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "collection-adoption-requires-richdoc",
            ));
        }
        let (draft, reservation) = self
            .ydoc_editor_draft(&open, &session.key, &cancellation, &cancellation)
            .await?;
        if draft.as_ref().is_some_and(|draft| {
            draft.descriptor.binding.current_path != session.path
                || Some(&draft.descriptor.binding.lineage_claim_id)
                    != session.lineage_claim_id.as_ref()
        }) {
            return Err(map_owner_outbox(
                dohc_engine_collab::OwnerOutboxError::ParentMismatch,
            ));
        }
        if session.owner_draft.is_some() && draft.is_none() {
            return Err(map_owner_outbox(
                dohc_engine_collab::OwnerOutboxError::Frozen,
            ));
        }
        let actor = open.actor.clone();
        let leases = self.leases.clone();
        let self_writes = Arc::new(self.self_writes.scoped(&open.root));
        let token = cancellation.token();
        let now = now_ms()?;
        // Retain the session-operation guard until the actor finishes, even if the caller cancels.
        let result = tokio::spawn(async move {
            let _serial = serial;
            actor
                .ydoc_adopt_collection_record(
                    session.key,
                    session.path,
                    session.lineage_claim_id,
                    open.root.clone(),
                    leases,
                    self_writes,
                    draft,
                    now,
                    token,
                    reservation,
                )
                .await
        })
        .await
        .map_err(|_| WireError::new(ErrorCode::Internal, "collection adoption task failed"))?
        .map_err(map_runtime)?
        .map_err(map_owner_outbox)?;
        Ok(json!({"status": result}))
    }

    pub(super) async fn ydoc_settle(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: YdocSettleParams = parse(params)?;
        validate_conversion_source(params.allow_lossy_source_sha256.as_deref())?;
        let cancellation = OperationCancellation::new(ctx);
        let open = self.open(handle.as_ref())?;
        let _serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("ydoc.settle (queued)"));
            }
            serial = open.session_ops.lock() => serial,
        };
        if let Some(source) = params.allow_lossy_source_sha256 {
            let (_, view) = self.ydoc_session(handle.as_ref(), &params.session_id)?;
            let consent = open
                .actor
                .ydoc_conversion_consent(
                    view.key,
                    view.path,
                    params.session_id.clone(),
                    view.lineage_claim_id,
                    view.restore_generation,
                    source,
                    cancellation.token(),
                )
                .await
                .map_err(map_runtime)?;
            let mut sessions = lock(&self.sessions);
            let session = sessions.get_mut(&params.session_id).ok_or_else(|| {
                WireError::new(ErrorCode::InvalidParams, "ydoc-session-not-found")
            })?;
            session.conversion_consent = Some(consent);
        }
        if let Some(session) = lock(&self.sessions).get_mut(&params.session_id) {
            session.author_settlement.changed_inputs();
        }
        let settled = self
            .ydoc_settle_inner(
                &cancellation,
                handle.as_ref(),
                &params.session_id,
                params.summary.as_deref(),
            )
            .await?;
        serde_json::to_value(settled)
            .map_err(|_| WireError::new(ErrorCode::Internal, "response encode failed"))
    }

    async fn ydoc_settle_inner(
        &self,
        cancellation: &OperationCancellation,
        handle: Option<&WorkspaceHandle>,
        session_id: &str,
        _summary: Option<&str>,
    ) -> Result<YdocSettleResult, WireError> {
        let (open, session) = self.ydoc_session(handle, session_id)?;
        let settled = open
            .actor
            .ydoc_settle(
                open.root.clone(),
                session.key.clone(),
                session.path.clone(),
                session.content_kind,
                session.lineage_claim_id.clone(),
                session.open_head_sha.clone(),
                session_id.to_owned(),
                Arc::new(self.self_writes.scoped(&open.root)),
                now_ms()?,
                Arc::new(NoFaults),
                cancellation.token(),
                session.restore_generation,
                session.conversion_consent,
            )
            .await
            .map_err(map_runtime)?;
        let settled = match settled {
            dohc_engine_runtime::YdocSettleOutcome::Settled(settlement) => *settlement,
            // A distinct wire message the client acts on: remote edits
            // drained under this session's lease mean the client's doc is
            // behind — it must resync (which returns the full drained
            // state) and settle again. The drained updates' record facts
            // ride the refusal and fire here, post-commit.
            dohc_engine_runtime::YdocSettleOutcome::RemoteUpdatesPending { record_facts } => {
                for facts in &record_facts {
                    emit_record_events(&self.events, &open.workspace_id, facts);
                }
                if session.owner_draft.is_none() && session.restore_generation.is_none() {
                    self.ydoc_write_owed(&open, session.key, "settle").await;
                }
                return Err(WireError::new(
                    ErrorCode::InvalidParams,
                    "ydoc-remote-updates-pending",
                ));
            }
        };
        if settled.collection_reconcile_required {
            open.request_collection_reconcile();
        }
        if let Some(session) = lock(&self.sessions).get_mut(session_id) {
            session.last_settled_sha = Some(settled.sha256.clone());
        }
        Ok(YdocSettleResult {
            moment_id: settled.moment_id,
            path: settled.path,
            content: settled.content,
            sha256: settled.sha256,
            materialized: settled.materialized,
            projection: YdocProjectionProvenance {
                content_kind: ydoc_content_kind_name(settled.projection.content_kind),
                source_state_vector_sha256: settled.projection.source_state_vector_sha256,
                destructive: settled.projection.destructive,
            },
        })
    }

    /// One held save: the file on disk beside what saving the waiting change
    /// would write. Read only; a pair past the response cap answers
    /// `tooLarge` instead of either text.
    pub(super) async fn ydoc_held_change(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: HeldChangeParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let change = Self::read_under_ctx(
            &cancellation,
            "ydoc.heldChange",
            open.actor.held_markdown_change(
                open.workspace_id.clone(),
                params.path.clone(),
                open.root.clone(),
            ),
        )
        .await?;
        let result = serde_json::json!({ "change": change });
        if super::reads::response_encoded_bytes(u64::MAX, &result) > collection_in_band_cap(ctx) {
            return Ok(serde_json::json!({ "change": { "path": params.path, "tooLarge": true } }));
        }
        Ok(result)
    }

    pub(super) async fn ydoc_close(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: YdocCloseParams = parse(params)?;
        let cancellation = OperationCancellation::new(ctx);
        let open = self.open(handle.as_ref())?;
        let serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("ydoc.close (queued)"));
            }
            serial = Arc::clone(&open.session_ops).lock_owned() => serial,
        };
        self.ydoc_close_inner(&cancellation, handle.as_ref(), params, serial)
            .await
    }

    /// Keep session serialization through close, including a refused close's reinsert.
    async fn ydoc_close_inner(
        &self,
        cancellation: &OperationCancellation,
        handle: Option<&WorkspaceHandle>,
        params: YdocCloseParams,
        serial: tokio::sync::OwnedMutexGuard<()>,
    ) -> Result<Value, WireError> {
        let open = self.open(handle)?;
        let unfinished = lock(&open.unfinished_closes)
            .get(&params.session_id)
            .cloned();
        if let Some(unfinished) = unfinished {
            return self
                .ydoc_close_unfinished(open, params.session_id, unfinished, serial)
                .await;
        }
        // Missing `settle` means settle — the TS driver treats close() as
        // settle-unless-explicitly-false, and defaulting to false here would
        // fail dirty local-only closes (UnsettledClose) and let a replicated
        // close compact while the artifact projection is stale.
        let default_settle = {
            let (_open, session) = self.ydoc_session(handle, &params.session_id)?;
            // An untouched absent-lineage session (opened, never seeded) has
            // nothing to settle: defaulting to settle there would refuse
            // NoMarker and strand the session/lease.
            !(session.lineage_absent && session.first_update_pending)
        };
        if params.settle.unwrap_or(default_settle) {
            let settled = self
                .ydoc_settle_inner(
                    cancellation,
                    handle,
                    &params.session_id,
                    params.summary.as_deref(),
                )
                .await;
            match settled {
                Ok(_) => {}
                // The refusal fires after the deferred rows drained: for the
                // explicit settle RPC the client must resync (it keeps
                // editing), but a close is final — the session ends, so the
                // converged doc (local + drained remote) IS the artifact.
                // Retry once; the drain has emptied the queue, so the second
                // settle projects the merged state. Without this, a routine
                // close refuses and strands the session/lease until the
                // caller manually resyncs or closes the workspace.
                Err(error) if error.message == "ydoc-remote-updates-pending" => {
                    self.ydoc_settle_inner(
                        cancellation,
                        handle,
                        &params.session_id,
                        params.summary.as_deref(),
                    )
                    .await?;
                }
                Err(error) => return Err(error),
            }
        }
        let (open, session) = self.ydoc_session(handle, &params.session_id)?;
        // The close command carries a fresh token: once the settle above has
        // materialized, honoring a caller cancel here would leave the
        // session/lease held, and the retried close would re-settle over the
        // already-settled content (the fingerprint's previous-moment input
        // changed) — duplicate moments for one close.
        //
        // The session entry (and with it the lease guard) is taken before
        // the await: if a deadline drops this future while the actor still
        // compacts/prunes, dropping the entry releases the lease — the doc
        // can't stay ydoc-session-busy forever. A close refusal (e.g.
        // UnsettledClose on a dirty prune-close) reinserts the entry.
        //
        // The take→close→reinsert sequence runs in a spawned task, not this
        // RPC future: the protocol supervisor can drop this future on a
        // caller cancel/deadline, and a drop between the take and the
        // actor's refusal would skip the reinsert — the session and lease
        // would vanish over a still-dirty lineage with the refusal never
        // observable. A spawned task runs to completion regardless of what
        // happens to this future (dropping a JoinHandle does not cancel).
        let now = now_ms()?;
        let sessions = Arc::clone(&self.sessions);
        let actor = open.actor.clone();
        let session_id = params.session_id.clone();
        let session_key = session.key.clone();
        let close_root = open.root.clone();
        let close_self_writes = Arc::new(self.self_writes.scoped(&open.root));
        let taken = lock(&self.sessions).remove(&params.session_id);
        let close_events = self.events.clone();
        let close_workspace_id = open.workspace_id.clone();
        let unfinished_closes = Arc::clone(&open.unfinished_closes);
        let close_task = tokio::spawn(async move {
            let _serial = serial;
            let committed = actor
                .ydoc_close_commit(
                    session_key.clone(),
                    Some(close_root.clone()),
                    now,
                    Arc::new(NoFaults),
                    CancellationToken::new(),
                )
                .await;
            let drains = match committed {
                Ok((_, drains)) => drains,
                // Reinsert only on a genuine close refusal (UnsettledClose
                // and friends), which committed nothing — an
                // ActorUnavailable/WorkerPanicked error means the workspace
                // was torn down while this task ran, and resurrecting the
                // entry would keep its embedded lease alive past the
                // eviction, leaving the doc ydoc-session-busy for the next
                // workspace open.
                Err(error) => {
                    if matches!(error, RuntimeError::Collab(_) | RuntimeError::Domain(_))
                        && let Some(entry) = taken
                    {
                        lock(&sessions).insert(session_id, entry);
                    }
                    return Err(map_runtime(error));
                }
            };
            if !drains {
                return Ok(());
            }
            // The close committed, so the session stays closed whatever its
            // drain answers. A failed drain is recorded instead, so a retried
            // close reports it rather than finding no session.
            let drained = actor
                .ydoc_close_drain(
                    session_key.clone(),
                    Some(YdocCloseMaterialization {
                        root_dir: close_root,
                        self_writes: close_self_writes,
                    }),
                    now,
                    Arc::new(NoFaults),
                    CancellationToken::new(),
                )
                .await;
            let record_facts = match drained {
                Ok(record_facts) => record_facts,
                Err(error) => {
                    let failure = map_runtime(error);
                    // Keep the record even without its head, so the retry
                    // still reports the write rather than a missing session.
                    let head = actor
                        .ydoc_head_moment(session_key.clone())
                        .await
                        .ok()
                        .flatten();
                    lock(&unfinished_closes).insert(
                        session_id,
                        UnfinishedClose {
                            key: session_key,
                            head,
                            failure: failure.clone(),
                            reported: false,
                        },
                    );
                    return Err(failure);
                }
            };
            // Post-commit, inside the spawned task — it runs to completion
            // even when the RPC future is dropped, and the close's drain
            // committed these history rows.
            for facts in &record_facts {
                emit_record_events(&close_events, &close_workspace_id, facts);
            }
            Ok(())
        });
        let close_result = close_task
            .await
            .map_err(|_| WireError::new(ErrorCode::Internal, "ydoc close task failed"))?;
        close_result?;
        serde_json::to_value(YdocCloseResult { closed: true })
            .map_err(|_| WireError::new(ErrorCode::Internal, "response encode failed"))
    }

    /// Retry a close that ended its session but could not write the note's
    /// file: drain and replay what the note still owes. While the write is
    /// owed, report the first close's failure. One that conflicted with an
    /// outside edit never lands, so report it once and then answer closed:
    /// keeping the session would trap the note. Spawned for the reason the
    /// close is: the drain's record events must outlive a dropped request.
    async fn ydoc_close_unfinished(
        &self,
        open: Arc<OpenWorkspace>,
        session_id: String,
        unfinished: UnfinishedClose,
        serial: tokio::sync::OwnedMutexGuard<()>,
    ) -> Result<Value, WireError> {
        let now = now_ms()?;
        let self_writes = Arc::new(self.self_writes.scoped(&open.root));
        let events = self.events.clone();
        // The drain can replace the note's lineage, so it runs only under the
        // note's lease. A session that reopened the note drains at its own
        // close; until then the retry only replays the writes owed. Another
        // engine attempt holds the note only briefly, so the caller retries.
        let leases = self.leases.scoped(&open.root);
        let lease = match leases.acquire_internal(&unfinished.key) {
            Ok(lease) => Some(lease),
            Err(CollabError::LeaseHeld) if leases.is_held_by_session(&unfinished.key) => None,
            Err(CollabError::LeaseHeld) => return Err(unfinished.failure),
            Err(other) => return Err(map_runtime(RuntimeError::Collab(other))),
        };
        let retry = tokio::spawn(async move {
            let _serial = serial;
            // Dropped before `_serial`, so an open waiting on it finds the
            // note free.
            let note_lease = lease;
            let materialization = || YdocCloseMaterialization {
                root_dir: open.root.clone(),
                self_writes: self_writes.clone(),
            };
            if note_lease.is_some() {
                let record_facts = open
                    .actor
                    .ydoc_close_drain(
                        unfinished.key.clone(),
                        Some(materialization()),
                        now,
                        Arc::new(NoFaults),
                        CancellationToken::new(),
                    )
                    .await
                    .map_err(map_runtime)?;
                for facts in &record_facts {
                    emit_record_events(&events, &open.workspace_id, facts);
                }
            }
            if let Some(head) = unfinished.head {
                let state = open
                    .actor
                    .ydoc_write_state(
                        unfinished.key,
                        head,
                        materialization(),
                        now,
                        Arc::new(NoFaults),
                    )
                    .await
                    .map_err(map_runtime)?;
                match state {
                    YdocWriteState::Landed => {}
                    YdocWriteState::Owed => return Err(unfinished.failure),
                    YdocWriteState::Conflicted if !unfinished.reported => {
                        if let Some(close) = lock(&open.unfinished_closes).get_mut(&session_id) {
                            close.reported = true;
                        }
                        return Err(unfinished.failure);
                    }
                    YdocWriteState::Conflicted => {}
                }
            }
            lock(&open.unfinished_closes).remove(&session_id);
            Ok(())
        });
        retry
            .await
            .map_err(|_| WireError::new(ErrorCode::Internal, "ydoc close task failed"))??;
        serde_json::to_value(YdocCloseResult { closed: true })
            .map_err(|_| WireError::new(ErrorCode::Internal, "response encode failed"))
    }

    /// End one session without settling and without pruning: the entry — and
    /// with it the lease — is dropped, and the durable lineage is left exactly
    /// as it stands. This is the per-session form of what `workspace.close`
    /// does to every session, and it is the only exit for a session that can
    /// neither settle (nothing may write this artifact) nor prune (the guard
    /// refuses while no artifact holds the CRDT's bytes). Nothing is discarded,
    /// so the next open resurrects the lineage with its edits.
    pub(super) async fn ydoc_evict(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: YdocEvictParams = parse(params)?;
        let cancellation = OperationCancellation::new(ctx);
        let open = self.open(handle.as_ref())?;
        let _serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("ydoc.evict (queued)"));
            }
            serial = open.session_ops.lock() => serial,
        };
        // Refuse an unknown id for the same reason `ydoc.close` does: a caller
        // holding a session the daemon does not have must learn that, not read
        // a success. The removal below is the whole operation — no await, no
        // actor round trip — so no cancellation can land between the two.
        self.ydoc_session(handle.as_ref(), &params.session_id)?;
        lock(&self.sessions).remove(&params.session_id);
        serde_json::to_value(YdocEvictResult { evicted: true })
            .map_err(|_| WireError::new(ErrorCode::Internal, "response encode failed"))
    }

    pub(super) async fn ydoc_resync(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
        request_id: u64,
    ) -> Result<(Value, BlobEgress), WireError> {
        let params: YdocResyncParams = parse(params)?;
        let cancellation = OperationCancellation::new(ctx);
        let open = self.open(handle.as_ref())?;
        let _serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("ydoc.resync (queued)"));
            }
            serial = open.session_ops.lock() => serial,
        };
        let (open, session) = self.ydoc_session(handle.as_ref(), &params.session_id)?;
        let (draft, _draft_reservation) = self
            .ydoc_editor_draft(&open, &session.key, &cancellation, &cancellation)
            .await?;
        if draft.as_ref().is_some_and(|draft| {
            draft.descriptor.binding.current_path != session.path
                || session.restore_generation.is_some()
                || session.owner_draft.as_ref().is_some_and(|previous| {
                    previous.binding != draft.descriptor.binding
                        || previous.relay_database_namespace
                            != draft.descriptor.relay_database_namespace
                })
        }) {
            return Err(map_owner_outbox(
                dohc_engine_collab::OwnerOutboxError::ParentMismatch,
            ));
        }
        let (state, owner_draft) = match draft {
            Some(draft) => (
                dohc_engine_runtime::actor::YdocResyncState {
                    head_blob_sha256: open
                        .actor
                        .ydoc_open_state(
                            open.workspace_id.clone(),
                            now_ms()?,
                            false,
                            Some(session.key.clone()),
                            session.key.version_id.clone(),
                            session.path.clone(),
                            Some(session.content_kind),
                            cancellation.token(),
                        )
                        .await
                        .map_err(map_runtime)?
                        .head_blob_sha256,
                    initial_update: draft.initial_update,
                    lineage_claim_id: Some(draft.descriptor.binding.lineage_claim_id.clone()),
                    lineage_originated_here: false,
                    recovered_paths: Vec::new(),
                    artifact_assets: Vec::new(),
                    record_facts: Vec::new(),
                },
                Some(draft.descriptor),
            ),
            None if session.owner_draft.is_some() => {
                return Err(map_owner_outbox(
                    dohc_engine_collab::OwnerOutboxError::Frozen,
                ));
            }
            None => (
                open.actor
                    .ydoc_resync(
                        session.key.clone(),
                        session.lineage_claim_id,
                        cancellation.token(),
                        session.restore_generation,
                    )
                    .await
                    .map_err(map_runtime)?,
                None,
            ),
        };
        // Post-commit: the resync's drain committed these history rows, and no
        // other path fires a parked update's events. Never claims —
        // drained updates are synced, and only the origin device claims its
        // automation triggers (ADR 0008).
        for facts in &state.record_facts {
            emit_record_events(&self.events, &open.workspace_id, facts);
        }
        if let Some(session) = lock(&self.sessions).get_mut(&params.session_id) {
            session
                .set_lineage_claim(state.lineage_claim_id.clone())
                .map_err(|error| map_runtime(RuntimeError::Collab(error)))?;
            session.owner_draft = owner_draft.clone();
        }
        if owner_draft.is_none() && session.restore_generation.is_none() {
            self.ydoc_write_owed(&open, session.key, "resync").await;
        }
        // The resync committed the document's pulled edits, so it runs to its
        // answer, its blob included. If the blob cannot have its egress budget
        // by the deadline, the resync answers OVERLOADED and keeps the
        // session: the edits are stored, so the next resync delivers them.
        let initial_update = state.initial_update;
        let byte_permit = self
            .blob_egress_budget
            .reserve_landed(
                i64::try_from(initial_update.len())
                    .map_err(|_| WireError::new(ErrorCode::Internal, "state-corrupt"))?,
                landed_wait_until(ctx),
            )
            .await?;
        let initial_update_sha256 = dohc_engine_storage::hex_sha256(&initial_update);
        let result = serde_json::to_value(YdocResyncResult {
            head_sha256: state.head_blob_sha256,
            owner_draft,
            lineage_claim_id: state.lineage_claim_id,
            lineage_originated_here: state.lineage_originated_here,
            recovered_paths: state.recovered_paths,
            artifact_assets: state
                .artifact_assets
                .into_iter()
                .map(|asset| ArtifactAssetDescriptorResult {
                    id: asset.id,
                    mime_type: asset.mime_type,
                    created: asset.created,
                    r#ref: asset.path,
                    sha256: asset.sha256,
                    last_retrieved: asset.last_retrieved,
                    version: asset.version,
                })
                .collect(),
        })
        .map_err(|_| WireError::new(ErrorCode::Internal, "response encode failed"))?;
        Ok((
            result,
            BlobEgress {
                stream_id: request_id,
                sha256: initial_update_sha256,
                bytes: initial_update,
                cancel: dohc_engine_protocol::cancel::CancelSignal::new(),
                deadline: None,
                byte_permit: Some(byte_permit),
            },
        ))
    }

    /// Replay the writes a live note owes its file. One that does not land
    /// stays owed, and the editor's settle or close reports it.
    async fn ydoc_write_owed(&self, open: &OpenWorkspace, key: DocKey, after: &str) {
        let written = match now_ms() {
            Ok(now) => open
                .actor
                .ydoc_write_owed(
                    key,
                    YdocCloseMaterialization {
                        root_dir: open.root.clone(),
                        self_writes: Arc::new(self.self_writes.scoped(&open.root)),
                    },
                    now,
                )
                .await
                .map_err(map_runtime),
            Err(error) => Err(error),
        };
        if let Err(error) = written {
            eprintln!("engine: {after} file write deferred: {error}");
        }
    }

    pub(super) fn ydoc_session(
        &self,
        handle: Option<&WorkspaceHandle>,
        session_id: &str,
    ) -> Result<(Arc<OpenWorkspace>, YdocSessionView), WireError> {
        let handle = handle.ok_or_else(workspace_unavailable)?;
        let open = self.open(Some(handle))?;
        let sessions = lock(&self.sessions);
        let session = sessions
            .get(session_id)
            .filter(|session| &session.workspace == handle)
            .ok_or_else(|| WireError::new(ErrorCode::InvalidParams, "ydoc-session-not-found"))?;
        Ok((
            open,
            YdocSessionView {
                conversion_consent: session.conversion_consent.clone(),
                owner_draft: session.owner_draft.clone(),
                key: session.key.clone(),
                path: session.path.clone(),
                content_kind: session.content_kind,
                regime: session.regime,
                lineage_claim_id: session.lineage_claim_id.clone(),
                restore_generation: session.restore_generation,
                activation_id: session.activation_id.clone(),
                lineage_absent: session.lineage_absent,
                first_update_pending: session.first_update_pending,
                last_settled_sha: session.last_settled_sha.clone(),
                open_head_sha: session.open_head_sha.clone(),
                owner_seed_source: session.owner_seed_source.clone(),
            },
        ))
    }

    /// Observe the actor-local writer cache without adding a product RPC.
    #[cfg(feature = "harness")]
    #[doc(hidden)]
    pub async fn ydoc_cache_stats_for_harness(
        &self,
        handle: &WorkspaceHandle,
    ) -> Result<dohc_engine_collab::CacheStats, RuntimeError> {
        let open = lock(&self.handles)
            .get(handle)
            .cloned()
            .ok_or(RuntimeError::ActorUnavailable)?;
        open.actor.ydoc_cache_stats_for_test().await
    }

    /// Evict every actor-local document so the next consumer proves its cold
    /// fallback on the same durable state.
    #[cfg(feature = "harness")]
    #[doc(hidden)]
    pub async fn ydoc_cache_clear_for_harness(
        &self,
        handle: &WorkspaceHandle,
    ) -> Result<dohc_engine_collab::CacheStats, RuntimeError> {
        let open = lock(&self.handles)
            .get(handle)
            .cloned()
            .ok_or(RuntimeError::ActorUnavailable)?;
        open.actor.ydoc_cache_clear_for_test().await
    }
}

#[cfg(test)]
#[path = "owner_draft_editor_tests.rs"]
mod owner_draft_editor_tests;
#[cfg(test)]
#[path = "owner_pause_rpc_tests.rs"]
mod owner_pause_rpc_tests;

#[cfg(test)]
#[path = "markdown_resync_tests.rs"]
mod markdown_resync_tests;

#[cfg(test)]
mod tests {
    #[test]
    fn a_name_matches_only_its_exact_spelling_on_disk() {
        let scratch = dohc_engine_testkit::ScratchDir::new().expect("scratch");
        std::fs::create_dir(scratch.path().join("notes")).expect("folder");
        std::fs::write(scratch.path().join("notes/caseOnly.md"), b"").expect("file");
        assert!(super::names_exactly(scratch.path(), "notes/caseOnly.md"));
        for other in ["notes/CASEONLY.md", "Notes/caseOnly.md", "notes/missing.md"] {
            assert!(!super::names_exactly(scratch.path(), other), "{other}");
        }
    }

    #[test]
    fn record_update_requires_the_expected_claim() {
        let parse = |value| serde_json::from_value::<super::YdocRecordUpdateParams>(value);
        let omitted = parse(serde_json::json!({"sessionId":"session","updateBase64":"AAA="}));
        assert!(omitted.is_err(), "an omitted expectation is invalid");
        let unclaimed = parse(serde_json::json!({
            "sessionId":"session","updateBase64":"AAA=","expectedLineageClaimId":null
        }))
        .unwrap();
        assert_eq!(unclaimed.expected_lineage_claim_id, None);
        let claimed = parse(serde_json::json!({
            "sessionId":"session","updateBase64":"AAA=","expectedLineageClaimId":"claim"
        }))
        .unwrap();
        assert_eq!(claimed.expected_lineage_claim_id.as_deref(), Some("claim"));
    }

    use super::*;
    use crate::EngineService;
    use crate::rpc::error::map_owner_outbox;
    use dohc_engine_collab::DocKey;
    use dohc_engine_collab::LeaseRegistry;
    use dohc_engine_collab::OwnerOutboxError;
    use dohc_engine_protocol::error::ErrorCode;
    use dohc_engine_protocol::error::WireError;
    use dohc_engine_protocol::transport::RequestContext;
    use dohc_engine_protocol::wire::Response;
    use dohc_engine_protocol::wire::WorkspaceHandle;
    use dohc_engine_runtime::WorkspaceSupervisor;
    use dohc_engine_runtime::actor::YdocSeedMaterialization;
    use dohc_engine_testkit::ScratchDir;
    use serde_json::Value;
    use serde_json::json;
    use std::sync::Arc;
    use std::time::Duration;

    #[test]
    fn failed_author_settlement_waits_before_retrying() {
        let mut queue = AuthorSettlementQueue::default();
        let now = Instant::now();
        assert!(queue.try_queue(now));
        assert!(
            !queue.try_queue(now),
            "overlapping attempts stay suppressed"
        );
        queue.finish(true, now);
        for offset in [
            Duration::ZERO,
            Duration::from_millis(1),
            Duration::from_secs(4),
        ] {
            assert!(
                !queue.try_queue(now + offset),
                "later appends respect backoff"
            );
        }
        assert!(queue.try_queue(now + AUTHOR_SETTLEMENT_RETRY_DELAY));
        queue.finish(false, now + AUTHOR_SETTLEMENT_RETRY_DELAY);
        assert!(
            queue.try_queue(now + AUTHOR_SETTLEMENT_RETRY_DELAY),
            "success clears backoff"
        );
    }

    #[test]
    fn held_author_settlement_waits_for_changed_inputs_or_explicit_retry() {
        let mut queue = AuthorSettlementQueue::default();
        let now = Instant::now();
        assert!(queue.try_queue(now));
        queue.hold();
        assert!(!queue.try_queue(now + Duration::from_secs(600)));
        assert!(queue.retry_after.is_none());
        queue.changed_inputs();
        assert!(queue.try_queue(now));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn markdown_hold_queued_author_driver_waits_for_consent_and_retries_only_unaccepted_work()
    {
        use dohc_engine_domain::{VersionedTextStore, WriteText};
        use dohc_engine_storage::EngineStore;
        let scratch = ScratchDir::new().unwrap();
        let token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
        crate::root_binding::write_root_binding(scratch.path(), token).unwrap();
        let db = dohc_engine_testkit::engine_db_path(&scratch).unwrap();
        let source = "- parent\n  - child\n";
        let doc = dohc_engine_collab::ydoc::empty_format_two_note_for_test();
        doc.rewrite_content_to_markdown_preserving_source(ContentKind::Richdoc, source)
            .unwrap();
        doc.richdoc_append_paragraph("Accepted before queueing");
        let key = DocKey::new("capacity-hold", "main", "note").unwrap();
        {
            let mut store = EngineStore::open(&db, 1).unwrap();
            store.bind_root_token(token, &NoFaults).unwrap();
            VersionedTextStore::new(&mut store)
                .ensure_main_version("capacity-hold", "main", 1, &NoFaults)
                .unwrap();
            VersionedTextStore::new(&mut store)
                .write_text(
                    &WriteText {
                        workspace_id: "capacity-hold".into(),
                        version_id: "main".into(),
                        object_id: "note".into(),
                        path: "note.md".into(),
                        text: source.into(),
                        moment_id: "source".into(),
                        metadata_origin: "test".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .unwrap();
            dohc_engine_collab::record_local_update(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &key,
                &doc.encode_full_state(),
                dohc_engine_collab::LocalAppend {
                    marker: Some(dohc_engine_collab::MarkerCreation {
                        path: Some("note.md"),
                        content_kind: ContentKind::Richdoc,
                        regime: Regime::LocalOnly,
                    }),
                    ..Default::default()
                },
                &NoFaults,
                3,
                |_, _, _| Ok(()),
            )
            .unwrap();
        }
        std::fs::write(scratch.path().join("note.md"), source).unwrap();
        let modified = std::fs::metadata(scratch.path().join("note.md"))
            .unwrap()
            .modified()
            .unwrap();
        let service = EngineService::new();
        let opened = service
            .workspace_open(
                &RequestContext::unbounded(),
                json!({
                    "rootDir":scratch.path(),"workspaceId":"capacity-hold","captureMode":"none",
                }),
            )
            .await
            .unwrap();
        let handle: WorkspaceHandle = serde_json::from_value(opened["workspace"].clone()).unwrap();
        let open = service.open(Some(&handle)).unwrap();
        open.actor
            .configure_reader_resolver(Arc::new(
                dohc_engine_collab::reader_resolver::ReaderResolver::new(Arc::new(
                    dohc_engine_reader::Reader::new(Some(
                        super::super::markdown_recovery::tests::witness_reader(
                            &scratch,
                            "witness-unsafe",
                        ),
                    )),
                )),
            ))
            .await
            .unwrap();
        let (session, egress) = service
            .ydoc_open(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({"versionId":"main","path":"note.md","contentKind":"richdoc"}),
                1,
            )
            .await
            .unwrap();
        drop(egress);
        let id = session["sessionId"].as_str().unwrap();
        let params = |author: &str, update: &[u8]| {
            json!({
                "sessionId":id,"updateBase64":base64::engine::general_purpose::STANDARD.encode(update),
                "expectedLineageClaimId":session["lineageClaimId"],
                "actorOriginId":author,"attribution":{"actorKind":"agent","onBehalfOf":"person","depth":0},
            })
        };
        service
            .ydoc_record_update(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                None,
                params(
                    "first",
                    &doc.richdoc_append_paragraph("First admitted edit"),
                ),
            )
            .await
            .unwrap();
        let raw = rusqlite::Connection::open(&db).unwrap();
        let folded: Vec<_> = (0..dohc_engine_collab::author_coverage::MAX_INTERVAL_AUTHORS - 1)
            .map(|i| json!({"kind":"agent","agentId":format!("folded-{i}"),"onBehalfOf":"person"}))
            .collect();
        raw.execute(
            "UPDATE ydoc_docs SET pending_authors_json=?1",
            [json!(folded).to_string()],
        )
        .unwrap();
        service
            .ydoc_record_update(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                None,
                params(
                    "first",
                    &doc.richdoc_append_paragraph("Known author fills coverage"),
                ),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                if lock(&service.sessions)
                    .get(id)
                    .unwrap()
                    .author_settlement
                    .held
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the real queued driver suspends on the hold");
        let unaccepted = doc.richdoc_append_paragraph("Retry this unaccepted edit once");
        for author in ["new-author", "another-new-author"] {
            let error = service
                .ydoc_record_update(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    None,
                    params(author, &unaccepted),
                )
                .await
                .unwrap_err();
            assert_eq!(error.message, "ydoc-author-capacity");
            let sessions = lock(&service.sessions);
            let queue = &sessions.get(id).unwrap().author_settlement;
            assert!(queue.held);
            assert!(!queue.queued);
            assert!(queue.retry_after.is_none());
        }
        assert_eq!(
            std::fs::read_to_string(scratch.path().join("note.md")).unwrap(),
            source
        );
        assert_eq!(
            std::fs::metadata(scratch.path().join("note.md"))
                .unwrap()
                .modified()
                .unwrap(),
            modified
        );
        {
            let store = EngineStore::open_read_only(&db).unwrap();
            assert_eq!(store.table_row_count("moments").unwrap(), 1);
            assert_eq!(store.table_row_count("materialization_jobs").unwrap(), 0);
            assert_eq!(store.table_row_count("live_device_settlements").unwrap(), 0);
        }
        service.ydoc_settle(&RequestContext::unbounded(), Some(handle.clone()),
            json!({"sessionId":id,"allowLossySourceSha256":dohc_engine_storage::hex_sha256(source.as_bytes())}))
            .await.unwrap();
        assert!(
            !lock(&service.sessions)
                .get(id)
                .unwrap()
                .author_settlement
                .held
        );
        service
            .ydoc_record_update(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                None,
                params("new-author", &unaccepted),
            )
            .await
            .unwrap();
        service
            .ydoc_settle(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({"sessionId":id}),
            )
            .await
            .unwrap();
        let saved = std::fs::read_to_string(scratch.path().join("note.md")).unwrap();
        assert_eq!(saved.matches("Retry this unaccepted edit once").count(), 1);
        assert!(saved.contains("Known author fills coverage"));
        service.workspace_close(Some(handle)).await.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn cancelled_close_retains_serialization_until_refused_session_is_reinserted() {
        use dohc_engine_storage::{FaultAction, FaultInjector, FaultPoint};
        struct Pause {
            started: std::sync::Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
            release: std::sync::Mutex<std::sync::mpsc::Receiver<()>>,
        }
        impl FaultInjector for Pause {
            fn poll(&self, point: FaultPoint) -> FaultAction {
                if point == FaultPoint::StorageBeforePersist
                    && let Some(started) = self.started.lock().unwrap().take()
                {
                    started.send(()).unwrap();
                    self.release
                        .lock()
                        .unwrap()
                        .recv_timeout(Duration::from_secs(10))
                        .unwrap();
                }
                FaultAction::Continue
            }
        }
        let scratch = ScratchDir::new().unwrap();
        std::fs::write(scratch.path().join("note.md"), "before").unwrap();
        let supervisor: &'static WorkspaceSupervisor =
            Box::leak(Box::new(WorkspaceSupervisor::new()));
        let service = Arc::new(EngineService::with_supervisor(supervisor));
        let opened = service.workspace_open(&RequestContext::unbounded(), json!({
            "rootDir":scratch.path().to_string_lossy(),"workspaceId":"close-cancel","captureMode":"none"
        })).await.unwrap();
        let handle: WorkspaceHandle = serde_json::from_value(opened["workspace"].clone()).unwrap();
        let open = service.open(Some(&handle)).unwrap();
        let capture = |path: &str| dohc_engine_runtime::CaptureIngest {
            workspace_id: "close-cancel".into(),
            version_id: "main".into(),
            path: path.into(),
            text: "before".into(),
            metadata_origin: "capture".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 1,
            request_id: Some(path.into()),
            claim_foreign_head: true,
        };
        open.actor
            .capture_ingest(
                capture("note.md"),
                LeaseRegistry::new(),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let (session, egress) = service
            .ydoc_open(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({"versionId":"main","path":"note.md","contentKind":"plaintext"}),
                1,
            )
            .await
            .unwrap();
        drop(egress);
        let id = session["sessionId"].as_str().unwrap().to_owned();
        let doc = dohc_engine_collab::Ydoc::wire();
        let seed = doc.plaintext_insert(0, "before");
        let edit = doc.plaintext_insert(6, " dirty");
        for (seed_flag, bytes, request) in [(true, seed, "seed"), (false, edit, "edit")] {
            service.ydoc_record_update(&RequestContext::unbounded(),Some(handle.clone()),Some(request.into()),json!({
                "sessionId":id,"updateBase64":base64::engine::general_purpose::STANDARD.encode(bytes),"seed":seed_flag,
                "expectedLineageClaimId":session["lineageClaimId"]
            })).await.unwrap();
        }
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let actor = open.actor.clone();
        let blocking_capture = capture("block.md");
        let blocker = tokio::spawn(async move {
            actor
                .capture_ingest(
                    blocking_capture,
                    LeaseRegistry::new(),
                    Arc::new(Pause {
                        started: std::sync::Mutex::new(Some(started_tx)),
                        release: std::sync::Mutex::new(release_rx),
                    }),
                    CancellationToken::new(),
                )
                .await
        });
        started_rx.await.unwrap();
        let caller_service = Arc::clone(&service);
        let caller_handle = handle.clone();
        let caller_id = id.clone();
        let caller = tokio::spawn(async move {
            caller_service
                .ydoc_close(
                    &RequestContext::unbounded(),
                    Some(caller_handle),
                    json!({"sessionId":caller_id,"settle":false}),
                )
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while lock(&service.sessions).contains_key(&id) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        caller.abort();
        assert!(caller.await.unwrap_err().is_cancelled());
        assert!(
            open.session_ops.try_lock().is_err(),
            "a cancelled caller must not release the detached close's serialization"
        );
        release_tx.send(()).unwrap();
        blocker.await.unwrap().unwrap();
        let serial = tokio::time::timeout(
            Duration::from_secs(5),
            Arc::clone(&open.session_ops).lock_owned(),
        )
        .await
        .unwrap();
        assert!(
            lock(&service.sessions).contains_key(&id),
            "the dirty session is restored before the serial is released"
        );
        drop(serial);
        service
            .ydoc_evict(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({"sessionId":id}),
            )
            .await
            .unwrap();
        service.workspace_close(Some(handle)).await.unwrap();
    }

    struct AdoptedOwner {
        scratch: ScratchDir,
        service: EngineService,
        handle: WorkspaceHandle,
        session: Value,
        db_path: std::path::PathBuf,
        markdown: String,
        object_id: String,
        source_moment: String,
        cut: dohc_engine_collab::live_update_application::OwnerAdoptionCut,
        _connection: dohc_engine_protocol::transport::ConnectionOwner,
    }

    /// `notes/owner.md`, captured from disk, then adopted by a live owner
    /// whose session stays open.
    async fn adopted_owner() -> AdoptedOwner {
        let vector: Value = serde_json::from_str(include_str!(
            "../../../dohc-engine-collab/tests/owner-source/owner-source-seed.json"
        ))
        .unwrap();
        let markdown = vector["markdown"].as_str().unwrap().to_owned();
        let bytes: Vec<u8> = serde_json::from_value(vector["formatTwoBytes"].clone()).unwrap();
        let scratch = ScratchDir::new().unwrap();
        std::fs::create_dir(scratch.path().join("notes")).unwrap();
        std::fs::write(scratch.path().join("notes/owner.md"), &markdown).unwrap();
        let supervisor: &'static WorkspaceSupervisor =
            Box::leak(Box::new(WorkspaceSupervisor::new()));
        let service = EngineService::with_supervisor(supervisor);
        service.configure_reader(super::super::markdown_recovery::tests::witness_reader(
            &scratch,
            "witness-safe",
        ));
        let opened = service.workspace_open(&RequestContext::unbounded(), json!({
            "rootDir":scratch.path().to_string_lossy(),"workspaceId":"owner-source","captureMode":"none"
        })).await.unwrap();
        let handle: WorkspaceHandle = serde_json::from_value(opened["workspace"].clone()).unwrap();
        let actor = service.open(Some(&handle)).unwrap().actor.clone();
        let captured = actor
            .capture_ingest(
                dohc_engine_runtime::CaptureIngest {
                    workspace_id: "owner-source".into(),
                    version_id: "main".into(),
                    path: "notes/owner.md".into(),
                    text: markdown.clone(),
                    metadata_origin: "capture".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 1,
                    request_id: Some("owner-source-capture".into()),
                    claim_foreign_head: true,
                },
                LeaseRegistry::new(),
                Arc::new(NoFaults),
                CancellationToken::new(),
            )
            .await
            .unwrap();
        let source_moment = captured.snapshot.latest_moment_id.clone();
        let object_id = captured.snapshot.object_id.clone();
        service.workspace_close(Some(handle)).await.unwrap();
        drop(actor);
        let db_path = scratch.path().join(".dohc/engine/engine.db");
        {
            let mut store = dohc_engine_storage::EngineStore::open(&db_path, 2).unwrap();
            store.write_with(&NoFaults,|tx| {
                tx.execute("INSERT INTO sync_identity (workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) VALUES ('owner-source','origin','epoch','stream',1)",[]).map_err(dohc_engine_storage::StorageError::persist_public)?;
                tx.execute("INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) VALUES ('owner-source','origin',0)",[]).map_err(dohc_engine_storage::StorageError::persist_public)?;
                Ok::<_,dohc_engine_storage::StorageError>(())
            }).unwrap();
        }
        let reopened_workspace = service.workspace_open(&RequestContext::unbounded(), json!({
            "rootDir":scratch.path().to_string_lossy(),"workspaceId":"owner-source","captureMode":"none"
        })).await.unwrap();
        let handle: WorkspaceHandle =
            serde_json::from_value(reopened_workspace["workspace"].clone()).unwrap();
        let (session, egress) = service
            .ydoc_open(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({"versionId":"main","path":"notes/owner.md","contentKind":"richdoc"}),
                1,
            )
            .await
            .unwrap();
        drop(egress);
        assert_eq!(session["seedContent"], markdown);
        assert_eq!(session["seedSchemaVersion"], 2);
        service.ydoc_record_update(&RequestContext::unbounded(),Some(handle.clone()),Some("owner-source-seed".into()),json!({
            "sessionId":session["sessionId"],"updateBase64":base64::engine::general_purpose::STANDARD.encode(&bytes),"seed":true,
            "expectedLineageClaimId":session["lineageClaimId"]
        })).await.unwrap();
        let (baseline, lineage, sequence) = {
            let db = rusqlite::Connection::open_with_flags(
                &db_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .unwrap();
            db.query_row("SELECT b.bytes,d.lineage_claim_id,d.head_update_seq FROM ydoc_docs d JOIN ydoc_snapshots s USING(workspace_id,version_id,object_id) JOIN binary_blobs b ON b.sha256=s.snapshot_blob_sha256 WHERE d.object_id=?1 AND s.up_to_seq=0",[&object_id],|r|Ok((r.get::<_,Vec<u8>>(0)?,r.get::<_,String>(1)?,r.get::<_,i64>(2)?))).unwrap()
        };
        let connection = dohc_engine_protocol::transport::ConnectionOwner::authenticated();
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(connection.handle());
        service
            .provision_live_application(
                connection.handle(),
                crate::rpc::live_application::LiveApplicationHostConfig {
                    workspace: handle.clone(),
                    namespace: "owner-source-relay".into(),
                    coordinate:
                        dohc_engine_collab::live_update_application::ApplicationHostCoordinate {
                            host_id: "host".into(),
                            host_epoch: 1,
                            instance_id: "instance".into(),
                            connection_id: "connection".into(),
                        },
                    max_registrations: 1,
                },
            )
            .await
            .unwrap();
        let binding = dohc_engine_collab::LiveObjectBinding {
            workspace_id: "owner-source".into(),
            main_version_id: "main".into(),
            object_id: object_id.clone(),
            lineage_claim_id: lineage,
            current_path: "notes/owner.md".into(),
            selector_paths: vec!["notes/owner.md".into()],
            restore_fence_generation: 0,
        };
        let registration = service
            .live_application_register(&ctx, Some(handle.clone()), json!({"binding":binding}))
            .await
            .unwrap();
        let registered = |service: &EngineService| {
            service
                .live_application_registration(
                    &connection.handle(),
                    Some(&handle),
                    registration["registrationId"].as_u64().unwrap(),
                )
                .unwrap()
                .activation_id()
        };
        assert_eq!(
            registered(&service),
            None,
            "a registration that named nothing serves no activation before its adoption"
        );
        let cut = dohc_engine_collab::live_update_application::OwnerAdoptionCut {
            relay_database_namespace: "owner-source-relay".into(),
            adoption_id: "actual-owner".into(),
            outbox_limits: dohc_engine_collab::OwnerOutboxLimits {
                max_pending_bytes: 10,
                max_pending_age_ms: 100_000,
            },
            source_moment_id: source_moment.clone(),
            source_digest: dohc_engine_storage::hex_sha256(markdown.as_bytes()),
            source_byte_length: markdown.len() as i64,
            baseline_moment_relay_sequence: 1,
            baseline_registered_at_ms: 3,
            baseline_bytes: baseline,
            expected_local_sequence: sequence,
            events: vec![],
            terminal_receipt: None,
            retained_prefix: None,
            reconstruction:
                dohc_engine_collab::live_update_application::NativeHistoryReconstruction {
                    working_reserve_bytes: 8 * 1024 * 1024,
                },
        };
        for replay in [false, true] {
            let mut ctx = RequestContext::unbounded();
            ctx.connection = Some(connection.handle());
            let adopted = service
                .adopt_live_application_owner(
                    ctx,
                    7,
                    handle.clone(),
                    registration["registrationId"].as_u64().unwrap(),
                    session["sessionId"].as_str().unwrap().into(),
                    cut.clone(),
                    1_000_000,
                    100,
                    Arc::new(()),
                )
                .await
                .unwrap();
            assert_eq!(
                adopted.response.result["adoption"]["adoptionReplayed"],
                replay
            );
            assert_eq!(
                adopted.response.result["adoption"]["localYDocSequence"],
                sequence
            );
            let guard = adopted.output_guard.unwrap();
            assert!(guard.is_current());
            assert_eq!(registered(&service).as_deref(), Some("actual-owner"));
            assert!(
                format!("{guard:?}").contains(r#"activation_id: Some("actual-owner")"#),
                "the adoption's answer belongs to the activation it made: {guard:?}"
            );
        }
        AdoptedOwner {
            scratch,
            service,
            handle,
            session,
            db_path,
            markdown,
            object_id,
            source_moment,
            cut,
            _connection: connection,
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn captured_owner_seed_retains_exact_original_source_moment() {
        let AdoptedOwner {
            scratch,
            service,
            mut handle,
            mut session,
            db_path,
            markdown,
            object_id,
            source_moment,
            cut,
            _connection,
        } = adopted_owner().await;
        session = assert_adopted_owner_move_refused(
            &service,
            &mut handle,
            session,
            scratch.path(),
            &db_path,
        )
        .await;
        assert_eq!(
            std::fs::read_to_string(scratch.path().join("notes/owner.md")).unwrap(),
            markdown
        );
        let edited = dohc_engine_collab::Ydoc::wire();
        edited.apply(&cut.baseline_bytes).unwrap();
        edited
            .rewrite_content_to_markdown(ContentKind::Richdoc, "Later canonical edit")
            .unwrap();
        let queued_bytes = edited.encode_full_state();
        let edit_params = json!({
            "sessionId":session["sessionId"],"updateBase64":base64::engine::general_purpose::STANDARD.encode(&queued_bytes),
            "expectedLineageClaimId":session["lineageClaimId"]
        });
        for _ in 0..2 {
            service
                .ydoc_record_update(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    Some("after-adoption".into()),
                    edit_params.clone(),
                )
                .await
                .unwrap();
        }
        session = assert_adopted_owner_move_refused(
            &service,
            &mut handle,
            session,
            scratch.path(),
            &db_path,
        )
        .await;
        edited
            .rewrite_content_to_markdown(ContentKind::Richdoc, "Must not commit without delivery")
            .unwrap();
        let refused_bytes = edited.encode_full_state();
        let refusal = service.ydoc_record_update(&RequestContext::unbounded(),Some(handle.clone()),Some("after-seal".into()),json!({
            "sessionId":session["sessionId"],"updateBase64":base64::engine::general_purpose::STANDARD.encode(&refused_bytes),
            "expectedLineageClaimId":session["lineageClaimId"]
        })).await.unwrap_err();
        assert_eq!(refusal.message, "owner-outbox-frozen");
        let refused_settlement = service
            .ydoc_settle(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({"sessionId":session["sessionId"]}),
            )
            .await
            .unwrap_err();
        assert_eq!(refused_settlement.message, "owner-outbox-frozen");
        assert_eq!(
            std::fs::read_to_string(scratch.path().join("notes/owner.md")).unwrap(),
            markdown
        );
        service.workspace_close(Some(handle)).await.unwrap();
        {
            let store = dohc_engine_storage::EngineStore::open(&db_path, 3).unwrap();
            let row:(String,String,String,i64,i64) = store.read_with(|conn|conn.query_row(
                "SELECT b.source_moment_id,b.source_blob_sha256,b.lineage_claim_id,d.head_update_seq,(SELECT COUNT(*) FROM moments WHERE workspace_id='owner-source') FROM ydoc_owner_base_sources b JOIN ydoc_docs d USING(workspace_id,version_id,object_id) WHERE b.object_id=?1",
                [&object_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?,r.get(3)?,r.get(4)?))
            )).unwrap();
            assert_eq!(row.0, source_moment);
            assert_eq!(row.1, dohc_engine_storage::hex_sha256(markdown.as_bytes()));
            assert_eq!(row.3, 2);
            assert_eq!(
                row.4, 1,
                "refused settlements and moves preserve the original source moment"
            );
            let original: String = store.read_with(|conn|conn.query_row("SELECT snapshot_blob_sha256 FROM ydoc_snapshots WHERE object_id=?1 AND up_to_seq=0",[&object_id],|r|r.get(0))).unwrap();
            assert_eq!(row.2, original);
            assert_eq!(store.table_row_count("live_owner_adoptions").unwrap(), 1);
            assert_eq!(
                store.table_row_count("owner_ydoc_outbox_entries").unwrap(),
                1,
                "request replay creates no duplicate delivery"
            );
            let queued: (String,i64,Vec<u8>) = store.read_with(|conn|conn.query_row(
                "SELECT o.state,o.pending_bytes,b.bytes FROM owner_ydoc_outboxes o JOIN owner_ydoc_outbox_entries e USING(outbox_id) JOIN binary_blobs b ON b.sha256=e.update_blob_digest",
                [],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))).unwrap();
            assert_eq!(
                queued,
                ("sealed".into(), queued_bytes.len() as i64, queued_bytes)
            );
            let refused_blob: bool = store
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT EXISTS(SELECT 1 FROM binary_blobs WHERE sha256=?1)",
                        [dohc_engine_storage::hex_sha256(&refused_bytes)],
                        |r| r.get(0),
                    )
                })
                .unwrap();
            assert!(
                !refused_blob,
                "outbox refusal rolls back the local append and blob"
            );
        }
        for (bytes, age) in [(9, 100_000), (10, 99_999), (10, 100_000), (20, 200_000)] {
            let config = serde_json::from_value(json!({
                "ingress":{"aggregateBytes":512*1024*1024,"applicationWorkingReserveBytes":8*1024*1024,"maxUploads":2,"uploadDeadlineMs":30_000},
                "maxRegistrations":8,"maxAdoptionBytes":1_000_000,"maxAdoptionEvents":100,"maxApplicationsPerSettlement":100,
                "ownerOutbox":{"maxPendingBytes":bytes,"maxPendingAgeMs":age}
            })).unwrap();
            let (restarted, _owner, _ingress) = EngineService::ordinary_live_host(config).unwrap();
            let params = json!({"rootDir":scratch.path().to_string_lossy(),"workspaceId":"owner-source","captureMode":"none"});
            let opened = restarted
                .workspace_open(&RequestContext::unbounded(), params.clone())
                .await;
            if bytes < 10 || age < 100_000 {
                assert_eq!(
                    opened.unwrap_err().message,
                    "owner-outbox-configured-budget-mismatch"
                );
                assert!(crate::lock(&restarted.handles).is_empty());
                let mut read_params = params;
                read_params["skipStartupMaintenance"] = json!(true);
                let opened = restarted
                    .workspace_open(&RequestContext::unbounded(), read_params)
                    .await
                    .unwrap();
                let handle: WorkspaceHandle =
                    serde_json::from_value(opened["workspace"].clone()).unwrap();
                assert!(matches!(
                    restarted.open(Some(&handle)).unwrap().mode,
                    super::super::workspace::WorkspaceOpenMode::ReadOnly
                ));
                restarted.workspace_close(Some(handle)).await.unwrap();
            } else {
                let handle: WorkspaceHandle =
                    serde_json::from_value(opened.unwrap()["workspace"].clone()).unwrap();
                restarted.workspace_close(Some(handle)).await.unwrap();
            }
            let store = dohc_engine_storage::EngineStore::open_read_only(&db_path).unwrap();
            let limits: (i64, i64) = store
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT max_pending_bytes,max_pending_age_ms FROM live_owner_adoptions",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                })
                .unwrap();
            assert_eq!(limits, (10, 100_000));
        }
    }

    /// A live note's file that changed outside dohc is held, not refused:
    /// capture records no moment, reads the same bytes only once, and the hold
    /// ends when the file stops holding the change (#4003, #2756).
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn an_outside_change_to_a_live_note_is_held_until_the_file_drops_it() {
        let AdoptedOwner {
            scratch,
            service,
            mut handle,
            session,
            db_path,
            markdown,
            cut,
            _connection,
            ..
        } = adopted_owner().await;
        // The session opened before adoption names the old lineage claim.
        let session = assert_adopted_owner_move_refused(
            &service,
            &mut handle,
            session,
            scratch.path(),
            &db_path,
        )
        .await;
        let actor = service.open(Some(&handle)).unwrap().actor.clone();
        let file = scratch.path().join("notes/owner.md");
        let capture_at = |path: &str, text: &str, now_ms: i64| {
            let actor = actor.clone();
            let (path, text) = (path.to_owned(), text.to_owned());
            async move {
                actor
                    .capture_ingest(
                        dohc_engine_runtime::CaptureIngest {
                            workspace_id: "owner-source".into(),
                            version_id: "main".into(),
                            path,
                            text,
                            metadata_origin: "capture".into(),
                            metadata_summary: None,
                            metadata_correlation_id: None,
                            author_json: None,
                            now_ms,
                            request_id: None,
                            claim_foreign_head: true,
                        },
                        LeaseRegistry::new(),
                        Arc::new(NoFaults),
                        CancellationToken::new(),
                    )
                    .await
            }
        };
        let capture = |text: &str, now_ms: i64| capture_at("notes/owner.md", text, now_ms);
        let db = || {
            rusqlite::Connection::open_with_flags(
                &db_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .unwrap()
        };
        let moment_count = || -> i64 {
            db().query_row("SELECT COUNT(*) FROM moments", [], |r| r.get(0))
                .unwrap()
        };
        let observe = || {
            let held: Vec<(String, String, i64, i64)> = db()
                .prepare("SELECT path,observed_sha256,first_observed_at_ms,observed_at_ms FROM held_outside_changes ORDER BY path")
                .unwrap()
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            (moment_count(), held)
        };
        let path = || "notes/owner.md".to_owned();
        let sha = |text: &str| dohc_engine_storage::hex_sha256(text.as_bytes());

        // The owner types; the file still holds the bytes dohc recorded.
        let typed = dohc_engine_collab::Ydoc::wire();
        typed.apply(&cut.baseline_bytes).unwrap();
        typed
            .rewrite_content_to_markdown(ContentKind::Richdoc, "Typed in the live note")
            .unwrap();
        service.ydoc_record_update(&RequestContext::unbounded(),Some(handle.clone()),Some("typed-live".into()),json!({
            "sessionId":session["sessionId"],"updateBase64":base64::engine::general_purpose::STANDARD.encode(typed.encode_full_state()),
            "expectedLineageClaimId":session["lineageClaimId"]
        })).await.unwrap();
        let moments = moment_count();
        capture(&markdown, 20)
            .await
            .expect("a file only behind its live note is not an outside change");
        assert_eq!(observe(), (moments, vec![]));

        let outside = "Changed outside dohc.\n";
        std::fs::write(&file, outside).unwrap();
        for now_ms in [21, 22] {
            let error = capture(outside, now_ms).await.unwrap_err();
            assert!(
                matches!(error, RuntimeError::CaptureFileHeld { .. }),
                "{error:?}"
            );
        }
        assert_eq!(
            observe(),
            (moments, vec![(path(), sha(outside), 21, 21)]),
            "the held change records no moment and the same bytes are read once"
        );

        let again = "Changed outside dohc twice.\n";
        std::fs::write(&file, again).unwrap();
        let error = capture(again, 23).await.unwrap_err();
        assert!(
            matches!(error, RuntimeError::CaptureFileHeld { .. }),
            "{error:?}"
        );
        assert_eq!(observe(), (moments, vec![(path(), sha(again), 21, 23)]));

        std::fs::write(&file, &markdown).unwrap();
        capture(&markdown, 24)
            .await
            .expect("the file holds the recorded bytes again");
        assert_eq!(observe(), (moments, vec![]), "the hold ends with no moment");

        // A hold left on a file whose note is not live keeps none of its
        // bytes out of History.
        let plain = "notes/plain.md";
        let first = "Plain.\n";
        std::fs::write(scratch.path().join(plain), first).unwrap();
        capture_at(plain, first, 25)
            .await
            .expect("a file with no live note is captured");
        let changed = "Plain, changed outside dohc.\n";
        std::fs::write(scratch.path().join(plain), changed).unwrap();
        rusqlite::Connection::open(&db_path)
            .unwrap()
            .execute(
                "INSERT INTO held_outside_changes SELECT workspace_id,version_id,object_id,path,?1,?2,26,26,NULL \
                 FROM snapshots WHERE workspace_id='owner-source' AND path=?3 LIMIT 1",
                rusqlite::params![sha(changed), changed.len() as i64, plain],
            )
            .unwrap();
        let moments = moment_count();
        capture_at(plain, changed, 27)
            .await
            .expect("capture reads held bytes once their note is not live");
        assert_eq!(
            observe(),
            (moments + 1, vec![]),
            "the change reaches History"
        );
        service.workspace_close(Some(handle)).await.unwrap();
    }

    async fn assert_adopted_owner_move_refused(
        service: &EngineService,
        handle: &mut WorkspaceHandle,
        session: Value,
        root: &std::path::Path,
        db_path: &std::path::Path,
    ) -> Value {
        let refused_close = service
            .ydoc_close(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({"sessionId":session["sessionId"],"settle":true}),
            )
            .await
            .unwrap_err();
        assert_eq!(refused_close.message, "owner-outbox-frozen");
        service
            .ydoc_evict(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({"sessionId":session["sessionId"]}),
            )
            .await
            .unwrap();
        service.workspace_close(Some(handle.clone())).await.unwrap();
        let reopened = service.workspace_open(&RequestContext::unbounded(),json!({
            "rootDir":root.to_string_lossy(),"workspaceId":"owner-source","captureMode":"none"
        })).await.unwrap();
        *handle = serde_json::from_value(reopened["workspace"].clone()).unwrap();
        let snapshot = || {
            let db = rusqlite::Connection::open_with_flags(
                db_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .unwrap();
            db.query_row("SELECT (SELECT COUNT(*) FROM moments), (SELECT COUNT(*) FROM binary_blobs), (SELECT COUNT(*) FROM owner_ydoc_outbox_entries), (SELECT path FROM ydoc_docs LIMIT 1), (SELECT binding_json FROM live_owner_adoptions LIMIT 1)",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,i64>(1)?,r.get::<_,i64>(2)?,r.get::<_,String>(3)?,r.get::<_,String>(4)?))).unwrap()
        };
        let before = snapshot();
        for path in ["notes/owner.md", "notes", "note"] {
            let request = serde_json::from_value(
                json!({"id":90,"method":"versionedText.checkMove","workspace":handle,
                "params":{"versionId":"main","path":path}}),
            )
            .unwrap();
            let checked = service
                .versioned_text_check_move(&RequestContext::unbounded(), request)
                .await;
            if path == "note" {
                assert!(checked.is_ok(), "a sibling prefix remains movable");
            } else {
                assert_eq!(checked.unwrap_err().message, "live-document-binding-active");
            }
        }
        let request = serde_json::from_value(json!({"id":91,"method":"versionedText.rename","workspace":handle,
            "params":{"versionId":"main","fromPath":"notes/owner.md","toPath":"moved.md","origin":"local-file"}})).unwrap();
        assert_eq!(
            service
                .versioned_text_rename(&RequestContext::unbounded(), request)
                .await
                .unwrap_err()
                .message,
            "live-document-binding-active"
        );
        assert_eq!(
            snapshot(),
            before,
            "native rename must roll back every mutation"
        );

        let bytes = std::fs::read(root.join("notes/owner.md")).unwrap();
        let request = serde_json::from_value(json!({"id":92,"method":"versionedText.delete","workspace":handle,
            "params":{"versionId":"main","path":"notes/owner.md","origin":"restore","expectedSha256":dohc_engine_storage::hex_sha256(&bytes)}})).unwrap();
        assert_eq!(
            service
                .versioned_text_delete(&RequestContext::unbounded(), request)
                .await
                .unwrap_err()
                .message,
            "live-document-binding-active"
        );
        assert_eq!(
            std::fs::read(root.join("notes/owner.md")).unwrap(),
            bytes,
            "closing the owner's session must not let checked deletion unlink its adopted object"
        );
        assert_eq!(snapshot(), before);

        std::fs::rename(root.join("notes/owner.md"), root.join("moved.md")).unwrap();
        let actor = service.open(Some(handle)).unwrap().actor.clone();
        let retire = dohc_engine_testkit::capture::retire_captured_path(
            &actor,
            dohc_engine_runtime::CaptureRetire {
                workspace_id: "owner-source".into(),
                version_id: "main".into(),
                path: "notes/owner.md".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                now_ms: 10,
                request_id: None,
                only_if_text_head: true,
                only_if_capture_origin: true,
                allow_ydoc_origin: true,
            },
            root,
            LeaseRegistry::new(),
            Arc::new(NoFaults),
        )
        .await;
        assert_eq!(
            map_runtime(retire.unwrap_err()).message,
            "live-document-binding-active"
        );
        assert_eq!(
            snapshot(),
            before,
            "external moves retain the original lineage and pending delivery"
        );
        std::fs::rename(root.join("moved.md"), root.join("notes/owner.md")).unwrap();
        let (session, egress) = service
            .ydoc_open(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({"versionId":"main","path":"notes/owner.md","contentKind":"richdoc"}),
                92,
            )
            .await
            .unwrap();
        drop(egress);
        session
    }

    fn owner_outbox_append_params(workspace_id: &str, append_key: &str) -> Value {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../../packages/live-session-contract/src/liveObjectBinding.vectors.json"
        ))
        .expect("shared LiveObjectBinding vectors");
        let mut binding = vectors["accepted"]
            .as_array()
            .expect("accepted binding vectors")
            .iter()
            .find(|row| row["name"] == "canonical-binding")
            .expect("canonical binding vector")["input"]
            .clone();
        binding["workspaceId"] = json!(workspace_id);
        json!({
            "binding": binding,
            "baseUpdateBase64": base64::engine::general_purpose::STANDARD.encode(b"base"),
            "appendKey": append_key,
            "updateBase64": base64::engine::general_purpose::STANDARD.encode(b"update"),
            "limits": {
                "maxPendingBytes": 1_000,
                "maxPendingAgeMs": 1_000
            }
        })
    }

    #[test]
    fn owner_outbox_main_version_mismatch_has_a_distinct_wire_refusal() {
        let mapped = map_owner_outbox(OwnerOutboxError::MainVersionMismatch);
        assert_eq!(mapped.code, ErrorCode::InvalidParams);
        assert_eq!(mapped.message, "owner-outbox-main-version-mismatch");
    }

    #[tokio::test]
    async fn scene_seed_materialization_keeps_exclusion_when_its_caller_leaves() {
        let session_ops = Arc::new(tokio::sync::Mutex::new(()));
        let serial = Arc::clone(&session_ops).lock_owned().await;
        let leases = LeaseRegistry::new();
        let key =
            DocKey::new("ws-seed-cancel", "main", "drawing-object").expect("valid document key");
        let lease = leases.acquire(&key).expect("initial lease");
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let waiting = tokio::spawn(EngineService::complete_scene_seed_materialization(
            async move {
                let _ = started_tx.send(());
                release_rx.await.expect("release materialization");
                Ok(YdocSeedMaterialization {
                    materialized: true,
                    incomplete_jobs: 0,
                    invalid_jobs: 0,
                })
            },
            serial,
            lease,
        ));
        started_rx.await.expect("materialization started");
        waiting.abort();
        assert!(waiting.await.expect_err("caller left").is_cancelled());
        assert!(
            session_ops.try_lock().is_err(),
            "the session serial must stay held until actor completion"
        );
        assert!(
            leases.is_held(&key),
            "the document lease must stay held until actor completion"
        );

        release_tx.send(()).expect("release actor completion");
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if session_ops.try_lock().is_ok() && !leases.is_held(&key) {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("completion released serial and lease");
    }

    const PARKED_PATH: &str = "notes/live.md";

    /// A plain-text document with a pulled edit, " parked", waiting behind
    /// an open editor. With `editor`, that editor's session is open here;
    /// without, it was open in a daemon that stopped.
    struct ParkedEdit {
        _scratch: ScratchDir,
        service: Arc<EngineService>,
        handle: WorkspaceHandle,
        db_path: std::path::PathBuf,
        session: Option<String>,
    }

    impl ParkedEdit {
        async fn new(workspace_id: &'static str, editor: bool) -> Self {
            use dohc_engine_sync::{AlwaysLive, NoLiveLeases, ReplicationEnvelope};
            let scratch = ScratchDir::new().expect("scratch");
            let supervisor: &'static WorkspaceSupervisor =
                Box::leak(Box::new(WorkspaceSupervisor::new()));
            let service = Arc::new(EngineService::with_supervisor(supervisor));
            let ctx = RequestContext::unbounded();
            let opened = service
                .workspace_open(
                    &ctx,
                    json!({
                        "rootDir": scratch.path().to_string_lossy(),
                        "workspaceId": workspace_id,
                        "captureMode": "none"
                    }),
                )
                .await
                .expect("workspace open");
            let handle: WorkspaceHandle =
                serde_json::from_value(opened["workspace"].clone()).expect("workspace handle");
            service
                .versions_ensure_main(
                    &ctx,
                    Some(handle.clone()),
                    json!({ "workspaceId": workspace_id }),
                )
                .await
                .expect("ensure main");
            let open = service.open(Some(&handle)).expect("open");
            open.actor
                .versioned_text_write(
                    dohc_engine_domain::WriteText {
                        workspace_id: workspace_id.into(),
                        version_id: "main".into(),
                        object_id: "live".into(),
                        path: PARKED_PATH.into(),
                        text: "before".into(),
                        moment_id: "before".into(),
                        metadata_origin: "sync".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2,
                        request_id: None,
                    },
                    Arc::new(NoFaults),
                    CancellationToken::new(),
                )
                .await
                .expect("the document's head");
            std::fs::create_dir_all(scratch.path().join("notes")).expect("folder");
            std::fs::write(scratch.path().join(PARKED_PATH), "before").expect("the file");
            let envelope = |origin_seq: i64, update: &str, base: &str| ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: workspace_id.to_owned(),
                origin_id: "peer".to_owned(),
                origin_seq,
                relay_seq: Some(origin_seq),
                op_kind: "ydoc.update".to_owned(),
                payload: json!({
                    "versionId": "main",
                    "objectId": "live",
                    "path": PARKED_PATH,
                    "contentKind": "plaintext",
                    "updateBlobSha256": update,
                    "lineageClaimId": base,
                    "isBaseState": update == base
                }),
                recorded_at_ms: 100 + origin_seq,
            };
            let doc = dohc_engine_collab::Ydoc::wire();
            doc.plaintext_insert(0, "before");
            let mut store = dohc_engine_storage::EngineStore::open(open.actor.database_path(), 100)
                .expect("store");
            let base = store
                .put_binary_blob(&doc.encode_full_state())
                .expect("base blob");
            dohc_engine_sync::apply_ydoc_envelope(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &envelope(0, &base, &base),
                &NoFaults,
                &NoLiveLeases,
            )
            .expect("the replicated base");
            drop(store);
            let session = if editor {
                let (opened, _) = service
                    .ydoc_open(
                        &ctx,
                        Some(handle.clone()),
                        json!({ "versionId": "main", "path": PARKED_PATH, "contentKind": "plaintext" }),
                        1,
                    )
                    .await
                    .expect("the editor's session");
                Some(opened["sessionId"].as_str().expect("session").to_owned())
            } else {
                None
            };
            let mut store = dohc_engine_storage::EngineStore::open(open.actor.database_path(), 100)
                .expect("store");
            let update = store
                .put_binary_blob(&doc.plaintext_insert(6, " parked"))
                .expect("update blob");
            dohc_engine_sync::apply_ydoc_envelope(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &envelope(1, &update, &base),
                &NoFaults,
                &AlwaysLive,
            )
            .expect("park the pulled edit");
            drop(store);
            let parked = ParkedEdit {
                _scratch: scratch,
                service,
                handle,
                db_path: open.actor.database_path().to_path_buf(),
                session,
            };
            assert_eq!(parked.parked(), 1, "the pulled edit starts parked");
            parked
        }

        fn parked(&self) -> i64 {
            rusqlite::Connection::open_with_flags(
                &self.db_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .expect("engine db")
            .query_row("SELECT COUNT(*) FROM ydoc_deferred_updates", [], |row| {
                row.get::<_, i64>(0)
            })
            .expect("count parked updates")
        }

        fn file_and_owed_writes(&self) -> (String, i64) {
            let owed = rusqlite::Connection::open_with_flags(
                &self.db_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .expect("engine db")
            .query_row(
                "SELECT COUNT(*) FROM materialization_jobs \
                 WHERE job_id GLOB 'ydoc-mat_*' AND status='pending'",
                [],
                |row| row.get(0),
            )
            .expect("count owed writes");
            let file =
                std::fs::read_to_string(self._scratch.path().join(PARKED_PATH)).expect("the file");
            (file, owed)
        }

        async fn open_document(
            &self,
            ctx: &RequestContext,
        ) -> Result<(Value, BlobEgress), WireError> {
            self.service
                .ydoc_open(
                    ctx,
                    Some(self.handle.clone()),
                    json!({ "versionId": "main", "path": PARKED_PATH, "contentKind": "plaintext" }),
                    3,
                )
                .await
        }

        /// Hold the whole egress budget, then start the editor's resync, or
        /// an open without an editor, and return once it committed the
        /// pulled edit.
        async fn run_past_the_edit(
            &self,
            ctx: RequestContext,
        ) -> (
            tokio::task::JoinHandle<Result<(Value, BlobEgress), WireError>>,
            tokio::sync::OwnedSemaphorePermit,
        ) {
            let held = self
                .service
                .blob_egress_budget
                .reserve(
                    i64::try_from(super::super::reads::BLOB_EGRESS_BYTE_BUDGET).expect("budget"),
                    &OperationCancellation::new(&RequestContext::unbounded()),
                    "test",
                )
                .await
                .expect("hold the whole egress budget");
            let service = Arc::clone(&self.service);
            let handle = Some(self.handle.clone());
            let session = self.session.clone();
            let task = tokio::spawn(async move {
                match session {
                    Some(session) => {
                        service
                            .ydoc_resync(&ctx, handle, json!({ "sessionId": session }), 2)
                            .await
                    }
                    None => {
                        service
                            .ydoc_open(
                                &ctx,
                                handle,
                                json!({ "versionId": "main", "path": PARKED_PATH, "contentKind": "plaintext" }),
                                2,
                            )
                            .await
                    }
                }
            });
            let waiting = std::time::Instant::now();
            while self.parked() != 0 {
                assert!(
                    waiting.elapsed() < Duration::from_secs(10),
                    "the pulled edit never committed"
                );
                tokio::task::yield_now().await;
            }
            (task, held)
        }

        async fn close(self) {
            self.service
                .workspace_close(Some(self.handle))
                .await
                .expect("workspace close");
        }
    }

    fn shows_the_pulled_edit(egress: &BlobEgress) {
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.apply(&egress.bytes).expect("the document's state");
        assert_eq!(doc.plaintext_string(), "before parked");
    }

    #[tokio::test]
    async fn an_editors_resync_writes_the_pulled_edit_to_its_file() {
        let parked = ParkedEdit::new("resync-pulled-write", true).await;
        let session = parked.session.clone().expect("the editor's session");
        let (_, egress) = parked
            .service
            .ydoc_resync(
                &RequestContext::unbounded(),
                Some(parked.handle.clone()),
                json!({ "sessionId": session }),
                2,
            )
            .await
            .expect("the editor resyncs");
        shows_the_pulled_edit(&egress);
        assert_eq!(parked.parked(), 0, "the resync took the pulled edit");
        assert_eq!(
            parked.file_and_owed_writes(),
            ("before parked".to_owned(), 0),
            "the file holds the pulled edit and owes no write"
        );
        parked.close().await;
    }

    #[tokio::test]
    async fn an_open_writes_the_pulled_edit_it_took_to_its_file() {
        let parked = ParkedEdit::new("open-pulled-write", false).await;
        let (_, egress) = parked
            .open_document(&RequestContext::unbounded())
            .await
            .expect("the open");
        shows_the_pulled_edit(&egress);
        assert_eq!(parked.parked(), 0, "the open took the pulled edit");
        assert_eq!(
            parked.file_and_owed_writes(),
            ("before parked".to_owned(), 0),
            "the file holds the pulled edit and owes no write"
        );
        parked.close().await;
    }

    #[tokio::test]
    async fn a_settle_that_takes_a_pulled_edit_writes_it_to_the_file() {
        let parked = ParkedEdit::new("settle-pulled-write", true).await;
        let session = parked.session.clone().expect("the editor's session");
        let refused = parked
            .service
            .ydoc_settle(
                &RequestContext::unbounded(),
                Some(parked.handle.clone()),
                json!({ "sessionId": session }),
            )
            .await
            .expect_err("the settle asks the editor to resync");
        assert_eq!(refused.message, "ydoc-remote-updates-pending");
        assert_eq!(parked.parked(), 0, "the settle took the pulled edit");
        assert_eq!(
            parked.file_and_owed_writes(),
            ("before parked".to_owned(), 0),
            "the file holds the pulled edit and owes no write"
        );
        parked.close().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_resync_whose_owed_write_fails_still_answers_with_the_pulled_edit() {
        let parked = ParkedEdit::new("resync-owed-write-fails", true).await;
        let session = parked.session.clone().expect("the editor's session");
        let root = parked._scratch.path().to_path_buf();
        let moved = root.with_extension("moved");
        std::fs::rename(&root, &moved).expect("move the workspace folder");
        let resynced = parked
            .service
            .ydoc_resync(
                &RequestContext::unbounded(),
                Some(parked.handle.clone()),
                json!({ "sessionId": session }),
                2,
            )
            .await;
        let moved_db = moved.join(".dohc").join("engine").join("engine.db");
        let owed: i64 = rusqlite::Connection::open_with_flags(
            &moved_db,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )
        .expect("engine db")
        .query_row(
            "SELECT COUNT(*) FROM materialization_jobs \
             WHERE job_id GLOB 'ydoc-mat_*' AND status='pending'",
            [],
            |row| row.get(0),
        )
        .expect("count owed writes");
        std::fs::rename(&moved, &root).expect("move the workspace folder back");
        let (_, egress) = resynced.expect("the committed resync answers");
        shows_the_pulled_edit(&egress);
        assert_eq!(parked.parked(), 0, "the resync took the pulled edit");
        assert_eq!(owed, 1, "the write it could not land stays owed");
        parked.close().await;
    }

    /// An open or resync is cancelled after it committed the document's
    /// pulled edit, while its blob waits for egress budget. It answers with
    /// the document, edit included, and its blob ignores the cancellation.
    async fn cancelled_after_the_pulled_edit_commits(editor: bool) {
        let parked = ParkedEdit::new(
            if editor {
                "resync-pulled-cancel"
            } else {
                "open-pulled-cancel"
            },
            editor,
        )
        .await;
        let ctx = RequestContext {
            deadline: Some(Instant::now() + Duration::from_secs(60)),
            ..RequestContext::unbounded()
        };
        let cancel = ctx.cancel.clone();
        let (task, held) = parked.run_past_the_edit(ctx).await;
        cancel.cancel();
        // Let the cancellation reach the request's token before the budget frees.
        tokio::task::yield_now().await;
        drop(held);
        let (_, egress) = task
            .await
            .expect("task")
            .expect("a request that committed the edit answers with it");
        assert!(
            !egress.cancel.is_cancelled(),
            "the blob ignores the cancellation"
        );
        assert_eq!(egress.deadline, None, "and the deadline");
        shows_the_pulled_edit(&egress);
        parked.close().await;
    }

    #[tokio::test]
    async fn an_open_cancelled_after_its_pulled_edit_commits_answers_with_it() {
        cancelled_after_the_pulled_edit_commits(false).await;
    }

    /// An open or resync committed the document's pulled edit, and its blob
    /// cannot have egress budget in time. Both answer OVERLOADED. The open
    /// keeps no session, so the next open shows the edit; the resync keeps its
    /// session, so the editor's next resync shows it.
    async fn full_budget_after_the_pulled_edit_commits(editor: bool) {
        let parked = ParkedEdit::new(
            if editor {
                "resync-pulled-overloaded"
            } else {
                "open-pulled-overloaded"
            },
            editor,
        )
        .await;
        let (task, held) = parked.run_past_the_edit(RequestContext::unbounded()).await;
        let refused = task
            .await
            .expect("task")
            .expect_err("the blob has no budget");
        drop(held);
        assert_eq!(refused.code, ErrorCode::Overloaded);
        assert_eq!(refused.message, "blob-egress-capacity");
        let (_, egress) = match &parked.session {
            Some(session) => parked
                .service
                .ydoc_resync(
                    &RequestContext::unbounded(),
                    Some(parked.handle.clone()),
                    json!({ "sessionId": session }),
                    3,
                )
                .await
                .expect("the editor's session survives and resyncs"),
            None => parked
                .open_document(&RequestContext::unbounded())
                .await
                .expect("the document opens again"),
        };
        shows_the_pulled_edit(&egress);
        parked.close().await;
    }

    #[tokio::test]
    async fn an_open_without_egress_budget_answers_overloaded_and_reopens_with_the_edit() {
        full_budget_after_the_pulled_edit_commits(false).await;
    }

    const REPLACED_PATH: &str = "lineage.txt";

    /// An editor whose first edit, "base", claimed its lineage, after
    /// replication replaced the durable lineage with another claim. The
    /// session has not resynced, so it still holds the earlier claim.
    struct ReplacedLineage {
        _scratch: ScratchDir,
        service: Arc<EngineService>,
        handle: WorkspaceHandle,
        db_path: std::path::PathBuf,
        session: String,
        earlier_claim: String,
        replacement: String,
        earlier: dohc_engine_collab::Ydoc,
    }

    impl ReplacedLineage {
        async fn new(workspace_id: &'static str) -> Self {
            let scratch = ScratchDir::new().expect("scratch");
            let service = Arc::new(EngineService::new());
            let opened = service
                .workspace_open(
                    &RequestContext::unbounded(),
                    json!({
                        "rootDir": scratch.path().to_string_lossy(),
                        "workspaceId": workspace_id,
                        "captureMode": "none"
                    }),
                )
                .await
                .expect("workspace open");
            let handle: WorkspaceHandle =
                serde_json::from_value(opened["workspace"].clone()).expect("workspace handle");
            let db_path = service
                .open(Some(&handle))
                .expect("open")
                .actor
                .database_path()
                .to_path_buf();
            let db = rusqlite::Connection::open(&db_path).expect("engine db");
            db.execute_batch(&format!(
                "INSERT INTO sync_identity (workspace_id,origin_id,replication_epoch,stream_identity,created_at_ms) \
                 VALUES ('{workspace_id}','local-origin','epoch','stream',1); \
                 INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) \
                 VALUES ('{workspace_id}','local-origin',0);"
            ))
            .expect("enable sync");
            let (opened, egress) = service
                .ydoc_open(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    json!({
                        "versionId": "main", "path": REPLACED_PATH,
                        "contentKind": "plaintext", "seedFromArtifact": false
                    }),
                    1,
                )
                .await
                .expect("the editor's session");
            drop(egress);
            assert_eq!(opened["lineageClaimId"], Value::Null);
            let mut fixture = Self {
                _scratch: scratch,
                session: opened["sessionId"].as_str().expect("session").to_owned(),
                earlier_claim: String::new(),
                replacement: String::new(),
                earlier: dohc_engine_collab::Ydoc::wire(),
                service,
                handle,
                db_path,
            };
            let base = fixture.earlier.plaintext_insert(0, "base");
            let recorded = fixture
                .record("base", None, &base)
                .await
                .expect("the first edit");
            fixture.earlier_claim = recorded["lineageClaimId"]
                .as_str()
                .expect("the first edit claims the lineage")
                .to_owned();
            let foreign = dohc_engine_collab::Ydoc::wire();
            foreign.plaintext_insert(0, "foreign base");
            fixture.replacement = dohc_engine_storage::EngineStore::open(&fixture.db_path, 100)
                .expect("store")
                .put_binary_blob(&foreign.encode_full_state())
                .expect("the replacement's base");
            db.execute(
                "UPDATE ydoc_docs SET lineage_claim_id=?1 WHERE path=?2",
                rusqlite::params![&fixture.replacement, REPLACED_PATH],
            )
            .expect("replace the durable lineage claim");
            fixture
        }

        fn record(
            &self,
            key: &str,
            expected: Option<&str>,
            update: &[u8],
        ) -> impl std::future::Future<Output = Result<Value, WireError>> + use<> {
            let service = Arc::clone(&self.service);
            let handle = self.handle.clone();
            let key = key.to_owned();
            let params = json!({
                "sessionId": self.session,
                "updateBase64": base64::engine::general_purpose::STANDARD.encode(update),
                "expectedLineageClaimId": expected,
            });
            async move {
                service
                    .ydoc_record_update(
                        &RequestContext::unbounded(),
                        Some(handle),
                        Some(key),
                        params,
                    )
                    .await
            }
        }

        fn resync(
            &self,
        ) -> impl std::future::Future<Output = Result<(Value, BlobEgress), WireError>> + use<>
        {
            let service = Arc::clone(&self.service);
            let handle = self.handle.clone();
            let params = json!({ "sessionId": self.session });
            async move {
                service
                    .ydoc_resync(&RequestContext::unbounded(), Some(handle), params, 2)
                    .await
            }
        }

        async fn hold_egress_budget(&self) -> tokio::sync::OwnedSemaphorePermit {
            self.service
                .blob_egress_budget
                .reserve(
                    i64::try_from(super::super::reads::BLOB_EGRESS_BYTE_BUDGET).expect("budget"),
                    &OperationCancellation::new(&RequestContext::unbounded()),
                    "test",
                )
                .await
                .expect("hold the whole egress budget")
        }

        fn session_claim(&self) -> Option<String> {
            lock(&self.service.sessions)
                .get(&self.session)
                .and_then(|session| session.lineage_claim_id.clone())
        }

        fn head(&self) -> i64 {
            rusqlite::Connection::open_with_flags(
                &self.db_path,
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .expect("engine db")
            .query_row(
                "SELECT head_update_seq FROM ydoc_docs WHERE path=?1",
                [REPLACED_PATH],
                |row| row.get(0),
            )
            .expect("the lineage head")
        }

        /// The earlier document's next edit is refused and records nothing.
        fn assert_earlier_edit_refused(&self, before: i64, refused: Result<Value, WireError>) {
            let refused = refused.expect_err("an edit on the earlier document");
            assert_eq!(refused.code, ErrorCode::InvalidParams);
            assert_eq!(refused.message, "ydoc-lineage-stale");
            assert_eq!(self.head(), before, "the refusal records nothing");
        }

        async fn close(self) {
            self.service
                .workspace_close(Some(self.handle))
                .await
                .expect("workspace close");
        }
    }

    /// An edit made on the earlier document waits behind the resync that
    /// moves the session to the replacement. The resync succeeds; the edit
    /// is still refused.
    #[tokio::test]
    async fn an_earlier_edit_queued_behind_a_replacing_resync_is_refused() {
        let fixture = ReplacedLineage::new("replaced-resync-queued").await;
        let held = fixture.hold_egress_budget().await;
        let resync = tokio::spawn(fixture.resync());
        // The resync holds the session while it waits for egress budget.
        let waiting = std::time::Instant::now();
        while fixture.session_claim().as_deref() != Some(fixture.replacement.as_str()) {
            assert!(
                waiting.elapsed() < Duration::from_secs(10),
                "the resync never moved the session"
            );
            tokio::task::yield_now().await;
        }
        let edit = fixture.earlier.plaintext_insert(4, " stale");
        let before = fixture.head();
        let record = tokio::spawn(fixture.record("earlier", Some(&fixture.earlier_claim), &edit));
        tokio::task::yield_now().await;
        assert!(!record.is_finished(), "the edit waits behind the resync");
        drop(held);
        let (resynced, egress) = resync
            .await
            .expect("resync task")
            .expect("the resync answers once its blob has budget");
        drop(egress);
        assert_eq!(resynced["lineageClaimId"], json!(fixture.replacement));
        let refused = record.await.expect("record task");
        fixture.assert_earlier_edit_refused(before, refused);
        fixture.close().await;
    }

    /// Before any resync, the session still holds the earlier claim, so the
    /// append's own lineage guard refuses the earlier edit. The editor then
    /// resyncs onto the replacement and edits that document. The edit records
    /// under the replacement and settles.
    #[tokio::test]
    async fn an_edit_on_the_replacement_records_and_settles() {
        let fixture = ReplacedLineage::new("replaced-resync-continues").await;
        let edit = fixture.earlier.plaintext_insert(4, " stale");
        let before = fixture.head();
        let refused = fixture
            .record("earlier", Some(&fixture.earlier_claim), &edit)
            .await;
        fixture.assert_earlier_edit_refused(before, refused);
        let (resynced, egress) = fixture.resync().await.expect("resync");
        assert_eq!(resynced["lineageClaimId"], json!(fixture.replacement));
        let winner = dohc_engine_collab::Ydoc::wire();
        winner
            .apply(&egress.bytes)
            .expect("the replacement's state");
        drop(egress);
        let edit = winner.plaintext_insert(4, " fresh");
        let recorded = fixture
            .record("winner", Some(&fixture.replacement), &edit)
            .await
            .expect("an edit on the replacement records");
        assert_eq!(recorded["lineageClaimId"], json!(fixture.replacement));
        let settled = fixture
            .service
            .ydoc_settle(
                &RequestContext::unbounded(),
                Some(fixture.handle.clone()),
                json!({ "sessionId": fixture.session }),
            )
            .await
            .expect("the replacement settles");
        assert_eq!(settled["content"], json!("base fresh"));
        fixture.close().await;
    }

    #[tokio::test]
    async fn owner_outbox_read_pages_fit_negotiated_frames_for_large_blobs_and_queues() {
        let scratch = ScratchDir::new().expect("scratch");
        let supervisor: &'static WorkspaceSupervisor =
            Box::leak(Box::new(WorkspaceSupervisor::new()));
        let service = EngineService::with_supervisor(supervisor);
        let workspace_id = "owner-outbox-paged-wire";
        let opened = service.workspace_open(&RequestContext::unbounded(), json!({
            "rootDir": scratch.path().to_string_lossy(), "workspaceId": workspace_id, "captureMode": "none",
        })).await.expect("workspace open");
        let handle: WorkspaceHandle =
            serde_json::from_value(opened["workspace"].clone()).expect("handle");
        let result = async {
            service
                .versions_ensure_main(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    json!({ "workspaceId": workspace_id }),
                )
                .await?;
            let mut params = owner_outbox_append_params(workspace_id, "page-0");
            params["baseUpdateBase64"] =
                json!(base64::engine::general_purpose::STANDARD.encode(vec![17; 1_200_000]));
            params["updateBase64"] =
                json!(base64::engine::general_purpose::STANDARD.encode(vec![23; 1_200_000]));
            params["limits"]["maxPendingBytes"] = json!(10_000_000);
            let binding: dohc_engine_collab::LiveObjectBinding =
                serde_json::from_value(params["binding"].clone())
                    .map_err(|_| WireError::new(ErrorCode::Internal, "invalid-fixture-binding"))?;
            let limits: OwnerYDocOutboxLimitsParams =
                serde_json::from_value(params["limits"].clone())
                    .map_err(|_| WireError::new(ErrorCode::Internal, "invalid-fixture-limits"))?;
            let first = service
                .owner_ydoc_outbox_append(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    params,
                )
                .await?;
            let id = first["outboxId"].clone();
            let outbox_id = id
                .as_str()
                .ok_or_else(|| WireError::new(ErrorCode::Internal, "missing-outbox-id"))?;
            let first_at_ms = first["oldestEntryAtMs"]
                .as_i64()
                .ok_or_else(|| WireError::new(ErrorCode::Internal, "missing-oldest-entry-time"))?;
            let open = service.open(Some(&handle))?;
            // Pin queue age while checking negotiated response frames.
            for index in 1..3 {
                let appended = open
                    .actor
                    .owner_ydoc_outbox_append(
                        workspace_id.into(),
                        dohc_engine_collab::OwnerOutboxAppendInput {
                            binding: binding.clone(),
                            base_update: vec![17; 1_200_000],
                            append_key: format!("page-{index}"),
                            update: vec![23 + index; 1_200_000],
                            limits: dohc_engine_collab::OwnerOutboxLimits {
                                max_pending_bytes: limits.max_pending_bytes,
                                max_pending_age_ms: limits.max_pending_age_ms,
                            },
                            created_at_ms: first_at_ms + i64::from(index),
                        },
                        CancellationToken::new(),
                    )
                    .await
                    .map_err(map_runtime)?
                    .map_err(map_owner_outbox)?;
                if appended.outbox_id != outbox_id
                    || appended.state != dohc_engine_collab::OwnerOutboxState::Active
                {
                    return Err(WireError::new(
                        ErrorCode::Internal,
                        "fixture-append-mismatch",
                    ));
                }
            }
            let ctx = RequestContext::unbounded().with_max_frame_bytes(1_048_576);
            let mut cursor = Value::Null;
            let mut pages = Vec::new();
            // Fixture-derived ceiling: four 1.2 MB blobs and four headers
            // need fewer than 32 pages at this negotiated frame size.
            for _ in 0..32 {
                let page = service
                    .owner_ydoc_outbox_read_pending(
                        &ctx,
                        Some(handle.clone()),
                        json!({ "outboxId": id, "cursor": cursor }),
                        dohc_engine_protocol::limits::MAX_WIRE_INTEGER,
                    )
                    .await?;
                cursor = page
                    .get("nextCursor")
                    .cloned()
                    .ok_or_else(|| WireError::new(ErrorCode::Internal, "missing-page-cursor"))?;
                pages.push(page);
                if cursor.is_null() {
                    return Ok::<_, WireError>(pages);
                }
            }
            Err(WireError::new(
                ErrorCode::Internal,
                "page-read-did-not-complete",
            ))
        }
        .await;
        service
            .workspace_close(Some(handle))
            .await
            .expect("workspace close");
        let pages = result.expect("complete paged read");
        let mut total_wire_bytes = 0;
        let mut base_pages = 0;
        let mut update_pages = 0;
        for page in pages {
            if page["part"] == "base" {
                base_pages += 1;
            }
            if page["part"] == "update" {
                update_pages += 1;
            }
            let envelope = dohc_engine_protocol::wire::Envelope::Response(Response {
                id: dohc_engine_protocol::limits::MAX_WIRE_INTEGER,
                result: page,
            });
            let bytes = serde_json::to_vec(&envelope).expect("wire response");
            assert!(
                bytes.len() <= 1_048_576,
                "actual response envelope exceeds negotiated frame"
            );
            total_wire_bytes += bytes.len();
        }
        assert!(total_wire_bytes > 1_048_576);
        assert!(base_pages >= 2, "one base must span pages");
        assert!(update_pages >= 6, "each update must span pages");
    }

    #[test]
    fn restore_fenced_discovery_pages_fit_the_actual_wire_envelope() {
        use dohc_engine_collab::owner_outbox::OwnerOutboxRestoreFenced;
        let params = owner_outbox_append_params("workspace", "append");
        let binding: dohc_engine_collab::LiveObjectBinding =
            serde_json::from_value(params["binding"].clone()).unwrap();
        let rows: Vec<_> = (0..3)
            .map(|index| OwnerOutboxRestoreFenced {
                outbox_id: format!("queue-{index}-\"\\"),
                binding: binding.clone(),
                pending_bytes: 12,
            })
            .collect();
        let id = dohc_engine_protocol::limits::MAX_WIRE_INTEGER;
        let wire_bytes = |result| {
            serde_json::to_vec(&dohc_engine_protocol::wire::Envelope::Response(Response {
                id,
                result,
            }))
            .unwrap()
            .len()
        };
        let budget = 256
            + serde_json::to_vec(&rows[0]).unwrap().len()
            + serde_json::to_vec(&rows[0].outbox_id).unwrap().len();
        let first = restore_fenced_page(rows.clone(), 3, budget).unwrap();
        assert_eq!(first["queues"].as_array().unwrap().len(), 1);
        assert_eq!(first["next"], rows[0].outbox_id);
        assert!(wire_bytes(first) <= budget);
        assert!(restore_fenced_page(rows.clone(), 3, budget - 1).is_err());
        let all = restore_fenced_page(rows, 64, usize::MAX).unwrap();
        assert_eq!(all["queues"].as_array().unwrap().len(), 3);
        assert!(all["next"].is_null());
        let empty = restore_fenced_page(Vec::new(), 64, budget).unwrap();
        assert_eq!(empty, json!({"queues": [], "next": null}));
    }

    #[tokio::test]
    async fn owner_outbox_queued_mutations_honor_embedded_cancellation_and_deadlines() {
        let scratch = ScratchDir::new().expect("scratch");
        let supervisor: &'static WorkspaceSupervisor =
            Box::leak(Box::new(WorkspaceSupervisor::new()));
        let service = EngineService::with_supervisor(supervisor);
        let workspace_id = "owner-outbox-cancelled-queue";
        let opened = service
            .workspace_open(
                &RequestContext::unbounded(),
                json!({
                    "rootDir": scratch.path().to_string_lossy(),
                    "workspaceId": workspace_id,
                    "captureMode": "none"
                }),
            )
            .await
            .expect("workspace open");
        let handle: WorkspaceHandle =
            serde_json::from_value(opened["workspace"].clone()).expect("workspace handle");
        service
            .versions_ensure_main(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({ "workspaceId": workspace_id }),
            )
            .await
            .expect("ensure durable main version");
        let open = service.open(Some(&handle)).expect("open workspace");
        let held = Arc::clone(&open.session_ops).lock_owned().await;
        let mut outcomes = Vec::new();
        for deadline in [false, true] {
            for method in ["append", "acknowledge", "quarantine"] {
                let mut ctx = RequestContext::unbounded();
                if deadline {
                    ctx.deadline = Some(std::time::Instant::now());
                }
                let pending = async {
                    match method {
                        "append" => {
                            service
                                .owner_ydoc_outbox_append(
                                    &ctx,
                                    Some(handle.clone()),
                                    owner_outbox_append_params(workspace_id, "cancelled-append"),
                                )
                                .await
                        }
                        "acknowledge" => {
                            service
                                .owner_ydoc_outbox_acknowledge(
                                    &ctx,
                                    Some(handle.clone()),
                                    json!({ "outboxId": "not-enqueued", "receipts": [{
                                        "deliveryId": "delivery-1", "updateDigest": "0".repeat(64),
                                        "journalCursor": 1, "acceptingHostEpoch": 1
                                    }] }),
                                )
                                .await
                        }
                        _ => {
                            service
                                .owner_ydoc_outbox_quarantine(
                                    &ctx,
                                    Some(handle.clone()),
                                    json!({ "outboxId": "not-enqueued", "reason": "test" }),
                                )
                                .await
                        }
                    }
                };
                tokio::pin!(pending);
                let was_pending = std::future::poll_fn(|cx| {
                    std::task::Poll::Ready(
                        std::future::Future::poll(pending.as_mut(), cx).is_pending(),
                    )
                })
                .await;
                if !deadline {
                    ctx.cancel.cancel();
                }
                let outcome = if was_pending {
                    Some(tokio::time::timeout(Duration::from_secs(10), pending).await)
                } else {
                    None
                };
                outcomes.push((method, deadline, outcome));
            }
        }
        let read_ctx = RequestContext::unbounded();
        read_ctx.cancel.cancel();
        let cancelled_read = service
            .owner_ydoc_outbox_read_pending(
                &read_ctx,
                Some(handle.clone()),
                json!({ "outboxId": "not-enqueued" }),
                1,
            )
            .await;
        drop(held);
        service
            .workspace_close(Some(handle))
            .await
            .expect("workspace close");
        for (method, deadline, outcome) in outcomes {
            let error = outcome
                .expect("mutation must first wait behind the held session barrier")
                .expect("interruption must release the wait while the barrier remains held")
                .expect_err("queued mutation must not commit");
            assert_eq!(
                error.code,
                if deadline {
                    ErrorCode::DeadlineExceeded
                } else {
                    ErrorCode::Cancelled
                },
                "{method}, deadline={deadline}"
            );
        }
        assert_eq!(
            cancelled_read
                .expect_err("cancelled read must not start")
                .code,
            ErrorCode::Cancelled
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn owner_outbox_append_cannot_commit_after_close_wins_the_session_barrier() {
        // MUTATION: bypass the actor with EngineStore::open after the session_ops
        // barrier -> the paused append reopens engine.db and commits after close.
        let scratch = ScratchDir::new().expect("scratch");
        let db_path = scratch.path().join(".dohc/engine/engine.db");
        let supervisor: &'static WorkspaceSupervisor =
            Box::leak(Box::new(WorkspaceSupervisor::new()));
        let reached = Arc::new(tokio::sync::Notify::new());
        let release = Arc::new(tokio::sync::Notify::new());
        let mut service = EngineService::with_supervisor(supervisor);
        service.owner_outbox_append_probe = Some((
            Arc::clone(&reached),
            Arc::clone(&release),
            Arc::new(std::sync::atomic::AtomicBool::new(true)),
        ));
        let service = Arc::new(service);
        let opened = service
            .workspace_open(
                &RequestContext::unbounded(),
                json!({
                    "rootDir": scratch.path().to_string_lossy(),
                    "workspaceId": "owner-outbox-close-race",
                    "captureMode": "none"
                }),
            )
            .await
            .expect("workspace open");
        let handle: WorkspaceHandle =
            serde_json::from_value(opened["workspace"].clone()).expect("workspace handle");
        service
            .versions_ensure_main(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                json!({ "workspaceId": "owner-outbox-close-race" }),
            )
            .await
            .expect("ensure durable main version");

        let appending_service = Arc::clone(&service);
        let appending_handle = handle.clone();
        let appending = tokio::spawn(async move {
            appending_service
                .owner_ydoc_outbox_append(
                    &RequestContext::unbounded(),
                    Some(appending_handle),
                    owner_outbox_append_params("owner-outbox-close-race", "append-after-close"),
                )
                .await
        });
        reached.notified().await;
        service
            .workspace_close(Some(handle))
            .await
            .expect("workspace close");
        release.notify_one();

        let error = appending
            .await
            .expect("append task")
            .expect_err("a stale append must not survive workspace close");
        assert_eq!(error.code, ErrorCode::WorkspaceUnavailable);
        let store = dohc_engine_storage::EngineStore::open_read_only(&db_path)
            .expect("read closed workspace store");
        let entries = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM owner_ydoc_outbox_entries",
                    [],
                    |row| row.get::<_, i64>(0),
                )
            })
            .expect("outbox entry count");
        assert_eq!(entries, 0, "close must leave no post-teardown mutation");
    }
}
