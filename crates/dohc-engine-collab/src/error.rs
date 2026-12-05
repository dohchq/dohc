//! The collab layer's typed error taxonomy. Every fallible boundary returns a
//! `CollabError`; no `unwrap`/`expect`/`panic` in non-test code. `.code()`
//! yields a stable machine-readable string for test assertions and the future
//! protocol surface, mirroring `StorageError::code`.

use dohc_engine_storage::StorageError;

/// Errors from the durable Y.Doc layer.
#[derive(Debug, thiserror::Error)]
pub enum CollabError {
    #[error("dohc is checking this file. Try again.")]
    MarkdownWitnessCheckPending {
        key: crate::DocKey,
        path: String,
        pending: std::sync::Arc<crate::markdown_write_safety::PendingWitnessCheck>,
    },
    #[error("dohc is checking this file. Try again.")]
    MarkdownReaderPending(std::sync::Arc<crate::reader_resolver::PendingProof>),
    #[error("dohc could not verify this file. Try again.")]
    MarkdownReaderUnavailable,
    #[error("The file changed while live editing was starting.")]
    SeedSourceChanged,
    #[error("Live editing would change this file's Markdown.")]
    SeedFidelityRefused,
    /// The reader failed in a way that clears on its own, and this proof still
    /// has retries left. Asking again after a backoff starts the next one.
    #[error("dohc could not verify this file. Try again.")]
    MarkdownReaderRetryable,
    /// The reader refused this note as larger than it can check.
    /// Asking again gives the same answer until the note shrinks.
    #[error(
        "This note is too large or too dense for dohc to check. Split it, or make its tables smaller."
    )]
    MarkdownReaderCapacity,
    #[error(
        "dohc can't change one property in this file without rewriting the others. Edit the file's text instead."
    )]
    FrontmatterEditRefused,
    /// An update failed to decode/apply (truncated or malformed). The doc is
    /// state-unchanged and the bytes are never journaled (binding constraint 5).
    #[error("malformed Y.Doc update: {reason}")]
    MalformedUpdate { reason: String },

    /// A non-empty public baseline carries no `schemaVersion` metadata.
    #[error("Y.Doc baseline has no schema version")]
    BaselineSchemaVersionMissing,

    #[error("configured Y.Doc byte budget exceeded")]
    ConfiguredByteBudgetExceeded,

    /// The RPC sends only the code; the desktop names the file in its own sentence.
    #[error("Y.Doc author capacity reached")]
    AuthorCapacity,

    #[error(
        "This edit's author details exceed the supported size. Shorten the author details and try again."
    )]
    AuthorEntryTooLarge,

    /// The update is valid Yjs v1 data, but one of its structural edit
    /// boundaries lands inside a multi-unit Unicode scalar. Yjs can represent
    /// that UTF-16 boundary while Rust strings cannot, so replay would diverge.
    #[error("Y.Doc replay parity violation: {reason}")]
    ReplayParityViolation { reason: String },

    /// An empty update — rejected before any blob put / journal.
    #[error("empty Y.Doc update")]
    EmptyUpdate,

    /// An update exceeds the per-update byte cap; a single oversized op is
    /// malformed (an editor must batch/chunk below the cap) and would be
    /// rejected by every replicating peer on hydrate.
    #[error("Y.Doc update is {actual} bytes, over the {max}-byte cap")]
    UpdateTooLarge { actual: usize, max: usize },

    /// The artifact projection exceeded its materialization cap. This is checked
    /// while rendering so hostile content cannot amplify a small Y.Doc into a
    /// much larger temporary allocation before the boundary rejects it.
    #[error("Y.Doc projection is at least {actual} bytes, over the {max}-byte cap")]
    ProjectionTooLarge { actual: usize, max: usize },

    /// Remote XML exceeded a structural projection bound before recursive
    /// descent or content-derived collection allocation.
    #[error(
        "Y.Doc projection stopped {depth} deep with {nodes_left} nodes left, over the {max_depth}-deep/{max_nodes}-node structural cap"
    )]
    ProjectionTooComplex {
        depth: usize,
        nodes_left: usize,
        max_depth: usize,
        max_nodes: usize,
    },

    /// An identifier (`workspace_id`/`version_id`/`object_id`/`origin_id`) is
    /// empty or over the length bound.
    #[error("invalid identifier: {reason}")]
    InvalidIdentifier { reason: String },

    /// The caller tried to append through a projection kind different from the
    /// kind that already owns this durable lineage.
    #[error("Y.Doc content kind does not match the existing lineage")]
    ContentKindMismatch,

    #[error(
        "unsupported durable Y.Doc content kind `{kind}`; supported kinds are `plaintext`, `richdoc`, and `scene`"
    )]
    UnsupportedContentKind { kind: String },

    /// The conflict resolver tried to replace a non-Markdown artifact with
    /// Markdown source. Scene conflict resolution needs its own operation.
    #[error("Y.Doc content kind `{kind}` does not support Markdown replacement")]
    MarkdownRewriteUnsupported { kind: &'static str },

    /// The fold parser kept an over-budget quote as escaped paragraph text.
    #[error("Markdown quote nesting exceeds the fold's recursion budget")]
    MarkdownQuoteDepthExceeded,

    #[error("Markdown is not representable by the live document contract")]
    MarkdownNotRepresentable,

    /// A replicated lineage already has its single base; a second base is
    /// rejected (base-once). The caller must resume the existing lineage.
    #[error("replicated lineage already has a base (base-once)")]
    BaseAlreadyClaimed,

    /// An incoming base-state envelope carries different bytes than the
    /// already-claimed base: acking it would silently drop a divergent
    /// lineage while the relay cursor advances past it.
    #[error("incoming base state diverges from the claimed base")]
    BaseStateDiverged,

    /// The local base exists, but its relay position is still unknown. The
    /// caller must retain the incoming base and retry after exact lookup.
    #[error("the claimed base has no authenticated relay position yet")]
    BaseRelaySequencePending,

    /// A relay position is globally unique and cannot name two base blobs.
    #[error("different Y.Doc bases carry relay sequence {relay_seq}")]
    BaseRelaySequenceCollision { relay_seq: i64 },

    /// An open editor tried to append after its durable lineage was replaced.
    #[error(
        "Y.Doc lineage changed while editing: expected {expected:?}, observed {observed:?}; resync before writing"
    )]
    LineageWriteStale {
        expected: Option<String>,
        observed: Option<String>,
    },

    /// A successor base could not reproduce its canonical text exactly.
    #[error(
        "successor projection mismatch: expected text {expected_sha256}, observed {observed_sha256}"
    )]
    SuccessorProjectionMismatch {
        expected_sha256: String,
        observed_sha256: String,
    },

    /// The artifact's claimed result digest does not match its canonical text.
    #[error("successor result digest mismatch: expected {expected}, observed {observed}")]
    SuccessorResultMismatch { expected: String, observed: String },

    /// A delta changed or removed the reserved lineage epoch metadata.
    #[error(
        "Y.Doc lineage epoch changed: expected {expected}, observed {observed}; start a successor lineage instead"
    )]
    LineageEpochChanged { expected: String, observed: String },

    /// The active claim changed after the successor artifact was prepared.
    #[error(
        "Y.Doc successor predecessor mismatch: expected {expected}, observed {observed:?}; reload the active lineage and retry"
    )]
    LineagePredecessorMismatch {
        expected: String,
        observed: Option<String>,
    },

    /// The active lineage gained or lost state after the successor artifact was
    /// prepared, even though its base claim stayed the same.
    #[error(
        "Y.Doc successor state-vector mismatch: expected {expected}, observed {observed}; reload the active lineage and retry"
    )]
    LineageStateVectorMismatch { expected: String, observed: String },

    /// A successor descriptor disagrees with its hydrated base bytes.
    #[error(
        "invalid Y.Doc successor base ({constraint}): expected {expected}, observed {observed}"
    )]
    InvalidSuccessorBase {
        constraint: &'static str,
        expected: String,
        observed: String,
    },

    /// The note is in a body format this engine does not read yet.
    #[error("this note uses a newer body format; update dohc")]
    NewerBodyFormat,

    /// An update writes outside a format-2 note's sequence and containers.
    #[error("an update writes outside a format-2 note's sequence and containers")]
    OutsideFormatTwoRoots,

    /// A successor cannot archive a lineage while queued or unintegrated
    /// updates could still change its state.
    #[error("Y.Doc lineage is incomplete: {reason}; drain dependencies and retry")]
    LineageIncomplete { reason: &'static str },

    /// A lease for this doc key is already held by another open session
    /// (single-writer per document).
    #[error("a lease for this document is already held")]
    LeaseHeld,

    /// No marker row exists for this doc key (the object is not Y.Doc-driven).
    #[error("no Y.Doc marker for this document key")]
    NoMarker,
    /// The reconstructed doc still holds unintegrated remote updates (a
    /// missing cross-origin dependency): settling would record an
    /// incomplete projection as the settled artifact.
    #[error("the Y.Doc has unintegrated remote updates (missing dependency)")]
    MissingDependencies,

    /// An absent path's deterministic derived object id is still live at
    /// another alias (the file was renamed away): reusing it would graft a
    /// new document onto the renamed file's lineage, and open-time cannot
    /// reserve capture's order-disambiguated id pre-commit. The path becomes
    /// creatable again once a capture/local write mints the disambiguated
    /// object.
    #[error("the derived object id is live at another alias; write the file first")]
    ObjectAliasCollision,

    /// A session opened an absent lineage, but another writer established a
    /// durable update head before that session could record its seed.
    #[error("cannot seed onto an existing Y.Doc lineage")]
    SeedOntoExistingLineage,

    /// A write reused an idempotency key that already recorded different
    /// content. Nothing of this write was recorded.
    #[error("idempotency key was reused with different content")]
    IdempotencyKeyReused,

    /// A local-only close would prune CRDT state whose edits no durable settle
    /// covers (the current head is not reflected in the materialized artifact).
    /// Settle first. The workspace file must contain the artifact before the
    /// cache is discarded.
    #[error("local-only close would discard unsettled edits; settle before closing")]
    UnsettledClose,

    #[error("owner delivery outbox is frozen for recovery")]
    OwnerOutboxFrozen,

    #[error("the document is stopped for restoration")]
    RestoreFenced,

    /// The persisted lineage is structurally inconsistent (e.g. a referenced
    /// blob is missing, or a snapshot fails to reconstruct).
    #[error("corrupt Y.Doc lineage: {reason}")]
    Corrupt { reason: String },

    /// A storage-layer failure (blob put, transaction, migration, …).
    #[error(transparent)]
    Storage(#[from] StorageError),
}

impl CollabError {
    /// A stable machine-readable code.
    pub fn code(&self) -> &'static str {
        match self {
            CollabError::MarkdownWitnessCheckPending { .. } => "markdown-witness-check-pending",
            CollabError::MarkdownReaderPending(_) => "markdown-reader-pending",
            CollabError::MarkdownReaderUnavailable => "markdown-reader-unavailable",
            CollabError::SeedSourceChanged => "ydoc-seed-source-changed",
            CollabError::SeedFidelityRefused => "ydoc-seed-fidelity-refused",
            CollabError::MarkdownReaderRetryable => "markdown-reader-retryable",
            CollabError::MarkdownReaderCapacity => "document-too-dense",
            CollabError::FrontmatterEditRefused => "frontmatter-edit-refused",
            CollabError::MalformedUpdate { .. } => "malformed-update",
            CollabError::BaselineSchemaVersionMissing => "baseline-schema-version-missing",
            CollabError::ConfiguredByteBudgetExceeded => "configured-byte-budget-exceeded",
            CollabError::ReplayParityViolation { .. } => "replay-parity-violation",
            CollabError::EmptyUpdate => "empty-update",
            CollabError::UpdateTooLarge { .. } => "update-too-large",
            CollabError::ProjectionTooLarge { .. } => "projection-too-large",
            CollabError::ProjectionTooComplex { .. } => "projection-too-complex",
            CollabError::InvalidIdentifier { .. } => "invalid-identifier",
            CollabError::ContentKindMismatch => "content-kind-mismatch",
            CollabError::UnsupportedContentKind { .. } => "unsupported-content-kind",
            CollabError::MarkdownRewriteUnsupported { .. } => "markdown-rewrite-unsupported",
            CollabError::MarkdownNotRepresentable => "markdown-not-representable",
            CollabError::MarkdownQuoteDepthExceeded => "markdown-quote-depth-exceeded",
            CollabError::BaseAlreadyClaimed => "base-already-claimed",
            CollabError::BaseStateDiverged => "base-state-diverged",
            CollabError::BaseRelaySequencePending => "base-relay-sequence-pending",
            CollabError::BaseRelaySequenceCollision { .. } => "base-relay-sequence-collision",
            CollabError::LineageWriteStale { .. } => "lineage-write-stale",
            CollabError::SuccessorProjectionMismatch { .. } => "successor-projection-mismatch",
            CollabError::SuccessorResultMismatch { .. } => "successor-result-mismatch",
            CollabError::LineageEpochChanged { .. } => "lineage-epoch-changed",
            CollabError::LineagePredecessorMismatch { .. } => "lineage-predecessor-mismatch",
            CollabError::LineageStateVectorMismatch { .. } => "lineage-state-vector-mismatch",
            CollabError::InvalidSuccessorBase { .. } => "invalid-successor-base",
            CollabError::NewerBodyFormat => "ydoc-note-uses-a-newer-body-format",
            CollabError::OutsideFormatTwoRoots => "ydoc-update-outside-format-two-roots",
            CollabError::LineageIncomplete { .. } => "lineage-incomplete",
            CollabError::LeaseHeld => "lease-held",
            CollabError::AuthorCapacity => "ydoc-author-capacity",
            CollabError::AuthorEntryTooLarge => "ydoc-author-entry-too-large",
            CollabError::NoMarker => "no-marker",
            CollabError::MissingDependencies => "ydoc-missing-remote-dependencies",
            CollabError::ObjectAliasCollision => "object-alias-collision",
            CollabError::SeedOntoExistingLineage => "seed-onto-existing-lineage",
            CollabError::IdempotencyKeyReused => "idempotency-key-reuse-mismatch",
            CollabError::UnsettledClose => "unsettled-close",
            CollabError::OwnerOutboxFrozen => "owner-outbox-frozen",
            CollabError::RestoreFenced => "restore-fenced",
            CollabError::Corrupt { .. } => "corrupt-lineage",
            CollabError::Storage(_) => "storage",
        }
    }
}
