//! Which file on disk a path named when capture last read it.
//!
//! A rename keeps a file's identity, and a copy or a new file gets another.
//! Capture records the identity beside the size, mtime and hash it read, and
//! only beside a non-zero mtime, so the four always describe one observation.
//! An identity is a hint about which file this is. It never decides what a
//! file holds: the hash does that.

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
            // All zeros or all ones is no file ID.
            if file == [0; 16] || file == [u8::MAX; 16] {
                return None;
            }
            Some(FileIdentity::Windows { volume, file })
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
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_test_scratch::ScratchDir;

    fn identity(path: &std::path::Path) -> Option<FileIdentity> {
        FileIdentity::of_file(&std::fs::File::open(path).unwrap())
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

        std::fs::remove_file(&moved).unwrap();
        // Linux may give the new file the freed inode. Before 6.13 its birth
        // time comes from a clock that ticks every few milliseconds, so wait
        // out a tick for the birth time to differ.
        std::thread::sleep(std::time::Duration::from_millis(50));
        std::fs::write(&moved, b"note").unwrap();
        assert_ne!(identity(&moved), Some(before), "a file made again");
    }
}
