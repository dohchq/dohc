//! Domain records and operation inputs for the versioning slice.
//!
//! Identity discipline: a [`VersionRecord`] is a named line of history; a
//! [`SnapshotView`]/[`TextSnapshot`]/[`MomentRecord`] carries a stable
//! `object_id` that is the
//! durable identity, and a `path` that is only an alias onto it. Ids that
//! carry identity (`version_id`, `object_id`, `moment_id`) are
//! caller-supplied so operation traces are deterministic.

use crate::error::DomainError;

/// Whether a version is the workspace's bootstrap `main` line or a named fork.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VersionKind {
    Main,
    Named,
}

impl VersionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            VersionKind::Main => "main",
            VersionKind::Named => "named",
        }
    }

    pub fn from_db(value: &str) -> Result<Self, DomainError> {
        match value {
            "main" => Ok(VersionKind::Main),
            "named" => Ok(VersionKind::Named),
            _ => Err(DomainError::StateCorrupt {
                reason: "unknown version kind",
            }),
        }
    }
}

/// The kind of mutation a moment records.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MomentOp {
    Write,
    Delete,
    Rename,
}

impl MomentOp {
    pub const fn as_str(self) -> &'static str {
        match self {
            MomentOp::Write => "write",
            MomentOp::Delete => "delete",
            MomentOp::Rename => "rename",
        }
    }

    pub(crate) fn from_db(value: &str) -> Result<Self, DomainError> {
        match value {
            "write" => Ok(MomentOp::Write),
            "delete" => Ok(MomentOp::Delete),
            "rename" => Ok(MomentOp::Rename),
            _ => Err(DomainError::StateCorrupt {
                reason: "unknown moment operation",
            }),
        }
    }
}

/// A version row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VersionRecord {
    pub workspace_id: String,
    pub version_id: String,
    pub kind: VersionKind,
    pub name: String,
    pub created_at_ms: i64,
    pub fork_version_id: Option<String>,
    pub fork_moment_id: Option<String>,
    pub archived_at_ms: Option<i64>,
}

/// The materialized current state of a text object within a version.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct TextSnapshot {
    pub workspace_id: String,
    pub version_id: String,
    pub object_id: String,
    pub path: String,
    pub text: String,
    pub blob_sha256: String,
    pub updated_at_ms: i64,
    pub latest_moment_id: String,
    pub metadata_origin: String,
    #[serde(default)]
    pub metadata_summary: Option<String>,
    #[serde(default)]
    pub metadata_correlation_id: Option<String>,
}

/// The content exposed by a snapshot display view.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SnapshotContent {
    Text { text: String },
    Binary { sha256: String },
}

/// One snapshot's METADATA — everything a listing needs, with no body
/// hydration (text is sized in SQL, never copied out).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotMetadata {
    pub object_id: String,
    pub path: String,
    /// Digest of the current content, regardless of text/binary kind.
    pub sha256: String,
    /// Byte length of the current content, regardless of text/binary kind.
    pub byte_length: i64,
    pub updated_at_ms: i64,
    pub latest_moment_id: String,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
    /// "text" | "binary" (the stored discriminant).
    pub content_kind: String,
    pub binary_sha256: Option<String>,
    /// Does a `ydoc_docs` marker exist for this object — i.e. is this path
    /// owned by the Y.Doc editor? MARKER-EXISTS, deliberately not
    /// durable-state: a default local close prunes updates and snapshots but
    /// keeps the marker, and such a file is still Y.Doc-owned.
    ///
    /// Callers use this to avoid mistaking the engine's own artifacts for
    /// content it cannot own. A settled Y.Doc is bounded by nothing, so it
    /// can exceed limits that ordinary captured text is held to.
    pub has_ydoc_marker: bool,
}

/// The materialized current state of an object within a version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotView {
    pub workspace_id: String,
    pub version_id: String,
    pub object_id: String,
    pub path: String,
    pub content: SnapshotContent,
    pub updated_at_ms: i64,
    pub latest_moment_id: String,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
}

/// The durable snapshot head for either text or binary content.
///
/// `TextSnapshot` remains the compatibility view exposed by the text APIs;
/// storage and conflict paths use this record so a binary head is never
/// mistaken for an absent text snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SnapshotRecord {
    pub workspace_id: String,
    pub version_id: String,
    pub object_id: String,
    pub path: String,
    pub text: String,
    pub blob_sha256: Option<String>,
    pub content_kind: String,
    pub binary_sha256: Option<String>,
    pub updated_at_ms: i64,
    pub latest_moment_id: String,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
}

