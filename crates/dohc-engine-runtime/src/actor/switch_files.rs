//! The files that stop a version change, and the ones a change left unwritten.

use super::ActorHandle;
use super::history_operations::compared_file_kind;
use super::materialization::{SelfWriteRecorder, replay_for_fence, switch_job_matches_active};
use super::versions::{SwitchProjection, is_folder, load_projection_secret_key};
use crate::error::RuntimeError;
use dohc_engine_crypto::SecretDataKey;
use dohc_engine_domain::{
    MAX_SECRET_FILE_BYTES, SecretFileStore, VersionRecord, captures_large_file,
    get_active_version_in,
};
use dohc_engine_files::floor::path_collision_key;
use dohc_engine_files::policy::names_env_template;
use dohc_engine_files::{
    ChangeBlock, NoBackoff, PlacementHolds, PlannedChange, ProjectionProbe, ProjectionTargetKind,
    ProjectionTargetStamp, ProjectionTargetState, StdBackoff, Unsaveable,
};
use dohc_engine_storage::{
    EngineStore, JobStatus, MaterializationJob, MaterializationOperation, Preimage, StorageError,
    hex_sha256,
};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The text at the protected `path`, when History holds it, so that replacing
/// it loses nothing.
pub(super) fn recorded_secret_on_disk(
    store: &mut EngineStore,
    workspace_id: &str,
    root_dir: &Path,
    path: &str,
) -> Result<Option<Preimage>, RuntimeError> {
    let Ok(probe) = ProjectionProbe::new(root_dir) else {
        return Ok(None);
    };
    let ProjectionTargetState::Text { sha256 } = probe.probe(path, ProjectionTargetKind::Secret)
    else {
        return Ok(None);
    };
    let held = FileHistory::default().holds(store, workspace_id, &probe, path, true, &sha256)?;
    Ok(held.then_some(Preimage::Present(sha256)))
}

/// Why a file stops a version change. Nothing has changed when one does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum SwitchBlock {
    /// Another program has it open.
    Open,
    /// The file or its folder is read-only, or dohc lacks permission.
    Denied,
    /// History cannot hold what is there, in bytes.
    TooLarge { bytes: u64, limit: u64 },
    /// A link, a folder, or a protected file that is not text.
    Unsaveable,
    /// It changed outside dohc while its note is live, and waits for a person.
    HeldChange,
    /// Its text is in no History: it was saved after the scan.
    JustSaved,
    /// An earlier change still waits to be written there, for another reason.
    Unwritten,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockedFile {
    pub path: String,
    pub block: SwitchBlock,
}

/// What a file holds after a version change that could not write it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum LeftHolding {
    /// The text it had before.
    OldText,
    /// Text no History holds: it was saved during the change.
    NewEdit,
    /// Nothing. The file is missing, or a folder stands in its place.
    Nothing,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnwrittenFile {
    pub path: String,
    pub holds: LeftHolding,
}

/// What asking for a version did.
#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use = "a version change can be refused"]
pub enum VersionSwitch {
    /// The version is active. Each `unwritten` file does not show it yet.
    Active {
        version: VersionRecord,
        unwritten: Vec<UnwrittenFile>,
    },
    /// Nothing changed, because these files could not.
    Blocked(Vec<BlockedFile>),
}

impl VersionSwitch {
    /// The version, once every file shows it.
    pub fn complete(self) -> Option<VersionRecord> {
        match self {
            Self::Active { version, unwritten } if unwritten.is_empty() => Some(version),
            _ => None,
        }
    }
}

/// A file the planner left out because it could not read it or does not own
/// what is there, at a path the version change would write or delete.
pub(super) struct SkippedFile {
    pub(super) path: String,
    pub(super) operation: MaterializationOperation,
    /// How the planner read it, which sets how large it may be.
    pub(super) kind: ProjectionTargetKind,
    /// It exists but did not open.
    pub(super) unreadable: bool,
}

/// Compares the file at a path with what History holds. A protected file is
/// compared with its own History only, under each spelling of its path.
#[derive(Default)]
struct FileHistory {
    key: Option<SecretDataKey>,
}

