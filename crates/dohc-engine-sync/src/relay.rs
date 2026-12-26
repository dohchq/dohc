use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};

use dohc_engine_domain::{DeleteTextFile, DomainError, VersionedTextStore, WriteBinary, WriteText};
use dohc_engine_storage::text;
use dohc_engine_storage::{
    EngineStore, FILE_PART_BYTES, FaultInjector, FaultPoint, StorageError, TxnOutcome, hex_sha256,
};
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::apply::apply_chat_lww_projection_tx;
use crate::cursor::{
    RelayCursor, commit_relay_cursor, has_relay_position, read_pushed_seq, rewind_pushed_seq,
    write_pushed_seq,
};
use crate::error::GENERIC_REPLAY_REFUSAL_CODE;
use crate::hydration::VerifiedBlob;
use crate::journal::{
    crashes, list_replication_ops, list_replication_ops_within, read_sync_identity,
};
use crate::model::{MAX_PUSH_BATCH_BYTES, push_op_bytes};
use crate::references::{MomentRefs, VersionCreateRefs, YdocRefs, conflict_open_sides};
pub(crate) use dohc_engine_domain::received_object_token;
pub use dohc_engine_domain::work_references::WorkReferenceMapping;
use dohc_engine_domain::work_references::{
    acknowledge_work_references, defer_work_reference_registrations, learn_work_reference_page,
    pending_work_references, work_reference_page_after,
};

mod direct_write;
mod share_authors;
use crate::{
    ApplyDisposition, ApplyOutcome, BlobKind, ObservedBytes, RelayError, ReplicationEnvelope,
    ShareDisposition, SyncError, blob_ceiling,
};
pub use direct_write::{
    DirectWritePushOutcome, DirectWriteReport, DirectWriteResult, DirectWriteState,
    DirectWriteStatus, DirectWritesWaiting, ShareCollectionWriteRequest,
    ShareCollectionWriteResponse, collision_key, read_direct_write_status,
    read_direct_writes_waiting, read_record_creation_statuses,
};
use direct_write::{read_direct_write_marks, read_direct_write_open_objects};

const CLAIM_REFUSALS: [(&str, RelayError); 5] = [
    ("workspace-unavailable", RelayError::WorkspaceUnavailable),
    ("epoch-superseded", RelayError::EpochSuperseded),
    ("identity-not-recognized", RelayError::IdentityNotRecognized),
    ("identity-required", RelayError::IdentityRequired),
    (
        "stream-identity-mismatch",
        RelayError::StreamIdentityMismatch,
    ),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PushRequest {
    /// An owner-only probe naming files that will follow their widgets.
    pub pending_large_files: bool,
    pub work_references: Vec<dohc_engine_domain::work_references::WorkReferenceMapping>,
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
    pub origin_id: String,
    pub after_seq: i64,
    pub ops: Vec<ReplicationEnvelope>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResponse {
    #[serde(default)]
    pub registered_references: Vec<String>,
    #[serde(default)]
    pub settlement_refusals: Vec<SettlementPublicationRefusal>,
    /// Ops the scoped feed refused one at a time. Only a hosted push has any.
    #[serde(default, rename = "refusals")]
    pub hosted_refusals: Vec<HostedPushRefusal>,
    pub accepted: usize,
    pub inserted: usize,
    pub skipped: usize,
    pub current_max_origin_seq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SettlementPublicationRefusal {
    pub origin_id: String,
    pub origin_seq: i64,
    pub moment_id: String,
    pub settlement_id: String,
    pub reason: String,
}

/// A hosted op the relay refused. It keeps the coordinate as a refusal, so
/// the origin's later ops still land; the op itself never reaches the log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct HostedPushRefusal {
    pub origin_id: String,
    pub origin_seq: i64,
    pub op_kind: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullRequest {
    pub include_work_references: bool,
    pub reference_after: Option<String>,
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
    pub cursor: i64,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PullResponse {
    pub work_references: Vec<WorkReferenceMapping>,
    pub next_reference_after: Option<String>,
    pub reference_has_more: bool,
    pub ops: Vec<ReplicationEnvelope>,
    pub next_cursor: i64,
    pub has_more: bool,
}

/// A read of the session host's scoped feed, `GET /sync/:workspace/hosted/log`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostedPullRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
    /// The scope the host last adopted, sent as `scope`. `None` before the first.
    pub scope_token: Option<String>,
    /// One document's backfill, sent as `object`. `None` reads the main feed.
    pub object_id: Option<String>,
    pub cursor: i64,
    pub limit: usize,
}

/// One scoped feed page. Its cursor may pass rows the feed withholds. When the
/// request's scope token is stale, it carries no ops and the request's cursor,
/// and its scope is the one the host must adopt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostedPullResponse {
    pub scope: HostedScope,
    pub ops: Vec<ReplicationEnvelope>,
    pub next_cursor: i64,
    pub has_more: bool,
}

/// The documents the host may read, under the token that names them.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedScope {
    pub token: String,
    pub documents: Vec<HostedScopeDocument>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostedScopeDocument {
    pub object_id: String,
    pub path: String,
}

/// One hosted pull pass. Its cursor stays pending until the caller
/// materializes the pass and commits it with [`RelaySyncClient::commit_hosted_cursor`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HostedPassOutcome {
    pub fetched: usize,
    pub has_more: bool,
    pub applied: usize,
    pub refused: usize,
    pub skipped: usize,
    pub conflicts_opened: i64,
    /// `None` when the pass adopted a new scope and applied nothing.
    pub pending_cursor: Option<crate::HostedCursor>,
    pub changed_paths: Vec<crate::MomentMaterializationChange>,
    pub refusals: Vec<crate::ReplicationRefusal>,
    pub sharing_declined: Vec<crate::SharingDeclined>,
    pub record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
    /// The fetched documents this pass leaves held, by object id, with what
    /// holds each. None of them can be edited live until a later pass
    /// settles it ready.
    pub held: BTreeMap<String, crate::HostedHold>,
    /// The path its scope names each held document at, by object id.
    pub held_paths: BTreeMap<String, String>,
    /// The held documents this pass moved from ready: ready in the replica
    /// it fetched, held now. What it read bounds them.
    pub newly_held: BTreeSet<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LogCoordinateRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
    pub origin_id: String,
    pub origin_seq: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LogCoordinateResponse {
    Present(ReplicationEnvelope),
    PresentBelowEpochFloor(ReplicationEnvelope),
    Absent,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProbeResponse {
    pub has_content: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClaimRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ClaimResponse;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EpochRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpochResponse {
    pub rotated: bool,
    pub replication_epoch: String,
    pub stream_identity: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobHaveRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
    pub sha256s: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobHaveResponse {
    pub missing: Vec<String>,
}

impl BlobHaveResponse {
    /// Reject duplicate or unrequested digests before using a presence answer.
    pub fn validated_missing(&self, requested: &[String]) -> Result<BTreeSet<&String>, RelayError> {
        let missing = self.missing.iter().collect::<BTreeSet<_>>();
        if missing.len() != self.missing.len() || missing.iter().any(|sha| !requested.contains(sha))
        {
            return Err(RelayError::InvalidResponse);
        }
        Ok(missing)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobUploadRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
    pub sha256: String,
    pub bytes: Vec<u8>,
}

/// A file for a relay to put together from its parts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileUploadRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
    pub version_id: String,
    pub object_id: String,
    pub sha256: String,
    pub parts: FileParts,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileUploadResponse {
    /// The parts to upload before asking again. The relay has the file once
    /// there are none.
    pub missing: Vec<String>,
}

pub const MAX_BLOB_DOWNLOAD_BATCH: usize = 8;
/// A typed update is a few bytes unless someone pastes. A larger one is read
/// as any other blob is.
pub const SMALL_BLOB_BYTES: usize = 16 * 1024;
/// The most blobs one `share_blobs` call names. Each body may run to
/// `MAX_INGEST_BLOB_BYTES`, so this bounds what a share pull holds at once.
pub const MAX_SHARE_BLOB_BATCH: usize = MAX_BLOB_DOWNLOAD_BATCH;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobDownloadSpec {
    pub sha256: String,
    pub limit_bytes: usize,
    /// The position of one part, of a file the relay stores in parts.
    pub part: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobDownloadBatchRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
    /// Every blob here is a typed update, so the batch downloads all at once.
    pub likely_small: bool,
    pub blobs: Vec<BlobDownloadSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobDownloadResponse {
    pub bytes: Vec<u8>,
    /// Set instead of `bytes` for a file the relay stores in parts.
    pub parts: Option<FileParts>,
}

/// How a file over the ordinary limit is made of parts. Untrusted until
/// `put_file_from_parts` has read every one.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileParts {
    pub byte_length: u64,
    pub part_sha256s: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlobDownloadBatchResponse {
    pub results: Vec<Result<BlobDownloadResponse, RelayError>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyEnvelopeRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
    pub envelope_json: String,
    pub if_match: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyEnvelopeResponse {
    pub etag: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyEnvelopeDownloadRequest {
    pub workspace_id: String,
    pub replication_epoch: String,
    pub stream_identity: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyEnvelopeDownloadResponse {
    pub envelope_json: String,
    pub etag: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareReplicationEnvelope {
    /// Its place in the owner's log, on an op the relay serves.
    pub relay_seq: Option<i64>,
    pub origin_id: String,
    pub origin_seq: i64,
    pub op_kind: String,
    pub payload: serde_json::Value,
    pub recorded_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedChannelRequest {
    pub include_work_references: bool,
    pub reference_after: Option<String>,
    pub share_id: String,
    pub channel_wire_id: String,
    pub origin_id: String,
    pub cursor: i64,
    pub ops: Vec<ShareReplicationEnvelope>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedChannelResponse {
    pub work_references: Vec<WorkReferenceMapping>,
    pub next_reference_after: Option<String>,
    pub reference_has_more: bool,
    pub own_origin_id: Option<String>,
    pub ops: Vec<ShareReplicationEnvelope>,
    pub next_cursor: i64,
    pub has_more: bool,
    pub push: Option<PushResponse>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareLogPushRequest {
    pub share_id: String,
    pub origin_id: String,
    pub ops: Vec<ShareReplicationEnvelope>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareViewRequest {
    pub include_work_references: bool,
    pub reference_after: Option<String>,
    pub share_id: String,
    pub cursor: i64,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareViewResponse {
    pub work_references: Vec<WorkReferenceMapping>,
    pub next_reference_after: Option<String>,
    pub reference_has_more: bool,
    pub ops: Vec<ShareReplicationEnvelope>,
    pub next_cursor: i64,
    pub has_more: bool,
    /// The member's reach signatures the relay selected this page under. A
    /// membership's pages carry them; a path share's carry none.
    pub reach_signatures: Option<ShareReachSignatures>,
}

/// The two signatures of a member's reach (`ShareReach`), as one page lists
/// them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareReachSignatures {
    pub signature: String,
    pub visibility_signature: String,
    /// The relay log's newest seq when the relay read this page. The client
    /// checks that every marked op on the page is at or below it.
    pub log_head: i64,
    /// The relay seq of the page's newest op that marks an owner's move
    /// across the edge of the reach, which it serves as a delete or a write.
    /// The copy may hold History of the moved file that the relay no longer
    /// serves, so it rebuilds as for a changed visibility.
    pub newest_move: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareBlobRequest {
    pub share_id: String,
    pub sha256: String,
}

/// One blob a proposed change names, uploaded to the GRANTER's workspace
/// before the submit that references it. The relay refuses a batch
/// naming a blob it does not hold, at submit and again at accept, so content
/// travels first and the ops travel second — the same ordering the owner's own
/// drain uses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareBlobUploadRequest {
    pub share_id: String,
    pub sha256: String,
    pub bytes: Vec<u8>,
}

/// One net change to one file: "the file you have at `based_on_path` with
/// content `based_on_blob_sha256` should now be at `after_path` with content
/// `after_blob_sha256`" — or, for a delete, should be gone.
///
/// Deliberately not a replayed moment. The served moment drops `momentId`,
/// `objectId` and every `before*` field, so a recipient never learns a granter
/// moment id and could not state a lineage the granter recognizes. The base
/// pair is the one identifier both sides genuinely share, and the relay
/// resolves it to the granter's own moment at accept.
///
/// Every optional field serializes as an explicit `null` rather than being
/// skipped. The relay reads the base pair as a stated fact — both halves or
/// neither — so an absent field and a null field must not look the same on the
/// wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareProposalChange {
    /// The GRANTER's path for this file, or `None` for a file the recipient
    /// created. Travels with `based_on_blob_sha256` or not at all.
    pub based_on_path: Option<String>,
    /// The after-hash of the last granter moment the recipient applied for
    /// this file, or `None` for a file the recipient created.
    pub based_on_blob_sha256: Option<String>,
    /// `"write"` or `"delete"`, net over every local op in this submit.
    pub operation: String,
    /// Where the change puts the file. `None` for a delete.
    pub after_path: Option<String>,
    pub after_blob_sha256: Option<String>,
    /// `"text"` or `"binary"` — the only two values the relay accepts.
    pub after_content_kind: Option<String>,
    pub after_byte_length: Option<i64>,
    pub recorded_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareProposalSubmitRequest {
    pub share_id: String,
    /// The idempotency key for one submit. A repeat returns the existing
    /// proposal and never creates a second one.
    pub submit_id: String,
    pub ops: Vec<ShareProposalChange>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareProposalSubmitResponse {
    pub proposal_id: String,
    pub ops: usize,
}

/// What one submit offered. `proposal_id` is `None` exactly when nothing was
/// offered — a share below edit level, or a scan that found no change.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ShareProposalSubmitOutcome {
    pub submitted: usize,
    pub proposal_id: Option<String>,
    /// Files this scan dropped because one of their local ops named a path
    /// the pinned grant does not cover. Counted once per file, not per op:
    /// the file is not offerable at all, so a partly collected one is dropped
    /// whole. A file that was never in the shared paths and one an edit moved
    /// out of them count the same, because they state the same fact — the file
    /// is not part of this share, and it was not sent.
    ///
    /// Saturates at `MAX_SHARE_PROPOSAL_OPS`, the bound the contract carrying
    /// this count accepts.
    pub skipped_outside_share: usize,
    /// Whether the per-submit change bound stopped this scan before the
    /// journal mark it read, so a further submit has more to offer.
    ///
    /// A flag, not a count. The scan stops AT the bound rather than reading
    /// on, so this replica has not measured what is left.
    pub more_pending: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoverResponse {
    pub old_origin_id: String,
    pub new_origin_id: String,
    pub shared_prefix_length: i64,
    pub preserved_ops: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedChannelRejection {
    pub origin_id: String,
    pub origin_seq: i64,
    pub op_kind: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedChannelPullOutcome {
    pub fetched: usize,
    pub has_more: bool,
    pub applied: usize,
    pub refused: usize,
    pub rejections: Vec<SharedChannelRejection>,
    pub skipped: usize,
    pub next_cursor: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SharedChannelPushOutcome {
    pub pushed: usize,
    /// Ops the relay refused, set aside as refusals Notices shows.
    pub set_aside: usize,
    /// Where each post the push was asked about stands after it.
    pub posts: Vec<SharedPost>,
    /// How a Room push failed. `posts` still says where each post stands.
    pub failed: Option<RelayError>,
}

/// What a push in a shared channel may do with this view's posts.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharedChannelPush {
    /// A joined channel's: every op not yet sent goes.
    Joined,
    /// A received canvas's Room. With `withhold` the Room takes none of this
    /// person's posts now, so each one not yet sent is set aside unsent.
    Room { mode: RoomPushMode, withhold: bool },
}

/// The write that asked a Room to push.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoomPushMode {
    /// A post, or Try again: every op not yet sent goes.
    Send,
    /// A reaction, or an answer with a saved reply: nothing goes while an
    /// older message of this person's in the Room hasn't surely reached the
    /// relay. It goes with that message's next send.
    UnlessPostsWait,
    /// A write the Room refused: nothing goes, and only a withhold sets
    /// anything aside.
    SetAsideOnly,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SharedPost {
    pub message_id: String,
    pub state: SharedPostState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharedPostState {
    /// The relay took it.
    Sent,
    /// Sent without an answer, so the relay may hold it. Only a push that
    /// takes posts sends it again, and the relay skips its copy.
    Unanswered,
    /// Set aside unsent because the Room no longer took this person's posts.
    Withheld,
    /// Set aside because the relay refused it.
    Refused,
    /// Not sent yet.
    Unsent,
}

/// Why a pushed chat op is set aside. Keep the desktop's
/// `SHARE_CHAT_REFUSED` equal to it.
pub const SHARE_CHAT_REFUSED: &str =
    "The server refused this chat message. dohc set it aside and kept sending later ones.";

/// Why a received canvas's comment is set aside unsent: its share no longer
/// takes comments. Keep the desktop's `SHARE_COMMENT_LEVEL_LOWERED` equal to it.
pub const SHARE_COMMENT_LEVEL_LOWERED: &str =
    "The share no longer takes comments. dohc kept this comment here and did not send it.";

/// Why a post that was waiting to go is never sent: its Room no longer took
/// this person's posts, read-only or closed. Keep the desktop's
/// `SHARE_CHAT_WITHHELD` equal to it.
pub const SHARE_CHAT_WITHHELD: &str = "This Room wasn't taking your posts when dohc tried to send this message. dohc kept it here and won't send it.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareViewChangedPath {
    pub path: String,
    pub operation: &'static str,
    pub content_kind: &'static str,
}

/// The relay's share bootstrap op. Payload-free by contract, and the one op a
/// share-view pull skips without calling it a refusal.
const BOOTSTRAP_OP_KIND: &str = "workspace.init";

/// The bounds the desktop's `ShareSkippedOpsSummary` enforces on a persisted
/// refusal (`apps/desktop/src/ipc/bridgeContract.ts`), in UTF-16 code units —
/// what zod's `.max()` counts.
///
/// A refusal that breaks them is worse than no refusal at all. The client
/// decodes strictly, so an empty op kind throws and wedges the pull on every
/// retry; an oversized one is persisted and the next workspace listing fails
/// to parse. The relay picks these values, so they are normalized here, where
/// the refusal is built — a diagnostic must be well formed whatever it is
/// diagnosing.
const MAX_REFUSAL_OP_KIND_UNITS: usize = 128;
pub(crate) const MAX_REFUSAL_DETAIL_UNITS: usize = 2048;

/// The path budget inside one refusal listed in a detail, in UTF-16 units.
///
/// This rejects no work. The path is stored whole and nothing is refused for
/// being long; this is a share of the detail budget, and it exists because a
/// path is the one part of a detail that no other limit bounds. Sized from
/// that contract rather than from measured work: 200 units keeps at least six
/// complete refusals inside `MAX_REFUSAL_DETAIL_UNITS`.
///
/// A healthy path OUTGROWS this, and by design. The relay admits a granted
/// path of `MAX_SHARE_PATH_CHARS` (1,024, `services/sync-relay/src/shareFilter.ts`)
/// and the files under it are longer still. Raising the budget to cover them
/// would cost the six-refusal guarantee — one 1,024-unit path is half the
/// whole detail. So eliding is the normal case, not the pathological one,
/// which is why `elided_path` marks the cut instead of hiding it.
const MAX_REFUSAL_PATH_UNITS: usize = 200;

/// What an op kind becomes when the relay's is not one. The real cause is in
/// `detail`, and the coordinate stays exactly as served.
const INVALID_OP_KIND: &str = "invalid-op-kind";

/// A path cut to `budget`, with the cut marked and both ends kept.
///
/// A head-only cut was silent and lossy in the same stroke: two refused files
/// that differ past the budget recorded identically, and the record is all the
/// reader has once the cursor has committed past them. Since a healthy path
/// outgrows this budget (see `MAX_REFUSAL_PATH_UNITS`), that was the ordinary
/// case rather than a corner.
///
/// So the tail is taken first — the file name is the identifying part, and the
/// stated recovery is to go ask the granter about a named file — and the
/// marker carries how many units went, so two paths that share a head and a
/// tail still read apart.
fn elided_path(path: &str, budget: usize) -> String {
    let units = path.encode_utf16().count();
    if units <= budget {
        return path.to_owned();
    }
    let tail = trailing_units(path, budget / 2);
    let tail_kept = tail.encode_utf16().count();
    // `units` is an upper bound on the omitted count, so a marker measured
    // from it is never narrower than the real one and the result cannot
    // outgrow the budget.
    let marker_budget = format!("…+{units}…").encode_utf16().count();
    let head = bounded_units(path, budget.saturating_sub(tail_kept + marker_budget));
    let omitted = units - head.encode_utf16().count() - tail_kept;
    format!("{head}…+{omitted}…{tail}")
}

/// The last `limit` UTF-16 units of `value`, whole characters only.
fn trailing_units(value: &str, limit: usize) -> String {
    let mut reversed = String::new();
    let mut units = 0;
    for character in value.chars().rev() {
        let width = character.len_utf16();
        if units + width > limit {
            break;
        }
        reversed.push(character);
        units += width;
    }
    reversed.chars().rev().collect()
}

fn bounded_units(value: &str, limit: usize) -> String {
    if value.encode_utf16().count() <= limit {
        return value.to_owned();
    }
    let mut bounded = String::new();
    let mut units = 0;
    for character in value.chars() {
        let width = character.len_utf16();
        if units + width > limit {
            break;
        }
        bounded.push(character);
        units += width;
    }
    bounded
}

impl From<crate::ReplicationRefusal> for ShareViewRefusal {
    fn from(refusal: crate::ReplicationRefusal) -> Self {
        Self::new(
            refusal.origin_id,
            refusal.origin_seq,
            &refusal.op_kind,
            refusal.reason.code(),
            refusal.reason.message().to_owned(),
        )
    }
}

impl ShareViewRefusal {
    /// Build a refusal whose every field is one the recipient can persist and
    /// read back. Only the op kind can be unusable — the coordinate was
    /// checked before this, and the code is ours — so it is the one field
    /// that can be replaced.
    fn new(
        origin_id: String,
        origin_seq: i64,
        op_kind: &str,
        code: &'static str,
        detail: String,
    ) -> Self {
        let usable_kind =
            !op_kind.is_empty() && op_kind.encode_utf16().count() <= MAX_REFUSAL_OP_KIND_UNITS;
        Self {
            origin_id,
            origin_seq,
            op_kind: if usable_kind {
                op_kind.to_owned()
            } else {
                INVALID_OP_KIND.to_owned()
            },
            code,
            detail: bounded_units(&detail, MAX_REFUSAL_DETAIL_UNITS),
        }
    }
}

/// One op a share-view pull refused, so the refusal reaches the caller instead
/// of being a bare count. Mirrors `SharedChannelRejection`, and adds `detail`
/// because a version refusal names a limit, a unit and an observed usage that
/// a code alone throws away.
///
/// A skipped op is not a failed pull: the page continues, and one op a
/// diverging relay serves cannot wedge the whole share. The cost of that
/// liveness is that a recipient can go on seeing stale content, so the reason
/// travels with the outcome and the client surfaces it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareViewRefusal {
    pub origin_id: String,
    pub origin_seq: i64,
    pub op_kind: String,
    /// The stable machine code, from `SyncError::code`.
    pub code: &'static str,
    /// The refusal message, which names the constraint the op broke.
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareViewPullOutcome {
    pub fetched: usize,
    pub has_more: bool,
    pub applied: usize,
    pub skipped: usize,
    /// Why the skipped ops were skipped, in page order. Bounded by the page
    /// itself: a page carries at most `MAX_PULL_OPS` ops. A page entry too
    /// malformed to parse into an envelope has no origin identity to report,
    /// so it is counted in `skipped` without a refusal.
    pub refusals: Vec<ShareViewRefusal>,
    pub changed_paths: Vec<ShareViewChangedPath>,
    /// How far the share has been read, not how much of it applied. It
    /// advances past every op the page carried, including the skipped ones —
    /// those are two different facts, and `applied`, `skipped` and `refusals`
    /// carry the other one. A cursor that stalled on a refusal would re-fetch
    /// the same refusal forever and hold every later op in the share behind
    /// it; one that advanced silently would lose the skip. So it advances,
    /// and the skip is recorded.
    pub pending_cursor: crate::ShareCursor,
    /// The log ended, and the cursor goes back for comments of files that have
    /// come since. `has_more` says so too.
    pub goes_back: bool,
    /// The page's reach signatures, when they differ from the reach the grant
    /// carries. The page then applied nothing and the cursor stays where it
    /// was: the caller reads the reach again before it pulls on.
    pub reach_changed: Option<ShareReachSignatures>,
    /// The page marks a move across the reach's edge past the head the
    /// copy's first page named, or was read before that page. The copy may
    /// hold History the relay no longer serves, so it rebuilds. Set only with
    /// `reach_changed`.
    pub stopped_at_move: bool,
}

/// Runtime-owned relay seam. The core crate contains no HTTP or async runtime
/// dependency; production adapters live in separate crates.
pub trait RelayTransport {
    fn request_pending(&self) -> bool {
        false
    }
    /// The native replica publishes settlement proofs; the relay derives their authors.
    fn publishes_native_settlements(&self) -> bool {
        false
    }
    fn push(&self, req: PushRequest) -> Result<PushResponse, RelayError>;
    fn pull(&self, req: PullRequest) -> Result<PullResponse, RelayError>;
    /// GET the session host's scoped feed. Only a hosted replica's transport serves it.
    fn pull_hosted(&self, _req: HostedPullRequest) -> Result<HostedPullResponse, RelayError> {
        Err(no_hosted_feed())
    }
    /// POST to the scoped feed's log under the host's `service-host:` origin.
    /// It answers as [`RelayTransport::push`] does.
    fn push_hosted(&self, _req: PushRequest) -> Result<PushResponse, RelayError> {
        Err(no_hosted_feed())
    }
    fn lookup_log_coordinate(
        &self,
        req: LogCoordinateRequest,
    ) -> Result<LogCoordinateResponse, RelayError>;
    /// A local bridge batch. Adapters still use the existing coordinate endpoint.
    fn lookup_log_coordinates(
        &self,
        requests: Vec<LogCoordinateRequest>,
    ) -> Result<Vec<LogCoordinateResponse>, RelayError> {
        if requests.is_empty() || requests.len() > MAX_BASE_REPAIR_LOOKUPS {
            return Err(RelayError::InvalidResponse);
        }
        requests
            .into_iter()
            .map(|request| self.lookup_log_coordinate(request))
            .collect()
    }
    fn probe(&self, req: ProbeRequest) -> Result<ProbeResponse, RelayError>;
    /// POST the owner's seed claims. Answers one result per claim, in order.
    fn claim_ydoc_seeds(
        &self,
        _req: crate::SeedClaimRequest,
    ) -> Result<Vec<crate::SeedClaimResult>, RelayError> {
        Err(RelayError::InvalidResponse)
    }
    fn claim_workspace(&self, req: ClaimRequest) -> Result<ClaimResponse, RelayError>;
    fn rotate_epoch(&self, req: EpochRequest) -> Result<EpochResponse, RelayError>;
    fn blobs_have(&self, req: BlobHaveRequest) -> Result<BlobHaveResponse, RelayError>;
    fn upload_blob(&self, req: BlobUploadRequest) -> Result<(), RelayError>;
    fn upload_blobs(&self, requests: Vec<BlobUploadRequest>) -> Result<(), RelayError> {
        if requests.is_empty() || requests.len() > MAX_BLOB_UPLOAD_BATCH {
            return Err(RelayError::InvalidResponse);
        }
        requests
            .into_iter()
            .try_for_each(|request| self.upload_blob(request))
    }
    /// Store a file past the ordinary limit from parts that were uploaded as
    /// blobs.
    fn upload_file(&self, _req: FileUploadRequest) -> Result<FileUploadResponse, RelayError> {
        Err(RelayError::LargeFilesUnsupported)
    }
    /// Answers every blob, in order. Files take their time, so for a batch that
    /// is not `likely_small` this may answer only the first ones, at least one:
    /// never of a hosted pull, or of a file's parts.
    fn download_blobs(
        &self,
        req: BlobDownloadBatchRequest,
    ) -> Result<BlobDownloadBatchResponse, RelayError>;
    fn upload_key_envelope(
        &self,
        req: KeyEnvelopeRequest,
    ) -> Result<KeyEnvelopeResponse, RelayError>;
    fn download_key_envelope(
        &self,
        req: KeyEnvelopeDownloadRequest,
    ) -> Result<KeyEnvelopeDownloadResponse, RelayError>;
    fn shared_channel_pull(
        &self,
        req: SharedChannelRequest,
    ) -> Result<SharedChannelResponse, RelayError>;
    /// POST to a share's log. One surface for both share kinds: the route is
    /// per-share and the relay scopes the batch by the share's own selector,
    /// so the pusher names no channel and no path.
    fn share_log_push(&self, req: ShareLogPushRequest) -> Result<PushResponse, RelayError>;
    fn share_view_pull(&self, req: ShareViewRequest) -> Result<ShareViewResponse, RelayError>;
    fn share_blob(&self, req: ShareBlobRequest) -> Result<BlobDownloadResponse, RelayError>;
    /// Up to `MAX_SHARE_BLOB_BATCH` of a share's blobs. Answers the first
    /// request and as many of the next as it downloaded with it, in request
    /// order. One blob's failure is that blob's answer and fails no other.
    fn share_blobs(
        &self,
        requests: Vec<ShareBlobRequest>,
    ) -> Result<Vec<Result<BlobDownloadResponse, RelayError>>, RelayError> {
        if requests.is_empty() || requests.len() > MAX_SHARE_BLOB_BATCH {
            return Err(RelayError::InvalidResponse);
        }
        Ok(requests
            .into_iter()
            .map(|request| self.share_blob(request))
            .collect())
    }
    fn share_blob_upload(&self, req: ShareBlobUploadRequest) -> Result<(), RelayError>;
    fn share_proposal_submit(
        &self,
        req: ShareProposalSubmitRequest,
    ) -> Result<ShareProposalSubmitResponse, RelayError>;
    /// POST one direct write to a Collection's own files. The relay answers
    /// a stale base and a refusal as outcomes, not errors, because the
    /// recipient shows each one and keeps going.
    fn share_collection_write(
        &self,
        req: ShareCollectionWriteRequest,
    ) -> Result<ShareCollectionWriteResponse, RelayError>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncPassOutcome {
    Complete {
        owner_admission_pending: Vec<crate::OwnerAdmissionPending>,
        pushed: usize,
        fetched: usize,
        has_more: bool,
        /// Work this replica pulled but has yet to apply. Applying it later
        /// can change its files with nothing new to pull. False after a push,
        /// which does not look.
        holds_work: bool,
        applied: usize,
        refused: usize,
        skipped: usize,
        conflicts_opened: i64,
        pending_cursor: Option<RelayCursor>,
        changed_paths: Vec<crate::MomentMaterializationChange>,
        /// Per-operation validation failures that were journaled and acked.
        /// The rejected mutations were rolled back before those coordinates
        /// were retired.
        refusals: Vec<crate::ReplicationRefusal>,
        /// Local Y.Doc bases that could not be shared during enrollment.
        sharing_declined: Vec<crate::SharingDeclined>,
        /// Collection record changes this pass applied, in apply order, for
        /// post-commit record-event emission.
        record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
    },
    CrashedAfterRemoteCommit,
    CrashedAfterApply {
        applied: usize,
        refused: usize,
        skipped: usize,
        conflicts_opened: i64,
        pending_cursor: RelayCursor,
        changed_paths: Vec<crate::MomentMaterializationChange>,
        refusals: Vec<crate::ReplicationRefusal>,
        sharing_declined: Vec<crate::SharingDeclined>,
        record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
    },
}

pub struct RelaySyncClient<T> {
    transport: T,
    pending_preparation:
        std::sync::Mutex<Option<dohc_engine_collab::markdown_write_safety::PendingPreparation>>,
    /// Group automation claims this client's applies committed and nobody
    /// took yet. A pass that fails after an apply committed leaves them here:
    /// its retry finds the message stored and claims nothing again.
    automation_claims: std::sync::Mutex<Vec<dohc_engine_domain::AutomationClaim>>,
    continuation: PullContinuation,
}

/// A pull pass that stopped for released-tail validation
/// ([`RelayError::ValidationPending`]), kept for the request that ran it.
/// That request's next run applies the rest of what the pass fetched, from
/// the row that waited, with every count, change and fact the pass had
/// gathered: a fresh pass would skip the rows already applied and report
/// none of it. A new request starts empty.
///
/// It also keeps a received canvas's Comments that the request's last run
/// recorded and sent, while their answer waits for the next run.
///
/// The [`WholeFiles`] last longer than the request.
#[derive(Clone, Default)]
pub struct PullContinuation(
    std::sync::Arc<std::sync::Mutex<Option<SuspendedPull>>>,
    std::sync::Arc<std::sync::Mutex<Option<FetchPullToken>>>,
    ShareRefusals,
    std::sync::Arc<std::sync::Mutex<Option<ShareLogReads>>>,
    std::sync::Arc<std::sync::Mutex<Option<AwaitedSharePush>>>,
    std::sync::Arc<std::sync::Mutex<Option<PreparedPullHydration>>>,
    WholeFiles,
);

/// The files of a received share's page that were refused for good. Several
/// pulls may be needed to bring the page, and each must go on to the files
/// behind those, not ask for them again.
#[derive(Clone, Default)]
pub struct ShareRefusals(std::sync::Arc<std::sync::Mutex<SharePageBlobRefusals>>);

impl ShareRefusals {
    /// Forgets them, unless another pull is reading its page.
    pub fn clear(&self) {
        if let Ok(mut refusals) = self.0.try_lock() {
            *refusals = SharePageBlobRefusals::default();
        }
    }
}

/// What the fetches that bring one page know about its large files. Several
/// may be needed, as a fetch stops after a while. The last one clears it.
#[derive(Clone, Default)]
pub struct WholeFiles(std::sync::Arc<std::sync::Mutex<PageFiles>>);

#[derive(Default)]
struct PageFiles {
    /// Files kept here in parts that were read and found whole.
    whole: BTreeSet<String>,
    /// Files that are still arriving.
    arriving: BTreeMap<String, PartsLeft>,
}

struct PartsLeft {
    /// How many the last batch left to download.
    count: usize,
    /// How often more than that were missing afterwards.
    losses: usize,
}

impl PageFiles {
    /// Notes how many parts a read of the stored ones found missing. Whether
    /// the file can still arrive: a disk that loses what it stores would
    /// otherwise have it downloaded forever.
    fn found_missing(&mut self, sha256: &str, count: usize) -> bool {
        let left = self
            .arriving
            .entry(sha256.to_owned())
            .or_insert(PartsLeft { count, losses: 0 });
        left.losses += usize::from(count > left.count);
        left.count = count;
        if left.losses < MAX_FILE_PART_LOSSES {
            return true;
        }
        // The next pull tries again from the start.
        self.arriving.remove(sha256);
        false
    }
}

impl WholeFiles {
    fn lock(&self) -> std::sync::MutexGuard<'_, PageFiles> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StoreMutationStamp {
    opening: u64,
    total_changes: u64,
    data_version: i64,
}

fn store_mutation_stamp(store: &EngineStore) -> Result<StoreMutationStamp, RelayError> {
    let opening = store.opening();
    let (total_changes, data_version) = store
        .read_with(|conn| {
            let data_version: i64 = conn
                .query_row("PRAGMA data_version", [], |row| row.get(0))
                .map_err(SyncError::corrupt)?;
            Ok::<_, SyncError>((conn.total_changes(), data_version))
        })
        .map_err(local)?;
    Ok(StoreMutationStamp {
        opening,
        total_changes,
        data_version,
    })
}

struct MissingBlob {
    sha256: String,
    kinds: Vec<BlobKind>,
    /// Whether it is only a file's own content.
    file: bool,
    constraint: &'static str,
    limit_bytes: usize,
}

/// A file over the ordinary limit that this pull is downloading in parts.
struct ArrivingFile {
    sha256: String,
    parts: FileParts,
    /// Positions still to download. When none are, the stored parts are read
    /// again, and any that turn out damaged come back here.
    left: Vec<usize>,
}

impl ArrivingFile {
    fn new(sha256: &str, parts: FileParts) -> Result<Self, RelayError> {
        let length = usize::try_from(parts.byte_length).map_err(|_| RelayError::InvalidResponse)?;
        if length <= blob_ceiling(BlobKind::Binary).1
            || length > dohc_engine_storage::MAX_BLOB_BYTES
            || parts.part_sha256s.len() != length.div_ceil(FILE_PART_BYTES)
            || !parts.part_sha256s.iter().all(|part| valid_sha256(part))
        {
            return Err(RelayError::InvalidResponse);
        }
        Ok(Self {
            sha256: sha256.to_owned(),
            parts,
            left: Vec::new(),
        })
    }
}

impl PullContinuation {
    /// An empty one for a request that goes by what earlier ones read.
    pub fn after(whole_files: &WholeFiles, share_refusals: &ShareRefusals) -> Self {
        Self {
            2: share_refusals.clone(),
            6: whole_files.clone(),
            ..Self::default()
        }
    }

    /// Whether a suspended fetch has stored part of a large file. Another
    /// fetch goes on from there, so stopping this one loses nothing.
    pub fn stored_file_parts(&self) -> bool {
        self.5
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_ref()
            .is_some_and(|fetch| fetch.stored_parts)
    }
}

/// Prepared ordinary pull page and its missing-blob download progress retained
/// across `RELAY_IO_PENDING` download yields. Invalidated whenever identity,
/// cursor, token, reference cursor, or queued ops change, and re-probed if any
/// store mutation occurred while network I/O released the writer.
struct PreparedPullHydration {
    workspace_id: String,
    identity: crate::SyncIdentity,
    current: Option<RelayCursor>,
    pull_token: String,
    reference_after: Option<String>,
    queued: Vec<ReplicationEnvelope>,
    ops: Vec<ReplicationEnvelope>,
    fetched_op_count: usize,
    cursor: i64,
    has_more: bool,
    reference_page: (Vec<WorkReferenceMapping>, Option<String>, bool),
    repairs: BaseRepairAnswers,
    blob_refs: BTreeMap<String, BTreeSet<BlobKind>>,
    uses: BlobUses,
    /// The batch before held no blob over `SMALL_BLOB_BYTES`. Until one has, a
    /// batch downloads as files do: large updates that wait for each other can
    /// miss the deadline, and a retry must then get them as it always did.
    last_batch_small: bool,
    pending: Vec<MissingBlob>,
    next_blob_index: usize,
    stamp: StoreMutationStamp,
    arriving: Vec<ArrivingFile>,
    /// How many parts to ask for at once, and when the last were asked for.
    part_batch: usize,
    parts_asked_at: Option<std::time::Instant>,
    stored_parts: bool,
    stored_file: bool,
}

impl PreparedPullHydration {
    /// Looks again for what this page still needs, except the files that are
    /// already arriving.
    fn look_again(
        &mut self,
        store: &EngineStore,
        whole_files: &WholeFiles,
    ) -> Result<(), RelayError> {
        let (pending, stamp) =
            build_missing_blob_inventory(store, &self.blob_refs, &self.uses.files, whole_files)?;
        self.pending = pending;
        self.pending
            .retain(|blob| self.arriving.iter().all(|file| file.sha256 != blob.sha256));
        self.next_blob_index = 0;
        self.stamp = stamp;
        Ok(())
    }
}

/// A received canvas's recorded Comments that only this request has sent,
/// as one batch or, with `singly`, one op at a time from the record's start.
/// The transport holds the answer to that send for the request's next run,
/// which alone may read it as the only answer they had, and only while the
/// push state is still `state`: another push may set later posts aside in
/// between, and putting the push back would send them. A crash or a new
/// request forgets this, so the record reads as one that went unanswered.
#[derive(Debug, Clone, PartialEq, Eq)]
struct AwaitedSharePush {
    workspace_id: String,
    share_id: String,
    state: SharedPushState,
    singly: bool,
}

struct ShareLogReads {
    pull: (String, i64),
    began: std::time::Instant,
    pages_decided: usize,
}

#[derive(Default)]
struct SharePageBlobRefusals {
    page: Option<(String, i64)>,
    refused: BTreeMap<(String, &'static str), RelayError>,
}

struct FetchPullToken {
    identity: crate::SyncIdentity,
    token: String,
    previous: Option<String>,
}

struct SuspendedPull {
    workspace_id: String,
    fetched: Fetched,
    progress: ApplyProgress,
}

enum Fetched {
    Ordinary(Box<OrdinaryFetch>),
    Hosted(Box<HostedFetch>),
}

/// One bounded network read under the token that keeps Collections work owed.
#[derive(Debug)]
pub struct PreparedOrdinaryPull {
    identity: crate::SyncIdentity,
    current: Option<RelayCursor>,
    ops: std::sync::Mutex<Vec<ReplicationEnvelope>>,
    cursor: i64,
    has_more: bool,
    reference_page: (Vec<WorkReferenceMapping>, Option<String>, bool),
    repairs: BaseRepairAnswers,
    pull_token: String,
    previous_pull_token: Option<String>,
    apply_began: AtomicBool,
}

impl PreparedOrdinaryPull {
    /// A page can identify a widget without changing any files.
    pub fn has_work_references(&self) -> bool {
        !self.reference_page.0.is_empty()
    }

    pub fn pull_token(&self) -> &str {
        &self.pull_token
    }

    pub fn previous_pull_token(&self) -> Option<&str> {
        self.previous_pull_token.as_deref()
    }

    pub fn apply_began(&self) -> bool {
        self.apply_began.load(Ordering::SeqCst)
    }
}

fn ordinary_pull_token(
    store: &EngineStore,
    workspace_id: &str,
) -> Result<Option<String>, RelayError> {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT ordinary_pull_token FROM sync_identity WHERE workspace_id=?1",
                [workspace_id],
                |row| row.get(0),
            )
        })
        .map_err(|error| local(SyncError::corrupt(error)))
}

fn replace_ordinary_pull_token(
    store: &mut EngineStore,
    workspace_id: &str,
    token: &str,
    replacement: Option<&str>,
    faults: &dyn FaultInjector,
) -> Result<bool, RelayError> {
    match store
        .write_with(faults, |tx| {
            tx.execute(
                "UPDATE sync_identity SET ordinary_pull_token=?3 \
                 WHERE workspace_id=?1 AND ordinary_pull_token=?2",
                params![workspace_id, token, replacement],
            )
            .map(|changed| changed > 0)
            .map_err(SyncError::persist)
        })
        .map_err(local)?
    {
        TxnOutcome::Committed(changed) => Ok(changed),
        TxnOutcome::Crashed { .. } => Err(local(SyncError::FaultCrash)),
    }
}

fn pull_objects(page: &[ReplicationEnvelope]) -> BTreeSet<String> {
    fn collect(value: &serde_json::Value, objects: &mut BTreeSet<String>) {
        match value {
            serde_json::Value::Object(fields) => {
                if let Some(object) = fields.get("objectId").and_then(|value| value.as_str()) {
                    objects.insert(object.to_owned());
                }
                for value in fields.values() {
                    collect(value, objects);
                }
            }
            serde_json::Value::Array(values) => {
                for value in values {
                    collect(value, objects);
                }
            }
            _ => {}
        }
    }
    let mut objects = BTreeSet::new();
    for op in page {
        collect(&op.payload, &mut objects);
    }
    objects
}

#[cfg(test)]
#[path = "tests/received_list_references.rs"]
mod received_list_reference_tests;

#[derive(Debug, Default)]
struct BaseRepairAnswers {
    decisions: Vec<(String, BaseRepairDecision)>,
    /// Waiting local bases the fetch's empty push proved unsent, by the
    /// signature of their kept `Unchanged` decision.
    unadmitted: BTreeMap<String, crate::ydoc_apply::UnadmittedBase>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum BaseRepairDecision {
    Unchanged,
    Base {
        version_id: String,
        object_id: String,
        lineage_claim_id: String,
        origin_id: String,
        origin_seq: i64,
        relay_seq: Option<i64>,
        /// Every coordinate of the base, so an absent base marks the one its marker stores.
        candidates: Vec<(String, i64)>,
        recorded_at_ms: i64,
    },
    Deferred {
        origin_id: String,
        origin_seq: i64,
        relay_seq: i64,
    },
}

impl BaseRepairAnswers {
    /// How many more repairs this fetch may keep. An `Unchanged` answer
    /// repairs nothing, so it takes no room. A full fetch then always repairs
    /// something, and its retry has less left to do.
    fn room(&self) -> usize {
        let repairs = self
            .decisions
            .iter()
            .filter(|(_, decision)| *decision != BaseRepairDecision::Unchanged)
            .count();
        MAX_BASE_REPAIR_LOOKUPS - repairs
    }

    fn keep(&mut self, signature: String, decision: BaseRepairDecision) -> bool {
        if decision != BaseRepairDecision::Unchanged && self.room() == 0 {
            return false;
        }
        self.decisions.push((signature, decision));
        true
    }

    fn by_signature(&self) -> BTreeMap<&str, &BaseRepairDecision> {
        self.decisions
            .iter()
            .map(|(signature, decision)| (signature.as_str(), decision))
            .collect()
    }
}

fn base_repair_signature<'a>(
    pushed_seq: i64,
    repairs: impl Iterator<Item = &'a PendingBaseRelayRepair>,
) -> String {
    let rows: Vec<_> = repairs.map(|repair| serde_json::json!({
        "version": repair.key.version_id, "object": repair.key.object_id,
        "claim": repair.lineage_claim_id, "origin": repair.origin_id, "seq": repair.origin_seq,
        "kind": repair.op_kind, "payload": repair.payload, "time": repair.recorded_at_ms,
    })).collect();
    dohc_engine_storage::hex_sha256(serde_json::json!([pushed_seq, rows]).to_string().as_bytes())
}

fn deferred_repair_signature(pushed_seq: i64, repair: &PendingDeferredRelayRepair) -> String {
    dohc_engine_storage::hex_sha256(
        serde_json::json!([
            pushed_seq,
            repair.origin_id,
            repair.origin_seq,
            repair.op_kind,
            repair.payload,
            repair.recorded_at_ms
        ])
        .to_string()
        .as_bytes(),
    )
}

impl BaseRepairDecision {
    fn apply(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<(), RelayError> {
        match store.write_with(faults, |tx| {
            match self {
                Self::Unchanged => {}
                Self::Base { version_id, object_id, lineage_claim_id, origin_id, origin_seq, relay_seq, candidates, recorded_at_ms } => {
                    let key = dohc_engine_collab::DocKey::new(workspace_id, version_id, object_id)
                        .map_err(base_repair_collab_error)?;
                    let Some(relay_seq) = relay_seq else {
                        return crate::ydoc_apply::confirm_base_absent_in_tx(tx, &key, lineage_claim_id,
                            candidates, *recorded_at_ms);
                    };
                    dohc_engine_collab::record_base_coordinate_in_tx(tx, dohc_engine_collab::BaseCoordinateRecord {
                        key: &key, lineage_claim_id, origin_id, origin_seq: *origin_seq,
                        relay_seq: Some(*relay_seq), now_ms: *recorded_at_ms,
                    }).map_err(base_repair_collab_error)?;
                    tx.execute("DELETE FROM ydoc_base_relay_candidates WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                        params![workspace_id, version_id, object_id]).map_err(SyncError::persist)?;
                }
                Self::Deferred { origin_id, origin_seq, relay_seq } => {
                    let changed = tx.execute("UPDATE ydoc_deferred_updates SET relay_seq=?4 WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3 AND relay_seq IS NULL",
                        params![workspace_id, origin_id, origin_seq, relay_seq]).map_err(SyncError::persist)?;
                    if changed != 1 { return Err(SyncError::CoordinateDiverged); }
                }
            }
            Ok(())
        }).map_err(local)? {
            TxnOutcome::Committed(()) => Ok(()),
            TxnOutcome::Crashed { .. } => Err(local(SyncError::FaultCrash)),
        }
    }
}

enum BaseRepairPhase<'a> {
    Immediate,
    Fetch(&'a mut BaseRepairAnswers),
    Apply(&'a BaseRepairAnswers),
}

/// What an ordinary pass fetched and read before it applied.
struct OrdinaryFetch {
    /// This origin's last journaled sequence when the apply began. A later
    /// one reaches the relay only after every op the pass holds.
    local_head: i64,
    reference_page: (Vec<WorkReferenceMapping>, Option<String>, bool),
    identity: crate::SyncIdentity,
    queued: Vec<ReplicationEnvelope>,
    ordered: Vec<ReplicationEnvelope>,
    cursor: i64,
    fetched: usize,
    has_more: bool,
    bootstrap_complete: bool,
    /// The token [`crate::cursor::begin_ordinary_pull`] gave this pass; only
    /// its own terminal cursor finishes the pull.
    pull_token: String,
}

/// What a hosted pass fetched and read before it applied.
struct HostedFetch {
    replica: crate::HostedReplicaState,
    identity: crate::SyncIdentity,
    backfill: Option<(String, i64)>,
    reads: BTreeMap<String, (i64, bool)>,
    has_more: bool,
    fetched: usize,
    cursor: i64,
    queued: Vec<ReplicationEnvelope>,
    ordered: Vec<ReplicationEnvelope>,
}

impl PullContinuation {
    fn take(&self, workspace_id: &str) -> Option<(Fetched, ApplyProgress)> {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .filter(|suspended| suspended.workspace_id == workspace_id)
            .map(|suspended| (suspended.fetched, suspended.progress))
    }

    /// This request's pass stopped and keeps its progress.
    pub fn is_kept(&self) -> bool {
        self.0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
    }

    fn keep(&self, workspace_id: &str, fetched: Fetched, progress: ApplyProgress) {
        *self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(SuspendedPull {
            workspace_id: workspace_id.to_owned(),
            fetched,
            progress,
        });
    }

    fn share_page_blob_refusals(
        &self,
        share_id: &str,
        page_cursor: i64,
    ) -> std::sync::MutexGuard<'_, SharePageBlobRefusals> {
        let mut refusals = self
            .2
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let page = (share_id.to_owned(), page_cursor);
        if refusals.page.as_ref() != Some(&page) {
            *refusals = SharePageBlobRefusals {
                page: Some(page),
                refused: BTreeMap::new(),
            };
        }
        refusals
    }

    /// Whether the pull of `share_id` that started at `starting_cursor` reads
    /// its `page`th share-log page. The first page is always read. A later
    /// page is decided once, while the budget lasts, and a decided page is
    /// read on every later pass of the request whatever the clock says then.
    fn reads_share_log_page(&self, share_id: &str, starting_cursor: i64, page: usize) -> bool {
        let mut reads = self
            .3
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let pull = (share_id.to_owned(), starting_cursor);
        if reads.as_ref().is_none_or(|reads| reads.pull != pull) {
            *reads = Some(ShareLogReads {
                pull,
                began: std::time::Instant::now(),
                pages_decided: 0,
            });
        }
        let Some(reads) = reads.as_mut() else {
            return true;
        };
        if page > reads.pages_decided {
            if reads.pages_decided > 0 && reads.began.elapsed() >= SHARE_LOG_EMPTY_PAGES_BUDGET {
                return false;
            }
            reads.pages_decided = page;
        }
        true
    }

    /// Keeps that this run sent the batch the share's push `state` records,
    /// and that the transport holds the answer for the next run.
    fn await_share_push(
        &self,
        workspace_id: &str,
        share_id: &str,
        (scanned_seq, dense_seq, unanswered): (i64, i64, UnansweredBatch),
        singly: bool,
    ) {
        *self
            .4
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(AwaitedSharePush {
            workspace_id: workspace_id.to_owned(),
            share_id: share_id.to_owned(),
            state: SharedPushState {
                scanned_seq,
                dense_seq: Some(dense_seq),
                unanswered: Some(unanswered),
            },
            singly,
        });
    }

    /// How the last run sent the batch the share's push `state` records,
    /// when only this request sent it and nothing has changed that state
    /// since: `Some(singly)`. Each run reads this once.
    fn take_awaited_share_push(
        &self,
        workspace_id: &str,
        share_id: &str,
        state: SharedPushState,
    ) -> Option<bool> {
        let mut awaited = self
            .4
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if awaited.as_ref().is_none_or(|awaited| {
            awaited.workspace_id != workspace_id || awaited.share_id != share_id
        }) {
            return None;
        }
        awaited
            .take()
            .filter(|awaited| awaited.state == state)
            .map(|awaited| awaited.singly)
    }

    #[cfg(test)]
    pub(crate) fn age_share_log_reads(&self, by: std::time::Duration) {
        if let Some(reads) = self
            .3
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .as_mut()
        {
            reads.began -= by;
        }
    }
}

#[cfg(test)]
#[path = "relay_prepared_tests.rs"]
mod prepared_tests;

pub const MAX_BLOB_UPLOAD_BATCH: usize = 4;
/// The most pages of a share's log one pull reads while they hold nothing
/// for the share. A page scans up to 10,000 of the owner's rows, about 170 ms
/// on the relay plus a round trip, so 16 pages on a 400 ms round trip stay
/// under 10 seconds of the desktop's 30-second RPC deadline.
const MAX_SHARE_LOG_PAGES_PER_PULL: usize = 16;
/// How long after its first share-log read one pull still decides to read
/// another empty page. A slow relay can take seconds a page, and the pull has
/// to answer inside the desktop's 30-second RPC deadline for the desktop to
/// commit its cursor, so the other 20 seconds are left for the page in flight,
/// the page that holds operations, and its downloads.
const SHARE_LOG_EMPTY_PAGES_BUDGET: std::time::Duration = std::time::Duration::from_secs(10);
const MAX_BLOB_UPLOAD_BATCH_BYTES: usize = 1024 * 1024;

const MAX_PUSH_OPS_PER_PASS: usize = crate::MAX_PUSH_OPS_PER_BATCH;
// Soft limit on preparation and blob uploads, reserving 10 seconds of the
// desktop's 30-second RPC deadline for append and durable acknowledgement.
// An individual transport request can still run past this limit.
const PUSH_PRE_APPEND_BUDGET: std::time::Duration = std::time::Duration::from_secs(20);

/// One push request's preparation, retained while its transport yields for I/O.
/// A new request starts from the durable cursor, never from this cache.
pub struct PushWorkspaceProgress {
    work_references: Option<Vec<WorkReferenceMapping>>,
    seed_claims: Option<(Vec<crate::SeedClaim>, bool)>,
    reference_probe: Option<Vec<WorkReferenceMapping>>,
    registered_references: BTreeSet<String>,
    pub(crate) started: std::time::Instant,
    /// Preparation and uploads leave the rest to the next push from then on.
    prepare_until: std::time::Instant,
    acknowledged: usize,
    confirmed_identity: Option<crate::SyncIdentity>,
    pub(crate) relay_content: crate::large_file_upload::RelayContent,
    pub(crate) large_files: Option<crate::large_file_upload::LargeFilePass>,
    page: Option<PreparedPushPage>,
    batch_size: usize,
    /// Refusals in answers already read, which no later run reads again.
    refusals: Vec<crate::ReplicationRefusal>,
    file_versions_selected: bool,
    writer_cache_reset_required: bool,
}

/// The identity that may write to the relay as this workspace.
pub(crate) fn push_identity(
    store: &EngineStore,
    workspace_id: &str,
) -> Result<crate::SyncIdentity, RelayError> {
    if store.is_passive() {
        return Err(local(SyncError::InvalidInput {
            reason: "passive store cannot write to the relay",
        }));
    }
    let identity = read_sync_identity(store, workspace_id)
        .map_err(local)?
        .ok_or(RelayError::IdentityRequired)?;
    let claim_state: Option<String> = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT claim_state FROM sync_identity WHERE workspace_id=?1",
                [workspace_id],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)
        })
        .map_err(local)?;
    let Some(state) = claim_state else {
        return Ok(identity);
    };
    if state == "pending" {
        return Err(RelayError::IdentityRequired);
    }
    let (_, refusal) = CLAIM_REFUSALS
        .iter()
        .find(|(code, _)| *code == state)
        .ok_or(RelayError::InvalidResponse)?;
    Err(RelayError::ClaimRefused(Box::new(refusal.clone())))
}

impl PushWorkspaceProgress {
    /// Begin a new call in an unfinished scan. Keep refusals and retry
    /// counts, never proof of upload, a list of files to send or a cursor.
    /// The first read checks the identity again and forgets an older feed.
    pub fn take_file_scan(&mut self, previous: &mut Self) {
        self.confirmed_identity = previous.confirmed_identity.take();
        self.relay_content.parts_unsupported =
            std::mem::take(&mut previous.relay_content.parts_unsupported);
        self.relay_content.refused = std::mem::take(&mut previous.relay_content.refused);
        self.relay_content.rounds = std::mem::take(&mut previous.relay_content.rounds);
    }

    /// Forget what another identity's relay has.
    pub(crate) fn is_for(&mut self, identity: &crate::SyncIdentity) {
        let is_same = self.confirmed_identity.as_ref().is_some_and(|confirmed| {
            confirmed.workspace_id == identity.workspace_id
                && confirmed.replication_epoch == identity.replication_epoch
                && confirmed.stream_identity == identity.stream_identity
        });
        if !is_same {
            self.relay_content = Default::default();
            self.large_files = None;
            self.confirmed_identity = Some(identity.clone());
        }
    }

    /// Record validated successful responses from this push's transport only.
    pub fn confirm_blob_presence(
        &mut self,
        workspace: &str,
        epoch: &str,
        stream: &str,
        sha256s: impl IntoIterator<Item = String>,
    ) -> bool {
        if !self.confirmed_identity.as_ref().is_some_and(|identity| {
            identity.workspace_id == workspace
                && identity.replication_epoch == epoch
                && identity.stream_identity == stream
        }) {
            return false;
        }
        self.relay_content.blobs.extend(sha256s);
        true
    }

    /// The same, for content that this push's transport uploaded.
    pub fn confirm_blob_upload(
        &mut self,
        workspace: &str,
        epoch: &str,
        stream: &str,
        sha256: String,
    ) -> bool {
        let confirmed = self.confirm_blob_presence(workspace, epoch, stream, [sha256]);
        self.relay_content.has_sent |= confirmed;
        confirmed
    }

    /// Ends preparation now: the push appends the changes whose files are
    /// there, if any, and asks for no more than the first missing file.
    pub fn end_preparation(&mut self) {
        self.prepare_until = std::time::Instant::now();
    }

    /// Sticky across I/O continuations, including failed enrollment work.
    pub fn writer_cache_reset_required(&self) -> bool {
        self.writer_cache_reset_required
    }
}

impl Default for PushWorkspaceProgress {
    fn default() -> Self {
        Self {
            work_references: None,
            seed_claims: None,
            reference_probe: None,
            registered_references: BTreeSet::new(),
            started: std::time::Instant::now(),
            prepare_until: std::time::Instant::now() + PUSH_PRE_APPEND_BUDGET,
            acknowledged: 0,
            confirmed_identity: None,
            relay_content: Default::default(),
            large_files: None,
            page: None,
            batch_size: crate::MAX_PUSH_OPS_PER_BATCH,
            refusals: Vec::new(),
            file_versions_selected: false,
            writer_cache_reset_required: false,
        }
    }
}

fn select_file_versions(
    selection: &mut bool,
    store: &mut EngineStore,
    workspace_id: &str,
    faults: &dyn FaultInjector,
) -> Result<(), RelayError> {
    if *selection {
        return Ok(());
    }
    match store
        .write_with(faults, |tx| {
            if !crate::ydoc_origination::can_originate_local_bases_in_tx(tx, workspace_id)? {
                return Ok::<_, SyncError>(false);
            }
            crate::enrolment::backfill_file_versions_in_tx(tx, workspace_id)?;
            Ok(true)
        })
        .map_err(local)?
    {
        TxnOutcome::Committed(selected) => {
            *selection = selected;
            Ok(())
        }
        TxnOutcome::Crashed { .. } => Err(local(SyncError::FaultCrash)),
    }
}

/// The ops of one append, so its answer finds the request that asked for it.
struct PreparedPushPage {
    identity: crate::SyncIdentity,
    origin_id: String,
    cursor: i64,
    revision: u64,
    ops: Vec<ReplicationEnvelope>,
    prefix: crate::OwnerPublicationPrefix,
    blob_refs: BTreeMap<String, BTreeSet<BlobKind>>,
    missing: BTreeSet<String>,
    inventory: VecDeque<Vec<String>>,
    uploaded_ops: usize,
    /// How many of the ops go, once their blobs are there.
    sending: Option<usize>,
    /// The append itself went, not only what it needs first.
    appending: bool,
}

fn base_repair_collab_error(error: dohc_engine_collab::CollabError) -> SyncError {
    match error {
        dohc_engine_collab::CollabError::Storage(storage) => SyncError::Storage(storage),
        hard => SyncError::Storage(StorageError::corrupt_public(hard)),
    }
}

struct PendingBaseRelayRepair {
    key: dohc_engine_collab::DocKey,
    /// The active lineage, whose position this learns.
    lineage_claim_id: String,
    /// The base that orders it: its own, or the one its answer was given over.
    base_claim_id: String,
    origin_id: String,
    origin_seq: i64,
    op_kind: String,
    payload: serde_json::Value,
    recorded_at_ms: i64,
}

type BaseRelayRepairKey = (String, String, String);
type BaseRelayRepairCandidate = (PendingBaseRelayRepair, Option<i64>, bool);

/// The `(origin, seq)` coordinates of one document's base candidates.
fn candidate_coordinates(candidates: &[BaseRelayRepairCandidate]) -> Vec<(String, i64)> {
    candidates
        .iter()
        .map(|(repair, ..)| (repair.origin_id.clone(), repair.origin_seq))
        .collect()
}

/// The empty push ran after every fetch and found this base unsent, so the
/// relay can order it only after any base the pull holds. Only such a base's
/// claim records the absence.
fn proved_unadmitted(
    candidates: &[BaseRelayRepairCandidate],
    own_relay_bound: i64,
) -> Option<crate::ydoc_apply::UnadmittedBase> {
    let waiting = candidates.iter().any(|(_, _, unresolved)| *unresolved);
    let proved_unsent = candidates.iter().all(|(repair, relay_seq, unresolved)| {
        relay_seq.is_none() && (!unresolved || repair.origin_seq > own_relay_bound)
    });
    (waiting && proved_unsent).then(|| crate::ydoc_apply::UnadmittedBase {
        lineage_claim_id: candidates[0].0.lineage_claim_id.clone(),
        candidates: candidate_coordinates(candidates),
    })
}

pub const MAX_BASE_REPAIR_LOOKUPS: usize = 256;

#[derive(Default)]
struct BaseRelayRepairChunk {
    repairs: Vec<PendingBaseRelayRepair>,
    deferred: Vec<PendingDeferredRelayRepair>,
}

impl BaseRelayRepairChunk {
    fn len(&self) -> usize {
        self.repairs.len() + self.deferred.len()
    }
}

struct PendingDeferredRelayRepair {
    object_id: String,
    origin_id: String,
    origin_seq: i64,
    op_kind: String,
    payload: serde_json::Value,
    recorded_at_ms: i64,
}

impl<T: RelayTransport> RelaySyncClient<T> {
    pub fn new(transport: T) -> Self {
        Self::resuming(transport, PullContinuation::default())
    }

    /// A client for one run of a request, resuming the pull pass
    /// `continuation` kept from that request's earlier run.
    pub fn resuming(transport: T, continuation: PullContinuation) -> Self {
        Self {
            transport,
            pending_preparation: std::sync::Mutex::new(None),
            automation_claims: std::sync::Mutex::new(Vec::new()),
            continuation,
        }
    }

    pub fn take_pending_preparation(
        &self,
    ) -> Option<dohc_engine_collab::markdown_write_safety::PendingPreparation> {
        self.pending_preparation
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
    }

    fn local(&self, error: SyncError) -> RelayError {
        use dohc_engine_collab::markdown_write_safety::PendingPreparation;
        let pending = match &error {
            SyncError::MarkdownReaderPending(pending) => {
                Some(PendingPreparation::Reader(pending.clone()))
            }
            SyncError::MarkdownWitnessCheckPending { key, path, pending } => {
                Some(PendingPreparation::Witness {
                    key: key.clone(),
                    path: path.clone(),
                    pending: pending.clone(),
                })
            }
            _ => None,
        };
        if let Some(pending) = pending {
            *self
                .pending_preparation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(pending);
        }
        local(error)
    }

    /// The Group automation claims this client's applies committed since the
    /// last call, whether or not the pass that applied them finished.
    pub fn take_automation_claims(&self) -> Vec<dohc_engine_domain::AutomationClaim> {
        std::mem::take(
            &mut *self
                .automation_claims
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        )
    }

    fn keep_automation_claims(&self, claims: Vec<dohc_engine_domain::AutomationClaim>) {
        self.automation_claims
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .extend(claims);
    }

    pub fn transport(&self) -> &T {
        &self.transport
    }

    /// A hosted replica writes to the scoped feed's log; any other to the workspace log.
    fn push_log(&self, hosted: bool, req: PushRequest) -> Result<PushResponse, RelayError> {
        if hosted {
            self.transport.push_hosted(req)
        } else {
            self.transport.push(req)
        }
    }

    pub(crate) fn repair_pending_ydoc_base_orders(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        identity: &crate::journal::SyncIdentity,
        faults: &dyn FaultInjector,
        page: &[ReplicationEnvelope],
    ) -> Result<crate::ydoc_apply::UnadmittedBases, RelayError> {
        self.repair_base_orders(
            store,
            workspace_id,
            identity,
            faults,
            page,
            BaseRepairPhase::Immediate,
        )
    }

    /// The fetch phase keeps its answers in the phase and returns no bases.
    #[allow(clippy::too_many_arguments)]
    fn repair_base_orders(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        identity: &crate::journal::SyncIdentity,
        faults: &dyn FaultInjector,
        page: &[ReplicationEnvelope],
        mut phase: BaseRepairPhase<'_>,
    ) -> Result<crate::ydoc_apply::UnadmittedBases, RelayError> {
        let passive = store.is_passive();
        let local_pushed_seq =
            read_pushed_seq(store, workspace_id, &identity.origin_id).map_err(local)?;
        let rows = store
            .read_with(|conn| {
                let mut statement = conn
                    .prepare(
                        // An answer keeps the coordinate of the base it was given
                        // over, so its lineage is ordered by that base. The row
                        // there names the base's own claim.
                        "WITH waiting AS (
                             SELECT docs.workspace_id,docs.version_id,docs.object_id,
                                    docs.lineage_claim_id,docs.base_origin_id,docs.base_origin_seq,
                                    CASE WHEN docs.lineage_parent_claim_id IS NOT NULL THEN
                                      (SELECT json_extract(base.payload_json,'$.lineageClaimId')
                                         FROM replication_log AS base
                                        WHERE base.workspace_id=docs.workspace_id
                                          AND base.origin_id=docs.base_origin_id
                                          AND base.origin_seq=docs.base_origin_seq
                                          AND base.op_kind='ydoc.update')
                                    ELSE docs.lineage_claim_id END AS base_claim_id
                               FROM ydoc_docs AS docs
                              WHERE docs.workspace_id=?1
                                AND docs.lineage_claim_status='exact'
                                AND docs.base_relay_seq IS NULL
                                AND docs.base_relay_confirmed_absent=0
                                AND docs.lineage_claim_id IS NOT NULL
                         ), coordinates AS (
                             SELECT docs.*,candidate.origin_id,candidate.origin_seq
                               FROM waiting AS docs
                               JOIN ydoc_base_relay_candidates AS candidate
                                 ON candidate.workspace_id=docs.workspace_id
                                AND candidate.version_id=docs.version_id
                                AND candidate.object_id=docs.object_id
                                AND candidate.lineage_claim_id=docs.base_claim_id
                             UNION
                             SELECT docs.*,docs.base_origin_id,docs.base_origin_seq
                               FROM waiting AS docs
                              WHERE docs.base_origin_id IS NOT NULL
                                AND docs.base_origin_seq IS NOT NULL
                         )
                         SELECT coordinate.version_id,coordinate.object_id,
                                coordinate.lineage_claim_id,coordinate.base_claim_id,
                                coordinate.origin_id,
                                coordinate.origin_seq,log.op_kind,log.payload_json,
                                log.recorded_at_ms
                           FROM coordinates AS coordinate
                           JOIN replication_log AS log
                             ON log.workspace_id=coordinate.workspace_id
                            AND log.origin_id=coordinate.origin_id
                            AND log.origin_seq=coordinate.origin_seq
                            AND log.apply_disposition='applied'
                          ORDER BY coordinate.version_id,coordinate.object_id,
                                   coordinate.origin_id,coordinate.origin_seq",
                    )
                    .map_err(SyncError::corrupt)?;
                let rows = statement
                    .query_map([workspace_id], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, Option<String>>(3)?,
                            row.get::<_, String>(4)?,
                            row.get::<_, i64>(5)?,
                            row.get::<_, String>(6)?,
                            row.get::<_, String>(7)?,
                            row.get::<_, i64>(8)?,
                        ))
                    })
                    .map_err(SyncError::corrupt)?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(SyncError::corrupt)
            })
            .map_err(local)?;

        let mut repairs = Vec::with_capacity(rows.len());
        for (
            version_id,
            object_id,
            lineage_claim_id,
            base_claim_id,
            origin_id,
            origin_seq,
            op_kind,
            payload_json,
            recorded_at_ms,
        ) in rows
        {
            let Some(base_claim_id) = base_claim_id else {
                continue;
            };
            let key =
                dohc_engine_collab::DocKey::new(workspace_id.to_owned(), version_id, object_id)
                    .map_err(|error| local(SyncError::corrupt(error)))?;
            let payload = serde_json::from_str(&payload_json)
                .map_err(|error| local(SyncError::corrupt(error)))?;
            if op_kind != "ydoc.update"
                || !crate::ydoc_apply::is_exact_repairable_ydoc_base_claim(
                    &payload,
                    &key,
                    &base_claim_id,
                )
            {
                continue;
            }
            repairs.push(PendingBaseRelayRepair {
                key,
                lineage_claim_id,
                base_claim_id,
                origin_id,
                origin_seq,
                op_kind,
                payload,
                recorded_at_ms,
            });
        }

        let deferred = store
            .read_with(|conn| {
                let mut statement = conn
                    .prepare(
                        "SELECT deferred.origin_id,deferred.origin_seq,log.op_kind,
                                log.payload_json,log.recorded_at_ms,deferred.object_id
                           FROM ydoc_deferred_updates AS deferred
                           JOIN replication_log AS log
                             ON log.workspace_id=deferred.workspace_id
                            AND log.origin_id=deferred.origin_id
                            AND log.origin_seq=deferred.origin_seq
                          WHERE deferred.workspace_id=?1
                            AND deferred.relay_seq IS NULL
                            AND log.op_kind='ydoc.update'
                          ORDER BY deferred.origin_id,deferred.origin_seq",
                    )
                    .map_err(SyncError::corrupt)?;
                let rows = statement
                    .query_map([workspace_id], |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                            row.get::<_, i64>(4)?,
                            row.get::<_, String>(5)?,
                        ))
                    })
                    .map_err(SyncError::corrupt)?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(SyncError::corrupt)
            })
            .map_err(local)?;
        if repairs.is_empty() && deferred.is_empty() {
            return Ok(Default::default());
        }
        let mut line_pushed = BTreeMap::new();
        for origin_id in repairs
            .iter()
            .map(|repair| &repair.origin_id)
            .chain(deferred.iter().map(|(origin_id, ..)| origin_id))
        {
            if origin_id != &identity.origin_id
                && crate::hosted::is_own_line(&identity.origin_id, origin_id)
                && !line_pushed.contains_key(origin_id)
            {
                let pushed = read_pushed_seq(store, workspace_id, origin_id).map_err(local)?;
                line_pushed.insert(origin_id.clone(), pushed);
            }
        }
        let line_unpushed = |origin_id: &str, origin_seq: i64| {
            line_pushed
                .get(origin_id)
                .is_some_and(|pushed| *pushed < origin_seq)
        };
        let needs_confirmation = repairs.iter().any(|repair| {
            repair.origin_id == identity.origin_id && repair.origin_seq > local_pushed_seq
        }) || deferred.iter().any(|(origin_id, origin_seq, ..)| {
            origin_id == &identity.origin_id && *origin_seq > local_pushed_seq
        });
        let relay_origin_max = if matches!(&phase, BaseRepairPhase::Apply(_)) {
            local_pushed_seq
        } else if needs_confirmation && !passive {
            let hosted = store
                .read_with(|conn| crate::hosted::is_hosted(conn, workspace_id))
                .map_err(local)?;
            // Empty pushes ignore the cursor; keep the request stable across deferred-I/O replay.
            let probe = self.push_log(
                hosted,
                push_probe_request(workspace_id, identity, &identity.origin_id, -1),
            )?;
            validate_probe_response(&probe)?;
            probe.current_max_origin_seq
        } else {
            local_pushed_seq
        };
        // A same-device push during reruns can make this maximum stale, as between main's lookup and push.
        // Today's callers push before pulling.
        let own_relay_bound = local_pushed_seq.max(relay_origin_max);
        let mut page_coordinates = BTreeMap::new();
        for op in page {
            // Validated pages are in relay order; repeated coordinates keep their minimum.
            page_coordinates
                .entry((op.origin_id.as_str(), op.origin_seq))
                .or_insert(op);
        }
        let deferred = deferred
            .into_iter()
            .map(
                |(origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, object_id)| {
                    Ok(PendingDeferredRelayRepair {
                        object_id,
                        origin_id,
                        origin_seq,
                        op_kind,
                        payload: serde_json::from_str(&payload_json)
                            .map_err(|error| local(SyncError::corrupt(error)))?,
                        recorded_at_ms,
                    })
                },
            )
            .collect::<Result<Vec<_>, RelayError>>()?;
        let mut groups: BTreeMap<BaseRelayRepairKey, Vec<PendingBaseRelayRepair>> = BTreeMap::new();
        for repair in repairs {
            groups
                .entry((
                    repair.key.version_id.clone(),
                    repair.key.object_id.clone(),
                    repair.lineage_claim_id.clone(),
                ))
                .or_default()
                .push(repair);
        }
        if let BaseRepairPhase::Apply(answers) = &phase {
            let decisions = answers.by_signature();
            let touched = pull_objects(page);
            let mut missing = false;
            let mut unadmitted = crate::ydoc_apply::UnadmittedBases::new();
            for group in groups.values() {
                let signature = base_repair_signature(local_pushed_seq, group.iter());
                if let Some(decision) = decisions.get(signature.as_str()) {
                    decision.apply(store, workspace_id, faults)?;
                    // The proof holds only while the base is as the fetch saw it.
                    if let Some(base) = answers.unadmitted.get(&signature) {
                        unadmitted.insert(group[0].key.clone(), base.clone());
                    }
                } else if touched.contains(&group[0].key.object_id) {
                    missing = true;
                }
            }
            for repair in &deferred {
                let signature = deferred_repair_signature(local_pushed_seq, repair);
                if let Some(decision) = decisions.get(signature.as_str()) {
                    decision.apply(store, workspace_id, faults)?;
                } else if touched.contains(&repair.object_id) {
                    missing = true;
                }
            }
            return if missing {
                Err(RelayError::RepairPending)
            } else {
                Ok(unadmitted)
            };
        }
        let touched = pull_objects(page);
        let mut groups: Vec<_> = groups.into_values().collect();
        groups.sort_by_key(|group| !touched.contains(&group[0].key.object_id));
        let mut deferred = deferred;
        deferred.sort_by_key(|repair| !touched.contains(&repair.object_id));
        let mut chunks = Vec::new();
        let mut chunk = BaseRelayRepairChunk::default();
        let mut append_deferred =
            |chunk: &mut BaseRelayRepairChunk, chunks: &mut Vec<BaseRelayRepairChunk>| {
                for repair in deferred.drain(..) {
                    if chunk.len() >= MAX_BASE_REPAIR_LOOKUPS {
                        chunks.push(std::mem::take(chunk));
                    }
                    chunk.deferred.push(repair);
                }
            };
        // Finish page dependencies before unrelated repair work.
        for group in groups {
            if !touched.contains(&group[0].key.object_id) {
                append_deferred(&mut chunk, &mut chunks);
            }
            if chunk.len() > 0 && chunk.len() + group.len() > MAX_BASE_REPAIR_LOOKUPS {
                chunks.push(std::mem::take(&mut chunk));
            }
            chunk.repairs.extend(group);
            if chunk.len() >= MAX_BASE_REPAIR_LOOKUPS {
                chunks.push(std::mem::take(&mut chunk));
            }
        }
        append_deferred(&mut chunk, &mut chunks);
        if chunk.len() > 0 {
            chunks.push(chunk);
        }

        let mut unadmitted = crate::ydoc_apply::UnadmittedBases::new();
        for BaseRelayRepairChunk {
            mut repairs,
            mut deferred,
        } in chunks
        {
            if let BaseRepairPhase::Fetch(answers) = &phase {
                let mut available = answers.room();
                if available == 0 {
                    break;
                }
                let mut selected = BTreeSet::new();
                repairs.retain(|repair| {
                    let key = (
                        repair.key.version_id.clone(),
                        repair.key.object_id.clone(),
                        repair.lineage_claim_id.clone(),
                    );
                    if selected.contains(&key) {
                        return true;
                    }
                    if available == 0 {
                        return false;
                    }
                    selected.insert(key);
                    available -= 1;
                    true
                });
                deferred.truncate(available);
            }
            let mut coordinates = BTreeSet::new();
            coordinates.extend(
                repairs
                    .iter()
                    .map(|repair| (repair.origin_id.clone(), repair.origin_seq)),
            );
            coordinates.extend(
                deferred
                    .iter()
                    .map(|repair| (repair.origin_id.clone(), repair.origin_seq)),
            );
            let requests = coordinates
                .into_iter()
                .filter(|(origin, seq)| {
                    !(page_coordinates.contains_key(&(origin.as_str(), *seq))
                        || !passive && origin == &identity.origin_id && *seq > own_relay_bound)
                })
                .map(|(origin_id, origin_seq)| LogCoordinateRequest {
                    workspace_id: workspace_id.to_owned(),
                    replication_epoch: identity.replication_epoch.clone(),
                    stream_identity: identity.stream_identity.clone(),
                    origin_id,
                    origin_seq,
                })
                .collect::<Vec<_>>();
            let mut responses = BTreeMap::new();
            // Validate a complete base group before retaining its one decision.
            for requests in requests.chunks(MAX_BASE_REPAIR_LOOKUPS) {
                let answers = self.transport.lookup_log_coordinates(requests.to_vec())?;
                if answers.len() != requests.len() {
                    return Err(RelayError::InvalidResponse);
                }
                for (request, answer) in requests.iter().zip(answers) {
                    responses.insert((request.origin_id.clone(), request.origin_seq), answer);
                }
            }
            let lookup = |origin_id: &str, origin_seq: i64| {
                if let Some(op) = page_coordinates.get(&(origin_id, origin_seq)) {
                    Ok(LogCoordinateResponse::Present((*op).clone()))
                } else if !passive
                    && origin_id == identity.origin_id
                    && origin_seq > own_relay_bound
                {
                    Ok(LogCoordinateResponse::Absent)
                } else {
                    responses
                        .get(&(origin_id.to_owned(), origin_seq))
                        .cloned()
                        .ok_or(RelayError::InvalidResponse)
                }
            };
            let mut deferred_repairs = Vec::new();
            let mut prepared_deferred = Vec::new();
            for repair in deferred {
                let response = lookup(&repair.origin_id, repair.origin_seq)?;
                let relay_seq = match response {
                    LogCoordinateResponse::Present(op)
                    | LogCoordinateResponse::PresentBelowEpochFloor(op) => {
                        if op.validate().is_err()
                            || op.workspace_id != workspace_id
                            || op.origin_id != repair.origin_id
                            || op.origin_seq != repair.origin_seq
                            || op.op_kind != repair.op_kind
                            || op.payload != repair.payload
                            || op.recorded_at_ms != repair.recorded_at_ms
                        {
                            return Err(RelayError::InvalidResponse);
                        }
                        Some(op.relay_seq.ok_or(RelayError::InvalidResponse)?)
                    }
                    LogCoordinateResponse::Absent
                        if !passive
                            && (repair.origin_id == identity.origin_id
                                && local_pushed_seq < repair.origin_seq
                                || line_unpushed(&repair.origin_id, repair.origin_seq)) =>
                    {
                        None
                    }
                    LogCoordinateResponse::Absent => None,
                };
                if let Some(relay_seq) = relay_seq {
                    if matches!(&phase, BaseRepairPhase::Fetch(_)) {
                        prepared_deferred.push((
                            deferred_repair_signature(local_pushed_seq, &repair),
                            BaseRepairDecision::Deferred {
                                origin_id: repair.origin_id.clone(),
                                origin_seq: repair.origin_seq,
                                relay_seq,
                            },
                        ));
                    }
                    deferred_repairs.push((repair.origin_id, repair.origin_seq, relay_seq));
                } else if matches!(&phase, BaseRepairPhase::Fetch(_))
                    && touched.contains(&repair.object_id)
                {
                    prepared_deferred.push((
                        deferred_repair_signature(local_pushed_seq, &repair),
                        BaseRepairDecision::Unchanged,
                    ));
                }
            }
            let mut grouped: BTreeMap<BaseRelayRepairKey, Vec<BaseRelayRepairCandidate>> =
                BTreeMap::new();
            for repair in repairs {
                let response = lookup(&repair.origin_id, repair.origin_seq)?;
                let (relay_seq, unresolved_local_coordinate) = match response {
                    LogCoordinateResponse::Present(op)
                    | LogCoordinateResponse::PresentBelowEpochFloor(op) => {
                        if op.validate().is_err()
                            || op.workspace_id != workspace_id
                            || op.origin_id != repair.origin_id
                            || op.origin_seq != repair.origin_seq
                            || op.op_kind != repair.op_kind
                            || op.payload != repair.payload
                            || op.recorded_at_ms != repair.recorded_at_ms
                            || !crate::ydoc_apply::is_exact_repairable_ydoc_base_claim(
                                &op.payload,
                                &repair.key,
                                &repair.base_claim_id,
                            )
                        {
                            return Err(RelayError::InvalidResponse);
                        }
                        (
                            Some(op.relay_seq.ok_or(RelayError::InvalidResponse)?),
                            false,
                        )
                    }
                    LogCoordinateResponse::Absent
                        if !passive
                            && (repair.origin_id == identity.origin_id
                                && local_pushed_seq < repair.origin_seq
                                || line_unpushed(&repair.origin_id, repair.origin_seq)) =>
                    {
                        (None, true)
                    }
                    LogCoordinateResponse::Absent => (None, false),
                };
                grouped
                    .entry((
                        repair.key.version_id.clone(),
                        repair.key.object_id.clone(),
                        repair.lineage_claim_id.clone(),
                    ))
                    .or_default()
                    .push((repair, relay_seq, unresolved_local_coordinate));
            }

            if !matches!(&phase, BaseRepairPhase::Fetch(_)) {
                for candidates in grouped.values() {
                    if let Some(base) = proved_unadmitted(candidates, own_relay_bound) {
                        unadmitted.insert(candidates[0].0.key.clone(), base);
                    }
                }
                grouped.retain(|_, candidates| {
                    candidates
                        .iter()
                        .any(|(_, relay_seq, _)| relay_seq.is_some())
                        || !candidates.iter().any(|(_, _, unresolved)| *unresolved)
                });
            }
            if grouped.is_empty() && deferred_repairs.is_empty() && prepared_deferred.is_empty() {
                continue;
            }
            if let BaseRepairPhase::Fetch(answers) = &mut phase {
                for candidates in grouped.values() {
                    let signature = base_repair_signature(
                        local_pushed_seq,
                        candidates.iter().map(|(repair, ..)| repair),
                    );
                    let resolved = candidates
                        .iter()
                        .filter_map(|(repair, seq, _)| seq.map(|seq| (repair, seq)))
                        .min_by_key(|(_, seq)| *seq);
                    let (chosen, relay_seq) = match resolved {
                        Some((repair, seq)) => (repair, Some(seq)),
                        None => (&candidates[0].0, None),
                    };
                    if relay_seq.is_none()
                        && candidates.iter().any(|(_, _, unresolved)| *unresolved)
                    {
                        if touched.contains(&chosen.key.object_id) {
                            answers.keep(signature.clone(), BaseRepairDecision::Unchanged);
                            if let Some(base) = proved_unadmitted(candidates, own_relay_bound) {
                                answers.unadmitted.insert(signature, base);
                            }
                        }
                        continue;
                    }
                    if !answers.keep(
                        signature,
                        BaseRepairDecision::Base {
                            version_id: chosen.key.version_id.clone(),
                            object_id: chosen.key.object_id.clone(),
                            lineage_claim_id: chosen.lineage_claim_id.clone(),
                            origin_id: chosen.origin_id.clone(),
                            origin_seq: chosen.origin_seq,
                            relay_seq,
                            candidates: candidate_coordinates(candidates),
                            recorded_at_ms: chosen.recorded_at_ms,
                        },
                    ) {
                        return Ok(Default::default());
                    }
                }
                for (signature, decision) in prepared_deferred {
                    if !answers.keep(signature, decision) {
                        return Ok(Default::default());
                    }
                }
                continue;
            }
            match store
                .write_with(faults, |tx| {
                    for candidates in grouped.into_values() {
                        let resolved = candidates
                            .iter()
                            .filter_map(|(repair, relay_seq, _)| {
                                relay_seq.map(|relay_seq| (repair, relay_seq))
                            })
                            .min_by_key(|(_, relay_seq)| *relay_seq);
                        let Some((chosen, relay_seq)) = resolved else {
                            let first = &candidates[0].0;
                            crate::ydoc_apply::confirm_base_absent_in_tx(
                                tx,
                                &first.key,
                                &first.lineage_claim_id,
                                &candidate_coordinates(&candidates),
                                first.recorded_at_ms,
                            )?;
                            continue;
                        };
                        dohc_engine_collab::record_base_coordinate_in_tx(
                            tx,
                            dohc_engine_collab::BaseCoordinateRecord {
                                key: &chosen.key,
                                lineage_claim_id: &chosen.lineage_claim_id,
                                origin_id: &chosen.origin_id,
                                origin_seq: chosen.origin_seq,
                                relay_seq: Some(relay_seq),
                                now_ms: chosen.recorded_at_ms,
                            },
                        )
                        .map_err(base_repair_collab_error)?;
                        tx.execute(
                            "DELETE FROM ydoc_base_relay_candidates
                    WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                            params![
                                chosen.key.workspace_id,
                                chosen.key.version_id,
                                chosen.key.object_id
                            ],
                        )
                        .map_err(SyncError::persist)?;
                    }
                    for (origin_id, origin_seq, relay_seq) in deferred_repairs {
                        let changed = tx
                            .execute(
                                "UPDATE ydoc_deferred_updates SET relay_seq=?4
                    WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3 AND relay_seq IS NULL",
                                params![workspace_id, origin_id, origin_seq, relay_seq],
                            )
                            .map_err(SyncError::persist)?;
                        if changed != 1 {
                            return Err(SyncError::CoordinateDiverged);
                        }
                    }
                    Ok(())
                })
                .map_err(local)?
            {
                TxnOutcome::Committed(()) => {}
                TxnOutcome::Crashed { .. } => return Err(local(SyncError::FaultCrash)),
            }
        }
        Ok(unadmitted)
    }

    pub fn push_workspace(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        faults: &dyn FaultInjector,
        leases: &dyn crate::LeaseProbe,
        now_ms: i64,
        max_read_bytes: usize,
    ) -> Result<SyncPassOutcome, RelayError> {
        self.resume_push_workspace(
            store,
            workspace_id,
            faults,
            leases,
            now_ms,
            max_read_bytes,
            &mut PushWorkspaceProgress::default(),
        )
    }

    /// Resume the same request after a deferred transport completion.
    #[allow(clippy::too_many_arguments)]
    pub fn resume_push_workspace(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        faults: &dyn FaultInjector,
        leases: &dyn crate::LeaseProbe,
        now_ms: i64,
        max_read_bytes: usize,
        progress: &mut PushWorkspaceProgress,
    ) -> Result<SyncPassOutcome, RelayError> {
        let identity = push_identity(store, workspace_id)?;
        progress.is_for(&identity);
        // A hosted replica holds the owner's documents, not its own: it
        // enrolls nothing and only sends what its live sessions journal.
        let hosted = store
            .read_with(|conn| crate::hosted::is_hosted(conn, workspace_id))
            .map_err(local)?;
        let mut sharing_declined = Vec::new();
        if !hosted {
            sharing_declined = crate::live_audit::enrollment::prepare_exports(
                store,
                workspace_id,
                faults,
                leases,
                now_ms,
                &mut progress.writer_cache_reset_required,
            )
            .map_err(local)?;
            select_file_versions(
                &mut progress.file_versions_selected,
                store,
                workspace_id,
                faults,
            )?;
        }
        let mut origins = list_workspace_origins(store, workspace_id).map_err(local)?;
        let mut pushed = 0_usize;
        let mut owner_admission_pending: Vec<crate::OwnerAdmissionPending> = Vec::new();
        let mut resume_needed = false;
        if progress.work_references.is_none() {
            progress.work_references = Some(if hosted {
                Vec::new()
            } else {
                pending_work_references(store, workspace_id).map_err(reference_error)?
            });
        }

        let has_position = store
            .read_with(|conn| has_relay_position(conn, workspace_id))
            .map_err(local)?;
        // The first pushed cursor can backfill and claim local bases. A hosted
        // replica already replicates, so its pushes never backfill.
        progress.writer_cache_reset_required |= !has_position && !hosted;
        let mut enrollment_prepared = has_position || hosted;
        if origins.is_empty() && !enrollment_prepared {
            let response = self.transport.push(push_probe_request(
                workspace_id,
                &identity,
                &identity.origin_id,
                -1,
            ))?;
            validate_probe_response(&response)?;
            if response.current_max_origin_seq != -1 {
                return Err(RelayError::OriginDiverged);
            }
            match write_pushed_seq(
                store,
                workspace_id,
                &identity.origin_id,
                response.current_max_origin_seq,
                faults,
                leases,
                now_ms,
            )
            .map_err(local)?
            {
                TxnOutcome::Committed(declined) => sharing_declined.extend(declined),
                TxnOutcome::Crashed { .. } => {
                    return Ok(SyncPassOutcome::CrashedAfterRemoteCommit);
                }
            }
            sharing_declined.extend(
                crate::live_audit::enrollment::prepare_exports(
                    store,
                    workspace_id,
                    faults,
                    leases,
                    now_ms,
                    &mut progress.writer_cache_reset_required,
                )
                .map_err(local)?,
            );
            enrollment_prepared = true;
            select_file_versions(
                &mut progress.file_versions_selected,
                store,
                workspace_id,
                faults,
            )?;
            // Re-read so the probe's backfill enters the push loop.
            origins = list_workspace_origins(store, workspace_id).map_err(local)?;
        }

        let mut seen_origins: BTreeSet<_> = origins.iter().cloned().collect();
        // Consume an in-flight append before considering newly queued origins.
        if let Some(page) = &progress.page
            && let Some(index) = origins.iter().position(|origin| origin == &page.origin_id)
        {
            origins.swap(0, index);
        }
        let mut origins: VecDeque<_> = origins.into();
        'origins: while let Some(origin_id) = origins.pop_front() {
            let mut local_max =
                local_max_origin_seq(store, workspace_id, &origin_id).map_err(local)?;
            let mut cursor = read_pushed_seq(store, workspace_id, &origin_id).map_err(local)?;
            let mut attempt = 0_u8;

            loop {
                // An append already sent is worth its answer, however late.
                let appending = progress.page.as_ref().is_some_and(|page| {
                    page.identity == identity
                        && page.origin_id == origin_id
                        && page.cursor == cursor
                        && page.appending
                });
                if progress.acknowledged >= MAX_PUSH_OPS_PER_PASS
                    || (progress.acknowledged > 0
                        && !appending
                        && std::time::Instant::now() >= progress.prepare_until)
                {
                    resume_needed |= cursor < local_max || !origins.is_empty();
                    break 'origins;
                }
                let revision = store
                    .read_with(|conn| Ok::<_, SyncError>(conn.total_changes()))
                    .map_err(local)?;
                // An in-flight append can consume its original response after
                // local edits, but never under a different workspace identity.
                let previous = progress.page.as_ref().filter(|page| {
                    page.identity == identity
                        && page.origin_id == origin_id
                        && page.cursor == cursor
                });
                let cached = previous
                    .is_some_and(|page| page.sending.is_some() || page.revision == revision);
                if !cached {
                    // Reprove the original bounded page after every write. New
                    // appends enter the next page, after this one is acknowledged.
                    let limit = previous.map_or(
                        (MAX_PUSH_OPS_PER_PASS - progress.acknowledged).min(progress.batch_size),
                        |page| page.ops.len(),
                    );
                    let mut ops = list_replication_ops_within(
                        store,
                        workspace_id,
                        &origin_id,
                        cursor,
                        limit,
                        MAX_PUSH_BATCH_BYTES,
                    )
                    .map_err(local)?;
                    if ops.is_empty() {
                        break;
                    }
                    match crate::outbound::repair_queued_moment_authors(
                        store,
                        &mut ops,
                        faults,
                        self.transport.publishes_native_settlements(),
                    )
                    .map_err(local)?
                    {
                        TxnOutcome::Committed(()) => {}
                        TxnOutcome::Crashed { .. } => return Err(local(SyncError::FaultCrash)),
                    }
                    let prefix =
                        crate::owner_publication_prefix(store, workspace_id, &ops, max_read_bytes)
                            .map_err(local)?;
                    let revision = store
                        .read_with(|conn| Ok::<_, SyncError>(conn.total_changes()))
                        .map_err(local)?;
                    let blob_refs = collect_blob_refs(&ops[..prefix.allowed_ops])?;
                    let retained =
                        previous.is_some_and(|page| page.ops == ops && page.prefix == prefix);
                    let mut page = PreparedPushPage {
                        identity: identity.clone(),
                        origin_id: origin_id.clone(),
                        cursor,
                        revision,
                        blob_refs,
                        inventory: VecDeque::new(),
                        ops,
                        prefix,
                        missing: BTreeSet::new(),
                        uploaded_ops: 0,
                        sending: None,
                        appending: false,
                    };
                    if retained && let Some(previous) = progress.page.take() {
                        page.missing = previous.missing;
                        page.inventory = previous.inventory;
                        page.uploaded_ops = previous.uploaded_ops;
                    } else {
                        page.inventory = page
                            .blob_refs
                            .keys()
                            .filter(|sha| !progress.relay_content.blobs.contains(*sha))
                            .cloned()
                            .collect::<Vec<_>>()
                            .chunks(crate::MAX_BLOB_HAVE_BATCH)
                            .map(<[String]>::to_vec)
                            .collect();
                    }
                    progress.page = Some(page);
                }
                let page = progress.page.as_mut().ok_or(RelayError::InvalidResponse)?;
                let count = match page.sending {
                    Some(count) => count,
                    None => self
                        .upload_push_prefix(
                            store,
                            workspace_id,
                            &identity,
                            page,
                            progress.prepare_until,
                            &mut progress.relay_content,
                        )?
                        .min(progress.batch_size),
                };
                page.sending = Some(count);
                // Ops left out of this append are listed and proven again after
                // its answer, so what ends the prefix counts only once every
                // op before it goes.
                let ends_prefix = count == page.prefix.allowed_ops;
                let budget_exhausted = ends_prefix && page.prefix.budget_exhausted;
                let pending = page.prefix.pending.clone().filter(|_| ends_prefix);
                if count == 0 {
                    owner_admission_pending.extend(pending);
                    resume_needed |= page.prefix.allowed_ops > 0;
                    break;
                }
                if let Some(chunk) = progress.reference_probe.clone() {
                    register_reference_probe(
                        &self.transport,
                        workspace_id,
                        &identity,
                        &chunk,
                        &mut progress.registered_references,
                    )?;
                    progress.reference_probe = None;
                }
                let mut references = if hosted {
                    Vec::new()
                } else {
                    references_for_batch(
                        store,
                        workspace_id,
                        &page.ops[..count],
                        progress.work_references.as_deref().unwrap_or_default(),
                        &progress.registered_references,
                    )?
                };
                if references.len() > dohc_engine_domain::work_references::WORK_REFERENCE_BATCH {
                    if count > 1 {
                        progress.batch_size = count / 2;
                        page.sending = None;
                        continue;
                    }
                    // A large message's targets precede it in the log. Register them in
                    // bounded probes before admitting that one message.
                    for chunk in
                        references.chunks(dohc_engine_domain::work_references::WORK_REFERENCE_BATCH)
                    {
                        progress.reference_probe = Some(chunk.to_vec());
                        register_reference_probe(
                            &self.transport,
                            workspace_id,
                            &identity,
                            chunk,
                            &mut progress.registered_references,
                        )?;
                        progress.reference_probe = None;
                    }
                    references.clear();
                }
                page.appending = true;
                let batch = &page.ops[..count];
                let answer = self.push_log(
                    hosted,
                    PushRequest {
                        pending_large_files: false,
                        work_references: references.clone(),
                        workspace_id: workspace_id.to_owned(),
                        replication_epoch: identity.replication_epoch.clone(),
                        stream_identity: identity.stream_identity.clone(),
                        origin_id: origin_id.clone(),
                        after_seq: cursor,
                        ops: batch.to_vec(),
                    },
                );
                if answer == Err(RelayError::Conflict) && attempt == 0 {
                    let probe = self.push_log(
                        hosted,
                        push_probe_request(workspace_id, &identity, &origin_id, cursor),
                    )?;
                    validate_probe_response(&probe)?;
                    if probe.current_max_origin_seq > local_max
                        || probe.current_max_origin_seq >= cursor
                    {
                        return Err(RelayError::OriginDiverged);
                    }
                    match rewind_pushed_seq(
                        store,
                        workspace_id,
                        &origin_id,
                        probe.current_max_origin_seq,
                        faults,
                    )
                    .map_err(local)?
                    {
                        TxnOutcome::Committed(()) => {}
                        TxnOutcome::Crashed { .. } => {
                            return Ok(SyncPassOutcome::CrashedAfterRemoteCommit);
                        }
                    }
                    cursor = probe.current_max_origin_seq;
                    progress.page = None;
                    attempt = attempt.saturating_add(1);
                    continue;
                }
                let response = match answer {
                    Ok(response) => response,
                    // A server or proxy may take less at once than dohc's
                    // relay. The smaller append is a new one, so past the time
                    // to start one it waits for the next push, unless this
                    // push has got nothing through yet.
                    Err(RelayError::SettlementProofBudget | RelayError::PayloadTooLarge)
                        if count > 1 =>
                    {
                        progress.batch_size = count / 2;
                        page.sending = None;
                        page.appending = false;
                        continue;
                    }
                    Err(error) => return Err(error),
                };
                validate_push_response(&response, batch, local_max, hosted)?;
                confirm_reference_registration(
                    &references,
                    &mut progress.registered_references,
                    &response,
                )?;
                if response.current_max_origin_seq > local_max {
                    return Err(RelayError::OriginDiverged);
                }
                if crashes(faults, FaultPoint::SyncAfterPushBeforeCursorPersist) {
                    return Ok(SyncPassOutcome::CrashedAfterRemoteCommit);
                }
                // The relay answers refusals only for the rows a push
                // carries. Its maximum can pass this batch after an answer
                // that never arrived, so resend the rows after it.
                let answered = batch
                    .last()
                    .map(|op| op.origin_seq)
                    .ok_or(RelayError::InvalidResponse)?;
                match crate::cursor::write_pushed_seq_with_refusals(
                    store,
                    workspace_id,
                    &origin_id,
                    answered,
                    &response.settlement_refusals,
                    &response.hosted_refusals,
                    batch,
                    faults,
                    leases,
                    now_ms,
                )
                .map_err(local)?
                {
                    TxnOutcome::Committed(declined) => sharing_declined.extend(declined),
                    TxnOutcome::Crashed { .. } => {
                        return Ok(SyncPassOutcome::CrashedAfterRemoteCommit);
                    }
                }
                progress
                    .refusals
                    .extend(response.settlement_refusals.iter().map(|refusal| {
                        crate::ReplicationRefusal {
                            workspace_id: workspace_id.to_owned(),
                            origin_id: refusal.origin_id.clone(),
                            origin_seq: refusal.origin_seq,
                            op_kind: "moment.append".into(),
                            reason: crate::RefusalReason::InvalidInput {
                                reason: crate::settlement_publication::REFUSAL_MESSAGE.to_owned(),
                            },
                        }
                    }));
                progress.refusals.extend(
                    response
                        .hosted_refusals
                        .iter()
                        .map(|refusal| crate::hosted::push_refusal(workspace_id, refusal)),
                );
                if !enrollment_prepared {
                    sharing_declined.extend(
                        crate::live_audit::enrollment::prepare_exports(
                            store,
                            workspace_id,
                            faults,
                            leases,
                            now_ms,
                            &mut progress.writer_cache_reset_required,
                        )
                        .map_err(local)?,
                    );
                    enrollment_prepared = true;
                    select_file_versions(
                        &mut progress.file_versions_selected,
                        store,
                        workspace_id,
                        faults,
                    )?;
                    for added in list_workspace_origins(store, workspace_id).map_err(local)? {
                        if seen_origins.insert(added.clone()) {
                            origins.push_back(added);
                        }
                    }
                }
                local_max = local_max_origin_seq(store, workspace_id, &origin_id).map_err(local)?;
                pushed = pushed
                    .checked_add(response.inserted)
                    .ok_or(RelayError::InvalidResponse)?;
                cursor = answered;
                progress.acknowledged += count;
                progress.page = None;
                resume_needed |= budget_exhausted;
                if budget_exhausted || pending.is_some() {
                    owner_admission_pending.extend(pending);
                    break;
                }
            }
        }
        resume_needed |= !hosted
            && owner_admission_pending
                .iter()
                .any(|pending| pending.history_held.is_some());

        if let Some(references) = &progress.work_references
            && !references.is_empty()
        {
            let mut request = push_probe_request(workspace_id, &identity, &identity.origin_id, -1);
            request.work_references = references
                .iter()
                .filter(|mapping| !progress.registered_references.contains(&mapping.reference))
                .cloned()
                .collect();
            if !request.work_references.is_empty() {
                let response = self.transport.push(request.clone())?;
                validate_probe_response(&response)?;
                confirm_reference_registration(
                    &request.work_references,
                    &mut progress.registered_references,
                    &response,
                )?;
            }
            let registered: Vec<_> = progress.registered_references.iter().cloned().collect();
            for batch in
                registered.chunks(dohc_engine_domain::work_references::WORK_REFERENCE_BATCH)
            {
                acknowledge_work_references(store, workspace_id, batch).map_err(reference_error)?;
            }
            let unregistered: Vec<_> = references
                .iter()
                .filter(|mapping| !progress.registered_references.contains(&mapping.reference))
                .map(|mapping| mapping.reference.clone())
                .collect();
            defer_work_reference_registrations(store, workspace_id, &unregistered)
                .map_err(reference_error)?;
            resume_needed |= !registered.is_empty()
                && !pending_work_references(store, workspace_id)
                    .map_err(reference_error)?
                    .is_empty();
        }
        if !hosted {
            self.send_seed_claims(store, workspace_id, now_ms, progress)?;
        }
        // Report every decline that stands, not only the ones this push
        // found, so a decline cleared since the last pull leaves at once.
        if !hosted {
            let current = store
                .read_with(|conn| {
                    let tx = conn.unchecked_transaction().map_err(SyncError::corrupt)?;
                    crate::ydoc_origination::current_sharing_declines_in_tx(&tx, workspace_id)
                })
                .map_err(local)?;
            for declined in current {
                push_sharing_declined_once(&mut sharing_declined, declined);
            }
        }
        Ok(SyncPassOutcome::Complete {
            owner_admission_pending,
            pushed,
            fetched: 0,
            has_more: resume_needed
                || store
                    .read_with(|conn| {
                        crate::live_audit::enrollment::pending_in_tx(conn, workspace_id)
                    })
                    .map_err(local)?,
            holds_work: false,
            applied: 0,
            refused: progress.refusals.len(),
            skipped: 0,
            conflicts_opened: 0,
            pending_cursor: None,
            changed_paths: Vec::new(),
            refusals: std::mem::take(&mut progress.refusals),
            record_facts: Vec::new(),
            sharing_declined,
        })
    }

    /// Sends the seeds of bases this device originated before bases named
    /// them, a page at a time while the push has time left, and marks each
    /// claim the relay answered. A relay that refuses the request leaves the
    /// rest for the next push.
    fn send_seed_claims(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        now_ms: i64,
        progress: &mut PushWorkspaceProgress,
    ) -> Result<(), RelayError> {
        loop {
            let (claims, full) = match &progress.seed_claims {
                Some(page) => page.clone(),
                None if std::time::Instant::now() >= progress.prepare_until => return Ok(()),
                None => {
                    let TxnOutcome::Committed(page) = store
                        .write_with(&dohc_engine_storage::NoFaults, |tx| {
                            crate::ydoc_origination::pending_seed_claims_in_tx(
                                tx,
                                workspace_id,
                                now_ms,
                            )
                        })
                        .map_err(local)?
                    else {
                        return Err(local(SyncError::FaultCrash));
                    };
                    progress.seed_claims = Some(page.clone());
                    page
                }
            };
            if !claims.is_empty() {
                let answered = match self.transport.claim_ydoc_seeds(crate::SeedClaimRequest {
                    workspace_id: workspace_id.to_owned(),
                    claims: claims.clone(),
                }) {
                    Ok(results) => results.len() == claims.len(),
                    Err(error) if self.transport.request_pending() => return Err(error),
                    Err(_) => false,
                };
                if !answered {
                    return Ok(());
                }
                store
                    .write_with(&dohc_engine_storage::NoFaults, |tx| {
                        claims.iter().try_for_each(|claim| {
                            crate::ydoc_origination::mark_seed_claimed_in_tx(
                                tx,
                                workspace_id,
                                &claim.object_id,
                                &claim.lineage_claim_id,
                                now_ms,
                            )
                        })
                    })
                    .map_err(local)?;
            }
            if !full {
                return Ok(());
            }
            progress.seed_claims = None;
        }
    }

    fn resume_ordinary_pull(
        &self,
        store: &mut EngineStore,
        cache: &mut dohc_engine_collab::WriterDocCache,
        workspace_id: &str,
        faults: &dyn FaultInjector,
        leases: &dyn crate::LeaseProbe,
        now_ms: i64,
    ) -> Result<SyncPassOutcome, RelayError> {
        let (fetch, mut progress) = match self.continuation.take(workspace_id) {
            Some((Fetched::Ordinary(fetch), progress)) => (fetch, progress),
            _ => return Err(RelayError::InvalidResponse),
        };
        progress.unadmitted_bases.extend(
            bases_journaled_after(
                store,
                workspace_id,
                &fetch.identity.origin_id,
                fetch.local_head,
            )
            .map_err(local)?,
        );
        let pass = match self.apply_pulled(
            store,
            cache,
            workspace_id,
            &fetch.identity,
            &fetch.queued,
            &fetch.ordered,
            &mut progress,
            None,
            faults,
            leases,
        ) {
            Ok(Applying::Done(pass)) => *pass,
            Ok(Applying::Suspended(pending)) => {
                self.continuation
                    .keep(workspace_id, Fetched::Ordinary(fetch), progress);
                return Err(RelayError::ValidationPending(pending));
            }
            Ok(Applying::Checking(check)) => {
                self.continuation
                    .keep(workspace_id, Fetched::Ordinary(fetch), progress);
                return Err(self.local(check));
            }
            Err(error) => {
                if self
                    .pending_preparation
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .is_some()
                {
                    self.continuation
                        .keep(workspace_id, Fetched::Ordinary(fetch), progress);
                }
                return Err(error);
            }
        };
        let reference_pages_remaining = fetch.reference_page.2;
        learn_work_reference_page(
            store,
            workspace_id,
            "owner",
            &fetch.reference_page.0,
            fetch.reference_page.1.as_deref(),
        )
        .map_err(reference_error)?;
        let OrdinaryFetch {
            identity,
            ordered,
            cursor,
            fetched,
            has_more,
            bootstrap_complete,
            pull_token,
            ..
        } = *fetch;
        let AppliedPass {
            applied,
            refused,
            skipped,
            conflicts_opened,
            changed_paths,
            refusals,
            mut sharing_declined,
            record_facts,
            settlement_report_id,
            has_more: settled_more,
            replayed_bases: _,
            stopped: _,
            // Only a hosted pass has documents that are not ready, or holds
            // one for released retained work.
            redelivered: _,
            released: _,
            drain_holds: _,
        } = pass;
        let has_more = has_more || settled_more;

        let mut pulled_foreign_max = BTreeMap::<String, i64>::new();
        for op in &ordered {
            if op.origin_id != identity.origin_id {
                pulled_foreign_max
                    .entry(op.origin_id.clone())
                    .and_modify(|seq| *seq = (*seq).max(op.origin_seq))
                    .or_insert(op.origin_seq);
            }
        }
        for (origin_id, max_seq) in pulled_foreign_max {
            if max_seq > read_pushed_seq(store, workspace_id, &origin_id).map_err(local)? {
                match crate::cursor::write_pushed_seq_tracking_backfill(
                    store,
                    workspace_id,
                    &origin_id,
                    max_seq,
                    faults,
                    leases,
                    now_ms,
                )
                .map_err(local)
                {
                    Ok(TxnOutcome::Committed((declined, backfilled))) => {
                        if backfilled {
                            cache.clear();
                        }
                        sharing_declined.extend(declined);
                    }
                    Ok(TxnOutcome::Crashed { .. }) => {
                        cache.clear();
                        return Err(RelayError::Local("injected-crash".to_owned()));
                    }
                    Err(error) => {
                        cache.clear();
                        return Err(error);
                    }
                }
            }
        }

        if applied > 0 || !changed_paths.is_empty() {
            make_pull_durable(store, workspace_id, faults)?;
        }
        let holds_work = crate::deferred::has_unapplied(store, workspace_id)?;
        let pending_cursor = RelayCursor {
            cursor,
            bootstrap_complete: bootstrap_complete || (!has_more && !holds_work),
            replication_epoch: identity.replication_epoch,
            stream_identity: identity.stream_identity,
            settlement_report_id,
            ordinary_pull: Some(crate::OrdinaryPullCompletion {
                token: pull_token,
                terminal: !has_more,
            }),
        };
        if crashes(faults, FaultPoint::SyncBetweenApplyAndCursorCommit) {
            return Ok(SyncPassOutcome::CrashedAfterApply {
                applied,
                refused,
                skipped,
                conflicts_opened,
                pending_cursor,
                changed_paths: page_order(changed_paths.into_values(), |change| change.operation),
                refusals,
                sharing_declined,
                record_facts,
            });
        }
        Ok(SyncPassOutcome::Complete {
            owner_admission_pending: Vec::new(),
            pushed: 0,
            fetched,
            has_more: has_more || reference_pages_remaining,
            holds_work,
            applied,
            refused,
            skipped,
            conflicts_opened,
            pending_cursor: Some(pending_cursor),
            changed_paths: page_order(changed_paths.into_values(), |change| change.operation),
            refusals,
            sharing_declined,
            record_facts,
        })
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn pull_chat_workspace(
        &self,
        store: &mut EngineStore,
        cache: &mut dohc_engine_collab::WriterDocCache,
        workspace_id: &str,
        faults: &dyn FaultInjector,
        leases: &dyn crate::LeaseProbe,
        now_ms: i64,
    ) -> Result<SyncPassOutcome, RelayError> {
        if self
            .continuation
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_some()
        {
            return self.resume_ordinary_pull(store, cache, workspace_id, faults, leases, now_ms);
        }
        loop {
            let prepared = self.fetch_pull(store, workspace_id, faults)?;
            match self.apply_pull(
                store,
                cache,
                workspace_id,
                &prepared,
                faults,
                leases,
                now_ms,
            ) {
                Err(RelayError::RepairPending) => continue,
                result => return result,
            }
        }
    }

    /// Fetch a bounded page while Collections work waits for the terminal commit.
    pub fn fetch_pull(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<PreparedOrdinaryPull, RelayError> {
        self.fetch_pull_with_repairs(store, workspace_id, faults, false)
    }

    pub fn fetch_pull_settling_repairs(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<PreparedOrdinaryPull, RelayError> {
        self.fetch_pull_with_repairs(store, workspace_id, faults, true)
    }

    fn fetch_pull_with_repairs(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        faults: &dyn FaultInjector,
        settle_repairs: bool,
    ) -> Result<PreparedOrdinaryPull, RelayError> {
        let result = self
            .fetch_pull_inner(store, workspace_id, faults)
            .and_then(|prepared| {
                if settle_repairs {
                    let ops = prepared
                        .ops
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    match self.repair_base_orders(
                        store,
                        workspace_id,
                        &prepared.identity,
                        faults,
                        &ops,
                        BaseRepairPhase::Apply(&prepared.repairs),
                    ) {
                        Ok(_) | Err(RelayError::RepairPending) => {}
                        Err(error) => return Err(error),
                    }
                }
                Ok(prepared)
            });
        if result.is_ok() {
            self.continuation
                .1
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            self.continuation
                .5
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
        } else if !self.transport.request_pending()
            && !matches!(&result, Err(RelayError::ValidationPending(_)))
            && self
                .pending_preparation
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .is_none()
        {
            self.continuation
                .5
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take();
            self.abandon_fetch_pull(store, workspace_id, faults)?;
        }
        result
    }

    /// Release this request's failed fetch without clearing an earlier pass.
    pub fn abandon_fetch_pull(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<bool, RelayError> {
        self.continuation
            .5
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        let mut fetching = self
            .continuation
            .1
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let Some(fetch) = fetching.as_ref() else {
            return Ok(false);
        };
        if fetch.identity.workspace_id != workspace_id {
            return Err(RelayError::InvalidResponse);
        }
        let released = replace_ordinary_pull_token(
            store,
            workspace_id,
            &fetch.token,
            fetch.previous.as_deref(),
            faults,
        )?;
        fetching.take();
        Ok(released)
    }

    fn fetch_pull_inner(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<PreparedOrdinaryPull, RelayError> {
        let identity = read_sync_identity(store, workspace_id)
            .map_err(local)?
            .ok_or(RelayError::InvalidResponse)?;
        if store
            .read_with(|conn| crate::hosted::is_hosted(conn, workspace_id))
            .map_err(local)?
        {
            return Err(RelayError::HostedRefusal(
                "a hosted replica pulls with pull_hosted_workspace",
            ));
        }
        let (queued, _) = crate::deferred::read(store, workspace_id, &identity)?;
        let current = crate::read_relay_cursor(store, workspace_id).map_err(local)?;
        if let Some(cursor) = &current
            && (cursor.replication_epoch != identity.replication_epoch
                || cursor.stream_identity != identity.stream_identity)
        {
            return Err(RelayError::InvalidResponse);
        }
        let (pull_token, previous_pull_token) = {
            let mut fetching = self
                .continuation
                .1
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let previous = ordinary_pull_token(store, workspace_id)?;
            match fetching.as_ref() {
                Some(fetch)
                    if fetch.identity == identity
                        && previous.as_deref() == Some(fetch.token.as_str()) =>
                {
                    (fetch.token.clone(), fetch.previous.clone())
                }
                Some(_) => return Err(RelayError::InvalidResponse),
                None => {
                    let token = match crate::cursor::begin_ordinary_pull(store, &identity, faults)
                        .map_err(local)?
                    {
                        TxnOutcome::Committed(token) => token,
                        TxnOutcome::Crashed { .. } => return Err(local(SyncError::FaultCrash)),
                    };
                    *fetching = Some(FetchPullToken {
                        identity: identity.clone(),
                        token: token.clone(),
                        previous: previous.clone(),
                    });
                    (token, previous)
                }
            }
        };
        let reference_after =
            work_reference_page_after(store, workspace_id, "owner").map_err(reference_error)?;
        let cached = self
            .continuation
            .5
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
            .filter(|state| {
                state.workspace_id == workspace_id
                    && state.identity == identity
                    && state.current == current
                    && state.pull_token == pull_token
                    && state.reference_after == reference_after
                    && state.queued == queued
            });
        let mut hydration = match cached {
            Some(mut state) => {
                // Any external write (same-connection or cross-connection) while
                // network I/O released the writer could delete or insert a blob;
                // re-probe the page's refs before continuing downloads.
                if store_mutation_stamp(store)? != state.stamp {
                    state.look_again(store, &self.continuation.6)?;
                }
                state
            }
            None => {
                let mut cursor = current.as_ref().map_or(0, |value| value.cursor);
                let mut fetched = 0_usize;
                let mut pages = 0_usize;
                let mut ops = Vec::new();
                let mut reference_page = (Vec::new(), reference_after.clone(), false);
                let has_more = loop {
                    let remaining = crate::model::MAX_PULL_OPS_PER_PASS
                        .checked_sub(fetched)
                        .ok_or(RelayError::InvalidResponse)?;
                    let limit = remaining.min(crate::MAX_PULL_OPS);
                    let response = self.transport.pull(PullRequest {
                        include_work_references: pages == 0,
                        reference_after: reference_after.clone(),
                        workspace_id: workspace_id.to_owned(),
                        replication_epoch: identity.replication_epoch.clone(),
                        stream_identity: identity.stream_identity.clone(),
                        cursor,
                        limit,
                    })?;
                    validate_pull_page(&response, workspace_id, cursor)?;
                    if pages == 0 {
                        reference_page = (
                            response.work_references,
                            response.next_reference_after,
                            response.reference_has_more,
                        );
                    }
                    if response.ops.len() > limit {
                        return Err(RelayError::InvalidResponse);
                    }
                    fetched = fetched
                        .checked_add(response.ops.len())
                        .ok_or(RelayError::InvalidResponse)?;
                    ops.extend(response.ops);
                    cursor = response.next_cursor;
                    let has_more = response.has_more;
                    pages = pages.checked_add(1).ok_or(RelayError::InvalidResponse)?;
                    if !has_more
                        || fetched >= crate::model::MAX_PULL_OPS_PER_PASS
                        || pages >= crate::model::MAX_PULL_PAGES_PER_PASS
                    {
                        break has_more;
                    }
                };

                let fetched_coordinates: BTreeSet<_> = ops
                    .iter()
                    .map(|op| (op.origin_id.clone(), op.origin_seq))
                    .collect();
                let fetched_op_count = ops.len();
                ops.extend(
                    queued
                        .iter()
                        .filter(|op| {
                            !fetched_coordinates.contains(&(op.origin_id.clone(), op.origin_seq))
                        })
                        .cloned(),
                );
                let mut repairs = BaseRepairAnswers::default();
                self.repair_base_orders(
                    store,
                    workspace_id,
                    &identity,
                    faults,
                    &ops,
                    BaseRepairPhase::Fetch(&mut repairs),
                )?;
                let blob_refs = blob_refs_to_apply(store, &ops)?;
                let uses = BlobUses::of(&ops)?;
                let (pending, stamp) = build_missing_blob_inventory(
                    store,
                    &blob_refs,
                    &uses.files,
                    &self.continuation.6,
                )?;
                PreparedPullHydration {
                    workspace_id: workspace_id.to_owned(),
                    identity: identity.clone(),
                    current: current.clone(),
                    pull_token: pull_token.clone(),
                    reference_after,
                    queued,
                    ops,
                    fetched_op_count,
                    cursor,
                    has_more,
                    reference_page,
                    repairs,
                    blob_refs,
                    uses,
                    last_batch_small: false,
                    pending,
                    next_blob_index: 0,
                    stamp,
                    arriving: Vec::new(),
                    part_batch: 1,
                    parts_asked_at: None,
                    stored_parts: false,
                    stored_file: false,
                }
            }
        };
        if let Err(error) = self.hydrate_missing_blobs_resumable(
            store,
            workspace_id,
            &identity,
            &mut hydration,
            faults,
        ) {
            if self.transport.request_pending() {
                *self
                    .continuation
                    .5
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner) = Some(hydration);
            }
            return Err(error);
        }
        if hydration.stored_file {
            stored(store.write_with(faults, dohc_engine_storage::drop_unused_file_parts))?;
        }
        *self.continuation.6.lock() = PageFiles::default();
        hydration.ops.truncate(hydration.fetched_op_count);
        Ok(PreparedOrdinaryPull {
            identity,
            current,
            ops: std::sync::Mutex::new(hydration.ops),
            cursor: hydration.cursor,
            has_more: hydration.has_more,
            reference_page: hydration.reference_page,
            repairs: hydration.repairs,
            pull_token,
            previous_pull_token,
            apply_began: AtomicBool::new(false),
        })
    }

    fn begin_prepared_pull(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        prepared: &PreparedOrdinaryPull,
        faults: &dyn FaultInjector,
    ) -> Result<(Box<OrdinaryFetch>, ApplyProgress), RelayError> {
        let identity = read_sync_identity(store, workspace_id)
            .map_err(local)?
            .ok_or(RelayError::InvalidResponse)?;
        if identity != prepared.identity
            || crate::read_relay_cursor(store, workspace_id).map_err(local)? != prepared.current
            || store
                .read_with(|conn| crate::hosted::is_hosted(conn, workspace_id))
                .map_err(local)?
        {
            return Err(RelayError::InvalidResponse);
        }
        let (queued, durable_origins) = crate::deferred::read(store, workspace_id, &identity)?;
        let mut held_ops = prepared
            .ops
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        crate::deferred::check_redelivery(store, &held_ops)?;
        let fetched = held_ops.len();
        let fetched_coordinates: BTreeSet<_> = held_ops
            .iter()
            .map(|op| (op.origin_id.clone(), op.origin_seq))
            .collect();
        held_ops.extend(
            queued
                .iter()
                .filter(|op| !fetched_coordinates.contains(&(op.origin_id.clone(), op.origin_seq)))
                .cloned(),
        );
        let prepared_state = (|| {
            preflight_collisions(store, workspace_id, &identity.origin_id, &held_ops)?;
            let unadmitted = self.repair_base_orders(
                store,
                workspace_id,
                &identity,
                faults,
                &held_ops,
                BaseRepairPhase::Apply(&prepared.repairs),
            )?;
            let complete = store
                .read_with(|conn| {
                    crate::ydoc_origination::can_originate_local_bases_in_tx(conn, workspace_id)
                })
                .map_err(local)?;
            let local_head =
                local_max_origin_seq(store, workspace_id, &identity.origin_id).map_err(local)?;
            let has_large_files = store
                .read_with(|conn| {
                    Ok::<_, SyncError>(
                        dohc_engine_storage::holds_large_files(conn)?
                            || crate::moment_apply::large_files::bring_a_large_file(
                                conn, &held_ops,
                            )?,
                    )
                })
                .map_err(local)?;
            let page_reads =
                crate::page_reads::of(store, workspace_id, &identity.origin_id, &held_ops)
                    .map_err(local)?;
            let facts = (
                unadmitted,
                complete,
                local_head,
                has_large_files,
                page_reads,
            );
            Ok::<_, RelayError>(facts)
        })();
        let (unadmitted, bootstrap_complete, local_head, has_large_files, page_reads) =
            match prepared_state {
                Ok(state) => state,
                Err(error) => {
                    held_ops.truncate(fetched);
                    return Err(error);
                }
            };
        prepared.apply_began.store(true, Ordering::SeqCst);
        let mut ops = std::mem::take(&mut *held_ops);
        drop(held_ops);
        let pull_token = prepared.pull_token().to_owned();
        let ordered = if has_large_files {
            // By their clocks, a delete can come before the write it deletes,
            // and a large file would come back. The relay got a change after
            // the ones it follows. Operations held back before come first.
            ops.rotate_left(fetched);
            ops.sort_by_key(|op| op.relay_seq);
            ops
        } else {
            merge_by_origin(ops)
        };
        let mut progress = Self::begin_apply(
            ordered.len(),
            durable_origins,
            Holding::ByOrigin,
            unadmitted,
        );
        progress.page_reads = page_reads;
        Ok((
            Box::new(OrdinaryFetch {
                local_head,
                reference_page: prepared.reference_page.clone(),
                identity,
                queued,
                ordered,
                cursor: prepared.cursor,
                fetched,
                has_more: prepared.has_more,
                bootstrap_complete,
                pull_token,
            }),
            progress,
        ))
    }

    /// Apply one fetched page. Mutable local state is read only after entering the writer.
    #[allow(clippy::too_many_arguments)]
    pub fn apply_pull(
        &self,
        store: &mut EngineStore,
        cache: &mut dohc_engine_collab::WriterDocCache,
        workspace_id: &str,
        prepared: &PreparedOrdinaryPull,
        faults: &dyn FaultInjector,
        leases: &dyn crate::LeaseProbe,
        now_ms: i64,
    ) -> Result<SyncPassOutcome, RelayError> {
        if read_sync_identity(store, workspace_id)
            .map_err(local)?
            .as_ref()
            != Some(&prepared.identity)
            || crate::read_relay_cursor(store, workspace_id).map_err(local)? != prepared.current
            || ordinary_pull_token(store, workspace_id)?.as_deref() != Some(prepared.pull_token())
        {
            return Err(RelayError::InvalidResponse);
        }
        if self
            .continuation
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .is_none()
        {
            let (fetch, progress) =
                match self.begin_prepared_pull(store, workspace_id, prepared, faults) {
                    Err(error) => {
                        replace_ordinary_pull_token(
                            store,
                            workspace_id,
                            prepared.pull_token(),
                            prepared.previous_pull_token(),
                            faults,
                        )?;
                        return Err(error);
                    }
                    Ok(answer) => answer,
                };
            self.continuation
                .keep(workspace_id, Fetched::Ordinary(fetch), progress);
        }
        self.resume_ordinary_pull(store, cache, workspace_id, faults, leases, now_ms)
    }

    /// Confirm the relay holds nothing of this hosted replica's own origin
    /// past what the replica numbered. A store restored from an older copy
    /// lost commits it already pushed. The counter is the only local record of
    /// them: a pull imports the host's own rows back into the journal, so the
    /// journal's maximum rises to the relay's. Sends one empty push to the
    /// hosted log for the origin and one for the line of each document it
    /// hosts that is not parked, and writes nothing.
    pub fn confirm_hosted_origin(
        &self,
        store: &EngineStore,
        workspace_id: &str,
    ) -> Result<(), RelayError> {
        let numbered = store
            .read_with(|conn| crate::hosted::last_outbound_seq(conn, workspace_id))
            .map_err(local)?
            .ok_or(RelayError::HostedRefusal(
                crate::hosted::NOT_A_HOSTED_REPLICA,
            ))?;
        let identity = read_sync_identity(store, workspace_id)
            .map_err(local)?
            .ok_or(RelayError::InvalidResponse)?;
        let probe = self.transport.push_hosted(push_probe_request(
            workspace_id,
            &identity,
            &identity.origin_id,
            -1,
        ))?;
        validate_probe_response(&probe)?;
        if probe.current_max_origin_seq > numbered {
            return Err(RelayError::OriginDiverged);
        }
        let lines = store
            .read_with(|conn| {
                let mut statement = conn
                    .prepare(
                        "SELECT d.object_id,COALESCE(l.last_outbound_seq,-1) \
                         FROM hosted_documents d LEFT JOIN hosted_document_lines l \
                         USING (workspace_id,object_id) \
                         WHERE d.workspace_id=?1 AND d.state<>'parked' ORDER BY d.object_id",
                    )
                    .map_err(SyncError::corrupt)?;
                statement
                    .query_map([workspace_id], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                    })
                    .and_then(Iterator::collect::<Result<Vec<_>, _>>)
                    .map_err(SyncError::corrupt)
            })
            .map_err(local)?;
        for (object_id, numbered) in lines {
            let line = crate::hosted::document_line(&identity.origin_id, &object_id);
            let probe = self.transport.push_hosted(push_probe_request(
                workspace_id,
                &identity,
                &line,
                -1,
            ))?;
            validate_probe_response(&probe)?;
            if probe.current_max_origin_seq > numbered {
                return Err(RelayError::OriginDiverged);
            }
        }
        Ok(())
    }

    /// Pull one hosted pass: the first document still backfilling reads its
    /// own rows from its backfill cursor, and only when none is left does the
    /// main feed move, skipping the rows of every document that is not ready.
    /// Each held document then reads one page of its own rows from its
    /// cursor, so a row that could not apply before is tried again. A
    /// response under a new scope applies nothing; the pass adopts the scope
    /// and returns no cursor. The returned cursor stays pending until the
    /// caller materializes the pass and commits it. `relay_namespace` is the
    /// feed's, as the host's trusted configuration names it: a hosted pass
    /// never runs without one.
    pub fn pull_hosted_workspace(
        &self,
        store: &mut EngineStore,
        cache: &mut dohc_engine_collab::WriterDocCache,
        workspace_id: &str,
        relay_namespace: &str,
        faults: &dyn FaultInjector,
        leases: &dyn crate::LeaseProbe,
    ) -> Result<HostedPassOutcome, RelayError> {
        let (fetch, mut progress) = match self.continuation.take(workspace_id) {
            Some((Fetched::Hosted(fetch), progress)) => (fetch, progress),
            _ => match self.fetch_hosted(store, workspace_id, faults)? {
                Some(fetched) => fetched,
                // A pass under a new scope adopts it and applies nothing.
                None => {
                    return Ok(HostedPassOutcome {
                        has_more: true,
                        ..HostedPassOutcome::default()
                    });
                }
            },
        };
        let pass = match self.apply_pulled(
            store,
            cache,
            workspace_id,
            &fetch.identity,
            &fetch.queued,
            &fetch.ordered,
            &mut progress,
            Some(relay_namespace),
            faults,
            leases,
        ) {
            Ok(Applying::Done(pass)) => *pass,
            Ok(Applying::Suspended(pending)) => {
                self.continuation
                    .keep(workspace_id, Fetched::Hosted(fetch), progress);
                return Err(RelayError::ValidationPending(pending));
            }
            Ok(Applying::Checking(check)) => {
                self.continuation
                    .keep(workspace_id, Fetched::Hosted(fetch), progress);
                return Err(self.local(check));
            }
            Err(error) => {
                if self
                    .pending_preparation
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner)
                    .is_some()
                {
                    self.continuation
                        .keep(workspace_id, Fetched::Hosted(fetch), progress);
                }
                return Err(error);
            }
        };
        let HostedFetch {
            replica,
            backfill,
            mut reads,
            has_more,
            fetched,
            cursor,
            ..
        } = *fetch;
        // A ready document that stopped at a conflict child whose parent the
        // feed withholds, at a move onto another spelling of a path another
        // document holds, or at work past the retention limit, is held from
        // there and reads its own rows.
        for (object_id, op) in &pass.stopped {
            if replica
                .documents
                .get(object_id)
                .is_some_and(|document| document.status == crate::HostedDocumentStatus::Ready)
            {
                let at = op.relay_seq.map_or(0, |seq| seq.saturating_sub(1));
                reads.insert(object_id.clone(), (at, true));
            }
        }
        self.settle_hosted_reads(
            store,
            workspace_id,
            &replica,
            backfill.is_some(),
            reads,
            has_more,
            fetched,
            cursor,
            pass,
        )
    }

    /// What a hosted pass fetches and reads before it applies, and where its
    /// apply starts; `None` once a response under a new scope was adopted
    /// instead.
    fn fetch_hosted(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<Option<(Box<HostedFetch>, ApplyProgress)>, RelayError> {
        let replica = crate::read_hosted_replica(store, workspace_id)
            .map_err(local)?
            .ok_or(RelayError::HostedRefusal(
                crate::hosted::NOT_A_HOSTED_REPLICA,
            ))?;
        let identity = read_sync_identity(store, workspace_id)
            .map_err(local)?
            .ok_or(RelayError::InvalidResponse)?;
        let backfill = replica
            .documents
            .iter()
            .find(|(_, document)| document.status == crate::HostedDocumentStatus::Backfilling)
            .map(|(object_id, document)| (object_id.clone(), document.backfill_cursor));
        let held = replica
            .documents
            .iter()
            .filter(|(_, document)| matches!(document.status, crate::HostedDocumentStatus::Held(_)))
            .map(|(object_id, document)| (object_id.clone(), document.backfill_cursor))
            .collect::<Vec<_>>();
        let unready: BTreeSet<String> = replica
            .documents
            .iter()
            .filter(|(_, document)| document.status != crate::HostedDocumentStatus::Ready)
            .map(|(object_id, _)| object_id.clone())
            .collect();
        let backfilled = backfill.as_ref().map(|(object_id, _)| object_id.as_str());
        let mut ops = Vec::new();
        let mut cursor = backfill
            .as_ref()
            .map_or(replica.main_cursor, |(_, cursor)| *cursor);
        let mut fetched = 0_usize;
        let mut pages = 0_usize;
        let has_more = loop {
            let remaining = crate::model::MAX_PULL_OPS_PER_PASS
                .checked_sub(fetched)
                .ok_or(RelayError::InvalidResponse)?;
            let limit = remaining.min(crate::MAX_PULL_OPS);
            let Some(response) = self.hosted_page(
                store,
                workspace_id,
                &identity,
                &replica,
                backfilled,
                cursor,
                limit,
                faults,
            )?
            else {
                // What earlier pages fetched under the old scope is dropped
                // too: it cannot commit.
                return Ok(None);
            };
            fetched = fetched
                .checked_add(response.ops.len())
                .ok_or(RelayError::InvalidResponse)?;
            ops.extend(response.ops);
            cursor = response.next_cursor;
            let has_more = response.has_more;
            pages = pages.checked_add(1).ok_or(RelayError::InvalidResponse)?;
            if !has_more
                || fetched >= crate::model::MAX_PULL_OPS_PER_PASS
                || pages >= crate::model::MAX_PULL_PAGES_PER_PASS
            {
                break has_more;
            }
        };
        let mut reads = BTreeMap::new();
        match &backfill {
            Some((object_id, _)) => {
                reads.insert(object_id.clone(), (cursor, has_more));
            }
            // A held document's own read covers these rows. It reads after
            // the main feed, and its document is not ready until that read
            // reaches the end of its rows.
            None => ops.retain(|op| {
                crate::hosted::hosted_document(op).is_none_or(|id| !unready.contains(id))
            }),
        }
        // Held reads share what the pass has left. A stopped document needs
        // only the row it stopped at, and a read cut short goes on next pass.
        let per_held = (crate::model::MAX_PULL_OPS_PER_PASS.saturating_sub(fetched)
            / held.len().max(1))
        .clamp(1, crate::MAX_PULL_OPS);
        for (object_id, from) in &held {
            let Some(response) = self.hosted_page(
                store,
                workspace_id,
                &identity,
                &replica,
                Some(object_id),
                *from,
                per_held,
                faults,
            )?
            else {
                return Ok(None);
            };
            fetched = fetched
                .checked_add(response.ops.len())
                .ok_or(RelayError::InvalidResponse)?;
            ops.extend(response.ops);
            reads.insert(object_id.clone(), (response.next_cursor, response.has_more));
        }
        // A returning document's heads come back before its rows route, so
        // the rows it applied skip as redelivered against them.
        crate::hosted::unpark_returned(store, workspace_id, faults).map_err(local)?;

        // Every document with retained work may retain more behind it; one
        // whose retained work runs past this replay holds from where it stops.
        let replay = crate::deferred::read_hosted(store, workspace_id, &identity)?;
        let queued = replay.ops;
        let durable = replay.documents.keys().cloned().collect();
        let behind = replay
            .documents
            .into_iter()
            .filter_map(|(object_id, from)| Some((object_id, from?)))
            .collect();
        if !queued.is_empty() {
            crate::deferred::check_redelivery(store, &ops)?;
        }
        let fetched_coordinates: BTreeSet<_> = ops
            .iter()
            .map(|op| (op.origin_id.clone(), op.origin_seq))
            .collect();
        let fetched_op_count = ops.len();
        ops.extend(
            queued
                .iter()
                .filter(|op| !fetched_coordinates.contains(&(op.origin_id.clone(), op.origin_seq)))
                .cloned(),
        );
        preflight_collisions(store, workspace_id, &identity.origin_id, &ops)?;
        let unadmitted = self.repair_pending_ydoc_base_orders(
            store,
            workspace_id,
            &identity,
            faults,
            &ops[..fetched_op_count],
        )?;
        self.hydrate_missing_blobs(store, workspace_id, &identity, &ops, faults)?;
        // Relay order is each document's order, across origins.
        ops.sort_by_key(|op| op.relay_seq);
        let progress = Self::begin_apply(
            ops.len(),
            durable,
            Holding::ByDocument { behind, unready },
            unadmitted,
        );
        Ok(Some((
            Box::new(HostedFetch {
                replica,
                identity,
                backfill,
                reads,
                has_more,
                fetched,
                cursor,
                queued,
                ordered: ops,
            }),
            progress,
        )))
    }

    /// Settle each document a hosted pass read: where its read stops, what
    /// holds it, and the heads a pass whose commit can make it ready writes.
    #[allow(clippy::too_many_arguments)]
    fn settle_hosted_reads(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        replica: &crate::HostedReplicaState,
        backfilled: bool,
        reads: BTreeMap<String, (i64, bool)>,
        has_more: bool,
        fetched: usize,
        cursor: i64,
        mut pass: AppliedPass,
    ) -> Result<HostedPassOutcome, RelayError> {
        // A read stops before its document's first row that did not apply;
        // nothing of it was retained, so its next read fetches it again.
        let redelivered = std::mem::take(&mut pass.redelivered);
        let (reads, held, held_paths, newly_held, unparks, standing, heads) = store
            .read_with(|conn| {
                // What holds each path, read once for every document.
                let mut occupancy = crate::hosted::Occupancy::new(conn, workspace_id);
                let mut held = BTreeMap::new();
                let mut held_paths = BTreeMap::new();
                let mut newly_held = BTreeSet::new();
                // Each held document's path, and whether this pass moved it
                // from ready, kept as it is held.
                let mut hold_at = |object_id: &String, document: &crate::HostedDocumentState| {
                    held_paths.insert(object_id.clone(), document.path.clone());
                    if document.status == crate::HostedDocumentStatus::Ready {
                        newly_held.insert(object_id.clone());
                    }
                };
                let mut settled = BTreeMap::new();
                // A document whose parked heads this pass freed the paths of
                // comes back on the next pass.
                let mut unparks = false;
                // What its history stored that still stands, checked once
                // per document against what the pass left holding its paths.
                let mut standing = Vec::new();
                for (object_id, stored) in redelivered {
                    standing.extend(crate::hosted::redelivered_unready(
                        &mut occupancy,
                        &object_id,
                        stored.into_values(),
                    )?);
                }
                // Readiness never precedes its files, so a pass whose commit
                // can make a document ready writes each of its heads.
                let mut heads = Vec::new();
                for (object_id, (cursor, more)) in reads {
                    unparks |= crate::hosted::unparks_next(&mut occupancy, &object_id)?;
                    let mut read = match pass.stopped.get(&object_id) {
                        Some(op) => crate::HostedRead {
                            // Commit refuses one below its document's read
                            // that is not explained by work it releases.
                            cursor: op
                                .relay_seq
                                .map_or(0, |seq| cursor.min(seq.saturating_sub(1))),
                            stopped: Some(match pass.released.get(&object_id) {
                                Some(((origin_id, origin_seq), binding))
                                    if (origin_id, *origin_seq)
                                        == (&op.origin_id, op.origin_seq) =>
                                {
                                    crate::HostedHold::ReleasedLineageUnsettled {
                                        binding: binding.clone(),
                                        continuation: crate::ReleasedHoldContinuation::Frozen,
                                        binding_stale: false,
                                    }
                                }
                                // A frozen drain hold stopped the read before
                                // this op; the hold stays what it was.
                                _ => match pass.drain_holds.get(&object_id) {
                                    Some(hold) => hold.clone(),
                                    None => {
                                        crate::hosted::stopped_hold(&mut occupancy, &object_id, op)?
                                    }
                                },
                            }),
                            complete: false,
                            heads_written: false,
                        },
                        // Its queued work a drain held stops it where its read is.
                        None => {
                            let held = pass.drain_holds.get(&object_id).cloned();
                            crate::HostedRead {
                                cursor,
                                complete: !more && held.is_none(),
                                stopped: held,
                                heads_written: false,
                            }
                        }
                    };
                    match read.hold(&mut occupancy, &object_id)? {
                        Some(hold) => {
                            let Some(document) = replica.documents.get(&object_id) else {
                                return Err(crate::error::local_corruption(
                                    "a hosted read has no document",
                                ));
                            };
                            hold_at(&object_id, document);
                            held.insert(object_id.clone(), hold);
                        }
                        None if read.complete => {
                            heads.extend(crate::hosted::head_writes(
                                conn,
                                workspace_id,
                                &object_id,
                            )?);
                            read.heads_written = true;
                        }
                        None => {}
                    }
                    settled.insert(object_id, read);
                }
                // A ready document that a refusal of this pass held is held
                // too. It reads its own rows from the next pass. One the
                // pass did not read that is held for released retained work
                // still is, so every pass names each such hold.
                for (object_id, document) in &replica.documents {
                    if settled.contains_key(object_id) {
                        continue;
                    }
                    let released = matches!(
                        document.status,
                        crate::HostedDocumentStatus::Held(
                            crate::HostedHold::ReleasedLineageUnsettled { .. }
                        )
                    );
                    if (released || document.status == crate::HostedDocumentStatus::Ready)
                        && let Some(hold) =
                            crate::hosted::recorded_hold(conn, workspace_id, object_id)?
                    {
                        hold_at(object_id, document);
                        held.insert(object_id.clone(), hold);
                    }
                }
                Ok::<_, SyncError>((
                    settled, held, held_paths, newly_held, unparks, standing, heads,
                ))
            })
            .map_err(local)?;
        for change in standing {
            pass.changed_paths
                .entry((change.version_id.clone(), change.path.clone()))
                .or_insert(change);
        }
        for change in heads {
            insert_changed_path(&mut pass.changed_paths, change);
        }
        // A document that moved first in a trade of spellings shares
        // the other's file on a disk that ignores case, whichever change
        // named its path, so its head waits for the pass that makes it ready.
        let unready: BTreeSet<&str> = replica
            .documents
            .iter()
            .filter(|(object_id, document)| match reads.get(*object_id) {
                Some(read) => !read.heads_written,
                None => {
                    document.status != crate::HostedDocumentStatus::Ready
                        || held.contains_key(*object_id)
                }
            })
            .map(|(object_id, _)| object_id.as_str())
            .collect();
        if !unready.is_empty() {
            let shared = store
                .read_with(|conn| {
                    let mut shared = BTreeSet::new();
                    for (key, change) in &pass.changed_paths {
                        if crate::hosted::shares_a_file(conn, workspace_id, &unready, change)? {
                            shared.insert(key.clone());
                        }
                    }
                    Ok::<_, SyncError>(shared)
                })
                .map_err(local)?;
            pass.changed_paths.retain(|key, _| !shared.contains(key));
        }
        // A finished backfill still leaves the main feed or another document,
        // and a held document whose read went on backfills again.
        let more = has_more
            || pass.has_more
            || unparks
            || backfilled
            || reads
                .values()
                .any(|read| read.stopped.is_none() && !read.complete);
        Ok(HostedPassOutcome {
            fetched,
            has_more: more,
            applied: pass.applied,
            refused: pass.refused,
            skipped: pass.skipped,
            conflicts_opened: pass.conflicts_opened,
            pending_cursor: Some(crate::HostedCursor {
                scope_generation: replica.scope_generation,
                cursor_commits: replica.cursor_commits,
                main_cursor: (!backfilled).then_some(cursor),
                reads,
                settlement_report_id: pass.settlement_report_id,
            }),
            changed_paths: page_order(pass.changed_paths.into_values(), |change| change.operation),
            refusals: pass.refusals,
            sharing_declined: pass.sharing_declined,
            record_facts: pass.record_facts,
            held,
            held_paths,
            newly_held,
        })
    }

    /// Commit a hosted pass's cursor after its work materialized. Commits
    /// nothing when the scope moved or another pass committed since its
    /// fetch, or a released-lineage hold's binding went stale.
    pub fn commit_hosted_cursor(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        cursor: &crate::HostedCursor,
        tails: &dohc_engine_collab::live_update_application::ReleasedTails,
        faults: &dyn FaultInjector,
    ) -> Result<TxnOutcome<crate::HostedCommit>, RelayError> {
        crate::commit_hosted_cursor(store, workspace_id, cursor, tails, faults).map_err(|error| {
            match error {
                SyncError::InvalidInput {
                    reason: reason @ crate::hosted::NOT_A_HOSTED_REPLICA,
                } => RelayError::HostedRefusal(reason),
                error => local(error),
            }
        })
    }

    /// One page of the hosted feed under the stored scope: `workspace.init`
    /// and scoped documents' rows on the main feed, and only `backfilled`'s
    /// rows in its backfill. `None` when the response announced another
    /// scope, which is adopted instead: the feed serves nothing under a stale
    /// one.
    #[allow(clippy::too_many_arguments)]
    fn hosted_page(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        identity: &crate::SyncIdentity,
        replica: &crate::HostedReplicaState,
        backfilled: Option<&str>,
        cursor: i64,
        limit: usize,
        faults: &dyn FaultInjector,
    ) -> Result<Option<HostedPullResponse>, RelayError> {
        let response = self.transport.pull_hosted(HostedPullRequest {
            workspace_id: workspace_id.to_owned(),
            replication_epoch: identity.replication_epoch.clone(),
            stream_identity: identity.stream_identity.clone(),
            scope_token: replica.scope_token.clone(),
            object_id: backfilled.map(str::to_owned),
            cursor,
            limit,
        })?;
        validate_hosted_page(&response, workspace_id, cursor)?;
        if response.ops.len() > limit {
            return Err(RelayError::InvalidResponse);
        }
        let documents = hosted_scope_documents(&response.scope)?;
        if replica.scope_token.as_deref() != Some(response.scope.token.as_str()) {
            if !response.ops.is_empty() || response.next_cursor != cursor {
                return Err(RelayError::InvalidResponse);
            }
            match crate::hosted::adopt_scope(
                store,
                workspace_id,
                &response.scope.token,
                &documents,
                faults,
            )
            .map_err(local)?
            {
                TxnOutcome::Committed(()) => return Ok(None),
                TxnOutcome::Crashed { .. } => return Err(local(SyncError::FaultCrash)),
            }
        }
        // One token names one set of documents at their paths.
        if !documents.iter().eq(replica
            .documents
            .iter()
            .map(|(object_id, document)| (object_id, &document.path)))
        {
            return Err(RelayError::InvalidResponse);
        }
        for op in &response.ops {
            let admitted = match (crate::hosted::hosted_document(op), backfilled) {
                (Some(object_id), Some(backfilled)) => object_id == backfilled,
                (Some(object_id), None) => replica.documents.contains_key(object_id),
                (None, None) => op.op_kind == "workspace.init",
                (None, Some(_)) => false,
            };
            if !admitted {
                return Err(RelayError::InvalidResponse);
            }
        }
        Ok(Some(response))
    }

    /// Where a pass's apply starts: open documents' artifacts still to
    /// recover, and its `ops` ordered ops all still to apply.
    fn begin_apply(
        ops: usize,
        durable: BTreeSet<String>,
        holding: Holding,
        unadmitted_bases: crate::ydoc_apply::UnadmittedBases,
    ) -> ApplyProgress {
        ApplyProgress {
            pass: AppliedPass::default(),
            recovering: true,
            completed: Vec::new(),
            round: (0..ops).collect(),
            next: 0,
            still_retryable: Vec::new(),
            retryable_refusals: Vec::new(),
            first: true,
            made_progress: false,
            held: BTreeSet::new(),
            conflict_waits: BTreeMap::new(),
            durable,
            holding,
            rounds_done: false,
            settlements: Default::default(),
            archived_protected: Vec::new(),
            unadmitted_bases,
            page_reads: Default::default(),
            reader: Default::default(),
            check_failed: false,
        }
    }

    /// Apply a pass's ops in order from where `progress` stands and settle
    /// what they left pending. An op that cannot apply yet holds the ops
    /// behind it; when a round makes no progress, work held for a durable
    /// reason is retained so the cursor can move past it, and any other hold
    /// fails the pass. An op that waits for released-tail validation stops
    /// the pass with nothing of it applied, keeping the progress to go on
    /// from, as does a ready owner settlement once the settlements before it
    /// commit. `relay_namespace` names the feed, when the pull's trusted
    /// configuration names one.
    #[allow(clippy::too_many_arguments)]
    fn apply_pulled(
        &self,
        store: &mut EngineStore,
        cache: &mut dohc_engine_collab::WriterDocCache,
        workspace_id: &str,
        identity: &crate::SyncIdentity,
        queued: &[ReplicationEnvelope],
        ordered: &[ReplicationEnvelope],
        progress: &mut ApplyProgress,
        relay_namespace: Option<&str>,
        faults: &dyn FaultInjector,
        leases: &dyn crate::LeaseProbe,
    ) -> Result<Applying, RelayError> {
        cache.pass_check_failed = Some(progress.check_failed.into());
        let applying = self.apply_pulled_ops(
            store,
            cache,
            workspace_id,
            identity,
            queued,
            ordered,
            progress,
            relay_namespace,
            faults,
            leases,
        );
        progress.check_failed = cache
            .pass_check_failed
            .take()
            .is_some_and(|failed| failed.get());
        applying
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_pulled_ops(
        &self,
        store: &mut EngineStore,
        cache: &mut dohc_engine_collab::WriterDocCache,
        workspace_id: &str,
        identity: &crate::SyncIdentity,
        queued: &[ReplicationEnvelope],
        ordered: &[ReplicationEnvelope],
        progress: &mut ApplyProgress,
        relay_namespace: Option<&str>,
        faults: &dyn FaultInjector,
        leases: &dyn crate::LeaseProbe,
    ) -> Result<Applying, RelayError> {
        let p = progress;
        // Recovery that waits for validation leaves every drain's rows
        // queued and runs again after it, reporting them then. The rows one
        // that completes removes leave drain reports, so a later wait loses
        // none of what they committed.
        while p.recovering {
            let recovered =
                crate::moment_apply::open_artifacts::drain_open_document_artifacts_durably(
                    store,
                    cache,
                    workspace_id,
                    leases,
                    &mut p.reader,
                    faults,
                )
                .map_err(|error| self.local(error))?;
            for change in recovered.changes {
                insert_changed_path(&mut p.pass.changed_paths, change);
            }
            p.pass.record_facts.extend(recovered.record_facts);
            for refusal in recovered.refusals {
                push_refusal_once(&mut p.pass.refusals, refusal);
            }
            for declined in recovered.sharing_declined {
                push_sharing_declined_once(&mut p.pass.sharing_declined, declined);
            }
            p.pass.conflicts_opened += recovered.conflicts_opened;
            p.pass.replace_drain_holds(recovered.holds);
            if let Some(pending) = recovered.waiting {
                return Ok(Applying::Suspended(pending));
            }
            if let Some(check) = recovered.check {
                return Ok(Applying::Checking(check));
            }
            p.recovering = false;
            if p.reader.failed()
                && let Some(failed) = &cache.pass_check_failed
            {
                failed.set(true);
            }
        }
        while !p.rounds_done {
            while let Some(&index) = p.round.get(p.next) {
                match self.apply_one(
                    store,
                    cache,
                    workspace_id,
                    identity,
                    &ordered[index],
                    index,
                    p,
                    relay_namespace,
                    faults,
                    leases,
                ) {
                    Err(RelayError::ValidationPending(pending)) => {
                        return Ok(Applying::Suspended(pending));
                    }
                    applied => applied?,
                }
                p.next += 1;
            }
            if p.still_retryable.is_empty() {
                p.rounds_done = true;
                break;
            }
            if !p.first && !p.made_progress {
                // Nothing left in the pass can free these, so a ready
                // document whose op can wait indefinitely stops here.
                for &(index, reason) in &p.retryable_refusals {
                    p.holding.stop_where_it_can_wait(&ordered[index], reason);
                }
                // A document that is not ready retains nothing: its read
                // stops at its first op still to apply, in relay order.
                let (stopped, retained): (Vec<_>, Vec<_>) = std::mem::take(&mut p.still_retryable)
                    .into_iter()
                    .map(|index| &ordered[index])
                    .partition(|op| p.holding.unready(op).is_some());
                for op in stopped {
                    if let Some(object_id) = p.holding.unready(op) {
                        p.pass
                            .stopped
                            .entry(object_id.to_owned())
                            .or_insert_with(|| op.clone());
                    }
                }
                if retained.iter().any(|op| {
                    !p.holding
                        .key(op)
                        .is_some_and(|key| p.durable.contains(&key))
                }) {
                    return Err(retryable_refusal(
                        p.retryable_refusals
                            .iter()
                            .map(|&(index, reason)| (&ordered[index], reason))
                            .filter(|(op, _)| {
                                p.holding.unready(op).is_none()
                                    && !p
                                        .holding
                                        .key(op)
                                        .is_some_and(|key| p.durable.contains(&key))
                            }),
                    ));
                }
                // A hosted document that would pass the retention limit is
                // held at its first op still to apply, as one that is not
                // ready, so the pass still commits and releases other work.
                let unretained = crate::deferred::retain_waiting(
                    store,
                    identity,
                    relay_namespace,
                    &retained,
                    &p.conflict_waits,
                    faults,
                )?;
                for op in retained {
                    if let Some(object_id) = crate::hosted::hosted_document(op)
                        .filter(|object_id| unretained.contains(*object_id))
                    {
                        p.pass
                            .stopped
                            .entry(object_id.to_owned())
                            .or_insert_with(|| op.clone());
                    }
                }
                p.rounds_done = true;
                break;
            }
            p.first = false;
            p.round = std::mem::take(&mut p.still_retryable);
            p.retryable_refusals.clear();
            p.next = 0;
            p.made_progress = false;
            // Retained work replays first and holds its file again if it
            // still cannot apply.
            p.held.clear();
            p.conflict_waits.clear();
        }
        // The inactive drain's refusals reach the pass as pending refusals,
        // and the facts of rows it removes that applied to a head before
        // their lineage was archived reach it as drain reports. A document whose
        // archived lineage released tails protect holds for it. Each lineage
        // is decided again here, and a hold the pass reported for one it
        // frees is cleared.
        let archived = match crate::ydoc_apply::drain_inactive_ydoc_updates(
            store,
            crate::ydoc_apply::InactiveScope::Workspace(workspace_id),
            &cache.released_tails(store),
            &mut Vec::new(),
            crate::ydoc_apply::DrainReporting::Durable,
            faults,
        ) {
            Ok(drained) => {
                if !drained.cleared.is_empty() || !drained.holds.is_empty() {
                    cache.clear();
                }
                p.pass.clear_freed(&drained.cleared);
                drained.holds
            }
            Err(SyncError::ValidationPending(pending)) => {
                cache.clear();
                return Ok(Applying::Suspended(pending));
            }
            Err(error) => {
                cache.clear();
                return Err(self.local(error));
            }
        };
        p.pass.replace_drain_holds(
            archived
                .iter()
                .map(|(object_id, hold)| (object_id.clone(), Some(hold.clone())))
                .collect(),
        );
        // Each pass decides again for queued work a drain held, so its
        // document frees once that work no longer needs holding. What those
        // drains commit is the pass's, once: when one waits, each keeps its
        // rows queued for the next attempt to report, and the rows they
        // remove leave drain reports.
        if matches!(p.holding, Holding::ByDocument { .. }) {
            let released = crate::ydoc_apply::drain_released_holds(
                store,
                cache,
                workspace_id,
                &archived,
                faults,
                leases,
            )
            .map_err(|error| self.local(error))?;
            p.pass.replace_drain_holds(released.holds);
            for change in released.changes {
                insert_changed_path(&mut p.pass.changed_paths, change);
            }
            for refusal in released.refusals {
                push_refusal_once(&mut p.pass.refusals, refusal);
            }
            if let Some(pending) = released.waiting {
                return Ok(Applying::Suspended(pending));
            }
        }
        let drained = crate::moment_apply::pending::drain_and_claim(
            store,
            workspace_id,
            &cache.released_tails(store),
            &mut p.settlements,
            faults,
            leases,
        );
        // A fault can report failure after the transaction commits.
        if drained.is_err() || p.settlements.report_id.is_some() {
            cache.clear();
        }
        match drained {
            Ok(()) => {}
            // The settlements before the one that waits committed into the
            // report the pass goes on with.
            Err(SyncError::ValidationPending(pending)) => {
                return Ok(Applying::Suspended(pending));
            }
            Err(error) => return Err(local(error)),
        }
        let completed: Vec<&ReplicationEnvelope> =
            p.completed.iter().map(|&index| &ordered[index]).collect();
        let mut pass = std::mem::take(&mut p.pass);
        let mut settlements = std::mem::take(&mut p.settlements);
        let replay_more = crate::deferred::claim_report(
            store,
            workspace_id,
            queued,
            &completed,
            &mut settlements.report_id,
            faults,
        )?;
        pass.has_more = settlements.has_more || replay_more;
        for change in settlements.changes {
            insert_changed_path(&mut pass.changed_paths, change);
        }
        pass.record_facts.extend(settlements.record_facts);
        // What this pass's drains, and any abandoned pass's, removed from the
        // queue reaches the pass here, under the same token.
        let drained = crate::drain_report::claim(
            store,
            workspace_id,
            &mut settlements.report_id,
            &pass.replayed_bases,
            faults,
        )
        .map_err(local)?;
        pass.record_facts.extend(drained.record_facts);
        for change in drained.extras.changes {
            insert_changed_path(&mut pass.changed_paths, change);
        }
        for change in
            crate::ydoc_recovery::pending_inactive_recoveries(store, workspace_id).map_err(local)?
        {
            insert_changed_path(&mut pass.changed_paths, change);
        }
        for declined in drained.extras.sharing_declined {
            push_sharing_declined_once(&mut pass.sharing_declined, declined);
        }
        pass.conflicts_opened = pass
            .conflicts_opened
            .checked_add(drained.extras.conflicts_opened)
            .ok_or(RelayError::InvalidResponse)?;
        // A refusal a later projection's notice clearing removed from the
        // pending refusals still reaches the pass, once with them.
        for refusal in drained.extras.refusals {
            push_refusal_once(&mut pass.refusals, refusal);
        }
        // A drain refusal can commit before a later envelope fails hard, or
        // outside a pull during open/resync/close. Claim every relay-owned
        // pending sidecar under a unique local report token and return it here.
        // Direct-RPC retry rows retain their sentinel. Cursor commit clears only
        // the claimed token; a later drain remains unowned, while a newer pull
        // retags relay rows so a stale cursor cannot destroy an unread refusal.
        let pending_refusals =
            crate::apply::read_pending_refusals(store, workspace_id).map_err(local)?;
        for refusal in pending_refusals {
            push_refusal_once(&mut pass.refusals, refusal);
        }
        pass.settlement_report_id = settlements.report_id;
        Ok(Applying::Done(Box::new(pass)))
    }

    /// Hold ordinary op `op` at `index` under `key`, behind earlier work of
    /// its origin that has not applied. While each hold of the origin is
    /// durable, it is retained at once with them.
    fn hold_behind(
        store: &mut EngineStore,
        identity: &crate::SyncIdentity,
        op: &ReplicationEnvelope,
        index: usize,
        key: String,
        p: &mut ApplyProgress,
        faults: &dyn FaultInjector,
    ) -> Result<(), RelayError> {
        p.still_retryable.push(index);
        let durable = origin_keys(&p.durable, &op.origin_id).next().is_some()
            && origin_keys(&p.held, &op.origin_id).all(|held| p.durable.contains(held));
        p.held.insert(key.clone());
        if durable {
            p.durable.insert(key);
            crate::deferred::retain_waiting(
                store,
                identity,
                None,
                &[op],
                &p.conflict_waits,
                faults,
            )?;
        }
        Ok(())
    }

    /// Apply the ordered op at `index` within the round `p` stands in. One
    /// that waits for released-tail validation applies nothing and changes
    /// nothing of `p`.
    #[allow(clippy::too_many_arguments)]
    fn apply_one(
        &self,
        store: &mut EngineStore,
        cache: &mut dohc_engine_collab::WriterDocCache,
        workspace_id: &str,
        identity: &crate::SyncIdentity,
        op: &ReplicationEnvelope,
        index: usize,
        p: &mut ApplyProgress,
        relay_namespace: Option<&str>,
        faults: &dyn FaultInjector,
        leases: &dyn crate::LeaseProbe,
    ) -> Result<(), RelayError> {
        let key = p.holding.key(op);
        // Later work of a held file, or of an origin held whole, waits.
        if let (Holding::ByOrigin, Some(key)) = (&p.holding, &key)
            && (p.held.contains(key) || p.held.contains(&op.origin_id))
        {
            Self::hold_behind(store, identity, op, index, key.clone(), p, faults)?;
            return Ok(());
        }
        if let (Holding::ByDocument { behind, .. }, Some(key)) = (&p.holding, &key) {
            let omitted = behind
                .get(key)
                .is_some_and(|from| op.relay_seq.is_some_and(|seq| seq >= *from));
            if omitted || p.held.contains(key) {
                p.still_retryable.push(index);
                return Ok(());
            }
        }
        // Archived work queued before the op applies first, except of a
        // lineage an earlier op's drain found protected. A hold it leaves
        // stands in its document's row, which the pass reads when it settles
        // that document, and one the pass reported for a lineage it frees
        // is cleared.
        if op.op_kind != "ydoc.update" || op.payload["isBaseState"] == true {
            let drained = match crate::ydoc_apply::drain_inactive_ydoc_updates(
                store,
                crate::ydoc_apply::InactiveScope::Workspace(workspace_id),
                &cache.released_tails(store),
                &mut p.archived_protected,
                crate::ydoc_apply::DrainReporting::Durable,
                faults,
            ) {
                Ok(drained) => {
                    if !drained.cleared.is_empty() || !drained.holds.is_empty() {
                        cache.clear();
                    }
                    drained
                }
                Err(error) => {
                    cache.clear();
                    return Err(self.local(error));
                }
            };
            p.pass.clear_freed(&drained.cleared);
        }
        // Retained work replays under the feed it arrived on.
        let recorded = match &p.holding {
            Holding::ByDocument { .. } => crate::deferred::retained_namespace(store, op)?,
            Holding::ByOrigin => None,
        };
        let relay_namespace = recorded.as_ref().map_or(relay_namespace, Option::as_deref);
        // A frozen drain hold stops its document's read before the next op
        // it has not retained, which stays in the feed. Nothing reruns the
        // drain for it. One of an archived lineage freezes only that lineage:
        // ingress stops each of its updates, and the head's ops route on.
        // A dependency-drain hold still routes later ops, which queue behind
        // it without a bound.
        let frozen = match (&p.holding, crate::hosted::hosted_document(op)) {
            (Holding::ByDocument { .. }, Some(object_id)) if recorded.is_none() => store
                .read_with(|conn| -> Result<Option<crate::HostedHold>, SyncError> {
                    let hold = crate::hosted::queued_released_hold(conn, workspace_id, object_id)?;
                    let Some(crate::HostedHold::ReleasedLineageUnsettled {
                        binding,
                        continuation: crate::ReleasedHoldContinuation::Frozen,
                        ..
                    }) = &hold
                    else {
                        return Ok(None);
                    };
                    if crate::ydoc_apply::names_archived_lineage(conn, binding)? {
                        return Ok(None);
                    }
                    Ok(hold)
                })
                .map_err(local)?
                .map(|hold| (object_id.to_owned(), hold)),
            _ => None,
        };
        let routed = if let Some((object_id, hold)) = frozen {
            p.pass.drain_holds.insert(object_id, hold);
            Err(SyncError::RetryableState {
                reason: crate::hosted::RELEASED_LINEAGE_UNSETTLED,
            })
        } else {
            match p.holding.held_before_routing(store, op)? {
                Some(reason) => Err(SyncError::RetryableState { reason }),
                None => crate::router::apply_replication_envelope_in_batch(
                    store,
                    cache,
                    op,
                    faults,
                    leases,
                    true,
                    relay_namespace,
                    &p.unadmitted_bases,
                    &p.page_reads,
                ),
            }
        };
        let held_for = match routed {
            // Its transaction rolled back; it routes again once its
            // validation completes.
            Err(SyncError::ValidationPending(pending)) => {
                return Err(RelayError::ValidationPending(pending));
            }
            // The read that stops at `op` holds its document with this
            // binding.
            Err(SyncError::ReleasedLineageUnsettled(binding)) => {
                if let Some(object_id) = crate::hosted::hosted_document(op) {
                    p.pass.released.insert(
                        object_id.to_owned(),
                        ((op.origin_id.clone(), op.origin_seq), binding),
                    );
                }
                Err(crate::hosted::RELEASED_LINEAGE_UNSETTLED)
            }
            // A hosted pull no configured host names a feed for cannot
            // queue what it must; it fails rather than stop at this op on
            // every pass.
            Err(SyncError::RetryableState {
                reason: reason @ crate::ydoc_apply::HOSTED_DEFERRAL_UNNAMED,
            }) => return Err(RelayError::Local(reason.to_owned())),
            Err(SyncError::RetryableState { reason }) => Err(reason),
            routed => Ok(routed),
        };
        // A later attempt at the coordinate that answers otherwise leaves
        // no binding for a stop there to take.
        if !matches!(held_for, Err(crate::hosted::RELEASED_LINEAGE_UNSETTLED))
            && let Some(object_id) = crate::hosted::hosted_document(op)
            && p.pass
                .released
                .get(object_id)
                .is_some_and(|(coordinate, _)| {
                    (coordinate.0.as_str(), coordinate.1) == (op.origin_id.as_str(), op.origin_seq)
                })
        {
            p.pass.released.remove(object_id);
        }
        match held_for {
            Err(reason) => {
                p.retryable_refusals.push((index, reason));
                // An origin a conflict holds says which conflict to resolve
                // if its work passes the retention limit.
                if reason == crate::moment_apply::RESOLVE_EXISTING_CONFLICT {
                    let path = op.payload["beforePath"]
                        .as_str()
                        .or(op.payload["path"].as_str());
                    p.conflict_waits
                        .insert(op.origin_id.clone(), path.map(str::to_owned));
                }
                if let Some(key) = key {
                    // While its origin has work retained, a refused op waits
                    // retained too, as when the origin was held whole.
                    let durable = retained_while_held(op, reason)
                        || (matches!(p.holding, Holding::ByOrigin)
                            && origin_keys(&p.durable, &op.origin_id).next().is_some());
                    if durable {
                        p.durable.insert(key.clone());
                    }
                    p.held.insert(key);
                    // Retained now, so the origin's later work on other files
                    // can pass it in this pass.
                    if durable && matches!(p.holding, Holding::ByOrigin) {
                        crate::deferred::retain_waiting(
                            store,
                            identity,
                            None,
                            &[op],
                            &p.conflict_waits,
                            faults,
                        )?;
                    }
                }
                p.still_retryable.push(index);
            }
            Ok(Err(SyncError::SequenceGap))
                if matches!(p.holding, Holding::ByOrigin)
                    && (origin_keys(&p.held, &op.origin_id).next().is_some()
                        || origin_keys(&p.durable, &op.origin_id).next().is_some()) =>
            {
                let key = key.unwrap_or_else(|| op.origin_id.clone());
                Self::hold_behind(store, identity, op, index, key, p, faults)?;
            }
            Ok(Err(error)) => return Err(self.local(error)),
            Ok(Ok(outcome)) => {
                p.made_progress = true;
                p.completed.push(index);
                accumulate_pull_outcome(
                    store,
                    op,
                    p.holding.unready(op),
                    outcome,
                    &mut p.pass,
                    |claims| self.keep_automation_claims(claims),
                )?;
            }
        }
        Ok(())
    }

    pub fn commit_pull_cursor(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        cursor: &RelayCursor,
        faults: &dyn FaultInjector,
        leases: &dyn crate::LeaseProbe,
        now_ms: i64,
    ) -> Result<TxnOutcome<crate::CursorCommit>, RelayError> {
        commit_relay_cursor(store, workspace_id, cursor, faults, leases, now_ms).map_err(local)
    }

    pub fn probe(&self, req: ProbeRequest) -> Result<ProbeResponse, RelayError> {
        validate_identity_request(
            &req.workspace_id,
            &req.replication_epoch,
            &req.stream_identity,
        )?;
        self.transport.probe(req)
    }

    pub fn claim_workspace(
        &self,
        store: &mut EngineStore,
        req: ClaimRequest,
        account_id: Option<&str>,
        faults: &dyn FaultInjector,
    ) -> Result<ClaimResponse, RelayError> {
        if store.is_passive() {
            return Err(local(SyncError::InvalidInput {
                reason: "passive store cannot write to the relay",
            }));
        }
        validate_identity_request(
            &req.workspace_id,
            &req.replication_epoch,
            &req.stream_identity,
        )?;
        // Before the pending state below, which would hold back hosted pushes.
        if store
            .read_with(|conn| crate::hosted::is_hosted(conn, &req.workspace_id))
            .map_err(local)?
        {
            return Err(hosted_feed_only());
        }
        let save = |store: &mut EngineStore, state: Option<&str>, keep_refusal: bool| match store
            .write_with(faults, |tx| {
                // A refused claim stops this replica's sync, which abandons
                // its unfinished ordinary pull.
                let refused = CLAIM_REFUSALS.iter().any(|(code, _)| Some(*code) == state);
                let changed = tx
                    .execute(
                        "UPDATE sync_identity SET \
                     claim_account_id=CASE WHEN ?3 THEN claim_account_id ELSE ?4 END, \
                     claim_state=CASE WHEN ?3 THEN COALESCE(claim_state,?2) ELSE ?2 END, \
                     ordinary_pull_token=CASE WHEN ?5 THEN NULL ELSE ordinary_pull_token END \
                     WHERE workspace_id=?1",
                        params![
                            req.workspace_id,
                            state,
                            keep_refusal,
                            state.and(account_id),
                            refused
                        ],
                    )
                    .map_err(SyncError::persist)?;
                if changed != 1 {
                    return Err(SyncError::CoordinateDiverged);
                }
                Ok(())
            })
            .map_err(local)?
        {
            TxnOutcome::Committed(()) => Ok(()),
            TxnOutcome::Crashed { .. } => Err(local(SyncError::FaultCrash)),
        };
        // A crash or lost response must leave this identity waiting for claim.
        save(store, Some("pending"), true)?;
        let result = self.transport.claim_workspace(req.clone());
        match &result {
            Ok(_) => save(store, None, false)?,
            Err(error) => {
                if let Some((code, _)) = CLAIM_REFUSALS.iter().find(|(_, refusal)| refusal == error)
                {
                    save(store, Some(code), false)?;
                }
            }
        }
        result
    }

    pub fn rotate_epoch(&self, req: EpochRequest) -> Result<EpochResponse, RelayError> {
        validate_identity_request(
            &req.workspace_id,
            &req.replication_epoch,
            &req.stream_identity,
        )?;
        self.transport.rotate_epoch(req)
    }

    pub fn upload_key_envelope(
        &self,
        req: KeyEnvelopeRequest,
    ) -> Result<KeyEnvelopeResponse, RelayError> {
        validate_identity_request(
            &req.workspace_id,
            &req.replication_epoch,
            &req.stream_identity,
        )?;
        if req.envelope_json.is_empty() || req.envelope_json.len() > 16 * 1024 {
            return Err(RelayError::InvalidResponse);
        }
        let response = self.transport.upload_key_envelope(req)?;
        if response.etag.is_empty() {
            return Err(RelayError::InvalidResponse);
        }
        Ok(response)
    }

    pub fn download_key_envelope(
        &self,
        req: KeyEnvelopeDownloadRequest,
    ) -> Result<KeyEnvelopeDownloadResponse, RelayError> {
        validate_identity_request(
            &req.workspace_id,
            &req.replication_epoch,
            &req.stream_identity,
        )?;
        let response = self.transport.download_key_envelope(req)?;
        if response.envelope_json.is_empty()
            || response.envelope_json.len() > 16 * 1024
            || response.etag.is_empty()
        {
            return Err(RelayError::InvalidResponse);
        }
        Ok(response)
    }

    pub fn recover_origin(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        new_origin_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<RecoverResponse, RelayError> {
        crate::model::bounded(new_origin_id, "origin_id must be non-empty and bounded")
            .map_err(local)?;
        // The rebase rewrites this origin's coordinates and resets acks the
        // hosted journal does not keep. A hosted origin is the relay's to name.
        if store
            .read_with(|conn| crate::hosted::is_hosted(conn, workspace_id))
            .map_err(local)?
        {
            return Err(RelayError::HostedRefusal(
                "a hosted replica never rebases its origin",
            ));
        }
        let identity = read_sync_identity(store, workspace_id)
            .map_err(local)?
            .ok_or(RelayError::InvalidResponse)?;
        let mut shared_prefix_length = 0_i64;
        let mut cursor = 0;
        'pages: loop {
            let page = self.transport.pull(PullRequest {
                include_work_references: false,
                reference_after: None,
                workspace_id: workspace_id.to_owned(),
                replication_epoch: identity.replication_epoch.clone(),
                stream_identity: identity.stream_identity.clone(),
                cursor,
                limit: crate::MAX_PULL_OPS,
            })?;
            validate_pull_page(&page, workspace_id, cursor)?;
            for op in page.ops {
                if op.origin_id != identity.origin_id || op.origin_seq < shared_prefix_length {
                    continue;
                }
                if op.origin_seq != shared_prefix_length {
                    break 'pages;
                }
                let local_op = list_replication_ops(
                    store,
                    workspace_id,
                    &identity.origin_id,
                    shared_prefix_length - 1,
                    1,
                )
                .map_err(local)?
                .into_iter()
                .next();
                let Some(local_op) = local_op else {
                    break 'pages;
                };
                if local_op.origin_seq != shared_prefix_length
                    || !relay_op_matches_journal(
                        &local_op.op_kind,
                        &local_op.payload,
                        local_op.recorded_at_ms,
                        &op,
                    )
                    .map_err(local)?
                {
                    break 'pages;
                }
                shared_prefix_length = shared_prefix_length
                    .checked_add(1)
                    .ok_or(RelayError::InvalidResponse)?;
            }
            cursor = page.next_cursor;
            if !page.has_more {
                break;
            }
        }

        let old_origin_id = identity.origin_id;
        let result = store
            .write_with(faults, |tx| {
                let bootstrap_complete =
                    crate::ydoc_origination::can_originate_local_bases_in_tx(tx, workspace_id)?;
                let collision: bool = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM replication_log \
                         WHERE workspace_id=?1 AND origin_id=?2)",
                        params![workspace_id, new_origin_id],
                        |row| row.get(0),
                    )
                    .map_err(SyncError::corrupt)?;
                if collision {
                    return Err(SyncError::CoordinateDiverged);
                }
                let preserved_ops: i64 = tx
                    .query_row(
                        "SELECT COUNT(*) FROM replication_log \
                         WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq>=?3",
                        params![workspace_id, old_origin_id, shared_prefix_length],
                        |row| row.get(0),
                    )
                    .map_err(SyncError::corrupt)?;
                tx.execute(
                    "INSERT INTO replication_log \
                     (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported) \
                     SELECT workspace_id,?1,origin_seq-?2,op_kind,payload_json,recorded_at_ms,0 \
                     FROM replication_log \
                     WHERE workspace_id=?3 AND origin_id=?4 AND origin_seq>=?2 \
                     ORDER BY origin_seq",
                    params![
                        new_origin_id,
                        shared_prefix_length,
                        workspace_id,
                        old_origin_id
                    ],
                )
                .map_err(SyncError::persist)?;
                // These rows name physical replication coordinates, not the
                // operation's logical lineage. Move them with the preserved
                // suffix before deleting its old log rows. Relay positions
                // belonged to the collided origin and must be learned again
                // for the recovered coordinate.
                tx.execute(
                    "UPDATE ydoc_base_relay_candidates
                        SET origin_id=?1,origin_seq=origin_seq-?2
                      WHERE workspace_id=?3 AND origin_id=?4 AND origin_seq>=?2",
                    params![
                        new_origin_id,
                        shared_prefix_length,
                        workspace_id,
                        old_origin_id
                    ],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "UPDATE ydoc_docs
                        SET base_origin_id=?1,base_origin_seq=base_origin_seq-?2,
                            base_relay_seq=NULL,base_relay_confirmed_absent=0
                      WHERE workspace_id=?3 AND base_origin_id=?4
                        AND base_origin_seq>=?2",
                    params![
                        new_origin_id,
                        shared_prefix_length,
                        workspace_id,
                        old_origin_id
                    ],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "UPDATE ydoc_deferred_updates
                        SET origin_id=?1,origin_seq=origin_seq-?2,relay_seq=NULL
                      WHERE workspace_id=?3 AND origin_id=?4 AND origin_seq>=?2",
                    params![
                        new_origin_id,
                        shared_prefix_length,
                        workspace_id,
                        old_origin_id
                    ],
                )
                .map_err(SyncError::persist)?;
                crate::live_audit::rebase_publications(
                    tx, workspace_id, &old_origin_id, shared_prefix_length, new_origin_id,
                )?;
                let affected_chat_lww_cells = rebase_chat_projection_suffix(
                    tx,
                    workspace_id,
                    &old_origin_id,
                    shared_prefix_length,
                    new_origin_id,
                )?;
                tx.execute(
                    "DELETE FROM replication_log \
                     WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq>=?3",
                    params![workspace_id, old_origin_id, shared_prefix_length],
                )
                .map_err(SyncError::persist)?;
                recompute_chat_projection_winners(
                    tx,
                    workspace_id,
                    new_origin_id,
                    &affected_chat_lww_cells,
                )?;
                tx.execute(
                    "UPDATE sync_identity SET origin_id=?1 WHERE workspace_id=?2",
                    params![new_origin_id, workspace_id],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) \
                     VALUES (?1,?2,?3) ON CONFLICT(workspace_id,origin_id) DO UPDATE SET \
                     pushed_seq=excluded.pushed_seq",
                    params![workspace_id, old_origin_id, shared_prefix_length - 1],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "UPDATE replication_peers SET acked_seq=?1 \
                     WHERE workspace_id=?2 AND origin_id=?3 AND acked_seq>?1",
                    params![shared_prefix_length - 1, workspace_id, old_origin_id],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "DELETE FROM sync_relay_push_state WHERE workspace_id=?1 AND origin_id=?2",
                    params![workspace_id, new_origin_id],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "INSERT INTO sync_relay_cursors \
                     (workspace_id,cursor,replication_epoch,stream_identity,bootstrap_complete) \
                     VALUES (?1,'0',?2,?3,?4) ON CONFLICT(workspace_id) DO UPDATE SET \
                     cursor='0',replication_epoch=excluded.replication_epoch, \
                     stream_identity=excluded.stream_identity,bootstrap_complete=excluded.bootstrap_complete",
                    params![workspace_id, identity.replication_epoch, identity.stream_identity, bootstrap_complete],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "DELETE FROM shared_channel_push_state WHERE workspace_id=?1",
                    [workspace_id],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "DELETE FROM share_proposal_push_state WHERE workspace_id=?1",
                    [workspace_id],
                )
                .map_err(SyncError::persist)?;
                // Direct-write marks name this origin's journal positions, which
                // a recovered origin starts over.
                tx.execute(
                    "DELETE FROM share_direct_write_state WHERE workspace_id=?1",
                    [workspace_id],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "DELETE FROM share_direct_write_marks WHERE workspace_id=?1",
                    [workspace_id],
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "DELETE FROM share_direct_write_plan WHERE workspace_id=?1",
                    [workspace_id],
                )
                .map_err(SyncError::persist)?;
                usize::try_from(preserved_ops).map_err(|_| SyncError::CoordinateDiverged)
            })
            .map_err(local)?;
        let preserved_ops = match result {
            TxnOutcome::Committed(preserved_ops) => preserved_ops,
            TxnOutcome::Crashed { .. } => {
                return Err(RelayError::Local("injected-crash".to_owned()));
            }
        };
        Ok(RecoverResponse {
            old_origin_id,
            new_origin_id: new_origin_id.to_owned(),
            shared_prefix_length,
            preserved_ops,
        })
    }

    pub fn pull_shared_channel(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        share_id: &str,
        channel_wire_id: &str,
        faults: &dyn FaultInjector,
    ) -> Result<SharedChannelPullOutcome, RelayError> {
        let identity = read_sync_identity(store, workspace_id).map_err(local)?;
        let mut cursor = crate::read_share_cursor(
            store,
            workspace_id,
            share_id,
            crate::CursorKind::SharedChannel,
        )
        .map_err(local)?;
        let scope_id = format!("channel:{share_id}");
        let reference_after =
            work_reference_page_after(store, workspace_id, &scope_id).map_err(reference_error)?;
        let page = self.transport.shared_channel_pull(SharedChannelRequest {
            include_work_references: true,
            reference_after,
            share_id: share_id.to_owned(),
            channel_wire_id: channel_wire_id.to_owned(),
            origin_id: identity
                .as_ref()
                .map_or_else(String::new, |value| value.origin_id.clone()),
            cursor,
            ops: Vec::new(),
        })?;
        validate_share_page(&page.ops, page.next_cursor, page.has_more, cursor)?;
        let fetched = page.ops.len();
        let own_echo = page.own_origin_id;
        let ops = page.ops;
        cursor = page.next_cursor;

        let boundary = crate::ShareBoundary {
            share_id: share_id.to_owned(),
            surface: crate::ShareSurface::SharedChannel,
            channel_wire_id: Some(channel_wire_id.to_owned()),
            granted: None,
        };
        let mut applied = 0_usize;
        let mut refused = 0_usize;
        let mut rejections = Vec::new();
        let mut skipped = 0_usize;
        for op in ops {
            if own_echo.as_deref() == Some(op.origin_id.as_str()) {
                skipped += 1;
                continue;
            }
            // The shared-CHANNEL lane keeps its bare skip: its outcome carries
            // per-op rejections for the boundary, and a malformed envelope
            // here is reported through `skipped` as it always was.
            let envelope = match share_envelope(workspace_id, op) {
                Ok(envelope) => envelope,
                Err(_) => {
                    skipped += 1;
                    continue;
                }
            };
            match crate::apply_shared_envelope(store, &boundary, &envelope, faults) {
                Ok(outcome) => {
                    let ApplyOutcome {
                        primary,
                        refusals: nested_refusals,
                        sharing_declined,
                    } = outcome;
                    debug_assert!(sharing_declined.is_empty());
                    for refusal in nested_refusals {
                        push_shared_channel_rejection(&mut refused, &mut rejections, refusal)?;
                    }
                    match primary {
                        ApplyDisposition::Applied(claims) => {
                            applied += 1;
                            self.keep_automation_claims(claims);
                        }
                        ApplyDisposition::Refused(refusal) => {
                            push_shared_channel_rejection(&mut refused, &mut rejections, refusal)?;
                        }
                        ApplyDisposition::Skipped => skipped += 1,
                        ApplyDisposition::Crashed { .. } => {
                            return Err(RelayError::Local("injected-crash".to_owned()));
                        }
                    }
                }
                Err(SyncError::ShareBoundaryViolation) => {
                    refused = refused.checked_add(1).ok_or(RelayError::InvalidResponse)?;
                    rejections.push(SharedChannelRejection {
                        origin_id: envelope.origin_id,
                        origin_seq: envelope.origin_seq,
                        op_kind: envelope.op_kind,
                        reason: "share-boundary-violation".to_owned(),
                    });
                }
                // Every other class asks `share_disposition`, which is
                // exhaustive over `SyncError`. This lane keeps no list of its
                // own: a list is a thing to forget, and forgetting one here
                // wedges the pull rather than losing a count.
                Err(error) => match error.share_disposition() {
                    ShareDisposition::Skip => skipped += 1,
                    ShareDisposition::Abort => return Err(self.local(error)),
                },
            }
        }
        let committed = crate::commit_share_cursor(
            store,
            workspace_id,
            &crate::ShareCursor {
                kind: crate::CursorKind::SharedChannel,
                share_id: share_id.to_owned(),
                cursor,
            },
            faults,
        )
        .map_err(local)?;
        if matches!(committed, TxnOutcome::Crashed { .. }) {
            return Err(RelayError::Local("injected-crash".to_owned()));
        }
        if !page.has_more {
            let mappings = received_work_reference_mappings(
                store,
                workspace_id,
                &boundary,
                &page.work_references,
            )?;
            learn_work_reference_page(
                store,
                workspace_id,
                &scope_id,
                &mappings,
                page.next_reference_after.as_deref(),
            )
            .map_err(reference_error)?;
        }
        Ok(SharedChannelPullOutcome {
            fetched,
            has_more: page.has_more || page.reference_has_more,
            applied,
            refused,
            rejections,
            skipped,
            next_cursor: cursor,
        })
    }

    /// Sends this view's posts in a shared channel. A Room's push does what
    /// the write that asked it may: with `withhold` it sets aside each post
    /// not yet sent and sends none, since the Room no longer takes this
    /// person's posts. Each stays as a refusal Notices shows, and no later
    /// push sends it. A post sent without an answer is never set aside: the
    /// relay may hold it. The outcome says where each of `posts`, message ids,
    /// stands, a failed Room push's included.
    #[allow(clippy::too_many_arguments)]
    pub fn push_shared_channel(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        share_id: &str,
        channel_wire_id: &str,
        push: SharedChannelPush,
        posts: &[String],
        faults: &dyn FaultInjector,
    ) -> Result<SharedChannelPushOutcome, RelayError> {
        // A view that never posted has no identity and nothing to send.
        let Some(identity) = read_sync_identity(store, workspace_id).map_err(local)? else {
            return Ok(SharedChannelPushOutcome::default());
        };
        let scope = SharedPushScope::Channel(channel_wire_id);
        let SharedChannelPush::Room { mode, withhold } = push else {
            return self.push_shared_chat(store, workspace_id, share_id, &identity, scope, faults);
        };
        let set_aside = |store: &mut EngineStore| {
            set_unsent_shared_chat_aside(
                store,
                workspace_id,
                share_id,
                &identity,
                scope,
                SHARE_CHAT_WITHHELD,
                faults,
            )
        };
        let mut outcome = match mode {
            RoomPushMode::SetAsideOnly if !withhold => SharedChannelPushOutcome::default(),
            RoomPushMode::UnlessPostsWait
                if message_waits(store, workspace_id, share_id, &identity.origin_id, scope)? =>
            {
                SharedChannelPushOutcome::default()
            }
            _ if withhold => set_aside(store)?,
            _ => {
                match self.push_shared_chat(store, workspace_id, share_id, &identity, scope, faults)
                {
                    Ok(outcome) => outcome,
                    // The Room went read-only or closed since this person's last
                    // check of it.
                    Err(RelayError::ShareReadOnly | RelayError::ShareUnavailable) => {
                        set_aside(store)?
                    }
                    Err(error @ (RelayError::Local(_) | RelayError::ValidationPending(_))) => {
                        return Err(error);
                    }
                    Err(error) => SharedChannelPushOutcome {
                        failed: Some(error),
                        ..SharedChannelPushOutcome::default()
                    },
                }
            }
        };
        outcome.posts =
            shared_post_states(store, workspace_id, share_id, &identity.origin_id, posts)?;
        Ok(outcome)
    }

    /// Send a share view's own posts to the owner, through the share's append
    /// lane: a membership's posts in its Groups and its Comments on the files
    /// it holds, and a live path share's Comments on its files. Only a grant
    /// with Comment or Edit somewhere posts. A view that never posted has no
    /// identity and sends nothing.
    ///
    /// A live path share lowered to View sends nothing: the relay would refuse
    /// the whole push and leave its Comments queued, unsent and unexplained.
    /// Each one not yet sent is set aside instead, without the network, and
    /// Notices tells of it. So is each one the relay refuses because the share
    /// went to View before this view heard of it. A batch sent without an
    /// answer is never set aside, since the relay may hold it. It goes again
    /// first when the share takes Comments, and the relay skips what it holds.
    pub fn push_share_view_groups(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        share_id: &str,
        granted: &crate::ShareGrant,
        faults: &dyn FaultInjector,
    ) -> Result<SharedChannelPushOutcome, RelayError> {
        let comments = granted
            .highest()
            .is_some_and(crate::share::ShareAccess::takes_comments);
        let lowered = matches!(granted.scope, crate::share::ShareScope::Paths(_))
            && granted.version_id.is_none()
            && !comments;
        let scope = match granted.scope {
            crate::share::ShareScope::Workspace if comments || granted.posts_in_some_group() => {
                SharedPushScope::WorkspaceGroups
            }
            crate::share::ShareScope::Paths(_) if granted.version_id.is_none() => {
                SharedPushScope::FileComments
            }
            _ => {
                return Err(local(SyncError::InvalidInput {
                    reason: "only a live share with Comment or Edit somewhere posts",
                }));
            }
        };
        let Some(identity) = read_sync_identity(store, workspace_id).map_err(local)? else {
            return Ok(SharedChannelPushOutcome::default());
        };
        if lowered {
            return set_unsent_shared_chat_aside(
                store,
                workspace_id,
                share_id,
                &identity,
                scope,
                SHARE_COMMENT_LEVEL_LOWERED,
                faults,
            );
        }
        match self.push_shared_chat(store, workspace_id, share_id, &identity, scope, faults) {
            Err(RelayError::ShareReadOnly) if matches!(scope, SharedPushScope::FileComments) => {
                set_unsent_shared_chat_aside(
                    store,
                    workspace_id,
                    share_id,
                    &identity,
                    scope,
                    SHARE_COMMENT_LEVEL_LOWERED,
                    faults,
                )
            }
            pushed => pushed,
        }
    }

    fn push_shared_chat(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        share_id: &str,
        identity: &crate::journal::SyncIdentity,
        scope: SharedPushScope<'_>,
        faults: &dyn FaultInjector,
    ) -> Result<SharedChannelPushOutcome, RelayError> {
        if store.is_passive() {
            return Err(local(SyncError::InvalidInput {
                reason: "passive store cannot write to the relay",
            }));
        }
        let mut state = read_shared_push_state(store, workspace_id, share_id)?;
        let mut pushed = 0_usize;
        let mut set_aside = 0_usize;
        // Every push but a membership's records each batch before it goes: a
        // received canvas's Comments and a Room's posts may be set aside
        // unsent, and none is while the relay may hold it.
        let record = !matches!(scope, SharedPushScope::WorkspaceGroups);
        let own = self
            .continuation
            .take_awaited_share_push(workspace_id, share_id, state);
        if let (Some(unanswered), Some(recorded_dense)) = (state.unanswered, state.dense_seq) {
            let sent = self.resend_unanswered(
                store,
                workspace_id,
                share_id,
                identity,
                scope,
                (state.scanned_seq, recorded_dense),
                (unanswered, own),
                faults,
            )?;
            pushed = sent.pushed;
            set_aside = sent.set_aside;
            state.dense_seq = Some(sent.dense_seq);
        }
        let scanned = state.scanned_seq;
        let mut dense_seq = match state.dense_seq {
            Some(dense_seq) => dense_seq,
            None => {
                let dense_seq = shared_dense_seq_through(
                    store,
                    workspace_id,
                    &identity.origin_id,
                    scope,
                    scanned,
                )?;
                write_shared_push_state(store, workspace_id, share_id, scanned, dense_seq, faults)?;
                dense_seq
            }
        };
        let mut pending = Vec::with_capacity(crate::MAX_PUSH_OPS_PER_BATCH);
        let mut pending_bytes = 0_usize;
        let mut last_scanned = scanned;
        let mut batch_after = scanned;
        let mut after = scanned;
        loop {
            let page = list_replication_ops(
                store,
                workspace_id,
                &identity.origin_id,
                after,
                crate::MAX_PULL_OPS,
            )
            .map_err(local)?;
            let Some(page_last) = page.last().map(|op| op.origin_seq) else {
                break;
            };
            for op in page {
                let eligible = shared_chat_op_allowed(store, workspace_id, scope, &op)?;
                if eligible {
                    dense_seq = dense_seq
                        .checked_add(1)
                        .ok_or(RelayError::InvalidResponse)?;
                }
                if op.origin_seq <= scanned {
                    continue;
                }
                last_scanned = op.origin_seq;
                if eligible {
                    let payload = shared_chat_push_payload(
                        store,
                        workspace_id,
                        scope,
                        &op.op_kind,
                        op.payload,
                    )?;
                    let envelope = ShareReplicationEnvelope {
                        relay_seq: None,
                        origin_id: identity.origin_id.clone(),
                        origin_seq: dense_seq,
                        op_kind: op.op_kind,
                        payload,
                        recorded_at_ms: op.recorded_at_ms,
                    };
                    pending_bytes = pending_bytes.saturating_add(share_op_bytes(&envelope));
                    pending.push((op.origin_seq, envelope));
                }
                // Sent once it reaches the size, so it can pass it by one op:
                // the next op's number depends on this batch's answer.
                if pending.len() == crate::MAX_PUSH_OPS_PER_BATCH
                    || pending_bytes >= MAX_PUSH_BATCH_BYTES
                {
                    let sent = self.send_shared_batch(
                        store,
                        workspace_id,
                        share_id,
                        (batch_after, record),
                        &pending,
                        faults,
                    )?;
                    pushed = pushed
                        .checked_add(sent.pushed)
                        .ok_or(RelayError::InvalidResponse)?;
                    set_aside += sent.set_aside;
                    dense_seq = sent.dense_seq;
                    batch_after = pending.last().map_or(batch_after, |(local, _)| *local);
                    pending.clear();
                    pending_bytes = 0;
                }
            }
            after = page_last;
        }
        if !pending.is_empty() {
            let sent = self.send_shared_batch(
                store,
                workspace_id,
                share_id,
                (batch_after, record),
                &pending,
                faults,
            )?;
            pushed = pushed
                .checked_add(sent.pushed)
                .ok_or(RelayError::InvalidResponse)?;
            set_aside += sent.set_aside;
            dense_seq = sent.dense_seq;
        }
        write_shared_push_state(
            store,
            workspace_id,
            share_id,
            last_scanned,
            dense_seq,
            faults,
        )?;
        Ok(SharedChannelPushOutcome {
            pushed,
            set_aside,
            ..SharedChannelPushOutcome::default()
        })
    }

    /// Sends one batch of chat ops, each paired with its local sequence, and
    /// records how far the push got. The relay refuses a whole batch for one
    /// op it won't take, such as a comment on a file the owner deleted. Then
    /// the ops go one at a time, and each one the relay refuses is set aside
    /// as a refusal, so it holds back no later op. A refused op takes no
    /// relay sequence, so the ops after it stay dense. A batch too large for
    /// the server or a proxy goes one op at a time too.
    ///
    /// With `record`, for any push but a membership's, the push moves past
    /// the batch and records it as unanswered in one write before it goes,
    /// from `after`, the scan position before it. An answer, which means the
    /// relay stored nothing, puts the push back before the batch. No answer
    /// keeps the record for the next push at Comment. A send the transport
    /// answers on the request's next run stays this request's own until then.
    fn send_shared_batch(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        share_id: &str,
        (after, record): (i64, bool),
        batch: &[(i64, ShareReplicationEnvelope)],
        faults: &dyn FaultInjector,
    ) -> Result<SharedBatchSent, RelayError> {
        let (Some((_, first)), Some((last_local, last))) = (batch.first(), batch.last()) else {
            return Err(RelayError::InvalidResponse);
        };
        let unanswered = UnansweredBatch {
            after,
            through: *last_local,
            dense: first.origin_seq - 1,
        };
        if record {
            write_shared_push_record(
                store,
                workspace_id,
                share_id,
                *last_local,
                last.origin_seq,
                Some(unanswered),
                None,
                faults,
            )?;
        }
        match self.send_shared_ops(share_id, batch.iter().map(|(_, op)| op.clone()).collect()) {
            Ok(pushed) => {
                write_shared_push_record(
                    store,
                    workspace_id,
                    share_id,
                    *last_local,
                    last.origin_seq,
                    None,
                    None,
                    faults,
                )?;
                return Ok(SharedBatchSent {
                    pushed,
                    set_aside: 0,
                    dense_seq: last.origin_seq,
                });
            }
            Err(RelayError::ShareOperationRejected) => {}
            Err(RelayError::PayloadTooLarge) if batch.len() > 1 => {}
            Err(error) => {
                if record {
                    if self.transport.request_pending() {
                        self.continuation.await_share_push(
                            workspace_id,
                            share_id,
                            (*last_local, last.origin_seq, unanswered),
                            false,
                        );
                    } else if !relay_may_hold_push(&error) {
                        write_shared_push_record(
                            store,
                            workspace_id,
                            share_id,
                            after,
                            unanswered.dense,
                            None,
                            None,
                            faults,
                        )?;
                    }
                }
                return Err(error);
            }
        }
        let held = record.then_some(HeldBatch {
            scanned_seq: *last_local,
            dense_seq: last.origin_seq,
            unanswered,
            send: RecordedSend::Own { awaited: false },
        });
        self.send_shared_ops_singly(store, workspace_id, share_id, batch, held, faults)
    }

    /// Sends the ops of a batch that went without an answer again, before
    /// anything newer: the same ops under the same relay sequences.
    /// The relay skips the ones it already holds. Any other answer says
    /// nothing of the earlier send, so the record stays, and a share lowered
    /// to View still never sets these aside. The scan position never moves
    /// back, past the posts set aside since.
    ///
    /// With `own`, only this request sent them, in its last run, as one batch
    /// or with `Some(true)` one op at a time, and the transport holds that
    /// answer. It is then the only answer they had, as for a fresh batch.
    #[allow(clippy::too_many_arguments)]
    fn resend_unanswered(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        share_id: &str,
        identity: &crate::journal::SyncIdentity,
        scope: SharedPushScope<'_>,
        (scanned_seq, recorded_dense): (i64, i64),
        (unanswered, own): (UnansweredBatch, Option<bool>),
        faults: &dyn FaultInjector,
    ) -> Result<SharedBatchSent, RelayError> {
        let mut batch = Vec::new();
        let mut dense_seq = unanswered.dense;
        let mut after = unanswered.after;
        'pages: loop {
            let page = list_replication_ops(
                store,
                workspace_id,
                &identity.origin_id,
                after,
                crate::MAX_PULL_OPS,
            )
            .map_err(local)?;
            let Some(page_last) = page.last().map(|op| op.origin_seq) else {
                break;
            };
            for op in page {
                if op.origin_seq > unanswered.through {
                    break 'pages;
                }
                if !shared_chat_op_allowed(store, workspace_id, scope, &op)? {
                    continue;
                }
                dense_seq = dense_seq
                    .checked_add(1)
                    .ok_or(RelayError::InvalidResponse)?;
                let payload =
                    shared_chat_push_payload(store, workspace_id, scope, &op.op_kind, op.payload)?;
                batch.push((
                    op.origin_seq,
                    ShareReplicationEnvelope {
                        relay_seq: None,
                        origin_id: identity.origin_id.clone(),
                        origin_seq: dense_seq,
                        op_kind: op.op_kind,
                        payload,
                        recorded_at_ms: op.recorded_at_ms,
                    },
                ));
            }
            after = page_last;
        }
        if batch.is_empty() {
            // None of it is a comment here any more, so none of it goes
            // again, and the push numbers on from before it, as a push did
            // before it recorded such a batch.
            write_shared_push_record(
                store,
                workspace_id,
                share_id,
                scanned_seq,
                unanswered.dense,
                None,
                None,
                faults,
            )?;
            return Ok(SharedBatchSent {
                pushed: 0,
                set_aside: 0,
                dense_seq: unanswered.dense,
            });
        }
        let mut send = match own {
            Some(_) => RecordedSend::Own { awaited: true },
            None => RecordedSend::Unanswered,
        };
        // Its own go as they went, to meet their answer. An earlier version
        // recorded batches of any size, and one too large for a slow link
        // would never get through whole.
        let whole = match own {
            Some(singly) => !singly,
            None => {
                batch.len() <= crate::MAX_PUSH_OPS_PER_BATCH
                    && batch
                        .split_last()
                        .is_none_or(|(_, before)| share_batch_bytes(before) < MAX_PUSH_BATCH_BYTES)
            }
        };
        if whole {
            match self.send_shared_ops(share_id, batch.iter().map(|(_, op)| op.clone()).collect()) {
                Ok(pushed) => {
                    write_shared_push_record(
                        store,
                        workspace_id,
                        share_id,
                        scanned_seq,
                        dense_seq,
                        None,
                        None,
                        faults,
                    )?;
                    return Ok(SharedBatchSent {
                        pushed,
                        set_aside: 0,
                        dense_seq,
                    });
                }
                Err(refused)
                    if refused == RelayError::ShareOperationRejected
                        || (refused == RelayError::PayloadTooLarge && batch.len() > 1) =>
                {
                    if own.is_some() {
                        send = RecordedSend::Own { awaited: false };
                    }
                }
                Err(error) => {
                    // Only this request sent them, so an answer means the
                    // relay stored none. A send the transport holds no
                    // answer for leaves the last run's unread: it stays.
                    if own.is_some()
                        && !self.transport.request_pending()
                        && !relay_may_hold_push(&error)
                    {
                        write_shared_push_record(
                            store,
                            workspace_id,
                            share_id,
                            unanswered.after,
                            unanswered.dense,
                            None,
                            None,
                            faults,
                        )?;
                    }
                    return Err(error);
                }
            }
        }
        let held = HeldBatch {
            scanned_seq,
            dense_seq: recorded_dense,
            unanswered,
            send,
        };
        self.send_shared_ops_singly(store, workspace_id, share_id, &batch, Some(held), faults)
    }

    /// Sends a batch that didn't go whole one op at a time. Each op the
    /// relay refuses is set aside and takes no relay sequence.
    ///
    /// With `held`, the batch is recorded as unanswered. Each op's outcome
    /// moves the record past it in the same write that sets it aside. The
    /// scan position stays where the record put it.
    fn send_shared_ops_singly(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        share_id: &str,
        batch: &[(i64, ShareReplicationEnvelope)],
        held: Option<HeldBatch>,
        faults: &dyn FaultInjector,
    ) -> Result<SharedBatchSent, RelayError> {
        let Some((_, first)) = batch.first() else {
            return Err(RelayError::InvalidResponse);
        };
        let mut sent = SharedBatchSent {
            pushed: 0,
            set_aside: 0,
            dense_seq: first.origin_seq - 1,
        };
        let mut settled = held.map_or(-1, |held| held.unanswered.after);
        let mut recorded = held.map(|held| held.unanswered);
        let mut awaited = held.is_some_and(|held| held.send == RecordedSend::Own { awaited: true });
        for (index, (local_seq, op)) in batch.iter().enumerate() {
            let origin_seq = sent
                .dense_seq
                .checked_add(1)
                .ok_or(RelayError::InvalidResponse)?;
            let refused = match self.send_shared_ops(
                share_id,
                vec![ShareReplicationEnvelope {
                    origin_seq,
                    ..op.clone()
                }],
            ) {
                Ok(pushed) => {
                    sent.pushed += pushed;
                    sent.dense_seq = origin_seq;
                    false
                }
                Err(RelayError::ShareOperationRejected) => {
                    sent.set_aside += 1;
                    true
                }
                Err(error) => {
                    // A batch only this request sent reached the relay only
                    // in the sends it answered, so the rest goes again from
                    // here. A send answered on the next run stays its own
                    // until then, unless this run found no answer it awaited.
                    if let (Some(held), Some(recorded)) = (held, recorded)
                        && held.send != RecordedSend::Unanswered
                    {
                        if self.transport.request_pending() {
                            if !awaited {
                                self.continuation.await_share_push(
                                    workspace_id,
                                    share_id,
                                    (held.scanned_seq, held.dense_seq, recorded),
                                    true,
                                );
                            }
                        } else if !relay_may_hold_push(&error) {
                            write_shared_push_record(
                                store,
                                workspace_id,
                                share_id,
                                settled,
                                sent.dense_seq,
                                None,
                                None,
                                faults,
                            )?;
                        }
                    }
                    return Err(error);
                }
            };
            awaited = false;
            match held {
                Some(held) => {
                    let rest = (index + 1 < batch.len()).then_some(UnansweredBatch {
                        after: *local_seq,
                        through: held.unanswered.through,
                        dense: sent.dense_seq,
                    });
                    recorded = rest;
                    write_shared_push_record(
                        store,
                        workspace_id,
                        share_id,
                        held.scanned_seq,
                        if rest.is_some() {
                            held.dense_seq
                        } else {
                            sent.dense_seq
                        },
                        rest,
                        refused.then_some((op.origin_id.as_str(), *local_seq, op.op_kind.as_str())),
                        faults,
                    )?;
                }
                None => {
                    if refused {
                        set_shared_op_aside(
                            store,
                            workspace_id,
                            &op.origin_id,
                            *local_seq,
                            &op.op_kind,
                            faults,
                        )?;
                    }
                    write_shared_push_state(
                        store,
                        workspace_id,
                        share_id,
                        *local_seq,
                        sent.dense_seq,
                        faults,
                    )?;
                }
            }
            settled = *local_seq;
        }
        Ok(sent)
    }

    fn send_shared_ops(
        &self,
        share_id: &str,
        ops: Vec<ShareReplicationEnvelope>,
    ) -> Result<usize, RelayError> {
        let Some(origin_id) = ops.first().map(|op| op.origin_id.clone()) else {
            return Err(RelayError::InvalidResponse);
        };
        let count = ops.len();
        let push = self.transport.share_log_push(ShareLogPushRequest {
            share_id: share_id.to_owned(),
            origin_id,
            ops,
        })?;
        validate_share_push_response(&push, count)?;
        Ok(push.inserted)
    }

    /// Offer this replica's own edits to a received file share back to the
    /// granter, as one proposal the granter reads and then accepts or declines.
    ///
    /// The scan is bounded at the submit moment: the journal's high-water mark
    /// for this origin is read once, before the first page, and edits made
    /// after it wait for the next submit. That integer is what makes one
    /// submit one coherent unit rather than a debounce tick.
    ///
    /// `scanned_seq` advances only after the relay has accepted the submit, so
    /// a failed submit re-offers the same changes rather than losing them.
    ///
    /// One submit carries at most `MAX_SHARE_PROPOSAL_OPS` changes. The scan
    /// stops at that bound instead of failing after it, and records the
    /// journal position it stopped at, so the rest travels in the next submit.
    /// `more_pending` on the outcome says a further submit has more to offer.
    #[allow(clippy::too_many_arguments)]
    pub fn submit_share_proposal(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        share_id: &str,
        granted: &crate::ShareGrant,
        submit_id: &str,
        faults: &dyn FaultInjector,
        max_read_bytes: usize,
    ) -> Result<ShareProposalSubmitOutcome, RelayError> {
        if store.is_passive() {
            return Err(local(SyncError::InvalidInput {
                reason: "passive store cannot write to the relay",
            }));
        }
        // The PINNED level is read here rather than trusted from the relay's
        // own refusal. A recipient offers nothing it was not granted, so a
        // View or Comment share never contacts the relay at all. A membership
        // offers once it has Edit somewhere.
        if granted.highest() != Some(crate::ShareAccess::Edit) {
            return Ok(ShareProposalSubmitOutcome::default());
        }
        let identity = read_sync_identity(store, workspace_id)
            .map_err(local)?
            .ok_or(RelayError::InvalidResponse)?;
        let scanned = read_share_proposal_scan_position(store, workspace_id, share_id)?;
        let submit_through =
            local_max_origin_seq(store, workspace_id, &identity.origin_id).map_err(local)?;
        // A change the direct lane already wrote to the granter's files is
        // not offered again. Its later edits are, based on what it wrote. A
        // file a direct write still carries stops the scan, so this position
        // never passes a change the relay may yet refuse.
        let skips = ScanSkips {
            settled: read_direct_write_marks(store, workspace_id, share_id)?
                .into_iter()
                .filter(|(_, mark)| mark.delivered_through >= 0)
                .map(|(object_id, mark)| (object_id, mark.delivered_through))
                .collect(),
            stop_at: read_direct_write_open_objects(store, workspace_id, share_id)?,
        };
        let scan = collect_share_proposal_changes(
            store,
            workspace_id,
            granted,
            &identity.origin_id,
            scanned,
            submit_through,
            max_read_bytes,
            &skips,
        )?;
        let mut changes: Vec<ShareProposalChange> =
            scan.changes.into_iter().map(|net| net.change).collect();
        if changes.is_empty() {
            // Nothing to offer, but this window is read. Recording it keeps
            // the next submit from re-reading ops it already decided about.
            write_share_proposal_scan_position(
                store,
                workspace_id,
                share_id,
                scan.scanned_through,
                faults,
            )?;
            return Ok(ShareProposalSubmitOutcome {
                skipped_outside_share: scan.skipped_outside_share,
                more_pending: scan.more_pending,
                ..ShareProposalSubmitOutcome::default()
            });
        }
        self.upload_proposed_blobs(store, share_id, &mut changes, &mut BTreeMap::new())?;
        let response = self
            .transport
            .share_proposal_submit(ShareProposalSubmitRequest {
                share_id: share_id.to_owned(),
                submit_id: submit_id.to_owned(),
                ops: changes.clone(),
            })?;
        if response.proposal_id.is_empty() || response.ops != changes.len() {
            return Err(RelayError::InvalidResponse);
        }
        write_share_proposal_scan_position(
            store,
            workspace_id,
            share_id,
            scan.scanned_through,
            faults,
        )?;
        Ok(ShareProposalSubmitOutcome {
            submitted: changes.len(),
            proposal_id: Some(response.proposal_id),
            skipped_outside_share: scan.skipped_outside_share,
            more_pending: scan.more_pending,
        })
    }

    /// Upload the after-blob of every change that names one, before the submit
    /// that references it. The relay takes only blobs this person uploaded, and
    /// refuses any other whether or not it holds them, so every blob is sent
    /// and content travels first — the ordering the owner's own drain uses.
    ///
    /// The blob is also where a missing byte length comes from. A moment whose
    /// stored `payloadAfterByteLength` is null would otherwise be offered with
    /// a length nobody measured, and the relay writes that number into the
    /// granter's own moment at accept.
    ///
    /// `uploaded` holds the blobs already sent in this operation, with their
    /// byte lengths, so a blob several changes name travels once.
    fn upload_proposed_blobs(
        &self,
        store: &EngineStore,
        share_id: &str,
        changes: &mut [ShareProposalChange],
        uploaded: &mut BTreeMap<String, i64>,
    ) -> Result<(), RelayError> {
        for change in changes {
            let Some(sha256) = change.after_blob_sha256.clone() else {
                continue;
            };
            let byte_length = match uploaded.get(&sha256) {
                Some(byte_length) => *byte_length,
                None => {
                    let kind = if change.after_content_kind.as_deref() == Some("binary") {
                        BlobKind::Binary
                    } else {
                        BlobKind::Text
                    };
                    let bytes =
                        local_blob_bytes(store, &sha256, kind)?.ok_or(RelayError::BlobMissing)?;
                    let byte_length =
                        i64::try_from(bytes.len()).map_err(|_| RelayError::BlobInvalid)?;
                    self.transport.share_blob_upload(ShareBlobUploadRequest {
                        share_id: share_id.to_owned(),
                        sha256: sha256.clone(),
                        bytes,
                    })?;
                    uploaded.insert(sha256, byte_length);
                    byte_length
                }
            };
            if change.after_byte_length.is_none() {
                change.after_byte_length = Some(byte_length);
            }
        }
        Ok(())
    }

    /// Pull one page of a received share. A page that holds operations is
    /// applied only when it is the first page the call reads. Pages that hold
    /// nothing are read past in the same call, up to
    /// `MAX_SHARE_LOG_PAGES_PER_PULL` of them and for no longer than
    /// `SHARE_LOG_EMPTY_PAGES_BUDGET`, and the call then answers with the last
    /// of them, so the page that holds operations gets a call, and a
    /// deadline, of its own.
    ///
    /// `granted` is the selector the relay stated for this share, pinned by
    /// the recipient on first read, and it is enforced against every inbound
    /// op. The relay selects the page, but the relay is not trusted to select
    /// it honestly: an op addressing a path outside the pinned selector — or
    /// claiming a version it does not grant — is skipped before replay, so
    /// its blob is never requested. There is no unscoped pull: the grant is
    /// required, and one that selects nothing admits nothing.
    ///
    /// A membership's page that marks a move across the edge of its reach
    /// applies nothing, as one under another reach does, and reports
    /// `stopped_at_move`: the copy may hold History of the moved file that the
    /// relay no longer serves. The relay selects each object by what the reach
    /// serves when it reads the page, so a move marked at or below the log's
    /// head that the copy's first page named is already in what every page of
    /// that pull reads, and applies. The store keeps that head
    /// (`share_view_fences`), written before the first page applies. Only a
    /// page read at cursor 0 with no head stored is that first page. A copy
    /// that has a cursor but no head stops at any marked move.
    ///
    /// A page whose head is below the stored one was read before the page
    /// that stored it, as when two pulls of one share overlap. It may hold
    /// History of a file whose move an applied page already marked, so it
    /// stops too.
    ///
    /// A pull that stops partway is not synced here. Whoever finds its
    /// in-flight marker syncs the store before it writes files.
    pub fn pull_share_view(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        share_id: &str,
        granted: &crate::ShareGrant,
        faults: &dyn FaultInjector,
    ) -> Result<ShareViewPullOutcome, RelayError> {
        let mut cursor =
            crate::read_share_cursor(store, workspace_id, share_id, crate::CursorKind::ShareView)
                .map_err(local)?;
        let log = crate::share_comments::ShareLog {
            workspace_id,
            share_id,
            faults,
        };
        let read = log.open(store).map_err(local)?;
        let scope_id = format!("view:{share_id}");
        let reference_after =
            work_reference_page_after(store, workspace_id, &scope_id).map_err(reference_error)?;
        let starting_cursor = cursor;
        let mut pages_read = 0;
        let mut empty_page_before = None;
        self.continuation
            .reads_share_log_page(share_id, starting_cursor, 1);
        let page = loop {
            let page = self.transport.share_view_pull(ShareViewRequest {
                include_work_references: true,
                reference_after: reference_after.clone(),
                share_id: share_id.to_owned(),
                cursor,
                limit: crate::model::MAX_PULL_OPS_PER_PASS,
            })?;
            validate_share_page(&page.ops, page.next_cursor, page.has_more, cursor)?;
            pages_read += 1;
            if !page.ops.is_empty() {
                let Some((empty_page_cursor, empty_page)) = empty_page_before.take() else {
                    break page;
                };
                cursor = empty_page_cursor;
                break empty_page;
            }
            if !page.has_more
                || pages_read == MAX_SHARE_LOG_PAGES_PER_PULL
                || !self.continuation.reads_share_log_page(
                    share_id,
                    starting_cursor,
                    pages_read + 1,
                )
            {
                break page;
            }
            let next_cursor = page.next_cursor;
            empty_page_before = Some((cursor, page));
            cursor = next_cursor;
        };
        // The relay selected this page under the member's reach at its own
        // signatures. A page selected under another reach than the one stored
        // here applies nothing, whether the levels or the visible paths moved,
        // and nor does one that marks a move the copy can't take in place.
        if let Some(known) = &granted.reach {
            let Some(served) = page.reach_signatures else {
                return Err(RelayError::InvalidResponse);
            };
            // Read after the page: the actor runs one store operation at a
            // time, so no other pull can store a head between this read and
            // the write below.
            let fence = crate::cursor::read_share_view_fence(store, workspace_id, share_id)
                .map_err(local)?;
            // A pull that read on past empty pages still started where it began.
            let from_start = starting_cursor == 0 && fence.is_none();
            let stopped_at_move = match fence {
                Some(fence) => {
                    served.log_head < fence || served.newest_move.is_some_and(|seq| seq > fence)
                }
                None => !from_start && served.newest_move.is_some(),
            };
            if served.signature != known.signature
                || served.visibility_signature != known.visibility_signature
                || stopped_at_move
            {
                return Ok(ShareViewPullOutcome {
                    fetched: 0,
                    has_more: false,
                    applied: 0,
                    skipped: 0,
                    refusals: Vec::new(),
                    changed_paths: Vec::new(),
                    pending_cursor: crate::ShareCursor {
                        kind: crate::CursorKind::ShareView,
                        share_id: share_id.to_owned(),
                        cursor: starting_cursor,
                    },
                    goes_back: false,
                    reach_changed: Some(served),
                    stopped_at_move,
                });
            }
            if from_start {
                match crate::cursor::record_share_view_fence(
                    store,
                    workspace_id,
                    share_id,
                    served.log_head,
                    faults,
                )
                .map_err(local)?
                {
                    TxnOutcome::Committed(()) => {}
                    TxnOutcome::Crashed { .. } => {
                        return Err(RelayError::Local("injected-crash".to_owned()));
                    }
                }
            }
        }
        let fetched = page.ops.len();
        let ops = page.ops;
        // The cursor this page was fetched at, kept for the ops that carry no
        // usable coordinate of their own. See `page_position_origin`.
        let page_cursor = cursor;
        cursor = page.next_cursor;
        let boundary = crate::ShareBoundary {
            share_id: share_id.to_owned(),
            surface: crate::ShareSurface::ShareView,
            channel_wire_id: None,
            granted: Some(granted.clone()),
        };
        let mut applied = 0_usize;
        let mut skipped = 0_usize;
        let mut refusals = Vec::new();
        let mut changed = BTreeMap::<String, ShareViewChangedPath>::new();
        let mut page_blob_refusals = self
            .continuation
            .share_page_blob_refusals(share_id, page_cursor);
        // The coordinate before the envelope is built: a malformed op the
        // engine will not apply still commits the cursor past itself, and
        // when its origin coordinate is usable there is an identity to
        // attach the reason to. Only an op with no usable coordinate is a
        // bare skip — that one genuinely has nothing to record.
        let ops = ops
            .into_iter()
            .map(|op| (usable_coordinate(&op), share_envelope(workspace_id, op)))
            .collect::<Vec<_>>();
        let mut blobs = ShareBlobBatches::plan(
            share_id,
            &boundary,
            ops.iter()
                .filter_map(|(_, envelope)| envelope.as_ref().ok())
                .filter(|envelope| !read.holds(envelope)),
        );
        for (index, (coordinate, envelope)) in ops.into_iter().enumerate() {
            let envelope = match envelope {
                Ok(envelope) => envelope,
                Err(ShareEnvelopeError { op_kind, cause }) => {
                    skipped += 1;
                    // An op whose own coordinate is unusable is filed under
                    // its POSITION in the page instead. Its cursor commits
                    // past it either way, so "no identity" cannot mean "no
                    // durable record" — that would lose exactly the ops least
                    // able to identify themselves.
                    let (origin_id, origin_seq) =
                        coordinate.unwrap_or_else(|| page_position_origin(page_cursor, index));
                    refusals.push(ShareViewRefusal::new(
                        origin_id,
                        origin_seq,
                        &op_kind,
                        cause.code(),
                        cause.detail,
                    ));
                    continue;
                }
            };
            if envelope.op_kind == BOOTSTRAP_OP_KIND {
                skipped += 1;
                continue;
            }
            let takes = log
                .takes(store, read, &boundary, &envelope)
                .map_err(local)?;
            let Some(late) = takes else {
                skipped += 1;
                continue;
            };
            match crate::share::apply_shared(store, &boundary, &envelope, late, faults) {
                Ok(outcome) => {
                    let ApplyOutcome {
                        primary,
                        refusals: nested_refusals,
                        sharing_declined,
                    } = outcome;
                    refusals.extend(nested_refusals.into_iter().map(ShareViewRefusal::from));
                    debug_assert!(sharing_declined.is_empty());
                    match primary {
                        ApplyDisposition::Applied(claims) => self.keep_automation_claims(claims),
                        ApplyDisposition::Refused(refusal) => {
                            // The shared journal renumbers operations on this copy.
                            // A primary refusal identifies the source operation.
                            refusals.push(ShareViewRefusal::new(
                                envelope.origin_id,
                                envelope.origin_seq,
                                &envelope.op_kind,
                                refusal.reason.code(),
                                refusal.reason.message().to_owned(),
                            ));
                            skipped += 1;
                            continue;
                        }
                        ApplyDisposition::Skipped => {
                            skipped += 1;
                            continue;
                        }
                        ApplyDisposition::Crashed { .. } => {
                            return Err(RelayError::Local("injected-crash".to_owned()));
                        }
                    }
                }
                Err(error) => match error.share_disposition() {
                    // Skip and continue: one op the relay should not have
                    // served must not wedge the share. The reason travels with
                    // the outcome so the skip is visible rather than silent.
                    ShareDisposition::Skip => {
                        skipped += 1;
                        refusals.push(ShareViewRefusal::new(
                            envelope.origin_id,
                            envelope.origin_seq,
                            &envelope.op_kind,
                            error.code(),
                            error.to_string(),
                        ));
                        continue;
                    }
                    ShareDisposition::Abort => return Err(self.local(error)),
                },
            }
            // A chat op is fully applied by the boundary above —
            // it has no file to materialize, no blob to fetch, and no path to
            // report as changed. `replay_share_view_op` is the FILE replay,
            // and running it for a chat op would ensure a version and then
            // fall through every branch for nothing.
            if envelope.op_kind.starts_with("chat.") {
                applied += 1;
                continue;
            }
            let mut replay = ShareViewReplayContext {
                transport: &self.transport,
                store,
                workspace_id,
                share_id,
                faults,
                applied: &mut applied,
                skipped: &mut skipped,
                refusals: &mut refusals,
                changed: &mut changed,
                blob_refusals: &mut page_blob_refusals.refused,
                blobs: &mut blobs,
            };
            // Replay refusals are recorded inside, one per refused blob, by
            // `refuse_replay_unit`. What reaches here is only what must abort.
            replay_share_view_op(&mut replay, &envelope)?;
        }
        let mut back = None;
        if !page.has_more {
            let mappings = received_work_reference_mappings(
                store,
                workspace_id,
                &boundary,
                &page.work_references,
            )?;
            learn_work_reference_page(
                store,
                workspace_id,
                &scope_id,
                &mappings,
                page.next_reference_after.as_deref(),
            )
            .map_err(reference_error)?;
            if !page.reference_has_more {
                back = log.at_end(store, read, cursor).map_err(local)?;
            }
        }
        if applied > 0 || !changed.is_empty() {
            make_pull_durable(store, workspace_id, faults)?;
        }
        Ok(ShareViewPullOutcome {
            fetched,
            has_more: page.has_more || page.reference_has_more || back.is_some(),
            applied,
            skipped,
            refusals,
            changed_paths: page_order(changed.into_values(), |change| change.operation),
            pending_cursor: crate::ShareCursor {
                kind: crate::CursorKind::ShareView,
                share_id: share_id.to_owned(),
                cursor: back.unwrap_or(cursor),
            },
            goes_back: back.is_some(),
            reach_changed: None,
            stopped_at_move: false,
        })
    }

    pub fn commit_share_view_cursor(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        cursor: &crate::ShareCursor,
        faults: &dyn FaultInjector,
    ) -> Result<TxnOutcome<()>, RelayError> {
        if cursor.kind != crate::CursorKind::ShareView {
            return Err(RelayError::InvalidResponse);
        }
        let log = crate::share_comments::ShareLog {
            workspace_id,
            share_id: &cursor.share_id,
            faults,
        };
        if log.goes_back(store, cursor.cursor).map_err(local)? {
            return Ok(TxnOutcome::Committed(()));
        }
        crate::commit_share_cursor(store, workspace_id, cursor, faults).map_err(local)
    }

    fn upload_push_prefix(
        &self,
        store: &EngineStore,
        workspace_id: &str,
        identity: &crate::SyncIdentity,
        page: &mut PreparedPushPage,
        prepare_until: std::time::Instant,
        content: &mut crate::large_file_upload::RelayContent,
    ) -> Result<usize, RelayError> {
        let ops = &page.ops[..page.prefix.allowed_ops];
        let missing = &mut page.missing;
        while let Some(chunk) = page.inventory.front() {
            let response = self.transport.blobs_have(BlobHaveRequest {
                workspace_id: workspace_id.to_owned(),
                replication_epoch: identity.replication_epoch.clone(),
                stream_identity: identity.stream_identity.clone(),
                sha256s: chunk.clone(),
            })?;
            let returned = response.validated_missing(chunk)?;
            content
                .blobs
                .extend(chunk.iter().filter(|sha| !returned.contains(sha)).cloned());
            missing.extend(response.missing);
            page.inventory.pop_front();
        }
        missing.retain(|sha| !content.blobs.contains(sha));
        while page.uploaded_ops < ops.len() {
            let out_of_time = std::time::Instant::now() >= prepare_until;
            let width = if out_of_time {
                1
            } else {
                MAX_BLOB_UPLOAD_BATCH
            };
            let mut end = (page.uploaded_ops + width).min(ops.len());
            let batch = &ops[page.uploaded_ops..end];
            let in_parts =
                crate::large_file_upload::file_in_parts(store, workspace_id, batch, missing)?;
            // The relay lost a large file since it was published, or it is
            // another relay. It keeps the parts it gets for the next push.
            if let Some((0, file, sha256)) = in_parts {
                // Out of time, what comes before the file goes without it.
                let is_sent = !(out_of_time && page.uploaded_ops > 0)
                    && self.upload_file_parts(
                        store,
                        identity,
                        &file,
                        &sha256,
                        prepare_until,
                        content,
                    )?;
                if !is_sent {
                    break;
                }
                missing.remove(&sha256);
                content.blobs.insert(sha256);
                continue;
            }
            // What comes before a large file goes first.
            if let Some((before, ..)) = in_parts {
                end = page.uploaded_ops + before;
            }
            let batch = &ops[page.uploaded_ops..end];
            let mut uploads = Vec::new();
            let mut upload_bytes = 0;
            // In the order of the changes, so that a large file holds up only the
            // changes from its own on.
            let mut wanted: Vec<String> = Vec::new();
            for op in batch {
                let refs = collect_blob_refs(std::slice::from_ref(op))?.into_keys();
                wanted.extend(refs.filter(|sha256| missing.contains(sha256)));
            }
            if out_of_time && page.uploaded_ops > 0 && !wanted.is_empty() {
                break;
            }
            'blobs: for sha256 in &wanted {
                if uploads
                    .iter()
                    .any(|upload: &BlobUploadRequest| upload.sha256 == *sha256)
                {
                    continue;
                }
                let mut bytes = None;
                let kinds = page
                    .blob_refs
                    .get(sha256)
                    .ok_or(RelayError::InvalidResponse)?;
                for kind in kinds {
                    if !uploads.is_empty()
                        && local_blob_length(store, sha256, *kind, false)?.is_some_and(|length| {
                            length > MAX_BLOB_UPLOAD_BATCH_BYTES - upload_bytes
                        })
                    {
                        break 'blobs;
                    }
                    if let Some(local) = local_blob_bytes(store, sha256, *kind)? {
                        bytes = Some(local);
                        break;
                    }
                }
                let bytes = bytes.ok_or(RelayError::BlobInvalid)?;
                upload_bytes += bytes.len();
                uploads.push(BlobUploadRequest {
                    workspace_id: workspace_id.to_owned(),
                    replication_epoch: identity.replication_epoch.clone(),
                    stream_identity: identity.stream_identity.clone(),
                    sha256: sha256.clone(),
                    bytes,
                });
                if uploads.len() == MAX_BLOB_UPLOAD_BATCH
                    || upload_bytes >= MAX_BLOB_UPLOAD_BATCH_BYTES
                {
                    break;
                }
            }
            if !uploads.is_empty() {
                let uploaded = uploads
                    .iter()
                    .map(|upload| upload.sha256.clone())
                    .collect::<Vec<_>>();
                self.transport.upload_blobs(uploads)?;
                for sha in uploaded {
                    missing.remove(&sha);
                    content.blobs.insert(sha);
                }
                continue;
            }
            page.uploaded_ops = end;
        }
        Ok(page.uploaded_ops)
    }

    fn hydrate_missing_blobs(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        identity: &crate::SyncIdentity,
        ops: &[ReplicationEnvelope],
        faults: &dyn FaultInjector,
    ) -> Result<(), RelayError> {
        let blob_refs = blob_refs_to_apply(store, ops)?;
        let files = BlobUses::of(ops)?.files;
        let pending = collect_missing_blobs(store, &blob_refs, &files, &WholeFiles::default())?;
        for chunk in pending.chunks(MAX_BLOB_DOWNLOAD_BATCH) {
            let received = self.hydrate_missing_blob_chunk(
                store,
                workspace_id,
                identity,
                chunk,
                false,
                faults,
            )?;
            // The hosted feed serves no document that ever held a large file.
            if received.blobs != chunk.len() || !received.arriving.is_empty() {
                return Err(RelayError::InvalidResponse);
            }
        }
        Ok(())
    }

    fn hydrate_missing_blobs_resumable(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        identity: &crate::SyncIdentity,
        state: &mut PreparedPullHydration,
        faults: &dyn FaultInjector,
    ) -> Result<(), RelayError> {
        loop {
            if !state.arriving.is_empty() {
                self.receive_file_parts(store, workspace_id, identity, state, faults)?;
                continue;
            }
            if store_mutation_stamp(store)? != state.stamp {
                state.look_again(store, &self.continuation.6)?;
                continue;
            }
            if state.next_blob_index >= state.pending.len() {
                return Ok(());
            }
            let end = (state.next_blob_index + MAX_BLOB_DOWNLOAD_BATCH).min(state.pending.len());
            let chunk = &state.pending[state.next_blob_index..end];
            let likely_small = state.last_batch_small
                && chunk
                    .iter()
                    .all(|blob| state.uses.typed_updates.contains(&blob.sha256));
            let received = self.hydrate_missing_blob_chunk(
                store,
                workspace_id,
                identity,
                chunk,
                likely_small,
                faults,
            )?;
            if !received
                .arriving
                .iter()
                .all(|file| state.uses.files.contains(&file.sha256))
            {
                return Err(RelayError::InvalidResponse);
            }
            state.arriving = received.arriving;
            // Part of a batch says nothing about the rest, which may be on its way.
            state.last_batch_small =
                received.blobs == chunk.len() && received.largest <= SMALL_BLOB_BYTES;
            let after_chunk = store_mutation_stamp(store)?;
            // Our own chunk writes only advance `total_changes`; a changed
            // `opening` or `PRAGMA data_version` means another connection wrote
            // during the chunk (possibly deleting an already-inventoried blob).
            // Re-probe from a fresh baseline instead of absorbing `data_version`.
            if after_chunk.opening != state.stamp.opening
                || after_chunk.data_version != state.stamp.data_version
            {
                state.look_again(store, &self.continuation.6)?;
            } else {
                state.next_blob_index += received.blobs;
                state.stamp.total_changes = after_chunk.total_changes;
            }
        }
    }

    /// Takes the last arriving file one step on: reads the parts already here,
    /// or downloads and commits the next batch of those still missing.
    fn receive_file_parts(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        identity: &crate::SyncIdentity,
        state: &mut PreparedPullHydration,
        faults: &dyn FaultInjector,
    ) -> Result<(), RelayError> {
        let Some(file) = state.arriving.last_mut() else {
            return Ok(());
        };
        let before = store_mutation_stamp(store)?;
        if file.left.is_empty() {
            file.left = stored(store.write_with(faults, |tx| {
                dohc_engine_storage::put_file_from_parts(
                    tx,
                    &file.sha256,
                    file.parts.byte_length,
                    &file.parts.part_sha256s,
                )
            }))?;
            let mut page = self.continuation.6.lock();
            if file.left.is_empty() {
                page.arriving.remove(&file.sha256);
                page.whole.insert(file.sha256.clone());
                state.arriving.pop();
                state.stored_file = true;
            } else if !page.found_missing(&file.sha256, file.left.len()) {
                return Err(RelayError::BlobInvalid);
            }
        } else {
            let batch = file.left.len().min(state.part_batch);
            let asked_at = *state
                .parts_asked_at
                .get_or_insert_with(std::time::Instant::now);
            let response = self.transport.download_blobs(BlobDownloadBatchRequest {
                workspace_id: workspace_id.to_owned(),
                replication_epoch: identity.replication_epoch.clone(),
                stream_identity: identity.stream_identity.clone(),
                likely_small: false,
                blobs: file.left[..batch]
                    .iter()
                    .map(|position| BlobDownloadSpec {
                        sha256: file.sha256.clone(),
                        limit_bytes: FILE_PART_BYTES,
                        part: Some(*position),
                    })
                    .collect(),
            })?;
            if response.results.len() != batch {
                return Err(RelayError::InvalidResponse);
            }
            // Keep the parts before a failed one, so that a retry goes on.
            let mut failed = None;
            let mut received = Vec::with_capacity(batch);
            for result in response.results {
                match result {
                    Ok(part) => received.push(part.bytes),
                    Err(error) => {
                        failed = Some(error);
                        break;
                    }
                }
            }
            if !received.is_empty() {
                stored(store.write_with(faults, |tx| {
                    // An older build can't open the store from here on, so not
                    // before there is a part to keep.
                    dohc_engine_storage::enable_large_files_in_tx(tx, now_ms())?;
                    for (position, bytes) in file.left.iter().zip(&received) {
                        dohc_engine_storage::put_file_part(
                            tx,
                            &file.parts.part_sha256s[*position],
                            bytes,
                        )?;
                    }
                    Ok(())
                }))?;
            }
            if let Some(error) = failed {
                return Err(error);
            }
            file.left.drain(..batch);
            if let Some(left) = self.continuation.6.lock().arriving.get_mut(&file.sha256) {
                left.count = file.left.len();
            }
            state.stored_parts = true;
            // A batch that a request's deadline cuts off is lost whole, so
            // a slow connection asks for fewer parts at a time.
            state.parts_asked_at = None;
            state.part_batch = match asked_at.elapsed().as_secs() {
                0 => (state.part_batch * 2).min(MAX_BLOB_DOWNLOAD_BATCH),
                1..4 => state.part_batch,
                _ => (state.part_batch / 2).max(1),
            };
        }
        // Only this pull wrote since `before`, so its inventory still holds.
        let after = store_mutation_stamp(store)?;
        if before == state.stamp && after.data_version == before.data_version {
            state.stamp = after;
        }
        Ok(())
    }

    /// Stores what the relay answers of one batch.
    fn hydrate_missing_blob_chunk(
        &self,
        store: &mut EngineStore,
        workspace_id: &str,
        identity: &crate::SyncIdentity,
        chunk: &[MissingBlob],
        likely_small: bool,
        faults: &dyn FaultInjector,
    ) -> Result<ReceivedBlobs, RelayError> {
        let first = chunk.first().ok_or(RelayError::InvalidResponse)?;
        let response = self
            .transport
            .download_blobs(BlobDownloadBatchRequest {
                workspace_id: workspace_id.to_owned(),
                replication_epoch: identity.replication_epoch.clone(),
                stream_identity: identity.stream_identity.clone(),
                likely_small,
                blobs: chunk
                    .iter()
                    .map(|blob| BlobDownloadSpec {
                        sha256: blob.sha256.clone(),
                        limit_bytes: blob.limit_bytes,
                        part: None,
                    })
                    .collect(),
            })
            .map_err(|error| relabel_ceiling(error, first.constraint, first.limit_bytes))?;
        let blobs = response.results.len();
        if blobs == 0 || blobs > chunk.len() || likely_small && blobs != chunk.len() {
            return Err(RelayError::InvalidResponse);
        }

        // The next fetch asks for a failed batch again as files are asked for.
        // Storing part of it would regroup the rest, and large updates that
        // used to be in two batches could then miss the deadline in one.
        if likely_small
            && let Some((blob, error)) = chunk
                .iter()
                .zip(&response.results)
                .find_map(|(blob, result)| Some((blob, result.as_ref().err()?.clone())))
        {
            return Err(relabel_ceiling(error, blob.constraint, blob.limit_bytes));
        }

        let mut largest = 0;
        let mut arriving = Vec::new();
        for (blob, result) in chunk.iter().zip(response.results) {
            let response = result
                .map_err(|error| relabel_ceiling(error, blob.constraint, blob.limit_bytes))?;
            if let Some(parts) = response.parts {
                arriving.push(ArrivingFile::new(&blob.sha256, parts)?);
                continue;
            }
            // Refuse before hashing and before copying: a transport is not
            // trusted to bound its own response, and no kind can accept this.
            if response.bytes.len() > blob.limit_bytes {
                return Err(RelayError::BlobTooLarge {
                    constraint: blob.constraint,
                    limit_bytes: blob.limit_bytes,
                    observed: ObservedBytes::Exact(response.bytes.len()),
                });
            }
            largest = largest.max(response.bytes.len());
            let verified = VerifiedBlob::verify(&blob.sha256, &response.bytes)
                .map_err(|_| RelayError::BlobInvalid)?;
            for kind in &blob.kinds {
                match verified.hydrate(store, *kind, blob.file, faults).map_err(
                    |error| match error {
                        SyncError::BlobInvalid => RelayError::BlobInvalid,
                        SyncError::BlobTooLarge {
                            constraint,
                            limit_bytes,
                            observed_bytes,
                        } => RelayError::BlobTooLarge {
                            constraint,
                            limit_bytes,
                            observed: ObservedBytes::Exact(observed_bytes),
                        },
                        other => local(other),
                    },
                )? {
                    TxnOutcome::Committed(()) => {}
                    TxnOutcome::Crashed { .. } => {
                        return Err(RelayError::Local("injected-crash".to_owned()));
                    }
                }
            }
        }
        Ok(ReceivedBlobs {
            blobs,
            largest,
            arriving,
        })
    }
}

/// What the relay answered of one batch.
struct ReceivedBlobs {
    blobs: usize,
    /// The length of the largest one.
    largest: usize,
    /// The files that the relay holds in parts, which are still to download.
    arriving: Vec<ArrivingFile>,
}

/// How often stored parts of one file may go missing before its download
/// fails.
const MAX_FILE_PART_LOSSES: usize = 3;

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

fn stored<T>(outcome: Result<TxnOutcome<T>, StorageError>) -> Result<T, RelayError> {
    match outcome {
        Ok(TxnOutcome::Committed(value)) => Ok(value),
        Ok(TxnOutcome::Crashed { .. }) => Err(RelayError::Local("injected-crash".to_owned())),
        Err(StorageError::BlobIntegrity { .. }) => Err(RelayError::BlobInvalid),
        Err(error) => Err(local(error.into())),
    }
}

/// The blobs that ops name for one use only.
pub(crate) struct BlobUses {
    /// Typed updates. A document's full state is not one.
    typed_updates: BTreeSet<String>,
    /// A file's own content, the only blobs a relay may hold in parts.
    pub(crate) files: BTreeSet<String>,
}

impl BlobUses {
    pub(crate) fn of(ops: &[ReplicationEnvelope]) -> Result<Self, RelayError> {
        let mut typed_updates = BTreeSet::new();
        let mut files = BTreeSet::new();
        let mut others = BTreeSet::new();
        for op in ops {
            let typed = op.op_kind == "ydoc.update"
                && op.payload.get("isBaseState") == Some(&serde_json::Value::Bool(false));
            let has_files = matches!(
                op.op_kind.as_str(),
                "moment.append" | "conflict.open" | "conflict.resolve" | "version.create"
            );
            for (sha256, kinds) in collect_blob_refs(std::slice::from_ref(op))? {
                if typed {
                    typed_updates.insert(sha256);
                } else if has_files && kinds == BTreeSet::from([BlobKind::Binary]) {
                    files.insert(sha256);
                } else {
                    others.insert(sha256);
                }
            }
        }
        others.extend(typed_updates.intersection(&files).cloned());
        typed_updates.retain(|sha256| !others.contains(sha256));
        files.retain(|sha256| !others.contains(sha256));
        Ok(Self {
            typed_updates,
            files,
        })
    }
}

fn build_missing_blob_inventory(
    store: &EngineStore,
    blob_refs: &BTreeMap<String, BTreeSet<BlobKind>>,
    files: &BTreeSet<String>,
    whole_files: &WholeFiles,
) -> Result<(Vec<MissingBlob>, StoreMutationStamp), RelayError> {
    // Capture the mutation stamp BEFORE scanning `binary_blobs` and confirm it
    // stayed stable across the scan so a concurrent cross-connection deletion
    // cannot be silently absorbed into the baseline.
    for _ in 0..4 {
        let before = store_mutation_stamp(store)?;
        let pending = collect_missing_blobs(store, blob_refs, files, whole_files)?;
        let after = store_mutation_stamp(store)?;
        if after == before {
            return Ok((pending, before));
        }
    }
    Err(local(SyncError::RetryableState {
        reason: "blob inventory changed during pull hydration",
    }))
}

/// `files` names a file's own content, which may be here in parts. What reads
/// any other content needs it in one piece.
fn collect_missing_blobs(
    store: &EngineStore,
    blob_refs: &BTreeMap<String, BTreeSet<BlobKind>>,
    files: &BTreeSet<String>,
    whole_files: &WholeFiles,
) -> Result<Vec<MissingBlob>, RelayError> {
    let mut pending = Vec::new();
    for (sha256, kinds) in blob_refs {
        let file = files.contains(sha256);
        let mut missing = Vec::new();
        for &kind in kinds {
            if kind != BlobKind::Text && is_large_or_in_parts(store, sha256, file)? {
                if !file || !large_file_is_whole(store, sha256, whole_files)? {
                    missing.push(kind);
                }
                continue;
            }
            if local_blob_length(store, sha256, kind, true)?.is_none() {
                missing.push(kind);
            }
        }
        // The loosest ceiling any missing kind allows. An empty `missing`
        // yields no ceiling and needs no download.
        let Some((constraint, limit_bytes)) = missing
            .iter()
            .copied()
            .map(blob_ceiling)
            .max_by_key(|(_, limit_bytes)| *limit_bytes)
        else {
            continue;
        };
        pending.push(MissingBlob {
            sha256: sha256.clone(),
            kinds: missing,
            file,
            constraint,
            limit_bytes,
        });
    }
    Ok(pending)
}

/// Whether the content here is in parts. For a file's own content, also whether
/// it is past the ordinary limit: something else can have stored the same bytes
/// in one row before.
fn is_large_or_in_parts(store: &EngineStore, sha256: &str, file: bool) -> Result<bool, RelayError> {
    store
        .read_with(|conn| {
            if file {
                dohc_engine_storage::is_large_content(conn, sha256)
            } else {
                dohc_engine_storage::is_stored_in_parts(conn, sha256)
            }
        })
        .map_err(|error| local(error.into()))
}

/// Whether a large file that is stored here can be used. It is read once per
/// pull: apply goes by its recorded length, and one that is damaged in parts is
/// downloaded again.
fn large_file_is_whole(
    store: &EngineStore,
    sha256: &str,
    whole_files: &WholeFiles,
) -> Result<bool, RelayError> {
    if whole_files.lock().whole.contains(sha256) {
        return Ok(true);
    }
    match store
        .read_with(|conn| dohc_engine_storage::copy_binary_blob(conn, sha256, &mut std::io::sink()))
    {
        Ok(_) => {
            whole_files.lock().whole.insert(sha256.to_owned());
            Ok(true)
        }
        Err(StorageError::BlobIntegrity { .. }) => Ok(false),
        Err(error) => Err(local(error.into())),
    }
}

/// A transport bounds a blob body without knowing which kind was asked for, so
/// it names the loosest ingest ceiling. Only the caller knows the kind. Relabel
/// the refusal with that kind's real limit: an agent told the wrong number
/// shrinks its payload to a size that is still refused.
fn relabel_ceiling(error: RelayError, constraint: &'static str, limit_bytes: usize) -> RelayError {
    match error {
        RelayError::BlobTooLarge { observed, .. } => RelayError::BlobTooLarge {
            constraint,
            limit_bytes,
            observed,
        },
        other => other,
    }
}

/// The blobs this replica needs to apply `ops`. A hosted replica never needs,
/// and so never requests, a before side the feed withholds.
pub(crate) fn blob_refs_to_apply(
    store: &EngineStore,
    ops: &[ReplicationEnvelope],
) -> Result<BTreeMap<String, BTreeSet<BlobKind>>, RelayError> {
    let mut forgotten: Option<Vec<ReplicationEnvelope>> = None;
    for (index, op) in ops.iter().enumerate() {
        if op.op_kind == "moment.append"
            && !settlement_refused(op)
            && store
                .read_with(|conn| crate::hosted::withheld_before(conn, op))
                .map_err(local)?
                .is_some()
        {
            let forgotten = forgotten.get_or_insert_with(|| ops.to_vec());
            crate::hosted::forget_before(&mut forgotten[index].payload);
        }
    }
    collect_blob_refs(forgotten.as_deref().unwrap_or(ops))
}

/// Deterministic refusal acknowledges only the immutable coordinate, and the
/// relay serves a refused row without validating it: unavailable hostile
/// content must not hold up subsequent operations.
fn settlement_refused(op: &ReplicationEnvelope) -> bool {
    matches!(
        op.settlement_admission,
        Some(crate::SettlementAdmission::Refused { .. })
    )
}

// Must name the same set as referencedBlobShas in
// services/sync-relay/src/storage/blobReferences.ts. Both are held to
// crates/dohc-engine-sync/tests/blob-references/vectors.json.
pub(crate) fn collect_blob_refs(
    ops: &[ReplicationEnvelope],
) -> Result<BTreeMap<String, BTreeSet<BlobKind>>, RelayError> {
    let mut refs = BTreeMap::new();
    for op in ops {
        if settlement_refused(op) {
            continue;
        }
        match op.op_kind.as_str() {
            "moment.append" => {
                insert_optional_ref(
                    &mut refs,
                    op.payload
                        .get("settlementReference")
                        .and_then(|reference| reference.get("record"))
                        .and_then(|record| string_field(record, "acceptedStateBlobSha256")),
                    BlobKind::Ydoc,
                )?;
                for side in MomentRefs::read(&op.payload).sides() {
                    insert_optional_ref(
                        &mut refs,
                        side.blob_sha256,
                        side.content_kind.blob_kind(),
                    )?;
                }
            }
            "conflict.open" => {
                // A text side carries its content inline.
                for side in conflict_open_sides(&op.payload) {
                    if side.content_kind.blob_kind() == BlobKind::Binary {
                        insert_optional_ref(&mut refs, side.sha256, BlobKind::Binary)?;
                    }
                }
            }
            "conflict.resolve" => {
                let validated = crate::conflict_resolve_v1::validate_conflict_resolve_v1(
                    &op.payload,
                    crate::conflict_resolve_v1::ConflictResolveEnvelopeContext {
                        workspace_id: &op.workspace_id,
                        recorded_at_ms: op.recorded_at_ms,
                    },
                )
                .map_err(local)?;
                for sha256 in validated.text_blob_sha256s {
                    refs.entry(sha256).or_default().insert(BlobKind::Text);
                }
                for sha256 in validated.binary_blob_sha256s {
                    refs.entry(sha256).or_default().insert(BlobKind::Binary);
                }
                for sha256 in validated.ydoc_blob_sha256s {
                    refs.entry(sha256).or_default().insert(BlobKind::Ydoc);
                }
            }
            "version.create" => {
                for snapshot in VersionCreateRefs::read(&op.payload).snapshots() {
                    insert_optional_ref(
                        &mut refs,
                        snapshot.content.blob_sha256,
                        snapshot.content.content_kind.blob_kind(),
                    )?;
                }
            }
            "ydoc.update" => {
                // Its own kind, not `Binary`: a Y.Doc delta or full-state base
                // rides the collab layer's measured payload cap, never the
                // captured-file cap.
                insert_optional_ref(
                    &mut refs,
                    YdocRefs::read(&op.payload).update_blob_sha256,
                    BlobKind::Ydoc,
                )?;
            }
            "live.audit.application" => {
                insert_optional_ref(
                    &mut refs,
                    string_field(&op.payload, "updateBlobSha256"),
                    BlobKind::Ydoc,
                )?;
                for chunk in op
                    .payload
                    .get("manifest")
                    .and_then(|m| m.get("chunks"))
                    .and_then(serde_json::Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    insert_optional_ref(
                        &mut refs,
                        string_field(chunk, "sha256"),
                        BlobKind::Binary,
                    )?;
                }
            }
            "live.audit.settlement" => {
                insert_optional_ref(
                    &mut refs,
                    op.payload
                        .get("record")
                        .and_then(|record| string_field(record, "acceptedStateBlobSha256")),
                    BlobKind::Ydoc,
                )?;
                insert_optional_ref(
                    &mut refs,
                    op.payload
                        .get("record")
                        .and_then(|record| string_field(record, "markdownDigest")),
                    BlobKind::Text,
                )?;
            }
            "live.audit.base" => {
                insert_optional_ref(
                    &mut refs,
                    op.payload
                        .get("record")
                        .and_then(|record| record.get("checkpoint"))
                        .and_then(|checkpoint| string_field(checkpoint, "stateDigest")),
                    BlobKind::Ydoc,
                )?;
            }
            "secret.file.put" => {
                insert_optional_ref(
                    &mut refs,
                    string_field(&op.payload, "ciphertextSha256"),
                    BlobKind::Binary,
                )?;
            }
            "secret.version.fork" => {
                for row in op
                    .payload
                    .get("rows")
                    .and_then(serde_json::Value::as_array)
                    .into_iter()
                    .flatten()
                {
                    insert_optional_ref(
                        &mut refs,
                        string_field(row, "ciphertextSha256"),
                        BlobKind::Binary,
                    )?;
                }
            }
            _ => {}
        }
    }
    Ok(refs)
}

fn insert_optional_ref(
    refs: &mut BTreeMap<String, BTreeSet<BlobKind>>,
    sha256: Option<&str>,
    kind: BlobKind,
) -> Result<(), RelayError> {
    let Some(sha256) = sha256.filter(|sha256| !sha256.is_empty()) else {
        return Ok(());
    };
    if !valid_sha256(sha256) {
        return Err(RelayError::BlobInvalid);
    }
    refs.entry(sha256.to_owned()).or_default().insert(kind);
    Ok(())
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(crate) fn local_blob_bytes(
    store: &EngineStore,
    sha256: &str,
    kind: BlobKind,
) -> Result<Option<Vec<u8>>, RelayError> {
    store
        .read_with(|conn| match kind {
            BlobKind::Text => {
                let row = text::with_length(conn, sha256)
                    .optional()
                    .map_err(SyncError::corrupt)?;
                let Some((byte_length, text)) = row else {
                    return Ok(None);
                };
                let bytes = text.into_bytes();
                if usize::try_from(byte_length).ok() != Some(bytes.len())
                    || hex_sha256(&bytes) != sha256
                {
                    return Err(SyncError::BlobInvalid);
                }
                Ok(Some(bytes))
            }
            BlobKind::Binary | BlobKind::Ydoc => {
                let row = conn
                    .query_row(
                        "SELECT byte_length,bytes FROM binary_blobs WHERE sha256=?1",
                        [sha256],
                        |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Vec<u8>>(1)?)),
                    )
                    .optional()
                    .map_err(SyncError::corrupt)?;
                let Some((byte_length, bytes)) = row else {
                    return Ok(None);
                };
                // The ceiling comes from the referenced kind, never a literal.
                // A restated number here read a Y.Doc base against the
                // captured-file cap and called a valid oversized blob
                // `BlobInvalid` — the wrong constraint and the wrong error.
                if usize::try_from(byte_length).ok() != Some(bytes.len())
                    || bytes.len() > blob_ceiling(kind).1
                    || hex_sha256(&bytes) != sha256
                {
                    return Err(SyncError::BlobInvalid);
                }
                Ok(Some(bytes))
            }
        })
        .map_err(|error| {
            if matches!(error, SyncError::BlobInvalid) {
                RelayError::BlobInvalid
            } else {
                local(error)
            }
        })
}

/// Read the stored length; with `validate_ceiling`, refuse one over the kind's
/// ceiling. Upload passes `false` and only needs the length;
/// `local_blob_bytes` refuses its bytes.
///
/// Both questions, because they stopped being the same one. `Binary` and
/// `Ydoc` share `binary_blobs` and no longer share a ceiling, so bare table
/// membership would let a caller route around the tighter cap by referencing
/// bytes some other kind already admitted: a Y.Doc base up to
/// `MAX_YDOC_UPDATE_BYTES` hydrates legitimately, and a later `moment.append`
/// naming the same sha as `binary` would be reported satisfied — skipping
/// `hydrate_blob_content`, the only place `MAX_CAPTURE_BINARY_FILE_BYTES` is
/// enforced — and materialize as an oversized captured file.
///
/// So pull's stored bytes over the requested kind's ceiling are refused here, by
/// name, rather than reported present. Refused rather than re-fetched: the
/// length is already known, and downloading identical bytes to reject them
/// would only make the observed size less exact.
fn local_blob_length(
    store: &EngineStore,
    sha256: &str,
    kind: BlobKind,
    validate_ceiling: bool,
) -> Result<Option<usize>, RelayError> {
    let (constraint, limit_bytes) = blob_ceiling(kind);
    let sql = match kind {
        BlobKind::Text => "SELECT byte_length FROM blobs WHERE sha256=?1",
        BlobKind::Binary | BlobKind::Ydoc => "SELECT byte_length FROM binary_blobs WHERE sha256=?1",
    };
    let stored: Option<i64> = store
        .read_with(|conn| {
            conn.prepare_cached(sql)
                .and_then(|mut statement| {
                    statement.query_row([sha256], |row| row.get(0)).optional()
                })
                .map_err(SyncError::corrupt)
        })
        .map_err(local)?;
    let Some(byte_length) = stored else {
        return Ok(None);
    };
    let observed = usize::try_from(byte_length).map_err(|_| RelayError::BlobInvalid)?;
    if validate_ceiling && observed > limit_bytes {
        return Err(RelayError::BlobTooLarge {
            constraint,
            limit_bytes,
            observed: ObservedBytes::Exact(observed),
        });
    }
    Ok(Some(observed))
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
enum ChatLwwCell {
    Reaction {
        message_id: String,
        emoji: String,
        author_id: String,
        author_kind: String,
        author_agent_id: String,
    },
    Decision {
        message_id: String,
    },
    Follow {
        owner_user_id: String,
        target_kind: String,
        target_id: String,
    },
    FeedRead {
        owner_user_id: String,
    },
    ThreadRead {
        account_user_id: String,
        thread_id: String,
    },
}

fn chat_lww_cell(op_kind: &str, payload: &serde_json::Value) -> Option<ChatLwwCell> {
    let field = |name| payload.get(name)?.as_str().map(str::to_owned);
    match op_kind {
        "chat.reaction.set" => Some(ChatLwwCell::Reaction {
            message_id: field("messageId")?,
            emoji: field("emoji")?,
            author_id: field("authorId")?,
            author_kind: field("authorKind")?,
            author_agent_id: field("authorAgentId").unwrap_or_default(),
        }),
        "chat.decision.set" => Some(ChatLwwCell::Decision {
            message_id: field("messageId")?,
        }),
        "chat.follow.set" => Some(ChatLwwCell::Follow {
            owner_user_id: field("ownerUserId")?,
            target_kind: field("targetKind")?,
            target_id: field("targetId")?,
        }),
        "chat.feed.read.set" => Some(ChatLwwCell::FeedRead {
            owner_user_id: field("ownerUserId")?,
        }),
        "chat.thread.read.set" => Some(ChatLwwCell::ThreadRead {
            account_user_id: field("accountUserId")?,
            thread_id: field("threadId")?,
        }),
        _ => None,
    }
}

fn rebase_chat_projection_suffix(
    tx: &Transaction<'_>,
    workspace_id: &str,
    old_origin_id: &str,
    first_old_origin_seq: i64,
    new_origin_id: &str,
) -> Result<BTreeSet<ChatLwwCell>, SyncError> {
    let suffix_ops = {
        let mut statement = tx
            .prepare(
                "SELECT origin_seq,op_kind,payload_json FROM replication_log \
                 WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq>=?3 \
                   AND op_kind IN ('chat.reaction.set','chat.decision.set', \
                                   'chat.follow.set','chat.feed.read.set', \
                                   'chat.thread.read.set') \
                 ORDER BY origin_seq",
            )
            .map_err(SyncError::corrupt)?;
        statement
            .query_map(
                params![workspace_id, old_origin_id, first_old_origin_seq],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
            .map_err(SyncError::corrupt)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(SyncError::corrupt)?
    };
    let mut affected = BTreeSet::new();
    for (old_origin_seq, op_kind, payload_json) in suffix_ops {
        let payload: serde_json::Value =
            serde_json::from_str(&payload_json).map_err(SyncError::corrupt)?;
        let cell = chat_lww_cell(&op_kind, &payload).ok_or(SyncError::CoordinateDiverged)?;
        let new_origin_seq = old_origin_seq
            .checked_sub(first_old_origin_seq)
            .ok_or(SyncError::CoordinateDiverged)?;
        rebase_current_chat_projection(
            tx,
            workspace_id,
            old_origin_id,
            old_origin_seq,
            new_origin_id,
            new_origin_seq,
            &cell,
        )?;
        affected.insert(cell);
    }
    Ok(affected)
}

#[allow(clippy::too_many_arguments)]
fn rebase_current_chat_projection(
    tx: &Transaction<'_>,
    workspace_id: &str,
    old_origin_id: &str,
    old_origin_seq: i64,
    new_origin_id: &str,
    new_origin_seq: i64,
    cell: &ChatLwwCell,
) -> Result<(), SyncError> {
    match cell {
        ChatLwwCell::Reaction {
            message_id,
            emoji,
            author_id,
            author_kind,
            author_agent_id,
        } => tx.execute(
            "UPDATE chat_reactions SET origin_id=?1,origin_seq=?2 \
             WHERE workspace_id=?3 AND origin_id=?4 AND origin_seq=?5 \
               AND message_id=?6 AND emoji=?7 AND author_id=?8 \
               AND author_kind=?9 AND author_agent_id=?10",
            params![
                new_origin_id,
                new_origin_seq,
                workspace_id,
                old_origin_id,
                old_origin_seq,
                message_id,
                emoji,
                author_id,
                author_kind,
                author_agent_id
            ],
        ),
        ChatLwwCell::Decision { message_id } => tx.execute(
            "UPDATE chat_decisions SET origin_id=?1,origin_seq=?2 \
             WHERE workspace_id=?3 AND origin_id=?4 AND origin_seq=?5 AND message_id=?6",
            params![
                new_origin_id,
                new_origin_seq,
                workspace_id,
                old_origin_id,
                old_origin_seq,
                message_id
            ],
        ),
        ChatLwwCell::Follow {
            owner_user_id,
            target_kind,
            target_id,
        } => tx.execute(
            "UPDATE chat_follows SET origin_id=?1,origin_seq=?2 \
             WHERE workspace_id=?3 AND origin_id=?4 AND origin_seq=?5 \
               AND owner_user_id=?6 AND target_kind=?7 AND target_id=?8",
            params![
                new_origin_id,
                new_origin_seq,
                workspace_id,
                old_origin_id,
                old_origin_seq,
                owner_user_id,
                target_kind,
                target_id
            ],
        ),
        ChatLwwCell::FeedRead { owner_user_id } => tx.execute(
            "UPDATE chat_feed_read_state SET origin_id=?1,origin_seq=?2 \
             WHERE workspace_id=?3 AND origin_id=?4 AND origin_seq=?5 AND owner_user_id=?6",
            params![
                new_origin_id,
                new_origin_seq,
                workspace_id,
                old_origin_id,
                old_origin_seq,
                owner_user_id
            ],
        ),
        ChatLwwCell::ThreadRead {
            account_user_id,
            thread_id,
        } => tx.execute(
            "UPDATE chat_account_thread_read_state SET origin_id=?1,origin_seq=?2 \
             WHERE workspace_id=?3 AND origin_id=?4 AND origin_seq=?5 \
               AND account_user_id=?6 AND thread_id=?7",
            params![
                new_origin_id,
                new_origin_seq,
                workspace_id,
                old_origin_id,
                old_origin_seq,
                account_user_id,
                thread_id
            ],
        ),
    }
    .map_err(SyncError::persist)?;
    Ok(())
}

fn recompute_chat_projection_winners(
    tx: &Transaction<'_>,
    workspace_id: &str,
    new_origin_id: &str,
    affected: &BTreeSet<ChatLwwCell>,
) -> Result<(), SyncError> {
    if affected.is_empty() {
        return Ok(());
    }
    let raw_candidates = {
        let mut statement = tx
            .prepare(
                "SELECT origin_id,origin_seq,op_kind,payload_json,recorded_at_ms \
                 FROM replication_log WHERE workspace_id=?1 AND apply_disposition='applied' \
                   AND op_kind IN ('chat.reaction.set','chat.decision.set', \
                                   'chat.follow.set','chat.feed.read.set', \
                                   'chat.thread.read.set') \
                 ORDER BY origin_id,origin_seq",
            )
            .map_err(SyncError::corrupt)?;
        statement
            .query_map([workspace_id], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, String>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            })
            .map_err(SyncError::corrupt)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(SyncError::corrupt)?
    };
    for (origin_id, origin_seq, op_kind, payload_json, recorded_at_ms) in raw_candidates {
        let payload: serde_json::Value =
            serde_json::from_str(&payload_json).map_err(SyncError::corrupt)?;
        let Some(cell) = chat_lww_cell(&op_kind, &payload) else {
            continue;
        };
        if !affected.contains(&cell) {
            continue;
        }
        let operation = ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: workspace_id.to_owned(),
            origin_id,
            origin_seq,
            relay_seq: None,
            op_kind,
            payload,
            recorded_at_ms,
        };
        tx.execute_batch("SAVEPOINT dohc_recover_chat_lww")
            .map_err(SyncError::persist)?;
        match apply_chat_lww_projection_tx(tx, &operation) {
            Ok(()) => tx
                .execute_batch("RELEASE dohc_recover_chat_lww")
                .map_err(SyncError::persist)?,
            Err(error) => {
                tx.execute_batch(
                    "ROLLBACK TO dohc_recover_chat_lww; RELEASE dohc_recover_chat_lww",
                )
                .map_err(SyncError::persist)?;
                match error {
                    SyncError::InvalidInput { .. } if operation.origin_id != new_origin_id => {
                        continue;
                    }
                    SyncError::InvalidInput { .. } => {
                        return Err(SyncError::CoordinateDiverged);
                    }
                    error => return Err(error),
                }
            }
        }
    }
    Ok(())
}

fn preflight_collisions(
    store: &EngineStore,
    workspace_id: &str,
    local_origin_id: &str,
    ops: &[ReplicationEnvelope],
) -> Result<(), RelayError> {
    let diverged_is_local = store
        .read_with(|conn| {
            for op in ops {
                let existing = conn
                    .query_row(
                        "SELECT op_kind,payload_json,recorded_at_ms FROM replication_log \
                         WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
                        params![workspace_id, op.origin_id, op.origin_seq],
                        |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, String>(1)?,
                                row.get::<_, i64>(2)?,
                            ))
                        },
                    )
                    .optional()
                    .map_err(SyncError::corrupt)?;
                let Some((op_kind, payload_json, recorded_at_ms)) = existing else {
                    if op.origin_id != local_origin_id
                        && crate::hosted::is_own_line(local_origin_id, &op.origin_id)
                        && conn
                            .query_row(
                                "SELECT ?3>COALESCE((SELECT last_outbound_seq \
                                 FROM hosted_document_lines \
                                 WHERE workspace_id=?1 AND origin_id=?2),-1)",
                                params![workspace_id, op.origin_id, op.origin_seq],
                                |row| row.get::<_, bool>(0),
                            )
                            .map_err(SyncError::corrupt)?
                    {
                        return Ok(Some(true));
                    }
                    continue;
                };
                let local_payload: serde_json::Value = match serde_json::from_str(&payload_json) {
                    Ok(payload) => payload,
                    Err(_) => {
                        return Ok(Some(crate::hosted::is_own_line(
                            local_origin_id,
                            &op.origin_id,
                        )));
                    }
                };
                if op_kind != op.op_kind
                    || recorded_at_ms != op.recorded_at_ms
                    || !replication_payloads_match(&op.op_kind, &local_payload, &op.payload)?
                {
                    return Ok(Some(crate::hosted::is_own_line(
                        local_origin_id,
                        &op.origin_id,
                    )));
                }
            }
            Ok(None)
        })
        .map_err(local)?;
    match diverged_is_local {
        Some(true) => Err(RelayError::OriginDiverged),
        // Recovering the local origin cannot repair a conflicting imported
        // coordinate. Fail closed without rotating the unrelated local log.
        Some(false) => Err(RelayError::InvalidResponse),
        None => Ok(()),
    }
}

/// The relay consumes ordinary recording claims, while main's live, agent,
/// settlement and full-state payloads retain their exact context.
pub(crate) fn without_recording_claim(
    kind: &str,
    payload: &serde_json::Value,
) -> Option<serde_json::Value> {
    let context = payload.get("authorContext")?;
    let account = context.get("accountId")?.as_str()?;
    if crate::outbound::ordinary_account_context(account).as_ref() != Some(context) {
        return None;
    }
    match kind {
        "moment.append"
            if payload.get("settlementReference").is_none()
                && payload.get("attributionUnavailable").is_none() => {}
        "ydoc.update"
            if payload.get("isBaseState") == Some(&serde_json::Value::Bool(false))
                && payload
                    .get("actorOriginId")
                    .and_then(serde_json::Value::as_str)
                    == Some(account)
                && payload["attribution"]["actorKind"] == "human" => {}
        _ => return None,
    }
    let mut stored = payload.clone();
    stored.as_object_mut()?.remove("authorContext");
    Some(stored)
}

/// Whether the relay's op at a coordinate holds the op this journal wrote
/// there: the same op, or the relay's tombstone of a journaled message.
/// Only the relay writes a tombstone, and it keeps the append's coordinate and
/// time. Recovery and redelivery both ask, so a deleted message neither ends
/// the shared prefix nor reads as a diverged coordinate.
pub(crate) fn relay_op_matches_journal(
    journaled_kind: &str,
    journaled_payload: &serde_json::Value,
    journaled_recorded_at_ms: i64,
    relay: &ReplicationEnvelope,
) -> Result<bool, SyncError> {
    if journaled_recorded_at_ms != relay.recorded_at_ms {
        return Ok(false);
    }
    if journaled_kind == relay.op_kind {
        return replication_payloads_match(&relay.op_kind, journaled_payload, &relay.payload);
    }
    Ok(journaled_kind == "chat.message.append"
        && relay.op_kind == dohc_engine_domain::chats::MESSAGE_TOMBSTONE_OP_KIND
        && ["messageId", "threadId"].iter().all(|key| {
            journaled_payload
                .get(key)
                .is_some_and(serde_json::Value::is_string)
                && journaled_payload.get(key) == relay.payload.get(key)
        }))
}

pub(crate) fn replication_payloads_match(
    kind: &str,
    left: &serde_json::Value,
    right: &serde_json::Value,
) -> Result<bool, SyncError> {
    // A lost push acknowledgement can leave the claim only in the local journal.
    // Two claims, or any other content difference, still compare exactly.
    let stripped_left = right
        .get("authorContext")
        .is_none()
        .then(|| without_recording_claim(kind, left))
        .flatten();
    let stripped_right = left
        .get("authorContext")
        .is_none()
        .then(|| without_recording_claim(kind, right))
        .flatten();
    Ok(
        canonical_json_bytes(stripped_left.as_ref().unwrap_or(left))?
            == canonical_json_bytes(stripped_right.as_ref().unwrap_or(right))?,
    )
}

pub(crate) fn canonical_json_bytes(value: &serde_json::Value) -> Result<Vec<u8>, SyncError> {
    dohc_engine_collab::canonical_json::canonical_json_string(value)
        .map(String::into_bytes)
        .ok_or(SyncError::CoordinateDiverged)
}

/// Whether a held op is retained across passes, so the cursor can move past
/// it: work behind a live session or an open conflict the person resolves,
/// a hosted moment or Y.Doc row whose path waits for a departed document to
/// park, and a Y.Doc row whose path another file here holds. A hosted
/// document that is not ready retains nothing.
fn retained_while_held(op: &ReplicationEnvelope, reason: &str) -> bool {
    match reason {
        crate::hosted::PATH_HELD_BY_DEPARTED
        | crate::moment_apply::RESOLVE_EXISTING_CONFLICT
        | crate::ydoc_apply::PATH_OCCUPIED => true,
        "ydoc-session-live" => {
            matches!(op.op_kind.as_str(), "conflict.resolve" | "moment.append")
        }
        crate::conflict_resolve_v1::CONVERSION_BASE_PENDING => op.op_kind == "conflict.resolve",
        crate::conflict_resolve_v1::CONVERSION_PENDING => op.op_kind == "ydoc.update",
        _ => false,
    }
}

/// The hold keys in `keys` of `origin`: the origin itself, held whole, and
/// each of its files.
fn origin_keys<'a>(
    keys: &'a BTreeSet<String>,
    origin: &'a str,
) -> impl Iterator<Item = &'a String> + 'a {
    keys.iter().filter(move |key| {
        key.as_str() == origin
            || key
                .strip_prefix(origin)
                .is_some_and(|rest| rest.starts_with('\u{1f}'))
    })
}

/// How a pass holds later work behind an op that cannot apply yet.
enum Holding {
    /// Admission takes each origin in sequence, except that an op may pass
    /// the origin's retained work on other files and paths
    /// ([`crate::deferred::passes_held_work`]). Later ops of a held file, or
    /// of an origin an op with no file holds, wait behind it.
    ByOrigin,
    /// A hosted replica admits sparsely, so the pass itself holds later ops of
    /// a held document. `behind` gives, for each document whose retained work
    /// runs past this pass's replay, the relay position of the first op the
    /// replay left out: that op and every later one of the document hold.
    /// `unready` names the documents in the scope that are not ready.
    ByDocument {
        behind: BTreeMap<String, i64>,
        unready: BTreeSet<String>,
    },
}

impl Holding {
    fn key(&self, op: &ReplicationEnvelope) -> Option<String> {
        match self {
            Self::ByOrigin => Some(crate::deferred::hold_key(op)),
            Self::ByDocument { .. } => crate::hosted::hosted_document(op).map(str::to_owned),
        }
    }

    /// Why a hosted replica holds `op` back before routing it
    /// ([`crate::hosted::held_before_routing`]).
    fn held_before_routing(
        &self,
        store: &EngineStore,
        op: &ReplicationEnvelope,
    ) -> Result<Option<&'static str>, RelayError> {
        let Self::ByDocument { unready, .. } = self else {
            return Ok(None);
        };
        store
            .read_with(|conn| crate::hosted::held_before_routing(conn, unready, op))
            .map_err(local)
    }

    /// The document of `op`, when it is a hosted document that is not ready.
    fn unready<'a>(&self, op: &'a ReplicationEnvelope) -> Option<&'a str> {
        let Self::ByDocument { unready, .. } = self else {
            return None;
        };
        crate::hosted::hosted_document(op).filter(|object_id| unready.contains(*object_id))
    }

    /// Stop a ready hosted document at `op` when it can wait indefinitely:
    /// the feed withholds its conflict parent, it would move onto another
    /// spelling of a path another document holds, its released lineage is
    /// unsettled, or its lineage does not project its resulting head yet. The
    /// document is held there, naming why, and retains nothing, as one that
    /// is not ready.
    // Every reason here stops its document only after a round without
    // progress.
    fn stop_where_it_can_wait(&mut self, op: &ReplicationEnvelope, reason: &str) {
        if let Self::ByDocument { unready, .. } = self
            && matches!(
                reason,
                crate::hosted::CONFLICT_PARENT_WITHHELD
                    | crate::hosted::PATH_HELD_IN_SCOPE
                    | crate::hosted::RELEASED_LINEAGE_UNSETTLED
                    | crate::moment_apply::RESOLVE_EXISTING_CONFLICT
                    | "ydoc-resulting-head-pending"
            )
            && let Some(object_id) = crate::hosted::hosted_document(op)
        {
            unready.insert(object_id.to_owned());
        }
    }
}

/// Sync what a pull applied. Its files are written right after it returns, so
/// a power cut that undid the pull and kept the files would make the next
/// capture record the other device's change as this person's edit.
fn make_pull_durable(
    store: &mut EngineStore,
    workspace_id: &str,
    faults: &dyn FaultInjector,
) -> Result<(), RelayError> {
    dohc_engine_domain::make_writes_durable(store, workspace_id, faults).map_err(domain)
}

#[derive(Default)]
struct AppliedPass {
    applied: usize,
    refused: usize,
    skipped: usize,
    conflicts_opened: i64,
    replayed_bases: BTreeMap<(String, i64), i64>,
    changed_paths: ChangedPaths,
    /// The decisions journaled rows of each hosted document that is not
    /// ready stored, which the pass has yet to check against what holds
    /// their paths.
    redelivered: BTreeMap<String, ChangedPaths>,
    refusals: Vec<crate::ReplicationRefusal>,
    sharing_declined: Vec<crate::SharingDeclined>,
    record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
    settlement_report_id: Option<String>,
    /// Settlement or deferred replay left work for another pass.
    has_more: bool,
    /// Each hosted document that is not ready, that stopped at a withheld
    /// conflict parent, or whose work would pass the retention limit, whose
    /// ops did not all apply, with the first that did not.
    stopped: BTreeMap<String, ReplicationEnvelope>,
    /// Each document an op held for released retained work, with that op's
    /// coordinate and the binding the hold names.
    released: BTreeMap<String, ReleasedStop>,
    /// Each document whose queued work the pass's drain held for released
    /// retained work, with that hold.
    drain_holds: BTreeMap<String, crate::HostedHold>,
}

impl AppliedPass {
    /// Take what a drain decided for each document it examined: the hold it
    /// left, or none, which clears the hold an earlier drain of the pass
    /// reported. A document it did not examine keeps its entry.
    fn replace_drain_holds(&mut self, examined: BTreeMap<String, Option<crate::HostedHold>>) {
        for (object_id, hold) in examined {
            match hold {
                Some(hold) => self.drain_holds.insert(object_id, hold),
                None => self.drain_holds.remove(&object_id),
            };
        }
    }

    /// Clear each hold an earlier drain reported that names an archived
    /// lineage `cleared` says a later one took every queued row of, by
    /// object id. A hold of another lineage stands.
    fn clear_freed(&mut self, cleared: &BTreeMap<String, BTreeSet<String>>) {
        self.drain_holds.retain(|object_id, hold| {
            !matches!(
                hold,
                crate::HostedHold::ReleasedLineageUnsettled { binding, .. }
                    if cleared
                        .get(object_id)
                        .is_some_and(|lineages| lineages.contains(&binding.lineage_claim_id))
            )
        });
    }
}

type ReleasedStop = (
    (String, i64),
    Box<dohc_engine_collab::live_update_application::ReleasedLineageBinding>,
);

/// Where a pass's apply stands. Ops are named by their index in the pass's
/// ordered ops.
struct ApplyProgress {
    pass: AppliedPass,
    /// Open documents' artifacts are still to recover into the pass.
    recovering: bool,
    completed: Vec<usize>,
    /// The round being applied, and how far into it.
    round: Vec<usize>,
    next: usize,
    /// What the round held for the next one.
    still_retryable: Vec<usize>,
    /// Why each op the round held could not apply.
    retryable_refusals: Vec<(usize, &'static str)>,
    /// Each origin a conflict held in the round, with the conflict's path.
    conflict_waits: BTreeMap<String, Option<String>>,
    first: bool,
    made_progress: bool,
    held: BTreeSet<String>,
    durable: BTreeSet<String>,
    holding: Holding,
    /// Every round ran; only settling what the ops left pending remains.
    rounds_done: bool,
    settlements: crate::moment_apply::pending::PendingSettlementReport,
    /// The archived lineages, as `[version, object, lineage]`, that the
    /// inactive drains before its ops found released tails protect. Those
    /// drains pass over them; the end of the pass decides them again.
    archived_protected: Vec<[String; 3]>,
    /// The documents whose waiting local base the relay can admit only
    /// after every base this pass holds, as its empty push showed.
    unadmitted_bases: crate::ydoc_apply::UnadmittedBases,
    /// What the page's relay order says about its read marks.
    page_reads: dohc_engine_domain::PageReads,
    /// What the pass's recoveries learned from the reader.
    reader: crate::moment_apply::open_artifacts::ReaderWait,
    /// Whether the reader failed a check of a note this pass applied.
    check_failed: bool,
}

enum Applying {
    Done(Box<AppliedPass>),
    /// An op or owner settlement waits for released-tail validation; nothing
    /// of it applied.
    Suspended(Box<dohc_engine_collab::live_update_application::PendingValidation>),
    /// Recovering an open document's artifact waits for the reader to check
    /// it; the pass recovers again once the check ends.
    Checking(SyncError),
}

/// The documents a scope names, each once, with its path.
fn hosted_scope_documents(scope: &HostedScope) -> Result<BTreeMap<String, String>, RelayError> {
    let bounded = |value: &str| {
        crate::model::bounded(value, "hosted scope fields must be non-empty and bounded").is_ok()
    };
    let mut documents = BTreeMap::new();
    if !bounded(&scope.token) {
        return Err(RelayError::InvalidResponse);
    }
    for document in &scope.documents {
        if !bounded(&document.object_id)
            || !bounded(&document.path)
            || documents
                .insert(document.object_id.clone(), document.path.clone())
                .is_some()
        {
            return Err(RelayError::InvalidResponse);
        }
    }
    Ok(documents)
}

fn merge_by_origin(ops: Vec<ReplicationEnvelope>) -> Vec<ReplicationEnvelope> {
    let total = ops.len();
    let mut by_origin = std::collections::HashMap::<String, usize>::new();
    let mut queues = Vec::<Vec<ReplicationEnvelope>>::new();
    for op in ops {
        if let Some(&idx) = by_origin.get(&op.origin_id) {
            queues[idx].push(op);
        } else {
            let idx = queues.len();
            by_origin.insert(op.origin_id.clone(), idx);
            queues.push(vec![op]);
        }
    }
    for queue in &mut queues {
        queue.sort_by_key(|op| op.origin_seq);
        queue.reverse();
    }

    struct OriginHead {
        op: ReplicationEnvelope,
        queue_idx: usize,
    }
    impl PartialEq for OriginHead {
        fn eq(&self, other: &Self) -> bool {
            self.cmp(other) == std::cmp::Ordering::Equal
        }
    }
    impl Eq for OriginHead {}
    impl PartialOrd for OriginHead {
        fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
            Some(self.cmp(other))
        }
    }
    impl Ord for OriginHead {
        fn cmp(&self, other: &Self) -> std::cmp::Ordering {
            // BinaryHeap is a max-heap; reverse so the smallest tuple pops first.
            (
                other.op.recorded_at_ms,
                other.op.origin_id.as_str(),
                other.op.origin_seq,
                other.queue_idx,
            )
                .cmp(&(
                    self.op.recorded_at_ms,
                    self.op.origin_id.as_str(),
                    self.op.origin_seq,
                    self.queue_idx,
                ))
        }
    }

    let mut heap = std::collections::BinaryHeap::with_capacity(queues.len());
    for (queue_idx, queue) in queues.iter_mut().enumerate() {
        if let Some(op) = queue.pop() {
            heap.push(OriginHead { op, queue_idx });
        }
    }
    let mut merged = Vec::with_capacity(total);
    while let Some(OriginHead { op, queue_idx }) = heap.pop() {
        merged.push(op);
        if let Some(next_op) = queues[queue_idx].pop() {
            heap.push(OriginHead {
                op: next_op,
                queue_idx,
            });
        }
    }
    merged
}

/// The origins with operations this store wrote, which a push may send.
///
/// Each step seeks the next origin in `replication_log_own_operations` and so
/// skips that origin's other operations. `SELECT DISTINCT` visits every one
/// of them, which makes each push cost as much as the store's own history is
/// long.
const WORKSPACE_ORIGINS: &str = "\
WITH RECURSIVE own(origin_id) AS ( \
  SELECT MIN(origin_id) FROM replication_log WHERE workspace_id=?1 AND imported=0 \
  UNION ALL \
  SELECT (SELECT MIN(origin_id) FROM replication_log \
          WHERE workspace_id=?1 AND imported=0 AND origin_id>own.origin_id) \
  FROM own WHERE own.origin_id IS NOT NULL) \
SELECT origin_id FROM own WHERE origin_id IS NOT NULL ORDER BY origin_id";

fn list_workspace_origins(
    store: &EngineStore,
    workspace_id: &str,
) -> Result<Vec<String>, SyncError> {
    store.read_with(|conn| {
        let mut statement = conn
            .prepare(WORKSPACE_ORIGINS)
            .map_err(SyncError::corrupt)?;
        let rows = statement
            .query_map([workspace_id], |row| row.get(0))
            .map_err(SyncError::corrupt)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(SyncError::corrupt)
    })
}

/// The documents whose active base this origin journaled only after `head`,
/// with no relay position yet.
fn bases_journaled_after(
    store: &EngineStore,
    workspace_id: &str,
    origin_id: &str,
    head: i64,
) -> Result<crate::ydoc_apply::UnadmittedBases, SyncError> {
    if local_max_origin_seq(store, workspace_id, origin_id)? <= head {
        return Ok(Default::default());
    }
    let rows: Vec<(String, String, String, i64)> = store.read_with(|conn| {
        conn.prepare_cached(
            "SELECT c.version_id,c.object_id,c.lineage_claim_id,c.origin_seq \
               FROM ydoc_base_relay_candidates c \
               JOIN ydoc_docs d USING (workspace_id,version_id,object_id,lineage_claim_id) \
              WHERE c.workspace_id=?1 AND c.origin_id=?2 AND c.origin_seq>?3 \
                AND d.base_relay_seq IS NULL AND d.base_relay_confirmed_absent=0 \
                AND NOT EXISTS (SELECT 1 FROM ydoc_base_relay_candidates e \
                  WHERE e.workspace_id=c.workspace_id AND e.version_id=c.version_id \
                    AND e.object_id=c.object_id AND e.lineage_claim_id=c.lineage_claim_id \
                    AND NOT (e.origin_id=?2 AND e.origin_seq>?3))",
        )
        .and_then(|mut statement| {
            statement
                .query_map(params![workspace_id, origin_id, head], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })?
                .collect()
        })
        .map_err(SyncError::corrupt)
    })?;
    let mut bases = crate::ydoc_apply::UnadmittedBases::new();
    for (version_id, object_id, lineage_claim_id, origin_seq) in rows {
        let key = dohc_engine_collab::DocKey::new(workspace_id, &version_id, &object_id)
            .map_err(SyncError::corrupt)?;
        bases
            .entry(key)
            .or_insert_with(|| crate::ydoc_apply::UnadmittedBase {
                lineage_claim_id,
                candidates: Vec::new(),
            })
            .candidates
            .push((origin_id.to_owned(), origin_seq));
    }
    Ok(bases)
}

/// The highest sequence `origin_id` wrote here. A hosted replica's own lines
/// read their counters too, which outlive the journal rows they numbered.
pub(crate) fn local_max_origin_seq(
    store: &EngineStore,
    workspace_id: &str,
    origin_id: &str,
) -> Result<i64, SyncError> {
    store.read_with(|conn| {
        conn.query_row(
            "SELECT MAX(COALESCE((SELECT MAX(origin_seq) FROM replication_log \
               WHERE workspace_id=?1 AND origin_id=?2),-1), \
             COALESCE((SELECT h.last_outbound_seq FROM hosted_replicas h \
               JOIN sync_identity i ON i.workspace_id=h.workspace_id \
               WHERE h.workspace_id=?1 AND i.origin_id=?2),-1), \
             COALESCE((SELECT last_outbound_seq FROM hosted_document_lines \
               WHERE workspace_id=?1 AND origin_id=?2),-1))",
            params![workspace_id, origin_id],
            |row| row.get(0),
        )
        .map_err(SyncError::corrupt)
    })
}

fn validate_push_response(
    response: &PushResponse,
    batch: &[ReplicationEnvelope],
    local_max: i64,
    hosted: bool,
) -> Result<(), RelayError> {
    crate::settlement_publication::validate_push_refusals(&response.settlement_refusals, batch)?;
    crate::hosted::validate_push_refusals(response, batch, hosted)?;
    let last = batch
        .last()
        .map(|op| op.origin_seq)
        .ok_or(RelayError::InvalidResponse)?;
    if response.accepted != batch.len()
        || response
            .inserted
            .checked_add(response.skipped)
            .is_none_or(|total| total != response.accepted)
        || !(-1..=crate::MAX_WIRE_INTEGER).contains(&response.current_max_origin_seq)
        || response.current_max_origin_seq < last
    {
        return Err(RelayError::InvalidResponse);
    }
    if response.current_max_origin_seq > local_max {
        return Err(RelayError::OriginDiverged);
    }
    Ok(())
}

/// A share log answers for its whole batch: only the hosted log refuses ops one at a time.
pub(crate) fn validate_share_push_response(
    push: &PushResponse,
    batch_len: usize,
) -> Result<(), RelayError> {
    if push.accepted != batch_len
        || push.inserted.checked_add(push.skipped) != Some(push.accepted)
        || !push.hosted_refusals.is_empty()
    {
        return Err(RelayError::InvalidResponse);
    }
    Ok(())
}

pub(crate) fn validate_probe_response(response: &PushResponse) -> Result<(), RelayError> {
    if !response.settlement_refusals.is_empty()
        || !response.hosted_refusals.is_empty()
        || response.accepted != 0
        || response.inserted != 0
        || response.skipped != 0
        || !(-1..=crate::MAX_WIRE_INTEGER).contains(&response.current_max_origin_seq)
    {
        return Err(RelayError::InvalidResponse);
    }
    Ok(())
}

pub(crate) fn reference_error(error: DomainError) -> RelayError {
    match error {
        DomainError::Storage(StorageError::FileLocked) => RelayError::StoreBusy,
        error => RelayError::Local(error.code().to_owned()),
    }
}

fn register_reference_probe(
    transport: &impl RelayTransport,
    workspace_id: &str,
    identity: &crate::SyncIdentity,
    references: &[WorkReferenceMapping],
    registered: &mut BTreeSet<String>,
) -> Result<(), RelayError> {
    let mut request = push_probe_request(workspace_id, identity, &identity.origin_id, -1);
    request.work_references = references.to_vec();
    let response = transport.push(request)?;
    validate_probe_response(&response)?;
    confirm_reference_registration(references, registered, &response)?;
    Ok(())
}

/// Tell an owner's other computers what their widgets are waiting for. Only the
/// large file sender can make this probe, never a normal push or a share.
/// An older relay can defer registration until it receives the file.
pub(crate) fn register_large_file_references(
    transport: &impl RelayTransport,
    store: &mut EngineStore,
    identity: &crate::SyncIdentity,
    references: &[WorkReferenceMapping],
) -> Result<(), RelayError> {
    let workspace_id = &identity.workspace_id;
    let mut request = push_probe_request(workspace_id, identity, &identity.origin_id, -1);
    request.pending_large_files = true;
    request.work_references = references.to_vec();
    let response = transport.push(request)?;
    validate_probe_response(&response)?;
    let mut registered = BTreeSet::new();
    confirm_reference_registration(references, &mut registered, &response)?;
    acknowledge_work_references(store, workspace_id, &response.registered_references)
        .map_err(reference_error)
}

fn received_work_reference_mappings(
    store: &EngineStore,
    workspace_id: &str,
    boundary: &crate::ShareBoundary,
    mappings: &[WorkReferenceMapping],
) -> Result<Vec<WorkReferenceMapping>, RelayError> {
    use dohc_engine_domain::work_references::WorkTarget;
    store.read_with(|conn| -> Result<_, SyncError> {
        let mut received = Vec::new();
        for mapping in mappings {
            let mut mapping = mapping.clone();
            let admitted = match &mut mapping.target {
                WorkTarget::File { version_id, object_id }
                | WorkTarget::App { version_id, object_id }
                | WorkTarget::DocumentCollection { version_id, object_id } => {
                    let grant = boundary.granted.as_ref();
                    if let Some(grant) = grant.filter(|grant| version_id.as_str() == grant.version_id.as_deref().unwrap_or("main")) {
                        let path = crate::share::object_main_path(conn, workspace_id, object_id)?;
                        let admitted = received_object_token(object_id) && path.as_deref()
                            .is_some_and(|path| crate::share::tracked_path_within_grant(path, grant));
                        if admitted { *version_id = "main".to_owned(); }
                        admitted
                    } else { false }
                }
                WorkTarget::DocumentRecord { version_id, record_id } => {
                    if let Some(grant) = boundary.granted.as_ref().filter(|grant| version_id.as_str() == grant.version_id.as_deref().unwrap_or("main")) {
                        let row: Option<(String, String)> = conn.query_row(
                            "SELECT s.path,s.object_id FROM collection_records r JOIN snapshots s \
                             ON s.workspace_id=r.workspace_id AND s.version_id=r.version_id AND s.object_id=r.object_id \
                             WHERE r.workspace_id=?1 AND r.version_id='main' AND r.record_id=?2",
                            params![workspace_id, record_id.as_str()], |row| Ok((row.get(0)?,row.get(1)?)))
                            .optional().map_err(SyncError::corrupt)?;
                        let admitted = row.is_some_and(|(path, object)| received_object_token(&object) &&
                            crate::share::tracked_path_within_grant(&path, grant));
                        if admitted { *version_id = "main".to_owned(); }
                        admitted
                    } else { false }
                }
                WorkTarget::Message { message_id, thread_id, channel_id } => {
                    let row: Option<(Option<String>, Option<String>, Option<String>)> = conn.query_row(
                        "SELECT t.channel_id,w.wire_id,t.linked_object_id FROM chat_messages m \
                         JOIN chat_threads t ON t.workspace_id=m.workspace_id AND t.thread_id=m.thread_id \
                         LEFT JOIN chat_channel_wire_ids w ON w.workspace_id=t.workspace_id AND w.channel_id=t.channel_id \
                         WHERE m.workspace_id=?1 AND m.message_id=?2 AND m.thread_id=?3",
                        params![workspace_id, message_id.as_str(), thread_id.as_str()], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))
                        .optional().map_err(SyncError::corrupt)?;
                    if let Some((local_channel, wire, object)) = row {
                        let admitted = if boundary.surface == crate::ShareSurface::SharedChannel {
                            boundary.channel_wire_id.is_some() && wire == boundary.channel_wire_id
                        } else if let (Some(grant), Some(object)) = (&boundary.granted, object) {
                            crate::share::object_main_path(conn, workspace_id, &object)?.as_deref()
                                .is_some_and(|path| crate::share::file_chat_within_grant(path, grant))
                        } else { false };
                        if admitted { *channel_id = local_channel; }
                        admitted
                    } else { false }
                }
                WorkTarget::Thread { thread_id, channel_id } => {
                    let row: Option<(Option<String>, Option<String>, Option<String>)> = conn.query_row(
                        "SELECT t.channel_id,w.wire_id,t.linked_object_id FROM chat_threads t \
                         LEFT JOIN chat_channel_wire_ids w ON w.workspace_id=t.workspace_id AND w.channel_id=t.channel_id \
                         WHERE t.workspace_id=?1 AND t.thread_id=?2",
                        params![workspace_id, thread_id.as_str()], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))
                        .optional().map_err(SyncError::corrupt)?;
                    if let Some((local_channel, wire, object)) = row {
                        let admitted = if boundary.surface == crate::ShareSurface::SharedChannel {
                            boundary.channel_wire_id.is_some() && wire == boundary.channel_wire_id
                        } else if let (Some(grant), Some(object)) = (&boundary.granted, object) {
                            crate::share::object_main_path(conn, workspace_id, &object)?.as_deref()
                                .is_some_and(|path| crate::share::file_chat_within_grant(path, grant))
                        } else { false };
                        if admitted { *channel_id = local_channel; }
                        admitted
                    } else { false }
                }
                // Only the shared chat, under the id this store gave it.
                WorkTarget::Chat { channel_id } => {
                    let local: Option<String> = match (&boundary.surface, &boundary.channel_wire_id) {
                        (crate::ShareSurface::SharedChannel, Some(wire)) => conn.query_row(
                            "SELECT channel_id FROM chat_channel_wire_ids WHERE workspace_id=?1 AND wire_id=?2",
                            params![workspace_id, wire], |row| row.get(0))
                            .optional().map_err(SyncError::corrupt)?,
                        _ => None,
                    };
                    match local {
                        Some(local) => { *channel_id = local; true }
                        None => false,
                    }
                }
                // The relay serves a list's mapping to a received share only
                // when the reader's data grant reads that list, and it checks
                // every read and change again. Records have no such check yet.
                WorkTarget::TransactionalCollection { .. } => {
                    boundary.surface == crate::ShareSurface::ShareView && boundary.granted.is_some()
                }
                WorkTarget::TransactionalRecord { .. } => false,
            };
            if admitted { received.push(mapping); }
        }
        Ok(received)
    }).map_err(local)
}

fn references_for_batch(
    store: &EngineStore,
    workspace_id: &str,
    ops: &[ReplicationEnvelope],
    pending: &[WorkReferenceMapping],
    registered: &BTreeSet<String>,
) -> Result<Vec<WorkReferenceMapping>, RelayError> {
    use dohc_engine_domain::work_references::{
        WORK_REFERENCE_BATCH, WorkReferenceResolution, resolve_work_reference,
    };
    let mut required = BTreeMap::new();
    for op in ops {
        if op.op_kind != "chat.message.append" {
            continue;
        }
        let Some(body) = op.payload.get("body").and_then(serde_json::Value::as_str) else {
            continue;
        };
        for token in body.split("@[work:").skip(1) {
            let Some(reference) = token.get(..43) else {
                continue;
            };
            if !matches!(token.as_bytes().get(43), Some(b']' | b'#')) {
                continue;
            }
            let local_binding = store.read_with(|conn| conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM work_references WHERE workspace_id=?1 AND reference=?2)",
                params![workspace_id, reference], |row| row.get::<_, bool>(0))).map_err(|error| local(SyncError::corrupt(error)))?;
            if !local_binding {
                continue;
            }
            if let WorkReferenceResolution::Found {
                reference,
                target,
                created_at_ms,
                ..
            } =
                resolve_work_reference(store, workspace_id, reference).map_err(reference_error)?
            {
                required.insert(
                    reference.clone(),
                    WorkReferenceMapping {
                        reference,
                        target,
                        created_at_ms,
                    },
                );
            }
        }
    }
    required.retain(|reference, _| !registered.contains(reference));
    for mapping in pending {
        if registered.contains(&mapping.reference) {
            continue;
        }
        if required.len() >= WORK_REFERENCE_BATCH {
            break;
        }
        required
            .entry(mapping.reference.clone())
            .or_insert_with(|| mapping.clone());
    }
    Ok(required.into_values().collect())
}

fn confirm_reference_registration(
    sent: &[WorkReferenceMapping],
    registered: &mut BTreeSet<String>,
    response: &PushResponse,
) -> Result<(), RelayError> {
    if response.registered_references.len() > sent.len()
        || response
            .registered_references
            .iter()
            .any(|reference| !sent.iter().any(|mapping| &mapping.reference == reference))
    {
        return Err(RelayError::InvalidResponse);
    }
    registered.extend(response.registered_references.iter().cloned());
    Ok(())
}

fn push_probe_request(
    workspace_id: &str,
    identity: &crate::SyncIdentity,
    origin_id: &str,
    after_seq: i64,
) -> PushRequest {
    PushRequest {
        pending_large_files: false,
        work_references: Vec::new(),
        workspace_id: workspace_id.to_owned(),
        replication_epoch: identity.replication_epoch.clone(),
        stream_identity: identity.stream_identity.clone(),
        origin_id: origin_id.to_owned(),
        after_seq,
        ops: Vec::new(),
    }
}

fn validate_pull_page(
    response: &PullResponse,
    workspace_id: &str,
    cursor: i64,
) -> Result<(), RelayError> {
    validate_log_page(
        &response.ops,
        response.next_cursor,
        response.has_more,
        workspace_id,
        cursor,
        false,
    )
}

/// A hosted page may end past its last op: the scoped feed's cursor passes
/// the rows it withholds.
fn validate_hosted_page(
    response: &HostedPullResponse,
    workspace_id: &str,
    cursor: i64,
) -> Result<(), RelayError> {
    validate_log_page(
        &response.ops,
        response.next_cursor,
        response.has_more,
        workspace_id,
        cursor,
        true,
    )
}

fn validate_log_page(
    ops: &[ReplicationEnvelope],
    next_cursor: i64,
    has_more: bool,
    workspace_id: &str,
    cursor: i64,
    passes_withheld_rows: bool,
) -> Result<(), RelayError> {
    if ops.len() > crate::MAX_PULL_OPS
        || !(0..=crate::MAX_WIRE_INTEGER).contains(&next_cursor)
        || (!has_more && next_cursor < cursor)
    {
        return Err(RelayError::InvalidResponse);
    }
    if has_more && next_cursor <= cursor {
        return Err(RelayError::NoProgress);
    }
    let mut previous = cursor;
    for op in ops {
        if op.workspace_id != workspace_id || op.validate().is_err() {
            return Err(RelayError::InvalidResponse);
        }
        let relay_seq = op.relay_seq.ok_or(RelayError::InvalidResponse)?;
        if relay_seq <= previous || relay_seq > next_cursor {
            return Err(RelayError::InvalidResponse);
        }
        previous = relay_seq;
    }
    if !passes_withheld_rows && previous != next_cursor {
        return Err(RelayError::InvalidResponse);
    }
    Ok(())
}

fn validate_share_page(
    ops: &[ShareReplicationEnvelope],
    next_cursor: i64,
    has_more: bool,
    cursor: i64,
) -> Result<(), RelayError> {
    if ops.len() > crate::MAX_PULL_OPS
        || !(0..=crate::MAX_WIRE_INTEGER).contains(&next_cursor)
        || next_cursor < cursor
        || (has_more && next_cursor <= cursor)
        || !(ops.iter().filter_map(|op| op.relay_seq))
            .chain([next_cursor])
            .is_sorted()
    {
        return Err(RelayError::InvalidResponse);
    }
    Ok(())
}

/// Why a served op could not become an envelope, kept whole so the refusal can
/// name it. The op kind travels with it because the envelope was never built.
struct ShareEnvelopeError {
    op_kind: String,
    cause: EnvelopeRefusal,
}

struct EnvelopeRefusal {
    code: &'static str,
    detail: String,
}

impl EnvelopeRefusal {
    const fn code(&self) -> &'static str {
        self.code
    }
}

/// The namespace that keeps a page position out of the relay's identity space.
///
/// A unit separator, and the reason is mechanical: a relay origin id becomes a
/// coordinate only through `usable_coordinate`, which runs
/// `crate::model::bounded`, which rejects every ASCII control byte. So no id
/// the relay can serve begins with this, and the two spaces cannot meet. The
/// readable part after it is for a human reading a registry file and carries
/// no guarantee at all — without this prefix, a relay origin literally named
/// `share-page:0` at seq 1 would be the same durable coordinate as the op at
/// index 1 of the page fetched at cursor 0, and the recipient's merge would
/// read the second as a retry of the first.
///
/// `page_position_origins_cannot_alias_a_relay_origin` holds the two ends
/// together, so relaxing `bounded` breaks a test rather than a boundary.
const PAGE_POSITION_NAMESPACE: char = '\u{1f}';

/// The identity for an op whose own coordinate is unusable: where it sat in
/// the page.
///
/// Idempotent across re-pulls, which is what a durable record needs. A page is
/// fetched at a cursor and the relay's log is append-only, so the same cursor
/// returns the same ops in the same order and the same op lands on the same
/// coordinate — the recipient's merge then recognizes it as one it already
/// counted. A relay that answers the same cursor with different ops can make
/// two of them share a coordinate; that costs one entry in a bounded list, and
/// the relay was lying about its log.
pub(crate) fn page_position_origin(page_cursor: i64, index: usize) -> (String, i64) {
    (
        format!("{PAGE_POSITION_NAMESPACE}share-page:{page_cursor}"),
        index as i64,
    )
}

/// The origin coordinate a refusal can be filed under, or `None` when the op
/// carries none this record could ever match again.
fn usable_coordinate(op: &ShareReplicationEnvelope) -> Option<(String, i64)> {
    if crate::model::bounded(&op.origin_id, "origin").is_err() {
        return None;
    }
    if op.origin_seq < 0 || op.origin_seq > crate::model::MAX_WIRE_INTEGER {
        return None;
    }
    Some((op.origin_id.clone(), op.origin_seq))
}

fn share_envelope(
    workspace_id: &str,
    op: ShareReplicationEnvelope,
) -> Result<ReplicationEnvelope, ShareEnvelopeError> {
    let op_kind = op.op_kind.clone();
    let envelope = ReplicationEnvelope {
        settlement_admission: None,
        admitted_author_snapshot: None,
        workspace_id: workspace_id.to_owned(),
        origin_id: op.origin_id,
        origin_seq: op.origin_seq,
        relay_seq: op.relay_seq,
        op_kind: op.op_kind,
        payload: op.payload,
        recorded_at_ms: op.recorded_at_ms,
    };
    if let Err(error) = envelope.validate() {
        return Err(ShareEnvelopeError {
            op_kind,
            cause: describe_envelope_refusal(&envelope, error),
        });
    }
    Ok(envelope)
}

/// The refusal message, with the numbers where the check has them.
///
/// `ReplicationEnvelope::validate` answers with a static reason, so the
/// oversized-payload case is measured here for the report — the same
/// measurement, taken again to say how far over the op was rather than only
/// that it was over. A caller that cannot see the size cannot tell a payload
/// one byte past the limit from one ten times it.
fn describe_envelope_refusal(envelope: &ReplicationEnvelope, error: SyncError) -> EnvelopeRefusal {
    let code = error.code();
    // In the order `ReplicationEnvelope::validate` checks them, so the branch
    // taken here is the one that actually refused.
    //
    // The origin id first, and it matters most: an op whose origin id is
    // unusable is filed under its page position, so the reader never sees the
    // value at all and cannot tell an empty one from a small overrun or from
    // a hundred kilobytes.
    // The clause that fired, from the validator itself. An id can break this
    // rule three ways, and citing the length bound for one that satisfies it
    // names a constraint the op met.
    if let Some(clause) = crate::model::unbounded_clause(&envelope.origin_id) {
        return EnvelopeRefusal {
            code,
            detail: format!("{error}: {clause}"),
        };
    }
    // Then the sequence, the coordinate's other half and refused for the same
    // reason it is unusable AS a coordinate: an op with one is filed under its
    // page position, so this value never reaches the reader either.
    if envelope.origin_seq < 0 || envelope.origin_seq > crate::model::MAX_WIRE_INTEGER {
        return EnvelopeRefusal {
            code,
            detail: format!(
                "{error}: 0 to {} inclusive, offered {}",
                crate::model::MAX_WIRE_INTEGER,
                envelope.origin_seq
            ),
        };
    }
    // Then the op kind, for the same reason: the refusal replaces an unusable
    // kind with a placeholder, so without the numbers a reader cannot tell a
    // one-byte overrun from a kilobyte of junk.
    let op_kind_bytes = envelope.op_kind.len();
    if envelope.op_kind.is_empty() || op_kind_bytes > crate::model::MAX_OP_KIND_BYTES {
        return EnvelopeRefusal {
            code,
            detail: format!(
                "{error}: at most {} bytes, offered {op_kind_bytes} bytes",
                crate::model::MAX_OP_KIND_BYTES
            ),
        };
    }
    let observed = serde_json::to_vec(&envelope.payload)
        .map(|encoded| encoded.len())
        .ok();
    match observed {
        Some(observed) if observed > crate::model::MAX_PAYLOAD_JSON_BYTES => EnvelopeRefusal {
            code,
            detail: format!(
                "{error}: at most {} bytes, offered {observed} bytes",
                crate::model::MAX_PAYLOAD_JSON_BYTES
            ),
        },
        _ => EnvelopeRefusal {
            code,
            detail: error.to_string(),
        },
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SharedPushState {
    scanned_seq: i64,
    dense_seq: Option<i64>,
    /// A received canvas's Comments sent without an answer. The scan
    /// position and the relay sequence above already count them.
    unanswered: Option<UnansweredBatch>,
}

/// Comments the relay may hold: the eligible ops in `(after, through]`,
/// numbered from `dense + 1`. Until a push at Comment hears what became of
/// them, nothing new takes a relay sequence, and a share lowered to View
/// never sets them aside as unsent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct UnansweredBatch {
    after: i64,
    through: i64,
    dense: i64,
}

fn read_shared_push_state(
    store: &EngineStore,
    workspace_id: &str,
    share_id: &str,
) -> Result<SharedPushState, RelayError> {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT pushed_seq,dense_seq,unanswered_after,unanswered_through,unanswered_dense \
                 FROM shared_channel_push_state WHERE workspace_id=?1 AND share_id=?2",
                params![workspace_id, share_id],
                |row| {
                    let unanswered = match (row.get(2)?, row.get(3)?, row.get(4)?) {
                        (Some(after), Some(through), Some(dense)) => Some(UnansweredBatch {
                            after,
                            through,
                            dense,
                        }),
                        // The table's CHECK keeps the three together.
                        _ => None,
                    };
                    Ok(SharedPushState {
                        scanned_seq: row.get(0)?,
                        dense_seq: row.get(1)?,
                        unanswered,
                    })
                },
            )
            .optional()
            .map(|value| {
                value.unwrap_or(SharedPushState {
                    scanned_seq: -1,
                    dense_seq: Some(-1),
                    unanswered: None,
                })
            })
            .map_err(SyncError::corrupt)
        })
        .map_err(local)
}

/// Writes a received canvas's whole push state, the record of an unanswered
/// batch included, with `refused` set aside as a refusal in the same write.
/// So a crash never leaves a refused comment that a later push sends again.
#[allow(clippy::too_many_arguments)]
fn write_shared_push_record(
    store: &mut EngineStore,
    workspace_id: &str,
    share_id: &str,
    scanned_seq: i64,
    dense_seq: i64,
    unanswered: Option<UnansweredBatch>,
    refused: Option<(&str, i64, &str)>,
    faults: &dyn FaultInjector,
) -> Result<(), RelayError> {
    let wire = -1..=crate::MAX_WIRE_INTEGER;
    if !wire.contains(&scanned_seq)
        || !wire.contains(&dense_seq)
        || unanswered.is_some_and(|batch| {
            !wire.contains(&batch.after)
                || !wire.contains(&batch.through)
                || !wire.contains(&batch.dense)
        })
    {
        return Err(RelayError::InvalidResponse);
    }
    let outcome = store
        .write_with(faults, |tx| {
            if let Some((origin_id, origin_seq, op_kind)) = refused {
                tx.execute(
                    "INSERT INTO replication_pending_refusals \
                     (workspace_id,origin_id,origin_seq,op_kind,reason_code,reason_message) \
                     VALUES (?1,?2,?3,?4,'invalid-input',?5) \
                     ON CONFLICT(workspace_id,origin_id,origin_seq) DO NOTHING",
                    params![
                        workspace_id,
                        origin_id,
                        origin_seq,
                        op_kind,
                        SHARE_CHAT_REFUSED
                    ],
                )
                .map_err(SyncError::persist)?;
            }
            tx.execute(
                "INSERT INTO shared_channel_push_state \
                 (workspace_id,share_id,pushed_seq,dense_seq,\
                 unanswered_after,unanswered_through,unanswered_dense) \
                 VALUES (?1,?2,?3,?4,?5,?6,?7) \
                 ON CONFLICT(workspace_id,share_id) DO UPDATE SET \
                 pushed_seq=excluded.pushed_seq,dense_seq=excluded.dense_seq,\
                 unanswered_after=excluded.unanswered_after,\
                 unanswered_through=excluded.unanswered_through,\
                 unanswered_dense=excluded.unanswered_dense",
                params![
                    workspace_id,
                    share_id,
                    scanned_seq,
                    dense_seq,
                    unanswered.map(|batch| batch.after),
                    unanswered.map(|batch| batch.through),
                    unanswered.map(|batch| batch.dense),
                ],
            )
            .map_err(SyncError::persist)?;
            Ok::<(), SyncError>(())
        })
        .map_err(local)?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RelayError::Local("injected-crash".to_owned()));
    }
    Ok(())
}

/// Whether the relay may have stored a share-log push that failed with
/// `error`. Every answer the relay gives means it stored nothing: the append
/// and its access checks run in one transaction, and only the response
/// follows its commit. So do the refusals this computer makes before
/// sending. No answer, a server error a gateway may have sent after the
/// commit, and an answer that fails its checks leave it unknown.
fn relay_may_hold_push(error: &RelayError) -> bool {
    match error {
        RelayError::Partitioned
        | RelayError::ServerInternal
        | RelayError::InvalidResponse
        | RelayError::OriginDiverged
        | RelayError::NoProgress
        | RelayError::StoreBusy
        | RelayError::HostedRefusal(_)
        | RelayError::ValidationPending(_)
        | RelayError::Local(_)
        | RelayError::RepairPending => true,
        RelayError::HttpStatus(status) => *status >= 500,
        RelayError::Unauthorized
        | RelayError::BadRequest
        | RelayError::Conflict
        | RelayError::WorkspaceUnavailable
        | RelayError::LargeFilesUnsupported
        | RelayError::BlobMissing
        | RelayError::BlobReferenceMissing
        | RelayError::BlobInvalid
        | RelayError::ShareBlobOverCeiling { .. }
        | RelayError::ShareOpInvalid { .. }
        | RelayError::BlobTooLarge { .. }
        | RelayError::KeyEnvelopeMissing
        | RelayError::ShareUnavailable
        | RelayError::EpochSuperseded
        | RelayError::IdentityNotRecognized
        | RelayError::IdentityRequired
        | RelayError::ClaimRefused(_)
        | RelayError::StreamIdentityMismatch
        | RelayError::SettlementProofBudget
        | RelayError::ServerBusy
        | RelayError::AuthorshipMismatch
        | RelayError::UnknownChatOperation
        | RelayError::ShareReadOnly
        | RelayError::ShareOperationRejected
        | RelayError::PayloadTooLarge
        | RelayError::PresenceCapacity
        | RelayError::QuotaExceeded
        | RelayError::DiscussionRateLimited
        | RelayError::LinkReadRateLimited
        | RelayError::ShareAccessRateLimited
        | RelayError::SelfShare
        | RelayError::AmbiguousSelector
        | RelayError::InvalidChannel
        | RelayError::ApiVersionTooOld
        | RelayError::ApiVersionTooNew
        | RelayError::MethodNotAllowed
        | RelayError::Forbidden
        | RelayError::UnknownServerCode(_)
        | RelayError::HttpsRequired => false,
    }
}

fn share_op_bytes(op: &ShareReplicationEnvelope) -> usize {
    push_op_bytes(&op.op_kind, op.payload.to_string().len())
}

fn share_batch_bytes(batch: &[(i64, ShareReplicationEnvelope)]) -> usize {
    batch.iter().map(|(_, op)| share_op_bytes(op)).sum()
}

struct SharedBatchSent {
    pushed: usize,
    set_aside: usize,
    /// The relay sequence of the last op the relay took.
    dense_seq: i64,
}

/// A batch recorded as unanswered while its ops go one at a time.
#[derive(Debug, Clone, Copy)]
struct HeldBatch {
    /// The scan position the record set, kept throughout.
    scanned_seq: i64,
    /// The relay sequence the push state keeps while the record stands.
    dense_seq: i64,
    unanswered: UnansweredBatch,
    send: RecordedSend,
}

/// Who sent a recorded batch before this run's sends of it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RecordedSend {
    /// A send that never heard back, so the relay may hold any of it
    /// whatever these sends hear.
    Unanswered,
    /// Only this request, so an answer now means the relay holds none of
    /// what it has not yet taken. With `awaited`, this run's first send is
    /// one the last run made, and the transport holds its answer.
    Own { awaited: bool },
}

/// Sets aside every post in `scope` not yet sent, sending none, and moves the
/// push past them. A set-aside op takes no relay sequence, as in
/// `send_shared_batch`, so the posts after it stay dense. Each page's
/// refusals and the push state commit together, so a crash never leaves a
/// post that Notices calls unsent for a later push to send. A batch recorded
/// as unanswered sits at or before the push position, so it is never set
/// aside here, and its record stays.
///
/// A Room's thread or channel is no post. The push moves only as far as the
/// last post set aside, and a create it moves past is journaled again after
/// it in the same write. A later push gives the relay the thread once, and a later
/// post in it reaches the owner. Only the thread goes, never the posts set
/// aside in it.
fn set_unsent_shared_chat_aside(
    store: &mut EngineStore,
    workspace_id: &str,
    share_id: &str,
    identity: &crate::journal::SyncIdentity,
    scope: SharedPushScope<'_>,
    reason: &str,
    faults: &dyn FaultInjector,
) -> Result<SharedChannelPushOutcome, RelayError> {
    if store.is_passive() {
        return Err(local(SyncError::InvalidInput {
            reason: "passive store cannot write to the relay",
        }));
    }
    let state = read_shared_push_state(store, workspace_id, share_id)?;
    let dense_seq = match state.dense_seq {
        Some(dense_seq) => dense_seq,
        None => shared_dense_seq_through(
            store,
            workspace_id,
            &identity.origin_id,
            scope,
            state.scanned_seq,
        )?,
    };
    if !(-1..=crate::MAX_WIRE_INTEGER).contains(&dense_seq) {
        return Err(RelayError::InvalidResponse);
    }
    // What was journaled before this started: a thread journaled again here
    // waits for a later push.
    let through = local_max_origin_seq(store, workspace_id, &identity.origin_id).map_err(local)?;
    let mut pushed_seq = state.scanned_seq;
    let mut after = state.scanned_seq;
    let mut set_aside = 0_usize;
    // Thread and channel creates not yet behind the push position.
    let mut threads = Vec::new();
    loop {
        let mut page = list_replication_ops(
            store,
            workspace_id,
            &identity.origin_id,
            after,
            crate::MAX_PULL_OPS,
        )
        .map_err(local)?;
        page.retain(|op| op.origin_seq <= through);
        let Some(page_last) = page.last().map(|op| op.origin_seq) else {
            break;
        };
        if !(-1..=crate::MAX_WIRE_INTEGER).contains(&page_last) {
            return Err(RelayError::InvalidResponse);
        }
        let mut unsent = Vec::new();
        let mut passed = Vec::new();
        for op in page {
            if !shared_chat_op_allowed(store, workspace_id, scope, &op)? {
                continue;
            }
            if matches!(scope, SharedPushScope::Channel(_))
                && matches!(
                    op.op_kind.as_str(),
                    "chat.channel.create" | "chat.thread.create"
                )
            {
                let payload =
                    serde_json::to_string(&op.payload).map_err(|_| RelayError::InvalidResponse)?;
                threads.push((op.op_kind, payload, op.recorded_at_ms));
            } else {
                passed.append(&mut threads);
                pushed_seq = op.origin_seq;
                unsent.push((op.origin_seq, op.op_kind));
            }
        }
        after = page_last;
        if unsent.is_empty() {
            continue;
        }
        let outcome = store
            .write_with(faults, |tx| {
                for (origin_seq, op_kind) in &unsent {
                    tx.execute(
                        "INSERT INTO replication_pending_refusals \
                         (workspace_id,origin_id,origin_seq,op_kind,reason_code,reason_message) \
                         VALUES (?1,?2,?3,?4,'invalid-input',?5) \
                         ON CONFLICT(workspace_id,origin_id,origin_seq) DO NOTHING",
                        params![
                            workspace_id,
                            identity.origin_id,
                            origin_seq,
                            op_kind,
                            reason
                        ],
                    )
                    .map_err(SyncError::persist)?;
                }
                for (op_kind, payload, recorded_at_ms) in &passed {
                    crate::journal::journal_local_payload_json_in_tx(
                        tx,
                        workspace_id,
                        op_kind,
                        payload,
                        *recorded_at_ms,
                    )?;
                }
                tx.execute(
                    "INSERT INTO shared_channel_push_state \
                     (workspace_id,share_id,pushed_seq,dense_seq) VALUES (?1,?2,?3,?4) \
                     ON CONFLICT(workspace_id,share_id) DO UPDATE SET \
                     pushed_seq=excluded.pushed_seq,dense_seq=excluded.dense_seq",
                    params![workspace_id, share_id, pushed_seq, dense_seq],
                )
                .map_err(SyncError::persist)?;
                Ok::<(), SyncError>(())
            })
            .map_err(local)?;
        if matches!(outcome, TxnOutcome::Crashed { .. }) {
            return Err(RelayError::Local("injected-crash".to_owned()));
        }
        set_aside += unsent.len();
    }
    if state.dense_seq.is_none() && pushed_seq == state.scanned_seq {
        write_shared_push_state(store, workspace_id, share_id, pushed_seq, dense_seq, faults)?;
    }
    Ok(SharedChannelPushOutcome {
        set_aside,
        ..SharedChannelPushOutcome::default()
    })
}

/// Whether a message of this view's in `scope` hasn't surely reached the
/// relay: one not yet sent, or one sent in a batch without an answer.
fn message_waits(
    store: &EngineStore,
    workspace_id: &str,
    share_id: &str,
    origin_id: &str,
    scope: SharedPushScope<'_>,
) -> Result<bool, RelayError> {
    let state = read_shared_push_state(store, workspace_id, share_id)?;
    let unanswered = |seq: i64| {
        state
            .unanswered
            .is_some_and(|batch| batch.after < seq && seq <= batch.through)
    };
    let mut after = state.unanswered.map_or(state.scanned_seq, |batch| {
        batch.after.min(state.scanned_seq)
    });
    loop {
        let page = list_replication_ops(store, workspace_id, origin_id, after, crate::MAX_PULL_OPS)
            .map_err(local)?;
        let Some(page_last) = page.last().map(|op| op.origin_seq) else {
            return Ok(false);
        };
        for op in page {
            if op.op_kind == "chat.message.append"
                && (op.origin_seq > state.scanned_seq || unanswered(op.origin_seq))
                && shared_chat_op_allowed(store, workspace_id, scope, &op)?
            {
                return Ok(true);
            }
        }
        after = page_last;
    }
}

/// Where each named post of this view stands in a shared channel's push:
/// set aside, sent without an answer, sent, or not yet sent. All of it is
/// read from what this device keeps, so it holds whatever earlier passes and
/// pushes did, failed ones included. A name this view never posted is left
/// out.
fn shared_post_states(
    store: &EngineStore,
    workspace_id: &str,
    share_id: &str,
    origin_id: &str,
    posts: &[String],
) -> Result<Vec<SharedPost>, RelayError> {
    if posts.is_empty() {
        return Ok(Vec::new());
    }
    let state = read_shared_push_state(store, workspace_id, share_id)?;
    let names = serde_json::to_string(posts).map_err(|_| RelayError::InvalidResponse)?;
    let rows: Vec<(String, i64, Option<String>)> = store
        .read_with(|conn| {
            let mut statement = conn
                .prepare(
                    "SELECT json_extract(r.payload_json,'$.messageId'),r.origin_seq,p.reason_message \
                     FROM replication_log r LEFT JOIN replication_pending_refusals p \
                       ON p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id \
                      AND p.origin_seq=r.origin_seq \
                     WHERE r.workspace_id=?1 AND r.origin_id=?2 AND r.op_kind='chat.message.append' \
                       AND json_extract(r.payload_json,'$.messageId') IN (SELECT value FROM json_each(?3)) \
                     ORDER BY r.origin_seq",
                )
                .map_err(SyncError::corrupt)?;
            statement
                .query_map(params![workspace_id, origin_id, names], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?))
                })
                .map_err(SyncError::corrupt)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(SyncError::corrupt)
        })
        .map_err(local)?;
    Ok(rows
        .into_iter()
        .map(|(message_id, origin_seq, reason)| {
            let state = match reason.as_deref() {
                Some(SHARE_CHAT_WITHHELD) => SharedPostState::Withheld,
                Some(_) => SharedPostState::Refused,
                None if state.unanswered.is_some_and(|batch| {
                    batch.after < origin_seq && origin_seq <= batch.through
                }) =>
                {
                    SharedPostState::Unanswered
                }
                None if origin_seq <= state.scanned_seq => SharedPostState::Sent,
                None => SharedPostState::Unsent,
            };
            SharedPost { message_id, state }
        })
        .collect())
}

/// Keeps a chat op the relay refused as a pending refusal on its local
/// coordinate. Notices shows it, and its chat message reads as refused.
fn set_shared_op_aside(
    store: &mut EngineStore,
    workspace_id: &str,
    origin_id: &str,
    origin_seq: i64,
    op_kind: &str,
    faults: &dyn FaultInjector,
) -> Result<(), RelayError> {
    let outcome = store
        .write_with(faults, |tx| {
            tx.execute(
                "INSERT INTO replication_pending_refusals \
                 (workspace_id,origin_id,origin_seq,op_kind,reason_code,reason_message) \
                 VALUES (?1,?2,?3,?4,'invalid-input',?5) \
                 ON CONFLICT(workspace_id,origin_id,origin_seq) DO NOTHING",
                params![
                    workspace_id,
                    origin_id,
                    origin_seq,
                    op_kind,
                    SHARE_CHAT_REFUSED
                ],
            )
            .map_err(SyncError::persist)?;
            Ok::<(), SyncError>(())
        })
        .map_err(local)?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RelayError::Local("injected-crash".to_owned()));
    }
    Ok(())
}

fn write_shared_push_state(
    store: &mut EngineStore,
    workspace_id: &str,
    share_id: &str,
    scanned_seq: i64,
    dense_seq: i64,
    faults: &dyn FaultInjector,
) -> Result<(), RelayError> {
    if !(-1..=crate::MAX_WIRE_INTEGER).contains(&scanned_seq)
        || !(-1..=crate::MAX_WIRE_INTEGER).contains(&dense_seq)
    {
        return Err(RelayError::InvalidResponse);
    }
    let outcome = store
        .write_with(faults, |tx| {
            tx.execute(
                "INSERT INTO shared_channel_push_state \
                 (workspace_id,share_id,pushed_seq,dense_seq) VALUES (?1,?2,?3,?4) \
                 ON CONFLICT(workspace_id,share_id) DO UPDATE SET \
                 pushed_seq=excluded.pushed_seq,dense_seq=excluded.dense_seq",
                params![workspace_id, share_id, scanned_seq, dense_seq],
            )
            .map_err(SyncError::persist)?;
            Ok::<(), SyncError>(())
        })
        .map_err(local)?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RelayError::Local("injected-crash".to_owned()));
    }
    Ok(())
}

/// Where the last submit stopped reading this replica's own journal for this
/// share. `-1` is "nothing read yet", the same floor every other
/// durable coordinate in this file uses.
fn read_share_proposal_scan_position(
    store: &EngineStore,
    workspace_id: &str,
    share_id: &str,
) -> Result<i64, RelayError> {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT scanned_seq FROM share_proposal_push_state \
                 WHERE workspace_id=?1 AND share_id=?2",
                params![workspace_id, share_id],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map(|value| value.unwrap_or(-1))
            .map_err(SyncError::corrupt)
        })
        .map_err(local)
}

fn write_share_proposal_scan_position(
    store: &mut EngineStore,
    workspace_id: &str,
    share_id: &str,
    scanned_seq: i64,
    faults: &dyn FaultInjector,
) -> Result<(), RelayError> {
    if !(-1..=crate::MAX_WIRE_INTEGER).contains(&scanned_seq) {
        return Err(RelayError::InvalidResponse);
    }
    let outcome = store
        .write_with(faults, |tx| {
            tx.execute(
                "INSERT INTO share_proposal_push_state (workspace_id,share_id,scanned_seq) \
                 VALUES (?1,?2,?3) ON CONFLICT(workspace_id,share_id) DO UPDATE SET \
                 scanned_seq=excluded.scanned_seq",
                params![workspace_id, share_id, scanned_seq],
            )
            .map_err(SyncError::persist)?;
            Ok::<(), SyncError>(())
        })
        .map_err(local)?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RelayError::Local("injected-crash".to_owned()));
    }
    Ok(())
}

/// Whether every path this moment names sits inside the pinned grant.
///
/// The outbound twin of `enforce_share_view_boundary`'s containment loop,
/// reading the same paths through the same rule. A moment naming one path
/// outside the grant is not this share's to offer, in either direction — and
/// a moment naming no path at all describes no file, so there is nothing to
/// propose.
fn proposal_paths_within_grant(moment: MomentRefs<'_>, granted: &crate::ShareGrant) -> bool {
    let mut named = false;
    for path in moment.paths() {
        named = true;
        if !crate::share::selected_path_within_grant(path, granted) {
            return false;
        }
    }
    named
}

/// One file's net change in a scan, with the object it belongs to and the
/// first and last journal positions it consolidates.
struct NetChange {
    object_id: String,
    first_seq: i64,
    last_seq: i64,
    change: ShareProposalChange,
}

/// What the other lane decided, which a scan reads past or stops at.
struct ScanSkips {
    /// Per object, the journal position through which the other lane already
    /// decided its ops. Those ops are read past; a later op for the same
    /// object starts a change based on what that lane decided.
    settled: BTreeMap<String, i64>,
    /// Objects the other lane is still carrying. The scan stops at the first
    /// op of one, as it stops at its bound.
    stop_at: BTreeSet<String>,
}

struct ShareProposalScan {
    changes: Vec<NetChange>,
    /// The journal position this scan read through, and the position the
    /// submit records once the relay accepts it. Below `submit_through`
    /// exactly when the change bound stopped the scan early.
    scanned_through: i64,
    more_pending: bool,
    skipped_outside_share: usize,
}

/// One local moment read as a complete net change: the base from its before
/// side, the destination from its after side.
///
/// `rename` is a local label for a moment; a proposal states only what the
/// granter must end up with, and the relay derives the moment's own label from
/// the two paths at accept.
fn proposed_change(op: &ReplicationEnvelope) -> ShareProposalChange {
    let moment = MomentRefs::read(&op.payload);
    ShareProposalChange {
        based_on_path: moment.payload_before.path.map(str::to_owned),
        based_on_blob_sha256: moment
            .payload_before
            .blob_sha256
            .filter(|sha256| valid_sha256(sha256))
            .map(str::to_owned),
        operation: if moment.operation == Some("delete") {
            "delete".to_owned()
        } else {
            "write".to_owned()
        },
        after_path: moment.payload_after.path.map(str::to_owned),
        after_blob_sha256: moment
            .payload_after
            .blob_sha256
            .filter(|sha256| valid_sha256(sha256))
            .map(str::to_owned),
        // The relay accepts exactly two content kinds, so state one of them. A
        // moment carrying neither is text, as on apply.
        after_content_kind: Some(moment.payload_after.content_kind.as_str().to_owned()),
        after_byte_length: op
            .payload
            .get("payloadAfterByteLength")
            .and_then(serde_json::Value::as_i64)
            .filter(|byte_length| *byte_length >= 0),
        recorded_at_ms: op.recorded_at_ms,
    }
}

/// This replica's local moments between `scanned_seq` and `submit_through`,
/// consolidated into one net change per file.
///
/// One moment already states its object's complete post state rather than a
/// delta — `store/delete_rename.rs` copies the before blob into `payloadAfterBlobSha256` for
/// a rename, and `moment_apply.rs` materializes from the after side whatever
/// the operation says. So a run of moments for one object collapses by taking
/// the base from the first and the destination from the last, and a write
/// followed by a rename leaves as one change from the original path to the new
/// one.
///
/// The scan holds at most `MAX_SHARE_PROPOSAL_OPS` files, which is what one
/// submit carries. It stops at the op that would admit one file too many, and
/// reports the position it stopped at, so the next submit resumes from exactly
/// there. Folding more ops into files it already holds is not what the bound
/// counts, so no file is ever offered half consolidated.
///
/// `skips` says what the other lane decided (see `ScanSkips`).
#[allow(clippy::too_many_arguments)]
fn collect_share_proposal_changes(
    store: &EngineStore,
    workspace_id: &str,
    granted: &crate::ShareGrant,
    origin_id: &str,
    scanned_seq: i64,
    submit_through: i64,
    max_read_bytes: usize,
    skips: &ScanSkips,
) -> Result<ShareProposalScan, RelayError> {
    let mut order: Vec<String> = Vec::new();
    let mut by_object: BTreeMap<String, (ShareProposalChange, i64, i64)> = BTreeMap::new();
    let mut outside_share: BTreeSet<String> = BTreeSet::new();
    let mut scanned_through = scanned_seq;
    let mut more_pending = false;
    let mut after = scanned_seq;
    'pages: while after < submit_through {
        let page = list_replication_ops(store, workspace_id, origin_id, after, crate::MAX_PULL_OPS)
            .map_err(local)?;
        let Some(page_last) = page.last().map(|op| op.origin_seq) else {
            break;
        };
        for op in page {
            // The submit bound. An op journaled after the mark this submit
            // read belongs to the next one.
            if op.origin_seq > submit_through {
                break 'pages;
            }
            let moment = match op.op_kind.as_str() {
                "moment.append" => Some(MomentRefs::read(&op.payload)),
                _ => None,
            };
            if let Some(object_id) = moment.and_then(|moment| moment.object_id)
                && skips.stop_at.contains(object_id)
                && skips
                    .settled
                    .get(object_id)
                    .is_none_or(|through| op.origin_seq > *through)
            {
                more_pending = true;
                break 'pages;
            }
            if let Some(moment) = moment
                && let Some(object_id) = moment.object_id.map(str::to_owned)
                && !outside_share.contains(&object_id)
                && skips
                    .settled
                    .get(&object_id)
                    .is_none_or(|through| op.origin_seq > *through)
            {
                if !proposal_paths_within_grant(moment, granted) {
                    // One op outside the grant takes the whole file out of
                    // this share's reach. A rename out of the grant must not
                    // leave the file's pre-rename state proposed, so what the
                    // scan already collected for it is dropped too.
                    by_object.remove(&object_id);
                    outside_share.insert(object_id);
                } else {
                    if !by_object.contains_key(&object_id)
                        && by_object.len() >= crate::MAX_SHARE_PROPOSAL_OPS
                    {
                        more_pending = true;
                        break 'pages;
                    }
                    let proof = crate::owner_publication_prefix(
                        store,
                        workspace_id,
                        std::slice::from_ref(&op),
                        max_read_bytes,
                    )
                    .map_err(local)?;
                    if let Some(pending) = proof.pending {
                        return Err(RelayError::Local(format!(
                            "owner-admission-pending: {}:{} {}",
                            pending.origin_id, pending.origin_seq, pending.path
                        )));
                    }
                    let mut change = proposed_change(&op);
                    let mut first_seq = op.origin_seq;
                    match by_object.get(&object_id) {
                        // The base stays the first moment's before side: what
                        // the recipient started from, which is what the
                        // granter has to resolve against its own log.
                        Some((held, held_first, _)) => {
                            change.based_on_path.clone_from(&held.based_on_path);
                            change
                                .based_on_blob_sha256
                                .clone_from(&held.based_on_blob_sha256);
                            first_seq = *held_first;
                        }
                        None => order.push(object_id.clone()),
                    }
                    by_object.insert(object_id, (change, first_seq, op.origin_seq));
                }
            }
            scanned_through = op.origin_seq;
        }
        after = page_last;
    }
    let mut changes = Vec::with_capacity(order.len());
    for object_id in order {
        // A file collected and then taken out of the grant by a later op is
        // gone from `by_object` but still named here.
        let Some((mut change, first_seq, last_seq)) = by_object.remove(&object_id) else {
            continue;
        };
        // A half-stated base names a file without saying what the recipient
        // read, which is exactly what the base rewrite cannot resolve. Both
        // halves travel or neither does.
        if change.based_on_path.is_none() || change.based_on_blob_sha256.is_none() {
            change.based_on_path = None;
            change.based_on_blob_sha256 = None;
        }
        if change.operation == "delete" {
            change.after_path = None;
            change.after_blob_sha256 = None;
            change.after_content_kind = None;
            change.after_byte_length = None;
            // A delete of a file the granter never had removes nothing. The
            // relay refuses that shape, so offering it would fail the whole
            // submit for a change that describes nothing.
            if change.based_on_path.is_none() {
                continue;
            }
        } else if change.after_path.is_none() || change.after_blob_sha256.is_none() {
            // A write with no destination content is not a change anyone can
            // apply.
            continue;
        }
        changes.push(NetChange {
            object_id,
            first_seq,
            last_seq,
            change,
        });
    }
    Ok(ShareProposalScan {
        changes,
        scanned_through,
        more_pending,
        // Saturated at the batch bound, because that is what the contract this
        // count crosses accepts. A larger number is parsed after the submit
        // already succeeded and the scan position already moved on, so it would
        // report a working submit as a failure whose retry offers nothing.
        skipped_outside_share: outside_share.len().min(crate::MAX_SHARE_PROPOSAL_OPS),
    })
}

fn shared_dense_seq_through(
    store: &EngineStore,
    workspace_id: &str,
    origin_id: &str,
    scope: SharedPushScope<'_>,
    scanned_seq: i64,
) -> Result<i64, RelayError> {
    let mut dense_seq = -1_i64;
    let mut after = -1_i64;
    while after < scanned_seq {
        let page = list_replication_ops(store, workspace_id, origin_id, after, crate::MAX_PULL_OPS)
            .map_err(local)?;
        let Some(page_last) = page.last().map(|op| op.origin_seq) else {
            break;
        };
        for op in page {
            if op.origin_seq > scanned_seq {
                return Ok(dense_seq);
            }
            // Eligibility only — this walk never sends anything, and building
            // a served payload per op just to drop it clones the whole
            // payload for every op in the log on every push.
            if shared_chat_op_allowed(store, workspace_id, scope, &op)? {
                dense_seq = dense_seq
                    .checked_add(1)
                    .ok_or(RelayError::InvalidResponse)?;
            }
        }
        after = page_last;
    }
    Ok(dense_seq)
}

/// Which of this replica's own chat ops a share carries to the owner.
#[derive(Debug, Clone, Copy)]
enum SharedPushScope<'a> {
    /// One joined channel, named by its wire id, including its create.
    Channel(&'a str),
    /// Every Group a whole-workspace share view reaches, and its Comments on
    /// the files it holds. Never a channel's create: only the relay creates a
    /// Group for a member.
    WorkspaceGroups,
    /// A path share's Comments on the files it holds, and nothing in any
    /// channel: a received canvas's Room has its own share.
    FileComments,
}

fn shared_chat_op_allowed(
    store: &EngineStore,
    workspace_id: &str,
    scope: SharedPushScope<'_>,
    op: &ReplicationEnvelope,
) -> Result<bool, RelayError> {
    match scope {
        SharedPushScope::Channel(channel_wire_id) => {
            shared_channel_op_allowed(store, workspace_id, channel_wire_id, op)
        }
        SharedPushScope::WorkspaceGroups => store
            .read_with(|conn| {
                Ok(file_comment_op(conn, workspace_id, op)?
                    || group_post_op(conn, workspace_id, op)?)
            })
            .map_err(local),
        SharedPushScope::FileComments => store
            .read_with(|conn| file_comment_op(conn, workspace_id, op))
            .map_err(local),
    }
}

/// The thread a post, reaction, decision or attachment belongs to. None for
/// any other op, a thread's create included.
fn posted_thread(op: &ReplicationEnvelope) -> Option<&str> {
    match op.op_kind.as_str() {
        "chat.message.append"
        | "chat.decision.set"
        | "chat.attachment.add"
        | "chat.reaction.set" => op
            .payload
            .get("threadId")
            .and_then(serde_json::Value::as_str),
        _ => None,
    }
}

/// One of this view's own Comments on a file it holds: a file thread's
/// create, or a post, reaction, decision or attachment on one.
fn file_comment_op(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    op: &ReplicationEnvelope,
) -> Result<bool, SyncError> {
    if op.op_kind == "chat.thread.create" {
        return Ok(op
            .payload
            .get("channelWireId")
            .and_then(serde_json::Value::as_str)
            .is_none()
            && file_thread_path(conn, workspace_id, &op.payload)?.is_some());
    }
    let Some(thread_id) = posted_thread(op) else {
        return Ok(false);
    };
    Ok(
        crate::share::thread_channel(conn, workspace_id, thread_id)?.is_none()
            && thread_file_here(conn, workspace_id, thread_id)?,
    )
}

/// One of a member's own posts in a Group, or a thread's create there.
fn group_post_op(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    op: &ReplicationEnvelope,
) -> Result<bool, SyncError> {
    if op.op_kind == "chat.thread.create" {
        return match op
            .payload
            .get("channelWireId")
            .and_then(serde_json::Value::as_str)
        {
            Some(wire) => crate::share::wire_is_group(conn, workspace_id, wire),
            None => Ok(false),
        };
    }
    let Some(thread_id) = posted_thread(op) else {
        return Ok(false);
    };
    match crate::share::thread_channel(conn, workspace_id, thread_id)? {
        Some(channel_id) => crate::share::channel_is_group(conn, workspace_id, &channel_id),
        None => Ok(false),
    }
}

/// Whether a thread is about a file this view still holds.
fn thread_file_here(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    thread_id: &str,
) -> Result<bool, SyncError> {
    let Some(object_id) = crate::share::thread_linked_object(conn, workspace_id, thread_id)? else {
        return Ok(false);
    };
    Ok(crate::share::object_main_path(conn, workspace_id, &object_id)?.is_some())
}

/// Where the file a local file thread's create links sits in this view now.
/// None for a thread with no file, or a file no longer here.
fn file_thread_path(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    payload: &serde_json::Value,
) -> Result<Option<String>, SyncError> {
    match payload
        .get("linkedObjectId")
        .and_then(serde_json::Value::as_str)
    {
        Some(object_id) => crate::share::object_main_path(conn, workspace_id, object_id),
        None => Ok(None),
    }
}

/// What a share view sends for one of its own eligible chat ops. The relay
/// knows a view's file by its path, never by the view's object token, so a
/// file thread's create names the path the file has here now.
fn shared_chat_push_payload(
    store: &EngineStore,
    workspace_id: &str,
    scope: SharedPushScope<'_>,
    op_kind: &str,
    mut payload: serde_json::Value,
) -> Result<serde_json::Value, RelayError> {
    if matches!(scope, SharedPushScope::Channel(_))
        || op_kind != "chat.thread.create"
        || payload.get("channelWireId").is_some()
    {
        return Ok(payload);
    }
    let path = store
        .read_with(|conn| file_thread_path(conn, workspace_id, &payload))
        .map_err(local)?
        .ok_or(RelayError::InvalidResponse)?;
    let fields = payload.as_object_mut().ok_or(RelayError::InvalidResponse)?;
    fields.remove("linkedObjectId");
    fields.remove("linkedPathHint");
    fields.insert("linkedPath".to_owned(), serde_json::Value::String(path));
    Ok(payload)
}

fn shared_channel_op_allowed(
    store: &EngineStore,
    workspace_id: &str,
    channel_wire_id: &str,
    op: &ReplicationEnvelope,
) -> Result<bool, RelayError> {
    if op.op_kind == "chat.channel.create" {
        return Ok(
            op.payload.get("wireId").and_then(serde_json::Value::as_str) == Some(channel_wire_id)
        );
    }
    if op.op_kind == "chat.thread.create" {
        return Ok(op
            .payload
            .get("channelWireId")
            .and_then(serde_json::Value::as_str)
            == Some(channel_wire_id));
    }
    if !matches!(
        op.op_kind.as_str(),
        "chat.message.append" | "chat.decision.set" | "chat.attachment.add" | "chat.reaction.set"
    ) {
        return Ok(false);
    }
    let Some(thread_id) = op
        .payload
        .get("threadId")
        .and_then(serde_json::Value::as_str)
    else {
        return Ok(false);
    };
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM chat_threads t \
                 JOIN chat_channel_wire_ids w \
                   ON w.workspace_id=t.workspace_id AND w.channel_id=t.channel_id \
                 WHERE t.workspace_id=?1 AND t.thread_id=?2 AND w.wire_id=?3)",
                params![workspace_id, thread_id, channel_wire_id],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)
        })
        .map_err(local)
}

fn replay_id(share_id: &str, envelope: &ReplicationEnvelope, action: &str, path: &str) -> String {
    let mut hash = Sha256::new();
    for value in [
        share_id.as_bytes(),
        envelope.origin_id.as_bytes(),
        envelope.origin_seq.to_string().as_bytes(),
        action.as_bytes(),
        path.as_bytes(),
    ] {
        hash.update(u64::try_from(value.len()).unwrap_or(u64::MAX).to_le_bytes());
        hash.update(value);
    }
    hex_sha256(&hash.finalize())
}

struct ShareViewReplayContext<'a, T> {
    transport: &'a T,
    store: &'a mut EngineStore,
    workspace_id: &'a str,
    share_id: &'a str,
    faults: &'a dyn FaultInjector,
    applied: &'a mut usize,
    skipped: &'a mut usize,
    refusals: &'a mut Vec<ShareViewRefusal>,
    changed: &'a mut BTreeMap<String, ShareViewChangedPath>,
    /// Blobs this pull has already refused permanently, by sha256 and the
    /// content kind the op claimed for them. See `blob_refusal_key`.
    blob_refusals: &'a mut BTreeMap<(String, &'static str), RelayError>,
    blobs: &'a mut ShareBlobBatches,
}

#[derive(Clone, Copy)]
struct ShareWrite<'a> {
    path: &'a str,
    sha256: &'a str,
    content_kind: &'static str,
    object_id: Option<&'a str>,
    rename_from: Option<&'a str>,
}

fn share_writes(envelope: &ReplicationEnvelope) -> Vec<ShareWrite<'_>> {
    match envelope.op_kind.as_str() {
        "moment.append" => {
            let moment = MomentRefs::read(&envelope.payload);
            let rename_from = match moment.operation {
                Some("rename") if moment.payload_before.path.is_some() => {
                    moment.payload_before.path
                }
                Some("write") => None,
                _ => return Vec::new(),
            };
            moment
                .after_path()
                .zip(moment.payload_after.blob_sha256)
                .map(|(path, sha256)| ShareWrite {
                    path,
                    sha256,
                    content_kind: moment.payload_after.content_kind.as_str(),
                    object_id: moment.object_id,
                    rename_from,
                })
                .into_iter()
                .collect()
        }
        "version.create" => VersionCreateRefs::read(&envelope.payload)
            .snapshots()
            .filter_map(|snapshot| {
                Some(ShareWrite {
                    path: snapshot.content.path?,
                    sha256: snapshot.content.blob_sha256?,
                    content_kind: snapshot.content.content_kind.as_str(),
                    object_id: snapshot.object_id,
                    rename_from: None,
                })
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn share_write_request_id(
    share_id: &str,
    envelope: &ReplicationEnvelope,
    write: &ShareWrite<'_>,
) -> (String, String) {
    let action = if write.rename_from.is_some() {
        "rename"
    } else {
        "write"
    };
    let key = replay_id(share_id, envelope, action, write.path);
    let request_id = format!("share-view:{key}");
    (key, request_id)
}

/// Whether this row of the owner's log has applied, and then whether a file of
/// it was refused. Rows apply in the log's order, so all up to the last that
/// changed a file have. The relay can serve one row as a delete, a rename or a
/// write, by the reader's level and by where the file has gone since, so the
/// record of one form can't say.
fn share_row_applied(
    store: &EngineStore,
    workspace_id: &str,
    share_id: &str,
    envelope: &ReplicationEnvelope,
) -> Result<Option<bool>, RelayError> {
    let sql = "SELECT EXISTS(SELECT 1 FROM share_view_fences \
                 WHERE workspace_id=?1 AND share_id='refused:'||?2||':'||?3) \
               FROM share_view_fences \
               WHERE workspace_id=?1 AND share_id='applied:'||?2 AND log_head>=?3";
    let values = params![workspace_id, share_id, envelope.relay_seq];
    let applied = |conn: &rusqlite::Connection| {
        let applied = conn.query_row(sql, values, |row| row.get(0));
        applied.optional().map_err(SyncError::corrupt)
    };
    store.read_with(applied).map_err(local)
}

/// Keeps, with the change it makes, that this row has applied. A share id holds
/// no colon, so the row of `share_view_fences` is no share's own. A version's
/// create makes a change for each file, so it leaves the number to later rows.
fn record_share_row(
    tx: &Transaction<'_>,
    workspace_id: &str,
    share_id: &str,
    envelope: &ReplicationEnvelope,
) -> Result<(), DomainError> {
    let row = envelope
        .relay_seq
        .filter(|_| envelope.op_kind == "moment.append");
    tx.execute(
        "INSERT INTO share_view_fences SELECT ?1,'applied:'||?2,?3 WHERE ?3 IS NOT NULL \
         ON CONFLICT DO UPDATE SET log_head=max(log_head,excluded.log_head)",
        params![workspace_id, share_id, row],
    )
    .map_err(|err| DomainError::Storage(StorageError::persist_public(err)))?;
    Ok(())
}

/// Whether the file at `path` is one that `object`'s row can take away: that
/// object, or one received before the relay named objects. A row that names
/// none can take any received file. The person's own files are never one.
fn share_row_names(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    object: Option<&str>,
    path: &str,
) -> Result<bool, RelayError> {
    let sql = "SELECT object_id FROM path_aliases \
               WHERE workspace_id=?1 AND version_id=?2 AND path=?3";
    let held = store.read_with(|conn| {
        conn.query_row(sql, params![workspace_id, version_id, path], |row| {
            row.get::<_, String>(0)
        })
        .optional()
        .map_err(SyncError::corrupt)
    });
    let object = object.filter(|id| received_object_token(id));
    Ok(held.map_err(local)?.is_some_and(|held| {
        held.starts_with("object-share-")
            || object.map_or_else(|| received_object_token(&held), |object| object == held)
    }))
}

/// Reports `path` as the copy holds it now, and answers the kind of file there.
fn report_share_path(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    changed: &mut BTreeMap<String, ShareViewChangedPath>,
) -> Result<Option<&'static str>, RelayError> {
    let kind: Option<String> = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT s.content_kind FROM path_aliases a \
                 JOIN snapshots s ON s.workspace_id=a.workspace_id \
                   AND s.version_id=a.version_id AND s.object_id=a.object_id \
                 WHERE a.workspace_id=?1 AND a.version_id=?2 AND a.path=?3",
                params![workspace_id, version_id, path],
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(SyncError::corrupt)
        })
        .map_err(local)?
        .flatten();
    let kind = kind.map(|kind| if kind == "binary" { "binary" } else { "text" });
    changed.insert(
        path.to_owned(),
        ShareViewChangedPath {
            path: path.to_owned(),
            operation: if kind.is_some() { "write" } else { "delete" },
            content_kind: kind.unwrap_or("text"),
        },
    );
    Ok(kind)
}

fn share_write_applied(store: &EngineStore, request_id: &str) -> Result<bool, RelayError> {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM engine_requests WHERE request_id=?1)",
                [request_id],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)
        })
        .map_err(local)
}

struct PlannedShareBlob {
    request_id: String,
    sha256: String,
    content_kind: &'static str,
}

const SHARE_BLOB_CACHE_MAX_BYTES: usize = 8 * 1024 * 1024;
const SHARE_BLOB_CACHE_MAX_ENTRIES: usize = 128;

fn local_share_blob_bytes(
    store: &EngineStore,
    sha256: &str,
    content_kind: &str,
) -> Result<Option<Vec<u8>>, RelayError> {
    let kinds = if content_kind == "binary" {
        [BlobKind::Ydoc, BlobKind::Text]
    } else {
        [BlobKind::Text, BlobKind::Ydoc]
    };
    for kind in kinds {
        match local_blob_bytes(store, sha256, kind) {
            Ok(Some(bytes)) => return Ok(Some(bytes)),
            // A corrupt local cache row must not abort share replay when the
            // relay still holds valid bytes for the same SHA-256.
            Ok(None) | Err(RelayError::BlobInvalid) => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(None)
}

fn has_local_share_blob(store: &EngineStore, sha256: &str) -> Result<bool, RelayError> {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM blobs WHERE sha256=?1) \
                 OR EXISTS(SELECT 1 FROM binary_blobs WHERE sha256=?1)",
                [sha256],
                |row| row.get(0),
            )
            .map_err(SyncError::corrupt)
        })
        .map_err(local)
}

struct ShareBlobBatches {
    planned: Vec<PlannedShareBlob>,
    prefetched: BTreeMap<String, Vec<u8>>,
    cached: VecDeque<(String, Vec<u8>)>,
    cached_bytes: usize,
    fetched_errors: BTreeMap<String, RelayError>,
}

impl ShareBlobBatches {
    fn plan<'a>(
        share_id: &str,
        boundary: &crate::ShareBoundary,
        envelopes: impl Iterator<Item = &'a ReplicationEnvelope>,
    ) -> Self {
        let mut planned = Vec::new();
        let mut request_ids = BTreeSet::new();
        for envelope in envelopes {
            if crate::share::enforce_share_view_boundary(boundary, envelope).is_err() {
                continue;
            }
            for write in share_writes(envelope) {
                if !valid_sha256(write.sha256)
                    || dohc_engine_domain::validate_plaintext_storable_path(write.path).is_err()
                {
                    continue;
                }
                let (_, request_id) = share_write_request_id(share_id, envelope, &write);
                if request_ids.insert(request_id.clone()) {
                    planned.push(PlannedShareBlob {
                        request_id,
                        sha256: write.sha256.to_owned(),
                        content_kind: write.content_kind,
                    });
                }
            }
        }
        Self {
            planned,
            prefetched: BTreeMap::new(),
            cached: VecDeque::new(),
            cached_bytes: 0,
            fetched_errors: BTreeMap::new(),
        }
    }

    fn cache_get(&mut self, sha256: &str) -> Option<Vec<u8>> {
        let pos = self.cached.iter().position(|(key, _)| key == sha256)?;
        let entry = self.cached.remove(pos)?;
        let bytes = entry.1.clone();
        self.cached.push_back(entry);
        Some(bytes)
    }

    fn cache_insert(&mut self, sha256: &str, bytes: &[u8]) {
        if bytes.len() > SHARE_BLOB_CACHE_MAX_BYTES {
            return;
        }
        if let Some(pos) = self.cached.iter().position(|(key, _)| key == sha256)
            && let Some((_, old)) = self.cached.remove(pos)
        {
            self.cached_bytes -= old.len();
        }
        while self.cached.len() >= SHARE_BLOB_CACHE_MAX_ENTRIES
            || self.cached_bytes + bytes.len() > SHARE_BLOB_CACHE_MAX_BYTES
        {
            let Some((_, evicted)) = self.cached.pop_front() else {
                break;
            };
            self.cached_bytes -= evicted.len();
        }
        self.cached_bytes += bytes.len();
        self.cached.push_back((sha256.to_owned(), bytes.to_vec()));
    }

    fn bytes<T: RelayTransport>(
        &mut self,
        transport: &T,
        store: &EngineStore,
        share_id: &str,
        request_id: &str,
        write: &ShareWrite<'_>,
        refused: &BTreeMap<(String, &'static str), RelayError>,
    ) -> Result<Vec<u8>, RelayError> {
        if let Some(bytes) = self.prefetched.remove(write.sha256) {
            self.cache_insert(write.sha256, &bytes);
            return Ok(bytes);
        }
        if let Some(bytes) = self.cache_get(write.sha256) {
            return Ok(bytes);
        }
        if let Some(error) = self.fetched_errors.remove(write.sha256) {
            return Err(error);
        }
        if let Some(bytes) = local_share_blob_bytes(store, write.sha256, write.content_kind)? {
            self.cache_insert(write.sha256, &bytes);
            return Ok(bytes);
        }
        let mut wanted = vec![write.sha256.to_owned()];
        if let Some(index) = self
            .planned
            .iter()
            .position(|blob| blob.request_id == request_id)
        {
            let batch_start = index - index % MAX_SHARE_BLOB_BATCH;
            for blob in self.planned[batch_start..]
                .iter()
                .take(MAX_SHARE_BLOB_BATCH)
            {
                if wanted.len() < MAX_SHARE_BLOB_BATCH
                    && !wanted.contains(&blob.sha256)
                    && !self.prefetched.contains_key(&blob.sha256)
                    && !self.cached.iter().any(|(key, _)| key == &blob.sha256)
                    && !self.fetched_errors.contains_key(&blob.sha256)
                    && !refused.contains_key(&blob_refusal_key(&blob.sha256, blob.content_kind))
                    && !share_write_applied(store, &blob.request_id)?
                    && !has_local_share_blob(store, &blob.sha256)?
                {
                    wanted.push(blob.sha256.clone());
                }
            }
        }
        let results = transport.share_blobs(
            wanted
                .iter()
                .map(|sha256| ShareBlobRequest {
                    share_id: share_id.to_owned(),
                    sha256: sha256.clone(),
                })
                .collect(),
        )?;
        if results.is_empty() || results.len() > wanted.len() {
            return Err(RelayError::InvalidResponse);
        }
        self.prefetched.clear();
        self.fetched_errors.clear();
        let mut pairs = wanted.into_iter().zip(results);
        let (first_sha, first_result) = pairs.next().ok_or(RelayError::InvalidResponse)?;
        for (blob_sha, result) in pairs {
            match result {
                Ok(blob) => {
                    self.prefetched.insert(blob_sha, blob.bytes);
                }
                Err(error) => {
                    self.fetched_errors.insert(blob_sha, error);
                }
            }
        }
        let bytes = first_result?.bytes;
        self.cache_insert(&first_sha, &bytes);
        Ok(bytes)
    }
}

/// What a permanent blob refusal is remembered under, and why the pull is the
/// right lifetime for it.
///
/// `replay_share_write` is keyed by PATH — its request record is per path, and
/// a refused write records nothing at all — so before this, every row naming
/// the same blob downloaded and hashed the whole body again. A 256 KiB
/// `version.create` holds thousands of snapshot rows and a blob runs to the
/// kind ceiling, so one refresh could move gigabytes to reach the same
/// refusal thousands of times.
///
/// The decision belongs to the bytes and to the kind the op claims for them:
/// the ceiling is per kind, and so is whether the bytes are text. Never to the
/// path. So the key is the pair, and one row's answer serves every other row
/// that names it.
///
/// The lifetime is the pull rather than the op, because ops repeat a blob too
/// — a granter who shared one oversized file into several versions sends one
/// op per version. What makes that scope safe is what is stored: a decision,
/// not a body. This map cannot grow with the size of the content it describes,
/// which is exactly why caching the authenticated bytes instead would be the
/// new failure — the payload budget admits thousands of distinct shas, and
/// each body may run to the ceiling.
fn blob_refusal_key(sha256: &str, content_kind: &'static str) -> (String, &'static str) {
    (sha256.to_owned(), content_kind)
}

/// Record one refused replay unit, or abort the pull.
///
/// The skip unit is the refusal unit, and the unit is a blob. A
/// `version.create` carries one blob per fork snapshot: refusing one of them
/// says nothing about the others, which are healthy files this recipient can
/// hold. Skipping the whole OP instead dropped every snapshot behind the
/// refused one — permanently, because the cursor commits past the op either
/// way, and silently, because one refusal was recorded for many lost files.
///
/// So each unit is refused on its own and the caller keeps going. What that
/// buys is a property worth stating: after a refused blob, the remaining
/// blobs in the same op are all applied. Never a prefix.
fn refuse_replay_unit<T>(
    context: &mut ShareViewReplayContext<'_, T>,
    refused: &mut Vec<RefusedBlob>,
    path: &str,
    error: RelayError,
) -> Result<(), RelayError> {
    let Some(code) = error.share_replay_refusal_code() else {
        return Err(error);
    };
    *context.skipped += 1;
    refused.push(RefusedBlob {
        code,
        reason: error.to_string(),
        path: path.to_owned(),
    });
    Ok(())
}

/// One blob an op named that this recipient will never apply, and why. The
/// path is carried because the reason alone cannot say which file went
/// missing, and an op can lose several.
///
/// Reason and path are kept apart because they are bounded differently. A
/// reason is bounded by construction: a constraint name, a limit, a unit and
/// an observed count. A path is bounded by nothing — `classify_share_path`
/// admits a tracked path of any length — so a served op would otherwise
/// decide how much of the record every other refusal in the op gets.
struct RefusedBlob {
    code: &'static str,
    reason: String,
    path: String,
}

fn record_refused_blobs<T>(
    context: &mut ShareViewReplayContext<'_, T>,
    envelope: &ReplicationEnvelope,
    refused: &[RefusedBlob],
) {
    if refused.is_empty() {
        return;
    }
    context.refusals.push(ShareViewRefusal::new(
        envelope.origin_id.clone(),
        envelope.origin_seq,
        &envelope.op_kind,
        refusal_code(refused),
        refusal_detail(refused),
    ));
}

/// The one code that speaks for however many blobs an op refused.
///
/// The recipient keeps one record per origin coordinate, so a mixed op has to
/// choose, and it reports a class only when every refused blob is in that
/// class. The codes are not interchangeable: `share-blob-over-ceiling` sends
/// the reader to the granter for a smaller file, which is a false instruction
/// for a blob refused because the op described its own content wrongly. So a
/// mixed op falls back to the generic code, which claims nothing it cannot
/// keep.
fn refusal_code(refused: &[RefusedBlob]) -> &'static str {
    refused
        .iter()
        .map(|blob| blob.code)
        .reduce(|left, right| {
            if left == right {
                left
            } else {
                GENERIC_REPLAY_REFUSAL_CODE
            }
        })
        .unwrap_or(GENERIC_REPLAY_REFUSAL_CODE)
}

/// Every refusal the record can hold in full, and an honest count of the rest.
///
/// One entry is `reason — path`: the reason first, so truncation costs a path
/// tail rather than a measurement. That order alone was not enough. The
/// entries were concatenated whole, so entry one's unbounded path spent the
/// budget entry two's measurements needed, and the aggregate put back exactly
/// the rejection the per-entry order had removed.
///
/// Two rules close it. A path gets a budget of its own, and entries are added
/// only while the whole detail still fits — so the record never holds a
/// half-written entry, and it says how many entries it left out.
fn refusal_detail(refused: &[RefusedBlob]) -> String {
    let entries: Vec<String> = refused
        .iter()
        .map(|blob| {
            format!(
                "{} — {}",
                blob.reason,
                elided_path(&blob.path, MAX_REFUSAL_PATH_UNITS)
            )
        })
        .collect();
    // One refused blob needs no count: the record already names one file.
    if let [only] = entries.as_slice() {
        return only.clone();
    }
    let mut listed = 0;
    while listed < entries.len()
        && refusal_list(entries.len(), &entries[..=listed])
            .encode_utf16()
            .count()
            <= MAX_REFUSAL_DETAIL_UNITS
    {
        listed += 1;
    }
    refusal_list(entries.len(), &entries[..listed])
}

fn refusal_list(total: usize, listed: &[String]) -> String {
    let unlisted = format!("and {} more", total - listed.len());
    let mut parts: Vec<&str> = listed.iter().map(String::as_str).collect();
    if listed.len() < total {
        parts.push(&unlisted);
    }
    format!(
        "{total} files in this operation were not applied: {}",
        parts.join("; ")
    )
}

fn replay_share_view_op<T: RelayTransport>(
    context: &mut ShareViewReplayContext<'_, T>,
    envelope: &ReplicationEnvelope,
) -> Result<(), RelayError> {
    // Every blob this op loses, gathered so the op can be recorded ONCE.
    let mut refused = Vec::new();
    let main_version_id = {
        let mut versioned = VersionedTextStore::new(&mut *context.store);
        versioned
            .ensure_main_version(
                context.workspace_id,
                "main",
                envelope.recorded_at_ms,
                context.faults,
            )
            .map_err(domain)?
            .version_id
    };
    if envelope.op_kind == "moment.append" {
        let moment = MomentRefs::read(&envelope.payload);
        if moment.operation == Some("delete")
            && let Some(path) = moment.path
        {
            replay_share_delete(
                &mut *context.store,
                context.workspace_id,
                &main_version_id,
                context.share_id,
                envelope,
                moment.object_id,
                path,
                context.faults,
                &mut *context.applied,
                &mut *context.changed,
            )?;
        }
    }
    // Per write, so one refused file in a shared version does not take its
    // siblings with it. The loop continues.
    for write in share_writes(envelope) {
        if let Err(error) = replay_share_write(
            context.transport,
            &mut *context.store,
            context.workspace_id,
            &main_version_id,
            context.share_id,
            envelope,
            &write,
            context.faults,
            &mut *context.applied,
            &mut *context.changed,
            &mut *context.blob_refusals,
            &mut *context.blobs,
        ) {
            refuse_replay_unit(context, &mut refused, write.path, error)?;
            // Later rows count it as applied. Then this says to look again.
            let id = envelope
                .relay_seq
                .map(|row| format!("refused:{}:{row}", context.share_id));
            context
                .store
                .write_with(context.faults, |tx| {
                    tx.execute(
                        "INSERT OR IGNORE INTO share_view_fences SELECT ?1,?2,0 WHERE ?2 IS NOT NULL",
                        params![context.workspace_id, id],
                    )
                    .map_err(SyncError::persist)
                })
                .map_err(local)?;
        }
    }
    record_refused_blobs(context, envelope, &refused);
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn replay_share_write<T: RelayTransport>(
    transport: &T,
    store: &mut EngineStore,
    workspace_id: &str,
    version_id: &str,
    share_id: &str,
    envelope: &ReplicationEnvelope,
    write: &ShareWrite<'_>,
    faults: &dyn FaultInjector,
    applied: &mut usize,
    changed: &mut BTreeMap<String, ShareViewChangedPath>,
    blob_refusals: &mut BTreeMap<(String, &'static str), RelayError>,
    blobs: &mut ShareBlobBatches,
) -> Result<(), RelayError> {
    let ShareWrite {
        path,
        sha256,
        content_kind,
        object_id,
        rename_from,
    } = *write;
    // The OP is wrong, not the relay's copy of the blob: this reference is not
    // a sha256, so there is no blob to ask for and no repair that produces one.
    if !valid_sha256(sha256) {
        return Err(RelayError::ShareOpInvalid {
            reason: "share write names a blob reference that is not a sha256",
        });
    }
    // The other question the OP answers about itself, asked here for the same
    // reason: the store door's path rules are pure over the path, so nothing
    // has to be fetched to answer them. Asked after the blob instead, every
    // row naming an unusable path downloaded and hashed a body — up to the
    // kind ceiling, once per row — to reach a refusal the path alone had
    // already decided.
    //
    // The same door `write_text`/`write_binary` open with, not a restatement
    // of its rules, so the two cannot drift — and this is the only place the
    // path class has to be classified. Everything that reaches replay has
    // already passed `classify_share_path`, whose grammar admits no `%`, `\`,
    // `.` or `..` segment, so normalization is the identity on it and the
    // second `validate_path` inside `write_binary_file_in_tx` can no longer
    // find anything this call did not. The writes below therefore keep the
    // plain `domain` mapping.
    dohc_engine_domain::validate_plaintext_storable_path(path).map_err(replayed_domain)?;
    let (key, request_id) = share_write_request_id(share_id, envelope, write);
    let moved_from_id = format!("share-view-moved-from:{key}");
    let (already_applied, moved_from) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM engine_requests WHERE request_id=?1), \
                        (SELECT payload_hash FROM engine_requests WHERE request_id=?2)",
                [&request_id, &moved_from_id],
                |row| Ok((row.get::<_, bool>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .map_err(SyncError::corrupt)
        })
        .map_err(local)?;
    // The path the move actually left, which need not be the op's own old path.
    // The first pull reported it, and a lost page must not lose it.
    let mut report = |store: &EngineStore| -> Result<(), RelayError> {
        for path in moved_from
            .as_deref()
            .into_iter()
            .chain(rename_from)
            .chain([path])
        {
            report_share_path(store, workspace_id, version_id, path, changed)?;
        }
        Ok(())
    };
    let row = share_row_applied(store, workspace_id, share_id, envelope)?;
    if already_applied || row == Some(false) {
        return report(store);
    }
    // After the request record, because that one is about this path and this
    // one is about the blob. A row whose write already landed is not refused
    // by a later row's verdict on the same bytes.
    let refusal_key = blob_refusal_key(sha256, content_kind);
    if let Some(refused) = blob_refusals.get(&refusal_key) {
        return Err(refused.clone());
    }
    // Remember a PERMANENT refusal, so the next row naming this blob is
    // answered without fetching it again. Only permanent ones: a transport
    // failure or a corrupt served body aborts the pull, and a retry after the
    // repair must ask the relay rather than a stale verdict.
    let remember = |refusals: &mut BTreeMap<(String, &'static str), RelayError>,
                    error: RelayError| {
        if error.share_replay_refusal_code().is_some() {
            refusals.insert(blob_refusal_key(sha256, content_kind), error.clone());
        }
        error
    };
    // The shared write lands in the store through `write_binary`/`write_text`,
    // which never pass a blob through ingest hydration. Without this the only
    // bound left is the generic 64 MiB blob store, so a share could persist a
    // binary an ordinary capture refuses.
    let (constraint, limit_bytes) = blob_ceiling(if content_kind == "binary" {
        BlobKind::Binary
    } else {
        BlobKind::Text
    });
    let bytes = blobs
        .bytes(
            transport,
            store,
            share_id,
            &request_id,
            write,
            blob_refusals,
        )
        .map_err(|error| relabel_ceiling(error, constraint, limit_bytes))?;
    // INTEGRITY BEFORE SIZE, and the order is the whole point. "Too large" is
    // a permanent refusal that commits the cursor past the op, and that is only
    // honest about bytes proven to be the ones this op named. Measured first,
    // a relay serving oversized junk for an op naming a small file would be
    // read as the granter's file being too big — permanently dropping content
    // the relay can still serve correctly.
    //
    // Hashing first costs nothing that matters: the body is already wholly in
    // memory and bounded by the transport's own read limit, and the ceiling
    // still refuses before anything reaches the store, which is the floor this
    // check exists to hold.
    if hex_sha256(&bytes) != sha256 {
        return Err(RelayError::BlobInvalid);
    }
    if bytes.len() > limit_bytes {
        return Err(remember(
            blob_refusals,
            RelayError::ShareBlobOverCeiling {
                constraint,
                limit_bytes,
                observed_bytes: bytes.len(),
            },
        ));
    }
    let content: Result<String, Vec<u8>> = if content_kind == "binary" {
        Err(bytes)
    } else {
        // These bytes already matched the sha the op named, so they are
        // the content the granter shared. The op calling them text is the
        // defect, and no repair at the relay changes that.
        Ok(String::from_utf8(bytes).map_err(|_| {
            remember(
                blob_refusals,
                RelayError::ShareOpInvalid {
                    reason: "share write claims text content the shared bytes cannot be",
                },
            )
        })?)
    };
    // The refused file of this row is another's.
    if row.is_some() {
        return report(store);
    }
    // An op can name an object this copy holds at a path the op does not:
    // a rename made while the path was hidden from this member arrives as a
    // write at the new path, and a later rename then starts from that path.
    // Move the object from where this copy holds it, so the old name goes
    // instead of the op being refused as bound elsewhere. An occupied target
    // goes to the received head, as any contested path does: the native
    // rename refuses it, and the fallback retires the occupant. The request
    // key above stays the op's own, so a retry still dedupes.
    let held_at = match object_id.filter(|id| received_object_token(id)) {
        Some(token) => store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT path FROM path_aliases \
                     WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND path<>?4",
                    params![workspace_id, version_id, token, path],
                    |row| row.get::<_, String>(0),
                )
                .optional()
                .map_err(SyncError::corrupt)
            })
            .map_err(local)?,
        None => None,
    };
    // Another file can have the old name by now, and keeps it.
    let rename_from = match held_at.as_deref().or(rename_from) {
        Some(before) if share_row_names(store, workspace_id, version_id, object_id, before)? => {
            Some(before)
        }
        _ => None,
    };
    if let Some(before) = rename_from {
        let input = dohc_engine_domain::RenameTextFile {
            workspace_id: workspace_id.to_owned(),
            version_id: version_id.to_owned(),
            from_path: before.to_owned(),
            to_path: path.to_owned(),
            moment_id: format!("moment-share-{key}"),
            request_id: Some(request_id.clone()),
            metadata_origin: "sync".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: share_authors::received_authors(envelope),
            now_ms: envelope.recorded_at_ms,
        };
        let result =
            VersionedTextStore::new(store).rename_text_file_with(&input, faults, |tx, result| {
                // Same bytes under another kind is another head: the fallback
                // writes it as the received kind.
                if result.before.blob_sha256 != sha256
                    || result.moment.after_content_kind != content_kind
                    || object_id
                        .filter(|id| received_object_token(id))
                        .is_some_and(|id| {
                            result.object.object_id != id
                                && !result.object.object_id.starts_with("object-share-")
                        })
                {
                    return Err(DomainError::InvalidInput {
                        reason: "received rename does not match its object and content",
                    });
                }
                record_move_source(tx, &moved_from_id, before, envelope.recorded_at_ms)?;
                record_share_row(tx, workspace_id, share_id, envelope)?;
                dohc_engine_storage::count_remote_change_in_tx(tx, workspace_id)?;
                Ok(())
            });
        match result {
            Ok(result) => {
                if !result.deduped {
                    *applied = applied.checked_add(1).ok_or(RelayError::InvalidResponse)?;
                }
                changed.insert(
                    before.to_owned(),
                    ShareViewChangedPath {
                        path: before.to_owned(),
                        operation: "delete",
                        content_kind,
                    },
                );
                changed.insert(
                    path.to_owned(),
                    ShareViewChangedPath {
                        path: path.to_owned(),
                        operation: "write",
                        content_kind,
                    },
                );
                return Ok(());
            }
            Err(DomainError::FileNotFound | DomainError::TargetPathExists) => {}
            Err(DomainError::InvalidInput {
                reason: "received rename does not match its object and content",
            }) => {}
            Err(error) => return Err(replayed_domain(error)),
        }
    }
    // The rename receipt covers the fallback write and source delete together.
    let rename_delete = rename_from.map(|before| {
        let key = replay_id(share_id, envelope, "delete", before);
        DeleteTextFile {
            workspace_id: workspace_id.to_owned(),
            version_id: version_id.to_owned(),
            path: before.to_owned(),
            moment_id: format!("moment-share-{key}"),
            request_id: Some(format!("share-view:{key}")),
            metadata_origin: "sync".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: share_authors::received_authors(envelope),
            now_ms: envelope.recorded_at_ms,
        }
    });
    let deduped = match content {
        Err(bytes) => {
            let input = WriteBinary {
                workspace_id: workspace_id.to_owned(),
                version_id: version_id.to_owned(),
                object_id: object_id
                    .filter(|id| received_object_token(id))
                    .map_or_else(|| format!("object-share-{key}"), str::to_owned),
                path: path.to_owned(),
                bytes,
                moment_id: format!("moment-share-{key}"),
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: share_authors::received_authors(envelope),
                now_ms: envelope.recorded_at_ms,
                request_id: Some(request_id.clone()),
            };
            replay_share_change(
                store,
                workspace_id,
                faults,
                |tx| {
                    prepare_received_identity(
                        tx,
                        workspace_id,
                        version_id,
                        path,
                        &input.object_id,
                    )?;
                    if let Some(before) = rename_from {
                        rebind_received_rename(
                            tx,
                            workspace_id,
                            version_id,
                            before,
                            path,
                            &input.object_id,
                        )?;
                    }
                    let result = dohc_engine_domain::write_binary_in_tx(tx, &input)?;
                    record_share_row(tx, workspace_id, share_id, envelope)?;
                    if let Some(delete) = &rename_delete {
                        delete_received_rename_source_in_tx(tx, delete)?;
                        record_move_source(
                            tx,
                            &moved_from_id,
                            &delete.path,
                            envelope.recorded_at_ms,
                        )?;
                    }
                    Ok(result)
                },
                |result| result.deduped,
            )
            .map_err(domain)?
            .deduped
        }
        Ok(text) => {
            let input = WriteText {
                workspace_id: workspace_id.to_owned(),
                version_id: version_id.to_owned(),
                object_id: object_id
                    .filter(|id| received_object_token(id))
                    .map_or_else(|| format!("object-share-{key}"), str::to_owned),
                path: path.to_owned(),
                text,
                moment_id: format!("moment-share-{key}"),
                metadata_origin: "sync".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: share_authors::received_authors(envelope),
                now_ms: envelope.recorded_at_ms,
                request_id: Some(request_id),
            };
            replay_share_change(
                store,
                workspace_id,
                faults,
                |tx| {
                    prepare_received_identity(
                        tx,
                        workspace_id,
                        version_id,
                        path,
                        &input.object_id,
                    )?;
                    if let Some(before) = rename_from {
                        rebind_received_rename(
                            tx,
                            workspace_id,
                            version_id,
                            before,
                            path,
                            &input.object_id,
                        )?;
                    }
                    let result = dohc_engine_domain::write_text_in_tx(tx, &input)?;
                    record_share_row(tx, workspace_id, share_id, envelope)?;
                    if let Some(delete) = &rename_delete {
                        delete_received_rename_source_in_tx(tx, delete)?;
                        record_move_source(
                            tx,
                            &moved_from_id,
                            &delete.path,
                            envelope.recorded_at_ms,
                        )?;
                    }
                    Ok(result)
                },
                |result| result.deduped,
            )
            .map_err(domain)?
            .deduped
        }
    };
    if !deduped {
        *applied = applied.checked_add(1).ok_or(RelayError::InvalidResponse)?;
    }
    for path in rename_from.into_iter().chain([path]) {
        report_share_path(store, workspace_id, version_id, path, changed)?;
    }
    Ok(())
}

// Rebinding can vacate the source before deletion; the rename receipt still covers it.
fn delete_received_rename_source_in_tx(
    tx: &Transaction<'_>,
    input: &DeleteTextFile,
) -> Result<(), DomainError> {
    match dohc_engine_domain::delete_text_in_tx(tx, input) {
        Ok(_) | Err(DomainError::FileNotFound) => Ok(()),
        Err(error) => Err(error),
    }
}

// The path a committed move left, for a deduped retry to report. It can differ
// from the op's own old path, so neither the op nor the moved store can say.
// Kept beside the move's request record, with the path as its payload.
fn record_move_source(
    tx: &Transaction<'_>,
    moved_from_id: &str,
    before: &str,
    now_ms: i64,
) -> Result<(), DomainError> {
    tx.execute(
        "INSERT INTO engine_requests(request_id,payload_hash,result_seq,committed_at,kind) \
         VALUES(?1,?2,0,?3,'share-view-moved-from') \
         ON CONFLICT(request_id) DO UPDATE SET payload_hash=excluded.payload_hash",
        params![moved_from_id, before, now_ms],
    )
    .map_err(|err| DomainError::Storage(StorageError::persist_public(err)))?;
    Ok(())
}

// The received head owns this path, including when it displaces an unsubmitted draft.
// Retire its alias and current snapshot so reads cannot expose two heads at one path.
// Draft moments and blobs remain in history; pre-token received stores keep their identity.
fn prepare_received_identity(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    token: &str,
) -> Result<(), DomainError> {
    if !received_object_token(token) {
        return Ok(());
    }
    let previous: Option<String> = tx.query_row("SELECT object_id FROM path_aliases WHERE workspace_id=?1 AND version_id=?2 AND path=?3",
        params![workspace_id, version_id, path], |row| row.get(0)).optional().map_err(|err| DomainError::Storage(StorageError::corrupt_public(err)))?;
    if let Some(previous) = previous.filter(|id| id != token && !id.starts_with("object-share-")) {
        tx.execute(
            "DELETE FROM path_aliases WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![workspace_id, version_id, previous],
        )
        .map_err(|err| DomainError::Storage(StorageError::persist_public(err)))?;
        tx.execute(
            "DELETE FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![workspace_id, version_id, previous],
        )
        .map_err(|err| DomainError::Storage(StorageError::persist_public(err)))?;
    }
    Ok(())
}

// A fallback write keeps the token and its preimage while releasing the old path.
fn rebind_received_rename(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    before: &str,
    after: &str,
    token: &str,
) -> Result<(), DomainError> {
    if !received_object_token(token) {
        return Ok(());
    }
    tx.execute("UPDATE path_aliases SET path=?4 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND path=?5",
        params![workspace_id,version_id,token,after,before])
        .map_err(|err| DomainError::Storage(StorageError::persist_public(err)))?;
    tx.execute("UPDATE snapshots SET path=?4 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND path=?5",
        params![workspace_id,version_id,token,after,before])
        .map_err(|err| DomainError::Storage(StorageError::persist_public(err)))?;
    Ok(())
}

/// Commit one share-view replay, and count it as a change from another
/// computer in the same transaction when it changed the store. The replay's
/// request record makes a repeat a deduped no-op that counts nothing.
fn replay_share_change<T>(
    store: &mut EngineStore,
    workspace_id: &str,
    faults: &dyn FaultInjector,
    change: impl FnOnce(&Transaction<'_>) -> Result<T, DomainError>,
    deduped: impl Fn(&T) -> bool,
) -> Result<T, DomainError> {
    let outcome = store.write_with(faults, |tx| {
        let result = change(tx)?;
        if !deduped(&result) {
            dohc_engine_storage::count_remote_change_in_tx(tx, workspace_id)?;
        }
        Ok::<_, DomainError>(result)
    })?;
    match outcome {
        TxnOutcome::Committed(result) => Ok(result),
        TxnOutcome::Crashed { .. } => Err(DomainError::Storage(StorageError::persist_public(
            std::io::Error::other("crash fault fired before ack"),
        ))),
    }
}

#[allow(clippy::too_many_arguments)]
fn replay_share_delete(
    store: &mut EngineStore,
    workspace_id: &str,
    version_id: &str,
    share_id: &str,
    envelope: &ReplicationEnvelope,
    object: Option<&str>,
    path: &str,
    faults: &dyn FaultInjector,
    applied: &mut usize,
    changed: &mut BTreeMap<String, ShareViewChangedPath>,
) -> Result<(), RelayError> {
    let content_kind = report_share_path(store, workspace_id, version_id, path, changed)?;
    let key = replay_id(share_id, envelope, "delete", path);
    let request_id = format!("share-view:{key}");
    if share_row_applied(store, workspace_id, share_id, envelope)?.is_some()
        || share_write_applied(store, &request_id)?
    {
        return Ok(());
    }
    let named = share_row_names(store, workspace_id, version_id, object, path)?;
    let Some(content_kind) = content_kind.filter(|_| named) else {
        // It has nothing to take, and takes nothing that comes here later.
        return replay_share_change(
            store,
            workspace_id,
            faults,
            |tx| record_share_row(tx, workspace_id, share_id, envelope),
            |()| true,
        )
        .map_err(domain);
    };
    let input = DeleteTextFile {
        workspace_id: workspace_id.to_owned(),
        version_id: version_id.to_owned(),
        path: path.to_owned(),
        moment_id: format!("moment-share-{key}"),
        request_id: Some(request_id),
        metadata_origin: "sync".to_owned(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: share_authors::received_authors(envelope),
        now_ms: envelope.recorded_at_ms,
    };
    let result = replay_share_change(
        store,
        workspace_id,
        faults,
        |tx| {
            record_share_row(tx, workspace_id, share_id, envelope)?;
            dohc_engine_domain::delete_text_in_tx(tx, &input)
        },
        |result| result.deduped,
    );
    match result {
        Ok(value) => {
            if !value.deduped {
                *applied = applied.checked_add(1).ok_or(RelayError::InvalidResponse)?;
            }
        }
        Err(DomainError::FileNotFound) => {}
        Err(error) => return Err(domain(error)),
    }
    changed.insert(
        path.to_owned(),
        ShareViewChangedPath {
            path: path.to_owned(),
            operation: "delete",
            content_kind,
        },
    );
    Ok(())
}

fn string_field<'a>(value: &'a serde_json::Value, name: &str) -> Option<&'a str> {
    value.get(name).and_then(serde_json::Value::as_str)
}

fn domain(error: DomainError) -> RelayError {
    if matches!(error, DomainError::Storage(StorageError::FileLocked)) {
        return RelayError::StoreBusy;
    }
    RelayError::Local(error.code().to_owned())
}

/// A domain failure a share-view REPLAY met, answered by the one question
/// `share_replay_refusal_code` asks: can this op ever succeed?
///
/// PERMANENT for an invalid path. The path is fixed in the served op and the
/// store door's rules are pure over it, so asking again returns the same
/// refusal forever. Under the generic `domain` mapping it became
/// `Local("invalid-path")`, which aborts the pull — the cursor never commits
/// and every op behind the bad path never arrives (the failure mode, on a
/// class that cannot be repaired).
///
/// Only a diverging relay produces one: the granter's own capture writes
/// through this same door, so a path it refuses here was never storable
/// there either. Nobody can act on it, which is why it takes the generic
/// refusal code rather than one that would send the reader to the granter.
///
/// The verdict is not remembered in `blob_refusals`. That map is keyed by the
/// bytes and the kind claimed for them, and this refusal belongs to the PATH:
/// the same blob at a storable path must still apply.
///
/// Every other domain failure keeps the abort. A busy store or a corrupt
/// read says nothing about the op, and skipping past it would drop content
/// this recipient can still receive.
pub(crate) fn replayed_domain(error: DomainError) -> RelayError {
    match error {
        DomainError::InvalidPath { reason } => RelayError::ShareOpInvalid { reason },
        other => domain(other),
    }
}

/// Fold one routed op into its pass. `unready` names its hosted document when
/// that is not ready; the decisions a row of it the journal already held
/// stored go to `redelivered`, by document, for its pass to keep what still
/// stands of them once it has applied ([`crate::hosted::redelivered_unready`]).
fn accumulate_pull_outcome(
    store: &EngineStore,
    op: &ReplicationEnvelope,
    unready: Option<&str>,
    outcome: ApplyOutcome<crate::RoutedApply>,
    pass: &mut AppliedPass,
    keep_automation_claims: impl FnOnce(Vec<dohc_engine_domain::AutomationClaim>),
) -> Result<(), RelayError> {
    let AppliedPass {
        applied,
        refused,
        skipped,
        conflicts_opened,
        changed_paths,
        redelivered,
        refusals,
        sharing_declined,
        record_facts,
        ..
    } = pass;
    let ApplyOutcome {
        primary,
        refusals: drain_refusals,
        sharing_declined: drain_declines,
    } = outcome;
    for refusal in drain_refusals {
        push_refusal_once(refusals, refusal);
    }
    for declined in drain_declines {
        push_sharing_declined_once(sharing_declined, declined);
    }
    match primary {
        ApplyDisposition::Applied(routed) => {
            *conflicts_opened = conflicts_opened
                .checked_add(routed.conflicts_opened)
                .ok_or(RelayError::InvalidResponse)?;
            record_facts.extend(routed.record_facts);
            keep_automation_claims(routed.automation_claims);
            for change in routed.materialization_changes {
                insert_changed_path(changed_paths, change);
            }
            for change in
                crate::router::redelivered_materialization_changes(store, op).map_err(local)?
            {
                insert_changed_path(changed_paths, change);
            }
            *applied = applied.checked_add(1).ok_or(RelayError::InvalidResponse)?;
        }
        ApplyDisposition::Refused(refusal) => {
            *refused = refused.checked_add(1).ok_or(RelayError::InvalidResponse)?;
            push_refusal_once(refusals, refusal);
        }
        ApplyDisposition::Skipped => {
            let opened = crate::router::redelivered_conflicts_opened(store, op).map_err(local)?;
            if opened > 0 && op.op_kind == "ydoc.update" {
                pass.replayed_bases
                    .insert((op.origin_id.clone(), op.origin_seq), opened);
            }
            *conflicts_opened = conflicts_opened
                .checked_add(opened)
                .ok_or(RelayError::InvalidResponse)?;
            if let Some(refusal) = crate::apply::read_replayed_refusal(store, op).map_err(local)? {
                push_refusal_once(refusals, refusal);
            }
            let stored = match unready {
                Some(object_id) => redelivered.entry(object_id.to_owned()).or_default(),
                None => &mut *changed_paths,
            };
            for change in
                crate::router::redelivered_materialization_changes(store, op).map_err(local)?
            {
                insert_changed_path(stored, change);
            }
            *skipped = skipped.checked_add(1).ok_or(RelayError::InvalidResponse)?;
        }
        ApplyDisposition::Crashed { .. } => {
            return Err(RelayError::Local("injected-crash".to_owned()));
        }
    }
    Ok(())
}

/// A pass's materialization decisions, by version and path.
pub(crate) type ChangedPaths = BTreeMap<(String, String), crate::MomentMaterializationChange>;

/// A page's changes in the order they apply: every delete, then every write,
/// each in path order. A disk that ignores case or Unicode normalization
/// opens `Notes.md` as the `notes.md` that a rename deletes, so a write that
/// ran first would go with that delete.
pub(crate) fn page_order<T>(
    changes: impl IntoIterator<Item = T>,
    operation: impl Fn(&T) -> &str,
) -> Vec<T> {
    let (mut page, writes): (Vec<T>, Vec<T>) = changes
        .into_iter()
        .partition(|change| operation(change) == "delete");
    page.extend(writes);
    page
}

pub(crate) fn insert_changed_path(
    changed_paths: &mut ChangedPaths,
    change: crate::MomentMaterializationChange,
) {
    changed_paths.insert((change.version_id.clone(), change.path.clone()), change);
}

fn push_refusal_once(
    refusals: &mut Vec<crate::ReplicationRefusal>,
    refusal: crate::ReplicationRefusal,
) {
    if !refusals.iter().any(|existing| {
        existing.workspace_id == refusal.workspace_id
            && existing.origin_id == refusal.origin_id
            && existing.origin_seq == refusal.origin_seq
    }) {
        refusals.push(refusal);
    }
}

fn push_sharing_declined_once(
    declines: &mut Vec<crate::SharingDeclined>,
    declined: crate::SharingDeclined,
) {
    if let Some(existing) = declines
        .iter_mut()
        .find(|item| item.version_id == declined.version_id && item.object_id == declined.object_id)
    {
        *existing = declined;
    } else {
        declines.push(declined);
    }
}

fn push_shared_channel_rejection(
    refused: &mut usize,
    rejections: &mut Vec<SharedChannelRejection>,
    refusal: crate::ReplicationRefusal,
) -> Result<(), RelayError> {
    *refused = refused.checked_add(1).ok_or(RelayError::InvalidResponse)?;
    rejections.push(SharedChannelRejection {
        origin_id: refusal.origin_id,
        origin_seq: refusal.origin_seq,
        op_kind: refusal.op_kind,
        reason: refusal.reason.message().to_owned(),
    });
    Ok(())
}

fn validate_identity_request(workspace: &str, epoch: &str, stream: &str) -> Result<(), RelayError> {
    crate::model::bounded(workspace, "workspace_id must be non-empty and bounded")
        .map_err(local)?;
    crate::model::bounded(epoch, "replication_epoch must be non-empty and bounded")
        .map_err(local)?;
    crate::model::bounded(stream, "stream_identity must be non-empty and bounded").map_err(local)
}

// The busy store keeps its type across this boundary. Both funnels answer it
// the same way, so a relay operation refused for contention reaches the wire
// as the retryable class no matter which taxonomy it came through.
pub(crate) fn local(error: SyncError) -> RelayError {
    match error {
        SyncError::Storage(StorageError::FileLocked) => RelayError::StoreBusy,
        SyncError::ValidationPending(pending) => RelayError::ValidationPending(pending),
        error if matches!(error.original(), SyncError::RetryableState { .. }) => {
            RelayError::Local(format!("{}: {error}", error.code()))
        }
        error => RelayError::Local(error.code().to_owned()),
    }
}

fn retryable_refusal<'a>(
    refusals: impl IntoIterator<Item = (&'a ReplicationEnvelope, &'static str)>,
) -> RelayError {
    let refusals: Vec<_> = refusals.into_iter().collect();
    let Some(&(op, reason)) = refusals.first() else {
        return RelayError::Local("retryable-state".to_owned());
    };
    let object = crate::hosted::hosted_document(op)
        .map(|id| format!("object {id}, "))
        .unwrap_or_default();
    let mut detail = format!(
        "retryable-state: {} ({object}origin {} seq {})",
        SyncError::RetryableState { reason },
        op.origin_id,
        op.origin_seq,
    );
    let remaining = refusals.len() - 1;
    if remaining > 0 {
        detail.push_str(&format!("; and {remaining} more"));
    }
    RelayError::Local(detail)
}

/// A hosted feed request on a transport built for an ordinary replica.
pub fn no_hosted_feed() -> RelayError {
    RelayError::HostedRefusal("relay transport serves no hosted feed")
}

/// An ordinary relay operation or route on a hosted replica, which reaches
/// only the session host's scoped feed.
pub fn hosted_feed_only() -> RelayError {
    RelayError::HostedRefusal("a hosted replica uses only its hosted feed")
}

#[cfg(test)]
mod workspace_origins_tests {
    use super::*;

    /// Not a check. Prints what the lookup costs on a log of
    /// `DOHC_MEASURE_LOG_ROWS` rows, 500,000 without it, in a server's copy
    /// and in a desktop's store, for the old statement and the new one.
    #[test]
    #[ignore = "large replication logs"]
    fn workspace_origins_returns_only_local_origins_on_large_logs() {
        let rows: i64 = std::env::var("DOHC_MEASURE_LOG_ROWS")
            .ok()
            .and_then(|rows| rows.parse().ok())
            .unwrap_or(500_000);
        // A server's copy wrote a few rows of its own. A desktop wrote most of its log.
        for (shape, own_of_five) in [("a server's copy", 0), ("a desktop", 4)] {
            let (_scratch, _path, mut store) = dohc_engine_testkit::open_store();
            store
                .write_with(&dohc_engine_storage::NoFaults, |tx| {
                    tx.execute(
                        "WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i+1<?1) \
                         INSERT INTO replication_log(workspace_id,origin_id,origin_seq,op_kind,\
                         payload_json,recorded_at_ms,imported) \
                         SELECT 'ws', CASE WHEN i%5<?2 THEN 'own' ELSE 'origin-'||(i%3) END, i, \
                         'test', '{\"pad\":\"'||hex(zeroblob(120))||'\"}', i, i%5>=?2 FROM n",
                        rusqlite::params![rows, own_of_five],
                    )
                    .map_err(SyncError::persist)?;
                    tx.execute(
                        "INSERT INTO replication_log(workspace_id,origin_id,origin_seq,op_kind,\
                         payload_json,recorded_at_ms,imported) VALUES ('ws','own',?1,'test','{}',1,0)",
                        [rows],
                    )
                    .map_err(SyncError::persist)?;
                    Ok::<_, SyncError>(())
                })
                .unwrap();
            let found: Vec<String> = store
                .read_with(|conn| {
                    conn.prepare(WORKSPACE_ORIGINS)?
                        .query_map(["ws"], |row| row.get(0))?
                        .collect::<Result<Vec<_>, _>>()
                })
                .unwrap();
            assert_eq!(found, ["own"], "{shape}");
        }
    }
}

#[cfg(test)]
mod pull_page_validation_tests {
    use super::{PullResponse, ReplicationEnvelope, validate_pull_page};
    use crate::RelayError;

    fn op(relay_seq: Option<i64>) -> ReplicationEnvelope {
        ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "ws".to_owned(),
            origin_id: "peer".to_owned(),
            origin_seq: 0,
            relay_seq,
            op_kind: "opaque.test".to_owned(),
            payload: serde_json::json!({}),
            recorded_at_ms: 1,
        }
    }

    #[test]
    fn pull_page_allows_gaps_but_requires_one_global_order_before_apply() {
        validate_pull_page(
            &PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: vec![op(Some(12)), op(Some(15))],
                next_cursor: 15,
                has_more: false,
            },
            "ws",
            10,
        )
        .expect("gaps are valid when the page remains strictly ordered");

        for invalid in [
            PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: vec![op(None)],
                next_cursor: 11,
                has_more: false,
            },
            PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: vec![op(Some(10))],
                next_cursor: 10,
                has_more: false,
            },
            PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: vec![op(Some(12)), op(Some(11))],
                next_cursor: 11,
                has_more: false,
            },
            PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: vec![op(Some(12))],
                next_cursor: 11,
                has_more: false,
            },
            PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: vec![op(Some(12))],
                next_cursor: 13,
                has_more: false,
            },
        ] {
            assert_eq!(
                validate_pull_page(&invalid, "ws", 10),
                Err(RelayError::InvalidResponse)
            );
        }
    }

    #[test]
    fn only_a_hosted_page_may_end_past_its_last_op() {
        let scope = super::HostedScope {
            token: "scope".to_owned(),
            documents: Vec::new(),
        };
        for (ops, next_cursor) in [(vec![op(Some(12))], 15), (Vec::new(), 15)] {
            let hosted = super::HostedPullResponse {
                scope: scope.clone(),
                ops: ops.clone(),
                next_cursor,
                has_more: false,
            };
            super::validate_hosted_page(&hosted, "ws", 10)
                .expect("the scoped feed's cursor passes rows it withholds");
            let ordinary = PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops,
                next_cursor,
                has_more: false,
            };
            assert_eq!(
                validate_pull_page(&ordinary, "ws", 10),
                Err(RelayError::InvalidResponse)
            );
        }
        for invalid in [
            super::HostedPullResponse {
                scope: scope.clone(),
                ops: vec![op(Some(16))],
                next_cursor: 15,
                has_more: false,
            },
            super::HostedPullResponse {
                scope: scope.clone(),
                ops: vec![op(Some(10))],
                next_cursor: 15,
                has_more: false,
            },
            super::HostedPullResponse {
                scope,
                ops: Vec::new(),
                next_cursor: 9,
                has_more: false,
            },
        ] {
            assert_eq!(
                super::validate_hosted_page(&invalid, "ws", 10),
                Err(RelayError::InvalidResponse)
            );
        }
    }
}

#[cfg(test)]
mod conflict_resolve_blob_ref_tests {
    use std::collections::{BTreeMap, BTreeSet};

    use super::{BlobKind, ReplicationEnvelope, collect_blob_refs};
    use crate::conflict_resolve_v1::{
        ConflictResolveV1, EffectContextV1, HeadContentKindV1, HeadV1, LineageTransitionV1,
        MetadataV1, PresentHeadV1, ResolutionV1, ResolveChoiceV1, SuccessorContentKindV1,
        SuccessorV1, build_conflict_resolve_v1,
    };

    #[test]
    fn conflict_resolve_collects_text_binary_and_successor_roots() {
        let text_sha = dohc_engine_storage::hex_sha256(b"current text");
        let binary_sha = dohc_engine_storage::hex_sha256(b"incoming binary");
        let successor_sha = dohc_engine_storage::hex_sha256(b"successor base");
        let state_vector_sha = dohc_engine_storage::hex_sha256(b"successor state vector");
        let current = HeadV1::Present(PresentHeadV1 {
            path_ref: 0,
            object_id: "object-current".to_owned(),
            latest_moment_id: "moment-current".to_owned(),
            content_kind: HeadContentKindV1::Text,
            blob_sha256: text_sha.clone(),
            byte_length: 12,
            updated_at_ms: 10,
        });
        let built = build_conflict_resolve_v1(ConflictResolveV1 {
            workspace_id: "workspace-carrier-roots".to_owned(),
            conflict_id: "conflict-carrier-roots".to_owned(),
            chosen_from: ResolveChoiceV1::Current,
            resolution: ResolutionV1::KeptCurrent,
            target_version_id: "main".to_owned(),
            source_version_id: "peer-main".to_owned(),
            paths: vec![
                "notes/current.md".to_owned(),
                "notes/incoming.bin".to_owned(),
            ],
            current: current.clone(),
            incoming: HeadV1::Present(PresentHeadV1 {
                path_ref: 1,
                object_id: "object-incoming".to_owned(),
                latest_moment_id: "moment-incoming".to_owned(),
                content_kind: HeadContentKindV1::Binary,
                blob_sha256: binary_sha.clone(),
                byte_length: 15,
                updated_at_ms: 11,
            }),
            result: current,
            effect_context: EffectContextV1 {
                recorded_at_ms: 12,
                metadata: MetadataV1 {
                    origin: "api".to_owned(),
                    summary: None,
                    correlation_id: None,
                },
                author: None,
                current_object_created_at_ms: Some(1),
                result_object_created_at_ms: Some(1),
            },
            effects: Vec::new(),
            exported_before: None,
            lineage_transition: Some(LineageTransitionV1 {
                predecessor_claim_id: dohc_engine_storage::hex_sha256(b"predecessor"),
                predecessor_state_vector_sha256: dohc_engine_storage::hex_sha256(
                    b"predecessor state vector",
                ),
                predecessor_delete_set_sha256: dohc_engine_storage::hex_sha256(
                    b"predecessor full state",
                ),
                artifact_preimage_sha256: text_sha.clone(),
                successor: Some(SuccessorV1 {
                    lineage_claim_id: successor_sha.clone(),
                    epoch_tag: dohc_engine_storage::hex_sha256(b"successor epoch"),
                    content_kind: SuccessorContentKindV1::Plaintext,
                    result_sha256: text_sha.clone(),
                    update_blob_sha256: successor_sha.clone(),
                    state_vector_blob_sha256: state_vector_sha.clone(),
                }),
            }),
        })
        .expect("valid conflict.resolve carrier");
        let envelope = ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "workspace-carrier-roots".to_owned(),
            origin_id: "origin-a".to_owned(),
            origin_seq: 0,
            relay_seq: None,
            op_kind: "conflict.resolve".to_owned(),
            payload: built.value,
            recorded_at_ms: 12,
        };

        let refs = collect_blob_refs(&[envelope]).expect("collect carrier roots");
        let expected = BTreeMap::from([
            (text_sha, BTreeSet::from([BlobKind::Text])),
            (binary_sha, BTreeSet::from([BlobKind::Binary])),
            (successor_sha, BTreeSet::from([BlobKind::Ydoc])),
            (state_vector_sha, BTreeSet::from([BlobKind::Ydoc])),
        ]);
        assert_eq!(refs, expected);
    }
}

#[cfg(test)]
mod wave2_relay_tests {
    use std::collections::{BTreeMap, HashMap};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use dohc_engine_storage::{EngineStore, NoFaults, hex_sha256};
    use dohc_engine_testkit::{ScratchDir, engine_db_path};

    use super::*;

    fn reference_merge_by_origin(ops: Vec<ReplicationEnvelope>) -> Vec<ReplicationEnvelope> {
        let mut queues = BTreeMap::<String, Vec<ReplicationEnvelope>>::new();
        for op in ops {
            queues.entry(op.origin_id.clone()).or_default().push(op);
        }
        for queue in queues.values_mut() {
            queue.sort_by_key(|op| op.origin_seq);
            queue.reverse();
        }
        let mut merged = Vec::new();
        loop {
            let best = queues
                .iter()
                .filter_map(|(origin, queue)| queue.last().map(|op| (origin.clone(), op)))
                .min_by(|(_, left), (_, right)| {
                    (left.recorded_at_ms, &left.origin_id, left.origin_seq).cmp(&(
                        right.recorded_at_ms,
                        &right.origin_id,
                        right.origin_seq,
                    ))
                })
                .map(|(origin, _)| origin);
            let Some(origin) = best else {
                break;
            };
            if let Some(op) = queues.get_mut(&origin).and_then(Vec::pop) {
                merged.push(op);
            }
        }
        merged
    }

    fn test_envelope(
        origin_id: &str,
        origin_seq: i64,
        recorded_at_ms: i64,
        marker: i64,
    ) -> ReplicationEnvelope {
        ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: "ws-merge".to_owned(),
            origin_id: origin_id.to_owned(),
            origin_seq,
            relay_seq: None,
            op_kind: "chat.message.append".to_owned(),
            payload: serde_json::json!({ "marker": marker }),
            recorded_at_ms,
        }
    }

    #[test]
    fn merge_by_origin_heap_matches_reference_including_ties_and_duplicates() {
        let ops = vec![
            test_envelope("origin-c", 2, 100, 1),
            test_envelope("origin-a", 1, 100, 2),
            test_envelope("origin-b", 0, 100, 3),
            // Duplicate (origin_id, origin_seq) with distinct markers to prove
            // stable per-origin sort + reverse ordering matches reference.
            test_envelope("origin-a", 0, 50, 4),
            test_envelope("origin-a", 0, 100, 5),
            test_envelope("origin-c", 0, 100, 6),
            test_envelope("origin-b", 1, 100, 7),
            test_envelope("origin-c", 1, 25, 8),
            test_envelope("origin-d", 5, 100, 9),
            test_envelope("origin-d", 2, 100, 10),
        ];
        let expected = reference_merge_by_origin(ops.clone());
        let actual = merge_by_origin(ops);
        assert_eq!(actual, expected);
    }

    struct SteppingHydrationTransport {
        ops: Vec<ReplicationEnvelope>,
        blobs: HashMap<String, Vec<u8>>,
        pull_calls: AtomicUsize,
        download_calls: AtomicUsize,
        requests: std::sync::Mutex<Vec<BlobDownloadBatchRequest>>,
        /// Large blobs asked for all at once fail, and small ones beside them
        /// arrive.
        large_at_once_fails: bool,
        /// The most blobs that the next answer has.
        next_answer: AtomicUsize,
        pending: AtomicBool,
        yield_once_per_download: bool,
        cross_conn_delete_during_first_chunk:
            std::sync::Mutex<Option<(std::path::PathBuf, String)>>,
    }

    impl RelayTransport for SteppingHydrationTransport {
        fn request_pending(&self) -> bool {
            self.pending.load(Ordering::SeqCst)
        }
        fn push(&self, _req: PushRequest) -> Result<PushResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn pull(&self, _req: PullRequest) -> Result<PullResponse, RelayError> {
            self.pull_calls.fetch_add(1, Ordering::SeqCst);
            Ok(PullResponse {
                work_references: Vec::new(),
                next_reference_after: None,
                reference_has_more: false,
                ops: self.ops.clone(),
                next_cursor: self.ops.len() as i64,
                has_more: false,
            })
        }
        fn lookup_log_coordinate(
            &self,
            _req: LogCoordinateRequest,
        ) -> Result<LogCoordinateResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn probe(&self, _req: ProbeRequest) -> Result<ProbeResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn claim_workspace(&self, _req: ClaimRequest) -> Result<ClaimResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn rotate_epoch(&self, _req: EpochRequest) -> Result<EpochResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn blobs_have(&self, _req: BlobHaveRequest) -> Result<BlobHaveResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn upload_blob(&self, _req: BlobUploadRequest) -> Result<(), RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn download_blobs(
            &self,
            req: BlobDownloadBatchRequest,
        ) -> Result<BlobDownloadBatchResponse, RelayError> {
            if self.yield_once_per_download && !self.pending.swap(true, Ordering::SeqCst) {
                return Err(RelayError::Local("relay-io-pending".to_owned()));
            }
            self.pending.store(false, Ordering::SeqCst);
            self.download_calls.fetch_add(1, Ordering::SeqCst);
            self.requests.lock().unwrap().push(req.clone());
            if let Some((db_path, sha_to_delete)) = self
                .cross_conn_delete_during_first_chunk
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
            {
                // Delete a previously present blob from a separate SQLite
                // connection WHILE this chunk is executing to prove
                // `PRAGMA data_version` triggers a re-probe instead of being
                // absorbed into the post-chunk baseline.
                let mut other_conn = EngineStore::open(&db_path, 1).expect("second connection");
                other_conn
                    .write_with(&NoFaults, |tx| {
                        tx.execute("DELETE FROM binary_blobs WHERE sha256=?1", [&sha_to_delete])
                            .map_err(StorageError::persist_public)?;
                        Ok::<_, StorageError>(())
                    })
                    .expect("cross-connection delete");
            }
            let results = req
                .blobs
                .into_iter()
                .take(
                    self.next_answer
                        .swap(MAX_BLOB_DOWNLOAD_BATCH, Ordering::SeqCst),
                )
                .map(|spec| {
                    let bytes = self
                        .blobs
                        .get(&spec.sha256)
                        .cloned()
                        .ok_or(RelayError::BlobMissing)?;
                    if self.large_at_once_fails
                        && req.likely_small
                        && bytes.len() > SMALL_BLOB_BYTES
                    {
                        return Err(RelayError::InvalidResponse);
                    }
                    Ok(BlobDownloadResponse { bytes, parts: None })
                })
                .collect();
            Ok(BlobDownloadBatchResponse { results })
        }
        fn upload_key_envelope(
            &self,
            _req: KeyEnvelopeRequest,
        ) -> Result<KeyEnvelopeResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn download_key_envelope(
            &self,
            _req: KeyEnvelopeDownloadRequest,
        ) -> Result<KeyEnvelopeDownloadResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn shared_channel_pull(
            &self,
            _req: SharedChannelRequest,
        ) -> Result<SharedChannelResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn share_log_push(&self, _req: ShareLogPushRequest) -> Result<PushResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn share_view_pull(&self, _req: ShareViewRequest) -> Result<ShareViewResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn share_blob(&self, _req: ShareBlobRequest) -> Result<BlobDownloadResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn share_blob_upload(&self, _req: ShareBlobUploadRequest) -> Result<(), RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn share_proposal_submit(
            &self,
            _req: ShareProposalSubmitRequest,
        ) -> Result<ShareProposalSubmitResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
        fn share_collection_write(
            &self,
            _req: ShareCollectionWriteRequest,
        ) -> Result<ShareCollectionWriteResponse, RelayError> {
            Err(RelayError::InvalidResponse)
        }
    }

    #[test]
    fn ordinary_pull_hydration_resumes_and_reprobes_on_external_blob_deletion() {
        let scratch = ScratchDir::new().unwrap();
        let db_path = engine_db_path(&scratch).unwrap();
        let mut store = EngineStore::open(&db_path, 1).unwrap();
        crate::adopt_join_identity(
            &mut store,
            "ws-hydr",
            "local-origin",
            "epoch-1",
            "stream-1",
            1,
            &NoFaults,
        )
        .unwrap();

        // 10 binary blobs -> 2 download batches (8 + 2). Pre-seed blob 0 and
        // blob 1 locally so initial inventory skips both:
        // - blob 0 is deleted on a SECOND SQLite connection DURING chunk 1
        //   (proving `PRAGMA data_version` is never absorbed into post-chunk stamp);
        // - blob 1 is deleted on a SECOND SQLite connection BETWEEN turns
        //   (proving cross-connection detection on resume).
        let mut ops = Vec::new();
        let mut blobs = HashMap::new();
        let mut shas = Vec::new();
        for i in 0..10_usize {
            let body = format!("blob-payload-{i:02}").into_bytes();
            let sha = hex_sha256(&body);
            blobs.insert(sha.clone(), body);
            shas.push(sha.clone());
            ops.push(ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: "ws-hydr".to_owned(),
                origin_id: "peer-origin".to_owned(),
                origin_seq: i as i64,
                relay_seq: Some((i + 1) as i64),
                op_kind: "secret.file.put".to_owned(),
                payload: serde_json::json!({ "ciphertextSha256": sha }),
                recorded_at_ms: 100 + i as i64,
            });
        }
        store
            .put_binary_blob(&blobs[&shas[0]])
            .expect("pre-seed blob 0");
        store
            .put_binary_blob(&blobs[&shas[1]])
            .expect("pre-seed blob 1");

        let continuation = PullContinuation::default();
        let transport = SteppingHydrationTransport {
            ops,
            blobs,
            pull_calls: AtomicUsize::new(0),
            download_calls: AtomicUsize::new(0),
            requests: std::sync::Mutex::default(),
            large_at_once_fails: false,
            next_answer: AtomicUsize::new(MAX_BLOB_DOWNLOAD_BATCH),
            pending: AtomicBool::new(false),
            yield_once_per_download: true,
            cross_conn_delete_during_first_chunk: std::sync::Mutex::new(Some((
                db_path.clone(),
                shas[0].clone(),
            ))),
        };
        let client = RelaySyncClient::resuming(transport, continuation.clone());

        // Turn 1: fetches pull page, finds 8 missing blobs (2..10), yields on batch 1.
        let err = client
            .fetch_pull(&mut store, "ws-hydr", &NoFaults)
            .unwrap_err();
        assert!(matches!(err, RelayError::Local(_)), "{err:?}");
        assert!(
            !continuation.is_kept(),
            "fetch hydration slot must not flip apply continuation is_kept()"
        );
        assert_eq!(client.transport().pull_calls.load(Ordering::SeqCst), 1);

        // Turn 2: completes batch 1 (8 blobs) while a second connection deletes
        // blob 0 mid-chunk! Post-chunk `data_version` check must immediately
        // re-probe, discover blob 0 missing, and yield on the re-probed chunk
        // rather than finishing without blob 0.
        let err = client
            .fetch_pull(&mut store, "ws-hydr", &NoFaults)
            .unwrap_err();
        assert!(matches!(err, RelayError::Local(_)), "{err:?}");
        assert_eq!(
            client.transport().pull_calls.load(Ordering::SeqCst),
            1,
            "resumed fetch must not re-pull pages"
        );
        assert_eq!(client.transport().download_calls.load(Ordering::SeqCst), 1);

        // Interleave a cross-connection deletion of pre-seeded blob 1 while the
        // writer is yielded between turns.
        let mut external_conn = EngineStore::open(&db_path, 1).expect("external connection");
        external_conn
            .write_with(&NoFaults, |tx| {
                tx.execute("DELETE FROM binary_blobs WHERE sha256=?1", [&shas[1]])
                    .map_err(StorageError::persist_public)?;
                Ok::<_, StorageError>(())
            })
            .unwrap();
        drop(external_conn);

        // Turn 3+: StoreMutationStamp detects the cross-connection delete of
        // blob 1, re-probes, and downloads both blob 0 and blob 1.
        let mut prepared = None;
        for _ in 0..4 {
            match client.fetch_pull(&mut store, "ws-hydr", &NoFaults) {
                Ok(page) => {
                    prepared = Some(page);
                    break;
                }
                Err(RelayError::Local(reason)) if reason == "relay-io-pending" => continue,
                Err(other) => panic!("unexpected fetch error: {other:?}"),
            }
        }
        assert!(prepared.is_some(), "fetch must finish after re-probe");
        assert_eq!(
            client.transport().pull_calls.load(Ordering::SeqCst),
            1,
            "re-probing blob inventory still reuses cached pull ops"
        );
        for sha in &shas {
            assert!(
                local_blob_length(&store, sha, BlobKind::Binary, true)
                    .unwrap()
                    .is_some(),
                "every referenced blob including cross-connection deleted {sha} must be present"
            );
        }
    }
    struct TypedPull {
        _scratch: ScratchDir,
        store: EngineStore,
        ops: Vec<ReplicationEnvelope>,
        blobs: HashMap<String, Vec<u8>>,
        /// The most blobs that the first answer of a fetch has.
        first_answer: usize,
    }

    impl TypedPull {
        /// A page that starts with a document's full state.
        fn new() -> (Self, String) {
            let scratch = ScratchDir::new().unwrap();
            let db_path = engine_db_path(&scratch).unwrap();
            let mut store = EngineStore::open(&db_path, 1).unwrap();
            crate::adopt_join_identity(
                &mut store,
                "ws-typed",
                "local-origin",
                "epoch-1",
                "stream-1",
                1,
                &NoFaults,
            )
            .unwrap();
            let mut pull = Self {
                _scratch: scratch,
                store,
                ops: Vec::new(),
                blobs: HashMap::new(),
                first_answer: MAX_BLOB_DOWNLOAD_BATCH,
            };
            let base = pull.update(b"the whole note".to_vec(), None);
            (pull, base)
        }

        fn op(&mut self, op_kind: &str, payload: serde_json::Value) {
            let index = self.ops.len() as i64;
            self.ops.push(ReplicationEnvelope {
                settlement_admission: None,
                admitted_author_snapshot: None,
                workspace_id: "ws-typed".to_owned(),
                origin_id: "peer-origin".to_owned(),
                origin_seq: index,
                relay_seq: Some(index + 1),
                op_kind: op_kind.to_owned(),
                payload,
                recorded_at_ms: 100 + index,
            });
        }

        /// A typed update of the document `base` began, or a new full state.
        fn update(&mut self, bytes: Vec<u8>, base: Option<&str>) -> String {
            let sha = hex_sha256(&bytes);
            self.blobs.insert(sha.clone(), bytes);
            self.op(
                "ydoc.update",
                serde_json::json!({
                    "versionId": "main", "objectId": "note", "path": "note.md",
                    "contentKind": "plaintext", "updateBlobSha256": sha,
                    "lineageClaimId": base.unwrap_or(&sha), "isBaseState": base.is_none(),
                }),
            );
            sha
        }

        /// Typed updates whose hashes start in `hashes`, which decides their
        /// place in the batches.
        fn updates(&mut self, count: usize, len: usize, hashes: std::ops::Range<char>, base: &str) {
            let updates = (0..=u16::MAX)
                .map(|key| {
                    let mut bytes = key.to_be_bytes().to_vec();
                    bytes.resize(len, b'k');
                    bytes
                })
                .filter(|bytes| hashes.contains(&hex_sha256(bytes).chars().next().unwrap()))
                .take(count)
                .collect::<Vec<_>>();
            assert_eq!(updates.len(), count);
            for bytes in updates {
                self.update(bytes, Some(base));
            }
        }

        /// One fetch, and what it asked for.
        fn fetch(
            &mut self,
            large_at_once_fails: bool,
        ) -> (Vec<BlobDownloadBatchRequest>, Result<(), RelayError>) {
            let transport = SteppingHydrationTransport {
                ops: self.ops.clone(),
                blobs: self.blobs.clone(),
                pull_calls: AtomicUsize::new(0),
                download_calls: AtomicUsize::new(0),
                requests: std::sync::Mutex::default(),
                large_at_once_fails,
                next_answer: AtomicUsize::new(self.first_answer),
                pending: AtomicBool::new(false),
                yield_once_per_download: true,
                cross_conn_delete_during_first_chunk: std::sync::Mutex::default(),
            };
            let client = RelaySyncClient::resuming(transport, PullContinuation::default());
            for _ in 0..200 {
                let fetched = match client.fetch_pull(&mut self.store, "ws-typed", &NoFaults) {
                    Err(RelayError::Local(reason)) if reason == "relay-io-pending" => continue,
                    fetched => fetched.map(drop),
                };
                if fetched.is_ok() {
                    for (sha, bytes) in &self.blobs {
                        assert_eq!(
                            self.store.get_binary_blob(sha).unwrap().as_ref(),
                            Some(bytes),
                            "{sha} is stored whole"
                        );
                    }
                }
                let requests = std::mem::take(&mut *client.transport().requests.lock().unwrap());
                return (requests, fetched);
            }
            panic!("the fetch never finished");
        }
    }

    fn all_at_once(requests: &[BlobDownloadBatchRequest]) -> Vec<bool> {
        requests
            .iter()
            .map(|request| {
                assert_eq!(request.blobs.len(), MAX_BLOB_DOWNLOAD_BATCH);
                request.likely_small
            })
            .collect()
    }

    #[test]
    fn only_batches_of_typed_updates_download_all_at_once() {
        let (mut pull, base) = TypedPull::new();
        for key in 0..60_u8 {
            pull.update(vec![b'k', key], Some(&base));
        }
        // The same bytes as an update and as a file are not only a typed update.
        let also_a_file = pull.update(b"also a file".to_vec(), Some(&base));
        pull.op(
            "secret.file.put",
            serde_json::json!({ "ciphertextSha256": also_a_file }),
        );
        let mut in_hash_order = pull.blobs.keys().cloned().collect::<Vec<_>>();
        in_hash_order.sort();

        let (requests, fetched) = pull.fetch(false);

        fetched.unwrap();
        let asked = requests
            .iter()
            .map(|request| {
                request
                    .blobs
                    .iter()
                    .map(|blob| blob.sha256.clone())
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        assert_eq!(
            asked,
            in_hash_order
                .chunks(MAX_BLOB_DOWNLOAD_BATCH)
                .map(<[String]>::to_vec)
                .collect::<Vec<_>>(),
            "a batch holds the blobs it always did, each asked for once"
        );
        assert!(
            !requests[0].likely_small,
            "nothing is known to be small yet"
        );
        for request in &requests[1..] {
            let only_typed = request
                .blobs
                .iter()
                .all(|blob| ![&base, &also_a_file].contains(&&blob.sha256));
            assert_eq!(request.likely_small, only_typed);
        }
        assert!(requests.iter().any(|request| request.likely_small));
    }

    #[test]
    fn typed_updates_download_all_at_once_only_after_a_batch_of_small_ones() {
        let (mut pull, base) = TypedPull::new();
        let base_bytes = pull.blobs[&base].clone();
        pull.store.put_binary_blob(&base_bytes).unwrap();
        pull.updates(8, 100, '0'..'4', &base);
        pull.updates(8, SMALL_BLOB_BYTES + 1, '4'..'8', &base);
        pull.updates(8, SMALL_BLOB_BYTES, '8'..'c', &base);
        pull.updates(8, 100, 'c'..'g', &base);

        let (requests, fetched) = pull.fetch(false);

        fetched.unwrap();
        assert_eq!(all_at_once(&requests), [false, true, false, true]);
    }

    #[test]
    fn part_of_a_batch_does_not_say_that_the_rest_is_small() {
        let (mut pull, base) = TypedPull::new();
        let base_bytes = pull.blobs[&base].clone();
        pull.store.put_binary_blob(&base_bytes).unwrap();
        pull.updates(3, 100, '0'..'4', &base);
        pull.updates(8, SMALL_BLOB_BYTES + 1, '4'..'g', &base);
        pull.first_answer = 3;

        let (requests, fetched) = pull.fetch(false);

        fetched.unwrap();
        assert_eq!(all_at_once(&requests), [false, false]);
    }

    #[test]
    fn a_batch_that_fails_all_at_once_is_asked_for_again_whole_as_files_are() {
        let (mut pull, base) = TypedPull::new();
        let base_bytes = pull.blobs[&base].clone();
        pull.store.put_binary_blob(&base_bytes).unwrap();
        pull.updates(8, 100, '0'..'4', &base);
        pull.updates(4, 100, '4'..'6', &base);
        pull.updates(12, SMALL_BLOB_BYTES + 1, '6'..'g', &base);

        let (failed, fetched) = pull.fetch(true);
        assert_eq!(fetched, Err(RelayError::InvalidResponse));
        assert_eq!(all_at_once(&failed), [false, true]);

        let (again, fetched) = pull.fetch(true);
        fetched.unwrap();
        assert_eq!(all_at_once(&again), [false, false]);
        assert_eq!(
            again[0].blobs, failed[1].blobs,
            "the four that arrived don't make room for four more large ones"
        );
    }
}
