//! Reconcile: turn a scan diff into a **capture plan** (which files to ingest,
//! which to retire), and own the watcher **dirty-generation** state machine.
//!
//! This module produces the plan; actual materialization/capture into the
//! domain is a thin downstream call. These invariants live here:
//!
//! - **Prepare, apply, then acknowledge.** A reconcile only prepares a bounded
//!   plan. [`crate::capture`] applies its operations one at a time, then calls
//!   the controller acknowledgement with successful paths. The generation and
//!   manifest never advance past a failed/unapplied path.
//! - **Cancellation leaves consistent, resumable state.** A cancelled scan
//!   produces no plan, so generation, manifest, and dirty remain untouched.
//! - **Dirty coalesces but never drops a change.** A watcher overflow (or any
//!   uncertainty) sets the single dirty flag; many events coalesce to one
//!   pending rescan, but the flag is cleared only by a completed apply/ack, so
//!   evidence of a change is never lost.

use crate::diff::{ManifestEntry, ScanDiff, ScanManifest, diff_scans, gone_untracked};
use crate::error::FilesError;
use crate::folder_names::{RespelledFolder, joined, only_respells};
use crate::identity::FileIdentity;
use crate::scan::{FileEntry, ScanListing, ScanOutcome, Scanner, ScopedScanOutcome};
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use tokio_util::sync::CancellationToken;

/// Identical degraded observations are retried this many times before the
/// controller quarantines them and stops self-forcing immediate full scans.
pub const DEGRADED_RESCAN_BACKOFF: usize = 3;
/// Maximum number of degraded paths retained for diagnostics/quarantine.
pub const MAX_QUARANTINED_PATHS: usize = 256;

/// A monotonically increasing scan generation. Generation 0 is the pre-scan
/// baseline; each completed apply/ack increments it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Default)]
pub struct ScanGeneration(pub u64);

impl ScanGeneration {
    fn next(self) -> ScanGeneration {
        // A scan generation cannot realistically overflow u64; saturate rather
        // than wrap so a pathological run degrades safely instead of aliasing.
        ScanGeneration(self.0.saturating_add(1))
    }
}

/// Why a file is being ingested.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngestReason {
    Added,
    Changed,
}

/// One capture operation in a reconcile plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureOp {
    /// Ingest (capture) a file's current content.
    Ingest {
        path: String,
        size: u64,
        sha256: String,
        /// The mtime the manifest may pair with `sha256` at acknowledgement,
        /// already passed through [`recordable_mtime_ms`]; `0` means no
        /// trustworthy pairing (the next scan re-hashes this path once). Never
        /// sent to the sink — the receipt protocol is untouched.
        mtime_ms: i64,
        media_type: &'static str,
        reason: IngestReason,
    },
    /// Retire a tracked file that is gone from disk.
    Retire { path: String },
}

impl CaptureOp {
    /// The workspace-relative path this op targets (for deterministic ordering).
    pub fn path(&self) -> &str {
        match self {
            CaptureOp::Ingest { path, .. } | CaptureOp::Retire { path } => path,
        }
    }
}

/// Whether a path is a folder marker, by the collision key the relay uses, so
/// every spelling the relay treats as a marker carries the same ordering.
pub fn is_access_marker(path: &str) -> bool {
    path.rsplit('/')
        .next()
        .is_some_and(|name| crate::floor::collision_key(name) == ".dohc-access")
}

/// Stable sort key for file steps before they receive relay journal positions.
pub fn marker_step_order(path: &str, deleting: bool) -> (u8, usize) {
    if !is_access_marker(path) {
        return (1, 0);
    }
    let depth = path.bytes().filter(|&byte| byte == b'/').count();
    if deleting {
        (2, usize::MAX - depth)
    } else {
        (0, depth)
    }
}

/// The spelling a respelled path's file is stored under now, and the bytes
/// the scan found there.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Respelling {
    pub path: String,
    pub sha256: String,
    /// The bytes capture last saw under the old spelling. `None` when it saw
    /// none, or when several old spellings now reach this one file, so none of
    /// them alone is the file.
    pub seen_sha256: Option<String>,
}

/// A reconcile plan: the ordered capture ops plus the generation transition.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconcilePlan {
    pub from_generation: ScanGeneration,
    pub to_generation: ScanGeneration,
    pub ops: Vec<CaptureOp>,
    /// Previously-tracked paths that are still on disk but whose content the
    /// scan did not read: over the size cap, or evicted by a cloud provider.
    /// A distinct, no-op disposition: not an `Ingest` (not re-hashed),
    /// never a `Retire` (the file exists). The engine keeps them tracked at
    /// their last-known-good content. Surfaced for
    /// materialization so it can leave these files untouched.
    pub retained_unread: Vec<String>,
    /// Missing paths retained because a scan failure or final lstat result did
    /// not prove absence. Their prior manifest entries remain last-known-good.
    pub unconfirmed_removed: Vec<String>,
    /// Retires the plan's ingests respell, proven on disk: the old spelling
    /// still opens the file, which is stored under another spelling. Each
    /// names the ingest of that spelling.
    pub respelled_retires: BTreeMap<String, Respelling>,
    /// What each retired path held when capture last saw its file.
    pub removed_sha256: BTreeMap<String, String>,
    /// The files the scan found moved, as new path to old path. Each new
    /// path's ingest is followed at once by its old path's retire, and the
    /// two apply as one move.
    pub moves: BTreeMap<String, String>,
    /// Which file each ingested path named when the scan read it, for the
    /// ingests that have one. Acknowledgement records it beside the mtime.
    pub file_identities: BTreeMap<String, FileIdentity>,
    /// The pass saw one or more readability failures or an unconfirmed retire.
    /// Callers mirror TS `onCaptureOutcome({ok:false})` while still applying
    /// every independent safe operation.
    pub degraded: bool,
    /// Paths whose observation was degraded or whose absence was unconfirmed.
    /// They remain last-known-good and feed the bounded retry quarantine.
    pub degraded_paths: Vec<String>,
    /// Whether the plan was prepared because a dirty generation was pending.
    pub prepared_from_dirty: bool,
    /// Dirty epoch observed when this plan was prepared. An overflow arriving
    /// before acknowledgement increments the controller epoch, preventing this
    /// older receipt from clearing newer evidence.
    pub dirty_epoch: u64,
    /// See [`crate::ScanListing::respelled_folders`].
    pub respelled_folders: Vec<RespelledFolder>,
}

impl ReconcilePlan {
    /// Build a plan from a classified diff. Ops are sorted by path so the plan
    /// is deterministic and inspectable, except that a retire whose path an
    /// ingested path respells comes before every ingest. `stored_spelling`
    /// gives the spelling a retired path's file is stored under, when that is
    /// another one; the retire is respelled only when the plan ingests that
    /// exact path. Each of `moves`, new path to old path, puts the old
    /// path's retire right after the new path's ingest.
    #[allow(clippy::too_many_arguments)]
    fn from_diff(
        diff: ScanDiff,
        stored_spelling: impl Fn(&str) -> Option<String>,
        moves: BTreeMap<String, String>,
        from_generation: ScanGeneration,
        to_generation: ScanGeneration,
        prepared_from_dirty: bool,
        dirty_epoch: u64,
        degraded: bool,
        degraded_paths: Vec<String>,
    ) -> Self {
        let mut ops: Vec<CaptureOp> = Vec::with_capacity(diff.len());
        let file_identities = diff
            .added
            .iter()
            .chain(&diff.changed)
            .filter_map(|file| Some((file.path.clone(), file.file_identity?)))
            .collect();
        for file in diff.added {
            ops.push(CaptureOp::Ingest {
                path: file.path,
                size: file.size,
                sha256: file.sha256,
                mtime_ms: file.mtime_ms,
                media_type: file.media_type,
                reason: IngestReason::Added,
            });
        }
        for file in diff.changed {
            ops.push(CaptureOp::Ingest {
                path: file.path,
                size: file.size,
                sha256: file.sha256,
                mtime_ms: file.mtime_ms,
                media_type: file.media_type,
                reason: IngestReason::Changed,
            });
        }
        for path in diff.removed {
            ops.push(CaptureOp::Retire { path });
        }
        ops.sort_by(|a, b| a.path().cmp(b.path()));
        ops.sort_by_key(|op| marker_step_order(op.path(), matches!(op, CaptureOp::Retire { .. })));
        // A rename that changes only case or Unicode normalization retires the
        // old spelling first. A peer on a disk that ignores case then deletes
        // the old file before it writes the new one, never the new one after.
        let key = crate::floor::path_collision_key;
        let retired: BTreeSet<String> = ops
            .iter()
            .filter_map(|op| match op {
                CaptureOp::Retire { path } => Some(key(path)),
                CaptureOp::Ingest { .. } => None,
            })
            .collect();
        let paired: BTreeSet<String> = if retired.is_empty() {
            BTreeSet::new()
        } else {
            ops.iter()
                .filter_map(|op| match op {
                    CaptureOp::Ingest { path, .. } => Some(key(path)),
                    CaptureOp::Retire { .. } => None,
                })
                .filter(|path| retired.contains(path))
                .collect()
        };
        let mut respelled_retires = BTreeMap::new();
        if !paired.is_empty() {
            ops.sort_by_key(
                |op| !matches!(op, CaptureOp::Retire { path } if paired.contains(&key(path))),
            );
            let ingests: BTreeMap<&str, &str> = ops
                .iter()
                .filter_map(|op| match op {
                    CaptureOp::Ingest { path, sha256, .. } if paired.contains(&key(path)) => {
                        Some((path.as_str(), sha256.as_str()))
                    }
                    _ => None,
                })
                .collect();
            for op in &ops {
                let CaptureOp::Retire { path } = op else {
                    break;
                };
                if let Some(stored) = stored_spelling(path)
                    && let Some(sha256) = ingests.get(stored.as_str())
                {
                    let sha256 = (*sha256).to_owned();
                    respelled_retires.insert(
                        path.clone(),
                        Respelling {
                            path: stored,
                            sha256,
                            seen_sha256: None,
                        },
                    );
                }
            }
        }
        // A move happens where its new path's ingest sorts, and its old
        // path's retire goes with it, so a fallback still adds then deletes.
        let ingests: BTreeSet<&str> = ops
            .iter()
            .filter(|op| matches!(op, CaptureOp::Ingest { .. }))
            .map(CaptureOp::path)
            .collect();
        let moves: BTreeMap<String, String> = moves
            .into_iter()
            .filter(|(to, from)| {
                ingests.contains(to.as_str())
                    && !ingests.contains(from.as_str())
                    && !respelled_retires.contains_key(from)
            })
            .collect();
        if !moves.is_empty() {
            let froms: BTreeSet<&str> = moves.values().map(String::as_str).collect();
            let (retires, rest): (Vec<_>, Vec<_>) = ops.into_iter().partition(
                |op| matches!(op, CaptureOp::Retire { path } if froms.contains(path.as_str())),
            );
            let mut retires: BTreeMap<String, CaptureOp> = retires
                .into_iter()
                .map(|op| (op.path().to_owned(), op))
                .collect();
            ops = Vec::with_capacity(rest.len() + retires.len());
            for op in rest {
                let from = match &op {
                    CaptureOp::Ingest { path, .. } => moves.get(path),
                    CaptureOp::Retire { .. } => None,
                };
                let retire = from.and_then(|from| retires.remove(from));
                ops.push(op);
                ops.extend(retire);
            }
            ops.extend(retires.into_values());
        }
        ReconcilePlan {
            from_generation,
            to_generation,
            ops,
            retained_unread: diff.retained_unread,
            unconfirmed_removed: diff.unconfirmed_removed,
            respelled_retires,
            removed_sha256: BTreeMap::new(),
            moves,
            file_identities,
            degraded,
            degraded_paths,
            prepared_from_dirty,
            dirty_epoch,
            respelled_folders: Vec::new(),
        }
    }

    /// The number of ops.
    pub fn len(&self) -> usize {
        self.ops.len()
    }

    /// Whether the plan has no actionable ops (retained-unread is a no-op
    /// disposition and does not count here).
    pub fn is_empty(&self) -> bool {
        self.ops.is_empty()
    }
}

/// The outcome of a reconcile.
#[derive(Debug)]
pub enum ReconcileRun {
    /// The scan completed and produced a prepared plan. No generation or
    /// manifest state advances until capture applies and acknowledges it.
    Completed(Box<ReconcilePlan>),
    /// The scan was cancelled mid-way. Nothing was committed: the generation
    /// and manifest are unchanged and the dirty flag is preserved, so the next
    /// reconcile completes the work. No partial capture.
    Cancelled,
    /// [`ReconcileController::reconcile_if_dirty`] found nothing dirty; disk and
    /// engine are already converged and no scan was run.
    Converged,
}

fn include_disk_markers(
    root: &Path,
    listing: &ScanListing,
    diff: &mut ScanDiff,
    bounds: &crate::ScanBounds,
    token: &CancellationToken,
) -> Result<bool, FilesError> {
    let mut visited = BTreeSet::new();
    let mut missing = Vec::new();
    for added in &diff.added {
        let folders = Path::new(&added.path).ancestors().skip(1);
        for folder in folders.take_while(|folder| visited.insert((*folder).to_owned())) {
            let dir = root.join(folder);
            let entries = match std::fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(err)
                    if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) =>
                {
                    continue;
                }
                Err(err) => return Err(FilesError::scan_io(&dir, folder.to_string_lossy(), &err)),
            };
            for entry in entries {
                if token.is_cancelled() {
                    return Ok(false);
                }
                let io =
                    |err: std::io::Error| FilesError::scan_io(&dir, folder.to_string_lossy(), &err);
                let entry = entry.map_err(io)?;
                let name = entry.file_name();
                let Some(name) = name.to_str().filter(|name| is_access_marker(name)) else {
                    continue;
                };
                let path = folder.join(name).to_string_lossy().replace('\\', "/");
                if !entry.file_type().map_err(io)?.is_file()
                    || listing
                        .files
                        .binary_search_by(|file| file.path.cmp(&path))
                        .is_ok()
                {
                    continue;
                }
                // The sink reads the bytes and returns the captured identity.
                missing.push(FileEntry {
                    path,
                    size: 0,
                    mtime_ms: 0,
                    sha256: String::new(),
                    media_type: "text/plain",
                    file_identity: None,
                });
                if diff.len() + missing.len() > bounds.max_diff_entries {
                    return Err(FilesError::DiffTooLarge {
                        cap: bounds.max_diff_entries,
                    });
                }
            }
        }
    }
    diff.added.extend(missing);
    Ok(!token.is_cancelled())
}

/// Final destructive-retire guard. Production uses `symlink_metadata` (lstat,
/// never stat) to distinguish a path gone as a regular file (retire) from a
/// regular-file reappearance or an indeterminate error (retain). The trait
/// keeps all three outcomes directly testable on every platform.
pub trait AbsenceProbe: Send + Sync {
    /// True when the tracked regular file at `relative` under `root` is
    /// confirmed gone, including when a non-regular entry now occupies its
    /// path or the file found there is stored under another spelling. False
    /// retains on either a regular-file reappearance or an indeterminate
    /// probe error.
    fn confirms_absent(&self, root: &Path, relative: &str) -> bool;
}

/// Production probe: gone/non-regular retires; regular or indeterminate retains.
#[derive(Debug, Clone, Copy, Default)]
pub struct StdAbsenceProbe;

impl AbsenceProbe for StdAbsenceProbe {
    fn confirms_absent(&self, root: &Path, relative: &str) -> bool {
        let Some(absolute) = absolute_path(root, relative) else {
            return false;
        };
        match std::fs::symlink_metadata(absolute) {
            Err(err) if matches!(err.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
                true
            }
            // The scanner tracks regular files only. A directory, symlink, or
            // other non-regular replacement confirms that tracked file gone.
            Ok(metadata) => {
                !metadata.file_type().is_file() || stored_under_other_spelling(root, relative)
            }
            // Permission, lock, sharing, and other errors cannot prove the
            // regular file gone, so retain its last-known-good state.
            Err(_) => false,
        }
    }
}

/// Whether `relative` reaches an entry under `root` only through another
/// stored spelling of its file name. APFS ignores case and Unicode
/// normalization; NTFS ignores case. A lookup of `notes.md` can therefore
/// find a file renamed to `Notes.md`. The stored spelling shows that
/// `relative` itself is gone. A symlink is never another spelling, and a
/// folder's other spelling proves nothing by itself: a scan lists the files
/// below it under History's name for it (see [`crate::folder_names`]).
pub fn stored_under_other_spelling(root: &Path, relative: &str) -> bool {
    stored_spelling(root, relative).is_some()
}

/// `relative` with the file name its entry is stored under, when that differs
/// from its own only in case or Unicode normalization. See
/// [`stored_under_other_spelling`]. NTFS keeps normalization forms distinct.
pub fn stored_spelling(root: &Path, relative: &str) -> Option<String> {
    let root = root.canonicalize().ok()?;
    stored_spelling_in(&root, relative)
}

pub(crate) fn stored_spelling_in(root: &Path, relative: &str) -> Option<String> {
    let path = root.join(relative);
    let stored = disk_spelling_in(root, &path).ok()??;
    let (folder, name) = relative.rsplit_once('/').unwrap_or(("", relative));
    let (stored_folder, stored_name) = stored.rsplit_once('/').unwrap_or(("", &stored));
    let respelled = name != stored_name
        && crate::floor::fold_segment(name) == crate::floor::fold_segment(stored_name)
        && std::fs::symlink_metadata(&path).is_ok_and(|entry| !entry.file_type().is_symlink())
        && only_respells(root, folder, stored_folder);
    respelled.then(|| joined(folder, stored_name))
}

/// The path below `root` that `relative` reaches, spelled as the disk stores
/// each name, with links resolved. `None` when nothing can be reached there or
/// the path leaves `root`. An error when the entry is there but the disk can't
/// say which name it stores.
pub fn disk_spelling(root: &Path, relative: &str) -> std::io::Result<Option<String>> {
    let Ok(root) = root.canonicalize() else {
        return Ok(None);
    };
    disk_spelling_in(&root, &root.join(relative))
}

/// Exact spelling checks for one page of writes. Only requested names are
/// retained, regardless of how many siblings a directory contains.
#[derive(Default)]
pub struct PageDiskSpellings {
    #[cfg(unix)]
    folders: BTreeMap<PathBuf, PageFolder>,
}

