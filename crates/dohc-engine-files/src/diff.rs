//! Scan-generation diff ("hash-changed"): compare a prior scan generation's
//! manifest against a fresh listing to classify **added / changed / removed**.
//!
//! Classification is by content hash and size, never mtime. The manifest's
//! recorded mtime feeds only the scanner's hash-reuse short-circuit (see
//! [`crate::scan::FileEntry`]). The classification predicate is factored into
//! [`diff_core`] behind a seam so the seeded-bug proof (a flipped hash
//! comparison) exercises the real machinery with only the predicate mutated.
//! A differential test whose two sides share the predicate passes against a
//! flipped comparison, so the harness must catch exactly this class of bug.

use crate::bounds::ScanBounds;
use crate::error::FilesError;
use crate::folder_names::HistoryFolders;
use crate::identity::FileIdentity;
use crate::scan::{FileEntry, ScanListing};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// One entry in a prior scan generation's manifest: what a file's size and hash
/// were when it was last reconciled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestEntry {
    pub size: u64,
    pub sha256: String,
    /// The mtime (ms since epoch) observed by the scan that hashed `sha256`,
    /// or `0` when no trustworthy observation exists. Only a non-zero value
    /// authorizes the scanner's hash-reuse short-circuit (see
    /// [`crate::scan::FileEntry`]); `0` always re-hashes.
    pub mtime_ms: i64,
    /// Which file the path named when that scan read it, recorded only
    /// beside a non-zero `mtime_ms`, except for a file past the size History
    /// keeps. A hint, never part of the diff.
    pub file_identity: Option<FileIdentity>,
}

impl ManifestEntry {
    /// The recorded hash and the identity to keep beside it, when a file
    /// found at this entry's path with this size and mtime still has that
    /// hash, so its content need not be read. A file moved over another can
    /// bring the same size and mtime, so an identity `found` there on
    /// `volume`, the one where identities last, has to be the recorded one.
    /// One that can't be compared isn't kept: it could be another file's.
    pub(crate) fn hash_without_reading(
        &self,
        size: u64,
        mtime_ms: i64,
        found: Option<FileIdentity>,
        volume: Option<u64>,
    ) -> Option<(String, Option<FileIdentity>)> {
        let found = found.filter(|found| found.is_on(volume));
        let same = mtime_ms != 0
            && self.mtime_ms == mtime_ms
            && self.size == size
            && found.is_none_or(|found| {
                self.file_identity
                    .is_some_and(|recorded| !recorded.replaced_by(found))
            });
        same.then(|| (self.sha256.clone(), found.or(self.file_identity)))
    }
}

/// A prior scan generation as a path → (size, hash) manifest. `BTreeMap` keeps
/// iteration deterministic (no `HashMap` in ordered output).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScanManifest {
    entries: BTreeMap<String, ManifestEntry>,
    /// The folder names of every file History has, which a scan lists its
    /// files under. It covers more files than `entries`, which leave out
    /// those not on disk yet.
    history_folders: Arc<HistoryFolders>,
}

impl ScanManifest {
    /// An empty manifest (the baseline before the first scan).
    pub fn empty() -> Self {
        ScanManifest::default()
    }

    /// Build a manifest from explicit (path, entry) pairs — used to reconstruct
    /// a prior scan generation from a persisted/golden manifest (e.g. the
    /// differential harness's fixture manifests). A later insert for the same
    /// path wins.
    pub fn from_entries(entries: impl IntoIterator<Item = (String, ManifestEntry)>) -> Self {
        ScanManifest {
            entries: entries.into_iter().collect(),
            history_folders: Arc::default(),
        }
    }

    /// The same manifest, whose scans name each folder as `history_folders`
    /// does.
    pub fn with_history_folders(mut self, history_folders: Arc<HistoryFolders>) -> Self {
        self.history_folders = history_folders;
        self
    }

    pub fn history_folders(&self) -> &Arc<HistoryFolders> {
        &self.history_folders
    }

    /// Whether a tracked file is below exactly this folder.
    pub(crate) fn has_folder(&self, folder: &str) -> bool {
        let below = format!("{folder}/");
        self.entries
            .range::<str, _>((
                std::ops::Bound::Excluded(below.as_str()),
                std::ops::Bound::Unbounded,
            ))
            .next()
            .is_some_and(|(path, _)| path.starts_with(&below))
    }

