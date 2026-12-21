//! The workspace scanner: walk a root into a normalized file listing
//! (path, size, mtime, content hash), respecting the path floor and every
//! resource bound, cooperatively cancellable.
//!
//! The walk is an explicit bounded stack (no recursion — a deep tree cannot
//! blow the call stack) and never follows a symlink: a symlinked directory is
//! not descended and a symlink leaf is excluded from capture (`lstat`,
//! never `stat`). A
//! file that vanishes
//! mid-walk is a benign race and is skipped. Other per-entry readability
//! failures are bounded and reported in [`ScanListing::failed`] while the walk
//! continues, matching the TS capture posture. The workspace root and all
//! structural/resource bounds remain fail-closed.

use crate::bounds::{OverCapPolicy, ScanBounds};
use crate::diff::ScanManifest;
use crate::error::FilesError;
use crate::floor;
use crate::hash::{
    HashInput, HashOutcome, HashPool, HashRun, PostHashExpectation, PostHashProbe, mtime_ms,
};
use crate::identity::FileIdentity;
use crate::media::media_type_for_path;
use crate::search_policy::{
    PathFloor, SearchPolicySnapshot, classify_engine_file_path, read_engine_search_policy,
    resolve_effective_policy,
};
use std::borrow::Cow;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// One tracked file in a normalized listing.
///
/// The content hash is the source of truth: the diff classifies
/// added/changed/removed by size and sha256, never by mtime. `mtime_ms` has
/// exactly one job. When a file's size and mtime both equal a prior manifest
/// entry's recorded pairing (both non-zero), [`Scanner::scan_with_prior`]
/// reuses that entry's hash without reading the file. Any size or mtime
/// difference, and any entry without a recorded mtime, re-hashes the bytes.
/// This is the standard git tradeoff: a same-size edit that forges its mtime
/// back to the recorded value goes unseen until the next event changes the
/// file's size or mtime.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileEntry {
    pub path: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub sha256: String,
    pub media_type: &'static str,
    /// Which file the path named when this size, mtime and hash were read,
    /// or `None` without a non-zero mtime or when the system gives none.
    /// A reused hash keeps the identity this walk read on Unix and the one
    /// recorded with that hash on Windows, whose walk reads no file IDs.
    pub file_identity: Option<FileIdentity>,
}

/// Why a seen file was excluded from the tracked listing (bounded, reported —
/// never silent).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkipReason {
    /// The file exceeded `max_file_bytes` under [`OverCapPolicy::Skip`].
    OverCap,
    /// A cloud provider such as iCloud Drive evicted the content of a file
    /// the prior manifest tracks. Reading it would download it again.
    Evicted,
    /// Capture already acknowledged this path and it still exceeds both ownership caps.
    Unowned,
}

/// A file that was seen but not tracked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedPath {
    pub path: String,
    pub size: u64,
    pub reason: SkipReason,
}

/// A path the scan could not inspect or hash. A failed directory path protects
/// every prior manifest entry below it from retirement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailedPath {
    pub path: String,
    pub kind: ErrorKind,
}

/// Injectable read seam for deterministic cross-platform unreadable-path
/// tests. Production scanners have no injector and perform the real operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ScanIoOperation {
    ReadDir,
    FileType,
    Metadata,
    Hash,
}

/// Supplies a synthetic io error for a specific bounded scan unit.
pub trait ScanIoFaultInjector: Send + Sync {
    fn error(&self, path: &str, operation: ScanIoOperation) -> Option<std::io::Error>;

    /// Whether to treat `path` as evicted. Only a file provider can make a
    /// real one.
    fn evicted(&self, _path: &str) -> bool {
        false
    }
}

/// A completed scan: the tracked files (sorted by path) plus the seen-but-
/// skipped set (sorted by path).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScanListing {
    pub files: Vec<FileEntry>,
    pub skipped: Vec<SkippedPath>,
    pub failed: Vec<FailedPath>,
}

impl ScanListing {
    /// Whether the scan completed with one or more unreadable paths. Callers
    /// surface this as a degraded capture outcome while still applying every
    /// safe, independently-observed path.
    pub fn degraded(&self) -> bool {
        !self.failed.is_empty()
    }
}