impl PageDiskSpellings {
    pub fn new(_paths: &[&String]) -> Self {
        #[cfg(not(unix))]
        {
            Self::default()
        }
        #[cfg(unix)]
        {
            let mut page = Self::default();
            for path in _paths {
                let mut folder = PathBuf::new();
                for component in Path::new(path).components() {
                    let name = component.as_os_str();
                    page.folders
                        .entry(folder.clone())
                        .or_default()
                        .requested
                        .insert(name.to_owned());
                    folder.push(name);
                }
            }
            page
        }
    }

    /// Only an exact, current hit can bypass alias resolution. Recheck
    /// containment and every component even when a sibling was just seen.
    pub fn matches(&self, root: &Path, relative: &str) -> bool {
        let Ok(root) = root.canonicalize() else {
            return false;
        };
        matches!(resolve_spelling(&root, &root.join(relative), Some(self)), Ok(Some(stored)) if stored == relative)
    }
}

#[cfg(unix)]
#[derive(Default)]
struct PageFolder {
    requested: BTreeSet<std::ffi::OsString>,
    listed: std::sync::OnceLock<Option<(FolderStamp, BTreeSet<std::ffi::OsString>)>>,
}

#[cfg(unix)]
type FolderStamp = (u64, u64, i64, i64, i64, i64);

#[cfg(unix)]
impl PageFolder {
    fn contains(&self, dir: &Path, name: &std::ffi::OsStr) -> bool {
        use std::os::unix::fs::MetadataExt;
        let stamp = || {
            let m = std::fs::symlink_metadata(dir).ok()?;
            m.is_dir().then(|| {
                (
                    m.dev(),
                    m.ino(),
                    m.mtime(),
                    m.mtime_nsec(),
                    m.ctime(),
                    m.ctime_nsec(),
                )
            })
        };
        let listed = self.listed.get_or_init(|| {
            let before = stamp()?;
            let mut names = BTreeSet::new();
            for entry in std::fs::read_dir(dir).ok()? {
                let entry = entry.ok()?.file_name();
                if self.requested.contains(&entry) {
                    names.insert(entry);
                }
            }
            Some((before, names))
        });
        matches!(listed, Some((before, names)) if names.contains(name) && Some(*before) == stamp())
    }
}

/// [`disk_spelling`] for an absolute `path`, below a canonical `root`. Windows
/// names each folder as the disk stores it. macOS does only on disks that can
/// tell it, and Linux keeps the spelling it was given, so on a folder that
/// ignores case, such as a Windows drive under WSL, `Notes.md` reaches `notes.md`
/// and keeps its own spelling. There each name comes from its folder.
pub(crate) fn disk_spelling_in(root: &Path, path: &Path) -> std::io::Result<Option<String>> {
    resolve_spelling(root, path, None)
}

fn resolve_spelling(
    root: &Path,
    path: &Path,
    _page: Option<&PageDiskSpellings>,
) -> std::io::Result<Option<String>> {
    let Ok(file) = path.canonicalize() else {
        return Ok(None);
    };
    let Ok(below) = file.strip_prefix(root) else {
        return Ok(None);
    };
    #[cfg(unix)]
    let mut lookup = root.to_path_buf();
    let mut names = Vec::new();
    for name in below.components() {
        #[cfg(unix)]
        let name = {
            let entries = _page.and_then(|page| page.folders.get(lookup.strip_prefix(root).ok()?));
            lookup.push(name);
            match stored_leaf_name(&lookup, entries) {
                Ok(name) => name,
                Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
                Err(error) => return Err(error),
            }
        };
        #[cfg(not(unix))]
        let name = name.as_os_str().to_owned();
        names.push(name.into_string().map_err(|_| {
            std::io::Error::new(ErrorKind::InvalidData, "stored name is not UTF-8")
        })?);
    }
    // Query the leaf's directory entry on Windows: a file handle's final path
    // need not name the hard link we looked up. Folders cannot be hard-linked.
    #[cfg(windows)]
    if let Some(leaf) = names.last_mut() {
        let name = match dohc_windows_files::stored_leaf_name(path) {
            Ok(name) => name,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        *leaf = name
            .into_string()
            .map_err(|_| std::io::Error::new(ErrorKind::InvalidData, "stored name is not UTF-8"))?;
    }
    Ok(Some(names.join("/")))
}

/// Whether `a` and `b` below `root` may reach one directory entry, as two
/// spellings do on a disk that ignores case. When the disk can't say which
/// name one of them is stored under, they may, unless they reach different
/// files.
pub fn may_share_entry(root: &Path, a: &str, b: &str) -> bool {
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    may_share_entry_in(&root, &root.join(a), &root.join(b))
}

pub(crate) fn may_share_entry_in(root: &Path, a: &Path, b: &Path) -> bool {
    match (disk_spelling_in(root, a), disk_spelling_in(root, b)) {
        (Ok(None), _) | (_, Ok(None)) => false,
        (Ok(Some(a)), Ok(Some(b))) => a == b,
        _ => match (file_id::get_file_id(a), file_id::get_file_id(b)) {
            (Ok(a), Ok(b)) => a == b,
            _ => true,
        },
    }
}

/// The name `path`'s folder stores its entry under. A folder that can be
/// searched but not listed gives an error, except on macOS, where
/// `canonicalize` already gave the stored name.
#[cfg(unix)]
fn stored_leaf_name(path: &Path, page: Option<&PageFolder>) -> std::io::Result<std::ffi::OsString> {
    use std::os::unix::fs::MetadataExt;
    let (Some(folder), Some(leaf)) = (path.parent(), path.file_name()) else {
        return Err(ErrorKind::InvalidInput.into());
    };
    let file = std::fs::symlink_metadata(path)?;
    if !file.is_symlink() && page.is_some_and(|entries| entries.contains(folder, leaf)) {
        return Ok(leaf.to_owned());
    }
    let names = std::fs::read_dir(folder).and_then(|entries| {
        entries
            .map(|entry| entry.map(|entry| entry.file_name()))
            .collect::<std::io::Result<Vec<_>>>()
    });
    let names = match names {
        Ok(names) => names,
        Err(_) if cfg!(target_os = "macos") => return Ok(leaf.to_owned()),
        Err(error) => return Err(error),
    };
    let folded = leaf.to_str().map(crate::floor::fold_segment);
    stored_name_among(
        leaf,
        names,
        |name| folded.is_some() && name.to_str().map(crate::floor::fold_segment) == folded,
        |name| {
            std::fs::symlink_metadata(folder.join(name))
                .is_ok_and(|entry| (entry.dev(), entry.ino()) == (file.dev(), file.ino()))
        },
    )
}

/// Of a folder's `names`, the one a lookup of `leaf` reached: `leaf` itself
/// when the folder lists it, or else the one name that is the same file.
/// Names that fold like `leaf` come first, so a hard link under an unrelated
/// name doesn't count. Two names that both could be it are an error, never a
/// guess.
#[cfg(any(unix, test))]
fn stored_name_among(
    leaf: &std::ffi::OsStr,
    names: Vec<std::ffi::OsString>,
    folds_like_leaf: impl Fn(&std::ffi::OsStr) -> bool,
    same_file: impl Fn(&std::ffi::OsStr) -> bool,
) -> std::io::Result<std::ffi::OsString> {
    if names.iter().any(|name| name == leaf) {
        return Ok(leaf.to_owned());
    }
    let (like, other): (Vec<_>, Vec<_>) = names.into_iter().partition(|name| folds_like_leaf(name));
    for group in [like, other] {
        let mut same = group.into_iter().filter(|name| same_file(name));
        if let Some(name) = same.next() {
            return match same.next() {
                None => Ok(name),
                Some(_) => Err(std::io::Error::other(
                    "two names in one folder reach this file",
                )),
            };
        }
    }
    Err(ErrorKind::NotFound.into())
}

/// Owns the reconcile state: the last committed manifest, the current scan
/// generation, and the dirty flag. This is the actor-native home of the
/// watcher/reconcile generation.
#[derive(Debug)]
pub struct ReconcileController {
    manifest: ScanManifest,
    generation: ScanGeneration,
    dirty: bool,
    dirty_epoch: u64,
    full_dirty: bool,
    full_dirty_epoch: u64,
    dirty_paths: BTreeMap<String, u64>,
    has_completed_full_baseline: bool,
    has_hard_linked_files: bool,
    outstanding: bool,
    outstanding_scoped: bool,
    scoped_scans: u64,
    full_scans: u64,
    /// A pass has read only the files a pull wrote since the last full scan.
    /// See [`Self::rescan_if_owed`].
    full_scan_owed: bool,
    /// Files the last full scan skipped that aren't in `oversized`. Both count
    /// toward its file limit.
    skipped_files: usize,
    degraded_signature: Option<u64>,
    degraded_epoch: u64,
    identical_degraded_count: usize,
    quarantined_paths: Vec<String>,
    deferred_paths: Vec<String>,
    /// Paths whose record may exist, tracked by the manifest or not. A scan
    /// that finds an untracked one's file gone plans its retire.
    retire_candidates: BTreeSet<String>,
    /// Acknowledged non-owned paths still too large for either capture format.
    /// Never persisted or used as a source of content or stat hints.
    oversized: BTreeSet<String>,
    /// Folded collision keys across `manifest`, `retire_candidates`, and
    /// `oversized`, refcounted so scoped checks catch case/NFC variants in O(1).
    collision_counts: BTreeMap<String, usize>,
    /// Folded ancestor folder keys across `manifest`, `retire_candidates`, and
    /// `oversized`, refcounted so folder renames/deletes escalate in O(1).
    folder_collision_counts: BTreeMap<String, usize>,
    /// Tracked non-marker manifest paths with `mtime_ms == 0`, mapped to the
    /// earliest timestamp (`ms`) when their own 2 s racy-write fence expires
    /// (`raw_mtime + MTIME_GRANULARITY_MARGIN_MS`, or `0` for rehydrated
    /// entries). Entries with unstable reads (`raw == 0`) or that land in
    /// `listing.skipped` (evicted/over-cap) are removed so they never loop
    /// full scans; future-dated entries stay quiescent until their own
    /// `raw_mtime + 2 s` actually arrives.
    unpaired_paths: BTreeMap<String, i64>,
    /// Observed per-path fence-expiry deadlines for the currently outstanding
    /// plan's clamped (`mtime_ms == 0`) files, preserved across acknowledgement
    /// so slow acks never push a changed file's 2 s fence past its observed
    /// `raw_mtime + MTIME_GRANULARITY_MARGIN_MS`.
    pending_unpaired_deadlines: BTreeMap<String, Option<i64>>,
    /// Moves whenever an entry's (size, sha256, mtime, file identity) may
    /// have changed, so a reader of [`Self::stat_hints`] can skip an unchanged
    /// manifest without copying it.
    manifest_revision: u64,
    /// Where [`Self::fill_file_identities`] resumes.
    identity_fill: IdentityFill,
}

/// Where the identity fill resumes in the manifest's path order.
#[derive(Debug, Clone, Default)]
enum IdentityFill {
    #[default]
    Start,
    From(String),
    Done,
}

/// One manifest entry a scan matched on disk. A later scan may reuse its hash
/// when it has the mtime the scan observed with that hash, past the racy-write
/// fence; `0` is none. The identity of the file it read comes with the mtime,
/// when known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StatHintEntry {
    pub path: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub sha256: String,
    pub file_identity: Option<FileIdentity>,
}

impl Default for ReconcileController {
    fn default() -> Self {
        ReconcileController::new()
    }
}

impl ReconcileController {
    /// A fresh controller. It starts **dirty**: no scan has established a
    /// baseline yet, so the first reconcile must be a full rescan.
    pub fn new() -> Self {
        ReconcileController {
            manifest: ScanManifest::empty(),
            oversized: BTreeSet::new(),
            generation: ScanGeneration::default(),
            dirty: true,
            dirty_epoch: 1,
            full_dirty: true,
            full_dirty_epoch: 1,
            dirty_paths: BTreeMap::new(),
            has_completed_full_baseline: false,
            has_hard_linked_files: false,
            outstanding: false,
            outstanding_scoped: false,
            scoped_scans: 0,
            full_scans: 0,
            full_scan_owed: false,
            skipped_files: 0,
            degraded_signature: None,
            degraded_epoch: 0,
            identical_degraded_count: 0,
            quarantined_paths: Vec::new(),
            deferred_paths: Vec::new(),
            retire_candidates: BTreeSet::new(),
            collision_counts: BTreeMap::new(),
            folder_collision_counts: BTreeMap::new(),
            unpaired_paths: BTreeMap::new(),
            pending_unpaired_deadlines: BTreeMap::new(),
            manifest_revision: 0,
            identity_fill: IdentityFill::Start,
        }
    }

    /// A controller seeded with a manifest recovered from a process restart
    /// (manifest rehydration), rather than the empty
    /// baseline [`ReconcileController::new`] starts from. Without this, every
    /// restart treats every already-tracked, unchanged file as freshly
    /// `Added` — safe (capture is a content-equality no-op downstream) but
    /// wasteful, and it loses the `Added`-vs-`Changed` distinction. Seeding
    /// the manifest lets the first post-restart reconcile report only the
    /// changes that actually happened while the process was down.
    ///
    /// Still starts **dirty**, same as [`ReconcileController::new`]: a
    /// rehydrated manifest is a last-known-good snapshot, not proof the disk
    /// still matches it, so the mandatory post-restart full reconcile is
    /// never skipped.
    ///
    /// Entries the path floor now excludes are dropped. A `.DS_Store`
    /// captured before the floor named it can never be listed again, and the
    /// file still on disk would otherwise hold every pass degraded.
    ///
    /// Building the seed `ScanManifest` from the domain's own captured-file
    /// records (rather than a caller-supplied one, as here) is a deliberate
    /// follow-up: this crate does not depend on the domain layer (see
    /// `capture.rs`), so the actual rehydration SOURCE lives above this
    /// primitive.
    pub fn rehydrated(mut manifest: ScanManifest, generation: ScanGeneration) -> Self {
        manifest.drop_excluded();
        let mut controller = ReconcileController {
            manifest,
            generation,
            oversized: BTreeSet::new(),
            dirty: true,
            dirty_epoch: 1,
            full_dirty: true,
            full_dirty_epoch: 1,
            dirty_paths: BTreeMap::new(),
            has_completed_full_baseline: false,
            has_hard_linked_files: false,
            outstanding: false,
            outstanding_scoped: false,
            scoped_scans: 0,
            full_scans: 0,
            full_scan_owed: false,
            skipped_files: 0,
            degraded_signature: None,
            degraded_epoch: 0,
            identical_degraded_count: 0,
            quarantined_paths: Vec::new(),
            deferred_paths: Vec::new(),
            retire_candidates: BTreeSet::new(),
            collision_counts: BTreeMap::new(),
            folder_collision_counts: BTreeMap::new(),
            unpaired_paths: BTreeMap::new(),
            pending_unpaired_deadlines: BTreeMap::new(),
            manifest_revision: 0,
            identity_fill: IdentityFill::Start,
        };
        let seeded: Vec<(String, bool)> = controller
            .manifest
            .iter()
            .map(|(path, entry)| (path.clone(), entry.mtime_ms == 0 && !is_access_marker(path)))
            .collect();
        for (path, unpaired) in seeded {
            controller.track_collision_path(&path);
            if unpaired {
                controller.unpaired_paths.insert(path, 0);
            }
        }
        controller
    }

    /// The current committed generation.
    pub fn generation(&self) -> ScanGeneration {
        self.generation
    }

    /// Whether a full rescan is pending.
    pub fn is_dirty(&self) -> bool {
        self.dirty
    }

    /// Number of files in the last committed manifest.
    pub fn tracked_len(&self) -> usize {
        self.manifest.len()
    }

    /// Number of scoped single-link regular-file scans prepared by this controller.
    pub fn scoped_scan_count(&self) -> u64 {
        self.scoped_scans
    }

    /// Number of full workspace scans prepared by this controller.
    pub fn full_scan_count(&self) -> u64 {
        self.full_scans
    }

    /// The revision of the manifest's stat pairings. See [`Self::stat_hints`].
    pub fn manifest_revision(&self) -> u64 {
        self.manifest_revision
    }

    /// Every manifest entry whose bytes a scan matched on disk, in path
    /// order. One whose file had not settled yet has no mtime pairing
    /// (`mtime_ms == 0`), so a later scan can't reuse its hash. An entry
    /// seeded with no time is left out until a scan matches it, and can then
    /// join without moving [`Self::manifest_revision`].
    pub fn stat_hints(&self) -> Vec<StatHintEntry> {
        self.manifest
            .iter()
            .filter(|(path, entry)| {
                entry.mtime_ms > 0
                    || self
                        .unpaired_paths
                        .get(*path)
                        .is_some_and(|settle_at| *settle_at > 0)
            })
            .map(|(path, entry)| StatHintEntry {
                path: path.clone(),
                size: entry.size,
                mtime_ms: entry.mtime_ms,
                sha256: entry.sha256.clone(),
                file_identity: entry.file_identity,
            })
            .collect()
    }

    /// Read the identity of each settled file the manifest names, at most
    /// `limit` files per call, resuming in path order where the last call
    /// stopped. Each read is of the file's metadata: [`FileIdentity::of_regular_file`]
    /// follows no link to the file and opens no content. The identity is
    /// recorded only while the file's size and mtime still equal the
    /// entry's, so the four still describe one observation. One recorded
    /// already is replaced when it names another file, such as a copy put
    /// back where a moved file was. After one pass through the manifest,
    /// later calls do nothing. Returns whether files remain.
    ///
    /// Windows needs this: its scan reads no file IDs from the folder
    /// listing, so a file whose hash the opening scan reused from the stat
    /// hints keeps the identity remembered with them, or none, until
    /// something reads it.
    pub fn fill_file_identities(&mut self, root: &Path, limit: usize) -> bool {
        debug_assert!(limit > 0, "a fill that reads nothing never finishes");
        if matches!(self.identity_fill, IdentityFill::Done) {
            return false;
        }
        // A root that can't be opened now is tried again on the next call.
        let Some(root) = FileIdentity::resolve_root(root) else {
            return true;
        };
        let from = match std::mem::replace(&mut self.identity_fill, IdentityFill::Done) {
            IdentityFill::Done => return false,
            IdentityFill::Start => std::ops::Bound::Unbounded,
            IdentityFill::From(path) => std::ops::Bound::Included(path),
        };
        let mut read = 0;
        let mut filled = false;
        for (path, entry) in self.manifest.range_mut(from) {
            if entry.mtime_ms <= 0 {
                continue;
            }
            if read == limit {
                self.identity_fill = IdentityFill::From(path.clone());
                break;
            }
            read += 1;
            let mut file = root.to_path_buf();
            file.extend(path.split('/'));
            if let Some((identity, size, mtime_ms)) = FileIdentity::of_regular_file(&file)
                && size == entry.size
                && mtime_ms == entry.mtime_ms
                && entry.file_identity != Some(identity)
            {
                entry.file_identity = Some(identity);
                filled = true;
            }
        }
        if filled {
            self.manifest_revision = self.manifest_revision.wrapping_add(1);
        }
        !matches!(self.identity_fill, IdentityFill::Done)
    }

