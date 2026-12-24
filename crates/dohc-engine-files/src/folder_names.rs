//! The name History uses for each folder.
//!
//! A disk that ignores case or Unicode normalization reaches one folder
//! through several spellings, and History compares names exactly. A folder
//! History calls `Docs` and the disk still stores as `docs` would therefore
//! list each of its files twice. The scan opens files by their real names and
//! reports them under History's folder names instead, so one file has one
//! path everywhere after it.
//!
//! The disk decides whether two spellings are one folder. On a disk that
//! keeps `docs` beside `Docs`, each keeps its own name.

use crate::diff::ScanManifest;
use crate::floor::fold_segment;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// `folder` with every segment folded: equal for the spellings a disk that
/// ignores case or normalization may take for one folder.
pub fn folder_key(folder: &str) -> String {
    let mut key = String::with_capacity(folder.len());
    for (index, segment) in folder.split('/').enumerate() {
        if index > 0 {
            key.push('/');
        }
        key.push_str(&fold_segment(segment));
    }
    key
}

/// Every folder above the file or folder at `path`, outermost first.
pub fn folders_above(path: &str) -> impl Iterator<Item = &str> {
    path.match_indices('/').map(|(end, _)| &path[..end])
}

/// A folder's last name.
pub fn last_name(folder: &str) -> &str {
    folder.rsplit('/').next().unwrap_or(folder)
}

/// Whether `path` is below a folder that `folder`, or one above it, spells
/// differently. Cheap enough to ask of every file a version has.
pub fn spelled_otherwise(folder: &str, path: &str) -> bool {
    let mut names = path.split('/');
    names.next_back();
    for (asked, known) in folder.split('/').zip(names) {
        if asked != known {
            return if asked.is_ascii() && known.is_ascii() {
                asked.eq_ignore_ascii_case(known)
            } else {
                fold_segment(asked) == fold_segment(known)
            };
        }
    }
    false
}

/// How many files History has below a folder, then how many protected ones. A
/// device can lack another's protected files, and the app's own rename leaves
/// them to capture, so they name a folder only when no other file does.
type Files = (usize, usize);

/// Each spelling of one folder with the files below it.
type Spellings = Vec<(String, Files)>;

/// Whether a folder has files, all of them protected.
fn only_protected(spellings: &[(String, Files)]) -> bool {
    matches!(spellings, [(_, (0, _)), ..])
}

/// The folders of one version's files as History spells them.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HistoryFolders {
    spellings: HashMap<String, Spellings>,
    /// Whether History spells any folder more than one way.
    mixed: bool,
    /// The files in a folder History spells more than one way, or where it has
    /// only protected files, by their folded paths. Each keeps the path History
    /// has for it. Empty while every folder has one spelling.
    files_in_mixed: HashMap<String, Vec<String>>,
}

