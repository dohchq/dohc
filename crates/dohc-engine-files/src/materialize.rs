//! The durable materialization pipeline: the filesystem half of the
//! filesystem/database crash boundary. The DB half (job rows, content blobs)
//! lives in `dohc-engine-storage`; this module executes pending jobs against
//! the real user file tree and marks them terminal.
//!
//! Per job, the five durable steps:
//!
//! 1. Load the content blob; short-circuit idempotently if the target already
//!    holds exactly it (a prior run renamed but crashed before marking
//!    complete — no second write, no duplicate).
//! 2. Write a **sibling temp file**, bounded bytes. A secret's temp is
//!    owner-only. On POSIX an ordinary temp takes the group and permission
//!    bits of the file it replaces, and on macOS its ACL and the extended
//!    attributes a save keeps. When the full mode could give someone else
//!    more access, because the group or the ACL did not carry over, the temp
//!    takes only the owner's bits. A temp for a new file follows the umask.
//!    On Windows a temp is created with the DACL of the file it replaces,
//!    secret or not, and a new file's temp takes its folder's entries.
//! 3. **Flush** per the per-OS [`DurabilityPolicy`], through
//!    [`EngineStore::flush_before_commits`], so the file persists before the
//!    job's status. A version switch writes and flushes many temps at once
//!    before their jobs run ([`PreparedTemps`]), and a document save writes
//!    and flushes its temp on another thread while it commits the job
//!    ([`PreparedTemps::start`]). A job takes its temp in place of steps 2
//!    and 3. A crash before the job's commit can leave that temp until the
//!    save is retried; like any temp, the path floor keeps it out of capture.
//! 4. **Revalidate the preimage** immediately before the replace: if an external
//!    editor produced newer content after the DB commit, do not overwrite —
//!    preserve both and mark the job `conflict`.
//! 5. **Replace without overwriting**, with bounded retry for transient sharing
//!    violations (Windows AV/indexer) that rechecks the preimage before every
//!    attempt, then mark complete or fail closed with the job left pending for
//!    startup replay.
//!
//! Each boundary has a named fault point so a crash-injection test can prove the
//! recovery contract by reopening and replaying.
//!
//! **Stage, then place.** No filesystem offers a content compare-and-swap,
//! so another program can write the target after step 4 read it. An ordinary
//! write or delete therefore never renames over the target or unlinks it:
//!
//! - One rename moves whatever is at the target name into the workspace's
//!   staging directory, `.dohc/engine/displaced`, under a name that spells
//!   the job id. No row is written first: recovery finds a staged file by
//!   scanning that directory and learns its job from the name. A file
//!   another program renamed over the target after the check moves with it,
//!   and bytes written in place move with the file they were written to.
//! - A write renames its temp into the empty name at once, without replacing.
//!   The target name is empty only between those two renames. If a program
//!   created the name in between, its file stays and the job conflicts.
//! - Then the staged file is read. It is known only when it holds the
//!   preimage or the job's own content and the store holds that blob. Any
//!   other stored blob, such as an older head `git checkout` restored, is an
//!   outside change, and so is a preimage the store never had, which a version
//!   switch can probe from disk. An empty file needs no blob but is known only
//!   against an empty preimage: a writer that truncated the file is still
//!   writing. On Windows a file another handle still has open for writing is
//!   never known. A version switch does not move such a file: its job waits
//!   until the file closes.
//! - A known POSIX file gets an ordinary retained row before the job ends.
//!   Recovery rebuilds lost rows from staged names. Windows deletes it while
//!   inspection denies write sharing. Any
//!   other file first gets an `open` row in `materialization_displacements`,
//!   in a commit that syncs the WAL, and then goes back: the job's content
//!   moves aside to the conflict sibling, the staged file returns to its
//!   path, where capture records it like any outside edit, and the job
//!   conflicts. The file stays staged, with its row `kept` as evidence, only
//!   when a program created the target meanwhile.
//! - Replay resolves staged files and open rows together, newest first by
//!   job creation time and reserved sequence, including other jobs for the
//!   same path. A write whose temp is still beside an empty target never placed its
//!   content, so its staged file goes back. Any other staged file is judged
//!   like a finished replace and never brings back a file the store holds. A
//!   staged file no job identifies stays, kept. A file a replace could not
//!   return is tried again whenever the actor is asked to confirm that path is
//!   gone.
//!
//! Windows has no atomic exchange, so the same renames run on every platform
//! and share one recovery path. The actor applies capture's and the desktop's
//! absence-driven deletes only after confirming the absence on its own thread,
//! where materialization runs, so the engine never records the empty name as
//! a delete. POSIX originals stay reachable through retained rows. A worker
//! imports changed reads durably and restarts a 30-second quiet period. Linux
//! probes a read lease before release. Where a lease can be taken and the file
//! has one name, a writable descriptor keeps the original. Unsupported leases
//! (including another owner) use the quiet period. Multiple names allow the
//! staged name to be released because another name still reaches the inode.
//! On macOS, a descriptor write more than 30 seconds after the last observed
//! change can land in an inode whose staged name has been released.
//!
//! An original above MAX_MATERIALIZE_BYTES becomes an unreadable kept copy;
//! its complete source stays reachable instead of importing a truncated read.
//!
//! Cross-volume targets stage beside the target under `.dohc-write-`, with a
//! FULL location row before the rename. If sibling staging cannot be created,
//! the checked replacement fallback remains and records `no-atomic-placement`.
//! POSIX drives without exclusive rename or hard links have the same limit:
//! a concurrent name replacement after the check can be lost. Windows uses
//! MoveFileExW without replacement when hard links are unavailable.
//! Secret paths retain their single bound replacement and are excluded.
//!
//! On Windows a staged file keeps its own DACL through the rename, so each
//! staging folder is private on its own and a file that stays staged is made
//! private after its DACL is saved. It gets that DACL back before it leaves.
//! A file with other names, or that another account owns, is left as it is.
//! `staged_dacl` describes the moments a file is still open as before.
//!
//! These guarantees cover process crashes. Power-loss protection follows the
//! flush policy: every flush persists its file before the commits after it.
//! On Apple silicon a file on the database's device takes a barrier, and the
//! actor drains the drive once before it replies. Durable displacement reads
//! are not yet document observations, so the product does not promise to keep
//! every outside version read.
//!
//! Every materialization first canonicalizes the workspace root, then rejects
//! symlinks/reparse points in each existing below-root target component.
//! Ordinary writes create missing parents one component at a time through that
//! same walk. Directories above the workspace root are intentionally outside
//! this validation, and ordinary name-based operations retain the single-user
//! rename-TOCTOU assumption.
//!
//! Secret plaintext uses a stronger path-binding rule after the shared walk.
//! Unix pins the workspace root and target parent with `openat2`/`openat`, then
//! creates, reads, unlinks, renames, and syncs relative to that parent
//! descriptor. Windows validates and retains non-delete-shared handles for the
//! root and every below-root target ancestor until the name-based replace
//! completes. Its single rename keeps the check-to-replace race; the
//! ancestor-redirection race is closed.

use crate::bounds::{MAX_CAPTURE_BINARY_BYTES, MAX_CAPTURE_SECRET_BYTES, MAX_CAPTURE_TEXT_BYTES};
use crate::floor::{is_excluded_file, path_collision_key};
use crate::media::{is_text_media_type, media_type_for_path};
use crate::policy::{
    MAX_CANONICAL_WORKSPACE_PATH_BYTES, PathClassification, classify_engine_file_path,
    classify_engine_file_path_normalized,
};
use dohc_engine_storage::{
    Displacement, DisplacementResolution, DisplacementSpec, DisplacementState, EngineStore,
    FaultInjector, FaultPoint, JobStatus, MAX_ORDINARY_FILE_BYTES, MaterializationJob,
    MaterializationOperation, Preimage, StorageError, hex_sha256,
};
use std::ffi::OsStr;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

mod prepared;
#[cfg(windows)]
pub mod private_draft;
#[cfg(windows)]
mod protected_pull;
mod pull;
use dohc_engine_storage::materialize::{is_checked_pull, is_private_pull, is_pull_projection};
#[cfg(windows)]
pub use protected_pull::{clear_protected_staging, place_protected_pull};
pub use pull::{PullOriginal, materialize_checked_pull, pull_target_held};
#[cfg(windows)]
mod readonly_link;
#[cfg(windows)]
mod staged_dacl;
pub use prepared::{PendingTemp, PreparedTemps, disk_identity};

#[cfg(not(windows))]
mod staged_dacl {
    use super::{EngineStore, MaterializeError};
    use std::path::{Path, PathBuf};

    pub(super) fn leave(
        _: &EngineStore,
        _: &Path,
        _: i64,
        leave: impl FnOnce() -> Result<bool, MaterializeError>,
    ) -> Result<bool, MaterializeError> {
        leave()
    }

    pub(super) fn keep_all_private(
        _: &EngineStore,
        _: &[PathBuf],
        _: i64,
    ) -> Result<(), MaterializeError> {
        Ok(())
    }

    pub(super) fn saved_in(_: &EngineStore, _: &Path) -> Result<bool, MaterializeError> {
        Ok(false)
    }

    pub(super) fn forget_folder(_: &EngineStore, _: &Path) -> Result<(), MaterializeError> {
        Ok(())
    }
}

#[cfg(windows)]
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

/// Maximum bytes the pipeline will materialize or read back for comparison. A
/// job's content came from a bounded blob; the on-disk comparison read is
/// bounded the same way so a giant external file cannot blow memory.
pub use dohc_engine_storage::MAX_MATERIALIZE_BYTES;

/// The normative maximum atomic-replace attempts before failing closed.
/// Re-exported from storage so both halves share one constant.
pub const MAX_REPLACE_ATTEMPTS: u32 = dohc_engine_storage::MAX_REPLACE_ATTEMPTS;

/// A per-OS flush policy: which files a job flushes. The store decides how
/// ([`EngineStore::flush_before_commits`]). On Windows the parent directory
/// sync is a no-op because `std` has no portable directory sync there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DurabilityPolicy {
    pub fsync_file: bool,
    pub fsync_parent_dir: bool,
}

impl DurabilityPolicy {
    /// The production per-OS policy: fsync the temp file everywhere; fsync the
    /// parent directory on POSIX (durable rename), best-effort/no-op on Windows.
    pub fn per_os() -> Self {
        DurabilityPolicy {
            fsync_file: true,
            fsync_parent_dir: cfg!(unix),
        }
    }

    /// No flushing — for fast tests that assert logical recovery, not the OS
    /// durability floor.
    pub fn none() -> Self {
        DurabilityPolicy {
            fsync_file: false,
            fsync_parent_dir: false,
        }
    }
}

/// The two renames of an ordinary replace, as a seam so tests can inject
/// sharing violations and racing writers at the moment each one runs. Each
/// step claims its destination without replacing an existing entry.
pub trait AtomicReplacer: Send + Sync {
    /// Move `target` to the unused name reserved by the staging allocator.
    /// Never emulate this with link/unlink: a writer can replace the source
    /// between those operations.
    fn displace(&self, target: &Path, displaced: &Path) -> std::io::Result<()> {
        // The actor owns staging and selected an unused name before this call.
        // A plain rename preserves attributes and works without NOREPLACE support.
        std::fs::rename(target, displaced)
    }

    /// Move `incoming` to `target` only while nothing exists at `target`.
    /// Fails with [`ErrorKind::AlreadyExists`] otherwise. Reports which
    /// rename it used, so a workspace whose drive falls back to a
    /// check-then-rename can say so.
    fn place(&self, incoming: &Path, target: &Path) -> std::io::Result<Placement> {
        rename_no_replace(incoming, target)
    }

    /// Secret writes supply the only replacement operation they may execute:
    /// one bound to the pinned parent directory. Specialized test replacers
    /// may return an injected error or wrap this operation.
    #[doc(hidden)]
    fn try_replace_secret(
        &self,
        _from: &Path,
        _to: &Path,
        pinned_replace: &mut dyn FnMut() -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        pinned_replace()
    }
}

/// The error of a check-then-rename's rename, which may have taken effect
/// before it failed (a network filesystem can report a rename it did as
/// failed). It carries the fallback on the error, so the placement still
/// records the limit. The wrapping `io::Error` keeps the original kind.
#[derive(Debug)]
pub struct CheckThenRenameFailed(pub std::io::Error);

impl CheckThenRenameFailed {
    /// Wrap a fallback rename's error, keeping its kind.
    pub fn wrap(err: std::io::Error) -> std::io::Error {
        std::io::Error::new(err.kind(), CheckThenRenameFailed(err))
    }

    fn is(err: &std::io::Error) -> bool {
        err.get_ref()
            .is_some_and(|inner| inner.is::<CheckThenRenameFailed>())
    }
}

impl std::fmt::Display for CheckThenRenameFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "check-then-rename failed: {}", self.0)
    }
}

impl std::error::Error for CheckThenRenameFailed {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        Some(&self.0)
    }
}

/// Which rename placed a file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placement {
    /// A rename that refuses, atomically, to replace an existing file.
    Atomic,
    /// A rename after an absence check, on a filesystem with neither an
    /// exclusive rename nor hard links. A file another program creates
    /// between the check and the rename is lost.
    CheckThenRename,
}

/// The production replacer, using the trait's own steps.
#[derive(Debug, Clone, Copy, Default)]
pub struct StdReplacer;

impl AtomicReplacer for StdReplacer {}

/// Rename `incoming` to `target` without replacing an existing entry.
///
/// Windows claims the target with a hard link, then removes the incoming name.
/// Read-only links use the standard library's ignore-readonly deletion. If a
/// drive refuses it, cleanup journals attributes before temporarily clearing them.
/// Filesystems without hard links use an exclusive MoveFileExW rename.
///
/// Linux and macOS ask the kernel for an exclusive rename. Other Unix
/// systems, and filesystems that refuse the flag, claim the name with a hard
/// link and then remove the incoming name. A Unix filesystem that supports
/// neither (some SMB and FUSE mounts, or FAT on a kernel without the flag;
/// Linux 6.x FAT and exFAT accept it) falls back to a rename
/// after an absence check, which a file another program creates in between
/// can lose, and reports [`Placement::CheckThenRename`].
#[cfg(windows)]
fn rename_no_replace(incoming: &Path, target: &Path) -> std::io::Result<Placement> {
    readonly_link::recover_one(incoming, target)?;
    match std::fs::hard_link(incoming, target) {
        Ok(()) => {}
        Err(err) if hard_links_unsupported(&err) => {
            return move_file_no_replace(incoming, target).map(|()| Placement::Atomic);
        }
        Err(err)
            if err.kind() == ErrorKind::AlreadyExists && placement_is_linked(incoming, target)? => {
        }
        Err(err) => return Err(err),
    }
    // A retry can find the target already claimed. It must finish the unlink
    // before recovery may discard the row that owns the staging name.
    remove_placement_link(incoming, target)?;
    Ok(Placement::Atomic)
}

#[cfg(windows)]
fn placement_is_linked(incoming: &Path, target: &Path) -> std::io::Result<bool> {
    for path in [incoming, target] {
        let metadata = match std::fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(false),
            Err(err) => return Err(err),
        };
        if !metadata.is_file() || metadata_is_reparse_point(&metadata) {
            return Ok(false);
        }
    }
    same_file::is_same_file(incoming, target)
}

#[cfg(windows)]
fn remove_placement_link(incoming: &Path, target: &Path) -> std::io::Result<()> {
    // Rust 1.96.1's unlink opens this name with DELETE access, then calls
    // SetFileInformationByHandle(FileDispositionInfoEx) with DELETE,
    // POSIX_SEMANTICS and IGNORE_READONLY_ATTRIBUTE on access denied.
    // It preserves the original access-denied error if that API is unsupported.
    match std::fs::remove_file(incoming) {
        Ok(()) => return Ok(()),
        Err(err) if err.kind() == ErrorKind::PermissionDenied => {
            if !std::fs::symlink_metadata(incoming)?
                .permissions()
                .readonly()
            {
                return Err(err);
            }
        }
        Err(err) => return Err(err),
    }
    readonly_link::remove(incoming, target, || std::fs::remove_file(incoming))
}

#[cfg(windows)]
fn hard_links_unsupported(err: &std::io::Error) -> bool {
    err.kind() == ErrorKind::Unsupported || matches!(err.raw_os_error(), Some(1 | 50))
}

#[cfg(not(windows))]
fn check_then_rename(incoming: &Path, target: &Path) -> std::io::Result<Placement> {
    match std::fs::symlink_metadata(target) {
        Ok(_) => Err(std::io::Error::from(ErrorKind::AlreadyExists)),
        Err(err) if err.kind() == ErrorKind::NotFound => {
            std::fs::rename(incoming, target).map_err(CheckThenRenameFailed::wrap)?;
            Ok(Placement::CheckThenRename)
        }
        Err(err) => Err(err),
    }
}

#[cfg(not(windows))]
fn rename_no_replace(incoming: &Path, target: &Path) -> std::io::Result<Placement> {
    match rename_no_replace_atomic(incoming, target) {
        Ok(()) => Ok(Placement::Atomic),
        Err(err) if err.kind() == ErrorKind::Unsupported => check_then_rename(incoming, target),
        Err(err) => Err(err),
    }
}

/// The atomic half of [`rename_no_replace`]: [`ErrorKind::Unsupported`]
/// when the filesystem has neither an exclusive rename nor hard links.
#[cfg(not(windows))]
fn rename_no_replace_atomic(incoming: &Path, target: &Path) -> std::io::Result<()> {
    match move_file_no_replace(incoming, target) {
        Err(err) if err.kind() == ErrorKind::Unsupported => {}
        result => return result,
    }
    match std::fs::hard_link(incoming, target) {
        Ok(()) => {
            // The target name is claimed; a leftover incoming name is only a
            // second name for the same file, under the ignored write prefix.
            let _ = std::fs::remove_file(incoming);
            Ok(())
        }
        Err(err) if hard_links_unsupported(&err) => Err(std::io::Error::new(
            ErrorKind::Unsupported,
            "this filesystem has no rename that refuses to replace",
        )),
        Err(err) => Err(err),
    }
}

/// Rename a visible file to an empty name in one kernel operation that
/// refuses to replace, so bytes another program writes at either name are
/// never lost: a writer that opens the source name after the rename makes a
/// new file, and a file that appears at the target first stays.
///
/// Answers [`ErrorKind::Unsupported`] wherever no such rename exists, and the
/// caller stages the file and places a private copy instead. Some SMB and
/// FUSE mounts refuse the exclusive rename flag. Windows uses the safe
/// MoveFileExW wrapper without replacement or cross-volume copying. This never
/// claims the target through a hard link from the visible source, as
/// [`AtomicReplacer::place`] may for a private staged name: a program writing
/// into the source between link and unlink would write into the destination.
pub fn move_file_no_replace(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
    {
        use rustix::fs::{CWD, RenameFlags, renameat_with};
        exclusive_move_result(renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE))
    }
    #[cfg(windows)]
    {
        dohc_windows_files::move_file_no_replace(from, to)
    }
    #[cfg(not(any(
        windows,
        target_os = "linux",
        target_os = "android",
        target_vendor = "apple"
    )))]
    {
        let _ = (from, to);
        Err(std::io::Error::new(
            ErrorKind::Unsupported,
            "this platform has no rename that refuses to replace",
        ))
    }
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
fn exclusive_move_result(result: Result<(), rustix::io::Errno>) -> std::io::Result<()> {
    use rustix::io::Errno;
    match result {
        Ok(()) => Ok(()),
        Err(err)
            if err == Errno::INVAL
                || err == Errno::NOSYS
                || err == Errno::NOTSUP
                || err == Errno::OPNOTSUPP =>
        {
            Err(std::io::Error::new(
                ErrorKind::Unsupported,
                "this filesystem has no rename that refuses to replace",
            ))
        }
        Err(err) => Err(err.into()),
    }
}

#[cfg(not(windows))]
fn hard_links_unsupported(err: &std::io::Error) -> bool {
    use rustix::io::Errno;
    err.kind() == ErrorKind::Unsupported
        || err.raw_os_error().is_some_and(|code| {
            let errno = Errno::from_raw_os_error(code);
            errno == Errno::PERM || errno == Errno::NOTSUP || errno == Errno::OPNOTSUPP
        })
}

/// The delay schedule between bounded atomic-replace retries. Injectable so
/// tests stay fast (no real sleep) while production absorbs the tens-of-ms
/// window a real Windows AV/indexer sharing violation holds a handle.
pub trait ReplaceBackoff: Send + Sync {
    /// Wait before retrying after `failed_attempt` (1-indexed) failed with a
    /// transient sharing violation.
    fn wait_before_retry(&self, failed_attempt: u32);
}

/// Exponential backoff delay: base 10 ms doubled per failed attempt, capped at
/// 200 ms. Pure so the schedule is unit-testable without sleeping.
pub fn backoff_delay(failed_attempt: u32) -> Duration {
    const BASE_MS: u64 = 10;
    const CAP_MS: u64 = 200;
    let shift = failed_attempt.saturating_sub(1).min(20);
    let ms = BASE_MS.saturating_mul(1u64 << shift).min(CAP_MS);
    Duration::from_millis(ms)
}

/// Production backoff: really sleeps [`backoff_delay`] so a transient sharing
/// violation (tens of ms) is actually absorbed rather than burned through in
/// microseconds.
#[derive(Debug, Clone, Copy, Default)]
pub struct StdBackoff;

impl ReplaceBackoff for StdBackoff {
    fn wait_before_retry(&self, failed_attempt: u32) {
        std::thread::sleep(backoff_delay(failed_attempt));
    }
}

/// No-wait backoff for tests that assert logical retry behavior, not timing.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoBackoff;

impl ReplaceBackoff for NoBackoff {
    fn wait_before_retry(&self, _failed_attempt: u32) {}
}

/// The terminal outcome of one job.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JobOutcome {
    /// A capture hold protects this target. The intent stays pending without
    /// placement or conflict compensation until the hold is resolved.
    Parked,
    /// Written and marked complete.
    Completed,
    /// The target already equalled the desired content (idempotent replay); no
    /// write performed, marked complete.
    AlreadyMaterialized,
    /// A newer generation was already materialized at this path; this job is
    /// superseded and marked complete without regressing the path to older
    /// content.
    Superseded,
    /// Newer external content was found at revalidation; preserved-both, marked
    /// conflict, target not overwritten.
    Conflict,
    /// An ordinary target operation encountered a symlink/reparse point,
    /// including in target ancestry or a predictable sibling. The job stays
    /// pending (no DB mark) so it retries once containment is restored, and the
    /// batch continues — one blocked path must not stall every other path's
    /// materialization.
    Blocked,
    /// A crash fault fired at this named point; the job is left as-is for
    /// startup replay. Durability is proven by reopening.
    Crashed(FaultPoint),
}

/// The ownership-aware disk state used to plan an active-version projection.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectionTargetState {
    Absent,
    Text { sha256: String },
    Binary { sha256: String },
    UntrackedContent,
    Unreadable,
}

/// Whether a projection path follows the ordinary text/binary policy or the
/// secret store's text-only policy.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProjectionTargetKind {
    Plaintext,
    /// Plaintext that reads as content past the binary capture cap. A caller
    /// that would replace whatever it reads may use this only for a file
    /// tracked at that size, because no History holds any other.
    LargeFile,
    Secret,
}

/// Metadata-only proof for rechecking a hashed projection under a write lock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProjectionTargetStamp {
    Absent,
    File {
        byte_length: u64,
        modified: std::time::SystemTime,
    },
    Unavailable,
}

/// A projection probe bound to one canonical workspace root.
pub struct ProjectionProbe {
    pub(crate) root: PathBuf,
}

impl ProjectionProbe {
    pub fn new(root: &Path) -> std::io::Result<Self> {
        Ok(Self {
            root: std::fs::canonicalize(root)?,
        })
    }
    pub fn stamp(&self, rel: &str) -> ProjectionTargetStamp {
        projection_target_stamp_in(&self.root, rel)
    }
    pub fn probe(&self, rel: &str, kind: ProjectionTargetKind) -> ProjectionTargetState {
        probe_projection_target_in(&self.root, rel, kind)
    }
    pub fn stored_under_other_spelling(&self, rel: &str) -> bool {
        crate::reconcile::stored_spelling_in(&self.root, rel).is_some()
    }
    /// Which file `rel` names, without opening its content.
    pub fn file_identity(&self, rel: &str) -> Option<crate::FileIdentity> {
        crate::FileIdentity::below(&self.root)(rel)
    }
    /// [`crate::may_share_entry`] below this root.
    pub fn may_share_entry(&self, a: &str, b: &str) -> bool {
        crate::reconcile::may_share_entry_in(&self.root, &self.root.join(a), &self.root.join(b))
    }
}

pub fn projection_target_stamp(root: &Path, rel: &str) -> ProjectionTargetStamp {
    let Ok(root) = std::fs::canonicalize(root) else {
        return ProjectionTargetStamp::Unavailable;
    };
    projection_target_stamp_in(&root, rel)
}

fn projection_target_stamp_in(root: &Path, rel: &str) -> ProjectionTargetStamp {
    let Ok(target) = resolve_target(root, rel) else {
        return ProjectionTargetStamp::Unavailable;
    };
    if !matches!(projection_has_file_ancestor(root, &target), Ok(false))
        || !existing_ancestor_is_contained(root, &target)
    {
        return ProjectionTargetStamp::Unavailable;
    }
    match std::fs::symlink_metadata(target) {
        Err(e) if e.kind() == ErrorKind::NotFound => ProjectionTargetStamp::Absent,
        Ok(m) if m.file_type().is_file() && !m.file_type().is_symlink() => match m.modified() {
            Ok(modified) => ProjectionTargetStamp::File {
                byte_length: m.len(),
                modified,
            },
            Err(_) => ProjectionTargetStamp::Unavailable,
        },
        _ => ProjectionTargetStamp::Unavailable,
    }
}

/// Read a prospective projection target without treating foreign or
/// transiently unreadable content as an overwrite preimage.
pub fn probe_projection_target(
    root: &Path,
    rel: &str,
    kind: ProjectionTargetKind,
) -> ProjectionTargetState {
    let canonical_root = match std::fs::canonicalize(root) {
        Ok(root) => root,
        Err(_) => return ProjectionTargetState::UntrackedContent,
    };
    probe_projection_target_in(&canonical_root, rel, kind)
}

fn probe_projection_target_in(
    canonical_root: &Path,
    rel: &str,
    kind: ProjectionTargetKind,
) -> ProjectionTargetState {
    let target = match resolve_target(canonical_root, rel) {
        Ok(target) => target,
        Err(_) => return ProjectionTargetState::UntrackedContent,
    };
    match projection_has_file_ancestor(canonical_root, &target) {
        Ok(true) => return ProjectionTargetState::Absent,
        Ok(false) => {}
        Err(_) => return ProjectionTargetState::UntrackedContent,
    }
    let metadata = match std::fs::symlink_metadata(&target) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return if existing_ancestor_is_contained(canonical_root, &target) {
                ProjectionTargetState::Absent
            } else {
                ProjectionTargetState::UntrackedContent
            };
        }
        Err(_) => return ProjectionTargetState::Unreadable,
    };
    if metadata.file_type().is_symlink() || !metadata.file_type().is_file() {
        return ProjectionTargetState::UntrackedContent;
    }
    if !existing_ancestor_is_contained(canonical_root, &target) {
        return ProjectionTargetState::UntrackedContent;
    }
    // A file over its cap reads untracked.
    let text_media = is_text_media_type(media_type_for_path(rel), rel);
    let cap = capture_cap(rel, kind);
    if metadata.len() > cap {
        return ProjectionTargetState::UntrackedContent;
    }
    let file = match std::fs::File::open(&target) {
        Ok(file) => file,
        Err(_) => return ProjectionTargetState::Unreadable,
    };
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    if file
        .take(cap.saturating_add(1))
        .read_to_end(&mut bytes)
        .is_err()
    {
        return ProjectionTargetState::Unreadable;
    }
    if bytes.len() as u64 > cap {
        return ProjectionTargetState::UntrackedContent;
    }
    let sha256 = hex_sha256(&bytes);
    match kind {
        ProjectionTargetKind::Secret => match String::from_utf8(bytes) {
            Ok(_) => ProjectionTargetState::Text { sha256 },
            Err(_) => ProjectionTargetState::UntrackedContent,
        },
        _ if !text_media => ProjectionTargetState::Binary { sha256 },
        ProjectionTargetKind::Plaintext | ProjectionTargetKind::LargeFile => {
            match String::from_utf8(bytes) {
                Ok(_) => ProjectionTargetState::Text { sha256 },
                Err(error) if error.as_bytes().len() as u64 <= MAX_CAPTURE_BINARY_BYTES => {
                    ProjectionTargetState::Binary { sha256 }
                }
                Err(_) => ProjectionTargetState::UntrackedContent,
            }
        }
    }
}

/// The size capture owns a file up to: text up to the text cap, anything else
/// up to the binary cap, or to the cap of a file tracked past it.
pub(crate) fn capture_cap(rel: &str, kind: ProjectionTargetKind) -> u64 {
    match kind {
        ProjectionTargetKind::Secret => MAX_CAPTURE_SECRET_BYTES,
        _ if is_text_media_type(media_type_for_path(rel), rel) => MAX_CAPTURE_TEXT_BYTES,
        ProjectionTargetKind::Plaintext => MAX_CAPTURE_BINARY_BYTES,
        ProjectionTargetKind::LargeFile => MAX_MATERIALIZE_BYTES as u64,
    }
}

/// A no-follow observation for publication recovery.
pub enum PublicationTarget {
    Absent,
    Bytes(Vec<u8>),
    /// A non-file target or a file larger than the bounded reader can retain.
    Untracked,
}

/// Read a publication target without following links or changing disk.
pub fn read_publication_target(
    root: &Path,
    rel: &str,
) -> Result<PublicationTarget, MaterializeError> {
    let root = std::fs::canonicalize(root).map_err(|error| MaterializeError::io(root, &error))?;
    let target = resolve_target(&root, rel)?;
    ensure_target_symlink_free(&root, &target)?;
    match read_current_no_follow(&target)? {
        CurrentTarget::Present(bytes) => Ok(PublicationTarget::Bytes(bytes)),
        CurrentTarget::Absent => Ok(PublicationTarget::Absent),
        CurrentTarget::Oversized => Ok(PublicationTarget::Untracked),
    }
}

/// Hash a write precondition without applying capture's text or binary caps.
pub fn write_precondition_sha256(
    root: &Path,
    rel: &str,
) -> Result<Option<String>, MaterializeError> {
    Ok(match read_publication_target(root, rel)? {
        PublicationTarget::Bytes(bytes) => Some(hex_sha256(&bytes)),
        PublicationTarget::Absent | PublicationTarget::Untracked => None,
    })
}

pub(crate) fn existing_ancestor_is_contained(root: &Path, target: &Path) -> bool {
    let mut candidate = Some(target);
    while let Some(path) = candidate {
        match std::fs::canonicalize(path) {
            Ok(canonical) => return canonical.starts_with(root),
            Err(error) if error.kind() == ErrorKind::NotFound => {
                candidate = path.parent();
            }
            Err(_) => return false,
        }
    }
    false
}

/// The result of executing one job.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobResult {
    pub job_id: String,
    pub outcome: JobOutcome,
}

/// A materialization-pipeline failure.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum MaterializeError {
    /// A durable storage step failed (blob read, job status update).
    #[error(transparent)]
    Storage(#[from] StorageError),
    /// A filesystem step failed for a non-transient reason.
    #[error("materialization io failed at {path}: {kind:?}")]
    Io {
        path: String,
        kind: ErrorKind,
        /// The OS error number, which tells EPERM from EACCES where `kind`
        /// cannot.
        raw_os_error: Option<i32>,
        /// See [`crate::privacy_denied`].
        privacy_denied: bool,
    },
    /// The job references a content blob that is not in the store — a corrupt
    /// job (the enqueue should have committed the blob in the same txn).
    #[error("job {job_id} references missing blob {sha256}")]
    MissingBlob { job_id: String, sha256: String },
    /// The target path escapes the workspace root, is absolute, or is on the
    /// path floor — never materialize outside the tree or into engine scratch.
    #[error("job target path is not a safe workspace-relative path")]
    UnsafeTargetPath,
    /// The target or a below-root ancestor is a symlink/reparse point; refusing
    /// to materialize through it.
    #[error("job target path contains a symlink; refusing materialization")]
    SymlinkTarget,
    /// A secret target exists but cannot safely be compared or replaced (for
    /// example, it is a directory or special file). The job remains pending.
    #[error("secret materialization target is not a bounded regular file")]
    BlockedTarget,
    /// Another save followed the caller's check of the file being replaced.
    #[error("the file changed before it could be replaced")]
    StaleTarget,
    /// The atomic replace exhausted its bounded retry budget on transient
    /// sharing violations; the job is left pending for startup replay.
    #[error("atomic replace exhausted {MAX_REPLACE_ATTEMPTS} attempts (file locked)")]
    FileLocked,
    /// Recovery cannot enumerate staged files. Replacements stay pending.
    #[error("file recovery is unavailable")]
    RecoveryUnavailable,
    /// The content or an on-disk file exceeded the materialization byte cap.
    #[error("materialization content {actual} bytes exceeds the cap")]
    TooLarge { actual: usize },
    /// The volume gave a new temp ACL entries, so neither a secret nor a
    /// file's own access could be kept. The write is refused like an io
    /// failure.
    #[error(
        "this volume adds sharing permissions to new files, so dohc can't keep this file private"
    )]
    VolumeSharesNewFiles,
    /// The file being replaced has access of its own that dohc couldn't
    /// read, so the new version can't keep it. Nothing is written.
    #[error("dohc couldn't read this file's permissions, so it didn't replace the file")]
    PermissionsNotKept,
}

impl MaterializeError {
    pub(super) fn io(path: &Path, err: &std::io::Error) -> Self {
        MaterializeError::Io {
            path: path.to_string_lossy().into_owned(),
            kind: err.kind(),
            raw_os_error: err.raw_os_error(),
            privacy_denied: crate::privacy_denied(err, path),
        }
    }

    /// The stable machine code (kebab-case).
    pub fn code(&self) -> &'static str {
        match self {
            MaterializeError::Storage(e) => e.code(),
            MaterializeError::Io {
                privacy_denied: true,
                ..
            } => crate::PRIVACY_DENIED,
            MaterializeError::Io { .. } => "materialize-io",
            MaterializeError::MissingBlob { .. } => "missing-blob",
            MaterializeError::UnsafeTargetPath => "unsafe-target-path",
            MaterializeError::SymlinkTarget => "symlink-target",
            MaterializeError::BlockedTarget => "blocked-target",
            MaterializeError::StaleTarget => "conflict-stale-target",
            MaterializeError::FileLocked => "file-locked",
            MaterializeError::RecoveryUnavailable => "recovery-unavailable",
            MaterializeError::TooLarge { .. } => "materialize-too-large",
            MaterializeError::VolumeSharesNewFiles => "volume-shares-new-files",
            MaterializeError::PermissionsNotKept => "permissions-not-kept",
        }
    }
}

#[cfg(feature = "fault-injection")]
#[inline]
fn should_crash(faults: &dyn FaultInjector, point: FaultPoint) -> bool {
    faults.poll(point) == dohc_engine_storage::FaultAction::Crash
}

#[cfg(not(feature = "fault-injection"))]
#[inline(always)]
fn should_crash(_faults: &dyn FaultInjector, _point: FaultPoint) -> bool {
    false
}

