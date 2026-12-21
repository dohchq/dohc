//! Versioning-domain error taxonomy. One `thiserror` enum with a stable
//! kebab-case `code()`, the compatibility surface ported tests assert.
//! Storage failures are wrapped so the underlying
//! `state-corrupt`/fingerprint code stays reachable.

use dohc_engine_crypto::CryptoError;
use dohc_engine_storage::StorageError;

/// The [`DomainError::InvalidInput`] reason a hosted replica refuses a write
/// with: the relay takes only its hosted documents' writes from a session
/// host. The one input refusal whose reason the RPC surface shows.
pub const HOSTED_REPLICA_WRITE_REFUSED: &str = "a hosted replica writes only its hosted documents";

/// A typed versioning-domain failure. `#[non_exhaustive]`: later shards add
/// variants (merge/conflict/secret) without a breaking change.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum DomainError {
    /// A storage-layer failure (open, fingerprint fence, txn begin/commit, or a
    /// low-level SQL error mapped from the domain's own statements).
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),

    /// The referenced workspace has no `versioned_workspaces` row — the
    /// versioning bootstrap (`ensure_main_version`) has not run.
    #[error("versioned workspace not found")]
    WorkspaceNotFound,

    /// The referenced version id does not exist in this workspace (fails closed;
    /// history/read/restore never invent a version).
    #[error("version not found")]
    VersionNotFound,

    /// A secret-surface version reference is invalid. This is distinct from
    /// the text domain's `VersionNotFound` compatibility code.
    #[error("secret version reference is invalid")]
    InvalidVersion,

    /// An object id resolved to a different workspace than the caller named.
    #[error("object belongs to a different workspace")]
    WorkspaceMismatch,

    /// `create_named_version` was asked for a name already taken in this
    /// workspace.
    #[error("a version with that name already exists")]
    VersionNameConflict,

    /// A named version must be non-empty and have no surrounding whitespace.
    #[error("version name is invalid")]
    InvalidVersionName,

    /// A generated/caller-supplied durable id already exists.
    #[error("generated id already exists")]
    DuplicateId,

    /// A caller-supplied `moment_id` is already present in this workspace
    /// (moment ids are unique per workspace; a duplicate would collide history).
    #[error("moment id already exists in this workspace")]
    DuplicateMomentId,

    /// The requested text path (or rollback mutation at that path) does not
    /// exist in the named version.
    #[error("text file not found")]
    FileNotFound,

    #[error("expected object is no longer at this path")]
    ObjectIdentityMismatch,

    /// A work reference was asked for work that does not exist here.
    #[error("work target not found")]
    WorkTargetNotFound,

    /// The path resolves to a live binary head, so a text-only read surface
    /// must not serve it. Fails closed rather than projecting the binary head as
    /// an empty text document (which would invite a silent overwrite). Distinct
    /// from `FileNotFound` — the head exists, it just is not text.
    #[error("content at path is a binary head, not text")]
    BinaryHeadNotText,
    /// A binary read hit a TEXT head — the caller asked the wrong question.
    #[error("content at path is a text head, not binary")]
    TextHeadNotBinary,

    /// The path current head was not written by capture, so a disk-driven
    /// capture write must not overwrite or retire it (it may legitimately
    /// have no disk counterpart). A settled refusal, never a retry.
    #[error("capture does not own this path current head")]
    CaptureNotOwned,

    #[error("Undo refused: {reason}: {path}")]
    UndoRefused { path: String, reason: &'static str },

    /// A rename/rollback restore path is already occupied by another object.
    #[error("target path already exists")]
    TargetPathExists,

    #[error("file changed since it was read")]
    WritePreconditionFailed { current_sha256: Option<String> },

    /// The file holds bytes History has not taken in, or is gone and History
    /// never took in its last bytes, and nothing dohc queued explains that.
    /// A write would only leave a conflict copy beside the file, or put back a
    /// file whose last bytes History never kept.
    #[error("history has not taken in the file as it is on disk")]
    HistoryBehindDisk {
        current_sha256: Option<String>,
        reason: DiskNotTakenIn,
    },

    #[error("checked delete moment has replication dependents")]
    CheckedDeleteReplicationDependents,

    /// The relay has not answered the push of the save to roll back, so it
    /// may still refuse the save's author names or settlement proof. Retry
    /// after sync.
    #[error("rollback waits for sync to send the change")]
    RollbackWaitsForSync,

    #[error("live document binding is still active")]
    LiveDocumentBindingActive,

    /// This computer owns the page live: its head's object has an owner
    /// binding, which a move or delete would leave behind.
    #[error("this computer owns the page live")]
    LivePageOwned,

    #[error("synced deletion revival refused")]
    SyncedDeletionRevivalRefused,

    /// The source version is not a named fork of the target, or its durable
    /// fork-base snapshot set is missing.
    #[error("durable fork base not found")]
    ForkBaseNotFound,

    /// The requested conflict row does not exist in this workspace.
    #[error("text conflict not found")]
    ConflictNotFound,

    /// The live target no longer exactly matches the conflict's recorded head.
    #[error("text conflict target is stale")]
    ConflictStaleTarget,

    /// The text payload failed validation (over the byte cap).
    #[error("invalid text: {reason}")]
    InvalidText { reason: &'static str },

    /// A payload exceeded a measured byte ceiling. Carries the constraint,
    /// the configured limit, and the observed usage, so the refusal names
    /// what an agent needs in order to adapt (AGENTS.md: show agents the
    /// limits they hit).
    #[error(
        "payload exceeds {constraint}: limit {limit_bytes} bytes, observed {observed_bytes} bytes"
    )]
    PayloadTooLarge {
        constraint: &'static str,
        limit_bytes: usize,
        observed_bytes: usize,
    },

    /// An identifier a caller minted passed the engine-wide length bound.
    /// Every such identifier is echoed by the answer that reports the write —
    /// an object id rides a write answer three times — so an unbounded one
    /// turns a request that fits its frame into a response that cannot.
    /// Carries the numbers because a caller that cannot see them cannot tell a
    /// one-byte overrun from a megabyte of junk.
    #[error(
        "identifier {field} exceeds MAX_IDENTIFIER_BYTES: limit {limit_bytes} bytes, \
         observed {observed_bytes} bytes"
    )]
    IdentifierTooLong {
        field: &'static str,
        limit_bytes: usize,
        observed_bytes: usize,
    },

    /// The path failed validation (empty, or a reserved/secret path).
    #[error("invalid path: {reason}")]
    InvalidPath { reason: &'static str },

    /// A caller routed an ordinary/ignored path into the encrypted secret
    /// store. The floor is fail-closed in both directions: plaintext storage
    /// rejects secret paths, and secret storage rejects every non-secret path.
    #[error("path is not secret-classified")]
    NotSecretPath,

    /// A caller-supplied value failed validation (empty identifier, bad limit).
    #[error("invalid input: {reason}")]
    InvalidInput { reason: &'static str },

    /// A conflict's non-withheld strings would not fit one `conflicts.list`
    /// row. Carries the numbers because a caller that cannot see them cannot
    /// tell a one-byte overrun from a megabyte of junk.
    #[error(
        "conflict metadata exceeds {constraint}: at most {limit_bytes} encoded bytes for \
         everything a conflict row carries that withholding cannot shrink \
         (ids, paths, digests, origins and metadata), observed {observed_bytes} encoded bytes"
    )]
    ConflictMetadataTooLarge {
        constraint: &'static str,
        limit_bytes: usize,
        observed_bytes: usize,
    },

    /// A resolution's answer would not fit one control frame even with every
    /// body withheld. Raised inside the resolve transaction, before anything
    /// is written, because after the commit an unsendable answer costs the
    /// caller the acknowledgement for work the workspace kept.
    #[error(
        "conflict-resolve-answer-exceeds-wire-limit: one control frame carries the whole \
         resolve answer, so this conflict may occupy at most {limit_bytes} encoded bytes for \
         everything it carries that withholding cannot shrink (ids, paths, digests, origins \
         and metadata) beside this request's own answer fields, observed {observed_bytes} \
         encoded bytes. Nothing was written."
    )]
    ConflictResolveAnswerTooLarge {
        limit_bytes: usize,
        observed_bytes: usize,
    },

    #[error("idempotency key was reused with a different payload")]
    IdempotencyKeyReuseMismatch,

    /// A durable row violated an internal invariant (e.g. a snapshot points at
    /// a missing blob). Fails closed; never auto-repairs.
    #[error("engine store is corrupt: {reason}")]
    StateCorrupt { reason: &'static str },

    /// A secret-file crypto failure (AEAD open failed — wrong key, tampered
    /// ciphertext/tag, or AAD mismatch; a malformed key; or an invalid base64
    /// field on the replication path). Fails closed; the message is content-free.
    #[error("secret crypto error: {0}")]
    Crypto(#[from] CryptoError),

    /// A secret moment id was not found (restore/get on an unknown moment).
    #[error("protected history moment not found")]
    SecretMomentNotFound,

    #[error("chat error [{code}]: {reason}")]
    Chat {
        code: &'static str,
        reason: &'static str,
    },
}

/// Why History has not taken in the file on disk, so the writer learns whether
/// writing again can help.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiskNotTakenIn {
    /// A write that names the file's current hash takes that version in first.
    NameTheHash,
    /// Capture holds the path because it cannot read the file.
    Held,
    /// A version dohc could not put at the path went beside the file instead,
    /// whether or not the file is still there.
    Conflict,
    /// No file is at the path, and capture held its last bytes there, so
    /// History never took them in.
    Missing,
    /// The file is over the size History takes in, or is not a file.
    TooBig,
    /// History has no version at the path.
    Untracked,
    /// The write named the file's current hash, and History still could not
    /// take that version in.
    Refused,
}

