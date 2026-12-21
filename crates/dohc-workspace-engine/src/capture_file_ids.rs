//! `.dohc/engine/capture-file-ids`: which file each tracked path named when
//! capture last saw it settled, kept beside the stat hints so a reopen knows
//! the identity of files it does not read again.
//!
//! It follows the rules of [`crate::capture_stat_hints`] and, like the stat
//! hints, is a cache, never a source of truth:
//!
//! * An entry applies only when its `(size, mtime, sha256)` equals the entry
//!   the seed builds for that path. Without a stat hint the seed has no
//!   mtime, so no identity applies either.
//! * The file names the workspace and the identity of the workspace's root
//!   folder. A home restored or copied to another folder or disk has another
//!   root, and the whole file is ignored. When the root's identity cannot be
//!   read, the file is written with no root and no entries.
//! * It keeps the entries the stat hints keep that have an identity: settled,
//!   ordinary content, never a secret or narrowed path. Reads and writes are
//!   best effort under the same size bound, a link is refused, and a write
//!   goes to a pending file renamed into place.
//! * The stat hints keep their format, and an older engine ignores this file.
//!
//! Format (little endian):
//!
//! ```text
//! magic "DOHCFID\0" | version u32 | workspace id len u32 | workspace id
//! | root identity | entry count u32 | entries | sha256(everything before) [32]
//! entry: path len u32 | path (UTF-8) | size u64 | mtime_ms i64 | sha256 [32]
//!        | identity
//! identity: 1 u8 | volume u64 | file id [16]              (Windows)
//!         | 2 u8 | device u64 | inode u64 | born_ns i64   (Unix)
//!         | 0 u8 | 24 zero bytes                          (no root identity)
//! ```
//!
//! Entries are in strictly ascending path order, so equal entries encode to
//! equal bytes and the trailing digest tells whether a rewrite would change
//! anything.

use crate::capture_stat_hints::{
    DIGEST_BYTES, MAX_STAT_HINTS_FILE_BYTES, Reader, decode_sha256_hex, digest_of, is_persistable,
    is_tracked, read_sidecar, write_sidecar,
};
use dohc_engine_files::{FileIdentity, StatHintEntry};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;

/// The cache's name in the store's folder.
pub(crate) const FILE_IDS_FILE_NAME: &str = "capture-file-ids";
/// The in-progress write, replaced by the next write that finds it.
const FILE_IDS_PENDING_NAME: &str = "capture-file-ids.pending";
const MAGIC: &[u8; 8] = b"DOHCFID\0";
const FORMAT_VERSION: u32 = 1;
const MAX_ENTRIES: usize = 1_000_000;
const MAX_WORKSPACE_ID_BYTES: usize = 1_024;
const MAX_PATH_BYTES: usize = dohc_engine_files::policy::MAX_CANONICAL_WORKSPACE_PATH_BYTES;
/// A tag byte and 24 bytes for either kind of identity.
const IDENTITY_BYTES: usize = 25;
/// Every entry but its path: path length, size, mtime, sha256 and identity.
const ENTRY_FIXED_BYTES: usize = 4 + 8 + 8 + 32 + IDENTITY_BYTES;

/// One settled observation of a file and the identity it had.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RememberedFile {
    size: u64,
    mtime_ms: i64,
    sha256: [u8; 32],
    identity: FileIdentity,
}

/// The remembered identities for one workspace.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct FileIds {
    entries: BTreeMap<String, RememberedFile>,
}

impl FileIds {
    #[cfg(test)]
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    /// The identity a seed may record for `path`, whose seeded entry is
    /// `(size, mtime_ms, sha256_hex)`. Only an entry for that exact settled
    /// observation of ordinary content applies.
    pub(crate) fn remembered_identity(
        &self,
        path: &str,
        size: u64,
        mtime_ms: i64,
        sha256_hex: &str,
    ) -> Option<FileIdentity> {
        let remembered = self.entries.get(path)?;
        (mtime_ms > 0
            && remembered.mtime_ms == mtime_ms
            && remembered.size == size
            && is_tracked(path)
            && decode_sha256_hex(sha256_hex) == Some(remembered.sha256))
        .then_some(remembered.identity)
    }
}