/// Shared execution settings for a materialization attempt or pending-job batch.
/// The caller supplies the timestamp and owns the replacement and fault seams.
#[derive(Clone, Copy)]
pub struct MaterializeOptions<'a> {
    pub policy: DurabilityPolicy,
    pub replacer: &'a dyn AtomicReplacer,
    pub backoff: &'a dyn ReplaceBackoff,
    pub now_ms: i64,
    pub faults: &'a dyn FaultInjector,
    /// A snapshot valid for this serialized writer operation. Other callers
    /// check the durable hold at each placement boundary.
    pub holds: Option<&'a PlacementHolds>,
}

/// A held file's source head, never the refused outside observation.
pub struct PlacementHold {
    pub source_version_id: String,
    pub preimage: Preimage,
}

/// One indexed workspace read, reused throughout a serialized placement batch.
pub struct PlacementHolds {
    workspace_id: String,
    paths: std::collections::HashMap<String, PlacementHold>,
    case_aliases: std::collections::HashMap<String, String>,
}

impl PlacementHolds {
    pub fn load(store: &EngineStore, workspace_id: &str) -> Result<Self, MaterializeError> {
        let paths = store.read_with(|conn| {
            let mut statement = conn
                .prepare_cached(
                    "SELECT h.path,h.source_version_id,CASE COALESCE(s.content_kind,'text') \
                 WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END \
                 FROM capture_file_holds h LEFT JOIN snapshots s \
                 ON s.workspace_id=h.workspace_id AND s.version_id=h.source_version_id \
                 AND s.object_id=h.object_id WHERE h.workspace_id=?1 ORDER BY h.path",
                )
                .map_err(StorageError::corrupt_public)?;
            statement
                .query_map([workspace_id], |row| {
                    let recorded: Option<String> = row.get(2)?;
                    Ok((
                        row.get::<_, String>(0)?,
                        PlacementHold {
                            source_version_id: row.get(1)?,
                            preimage: recorded.map_or(Preimage::Absent, Preimage::Present),
                        },
                    ))
                })
                .map_err(StorageError::corrupt_public)?
                .collect::<Result<std::collections::HashMap<_, _>, _>>()
                .map_err(StorageError::corrupt_public)
        })?;
        Ok(Self::from_paths(workspace_id, paths))
    }

    pub fn from_holds(
        workspace_id: &str,
        holds: &[dohc_engine_storage::capture_file_holds::CaptureFileHold],
    ) -> Self {
        Self::from_paths(
            workspace_id,
            holds
                .iter()
                .map(|hold| {
                    (
                        hold.path.clone(),
                        PlacementHold {
                            source_version_id: hold.source_version_id.clone(),
                            preimage: Preimage::Absent,
                        },
                    )
                })
                .collect(),
        )
    }

    fn from_paths(
        workspace_id: &str,
        paths: std::collections::HashMap<String, PlacementHold>,
    ) -> Self {
        let case_aliases = paths
            .keys()
            .map(|path| (path_collision_key(path), path.clone()))
            .collect();
        Self {
            workspace_id: workspace_id.to_owned(),
            paths,
            case_aliases,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.paths.is_empty()
    }
    pub fn entries(&self) -> impl Iterator<Item = (&str, &PlacementHold)> {
        self.paths.iter().map(|(path, hold)| (path.as_str(), hold))
    }

    /// Lexical checks never resolve or read the outside file. Case and
    /// normalization aliases deliberately over-park distinct paths on
    /// case-sensitive volumes.
    pub fn get(&self, path: &str) -> Option<(&str, &PlacementHold)> {
        if let Some((path, hold)) = self.paths.get_key_value(path) {
            return Some((path, hold));
        }
        if self.is_empty() {
            return None;
        }
        let stored = self.case_aliases.get(&path_collision_key(path))?;
        self.paths
            .get_key_value(stored)
            .map(|(path, hold)| (path.as_str(), hold))
    }

    pub fn ancestor(&self, mut path: &str) -> Option<(&str, &PlacementHold)> {
        if self.is_empty() {
            return None;
        }
        while let Some((parent, _)) = path.rsplit_once('/') {
            if let Some(held) = self.get(parent) {
                return Some(held);
            }
            path = parent;
        }
        None
    }

    pub fn blocks(&self, path: &str) -> bool {
        self.get(path).or_else(|| self.ancestor(path)).is_some()
    }

    #[cfg(windows)]
    fn resolved(&self, root: &Path, target: &Path) -> Result<bool, MaterializeError> {
        let path = target
            .strip_prefix(root)
            .map_err(|_| MaterializeError::UnsafeTargetPath)?
            .to_string_lossy()
            .replace('\\', "/");
        Ok(self.blocks(&path))
    }
}

fn require_materialization_owner(store: &EngineStore) -> Result<(), MaterializeError> {
    if store.is_passive() {
        return Err(StorageError::InvalidInput {
            reason: "passive store cannot materialize",
        }
        .into());
    }
    Ok(())
}

/// Execute every pending job (oldest first), after resolving every
/// displacement a crash left open. Stops at the first job that crashes
/// (simulating process death), returning the results accumulated so far; the
/// remaining jobs stay pending and are replayed on the next call.
pub fn run_pending_jobs(
    store: &EngineStore,
    root: &Path,
    options: &MaterializeOptions<'_>,
) -> Result<Vec<JobResult>, MaterializeError> {
    if store.is_passive() {
        return Ok(Vec::new());
    }
    recover_displacements(store, root, None, options)?;
    let jobs = store.list_pending_materialization_jobs()?;
    let mut results = Vec::with_capacity(jobs.len());
    for job in jobs {
        let outcome = materialize_one(store, root, &job, options)?;
        let crashed = matches!(outcome, JobOutcome::Crashed(_));
        results.push(JobResult {
            job_id: job.job_id,
            outcome,
        });
        if crashed {
            // A crashed process cleans nothing up; replay does.
            return Ok(results);
        }
    }
    Ok(results)
}

/// Execute a single job through the five durable steps.
pub fn materialize_one(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<JobOutcome, MaterializeError> {
    materialize_one_prepared(store, root, job, options, &PreparedTemps::default())
}

/// [`materialize_one`], placing the temp `prepared` holds for the job, if any,
/// instead of writing one.
pub fn materialize_one_prepared(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
    prepared: &PreparedTemps,
) -> Result<JobOutcome, MaterializeError> {
    match materialize_one_ordinary_prepared(store, root, job, options, prepared) {
        Err(MaterializeError::SymlinkTarget | MaterializeError::RecoveryUnavailable) => {
            Ok(JobOutcome::Blocked)
        }
        outcome => outcome,
    }
}

/// Execute an ordinary job, retaining the error that explains a blocked path.
/// Callers that manage a staged publication need that reason before deciding
/// whether to retain or discard it.
pub fn materialize_one_ordinary(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<JobOutcome, MaterializeError> {
    materialize_one_ordinary_prepared(store, root, job, options, &PreparedTemps::default())
}

/// [`materialize_one_ordinary`], placing the temp `prepared` holds for the
/// job, if any, instead of writing one.
pub fn materialize_one_ordinary_prepared(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
    prepared: &PreparedTemps,
) -> Result<JobOutcome, MaterializeError> {
    materialize_one_ordinary_with(store, root, job, options, false, prepared)
}

fn materialize_one_ordinary_with(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
    conflict_only: bool,
    prepared: &PreparedTemps,
) -> Result<JobOutcome, MaterializeError> {
    require_materialization_owner(store)?;
    let exclusive;
    let options = if is_pull_projection(&job.job_id) {
        exclusive = MaterializeOptions {
            replacer: &pull::Exclusive,
            ..*options
        };
        &exclusive
    } else {
        options
    };
    let result = materialize_one_inner(store, root, job, options, conflict_only, prepared);
    if matches!(&result, Ok(JobOutcome::Conflict))
        || matches!(&result, Err(error) if !matches!(error, MaterializeError::Storage(_)))
    {
        let kept = (|| {
            let root =
                std::fs::canonicalize(root).map_err(|err| MaterializeError::io(root, &err))?;
            let dir = job_staging_dir(store, &root, &job.job_id, false)?;
            staged_dacl::keep_all_private(store, &[dir], options.now_ms)
        })();
        if let Err(error) = kept {
            eprintln!("staged file privacy: {error}");
        }
    }
    if matches!(&result, Ok(outcome) if !matches!(outcome, JobOutcome::Crashed(_)))
        || matches!(
            &result,
            Err(MaterializeError::SymlinkTarget | MaterializeError::RecoveryUnavailable)
        )
    {
        let cleanup = (|| {
            if let Some(relative) = store.staging_location(&job.job_id)? {
                cleanup_staging_directory(store, root, &root.join(relative))?;
            }
            Ok::<_, MaterializeError>(())
        })();
        if let Err(error) = cleanup {
            eprintln!("materialization staging cleanup: {error}");
        }
    }
    result
}

fn placement_target(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<Option<(PathBuf, PathBuf)>, MaterializeError> {
    // Canonicalizing the root deliberately accepts aliases above (or at) the
    // workspace boundary. The component walk below owns only descendants.
    let canonical_root =
        std::fs::canonicalize(root).map_err(|err| MaterializeError::io(root, &err))?;
    let target = resolve_target(&canonical_root, &job.target_path)?;

    if placement_is_held(
        store,
        &canonical_root,
        &job.workspace_id,
        &job.target_path,
        Some(&target),
        options.holds,
    )? {
        return Ok(None);
    }
    Ok(Some((canonical_root, target)))
}

fn materialize_one_inner(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
    conflict_only: bool,
    prepared: &PreparedTemps,
) -> Result<JobOutcome, MaterializeError> {
    let MaterializeOptions { now_ms, faults, .. } = *options;
    // A job an older build queued for OS metadata the floor now excludes (an
    // old `.DS_Store`) has nothing to place. It ends as cancelled and reports no
    // further work, so no replay counts it as failed.
    if crate::floor::names_os_metadata(&job.target_path) {
        store.mark_materialization_cancelled(&job.job_id, now_ms)?;
        return Ok(JobOutcome::AlreadyMaterialized);
    }
    let Some((canonical_root, target)) = placement_target(store, root, job, options)? else {
        return Ok(JobOutcome::Parked);
    };

    // `materialize.after-job-commit`: the job row is durable but nothing is on
    // disk yet. A crash here leaves the job pending for startup replay.
    if should_crash(faults, FaultPoint::MaterializeAfterJobCommit) {
        return Ok(JobOutcome::Crashed(FaultPoint::MaterializeAfterJobCommit));
    }

    // An earlier run of this job may have stopped mid-replace. Resolve that
    // first, so every check below sees the target as it was or as it ended.
    // Bytes the store lacks that cannot return to their path make the job
    // conflict, so the person is told.
    let (mut staging, kept) =
        recover_job_displacements(store, &canonical_root, &target, job, options)?;
    if kept {
        prepared.discard(&job.job_id);
        store.mark_materialization_conflict(&job.job_id, now_ms)?;
        return Ok(JobOutcome::Conflict);
    }

    // Generation staleness gate: if a newer generation has already been
    // materialized at this path, this job is superseded — never regress the path
    // to older content (concurrent / out-of-order jobs). No-op; mark complete.
    // A keyed write's request records the supersession first, so a complete
    // job with no recorded outcome always reached disk.
    if !conflict_only
        && !job.job_id.starts_with("version-switch-")
        && let Some(done_gen) =
            store.max_completed_generation_for_path(&job.workspace_id, &job.target_path)?
        && done_gen > job.target_generation
    {
        if job.job_id.starts_with("ydoc-mat_") {
            store.mark_materialization_cancelled(&job.job_id, now_ms)?;
        } else {
            store.record_superseded_publication(job)?;
            store.mark_materialization_complete(&job.job_id, now_ms)?;
        }
        return Ok(JobOutcome::Superseded);
    }

    if job.operation == MaterializationOperation::Delete {
        return materialize_delete(store, &canonical_root, &mut staging, &target, job, options);
    }

    // Load the content blob (integrity-verified on read).
    let content = store
        .get_materialization_blob(&job.content_sha256)?
        .ok_or_else(|| MaterializeError::MissingBlob {
            job_id: job.job_id.clone(),
            sha256: job.content_sha256.clone(),
        })?;
    if content.len() > MAX_MATERIALIZE_BYTES {
        return Err(MaterializeError::TooLarge {
            actual: content.len(),
        });
    }
    materialize_ordinary_write(
        store,
        &canonical_root,
        if conflict_only {
            OrdinaryWritePlacement::ConflictSibling
        } else {
            OrdinaryWritePlacement::Target(&mut staging)
        },
        &target,
        job,
        &content,
        options,
        prepared,
    )
}

/// Preserve a stale write as the ordinary conflict sibling, without placing
/// its content at the target. The capture drain uses this after an outside
/// repair has already become the head.
pub fn materialize_write_conflict(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<JobOutcome, MaterializeError> {
    match materialize_one_ordinary_with(store, root, job, options, true, &PreparedTemps::default())
    {
        Err(MaterializeError::SymlinkTarget | MaterializeError::RecoveryUnavailable) => {
            Ok(JobOutcome::Blocked)
        }
        outcome => outcome,
    }
}

/// Execute a secret write through the same atomic-replace pipeline without
/// ever persisting plaintext in the content-blob table. Every secret job keeps
/// the preimage probed when it was queued, so an edit made since then
/// conflicts. Conflict handling never writes a plaintext `.conflict` sibling.
pub fn materialize_secret_one(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    plaintext: &[u8],
    options: &MaterializeOptions<'_>,
) -> Result<JobOutcome, MaterializeError> {
    materialize_secret_one_with_remover(
        store,
        root,
        job,
        plaintext,
        options,
        SecretParentGuard::remove_file,
    )
}

fn materialize_secret_one_with_remover(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    plaintext: &[u8],
    options: &MaterializeOptions<'_>,
    remove_temp: impl Fn(&SecretParentGuard, &OsStr, &Path) -> std::io::Result<()>,
) -> Result<JobOutcome, MaterializeError> {
    require_materialization_owner(store)?;
    let MaterializeOptions { now_ms, faults, .. } = *options;
    let Some((canonical_root, target)) = placement_target(store, root, job, options)? else {
        return Ok(JobOutcome::Parked);
    };
    ensure_target_symlink_free(&canonical_root, &target)?;
    if should_crash(faults, FaultPoint::MaterializeAfterJobCommit) {
        return Ok(JobOutcome::Crashed(FaultPoint::MaterializeAfterJobCommit));
    }
    if plaintext.len() > MAX_MATERIALIZE_BYTES {
        return Err(MaterializeError::TooLarge {
            actual: plaintext.len(),
        });
    }
    let current = read_current_no_follow(&target)?;
    if matches!(current, CurrentTarget::Oversized) {
        return Err(MaterializeError::BlockedTarget);
    }
    if let CurrentTarget::Present(bytes) = &current
        && hex_sha256(bytes) == hex_sha256(plaintext)
        && other_leaf_spelling(&target).is_none()
    {
        complete_secret_job_unrun(store, &canonical_root, job, now_ms)?;
        return Ok(JobOutcome::AlreadyMaterialized);
    }
    materialize_secret_write(
        store,
        &canonical_root,
        &target,
        job,
        plaintext,
        options,
        remove_temp,
    )
}

/// Mark a secret job complete without running it, as when a newer job for its
/// file replaces it. A stopped run of this job may have left its plaintext
/// temp beside the target, which only this job's own run would remove, so it
/// is removed first. If the temp can't be removed, the job stays pending. A
/// folder on the way that is now a file or a link holds no temp this job can
/// reach, so the job completes.
pub fn complete_secret_job_unrun(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    now_ms: i64,
) -> Result<(), MaterializeError> {
    require_materialization_owner(store)?;
    let canonical_root =
        std::fs::canonicalize(root).map_err(|err| MaterializeError::io(root, &err))?;
    match remove_secret_job_temp(&canonical_root, job) {
        Ok(())
        | Err(MaterializeError::SymlinkTarget)
        | Err(MaterializeError::Io {
            kind: ErrorKind::NotADirectory,
            ..
        }) => {}
        Err(err) => return Err(err),
    }
    store.mark_materialization_complete(&job.job_id, now_ms)?;
    Ok(())
}

fn remove_secret_job_temp(
    canonical_root: &Path,
    job: &MaterializationJob,
) -> Result<(), MaterializeError> {
    let target = resolve_target(canonical_root, &job.target_path)?;
    let parent_path = target.parent().ok_or(MaterializeError::UnsafeTargetPath)?;
    if let Some(parent) = SecretParentGuard::open_existing(canonical_root, &target, parent_path)? {
        let tmp = temp_sibling(&target, &job.job_id);
        let tmp_name = tmp.file_name().ok_or(MaterializeError::UnsafeTargetPath)?;
        match parent.remove_file(tmp_name, &tmp) {
            Ok(()) => {}
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) => return Err(MaterializeError::io(&tmp, &err)),
        }
    }
    Ok(())
}

/// Execute an active-version secret delete after the runtime has resolved the
/// versioned current tip. Unlike the generic pipeline, this deliberately has no
/// workspace-wide generation fence: generations from another version cannot
/// suppress deletion of the active disk projection. Every delete keeps the
/// preimage probed when it was queued, so an edit made since then conflicts.
/// A conflict emits no plaintext artifact.
/// Deletion does not use `options.replacer` or `options.backoff`.
pub fn materialize_secret_delete_one(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<JobOutcome, MaterializeError> {
    require_materialization_owner(store)?;
    let MaterializeOptions { faults, .. } = *options;
    let Some((canonical_root, target)) = placement_target(store, root, job, options)? else {
        return Ok(JobOutcome::Parked);
    };
    let absent = projection_has_file_ancestor(&canonical_root, &target)?;
    if should_crash(faults, FaultPoint::MaterializeAfterJobCommit) {
        return Ok(JobOutcome::Crashed(FaultPoint::MaterializeAfterJobCommit));
    }
    if absent {
        store.mark_materialization_complete(&job.job_id, options.now_ms)?;
        return Ok(JobOutcome::AlreadyMaterialized);
    }
    materialize_secret_delete(store, &canonical_root, &target, job, options)
}

fn materialize_secret_delete(
    store: &EngineStore,
    root: &Path,
    target: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<JobOutcome, MaterializeError> {
    let MaterializeOptions {
        policy,
        now_ms,
        faults,
        ..
    } = *options;
    match read_current_no_follow(target)? {
        CurrentTarget::Absent => {
            store.mark_materialization_complete(&job.job_id, now_ms)?;
            return Ok(JobOutcome::AlreadyMaterialized);
        }
        CurrentTarget::Present(_) => {}
        CurrentTarget::Oversized => return Err(MaterializeError::BlockedTarget),
    }
    if should_crash(faults, FaultPoint::MaterializeBeforePreimageRevalidate) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeBeforePreimageRevalidate,
        ));
    }
    let parent_path = target.parent().ok_or(MaterializeError::UnsafeTargetPath)?;
    let target_name = target
        .file_name()
        .ok_or(MaterializeError::UnsafeTargetPath)?;
    let Some(parent) = SecretParentGuard::open_existing(root, target, parent_path)? else {
        store.mark_materialization_complete(&job.job_id, now_ms)?;
        return Ok(JobOutcome::AlreadyMaterialized);
    };
    let current_now = parent.read_current(target_name, target)?;
    match &current_now {
        CurrentTarget::Absent => {
            store.mark_materialization_complete(&job.job_id, now_ms)?;
            return Ok(JobOutcome::AlreadyMaterialized);
        }
        CurrentTarget::Present(_) => {}
        CurrentTarget::Oversized => return Err(MaterializeError::BlockedTarget),
    }
    if !preimage_matches(&job.preimage, &current_now) {
        store.mark_materialization_conflict(&job.job_id, now_ms)?;
        return Ok(JobOutcome::Conflict);
    }
    parent
        .remove_file(target_name, target)
        .map_err(|err| MaterializeError::io(target, &err))?;
    parent.sync(store, policy)?;
    if should_crash(faults, FaultPoint::MaterializeAfterRenameBeforeComplete) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterRenameBeforeComplete,
        ));
    }
    store.mark_materialization_complete(&job.job_id, now_ms)?;
    Ok(JobOutcome::Completed)
}

struct SecretPlaintextTempCleanup<'a> {
    path: &'a Path,
    parent: &'a SecretParentGuard,
    name: &'a OsStr,
    armed: bool,
}

impl SecretPlaintextTempCleanup<'_> {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for SecretPlaintextTempCleanup<'_> {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.parent.remove_file(self.name, self.path);
        }
    }
}

fn materialize_secret_write(
    store: &EngineStore,
    root: &Path,
    target: &Path,
    job: &MaterializationJob,
    content: &[u8],
    options: &MaterializeOptions<'_>,
    remove_temp: impl Fn(&SecretParentGuard, &OsStr, &Path) -> std::io::Result<()>,
) -> Result<JobOutcome, MaterializeError> {
    let MaterializeOptions {
        policy,
        replacer,
        backoff,
        now_ms,
        faults,
        ..
    } = *options;
    // Ensure and pin the real parent directory. The write uses this same
    // directory object for create, revalidation, cleanup, rename, and fsync.
    let parent_path = target.parent().ok_or(MaterializeError::UnsafeTargetPath)?;
    let parent = SecretParentGuard::open_or_create(root, target, parent_path)?;

    // Step 2: sibling temp file, bounded, restrictive mode.
    let tmp = temp_sibling(target, &job.job_id);
    let tmp_name = tmp
        .file_name()
        .ok_or(MaterializeError::UnsafeTargetPath)?
        .to_os_string();
    let target_name = target
        .file_name()
        .ok_or(MaterializeError::UnsafeTargetPath)?
        .to_os_string();
    let temp_file = parent.write_temp(target, tmp_name.as_os_str(), &tmp, content)?;
    // A secret write never preserves a plaintext temp on a returned error.
    let mut secret_temp_cleanup = SecretPlaintextTempCleanup {
        path: &tmp,
        parent: &parent,
        name: tmp_name.as_os_str(),
        armed: true,
    };
    if should_crash(faults, FaultPoint::MaterializeAfterTempWrite) {
        secret_temp_cleanup.disarm();
        return Ok(JobOutcome::Crashed(FaultPoint::MaterializeAfterTempWrite));
    }

    // Step 3: flush the temp FILE per the per-OS durability policy. The parent
    // directory is synced after the rename (below), which is where the rename's
    // durability actually lives on POSIX.
    flush_temp_file(store, &temp_file, &tmp, policy)?;
    drop(temp_file);
    if should_crash(faults, FaultPoint::MaterializeAfterFlushBeforeRename) {
        secret_temp_cleanup.disarm();
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterFlushBeforeRename,
        ));
    }

    // Step 4: revalidate the preimage immediately before the replace. The fault
    // point fires first so a trace can mutate the target and prove we observe
    // the newer external content rather than clobbering it.
    if should_crash(faults, FaultPoint::MaterializeBeforePreimageRevalidate) {
        secret_temp_cleanup.disarm();
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeBeforePreimageRevalidate,
        ));
    }
    // This read and the rename below are not atomic. A secret write keeps the
    // check-to-replace window (see the module docs). Each retry checks the
    // preimage again after its backoff, including the final Windows
    // exhaustion reattempt.
    let mut validate_preimage = || {
        let current = parent.read_current(target_name.as_os_str(), target)?;
        if matches!(current, CurrentTarget::Oversized) {
            return Err(MaterializeError::BlockedTarget);
        }
        Ok(preimage_matches(&job.preimage, &current))
    };
    let replaced = replace_secret_with_bounded_retry(
        &parent,
        tmp_name.as_os_str(),
        target_name.as_os_str(),
        &tmp,
        target,
        replacer,
        backoff,
        &mut validate_preimage,
    )?;
    if !replaced {
        // Newer external content stays untouched. A secret conflict writes no
        // plaintext `.conflict` sibling, so the temp is removed instead.
        // Retry a transient failure here, before recording the terminal
        // outcome. Leave the job pending if cleanup still needs a later replay.
        let remove = || match remove_temp(&parent, &tmp_name, &tmp) {
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
            result => result,
        };
        remove()
            .or_else(|_| remove())
            .map_err(|err| MaterializeError::io(&tmp, &err))?;
        secret_temp_cleanup.disarm();
        store.mark_materialization_conflict(&job.job_id, now_ms)?;
        return Ok(JobOutcome::Conflict);
    }

    // Make the completed replace durable by syncing the parent directory
    // (POSIX), THEN mark complete — so a
    // crash can never leave the job marked complete over a non-durable rename.
    parent.sync(store, policy)?;
    if should_crash(faults, FaultPoint::MaterializeAfterRenameBeforeComplete) {
        secret_temp_cleanup.disarm();
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterRenameBeforeComplete,
        ));
    }
    store.mark_materialization_complete(&job.job_id, now_ms)?;
    secret_temp_cleanup.disarm();
    Ok(JobOutcome::Completed)
}

enum OrdinaryWritePlacement<'a> {
    Target(&'a mut Staging),
    ConflictSibling,
}

/// Write an ordinary job's content without overwriting bytes the preimage
/// check did not see (module docs, "Stage, then place").
#[allow(
    clippy::too_many_arguments,
    reason = "a prepared temp replaces the write and flush of steps 2 and 3"
)]
fn materialize_ordinary_write(
    store: &EngineStore,
    root: &Path,
    placement: OrdinaryWritePlacement<'_>,
    target: &Path,
    job: &MaterializationJob,
    content: &[u8],
    options: &MaterializeOptions<'_>,
    prepared: &PreparedTemps,
) -> Result<JobOutcome, MaterializeError> {
    let MaterializeOptions {
        policy,
        now_ms,
        faults,
        ..
    } = *options;
    // This single preflight gates every ordinary target read, temp write,
    // rename, cleanup, and directory open below. Missing parents are created
    // one component at a time; create_dir_all would silently traverse an
    // aliased intermediate. The ordinary entry boundary converts any symlink
    // refusal from this pipeline into a pending Blocked outcome, keeping the
    // batch running.
    prepare_target_parent_symlink_free(root, target)?;
    // Step 1 (idempotent replay): the target already equals the desired content.
    // The staging recheck reuses this read while the target's size and time
    // stay the same.
    let mut reads = TargetReads::default();
    let mut respelled = None;
    if matches!(placement, OrdinaryWritePlacement::Target(_))
        && let TargetHash::Sha(sha) = reads.read(target)?
    {
        if matches!(job.preimage, Preimage::Absent) {
            respelled = pending_respelled_delete(store, root, target, job, &sha)?;
        }
        if sha == job.content_sha256 && respelled.is_none() && other_leaf_spelling(target).is_none()
        {
            let stored = (cfg!(unix) && job.job_id.starts_with("version-switch-mat_"))
                .then(|| crate::reconcile::stored_spelling_in(root, &job.target_path))
                .flatten();
            let Some(stored) = stored else {
                prepared.discard(&job.job_id);
                store.mark_materialization_complete(&job.job_id, now_ms)?;
                return Ok(JobOutcome::AlreadyMaterialized);
            };
            if cfg!(target_os = "macos")
                && matches!(&job.preimage, Preimage::Present(expected) if *expected == sha)
            {
                if should_crash(faults, FaultPoint::MaterializeBeforePreimageRevalidate) {
                    return Ok(JobOutcome::Crashed(
                        FaultPoint::MaterializeBeforePreimageRevalidate,
                    ));
                }
                // No displaced copy will be checked. An editor can keep the
                // size and modification time, even when it saves new bytes.
                if reads.still_matches(target, &sha)?
                    && respell_in_place(&root.join(stored), target)?
                {
                    sync_parent_dir(store, target.parent(), policy)?;
                    if should_crash(faults, FaultPoint::MaterializeAfterRenameBeforeComplete) {
                        return Ok(JobOutcome::Crashed(
                            FaultPoint::MaterializeAfterRenameBeforeComplete,
                        ));
                    }
                    if reads.still_matches(target, &sha)? {
                        prepared.discard(&job.job_id);
                        store.mark_materialization_complete(&job.job_id, now_ms)?;
                        return Ok(JobOutcome::Completed);
                    }
                }
            }
        }
    }

    // Step 2: sibling temp file, bounded, with the target's permissions. A
    // secret path routed here still gets an owner-only temp.
    let tmp = temp_sibling(target, &job.job_id);
    let owner_only = crate::policy::normalized_path_is_secret(&job.target_path);
    let temp_file = if matches!(placement, OrdinaryWritePlacement::Target(_))
        && prepared.take(&job.job_id, &tmp, target)
    {
        None
    } else {
        Some(write_temp(target, &tmp, content, owner_only)?)
    };
    if should_crash(faults, FaultPoint::MaterializeAfterTempWrite) {
        // A crash here leaves an orphan temp; startup replay ignores it (temp is
        // never captured as user content: it lives under a `.dohc-write-` name
        // the path floor excludes) and re-runs the job.
        return Ok(JobOutcome::Crashed(FaultPoint::MaterializeAfterTempWrite));
    }

    // Step 3: flush the temp FILE per the per-OS durability policy. The parent
    // directory is synced after the renames, which is where their durability
    // lives on POSIX.
    if let Some(temp_file) = temp_file {
        flush_temp_file(store, &temp_file, &tmp, policy)?;
    }
    if should_crash(faults, FaultPoint::MaterializeAfterFlushBeforeRename) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterFlushBeforeRename,
        ));
    }

    // Steps 4 and 5. The fault point fires before the first revalidation so a
    // trace can mutate the target and prove we observe the newer external
    // content rather than clobbering it.
    if should_crash(faults, FaultPoint::MaterializeBeforePreimageRevalidate) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeBeforePreimageRevalidate,
        ));
    }
    let outcome = match placement {
        OrdinaryWritePlacement::Target(staging) => swap_in_temp(
            store,
            staging,
            target,
            &tmp,
            job,
            respelled.as_ref(),
            &mut reads,
            options,
        ),
        OrdinaryWritePlacement::ConflictSibling => {
            record_write_conflict(store, None, target, &tmp, job, options)
        }
    };
    if outcome.is_err() {
        let _ = std::fs::remove_file(&tmp); // best-effort cleanup
    }
    outcome
}

/// Give the file at `stored` the spelling of `target`, another name for the same
/// directory entry. A replacement would lose what History has no copy of, such
/// as a resource fork. A disk that can't change the spelling keeps the file as
/// it is: exFAT and FAT have no exclusive rename, and HFS+ stores one Unicode
/// form of a name. `false` when the file is gone.
fn respell_in_place(stored: &Path, target: &Path) -> Result<bool, MaterializeError> {
    match move_file_no_replace(stored, target) {
        Ok(()) => Ok(true),
        Err(err)
            if matches!(
                err.kind(),
                ErrorKind::Unsupported | ErrorKind::AlreadyExists
            ) =>
        {
            Ok(true)
        }
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Err(err) => Err(MaterializeError::io(target, &err)),
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "the respelled delete is found with the first read of the target"
)]
fn swap_in_temp(
    store: &EngineStore,
    staging: &mut Staging,
    target: &Path,
    tmp: &Path,
    job: &MaterializationJob,
    respelled: Option<&MaterializationJob>,
    reads: &mut TargetReads,
    options: &MaterializeOptions<'_>,
) -> Result<JobOutcome, MaterializeError> {
    let root = staging.root.as_path();
    let leaf = job.target_path.rsplit('/').next().unwrap_or_default();
    if path_collision_key(leaf).contains(" (kept copy")
        // A conflicting second spelling must not overwrite the stamp of
        // the file a previous job just placed.
        && match &job.preimage {
            Preimage::Present(expected) => matches!(reads.check(target, expected)?, TargetHolds::Expected),
            Preimage::Absent => respelled.is_some() || !entry_exists(target)?,
        }
    {
        identify_kept_arrival(root, &job.target_path, tmp, &job.content_sha256)?;
    }
    let MaterializeOptions {
        policy,
        now_ms,
        faults,
        ..
    } = *options;
    let expected = match &job.preimage {
        Preimage::Absent => {
            if !create_from_temp(target, tmp, options)? {
                // The old spelling's delete keeps its own preimage check, so
                // a file changed since the merge stays and this write conflicts.
                let Some(delete) = respelled else {
                    return record_write_conflict(store, Some(staging), target, tmp, job, options);
                };
                match materialize_one(store, root, delete, options)? {
                    JobOutcome::Completed | JobOutcome::AlreadyMaterialized
                        if create_from_temp(target, tmp, options)? => {}
                    outcome @ (JobOutcome::Parked | JobOutcome::Blocked) => {
                        // Both jobs stay pending, and replay runs the delete first.
                        let _ = std::fs::remove_file(tmp);
                        return Ok(outcome);
                    }
                    outcome @ JobOutcome::Crashed(_) => return Ok(outcome),
                    _ => {
                        return record_write_conflict(
                            store,
                            Some(staging),
                            target,
                            tmp,
                            job,
                            options,
                        );
                    }
                }
            }
            sync_parent_dir(store, target.parent(), policy)?;
            if should_crash(faults, FaultPoint::MaterializeAfterRenameBeforeComplete) {
                return Ok(JobOutcome::Crashed(
                    FaultPoint::MaterializeAfterRenameBeforeComplete,
                ));
            }
            store.mark_materialization_complete(&job.job_id, now_ms)?;
            return Ok(JobOutcome::Completed);
        }
        Preimage::Present(expected) => expected,
    };
    let spec =
        match stage_target_same_volume(store, staging, target, job, expected, reads, options)? {
            Stage::Moved(spec) => spec,
            Stage::CrossVolume => {
                return materialize_cross_volume(store, target, Some(tmp), job, options);
            }
            Stage::Conflict | Stage::Vanished => {
                return record_write_conflict(store, Some(staging), target, tmp, job, options);
            }
        };
    let root = staging.root.as_path();
    let staged = staging.dir.join(&spec.displaced_name);
    if should_crash(faults, FaultPoint::MaterializeAfterDisplaceBeforePlace) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterDisplaceBeforePlace,
        ));
    }
    // Place first, so the target name is empty only between two renames. The
    // staged file is judged afterwards, with the name occupied.
    if !place_after_stage(store, target, tmp, &spec, &staging.dir, options)? {
        // A program created the target between the two renames. Its file
        // stays where it is, and the staged file cannot go back.
        match inspect_displaced(store, &staged, expected, Some(&job.content_sha256))? {
            known @ (Inspected::Known { .. } | Inspected::Missing) => {
                dispose_known(store, root, &staged, &spec, &known, now_ms)?;
            }
            other => {
                sync_staged(store, &staging.dir, policy)?;
                store.keep_displacement(&spec, keep_sha256(&other))?;
            }
        }
        return record_write_conflict(store, Some(staging), target, tmp, job, options);
    }
    if should_crash(faults, FaultPoint::MaterializeAfterRenameBeforeComplete) {
        // Placed but not marked complete. Startup replay judges the staged
        // file, then step 1 short-circuits and marks complete: exactly once,
        // no second write.
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterRenameBeforeComplete,
        ));
    }
    let inspected = inspect_displaced(store, &staged, expected, Some(&job.content_sha256))?;
    if should_crash(faults, FaultPoint::MaterializeAfterDisplacedHash) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterDisplacedHash,
        ));
    }
    if matches!(inspected, Inspected::Known { .. } | Inspected::Missing) {
        // POSIX recovery must not treat this known original as rowless.
        dispose_known(store, root, &staged, &spec, &inspected, now_ms)?;
        if should_crash(faults, FaultPoint::MaterializeAfterKnownCopyDeletion) {
            return Ok(JobOutcome::Crashed(
                FaultPoint::MaterializeAfterKnownCopyDeletion,
            ));
        }
        sync_parent_dir(store, target.parent(), policy)?;
        store.mark_materialization_complete(&job.job_id, now_ms)?;
        return Ok(JobOutcome::Completed);
    }
    // Another program wrote the file after the check. Its bytes go back to
    // their path, where capture records them like any outside edit; the
    // job's content moves to the conflict sibling.
    sync_staged(store, &staging.dir, policy)?;
    sync_parent_dir(store, target.parent(), policy)?;
    let moved = Moved::open(store, spec, &staging.dir)?;
    if should_crash(faults, FaultPoint::MaterializeAfterDisplacementJournal) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterDisplacementJournal,
        ));
    }
    swap_back(store, target, &moved, &inspected, options)?;
    if should_crash(faults, FaultPoint::MaterializeAfterSwapBack) {
        return Ok(JobOutcome::Crashed(FaultPoint::MaterializeAfterSwapBack));
    }
    store.mark_materialization_conflict(&job.job_id, now_ms)?;
    Ok(JobOutcome::Conflict)
}

