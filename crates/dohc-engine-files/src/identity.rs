//! Which file on disk a path named when capture last read it.
//!
//! A rename keeps a file's identity, and a copy or a new file gets another.
//! Capture records the identity beside the size, mtime and hash it read, and
//! only beside a non-zero mtime, so the four always describe one observation.
//! An identity is a hint about which file this is. It never decides what a
//! file holds: the hash does that.

/// Access to a file's attributes only, which no other opener's sharing mode
/// can refuse and which leaves the content closed.
#[cfg(windows)]
const FILE_READ_ATTRIBUTES: u32 = 0x0080;

/// A file's identity on its volume, as the operating system reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FileIdentity {
    /// The volume serial number and the 128-bit file ID.
    Windows { volume: u64, file: [u8; 16] },
    /// The device, the inode and the birth time in nanoseconds since the
    /// epoch. The birth time tells a reused inode from the file it names now,
    /// except for two files born in one tick of the kernel's clock.
    Unix {
        device: u64,
        inode: u64,
        born_ns: i64,
    },
}

impl FileIdentity {
    /// The identity of an open file, or `None` when the system cannot give a
    /// whole one.
    pub fn of_file(file: &std::fs::File) -> Option<Self> {
        #[cfg(windows)]
        {
            let (volume, file) = dohc_windows_files::volume_and_file_id(file).ok()?;
            Self::windows(volume, file)
        }
        #[cfg(unix)]
        {
            Self::of_metadata(&file.metadata().ok()?)
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = file;
            None
        }
    }

    /// The identity of the folder at `path`, following a link to it, or
    /// `None` when it is not a folder or the system cannot give one.
    pub fn of_dir(path: &std::path::Path) -> Option<Self> {
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            // A folder opens only with backup semantics.
            const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
            let folder = std::fs::OpenOptions::new()
                .access_mode(FILE_READ_ATTRIBUTES)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                .open(path)
                .ok()?;
            if !folder.metadata().ok()?.is_dir() {
                return None;
            }
            Self::of_file(&folder)
        }
        #[cfg(unix)]
        {
            let metadata = std::fs::metadata(path).ok()?;
            if !metadata.is_dir() {
                return None;
            }
            Self::of_metadata(&metadata)
        }
        #[cfg(not(any(windows, unix)))]
        {
            let _ = path;
            None
        }
    }

    /// Whether a path that named `self` names something else, given the
    /// identity read there now. A Unix device doesn't count: a volume can get
    /// another number each time it mounts.
    pub fn replaced_by(self, now: Self) -> bool {
        match (self, now) {
            (
                Self::Unix {
                    inode: old,
                    born_ns: old_born,
                    ..
                },
                Self::Unix {
                    inode: new,
                    born_ns: new_born,
                    ..
                },
            ) => (old, old_born) != (new, new_born),
            _ => self != now,
        }
    }

    /// Whether this file is on `volume`, as [`Self::move_volume`] gives it.
    pub(crate) fn is_on(self, volume: Option<u64>) -> bool {
        Some(self.volume()) == volume
    }

    /// The folder `root` names, in the form [`Self::of_regular_file`] takes
    /// paths under it: on Windows through any links, as Windows names an
    /// open handle's path. `None` when it can't be opened.
    pub(crate) fn resolve_root(root: &std::path::Path) -> Option<std::path::PathBuf> {
        #[cfg(windows)]
        {
            dohc_windows_files::in_place::root(root).ok()
        }
        #[cfg(not(windows))]
        {
            Some(root.to_path_buf())
        }
    }

    /// The identity, size and mtime of the regular file at `path`, read
    /// together from its metadata. A link at `path` is not followed and the
    /// file's content is not opened. On Windows a file reached through a
    /// link on the way to `path` is refused too, and so is every `path` not
    /// under a [`Self::resolve_root`] form. `None` for anything but a
    /// regular file, or when the system cannot give an identity.
    pub(crate) fn of_regular_file(path: &std::path::Path) -> Option<(Self, u64, i64)> {
        #[cfg(windows)]
        let (identity, metadata) = {
            // Opens a symbolic link or junction as itself, which `is_file`
            // then refuses, and refuses a handle that is not at `path`. A
            // cloud file is a reparse point but no link, and opening it for
            // its attributes does not download it.
            let (file, _) = dohc_windows_files::in_place::open_entry(path).ok()?;
            let metadata = file.metadata().ok()?;
            if !metadata.is_file() {
                return None;
            }
            (Self::of_file(&file)?, metadata)
        };
        #[cfg(unix)]
        let (identity, metadata) = {
            let metadata = std::fs::symlink_metadata(path).ok()?;
            if !metadata.is_file() {
                return None;
            }
            (Self::of_metadata(&metadata)?, metadata)
        };
        #[cfg(not(any(windows, unix)))]
        {
            let _ = path;
            return None;
        }
        #[cfg(any(windows, unix))]
        Some((identity, metadata.len(), crate::hash::mtime_ms(&metadata)))
    }

    /// All zeros or all ones is no file ID.
    #[cfg(windows)]
    pub(crate) fn windows(volume: u64, file: [u8; 16]) -> Option<Self> {
        (file != [0; 16] && file != [u8::MAX; 16]).then_some(Self::Windows { volume, file })
    }

    /// The identity in a file's metadata, or `None` when it has no birth
    /// time, as on a Linux file system that keeps none.
    #[cfg(unix)]
    pub(crate) fn of_metadata(metadata: &std::fs::Metadata) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        let born = metadata.created().ok()?;
        let born_ns = match born.duration_since(std::time::UNIX_EPOCH) {
            Ok(after) => i64::try_from(after.as_nanos()).ok()?,
            Err(before) => i64::try_from(before.duration().as_nanos())
                .ok()?
                .checked_neg()?,
        };
        (born_ns != 0).then_some(FileIdentity::Unix {
            device: metadata.dev(),
            inode: metadata.ino(),
            born_ns,
        })
    }

    /// The volume or device the file is on.
    pub(crate) fn volume(&self) -> u64 {
        match self {
            FileIdentity::Windows { volume, .. } => *volume,
            FileIdentity::Unix { device, .. } => *device,
        }
    }

    /// The volume the folder `root` is on, when identities there tell a
    /// moved file from any other file: a local volume whose file system
    /// keeps a file's identity through a rename. `None` on FAT, exFAT,
    /// network shares and every file system not known to keep them.
    pub(crate) fn move_volume(root: &std::path::Path) -> Option<u64> {
        let volume = Self::of_dir(root)?.volume();
        keeps_identities(root).then_some(volume)
    }
}

