//! Read which file an open handle names.

use std::fs::File;
use std::io;
use std::os::windows::io::AsRawHandle;

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ID_INFO, FILE_REMOTE_PROTOCOL_INFO, FileIdInfo, FileRemoteProtocolInfo,
    GetFileInformationByHandleEx, GetVolumeInformationByHandleW,
};

/// The volume serial number and 128-bit file ID of an open file: the same
/// for every name of one file on one volume, and for no other file there.
/// A volume that keeps no stable file IDs, such as FAT, may still answer.
pub fn volume_and_file_id(item: &File) -> io::Result<(u64, [u8; 16])> {
    let mut id = FILE_ID_INFO::default();
    // SAFETY: The handle is open and `id` is writable for this synchronous
    // call, which retains neither.
    #[allow(unsafe_code)]
    let read = unsafe {
        GetFileInformationByHandleEx(
            item.as_raw_handle() as HANDLE,
            FileIdInfo,
            std::ptr::from_mut(&mut id).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    };
    if read == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((id.VolumeSerialNumber, id.FileId.Identifier))
}

/// Whether the volume `item` is on keeps each file's ID through a rename
/// and gives no other file that ID: a local NTFS or ReFS volume. A FAT or
/// exFAT volume, or a network share, does not count.
pub fn keeps_file_ids(item: &File) -> io::Result<bool> {
    Ok(matches!(local_filesystem(item)?.as_str(), "NTFS" | "ReFS"))
}

pub(crate) fn local_filesystem(item: &File) -> io::Result<String> {
    let handle = item.as_raw_handle() as HANDLE;
    if on_share(item) {
        return Ok(String::new());
    }
    // The longest name Windows gives a file system, with its terminator.
    let mut name = [0u16; 261];
    // SAFETY: The handle remains open. Windows writes at most `name.len()` characters.
    #[allow(unsafe_code)]
    let read = unsafe {
        GetVolumeInformationByHandleW(
            handle,
            std::ptr::null_mut(),
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            name.as_mut_ptr(),
            name.len() as u32,
        )
    };
    if read == 0 {
        return Err(io::Error::last_os_error());
    }
    let length = name
        .iter()
        .position(|&unit| unit == 0)
        .unwrap_or(name.len());
    let name = String::from_utf16_lossy(&name[..length]);
    Ok(name)
}

pub(crate) fn on_share(item: &File) -> bool {
    let handle = item.as_raw_handle() as HANDLE;
    let mut remote = FILE_REMOTE_PROTOCOL_INFO::default();
    // SAFETY: The handle is open and the output is writable for this
    // synchronous call, which retains neither. Only an item on a network
    // share has a remote protocol.
    #[allow(unsafe_code)]
    let read = unsafe {
        GetFileInformationByHandleEx(
            handle,
            FileRemoteProtocolInfo,
            std::ptr::from_mut(&mut remote).cast(),
            size_of::<FILE_REMOTE_PROTOCOL_INFO>() as u32,
        )
    };
    read != 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_test_scratch::ScratchDir;

    #[test]
    fn a_renamed_file_keeps_its_id_and_a_copy_gets_another() {
        let scratch = ScratchDir::new_named("windows-file-id").unwrap();
        let first = scratch.path().join("first.txt");
        std::fs::write(&first, b"bytes").unwrap();
        let before = volume_and_file_id(&File::open(&first).unwrap()).unwrap();
        let renamed = scratch.path().join("renamed.txt");
        std::fs::rename(&first, &renamed).unwrap();
        assert_eq!(
            volume_and_file_id(&File::open(&renamed).unwrap()).unwrap(),
            before
        );
        let copy = scratch.path().join("copy.txt");
        std::fs::copy(&renamed, &copy).unwrap();
        let copied = volume_and_file_id(&File::open(&copy).unwrap()).unwrap();
        assert_eq!(copied.0, before.0);
        assert_ne!(copied.1, before.1);
    }

    /// The test hosts keep their temporary folders on NTFS or ReFS.
    #[test]
    fn a_local_ntfs_or_refs_volume_keeps_file_ids() {
        let scratch = ScratchDir::new_named("windows-file-id-volume").unwrap();
        let note = scratch.path().join("note.txt");
        std::fs::write(&note, b"bytes").unwrap();
        assert!(keeps_file_ids(&File::open(&note).unwrap()).unwrap());
    }
}