    /// Whether the committed manifest still tracks an exact normalized path.
    pub fn tracks_path(&self, path: &str) -> bool {
        self.manifest.get(path).is_some()
    }

    /// Paths the last acknowledged run deferred to a live document session.
    /// Every full scan offers them again until one captures or retires them.
    pub fn deferred_paths(&self) -> &[String] {
        &self.deferred_paths
    }

    /// Bounded last-known degraded paths retained by the retry quarantine.
    pub fn quarantined_paths(&self) -> &[String] {
        &self.quarantined_paths
    }

    /// Mark the generation dirty — a watcher overflow / uncertainty signal.
    /// Coalesces: repeated calls collapse to one pending rescan. Never drops
    /// evidence of a change: the flag is cleared only by a completed apply/ack.
    pub fn mark_dirty(&mut self) {
        self.dirty_epoch = self.dirty_epoch.saturating_add(1);
        self.full_dirty = true;
        self.full_dirty_epoch = self.dirty_epoch;
        self.dirty_paths.clear();
        self.dirty = true;
    }

    /// Record a bounded set of workspace-relative path hints for scoped
    /// reconciliation. Always advances `dirty_epoch` and overwrites each path's
    /// epoch so a hint arriving during apply cannot be cleared by the older
    /// plan's acknowledgement. Exceeding [`crate::watch::MAX_SCOPED_WATCH_HINTS`]
    /// promotes cleanly to a full dirty rescan.
    pub fn mark_paths_dirty(&mut self, paths: impl IntoIterator<Item = String>) {
        let mut any = false;
        let mut promoted = false;
        let next_epoch = self.dirty_epoch.saturating_add(1);
        for path in paths {
            if path.is_empty() {
                continue;
            }
            any = true;
            if promoted {
                continue;
            }
            if !self.dirty_paths.contains_key(&path)
                && self.dirty_paths.len() >= crate::watch::MAX_SCOPED_WATCH_HINTS
            {
                promoted = true;
                continue;
            }
            self.dirty_paths.insert(path, next_epoch);
        }
        if !any {
            return;
        }
        self.dirty_epoch = next_epoch;
        if promoted {
            self.full_dirty = true;
            self.full_dirty_epoch = self.dirty_epoch;
            self.dirty_paths.clear();
        }
        self.dirty = self.full_dirty || !self.dirty_paths.is_empty();
    }

    /// Have the next pass read files dohc just wrote for a pull, without the
    /// rebuild that seeds every file from History. `written` maps each path
    /// to the hash of dohc's last write there, when no pass has seen it yet.
    ///
    /// Such a path is recorded as if the last pass had read that text, at a
    /// size no file has. The pass then reports the file as changed, never as
    /// added or as unchanged: the same text is dohc's own write, other text is
    /// an edit capture may claim, and a missing file is a delete.
    ///
    /// `others` are the other paths dohc wrote that no pass has seen, each with
    /// whether History has the file. One needs the rebuild when only the last
    /// pass or only History has it, because nothing says what it should hold.
    ///
    /// Returns false, with nothing changed, when a path needs the rebuild: one
    /// that decides what is captured, or a new one whose name or folder the
    /// tracked files don't already settle.
    pub fn expect_pulled(
        &mut self,
        written: BTreeMap<String, Option<String>>,
        others: &BTreeMap<String, bool>,
        max_files: usize,
    ) -> bool {
        if self.outstanding
            || !self.has_completed_full_baseline
            || others
                .iter()
                .any(|(path, in_history)| self.manifest.get(path).is_some() != *in_history)
        {
            return false;
        }
        let mut names = BTreeSet::new();
        let mut new_files = 0;
        for (path, sha256) in &written {
            let name = crate::floor::path_collision_key(path);
            if !is_valid_scoped_hint(path)
                || is_access_marker(path)
                || crate::floor::is_excluded_file(path)
                || self.folder_collision_counts.contains_key(&name)
            {
                return false;
            }
            if self.manifest.get(path).is_none() {
                let folder_tracked = path
                    .rsplit_once('/')
                    .is_none_or(|(folder, _)| self.manifest.has_folder(folder));
                if sha256.is_none() || !folder_tracked || self.collision_counts.contains_key(&name)
                {
                    return false;
                }
                new_files += 1;
            }
            if !names.insert(name) {
                return false;
            }
        }
        let known = self.manifest.len() + self.skipped_files + self.oversized.len();
        if known + new_files > max_files {
            return false;
        }
        for (path, sha256) in &written {
            if let Some(sha256) = sha256 {
                self.insert_manifest(
                    path.clone(),
                    ManifestEntry {
                        size: u64::MAX,
                        sha256: sha256.clone(),
                        mtime_ms: 0,
                        file_identity: None,
                    },
                    Some(0),
                );
                self.manifest_revision = self.manifest_revision.wrapping_add(1);
            }
        }
        self.mark_paths_dirty(written.into_keys());
        self.full_scan_owed = true;
        true
    }

    /// Ask for a full scan if the last look read only the files a pull wrote.
    /// An edit to any other file waits for the watcher to report it, so a step
    /// that must not overtake one asks first. The scan is owed until one has
    /// recorded all it found, or has given up on what is left for now. Returns
    /// whether it is owed.
    pub fn rescan_if_owed(&mut self) -> bool {
        if self.full_scan_owed {
            self.mark_dirty();
        }
        self.full_scan_owed
    }

    fn track_collision_path(&mut self, path: &str) {
        *self
            .collision_counts
            .entry(crate::floor::path_collision_key(path))
            .or_insert(0) += 1;
        for (index, _) in path.match_indices('/') {
            let ancestor = &path[..index];
            *self
                .folder_collision_counts
                .entry(crate::floor::path_collision_key(ancestor))
                .or_insert(0) += 1;
        }
    }

    fn untrack_collision_path(&mut self, path: &str) {
        let key = crate::floor::path_collision_key(path);
        if let Some(count) = self.collision_counts.get_mut(&key) {
            if *count <= 1 {
                self.collision_counts.remove(&key);
            } else {
                *count -= 1;
            }
        }
        for (index, _) in path.match_indices('/') {
            let ancestor_key = crate::floor::path_collision_key(&path[..index]);
            if let Some(count) = self.folder_collision_counts.get_mut(&ancestor_key) {
                if *count <= 1 {
                    self.folder_collision_counts.remove(&ancestor_key);
                } else {
                    *count -= 1;
                }
            }
        }
    }

    fn insert_manifest(
        &mut self,
        path: String,
        entry: ManifestEntry,
        unpaired_deadline: Option<i64>,
    ) {
        let was_present = self.manifest.get(&path).is_some();
        let unpaired = entry.mtime_ms == 0 && !is_access_marker(&path);
        self.manifest.insert(path.clone(), entry);
        if !was_present {
            self.track_collision_path(&path);
        }
        if let Some(settle_at) = unpaired_deadline.filter(|_| unpaired) {
            self.unpaired_paths.insert(path, settle_at);
        } else {
            self.unpaired_paths.remove(&path);
        }
    }

    fn remove_manifest(&mut self, path: &str) {
        if self.manifest.get(path).is_some() {
            self.manifest.remove(path);
            self.untrack_collision_path(path);
            self.unpaired_paths.remove(path);
        }
    }

    fn insert_retire_candidate(&mut self, path: String) -> bool {
        if self.retire_candidates.insert(path.clone()) {
            self.track_collision_path(&path);
            true
        } else {
            false
        }
    }

    fn remove_retire_candidate(&mut self, path: &str) {
        if self.retire_candidates.remove(path) {
            self.untrack_collision_path(path);
        }
    }

    fn insert_oversized(&mut self, path: String) {
        if self.oversized.insert(path.clone()) {
            self.track_collision_path(&path);
        }
    }

    fn replace_oversized(&mut self, next: BTreeSet<String>) {
        let old = std::mem::take(&mut self.oversized);
        for path in old {
            self.untrack_collision_path(&path);
        }
        for path in next {
            self.insert_oversized(path);
        }
    }

    /// Offer paths whose record may exist, such as a document a session
    /// settled before any scan saw its file. A path the manifest tracks stays
    /// a candidate in case capture later stops tracking it, as for a document
    /// grown past the size cap. A scan that finds an untracked candidate's file
    /// gone plans its retire; a file still there keeps its ordinary handling.
    /// Asks for that scan when an untracked path is new.
    pub fn offer_retire_candidates(&mut self, paths: impl IntoIterator<Item = String>) {
        let mut offered = false;
        let mut fresh = BTreeSet::new();
        for path in paths {
            if crate::floor::is_excluded_file(&path) {
                continue;
            }
            let untracked = self.manifest.get(&path).is_none();
            if untracked && !self.retire_candidates.contains(&path) {
                offered = true;
                if !self.oversized.is_empty() {
                    fresh.insert(crate::floor::path_collision_key(&path));
                }
            }
            self.insert_retire_candidate(path);
        }
        let removed_oversized = self.recheck_spellings(&fresh);
        if offered || removed_oversized {
            self.mark_dirty();
        }
    }

    // A session can release an old spelling after the destination settled.
    // Its retire needs the real destination hash, including on every retry.
    fn recheck_spellings(&mut self, keys: &BTreeSet<String>) -> bool {
        if keys.is_empty() {
            return false;
        }
        let to_remove: Vec<String> = self
            .oversized
            .iter()
            .filter(|path| keys.contains(&crate::floor::path_collision_key(path)))
            .cloned()
            .collect();
        for path in &to_remove {
            if self.oversized.remove(path) {
                self.untrack_collision_path(path);
            }
        }
        !to_remove.is_empty()
    }

    /// Prepare a full reconcile: scan `root` and diff against the last
    /// acknowledged manifest. This method does not commit the generation.
    pub fn reconcile(
        &mut self,
        scanner: &Scanner,
        root: &Path,
        token: &CancellationToken,
    ) -> Result<ReconcileRun, FilesError> {
        self.reconcile_with_absence_probe(scanner, root, token, &StdAbsenceProbe)
    }

    /// Prepare a reconcile with an injectable final lstat seam. This remains
    /// bounded to one probe per apparent removal candidate.
    pub fn reconcile_with_absence_probe(
        &mut self,
        scanner: &Scanner,
        root: &Path,
        token: &CancellationToken,
        absence_probe: &dyn AbsenceProbe,
    ) -> Result<ReconcileRun, FilesError> {
        if self.outstanding {
            return Err(FilesError::StaleReconcilePlan);
        }
        let scan_started_ms = now_ms();
        let (outcome, has_hard_linked_files) = scanner.scan_for_capture_with_link_flag(
            root,
            &self.manifest,
            &self.oversized,
            token,
        )?;
        let mut listing = match outcome {
            // Cancelled mid-scan: commit nothing. Dirty and generation stay put
            // — the state is consistent and the work is resumable.
            ScanOutcome::Cancelled => return Ok(ReconcileRun::Cancelled),
            ScanOutcome::Completed(listing) => listing,
        };
        self.has_hard_linked_files = has_hard_linked_files;

        // Forget absences, failures, evictions and size transitions. Only
        // this scan's skipped paths plus new acknowledgements can survive.
        let next_oversized: BTreeSet<String> = listing
            .skipped
            .iter()
            .filter(|entry| entry.reason == crate::SkipReason::Unowned)
            .map(|entry| entry.path.clone())
            .collect();
        self.skipped_files = listing.skipped.len() - next_oversized.len();
        self.replace_oversized(next_oversized);

        let pending_unpaired_deadlines = clamp_mtimes(&mut listing.files, scan_started_ms);
        for file in &listing.files {
            self.refresh_unchanged(file, &pending_unpaired_deadlines);
        }
        // Skipped files (evicted, over-cap, unowned) are never in `listing.files`
        // and cannot be refreshed by scoped scans; drop them plus any matured
        // unvisited entries from automatic refresh while keeping their manifest
        // records intact.
        for skipped in &listing.skipped {
            self.unpaired_paths.remove(&skipped.path);
        }
        self.unpaired_paths
            .retain(|_, settle_at| *settle_at > scan_started_ms);

        let scan_degraded = listing.degraded();
        let mut degraded_paths: Vec<String> = listing
            .failed
            .iter()
            .map(|failed| failed.path.clone())
            .collect();
        let mut diff = diff_scans(&self.manifest, &listing, scanner.bounds())?;

        // False-delete defense, second layer: even a clean scan's apparent
        // removals get one final lstat. Absence or a non-regular replacement
        // confirms the tracked regular file is gone. Regular-file reappearance,
        // permission denial, locks, and other errors retain last-known-good.
        let mut confirmed_removed = Vec::with_capacity(diff.removed.len());
        let mut lstat_unconfirmed = Vec::new();
        let mut removed_sha256 = BTreeMap::new();
        for path in diff.removed.drain(..) {
            if absence_probe.confirms_absent(root, &path) {
                if let Some(entry) = self.manifest.get(&path) {
                    removed_sha256.insert(path.clone(), entry.sha256.clone());
                }
                confirmed_removed.push(path);
            } else {
                lstat_unconfirmed.push(path);
            }
        }
        for path in gone_untracked(&self.manifest, &listing, &self.retire_candidates) {
            if absence_probe.confirms_absent(root, &path) {
                confirmed_removed.push(path);
            }
        }
        diff.removed = confirmed_removed;
        diff.unconfirmed_removed.extend(lstat_unconfirmed);
        diff.unconfirmed_removed.sort();
        diff.unconfirmed_removed.dedup();
        degraded_paths.extend(diff.unconfirmed_removed.iter().cloned());
        degraded_paths.sort();
        degraded_paths.dedup();
        let degraded = scan_degraded || !diff.unconfirmed_removed.is_empty();

        if !include_disk_markers(root, &listing, &mut diff, scanner.bounds(), token)? {
            return Ok(ReconcileRun::Cancelled);
        }
        let moves = crate::moves::pair_moves(root, &self.manifest, &listing, &diff);
        let from = self.generation;
        let to = from.next();
        let prepared_from_dirty = self.dirty;
        let dirty_epoch = self.dirty_epoch;
        let mut plan = ReconcilePlan::from_diff(
            diff,
            |path| stored_spelling(root, path),
            moves,
            from,
            to,
            prepared_from_dirty,
            dirty_epoch,
            degraded,
            degraded_paths,
        );
        let mut spellings: BTreeMap<String, usize> = BTreeMap::new();
        for to in plan.respelled_retires.values() {
            *spellings.entry(to.path.clone()).or_default() += 1;
        }
        for (from, to) in &mut plan.respelled_retires {
            if spellings.get(&to.path) == Some(&1) {
                to.seen_sha256 = removed_sha256.get(from).cloned();
            }
        }
        plan.removed_sha256 = removed_sha256;
        plan.respelled_folders = listing.respelled_folders;
        self.outstanding = true;
        self.outstanding_scoped = false;
        self.pending_unpaired_deadlines = pending_unpaired_deadlines;
        self.full_scans = self.full_scans.saturating_add(1);
        Ok(ReconcileRun::Completed(Box::new(plan)))
    }

    /// Look again at files whose own fence has passed, so their time and
    /// identity are on record before anything moves them. The look clears the
    /// fence. It never asks for a full scan: files past one scoped scan's
    /// worth wait for the next pass, and a path only a full scan can read
    /// waits for one.
    fn mark_settled_files_dirty(&mut self) {
        let now = now_ms();
        let settled: Vec<String> = self
            .unpaired_paths
            .iter()
            .filter(|(path, settle_at)| {
                **settle_at <= now
                    && self.manifest.get(path).is_some()
                    && is_valid_scoped_hint(path)
                    && !self
                        .folder_collision_counts
                        .contains_key(&crate::floor::path_collision_key(path))
            })
            .map(|(path, _)| path.clone())
            .take(crate::watch::MAX_SCOPED_WATCH_HINTS)
            .collect();
        self.mark_paths_dirty(settled);
    }

    /// Whether a pass may look at only the changed paths.
    fn can_scan_scoped(&self, scanner: &Scanner) -> bool {
        self.has_completed_full_baseline
            && !self.has_hard_linked_files
            && self.deferred_paths.is_empty()
            && self.quarantined_paths.is_empty()
            && self.degraded_signature.is_none()
            && !scanner.has_fixed_paths()
            && !scanner.has_io_faults()
    }

    /// Reconcile only if a rescan is pending or a file settled since the last
    /// one. Returns [`ReconcileRun::Converged`] without touching the
    /// filesystem otherwise.
    pub fn reconcile_if_dirty(
        &mut self,
        scanner: &Scanner,
        root: &Path,
        token: &CancellationToken,
    ) -> Result<ReconcileRun, FilesError> {
        if !self.dirty && self.can_scan_scoped(scanner) {
            self.mark_settled_files_dirty();
        }
        if !self.dirty {
            return Ok(ReconcileRun::Converged);
        }
        let scoped_eligible = !self.full_dirty
            && !self.dirty_paths.is_empty()
            && self.dirty_paths.len() <= crate::watch::MAX_SCOPED_WATCH_HINTS
            && self.can_scan_scoped(scanner);
        if scoped_eligible {
            match self.try_reconcile_scoped(scanner, root, token)? {
                ScopedReconcileAttempt::Completed(plan) => {
                    return Ok(ReconcileRun::Completed(plan));
                }
                ScopedReconcileAttempt::Cancelled => return Ok(ReconcileRun::Cancelled),
                ScopedReconcileAttempt::EscalateToFull => {}
            }
        }
        self.reconcile(scanner, root, token)
    }