impl HistoryFolders {
    /// The folders above `paths`, none of them protected.
    pub fn of<'a>(paths: impl IntoIterator<Item = &'a str, IntoIter: Clone>) -> Self {
        Self::of_files(paths.into_iter().map(|path| (path, false)))
    }

    /// The folders above all of a version's files, each given with whether it is
    /// protected.
    pub fn of_files<'a>(files: impl Iterator<Item = (&'a str, bool)> + Clone) -> Self {
        let mut direct: HashMap<&str, Files> = HashMap::new();
        for (path, protected) in files.clone() {
            if let Some((folder, _)) = path.rsplit_once('/') {
                let (others, secrets) = direct.entry(folder).or_default();
                *(if protected { secrets } else { others }) += 1;
            }
        }
        let mut below: HashMap<&str, Files> = HashMap::new();
        for (folder, (others, secrets)) in direct {
            for above in folders_above(folder).chain([folder]) {
                let below = below.entry(above).or_default();
                below.0 += others;
                below.1 += secrets;
            }
        }
        let mut spellings: HashMap<String, Spellings> = HashMap::new();
        for (folder, files) in below {
            spellings
                .entry(folder_key(folder))
                .or_default()
                .push((folder.to_owned(), files));
        }
        let mut mixed = false;
        for spellings in spellings.values_mut() {
            // Most files first, then by name, so every run picks the same one.
            spellings.sort_by(|(a, a_files), (b, b_files)| b_files.cmp(a_files).then(a.cmp(b)));
            mixed |= spellings.len() > 1;
        }
        let mut names = HistoryFolders {
            spellings,
            mixed,
            files_in_mixed: HashMap::new(),
        };
        if mixed {
            let mut files_in_mixed: HashMap<String, Vec<String>> = HashMap::new();
            for (path, _) in files {
                let folder = path.rsplit_once('/').map(|(folder, _)| folder);
                let spellings = folder.map_or(&[][..], |folder| names.spellings(folder));
                if spellings.len() > 1 || only_protected(spellings) {
                    let same = files_in_mixed.entry(folder_key(path)).or_default();
                    same.push(path.to_owned());
                }
            }
            names.files_in_mixed = files_in_mixed;
        }
        names
    }

    pub fn is_empty(&self) -> bool {
        self.spellings.is_empty()
    }

    fn spellings(&self, folder: &str) -> &[(String, Files)] {
        self.spellings
            .get(&folder_key(folder))
            .map_or(&[], Vec::as_slice)
    }

    fn spelled(&self, folder: &str) -> impl Iterator<Item = &str> {
        self.spellings(folder).iter().map(|(name, _)| name.as_str())
    }

    /// Whether `now`, read later, names one of these folders another way. A
    /// scan under the names in `layer`, which knew these, then lists files at
    /// paths History has left.
    pub fn outdated_by(&self, now: &HistoryFolders, layer: &HistoryFolders) -> bool {
        let renamed = |(key, before): (&String, &Spellings)| {
            now.spellings.get(key).is_some_and(|after| {
                // With other files, the folder's own name counts, and not only
                // those above it.
                now.mixed && only_protected(before) && !only_protected(after)
                    || before.len() != after.len()
                    || !before
                        .iter()
                        .all(|(name, _)| after.iter().any(|(other, _)| other == name))
            })
        };
        // In a folder with several names, each file's own path counts.
        self.spellings.iter().any(renamed)
            || now.files_in_mixed.iter().any(|(key, files)| {
                let known = self.files_in_mixed.get(key);
                files.iter().any(|path| {
                    !known.is_some_and(|known| known.contains(path))
                        && !layer.lists_new_file_at(path)
                })
            })
    }

    /// Whether a scan under these names lists a file new to a folder with
    /// several names at `path`: in the spelling [`Self::holding`] gives, or else
    /// the one most files have. Unknown where all of them are protected, as
    /// the folders above then name it.
    fn lists_new_file_at(&self, path: &str) -> bool {
        let Some((folder, name)) = path.rsplit_once('/') else {
            return true;
        };
        let spellings = self.spellings(folder);
        let [(first, most), others @ ..] = spellings else {
            return false;
        };
        let holding = self.holding(spellings.iter().map(|(spelling, _)| spelling), name);
        most.0 > 0
            && others.iter().all(|(_, files)| files.0 < most.0)
            && holding.unwrap_or(first) == folder
    }

    /// The first of `folders`, which spell one folder that has several names,
    /// where History has the file `name`. Without one, the first where it has a
    /// file whose name differs from `name` as theirs do: that file, renamed.
    fn holding<'a>(
        &self,
        mut folders: impl Iterator<Item = &'a String> + Clone,
        name: &str,
    ) -> Option<&'a String> {
        let known = |folder: &str| self.files_in_mixed.get(&folder_key(&joined(folder, name)));
        let files = known(folders.clone().next()?)?;
        let has = |folder: &str, renamed: bool| {
            files.iter().any(|file| {
                let (above, last) = file.rsplit_once('/').unwrap_or(("", file));
                above == folder && (renamed || last == name)
            })
        };
        let named = folders.clone().find(|folder| has(folder, false));
        named.or_else(|| folders.find(|folder| has(folder, true)))
    }

    /// Whether History, now naming its folders as in `now`, would call a
    /// folder above `path` something a scan under these names could not know.
    /// A folder both lists spell alike, or that `now` spells as `path` does,
    /// is known.
    pub fn outdated_for(&self, now: &HistoryFolders, path: &str) -> bool {
        folders_above(path).any(|folder| {
            let names: Vec<&str> = now.spelled(folder).collect();
            !names.is_empty()
                && names != [folder]
                && names != self.spelled(folder).collect::<Vec<_>>()
        })
    }
}

/// A folder the disk stores under a name History does not use for it, or that
/// History spells more than one way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RespelledFolder {
    /// History's name for the folder, from the root. The files the scan listed
    /// inside are under it, except those History has under another spelling.
    pub history: String,
    /// The folder's own name on disk.
    pub disk_name: String,
}

/// The names History uses for a folder other than, or beside, its path on disk.
pub(crate) struct OtherNames {
    history: String,
    others: Vec<String>,
}

/// How a scan names one folder it walks.
pub(crate) struct NamedFolder {
    /// The folder's path on disk.
    disk: String,
    /// History's path for it.
    pub(crate) history: String,
    /// The other paths History has files under for this same folder.
    others: Vec<String>,
}

