//! A live document session: one editor's Y.Doc on one note, from open to
//! close. This module keeps a session's rules: one session per note (its
//! lease), the lineage claim bound to that lease, a seed only as a lineage's
//! first update, one queued author settle at a time, and the file writes a
//! drain of pulled edits leaves owed. The `ydoc.*` handlers decode a request,
//! take the workspace's [`SessionTurn`], call one operation, and encode its
//! answer.

use crate::EngineService;
use crate::capture_driver;
use crate::capture_sink::SelfWriteSuppression;
use crate::events::emit_automation_claimed;
use crate::lock;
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
use crate::rpc::workspace::OpenWorkspace;
use crate::rpc::ydoc::YdocOpenParams;
use crate::rpc::ydoc::YdocRecordUpdateParams;
use base64::Engine as _;
use dohc_engine_collab::CollabError;
use dohc_engine_collab::ContentKind;
use dohc_engine_collab::DocKey;
use dohc_engine_collab::Lease;
use dohc_engine_collab::OwnerOutboxAppendResult;
use dohc_engine_collab::Regime;
use dohc_engine_collab::markdown_write_safety::MarkdownConversionConsent;
use dohc_engine_collab::owner_outbox::draft::OwnerDraftDescriptor;
use dohc_engine_protocol::error::ErrorCode;
use dohc_engine_protocol::error::WireError;
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_protocol::wire::WorkspaceHandle;
use dohc_engine_runtime::CancellationToken;
use dohc_engine_runtime::NoFaults;
use dohc_engine_runtime::RuntimeError;
use dohc_engine_runtime::YdocAppend;
use dohc_engine_runtime::YdocOpenState;
use dohc_engine_runtime::YdocSettleOutcome;
use dohc_engine_runtime::YdocSettlement;
use dohc_engine_runtime::actor::YdocCloseMaterialization;
use dohc_engine_runtime::actor::YdocResyncState;
use dohc_engine_runtime::actor::YdocSeedMaterialization;
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::sync::OwnedMutexGuard;
use tokio::sync::OwnedSemaphorePermit;

const AUTHOR_SETTLEMENT_RETRY_DELAY: Duration = Duration::from_secs(5);