    /// Refresh the mtime pairing of a hash-verified unchanged file so the next
    /// scan can reuse its hash (a rehydrated seed carries no mtimes; a
    /// touch-without-change moves the mtime while the hash stays put). Content
    /// identity (size + hash) is never touched. The file identity moves with
    /// the mtime, and on its own when a file with the same bytes and mtime
    /// replaced the one recorded. Returns false, and records nothing, for a
    /// changed or added file: it gets its pairing at acknowledgement instead —
    /// recording it before the sink ran would let the next scan skip a path
    /// whose capture failed.
    fn refresh_unchanged(
        &mut self,
        file: &FileEntry,
        pending_unpaired_deadlines: &BTreeMap<String, Option<i64>>,
    ) -> bool {
        let Some(entry) = self
            .manifest
            .entry_mut(&file.path)
            .filter(|entry| entry.size == file.size && entry.sha256 == file.sha256)
        else {
            return false;
        };
        if entry.mtime_ms != file.mtime_ms || entry.file_identity != file.file_identity {
            entry.mtime_ms = file.mtime_ms;
            entry.file_identity = file.file_identity;
            self.manifest_revision = self.manifest_revision.wrapping_add(1);
        }
        if let Some(deadline) = pending_unpaired_deadlines
            .get(&file.path)
            .copied()
            .flatten()
        {
            // Keep each file until its own 2 s fence expires so
            // a later scoped edit refreshes its identity for #5978.
            self.unpaired_paths.insert(file.path.clone(), deadline);
        } else {
            self.unpaired_paths.remove(&file.path);
        }
        true
    }

    fn try_reconcile_scoped(
        &mut self,
        scanner: &Scanner,
        root: &Path,
        token: &CancellationToken,
    ) -> Result<ScopedReconcileAttempt, FilesError> {
        if self.outstanding {
            return Err(FilesError::StaleReconcilePlan);
        }
        let mut tracked_paths = Vec::with_capacity(self.dirty_paths.len());
        let mut excluded_paths = Vec::new();
        for path in self.dirty_paths.keys() {
            if !is_valid_scoped_hint(path)
                || is_access_marker(path)
                || crate::watch::is_dohc_full_rescan_path(path)
            {
                return Ok(ScopedReconcileAttempt::EscalateToFull);
            }
            let folded = crate::floor::path_collision_key(path);
            if self.folder_collision_counts.contains_key(&folded) {
                return Ok(ScopedReconcileAttempt::EscalateToFull);
            }
            if self.manifest.get(path).is_some() {
                tracked_paths.push(path.clone());
            } else if self.retire_candidates.contains(path)
                || self.oversized.contains(path)
                || self.collision_counts.contains_key(&folded)
            {
                return Ok(ScopedReconcileAttempt::EscalateToFull);
            } else if crate::floor::is_excluded_file(path) {
                excluded_paths.push(path.clone());
            } else {
                // Any untracked non-excluded file is a potential addition or rename.
                return Ok(ScopedReconcileAttempt::EscalateToFull);
            }
        }

        let scan_started_ms = now_ms();
        let tracked_set: BTreeSet<&str> = tracked_paths.iter().map(String::as_str).collect();
        // Settled files past this budget wait for a later quiet pass.
        let budget = crate::watch::MAX_SCOPED_WATCH_HINTS.saturating_sub(tracked_paths.len());
        let extra_unpaired: Vec<String> = self
            .unpaired_paths
            .iter()
            .filter(|(path, settle_at)| {
                **settle_at <= scan_started_ms && !tracked_set.contains(path.as_str())
            })
            .take(budget)
            .map(|(path, _)| path.clone())
            .collect();

        let mut listing = match scanner.scan_scoped_existing_for_capture(
            root,
            &self.manifest,
            &tracked_paths,
            &extra_unpaired,
            &excluded_paths,
            token,
        )? {
            ScopedScanOutcome::Cancelled => return Ok(ScopedReconcileAttempt::Cancelled),
            ScopedScanOutcome::EscalateToFull => return Ok(ScopedReconcileAttempt::EscalateToFull),
            ScopedScanOutcome::Completed(listing) => listing,
        };

        let pending_unpaired_deadlines = clamp_mtimes(&mut listing.files, scan_started_ms);
        let mut changed = Vec::new();
        for file in listing.files {
            if !self.refresh_unchanged(&file, &pending_unpaired_deadlines) {
                changed.push(file);
            }
        }

        if changed.len() > scanner.bounds().max_diff_entries {
            return Err(FilesError::DiffTooLarge {
                cap: scanner.bounds().max_diff_entries,
            });
        }

        let diff = ScanDiff {
            added: Vec::new(),
            changed,
            removed: Vec::new(),
            retained_unread: Vec::new(),
            unconfirmed_removed: Vec::new(),
        };
        let from = self.generation;
        let to = from.next();
        let prepared_from_dirty = self.dirty;
        let dirty_epoch = self.dirty_epoch;
        let plan = ReconcilePlan::from_diff(
            diff,
            |_| None,
            BTreeMap::new(),
            from,
            to,
            prepared_from_dirty,
            dirty_epoch,
            false,
            Vec::new(),
        );
        self.outstanding = true;
        self.outstanding_scoped = true;
        self.pending_unpaired_deadlines = pending_unpaired_deadlines;
        self.scoped_scans = self.scoped_scans.saturating_add(1);
        Ok(ScopedReconcileAttempt::Completed(Box::new(plan)))
    }

    /// Advance the manifest only for acknowledged paths. Called by the capture
    /// module after the sink phase; stale receipts fail closed. Applied ingests
    /// record the plan's hash, applied retires remove the path, and
    /// [`IngestOutcome::NotOwned`](crate::capture::IngestOutcome) dispositions
    /// forget the path — a not-owned path must never read as already-captured,
    /// or a later ownership change (policy widened, content became ownable
    /// again) would silently skip its re-ingest.
    pub(crate) fn acknowledge_capture(
        &mut self,
        plan: &ReconcilePlan,
        result: &crate::capture::CaptureApplyResult,
    ) -> Result<(), FilesError> {
        if !self.outstanding
            || plan.from_generation != self.generation
            || plan.to_generation != self.generation.next()
        {
            return Err(FilesError::StaleReconcilePlan);
        }
        if plan.ops.is_empty()
            && result.not_owned_paths.is_empty()
            && result.deferred_paths.is_empty()
        {
            let was_scoped = self.outstanding_scoped;
            self.generation = plan.to_generation;
            self.outstanding = false;
            self.outstanding_scoped = false;
            self.pending_unpaired_deadlines.clear();
            self.deferred_paths = result.deferred_paths.clone();
            self.update_degraded_retry_state(plan, &result.failed_applies, was_scoped);
            return Ok(());
        }
        let applied: BTreeSet<&str> = result.applied_paths.iter().map(String::as_str).collect();
        let not_owned: BTreeSet<&str> = result.not_owned_paths.iter().map(String::as_str).collect();
        let deferred: BTreeSet<&str> = result.deferred_paths.iter().map(String::as_str).collect();
        let deferred_retires: BTreeSet<&str> =
            result.deferred_retires.iter().map(String::as_str).collect();
        let deferred_writes: BTreeSet<&str> =
            result.deferred_writes.iter().map(String::as_str).collect();
        let captured: std::collections::BTreeMap<&str, (u64, &str)> = result
            .captured
            .iter()
            .map(|c| (c.path.as_str(), (c.size, c.sha256.as_str())))
            .collect();
        let held: std::collections::BTreeMap<_, _> = result
            .held_observations
            .iter()
            .map(|held| (held.path.as_str(), held))
            .collect();
        // Every receipt error is found before the manifest changes, so a
        // refused receipt leaves it whole. The checks follow the precedence
        // of the loop below: a held observation needs an ingest, and an
        // applied ingest that was neither not owned nor deferred needs its
        // captured identity. A receipt claiming an applied ingest without that
        // identity is malformed: falling back to the scan hash would recreate
        // the lost-capture bug the identity exists to prevent.
        for op in &plan.ops {
            let path = op.path();
            let invalid = if held.contains_key(path) {
                !matches!(op, CaptureOp::Ingest { .. })
            } else {
                matches!(op, CaptureOp::Ingest { .. })
                    && !not_owned.contains(path)
                    && !deferred.contains(path)
                    && applied.contains(path)
                    && !captured.contains_key(path)
            };
            if invalid {
                return Err(FilesError::InvalidCaptureReceipt {
                    path: path.to_owned(),
                });
            }
        }
        for op in &plan.ops {
            if let Some(held) = held.get(op.path()) {
                let CaptureOp::Ingest {
                    size,
                    sha256,
                    mtime_ms,
                    ..
                } = op
                else {
                    // Refused above.
                    continue;
                };
                let matched_scan = *size == held.size && sha256 == &held.sha256;
                let (mtime_ms, file_identity) = if matched_scan {
                    (*mtime_ms, plan.file_identities.get(op.path()).copied())
                } else {
                    (0, None)
                };
                let deadline = if mtime_ms > 0 {
                    None
                } else if matched_scan {
                    self.pending_unpaired_deadlines
                        .get(&held.path)
                        .copied()
                        .unwrap_or(Some(0))
                } else {
                    Some(0)
                };
                self.insert_manifest(
                    held.path.clone(),
                    ManifestEntry {
                        size: held.size,
                        sha256: held.sha256.clone(),
                        mtime_ms,
                        file_identity,
                    },
                    deadline,
                );
                continue;
            }
            if not_owned.contains(op.path()) {
                self.remove_manifest(op.path());
                if let CaptureOp::Ingest { path, size, .. } = op
                    && crate::bounds::exceeds_capture_caps(*size)
                    && !is_access_marker(path)
                {
                    self.insert_oversized(path.clone());
                }
                continue;
            }
            if deferred.contains(op.path()) {
                // A deferred ingest is not captured. An entry left from an
                // earlier file at the path would make the next scan call it
                // unchanged whenever the bytes match that file, and capture
                // would never check them. Deferred retires and outside writes
                // keep their entries, so release retries the original change.
                // A deferred retire with no entry, as for a file deleted
                // before capture recorded it, waits as a retire candidate.
                if deferred_retires.contains(op.path()) {
                    if self.manifest.get(op.path()).is_none() {
                        self.insert_retire_candidate(op.path().to_owned());
                    }
                } else if !deferred_writes.contains(op.path()) {
                    self.remove_manifest(op.path());
                }
                continue;
            }
            if !applied.contains(op.path()) {
                continue;
            }
            match op {
                CaptureOp::Ingest {
                    path,
                    size: op_size,
                    sha256: op_sha,
                    mtime_ms: op_mtime_ms,
                    ..
                } => {
                    // A re-reading sink can persist newer bytes than the scan
                    // hashed; record what was actually captured so a later
                    // revert to the scan-time bytes still diffs as a change.
                    let Some((size, sha)) = captured.get(path.as_str()) else {
                        // Refused above.
                        continue;
                    };
                    // The scan-time mtime pairs only with the scan-time hash: a
                    // sink that persisted different bytes than the scan hashed
                    // leaves no mtime observation for what it captured, so
                    // that entry records 0 and the next scan re-hashes it once
                    // (the refresh pass then records a real pairing).
                    let matched_scan = *size == *op_size && *sha == op_sha.as_str();
                    let (mtime_ms, file_identity) = if matched_scan {
                        (*op_mtime_ms, plan.file_identities.get(path).copied())
                    } else {
                        (0, None)
                    };
                    let deadline = if mtime_ms > 0 {
                        None
                    } else if matched_scan {
                        self.pending_unpaired_deadlines
                            .get(path)
                            .copied()
                            .unwrap_or(Some(0))
                    } else {
                        Some(0)
                    };
                    self.insert_manifest(
                        path.clone(),
                        ManifestEntry {
                            size: *size,
                            sha256: (*sha).to_owned(),
                            mtime_ms,
                            file_identity,
                        },
                        deadline,
                    );
                }
                CaptureOp::Retire { path } => {
                    self.remove_manifest(path);
                    self.remove_retire_candidate(path);
                }
            }
        }
        // NotOwned paths are dropped even when they never appeared in
        // `plan.ops`: an over-cap policy retire is applied as a direct side
        // effect (such paths are `retained_unread`, deliberately absent
        // from the ops), and leaving its manifest entry would claim the path
        // is still tracked at content whose head has just been deleted — so a
        // later policy widen would diff clean and never re-ingest it.
        for path in &result.not_owned_paths {
            self.remove_manifest(path);
        }
        if !self.oversized.is_empty() {
            let retry = plan
                .unconfirmed_removed
                .iter()
                .chain(&result.failed_applies)
                .chain(&result.deferred_retires)
                .map(|path| crate::floor::path_collision_key(path))
                .collect();
            self.recheck_spellings(&retry);
        }
        let was_scoped = self.outstanding_scoped;
        self.manifest_revision = self.manifest_revision.wrapping_add(1);
        self.generation = plan.to_generation;
        self.outstanding = false;
        self.outstanding_scoped = false;
        self.pending_unpaired_deadlines.clear();
        self.deferred_paths = result.deferred_paths.clone();
        self.update_degraded_retry_state(plan, &result.failed_applies, was_scoped);
        Ok(())
    }

    /// Refuse stale work before any sink effect. A newer dirty epoch supersedes
    /// the prepared plan and releases its outstanding slot for a fresh scan.
    pub(crate) fn ensure_plan_fresh(&mut self, plan: &ReconcilePlan) -> Result<(), FilesError> {
        let generation_matches =
            plan.from_generation == self.generation && plan.to_generation == self.generation.next();
        let epoch_matches = plan.dirty_epoch == self.dirty_epoch;
        if self.outstanding && generation_matches && epoch_matches {
            return Ok(());
        }
        if self.outstanding && generation_matches && !epoch_matches {
            self.outstanding = false;
            self.outstanding_scoped = false;
            self.pending_unpaired_deadlines.clear();
        }
        Err(FilesError::StaleReconcilePlan)
    }

    fn update_degraded_retry_state(
        &mut self,
        plan: &ReconcilePlan,
        failed_applies: &[String],
        was_scoped: bool,
    ) {
        let mut degraded_paths = plan.degraded_paths.clone();
        degraded_paths.extend(failed_applies.iter().cloned());
        degraded_paths.sort();
        degraded_paths.dedup();

        if degraded_paths.is_empty() {
            self.degraded_signature = None;
            self.degraded_epoch = 0;
            self.identical_degraded_count = 0;
            self.quarantined_paths.clear();
            if !was_scoped {
                self.has_completed_full_baseline = true;
                self.full_scan_owed = false;
            }
            self.full_dirty = self.full_dirty && self.full_dirty_epoch > plan.dirty_epoch;
            self.dirty_paths
                .retain(|_, epoch| *epoch > plan.dirty_epoch);
            self.dirty = self.full_dirty || !self.dirty_paths.is_empty();
            return;
        }

        let signature = degraded_path_signature(&degraded_paths);
        if self.degraded_signature == Some(signature) && self.degraded_epoch == plan.dirty_epoch {
            self.identical_degraded_count = self.identical_degraded_count.saturating_add(1);
        } else {
            self.degraded_signature = Some(signature);
            self.degraded_epoch = plan.dirty_epoch;
            self.identical_degraded_count = 1;
        }
        degraded_paths.truncate(MAX_QUARANTINED_PATHS);
        self.quarantined_paths = degraded_paths;
        self.dirty_paths
            .retain(|_, epoch| *epoch > plan.dirty_epoch);
        self.full_dirty = (self.full_dirty && self.full_dirty_epoch > plan.dirty_epoch)
            || self.identical_degraded_count < DEGRADED_RESCAN_BACKOFF;
        self.dirty = self.full_dirty || !self.dirty_paths.is_empty();
        self.full_scan_owed &= was_scoped || self.full_dirty;
    }
}

enum ScopedReconcileAttempt {
    Completed(Box<ReconcilePlan>),
    EscalateToFull,
    Cancelled,
}

fn is_valid_scoped_hint(path: &str) -> bool {
    if path.is_empty() {
        return false;
    }
    for segment in path.split('/') {
        if segment.is_empty() || matches!(segment, "." | "..") || segment.contains(['\\', '\0']) {
            return false;
        }
        #[cfg(windows)]
        if segment.contains('~') {
            return false;
        }
    }
    true
}

/// Worst-case filesystem mtime granularity: exFAT/FAT truncate mtimes to 2s
/// (ext3, HFS+, and SMB servers to 1s), so a stat can report an mtime up to a
/// full granule older than the write that produced it.
const MTIME_GRANULARITY_MARGIN_MS: i64 = 2000;

/// Clamp every observed mtime to what the manifest may pair with this scan's
/// hashes ([`recordable_mtime_ms`], the racy-write fence). Everything
/// downstream — the refresh and the plan's ops — carries the clamped value,
/// never the raw observation. A file identity is recorded only beside a
/// non-zero mtime. Returns when each clamped file settles, or `None` for an
/// unstable read: waiting will not pair it. Access markers are left out, so
/// nothing waits for them.
fn clamp_mtimes(files: &mut [FileEntry], scan_started_ms: i64) -> BTreeMap<String, Option<i64>> {
    let mut pending_unpaired_deadlines = BTreeMap::new();
    for file in files {
        let raw = file.mtime_ms;
        file.mtime_ms = recordable_mtime_ms(raw, scan_started_ms);
        if file.mtime_ms == 0 {
            if !is_access_marker(&file.path) {
                // Exact dual of `recordable_mtime_ms`: eligible as soon as
                // `raw + MTIME_GRANULARITY_MARGIN_MS <= now`, handling both
                // recent writes and slightly future-dated mtimes while
                // keeping far-future mtimes quiescent until they settle.
                let deadline = (raw > 0).then(|| raw.saturating_add(MTIME_GRANULARITY_MARGIN_MS));
                pending_unpaired_deadlines.insert(file.path.clone(), deadline);
            }
            file.file_identity = None;
        }
    }
    pending_unpaired_deadlines
}