/// The outcome of a scan.
#[derive(Debug)]
pub enum ScanOutcome {
    /// The scan finished and produced a listing.
    Completed(ScanListing),
    /// The token tripped at a between-unit boundary; NO listing is produced, so
    /// no downstream capture/reconcile can act on a partial view.
    Cancelled,
}

/// Owns the fixed hash-worker pool and the resource bounds. One scanner per
/// workspace actor (pool created once, reused, bounded).
pub struct Scanner {
    bounds: ScanBounds,
    pool: HashPool,
    io_faults: Option<Arc<dyn ScanIoFaultInjector>>,
    paths: Option<Vec<String>>,
}

impl Scanner {
    /// Build a scanner with the given bounds, spinning up the fixed hash pool.
    pub fn new(bounds: ScanBounds) -> Result<Self, FilesError> {
        let pool = HashPool::new(
            bounds.hash_workers(),
            bounds.read_buffer_bytes(),
            bounds.max_file_bytes,
        )?;
        Ok(Scanner {
            bounds,
            pool,
            io_faults: None,
            paths: None,
        })
    }

    /// Build a scanner with an injectable per-unit io-error seam. This exists
    /// for the `env.permission-denied` oracle because reliable ACL denial is
    /// not portable across the test hosts; production uses [`Scanner::new`].
    pub fn new_with_io_faults(
        bounds: ScanBounds,
        io_faults: Arc<dyn ScanIoFaultInjector>,
    ) -> Result<Self, FilesError> {
        let mut scanner = Self::new(bounds)?;
        scanner.io_faults = Some(io_faults);
        Ok(scanner)
    }

    /// Restrict enumeration to exact paths for an operation's reconciliation.
    pub fn with_paths(mut self, paths: Option<Vec<String>>) -> Self {
        self.paths = paths;
        self
    }

    /// The bounds this scanner enforces.
    pub fn bounds(&self) -> &ScanBounds {
        &self.bounds
    }

    /// The hash pool (exposed so a bound test can read the concurrency gauge).
    pub fn pool(&self) -> &HashPool {
        &self.pool
    }

    /// Scan `root` into a normalized listing, hashing every tracked file.
    pub fn scan(&self, root: &Path, token: &CancellationToken) -> Result<ScanOutcome, FilesError> {
        self.scan_with_prior(root, &ScanManifest::empty(), token)
    }

    /// Scan `root`, short-circuiting the hash for any file whose size and
    /// mtime both match its `prior` manifest entry: the entry's recorded hash
    /// is reused and the file is never read. A zero mtime on either side
    /// always hashes (no recorded pairing exists — see
    /// [`FileEntry`]). A reused file cannot surface a read failure, so a file
    /// that became unreadable without changing size or mtime stays tracked at
    /// its last-known-good content instead of degrading the scan.
    ///
    /// A tracked file whose content a cloud provider evicted is not read
    /// either, since reading it downloads it: it is skipped as
    /// [`SkipReason::Evicted`], so the reconcile retains its last-known
    /// content and a policy narrowing still retires it. An untracked evicted
    /// file is hashed, which downloads it, so a rename or a rebuilt store
    /// still sees its content, unless `.dohc/files.toml` narrows it.
    pub fn scan_with_prior(
        &self,
        root: &Path,
        prior: &ScanManifest,
        token: &CancellationToken,
    ) -> Result<ScanOutcome, FilesError> {
        self.scan_for_capture(root, prior, &Default::default(), token)
    }

