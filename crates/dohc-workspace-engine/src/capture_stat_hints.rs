//! `.dohc/engine/capture-stat-hints`: the mtime each tracked file had when
//! capture last hashed it, kept beside the store so a reopen can skip
//! re-reading files nobody touched.
//!
//! The store records no mtimes, so without this every open hashes every
//! tracked file. The sidecar is best effort, and losing it only costs work
//! and coverage:
//!
//! * A hint applies only when its `(size, sha256)` equals the head the store
//!   seeds for that path. The scanner then reuses that hash only when the
//!   file's current size and mtime both equal the hint's, the same rule a
//!   running workspace uses between scans.
//! * A hint is also capture's last look at a head dohc wrote itself and
//!   capture never claimed, such as one a version switch kept or wrote. The
//!   seed lists that head only when the hint holds its exact bytes and
//!   dohc's newest job at the path wrote exactly that head, with none
//!   pending (see `capture_driver::manifest_seed`), so an edit or deletion
//!   made while dohc was closed reaches History. Without the hint such a
//!   head stays off the seed: the change is missed, never recorded wrongly.
//!   The scan before a version change uses the look the same way, from the
//!   running files actor when there is one, and takes no mtimes from it.
//! * Reads and writes are best effort. A missing, unreadable, oversized,
//!   corrupt, foreign or older-format file reads as no hints, and a failed
//!   write leaves the previous file or none. Open, capture and close never
//!   fail because of it. An older engine ignores the file.
//! * Secret-classified and policy-narrowed paths are never written, so the
//!   plaintext hash of a secret file never reaches disk here, and never
//!   receive a hint.
//! * Only entries the files actor paired past its racy-write fence
//!   (`mtime_ms > 0`) are written.
//! * The file lives in the store's folder, reached by the path the store
//!   opened by, which the scanner and watcher both ignore. A link at the
//!   folder, `.dohc` or the file itself is refused.
//!
//! Format (little endian):
//!
//! ```text
//! magic "DOHCSTH\0" | version u32 | workspace id len u32 | workspace id
//! | entry count u32 | entries | sha256(everything before) [32]
//! entry: path len u32 | path (UTF-8) | size u64 | mtime_ms i64 | sha256 [32]
//! ```
//!
//! Entries are in strictly ascending path order, so equal hints encode to
//! equal bytes and the trailing digest tells whether a rewrite would change
//! anything.
//!
//! [`crate::capture_file_ids`] keeps the identity of each hinted file in
//! another file beside this one, under the same rules.

use dohc_engine_files::policy::{PathClassification, classify_engine_file_path};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::io::{Read as _, Write as _};
use std::path::Path;

/// The sidecar's name in the store's folder.
pub(crate) const STAT_HINTS_FILE_NAME: &str = "capture-stat-hints";
/// The in-progress write, replaced by the next write that finds it.
const STAT_HINTS_PENDING_NAME: &str = "capture-stat-hints.pending";
const MAGIC: &[u8; 8] = b"DOHCSTH\0";
const FORMAT_VERSION: u32 = 1;
/// A healthy 5,000-file home writes about 0.5 MiB. Anything larger than this
/// is not read and not written.
pub(crate) const MAX_STAT_HINTS_FILE_BYTES: u64 = 32 * 1024 * 1024;
/// At the 32 MiB bound and the 52-byte minimum entry, about 645,000 entries
/// fit; this caps the count independently of the size check.
const MAX_STAT_HINT_ENTRIES: usize = 1_000_000;
const MAX_WORKSPACE_ID_BYTES: usize = 1_024;
const MAX_PATH_BYTES: usize = dohc_engine_files::policy::MAX_CANONICAL_WORKSPACE_PATH_BYTES;
pub(crate) const DIGEST_BYTES: usize = 32;

/// What capture last observed for one file: the bytes it hashed and the
/// mtime the file had while it sat still.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct StatHint {
    pub size: u64,
    pub mtime_ms: i64,
    pub sha256: [u8; 32],
}

/// The sidecar's hints for one workspace, with the digest of the bytes they
/// came from or encode to.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct StatHints {
    entries: BTreeMap<String, StatHint>,
}

impl StatHints {
    pub(crate) fn len(&self) -> usize {
        self.entries.len()
    }

