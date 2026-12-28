//! Independent evidence for the original a checked pull moves aside.
//! No record in the rebuildable database can grant access to a draft.
use super::*;
use dohc_windows_files::PullFile;
use serde::{Deserialize, Serialize};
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
    dohc_windows_files::write_private_record(path, bytes).map_err(|_| refuse())
}

// A hard shutdown can leave an unpublished temporary record. It cannot
// authorize a move, a return or a deletion. Unknown names still block.
fn temporary_record(name: &str) -> bool {
    name.strip_prefix(".dohc-record-")
        .and_then(|id| id.strip_suffix(".tmp"))
        .is_some_and(|id| is_hex(id, 16))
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
        Self::load_as(dir, nonce, "draft")
    }
    fn load_as(dir: &Path, nonce: &str, suffix: &str) -> Result<Option<Self>> {
        if !is_hex(nonce, 32) {
            return Err(refuse());
        }
        let Some(bytes) = read(&dir.join(format!("{nonce}.{suffix}")))? else {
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
        self.compact()
    }

    // Leave the terminal digest. Remove the name, permissions and intermediate
    // markers only after both the outcome and index cleanup have committed.
    fn compact(&self) -> Result<()> {
        use dohc_windows_files::in_place::remove_if_unchanged;
        if !self.ended()? || entry_exists(&self.staged())? {
            return Err(refuse());
        }
        for phase in ["placing", "returning", "settling", "discarding", "kept"] {
            if self.has(phase)?
                && !remove_if_unchanged(&self.phase(phase), self.id.as_bytes())
                    .map_err(|_| refuse())?
            {
                return Err(refuse());
            }
        }
        let path = self.phase("draft");
        let data = read(&path)?.ok_or_else(refuse)?;
        if hex_sha256(&data) != self.id
            || !remove_if_unchanged(&path, &data).map_err(|_| refuse())?
        {
            return Err(refuse());
        }
        Ok(())
    }
}

fn pin(root: &Path, entry: &Path) -> Result<SecretParentGuard> {
    SecretParentGuard::open_existing(root, entry, entry.parent().ok_or_else(refuse)?)?
        .ok_or_else(refuse)
}