impl NamedFolder {
    /// The folder at `disk`, with what [`FolderNamer::below`] gave for it.
    pub(crate) fn new(disk: String, names: Option<OtherNames>) -> Self {
        let (history, others) = match names {
            Some(names) => (names.history, names.others),
            None => (disk.clone(), Vec::new()),
        };
        NamedFolder {
            disk,
            history,
            others,
        }
    }
}

/// Names the folders of one scan.
pub(crate) struct FolderNamer<'a> {
    root: &'a Path,
    /// `root` in the form the disk answers in, asked for once it is needed.
    canonical_root: Option<PathBuf>,
    prior: &'a ScanManifest,
    /// The folders of `prior`, which has the files recorded since `prior`'s
    /// names were read. Built at the first folder those names lack.
    recorded_since: Option<HistoryFolders>,
    pub(crate) respelled: Vec<RespelledFolder>,
}

impl<'a> FolderNamer<'a> {
    pub(crate) fn new(root: &'a Path, prior: &'a ScanManifest) -> Self {
        FolderNamer {
            root,
            canonical_root: None,
            prior,
            recorded_since: None,
            respelled: Vec::new(),
        }
    }

    /// History's names for the folder stored as `name` in `parent`, or `None`
    /// when it has only the folder's path on disk.
    pub(crate) fn below(&mut self, parent: &NamedFolder, name: &str) -> Option<OtherNames> {
        let disk = joined(&parent.disk, name);
        // A folder new to History is below its parent's name there.
        let own = joined(&parent.history, name);
        let mut spellings = self.prior.history_folders().spellings(&own);
        if spellings.is_empty() && !self.prior.has_folder(&own) {
            let prior = self.prior;
            spellings = self
                .recorded_since
                .get_or_insert_with(|| {
                    HistoryFolders::of(prior.iter().map(|(path, _)| path.as_str()))
                })
                .spellings(&own);
        }
        let alone = |history: String| {
            (history != disk).then(|| OtherNames {
                history,
                others: Vec::new(),
            })
        };
        if spellings.is_empty() || matches!(spellings, [(only, _)] if *only == own) {
            return alone(own);
        }
        let root = self.canonical_root.get_or_insert_with(|| {
            self.root
                .canonicalize()
                .unwrap_or_else(|_| self.root.to_path_buf())
        });
        let mut here: Vec<&(String, Files)> = spellings
            .iter()
            .filter(|(spelling, _)| *spelling == disk || is_spelling_of(root, &disk, spelling))
            .collect();
        // Between spellings with as many files, the disk's name wins.
        here.sort_by_key(|(spelling, (ordinary, _))| {
            (std::cmp::Reverse(*ordinary), last_name(spelling) != name)
        });
        let Some((first, (ordinary, _))) = here.first() else {
            return alone(own);
        };
        // Protected files alone say nothing of the folders above theirs.
        let history = if *ordinary > 0 {
            first.clone()
        } else {
            joined(&parent.history, last_name(first))
        };
        let others: Vec<String> = here
            .iter()
            .map(|(spelling, _)| spelling)
            .filter(|spelling| **spelling != history)
            .cloned()
            .collect();
        if last_name(&history) != name || !others.is_empty() {
            self.respelled.push(RespelledFolder {
                history: history.clone(),
                disk_name: name.to_owned(),
            });
        }
        Some(OtherNames { history, others })
    }

    /// History's path for the file stored as `name` in `folder`.
    pub(crate) fn file(&self, folder: &NamedFolder, name: &str) -> String {
        if folder.others.is_empty() {
            return joined(&folder.history, name);
        }
        let names = std::iter::once(&folder.history).chain(&folder.others);
        let holding = self.prior.history_folders().holding(names, name);
        joined(holding.unwrap_or(&folder.history), name)
    }
}

pub(crate) fn joined(folder: &str, name: &str) -> String {
    let mut path = String::with_capacity(folder.len() + 1 + name.len());
    if !folder.is_empty() {
        path.push_str(folder);
        path.push('/');
    }
    path.push_str(name);
    path
}

/// Whether `spelling` reaches the folder the disk stores as `disk`, below a
/// canonical `root`, because the disk ignores how their names differ. Never
/// true through a link.
fn is_spelling_of(root: &Path, disk: &str, spelling: &str) -> bool {
    only_respells(root, spelling, disk)
        && matches!(
            crate::reconcile::disk_spelling_in(root, &root.join(spelling)),
            Ok(Some(stored)) if stored == disk
        )
}