/// The identities worth persisting: each entry the stat hints keep that
/// has an identity.
pub(crate) fn persistable_file_ids(
    entries: &[StatHintEntry],
    narrowed: impl Fn(&str) -> bool,
) -> FileIds {
    let entries = entries
        .iter()
        .filter(|entry| is_persistable(entry, &narrowed))
        .filter_map(|entry| {
            Some((
                entry.path.clone(),
                RememberedFile {
                    size: entry.size,
                    mtime_ms: entry.mtime_ms,
                    sha256: decode_sha256_hex(&entry.sha256)?,
                    identity: entry.file_identity?,
                },
            ))
        })
        .collect();
    FileIds { entries }
}

fn put_identity(out: &mut Vec<u8>, identity: Option<FileIdentity>) {
    match identity {
        Some(FileIdentity::Windows { volume, file }) => {
            out.push(1);
            out.extend_from_slice(&volume.to_le_bytes());
            out.extend_from_slice(&file);
        }
        Some(FileIdentity::Unix {
            device,
            inode,
            born_ns,
        }) => {
            out.push(2);
            out.extend_from_slice(&device.to_le_bytes());
            out.extend_from_slice(&inode.to_le_bytes());
            out.extend_from_slice(&born_ns.to_le_bytes());
        }
        None => out.extend_from_slice(&[0; IDENTITY_BYTES]),
    }
}

/// An identity, `Some(None)` for the all-zero "no identity", or `None` for
/// bytes that are neither.
fn take_identity(reader: &mut Reader<'_>) -> Option<Option<FileIdentity>> {
    let tag = reader.take(1)?[0];
    let body = reader.take(IDENTITY_BYTES - 1)?;
    let word = |at: usize| -> Option<[u8; 8]> { body.get(at..at + 8)?.try_into().ok() };
    match tag {
        0 if body.iter().all(|byte| *byte == 0) => Some(None),
        1 => Some(Some(FileIdentity::Windows {
            volume: u64::from_le_bytes(word(0)?),
            file: body.get(8..24)?.try_into().ok()?,
        })),
        2 => Some(Some(FileIdentity::Unix {
            device: u64::from_le_bytes(word(0)?),
            inode: u64::from_le_bytes(word(8)?),
            born_ns: i64::from_le_bytes(word(16)?),
        })),
        _ => None,
    }
}

/// Encode `file_ids` for `workspace_id` under the root folder `root`. With
/// no root identity the file holds no entries. `None` when the result would
/// exceed the read bound, so a file that could never be read is never
/// written.
pub(crate) fn encode(
    workspace_id: &str,
    root: Option<FileIdentity>,
    file_ids: &FileIds,
) -> Option<Vec<u8>> {
    let empty = BTreeMap::new();
    let entries = if root.is_some() {
        &file_ids.entries
    } else {
        &empty
    };
    if workspace_id.len() > MAX_WORKSPACE_ID_BYTES || entries.len() > MAX_ENTRIES {
        return None;
    }
    let header_len = MAGIC.len() + 4 + 4 + workspace_id.len() + IDENTITY_BYTES + 4;
    let mut total_len = (header_len + DIGEST_BYTES) as u64;
    for path in entries.keys() {
        if path.len() > MAX_PATH_BYTES {
            return None;
        }
        total_len = total_len.checked_add((ENTRY_FIXED_BYTES + path.len()) as u64)?;
        if total_len > MAX_STAT_HINTS_FILE_BYTES {
            return None;
        }
    }
    let mut out = Vec::with_capacity(total_len as usize);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
    out.extend_from_slice(&(workspace_id.len() as u32).to_le_bytes());
    out.extend_from_slice(workspace_id.as_bytes());
    put_identity(&mut out, root);
    out.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    for (path, remembered) in entries {
        out.extend_from_slice(&(path.len() as u32).to_le_bytes());
        out.extend_from_slice(path.as_bytes());
        out.extend_from_slice(&remembered.size.to_le_bytes());
        out.extend_from_slice(&remembered.mtime_ms.to_le_bytes());
        out.extend_from_slice(&remembered.sha256);
        put_identity(&mut out, Some(remembered.identity));
    }
    let digest = Sha256::digest(&out);
    out.extend_from_slice(&digest);
    debug_assert_eq!(out.len() as u64, total_len);
    Some(out)
}

