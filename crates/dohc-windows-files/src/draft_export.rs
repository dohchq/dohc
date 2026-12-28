//! Save a verified copy of a private draft to a place its owner chose.

use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::hash::{BuildHasher, RandomState};
use std::io::{self, ErrorKind, Read, Seek, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::MetadataExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Component, Path, PathBuf, Prefix};

use windows_sys::Win32::Foundation::ERROR_FILE_NOT_FOUND;
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_DISPOSITION_FLAG_DO_NOT_DELETE,
    FILE_DISPOSITION_FLAG_ON_CLOSE, FILE_DISPOSITION_INFO_EX, FILE_FLAG_DELETE_ON_CLOSE,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_READ_ATTRIBUTES,
    FileDispositionInfoEx, GetDriveTypeW, SetFileInformationByHandle,
};
use zeroize::Zeroizing;

use crate::dacl::{Dacl, create_new};
use crate::in_place::{final_path, in_place};
use crate::private_dir::{HOLD, PrivateDescriptor, Security, System, keeps_dacl, open, wide};
use crate::staged::{check_private, rename_no_replace};

/// `DRIVE_REMOVABLE` and `DRIVE_FIXED` in `<winbase.h>`.
const LOCAL_DRIVES: [u32; 2] = [2, 3];

/// The folder that marks a dohc workspace.
const MARKER: &str = ".dohc";

const CHUNK: usize = 64 * 1024;

/// A verified private copy of a draft, waiting beside its destination under
/// a temporary name. Nothing is at the destination until [`Self::commit`].
///
/// No one else can open the copy while this is alive, and no folder above it
/// can be renamed or removed. Windows deletes the copy when its handle closes
/// without a finished commit, whether this is dropped or the process ends.
#[derive(Debug)]
pub struct DraftExport {
    // Dropped first, so the copy is gone before its folders are let go.
    copy: File,
    destination: Destination,
}

impl DraftExport {
    /// Copy `source` to a new private file in `destination`'s folder, flush
    /// it, and compare it with `source` byte for byte.
    ///
    /// The caller keeps `source` open so that no one can change it, as
    /// [`crate::PullFile`] does. Its position moves. `destination` is a full
    /// path on a local NTFS drive that names each folder as it is stored,
    /// but for case. A link or other reparse point on the way, a short name,
    /// a substituted drive, a network path, a stream, or a name Windows
    /// would change or take for a device is refused, as is a folder in a dohc
    /// workspace, or one where that can't be told. A destination that exists
    /// is [`ErrorKind::AlreadyExists`].
    pub fn prepare(source: &File, destination: &Path) -> io::Result<Self> {
        let destination = Destination::hold(destination)?;
        destination.check_outside_workspaces()?;
        if !is_absent(&destination.path)? {
            return Err(ErrorKind::AlreadyExists.into());
        }
        let copy = destination.create_private()?;
        // From here on, a failure closes `copy`, which deletes it.
        copy_and_compare(source, &copy)?;
        Ok(Self { copy, destination })
    }

    /// Give the copy its name, without replacing anything there. It keeps
    /// its private DACL.
    ///
    /// The folders are checked again for a dohc workspace just before and
    /// just after. A caller that must exclude a workspace made meanwhile
    /// holds its own lock around this call. Windows deletes the copy on any
    /// error, even one after the rename, since it is told to keep the file
    /// only as the last step.
    pub fn commit(self) -> io::Result<()> {
        let Self { copy, destination } = &self;
        destination.check_outside_workspaces()?;
        check_private(copy)?;
        rename_no_replace(copy, &destination.path)?;
        if final_path(copy)? != destination.path {
            return Err(io::Error::other("the saved copy is not at its destination"));
        }
        check_private(copy)?;
        destination.check_outside_workspaces()?;
        copy.sync_all()?;
        keep_on_close(copy)
    }
}

