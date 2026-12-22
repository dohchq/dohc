//! Settled filesystem facts, independent of capture ownership and history.

mod folder;

use crate::floor;
use crate::scan::FailedPath;
use folder::{Child, Folder, Kind, RelativeProbe};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::sync::{Arc, Mutex};

const MAX_RING_FACTS: usize = 4096;
const MAX_RING_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObservedEntry {
    pub path: String,
    pub symlink: bool,
    pub size: u64,
    pub modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    pub changed: (i64, i64),
    /// The path as NTFS and APFS compare names by default, so a rename that
    /// changes only case or Unicode normalization never reads as a deletion.
    #[cfg(any(windows, target_vendor = "apple"))]
    pub key: String,
}

impl ObservedEntry {
    /// Folded keys group spellings of one name. A macOS volume can hold
    /// several, such as names that differ only in a zero-width character, and
    /// each keeps its own entry. Windows keeps one per key.
    fn order(&self, other: &Self) -> std::cmp::Ordering {
        #[cfg(windows)]
        {
            self.key().cmp(other.key())
        }
        #[cfg(not(windows))]
        {
            (self.key(), &self.path).cmp(&(other.key(), &other.path))
        }
    }

    fn key(&self) -> &str {
        #[cfg(any(windows, target_vendor = "apple"))]
        {
            &self.key
        }
        #[cfg(not(any(windows, target_vendor = "apple")))]
        {
            &self.path
        }
    }

    /// Whether a write after `started_ms` could keep this entry's size and
    /// times, because they fall within one clock step of it.
    fn racy(&self, started_ms: i64) -> bool {
        let latest = self
            .modified
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .unwrap_or_default();
        #[cfg(unix)]
        let latest = latest.max(std::time::Duration::new(
            u64::try_from(self.changed.0).unwrap_or(0),
            u32::try_from(self.changed.1).unwrap_or(0),
        ));
        // A time with a fraction of a second comes from a clock that steps
        // every few milliseconds. A whole second may come from a volume that
        // keeps only whole or even seconds, such as FAT.
        let step_ms = if latest.subsec_nanos() == 0 {
            2000
        } else {
            100
        };
        let latest_ms = i64::try_from(latest.as_millis()).unwrap_or(i64::MAX);
        latest_ms == 0 || latest_ms.saturating_add(step_ms) > started_ms
    }
}

/// Metadata-only listing, with no hash workers or capture queue. A walker
/// observes one root.
pub struct ObservationWalker {
    bounds: crate::ScanBounds,
    feed: ObservationFeed,
    #[cfg(target_vendor = "apple")]
    ignores_case: std::sync::OnceLock<bool>,
    scoped_spelling_supported: std::sync::OnceLock<bool>,
}

impl ObservationWalker {
    pub fn new(bounds: crate::ScanBounds, feed: ObservationFeed) -> Self {
        Self {
            bounds,
            feed,
            #[cfg(target_vendor = "apple")]
            ignores_case: std::sync::OnceLock::new(),
            scoped_spelling_supported: std::sync::OnceLock::new(),
        }
    }

    fn supports_scoped_spelling(&self, root: &std::path::Path) -> bool {
        *self
            .scoped_spelling_supported
            .get_or_init(|| root_supports_scoped_spelling(root))
    }

    /// Whether names compare as the volume at `root` compares them: always on
    /// Windows, on macOS where the volume ignores case, never elsewhere.
    fn folds_names(&self, root: &std::path::Path) -> bool {
        #[cfg(windows)]
        {
            let _ = root;
            true
        }
        #[cfg(target_vendor = "apple")]
        {
            if let Some(&folds) = self.ignores_case.get() {
                return folds;
            }
            match volume_ignores_case(root) {
                Some(folds) => *self.ignores_case.get_or_init(|| folds),
                // A macOS volume ignores case unless it was formatted otherwise.
                None => true,
            }
        }
        #[cfg(not(any(windows, target_vendor = "apple")))]
        {
            let _ = root;
            false
        }
    }

    pub fn observe(
        &self,
        root: &std::path::Path,
        token: &crate::CancellationToken,
    ) -> Result<bool, crate::FilesError> {
        let started_ms = crate::reconcile::now_ms();
        let (previous_len, previous_racy) = {
            let state = self
                .feed
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            (
                state.listing.len(),
                state.racy.keys().cloned().collect::<BTreeSet<_>>(),
            )
        };
        let content = ContentRule {
            started_ms,
            previous_racy,
            max_file_bytes: self.bounds.max_file_bytes,
        };
        let root_error = |error: &std::io::Error| {
            crate::FilesError::scan_io(root, root.to_string_lossy().into_owned(), error)
        };
        let root_folder = Folder::root(root).map_err(|error| root_error(&error))?;
        let mut listing = Vec::with_capacity(previous_len);
        let mut folder_paths = Vec::new();
        let mut failed = Vec::new();
        let mut digests = BTreeMap::new();
        let mut stack: Vec<(Option<Pending>, String)> = vec![(None, String::new())];
        let folds = self.folds_names(root);
        let mut has_hard_linked_files = false;
        let mut entries = 0;
        while let Some((pending, relative)) = stack.pop() {
            if listing.len() + failed.len() > self.bounds.max_files {
                self.feed.resync();
                return Ok(true);
            }
            if token.is_cancelled() {
                return Ok(false);
            }
            let opened = match &pending {
                None => Ok(root_folder.clone()),
                Some(pending) => {
                    before_open(&relative);
                    pending.open()
                }
            };
            let (dir, children) = match opened.and_then(|dir| {
                let children = dir.list()?;
                Ok((dir, children))
            }) {
                Ok(listed) => listed,
                Err(error) if relative.is_empty() => return Err(root_error(&error)),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => {
                    failed.push(FailedPath {
                        path: relative,
                        kind: error.kind(),
                    });
                    continue;
                }
            };
            #[cfg(any(windows, target_vendor = "apple"))]
            let relative_key = if folds {
                floor::fold_segment(&relative)
            } else {
                String::new()
            };
            let mut folders = Vec::new();
            for child in children {
                if token.is_cancelled() {
                    return Ok(false);
                }
                entries += 1;
                if entries > self.bounds.max_entries
                    || listing.len() + failed.len() > self.bounds.max_files
                {
                    self.feed.resync();
                    return Ok(true);
                }
                let child = match child {
                    Ok(child) => child,
                    Err(error) => {
                        failed.push(FailedPath {
                            path: relative.clone(),
                            kind: error.kind(),
                        });
                        continue;
                    }
                };
                let name = child.name();
                let normalized = floor::normalize_segment(&name);
                if floor::segment_is_ignored(&normalized) {
                    continue;
                }
                let path = if relative.is_empty() {
                    name.into_owned()
                } else {
                    format!("{relative}/{name}")
                };
                let kind = match dir.kind(&child) {
                    Ok(kind) => kind,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(error) => {
                        failed.push(FailedPath {
                            path,
                            kind: error.kind(),
                        });
                        continue;
                    }
                };
                if kind == Kind::Folder {
                    folder_paths.push(path.clone());
                    folders.push((path, child));
                    continue;
                }
                if !matches!(kind, Kind::File | Kind::Symlink) || editor_noise(&normalized) {
                    continue;
                }
                let facts = match dir.facts(&child) {
                    Ok(facts) => facts,
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                    Err(error) => {
                        failed.push(FailedPath {
                            path,
                            kind: error.kind(),
                        });
                        continue;
                    }
                };
                if facts.hard_linked {
                    has_hard_linked_files = true;
                }
                let mut entry = ObservedEntry {
                    #[cfg(any(windows, target_vendor = "apple"))]
                    key: if !folds {
                        path.clone()
                    } else if relative_key.is_empty() {
                        normalized
                    } else {
                        format!("{relative_key}/{normalized}")
                    },
                    path,
                    symlink: facts.symlink,
                    size: facts.size,
                    modified: facts.modified,
                    #[cfg(unix)]
                    changed: facts.changed,
                };
                if let Some(check) = content.check(&dir, &child, &mut entry) {
                    digests.insert(entry.path.clone(), check);
                }
                listing.push(entry);
            }
            // Subfolders open in name order, so a walk keeps folders open the
            // same way on every volume.
            folders.sort_unstable_by(|(a, _), (b, _)| b.cmp(a));
            let siblings = folders.len() > 1;
            for (path, child) in folders {
                let next = Pending::under(&dir, pending.as_ref(), siblings, child);
                stack.push((Some(next), path));
            }
        }
        observe_visibility_policy(
            &root_folder,
            &content,
            &mut listing,
            &mut failed,
            &mut digests,
        );
        self.feed.publish_with_links(
            listing,
            folder_paths,
            digests,
            &failed,
            self.bounds.max_files,
            folds,
            has_hard_linked_files,
        )?;
        Ok(true)
    }