/// The mtime a manifest entry may pair with a hash computed by a scan that
/// began at `scan_started_ms` — git's racy-clean rule, widened for coarse
/// timestamps. A file whose mtime is not at least one worst-case granule
/// older than the scan's start could have been rewritten after hashing while
/// its truncated timestamp still stats below the fence (on exFAT a write up
/// to 2s after scan start can); recording that pairing would let every later
/// scan reuse a hash of bytes that are already gone, and a second same-size
/// write in the same granule would stay invisible forever. Such files record
/// `0` (no pairing) and are simply re-hashed on the next scan, by which point
/// their mtime is safely in the past. `0` (no observation) stays `0`, and a
/// broken clock (`now_ms() == 0`) disables pairing entirely — always failing
/// toward the hash.
fn recordable_mtime_ms(mtime_ms: i64, scan_started_ms: i64) -> i64 {
    if mtime_ms != 0 && mtime_ms.saturating_add(MTIME_GRANULARITY_MARGIN_MS) <= scan_started_ms {
        mtime_ms
    } else {
        0
    }
}

/// Milliseconds since the Unix epoch, or `0` when the clock is unusable.
pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .and_then(|since| i64::try_from(since.as_millis()).ok())
        .unwrap_or(0)
}

fn degraded_path_signature(paths: &[String]) -> u64 {
    let mut hasher = DefaultHasher::new();
    paths.len().hash(&mut hasher);
    for path in paths {
        path.hash(&mut hasher);
    }
    hasher.finish()
}

fn absolute_path(root: &Path, relative: &str) -> Option<PathBuf> {
    let mut out = root.to_path_buf();
    for segment in relative.split('/') {
        let mut components = Path::new(segment).components();
        if !matches!(components.next(), Some(std::path::Component::Normal(_)))
            || components.next().is_some()
        {
            // A malformed/prefixed manifest path can never authorize a probe
            // outside the root. Fail safe toward retention.
            return None;
        }
        out.push(segment);
    }
    Some(out)
}

#[cfg(test)]
mod ack_receipt_tests {
    use super::*;
    use crate::capture::CaptureApplyResult;

    #[test]
    fn empty_ack_preserves_newer_dirty_signals_and_degraded_retry() {
        let mut controller = ReconcileController::new();
        controller.outstanding = true;
        let plan = empty_plan(&controller);
        controller.mark_dirty();
        controller
            .acknowledge_capture(&plan, &empty_receipt())
            .unwrap();
        assert!(controller.dirty);

        for _ in 0..DEGRADED_RESCAN_BACKOFF {
            controller.outstanding = true;
            let mut plan = empty_plan(&controller);
            plan.degraded = true;
            plan.degraded_paths.push("unreadable.md".to_owned());
            controller
                .acknowledge_capture(&plan, &empty_receipt())
                .unwrap();
        }
        assert!(!controller.dirty);
        assert_eq!(controller.quarantined_paths, vec!["unreadable.md"]);
    }

    /// A receipt refused partway through its ops leaves the manifest, the
    /// retire candidates and the generation as they were, and the same plan
    /// with a valid receipt then advances them.
    #[test]
    fn a_refused_receipt_changes_nothing_before_its_bad_op() {
        let entry = |byte: char| ManifestEntry {
            size: 1,
            sha256: byte.to_string().repeat(64),
            mtime_ms: 7,
            file_identity: None,
        };
        let ingest = |path: &str| CaptureOp::Ingest {
            path: path.to_owned(),
            size: 1,
            sha256: "n".repeat(64),
            mtime_ms: 9,
            media_type: "text/markdown",
            reason: IngestReason::Changed,
        };
        let captured = |path: &str| crate::capture::CapturedIngest {
            path: path.to_owned(),
            size: 1,
            sha256: "n".repeat(64),
        };
        let strings = |paths: &[&str]| -> Vec<String> {
            paths.iter().map(|path| (*path).to_owned()).collect()
        };
        let mut controller = ReconcileController::new();
        controller.manifest = ScanManifest::from_entries([
            ("a.md".to_owned(), entry('a')),
            ("b.md".to_owned(), entry('b')),
            ("c.md".to_owned(), entry('c')),
            ("gone.md".to_owned(), entry('g')),
        ]);
        controller.retire_candidates = BTreeSet::from(["gone.md".to_owned()]);
        controller.outstanding = true;
        let mut plan = empty_plan(&controller);
        plan.ops = vec![
            ingest("a.md"),
            ingest("b.md"),
            CaptureOp::Retire {
                path: "gone.md".to_owned(),
            },
            ingest("c.md"),
            CaptureOp::Retire {
                path: "held.md".to_owned(),
            },
        ];
        let manifest = controller.manifest.clone();
        let retire_candidates = controller.retire_candidates.clone();
        let generation = controller.generation;

        // An applied ingest with no captured identity, after ops that apply.
        let missing_identity = CaptureApplyResult {
            applied_paths: strings(&["a.md", "b.md", "gone.md", "c.md"]),
            captured: vec![captured("a.md"), captured("b.md")],
            not_owned_paths: strings(&["b.md"]),
            ..empty_receipt()
        };
        // A held observation for a retire, after ops that apply.
        let held_retire = CaptureApplyResult {
            applied_paths: strings(&["a.md", "gone.md", "c.md"]),
            captured: vec![captured("a.md"), captured("c.md")],
            held_observations: vec![crate::capture::HeldObservation {
                path: "held.md".to_owned(),
                size: 1,
                sha256: "h".repeat(64),
            }],
            ..empty_receipt()
        };
        for (receipt, bad_path) in [(missing_identity, "c.md"), (held_retire, "held.md")] {
            let refused = controller.acknowledge_capture(&plan, &receipt);
            assert!(
                matches!(&refused, Err(FilesError::InvalidCaptureReceipt { path }) if path == bad_path),
                "{refused:?}"
            );
            assert_eq!(controller.manifest, manifest);
            assert_eq!(controller.retire_candidates, retire_candidates);
            assert_eq!(controller.generation, generation);
            assert!(controller.outstanding);
        }

        let valid = CaptureApplyResult {
            applied_paths: strings(&["a.md", "b.md", "gone.md", "c.md"]),
            captured: vec![captured("a.md"), captured("c.md")],
            not_owned_paths: strings(&["b.md"]),
            ..empty_receipt()
        };
        controller.acknowledge_capture(&plan, &valid).unwrap();
        assert_eq!(
            controller.manifest,
            ScanManifest::from_entries([
                (
                    "a.md".to_owned(),
                    ManifestEntry {
                        size: 1,
                        sha256: "n".repeat(64),
                        mtime_ms: 9,
                        file_identity: None,
                    },
                ),
                (
                    "c.md".to_owned(),
                    ManifestEntry {
                        size: 1,
                        sha256: "n".repeat(64),
                        mtime_ms: 9,
                        file_identity: None,
                    },
                ),
            ])
        );
        assert!(controller.retire_candidates.is_empty());
        assert_eq!(controller.generation, generation.next());
    }

    fn empty_plan(controller: &ReconcileController) -> ReconcilePlan {
        ReconcilePlan {
            from_generation: controller.generation,
            to_generation: controller.generation.next(),
            ops: Vec::new(),
            retained_unread: Vec::new(),
            unconfirmed_removed: Vec::new(),
            respelled_retires: BTreeMap::new(),
            removed_sha256: Default::default(),
            moves: Default::default(),
            file_identities: Default::default(),
            degraded: false,
            degraded_paths: Vec::new(),
            prepared_from_dirty: true,
            dirty_epoch: controller.dirty_epoch,
            respelled_folders: Vec::new(),
        }
    }

    fn empty_receipt() -> CaptureApplyResult {
        CaptureApplyResult {
            applied_paths: Vec::new(),
            captured: Vec::new(),
            not_owned_paths: Vec::new(),
            failed_applies: Vec::new(),
            deferred_paths: Vec::new(),
            deferred_retires: Vec::new(),
            deferred_writes: Vec::new(),
            held_observations: Vec::new(),
            crashed_after_durable_boundary: None,
            degraded: false,
        }
    }
}

#[cfg(test)]
mod stat_hint_tests {
    use super::*;
    use crate::bounds::ScanBounds;
    use crate::scan::{ScanOutcome, Scanner};
    use dohc_test_scratch::ScratchDir;

    fn write_backdated(root: &Path, name: &str, bytes: &[u8], age: std::time::Duration) {
        let path = root.join(name);
        std::fs::write(&path, bytes).unwrap();
        let file = std::fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(std::time::SystemTime::now() - age)
            .unwrap();
    }

    /// A rehydrated seed has no mtimes. The first scan pairs every settled
    /// file with its mtime and moves the revision once; a file written inside
    /// the racy-write fence stays unpaired and never becomes a hint, and an
    /// identical second scan leaves the revision where it was.
    #[test]
    fn hints_pair_only_settled_files_and_the_revision_moves_only_on_change() {
        let scratch = ScratchDir::new_named("stat-hints").unwrap();
        let root = scratch.path();
        write_backdated(
            root,
            "old.md",
            b"settled",
            std::time::Duration::from_secs(60),
        );
        std::fs::write(root.join("fresh.md"), b"just written").unwrap();
        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let ScanOutcome::Completed(listing) =
            scanner.scan(root, &CancellationToken::new()).unwrap()
        else {
            panic!("scan cancelled");
        };
        let seed = ScanManifest::from_entries(listing.files.iter().map(|file| {
            (
                file.path.clone(),
                ManifestEntry {
                    size: file.size,
                    sha256: file.sha256.clone(),
                    mtime_ms: 0,
                    file_identity: None,
                },
            )
        }));
        let mut controller = ReconcileController::rehydrated(seed, ScanGeneration(1));
        assert!(controller.stat_hints().is_empty());
        let before = controller.manifest_revision();

        let ReconcileRun::Completed(plan) = controller
            .reconcile(&scanner, root, &CancellationToken::new())
            .unwrap()
        else {
            panic!("expected a plan");
        };
        assert!(plan.ops.is_empty(), "{:?}", plan.ops);
        let after_first = controller.manifest_revision();
        assert_ne!(after_first, before);
        let hints = controller.stat_hints();
        // Both were seen, but only the settled file has a time to reuse.
        let seen: Vec<_> = hints
            .iter()
            .map(|hint| (hint.path.as_str(), hint.mtime_ms > 0))
            .collect();
        assert_eq!(seen, [("fresh.md", false), ("old.md", true)]);
        controller
            .acknowledge_capture(
                &plan,
                &crate::capture::CaptureApplyResult {
                    applied_paths: Vec::new(),
                    captured: Vec::new(),
                    not_owned_paths: Vec::new(),
                    failed_applies: Vec::new(),
                    deferred_paths: Vec::new(),
                    deferred_retires: Vec::new(),
                    deferred_writes: Vec::new(),
                    held_observations: Vec::new(),
                    crashed_after_durable_boundary: None,
                    degraded: false,
                },
            )
            .unwrap();
        // An empty acknowledgement changes no pairing.
        assert_eq!(controller.manifest_revision(), after_first);

        // Backdate the fresh file only after its scan: the next scan pairs
        // it, so the revision moves again. A scan that changes nothing then
        // leaves it alone.
        let ReconcileRun::Completed(plan) = controller
            .reconcile(&scanner, root, &CancellationToken::new())
            .unwrap()
        else {
            panic!("expected a plan");
        };
        assert_eq!(controller.manifest_revision(), after_first);
        controller.outstanding = false;
        drop(plan);
        let file = std::fs::File::options()
            .write(true)
            .open(root.join("fresh.md"))
            .unwrap();
        file.set_modified(std::time::SystemTime::now() - std::time::Duration::from_secs(60))
            .unwrap();
        drop(file);
        let ReconcileRun::Completed(_) = controller
            .reconcile(&scanner, root, &CancellationToken::new())
            .unwrap()
        else {
            panic!("expected a plan");
        };
        assert_ne!(controller.manifest_revision(), after_first);
        let seen: Vec<_> = controller
            .stat_hints()
            .into_iter()
            .map(|hint| (hint.path, hint.mtime_ms > 0))
            .collect();
        assert_eq!(
            seen,
            [("fresh.md".to_owned(), true), ("old.md".to_owned(), true)]
        );
    }
}

#[cfg(test)]
mod file_identity_tests {
    use super::*;
    use crate::bounds::ScanBounds;
    use crate::capture::{CaptureApplyResult, CapturedIngest};
    use crate::scan::{ScanOutcome, Scanner};
    use dohc_test_scratch::ScratchDir;
    use std::time::{Duration, SystemTime};

    fn write_backdated(root: &Path, name: &str, bytes: &[u8]) {
        let path = root.join(name);
        std::fs::write(&path, bytes).unwrap();
        let file = std::fs::File::options().write(true).open(&path).unwrap();
        file.set_modified(SystemTime::now() - Duration::from_secs(60))
            .unwrap();
    }

    fn identity_on_disk(root: &Path, name: &str) -> Option<FileIdentity> {
        FileIdentity::of_file(&std::fs::File::open(root.join(name)).unwrap())
    }

    fn completed(controller: &mut ReconcileController, root: &Path) -> ReconcilePlan {
        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let ReconcileRun::Completed(plan) = controller
            .reconcile(&scanner, root, &CancellationToken::new())
            .unwrap()
        else {
            panic!("expected a plan");
        };
        *plan
    }

    /// The receipt of a sink that captured exactly what the plan ingests.
    fn captured_as_planned(plan: &ReconcilePlan) -> CaptureApplyResult {
        let mut receipt = CaptureApplyResult {
            applied_paths: Vec::new(),
            captured: Vec::new(),
            not_owned_paths: Vec::new(),
            failed_applies: Vec::new(),
            deferred_paths: Vec::new(),
            deferred_retires: Vec::new(),
            deferred_writes: Vec::new(),
            held_observations: Vec::new(),
            crashed_after_durable_boundary: None,
            degraded: false,
        };
        for op in &plan.ops {
            receipt.applied_paths.push(op.path().to_owned());
            if let CaptureOp::Ingest {
                path, size, sha256, ..
            } = op
            {
                receipt.captured.push(CapturedIngest {
                    path: path.clone(),
                    size: *size,
                    sha256: sha256.clone(),
                });
            }
        }
        receipt
    }

    /// An acknowledged ingest records which file the scan read, beside its
    /// mtime. A file moved into another folder brings the same identity to
    /// its new path. A file read inside the racy-write fence records none,
    /// and neither does a capture of other bytes than the scan read.
    #[test]
    fn the_manifest_records_the_identity_of_each_settled_file_it_captures() {
        let scratch = ScratchDir::new_named("manifest-file-identity").unwrap();
        let root = scratch.path();
        write_backdated(root, "note.md", b"note");
        write_backdated(root, "other.md", b"other");
        std::fs::write(root.join("fresh.md"), b"just written").unwrap();
        let note = identity_on_disk(root, "note.md").expect("an identity");

        let mut controller = ReconcileController::new();
        let plan = completed(&mut controller, root);
        assert_eq!(plan.file_identities.get("note.md"), Some(&note));
        assert!(!plan.file_identities.contains_key("fresh.md"));
        let mut receipt = captured_as_planned(&plan);
        let other = receipt
            .captured
            .iter_mut()
            .find(|captured| captured.path == "other.md")
            .unwrap();
        other.sha256 = "b".repeat(64);
        controller.acknowledge_capture(&plan, &receipt).unwrap();
        let entry = |controller: &ReconcileController, path: &str| {
            controller.manifest.get(path).cloned().unwrap()
        };
        let recorded = entry(&controller, "note.md");
        assert!(recorded.mtime_ms > 0);
        assert_eq!(recorded.file_identity, Some(note));
        assert_eq!(entry(&controller, "fresh.md").file_identity, None);
        let other = entry(&controller, "other.md");
        assert_eq!((other.mtime_ms, other.file_identity), (0, None));

        std::fs::create_dir(root.join("folder")).unwrap();
        std::fs::rename(root.join("note.md"), root.join("folder/note.md")).unwrap();
        let plan = completed(&mut controller, root);
        assert!(
            plan.ops.contains(&CaptureOp::Retire {
                path: "note.md".to_owned()
            }),
            "{:?}",
            plan.ops
        );
        assert_eq!(plan.file_identities.get("folder/note.md"), Some(&note));
        controller
            .acknowledge_capture(&plan, &captured_as_planned(&plan))
            .unwrap();
        assert_eq!(
            entry(&controller, "folder/note.md").file_identity,
            Some(note)
        );
    }

    /// A seed knows no identities. The first scan records each settled
    /// file's identity with its mtime and moves the revision once, and an
    /// identical scan leaves both alone.
    #[test]
    fn the_refresh_pass_records_identity_with_the_mtime() {
        let scratch = ScratchDir::new_named("refresh-file-identity").unwrap();
        let root = scratch.path();
        write_backdated(root, "note.md", b"note");
        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let ScanOutcome::Completed(listing) =
            scanner.scan(root, &CancellationToken::new()).unwrap()
        else {
            panic!("scan cancelled");
        };
        let seed = ScanManifest::from_entries(listing.files.iter().map(|file| {
            (
                file.path.clone(),
                ManifestEntry {
                    size: file.size,
                    sha256: file.sha256.clone(),
                    mtime_ms: 0,
                    file_identity: None,
                },
            )
        }));
        let mut controller = ReconcileController::rehydrated(seed, ScanGeneration(1));
        let plan = completed(&mut controller, root);
        assert!(plan.ops.is_empty(), "{:?}", plan.ops);
        let first = controller.manifest_revision();
        assert_ne!(first, 0);
        let recorded = controller.manifest.get("note.md").cloned().unwrap();
        assert!(recorded.mtime_ms > 0);
        assert_eq!(recorded.file_identity, identity_on_disk(root, "note.md"));
        controller.outstanding = false;
        let _ = completed(&mut controller, root);
        assert_eq!(controller.manifest_revision(), first);
        assert_eq!(controller.manifest.get("note.md"), Some(&recorded));
    }