impl DiskNotTakenIn {
    pub fn code(self) -> &'static str {
        match self {
            DiskNotTakenIn::NameTheHash => "history-behind-disk",
            DiskNotTakenIn::Held => "history-behind-disk-held",
            DiskNotTakenIn::Conflict => "history-behind-disk-conflict",
            DiskNotTakenIn::Missing => "history-behind-disk-missing",
            DiskNotTakenIn::TooBig => "history-behind-disk-too-big",
            DiskNotTakenIn::Untracked => "history-behind-disk-untracked",
            DiskNotTakenIn::Refused => "history-behind-disk-refused",
        }
    }
}

impl DomainError {
    /// The stable kebab-case machine code.
    pub fn code(&self) -> &'static str {
        match self {
            DomainError::Storage(err) => err.code(),
            DomainError::WorkspaceNotFound => "workspace-not-found",
            DomainError::VersionNotFound => "version-not-found",
            DomainError::InvalidVersion => "invalid-version",
            DomainError::WorkspaceMismatch => "workspace-mismatch",
            DomainError::VersionNameConflict => "version-name-conflict",
            DomainError::InvalidVersionName => "invalid-version-name",
            DomainError::DuplicateId => "duplicate-id",
            DomainError::DuplicateMomentId => "duplicate-moment-id",
            DomainError::FileNotFound => "file-not-found",
            DomainError::ObjectIdentityMismatch => "object-identity-mismatch",
            DomainError::WorkTargetNotFound => "work-target-not-found",
            DomainError::BinaryHeadNotText => "binary-head-not-text",
            DomainError::TextHeadNotBinary => "text-head-not-binary",
            DomainError::CaptureNotOwned => "capture-not-owned",
            DomainError::WritePreconditionFailed { .. } => "write-precondition-failed",
            DomainError::HistoryBehindDisk { reason, .. } => reason.code(),
            DomainError::CheckedDeleteReplicationDependents => {
                "checked-delete-replication-dependents"
            }
            DomainError::RollbackWaitsForSync => "rollback-waits-for-sync",
            DomainError::UndoRefused { .. } => "undo-refused",
            DomainError::TargetPathExists => "target-path-exists",
            DomainError::LiveDocumentBindingActive => "live-document-binding-active",
            DomainError::LivePageOwned => "live-page-owned",
            DomainError::ForkBaseNotFound => "fork-base-not-found",
            DomainError::ConflictNotFound => "conflict-not-found",
            DomainError::ConflictStaleTarget => "conflict-stale-target",
            DomainError::SyncedDeletionRevivalRefused => "synced-deletion-revival-refused",
            DomainError::InvalidText { .. } => "invalid-text",
            DomainError::PayloadTooLarge { .. } => "payload-too-large",
            DomainError::IdentifierTooLong { .. } => "identifier-too-long",
            DomainError::InvalidPath { .. } => "invalid-path",
            DomainError::NotSecretPath => "not-secret-path",
            DomainError::InvalidInput { .. } => "invalid-input",
            DomainError::ConflictMetadataTooLarge { .. } => "conflict-metadata-too-large",
            DomainError::ConflictResolveAnswerTooLarge { .. } => {
                "conflict-resolve-answer-too-large"
            }
            DomainError::IdempotencyKeyReuseMismatch => "idempotency-key-reuse-mismatch",
            DomainError::StateCorrupt { .. } => "state-corrupt",
            // Delegates to the crypto taxonomy: `decrypt-failed`, `key-corrupt`,
            // `invalid-text`, `invalid-input`.
            DomainError::Crypto(err) => err.code(),
            DomainError::SecretMomentNotFound => "moment-not-found",
            DomainError::Chat { code, .. } => code,
        }
    }

    /// Construct a chat-domain error with a TS-parity stable code.
    pub(crate) fn chat(code: &'static str, reason: &'static str) -> Self {
        DomainError::Chat { code, reason }
    }

    /// Wrap a low-level `rusqlite` failure as a storage `state-corrupt` (read
    /// paths) — an unexpected SQL error inside a validated store is corruption.
    pub(crate) fn sql_corrupt(err: rusqlite::Error) -> Self {
        DomainError::Storage(StorageError::corrupt_public(err))
    }

    /// Wrap a low-level `rusqlite` failure as `persist-failed` (write paths).
    pub(crate) fn sql_persist(err: rusqlite::Error) -> Self {
        DomainError::Storage(StorageError::persist_public(err))
    }
}
