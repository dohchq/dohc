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
//!   root, and the whole file is ignored, so the next scan reads every file
//!   again. When the root's identity cannot be read, the file is written with
//!   no root and no entries.
//! * It keeps the entries the stat hints keep that have an identity, and files
//!   no scan read, with no mtime and a zero hash: ordinary content, never a
//!   secret or narrowed path. Reads and writes are
//!   best effort under a size bound, a link is refused, and a write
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
    is_tracked, may_persist, read_sidecar, write_sidecar,
};
use dohc_engine_files::{
    CaptureOp, FileIdentity, IngestReason, ReconcilePlan, StatHintEntry, StatHintSnapshot,
};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::path::Path;

/// The cache's name in the store's folder.
pub(crate) const FILE_IDS_FILE_NAME: &str = "capture-file-ids";
/// The in-progress write, replaced by the next write that finds it.
const FILE_IDS_PENDING_NAME: &str = "capture-file-ids.pending";
const MAGIC: &[u8; 8] = b"DOHCFID\0";
const FORMAT_VERSION: u32 = 1;
/// Room for every file whose stat hint fits in that file: about 645,000 at
/// most, each 25 bytes longer here. A file left out is read at every open.
const MAX_FILE_IDS_FILE_BYTES: u64 = 48 * 1024 * 1024;
const _: () = assert!(
    MAX_STAT_HINTS_FILE_BYTES + (MAX_STAT_HINTS_FILE_BYTES / 52 + 1) * IDENTITY_BYTES as u64
        <= MAX_FILE_IDS_FILE_BYTES
);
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

/// What a scan saw of the paths capture tracks that its manifest doesn't say.
#[derive(Default)]
pub(crate) struct Observed {
    /// The file each changed path names now.
    found: BTreeMap<String, FileIdentity>,
    /// Paths that are gone or were not seen, or changed to a file it couldn't
    /// tell.
    unknown: HashSet<String>,
}

impl Observed {
    pub(crate) fn by(plan: &ReconcilePlan) -> Self {
        let mut observed = Self {
            found: BTreeMap::new(),
            unknown: plan.unconfirmed_removed.iter().cloned().collect(),
        };
        for op in &plan.ops {
            let path = op.path();
            match (op, plan.file_identities.get(path)) {
                (
                    CaptureOp::Ingest {
                        reason: IngestReason::Added,
                        ..
                    },
                    _,
                ) => {}
                (CaptureOp::Ingest { .. }, Some(identity)) => {
                    observed.found.insert(path.to_owned(), *identity);
                }
                _ => {
                    observed.unknown.insert(path.to_owned());
                }
            }
        }
        observed
    }
}

impl FileIds {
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

    /// Which file `path` named at capture's last look, whatever that file held.
    /// It can tell where a file past the size History keeps went while dohc
    /// was closed, and nothing about its bytes.
    pub(crate) fn last_identity(&self, path: &str) -> Option<FileIdentity> {
        self.entries.get(path).map(|remembered| remembered.identity)
    }

    /// The identities in a look that stays in memory, protected files' too,
    /// for [`Self::last_identity`] only.
    pub(crate) fn in_memory(look: &StatHintSnapshot) -> Self {
        let entries = look.entries.iter().chain(&look.unread);
        let entries = entries.filter_map(|entry| {
            let remembered = RememberedFile {
                size: entry.size,
                mtime_ms: 0,
                sha256: [0; 32],
                identity: entry.file_identity?,
            };
            Some((entry.path.clone(), remembered))
        });
        Self {
            entries: entries.collect(),
        }
    }

    /// Add which file a scan observed at each path whose change isn't recorded.
    /// With some `recorded`, that is each path these still list: a recorded one
    /// has the same file here, or isn't listed once its bytes changed.
    pub(crate) fn add_observed(&mut self, observed: &Observed, recorded: bool) {
        if recorded {
            for (path, identity) in &observed.found {
                if let Some(entry) = self.entries.get_mut(path) {
                    entry.identity = *identity;
                }
            }
            return;
        }
        for (path, identity) in &observed.found {
            let remembered = RememberedFile {
                size: 0,
                mtime_ms: 0,
                sha256: [0; 32],
                identity: *identity,
            };
            self.entries.insert(path.clone(), remembered);
        }
        // A file that took another's path is that path's from now on, as when
        // this is recorded. Any other stays with the path it had, so that
        // one's history follows it.
        let known = |path: &String| !observed.unknown.contains(path);
        let seen = self.entries.iter().filter(|(path, _)| known(path));
        let seen: HashSet<_> = seen.map(|(_, entry)| entry.identity).collect();
        self.entries
            .retain(|path, entry| known(path) || !seen.contains(&entry.identity));
    }
}

/// The identities worth persisting: each entry the stat hints keep that
/// has an identity, and each `unread` file, for [`FileIds::last_identity`].
pub(crate) fn persistable_file_ids(
    entries: &[StatHintEntry],
    unread: &[StatHintEntry],
    narrowed: impl Fn(&str) -> bool,
) -> FileIds {
    let unread = unread
        .iter()
        .filter(|entry| may_persist(&entry.path, &narrowed))
        .filter_map(|entry| {
            Some((
                entry.path.clone(),
                RememberedFile {
                    size: entry.size,
                    mtime_ms: 0,
                    sha256: [0; 32],
                    identity: entry.file_identity?,
                },
            ))
        });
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
        .chain(unread)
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
        if total_len > MAX_FILE_IDS_FILE_BYTES {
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
    if bytes.len() as u64 > MAX_FILE_IDS_FILE_BYTES {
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
    if take_identity(&mut reader)?.is_none_or(|saved| saved.replaced_by(root)) {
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
    match read_sidecar(store_folder, FILE_IDS_FILE_NAME, MAX_FILE_IDS_FILE_BYTES) {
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
        MAX_FILE_IDS_FILE_BYTES,
    )
}