impl FileHistory {
    fn secrets<'a>(
        &'a mut self,
        store: &'a mut EngineStore,
    ) -> Result<SecretFileStore<'a>, RuntimeError> {
        if self.key.is_none() {
            self.key = Some(load_projection_secret_key(store)?);
        }
        let key = self.key.as_ref().expect("secret key loaded");
        Ok(SecretFileStore::new(store, key))
    }

    /// Whether any version's History holds the bytes at `path`.
    fn holds(
        &mut self,
        store: &mut EngineStore,
        workspace_id: &str,
        probe: &ProjectionProbe,
        path: &str,
        secret: bool,
        sha256: &str,
    ) -> Result<bool, RuntimeError> {
        if !secret {
            return Ok(store.holds_content(sha256)?);
        }
        let ProjectionTargetStamp::File { byte_length, .. } = probe.stamp(path) else {
            return Ok(false);
        };
        let byte_length = usize::try_from(byte_length).unwrap_or(usize::MAX);
        let mut recorded = |store: &mut EngineStore, path: &str| {
            Ok::<_, RuntimeError>(self.secrets(store)?.secret_sha256_recorded(
                workspace_id,
                None,
                path,
                byte_length,
                sha256,
            )?)
        };
        if recorded(store, path)? {
            return Ok(true);
        }
        for spelling in other_secret_spellings(store, workspace_id, probe, path)? {
            if recorded(store, &spelling)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// Whether the disk already shows what `job` writes for `version_id`.
    fn shows(
        &mut self,
        store: &mut EngineStore,
        workspace_id: &str,
        version_id: &str,
        state: &ProjectionTargetState,
        job: &MaterializationJob,
    ) -> Result<bool, RuntimeError> {
        let sha256 = match (state, job.operation) {
            (ProjectionTargetState::Absent, MaterializationOperation::Delete) => return Ok(true),
            (
                ProjectionTargetState::Text { sha256 } | ProjectionTargetState::Binary { sha256 },
                MaterializationOperation::Write,
            ) => sha256,
            _ => return Ok(false),
        };
        if !is_secret_job(&job.job_id) {
            return Ok(sha256 == &job.content_sha256);
        }
        Ok(self
            .secrets(store)?
            .materialize_secret_file(workspace_id, version_id, &job.target_path)?
            .is_some_and(|text| &hex_sha256(text.as_bytes()) == sha256))
    }
}

/// The other spellings of `path` that protected History has for the same disk
/// entry, as when two versions differ only in the case of its name.
fn other_secret_spellings(
    store: &EngineStore,
    workspace_id: &str,
    probe: &ProjectionProbe,
    path: &str,
) -> Result<Vec<String>, RuntimeError> {
    let mut paths: Vec<String> = store.read_with(|connection| {
        connection
            .prepare_cached("SELECT DISTINCT path FROM secret_moments WHERE workspace_id = ?1")
            .and_then(|mut statement| {
                statement
                    .query_map([workspace_id], |row| row.get(0))?
                    .collect::<Result<Vec<_>, _>>()
            })
            .map_err(StorageError::corrupt_public)
    })?;
    let entry = path_collision_key(path);
    paths.retain(|other| {
        other != path && path_collision_key(other) == entry && probe.may_share_entry(other, path)
    });
    Ok(paths)
}

pub(super) fn is_secret_switch_job(job_id: &str) -> bool {
    job_id.starts_with("version-switch-secret-mat_")
}

fn is_secret_job(job_id: &str) -> bool {
    is_secret_switch_job(job_id) || job_id.starts_with("secret-mat_")
}

pub(super) fn target_kind(secret: bool) -> ProjectionTargetKind {
    if secret {
        ProjectionTargetKind::Secret
    } else {
        ProjectionTargetKind::Plaintext
    }
}

/// How to read what is at the path of a write that waits. A large file that
/// the active version does not track is one to delete while History has it.
fn waiting_target_kind(
    store: &EngineStore,
    workspace_id: &str,
    probe: &ProjectionProbe,
    job: &MaterializationJob,
) -> Result<ProjectionTargetKind, RuntimeError> {
    let path = &job.target_path;
    if is_secret_job(&job.job_id) {
        return Ok(ProjectionTargetKind::Secret);
    }
    let widest = store.read_with(compared_file_kind)?;
    if widest != ProjectionTargetKind::LargeFile {
        return Ok(widest);
    }
    let tracked = store.read_with(|connection| {
        let active = get_active_version_in(connection, workspace_id)?;
        captures_large_file(connection, workspace_id, &active.version_id, path)
    })?;
    let large = tracked
        || match probe.probe(path, ProjectionTargetKind::LargeFile) {
            ProjectionTargetState::Binary { sha256 } => store.holds_content(&sha256)?,
            _ => false,
        };
    Ok(if large {
        ProjectionTargetKind::LargeFile
    } else {
        ProjectionTargetKind::Plaintext
    })
}

fn change_block(block: ChangeBlock) -> SwitchBlock {
    match block {
        ChangeBlock::Open => SwitchBlock::Open,
        ChangeBlock::Denied => SwitchBlock::Denied,
    }
}

/// Why History cannot keep what is at `path`, if it cannot.
fn unsaveable_block(
    probe: &ProjectionProbe,
    path: &str,
    kind: ProjectionTargetKind,
) -> Option<SwitchBlock> {
    Some(match probe.unsaveable(path, kind)? {
        Unsaveable::TooLarge { bytes, .. } if kind == ProjectionTargetKind::Secret => {
            SwitchBlock::TooLarge {
                bytes,
                limit: MAX_SECRET_FILE_BYTES as u64,
            }
        }
        Unsaveable::TooLarge { bytes, limit } => SwitchBlock::TooLarge { bytes, limit },
        Unsaveable::NotAFile => SwitchBlock::Unsaveable,
    })
}

/// Bytes no History holds. A person decides about ones the scan held back, so
/// asking again would not help.
fn unrecorded_block(
    store: &EngineStore,
    workspace_id: &str,
    path: &str,
    sha256: &str,
) -> Result<SwitchBlock, RuntimeError> {
    let held = store.read_with(|connection| {
        dohc_engine_storage::held_outside_changes::hold_in(connection, workspace_id, path)
    })?;
    Ok(if held.is_some_and(|held| held.observed_sha256 == sha256) {
        SwitchBlock::HeldChange
    } else {
        SwitchBlock::JustSaved
    })
}

/// The files that stop a planned version change. A held file never does: its
/// write waits for the hold.
///
/// An unreadable file that opens by the time this has retried is no block, so
/// the caller plans once more to include it. On that `last` plan it is one.
pub(super) fn switch_blocks(
    store: &mut EngineStore,
    workspace_id: &str,
    probe: &ProjectionProbe,
    holds: &PlacementHolds,
    projections: &[SwitchProjection],
    skipped: &[SkippedFile],
    last: bool,
) -> Result<Vec<BlockedFile>, RuntimeError> {
    let mut blocked = Vec::new();
    for file in skipped.iter().filter(|file| !file.unreadable) {
        if let Some(block) = unsaveable_block(probe, &file.path, file.kind) {
            blocked.push(BlockedFile {
                path: file.path.clone(),
                block,
            });
        }
    }

    let unreadable: Vec<&SkippedFile> = skipped.iter().filter(|file| file.unreadable).collect();
    // Replay completes a protected job at an env template without running it.
    let planned: Vec<(&SwitchProjection, bool)> = projections
        .iter()
        .map(|projection| (projection, projection.is_secret()))
        .filter(|(projection, secret)| {
            let path = &projection.spec.target_path;
            !(holds.blocks(path) || *secret && names_env_template(path))
        })
        .collect();
    let changes: Vec<PlannedChange<'_>> = unreadable
        .iter()
        .map(|file| PlannedChange {
            path: &file.path,
            operation: file.operation,
            exists: true,
        })
        .chain(planned.iter().map(|(projection, _)| PlannedChange {
            path: &projection.spec.target_path,
            operation: projection.operation,
            exists: matches!(projection.spec.preimage, Preimage::Present(_)),
        }))
        .collect();
    let mut stopped: HashSet<usize> = HashSet::new();
    for (index, block) in probe.blocked_changes(&changes, &StdBackoff) {
        stopped.insert(index);
        blocked.push(BlockedFile {
            path: changes[index].path.to_owned(),
            block: change_block(block),
        });
    }
    if last {
        for (index, file) in unreadable.iter().enumerate() {
            if !stopped.contains(&index) {
                blocked.push(BlockedFile {
                    path: file.path.clone(),
                    block: SwitchBlock::Open,
                });
            }
        }
    }

    let mut history = FileHistory::default();
    for (index, (projection, secret)) in planned.iter().enumerate() {
        let path = &projection.spec.target_path;
        if let Preimage::Present(sha256) = &projection.spec.preimage
            && !stopped.contains(&(unreadable.len() + index))
            && !history.holds(store, workspace_id, probe, path, *secret, sha256)?
        {
            blocked.push(BlockedFile {
                path: path.clone(),
                block: unrecorded_block(store, workspace_id, path, sha256)?,
            });
        }
    }
    Ok(blocked)
}

/// What each file holds that a replay for `version_id` did not write.
pub(super) fn unwritten_files(
    store: &mut EngineStore,
    workspace_id: &str,
    version_id: &str,
    root_dir: &Path,
    failed: &[MaterializationJob],
) -> Result<Vec<UnwrittenFile>, RuntimeError> {
    let probe = ProjectionProbe::new(root_dir).ok();
    let mut history = FileHistory::default();
    let mut files: Vec<UnwrittenFile> = Vec::new();
    for job in failed {
        let path = &job.target_path;
        if files.iter().any(|file| &file.path == path) {
            continue;
        }
        let secret = is_secret_job(&job.job_id);
        let mut holds = LeftHolding::OldText;
        if let Some(probe) = &probe {
            let kind = if secret {
                ProjectionTargetKind::Secret
            } else {
                store.read_with(compared_file_kind)?
            };
            let state = probe.probe(path, kind);
            if history.shows(store, workspace_id, version_id, &state, job)? {
                continue;
            }
            holds = match &state {
                ProjectionTargetState::Absent => LeftHolding::Nothing,
                ProjectionTargetState::UntrackedContent if is_folder(root_dir, path) => {
                    if job.operation == MaterializationOperation::Delete {
                        continue; // The version has no file there.
                    }
                    LeftHolding::Nothing
                }
                ProjectionTargetState::Unreadable => LeftHolding::OldText,
                ProjectionTargetState::Text { sha256 }
                | ProjectionTargetState::Binary { sha256 }
                    if history.holds(store, workspace_id, probe, path, secret, sha256)? =>
                {
                    LeftHolding::OldText
                }
                _ => LeftHolding::NewEdit,
            };
        }
        files.push(UnwrittenFile {
            path: path.clone(),
            holds,
        });
    }
    Ok(files)
}

/// Why the write of `job` cannot land, if its file says.
fn waiting_write_block(
    probe: &ProjectionProbe,
    job: &MaterializationJob,
    kind: ProjectionTargetKind,
) -> Option<SwitchBlock> {
    let path = &job.target_path;
    let state = probe.probe(path, kind);
    // Asked first, because Windows says it may not open a folder.
    if state == ProjectionTargetState::UntrackedContent
        && let Some(block) = unsaveable_block(probe, path, kind)
    {
        return Some(block);
    }
    let change = PlannedChange {
        path,
        operation: job.operation,
        exists: state != ProjectionTargetState::Absent,
    };
    // Its write has just retried.
    let blocked = probe.blocked_changes(&[change], &NoBackoff).pop();
    blocked.map(|(_, block)| change_block(block))
}

/// Why each write that already waited, and still does, cannot land. One that
/// ended without writing waits no more: the scan records what is there.
pub(super) fn waiting_write_blocks(
    store: &EngineStore,
    workspace_id: &str,
    root_dir: &Path,
    failed: &[MaterializationJob],
) -> Result<Vec<BlockedFile>, RuntimeError> {
    let probe = ProjectionProbe::new(root_dir).ok();
    let mut files: Vec<BlockedFile> = Vec::new();
    for job in failed {
        let path = &job.target_path;
        let waits = store
            .load_materialization_job(&job.job_id)?
            .is_some_and(|job| job.status == JobStatus::Pending);
        if !waits || files.iter().any(|file| &file.path == path) {
            continue;
        }
        let block = match &probe {
            Some(probe) => {
                let kind = waiting_target_kind(store, workspace_id, probe, job)?;
                waiting_write_block(probe, job, kind)
            }
            None => None,
        };
        files.push(BlockedFile {
            path: path.clone(),
            block: block.unwrap_or(SwitchBlock::Unwritten),
        });
    }
    Ok(files)
}

/// The active version's own switch jobs that are the last word at their path
/// and ended without writing it.
fn conflicted_switch_jobs(
    store: &EngineStore,
    workspace_id: &str,
) -> Result<Vec<MaterializationJob>, RuntimeError> {
    let ids: Vec<String> = store.read_with(|connection| {
        let mut statement = connection
            .prepare_cached(
                "SELECT j.job_id FROM materialization_jobs j \
                 WHERE j.workspace_id = ?1 AND j.status = 'conflict' \
                   AND j.job_id GLOB 'version-switch-*' \
                   AND j.rowid = (SELECT n.rowid FROM materialization_jobs n \
                       WHERE n.workspace_id IN (?1, '') AND n.target_path = j.target_path \
                       ORDER BY n.created_at_ms DESC, n.rowid DESC LIMIT 1) \
                 ORDER BY j.target_path",
            )
            .map_err(StorageError::corrupt_public)?;
        statement
            .query_map([workspace_id], |row| row.get(0))
            .map_err(StorageError::corrupt_public)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StorageError::corrupt_public)
    })?;
    active_switch_jobs(store, ids)
}