/// Whether `spelling` and `stored`, below a canonical `root`, differ only in
/// case or Unicode normalization, and nowhere through a link. A caller that
/// also knows both reach one folder may use either name for it.
pub fn only_respells(root: &Path, spelling: &str, stored: &str) -> bool {
    let mut lookup = root.to_path_buf();
    let mut stored = stored.split('/');
    for segment in spelling.split('/') {
        let Some(stored) = stored.next() else {
            return false;
        };
        lookup.push(segment);
        if segment != stored
            && (fold_segment(segment) != fold_segment(stored)
                || !std::fs::symlink_metadata(&lookup).is_ok_and(|entry| entry.is_dir()))
        {
            return false;
        }
    }
    stored.next().is_none()
}

/// Whether the disk stores a file below `root` as History's `path`: its own name
/// exactly so, and each folder above it under that name or one it only respells.
/// The scan lists such a file at `path`.
pub fn stored_at(root: &Path, path: &str) -> bool {
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    let Ok(Some(stored)) = crate::reconcile::disk_spelling_in(&root, &root.join(path)) else {
        return false;
    };
    stored == path || last_name(&stored) == last_name(path) && only_respells(&root, path, &stored)
}

/// History's path for the file that `path`, in any spelling the disk takes,
/// reaches or would reach below `root`. For a folder, which ends in `/`, every
/// path History has for it, the one a scan lists new files under first. Empty
/// when no such folder is there or a link is on the way.
pub fn history_paths(root: &Path, names: &Arc<HistoryFolders>, path: &str) -> Vec<String> {
    let found = || {
        let root = root.canonicalize().ok()?;
        let (folder, name) = path.rsplit_once('/')?;
        let disk = crate::reconcile::disk_spelling_in(&root, &root.join(folder)).ok()??;
        only_respells(&root, folder, &disk).then_some((root, disk, name))
    };
    let Some((root, disk, name)) = found() else {
        return Vec::new();
    };
    let prior = ScanManifest::empty().with_history_folders(Arc::clone(names));
    let mut namer = FolderNamer::new(&root, &prior);
    let mut folder = NamedFolder::new(String::new(), None);
    for segment in disk.split('/') {
        let names = namer.below(&folder, segment);
        folder = NamedFolder::new(joined(&folder.disk, segment), names);
    }
    if name.is_empty() {
        return [vec![folder.history], folder.others].concat();
    }
    vec![namer.file(&folder, name)]
}

/// The one of `files` that `path` names in another spelling of its folder, once
/// that folder is gone from the disk below `root`, as when the app has moved it
/// and records each file. Then only the disk's ignoring case tells that both
/// spellings are one folder.
pub fn path_once_gone<'a>(root: &Path, files: &'a [String], path: &str) -> Option<&'a str> {
    let (folder, name) = path.rsplit_once('/')?;
    let gone = |folder: &str| std::fs::symlink_metadata(root.join(folder)).is_err();
    if !gone(folder) {
        return None;
    }
    let storage = crate::floor::ENGINE_STORAGE_SEGMENT;
    let stored = crate::reconcile::disk_spelling(root, &storage.to_ascii_uppercase());
    if !matches!(stored, Ok(Some(stored)) if stored == storage) {
        return None;
    }
    let key = folder_key(folder);
    let mut found = files.iter().filter_map(|file| {
        let (folder, last) = file.rsplit_once('/')?;
        (last == name && folder_key(folder) == key && gone(folder)).then_some(file.as_str())
    });
    let only = found.next()?;
    found.next().is_none().then_some(only)
}

/// What became of a folder that was to take History's name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FolderRename {
    /// The disk stores the folder under History's name.
    Done,
    /// The disk refused, as Windows does while anything inside is open. The
    /// folder and everything in it are as they were.
    Refused,
    /// No such folder is there, or it is not the one History names.
    Gone,
}

/// Whether the disk still stores the folder `folder.history` reaches below
/// `root` as `folder.disk_name`.
pub fn stored_as(root: &Path, folder: &RespelledFolder) -> bool {
    let Ok(root) = root.canonicalize() else {
        return false;
    };
    let stored = crate::reconcile::disk_spelling_in(&root, &root.join(&folder.history));
    matches!(stored, Ok(Some(disk)) if last_name(&disk) == folder.disk_name
        && only_respells(&root, &folder.history, &disk))
}

