use super::error::{map_runtime, workspace_unavailable};
use super::workspace::{OpenWorkspace, WorkspaceOpenMode};
use crate::{EngineService, lock};
use dohc_engine_collab::DocKey;
use dohc_engine_collab::live_object_binding::LiveObjectBinding;
use dohc_engine_collab::live_update_application::{
    AdmittedLiveUpdate, ApplicationError, ApplicationHostCoordinate, ApplicationResult,
    BootstrapResult, LiveApplicationBootstrap, RetiredActivations, UnloadPending,
};
use dohc_engine_protocol::cancel::CancelSignal;
use dohc_engine_protocol::error::{ErrorCode, WireError};
use dohc_engine_protocol::transport::{
    ConnectionHandle, ConnectionResource, OutputGuard, RequestContext, ServiceResponse,
};
use dohc_engine_protocol::wire::{Request, Response, WorkspaceHandle};
use dohc_engine_runtime::actor::{ActorLiveApplicationHandle, ActorLiveApplicationOwner};
use dohc_engine_storage::NoFaults;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Instant;
pub(crate) mod sync;

fn forwarded_owner_consent(
    sessions: &Mutex<HashMap<String, super::live_session::YdocSession>>,
    workspace: Option<&WorkspaceHandle>,
    binding: &LiveObjectBinding,
    session_id: Option<&str>,
) -> Option<Arc<dohc_engine_collab::markdown_write_safety::MarkdownConversionConsent>> {
    lock(sessions)
        .get(session_id?)
        .filter(|session| {
            workspace == Some(&session.workspace)
                && session.key.workspace_id == binding.workspace_id
                && session.key.version_id == binding.main_version_id
                && session.key.object_id == binding.object_id
                && session.lineage_claim_id.as_deref() == Some(binding.lineage_claim_id.as_str())
                && session.restore_generation.unwrap_or(0) == binding.restore_fence_generation
        })
        .and_then(|session| session.conversion_consent.clone())
        .filter(|consent| !consent.is_consumed())
}

#[cfg(test)]
#[path = "markdown_owner_consent_tests.rs"]
mod markdown_owner_consent_tests;

/// Explicit host provisioning for the private admitted-update path.
#[doc(hidden)]
pub struct LiveApplicationHostConfig {
    pub workspace: WorkspaceHandle,
    pub namespace: String,
    pub coordinate: ApplicationHostCoordinate,
    pub max_registrations: usize,
}

pub(crate) struct Host {
    output_fence: Mutex<Vec<Weak<Registration>>>,
    retired: CancelSignal,
    open: Arc<OpenWorkspace>,
    connection: ConnectionHandle,
    owner: ActorLiveApplicationOwner,
    /// The activations a retirement tore down; shared with `owner`.
    retired_activations: RetiredActivations,
    namespace: String,
    coordinate: ApplicationHostCoordinate,
    max_registrations: usize,
}

impl std::fmt::Debug for Host {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveApplicationHost")
            .finish_non_exhaustive()
    }
}

impl ConnectionResource for Host {
    fn retire(&self) {
        let registrations = lock(&self.output_fence);
        self.retired.cancel();
        for registration in registrations.iter().filter_map(Weak::upgrade) {
            registration.retired.cancel();
        }
        self.owner.retire();
    }
}

impl Host {
    fn current(&self, connection: &ConnectionHandle) -> bool {
        self.connection.same_connection(connection)
            && self.connection.is_current()
            && self.owner.is_current()
    }

    fn retired_activations(&self) -> RetiredActivations {
        self.retired_activations.clone()
    }
}

pub(crate) struct Registration {
    host: Arc<Host>,
    handle: ActorLiveApplicationHandle,
    object_id: String,
    binding: LiveObjectBinding,
    retired: CancelSignal,
}

impl Registration {
    /// The activation this registration serves, as its native registration
    /// resolved it, including one its adoption made.
    pub(crate) fn activation_id(&self) -> Option<String> {
        self.handle.activation_id()
    }
}

#[derive(Default)]
pub(crate) struct Registry {
    hosts: HashMap<WorkspaceHandle, Arc<Host>>,
    registrations: HashMap<u64, Arc<Registration>>,
    next_registration: u64,
}

impl Registry {
    /// True for an empty registry: a configured host may run with no workspace.
    pub(super) fn hosts_current(&self, connection: &ConnectionHandle) -> bool {
        self.hosts.values().all(|host| host.current(connection))
    }

    pub(super) fn has_host(&self, workspace: &WorkspaceHandle) -> bool {
        self.hosts.contains_key(workspace)
    }

    /// The activations the workspace's host retired, once it has a host.
    pub(super) fn retired_activations(
        &self,
        workspace: &WorkspaceHandle,
    ) -> Option<RetiredActivations> {
        self.hosts
            .get(workspace)
            .map(|host| host.retired_activations())
    }

    pub(crate) fn retire_workspace(&mut self, workspace: &Arc<OpenWorkspace>) {
        self.hosts.retain(|_, host| {
            if Arc::ptr_eq(&host.open, workspace) {
                host.retire();
                false
            } else {
                true
            }
        });
        self.registrations
            .retain(|_, registration| !Arc::ptr_eq(&registration.host.open, workspace));
    }
}

/// Owned input; only the provisioned ingress can construct one.
#[doc(hidden)]
#[derive(Clone)]
pub enum LiveApplicationInput {
    Replica(Box<super::replica::ReplicaInput>),
    Admitted(Box<AdmittedApplicationInput>),
    Owner(Box<super::owner_delivery::OwnerInput>),
}

#[doc(hidden)]
#[derive(Clone)]
pub struct AdmittedApplicationInput {
    pub(crate) registration: Arc<Registration>,
    pub(crate) operation: LiveApplicationOperation,
    pub(crate) reservation: Arc<dyn Send + Sync>,
    pub(crate) working_reserve_bytes: usize,
}

#[derive(Clone)]
pub(crate) enum LiveApplicationOperation {
    SyncOpen(
        Vec<u8>,
        dohc_engine_collab::live_update_application::AppliedSyncPolicy,
    ),
    Apply(AdmittedLiveUpdate),
    Bootstrap(LiveApplicationBootstrap, Vec<u8>),
    AdoptOwner {
        registration_id: u64,
        session_id: String,
        cut: dohc_engine_collab::live_update_application::OwnerAdoptionCut,
        max_bytes: usize,
        max_events: usize,
    },
}

struct ApplicationOutputGuard {
    registration: Arc<Registration>,
    /// The activation the guarded output belongs to.
    activation_id: Option<String>,
    cancel: CancelSignal,
    deadline: Option<Instant>,
    reservation: Mutex<Option<Arc<dyn Send + Sync>>>,
}

struct RetireOnCancellation(Option<Arc<Host>>);
impl Drop for RetireOnCancellation {
    fn drop(&mut self) {
        if let Some(host) = &self.0 {
            host.retire();
        }
    }
}

/// Output a workspace's live host answers, withheld once the host retires:
/// its connection ends or its workspace detaches.
#[derive(Debug)]
struct HostOutputGuard {
    host: Arc<Host>,
    cancel: CancelSignal,
    deadline: Option<Instant>,
    /// A read's answer, which has no side effect, so its caller is told
    /// when it is cancelled, expires, or its host retires, rather than left
    /// waiting, for as long as its connection lasts.
    read: bool,
}

impl OutputGuard for HostOutputGuard {
    fn cancel_signal(&self) -> CancelSignal {
        self.cancel.clone()
    }
    fn retirement_signal(&self) -> CancelSignal {
        self.host.retired.clone()
    }
    fn deadline(&self) -> Option<Instant> {
        self.deadline
    }
    fn is_current_ignoring_cancel(&self) -> bool {
        self.host.current(&self.host.connection)
            && self
                .deadline
                .is_none_or(|deadline| Instant::now() < deadline)
    }
    fn with_current(&self, cancellable: bool, action: &mut dyn FnMut()) -> bool {
        let _fence = lock(&self.host.output_fence);
        if !self.is_current_ignoring_cancel() || (cancellable && self.cancel.is_cancelled()) {
            return false;
        }
        action();
        true
    }
    fn with_unretired(&self, action: &mut dyn FnMut()) -> bool {
        let _fence = lock(&self.host.output_fence);
        if !self.host.current(&self.host.connection) {
            return false;
        }
        action();
        true
    }
    fn withheld_error(&self) -> Option<WireError> {
        if !self.read || !self.host.connection.is_current() {
            return None;
        }
        // `retire` cancels `retired` before it retires the owner, so check both.
        if self.host.retired.is_cancelled() || !self.host.current(&self.host.connection) {
            return Some(WireError::new(
                ErrorCode::WorkspaceUnavailable,
                "held document answer retired",
            ));
        }
        if self
            .deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
        {
            return Some(WireError::new(
                ErrorCode::DeadlineExceeded,
                "held document answer deadline elapsed",
            ));
        }
        self.cancel
            .is_cancelled()
            .then(|| WireError::new(ErrorCode::Cancelled, "held document answer cancelled"))
    }
}

impl std::fmt::Debug for ApplicationOutputGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ApplicationOutputGuard")
            .field("activation_id", &self.activation_id)
            .finish_non_exhaustive()
    }
}

impl OutputGuard for ApplicationOutputGuard {
    fn cancel_signal(&self) -> CancelSignal {
        self.cancel.clone()
    }
    fn retirement_signal(&self) -> CancelSignal {
        self.registration.retired.clone()
    }
    fn with_current(&self, cancellable: bool, action: &mut dyn FnMut()) -> bool {
        let _fence = lock(&self.registration.host.output_fence);
        if !self.is_current_ignoring_cancel() || (cancellable && self.cancel.is_cancelled()) {
            return false;
        }
        action();
        true
    }
    fn deadline(&self) -> Option<Instant> {
        self.deadline
    }
    fn is_current_ignoring_cancel(&self) -> bool {
        let host = &self.registration.host;
        host.current(&host.connection)
            && !self.registration.retired.is_cancelled()
            && !self
                .activation_id
                .as_deref()
                .is_some_and(|id| host.retired_activations.contains(id))
            && self
                .deadline
                .is_none_or(|deadline| Instant::now() < deadline)
    }
    fn release(&self) {
        lock(&self.reservation).take();
    }
}