    /// Observe only a bounded set of hinted workspace-relative paths when every
    /// hint is a proven single-link in-place modification of an existing
    /// observed regular file (or a still-present single-link ignored/noise
    /// file). Any membership change, vanished untracked hint, folder/symlink/
    /// hard-link/dataless/spelling ambiguity, or pre-baseline state delegates
    /// cleanly to a full [`Self::observe`].
    pub fn observe_paths(
        &self,
        root: &std::path::Path,
        hints: &[String],
        token: &crate::CancellationToken,
    ) -> Result<bool, crate::FilesError> {
        if hints.is_empty() || !self.supports_scoped_spelling(root) {
            return self.observe(root, token);
        }
        let folds = self.folds_names(root);
        let started_ms = crate::reconcile::now_ms();
        let (tracked_checks, ignored_or_noise_checks, previous_racy) = {
            let state = self
                .feed
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if !state.listing_valid
                || state.has_hard_linked_files
                || state.has_failed_paths
                || state
                    .racy
                    .keys()
                    .any(|path| floor::has_ignored_segment(path))
                || hints.len().saturating_add(state.racy.len())
                    > crate::watch::MAX_SCOPED_WATCH_HINTS
            {
                drop(state);
                return self.observe(root, token);
            }
            let mut tracked_checks: BTreeSet<String> = BTreeSet::new();
            let mut ignored_or_noise_checks: BTreeSet<String> = BTreeSet::new();
            for hint in hints {
                if !is_valid_relative_hint(hint) || crate::watch::is_dohc_full_rescan_path(hint) {
                    drop(state);
                    return self.observe(root, token);
                }
                let key = entry_key(hint, folds);
                if matches_known_folder(&state.folders, &state.folded_folders, hint, &key, folds) {
                    drop(state);
                    return self.observe(root, token);
                }
                if floor::has_ignored_segment(hint) {
                    ignored_or_noise_checks.insert(hint.clone());
                    continue;
                }
                let leaf = hint.rsplit('/').next().unwrap_or(hint);
                if editor_noise(&floor::normalize_segment(leaf)) {
                    if key_group_range(&state.listing, &key).is_some() {
                        drop(state);
                        return self.observe(root, token);
                    }
                    ignored_or_noise_checks.insert(hint.clone());
                    continue;
                }
                if !all_ancestors_in_folders(&state.folders, hint)
                    || !matches_single_regular_entry(&state.listing, hint, &key)
                {
                    drop(state);
                    return self.observe(root, token);
                }
                tracked_checks.insert(hint.clone());
            }
            for racy_path in state.racy.keys() {
                if !is_valid_relative_hint(racy_path)
                    || crate::watch::is_dohc_full_rescan_path(racy_path)
                {
                    drop(state);
                    return self.observe(root, token);
                }
                let key = entry_key(racy_path, folds);
                if !all_ancestors_in_folders(&state.folders, racy_path)
                    || !matches_single_regular_entry(&state.listing, racy_path, &key)
                {
                    drop(state);
                    return self.observe(root, token);
                }
                tracked_checks.insert(racy_path.clone());
            }
            (
                tracked_checks,
                ignored_or_noise_checks,
                state.racy.keys().cloned().collect::<BTreeSet<_>>(),
            )
        };

        let root_folder = match Folder::root(root) {
            Ok(folder) => folder,
            Err(_) => return self.observe(root, token),
        };
        #[cfg(target_os = "macos")]
        let canonical_root = std::fs::canonicalize(root).ok();
        #[cfg(not(target_os = "macos"))]
        let canonical_root: Option<std::path::PathBuf> = None;

        for path in &ignored_or_noise_checks {
            if token.is_cancelled() {
                return Ok(false);
            }
            if !matches!(
                root_folder.probe_relative(path),
                RelativeProbe::File { facts, .. } if !facts.hard_linked
            ) {
                return self.observe(root, token);
            }
        }

        let content = ContentRule {
            started_ms,
            previous_racy,
            max_file_bytes: self.bounds.max_file_bytes,
        };
        let mut updates = Vec::with_capacity(tracked_checks.len());
        let mut digests = BTreeMap::new();
        for path in tracked_checks {
            if token.is_cancelled() {
                return Ok(false);
            }
            let (parent, child, facts) = match root_folder.probe_relative(&path) {
                RelativeProbe::File {
                    parent,
                    child,
                    facts,
                } if !facts.hard_linked && !facts.dataless => (parent, child, facts),
                _ => return self.observe(root, token),
            };
            if !exact_disk_spelling_matches(root, canonical_root.as_deref(), &path) {
                return self.observe(root, token);
            }
            let mut entry = ObservedEntry {
                #[cfg(any(windows, target_vendor = "apple"))]
                key: entry_key(&path, folds),
                path,
                symlink: facts.symlink,
                size: facts.size,
                modified: facts.modified,
                #[cfg(unix)]
                changed: facts.changed,
            };
            if let Some(check) = content.check(&parent, &child, &mut entry) {
                digests.insert(entry.path.clone(), check);
            }
            updates.push(entry);
        }

        if !self.feed.publish_scoped(updates, digests)? {
            return self.observe(root, token);
        }
        Ok(true)
    }
}

/// Which files a scan reads, by Git's racy-clean rule: a file written
/// this recently, or last read while it was, is read again, since a second
/// write in the same clock step keeps its size and times.
struct ContentRule {
    started_ms: i64,
    previous_racy: BTreeSet<String>,
    max_file_bytes: u64,
}

impl ContentRule {
    /// Reads `child` if the rule calls for it. The entry then takes the size
    /// and times of the file that was read.
    fn check(
        &self,
        folder: &Folder,
        child: &Child,
        entry: &mut ObservedEntry,
    ) -> Option<ContentCheck> {
        if entry.symlink
            || entry.size > self.max_file_bytes
            || !(entry.racy(self.started_ms) || self.previous_racy.contains(&entry.path))
        {
            return None;
        }
        let read = folder.read(child, self.max_file_bytes);
        if let Some(facts) = read.facts {
            entry.symlink = facts.symlink;
            entry.size = facts.size;
            entry.modified = facts.modified;
            #[cfg(unix)]
            {
                entry.changed = facts.changed;
            }
        }
        Some(ContentCheck {
            recent: entry.racy(self.started_ms),
            digest: read.digest,
        })
    }
}

