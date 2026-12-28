//! Independent evidence for the original a checked pull moves aside.
//! No record in the rebuildable database can grant access to a draft.
use super::*;
use dohc_windows_files::PullFile;
use serde::{Deserialize, Serialize};
use std::io::Write;
use std::os::windows::fs::OpenOptionsExt;

type Result<T> = std::result::Result<T, MaterializeError>;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Witness {
    workspace: String,
    binding: String,
    stamp: String,
    nonce: String,
    path: String,
    staged: String,
    file_id: String,
    dacl: String,
    size: u64,
    sha256: String,
    at_ms: i64,
    rescue: bool,
}

fn refuse() -> MaterializeError {
    MaterializeError::RecoveryUnavailable
}

fn is_hex(value: &str, n: usize) -> bool {
    value.len() == n && value.bytes().all(|c| matches!(c,b'0'..=b'9'|b'a'..=b'f'))
}

fn digest(file: &std::fs::File) -> Result<String> {
    use sha2::{Digest, Sha256};
    use std::io::Seek;
    let mut input = file;
    input.rewind().map_err(|_| refuse())?;
    let mut hash = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    let mut size = 0;
    loop {
        let n = input.read(&mut buffer).map_err(|_| refuse())?;
        if n == 0 {
            break;
        }
        size += n;
        if size > MAX_MATERIALIZE_BYTES {
            return Err(refuse());
        }
        hash.update(&buffer[..n]);
    }
    Ok(dohc_engine_storage::hex(&hash.finalize()))
}

fn write_once(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut output = std::fs::File::options()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(path)
        .map_err(|_| refuse())?;
    output
        .write_all(bytes)
        .and_then(|()| output.sync_all())
        .map_err(|_| refuse())
}

fn read(path: &Path) -> Result<Option<Vec<u8>>> {
    let input = match std::fs::File::options()
        .read(true)
        .share_mode(1)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
    {
        Ok(input) => input,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(refuse()),
    };
    let meta = input.metadata().map_err(|_| refuse())?;
    if !meta.is_file()
        || metadata_is_reparse_point(&meta)
        || meta.len() > 1024 * 1024
        || crate::identity::link_count(&input) != Some(1)
    {
        return Err(refuse());
    }
    let mut bytes = Vec::new();
    input
        .take(meta.len())
        .read_to_end(&mut bytes)
        .map_err(|_| refuse())?;
    Ok(Some(bytes))
}

fn binding(store: &EngineStore) -> Result<String> {
    let value = store.draft_binding()?;
    #[cfg(test)]
    if value.is_none() {
        return Ok("0".repeat(64));
    }
    value.ok_or_else(refuse)
}

struct Incident {
    dir: PathBuf,
    original: Witness,
    id: String,
}
impl Incident {
    fn load(dir: &Path, nonce: &str) -> Result<Option<Self>> {
        if !is_hex(nonce, 32) {
            return Err(refuse());
        }
        let Some(bytes) = read(&dir.join(format!("{nonce}.draft")))? else {
            return Ok(None);
        };
        let original: Witness = serde_json::from_slice(&bytes).map_err(|_| refuse())?;
        if original.nonce != nonce
            || !is_hex(&original.stamp, 32)
            || !is_hex(&original.sha256, 64)
            || original.staged
                != staged_name(&format!("pull-original_{}_{nonce}", original.stamp), 0)
            || classify_engine_file_path(&original.path) != PathClassification::Tracked
        {
            return Err(refuse());
        }
        Ok(Some(Self {
            dir: dir.into(),
            original,
            id: hex_sha256(&bytes),
        }))
    }

    fn phase(&self, state: &str) -> PathBuf {
        self.dir.join(format!("{}.{state}", self.original.nonce))
    }
    fn has(&self, state: &str) -> Result<bool> {
        match read(&self.phase(state))? {
            Some(value) if value == self.id.as_bytes() => Ok(true),
            Some(_) => Err(refuse()),
            None => Ok(false),
        }
    }
    fn record(&self, state: &str) -> Result<()> {
        if !self.has(state)? {
            write_once(&self.phase(state), self.id.as_bytes())?;
        }
        Ok(())
    }
    fn verify(&self, file: &PullFile) -> Result<()> {
        let w = &self.original;
        if file.identity() != w.file_id
            || file.file().metadata().map_err(|_| refuse())?.len() != w.size
            || digest(file.file())? != w.sha256
        {
            return Err(refuse());
        }
        file.check_private().map_err(|_| refuse())
    }