fn map_application_read(error: dohc_engine_runtime::RuntimeError) -> WireError {
    match error {
        dohc_engine_runtime::RuntimeError::LiveApplication(
            dohc_engine_collab::live_update_application::ApplicationError::Interrupted,
        ) => workspace_unavailable(),
        other => map_runtime(other),
    }
}

/// A settlement or fence that is stopped after it lands has its answer
/// withheld, so only the caller's own deadline can end the caller's wait.
fn require_caller_deadline(request: &Request) -> Result<(), WireError> {
    if request.deadline_ms.is_none() {
        return Err(WireError::new(
            ErrorCode::InvalidParams,
            "live-deadline-required",
        ));
    }
    Ok(())
}

/// The binding's queue: its ID, pending bytes, state and granted Try again.
type OwnerOutboxRow = (String, i64, String, Option<String>);

/// The outbox at the registration's exact binding. A succession leaves
/// retired outboxes at earlier paths of the same generation, so path and
/// selectors decide which one owner deliveries come from.
fn read_owner_outbox(
    conn: &rusqlite::Connection,
    binding: &LiveObjectBinding,
) -> Result<Option<OwnerOutboxRow>, dohc_engine_storage::StorageError> {
    use rusqlite::OptionalExtension;
    let selectors = serde_json::to_string(&binding.selector_paths)
        .map_err(dohc_engine_storage::StorageError::persist_public)?;
    conn.query_row(
        "SELECT outbox_id,pending_bytes,state,retry_delivery_id FROM owner_ydoc_outboxes WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3 AND lineage_claim_id=?4 AND current_path=?5 AND selector_paths_json=?6 AND restore_fence_generation=?7",
        rusqlite::params![binding.workspace_id,binding.main_version_id,binding.object_id,binding.lineage_claim_id,binding.current_path,selectors,binding.restore_fence_generation],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
    )
    .optional()
    .map_err(dohc_engine_storage::StorageError::persist_public)
}

impl EngineService {
    /// A guard for a read `workspace`'s live host answers on `ctx`'s behalf.
    pub(super) fn live_host_read_guard(
        &self,
        ctx: &RequestContext,
        workspace: &WorkspaceHandle,
    ) -> Result<Arc<dyn OutputGuard>, WireError> {
        let host = lock(&self.live_applications)
            .hosts
            .get(workspace)
            .cloned()
            .ok_or_else(workspace_unavailable)?;
        let guard = HostOutputGuard {
            host,
            cancel: ctx.cancel.clone(),
            deadline: ctx.deadline,
            read: true,
        };
        if !guard.is_current() {
            return Err(workspace_unavailable());
        }
        Ok(Arc::new(guard))
    }