/// Keep the target as it is and move the job's content to a `.conflict`
/// sibling so it is not lost; mark the job conflict (never silently replayed).
/// The artifact is on the path floor, so the scanner does not capture it as a
/// new tracked document; a person or agent inspects and resolves it. A note's
/// text instead stays in staging as a kept copy, which the person is told
/// about and can save beside the note.
fn record_write_conflict(
    store: &EngineStore,
    staging: Option<&Staging>,
    target: &Path,
    tmp: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<JobOutcome, MaterializeError> {
    let now_ms = options.now_ms;
    if let Some(staging) = staging.filter(|_| job.job_id.starts_with("ydoc-mat_"))
        && keep_note_text(store, staging, tmp, job, options)?
    {
        return Ok(JobOutcome::Conflict);
    }
    if is_pull_projection(&job.job_id) {
        // The incoming version is in History. Leave the other writer's
        // file in place for the next pull, without publishing a sibling.
        std::fs::remove_file(tmp).map_err(|err| MaterializeError::io(tmp, &err))?;
        store.mark_materialization_conflict(&job.job_id, now_ms)?;
        return Ok(JobOutcome::Conflict);
    }
    let conflict_path = conflict_sibling(target, &job.job_id);
    std::fs::rename(tmp, &conflict_path)
        .map_err(|err| MaterializeError::io(&conflict_path, &err))?;
    store.mark_materialization_conflict(&job.job_id, now_ms)?;
    Ok(JobOutcome::Conflict)
}

fn keep_note_text(
    store: &EngineStore,
    staging: &Staging,
    tmp: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<bool, MaterializeError> {
    let dir = job_staging_dir(store, &staging.root, &job.job_id, true)?;
    let mut taken = staging.taken.clone();
    taken.extend(
        store
            .list_displacements_for_job(&job.job_id)?
            .into_iter()
            .map(|row| row.displaced_name),
    );
    let spec = DisplacementSpec {
        job_id: job.job_id.clone(),
        workspace_id: job.workspace_id.clone(),
        target_path: job.target_path.clone(),
        displaced_name: unused_staged_name(&dir, &job.job_id, &taken)?,
        expected_sha256: job.content_sha256.clone(),
        content_sha256: Some(job.content_sha256.clone()),
        now_ms: options.now_ms,
    };
    let kept = Moved::open(store, spec, &dir)?;
    if let Err(err) = std::fs::rename(tmp, &kept.path) {
        store.resolve_displacement(
            kept.displacement_id,
            DisplacementResolution::Discard,
            None,
            options.now_ms,
        )?;
        if err.kind() == ErrorKind::CrossesDevices {
            return Ok(false);
        }
        return Err(MaterializeError::io(&kept.path, &err));
    }
    sync_staged(store, &dir, options.policy)?;
    store.resolve_displacement(
        kept.displacement_id,
        DisplacementResolution::Keep {
            displaced_sha256: Some(&job.content_sha256),
        },
        Some((&job.job_id, JobStatus::Conflict)),
        options.now_ms,
    )?;
    Ok(true)
}

fn materialize_delete(
    store: &EngineStore,
    root: &Path,
    staging: &mut Staging,
    target: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<JobOutcome, MaterializeError> {
    let MaterializeOptions {
        policy,
        now_ms,
        faults,
        ..
    } = *options;
    // One fail-closed component walk gates both no-follow reads, the renames,
    // and the parent-directory durability open for this ordinary delete. A
    // refusal is converted to Blocked by the ordinary entry boundary.
    if projection_has_file_ancestor(root, target)? {
        store.mark_materialization_complete(&job.job_id, now_ms)?;
        return Ok(JobOutcome::AlreadyMaterialized);
    }
    let mut reads = TargetReads::default();
    if should_crash(faults, FaultPoint::MaterializeBeforePreimageRevalidate) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeBeforePreimageRevalidate,
        ));
    }
    let Preimage::Present(expected) = &job.preimage else {
        if !entry_exists(target)? {
            store.mark_materialization_complete(&job.job_id, now_ms)?;
            return Ok(JobOutcome::AlreadyMaterialized);
        }
        // A delete that expected nothing found someone else's file.
        store.mark_materialization_conflict(&job.job_id, now_ms)?;
        return Ok(JobOutcome::Conflict);
    };
    // A delete moves the file into staging instead of unlinking it, and
    // disposes it only once it is known to hold the preimage the store has. An
    // empty name is what a delete leaves anyway.
    let spec =
        match stage_target_same_volume(store, staging, target, job, expected, &mut reads, options)?
        {
            Stage::Moved(spec) => spec,
            Stage::CrossVolume if job.job_id.starts_with("restore-delete-mat_") => {
                return Err(MaterializeError::io(
                    target,
                    &std::io::Error::from(ErrorKind::CrossesDevices),
                ));
            }
            Stage::CrossVolume => {
                return materialize_cross_volume(store, target, None, job, options);
            }
            Stage::Conflict => {
                store.mark_materialization_conflict(&job.job_id, now_ms)?;
                return Ok(JobOutcome::Conflict);
            }
            Stage::Vanished => {
                store.mark_materialization_complete(&job.job_id, now_ms)?;
                return Ok(JobOutcome::AlreadyMaterialized);
            }
        };
    let staged = staging.dir.join(&spec.displaced_name);
    if job.job_id.starts_with("restore-delete-mat_") {
        // Keep the preimage until the durable publication receipt exists. A
        // filesystem or receipt failure returns it without replacing new work.
        #[cfg(unix)]
        let mut registered = None;
        let published = (|| {
            if should_crash(faults, FaultPoint::MaterializeAfterRenameBeforeComplete) {
                return Ok(JobOutcome::Crashed(
                    FaultPoint::MaterializeAfterRenameBeforeComplete,
                ));
            }
            let inspected = inspect_displaced(store, &staged, expected, None)?;
            if should_crash(faults, FaultPoint::MaterializeAfterDisplacedHash) {
                return Ok(JobOutcome::Crashed(
                    FaultPoint::MaterializeAfterDisplacedHash,
                ));
            }
            if matches!(inspected, Inspected::Unreadable) {
                return Err(MaterializeError::io(
                    &staged,
                    &std::io::Error::from(ErrorKind::PermissionDenied),
                ));
            }
            if !matches!(inspected, Inspected::Known { .. } | Inspected::Missing) {
                if !return_displaced(store, target, &staged, options)? {
                    let moved = Moved::open(store, spec.clone(), &staging.dir)?;
                    store.resolve_displacement(
                        moved.displacement_id,
                        keep_resolution(&inspected),
                        None,
                        now_ms,
                    )?;
                }
                store.mark_materialization_conflict(&job.job_id, now_ms)?;
                return Ok(JobOutcome::Conflict);
            }
            sync_parent_dir(store, target.parent(), policy)?;
            #[cfg(unix)]
            {
                registered = if let Inspected::Known {
                    _guard: file,
                    sha256,
                } = &inspected
                {
                    // Register before the receipt, but keep the staged name for rollback.
                    Some(crate::retained::register_known(
                        store, root, &staged, file, sha256, &spec, now_ms,
                    )?)
                } else {
                    None
                };
            }
            #[cfg(unix)]
            if should_crash(faults, FaultPoint::MaterializeAfterKnownCopyDeletion) {
                return Ok(JobOutcome::Crashed(
                    FaultPoint::MaterializeAfterKnownCopyDeletion,
                ));
            }
            store.mark_materialization_complete(&job.job_id, now_ms)?;
            // Cleanup cannot turn an applied publication into a refusal.
            #[cfg(unix)]
            if let Some((id, links)) = registered
                && let Err(error) = crate::retained::release_linked(store, &staged, id, links)
            {
                eprintln!("materialization staged original cleanup: {error}");
            }
            #[cfg(not(unix))]
            if let Err(error) = dispose_known(store, root, &staged, &spec, &inspected, now_ms) {
                eprintln!("materialization staged original retention: {error}");
            }
            #[cfg(not(unix))]
            if should_crash(faults, FaultPoint::MaterializeAfterKnownCopyDeletion) {
                return Ok(JobOutcome::Crashed(
                    FaultPoint::MaterializeAfterKnownCopyDeletion,
                ));
            }
            Ok(JobOutcome::Completed)
        })();
        #[cfg(unix)]
        let retention_release_failed = published.is_err()
            && registered.is_some_and(|(id, _)| {
                if let Err(error) = store.release_retained(id) {
                    eprintln!("materialization rollback retention release: {error}");
                    true
                } else {
                    false
                }
            });
        #[cfg(not(unix))]
        let retention_release_failed = false;
        if published.is_err()
            && match entry_exists(&staged) {
                Ok(exists) => exists,
                Err(error) => {
                    eprintln!("materialization rollback source stat: {error}");
                    return published;
                }
            }
            && !return_displaced(store, target, &staged, options)?
        {
            // A failed return leaves retention as the only owner of this source.
            if retention_release_failed {
                return published;
            }
            let moved = Moved::open(store, spec, &staging.dir)?;
            store.resolve_displacement(
                moved.displacement_id,
                keep_resolution(&Inspected::Missing),
                None,
                now_ms,
            )?;
        }
        return published;
    }
    if should_crash(faults, FaultPoint::MaterializeAfterRenameBeforeComplete) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterRenameBeforeComplete,
        ));
    }
    let inspected = inspect_displaced(store, &staged, expected, None)?;
    if should_crash(faults, FaultPoint::MaterializeAfterDisplacedHash) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterDisplacedHash,
        ));
    }
    if matches!(inspected, Inspected::Known { .. } | Inspected::Missing) {
        dispose_known(store, root, &staged, &spec, &inspected, now_ms)?;
        if should_crash(faults, FaultPoint::MaterializeAfterKnownCopyDeletion) {
            return Ok(JobOutcome::Crashed(
                FaultPoint::MaterializeAfterKnownCopyDeletion,
            ));
        }
        sync_parent_dir(store, target.parent(), policy)?;
        store.mark_materialization_complete(&job.job_id, now_ms)?;
        return Ok(JobOutcome::Completed);
    }
    // Bytes the store does not have go back to their path, and the delete
    // conflicts, as it would had the recheck seen them.
    sync_staged(store, &staging.dir, policy)?;
    sync_parent_dir(store, target.parent(), policy)?;
    let moved = Moved::open(store, spec, &staging.dir)?;
    if should_crash(faults, FaultPoint::MaterializeAfterDisplacementJournal) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterDisplacementJournal,
        ));
    }
    let resolution = if return_displaced(store, target, &moved.path, options)? {
        DisplacementResolution::Discard
    } else {
        keep_resolution(&inspected)
    };
    store.resolve_displacement(
        moved.displacement_id,
        resolution,
        Some((&job.job_id, JobStatus::Conflict)),
        now_ms,
    )?;
    Ok(JobOutcome::Conflict)
}

/// Cross-volume targets use the original preimage-checked replace/unlink path.
/// The sibling temp is on the target volume, so replacing it needs no copy.
fn materialize_cross_volume(
    store: &EngineStore,
    target: &Path,
    tmp: Option<&Path>,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<JobOutcome, MaterializeError> {
    if let Some(dir) = target.parent()
        && let Ok(mut dirs) = dirs_without_atomic_placement().lock()
    {
        dirs.insert(dir.to_owned());
    }
    let replaced = retry_while_locked(
        target,
        target,
        options.backoff,
        MAX_REPLACE_ATTEMPTS,
        || {
            if !may_replace(
                target,
                &job.preimage,
                read_current_no_follow,
                |sha256, is_large| Ok(store.holds_whole_content(sha256, is_large)?),
            )? {
                return Ok(Attempt::Done(false));
            }
            let result = match tmp {
                Some(tmp) => std::fs::rename(tmp, target),
                None => std::fs::remove_file(target),
            };
            match result {
                Ok(()) => Ok(Attempt::Done(true)),
                Err(err) if is_transient_lock(&err) => Ok(Attempt::Locked(err)),
                Err(err) => Err(MaterializeError::io(target, &err)),
            }
        },
    )?;
    if !replaced {
        if let Some(tmp) = tmp {
            return record_write_conflict(store, None, target, tmp, job, options);
        }
        store.mark_materialization_conflict(&job.job_id, options.now_ms)?;
        return Ok(JobOutcome::Conflict);
    }
    sync_parent_dir(store, target.parent(), options.policy)?;
    if should_crash(
        options.faults,
        FaultPoint::MaterializeAfterRenameBeforeComplete,
    ) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterRenameBeforeComplete,
        ));
    }
    store.mark_materialization_complete(&job.job_id, options.now_ms)?;
    Ok(JobOutcome::Completed)
}

/// What tells the file at a path from another one saved there, without reading
/// it. Holding the file open keeps its identity from being used again.
fn seen_at(
    target: &Path,
) -> Result<Option<(same_file::Handle, u64, std::time::SystemTime)>, MaterializeError> {
    let Ok(file) = open_current_no_follow(target)? else {
        return Ok(None);
    };
    let seen = || {
        let metadata = file.metadata()?;
        let (length, time) = (metadata.len(), metadata.modified()?);
        Ok::<_, std::io::Error>((same_file::Handle::from_file(file)?, length, time))
    };
    seen()
        .map(Some)
        .map_err(|err| terminal_lock_classification(err, target))
}

/// Whether the file at `target` is still the one `preimage` names, and History
/// has it. `is_held` says the latter, given the hash and whether it is large.
fn may_replace(
    target: &Path,
    preimage: &Preimage,
    mut read: impl FnMut(&Path) -> Result<CurrentTarget, MaterializeError>,
    is_held: impl FnOnce(&str, bool) -> Result<bool, MaterializeError>,
) -> Result<bool, MaterializeError> {
    let current = read(target)?;
    if !preimage_matches(preimage, &current) {
        return Ok(false);
    }
    let (Preimage::Present(expected), CurrentTarget::Present(bytes)) = (preimage, &current) else {
        return Ok(true);
    };
    if bytes.is_empty() {
        return Ok(true);
    }
    let is_large = bytes.len() > MAX_ORDINARY_FILE_BYTES;
    // Not in memory beside the copy History reads.
    drop(current);
    if !is_held(expected, is_large)? {
        return Ok(false);
    }
    if !is_large {
        return Ok(true);
    }
    // Reading a large copy back takes long enough for another save, and so does
    // reading the file here again.
    let Some(seen) = seen_at(target)? else {
        return Ok(false);
    };
    Ok(preimage_matches(preimage, &read(target)?) && Some(seen) == seen_at(target)?)
}

/// A staged file whose row is not yet resolved, with what its row expects.
struct Moved {
    displacement_id: i64,
    path: PathBuf,
    job_id: String,
    workspace_id: String,
    target_path: String,
    expected_sha256: String,
    content_sha256: Option<String>,
}

impl Moved {
    fn from_row(row: &Displacement, staging: &Path) -> Self {
        Moved {
            displacement_id: row.displacement_id,
            path: staging.join(&row.displaced_name),
            job_id: row.job_id.clone(),
            workspace_id: row.workspace_id.clone(),
            target_path: row.target_path.clone(),
            expected_sha256: row.expected_sha256.clone(),
            content_sha256: row.content_sha256.clone(),
        }
    }

    /// Write the synced open row for a staged file whose bytes the store
    /// lacks, before anything moves it again.
    fn open(
        store: &EngineStore,
        spec: DisplacementSpec,
        staging: &Path,
    ) -> Result<Self, MaterializeError> {
        let displacement_id = store.open_displacement(&spec)?;
        Ok(Moved {
            displacement_id,
            path: staging.join(&spec.displaced_name),
            job_id: spec.job_id,
            workspace_id: spec.workspace_id,
            target_path: spec.target_path,
            expected_sha256: spec.expected_sha256,
            content_sha256: spec.content_sha256,
        })
    }

    /// Read the staged file and judge it against what the row expects.
    fn inspect(&self, store: &EngineStore) -> Result<Inspected, MaterializeError> {
        inspect_displaced(
            store,
            &self.path,
            &self.expected_sha256,
            self.content_sha256.as_deref(),
        )
    }
}

/// The workspace's staging directory, and the staged names a job's rows
/// hold. A kept row holds its name even after a person removes its file, so
/// a later staged file never takes a name a row already means.
struct Staging {
    root: PathBuf,
    dir: PathBuf,
    taken: Vec<String>,
}

/// How [`stage_target`] ended.
enum Stage {
    /// The target now lives at the staged file this spec names. No row
    /// names it yet.
    Moved(DisplacementSpec),
    /// A recheck found content other than the preimage. Nothing moved.
    Conflict,
    /// The target disappeared between the recheck and the rename. Nothing moved.
    Vanished,
    /// The target is on a different volume from workspace staging.
    CrossVolume,
}

/// Move the target into staging, with no row. Every attempt, including the
/// first, rechecks the preimage, so a file changed while a sharing violation
/// held the rename back conflicts instead of moving.
fn stage_target_same_volume(
    store: &EngineStore,
    staging: &mut Staging,
    target: &Path,
    job: &MaterializationJob,
    expected: &str,
    reads: &mut TargetReads,
    options: &MaterializeOptions<'_>,
) -> Result<Stage, MaterializeError> {
    let root = staging.root.as_path();
    let first = stage_target(staging, target, job, expected, reads, options)?;
    if matches!(first, Stage::CrossVolume) && is_private_pull(&job.job_id) {
        return Err(MaterializeError::PermissionsNotKept);
    }
    if !matches!(first, Stage::CrossVolume) {
        return Ok(first);
    }
    let dir = target
        .parent()
        .ok_or(MaterializeError::UnsafeTargetPath)?
        .join(SIBLING_STAGING_DIR);
    if walk_target_components(root, &dir, ensure_real_directory).is_err() {
        return Ok(Stage::CrossVolume);
    }
    #[cfg(windows)]
    if dohc_windows_files::ensure_private_staging_dir(&dir).is_err() {
        return Ok(Stage::CrossVolume);
    }
    let rel = dir
        .strip_prefix(root)
        .map_err(|_| MaterializeError::UnsafeTargetPath)?
        .to_string_lossy()
        .replace('\\', "/");
    // FULL commit precedes the rename. A pending job finds this directory after a crash.
    store.remember_staging(&job.job_id, &rel)?;
    staging.dir = dir;
    match stage_target(staging, target, job, expected, reads, options) {
        Err(MaterializeError::Io {
            kind: ErrorKind::Unsupported | ErrorKind::PermissionDenied,
            ..
        }) => Ok(Stage::CrossVolume),
        result => result,
    }
}

const SIBLING_STAGING_DIR: &str = ".dohc-write-displaced";

fn sibling_staging_dir(root: &Path, rel: &str) -> Result<PathBuf, MaterializeError> {
    let path = Path::new(rel);
    if path.is_absolute()
        || path
            .components()
            .any(|c| !matches!(c, std::path::Component::Normal(_)))
        || path.file_name() != Some(OsStr::new(SIBLING_STAGING_DIR))
    {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    Ok(root.join(path))
}

fn job_staging_dir(
    store: &EngineStore,
    root: &Path,
    job_id: &str,
    create: bool,
) -> Result<PathBuf, MaterializeError> {
    if is_private_pull(job_id) {
        return private_pull_dir(store.database_path(), root, create);
    }
    let Some(rel) = store.staging_location(job_id)? else {
        return checked_staging_dir(store.database_path(), root, create);
    };
    let dir = sibling_staging_dir(root, &rel)?;
    if create {
        walk_target_components(root, &dir, ensure_real_directory)?;
        #[cfg(windows)]
        if let Err(err) = dohc_windows_files::ensure_private_staging_dir(&dir) {
            eprintln!("staging folder privacy {}: {err}", dir.display());
        }
    } else {
        ensure_target_symlink_free(root, &dir)?;
    }
    Ok(dir)
}

fn all_staging_dirs(
    store: &EngineStore,
    root: &Path,
) -> Result<(Vec<PathBuf>, bool), MaterializeError> {
    let mut dirs = Vec::new();
    let mut unavailable = false;
    let mut add = |result: Result<PathBuf, MaterializeError>| match result {
        Ok(dir) => dirs.push(dir),
        Err(error) => {
            unavailable = true;
            eprintln!("materialization recovery directory: {error}");
        }
    };
    add(staging_dir(store.database_path(), root, false));
    #[cfg(windows)]
    add(private_pull_dir(store.database_path(), root, false));
    for rel in store.staging_locations()? {
        add((|| {
            let dir = sibling_staging_dir(root, &rel)?;
            ensure_target_symlink_free(root, &dir)?;
            Ok(dir)
        })());
    }
    Ok((dirs, unavailable))
}

/// Called on the writer thread, so cleanup cannot race a pending job's rename.
/// Only empty sibling staging directories can be removed; retained and kept
/// sources keep their directory and its location rows reachable. A missing
/// one whose files have saved DACLs keeps its rows, since it may come back.
pub fn cleanup_staging_directory(
    store: &EngineStore,
    root: &Path,
    directory: &Path,
) -> Result<(), MaterializeError> {
    if store.is_passive() {
        return Ok(());
    }
    if directory.file_name() != Some(OsStr::new(SIBLING_STAGING_DIR)) {
        return Ok(());
    }
    let relative = directory
        .strip_prefix(root)
        .map_err(|_| MaterializeError::UnsafeTargetPath)?;
    if relative
        .components()
        .any(|c| !matches!(c, std::path::Component::Normal(_)))
    {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    let root = std::fs::canonicalize(root).map_err(|e| MaterializeError::io(root, &e))?;
    let directory = root.join(relative);
    ensure_target_symlink_free(&root, &directory)?;
    let relative = relative.to_string_lossy().replace('\\', "/");
    match std::fs::remove_dir(&directory) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => {
            if staged_dacl::saved_in(store, &directory)? {
                return Ok(());
            }
        }
        Err(e) if e.kind() == ErrorKind::DirectoryNotEmpty => return Ok(()),
        Err(e) => return Err(MaterializeError::io(&directory, &e)),
    }
    // Make removal durable before a later FULL commit can persist forgetting it.
    if let Some(parent) = directory.parent() {
        sync_parent_dir(store, Some(parent), DurabilityPolicy::per_os())?;
    }
    staged_dacl::forget_folder(store, &directory)?;
    store.forget_staging_directory(&relative)?;
    Ok(())
}

fn stage_target(
    staging: &Staging,
    target: &Path,
    job: &MaterializationJob,
    expected: &str,
    reads: &mut TargetReads,
    options: &MaterializeOptions<'_>,
) -> Result<Stage, MaterializeError> {
    let write = job.operation == MaterializationOperation::Write;
    let mut original_path = PathBuf::from(&job.target_path);
    if let Some(leaf) = other_leaf_spelling(target)
        .as_deref()
        .or_else(|| target.file_name())
    {
        original_path.set_file_name(leaf);
    }
    let spec = DisplacementSpec {
        job_id: job.job_id.clone(),
        workspace_id: job.workspace_id.clone(),
        target_path: original_path.to_string_lossy().replace('\\', "/"),
        displaced_name: unused_staged_name(&staging.dir, &job.job_id, &staging.taken)?,
        expected_sha256: expected.to_owned(),
        content_sha256: write.then(|| job.content_sha256.clone()),
        now_ms: options.now_ms,
    };
    let staged = staging.dir.join(&spec.displaced_name);
    let attempt = retry_while_locked(
        target,
        target,
        options.backoff,
        MAX_REPLACE_ATTEMPTS,
        || {
            // Capture the type and attributes before a staging rename. Deletes
            // must never move a directory tree or a special file.
            let metadata = match std::fs::symlink_metadata(target) {
                Ok(metadata) => metadata,
                Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Attempt::Done(None)),
                Err(err) => return Err(MaterializeError::io(target, &err)),
            };
            if !metadata.is_file() || metadata_is_reparse_point(&metadata) {
                return Ok(Attempt::Done(Some(false)));
            }
            // Kept open until the file has moved, so nothing opens it to
            // write in between.
            #[cfg(windows)]
            let _no_writer = if job.job_id.starts_with("version-switch-mat_") {
                match open_displaced(target) {
                    Ok(file) => Some(file),
                    Err(err) if err.kind() == ErrorKind::NotFound => {
                        return Ok(Attempt::Done(None));
                    }
                    Err(err) if is_transient_lock(&err) => return Ok(Attempt::Locked(err)),
                    Err(err) => return Err(MaterializeError::io(target, &err)),
                }
            } else {
                None
            };
            if write {
                match reads.check(target, expected)? {
                    TargetHolds::Expected => {}
                    TargetHolds::Nothing => return Ok(Attempt::Done(None)),
                    TargetHolds::Other => return Ok(Attempt::Done(Some(false))),
                }
            }
            #[cfg(windows)]
            if write && metadata.permissions().readonly() {
                return Err(MaterializeError::io(
                    target,
                    &std::io::Error::from(ErrorKind::PermissionDenied),
                ));
            }
            displace_attempt(options.replacer, target, &staged).map(|attempt| match attempt {
                Attempt::Done(moved) => Attempt::Done(moved.then_some(true)),
                Attempt::Locked(err) => Attempt::Locked(err),
            })
        },
    );
    let attempt = match attempt {
        Err(MaterializeError::Io {
            kind: ErrorKind::CrossesDevices,
            ..
        }) => return Ok(Stage::CrossVolume),
        other => other?,
    };
    Ok(match attempt {
        Some(true) => Stage::Moved(spec),
        Some(false) => Stage::Conflict,
        None => Stage::Vanished,
    })
}

/// What a retry loop's check found at the target.
#[derive(Clone, Copy, PartialEq, Eq)]
enum TargetHolds {
    Nothing,
    Expected,
    Other,
}

/// What a target held when it was last read.
#[derive(Clone, PartialEq, Eq)]
enum TargetHash {
    Absent,
    Sha(String),
    /// Present but over the cap or not a regular file.
    Other,
}

/// The last read of a target in one job: its size, its modification time,
/// and the hash of what it held. A later read or retry reads and hashes the
/// target again only when the size or time changed, so the staging recheck
/// reuses the job's first read and a locked large file is not hashed on
/// every try. A change the size and time miss is still caught, because
/// whatever the job moves is read and judged again after the move.
#[derive(Default)]
struct TargetReads {
    last: Option<((u64, Option<std::time::SystemTime>), TargetHash)>,
}

impl TargetReads {
    fn read(&mut self, target: &Path) -> Result<TargetHash, MaterializeError> {
        let stamp = std::fs::symlink_metadata(target)
            .ok()
            .map(|metadata| (metadata.len(), metadata.modified().ok()));
        if let (Some(stamp), Some((last, hash))) = (stamp, &self.last)
            && stamp == *last
        {
            return Ok(hash.clone());
        }
        let hash = match read_current_no_follow(target)? {
            CurrentTarget::Absent => TargetHash::Absent,
            CurrentTarget::Present(bytes) => TargetHash::Sha(hex_sha256(&bytes)),
            CurrentTarget::Oversized => TargetHash::Other,
        };
        if let Some(stamp) = stamp {
            self.last = Some((stamp, hash.clone()));
        }
        Ok(hash)
    }

    fn still_matches(&mut self, target: &Path, expected: &str) -> Result<bool, MaterializeError> {
        self.last = None;
        Ok(matches!(
            self.check(target, expected)?,
            TargetHolds::Expected
        ))
    }

    fn check(&mut self, target: &Path, expected: &str) -> Result<TargetHolds, MaterializeError> {
        Ok(match self.read(target)? {
            TargetHash::Absent => TargetHolds::Nothing,
            TargetHash::Sha(sha) if sha == expected => TargetHolds::Expected,
            _ => TargetHolds::Other,
        })
    }
}

/// One try of moving `target` to `displaced`. `Done(false)` when nothing was
/// at the target.
fn displace_attempt(
    replacer: &dyn AtomicReplacer,
    target: &Path,
    displaced: &Path,
) -> Result<Attempt<bool>, MaterializeError> {
    match replacer.displace(target, displaced) {
        Ok(()) => Ok(Attempt::Done(true)),
        // A rename can report failure after it happened: an NFS client that
        // retransmits it gets ENOENT back. The displaced name decides.
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {
            Err(MaterializeError::io(displaced, &err))
        }
        Err(_) if !entry_exists(target)? && entry_exists(displaced)? => Ok(Attempt::Done(true)),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(Attempt::Done(false)),
        Err(err) if is_transient_lock(&err) => Ok(Attempt::Locked(err)),
        Err(err) => Err(MaterializeError::io(target, &err)),
    }
}

fn entry_exists(path: &Path) -> Result<bool, MaterializeError> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(false),
        Err(err) => Err(MaterializeError::io(path, &err)),
    }
}

/// Create an expected-absent target from the temp. `false` when something is
/// at the target, because the recheck saw it or it appeared before the rename.
fn create_from_temp(
    target: &Path,
    tmp: &Path,
    options: &MaterializeOptions<'_>,
) -> Result<bool, MaterializeError> {
    retry_while_locked(target, tmp, options.backoff, MAX_REPLACE_ATTEMPTS, || {
        if !matches!(read_current_no_follow(target)?, CurrentTarget::Absent) {
            #[cfg(windows)]
            if placement_is_linked(tmp, target).map_err(|err| MaterializeError::io(tmp, &err))? {
                return place_attempt(options.replacer, tmp, target);
            }
            return Ok(Attempt::Done(false));
        }
        place_attempt(options.replacer, tmp, target)
    })
}

/// A merge that renames a file only by case or normalization deletes the old
/// path before it creates the new one. On a disk that ignores the difference,
/// a create that finds its name held by the file that delete must still
/// remove runs the delete first. This finds that delete when its path
/// reaches the same file on disk as the target, and the file holds the bytes
/// the delete expects. Either path can be spelled differently from the name
/// the disk stores. A delete through a link never matches: it would refuse
/// to run, and the write would wait for it forever.
fn pending_respelled_delete(
    store: &EngineStore,
    root: &Path,
    target: &Path,
    job: &MaterializationJob,
    current_sha256: &str,
) -> Result<Option<MaterializationJob>, MaterializeError> {
    let deletes = store.pending_merge_deletes_expecting(&job.workspace_id, current_sha256)?;
    if deletes.is_empty() {
        return Ok(None);
    }
    Ok(deletes.into_iter().find(|delete| {
        delete.target_path != job.target_path
            && resolve_target(root, &delete.target_path)
                .ok()
                .filter(|path| ensure_target_symlink_free(root, path).is_ok())
                .is_some_and(|path| crate::reconcile::may_share_entry_in(root, target, &path))
    }))
}

/// Rename the temp to the name staging emptied. `false` when a program
/// created the target in between. On any other failure the staged file is
/// moved back, so the target name is not left empty. One that cannot go back
/// gets an open row, so recovery returns it once the temp is gone.
fn place_after_stage(
    store: &EngineStore,
    target: &Path,
    tmp: &Path,
    spec: &DisplacementSpec,
    staging: &Path,
    options: &MaterializeOptions<'_>,
) -> Result<bool, MaterializeError> {
    let placed = retry_while_locked(target, tmp, options.backoff, MAX_REPLACE_ATTEMPTS, || {
        place_attempt(options.replacer, tmp, target)
    });
    if placed.is_err()
        && !matches!(
            return_displaced(
                store,
                &target.with_file_name(
                    Path::new(&spec.target_path)
                        .file_name()
                        .ok_or(MaterializeError::UnsafeTargetPath)?
                ),
                &staging.join(&spec.displaced_name),
                options,
            ),
            Ok(true)
        )
    {
        store.open_displacement(spec)?;
    }
    placed
}

/// One try of a no-replace placement. Every placement, by a write, a delete's
/// return, or recovery after a restart, comes through here. A placement that
/// chose the check-then-rename records its directory, so the workspace
/// reports the limit, whether that rename succeeded or failed.
fn place_attempt(
    replacer: &dyn AtomicReplacer,
    incoming: &Path,
    target: &Path,
) -> Result<Attempt<bool>, MaterializeError> {
    let placed = replacer.place(incoming, target);
    let fell_back = match &placed {
        Ok(placement) => *placement == Placement::CheckThenRename,
        Err(err) => CheckThenRenameFailed::is(err),
    };
    if fell_back
        && let Some(dir) = target.parent()
        && let Ok(mut dirs) = dirs_without_atomic_placement().lock()
    {
        dirs.insert(dir.to_path_buf());
    }
    match placed {
        Ok(_) => Ok(Attempt::Done(true)),
        Err(err) if err.kind() == ErrorKind::AlreadyExists => Ok(Attempt::Done(false)),
        Err(err) if is_transient_lock(&err) => Ok(Attempt::Locked(err)),
        Err(err) => Err(MaterializeError::io(target, &err)),
    }
}

/// Directories where a placement found a filesystem with no atomic
/// no-replace rename, for the life of the process.
fn dirs_without_atomic_placement() -> &'static std::sync::Mutex<std::collections::HashSet<PathBuf>>
{
    static DIRS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> =
        std::sync::OnceLock::new();
    DIRS.get_or_init(Default::default)
}

/// Whether a placement under this workspace root found a filesystem that
/// cannot refuse to replace a file (`no-atomic-placement`). Such a write
/// still happens, but a file another program creates at the same moment can
/// be lost. Sticky for the life of the process.
pub fn workspace_lacks_atomic_placement(root: &Path) -> bool {
    let Ok(dirs) = dirs_without_atomic_placement().lock() else {
        return false;
    };
    if dirs.is_empty() {
        return false;
    }
    let Ok(root) = std::fs::canonicalize(root) else {
        return false;
    };
    dirs.iter().any(|dir| dir.starts_with(&root))
}

/// How many tries a displaced file gets to go back to its path: about a
/// second of backoff, more than a replace gets, because every other program
/// sees the file missing until it succeeds.
const RETURN_ATTEMPTS: u32 = 10;

/// Move a staged file back to its empty target name. `false` when a
/// program created the target meanwhile, so the file stays staged.
fn return_displaced(
    store: &EngineStore,
    target: &Path,
    staged: &Path,
    options: &MaterializeOptions<'_>,
) -> Result<bool, MaterializeError> {
    let returned = staged_dacl::leave(store, staged, options.now_ms, || {
        retry_while_locked(target, staged, options.backoff, RETURN_ATTEMPTS, || {
            place_attempt(options.replacer, staged, target)
        })
    })?;
    if returned {
        sync_parent_dir(store, target.parent(), options.policy)?;
        sync_parent_dir(store, staged.parent(), options.policy)?;
    }
    Ok(returned)
}

