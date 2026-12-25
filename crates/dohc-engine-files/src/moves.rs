//! Which files a reconcile found moved: a file capture tracked that is gone
//! from one path, and the same file, with the same bytes, added at another.
//!
//! A file past the size History keeps counts whatever its bytes, because only
//! the older version History has moves with it.
//!
//! A pair is a hint, as an identity is. The sink records a move only after
//! it looks again, and otherwise applies both paths as an add and a delete.

use crate::bounds::outgrows_history;
use crate::diff::{ScanDiff, ScanManifest};
use crate::floor::path_collision_key;
use crate::identity::FileIdentity;
use crate::media::media_type_for_path;
use crate::policy::{PathClassification, classify_engine_file_path};
use crate::reconcile::is_access_marker;
use crate::scan::{FileEntry, ScanListing};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;

/// Give each of `files` past the size History keeps its identity, which a scan
/// has none for when the file was written or renamed while it read it. One that
/// has left its path by now is the file `manifest` knows there, unless that one
/// has another path here.
pub(crate) fn identify_outgrown(root: &Path, manifest: &ScanManifest, files: &mut [FileEntry]) {
    let unknown =
        |file: &FileEntry| file.file_identity.is_none() && outgrows_history(&file.path, file.size);
    if !files.iter().any(unknown) {
        return;
    }
    let identity = FileIdentity::below(root);
    for file in files.iter_mut().filter(|file| unknown(file)) {
        file.file_identity = identity(&file.path);
    }
    let named: HashSet<_> = files.iter().filter_map(|file| file.file_identity).collect();
    for file in files
        .iter_mut()
        .filter(|file| unknown(file) && file.mtime_ms == 0)
    {
        file.file_identity = manifest
            .get(&file.path)
            .and_then(|entry| entry.file_identity)
            .filter(|known| !named.contains(known));
    }
}

/// Add each new file past the size History keeps that is a tracked file gone
/// from its path. The scan lists one past its own size limit, or one History
/// already left out, apart from the added files. Those join them here, with no
/// hash.
pub(crate) fn find_outgrown(
    root: &Path,
    manifest: &ScanManifest,
    listing: &ScanListing,
    diff: &mut ScanDiff,
) {
    let gone: HashSet<FileIdentity> = diff
        .removed
        .iter()
        .filter_map(|path| manifest.get(path)?.file_identity)
        .collect();
    if gone.is_empty() {
        return;
    }
    let identity = FileIdentity::below(root);
    let left_out = listing.skipped.iter().filter_map(|skipped| {
        let path = &skipped.path;
        if manifest.get(path).is_some() || !outgrows_history(path, skipped.size) {
            return None;
        }
        let file_identity = identity(path);
        gone.contains(&file_identity?).then(|| FileEntry {
            path: path.clone(),
            size: skipped.size,
            mtime_ms: 0,
            sha256: String::new(),
            media_type: media_type_for_path(path),
            file_identity,
        })
    });
    diff.added.extend(left_out);
}

/// The files past the size History keeps that are gone and in none of `moves`.
/// `grown` names those the manifest has a smaller size for; without it, any
/// file may be one. A scan can miss where a file went that was renamed while
/// it ran.
pub(crate) fn lost_outgrown(
    manifest: &ScanManifest,
    grown: Option<&BTreeSet<String>>,
    diff: &ScanDiff,
    moves: &BTreeMap<String, String>,
) -> BTreeSet<String> {
    let moved: HashSet<&String> = moves.values().collect();
    let outgrown = |path: &String| {
        manifest.get(path).is_some_and(|entry| {
            grown.is_none_or(|grown| grown.contains(path)) || outgrows_history(path, entry.size)
        })
    };
    diff.removed
        .iter()
        .filter(|path| outgrown(path) && !moved.contains(path))
        .cloned()
        .collect()
}