fn hold(dir: &Path) -> Result<std::fs::File> {
    dohc_windows_files::hold_private_draft_dir(dir).map_err(|_| refuse())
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
    // The intent name proves no permission change or move could have started.
    // Commit the journal first, then exclusively rename that same witness.
    // A retry can run before Notices without stranding an earlier intent.
    let intent = dir.join(format!("{nonce}.intent"));
    write_once(&intent, &data)?;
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
    move_exclusively(&intent, &dir.join(format!("{nonce}.draft")), None)?;
    let incident = Incident::load(&dir, &nonce)?.ok_or_else(refuse)?;
    if incident.id != hex_sha256(&data) {
        return Err(refuse());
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
            || self.has("kept")?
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
    if let Some(intent) = Incident::load_as(dir, nonce, "intent")? {
        if intent.job() != row.job_id
            || intent.original.workspace != row.workspace_id
            || intent.original.path != row.target_path
            || intent.original.staged != row.displaced_name
        {
            return Err(refuse());
        }
        intent.cancel_unstarted(store, now_ms, &binding(store)?)?;
        return Ok(false);
    }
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
    if !entry_exists(&staged)? {
        for state in ["returned", "settled", "discarded"] {
            if item.has(state)? {
                item.complete(store, id, now_ms, state)?;
                return Ok(false);
            }
        }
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
        let target = resolve_target(root, &w.path)?;
        let _parent = pin(root, &target)?;
        let source = PullFile::open(&target).map_err(|_| refuse())?;
        // Before the move a person may have saved again. Never restore old
        // permissions onto a replacement or discard the user's newer bytes.
        if source.identity() != w.file_id
            || (item.has("returning")? && digest(source.file())? != w.sha256)
        {
            return Err(refuse());
        }
        // A crash can fall between restoration and the terminal marker.
        if source.dacl().map_err(|_| refuse())? != w.dacl {
            source.check_private().map_err(|_| refuse())?;
            source.restore_at(&target, &w.dacl).map_err(|_| refuse())?;
        }
        item.complete(store, id, now_ms, "returned")?;
        return Ok(false);
    }
    if row.state == DisplacementState::Kept {
        // The exact file remains available for a fresh user decision.
        return Ok(true);
    }
    if item.has("discarding")?
        || item.has("discarded")?
        || item.has("returned")?
        || item.has("settled")?
    {
        return Err(refuse());
    }
    let target = resolve_target(root, &w.path)?;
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

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub id: String,
    pub path: String,
    pub kept_at_ms: i64,
    pub bytes: u64,
}

#[derive(Serialize, Default)]
pub struct Inventory {
    pub drafts: Vec<Draft>,
    pub blocked: bool,
}

impl Incident {
    fn job(&self) -> String {
        format!(
            "pull-original_{}_{}",
            self.original.stamp, self.original.nonce
        )
    }

    fn key(&self) -> String {
        format!("{}.{}", self.original.nonce, self.id)
    }

    fn authorized(&self, workspace: &str, binding: &str, proof: &str) -> bool {
        self.original.workspace == workspace
            && self.original.binding == binding
            && is_hex(proof, 64)
            && hex_sha256(proof.as_bytes())[..32] == self.original.stamp
    }

    fn ended(&self) -> Result<bool> {
        Ok(self.has("returned")? || self.has("settled")? || self.has("discarded")?)
    }

    fn locked(&self) -> Result<PullFile> {
        // An interrupted deletion leaves the exact original recoverable.
        // Opening it again does not authorize a retry of that deletion.
        if self.ended()? {
            return Err(refuse());
        }
        let file = PullFile::open(&self.staged()).map_err(|_| refuse())?;
        self.verify(&file)?;
        Ok(file)
    }

    // Only the atomic rename from .intent to .draft permits touching the
    // original. A remaining intent can be retired without accessing its path.
    fn cancel_unstarted(&self, store: &EngineStore, now: i64, binding: &str) -> Result<()> {
        if self.original.binding != binding || entry_exists(&self.staged())? {
            return Err(refuse());
        }
        for phase in [
            "draft",
            "placing",
            "returning",
            "returned",
            "kept",
            "settling",
            "settled",
            "discarding",
            "discarded",
        ] {
            if entry_exists(&self.phase(phase))? {
                return Err(refuse());
            }
        }
        let path = self.phase("intent");
        let data = read(&path)?.ok_or_else(refuse)?;
        if hex_sha256(&data) != self.id {
            return Err(refuse());
        }
        self.retire_rows(store, now)?;
        if !dohc_windows_files::in_place::remove_if_unchanged(&path, &data).map_err(|_| refuse())? {
            return Err(refuse());
        }
        Ok(())
    }

    fn review(
        &self,
        store: &EngineStore,
        workspace: &str,
        binding: &str,
        proof: Option<&str>,
        now: i64,
        present: bool,
    ) -> Result<Option<Draft>> {
        let w = &self.original;
        if w.workspace != workspace || w.binding != binding {
            return Err(refuse());
        }
        for phase in ["placing", "returning", "discarding", "settling", "kept"] {
            self.has(phase)?;
        }
        if !present && (self.has("discarding")? || self.has("settling")?) && !self.ended()? {
            self.record(if self.has("discarding")? {
                "discarded"
            } else {
                "settled"
            })?;
        }
        if self.ended()? {
            if present {
                return Err(refuse());
            } else {
                self.retire_rows(store, now)?;
                self.compact()?;
            }
            return Ok(None);
        }
        if !present
            || !self.authorized(workspace, binding, proof.unwrap_or_default())
            || self.locked().is_err()
        {
            return Err(refuse());
        }
        // Rowless originals cannot prove a safe return. Make their
        // keep-only status durable before offering either action.
        self.record("kept")?;
        Ok(Some(Draft {
            id: self.key(),
            path: w.path.clone(),
            kept_at_ms: w.at_ms,
            bytes: w.size,
        }))
    }

    fn retire_rows(&self, store: &EngineStore, now: i64) -> Result<()> {
        for row in store.list_displacements_for_job(&self.job())? {
            if row.displaced_name != self.original.staged {
                return Err(refuse());
            }
            store.resolve_displacement(
                row.displacement_id,
                DisplacementResolution::Discard,
                None,
                now,
            )?;
        }
        Ok(())
    }
}

/// Independent records survive loss of the index. Never adopt an unknown
/// file, or expose its name to a different account.
pub fn inventory(
    store: &EngineStore,
    root: &Path,
    workspace: &str,
    proof: Option<&str>,
    now: i64,
) -> Result<Inventory> {
    let root = std::fs::canonicalize(root).map_err(|_| refuse())?;
    let dir = private_pull_dir(store.database_path(), &root, false)?;
    let mut inventory = Inventory::default();
    let mut pending: std::collections::HashSet<_> = store
        .list_kept_displacements(workspace)?
        .into_iter()
        .chain(store.list_unsettled_displacements()?)
        .filter(|row| is_private_pull(&row.job_id))
        .map(|row| row.displaced_name)
        .collect();
    if !entry_exists(&dir)? {
        inventory.blocked = !pending.is_empty();
        return Ok(inventory);
    }
    let _held = hold(&dir)?;
    let binding = binding(store)?;
    let mut names = std::collections::HashSet::new();
    for entry in std::fs::read_dir(&dir).map_err(|_| refuse())? {
        names.insert(
            entry
                .map_err(|_| refuse())?
                .file_name()
                .into_string()
                .map_err(|_| refuse())?,
        );
    }
    let intents: Vec<_> = names
        .iter()
        .filter_map(|n| n.strip_suffix(".intent").map(String::from))
        .collect();
    for nonce in intents {
        if let Ok(Some(intent)) = Incident::load_as(&dir, &nonce, "intent")
            && intent.original.workspace == workspace
            && intent.cancel_unstarted(store, now, &binding).is_ok()
        {
            names.remove(&format!("{nonce}.intent"));
            pending.remove(&intent.original.staged);
        } else {
            inventory.blocked = true;
        }
    }
    let nonces: Vec<_> = names
        .iter()
        .filter_map(|name| name.strip_suffix(".draft").map(String::from))
        .collect();
    for nonce in nonces {
        let Ok(Some(item)) = Incident::load(&dir, &nonce) else {
            inventory.blocked = true;
            continue;
        };
        let w = &item.original;
        names.remove(&format!("{nonce}.draft"));
        for phase in [
            "placing",
            "returning",
            "returned",
            "settling",
            "settled",
            "kept",
            "discarding",
            "discarded",
        ] {
            names.remove(&format!("{nonce}.{phase}"));
        }
        let present = names.remove(&w.staged);
        pending.remove(&w.staged);
        // A damaged incident blocks removal but cannot hide unrelated drafts.
        match item.review(store, workspace, &binding, proof, now, present) {
            Ok(Some(draft)) => inventory.drafts.push(draft),
            Ok(None) => {}
            Err(_) => inventory.blocked = true,
        }
    }
    // Compact terminal markers grant no authority. An extra staged file
    // or a surviving row still blocks removal independently of a marker.
    inventory.blocked |= !pending.is_empty()
        || names.iter().any(|name| {
            !temporary_record(name)
                && !name.split_once('.').is_some_and(|(nonce, phase)| {
                    is_hex(nonce, 32) && matches!(phase, "returned" | "discarded" | "settled")
                })
        });
    inventory.drafts.sort_by_key(|entry| entry.kept_at_ms);
    Ok(inventory)
}

/// Verify the desktop's list without opening the database it needs to rebuild.
/// Only a digest leaves the process. No filenames, owner evidence or new grants.
pub fn verified_versions(root: &Path) -> Result<String> {
    let root = std::fs::canonicalize(root).map_err(|_| refuse())?;
    let dir = root.join(PRIVATE_PULL_DIR);
    ensure_target_symlink_free(&root, &dir)?;
    let _held = hold(&dir)?;
    let mut versions = Vec::new();
    for entry in std::fs::read_dir(&dir).map_err(|_| refuse())? {
        let name = entry.map_err(|_| refuse())?.file_name();
        let Some(nonce) = name.to_str().ok_or_else(refuse)?.strip_suffix(".draft") else {
            continue;
        };
        let item = Incident::load(&dir, nonce)?.ok_or_else(refuse)?;
        if entry_exists(&item.staged())? {
            let _original = item.locked()?;
            versions.push(item.key());
        } else if !item.ended()? && !item.has("discarding")? && !item.has("settling")? {
            return Err(refuse());
        }
    }
    versions.sort_unstable();
    Ok(hex_sha256(versions.join("\n").as_bytes()))
}

pub struct PreparedDraft {
    export: dohc_windows_files::DraftExport,
    source: PullFile,
    _held: std::fs::File,
}

impl PreparedDraft {
    pub fn commit(self) -> Result<()> {
        self.source.check_private().map_err(|_| refuse())?;
        self.export.commit().map_err(|_| refuse())
    }
}

pub enum Action {
    Prepare(PathBuf),
    Discard(i64),
}

pub fn act(
    store: &EngineStore,
    root: &Path,
    workspace: &str,
    proof: &str,
    id: &str,
    action: Action,
) -> Result<Option<PreparedDraft>> {
    let root = std::fs::canonicalize(root).map_err(|_| refuse())?;
    let dir = private_pull_dir(store.database_path(), &root, false)?;
    let held = hold(&dir)?;
    let (nonce, _) = id.split_once('.').ok_or_else(refuse)?;
    let item = Incident::load(&dir, nonce)?.ok_or_else(refuse)?;
    if item.key() != id
        || !item.authorized(workspace, &binding(store)?, proof)
        || !item.has("kept")?
    {
        return Err(refuse());
    }
    let file = item.locked()?;
    match action {
        Action::Prepare(path) => {
            use std::io::Seek;
            file.file().rewind().map_err(|_| refuse())?;
            let export = dohc_windows_files::DraftExport::prepare(file.file(), &path)
                .map_err(|_| refuse())?;
            Ok(Some(PreparedDraft {
                export,
                source: file,
                _held: held,
            }))
        }
        Action::Discard(now) => {
            item.record("discarding")?;
            file.discard().map_err(|_| refuse())?;
            if entry_exists(&item.staged())? {
                return Err(refuse());
            }
            item.record("discarded")?;
            item.retire_rows(store, now)?;
            item.compact()?;
            Ok(None)
        }
    }
}
