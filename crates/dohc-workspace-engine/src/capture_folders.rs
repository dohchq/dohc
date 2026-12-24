//! Gives a folder on disk the name History has for it, when the name changed
//! in History.
//!
//! A pulled rename, or a version change, can leave a folder stored as `docs`
//! that History calls `Docs`. Capture lists its files under History's name
//! (see [`dohc_engine_files::folder_names`]), so work goes on. This renames
//! the folder on disk to match, and tries again later when the disk refuses,
//! as Windows does while anything inside is open.
//!
//! The same difference shows when a person renames the folder outside dohc.
//! What tells them apart is the name the disk had when capture last settled
//! there: if that is History's name, the disk changed since, and the folder is
//! left alone. When nobody saw what the disk had, as for a folder a pull wrote
//! a moment ago, it takes History's name.

use dohc_engine_files::folder_names::{folder_key, folders_above, last_name};
use dohc_engine_files::{
    CaptureOp, FolderRename, HistoryFolders, ReconcileRun, RespelledFolder, StatHintEntry,
};
use dohc_engine_runtime::ActorHandle;
use dohc_engine_runtime::actor::FolderNames;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::time::Instant;

/// How long a folder the disk refused to rename waits for the next try.
const RETRY_INTERVAL: Duration = Duration::from_secs(10);

/// The folder names a capture layer lists files under, which it reads once, when
/// it starts, and what History has called its folders since.
#[derive(Debug, Default)]
pub(crate) struct LayerNames {
    layer: Arc<HistoryFolders>,
    /// When the layer started, then at the last look, with the folders that look
    /// recorded.
    known: Option<FolderNames>,
}

impl LayerNames {
    pub(crate) fn new(names: Option<&FolderNames>) -> Self {
        LayerNames {
            layer: names.map_or_else(Arc::default, |names| Arc::clone(&names.names)),
            known: names.cloned(),
        }
    }

    /// Whether History has renamed a folder since the layer read the names, as
    /// after a pull. Its scans then list files at paths History has left, so
    /// only a new layer can go on. Asked under the apply gate.
    pub(crate) async fn changed(&mut self, actor: &ActorHandle, workspace_id: &str) -> bool {
        let read = actor.folder_names_since(workspace_id.to_owned(), self.known.clone());
        let Ok(Some(now)) = read.await else {
            return false;
        };
        let last = self
            .known
            .as_ref()
            .map_or(&self.layer, |known| &known.names);
        let renamed = last.outdated_by(&now.names, &self.layer);
        // Until a new layer starts, the next look must find it too.
        if !renamed {
            self.known = Some(now);
        }
        renamed
    }

    /// Whether `run` lists files under names History has changed.
    pub(crate) async fn are_outdated(
        &mut self,
        actor: &ActorHandle,
        workspace_id: &str,
        run: &ReconcileRun,
    ) -> bool {
        if matches!(run, ReconcileRun::Cancelled) {
            return false;
        }
        if self.changed(actor, workspace_id).await {
            return true;
        }
        let (ReconcileRun::Completed(plan), Some(now)) = (run, &self.known) else {
            return false;
        };
        // A folder new to History since, which this scan lists under another
        // name.
        plan.ops.iter().any(|op| {
            matches!(op, CaptureOp::Ingest { path, .. }
                if self.layer.outdated_for(&now.names, path))
        })
    }
}

/// The last name of each folder on disk, by [`folder_key`]. `None` when the
/// folder had several, so none of them says what the disk had.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct DiskNames(HashMap<String, Option<String>>);

impl DiskNames {
    /// The folders above `paths`, which spell each as the disk did.
    pub(crate) fn of<'a>(paths: impl IntoIterator<Item = &'a str>) -> Self {
        let mut listed: HashSet<&str> = HashSet::new();
        for path in paths {
            let folders: Vec<&str> = folders_above(path).collect();
            for folder in folders.into_iter().rev() {
                if !listed.insert(folder) {
                    break;
                }
            }
        }
        let mut names: HashMap<String, Option<String>> = HashMap::new();
        for folder in listed {
            let name = last_name(folder);
            names
                .entry(folder_key(folder))
                .and_modify(|known| {
                    if known.as_deref() != Some(name) {
                        *known = None;
                    }
                })
                .or_insert_with(|| Some(name.to_owned()));
        }
        DiskNames(names)
    }

    /// The folders above `to` that a rename from `from` gave another name, when
    /// the disk has that name already: dohc renamed them itself, so capture must
    /// not take it for a person's change.
    pub(crate) fn renamed(root: &Path, from: &str, to: &str) -> Self {
        let stored = dohc_engine_files::disk_spelling(root, to);
        if !matches!(stored, Ok(Some(stored)) if stored == to) {
            return DiskNames::default();
        }
        let folders = folders_above(from).zip(folders_above(to));
        let renamed = folders.filter(|(from, to)| last_name(from) != last_name(to));
        DiskNames(
            renamed
                .map(|(_, to)| (folder_key(to), Some(last_name(to).to_owned())))
                .collect(),
        )
    }

    pub(crate) fn extend(&mut self, later: DiskNames) {
        self.0.extend(later.0);
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    fn get(&self, key: &str) -> Option<&str> {
        self.0.get(key)?.as_deref()
    }
}

/// What a capture layer's opening scan found of folders whose name on disk is
/// not History's only name for them.
#[derive(Debug, Default)]
pub(crate) struct LayerFolders {
    /// By [`folder_key`], the last name each had on disk when capture last
    /// settled there. `None` when that is not known.
    settled: HashMap<String, Option<String>>,
    /// The folders to rename on disk, as History names them, outer before
    /// inner.
    waiting: Vec<String>,
    retry_at: Option<Instant>,
}