    /// The hinted files, in path order.
    pub(crate) fn paths(&self) -> impl Iterator<Item = &str> {
        self.entries.keys().map(String::as_str)
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// The mtime the seed may pair with the store's head for `path`, or `0`
    /// for none. The head must be the hint's exact `(size, sha256)`, the
    /// path ordinary workspace content, and the hint past the fence. The
    /// caller handles policy narrowing (a narrowed path seeds a sentinel
    /// hash, which never matches).
    pub(crate) fn seed_mtime_ms(&self, path: &str, size: u64, sha256_hex: &str) -> i64 {
        let Some(hint) = self.entries.get(path) else {
            return 0;
        };
        if hint.mtime_ms <= 0 || hint.size != size || !is_tracked(path) {
            return 0;
        }
        match decode_sha256_hex(sha256_hex) {
            Some(sha256) if sha256 == hint.sha256 => hint.mtime_ms,
            _ => 0,
        }
    }

    /// Whether capture last saw exactly these bytes at `path`.
    pub(crate) fn saw(&self, path: &str, size: u64, sha256_hex: &str) -> bool {
        self.entries.get(path).is_some_and(|hint| {
            hint.size == size
                && is_tracked(path)
                && decode_sha256_hex(sha256_hex) == Some(hint.sha256)
        })
    }

    /// The same look with no mtimes, so a scan seeded with it reuses no hash.
    pub(crate) fn without_mtimes(mut self) -> Self {
        for hint in self.entries.values_mut() {
            hint.mtime_ms = 0;
        }
        self
    }
}

/// Whether `path` is ordinary workspace content: not secret, not ignored.
pub(crate) fn is_tracked(path: &str) -> bool {
    matches!(classify_engine_file_path(path), PathClassification::Tracked)
}

/// The hints worth persisting from the files actor's manifest: paired
/// (`mtime_ms > 0`), a real SHA-256, ordinary content, and not narrowed out
/// by `narrowed`. Everything else, secrets above all, is dropped here.
pub(crate) fn persistable_hints(
    entries: impl IntoIterator<Item = dohc_engine_files::StatHintEntry>,
    narrowed: impl Fn(&str) -> bool,
) -> StatHints {
    seen(
        entries
            .into_iter()
            .filter(|entry| is_persistable(entry, &narrowed)),
    )
}

/// What the files actor's scans saw, settled or not. Never persisted:
/// [`persistable_hints`] picks what may be.
pub(crate) fn seen(
    entries: impl IntoIterator<Item = dohc_engine_files::StatHintEntry>,
) -> StatHints {
    let entries = entries
        .into_iter()
        .filter_map(|entry| {
            let sha256 = decode_sha256_hex(&entry.sha256)?;
            Some((
                entry.path,
                StatHint {
                    size: entry.size,
                    mtime_ms: entry.mtime_ms,
                    sha256,
                },
            ))
        })
        .collect();
    StatHints { entries }
}

/// Whether a manifest entry may reach disk: paired, ordinary content, and
/// not narrowed out by `narrowed`.
pub(crate) fn is_persistable(
    entry: &dohc_engine_files::StatHintEntry,
    narrowed: impl Fn(&str) -> bool,
) -> bool {
    entry.mtime_ms > 0
        && entry.path.len() <= MAX_PATH_BYTES
        && is_tracked(&entry.path)
        && !narrowed(&entry.path)
}

/// A lowercase 64-digit hex SHA-256, as the store and scanner write it.
/// Sentinels such as the secret and narrowed seeds never decode.
pub(crate) fn decode_sha256_hex(hex: &str) -> Option<[u8; 32]> {
    let bytes = hex.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let digit = |byte: u8| match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        _ => None,
    };
    let mut out = [0u8; 32];
    for (index, pair) in bytes.chunks_exact(2).enumerate() {
        out[index] = digit(pair[0])? << 4 | digit(pair[1])?;
    }
    Some(out)
}