    pub(crate) fn scan_for_capture(
        &self,
        root: &Path,
        prior: &ScanManifest,
        oversized: &std::collections::BTreeSet<String>,
        token: &CancellationToken,
    ) -> Result<ScanOutcome, FilesError> {
        let root = canonical_dir(root)?;
        let candidates = match self.enumerate(&root, token)? {
            EnumOutcome::Cancelled => return Ok(ScanOutcome::Cancelled),
            EnumOutcome::Completed {
                mut files,
                skipped,
                failed,
            } => {
                // Deterministic order: sort by path before hashing so result
                // indices are stable regardless of readdir order.
                files.sort_by(|a, b| a.rel.cmp(&b.rel));
                let mut skipped = skipped;
                // This is a disposition, never a substitute hash. Keep the
                // path present for untracked retire candidates (e.g. Y.Docs).
                if !oversized.is_empty() {
                    files.retain(|file| {
                        if crate::bounds::exceeds_capture_caps(file.size)
                            && !file.evicted
                            && oversized.contains(&file.rel)
                            && prior.get(&file.rel).is_none()
                        {
                            skipped.push(SkippedPath {
                                path: file.rel.clone(),
                                size: file.size,
                                reason: SkipReason::Unowned,
                            });
                            return false;
                        }
                        true
                    });
                }
                let mut policy = None;
                let (evicted, files): (Vec<_>, Vec<_>) = files.into_iter().partition(|file| {
                    file.evicted
                        && (prior.get(&file.rel).is_some() || {
                            let policy =
                                policy.get_or_insert_with(|| read_engine_search_policy(&root));
                            policy_narrows(policy, &file.rel)
                        })
                });
                skipped.extend(evicted.into_iter().map(|file| SkippedPath {
                    path: file.rel,
                    size: file.size,
                    reason: SkipReason::Evicted,
                }));
                skipped.sort_by(|a, b| a.path.cmp(&b.path));
                let mut failed = failed;
                failed.sort_by(|a, b| a.path.cmp(&b.path));
                Enumerated {
                    files,
                    skipped,
                    failed,
                }
            }
        };

        // The hash-reuse short-circuit: a candidate whose size
        // and mtime both match its prior entry keeps the recorded hash; every
        // other candidate becomes a hash input. Inputs stay in candidate
        // order, so `outcomes` (indexed by input) can be consumed sequentially
        // against the non-reused candidates below.
        let mut reused: Vec<Option<(String, Option<FileIdentity>)>> =
            Vec::with_capacity(candidates.files.len());
        let mut inputs: Vec<HashInput> = Vec::new();
        let mut post_hash: Vec<PostHashExpectation> = Vec::new();
        for candidate in &candidates.files {
            let hash = prior.get(&candidate.rel).and_then(|entry| {
                (candidate.mtime_ms != 0
                    && entry.mtime_ms == candidate.mtime_ms
                    && entry.size == candidate.size)
                    .then(|| {
                        let file_identity = if cfg!(windows) {
                            entry.file_identity
                        } else {
                            candidate.file_identity
                        };
                        (entry.sha256.clone(), file_identity)
                    })
            });
            if hash.is_none() {
                inputs.push(HashInput {
                    index: inputs.len(),
                    abs: candidate.abs.clone(),
                });
                post_hash.push(PostHashExpectation {
                    probe_path: self.io_faults.as_ref().map(|_| candidate.rel.clone()),
                    size: candidate.size,
                    mtime_ms: candidate.mtime_ms,
                });
            }
            reused.push(hash);
        }

        let post_hash_probe = self.io_faults.as_ref().map(|faults| {
            let faults = Arc::clone(faults);
            Arc::new(move |path: &str| {
                faults
                    .error(path, ScanIoOperation::Hash)
                    .map(|err| err.kind())
            }) as PostHashProbe
        });
        let outcomes = match self.pool.hash_batched_with_post_stat(
            &inputs,
            &post_hash,
            post_hash_probe,
            token,
        )? {
            HashRun::Cancelled => return Ok(ScanOutcome::Cancelled),
            HashRun::Completed { outcomes } => outcomes,
        };

        let Enumerated {
            files: candidate_files,
            mut skipped,
            mut failed,
        } = candidates;
        let mut files = Vec::with_capacity(candidate_files.len());
        let mut outcomes = outcomes.into_iter();
        for (index, candidate) in candidate_files.into_iter().enumerate() {
            if let Some((sha256, file_identity)) = reused[index].take() {
                files.push(FileEntry {
                    media_type: media_type_for_path(&candidate.rel),
                    path: candidate.rel,
                    size: candidate.size,
                    mtime_ms: candidate.mtime_ms,
                    sha256,
                    file_identity,
                });
                continue;
            }
            let Some(outcome) = outcomes.next() else {
                // One outcome per non-reused candidate; a shortfall is an
                // internal accounting bug, surfaced rather than panicking.
                return Err(FilesError::PoolUnavailable {
                    reason: "hash pool dropped a result",
                });
            };
            match outcome {
                HashOutcome::Hashed {
                    sha256,
                    bytes,
                    stable_mtime_ms,
                    file_identity,
                } => {
                    // The candidate mtime comes from the enumerate-time stat,
                    // but the hashed bytes come from a later read. A same-size
                    // write inside that gap would pair the stale mtime with the
                    // new bytes' hash, and an mtime-preserving restore of the
                    // original bytes would then reuse the wrong hash forever.
                    // Re-stat after hashing: the entry carries the enumerate
                    // mtime only when the post-hash (size, mtime) equals the
                    // enumerate observation — the file provably sat still
                    // across the whole stat→read→stat window. Any drift, or a
                    // failed re-stat, records 0 (no pairing) and the next scan
                    // re-hashes. The hash worker performs that path stat
                    // immediately after the byte stream, retaining the race
                    // fence without a serial second pass here.
                    files.push(FileEntry {
                        media_type: media_type_for_path(&candidate.rel),
                        path: candidate.rel,
                        // The metadata size and the streamed byte count agree in
                        // the absence of a concurrent truncation; trust the streamed
                        // count (what was actually hashed).
                        size: bytes,
                        mtime_ms: stable_mtime_ms,
                        sha256,
                        file_identity,
                    })
                }
                // Vanished between enumeration and hashing: benign race, skip.
                HashOutcome::Vanished => {}
                // Grew past the cap after enumeration measured it under: move it
                // to the skipped set (re-stat for the current size), same
                // disposition enumeration gives an over-cap file.
                HashOutcome::OverCap => {
                    let size = std::fs::metadata(&candidate.abs)
                        .map(|m| m.len())
                        .unwrap_or(0);
                    skipped.push(SkippedPath {
                        path: candidate.rel,
                        size,
                        reason: SkipReason::OverCap,
                    });
                }
                HashOutcome::Cancelled => return Ok(ScanOutcome::Cancelled),
                HashOutcome::Io { kind } => {
                    failed.push(FailedPath {
                        path: candidate.rel,
                        kind,
                    });
                }
                // Defensive: hash_batched already fails closed on a worker
                // panic, so this arm is unreachable in practice.
                HashOutcome::Panicked => {
                    return Err(FilesError::PoolUnavailable {
                        reason: "a hash worker panicked",
                    });
                }
            }
        }

        // Two-sided accounting: one outcome per non-reused candidate means the
        // iterator must be exactly exhausted here, not merely never short.
        if outcomes.next().is_some() {
            return Err(FilesError::PoolUnavailable {
                reason: "hash pool produced an extra result",
            });
        }

        // A stream-detected over-cap may have appended to `skipped` out of
        // order; restore the by-path sort.
        skipped.sort_by(|a, b| a.path.cmp(&b.path));
        failed.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(ScanOutcome::Completed(ScanListing {
            files,
            skipped,
            failed,
        }))
    }