/// How many names an open file has. `None` when the system cannot say.
pub(crate) fn link_count(file: &std::fs::File) -> Option<u64> {
    #[cfg(windows)]
    {
        winapi_util::file::information(file)
            .ok()
            .map(|info| info.number_of_links())
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        file.metadata().ok().map(|metadata| metadata.nlink())
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = file;
        None
    }
}

#[cfg(windows)]
fn keeps_identities(root: &std::path::Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    std::fs::OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(root)
        .and_then(|folder| dohc_windows_files::keeps_file_ids(&folder))
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn keeps_identities(root: &std::path::Path) -> bool {
    // ext4, btrfs, XFS and tmpfs, by their magic numbers.
    const KEEPS: [u32; 4] = [0xef53, 0x9123_683e, 0x5846_5342, 0x0102_1994];
    rustix::fs::statfs(root).is_ok_and(|stat| KEEPS.contains(&(stat.f_type as u32)))
}

#[cfg(target_os = "macos")]
fn keeps_identities(root: &std::path::Path) -> bool {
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

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn keeps_identities(_root: &std::path::Path) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_test_scratch::ScratchDir;

    fn identity(path: &std::path::Path) -> Option<FileIdentity> {
        FileIdentity::of_file(&std::fs::File::open(path).unwrap())
    }

    /// Wait until a file made in `folder` now is born after `born`, so a file
    /// made again at a freed inode has another birth time.
    fn wait_for_a_later_birth(folder: &std::path::Path, born: Option<std::time::SystemTime>) {
        let Some(born) = born else { return };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        // A fresh name each pass: Windows gives a file made where another was
        // just removed that file's creation time.
        for attempt in 0_u32.. {
            let probe = folder.join(format!("birth-probe-{attempt}"));
            std::fs::write(&probe, b"").unwrap();
            let later = std::fs::metadata(&probe)
                .and_then(|meta| meta.created())
                .is_ok_and(|probe_born| probe_born > born);
            std::fs::remove_file(&probe).unwrap();
            if later {
                return;
            }
            assert!(
                std::time::Instant::now() < deadline,
                "no file was born after the old one"
            );
        }
    }

    /// The system this test runs on gives every regular file an identity.
    /// Linux needs a file system with birth times, as the test hosts have.
    #[test]
    fn a_rename_keeps_the_identity_and_a_copy_or_a_new_file_gets_another() {
        let scratch = ScratchDir::new_named("file-identity").unwrap();
        let root = scratch.path();
        std::fs::create_dir(root.join("folder")).unwrap();
        let first = root.join("folder/note.md");
        std::fs::write(&first, b"note").unwrap();
        let before = identity(&first).expect("an identity");

        let renamed = root.join("folder/renamed.md");
        std::fs::rename(&first, &renamed).unwrap();
        assert_eq!(identity(&renamed), Some(before), "a renamed file");
        std::fs::rename(root.join("folder"), root.join("moved")).unwrap();
        let moved = root.join("moved/renamed.md");
        assert_eq!(identity(&moved), Some(before), "a file in a moved folder");

        let copy = root.join("copy.md");
        std::fs::copy(&moved, &copy).unwrap();
        assert_ne!(identity(&copy), Some(before), "a copy");

        let born = std::fs::metadata(&moved).and_then(|meta| meta.created());
        std::fs::remove_file(&moved).unwrap();
        // Linux may give the new file the freed inode. Before 6.13 its birth
        // time comes from a clock that ticks every few milliseconds.
        wait_for_a_later_birth(root, born.ok());
        std::fs::write(&moved, b"note").unwrap();
        assert_ne!(identity(&moved), Some(before), "a file made again");
    }

    /// Reading a file's metadata gives the identity a read of its content
    /// gives, with its size and mtime, and only for a regular file.
    #[test]
    fn a_metadata_read_names_a_regular_file_and_a_folder_read_names_the_folder() {
        let scratch = ScratchDir::new_named("file-identity-metadata").unwrap();
        let root = &FileIdentity::resolve_root(scratch.path()).expect("a root");
        std::fs::create_dir(root.join("folder")).unwrap();
        let note = root.join("folder").join("note.md");
        std::fs::write(&note, b"note").unwrap();

        let (read, size, mtime_ms) = FileIdentity::of_regular_file(&note).expect("a regular file");
        assert_eq!(Some(read), identity(&note));
        assert_eq!(size, 4);
        assert_eq!(
            mtime_ms,
            crate::hash::mtime_ms(&std::fs::metadata(&note).unwrap())
        );
        assert_eq!(FileIdentity::of_regular_file(&root.join("folder")), None);
        assert_eq!(
            FileIdentity::of_regular_file(&root.join("missing.md")),
            None
        );

        let folder = FileIdentity::of_dir(&root.join("folder")).expect("a folder");
        assert_eq!(FileIdentity::of_dir(&root.join("folder")), Some(folder));
        assert_ne!(FileIdentity::of_dir(root), Some(folder));
        assert_ne!(Some(folder), Some(read));
        assert_eq!(FileIdentity::of_dir(&note), None);

        // A link at the path is not followed.
        let link = root.join("link.md");
        #[cfg(unix)]
        let linked = std::os::unix::fs::symlink(&note, &link).is_ok();
        #[cfg(windows)]
        let linked = std::os::windows::fs::symlink_file(&note, &link).is_ok();
        if linked {
            assert_eq!(FileIdentity::of_regular_file(&link), None);
        } else {
            eprintln!("skipped the link: this account cannot create file symlinks");
        }

        // On Windows neither is a junction on the way to the file, nor a
        // path not in the form `resolve_root` gives.
        #[cfg(windows)]
        {
            let made = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(scratch.path().join("through"))
                .arg(scratch.path().join("folder"))
                .output()
                .unwrap();
            assert!(made.status.success(), "{made:?}");
            assert_eq!(
                FileIdentity::of_regular_file(&root.join("through").join("note.md")),
                None
            );
            let unresolved = scratch.path().join("folder").join("note.md");
            if unresolved != note {
                assert_eq!(FileIdentity::of_regular_file(&unresolved), None);
            }
        }
    }
}