/// Encode `hints` for `workspace_id`. `None` when the result would exceed
/// the read bound, so a file that could never be read is never written.
pub(crate) fn encode(workspace_id: &str, hints: &StatHints) -> Option<Vec<u8>> {
    if workspace_id.len() > MAX_WORKSPACE_ID_BYTES || hints.len() > MAX_STAT_HINT_ENTRIES {
        return None;
    }
    let header_len = MAGIC.len() + 4 + 4 + workspace_id.len() + 4;
    let mut total_len = (header_len + DIGEST_BYTES) as u64;
    for path in hints.entries.keys() {
        if path.len() > MAX_PATH_BYTES {
            return None;
        }
        // Each entry is: u32 path_len + path + u64 size + i64 mtime_ms + [u8; 32] sha256.
        let entry_len = (4 + path.len() + 8 + 8 + 32) as u64;
        total_len = total_len.checked_add(entry_len)?;
        if total_len > MAX_STAT_HINTS_FILE_BYTES {
            return None;
        }
    }
    let mut out = Vec::with_capacity(total_len as usize);
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
    out.extend_from_slice(&(workspace_id.len() as u32).to_le_bytes());
    out.extend_from_slice(workspace_id.as_bytes());
    out.extend_from_slice(&(hints.len() as u32).to_le_bytes());
    for (path, hint) in &hints.entries {
        out.extend_from_slice(&(path.len() as u32).to_le_bytes());
        out.extend_from_slice(path.as_bytes());
        out.extend_from_slice(&hint.size.to_le_bytes());
        out.extend_from_slice(&hint.mtime_ms.to_le_bytes());
        out.extend_from_slice(&hint.sha256);
    }
    let digest = Sha256::digest(&out);
    out.extend_from_slice(&digest);
    debug_assert_eq!(out.len() as u64, total_len);
    Some(out)
}

/// The trailing digest of encoded bytes, which names their content.
pub(crate) fn digest_of(encoded: &[u8]) -> Option<[u8; 32]> {
    let start = encoded.len().checked_sub(DIGEST_BYTES)?;
    encoded[start..].try_into().ok()
}

/// Decode a sidecar for `workspace_id`. Anything but an exact, intact,
/// current-format file for this workspace decodes to `None`.
pub(crate) fn decode(bytes: &[u8], workspace_id: &str) -> Option<StatHints> {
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
    let count = reader.u32()? as usize;
    // Each entry takes at least 52 bytes, so a count the remaining bytes
    // cannot hold is refused before anything is allocated for it.
    if count > MAX_STAT_HINT_ENTRIES || count > reader.bytes.len() / 52 {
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
        entries.insert(
            path.to_owned(),
            StatHint {
                size,
                mtime_ms,
                sha256,
            },
        );
    }
    if !reader.bytes.is_empty() {
        return None;
    }
    Some(StatHints { entries })
}

pub(crate) struct Reader<'a> {
    pub(crate) bytes: &'a [u8],
}

impl<'a> Reader<'a> {
    pub(crate) fn take(&mut self, len: usize) -> Option<&'a [u8]> {
        if self.bytes.len() < len {
            return None;
        }
        let (head, rest) = self.bytes.split_at(len);
        self.bytes = rest;
        Some(head)
    }

    pub(crate) fn u32(&mut self) -> Option<u32> {
        Some(u32::from_le_bytes(self.take(4)?.try_into().ok()?))
    }
}

/// Read the hints for `workspace_id` from `store_folder`, with the digest of
/// the file they came from. Every failure reads as no hints.
pub(crate) fn read_stat_hints(
    store_folder: &Path,
    workspace_id: &str,
) -> (StatHints, Option<[u8; 32]>) {
    match read_sidecar(store_folder, STAT_HINTS_FILE_NAME) {
        Ok(Some(bytes)) => match decode(&bytes, workspace_id) {
            Some(hints) => {
                let digest = digest_of(&bytes);
                (hints, digest)
            }
            None => {
                eprintln!("engine: ignoring capture stat hints that do not match this workspace");
                (StatHints::default(), None)
            }
        },
        Ok(None) => (StatHints::default(), None),
        Err(error) => {
            eprintln!("engine: could not read capture stat hints: {error}");
            (StatHints::default(), None)
        }
    }
}