/// Put a displaced file whose bytes the store does not have back at its path.
/// A write first moves the job's content, which it placed there, aside to the
/// conflict sibling, or keeps a note's text in staging. Anything else at the
/// target is someone's newer file: it stays, and the displaced file stays
/// displaced with a kept row, as does a displaced file that cannot go back.
/// Returns `true` when something stays displaced.
fn swap_back(
    store: &EngineStore,
    target: &Path,
    moved: &Moved,
    inspected: &Inspected,
    options: &MaterializeOptions<'_>,
) -> Result<bool, MaterializeError> {
    let keep_moved = |store: &EngineStore| {
        store.resolve_displacement(
            moved.displacement_id,
            keep_resolution(inspected),
            None,
            options.now_ms,
        )
    };
    // A checked pull already has the incoming bytes in History. Leave
    // the occupant alone and retain only the displaced user's file.
    let aside = match &moved.content_sha256 {
        Some(content) if !is_pull_projection(&moved.job_id) => {
            match move_aside(store, target, moved, content, options)? {
                Aside::Moved(aside) => Some(aside),
                Aside::Empty => None,
                Aside::Other => {
                    keep_moved(store)?;
                    return Ok(true);
                }
            }
        }
        _ => None,
    };
    if let Some(aside) = &aside
        && !matches!(
            aside.inspect(store)?,
            Inspected::Known { .. } | Inspected::Missing
        )
    {
        // Someone else's file landed between the check and the move. Put it
        // back where it was; the displaced file stays displaced. Its row is
        // kept first, so a put-back that fails leaves only the newer file's
        // open row, which the next recovery returns.
        keep_moved(store)?;
        let back = if return_displaced(store, target, &aside.path, options)? {
            DisplacementResolution::Discard
        } else {
            DisplacementResolution::Keep {
                displaced_sha256: None,
            }
        };
        store.resolve_displacement(aside.displacement_id, back, None, options.now_ms)?;
        return Ok(true);
    }
    let original = target.with_file_name(
        Path::new(&moved.target_path)
            .file_name()
            .ok_or(MaterializeError::UnsafeTargetPath)?,
    );
    let returned = return_displaced(store, &original, &moved.path, options)?;
    if returned {
        store.resolve_displacement(
            moved.displacement_id,
            DisplacementResolution::Discard,
            None,
            options.now_ms,
        )?;
    } else {
        keep_moved(store)?;
    }
    let mut kept = !returned;
    if let Some(aside) = aside {
        let conflict_path = conflict_sibling(target, &aside.job_id);
        let resolution = if !entry_exists(&aside.path)?
            || (!aside.job_id.starts_with("ydoc-mat_")
                && staged_dacl::leave(store, &aside.path, options.now_ms, || {
                    Ok(std::fs::rename(&aside.path, &conflict_path).is_ok())
                })?) {
            DisplacementResolution::Discard
        } else {
            // The job's content stays at its displaced name. Its kept row
            // holds the job's own hash, so the row says whose bytes they are.
            kept = true;
            DisplacementResolution::Keep {
                displaced_sha256: aside.content_sha256.as_deref(),
            }
        };
        let settled = matches!(resolution, DisplacementResolution::Keep { .. })
            .then_some((aside.job_id.as_str(), JobStatus::Conflict));
        store.resolve_displacement(aside.displacement_id, resolution, settled, options.now_ms)?;
    }
    Ok(kept)
}

/// What [`move_aside`] found at the target.
enum Aside {
    /// The job's content, now at this displaced file.
    Moved(Moved),
    /// Nothing.
    Empty,
    /// Something other than the job's content, left where it is.
    Other,
}

/// Move the job's content off the target into staging, with an open row that
/// expects it. Every attempt first checks that the target still holds the
/// job's content, so a newer file saved there is never moved.
fn move_aside(
    store: &EngineStore,
    target: &Path,
    moved: &Moved,
    content: &str,
    options: &MaterializeOptions<'_>,
) -> Result<Aside, MaterializeError> {
    let staging = moved.path.parent().unwrap_or(Path::new(""));
    let taken: Vec<String> = store
        .list_displacements_for_job(&moved.job_id)?
        .into_iter()
        .map(|row| row.displaced_name)
        .collect();
    let mut original_path = PathBuf::from(&moved.target_path);
    if let Some(leaf) = other_leaf_spelling(target)
        .as_deref()
        .or_else(|| target.file_name())
    {
        original_path.set_file_name(leaf);
    }
    let spec = DisplacementSpec {
        job_id: moved.job_id.clone(),
        workspace_id: moved.workspace_id.clone(),
        target_path: original_path.to_string_lossy().replace('\\', "/"),
        displaced_name: unused_staged_name(staging, &moved.job_id, &taken)?,
        expected_sha256: content.to_owned(),
        content_sha256: Some(content.to_owned()),
        now_ms: options.now_ms,
    };
    let aside = Moved::open(store, spec, staging)?;
    let displacement_id = aside.displacement_id;
    let mut reads = TargetReads::default();
    let attempt = retry_while_locked(target, target, options.backoff, RETURN_ATTEMPTS, || {
        match reads.check(target, content) {
            Ok(TargetHolds::Nothing) => return Ok(Attempt::Done(Some(false))),
            Ok(TargetHolds::Expected) => {}
            Ok(TargetHolds::Other) | Err(MaterializeError::SymlinkTarget) => {
                return Ok(Attempt::Done(None));
            }
            Err(err) => return Err(err),
        }
        displace_attempt(options.replacer, target, &aside.path).map(|attempt| match attempt {
            Attempt::Done(moved) => Attempt::Done(Some(moved)),
            Attempt::Locked(err) => Attempt::Locked(err),
        })
    });
    if let Ok(Some(true)) = attempt {
        sync_staged(store, staging, options.policy)?;
        sync_parent_dir(store, target.parent(), options.policy)?;
        return Ok(Aside::Moved(aside));
    }
    store.resolve_displacement(
        displacement_id,
        DisplacementResolution::Discard,
        None,
        options.now_ms,
    )?;
    match attempt? {
        Some(_) => Ok(Aside::Empty),
        None => Ok(Aside::Other),
    }
}

/// An unreadable file is kept with no hash, which replay inspects again.
fn keep_resolution(inspected: &Inspected) -> DisplacementResolution<'_> {
    DisplacementResolution::Keep {
        displaced_sha256: keep_sha256(inspected),
    }
}

fn keep_sha256(inspected: &Inspected) -> Option<&str> {
    match inspected {
        Inspected::Unknown { sha256 } => Some(sha256),
        _ => None,
    }
}

/// What a displaced file holds.
enum Inspected {
    Missing,
    /// A regular file within the cap holding one of the expected hashes, whose
    /// bytes the store holds, and which no other handle had open for writing
    /// when it was read.
    Known {
        _guard: std::fs::File,
        sha256: String,
    },
    /// Bytes that are not one of the expected hashes, or that the store does
    /// not hold.
    Unknown {
        sha256: String,
    },
    /// Present but not comparable: not a regular file, over the cap,
    /// unreadable, or on Windows still open for writing by another program.
    Unreadable,
}

/// Read a displaced file and judge it: it may be deleted only when it holds
/// the `expected` preimage or the job's own `content`. A match counts only
/// when the store holds that blob: a preimage can come from disk, as a version
/// switch probes it. Any other stored blob, such as an older head a
/// `git checkout` restored, is an outside change. An empty file needs no
/// blob, but only an empty preimage makes it known, whatever the job writes:
/// a writer that truncated the file may still be writing.
fn inspect_displaced(
    store: &EngineStore,
    path: &Path,
    expected: &str,
    content: Option<&str>,
) -> Result<Inspected, MaterializeError> {
    let file = match open_displaced(path) {
        Ok(file) => file,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Inspected::Missing),
        Err(_) => return Ok(Inspected::Unreadable),
    };
    let Ok(metadata) = file.metadata() else {
        return Ok(Inspected::Unreadable);
    };
    if metadata.file_type().is_symlink()
        || metadata_is_reparse_point(&metadata)
        || !metadata.is_file()
        || metadata.len() > MAX_MATERIALIZE_BYTES as u64
    {
        return Ok(Inspected::Unreadable);
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    if (&file)
        .take(MAX_MATERIALIZE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() > MAX_MATERIALIZE_BYTES
    {
        return Ok(Inspected::Unreadable);
    }
    let sha256 = hex_sha256(&bytes);
    let expected_bytes = sha256 == expected || content == Some(sha256.as_str());
    let known = if bytes.is_empty() {
        expected == hex_sha256(b"")
    } else {
        expected_bytes
            && store.holds_whole_content(&sha256, bytes.len() > MAX_ORDINARY_FILE_BYTES)?
    };
    if known {
        Ok(Inspected::Known {
            _guard: file,
            sha256,
        })
    } else {
        Ok(Inspected::Unknown { sha256 })
    }
}

/// Retain the inspected POSIX inode before ending the job or its recovery row.
fn dispose_known(
    store: &EngineStore,
    root: &Path,
    path: &Path,
    spec: &DisplacementSpec,
    inspected: &Inspected,
    now_ms: i64,
) -> Result<(), MaterializeError> {
    if let Inspected::Known {
        _guard: file,
        sha256,
    } = inspected
    {
        #[cfg(unix)]
        crate::retained::retain_known(store, root, path, file, sha256, spec, now_ms)?;
        #[cfg(windows)]
        {
            let _ = (root, spec, file, sha256);
            if std::fs::remove_file(path).is_err() {
                staged_dacl::try_keep_private(store, path, now_ms)?;
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            let _ = (store, root, spec, now_ms, file, sha256);
            let _ = std::fs::remove_file(path);
        }
    }
    Ok(())
}

/// Open a displaced file for reading without following a link. On Windows
/// the handle denies write sharing, so the open fails while another handle
/// has the file open for writing.
pub(super) fn open_displaced(path: &Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    {
        use rustix::fs::{Mode, OFlags};
        rustix::fs::openat(
            rustix::fs::CWD,
            path,
            OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map(std::fs::File::from)
        .map_err(std::io::Error::from)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        const FILE_SHARE_DELETE: u32 = 0x0000_0004;
        std::fs::OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)
    }
    #[cfg(not(any(unix, windows)))]
    {
        std::fs::File::open(path)
    }
}

/// Where a replace stages the file it moves off its path, below the
/// workspace root. Capture never reads under `.dohc`, and the directory is on
/// the workspace's volume, so staging is one plain rename.
const STAGING_DIR: &str = ".dohc/engine/displaced";
const PRIVATE_PULL_DIR: &str = ".dohc/engine/private-pull";

/// Keep private originals out of the folder opened in Explorer and exported by
/// ended shares. Use the same checked engine root as ordinary staging.
fn private_pull_dir(
    database: &Path,
    root: &Path,
    create: bool,
) -> Result<PathBuf, MaterializeError> {
    let (base, displaced) = staging_base(database, root);
    let dir = displaced.with_file_name("private-pull");
    if create {
        walk_target_components(&base, &dir, ensure_real_directory)?;
        #[cfg(windows)]
        dohc_windows_files::ensure_private_staging_dir(&dir)
            .map_err(|err| MaterializeError::io(&dir, &err))?;
    } else {
        ensure_target_symlink_free(&base, &dir)?;
    }
    Ok(dir)
}

/// The folder staging is checked from, and the staging folder below it. A
/// store at `database` that opened through the engine folder the engine
/// checked, by the folder's ID on a Mac or by the descriptor the engine holds
/// for it on Linux, sits in that folder. Staging then goes through that
/// folder, and only `displaced` is checked below it. Otherwise the check
/// starts at `root`.
fn staging_base(database: &Path, root: &Path) -> (PathBuf, PathBuf) {
    if let Some(engine) = database.parent().filter(|engine| by_id(engine)) {
        let name = Path::new(STAGING_DIR).file_name().unwrap_or_default();
        return (engine.to_owned(), engine.join(name));
    }
    (root.to_owned(), root.join(STAGING_DIR))
}

/// Whether `path` reaches its folder by its ID on a Mac, or through a
/// descriptor this process holds on Linux, rather than by its name.
fn by_id(path: &Path) -> bool {
    #[cfg(target_vendor = "apple")]
    return dohc_macos_files::is_path_by_id(path);
    #[cfg(target_os = "linux")]
    return dohc_linux_files::held::is_path_by_fd(path);
    #[cfg(not(any(target_vendor = "apple", target_os = "linux")))]
    {
        let _ = path;
        false
    }
}

/// The path that reaches `rel`, a workspace-relative name a row stores, and
/// the folder to check that path from. A name below `.dohc/engine/displaced`
/// goes through the staging folder of [`staging_base`].
pub fn stored_path(database: &Path, root: &Path, rel: &Path) -> (PathBuf, PathBuf) {
    let (base, staging) = staging_base(database, root);
    if by_id(&base)
        && let Ok(name) = rel.strip_prefix(PRIVATE_PULL_DIR)
    {
        return (base, staging.with_file_name("private-pull").join(name));
    }
    match rel.strip_prefix(STAGING_DIR) {
        Ok(name) if by_id(&base) => (base, staging.join(name)),
        _ => (root.to_owned(), root.join(rel)),
    }
}

/// The workspace-relative name a row stores for `path`, a staged file. A file
/// in the staging folder of [`staging_base`] is named below
/// `.dohc/engine/displaced`, whichever path reached it.
pub(super) fn stored_name(
    database: &Path,
    root: &Path,
    path: &Path,
) -> Result<String, MaterializeError> {
    let rel = match path.strip_prefix(root) {
        Ok(rel) => rel.to_owned(),
        Err(_) => {
            let (_, staging) = staging_base(database, root);
            if let Ok(name) = path.strip_prefix(staging.with_file_name("private-pull")) {
                Path::new(PRIVATE_PULL_DIR).join(name)
            } else {
                let name = path
                    .strip_prefix(&staging)
                    .map_err(|_| MaterializeError::UnsafeTargetPath)?;
                Path::new(STAGING_DIR).join(name)
            }
        }
    };
    Ok(rel.to_string_lossy().replace('\\', "/"))
}

fn sync_staged(
    store: &EngineStore,
    staging: &Path,
    policy: DurabilityPolicy,
) -> Result<(), MaterializeError> {
    sync_parent_dir(store, Some(staging), policy)?;
    // Include newly created staging ancestors before source removal is synced.
    // A staging folder reached through the checked engine folder was the only
    // one made.
    sync_parent_dir(store, staging.parent(), policy)?;
    let engine = staging.parent().filter(|engine| !by_id(engine));
    sync_parent_dir(store, engine.and_then(Path::parent), policy)
}

/// The staging directory under an already-canonicalized root, or through the
/// engine folder of [`staging_base`]. Every component must be a real
/// directory; `create` makes the missing ones.
fn staging_dir(database: &Path, root: &Path, create: bool) -> Result<PathBuf, MaterializeError> {
    let dir = checked_staging_dir(database, root, create)?;
    #[cfg(windows)]
    readonly_link::recover_all(root, &dir).map_err(|err| MaterializeError::io(&dir, &err))?;
    Ok(dir)
}

fn checked_staging_dir(
    database: &Path,
    root: &Path,
    create: bool,
) -> Result<PathBuf, MaterializeError> {
    let (base, dir) = staging_base(database, root);
    if create {
        walk_target_components(&base, &dir, ensure_real_directory)?;
    } else {
        ensure_target_symlink_free(&base, &dir)?;
    }
    Ok(dir)
}

/// How many staged files one job can hold before its replace refuses.
const MAX_DISPLACED_NAMES: u32 = 64;

/// Job ids up to this many bytes are spelled out in staged names.
const MAX_SPELLED_JOB_ID: usize = 100;

/// The part of a staged name that names its job: the id's bytes in lowercase
/// hex, which recovery decodes back to the id, or `h` and the id's hash when
/// the id is too long for a file name.
fn staged_key(job_id: &str) -> String {
    use std::fmt::Write;
    if job_id.len() > MAX_SPELLED_JOB_ID {
        return format!("h{}", hex_sha256(job_id.as_bytes()));
    }
    let mut key = String::with_capacity(job_id.len() * 2);
    for byte in job_id.bytes() {
        let _ = write!(key, "{byte:02x}");
    }
    key
}

/// The `n`th staged name for a job. The names are fixed per job, so recovery
/// can find a staged file no row names.
fn staged_name(job_id: &str, n: u32) -> String {
    format!("{}.{n}", staged_key(job_id))
}

/// Split a staged name into its job key, or `None` for a name no replace
/// makes.
fn staged_name_key(name: &str) -> Option<&str> {
    let (key, n) = name.rsplit_once('.')?;
    let n_ok = !n.is_empty()
        && n.bytes().all(|b| b.is_ascii_digit())
        && (n == "0" || !n.starts_with('0'))
        && n.parse::<u32>().is_ok_and(|n| n < MAX_DISPLACED_NAMES);
    let lower_hex = |s: &str| s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    let key_ok = match key.strip_prefix('h') {
        Some(hash) => hash.len() == 64 && lower_hex(hash),
        None => key.len() % 2 == 0 && lower_hex(key),
    };
    (n_ok && key_ok).then_some(key)
}

fn is_staged_name(name: &str) -> bool {
    staged_name_key(name).is_some()
}

/// Whether `source_path`, the name a retained row stores, names a staged
/// original of `job_id`: a name that job's replace makes, in the folder it
/// stages into.
pub fn is_staged_original(
    store: &EngineStore,
    job_id: &str,
    source_path: &str,
) -> Result<bool, MaterializeError> {
    let Some((folder, name)) = source_path.rsplit_once('/') else {
        return Ok(false);
    };
    let staging = store.staging_location(job_id)?.unwrap_or_else(|| {
        if is_private_pull(job_id) {
            PRIVATE_PULL_DIR
        } else {
            STAGING_DIR
        }
        .to_owned()
    });
    Ok(folder == staging && staged_name_key(name) == Some(staged_key(job_id).as_str()))
}

/// Sweep-scoped lookup for staged filenames whose `job_id` exceeded
/// [`MAX_SPELLED_JOB_ID`] and was hashed to `h<sha256>`. Built lazily on the
/// first hashed key and reused across the sweep without removing entries, so
/// repeated suffixes for the same job resolve from one `list_materialization_jobs`
/// scan.
#[derive(Default)]
struct StagedJobLookup {
    hashed: Option<std::collections::HashMap<String, MaterializationJob>>,
}

impl StagedJobLookup {
    fn hashed_job(
        &mut self,
        store: &EngineStore,
        key: &str,
    ) -> Result<Option<MaterializationJob>, MaterializeError> {
        let jobs = match &self.hashed {
            Some(jobs) => jobs,
            None => {
                let mut by_key = std::collections::HashMap::new();
                for job in store.list_materialization_jobs()? {
                    if job.job_id.len() > MAX_SPELLED_JOB_ID {
                        by_key.entry(staged_key(&job.job_id)).or_insert(job);
                    }
                }
                self.hashed.insert(by_key)
            }
        };
        Ok(jobs.get(key).cloned())
    }
}

/// The job a staged name spells, and its id, when the store still has it. A
/// hashed key also matches completed jobs whose staged cleanup was interrupted.
fn staged_job(
    store: &EngineStore,
    lookup: &mut StagedJobLookup,
    key: &str,
) -> Result<(Option<String>, Option<MaterializationJob>), MaterializeError> {
    if key.starts_with('h') {
        let job = lookup.hashed_job(store, key)?;
        return Ok((job.as_ref().map(|job| job.job_id.clone()), job));
    }
    let bytes: Option<Vec<u8>> = (0..key.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&key[i..i + 2], 16).ok())
        .collect();
    let Some(job_id) = bytes.and_then(|bytes| String::from_utf8(bytes).ok()) else {
        return Ok((None, None));
    };
    if staged_key(&job_id) != key {
        return Ok((None, None));
    }
    let job = store.load_materialization_job(&job_id)?;
    Ok((Some(job_id), job))
}

/// The first staged name for this job that no row holds and no file uses.
fn unused_staged_name(
    staging: &Path,
    job_id: &str,
    taken: &[String],
) -> Result<String, MaterializeError> {
    for n in 0..MAX_DISPLACED_NAMES {
        let name = staged_name(job_id, n);
        if !taken.contains(&name) && !entry_exists(&staging.join(&name))? {
            return Ok(name);
        }
    }
    Err(MaterializeError::io(
        staging,
        &std::io::Error::from(ErrorKind::AlreadyExists),
    ))
}

/// The files in `staging` no row names, with the id and job their names
/// spell. A name no replace makes is left alone.
fn rowless_staged(
    store: &EngineStore,
    lookup: &mut StagedJobLookup,
    root: &Path,
    staging: &Path,
) -> Result<Vec<RowlessStaged>, MaterializeError> {
    let entries = match std::fs::read_dir(staging) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(MaterializeError::io(staging, &err)),
    };
    let mut found = Vec::new();
    let names = store.displacement_names()?;
    for entry in entries {
        #[cfg(feature = "fault-injection")]
        dohc_engine_storage::capture_phase::count("publication_staging_entries", 1);
        let entry = entry.map_err(|err| MaterializeError::io(staging, &err))?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Some(key) = staged_name_key(&name) else {
            continue;
        };
        if names.contains(&name)
            || store.is_retained_source(&stored_name(
                store.database_path(),
                root,
                &staging.join(&name),
            )?)?
        {
            continue;
        }
        let (job_id, job) = staged_job(store, lookup, key)?;
        let job_id = job_id.unwrap_or_else(|| key.to_owned());
        if is_private_pull(&job_id) != (staging.file_name() == Some(OsStr::new("private-pull"))) {
            // An unrecognized item in private staging must never be adopted
            // into the public recovery list.
            continue;
        }
        found.push(RowlessStaged { name, job_id, job });
    }
    Ok(found)
}

fn rowless_all(store: &EngineStore, root: &Path) -> Result<Vec<RowlessStaged>, MaterializeError> {
    let mut files = Vec::new();
    let mut lookup = StagedJobLookup::default();
    let (dirs, unavailable) = all_staging_dirs(store, root)?;
    if unavailable {
        set_recovery_unavailable(root, true);
    }
    for dir in dirs {
        files.extend(rowless_staged(store, &mut lookup, root, &dir)?);
    }
    Ok(files)
}

/// A staged file no row names.
struct RowlessStaged {
    name: String,
    /// The id its name spells, or its key when the name spells none.
    job_id: String,
    job: Option<MaterializationJob>,
}

fn staged_spec(
    name: &str,
    job_id: &str,
    workspace_id: &str,
    job: Option<&MaterializationJob>,
    now_ms: i64,
) -> DisplacementSpec {
    DisplacementSpec {
        job_id: job_id.to_owned(),
        workspace_id: workspace_id.to_owned(),
        displaced_name: name.to_owned(),
        target_path: job.map_or_else(String::new, |job| job.target_path.clone()),
        expected_sha256: match job.map(|job| &job.preimage) {
            Some(Preimage::Present(sha)) => sha.clone(),
            _ => String::new(),
        },
        content_sha256: job
            .filter(|job| job.operation == MaterializationOperation::Write)
            .map(|job| job.content_sha256.clone()),
        now_ms,
    }
}

/// Recovery order belongs to the staged name, not to whether adoption has
/// committed a row. Use the job's creation time across jobs and its reserved
/// sequence within one job, with the job id breaking timestamp ties.
fn ordered_recovery(
    store: &EngineStore,
    rowless: Vec<RowlessStaged>,
    rows: Vec<Displacement>,
) -> Result<Vec<RecoveryEntry>, MaterializeError> {
    let mut entries = std::collections::HashMap::new();
    for staged in rowless {
        let created = staged.job.as_ref().map_or(0, |job| job.created_at_ms);
        entries.insert(
            staged.name.clone(),
            (created, RecoveryEntry::Rowless(staged)),
        );
    }
    for row in rows {
        let created = store
            .load_materialization_job(&row.job_id)?
            .map_or(row.created_at_ms, |job| job.created_at_ms);
        entries.insert(
            row.displaced_name.clone(),
            (created, RecoveryEntry::Journaled(row)),
        );
    }
    let mut entries: Vec<_> = entries.into_iter().collect();
    entries.sort_by_cached_key(|(name, (created, entry))| {
        let sequence = name
            .rsplit_once('.')
            .and_then(|(_, n)| n.parse::<u32>().ok());
        std::cmp::Reverse((*created, entry.job_id().to_owned(), sequence, name.clone()))
    });
    Ok(entries.into_iter().map(|(_, (_, entry))| entry).collect())
}

enum RecoveryEntry {
    Rowless(RowlessStaged),
    Journaled(Displacement),
}

impl RecoveryEntry {
    fn job_id(&self) -> &str {
        match self {
            Self::Rowless(staged) => &staged.job_id,
            Self::Journaled(row) => &row.job_id,
        }
    }

    fn workspace_id(&self) -> &str {
        match self {
            Self::Rowless(staged) => staged
                .job
                .as_ref()
                .map_or("", |job| job.workspace_id.as_str()),
            Self::Journaled(row) => &row.workspace_id,
        }
    }

    fn recover(
        &self,
        store: &EngineStore,
        root: &Path,
        staging: &Path,
        workspace_id: &str,
        options: &MaterializeOptions<'_>,
    ) -> Result<bool, MaterializeError> {
        let staging = if matches!(self, Self::Rowless(RowlessStaged { job: None, .. })) {
            staging.to_path_buf()
        } else {
            job_staging_dir(store, root, self.job_id(), false)?
        };
        let path = match self {
            Self::Journaled(row) => Some(row.target_path.as_str()),
            Self::Rowless(staged) => staged.job.as_ref().map(|job| job.target_path.as_str()),
        };
        if let Some(path) = path
            && !path.is_empty()
            && match placement_is_held(store, root, self.workspace_id(), path, None, options.holds)
            {
                Ok(held) => held,
                Err(error @ MaterializeError::Storage(_)) => return Err(error),
                // Recovery inspects staging before it needs a resolvable target.
                Err(_) => false,
            }
        {
            return Ok(false);
        }
        match self {
            Self::Journaled(row) => recover_displacement(store, root, &staging, row, options),
            Self::Rowless(staged) => match &staged.job {
                Some(job) => recover_staged(store, root, &staging, &staged.name, job, options),
                None => keep_orphan(store, &staging, staged, workspace_id, options),
            },
        }
    }
}

/// Remove the regular file at `rel` when its bytes hash to `sha256`, so the
/// path is free. `true` when `rel` is free afterwards, absent before or
/// removed; `false`, removing nothing, when it holds anything else.
pub fn remove_file_holding(
    store: &EngineStore,
    root: &Path,
    rel: &str,
    sha256: &str,
) -> Result<bool, MaterializeError> {
    match probe_projection_target(root, rel, ProjectionTargetKind::Plaintext) {
        ProjectionTargetState::Absent => return Ok(true),
        ProjectionTargetState::Text { sha256: held }
        | ProjectionTargetState::Binary { sha256: held }
            if held == sha256 => {}
        _ => return Ok(false),
    }
    let canonical_root =
        std::fs::canonicalize(root).map_err(|err| MaterializeError::io(root, &err))?;
    let target = resolve_target(&canonical_root, rel)?;
    ensure_target_symlink_free(&canonical_root, &target)?;
    std::fs::remove_file(&target).map_err(|err| MaterializeError::io(&target, &err))?;
    sync_parent_dir(store, target.parent(), DurabilityPolicy::per_os())?;
    Ok(true)
}

/// Remove the directory at `rel` when it is empty, so a file can take its
/// name. Used when a sync page deletes the last tracked files under a path
/// and then writes a file there. Only a real, empty directory below the
/// workspace root is removed; `false` when nothing was removed. On macOS a
/// directory that holds only Finder's files, such as `.DS_Store`, is empty.
pub fn remove_empty_directory_target(
    store: &EngineStore,
    root: &Path,
    rel: &str,
) -> Result<bool, MaterializeError> {
    let canonical_root =
        std::fs::canonicalize(root).map_err(|err| MaterializeError::io(root, &err))?;
    let target = resolve_target(&canonical_root, rel)?;
    ensure_target_symlink_free(&canonical_root, &target)?;
    let Ok(metadata) = std::fs::symlink_metadata(&target) else {
        return Ok(false);
    };
    if !metadata.is_dir()
        || metadata.file_type().is_symlink()
        || metadata_is_reparse_point(&metadata)
    {
        return Ok(false);
    }
    if remove_emptied_directory(&canonical_root, rel, &target, || {}) {
        sync_parent_dir(store, target.parent(), DurabilityPolicy::per_os())?;
        Ok(true)
    } else {
        Ok(false)
    }
}

/// Remove the directory at `rel` if it is empty. On Unix every step goes
/// through directory handles opened without following a link, so a folder
/// swapped for a link cannot point a deletion outside the workspace. On macOS
/// Finder's files go first when they are all the directory holds;
/// `after_inspect` runs between that check and the deletion.
#[cfg(unix)]
fn remove_emptied_directory(
    root: &Path,
    rel: &str,
    target: &Path,
    after_inspect: impl FnOnce(),
) -> bool {
    use rustix::fs::{AtFlags, Mode, OFlags};
    let relative = Path::new(rel);
    let Some(leaf) = relative.file_name() else {
        return false;
    };
    let parent = relative.parent().unwrap_or_else(|| Path::new(""));
    let Ok(Some(parent_fd)) = open_secret_parent_unix(root, parent, target, false) else {
        return false;
    };
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let Ok(directory) = rustix::fs::openat(&parent_fd, leaf, flags, Mode::empty()) else {
        return false;
    };
    #[cfg(target_vendor = "apple")]
    {
        let finder_files = finder_files_only(&directory);
        after_inspect();
        for name in finder_files.into_iter().flatten() {
            let _ = rustix::fs::unlinkat(&directory, name.as_c_str(), AtFlags::empty());
        }
    }
    #[cfg(not(target_vendor = "apple"))]
    {
        // Only macOS removes metadata, so the open only proved this is a
        // directory and not a link.
        drop(directory);
        after_inspect();
    }
    rustix::fs::unlinkat(&parent_fd, leaf, AtFlags::REMOVEDIR).is_ok()
}

#[cfg(not(unix))]
fn remove_emptied_directory(
    _root: &Path,
    _rel: &str,
    target: &Path,
    after_inspect: impl FnOnce(),
) -> bool {
    after_inspect();
    std::fs::remove_dir(target).is_ok()
}

/// The names in `directory` when every entry is a regular file Finder wrote,
/// such as `.DS_Store`. `None` when anything else is there.
#[cfg(target_vendor = "apple")]
fn finder_files_only(directory: &rustix::fd::OwnedFd) -> Option<Vec<std::ffi::CString>> {
    use rustix::fs::{AtFlags, FileType};
    let mut entries = rustix::fs::Dir::read_from(directory).ok()?;
    let mut names = Vec::new();
    while let Some(entry) = entries.read() {
        let entry = entry.ok()?;
        let name = entry.file_name();
        if matches!(name.to_bytes(), b"." | b"..") {
            continue;
        }
        let regular = rustix::fs::statat(directory, name, AtFlags::SYMLINK_NOFOLLOW)
            .is_ok_and(|stat| FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile);
        let finder = name.to_str().is_ok_and(|text| {
            crate::floor::is_finder_metadata_file(&crate::floor::normalize_segment(text))
        });
        if !regular || !finder {
            return None;
        }
        names.push(name.to_owned());
    }
    Some(names)
}

fn unavailable_recovery_roots() -> &'static std::sync::Mutex<std::collections::HashSet<PathBuf>> {
    static ROOTS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<PathBuf>>> =
        std::sync::OnceLock::new();
    ROOTS.get_or_init(Default::default)
}

fn set_recovery_unavailable(root: &Path, unavailable: bool) {
    if let Ok(mut roots) = unavailable_recovery_roots().lock() {
        if unavailable {
            roots.insert(root.to_owned());
        } else {
            roots.remove(root);
        }
    }
}

/// Whether the latest recovery scan could not read this workspace's staging directory.
pub fn workspace_recovery_unavailable(root: &Path) -> bool {
    std::fs::canonicalize(root).ok().is_some_and(|root| {
        unavailable_recovery_roots()
            .lock()
            .is_ok_and(|roots| roots.contains(&root))
    })
}

/// Resolve every staged file a crash or a failed return left under `root`:
/// open rows, kept files whose bytes could not be read before, and staged
/// files no row names, even when their job is finished or gone. A file that
/// stays staged makes its still-pending job conflict, so the person is told.
/// `workspace_id` narrows the sweep the way the replay it precedes is
/// narrowed; `None` sweeps everything. A file whose path is blocked or
/// unreadable stays for the next sweep, and a staging directory that is not
/// a real directory is not swept.
pub fn recover_displacements(
    store: &EngineStore,
    root: &Path,
    workspace_id: Option<&str>,
    options: &MaterializeOptions<'_>,
) -> Result<(), MaterializeError> {
    if store.is_passive() {
        return Ok(());
    }
    let canonical_root =
        std::fs::canonicalize(root).map_err(|err| MaterializeError::io(root, &err))?;
    let (dirs, mut unavailable) = all_staging_dirs(store, &canonical_root)?;
    for dir in &dirs {
        match recover_displacements_in(store, &canonical_root, dir, workspace_id, options) {
            Ok(()) => {}
            Err(
                error @ MaterializeError::Io {
                    kind: ErrorKind::Interrupted,
                    ..
                },
            ) => return Err(error),
            Err(MaterializeError::Storage(e)) => {
                set_recovery_unavailable(&canonical_root, true);
                return Err(e.into());
            }
            Err(error) => {
                unavailable = true;
                eprintln!(
                    "materialization recovery directory {}: {error}",
                    dir.display()
                );
            }
        }
    }
    // One verdict for the entire sweep. A later healthy directory cannot clear
    // an earlier failure; a subsequent complete healthy sweep can.
    set_recovery_unavailable(&canonical_root, unavailable);
    staged_dacl::keep_all_private(store, &dirs, options.now_ms)
}

fn recover_displacements_in(
    store: &EngineStore,
    canonical_root: &Path,
    staging: &Path,
    workspace_id: Option<&str>,
    options: &MaterializeOptions<'_>,
) -> Result<(), MaterializeError> {
    let mut lookup = StagedJobLookup::default();
    let rowless = rowless_staged(store, &mut lookup, canonical_root, staging)?;
    // Only a storage failure stops the sweep; any other failure leaves that
    // file for the next one.
    let settle = |recovered: Result<bool, MaterializeError>, job_id: &str| match recovered {
        Ok(true) => conflict_if_pending(store, job_id, options.now_ms),
        Ok(false) => Ok(()),
        Err(MaterializeError::Storage(err)) => Err(err.into()),
        Err(_) => Ok(()),
    };
    // Adopt unknown rowless files together before restoring any of them.
    let mut adopt = Vec::new();
    for staged in &rowless {
        if is_private_pull(&staged.job_id) {
            // Do not turn a rowless original into a returnable Open row.
            continue;
        }
        if let Some(job) = &staged.job
            && workspace_id.is_some_and(|id| !job.workspace_id.is_empty() && id != job.workspace_id)
        {
            continue;
        }
        let spec = staged_spec(
            &staged.name,
            &staged.job_id,
            staged
                .job
                .as_ref()
                .map_or(workspace_id.unwrap_or_default(), |job| {
                    job.workspace_id.as_str()
                }),
            staged.job.as_ref(),
            options.now_ms,
        );
        let inspected = inspect_displaced(
            store,
            &staging.join(&staged.name),
            &spec.expected_sha256,
            spec.content_sha256.as_deref(),
        )?;
        if !matches!(inspected, Inspected::Known { .. } | Inspected::Missing) {
            adopt.push(spec);
        }
    }
    if !adopt.is_empty() {
        sync_staged(store, staging, options.policy)?;
        store.open_displacements(&adopt)?;
    }
    if !adopt.is_empty()
        && should_crash(
            options.faults,
            FaultPoint::MaterializeAfterDisplacementJournal,
        )
    {
        return Err(MaterializeError::io(
            staging,
            &std::io::Error::from(ErrorKind::Interrupted),
        ));
    }
    // Only sweep private originals with their own checked directory. A
    // failure to open it must not look like a missing staged file.
    let private = staging.file_name() == Some(OsStr::new("private-pull"));
    let mut rows = store.list_unsettled_displacements()?;
    rows.retain(|row| is_private_pull(&row.job_id) == private);
    for entry in ordered_recovery(store, rowless, rows)? {
        if workspace_id
            .is_some_and(|id| !entry.workspace_id().is_empty() && entry.workspace_id() != id)
        {
            continue;
        }
        let recovered = entry.recover(
            store,
            canonical_root,
            staging,
            workspace_id.unwrap_or(""),
            options,
        );
        settle(recovered, entry.job_id())?;
    }
    cleanup_staging_directory(store, canonical_root, staging)?;
    Ok(())
}