    /// Enumerate every tracked candidate under `root`, bounded and cancellable.
    fn enumerate(&self, root: &Path, token: &CancellationToken) -> Result<EnumOutcome, FilesError> {
        if let Some(paths) = &self.paths {
            return self.enumerate_paths(root, paths, token);
        }
        let mut stack: Vec<PathBuf> = vec![root.to_path_buf()];
        let mut files: Vec<Candidate> = Vec::new();
        let mut skipped: Vec<SkippedPath> = Vec::new();
        let mut failed: Vec<FailedPath> = Vec::new();
        // Total filesystem entries traversed (files + skipped + directories +
        // anything else iterated). Bounds the DFS working set so a
        // directory-heavy tree cannot grow the stack unbounded.
        let mut entries: usize = 0;

        while let Some(dir) = stack.pop() {
            if token.is_cancelled() {
                return Ok(EnumOutcome::Cancelled);
            }
            // Normalize this parent once for its children without retaining
            // another path string for every queued directory.
            let dir_rel =
                normalized_path(&dir.strip_prefix(root).unwrap_or(&dir).to_string_lossy())
                    .into_owned();
            let injected_read_dir = self.injected(&dir_rel, ScanIoOperation::ReadDir);
            let read_dir = match injected_read_dir {
                Some(err) if dir == root => {
                    return Err(FilesError::scan_io(&dir, display(&dir), &err));
                }
                Some(err) => {
                    failed.push(FailedPath {
                        path: dir_rel,
                        kind: err.kind(),
                    });
                    self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                    continue;
                }
                None => match std::fs::read_dir(&dir) {
                    Ok(rd) => rd,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(err) if dir == root => {
                        return Err(FilesError::scan_io(&dir, display(&dir), &err));
                    }
                    Err(err) => {
                        failed.push(FailedPath {
                            path: dir_rel,
                            kind: err.kind(),
                        });
                        self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                        continue;
                    }
                },
            };
            for entry in read_dir {
                // Between-unit cancellation: per directory entry.
                if token.is_cancelled() {
                    return Ok(EnumOutcome::Cancelled);
                }
                // Bound the total traversal (dirs included) — fail closed rather
                // than grow the working set unbounded.
                entries = entries.saturating_add(1);
                if entries > self.bounds.max_entries {
                    return Err(FilesError::TooManyEntries {
                        cap: self.bounds.max_entries,
                    });
                }
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(err) => {
                        failed.push(FailedPath {
                            path: dir_rel.clone(),
                            kind: err.kind(),
                        });
                        self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                        continue;
                    }
                };
                let name = entry.file_name();
                let path = dir.join(&name);
                let name = name.to_string_lossy();
                let normalized_name = normalized_path(&name);
                let mut rel = String::with_capacity(dir_rel.len() + 1 + normalized_name.len());
                if !dir_rel.is_empty() {
                    rel.push_str(&dir_rel);
                    rel.push('/');
                }
                rel.push_str(&normalized_name);
                let file_type = match self.injected(&rel, ScanIoOperation::FileType) {
                    Some(err) => {
                        failed.push(FailedPath {
                            path: rel,
                            kind: err.kind(),
                        });
                        self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                        continue;
                    }
                    None => match entry.file_type() {
                        Ok(ft) => ft,
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(err) => {
                            failed.push(FailedPath {
                                path: rel,
                                kind: err.kind(),
                            });
                            self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                            continue;
                        }
                    },
                };
                if file_type.is_dir() {
                    if !floor::segment_is_ignored(&floor::normalize_segment(&name)) {
                        stack.push(path);
                    }
                    continue;
                }
                if !file_type.is_file() && !file_type.is_symlink() {
                    continue;
                }
                let normalized = floor::normalize_segment(&name);
                if file_type.is_symlink()
                    || floor::segment_is_ignored(&normalized)
                    || floor::is_database_sidecar_normalized(&normalized)
                    || normalized.ends_with(".conflict")
                {
                    continue;
                }
                let metadata = match self.injected(&rel, ScanIoOperation::Metadata) {
                    Some(err) => {
                        failed.push(FailedPath {
                            path: rel,
                            kind: err.kind(),
                        });
                        self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                        continue;
                    }
                    None => match entry.metadata() {
                        Ok(md) => md,
                        Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(err) => {
                            failed.push(FailedPath {
                                path: rel,
                                kind: err.kind(),
                            });
                            self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                            continue;
                        }
                    },
                };
                // A symlink race (entry became a link after file_type): skip.
                if !metadata.is_file() {
                    continue;
                }
                let size = metadata.len();
                if size > self.bounds.max_file_bytes {
                    match self.bounds.over_cap {
                        OverCapPolicy::Skip => {
                            skipped.push(SkippedPath {
                                path: rel,
                                size,
                                reason: SkipReason::OverCap,
                            });
                            // Over-cap skipped files count toward max_files too,
                            // so a tree of millions of over-cap files also fails
                            // closed instead of growing the skipped set.
                            self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                            continue;
                        }
                        OverCapPolicy::Error => {
                            return Err(FilesError::FileTooLarge {
                                path: rel,
                                size,
                                cap: self.bounds.max_file_bytes,
                            });
                        }
                    }
                }
                files.push(Candidate {
                    evicted: self.evicted(&rel, &metadata),
                    file_identity: walk_identity(&metadata),
                    rel,
                    abs: path,
                    size,
                    mtime_ms: mtime_ms(&metadata),
                });
                // Fail closed on the max-files bound — never truncate.
                self.check_file_bound(files.len(), skipped.len(), failed.len())?;
            }
        }