/// The bytes of the sidecar `name` in `store_folder`, or `None` when there
/// is none. A link at the folder, `.dohc` or the file, anything but a
/// regular file, and a file past the size bound are errors.
pub(crate) fn read_sidecar(store_folder: &Path, name: &str) -> std::io::Result<Option<Vec<u8>>> {
    if !store_folder_is_trusted(store_folder) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let path = store_folder.join(name);
    let mut file = match open_no_follow(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !store_folder_is_trusted(store_folder) {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let metadata = file.metadata()?;
    if !metadata.file_type().is_file() || metadata.len() > MAX_STAT_HINTS_FILE_BYTES {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    (&mut file)
        .take(MAX_STAT_HINTS_FILE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}

/// Replace the sidecar in `store_folder` with `encoded`, as
/// [`write_sidecar`] does.
pub(crate) fn write_stat_hints(store_folder: &Path, encoded: &[u8]) -> std::io::Result<()> {
    write_sidecar(
        store_folder,
        STAT_HINTS_FILE_NAME,
        STAT_HINTS_PENDING_NAME,
        encoded,
    )
}

/// Replace the sidecar `name` in `store_folder` with `encoded`: write the
/// pending file `pending_name` beside it, then rename it over the old one.
/// No fsync: a crash leaves the old file, no file, or a torn one the digest
/// refuses.
pub(crate) fn write_sidecar(
    store_folder: &Path,
    name: &str,
    pending_name: &str,
    encoded: &[u8],
) -> std::io::Result<()> {
    if encoded.len() as u64 > MAX_STAT_HINTS_FILE_BYTES {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    if !store_folder_is_trusted(store_folder) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "the store's folder is a link or has moved",
        ));
    }
    let pending = store_folder.join(pending_name);
    let target = store_folder.join(name);
    match std::fs::remove_file(&pending) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let published = (|| {
        let mut file = create_new_no_follow(&pending)?;
        file.write_all(encoded)?;
        drop(file);
        if !store_folder_is_trusted(store_folder) {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "the store's folder is a link or has moved",
            ));
        }
        std::fs::rename(&pending, &target)
    })();
    if published.is_err() && store_folder_is_trusted(store_folder) {
        let _ = std::fs::remove_file(&pending);
    }
    published
}

/// Whether `store_folder` is the folder the store opened, not a link to
/// some other tree. A folder held open by descriptor or file id is that
/// folder by construction. Otherwise the folder and its parent must resolve
/// to themselves, the same rule the data key's folder follows.
fn store_folder_is_trusted(store_folder: &Path) -> bool {
    #[cfg(target_os = "macos")]
    if dohc_macos_files::is_path_by_id(store_folder) {
        return true;
    }
    #[cfg(target_os = "linux")]
    if dohc_linux_files::held::is_path_by_fd(store_folder) {
        return true;
    }
    let (Some(parent), Some(name)) = (store_folder.parent(), store_folder.file_name()) else {
        return false;
    };
    let (Some(grandparent), Some(parent_name)) = (parent.parent(), parent.file_name()) else {
        return false;
    };
    let is_real_dir = |path: &Path| {
        std::fs::symlink_metadata(path)
            .is_ok_and(|metadata| metadata.file_type().is_dir() && !is_reparse_point(&metadata))
    };
    if !is_real_dir(store_folder) || !is_real_dir(parent) {
        return false;
    }
    let (Ok(real), Ok(base)) = (store_folder.canonicalize(), grandparent.canonicalize()) else {
        return false;
    };
    real == base.join(parent_name).join(name)
}

#[cfg(windows)]
fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_: &std::fs::Metadata) -> bool {
    false
}

#[cfg(unix)]
fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    // O_NOFOLLOW refuses a link at the leaf when it opens; O_NONBLOCK keeps a
    // FIFO put there from blocking the open, and the is_file check refuses it.
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|error| {
            if error.raw_os_error() == Some(libc::ELOOP) {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "a capture sidecar must not be a link",
                )
            } else {
                error
            }
        })
}

#[cfg(windows)]
fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    if is_reparse_point(&file.metadata()?) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "a capture sidecar must not be a reparse point",
        ));
    }
    Ok(file)
}

#[cfg(not(any(unix, windows)))]
fn open_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    if std::fs::symlink_metadata(path)?.file_type().is_symlink() {
        return Err(std::io::ErrorKind::InvalidData.into());
    }
    std::fs::File::open(path)
}