/// Decode the file for `workspace_id` under the root folder `root`. Anything
/// but an exact, intact, current-format file for this workspace and root
/// decodes to `None`.
pub(crate) fn decode(bytes: &[u8], workspace_id: &str, root: FileIdentity) -> Option<FileIds> {
    if bytes.len() as u64 > MAX_STAT_HINTS_FILE_BYTES {
        return None;
    }
    let body_len = bytes.len().checked_sub(DIGEST_BYTES)?;
    let (body, digest) = bytes.split_at(body_len);
    if Sha256::digest(body).as_slice() != digest {
        return None;
    }
    let mut reader = Reader { bytes: body };
    if reader.take(MAGIC.len())? != MAGIC || reader.u32()? != FORMAT_VERSION {
        return None;
    }
    let id_len = reader.u32()? as usize;
    if id_len > MAX_WORKSPACE_ID_BYTES || reader.take(id_len)? != workspace_id.as_bytes() {
        return None;
    }
    if take_identity(&mut reader)? != Some(root) {
        return None;
    }
    let count = reader.u32()? as usize;
    // A count the remaining bytes cannot hold is refused before anything is
    // allocated for it.
    if count > MAX_ENTRIES || count > reader.bytes.len() / ENTRY_FIXED_BYTES {
        return None;
    }
    let mut entries = BTreeMap::new();
    let mut previous: Option<&str> = None;
    for _ in 0..count {
        let path_len = reader.u32()? as usize;
        if path_len == 0 || path_len > MAX_PATH_BYTES {
            return None;
        }
        let path = std::str::from_utf8(reader.take(path_len)?).ok()?;
        if previous.is_some_and(|previous| previous >= path) {
            return None;
        }
        previous = Some(path);
        let size = u64::from_le_bytes(reader.take(8)?.try_into().ok()?);
        let mtime_ms = i64::from_le_bytes(reader.take(8)?.try_into().ok()?);
        let sha256: [u8; 32] = reader.take(32)?.try_into().ok()?;
        let identity = take_identity(&mut reader)??;
        entries.insert(
            path.to_owned(),
            RememberedFile {
                size,
                mtime_ms,
                sha256,
                identity,
            },
        );
    }
    if !reader.bytes.is_empty() {
        return None;
    }
    Some(FileIds { entries })
}

/// Read the remembered identities for `workspace_id` under the root folder
/// `root` from `store_folder`, with the digest of the file they came from.
/// Every failure reads as none.
pub(crate) fn read_file_ids(
    store_folder: &Path,
    workspace_id: &str,
    root: FileIdentity,
) -> (FileIds, Option<[u8; 32]>) {
    match read_sidecar(store_folder, FILE_IDS_FILE_NAME) {
        Ok(Some(bytes)) => match decode(&bytes, workspace_id, root) {
            Some(file_ids) => (file_ids, digest_of(&bytes)),
            None => {
                eprintln!(
                    "engine: ignoring capture file ids that are damaged or for another workspace or folder"
                );
                (FileIds::default(), None)
            }
        },
        Ok(None) => (FileIds::default(), None),
        Err(error) => {
            eprintln!("engine: could not read capture file ids: {error}");
            (FileIds::default(), None)
        }
    }
}