type Sessions = Arc<Mutex<HashMap<String, YdocSession>>>;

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

    /// Whether the queued author settle is held until the session's inputs
    /// change.
    #[cfg(test)]
    pub(super) fn author_settlement_held(&self) -> bool {
        self.author_settlement.held
    }

    /// Whether no queued author settle is running or waiting to retry.
    #[cfg(test)]
    pub(super) fn author_settlement_idle(&self) -> bool {
        !self.author_settlement.queued && self.author_settlement.retry_after.is_none()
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

/// A workspace's turn at its live sessions: its handle, the open workspace,
/// and the workspace's `session_ops` gate, held until the turn drops. Every
/// session operation takes one. Open, record, and close move it into the
/// task that must finish after their request is dropped.
pub(super) struct SessionTurn {
    handle: WorkspaceHandle,
    open: Arc<OpenWorkspace>,
    _gate: OwnedMutexGuard<()>,
}

impl SessionTurn {
    pub(super) fn handle(&self) -> &WorkspaceHandle {
        &self.handle
    }
}

/// An admitted open: the session and what its answer carries.
pub(super) struct Opened {
    pub(super) session_id: String,
    pub(super) path: String,
    /// The open's state, with its first update and seed moved to the fields
    /// below.
    pub(super) state: YdocOpenState,
    pub(super) owner_draft: Option<OwnerDraftDescriptor>,
    pub(super) seed_schema_version: Option<u8>,
    pub(super) seed_content: Option<String>,
    pub(super) seed_blob_sha256: Option<String>,
    pub(super) initial_update: Vec<u8>,
    pub(super) byte_permit: OwnedSemaphorePermit,
}

/// Where a recorded update went.
pub(super) enum Recorded {
    /// Into the note's owner draft.
    Draft {
        lineage_claim_id: Option<String>,
        append: OwnerOutboxAppendResult,
    },
    /// Into the note's lineage.
    Lineage(Box<YdocAppend>),
}

/// A resynced session's state and the budget for its blob.
pub(super) struct Resynced {
    pub(super) state: YdocResyncState,
    pub(super) owner_draft: Option<OwnerDraftDescriptor>,
    pub(super) byte_permit: OwnedSemaphorePermit,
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

/// Keep scene-open exclusion owned by the detached completion: a queued
/// actor command still runs after its caller is dropped. The request
/// waits for it, since materialization ignores cancellation once queued.
async fn complete_scene_seed_materialization<Held: Send + 'static>(
    materialization: impl std::future::Future<Output = Result<YdocSeedMaterialization, RuntimeError>>
    + Send
    + 'static,
    held: Held,
) -> Result<(YdocSeedMaterialization, Held), WireError> {
    let (materialization, held) = tokio::spawn(async move {
        let materialization = materialization.await;
        (materialization, held)
    })
    .await
    .map_err(|_| {
        WireError::new(
            ErrorCode::Internal,
            "ydoc scene asset materialization task failed",
        )
    })?;
    Ok((materialization.map_err(map_runtime)?, held))
}

impl EngineService {
    /// Wait for the workspace's turn at its live sessions.
    pub(super) async fn session_turn(
        &self,
        handle: Option<&WorkspaceHandle>,
        cancellation: &OperationCancellation,
        operation: &str,
    ) -> Result<SessionTurn, WireError> {
        let handle = handle.ok_or_else(workspace_unavailable)?;
        let open = self.open(Some(handle))?;
        let gate = self
            .mutation_session_guard(&open, cancellation, operation)
            .await?;
        Ok(SessionTurn {
            handle: handle.clone(),
            open,
            _gate: gate,
        })
    }

    /// A new session id, unique to this service's run.
    pub(super) fn next_session_id(&self) -> String {
        let sequence = self
            .next_session
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        format!("ydoc-{}-{sequence:016x}", self.session_epoch)
    }

    /// Open a session on the note at `params.path`, or refuse with no
    /// session. The answer's blob has its egress budget before the session
    /// exists.
    pub(super) async fn live_open(
        &self,
        ctx: &RequestContext,
        turn: SessionTurn,
        params: YdocOpenParams,
        requested_kind: Option<ContentKind>,
    ) -> Result<Opened, WireError> {
        let cancellation = OperationCancellation::new(ctx);
        let open = Arc::clone(&turn.open);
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
            self.configured_ordinary_workspace(ctx, &turn.handle)?;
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
            .map_err(map_ydoc_open_runtime)?;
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
        let (turn, lease) = if state.seed_materialization_jobs.is_empty() {
            (turn, lease)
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
            let (materialization, held) =
                complete_scene_seed_materialization(materialization, (turn, lease)).await?;
            if !materialization.materialized {
                return Err(scene_seed_materialization_error(materialization));
            }
            held
        };
        let session_id = self.next_session_id();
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
            self.write_owed(&open, state.key.clone(), "open").await;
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
        let initial_update = std::mem::take(&mut state.initial_update);
        let byte_permit = self
            .blob_egress_budget
            .reserve_landed(
                i64::try_from(initial_update.len())
                    .map_err(|_| WireError::new(ErrorCode::Internal, "state-corrupt"))?,
                budget_until,
            )
            .await?;
        // A seed past the in-band cap cannot cross the wire as one string. The
        // client reads it as a blob when it accepts a seed that large. A
        // client that can't seed can't edit, so a larger seed refuses the open.
        let (seed_content, seed_blob_sha256) = match state.seed_content.take() {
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
        lease
            .bind_claim(state.lineage_claim_id.as_deref())
            .map_err(|error| map_runtime(RuntimeError::Collab(error)))?;
        lock(&self.sessions).insert(
            session_id.clone(),
            YdocSession {
                conversion_consent,
                owner_draft: owner_draft.clone(),
                workspace: turn.handle.clone(),
                key: state.key.clone(),
                path: params.path.clone(),
                content_kind: state.content_kind,
                regime: state.regime,
                lineage_claim_id: state.lineage_claim_id.clone(),
                restore_generation: state.restore_generation,
                activation_id: None,
                lineage_absent: !state.lineage_existing,
                first_update_pending: !state.lineage_existing,
                author_settlement: AuthorSettlementQueue::default(),
                last_settled_sha: None,
                open_head_sha,
                owner_seed_source: state.owner_seed_source.take().map(|mut source| {
                    source.require_exact = params.require_exact_seed;
                    source
                }),
                _lease: lease,
            },
        );
        drop(turn);
        Ok(Opened {
            session_id,
            path: params.path,
            state,
            owner_draft,
            seed_schema_version,
            seed_content,
            seed_blob_sha256,
            initial_update,
            byte_permit,
        })
    }

    /// Record one update from the session's editor, into the note's lineage
    /// or, when the note has an owner draft, into that draft.
    pub(super) async fn live_record(
        &self,
        turn: SessionTurn,
        mut params: YdocRecordUpdateParams,
        idempotency_key: Option<String>,
        cancellation: &OperationCancellation,
    ) -> Result<Recorded, WireError> {
        let (open, session) = self.ydoc_session(Some(&turn.handle), &params.session_id)?;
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
            let reservation = self.reserve_owner_delivery(cancellation).await?;
            let append = tokio::spawn(async move {
                let _turn = turn;
                actor
                    .owner_ydoc_append_draft(workspace, input, token, reservation)
                    .await
            })
            .await
            .map_err(|_| WireError::new(ErrorCode::Internal, "ydoc record task failed"))?
            .map_err(map_runtime)?
            .map_err(map_owner_outbox)?;
            return Ok(Recorded::Draft {
                lineage_claim_id: session.lineage_claim_id,
                append,
            });
        }
        // The record and the first-seed flag transition run in a spawned
        // task: if the seed commits but a deadline/cancel drops this future
        // before the post-await assignment, the session would keep
        // `first_update_pending` and send its next distinct edit with
        // `require_empty_lineage = true` — a spurious
        // seed-onto-existing-lineage quarantine for a healthy session. The
        // spawned task runs to completion regardless of this future.
        let sessions = Arc::clone(&self.sessions);
        let session_id = params.session_id.clone();
        let actor = open.actor.clone();
        let now = now_ms()?;
        let token = cancellation.token();
        let settle_open = Arc::clone(&open);
        let settle_writes = Arc::new(self.self_writes.scoped(&open.root));
        let record_task = tokio::spawn(async move {
            let _turn = turn;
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
                tokio::spawn(settle_queued(
                    sessions,
                    settle_open,
                    session_id,
                    settle_writes,
                ));
            }
            outcome
        });
        let outcome = record_task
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
            })?;
        if let Some(declined) = &outcome.sharing_declined {
            eprintln!("engine: {declined}");
        }
        // Post-commit: the append transaction already holds the automation
        // claims it inserted (pending, or failed `chain-stopped` at the depth cap).
        emit_automation_claimed(&self.events, &open.workspace_id, &outcome.automation_claims);
        Ok(Recorded::Lineage(Box::new(outcome)))
    }

    /// Settle the session's note: write its Markdown and commit a moment.
    /// With `lossy_source`, the editor consents to a lossy conversion of the
    /// file whose bytes have that digest.
    pub(super) async fn live_settle(
        &self,
        turn: &SessionTurn,
        session_id: &str,
        lossy_source: Option<String>,
        cancellation: &OperationCancellation,
    ) -> Result<YdocSettlement, WireError> {
        if let Some(source) = lossy_source {
            let (open, view) = self.ydoc_session(Some(&turn.handle), session_id)?;
            let consent = open
                .actor
                .ydoc_conversion_consent(
                    view.key,
                    view.path,
                    session_id.to_owned(),
                    view.lineage_claim_id,
                    view.restore_generation,
                    source,
                    cancellation.token(),
                )
                .await
                .map_err(map_runtime)?;
            let mut sessions = lock(&self.sessions);
            let session = sessions.get_mut(session_id).ok_or_else(|| {
                WireError::new(ErrorCode::InvalidParams, "ydoc-session-not-found")
            })?;
            session.conversion_consent = Some(consent);
        }
        if let Some(session) = lock(&self.sessions).get_mut(session_id) {
            session.author_settlement.changed_inputs();
        }
        self.settle_session(turn, session_id, cancellation).await
    }

    /// Settle against the head the session last saw. Pulled edits drained by
    /// the settle refuse it with `ydoc-remote-updates-pending`, after their
    /// owed file writes are replayed.
    pub(super) async fn settle_session(
        &self,
        turn: &SessionTurn,
        session_id: &str,
        cancellation: &OperationCancellation,
    ) -> Result<YdocSettlement, WireError> {
        let (open, session) = self.ydoc_session(Some(&turn.handle), session_id)?;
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
            YdocSettleOutcome::Settled(settlement) => *settlement,
            // A distinct wire message the client acts on: remote edits
            // drained under this session's lease mean the client's doc is
            // behind — it must resync (which returns the full drained
            // state) and settle again.
            YdocSettleOutcome::RemoteUpdatesPending { .. } => {
                if session.owner_draft.is_none() && session.restore_generation.is_none() {
                    self.write_owed(&open, session.key, "settle").await;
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
        Ok(settled)
    }

    /// Bring the session's editor up to the note's stored state: the drained
    /// lineage, or the owner draft when the note has one. The session moves
    /// to the claim the state carries. The answer's blob has its egress
    /// budget before this returns.
    pub(super) async fn live_resync(
        &self,
        ctx: &RequestContext,
        turn: &SessionTurn,
        session_id: &str,
        cancellation: &OperationCancellation,
    ) -> Result<Resynced, WireError> {
        let (open, session) = self.ydoc_session(Some(&turn.handle), session_id)?;
        let (draft, _draft_reservation) = self
            .ydoc_editor_draft(&open, &session.key, cancellation, cancellation)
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
                YdocResyncState {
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
        if let Some(session) = lock(&self.sessions).get_mut(session_id) {
            session
                .set_lineage_claim(state.lineage_claim_id.clone())
                .map_err(|error| map_runtime(RuntimeError::Collab(error)))?;
            session.owner_draft = owner_draft.clone();
        }
        if owner_draft.is_none() && session.restore_generation.is_none() {
            self.write_owed(&open, session.key, "resync").await;
        }
        // The resync committed the document's pulled edits, so it runs to its
        // answer, its blob included. If the blob cannot have its egress budget
        // by the deadline, the resync answers OVERLOADED and keeps the
        // session: the edits are stored, so the next resync delivers them.
        let byte_permit = self
            .blob_egress_budget
            .reserve_landed(
                i64::try_from(state.initial_update.len())
                    .map_err(|_| WireError::new(ErrorCode::Internal, "state-corrupt"))?,
                landed_wait_until(ctx),
            )
            .await?;
        Ok(Resynced {
            state,
            owner_draft,
            byte_permit,
        })
    }

    /// End one session without settling and without pruning: the entry — and
    /// with it the lease — is dropped, and the durable lineage is left exactly
    /// as it stands. This is the per-session form of what `workspace.close`
    /// does to every session, and it is the only exit for a session that can
    /// neither settle (nothing may write this artifact) nor prune (the guard
    /// refuses while no artifact holds the CRDT's bytes). Nothing is discarded,
    /// so the next open resurrects the lineage with its edits.
    pub(super) fn live_evict(&self, turn: &SessionTurn, session_id: &str) -> Result<(), WireError> {
        // Refuse an unknown id for the same reason `ydoc.close` does: a caller
        // holding a session the daemon does not have must learn that, not read
        // a success. The removal below is the whole operation — no await, no
        // actor round trip — so no cancellation can land between the two.
        self.ydoc_session(Some(&turn.handle), session_id)?;
        lock(&self.sessions).remove(session_id);
        Ok(())
    }

    /// Replay the writes a live note owes its file. One that does not land
    /// stays owed, and the editor's settle or close reports it.
    async fn write_owed(&self, open: &OpenWorkspace, key: DocKey, after: &str) {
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
}

/// The author settle a record queued. It waits for the workspace's turn
/// itself, never drains pulled edits, and replays no owed writes. A failure
/// waits [`AUTHOR_SETTLEMENT_RETRY_DELAY`] before the next record queues
/// another; a held Markdown write waits for the session's inputs to change.
async fn settle_queued(
    sessions: Sessions,
    open: Arc<OpenWorkspace>,
    session_id: String,
    self_writes: Arc<SelfWriteSuppression>,
) {
    let _serial = open.session_ops.lock().await;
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
    let Some((key, path, kind, lineage, head, restore, consent)) = pending else {
        return;
    };
    let settle_now = match now_ms() {
        Ok(now) => now,
        Err(error) => {
            eprintln!("engine: queued author coverage settlement clock failed: {error}");
            if let Some(session) = lock(&sessions).get_mut(&session_id) {
                session.author_settlement.finish(true, Instant::now());
            }
            return;
        }
    };
    let failed = match open
        .actor
        .ydoc_settle_queued(
            open.root.clone(),
            key,
            path,
            kind,
            lineage,
            head,
            session_id.clone(),
            self_writes,
            settle_now,
            Arc::new(NoFaults),
            CancellationToken::new(),
            restore,
            consent,
        )
        .await
    {
        Ok(YdocSettleOutcome::Settled(settled)) => {
            if settled.collection_reconcile_required {
                open.request_collection_reconcile();
            }
            if let Some(session) = lock(&sessions).get_mut(&session_id) {
                session.last_settled_sha = Some(settled.sha256.clone());
            }
            false
        }
        Ok(YdocSettleOutcome::RemoteUpdatesPending { .. }) => true,
        Err(error @ RuntimeError::MarkdownWriteHeld { .. }) => {
            eprintln!("engine: queued author coverage settlement held: {error}");
            if let Some(session) = lock(&sessions).get_mut(&session_id) {
                session.author_settlement.hold();
            }
            return;
        }
        Err(error) => {
            eprintln!("engine: queued author coverage settlement failed: {error}");
            true
        }
    };
    if let Some(session) = lock(&sessions).get_mut(&session_id) {
        session.author_settlement.finish(failed, Instant::now());
    }
}

#[cfg(test)]
#[path = "live_session_tests.rs"]
mod tests;