/// How many folders a walk keeps open for subfolders still waiting their turn.
/// Past this, a folder opens one name at a time from the deepest one kept, so
/// a deep tree with a subfolder waiting at every level can't use up the
/// engine's file handles.
const KEPT_FOLDERS: usize = 64;

/// A folder waiting to be listed.
struct Pending {
    /// The open folder its names start from.
    from: Folder,
    /// Its own name, after the names of its ancestors below `from`.
    names: std::rc::Rc<Names>,
    /// Folders kept open for this one and its ancestors.
    kept: usize,
    /// Its parent, past the budget, when it is the only subfolder and so
    /// opens next. A waiting sibling holds only `from`.
    parent: Option<Folder>,
}

struct Names {
    parent: Option<std::rc::Rc<Names>>,
    child: Child,
}

impl Drop for Names {
    // A long chain would otherwise drop one nested call per name.
    fn drop(&mut self) {
        let mut parent = self.parent.take();
        while let Some(names) = parent {
            parent = std::rc::Rc::into_inner(names).and_then(|mut names| names.parent.take());
        }
    }
}

impl Pending {
    /// `child` of the folder `dir`, which opened from `pending`, or is the
    /// root when that is `None`. Once the walk keeps its share, `dir` stays
    /// open only until an only subfolder opens, and every descendant can
    /// reopen from `from` by name.
    fn under(dir: &Folder, pending: Option<&Pending>, siblings: bool, child: Child) -> Self {
        let kept = pending.map_or(0, |pending| pending.kept);
        match pending {
            Some(pending) if kept >= KEPT_FOLDERS => Self {
                from: pending.from.clone(),
                names: std::rc::Rc::new(Names {
                    parent: Some(pending.names.clone()),
                    child,
                }),
                kept,
                parent: (!siblings).then(|| dir.clone()),
            },
            _ => Self {
                from: dir.clone(),
                names: std::rc::Rc::new(Names {
                    parent: None,
                    child,
                }),
                // An only subfolder opens next, and `dir` closes after it.
                kept: kept + usize::from(siblings),
                parent: None,
            },
        }
    }

    fn open(&self) -> std::io::Result<Folder> {
        if let Some(parent) = &self.parent {
            return parent.open(&self.names.child);
        }
        let mut names = vec![&self.names.child];
        let mut parent = self.names.parent.as_deref();
        while let Some(next) = parent {
            names.push(&next.child);
            parent = next.parent.as_deref();
        }
        names
            .into_iter()
            .rev()
            .try_fold(self.from.clone(), |folder, child| folder.open(child))
    }
}

/// A file's contents, read because its size and times can't prove it unchanged.
pub(crate) struct ContentCheck {
    /// Whether the file's times still fall within one clock step of this
    /// observation, so the next one reads it again.
    recent: bool,
    /// `None` when the file can't be read or is over the size cap.
    digest: Option<[u8; 32]>,
}