        Ok(EnumOutcome::Completed {
            files,
            skipped,
            failed,
        })
    }

    fn enumerate_paths(
        &self,
        root: &Path,
        paths: &[String],
        token: &CancellationToken,
    ) -> Result<EnumOutcome, FilesError> {
        let mut files = Vec::new();
        let mut skipped = Vec::new();
        let mut failed = Vec::new();
        for rel in paths {
            if token.is_cancelled() {
                return Ok(EnumOutcome::Cancelled);
            }
            if floor::is_excluded_file(rel) {
                continue;
            }
            let relative = Path::new(rel);
            if !relative
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_)))
            {
                return Err(FilesError::InvalidRoot {
                    reason: "invalid scoped path",
                });
            }
            let mut abs = root.to_path_buf();
            let mut metadata = None;
            for component in relative.components() {
                abs.push(component);
                match std::fs::symlink_metadata(&abs) {
                    Ok(m) if m.file_type().is_symlink() => {
                        metadata = None;
                        break;
                    }
                    Ok(m) => metadata = Some(m),
                    Err(e)
                        if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) =>
                    {
                        metadata = None;
                        break;
                    }
                    Err(e) => {
                        failed.push(FailedPath {
                            path: rel.clone(),
                            kind: e.kind(),
                        });
                        metadata = None;
                        break;
                    }
                }
            }
            if let Some(m) = metadata.filter(|m| m.is_file()) {
                let size = m.len();
                if size > self.bounds.max_file_bytes {
                    match self.bounds.over_cap {
                        OverCapPolicy::Skip => skipped.push(SkippedPath {
                            path: rel.clone(),
                            size,
                            reason: SkipReason::OverCap,
                        }),
                        OverCapPolicy::Error => {
                            return Err(FilesError::FileTooLarge {
                                path: rel.clone(),
                                size,
                                cap: self.bounds.max_file_bytes,
                            });
                        }
                    }
                } else {
                    files.push(Candidate {
                        rel: rel.clone(),
                        abs,
                        size,
                        mtime_ms: mtime_ms(&m),
                        evicted: self.evicted(rel, &m),
                        file_identity: walk_identity(&m),
                    });
                }
            }
            self.check_file_bound(files.len(), skipped.len(), failed.len())?;
        }
        Ok(EnumOutcome::Completed {
            files,
            skipped,
            failed,
        })
    }

    /// Whether macOS marks the file dataless: its content lives only with a
    /// cloud provider. Reading `st_flags` does not download it.
    fn evicted(&self, path: &str, metadata: &std::fs::Metadata) -> bool {
        #[cfg(target_os = "macos")]
        let dataless = {
            use std::os::macos::fs::MetadataExt;
            const SF_DATALESS: u32 = 0x4000_0000;
            metadata.st_flags() & SF_DATALESS != 0
        };
        #[cfg(not(target_os = "macos"))]
        let dataless = {
            let _ = metadata;
            false
        };
        dataless
            || self
                .io_faults
                .as_ref()
                .is_some_and(|faults| faults.evicted(path))
    }

    fn injected(&self, path: &str, operation: ScanIoOperation) -> Option<std::io::Error> {
        self.io_faults
            .as_ref()
            .and_then(|faults| faults.error(path, operation))
    }

    fn check_file_bound(
        &self,
        files: usize,
        skipped: usize,
        failed: usize,
    ) -> Result<(), FilesError> {
        if files.saturating_add(skipped).saturating_add(failed) > self.bounds.max_files {
            return Err(FilesError::TooManyFiles {
                cap: self.bounds.max_files,
            });
        }
        Ok(())
    }
}

