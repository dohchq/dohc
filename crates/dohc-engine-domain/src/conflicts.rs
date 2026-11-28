//! Durable text-conflict objects and exact-head resolution gates.

use crate::error::DomainError;
use crate::records::{
    DeleteResult, DeleteTextFile, RenameResult, TextSnapshot, WriteResult, WriteText,
};
use crate::store::{
    VersionedTextStore, delete_text_in_tx, get_version, hash_author_fields, hash_fields,
    hash_optional_text_fields, lookup_request, moment_exists, next_moment_order, record_request,
    require_unarchived_version, validate_delete_input, validate_identifier, validate_moment_id,
    validate_moment_metadata, validate_path, validate_write_input, version_is_active,
    write_revived_text_in_tx, write_text_in_tx,
};
use dohc_engine_storage::text;
use dohc_engine_storage::{
    FaultInjector, MaterializationJobSpec, Preimage, StorageError, TxnOutcome, enqueue_delete_job,
    enqueue_job, has_binary_blob, put_binary_blob_verified,
};
use rusqlite::{Connection, OptionalExtension, Transaction, params};

/// SQL row bound for one conflict-list request: sixteen response candidates
/// plus one lookahead row used to decide whether a continuation exists.
pub const TEXT_CONFLICT_QUERY_LIMIT: i64 = 17;

/// The name a refusal reports, so an agent can grep the constant whose value
/// the refusal quotes. Deliberately the budget's own name and not the
/// `CONFLICT_ROW_HARD_CAP_BYTES` it derives from: naming the cap would send a
/// reader to a constant holding a different number than the limit reported
/// beside it.
pub const CONFLICT_ROW_CONSTRAINT: &str = "CONFLICT_METADATA_BUDGET_BYTES";

/// The most one conflict's non-withheld strings may occupy, JSON-encoded.
///
/// Anything that survives withholding is bounded before persistence. A
/// `conflicts.list` row withholds an over-cap side body and the caller
/// hydrates it by digest, so a body never bounds the row. Ids, paths,
/// digests, origins, and metadata ride the row whatever their size.
/// Persisting more of them than one row can carry dead-ends the listing for
/// every open conflict in the workspace, and only the peer that wrote it
/// could repair that.
///
/// The bound derives from the wire contract. It is a transport bound, not a
/// limit chosen to reject otherwise-valid work, so AGENTS.md's measurement
/// rule does not govern it. `conflicts.list` admits a row of at most
/// `CONFLICT_ROW_HARD_CAP_BYTES` (the negotiated 8 MiB control frame less
/// 64 KiB of envelope headroom = 8,323,072 bytes). The listing can shrink a
/// row only by withholding side bodies, so a row is listable exactly when its
/// non-withheld strings plus the row's JSON scaffolding fit that cap. The
/// scaffolding is a fixed schema, and 64 KiB bounds it. Hence
/// `CONFLICT_ROW_HARD_CAP_BYTES - 64 KiB`. The sum below uses encoded lengths
/// and counts each string once per place the row carries it. Each side's
/// metadata pair is stored once but served twice, so it counts twice.
///
/// This shared pre-persistence path covers all three routes that mint a
/// conflict: the local RPC, a peer's replicated open, and the merge that
/// raises one. `ReplicationEnvelope::validate` caps a peer's payload at
/// `MAX_PAYLOAD_JSON_BYTES` (256 KiB) before any apply runs, so the replicated
/// route cannot reach this bound. One shared gate keeps that a fact about the
/// code, not a coincidence between two independent limits.
pub const CONFLICT_METADATA_BUDGET_BYTES: usize = (8 * 1024 * 1024) - (64 * 1024) - (64 * 1024);

/// The scaffolding allowance inside the derivation above: what a fully
/// withheld row spends on JSON keys, punctuation and numbers.
pub const CONFLICT_ROW_STRUCTURAL_HEADROOM_BYTES: usize = 64 * 1024;

/// How many bytes a string occupies once JSON-encoded, quotes included. The
/// frame carries encoded bytes, so escaping is counted where the frame counts
/// it: 4 MiB of newlines is 8 MiB on the wire.
fn json_encoded_len(text: &str) -> usize {
    text.bytes().fold(2, |len, byte| {
        len + match byte {
            b'"' | b'\\' | 0x08 | 0x09 | 0x0a | 0x0c | 0x0d => 2,
            0x00..=0x1f => 6,
            _ => 1,
        }
    })
}