/// A new file's path, with every folder above it held where it is.
#[derive(Debug)]
struct Destination {
    /// The path as Windows stores it, in verbatim form.
    path: PathBuf,
    /// The path of each folder above, from the drive down, and its handle.
    folders: Vec<(PathBuf, File)>,
}

impl Destination {
    fn hold(path: &Path) -> io::Result<Self> {
        let (drive, mut names) = parts(path)?;
        let leaf = names
            .pop()
            .ok_or_else(|| invalid("the destination names no file"))?;
        if leaf.eq_ignore_ascii_case(MARKER) {
            return Err(invalid("the destination would mark a dohc workspace"));
        }
        let mut at = PathBuf::from(format!(r"\\?\{drive}:\"));
        // Asked first, so that a mapped drive's server is never contacted.
        if !LOCAL_DRIVES.contains(&drive_type(drive)?) {
            return Err(unsupported("the destination is not on a local drive"));
        }
        let mut folders = vec![(at.clone(), hold_folder(&at, &at)?)];
        for name in names {
            let asked = at.join(name);
            let folder = hold_folder(&asked, &at)?;
            at = final_path(&folder)?;
            folders.push((at.clone(), folder));
        }
        let (_, folder) = folders
            .last()
            .ok_or_else(|| invalid("the destination has no folder"))?;
        if crate::file_id::local_filesystem(folder)? != "NTFS" || !keeps_dacl(folder)? {
            return Err(unsupported("the destination is not on a local NTFS volume"));
        }
        Ok(Self {
            path: at.join(leaf),
            folders,
        })
    }

    /// Refuse a destination with a `.dohc` in any folder above it, of any
    /// kind, or where Windows can't say there is none.
    fn check_outside_workspaces(&self) -> io::Result<()> {
        for (folder, _) in &self.folders {
            if !is_absent(&folder.join(MARKER))? {
                return Err(io::Error::new(
                    ErrorKind::PermissionDenied,
                    "the destination is in a dohc workspace",
                ));
            }
        }
        Ok(())
    }

    /// Create the copy beside the destination, private from the moment it
    /// exists, shared with no one, and deleted when its handle closes.
    fn create_private(&self) -> io::Result<File> {
        let (folder, _) = self
            .folders
            .last()
            .ok_or_else(|| invalid("the destination has no folder"))?;
        create_private_temp(folder, "export")
    }
}

// Staging records and exports use the same private, exclusive file. A crash
// closes the handle and removes the temp unless publication finished.
fn create_private_temp(folder: &Path, purpose: &str) -> io::Result<File> {
    let dacl = Dacl::private_file_in(folder)?
        .ok_or_else(|| unsupported("the destination keeps no permissions"))?;
    for _ in 0..16 {
        // The name need not be secret. A name taken costs a retry.
        let nonce = RandomState::new().hash_one(std::process::id());
        let path = folder.join(format!(".dohc-{purpose}-{nonce:016x}.tmp"));
        let access = FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE;
        let copy = match create_new(&path, Some(&dacl), access, 0, FILE_FLAG_DELETE_ON_CLOSE) {
            Err(err) if err.kind() == ErrorKind::AlreadyExists => continue,
            copy => in_place(copy?, &path)?.0,
        };
        check_private(&copy)?;
        let owner = Security::read(&copy, &System::REAL)?.owner()?;
        if !PrivateDescriptor::get()?.sids().contains(&owner.as_str()) {
            return Err(ErrorKind::PermissionDenied.into());
        }
        return Ok(copy);
    }
    Err(io::Error::other("no temporary name was free"))
}

/// Publish a complete private recovery record in a held staging directory.
/// A failed write never reserves the final name and no retry can replace it.
pub fn write_private_record(path: &Path, bytes: &[u8]) -> io::Result<()> {
    publish_record(path, |mut file| file.write_all(bytes))
}

fn publish_record(path: &Path, write: impl FnOnce(&File) -> io::Result<()>) -> io::Result<()> {
    let folder = path
        .parent()
        .ok_or_else(|| invalid("missing record directory"))?;
    let file = create_private_temp(folder, "record")?;
    write(&file)?;
    file.sync_all()?;
    rename_no_replace(&file, path)?;
    file.sync_all()?;
    keep_on_close(&file)
}

/// The drive letter `path` starts with, and the names after it.
fn parts(path: &Path) -> io::Result<(char, Vec<&OsStr>)> {
    let mut components = path.components();
    let drive = match components.next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
                char::from(letter).to_ascii_uppercase()
            }
            _ => return Err(unsupported("the destination is not on a local drive")),
        },
        _ => return Err(invalid("the destination is not a full path")),
    };
    if components.next() != Some(Component::RootDir) {
        return Err(invalid("the destination is not a full path"));
    }
    let separators = ['\\', '/'].map(|separator| separator as u16);
    if path
        .as_os_str()
        .encode_wide()
        .last()
        .is_some_and(|unit| separators.contains(&unit))
    {
        return Err(invalid("the destination names a folder"));
    }
    let names = components
        .map(|part| match part {
            Component::Normal(name) if is_plain_name(name) => Ok(name),
            _ => Err(invalid("the destination has a name Windows can't keep")),
        })
        .collect::<io::Result<_>>()?;
    Ok((drive, names))
}