/// Whether `.dohc/files.toml` stops the engine tracking `path`. A policy
/// capture cannot read counts as narrowing, since capture holds until it can.
/// The secret floor is never narrowed.
fn policy_narrows(policy: &SearchPolicySnapshot, path: &str) -> bool {
    if policy.holds_file_capture() {
        return true;
    }
    let Some(rules) = &policy.files_policy else {
        return false;
    };
    classify_engine_file_path(path) == PathFloor::Tracked
        && !resolve_effective_policy(path, Some(rules), None).tracked
}

struct Candidate {
    rel: String,
    abs: PathBuf,
    size: u64,
    mtime_ms: i64,
    /// A cloud provider such as iCloud Drive evicted the content.
    evicted: bool,
    /// The identity in the walk's own stat, read with its size and mtime.
    /// Always `None` on Windows, whose directory listing has no file IDs.
    file_identity: Option<FileIdentity>,
}

fn walk_identity(metadata: &std::fs::Metadata) -> Option<FileIdentity> {
    #[cfg(unix)]
    {
        FileIdentity::of_metadata(metadata)
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        None
    }
}

struct Enumerated {
    files: Vec<Candidate>,
    skipped: Vec<SkippedPath>,
    failed: Vec<FailedPath>,
}

enum EnumOutcome {
    Completed {
        files: Vec<Candidate>,
        skipped: Vec<SkippedPath>,
        failed: Vec<FailedPath>,
    },
    Cancelled,
}