    pub(super) async fn live_application_ack(
        &self,
        ctx: RequestContext,
        request: Request,
    ) -> Result<ServiceResponse, WireError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Params {
            registration_id: u64,
            delivery_id: String,
            update_digest: String,
        }
        let params: Params = serde_json::from_value(request.params).map_err(|_| {
            WireError::new(ErrorCode::InvalidParams, "invalid application ACK request")
        })?;
        let identity = dohc_engine_collab::live_update_application::LiveApplicationAckIdentity {
            delivery_id: params.delivery_id,
            update_digest: params.update_digest,
        };
        identity.validate().map_err(|_| {
            WireError::new(ErrorCode::InvalidParams, "invalid application ACK identity")
        })?;
        let connection = ctx.connection.as_ref().ok_or_else(workspace_unavailable)?;
        let registration = self.live_application_registration(
            connection,
            request.workspace.as_ref(),
            params.registration_id,
        )?;
        let cancellation = super::request::OperationCancellation::new(&ctx);
        if ctx.cancel.is_cancelled() {
            return Err(cancellation.interruption("application ACK read"));
        }
        if ctx.deadline.is_some_and(|end| Instant::now() >= end) {
            return Err(WireError::new(
                ErrorCode::DeadlineExceeded,
                "application ACK read deadline elapsed",
            ));
        }
        let guard = Arc::new(ApplicationOutputGuard {
            activation_id: registration.activation_id(),
            registration: registration.clone(),
            cancel: ctx.cancel.clone(),
            deadline: ctx.deadline,
            reservation: Mutex::new(Some(Arc::new(()))),
        });
        if !guard.is_current() {
            return Err(workspace_unavailable());
        }
        let ack = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => return Err(cancellation.interruption("application ACK read")),
            () = registration.retired.cancelled() => return Err(workspace_unavailable()),
            ack = registration.handle.read_ack(identity) => ack.map_err(map_application_read)?,
        };
        if !guard.is_current() {
            return Err(workspace_unavailable());
        }
        Ok(ServiceResponse {
            response: Response {
                id: request.id,
                result: match ack {
                    Some(ack) => json!({"status":"applied", "ack":ack}),
                    None => json!({"status":"missing"}),
                },
            },
            blob_egress: None,
            output_guard: Some(guard),
        })
    }

    pub(super) async fn live_owner_state(
        &self,
        ctx: &RequestContext,
        workspace: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Params {
            registration_id: u64,
            session_id: String,
        }
        let params: Params = serde_json::from_value(params)
            .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid owner state request"))?;
        let connection = ctx.connection.as_ref().ok_or_else(workspace_unavailable)?;
        self.owner_adoption_config(connection, workspace.as_ref())?;
        let registration = self.live_application_registration(
            connection,
            workspace.as_ref(),
            params.registration_id,
        )?;
        let serial = Arc::clone(&registration.host.open.session_ops)
            .lock_owned()
            .await;
        let (open, session) = self.ydoc_session(workspace.as_ref(), &params.session_id)?;
        let b = &registration.binding;
        if !Arc::ptr_eq(&open, &registration.host.open)
            || session.key.workspace_id != b.workspace_id
            || session.key.version_id != b.main_version_id
            || session.key.object_id != b.object_id
            || session.path != b.current_path
            || session.lineage_claim_id.as_deref() != Some(&b.lineage_claim_id)
            || session.first_update_pending
            || !registration.host.current(connection)
            || registration.retired.is_cancelled()
        {
            return Err(workspace_unavailable());
        }
        let read_registration = registration.clone();
        let state = tokio::task::spawn_blocking(move || {
            let _serial = serial;
            let registration = read_registration;
            let b = &registration.binding;
            let store = open.actor.open_reader().map_err(|_| workspace_unavailable())?;
            let state = store.read_with(|conn| -> Result<Value,dohc_engine_storage::StorageError> {
                use rusqlite::OptionalExtension;
                let prior: Option<(String,i64,i64)> = conn.query_row(&format!("SELECT activation_id,local_ydoc_sequence,terminal_cursor FROM {} WHERE relay_database_namespace=?1 AND workspace_id=?2 AND main_version_id=?3 AND object_id=?4 AND lineage_claim_id=?5",
                    dohc_engine_collab::live_update_application::owner_activations::CURRENT_ACTIVATIONS),
                    rusqlite::params![registration.host.namespace,b.workspace_id,b.main_version_id,b.object_id,b.lineage_claim_id],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional().map_err(dohc_engine_storage::StorageError::persist_public)?;
                let (outbox_id,pending_bytes,outbox_state,retry_delivery_id) = read_owner_outbox(conn,b)?.map_or((None,0,None,None),|(id,bytes,state,retry)|(Some(id),bytes,Some(state),retry));
                if let Some((id,sequence,cursor)) = prior { return Ok(json!({"adoptionId":id,"expectedLocalSequence":sequence,"throughCursor":cursor,"outboxId":outbox_id,"pendingBytes":pending_bytes,"outboxState":outbox_state,"retryDeliveryId":retry_delivery_id})); }
                let sequence: i64 = conn.query_row("SELECT head_update_seq FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4",rusqlite::params![b.workspace_id,b.main_version_id,b.object_id,b.lineage_claim_id],|r|r.get(0)).map_err(dohc_engine_storage::StorageError::persist_public)?;
                let identity = serde_json::to_vec(&(&registration.host.namespace,&b.workspace_id,&b.main_version_id,&b.object_id,&b.lineage_claim_id)).map_err(dohc_engine_storage::StorageError::persist_public)?;
                Ok(json!({"adoptionId":format!("owner-adoption-{}",dohc_engine_storage::hex_sha256(&identity)),"expectedLocalSequence":sequence,"throughCursor":Value::Null,"outboxId":outbox_id,"pendingBytes":pending_bytes,"outboxState":outbox_state,"retryDeliveryId":retry_delivery_id}))
            }).map_err(|_|workspace_unavailable())?;
            Ok::<_, WireError>(state)
            }).await.map_err(|_| workspace_unavailable())??;
        if !registration.host.current(connection) || registration.retired.is_cancelled() {
            return Err(workspace_unavailable());
        }
        Ok(state)
    }

    /// Trusted owner transport entry. Evidence and budgets come from the
    /// authenticated journal reader, never from an ordinary renderer RPC.
    #[doc(hidden)]
    #[allow(clippy::too_many_arguments)]
    pub async fn adopt_live_application_owner(
        &self,
        ctx: RequestContext,
        request_id: u64,
        workspace: WorkspaceHandle,
        registration_id: u64,
        session_id: String,
        cut: dohc_engine_collab::live_update_application::OwnerAdoptionCut,
        max_bytes: usize,
        max_events: usize,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<ServiceResponse, WireError> {
        let connection = ctx.connection.as_ref().ok_or_else(workspace_unavailable)?;
        let registration =
            self.live_application_registration(connection, Some(&workspace), registration_id)?;
        let host = registration.host.clone();
        let cancellation = super::request::OperationCancellation::new(&ctx);
        let serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => return Err(cancellation.interruption("owner adoption (queued)")),
            serial = Arc::clone(&host.open.session_ops).lock_owned() => serial,
        };
        let (open, session) = self.ydoc_session(Some(&workspace), &session_id)?;
        let b = &registration.binding;
        if !host.current(connection)
            || registration.retired.is_cancelled()
            || !Arc::ptr_eq(&open, &host.open)
            || session.key.workspace_id != b.workspace_id
            || session.key.version_id != b.main_version_id
            || session.key.object_id != b.object_id
            || session.path != b.current_path
            || session.lineage_claim_id.as_deref() != Some(&b.lineage_claim_id)
            || session.content_kind != dohc_engine_collab::ContentKind::Richdoc
            || session.first_update_pending
        {
            return Err(workspace_unavailable());
        }
        let mut guard = ApplicationOutputGuard {
            activation_id: registration.activation_id(),
            registration: registration.clone(),
            cancel: ctx.cancel,
            deadline: ctx.deadline,
            reservation: Mutex::new(Some(reservation.clone())),
        };
        if !guard.is_current() {
            return Err(workspace_unavailable());
        }
        let mut retirement = RetireOnCancellation(Some(host));
        let operation = tokio::spawn(async move {
            let _serial = serial;
            registration
                .handle
                .adopt_owner(cut, max_bytes, max_events, Arc::new(NoFaults), reservation)
                .await
        });
        let outcome = operation.await;
        retirement.0 = None;
        let result = outcome
            .map_err(|_| WireError::new(ErrorCode::Internal, "owner-adoption-interrupted"))?
            .map_err(map_runtime)?;
        if !guard.is_current() {
            return Err(workspace_unavailable());
        }
        // The answer belongs to the activation this adoption made.
        guard.activation_id = guard.registration.activation_id();
        Ok(ServiceResponse {
            response: Response {
                id: request_id,
                result: json!({"status":"adopted","adoption":result}),
            },
            blob_egress: None,
            output_guard: Some(Arc::new(guard)),
        })
    }
    pub(super) async fn live_application_settle(
        &self,
        ctx: RequestContext,
        request: Request,
    ) -> Result<ServiceResponse, WireError> {
        /// A registration's settlement, or a retirement's, never both.
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Params {
            registration_id: Option<u64>,
            retirement: Option<dohc_engine_collab::live_update_application::RetirementKey>,
            terminal_receipt:
                Option<dohc_engine_collab::live_update_application::LiveUpdateReceipt>,
            #[serde(default)]
            owner_session_id: Option<String>,
        }
        let invalid = || WireError::new(ErrorCode::InvalidParams, "invalid-live-settlement");
        if request.idempotency_key.is_some() || request.params.get("terminalReceipt").is_none() {
            return Err(invalid());
        }
        require_caller_deadline(&request)?;
        let params: Params =
            serde_json::from_value(request.params.clone()).map_err(|_| invalid())?;
        let registration_id = match (params.registration_id, params.retirement) {
            (Some(id), None) => id,
            (None, Some(key)) => {
                self.configured_host_caller(&ctx)?;
                return self
                    .live_application_settle_retirement(ctx, request, key, params.terminal_receipt)
                    .await;
            }
            _ => return Err(invalid()),
        };
        let connection = ctx.connection.as_ref().ok_or_else(workspace_unavailable)?;
        let registration = self.live_application_registration(
            connection,
            request.workspace.as_ref(),
            registration_id,
        )?;
        let host = registration.host.clone();
        let cancellation = super::request::OperationCancellation::new(&ctx);
        // Check synchronously too: the token's deadline bridge may not have run yet.
        let check_interruption = || {
            if ctx.cancel.is_cancelled() {
                Err(WireError::new(
                    ErrorCode::Cancelled,
                    "live settlement cancelled",
                ))
            } else if ctx.deadline.is_some_and(|end| Instant::now() >= end) {
                Err(WireError::new(
                    ErrorCode::DeadlineExceeded,
                    "live settlement deadline elapsed",
                ))
            } else {
                Ok(())
            }
        };
        check_interruption()?;
        let serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("live settlement (queued)"));
            }
            serial = Arc::clone(&host.open.session_ops).lock_owned() => serial,
        };
        check_interruption()?;
        if !host.current(connection)
            || registration.retired.is_cancelled()
            || !Arc::ptr_eq(&self.open(request.workspace.as_ref())?, &host.open)
        {
            return Err(WireError::new(
                ErrorCode::Cancelled,
                "live-application-retired",
            ));
        }
        let conversion_consent = forwarded_owner_consent(
            &self.sessions,
            request.workspace.as_ref(),
            &registration.binding,
            params.owner_session_id.as_deref(),
        );
        let (max_applications, reconstruction) = self.configured_settlement_admission(&ctx)?;
        let now_ms = super::request::now_ms()?;
        let token = cancellation.token();
        let guard = Arc::new(ApplicationOutputGuard {
            activation_id: registration.activation_id(),
            registration: registration.clone(),
            cancel: ctx.cancel.clone(),
            deadline: ctx.deadline,
            reservation: Mutex::new(Some(reconstruction.reservation.clone())),
        });
        let mut retirement = RetireOnCancellation(Some(host));
        let sessions = self.sessions.clone();
        let events = self.events.clone();
        let workspace = request.workspace.clone();
        let operation = tokio::spawn(async move {
            let _serial = serial;
            let result = registration
                .handle
                .settle_with_consent(
                    params.terminal_receipt,
                    max_applications,
                    registration.host.open.root.clone(),
                    now_ms,
                    Arc::new(NoFaults),
                    token,
                    reconstruction,
                    conversion_consent,
                )
                .await;
            if result.is_ok() {
                let binding = &registration.binding;
                for (id, session) in lock(&sessions).iter() {
                    if workspace.as_ref() == Some(&session.workspace)
                        && session.key.workspace_id == binding.workspace_id
                        && session.key.version_id == binding.main_version_id
                        && session.key.object_id == binding.object_id
                        && session.path == binding.current_path
                        && session.lineage_claim_id.as_deref()
                            == Some(binding.lineage_claim_id.as_str())
                    {
                        events.emit(
                            "ydoc.remoteUpdate",
                            json!({"sessionId":id,"resyncRequired":true}),
                        );
                    }
                }
            }
            result
        });
        let outcome = operation.await;
        retirement.0 = None;
        // A settlement that ran answers as settled; the writer withholds the
        // answer when its guard is no longer current.
        let result = outcome
            .map_err(|_| WireError::new(ErrorCode::Internal, "live-application-interrupted"))?
            .map_err(|error| match error {
                dohc_engine_runtime::RuntimeError::Cancelled => {
                    cancellation.interruption("live settlement")
                }
                error => map_runtime(error),
            })?;
        Ok(ServiceResponse {
            response: Response {
                id: request.id,
                result: json!({"status":"settled", "settlement":result}),
            },
            blob_egress: None,
            output_guard: Some(guard),
        })
    }

    /// Trusted host setup. No RPC derives these fields from a caller's event.
    #[doc(hidden)]
    pub async fn provision_live_application(
        &self,
        connection: ConnectionHandle,
        config: LiveApplicationHostConfig,
    ) -> Result<(), WireError> {
        if !connection.is_current() || config.max_registrations == 0 {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "invalid-live-application-host",
            ));
        }
        let open = self.open(Some(&config.workspace))?;
        if open.mode != WorkspaceOpenMode::Full {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "workspace-read-only",
            ));
        }
        self.ensure_handle_allows_method(
            Some(&config.workspace),
            "liveApplication.provisionOwner",
        )?;
        if let Some(ordinary) = self.ordinary_live_host.get() {
            ordinary.claim(super::ordinary_live_host::LiveRole::Host)?;
        }
        let _serial = Arc::clone(&open.session_ops).lock_owned().await;
        if !Arc::ptr_eq(&self.open(Some(&config.workspace))?, &open) {
            return Err(workspace_unavailable());
        }
        let owner = open
            .actor
            .live_application_owner(open.workspace_id.clone())
            .await
            .map_err(map_runtime)?;
        let host = Arc::new(Host {
            output_fence: Mutex::new(Vec::new()),
            retired: CancelSignal::new(),
            open,
            connection: connection.clone(),
            retired_activations: owner.retired_activations(),
            owner,
            namespace: config.namespace,
            coordinate: config.coordinate,
            max_registrations: config.max_registrations,
        });
        if !connection.retain(&(host.clone() as Arc<dyn ConnectionResource>)) {
            return Err(workspace_unavailable());
        }
        self.install_live_application_host(config.workspace, host)
    }

    fn install_live_application_host(
        &self,
        workspace: WorkspaceHandle,
        host: Arc<Host>,
    ) -> Result<(), WireError> {
        let mut registry = lock(&self.live_applications);
        if !self
            .open(Some(&workspace))
            .is_ok_and(|open| Arc::ptr_eq(&open, &host.open))
            || !host.current(&host.connection)
        {
            host.retire();
            return Err(workspace_unavailable());
        }
        if let Some(old) = registry.hosts.insert(workspace, host) {
            old.retire();
            registry
                .registrations
                .retain(|_, registration| !Arc::ptr_eq(&registration.host, &old));
        }
        Ok(())
    }

    pub(super) async fn live_application_register(
        &self,
        ctx: &RequestContext,
        workspace: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Params {
            binding: LiveObjectBinding,
            /// Only the configured session host names the activation it serves.
            activation_id: Option<String>,
        }
        let params: Params = serde_json::from_value(params)
            .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid-live-registration"))?;
        if params.activation_id.is_some() {
            self.configured_host_caller(ctx)?;
        }
        let connection = ctx.connection.as_ref().ok_or_else(workspace_unavailable)?;
        let workspace = workspace.ok_or_else(workspace_unavailable)?;
        let host = lock(&self.live_applications)
            .hosts
            .get(&workspace)
            .cloned()
            .ok_or_else(workspace_unavailable)?;
        let cancellation = super::request::OperationCancellation::new(ctx);
        let _serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("live registration (queued)"));
            }
            serial = Arc::clone(&host.open.session_ops).lock_owned() => serial,
        };
        if !host.current(connection) || !Arc::ptr_eq(&self.open(Some(&workspace))?, &host.open) {
            return Err(workspace_unavailable());
        }
        host.owner
            .validate_binding(
                host.namespace.clone(),
                params.binding.clone(),
                params.activation_id.clone(),
            )
            .await
            .map_err(map_runtime)?;
        if !host.current(connection) || !Arc::ptr_eq(&self.open(Some(&workspace))?, &host.open) {
            return Err(workspace_unavailable());
        }
        // A registration that moves a document keeps the checkpoints of the
        // binding it leaves.
        let permit = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("live registration (queued)"));
            }
            permit = self.reconstruction_permit() => permit,
        };
        // Re-registering an object retires its queued acknowledgements under the
        // same fence as output polling, before the replacement writer command.
        {
            let mut registry = lock(&self.live_applications);
            let _fence = lock(&host.output_fence);
            registry.registrations.retain(|_, registration| {
                if Arc::ptr_eq(&registration.host, &host)
                    && registration.object_id == params.binding.object_id
                {
                    registration.retired.cancel();
                    false
                } else {
                    true
                }
            });
        }
        if lock(&self.live_applications)
            .registrations
            .values()
            .filter(|registration| Arc::ptr_eq(&registration.host, &host))
            .count()
            >= host.max_registrations
        {
            return Err(WireError::new(
                ErrorCode::Overloaded,
                "live-registration-capacity",
            ));
        }
        let object_id = params.binding.object_id.clone();
        let binding = params.binding.clone();
        let worker_host = host.clone();
        let handle = tokio::spawn(async move {
            let _permit = permit;
            match params.activation_id {
                Some(activation_id) => {
                    worker_host
                        .owner
                        .register_activation(
                            worker_host.namespace.clone(),
                            worker_host.coordinate.clone(),
                            params.binding,
                            activation_id,
                        )
                        .await
                }
                None => {
                    worker_host
                        .owner
                        .register(
                            worker_host.namespace.clone(),
                            worker_host.coordinate.clone(),
                            params.binding,
                        )
                        .await
                }
            }
        })
        .await
        .map_err(|_| WireError::new(ErrorCode::Internal, "live-application-interrupted"))?
        .map_err(map_runtime)?;
        let mut registry = lock(&self.live_applications);
        if !host.current(connection) || !Arc::ptr_eq(&self.open(Some(&workspace))?, &host.open) {
            return Err(workspace_unavailable());
        }
        let id = registry
            .next_registration
            .checked_add(1)
            .filter(|id| *id <= 9_007_199_254_740_991)
            .ok_or_else(|| WireError::new(ErrorCode::Overloaded, "live-registration-capacity"))?;
        registry.next_registration = id;
        let registration = Arc::new(Registration {
            host: host.clone(),
            handle,
            object_id,
            binding,
            retired: CancelSignal::new(),
        });
        {
            let mut registrations = lock(&host.output_fence);
            registrations.retain(|registration| registration.strong_count() > 0);
            registrations.push(Arc::downgrade(&registration));
        }
        registry.registrations.insert(id, registration);
        Ok(json!({ "registrationId": id }))
    }

    /// Release one document's registrations, sessions, leases, and cache.
    /// Durable CRDT, adoption, and history stay, so the next capture reloads it.
    /// The unload names the activation it ends: state serving another one,
    /// or any while it names none, refuses it before anything is released.
    pub(super) async fn live_application_unload(
        &self,
        ctx: &RequestContext,
        workspace: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Params {
            object_id: String,
            activation_id: Option<String>,
        }
        self.configured_host_caller(ctx)?;
        let params: Params = serde_json::from_value(params)
            .ok()
            .filter(|params: &Params| {
                params
                    .activation_id
                    .as_ref()
                    .is_none_or(|id| (1..=1024).contains(&id.len()))
            })
            .ok_or_else(|| WireError::new(ErrorCode::InvalidParams, "invalid-live-unload"))?;
        let connection = ctx.connection.as_ref().ok_or_else(workspace_unavailable)?;
        let workspace = workspace.ok_or_else(workspace_unavailable)?;
        let host = lock(&self.live_applications)
            .hosts
            .get(&workspace)
            .cloned()
            .ok_or_else(workspace_unavailable)?;
        let cancellation = super::request::OperationCancellation::new(ctx);
        let serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("live document unload (queued)"));
            }
            serial = Arc::clone(&host.open.session_ops).lock_owned() => serial,
        };
        if !host.current(connection) || !Arc::ptr_eq(&self.open(Some(&workspace))?, &host.open) {
            return Err(workspace_unavailable());
        }
        let object_id = params.object_id;
        let activation_id = params.activation_id;
        // Untagged state is ordinary and goes with any unload of its document.
        let ends = |tag: Option<&str>| tag.is_none_or(|tag| Some(tag) == activation_id.as_deref());
        let mut keys = Vec::new();
        for session in lock(&self.sessions).values() {
            if session.workspace == workspace && session.key.object_id == object_id {
                if !ends(session.activation_id.as_deref()) {
                    return Err(map_runtime(ApplicationError::Conflict.into()));
                }
                keys.push(session.key.clone());
            }
        }
        for registration in lock(&self.live_applications).registrations.values() {
            if Arc::ptr_eq(&registration.host, &host) && registration.object_id == object_id {
                if !ends(registration.activation_id().as_deref()) {
                    return Err(map_runtime(ApplicationError::Conflict.into()));
                }
                let b = &registration.binding;
                keys.push(
                    DocKey::new(&b.workspace_id, &b.main_version_id, &b.object_id).map_err(
                        |error| map_runtime(dohc_engine_runtime::RuntimeError::Collab(error)),
                    )?,
                );
            }
        }
        if keys.is_empty() {
            return Err(workspace_unavailable());
        }
        let root = host.open.root.clone();
        let now_ms = super::request::now_ms()?;
        // A dropped caller cannot strand a released registration with its
        // session still leased: the task finishes every step it starts, and
        // the request answers with what it did.
        let registry = Arc::clone(&self.live_applications);
        let sessions = Arc::clone(&self.sessions);
        let task_host = host.clone();
        let operation = tokio::spawn(async move {
            let _serial = serial;
            let ends =
                |tag: Option<&str>| tag.is_none_or(|tag| Some(tag) == activation_id.as_deref());
            let pending = task_host
                .owner
                .unload(object_id.clone(), activation_id.clone(), keys, root, now_ms)
                .await?;
            if pending.is_none() {
                {
                    let mut registry = lock(&registry);
                    let _fence = lock(&task_host.output_fence);
                    registry.registrations.retain(|_, registration| {
                        if Arc::ptr_eq(&registration.host, &task_host)
                            && registration.object_id == object_id
                            && ends(registration.activation_id().as_deref())
                        {
                            registration.retired.cancel();
                            false
                        } else {
                            true
                        }
                    });
                }
                lock(&sessions).retain(|_, session| {
                    session.workspace != workspace
                        || session.key.object_id != object_id
                        || !ends(session.activation_id.as_deref())
                });
            }
            Ok::<_, dohc_engine_runtime::RuntimeError>(pending)
        });
        let pending = operation
            .await
            .map_err(|_| WireError::new(ErrorCode::Internal, "live-unload-interrupted"))?
            .map_err(map_runtime)?;
        Ok(match pending {
            None => json!({"status": "unloaded"}),
            Some(reason) => json!({"status": "pending", "reason": match reason {
                UnloadPending::Delivery => "delivery-pending",
                UnloadPending::Settlement => "settlement-pending",
                UnloadPending::Materialization => "materialization-pending",
            }}),
        })
    }

    /// `liveApplication.reconcileActivation`: prove what one activation the
    /// relay fenced delivered and applied, so Stop can retire it exactly.
    /// Its key validates first; an invalid one, and a released activation's
    /// replay, tear nothing down. Otherwise Phase A ends the activation here
    /// before the durable pass: its registrations, sessions, leases and cache
    /// go, and nothing registers or answers for it again. Its binding and
    /// retained input stay. One task runs both, so a caller that stops
    /// waiting cannot leave Phase A half done, and a retry answers the same.
    pub(super) async fn live_application_reconcile(
        &self,
        ctx: &RequestContext,
        workspace: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        use dohc_engine_collab::live_update_application::{
            JournalEvidence, LiveUpdateReceipt, Reconciliation, RetirementKey,
        };
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Params {
            object_id: String,
            lineage_claim_id: String,
            activation_id: String,
            restore_fence_generation: i64,
            accepted_through: i64,
            after_receipt: Option<LiveUpdateReceipt>,
            max_applications: usize,
            journal: Option<JournalEvidence>,
        }
        self.configured_host_caller(ctx)?;
        let invalid = || WireError::new(ErrorCode::InvalidParams, "invalid-live-reconciliation");
        if params.get("afterReceipt").is_none() {
            return Err(invalid());
        }
        let params: Params = serde_json::from_value(params).map_err(|_| invalid())?;
        let scope = self.configured_retirement_scope(ctx, params.max_applications)?;
        let key = RetirementKey {
            object_id: params.object_id,
            lineage_claim_id: params.lineage_claim_id,
            activation_id: params.activation_id,
            restore_fence_generation: params.restore_fence_generation,
            accepted_through: params.accepted_through,
        };
        let reconciliation = self
            .run_retirement(
                ctx,
                workspace,
                scope,
                key,
                false,
                "live reconciliation",
                move |host, scope, key| async move {
                    host.owner
                        .reconcile_activation(scope, key, params.after_receipt, params.journal)
                        .await
                },
            )
            .await?
            .map_err(map_runtime)?;
        Ok(match reconciliation {
            Reconciliation::PendingDelivery(deliveries) => {
                json!({"status":"pending","reason":"delivery","deliveries":deliveries})
            }
            Reconciliation::SeedQuarantined(deliveries) => {
                json!({"status":"pending","reason":"seed-quarantined","deliveries":deliveries})
            }
            Reconciliation::Reconciled {
                adoption,
                applications,
                has_more_applications,
                settle,
            } => json!({"status":"reconciled","adoption":adoption,"applications":applications,
                "hasMoreApplications":has_more_applications,"settle":settle}),
        })
    }

    /// `liveApplication.releaseActivation`: release the activation the relay
    /// fenced once its document parked, proving its delivery, application
    /// and settlement again in the release's own transaction. A never-adopted
    /// source may release before parking. A released activation answers
    /// from its stored release.
    pub(super) async fn live_application_release(
        &self,
        ctx: &RequestContext,
        workspace: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        use dohc_engine_collab::live_update_application::{Release, ReleasePending, RetirementKey};
        self.configured_host_caller(ctx)?;
        let key: RetirementKey = serde_json::from_value(params)
            .map_err(|_| WireError::new(ErrorCode::InvalidParams, "invalid-live-release"))?;
        let scope = self.configured_retirement_scope(ctx, 1)?;
        let now_ms = super::request::now_ms()?;
        let release = self
            .run_retirement(
                ctx,
                workspace,
                scope,
                key,
                true,
                "live release",
                move |host, scope, key| async move {
                    host.owner
                        .release_activation(scope, host.coordinate.clone(), key, now_ms)
                        .await
                },
            )
            .await?
            .map_err(map_runtime)?;
        Ok(match release {
            Release::Released { replayed, boundary } => {
                json!({"status":"released","replayed":replayed,"boundary":boundary})
            }
            Release::Pending(reason) => json!({"status":"pending","reason":match reason {
                ReleasePending::Parking => "parking",
                ReleasePending::Reconciliation => "reconciliation",
            }}),
        })
    }

    /// `liveApplication.prepareRetirement`: before the relay fences an
    /// activation, check that none of its native edits waits for delivery,
    /// then refuse its local appends until its release, its retirement's
    /// intent, or the end of this connection. A pending answer blocks nothing.
    pub(super) async fn live_application_prepare_retirement(
        &self,
        ctx: &RequestContext,
        workspace: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        use dohc_engine_collab::live_update_application::{PreparationKey, PreparationPending};
        self.configured_host_caller(ctx)?;
        let key: PreparationKey = serde_json::from_value(params).map_err(|_| {
            WireError::new(ErrorCode::InvalidParams, "invalid-retirement-preparation")
        })?;
        let scope = self.configured_retirement_scope(ctx, 1)?;
        let pending = self
            .preparing_host(ctx, workspace)?
            .owner
            .prepare_retirement(scope, key)
            .await
            .map_err(map_runtime)?;
        Ok(match pending {
            None => json!({"status":"prepared"}),
            Some(reason) => json!({"status":"pending","reason":match reason {
                PreparationPending::NativePending => "native-pending",
                PreparationPending::RetryOutstanding => "retry-outstanding",
            }}),
        })
    }

    /// `liveApplication.releaseRetirementPreparation`: reopen the local
    /// appends this connection's preparation refused. Idempotent.
    pub(super) async fn live_application_release_retirement_preparation(
        &self,
        ctx: &RequestContext,
        workspace: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        use dohc_engine_collab::live_update_application::PreparationKey;
        self.configured_host_caller(ctx)?;
        let key: PreparationKey = serde_json::from_value(params).map_err(|_| {
            WireError::new(ErrorCode::InvalidParams, "invalid-retirement-preparation")
        })?;
        let released = self
            .preparing_host(ctx, workspace)?
            .owner
            .release_retirement_preparation(key)
            .await
            .map_err(map_runtime)?;
        Ok(json!({"released":released}))
    }

    /// The workspace's host, when this connection owns it. Its owner's
    /// lifetime bounds every preparation it makes.
    fn preparing_host(
        &self,
        ctx: &RequestContext,
        workspace: Option<WorkspaceHandle>,
    ) -> Result<Arc<Host>, WireError> {
        let connection = ctx.connection.as_ref().ok_or_else(workspace_unavailable)?;
        let workspace = workspace.ok_or_else(workspace_unavailable)?;
        lock(&self.live_applications)
            .hosts
            .get(&workspace)
            .filter(|host| host.current(connection))
            .cloned()
            .ok_or_else(workspace_unavailable)
    }

    /// The retirement form of `liveApplication.settle`: settle the activation
    /// a retirement names through its durable binding. It needs no live
    /// registration and opens no session.
    async fn live_application_settle_retirement(
        &self,
        ctx: RequestContext,
        request: Request,
        key: dohc_engine_collab::live_update_application::RetirementKey,
        terminal: Option<dohc_engine_collab::live_update_application::LiveUpdateReceipt>,
    ) -> Result<ServiceResponse, WireError> {
        let (max_applications, reconstruction) = self.configured_settlement_admission(&ctx)?;
        let scope = self.configured_retirement_scope(&ctx, max_applications)?;
        let now_ms = super::request::now_ms()?;
        let cancellation = super::request::OperationCancellation::new(&ctx);
        let token = cancellation.token();
        let settled = self
            .run_retirement(
                &ctx,
                request.workspace.clone(),
                scope,
                key,
                false,
                "live settlement",
                move |host, scope, key| async move {
                    host.owner
                        .settle_retirement(
                            scope,
                            host.coordinate.clone(),
                            key,
                            terminal,
                            max_applications,
                            host.open.root.clone(),
                            now_ms,
                            Arc::new(NoFaults),
                            token,
                            reconstruction,
                        )
                        .await
                },
            )
            .await?
            .map_err(|error| match error {
                dohc_engine_runtime::RuntimeError::Cancelled => {
                    cancellation.interruption("live settlement")
                }
                error => map_runtime(error),
            })?;
        Ok(ServiceResponse::response(Response {
            id: request.id,
            result: json!({"status":"settled", "settlement":settled}),
        }))
    }

    /// One retirement step for the configured host. Its key validates, then,
    /// unless its activation is released, Phase A ends only this document's
    /// state tagged with that activation on this host: its registrations and
    /// their output, its sessions and leases, and its cache entry. Then
    /// `step` runs the durable pass. One task holding `session_ops` runs all
    /// of it, so a caller that stops waiting cannot leave Phase A half done,
    /// and a retry answers the same. An invalid key tears nothing down, nor
    /// does a `release` whose document is still in the scope.
    #[allow(clippy::too_many_arguments)]
    async fn run_retirement<T, F>(
        &self,
        ctx: &RequestContext,
        workspace: Option<WorkspaceHandle>,
        scope: dohc_engine_runtime::actor::OwnedRetirementScope,
        key: dohc_engine_collab::live_update_application::RetirementKey,
        release: bool,
        label: &'static str,
        step: impl FnOnce(
            Arc<Host>,
            dohc_engine_runtime::actor::OwnedRetirementScope,
            dohc_engine_collab::live_update_application::RetirementKey,
        ) -> F
        + Send
        + 'static,
    ) -> Result<Result<T, dohc_engine_runtime::RuntimeError>, WireError>
    where
        T: Send + 'static,
        F: std::future::Future<Output = Result<T, dohc_engine_runtime::RuntimeError>>
            + Send
            + 'static,
    {
        let connection = ctx.connection.as_ref().ok_or_else(workspace_unavailable)?;
        let workspace = workspace.ok_or_else(workspace_unavailable)?;
        let host = lock(&self.live_applications)
            .hosts
            .get(&workspace)
            .cloned()
            .ok_or_else(workspace_unavailable)?;
        let cancellation = super::request::OperationCancellation::new(ctx);
        let serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption(&format!("{label} (queued)")));
            }
            serial = Arc::clone(&host.open.session_ops).lock_owned() => serial,
        };
        if !host.current(connection) || !Arc::ptr_eq(&self.open(Some(&workspace))?, &host.open) {
            return Err(workspace_unavailable());
        }
        let registry = Arc::clone(&self.live_applications);
        let sessions = Arc::clone(&self.sessions);
        let operation = tokio::spawn(async move {
            let _serial = serial;
            let target = host
                .owner
                .begin_retirement(scope.clone(), host.coordinate.clone(), key.clone(), release)
                .await?;
            if !target.released {
                let serves = |tag: Option<&str>| tag == Some(key.activation_id.as_str());
                {
                    let mut registry = lock(&registry);
                    let _fence = lock(&host.output_fence);
                    registry.registrations.retain(|_, registration| {
                        if Arc::ptr_eq(&registration.host, &host)
                            && registration.object_id == key.object_id
                            && serves(registration.activation_id().as_deref())
                        {
                            registration.retired.cancel();
                            false
                        } else {
                            true
                        }
                    });
                }
                lock(&sessions).retain(|_, session| {
                    session.workspace != workspace
                        || session.key.object_id != key.object_id
                        || !serves(session.activation_id.as_deref())
                });
            }
            step(host, scope, key).await
        });
        operation
            .await
            .map_err(|_| WireError::new(ErrorCode::Internal, "live-retirement-interrupted"))
    }

    /// Run a hosted pull or commit, then drop the registrations and editor
    /// sessions of each document it left unready, whose native registrations
    /// the writer released in the same step. Durable work stays. One task
    /// runs both, so a caller that stops waiting cannot keep them open. The
    /// close waits on `session_ops`, so a registration in flight is dropped
    /// here or refused natively. Only the relay observes cancellation, before
    /// a step runs or while it waits on the network, so a step that landed is
    /// answered after its close and never reported as failed.
    pub(super) async fn hosted_execute(
        &self,
        ctx: &RequestContext,
        open: &Arc<OpenWorkspace>,
        configuration: dohc_engine_runtime::RelayConfiguration,
        operation: dohc_engine_runtime::RelayOperation,
        label: &str,
    ) -> Result<dohc_engine_runtime::RelayOperationOutcome, WireError> {
        use dohc_engine_runtime::RelayOperationOutcome as Outcome;
        let cancellation = super::request::OperationCancellation::new(ctx);
        let handles: Vec<WorkspaceHandle> = lock(&self.handles)
            .iter()
            .filter(|(_, candidate)| Arc::ptr_eq(candidate, open))
            .map(|(handle, _)| handle.clone())
            .collect();
        let registry = Arc::clone(&self.live_applications);
        let sessions = Arc::clone(&self.sessions);
        let leases = self.leases.scoped(&open.root);
        let token = cancellation.token();
        let open = Arc::clone(open);
        let task = tokio::spawn(async move {
            let outcome = open
                .actor
                .relay(configuration, operation, leases, token, None)
                .await?;
            let unready: &[String] = match &outcome {
                Outcome::HostedPass { unready, .. }
                | Outcome::HostedCursorCommitted {
                    unready: Ok(unready),
                    ..
                } => unready,
                _ => &[],
            };
            if !unready.is_empty() {
                let _serial = Arc::clone(&open.session_ops).lock_owned().await;
                lock(&registry).registrations.retain(|_, registration| {
                    if Arc::ptr_eq(&registration.host.open, &open)
                        && unready.contains(&registration.object_id)
                    {
                        let _fence = lock(&registration.host.output_fence);
                        registration.retired.cancel();
                        false
                    } else {
                        true
                    }
                });
                lock(&sessions).retain(|_, session| {
                    !handles.contains(&session.workspace)
                        || !unready.contains(&session.key.object_id)
                });
            }
            Ok::<_, dohc_engine_runtime::RuntimeError>(outcome)
        });
        task.await
            .map_err(|_| WireError::new(ErrorCode::Internal, "hosted-sync-interrupted"))?
            .map_err(|error| match error {
                dohc_engine_runtime::RuntimeError::Cancelled => cancellation.interruption(label),
                error => map_runtime(error),
            })
    }

    /// Hold the workspace's session lock, as an editor or registration step
    /// in flight holds it.
    #[cfg(feature = "harness")]
    #[doc(hidden)]
    pub async fn session_ops_for_harness(
        &self,
        handle: &WorkspaceHandle,
    ) -> Result<tokio::sync::OwnedMutexGuard<()>, WireError> {
        Ok(Arc::clone(&self.open(Some(handle))?.session_ops)
            .lock_owned()
            .await)
    }

    pub(crate) fn live_application_registration(
        &self,
        connection: &ConnectionHandle,
        workspace: Option<&WorkspaceHandle>,
        registration_id: u64,
    ) -> Result<Arc<Registration>, WireError> {
        let open = self.open(workspace)?;
        let registration = lock(&self.live_applications)
            .registrations
            .get(&registration_id)
            .cloned()
            .ok_or_else(workspace_unavailable)?;
        if !registration.host.current(connection)
            || registration.retired.is_cancelled()
            || !Arc::ptr_eq(&registration.host.open, &open)
        {
            return Err(workspace_unavailable());
        }
        Ok(registration)
    }

    pub(crate) async fn live_application_apply(
        &self,
        ctx: RequestContext,
        request: Request,
        input: AdmittedApplicationInput,
    ) -> Result<ServiceResponse, WireError> {
        if let LiveApplicationOperation::AdoptOwner {
            registration_id,
            session_id,
            cut,
            max_bytes,
            max_events,
        } = input.operation
        {
            if request.method != "liveApplication.adoptOwner" {
                return Err(workspace_unavailable());
            }
            let workspace = request.workspace.ok_or_else(workspace_unavailable)?;
            return self
                .adopt_live_application_owner(
                    ctx,
                    request.id,
                    workspace,
                    registration_id,
                    session_id,
                    cut,
                    max_bytes,
                    max_events,
                    input.reservation,
                )
                .await;
        }
        if let LiveApplicationOperation::SyncOpen(vector, policy) = input.operation {
            if request.method != "liveApplication.syncOpen" {
                return Err(workspace_unavailable());
            }
            return self
                .live_application_sync(
                    ctx,
                    request,
                    input.registration,
                    Some(vector),
                    None,
                    policy,
                    input.reservation,
                )
                .await;
        }
        let connection = ctx.connection.as_ref().ok_or_else(workspace_unavailable)?;
        let method = match &input.operation {
            LiveApplicationOperation::Apply(_) => "liveApplication.apply",
            LiveApplicationOperation::Bootstrap(..) => "liveApplication.bootstrap",
            LiveApplicationOperation::SyncOpen(..) => unreachable!("sync dispatched above"),
            LiveApplicationOperation::AdoptOwner { .. } => {
                unreachable!("adoption dispatched above")
            }
        };
        if request.method != method
            || !input.registration.host.current(connection)
            || input.registration.retired.is_cancelled()
            || !Arc::ptr_eq(
                &self.open(request.workspace.as_ref())?,
                &input.registration.host.open,
            )
        {
            return Err(workspace_unavailable());
        }
        let host = input.registration.host.clone();
        let cancellation = super::request::OperationCancellation::new(&ctx);
        let serial = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => {
                return Err(cancellation.interruption("live application (queued)"));
            }
            serial = Arc::clone(&host.open.session_ops).lock_owned() => serial,
        };
        if !host.current(connection)
            || input.registration.retired.is_cancelled()
            || ctx.cancel.is_cancelled()
            || ctx.deadline.is_some_and(|end| Instant::now() >= end)
        {
            return Err(WireError::new(
                ErrorCode::Cancelled,
                "live-application-retired",
            ));
        }
        // The writer command holds the permit independently of this future.
        let guard = Arc::new(ApplicationOutputGuard {
            activation_id: input.registration.activation_id(),
            registration: input.registration.clone(),
            cancel: ctx.cancel,
            deadline: ctx.deadline,
            reservation: Mutex::new(Some(input.reservation.clone())),
        });
        // Keep the workspace fence until the writer is terminal if the RPC is cancelled.
        let mut retirement = RetireOnCancellation(Some(host.clone()));
        let claim_events = self.events.clone();
        let claim_workspace = host.open.workspace_id.clone();
        let max_applications = self.configured_settlement_limit();
        let operation = tokio::spawn(async move {
            let _serial = serial;
            match input.operation {
                LiveApplicationOperation::SyncOpen(..) => unreachable!("sync dispatched above"),
                LiveApplicationOperation::AdoptOwner { .. } => {
                    unreachable!("adoption dispatched above")
                }
                LiveApplicationOperation::Apply(event) => input
                    .registration
                    .handle
                    .apply_with_reservation(
                        event,
                        Arc::new(NoFaults),
                        Some(input.reservation),
                        input.working_reserve_bytes,
                        max_applications,
                    )
                    .await
                    .map(|result| match result {
                        ApplicationResult::Applied(ack, claims) => {
                            crate::events::emit_automation_claimed(
                                &claim_events,
                                &claim_workspace,
                                &claims,
                            );
                            json!({ "status": "applied", "ack": ack })
                        }
                        ApplicationResult::Pending(reason) => pending_result(reason),
                    }),
                LiveApplicationOperation::Bootstrap(metadata, bytes) => input
                    .registration
                    .handle
                    .bootstrap(
                        metadata,
                        bytes,
                        input.registration.host.open.root.clone(),
                        Arc::new(NoFaults),
                        Some(input.reservation),
                    )
                    .await
                    .map(|result| match result {
                        BootstrapResult::Bootstrapped(ack) => {
                            json!({ "status": "bootstrapped", "ack": ack })
                        }
                        BootstrapResult::Pending(reason) => pending_result(reason),
                    }),
            }
        });
        let outcome = operation.await;
        retirement.0 = None;
        // The writer withholds a stale acknowledgement; withheld means unknown.
        let outcome = outcome
            .map_err(|_| WireError::new(ErrorCode::Internal, "live-application-interrupted"))?
            .map_err(map_runtime)?;
        Ok(ServiceResponse {
            response: Response {
                id: request.id,
                result: outcome,
            },
            blob_egress: None,
            output_guard: Some(guard),
        })
    }
}

