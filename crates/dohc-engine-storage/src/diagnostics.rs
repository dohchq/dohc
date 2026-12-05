//! Corruption behavior.
//!
//! The store never auto-creates an empty replacement over a corrupt database
//! (the open path refuses to init over any non-empty/foreign file, so the
//! original DB + WAL evidence is preserved by construction). When an open fails,
//! this module classifies *why* into distinct kinds — unsupported-fingerprint,
//! migration-failure, corruption, permission, disk-full, transient-lock — so a
//! recovery surface can react correctly instead of treating every failure as
//! "corrupt".

use crate::error::StorageError;

/// The distinct recovery classifications an open/verify failure maps to. Each is
/// handled differently by a recovery surface (retry vs. export/reset vs. free
/// space vs. fix permissions), so they must never collapse into one bucket.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CorruptionKind {
    /// The schema fingerprint is not one this build recognizes (e.g. a v1 TS
    /// database). Recovery: export/reset — never migrate or overwrite.
    UnsupportedFingerprint,
    /// A migration failed to apply, or the ledger is incompatible with this
    /// build, including a store a newer build migrated. Recovery: a build that
    /// opens it; the store is at its prior consistent state.
    MigrationFailure,
    /// Structural corruption (bad rows, failed integrity check, foreign store).
    /// Recovery: read-only diagnostics / restore from backup.
    Corruption,
    /// A filesystem permission problem. Recovery: fix ACLs; the store is intact.
    Permission,
    /// Out of disk space. Recovery: free space; the source was never destroyed.
    DiskFull,
    /// A transient lock (Windows AV/indexer, busy SQLite handle). Recovery:
    /// retry; not corruption.
    TransientLock,
}

impl CorruptionKind {
    /// A stable kebab-case code (the machine surface a recovery tool switches on).
    pub const fn code(self) -> &'static str {
        match self {
            CorruptionKind::UnsupportedFingerprint => "unsupported-fingerprint",
            CorruptionKind::MigrationFailure => "migration-failure",
            CorruptionKind::Corruption => "corruption",
            CorruptionKind::Permission => "permission",
            CorruptionKind::DiskFull => "disk-full",
            CorruptionKind::TransientLock => "transient-lock",
        }
    }
}

/// Classify a storage failure into a recovery kind. The mapping is total and
/// deliberately distinct per kind so a caller never misclassifies (e.g. a
/// transient AV lock must not read as corruption).
pub fn classify(err: &StorageError) -> CorruptionKind {
    match err {
        StorageError::UnsupportedFingerprint { .. } => CorruptionKind::UnsupportedFingerprint,
        StorageError::MigrationFailed { .. } | StorageError::MigratedByNewerBuild { .. } => {
            CorruptionKind::MigrationFailure
        }
        StorageError::DiskFull { .. } => CorruptionKind::DiskFull,
        StorageError::PermissionDenied { .. } => CorruptionKind::Permission,
        StorageError::FileLocked => CorruptionKind::TransientLock,
        // ForeignDatabase, StateCorrupt, BlobIntegrity, and the persist/backup/
        // input families all mean "the store as read is not usable as ours" —
        // corruption for recovery purposes.
        _ => CorruptionKind::Corruption,
    }
}
