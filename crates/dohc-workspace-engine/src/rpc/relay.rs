use crate::EngineService;
use crate::events::emit_record_events;
use crate::lock;
use crate::rpc::error::map_runtime;
use crate::rpc::error::workspace_unavailable;
use crate::rpc::held_documents::HELD_RESPONSE_BYTE_BUDGET;
use crate::rpc::reads::json_string_encoded_len;
use crate::rpc::reads::response_encoded_bytes;
use crate::rpc::request::OperationCancellation;
use crate::rpc::request::after_landing;
use crate::rpc::request::landed_wait_until;
use crate::rpc::request::now_ms;
use crate::rpc::request::parse;
use crate::rpc::workspace::OpenWorkspace;
use crate::rpc::workspace::validate_workspace_param;
use dohc_engine_collab::DocKey;
use dohc_engine_protocol::error::ErrorCode;
use dohc_engine_protocol::error::WireError;
use dohc_engine_protocol::transport::RequestContext;
use dohc_engine_protocol::wire::WorkspaceHandle;
use dohc_engine_runtime::RelayConfiguration;
use dohc_engine_runtime::RelayOperation;
use dohc_engine_runtime::RelayOperationOutcome;
use dohc_engine_sync::HostedCursor;
use dohc_engine_sync::HostedPassOutcome;
use dohc_engine_sync::RelayCursor;
use dohc_engine_sync::ShareCursor;
use dohc_engine_sync::SyncPassOutcome;
use serde::Deserialize;
use serde_json::Value;
use serde_json::json;
use std::collections::BTreeMap;
use std::collections::btree_map;
use std::iter::Peekable;
use std::ops::Bound;
use std::sync::Arc;
use std::sync::atomic::Ordering;

#[derive(Clone)]
pub(super) enum IssuedCursor {
    Relay(RelayCursor),
    ShareView(ShareCursor),
    Hosted(HostedCursor),
}

#[derive(Clone)]
pub(crate) struct PendingCursor {
    pub(super) handle: WorkspaceHandle,
    pub(crate) workspace_id: String,
    pub(super) cursor: IssuedCursor,
    pub(super) materialization_paths: Vec<dohc_engine_sync::MomentMaterializationChange>,
    pub(super) materialized: bool,
    /// The terminal page of a pull in a workspace that keeps its Collections
    /// itself: they reconcile once this cursor commits, after the page's files
    /// landed, as a capture pass reconciles after it applies what it scanned.
    pub(super) reconcile_collections: bool,
    pub(super) notify_editors: bool,
    /// A hosted pass's `departedAfter`, which its commit lists departed
    /// documents after too.
    pub(super) departed_after: Option<String>,
    /// Its place in its handle's `cursors_issued` count for its kind.
    pub(super) issue: u64,
}

pub(super) struct PendingPull {
    handle: WorkspaceHandle,
    token: String,
    pub(super) page: Arc<dohc_engine_sync::PreparedOrdinaryPull>,
}

struct ApplyingPull<'a> {
    open: &'a OpenWorkspace,
    page: Arc<dohc_engine_sync::PreparedOrdinaryPull>,
}

impl Drop for ApplyingPull<'_> {
    fn drop(&mut self) {
        let mut applying = lock(&self.open.applying_pulls);
        applying.retain(|page| !Arc::ptr_eq(page, &self.page));
    }
}

const MAX_PULL_REPAIR_RETRIES: usize = 3;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ApplyPullParams {
    workspace_id: String,
    page_token: String,
}

#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct RelayOpenParams {
    #[serde(default)]
    base_url: String,
    socket_path: Option<std::path::PathBuf>,
    bearer_token: String,
    #[cfg(debug_assertions)]
    #[serde(default)]
    allow_insecure_loopback_for_tests: bool,
}