/// Keep a staged file no job identifies where it is, with a kept row as the
/// evidence. `true` unless the file is gone.
fn keep_orphan(
    store: &EngineStore,
    staging: &Path,
    staged: &RowlessStaged,
    workspace_id: &str,
    options: &MaterializeOptions<'_>,
) -> Result<bool, MaterializeError> {
    // An empty expected hash matches nothing, so the file is never known.
    let inspected = inspect_displaced(store, &staging.join(&staged.name), "", None)?;
    if matches!(inspected, Inspected::Missing) {
        return Ok(false);
    }
    store.keep_displacement(
        &staged_spec(
            &staged.name,
            &staged.job_id,
            workspace_id,
            None,
            options.now_ms,
        ),
        keep_sha256(&inspected),
    )?;
    Ok(true)
}

fn conflict_if_pending(
    store: &EngineStore,
    job_id: &str,
    now_ms: i64,
) -> Result<(), MaterializeError> {
    if job_is_pending(store, job_id)? {
        store.mark_materialization_conflict(job_id, now_ms)?;
    }
    Ok(())
}

fn job_is_pending(store: &EngineStore, job_id: &str) -> Result<bool, MaterializeError> {
    Ok(store
        .load_materialization_job(job_id)?
        .is_some_and(|job| job.status == JobStatus::Pending))
}

/// Resolve the unfinished staged files of one path, from any job. The actor
/// runs this, without backoff sleeps, before it refuses an absence it cannot
/// confirm, so a staged file that could not go back when its replace ran
/// gets another try as soon as capture or a delete looks at the path. The
/// sweep keeps retrying with backoff.
pub fn recover_path_displacements(
    store: &EngineStore,
    root: &Path,
    workspace_id: &str,
    path: &str,
    options: &MaterializeOptions<'_>,
) -> Result<(), MaterializeError> {
    if store.is_passive() {
        return Ok(());
    }
    let canonical_root =
        std::fs::canonicalize(root).map_err(|err| MaterializeError::io(root, &err))?;
    let staging = staging_dir(store.database_path(), &canonical_root, false)?;
    let rowless = rowless_all(store, &canonical_root)?
        .into_iter()
        .filter(|staged| {
            staged
                .job
                .as_ref()
                .is_some_and(|job| job_targets(job, workspace_id, path))
        })
        .collect();
    let rows = store.list_unsettled_displacements_for_path(workspace_id, path)?;
    for entry in ordered_recovery(store, rowless, rows)? {
        if entry.recover(store, &canonical_root, &staging, workspace_id, options)? {
            conflict_if_pending(store, entry.job_id(), options.now_ms)?;
        }
    }
    let (dirs, _) = all_staging_dirs(store, &canonical_root)?;
    staged_dacl::keep_all_private(store, &dirs, options.now_ms)
}

/// What [`save_kept_displacement`] did with a kept file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KeptCopySave {
    /// The kept file is now this visible workspace-relative path.
    Saved(String),
    /// The workspace has no kept row under that id, or its file was already
    /// gone. A row whose file is gone is ended too.
    Gone,
    /// No free sibling name fits the engine's and the OS's name and path
    /// limits and keeps the original's classification, so capture could not
    /// record a copy.
    /// The file stays at its hidden name, and its row stays.
    NoValidName,
}

/// Move a kept file from staging to a visible copy beside
/// its path, `name (kept copy).ext`, and end its row. Capture then records
/// the copy like any new file, and the person or an agent can open, compare
/// or delete it.
///
/// The move never replaces a file, and the row ends only once the hidden
/// name is gone, so kept bytes are never left under two names unreported.
/// Where no sibling name would be recorded by capture, the file and its row
/// stay.
pub fn save_kept_displacement(
    store: &EngineStore,
    root: &Path,
    workspace_id: &str,
    displacement_id: i64,
    options: &MaterializeOptions<'_>,
) -> Result<KeptCopySave, MaterializeError> {
    require_materialization_owner(store)?;
    let Some(row) = store
        .list_kept_displacements(workspace_id)?
        .into_iter()
        .find(|row| row.displacement_id == displacement_id && !is_private_pull(&row.job_id))
    else {
        return Ok(KeptCopySave::Gone);
    };
    if !is_staged_name(&row.displaced_name) {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    let canonical_root =
        std::fs::canonicalize(root).map_err(|err| MaterializeError::io(root, &err))?;
    let staging = job_staging_dir(store, &canonical_root, &row.job_id, false)?;
    let kept = staging.join(&row.displaced_name);
    if !entry_exists(&kept)? {
        store.resolve_displacement(
            displacement_id,
            DisplacementResolution::Discard,
            None,
            options.now_ms,
        )?;
        if let Err(error) = cleanup_staging_directory(store, &canonical_root, &staging) {
            eprintln!("materialization staging cleanup: {error}");
        }
        return Ok(KeptCopySave::Gone);
    }
    // Orphan staging files have no original path. Keep them available through
    // the recovery folder rather than guessing a name or file classification.
    if row.target_path.is_empty() {
        return Ok(KeptCopySave::NoValidName);
    }
    let target = resolve_target(&canonical_root, &row.target_path)?;
    match ensure_target_symlink_free(&canonical_root, &target) {
        Err(err) if names_too_long(&err) => return Ok(KeptCopySave::NoValidName),
        checked => checked?,
    }
    let (parent, file_name) = match row.target_path.rsplit_once('/') {
        Some((parent, name)) => (Some(parent), name),
        None => (None, row.target_path.as_str()),
    };
    let original_class = classify_engine_file_path(&row.target_path);
    let name_budget = MAX_KEPT_COPY_NAME_BYTES.min(
        MAX_CANONICAL_WORKSPACE_PATH_BYTES
            .saturating_sub(parent.map_or(0, |parent| parent.len() + 1)),
    );
    // macOS refuses a whole path of PATH_MAX bytes, its NUL included, so the
    // copy's full path must fit too.
    #[cfg(target_vendor = "apple")]
    let name_budget = name_budget.min(
        APPLE_PATH_MAX.saturating_sub(target.parent().map_or(0, |dir| dir.as_os_str().len() + 2)),
    );
    for n in 1..=MAX_DISPLACED_NAMES {
        let Some(name) = kept_copy_name(file_name, n, name_budget) else {
            return Ok(KeptCopySave::NoValidName);
        };
        let copy_path = match parent {
            Some(parent) => format!("{parent}/{name}"),
            None => name.clone(),
        };
        // The copy must be a path capture records, under the same rule as the
        // original: never ignored, and never a secret turned plain or back.
        let (class, normalized) = classify_engine_file_path_normalized(&copy_path);
        if class == PathClassification::Ignored
            || class != original_class
            || normalized.as_deref() != Some(copy_path.as_str())
        {
            return Ok(KeptCopySave::NoValidName);
        }
        let copy = sibling_with_name(&target, &name);
        let exists = match entry_exists(&copy) {
            Err(err) if names_too_long(&err) => return Ok(KeptCopySave::NoValidName),
            exists => exists?,
        };
        // A copy that is the kept file itself, linked before a crash or a
        // failed unlink, is this save's own: finish it. Anything else at the
        // name, even with the same bytes, is another file.
        if exists {
            if !is_same_file(&kept, &copy).map_err(|err| MaterializeError::io(&copy, &err))? {
                continue;
            }
            #[cfg(windows)]
            staged_dacl::leave(store, &kept, options.now_ms, || {
                remove_placement_link(&kept, &copy)
                    .map(|()| true)
                    .map_err(|err| MaterializeError::io(&kept, &err))
            })?;
            #[cfg(not(windows))]
            std::fs::remove_file(&kept).map_err(|err| MaterializeError::io(&kept, &err))?;
        } else {
            match staged_dacl::leave(store, &kept, options.now_ms, || {
                move_kept_copy(&kept, &copy, options)
            }) {
                Ok(true) => {}
                Ok(false) => continue,
                Err(err) if names_too_long(&err) => return Ok(KeptCopySave::NoValidName),
                Err(err) => return Err(err),
            }
        }
        sync_parent_dir(store, copy.parent(), options.policy)?;
        sync_staged(store, &staging, options.policy)?;
        store.resolve_displacement(
            displacement_id,
            DisplacementResolution::Discard,
            None,
            options.now_ms,
        )?;
        if let Err(error) = cleanup_staging_directory(store, &canonical_root, &staging) {
            eprintln!("materialization staging cleanup: {error}");
        }
        return Ok(KeptCopySave::Saved(copy_path));
    }
    Ok(KeptCopySave::NoValidName)
}

/// Move the kept file to `copy` without replacing anything there. `false`
/// when something is already at `copy`.
///
/// Linux and macOS try one exclusive rename first. A Unix filesystem without
/// it links the copy and then unlinks the hidden name; unlike
/// [`rename_no_replace`], a failed unlink is an error, so the row stays and
/// the next save finishes it. Windows and Unix filesystems with neither
/// use [`place_attempt`], so a
/// check-then-rename is recorded like any other placement's.
fn move_kept_copy(
    kept: &Path,
    copy: &Path,
    options: &MaterializeOptions<'_>,
) -> Result<bool, MaterializeError> {
    #[cfg(not(windows))]
    {
        match move_file_no_replace(kept, copy) {
            Ok(()) => return Ok(true),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => return Ok(false),
            Err(err) if err.kind() == ErrorKind::Unsupported => {}
            Err(err) => return Err(MaterializeError::io(copy, &err)),
        }
        match std::fs::hard_link(kept, copy) {
            Ok(()) => {
                std::fs::remove_file(kept).map_err(|err| MaterializeError::io(kept, &err))?;
                return Ok(true);
            }
            Err(err) if err.kind() == ErrorKind::AlreadyExists => return Ok(false),
            Err(err) if hard_links_unsupported(&err) => {}
            Err(err) => return Err(MaterializeError::io(copy, &err)),
        }
    }
    match place_attempt(options.replacer, kept, copy)? {
        Attempt::Done(placed) => Ok(placed),
        Attempt::Locked(err) => Err(MaterializeError::io(copy, &err)),
    }
}

/// Whether the visible copy is the same regular file as the staged copy,
/// left under both names by an interrupted hard-link placement.
fn is_same_file(kept: &Path, copy: &Path) -> std::io::Result<bool> {
    for path in [kept, copy] {
        let metadata = std::fs::symlink_metadata(path)?;
        if !metadata.is_file() || metadata_is_reparse_point(&metadata) {
            return Ok(false);
        }
    }
    same_file::is_same_file(kept, copy)
}

/// `notes (kept copy).md`, then `notes (kept copy 2).md`, within `budget`
/// bytes. A name with no extension, or only a leading dot, takes the suffix
/// at its end. The stem gives up bytes, never splitting a character; the
/// suffix and the extension stay whole. `None` when not one stem byte fits.
fn kept_copy_name(file_name: &str, n: u32, budget: usize) -> Option<String> {
    let suffix = match n {
        1 => " (kept copy)".to_owned(),
        n => format!(" (kept copy {n})"),
    };
    let (stem, extension) = match file_name.rfind('.') {
        Some(dot) if dot > 0 && file_name.len() - dot + suffix.len() < budget => {
            file_name.split_at(dot)
        }
        _ => (file_name, ""),
    };
    let mut keep = budget
        .checked_sub(suffix.len() + extension.len())?
        .min(stem.len());
    while !stem.is_char_boundary(keep) {
        keep -= 1;
    }
    (keep > 0).then(|| format!("{}{suffix}{extension}", &stem[..keep]))
}

/// The longest file name, in UTF-8 bytes, a kept copy takes. Most file
/// systems allow 255 bytes or 255 UTF-16 units per name, and 255 bytes of
/// UTF-8 never needs more than 255 UTF-16 units.
const MAX_KEPT_COPY_NAME_BYTES: usize = 255;

/// macOS `PATH_MAX`: the bytes of a whole path, its NUL included.
#[cfg(target_vendor = "apple")]
const APPLE_PATH_MAX: usize = 1_024;

/// Whether the OS refused a path as too long, or as a name it cannot hold.
/// No kept copy can take such a path, so the file stays kept.
fn names_too_long(err: &MaterializeError) -> bool {
    matches!(
        err,
        MaterializeError::Io {
            kind: ErrorKind::InvalidFilename,
            ..
        }
    )
}

/// Whether a replace left `path`'s file staged where it may still go back:
/// an open row names it, or a pending job that targets it staged a file no
/// row names yet. Capture must not record such a path as deleted.
pub fn path_is_displaced(
    store: &EngineStore,
    root: &Path,
    workspace_id: &str,
    path: &str,
) -> Result<bool, MaterializeError> {
    if store.path_is_displaced(workspace_id, path)? {
        return Ok(true);
    }
    if !store.has_pending_materialization_for_path(workspace_id, path)? {
        return Ok(false);
    }
    let canonical_root =
        std::fs::canonicalize(root).map_err(|err| MaterializeError::io(root, &err))?;
    Ok(rowless_all(store, &canonical_root)?.iter().any(|staged| {
        staged.job.as_ref().is_some_and(|job| {
            job.status == JobStatus::Pending && job_targets(job, workspace_id, path)
        })
    }))
}

fn job_targets(job: &MaterializationJob, workspace_id: &str, path: &str) -> bool {
    job.target_path == path
        && (workspace_id.is_empty()
            || job.workspace_id.is_empty()
            || job.workspace_id == workspace_id)
}

/// Resolve this job's staged files, and any other job's open rows for the
/// same path, before it runs, including a staged file no row names because
/// the run that staged it stopped. Returns the staging directory with the
/// names this job's rows hold, and `true` when a file held bytes the store
/// does not have and could not go back to its path.
fn recover_job_displacements(
    store: &EngineStore,
    root: &Path,
    _target: &Path,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<(Staging, bool), MaterializeError> {
    // Only a job that expects a file can stage one.
    let path_rows =
        store.list_unsettled_displacements_for_path(&job.workspace_id, &job.target_path)?;
    if matches!(job.preimage, Preimage::Absent) && path_rows.is_empty() {
        return Ok((
            Staging {
                root: root.to_owned(),
                dir: staging_base(store.database_path(), root).1,
                taken: Vec::new(),
            },
            false,
        ));
    }
    let dir = job_staging_dir(
        store,
        root,
        &job.job_id,
        matches!(job.preimage, Preimage::Present(_)),
    )
    .map_err(|_| {
        set_recovery_unavailable(root, true);
        MaterializeError::RecoveryUnavailable
    })?;
    let mut rows = store.list_displacements_for_job(&job.job_id)?;
    let mut taken: Vec<String> = rows.iter().map(|row| row.displaced_name.clone()).collect();
    taken.extend(store.retained_names_for_job(&job.job_id)?);
    let rowless = job_staged_names(&dir, &job.job_id, _target, &taken).inspect_err(|error| {
        if matches!(error, MaterializeError::RecoveryUnavailable) {
            set_recovery_unavailable(root, true);
        }
    })?;
    for row in path_rows {
        if !rows
            .iter()
            .any(|seen| seen.displacement_id == row.displacement_id)
        {
            rows.push(row);
        }
    }
    rows.retain(|row| row.state == DisplacementState::Open || row.displaced_sha256.is_none());
    if rows.is_empty() && rowless.is_empty() {
        return Ok((
            Staging {
                root: root.to_owned(),
                dir,
                taken,
            },
            false,
        ));
    }
    let rowless = rowless
        .into_iter()
        .map(|name| RowlessStaged {
            name,
            job_id: job.job_id.clone(),
            job: Some(job.clone()),
        })
        .collect();
    let mut kept = false;
    for entry in ordered_recovery(store, rowless, rows)? {
        let other_pending = entry.job_id() != job.job_id && job_is_pending(store, entry.job_id())?;
        kept |= entry.recover(store, root, &dir, &job.workspace_id, options)?
            && (!other_pending || job_is_pending(store, entry.job_id())?);
    }
    taken = store
        .list_displacements_for_job(&job.job_id)?
        .into_iter()
        .map(|row| row.displaced_name)
        .collect();
    taken.extend(store.retained_names_for_job(&job.job_id)?);
    Ok((
        Staging {
            root: root.to_owned(),
            dir,
            taken,
        },
        kept,
    ))
}

fn job_staged_names(
    dir: &Path,
    job_id: &str,
    _target: &Path,
    taken: &[String],
) -> Result<Vec<String>, MaterializeError> {
    #[cfg(feature = "fault-injection")]
    dohc_engine_storage::capture_phase::count("publication_recovery_fs_calls", 1);
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => {
            return Err(if cfg!(windows) {
                MaterializeError::RecoveryUnavailable
            } else {
                MaterializeError::io(dir, &err)
            });
        }
    };
    let key = staged_key(job_id);
    let mut found = std::collections::BTreeMap::new();
    for entry in entries {
        #[cfg(feature = "fault-injection")]
        dohc_engine_storage::capture_phase::count("publication_staging_entries", 1);
        let entry = entry.map_err(|err| MaterializeError::io(dir, &err))?;
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        #[cfg(windows)]
        let incoming = readonly_link::incoming_name(&name).unwrap_or(&name);
        #[cfg(not(windows))]
        let incoming = name.as_str();
        if staged_name_key(incoming) != Some(key.as_str()) {
            continue;
        }
        let sequence = incoming.rsplit_once('.').unwrap().1.parse::<u32>().unwrap();
        let entry = found
            .entry(sequence)
            .or_insert_with(|| (incoming.to_owned(), false));
        entry.1 |= incoming == name.as_str();
    }
    // Finish enumeration before recovery removes journals from this directory.
    let mut rowless = Vec::new();
    for (name, exists) in found.into_values() {
        #[cfg(windows)]
        readonly_link::recover_one(&dir.join(&name), _target)
            .map_err(|err| MaterializeError::io(dir, &err))?;
        if exists && !taken.contains(&name) {
            rowless.push(name);
        }
    }
    Ok(rowless)
}

#[cfg(test)]
mod staging_scan_tests;

/// Settle a staged file no row names, for the job its name spells. A write
/// whose temp is still beside an empty target never placed its content, so
/// the file goes back and the job runs again against it. Any other staged
/// file is judged like a finished replace: deleted when its bytes are known,
/// otherwise given an open row and put back. Returns `true` when it stays
/// staged.
fn recover_staged(
    store: &EngineStore,
    root: &Path,
    staging: &Path,
    name: &str,
    job: &MaterializationJob,
    options: &MaterializeOptions<'_>,
) -> Result<bool, MaterializeError> {
    if is_checked_pull(&job.job_id) {
        // A missing journal cannot prove that the pull had not placed the
        // new version before a crash. Never restore it into the synced tree.
        let spec = staged_spec(
            name,
            &job.job_id,
            &job.workspace_id,
            Some(job),
            options.now_ms,
        );
        let inspected = inspect_displaced(store, &staging.join(name), "", None)?;
        store.keep_displacement(&spec, keep_sha256(&inspected))?;
        return Ok(true);
    }
    let target = resolve_target(root, &job.target_path)?;
    ensure_target_symlink_free(root, &target)?;
    let staged = staging.join(name);
    #[cfg(windows)]
    if placement_is_linked(&staged, &target).map_err(|err| MaterializeError::io(&staged, &err))? {
        return return_displaced(store, &target, &staged, options).map(|returned| !returned);
    }
    let write = job.operation == MaterializationOperation::Write;
    if write
        && !entry_exists(&target)?
        && entry_exists(&temp_sibling(&target, &job.job_id))?
        && return_displaced(store, &target, &staged, options)?
    {
        return Ok(false);
    }
    let spec = staged_spec(
        name,
        &job.job_id,
        &job.workspace_id,
        Some(job),
        options.now_ms,
    );
    match inspect_displaced(
        store,
        &staged,
        &spec.expected_sha256,
        spec.content_sha256.as_deref(),
    )? {
        known @ (Inspected::Known { .. } | Inspected::Missing) => {
            dispose_known(store, root, &staged, &spec, &known, options.now_ms)?;
            Ok(false)
        }
        unknown => {
            let moved = Moved::open(store, spec, staging)?;
            swap_back(store, &target, &moved, &unknown, options)
        }
    }
}

/// Resolve one open row, or inspect a kept file again. An open row names
/// bytes the store lacks, so its file goes back to an empty target name and
/// the job, if pending, runs again against it. Otherwise the file is deleted
/// when its bytes are now known, and goes back to its path, moving what is
/// there aside, when they are not. A file no job identifies stays where it
/// is. A note's own text that its write moved off the file or was keeping
/// stays kept and marks the write conflict. Returns `true` when a file stays
/// staged.
fn recover_displacement(
    store: &EngineStore,
    root: &Path,
    staging: &Path,
    displacement: &Displacement,
    options: &MaterializeOptions<'_>,
) -> Result<bool, MaterializeError> {
    if !is_staged_name(&displacement.displaced_name) {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    let exclusive;
    let options = if is_checked_pull(&displacement.job_id) {
        exclusive = MaterializeOptions {
            replacer: &pull::Exclusive,
            ..*options
        };
        &exclusive
    } else {
        options
    };
    let moved = Moved::from_row(displacement, staging);
    #[cfg(windows)]
    if displacement.job_id.starts_with("pull-original_") {
        return private_draft::recover(store, root, staging, displacement, options.now_ms);
    }
    if is_checked_pull(&displacement.job_id) && displacement.state == DisplacementState::Kept {
        // A missing or changed original is not permission to forget the row.
        return Ok(true);
    }
    if !entry_exists(&moved.path)? {
        store.resolve_displacement(
            moved.displacement_id,
            DisplacementResolution::Discard,
            None,
            options.now_ms,
        )?;
        return Ok(false);
    }
    // Save may have linked the visible copy but stopped before unlinking
    // staging. Leave both names and the row for the next Save to finish. A
    // kept file that cannot be opened is also left staged.
    if displacement.state == DisplacementState::Kept
        && open_displaced(&moved.path)
            .ok()
            .and_then(|file| crate::identity::link_count(&file))
            .is_none_or(|count| count > 1)
    {
        return Ok(true);
    }
    if displacement.target_path.is_empty() {
        let inspected = moved.inspect(store)?;
        store.resolve_displacement(
            moved.displacement_id,
            keep_resolution(&inspected),
            None,
            options.now_ms,
        )?;
        return Ok(true);
    }
    let target = resolve_target(root, &displacement.target_path)?;
    ensure_target_symlink_free(root, &target)?;
    #[cfg(windows)]
    if placement_is_linked(&moved.path, &target)
        .map_err(|err| MaterializeError::io(&moved.path, &err))?
    {
        if return_displaced(store, &target, &moved.path, options)? {
            store.resolve_displacement(
                moved.displacement_id,
                DisplacementResolution::Discard,
                None,
                options.now_ms,
            )?;
            return Ok(false);
        }
        return Ok(true);
    }
    if displacement.state == DisplacementState::Open
        && displacement.job_id.starts_with("ydoc-mat_")
        && displacement.content_sha256.as_deref() == Some(displacement.expected_sha256.as_str())
        && store
            .load_materialization_job(&displacement.job_id)?
            .is_some_and(|job| {
                job.preimage != Preimage::Present(displacement.expected_sha256.clone())
            })
        && matches!(moved.inspect(store)?, Inspected::Known { .. })
    {
        store.resolve_displacement(
            moved.displacement_id,
            DisplacementResolution::Keep {
                displaced_sha256: Some(&displacement.expected_sha256),
            },
            Some((&displacement.job_id, JobStatus::Conflict)),
            options.now_ms,
        )?;
        return Ok(true);
    }
    if displacement.state == DisplacementState::Open
        && !entry_exists(&target)?
        && return_displaced(store, &target, &moved.path, options)?
    {
        store.resolve_displacement(
            moved.displacement_id,
            DisplacementResolution::Discard,
            None,
            options.now_ms,
        )?;
        return Ok(false);
    }
    match moved.inspect(store)? {
        known @ (Inspected::Known { .. } | Inspected::Missing) => {
            let spec = DisplacementSpec {
                job_id: displacement.job_id.clone(),
                workspace_id: displacement.workspace_id.clone(),
                target_path: displacement.target_path.clone(),
                displaced_name: displacement.displaced_name.clone(),
                expected_sha256: displacement.expected_sha256.clone(),
                content_sha256: displacement.content_sha256.clone(),
                now_ms: options.now_ms,
            };
            dispose_known(store, root, &moved.path, &spec, &known, options.now_ms)?;
            store.resolve_displacement(
                moved.displacement_id,
                DisplacementResolution::Discard,
                None,
                options.now_ms,
            )?;
            Ok(false)
        }
        other if displacement.state == DisplacementState::Kept => {
            // Inspected again and still not known: record what it holds now.
            store.resolve_displacement(
                moved.displacement_id,
                keep_resolution(&other),
                None,
                options.now_ms,
            )?;
            Ok(true)
        }
        unknown => swap_back(store, &target, &moved, &unknown, options),
    }
}

/// The current on-disk state of a target, read without following a symlink and
/// bounded to the materialization cap.
enum CurrentTarget {
    Absent,
    Present(Vec<u8>),
    /// Present but larger than the cap (or otherwise not comparable). Never
    /// matches a preimage/desired hash, so it always routes to conflict.
    Oversized,
}

fn read_current_no_follow(target: &Path) -> Result<CurrentTarget, MaterializeError> {
    match open_current_no_follow(target)? {
        Ok(file) => read_current_file(file, target),
        Err(current) => Ok(current),
    }
}

/// Open a target as [`read_current_no_follow`] reads it, or say what is there
/// instead. A pipe opens at once and is no file to its readers.
fn open_current_no_follow(
    target: &Path,
) -> Result<Result<std::fs::File, CurrentTarget>, MaterializeError> {
    #[cfg(unix)]
    let file = match open_current_at_unix(rustix::fs::CWD, target.as_os_str(), target)? {
        Ok(file) => file,
        Err(current) => return Ok(Err(current)),
    };

    #[cfg(windows)]
    let file = {
        use std::os::windows::fs::OpenOptionsExt;
        let mut options = std::fs::OpenOptions::new();
        options
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
        match options.open(target) {
            Ok(file) => file,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Err(CurrentTarget::Absent)),
            // A handle held without read sharing fails the preimage read
            // before the replace loop can classify it. Name the lock here
            // too: the job stays pending either way, and callers key
            // their retry contract off `FileLocked`, not the io grab-bag.
            Err(err) => return Err(terminal_lock_classification(err, target)),
        }
    };

    #[cfg(not(any(unix, windows)))]
    let file = match std::fs::File::open(target) {
        Ok(file) => file,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Err(CurrentTarget::Absent)),
        Err(err) => return Err(MaterializeError::io(target, &err)),
    };

    Ok(Ok(file))
}

fn read_current_file(
    file: std::fs::File,
    display_path: &Path,
) -> Result<CurrentTarget, MaterializeError> {
    // The open is not the only place a lock speaks. A
    // byte-range lock (`LockFileEx`) leaves the handle openable and fails the
    // read with ERROR_LOCK_VIOLATION, so classifying only the open sent that
    // file down the terminal io path — no retry, for a lock that releases.
    // Same narrow rule as the open: 32/33 only, ACL denials stay terminal.
    let metadata = file
        .metadata()
        .map_err(|err| terminal_lock_classification(err, display_path))?;
    if metadata.file_type().is_symlink() || metadata_is_reparse_point(&metadata) {
        return Err(MaterializeError::SymlinkTarget);
    }
    if !metadata.is_file() {
        return Ok(CurrentTarget::Oversized);
    }
    let mut limited = file.take((MAX_MATERIALIZE_BYTES as u64) + 1);
    let mut buf = Vec::new();
    limited
        .read_to_end(&mut buf)
        .map_err(|err| terminal_lock_classification(err, display_path))?;
    if buf.len() > MAX_MATERIALIZE_BYTES {
        return Ok(CurrentTarget::Oversized);
    }
    Ok(CurrentTarget::Present(buf))
}

/// Whether the current on-disk state matches the job's expected preimage.
fn preimage_matches(preimage: &Preimage, current: &CurrentTarget) -> bool {
    match (preimage, current) {
        (Preimage::Absent, CurrentTarget::Absent) => true,
        (Preimage::Present(expected), CurrentTarget::Present(bytes)) => {
            &hex_sha256(bytes) == expected
        }
        _ => false,
    }
}

/// Whether a hold on `held` covers `path`: the same path in any case or
/// Unicode normalization, or a path beneath it. Aliases deliberately over-hold
/// distinct paths on case-sensitive volumes.
pub fn path_is_held(held: &str, path: &str) -> bool {
    let (held, path) = (path_collision_key(held), path_collision_key(path));
    path == held
        || path
            .strip_prefix(&held)
            .is_some_and(|tail| tail.starts_with('/'))
}

/// Whether a durable capture hold in `workspace` covers `path`.
pub fn placement_is_held_in(
    store: &EngineStore,
    workspace: &str,
    path: &str,
) -> Result<bool, StorageError> {
    Ok(store
        .held_paths(workspace)?
        .iter()
        .any(|held| path_is_held(held, path)))
}

/// Protect lexical aliases and held ancestors on every platform. Filesystem
/// aliases are checked only here, after the placement boundary resolves them.
fn placement_is_held(
    store: &EngineStore,
    root: &Path,
    workspace: &str,
    path: &str,
    target: Option<&Path>,
    holds: Option<&PlacementHolds>,
) -> Result<bool, MaterializeError> {
    if target.is_some_and(|target| target.strip_prefix(root).is_err()) {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    if let Some(holds) = holds.filter(|holds| holds.workspace_id == workspace) {
        if holds.blocks(path) {
            return Ok(true);
        }
        if holds.is_empty() {
            return Ok(false);
        }
        #[cfg(windows)]
        {
            if let Some(target) = target {
                return holds.resolved(root, target);
            }
            return holds.resolved(root, &resolve_target(root, path)?);
        }
        #[cfg(not(windows))]
        return Ok(false);
    }
    if placement_is_held_in(store, workspace, path)? {
        return Ok(true);
    }
    #[cfg(windows)]
    {
        let resolved_target;
        let target = if let Some(target) = target {
            target
        } else {
            resolved_target = resolve_target(root, path)?;
            &resolved_target
        };
        let resolved = target
            .strip_prefix(root)
            .map_err(|_| MaterializeError::UnsafeTargetPath)?
            .to_string_lossy()
            .replace('\\', "/");
        if resolved != path {
            return Ok(placement_is_held_in(store, workspace, &resolved)?);
        }
    }
    #[cfg(not(windows))]
    let _ = (root, target);
    Ok(false)
}

fn other_leaf_spelling(target: &Path) -> Option<std::ffi::OsString> {
    #[cfg(windows)]
    {
        let requested = target.file_name()?.to_str()?;
        let stored = dohc_windows_files::stored_leaf_name(target).ok()?;
        if stored != requested
            && crate::floor::fold_segment(stored.to_str()?) == crate::floor::fold_segment(requested)
        {
            return Some(stored);
        }
    }
    #[cfg(not(windows))]
    let _ = target;
    None
}

/// The existing disk-placement segment rule, including tracked peer names. A
/// colon opens another stream of a file on Windows and is an ordinary letter
/// elsewhere.
fn materialize_segment_is_safe(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && !segment.contains('\\')
        && !(cfg!(windows) && segment.contains(':'))
}

/// Admission for a new document opened by a link click. Existing tracked
/// files keep the disk writer's broader rule.
pub fn creation_segment_is_safe(segment: &str) -> bool {
    if !materialize_segment_is_safe(segment)
        || segment.contains(['/', ':'])
        || segment.chars().any(char::is_control)
    {
        return false;
    }
    if cfg!(windows)
        && (crate::set_aside::is_device_name(segment) || crate::set_aside::is_short_name(segment))
    {
        return false;
    }
    true
}

/// Resolve a workspace-relative forward-slash path to an absolute target under
/// `root`, rejecting escapes, absolute inputs, and path-floor entries.
pub(crate) fn resolve_target(root: &Path, rel: &str) -> Result<PathBuf, MaterializeError> {
    if rel.is_empty() || is_excluded_file(rel) || crate::policy::is_shared_with_me_path(rel) {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    let mut out = root.to_path_buf();
    for segment in rel.split('/') {
        if !materialize_segment_is_safe(segment) {
            return Err(MaterializeError::UnsafeTargetPath);
        }
        out.push(segment);
    }
    #[cfg(windows)]
    {
        let requested_leaf = out.file_name().unwrap().to_os_string();
        // Check links before resolving aliases. Resolve the deepest existing
        // path once, including an existing leaf so file aliases cannot bypass
        // the sidecar and conflict-artifact floor.
        let mut existing = root.to_path_buf();
        for component in out.strip_prefix(root).unwrap().components() {
            let candidate = existing.join(component);
            match std::fs::symlink_metadata(&candidate) {
                Ok(metadata) => {
                    if metadata.file_type().is_symlink() || metadata_is_reparse_point(&metadata) {
                        return Err(MaterializeError::SymlinkTarget);
                    }
                    existing = candidate;
                }
                Err(err) if err.kind() == ErrorKind::NotFound => break,
                Err(err) => return Err(MaterializeError::io(&candidate, &err)),
            }
        }
        if existing != root {
            let resolved = std::fs::canonicalize(&existing)
                .map_err(|err| MaterializeError::io(&existing, &err))?;
            let suffix = out.strip_prefix(&existing).unwrap();
            out = if suffix.as_os_str().is_empty() {
                resolved
            } else {
                resolved.join(suffix)
            };
        }
        let relative = out
            .strip_prefix(root)
            .map_err(|_| MaterializeError::UnsafeTargetPath)?;
        let relative = relative.to_string_lossy().replace('\\', "/");
        if is_excluded_file(&relative) || crate::policy::is_shared_with_me_path(&relative) {
            return Err(MaterializeError::UnsafeTargetPath);
        }
        // Validate the resolved alias first, including the short-name floor.
        // Publication must still use the requested case of an ordinary leaf.
        if requested_leaf
            .to_str()
            .zip(out.file_name().and_then(OsStr::to_str))
            .is_some_and(|(requested, resolved)| {
                crate::floor::fold_segment(requested) == crate::floor::fold_segment(resolved)
            })
        {
            out.set_file_name(requested_leaf);
        }
    }
    Ok(out)
}

/// Visit every component strictly below an already-canonicalized workspace
/// root. This is the one component iterator used by validation-only paths and
/// ordinary parent creation, so a new mutation lane cannot silently acquire a
/// weaker walk.
fn walk_target_components(
    root: &Path,
    target: &Path,
    mut visit: impl FnMut(&Path) -> Result<(), MaterializeError>,
) -> Result<(), MaterializeError> {
    let relative = target
        .strip_prefix(root)
        .map_err(|_| MaterializeError::UnsafeTargetPath)?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        current.push(component);
        visit(&current)?;
    }
    Ok(())
}

/// Refuse every symlink/reparse point strictly below the already-canonicalized
/// workspace root through a target. Capture never owns paths reached through
/// aliased directories, even when the alias resolves elsewhere inside the
/// workspace. This validator shares the component walk with projection probes
/// and parent creation.
pub fn ensure_target_symlink_free(root: &Path, target: &Path) -> Result<(), MaterializeError> {
    walk_target_components(root, target, reject_link_or_reparse)
}

pub(crate) fn projection_has_file_ancestor(
    root: &Path,
    target: &Path,
) -> Result<bool, MaterializeError> {
    let mut blocked = false;
    walk_target_components(root, target, |path| {
        if blocked {
            return Ok(());
        }
        let metadata = match std::fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(MaterializeError::io(path, &err)),
        };
        if metadata.file_type().is_symlink() || metadata_is_reparse_point(&metadata) {
            return Err(MaterializeError::SymlinkTarget);
        }
        blocked = path != target && metadata.is_file();
        Ok(())
    })?;
    Ok(blocked)
}