    /// The prior entry for a path, if tracked.
    pub fn get(&self, path: &str) -> Option<&ManifestEntry> {
        self.entries.get(path)
    }

    pub(crate) fn insert(&mut self, path: String, entry: ManifestEntry) {
        self.entries.insert(path, entry);
    }

    /// Mutable access for the reconcile controller's mtime-refresh pass; the
    /// entry's content identity (size + hash) is never rewritten through this.
    pub(crate) fn entry_mut(&mut self, path: &str) -> Option<&mut ManifestEntry> {
        self.entries.get_mut(path)
    }

    pub(crate) fn remove(&mut self, path: &str) {
        self.entries.remove(path);
    }

    /// Drop the paths the floor excludes. The scanner never lists them, so
    /// their absence could never be confirmed.
    pub(crate) fn drop_excluded(&mut self) {
        self.entries
            .retain(|path, _| !crate::floor::is_excluded_file(path));
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Whether the manifest is empty.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Every entry, in path order.
    pub fn iter(&self) -> impl Iterator<Item = (&String, &ManifestEntry)> + Clone {
        self.entries.iter()
    }
}

/// The classified difference between a prior manifest and a current listing.
/// Each vector is sorted by path (deterministic).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScanDiff {
    pub added: Vec<FileEntry>,
    pub changed: Vec<FileEntry>,
    pub removed: Vec<String>,
    /// Previously-tracked paths that are still on disk but whose content the
    /// scan did not read: over the size cap, or evicted by a cloud provider
    /// (present in the current listing's `skipped` set). These must not be
    /// classified `removed` — the file exists. The reconcile keeps them
    /// tracked at their last-known-good content (see `reconcile.rs`). A file that
    /// is truly gone from disk (absent from both files and skipped) is the only
    /// thing that reaches `removed`.
    pub retained_unread: Vec<String>,
    /// Previously-tracked paths whose absence is not trustworthy because the
    /// path itself, or an ancestor directory, failed during this scan. Like an
    /// unread retain, reconcile carries the prior manifest entry forward and
    /// never emits a destructive retire.
    pub unconfirmed_removed: Vec<String>,
}

impl ScanDiff {
    /// Total number of actionable diff entries (retained is a no-op disposition,
    /// so it is excluded from the bound count).
    pub fn len(&self) -> usize {
        self.added.len() + self.changed.len() + self.removed.len()
    }

    /// Whether the diff is empty (the scan converged with the prior generation).
    pub fn is_empty(&self) -> bool {
        self.added.is_empty()
            && self.changed.is_empty()
            && self.removed.is_empty()
            && self.retained_unread.is_empty()
            && self.unconfirmed_removed.is_empty()
    }
}

/// Compare `prior` against `current`, bounded by `bounds.max_diff_entries`.
pub fn diff_scans(
    prior: &ScanManifest,
    current: &ScanListing,
    bounds: &ScanBounds,
) -> Result<ScanDiff, FilesError> {
    diff_core(prior, current, is_unchanged, bounds.max_diff_entries)
}

/// The real change predicate: a file is unchanged iff both its size and its
/// content hash match the prior manifest. Comparing size too is a cheap guard,
/// but the hash is the authority.
fn is_unchanged(prior: &ManifestEntry, current: &FileEntry) -> bool {
    prior.size == current.size && prior.sha256 == current.sha256
}