impl RelayOpenParams {
    pub(super) fn validate_transport(&self, replica: bool) -> Result<(), WireError> {
        if self.socket_path.is_some() && !replica {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "relay.socketPath requires replica mode",
            ));
        }
        if self.socket_path.is_none() && self.base_url.is_empty() {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "relay.baseUrl is required",
            ));
        }
        Ok(())
    }

    pub(super) fn configuration(&self) -> RelayConfiguration {
        RelayConfiguration {
            base_url: self.base_url.clone(),
            socket_path: self.socket_path.clone(),
            bearer_token: self.bearer_token.clone(),
            #[cfg(debug_assertions)]
            allow_insecure_loopback_for_tests: self.allow_insecure_loopback_for_tests,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RelayWorkspaceParams {
    workspace_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PublicationStateParams {
    stage_keys: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct PullHostedParams {
    workspace_id: String,
    /// The answer lists the documents the pass holds after this object ID;
    /// from the first without it.
    #[serde(default)]
    held_after: Option<String>,
    /// The answer and its commit list the departed documents after this
    /// object ID; from the first without it.
    #[serde(default)]
    departed_after: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DismissRefusalParams {
    workspace_id: String,
    notice_id: String,
    refusal_coordinates: Vec<dohc_engine_sync::RefusalCoordinate>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClaimParams {
    workspace_id: String,
    account_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AdoptJoinIdentityParams {
    workspace_id: String,
    replication_epoch: String,
    stream_identity: String,
}

/// The coordinate the hosted feed's bootstrap names.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HostedReplicaParams {
    workspace_id: String,
    replication_epoch: String,
    stream_identity: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommitCursorParams {
    workspace_id: String,
    pending_cursor: PendingCursorParams,
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum PendingCursorParams {
    Relay { token: String },
    ShareView { token: String },
    Hosted { token: String },
}

#[derive(Clone, Copy)]
enum PendingCursorKind {
    Relay,
    ShareView,
    Hosted,
}

fn issued_as(cursor: &IssuedCursor, kind: PendingCursorKind) -> bool {
    matches!(
        (cursor, kind),
        (IssuedCursor::Relay(_), PendingCursorKind::Relay)
            | (IssuedCursor::ShareView(_), PendingCursorKind::ShareView)
            | (IssuedCursor::Hosted(_), PendingCursorKind::Hosted)
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct KeyEnvelopeUploadParams {
    workspace_id: String,
    envelope_json: String,
    #[serde(default)]
    if_match: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SharedChannelParams {
    workspace_id: String,
    share_id: String,
    channel_wire_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareViewParams {
    workspace_id: String,
    share_id: String,
    /// The selector the relay stated for this share, pinned by the caller on
    /// first read. Required, and required as an object: absent and explicit
    /// `null` both parse as "no scope", which is the one pull nothing checks.
    /// Serde refuses either — a caller with no selector must resolve one
    /// before it pulls.
    granted_selector: GrantedSelectorParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareViewEnrollParams {
    workspace_id: String,
    /// Required, for the level it carries. Recording is a level decision, and
    /// a caller that cannot state the level must not record one.
    granted_selector: GrantedSelectorParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareProposalSubmitParams {
    workspace_id: String,
    share_id: String,
    /// Required, and required as an object, for the same reason the pull
    /// requires it: a submit with no scope offers everything this replica
    /// wrote, and the level inside it is what the client refuses below `edit`
    /// on.
    granted_selector: GrantedSelectorParams,
    /// The idempotency key for one submit. No default: a generated-per-attempt
    /// id would open a second proposal on every retry of the same intent.
    submit_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareDirectPushParams {
    workspace_id: String,
    share_id: String,
    #[serde(default)]
    admin: bool,
    /// Required, for the same reason the submit requires it: the grant scopes
    /// what this replica may write, and its level decides whether it may.
    granted_selector: GrantedSelectorParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareDirectStatusParams {
    workspace_id: String,
    share_id: String,
    path: String,
    granted_selector: GrantedSelectorParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareDirectWaitingParams {
    workspace_id: String,
    share_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareFileStatusesParams {
    workspace_id: String,
    share_id: String,
    paths: Vec<String>,
    granted_selector: GrantedSelectorParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct GrantedSelectorParams {
    paths: Vec<String>,
    #[serde(default)]
    version_id: Option<String>,
    // Required: the level the caller pinned from the relay's own
    // selector. No default here — a grant whose level cannot be read is not
    // a narrower grant, it is an unreadable one, and `share_view_pull` below
    // refuses it rather than substituting a default.
    access: String,
    // A membership grant: every tracked path on main and the workspace's
    // Groups. It carries no paths and no version.
    #[serde(default)]
    whole_workspace: bool,
    // The levels the relay last listed for a membership (`ListedReach`).
    #[serde(default)]
    reach: Option<ReachParams>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReachParams {
    signature: String,
    visibility_signature: String,
    root_level: Option<String>,
    folders: Vec<ReachFolderParams>,
    group_default: String,
    groups: Vec<ReachGroupParams>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReachGroupParams {
    channel_wire_id: String,
    level: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReachFolderParams {
    path: String,
    level: String,
}

fn direct_write_json(write: &dohc_engine_sync::DirectWriteReport) -> Value {
    match &write.result {
        dohc_engine_sync::DirectWriteResult::Written => json!({
            "paths": write.paths,
            "result": "written",
        }),
        dohc_engine_sync::DirectWriteResult::Stale {
            path,
            current_blob_sha256,
        } => json!({
            "paths": write.paths,
            "result": "stale",
            "stalePath": path,
            "recoveredDraftPath": write.recovered_draft_path,
            "currentBlobSha256": current_blob_sha256,
        }),
        dohc_engine_sync::DirectWriteResult::Refused { reason } => json!({
            "paths": write.paths,
            "result": "refused",
            "reason": reason,
        }),
    }
}

fn relay_cursor_json(cursor: &RelayCursor) -> Value {
    json!({
        "kind": "relay",
        "cursor": cursor.cursor,
        "replicationEpoch": cursor.replication_epoch,
        "streamIdentity": cursor.stream_identity,
    })
}

fn changed_paths_json(changes: &[dohc_engine_sync::MomentMaterializationChange]) -> Vec<Value> {
    changes
        .iter()
        .map(|change| {
            json!({
                "versionId": change.version_id,
                "path": change.path,
                "operation": change.operation,
                "contentKind": change.content_kind,
            })
        })
        .collect()
}

fn refusals_json(refusals: Vec<dohc_engine_sync::ReplicationRefusal>) -> Vec<Value> {
    refusals
        .into_iter()
        .map(|refusal| {
            json!({
                "workspaceId": refusal.workspace_id,
                "originId": refusal.origin_id,
                "originSeq": refusal.origin_seq,
                "opKind": refusal.op_kind,
                "code": refusal.reason.code(),
                "reason": refusal.reason.message(),
            })
        })
        .collect()
}

/// How much of a hosted pull's answer its held list, then its departed list,
/// take before the rest of the answer fills, so however much else a pass
/// reports, both lists page on.
const HELD_PROGRESS_BYTES: usize = 64 * 1024;
const DEPARTED_PROGRESS_BYTES: usize = 16 * 1024;

fn encoded_len(value: &Value) -> usize {
    serde_json::to_vec(value).map_or(usize::MAX, |bytes| bytes.len())
}

/// The leading `values` that keep the answer within `limit` bytes, counted
/// into `size`, and how many it leaves out.
fn fit(values: Vec<Value>, size: &mut usize, limit: usize) -> (Vec<Value>, usize) {
    let total = values.len();
    let mut listed = Vec::new();
    for value in values {
        // A comma separates each entry from the one before it.
        let next = size
            .saturating_add(encoded_len(&value))
            .saturating_add(usize::from(!listed.is_empty()));
        if next > limit {
            break;
        }
        *size = next;
        listed.push(value);
    }
    let omitted = total.saturating_sub(listed.len());
    (listed, omitted)
}

/// Lists held documents from `entries` while each keeps the answer within
/// `limit` bytes with its ID as `heldThrough`, and the first always. `stop`
/// keeps what the last one's ID adds past `null`.
fn list_held(
    entries: &mut Peekable<btree_map::Range<'_, String, dohc_engine_sync::HostedHold>>,
    paths: &BTreeMap<String, String>,
    held: &mut Vec<Value>,
    size: &mut usize,
    stop: &mut usize,
    limit: usize,
) -> Result<(), WireError> {
    while let Some(&(object_id, hold)) = entries.peek() {
        let summary = hosted_hold_json(object_id, hold, paths.get(object_id).map(String::as_str))?;
        let next = size
            .saturating_add(encoded_len(&summary))
            .saturating_add(usize::from(!held.is_empty()));
        let through = json_string_encoded_len(object_id).saturating_sub("null".len());
        if !held.is_empty() && next.saturating_add(through) > limit {
            break;
        }
        *size = next;
        *stop = through;
        held.push(summary);
        entries.next();
    }
    Ok(())
}

fn departed_from<'a>(
    departed: &'a [String],
    after: Option<&str>,
) -> Peekable<std::slice::Iter<'a, String>> {
    let start = departed.partition_point(|id| after.is_some_and(|after| id.as_str() <= after));
    departed[start..].iter().peekable()
}

/// Lists departed documents from `ids` as [`list_held`] lists held ones.
fn list_departed(
    ids: &mut Peekable<std::slice::Iter<'_, String>>,
    departed: &mut Vec<Value>,
    size: &mut usize,
    stop: &mut usize,
    limit: usize,
) {
    while let Some(&object_id) = ids.peek() {
        let next = size
            .saturating_add(json_string_encoded_len(object_id))
            .saturating_add(usize::from(!departed.is_empty()));
        let through = json_string_encoded_len(object_id).saturating_sub("null".len());
        if !departed.is_empty() && next.saturating_add(through) > limit {
            break;
        }
        *size = next;
        *stop = through;
        departed.push(Value::String(object_id.clone()));
        ids.next();
    }
}

/// A held document as `newlyHeld` names it: only what the relay needs to hold it.
fn newly_held_json(object_id: &str, hold: &dohc_engine_sync::HostedHold) -> Value {
    let mut held = json!({"objectId": object_id, "reason": hold.reason()});
    if let dohc_engine_sync::HostedHold::ReleasedLineageUnsettled { binding, .. } = hold {
        held["bindingDigest"] = json!(binding.digest());
    }
    held
}

/// A hosted pass answering request `request_id`, with its cursor issued as
/// `pending_cursor`, in at most `budget` bytes of serialized response. Each
/// list takes its entries in order while they fit:
/// - `held` names the documents the pass leaves held after `held_after`, in
///   object ID order, and the first always, so paging moves on. It fills
///   [`HELD_PROGRESS_BYTES`] before the other lists and the rest after them.
///   `heldThrough` is null once the list reaches the last of them, or else
///   the last one listed, after which the next pull asks. Between
///   `held_after` and there, a document not listed is not held; past there,
///   the answer says nothing.
/// - `departed` pages the same way after `departed_after`, through
///   `departedThrough`: the documents that left the scope and are not gone
///   yet. It fills [`DEPARTED_PROGRESS_BYTES`] after the held list's share.
/// - `newlyHeld` names held documents the pass moved from ready, wherever
///   they fall. With `newlyHeldOmitted` above zero, some are left out.
/// - `refusals`, `sharingDeclined` and `changedPaths` report what the engine
///   keeps itself; each count says how many of them do not fit.
fn hosted_pass_json(
    request_id: u64,
    pass: HostedPassOutcome,
    departed: Vec<String>,
    pending_cursor: Value,
    held_after: Option<&str>,
    departed_after: Option<&str>,
    budget: usize,
) -> Result<Value, WireError> {
    // Each count is measured at its widest.
    let mut result = json!({
        "fetched": pass.fetched,
        "hasMore": pass.has_more,
        "applied": pass.applied,
        "refused": pass.refused,
        "skipped": pass.skipped,
        "conflictsOpened": pass.conflicts_opened,
        "changedPaths": [],
        "changedPathsOmitted": u64::MAX,
        "refusals": [],
        "refusalsOmitted": u64::MAX,
        "sharingDeclined": [],
        "sharingDeclinedOmitted": u64::MAX,
        "held": [],
        "heldThrough": null,
        "newlyHeld": [],
        "newlyHeldOmitted": u64::MAX,
        "departed": [],
        "departedThrough": null,
        "pendingCursor": pending_cursor,
    });
    let mut size = response_encoded_bytes(request_id, &result);
    let after = held_after.map_or(Bound::Unbounded, Bound::Excluded);
    let mut entries = pass
        .held
        .range::<str, _>((after, Bound::Unbounded))
        .peekable();
    let mut held = Vec::new();
    let mut held_stop = 0;
    let share = size.saturating_add(HELD_PROGRESS_BYTES).min(budget);
    list_held(
        &mut entries,
        &pass.held_paths,
        &mut held,
        &mut size,
        &mut held_stop,
        share,
    )?;
    let mut ids = departed_from(&departed, departed_after);
    let mut listed = Vec::new();
    let mut departed_stop = 0;
    let share = size
        .saturating_add(DEPARTED_PROGRESS_BYTES)
        .min(budget.saturating_sub(held_stop));
    list_departed(&mut ids, &mut listed, &mut size, &mut departed_stop, share);
    let room = budget
        .saturating_sub(held_stop)
        .saturating_sub(departed_stop);
    let newly_held = pass
        .newly_held
        .iter()
        .filter_map(|object_id| Some(newly_held_json(object_id, pass.held.get(object_id)?)))
        .collect();
    let (newly_held, newly_held_omitted) = fit(newly_held, &mut size, room);
    let (refusals, refusals_omitted) = fit(refusals_json(pass.refusals), &mut size, room);
    let (sharing_declined, sharing_declined_omitted) = fit(
        sharing_declined_json(pass.sharing_declined),
        &mut size,
        room,
    );
    let (changed_paths, changed_paths_omitted) =
        fit(changed_paths_json(&pass.changed_paths), &mut size, room);
    list_held(
        &mut entries,
        &pass.held_paths,
        &mut held,
        &mut size,
        &mut held_stop,
        budget.saturating_sub(departed_stop),
    )?;
    list_departed(
        &mut ids,
        &mut listed,
        &mut size,
        &mut departed_stop,
        budget.saturating_sub(held_stop),
    );
    if entries.peek().is_some() {
        result["heldThrough"] = held
            .last()
            .map_or(Value::Null, |hold| hold["objectId"].clone());
    }
    if ids.peek().is_some() {
        result["departedThrough"] = listed.last().cloned().unwrap_or(Value::Null);
    }
    result["held"] = Value::Array(held);
    result["newlyHeld"] = Value::Array(newly_held);
    result["newlyHeldOmitted"] = json!(newly_held_omitted);
    result["departed"] = Value::Array(listed);
    result["refusals"] = Value::Array(refusals);
    result["refusalsOmitted"] = json!(refusals_omitted);
    result["sharingDeclined"] = Value::Array(sharing_declined);
    result["sharingDeclinedOmitted"] = json!(sharing_declined_omitted);
    result["changedPaths"] = Value::Array(changed_paths);
    result["changedPathsOmitted"] = json!(changed_paths_omitted);
    if response_encoded_bytes(request_id, &result) > budget {
        return Err(WireError::new(ErrorCode::Internal, "state-corrupt"));
    }
    Ok(result)
}

/// A hosted commit in at most `budget` bytes of serialized response, measured
/// under the widest request ID. `departed` pages as its pass's list does,
/// after the same `departed_after`, or is null when unread.
fn hosted_commit_json(
    commit: dohc_engine_sync::HostedCommit,
    retirement: Result<bool, dohc_engine_runtime::RuntimeError>,
    unready: Result<Vec<String>, dohc_engine_runtime::RuntimeError>,
    departed: Result<Vec<String>, dohc_engine_runtime::RuntimeError>,
    departed_after: Option<&str>,
    budget: usize,
) -> Result<Value, WireError> {
    let has_more =
        commit.has_more || matches!(retirement, Ok(true)) || unready.is_err() || departed.is_err();
    let mut result = json!({
        "committed": commit.committed,
        "hasMore": has_more,
        "retirement": retirement.err().map(map_runtime),
        "departed": null,
        "departedThrough": null,
        "sharingDeclined": [],
    });
    let mut size = response_encoded_bytes(u64::MAX, &result);
    if let Ok(departed) = departed {
        // Measured as `null`, which is longer than `[]`.
        let mut ids = departed_from(&departed, departed_after);
        let mut listed = Vec::new();
        let mut stop = 0;
        list_departed(&mut ids, &mut listed, &mut size, &mut stop, budget);
        if ids.peek().is_some() {
            result["departedThrough"] = listed.last().cloned().unwrap_or(Value::Null);
        }
        result["departed"] = Value::Array(listed);
    }
    if response_encoded_bytes(u64::MAX, &result) > budget {
        return Err(WireError::new(ErrorCode::Internal, "state-corrupt"));
    }
    Ok(result)
}

/// A held document, which the relay must not open for live editing. A
/// released-lineage hold is named by its summary, at `path`, and its binding
/// only by its digest; one without its path answers an internal error.
fn hosted_hold_json(
    object_id: &str,
    hold: &dohc_engine_sync::HostedHold,
    path: Option<&str>,
) -> Result<Value, WireError> {
    use dohc_engine_sync::HostedHold;
    let mut held = json!({"objectId": object_id, "reason": hold.reason()});
    match hold {
        HostedHold::PathHeld { path, held_by } => {
            held["path"] = json!(path);
            held["heldBy"] = json!(held_by);
        }
        HostedHold::ConflictParentWithheld { conflict_id } => {
            held["conflictId"] = json!(conflict_id);
        }
        HostedHold::WorkWaiting | HostedHold::LiveEditUnadmitted => {}
        HostedHold::ScopePathMismatch {
            scope_path,
            head_path,
        } => {
            held["scopePath"] = json!(scope_path);
            held["headPath"] = json!(head_path);
        }
        HostedHold::ReleasedLineageUnsettled {
            binding,
            continuation,
            binding_stale,
        } => {
            let path = path.ok_or_else(|| WireError::new(ErrorCode::Internal, "state-corrupt"))?;
            held["path"] = json!(path);
            held["bindingDigest"] = json!(binding.digest());
            held["continuation"] = json!(continuation.as_str());
            held["bindingStale"] = json!(binding_stale);
        }
    }
    Ok(held)
}

fn sync_outcome_json(outcome: SyncPassOutcome) -> Value {
    match outcome {
        SyncPassOutcome::Complete {
            owner_admission_pending,
            pushed,
            fetched,
            has_more,
            applied,
            refused,
            skipped,
            conflicts_opened,
            pending_cursor,
            changed_paths,
            refusals,
            sharing_declined,
            // Record facts ride the engine event channel, not the wire result.
            record_facts: _,
        } => json!({
            "status": "complete",
            "ownerAdmissionPending":owner_admission_pending,
            "pushed": pushed,
            "fetched": fetched,
            "hasMore": has_more,
            "applied": applied,
            "refused": refused,
            "skipped": skipped,
            "conflictsOpened": conflicts_opened,
            "nextCursor": pending_cursor.as_ref().map(|cursor| cursor.cursor),
            "pendingCursor": pending_cursor.as_ref().map(relay_cursor_json),
            "changedPaths": changed_paths_json(&changed_paths),
            "refusals": refusals_json(refusals),
            "sharingDeclined": sharing_declined_json(sharing_declined),
        }),
        SyncPassOutcome::CrashedAfterRemoteCommit => {
            json!({ "status": "crashedAfterRemoteCommit" })
        }
        SyncPassOutcome::CrashedAfterApply {
            applied,
            refused,
            skipped,
            conflicts_opened,
            pending_cursor,
            changed_paths,
            refusals,
            sharing_declined,
            record_facts: _,
        } => json!({
            "status": "crashedAfterApply",
            "applied": applied,
            "refused": refused,
            "skipped": skipped,
            "conflictsOpened": conflicts_opened,
            "nextCursor": pending_cursor.cursor,
            "pendingCursor": relay_cursor_json(&pending_cursor),
            "changedPaths": changed_paths_json(&changed_paths),
            "refusals": refusals_json(refusals),
            "sharingDeclined": sharing_declined_json(sharing_declined),
        }),
    }
}

pub(super) fn sharing_declined_json(
    declines: Vec<dohc_engine_sync::SharingDeclined>,
) -> Vec<Value> {
    declines
        .into_iter()
        .map(|declined| {
            (
                (declined.version_id.clone(), declined.object_id.clone()),
                declined,
            )
        })
        .collect::<std::collections::BTreeMap<_, _>>()
        .into_values()
        .map(|declined| {
            json!({
                "objectId": declined.object_id,
                "versionId": declined.version_id,
                "lineagePruned": declined.lineage_pruned,
                "headBlobSha256": declined.head_blob_sha256,
                "path": declined.path,
                "constraint": declined.constraint,
                "limitBytes": declined.limit_bytes,
                "observedBytes": declined.observed_bytes,
            })
        })
        .collect()
}

fn relay_outcome_json(outcome: RelayOperationOutcome) -> Result<Value, WireError> {
    Ok(match outcome {
        RelayOperationOutcome::Sync(outcome) => sync_outcome_json(outcome),
        RelayOperationOutcome::CursorCommitted {
            sharing_declined, ..
        } => json!({
            "committed": true,
            "sharingDeclined": sharing_declined_json(sharing_declined),
        }),
        RelayOperationOutcome::Probe(has_content) => json!({ "hasContent": has_content }),
        RelayOperationOutcome::Claimed => json!({ "claimed": true }),
        RelayOperationOutcome::JoinIdentityAdopted => json!({ "adopted": true }),
        RelayOperationOutcome::Recovered(outcome) => json!({
            "oldOriginId": outcome.old_origin_id,
            "newOriginId": outcome.new_origin_id,
            "sharedPrefixLength": outcome.shared_prefix_length,
            "preservedOps": outcome.preserved_ops,
        }),
        RelayOperationOutcome::KeyEnvelopeUploaded { etag } => json!({ "etag": etag }),
        RelayOperationOutcome::KeyEnvelopeDownloaded {
            envelope_json,
            etag,
        } => json!({
            "envelopeJson": envelope_json,
            "etag": etag,
        }),
        RelayOperationOutcome::SharedChannelPulled(outcome) => json!({
            "fetched": outcome.fetched,
            "hasMore": outcome.has_more,
            "applied": outcome.applied,
            "refused": outcome.refused,
            "rejections": outcome.rejections.iter().map(|rejection| json!({
                "originId": rejection.origin_id,
                "originSeq": rejection.origin_seq,
                "opKind": rejection.op_kind,
                "reason": rejection.reason,
            })).collect::<Vec<_>>(),
            "skipped": outcome.skipped,
            "nextCursor": outcome.next_cursor,
        }),
        RelayOperationOutcome::SharedChannelPushed(outcome) => {
            json!({ "pushed": outcome.pushed, "setAside": outcome.set_aside })
        }
        RelayOperationOutcome::ShareViewIdentity(record) => json!({
            "identity": match record {
                dohc_engine_runtime::ShareViewIdentityRecord::Recorded => "recorded",
                dohc_engine_runtime::ShareViewIdentityRecord::AlreadyRecorded => {
                    "already-recorded"
                }
                // View and Comment send no workspace replication ops, so they
                // are given no identity. Saying "already recorded" would
                // claim a row that does not exist.
                dohc_engine_runtime::ShareViewIdentityRecord::NotRequired => "not-required",
            },
        }),
        RelayOperationOutcome::ShareProposalSubmitted(outcome) => json!({
            "submitted": outcome.submitted,
            // `null` is not "failed": it is "nothing was offered" — a share
            // below edit level, or a scan that found no change. The caller
            // reads `submitted` for the count and this for the review row.
            "proposalId": outcome.proposal_id,
            // Files the scan dropped because they are not part of this share:
            // one of their local ops named a path outside the shared paths.
            // Silence here is what leaves a recipient believing it sent work
            // it never sent.
            "skippedOutsideShare": outcome.skipped_outside_share,
            // One submit carries a bounded batch. This says another press has
            // more to offer; the engine did not count what is left.
            "morePending": outcome.more_pending,
        }),
        // Each direct write and how it ended. A stale or refused write is an
        // answer, not a failure: the recipient shows it and can send the
        // change as a proposal.
        RelayOperationOutcome::DirectWritesPushed(outcome) => json!({
            "writes": outcome.writes.iter().map(direct_write_json).collect::<Vec<_>>(),
            "morePending": outcome.more_pending,
        }),
        RelayOperationOutcome::HostedReplicaCreated => json!({ "hosted": true }),
        // Only `sync.pullHosted` answers a pass, and `sync.commitCursor` a
        // hosted commit, each fit to its budget.
        RelayOperationOutcome::HostedPass { .. }
        | RelayOperationOutcome::PullFetched(_)
        | RelayOperationOutcome::PullRetry
        | RelayOperationOutcome::HostedCursorCommitted { .. } => {
            return Err(WireError::new(
                ErrorCode::Internal,
                "unexpected hosted pass outcome",
            ));
        }
        RelayOperationOutcome::ShareViewPulled(outcome) => json!({
            "fetched": outcome.fetched,
            "hasMore": outcome.has_more,
            "applied": outcome.applied,
            "skipped": outcome.skipped,
            // Why each skipped op was skipped. A skip is silent otherwise, and
            // a share that quietly stops carrying a granter's edits is exactly
            // the state a recipient cannot diagnose without this.
            "refusals": outcome.refusals.iter().map(|refusal| json!({
                "originId": refusal.origin_id,
                "originSeq": refusal.origin_seq,
                "opKind": refusal.op_kind,
                "code": refusal.code,
                "detail": refusal.detail,
            })).collect::<Vec<_>>(),
            "nextCursor": outcome.pending_cursor.cursor,
            "changedPaths": outcome.changed_paths.into_iter().map(|change| json!({
                "path": change.path,
                "operation": change.operation,
                "contentKind": change.content_kind,
            })).collect::<Vec<_>>(),
            "pendingCursor": {
                "kind": "shareView",
                "shareId": outcome.pending_cursor.share_id,
                "cursor": outcome.pending_cursor.cursor,
            },
            // The page was selected under another reach and applied nothing.
            "reachChanged": outcome.reach_changed.map(|served| json!({
                "signature": served.signature,
                "visibilitySignature": served.visibility_signature,
            })),
        }),
    })
}

/// The selector the relay stated for this share, pinned by the caller on first
/// read, read into the grant every share RPC enforces.
///
/// Read before the relay round trip: a grant whose level this process cannot
/// read must never pin. The refusal names the accepted set, like the
/// relay's own — the caller is an agent reading this error, and "unknown share
/// access" told it nothing it could act on.
pub(super) fn share_grant(
    selector: GrantedSelectorParams,
) -> Result<dohc_engine_sync::ShareGrant, WireError> {
    let access = dohc_engine_sync::ShareAccess::parse(&selector.access).ok_or_else(|| {
        WireError::new(
            ErrorCode::InvalidParams,
            r#"access must be "view", "comment", or "edit""#,
        )
    })?;
    let scope = if selector.whole_workspace {
        if !selector.paths.is_empty() || selector.version_id.is_some() {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "a whole-workspace grant names no paths and no version",
            ));
        }
        dohc_engine_sync::ShareScope::Workspace
    } else {
        dohc_engine_sync::ShareScope::Paths(selector.paths)
    };
    let reach = match selector.reach {
        None => None,
        Some(_) if !selector.whole_workspace => {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "only a whole-workspace grant carries a reach",
            ));
        }
        Some(reach) => Some(share_reach(reach)?),
    };
    Ok(dohc_engine_sync::ShareGrant {
        reach,
        scope,
        version_id: selector.version_id,
        access,
    })
}

/// Reads a reach as `parseListedReach` does, refusing any part it cannot read.
fn share_reach(reach: ReachParams) -> Result<dohc_engine_sync::ShareReach, WireError> {
    const MAX_SIGNATURE_CHARS: usize = 512;
    const MAX_FOLDERS: usize = 100_000;
    const MAX_GROUPS: usize = 100_000;
    const MAX_WIRE_ID_CHARS: usize = 256;
    let invalid = |reason: &'static str| WireError::new(ErrorCode::InvalidParams, reason);
    let level = |value: &str| {
        dohc_engine_sync::ShareAccess::parse(value)
            .ok_or_else(|| invalid(r#"a reach level must be "view", "comment", or "edit""#))
    };
    for signature in [&reach.signature, &reach.visibility_signature] {
        if signature.is_empty() || signature.chars().count() > MAX_SIGNATURE_CHARS {
            return Err(invalid("a reach signature must be 1 to 512 characters"));
        }
    }
    if reach.folders.len() > MAX_FOLDERS {
        return Err(invalid("a reach lists at most 100000 folders"));
    }
    let root_level = reach.root_level.as_deref().map(level).transpose()?;
    let mut folders = std::collections::BTreeMap::new();
    for folder in reach.folders {
        if folder.path.split('/').any(str::is_empty) {
            return Err(invalid("a reach folder path has no empty segment"));
        }
        let level = level(&folder.level)?;
        if folders.insert(folder.path, level).is_some() {
            return Err(invalid("a reach lists each folder once"));
        }
    }
    if reach.groups.len() > MAX_GROUPS {
        return Err(invalid("a reach lists at most 100000 Groups"));
    }
    let group_default = level(&reach.group_default)?;
    let mut groups = std::collections::BTreeMap::new();
    for group in reach.groups {
        if group.channel_wire_id.is_empty()
            || group.channel_wire_id.chars().count() > MAX_WIRE_ID_CHARS
        {
            return Err(invalid("a reach Group id must be 1 to 256 characters"));
        }
        let level = level(&group.level)?;
        if groups.insert(group.channel_wire_id, level).is_some() {
            return Err(invalid("a reach lists each Group once"));
        }
    }
    Ok(dohc_engine_sync::ShareReach {
        signature: reach.signature,
        visibility_signature: reach.visibility_signature,
        root_level,
        folders,
        group_default,
        groups,
    })
}

fn recovered_origin_id() -> Result<String, WireError> {
    sync_identifier("origin")
}

pub(super) fn sync_identifier(prefix: &'static str) -> Result<String, WireError> {
    let mut entropy = [0_u8; 16];
    getrandom::fill(&mut entropy)
        .map_err(|_| WireError::new(ErrorCode::Internal, "sync-identity-generation-failed"))?;
    Ok(sync_identifier_from_entropy(prefix, entropy))
}

fn sync_identifier_from_entropy(prefix: &str, mut entropy: [u8; 16]) -> String {
    entropy[6] = (entropy[6] & 0x0f) | 0x40;
    entropy[8] = (entropy[8] & 0x3f) | 0x80;
    let hex = dohc_engine_storage::hex(&entropy);
    format!(
        "{prefix}_{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// A pull counted in `OpenWorkspace::pulls_in_flight`, uncounted on drop.
struct PullInFlight<'a>(&'a std::sync::atomic::AtomicUsize);

impl Drop for PullInFlight<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

impl EngineService {
    fn relay_open(
        &self,
        handle: Option<&WorkspaceHandle>,
        workspace_id: &str,
    ) -> Result<(Arc<OpenWorkspace>, RelayConfiguration), WireError> {
        let open = self.open(handle)?;
        validate_workspace_param(Some(workspace_id), &open.workspace_id)?;
        let configuration = open
            .relay
            .clone()
            .ok_or_else(|| WireError::new(ErrorCode::InvalidParams, "relay-not-configured"))?;
        Ok((open, configuration))
    }

    fn issue_pending_cursor(
        &self,
        handle: &WorkspaceHandle,
        open: &OpenWorkspace,
        cursor: IssuedCursor,
    ) -> Result<Value, WireError> {
        let workspace_id = open.workspace_id.as_str();
        for _ in 0..4 {
            let mut bytes = [0_u8; 32];
            getrandom::fill(&mut bytes)
                .map_err(|_| WireError::new(ErrorCode::Internal, "pending-cursor-token-failed"))?;
            let token = dohc_engine_storage::hex(&bytes);
            let (kind, wire_kind) = match &cursor {
                IssuedCursor::Relay(_) => (PendingCursorKind::Relay, "relay"),
                IssuedCursor::ShareView(_) => (PendingCursorKind::ShareView, "shareView"),
                IssuedCursor::Hosted(_) => (PendingCursorKind::Hosted, "hosted"),
            };
            let mut pending = lock(&self.pending_cursors);
            if pending.contains_key(&token) {
                continue;
            }
            pending.retain(|_, issued| {
                issued.handle != *handle
                    || issued.workspace_id != workspace_id
                    || !issued_as(&issued.cursor, kind)
            });
            let issue = open.cursors_issued[kind as usize].fetch_add(1, Ordering::Relaxed) + 1;
            pending.insert(
                token.clone(),
                PendingCursor {
                    handle: handle.clone(),
                    workspace_id: workspace_id.to_owned(),
                    cursor,
                    materialization_paths: Vec::new(),
                    materialized: false,
                    reconcile_collections: false,
                    notify_editors: false,
                    departed_after: None,
                    issue,
                },
            );
            return Ok(json!({ "kind": wire_kind, "token": token }));
        }
        Err(WireError::new(
            ErrorCode::Internal,
            "pending-cursor-token-collision",
        ))
    }

    fn consume_pending_cursor(
        &self,
        handle: &WorkspaceHandle,
        workspace_id: &str,
        kind: PendingCursorKind,
        token: &str,
    ) -> Result<PendingCursor, WireError> {
        let mut pending = lock(&self.pending_cursors);
        let valid = pending.get(token).is_some_and(|issued| {
            issued.handle == *handle
                && issued.workspace_id == workspace_id
                && issued_as(&issued.cursor, kind)
        });
        if !valid {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "invalid-pending-cursor",
            ));
        }
        pending
            .remove(token)
            .ok_or_else(|| WireError::new(ErrorCode::InvalidParams, "invalid-pending-cursor"))
    }

    /// A commit answered CANCELLED or DEADLINE_EXCEEDED did not land, so its
    /// token stays usable for the retry. A closed workspace, or a cursor of
    /// the same kind issued since, even one already committed, leaves
    /// nothing to restore.
    fn restore_pending_cursor(
        &self,
        open: &Arc<OpenWorkspace>,
        kind: PendingCursorKind,
        token: String,
        cursor: PendingCursor,
    ) {
        let handles = lock(&self.handles);
        if !handles
            .get(&cursor.handle)
            .is_some_and(|bound| Arc::ptr_eq(bound, open))
        {
            return;
        }
        let mut pending = lock(&self.pending_cursors);
        if open.cursors_issued[kind as usize].load(Ordering::Relaxed) == cursor.issue {
            pending.insert(token, cursor);
        }
    }

    pub(super) async fn relay_execute(
        &self,
        ctx: &RequestContext,
        open: &OpenWorkspace,
        configuration: RelayConfiguration,
        operation: RelayOperation,
        label: &str,
    ) -> Result<RelayOperationOutcome, WireError> {
        let reservation = if matches!(
            operation,
            RelayOperation::Push { .. }
                | RelayOperation::SubmitShareProposal { .. }
                | RelayOperation::PushDirectWrites { .. }
        ) {
            self.relay_sync_admission()
                .map(|(_, admission)| admission.reserve())
                .transpose()?
        } else {
            None
        };
        let cancellation = OperationCancellation::new(ctx);
        let fetching = matches!(&operation, RelayOperation::FetchPull { .. });
        let relay = open.actor.relay(
            configuration,
            operation,
            self.leases.scoped(&open.root),
            cancellation.token(),
            reservation,
        );
        tokio::pin!(relay);
        Self::read_under_ctx(&cancellation, label, async {
            tokio::select! {
                biased;
                () = open.pull_fetch_cancel.cancelled(), if fetching => {
                    cancellation.token.cancel();
                    relay.await
                }
                result = &mut relay => result,
            }
        })
        .await
    }

    /// Run a relay step that can abandon an unfinished ordinary pull: a final
    /// claim refusal, which the step saves and then answers with, or a
    /// replication identity change. Once the pull's token is gone, the
    /// Collections update it held back runs, whatever the step answered.
    async fn wake_after_abandoned_pull<T>(
        &self,
        ctx: &RequestContext,
        open: &OpenWorkspace,
        step: impl std::future::Future<Output = Result<T, WireError>>,
    ) -> Result<T, WireError> {
        let unfinished = || {
            open.actor
                .ordinary_pull_unfinished(open.workspace_id.clone())
        };
        // A token that cannot be read counts as set: the read after decides.
        let held = unfinished().await.unwrap_or(true);
        let answer = step.await;
        if held && matches!(unfinished().await, Ok(false)) {
            self.collections_changed(ctx, open).await;
        }
        answer
    }

    pub(super) async fn release_fetched_pull(
        open: &OpenWorkspace,
        page: &Arc<dohc_engine_sync::PreparedOrdinaryPull>,
    ) -> Result<(), WireError> {
        open.actor
            .abandon_prepared_pull(open.workspace_id.clone(), Arc::clone(page))
            .await
            .map(|_| ())
            .map_err(map_runtime)
    }

    async fn abandon_fetched_pull(
        &self,
        open: &OpenWorkspace,
        page: &Arc<dohc_engine_sync::PreparedOrdinaryPull>,
    ) -> Result<(), WireError> {
        let answer = Self::release_fetched_pull(open, page).await;
        if matches!(
            open.actor
                .ordinary_pull_unfinished(open.workspace_id.clone())
                .await,
            Ok(false)
        ) {
            self.collections_changed(&RequestContext::unbounded(), open)
                .await;
        }
        answer
    }

    pub(super) async fn sync_push(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: RelayWorkspaceParams = parse(params)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let push = || -> Result<RelayOperation, WireError> {
            Ok(RelayOperation::Push {
                workspace_id: open.workspace_id.clone(),
                now_ms: now_ms()?,
                max_read_bytes: self
                    .relay_sync_admission()
                    .map_or(0, |(policy, _)| policy.max_read_bytes),
            })
        };
        let mut outcome = self
            .relay_execute(ctx, &open, configuration, push()?, "sync.push")
            .await?;
        // A push can be what makes enrollment ready. The sweep inside it left
        // each open document to its session. Claim those now, then request a
        // fresh push budget for the newly queued bytes.
        let (claimed, declined) = self
            .originate_live_sessions(&open, landed_wait_until(ctx))
            .await;
        if claimed > 0
            && let RelayOperationOutcome::Sync(SyncPassOutcome::Complete { has_more, .. }) =
                &mut outcome
        {
            *has_more = true;
        }
        if let RelayOperationOutcome::Sync(SyncPassOutcome::Complete {
            sharing_declined, ..
        }) = &mut outcome
        {
            sharing_declined.extend(declined);
        }
        self.settle_owed_collections(ctx, &open).await;
        relay_outcome_json(outcome)
    }

    /// Claim the unclaimed lineage of every live editor session in `open`
    /// for the relay, once enrollment is ready, and hand each session its
    /// claim. The session lock is held from before the claims are read until
    /// every claim is handed over, so no write of these sessions can expect
    /// the old claim. The work runs in its own task: a caller dropped on
    /// cancellation or deadline cannot release the lock between a committed
    /// claim and its handover. Each editor is then told to resync, which is
    /// how its client learns the claim. Returns how many lineages were
    /// claimed, and any declined as too large to share.
    ///
    /// It follows a landed push or commit, which answers with what landed,
    /// so it ignores the request's cancellation and waits for the session
    /// lock only until `until`. A failure, or a lock still held then, leaves
    /// the rest unclaimed, and the next push or commit claims them, as it
    /// retries enrollment.
    async fn originate_live_sessions(
        &self,
        open: &Arc<OpenWorkspace>,
        until: tokio::time::Instant,
    ) -> (usize, Vec<dohc_engine_sync::SharingDeclined>) {
        if open.mode == super::workspace::WorkspaceOpenMode::Passive {
            return (0, Vec::new());
        }
        let Ok(serial) =
            tokio::time::timeout_at(until, Arc::clone(&open.session_ops).lock_owned()).await
        else {
            return (0, Vec::new());
        };
        let handles: Vec<WorkspaceHandle> = lock(&self.handles)
            .iter()
            .filter(|(_, candidate)| Arc::ptr_eq(candidate, open))
            .map(|(handle, _)| handle.clone())
            .collect();
        let unclaimed: Vec<(String, DocKey)> = lock(&self.sessions)
            .iter()
            .filter(|(_, session)| {
                handles.contains(&session.workspace)
                    && session.lineage_claim_id.is_none()
                    && session.owner_draft.is_none()
                    && session.restore_generation.is_none()
            })
            .map(|(session_id, session)| (session_id.clone(), session.key.clone()))
            .collect();
        if unclaimed.is_empty() {
            return (0, Vec::new());
        }
        let sessions = Arc::clone(&self.sessions);
        let events = self.events.clone();
        let actor = open.actor.clone();
        let Ok(now) = now_ms() else {
            eprintln!("engine: live origination deferred: system clock unavailable");
            return (0, Vec::new());
        };
        let task = tokio::spawn(async move {
            let _serial = serial;
            let mut claimed = 0;
            let mut declined = Vec::new();
            let originated = async {
                for (session_id, key) in unclaimed {
                    let (claim, decline) = actor
                        .ydoc_originate_live_lineage(
                            key,
                            now,
                            dohc_engine_runtime::CancellationToken::new(),
                        )
                        .await?;
                    declined.extend(decline);
                    let Some(claim) = claim else { continue };
                    let handed = match lock(&sessions).get_mut(&session_id) {
                        Some(session) => {
                            session
                                .set_lineage_claim(Some(claim))
                                .map_err(dohc_engine_runtime::RuntimeError::Collab)?;
                            true
                        }
                        None => false,
                    };
                    if handed {
                        claimed += 1;
                        events.emit(
                            "ydoc.remoteUpdate",
                            json!({ "sessionId": session_id, "resyncRequired": true }),
                        );
                    }
                }
                Ok::<_, dohc_engine_runtime::RuntimeError>(())
            }
            .await;
            (claimed, declined, originated)
        });
        match task.await {
            Ok((claimed, declined, originated)) => {
                if let Err(error) = originated {
                    eprintln!("engine: live origination deferred: {error}");
                }
                (claimed, declined)
            }
            Err(error) => {
                eprintln!("engine: live origination task failed: {error}");
                (0, Vec::new())
            }
        }
    }

    pub(super) async fn sync_fetch_pull(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: RelayWorkspaceParams = parse(params)?;
        let bound_handle = handle.as_ref().ok_or_else(workspace_unavailable)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let mut pending = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => return Err(cancellation.interruption("sync.fetchPull")),
            guard = open.pending_pull.lock() => guard,
        };
        if let Some(previous) = pending.take() {
            self.abandon_fetched_pull(&open, &previous.page).await?;
        }
        let mut fetched_page = None;
        let answer = async {
            let outcome = self
                .relay_execute(
                    ctx,
                    &open,
                    configuration,
                    RelayOperation::FetchPull {
                        workspace_id: open.workspace_id.clone(),
                        settle_repairs: open.pull_repair_retries.load(Ordering::SeqCst)
                            >= MAX_PULL_REPAIR_RETRIES,
                    },
                    "sync.fetchPull",
                )
                .await?;
            let RelayOperationOutcome::PullFetched(page) = outcome else {
                return Err(WireError::new(
                    ErrorCode::Internal,
                    "unexpected pull fetch outcome",
                ));
            };
            fetched_page = Some(Arc::clone(&page));
            if !Arc::ptr_eq(&self.open(handle.as_ref())?, &open) {
                return Err(workspace_unavailable());
            }
            let token = sync_identifier("pull")?;
            *pending = Some(PendingPull {
                handle: bound_handle.clone(),
                token: token.clone(),
                page,
            });
            Ok(json!({ "pageToken": token }))
        }
        .await;
        if answer.is_err() {
            if let Some(page) = fetched_page {
                self.abandon_fetched_pull(&open, &page).await?;
            } else if matches!(
                open.actor
                    .ordinary_pull_unfinished(open.workspace_id.clone())
                    .await,
                Ok(false)
            ) {
                self.collections_changed(&RequestContext::unbounded(), &open)
                    .await;
            }
        }
        answer
    }

    pub(super) async fn sync_apply_pull(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ApplyPullParams = parse(params)?;
        let bound_handle = handle.as_ref().ok_or_else(workspace_unavailable)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let mut pending = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => return Err(cancellation.interruption("sync.applyPull")),
            guard = open.pending_pull.lock() => guard,
        };
        if !pending
            .as_ref()
            .is_some_and(|page| page.handle == *bound_handle && page.token == params.page_token)
        {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "pull page token is stale or foreign",
            ));
        }
        let fetched = pending.take().expect("validated pull page");
        let held_page = Arc::clone(&fetched.page);
        lock(&open.applying_pulls).push(Arc::clone(&held_page));
        let _applying = ApplyingPull {
            open: &open,
            page: Arc::clone(&held_page),
        };
        drop(pending);
        let answer = self
            .apply_fetched_pull(ctx, &open, configuration, fetched)
            .await;
        if answer.is_err() && !held_page.apply_began() {
            self.abandon_fetched_pull(&open, &held_page).await?;
        }
        answer
    }

    async fn apply_fetched_pull(
        &self,
        ctx: &RequestContext,
        open: &Arc<OpenWorkspace>,
        configuration: RelayConfiguration,
        fetched: PendingPull,
    ) -> Result<Value, WireError> {
        let PendingPull { handle, page, .. } = fetched;
        // A Collections update already admitted under the gate runs before
        // this pull places a page, and none is admitted until the pull is
        // between pages or done. Fetching does not enter this gate.
        let pulling = if self.reconciles_collections_itself(open) {
            let cancellation = OperationCancellation::new(ctx);
            let _apply = tokio::select! {
                biased;
                () = cancellation.token.cancelled() => return Err(cancellation.interruption("sync.applyPull")),
                guard = open.capture_apply_gate.lock() => guard,
            };
            open.pulls_in_flight.fetch_add(1, Ordering::SeqCst);
            Some(PullInFlight(&open.pulls_in_flight))
        } else {
            None
        };
        let operation = RelayOperation::ApplyPull {
            workspace_id: open.workspace_id.clone(),
            page: Arc::clone(&page),
            now_ms: now_ms()?,
        };
        let outcome = self
            .relay_execute(ctx, open, configuration, operation, "sync.applyPull")
            .await?;
        if matches!(&outcome, RelayOperationOutcome::PullRetry) {
            drop(pulling);
            open.pull_repair_retries.fetch_add(1, Ordering::SeqCst);
            self.abandon_fetched_pull(open, &page).await?;
            eprintln!("engine: sync pull retry: waiting for repairs");
            return Ok(json!({"status": "retry"}));
        }
        open.pull_repair_retries.store(0, Ordering::SeqCst);
        let passive = open.mode == super::workspace::WorkspaceOpenMode::Passive;
        // Reconcile only once the terminal page's cursor commits, which ends
        // the pull's token. A relation target may be on a later page, and
        // dangling-link cleanup must not observe the pull's partial state. The
        // bounded outcome does not expose whether an earlier page applied a
        // collection change, so the terminal page queues one reconciliation
        // even when that page itself was empty.
        let reconcile_at_commit = !passive
            && matches!(
                &outcome,
                RelayOperationOutcome::Sync(SyncPassOutcome::Complete {
                    has_more: false,
                    ..
                })
            );
        drop(pulling);
        // Post-commit: every applied envelope's record changes are durable,
        // even on a crash after apply (the cursor retries; the durable layer
        // dedupes, so a replay derives no second fact set).
        if !passive
            && let RelayOperationOutcome::Sync(
                SyncPassOutcome::Complete { record_facts, .. }
                | SyncPassOutcome::CrashedAfterApply { record_facts, .. },
            ) = &outcome
        {
            for facts in record_facts {
                emit_record_events(&self.events, &open.workspace_id, facts);
            }
        }
        // Every terminal page asks, whether or not it applied anything, once
        // its files are written and its cursor commits: an earlier request may
        // have been dropped, and the parked updates are the debt, which only
        // the editor's resync clears.
        let notify_editors = !passive
            && matches!(
                &outcome,
                RelayOperationOutcome::Sync(SyncPassOutcome::Complete {
                    has_more: false,
                    ..
                })
            );
        let pending = match &outcome {
            RelayOperationOutcome::Sync(SyncPassOutcome::Complete {
                pending_cursor: Some(cursor),
                ..
            })
            | RelayOperationOutcome::Sync(SyncPassOutcome::CrashedAfterApply {
                pending_cursor: cursor,
                ..
            }) => Some(IssuedCursor::Relay(cursor.clone())),
            _ => None,
        };
        let materialization_paths = match &outcome {
            RelayOperationOutcome::Sync(
                SyncPassOutcome::Complete { changed_paths, .. }
                | SyncPassOutcome::CrashedAfterApply { changed_paths, .. },
            ) => changed_paths.clone(),
            _ => Vec::new(),
        };
        let mut result = relay_outcome_json(outcome)?;
        if let Some(cursor) = pending {
            let issued = self.issue_pending_cursor(&handle, open, cursor)?;
            let token = issued["token"]
                .as_str()
                .ok_or_else(|| WireError::new(ErrorCode::Internal, "invalid issued cursor"))?;
            {
                let mut pending = lock(&self.pending_cursors);
                let entry = pending.get_mut(token).ok_or_else(|| {
                    WireError::new(ErrorCode::Internal, "issued cursor disappeared")
                })?;
                entry.materialization_paths = materialization_paths;
                entry.reconcile_collections = reconcile_at_commit;
                entry.notify_editors = notify_editors;
            }
            result["pendingCursor"] = issued;
        } else {
            if notify_editors {
                self.notify_editors_behind(ctx, open).await;
            }
            if reconcile_at_commit {
                // Nothing to materialize or commit: the page's changes are in place.
                self.collections_changed(ctx, open).await;
            }
        }
        Ok(result)
    }

    async fn notify_editors_behind(&self, ctx: &RequestContext, open: &Arc<OpenWorkspace>) {
        let handles: Vec<WorkspaceHandle> = lock(&self.handles)
            .iter()
            .filter(|(_, candidate)| Arc::ptr_eq(candidate, open))
            .map(|(handle, _)| handle.clone())
            .collect();
        let (session_ids, sessions): (Vec<String>, Vec<(DocKey, String)>) = lock(&self.sessions)
            .iter()
            .filter(|(_, session)| {
                handles.contains(&session.workspace)
                    && session.owner_draft.is_none()
                    && session.restore_generation.is_none()
            })
            .filter_map(|(session_id, session)| {
                let lineage_claim_id = session.lineage_claim_id.clone()?;
                Some((session_id.clone(), (session.key.clone(), lineage_claim_id)))
            })
            .unzip();
        if sessions.is_empty() {
            return;
        }
        let cancellation = OperationCancellation::new(ctx);
        match open
            .actor
            .ydoc_sessions_behind(sessions, cancellation.token())
            .await
        {
            Ok(behind) => {
                for (session_id, _) in session_ids.iter().zip(behind).filter(|(_, is)| *is) {
                    self.events.emit(
                        "ydoc.remoteUpdate",
                        json!({ "sessionId": session_id, "resyncRequired": true }),
                    );
                }
            }
            Err(dohc_engine_runtime::RuntimeError::Cancelled) => {}
            Err(error) => eprintln!("engine: open editor resync check failed: {error}"),
        }
    }

    pub(super) async fn sync_materialize_pending_cursor(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: CommitCursorParams = parse(params)?;
        let bound_handle = handle.as_ref().ok_or_else(workspace_unavailable)?;
        let (open, _) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let (kind, token) = match params.pending_cursor {
            PendingCursorParams::Relay { token } => (PendingCursorKind::Relay, token),
            PendingCursorParams::Hosted { token } => (PendingCursorKind::Hosted, token),
            PendingCursorParams::ShareView { .. } => {
                return Err(WireError::new(
                    ErrorCode::InvalidParams,
                    "ordinary materialization requires relay cursor",
                ));
            }
        };
        let paths = {
            let mut pending = lock(&self.pending_cursors);
            let issued = pending
                .get_mut(&token)
                .filter(|issued| {
                    issued.handle == *bound_handle
                        && issued.workspace_id == open.workspace_id
                        && issued_as(&issued.cursor, kind)
                })
                .ok_or_else(|| {
                    WireError::new(ErrorCode::InvalidParams, "invalid-pending-cursor")
                })?;
            issued.materialized = false;
            issued.materialization_paths.clone()
        };
        let cancellation = OperationCancellation::new(ctx);
        let _apply = tokio::select! {
            biased;
            () = cancellation.token.cancelled() => return Err(cancellation.interruption("sync.materializePendingCursor")),
            guard = Arc::clone(&open.capture_apply_gate).lock_owned() => guard,
        };
        // The page stops for cancellation only before it changes anything.
        Self::read_under_ctx(
            &cancellation,
            "sync.materializePendingCursor",
            open.actor.materialize_relay_page(
                open.workspace_id.clone(),
                open.root.clone(),
                paths,
                Arc::new(self.self_writes.scoped(&open.root)),
                now_ms()?,
                cancellation.token(),
            ),
        )
        .await?;
        if !Arc::ptr_eq(&open, &self.open(Some(bound_handle))?) {
            return Err(workspace_unavailable());
        }
        let mut pending = lock(&self.pending_cursors);
        let issued = pending
            .get_mut(&token)
            .filter(|issued| {
                issued.handle == *bound_handle && issued.workspace_id == open.workspace_id
            })
            .ok_or_else(|| WireError::new(ErrorCode::InvalidParams, "invalid-pending-cursor"))?;
        issued.materialized = true;
        Ok(json!({"materialized": true}))
    }

    pub(super) async fn sync_commit_cursor(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: CommitCursorParams = parse(params)?;
        let bound_handle = handle.as_ref().ok_or_else(workspace_unavailable)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let (kind, token) = match params.pending_cursor {
            PendingCursorParams::Relay { token } => (PendingCursorKind::Relay, token),
            PendingCursorParams::ShareView { token } => (PendingCursorKind::ShareView, token),
            PendingCursorParams::Hosted { token } => (PendingCursorKind::Hosted, token),
        };
        if self.configured_live_host.get().is_some()
            && !lock(&self.pending_cursors)
                .get(&token)
                .is_some_and(|issued| {
                    issued.handle == *bound_handle
                        && issued.workspace_id == open.workspace_id
                        && issued.materialized
                })
        {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "ordinary cursor materialization is incomplete",
            ));
        }
        let page_paths = lock(&self.pending_cursors)
            .get(&token)
            .filter(|issued| {
                matches!(kind, PendingCursorKind::Relay)
                    && issued.handle == *bound_handle
                    && issued.workspace_id == open.workspace_id
                    && issued_as(&issued.cursor, kind)
                    && !issued.materialized
            })
            .map(|issued| issued.materialization_paths.clone())
            .unwrap_or_default();
        if !page_paths.is_empty() {
            let cancellation = OperationCancellation::new(ctx);
            let _apply = tokio::select! {
                biased;
                () = cancellation.token.cancelled() => return Err(cancellation.interruption("sync.commitCursor")),
                guard = Arc::clone(&open.capture_apply_gate).lock_owned() => guard,
            };
            Self::read_under_ctx(
                &cancellation,
                "sync.commitCursor",
                open.actor.end_relay_page_projection_writes(
                    open.workspace_id.clone(),
                    open.root.clone(),
                    page_paths,
                    Arc::new(self.self_writes.scoped(&open.root)),
                    now_ms()?,
                ),
            )
            .await?;
        }
        let consumed =
            self.consume_pending_cursor(bound_handle, &open.workspace_id, kind, &token)?;
        let reconcile_collections = consumed.reconcile_collections;
        let notify_editors = consumed.notify_editors;
        let departed_after = consumed.departed_after.clone();
        let share_view = matches!(&consumed.cursor, IssuedCursor::ShareView(_));
        let hosted = matches!(&consumed.cursor, IssuedCursor::Hosted(_));
        let operation = match consumed.cursor.clone() {
            IssuedCursor::Relay(cursor) => RelayOperation::CommitCursor {
                workspace_id: open.workspace_id.clone(),
                cursor,
                now_ms: now_ms()?,
            },
            IssuedCursor::ShareView(cursor) => RelayOperation::CommitShareViewCursor {
                workspace_id: open.workspace_id.clone(),
                cursor,
            },
            IssuedCursor::Hosted(cursor) => RelayOperation::CommitHostedCursor {
                workspace_id: open.workspace_id.clone(),
                cursor,
                root: open.root.clone(),
                now_ms: now_ms()?,
            },
        };
        let executed = if hosted {
            self.hosted_execute(ctx, &open, configuration, operation, "sync.commitCursor")
                .await
        } else {
            self.relay_execute(ctx, &open, configuration, operation, "sync.commitCursor")
                .await
        };
        let mut outcome = match executed {
            Err(error)
                if matches!(
                    error.code,
                    ErrorCode::Cancelled | ErrorCode::DeadlineExceeded
                ) =>
            {
                self.restore_pending_cursor(&open, kind, token, consumed);
                return Err(error);
            }
            executed => executed?,
        };
        let landed = after_landing(ctx);
        let committed = match &outcome {
            RelayOperationOutcome::HostedCursorCommitted { commit, .. } => commit.committed,
            _ => true,
        };
        if notify_editors && committed {
            self.notify_editors_behind(&landed, &open).await;
        }
        // A hosted replica takes no part in enrollment. A pass fetched under
        // a scope that has since moved commits nothing. A commit that kept a
        // document held for the pass that writes its files has more to pull,
        // as does one that parked a departed document: work that waited for
        // its path. Parking that failed is reported as the error it would
        // have been, beside the commit that stands. A commit that could not
        // read what it left unready, or what departed documents remain, has
        // more to pull, whose pass releases or reports them, or says why it
        // cannot. `departed` is null when unread.
        if hosted {
            let RelayOperationOutcome::HostedCursorCommitted {
                commit,
                retirement,
                unready,
                departed,
            } = outcome
            else {
                return Err(WireError::new(
                    ErrorCode::Internal,
                    "unexpected hosted commit outcome",
                ));
            };
            return hosted_commit_json(
                commit,
                retirement,
                unready,
                departed,
                departed_after.as_deref(),
                HELD_RESPONSE_BYTE_BUDGET,
            );
        }
        if share_view && reconcile_collections {
            open.request_collection_reconcile();
        }
        // Only a terminal page's commit may reconcile: an earlier page can
        // hold a relation whose target is on a later one. An older pass's
        // terminal commit asks too, and the store keeps the update waiting
        // while a newer pass's token stands.
        let terminal_commit = reconcile_collections
            && !share_view
            && matches!(outcome, RelayOperationOutcome::CursorCommitted { .. });
        if terminal_commit {
            self.collections_landed(&open);
        }
        // A cursor commit can be what makes enrollment ready, as a push can.
        let (_, declined) = self
            .originate_live_sessions(&open, landed_wait_until(ctx))
            .await;
        if let RelayOperationOutcome::CursorCommitted {
            sharing_declined, ..
        } = &mut outcome
        {
            sharing_declined.extend(declined);
        }
        if terminal_commit {
            self.settle_owed_collections(ctx, &open).await;
        }
        relay_outcome_json(outcome)
    }

    /// `sync.remoteChanges`: how many changes that did not originate on
    /// this computer the engine has applied to the workspace. A caller
    /// records the count with a decision and compares it for equality later:
    /// an unchanged count proves no one else's change arrived in between.
    /// Restoring a backup can lower it, so it is never compared for order.
    /// It needs no relay configuration and no finished initial capture.
    pub(super) async fn sync_remote_changes(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
    ) -> Result<Value, WireError> {
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let applied = Self::read_under_ctx(
            &cancellation,
            "sync.remoteChanges",
            open.actor.remote_changes_applied(open.workspace_id.clone()),
        )
        .await?;
        Ok(json!({ "applied": applied }))
    }

    /// `sync.firstExportsHeldOpen`: the paths whose first file record waits
    /// only for an open editing session to end. Like `sync.remoteChanges`, it
    /// needs no relay configuration and no finished initial capture.
    pub(super) async fn sync_first_exports_held_open(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
    ) -> Result<Value, WireError> {
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let paths = Self::read_under_ctx(
            &cancellation,
            "sync.firstExportsHeldOpen",
            open.actor
                .first_exports_held_open(open.workspace_id.clone(), self.leases.scoped(&open.root)),
        )
        .await?;
        Ok(json!({ "paths": paths }))
    }

    /// `sync.collectionsWaiting`: whether Collections updates wait for an
    /// ordinary pull to commit its terminal page. A paused workspace still
    /// answers, so it needs no relay configuration and no finished initial
    /// capture.
    pub(super) async fn sync_collections_waiting(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
    ) -> Result<Value, WireError> {
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let waiting = Self::read_under_ctx(
            &cancellation,
            "sync.collectionsWaiting",
            open.actor
                .ordinary_pull_unfinished(open.workspace_id.clone()),
        )
        .await?;
        Ok(json!({ "waiting": waiting }))
    }

    pub(super) async fn sync_refusal_notices(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: RelayWorkspaceParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let notices = Self::read_under_ctx(
            &cancellation,
            "sync.refusalNotices",
            open.actor.sync_refusal_notices(open.workspace_id.clone()),
        )
        .await?;
        Ok(json!({"notices": notices}))
    }

    /// `sync.ordinary.publicationState`: each stage key's receipt in the open
    /// workspace and how far each journal row it lists has been pushed.
    pub(super) async fn sync_ordinary_publication_state(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: PublicationStateParams = parse(params)?;
        if params.stage_keys.len() > dohc_engine_domain::MAX_PUBLICATION_STAGE_KEYS
            || params
                .stage_keys
                .iter()
                .any(|key| key.is_empty() || key.chars().any(char::is_control))
        {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "invalid-stage-keys",
            ));
        }
        let open = self.open(handle.as_ref())?;
        let cancellation = OperationCancellation::new(ctx);
        let stages = Self::read_under_ctx(
            &cancellation,
            "sync.ordinary.publicationState",
            open.actor
                .chat_publication_state(open.workspace_id.clone(), params.stage_keys),
        )
        .await?;
        let stages: Vec<Value> = stages
            .into_iter()
            .map(|stage| match stage.receipt {
                None => json!({ "stageKey": stage.stage_key, "state": "absent" }),
                Some(receipt) => {
                    let mut answer = json!({
                        "stageKey": stage.stage_key,
                        "state": "present",
                        "outcome": receipt.outcome.as_str(),
                        "threadId": receipt.thread_id,
                        "coordinates": receipt
                            .coordinates
                            .iter()
                            .map(|coordinate| json!({
                                "originId": coordinate.origin_id,
                                "originSeq": coordinate.origin_seq,
                                "state": coordinate.state.as_str(),
                            }))
                            .collect::<Vec<_>>(),
                    });
                    if let Some(winner) = receipt.winner_message_id {
                        answer["winnerMessageId"] = json!(winner);
                    }
                    answer
                }
            })
            .collect();
        Ok(json!({ "stages": stages }))
    }

    pub(super) async fn sync_dismiss_refusal(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: DismissRefusalParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        if params.notice_id.len() != 77 || !params.notice_id.starts_with("sync-refusal-") {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "invalid refusal notice id",
            ));
        }
        if ctx.cancel.is_cancelled() {
            return Err(WireError::new(
                ErrorCode::Cancelled,
                "refusal dismissal cancelled",
            ));
        }
        open.actor
            .dismiss_sync_refusal(
                open.workspace_id.clone(),
                params.notice_id,
                params.refusal_coordinates,
            )
            .await
            .map_err(map_runtime)?;
        Ok(json!({}))
    }

    pub(super) async fn sync_probe(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: RelayWorkspaceParams = parse(params)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::Probe {
                    workspace_id: open.workspace_id.clone(),
                },
                "sync.probe",
            )
            .await?;
        relay_outcome_json(outcome)
    }

    pub(super) async fn sync_claim(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ClaimParams = parse(params)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let claim = RelayOperation::Claim {
            workspace_id: open.workspace_id.clone(),
            account_id: params.account_id,
            new_origin_id: sync_identifier("origin")?,
            new_replication_epoch: sync_identifier("epoch")?,
            new_stream_identity: sync_identifier("stream")?,
            created_at_ms: now_ms()?,
        };
        let outcome = self
            .wake_after_abandoned_pull(
                ctx,
                &open,
                self.relay_execute(ctx, &open, configuration, claim, "sync.claim"),
            )
            .await?;
        relay_outcome_json(outcome)
    }

    pub(super) async fn sync_reset_claim_refusal(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ClaimParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        Self::read_under_ctx(
            &cancellation,
            "sync.resetClaimRefusal",
            open.actor
                .reset_claim_refusal(open.workspace_id.clone(), params.account_id),
        )
        .await?;
        Ok(json!({ "reset": true }))
    }

    pub(super) async fn sync_adopt_join_identity(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: AdoptJoinIdentityParams = parse(params)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::AdoptJoinIdentity {
                    workspace_id: open.workspace_id.clone(),
                    new_origin_id: recovered_origin_id()?,
                    replication_epoch: params.replication_epoch,
                    stream_identity: params.stream_identity,
                    created_at_ms: now_ms()?,
                },
                "sync.adoptJoinIdentity",
            )
            .await?;
        relay_outcome_json(outcome)
    }

    /// `sync.createHostedReplica`: make this pristine workspace the session
    /// host's hosted replica under the coordinate the hosted feed's bootstrap
    /// names, with its main version. The daemon mints the `service-host:`
    /// origin. Call it before any other write: that write would give the
    /// workspace an ordinary identity, and a replica never changes between
    /// the two. Repeating it under the same coordinate answers the same.
    ///
    /// Each attach calls it before any other hosted call, and each call asks
    /// the relay for the highest position at the replica's origin and at the
    /// line of each note it hosts. Above what the replica numbered there, the
    /// store lost commits it pushed, and the call answers
    /// `relay-origin-diverged` before anything pulls or captures.
    pub(super) async fn sync_create_hosted_replica(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: HostedReplicaParams = parse(params)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::CreateHostedReplica {
                    workspace_id: open.workspace_id.clone(),
                    new_origin_id: format!(
                        "{}{}",
                        dohc_engine_sync::SERVICE_HOST_ORIGIN_PREFIX,
                        sync_identifier("host")?
                    ),
                    replication_epoch: params.replication_epoch,
                    stream_identity: params.stream_identity,
                    created_at_ms: now_ms()?,
                },
                "sync.createHostedReplica",
            )
            .await?;
        relay_outcome_json(outcome)
    }

    /// The namespace of the feed a hosted pull reads: the configured live
    /// host's, or none, which refuses the pull.
    fn hosted_feed_namespace(&self) -> Option<String> {
        #[cfg(feature = "harness")]
        if let Some(namespace) = &self.hosted_feed_for_harness {
            return Some(namespace.clone());
        }
        self.configured_relay_namespace()
    }

    /// `sync.pullHosted`: one pass of the hosted feed. A pass that adopted a
    /// new scope applies nothing and has no `pendingCursor`: pull again.
    /// Otherwise materialize its `pendingCursor` with
    /// `sync.materializePendingCursor`, then commit it with
    /// `sync.commitCursor`, and pull again while the pass or the commit
    /// answers `hasMore`. Adopting a scope and committing also park the
    /// documents that left the scope. The pass's held documents are listed
    /// after `heldAfter`, as many as fit; the next pull asks after its
    /// `heldThrough`, and from the first again once that is null. Departed
    /// documents page the same way, after `departedAfter` through
    /// `departedThrough`, in the pass and in its commit.
    pub(super) async fn sync_pull_hosted(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
        request_id: u64,
    ) -> Result<Value, WireError> {
        let params: PullHostedParams = parse(params)?;
        for after in [&params.held_after, &params.departed_after]
            .into_iter()
            .flatten()
        {
            super::held_documents::object_id(after)?;
        }
        let bound_handle = handle.as_ref().ok_or_else(workspace_unavailable)?;
        // The feed's namespace comes only from the configured host, and a
        // hosted pass records it with everything it keeps. Without one the
        // pull is refused before it reads or changes anything.
        let relay_namespace = self
            .hosted_feed_namespace()
            .ok_or_else(|| WireError::new(ErrorCode::Forbidden, "live host is not configured"))?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .hosted_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::PullHosted {
                    workspace_id: open.workspace_id.clone(),
                    root: open.root.clone(),
                    relay_namespace,
                    now_ms: now_ms()?,
                },
                "sync.pullHosted",
            )
            .await?;
        let RelayOperationOutcome::HostedPass {
            mut pass, departed, ..
        } = outcome
        else {
            return Err(WireError::new(
                ErrorCode::Internal,
                "unexpected hosted pass outcome",
            ));
        };
        for facts in std::mem::take(&mut pass.record_facts) {
            emit_record_events(&self.events, &open.workspace_id, &facts);
        }
        let notify_editors = !pass.has_more;
        let pending_cursor = match pass.pending_cursor.take() {
            Some(cursor) => {
                let issued =
                    self.issue_pending_cursor(bound_handle, &open, IssuedCursor::Hosted(cursor))?;
                let token = issued["token"]
                    .as_str()
                    .ok_or_else(|| WireError::new(ErrorCode::Internal, "invalid issued cursor"))?;
                let mut pending = lock(&self.pending_cursors);
                let entry = pending.get_mut(token).ok_or_else(|| {
                    WireError::new(ErrorCode::Internal, "issued cursor disappeared")
                })?;
                entry.materialization_paths = pass.changed_paths.clone();
                entry.departed_after = params.departed_after.clone();
                entry.notify_editors = notify_editors;
                drop(pending);
                issued
            }
            None => {
                if notify_editors {
                    self.notify_editors_behind(ctx, &open).await;
                }
                Value::Null
            }
        };
        hosted_pass_json(
            request_id,
            pass,
            departed,
            pending_cursor,
            params.held_after.as_deref(),
            params.departed_after.as_deref(),
            HELD_RESPONSE_BYTE_BUDGET,
        )
    }

    pub(super) async fn sync_recover_origin(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: RelayWorkspaceParams = parse(params)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let recover = RelayOperation::RecoverOrigin {
            workspace_id: open.workspace_id.clone(),
            new_origin_id: recovered_origin_id()?,
        };
        let outcome = self
            .wake_after_abandoned_pull(
                ctx,
                &open,
                self.relay_execute(ctx, &open, configuration, recover, "sync.recoverOrigin"),
            )
            .await?;
        relay_outcome_json(outcome)
    }

    pub(super) async fn keys_upload(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: KeyEnvelopeUploadParams = parse(params)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::UploadKeyEnvelope {
                    workspace_id: open.workspace_id.clone(),
                    envelope_json: params.envelope_json,
                    if_match: params.if_match,
                },
                "keys.upload",
            )
            .await?;
        relay_outcome_json(outcome)
    }

    pub(super) async fn keys_download(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: RelayWorkspaceParams = parse(params)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::DownloadKeyEnvelope {
                    workspace_id: open.workspace_id.clone(),
                },
                "keys.download",
            )
            .await?;
        relay_outcome_json(outcome)
    }

    pub(super) async fn share_channel_pull(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SharedChannelParams = parse(params)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::PullSharedChannel {
                    workspace_id: open.workspace_id.clone(),
                    share_id: params.share_id,
                    channel_wire_id: params.channel_wire_id,
                },
                "share.channel.pull",
            )
            .await?;
        relay_outcome_json(outcome)
    }

    pub(super) async fn share_channel_push(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: SharedChannelParams = parse(params)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::PushSharedChannel {
                    workspace_id: open.workspace_id.clone(),
                    share_id: params.share_id,
                    channel_wire_id: params.channel_wire_id,
                },
                "share.channel.push",
            )
            .await?;
        // An op the relay refused waits in Notices.
        if matches!(&outcome, RelayOperationOutcome::SharedChannelPushed(pushed) if pushed.set_aside > 0)
        {
            self.events.emit_refusals_changed(&open.workspace_id);
        }
        relay_outcome_json(outcome)
    }

    /// Send a membership view's own posts in Groups. The engine refuses any
    /// grant other than the whole workspace at Comment or Edit.
    pub(super) async fn share_view_push_chat(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ShareViewParams = parse(params)?;
        let granted = share_grant(params.granted_selector)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::PushShareViewGroups {
                    workspace_id: open.workspace_id.clone(),
                    share_id: params.share_id,
                    granted,
                },
                "share.view.pushChat",
            )
            .await?;
        // An op the relay refused waits in Notices.
        if matches!(&outcome, RelayOperationOutcome::SharedChannelPushed(pushed) if pushed.set_aside > 0)
        {
            self.events.emit_refusals_changed(&open.workspace_id);
        }
        relay_outcome_json(outcome)
    }

    pub(super) async fn share_view_pull(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ShareViewParams = parse(params)?;
        let granted = share_grant(params.granted_selector)?;
        let stored_visibility = granted
            .reach
            .as_ref()
            .map(|reach| reach.visibility_signature.clone());
        let bound_handle = handle.as_ref().ok_or_else(workspace_unavailable)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let share_id = params.share_id.clone();
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::PullShareView {
                    workspace_id: open.workspace_id.clone(),
                    share_id: params.share_id,
                    granted,
                },
                "share.view.pull",
            )
            .await?;
        // The relay now selects other items for this member, or moved one
        // across the edge of their reach after the copy's first page. The copy
        // may hold History the relay withholds, so it closes before this
        // answers: from here on only its rebuild reads it. A change of levels
        // alone keeps the copy: the caller reads the reach again and pulls on.
        if let RelayOperationOutcome::ShareViewPulled(pulled) = &outcome
            && let Some(served) = &pulled.reach_changed
            && let Some(stored) = stored_visibility
            && (served.visibility_signature != stored || pulled.stopped_at_move)
        {
            let manifest = crate::rebuild_manifest::RebuildManifest {
                rebuild_id: crate::rebuild_manifest::new_rebuild_id().map_err(|_| {
                    WireError::new(ErrorCode::Internal, "rebuild-id-generation-failed")
                })?,
                phase: crate::rebuild_manifest::RebuildPhase::Closed,
                share_id,
                signature: served.signature.clone(),
                visibility_signature: served.visibility_signature.clone(),
                closed_at_ms: now_ms()?,
                plan: None,
                share_refresh_existed: None,
            };
            self.close_for_rebuild(&open.root, &manifest).await?;
            let mut result = relay_outcome_json(outcome)?;
            // The page applied nothing and a closed copy commits no cursor.
            if let Some(result) = result.as_object_mut() {
                result.remove("pendingCursor");
            }
            result["rebuildId"] = json!(manifest.rebuild_id);
            return Ok(result);
        }
        let pending = match &outcome {
            RelayOperationOutcome::ShareViewPulled(outcome) => Some((
                IssuedCursor::ShareView(outcome.pending_cursor.clone()),
                // A replay after a crash can dedupe every write but still
                // complete the first cursor and make projection safe.
                outcome.applied > 0 || !outcome.changed_paths.is_empty(),
            )),
            _ => None,
        };
        let mut result = relay_outcome_json(outcome)?;
        if let Some((cursor, applied)) = pending {
            let issued = self.issue_pending_cursor(bound_handle, &open, cursor)?;
            if let Some(token) = issued["token"].as_str()
                && let Some(entry) = lock(&self.pending_cursors).get_mut(token)
            {
                entry.reconcile_collections = applied;
            }
            result["pendingCursor"] = issued;
        }
        Ok(result)
    }

    /// Record this share view's own replica identity. Run at
    /// open and again at every refresh; the engine writes the row once and
    /// later calls answer `already-recorded`.
    ///
    /// Takes no `shareId`: `sync_identity` is per WORKSPACE, and a share view
    /// mirrors exactly one share. It takes the pinned selector because the
    /// LEVEL decides — only an `edit` share can send file changes, so View
    /// and Comment record nothing — and refuses an unreadable level the same
    /// way the pull does.
    ///
    /// The three identity components are minted here, not by the caller, for
    /// the same reason `sync.claim` mints its own: the durable row is the
    /// record, so a refresh cannot re-mint an origin and split this replica's
    /// log in two. The origin is a REPLICA id — the relay namespaces this
    /// recipient's ops by share, authenticated member, and replica — so it must never be
    /// a user id, which two devices would share.
    pub(super) async fn share_view_record_identity(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ShareViewEnrollParams = parse(params)?;
        let granted = share_grant(params.granted_selector)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                // The RPC still parses the whole selector above, because a
                // caller that sends a malformed one must be refused here. The
                // operation carries only the highest level: Edit somewhere is the
                // entire decision it makes, and handing it paths would suggest
                // they matter to it.
                RelayOperation::RecordShareViewIdentity {
                    workspace_id: open.workspace_id.clone(),
                    access: granted.highest(),
                    origin_id: sync_identifier("origin")?,
                    replication_epoch: sync_identifier("epoch")?,
                    stream_identity: sync_identifier("stream")?,
                    created_at_ms: now_ms()?,
                },
                "share.view.recordIdentity",
            )
            .await?;
        relay_outcome_json(outcome)
    }

    /// Offer this replica's own edits of a received file share to the granter.
    ///
    /// Takes the same pinned selector the pull takes and refuses an unreadable
    /// level the same way. The client refuses again below `edit` — the caller
    /// states the level it pinned, and a level this process cannot read is not
    /// a narrower grant.
    pub(super) async fn share_proposal_submit(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ShareProposalSubmitParams = parse(params)?;
        let granted = share_grant(params.granted_selector)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::SubmitShareProposal {
                    workspace_id: open.workspace_id.clone(),
                    share_id: params.share_id,
                    granted,
                    submit_id: params.submit_id,
                    max_read_bytes: self
                        .relay_sync_admission()
                        .map_or(0, |(policy, _)| policy.max_read_bytes),
                },
                "share.proposal.submit",
            )
            .await?;
        relay_outcome_json(outcome)
    }

    /// Write this replica's changes to a Collection's own files directly into
    /// the granter's workspace (ADR 0013). Takes the same pinned selector the
    /// submit takes; the client writes nothing below `edit` or on a version
    /// share.
    pub(super) async fn share_direct_push(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ShareDirectPushParams = parse(params)?;
        let granted = share_grant(params.granted_selector)?;
        let (open, configuration) = self.relay_open(handle.as_ref(), &params.workspace_id)?;
        let outcome = self
            .relay_execute(
                ctx,
                &open,
                configuration,
                RelayOperation::PushDirectWrites {
                    workspace_id: open.workspace_id.clone(),
                    share_id: params.share_id,
                    granted,
                    admin: params.admin,
                    max_read_bytes: self
                        .relay_sync_admission()
                        .map_or(0, |(policy, _)| policy.max_read_bytes),
                },
                "share.direct.push",
            )
            .await?;
        relay_outcome_json(outcome)
    }

    pub(super) async fn share_direct_status(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ShareDirectStatusParams = parse(params)?;
        let granted = share_grant(params.granted_selector)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let status = Self::read_under_ctx(
            &cancellation,
            "share.direct.status",
            open.actor.share_direct_status(
                open.workspace_id.clone(),
                params.share_id,
                params.path,
                granted,
            ),
        )
        .await?;
        serde_json::to_value(status).map_err(|_| {
            WireError::new(
                ErrorCode::Internal,
                "direct-write-status-serialization-failed",
            )
        })
    }

    /// What a push that stopped in transit left unsent, so its Notice can
    /// name what waits.
    pub(super) async fn share_direct_waiting(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ShareDirectWaitingParams = parse(params)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let waiting = Self::read_under_ctx(
            &cancellation,
            "share.direct.waiting",
            open.actor
                .share_direct_waiting(open.workspace_id.clone(), params.share_id),
        )
        .await?;
        serde_json::to_value(waiting).map_err(|_| {
            WireError::new(
                ErrorCode::Internal,
                "direct-write-waiting-serialization-failed",
            )
        })
    }

    pub(super) async fn share_direct_statuses(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ShareFileStatusesParams = parse(params)?;
        if params.paths.len() > 256 {
            return Err(WireError::new(
                ErrorCode::InvalidParams,
                "too-many-share-status-paths",
            ));
        }
        let granted = share_grant(params.granted_selector)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let mut statuses = serde_json::Map::new();
        for path in params.paths {
            let status = Self::read_under_ctx(
                &cancellation,
                "share.direct.statuses",
                open.actor.share_direct_status(
                    open.workspace_id.clone(),
                    params.share_id.clone(),
                    path.clone(),
                    granted.clone(),
                ),
            )
            .await?;
            statuses.insert(
                path,
                serde_json::to_value(status).map_err(|_| {
                    WireError::new(
                        ErrorCode::Internal,
                        "direct-write-status-serialization-failed",
                    )
                })?,
            );
        }
        Ok(Value::Object(statuses))
    }

    pub(super) async fn share_record_creation_statuses(
        &self,
        ctx: &RequestContext,
        handle: Option<WorkspaceHandle>,
        params: Value,
    ) -> Result<Value, WireError> {
        let params: ShareFileStatusesParams = parse(params)?;
        let granted = share_grant(params.granted_selector)?;
        let open = self.open(handle.as_ref())?;
        validate_workspace_param(Some(&params.workspace_id), &open.workspace_id)?;
        let cancellation = OperationCancellation::new(ctx);
        let statuses = Self::read_under_ctx(
            &cancellation,
            "share.records.status",
            open.actor.share_record_creation_statuses(
                open.workspace_id.clone(),
                params.share_id,
                params.paths,
                granted,
            ),
        )
        .await?;
        serde_json::to_value(statuses).map_err(|_| {
            WireError::new(
                ErrorCode::Internal,
                "record-creation-status-serialization-failed",
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// `count` documents held for work waiting, of about 110 bytes each.
    fn waiting(count: usize) -> BTreeMap<String, dohc_engine_sync::HostedHold> {
        (0..count)
            .map(|index| {
                (
                    format!("doc-{index:05}-{}", "x".repeat(100)),
                    dohc_engine_sync::HostedHold::WorkWaiting,
                )
            })
            .collect()
    }

    /// A 300-byte identifier that sorts by `index`.
    fn long_id(index: usize) -> String {
        format!("{index:05}-{}", "x".repeat(294))
    }

    fn object_ids(list: &Value) -> Vec<String> {
        list.as_array()
            .expect("list")
            .iter()
            .map(|entry| {
                let id = entry.get("objectId").unwrap_or(entry);
                id.as_str().expect("object ID").to_owned()
            })
            .collect()
    }

    /// Every answer to the pulls that page through the pass's held and
    /// departed lists from the first, each asking after where the last
    /// answer's lists stopped and within the budget, until both reached
    /// their last.
    fn pages(pass: &HostedPassOutcome, departed: &[String]) -> Vec<Value> {
        let pending = json!({"kind": "hosted", "token": "a".repeat(64)});
        let mut pages = Vec::new();
        let (mut held_after, mut departed_after) = (None::<String>, None::<String>);
        let (mut held_done, mut departed_done) = (false, false);
        loop {
            let value = hosted_pass_json(
                7,
                pass.clone(),
                departed.to_vec(),
                pending.clone(),
                held_after.as_deref(),
                departed_after.as_deref(),
                HELD_RESPONSE_BYTE_BUDGET,
            )
            .expect("answer");
            assert!(response_encoded_bytes(7, &value) <= HELD_RESPONSE_BYTE_BUDGET);
            assert_eq!(value["pendingCursor"], pending);
            held_after = value["heldThrough"].as_str().map(str::to_owned);
            departed_after = value["departedThrough"].as_str().map(str::to_owned);
            assert!(
                held_after.is_none() || object_ids(&value["held"]).last() == held_after.as_ref()
            );
            assert!(
                departed_after.is_none()
                    || object_ids(&value["departed"]).last() == departed_after.as_ref()
            );
            held_done |= held_after.is_none();
            departed_done |= departed_after.is_none();
            pages.push(value);
            if held_done && departed_done {
                return pages;
            }
        }
    }

    /// What `list` names across `pages`, through the first page that
    /// reached its last.
    fn paged(pages: &[Value], list: &str) -> Vec<String> {
        let through = format!("{list}Through");
        let end = pages
            .iter()
            .position(|page| page[through.as_str()].is_null())
            .expect("a last page");
        pages[..=end]
            .iter()
            .flat_map(|page| object_ids(&page[list]))
            .collect()
    }

    /// Changed paths, refusals and declined shares sent whole could alone
    /// pass the budget. Each list stops where it no longer fits and counts
    /// what it leaves out. The held and departed lists keep their shares and
    /// page on, and a document the pass moved from ready to held is named,
    /// only by what the relay needs, though the page stops before it.
    #[test]
    fn a_pass_reporting_more_than_fits_cuts_each_list_and_counts_what_it_leaves_out() {
        let held = waiting(2_000);
        let last = held.keys().next_back().expect("held").clone();
        let pass = HostedPassOutcome {
            newly_held: [last.clone()].into(),
            changed_paths: (0..2_000)
                .map(|index| dohc_engine_sync::MomentMaterializationChange {
                    version_id: "main".to_owned(),
                    path: format!("docs/{}.md", long_id(index)),
                    operation: "write",
                    content_kind: "text",
                })
                .collect(),
            refusals: (0..2_000)
                .map(|index| dohc_engine_sync::ReplicationRefusal {
                    workspace_id: "workspace".to_owned(),
                    origin_id: "peer".to_owned(),
                    origin_seq: i64::try_from(index).expect("sequence"),
                    op_kind: "text.write".to_owned(),
                    reason: dohc_engine_sync::RefusalReason::InvalidInput {
                        reason: long_id(index),
                    },
                })
                .collect(),
            sharing_declined: (0..2_000)
                .map(|index| dohc_engine_sync::SharingDeclined {
                    object_id: long_id(index),
                    version_id: "main".to_owned(),
                    lineage_pruned: false,
                    head_blob_sha256: None,
                    path: format!("docs/{}.md", long_id(index)),
                    constraint: "MAX_YDOC_UPDATE_BYTES",
                    limit_bytes: 1,
                    observed_bytes: 2,
                })
                .collect(),
            held,
            ..HostedPassOutcome::default()
        };
        // A removed folder of 1,000 documents: about 300 KiB of IDs alone.
        let departed = (0..1_000).map(long_id).collect::<Vec<_>>();
        let pages = pages(&pass, &departed);
        let first = &pages[0];
        for list in ["refusals", "sharingDeclined", "changedPaths"] {
            let listed = first[list].as_array().expect("list").len() as u64;
            let omitted = first[format!("{list}Omitted")].as_u64().expect("count");
            assert!(omitted > 0, "{list} is cut");
            assert_eq!(listed + omitted, 2_000, "{list}");
        }
        let held = object_ids(&first["held"]);
        assert!(
            held.len() > 300,
            "the held list keeps its share: {}",
            held.len()
        );
        assert!(!held.contains(&last));
        assert!(object_ids(&first["departed"]).len() > 40, "{first}");
        assert_eq!(
            (&first["newlyHeld"], &first["newlyHeldOmitted"]),
            (
                &json!([{"objectId": last, "reason": "hosted-backfill-work-waiting"}]),
                &json!(0)
            )
        );
        assert!(
            paged(&pages, "held")
                .into_iter()
                .eq(pass.held.keys().cloned())
        );
        assert_eq!(paged(&pages, "departed"), departed);
    }

    #[tokio::test]
    async fn direct_status_reads_offline_and_preserves_workspace_and_path_fences() {
        let scratch = dohc_engine_testkit::ScratchDir::new().expect("scratch");
        let supervisor: &'static dohc_engine_runtime::WorkspaceSupervisor =
            Box::leak(Box::new(dohc_engine_runtime::WorkspaceSupervisor::new()));
        let service = EngineService::with_supervisor(supervisor);
        let opened = service
            .workspace_open(
                &RequestContext::unbounded(),
                json!({
                    "rootDir": scratch.path().to_string_lossy(), "workspaceId": "offline-share",
                    "captureMode": "none",
                }),
            )
            .await
            .expect("open without relay");
        let handle: WorkspaceHandle = serde_json::from_value(opened["workspace"].clone()).unwrap();
        let params = json!({
            "workspaceId": "offline-share", "shareId": "share", "path": "data/automations.yaml",
            "grantedSelector": {"paths": ["data"], "access": "edit"},
        });
        assert_eq!(
            service
                .share_direct_status(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    params.clone()
                )
                .await
                .expect("offline status"),
            json!({"contentHash": null, "state": "accepted", "canDiscard": false})
        );
        let batch = json!({
            "workspaceId": "offline-share", "shareId": "share",
            "paths": ["data/automations.yaml", "data/draft.md"],
            "grantedSelector": {"paths": ["data"], "access": "edit"},
        });
        let statuses = service
            .share_direct_statuses(
                &RequestContext::unbounded(),
                Some(handle.clone()),
                batch.clone(),
            )
            .await
            .expect("offline batch");
        assert_eq!(statuses["data/automations.yaml"]["state"], "accepted");
        assert_eq!(statuses["data/draft.md"]["state"], "accepted");
        let mut bad_batch = batch.clone();
        bad_batch["workspaceId"] = json!("other");
        assert!(
            service
                .share_direct_statuses(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    bad_batch
                )
                .await
                .is_err()
        );
        let mut bad_batch = batch.clone();
        bad_batch["paths"] = json!(["data/automations.yaml", "private/file.md"]);
        assert!(
            service
                .share_direct_statuses(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    bad_batch
                )
                .await
                .is_err()
        );
        let mut bad_batch = batch;
        bad_batch["paths"] = json!(vec!["data/file.md"; 257]);
        assert!(
            service
                .share_direct_statuses(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    bad_batch
                )
                .await
                .is_err()
        );
        let waiting = json!({"workspaceId": "offline-share", "shareId": "share"});
        assert_eq!(
            service
                .share_direct_waiting(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    waiting.clone()
                )
                .await
                .expect("nothing waiting offline"),
            json!({"pages": 0, "collectionWrites": 0, "morePending": false})
        );
        let mut other_waiting = waiting;
        other_waiting["workspaceId"] = json!("other");
        assert!(matches!(
            service
                .share_direct_waiting(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    other_waiting
                )
                .await,
            Err(WireError {
                code: ErrorCode::InvalidParams,
                ..
            })
        ));
        let mut wrong_workspace = params.clone();
        wrong_workspace["workspaceId"] = json!("other");
        assert!(matches!(
            service
                .share_direct_status(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    wrong_workspace
                )
                .await,
            Err(WireError {
                code: ErrorCode::InvalidParams,
                ..
            })
        ));
        let mut outside = params.clone();
        outside["path"] = json!("private/automations.yaml");
        assert!(
            service
                .share_direct_status(&RequestContext::unbounded(), Some(handle.clone()), outside)
                .await
                .is_err()
        );
        service
            .workspace_close(Some(handle.clone()))
            .await
            .expect("close");
        assert!(matches!(
            service
                .share_direct_status(&RequestContext::unbounded(), Some(handle), params)
                .await,
            Err(WireError {
                code: ErrorCode::WorkspaceUnavailable,
                ..
            })
        ));
    }

    /// A relay workspace with no capture driver and a fake relay address, for
    /// RPCs that only touch the local store.
    struct CursorFixture {
        scratch: dohc_engine_testkit::ScratchDir,
        workspaces: &'static dohc_engine_runtime::WorkspaceSupervisor,
        service: Arc<EngineService>,
        handle: WorkspaceHandle,
        open: Arc<OpenWorkspace>,
        workspace_id: &'static str,
        reconcile_collections: bool,
        relay: Value,
    }

    const SOURCE: &str = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    const TARGET: &str = "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    const RELATION_SCHEMA: &str =
        "fields:\n  related:\n    type: relation\n    collection: tasks\n    many: false\n";

    /// A Collection record's Markdown, related to `related` when named.
    fn record(id: &str, related: Option<&str>) -> String {
        match related {
            Some(related) => format!("---\nid: {id}\nrelated: {related}\n---\n\nRecord\n"),
            None => format!("---\nid: {id}\n---\n\nRecord\n"),
        }
    }

    impl CursorFixture {
        async fn new(workspace_id: &'static str, reconcile_collections: bool) -> Self {
            Self::with_relay(
                workspace_id,
                reconcile_collections,
                json!({ "baseUrl": "https://relay.example", "bearerToken": "test-token" }),
            )
            .await
        }

        async fn with_relay(
            workspace_id: &'static str,
            reconcile_collections: bool,
            relay: Value,
        ) -> Self {
            let workspaces: &'static dohc_engine_runtime::WorkspaceSupervisor =
                Box::leak(Box::new(dohc_engine_runtime::WorkspaceSupervisor::new()));
            Self::open_at(
                dohc_engine_testkit::ScratchDir::new().expect("scratch"),
                workspaces,
                workspace_id,
                reconcile_collections,
                relay,
            )
            .await
        }

        fn open_params(
            scratch: &dohc_engine_testkit::ScratchDir,
            workspace_id: &str,
            reconcile_collections: bool,
            relay: &Value,
        ) -> Value {
            json!({
                "rootDir": scratch.path().to_string_lossy(),
                "workspaceId": workspace_id,
                "captureMode": "none",
                "reconcileCollections": reconcile_collections,
                "relay": relay,
            })
        }

        async fn open_at(
            scratch: dohc_engine_testkit::ScratchDir,
            workspaces: &'static dohc_engine_runtime::WorkspaceSupervisor,
            workspace_id: &'static str,
            reconcile_collections: bool,
            relay: Value,
        ) -> Self {
            let params = Self::open_params(&scratch, workspace_id, reconcile_collections, &relay);
            Self::open_with(
                scratch,
                workspaces,
                workspace_id,
                reconcile_collections,
                relay,
                params,
            )
            .await
        }

        async fn open_with(
            scratch: dohc_engine_testkit::ScratchDir,
            workspaces: &'static dohc_engine_runtime::WorkspaceSupervisor,
            workspace_id: &'static str,
            reconcile_collections: bool,
            relay: Value,
            params: Value,
        ) -> Self {
            let service = Arc::new(EngineService::with_supervisor(workspaces));
            let opened = service
                .workspace_open(&RequestContext::unbounded(), params)
                .await
                .expect("workspace open");
            let handle: WorkspaceHandle =
                serde_json::from_value(opened["workspace"].clone()).expect("handle");
            let open = service.open(Some(&handle)).expect("open");
            CursorFixture {
                scratch,
                workspaces,
                service,
                handle,
                open,
                workspace_id,
                reconcile_collections,
                relay,
            }
        }

        /// Stop this daemon and open the workspace in a new one.
        async fn restart(self) -> Self {
            let CursorFixture {
                scratch,
                workspaces,
                service,
                handle,
                workspace_id,
                reconcile_collections,
                relay,
                ..
            } = self;
            service.workspace_close(Some(handle)).await.expect("close");
            drop(service);
            Self::open_at(
                scratch,
                workspaces,
                workspace_id,
                reconcile_collections,
                relay,
            )
            .await
        }

        /// The main version, and the local sync identity a chat change gives
        /// the workspace, which a cursor commit needs once it holds files.
        async fn prepare(&self) {
            self.open
                .actor
                .ensure_main_version(
                    self.workspace_id.into(),
                    1,
                    Arc::new(dohc_engine_storage::NoFaults),
                    dohc_engine_runtime::CancellationToken::new(),
                )
                .await
                .expect("main");
            self.service
                .chats_channels_create(
                    &RequestContext::unbounded(),
                    Some(self.handle.clone()),
                    json!({ "channelId": "identity", "name": "Identity", "kind": "channel", "nowMs": 1 }),
                )
                .await
                .expect("local identity");
        }

        /// Place a file as a pulled page does, in the store and on disk,
        /// without updating Collections.
        async fn pulled(&self, object: &str, path: &str, text: &str) {
            self.open
                .actor
                .versioned_text_write(
                    dohc_engine_domain::WriteText {
                        workspace_id: self.workspace_id.into(),
                        version_id: "main".into(),
                        object_id: object.into(),
                        path: path.into(),
                        text: text.into(),
                        moment_id: format!(
                            "{object}-{}",
                            dohc_engine_storage::hex_sha256(text.as_bytes())
                        ),
                        metadata_origin: "sync".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2,
                        request_id: None,
                    },
                    Arc::new(dohc_engine_storage::NoFaults),
                    dohc_engine_runtime::CancellationToken::new(),
                )
                .await
                .expect("pulled file");
            let file = self.open.root.join(path);
            std::fs::create_dir_all(file.parent().expect("folder")).expect("folder");
            std::fs::write(file, text).expect("pulled file on disk");
        }

        /// Remove a file as a pulled page does, without updating Collections.
        async fn pulled_removal(&self, path: &str) {
            self.open
                .actor
                .versioned_text_delete(
                    dohc_engine_domain::DeleteTextFile {
                        workspace_id: self.workspace_id.into(),
                        version_id: "main".into(),
                        path: path.into(),
                        moment_id: format!("delete-{path}"),
                        request_id: None,
                        metadata_origin: "sync".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 5,
                    },
                    self.open.root.clone(),
                    Arc::new(self.service.self_writes.scoped(&self.open.root)),
                    Arc::new(dohc_engine_storage::NoFaults),
                    dohc_engine_runtime::CancellationToken::new(),
                )
                .await
                .expect("pulled removal");
        }

        /// Record `tasks/source.md`'s rich document as an editor's session
        /// does, which a Collections relation cleanup edits through.
        async fn source_lineage(&self, markdown: &str) {
            let state = self
                .open
                .actor
                .ydoc_open_state(
                    self.workspace_id.into(),
                    3,
                    false,
                    None,
                    "main".into(),
                    "tasks/source.md".into(),
                    Some(dohc_engine_collab::ContentKind::Richdoc),
                    dohc_engine_runtime::CancellationToken::new(),
                )
                .await
                .expect("source state");
            let doc = dohc_engine_collab::Ydoc::wire();
            doc.apply(&state.initial_update).expect("apply");
            doc.rewrite_content_to_markdown(dohc_engine_collab::ContentKind::Richdoc, markdown)
                .expect("rewrite");
            self.open
                .actor
                .ydoc_record_update(
                    state.key,
                    "tasks/source.md".into(),
                    dohc_engine_collab::ContentKind::Richdoc,
                    state.regime,
                    doc.encode_full_state(),
                    None,
                    None,
                    state.lineage_claim_id,
                    true,
                    state.owner_seed_source,
                    None,
                    4,
                    Arc::new(dohc_engine_storage::NoFaults),
                    dohc_engine_runtime::CancellationToken::new(),
                    None,
                )
                .await
                .expect("source lineage");
        }

        /// Commit a pulled page's cursor. Only a terminal page's commit may
        /// reconcile Collections.
        async fn commit(&self, cursor: i64, terminal: bool) -> Result<Value, WireError> {
            let token = self.issue(cursor);
            lock(&self.service.pending_cursors)
                .get_mut(&token)
                .expect("issued")
                .reconcile_collections = terminal;
            let request = self.request(0, "sync.commitCursor", &token);
            self.service
                .sync_commit_cursor(
                    &RequestContext::unbounded(),
                    request.workspace,
                    request.params,
                )
                .await
        }

        async fn write(&self, path: &str, text: &str) -> Result<Value, WireError> {
            static NEXT_WRITE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
            let request_id = NEXT_WRITE.fetch_add(1, Ordering::Relaxed);
            self.service
                .versioned_text_write(
                    &RequestContext::unbounded(),
                    dohc_engine_protocol::wire::Request {
                        id: request_id,
                        method: "versionedText.write".into(),
                        workspace: Some(self.handle.clone()),
                        deadline_ms: None,
                        idempotency_key: None,
                        progress: false,
                        params: json!({
                            "workspaceId": self.workspace_id, "versionId": "main", "path": path,
                            "text": text, "origin": "api", "publish": true,
                        }),
                    },
                )
                .await
        }

        /// How many relations the workspace's Collections hold.
        fn edges(&self) -> i64 {
            rusqlite::Connection::open_with_flags(
                self.open.actor.database_path(),
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .expect("engine db")
            .query_row(
                "SELECT COUNT(*) FROM collection_relation_edges",
                [],
                |row| row.get::<_, i64>(0),
            )
            .expect("read edges")
        }

        /// The Collections' records, fields and relations without the
        /// workspace id, so two workspaces can be compared.
        fn collections_rows(&self) -> Vec<String> {
            let conn = rusqlite::Connection::open_with_flags(
                self.open.actor.database_path(),
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .expect("engine db");
            let mut rows = Vec::new();
            for query in [
                "SELECT 'record ' || json_array(version_id, record_id, collection_path, \
                 file_path, object_id, adoption_state) \
                 FROM collection_records WHERE workspace_id = ?1",
                "SELECT 'field ' || json_array(version_id, record_id, field_name, value_json, \
                 validation_status, validation_reason_json) \
                 FROM collection_record_fields WHERE workspace_id = ?1",
                "SELECT 'edge ' || json_array(version_id, source_record_id, field_name, \
                 target_record_id, target_collection_path, many) \
                 FROM collection_relation_edges WHERE workspace_id = ?1",
            ] {
                let mut statement = conn.prepare(query).expect("prepare");
                let found = statement
                    .query_map([self.workspace_id], |row| row.get::<_, String>(0))
                    .expect("query");
                rows.extend(found.map(|row| row.expect("row")));
            }
            // The engine mints the record id of the pulled tasks/moved.md, so
            // it differs in each workspace. The rows name that one id by its
            // file. Every other id stays as written.
            let mut statement = conn
                .prepare(
                    "SELECT record_id FROM collection_records \
                     WHERE workspace_id = ?1 AND file_path = 'tasks/moved.md'",
                )
                .expect("prepare");
            let minted: Vec<String> = statement
                .query_map([self.workspace_id], |row| row.get::<_, String>(0))
                .expect("query")
                .map(|row| row.expect("row"))
                .filter(|id| id != SOURCE && id != TARGET)
                .collect();
            for row in &mut rows {
                for id in &minted {
                    *row = row.replace(id.as_str(), "minted tasks/moved.md");
                }
            }
            rows.sort();
            rows
        }

        fn owed(&self) -> bool {
            self.open.collections_owed.load(Ordering::SeqCst)
        }

        fn engine_db(&self) -> rusqlite::Connection {
            let conn =
                rusqlite::Connection::open(self.open.actor.database_path()).expect("engine db");
            conn.busy_timeout(std::time::Duration::from_secs(5))
                .expect("busy timeout");
            conn
        }

        /// Start an ordinary pull pass as the store does before its first
        /// page-dependent write, and return its token.
        fn begin_pass(&self, token: &str) -> String {
            self.engine_db()
                .execute(
                    "UPDATE sync_identity SET ordinary_pull_token=?2 WHERE workspace_id=?1",
                    [self.workspace_id, token],
                )
                .expect("begin pass");
            token.to_owned()
        }

        fn pull_token(&self) -> Option<String> {
            self.engine_db()
                .query_row(
                    "SELECT ordinary_pull_token FROM sync_identity WHERE workspace_id=?1",
                    [self.workspace_id],
                    |row| row.get(0),
                )
                .expect("read pull token")
        }

        async fn collections_waiting(&self) -> bool {
            let waiting = self
                .service
                .sync_collections_waiting(&RequestContext::unbounded(), Some(self.handle.clone()))
                .await
                .expect("collections waiting");
            waiting["waiting"].as_bool().expect("waiting")
        }

        /// Commit a page of the pass `token` began, under the workspace's
        /// identity, as that pass's own cursor.
        async fn commit_pass(
            &self,
            cursor: i64,
            token: &str,
            terminal: bool,
        ) -> Result<Value, WireError> {
            let (replication_epoch, stream_identity) = self
                .engine_db()
                .query_row(
                    "SELECT replication_epoch, stream_identity FROM sync_identity \
                     WHERE workspace_id=?1",
                    [self.workspace_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .expect("identity");
            let issued = self
                .service
                .issue_pending_cursor(
                    &self.handle,
                    &self.open,
                    IssuedCursor::Relay(RelayCursor {
                        cursor,
                        replication_epoch,
                        stream_identity,
                        bootstrap_complete: true,
                        settlement_report_id: None,
                        ordinary_pull: Some(dohc_engine_sync::OrdinaryPullCompletion {
                            token: token.to_owned(),
                            terminal,
                        }),
                    }),
                )
                .expect("issue a cursor");
            let issued = issued["token"].as_str().expect("token").to_owned();
            lock(&self.service.pending_cursors)
                .get_mut(&issued)
                .expect("issued")
                .reconcile_collections = terminal;
            let request = self.request(0, "sync.commitCursor", &issued);
            self.service
                .sync_commit_cursor(
                    &RequestContext::unbounded(),
                    request.workspace,
                    request.params,
                )
                .await
        }

        /// What reconciliation can change: bindings, relations, derived
        /// fields and automation claims.
        fn collections_state(&self) -> Vec<i64> {
            let conn = self.engine_db();
            [
                "SELECT COUNT(*) FROM collection_records",
                "SELECT COUNT(*) FROM collection_relation_edges",
                "SELECT COUNT(*) FROM collection_record_fields",
                "SELECT COUNT(*) FROM automation_claims",
            ]
            .iter()
            .map(|query| conn.query_row(query, [], |row| row.get(0)).expect(query))
            .collect()
        }

        fn source_relates_to_target(&self) -> bool {
            std::fs::read_to_string(self.open.root.join("tasks/source.md"))
                .expect("source")
                .contains(&format!("related: {TARGET}"))
        }

        /// Issue a relay cursor as a pull does, and return its token.
        fn issue(&self, cursor: i64) -> String {
            let issued = self
                .service
                .issue_pending_cursor(
                    &self.handle,
                    &self.open,
                    IssuedCursor::Relay(RelayCursor {
                        cursor,
                        replication_epoch: "epoch".to_owned(),
                        stream_identity: "stream".to_owned(),
                        bootstrap_complete: true,
                        settlement_report_id: None,
                        ordinary_pull: None,
                    }),
                )
                .expect("issue a cursor");
            issued["token"].as_str().expect("token").to_owned()
        }

        fn stored_cursor(&self) -> Option<String> {
            use rusqlite::OptionalExtension;
            rusqlite::Connection::open_with_flags(
                self.open.actor.database_path(),
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .expect("engine db")
            .query_row(
                "SELECT cursor FROM sync_relay_cursors WHERE workspace_id=?1",
                [self.workspace_id],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .expect("read relay cursor")
        }

        fn request(
            &self,
            id: u64,
            method: &str,
            token: &str,
        ) -> dohc_engine_protocol::wire::Request {
            dohc_engine_protocol::wire::Request {
                id,
                method: method.into(),
                workspace: Some(self.handle.clone()),
                deadline_ms: Some(60_000),
                idempotency_key: None,
                progress: false,
                params: json!({
                    "workspaceId": self.workspace_id,
                    "pendingCursor": { "kind": "relay", "token": token },
                }),
            }
        }

        async fn close(self) {
            self.service
                .workspace_close(Some(self.handle))
                .await
                .expect("close");
        }
    }

    /// Commit A is stopped before it lands while a pull issues B and another
    /// commit spends B. A's token is obsolete, so it is not restored.
    #[tokio::test]
    async fn a_commit_stopped_before_it_lands_does_not_restore_a_superseded_token() {
        use dohc_engine_protocol::supervisor::{Supervisor, SupervisorConfig};
        let f = CursorFixture::new("commit-superseded", false).await;
        let older = f.issue(7);
        let supervisor = Supervisor::new(SupervisorConfig::default(), Arc::clone(&f.service));
        let hold = f.service.hold_actor(&f.handle).await;
        let answer = supervisor
            .try_submit(f.request(1, "sync.commitCursor", &older))
            .expect("admitted");
        while lock(&f.service.pending_cursors).contains_key(&older) {
            tokio::task::yield_now().await;
        }
        let newer = f.issue(8);
        f.service
            .consume_pending_cursor(&f.handle, f.workspace_id, PendingCursorKind::Relay, &newer)
            .expect("another commit takes the newer token");
        assert!(supervisor.cancel(1));
        tokio::task::yield_now().await;
        drop(hold);
        let refused = answer
            .await
            .expect("answered")
            .expect_err("a commit stopped before it lands is refused");
        assert_eq!(refused.code, ErrorCode::Cancelled);
        let retry = supervisor
            .try_submit(f.request(2, "sync.commitCursor", &older))
            .expect("admitted")
            .await
            .expect("answered")
            .expect_err("a superseded token is not restored");
        assert_eq!(retry.message, "invalid-pending-cursor");
        assert_eq!(f.stored_cursor(), None);
        drop(supervisor);
        f.close().await;
    }

    /// A relation whose target a two-page pull moves: page one removes it
    /// from its old path, and page two supplies it at its new one.
    async fn moving_pull_fixture(workspace_id: &'static str) -> (CursorFixture, String) {
        let f = CursorFixture::new(workspace_id, true).await;
        f.prepare().await;
        let markdown = record(SOURCE, Some(TARGET));
        f.pulled("schema", "tasks/collection.yaml", RELATION_SCHEMA)
            .await;
        f.pulled("source", "tasks/source.md", &markdown).await;
        f.pulled("target", "tasks/target.md", &record(TARGET, None))
            .await;
        f.source_lineage(&markdown).await;
        f.commit(7, true).await.expect("the earlier pull");
        assert_eq!(f.edges(), 1);
        let token = f.begin_pass("moving-pull");
        f.pulled_removal("tasks/target.md").await;
        f.commit_pass(8, &token, false).await.expect("page one");
        assert_eq!(f.pull_token(), Some(token.clone()));
        (f, token)
    }

    /// A record written inside the Collection while the pull is unfinished,
    /// related to the target the pull moves.
    async fn write_inside_the_collection(f: &CursorFixture) {
        const WRITTEN: &str = "rec_cccccccccccccccccccccccccc";
        let before = f.collections_state();
        f.write("tasks/written.md", &record(WRITTEN, Some(TARGET)))
            .await
            .expect("a write inside the Collection completes");
        assert!(f.open.root.join("tasks/written.md").exists());
        assert!(f.owed(), "the update waits for the pull");
        assert!(f.collections_waiting().await, "and says so");
        assert_eq!(
            f.collections_state(),
            before,
            "no binding, cleanup, derived field or claim"
        );
        assert!(f.source_relates_to_target());
    }

    /// Page two supplies the target and commits terminally, and the
    /// Collections reconcile against the whole pull.
    async fn finish_moving_pull(f: CursorFixture, token: &str) {
        f.pulled("moved", "tasks/moved.md", &record(TARGET, None))
            .await;
        f.commit_pass(9, token, true).await.expect("page two");
        assert_eq!(f.pull_token(), None);
        assert!(!f.collections_waiting().await);
        assert!(!f.owed());
        assert_eq!(f.edges(), 2, "both records relate to the moved target");
        assert!(
            f.source_relates_to_target(),
            "the relation stays in the source file"
        );
        f.close().await;
    }

    /// The daemon stops between the pages. After the restart a write inside
    /// the Collection still waits, because the store kept the pull's token.
    #[tokio::test]
    async fn a_restart_between_pages_keeps_collections_waiting_for_the_pull() {
        let (f, token) = moving_pull_fixture("owed-restart-mid-pull").await;
        let f = f.restart().await;
        assert!(!f.owed(), "a workspace opens with nothing owed");
        assert_eq!(f.pull_token(), Some(token.clone()));
        write_inside_the_collection(&f).await;
        finish_moving_pull(f, &token).await;
    }

    /// A loopback relay whose first log request waits for `release`. A repair
    /// test can hold the first lookup after the probe instead. The held request
    /// sets `started`. While `refuse_claims` is set, every claim is refused.
    struct PagedRelay {
        base_url: String,
        ops: Arc<std::sync::Mutex<Vec<Value>>>,
        started: Arc<std::sync::atomic::AtomicBool>,
        release: Option<std::sync::mpsc::Sender<()>>,
        stop: Arc<std::sync::atomic::AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl PagedRelay {
        fn start(blobs: std::collections::HashMap<String, String>) -> Self {
            Self::start_with_repair_lookup_hold(blobs, false)
        }

        fn start_with_repair_lookup_hold(
            blobs: std::collections::HashMap<String, String>,
            hold_lookup: bool,
        ) -> Self {
            let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind relay");
            let base_url = format!("http://{}", listener.local_addr().expect("relay address"));
            let ops = Arc::new(std::sync::Mutex::new(Vec::new()));
            let started = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
            let (release, released) = std::sync::mpsc::channel();
            let thread = std::thread::spawn({
                let (ops, started, stop) =
                    (Arc::clone(&ops), Arc::clone(&started), Arc::clone(&stop));
                move || {
                    let mut released = Some(released);
                    let mut repair_probe = hold_lookup.then_some(false);
                    for stream in listener.incoming() {
                        if stop.load(Ordering::SeqCst) {
                            break;
                        }
                        let Ok(stream) = stream else { continue };
                        let _ = serve_paged_relay(
                            stream,
                            &ops,
                            &blobs,
                            &started,
                            &mut released,
                            &mut repair_probe,
                        );
                    }
                }
            });
            PagedRelay {
                base_url,
                ops,
                started,
                release: Some(release),
                stop,
                thread: Some(thread),
            }
        }

        fn configuration(&self) -> Value {
            json!({
                "baseUrl": self.base_url,
                "bearerToken": "test-token",
                "allowInsecureLoopbackForTests": true,
            })
        }

        fn release(&self) {
            if let Some(release) = &self.release {
                release.send(()).expect("the first page waits");
            }
        }

        fn row(workspace_id: &str, origin_seq: i64, op_kind: &str, payload: Value) -> Value {
            json!({
                "relaySeq": origin_seq + 1,
                "workspaceId": workspace_id,
                "originId": "peer",
                "originSeq": origin_seq,
                "opKind": op_kind,
                "payload": payload,
                "recordedAtMs": 1_000 + origin_seq,
            })
        }
    }

    impl Drop for PagedRelay {
        fn drop(&mut self) {
            self.release.take();
            self.stop.store(true, Ordering::SeqCst);
            let _ = std::net::TcpStream::connect(self.base_url.trim_start_matches("http://"));
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    fn serve_paged_relay(
        mut stream: std::net::TcpStream,
        ops: &std::sync::Mutex<Vec<Value>>,
        blobs: &std::collections::HashMap<String, String>,
        started: &std::sync::atomic::AtomicBool,
        released: &mut Option<std::sync::mpsc::Receiver<()>>,
        repair_probe: &mut Option<bool>,
    ) -> std::io::Result<()> {
        use std::io::{BufRead, Read, Write};
        let mut reader = std::io::BufReader::new(stream.try_clone()?);
        let mut line = String::new();
        reader.read_line(&mut line)?;
        let mut request_line = line.split_whitespace();
        let method = request_line.next().unwrap_or_default().to_owned();
        let target = request_line.next().unwrap_or_default().to_owned();
        let mut length = 0;
        loop {
            line.clear();
            reader.read_line(&mut line)?;
            match line.trim_end().split_once(':') {
                Some((name, value)) if name.eq_ignore_ascii_case("content-length") => {
                    length = value.trim().parse().unwrap_or(0);
                }
                Some(_) => {}
                None => break,
            }
        }
        let mut request_body = vec![0; length];
        reader.read_exact(&mut request_body)?;
        let (path, query) = target.split_once('?').unwrap_or((&target, ""));
        let parameter = |name: &str| {
            query
                .split('&')
                .filter_map(|part| part.split_once('='))
                .find(|(key, _)| *key == name)
                .and_then(|(_, value)| value.parse::<i64>().ok())
        };
        let since = parameter("since").unwrap_or(0);
        let limit = parameter("limit")
            .and_then(|limit| usize::try_from(limit).ok())
            .unwrap_or(usize::MAX);
        let body = if method == "POST" && path.ends_with("/log") && repair_probe.is_some() {
            let request: Value = serde_json::from_slice(&request_body).expect("repair probe");
            assert_eq!(request["ops"], json!([]));
            assert_eq!(*repair_probe, Some(false), "the probe is sent once");
            *repair_probe = Some(true);
            Some(
                json!({ "accepted": 0, "inserted": 0, "skipped": 0, "currentMaxOriginSeq": -1 })
                    .to_string(),
            )
        } else if method == "GET" && path.contains("/log/") && repair_probe.is_some() {
            assert_eq!(
                *repair_probe,
                Some(true),
                "the probe completed before lookup"
            );
            if let Some(released) = released.take() {
                started.store(true, Ordering::SeqCst);
                let _ = released.recv();
            }
            Some(json!({ "status": "absent" }).to_string())
        } else if method == "POST" && path == "/sync/workspaces" {
            Some(json!({ "ok": true }).to_string())
        } else if path.ends_with("/blobs/have") {
            Some(json!({ "missing": [] }).to_string())
        } else if let Some((_, sha256)) = path.rsplit_once("/blobs/") {
            blobs.get(sha256).cloned()
        } else if method == "GET" && path.ends_with("/log") {
            if since == 0
                && repair_probe.is_none()
                && let Some(released) = released.take()
            {
                started.store(true, Ordering::SeqCst);
                let _ = released.recv();
            }
            let ops = lock(ops);
            let after: Vec<&Value> = ops
                .iter()
                .filter(|row| row["relaySeq"].as_i64() > Some(since))
                .collect();
            let rows = &after[..after.len().min(limit)];
            Some(
                json!({
                    "ops": rows,
                    "nextCursor": rows.last().and_then(|row| row["relaySeq"].as_i64()).unwrap_or(since),
                    "hasMore": after.len() > rows.len(),
                })
                .to_string(),
            )
        } else {
            None
        };
        let (status, body) = match body {
            Some(body) => ("200 OK", body),
            None => ("404 Not Found", String::new()),
        };
        write!(
            stream,
            "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        )?;
        stream.flush()
    }

    /// A relay workspace that keeps its Collections itself and owes an
    /// update. The source record relates to the target, and the Collections
    /// hold that relation when `reconciled`. Page one of the relay's log
    /// removes the target and fills a pass; page two writes it at a new path.
    async fn half_pull_fixture(
        workspace_id: &'static str,
        reconciled: bool,
    ) -> (PagedRelay, CursorFixture) {
        let ctx = RequestContext::unbounded();
        let markdown = record(SOURCE, Some(TARGET));
        let target = record(TARGET, None);
        let target_sha = dohc_engine_storage::hex_sha256(target.as_bytes());
        let relay = PagedRelay::start([(target_sha.clone(), target.clone())].into());
        let f = CursorFixture::with_relay(workspace_id, true, relay.configuration()).await;
        f.prepare().await;
        f.service
            .sync_claim(
                &ctx,
                Some(f.handle.clone()),
                json!({ "workspaceId": workspace_id }),
            )
            .await
            .expect("claim");
        f.pulled("schema", "tasks/collection.yaml", RELATION_SCHEMA)
            .await;
        f.pulled("source", "tasks/source.md", &markdown).await;
        f.pulled("target", "tasks/target.md", &target).await;
        f.source_lineage(&markdown).await;
        if reconciled {
            f.service.collections_changed(&ctx, &f.open).await;
        }
        assert_eq!(f.edges(), i64::from(reconciled));

        let head = f
            .open
            .actor
            .versioned_text_read(
                workspace_id.into(),
                "main".into(),
                "tasks/target.md".into(),
                dohc_engine_runtime::CancellationToken::new(),
            )
            .await
            .expect("read target")
            .expect("target head");
        // Page one deletes the target and fills the pass; page two writes the
        // target at a new path.
        let pass = i64::try_from(dohc_engine_sync::MAX_PULL_OPS).expect("pass size");
        let mut ops = vec![PagedRelay::row(
            workspace_id,
            0,
            "moment.append",
            json!({
                "momentId": "peer-delete", "versionId": "main", "objectId": head.object_id,
                "objectCreatedAtMs": 2, "path": head.path, "recordedAtMs": 20,
                "operation": "delete",
                "payloadBeforeBlobSha256": head.blob_sha256, "payloadBeforePath": head.path,
                "payloadBeforeContentKind": "text", "payloadBeforeByteLength": head.text.len(),
                "payloadAfterBlobSha256": head.blob_sha256, "payloadAfterPath": head.path,
                "payloadAfterContentKind": "text", "payloadAfterByteLength": head.text.len(),
                "metadata": { "origin": "sync", "summary": null, "correlationId": null },
                "beforePresent": "present", "beforeObjectId": head.object_id,
                "beforeVersionId": "main", "beforePath": head.path,
                "beforeBlobSha256": head.blob_sha256, "beforeContentKind": "text",
                "beforeByteLength": head.text.len(), "beforeUpdatedAtMs": head.updated_at_ms,
                "beforeLatestMomentId": head.latest_moment_id,
                "beforeMetadata": {
                    "origin": head.metadata_origin, "summary": head.metadata_summary,
                    "correlationId": head.metadata_correlation_id,
                },
            }),
        )];
        ops.extend(
            (1..pass).map(|seq| PagedRelay::row(workspace_id, seq, "workspace.init", json!({}))),
        );
        ops.push(PagedRelay::row(
            workspace_id,
            pass,
            "moment.append",
            json!({
                "momentId": "peer-moved", "versionId": "main", "objectId": "moved",
                "objectCreatedAtMs": 21, "path": "tasks/moved.md", "recordedAtMs": 21,
                "operation": "write",
                "payloadBeforeBlobSha256": null, "payloadBeforePath": null,
                "payloadAfterBlobSha256": target_sha, "payloadAfterPath": "tasks/moved.md",
                "payloadAfterContentKind": "text", "payloadAfterByteLength": target.len(),
                "metadata": { "origin": "sync" },
                "beforePresent": "absent",
            }),
        ));
        lock(&relay.ops).extend(ops);
        f.open.collections_owed.store(true, Ordering::SeqCst);
        (relay, f)
    }

    /// A `sync.applyPull` that owns what it needs, so a test can poll or spawn it.
    fn pull(
        f: &CursorFixture,
    ) -> impl std::future::Future<Output = Result<Value, WireError>> + Send + 'static {
        let (service, handle, workspace_id) =
            (Arc::clone(&f.service), f.handle.clone(), f.workspace_id);
        async move {
            let fetched = service
                .sync_fetch_pull(
                    &RequestContext::unbounded(),
                    Some(handle.clone()),
                    json!({ "workspaceId": workspace_id }),
                )
                .await?;
            service
                .sync_apply_pull(
                    &RequestContext::unbounded(),
                    Some(handle),
                    json!({ "workspaceId": workspace_id, "pageToken": fetched["pageToken"] }),
                )
                .await
        }
    }

    async fn poll_once<F: std::future::Future + ?Sized>(mut future: std::pin::Pin<&mut F>) -> bool {
        std::future::poll_fn(|cx| {
            std::task::Poll::Ready(std::future::Future::poll(future.as_mut(), cx).is_ready())
        })
        .await
    }

    async fn commit_page(f: &CursorFixture, page: &Value) -> Result<Value, WireError> {
        let ctx = RequestContext::unbounded();
        let token = page["pendingCursor"]["token"]
            .as_str()
            .expect("pending cursor");
        let request = f.request(0, "sync.commitCursor", token);
        f.service
            .sync_commit_cursor(&ctx, request.workspace, request.params)
            .await
    }

    /// Commit page one, then pull and commit page two, whose terminal commit
    /// pays the owed update with the relation intact. Returns the
    /// Collections at the end.
    async fn finish_half_pull(f: CursorFixture, page_one: Value) -> Vec<String> {
        commit_page(&f, &page_one).await.expect("commit page one");
        let page_two = pull(&f).await.expect("page two lands");
        assert_eq!(page_two["hasMore"], json!(false));
        commit_page(&f, &page_two).await.expect("commit page two");
        assert!(!f.owed());
        assert_eq!(f.edges(), 1, "the source still relates to the target");
        let state = f.collections_rows();
        f.close().await;
        state
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn editors_are_asked_to_resync_once_the_terminal_pages_cursor_commits() {
        use dohc_engine_sync::{AlwaysLive, LeaseProbe, NoLiveLeases, ReplicationEnvelope};
        const WORKSPACE: &str = "resync-after-commit";
        const PATH: &str = "notes/live.md";
        let ctx = RequestContext::unbounded();
        let relay = PagedRelay::start(Default::default());
        lock(&relay.ops).push(PagedRelay::row(WORKSPACE, 0, "workspace.init", json!({})));
        relay.release();
        let f = CursorFixture::with_relay(WORKSPACE, false, relay.configuration()).await;
        f.prepare().await;
        f.service
            .sync_claim(
                &ctx,
                Some(f.handle.clone()),
                json!({ "workspaceId": WORKSPACE }),
            )
            .await
            .expect("claim");
        f.pulled("live", PATH, "before").await;
        let envelope = |origin_seq: i64, update: &str, base: &str| ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: WORKSPACE.to_owned(),
            origin_id: "editing-peer".to_owned(),
            origin_seq,
            relay_seq: Some(1_000 + origin_seq),
            op_kind: "ydoc.update".to_owned(),
            payload: json!({
                "versionId": "main", "objectId": "live", "path": PATH,
                "contentKind": "plaintext", "updateBlobSha256": update,
                "lineageClaimId": base, "isBaseState": update == base
            }),
            recorded_at_ms: 100 + origin_seq,
        };
        let apply = |bytes: Vec<u8>, base: Option<&str>, parked: bool| {
            let mut store =
                dohc_engine_storage::EngineStore::open(f.open.actor.database_path(), 100)
                    .expect("store");
            let blob = store.put_binary_blob(&bytes).expect("blob");
            let base = base.unwrap_or(&blob).to_owned();
            let leases: &dyn LeaseProbe = if parked { &AlwaysLive } else { &NoLiveLeases };
            dohc_engine_sync::apply_ydoc_envelope(
                &mut store,
                &mut dohc_engine_collab::WriterDocCache::new(),
                &envelope(i64::from(parked), &blob, &base),
                &dohc_engine_storage::NoFaults,
                leases,
            )
            .expect("apply the envelope");
            base
        };
        let doc = dohc_engine_collab::Ydoc::wire();
        doc.plaintext_insert(0, "before");
        let base = apply(doc.encode_full_state(), None, false);
        let (opened, _) = f
            .service
            .ydoc_open(
                &ctx,
                Some(f.handle.clone()),
                json!({ "versionId": "main", "path": PATH, "contentKind": "plaintext" }),
                1,
            )
            .await
            .expect("the editor's session");
        let session = opened["sessionId"].as_str().expect("session").to_owned();
        apply(doc.plaintext_insert(6, " parked"), Some(&base), true);
        let mut events = f.service.events().subscribe();
        let mut asked = || {
            let mut seen = false;
            while let Ok(event) = events.try_recv() {
                seen |= event.name == "ydoc.remoteUpdate"
                    && event.payload["sessionId"] == session
                    && event.payload["resyncRequired"] == true;
            }
            seen
        };
        let page = pull(&f).await.expect("the terminal page");
        assert_eq!(page["hasMore"], json!(false));
        assert!(
            page["pendingCursor"].is_object(),
            "the page issues a cursor"
        );
        assert!(!asked(), "no resync before the cursor commits");
        commit_page(&f, &page).await.expect("commit the page");
        assert!(asked(), "the committed page asks the editor to resync");
        f.close().await;
    }

    async fn held_second_page(workspace_id: &'static str) -> (PagedRelay, CursorFixture, String) {
        let (relay, f) = half_pull_fixture(workspace_id, true).await;
        relay.release();
        let first = pull(&f).await.expect("page one");
        assert_eq!(first["hasMore"], json!(true));
        commit_page(&f, &first).await.expect("commit page one");
        let earlier = f.pull_token().expect("page one remains unfinished");
        f.service
            .sync_fetch_pull(
                &RequestContext::unbounded(),
                Some(f.handle.clone()),
                json!({"workspaceId": workspace_id}),
            )
            .await
            .expect("hold page two");
        assert_ne!(f.pull_token().as_ref(), Some(&earlier));
        (relay, f, earlier)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn closing_with_page_two_held_restores_the_unfinished_pass() {
        let (_relay, f, earlier) = held_second_page("close-held-page-two").await;
        let f = f.restart().await;
        assert_eq!(f.pull_token(), Some(earlier));
        assert!(f.collections_waiting().await);
        assert!(f.source_relates_to_target());
        write_inside_the_collection(&f).await;
        let second = pull(&f).await.expect("page two after restart");
        commit_page(&f, &second).await.expect("commit page two");
        assert!(!f.collections_waiting().await);
        assert!(!f.owed());
        assert!(f.source_relates_to_target());
        assert_eq!(f.edges(), 2);
        f.close().await;
    }

    #[tokio::test]
    async fn an_apply_cancelled_before_it_runs_restores_the_previous_pull_token() {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            let (relay, f) = half_pull_fixture("apply-cancelled-before-running", true).await;
            assert!(f.service.reconciles_collections_itself(&f.open));
            let previous = f.pull_token();
            let waiting = f.collections_waiting().await;
            relay.release();
            let fetched = f
                .service
                .sync_fetch_pull(
                    &RequestContext::unbounded(),
                    Some(f.handle.clone()),
                    json!({"workspaceId": f.workspace_id}),
                )
                .await
                .expect("fetch page one");
            let token = f.pull_token().expect("this fetch's token");
            assert_ne!(Some(&token), previous.as_ref());
            let hold = f.service.hold_actor(&f.handle).await;
            let ctx = RequestContext::unbounded();
            let mut applying = Box::pin(f.service.sync_apply_pull(
                &ctx,
                Some(f.handle.clone()),
                json!({"workspaceId": f.workspace_id, "pageToken": fetched["pageToken"]}),
            ));
            while f.open.pulls_in_flight.load(Ordering::SeqCst) != 1 {
                tokio::select! {
                    biased;
                    answer = &mut applying => panic!("apply answered before cancellation: {answer:?}"),
                    () = tokio::task::yield_now() => {}
                }
            }
            ctx.cancel.cancel();
            // Let the request's cancellation reach its operation token.
            tokio::task::yield_now().await;
            drop(hold);
            let refused = applying.await.expect_err("the queued apply is cancelled");
            assert_eq!(refused.code, ErrorCode::Cancelled);
            assert_eq!(f.pull_token(), previous);
            assert_eq!(f.collections_waiting().await, waiting);
            let applied: i64 = f
                .engine_db()
                .query_row(
                    "SELECT COUNT(*) FROM replication_log WHERE origin_id='peer'",
                    [],
                    |row| row.get(0),
                )
                .expect("count applied envelopes");
            assert_eq!(applied, 0, "no envelope of the fetched page applied");

            let page_one = pull(&f).await.expect("a fresh fetch and apply succeed");
            assert_eq!(page_one["hasMore"], json!(true));
            finish_half_pull(f, page_one).await;
        })
        .await
        .expect("the cancelled apply and its retry finish");
    }

    #[tokio::test]
    async fn an_apply_cancelled_in_the_actor_queue_restores_the_previous_pull_token() {
        tokio::time::timeout(std::time::Duration::from_secs(30), async {
            let (relay, f) = half_pull_fixture("apply-cancelled-in-actor-queue", true).await;
            assert!(f.service.reconciles_collections_itself(&f.open));
            let previous = f.pull_token();
            let waiting = f.collections_waiting().await;
            relay.release();
            let fetched = f
                .service
                .sync_fetch_pull(
                    &RequestContext::unbounded(),
                    Some(f.handle.clone()),
                    json!({"workspaceId": f.workspace_id}),
                )
                .await
                .expect("fetch page one");
            let token = f.pull_token().expect("this fetch's token");
            assert_ne!(Some(&token), previous.as_ref());
            let hold = f.service.hold_actor(&f.handle).await;
            let ctx = RequestContext::unbounded();
            let mut applying = Box::pin(f.service.sync_apply_pull(
                &ctx,
                Some(f.handle.clone()),
                json!({"workspaceId": f.workspace_id, "pageToken": fetched["pageToken"]}),
            ));
            assert!(
                !poll_once(applying.as_mut()).await,
                "the hosted-replica read waits behind the first hold"
            );
            assert_eq!(f.open.pulls_in_flight.load(Ordering::SeqCst), 1);
            drop(hold);
            let hold = f.service.hold_actor(&f.handle).await;
            assert!(
                !poll_once(applying.as_mut()).await,
                "the apply queues its actor closure behind the second hold"
            );
            ctx.cancel.cancel();
            // Let the request's cancellation reach its operation token.
            tokio::task::yield_now().await;
            drop(hold);
            let refused = applying.await.expect_err("the queued apply is cancelled");
            assert_eq!(refused.code, ErrorCode::Cancelled);
            assert_eq!(f.pull_token(), previous);
            assert_eq!(f.collections_waiting().await, waiting);
            let applied: i64 = f
                .engine_db()
                .query_row(
                    "SELECT COUNT(*) FROM replication_log WHERE origin_id='peer'",
                    [],
                    |row| row.get(0),
                )
                .expect("count applied envelopes");
            assert_eq!(applied, 0, "no envelope of the fetched page applied");
            f.close().await;
        })
        .await
        .expect("the apply cancelled in the actor queue finishes");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_rpc_apply_error_keeps_partly_applied_progress_and_collections_owed() {
        let (relay, f) = half_pull_fixture("partial-apply-error", true).await;
        relay.release();
        let fetched = f
            .service
            .sync_fetch_pull(
                &RequestContext::unbounded(),
                Some(f.handle.clone()),
                json!({"workspaceId": f.workspace_id}),
            )
            .await
            .expect("fetch page one");
        let token = f.pull_token().expect("this fetch's token");
        let conn = f.engine_db();
        conn.execute_batch(
            "CREATE TRIGGER fail_second_pull_envelope BEFORE INSERT ON replication_log \
             WHEN NEW.origin_id='peer' AND NEW.origin_seq=1 \
             BEGIN SELECT RAISE(ABORT, 'stop the second envelope'); END;",
        )
        .unwrap();
        let answer = f
            .service
            .sync_apply_pull(
                &RequestContext::unbounded(),
                Some(f.handle.clone()),
                json!({"workspaceId": f.workspace_id, "pageToken": fetched["pageToken"]}),
            )
            .await;
        assert!(answer.is_err());
        let applied: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM replication_log WHERE origin_id='peer' AND origin_seq=0",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(applied, 1, "the first envelope committed before the error");
        assert!(
            f.open
                .actor
                .versioned_text_read(
                    f.workspace_id.into(),
                    "main".into(),
                    "tasks/target.md".into(),
                    dohc_engine_runtime::CancellationToken::new(),
                )
                .await
                .unwrap()
                .is_none()
        );
        assert_eq!(f.pull_token().as_ref(), Some(&token));
        assert!(f.collections_waiting().await);
        assert!(f.owed());
        assert!(f.source_relates_to_target());
        conn.execute_batch("DROP TRIGGER fail_second_pull_envelope;")
            .unwrap();
        let f = f.restart().await;
        assert_eq!(f.pull_token(), Some(token));
        assert!(f.collections_waiting().await);
        assert!(f.source_relates_to_target());
        f.close().await;
    }

    /// Collections work admitted during fetch waits for the terminal commit.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_admitted_collections_update_never_sees_half_a_pull() {
        let ctx = RequestContext::unbounded();
        let (relay, f) = half_pull_fixture("owed-admitted-mid-pull", true).await;
        let page_one = tokio::spawn(pull(&f));
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !relay.started.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the pull asks for its first page");
        let hold = f.service.hold_actor(&f.handle).await;
        let mut update = Box::pin(f.service.settle_owed_collections(&ctx, &f.open));
        let ran = poll_once(update.as_mut()).await;
        drop(hold);
        relay.release();
        // Fetch leaves local updates free to take the gate. Poll the admitted
        // update while apply waits for it to release that gate.
        let (page_one, ()) = tokio::join!(page_one, async {
            if !ran {
                update.as_mut().await;
            }
        });
        let page_one = page_one.expect("join").expect("page one lands");
        assert_eq!(page_one["hasMore"], json!(true));
        drop(update);
        assert_eq!(f.edges(), 1, "the update did not see page one alone");
        assert!(f.owed(), "the update waits from the start of fetch");
        commit_page(&f, &page_one).await.expect("commit page one");
        // Between the pages the pull's token stands, so an owed update waits.
        f.open.collections_owed.store(true, Ordering::SeqCst);
        f.service.settle_owed_collections(&ctx, &f.open).await;
        assert!(
            f.owed(),
            "an update between the pages waits for the terminal page"
        );
        assert_eq!(f.edges(), 1, "the update did not see page one alone");
        let page_two = pull(&f).await.expect("page two lands");
        assert_eq!(page_two["hasMore"], json!(false));
        commit_page(&f, &page_two).await.expect("commit page two");
        assert!(!f.owed());
        assert_eq!(f.edges(), 1, "the source still relates to the target");
        let state = f.collections_rows();
        f.close().await;

        // The same pull and update, with the update run only after the
        // terminal commit, as on main.
        let (relay, f) = half_pull_fixture("owed-after-pull", true).await;
        relay.release();
        let page_one = pull(&f).await.expect("page one lands");
        assert_eq!(page_one["hasMore"], json!(true));
        assert!(f.owed(), "no update ran during the pull");
        let after = finish_half_pull(f, page_one).await;
        assert_eq!(
            state, after,
            "the update's order leaves the same Collections"
        );
        assert!(
            state
                .iter()
                .any(|row| row.starts_with("record ") && row.contains(SOURCE)),
            "the source keeps its record id"
        );
        assert!(
            state.iter().any(|row| row.contains(TARGET)),
            "the relation still names the target's record id"
        );
    }

    /// A write in a workspace that keeps its Collections itself is cancelled
    /// after it landed, while the capture gate is held. It answers with the
    /// write, and its Collections update runs once the gate frees.
    #[tokio::test]
    async fn a_write_cancelled_after_it_lands_answers_and_updates_its_collections() {
        use dohc_engine_protocol::supervisor::{Supervisor, SupervisorConfig};
        const SOURCE: &str = "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa";
        const TARGET: &str = "rec_bbbbbbbbbbbbbbbbbbbbbbbbbb";
        let f = CursorFixture::new("write-cancelled-collections", true).await;
        let ctx = RequestContext::unbounded();
        f.open
            .actor
            .ensure_main_version(
                f.workspace_id.into(),
                1,
                Arc::new(dohc_engine_storage::NoFaults),
                dohc_engine_runtime::CancellationToken::new(),
            )
            .await
            .expect("main");
        let write = |id: u64, path: &str, text: &str| dohc_engine_protocol::wire::Request {
            id,
            method: "versionedText.write".into(),
            workspace: Some(f.handle.clone()),
            deadline_ms: Some(60_000),
            idempotency_key: None,
            progress: false,
            params: json!({
                "workspaceId": f.workspace_id, "versionId": "main", "path": path,
                "text": text, "origin": "api", "publish": true,
            }),
        };
        for (id, path, text) in [
            (
                1,
                "tasks/collection.yaml",
                "fields:\n  related:\n    type: relation\n    collection: tasks\n    many: false\n"
                    .to_owned(),
            ),
            (
                2,
                "tasks/target.md",
                format!("---\nid: {TARGET}\n---\n\nTarget\n"),
            ),
        ] {
            f.service
                .versioned_text_write(&ctx, write(id, path, &text))
                .await
                .expect("write");
        }
        let edges = || {
            rusqlite::Connection::open_with_flags(
                f.open.actor.database_path(),
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .expect("engine db")
            .query_row(
                "SELECT COUNT(*) FROM collection_relation_edges",
                [],
                |row| row.get::<_, i64>(0),
            )
            .expect("read edges")
        };
        assert_eq!(edges(), 0);
        let supervisor = Supervisor::new(SupervisorConfig::default(), Arc::clone(&f.service));
        let gate = f.open.capture_apply_gate.try_lock().expect("free gate");
        let answer = supervisor
            .try_submit(write(
                3,
                "tasks/source.md",
                &format!("---\nid: {SOURCE}\nrelated: {TARGET}\n---\n\nSource\n"),
            ))
            .expect("admitted");
        let source = f.open.root.join("tasks/source.md");
        let waiting = std::time::Instant::now();
        while !source.exists() {
            assert!(
                waiting.elapsed() < std::time::Duration::from_secs(10),
                "the write never landed"
            );
            tokio::task::yield_now().await;
        }
        assert!(supervisor.cancel(3));
        // Let the cancellation reach the write's token before the gate frees.
        tokio::task::yield_now().await;
        drop(gate);
        let written = answer
            .await
            .expect("answered")
            .expect("a write that landed answers with it");
        assert_eq!(
            written.response.result["snapshot"]["path"],
            json!("tasks/source.md")
        );
        assert!(!f.open.collections_owed.load(Ordering::SeqCst));
        assert_eq!(edges(), 1, "the write's Collections update ran");
        drop(supervisor);
        f.close().await;
    }
    #[test]
    fn a_granted_selector_reads_a_whole_workspace_grant() {
        let read = |value: Value| {
            serde_json::from_value::<GrantedSelectorParams>(value)
                .map_err(|_| ())
                .and_then(|selector| share_grant(selector).map_err(|_| ()))
        };
        let workspace = read(json!({
            "paths": [], "versionId": null, "access": "comment", "wholeWorkspace": true,
        }))
        .expect("a membership grant reads");
        assert_eq!(workspace.scope, dohc_engine_sync::ShareScope::Workspace);
        let paths = read(json!({ "paths": ["docs"], "versionId": null, "access": "view" }))
            .expect("a path grant reads");
        assert_eq!(
            paths.scope,
            dohc_engine_sync::ShareScope::Paths(vec!["docs".to_owned()])
        );
        for refused in [
            json!({ "paths": ["docs"], "versionId": null, "access": "view", "wholeWorkspace": true }),
            json!({ "paths": [], "versionId": "v1", "access": "view", "wholeWorkspace": true }),
        ] {
            assert!(read(refused.clone()).is_err(), "{refused}");
        }
    }

    #[test]
    fn a_membership_grant_reads_its_listed_reach() {
        let read = |reach: Value, whole_workspace: bool| {
            serde_json::from_value::<GrantedSelectorParams>(json!({
                "paths": [], "versionId": null, "access": "view",
                "wholeWorkspace": whole_workspace, "reach": reach,
            }))
            .map_err(|_| ())
            .and_then(|selector| share_grant(selector).map_err(|_| ()))
        };
        let reach = |root: Value, folders: Value| {
            json!({
                "signature": "r1", "visibilitySignature": "v1", "rootLevel": root, "folders": folders,
                "groupDefault": "view", "groups": [],
            })
        };
        let with_groups = |default: Value, groups: Value| {
            let mut listed = reach(json!("view"), json!([]));
            listed["groupDefault"] = default;
            listed["groups"] = groups;
            listed
        };
        let grant = read(
            reach(json!("view"), json!([{ "path": "Plans", "level": "edit" }])),
            true,
        )
        .expect("a membership's reach reads");
        assert_eq!(
            grant.level_at("Plans/day-1.md"),
            Some(dohc_engine_sync::ShareAccess::Edit)
        );
        assert_eq!(
            grant.level_at("notes.md"),
            Some(dohc_engine_sync::ShareAccess::View)
        );
        assert!(
            read(reach(Value::Null, json!([])), true).is_ok(),
            "a hidden root reads"
        );
        let grouped = read(
            with_groups(
                json!("comment"),
                json!([{ "channelWireId": "wire-news", "level": "view" }]),
            ),
            true,
        )
        .expect("a membership's Group levels read");
        assert_eq!(
            grouped.group_level("wire-news"),
            dohc_engine_sync::ShareAccess::View
        );
        assert_eq!(
            grouped.group_level("wire-team"),
            dohc_engine_sync::ShareAccess::Comment
        );
        for (refused, whole_workspace) in [
            (reach(json!("view"), json!([])), false),
            (reach(json!("owner"), json!([])), true),
            (
                reach(
                    json!("view"),
                    json!([{ "path": "Plans//Q1", "level": "edit" }]),
                ),
                true,
            ),
            (
                reach(json!("view"), json!([{ "path": "", "level": "edit" }])),
                true,
            ),
            (
                reach(
                    json!("view"),
                    json!([{ "path": "Plans", "level": "edit" }, { "path": "Plans", "level": "view" }]),
                ),
                true,
            ),
            (
                json!({ "signature": "", "visibilitySignature": "v1", "rootLevel": "view", "folders": [], "groupDefault": "view", "groups": [] }),
                true,
            ),
            (
                json!({ "signature": "r1", "visibilitySignature": "v1", "rootLevel": "view", "folders": [] }),
                true,
            ),
            (with_groups(json!("none"), json!([])), true),
            (
                with_groups(
                    json!("view"),
                    json!([{ "channelWireId": "", "level": "view" }]),
                ),
                true,
            ),
            (
                with_groups(
                    json!("view"),
                    json!([{ "channelWireId": "wire-news", "level": "none" }]),
                ),
                true,
            ),
            (
                with_groups(
                    json!("view"),
                    json!([
                        { "channelWireId": "wire-news", "level": "view" },
                        { "channelWireId": "wire-news", "level": "edit" },
                    ]),
                ),
                true,
            ),
        ] {
            assert!(read(refused.clone(), whole_workspace).is_err(), "{refused}");
        }
    }
}