/// Validate existing ordinary ancestors and create missing ones without ever
/// asking the OS to traverse an unchecked multi-component suffix.
fn prepare_target_parent_symlink_free(root: &Path, target: &Path) -> Result<(), MaterializeError> {
    let parent = target.parent().ok_or(MaterializeError::UnsafeTargetPath)?;
    walk_target_components(root, parent, ensure_real_directory)?;
    reject_link_or_reparse(target)
}

fn ensure_real_directory(path: &Path) -> Result<(), MaterializeError> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || metadata_is_reparse_point(&metadata) {
                return Err(MaterializeError::SymlinkTarget);
            }
            if !metadata.is_dir() {
                let err = std::io::Error::new(
                    ErrorKind::NotADirectory,
                    "materialization ancestor is not a directory",
                );
                return Err(MaterializeError::io(path, &err));
            }
            Ok(())
        }
        Err(err) if err.kind() == ErrorKind::NotFound => match std::fs::create_dir(path) {
            Ok(()) => reject_link_or_reparse(path),
            Err(create_err) if create_err.kind() == ErrorKind::AlreadyExists => {
                ensure_real_directory(path)
            }
            Err(create_err) => Err(MaterializeError::io(path, &create_err)),
        },
        Err(err) => Err(MaterializeError::io(path, &err)),
    }
}

fn reject_link_or_reparse(path: &Path) -> Result<(), MaterializeError> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(MaterializeError::io(path, &err)),
    };
    if metadata.file_type().is_symlink() || metadata_is_reparse_point(&metadata) {
        return Err(MaterializeError::SymlinkTarget);
    }
    Ok(())
}

#[cfg(windows)]
fn metadata_is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn metadata_is_reparse_point(_metadata: &std::fs::Metadata) -> bool {
    false
}

/// Pins the real parent directory used by every secret temp operation.
///
/// Unix operations are descriptor-relative. Windows keeps validated handles to
/// the root and every below-root target ancestor open without delete sharing,
/// so the kernel rejects a concurrent rename/removal of those directories while
/// the final name-based operations run.
struct SecretParentGuard {
    #[cfg(unix)]
    parent_path: PathBuf,
    #[cfg(unix)]
    parent_fd: rustix::fd::OwnedFd,
    #[cfg(windows)]
    _locked_directories: Vec<std::fs::File>,
}

impl SecretParentGuard {
    fn open_or_create(
        root: &Path,
        target: &Path,
        parent_path: &Path,
    ) -> Result<Self, MaterializeError> {
        let _ = target;
        let relative_parent = parent_path
            .strip_prefix(root)
            .map_err(|_| MaterializeError::UnsafeTargetPath)?;

        #[cfg(unix)]
        {
            let parent_fd = open_secret_parent_unix(root, relative_parent, parent_path, true)?
                .ok_or(MaterializeError::UnsafeTargetPath)?;
            Ok(SecretParentGuard {
                parent_path: parent_path.to_path_buf(),
                parent_fd,
            })
        }

        #[cfg(windows)]
        {
            let locked_directories = open_secret_parent_windows(root, relative_parent)?;
            Ok(SecretParentGuard {
                _locked_directories: locked_directories,
            })
        }

        #[cfg(not(any(unix, windows)))]
        {
            std::fs::create_dir_all(parent_path)
                .map_err(|err| MaterializeError::io(parent_path, &err))?;
            ensure_secret_target_symlink_free(root, target)?;
            Ok(SecretParentGuard {})
        }
    }

    fn open_existing(
        root: &Path,
        target: &Path,
        parent_path: &Path,
    ) -> Result<Option<Self>, MaterializeError> {
        let _ = target;
        let relative_parent = parent_path
            .strip_prefix(root)
            .map_err(|_| MaterializeError::UnsafeTargetPath)?;

        #[cfg(unix)]
        {
            let Some(parent_fd) =
                open_secret_parent_unix(root, relative_parent, parent_path, false)?
            else {
                return Ok(None);
            };
            Ok(Some(SecretParentGuard {
                parent_path: parent_path.to_path_buf(),
                parent_fd,
            }))
        }

        #[cfg(windows)]
        {
            let Some(locked_directories) =
                open_existing_secret_parent_windows(root, relative_parent)?
            else {
                return Ok(None);
            };
            Ok(Some(SecretParentGuard {
                _locked_directories: locked_directories,
            }))
        }

        #[cfg(not(any(unix, windows)))]
        {
            match std::fs::symlink_metadata(parent_path) {
                Ok(metadata) if metadata.is_dir() => {}
                Ok(_) => {
                    let err = std::io::Error::new(
                        ErrorKind::NotADirectory,
                        "secret parent is not a directory",
                    );
                    return Err(MaterializeError::io(parent_path, &err));
                }
                Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
                Err(err) => return Err(MaterializeError::io(parent_path, &err)),
            }
            ensure_secret_target_symlink_free(root, target)?;
            Ok(Some(SecretParentGuard {}))
        }
    }

    fn read_current(
        &self,
        name: &OsStr,
        display_path: &Path,
    ) -> Result<CurrentTarget, MaterializeError> {
        #[cfg(unix)]
        {
            match open_current_at_unix(&self.parent_fd, name, display_path)? {
                Ok(file) => read_current_file(file, display_path),
                Err(current) => Ok(current),
            }
        }

        #[cfg(not(unix))]
        {
            let _ = name;
            read_current_no_follow(display_path)
        }
    }

    /// Write the temp named `name` that replaces `target`. On Unix it is
    /// owner-only; on Windows it takes the DACL of the file at `target`, or
    /// is private to this user when no file is there.
    fn write_temp(
        &self,
        target: &Path,
        name: &OsStr,
        display_path: &Path,
        content: &[u8],
    ) -> Result<std::fs::File, MaterializeError> {
        #[cfg(unix)]
        {
            let _ = target;
            write_temp_at_unix(
                &self.parent_fd,
                name,
                display_path,
                content,
                TempAccess::Owner,
            )
        }

        #[cfg(not(unix))]
        {
            let _ = name;
            write_temp_no_follow(target, display_path, content, true)
        }
    }

    fn remove_file(&self, name: &OsStr, display_path: &Path) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            let _ = display_path;
            rustix::fs::unlinkat(&self.parent_fd, name, rustix::fs::AtFlags::empty())
                .map_err(std::io::Error::from)
        }

        #[cfg(not(unix))]
        {
            let _ = name;
            std::fs::remove_file(display_path)
        }
    }

    fn rename(
        &self,
        from_name: &OsStr,
        to_name: &OsStr,
        from_path: &Path,
        to_path: &Path,
    ) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            let _ = (from_path, to_path);
            rustix::fs::renameat(&self.parent_fd, from_name, &self.parent_fd, to_name)
                .map_err(std::io::Error::from)
        }

        #[cfg(not(unix))]
        {
            let _ = (from_name, to_name);
            std::fs::rename(from_path, to_path)
        }
    }

    fn sync(&self, store: &EngineStore, policy: DurabilityPolicy) -> Result<(), MaterializeError> {
        if !policy.fsync_parent_dir {
            return Ok(());
        }

        #[cfg(unix)]
        {
            // Flush through the store, not `rustix::fs::fsync`: plain fsync
            // neither orders nor drains on macOS, and the store picks the
            // flush `sync_parent_dir` uses. Duplicating the PINNED fd keeps
            // the pin — the duplicate closes with `file`, the original stays
            // open.
            let duplicate = rustix::io::fcntl_dupfd_cloexec(&self.parent_fd, 0)
                .map_err(std::io::Error::from)
                .map_err(|err| MaterializeError::io(&self.parent_path, &err))?;
            store
                .flush_before_commits(&std::fs::File::from(duplicate))
                .map_err(|err| MaterializeError::io(&self.parent_path, &err))
        }

        #[cfg(not(unix))]
        {
            let _ = store;
            Ok(())
        }
    }
}

#[cfg(unix)]
fn open_secret_parent_unix(
    root: &Path,
    relative_parent: &Path,
    display_parent: &Path,
    create: bool,
) -> Result<Option<rustix::fd::OwnedFd>, MaterializeError> {
    use rustix::fs::{Mode, OFlags};

    let root_fd = rustix::fs::openat(
        rustix::fs::CWD,
        root,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(std::io::Error::from)
    .map_err(|err| MaterializeError::io(root, &err))?;

    if relative_parent.as_os_str().is_empty() {
        return Ok(Some(root_fd));
    }

    #[cfg(target_os = "linux")]
    {
        use rustix::fs::ResolveFlags;
        match rustix::fs::openat2(
            &root_fd,
            relative_parent,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::NO_SYMLINKS | ResolveFlags::BENEATH,
        ) {
            Ok(parent_fd) => return Ok(Some(parent_fd)),
            Err(err) if err == rustix::io::Errno::NOSYS || err == rustix::io::Errno::INVAL => {}
            Err(err) if err == rustix::io::Errno::NOENT => {
                if !create {
                    return Ok(None);
                }
            }
            Err(err) if err == rustix::io::Errno::LOOP => {
                return Err(MaterializeError::SymlinkTarget);
            }
            Err(err) => {
                let err = std::io::Error::from(err);
                return Err(MaterializeError::io(display_parent, &err));
            }
        }
    }

    let mut current = root_fd;
    for component in relative_parent.components() {
        let name = component.as_os_str();
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
        let next = match rustix::fs::openat(&current, name, flags, Mode::empty()) {
            Ok(fd) => fd,
            Err(err) if err == rustix::io::Errno::NOENT => {
                if !create {
                    return Ok(None);
                }
                match rustix::fs::mkdirat(&current, name, Mode::from_raw_mode(0o777)) {
                    Ok(()) => {}
                    Err(mkdir_err) if mkdir_err == rustix::io::Errno::EXIST => {}
                    Err(mkdir_err) => {
                        let mkdir_err = std::io::Error::from(mkdir_err);
                        return Err(MaterializeError::io(display_parent, &mkdir_err));
                    }
                }
                rustix::fs::openat(&current, name, flags, Mode::empty()).map_err(|open_err| {
                    classify_nofollow_failure(&current, name, display_parent, open_err)
                })?
            }
            Err(err) => {
                return Err(classify_nofollow_failure(
                    &current,
                    name,
                    display_parent,
                    err,
                ));
            }
        };
        current = next;
    }
    Ok(Some(current))
}

/// Classify a failed no-follow open of `name` under `parent_fd`.
///
/// `O_NOFOLLOW` does not report a symlink uniformly: with `O_DIRECTORY` Linux
/// returns `ENOTDIR`, FreeBSD returns `EMLINK` and NetBSD `EFTYPE`, and only
/// the non-directory case gives `ELOOP`. Asking the filesystem what the entry
/// actually is turns every one of those into the same honest answer instead of
/// a generic IO error — which matters because the two surface differently: a
/// symlink target is a refusal, an IO error leaves the job pending and retrying.
#[cfg(unix)]
fn classify_nofollow_failure(
    parent_fd: &rustix::fd::OwnedFd,
    name: &OsStr,
    display_path: &Path,
    err: rustix::io::Errno,
) -> MaterializeError {
    let is_symlink = rustix::fs::statat(parent_fd, name, rustix::fs::AtFlags::SYMLINK_NOFOLLOW)
        .is_ok_and(|stat| {
            rustix::fs::FileType::from_raw_mode(stat.st_mode) == rustix::fs::FileType::Symlink
        });
    if is_symlink {
        return MaterializeError::SymlinkTarget;
    }
    let err = std::io::Error::from(err);
    MaterializeError::io(display_path, &err)
}

#[cfg(unix)]
fn classify_current_nofollow_failure<Fd: std::os::fd::AsFd>(
    parent_fd: Fd,
    name: &OsStr,
    display_path: &Path,
    open_err: rustix::io::Errno,
) -> Result<CurrentTarget, MaterializeError> {
    match rustix::fs::statat(parent_fd, name, rustix::fs::AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => match rustix::fs::FileType::from_raw_mode(stat.st_mode) {
            rustix::fs::FileType::Symlink => Err(MaterializeError::SymlinkTarget),
            rustix::fs::FileType::RegularFile => {
                let open_err = std::io::Error::from(open_err);
                Err(MaterializeError::io(display_path, &open_err))
            }
            _ => Ok(CurrentTarget::Oversized),
        },
        Err(stat_err) if stat_err == rustix::io::Errno::NOENT => Ok(CurrentTarget::Absent),
        Err(_) => {
            let open_err = std::io::Error::from(open_err);
            Err(MaterializeError::io(display_path, &open_err))
        }
    }
}

#[cfg(windows)]
fn open_secret_parent_windows(
    root: &Path,
    relative_parent: &Path,
) -> Result<Vec<std::fs::File>, MaterializeError> {
    let mut locked = Vec::new();
    locked.push(open_locked_windows_directory(root)?);
    let mut current = root.to_path_buf();

    for component in relative_parent.components() {
        current.push(component.as_os_str());
        let directory = match open_locked_windows_directory(&current) {
            Ok(directory) => directory,
            Err(MaterializeError::Io {
                kind: ErrorKind::NotFound,
                ..
            }) => {
                match std::fs::create_dir(&current) {
                    Ok(()) => {}
                    Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
                    Err(err) => return Err(MaterializeError::io(&current, &err)),
                }
                open_locked_windows_directory(&current)?
            }
            Err(err) => return Err(err),
        };
        locked.push(directory);
    }

    Ok(locked)
}

#[cfg(windows)]
fn open_existing_secret_parent_windows(
    root: &Path,
    relative_parent: &Path,
) -> Result<Option<Vec<std::fs::File>>, MaterializeError> {
    let mut locked = Vec::new();
    locked.push(open_locked_windows_directory(root)?);
    let mut current = root.to_path_buf();

    for component in relative_parent.components() {
        current.push(component.as_os_str());
        match open_locked_windows_directory(&current) {
            Ok(directory) => locked.push(directory),
            Err(MaterializeError::Io {
                kind: ErrorKind::NotFound,
                ..
            }) => return Ok(None),
            Err(err) => return Err(err),
        }
    }
    Ok(Some(locked))
}

#[cfg(windows)]
fn open_locked_windows_directory(path: &Path) -> Result<std::fs::File, MaterializeError> {
    use std::os::windows::fs::OpenOptionsExt;

    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;

    let mut options = std::fs::OpenOptions::new();
    options
        .read(true)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT);
    let directory = options
        .open(path)
        .map_err(|err| MaterializeError::io(path, &err))?;
    let metadata = directory
        .metadata()
        .map_err(|err| MaterializeError::io(path, &err))?;
    if metadata_is_reparse_point(&metadata) {
        return Err(MaterializeError::SymlinkTarget);
    }
    if !metadata.is_dir() {
        let err = std::io::Error::new(
            ErrorKind::NotADirectory,
            "secret ancestor is not a directory",
        );
        return Err(MaterializeError::io(path, &err));
    }
    Ok(directory)
}

#[cfg(unix)]
fn open_current_at_unix(
    parent_fd: impl std::os::fd::AsFd,
    name: &OsStr,
    display_path: &Path,
) -> Result<Result<std::fs::File, CurrentTarget>, MaterializeError> {
    use rustix::fs::{Mode, OFlags};

    let fd = match rustix::fs::openat(
        &parent_fd,
        name,
        OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    ) {
        Ok(fd) => fd,
        Err(err) => {
            return classify_current_nofollow_failure(parent_fd, name, display_path, err).map(Err);
        }
    };
    Ok(Ok(std::fs::File::from(fd)))
}

/// Who may open a temp. A temp gives nobody but the owner more access than
/// the file it replaces. Only a new ordinary file takes what the folder's
/// ACL grants every new file: on macOS the other temps never take it, and
/// on Linux their 0600 mode empties a default ACL's mask.
#[cfg(unix)]
enum TempAccess {
    /// Only the owner: secret plaintext, or a target the engine cannot read.
    Owner,
    /// A new ordinary file. The umask decides its mode.
    New,
    /// The regular file the temp replaces.
    Like(Replaced),
}

#[cfg(unix)]
impl TempAccess {
    /// Stat `target` without following a link first, so nothing opens a FIFO
    /// or a device there. A missing target is a new file. A regular file is
    /// opened without following a link. Any other entry, or a file the
    /// engine cannot open, gets an owner-only temp.
    fn replacing(parent_fd: &rustix::fd::OwnedFd, target: &OsStr) -> Self {
        use rustix::fs::{AtFlags, FileType, Mode, OFlags};

        match rustix::fs::statat(parent_fd, target, AtFlags::SYMLINK_NOFOLLOW) {
            Err(rustix::io::Errno::NOENT) => return Self::New,
            Ok(stat) if FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile => {}
            _ => return Self::Owner,
        }
        let Ok(file) = rustix::fs::openat(
            parent_fd,
            target,
            OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) else {
            return Self::Owner;
        };
        let stat = match rustix::fs::fstat(&file) {
            Ok(stat) if FileType::from_raw_mode(stat.st_mode) == FileType::RegularFile => stat,
            _ => return Self::Owner,
        };
        Self::Like(Replaced {
            #[cfg(target_os = "linux")]
            has_acl: has_posix_acl(&file),
            #[cfg(target_vendor = "apple")]
            file,
            mode: Mode::from_raw_mode(stat.st_mode & 0o777),
            uid: stat.st_uid,
            gid: stat.st_gid,
        })
    }
}

/// What an ordinary temp takes from the regular file it replaces: the group,
/// the permission bits and, on macOS, the ACL and the extended attributes a
/// save keeps. Setuid, setgid and sticky bits, the owner and times are not
/// copied, so capture sees the replace.
#[cfg(unix)]
struct Replaced {
    #[cfg(target_vendor = "apple")]
    file: rustix::fd::OwnedFd,
    mode: rustix::fs::Mode,
    uid: u32,
    gid: u32,
    /// Whether the file has a POSIX ACL, which the temp does not take.
    #[cfg(target_os = "linux")]
    has_acl: bool,
}

#[cfg(unix)]
impl Replaced {
    /// Give the empty temp this file's group, ACL and mode, as [`temp_mode`]
    /// allows. A failed copy never fails the write.
    fn apply_to(&self, temp: &std::fs::File) {
        let has_gid = || rustix::fs::fstat(temp).is_ok_and(|stat| stat.st_gid == self.gid);
        let gid = Some(rustix::fs::Gid::from_raw(self.gid));
        let group_kept = has_gid() || (rustix::fs::fchown(temp, None, gid).is_ok() && has_gid());
        let owner_kept = rustix::fs::fstat(temp).is_ok_and(|stat| stat.st_uid == self.uid);
        // A Linux ACL's mask shows as the group bits. A folder's default ACL
        // can give the temp an ACL the file never had.
        #[cfg(target_os = "linux")]
        let acl_kept = !self.has_acl && !has_posix_acl(temp);
        // The temp has no ACL yet, so none of the file's entries can block
        // the attribute copy.
        #[cfg(target_vendor = "apple")]
        dohc_macos_files::copy_saved_xattrs(&self.file, temp);
        #[cfg(target_vendor = "apple")]
        let acl_kept = dohc_macos_files::copy_acl(&self.file, temp).is_ok();
        #[cfg(not(any(target_os = "linux", target_vendor = "apple")))]
        let acl_kept = false;
        let mode = temp_mode(self.mode, group_kept, acl_kept, owner_kept);
        let _ = rustix::fs::fchmod(temp, mode);
    }
}

/// The mode a temp takes from a file with `mode`. The full mode needs the
/// file's ACL on the temp, or no ACL on either, and it needs the file's group
/// or equal group and other bits. Otherwise only the owner's bits stay, so
/// nobody but the owner gains access. A temp with another owner than the
/// file, the engine's user, keeps read and write, so the engine can read the
/// file it wrote.
#[cfg(unix)]
fn temp_mode(
    mode: rustix::fs::Mode,
    group_kept: bool,
    acl_kept: bool,
    owner_kept: bool,
) -> rustix::fs::Mode {
    use rustix::fs::Mode;

    let bits = mode.bits();
    let group_is_other = (bits >> 3) & 0o7 == bits & 0o7;
    let mode = if acl_kept && (group_kept || group_is_other) {
        mode
    } else {
        mode & Mode::RWXU
    };
    if owner_kept {
        mode
    } else {
        mode | Mode::RUSR | Mode::WUSR
    }
}

/// Whether a file has a POSIX access ACL. A failed check counts as one.
#[cfg(target_os = "linux")]
fn has_posix_acl(file: impl rustix::fd::AsFd) -> bool {
    !matches!(
        rustix::fs::fgetxattr_query(file, "system.posix_acl_access"),
        Err(rustix::io::Errno::NODATA | rustix::io::Errno::NOTSUP)
    )
}

#[cfg(unix)]
fn write_temp_at_unix(
    parent_fd: &rustix::fd::OwnedFd,
    name: &OsStr,
    display_path: &Path,
    content: &[u8],
    access: TempAccess,
) -> Result<std::fs::File, MaterializeError> {
    use rustix::fs::{Mode, OFlags};
    use std::io::Write as _;

    let flags = OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mode = Mode::from_raw_mode(match access {
        TempAccess::New => 0o666,
        TempAccess::Owner | TempAccess::Like(_) => 0o600,
    });
    let create = || -> std::io::Result<std::fs::File> {
        #[cfg(target_vendor = "apple")]
        if !matches!(access, TempAccess::New) {
            return dohc_macos_files::create_uninherited(parent_fd, name, mode.bits())
                .map(std::fs::File::from);
        }
        Ok(rustix::fs::openat(parent_fd, name, flags, mode)?.into())
    };
    let errno = |err: &std::io::Error| rustix::io::Errno::from_io_error(err);
    let mut file = match create() {
        Ok(file) => file,
        Err(err) if errno(&err) == Some(rustix::io::Errno::EXIST) => {
            let stale = match rustix::fs::openat(
                parent_fd,
                name,
                OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            ) {
                Ok(fd) => std::fs::File::from(fd),
                Err(open_err) if open_err == rustix::io::Errno::LOOP => {
                    return Err(MaterializeError::SymlinkTarget);
                }
                Err(open_err) => {
                    let open_err = std::io::Error::from(open_err);
                    return Err(MaterializeError::io(display_path, &open_err));
                }
            };
            let metadata = stale
                .metadata()
                .map_err(|metadata_err| MaterializeError::io(display_path, &metadata_err))?;
            if !metadata.is_file() {
                let err = std::io::Error::from(ErrorKind::AlreadyExists);
                return Err(MaterializeError::io(display_path, &err));
            }
            drop(stale);
            rustix::fs::unlinkat(parent_fd, name, rustix::fs::AtFlags::empty())
                .map_err(std::io::Error::from)
                .map_err(|remove_err| MaterializeError::io(display_path, &remove_err))?;
            create().map_err(|retry_err| temp_create_error(display_path, &retry_err))?
        }
        Err(err) if errno(&err) == Some(rustix::io::Errno::LOOP) => {
            return Err(MaterializeError::SymlinkTarget);
        }
        Err(err) => return Err(temp_create_error(display_path, &err)),
    };
    if let TempAccess::Like(replaced) = &access {
        replaced.apply_to(&file);
    }
    if let Err(err) = file.write_all(content) {
        drop(file);
        let _ = rustix::fs::unlinkat(parent_fd, name, rustix::fs::AtFlags::empty());
        return Err(MaterializeError::io(display_path, &err));
    }
    Ok(file)
}

/// The error for a temp that could not be created at `display_path`.
#[cfg(unix)]
fn temp_create_error(display_path: &Path, err: &std::io::Error) -> MaterializeError {
    #[cfg(target_vendor = "apple")]
    if dohc_macos_files::volume_shares_new_files(err) {
        return MaterializeError::VolumeSharesNewFiles;
    }
    MaterializeError::io(display_path, err)
}

fn temp_sibling(target: &Path, job_id: &str) -> PathBuf {
    sibling_with_name(
        target,
        &format!(".dohc-write-{}.tmp", filesystem_job_component(job_id)),
    )
}

fn conflict_sibling(target: &Path, job_id: &str) -> PathBuf {
    let base = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("target");
    sibling_with_name(
        target,
        &format!("{base}.{}.conflict", filesystem_job_component(job_id)),
    )
}

fn sibling_with_name(target: &Path, name: &str) -> PathBuf {
    match target.parent() {
        Some(parent) => parent.join(name),
        None => PathBuf::from(name),
    }
}

/// A job id may be an arbitrary identifier; keep only filesystem-safe chars for
/// the temp/conflict sibling name.
fn filesystem_job_component(id: &str) -> String {
    const MAX_INLINE_LEN: usize = 96;

    let sanitized: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    if sanitized.len() <= MAX_INLINE_LEN {
        sanitized
    } else {
        format!("sha256-{}", hex_sha256(id.as_bytes()))
    }
}

/// An ordinary byte write, or where a large file may land. A large file
/// always takes an empty name, keeping any original beside it first.
pub enum WholeFileTarget {
    Replace,
    Absent,
    Keep {
        sha256: String,
        identity: String,
        name: String,
        receipt_id: Option<String>,
    },
}

/// A skipped write can be an editor's own save, and any engine placement
/// (including a merge or delayed replay) can replace a kept original. Mark
/// the incoming file before displacing anything. The desktop checks both
/// its identity and its bytes before it retires the notice.
fn identify_kept_arrival(
    root: &Path,
    path: &str,
    tmp: &Path,
    sha256: &str,
) -> Result<(), MaterializeError> {
    let dir = root.join(".dohc/local/outside-write-copies");
    ensure_target_symlink_free(root, &dir)?;
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(()),
        Err(err) => return Err(MaterializeError::io(&dir, &err)),
    };
    let mut receipts = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| MaterializeError::io(&dir, &err))?;
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(id) = kept_receipt_id(name) else {
            continue;
        };
        let receipt = entry.path();
        if !notice_names_entry(root, &receipt, path)? {
            continue;
        }
        // Only desktop recovery can tell whether an interrupted move
        // reached this name. Let it do so before placing a different file.
        if name.ends_with(".moving") {
            return Err(MaterializeError::RecoveryUnavailable);
        }
        let stem = format!("switch-{}.{id}", hex_sha256(path.as_bytes()));
        receipts.push((receipt, stem));
    }
    for (receipt, stem) in receipts {
        let file = open_displaced(tmp).map_err(|err| MaterializeError::io(tmp, &err))?;
        let stamped = arrival_receipt(&dir, &stem, sha256, &file, "json")?;
        if receipt != stamped {
            stamp_arrival(root, &receipt, &stamped)?;
        }
    }
    Ok(())
}

fn kept_receipt_id(name: &str) -> Option<&str> {
    if let Some(rest) = name.strip_prefix("moved-") {
        let (id, tail) = rest.split_once('.')?;
        return (valid_receipt_id(id)
            && (tail == "json" || tail.starts_with("json.") && tail.ends_with(".moving")))
        .then_some(id);
    }
    let mut parts = name
        .strip_prefix("switch-")?
        .strip_suffix(".json")?
        .split('.');
    let hash = parts.next()?;
    let id = parts.next()?;
    if hash.len() != 64 || !hash.bytes().all(|c| c.is_ascii_hexdigit()) || !valid_receipt_id(id) {
        return None;
    }
    if let Some(digest) = parts.next() {
        if digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        parts.next()?.parse::<u64>().ok()?;
        parts.next()?.parse::<u64>().ok()?;
        if parts.next().is_some() {
            return None;
        }
    }
    Some(id)
}

fn notice_names_entry(root: &Path, receipt: &Path, path: &str) -> Result<bool, MaterializeError> {
    #[derive(serde::Deserialize)]
    struct Notice {
        copy: String,
    }
    ensure_target_symlink_free(root, receipt)?;
    let file = open_displaced(receipt).map_err(|err| MaterializeError::io(receipt, &err))?;
    if !file
        .metadata()
        .map_err(|err| MaterializeError::io(receipt, &err))?
        .is_file()
    {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    // A notice has two workspace paths (at most 1 KiB each before JSON
    // escaping), a UUID, a digest and a timestamp. Bound even a damaged one.
    let Notice { copy } = serde_json::from_reader(file.take(64 * 1024))
        .map_err(|_| MaterializeError::UnsafeTargetPath)?;
    if copy == path {
        return Ok(true);
    }
    if path_collision_key(&copy) != path_collision_key(path) {
        return Ok(false);
    }
    // A folding disk can still distinguish two names in the same bucket.
    // Compare directory entries, not file numbers shared by hard links.
    let saved = match resolve_target(root, &copy) {
        Err(MaterializeError::Io {
            kind: ErrorKind::NotADirectory,
            ..
        }) => return Ok(false),
        result => result?,
    };
    if projection_has_file_ancestor(root, &saved)? {
        return Ok(false);
    }
    let target = root.join(path);
    // A delete and the next merge can both finish before the desktop
    // polls. Neither spelling exists yet, so there is no entry to compare.
    // The desktop still requires the placed file's identity and digest.
    if !entry_exists(&target)? && !entry_exists(&saved)? {
        let old_dir = saved.parent().ok_or(MaterializeError::UnsafeTargetPath)?;
        let new_dir = target.parent().ok_or(MaterializeError::UnsafeTargetPath)?;
        if old_dir == new_dir {
            return Ok(true);
        }
        return match same_file::is_same_file(old_dir, new_dir) {
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
                Ok(false)
            }
            result => result.map_err(|err| MaterializeError::io(old_dir, &err)),
        };
    }
    Ok(crate::reconcile::may_share_entry_in(root, &saved, &target))
}

fn valid_receipt_id(id: &str) -> bool {
    id.len() == 36 && id.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-')
}