/// The diff engine, generic over the "unchanged" predicate so a seeded-bug test
/// can flip the hash comparison and prove the differential harness catches it.
///
/// The `max_entries` cap bounds the WORKING SET during construction, not after:
/// `added + changed + removed` is checked as each entry is classified, so a
/// runaway diff fails closed with [`FilesError::DiffTooLarge`] before it
/// allocates the whole result (retained-unread is a no-op disposition and does
/// not count against the cap).
fn diff_core<F>(
    prior: &ScanManifest,
    current: &ScanListing,
    is_unchanged: F,
    max_entries: usize,
) -> Result<ScanDiff, FilesError>
where
    F: Fn(&ManifestEntry, &FileEntry) -> bool,
{
    let too_large = || FilesError::DiffTooLarge { cap: max_entries };

    let mut added = Vec::new();
    let mut changed = Vec::new();
    for file in &current.files {
        match prior.entries.get(&file.path) {
            Some(prior_entry) if is_unchanged(prior_entry, file) => {}
            Some(_) => changed.push(file.clone()),
            None => added.push(file.clone()),
        }
        if added.len() + changed.len() > max_entries {
            return Err(too_large());
        }
    }

    // Presence is both tracked files and the skipped (over-cap or evicted)
    // set: a path present in either still exists on disk.
    let present: BTreeMap<&str, ()> = current
        .files
        .iter()
        .map(|f| (f.path.as_str(), ()))
        .collect();
    let skipped_present: BTreeMap<&str, ()> = current
        .skipped
        .iter()
        .map(|s| (s.path.as_str(), ()))
        .collect();

    let failed_paths: Vec<&str> = current
        .failed
        .iter()
        .map(|failed| failed.path.as_str())
        .collect();

    let mut removed = Vec::new();
    let mut retained_unread = Vec::new();
    let mut unconfirmed_removed = Vec::new();
    for path in prior.entries.keys() {
        if present.contains_key(path.as_str()) {
            continue; // classified unchanged/changed above
        }
        if skipped_present.contains_key(path.as_str()) {
            // Still on disk, only unread (over the cap or evicted) → retain,
            // never remove.
            retained_unread.push(path.clone());
        } else if under_failed(&failed_paths, path) {
            // A directory read failure taints every descendant; a file-level
            // failure protects that exact path. Fail safe toward retention.
            unconfirmed_removed.push(path.clone());
        } else {
            // Absent from disk entirely → removed.
            removed.push(path.clone());
            if added.len() + changed.len() + removed.len() > max_entries {
                return Err(too_large());
            }
        }
    }

    added.sort_by(|a, b| a.path.cmp(&b.path));
    changed.sort_by(|a, b| a.path.cmp(&b.path));
    removed.sort();
    retained_unread.sort();
    unconfirmed_removed.sort();
    Ok(ScanDiff {
        added,
        changed,
        removed,
        retained_unread,
        unconfirmed_removed,
    })
}

/// Whether `path` is, or lies below, a path the scan failed to read.
fn under_failed(failed_paths: &[&str], path: &str) -> bool {
    failed_paths.iter().any(|failed| {
        failed.is_empty()
            || path == *failed
            || path
                .strip_prefix(failed)
                .is_some_and(|remainder| remainder.starts_with('/'))
    })
}

/// The `candidates` the manifest does not track that `current` shows gone:
/// neither listed nor skipped, and under no path the scan failed to read.
pub(crate) fn gone_untracked<'a>(
    prior: &ScanManifest,
    current: &ScanListing,
    candidates: impl IntoIterator<Item = &'a String>,
) -> Vec<String> {
    let mut candidates = candidates
        .into_iter()
        .filter(|path| prior.get(path.as_str()).is_none())
        .peekable();
    if candidates.peek().is_none() {
        return Vec::new();
    }
    let present: BTreeSet<&str> = current
        .files
        .iter()
        .map(|file| file.path.as_str())
        .chain(current.skipped.iter().map(|skipped| skipped.path.as_str()))
        .collect();
    let failed_paths: Vec<&str> = current
        .failed
        .iter()
        .map(|failed| failed.path.as_str())
        .collect();
    candidates
        .filter(|path| {
            !present.contains(path.as_str()) && !under_failed(&failed_paths, path.as_str())
        })
        .cloned()
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A scan that can't tell which volume it is on keeps the hash, and the
    /// next one that can still finds the file moved over it.
    #[test]
    fn a_hash_kept_unchecked_keeps_the_identity_it_was_read_with() {
        let file = |inode| FileIdentity::Unix {
            device: 7,
            inode,
            born_ns: 1,
        };
        let recorded = ManifestEntry {
            size: 5,
            sha256: "old".to_owned(),
            mtime_ms: 9,
            file_identity: Some(file(1)),
        };
        let kept = recorded.hash_without_reading(5, 9, Some(file(2)), None);
        assert_eq!(kept, Some(("old".to_owned(), Some(file(1)))));
        let found = |inode| recorded.hash_without_reading(5, 9, Some(file(inode)), Some(7));
        assert_eq!(found(2), None);
        assert_eq!(found(1), kept);
    }
}