/// Give the folder that `history` reaches below `root` the name History has
/// for it. Only the last name changes. The rename is one step on disk, so it
/// moves everything inside or nothing.
pub fn take_history_name(root: &Path, history: &str) -> FolderRename {
    let Ok(root) = root.canonicalize() else {
        return FolderRename::Refused;
    };
    let to = root.join(history);
    let stored = |path: &Path| crate::reconcile::disk_spelling_in(&root, path);
    let disk = match stored(&to) {
        Ok(Some(disk)) => disk,
        Ok(None) => return FolderRename::Gone,
        Err(_) => return FolderRename::Refused,
    };
    if !only_respells(&root, history, &disk) || !to.is_dir() {
        return FolderRename::Gone;
    }
    if last_name(&disk) == last_name(history) {
        return FolderRename::Done;
    }
    if std::fs::rename(to.with_file_name(last_name(&disk)), &to).is_err() {
        return FolderRename::Refused;
    }
    // A disk can accept the rename and keep the old name.
    match stored(&to) {
        Ok(Some(disk)) if last_name(&disk) == last_name(history) => FolderRename::Done,
        _ => FolderRename::Refused,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_engine_testkit::ScratchDir;

    fn seeded(paths: &[&str]) -> ScanManifest {
        ScanManifest::empty().with_history_folders(HistoryFolders::of(paths.iter().copied()).into())
    }

    /// The scan's path for each file on disk, and the folders it respelled.
    fn scanned(root: &Path, prior: &ScanManifest) -> (Vec<String>, Vec<(String, String)>) {
        let scanner = crate::Scanner::new(crate::ScanBounds::default()).expect("scanner");
        let token = crate::CancellationToken::new();
        let crate::ScanOutcome::Completed(listing) =
            scanner.scan_with_prior(root, prior, &token).expect("scan")
        else {
            panic!("the scan was cancelled");
        };
        (
            listing.files.into_iter().map(|file| file.path).collect(),
            listing
                .respelled_folders
                .into_iter()
                .map(|folder| (folder.history, folder.disk_name))
                .collect(),
        )
    }

    fn write(root: &Path, path: &str) {
        let path = root.join(path);
        std::fs::create_dir_all(path.parent().expect("folder")).expect("create the folder");
        std::fs::write(path, b"text").expect("write");
    }

    /// Whether this disk reaches one folder through both spellings.
    fn ignores_case(root: &Path) -> bool {
        std::fs::create_dir(root.join("probe")).expect("probe");
        let ignores = root.join("PROBE").is_dir();
        std::fs::remove_dir(root.join("probe")).expect("probe");
        ignores
    }

    #[test]
    fn a_path_below_another_spelling_of_a_folder_is_told_apart() {
        for path in ["Docs/a.md", "docs/Sub/a.md", "docs/Sub/more/a.md"] {
            assert!(spelled_otherwise("docs/sub", path), "{path}");
        }
        for path in [
            "docs/a.md",
            "docs/sub/a.md",
            "docs/Sub",
            "docs2/a.md",
            "DOCS",
        ] {
            assert!(!spelled_otherwise("docs/sub", path), "{path}");
        }
        assert!(spelled_otherwise("caf\u{e9}", "cafe\u{301}/a.md"));
    }

    #[test]
    fn a_file_is_stored_at_a_path_whose_folder_the_disk_respells() {
        let scratch = ScratchDir::new_named("folder-names").expect("scratch");
        let root = scratch.path();
        let ignores_case = ignores_case(root);
        write(root, "docs/sub/a.md");
        assert!(stored_at(root, "docs/sub/a.md"));
        assert_eq!(stored_at(root, "Docs/Sub/a.md"), ignores_case);
        for other in ["docs/sub/A.md", "docs/a.md", "docs/sub/b.md"] {
            assert!(!stored_at(root, other), "{other}");
        }
    }

    #[test]
    fn a_scan_names_a_folder_as_history_does_when_the_disk_ignores_case() {
        let scratch = ScratchDir::new_named("folder-names").expect("scratch");
        let root = scratch.path();
        let ignores_case = ignores_case(root);
        write(root, "docs/a.md");
        write(root, "docs/new.md");
        write(root, "docs/sub/c.md");
        write(root, "docs/new folder/d.md");
        write(root, "other/e.md");
        let prior = seeded(&["Docs/a.md", "Docs/Sub/c.md", "other/e.md"]);
        let (files, respelled) = scanned(root, &prior);
        if ignores_case {
            assert_eq!(
                files,
                [
                    "Docs/Sub/c.md",
                    "Docs/a.md",
                    "Docs/new folder/d.md",
                    "Docs/new.md",
                    "other/e.md"
                ]
            );
            assert_eq!(
                respelled,
                [
                    ("Docs".to_owned(), "docs".to_owned()),
                    ("Docs/Sub".to_owned(), "sub".to_owned())
                ]
            );
        } else {
            assert_eq!(
                files,
                [
                    "docs/a.md",
                    "docs/new folder/d.md",
                    "docs/new.md",
                    "docs/sub/c.md",
                    "other/e.md"
                ]
            );
            assert!(respelled.is_empty());
        }
    }

    #[test]
    fn a_file_keeps_its_path_in_a_folder_history_spells_two_ways() {
        let scratch = ScratchDir::new_named("folder-names-mixed").expect("scratch");
        let root = scratch.path();
        if !ignores_case(root) {
            return;
        }
        for file in ["a.md", "b.md", "c.md", "new.md"] {
            write(root, &format!("docs/{file}"));
        }
        let prior = seeded(&["docs/a.md", "Docs/b.md", "Docs/c.md"]);
        let (files, respelled) = scanned(root, &prior);
        assert_eq!(
            files,
            ["Docs/b.md", "Docs/c.md", "Docs/new.md", "docs/a.md"]
        );
        assert_eq!(respelled, [("Docs".to_owned(), "docs".to_owned())]);
        // As many files under each name: the disk's own is kept.
        let prior = seeded(&["docs/a.md", "Docs/b.md"]);
        let (files, respelled) = scanned(root, &prior);
        assert_eq!(
            files,
            ["Docs/b.md", "docs/a.md", "docs/c.md", "docs/new.md"]
        );
        assert_eq!(respelled, [("docs".to_owned(), "docs".to_owned())]);
        // A file that only changes its capitals keeps its folder's name too.
        std::fs::rename(root.join("docs/a.md"), root.join("docs/A.md")).expect("rename");
        let prior = seeded(&["docs/a.md", "Docs/b.md", "Docs/c.md"]);
        assert_eq!(
            scanned(root, &prior).0,
            ["Docs/b.md", "Docs/c.md", "Docs/new.md", "docs/A.md"]
        );
    }

    /// Two real folders on a disk that tells case apart stay two, and a link
    /// is never another spelling of the folder it leads to.
    #[cfg(unix)]
    #[test]
    fn two_folders_and_a_link_keep_their_own_names() {
        let scratch = ScratchDir::new_named("folder-names-two").expect("scratch");
        let root = scratch.path();
        if ignores_case(root) {
            return;
        }
        write(root, "docs/a.md");
        write(root, "Docs/b.md");
        write(root, "notes/c.md");
        std::os::unix::fs::symlink(root.join("notes"), root.join("Notes")).expect("link");
        let prior = seeded(&["Docs/b.md", "Docs/z.md", "Notes/c.md"]);
        let (files, respelled) = scanned(root, &prior);
        assert_eq!(files, ["Docs/b.md", "docs/a.md", "notes/c.md"]);
        assert!(respelled.is_empty());
        let canonical = root.canonicalize().expect("root");
        assert!(!only_respells(&canonical, "Notes", "notes"));
        assert_eq!(take_history_name(root, "Notes"), FolderRename::Gone);
        assert_eq!(take_history_name(root, "DOCS"), FolderRename::Gone);
    }

    #[test]
    fn a_folder_takes_historys_name_whole_or_not_at_all() {
        let scratch = ScratchDir::new_named("folder-names-rename").expect("scratch");
        let root = scratch.path();
        if !ignores_case(root) {
            return;
        }
        write(root, "docs/sub/a.md");
        write(root, "docs/node_modules/kept.js");
        let names = |folder: &str| -> Vec<String> {
            let mut names: Vec<String> = std::fs::read_dir(root.join(folder))
                .expect("list")
                .map(|entry| {
                    entry
                        .expect("entry")
                        .file_name()
                        .into_string()
                        .expect("name")
                })
                .collect();
            names.sort();
            names
        };
        #[cfg(windows)]
        {
            let open = std::fs::File::open(root.join("docs/sub/a.md")).expect("open");
            assert_eq!(take_history_name(root, "Docs"), FolderRename::Refused);
            assert_eq!(names(""), ["docs"]);
            drop(open);
        }
        assert_eq!(take_history_name(root, "Docs/Sub"), FolderRename::Done);
        assert_eq!(names(""), ["docs"]);
        assert_eq!(names("docs"), ["Sub", "node_modules"]);
        assert_eq!(take_history_name(root, "Docs"), FolderRename::Done);
        assert_eq!(take_history_name(root, "Docs"), FolderRename::Done);
        assert_eq!(names(""), ["Docs"]);
        assert_eq!(names("Docs/Sub"), ["a.md"]);
        assert_eq!(take_history_name(root, "Gone"), FolderRename::Gone);
    }

    #[test]
    fn a_path_from_the_disk_leads_to_the_file_history_has() {
        let scratch = ScratchDir::new_named("folder-names-path").expect("scratch");
        let root = scratch.path();
        let ignores_case = ignores_case(root);
        write(root, "docs/a.md");
        write(root, "docs/b.md");
        write(root, "docs/sub/c.md");
        let names = HistoryFolders::of(["docs/a.md", "Docs/b.md", "Docs/z.md"]).into();
        let found = |path: &str| history_paths(root, &names, path);
        assert_eq!(found("docs/a.md"), ["docs/a.md"]);
        for nowhere in ["missing/a.md", "top.md"] {
            assert!(found(nowhere).is_empty(), "{nowhere}");
        }
        // A folder new to History takes the disk's name.
        write(root, "made/d.md");
        assert_eq!(found("made/d.md"), ["made/d.md"]);
        if !ignores_case {
            assert_eq!(found("docs/"), ["docs"]);
            assert_eq!(found("docs/b.md"), ["docs/b.md"]);
            assert!(found("DOCS/a.md").is_empty());
            return;
        }
        assert_eq!(found("docs/b.md"), ["Docs/b.md"]);
        assert_eq!(found("DOCS/a.md"), ["docs/a.md"]);
        assert_eq!(found("docs/new.md"), ["Docs/new.md"]);
        assert_eq!(found("docs/sub/c.md"), ["Docs/sub/c.md"]);
        assert_eq!(found("Made/d.md"), ["made/d.md"]);
        assert_eq!(found("DOCS/"), ["Docs", "docs"]);
        assert_eq!(found("DOCS/Sub/"), ["Docs/sub"]);
    }

    #[test]
    fn a_file_of_a_folder_that_is_gone_is_the_only_one_it_can_be() {
        let scratch = ScratchDir::new_named("folder-names-gone").expect("scratch");
        let root = scratch.path();
        let ignores_case = ignores_case(root);
        std::fs::create_dir(root.join(".dohc")).expect("the engine's own folder");
        let files = ["docs/a.md", "docs/sub/b.md", "Two/c.md", "two/c.md"].map(str::to_owned);
        let found = |path: &str| path_once_gone(root, &files, path);
        let when_ignored = |path: &'static str| ignores_case.then_some(path);
        assert_eq!(found("Docs/a.md"), when_ignored("docs/a.md"));
        assert_eq!(found("Docs/Sub/b.md"), when_ignored("docs/sub/b.md"));
        // A file's own name is never another's.
        for unknown in ["Docs/A.md", "Docs/new.md", "TWO/c.md", "a.md"] {
            assert_eq!(found(unknown), None, "{unknown}");
        }
        // The disk can still answer.
        write(root, "docs/a.md");
        assert_eq!(found("Docs/a.md"), None);
    }

    #[test]
    fn protected_files_name_a_folder_only_when_no_other_does() {
        let spelled = |files: &[(&str, bool)]| {
            let names = HistoryFolders::of_files(files.iter().copied());
            names.spelled("docs").map(str::to_owned).collect::<Vec<_>>()
        };
        let secrets = [("docs/.env", true), ("docs/sub/.env", true)];
        assert_eq!(spelled(&secrets), ["docs"]);
        let [one, two] = secrets;
        assert_eq!(spelled(&[one, two, ("Docs/a.md", false)]), ["Docs", "docs"]);
        assert_eq!(spelled(&[one, two, ("Docs/.env", true)]), ["docs", "Docs"]);

        let scratch = ScratchDir::new_named("folder-names-protected").expect("scratch");
        let root = scratch.path();
        if !ignores_case(root) {
            return;
        }
        for file in [
            "a.md",
            "b.md",
            "new.md",
            "sub/.env",
            "sub/new.md",
            "sub/in/.env",
        ] {
            write(root, &format!("docs/{file}"));
        }
        let listed = |files: &[(&str, bool)]| {
            let names = HistoryFolders::of_files(files.iter().copied());
            scanned(
                root,
                &ScanManifest::empty().with_history_folders(names.into()),
            )
            .0
        };
        // Nor do they name the folders above theirs for a new file.
        let files = [
            ("Docs/a.md", false),
            ("docs/sub/.env", true),
            ("docs/sub/in/.env", true),
        ];
        assert_eq!(
            listed(&files),
            [
                "Docs/a.md",
                "Docs/b.md",
                "Docs/new.md",
                "Docs/sub/new.md",
                "docs/sub/.env",
                "docs/sub/in/.env"
            ]
        );
        // Nor when a folder's names have as many other files: the disk's is kept.
        let files = [
            ("Docs/a.md", false),
            ("docs/b.md", false),
            ("Docs/sub/.env", true),
        ];
        assert_eq!(
            listed(&files),
            [
                "Docs/a.md",
                "Docs/sub/.env",
                "docs/b.md",
                "docs/new.md",
                "docs/sub/in/.env",
                "docs/sub/new.md"
            ]
        );
    }

    #[test]
    fn names_are_outdated_by_a_renamed_folder_and_by_no_new_file() {
        let of = |paths: &[&str]| HistoryFolders::of(paths.iter().copied());
        let before = of(&["docs/a.md", "docs/sub/b.md", "other/c.md"]);
        for renamed in [
            &["Docs/a.md", "Docs/sub/b.md", "other/c.md"][..],
            // One file so far, or only the inner folder.
            &["Docs/a.md", "docs/sub/b.md", "other/c.md"],
            &["docs/a.md", "docs/Sub/b.md", "other/c.md"],
        ] {
            assert!(before.outdated_by(&of(renamed), &before), "{renamed:?}");
        }
        for same in [
            &["docs/a.md", "docs/sub/b.md", "docs/new.md", "made/d.md"][..],
            &["docs/sub/b.md"],
            &[],
        ] {
            assert!(!before.outdated_by(&of(same), &before), "{same:?}");
        }
        // The next file of a rename that arrives in parts.
        let part = of(&["Docs/a.md", "docs/b.md", "docs/c.md"]);
        assert!(!part.outdated_by(&part, &part));
        let next = of(&["Docs/a.md", "Docs/b.md", "docs/c.md"]);
        assert!(part.outdated_by(&next, &part));
        // A file new to a folder with two names is listed in the spelling most
        // files have.
        let known = ["Docs/a.md", "docs/b.md", "docs/c.md"];
        let with = |path: &str| of(&[&known[..], &[path]].concat());
        assert!(!part.outdated_by(&with("docs/new.md"), &part));
        assert!(part.outdated_by(&with("Docs/new.md"), &part));
        // One already listed in the other spelling is not new.
        assert!(part.outdated_by(&with("docs/a.md"), &part));
        // Nor is a listed file that only changed its capitals.
        assert!(!part.outdated_by(&with("Docs/A.md"), &part));
        assert!(part.outdated_by(&with("docs/A.md"), &part));
        // A file that arrives where a scan knew only protected ones, which it
        // lists under the names of the folders above.
        let secret = |files: &[(&str, bool)]| {
            let known = [("Docs/a.md", false), ("docs/in/.env", true)];
            let files = [&known[..], files].concat();
            HistoryFolders::of_files(files.into_iter())
        };
        let alone = secret(&[]);
        assert!(!alone.outdated_by(&alone, &alone));
        for arrived in [("docs/in/new.md", false), ("docs/in/.env.two", true)] {
            let now = secret(&[arrived]);
            assert!(alone.outdated_by(&now, &alone), "{arrived:?}");
            assert!(!now.outdated_by(&now, &now), "{arrived:?}");
        }
        // Which costs nothing while every folder has one name.
        let plain = |files: &[(&str, bool)]| HistoryFolders::of_files(files.iter().copied());
        let before = plain(&[("in/.env", true)]);
        assert!(!before.outdated_by(&plain(&[("in/.env", true), ("in/a.md", false)]), &before));
        // What counts is where the scan lists it, not what History calls the
        // folder since.
        let fewer = of(&["Docs/a.md", "docs/c.md"]);
        assert!(!part.outdated_by(&fewer, &part));
        let more = of(&["Docs/a.md", "Docs/new.md", "docs/c.md"]);
        assert!(fewer.outdated_by(&more, &part));
    }

    #[test]
    fn names_are_outdated_only_for_a_folder_history_renamed() {
        let of = |paths: &[&str]| HistoryFolders::of(paths.iter().copied());
        let before = of(&["docs/a.md", "docs/b.md", "other/c.md"]);
        let renamed = of(&["Docs/a.md", "Docs/b.md", "other/c.md"]);
        assert!(before.outdated_for(&renamed, "docs/new.md"));
        assert!(!before.outdated_for(&renamed, "other/new.md"));
        assert!(!before.outdated_for(&before, "docs/new.md"));
        // A folder recorded since, under the name the scan gave it.
        let more = of(&["docs/a.md", "docs/b.md", "other/c.md", "made/d.md"]);
        assert!(!before.outdated_for(&more, "made/e.md"));
        assert!(before.outdated_for(&more, "Made/e.md"));
        // Two real folders History has long known do not count as news.
        assert!(!renamed.outdated_for(&renamed, "docs/new.md"));
    }
}