/// The binary head at a path: identity plus the blob bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryHead {
    pub object_id: String,
    pub sha256: String,
    pub bytes: Vec<u8>,
}

/// A text head whose body hydrates only under the caller's in-band cap
/// (the byte length always does).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InbandText {
    pub workspace_id: String,
    pub version_id: String,
    pub object_id: String,
    pub path: String,
    pub content_kind: String,
    pub text: Option<String>,
    pub byte_length: i64,
    pub blob_sha256: String,
    pub updated_at_ms: i64,
    pub latest_moment_id: String,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
}

/// A secret whose plaintext hydrates only under the caller's in-band cap
/// (an over-cap tip is never decrypted).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InbandSecret {
    pub text: Option<String>,
    pub byte_length: i64,
}

/// A binary head whose bytes hydrate only under the caller's in-band cap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InbandBinary {
    pub object_id: String,
    pub sha256: String,
    pub byte_length: i64,
    pub bytes: Option<Vec<u8>>,
}

/// Stable file-object identity, independent of any version-local path alias.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileObjectRecord {
    pub workspace_id: String,
    pub object_id: String,
    pub created_at_ms: i64,
}

/// A history moment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MomentRecord {
    pub moment_order: i64,
    pub moment_id: String,
    pub version_id: String,
    pub object_id: String,
    pub path: String,
    pub recorded_at_ms: i64,
    pub operation: MomentOp,
    pub after_content_kind: String,
    pub after_blob_sha256: Option<String>,
    pub after_binary_sha256: Option<String>,
    /// `true` when a concrete rollback preimage was recorded. This represents
    /// TS `before_present = 2`; `false` covers both no preimage and unrecorded.
    pub before_present: bool,
    pub before_blob_sha256: Option<String>,
    pub before_content_kind: String,
    pub before_binary_sha256: Option<String>,
    /// The moment that produced the concrete `before` snapshot, or `None` when
    /// this mutation had no preimage (a first write / legacy row).
    pub before_latest_moment_id: Option<String>,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
    pub author_json: Option<String>,
    /// A non-NULL marker in the DB → a peer-divergence record, excluded from
    /// 'latest moment' fork-point selection. `false` = a
    /// materialized moment.
    pub sync_record_only: bool,
    /// Hydrated payload fields (TS `momentSelectSql` parity): the after/
    /// before TEXT bodies (None for binary, absent, or OVER-CAP sides —
    /// bodies above the 48 KiB in-band cap are never loaded out of SQL;
    /// the byte lengths always are) and the COALESCEd text/binary byte
    /// lengths.
    pub after_text: Option<String>,
    pub after_byte_length: Option<i64>,
    pub before_text: Option<String>,
    pub before_byte_length: Option<i64>,
    /// Version-local path of the concrete preimage. Rename moments differ
    /// from `path`, which is the destination alias.
    pub before_path: Option<String>,
}

/// A keyset page of moments (newest first). Mirrors the inventory contract for
/// `versions-list-moments`: a `limit + 1` probe drives `next_before_moment_order`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MomentPage {
    pub moments: Vec<MomentRecord>,
    /// The cursor to pass as `before_moment_order` for the next page, or `None`
    /// when this page is the last.
    pub next_before_moment_order: Option<i64>,
    /// The highest `moment_order` under the same filter (ignoring the cursor),
    /// or `None` when no moment matches.
    pub latest_moment_order: Option<i64>,
}

/// Inputs to [`crate::VersionedTextStore::list_moments`].
#[derive(Debug, Clone)]
pub struct ListMomentsQuery {
    pub workspace_id: String,
    pub version_id: Option<String>,
    pub object_id: Option<String>,
    /// Page size (`> 0`). The store probes `limit + 1` to detect a next page.
    pub limit: i64,
    /// Exclusive upper bound on `moment_order` (the previous page's cursor).
    pub before_moment_order: Option<i64>,
}

/// Inputs to [`crate::VersionedTextStore::write_text`].
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct WriteText {
    pub workspace_id: String,
    pub version_id: String,
    /// The object id to mint if `path` is not yet aliased in this version; when
    /// the path already resolves to an object, the write updates that object in
    /// place and this field is ignored.
    pub object_id: String,
    pub path: String,
    pub text: String,
    /// The (unique-per-workspace) id to pin on the new moment.
    pub moment_id: String,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
    pub author_json: Option<String>,
    pub now_ms: i64,
    /// Optional idempotency key: a same-payload retry replays exactly-once.
    pub request_id: Option<String>,
}

