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
use crate::folder_names::{FolderNamer, NamedFolder, OtherNames, RespelledFolder};
use crate::hash::{
    HashInput, HashOutcome, HashPool, HashRun, PostHashExpectation, PostHashProbe, mtime_ms,
};
use crate::identity::FileIdentity;
use crate::media::media_type_for_path;
use crate::search_policy::{
    PathFloor, SearchPolicySnapshot, classify_engine_file_path, read_engine_search_policy,
};
use std::borrow::Cow;
use std::cell::Cell;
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
/// difference, any entry without a recorded mtime, and another file at the
/// path re-hash the bytes.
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
    /// A reused hash gets the identity this walk read. On Windows, where a
    /// volume may list none, it otherwise keeps the one recorded with it.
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
    /// The folders whose name on disk is not History's only name for them,
    /// outer folders before those inside. A scoped scan lists none: it takes
    /// only files the disk stores exactly as History names them.
    pub respelled_folders: Vec<RespelledFolder>,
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
/// workspace actor (pool created once, reused, bounded). A first scan may use a
/// larger pool, dropped when that scan ends.
pub struct Scanner {
    bounds: ScanBounds,
    pool: HashPool,
    scanned: Cell<bool>,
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
            scanned: Cell::new(false),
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

    /// Whether this scanner was restricted to an explicit fixed path list.
    pub(crate) fn has_fixed_paths(&self) -> bool {
        self.paths.is_some()
    }

    /// Whether this scanner has a test I/O fault injector installed.
    pub(crate) fn has_io_faults(&self) -> bool {
        self.io_faults.is_some()
    }

    /// The bounds this scanner enforces.
    pub fn bounds(&self) -> &ScanBounds {
        &self.bounds
    }

    /// The hash pool (exposed so a bound test can read the concurrency gauge).
    pub fn pool(&self) -> &HashPool {
        &self.pool
    }

    /// The larger pool for this scanner's first scan, when that scan has the
    /// files for it. `None` uses the ordinary pool, also when the threads can't
    /// start.
    fn first_scan_pool(&self, files: usize) -> Option<HashPool> {
        if self.scanned.replace(true) {
            return None;
        }
        let workers = self.bounds.first_scan_hash_workers?.get().min(files);
        if workers <= self.pool.workers() {
            return None;
        }
        HashPool::with_gauge(
            workers,
            self.bounds.read_buffer_bytes(),
            self.bounds.max_file_bytes,
            Arc::clone(self.pool.gauge()),
        )
        .ok()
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
        let (outcome, _has_hard_linked_files) =
            self.scan_for_capture_with_link_flag(root, prior, oversized, token)?;
        Ok(outcome)
    }