    fn staged(&self) -> PathBuf {
        self.dir.join(&self.original.staged)
    }

    fn complete(&self, store: &EngineStore, row: i64, now_ms: i64, state: &str) -> Result<()> {
        self.record(state)?;
        store.resolve_displacement(row, DisplacementResolution::Discard, None, now_ms)?;
        Ok(())
    }
}

fn pin(root: &Path, entry: &Path) -> Result<SecretParentGuard> {
    SecretParentGuard::open_existing(root, entry, entry.parent().ok_or_else(refuse)?)?
        .ok_or_else(refuse)
}

fn hold(dir: &Path) -> Result<std::fs::File> {
    dohc_windows_files::hold_staging_dir(dir)
        .map_err(|_| refuse())?
        .ok_or_else(refuse)
}

pub(super) fn stage(
    store: &EngineStore,
    root: &Path,
    job: &MaterializationJob,
    original: &PullOriginal,
    options: &MaterializeOptions<'_>,
    tmp: &Path,
) -> Result<JobOutcome> {
    let target = resolve_target(root, &job.target_path)?;
    let _parent = pin(root, &target)?;
    let dir = private_pull_dir(store.database_path(), root, true)?;
    let _held = hold(&dir)?;
    let file = PullFile::open(&target).map_err(|err| terminal_lock_classification(err, &target))?;
    let sha = digest(file.file())?;
    if sha != original.sha256 {
        return Err(MaterializeError::StaleTarget);
    }
    let size = file.file().metadata().map_err(|_| refuse())?.len();
    let rescue = original.rescue
        || (size != 0
            && !store.holds_whole_content(&sha, size > MAX_ORDINARY_FILE_BYTES as u64)?);
    let stamp = original
        .stamp
        .as_deref()
        .filter(|s| is_hex(s, 32))
        .ok_or_else(refuse)?;
    let mut random = [0u8; 16];
    getrandom::fill(&mut random).map_err(|_| refuse())?;
    let nonce = dohc_engine_storage::hex(&random);
    let job_id = format!("pull-original_{stamp}_{nonce}");
    let name = staged_name(&job_id, 0);
    let mut actual = PathBuf::from(&job.target_path);
    if let Some(leaf) = other_leaf_spelling(&target) {
        actual.set_file_name(leaf);
    }
    let path = actual.to_string_lossy().replace('\\', "/");
    let w = Witness {
        workspace: job.workspace_id.clone(),
        binding: binding(store)?,
        stamp: stamp.to_owned(),
        path: path.clone(),
        staged: name.clone(),
        file_id: file.identity().to_owned(),
        dacl: file.dacl().map_err(|_| refuse())?,
        size,
        sha256: sha.clone(),
        at_ms: options.now_ms,
        nonce: nonce.clone(),
        rescue,
    };
    let data = serde_json::to_vec(&w).map_err(|_| refuse())?;
    write_once(&dir.join(format!("{nonce}.draft")), &data)?;
    let incident = Incident::load(&dir, &nonce)?.ok_or_else(refuse)?;
    if incident.id != hex_sha256(&data) {
        return Err(refuse());
    }
    let moved = Moved::open(
        store,
        DisplacementSpec {
            job_id,
            workspace_id: job.workspace_id.clone(),
            target_path: path,
            displaced_name: name,
            expected_sha256: String::new(),
            content_sha256: None,
            now_ms: options.now_ms,
        },
        &dir,
    )?;
    if should_crash(
        options.faults,
        FaultPoint::MaterializeAfterDisplacementJournal,
    ) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterDisplacementJournal,
        ));
    }
    file.restrict().map_err(|_| refuse())?;
    file.move_to(&moved.path).map_err(|_| refuse())?;
    if should_crash(
        options.faults,
        FaultPoint::MaterializeAfterDisplaceBeforePlace,
    ) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterDisplaceBeforePlace,
        ));
    }
    sync_staged(store, &dir, options.policy)?;
    incident.record("placing")?;
    if job.operation == MaterializationOperation::Write {
        move_exclusively(tmp, &target, None)?;
    } else if entry_exists(&target)? {
        return Err(MaterializeError::StaleTarget);
    }
    if should_crash(
        options.faults,
        FaultPoint::MaterializeAfterRenameBeforeComplete,
    ) {
        return Ok(JobOutcome::Crashed(
            FaultPoint::MaterializeAfterRenameBeforeComplete,
        ));
    }
    sync_parent_dir(store, target.parent(), options.policy)?;
    incident.finish(store, file, moved.displacement_id, options.now_ms)?;
    store.mark_materialization_complete(&job.job_id, options.now_ms)?;
    Ok(JobOutcome::Completed)
}