/// When an original moves a second time, the desktop must distinguish our
/// arrival at its former name from an editor saving the very same bytes.
/// Record the staged file number before either rename. A crash can then
/// leave the receipt in either form without authorizing an unrelated write.
fn identify_arrival(
    root: &Path,
    id: &str,
    original: &str,
    staged: &std::fs::File,
    content: &[u8],
) -> Result<(), MaterializeError> {
    if !valid_receipt_id(id) {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    let (device, index) = original
        .split_once(':')
        .filter(|(a, b)| a.parse::<u64>().is_ok() && b.parse::<u64>().is_ok())
        .ok_or(MaterializeError::UnsafeTargetPath)?;
    let dir = root.join(".dohc/local/outside-write-copies");
    let prefix = format!("moved-{id}.json.{device}.{index}");
    let pending = dir.join(format!("{prefix}.moving"));
    let stamped = arrival_receipt(&dir, &prefix, &hex_sha256(content), staged, "moving")?;
    stamp_arrival(root, &pending, &stamped)
}

fn arrival_receipt(
    dir: &Path,
    prefix: &str,
    sha256: &str,
    staged: &std::fs::File,
    suffix: &str,
) -> Result<PathBuf, MaterializeError> {
    if sha256.len() != 64 || !sha256.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    let arrival = disk_identity(staged)
        .ok_or(MaterializeError::StaleTarget)?
        .replace(':', ".");
    Ok(dir.join(format!("{prefix}.{sha256}.{arrival}.{suffix}")))
}

fn stamp_arrival(root: &Path, pending: &Path, stamped: &Path) -> Result<(), MaterializeError> {
    ensure_target_symlink_free(root, pending)?;
    if !std::fs::symlink_metadata(pending)
        .map_err(|err| MaterializeError::io(pending, &err))?
        .is_file()
    {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    move_file_no_replace(pending, stamped).map_err(|err| MaterializeError::io(pending, &err))?;
    #[cfg(unix)]
    let dir = pending.parent().ok_or(MaterializeError::UnsafeTargetPath)?;
    #[cfg(unix)]
    std::fs::File::open(dir)
        .and_then(|folder| folder.sync_all())
        .map_err(|err| MaterializeError::io(dir, &err))?;
    Ok(())
}

/// A local file that the desktop wants to keep can exceed the capture cap.
/// Compare it a buffer at a time without following a link or reading forever
/// from a file that keeps growing.
fn check_original(
    target: &Path,
    expected: &str,
    identity: &str,
) -> Result<same_file::Handle, MaterializeError> {
    use sha2::{Digest, Sha256};
    let Some(seen) = seen_at(target)? else {
        return Err(MaterializeError::StaleTarget);
    };
    // Read through the very handle whose identity the move receipt names.
    // An atomic save can replace a file with identical bytes and a new writer.
    let file = seen.0.as_file();
    if disk_identity(file).as_deref() != Some(identity) {
        return Err(MaterializeError::StaleTarget);
    }
    let info = file
        .metadata()
        .map_err(|err| MaterializeError::io(target, &err))?;
    if !info.is_file() || metadata_is_reparse_point(&info) {
        return Err(MaterializeError::StaleTarget);
    }
    let mut hash = Sha256::new();
    let mut reader = file.take(info.len().saturating_add(1));
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let n = reader
            .read(&mut buffer)
            .map_err(|err| terminal_lock_classification(err, target))?;
        if n == 0 {
            break;
        }
        hash.update(&buffer[..n]);
    }
    if dohc_engine_storage::hex(&hash.finalize()) != expected
        || seen_at(target)?.as_ref() != Some(&seen)
    {
        return Err(MaterializeError::StaleTarget);
    }
    Ok(seen.0)
}

fn move_exclusively(
    from: &Path,
    to: &Path,
    expected: Option<(&str, &str)>,
) -> Result<(), MaterializeError> {
    retry_while_locked(from, to, &StdBackoff, MAX_REPLACE_ATTEMPTS, || {
        let original = expected
            .map(|(sha256, identity)| check_original(from, sha256, identity))
            .transpose()?;
        match move_file_no_replace(from, to) {
            Ok(()) => {
                // A save can win even the last gap before the rename. Put it
                // back without overwriting a new arrival at either name.
                if let Some(original) = original
                    && !matches!(seen_at(to), Ok(Some((file, _, _))) if file == original)
                {
                    let _ = move_file_no_replace(to, from);
                    return Err(MaterializeError::StaleTarget);
                }
                Ok(Attempt::Done(()))
            }
            Err(err) if err.kind() == ErrorKind::AlreadyExists => {
                Err(MaterializeError::StaleTarget)
            }
            Err(err) if is_transient_lock(&err) => Ok(Attempt::Locked(err)),
            Err(err) => Err(MaterializeError::io(to, &err)),
        }
    })
}

fn kept_target(
    root: &Path,
    rel: &str,
    target: &Path,
    name: String,
) -> Result<PathBuf, MaterializeError> {
    let owner_only = crate::policy::normalized_path_is_secret(rel);
    // Keep a single sibling under the rules for this disk. An
    // existing Unix filename can contain a colon.
    let safe = if cfg!(windows) {
        creation_segment_is_safe(&name)
    } else {
        !name.contains('/') && materialize_segment_is_safe(&name)
    };
    if !safe || owner_only {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    let copy = match rel.rsplit_once('/') {
        Some((parent, _)) => format!("{parent}/{name}"),
        None => name,
    };
    let kept = resolve_target(root, &copy)?;
    if kept.parent() != target.parent() || crate::policy::normalized_path_is_secret(&copy) {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    Ok(kept)
}

/// A locally grown original has no replacement on a peer delete. Use the
/// same checked move and receipt as a replacement, with no later unlink.
pub fn keep_file_whole(
    root: &Path,
    rel: &str,
    placement: WholeFileTarget,
) -> Result<(), MaterializeError> {
    let WholeFileTarget::Keep {
        sha256,
        identity,
        name,
        receipt_id: None,
    } = placement
    else {
        return Err(MaterializeError::UnsafeTargetPath);
    };
    let target = resolve_target(root, rel)?;
    ensure_target_symlink_free(root, &target)?;
    let kept = kept_target(root, rel, &target, name)?;
    move_exclusively(&target, &kept, Some((&sha256, &identity)))?;
    #[cfg(unix)]
    if let Some(parent) = target.parent() {
        std::fs::File::open(parent)
            .and_then(|folder| folder.sync_all())
            .map_err(|err| MaterializeError::io(parent, &err))?;
    }
    Ok(())
}

/// Replace the file at `rel` whole with `content`, outside any job: a temp
/// named `temp_name` beside it takes the file's access as a job's temp does,
/// is flushed and renamed over it, then the folder is flushed. On macOS the
/// temp for a file that exists, or for a secret, takes none of the folder's
/// inherited ACL entries; a new ordinary file takes them, as a job's does. On
/// Windows the temp takes the file's DACL, and a new secret is private to
/// this user. A temp a stopped write left at
/// that name is removed first. A rename another program's handle blocks is
/// retried as a job's is, and ends as `FileLocked` if the file stays held.
/// When the caller wants to keep the original, the original itself moves to
/// the visible kept name. A writer on an open handle follows it there. If the
/// app stops between moves, the original is visible and the pull can retry.
pub fn replace_file_whole(
    root: &Path,
    rel: &str,
    temp_name: &str,
    content: &[u8],
    placement: WholeFileTarget,
) -> Result<(), MaterializeError> {
    let id = temp_name
        .strip_prefix(".dohc-write-")
        .and_then(|rest| rest.strip_suffix(".tmp"));
    if !id.is_some_and(|id| !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric())) {
        return Err(MaterializeError::UnsafeTargetPath);
    }
    let target = resolve_target(root, rel)?;
    prepare_target_parent_symlink_free(root, &target)?;
    let tmp = sibling_with_name(&target, temp_name);
    // A secret gets an owner-only temp, as an engine job's does.
    let owner_only = crate::policy::normalized_path_is_secret(rel);
    let replaced = write_temp(&target, &tmp, content, owner_only).and_then(|file| {
        file.sync_all()
            .map_err(|err| MaterializeError::io(&tmp, &err))?;
        match placement {
            WholeFileTarget::Replace => drop(file),
            WholeFileTarget::Absent => {
                drop(file);
                return move_exclusively(&tmp, &target, None);
            }
            WholeFileTarget::Keep {
                sha256,
                identity,
                name,
                receipt_id,
            } => {
                let kept = kept_target(root, rel, &target, name)?;
                if let Some(id) = receipt_id {
                    identify_arrival(root, &id, &identity, &file, content)?;
                }
                drop(file);
                move_exclusively(&target, &kept, Some((&sha256, &identity)))?;
                // Never overwrite a save that took the name between moves.
                if let Err(error) = move_exclusively(&tmp, &target, None) {
                    let _ = move_file_no_replace(&kept, &target);
                    return Err(error);
                }
                return Ok(());
            }
        }
        retry_while_locked(&target, &target, &StdBackoff, MAX_REPLACE_ATTEMPTS, || {
            match std::fs::rename(&tmp, &target) {
                Ok(()) => Ok(Attempt::Done(())),
                Err(err) if is_transient_lock(&err) => Ok(Attempt::Locked(err)),
                Err(err) => Err(MaterializeError::io(&target, &err)),
            }
        })
    });
    if replaced.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    replaced?;
    #[cfg(unix)]
    if let Some(parent) = target.parent() {
        std::fs::File::open(parent)
            .and_then(|folder| folder.sync_all())
            .map_err(|err| MaterializeError::io(parent, &err))?;
    }
    Ok(())
}

/// Write an ordinary job's temp beside `target`, which it will replace. On
/// Unix an `owner_only` temp is 0600 whatever the target allows. On Windows
/// the temp takes the target's DACL either way, and an `owner_only` temp for
/// a target that isn't there is private to this user.
fn write_temp(
    target: &Path,
    tmp: &Path,
    content: &[u8],
    owner_only: bool,
) -> Result<std::fs::File, MaterializeError> {
    #[cfg(unix)]
    {
        use std::os::fd::OwnedFd;

        let parent_path = tmp.parent().ok_or(MaterializeError::UnsafeTargetPath)?;
        let name = tmp.file_name().ok_or(MaterializeError::UnsafeTargetPath)?;
        let target_name = target
            .file_name()
            .ok_or(MaterializeError::UnsafeTargetPath)?;
        let parent_fd: OwnedFd = std::fs::File::open(parent_path)
            .map_err(|err| MaterializeError::io(parent_path, &err))?
            .into();
        let access = if owner_only {
            TempAccess::Owner
        } else {
            TempAccess::replacing(&parent_fd, target_name)
        };
        write_temp_at_unix(&parent_fd, name, tmp, content, access)
    }
    #[cfg(not(unix))]
    {
        write_temp_no_follow(target, tmp, content, owner_only)
    }
}

/// Create `tmp`, the temp that replaces `target`, as a brand-new entry no
/// link redirects, and write `content`. On Windows it is created with the
/// DACL of the file at `target`, so the new version keeps access someone set
/// on that file; a file whose DACL can't be read refuses the write. With
/// `owner_only` and no file at `target`, it is created private to this user
/// instead of taking its folder's entries, or the write is refused. A stale
/// regular temp is unlinked and exclusive creation is retried once; a
/// symlink, junction, or other reparse point is refused.
#[cfg(not(unix))]
fn write_temp_no_follow(
    target: &Path,
    tmp: &Path,
    content: &[u8],
    owner_only: bool,
) -> Result<std::fs::File, MaterializeError> {
    use std::io::Write as _;
    #[cfg(windows)]
    let dacl = match dohc_windows_files::Dacl::of_file_at(target) {
        Ok(None) if owner_only => {
            let folder = tmp.parent().ok_or(MaterializeError::UnsafeTargetPath)?;
            dohc_windows_files::Dacl::private_file_in(folder)
        }
        read => read,
    }
    .map_err(|_| MaterializeError::PermissionsNotKept)?;
    #[cfg(windows)]
    let create = || dohc_windows_files::create_new_with_dacl(tmp, dacl.as_ref());
    #[cfg(not(windows))]
    let create = || {
        let _ = (target, owner_only);
        std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(tmp)
    };
    let mut file = match create() {
        Ok(file) => file,
        Err(err) if err.kind() == ErrorKind::AlreadyExists => {
            let metadata = std::fs::symlink_metadata(tmp)
                .map_err(|metadata_err| MaterializeError::io(tmp, &metadata_err))?;
            if metadata.file_type().is_symlink() || metadata_is_reparse_point(&metadata) {
                return Err(MaterializeError::SymlinkTarget);
            }
            if !metadata.file_type().is_file() {
                return Err(MaterializeError::io(tmp, &err));
            }
            std::fs::remove_file(tmp)
                .map_err(|remove_err| MaterializeError::io(tmp, &remove_err))?;
            create().map_err(|retry_err| MaterializeError::io(tmp, &retry_err))?
        }
        Err(err) => return Err(MaterializeError::io(tmp, &err)),
    };
    if let Err(err) = file.write_all(content) {
        drop(file);
        let _ = std::fs::remove_file(tmp);
        return Err(MaterializeError::io(tmp, &err));
    }
    Ok(file)
}

fn flush_temp_file(
    store: &EngineStore,
    file: &std::fs::File,
    tmp: &Path,
    policy: DurabilityPolicy,
) -> Result<(), MaterializeError> {
    if policy.fsync_file {
        store
            .flush_before_commits(file)
            .map_err(|e| MaterializeError::io(tmp, &e))?;
    }
    Ok(())
}

/// Flush the parent directory after the rename so the directory entry change
/// (the replace) persists before the job's status. POSIX only; on Windows `std`
/// exposes no portable directory sync, so this is a documented no-op there (an
/// honestly-scoped durability limit — `per_os()` sets `fsync_parent_dir =
/// false` off POSIX).
fn sync_parent_dir(
    store: &EngineStore,
    parent: Option<&Path>,
    policy: DurabilityPolicy,
) -> Result<(), MaterializeError> {
    if policy.fsync_parent_dir
        && let Some(dir) = parent
    {
        #[cfg(unix)]
        {
            let dirf = std::fs::File::open(dir).map_err(|e| MaterializeError::io(dir, &e))?;
            store
                .flush_before_commits(&dirf)
                .map_err(|e| MaterializeError::io(dir, &e))?;
        }
        #[cfg(not(unix))]
        {
            let _ = (store, dir); // documented no-op off POSIX
        }
    }
    Ok(())
}

/// Classify a failed read-open of the preimage target. Deliberately narrower
/// than [`is_transient_lock`]: only a real sharing/lock violation
/// (`ERROR_SHARING_VIOLATION` = 32, `ERROR_LOCK_VIOLATION` = 33) is
/// [`MaterializeError::FileLocked`] — the retryable contract callers poll on.
/// std folds `ERROR_ACCESS_DENIED` (5) into `PermissionDenied` as well, and an
/// ACL denial is TERMINAL: calling it a lock would put the caller into an
/// endless retry under a false cause ("another program has this file open").
///
/// This is the terminal boundary rule for the preimage read-open. The replace
/// loops at exhaustion add one probe on top ([`terminal_replace_classification`])
/// because Windows reports a held handle differently at the two boundaries:
/// a no-share read-open fails 32, but a replace over a handle held without
/// FILE_SHARE_DELETE fails with the same ERROR_ACCESS_DENIED an ACL denial
/// produces. The loops still retry on the broad predicate within their cap;
/// the error that outlives the cap must say what the cause really is.
fn terminal_lock_classification(err: std::io::Error, target: &Path) -> MaterializeError {
    // Windows-only by construction: 32 and 33 are Win32 codes, and the same
    // raw numbers are EPIPE and EDOM on Unix.
    if cfg!(windows) && matches!(err.raw_os_error(), Some(32) | Some(33)) {
        MaterializeError::FileLocked
    } else {
        MaterializeError::io(target, &err)
    }
}

/// What a DELETE-access probe open of the replace target observed.
#[cfg(windows)]
enum DeleteProbe {
    /// 32/33: another handle without FILE_SHARE_DELETE holds the target —
    /// the very access the replace needs and could not get. Proof of a lock.
    Contended,
    /// The probe opened. This proves nothing about the replace failure: a
    /// read-only attribute grants a DELETE-access open and still fails the
    /// replace with ACCESS_DENIED.
    Opened,
    /// Any other failure (a DACL denies the probe too, the target vanished).
    Other,
}

#[cfg(windows)]
fn probe_delete_open(target: &Path) -> DeleteProbe {
    use std::os::windows::fs::OpenOptionsExt;
    const DELETE: u32 = 0x0001_0000;
    const SHARE_ALL: u32 = 0x1 | 0x2 | 0x4; // read | write | delete
    match std::fs::OpenOptions::new()
        .access_mode(DELETE)
        .share_mode(SHARE_ALL)
        .open(target)
    {
        Ok(_) => DeleteProbe::Opened,
        Err(err) if matches!(err.raw_os_error(), Some(32) | Some(33)) => DeleteProbe::Contended,
        Err(_) => DeleteProbe::Other,
    }
}

/// What the last transient error of an exhausted retry loop proves.
enum Exhaustion {
    /// A sharing or lock violation: the retryable `FileLocked` contract.
    Locked,
    /// ERROR_ACCESS_DENIED with a probe that opened. That proves nothing, so
    /// the step gets one more try (the transient contender may be gone).
    /// Only Windows reports this error, so other targets never build it.
    #[cfg_attr(not(windows), allow(dead_code))]
    Reattempt,
    /// Anything else is terminal io.
    Terminal,
}

/// Classify a bounded replace loop's exhaustion. 32/33 keep the retryable
/// `FileLocked` contract outright. ERROR_ACCESS_DENIED is ambiguous at this
/// boundary (the dogfood shape: a handle held without FILE_SHARE_DELETE fails
/// the replace with 5, exactly like an ACL or a read-only attribute), and only
/// an observed sharing violation on `probe` proves the lock. The probe's
/// verdict: contended is `FileLocked`; an open probe earns one reattempt;
/// anything else is terminal io.
fn classify_exhaustion(err: &std::io::Error, probe: &Path) -> Exhaustion {
    if matches!(err.raw_os_error(), Some(32) | Some(33)) {
        return Exhaustion::Locked;
    }
    #[cfg(windows)]
    if err.raw_os_error() == Some(5) {
        return match probe_delete_open(probe) {
            DeleteProbe::Contended => Exhaustion::Locked,
            DeleteProbe::Opened => Exhaustion::Reattempt,
            DeleteProbe::Other => Exhaustion::Terminal,
        };
    }
    let _ = probe;
    Exhaustion::Terminal
}

/// Resolve the secret replace loop's exhaustion. `Ok(true)` means the final
/// reattempt landed the replace and `Ok(false)` that the preimage changed
/// before it; a repeat failure is terminal io unless it is itself a sharing or
/// lock violation.
fn resolve_replace_exhaustion(
    err: std::io::Error,
    target: &Path,
    reattempt: &mut dyn FnMut() -> std::io::Result<()>,
    validate: &mut dyn FnMut() -> Result<bool, MaterializeError>,
) -> Result<bool, MaterializeError> {
    match classify_exhaustion(&err, target) {
        Exhaustion::Locked => Err(MaterializeError::FileLocked),
        Exhaustion::Reattempt => {
            if !validate()? {
                return Ok(false);
            }
            match reattempt() {
                Ok(()) => Ok(true),
                Err(retry_err) if matches!(retry_err.raw_os_error(), Some(32) | Some(33)) => {
                    Err(MaterializeError::FileLocked)
                }
                Err(retry_err) => Err(MaterializeError::io(target, &retry_err)),
            }
        }
        Exhaustion::Terminal => Err(MaterializeError::io(target, &err)),
    }
}

/// Whether an io error is a transient sharing/lock condition worth retrying
/// (Windows AV/indexer `ERROR_SHARING_VIOLATION` = os error 32, or a permission
/// denial std maps such handles to). A non-transient error is returned at once.
/// EPERM on Unix is not a lock: a macOS privacy refusal or an immutable file
/// does not clear while dohc waits.
pub(crate) fn is_transient_lock(err: &std::io::Error) -> bool {
    if cfg!(unix) && err.raw_os_error() == Some(1) {
        return false;
    }
    if err.kind() == ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33),
        // ERROR_ACCESS_DENIED (5).
        matches!(err.raw_os_error(), Some(32) | Some(33) | Some(5))
    }
    #[cfg(not(windows))]
    {
        false
    }
}

/// One try of a replace step.
enum Attempt<T> {
    Done(T),
    /// Stopped by a transient lock ([`is_transient_lock`]) that may clear.
    Locked(std::io::Error),
}

fn retry_while_locked<T>(
    target: &Path,
    probe: &Path,
    backoff: &dyn ReplaceBackoff,
    attempts: u32,
    mut step: impl FnMut() -> Result<Attempt<T>, MaterializeError>,
) -> Result<T, MaterializeError> {
    let mut attempt = 0u32;
    let mut reattempted = false;
    loop {
        attempt += 1;
        let err = match step()? {
            Attempt::Done(value) => return Ok(value),
            Attempt::Locked(err) => err,
        };
        if attempt >= attempts {
            match classify_exhaustion(&err, probe) {
                Exhaustion::Locked => return Err(MaterializeError::FileLocked),
                Exhaustion::Reattempt if !reattempted => {
                    reattempted = true;
                    continue;
                }
                Exhaustion::Reattempt | Exhaustion::Terminal => {
                    return Err(MaterializeError::io(target, &err));
                }
            }
        }
        // Back off before the next attempt so a real (tens-of-ms) AV/indexer
        // sharing violation is actually absorbed. Injectable, so tests stay
        // fast.
        backoff.wait_before_retry(attempt);
    }
}

#[allow(
    clippy::too_many_arguments,
    reason = "pinned paths and retry seams keep replacement and preimage checks testable"
)]
fn replace_secret_with_bounded_retry(
    parent: &SecretParentGuard,
    tmp_name: &OsStr,
    target_name: &OsStr,
    tmp: &Path,
    target: &Path,
    replacer: &dyn AtomicReplacer,
    backoff: &dyn ReplaceBackoff,
    validate: &mut dyn FnMut() -> Result<bool, MaterializeError>,
) -> Result<bool, MaterializeError> {
    let mut attempt = 0u32;
    loop {
        if !validate()? {
            return Ok(false);
        }
        attempt += 1;
        let mut pinned_replace = || parent.rename(tmp_name, target_name, tmp, target);
        match replacer.try_replace_secret(tmp, target, &mut pinned_replace) {
            Ok(()) => return Ok(true),
            Err(err) if is_transient_lock(&err) => {
                if attempt >= MAX_REPLACE_ATTEMPTS {
                    match resolve_replace_exhaustion(
                        err,
                        target,
                        &mut || {
                            let mut pinned_replace =
                                || parent.rename(tmp_name, target_name, tmp, target);
                            replacer.try_replace_secret(tmp, target, &mut pinned_replace)
                        },
                        validate,
                    ) {
                        Ok(replaced) => return Ok(replaced),
                        Err(error) => {
                            let _ = parent.remove_file(tmp_name, tmp);
                            return Err(error);
                        }
                    }
                }
                backoff.wait_before_retry(attempt);
            }
            Err(err) => {
                let _ = parent.remove_file(tmp_name, tmp);
                return Err(MaterializeError::io(target, &err));
            }
        }
    }
}

#[cfg(test)]
mod fixtures;

#[cfg(test)]
mod tests {
    #[test]
    fn a_colon_is_an_ordinary_letter_off_windows() {
        assert_eq!(
            super::materialize_segment_is_safe("9:30.md"),
            !cfg!(windows)
        );
        assert!(!super::creation_segment_is_safe("9:30.md"));
    }

    /// A folder swapped for a link between the check and the deletion must
    /// not send the deletion through the link.
    #[cfg(target_vendor = "apple")]
    #[test]
    fn a_folder_swapped_for_a_link_keeps_the_files_outside() {
        let scratch = dohc_test_scratch::ScratchDir::new_named("os-metadata-swap").unwrap();
        let outside = dohc_test_scratch::ScratchDir::new_named("os-metadata-outside").unwrap();
        let root = std::fs::canonicalize(scratch.path()).unwrap();
        std::fs::create_dir_all(root.join("d/sub")).unwrap();
        std::fs::write(root.join("d/sub/.DS_Store"), "ours").unwrap();
        std::fs::write(outside.path().join(".DS_Store"), "outside").unwrap();
        let target = root.join("d/sub");
        let removed = super::remove_emptied_directory(&root, "d/sub", &target, || {
            std::fs::rename(root.join("d/sub"), root.join("d/moved")).unwrap();
            std::os::unix::fs::symlink(outside.path(), root.join("d/sub")).unwrap();
        });
        assert!(!removed);
        assert_eq!(
            std::fs::read_to_string(outside.path().join(".DS_Store")).unwrap(),
            "outside"
        );
        assert!(
            std::fs::symlink_metadata(root.join("d/sub"))
                .unwrap()
                .file_type()
                .is_symlink()
        );
        assert!(root.join("d/moved").is_dir());
    }

    use super::fixtures::options;
    #[cfg(windows)]
    use super::fixtures::{icacls, saved_dacl};
    use super::*;
    use dohc_engine_storage::{
        FaultAction, JobStatus, MaterializationJobSpec, NoFaults, StorageError, enqueue_job,
    };
    use dohc_test_scratch::ScratchDir;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn a_vacated_name_does_not_match_another_folder_or_a_file_in_its_place() {
        let scratch = Scratch::new("vacated-folder");
        let root = std::fs::canonicalize(&scratch.root).unwrap();
        let receipt = root.join("notice.json");
        let next = "Ｄir/a (kept copy).mov";
        std::fs::write(&receipt, br#"{"copy":"Dir/a (kept copy).mov"}"#).unwrap();
        std::fs::create_dir(root.join("Ｄir")).unwrap();
        std::fs::create_dir(root.join("Dir")).unwrap();
        assert!(!notice_names_entry(&root, &receipt, next).unwrap());
        std::fs::remove_dir(root.join("Dir")).unwrap();
        assert!(!notice_names_entry(&root, &receipt, next).unwrap());
        std::fs::write(root.join("Dir"), b"now a file").unwrap();
        assert!(!notice_names_entry(&root, &receipt, next).unwrap());
    }

    #[test]
    fn a_merge_can_reuse_a_vacated_name_without_claiming_a_distinct_file() {
        let scratch = Scratch::new("reuse-after-delete");
        let root = std::fs::canonicalize(&scratch.root).unwrap();
        let dir = root.join(".dohc/local/outside-write-copies");
        std::fs::create_dir_all(&dir).unwrap();
        let receipt = dir.join("moved-00000000-0000-0000-0000-000000000001.json");
        let original = "Ａ (kept copy).mov";
        let next = "a (kept copy).mov";
        let notice = serde_json::json!({"copy":original});
        std::fs::write(&receipt, notice.to_string()).unwrap();
        std::fs::write(root.join(original), b"original").unwrap();
        assert!(!notice_names_entry(&root, &receipt, next).unwrap());
        std::fs::remove_file(root.join(original)).unwrap();
        assert!(notice_names_entry(&root, &receipt, next).unwrap());
        assert!(!notice_names_entry(&root, &receipt, "b (kept copy).mov").unwrap());
    }

    #[test]
    fn a_direct_merge_identifies_the_right_entry_even_beside_a_hard_link() {
        let scratch = Scratch::new("merge-arrival");
        let root = std::fs::canonicalize(&scratch.root).unwrap();
        let dir = root.join(".dohc/local/outside-write-copies");
        std::fs::create_dir_all(&dir).unwrap();
        let path = "Dir/a (kept copy).mov";
        let other = "Ｄir/a (kept copy).mov";
        std::fs::create_dir(root.join("Dir")).unwrap();
        std::fs::create_dir(root.join("Ｄir")).unwrap();
        std::fs::write(root.join(path), b"old").unwrap();
        std::fs::hard_link(root.join(path), root.join(other)).unwrap();
        let id = "00000000-0000-0000-0000-000000000001";
        let previous = dir.join(format!("moved-{id}.json"));
        let pending = dir.join(format!("moved-{id}.json.1.2.moving"));
        let notice = br#"{"copy":"Dir/a (kept copy).mov"}"#;
        std::fs::write(&pending, notice).unwrap();
        let tmp = root.join("merge.tmp");
        std::fs::write(&tmp, b"new").unwrap();
        let digest = hex_sha256(b"new");
        identify_kept_arrival(&root, other, &tmp, &digest).unwrap();
        assert!(matches!(
            identify_kept_arrival(&root, path, &tmp, &digest),
            Err(MaterializeError::RecoveryUnavailable)
        ));
        std::fs::rename(pending, &previous).unwrap();
        identify_kept_arrival(&root, other, &tmp, &digest).unwrap();
        assert!(previous.exists());
        identify_kept_arrival(&root, path, &tmp, &digest).unwrap();
        assert!(!previous.exists());
        let staged = std::fs::read_dir(&dir).unwrap().next().unwrap().unwrap();
        assert!(staged.file_name().to_string_lossy().starts_with("switch-"));
        assert_eq!(std::fs::read(staged.path()).unwrap(), notice);
    }

    #[test]
    fn a_switch_identifies_only_its_own_staged_file_even_on_replay() {
        let scratch = Scratch::new("switch-arrival");
        let root = std::fs::canonicalize(&scratch.root).unwrap();
        let dir = root.join(".dohc/local/outside-write-copies");
        std::fs::create_dir_all(&dir).unwrap();
        let path = "A (kept copy).mov";
        let receipt = |target: &str| {
            format!(
                "switch-{}.00000000-0000-0000-0000-000000000001",
                hex_sha256(target.as_bytes())
            )
        };
        let name = receipt(path);
        let other = dir.join(format!("{}.json", receipt(&path.to_lowercase())));
        let mut previous = dir.join(format!("{name}.json"));
        let notice = br#"{"copy":"A (kept copy).mov"}"#;
        let unrelated = br#"{"copy":"B (kept copy).mov"}"#;
        std::fs::write(&previous, notice).unwrap();
        std::fs::write(&other, unrelated).unwrap();
        let digest = hex_sha256(b"new");
        for attempt in ["first.tmp", "second.tmp"] {
            let tmp = root.join(attempt);
            std::fs::write(&tmp, b"new").unwrap();
            identify_kept_arrival(&root, path, &tmp, &digest).unwrap();
            let identity = disk_identity(&std::fs::File::open(tmp).unwrap())
                .unwrap()
                .replace(':', ".");
            assert!(!previous.exists());
            previous = dir.join(format!("{name}.{digest}.{identity}.json"));
            assert_eq!(std::fs::read(&previous).unwrap(), notice);
            assert_eq!(std::fs::read(&other).unwrap(), unrelated);
        }
    }

    #[test]
    #[cfg(unix)]
    fn an_existing_file_with_a_colon_can_be_kept_beside_a_large_file() {
        let scratch = Scratch::new("large-replacement-colon");
        let root = std::fs::canonicalize(&scratch.root).unwrap();
        let path = root.join("film:cut.mov");
        let kept = "film:cut (kept copy).mov";
        std::fs::write(&path, b"local").unwrap();
        replace_file_whole(
            &root,
            "film:cut.mov",
            ".dohc-write-1.tmp",
            b"incoming",
            WholeFileTarget::Keep {
                sha256: hex_sha256(b"local"),
                identity: disk_identity(&std::fs::File::open(&path).unwrap()).unwrap(),
                name: kept.into(),
                receipt_id: None,
            },
        )
        .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"incoming");
        assert_eq!(std::fs::read(root.join(kept)).unwrap(), b"local");
    }

    #[test]
    fn a_large_replacement_never_overwrites_a_new_file_at_either_name() {
        let scratch = Scratch::new("large-replacement-collision");
        let root = std::fs::canonicalize(&scratch.root).unwrap();
        let path = root.join("film.mov");
        let kept = root.join("film (kept copy).mov");
        std::fs::write(&path, b"late").unwrap();
        std::fs::write(&kept, b"other").unwrap();
        for placement in [
            WholeFileTarget::Absent,
            WholeFileTarget::Keep {
                sha256: hex_sha256(b"late"),
                identity: disk_identity(&std::fs::File::open(&path).unwrap()).unwrap(),
                name: "film (kept copy).mov".into(),
                receipt_id: None,
            },
        ] {
            let result = replace_file_whole(
                &root,
                "film.mov",
                ".dohc-write-1.tmp",
                b"incoming",
                placement,
            );
            assert!(
                matches!(result, Err(MaterializeError::StaleTarget)),
                "{result:?}"
            );
            assert_eq!(std::fs::read(&path).unwrap(), b"late");
            assert_eq!(std::fs::read(&kept).unwrap(), b"other");
            assert!(!root.join(".dohc-write-1.tmp").exists());
        }
    }

