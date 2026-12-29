//! Which watcher events under an always-ignored folder need no scan.
//!
//! Git and package managers create, rename and remove files under `.git` and
//! `node_modules` all the time. No scan reads there, so those events are
//! dropped, with one exception. An ignored file can be a hard link to a
//! workspace file, and a write through it reports only the ignored name.
//! Each write is therefore held until its file is seen to have a single name.
//! A write whose file is gone or replaced before that asks for a full scan.
//! Git replaces the same few files again and again through lock files, so a
//! file is also looked at as soon as it is renamed into place.

use crate::floor;
use crate::watch::{WATCH_HARD_DEADLINE, WATCH_SETTLE};
use notify::EventKind;
use notify::event::{
    AccessKind, AccessMode, CreateKind, DataChange, ModifyKind, RemoveKind, RenameMode,
};
use std::collections::BTreeMap;
use std::ops::Bound;
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

/// Writes held at once. A package install writes a few thousand files a second
/// and each is held for up to a second.
const MAX_HELD_WRITES: usize = 8_192;
/// Longest one check may take. A slower disk gets the scan instead.
const CHECK_BUDGET: Duration = Duration::from_millis(500);

/// How long before a file goes it must have been seen with one name. An event
/// arrives a little late, so a shorter gap could have shown its replacement.
const SEEN_BEFORE: Duration = Duration::from_millis(50);

/// What an event under an ignored folder calls for.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Ignored {
    /// Nothing in the workspace changed.
    Dropped,
    /// The first held write: someone must call [`IgnoredWrites::take_due`].
    Held,
    /// This is not such an event, or a held write can no longer be checked.
    Uncertain,
}

struct Write {
    first: Instant,
    last: Instant,
    /// When the file was seen to have one name, after its last write.
    seen: Option<Instant>,
}

/// Writes under ignored folders whose files are not yet seen to have one name.
#[derive(Default)]
pub(crate) struct IgnoredWrites {
    held: BTreeMap<PathBuf, Write>,
    /// The old name in a rename whose new name comes in the next event.
    moving: Option<(PathBuf, Option<usize>)>,
}

impl IgnoredWrites {
    /// Classify `event`, whose paths `relative` gives below the watched root.
    pub(crate) fn note<'a>(
        &mut self,
        now: Instant,
        event: &'a notify::Event,
        relative: impl Fn(&'a Path) -> Option<&'a Path>,
    ) -> Ignored {
        let writes = matches!(
            event.kind,
            EventKind::Modify(
                ModifyKind::Any
                    | ModifyKind::Data(DataChange::Any | DataChange::Size | DataChange::Content)
                    | ModifyKind::Metadata(_)
            ) | EventKind::Access(AccessKind::Close(AccessMode::Write))
        );
        if event.need_rescan()
            || event.paths.is_empty()
            || !event
                .paths
                .iter()
                .all(|path| relative(path).is_some_and(|path| is_ignored(path, writes)))
        {
            return Ignored::Uncertain;
        }
        if writes {
            return self.hold(now, &event.paths);
        }
        let path = &event.paths[0];
        let both = event.kind == EventKind::Modify(ModifyKind::Name(RenameMode::Both));
        let certain = match event.kind {
            _ if event.paths.len() != if both { 2 } else { 1 } => false,
            EventKind::Create(CreateKind::Any | CreateKind::File | CreateKind::Folder) => {
                self.release(now, path)
            }
            EventKind::Remove(RemoveKind::Folder) => {
                // A folder has no other name, so only files below it matter.
                self.held.remove(path);
                self.release(now, path)
            }
            EventKind::Remove(RemoveKind::Any | RemoveKind::File) => self.release(now, path),
            EventKind::Modify(ModifyKind::Name(RenameMode::From)) => {
                self.moving =
                    (!self.under(path).is_empty()).then(|| (path.clone(), event.tracker()));
                true
            }
            EventKind::Modify(ModifyKind::Name(RenameMode::To)) => {
                self.finish_move(now, path, event.tracker())
            }
            // Linux repeats a finished rename with both names.
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)) => self.release(now, path),
            // macOS doesn't say which name is the new one.
            EventKind::Modify(ModifyKind::Name(RenameMode::Any)) => self.release(now, path),
            _ => false,
        };
        if certain {
            Ignored::Dropped
        } else {
            Ignored::Uncertain
        }
    }

    fn hold(&mut self, now: Instant, paths: &[PathBuf]) -> Ignored {
        let idle = self.held.is_empty();
        for path in paths {
            if let Some(write) = self.held.get_mut(path) {
                write.last = now;
                write.seen = None;
            } else if self.held.len() < MAX_HELD_WRITES {
                let write = Write {
                    first: now,
                    last: now,
                    seen: None,
                };
                self.held.insert(path.clone(), write);
            } else {
                return Ignored::Uncertain;
            }
        }
        if idle {
            Ignored::Held
        } else {
            Ignored::Dropped
        }
    }

    /// The held writes for `path` and anything below it.
    fn under(&self, path: &Path) -> Vec<PathBuf> {
        self.held
            .range::<Path, _>((Bound::Included(path), Bound::Unbounded))
            .map(|(held, _)| held)
            .take_while(|held| held.starts_with(path))
            .cloned()
            .collect()
    }

    /// Let go of writes whose files are gone from `path`. `false` when one was
    /// not seen to have a single name in time.
    fn release(&mut self, now: Instant, path: &Path) -> bool {
        self.under(path).iter().all(|path| {
            self.held.remove(path).is_none_or(|write| {
                write
                    .seen
                    .is_some_and(|seen| now.saturating_duration_since(seen) >= SEEN_BEFORE)
            })
        })
    }

    /// Follow held writes to the new name. `false` when `to` replaced a file
    /// whose own write was still in doubt.
    fn finish_move(&mut self, now: Instant, to: &Path, tracker: Option<usize>) -> bool {
        if !self.release(now, to) {
            return false;
        }
        // Without its new name, a moved write is missing at its check.
        let Some((from, _)) = self.moving.take_if(|(_, moving)| *moving == tracker) else {
            return true;
        };
        for path in self.under(&from) {
            let Some(mut write) = self.held.remove(&path) else {
                continue;
            };
            let below = path.strip_prefix(&from).unwrap_or(Path::new(""));
            let renamed = if below.as_os_str().is_empty() {
                // A look inside a moved folder could block its next rename.
                write.seen = has_one_name(to).then(Instant::now);
                to.to_path_buf()
            } else {
                to.join(below)
            };
            self.held.insert(renamed, write);
        }
        true
    }

    /// A full scan that has yet to start covers every write so far.
    pub(crate) fn clear(&mut self) {
        self.held.clear();
        self.moving = None;
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.held.is_empty()
    }

    /// Take the writes that have settled, or that never stopped.
    pub(crate) fn take_due(&mut self, now: Instant) -> Vec<PathBuf> {
        self.held
            .extract_if(.., |_, write| {
                now.saturating_duration_since(write.last) >= WATCH_SETTLE
                    || now.saturating_duration_since(write.first) >= WATCH_HARD_DEADLINE
            })
            .map(|(path, _)| path)
            .collect()
    }

    pub(crate) fn take_all(&mut self) -> Vec<PathBuf> {
        std::mem::take(&mut self.held).into_keys().collect()
    }
}