/// The moves in a diff, by new path. Each old path is a confirmed removal
/// the manifest has an identity and an mtime for, and each new path an
/// added file the scan read the same identity, size, mtime and hash for.
/// A new path past the size History keeps needs the same identity only.
/// Neither may share its identity with another added or removed path, or
/// its folded spelling with any other path capture tracks or plans. Both
/// sit under the same folders with access rules.
pub(crate) fn pair_moves(
    root: &Path,
    manifest: &ScanManifest,
    listing: &ScanListing,
    diff: &ScanDiff,
) -> BTreeMap<String, String> {
    let mut moves = BTreeMap::new();
    if diff.removed.is_empty() || diff.added.is_empty() {
        return moves;
    }
    let mut gone: HashMap<FileIdentity, Vec<&str>> = HashMap::new();
    for path in &diff.removed {
        if let Some(identity) = manifest.get(path).and_then(|entry| entry.file_identity) {
            gone.entry(identity).or_default().push(path);
        }
    }
    let mut came: HashMap<FileIdentity, Vec<&FileEntry>> = HashMap::new();
    for file in &diff.added {
        if let Some(identity) = file.file_identity
            && gone.contains_key(&identity)
        {
            came.entry(identity).or_default().push(file);
        }
    }
    let candidates: Vec<(&str, &FileEntry)> = came
        .iter()
        .filter_map(
            |(identity, added)| match (gone[identity].as_slice(), added.as_slice()) {
                ([from], [to]) => Some((*from, *to)),
                _ => None,
            },
        )
        .filter(|(from, to)| {
            manifest.get(from).is_some_and(|entry| {
                if outgrows_history(&to.path, to.size) {
                    return pairable_outgrown(from, &to.path);
                }
                entry.mtime_ms > 0
                    && entry.mtime_ms == to.mtime_ms
                    && entry.size == to.size
                    && entry.sha256 == to.sha256
                    && pairable(from)
                    && pairable(&to.path)
                    && !backup_name(&to.path)
            }) && path_collision_key(from) != path_collision_key(&to.path)
        })
        .collect();
    if candidates.is_empty() {
        return moves;
    }
    let Some(volume) = FileIdentity::move_volume(root) else {
        return moves;
    };
    let spellings = folded_spellings(
        manifest,
        diff,
        candidates
            .iter()
            .flat_map(|(from, to)| [path_collision_key(from), path_collision_key(&to.path)]),
    );
    let ruled_before = ruled_folders(manifest.iter().map(|(path, _)| path.as_str()));
    let ruled_now = ruled_folders(
        listing
            .files
            .iter()
            .chain(&diff.added)
            .map(|file| file.path.as_str())
            .chain(listing.skipped.iter().map(|skipped| skipped.path.as_str()))
            .chain(listing.failed.iter().map(|failed| failed.path.as_str()))
            .chain(diff.unconfirmed_removed.iter().map(String::as_str))
            .chain(diff.retained_unread.iter().map(String::as_str)),
    );
    for (from, to) in candidates {
        let on_volume = to
            .file_identity
            .is_some_and(|identity| identity.volume() == volume);
        let alone = |path: &str| spellings.get(&path_collision_key(path)) == Some(&1);
        if on_volume
            && alone(from)
            && alone(&to.path)
            && rules_above(from, &ruled_before) == rules_above(&to.path, &ruled_now)
        {
            moves.insert(to.path.clone(), from.to_owned());
        }
    }
    moves
}

/// A path capture tracks as a plain file. An access marker moves only with
/// its folder.
fn pairable(path: &str) -> bool {
    classify_engine_file_path(path) == PathClassification::Tracked && !is_access_marker(path)
}

/// Two paths a file past the size History keeps can move between: both plain
/// or both protected. The older version goes along even to a backup's name,
/// since nothing else would keep it on the person's other devices.
fn pairable_outgrown(from: &str, to: &str) -> bool {
    let kind = classify_engine_file_path(from);
    kind != PathClassification::Ignored
        && kind == classify_engine_file_path(to)
        && !is_access_marker(from)
        && !is_access_marker(to)
}

/// A name an editor or a backup gives a file it keeps beside the one it
/// saves, which a save renames the old file to.
fn backup_name(path: &str) -> bool {
    let leaf = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    crate::observation::editor_noise(&leaf)
        || leaf.ends_with("___jb_tmp___")
        || leaf.ends_with("___jb_old___")
        || leaf.ends_with(".bak")
        || leaf.ends_with(".orig")
}

/// How many tracked or planned paths fold to each of `keys`. The diff's
/// changed and removed paths are tracked ones, and its added paths are not.
fn folded_spellings(
    manifest: &ScanManifest,
    diff: &ScanDiff,
    keys: impl Iterator<Item = String>,
) -> HashMap<String, usize> {
    let mut spellings: HashMap<String, usize> = keys.map(|key| (key, 0)).collect();
    let paths = manifest
        .iter()
        .map(|(path, _)| path.as_str())
        .chain(diff.added.iter().map(|file| file.path.as_str()));
    for path in paths {
        if let Some(count) = spellings.get_mut(&path_collision_key(path)) {
            *count += 1;
        }
    }
    spellings
}

/// The folders holding an access marker among `paths`, by folded spelling.
/// Sharing applies a folder's rules to every spelling of it.
fn ruled_folders<'a>(paths: impl Iterator<Item = &'a str>) -> BTreeSet<String> {
    paths
        .filter(|path| is_access_marker(path))
        .map(|path| folded_folder(path.rsplit_once('/').map_or("", |(folder, _)| folder)))
        .collect()
}