impl LayerFolders {
    /// `before` is what the disk called its folders at the last look before
    /// this scan.
    pub(crate) fn new(respelled: &[RespelledFolder], before: &DiskNames) -> Self {
        let mut folders = LayerFolders::default();
        for RespelledFolder { history, disk_name } in respelled {
            let key = folder_key(history);
            let name = last_name(history);
            let settled = if disk_name == name {
                Some(name)
            } else {
                before.get(&key)
            };
            if settled != Some(name) {
                folders.waiting.push(history.clone());
            }
            folders.settled.insert(key, settled.map(str::to_owned));
        }
        folders
            .waiting
            .sort_by_key(|folder| folder.split('/').count());
        folders
    }

    /// The folders to rename on disk now.
    pub(crate) fn due(&self, now: Instant) -> Option<Vec<String>> {
        (!self.waiting.is_empty() && self.retry_at.is_none_or(|due| now >= due))
            .then(|| self.waiting.clone())
    }

    /// Record what became of each folder [`Self::due`] gave. Returns whether
    /// any has a new name on disk.
    pub(crate) fn tried(&mut self, outcomes: Vec<(String, FolderRename)>, now: Instant) -> bool {
        let mut renamed = false;
        for (folder, outcome) in outcomes {
            match outcome {
                FolderRename::Refused => continue,
                FolderRename::Done => {
                    renamed = true;
                    let name = last_name(&folder).to_owned();
                    self.settled.insert(folder_key(&folder), Some(name));
                }
                FolderRename::Gone => {}
            }
            self.waiting.retain(|waiting| *waiting != folder);
        }
        self.retry_at = Some(now + RETRY_INTERVAL);
        renamed
    }

    /// This layer's files with each folder named as the disk had it when
    /// capture last settled there, without those below one whose name then is
    /// not known.
    pub(crate) fn settled_entries(&self, entries: Vec<StatHintEntry>) -> Vec<StatHintEntry> {
        if self.settled.is_empty() {
            return entries;
        }
        entries
            .into_iter()
            .filter_map(|entry| {
                let path = self.settled_path(&entry.path)?;
                Some(StatHintEntry { path, ..entry })
            })
            .collect()
    }

    fn settled_path(&self, path: &str) -> Option<String> {
        let mut settled = String::with_capacity(path.len());
        for folder in folders_above(path) {
            let name = match self.settled.get(&folder_key(folder)) {
                Some(name) => name.as_deref()?,
                None => last_name(folder),
            };
            settled.push_str(name);
            settled.push('/');
        }
        settled.push_str(last_name(path));
        Some(settled)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn respelled(folders: &[(&str, &str)]) -> Vec<RespelledFolder> {
        folders
            .iter()
            .map(|(history, disk_name)| RespelledFolder {
                history: (*history).to_owned(),
                disk_name: (*disk_name).to_owned(),
            })
            .collect()
    }

    #[test]
    fn the_disk_follows_a_name_that_changed_in_history_and_no_other() {
        let now = Instant::now();
        let found = respelled(&[
            // History renamed it: the disk still has the name it had.
            ("Pulled/Inner", "inner"),
            ("Pulled", "pulled"),
            // A person renamed it: the disk had History's name before.
            ("person", "Person"),
            // Capture never saw what the disk had.
            ("Unknown", "unknown"),
            // History has files under two names, and the disk has the first.
            ("mixed", "mixed"),
        ]);
        let before = DiskNames::of(["pulled/inner/a.md", "person/b.md", "mixed/c.md"]);
        let mut folders = LayerFolders::new(&found, &before);
        assert_eq!(
            folders.due(now),
            Some(
                ["Pulled", "Unknown", "Pulled/Inner"]
                    .map(str::to_owned)
                    .into()
            )
        );
        let settled = |folders: &LayerFolders, path: &str| folders.settled_path(path);
        assert_eq!(
            settled(&folders, "Pulled/Inner/a.md").as_deref(),
            Some("pulled/inner/a.md")
        );
        assert_eq!(
            settled(&folders, "person/b.md").as_deref(),
            Some("person/b.md")
        );
        assert_eq!(settled(&folders, "Unknown/d.md"), None);
        assert_eq!(
            settled(&folders, "Mixed/e.md").as_deref(),
            Some("mixed/e.md")
        );

        // The disk refuses one of them: it waits, and keeps the name it had.
        assert!(folders.tried(
            vec![
                ("Pulled".to_owned(), FolderRename::Refused),
                ("Unknown".to_owned(), FolderRename::Done),
                ("Pulled/Inner".to_owned(), FolderRename::Done)
            ],
            now
        ));
        assert_eq!(folders.due(now), None);
        assert_eq!(
            folders.due(now + RETRY_INTERVAL),
            Some(vec!["Pulled".to_owned()])
        );
        assert_eq!(
            settled(&folders, "Pulled/Inner/a.md").as_deref(),
            Some("pulled/Inner/a.md")
        );
        assert_eq!(
            settled(&folders, "Unknown/d.md").as_deref(),
            Some("Unknown/d.md")
        );
    }

    #[test]
    fn a_folder_seen_under_two_names_has_no_known_name() {
        let names = DiskNames::of(["docs/a.md", "Docs/b.md", "one/two/c.md", "one/d.md"]);
        assert_eq!(names.get("docs"), None);
        assert_eq!(names.get("one"), Some("one"));
        assert_eq!(names.get("one/two"), Some("two"));
    }
}