/// Inputs to a caller-originated binary write. Bytes are stored in the binary
/// blob table and the resulting head is materialized by the runtime actor.
#[derive(Debug, Clone)]
pub struct WriteBinary {
    pub workspace_id: String,
    pub version_id: String,
    pub object_id: String,
    pub path: String,
    pub bytes: Vec<u8>,
    pub moment_id: String,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
    pub author_json: Option<String>,
    pub now_ms: i64,
    /// Optional idempotency key: a same-payload retry replays exactly-once.
    pub request_id: Option<String>,
}

/// Inputs to [`crate::VersionedTextStore::capture_ingest`].
#[derive(Debug, Clone)]
pub struct CaptureIngest {
    pub workspace_id: String,
    pub version_id: String,
    pub path: String,
    pub text: String,
    pub metadata_origin: String,
    /// Human-readable moment provenance (TS parity: "Reconciled offline
    /// edits" for a reconcile pass, "Updated <basename>" for a live batch).
    pub metadata_summary: Option<String>,
    /// Ties the per-file moments of one reconcile pass together so history
    /// surfaces can group them; NULL for live watcher batches.
    pub metadata_correlation_id: Option<String>,
    pub author_json: Option<String>,
    pub now_ms: i64,
    pub request_id: Option<String>,
    /// Whether this write may overwrite a head written by a different origin
    /// (an RPC write, a replication apply). Capture sets it only when it
    /// observed the disk transition (`IngestReason::Changed`), or a version
    /// change finds bytes the store lacks — a genuine user edit is
    /// authoritative for file content. On first sight of a path
    /// (`Added`, e.g. after a fresh/reset manifest) capture cannot tell a
    /// user edit from stale disk bytes, so it must not claim a foreign head
    /// and silently revert that writer.
    pub claim_foreign_head: bool,
}

/// Inputs to [`crate::VersionedTextStore::capture_ingest_binary`]: the
/// autonomous binary capture-write primitive. Ids are derived internally via
/// the same length-framed scheme as text capture; the bytes are persisted as
/// a BINHEAD binary head with NO materialization job (they came FROM disk).
#[derive(Debug, Clone)]
pub struct CaptureIngestBinary {
    pub workspace_id: String,
    pub version_id: String,
    pub path: String,
    pub bytes: Vec<u8>,
    pub metadata_origin: String,
    /// See [`CaptureIngest::metadata_summary`].
    pub metadata_summary: Option<String>,
    /// See [`CaptureIngest::metadata_correlation_id`].
    pub metadata_correlation_id: Option<String>,
    pub author_json: Option<String>,
    pub now_ms: i64,
    pub request_id: Option<String>,
    /// See [`CaptureIngest::claim_foreign_head`].
    pub claim_foreign_head: bool,
    /// Track this file past the capture cap from now on, because a person
    /// chose it. Its later captures leave this unset.
    pub track_large: bool,
}

/// Result of [`crate::VersionedTextStore::capture_ingest_binary`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureIngestBinaryResult {
    /// Capture observed an outstanding placement or released a file hold.
    pub pending_placement: bool,
    /// This capture commit cleared the path's file hold.
    pub released_capture_hold: bool,
    pub object_id: String,
    pub moment_id: String,
    pub moment_order: i64,
    /// Lowercase-hex sha256 of the persisted bytes.
    pub binary_sha256: String,
    /// Content-equality no-op: the head already held exactly these bytes.
    pub deduped: bool,
}