// The listing needs policy edits even though ordinary observation excludes .dohc.
// Read this one file without entering or following a link in the metadata folder's place.
fn observe_visibility_policy(
    root: &Folder,
    content: &ContentRule,
    listing: &mut Vec<ObservedEntry>,
    failed: &mut Vec<FailedPath>,
    digests: &mut BTreeMap<String, ContentCheck>,
) {
    let path = ".dohc/visibility.toml";
    let (facts, file) = match root.policy() {
        Ok(policy) => policy,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
        Err(error) => {
            failed.push(FailedPath {
                path: path.to_owned(),
                kind: error.kind(),
            });
            return;
        }
    };
    let mut entry = ObservedEntry {
        path: path.to_owned(),
        symlink: facts.symlink,
        size: facts.size,
        modified: facts.modified,
        #[cfg(unix)]
        changed: facts.changed,
        #[cfg(any(windows, target_vendor = "apple"))]
        key: path.to_owned(),
    };
    if let Some(check) = file.and_then(|(folder, child)| content.check(&folder, &child, &mut entry))
    {
        digests.insert(path.to_owned(), check);
    }
    listing.push(entry);
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObservationCursor {
    pub generation: String,
    pub revision: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FileChangeKind {
    Appeared,
    Disappeared,
    Changed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileChange {
    pub path: String,
    pub kind: FileChangeKind,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservationChanges {
    pub cursor: ObservationCursor,
    pub ready: bool,
    pub resync: bool,
    pub facts: Vec<FileChange>,
    /// Whether a folder appeared, disappeared, or was renamed since the
    /// cursor. Folders have no facts, so an empty one shows only here.
    pub folders_changed: bool,
}

struct Batch {
    revision: u64,
    facts: Vec<FileChange>,
    folders_changed: bool,
    bytes: usize,
}

struct State {
    listing: Vec<ObservedEntry>,
    /// The listing's folder paths, sorted.
    folders: Vec<String>,
    /// Folded folder paths (when `folds == true`), so a case/NFC-variant folder
    /// event never slips past scoped checks.
    folded_folders: BTreeSet<String>,
    /// Digests of the listing's files whose times were recent when read.
    racy: BTreeMap<String, [u8; 32]>,
    listing_valid: bool,
    has_hard_linked_files: bool,
    has_failed_paths: bool,
    ready: bool,
    revision: u64,
    floor: u64,
    ring: VecDeque<Batch>,
    facts: usize,
    bytes: usize,
    scoped_observations: u64,
    full_observations: u64,
}

/// One bounded ring and coalescing wake per workspace binding. A slow reader
/// recovers by cursor; wake revisions never enter a lossy event queue.
#[derive(Clone)]
pub struct ObservationFeed {
    generation: String,
    state: Arc<Mutex<State>>,
    wake: tokio::sync::watch::Sender<ObservationCursor>,
}

impl Default for ObservationFeed {
    fn default() -> Self {
        Self::new()
    }
}

impl ObservationFeed {
    pub fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let generation = format!(
            "{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let (wake, _) = tokio::sync::watch::channel(ObservationCursor {
            generation: generation.clone(),
            revision: 0,
        });
        Self {
            generation,
            state: Arc::new(Mutex::new(State {
                listing: Vec::new(),
                folders: Vec::new(),
                folded_folders: BTreeSet::new(),
                racy: BTreeMap::new(),
                listing_valid: false,
                has_hard_linked_files: false,
                has_failed_paths: false,
                ready: false,
                revision: 0,
                floor: 0,
                ring: VecDeque::new(),
                facts: 0,
                bytes: 0,
                scoped_observations: 0,
                full_observations: 0,
            })),
            wake,
        }
    }

    pub fn subscribe(&self) -> tokio::sync::watch::Receiver<ObservationCursor> {
        self.wake.subscribe()
    }

    /// Number of path-scoped incremental observations published by this feed.
    pub fn scoped_observation_count(&self) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .scoped_observations
    }

    /// Number of full workspace observations published by this feed.
    pub fn full_observation_count(&self) -> u64 {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .full_observations
    }

    pub fn changes_since(&self, cursor: Option<&ObservationCursor>) -> ObservationChanges {
        let state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let resync = cursor.is_none_or(|c| {
            c.generation != self.generation
                || c.revision < state.floor
                || c.revision > state.revision
        });
        let unread = || {
            state
                .ring
                .iter()
                .filter(|b| b.revision > cursor.expect("validated cursor").revision)
        };
        ObservationChanges {
            cursor: ObservationCursor {
                generation: self.generation.clone(),
                revision: state.revision,
            },
            ready: state.ready,
            resync,
            facts: if resync {
                Vec::new()
            } else {
                unread().flat_map(|b| b.facts.iter().cloned()).collect()
            },
            folders_changed: !resync && unread().any(|b| b.folders_changed),
        }
    }

    pub fn resync(&self) {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.listing.clear();
        state.folders.clear();
        state.folded_folders.clear();
        state.racy.clear();
        state.listing_valid = false;
        state.has_hard_linked_files = false;
        state.has_failed_paths = false;
        state.ready = true;
        state.revision += 1;
        state.floor = state.revision;
        state.ring.clear();
        state.facts = 0;
        state.bytes = 0;
        self.wake.send_replace(ObservationCursor {
            generation: self.generation.clone(),
            revision: state.revision,
        });
    }

    /// `folds` says whether `listing`'s keys fold names, so a failed path
    /// reads the same way.
    #[cfg_attr(not(test), expect(dead_code))]
    pub(crate) fn publish(
        &self,
        listing: Vec<ObservedEntry>,
        folders: Vec<String>,
        digests: BTreeMap<String, ContentCheck>,
        failed: &[FailedPath],
        cap: usize,
        folds: bool,
    ) -> Result<(), crate::FilesError> {
        self.publish_with_links(listing, folders, digests, failed, cap, folds, false)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn publish_with_links(
        &self,
        mut listing: Vec<ObservedEntry>,
        mut folders: Vec<String>,
        digests: BTreeMap<String, ContentCheck>,
        failed: &[FailedPath],
        cap: usize,
        folds: bool,
        has_hard_linked_files: bool,
    ) -> Result<(), crate::FilesError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // An unreadable directory or leaf cannot prove disappearance.
        if listing.len() > cap {
            drop(state);
            self.resync();
            return Ok(());
        }
        listing.sort_unstable_by(ObservedEntry::order);
        if !failed.is_empty() {
            let observed_len = listing.len();
            let fold = |path: &str| -> String {
                if !folds {
                    return path.to_owned();
                }
                path.split('/')
                    .map(floor::normalize_segment)
                    .collect::<Vec<_>>()
                    .join("/")
            };
            let failures: BTreeSet<String> = failed.iter().map(|f| fold(f.path.as_str())).collect();
            let beneath_failure = |key: &str| {
                failures.contains("")
                    || failures.contains(key)
                    || key
                        .match_indices('/')
                        .any(|(index, _)| failures.contains(&key[..index]))
            };
            // Folders beneath an unreadable path keep their last-known place too.
            folders.extend(
                state
                    .folders
                    .iter()
                    .filter(|folder| beneath_failure(&fold(folder.as_str())))
                    .cloned(),
            );
            for entry in &state.listing {
                if beneath_failure(entry.key())
                    && listing[..observed_len]
                        .binary_search_by(|e| e.order(entry))
                        .is_err()
                {
                    if listing.len() == cap {
                        drop(state);
                        self.resync();
                        return Ok(());
                    }
                    listing.push(entry.clone());
                }
            }
        }
        if !failed.is_empty() {
            listing.sort_unstable_by(ObservedEntry::order);
        }
        listing.dedup_by(|a, b| a.order(b).is_eq());
        let rewritten: BTreeSet<&str> = digests
            .iter()
            .filter(|(path, check)| {
                check.digest.is_some_and(|digest| {
                    state
                        .racy
                        .get(*path)
                        .is_some_and(|before| *before != digest)
                })
            })
            .map(|(path, _)| path.as_str())
            .collect();
        let mut changes = BTreeMap::new();
        let mut bytes = 0;
        let mut overflow = false;
        let (mut old, mut new) = (0, 0);
        'diff: while state.listing_valid && (old < state.listing.len() || new < listing.len()) {
            let key = match (state.listing.get(old), listing.get(new)) {
                (Some(a), Some(b)) => a.key().min(b.key()),
                (Some(entry), None) | (None, Some(entry)) => entry.key(),
                (None, None) => break,
            };
            let before = key_group(&state.listing, &mut old, key);
            let after = key_group(&listing, &mut new, key);
            // A group a listing cannot read makes every reader list again.
            let Some(group) = key_group_changes(before, after, &rewritten) else {
                overflow = true;
                break 'diff;
            };
            for (entry, kind) in group {
                let path = sidecar_base(&entry.path).unwrap_or(&entry.path);
                if !changes.contains_key(path) {
                    bytes += fact_bytes(path);
                    if changes.len() == MAX_RING_FACTS || bytes > MAX_RING_BYTES {
                        overflow = true;
                        break 'diff;
                    }
                }
                if let Some(base) = sidecar_base(&entry.path) {
                    changes
                        .entry(base.to_owned())
                        .or_insert(FileChangeKind::Changed);
                } else {
                    // A database's own disappearance takes precedence over sidecars.
                    changes.insert(entry.path.clone(), kind);
                }
            }
        }
        folders.sort_unstable();
        folders.dedup();
        let folders_changed = state.listing_valid && state.folders != folders;
        state.folded_folders = if folds {
            folders
                .iter()
                .map(|folder| entry_key(folder, true))
                .collect()
        } else {
            BTreeSet::new()
        };
        state.listing = listing;
        state.folders = folders;
        state.has_hard_linked_files = has_hard_linked_files;
        state.has_failed_paths = !failed.is_empty();
        state.racy = digests
            .into_iter()
            .filter_map(|(path, check)| Some((path, check.digest.filter(|_| check.recent)?)))
            .collect();
        let baseline = !state.listing_valid;
        state.listing_valid = true;
        state.ready = true;
        state.full_observations = state.full_observations.saturating_add(1);
        if baseline || overflow || folders_changed || !changes.is_empty() {
            state.revision += 1;
            if baseline || overflow {
                state.ring.clear();
                state.facts = 0;
                state.bytes = 0;
                state.floor = state.revision;
            } else if !baseline {
                let facts: Vec<_> = changes
                    .into_iter()
                    .map(|(path, kind)| FileChange { path, kind })
                    .collect();
                // A batch with only a folder change still takes room in the ring.
                let bytes = bytes + if folders_changed { fact_bytes("") } else { 0 };
                state.facts += facts.len();
                state.bytes += bytes;
                let revision = state.revision;
                state.ring.push_back(Batch {
                    revision,
                    facts,
                    folders_changed,
                    bytes,
                });
                while state.facts > MAX_RING_FACTS || state.bytes > MAX_RING_BYTES {
                    let removed = state.ring.pop_front().expect("over budget ring");
                    state.facts -= removed.facts.len();
                    state.bytes -= removed.bytes;
                    state.floor = removed.revision;
                }
            }
            self.wake.send_replace(ObservationCursor {
                generation: self.generation.clone(),
                revision: state.revision,
            });
        }
        Ok(())
    }

    /// Apply in-place updates for a bounded set of existing single-entry
    /// regular files without cloning, sorting, or diffing the whole listing.
    /// Returns `Ok(false)` if the listing was invalidated or no longer matches
    /// every update as a single-entry group, signaling the caller to run a full
    /// observation.
    pub(crate) fn publish_scoped(
        &self,
        updates: Vec<ObservedEntry>,
        digests: BTreeMap<String, ContentCheck>,
    ) -> Result<bool, crate::FilesError> {
        let mut state = self
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !state.listing_valid || state.has_hard_linked_files || state.has_failed_paths {
            return Ok(false);
        }
        let mut indices = Vec::with_capacity(updates.len());
        for entry in &updates {
            let Some((start, end)) = key_group_range(&state.listing, entry.key()) else {
                return Ok(false);
            };
            if end - start != 1 || state.listing[start].path != entry.path {
                return Ok(false);
            }
            indices.push(start);
        }
        let rewritten: BTreeSet<&str> = digests
            .iter()
            .filter(|(path, check)| {
                check.digest.is_some_and(|digest| {
                    state
                        .racy
                        .get(*path)
                        .is_some_and(|before| *before != digest)
                })
            })
            .map(|(path, _)| path.as_str())
            .collect();
        let mut changes = BTreeMap::new();
        let mut bytes = 0;
        let mut overflow = false;
        for (&index, entry) in indices.iter().zip(&updates) {
            let before = &state.listing[index];
            if before != entry || rewritten.contains(entry.path.as_str()) {
                let path = sidecar_base(&entry.path).unwrap_or(&entry.path);
                if !changes.contains_key(path) {
                    bytes += fact_bytes(path);
                    if changes.len() == MAX_RING_FACTS || bytes > MAX_RING_BYTES {
                        overflow = true;
                        break;
                    }
                }
                if let Some(base) = sidecar_base(&entry.path) {
                    changes
                        .entry(base.to_owned())
                        .or_insert(FileChangeKind::Changed);
                } else {
                    changes.insert(entry.path.clone(), FileChangeKind::Changed);
                }
            }
        }
        for (index, entry) in indices.into_iter().zip(updates) {
            state.listing[index] = entry;
        }
        state.racy = digests
            .into_iter()
            .filter_map(|(path, check)| Some((path, check.digest.filter(|_| check.recent)?)))
            .collect();
        state.scoped_observations = state.scoped_observations.saturating_add(1);
        if overflow || !changes.is_empty() {
            state.revision += 1;
            if overflow {
                state.ring.clear();
                state.facts = 0;
                state.bytes = 0;
                state.floor = state.revision;
            } else {
                let facts: Vec<_> = changes
                    .into_iter()
                    .map(|(path, kind)| FileChange { path, kind })
                    .collect();
                state.facts += facts.len();
                state.bytes += bytes;
                let revision = state.revision;
                state.ring.push_back(Batch {
                    revision,
                    facts,
                    folders_changed: false,
                    bytes,
                });
                while state.facts > MAX_RING_FACTS || state.bytes > MAX_RING_BYTES {
                    let removed = state.ring.pop_front().expect("over budget ring");
                    state.facts -= removed.facts.len();
                    state.bytes -= removed.bytes;
                    state.floor = removed.revision;
                }
            }
            self.wake.send_replace(ObservationCursor {
                generation: self.generation.clone(),
                revision: state.revision,
            });
        }
        Ok(true)
    }
}