/// Resolve the root to a readable directory. Mirrors the kernel's
/// `canonical_workspace_root` intent (reject a non-directory), but does not
/// canonicalize to a `\\?\` path — the scan works with the caller's root and
/// produces root-relative paths, so canonicalization (and its 7.4 prefix
/// hazard) is unnecessary here.
fn canonical_dir(root: &Path) -> Result<PathBuf, FilesError> {
    let metadata = std::fs::metadata(root).map_err(|_| FilesError::InvalidRoot {
        reason: "workspace root does not exist or is unreadable",
    })?;
    if !metadata.is_dir() {
        return Err(FilesError::InvalidRoot {
            reason: "workspace root is not a directory",
        });
    }
    Ok(root.to_path_buf())
}

fn normalized_path(path: &str) -> Cow<'_, str> {
    #[cfg(test)]
    NORMALIZED_COMPONENTS
        .with(|count| count.set(count.get() + Path::new(path).components().count()));
    if path.contains('\\') {
        Cow::Owned(path.replace('\\', "/"))
    } else {
        Cow::Borrowed(path)
    }
}

fn display(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[cfg(test)]
thread_local! {
    static NORMALIZED_COMPONENTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
mod traversal_tests {
    use super::*;
    use dohc_test_scratch::ScratchDir;

    #[test]
    fn scan_rebuilds_paths_after_external_directory_rename() {
        let scratch = ScratchDir::new_named("scan-renamed-paths").unwrap();
        for relative in ["old/深い/note.md", "sibling/note.md", "old/.dohc/hidden.md"] {
            let path = scratch.path().join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, relative).unwrap();
        }
        let scanner = Scanner::new(ScanBounds::default()).unwrap();
        let token = CancellationToken::new();
        let ScanOutcome::Completed(before) = scanner.scan(scratch.path(), &token).unwrap() else {
            panic!("scan cancelled");
        };
        assert_eq!(before.files.len(), 2);
        let prior = ScanManifest::from_entries(before.files.iter().map(|file| {
            (
                file.path.clone(),
                crate::diff::ManifestEntry {
                    size: file.size,
                    sha256: file.sha256.clone(),
                    mtime_ms: file.mtime_ms,
                    file_identity: file.file_identity,
                },
            )
        }));
        std::fs::rename(scratch.path().join("old"), scratch.path().join("new")).unwrap();
        std::fs::write(scratch.path().join("new/深い/note.md"), "external change").unwrap();
        let ScanOutcome::Completed(after) = scanner
            .scan_with_prior(scratch.path(), &prior, &token)
            .unwrap()
        else {
            panic!("scan cancelled");
        };
        assert_eq!(
            after
                .files
                .iter()
                .map(|file| file.path.as_str())
                .collect::<Vec<_>>(),
            ["new/深い/note.md", "sibling/note.md"]
        );
        assert_ne!(before.files[0].sha256, after.files[0].sha256);
        assert_eq!(before.files[1], after.files[1]);
    }
}
