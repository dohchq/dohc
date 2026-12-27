//! Named fault points for the in-process crash-injection tier.
//!
//! The trait seam lives here (not in the testkit) so `dohc-engine-storage`
//! stays independent of its test harness while the *positions* — which are
//! properties of the storage write lane — are defined next to the code they
//! guard. The testkit depends on this crate and supplies a [`FaultInjector`]
//! implementation.

/// A stable-named position in the storage write pipeline. Names follow
/// `family.position`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FaultPoint {
    /// Inside the open `BEGIN IMMEDIATE`, all mutation SQL issued, **before**
    /// the commit is made durable. A crash here ⇒ ROLLBACK ⇒ restart shows
    /// the pre-op state (atomic rollback).
    StorageBeforePersist,
    /// The transaction is durably committed but the response has **not** been
    /// delivered. A crash here ⇒ restart shows the post-op state; a retry with
    /// the same idempotency key must be exactly-once.
    StorageAfterCommitBeforeAck,

    // ---- migration runner -----------------
    /// Migration N committed, before migration N+1 begins. A crash here ⇒
    /// restart resumes idempotently from the ledger; no consumer observes the
    /// gap. `migrate.between-steps`.
    MigrateBetweenSteps,
    /// A migration body has been applied inside its transaction but the ledger
    /// row is not yet committed. A crash here ⇒ the transaction rolls back and
    /// restart re-runs (transactional) or re-runs idempotently from the
    /// started-but-incomplete row (non-transactional); the integrity check
    /// passes either way. `migrate.before-ledger-commit`.
    MigrateBeforeLedgerCommit,

    // ---- backup pipeline ------------------
    /// Backup bytes copied, manifest not yet written. A crash here ⇒ the backup
    /// is invalid-by-absence-of-manifest; retention never counts it; retry
    /// produces a fresh verified backup. `backup.after-copy-before-manifest`.
    BackupAfterCopyBeforeManifest,
    /// Mid restore-test verification. A crash here ⇒ the source is untouched and
    /// the "verified" flag is never set. `backup.during-restore-verify`.
    BackupDuringRestoreVerify,

    // ---- materialization pipeline ---------
    // These positions live on the filesystem side (`dohc-engine-files`) but the
    // fault registry is shared and owned here, the core crate the testkit
    // depends on, so there is exactly one `FaultPoint` enum across the engine.
    /// Job row durable, nothing on disk yet. A crash here ⇒ restart replays the
    /// job to completion. `materialize.after-job-commit`.
    MaterializeAfterJobCommit,
    /// Temp sibling written, not flushed/renamed. A crash here ⇒ restart
    /// discards or completes per job state; the temp is never captured as user
    /// content. `materialize.after-temp-write`.
    MaterializeAfterTempWrite,
    /// Flushed per the per-OS durability policy, not yet renamed. A crash here ⇒
    /// same recovery contract as after-temp-write; distinct because the flush
    /// policy is itself under test. `materialize.after-flush-before-rename`.
    MaterializeAfterFlushBeforeRename,
    /// Immediately before the atomic replace, after the preimage would be
    /// revalidated. A trace mutating the target here proves the engine observes
    /// newer external content and does not overwrite (capture + preserve-both).
    /// `materialize.before-preimage-revalidate`.
    MaterializeBeforePreimageRevalidate,
    /// A staged file held bytes the store lacks and its open row is durable;
    /// the file has not gone back yet. A crash here ⇒ restart puts it back
    /// from the row. `materialize.after-displacement-journal`.
    MaterializeAfterDisplacementJournal,
    /// The target moved into staging with no row, the temp not yet renamed
    /// into its name, which is empty. A crash here ⇒ restart finds the staged
    /// file by name, moves it back and replays the job against it.
    /// `materialize.after-displace-before-place`.
    MaterializeAfterDisplaceBeforePlace,
    /// File replaced, job not yet marked complete. A crash here ⇒ restart replay
    /// settles any displaced file, then is idempotent (preimage hash now
    /// matches the new content; no second write, no duplicate).
    /// `materialize.after-rename-before-complete`.
    MaterializeAfterRenameBeforeComplete,
    /// The staged file was read and judged, and nothing acted on the verdict
    /// yet. A crash here ⇒ restart judges it again from its name.
    /// `materialize.after-displaced-hash`.
    MaterializeAfterDisplacedHash,
    /// A known staged copy was removed, before the job completion commit.
    /// Process restart replays from history or the already placed target.
    MaterializeAfterKnownCopyDeletion,
    /// A raced write put the outside bytes back and kept the job's content,
    /// before the job is marked conflict. A crash here ⇒ restart leaves the
    /// job settled, with no second copy. `materialize.after-swap-back`.
    MaterializeAfterSwapBack,

    // ---- rollback post-commit response -----------------------------------
    /// The rollback transaction is durable, immediately before the runtime
    /// reads the active version to decide whether to materialize its restore
    /// job inline. A simulated failure here must degrade to a committed
    /// response; it must never turn the successful rollback into an RPC error.
    /// `rollback.before-active-version-lookup`.
    RollbackBeforeActiveVersionLookup,

    // ---- capture apply/ack -------------------
    // This position lives on the filesystem/capture side
    // (`dohc-engine-files`) but the registry is shared here so the engine and
    // testkit still have exactly one `FaultPoint` enum.
    /// One capture op reached its idempotent domain sink, but the reconcile
    /// manifest has not acknowledged that path. Restart retries safely.
    /// `capture.after-op-apply-before-ack`.
    CaptureAfterOpApplyBeforeAck,

    // ---- search index build -----------------------------------------
    /// Inside a search index build step's savepoint, before it commits. A crash
    /// here must undo the whole step and leave the version uncertified, even
    /// when the caller runs it on an autocommit connection. `search.mid-rebuild`.
    SearchIndexMidRebuild,

    // ---- replication --------------------
    /// Inside the compound domain-mutation transaction.
    /// A crash leaves neither half visible. `sync.during-journal-txn`.
    SyncDuringJournalTxn,
    /// Imported state, applied-op record, and peer ack are staged but not yet
    /// committed. A crash leaves all three absent. `sync.before-apply-commit`.
    SyncBeforeApplyCommit,
    /// The imported-op transaction committed but its fetch cursor did not. A
    /// restart refetches and idempotently skips it.
    /// `sync.between-apply-and-cursor-commit`.
    SyncBetweenApplyAndCursorCommit,
    /// Relay accepted a pushed batch before the local high-water mark became
    /// durable. Retrying relies on coordinate dedup.
    /// `sync.after-push-before-cursor-persist`.
    SyncAfterPushBeforeCursorPersist,
    /// Referenced blobs are staged but hydration has not committed. A crash
    /// applies no op and advances no cursor. `sync.before-blob-hydrate-commit`.
    SyncBeforeBlobHydrateCommit,
}