    pub(crate) fn scan_for_capture_with_link_flag(
        &self,
        root: &Path,
        prior: &ScanManifest,
        oversized: &std::collections::BTreeSet<String>,
        token: &CancellationToken,
    ) -> Result<(ScanOutcome, bool), FilesError> {
        let root = canonical_dir(root)?;
        let (candidates, has_hard_linked_files) = match self.enumerate(&root, prior, token)? {
            EnumOutcome::Cancelled => return Ok((ScanOutcome::Cancelled, false)),
            EnumOutcome::Completed {
                mut files,
                skipped,
                failed,
                respelled_folders,
                has_hard_linked_files,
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
                (
                    Enumerated {
                        files,
                        skipped,
                        failed,
                        respelled_folders,
                    },
                    has_hard_linked_files,
                )
            }
        };

        // The hash-reuse short-circuit: a candidate whose size
        // and mtime both match its prior entry keeps the recorded hash; every
        // other candidate becomes a hash input. Inputs stay in candidate
        // order, so `outcomes` (indexed by input) can be consumed sequentially
        // against the non-reused candidates below. A volume that can give a
        // file another identity would have it read again on every scan, so
        // identities only count on the root's volume, where they last.
        let volume = FileIdentity::move_volume(&root);
        let mut reused: Vec<Option<(String, Option<FileIdentity>)>> =
            Vec::with_capacity(candidates.files.len());
        let mut inputs: Vec<HashInput> = Vec::new();
        let mut post_hash: Vec<PostHashExpectation> = Vec::new();
        for candidate in &candidates.files {
            let hash = prior.get(&candidate.rel).and_then(|entry| {
                entry.hash_without_reading(
                    candidate.size,
                    candidate.mtime_ms,
                    candidate.file_identity,
                    volume,
                )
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
        let first_scan_pool = self.first_scan_pool(inputs.len());
        let pool = first_scan_pool.as_ref().unwrap_or(&self.pool);
        let outcomes =
            match pool.hash_batched_with_post_stat(&inputs, &post_hash, post_hash_probe, token)? {
                HashRun::Cancelled => return Ok((ScanOutcome::Cancelled, false)),
                HashRun::Completed { outcomes } => outcomes,
            };

        let Enumerated {
            files: candidate_files,
            mut skipped,
            mut failed,
            respelled_folders,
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
                HashOutcome::Cancelled => return Ok((ScanOutcome::Cancelled, false)),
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
        Ok((
            ScanOutcome::Completed(ScanListing {
                files,
                skipped,
                failed,
                respelled_folders,
            }),
            has_hard_linked_files,
        ))
    }

    /// Scoped fast-path scan for already-tracked, single-link regular files.
    ///
    /// Probes metadata/attributes before opening content so dataless cloud
    /// files are never downloaded and hard links, symlinks, directories,
    /// missing files, over-cap files, spelling mismatches, and I/O errors on
    /// hinted paths immediately escalate to [`ScopedScanOutcome::EscalateToFull`].
    /// `ignored_or_noise_paths` must still exist on disk as single-link regular
    /// files; any vanished or non-regular alias escalates to full. Unpaired
    /// extras that fail a precondition are skipped for this pass rather than
    /// escalating.
    pub(crate) fn scan_scoped_existing_for_capture(
        &self,
        root: &Path,
        prior: &ScanManifest,
        tracked_paths: &[String],
        extra_unpaired_paths: &[String],
        ignored_or_noise_paths: &[String],
        token: &CancellationToken,
    ) -> Result<ScopedScanOutcome, FilesError> {
        if self.paths.is_some()
            || self.io_faults.is_some()
            || !crate::observation::root_supports_scoped_spelling(root)
        {
            return Ok(ScopedScanOutcome::EscalateToFull);
        }
        let root = canonical_dir(root)?;
        scoped::scan_existing(
            &root,
            &self.bounds,
            prior,
            tracked_paths,
            extra_unpaired_paths,
            ignored_or_noise_paths,
            token,
        )
    }

    /// Enumerate every tracked candidate under `root`, bounded and cancellable.
    /// Each is opened where the disk stores it and listed under History's name
    /// for its folder.
    fn enumerate(
        &self,
        root: &Path,
        prior: &ScanManifest,
        token: &CancellationToken,
    ) -> Result<EnumOutcome, FilesError> {
        if let Some(paths) = &self.paths {
            return self.enumerate_paths(root, paths, token);
        }
        let mut namer = FolderNamer::new(root, prior);
        let lister = Lister::new(root);
        let mut stack: Vec<(PathBuf, Option<OtherNames>)> = vec![(root.to_path_buf(), None)];
        let mut files: Vec<Candidate> = Vec::new();
        let mut skipped: Vec<SkippedPath> = Vec::new();
        let mut failed: Vec<FailedPath> = Vec::new();
        let mut has_hard_linked_files = false;
        // Total filesystem entries traversed (files + skipped + directories +
        // anything else iterated). Bounds the DFS working set so a
        // directory-heavy tree cannot grow the stack unbounded.
        let mut entries: usize = 0;

        while let Some((dir, names)) = stack.pop() {
            if token.is_cancelled() {
                return Ok(EnumOutcome::Cancelled);
            }
            // Normalize this parent once for its children without retaining
            // another path string for every queued directory.
            let dir_rel =
                normalized_path(&dir.strip_prefix(root).unwrap_or(&dir).to_string_lossy())
                    .into_owned();
            let folder = NamedFolder::new(dir_rel, names);
            let injected_read_dir = self.injected(&folder.history, ScanIoOperation::ReadDir);
            let entries_here = match injected_read_dir {
                Some(err) if dir == root => {
                    return Err(FilesError::scan_io(&dir, display(&dir), &err));
                }
                Some(err) => {
                    failed.push(FailedPath {
                        path: folder.history,
                        kind: err.kind(),
                    });
                    self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                    continue;
                }
                None => match lister.list(&dir) {
                    Ok(listing) => listing,
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(err) if dir == root => {
                        return Err(FilesError::scan_io(&dir, display(&dir), &err));
                    }
                    Err(err) => {
                        failed.push(FailedPath {
                            path: folder.history,
                            kind: err.kind(),
                        });
                        self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                        continue;
                    }
                },
            };
            for entry in entries_here {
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
                            path: folder.history.clone(),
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
                let rel = namer.file(&folder, &normalized_name);
                let kind = match self.injected(&rel, ScanIoOperation::FileType) {
                    Some(err) => {
                        failed.push(FailedPath {
                            path: rel,
                            kind: err.kind(),
                        });
                        self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                        continue;
                    }
                    None => match entry.kind() {
                        Ok(kind) => kind,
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
                if kind == Kind::Folder {
                    if !floor::segment_is_ignored(&floor::normalize_segment(&name)) {
                        let names = namer.below(&folder, &normalized_name);
                        stack.push((path, names));
                    }
                    continue;
                }
                if kind != Kind::File {
                    continue;
                }
                let normalized = floor::normalize_segment(&name);
                if floor::segment_is_ignored(&normalized)
                    || floor::is_database_sidecar_normalized(&normalized)
                    || normalized.ends_with(".conflict")
                {
                    continue;
                }
                let facts = match self.injected(&rel, ScanIoOperation::Metadata) {
                    Some(err) => {
                        failed.push(FailedPath {
                            path: rel,
                            kind: err.kind(),
                        });
                        self.check_file_bound(files.len(), skipped.len(), failed.len())?;
                        continue;
                    }
                    None => match entry.facts() {
                        Ok(Some(facts)) => facts,
                        // Became a link after its kind was read: skip.
                        Ok(None) => continue,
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
                has_hard_linked_files |= facts.hard_linked;
                let size = facts.size;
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
                    evicted: self.evicted(&rel, facts.dataless),
                    file_identity: facts.file_identity,
                    rel,
                    abs: path,
                    size,
                    mtime_ms: facts.mtime_ms,
                });
                // Fail closed on the max-files bound — never truncate.
                self.check_file_bound(files.len(), skipped.len(), failed.len())?;
            }
        }

        Ok(EnumOutcome::Completed {
            files,
            skipped,
            failed,
            respelled_folders: namer.respelled,
            has_hard_linked_files,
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
        #[cfg(windows)]
        let resolved_root = FileIdentity::resolve_root(root);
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
                    #[cfg(windows)]
                    let file_identity = resolved_root
                        .as_ref()
                        .and_then(|root| FileIdentity::of_regular_file(&root.join(relative)));
                    #[cfg(not(windows))]
                    let file_identity = walk_identity(&m);
                    files.push(Candidate {
                        rel: rel.clone(),
                        abs,
                        size,
                        mtime_ms: mtime_ms(&m),
                        evicted: self.evicted(rel, is_dataless(&m)),
                        file_identity,
                    });
                }
            }
            self.check_file_bound(files.len(), skipped.len(), failed.len())?;
        }
        Ok(EnumOutcome::Completed {
            files,
            skipped,
            failed,
            respelled_folders: Vec::new(),
            has_hard_linked_files: false,
        })
    }

    fn evicted(&self, path: &str, dataless: bool) -> bool {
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

/// Whether `.dohc/files.toml` stops the engine tracking `path`, which no prior
/// scan has. A policy capture cannot read counts as narrowing, since capture
/// holds until it can. The secret floor is never narrowed.
fn policy_narrows(policy: &SearchPolicySnapshot, path: &str) -> bool {
    if policy.holds_file_capture() {
        return true;
    }
    classify_engine_file_path(path) == PathFloor::Tracked && !policy.admits_new_file(path)
}

struct Candidate {
    rel: String,
    abs: PathBuf,
    size: u64,
    mtime_ms: i64,
    /// A cloud provider such as iCloud Drive evicted the content.
    evicted: bool,
    /// The identity read with the size and mtime, when the system gives one.
    file_identity: Option<FileIdentity>,
}

/// Lists folders for the walk. A Windows volume that keeps file IDs lists
/// them with each name, which `read_dir` leaves out.
struct Lister {
    #[cfg(windows)]
    volume: Option<u64>,
}

impl Lister {
    fn new(root: &Path) -> Self {
        #[cfg(not(windows))]
        let _ = root;
        Self {
            // A virtual drive can call itself NTFS and list none.
            #[cfg(windows)]
            volume: FileIdentity::move_volume(root)
                .filter(|_| dohc_windows_files::in_place::list_with_ids(root).is_ok()),
        }
    }

    fn list(
        &self,
        folder: &Path,
    ) -> std::io::Result<Box<dyn Iterator<Item = std::io::Result<WalkEntry>>>> {
        #[cfg(windows)]
        if let Some(volume) = self.volume {
            let listing = dohc_windows_files::in_place::list_with_ids(folder)?;
            return Ok(Box::new(listing.map(move |entry| {
                entry.map(|entry| WalkEntry::WithId(entry, volume))
            })));
        }
        Ok(Box::new(
            std::fs::read_dir(folder)?.map(|entry| entry.map(WalkEntry::Std)),
        ))
    }
}

// A walk holds one at a time, and a box would cost every Unix file one.
#[cfg_attr(windows, allow(clippy::large_enum_variant))]
enum WalkEntry {
    Std(std::fs::DirEntry),
    /// With the serial number of the volume its ID is from.
    #[cfg(windows)]
    WithId(dohc_windows_files::in_place::Entry, u64),
}

#[derive(PartialEq, Eq)]
enum Kind {
    Folder,
    File,
    Other,
}

struct WalkFacts {
    size: u64,
    mtime_ms: i64,
    file_identity: Option<FileIdentity>,
    hard_linked: bool,
    dataless: bool,
}

impl WalkEntry {
    fn file_name(&self) -> std::ffi::OsString {
        match self {
            Self::Std(entry) => entry.file_name(),
            #[cfg(windows)]
            Self::WithId(entry, _) => entry.name.clone(),
        }
    }

    fn kind(&self) -> std::io::Result<Kind> {
        let (folder, file) = match self {
            Self::Std(entry) => {
                let file_type = entry.file_type()?;
                (file_type.is_dir(), file_type.is_file())
            }
            #[cfg(windows)]
            Self::WithId(entry, _) => (entry.folder, !entry.link),
        };
        Ok(match (folder, file) {
            (true, _) => Kind::Folder,
            (_, true) => Kind::File,
            _ => Kind::Other,
        })
    }

    /// `None` for anything but a regular file.
    fn facts(&self) -> std::io::Result<Option<WalkFacts>> {
        match self {
            Self::Std(entry) => {
                let metadata = entry.metadata()?;
                Ok(metadata.is_file().then(|| WalkFacts {
                    size: metadata.len(),
                    mtime_ms: mtime_ms(&metadata),
                    file_identity: walk_identity(&metadata),
                    hard_linked: is_hard_linked(&metadata),
                    dataless: is_dataless(&metadata),
                }))
            }
            #[cfg(windows)]
            Self::WithId(entry, volume) => Ok((!entry.folder && !entry.link).then(|| WalkFacts {
                size: entry.size,
                mtime_ms: entry.modified.map_or(0, crate::hash::unix_ms),
                file_identity: entry.id.and_then(|id| FileIdentity::windows(*volume, id)),
                hard_linked: false,
                dataless: false,
            })),
        }
    }
}

fn is_hard_linked(metadata: &std::fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        metadata.nlink() > 1
    }
    #[cfg(not(unix))]
    {
        let _ = metadata;
        false
    }
}

/// Whether macOS marks the file dataless: its content lives only with a
/// cloud provider. Reading `st_flags` does not download it.
fn is_dataless(metadata: &std::fs::Metadata) -> bool {
    #[cfg(target_os = "macos")]
    {
        use std::os::macos::fs::MetadataExt;
        const SF_DATALESS: u32 = 0x4000_0000;
        metadata.st_flags() & SF_DATALESS != 0
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = metadata;
        false
    }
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
    respelled_folders: Vec<RespelledFolder>,
}

/// Outcome of a scoped single-link regular-file capture scan.
#[derive(Debug)]
pub(crate) enum ScopedScanOutcome {
    Completed(ScanListing),
    EscalateToFull,
    Cancelled,
}

enum EnumOutcome {
    Completed {
        files: Vec<Candidate>,
        skipped: Vec<SkippedPath>,
        failed: Vec<FailedPath>,
        respelled_folders: Vec<RespelledFolder>,
        has_hard_linked_files: bool,
    },
    Cancelled,
}

mod scoped {
    use super::{FileEntry, FilesError, ScanBounds, ScanListing, ScopedScanOutcome, mtime_ms};
    use crate::diff::{ManifestEntry, ScanManifest};
    use crate::identity::FileIdentity;
    use crate::media::media_type_for_path;
    use std::path::Path;
    use tokio_util::sync::CancellationToken;

    #[cfg(any(unix, windows))]
    enum ProbeOne {
        Entry(FileEntry),
        Escalate,
        Cancelled,
    }

    #[cfg(unix)]
    pub(super) fn scan_existing(
        root: &Path,
        bounds: &ScanBounds,
        prior: &ScanManifest,
        tracked_paths: &[String],
        extra_unpaired_paths: &[String],
        ignored_or_noise_paths: &[String],
        token: &CancellationToken,
    ) -> Result<ScopedScanOutcome, FilesError> {
        use rustix::fs::{Mode, OFlags};

        let Ok(root_fd) = rustix::fs::open(
            root,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        ) else {
            return Ok(ScopedScanOutcome::EscalateToFull);
        };
        let volume = FileIdentity::move_volume(root);

        for rel in ignored_or_noise_paths {
            if token.is_cancelled() {
                return Ok(ScopedScanOutcome::Cancelled);
            }
            let Some((_, _, stat)) = unix_open_parent_and_stat(&root_fd, rel) else {
                return Ok(ScopedScanOutcome::EscalateToFull);
            };
            if !unix_is_single_link_regular(&stat) {
                return Ok(ScopedScanOutcome::EscalateToFull);
            }
        }

        let canonical_root = if cfg!(target_os = "macos") {
            std::fs::canonicalize(root).ok()
        } else {
            None
        };
        let mut buffer = vec![0u8; bounds.read_buffer_bytes()];
        let mut files = Vec::with_capacity(tracked_paths.len() + extra_unpaired_paths.len());

        for rel in tracked_paths {
            if token.is_cancelled() {
                return Ok(ScopedScanOutcome::Cancelled);
            }
            let Some(prior_entry) = prior.get(rel) else {
                return Ok(ScopedScanOutcome::EscalateToFull);
            };
            match unix_probe_and_read(
                root,
                canonical_root.as_deref(),
                &root_fd,
                bounds,
                rel,
                prior_entry,
                volume,
                &mut buffer,
                token,
            ) {
                ProbeOne::Entry(entry) => files.push(entry),
                ProbeOne::Escalate => return Ok(ScopedScanOutcome::EscalateToFull),
                ProbeOne::Cancelled => return Ok(ScopedScanOutcome::Cancelled),
            }
        }

        for rel in extra_unpaired_paths {
            if token.is_cancelled() {
                return Ok(ScopedScanOutcome::Cancelled);
            }
            let Some(prior_entry) = prior.get(rel) else {
                continue;
            };
            match unix_probe_and_read(
                root,
                canonical_root.as_deref(),
                &root_fd,
                bounds,
                rel,
                prior_entry,
                volume,
                &mut buffer,
                token,
            ) {
                ProbeOne::Entry(entry) => files.push(entry),
                // Unpaired extras never force a full scan on precondition failure.
                ProbeOne::Escalate => continue,
                ProbeOne::Cancelled => return Ok(ScopedScanOutcome::Cancelled),
            }
        }

        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(ScopedScanOutcome::Completed(ScanListing {
            files,
            skipped: Vec::new(),
            failed: Vec::new(),
            respelled_folders: Vec::new(),
        }))
    }

    #[cfg(unix)]
    enum DirRef<'a> {
        Root(&'a rustix::fd::OwnedFd),
        Owned(rustix::fd::OwnedFd),
    }

    #[cfg(unix)]
    impl DirRef<'_> {
        fn as_fd(&self) -> rustix::fd::BorrowedFd<'_> {
            use rustix::fd::AsFd;
            match self {
                DirRef::Root(fd) => fd.as_fd(),
                DirRef::Owned(fd) => fd.as_fd(),
            }
        }
    }

    #[cfg(unix)]
    fn unix_open_parent_and_stat<'a>(
        root_fd: &'a rustix::fd::OwnedFd,
        rel: &str,
    ) -> Option<(DirRef<'a>, std::ffi::CString, rustix::fs::Stat)> {
        use rustix::fs::{AtFlags, Mode, OFlags};

        let mut dir = DirRef::Root(root_fd);
        let mut segments = rel.split('/').peekable();
        while let Some(segment) = segments.next() {
            if segment.is_empty() || matches!(segment, "." | "..") {
                return None;
            }
            let cstr = std::ffi::CString::new(segment.as_bytes()).ok()?;
            if segments.peek().is_some() {
                let next = rustix::fs::openat(
                    dir.as_fd(),
                    &cstr,
                    OFlags::RDONLY
                        | OFlags::DIRECTORY
                        | OFlags::NOFOLLOW
                        | OFlags::NONBLOCK
                        | OFlags::CLOEXEC,
                    Mode::empty(),
                )
                .ok()?;
                dir = DirRef::Owned(next);
            } else {
                let stat =
                    rustix::fs::statat(dir.as_fd(), &cstr, AtFlags::SYMLINK_NOFOLLOW).ok()?;
                return Some((dir, cstr, stat));
            }
        }
        None
    }

    #[cfg(unix)]
    #[allow(clippy::unnecessary_fallible_conversions, clippy::useless_conversion)]
    fn unix_is_single_link_regular(stat: &rustix::fs::Stat) -> bool {
        rustix::fs::FileType::from_raw_mode(stat.st_mode) == rustix::fs::FileType::RegularFile
            && u64::try_from(stat.st_nlink).unwrap_or(u64::MAX) == 1
    }

    #[cfg(unix)]
    fn unix_is_dataless(stat: &rustix::fs::Stat) -> bool {
        #[cfg(target_os = "macos")]
        {
            const SF_DATALESS: u32 = 0x4000_0000;
            stat.st_flags & SF_DATALESS != 0
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = stat;
            false
        }
    }

    #[cfg(unix)]
    #[allow(clippy::unnecessary_fallible_conversions, clippy::useless_conversion)]
    fn unix_stat_mtime_ms(stat: &rustix::fs::Stat) -> i64 {
        let seconds = i64::from(stat.st_mtime);
        if seconds < 0 {
            return 0;
        }
        let nanos = i64::try_from(stat.st_mtime_nsec).unwrap_or(0).max(0);
        let ms = i128::from(seconds)
            .saturating_mul(1000)
            .saturating_add(i128::from(nanos / 1_000_000));
        ms.min(i128::from(i64::MAX)) as i64
    }

    #[cfg(unix)]
    #[allow(clippy::unnecessary_fallible_conversions, clippy::useless_conversion)]
    fn unix_stat_identity_tuple(stat: &rustix::fs::Stat) -> Option<(u64, u64, u64, i64)> {
        if !unix_is_single_link_regular(stat) || unix_is_dataless(stat) {
            return None;
        }
        Some((
            u64::try_from(stat.st_dev).ok()?,
            u64::try_from(stat.st_ino).ok()?,
            u64::try_from(stat.st_size).ok()?,
            unix_stat_mtime_ms(stat),
        ))
    }

    #[cfg(unix)]
    fn unix_metadata_is_dataless(metadata: &std::fs::Metadata) -> bool {
        #[cfg(target_os = "macos")]
        {
            use std::os::macos::fs::MetadataExt;
            const SF_DATALESS: u32 = 0x4000_0000;
            metadata.st_flags() & SF_DATALESS != 0
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = metadata;
            false
        }
    }

    #[cfg(unix)]
    #[allow(clippy::too_many_arguments)]
    fn unix_probe_and_read(
        root: &Path,
        canonical_root: Option<&Path>,
        root_fd: &rustix::fd::OwnedFd,
        bounds: &ScanBounds,
        rel: &str,
        prior_entry: &ManifestEntry,
        volume: Option<u64>,
        buffer: &mut [u8],
        token: &CancellationToken,
    ) -> ProbeOne {
        use rustix::fs::{Mode, OFlags};
        use sha2::Digest;
        use std::io::Read;
        use std::os::unix::fs::MetadataExt;

        let Some((parent, leaf, stat)) = unix_open_parent_and_stat(root_fd, rel) else {
            return ProbeOne::Escalate;
        };
        let Some((stat_dev, stat_ino, stat_size, stat_mtime_ms)) = unix_stat_identity_tuple(&stat)
        else {
            return ProbeOne::Escalate;
        };
        if stat_size > bounds.max_file_bytes
            || !crate::observation::exact_disk_spelling_matches(root, canonical_root, rel)
        {
            return ProbeOne::Escalate;
        }

        // Hash-reuse fast path: zero content open, preserving Unix birth-time identity refresh.
        if prior_entry
            .hash_without_reading(stat_size, stat_mtime_ms, None, volume)
            .is_some()
        {
            let Ok(md) = std::fs::symlink_metadata(root.join(rel)) else {
                return ProbeOne::Escalate;
            };
            if !md.is_file()
                || unix_metadata_is_dataless(&md)
                || md.dev() != stat_dev
                || md.ino() != stat_ino
                || md.nlink() != 1
                || md.len() != stat_size
                || mtime_ms(&md) != stat_mtime_ms
            {
                return ProbeOne::Escalate;
            }
            let file_identity = FileIdentity::of_metadata(&md);
            if let Some((sha256, file_identity)) =
                prior_entry.hash_without_reading(stat_size, stat_mtime_ms, file_identity, volume)
            {
                return ProbeOne::Entry(FileEntry {
                    media_type: media_type_for_path(rel),
                    path: rel.to_owned(),
                    size: stat_size,
                    mtime_ms: stat_mtime_ms,
                    sha256,
                    file_identity,
                });
            }
        }

        let Ok(fd) = rustix::fs::openat(
            parent.as_fd(),
            &leaf,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        ) else {
            return ProbeOne::Escalate;
        };
        let mut file = std::fs::File::from(fd);
        let Ok(open_md) = file.metadata() else {
            return ProbeOne::Escalate;
        };
        if !open_md.is_file()
            || unix_metadata_is_dataless(&open_md)
            || open_md.dev() != stat_dev
            || open_md.ino() != stat_ino
            || open_md.nlink() != 1
            || open_md.len() != stat_size
            || mtime_ms(&open_md) != stat_mtime_ms
        {
            return ProbeOne::Escalate;
        }

        let mut hasher = sha2::Sha256::new();
        let mut bytes: u64 = 0;
        loop {
            if token.is_cancelled() {
                return ProbeOne::Cancelled;
            }
            let read = match file.read(buffer) {
                Ok(0) => break,
                Ok(read) => read,
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return ProbeOne::Escalate,
            };
            bytes = bytes.saturating_add(read as u64);
            if bytes > bounds.max_file_bytes {
                return ProbeOne::Escalate;
            }
            if let Some(chunk) = buffer.get(..read) {
                hasher.update(chunk);
            }
        }

        // Post-hash race fence: verify both the hashed descriptor and a full
        // ancestor re-walk from `root_fd` still name the same unchanged file.
        let stable = file.metadata().is_ok_and(|fmd| {
            fmd.is_file()
                && !unix_metadata_is_dataless(&fmd)
                && fmd.dev() == stat_dev
                && fmd.ino() == stat_ino
                && fmd.nlink() == 1
                && fmd.len() == bytes
                && fmd.len() == stat_size
                && mtime_ms(&fmd) == stat_mtime_ms
        }) && unix_open_parent_and_stat(root_fd, rel)
            .and_then(|(_, _, post_stat)| unix_stat_identity_tuple(&post_stat))
            .is_some_and(|post| post == (stat_dev, stat_ino, stat_size, stat_mtime_ms));

        let (stable_mtime_ms, file_identity) = if stable && stat_mtime_ms != 0 {
            (stat_mtime_ms, FileIdentity::of_file(&file))
        } else {
            (0, None)
        };

        ProbeOne::Entry(FileEntry {
            media_type: media_type_for_path(rel),
            path: rel.to_owned(),
            size: bytes,
            mtime_ms: stable_mtime_ms,
            sha256: dohc_engine_storage::hex(&hasher.finalize()),
            file_identity,
        })
    }

    #[cfg(windows)]
    pub(super) fn scan_existing(
        root: &Path,
        bounds: &ScanBounds,
        prior: &ScanManifest,
        tracked_paths: &[String],
        extra_unpaired_paths: &[String],
        ignored_or_noise_paths: &[String],
        token: &CancellationToken,
    ) -> Result<ScopedScanOutcome, FilesError> {
        let Some(resolved_root) = FileIdentity::resolve_root(root) else {
            return Ok(ScopedScanOutcome::EscalateToFull);
        };
        let volume = FileIdentity::move_volume(root);

        for rel in ignored_or_noise_paths {
            if token.is_cancelled() {
                return Ok(ScopedScanOutcome::Cancelled);
            }
            let Some((full, _leaf)) = windows_join_relative(&resolved_root, rel) else {
                return Ok(ScopedScanOutcome::EscalateToFull);
            };
            let Ok((entry_file, found)) = dohc_windows_files::in_place::open_entry(&full) else {
                return Ok(ScopedScanOutcome::EscalateToFull);
            };
            let Ok(md) = entry_file.metadata() else {
                return Ok(ScopedScanOutcome::EscalateToFull);
            };
            if found != full || !md.is_file() || crate::identity::link_count(&entry_file) != Some(1)
            {
                return Ok(ScopedScanOutcome::EscalateToFull);
            }
        }

        let mut buffer = vec![0u8; bounds.read_buffer_bytes()];
        let mut files = Vec::with_capacity(tracked_paths.len() + extra_unpaired_paths.len());

        for rel in tracked_paths {
            if token.is_cancelled() {
                return Ok(ScopedScanOutcome::Cancelled);
            }
            let Some(prior_entry) = prior.get(rel) else {
                return Ok(ScopedScanOutcome::EscalateToFull);
            };
            match windows_probe_and_read(
                &resolved_root,
                bounds,
                rel,
                prior_entry,
                volume,
                &mut buffer,
                token,
            ) {
                ProbeOne::Entry(entry) => files.push(entry),
                ProbeOne::Escalate => return Ok(ScopedScanOutcome::EscalateToFull),
                ProbeOne::Cancelled => return Ok(ScopedScanOutcome::Cancelled),
            }
        }

        for rel in extra_unpaired_paths {
            if token.is_cancelled() {
                return Ok(ScopedScanOutcome::Cancelled);
            }
            let Some(prior_entry) = prior.get(rel) else {
                continue;
            };
            match windows_probe_and_read(
                &resolved_root,
                bounds,
                rel,
                prior_entry,
                volume,
                &mut buffer,
                token,
            ) {
                ProbeOne::Entry(entry) => files.push(entry),
                // Unpaired extras never force a full scan on precondition failure.
                ProbeOne::Escalate => continue,
                ProbeOne::Cancelled => return Ok(ScopedScanOutcome::Cancelled),
            }
        }

        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(ScopedScanOutcome::Completed(ScanListing {
            files,
            skipped: Vec::new(),
            failed: Vec::new(),
            respelled_folders: Vec::new(),
        }))
    }

    #[cfg(windows)]
    fn windows_join_relative(
        resolved_root: &Path,
        rel: &str,
    ) -> Option<(std::path::PathBuf, String)> {
        let mut full = resolved_root.to_path_buf();
        let mut leaf = None;
        for segment in rel.split('/') {
            if segment.is_empty()
                || matches!(segment, "." | "..")
                || segment.contains(['\\', ':', '\0'])
            {
                return None;
            }
            full.push(segment);
            leaf = Some(segment);
        }
        Some((full, leaf?.to_owned()))
    }

    #[cfg(windows)]
    fn windows_probe_and_read(
        resolved_root: &Path,
        bounds: &ScanBounds,
        rel: &str,
        prior_entry: &ManifestEntry,
        volume: Option<u64>,
        buffer: &mut [u8],
        token: &CancellationToken,
    ) -> ProbeOne {
        use sha2::Digest;
        use std::io::Read;

        let Some((full, leaf)) = windows_join_relative(resolved_root, rel) else {
            return ProbeOne::Escalate;
        };
        let Ok((entry_file, found)) = dohc_windows_files::in_place::open_entry(&full) else {
            return ProbeOne::Escalate;
        };
        if found != full {
            return ProbeOne::Escalate;
        }
        let Ok(md) = entry_file.metadata() else {
            return ProbeOne::Escalate;
        };
        if !md.is_file() || crate::identity::link_count(&entry_file) != Some(1) {
            return ProbeOne::Escalate;
        }
        let Ok(stored_leaf) = dohc_windows_files::stored_leaf_name(&full) else {
            return ProbeOne::Escalate;
        };
        if stored_leaf != std::ffi::OsStr::new(&leaf) {
            return ProbeOne::Escalate;
        }
        let stat_size = md.len();
        if stat_size > bounds.max_file_bytes {
            return ProbeOne::Escalate;
        }
        let stat_mtime_ms = mtime_ms(&md);

        // Hash-reuse fast path: attributes-only probe, zero content open.
        let file_identity = FileIdentity::of_file(&entry_file);
        if let Some((sha256, file_identity)) =
            prior_entry.hash_without_reading(stat_size, stat_mtime_ms, file_identity, volume)
        {
            return ProbeOne::Entry(FileEntry {
                media_type: media_type_for_path(rel),
                path: rel.to_owned(),
                size: stat_size,
                mtime_ms: stat_mtime_ms,
                sha256,
                file_identity,
            });
        }

        let Ok(mut content_file) = dohc_windows_files::in_place::open_file(&full) else {
            return ProbeOne::Escalate;
        };
        let Ok(open_md) = content_file.metadata() else {
            return ProbeOne::Escalate;
        };
        if !open_md.is_file()
            || open_md.len() != stat_size
            || mtime_ms(&open_md) != stat_mtime_ms
            || crate::identity::link_count(&content_file) != Some(1)
        {
            return ProbeOne::Escalate;
        }
        let same_as_entry = content_file
            .try_clone()
            .ok()
            .and_then(|cloned| {
                Some((
                    same_file::Handle::from_file(entry_file).ok()?,
                    same_file::Handle::from_file(cloned).ok()?,
                ))
            })
            .is_some_and(|(a, b)| a == b);
        if !same_as_entry {
            return ProbeOne::Escalate;
        }

        let mut hasher = sha2::Sha256::new();
        let mut bytes: u64 = 0;
        loop {
            if token.is_cancelled() {
                return ProbeOne::Cancelled;
            }
            let read = match content_file.read(buffer) {
                Ok(0) => break,
                Ok(read) => read,
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return ProbeOne::Escalate,
            };
            bytes = bytes.saturating_add(read as u64);
            if bytes > bounds.max_file_bytes {
                return ProbeOne::Escalate;
            }
            if let Some(chunk) = buffer.get(..read) {
                hasher.update(chunk);
            }
        }

        let stable = content_file.metadata().is_ok_and(|fmd| {
            fmd.is_file()
                && fmd.len() == bytes
                && fmd.len() == stat_size
                && mtime_ms(&fmd) == stat_mtime_ms
        }) && dohc_windows_files::in_place::open_entry(&full)
            .ok()
            .filter(|(post_file, post_found)| {
                *post_found == full
                    && post_file.metadata().is_ok_and(|pmd| {
                        pmd.is_file() && pmd.len() == stat_size && mtime_ms(&pmd) == stat_mtime_ms
                    })
                    && crate::identity::link_count(post_file) == Some(1)
            })
            .and_then(|(post_file, _)| {
                let cloned = content_file.try_clone().ok()?;
                Some((
                    same_file::Handle::from_file(cloned).ok()?,
                    same_file::Handle::from_file(post_file).ok()?,
                ))
            })
            .is_some_and(|(a, b)| a == b);

        let (stable_mtime_ms, file_identity) = if stable && stat_mtime_ms != 0 {
            (stat_mtime_ms, FileIdentity::of_file(&content_file))
        } else {
            (0, None)
        };

        ProbeOne::Entry(FileEntry {
            media_type: media_type_for_path(rel),
            path: rel.to_owned(),
            size: bytes,
            mtime_ms: stable_mtime_ms,
            sha256: dohc_engine_storage::hex(&hasher.finalize()),
            file_identity,
        })
    }

    #[cfg(not(any(unix, windows)))]
    pub(super) fn scan_existing(
        _root: &Path,
        _bounds: &ScanBounds,
        _prior: &ScanManifest,
        _tracked_paths: &[String],
        _extra_unpaired_paths: &[String],
        _ignored_or_noise_paths: &[String],
        _token: &CancellationToken,
    ) -> Result<ScopedScanOutcome, FilesError> {
        Ok(ScopedScanOutcome::EscalateToFull)
    }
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
    if path.contains('\\') {
        Cow::Owned(path.replace('\\', "/"))
    } else {
        Cow::Borrowed(path)
    }
}

fn display(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}