/// Every string a conflict row carries that withholding cannot shrink.
///
/// Exhaustive BY CONSTRUCTION over the wire shape (`conflict_json`,
/// `conflict_state_json`, `snapshot_json`): the row's own free-form strings,
/// each side's, and each snapshot's — minus `text`, the one field withholding
/// removes. Enum-valued fields (`status`, `chosenFrom`, `resolution`,
/// `contentKind`) are fixed strings and numbers are bounded by their type, so
/// neither can grow a row.
fn non_withheld_encoded_bytes(conflict: &TextConflict) -> usize {
    fn optional(value: &Option<String>) -> usize {
        value.as_deref().map_or(0, json_encoded_len)
    }
    // Counted twice, for the same reason the side metadata below is: the
    // response serves it twice. `conflicts.list` emits the id inside its row
    // and again as `nextAfterConflictId`, the continuation the cursor hands
    // back. Counting one copy would let a ~4.2 MiB id pass here and then put
    // the page over the frame, which the daemon's writer treats as fatal.
    let mut total = 2 * json_encoded_len(&conflict.conflict_id)
        + json_encoded_len(&conflict.workspace_id)
        + json_encoded_len(&conflict.path)
        + json_encoded_len(&conflict.target_version_id)
        + json_encoded_len(&conflict.source_version_id)
        + json_encoded_len(&conflict.metadata.origin)
        + optional(&conflict.metadata.summary)
        + optional(&conflict.metadata.correlation_id);
    for side in [&conflict.base, &conflict.current, &conflict.incoming] {
        total += json_encoded_len(&side.path)
            + optional(&side.binary_sha256)
            + optional(&side.binary_object_id)
            + optional(&side.binary_latest_moment_id)
            // Counted twice, because the row carries them twice. A side's
            // metadata pair is stored in one column pair
            // (`conflict_side_columns`), and the load reads that same pair
            // into both the side and its snapshot — so one stored string is
            // serialized into two places in every listing row. Counting it
            // once here would make this an under-estimate of the row, which
            // is the one direction a pre-persistence bound must never err in.
            + 2 * optional(&side.metadata_summary)
            + 2 * optional(&side.metadata_correlation_id);
        if let Some(snapshot) = &side.snapshot {
            // `snapshot.text` is deliberately absent: the listing withholds an
            // over-cap body and the caller hydrates it by `blobSha256`.
            total += json_encoded_len(&snapshot.workspace_id)
                + json_encoded_len(&snapshot.version_id)
                + json_encoded_len(&snapshot.object_id)
                + json_encoded_len(&snapshot.path)
                + json_encoded_len(&snapshot.blob_sha256)
                + json_encoded_len(&snapshot.latest_moment_id)
                + json_encoded_len(&snapshot.metadata_origin)
                + optional(&snapshot.metadata_summary)
                + optional(&snapshot.metadata_correlation_id);
        }
    }
    total
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictContentKind {
    Text,
    Binary,
}

impl ConflictContentKind {
    fn as_str(self) -> &'static str {
        match self {
            ConflictContentKind::Text => "text",
            ConflictContentKind::Binary => "binary",
        }
    }

    fn parse(raw: &str) -> Result<Self, DomainError> {
        match raw {
            "text" => Ok(ConflictContentKind::Text),
            "binary" => Ok(ConflictContentKind::Binary),
            _ => Err(DomainError::StateCorrupt {
                reason: "unknown conflict content kind",
            }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictMetadata {
    pub origin: String,
    pub summary: Option<String>,
    pub correlation_id: Option<String>,
}

impl ConflictMetadata {
    pub fn origin(origin: impl Into<String>) -> Self {
        ConflictMetadata {
            origin: origin.into(),
            summary: None,
            correlation_id: None,
        }
    }
}

/// One conflict side. Text and binary content are mutually exclusive: text is
/// carried by `snapshot`, while binary is carried by `binary_sha256`. `path`
/// remains explicit because an absent side and a divergent move still carry a
/// meaningful destination.
///
/// A binary head carries its own IDENTITY (`binary_object_id` +
/// `binary_latest_moment_id` + `binary_updated_at_ms`) so the exact-head stale gate is as strict for
/// binary as it is for text (a text side keeps identity inside its
/// `TextSnapshot`). Without it, any later binary head sharing the same bytes at
/// the same path would spuriously match the recorded current head and let a
/// mirrored resolve clobber a newer head.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictFileState {
    pub path: String,
    pub snapshot: Option<TextSnapshot>,
    pub binary_sha256: Option<String>,
    pub binary_byte_length: Option<i64>,
    pub binary_object_id: Option<String>,
    pub binary_latest_moment_id: Option<String>,
    pub binary_updated_at_ms: Option<i64>,
    pub content_kind: ConflictContentKind,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
}

impl ConflictFileState {
    pub fn text(path: impl Into<String>, snapshot: Option<TextSnapshot>) -> Self {
        ConflictFileState {
            path: path.into(),
            snapshot,
            binary_sha256: None,
            binary_byte_length: None,
            binary_object_id: None,
            binary_latest_moment_id: None,
            binary_updated_at_ms: None,
            content_kind: ConflictContentKind::Text,
            metadata_summary: None,
            metadata_correlation_id: None,
        }
    }

    /// A binary side by bytes only (no head identity). Used where only the
    /// content is compared (e.g. current-vs-incoming byte equality).
    pub fn binary(path: impl Into<String>, binary_sha256: impl Into<String>) -> Self {
        ConflictFileState {
            path: path.into(),
            snapshot: None,
            binary_sha256: Some(binary_sha256.into()),
            binary_byte_length: None,
            binary_object_id: None,
            binary_latest_moment_id: None,
            binary_updated_at_ms: None,
            content_kind: ConflictContentKind::Binary,
            metadata_summary: None,
            metadata_correlation_id: None,
        }
    }

    /// Whether this side carries live content (a text snapshot or a binary
    /// head). An absent side is a deletion / an unoccupied path.
    pub fn is_present(&self) -> bool {
        self.snapshot.is_some() || self.binary_sha256.is_some()
    }

    /// A binary HEAD carrying its full identity — object + latest moment — so
    /// the exact-head gate can reject a same-bytes-but-recreated head.
    pub fn binary_head(
        path: impl Into<String>,
        binary_sha256: impl Into<String>,
        byte_length: i64,
        object_id: impl Into<String>,
        latest_moment_id: impl Into<String>,
        updated_at_ms: i64,
    ) -> Self {
        ConflictFileState {
            path: path.into(),
            snapshot: None,
            binary_sha256: Some(binary_sha256.into()),
            binary_byte_length: Some(byte_length),
            binary_object_id: Some(object_id.into()),
            binary_latest_moment_id: Some(latest_moment_id.into()),
            binary_updated_at_ms: Some(updated_at_ms),
            content_kind: ConflictContentKind::Binary,
            metadata_summary: None,
            metadata_correlation_id: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictStatus {
    Open,
    Resolved,
}

impl ConflictStatus {
    fn as_str(self) -> &'static str {
        match self {
            ConflictStatus::Open => "open",
            ConflictStatus::Resolved => "resolved",
        }
    }

    fn parse(raw: &str) -> Result<Self, DomainError> {
        match raw {
            "open" => Ok(ConflictStatus::Open),
            "resolved" => Ok(ConflictStatus::Resolved),
            _ => Err(DomainError::StateCorrupt {
                reason: "unknown conflict status",
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictChoice {
    Current,
    Incoming,
    Merged,
}

impl ConflictChoice {
    fn as_str(self) -> &'static str {
        match self {
            ConflictChoice::Current => "current",
            ConflictChoice::Incoming => "incoming",
            ConflictChoice::Merged => "merged",
        }
    }

    fn parse(raw: &str) -> Result<Self, DomainError> {
        match raw {
            "current" => Ok(ConflictChoice::Current),
            "incoming" => Ok(ConflictChoice::Incoming),
            "merged" => Ok(ConflictChoice::Merged),
            _ => Err(DomainError::StateCorrupt {
                reason: "unknown conflict choice",
            }),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConflictResolution {
    KeptCurrent,
    AppliedIncoming,
    AppliedMerged,
}

impl ConflictResolution {
    fn as_str(self) -> &'static str {
        match self {
            ConflictResolution::KeptCurrent => "kept-current",
            ConflictResolution::AppliedIncoming => "applied-incoming",
            ConflictResolution::AppliedMerged => "applied-merged",
        }
    }

    fn parse(raw: &str) -> Result<Self, DomainError> {
        match raw {
            "kept-current" => Ok(ConflictResolution::KeptCurrent),
            "applied-incoming" => Ok(ConflictResolution::AppliedIncoming),
            "applied-merged" => Ok(ConflictResolution::AppliedMerged),
            _ => Err(DomainError::StateCorrupt {
                reason: "unknown conflict resolution",
            }),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextConflict {
    pub conflict_id: String,
    pub workspace_id: String,
    pub path: String,
    pub target_version_id: String,
    pub source_version_id: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub status: ConflictStatus,
    pub chosen_from: ConflictChoice,
    pub resolution: Option<ConflictResolution>,
    pub metadata: ConflictMetadata,
    pub base: ConflictFileState,
    pub current: ConflictFileState,
    pub incoming: ConflictFileState,
}

/// A newer version of a conflict's file that another computer saved, held
/// until the person resolves the conflict. A listing derives it when it
/// reads; nothing stores it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WaitingVersion {
    pub object_id: String,
    pub origin_id: String,
    pub origin_seq: i64,
}

/// One row of a conflict listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListedTextConflict {
    pub conflict: TextConflict,
    pub waiting_version: Option<WaitingVersion>,
}

#[derive(Debug, Clone)]
pub struct ConflictRowUpdate {
    pub status: ConflictStatus,
    pub chosen_from: ConflictChoice,
    pub resolution: Option<ConflictResolution>,
    pub updated_at_ms: i64,
}

/// Inputs for the narrow replicated-conflict binary write seam. Binary bytes
/// remain content-addressed in `binary_blobs`; this mutation only updates the
/// file-object/path identity and commits the durable materialization intent.
#[derive(Debug, Clone)]
pub struct WriteBinaryFile {
    pub workspace_id: String,
    pub version_id: String,
    pub object_id: String,
    pub path: String,
    pub binary_sha256: String,
    /// The moment id for this write. When `materialize` is set it doubles as
    /// the materialization job id (the moment/job generation-sharing BINHEAD
    /// contract).
    pub moment_id: String,
    /// Provenance recorded on the moment and snapshot. Mirrored resolve
    /// passes `"sync"` (the historical hardcode); capture passes `"capture"`.
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
    pub author_json: Option<String>,
    /// `Some(preimage)`: enqueue a materialization job sharing the moment's
    /// generation (mirrored resolve — the bytes must reach disk). `None`: no
    /// job (capture — the bytes CAME FROM disk; matching the TS oracle, which
    /// never writes disk on capture).
    pub materialize: Option<Preimage>,
    pub now_ms: i64,
}

#[derive(Debug, Clone)]
pub enum ResolveConflictKind {
    ApplyIncoming,
    KeepCurrent,
    ApplyMerged { text: String },
}

#[derive(Debug, Clone)]
pub struct ResolveTextConflict {
    pub workspace_id: String,
    pub conflict_id: String,
    pub resolution: ResolveConflictKind,
    /// Fresh object identity used only when resolution writes to an unoccupied path.
    pub object_id: String,
    pub write_moment_id: String,
    pub delete_moment_id: String,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
    pub author_json: Option<String>,
    pub now_ms: i64,
    pub request_id: Option<String>,
    /// How many encoded bytes this conflict's non-withheld strings may occupy
    /// in the answer the caller will send, measured before anything is
    /// written. The caller owns the arithmetic — it is the one that knows the
    /// answer's shape and the frame that has to carry it — and passes what is
    /// left after reserving its own fields. `usize::MAX` for a caller whose
    /// answer does not carry the conflict (a replicated apply reports an
    /// outcome, not a row).
    pub conflict_answer_budget_bytes: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolveTextConflictResult {
    pub conflict: TextConflict,
    pub write: Option<WriteResult>,
    pub delete: Option<DeleteResult>,
    /// The binary head an `apply-incoming` resolution wrote. Bytes never ride
    /// in a result record, so this reports the write itself: `write` stays
    /// `None` for bytes, and a caller that cannot tell the two apart would
    /// read a byte-for-byte replacement as "nothing happened".
    pub binary_write: Option<BinaryResolveWrite>,
}

/// What a resolution wrote when the winning side was binary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryResolveWrite {
    pub path: String,
    pub binary_sha256: String,
    /// Names its materialization job through [`binary_write_job_id`].
    pub moment_id: String,
}

/// Why combined text cannot resolve a conflict whose live sides hold bytes.
/// Exported so the probe asserting it cannot drift from the message shipped.
pub const BINARY_COMBINED_TEXT_REFUSAL: &str =
    "a binary conflict cannot be resolved with combined text";

/// Exact live-head gate shared by local resolution and mirror apply.
pub fn live_state_matches_conflict_current(
    live: &ConflictFileState,
    recorded: &ConflictFileState,
) -> bool {
    if live.content_kind != recorded.content_kind {
        return false;
    }
    match live.content_kind {
        ConflictContentKind::Text => match (&live.snapshot, &recorded.snapshot) {
            // Absent-at-a-different-path is not the same state: a replicated
            // open records per-side paths, so the gate must not treat two
            // unrelated absences as a match.
            (None, None) => live.path == recorded.path,
            (Some(live_snapshot), Some(recorded_snapshot)) => {
                live.path == recorded.path
                    && live_snapshot.object_id == recorded_snapshot.object_id
                    && live_snapshot.latest_moment_id == recorded_snapshot.latest_moment_id
                    && live_snapshot.text == recorded_snapshot.text
            }
            _ => false,
        },
        ConflictContentKind::Binary => {
            // Path + bytes must always match.
            if live.path != recorded.path || live.binary_sha256 != recorded.binary_sha256 {
                return false;
            }
            match (
                &recorded.binary_object_id,
                &recorded.binary_latest_moment_id,
                recorded.binary_updated_at_ms,
            ) {
                // The recorded side carries head identity (the M2 no-clobber
                // path). As strict as text: require the same object + latest
                // moment, so a same-bytes-but-recreated binary head does not
                // match and cannot be clobbered by a mirrored resolve.
                (Some(_), Some(_), Some(_)) => {
                    live.binary_object_id == recorded.binary_object_id
                        && live.binary_latest_moment_id == recorded.binary_latest_moment_id
                        && live.binary_updated_at_ms == recorded.binary_updated_at_ms
                }
                // Legacy NULL-identity side (`ConflictFileState::binary()` or a
                // v9-era binary conflict row) has no identity to compare. Fall
                // back to the pre-M2 path+sha match (already satisfied above)
                // rather than mismatching Some(..) != None and deferring the
                // resolve forever as StaleHead.
                (None, None, None) => true,
                // Partially-populated identity can only come from corruption —
                // a real binary head carries object + latest moment + update
                // time together (`binary_head`), and a legacy side carries none.
                // Fail closed rather than match a recreated same-bytes head.
                _ => false,
            }
        }
    }
}

/// Insert a fully-formed conflict received locally or over replication. A row
/// with the same workspace/id is left untouched and reports `false`.
pub fn insert_text_conflict_if_absent(
    tx: &Transaction<'_>,
    conflict: &TextConflict,
) -> Result<bool, DomainError> {
    // The shared pre-persistence gate. Both conflict opens funnel here — the
    // local RPC through `conflict_open`, and a peer's through
    // `conflict_apply::apply_open` — so the bound has one home and neither
    // route can persist a conflict the listing could not then carry.
    //
    // Before the duplicate-id shortcut, for the same reason the side checks
    // below are: a refusal must not be skippable by reusing an existing id.
    let observed_bytes = non_withheld_encoded_bytes(conflict);
    if observed_bytes > CONFLICT_METADATA_BUDGET_BYTES {
        return Err(DomainError::ConflictMetadataTooLarge {
            constraint: CONFLICT_ROW_CONSTRAINT,
            limit_bytes: CONFLICT_METADATA_BUDGET_BYTES,
            observed_bytes,
        });
    }
    // Not also `MAX_IDENTIFIER_BYTES`. A conflict row's identifiers are
    // already bounded here, by a rule derived from what the listing can serve
    // rather than from what a caller mints: the budget above counts the
    // conflict id at both copies the page emits, so an id the page could not
    // carry twice is refused. Adding the write path's tighter bound on top
    // would refuse rows this one measured as serveable, and the identifier a
    // resolution actually spends is the request's, not the row's.
    //
    // Validate sides before the duplicate-id shortcut: an invalid or
    // unhydrated binary side must fail closed even when it reuses an existing
    // conflict id, or a replicated open would be acked without ever passing
    // this gate. Honest duplicates are valid, pass, and still no-op below.
    for side in [&conflict.base, &conflict.current, &conflict.incoming] {
        match side.content_kind {
            ConflictContentKind::Text => {
                if side.binary_sha256.is_some() {
                    return Err(DomainError::InvalidInput {
                        reason: "text conflict side cannot reference a binary blob",
                    });
                }
            }
            ConflictContentKind::Binary => {
                if side.snapshot.is_some() {
                    return Err(DomainError::InvalidInput {
                        reason: "binary conflict side cannot carry a text snapshot",
                    });
                }
                let sha256 = side
                    .binary_sha256
                    .as_deref()
                    .ok_or(DomainError::InvalidInput {
                        reason: "binary conflict side is missing its blob reference",
                    })?;
                if !has_binary_blob(tx, sha256)? {
                    return Err(DomainError::InvalidInput {
                        reason: "binary conflict side references a missing binary blob",
                    });
                }
            }
        }
    }
    let exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM conflicts WHERE workspace_id = ?1 AND conflict_id = ?2",
            params![conflict.workspace_id, conflict.conflict_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    if exists.is_some() {
        return Ok(false);
    }
    // Mirror TS `insertConflictFileState`: persist each existing text side's blob
    // so the row's blob FKs hold on a peer that has not yet materialized them.
    for side in [&conflict.base, &conflict.current, &conflict.incoming] {
        if let Some(snapshot) = &side.snapshot {
            text::insert(
                tx,
                &(snapshot.blob_sha256),
                snapshot.text.len() as i64,
                &(snapshot.text),
                true,
            )
            .map_err(DomainError::sql_persist)?;
        }
    }
    let base = side_bindings(&conflict.base);
    let current = side_bindings(&conflict.current);
    let incoming = side_bindings(&conflict.incoming);
    tx.execute(
        "INSERT INTO conflicts (
          workspace_id, conflict_id, path, target_version_id, source_version_id,
          created_at_ms, updated_at_ms, status, chosen_from, resolution,
          metadata_origin, metadata_summary, metadata_correlation_id,
          base_exists, base_path, base_object_id, base_content_kind, base_blob_sha256,
          base_updated_at_ms, base_latest_moment_id, base_metadata_origin,
          base_metadata_summary, base_metadata_correlation_id,
          current_exists, current_path, current_object_id, current_content_kind,
          current_blob_sha256, current_updated_at_ms, current_latest_moment_id,
          current_metadata_origin, current_metadata_summary, current_metadata_correlation_id,
          incoming_exists, incoming_path, incoming_object_id, incoming_content_kind,
          incoming_blob_sha256, incoming_updated_at_ms, incoming_latest_moment_id,
          incoming_metadata_origin, incoming_metadata_summary, incoming_metadata_correlation_id,
          base_binary_sha256, current_binary_sha256, incoming_binary_sha256
        ) VALUES (
          ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13,
          ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23,
          ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33,
          ?34, ?35, ?36, ?37, ?38, ?39, ?40, ?41, ?42, ?43,
          ?44, ?45, ?46)",
        params![
            conflict.workspace_id,
            conflict.conflict_id,
            conflict.path,
            conflict.target_version_id,
            conflict.source_version_id,
            conflict.created_at_ms,
            conflict.updated_at_ms,
            conflict.status.as_str(),
            conflict.chosen_from.as_str(),
            conflict.resolution.map(ConflictResolution::as_str),
            conflict.metadata.origin,
            conflict.metadata.summary,
            conflict.metadata.correlation_id,
            base.exists,
            base.path,
            base.object_id,
            base.content_kind,
            base.blob_sha256,
            base.updated_at_ms,
            base.latest_moment_id,
            base.metadata_origin,
            base.metadata_summary,
            base.metadata_correlation_id,
            current.exists,
            current.path,
            current.object_id,
            current.content_kind,
            current.blob_sha256,
            current.updated_at_ms,
            current.latest_moment_id,
            current.metadata_origin,
            current.metadata_summary,
            current.metadata_correlation_id,
            incoming.exists,
            incoming.path,
            incoming.object_id,
            incoming.content_kind,
            incoming.blob_sha256,
            incoming.updated_at_ms,
            incoming.latest_moment_id,
            incoming.metadata_origin,
            incoming.metadata_summary,
            incoming.metadata_correlation_id,
            base.binary_sha256,
            current.binary_sha256,
            incoming.binary_sha256,
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(true)
}

/// Update only the resolution columns. Mirror apply can reuse this without
/// duplicating local row-shape SQL.
pub fn update_text_conflict_row(
    tx: &Transaction<'_>,
    workspace_id: &str,
    conflict_id: &str,
    update: &ConflictRowUpdate,
) -> Result<bool, DomainError> {
    let changed = tx
        .execute(
            "UPDATE conflicts SET status = ?3, chosen_from = ?4, resolution = ?5, \
             updated_at_ms = ?6 WHERE workspace_id = ?1 AND conflict_id = ?2",
            params![
                workspace_id,
                conflict_id,
                update.status.as_str(),
                update.chosen_from.as_str(),
                update.resolution.map(ConflictResolution::as_str),
                update.updated_at_ms,
            ],
        )
        .map_err(DomainError::sql_persist)?;
    Ok(changed != 0)
}

impl VersionedTextStore<'_> {
    /// Return one bounded keyset page. The continuation id is resolved without
    /// the status filter so a conflict resolved between `status = open` page
    /// requests still advances from its original stable ordering key.
    pub fn list_text_conflicts_page(
        &self,
        workspace_id: &str,
        status: Option<&str>,
        after_conflict_id: Option<&str>,
    ) -> Result<Vec<TextConflict>, DomainError> {
        if !matches!(status, None | Some("open") | Some("resolved")) {
            return Err(DomainError::InvalidInput {
                reason: "conflict status is invalid",
            });
        }
        self.store.read_with(|conn| {
            list_conflicts(
                conn,
                workspace_id,
                status,
                after_conflict_id,
                Some(TEXT_CONFLICT_QUERY_LIMIT),
            )
        })
    }

    /// Resolve a conflict with caller-supplied same-transaction checks and
    /// side effects.
    pub fn resolve_text_conflict_with<T, B, A>(
        &mut self,
        input: &ResolveTextConflict,
        faults: &dyn FaultInjector,
        before: B,
        after: A,
    ) -> Result<ResolveTextConflictResult, DomainError>
    where
        B: FnOnce(
            &Transaction<'_>,
            &mut TextConflict,
            &ConflictFileState,
        ) -> Result<T, DomainError>,
        A: FnOnce(&Transaction<'_>, &ResolveTextConflictResult, T) -> Result<(), DomainError>,
    {
        // Non-empty only. What this request contributes to its own answer is
        // bounded by the reservation the caller passes in
        // `conflict_answer_budget_bytes`, measured against the frame that has
        // to carry the answer; the write and delete branches that actually
        // spend `object_id` and the moment ids run them through
        // `validate_write_input` / `validate_delete_input`, which is where the
        // engine-wide identifier bound lives.
        validate_path_like_id(&input.workspace_id, "workspace_id")?;
        validate_path_like_id(&input.conflict_id, "conflict_id")?;
        let (resolution_kind, merged_text) = match &input.resolution {
            ResolveConflictKind::KeepCurrent => ("keep-current", ""),
            ResolveConflictKind::ApplyIncoming => ("apply-incoming", ""),
            ResolveConflictKind::ApplyMerged { text } => ("apply-merged", text.as_str()),
        };
        let (summary_kind, summary) = hash_optional_text_fields(input.metadata_summary.as_deref());
        let (correlation_kind, correlation_id) =
            hash_optional_text_fields(input.metadata_correlation_id.as_deref());
        let (author_kind, author_json) = hash_author_fields(input.author_json.as_deref());
        let payload_hash = hash_fields(&[
            input.workspace_id.as_bytes(),
            input.conflict_id.as_bytes(),
            resolution_kind.as_bytes(),
            merged_text.as_bytes(),
            input.object_id.as_bytes(),
            input.write_moment_id.as_bytes(),
            input.delete_moment_id.as_bytes(),
            input.metadata_origin.as_bytes(),
            summary_kind,
            summary,
            correlation_kind,
            correlation_id,
            author_kind,
            author_json,
        ]);
        let outcome = self.store.write_with(faults, |tx| {
            if let Some(request_id) = &input.request_id
                && let Some(recorded) = lookup_request(tx, request_id)?
            {
                if recorded.payload_hash != payload_hash {
                    return Err(DomainError::IdempotencyKeyReuseMismatch);
                }
                let conflict =
                    load_text_conflict_in_tx(tx, &input.workspace_id, &input.conflict_id)?
                        .ok_or(DomainError::ConflictNotFound)?;
                return Ok(ResolveTextConflictResult {
                    conflict,
                    write: None,
                    delete: None,
                    binary_write: None,
                });
            }
            let mut conflict =
                load_text_conflict_in_tx(tx, &input.workspace_id, &input.conflict_id)?
                    .ok_or(DomainError::ConflictNotFound)?;
            if conflict.status != ConflictStatus::Open {
                return Err(DomainError::InvalidInput {
                    reason: "conflict is not open",
                });
            }
            require_unarchived_version(tx, &input.workspace_id, &conflict.target_version_id)?;
            if get_version(tx, &input.workspace_id, &conflict.source_version_id)?
                .is_some_and(|version| version.archived_at_ms.is_some())
            {
                return Err(DomainError::InvalidInput {
                    reason: "version-archived",
                });
            }
            // Before any write. The caller's answer carries this conflict, one
            // control frame has to hold that answer, and withholding removes
            // only bodies — so a conflict whose remaining strings cannot fit
            // beside the rest of the answer can only be refused here. Refusing
            // after the commit would report a mutation that happened as one
            // that did not, and sending an oversized answer would lose the
            // acknowledgement for it. Measured with the same
            // `non_withheld_encoded_bytes` the open path uses, which counts
            // the conflict id twice where this answer serves it once — an
            // over-count, the safe direction for a bound that refuses.
            let answer_bytes = non_withheld_encoded_bytes(&conflict);
            if answer_bytes > input.conflict_answer_budget_bytes {
                return Err(DomainError::ConflictResolveAnswerTooLarge {
                    limit_bytes: input.conflict_answer_budget_bytes,
                    observed_bytes: answer_bytes,
                });
            }
            // Only the two live sides decide what a resolution can do. The BASE
            // is history: bytes at the fork point neither block combining two
            // texts nor moving one, and treating them as if they did would
            // refuse work the review panel correctly offers.
            let live_sides_binary = [&conflict.current, &conflict.incoming]
                .iter()
                .any(|side| side.content_kind == ConflictContentKind::Binary);
            // Combined text has no meaning for bytes: a binary current would be
            // clobbered by text, and a binary incoming has no text to combine.
            // Refuse before measuring the live head, so the caller hears why
            // instead of a stale-target answer that would send it back to retry.
            if live_sides_binary
                && matches!(input.resolution, ResolveConflictKind::ApplyMerged { .. })
            {
                return Err(DomainError::InvalidInput {
                    reason: BINARY_COMBINED_TEXT_REFUSAL,
                });
            }
            // Binary-head-aware live read: a binary head that appeared at the
            // path after a (text) conflict was opened must fail the exact-head
            // gate (content-kind mismatch), not be invisibly treated as absent
            // and clobbered by the incoming text.
            let live = select_snapshot_by_path_in_tx(
                tx,
                &conflict.workspace_id,
                &conflict.target_version_id,
                &conflict.path,
            )?;
            if !live_state_matches_conflict_current(&live, &conflict.current) {
                return Err(DomainError::ConflictStaleTarget);
            }
            if matches!(input.resolution, ResolveConflictKind::ApplyIncoming)
                && let Some(object_id) = revived_incoming_object_id(&conflict)
                && !object_stored_as_file_in_tx(
                    tx,
                    &conflict.workspace_id,
                    &conflict.target_version_id,
                    object_id,
                )?
            {
                return Err(DomainError::SyncedDeletionRevivalRefused);
            }
            if !conflict.current.is_present()
                && matches!(input.resolution, ResolveConflictKind::ApplyMerged { .. })
                && let Some(text) = conflict
                    .incoming
                    .snapshot
                    .as_ref()
                    .or(conflict.base.snapshot.as_ref())
            {
                crate::synced_deletion::refuse_synced_deletion_revival(
                    tx,
                    &conflict.workspace_id,
                    &conflict.target_version_id,
                    &text.object_id,
                    Some(&conflict),
                )?;
            }
            let prepared = before(tx, &mut conflict, &live)?;

            let mut write = None;
            let mut deletion = None;
            let mut binary_write = None;
            let (choice, resolution) = match &input.resolution {
                ResolveConflictKind::KeepCurrent => {
                    if keep_current_needs_write_effect(&conflict)
                        && let Some(current) = &conflict.current.snapshot
                    {
                        let mut kept = write_input(
                            input,
                            &conflict.target_version_id,
                            &conflict.path,
                            &current.text,
                            &input.write_moment_id,
                        );
                        kept.object_id = current.object_id.clone();
                        validate_write_input(&kept)?;
                        let result = write_text_in_tx(tx, &kept)?;
                        enqueue_write(
                            tx,
                            &result,
                            conflict_state_preimage(&conflict.current),
                            "resolve",
                        )?;
                        write = Some(result);
                    }
                    (ConflictChoice::Current, ConflictResolution::KeptCurrent)
                }
                ResolveConflictKind::ApplyIncoming => {
                    if conflict.incoming.is_present() {
                        let destination = conflict.incoming.path.clone();
                        if destination != conflict.path {
                            // A divergent move only reaches here from a
                            // replicated open. Its source-side removal runs
                            // through the TEXT delete seam, so keep it closed
                            // when either live side holds bytes.
                            if live_sides_binary {
                                return Err(DomainError::InvalidInput {
                                    reason: "a binary conflict side cannot be applied to a \
                                             different path",
                                });
                            }
                            // Occupied-destination check must see a binary head
                            // too: writing the incoming text onto a path already
                            // held by a binary head would clobber it.
                            if select_snapshot_by_path_in_tx(
                                tx,
                                &conflict.workspace_id,
                                &conflict.target_version_id,
                                &destination,
                            )?
                            .is_present()
                            {
                                return Err(DomainError::TargetPathExists);
                            }
                            if conflict.current.snapshot.is_some() {
                                let delete_input = delete_input(
                                    input,
                                    &conflict.target_version_id,
                                    &conflict.path,
                                );
                                validate_delete_input(&delete_input)?;
                                let result = delete_text_in_tx(tx, &delete_input)?;
                                enqueue_delete(tx, &result, "resolve")?;
                                deletion = Some(result);
                            }
                        }
                        if let Some(binary_sha256) = conflict.incoming.binary_sha256.clone() {
                            let revived = revived_incoming_object_id(&conflict);
                            let binary_input = WriteBinaryFile {
                                workspace_id: conflict.workspace_id.clone(),
                                version_id: conflict.target_version_id.clone(),
                                object_id: revived.unwrap_or(&input.object_id).to_owned(),
                                path: destination.clone(),
                                binary_sha256: binary_sha256.clone(),
                                moment_id: input.write_moment_id.clone(),
                                metadata_origin: input.metadata_origin.clone(),
                                metadata_summary: input.metadata_summary.clone(),
                                metadata_correlation_id: input.metadata_correlation_id.clone(),
                                author_json: input.author_json.clone(),
                                materialize: Some(conflict_state_preimage(&conflict.current)),
                                now_ms: input.now_ms,
                            };
                            write_binary_file_with_reuse_in_tx(
                                tx,
                                &binary_input,
                                revived.is_some(),
                            )?;
                            binary_write = Some(BinaryResolveWrite {
                                path: destination,
                                binary_sha256,
                                moment_id: input.write_moment_id.clone(),
                            });
                        } else if let Some(incoming) = &conflict.incoming.snapshot {
                            let mut write_input = write_input(
                                input,
                                &conflict.target_version_id,
                                &destination,
                                &incoming.text,
                                &input.write_moment_id,
                            );
                            let revived = revived_incoming_object_id(&conflict);
                            if let Some(object_id) = revived {
                                object_id.clone_into(&mut write_input.object_id);
                            }
                            validate_write_input(&write_input)?;
                            let result = if revived.is_some() {
                                write_revived_text_in_tx(tx, &write_input)?
                            } else {
                                write_text_in_tx(tx, &write_input)?
                            };
                            let preimage = if destination == conflict.path {
                                conflict_state_preimage(&conflict.current)
                            } else {
                                Preimage::Absent
                            };
                            enqueue_write(tx, &result, preimage, "resolve")?;
                            write = Some(result);
                        }
                    } else if conflict.current.is_present() {
                        let delete_input =
                            delete_input(input, &conflict.target_version_id, &conflict.path);
                        validate_delete_input(&delete_input)?;
                        let result = delete_text_in_tx(tx, &delete_input)?;
                        // A binary head's removal carries its own preimage and
                        // job id; the text enqueue would hash an empty body.
                        if !enqueue_binary_delete(tx, &result)? {
                            enqueue_delete(tx, &result, "resolve")?;
                        }
                        deletion = Some(result);
                    }
                    (
                        ConflictChoice::Incoming,
                        ConflictResolution::AppliedIncoming,
                    )
                }
                ResolveConflictKind::ApplyMerged { text } => {
                    let write_input = write_input(
                        input,
                        &conflict.target_version_id,
                        &conflict.path,
                        text,
                        &input.write_moment_id,
                    );
                    validate_write_input(&write_input)?;
                    let result = write_text_in_tx(tx, &write_input)?;
                    let preimage = conflict
                        .current
                        .snapshot
                        .as_ref()
                        .map_or(Preimage::Absent, |snapshot| {
                            Preimage::Present(snapshot.blob_sha256.clone())
                        });
                    enqueue_write(tx, &result, preimage, "resolve")?;
                    write = Some(result);
                    (ConflictChoice::Merged, ConflictResolution::AppliedMerged)
                }
            };

            // What the target holds at the conflict's path now; `None` when
            // the resolution wrote elsewhere (a divergent move).
            let target_after = if let Some(written) = &binary_write {
                (written.path == conflict.path)
                    .then_some(Some(("binary", written.binary_sha256.as_str())))
            } else if let Some(written) = &write {
                (written.snapshot.path == conflict.path)
                    .then_some(Some(("text", written.snapshot.blob_sha256.as_str())))
            } else if deletion.is_some() {
                Some(None)
            } else if let Some(snapshot) = &conflict.current.snapshot {
                Some(Some(("text", snapshot.blob_sha256.as_str())))
            } else {
                Some(
                    conflict
                        .current
                        .binary_sha256
                        .as_deref()
                        .map(|sha| ("binary", sha)),
                )
            };
            crate::merge::record_resolved_merge_conflict(tx, &conflict, target_after)?;

            let update = ConflictRowUpdate {
                status: ConflictStatus::Resolved,
                chosen_from: choice,
                resolution: Some(resolution),
                updated_at_ms: input.now_ms,
            };
            if !update_text_conflict_row(tx, &input.workspace_id, &input.conflict_id, &update)? {
                return Err(DomainError::ConflictNotFound);
            }
            record_request(
                tx,
                input.request_id.as_deref(),
                &payload_hash,
                0,
                input.now_ms,
                "versioned",
            )?;
            conflict.status = update.status;
            conflict.chosen_from = update.chosen_from;
            conflict.resolution = update.resolution;
            conflict.updated_at_ms = update.updated_at_ms;
            let result = ResolveTextConflictResult {
                conflict,
                write,
                delete: deletion,
                binary_write,
            };
            after(tx, &result, prepared)?;
            Ok::<_, DomainError>(result)
        })?;
        committed(outcome)
    }
}

/// The object "apply incoming" writes under when this machine deleted its
/// side of a sync conflict: the other machine's own object, so both machines
/// close the conflict on one object. `None` means the request's new object.
#[doc(hidden)]
pub fn revived_incoming_object_id(conflict: &TextConflict) -> Option<&str> {
    if conflict.metadata.origin != "sync" || conflict.current.is_present() {
        return None;
    }
    conflict
        .incoming
        .snapshot
        .as_ref()
        .map(|incoming| incoming.object_id.as_str())
        .or(conflict.incoming.binary_object_id.as_deref())
}

pub(crate) type ConflictHeadIdentity<'a> = Option<(&'static str, &'a str, &'a str, &'a str)>;

#[allow(clippy::too_many_arguments)]
pub(crate) fn check_or_supersede_open_merge_conflict(
    tx: &Transaction<'_>,
    workspace_id: &str,
    target_version_id: &str,
    source_version_id: &str,
    path: &str,
    current_head: ConflictHeadIdentity<'_>,
    incoming_head: ConflictHeadIdentity<'_>,
    now_ms: i64,
) -> Result<Option<TextConflict>, DomainError> {
    let ids: Vec<String> = {
        let mut stmt = tx
            .prepare(
                "SELECT conflict_id FROM conflicts \
                 WHERE workspace_id = ?1 AND target_version_id = ?2 AND source_version_id = ?3 \
                   AND path = ?4 AND status = 'open' AND metadata_origin != 'sync' \
                 ORDER BY created_at_ms ASC, conflict_id ASC",
            )
            .map_err(DomainError::sql_corrupt)?;
        let rows = stmt
            .query_map(
                params![workspace_id, target_version_id, source_version_id, path],
                |row| row.get(0),
            )
            .map_err(DomainError::sql_corrupt)?;
        rows.collect::<Result<_, _>>()
            .map_err(DomainError::sql_corrupt)?
    };
    fn side_head(side: &ConflictFileState) -> ConflictHeadIdentity<'_> {
        if !side.is_present() {
            return None;
        }
        match side.content_kind {
            ConflictContentKind::Text => side.snapshot.as_ref().map(|s| {
                (
                    "text",
                    s.blob_sha256.as_str(),
                    s.object_id.as_str(),
                    s.latest_moment_id.as_str(),
                )
            }),
            ConflictContentKind::Binary => Some((
                "binary",
                side.binary_sha256.as_deref()?,
                side.binary_object_id.as_deref()?,
                side.binary_latest_moment_id.as_deref()?,
            )),
        }
    }
    let mut fresh = None;
    for conflict_id in ids {
        let Some(existing) = load_text_conflict_in_tx(tx, workspace_id, &conflict_id)? else {
            continue;
        };
        if fresh.is_none()
            && side_head(&existing.current) == current_head
            && side_head(&existing.incoming) == incoming_head
        {
            fresh = Some(existing);
            continue;
        }
        tx.execute(
            "UPDATE conflicts SET status = 'resolved', chosen_from = 'current', \
             resolution = 'kept-current', updated_at_ms = ?3 \
             WHERE workspace_id = ?1 AND conflict_id = ?2",
            params![workspace_id, conflict_id, now_ms],
        )
        .map_err(DomainError::sql_persist)?;
    }
    Ok(fresh)
}

/// Whether this machine ever stored `object_id` as a file in the version.
/// A parked editor change leaves only an object row.
fn object_stored_as_file_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<bool, DomainError> {
    tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM moments WHERE workspace_id=?1 AND version_id=?2
           AND object_id=?3 AND COALESCE(after_blob_sha256, after_binary_sha256) IS NOT NULL
           AND COALESCE(sync_record_only,0)=0)",
        params![workspace_id, version_id, object_id],
        |row| row.get(0),
    )
    .map_err(DomainError::sql_corrupt)
}

/// A kept text resolution needs a durable head that every peer can adopt.
#[doc(hidden)]
pub fn keep_current_needs_write_effect(conflict: &TextConflict) -> bool {
    conflict.current.snapshot.is_some()
}

#[doc(hidden)]
pub fn enqueue_write(
    tx: &Transaction<'_>,
    result: &WriteResult,
    preimage: Preimage,
    prefix: &str,
) -> Result<(), DomainError> {
    if !version_is_active(
        tx,
        &result.snapshot.workspace_id,
        &result.snapshot.version_id,
    )? {
        return Ok(());
    }
    enqueue_job(
        tx,
        &MaterializationJobSpec {
            job_id: format!("{prefix}-mat_{}", result.moment.moment_id),
            workspace_id: result.snapshot.workspace_id.clone(),
            target_path: result.snapshot.path.clone(),
            content_sha256: result.snapshot.blob_sha256.clone(),
            preimage,
            target_generation: result.moment.moment_order,
            now_ms: result.moment.recorded_at_ms,
        },
    )?;
    Ok(())
}

#[doc(hidden)]
pub fn enqueue_delete(
    tx: &Transaction<'_>,
    result: &DeleteResult,
    prefix: &str,
) -> Result<(), DomainError> {
    if !version_is_active(tx, &result.before.workspace_id, &result.before.version_id)? {
        return Ok(());
    }
    enqueue_delete_job(
        tx,
        &MaterializationJobSpec {
            job_id: format!("{prefix}-mat_{}", result.moment.moment_id),
            workspace_id: result.before.workspace_id.clone(),
            target_path: result.before.path.clone(),
            content_sha256: result.before.blob_sha256.clone(),
            preimage: Preimage::Present(result.before.blob_sha256.clone()),
            target_generation: result.moment.moment_order,
            now_ms: result.moment.recorded_at_ms,
        },
    )?;
    Ok(())
}

pub fn binary_rename_write_job_id(moment_id: &str) -> String {
    format!("binary-rename-0-write-mat_{moment_id}")
}

pub fn binary_rename_delete_job_id(moment_id: &str) -> String {
    format!("binary-rename-1-delete-mat_{moment_id}")
}

pub fn binary_delete_job_id(moment_id: &str) -> String {
    format!("binary-delete-mat_{moment_id}")
}

/// The job that writes a binary head to disk. Callers choose moment ids, so
/// the prefix keeps these jobs out of every internal job's namespace.
pub fn binary_write_job_id(moment_id: &str) -> String {
    format!("binary-mat_{moment_id}")
}

/// Enqueue the two durable disk operations for an active-version binary
/// rename. The lexical job-id order writes the destination before removing the
/// source during startup replay.
pub fn enqueue_binary_rename(
    tx: &Transaction<'_>,
    result: &RenameResult,
) -> Result<bool, DomainError> {
    if result.deduped || result.moment.after_content_kind != "binary" {
        return Ok(false);
    }
    if !version_is_active(tx, &result.after.workspace_id, &result.after.version_id)? {
        return Ok(false);
    }
    let sha = result
        .moment
        .after_binary_sha256
        .as_deref()
        .ok_or(DomainError::StateCorrupt {
            reason: "binary rename moment has no binary hash",
        })?;
    enqueue_job(
        tx,
        &MaterializationJobSpec {
            job_id: binary_rename_write_job_id(&result.moment.moment_id),
            workspace_id: result.after.workspace_id.clone(),
            target_path: result.after.path.clone(),
            content_sha256: sha.to_owned(),
            preimage: Preimage::Absent,
            target_generation: result.moment.moment_order,
            now_ms: result.moment.recorded_at_ms,
        },
    )?;
    enqueue_delete_job(
        tx,
        &MaterializationJobSpec {
            job_id: binary_rename_delete_job_id(&result.moment.moment_id),
            workspace_id: result.before.workspace_id.clone(),
            target_path: result.before.path.clone(),
            content_sha256: sha.to_owned(),
            preimage: Preimage::Present(sha.to_owned()),
            target_generation: result.moment.moment_order,
            now_ms: result.moment.recorded_at_ms,
        },
    )?;
    Ok(true)
}

/// Enqueue an active-version binary delete. Inactive versions are DB-only
/// because the working tree mirrors only the active head.
pub fn enqueue_binary_delete(
    tx: &Transaction<'_>,
    result: &DeleteResult,
) -> Result<bool, DomainError> {
    if result.deduped || result.moment.before_content_kind != "binary" {
        return Ok(false);
    }
    if !version_is_active(tx, &result.before.workspace_id, &result.before.version_id)? {
        return Ok(false);
    }
    let sha = result
        .moment
        .before_binary_sha256
        .as_deref()
        .ok_or(DomainError::StateCorrupt {
            reason: "binary delete moment has no binary hash",
        })?;
    enqueue_delete_job(
        tx,
        &MaterializationJobSpec {
            job_id: binary_delete_job_id(&result.moment.moment_id),
            workspace_id: result.before.workspace_id.clone(),
            target_path: result.before.path.clone(),
            content_sha256: sha.to_owned(),
            preimage: Preimage::Present(sha.to_owned()),
            target_generation: result.moment.moment_order,
            now_ms: result.moment.recorded_at_ms,
        },
    )?;
    Ok(true)
}

/// Apply a verified binary file state inside a caller-owned transaction.
///
/// Binary writes append the same durable head shape as text writes: one moment,
/// one current snapshot, and one materialization intent sharing its generation.
#[doc(hidden)]
pub fn write_binary_file_in_tx(
    tx: &Transaction<'_>,
    input: &WriteBinaryFile,
) -> Result<(), DomainError> {
    write_binary_file_with_reuse_in_tx(tx, input, false)
}

fn write_binary_file_with_reuse_in_tx(
    tx: &Transaction<'_>,
    input: &WriteBinaryFile,
    revived: bool,
) -> Result<(), DomainError> {
    validate_moment_metadata(
        input.metadata_origin.as_str(),
        input.metadata_summary.as_deref(),
        input.metadata_correlation_id.as_deref(),
        input.author_json.as_deref(),
    )?;
    validate_path(&input.path)?;
    let (classification, normalized_path) =
        dohc_engine_files::classify_engine_file_path_normalized(&input.path);
    if classification != dohc_engine_files::PathClassification::Tracked
        || normalized_path.as_deref() != Some(input.path.as_str())
    {
        return Err(DomainError::InvalidPath {
            reason: "binary file path is not a normalized tracked path",
        });
    }
    validate_identifier(&input.workspace_id, "workspace_id")?;
    validate_identifier(&input.version_id, "version_id")?;
    validate_identifier(&input.object_id, "object_id")?;
    validate_moment_id(&input.moment_id)?;
    if !has_binary_blob(tx, &input.binary_sha256)? {
        return Err(DomainError::InvalidInput {
            reason: "binary file write references a missing binary blob",
        });
    }
    let version_exists: Option<i64> = tx
        .query_row(
            "SELECT 1 FROM versions WHERE workspace_id = ?1 AND version_id = ?2",
            params![input.workspace_id, input.version_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    if version_exists.is_none() {
        return Err(DomainError::VersionNotFound);
    }
    // The moment id must be unique. Precheck and return a validation
    // error (`DuplicateMomentId`) rather than letting the `INSERT INTO moments`
    // hit the UNIQUE constraint and surface as `Storage(PersistFailed)`. On the
    // mirrored-resolve path a Storage error is treated as fatal by
    // `apply_within_savepoint` (retries forever), whereas a validation rejection
    // acks-and-defers — mirroring `write_text_in_tx`, which prechecks the same
    // way so a colliding id never poison-pills replication.
    if moment_exists(tx, &input.workspace_id, &input.moment_id)? {
        return Err(DomainError::DuplicateMomentId);
    }

    let existing_object: Option<String> = tx
        .query_row(
            "SELECT object_id FROM path_aliases \
             WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3",
            params![input.workspace_id, input.version_id, input.path],
            |row| row.get(0),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    let (object_id, before) = if let Some(existing) = existing_object {
        let before: Option<(String, Option<String>, Option<String>, String)> = tx
            .query_row(
                "SELECT COALESCE(content_kind, 'text'), blob_sha256, binary_sha256, \
                 latest_moment_id FROM snapshots \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                params![input.workspace_id, input.version_id, existing],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .map_err(DomainError::sql_corrupt)?;
        let before = before.ok_or(DomainError::StateCorrupt {
            reason: "path alias points at a missing snapshot",
        })?;
        match before.0.as_str() {
            "text" if before.1.is_some() => {}
            "binary" if before.2.is_some() => {}
            "text" => {
                return Err(DomainError::StateCorrupt {
                    reason: "text snapshot is missing its blob",
                });
            }
            "binary" => {
                return Err(DomainError::StateCorrupt {
                    reason: "binary snapshot is missing its blob",
                });
            }
            _ => {
                return Err(DomainError::StateCorrupt {
                    reason: "snapshot has an unknown content kind",
                });
            }
        }
        (existing, Some(before))
    } else {
        // Object identity is globally unique: `file_objects` declares
        // `UNIQUE (object_id)` (matching the canonical engine schema), so the
        // pre-check is deliberately not scoped to `workspace_id`. Scoping it
        // would let a cross-workspace collision slip past this clean fail-closed
        // domain error and fail with a raw SQLite UNIQUE violation instead.
        let object_exists: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM file_objects WHERE object_id = ?1",
                [&input.object_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(DomainError::sql_corrupt)?;
        let dormant_received = (revived
            || (input.metadata_origin == "sync"
                && crate::received_object_token(&input.object_id)))
            && tx.query_row("SELECT EXISTS(SELECT 1 FROM file_objects WHERE workspace_id=?1 AND object_id=?3) AND NOT EXISTS(SELECT 1 FROM path_aliases WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3) AND NOT EXISTS(SELECT 1 FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
                params![input.workspace_id, input.version_id, input.object_id], |row| row.get::<_, bool>(0)).map_err(DomainError::sql_corrupt)?;
        if object_exists.is_some() && !dormant_received {
            return Err(DomainError::InvalidInput {
                reason: "object_id is already bound to another object",
            });
        }
        tx.execute(
            "INSERT OR IGNORE INTO file_objects (workspace_id, object_id, created_at_ms) \
             VALUES (?1, ?2, ?3)",
            params![input.workspace_id, input.object_id, input.now_ms],
        )
        .map_err(DomainError::sql_persist)?;
        tx.execute(
            "INSERT INTO path_aliases (workspace_id, version_id, path, object_id) \
             VALUES (?1, ?2, ?3, ?4)",
            params![
                input.workspace_id,
                input.version_id,
                input.path,
                input.object_id
            ],
        )
        .map_err(DomainError::sql_persist)?;
        (input.object_id.clone(), None)
    };

    let moment_order = persist_binary_head_in_tx(
        tx,
        &PersistBinaryHead {
            workspace_id: &input.workspace_id,
            version_id: &input.version_id,
            object_id: &object_id,
            path: &input.path,
            binary_sha256: &input.binary_sha256,
            moment_id: &input.moment_id,
            metadata_origin: &input.metadata_origin,
            metadata_summary: input.metadata_summary.as_deref(),
            metadata_correlation_id: input.metadata_correlation_id.as_deref(),
            author_json: input.author_json.as_deref(),
            now_ms: input.now_ms,
        },
        before,
    )?;
    if let Some(preimage) = &input.materialize
        && version_is_active(tx, &input.workspace_id, &input.version_id)?
    {
        enqueue_job(
            tx,
            &MaterializationJobSpec {
                job_id: binary_write_job_id(&input.moment_id),
                workspace_id: input.workspace_id.clone(),
                target_path: input.path.clone(),
                content_sha256: input.binary_sha256.clone(),
                preimage: preimage.clone(),
                target_generation: moment_order,
                now_ms: input.now_ms,
            },
        )?;
    }

    Ok(())
}

/// The durable-head pair every verified binary write appends: one moment and
/// one current snapshot (upsert). Shared by
/// the mirrored-resolve writer ([`write_binary_file_in_tx`], which follows it
/// with a materialization job) and the capture-ingest path (which must not
/// materialize — its bytes came FROM disk). Returns the committed moment
/// order so callers can pin reserved-order invariants.
pub struct PersistBinaryHead<'a> {
    pub workspace_id: &'a str,
    pub version_id: &'a str,
    pub object_id: &'a str,
    pub path: &'a str,
    pub binary_sha256: &'a str,
    pub moment_id: &'a str,
    pub metadata_origin: &'a str,
    pub metadata_summary: Option<&'a str>,
    pub metadata_correlation_id: Option<&'a str>,
    pub author_json: Option<&'a str>,
    pub now_ms: i64,
}

#[doc(hidden)]
pub fn persist_binary_head_in_tx(
    tx: &Transaction<'_>,
    head: &PersistBinaryHead<'_>,
    before: Option<(String, Option<String>, Option<String>, String)>,
) -> Result<i64, DomainError> {
    let moment_order = next_moment_order(tx)?;
    let (
        before_present,
        before_content_kind,
        before_blob_sha256,
        before_binary_sha256,
        before_latest_moment_id,
    ) = match before {
        Some((content_kind, blob_sha256, binary_sha256, latest_moment_id)) => (
            2,
            content_kind,
            blob_sha256,
            binary_sha256,
            Some(latest_moment_id),
        ),
        None => (1, "text".to_owned(), None, None, None),
    };
    tx.execute(
        "INSERT INTO moments (
             workspace_id, moment_order, moment_id, version_id, object_id, path,
             recorded_at_ms, operation, after_blob_sha256, before_present,
             before_blob_sha256, before_latest_moment_id, metadata_origin,
             metadata_summary, metadata_correlation_id, author_json,
             sync_record_only, after_content_kind, after_binary_sha256,
             before_content_kind, before_binary_sha256,
             payload_before_path, payload_before_content_kind,
             payload_before_blob_sha256,
             payload_after_path, payload_after_content_kind,
             payload_after_blob_sha256
         ) VALUES (
             ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'write', NULL, ?8,
             ?9, ?10, ?11, ?12, ?13, ?14, NULL, 'binary', ?15, ?16, ?17,
             CASE WHEN ?8 = 2 THEN ?6 END, CASE WHEN ?8 = 2 THEN ?16 END,
             CASE ?16 WHEN 'binary' THEN ?17 ELSE ?9 END, ?6, 'binary', ?15
         )",
        params![
            head.workspace_id,
            moment_order,
            head.moment_id,
            head.version_id,
            head.object_id,
            head.path,
            head.now_ms,
            before_present,
            before_blob_sha256,
            before_latest_moment_id,
            head.metadata_origin,
            head.metadata_summary,
            head.metadata_correlation_id,
            head.author_json,
            head.binary_sha256,
            before_content_kind,
            before_binary_sha256,
        ],
    )
    .map_err(DomainError::sql_persist)?;
    tx.execute(
        "INSERT INTO snapshots (
             workspace_id, version_id, object_id, path, blob_sha256, updated_at_ms,
             latest_moment_id, metadata_origin, metadata_summary,
             metadata_correlation_id, content_kind, binary_sha256
         ) VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8, ?9, 'binary', ?10)
         ON CONFLICT(workspace_id, version_id, object_id) DO UPDATE SET
             path = excluded.path,
             blob_sha256 = NULL,
             updated_at_ms = excluded.updated_at_ms,
             latest_moment_id = excluded.latest_moment_id,
             metadata_origin = excluded.metadata_origin,
             metadata_summary = excluded.metadata_summary,
             metadata_correlation_id = excluded.metadata_correlation_id,
             content_kind = excluded.content_kind,
             binary_sha256 = excluded.binary_sha256",
        params![
            head.workspace_id,
            head.version_id,
            head.object_id,
            head.path,
            head.now_ms,
            head.moment_id,
            head.metadata_origin,
            head.metadata_summary,
            head.metadata_correlation_id,
            head.binary_sha256,
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(moment_order)
}

fn write_input(
    input: &ResolveTextConflict,
    version_id: &str,
    path: &str,
    text: &str,
    moment_id: &str,
) -> WriteText {
    WriteText {
        workspace_id: input.workspace_id.clone(),
        version_id: version_id.to_owned(),
        object_id: input.object_id.clone(),
        path: path.to_owned(),
        text: text.to_owned(),
        moment_id: moment_id.to_owned(),
        metadata_origin: input.metadata_origin.clone(),
        metadata_summary: input.metadata_summary.clone(),
        metadata_correlation_id: input.metadata_correlation_id.clone(),
        author_json: input.author_json.clone(),
        now_ms: input.now_ms,
        request_id: None,
    }
}

fn delete_input(input: &ResolveTextConflict, version_id: &str, path: &str) -> DeleteTextFile {
    DeleteTextFile {
        workspace_id: input.workspace_id.clone(),
        version_id: version_id.to_owned(),
        path: path.to_owned(),
        moment_id: input.delete_moment_id.clone(),
        request_id: None,
        metadata_origin: input.metadata_origin.clone(),
        metadata_summary: input.metadata_summary.clone(),
        metadata_correlation_id: input.metadata_correlation_id.clone(),
        author_json: input.author_json.clone(),
        now_ms: input.now_ms,
    }
}

fn validate_path_like_id(value: &str, reason: &'static str) -> Result<(), DomainError> {
    if value.is_empty() {
        Err(DomainError::InvalidInput { reason })
    } else {
        Ok(())
    }
}

fn committed<T>(outcome: TxnOutcome<T>) -> Result<T, DomainError> {
    match outcome {
        TxnOutcome::Committed(value) => Ok(value),
        TxnOutcome::Crashed { .. } => Err(DomainError::Storage(StorageError::persist_public(
            std::io::Error::other("conflict transaction crashed before acknowledgement"),
        ))),
    }
}

struct SideBindings<'a> {
    exists: i64,
    path: &'a str,
    object_id: Option<&'a str>,
    content_kind: &'static str,
    blob_sha256: Option<&'a str>,
    binary_sha256: Option<&'a str>,
    updated_at_ms: Option<i64>,
    latest_moment_id: Option<&'a str>,
    metadata_origin: Option<&'a str>,
    metadata_summary: Option<&'a str>,
    metadata_correlation_id: Option<&'a str>,
}

fn side_bindings(side: &ConflictFileState) -> SideBindings<'_> {
    SideBindings {
        exists: i64::from(side.snapshot.is_some() || side.binary_sha256.is_some()),
        path: &side.path,
        // Object id + latest moment carry head identity for both kinds: text
        // takes them from its snapshot, binary from its head-identity fields.
        object_id: side
            .snapshot
            .as_ref()
            .map(|snapshot| snapshot.object_id.as_str())
            .or(side.binary_object_id.as_deref()),
        content_kind: side.content_kind.as_str(),
        blob_sha256: side
            .snapshot
            .as_ref()
            .map(|snapshot| snapshot.blob_sha256.as_str()),
        binary_sha256: side.binary_sha256.as_deref(),
        updated_at_ms: side
            .snapshot
            .as_ref()
            .map(|snapshot| snapshot.updated_at_ms)
            .or(side.binary_updated_at_ms),
        latest_moment_id: side
            .snapshot
            .as_ref()
            .map(|snapshot| snapshot.latest_moment_id.as_str())
            .or(side.binary_latest_moment_id.as_deref()),
        metadata_origin: side
            .snapshot
            .as_ref()
            .map(|snapshot| snapshot.metadata_origin.as_str()),
        metadata_summary: side.metadata_summary.as_deref(),
        metadata_correlation_id: side.metadata_correlation_id.as_deref(),
    }
}

fn list_conflicts(
    conn: &Connection,
    workspace_id: &str,
    status: Option<&str>,
    after_conflict_id: Option<&str>,
    limit: Option<i64>,
) -> Result<Vec<TextConflict>, DomainError> {
    let snapshot = text::ReadSnapshot::new(conn).map_err(DomainError::sql_corrupt)?;

    let after = after_conflict_id
        .map(|conflict_id| {
            conn.query_row(
                "SELECT created_at_ms, conflict_id FROM conflicts \
                 WHERE workspace_id = ?1 AND conflict_id = ?2",
                params![workspace_id, conflict_id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(DomainError::sql_corrupt)?
            .ok_or(DomainError::InvalidInput {
                reason: "conflict cursor is invalid",
            })
        })
        .transpose()?;

    let mut sql = String::from(CONFLICT_SELECT);
    sql.push_str(" WHERE c.workspace_id = ?1");
    let mut values = vec![rusqlite::types::Value::Text(workspace_id.to_owned())];
    if let Some(status) = status {
        values.push(rusqlite::types::Value::Text(status.to_owned()));
        sql.push_str(&format!(" AND c.status = ?{}", values.len()));
    }
    if let Some((created_at_ms, conflict_id)) = after {
        values.push(rusqlite::types::Value::Integer(created_at_ms));
        let created_parameter = values.len();
        values.push(rusqlite::types::Value::Text(conflict_id));
        let id_parameter = values.len();
        sql.push_str(&format!(
            " AND (c.created_at_ms, c.conflict_id) > (?{created_parameter}, ?{id_parameter})"
        ));
    }
    sql.push_str(" ORDER BY c.created_at_ms, c.conflict_id");
    if let Some(limit) = limit {
        values.push(rusqlite::types::Value::Integer(limit));
        sql.push_str(&format!(" LIMIT ?{}", values.len()));
    }
    let mut stmt = conn.prepare(&sql).map_err(DomainError::sql_corrupt)?;
    let mut out = Vec::new();
    let rows = stmt
        .query_map(rusqlite::params_from_iter(values.iter()), map_conflict_row)
        .map_err(DomainError::sql_corrupt)?;
    for row in rows {
        out.push(row.map_err(DomainError::sql_corrupt)??);
    }
    snapshot.finish(hydrate_conflicts(conn, out), DomainError::sql_corrupt)
}

#[doc(hidden)]
pub fn load_text_conflict_in_tx(
    conn: &Connection,
    workspace_id: &str,
    conflict_id: &str,
) -> Result<Option<TextConflict>, DomainError> {
    let snapshot = text::ReadSnapshot::new(conn).map_err(DomainError::sql_corrupt)?;

    let sql = format!("{CONFLICT_SELECT} WHERE c.workspace_id = ?1 AND c.conflict_id = ?2");
    let row = conn
        .query_row(&sql, params![workspace_id, conflict_id], map_conflict_row)
        .optional()
        .map_err(DomainError::sql_corrupt)?
        .transpose()?;
    snapshot.finish(
        hydrate_conflicts(conn, row.into_iter().collect()).map(|rows| rows.into_iter().next()),
        DomainError::sql_corrupt,
    )
}

const CONFLICT_SELECT: &str = "SELECT c.*,
    base_blob.sha256 AS base_blob,
    current_blob.sha256 AS current_blob,
    incoming_blob.sha256 AS incoming_blob,
    base_binary.byte_length AS base_binary_byte_length,
    current_binary.byte_length AS current_binary_byte_length,
    incoming_binary.byte_length AS incoming_binary_byte_length
    FROM conflicts c
    LEFT JOIN blobs base_blob ON base_blob.sha256 = c.base_blob_sha256
    LEFT JOIN blobs current_blob ON current_blob.sha256 = c.current_blob_sha256
    LEFT JOIN blobs incoming_blob ON incoming_blob.sha256 = c.incoming_blob_sha256
    LEFT JOIN binary_blobs base_binary ON base_binary.sha256 = c.base_binary_sha256
    LEFT JOIN binary_blobs current_binary ON current_binary.sha256 = c.current_binary_sha256
    LEFT JOIN binary_blobs incoming_binary ON incoming_binary.sha256 = c.incoming_binary_sha256";

fn hydrate_conflicts(
    conn: &Connection,
    mut rows: Vec<TextConflict>,
) -> Result<Vec<TextConflict>, DomainError> {
    let mut bodies = text::read_batch(
        conn,
        rows.iter().flat_map(|row| {
            [&row.base, &row.current, &row.incoming]
                .into_iter()
                .filter_map(|side| {
                    side.snapshot
                        .as_ref()
                        .map(|snapshot| snapshot.blob_sha256.as_str())
                })
        }),
        None,
    )
    .map_err(DomainError::sql_corrupt)?;
    for row in &mut rows {
        for side in [&mut row.base, &mut row.current, &mut row.incoming] {
            if let Some(snapshot) = &mut side.snapshot {
                snapshot.text = text::take(&mut bodies, &snapshot.blob_sha256);
            }
        }
    }
    Ok(rows)
}

fn map_conflict_row(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<Result<TextConflict, DomainError>> {
    let workspace_id: String = row.get("workspace_id")?;
    let target_version_id: String = row.get("target_version_id")?;
    let source_version_id: String = row.get("source_version_id")?;
    Ok((|| {
        let resolution_raw: Option<String> =
            row.get("resolution").map_err(DomainError::sql_corrupt)?;
        Ok(TextConflict {
            conflict_id: row.get("conflict_id").map_err(DomainError::sql_corrupt)?,
            workspace_id: workspace_id.clone(),
            path: row.get("path").map_err(DomainError::sql_corrupt)?,
            target_version_id: target_version_id.clone(),
            source_version_id: source_version_id.clone(),
            created_at_ms: row_ms(row, "created_at_ms")?,
            updated_at_ms: row_ms(row, "updated_at_ms")?,
            status: ConflictStatus::parse(
                &row.get::<_, String>("status")
                    .map_err(DomainError::sql_corrupt)?,
            )?,
            chosen_from: ConflictChoice::parse(
                &row.get::<_, String>("chosen_from")
                    .map_err(DomainError::sql_corrupt)?,
            )?,
            resolution: resolution_raw
                .as_deref()
                .map(ConflictResolution::parse)
                .transpose()?,
            metadata: ConflictMetadata {
                origin: row
                    .get("metadata_origin")
                    .map_err(DomainError::sql_corrupt)?,
                summary: row
                    .get("metadata_summary")
                    .map_err(DomainError::sql_corrupt)?,
                correlation_id: row
                    .get("metadata_correlation_id")
                    .map_err(DomainError::sql_corrupt)?,
            },
            base: map_side(row, "base", &workspace_id, &source_version_id)?,
            current: map_side(row, "current", &workspace_id, &target_version_id)?,
            incoming: map_side(row, "incoming", &workspace_id, &source_version_id)?,
        })
    })())
}

fn map_side(
    row: &rusqlite::Row<'_>,
    prefix: &str,
    workspace_id: &str,
    version_id: &str,
) -> Result<ConflictFileState, DomainError> {
    let column = |suffix: &str| format!("{prefix}_{suffix}");
    let path: String = row
        .get(column("path").as_str())
        .map_err(DomainError::sql_corrupt)?;
    let exists: i64 = row
        .get(column("exists").as_str())
        .map_err(DomainError::sql_corrupt)?;
    let content_kind_raw: Option<String> = row
        .get(column("content_kind").as_str())
        .map_err(DomainError::sql_corrupt)?;
    let content_kind = ConflictContentKind::parse(content_kind_raw.as_deref().unwrap_or("text"))?;
    let text_blob_sha256: Option<String> = row
        .get(column("blob_sha256").as_str())
        .map_err(DomainError::sql_corrupt)?;
    let binary_sha256: Option<String> = row
        .get(column("binary_sha256").as_str())
        .map_err(DomainError::sql_corrupt)?;
    let snapshot = match content_kind {
        ConflictContentKind::Text if exists == 0 => {
            if binary_sha256.is_some() {
                return Err(DomainError::StateCorrupt {
                    reason: "text conflict side references a binary blob",
                });
            }
            if text_blob_sha256.is_some() {
                return Err(DomainError::StateCorrupt {
                    reason: "absent text conflict side references a blob",
                });
            }
            None
        }
        ConflictContentKind::Text => {
            if binary_sha256.is_some() {
                return Err(DomainError::StateCorrupt {
                    reason: "text conflict side references a binary blob",
                });
            }
            Some(TextSnapshot {
                workspace_id: workspace_id.to_owned(),
                version_id: version_id.to_owned(),
                object_id: row
                    .get(column("object_id").as_str())
                    .map_err(DomainError::sql_corrupt)?,
                path: path.clone(),
                text: {
                    row.get_ref(format!("{prefix}_blob").as_str())
                        .map_err(DomainError::sql_corrupt)?
                        .as_str()
                        .map_err(|error| DomainError::sql_corrupt(error.into()))?;
                    String::new()
                },
                blob_sha256: text_blob_sha256.ok_or(DomainError::StateCorrupt {
                    reason: "text conflict side is missing its blob reference",
                })?,
                updated_at_ms: row_ms(row, column("updated_at_ms").as_str())?,
                latest_moment_id: row
                    .get(column("latest_moment_id").as_str())
                    .map_err(DomainError::sql_corrupt)?,
                metadata_origin: row
                    .get(column("metadata_origin").as_str())
                    .map_err(DomainError::sql_corrupt)?,
                metadata_summary: row
                    .get(column("metadata_summary").as_str())
                    .map_err(DomainError::sql_corrupt)?,
                metadata_correlation_id: row
                    .get(column("metadata_correlation_id").as_str())
                    .map_err(DomainError::sql_corrupt)?,
            })
        }
        ConflictContentKind::Binary => {
            if text_blob_sha256.is_some() {
                return Err(DomainError::StateCorrupt {
                    reason: "binary conflict side references a text blob",
                });
            }
            if exists == 0 && binary_sha256.is_some() {
                return Err(DomainError::StateCorrupt {
                    reason: "absent binary conflict side references a blob",
                });
            }
            if exists != 0 && binary_sha256.is_none() {
                return Err(DomainError::StateCorrupt {
                    reason: "binary conflict side is missing its blob reference",
                });
            }
            None
        }
    };
    // Head identity for a binary side is carried in the shared object/latest
    // moment columns; a text side keeps it inside its `TextSnapshot`, so leave
    // these `None` there to avoid duplicating it.
    // Hydration is not validated while reconstructing a conflict: the byte-use
    // boundary owns the absent-versus-corrupt classification.
    let (binary_byte_length, binary_object_id, binary_latest_moment_id) = match content_kind {
        ConflictContentKind::Binary if exists == 0 => (None, None, None),
        ConflictContentKind::Binary => (
            row.get(format!("{prefix}_binary_byte_length").as_str())
                .map_err(DomainError::sql_corrupt)?,
            row.get(column("object_id").as_str())
                .map_err(DomainError::sql_corrupt)?,
            row.get(column("latest_moment_id").as_str())
                .map_err(DomainError::sql_corrupt)?,
        ),
        ConflictContentKind::Text => (None, None, None),
    };
    Ok(ConflictFileState {
        path,
        snapshot,
        binary_sha256,
        binary_byte_length,
        binary_object_id,
        binary_latest_moment_id,
        binary_updated_at_ms: (content_kind == ConflictContentKind::Binary && exists != 0)
            .then(|| row.get::<_, Option<i64>>(column("updated_at_ms").as_str()))
            .transpose()
            .map_err(DomainError::sql_corrupt)?
            .flatten(),
        content_kind,
        metadata_summary: row
            .get(column("metadata_summary").as_str())
            .map_err(DomainError::sql_corrupt)?,
        metadata_correlation_id: row
            .get(column("metadata_correlation_id").as_str())
            .map_err(DomainError::sql_corrupt)?,
    })
}

/// Hydrate replicated binary conflict bytes only when their claimed content
/// address matches. Conflict rows can then safely reference the verified blob.
pub fn hydrate_binary_conflict_blob(
    conn: &Connection,
    claimed_sha256: &str,
    bytes: &[u8],
) -> Result<String, DomainError> {
    put_binary_blob_verified(conn, claimed_sha256, bytes).map_err(DomainError::from)
}

fn row_ms(row: &rusqlite::Row<'_>, column: &str) -> Result<i64, DomainError> {
    row.get::<_, i64>(column).map_err(DomainError::sql_corrupt)
}

/// The disk preimage a resolution overwrites: whichever content address the
/// side already holds, whatever its kind.
pub fn conflict_state_preimage(state: &ConflictFileState) -> Preimage {
    match state.content_kind {
        ConflictContentKind::Text => state
            .snapshot
            .as_ref()
            .map_or(Preimage::Absent, |snapshot| {
                Preimage::Present(snapshot.blob_sha256.clone())
            }),
        ConflictContentKind::Binary => state
            .binary_sha256
            .as_ref()
            .map_or(Preimage::Absent, |sha256| Preimage::Present(sha256.clone())),
    }
}

#[doc(hidden)]
/// Read the live head at `path` as a content-aware [`ConflictFileState`] — a
/// text head, a binary head (with its object + latest-moment identity), or an
/// absent side. Unlike a text-only read that inner-`JOIN`s `blobs` (and is blind
/// to a binary head, whose `blob_sha256` is NULL), this is authoritative for
/// both kinds, so a stale-target / occupied-destination gate never misses a
/// binary head sitting at the path. Use this in every gate/comparison; a
/// text-only head read must never decide a clobber.
pub fn select_snapshot_by_path_in_tx(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<ConflictFileState, DomainError> {
    type HeadRow = (
        String,
        String,
        Option<String>,
        Option<String>,
        i64,
        String,
        String,
        Option<String>,
        Option<String>,
        String,
        Option<String>,
        Option<i64>,
        Option<i64>,
    );
    let row: Option<HeadRow> = conn
        .query_row(
            "SELECT s.object_id, s.path, b.sha256, s.blob_sha256, s.updated_at_ms, \
             s.latest_moment_id, s.metadata_origin, s.metadata_summary, \
              s.metadata_correlation_id, COALESCE(s.content_kind, 'text'), \
              bb.sha256, bb.byte_length, LENGTH(bb.bytes) FROM snapshots s \
             LEFT JOIN blobs b ON b.sha256 = s.blob_sha256 \
             LEFT JOIN binary_blobs bb ON bb.sha256 = s.binary_sha256 \
             WHERE s.workspace_id = ?1 AND s.version_id = ?2 AND s.path = ?3",
            params![workspace_id, version_id, path],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    text::optional_from_row(conn, row, 2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                    row.get(9)?,
                    row.get(10)?,
                    row.get(11)?,
                    row.get(12)?,
                ))
            },
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    let Some((
        object_id,
        snapshot_path,
        text,
        blob_sha256,
        updated_at_ms,
        latest_moment_id,
        metadata_origin,
        metadata_summary,
        metadata_correlation_id,
        content_kind,
        binary_sha256,
        binary_byte_length,
        binary_actual_length,
    )) = row
    else {
        return Ok(ConflictFileState::text(path.to_owned(), None));
    };
    match content_kind.as_str() {
        "text" => {
            let text = text.ok_or(DomainError::StateCorrupt {
                reason: "text snapshot is missing its blob",
            })?;
            let blob_sha256 = blob_sha256.ok_or(DomainError::StateCorrupt {
                reason: "text snapshot is missing its hash",
            })?;
            Ok(ConflictFileState::text(
                snapshot_path.clone(),
                Some(TextSnapshot {
                    workspace_id: workspace_id.to_owned(),
                    version_id: version_id.to_owned(),
                    object_id,
                    path: snapshot_path,
                    text,
                    blob_sha256,
                    updated_at_ms,
                    latest_moment_id,
                    metadata_origin,
                    metadata_summary,
                    metadata_correlation_id,
                }),
            ))
        }
        "binary" => {
            let binary_sha256 = binary_sha256.ok_or(DomainError::StateCorrupt {
                reason: "binary snapshot is missing its blob",
            })?;
            let binary_byte_length = binary_byte_length.ok_or(DomainError::StateCorrupt {
                reason: "binary snapshot is missing its byte length",
            })?;
            if binary_byte_length < 0 || binary_actual_length != Some(binary_byte_length) {
                return Err(DomainError::StateCorrupt {
                    reason: "binary snapshot has an invalid byte length",
                });
            }
            Ok(ConflictFileState::binary_head(
                snapshot_path,
                binary_sha256,
                binary_byte_length,
                object_id,
                latest_moment_id,
                updated_at_ms,
            ))
        }
        _ => Err(DomainError::StateCorrupt {
            reason: "snapshot has an unknown content kind",
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_engine_storage::{EngineStore, NoFaults, hex_sha256};
    use dohc_engine_testkit::ScratchDir;
    use std::cell::Cell;

    const WORKSPACE_ID: &str = "binary-conflict-tests";

    fn open_store() -> (ScratchDir, EngineStore) {
        let scratch = ScratchDir::new().expect("scratch directory");
        let path = dohc_engine_testkit::engine_db_path(&scratch).expect("database path");
        let mut store = EngineStore::open(&path, 1).expect("open engine store");
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO versioned_workspaces (workspace_id, main_version_id)
                     VALUES (?1, 'main')",
                    [WORKSPACE_ID],
                )
                .map_err(DomainError::sql_persist)?;
                Ok::<_, DomainError>(())
            })
            .expect("seed workspace");
        (scratch, store)
    }

    fn conflict(
        conflict_id: &str,
        base: ConflictFileState,
        current: ConflictFileState,
        incoming: ConflictFileState,
    ) -> TextConflict {
        TextConflict {
            conflict_id: conflict_id.to_owned(),
            workspace_id: WORKSPACE_ID.to_owned(),
            path: current.path.clone(),
            target_version_id: "main".to_owned(),
            source_version_id: "feature".to_owned(),
            created_at_ms: 10,
            updated_at_ms: 11,
            status: ConflictStatus::Open,
            chosen_from: ConflictChoice::Current,
            resolution: None,
            metadata: ConflictMetadata::origin("sync"),
            base,
            current,
            incoming,
        }
    }

    fn text_snapshot(path: &str, text: &str) -> TextSnapshot {
        TextSnapshot {
            workspace_id: WORKSPACE_ID.to_owned(),
            version_id: "main".to_owned(),
            object_id: "object-1".to_owned(),
            path: path.to_owned(),
            text: text.to_owned(),
            blob_sha256: hex_sha256(text.as_bytes()),
            updated_at_ms: 9,
            latest_moment_id: "moment-1".to_owned(),
            metadata_origin: "user".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
        }
    }

    fn seed_main_and_current(store: &mut EngineStore, path: &str) -> TextSnapshot {
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO versions \
                     (workspace_id,version_id,kind,name,created_at_ms) \
                     VALUES (?1,'main','main','Main',1)",
                    [WORKSPACE_ID],
                )
                .map_err(DomainError::sql_persist)?;
                Ok::<_, DomainError>(())
            })
            .expect("seed main version");
        VersionedTextStore::new(store)
            .write_text(
                &WriteText {
                    workspace_id: WORKSPACE_ID.to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "object-current".to_owned(),
                    path: path.to_owned(),
                    text: "current".to_owned(),
                    moment_id: "moment-current".to_owned(),
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("write current head")
            .snapshot
    }

    fn resolve_input(conflict_id: &str, resolution: ResolveConflictKind) -> ResolveTextConflict {
        ResolveTextConflict {
            workspace_id: WORKSPACE_ID.to_owned(),
            conflict_id: conflict_id.to_owned(),
            resolution,
            object_id: format!("object-result-{conflict_id}"),
            write_moment_id: format!("moment-write-{conflict_id}"),
            delete_moment_id: format!("moment-delete-{conflict_id}"),
            metadata_origin: "api".to_owned(),
            metadata_summary: Some("reviewed conflict".to_owned()),
            metadata_correlation_id: Some("correlation-resolve".to_owned()),
            author_json: None,
            now_ms: 20,
            request_id: None,
            conflict_answer_budget_bytes: usize::MAX,
        }
    }

    #[test]
    fn binary_conflict_sides_round_trip() {
        let (_scratch, mut store) = open_store();
        let base_bytes = b"binary base";
        let current_bytes = b"binary current";
        let incoming_bytes = b"binary incoming";
        let base_sha = hex_sha256(base_bytes);
        let current_sha = hex_sha256(current_bytes);
        let incoming_sha = hex_sha256(incoming_bytes);
        let mut expected = conflict(
            "both-binary",
            ConflictFileState::binary("asset.bin", base_sha.clone()),
            ConflictFileState::binary("asset.bin", current_sha.clone()),
            ConflictFileState::binary("asset.bin", incoming_sha.clone()),
        );
        expected.base.binary_byte_length = Some(base_bytes.len() as i64);
        expected.current.binary_byte_length = Some(current_bytes.len() as i64);
        expected.incoming.binary_byte_length = Some(incoming_bytes.len() as i64);

        let outcome = store
            .write_with(&NoFaults, |tx| {
                hydrate_binary_conflict_blob(tx, &base_sha, base_bytes)?;
                hydrate_binary_conflict_blob(tx, &current_sha, current_bytes)?;
                hydrate_binary_conflict_blob(tx, &incoming_sha, incoming_bytes)?;
                insert_text_conflict_if_absent(tx, &expected)
            })
            .expect("insert binary conflict");
        assert_eq!(outcome, TxnOutcome::Committed(true));

        let loaded = store
            .read_with(|conn| load_text_conflict_in_tx(conn, WORKSPACE_ID, "both-binary"))
            .expect("load binary conflict")
            .expect("binary conflict row");
        assert_eq!(loaded, expected);

        let persisted: (String, String, String, String, String, String) = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT base_content_kind, base_binary_sha256,
                            current_content_kind, current_binary_sha256,
                            incoming_content_kind, incoming_binary_sha256
                     FROM conflicts WHERE workspace_id = ?1 AND conflict_id = 'both-binary'",
                    [WORKSPACE_ID],
                    |row| {
                        Ok((
                            row.get(0)?,
                            row.get(1)?,
                            row.get(2)?,
                            row.get(3)?,
                            row.get(4)?,
                            row.get(5)?,
                        ))
                    },
                )
            })
            .expect("read persisted binary bindings");
        assert_eq!(
            persisted,
            (
                "binary".to_owned(),
                base_sha,
                "binary".to_owned(),
                current_sha,
                "binary".to_owned(),
                incoming_sha,
            )
        );
    }

    #[test]
    fn mixed_text_and_binary_conflict_sides_round_trip() {
        let (_scratch, mut store) = open_store();
        let incoming_bytes = b"incoming binary";
        let incoming_sha = hex_sha256(incoming_bytes);
        let mut expected = conflict(
            "mixed",
            ConflictFileState::text("mixed.dat", None),
            ConflictFileState::text(
                "mixed.dat",
                Some(text_snapshot("mixed.dat", "current text")),
            ),
            ConflictFileState::binary("mixed.dat", incoming_sha.clone()),
        );
        expected.incoming.binary_byte_length = Some(incoming_bytes.len() as i64);

        let outcome = store
            .write_with(&NoFaults, |tx| {
                hydrate_binary_conflict_blob(tx, &incoming_sha, incoming_bytes)?;
                insert_text_conflict_if_absent(tx, &expected)
            })
            .expect("insert mixed conflict");
        assert_eq!(outcome, TxnOutcome::Committed(true));

        let loaded = store
            .read_with(|conn| load_text_conflict_in_tx(conn, WORKSPACE_ID, "mixed"))
            .expect("load mixed conflict")
            .expect("mixed conflict row");
        assert_eq!(loaded, expected);
        assert!(loaded.current.binary_sha256.is_none());
        assert!(loaded.incoming.snapshot.is_none());
    }

    #[test]
    fn missing_binary_blob_is_rejected_before_conflict_insert() {
        let (_scratch, mut store) = open_store();
        let missing_sha = hex_sha256(b"not hydrated");
        let expected = conflict(
            "missing-binary",
            ConflictFileState::text("missing.bin", None),
            ConflictFileState::text("missing.bin", None),
            ConflictFileState::binary("missing.bin", missing_sha),
        );

        let error = store
            .write_with(&NoFaults, |tx| {
                insert_text_conflict_if_absent(tx, &expected)
            })
            .expect_err("missing binary blob must fail closed");
        assert_eq!(error.code(), "invalid-input");

        let count: i64 = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM conflicts WHERE workspace_id = ?1",
                    [WORKSPACE_ID],
                    |row| row.get(0),
                )
            })
            .expect("conflict count");
        assert_eq!(count, 0);
    }

    /// Object identity is globally unique (`file_objects` declares
    /// `UNIQUE (object_id)`, matching the canonical engine schema), so a binary
    /// write reusing an object id already bound in another workspace must fail
    /// closed with the clean `object_id is already bound` domain error — not a
    /// raw SQLite UNIQUE violation. This documents why the CodeRabbit "scope the
    /// check to the workspace" suggestion was declined: scoping the pre-check
    /// would bypass this clean error, and a truly workspace-scoped identity
    /// would need a migration to drop the `UNIQUE (object_id)` constraint.
    #[test]
    fn binary_write_rejects_cross_workspace_object_id_reuse_fail_closed() {
        let (_scratch, mut store) = open_store();
        let bytes = b"\x00shared object bytes\xff";
        let sha = hex_sha256(bytes);
        let other_ws = "other-workspace";
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO versioned_workspaces (workspace_id, main_version_id) \
                     VALUES (?1, 'main')",
                    [other_ws],
                )
                .map_err(DomainError::sql_persist)?;
                for ws in [WORKSPACE_ID, other_ws] {
                    tx.execute(
                        "INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms) \
                         VALUES (?1, 'main', 'main', 'main', 1)",
                        [ws],
                    )
                    .map_err(DomainError::sql_persist)?;
                }
                dohc_engine_storage::put_binary_blob(tx, bytes).map_err(DomainError::from)?;
                write_binary_file_in_tx(
                    tx,
                    &WriteBinaryFile {
                        workspace_id: WORKSPACE_ID.to_owned(),
                        version_id: "main".to_owned(),
                        object_id: "shared-object".to_owned(),
                        path: "doc.md".to_owned(),
                        binary_sha256: sha.clone(),
                        moment_id: "job-a".to_owned(),
                        metadata_origin: "sync".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        materialize: Some(Preimage::Absent),
                        now_ms: 10,
                    },
                )?;
                Ok::<_, DomainError>(())
            })
            .expect("first workspace binds the object id");

        let error = store
            .write_with(&NoFaults, |tx| {
                write_binary_file_in_tx(
                    tx,
                    &WriteBinaryFile {
                        workspace_id: other_ws.to_owned(),
                        version_id: "main".to_owned(),
                        object_id: "shared-object".to_owned(),
                        path: "doc.md".to_owned(),
                        binary_sha256: sha.clone(),
                        moment_id: "job-b".to_owned(),
                        metadata_origin: "sync".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        materialize: Some(Preimage::Absent),
                        now_ms: 11,
                    },
                )
            })
            .expect_err("a globally-bound object id must fail closed");
        assert_eq!(
            error.code(),
            "invalid-input",
            "cross-workspace reuse must be the clean domain error, got {error:?}"
        );
    }

    #[test]
    fn binary_write_records_binary_head_and_consumes_moment_generation() {
        let (_scratch, mut store) = open_store();
        let bytes = b"\x00binary head\xff";
        let sha = hex_sha256(bytes);
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms) \
                     VALUES (?1, 'main', 'main', 'main', 1)",
                    [WORKSPACE_ID],
                )
                .map_err(DomainError::sql_persist)?;
                dohc_engine_storage::put_binary_blob(tx, bytes).map_err(DomainError::from)?;
                write_binary_file_in_tx(
                    tx,
                    &WriteBinaryFile {
                        workspace_id: WORKSPACE_ID.to_owned(),
                        version_id: "main".to_owned(),
                        object_id: "binary-object".to_owned(),
                        path: "image.bin".to_owned(),
                        binary_sha256: sha.clone(),
                        moment_id: "binary-moment".to_owned(),
                        metadata_origin: "sync".to_owned(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        materialize: Some(Preimage::Absent),
                        now_ms: 10,
                    },
                )
            })
            .expect("write binary head");

        let (moment_order, moment_kind, moment_text_sha, moment_binary_sha): (
            i64,
            String,
            Option<String>,
            Option<String>,
        ) = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT moment_order, after_content_kind, after_blob_sha256, \
                     after_binary_sha256 FROM moments WHERE moment_id = 'binary-moment'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
            })
            .expect("binary moment");
        assert_eq!(moment_kind, "binary");
        assert_eq!(moment_text_sha, None);
        assert_eq!(moment_binary_sha.as_deref(), Some(sha.as_str()));

        let (snapshot_kind, snapshot_text_sha, snapshot_binary_sha): (
            String,
            Option<String>,
            Option<String>,
        ) = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT content_kind, blob_sha256, binary_sha256 FROM snapshots \
                     WHERE workspace_id = ?1 AND version_id = 'main' AND path = 'image.bin'",
                    [WORKSPACE_ID],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
            })
            .expect("binary snapshot");
        assert_eq!(snapshot_kind, "binary");
        assert_eq!(snapshot_text_sha, None);
        assert_eq!(snapshot_binary_sha.as_deref(), Some(sha.as_str()));

        let text = VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: WORKSPACE_ID.to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "text-object".to_owned(),
                    path: "note.md".to_owned(),
                    text: "after binary".to_owned(),
                    moment_id: "text-moment".to_owned(),
                    metadata_origin: "user".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 11,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("write next text moment");
        assert_eq!(text.moment.moment_order, moment_order + 1);
    }

    #[test]
    fn resolved_conflict_replays_exact_request_but_refuses_a_new_request() {
        let (_scratch, mut store) = open_store();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO versions \
                     (workspace_id,version_id,kind,name,created_at_ms) \
                     VALUES (?1,'main','main','Main',1)",
                    [WORKSPACE_ID],
                )
                .map_err(DomainError::sql_persist)?;
                Ok::<_, DomainError>(())
            })
            .expect("seed main version");
        let current = VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: WORKSPACE_ID.to_owned(),
                    version_id: "main".to_owned(),
                    object_id: "object-current".to_owned(),
                    path: "doc.md".to_owned(),
                    text: "current".to_owned(),
                    moment_id: "moment-current".to_owned(),
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 10,
                    request_id: None,
                },
                &NoFaults,
            )
            .expect("write current head")
            .snapshot;
        let open = conflict(
            "conflict-replay-gate",
            ConflictFileState::text("doc.md", None),
            ConflictFileState::text("doc.md", Some(current)),
            ConflictFileState::text("doc.md", None),
        );
        store
            .write_with(&NoFaults, |tx| insert_text_conflict_if_absent(tx, &open))
            .expect("insert open conflict");

        let callback_count = Cell::new(0);
        let mut input = ResolveTextConflict {
            workspace_id: WORKSPACE_ID.to_owned(),
            conflict_id: open.conflict_id.clone(),
            resolution: ResolveConflictKind::KeepCurrent,
            object_id: "object-unused".to_owned(),
            write_moment_id: "moment-write-unused".to_owned(),
            delete_moment_id: "moment-delete-unused".to_owned(),
            metadata_origin: "api".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 20,
            request_id: Some("request-first".to_owned()),
            conflict_answer_budget_bytes: usize::MAX,
        };
        VersionedTextStore::new(&mut store)
            .resolve_text_conflict_with(
                &input,
                &NoFaults,
                |_, _, _| Ok(()),
                |_, _, ()| {
                    callback_count.set(callback_count.get() + 1);
                    Ok(())
                },
            )
            .expect("resolve the open conflict");
        assert_eq!(callback_count.get(), 1);
        let fingerprint = |store: &EngineStore| {
            store
                .read_with(|conn| {
                    Ok::<_, rusqlite::Error>((
                        conn.query_row(
                            "SELECT status,chosen_from,resolution,updated_at_ms FROM conflicts \
                             WHERE workspace_id=?1 AND conflict_id='conflict-replay-gate'",
                            [WORKSPACE_ID],
                            |row| {
                                Ok((
                                    row.get::<_, String>(0)?,
                                    row.get::<_, String>(1)?,
                                    row.get::<_, String>(2)?,
                                    row.get::<_, i64>(3)?,
                                ))
                            },
                        )?,
                        conn.query_row("SELECT COUNT(*) FROM engine_requests", [], |row| {
                            row.get::<_, i64>(0)
                        })?,
                        conn.query_row("SELECT COUNT(*) FROM moments", [], |row| {
                            row.get::<_, i64>(0)
                        })?,
                    ))
                })
                .expect("resolution fingerprint")
        };
        let after_commit = fingerprint(&store);

        let replay = VersionedTextStore::new(&mut store)
            .resolve_text_conflict_with(
                &input,
                &NoFaults,
                |_, _, _| Ok(()),
                |_, _, ()| {
                    callback_count.set(callback_count.get() + 1);
                    Ok(())
                },
            )
            .expect("replay exact request");
        assert_eq!(replay.conflict.status, ConflictStatus::Resolved);
        assert_eq!(
            callback_count.get(),
            1,
            "an exact replay skips the callback"
        );
        assert_eq!(fingerprint(&store), after_commit);

        let mut later_clock = input.clone();
        later_clock.now_ms = 999;
        VersionedTextStore::new(&mut store)
            .resolve_text_conflict_with(
                &later_clock,
                &NoFaults,
                |_, _, _| Ok(()),
                |_, _, ()| {
                    callback_count.set(callback_count.get() + 1);
                    Ok(())
                },
            )
            .expect("transport time is not part of request identity");
        assert_eq!(callback_count.get(), 1);
        assert_eq!(fingerprint(&store), after_commit);

        let changed_requests = [
            {
                let mut changed = input.clone();
                changed.object_id = "different-object".to_owned();
                changed
            },
            {
                let mut changed = input.clone();
                changed.metadata_origin = "restore".to_owned();
                changed
            },
            {
                let mut changed = input.clone();
                changed.metadata_summary = Some("different summary".to_owned());
                changed
            },
            {
                let mut changed = input.clone();
                changed.metadata_correlation_id = Some("different-correlation".to_owned());
                changed
            },
            {
                let mut changed = input.clone();
                changed.author_json = Some(
                    r#"[{"kind":"agent","agentId":"agent-1","onBehalfOf":"user-1"}]"#.to_owned(),
                );
                changed
            },
        ];
        for changed in changed_requests {
            let error = VersionedTextStore::new(&mut store)
                .resolve_text_conflict_with(
                    &changed,
                    &NoFaults,
                    |_, _, _| Ok(()),
                    |_, _, ()| {
                        callback_count.set(callback_count.get() + 1);
                        Ok(())
                    },
                )
                .expect_err("request identity must bind every mutation and provenance field");
            assert!(matches!(error, DomainError::IdempotencyKeyReuseMismatch));
            assert_eq!(callback_count.get(), 1);
            assert_eq!(fingerprint(&store), after_commit);
        }

        input.request_id = Some("request-second".to_owned());
        input.now_ms = 21;
        let error = VersionedTextStore::new(&mut store)
            .resolve_text_conflict_with(
                &input,
                &NoFaults,
                |_, _, _| Ok(()),
                |_, _, ()| {
                    callback_count.set(callback_count.get() + 1);
                    Ok(())
                },
            )
            .expect_err("a new request cannot resolve a closed conflict again");
        assert!(matches!(
            error,
            DomainError::InvalidInput {
                reason: "conflict is not open"
            }
        ));
        assert_eq!(callback_count.get(), 1);
        assert_eq!(fingerprint(&store), after_commit);
    }

    #[test]
    fn compound_after_hook_failure_rolls_back_the_resolution() {
        let (_scratch, mut store) = open_store();
        let current = seed_main_and_current(&mut store, "doc.md");
        let open = conflict(
            "after-hook-rollback",
            ConflictFileState::text("doc.md", None),
            ConflictFileState::text("doc.md", Some(current)),
            ConflictFileState::text("doc.md", Some(text_snapshot("doc.md", "incoming"))),
        );
        store
            .write_with(&NoFaults, |tx| insert_text_conflict_if_absent(tx, &open))
            .expect("insert conflict");
        let fingerprint = |store: &EngineStore| {
            store
                .read_with(|conn| {
                    Ok::<_, rusqlite::Error>((
                        conn.query_row(
                            "SELECT status,chosen_from,resolution,updated_at_ms FROM conflicts \
                             WHERE workspace_id=?1 AND conflict_id='after-hook-rollback'",
                            [WORKSPACE_ID],
                            |row| {
                                Ok((
                                    row.get::<_, String>(0)?,
                                    row.get::<_, String>(1)?,
                                    row.get::<_, Option<String>>(2)?,
                                    row.get::<_, i64>(3)?,
                                ))
                            },
                        )?,
                        conn.query_row(
                            "SELECT COUNT(*) FROM moments WHERE workspace_id=?1",
                            [WORKSPACE_ID],
                            |row| row.get::<_, i64>(0),
                        )?,
                        conn.query_row(
                            "SELECT path,blob_sha256,latest_moment_id,updated_at_ms FROM snapshots \
                             WHERE workspace_id=?1 AND version_id='main' AND object_id='object-current'",
                            [WORKSPACE_ID],
                            |row| {
                                Ok((
                                    row.get::<_, String>(0)?,
                                    row.get::<_, String>(1)?,
                                    row.get::<_, String>(2)?,
                                    row.get::<_, i64>(3)?,
                                ))
                            },
                        )?,
                        conn.query_row("SELECT COUNT(*) FROM engine_requests", [], |row| {
                            row.get::<_, i64>(0)
                        })?,
                    ))
                })
                .expect("resolution fingerprint")
        };
        let before = fingerprint(&store);
        let error = VersionedTextStore::new(&mut store)
            .resolve_text_conflict_with(
                &resolve_input("after-hook-rollback", ResolveConflictKind::ApplyIncoming),
                &NoFaults,
                |_, _, _| Ok(()),
                |_, _, ()| {
                    Err(DomainError::InvalidInput {
                        reason: "injected compound after-hook failure",
                    })
                },
            )
            .expect_err("the after hook must abort the compound transaction");
        assert!(matches!(
            error,
            DomainError::InvalidInput {
                reason: "injected compound after-hook failure"
            }
        ));
        assert_eq!(fingerprint(&store), before);
    }
}
