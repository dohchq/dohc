//! dohc engine runtime: the workspace actor.
//!
//! The workspace actor model: each open workspace is a dedicated OS thread
//! owning exactly one storage writer connection, addressed by clonable
//! message-only handles. This crate implements that model:
//!
//! - **One writer, one owner.** [`actor::WorkspaceActor`] owns the connection
//!   on its worker thread; it never crosses threads and there is no second
//!   connection to the same file.
//! - **File-identity keying.** [`identity::EngineDbIdentity`] keys on the OS
//!   file identity (POSIX `dev`+`ino`, Windows volume+file-index), so every
//!   alias that addresses the same bytes — filename-case aliases, file
//!   symlinks, junctions, and hard links — converges on one actor.
//!   [`supervisor::WorkspaceSupervisor`] dedups on it and never holds its lock
//!   across the blocking open; [`WorkspaceSupervisor::global`] makes the
//!   guarantee process-wide.
//!   New actors refuse multiply-linked databases because SQLite's WAL follows
//!   the opened filename. Aliases of an existing actor reuse its connection.
//! - **Explicit lifecycle + deterministic Drop.** `open → ready → draining →
//!   closed`; dropping an actor or the supervisor joins the worker and releases
//!   the connection — no detached task outlives its owner, and a panicking
//!   worker still publishes `Closed`.

#![forbid(unsafe_code)]

pub mod actor;
mod chat_mentions;
mod conversation_links;
pub mod error;
pub mod identity;
pub(crate) mod links;
pub mod retrieval;
pub mod search;
pub mod supervisor;

/// Recover plain state whose callers can restore its invariants after a panic.
fn lock<T>(mutex: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

pub use actor::{
    ActiveVersionSwitch, ActorHandle, AutomationClaimListener, BinaryWriteExecutionResult,
    BlockedFile, CAPTURE_NEW_FILE_LIVE, CaptureBatchReads, CaptureReader, CheckpointCycle,
    CollectionReconciliation, HistoryPageRead, LeftHolding, LifecycleState,
    MAX_CAPTURE_INGEST_BATCH_BYTES, MAX_CAPTURE_INGEST_BATCH_OPS, MergeExecutionResult,
    PathClearSince, PlacedChange, Placement, PostCommitMaterializeOutcome, REBUILD_JOB_PREFIX,
    RebuildCarried, RebuildHead, RebuildJob, RebuildRemoval, RebuildUnsent, RelayConfiguration,
    RelayOperation, RelayOperationOutcome, RollbackExecutionResult, SecretWriteDisk,
    SelfWriteRecorder, SetAsideGroup, ShareViewIdentityRecord, SharingDeclined, SwitchBlock,
    TextWriteExecutionResult, UnwrittenFile, VersionSwitch, WorkspaceActor, WorkspaceRootGuard,
    WriteConditions, YdocAppend, YdocCloseMaterialization, YdocCloseSessionOutcome, YdocOpenProbe,
    YdocOpenState, YdocSettleOutcome, YdocSettlement, YdocWriteState, pending_reader_preparation,
};
#[cfg(unix)]
pub use actor::{
    RETAINED_COPIES_DELETE_LIMIT, RETAINED_COPIES_LIST_LIMIT, RetainedCandidate, RetainedDeletion,
};
pub use error::RuntimeError;
pub use identity::EngineDbIdentity;
pub use search::{
    SearchCandidate, SearchError, SearchPageDisposition, SearchResult, SearchResultKey,
    SearchSurface,
};
pub use supervisor::{SupervisorOpen, WorkspaceSupervisor};

// Re-export the storage surface callers need so a downstream host depends on
// one crate for the common path.
pub use dohc_engine_storage::{
    EngineStore, FaultInjector, NoFaults, StorageError, TxnOutcome,
    faults::{FaultAction, FaultPoint},
};

// The cancellation primitive the async actor loop consumes. Re-exported so a
// caller drives cancellation through one crate.
pub use dohc_engine_crypto::SecretDataKey;
pub use tokio_util::sync::CancellationToken;

pub use dohc_engine_collab::{AppendOutcome, ContentKind, DocKey};
pub use dohc_engine_domain::{
    BinaryWriteResult, CaptureIngest, CaptureIngestBinary, CaptureIngestBinaryResult,
    CaptureManifestSeedEntry, CaptureMove, CaptureMoveKind, CaptureMoveOutcome, CaptureMoveRefusal,
    CaptureRetire, CaptureRetireResult, CaptureSecret, CaptureSecretRetire,
    CompareTextFileVersions, DeleteResult, DeleteTextFile, MergeTextFileFromVersion,
    MergeTextFileResult, RenameResult, RenameTextFile, ResolveTextConflict,
    ResolveTextConflictResult, RollbackTextFileMutation, TextConflict, TextSnapshot,
    VersionedTextComparison, WriteBinary, WriteResult, WriteText,
};
pub use dohc_engine_sync::{
    ApplyDisposition, ApplyOutcome, ConflictApplyResult, ReplicationEnvelope,
};

pub use actor::{HistoryOperation, HistoryUndoResult};