/// Inputs to [`crate::VersionedTextStore::capture_retire`].
#[derive(Debug, Clone)]
pub struct CaptureRetire {
    pub workspace_id: String,
    pub version_id: String,
    pub path: String,
    /// Honest delete provenance (TS parity): the pass summary for a
    /// reconcile-pass delete, "Stopped tracking by policy" /
    /// "Stopped tracking non-text content" for ownership retires, None for a
    /// plain live delete.
    pub metadata_summary: Option<String>,
    /// The pass correlation id, so a delete recorded mid-reconcile does not
    /// split the pass's history group.
    pub metadata_correlation_id: Option<String>,
    pub now_ms: i64,
    pub request_id: Option<String>,
    /// Retire only when the current head is text. The plaintext capture sink
    /// sets this on its binary-deferral path so it can clear a stale TEXT
    /// head without ever deleting a live binary head it does not own (binary
    /// heads exist via mirrored resolve / the binary capture path). A binary
    /// head under this flag is a no-op, not an error.
    pub only_if_text_head: bool,
    /// Retire only when the current head was itself written by CAPTURE. The
    /// capture sink sets this so a head that arrived by another route (an
    /// RPC versionedText.write, a replication apply) — which may legitimately
    /// have no disk counterpart — can never be deleted by a disk-driven
    /// retire. A foreign-origin head is a no-op, not an error, unless
    /// `capture_retire_absent_in_tx` proves the missing file held its bytes.
    pub only_if_capture_origin: bool,
    /// May this retire destroy a materialized Y.DOC head or one dohc placed itself?
    ///
    /// True for the DELETE reasons: a file removed while the daemon was down
    /// must retire its head rather than leave a stale snapshot readable
    /// forever — which is why `only_if_capture_origin` admits Y.Doc heads at
    /// all.
    ///
    /// False for the "no longer engine-ownable" reason. A Y.Doc is bounded by
    /// nothing, so its own settled artifact routinely exceeds the capture
    /// caps; treating that as "stopped being ownable" retires a document the
    /// user is actively editing, on every reconcile, while the file itself is
    /// perfectly intact.
    pub allow_ydoc_origin: bool,
}

/// A file capture last saw at `from_path` that the disk now shows only at
/// `to_path`, holding the same bytes, or stores under `to_path`, another
/// spelling of the same name. See [`crate::capture_move_admit_in_tx`].
#[derive(Debug, Clone)]
pub struct CaptureMove {
    pub workspace_id: String,
    pub version_id: String,
    pub from_path: String,
    pub to_path: String,
    /// The bytes capture last saw at `from_path`. For
    /// [`CaptureMoveKind::WithFolder`], what the disk holds, asked only of a
    /// file not counted as on disk, and otherwise empty.
    pub sha256: String,
    pub kind: CaptureMoveKind,
    /// The capture pass's group, so the rename joins its History entry.
    pub metadata_correlation_id: Option<String>,
    /// Who capture records the change for, as for the new path's add.
    pub author_json: Option<String>,
    pub now_ms: i64,
}

/// What the disk shows of a [`CaptureMove`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureMoveKind {
    /// Nothing is at the old path. The bytes are at the new one, where they
    /// read as `content_kind`: `text` or `binary`.
    Moved { content_kind: String },
    /// The old path still opens the file, which the disk stores under the new
    /// one, another spelling of its name. It may hold new bytes by now.
    Respelled,
    /// The disk stores a folder above the old path under another spelling, so
    /// everything History has in that folder goes along, edited or not.
    WithFolder,
}

/// Why a capture move is not recorded as a rename. Capture then records the
/// new path and the missing old one, as for any other change, or waits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CaptureMoveRefusal {
    /// The version is not the one on disk.
    NotActiveVersion,
    /// A path is not a tracked plain file, or is a folder's access rules.
    NotTrackable,
    /// The new name is for text, and a person had dohc keep the file at a size
    /// only other files have.
    TextName,
    /// History has no file at the old path.
    NoHead,
    /// History does not count the moved file's head as on disk.
    NotOnDisk,
    /// The head holds other bytes, or would read as another kind.
    ContentChanged,
    /// A write or delete waits to reach either path.
    Pending,
    /// Capture holds a change at either path.
    Held,
    /// The file, or either path, has an open conflict.
    Conflict,
    /// History already has a file at the new path.
    TargetTaken,
    /// Something is at the old path again, the disk does not store its file
    /// under the new spelling, or an unfinished replace moved it aside.
    FromPresent,
    /// A document session holds the file, or a new file at the new path.
    LiveSession,
    /// This computer owns or hosts the file's live page.
    LivePage,
    /// Folding the rename into the file's live document was refused.
    FoldRefused,
}

/// How [`CaptureMove`] ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureMoveOutcome {
    /// History recorded the move as a rename of the same file.
    Moved(Box<RenameResult>),
    /// Nothing was recorded.
    NotPaired(CaptureMoveRefusal),
}

/// Inputs to [`crate::VersionedTextStore::delete_text_file`].
#[derive(Debug, Clone)]
pub struct DeleteTextFile {
    pub workspace_id: String,
    pub version_id: String,
    pub path: String,
    pub moment_id: String,
    pub request_id: Option<String>,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
    pub author_json: Option<String>,
    pub now_ms: i64,
}