/// The jobs among `ids` whose content the active version still has.
fn active_switch_jobs(
    store: &EngineStore,
    ids: Vec<String>,
) -> Result<Vec<MaterializationJob>, RuntimeError> {
    let mut jobs = Vec::new();
    for id in ids {
        if let Some(job) = store.load_materialization_job(&id)?
            && switch_job_matches_active(store, &job)?
        {
            jobs.push(job);
        }
    }
    Ok(jobs)
}

/// Run the writes the switch to the active version still owes, then name each
/// file that does not show it.
pub(super) fn finish_active_version_on_store(
    store: &mut EngineStore,
    workspace_id: &str,
    version_id: &str,
    root_dir: &Path,
    self_writes: &dyn SelfWriteRecorder,
    now_ms: i64,
) -> Result<Vec<UnwrittenFile>, RuntimeError> {
    let waiting = store.read_with(|connection| {
        dohc_engine_storage::pending_switch_jobs_in(connection, workspace_id)
    })?;
    let waiting: HashSet<String> =
        active_switch_jobs(store, waiting.into_iter().map(|(id, _)| id).collect())?
            .into_iter()
            .map(|job| job.job_id)
            .collect();
    let mut failed = Vec::new();
    if !waiting.is_empty() {
        let replay = replay_for_fence(
            store,
            root_dir,
            workspace_id,
            self_writes,
            now_ms,
            Some(&waiting),
        )?;
        failed = replay.failed_jobs;
        failed.extend(replay.kept_out);
    }
    failed.extend(conflicted_switch_jobs(store, workspace_id)?);
    unwritten_files(store, workspace_id, version_id, root_dir, &failed)
}

impl ActorHandle {
    /// Finish a switch to the version that is already active. Returns the
    /// files that still do not show it.
    pub async fn finish_active_version(
        &self,
        workspace_id: String,
        version_id: String,
        root_dir: PathBuf,
        self_writes: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
    ) -> Result<Vec<UnwrittenFile>, RuntimeError> {
        self.run(move |store, _cache| {
            finish_active_version_on_store(
                store,
                &workspace_id,
                &version_id,
                &root_dir,
                self_writes.as_ref(),
                now_ms,
            )
        })
        .await
    }
}
