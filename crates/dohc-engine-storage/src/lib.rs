//! dohc engine storage: SQLite ownership and transactions.
//!
//! Owns exactly one writable `rusqlite` connection per workspace `engine.db`
//! and the engine schema.
//!
//! - **One writer per store.** [`EngineStore`] owns a single [`rusqlite`]
//!   connection; it is neither `Sync` nor cloneable, so a second writer to the
//!   same file is a type error, not a convention. The low-level open primitive
//!   is crate-private; `dohc-engine-runtime`'s file-id-keyed supervisor is the
//!   enforced single entry point.
//! - **The open ritual lives in one place** ([`EngineStore::open`]):
//!   `busy_timeout`, `foreign_keys = ON`, then the fingerprint fence, then —
//!   only for an accepted store — WAL, `synchronous`, validate-or-init,
//!   `quick_check`. A rejected store is left byte-unchanged.
//! - **An actor's store serves before its pages are checked**
//!   ([`EngineStore::open_serving_first`]). `quick_check` reads the whole
//!   file, so it runs while the store serves, after any pending migration has
//!   committed. A store that fails it stops serving and is refused at its
//!   next open.
//! - **The v1-vs-v2 fence.** A database stamped with any schema version other
//!   than `2` is rejected with [`StorageError::UnsupportedFingerprint`] — never
//!   auto-migrated, never written over.
//! - **The newer-build fence.** A store whose ledger holds a migration this
//!   build does not define is rejected with
//!   [`StorageError::MigratedByNewerBuild`], whatever `user_version` it
//!   carries, also before any write.
//! - **One transactional seam** ([`EngineStore::write_with`]) runs a domain
//!   mutation in one transaction, consulting the named storage fault points
//!   [`faults::FaultPoint::StorageBeforePersist`] and
//!   [`faults::FaultPoint::StorageAfterCommitBeforeAck`].

#![forbid(unsafe_code)]

pub mod backup;
pub mod blob;
pub mod capture_file_holds;
pub mod capture_first_imports;
#[cfg(feature = "fault-injection")]
pub mod capture_phase;
pub mod diagnostics;
mod durability;
pub mod error;
pub mod faults;
mod flush;
pub mod held_outside_changes;
mod large_file;
pub mod limits;
pub mod links;
pub mod materialize;
mod new_store;
pub mod pulled_removals;
pub mod recovery;
pub mod remote_changes;
pub mod replica;
pub mod store;
pub mod text;

mod checkpoint;
pub(crate) mod migration;
mod page_check;
pub(crate) mod schema;
mod search_generation;
mod sqlite_path;

pub(crate) use sqlite_path::open_store;

pub use search_generation::search_generation;

pub use backup::{
    BackupManifest, BackupOutcome, BackupRecord, FreeSpaceProbe, RealFreeSpace,
    create_verified_backup, load_valid_backup,
};
pub use blob::{
    get_binary_blob, has_binary_blob, hex, hex_sha256, put_binary_blob, put_binary_blob_verified,
    put_binary_blob_with_sha,
};
pub use checkpoint::{CheckpointWait, HeldReader, WalPressure};
pub use diagnostics::{CorruptionKind, classify};
#[cfg(any(test, feature = "test-support"))]
pub use durability::watch::{SyncedCommitWatch, watch_synced_commits};
pub use error::{SpaceShortfall, StorageError};
pub use faults::{FaultAction, FaultInjector, FaultPoint, NoFaults};
#[cfg(all(
    feature = "fault-injection",
    target_os = "macos",
    target_arch = "aarch64"
))]
pub use flush::refuse_folder_flushes;
pub use flush::{FileFlusher, Flushed};
#[cfg(feature = "fault-injection")]
pub use flush::{FlushEvent, FlushKind};
pub use large_file::{
    FILE_PART_BYTES, MAX_ORDINARY_FILE_BYTES, clear_file_moves, copy_binary_blob,
    drop_unused_file_parts, file_part_digests, has_large_file_tables, holds_large_files,
    is_deleted_large_file, is_large_content, is_large_file, is_stored_in_parts, large_file_ids,
    large_file_paths, put_file_blob, put_file_from_parts, put_file_part, read_file_part,
    record_file_moves, track_large_file, unfinished_file_moves, untrack_large_file,
};
pub use limits::{
    ENGINE_BUILD, ENGINE_SCHEMA_VERSION, ENGINE_SQLITE_BUSY_TIMEOUT_MS,
    ENGINE_STORAGE_PROTOCOL_VERSION, MAX_BLOB_BYTES, MAX_IDENTIFIER_BYTES, MAX_MATERIALIZE_BYTES,
    MAX_REPLACE_ATTEMPTS, SQLITE_DATABASE_HEADER_BYTES,
};
pub use materialize::{
    Displacement, DisplacementResolution, DisplacementSpec, DisplacementState, JobStatus,
    MaterializationJob, MaterializationJobSpec, MaterializationOperation, Preimage,
    RetainedDisplacement, RetainedSummary, StagedDacl, cancel_pending_jobs_for_path,
    enqueue_delete_job, enqueue_job, holds_content, mark_complete as mark_job_complete,
    pending_switch_jobs_in, pending_write_preimages, record_completed_job, set_job_preimage,
    stamp_secret_capture_owned, upsert_projection_job,
};
pub use migration::enable_large_files_in_tx;
pub use page_check::PagesDamaged;
pub use recovery::{PreparedRecovery, RecoveryError, open_for_recovery};
pub use remote_changes::{count_remote_change_in_tx, remote_changes_applied_in};
pub use store::{EngineStore, PagesChecked, TxnOutcome};