/// Whether `root` sits on a local filesystem where O(1) exact-spelling
/// verification without `read_dir` is sound.
pub(crate) fn root_supports_scoped_spelling(root: &std::path::Path) -> bool {
    #[cfg(windows)]
    {
        let _ = root;
        true
    }
    #[cfg(target_os = "macos")]
    {
        const MNT_LOCAL: u32 = 0x1000;
        rustix::fs::statfs(root).is_ok_and(|stat| {
            let name: Vec<u8> = stat
                .f_fstypename
                .iter()
                .take_while(|&&byte| byte != 0)
                .map(|&byte| byte as u8)
                .collect();
            stat.f_flags & MNT_LOCAL != 0 && matches!(name.as_slice(), b"apfs" | b"hfs")
        })
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        const LOCAL_CASE_SENSITIVE: [u32; 4] = [0xef53, 0x9123_683e, 0x5846_5342, 0x0102_1994];
        if !rustix::fs::statfs(root)
            .is_ok_and(|stat| LOCAL_CASE_SENSITIVE.contains(&(stat.f_type as u32)))
        {
            return false;
        }
        // If `.dohc` is present, also confirm the root does not fold case.
        if let Ok(own) = std::fs::symlink_metadata(root.join(".dohc"))
            && let Ok(upper) = std::fs::symlink_metadata(root.join(".DOHC"))
            && (upper.dev(), upper.ino()) == (own.dev(), own.ino())
        {
            return false;
        }
        true
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = root;
        false
    }
}

/// O(1) exact-spelling check for a path already verified symlink-free and
/// single-linked under `root`.
pub(crate) fn exact_disk_spelling_matches(
    root: &std::path::Path,
    canonical_root: Option<&std::path::Path>,
    relative: &str,
) -> bool {
    #[cfg(target_os = "macos")]
    {
        let Some(canon_root) = canonical_root else {
            return false;
        };
        let Ok(canon_file) = std::fs::canonicalize(root.join(relative)) else {
            return false;
        };
        let Ok(stripped) = canon_file.strip_prefix(canon_root) else {
            return false;
        };
        stripped.to_str() == Some(relative)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (root, canonical_root, relative);
        true
    }
}

fn is_valid_relative_hint(hint: &str) -> bool {
    if hint.is_empty() {
        return false;
    }
    for segment in hint.split('/') {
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

fn entry_key(path: &str, folds: bool) -> String {
    if !folds {
        return path.to_owned();
    }
    path.split('/')
        .map(floor::normalize_segment)
        .collect::<Vec<_>>()
        .join("/")
}

fn all_ancestors_in_folders(folders: &[String], path: &str) -> bool {
    for (index, _) in path.match_indices('/') {
        let ancestor = &path[..index];
        if folders
            .binary_search_by(|folder| folder.as_str().cmp(ancestor))
            .is_err()
        {
            return false;
        }
    }
    true
}

fn matches_known_folder(
    folders: &[String],
    folded_folders: &BTreeSet<String>,
    hint: &str,
    folded: &str,
    folds: bool,
) -> bool {
    if folders
        .binary_search_by(|folder| folder.as_str().cmp(hint))
        .is_ok()
    {
        return true;
    }
    let prefix = format!("{hint}/");
    let pos = folders.partition_point(|folder| folder.as_str() < prefix.as_str());
    if folders
        .get(pos)
        .is_some_and(|folder| folder.starts_with(&prefix))
    {
        return true;
    }
    if folds {
        if folded_folders.contains(folded) {
            return true;
        }
        let folded_prefix = format!("{folded}/");
        if folded_folders
            .range(folded_prefix.clone()..)
            .next()
            .is_some_and(|folder| folder.starts_with(&folded_prefix))
        {
            return true;
        }
    }
    false
}

/// Inclusive-exclusive slice bounds `[start, end)` of entries in sorted
/// `listing` whose folded `key()` equals `key`.
fn key_group_range(listing: &[ObservedEntry], key: &str) -> Option<(usize, usize)> {
    let start = listing.partition_point(|entry| entry.key() < key);
    if listing.get(start).is_none_or(|entry| entry.key() != key) {
        return None;
    }
    let mut end = start + 1;
    while listing.get(end).is_some_and(|entry| entry.key() == key) {
        end += 1;
    }
    Some((start, end))
}

fn matches_single_regular_entry(listing: &[ObservedEntry], path: &str, key: &str) -> bool {
    let Some((start, end)) = key_group_range(listing, key) else {
        return false;
    };
    end - start == 1 && listing[start].path == path && !listing[start].symlink
}

/// Whether the volume holding `root` ignores case. The volume answers lookups
/// in its own folders, so the workspace's `.dohc` is looked up as `.DOHC`.
/// `None` while the root has no `.dohc`.
#[cfg(target_vendor = "apple")]
fn volume_ignores_case(root: &std::path::Path) -> Option<bool> {
    use std::os::unix::fs::MetadataExt;
    let identity = |name: &str| {
        std::fs::symlink_metadata(root.join(name)).map(|metadata| (metadata.dev(), metadata.ino()))
    };
    let own = identity(".dohc").ok()?;
    match identity(".DOHC") {
        Ok(found) => Some(found == own),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(false),
        Err(_) => None,
    }
}

/// The entries from `listing[*index..]` with `key`, advancing `index` past them.
fn key_group<'a>(
    listing: &'a [ObservedEntry],
    index: &mut usize,
    key: &str,
) -> &'a [ObservedEntry] {
    let start = *index;
    while listing.get(*index).is_some_and(|entry| entry.key() == key) {
        *index += 1;
    }
    &listing[start..*index]
}