/// Whether Windows keeps `name` as it is in a path without the verbatim
/// prefix: no stream, wildcard or control character, no dot or space at the
/// end, and no device name.
fn is_plain_name(name: &OsStr) -> bool {
    let lossy = name.to_string_lossy();
    if lossy.ends_with(['.', ' ']) || lossy.chars().any(|c| c < ' ' || r#"<>:"/\|?*"#.contains(c)) {
        return false;
    }
    let stem = lossy.split('.').next().unwrap_or_default();
    let stem = stem.trim_end_matches(' ').to_uppercase();
    let numbered = ["COM", "LPT"].iter().any(|device| {
        stem.strip_prefix(device).is_some_and(|number| {
            let mut number = number.chars();
            number
                .next()
                .is_some_and(|digit| "0123456789¹²³".contains(digit))
                && number.next().is_none()
        })
    });
    !numbered && !["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&stem.as_str())
}

fn drive_type(drive: char) -> io::Result<u32> {
    let root = wide(Path::new(&format!(r"{drive}:\")))?;
    // SAFETY: The path ends with one null and outlives this synchronous call.
    #[allow(unsafe_code)]
    Ok(unsafe { GetDriveTypeW(root.as_ptr()) })
}

/// Open the folder at `path`, whose parent is `above`, or which is `above`
/// for a drive, and hold it where it is. Refuse any reparse point, and any
/// name but the one Windows stores, except for case.
fn hold_folder(path: &Path, above: &Path) -> io::Result<File> {
    let folder = open(path, HOLD, FILE_FLAG_OPEN_REPARSE_POINT)?;
    let metadata = folder.metadata()?;
    if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(invalid("a folder on the way is a link"));
    }
    if !metadata.is_dir() {
        return Err(ErrorKind::NotADirectory.into());
    }
    let found = final_path(&folder)?;
    let same = if path == above {
        found == path
    } else {
        found.parent() == Some(above)
            && found
                .file_name()
                .zip(path.file_name())
                .is_some_and(|(found, asked)| same_name(found, asked))
    };
    if same {
        Ok(folder)
    } else {
        Err(invalid("a folder on the way has another name"))
    }
}

/// Whether two names differ in case alone. Both name the one open folder, so
/// this only tells its stored name from an alias such as a short name.
fn same_name(found: &OsStr, asked: &OsStr) -> bool {
    let lower = |name: &OsStr| {
        name.to_str()
            .map(|name| OsString::from(name.to_lowercase()))
    };
    found == asked || lower(found).is_some_and(|found| Some(found) == lower(asked))
}

/// Whether nothing is at `path`, whose folder is held. Only Windows saying
/// so counts: any other failure to look is an error.
fn is_absent(path: &Path) -> io::Result<bool> {
    // A link counts as something, wherever it leads.
    match open(path, FILE_READ_ATTRIBUTES, FILE_FLAG_OPEN_REPARSE_POINT) {
        Ok(_) => Ok(false),
        Err(err) if err.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) => Ok(true),
        Err(err) => Err(err),
    }
}

/// Copy all of `source` into the empty `copy`, flush it, and read both again
/// to compare them.
fn copy_and_compare(mut source: &File, mut copy: &File) -> io::Result<()> {
    if !source.metadata()?.is_file() {
        return Err(invalid("the draft is not a file"));
    }
    source.rewind()?;
    let mut buffer = Zeroizing::new(vec![0; CHUNK]);
    loop {
        let read = source.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        copy.write_all(&buffer[..read])?;
    }
    copy.sync_all()?;
    source.rewind()?;
    copy.rewind()?;
    if same_bytes(source, copy)? {
        Ok(())
    } else {
        Err(io::Error::new(
            ErrorKind::InvalidData,
            "the copy differs from the draft",
        ))
    }
}

/// Whether both readers give the same bytes, to the end of each.
fn same_bytes(mut left: impl Read, mut right: impl Read) -> io::Result<bool> {
    let mut left_bytes = Zeroizing::new(Vec::with_capacity(CHUNK));
    let mut right_bytes = Zeroizing::new(Vec::with_capacity(CHUNK));
    loop {
        left_bytes.clear();
        right_bytes.clear();
        left.by_ref()
            .take(CHUNK as u64)
            .read_to_end(&mut left_bytes)?;
        right
            .by_ref()
            .take(CHUNK as u64)
            .read_to_end(&mut right_bytes)?;
        if left_bytes != right_bytes {
            return Ok(false);
        }
        if left_bytes.is_empty() {
            return Ok(true);
        }
    }
}

/// Take back `FILE_FLAG_DELETE_ON_CLOSE` from the handle opened with it.
fn keep_on_close(file: &File) -> io::Result<()> {
    let disposition = FILE_DISPOSITION_INFO_EX {
        Flags: FILE_DISPOSITION_FLAG_DO_NOT_DELETE | FILE_DISPOSITION_FLAG_ON_CLOSE,
    };
    // SAFETY: Both the open file and the disposition outlive this synchronous
    // call, which retains neither.
    #[allow(unsafe_code)]
    let kept = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfoEx,
            std::ptr::from_ref(&disposition).cast(),
            size_of::<FILE_DISPOSITION_INFO_EX>() as u32,
        )
    };
    if kept == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(ErrorKind::InvalidInput, message)
}