/// Whether every scan skips `relative`: it is below a folder the capture floor
/// ignores or, with `or_is`, may be that entry itself. `.dohc` keeps its own
/// rules, and a name that is not the plain spelling is never certain.
fn is_ignored(relative: &Path, or_is: bool) -> bool {
    let mut ignored = false;
    let mut below = false;
    for component in relative.components() {
        let Component::Normal(name) = component else {
            return false;
        };
        let Some(name) = name.to_str() else {
            return false;
        };
        if name.contains(['~', '\\']) {
            return false;
        }
        let normalized = floor::normalize_segment(name);
        if floor::reserved_key(name) == floor::ENGINE_STORAGE_SEGMENT
            || crate::reconcile::is_access_marker(name)
        {
            return false;
        }
        below = ignored;
        ignored |= normalized == name && floor::segment_is_ignored(&normalized);
    }
    below || (or_is && ignored)
}

/// Whether each path is a folder, or a file with no other name.
pub(crate) fn have_one_name(paths: &[PathBuf]) -> bool {
    let started = Instant::now();
    paths
        .iter()
        .all(|path| started.elapsed() < CHECK_BUDGET && has_one_name(path))
}

#[cfg(windows)]
fn has_one_name(path: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_READ_ATTRIBUTES: u32 = 0x80;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_ATTRIBUTE_DIRECTORY: u64 = 0x10;
    std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .and_then(|file| winapi_util::file::information(&file))
        .is_ok_and(|info| {
            info.file_attributes() & FILE_ATTRIBUTE_DIRECTORY != 0 || info.number_of_links() == 1
        })
}

#[cfg(unix)]
fn has_one_name(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;
    std::fs::symlink_metadata(path).is_ok_and(|found| found.is_dir() || found.nlink() == 1)
}