/// The facts between two listings' entries for one folded key, or `None`
/// when a listing cannot tell them. While the group keeps its paths, each
/// path is compared with itself, and when one side is empty its paths
/// appeared or disappeared. When the paths change on both sides, a respell,
/// which keeps the file, reads the same as a replacement by a name the volume
/// keeps apart. Windows reports a respell's two spellings as changed.
/// `rewritten` paths changed contents while keeping their size and times.
fn key_group_changes<'a>(
    before: &'a [ObservedEntry],
    after: &'a [ObservedEntry],
    rewritten: &BTreeSet<&str>,
) -> Option<Vec<(&'a ObservedEntry, FileChangeKind)>> {
    let same_paths = before.len() == after.len()
        && before
            .iter()
            .zip(after)
            .all(|(old, new)| old.path == new.path);
    if !same_paths && !before.is_empty() && !after.is_empty() {
        #[cfg(windows)]
        if let ([old], [new]) = (before, after) {
            return Some(vec![
                (old, FileChangeKind::Changed),
                (new, FileChangeKind::Changed),
            ]);
        }
        return None;
    }
    let mut changes = Vec::new();
    let (mut old, mut new) = (0, 0);
    loop {
        match (before.get(old), after.get(new)) {
            (Some(a), Some(b)) => {
                old += 1;
                new += 1;
                if a != b || rewritten.contains(b.path.as_str()) {
                    changes.push((b, FileChangeKind::Changed));
                }
            }
            (Some(a), None) => {
                old += 1;
                changes.push((a, FileChangeKind::Disappeared));
            }
            (None, Some(b)) => {
                new += 1;
                changes.push((b, FileChangeKind::Appeared));
            }
            (None, None) => return Some(changes),
        }
    }
}

// Include JSON escaping and fixed object overhead, so a read fits the smallest
// negotiated frame even for filenames containing quotes or control characters.
fn fact_bytes(path: &str) -> usize {
    64 + path
        .bytes()
        .map(|b| match b {
            b'"' | b'\\' => 2,
            0..=31 => 6,
            _ => 1,
        })
        .sum::<usize>()
}