    /// A file with the same bytes and mtime that replaces the recorded one
    /// keeps its hash, and the walk's stat records its own identity. Windows
    /// lists no file IDs, so there the recorded identity stays until a scan
    /// reads the file again.
    #[cfg(unix)]
    #[test]
    fn a_replacement_with_the_same_bytes_and_mtime_records_its_own_identity() {
        let scratch = ScratchDir::new_named("replaced-file-identity").unwrap();
        let root = scratch.path();
        write_backdated(root, "note.md", b"note");
        let mut controller = ReconcileController::new();
        let plan = completed(&mut controller, root);
        controller
            .acknowledge_capture(&plan, &captured_as_planned(&plan))
            .unwrap();
        let before = controller.manifest.get("note.md").cloned().unwrap();

        let modified = std::fs::metadata(root.join("note.md"))
            .unwrap()
            .modified()
            .unwrap();
        std::fs::write(root.join("copy.md"), b"note").unwrap();
        std::fs::File::options()
            .write(true)
            .open(root.join("copy.md"))
            .unwrap()
            .set_modified(modified)
            .unwrap();
        std::fs::rename(root.join("copy.md"), root.join("note.md")).unwrap();
        let replaced = identity_on_disk(root, "note.md");
        assert_ne!(replaced, before.file_identity);

        let revision = controller.manifest_revision();
        let plan = completed(&mut controller, root);
        assert!(plan.ops.is_empty(), "{:?}", plan.ops);
        assert_ne!(controller.manifest_revision(), revision);
        let after = controller.manifest.get("note.md").cloned().unwrap();
        assert_eq!(
            (after.mtime_ms, after.file_identity),
            (before.mtime_ms, replaced)
        );
    }

    /// The fill reads the identity of each settled file the manifest names
    /// without one, a bounded batch per call in path order, and records it
    /// only while the file's size and mtime still match. After one pass it
    /// does nothing.
    #[test]
    fn the_fill_records_identities_a_batch_at_a_time_for_unchanged_files_only() {
        let scratch = ScratchDir::new_named("identity-fill").unwrap();
        let root = scratch.path();
        std::fs::create_dir(root.join("notes")).unwrap();
        let names = [
            "a.md",
            "b.md",
            "edited.md",
            "gone.md",
            "notes/c.md",
            "unpaired.md",
        ];
        for name in names {
            write_backdated(root, name, name.as_bytes());
        }
        // The seed a reopen builds from the stat hints: settled mtimes and
        // no identities.
        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let ScanOutcome::Completed(listing) =
            scanner.scan(root, &CancellationToken::new()).unwrap()
        else {
            panic!("scan cancelled");
        };
        let seed = ScanManifest::from_entries(listing.files.iter().map(|file| {
            (
                file.path.clone(),
                ManifestEntry {
                    size: file.size,
                    sha256: file.sha256.clone(),
                    mtime_ms: if file.path == "unpaired.md" {
                        0
                    } else {
                        file.mtime_ms
                    },
                    file_identity: None,
                },
            )
        }));
        let mut controller = ReconcileController::rehydrated(seed, ScanGeneration(1));
        std::fs::write(root.join("edited.md"), b"edited since the scan").unwrap();
        std::fs::remove_file(root.join("gone.md")).unwrap();
        let identity = |controller: &ReconcileController, path: &str| {
            controller.manifest.get(path).unwrap().file_identity
        };

        let revision = controller.manifest_revision();
        assert!(controller.fill_file_identities(root, 2));
        assert_ne!(controller.manifest_revision(), revision);
        for path in ["a.md", "b.md"] {
            assert_eq!(identity(&controller, path), identity_on_disk(root, path));
            assert!(identity(&controller, path).is_some());
        }
        assert_eq!(identity(&controller, "notes/c.md"), None);

        // The edited and the deleted file get none, so the revision stays.
        let revision = controller.manifest_revision();
        assert!(controller.fill_file_identities(root, 2));
        assert_eq!(controller.manifest_revision(), revision);
        assert_eq!(identity(&controller, "edited.md"), None);
        assert_eq!(identity(&controller, "gone.md"), None);

        // The last one; a file never paired with an mtime is skipped.
        assert!(!controller.fill_file_identities(root, 2));
        assert_eq!(
            identity(&controller, "notes/c.md"),
            identity_on_disk(root, "notes/c.md")
        );
        assert_eq!(identity(&controller, "unpaired.md"), None);
        let revision = controller.manifest_revision();
        assert!(!controller.fill_file_identities(root, 2));
        assert_eq!(controller.manifest_revision(), revision);
    }

    /// A remembered identity is read again too. One that no longer names the
    /// file at its path, such as a copy put back where a moved file was, is
    /// replaced while the size and mtime still match; with nothing to
    /// replace, the revision stays.
    #[test]
    fn the_fill_replaces_a_remembered_identity_that_names_another_file() {
        let scratch = ScratchDir::new_named("identity-refill").unwrap();
        let root = scratch.path();
        for name in ["copy.md", "edited.md", "kept.md", "moved.md"] {
            write_backdated(root, name, name.as_bytes());
        }
        let moved = identity_on_disk(root, "moved.md");
        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let ScanOutcome::Completed(listing) =
            scanner.scan(root, &CancellationToken::new()).unwrap()
        else {
            panic!("scan cancelled");
        };
        let seed = |stale: bool| {
            ScanManifest::from_entries(listing.files.iter().map(|file| {
                let identity = identity_on_disk(root, &file.path);
                (
                    file.path.clone(),
                    ManifestEntry {
                        size: file.size,
                        sha256: file.sha256.clone(),
                        mtime_ms: file.mtime_ms,
                        file_identity: match file.path.as_str() {
                            "copy.md" | "edited.md" if stale => moved,
                            _ => identity,
                        },
                    },
                )
            }))
        };
        let mut controller = ReconcileController::rehydrated(seed(true), ScanGeneration(1));
        std::fs::write(root.join("edited.md"), b"edited since the scan").unwrap();
        let identity = |controller: &ReconcileController, path: &str| {
            controller.manifest.get(path).unwrap().file_identity
        };

        let revision = controller.manifest_revision();
        assert!(!controller.fill_file_identities(root, 10));
        assert_ne!(controller.manifest_revision(), revision);
        assert_eq!(
            identity(&controller, "copy.md"),
            identity_on_disk(root, "copy.md")
        );
        assert_ne!(identity(&controller, "copy.md"), moved);
        assert_eq!(
            identity(&controller, "kept.md"),
            identity_on_disk(root, "kept.md")
        );
        assert_eq!(identity(&controller, "moved.md"), moved);
        // Edited since: left for the next scan, which reads it again.
        assert_eq!(identity(&controller, "edited.md"), moved);

        let mut controller = ReconcileController::rehydrated(seed(false), ScanGeneration(1));
        let revision = controller.manifest_revision();
        assert!(!controller.fill_file_identities(root, 10));
        assert_eq!(controller.manifest_revision(), revision);
    }
}

#[cfg(test)]
mod respell_order_tests {
    use super::*;
    use crate::diff::ScanDiff;
    use crate::scan::FileEntry;

    fn entry(path: &str) -> FileEntry {
        FileEntry {
            path: path.to_owned(),
            size: 1,
            mtime_ms: 0,
            sha256: "a".repeat(64),
            media_type: "text/markdown",
            file_identity: None,
        }
    }

    /// The retire of a spelling comes before any ingest that respells it,
    /// changed as well as added: path order would put `Notes.md` before
    /// `notes.md`, and a peer that ignores case would delete the new file.
    /// Only a retire the disk proves respelled counts as one.
    #[test]
    fn a_retire_comes_before_every_ingest_that_respells_it() {
        for (added, changed) in [
            (vec![entry("Notes.md")], vec![]),
            (vec![], vec![entry("Notes.md")]),
        ] {
            for proven in [true, false] {
                let diff = ScanDiff {
                    added: added.clone(),
                    changed: changed.clone(),
                    removed: vec!["notes.md".to_owned(), "zz.md".to_owned()],
                    ..ScanDiff::default()
                };
                let plan = ReconcilePlan::from_diff(
                    diff,
                    |_| proven.then(|| "Notes.md".to_owned()),
                    BTreeMap::new(),
                    ScanGeneration(0),
                    ScanGeneration(1),
                    false,
                    0,
                    false,
                    Vec::new(),
                );
                let paths: Vec<&str> = plan.ops.iter().map(CaptureOp::path).collect();
                assert_eq!(paths, ["notes.md", "Notes.md", "zz.md"]);
                let respelled: Vec<(&str, &str)> = plan
                    .respelled_retires
                    .iter()
                    .map(|(path, to)| (path.as_str(), to.path.as_str()))
                    .collect();
                assert_eq!(
                    respelled,
                    if proven {
                        vec![("notes.md", "Notes.md")]
                    } else {
                        vec![]
                    }
                );
            }
        }
    }
}

#[cfg(test)]
mod stored_name_tests {
    use super::stored_name_among;
    use std::ffi::{OsStr, OsString};

    /// Which of `names` a lookup of `leaf` reached, where `same` are the
    /// names that are the file it found.
    fn among(leaf: &str, names: &[&str], same: &[&str]) -> std::io::Result<OsString> {
        let folded = crate::floor::fold_segment(leaf);
        stored_name_among(
            OsStr::new(leaf),
            names.iter().map(OsString::from).collect(),
            |name| name.to_str().map(crate::floor::fold_segment).as_deref() == Some(&*folded),
            |name| same.iter().any(|same| OsStr::new(same) == name),
        )
    }

    #[test]
    #[cfg(unix)]
    fn page_spelling_rechecks_renames_and_containment() {
        use super::PageDiskSpellings;
        use std::fs;
        let scratch = dohc_test_scratch::ScratchDir::new_named("spelling").unwrap();
        let root = scratch.path();
        let paths = [
            "notes/A.md",
            "notes/a.md",
            "notes/é.md",
            "notes/e\u{301}.md",
        ]
        .map(String::from);
        fs::create_dir(root.join("notes")).unwrap();
        fs::write(root.join(&paths[0]), b"a").unwrap();
        fs::write(root.join(&paths[2]), b"b").unwrap();
        let page = PageDiskSpellings::new(&paths.iter().collect::<Vec<_>>());
        let check = || {
            for path in &paths {
                let exact =
                    matches!(super::disk_spelling(root, path), Ok(Some(name)) if name == *path);
                assert_eq!(page.matches(root, path), exact, "{path}");
            }
        };
        check();
        fs::rename(root.join(&paths[0]), root.join(&paths[1])).unwrap();
        check();
        fs::rename(root.join("notes"), root.join("moved")).unwrap();
        std::os::unix::fs::symlink(root.join("moved"), root.join("notes")).unwrap();
        check();
        assert!(!page.matches(root, &paths[1]));
    }

    #[test]
    fn two_names_that_could_be_the_entry_are_an_error_not_a_guess() {
        among("NOTES~1.MD", &["a.md", "b.md"], &["a.md", "b.md"]).unwrap_err();
    }
}

#[cfg(test)]
mod scoped_reconcile_tests {
    use super::*;
    use crate::bounds::ScanBounds;
    use crate::capture::{CaptureApplyResult, CapturedIngest};
    use dohc_test_scratch::ScratchDir;

    fn ack_all_applied(plan: &ReconcilePlan) -> CaptureApplyResult {
        let mut applied_paths = Vec::new();
        let mut captured = Vec::new();
        for op in &plan.ops {
            applied_paths.push(op.path().to_owned());
            if let CaptureOp::Ingest {
                path, size, sha256, ..
            } = op
            {
                captured.push(CapturedIngest {
                    path: path.clone(),
                    size: *size,
                    sha256: sha256.clone(),
                });
            }
        }
        CaptureApplyResult {
            applied_paths,
            captured,
            not_owned_paths: Vec::new(),
            failed_applies: Vec::new(),
            deferred_paths: Vec::new(),
            deferred_retires: Vec::new(),
            deferred_writes: Vec::new(),
            held_observations: Vec::new(),
            crashed_after_durable_boundary: None,
            degraded: false,
        }
    }

    #[test]
    fn scoped_edit_matches_full_scan_and_preserves_same_path_epoch_during_apply() {
        let scratch = ScratchDir::new_named("scoped-reconcile-edit").unwrap();
        let root = scratch.path();
        std::fs::create_dir_all(root.join("notes/sub")).unwrap();
        std::fs::write(root.join("notes/sub/a.md"), b"alpha-v1").unwrap();
        std::fs::write(root.join("notes/sub/b.md"), b"beta-v1").unwrap();
        std::fs::write(root.join("notes/sub/c.md"), b"gamma-v1").unwrap();
        let stamp = |path: &str, modified: std::time::SystemTime| {
            std::fs::OpenOptions::new()
                .write(true)
                .open(root.join(path))
                .unwrap()
                .set_modified(modified)
                .unwrap();
        };
        let now = std::time::SystemTime::now();
        let (minute, hour) = (
            std::time::Duration::from_secs(60),
            std::time::Duration::from_secs(3_600),
        );
        for path in ["notes/sub/a.md", "notes/sub/b.md", "notes/sub/c.md"] {
            stamp(path, now - hour);
        }

        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let token = CancellationToken::new();
        let mut scoped = ReconcileController::new();
        let mut full = ReconcileController::new();

        // Mandatory initial full baseline.
        let ReconcileRun::Completed(p_scoped) =
            scoped.reconcile_if_dirty(&scanner, root, &token).unwrap()
        else {
            panic!("expected baseline");
        };
        scoped
            .acknowledge_capture(&p_scoped, &ack_all_applied(&p_scoped))
            .unwrap();
        let ReconcileRun::Completed(p_full) = full.reconcile(&scanner, root, &token).unwrap()
        else {
            panic!("expected full baseline");
        };
        full.acknowledge_capture(&p_full, &ack_all_applied(&p_full))
            .unwrap();
        assert_eq!(scoped.full_scan_count(), 1);
        assert_eq!(scoped.scoped_scan_count(), 0);

        // Edit one nested tracked file, touch two without changing them, and
        // hint only those paths. The edit and the second touch have not settled,
        // however slowly the test runs.
        std::fs::write(root.join("notes/sub/b.md"), b"beta-v2-changed").unwrap();
        stamp("notes/sub/a.md", now - minute);
        stamp("notes/sub/b.md", now + hour);
        stamp("notes/sub/c.md", now + hour);
        scoped.mark_paths_dirty(
            ["notes/sub/a.md", "notes/sub/b.md", "notes/sub/c.md"].map(str::to_owned),
        );
        let ReconcileRun::Completed(scoped_plan) =
            scoped.reconcile_if_dirty(&scanner, root, &token).unwrap()
        else {
            panic!("expected scoped plan");
        };
        assert_eq!(scoped.scoped_scan_count(), 1);
        assert_eq!(scoped.full_scan_count(), 1);

        // Differential parity against a full reconcile on the same disk state.
        full.mark_dirty();
        let ReconcileRun::Completed(full_plan) = full.reconcile(&scanner, root, &token).unwrap()
        else {
            panic!("expected full plan");
        };
        assert_eq!(scoped_plan.ops.len(), 1);
        assert_eq!(scoped_plan.ops, full_plan.ops);
        assert_eq!(scoped_plan.moves, full_plan.moves);
        assert_eq!(scoped_plan.respelled_retires, full_plan.respelled_retires);
        assert_eq!(scoped_plan.degraded, full_plan.degraded);
        // Both record the same file times, and wait for the same files.
        assert_eq!(scoped.manifest, full.manifest);
        assert_eq!(scoped.manifest_revision, full.manifest_revision);
        assert_eq!(scoped.unpaired_paths, full.unpaired_paths);
        assert_eq!(
            scoped.pending_unpaired_deadlines,
            full.pending_unpaired_deadlines
        );
        let paired = |path: &str| scoped.manifest.get(path).unwrap().mtime_ms > 0;
        assert!(paired("notes/sub/a.md") && !paired("notes/sub/c.md"));
        assert!(scoped.unpaired_paths.keys().eq(["notes/sub/c.md"]));
        assert!(
            scoped
                .pending_unpaired_deadlines
                .keys()
                .eq(["notes/sub/b.md", "notes/sub/c.md"])
        );

        // Hint the SAME path again while the scoped plan is outstanding (Fable condition #1).
        std::fs::write(root.join("notes/sub/b.md"), b"beta-v3-during-apply").unwrap();
        scoped.mark_paths_dirty(["notes/sub/b.md".to_owned()]);
        scoped
            .acknowledge_capture(&scoped_plan, &ack_all_applied(&scoped_plan))
            .unwrap();
        assert!(
            scoped.is_dirty(),
            "same-path hint during apply must survive acknowledgement"
        );

        let ReconcileRun::Completed(follow_up) =
            scoped.reconcile_if_dirty(&scanner, root, &token).unwrap()
        else {
            panic!("expected follow-up scoped plan");
        };
        assert_eq!(scoped.scoped_scan_count(), 2);
        assert_eq!(scoped.full_scan_count(), 1);
        assert_eq!(follow_up.ops.len(), 1);
        scoped
            .acknowledge_capture(&follow_up, &ack_all_applied(&follow_up))
            .unwrap();
        assert!(!scoped.is_dirty());
    }

    #[test]
    fn scoped_escalates_on_move_vanished_excluded_alias_and_deferred_paths() {
        let scratch = ScratchDir::new_named("scoped-reconcile-escalations").unwrap();
        let root = scratch.path();
        std::fs::create_dir_all(root.join("notes")).unwrap();
        std::fs::create_dir_all(root.join(".dohc/chats")).unwrap();
        std::fs::write(root.join("notes/a.md"), b"alpha").unwrap();
        std::fs::write(root.join("notes/b.md"), b"beta").unwrap();
        std::fs::write(root.join(".dohc/chats/c.json"), b"{}").unwrap();

        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let token = CancellationToken::new();
        let mut controller = ReconcileController::new();

        // Establish clean baseline.
        let ReconcileRun::Completed(base) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("baseline");
        };
        controller
            .acknowledge_capture(&base, &ack_all_applied(&base))
            .unwrap();
        assert_eq!(controller.full_scan_count(), 1);

