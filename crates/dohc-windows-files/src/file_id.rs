//! Read which file an open handle names.

use std::fs::File;
use std::io;
use std::os::windows::io::AsRawHandle;

use windows_sys::Win32::Foundation::HANDLE;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ID_INFO, FileIdInfo, GetFileInformationByHandleEx,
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
}