/// Inputs to [`crate::VersionedTextStore::rename_text_file`].
#[derive(Debug, Clone)]
pub struct RenameTextFile {
    pub workspace_id: String,
    pub version_id: String,
    pub from_path: String,
    pub to_path: String,
    pub moment_id: String,
    pub request_id: Option<String>,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
    pub author_json: Option<String>,
    pub now_ms: i64,
}

/// Inputs to [`crate::VersionedTextStore::rollback_text_file_mutation`].
#[derive(Debug, Clone)]
pub struct RollbackTextFileMutation {
    pub workspace_id: String,
    pub version_id: String,
    pub path: String,
    pub mutation_moment_id: String,
    pub request_id: Option<String>,
    pub metadata_origin: String,
    pub author_json: Option<String>,
}

/// Inputs to [`crate::VersionedTextStore::create_named_version`].
#[derive(Debug, Clone)]
pub struct CreateNamedVersion {
    pub workspace_id: String,
    pub new_version_id: String,
    pub name: String,
    pub from_version_id: String,
    pub now_ms: i64,
    /// Optional idempotency key for exactly-once fork creation.
    pub request_id: Option<String>,
}

/// The result of a successful [`crate::VersionedTextStore::write_text`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteResult {
    /// Capture observed an outstanding placement or released a file hold.
    pub pending_placement: bool,
    /// This capture commit cleared the path's file hold.
    pub released_capture_hold: bool,
    pub object: FileObjectRecord,
    pub snapshot: TextSnapshot,
    pub moment: MomentRecord,
    /// True when no new moment was needed (request replay or equal content).
    pub deduped: bool,
    /// Automation claims the write inserted in its transaction, when it
    /// changed a collection record's fields on this computer. The caller
    /// announces them post-commit.
    pub automation_claims: Vec<crate::AutomationClaim>,
    /// The write also added its new file's Collection record. The caller
    /// announces it, since no capture pass has it left to add.
    pub added_record: bool,
}

/// Result of a caller-originated binary write. Binary bodies never travel in
/// this record; the content address and byte length are sufficient for the
/// mutation response and materializer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryWriteResult {
    pub object: FileObjectRecord,
    pub object_id: String,
    pub path: String,
    pub sha256: String,
    pub byte_length: i64,
    pub updated_at_ms: i64,
    pub moment: MomentRecord,
    pub deduped: bool,
    /// True when a materialization job was enqueued — only for writes into
    /// the workspace's active version. Disk mirrors the active version; a
    /// non-active write is DB-only (materializing it would hand the capture
    /// baseline another version's bytes to ingest into the active one).
    pub materialize_enqueued: bool,
}

/// The result of a successful [`crate::VersionedTextStore::delete_text_file`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeleteResult {
    pub object: FileObjectRecord,
    pub before: TextSnapshot,
    pub moment: MomentRecord,
    pub deduped: bool,
}

/// The result of [`crate::VersionedTextStore::capture_retire`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureRetireResult {
    /// Capture observed an outstanding placement or released a file hold.
    pub pending_placement: bool,
    /// This capture commit cleared the path's file hold.
    pub released_capture_hold: bool,
    /// The canonical delete result, or `None` when the path was not present.
    pub retired: Option<DeleteResult>,
    /// True when a committed request or an already-absent path was replayed.
    pub deduped: bool,
}

/// The result of a successful [`crate::VersionedTextStore::rename_text_file`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenameResult {
    pub object: FileObjectRecord,
    pub before: TextSnapshot,
    pub after: TextSnapshot,
    pub moment: MomentRecord,
    pub deduped: bool,
}

/// Inputs to [`crate::apply_secret_file_from_version`].
#[derive(Debug, Clone)]
pub struct ApplySecretFileFromVersion {
    pub workspace_id: String,
    pub path: String,
    pub from_version_id: String,
    pub to_version_id: String,
    pub moment_id: String,
    pub metadata_origin: String,
    pub metadata_summary: Option<String>,
    pub metadata_correlation_id: Option<String>,
    pub now_ms: i64,
}

/// A workspace-referenced binary blob read under the in-band cap: over-cap
/// answers carry the recorded length only, bytes stay unhydrated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryBlobRead {
    pub byte_length: i64,
    pub bytes: Option<Vec<u8>>,
}

/// A workspace-referenced text blob read under the in-band cap: over-cap
/// answers carry the recorded length only, text stays unhydrated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextBlobRead {
    pub byte_length: i64,
    pub text: Option<String>,
}