        // Still-present single-link excluded file stays scoped (no full walk).
        std::fs::write(root.join(".dohc/chats/c.json"), b"{\"ok\":true}").unwrap();
        controller.mark_paths_dirty([".dohc/chats/c.json".to_owned()]);
        let ReconcileRun::Completed(excl_plan) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("excluded scoped");
        };
        assert!(excl_plan.ops.is_empty());
        assert_eq!(controller.scoped_scan_count(), 1);
        assert_eq!(controller.full_scan_count(), 1);
        controller
            .acknowledge_capture(&excl_plan, &ack_all_applied(&excl_plan))
            .unwrap();

        // Vanished excluded alias (e.g. transient hard-link created, written, unlinked)
        // MUST escalate to full so any write through it is captured.
        std::fs::remove_file(root.join(".dohc/chats/c.json")).unwrap();
        std::fs::write(root.join("notes/a.md"), b"alpha-via-transient-alias").unwrap();
        controller.mark_paths_dirty([".dohc/chats/c.json".to_owned()]);
        let ReconcileRun::Completed(full_alias) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("alias escalation");
        };
        assert_eq!(controller.full_scan_count(), 2);
        assert!(full_alias.ops.iter().any(|op| op.path() == "notes/a.md"));
        controller
            .acknowledge_capture(&full_alias, &ack_all_applied(&full_alias))
            .unwrap();

        // Deferred path disables scoping so deferred_paths is never wiped by a scoped ack.
        std::fs::write(root.join("notes/a.md"), b"alpha-deferred").unwrap();
        controller.mark_paths_dirty(["notes/a.md".to_owned()]);
        let ReconcileRun::Completed(def_plan) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("def plan");
        };
        let mut def_receipt = ack_all_applied(&def_plan);
        def_receipt.applied_paths.clear();
        def_receipt.captured.clear();
        def_receipt.deferred_paths.push("notes/a.md".to_owned());
        def_receipt.deferred_writes.push("notes/a.md".to_owned());
        controller
            .acknowledge_capture(&def_plan, &def_receipt)
            .unwrap();
        assert_eq!(controller.deferred_paths(), &["notes/a.md"]);

        std::fs::write(root.join("notes/b.md"), b"beta-while-a-deferred").unwrap();
        controller.mark_paths_dirty(["notes/b.md".to_owned()]);
        let ReconcileRun::Completed(non_scoped) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("must escalate while deferred_paths is non-empty");
        };
        assert_eq!(controller.full_scan_count(), 3);
        assert!(non_scoped.ops.iter().any(|op| op.path() == "notes/a.md"));
        assert!(non_scoped.ops.iter().any(|op| op.path() == "notes/b.md"));
        controller
            .acknowledge_capture(&non_scoped, &ack_all_applied(&non_scoped))
            .unwrap();

        // Rename/move escalates to full so #5978 move pairing runs identically.
        std::fs::rename(root.join("notes/b.md"), root.join("notes/moved.md")).unwrap();
        controller.mark_paths_dirty(["notes/b.md".to_owned(), "notes/moved.md".to_owned()]);
        let ReconcileRun::Completed(move_plan) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("move escalation");
        };
        assert_eq!(controller.full_scan_count(), 4);
        assert!(move_plan.ops.iter().any(|op| matches!(
            op,
            CaptureOp::Ingest {
                path,
                reason: IngestReason::Added,
                ..
            } if path == "notes/moved.md"
        )));
        assert!(move_plan.ops.iter().any(|op| matches!(
            op,
            CaptureOp::Retire { path } if path == "notes/b.md"
        )));
        controller
            .acknowledge_capture(&move_plan, &ack_all_applied(&move_plan))
            .unwrap();
    }

    #[test]
    fn scoped_escalates_on_folder_with_only_retire_candidate_and_caps_unpaired_overflow() {
        let scratch = ScratchDir::new_named("scoped-reconcile-folder-unpaired").unwrap();
        let root = scratch.path();
        std::fs::create_dir_all(root.join("ghost")).unwrap();
        for idx in 0..70 {
            std::fs::write(
                root.join(format!("file-{idx:03}.md")),
                format!("body-{idx}"),
            )
            .unwrap();
        }

        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let token = CancellationToken::new();
        let mut controller = ReconcileController::new();

        let ReconcileRun::Completed(base) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("baseline");
        };
        controller
            .acknowledge_capture(&base, &ack_all_applied(&base))
            .unwrap();
        let full_after_base = controller.full_scan_count();

        // Even with >64 freshly written unpaired entries (mtime clamped to 0 by the
        // 2s racy fence), an immediate edit while their fences have not elapsed runs
        // scoped instead of burning a premature full scan.
        let future_fence = now_ms().saturating_add(60_000);
        for ts in controller.unpaired_paths.values_mut() {
            *ts = future_fence;
        }
        std::fs::write(root.join("file-000.md"), b"updated-body").unwrap();
        controller.mark_paths_dirty(["file-000.md".to_owned()]);
        let ReconcileRun::Completed(p1) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("scoped edit");
        };
        assert_eq!(controller.scoped_scan_count(), 1);
        assert_eq!(controller.full_scan_count(), full_after_base);
        controller
            .acknowledge_capture(&p1, &ack_all_applied(&p1))
            .unwrap();

        // Once >64 unpaired entries pass their own 2s fence, an edit refreshes
        // as many as fit in its scoped scan and leaves the rest for later.
        let unpaired = controller.unpaired_paths.len();
        for ts in controller.unpaired_paths.values_mut() {
            *ts = 0;
        }
        std::fs::write(root.join("file-000.md"), b"updated-body-post-fence").unwrap();
        controller.mark_paths_dirty(["file-000.md".to_owned()]);
        let ReconcileRun::Completed(p_post_fence) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("post-fence unpaired refresh");
        };
        assert_eq!(controller.scoped_scan_count(), 2);
        assert_eq!(controller.full_scan_count(), full_after_base);
        controller
            .acknowledge_capture(&p_post_fence, &ack_all_applied(&p_post_fence))
            .unwrap();
        let waiting = controller.unpaired_paths.values().filter(|ts| **ts == 0);
        assert_eq!(
            waiting.count(),
            unpaired - crate::watch::MAX_SCOPED_WATCH_HINTS
        );

        // Far-future-dated files (`raw + 2 s > scan_started_ms`) stay quiescent
        // until their fence actually arrives, so subsequent edits stay scoped
        // instead of looping full scans.
        let future_time = std::time::SystemTime::now() + std::time::Duration::from_secs(3600);
        for idx in 1..70 {
            let file = std::fs::OpenOptions::new()
                .write(true)
                .open(root.join(format!("file-{idx:03}.md")))
                .unwrap();
            file.set_modified(future_time).unwrap();
        }
        for ts in controller.unpaired_paths.values_mut() {
            *ts = 0;
        }
        controller.mark_dirty();
        let ReconcileRun::Completed(p_future_full) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("future full scan");
        };
        controller
            .acknowledge_capture(&p_future_full, &ack_all_applied(&p_future_full))
            .unwrap();
        let full_after_future = controller.full_scan_count();
        std::fs::write(root.join("file-000.md"), b"updated-body-settled").unwrap();
        controller.mark_paths_dirty(["file-000.md".to_owned()]);
        let ReconcileRun::Completed(p_settled) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("settled scoped edit");
        };
        assert_eq!(controller.scoped_scan_count(), 3);
        assert_eq!(controller.full_scan_count(), full_after_future);
        controller
            .acknowledge_capture(&p_settled, &ack_all_applied(&p_settled))
            .unwrap();

        // Direct policy hints via `mark_paths_dirty` also escalate to Full.
        let full_before_policy = controller.full_scan_count();
        controller.mark_paths_dirty([".dohc/files.toml".to_owned()]);
        let ReconcileRun::Completed(p_policy) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("policy escalation");
        };
        assert_eq!(controller.full_scan_count(), full_before_policy + 1);
        controller
            .acknowledge_capture(&p_policy, &ack_all_applied(&p_policy))
            .unwrap();

        // Offer an untracked retire candidate inside `ghost/`; hinting `ghost`
        // (folder renamed away) must escalate to Full via `folder_collision_counts`.
        controller.offer_retire_candidates(["ghost/untracked.md".to_owned()]);
        let ReconcileRun::Completed(p2) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("offer rescan");
        };
        controller
            .acknowledge_capture(&p2, &ack_all_applied(&p2))
            .unwrap();
        let full_before_folder = controller.full_scan_count();
        controller.insert_retire_candidate("ghost/still-pending.md".to_owned());
        controller.mark_paths_dirty(["ghost".to_owned()]);
        let ReconcileRun::Completed(p3) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("folder escalation");
        };
        assert_eq!(controller.full_scan_count(), full_before_folder + 1);
        controller
            .acknowledge_capture(&p3, &ack_all_applied(&p3))
            .unwrap();
    }

    #[test]
    fn newly_unpaired_unchanged_file_retains_per_entry_fence_and_pairs_move_after_scoped_refresh() {
        let scratch = ScratchDir::new_named("scoped-reconcile-per-entry-fence").unwrap();
        let root = scratch.path();
        std::fs::create_dir_all(root.join("notes")).unwrap();
        let past = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
        let a_path = root.join("notes/a.md");
        let b_path = root.join("notes/b.md");
        std::fs::write(&a_path, b"alpha-body").unwrap();
        std::fs::write(&b_path, b"beta-body").unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&a_path)
            .unwrap()
            .set_modified(past)
            .unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&b_path)
            .unwrap()
            .set_modified(past)
            .unwrap();

        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let token = CancellationToken::new();
        let mut controller = ReconcileController::new();

        // Baseline full scan pairs both `notes/a.md` and `notes/b.md` (old mtimes).
        let ReconcileRun::Completed(base) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("baseline");
        };
        controller
            .acknowledge_capture(&base, &ack_all_applied(&base))
            .unwrap();
        assert!(controller.manifest.get("notes/a.md").unwrap().mtime_ms > 0);
        assert!(controller.unpaired_paths.is_empty());

        // Touch `notes/a.md` without changing bytes alongside adding `notes/new.md`
        // (forcing a full scan). `notes/a.md` is freshly clamped to `mtime_ms = 0`
        // and MUST remain in `unpaired_paths` with its own 2 s fence.
        std::fs::write(&a_path, b"alpha-body").unwrap();
        std::fs::write(root.join("notes/new.md"), b"new-file").unwrap();
        controller.mark_paths_dirty(["notes/new.md".to_owned()]);
        let ReconcileRun::Completed(touch_full) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("touch full");
        };
        controller
            .acknowledge_capture(&touch_full, &ack_all_applied(&touch_full))
            .unwrap();
        assert_eq!(controller.manifest.get("notes/a.md").unwrap().mtime_ms, 0);
        assert!(
            controller.unpaired_paths.contains_key("notes/a.md"),
            "freshly clamped unchanged file must stay in unpaired_paths until its own fence expires"
        );

        // Age `notes/a.md` past the 2 s racy fence and edit unrelated `notes/b.md`
        // via scoped reconcile: scoped refresh must restore `notes/a.md`'s pairing.
        let settled_past = std::time::SystemTime::now() - std::time::Duration::from_secs(10);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&a_path)
            .unwrap()
            .set_modified(settled_past)
            .unwrap();
        controller.unpaired_paths.insert("notes/a.md".to_owned(), 0);
        std::fs::write(b_path, b"beta-body-edited").unwrap();
        controller.mark_paths_dirty(["notes/b.md".to_owned()]);
        let ReconcileRun::Completed(scoped_plan) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("scoped refresh");
        };
        assert_eq!(controller.scoped_scan_count(), 1);
        controller
            .acknowledge_capture(&scoped_plan, &ack_all_applied(&scoped_plan))
            .unwrap();
        assert!(
            controller.manifest.get("notes/a.md").unwrap().mtime_ms > 0,
            "scoped refresh must restore mtime pairing for notes/a.md"
        );
        assert!(
            controller
                .manifest
                .get("notes/a.md")
                .unwrap()
                .file_identity
                .is_some(),
            "scoped refresh must restore file_identity for #5978 move pairing"
        );

        // Renaming `notes/a.md` -> `notes/a-moved.md` now preserves #5978 move pairing.
        std::fs::rename(a_path, root.join("notes/a-moved.md")).unwrap();
        controller.mark_dirty();
        let ReconcileRun::Completed(move_plan) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("move plan");
        };
        assert_eq!(
            move_plan.moves.get("notes/a-moved.md").map(String::as_str),
            Some("notes/a.md"),
            "expected #5978 move pairing after scoped refresh, got {:?}",
            move_plan.moves
        );
        controller
            .acknowledge_capture(&move_plan, &ack_all_applied(&move_plan))
            .unwrap();
    }

    #[test]
    fn a_file_that_settles_is_looked_at_once_more_and_then_left_alone() {
        let scratch = ScratchDir::new_named("reconcile-settled-look").unwrap();
        let root = scratch.path();
        let write = |path: &str, modified: std::time::SystemTime| {
            std::fs::write(root.join(path), path).unwrap();
            std::fs::OpenOptions::new()
                .write(true)
                .open(root.join(path))
                .unwrap()
                .set_modified(modified)
                .unwrap();
        };
        let now = std::time::SystemTime::now();
        write("new.md", now);
        write("ahead.md", now + std::time::Duration::from_secs(3_600));
        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let token = CancellationToken::new();
        let mut controller = ReconcileController::new();
        let ReconcileRun::Completed(base) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("baseline");
        };
        controller
            .acknowledge_capture(&base, &ack_all_applied(&base))
            .unwrap();
        assert_eq!(controller.manifest.get("new.md").unwrap().mtime_ms, 0);

        std::thread::sleep(std::time::Duration::from_millis(
            u64::try_from(MTIME_GRANULARITY_MARGIN_MS).unwrap() + 100,
        ));
        // Nothing else changed in the folder.
        let ReconcileRun::Completed(look) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("the settled file is looked at");
        };
        assert!(look.ops.is_empty());
        controller
            .acknowledge_capture(&look, &ack_all_applied(&look))
            .unwrap();
        assert_eq!(controller.scoped_scan_count(), 1);
        assert!(controller.manifest.get("new.md").unwrap().mtime_ms > 0);
        assert!(matches!(
            controller
                .reconcile_if_dirty(&scanner, root, &token)
                .unwrap(),
            ReconcileRun::Converged
        ));
    }

    // A look at settled files never scans the whole folder, except on Windows
    // when one of them is a hard link.
    #[test]
    fn settled_files_are_looked_at_only_in_scoped_scans() {
        for hard_linked in [false, true] {
            let scratch = ScratchDir::new_named("reconcile-settled-scoped").unwrap();
            let root = scratch.path();
            for index in 0..=crate::watch::MAX_SCOPED_WATCH_HINTS {
                std::fs::write(root.join(format!("{index}.md")), index.to_string()).unwrap();
            }
            if hard_linked {
                std::fs::hard_link(root.join("0.md"), root.join("linked.md")).unwrap();
            }
            let scanner = Scanner::new(ScanBounds::default()).unwrap();
            let token = CancellationToken::new();
            let mut controller = ReconcileController::new();
            let ReconcileRun::Completed(base) = controller
                .reconcile_if_dirty(&scanner, root, &token)
                .unwrap()
            else {
                panic!("baseline");
            };
            controller
                .acknowledge_capture(&base, &ack_all_applied(&base))
                .unwrap();
            std::thread::sleep(std::time::Duration::from_millis(
                u64::try_from(MTIME_GRANULARITY_MARGIN_MS).unwrap() + 100,
            ));

            let mut looks = 0;
            while let ReconcileRun::Completed(look) = controller
                .reconcile_if_dirty(&scanner, root, &token)
                .unwrap()
            {
                looks += 1;
                assert!(looks <= 2, "a settled file is looked at once");
                controller
                    .acknowledge_capture(&look, &ack_all_applied(&look))
                    .unwrap();
            }
            // Unix sees a hard link in the listing and leaves every look to a full
            // scan. Windows sees it only on opening the file, so that look becomes
            // one full scan.
            let (expected_looks, expected_scoped) = match hard_linked {
                false => (2, 2),
                true if cfg!(windows) => (1, 0),
                true => (0, 0),
            };
            assert_eq!(looks, expected_looks);
            assert_eq!(controller.scoped_scan_count(), expected_scoped);
            // The first full scan is the baseline.
            assert_eq!(controller.full_scan_count(), 1 + looks - expected_scoped);
        }
    }

    #[test]
    fn changed_file_preserves_observed_mtime_deadline_across_slow_ack_without_manual_override() {
        let scratch = ScratchDir::new_named("scoped-reconcile-slow-ack-fence").unwrap();
        let root = scratch.path();
        std::fs::create_dir_all(root.join("notes")).unwrap();
        let a_path = root.join("notes/a.md");
        let b_path = root.join("notes/b.md");
        std::fs::write(&a_path, b"alpha-body").unwrap();
        std::fs::write(&b_path, b"beta-body").unwrap();
        // Place `notes/a.md` 1,850 ms in the past: still inside the 2,000 ms
        // racy fence during the initial scan, but its real fence expires in ~150 ms.
        let near_fence = std::time::SystemTime::now() - std::time::Duration::from_millis(1850);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&a_path)
            .unwrap()
            .set_modified(near_fence)
            .unwrap();

        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let token = CancellationToken::new();
        let mut controller = ReconcileController::new();

        let ReconcileRun::Completed(base) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("baseline");
        };
        // Simulate a slow acknowledgement (> 250 ms) that completes AFTER
        // `raw_mtime + 2000 ms` has already elapsed, while `ack_time + 2000 ms`
        // would still be ~2 s in the future.
        std::thread::sleep(std::time::Duration::from_millis(300));
        controller
            .acknowledge_capture(&base, &ack_all_applied(&base))
            .unwrap();
        assert_eq!(controller.manifest.get("notes/a.md").unwrap().mtime_ms, 0);

        // Immediately edit unrelated `notes/b.md` WITHOUT touching `unpaired_paths`:
        // scoped refresh MUST pick up `notes/a.md` using its preserved observed
        // mtime deadline and restore its `(mtime_ms, file_identity)` for #5978.
        std::fs::write(b_path, b"beta-body-edited").unwrap();
        controller.mark_paths_dirty(["notes/b.md".to_owned()]);
        let ReconcileRun::Completed(scoped_plan) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("scoped refresh");
        };
        assert_eq!(controller.scoped_scan_count(), 1);
        controller
            .acknowledge_capture(&scoped_plan, &ack_all_applied(&scoped_plan))
            .unwrap();
        assert!(
            controller.manifest.get("notes/a.md").unwrap().mtime_ms > 0,
            "slow ack must not delay pairing past observed raw_mtime + 2 s"
        );
        assert!(
            controller
                .manifest
                .get("notes/a.md")
                .unwrap()
                .file_identity
                .is_some()
        );

        std::fs::rename(a_path, root.join("notes/a-moved.md")).unwrap();
        controller.mark_dirty();
        let ReconcileRun::Completed(move_plan) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("move plan");
        };
        assert_eq!(
            move_plan.moves.get("notes/a-moved.md").map(String::as_str),
            Some("notes/a.md")
        );
    }

    #[test]
    fn rehydrated_over_cap_skipped_entries_do_not_force_repeated_full_scans() {
        let scratch = ScratchDir::new_named("scoped-reconcile-skipped-unpaired").unwrap();
        let root = scratch.path();
        std::fs::write(root.join("ok.md"), b"ok").unwrap();
        let mut seeded = vec![(
            "ok.md".to_owned(),
            ManifestEntry {
                size: 2,
                sha256: "seed-ok".to_owned(),
                mtime_ms: 0,
                file_identity: None,
            },
        )];
        let over_cap_bytes = vec![b'x'; 64];
        for idx in 0..70 {
            let rel = format!("big-{idx:03}.md");
            std::fs::write(root.join(&rel), &over_cap_bytes).unwrap();
            seeded.push((
                rel,
                ManifestEntry {
                    size: 64,
                    sha256: format!("seed-big-{idx}"),
                    mtime_ms: 0,
                    file_identity: None,
                },
            ));
        }

        let bounds = ScanBounds {
            max_file_bytes: 16,
            ..ScanBounds::default()
        };
        let scanner = Scanner::new(bounds).unwrap();
        let token = CancellationToken::new();
        let mut controller =
            ReconcileController::rehydrated(ScanManifest::from_entries(seeded), ScanGeneration(1));
        assert_eq!(controller.unpaired_paths.len(), 71);

        // Mandatory initial full scan puts the 70 over-cap files in `listing.skipped`;
        // their manifest entries stay intact, but they leave `unpaired_paths`.
        let ReconcileRun::Completed(base) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("initial full");
        };
        controller
            .acknowledge_capture(&base, &ack_all_applied(&base))
            .unwrap();
        assert_eq!(controller.full_scan_count(), 1);
        assert!(controller.tracks_path("big-000.md"));
        assert!(controller.tracks_path("big-069.md"));
        assert!(
            !controller.unpaired_paths.contains_key("big-000.md"),
            "skipped over-cap entries must be dropped from automatic unpaired refresh"
        );
        assert!(
            !controller.unpaired_paths.contains_key("big-069.md"),
            "skipped over-cap entries must be dropped from automatic unpaired refresh"
        );

        // Editing the small tracked file now stays scoped instead of looping Full.
        std::fs::write(root.join("ok.md"), b"ok-v2").unwrap();
        controller.mark_paths_dirty(["ok.md".to_owned()]);
        let ReconcileRun::Completed(scoped_plan) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("scoped edit");
        };
        assert_eq!(controller.scoped_scan_count(), 1);
        assert_eq!(controller.full_scan_count(), 1);
        controller
            .acknowledge_capture(&scoped_plan, &ack_all_applied(&scoped_plan))
            .unwrap();
    }

    #[test]
    fn slightly_future_dated_file_refreshes_and_pairs_move_once_settled() {
        let scratch = ScratchDir::new_named("scoped-reconcile-slight-future").unwrap();
        let root = scratch.path();
        std::fs::create_dir_all(root.join("notes")).unwrap();
        let a_path = root.join("notes/a.md");
        let b_path = root.join("notes/b.md");
        std::fs::write(&a_path, b"alpha-future").unwrap();
        std::fs::write(&b_path, b"beta-body").unwrap();
        // Set `notes/a.md` 500 ms ahead of the local clock (slight clock skew).
        let slight_future = std::time::SystemTime::now() + std::time::Duration::from_millis(500);
        std::fs::OpenOptions::new()
            .write(true)
            .open(&a_path)
            .unwrap()
            .set_modified(slight_future)
            .unwrap();

        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let token = CancellationToken::new();
        let mut controller = ReconcileController::new();

        let ReconcileRun::Completed(base) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("baseline");
        };
        controller
            .acknowledge_capture(&base, &ack_all_applied(&base))
            .unwrap();
        assert_eq!(controller.manifest.get("notes/a.md").unwrap().mtime_ms, 0);
        let recorded_deadline = controller
            .unpaired_paths
            .get("notes/a.md")
            .copied()
            .expect("slightly future-dated file must retain its raw + 2 s refresh deadline");
        assert!(recorded_deadline > now_ms());

        // Wait past `slight_future + 2 s` (~2.6 s), then edit only `notes/b.md`.
        std::thread::sleep(std::time::Duration::from_millis(2700));
        std::fs::write(b_path, b"beta-body-edited").unwrap();
        controller.mark_paths_dirty(["notes/b.md".to_owned()]);
        let ReconcileRun::Completed(scoped_plan) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("scoped refresh");
        };
        assert_eq!(controller.scoped_scan_count(), 1);
        controller
            .acknowledge_capture(&scoped_plan, &ack_all_applied(&scoped_plan))
            .unwrap();
        assert!(
            controller.manifest.get("notes/a.md").unwrap().mtime_ms > 0,
            "slightly future-dated file must acquire mtime pairing once settled"
        );
        assert!(
            controller
                .manifest
                .get("notes/a.md")
                .unwrap()
                .file_identity
                .is_some()
        );

        std::fs::rename(a_path, root.join("notes/a-moved.md")).unwrap();
        controller.mark_dirty();
        let ReconcileRun::Completed(move_plan) = controller
            .reconcile_if_dirty(&scanner, root, &token)
            .unwrap()
        else {
            panic!("move plan");
        };
        assert_eq!(
            move_plan.moves.get("notes/a-moved.md").map(String::as_str),
            Some("notes/a.md"),
            "expected #5978 move pairing for settled future-dated file, got {:?}",
            move_plan.moves
        );
    }
}