impl Incident {
    fn finish(&self, store: &EngineStore, file: PullFile, row: i64, now_ms: i64) -> Result<()> {
        file.check_private().map_err(|_| refuse())?;
        let w = &self.original;
        // A rebuilt store might no longer hold the earlier History entry.
        if w.rescue
            || (w.size != 0
                && !store
                    .holds_whole_content(&w.sha256, w.size > MAX_ORDINARY_FILE_BYTES as u64)?)
        {
            self.record("kept")?;
            store.resolve_displacement(
                row,
                DisplacementResolution::Keep {
                    displaced_sha256: Some(&w.sha256),
                },
                None,
                now_ms,
            )?;
        } else {
            self.record("settling")?;
            file.discard().map_err(|_| refuse())?;
            if entry_exists(&self.staged())? {
                return Err(refuse());
            }
            self.complete(store, row, now_ms, "settled")?;
        }
        Ok(())
    }
}

/// Only an intact pre-placement journal allows a return. An orphan stays
/// private even if someone moved the incoming file away before restarting.
pub(super) fn recover(
    store: &EngineStore,
    root: &Path,
    dir: &Path,
    row: &Displacement,
    now_ms: i64,
) -> Result<bool> {
    let _held = hold(dir)?;
    let (_, nonce) = row.job_id.rsplit_once('_').ok_or_else(refuse)?;
    let item = Incident::load(dir, nonce)?.ok_or_else(refuse)?;
    let w = &item.original;
    if row.displaced_name != w.staged
        || row.workspace_id != w.workspace
        || row.target_path != w.path
        || binding(store)? != w.binding
    {
        return Err(refuse());
    }
    let staged = item.staged();
    let id = row.displacement_id;
    let target = resolve_target(root, &w.path)?;
    if !entry_exists(&staged)? {
        if item.has("settling")? || item.has("discarding")? {
            item.complete(
                store,
                id,
                now_ms,
                if item.has("settling")? {
                    "settled"
                } else {
                    "discarded"
                },
            )?;
            return Ok(false);
        }
        if item.has("placing")? || item.has("kept")? {
            return Err(refuse());
        }
        let _parent = pin(root, &target)?;
        let source = PullFile::open(&target).map_err(|_| refuse())?;
        if source.identity() != w.file_id {
            return Err(refuse());
        }
        if item.has("returning")? {
            item.verify(&source)?;
        }
        source.restore_at(&target, &w.dacl).map_err(|_| refuse())?;
        item.complete(store, id, now_ms, "returned")?;
        return Ok(false);
    }
    if item.has("discarding")?
        || item.has("discarded")?
        || item.has("returned")?
        || item.has("settled")?
    {
        return Err(refuse());
    }
    let file = PullFile::open(&staged).map_err(|_| refuse())?;
    item.verify(&file)?;
    if !item.has("placing")? && !item.has("kept")? && !entry_exists(&target)? {
        let _parent = pin(root, &target)?;
        item.record("returning")?;
        file.move_to(&target).map_err(|_| refuse())?;
        file.restore_at(&target, &w.dacl).map_err(|_| refuse())?;
        item.complete(store, id, now_ms, "returned")?;
        return Ok(false);
    }
    item.finish(store, file, id, now_ms)?;
    Ok(true)
}