#[cfg(not(any(windows, unix)))]
fn has_one_name(_path: &Path) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_test_scratch::ScratchDir;

    const CREATE: EventKind = EventKind::Create(CreateKind::File);
    const WRITE: EventKind = EventKind::Modify(ModifyKind::Any);
    const REMOVE: EventKind = EventKind::Remove(RemoveKind::File);
    const FROM: EventKind = EventKind::Modify(ModifyKind::Name(RenameMode::From));
    const TO: EventKind = EventKind::Modify(ModifyKind::Name(RenameMode::To));

    /// Whether these events under `root`, once settled, need a scan.
    fn scans(root: &Path, events: &[(EventKind, &str)]) -> bool {
        let mut writes = IgnoredWrites::default();
        let now = Instant::now();
        events.iter().any(|(kind, path)| {
            let event = notify::Event::new(*kind).add_path(root.join(path));
            writes.note(now, &event, |path| path.strip_prefix(root).ok()) == Ignored::Uncertain
        }) || !have_one_name(&writes.take_due(now + WATCH_SETTLE))
    }

    #[test]
    fn only_events_certainly_below_an_ignored_folder_need_no_scan() {
        let root = ScratchDir::new_named("ignored-writes").unwrap();
        std::fs::create_dir_all(root.join(".git/refs")).unwrap();
        std::fs::create_dir_all(root.join("app/node_modules/pkg")).unwrap();
        std::fs::write(root.join(".git/index"), "index").unwrap();

        for events in [
            // Git saves its index through a lock file.
            &[
                (CREATE, ".git/index.lock"),
                (WRITE, ".git"),
                (WRITE, ".git/index.lock"),
                (FROM, ".git/index.lock"),
                (TO, ".git/index"),
            ][..],
            &[
                (CREATE, "app/node_modules/pkg/a.js"),
                (REMOVE, "app/node_modules/pkg/a.js"),
            ],
        ] {
            assert!(!scans(root.path(), events), "{events:?}");
        }

        for path in [
            // The ignored folder itself, and names that only resemble one.
            ".git",
            "node_modules",
            "notes/a.md",
            ".gitignore",
            "GIT~1/index",
            "notes/LONGNA~1/node_modules/a.js",
            ".GIT/index",
            // dohc's own files and access markers.
            ".dohc/files.toml",
            ".dohc/engine/secret.key",
            "node_modules/pkg/.dohc-access",
        ] {
            for kind in [CREATE, REMOVE, FROM, TO] {
                assert!(scans(root.path(), &[(kind, path)]), "{kind:?} {path}");
            }
        }

        // A rename across the boundary, reported in one event.
        let both = notify::Event::new(EventKind::Modify(ModifyKind::Name(RenameMode::Both)))
            .add_path(root.join(".git/a.md"))
            .add_path(root.join("a.md"));
        assert_eq!(
            IgnoredWrites::default().note(Instant::now(), &both, |path| {
                path.strip_prefix(root.path()).ok()
            }),
            Ignored::Uncertain
        );
    }

    #[test]
    fn a_write_that_may_have_reached_a_workspace_file_needs_a_scan() {
        let root = ScratchDir::new_named("ignored-links").unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        std::fs::write(root.join("node_modules/plain.js"), "plain").unwrap();
        std::fs::write(root.join("note.md"), "note").unwrap();
        std::fs::hard_link(root.join("note.md"), root.join("node_modules/link.md")).unwrap();

        for events in [
            // Still linked, also under a new name.
            &[(WRITE, "node_modules/link.md")][..],
            &[
                (WRITE, "node_modules/old.md"),
                (FROM, "node_modules/old.md"),
                (TO, "node_modules/link.md"),
            ],
            // Gone, or another file took the name, before the check.
            &[(WRITE, "node_modules/gone.md")],
            &[
                (WRITE, "node_modules/plain.js"),
                (REMOVE, "node_modules/plain.js"),
                (CREATE, "node_modules/plain.js"),
            ],
            &[
                (WRITE, "node_modules/plain.js"),
                (FROM, "node_modules/other.js"),
                (TO, "node_modules/plain.js"),
            ],
        ] {
            assert!(scans(root.path(), events), "{events:?}");
        }
    }

    #[test]
    fn a_file_replaced_again_needs_a_scan_only_if_it_was_not_seen_in_time() {
        let root = ScratchDir::new_named("ignored-replaced").unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/index"), "index").unwrap();
        std::fs::write(root.join("note.md"), "note").unwrap();
        std::fs::hard_link(root.join("note.md"), root.join(".git/link")).unwrap();

        for (name, wait, certain) in [
            (".git/index", SEEN_BEFORE * 2, true),
            (".git/index", Duration::ZERO, false),
            (".git/link", SEEN_BEFORE * 2, false),
        ] {
            let mut writes = IgnoredWrites::default();
            let mut noted = Ignored::Dropped;
            let mut now = Instant::now();
            for _ in 0..2 {
                for (kind, path) in [
                    (CREATE, ".git/index.lock"),
                    (WRITE, ".git/index.lock"),
                    (REMOVE, name),
                    (FROM, ".git/index.lock"),
                    (TO, name),
                ] {
                    let event = notify::Event::new(kind).add_path(root.join(path));
                    let next = writes.note(now, &event, |path| path.strip_prefix(&root).ok());
                    if next == Ignored::Uncertain {
                        noted = next;
                    }
                }
                now = Instant::now() + wait;
            }
            assert_eq!(noted == Ignored::Dropped, certain, "{name} after {wait:?}");
        }
    }
}