#[cfg(test)]
mod expect_pulled_tests {
    use super::*;
    use crate::bounds::ScanBounds;
    use crate::capture::{CaptureApplyResult, CapturedIngest};
    use dohc_test_scratch::ScratchDir;

    const WRITTEN: &str = "written by dohc";

    struct Home {
        scratch: ScratchDir,
        scanner: Scanner,
        controller: ReconcileController,
    }

    impl Home {
        fn new(files: &[&str]) -> Home {
            let scratch = ScratchDir::new_named("expect-pulled").unwrap();
            let mut home = Home {
                scratch,
                scanner: Scanner::new(ScanBounds::default()).unwrap(),
                controller: ReconcileController::new(),
            };
            for path in files {
                home.write(path, "before");
            }
            home.pass();
            home
        }

        fn write(&self, path: &str, text: &str) {
            let file = self.scratch.path().join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }

        fn plan(&mut self) -> Option<Box<ReconcilePlan>> {
            let token = CancellationToken::new();
            match self
                .controller
                .reconcile_if_dirty(&self.scanner, self.scratch.path(), &token)
                .unwrap()
            {
                ReconcileRun::Completed(plan) => Some(plan),
                ReconcileRun::Converged => None,
                ReconcileRun::Cancelled => panic!("cancelled"),
            }
        }

        /// Run one pass and record all it found.
        fn pass(&mut self) -> Vec<(String, Option<IngestReason>)> {
            let Some(plan) = self.plan() else {
                return Vec::new();
            };
            let mut found = Vec::new();
            let mut captured = Vec::new();
            for op in &plan.ops {
                let reason = match op {
                    CaptureOp::Ingest {
                        path,
                        size,
                        sha256,
                        reason,
                        ..
                    } => {
                        captured.push(CapturedIngest {
                            path: path.clone(),
                            size: *size,
                            sha256: sha256.clone(),
                        });
                        Some(*reason)
                    }
                    CaptureOp::Retire { .. } => None,
                };
                found.push((op.path().to_owned(), reason));
            }
            self.acknowledge(&plan, Some(captured));
            found
        }

        /// Record these, or fail to record anything the pass found.
        fn acknowledge(&mut self, plan: &ReconcilePlan, captured: Option<Vec<CapturedIngest>>) {
            let paths = plan.ops.iter().map(|op| op.path().to_owned()).collect();
            let (applied_paths, failed_applies) = if captured.is_some() {
                (paths, Vec::new())
            } else {
                (Vec::new(), paths)
            };
            let result = CaptureApplyResult {
                applied_paths,
                degraded: captured.is_none(),
                captured: captured.unwrap_or_default(),
                not_owned_paths: Vec::new(),
                failed_applies,
                deferred_paths: Vec::new(),
                deferred_retires: Vec::new(),
                deferred_writes: Vec::new(),
                held_observations: Vec::new(),
                crashed_after_durable_boundary: None,
            };
            self.controller.acknowledge_capture(plan, &result).unwrap();
        }

        /// Run one pass that fails to record what it found.
        fn fail(&mut self) {
            let plan = self.plan().unwrap();
            self.acknowledge(&plan, None);
        }

        fn expect(&mut self, written: &[(&str, Option<&str>)]) -> bool {
            let written = written
                .iter()
                .map(|(path, text)| ((*path).to_owned(), text.map(sha)))
                .collect();
            self.controller.expect_pulled(
                written,
                &BTreeMap::new(),
                ScanBounds::default().max_files,
            )
        }

        /// The pull needs the rebuild, and asking left everything as it was.
        fn refuses(&mut self, written: &[(&str, Option<&str>)]) {
            let manifest = self.controller.manifest.clone();
            let dirty = self.controller.dirty_paths.clone();
            assert!(!self.expect(written), "{written:?}");
            assert_eq!(self.controller.manifest, manifest, "{written:?}");
            assert_eq!(self.controller.dirty_paths, dirty, "{written:?}");
        }
    }

    fn sha(text: &str) -> String {
        use sha2::{Digest, Sha256};
        Sha256::digest(text.as_bytes())
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    fn changed(path: &str) -> Vec<(String, Option<IngestReason>)> {
        vec![(path.to_owned(), Some(IngestReason::Changed))]
    }

    #[test]
    fn a_pulled_file_is_read_as_changed_whatever_it_holds() {
        // The text dohc wrote, the text before it, another, and none.
        for now in [WRITTEN, "before", "someone's", ""] {
            for path in ["notes/a.md", "notes/new.md", "new.md"] {
                let mut home = Home::new(&["notes/a.md", "notes/b.md"]);
                home.write(path, now);
                assert!(home.expect(&[(path, Some(WRITTEN))]));
                assert_eq!(home.pass(), changed(path), "{path} {now:?}");
                assert_eq!(home.pass(), [], "{path} {now:?}");
            }
        }
        // Empty text has a hash too, and no size to tell it apart.
        let mut home = Home::new(&["notes/a.md"]);
        home.write("notes/a.md", "");
        assert!(home.expect(&[("notes/a.md", Some(""))]));
        assert_eq!(home.pass(), changed("notes/a.md"));
    }

    #[test]
    fn a_pulled_file_that_is_gone_is_retired() {
        for path in ["notes/a.md", "notes/new.md"] {
            let mut home = Home::new(&["notes/a.md", "notes/b.md"]);
            let _ = std::fs::remove_file(home.scratch.path().join(path));
            assert!(home.expect(&[(path, Some(WRITTEN))]));
            let plan = home.plan().unwrap();
            assert_eq!(plan.ops.len(), 1, "{path}");
            assert!(matches!(&plan.ops[0], CaptureOp::Retire { path: gone } if gone == path));
            assert_eq!(
                home.controller.manifest.get(path).unwrap().sha256,
                sha(WRITTEN)
            );
        }
    }

    #[test]
    fn a_file_without_an_unseen_write_keeps_its_entry() {
        let mut home = Home::new(&["notes/a.md"]);
        let entry = home.controller.manifest.get("notes/a.md").cloned();
        assert!(home.expect(&[("notes/a.md", None)]));
        assert_eq!(home.controller.manifest.get("notes/a.md").cloned(), entry);
        assert_eq!(home.pass(), []);
        // An unseen write is reported even when the entry has its text.
        assert!(home.expect(&[("notes/a.md", Some("before"))]));
        assert_eq!(home.pass(), changed("notes/a.md"));
        home.write("notes/a.md", "someone's");
        assert!(home.expect(&[("notes/a.md", None)]));
        assert_eq!(home.pass(), changed("notes/a.md"));
    }

    #[test]
    fn only_the_pulled_files_are_read() {
        if !crate::observation::root_supports_scoped_spelling(
            ScratchDir::new_named("spelling").unwrap().path(),
        ) {
            return;
        }
        let mut home = Home::new(&["notes/a.md", "notes/b.md"]);
        home.write("notes/a.md", WRITTEN);
        home.write("notes/new.md", WRITTEN);
        assert!(home.expect(&[
            ("notes/a.md", Some(WRITTEN)),
            ("notes/new.md", Some(WRITTEN)),
        ]));
        assert_eq!(home.pass().len(), 2);
        assert_eq!(home.controller.full_scan_count(), 1);
        assert_eq!(home.controller.scoped_scan_count(), 1);
    }

    #[test]
    fn more_files_than_one_look_takes_are_all_read() {
        let paths: Vec<String> = (0..=crate::watch::MAX_SCOPED_WATCH_HINTS)
            .map(|index| format!("notes/{index}.md"))
            .collect();
        let mut home = Home::new(&["notes/a.md"]);
        for path in &paths {
            home.write(path, WRITTEN);
        }
        let written: Vec<_> = paths
            .iter()
            .map(|path| (path.as_str(), Some(WRITTEN)))
            .collect();
        assert!(home.expect(&written));
        let found = home.pass();
        assert_eq!(found.len(), paths.len());
        assert!(
            found
                .iter()
                .all(|(_, reason)| *reason == Some(IngestReason::Changed))
        );
        assert_eq!(home.controller.full_scan_count(), 2);
    }

    #[test]
    fn a_path_the_tracked_files_do_not_settle_needs_the_rebuild() {
        let mut home = Home::new(&["notes/a.md", "Top.md", "deep/er/c.md"]);
        home.controller
            .insert_retire_candidate("notes/offered.md".to_owned());
        home.controller.insert_oversized("notes/huge.md".to_owned());
        let fine = ("notes/a.md", Some(WRITTEN));
        for path in [
            // Not a name a hint may carry.
            "",
            "../a.md",
            "notes//a.md",
            "notes\\a.md",
            // Decides what is captured, or never is.
            "notes/.dohc-access",
            ".dohc/files.toml",
            ".dohc/visibility.toml",
            "notes/.DS_Store",
            // A folder no tracked file is in, or in another spelling.
            "other/a.md",
            "Notes/new.md",
            "note/new.md",
            // The name of a folder, or another spelling of a known file.
            "notes",
            "deep/ER",
            "top.md",
            "notes/A.md",
            // Known, but not tracked.
            "notes/offered.md",
            "notes/huge.md",
        ] {
            home.refuses(&[(path, Some(WRITTEN)), fine]);
        }
        // Two new files that differ only by case, and one dohc did not write.
        home.refuses(&[("notes/x.md", Some(WRITTEN)), ("notes/X.md", Some(WRITTEN))]);
        home.refuses(&[("notes/x.md", None), fine]);
    }

    #[test]
    fn a_pull_waits_for_the_first_scan_and_for_a_pass_under_way() {
        let none = BTreeMap::new();
        assert!(!ReconcileController::new().expect_pulled(BTreeMap::new(), &none, 10));
        let mut home = Home::new(&["notes/a.md"]);
        home.write("notes/a.md", "someone's");
        home.controller.mark_dirty();
        home.plan().unwrap();
        home.refuses(&[("notes/a.md", Some(WRITTEN))]);
    }

    /// dohc wrote it, and only the last pass or only History has it.
    #[test]
    fn a_file_history_and_the_last_pass_disagree_on_needs_the_rebuild() {
        let mut home = Home::new(&["notes/a.md"]);
        let mut expect = |path: &str, in_history| {
            let others = BTreeMap::from([(path.to_owned(), in_history)]);
            home.controller.expect_pulled(BTreeMap::new(), &others, 10)
        };
        assert!(!expect("notes/a.md", false));
        assert!(!expect("notes/b.md", true));
        assert!(expect("notes/a.md", true));
        assert!(expect("notes/b.md", false));
    }

    #[test]
    fn new_files_stay_within_the_file_limit() {
        let mut home = Home::new(&["notes/a.md"]);
        let written = |paths: &[&str]| -> BTreeMap<String, Option<String>> {
            paths
                .iter()
                .map(|path| ((*path).to_owned(), Some(sha(WRITTEN))))
                .collect()
        };
        let none = BTreeMap::new();
        let two = written(&["notes/b.md", "notes/c.md"]);
        assert!(!home.controller.expect_pulled(two, &none, 2));
        assert_eq!(home.controller.tracked_len(), 1);
        // One too large to read counts, as it does in a full scan.
        let bounds = ScanBounds::builder().max_file_bytes(6).build();
        home.scanner = Scanner::new(bounds).unwrap();
        home.write("notes/huge.md", "too large");
        home.controller.mark_dirty();
        assert_eq!(home.pass(), []);
        let one = written(&["notes/a.md", "notes/b.md"]);
        assert!(!home.controller.expect_pulled(one.clone(), &none, 2));
        std::fs::remove_file(home.scratch.path().join("notes/huge.md")).unwrap();
        home.controller.mark_dirty();
        assert_eq!(home.pass(), []);
        // So does one capture read and found too large to keep.
        home.controller.insert_oversized("notes/huge.md".to_owned());
        assert!(!home.controller.expect_pulled(one.clone(), &none, 2));
        home.controller.mark_dirty();
        assert_eq!(home.pass(), []);
        assert!(home.controller.expect_pulled(one, &none, 2));
        assert_eq!(home.controller.tracked_len(), 2);
    }

    #[test]
    fn a_full_scan_is_owed_until_one_is_recorded_or_given_up() {
        if !crate::observation::root_supports_scoped_spelling(
            ScratchDir::new_named("spelling").unwrap().path(),
        ) {
            return;
        }
        let mut home = Home::new(&["notes/a.md", "notes/b.md"]);
        assert!(!home.controller.rescan_if_owed());
        for given_up in [false, true] {
            home.write("notes/b.md", if given_up { "again" } else { "mine" });
            assert!(home.expect(&[("notes/a.md", None)]));
            assert_eq!(home.pass(), []);
            assert!(home.controller.rescan_if_owed());
            home.fail();
            home.fail();
            assert!(home.controller.full_scan_owed);
            if given_up {
                home.fail();
                assert!(!home.controller.is_dirty());
            } else {
                assert_eq!(home.pass(), changed("notes/b.md"));
            }
            assert!(!home.controller.rescan_if_owed());
        }
    }
}