    #[test]
    fn corrupt_pending_preimage_stops_the_batch_before_any_file_is_replaced() {
        let scratch = Scratch::new("corrupt-pending-preimage");
        let mut store = EngineStore::open(&scratch.db(), 1).unwrap();
        let sha = store.put_binary_blob(b"new content").unwrap();
        std::fs::write(scratch.root.join("existing.bin"), b"outside content").unwrap();
        store
            .write_with(&NoFaults, |tx| {
                for (id, path, preimage) in [
                    ("first", "new.bin", Preimage::Absent),
                    (
                        "corrupt",
                        "existing.bin",
                        Preimage::Present(hex_sha256(b"outside content")),
                    ),
                ] {
                    enqueue_job(
                        tx,
                        &MaterializationJobSpec {
                            job_id: id.into(),
                            workspace_id: "workspace".into(),
                            target_path: path.into(),
                            content_sha256: sha.clone(),
                            preimage,
                            target_generation: 1,
                            now_ms: if id == "first" { 1 } else { 2 },
                        },
                    )?;
                }
                Ok::<_, StorageError>(())
            })
            .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE materialization_jobs SET preimage_sha256 = NULL WHERE job_id = 'corrupt'",
                    [],
                )
                .map_err(StorageError::persist_public)
            })
            .unwrap();
        assert!(matches!(
            run_pending_jobs(&store, &scratch.root, &options(1, &StdReplacer)),
            Err(MaterializeError::Storage(StorageError::StateCorrupt { .. }))
        ));
        assert!(!scratch.root.join("new.bin").exists());
        assert_eq!(
            std::fs::read(scratch.root.join("existing.bin")).unwrap(),
            b"outside content"
        );
        assert_eq!(store.pending_materialization_count().unwrap(), 2);
        assert_eq!(
            store
                .load_materialization_job("first")
                .unwrap()
                .unwrap()
                .status,
            JobStatus::Pending
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_readonly_fallback_crash_recovers_without_staged_file_or_job() {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        for unlink in [false, true] {
            let scratch = Scratch::new("readonly-fallback-crash");
            let root = std::fs::canonicalize(&scratch.root).unwrap();
            let incoming = staging_dir(&scratch.db(), &root, true)
                .unwrap()
                .join("staged.md");
            let target = root.join("target.md");
            let store = EngineStore::open(&scratch.db(), 1).unwrap();
            drop(store);
            drop(
                std::fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .attributes(0x2 | 0x20)
                    .open(&incoming)
                    .unwrap(),
            );
            std::fs::write(&incoming, b"outside").unwrap();
            let mut permissions = std::fs::metadata(&incoming).unwrap().permissions();
            permissions.set_readonly(true);
            std::fs::set_permissions(&incoming, permissions).unwrap();
            let attributes = std::fs::metadata(&incoming).unwrap().file_attributes();
            std::fs::hard_link(&incoming, &target).unwrap();
            assert!(
                std::panic::catch_unwind(|| {
                    let _ = readonly_link::remove(&incoming, &target, || {
                        assert!(!std::fs::metadata(&target)?.permissions().readonly());
                        if unlink {
                            std::fs::remove_file(&incoming)?;
                        }
                        panic!("crash before attribute restoration");
                    });
                })
                .is_err()
            );
            assert_eq!(incoming.exists(), !unlink);
            let store = EngineStore::open(&scratch.db(), 2).unwrap();
            // Failed recovery must retain the durable word for a later retry.
            let lock = std::fs::OpenOptions::new()
                .read(true)
                .share_mode(0)
                .open(incoming.with_extension("md.restore-attributes"))
                .unwrap();
            recover_displacements(&store, &root, None, &options(1, &StdReplacer)).unwrap();
            assert!(workspace_recovery_unavailable(&root));
            drop(lock);
            recover_displacements(&store, &root, None, &options(1, &StdReplacer)).unwrap();
            assert!(!workspace_recovery_unavailable(&root));
            assert_eq!(
                std::fs::metadata(&target).unwrap().file_attributes(),
                attributes
            );
            assert_eq!(std::fs::read(&target).unwrap(), b"outside");
            if !unlink {
                rename_no_replace(&incoming, &target).unwrap();
            }
            assert_eq!(
                std::fs::read_dir(root.join(STAGING_DIR)).unwrap().count(),
                0
            );
            assert_eq!(
                std::fs::metadata(&target).unwrap().file_attributes(),
                attributes
            );
        }
    }

    #[cfg(windows)]
    fn current_user_sid() -> String {
        let out = std::process::Command::new("whoami")
            .args(["/user", "/fo", "csv", "/nh"])
            .output()
            .expect("run whoami");
        assert!(out.status.success(), "whoami");
        let line = String::from_utf8_lossy(&out.stdout);
        let sid = line.trim().rsplit(',').next().expect("whoami prints a SID");
        sid.trim_matches('"').to_owned()
    }

    /// The DACL of `path` in SDDL, as `icacls /save` writes it. Windows keeps
    /// a replaced file's entries and protection but not the flag that marks
    /// its DACL auto-inherited, which the next change to its folder sets
    /// again, so that flag is left out.
    #[cfg(windows)]
    fn dacl_sddl(path: &Path) -> String {
        let dacl = saved_dacl(path);
        let (flags, entries) = dacl
            .strip_prefix("D:")
            .and_then(|rest| rest.split_once('('))
            .expect("a DACL with entries");
        format!("D:{}({entries}", flags.replace("AI", ""))
    }

    /// A workspace folder every local user may read, holding `name` with
    /// `old` in it, which only its owner may open.
    #[cfg(windows)]
    fn private_file_in_shared_folder(scratch: &Scratch, name: &str) -> PathBuf {
        icacls(&scratch.root, &["/grant", "*S-1-5-32-545:(OI)(CI)(RX)"]);
        let shared = scratch.root.join("shared.txt");
        std::fs::write(&shared, b"shared").unwrap();
        assert!(dacl_sddl(&shared).contains(";BU)"), "the folder shares");
        let target = scratch.root.join(name);
        std::fs::write(&target, b"old").unwrap();
        let owner = format!("*{}:F", current_user_sid());
        icacls(&target, &["/inheritance:r", "/grant:r", &owner]);
        target
    }

    /// A file a Windows permission test writes, and how the engine writes it.
    #[cfg(windows)]
    type ScratchWrite = (&'static str, fn(&Scratch));

    #[cfg(windows)]
    fn write_new_by_job(scratch: &Scratch) {
        let mut store = EngineStore::open(&scratch.db(), 1).unwrap();
        enqueue_write_job(&mut store, "write", "notes.md", b"new", 1);
        let mut job = store.load_materialization_job("write").unwrap().unwrap();
        job.preimage = Preimage::Present(store.put_binary_blob(b"old").unwrap());
        let outcome = materialize_one(&store, &scratch.root, &job, &options(1, &StdReplacer));
        assert_eq!(outcome.unwrap(), JobOutcome::Completed);
    }

    #[cfg(windows)]
    fn write_new_by_secret_job(scratch: &Scratch) {
        let (store, mut job) = prepare_secret_job(scratch, "secret-write", ".env");
        if let Ok(before) = std::fs::read(scratch.root.join(".env")) {
            job.preimage = Preimage::Present(hex_sha256(&before));
        }
        let options = options(1, &StdReplacer);
        let outcome = materialize_secret_one(&store, &scratch.root, &job, b"new", &options);
        assert_eq!(outcome.unwrap(), JobOutcome::Completed);
    }

    /// `files.replace` of `notes.md`, given the canonical root the engine
    /// opens a workspace with, as Windows needs for a file that exists.
    #[cfg(windows)]
    fn replace_notes(scratch: &Scratch) -> Result<(), MaterializeError> {
        let root = std::fs::canonicalize(&scratch.root).unwrap();
        replace_file_whole(
            &root,
            "notes.md",
            ".dohc-write-1.tmp",
            b"new",
            WholeFileTarget::Replace,
        )
    }

    #[cfg(windows)]
    fn write_new_by_replace(scratch: &Scratch) {
        replace_notes(scratch).unwrap();
    }

    /// A file its owner made private stays private when the engine
    /// replaces it, by a job, a secret job or `files.replace`.
    #[cfg(windows)]
    #[test]
    fn replacing_a_private_file_keeps_its_dacl() {
        let writes: [ScratchWrite; 3] = [
            ("notes.md", write_new_by_job),
            (".env", write_new_by_secret_job),
            ("notes.md", write_new_by_replace),
        ];
        for (name, write) in writes {
            let scratch = Scratch::new("private-dacl");
            let target = private_file_in_shared_folder(&scratch, name);
            let before = dacl_sddl(&target);
            assert!(before.starts_with("D:P(") && !before.contains(";BU)"));
            write(&scratch);
            assert_eq!(std::fs::read(&target).unwrap(), b"new");
            assert_eq!(dacl_sddl(&target), before, "{name}");
        }
    }

    /// A secret the engine creates, by a job, a secret job or
    /// `files.replace`, is private to this user, though its folder lets every
    /// local user read.
    #[cfg(windows)]
    #[test]
    fn a_new_secret_is_private() {
        fn by_job(scratch: &Scratch) {
            let mut store = EngineStore::open(&scratch.db(), 1).unwrap();
            enqueue_write_job(&mut store, "write", ".env", b"new", 1);
            let job = store.load_materialization_job("write").unwrap().unwrap();
            let outcome = materialize_one(&store, &scratch.root, &job, &options(1, &StdReplacer));
            assert_eq!(outcome.unwrap(), JobOutcome::Completed);
        }
        fn by_replace(scratch: &Scratch) {
            let root = std::fs::canonicalize(&scratch.root).unwrap();
            replace_file_whole(
                &root,
                ".env",
                ".dohc-write-1.tmp",
                b"new",
                WholeFileTarget::Replace,
            )
            .unwrap();
        }
        let writes: [ScratchWrite; 3] = [
            ("job", by_job),
            ("secret job", write_new_by_secret_job),
            ("replace", by_replace),
        ];
        let user = current_user_sid();
        for (name, write) in writes {
            let scratch = Scratch::new("new-secret-dacl");
            icacls(&scratch.root, &["/grant", "*S-1-5-32-545:(OI)(CI)(RX)"]);
            write(&scratch);
            let target = scratch.root.join(".env");
            assert_eq!(std::fs::read(&target).unwrap(), b"new", "{name}");
            let dacl = dacl_sddl(&target);
            let mut entries: Vec<&str> = dacl
                .strip_prefix("D:P(")
                .and_then(|rest| rest.strip_suffix(')'))
                .unwrap_or_else(|| panic!("{name}: not a protected DACL: {dacl}"))
                .split(")(")
                .collect();
            entries.sort_unstable();
            let mut expected = vec![
                "A;;FA;;;SY".to_owned(),
                "A;;FA;;;BA".to_owned(),
                format!("A;;FA;;;{user}"),
            ];
            expected.sort_unstable();
            assert_eq!(entries, expected, "{name}: {dacl}");
        }
    }

    /// When the file's DACL can't be read, the write is refused
    /// before a temp exists, and the file stays as it was.
    #[cfg(windows)]
    #[test]
    fn a_dacl_that_cannot_be_read_refuses_the_replace() {
        let scratch = Scratch::new("unreadable-dacl");
        let target = scratch.root.join("notes.md");
        std::fs::write(&target, b"old").unwrap();
        // OWNER RIGHTS replaces what an owner may always do, so this owner
        // can read, write and delete the file but not read its DACL.
        icacls(
            &target,
            &[
                "/inheritance:r",
                "/grant:r",
                "*S-1-3-4:(RD,WD,AD,REA,WEA,X,RA,WA,D,S)",
            ],
        );
        // A plain read asks for READ_CONTROL too, so ask for the data alone.
        let read = || {
            use std::io::Read as _;
            use std::os::windows::fs::OpenOptionsExt;
            const FILE_READ_DATA: u32 = 0x1;
            let mut bytes = Vec::new();
            std::fs::OpenOptions::new()
                .access_mode(FILE_READ_DATA)
                .open(&target)
                .and_then(|mut file| file.read_to_end(&mut bytes))
                .expect("read the file's data");
            bytes
        };
        let modified = std::fs::metadata(&target).unwrap().modified().unwrap();
        let err =
            replace_notes(&scratch).expect_err("a DACL that can't be read refuses the replace");
        assert_eq!(err.code(), "permissions-not-kept");
        assert_eq!(read(), b"old");
        assert_eq!(
            std::fs::metadata(&target).unwrap().modified().unwrap(),
            modified
        );
        let left: Vec<_> = std::fs::read_dir(&scratch.root)
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .filter(|name| name != ".dohc" && name != "notes.md")
            .collect();
        assert!(left.is_empty(), "{left:?}");
        std::fs::remove_file(&target).expect("the owner may still delete the file");
    }

    struct Scratch {
        root: ScratchDir,
    }

    impl Scratch {
        fn new(tag: &str) -> Self {
            let root = ScratchDir::new_named(&format!("materialize-unit-{tag}"))
                .expect("create scratch directory");
            std::fs::create_dir_all(root.join(".dohc").join("engine"))
                .expect("create scratch engine directory");
            Scratch { root }
        }

        fn db(&self) -> PathBuf {
            self.root.join(".dohc").join("engine").join("engine.db")
        }
    }

    fn prepare_secret_job(
        scratch: &Scratch,
        job_id: &str,
        target_path: &str,
    ) -> (EngineStore, MaterializationJob) {
        let mut store = EngineStore::open(&scratch.db(), 1).expect("open store");
        enqueue_write_job(&mut store, job_id, target_path, b"encrypted-placeholder", 1);
        let job = store
            .load_materialization_job(job_id)
            .expect("load job")
            .expect("secret job");
        (store, job)
    }

    fn enqueue_write_job(
        store: &mut EngineStore,
        job_id: &str,
        target_path: &str,
        content: &[u8],
        created_at_ms: i64,
    ) {
        let content_sha256 = store.put_binary_blob(content).expect("stage content");
        store
            .write_with(&NoFaults, |tx| {
                enqueue_job(
                    tx,
                    &MaterializationJobSpec {
                        job_id: job_id.to_owned(),
                        workspace_id: "ws".to_owned(),
                        target_path: target_path.to_owned(),
                        content_sha256: content_sha256.clone(),
                        preimage: Preimage::Absent,
                        target_generation: 1,
                        now_ms: created_at_ms,
                    },
                )?;
                Ok::<_, StorageError>(())
            })
            .expect("enqueue materialization job");
    }

    #[cfg(all(windows, feature = "fault-injection"))]
    #[test]
    fn private_pull_unmoved_orphan_and_changed_source() {
        struct Intent;
        impl FaultInjector for Intent {
            fn poll(&self, point: FaultPoint) -> FaultAction {
                if point == FaultPoint::MaterializeAfterDisplacementJournal {
                    FaultAction::Crash
                } else {
                    FaultAction::Continue
                }
            }
        }
        for case in ["unchanged", "edit", "retry", "orphan-edit"] {
            let scratch = Scratch::new("pull-intent");
            let root = &scratch.root;
            let target = root.join("save.bin");
            let mut store = EngineStore::open(&scratch.db(), 1).unwrap();
            let id = "version-switch-mat_intent-pull";
            enqueue_write_job(&mut store, id, "save.bin", b"incoming", 1);
            let job = store.load_materialization_job(id).unwrap().unwrap();
            std::fs::write(&target, b"original").unwrap();
            let mut opts = options(2, &StdReplacer);
            opts.faults = &Intent;
            let proof = "c".repeat(64);
            let original = PullOriginal {
                sha256: hex_sha256(b"original"),
                rescue: true,
                stamp: Some(hex_sha256(proof.as_bytes())[..32].to_owned()),
            };
            assert!(matches!(
                materialize_checked_pull(
                    &store,
                    root,
                    &job,
                    &original,
                    &opts,
                    &PreparedTemps::default()
                )
                .unwrap(),
                JobOutcome::Crashed(_)
            ));
            if case == "edit" {
                std::fs::write(&target, b"modified").unwrap();
                recover_displacements(&store, root, Some("ws"), &options(3, &StdReplacer)).unwrap();
                assert!(store.list_unsettled_displacements().unwrap().is_empty());
            } else {
                // Same state as losing power after the witness but before the row.
                drop(store);
                store = EngineStore::open(&scratch.db().with_file_name("empty.db"), 3).unwrap();
                if case == "orphan-edit" {
                    std::fs::write(&target, b"modified").unwrap();
                } else if case == "retry" {
                    enqueue_write_job(&mut store, id, "save.bin", b"incoming", 3);
                    let job = store.load_materialization_job(id).unwrap().unwrap();
                    materialize_checked_pull(
                        &store,
                        root,
                        &job,
                        &original,
                        &options(3, &StdReplacer),
                        &PreparedTemps::default(),
                    )
                    .unwrap();
                }
            }
            // A machine shutdown can leave only the unpublished temp name.
            std::fs::write(
                root.join(PRIVATE_PULL_DIR)
                    .join(".dohc-record-0123456789abcdef.tmp"),
                b"{",
            )
            .unwrap();
            let list = private_draft::inventory(&store, root, "ws", Some(&proof), 4).unwrap();
            assert!(!list.blocked, "{case}");
            assert_eq!(list.drafts.len(), usize::from(case == "retry"));
            assert_eq!(
                std::fs::read(target).unwrap(),
                match case {
                    "edit" | "orphan-edit" => b"modified",
                    "retry" => b"incoming",
                    _ => b"original",
                }
            );
        }
    }

    #[cfg(all(windows, feature = "fault-injection"))]
    #[test]
    fn private_pull_missing_original_is_not_a_return() {
        struct Staged;
        impl FaultInjector for Staged {
            fn poll(&self, point: FaultPoint) -> FaultAction {
                if point == FaultPoint::MaterializeAfterDisplaceBeforePlace {
                    FaultAction::Crash
                } else {
                    FaultAction::Continue
                }
            }
        }
        let scratch = Scratch::new("pull-missing");
        let root = &scratch.root;
        let mut store = EngineStore::open(&scratch.db(), 1).unwrap();
        let id = "version-switch-mat_missing-pull";
        enqueue_write_job(&mut store, id, "save.bin", b"incoming", 1);
        let job = store.load_materialization_job(id).unwrap().unwrap();
        let target = root.join("save.bin");
        std::fs::write(&target, b"original").unwrap();
        let mut opts = options(2, &StdReplacer);
        opts.faults = &Staged;
        let original = PullOriginal {
            sha256: hex_sha256(b"original"),
            rescue: true,
            stamp: Some("c".repeat(32)),
        };
        assert!(matches!(
            materialize_checked_pull(
                &store,
                root,
                &job,
                &original,
                &opts,
                &PreparedTemps::default()
            )
            .unwrap(),
            JobOutcome::Crashed(_)
        ));
        let row = store.list_unsettled_displacements().unwrap().remove(0);
        let staged = root.join(PRIVATE_PULL_DIR).join(&row.displaced_name);
        std::fs::rename(&staged, root.join("elsewhere")).unwrap();
        std::fs::write(&target, b"original").unwrap();
        recover_displacements(&store, root, Some("ws"), &options(3, &StdReplacer)).unwrap();
        assert!(
            private_draft::inventory(&store, root, "ws", None, 4)
                .unwrap()
                .blocked
        );
        assert_eq!(store.list_unsettled_displacements().unwrap().len(), 1);
        assert_eq!(std::fs::read(&target).unwrap(), b"original");
    }

    #[cfg(windows)]
    #[test]
    fn private_pull_resumes_a_cancelled_delete_only_on_a_new_discard() {
        let scratch = Scratch::new("pull-discard");
        let root = &scratch.root;
        let target = root.join("save.bin");
        let mut store = EngineStore::open(&scratch.db(), 1).unwrap();
        let id = "version-switch-mat_delete-pull";
        enqueue_write_job(&mut store, id, "save.bin", b"incoming", 1);
        let job = store.load_materialization_job(id).unwrap().unwrap();
        std::fs::write(&target, b"private").unwrap();
        let proof = "c".repeat(64);
        let original = PullOriginal {
            sha256: hex_sha256(b"private"),
            rescue: true,
            stamp: Some(hex_sha256(proof.as_bytes())[..32].to_owned()),
        };
        materialize_checked_pull(
            &store,
            root,
            &job,
            &original,
            &options(2, &StdReplacer),
            &PreparedTemps::default(),
        )
        .unwrap();
        let list = || private_draft::inventory(&store, root, "ws", Some(&proof), 3).unwrap();
        let id = list().drafts.remove(0).id;
        let (nonce, digest) = id.split_once('.').unwrap();
        let dir = root.join(PRIVATE_PULL_DIR);
        let staged = dir.join(&store.list_kept_displacements("ws").unwrap()[0].displaced_name);
        // A broken marker on another incident blocks Forget, not recovery of this one.
        let broken = "d".repeat(32);
        let bad_record = dir.join(format!("{broken}.draft"));
        let bad_marker = dir.join(format!("{broken}.placing"));
        let witness = std::fs::read_to_string(dir.join(format!("{nonce}.draft")))
            .unwrap()
            .replace(nonce, &broken)
            .replace(
                &dohc_engine_storage::hex(nonce.as_bytes()),
                &dohc_engine_storage::hex(broken.as_bytes()),
            );
        std::fs::write(&bad_record, witness).unwrap();
        std::fs::write(&bad_marker, b"").unwrap();
        let mixed = list();
        assert!(mixed.blocked);
        assert_eq!(mixed.drafts.len(), 1);
        std::fs::remove_file(bad_marker).unwrap();
        std::fs::write(
            &bad_record,
            std::fs::read_to_string(&bad_record)
                .unwrap()
                .replace("save.bin", "missing/save.bin"),
        )
        .unwrap();
        let missing = list();
        assert!(missing.blocked);
        assert_eq!(missing.drafts.len(), 1);
        std::fs::remove_file(bad_record).unwrap();
        std::fs::write(dir.join(format!("{nonce}.discarding")), digest).unwrap();
        let mut permissions = std::fs::metadata(&staged).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&staged, permissions).unwrap();
        assert_eq!(list().drafts.len(), 1);
        assert_eq!(std::fs::read(&staged).unwrap(), b"private");
        private_draft::act(
            &store,
            root,
            "ws",
            &proof,
            &id,
            private_draft::Action::Discard(4),
        )
        .unwrap();
        assert!(!staged.exists());
        assert!(!list().blocked);
        assert_eq!(std::fs::read(target).unwrap(), b"incoming");
    }

    #[cfg(windows)]
    #[test]
    fn private_pull_retains_only_unresolved_originals_after_rebuild() {
        let scratch = Scratch::new("pull-incident");
        let root = &scratch.root;
        let target = root.join("save.bin");
        let mut store = EngineStore::open(&scratch.db(), 1).unwrap();
        let proof = "c".repeat(64);
        let stamp = hex_sha256(proof.as_bytes())[..32].to_owned();
        let opts = options(2, &StdReplacer);
        let original = b"private";
        for n in 0..66 {
            let id = format!("version-switch-mat_incident{n}-pull");
            enqueue_write_job(&mut store, &id, "save.bin", b"incoming", 1);
            let job = store.load_materialization_job(&id).unwrap().unwrap();
            let bytes: &[u8] = if n == 65 { original } else { b"" };
            std::fs::write(&target, bytes).unwrap();
            let before = PullOriginal {
                sha256: hex_sha256(bytes),
                rescue: n == 65,
                stamp: Some(stamp.clone()),
            };
            materialize_checked_pull(
                &store,
                root,
                &job,
                &before,
                &opts,
                &PreparedTemps::default(),
            )
            .unwrap();
        }
        let dir = root.join(PRIVATE_PULL_DIR);
        let files = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.path().extension() == Some(OsStr::new("draft")))
            .count();
        assert_eq!(files, 1);
        let rows = store.list_kept_displacements("ws").unwrap();
        assert_eq!(rows.len(), 1);
        let staged = dir.join(&rows[0].displaced_name);
        drop(store);
        let rebuilt = EngineStore::open(&scratch.db().with_file_name("rebuilt.db"), 3).unwrap();
        let list = || private_draft::inventory(&rebuilt, root, "ws", Some(&proof), 4).unwrap();
        let found = list();
        assert!(!found.blocked);
        assert_eq!(found.drafts.len(), 1);
        let id = &found.drafts[0].id;
        let discard = || {
            private_draft::act(
                &rebuilt,
                root,
                "ws",
                &proof,
                id,
                private_draft::Action::Discard(5),
            )
        };
        let parked = dir.join("parked");
        std::fs::rename(&staged, &parked).unwrap();
        std::fs::write(&staged, original).unwrap();
        assert!(discard().is_err());
        assert!(list().blocked);
        assert_eq!(std::fs::read(&staged).unwrap(), original);
        std::fs::remove_file(&staged).unwrap();
        std::fs::rename(parked, &staged).unwrap();
        assert!(discard().is_ok());
        assert!(!list().blocked);
        assert!(list().drafts.is_empty());
        assert_eq!(std::fs::read(&target).unwrap(), b"incoming");
    }

    #[test]
    fn interrupted_pull_without_a_journal_never_republishes_the_local_file() {
        struct NoFallback;
        impl AtomicReplacer for NoFallback {
            fn place(&self, _: &Path, _: &Path) -> std::io::Result<Placement> {
                panic!("recovery must use exclusive placement");
            }
        }
        for placed in [false, true] {
            let scratch = Scratch::new("pull-rowless");
            let mut store = EngineStore::open(&scratch.db(), 1).unwrap();
            let id = "version-switch-mat_rowless-pull";
            enqueue_write_job(&mut store, id, "save.bin", b"incoming", 1);
            let job = store.load_materialization_job(id).unwrap().unwrap();
            let target = scratch.root.join("save.bin");
            let dir = job_staging_dir(&store, &scratch.root, id, true).unwrap();
            let name = staged_name(id, 0);
            std::fs::write(dir.join(&name), b"local").unwrap();
            std::fs::write(
                if placed {
                    target.clone()
                } else {
                    temp_sibling(&target, id)
                },
                b"incoming",
            )
            .unwrap();
            // Recovery works below a canonical root, including the verbatim
            // prefix Windows adds when the existing target is resolved.
            let kept = recover_staged(
                &store,
                &scratch.root.canonicalize().unwrap(),
                &dir,
                &name,
                &job,
                &options(2, &NoFallback),
            )
            .unwrap();
            assert!(kept);
            assert_eq!(target.exists(), placed);
            if placed {
                assert_eq!(std::fs::read(&target).unwrap(), b"incoming");
            }
            assert_eq!(store.list_kept_displacements("ws").unwrap().len(), 1);
            assert_eq!(std::fs::read(dir.join(name)).unwrap(), b"local");
            assert!(!conflict_sibling(&target, id).exists());
        }
    }

    #[cfg(feature = "fault-injection")]
    #[test]
    fn private_pull_recovers_the_original_without_clobbering_a_new_occupant() {
        use FaultPoint::{
            MaterializeAfterDisplaceBeforePlace as Staged,
            MaterializeAfterDisplacementJournal as Intent,
            MaterializeAfterRenameBeforeComplete as Placed,
        };
        struct Stop(FaultPoint);
        impl FaultInjector for Stop {
            fn poll(&self, point: FaultPoint) -> FaultAction {
                if point == self.0 {
                    FaultAction::Crash
                } else {
                    FaultAction::Continue
                }
            }
        }
        for (point, occupant) in [
            (Intent, false),
            (Staged, false),
            (Staged, true),
            (Placed, false),
            (Placed, true),
        ] {
            let scratch = Scratch::new("pull-original");
            let target = scratch.root.join("save.bin");
            let mut store = EngineStore::open(&scratch.db(), 1).unwrap();
            let id = "version-switch-mat_test-pull";
            enqueue_write_job(&mut store, id, "save.bin", b"incoming", 1);
            let job = store.load_materialization_job(id).unwrap().unwrap();
            // Empty bytes are recoverable work even if the store knows them.
            std::fs::write(&target, b"").unwrap();
            let stop = Stop(point);
            let mut opts = options(2, &StdReplacer);
            opts.faults = &stop;
            let outcome = pull::materialize_with_kept_original(
                &store,
                &scratch.root,
                &job,
                &PullOriginal {
                    sha256: hex_sha256(b""),
                    rescue: true,
                    stamp: Some("a".repeat(32)),
                },
                &opts,
                &PreparedTemps::default(),
            )
            .unwrap();
            assert!(matches!(outcome, JobOutcome::Crashed(p) if p==point));
            drop(store);
            #[cfg(windows)]
            if point == Staged {
                // A partial placing marker cannot authorize publishing the
                // incoming file or hide the private original.
                std::fs::write(
                    scratch
                        .root
                        .join(PRIVATE_PULL_DIR)
                        .join(".dohc-record-1123456789abcdef.tmp"),
                    b"partial",
                )
                .unwrap();
            }
            if point == Placed && occupant {
                // Moving the incoming file before restart must never cause
                // the engine to publish the private draft at the empty name.
                std::fs::rename(&target, scratch.root.join("received.bin")).unwrap();
            } else if occupant {
                assert!(!target.exists());
                std::fs::write(&target, b"newer").unwrap();
            }
            let store = EngineStore::open(&scratch.db(), 3).unwrap();
            let opts = options(4, &StdReplacer);
            for _ in 0..2 {
                recover_displacements(&store, &scratch.root, Some("ws"), &opts).unwrap();
            }
            #[cfg(windows)]
            if point == Staged && !occupant {
                assert!(
                    !private_draft::inventory(&store, &scratch.root, "ws", None, 4)
                        .unwrap()
                        .blocked
                );
            }
            if point == Placed && occupant {
                assert!(!target.exists());
                assert_eq!(store.list_kept_displacements("ws").unwrap().len(), 1);
                assert_eq!(
                    std::fs::read(scratch.root.join("received.bin")).unwrap(),
                    b"incoming"
                );
                continue;
            }
            let pending = store.load_materialization_job(id).unwrap().unwrap();
            let replay = materialize_one_ordinary(&store, &scratch.root, &pending, &opts).unwrap();
            if point != Placed {
                assert!(matches!(replay, JobOutcome::Conflict));
            }
            assert!(!conflict_sibling(&target, id).exists());
            let rows = store.list_kept_displacements("ws").unwrap();
            if occupant || point == Placed {
                assert_eq!(rows.len(), 1);
                let result = save_kept_displacement(
                    &store,
                    &scratch.root,
                    "ws",
                    rows[0].displacement_id,
                    &opts,
                )
                .unwrap();
                #[cfg(windows)]
                {
                    assert!(matches!(result, KeptCopySave::Gone));
                    let kept = scratch
                        .root
                        .join(PRIVATE_PULL_DIR)
                        .join(&rows[0].displaced_name);
                    assert!(std::fs::read(kept).unwrap().is_empty());
                    assert_eq!(store.list_kept_displacements("ws").unwrap().len(), 1);
                }
                #[cfg(not(windows))]
                {
                    let KeptCopySave::Saved(copy) = result else {
                        panic!("missing original")
                    };
                    assert!(std::fs::read(scratch.root.join(copy)).unwrap().is_empty());
                }
                assert_eq!(
                    std::fs::read_to_string(&target).unwrap(),
                    if occupant { "newer" } else { "incoming" }
                );
            } else {
                assert!(rows.is_empty());
                assert!(std::fs::read(&target).unwrap().is_empty());
            }
        }
    }

    struct ContendedOnce(AtomicUsize);

    impl AtomicReplacer for ContendedOnce {
        fn place(&self, incoming: &Path, target: &Path) -> std::io::Result<Placement> {
            if self.0.fetch_add(1, Ordering::Relaxed) == 0 {
                return Err(std::io::Error::from(ErrorKind::PermissionDenied));
            }
            rename_no_replace(incoming, target)
        }
    }

    struct ExternalEditDuringBackoff(PathBuf);

    impl ReplaceBackoff for ExternalEditDuringBackoff {
        fn wait_before_retry(&self, failed_attempt: u32) {
            assert_eq!(failed_attempt, 1);
            std::fs::write(&self.0, b"external edit").expect("external editor saves");
        }
    }

    #[test]
    fn ordinary_replace_retry_preserves_external_edit() {
        let scratch = Scratch::new("ordinary-retry-preimage");
        let mut store = EngineStore::open(&scratch.db(), 1).expect("store");
        enqueue_write_job(&mut store, "retry", "notes.md", b"intended", 1);
        let job = store.load_materialization_job("retry").unwrap().unwrap();
        let target = scratch.root.join("notes.md");
        let outcome = materialize_one(
            &store,
            &scratch.root,
            &job,
            &MaterializeOptions {
                backoff: &ExternalEditDuringBackoff(target.clone()),
                ..options(2, &ContendedOnce(AtomicUsize::new(0)))
            },
        )
        .expect("materialize");
        assert_eq!(outcome, JobOutcome::Conflict);
        assert_eq!(std::fs::read(&target).unwrap(), b"external edit");
        assert_eq!(
            std::fs::read(conflict_sibling(&target, "retry")).unwrap(),
            b"intended"
        );
        assert_eq!(
            store
                .load_materialization_job("retry")
                .unwrap()
                .unwrap()
                .status,
            JobStatus::Conflict
        );
    }

    #[cfg(unix)]
    fn symlink_dir_for_test(target: &Path, link: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).expect("create directory symlink");
        true
    }

    #[cfg(unix)]
    fn symlink_file_for_test(target: &Path, link: &Path) -> bool {
        std::os::unix::fs::symlink(target, link).expect("create file symlink");
        true
    }

    #[cfg(windows)]
    fn symlink_dir_for_test(target: &Path, link: &Path) -> bool {
        match std::os::windows::fs::symlink_dir(target, link) {
            Ok(()) => true,
            Err(err)
                if err.kind() == ErrorKind::PermissionDenied
                    || err.raw_os_error() == Some(1314) =>
            {
                eprintln!("skipping: Windows directory symlink privilege is unavailable: {err}");
                false
            }
            Err(err) => panic!("create directory symlink: {err}"),
        }
    }

    #[cfg(windows)]
    fn symlink_file_for_test(target: &Path, link: &Path) -> bool {
        match std::os::windows::fs::symlink_file(target, link) {
            Ok(()) => true,
            Err(err)
                if err.kind() == ErrorKind::PermissionDenied
                    || err.raw_os_error() == Some(1314) =>
            {
                eprintln!("skipping: Windows file symlink privilege is unavailable: {err}");
                false
            }
            Err(err) => panic!("create file symlink: {err}"),
        }
    }

    #[test]
    fn secret_symlinked_ancestor_is_refused_without_writing_plaintext() {
        let scratch = Scratch::new("secret-symlink-ancestor");
        let outside = scratch.root.join("outside");
        std::fs::create_dir(&outside).expect("create outside directory");
        let linked_parent = scratch.root.join("linked");
        if !symlink_dir_for_test(&outside, &linked_parent) {
            return;
        }
        let (store, job) = prepare_secret_job(&scratch, "ancestor-link", "linked/.env");

        let err = materialize_secret_one(
            &store,
            &scratch.root,
            &job,
            b"SECRET=ancestor\n",
            &options(2, &StdReplacer),
        )
        .expect_err("symlinked ancestor must be refused");

        assert!(matches!(err, MaterializeError::SymlinkTarget));
        assert!(!outside.join(".env").exists());
    }

    #[test]
    fn secret_symlinked_final_target_is_refused() {
        let scratch = Scratch::new("secret-symlink-final");
        let outside = scratch.root.join("outside-secret");
        std::fs::write(&outside, b"OUTSIDE=unchanged\n").expect("write outside target");
        let target = scratch.root.join(".env");
        if !symlink_file_for_test(&outside, &target) {
            return;
        }
        let (store, job) = prepare_secret_job(&scratch, "final-link", ".env");

        let err = materialize_secret_one(
            &store,
            &scratch.root,
            &job,
            b"SECRET=final\n",
            &options(2, &StdReplacer),
        )
        .expect_err("symlinked final target must be refused");

        assert!(matches!(err, MaterializeError::SymlinkTarget));
        assert_eq!(
            std::fs::read(&outside).expect("read outside target"),
            b"OUTSIDE=unchanged\n"
        );
    }

    #[cfg(unix)]
    struct SwapAncestorBeforePinnedRename {
        visible_parent: PathBuf,
        parked_parent: PathBuf,
        outside_parent: PathBuf,
    }

    #[cfg(unix)]
    impl AtomicReplacer for SwapAncestorBeforePinnedRename {
        fn try_replace_secret(
            &self,
            _from: &Path,
            _to: &Path,
            pinned_replace: &mut dyn FnMut() -> std::io::Result<()>,
        ) -> std::io::Result<()> {
            std::fs::rename(&self.visible_parent, &self.parked_parent)?;
            std::os::unix::fs::symlink(&self.outside_parent, &self.visible_parent)?;
            pinned_replace()
        }
    }

    #[cfg(unix)]
    #[test]
    fn secret_parent_swap_cannot_redirect_pinned_rename() {
        let scratch = Scratch::new("secret-parent-swap");
        let visible_parent = scratch.root.join("visible");
        let parked_parent = scratch.root.join("parked");
        let outside_parent = scratch.root.join("outside");
        std::fs::create_dir(&visible_parent).expect("create visible parent");
        std::fs::create_dir(&outside_parent).expect("create outside parent");
        let (store, job) = prepare_secret_job(&scratch, "parent-swap", "visible/.env");

        let outcome = materialize_secret_one(
            &store,
            &scratch.root,
            &job,
            b"SECRET=pinned\n",
            &options(
                2,
                &SwapAncestorBeforePinnedRename {
                    visible_parent,
                    parked_parent: parked_parent.clone(),
                    outside_parent: outside_parent.clone(),
                },
            ),
        )
        .expect("pinned rename must survive ancestor swap");

        assert_eq!(outcome, JobOutcome::Completed);
        assert_eq!(
            std::fs::read(parked_parent.join(".env")).expect("read pinned target"),
            b"SECRET=pinned\n"
        );
        assert!(!outside_parent.join(".env").exists());
    }

    struct ConflictFault {
        target: PathBuf,
    }

    impl FaultInjector for ConflictFault {
        fn poll(&self, point: FaultPoint) -> FaultAction {
            if point == FaultPoint::MaterializeBeforePreimageRevalidate {
                std::fs::write(&self.target, b"EXTERNAL=newer\n")
                    .expect("inject newer external content");
            }
            FaultAction::Continue
        }
    }

    #[test]
    fn delete_finishes_when_a_file_has_replaced_the_parent_folder() {
        let scratch = Scratch::new("missing-parent");
        let mut store = EngineStore::open(&scratch.db(), 1).unwrap();
        let parent = scratch.root.join("docs");
        std::fs::write(&parent, b"new file").unwrap();
        let empty = store.put_binary_blob(b"").unwrap();
        for (id, path) in [("delete", "docs/a.md"), ("secret-mat_delete", "docs/.env")] {
            let spec = MaterializationJobSpec {
                job_id: id.into(),
                workspace_id: "ws".into(),
                target_path: path.into(),
                content_sha256: empty.clone(),
                preimage: Preimage::Present(hex_sha256(b"old file")),
                target_generation: 1,
                now_ms: 1,
            };
            store
                .write_with(&NoFaults, |tx| {
                    dohc_engine_storage::enqueue_delete_job(tx, &spec)
                })
                .unwrap();
            let load = || store.load_materialization_job(id).unwrap().unwrap();
            let delete = if id == "delete" {
                materialize_one
            } else {
                materialize_secret_delete_one
            };
            assert_eq!(
                delete(&store, &scratch.root, &load(), &options(1, &StdReplacer)).unwrap(),
                JobOutcome::AlreadyMaterialized
            );
            assert_eq!(load().status, JobStatus::Complete);
        }
        assert_eq!(std::fs::read(parent).unwrap(), b"new file");
    }

    #[test]
    fn secret_conflict_waits_for_temp_removal() {
        let scratch = Scratch::new("secret-conflict-retry");
        let (store, job) = prepare_secret_job(&scratch, "secret-mat_retry", ".env");
        let target = scratch.root.join(".env");
        std::fs::write(&target, b"external").unwrap();
        let options = options(1, &StdReplacer);
        let result = materialize_secret_one_with_remover(
            &store,
            &scratch.root,
            &job,
            b"ours",
            &options,
            |_, _, _| Err(ErrorKind::PermissionDenied.into()),
        );
        let status = || {
            store
                .load_materialization_job(&job.job_id)
                .unwrap()
                .unwrap()
                .status
        };
        assert_eq!(status(), JobStatus::Pending);
        assert!(result.is_err());
        assert_eq!(
            materialize_secret_one(&store, &scratch.root, &job, b"ours", &options).unwrap(),
            JobOutcome::Conflict
        );
        assert_eq!(status(), JobStatus::Conflict);
        assert_eq!(std::fs::read(&target).unwrap(), b"external");
        assert!(!temp_sibling(&target, &job.job_id).exists());
    }

    #[test]
    fn secret_conflict_retries_transient_removal_before_finishing() {
        let scratch = Scratch::new("secret-conflict-remove");
        let target = scratch.root.join(".env");
        let (store, job) = prepare_secret_job(&scratch, "secret-mat_conflict-remove", ".env");
        let calls = AtomicUsize::new(0);
        let outcome = materialize_secret_one_with_remover(
            &store,
            &scratch.root,
            &job,
            b"SECRET=plaintext\n",
            &MaterializeOptions {
                faults: &ConflictFault {
                    target: target.clone(),
                },
                ..options(2, &StdReplacer)
            },
            |parent, name, path| {
                if calls.fetch_add(1, Ordering::Relaxed) == 0 {
                    return Err(ErrorKind::PermissionDenied.into());
                }
                parent.remove_file(name, path)
            },
        )
        .expect("conflict is a terminal outcome");

        assert_eq!(outcome, JobOutcome::Conflict);
        assert_eq!(calls.load(Ordering::Relaxed), 2);
        assert_eq!(
            std::fs::read(&target).expect("read external target"),
            b"EXTERNAL=newer\n"
        );
        assert!(!temp_sibling(&target, &job.job_id).exists());
    }

    #[test]
    fn staged_job_lookup_reuses_hashed_job_across_repeated_suffixes() {
        let scratch = Scratch::new("staged-hashed-reuse");
        let mut store = EngineStore::open(&scratch.db(), 1).expect("open store");
        let long_job_id = format!("ydoc-mat_{}", "a".repeat(MAX_SPELLED_JOB_ID + 16));
        enqueue_write_job(&mut store, &long_job_id, "note.md", b"staged-content", 10);

        let staging = scratch.root.join(STAGING_DIR);
        std::fs::create_dir_all(&staging).expect("create staging dir");
        let first = staged_name(&long_job_id, 0);
        let second = staged_name(&long_job_id, 1);
        assert!(first.starts_with('h'), "long job id must hash");
        std::fs::write(staging.join(&first), b"first").expect("write staged 0");
        std::fs::write(staging.join(&second), b"second").expect("write staged 1");

        let mut found = rowless_all(&store, &scratch.root).expect("scan rowless staged");
        found.sort_by(|left, right| left.name.cmp(&right.name));
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].name, first);
        assert_eq!(found[1].name, second);
        assert_eq!(found[0].job_id, long_job_id);
        assert_eq!(found[1].job_id, long_job_id);
        assert_eq!(
            found[0].job.as_ref().map(|job| job.job_id.as_str()),
            Some(long_job_id.as_str())
        );
        assert_eq!(
            found[1].job.as_ref().map(|job| job.job_id.as_str()),
            Some(long_job_id.as_str())
        );
    }
}

#[cfg(test)]
#[path = "materialize/retention_tests.rs"]
mod retention_tests;

#[cfg(all(test, windows))]
#[path = "materialize/staged_dacl_tests.rs"]
mod staged_dacl_tests;

#[cfg(test)]
#[path = "materialize/prepared_tests.rs"]
mod prepared_tests;