fn pending_result(
    reason: dohc_engine_collab::live_update_application::ApplicationPending,
) -> Value {
    use dohc_engine_collab::live_update_application::ApplicationPending;
    json!({ "status": "pending", "reason": match reason {
        ApplicationPending::DependenciesUnresolved => "dependencies-unresolved",
        ApplicationPending::BaselineUnavailable => "baseline-unavailable",
        ApplicationPending::ApplicabilityUnavailable => "applicability-unavailable",
        ApplicationPending::BindingMismatch => "binding-mismatch",
        ApplicationPending::SettlementRequired => "settlement-required",
        ApplicationPending::DeliveryPending => "delivery-pending",
        ApplicationPending::SeedQuarantined => "seed-quarantined",
    }})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live_application_ingress::{
        LiveApplicationIngress,
        tests::{config, fixture, request},
    };
    use dohc_engine_collab::Ydoc;
    use dohc_engine_protocol::transport::EngineService as _;
    use dohc_engine_protocol::wire::BlobStart;
    use dohc_engine_storage::hex_sha256;

    /// Owner deliveries come from the outbox at the registration's exact
    /// binding: not one at an earlier restore generation, nor one a
    /// succession retired at an earlier path, nor one at its path with other
    /// selectors, whichever sorts first.
    #[tokio::test]
    async fn owner_state_reads_only_the_registered_binding() {
        use dohc_engine_storage::{EngineStore, StorageError};
        let (_scratch, service, _owner, workspace, _registration, mut binding) = fixture().await;
        let open = service.open(Some(&WorkspaceHandle(workspace))).unwrap();
        let mut store = EngineStore::open(open.actor.database_path(), 0).unwrap();
        let selectors = serde_json::to_string(&binding.selector_paths).unwrap();
        let wider = serde_json::to_string(&[binding.current_path.as_str(), "zz-other.md"]).unwrap();
        store.write_with(&NoFaults, |tx| {
            for (id, path, selectors, generation, state, reason, bytes) in [
                ("old", binding.current_path.as_str(), selectors.as_str(), 0, "quarantined", Some("restore-fenced"), 64),
                ("a-retired", "a-earlier.md", "[\"a-earlier.md\"]", 1, "quarantined", Some("succession-retired"), 3),
                ("b-selectors", binding.current_path.as_str(), wider.as_str(), 1, "active", None, 7),
                ("current", binding.current_path.as_str(), selectors.as_str(), 1, "active", None, 61),
            ] {
                tx.execute(
                    "INSERT INTO owner_ydoc_outboxes(outbox_id,workspace_id,main_version_id,object_id,lineage_claim_id,current_path,selector_paths_json,restore_fence_generation,base_update_digest,base_blob_digest,base_byte_length,state,pending_bytes,oldest_entry_at_ms,next_sequence,quarantine_reason,created_at_ms) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?5,?5,2,?9,?10,0,2,?11,0)",
                    rusqlite::params![id,binding.workspace_id,binding.main_version_id,binding.object_id,binding.lineage_claim_id,path,selectors,generation,state,bytes,reason],
                ).unwrap();
            }
            Ok::<_, StorageError>(())
        }).unwrap();
        store
            .read_with(|conn| {
                assert_eq!(
                    read_owner_outbox(conn, &binding)?,
                    Some(("old".into(), 64, "quarantined".into(), None))
                );
                binding.restore_fence_generation = 1;
                assert_eq!(
                    read_owner_outbox(conn, &binding)?,
                    Some(("current".into(), 61, "active".into(), None))
                );
                let mut earlier = binding.clone();
                earlier.current_path = "a-earlier.md".into();
                earlier.selector_paths = vec!["a-earlier.md".into()];
                assert_eq!(
                    read_owner_outbox(conn, &earlier)?,
                    Some(("a-retired".into(), 3, "quarantined".into(), None))
                );
                binding.restore_fence_generation = 2;
                assert_eq!(read_owner_outbox(conn, &binding)?, None);
                let old: (String, i64) = conn
                    .query_row(
                        "SELECT state,pending_bytes FROM owner_ydoc_outboxes WHERE outbox_id='old'",
                        [],
                        |row| Ok((row.get(0)?, row.get(1)?)),
                    )
                    .unwrap();
                assert_eq!(old, ("quarantined".into(), 64));
                Ok::<_, StorageError>(())
            })
            .unwrap();
    }

    #[tokio::test]
    async fn ack_read_rpc_requires_owned_registration_and_fences_pending_output() {
        let (_scratch, service, owner, workspace, registration, binding) = fixture().await;
        let bytes = Ydoc::wire().plaintext_insert(0, "applied");
        let mut ingress = LiveApplicationIngress::new(service.clone(), config()).unwrap();
        ingress
            .begin(
                request(&workspace, registration, &binding, &bytes, &[]),
                &owner.handle(),
            )
            .unwrap();
        for (stream_id, content) in [(1, bytes.as_slice()), (2, &[][..])] {
            ingress
                .start(BlobStart {
                    request_id: 3,
                    stream_id,
                    total_bytes: Some(content.len() as u64),
                    sha256: Some(hex_sha256(content)),
                })
                .unwrap();
        }
        ingress.chunk(1, true, &bytes).unwrap();
        let crate::live_application_ingress::UploadCompletion::Admitted(apply_request, input) =
            ingress.chunk(2, true, &[]).unwrap().unwrap()
        else {
            panic!("unexpected refusal")
        };
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(owner.handle());
        let applied = service
            .call_with_input(ctx, apply_request, Some(input))
            .await
            .unwrap();
        let workspace = WorkspaceHandle(workspace);
        let request = || Request {
            id: 92,
            method: "liveApplication.ack".into(),
            workspace: Some(workspace.clone()),
            deadline_ms: None,
            idempotency_key: None,
            progress: false,
            params: json!({"registrationId":registration,"deliveryId":"missing","updateDigest":"00".repeat(32)}),
        };
        assert!(
            service
                .call(RequestContext::unbounded(), request())
                .await
                .is_err()
        );
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(owner.handle());
        let result = service.call(ctx, request()).await.unwrap();
        assert_eq!(result.response.result, json!({"status":"missing"}));
        assert!(result.output_guard.as_ref().unwrap().is_current());
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(owner.handle());
        let mut exact = request();
        exact.params["deliveryId"] = json!("delivery");
        exact.params["updateDigest"] = json!(hex_sha256(&bytes));
        let found = service.call(ctx, exact).await.unwrap();
        let mut expected = applied.response.result["ack"].clone();
        expected["applicationReplayed"] = json!(true);
        assert_eq!(
            found.response.result,
            json!({"status":"applied","ack":expected})
        );
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(owner.handle());
        let mut malformed = request();
        malformed.params["extra"] = json!(true);
        assert!(service.call(ctx, malformed).await.is_err());
        lock(&service.live_applications)
            .hosts
            .get(&workspace)
            .unwrap()
            .retire();
        assert!(!result.output_guard.as_ref().unwrap().is_current());
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(owner.handle());
        assert!(service.call(ctx, request()).await.is_err());
    }

    fn unload_binding(object_id: &str) -> LiveObjectBinding {
        LiveObjectBinding {
            workspace_id: "workspace".into(),
            main_version_id: "main".into(),
            object_id: object_id.into(),
            lineage_claim_id: hex_sha256(&Ydoc::wire().encode_full_state()),
            current_path: format!("{object_id}.md"),
            selector_paths: vec![format!("{object_id}.md")],
            restore_fence_generation: 0,
        }
    }

    /// What a capture of `object_id` for `activation_id` retains.
    fn captured(
        object_id: &str,
        activation_id: &str,
    ) -> dohc_engine_collab::live_update_application::ImportedOwnerActivation {
        let lineage = hex_sha256(&Ydoc::wire().encode_full_state());
        dohc_engine_collab::live_update_application::ImportedOwnerActivation {
            activation_id: activation_id.into(),
            source: dohc_engine_collab::live_update_application::ImportedOwnerSource {
                version: 1,
                reader_source: false,
                relay_database_namespace: "unload-test".into(),
                workspace_id: "workspace".into(),
                main_version_id: "main".into(),
                object_id: object_id.into(),
                lineage_claim_id: lineage.clone(),
                current_path: format!("{object_id}.md"),
                replication_epoch: "epoch".into(),
                stream_identity: "stream".into(),
                committed_cursor: 0,
                base_origin_id: "origin".into(),
                base_origin_seq: 0,
                base_relay_seq: Some(0),
                source_moment_id: "moment".into(),
                source_digest: lineage.clone(),
                source_byte_length: 0,
                native_head_sequence: 0,
                full_state_digest: lineage,
                full_state_byte_length: 0,
                predecessor_activation_id: None,
            },
            baseline_bytes: Vec::new(),
            full_state: Vec::new(),
            restore_generation: None,
        }
    }

    /// An imported session `ydoc-unload-<object_id>` serving `activation_id`,
    /// holding the document's lease.
    fn install_session(
        service: &EngineService,
        workspace: &WorkspaceHandle,
        object_id: &str,
        activation_id: &str,
    ) {
        let open = service.open(Some(workspace)).unwrap();
        let key = DocKey::new("workspace", "main", object_id).unwrap();
        let lease = service.leases.scoped(&open.root).acquire(&key).unwrap();
        let session = super::super::live_session::YdocSession::imported_owner(
            workspace.clone(),
            key,
            &captured(object_id, activation_id),
            lease,
        )
        .unwrap();
        lock(&service.sessions).insert(format!("ydoc-unload-{object_id}"), session);
    }

    /// A configured host with "document" and "sibling" registered, and an
    /// imported session holding the lease on "document".
    async fn unload_fixture() -> (
        dohc_engine_testkit::ScratchDir,
        Arc<EngineService>,
        dohc_engine_protocol::transport::ConnectionOwner,
        WorkspaceHandle,
        u64,
        u64,
    ) {
        let scratch = dohc_engine_testkit::ScratchDir::new().unwrap();
        let configuration = serde_json::from_value(json!({
            "version": 1, "relayNamespace": "unload-test",
            "host": {"hostId":"host","hostEpoch":1,"instanceId":"instance","connectionId":"connection"},
            "workspaces": [{"root":scratch.path(),"workspaceId":"workspace","maxRegistrations":4}],
            "ingress": {"aggregateBytes":512*1024*1024,"applicationWorkingReserveBytes":8*1024*1024,"maxUploads":1,"uploadDeadlineMs":30_000},
            "settlement": {"maxApplicationsPerSettlement":4}
        }))
        .unwrap();
        let (service, owner, _ingress) = EngineService::configured_live_host(configuration)
            .await
            .unwrap();
        let workspace = lock(&service.handles).keys().next().unwrap().clone();
        let open = service.open(Some(&workspace)).unwrap();
        open.actor
            .ensure_main_version(
                "workspace".into(),
                0,
                Arc::new(NoFaults),
                dohc_engine_runtime::CancellationToken::new(),
            )
            .await
            .unwrap();
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(owner.handle());
        let mut registrations = Vec::new();
        for object_id in ["document", "sibling"] {
            let registered = service
                .live_application_register(
                    &ctx,
                    Some(workspace.clone()),
                    json!({"binding": unload_binding(object_id)}),
                )
                .await
                .unwrap();
            registrations.push(registered["registrationId"].as_u64().unwrap());
        }
        install_session(&service, &workspace, "document", "activation");
        (
            scratch,
            service,
            owner,
            workspace,
            registrations[0],
            registrations[1],
        )
    }

    /// An unload of `object_id` that names `activation_id`.
    fn unload_naming(
        workspace: &WorkspaceHandle,
        object_id: &str,
        activation_id: Option<&str>,
    ) -> Request {
        let mut params = json!({"objectId": object_id});
        if let Some(activation_id) = activation_id {
            params["activationId"] = json!(activation_id);
        }
        Request {
            id: 96,
            method: "liveApplication.unloadDocument".into(),
            workspace: Some(workspace.clone()),
            deadline_ms: None,
            idempotency_key: None,
            progress: false,
            params,
        }
    }

    /// An unload of `object_id` as the fixture's imported session serves it.
    fn unload_request(workspace: &WorkspaceHandle, object_id: &str) -> Request {
        unload_naming(workspace, object_id, Some("activation"))
    }

    #[tokio::test]
    async fn unload_refuses_incomplete_delivery_and_releases_nothing() {
        let (_scratch, service, owner, workspace, document, _) = unload_fixture().await;
        let context = || {
            let mut ctx = RequestContext::unbounded();
            ctx.connection = Some(owner.handle());
            ctx
        };
        let open = service.open(Some(&workspace)).unwrap();
        let mut store =
            dohc_engine_storage::EngineStore::open(open.actor.database_path(), 0).unwrap();
        let deferred = |sql: &'static str, store: &mut dohc_engine_storage::EngineStore| {
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute_batch(sql).unwrap();
                    Ok::<_, dohc_engine_storage::StorageError>(())
                })
                .unwrap();
        };
        deferred(
            "INSERT OR IGNORE INTO file_objects(workspace_id,object_id,created_at_ms) VALUES ('workspace','document',0);
             INSERT INTO ydoc_deferred_updates(workspace_id,version_id,object_id,origin_id,origin_seq,recorded_at_ms)
             VALUES ('workspace','main','document','origin',1,0);",
            &mut store,
        );
        let refused = service
            .call(context(), unload_request(&workspace, "document"))
            .await
            .unwrap();
        assert_eq!(
            refused.response.result,
            json!({"status":"pending","reason":"delivery-pending"})
        );
        assert!(
            service
                .live_application_registration(&owner.handle(), Some(&workspace), document)
                .is_ok()
        );
        assert!(lock(&service.sessions).contains_key("ydoc-unload-document"));
        deferred(
            "DELETE FROM ydoc_deferred_updates WHERE object_id='document';",
            &mut store,
        );
        drop(store);
        let unloaded = service
            .call(context(), unload_request(&workspace, "document"))
            .await
            .unwrap();
        assert_eq!(unloaded.response.result, json!({"status":"unloaded"}));
        service.workspace_close(Some(workspace)).await.unwrap();
    }

    fn host_context(owner: &dohc_engine_protocol::transport::ConnectionOwner) -> RequestContext {
        let mut ctx = RequestContext::unbounded();
        ctx.connection = Some(owner.handle());
        ctx
    }

    /// Shape rows no engine path writes yet, as foreign keys allow none.
    fn shape(service: &EngineService, workspace: &WorkspaceHandle, sql: &str) {
        let open = service.open(Some(workspace)).unwrap();
        let conn = rusqlite::Connection::open(open.actor.database_path()).unwrap();
        conn.execute_batch("PRAGMA foreign_keys=OFF").unwrap();
        conn.execute_batch(sql).unwrap();
    }

    fn lineage() -> String {
        hex_sha256(&Ydoc::wire().encode_full_state())
    }

    /// Retain the document's captured source, as its capture did.
    fn retain_source(service: &EngineService, workspace: &WorkspaceHandle) {
        let source = captured("document", "activation").source;
        let descriptor = serde_json::to_string(&source).unwrap();
        let lineage = lineage();
        shape(
            service,
            workspace,
            &format!(
                "INSERT INTO ydoc_owner_activation_sources VALUES ('activation','unload-test','workspace',
                 'main','document','{lineage}','moment','{lineage}','{lineage}','{descriptor}');
                 INSERT OR IGNORE INTO binary_blobs VALUES ('{lineage}',1,x'00');
                 INSERT OR IGNORE INTO blobs VALUES ('{lineage}',0,'')"
            ),
        );
    }

    /// An activation row of the document's lineage, as an adoption, or a
    /// release after one that never adopted, leaves it.
    fn record_activation(
        service: &EngineService,
        workspace: &WorkspaceHandle,
        activation: &str,
        predecessor: Option<&str>,
        released: bool,
    ) {
        let lineage = lineage();
        let binding = serde_json::to_string(&unload_binding("document")).unwrap();
        let predecessor = predecessor.map_or("NULL".to_owned(), |id| format!("'{id}'"));
        shape(
            service,
            workspace,
            &if released {
                format!(
                "INSERT INTO live_owner_activations(relay_database_namespace,activation_id,workspace_id,
                    main_version_id,object_id,lineage_claim_id,predecessor_activation_id,binding_json,
                    source_moment_id,source_digest,source_byte_length,host_coordinate_json,released_at_ms,
                    released_restore_generation,released_accepted_cursor,released_boundary_json,carried_manifest_json)
                 VALUES ('unload-test','{activation}','workspace','main','document','{lineage}',{predecessor},
                    '{binding}','moment','{lineage}',0,'{{}}',1,0,5,'null','[]')"
            )
            } else {
                format!(
                "INSERT INTO live_owner_activations(relay_database_namespace,activation_id,workspace_id,
                    main_version_id,object_id,lineage_claim_id,origin_adoption_id,predecessor_activation_id,
                    binding_json,source_moment_id,source_digest,source_byte_length,baseline_moment_relay_sequence,
                    baseline_registered_at_ms,host_coordinate_json,evidence_digest,coverage_digest,
                    covered_outbox_sequence,local_ydoc_sequence,terminal_cursor,terminal_receipt_json,
                    max_pending_bytes,max_pending_age_ms)
                 VALUES ('unload-test','{activation}','workspace','main','document','{lineage}','activation',
                    {predecessor},'{binding}','moment','{lineage}',0,0,0,'{{}}','{lineage}','{lineage}',0,0,0,
                    'null',1,1)"
            )
            },
        );
    }

    /// Register the document again, naming `activation` as the relay does,
    /// or else taking the activation that now holds its lineage.
    async fn register_document(
        service: &EngineService,
        owner: &dohc_engine_protocol::transport::ConnectionOwner,
        workspace: &WorkspaceHandle,
        activation: Option<&str>,
    ) -> Result<u64, WireError> {
        let mut params = json!({"binding": unload_binding("document")});
        if let Some(activation) = activation {
            params["activationId"] = json!(activation);
        }
        Ok(service
            .live_application_register(&host_context(owner), Some(workspace.clone()), params)
            .await?["registrationId"]
            .as_u64()
            .unwrap())
    }

    /// The fixture with the document's source retained and its registration
    /// naming that activation, as the relay registers, and, when `adopted`,
    /// the activation adopted.
    async fn retirement_fixture(
        adopted: bool,
    ) -> (
        dohc_engine_testkit::ScratchDir,
        Arc<EngineService>,
        dohc_engine_protocol::transport::ConnectionOwner,
        WorkspaceHandle,
        u64,
        u64,
    ) {
        let (scratch, service, owner, workspace, _, sibling) = unload_fixture().await;
        retain_source(&service, &workspace);
        if adopted {
            record_activation(&service, &workspace, "activation", None, false);
        }
        let document = register_document(&service, &owner, &workspace, Some("activation"))
            .await
            .unwrap();
        assert_eq!(
            service
                .live_application_registration(&owner.handle(), Some(&workspace), document)
                .unwrap()
                .activation_id()
                .as_deref(),
            Some("activation")
        );
        (scratch, service, owner, workspace, document, sibling)
    }

    /// What a retirement could tear down: whether the registration stays,
    /// the document session's activation, its binding row, and whether the
    /// host retired the activation.
    type Teardown = (bool, Option<Option<String>>, (i64, Option<String>), bool);

    fn teardown(
        service: &EngineService,
        owner: &dohc_engine_protocol::transport::ConnectionOwner,
        workspace: &WorkspaceHandle,
        registration: u64,
    ) -> Teardown {
        let registered = service
            .live_application_registration(&owner.handle(), Some(workspace), registration)
            .is_ok();
        let session = lock(&service.sessions)
            .get("ydoc-unload-document")
            .map(|session| session.activation_id.clone());
        let open = service.open(Some(workspace)).unwrap();
        let store =
            dohc_engine_storage::EngineStore::open_read_only(open.actor.database_path()).unwrap();
        let binding = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT available,activation_id FROM live_device_application_bindings WHERE object_id='document'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
            })
            .unwrap();
        let retired = lock(&service.live_applications)
            .retired_activations(workspace)
            .unwrap()
            .contains("activation");
        (registered, session, binding, retired)
    }

    fn retirement_key(activation: &str) -> Value {
        json!({"objectId":"document","lineageClaimId":lineage(),"activationId":activation,
            "restoreFenceGeneration":0,"acceptedThrough":5,"afterReceipt":null,"maxApplications":4})
    }

    fn reconcile_request(workspace: &WorkspaceHandle, params: Value) -> Request {
        Request {
            id: 98,
            method: "liveApplication.reconcileActivation".into(),
            workspace: Some(workspace.clone()),
            deadline_ms: None,
            idempotency_key: None,
            progress: false,
            params,
        }
    }

    #[tokio::test]
    async fn reconciliation_is_only_for_the_configured_host_and_its_budget() {
        let (_scratch, service, owner, workspace, document, _) = retirement_fixture(true).await;
        let before = teardown(&service, &owner, &workspace, document);
        let stranger = dohc_engine_protocol::transport::ConnectionOwner::authenticated();
        let request = || reconcile_request(&workspace, retirement_key("activation"));
        assert_eq!(
            service
                .call(host_context(&stranger), request())
                .await
                .unwrap_err()
                .code,
            ErrorCode::SessionExpired
        );
        let ordinary = EngineService::new();
        let mut unbound = request();
        unbound.workspace = None;
        assert_eq!(
            ordinary
                .call(host_context(&stranger), unbound)
                .await
                .unwrap_err()
                .code,
            ErrorCode::Forbidden,
            "an engine with no configured host has no retirement"
        );
        for budget in [0, 5] {
            let mut key = retirement_key("activation");
            key["maxApplications"] = json!(budget);
            assert_eq!(
                service
                    .call(host_context(&owner), reconcile_request(&workspace, key))
                    .await
                    .unwrap_err()
                    .code,
                ErrorCode::InvalidParams,
                "budget {budget}"
            );
        }
        assert_eq!(teardown(&service, &owner, &workspace, document), before);
        service.workspace_close(Some(workspace)).await.unwrap();
    }

    /// An unload queued for a predecessor before its successor took the
    /// document reads the activation only once it holds the session lock,
    /// and cannot end the successor.
    #[tokio::test]
    async fn a_stale_predecessor_unload_cannot_end_its_successor() {
        let (_scratch, service, owner, workspace, document, _) = unload_fixture().await;
        let open = service.open(Some(&workspace)).unwrap();
        let serial = Arc::clone(&open.session_ops).lock_owned().await;
        let mut waiting = Box::pin(service.call(
            host_context(&owner),
            unload_naming(&workspace, "document", Some("activation")),
        ));
        std::future::poll_fn(|cx| {
            assert!(std::future::Future::poll(waiting.as_mut(), cx).is_pending());
            std::task::Poll::Ready(())
        })
        .await;
        lock(&service.sessions)
            .get_mut("ydoc-unload-document")
            .unwrap()
            .activation_id = Some("successor".into());
        let before = teardown(&service, &owner, &workspace, document);
        drop(serial);
        assert_eq!(waiting.await.unwrap_err().code, ErrorCode::Conflict);
        assert_eq!(teardown(&service, &owner, &workspace, document), before);
        assert_eq!(before.1, Some(Some("successor".into())));
        service.workspace_close(Some(workspace)).await.unwrap();
    }
}