impl FaultPoint {
    /// The stable wire/registry name.
    pub const fn as_str(self) -> &'static str {
        match self {
            FaultPoint::StorageBeforePersist => "storage.before-persist",
            FaultPoint::StorageAfterCommitBeforeAck => "storage.after-commit-before-ack",
            FaultPoint::MigrateBetweenSteps => "migrate.between-steps",
            FaultPoint::MigrateBeforeLedgerCommit => "migrate.before-ledger-commit",
            FaultPoint::BackupAfterCopyBeforeManifest => "backup.after-copy-before-manifest",
            FaultPoint::BackupDuringRestoreVerify => "backup.during-restore-verify",
            FaultPoint::MaterializeAfterJobCommit => "materialize.after-job-commit",
            FaultPoint::MaterializeAfterTempWrite => "materialize.after-temp-write",
            FaultPoint::MaterializeAfterFlushBeforeRename => {
                "materialize.after-flush-before-rename"
            }
            FaultPoint::MaterializeBeforePreimageRevalidate => {
                "materialize.before-preimage-revalidate"
            }
            FaultPoint::MaterializeAfterDisplacementJournal => {
                "materialize.after-displacement-journal"
            }
            FaultPoint::MaterializeAfterDisplaceBeforePlace => {
                "materialize.after-displace-before-place"
            }
            FaultPoint::MaterializeAfterRenameBeforeComplete => {
                "materialize.after-rename-before-complete"
            }
            FaultPoint::MaterializeAfterDisplacedHash => "materialize.after-displaced-hash",
            FaultPoint::MaterializeAfterKnownCopyDeletion => {
                "materialize.after-known-copy-deletion"
            }
            FaultPoint::MaterializeAfterSwapBack => "materialize.after-swap-back",
            FaultPoint::RollbackBeforeActiveVersionLookup => {
                "rollback.before-active-version-lookup"
            }
            FaultPoint::CaptureAfterOpApplyBeforeAck => "capture.after-op-apply-before-ack",
            FaultPoint::SearchIndexMidRebuild => "search.mid-rebuild",
            FaultPoint::SyncDuringJournalTxn => "sync.during-journal-txn",
            FaultPoint::SyncBeforeApplyCommit => "sync.before-apply-commit",
            FaultPoint::SyncBetweenApplyAndCursorCommit => "sync.between-apply-and-cursor-commit",
            FaultPoint::SyncAfterPushBeforeCursorPersist => "sync.after-push-before-cursor-persist",
            FaultPoint::SyncBeforeBlobHydrateCommit => "sync.before-blob-hydrate-commit",
        }
    }
}

/// What the pipeline should do when it reaches an armed fault point.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FaultAction {
    /// Nothing armed here — proceed normally (the zero-cost-when-disarmed path).
    Continue,
    /// Simulate a process crash at this point. The pipeline abandons the
    /// in-flight ack; durability is whatever the point's position contract
    /// guarantees (before-persist ⇒ not committed; after-commit ⇒ committed).
    Crash,
}

/// The seam the write lane consults at each named point. Implementations must
/// be cheap: the common case is "no fault armed", returning
/// [`FaultAction::Continue`].
pub trait FaultInjector: Send + Sync {
    /// Called by the write lane when it reaches `point`. Returning
    /// [`FaultAction::Crash`] triggers the in-process crash simulation.
    fn poll(&self, point: FaultPoint) -> FaultAction;
}

/// The production injector: never faults. This is what non-test callers pass,
/// and it compiles down to a constant.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoFaults;

impl FaultInjector for NoFaults {
    #[inline]
    fn poll(&self, _point: FaultPoint) -> FaultAction {
        FaultAction::Continue
    }
}

/// Poll only in builds with fault injection enabled.
#[cfg(feature = "fault-injection")]
#[inline]
pub(crate) fn should_crash(faults: &dyn FaultInjector, point: FaultPoint) -> bool {
    faults.poll(point) == FaultAction::Crash
}

#[cfg(not(feature = "fault-injection"))]
#[inline(always)]
pub(crate) fn should_crash(_faults: &dyn FaultInjector, _point: FaultPoint) -> bool {
    false
}