fn unsupported(message: &str) -> io::Error {
    io::Error::new(ErrorKind::Unsupported, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::PullFile;
    use crate::private_dir::tests::{icacls, junction};
    use dohc_test_scratch::ScratchDir;
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    const SHARE_ALL: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

    /// A held draft, and an empty folder that gives Users read access to the
    /// files made in it.
    struct Setup {
        draft: PullFile,
        folder: PathBuf,
        _scratch: ScratchDir,
    }

    fn setup(bytes: &[u8]) -> Setup {
        let scratch = ScratchDir::new_named("draft-export").unwrap();
        let root = crate::in_place::root(scratch.path()).unwrap();
        let draft = root.join("draft");
        std::fs::write(&draft, bytes).unwrap();
        let folder = root.join("above").join("chosen");
        std::fs::create_dir_all(&folder).unwrap();
        icacls(&folder, &["/grant", "*S-1-5-32-545:(OI)(CI)R"]);
        Setup {
            draft: PullFile::open(&draft).unwrap(),
            folder,
            _scratch: scratch,
        }
    }

    impl Setup {
        fn prepare(&self, destination: &Path) -> io::Result<DraftExport> {
            DraftExport::prepare(self.draft.file(), destination)
        }

        fn refusal(&self, destination: &Path) -> ErrorKind {
            let kind = self.prepare(destination).unwrap_err().kind();
            assert_eq!(names(&self.folder), [""; 0], "{destination:?}");
            kind
        }
    }

    fn names(folder: &Path) -> Vec<String> {
        let mut names: Vec<_> = std::fs::read_dir(folder)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        names
    }

    /// `path` as a file picker gives it.
    fn picked(path: &Path) -> PathBuf {
        PathBuf::from(path.to_str().unwrap().strip_prefix(r"\\?\").unwrap())
    }

    #[test]
    fn private_record_is_never_published_partly_or_over_a_previous_record() {
        let setup = setup(b"draft");
        let path = setup.folder.join("phase");
        let result = publish_record(&path, |mut file| {
            file.write_all(b"partial")?;
            assert!(!path.try_exists()?);
            Err(io::ErrorKind::StorageFull.into())
        });
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::StorageFull);
        assert!(names(&setup.folder).is_empty());
        write_private_record(&path, b"complete").unwrap();
        assert!(write_private_record(&path, b"other").is_err());
        assert_eq!(std::fs::read(path).unwrap(), b"complete");
        assert_eq!(names(&setup.folder), ["phase"]);
    }

    #[test]
    fn a_draft_is_saved_whole_and_private() {
        for length in [0, 5, CHUNK, 3 * CHUNK + 7] {
            let bytes: Vec<u8> = (0..length).map(|at| (at % 251) as u8).collect();
            let setup = setup(&bytes);
            // The copy starts at the beginning wherever the caller's read ended.
            setup.draft.file().seek(io::SeekFrom::End(0)).unwrap();
            let saved = setup.folder.join("notes.md");
            let export = setup.prepare(&picked(&saved)).unwrap();
            assert!(!saved.try_exists().unwrap());
            export.commit().unwrap();
            assert_eq!(names(&setup.folder), ["notes.md"]);
            assert_eq!(std::fs::read(&saved).unwrap(), bytes);
            let saved = PullFile::open(&saved).unwrap();
            saved.check_private().unwrap();
            assert_ne!(saved.identity(), setup.draft.identity());
        }
    }

    #[test]
    fn a_prepared_copy_is_closed_to_others_and_pins_its_folders() {
        let setup = setup(b"draft");
        let export = setup.prepare(&setup.folder.join("notes.md")).unwrap();
        let [name] = &names(&setup.folder)[..] else {
            panic!("one temporary file");
        };
        assert!(name.starts_with(".dohc-export-"), "{name}");
        let temporary = setup.folder.join(name);
        check_private(&export.copy).unwrap();
        for options in [File::options().read(true), File::options().write(true)] {
            assert!(options.share_mode(SHARE_ALL).open(&temporary).is_err());
        }
        assert!(std::fs::remove_file(&temporary).is_err());
        assert!(std::fs::rename(&temporary, setup.folder.join("taken")).is_err());
        let above = setup.folder.parent().unwrap();
        for folder in [&setup.folder, above] {
            assert!(std::fs::rename(folder, folder.with_file_name("away")).is_err());
        }
        drop(export);
        assert_eq!(names(&setup.folder), [""; 0]);
        std::fs::rename(above, above.with_file_name("away")).unwrap();
    }

    #[test]
    fn a_taken_destination_is_never_replaced() {
        let setup = setup(b"draft");
        let saved = setup.folder.join("notes.md");
        std::fs::write(&saved, b"other").unwrap();
        for taken in [saved.clone(), setup.folder.join("NOTES.md")] {
            let refused = setup.prepare(&taken).unwrap_err();
            assert_eq!(refused.kind(), ErrorKind::AlreadyExists);
        }
        std::fs::remove_file(&saved).unwrap();

        // Taken while the copy waits.
        let export = setup.prepare(&saved).unwrap();
        std::fs::write(&saved, b"other").unwrap();
        let refused = export.commit().unwrap_err();
        assert_eq!(refused.kind(), ErrorKind::AlreadyExists);
        assert_eq!(names(&setup.folder), ["notes.md"]);
        assert_eq!(std::fs::read(&saved).unwrap(), b"other");
    }

    #[test]
    fn one_of_many_competing_exports_wins() {
        let setups: Vec<_> = (0..8u8).map(|at| setup(&[at; 100])).collect();
        let saved = setups[0].folder.join("notes.md");
        let exports: Vec<_> = setups
            .iter()
            .map(|setup| setup.prepare(&saved).unwrap())
            .collect();
        let start = std::sync::Barrier::new(exports.len());
        let results: Vec<_> = std::thread::scope(|scope| {
            let threads: Vec<_> = exports
                .into_iter()
                .map(|export| {
                    let start = &start;
                    scope.spawn(move || {
                        start.wait();
                        export.commit()
                    })
                })
                .collect();
            threads
                .into_iter()
                .map(|thread| thread.join().unwrap())
                .collect()
        });
        let won: Vec<_> = (0..results.len())
            .filter(|&at| results[at].is_ok())
            .collect();
        assert_eq!(won.len(), 1, "{results:?}");
        for lost in results.iter().filter_map(|result| result.as_ref().err()) {
            assert_eq!(lost.kind(), ErrorKind::AlreadyExists, "{lost}");
        }
        assert_eq!(std::fs::read(&saved).unwrap(), [won[0] as u8; 100]);
        assert_eq!(names(&setups[0].folder), ["notes.md"]);
    }

    #[test]
    fn a_workspace_marker_above_refuses_the_export() {
        let setup = setup(b"draft");
        let saved = setup.folder.join("notes.md");
        let above = setup.folder.parent().unwrap().join(MARKER);
        std::fs::create_dir(&above).unwrap();
        assert_eq!(setup.refusal(&saved), ErrorKind::PermissionDenied);
        std::fs::remove_dir(&above).unwrap();
        // A file or a link that leads nowhere marks a workspace too.
        std::fs::write(&above, b"").unwrap();
        assert_eq!(setup.refusal(&saved), ErrorKind::PermissionDenied);
        std::fs::remove_file(&above).unwrap();
        junction(&above, &setup.folder.join("missing"));
        assert_eq!(setup.refusal(&saved), ErrorKind::PermissionDenied);
        std::fs::remove_dir(&above).unwrap();

        // Marked while the copy waits.
        let export = setup.prepare(&saved).unwrap();
        std::fs::create_dir(&above).unwrap();
        let refused = export.commit().unwrap_err();
        assert_eq!(refused.kind(), ErrorKind::PermissionDenied);
        assert_eq!(names(&setup.folder), [""; 0]);

        assert_eq!(
            setup.refusal(&setup.folder.join(".DOHC")),
            ErrorKind::InvalidInput
        );
    }

    /// Windows refuses to open a file that waits to be deleted, so it can't
    /// say whether the marker is there.
    #[test]
    fn a_marker_that_cannot_be_read_refuses_the_export() {
        let setup = setup(b"draft");
        let saved = setup.folder.join("notes.md");
        let export = setup.prepare(&saved).unwrap();
        let marker = setup.folder.parent().unwrap().join(MARKER);
        std::fs::write(&marker, b"").unwrap();
        let open = || {
            File::options()
                .read(true)
                .access_mode(FILE_GENERIC_READ | DELETE)
                .share_mode(SHARE_ALL)
                .open(&marker)
                .unwrap()
        };
        let reader = open();
        let deleting = open();
        let disposition =
            windows_sys::Win32::Storage::FileSystem::FILE_DISPOSITION_INFO { DeleteFile: true };
        // SAFETY: Both the open file and the disposition outlive this
        // synchronous call, which retains neither.
        #[allow(unsafe_code)]
        let marked = unsafe {
            SetFileInformationByHandle(
                deleting.as_raw_handle(),
                windows_sys::Win32::Storage::FileSystem::FileDispositionInfo,
                std::ptr::from_ref(&disposition).cast(),
                size_of_val(&disposition) as u32,
            )
        };
        assert_ne!(marked, 0);
        drop(deleting);
        assert!(is_absent(&marker).is_err());
        assert!(export.commit().is_err());
        assert!(setup.prepare(&saved).is_err());
        assert_eq!(names(&setup.folder), [""; 0]);
        drop(reader);
        setup.prepare(&saved).unwrap().commit().unwrap();
    }

    #[test]
    fn a_link_on_the_way_or_at_the_name_refuses_the_export() {
        let setup = setup(b"draft");
        let above = setup.folder.parent().unwrap();
        let link = above.join("link");
        junction(&link, &setup.folder);
        assert_eq!(
            setup.refusal(&link.join("notes.md")),
            ErrorKind::InvalidInput
        );
        std::fs::create_dir(setup.folder.join("deeper")).unwrap();
        let refused = setup.prepare(&link.join("deeper").join("notes.md"));
        assert_eq!(refused.unwrap_err().kind(), ErrorKind::InvalidInput);
        // The link itself, and one that leads nowhere, take the name.
        assert_eq!(
            setup.prepare(&link).unwrap_err().kind(),
            ErrorKind::AlreadyExists
        );
        let dangling = above.join("dangling");
        junction(&dangling, &above.join("missing"));
        assert_eq!(
            setup.prepare(&dangling).unwrap_err().kind(),
            ErrorKind::AlreadyExists
        );
    }

    /// Changing permissions takes no part in sharing, so another process of
    /// this user can still open the copy to do so.
    #[test]
    fn a_copy_that_lost_its_private_dacl_is_not_saved() {
        let setup = setup(b"draft");
        let saved = setup.folder.join("notes.md");
        let export = setup.prepare(&saved).unwrap();
        let temporary = setup.folder.join(&names(&setup.folder)[0]);
        icacls(&temporary, &["/grant", "*S-1-5-32-545:R"]);
        let refused = export.commit().unwrap_err();
        assert_eq!(refused.kind(), ErrorKind::PermissionDenied);
        assert_eq!(names(&setup.folder), [""; 0]);
    }

    /// What a commit that fails after its rename leaves.
    #[test]
    fn a_renamed_copy_is_still_deleted_until_the_commit_ends() {
        let setup = setup(b"draft");
        let saved = setup.folder.join("notes.md");
        let export = setup.prepare(&saved).unwrap();
        rename_no_replace(&export.copy, &saved).unwrap();
        assert_eq!(names(&setup.folder), ["notes.md"]);
        drop(export);
        assert_eq!(names(&setup.folder), [""; 0]);
    }

    /// This test runs itself again as a process that ends with a copy ready.
    #[test]
    fn a_process_that_ends_leaves_no_copy() {
        const FOLDER: &str = "DOHC_DRAFT_EXPORT_TEST_FOLDER";
        const ENDED: i32 = 86;
        if let Some(folder) = std::env::var_os(FOLDER) {
            let setup = setup(b"draft");
            let folder = PathBuf::from(folder);
            let export = setup.prepare(&folder.join("notes.md")).unwrap();
            assert_eq!(names(&folder).len(), 1);
            // The parent's scratch folder is its own to remove, and this one's
            // is removed here, since nothing is dropped on exit.
            drop(setup);
            let _export = std::mem::ManuallyDrop::new(export);
            std::process::exit(ENDED);
        }
        let setup = setup(b"draft");
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "draft_export::tests::a_process_that_ends_leaves_no_copy",
            ])
            .env(FOLDER, &setup.folder)
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        assert_eq!(status.code(), Some(ENDED));
        assert_eq!(names(&setup.folder), [""; 0]);
    }

    #[test]
    fn a_path_windows_would_change_is_refused() {
        let setup = setup(b"draft");
        for name in [
            "notes.md:stream",
            "notes.md::$DATA",
            "notes.md.",
            "notes.md ",
            "nul",
            "Com1.md",
            "aux .md",
            "what?.md",
            "a/b.md",
            "..",
            "tab\t.md",
        ] {
            let path = PathBuf::from(format!(r"{}\{name}", setup.folder.display()));
            assert_eq!(setup.refusal(&path), ErrorKind::InvalidInput, "{name:?}");
        }
        let trailing = PathBuf::from(format!(r"{}\notes.md\", setup.folder.display()));
        assert_eq!(setup.refusal(&trailing), ErrorKind::InvalidInput);
        for path in ["notes.md", r"C:notes.md", r"\notes.md", r"C:\"] {
            assert_eq!(
                setup.refusal(Path::new(path)),
                ErrorKind::InvalidInput,
                "{path}"
            );
        }
        for path in [
            r"\\localhost\share\notes.md",
            r"\\?\UNC\localhost\share\notes.md",
            r"\\.\C:\notes.md",
            r"\\?\Volume{00000000-0000-0000-0000-000000000000}\notes.md",
        ] {
            assert_eq!(
                setup.refusal(Path::new(path)),
                ErrorKind::Unsupported,
                "{path}"
            );
        }
        for name in ["console.md", "com10.md", ".env", "Überblick.md"] {
            let saved = setup.folder.join(name);
            setup.prepare(&saved).unwrap().commit().unwrap();
            std::fs::remove_file(&saved).unwrap();
        }
    }

    #[test]
    fn a_folder_is_taken_in_any_case_but_not_by_another_name() {
        let setup = setup(b"draft");
        let named = setup.folder.join("Übersicht");
        std::fs::create_dir(&named).unwrap();
        let export = setup.prepare(&setup.folder.join("üBERSICHT").join("notes.md"));
        export.unwrap().commit().unwrap();
        assert_eq!(names(&named), ["notes.md"]);
        assert!(same_name("Notes".as_ref(), "nOTES".as_ref()));
        assert!(!same_name("Program Files".as_ref(), "PROGRA~1".as_ref()));
        // Short names are a volume setting, but Windows' own drive has this.
        let short = Path::new(r"C:\PROGRA~1");
        if short.exists() {
            let refused = setup.prepare(&short.join("dohc-draft-export-test.md"));
            assert_eq!(refused.unwrap_err().kind(), ErrorKind::InvalidInput);
        }
    }

    #[test]
    fn a_missing_folder_or_a_file_on_the_way_refuses_the_export() {
        let setup = setup(b"draft");
        assert_eq!(
            setup.refusal(&setup.folder.join("missing").join("notes.md")),
            ErrorKind::NotFound
        );
        let file = setup.folder.join("file");
        std::fs::write(&file, b"file").unwrap();
        let refused = setup.prepare(&file.join("notes.md")).unwrap_err();
        assert_eq!(refused.kind(), ErrorKind::NotADirectory);
    }

    #[test]
    fn a_copy_is_compared_to_the_end_of_both() {
        let long = vec![7; CHUNK + 1];
        let mut changed = long.clone();
        changed[CHUNK] = 8;
        assert!(same_bytes(&long[..], &long[..]).unwrap());
        assert!(!same_bytes(&long[..], &changed[..]).unwrap());
        assert!(!same_bytes(&long[..], &long[..CHUNK]).unwrap());
        assert!(!same_bytes(&long[..CHUNK], &long[..]).unwrap());
        assert!(same_bytes(io::empty(), io::empty()).unwrap());
    }
}
