//! dohc engine files: workspace filesystem capture.
//!
//! Workspace filesystem **scan → hash → diff → reconcile-plan**, with the path
//! floor, the watcher dirty-generation state machine, and full resource bounds,
//! driven actor-native on a dedicated blocking thread under a tokio command
//! loop.
//!
//! The design centers on **cancellation + bounds**:
//!
//! - **Cooperative cancellation between bounded units.** Every scan checks the
//!   [`CancellationToken`] between directory entries and between hash submissions,
//!   and a single large file's stream loop checks it between buffer reads —
//!   never mid-durable-step. A cancelled reconcile commits nothing: the
//!   generation, manifest, and dirty flag are untouched, so the next reconcile
//!   completes the work (consistent, resumable — no partial capture).
//! - **Everything bounded.** Max files (fail-closed, never truncate), max file
//!   size (skip-or-error), a bounded streaming read buffer, a fixed-size hash
//!   worker pool (never `spawn`-per-file — the peak concurrency is asserted via
//!   [`hash::PoolGauge`]), a bounded in-memory diff, and a bounded command
//!   queue with explicit `Overloaded` backpressure.
//! - **Dirty-generation reconcile.** A watcher overflow sets a dirty generation
//!   forcing a full bounded rescan; coalescing may reduce work but never drops
//!   the only evidence of a change.

#![forbid(unsafe_code)]

pub mod actor;
pub mod bounds;
pub mod capture;
pub mod diff;
pub mod error;
pub mod floor;
pub mod folder_names;
pub mod hash;
pub mod identity;
mod ignored_writes;
pub mod materialize;
pub mod media;
mod moves;
pub mod observation;
pub mod policy;
pub mod reconcile;
pub mod scan;
pub mod search_policy;
pub mod search_text;
pub mod set_aside;
mod switch_check;
pub mod watch;

pub use actor::{FilesActor, FilesHandle, FilesStats, LifecycleState, StatHintSnapshot};
pub use bounds::{
    MAX_CAPTURE_BINARY_BYTES, MAX_CAPTURE_SECRET_BYTES, MAX_CAPTURE_TEXT_BYTES, OverCapPolicy,
    ScanBounds, ScanBoundsBuilder, exceeds_capture_caps, outgrows_history,
};
pub use capture::{
    BatchIngestResult, CaptureApplyResult, CaptureError, CaptureSink, CapturedIngest,
    HeldObservation, ImportPriority, IngestOutcome, MoveOutcome, MovePair, RespelledRetire,
    RetireOutcome, apply_reconcile_plan, apply_reconcile_plan_cancellable, apply_then_ack,
    move_apart,
};
pub use diff::{ManifestEntry, ScanDiff, ScanManifest, diff_scans};
pub use error::{FilesError, PRIVACY_DENIED, privacy_denied};
pub use folder_names::{FolderRename, HistoryFolders, RespelledFolder, take_history_name};
pub use hash::{HashOutcome, HashPool, PoolGauge};
pub use identity::FileIdentity;
pub use materialize::{
    AtomicReplacer, CheckThenRenameFailed, DurabilityPolicy, JobOutcome, JobResult, KeptCopySave,
    MaterializeError, MaterializeOptions, NoBackoff, Placement, PlacementHolds, ProjectionProbe,
    ProjectionTargetKind, ProjectionTargetStamp, ProjectionTargetState, ReplaceBackoff, StdBackoff,
    StdReplacer, backoff_delay, complete_secret_job_unrun, ensure_target_symlink_free,
    materialize_one, materialize_secret_delete_one, materialize_secret_one,
    materialize_write_conflict, move_file_no_replace, path_is_displaced, path_is_held,
    placement_is_held_in, probe_projection_target, recover_displacements,
    recover_path_displacements, remove_empty_directory_target, remove_file_holding,
    run_pending_jobs, save_kept_displacement, workspace_lacks_atomic_placement,
    workspace_recovery_unavailable,
};
pub use policy::{
    MAX_CANONICAL_WORKSPACE_PATH_BYTES, PathClassification,
    canonical_workspace_path_meets_shared_bounds, classify_engine_file_path,
    classify_engine_file_path_for_read, classify_engine_file_path_normalized,
};
pub use reconcile::{
    AbsenceProbe, CaptureOp, DEGRADED_RESCAN_BACKOFF, IngestReason, MAX_QUARANTINED_PATHS,
    ReconcileController, ReconcilePlan, ReconcileRun, Respelling, ScanGeneration, StatHintEntry,
    StdAbsenceProbe, disk_spelling, may_share_entry, stored_spelling, stored_under_other_spelling,
};
pub use reconcile::{is_access_marker, marker_step_order};
pub use scan::{
    FailedPath, FileEntry, ScanIoFaultInjector, ScanIoOperation, ScanListing, ScanOutcome, Scanner,
    SkipReason, SkippedPath,
};
pub use set_aside::{
    SetAsideReason, has_short_name, name_fits, name_is_impossible, set_aside_reason,
};
pub use switch_check::{ChangeBlock, PlannedChange, Unsaveable};
pub use watch::{
    MAX_SCOPED_WATCH_HINTS, NativeWatcher, StubWatchSource, WATCH_EVENT_QUEUE_CAPACITY,
    WATCH_HARD_DEADLINE, WATCH_SETTLE, WATCH_STARTUP_DEADLINE, WatchBurst, WatchEvent, WatchStart,
    apply_event,
};

// The cancellation primitive the actor loop consumes, re-exported so a caller
// drives cancellation through one crate (mirrors `dohc-engine-runtime`).
pub use tokio_util::sync::CancellationToken;

#[cfg(unix)]
pub mod retained;

/// The filesystem `path` lives on: the volume serial number on Windows, the
/// device id elsewhere. Two paths with the same identity can be renamed into
/// each other without a copy.
pub fn filesystem_identity(path: &std::path::Path) -> std::io::Result<u64> {
    #[cfg(windows)]
    {
        let handle = winapi_util::Handle::from_path_any(path)?;
        Ok(winapi_util::file::information(&handle)?.volume_serial_number())
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        Ok(std::fs::metadata(path)?.dev())
    }
}