fn create_new_no_follow(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    options.open(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_engine_files::StatHintEntry;
    use dohc_engine_testkit::ScratchDir;

    const WS: &str = "ws-stat-hints";

    fn sha_hex(bytes: &[u8]) -> String {
        dohc_engine_storage::hex(&Sha256::digest(bytes))
    }

    fn entry(path: &str, size: u64, mtime_ms: i64, sha256: &str) -> StatHintEntry {
        StatHintEntry {
            path: path.to_owned(),
            size,
            mtime_ms,
            sha256: sha256.to_owned(),
            file_identity: None,
        }
    }

    fn sample() -> StatHints {
        persistable_hints(
            [
                entry("b/notes.md", 5, 1_700_000_000_000, &sha_hex(b"notes")),
                entry("a.md", 1, 1_700_000_000_001, &sha_hex(b"a")),
                entry("c/über.md", 6, 1_700_000_000_002, &sha_hex(b"uber!!")),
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
    fn hints_round_trip_deterministically() {
        let hints = sample();
        assert_eq!(hints.len(), 3);
        let encoded = encode(WS, &hints).unwrap();
        assert_eq!(encode(WS, &hints).unwrap(), encoded);
        assert_eq!(decode(&encoded, WS).unwrap(), hints);
        assert_eq!(
            digest_of(&encoded).unwrap().as_slice(),
            Sha256::digest(&encoded[..encoded.len() - 32]).as_slice()
        );
        let empty = encode(WS, &StatHints::default()).unwrap();
        assert!(decode(&empty, WS).unwrap().is_empty());
    }

    #[test]
    fn any_damage_or_foreign_file_decodes_to_nothing() {
        let encoded = encode(WS, &sample()).unwrap();
        // Every truncation, including the empty file.
        for len in 0..encoded.len() {
            assert!(decode(&encoded[..len], WS).is_none(), "truncated to {len}");
        }
        // Every single flipped byte, header, payload or digest.
        for index in 0..encoded.len() {
            let mut damaged = encoded.clone();
            damaged[index] ^= 0x40;
            assert!(decode(&damaged, WS).is_none(), "flipped byte {index}");
        }
        // Trailing bytes.
        let mut longer = encoded.clone();
        longer.push(0);
        assert!(decode(&longer, WS).is_none());
        // Another workspace's file.
        assert!(decode(&encoded, "another-workspace").is_none());
        // A future format, with a valid digest.
        let mut future = encoded[..encoded.len() - 32].to_vec();
        future[8..12].copy_from_slice(&2u32.to_le_bytes());
        let digest = Sha256::digest(&future);
        future.extend_from_slice(&digest);
        assert!(decode(&future, WS).is_none());
        // Out-of-order entries, with a valid digest.
        let mut hints = BTreeMap::new();
        hints.insert(
            "a.md".to_owned(),
            StatHint {
                size: 1,
                mtime_ms: 1,
                sha256: [1; 32],
            },
        );
        let mut swapped = encode(WS, &StatHints { entries: hints }).unwrap();
        swapped.truncate(swapped.len() - 32);
        // Append a second entry that sorts before the first, then fix the count.
        let count_at = 8 + 4 + 4 + WS.len();
        swapped[count_at..count_at + 4].copy_from_slice(&2u32.to_le_bytes());
        swapped.extend_from_slice(&4u32.to_le_bytes());
        swapped.extend_from_slice(b"0.md");
        swapped.extend_from_slice(&[0; 48]);
        let digest = Sha256::digest(&swapped);
        swapped.extend_from_slice(&digest);
        assert!(decode(&swapped, WS).is_none());
        // A count the bytes cannot hold, with a valid digest.
        let mut inflated = encoded[..encoded.len() - 32].to_vec();
        inflated[count_at..count_at + 4].copy_from_slice(&u32::MAX.to_le_bytes());
        let digest = Sha256::digest(&inflated);
        inflated.extend_from_slice(&digest);
        assert!(decode(&inflated, WS).is_none());
    }

    #[test]
    fn persisting_drops_secrets_narrowed_unpaired_and_sentinel_entries() {
        let narrowed = |path: &str| path.starts_with("private/");
        let hints = persistable_hints(
            [
                entry("kept.md", 4, 10, &sha_hex(b"kept")),
                entry(".env", 9, 10, &sha_hex(b"TOKEN=abc")),
                entry("config/.env.local", 9, 10, &sha_hex(b"TOKEN=abc")),
                entry("deploy/prod.env", 3, 10, &sha_hex(b"key")),
                entry("private/journal.md", 4, 10, &sha_hex(b"diary")),
                entry("unpaired.md", 4, 0, &sha_hex(b"none")),
                entry("negative.md", 4, -5, &sha_hex(b"none")),
                entry(
                    "sentinel.md",
                    4,
                    10,
                    dohc_engine_domain::SECRET_SEED_SENTINEL_SHA,
                ),
                entry("held.md", 4, 10, "held-retry"),
                entry("upper.md", 4, 10, &sha_hex(b"kept").to_uppercase()),
                entry(".dohc/engine/engine.db", 4, 10, &sha_hex(b"db")),
            ],
            narrowed,
        );
        let paths: Vec<_> = hints.entries.keys().map(String::as_str).collect();
        assert_eq!(paths, ["kept.md"]);
    }

    #[test]
    fn a_seed_reuses_an_mtime_only_for_its_exact_head() {
        let hints = persistable_hints(
            [
                entry("note.md", 5, 1_234, &sha_hex(b"hello")),
                entry("zero.md", 5, 0, &sha_hex(b"hello")),
            ],
            |_| false,
        );
        let sha = sha_hex(b"hello");
        // Match.
        assert_eq!(hints.seed_mtime_ms("note.md", 5, &sha), 1_234);
        // Hash mismatch.
        assert_eq!(hints.seed_mtime_ms("note.md", 5, &sha_hex(b"world")), 0);
        // Size mismatch.
        assert_eq!(hints.seed_mtime_ms("note.md", 6, &sha), 0);
        // Never paired.
        assert_eq!(hints.seed_mtime_ms("zero.md", 5, &sha), 0);
        // No hint.
        assert_eq!(hints.seed_mtime_ms("other.md", 5, &sha), 0);
        // Seed sentinels never decode.
        assert_eq!(
            hints.seed_mtime_ms("note.md", 5, dohc_engine_domain::SECRET_SEED_SENTINEL_SHA),
            0
        );
        assert_eq!(
            hints.seed_mtime_ms("note.md", 5, "policy-narrowed-reoffer"),
            0
        );

        // A hint for a secret path, even one planted in the file, never
        // applies.
        let mut planted = BTreeMap::new();
        let secret_sha: [u8; 32] = Sha256::digest(b"TOKEN=abc").into();
        planted.insert(
            ".env".to_owned(),
            StatHint {
                size: 9,
                mtime_ms: 99,
                sha256: secret_sha,
            },
        );
        planted.insert(
            "zero.md".to_owned(),
            StatHint {
                size: 5,
                mtime_ms: 0,
                sha256: Sha256::digest(b"hello").into(),
            },
        );
        let planted = decode(&encode(WS, &StatHints { entries: planted }).unwrap(), WS).unwrap();
        assert_eq!(planted.seed_mtime_ms(".env", 9, &sha_hex(b"TOKEN=abc")), 0);
        assert_eq!(planted.seed_mtime_ms("zero.md", 5, &sha), 0);
    }

    #[test]
    fn the_sidecar_round_trips_through_the_store_folder() {
        let scratch = ScratchDir::new().unwrap();
        let folder = store_folder(&scratch);
        assert_eq!(read_stat_hints(&folder, WS), (StatHints::default(), None));
        let encoded = encode(WS, &sample()).unwrap();
        write_stat_hints(&folder, &encoded).unwrap();
        let (hints, digest) = read_stat_hints(&folder, WS);
        assert_eq!(hints, sample());
        assert_eq!(digest, digest_of(&encoded));
        assert!(!folder.join(STAT_HINTS_PENDING_NAME).exists());
        // A rewrite replaces it, and a stale pending file does not block it.
        std::fs::write(folder.join(STAT_HINTS_PENDING_NAME), b"torn").unwrap();
        let empty = encode(WS, &StatHints::default()).unwrap();
        write_stat_hints(&folder, &empty).unwrap();
        assert!(read_stat_hints(&folder, WS).0.is_empty());
        assert!(!folder.join(STAT_HINTS_PENDING_NAME).exists());
        // The floor keeps both names out of capture.
        for name in [STAT_HINTS_FILE_NAME, STAT_HINTS_PENDING_NAME] {
            assert!(dohc_engine_files::floor::is_excluded_file(&format!(
                ".dohc/engine/{name}"
            )));
        }
    }

    #[test]
    fn damaged_foreign_or_oversized_files_read_as_no_hints() {
        let scratch = ScratchDir::new().unwrap();
        let folder = store_folder(&scratch);
        let path = folder.join(STAT_HINTS_FILE_NAME);
        let encoded = encode(WS, &sample()).unwrap();
        std::fs::write(&path, &encoded[..encoded.len() - 1]).unwrap();
        assert_eq!(read_stat_hints(&folder, WS), (StatHints::default(), None));
        std::fs::write(&path, &encoded).unwrap();
        assert_eq!(
            read_stat_hints(&folder, "other"),
            (StatHints::default(), None)
        );
        // Past the bound: refused from its length, without reading it whole.
        let file = std::fs::File::create(&path).unwrap();
        file.set_len(MAX_STAT_HINTS_FILE_BYTES + 1).unwrap();
        drop(file);
        assert_eq!(read_stat_hints(&folder, WS), (StatHints::default(), None));
        // A folder where the file should be.
        std::fs::remove_file(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert_eq!(read_stat_hints(&folder, WS), (StatHints::default(), None));
        assert!(write_stat_hints(&folder, &encoded).is_err());
        assert!(!folder.join(STAT_HINTS_PENDING_NAME).exists());
    }

    #[cfg(any(unix, windows))]
    fn link_file(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        return std::os::unix::fs::symlink(target, link).is_ok();
        #[cfg(windows)]
        return std::os::windows::fs::symlink_file(target, link).is_ok();
    }

    #[cfg(any(unix, windows))]
    fn link_dir(target: &Path, link: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, link).unwrap();
        #[cfg(windows)]
        {
            let made = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output()
                .unwrap();
            assert!(made.status.success(), "{made:?}");
        }
    }

    /// A link at the file is never followed to read hints, and a write
    /// replaces the link instead of writing through it.
    #[cfg(any(unix, windows))]
    #[test]
    fn a_linked_sidecar_is_never_followed() {
        let scratch = ScratchDir::new().unwrap();
        let folder = store_folder(&scratch);
        let elsewhere = scratch.path().join("elsewhere.bin");
        let encoded = encode(WS, &sample()).unwrap();
        std::fs::write(&elsewhere, &encoded).unwrap();
        if !link_file(&elsewhere, &folder.join(STAT_HINTS_FILE_NAME)) {
            // Windows without the symlink privilege: nothing to test.
            eprintln!("skipped: this account cannot create file symlinks");
            return;
        }
        assert_eq!(read_stat_hints(&folder, WS), (StatHints::default(), None));
        let empty = encode(WS, &StatHints::default()).unwrap();
        write_stat_hints(&folder, &empty).unwrap();
        assert_eq!(std::fs::read(&elsewhere).unwrap(), encoded);
        let metadata = std::fs::symlink_metadata(folder.join(STAT_HINTS_FILE_NAME)).unwrap();
        assert!(metadata.file_type().is_file());
    }

    /// A link put at `.dohc` or at the store's folder sends its path into
    /// another tree. Neither a read nor a write goes there.
    #[cfg(any(unix, windows))]
    #[test]
    fn a_linked_store_folder_is_refused() {
        for linked in [".dohc", ".dohc/engine"] {
            let scratch = ScratchDir::new().unwrap();
            let root = scratch.path();
            let folder = store_folder(&scratch);
            let other = root.join("elsewhere").join("engine");
            std::fs::create_dir_all(&other).unwrap();
            let encoded = encode(WS, &sample()).unwrap();
            std::fs::write(other.join(STAT_HINTS_FILE_NAME), &encoded).unwrap();
            std::fs::rename(root.join(".dohc"), root.join("moved")).unwrap();
            if linked == ".dohc" {
                link_dir(&root.join("elsewhere"), &root.join(".dohc"));
            } else {
                std::fs::create_dir(root.join(".dohc")).unwrap();
                link_dir(&other, &folder);
            }
            assert_eq!(
                read_stat_hints(&folder, WS),
                (StatHints::default(), None),
                "{linked}"
            );
            let empty = encode(WS, &StatHints::default()).unwrap();
            assert!(write_stat_hints(&folder, &empty).is_err(), "{linked}");
            assert_eq!(
                std::fs::read(other.join(STAT_HINTS_FILE_NAME)).unwrap(),
                encoded,
                "{linked}"
            );
            assert!(!other.join(STAT_HINTS_PENDING_NAME).exists(), "{linked}");
        }
    }
}
