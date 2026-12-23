//! Whether the files a version change plans to replace, delete or create can
//! change, asked before the version does. Each write still checks for itself,
//! because a file can be locked or saved after this look.

use crate::MaterializeError;
use crate::materialize::{
    MAX_REPLACE_ATTEMPTS, ProjectionProbe, ProjectionTargetKind, ReplaceBackoff, capture_cap,
    existing_ancestor_is_contained, is_transient_lock, projection_has_file_ancestor,
    resolve_target,
};
use dohc_engine_storage::MaterializationOperation;
use std::io::ErrorKind;
use std::path::Path;

/// A file a version change plans to touch.
#[derive(Debug, Clone, Copy)]
pub struct PlannedChange<'a> {
    pub path: &'a str,
    pub operation: MaterializationOperation,
    /// Whether the change replaces or deletes a file, rather than creating one.
    pub exists: bool,
}

/// Why a planned file cannot change now.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeBlock {
    /// Another program has it open.
    Open,
    /// The file or its folder is read-only, or dohc lacks permission.
    Denied,
}

/// What stands where History would have to keep a file but cannot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unsaveable {
    TooLarge {
        bytes: u64,
        limit: u64,
    },
    /// A link, a folder, or a protected file that is not text.
    NotAFile,
}

impl ProjectionProbe {
    /// The planned changes that cannot be made, by index. Blocked files are
    /// tried again together, for as long as one write retries, so a scanner
    /// that holds a file for a moment stops nothing.
    pub fn blocked_changes(
        &self,
        planned: &[PlannedChange<'_>],
        backoff: &dyn ReplaceBackoff,
    ) -> Vec<(usize, ChangeBlock)> {
        let mut blocked: Vec<(usize, std::io::Error)> = planned
            .iter()
            .enumerate()
            .filter_map(|(index, change)| self.try_change(change).err().map(|err| (index, err)))
            .collect();
        for attempt in 1..MAX_REPLACE_ATTEMPTS {
            if !blocked.iter().any(|(_, err)| is_transient_lock(err)) {
                break;
            }
            backoff.wait_before_retry(attempt);
            blocked.retain_mut(|(index, last)| match self.try_change(&planned[*index]) {
                Ok(()) => false,
                Err(err) => {
                    *last = err;
                    true
                }
            });
        }
        blocked
            .into_iter()
            .map(|(index, err)| {
                // ERROR_SHARING_VIOLATION and ERROR_LOCK_VIOLATION. The same
                // numbers mean something else on Unix.
                let open = cfg!(windows) && matches!(err.raw_os_error(), Some(32 | 33));
                (
                    index,
                    if open {
                        ChangeBlock::Open
                    } else {
                        ChangeBlock::Denied
                    },
                )
            })
            .collect()
    }

    /// What keeps the content at `rel` out of History. `None` when nothing
    /// there does, or when this system cannot hold a file at that path.
    pub fn unsaveable(&self, rel: &str, kind: ProjectionTargetKind) -> Option<Unsaveable> {
        let target = match resolve_target(&self.root, rel) {
            Ok(target) => target,
            Err(MaterializeError::SymlinkTarget) => return Some(Unsaveable::NotAFile),
            Err(_) => return None,
        };
        match projection_has_file_ancestor(&self.root, &target) {
            Ok(false) => {}
            Ok(true) => return None,
            Err(MaterializeError::SymlinkTarget) => return Some(Unsaveable::NotAFile),
            Err(_) => return None,
        }
        let metadata = std::fs::symlink_metadata(&target).ok()?;
        if !metadata.file_type().is_file() || !existing_ancestor_is_contained(&self.root, &target) {
            return Some(Unsaveable::NotAFile);
        }
        let limit = capture_cap(rel, kind);
        if metadata.len() > limit {
            return Some(Unsaveable::TooLarge {
                bytes: metadata.len(),
                limit,
            });
        }
        (kind == ProjectionTargetKind::Secret).then_some(Unsaveable::NotAFile)
    }

    fn try_change(&self, change: &PlannedChange<'_>) -> std::io::Result<()> {
        // The write reports a path it cannot resolve.
        let Ok(target) = resolve_target(&self.root, change.path) else {
            return Ok(());
        };
        if !change.exists {
            return try_create(&target);
        }
        match try_replace(&target, change.operation) {
            // It is gone, so nothing keeps the change out.
            Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
            result => result,
        }
    }
}

/// Open the file the way a replace needs it and close it at once. Not sharing
/// writes also finds a program that could still save into it.
#[cfg(windows)]
fn try_replace(target: &Path, operation: MaterializationOperation) -> std::io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt as _;
    const GENERIC_READ: u32 = 0x8000_0000;
    const DELETE: u32 = 0x0001_0000;
    const SHARE_READ_DELETE: u32 = 0x1 | 0x4;
    let file = std::fs::OpenOptions::new()
        .access_mode(GENERIC_READ | DELETE)
        .share_mode(SHARE_READ_DELETE)
        .open(target)?;
    // A write refuses a read-only file. A delete does not.
    if operation == MaterializationOperation::Write {
        if file.metadata()?.permissions().readonly() {
            return Err(ErrorKind::PermissionDenied.into());
        }
        // It puts a new file in place of the old one.
        try_create(target)?;
    }
    Ok(())
}

/// A file must open to be read, and its folder must let it move out.
#[cfg(unix)]
fn try_replace(target: &Path, _operation: MaterializationOperation) -> std::io::Result<()> {
    std::fs::File::open(target)?;
    // Finder's Locked keeps even a file in a writable folder where it is.
    #[cfg(target_os = "macos")]
    if crate::error::locked(target) {
        return Err(ErrorKind::PermissionDenied.into());
    }
    try_create(target)
}

/// Ask the nearest existing folder above `target` to take a new entry.
fn try_create(target: &Path) -> std::io::Result<()> {
    let parent = target.parent();
    let Some(folder) = target.ancestors().skip(1).find(|folder| folder.is_dir()) else {
        return Ok(());
    };
    folder_takes(folder, parent == Some(folder))
}

#[cfg(windows)]
fn folder_takes(folder: &Path, file: bool) -> std::io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt as _;
    const FILE_ADD_FILE: u32 = 0x2;
    const FILE_ADD_SUBDIRECTORY: u32 = 0x4;
    const SHARE_ALL: u32 = 0x1 | 0x2 | 0x4;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    std::fs::OpenOptions::new()
        .access_mode(if file {
            FILE_ADD_FILE
        } else {
            FILE_ADD_SUBDIRECTORY
        })
        .share_mode(SHARE_ALL)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .open(folder)
        .map(drop)
}

#[cfg(unix)]
fn folder_takes(folder: &Path, _file: bool) -> std::io::Result<()> {
    use rustix::fs::Access;
    rustix::fs::access(folder, Access::WRITE_OK | Access::EXEC_OK).map_err(std::io::Error::from)
}