/// The folders above `path` that hold an access marker under any spelling,
/// nearest last, as `path` spells them. Sharing finds a folder's rules under
/// every spelling of it, but holds two spellings of a folder apart.
fn rules_above<'a>(path: &'a str, ruled: &BTreeSet<String>) -> Vec<&'a str> {
    std::iter::once("")
        .chain(path.match_indices('/').map(|(at, _)| &path[..at]))
        .filter(|folder| ruled.contains(&folded_folder(folder)))
        .collect()
}

fn folded_folder(folder: &str) -> String {
    if folder.is_empty() {
        String::new()
    } else {
        path_collision_key(folder)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diff::ManifestEntry;
    use crate::scan::FailedPath;
    use dohc_test_scratch::ScratchDir;

    const SEEN: &str = "5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed5eed";

    /// A scan of a root on the test host's volume, which pairs moves.
    struct Scan {
        _scratch: ScratchDir,
        root: std::path::PathBuf,
        volume: FileIdentity,
        manifest: Vec<(String, ManifestEntry)>,
        listing: ScanListing,
        diff: ScanDiff,
    }

    impl Scan {
        fn new() -> Self {
            let scratch = ScratchDir::new_named("capture-moves").unwrap();
            let root = scratch.path().to_path_buf();
            let volume = FileIdentity::of_dir(&root).unwrap();
            Self {
                _scratch: scratch,
                root,
                volume,
                manifest: Vec::new(),
                listing: ScanListing {
                    respelled_folders: Vec::new(),
                    files: Vec::new(),
                    skipped: Vec::new(),
                    failed: Vec::new(),
                },
                diff: ScanDiff::default(),
            }
        }

        /// The `n`th file on this volume, or on another one.
        fn file(&self, n: u8, other_volume: bool) -> FileIdentity {
            let shift = u64::from(other_volume);
            match self.volume {
                FileIdentity::Windows { volume, .. } => FileIdentity::Windows {
                    volume: volume.wrapping_add(shift),
                    file: [n; 16],
                },
                FileIdentity::Unix { device, .. } => FileIdentity::Unix {
                    device: device.wrapping_add(shift),
                    inode: u64::from(n),
                    born_ns: 1,
                },
            }
        }

        /// Capture tracked `path` as file `n`, and the scan found it again.
        fn kept(mut self, path: &str, n: u8) -> Self {
            self.manifest
                .push((path.to_owned(), entry(Some(self.file(n, false)), 1_000)));
            self.listing
                .files
                .push(found(path, Some(self.file(n, false))));
            self
        }

        /// Capture tracked `path` as file `n`, and the scan found it gone.
        fn gone(mut self, path: &str, n: u8) -> Self {
            self.manifest
                .push((path.to_owned(), entry(Some(self.file(n, false)), 1_000)));
            self.diff.removed.push(path.to_owned());
            self
        }

        /// The scan found file `n` added at `path`.
        fn came(mut self, path: &str, n: u8) -> Self {
            let file = found(path, Some(self.file(n, false)));
            self.listing.files.push(file.clone());
            self.diff.added.push(file);
            self
        }

        /// The usual move: `notes/a.md` to `archive/a.md`.
        fn moved() -> Self {
            Self::new().gone("notes/a.md", 1).came("archive/a.md", 1)
        }

        fn pairs(mut self) -> Vec<(String, String)> {
            self.listing.files.sort_by(|a, b| a.path.cmp(&b.path));
            let manifest = ScanManifest::from_entries(self.manifest);
            pair_moves(&self.root, &manifest, &self.listing, &self.diff)
                .into_iter()
                .collect()
        }
    }

    fn entry(file_identity: Option<FileIdentity>, mtime_ms: i64) -> ManifestEntry {
        ManifestEntry {
            size: 5,
            sha256: SEEN.to_owned(),
            mtime_ms,
            file_identity,
        }
    }

    fn found(path: &str, file_identity: Option<FileIdentity>) -> FileEntry {
        FileEntry {
            path: path.to_owned(),
            size: 5,
            mtime_ms: 1_000,
            sha256: SEEN.to_owned(),
            media_type: "text/markdown",
            file_identity,
        }
    }

    fn one(to: &str, from: &str) -> Vec<(String, String)> {
        vec![(to.to_owned(), from.to_owned())]
    }

    #[test]
    fn a_file_gone_from_one_path_and_found_unchanged_at_another_is_a_move() {
        assert_eq!(Scan::moved().pairs(), one("archive/a.md", "notes/a.md"));
        // Under the same access rules, as within a shared folder.
        let within = Scan::new()
            .kept("shared/.dohc-access", 9)
            .gone("shared/x/a.md", 1)
            .came("shared/y/a.md", 1);
        assert_eq!(within.pairs(), one("shared/y/a.md", "shared/x/a.md"));
    }

    #[test]
    fn a_file_that_changed_or_is_not_known_the_same_is_no_move() {
        let changed = |change: fn(&mut FileEntry)| {
            let mut scan = Scan::moved();
            change(&mut scan.diff.added[0]);
            scan.listing.files[0] = scan.diff.added[0].clone();
            scan.pairs()
        };
        assert_eq!(
            changed(|file| file.sha256 = "0".repeat(64)),
            [],
            "other bytes"
        );
        assert_eq!(changed(|file| file.size = 6), [], "another size");
        assert_eq!(changed(|file| file.mtime_ms = 2_000), [], "written since");
        assert_eq!(changed(|file| file.file_identity = None), [], "no identity");

        // A manifest seeded from the store, as for a version switch or an
        // undo, carries no mtime and no identity.
        for (identity, mtime_ms) in [(None, 0), (None, 1_000), (Some(1), 0)] {
            let mut scan = Scan::moved();
            let identity = identity.map(|n| scan.file(n, false));
            scan.manifest[0].1 = entry(identity, mtime_ms);
            assert_eq!(
                scan.pairs(),
                [],
                "a seeded manifest: {identity:?} at {mtime_ms}"
            );
        }

        let mut elsewhere = Scan::moved();
        let other = elsewhere.file(1, true);
        elsewhere.manifest[0].1 = entry(Some(other), 1_000);
        elsewhere.diff.added[0].file_identity = Some(other);
        assert_eq!(elsewhere.pairs(), [], "a file on another volume");
    }

    #[test]
    fn a_backup_a_secret_or_an_access_rule_is_no_move() {
        for to in [
            "notes/a.md.bak",
            "notes/a.md.orig",
            "notes/a.md~",
            "notes/a.md.tmp",
            "notes/a.md___jb_old___",
            "notes/a.md___jb_tmp___",
        ] {
            let scan = Scan::new().gone("notes/a.md", 1).came(to, 1);
            assert_eq!(scan.pairs(), [], "{to}");
        }
        let secret = Scan::new().gone("notes/.env", 1).came("archive/.env", 1);
        assert_eq!(secret.pairs(), [], "a secret");
        let marker = Scan::new()
            .gone("notes/.dohc-access", 1)
            .came("archive/.dohc-access", 1);
        assert_eq!(marker.pairs(), [], "an access marker");
    }

    #[test]
    fn a_move_across_access_rules_is_no_move() {
        let into = Scan::moved().kept("archive/.dohc-access", 9);
        assert_eq!(into.pairs(), [], "into a folder with rules");
        let out = Scan::moved().kept("notes/.dohc-access", 9);
        assert_eq!(out.pairs(), [], "out of a folder with rules");
        let new_rules = Scan::moved().came("archive/.dohc-access", 9);
        assert_eq!(new_rules.pairs(), [], "into a folder given rules");
        let mut old_rules = Scan::moved();
        old_rules
            .manifest
            .push(("notes/.dohc-access".to_owned(), entry(None, 0)));
        old_rules.diff.removed.push("notes/.dohc-access".to_owned());
        assert_eq!(old_rules.pairs(), [], "out of a folder whose rules went");
        let ruled_folder = Scan::new()
            .gone("team/.dohc-access", 9)
            .gone("team/a.md", 1)
            .came("team-2/.dohc-access", 9)
            .came("team-2/a.md", 1);
        assert_eq!(ruled_folder.pairs(), [], "a moved folder with rules");
        let mut unread = Scan::moved();
        unread.listing.failed.push(FailedPath {
            path: "archive/.dohc-access".to_owned(),
            kind: std::io::ErrorKind::PermissionDenied,
        });
        assert_eq!(unread.pairs(), [], "rules capture could not read");
        let out_of_twin = Scan::new()
            .kept("Notes/.dohc-access", 9)
            .gone("notes/a.md", 1)
            .came("archive/a.md", 1);
        assert_eq!(
            out_of_twin.pairs(),
            [],
            "out of another spelling of a folder with rules"
        );
        let into_twin = Scan::moved().kept("Archive/.dohc-access", 9);
        assert_eq!(
            into_twin.pairs(),
            [],
            "into another spelling of a folder with rules"
        );
        let between_twins = Scan::new()
            .kept("notes/.dohc-access", 9)
            .gone("Notes/a.md", 1)
            .came("notes/b.md", 1);
        assert_eq!(
            between_twins.pairs(),
            [],
            "between two spellings of a folder with rules"
        );
    }
}