pub(crate) fn sidecar_base(path: &str) -> Option<&str> {
    ["-wal", "-shm", "-journal"].into_iter().find_map(|suffix| {
        let base = path.get(..path.len().checked_sub(suffix.len())?)?;
        (path[path.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
            && floor::is_database_sidecar(path))
        .then_some(base)
    })
}

/// A test's swap, and the path that runs it.
#[cfg(test)]
type Swap = (String, Box<dyn FnOnce()>);

#[cfg(test)]
thread_local! {
    static BEFORE_OPEN: std::cell::RefCell<Option<Swap>> = const { std::cell::RefCell::new(None) };
}

/// Runs a test's swap after the walk has seen `relative` and before it opens
/// it. Builds other than tests do nothing here.
#[cfg(test)]
fn before_open(relative: &str) {
    let hook = BEFORE_OPEN
        .with_borrow_mut(|hook| hook.take_if(|(at, _)| at == relative).map(|(_, run)| run));
    if let Some(run) = hook {
        run();
    }
}

#[cfg(not(test))]
fn before_open(_: &str) {}

/// Matches editor noise on the normalized leaf only. Ancestors use the floor.
pub(crate) fn editor_noise(name: &str) -> bool {
    name.ends_with(".tmp")
        || name.find(".tmp.").is_some_and(|i| i + 5 < name.len())
        || name.ends_with(".swp")
        || name.ends_with(".swo")
        || name.ends_with('~')
        || name.len() >= 2 && name.starts_with('#') && name.ends_with('#')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{CancellationToken, ScanBounds, Scanner};
    use dohc_test_scratch::ScratchDir;

    /// Whether test listings fold names, as the default volume does.
    const FOLDS: bool = cfg!(any(windows, target_vendor = "apple"));

    struct Fixture {
        root: ScratchDir,
        scanner: ObservationWalker,
        feed: ObservationFeed,
    }
    impl Fixture {
        fn new() -> Self {
            let root = ScratchDir::new_named("file-observation").unwrap();
            // A workspace root holds `.dohc`, which tells the walker how the
            // volume compares names.
            std::fs::create_dir(root.path().join(".dohc")).unwrap();
            let feed = ObservationFeed::new();
            let scanner = ObservationWalker::new(
                ScanBounds::builder().max_file_bytes(4).build(),
                feed.clone(),
            );
            scanner
                .observe(root.path(), &CancellationToken::new())
                .unwrap();
            Self {
                root,
                scanner,
                feed,
            }
        }
        fn write(&self, path: &str, text: &str) {
            let path = self.root.path().join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
        fn scan(&self, cursor: &ObservationCursor) -> Vec<FileChange> {
            self.observe(cursor).facts
        }
        fn observe(&self, cursor: &ObservationCursor) -> ObservationChanges {
            self.scanner
                .observe(self.root.path(), &CancellationToken::new())
                .unwrap();
            self.feed.changes_since(Some(cursor))
        }
        fn cursor(&self) -> ObservationCursor {
            self.feed.changes_since(None).cursor
        }
    }
    fn fact(path: &str, kind: FileChangeKind) -> FileChange {
        FileChange {
            path: path.to_owned(),
            kind,
        }
    }

    #[test]
    fn first_complete_listing_after_overflow_requires_resync() {
        let f = Fixture::new();
        f.write("a.md", "a");
        f.scan(&f.cursor());
        f.write("b.md", "b");
        let walker =
            ObservationWalker::new(ScanBounds::builder().max_files(1).build(), f.feed.clone());
        walker
            .observe(f.root.path(), &CancellationToken::new())
            .unwrap();
        let overflow = f.feed.changes_since(None);
        assert!(overflow.ready && overflow.resync);
        // A full refresh at overflow can see b.md. The recovery must clear it
        // even though the bounded observer never recorded its presence.
        std::fs::remove_file(f.root.path().join("b.md")).unwrap();
        walker
            .observe(f.root.path(), &CancellationToken::new())
            .unwrap();
        let recovered = f.feed.changes_since(Some(&overflow.cursor));
        assert!(recovered.ready && recovered.resync);
        assert!(recovered.facts.is_empty());
    }

    #[test]
    fn observation_create_edit_delete_and_file_rename() {
        let f = Fixture::new();
        let cursor = f.cursor();
        f.write("a.md", "a");
        assert_eq!(
            f.scan(&cursor),
            vec![fact("a.md", FileChangeKind::Appeared)]
        );
        let cursor = f.cursor();
        f.write("a.md", "longer");
        assert_eq!(f.scan(&cursor), vec![fact("a.md", FileChangeKind::Changed)]);
        let cursor = f.cursor();
        std::fs::rename(f.root.path().join("a.md"), f.root.path().join("b.md")).unwrap();
        assert_eq!(
            f.scan(&cursor),
            vec![
                fact("a.md", FileChangeKind::Disappeared),
                fact("b.md", FileChangeKind::Appeared)
            ]
        );
        let cursor = f.cursor();
        std::fs::remove_file(f.root.path().join("b.md")).unwrap();
        assert_eq!(
            f.scan(&cursor),
            vec![fact("b.md", FileChangeKind::Disappeared)]
        );
    }

    /// Runs `swap` once, when the walk has seen `relative` and is about to
    /// open it.
    fn swap_before_open(relative: &str, swap: impl FnOnce() + 'static) {
        BEFORE_OPEN.set(Some((relative.to_owned(), Box::new(swap))));
    }

    /// Moves `folder` to `aside` and puts a link to `target` in its place, a
    /// junction on Windows.
    fn link_in_place_of(
        folder: std::path::PathBuf,
        aside: std::path::PathBuf,
        target: std::path::PathBuf,
    ) -> impl FnOnce() {
        move || {
            std::fs::rename(&folder, aside).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, &folder).unwrap();
            #[cfg(windows)]
            {
                let made = std::process::Command::new("cmd")
                    .args(["/C", "mklink", "/J"])
                    .arg(&folder)
                    .arg(target)
                    .output()
                    .unwrap();
                assert!(made.status.success(), "{made:?}");
            }
        }
    }

    #[test]
    fn a_parent_swapped_for_a_link_during_a_scan_lists_nothing_outside() {
        let f = Fixture::new();
        let outside = ScratchDir::new_named("observation-parent-outside").unwrap();
        std::fs::create_dir(outside.path().join("deeper")).unwrap();
        std::fs::write(outside.path().join("deeper/secret.md"), "outside").unwrap();
        f.write("notes/deeper/inside.md", "in");
        f.scan(&f.cursor());
        let cursor = f.cursor();
        // `notes` was listed already, and `notes/deeper` is opened next.
        swap_before_open(
            "notes/deeper",
            link_in_place_of(
                f.root.path().join("notes"),
                outside.path().join("aside"),
                outside.path().to_path_buf(),
            ),
        );
        assert_eq!(f.scan(&cursor), vec![]);
        assert!(BEFORE_OPEN.with_borrow(Option::is_none), "the swap ran");
    }

    #[test]
    fn observation_indeterminate_paths_retain_last_known_presence() {
        let feed = ObservationFeed::new();
        let entry = ObservedEntry {
            path: "dir/a".to_owned(),
            symlink: false,
            size: 1,
            modified: None,
            #[cfg(unix)]
            changed: (0, 0),
            #[cfg(any(windows, target_vendor = "apple"))]
            key: "dir/a".to_owned(),
        };
        feed.publish(vec![entry], vec![], BTreeMap::new(), &[], 200_000, FOLDS)
            .unwrap();
        let cursor = feed.changes_since(None).cursor;
        feed.publish(
            vec![],
            vec![],
            BTreeMap::new(),
            &[FailedPath {
                path: "dir".to_owned(),
                kind: std::io::ErrorKind::PermissionDenied,
            }],
            200_000,
            FOLDS,
        )
        .unwrap();
        assert!(feed.changes_since(Some(&cursor)).facts.is_empty());
        feed.publish(vec![], vec![], BTreeMap::new(), &[], 200_000, FOLDS)
            .unwrap();
        assert_eq!(
            feed.changes_since(Some(&cursor)).facts,
            vec![fact("dir/a", FileChangeKind::Disappeared)]
        );
    }

    #[test]
    fn scoped_observation_handles_nested_edits_and_escalates_on_membership_and_aliases() {
        let f = Fixture::new();
        f.write("notes/a.md", "a1");
        f.write("notes/b.md", "b1");
        f.write(".dohc/chats/c.json", "{}");
        f.scan(&f.cursor());
        let full_after_baseline = f.feed.full_observation_count();
        let scoped_before = f.feed.scoped_observation_count();

        // In-place edit on a nested tracked file uses the scoped path.
        let cursor = f.cursor();
        f.write("notes/a.md", "a2-longer");
        assert!(
            f.scanner
                .observe_paths(
                    f.root.path(),
                    &["notes/a.md".to_owned()],
                    &CancellationToken::new(),
                )
                .unwrap()
        );
        assert_eq!(
            f.feed.changes_since(Some(&cursor)).facts,
            vec![fact("notes/a.md", FileChangeKind::Changed)]
        );
        assert_eq!(f.feed.full_observation_count(), full_after_baseline);
        assert_eq!(f.feed.scoped_observation_count(), scoped_before + 1);

        // Present single-link ignored file under `.dohc/chats/*` stays scoped (no full walk).
        let cursor = f.cursor();
        f.write(".dohc/chats/c.json", "{\"n\":1}");
        assert!(
            f.scanner
                .observe_paths(
                    f.root.path(),
                    &[".dohc/chats/c.json".to_owned()],
                    &CancellationToken::new(),
                )
                .unwrap()
        );
        assert!(f.feed.changes_since(Some(&cursor)).facts.is_empty());
        assert_eq!(f.feed.full_observation_count(), full_after_baseline);

        // A vanished editor-noise hint must escalate to Full and observe
        // unhinted edits to `notes/a.md`.
        let cursor = f.cursor();
        #[cfg(unix)]
        {
            // On Unix, exercise a transient hard-link alias written and
            // unlinked before settle.
            let alias = f.root.path().join("notes/b.md.tmp");
            std::fs::hard_link(f.root.path().join("notes/a.md"), &alias).unwrap();
            std::fs::write(&alias, "a3-via-vanished-alias").unwrap();
            std::fs::remove_file(alias).unwrap();
        }
        #[cfg(not(unix))]
        {
            // NTFS zero-open `FileIdBothDirectoryInfo` directory listings do
            // not refresh a sibling hard link's cached `$FILE_NAME` size/mtime
            // until that link is opened (a pre-existing Windows NTFS limitation
            // predating scoped observation). Write `notes/a.md` directly while
            // still passing the vanished `notes/b.md.tmp` hint so Windows
            // verifies vanished-noise -> Full escalation and unhinted-file
            // detection without faking an NTFS hard-link refresh.
            f.write("notes/a.md", "a3-unhinted-change");
        }
        f.write("notes/b.md", "b2-changed");
        assert!(
            f.scanner
                .observe_paths(
                    f.root.path(),
                    &["notes/b.md.tmp".to_owned(), "notes/b.md".to_owned()],
                    &CancellationToken::new(),
                )
                .unwrap()
        );
        assert_eq!(
            f.feed.changes_since(Some(&cursor)).facts,
            vec![
                fact("notes/a.md", FileChangeKind::Changed),
                fact("notes/b.md", FileChangeKind::Changed),
            ]
        );
        assert_eq!(f.feed.full_observation_count(), full_after_baseline + 1);

        // Case-variant folder deletion escalates to Full and disappears descendants.
        // Use a fresh folder name so the stored spelling is unambiguous on both
        // case-sensitive (Linux) and case-folding (APFS/NTFS) volumes.
        f.write("case_dir/sub.md", "sub");
        f.scan(&f.cursor());
        let full_before_dir = f.feed.full_observation_count();
        let cursor = f.cursor();
        std::fs::remove_dir_all(f.root.path().join("case_dir")).unwrap();
        let folder_hint = if FOLDS { "CASE_DIR" } else { "case_dir" };
        assert!(
            f.scanner
                .observe_paths(
                    f.root.path(),
                    &[folder_hint.to_owned()],
                    &CancellationToken::new(),
                )
                .unwrap()
        );
        assert!(f.feed.full_observation_count() > full_before_dir);
        assert!(
            f.feed
                .changes_since(Some(&cursor))
                .facts
                .contains(&fact("case_dir/sub.md", FileChangeKind::Disappeared))
        );

        // An incomplete baseline (`failed` non-empty) must disable scoping
        // until a clean full observation succeeds.
        let listing_snapshot = f.feed.state.lock().unwrap().listing.clone();
        let folders_snapshot = f.feed.state.lock().unwrap().folders.clone();
        f.feed
            .publish(
                listing_snapshot,
                folders_snapshot,
                BTreeMap::new(),
                &[FailedPath {
                    path: "notes".to_owned(),
                    kind: std::io::ErrorKind::PermissionDenied,
                }],
                200_000,
                FOLDS,
            )
            .unwrap();
        let full_after_incomplete = f.feed.full_observation_count();
        let scoped_after_incomplete = f.feed.scoped_observation_count();
        f.write("notes/a.md", "a4-after-incomplete");
        assert!(
            f.scanner
                .observe_paths(
                    f.root.path(),
                    &["notes/a.md".to_owned()],
                    &CancellationToken::new(),
                )
                .unwrap()
        );
        assert_eq!(
            f.feed.full_observation_count(),
            full_after_incomplete + 1,
            "incomplete observation must escalate subsequent observe_paths to Full"
        );
        assert_eq!(f.feed.scoped_observation_count(), scoped_after_incomplete);
        // After the clean full walk recovers, scoped observation engages again.
        f.write("notes/a.md", "a5-recovered-scoped");
        assert!(
            f.scanner
                .observe_paths(
                    f.root.path(),
                    &["notes/a.md".to_owned()],
                    &CancellationToken::new(),
                )
                .unwrap()
        );
        assert_eq!(f.feed.full_observation_count(), full_after_incomplete + 1);
        assert_eq!(
            f.feed.scoped_observation_count(),
            scoped_after_incomplete + 1
        );
    }

    #[test]
    fn scoped_observation_preserves_racy_visibility_policy_and_multi_spelling_groups() {
        let f = Fixture::new();
        f.write("notes/a.md", "a1");
        // Fixture caps reads at 4 bytes; keep policy within the cap so it enters `state.racy`.
        f.write(".dohc/visibility.toml", "a=1\n");
        f.scan(&f.cursor());
        assert!(
            f.feed
                .state
                .lock()
                .unwrap()
                .racy
                .contains_key(".dohc/visibility.toml"),
            "freshly written .dohc/visibility.toml should be tracked in state.racy"
        );
        let full_before = f.feed.full_observation_count();
        let cursor = f.cursor();
        f.write("notes/a.md", "a2!");
        assert!(
            f.scanner
                .observe_paths(
                    f.root.path(),
                    &["notes/a.md".to_owned()],
                    &CancellationToken::new(),
                )
                .unwrap()
        );
        assert!(
            f.feed.full_observation_count() > full_before,
            "racy .dohc/visibility.toml must escalate scoped observation to full"
        );
        assert_eq!(
            f.feed.changes_since(Some(&cursor)).facts,
            vec![fact("notes/a.md", FileChangeKind::Changed)]
        );
        assert!(
            f.feed
                .state
                .lock()
                .unwrap()
                .listing
                .iter()
                .any(|e| e.path == ".dohc/visibility.toml")
        );

        // Multi-spelling folded key group (e.g. zero-width char twin on APFS):
        // editing one spelling must never drop its twin.
        let twin = "notes/a\u{200b}.md";
        if std::fs::write(f.root.path().join(twin), "twin").is_ok() {
            f.scan(&f.cursor());
            let cursor = f.cursor();
            f.write("notes/a.md", "a3-with-twin");
            assert!(
                f.scanner
                    .observe_paths(
                        f.root.path(),
                        &["notes/a.md".to_owned()],
                        &CancellationToken::new(),
                    )
                    .unwrap()
            );
            let facts = f.feed.changes_since(Some(&cursor)).facts;
            assert!(
                !facts.contains(&fact(twin, FileChangeKind::Disappeared)),
                "twin must not be dropped: {facts:?}"
            );
            #[cfg(not(windows))]
            assert!(
                f.feed
                    .state
                    .lock()
                    .unwrap()
                    .listing
                    .iter()
                    .any(|e| e.path == twin)
            );
        }
    }

    #[test]
    #[ignore = "manual 10,000-file cost measurement"]
    fn observation_large_workspace_cost() {
        let f = Fixture::new();
        for i in 0..10_000 {
            f.write(&format!("dir-{}/file-{i}.md", i / 100), "abc");
        }
        let baseline = Scanner::new(ScanBounds::default()).unwrap();
        let crate::ScanOutcome::Completed(listing) = baseline
            .scan(f.root.path(), &CancellationToken::new())
            .unwrap()
        else {
            panic!("cancelled")
        };
        let prior = crate::ScanManifest::from_entries(listing.files.into_iter().map(|e| {
            (
                e.path,
                crate::ManifestEntry {
                    size: e.size,
                    sha256: e.sha256,
                    mtime_ms: e.mtime_ms,
                    file_identity: None,
                },
            )
        }));
        f.scan(&f.cursor());
        let mut times = Vec::new();
        let mut baseline_times = Vec::new();
        for _ in 0..20 {
            let start = std::time::Instant::now();
            baseline
                .scan_with_prior(f.root.path(), &prior, &CancellationToken::new())
                .unwrap();
            baseline_times.push(start.elapsed());
            let start = std::time::Instant::now();
            f.scanner
                .observe(f.root.path(), &CancellationToken::new())
                .unwrap();
            times.push(start.elapsed());
        }
        times.sort();
        baseline_times.sort();
        let state = f.feed.state.lock().unwrap();
        let memory: usize = state.listing.capacity() * std::mem::size_of::<ObservedEntry>()
            + state
                .listing
                .iter()
                .map(|e| {
                    let bytes = e.path.capacity();
                    #[cfg(any(windows, target_vendor = "apple"))]
                    let bytes = bytes + e.key.capacity();
                    bytes
                })
                .sum::<usize>();
        let listing = state.listing.clone();
        drop(state);
        let start = std::time::Instant::now();
        for _ in 0..100 {
            f.feed
                .publish(
                    listing.clone(),
                    vec![],
                    BTreeMap::new(),
                    &[],
                    200_000,
                    FOLDS,
                )
                .unwrap();
        }
        eprintln!(
            "OBSERVATION_COST files=10000 baseline_scan_median_ms={:.3} observed_scan_median_ms={:.3} listing_clone_sort_diff_ms={:.3} listing_bytes={} bytes_per_path={:.1}",
            baseline_times[10].as_secs_f64() * 1000.0,
            times[10].as_secs_f64() * 1000.0,
            start.elapsed().as_secs_f64() * 10.0,
            memory,
            memory as f64 / 10000.0
        );
    }

    #[test]
    #[ignore = "manual deep, narrow tree cost measurement"]
    fn observation_deep_workspace_cost() {
        const DEPTH: usize = 400;
        let f = Fixture::new();
        let mut folder = String::new();
        for depth in 0..DEPTH {
            folder.push_str("d/");
            f.write(&format!("{folder}file-{depth}.md"), "abc");
        }
        let cursor = f.cursor();
        f.scan(&cursor);
        f.scan(&cursor);
        let mut times = Vec::new();
        for _ in 0..21 {
            let start = std::time::Instant::now();
            f.scanner
                .observe(f.root.path(), &CancellationToken::new())
                .unwrap();
            times.push(start.elapsed());
        }
        times.sort();
        assert_eq!(f.feed.state.lock().unwrap().listing.len(), DEPTH);
        eprintln!(
            "OBSERVATION_DEEP_COST folders={DEPTH} files={DEPTH} observed_scan_median_ms={:.3}",
            times[10].as_secs_f64() * 1000.0,
        );
    }
}