/// Replace the file in `store_folder` with `encoded`, as
/// [`crate::capture_stat_hints::write_stat_hints`] does.
pub(crate) fn write_file_ids(store_folder: &Path, encoded: &[u8]) -> std::io::Result<()> {
    write_sidecar(
        store_folder,
        FILE_IDS_FILE_NAME,
        FILE_IDS_PENDING_NAME,
        encoded,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_engine_testkit::ScratchDir;

    const WS: &str = "ws-file-ids";
    const ROOT: FileIdentity = FileIdentity::Unix {
        device: 7,
        inode: 11,
        born_ns: 1_700_000_000_000_000_000,
    };
    const ONE: FileIdentity = FileIdentity::Windows {
        volume: 0xfeed,
        file: [3; 16],
    };
    const TWO: FileIdentity = FileIdentity::Unix {
        device: 7,
        inode: 12,
        born_ns: -5,
    };

    fn sha_hex(bytes: &[u8]) -> String {
        dohc_engine_storage::hex(&Sha256::digest(bytes))
    }

    fn entry(
        path: &str,
        size: u64,
        mtime_ms: i64,
        sha256: &str,
        file_identity: Option<FileIdentity>,
    ) -> StatHintEntry {
        StatHintEntry {
            path: path.to_owned(),
            size,
            mtime_ms,
            sha256: sha256.to_owned(),
            file_identity,
        }
    }

    fn sample() -> FileIds {
        persistable_file_ids(
            &[
                entry(
                    "b/notes.md",
                    5,
                    1_700_000_000_000,
                    &sha_hex(b"notes"),
                    Some(ONE),
                ),
                entry("a.md", 1, 1_700_000_000_001, &sha_hex(b"a"), Some(TWO)),
                entry(
                    "c/über.md",
                    6,
                    1_700_000_000_002,
                    &sha_hex(b"uber!!"),
                    Some(ONE),
                ),
            ],
            |_| false,
        )
    }

    fn store_folder(scratch: &ScratchDir) -> std::path::PathBuf {
        let folder = scratch.path().join(".dohc").join("engine");
        std::fs::create_dir_all(&folder).unwrap();
        folder
    }

    #[test]
    fn file_ids_round_trip_deterministically() {
        let file_ids = sample();
        assert_eq!(file_ids.len(), 3);
        let encoded = encode(WS, Some(ROOT), &file_ids).unwrap();
        assert_eq!(encode(WS, Some(ROOT), &file_ids).unwrap(), encoded);
        assert_eq!(decode(&encoded, WS, ROOT).unwrap(), file_ids);
        assert_eq!(
            digest_of(&encoded).unwrap().as_slice(),
            Sha256::digest(&encoded[..encoded.len() - 32]).as_slice()
        );
        let empty = encode(WS, Some(ROOT), &FileIds::default()).unwrap();
        assert_eq!(decode(&empty, WS, ROOT).unwrap().len(), 0);
    }

    #[test]
    fn any_damage_or_foreign_file_decodes_to_nothing() {
        let encoded = encode(WS, Some(ROOT), &sample()).unwrap();
        for len in 0..encoded.len() {
            assert!(
                decode(&encoded[..len], WS, ROOT).is_none(),
                "truncated to {len}"
            );
        }
        for index in 0..encoded.len() {
            let mut damaged = encoded.clone();
            damaged[index] ^= 0x40;
            assert!(decode(&damaged, WS, ROOT).is_none(), "flipped byte {index}");
        }
        let mut longer = encoded.clone();
        longer.push(0);
        assert!(decode(&longer, WS, ROOT).is_none());
        // Another workspace, or the same workspace under another root folder,
        // as when a home is restored or copied elsewhere.
        assert!(decode(&encoded, "another-workspace", ROOT).is_none());
        assert!(decode(&encoded, WS, TWO).is_none());
        // Written without a root identity: nothing applies to any root.
        let rootless = encode(WS, None, &sample()).unwrap();
        assert!(decode(&rootless, WS, ROOT).is_none());
        // With a valid digest: a future format, an unknown identity kind,
        // an entry with no identity, and a count the bytes cannot hold.
        let rewrite = |change: &dyn Fn(&mut Vec<u8>)| {
            let mut body = encoded[..encoded.len() - 32].to_vec();
            change(&mut body);
            let digest = Sha256::digest(&body);
            body.extend_from_slice(&digest);
            body
        };
        let root_at = 8 + 4 + 4 + WS.len();
        let count_at = root_at + IDENTITY_BYTES;
        let first_identity_at = count_at + 4 + 4 + "a.md".len() + 8 + 8 + 32;
        assert!(decode(&rewrite(&|body| body[8] = 2), WS, ROOT).is_none());
        assert!(decode(&rewrite(&|body| body[first_identity_at] = 9), WS, ROOT).is_none());
        assert!(
            decode(
                &rewrite(
                    &|body| body[first_identity_at..first_identity_at + IDENTITY_BYTES].fill(0)
                ),
                WS,
                ROOT
            )
            .is_none()
        );
        assert!(
            decode(
                &rewrite(
                    &|body| body[count_at..count_at + 4].copy_from_slice(&u32::MAX.to_le_bytes())
                ),
                WS,
                ROOT
            )
            .is_none()
        );
    }

    #[test]
    fn persisting_keeps_only_what_the_stat_hints_keep_with_an_identity() {
        let narrowed = |path: &str| path.starts_with("private/");
        let file_ids = persistable_file_ids(
            &[
                entry("kept.md", 4, 10, &sha_hex(b"kept"), Some(ONE)),
                entry("no-identity.md", 4, 10, &sha_hex(b"none"), None),
                entry(".env", 9, 10, &sha_hex(b"TOKEN=abc"), Some(ONE)),
                entry("deploy/prod.env", 3, 10, &sha_hex(b"key"), Some(ONE)),
                entry("private/journal.md", 4, 10, &sha_hex(b"diary"), Some(ONE)),
                entry("unpaired.md", 4, 0, &sha_hex(b"none"), Some(ONE)),
                entry(
                    "sentinel.md",
                    4,
                    10,
                    dohc_engine_domain::SECRET_SEED_SENTINEL_SHA,
                    Some(ONE),
                ),
                entry(".dohc/engine/engine.db", 4, 10, &sha_hex(b"db"), Some(ONE)),
            ],
            narrowed,
        );
        let paths: Vec<_> = file_ids.entries.keys().map(String::as_str).collect();
        assert_eq!(paths, ["kept.md"]);
    }

    #[test]
    fn a_seed_takes_an_identity_only_for_its_exact_settled_observation() {
        let sha = sha_hex(b"hello");
        let file_ids =
            persistable_file_ids(&[entry("note.md", 5, 1_234, &sha, Some(ONE))], |_| false);
        assert_eq!(
            file_ids.remembered_identity("note.md", 5, 1_234, &sha),
            Some(ONE)
        );
        assert_eq!(
            file_ids.remembered_identity("note.md", 5, 1_235, &sha),
            None
        );
        // No stat hint applied, so the seed has no mtime.
        assert_eq!(file_ids.remembered_identity("note.md", 5, 0, &sha), None);
        assert_eq!(
            file_ids.remembered_identity("note.md", 6, 1_234, &sha),
            None
        );
        assert_eq!(
            file_ids.remembered_identity("note.md", 5, 1_234, &sha_hex(b"world")),
            None
        );
        assert_eq!(
            file_ids.remembered_identity("other.md", 5, 1_234, &sha),
            None
        );
        // A narrowed path seeds a sentinel hash, which never decodes.
        assert_eq!(
            file_ids.remembered_identity("note.md", 5, 1_234, "policy-narrowed-reoffer"),
            None
        );
        // An entry for a secret path, even one planted in the file, never
        // applies.
        let mut planted = BTreeMap::new();
        planted.insert(
            ".env".to_owned(),
            RememberedFile {
                size: 9,
                mtime_ms: 99,
                sha256: Sha256::digest(b"TOKEN=abc").into(),
                identity: ONE,
            },
        );
        let planted = FileIds { entries: planted };
        let planted = decode(&encode(WS, Some(ROOT), &planted).unwrap(), WS, ROOT).unwrap();
        assert_eq!(
            planted.remembered_identity(".env", 9, 99, &sha_hex(b"TOKEN=abc")),
            None
        );
    }

    #[test]
    fn the_file_round_trips_through_the_store_folder() {
        let scratch = ScratchDir::new().unwrap();
        let folder = store_folder(&scratch);
        assert_eq!(read_file_ids(&folder, WS, ROOT), (FileIds::default(), None));
        let encoded = encode(WS, Some(ROOT), &sample()).unwrap();
        write_file_ids(&folder, &encoded).unwrap();
        let (file_ids, digest) = read_file_ids(&folder, WS, ROOT);
        assert_eq!(file_ids, sample());
        assert_eq!(digest, digest_of(&encoded));
        assert!(!folder.join(FILE_IDS_PENDING_NAME).exists());
        // Under another root, the same file reads as nothing.
        assert_eq!(read_file_ids(&folder, WS, TWO), (FileIds::default(), None));
        // A rewrite replaces it, and a stale pending file does not block it.
        std::fs::write(folder.join(FILE_IDS_PENDING_NAME), b"torn").unwrap();
        let empty = encode(WS, Some(ROOT), &FileIds::default()).unwrap();
        write_file_ids(&folder, &empty).unwrap();
        assert_eq!(read_file_ids(&folder, WS, ROOT).0.len(), 0);
        assert!(!folder.join(FILE_IDS_PENDING_NAME).exists());
        // Damage reads as nothing.
        std::fs::write(
            folder.join(FILE_IDS_FILE_NAME),
            &encoded[..encoded.len() - 1],
        )
        .unwrap();
        assert_eq!(read_file_ids(&folder, WS, ROOT), (FileIds::default(), None));
        for name in [FILE_IDS_FILE_NAME, FILE_IDS_PENDING_NAME] {
            assert!(dohc_engine_files::floor::is_excluded_file(&format!(
                ".dohc/engine/{name}"
            )));
        }
    }

    /// A link at the file is never followed to read it, and a write replaces
    /// the link instead of writing through it.
    #[cfg(any(unix, windows))]
    #[test]
    fn a_linked_file_is_never_followed() {
        let scratch = ScratchDir::new().unwrap();
        let folder = store_folder(&scratch);
        let elsewhere = scratch.path().join("elsewhere.bin");
        let encoded = encode(WS, Some(ROOT), &sample()).unwrap();
        std::fs::write(&elsewhere, &encoded).unwrap();
        #[cfg(unix)]
        let linked =
            std::os::unix::fs::symlink(&elsewhere, folder.join(FILE_IDS_FILE_NAME)).is_ok();
        #[cfg(windows)]
        let linked =
            std::os::windows::fs::symlink_file(&elsewhere, folder.join(FILE_IDS_FILE_NAME)).is_ok();
        if !linked {
            eprintln!("skipped: this account cannot create file symlinks");
            return;
        }
        assert_eq!(read_file_ids(&folder, WS, ROOT), (FileIds::default(), None));
        let empty = encode(WS, Some(ROOT), &FileIds::default()).unwrap();
        write_file_ids(&folder, &empty).unwrap();
        assert_eq!(std::fs::read(&elsewhere).unwrap(), encoded);
        let metadata = std::fs::symlink_metadata(folder.join(FILE_IDS_FILE_NAME)).unwrap();
        assert!(metadata.file_type().is_file());
    }
}
