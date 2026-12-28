//! Files this computer's folder can't hold: the disk can't use their names, or
//! `.dohc/files.toml` leaves them out. Each stays in History, set aside, so
//! the rest of a pulled page arrives and nothing here reads as its deletion.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use dohc_engine_collab::{DocKey, author_coverage};
use dohc_engine_domain::{
    DomainError, FileContentKind, SetAsideFile, VersionedTextStore,
    decode_binary_rollback_job_identity, deleted_while_set_aside_in, held_paths_in,
    is_set_aside_in, set_aside_files_in, set_aside_in_tx, set_aside_paths_in, was_set_aside_in,
};
use dohc_engine_files::floor::path_collision_key;
use dohc_engine_files::reconcile::is_access_marker;
use dohc_engine_files::search_policy::read_engine_search_policy;
use dohc_engine_files::{
    SetAsideReason, has_short_name, may_share_entry, name_fits, name_is_impossible,
    set_aside_reason,
};
use dohc_engine_storage::{
    EngineStore, MaterializationJob, MaterializationOperation, NoFaults, StorageError, TxnOutcome,
    cancel_pending_jobs_for_path,
};
use dohc_engine_sync::MomentMaterializationChange;
use rusqlite::Transaction;

use super::ActorHandle;
use super::materialization::rollback_restore_identity;
use crate::error::RuntimeError;

/// What a pulled page does with one of its files, when it is not simply
/// written or deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placement {
    /// The folder can't hold the file, so the page leaves the disk alone.
    SetAside,
    /// A protected file is still on a volume where it cannot be removed
    /// safely. Ending the pull would allow capture to send it back.
    StorageBlocked,
    /// The file was set aside and fits now. One that can't be written stays
    /// set aside and never stops the page.
    Arriving,
    /// Its name is shaped like a short name Windows makes, and the disk stores
    /// a file under exactly that name.
    Stored,
}

impl Placement {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SetAside => "setAside",
            Self::StorageBlocked => "storageBlocked",
            Self::Arriving => "arriving",
            Self::Stored => "stored",
        }
    }
}

pub struct PlacedChange {
    pub change: MomentMaterializationChange,
    pub placement: Option<Placement>,
}

/// How many files a pulled page may hold once files that were set aside join
/// it. Its answer has a limit, and rules that change can free thousands.
const PAGE_WITH_ARRIVALS: usize = 1000;

/// How many files of a [`SetAsideGroup`] are named. A rule can leave out a
/// folder of thousands.
const NAMED_FILES: usize = 20;

/// The files that are set aside for one reason.
pub struct SetAsideGroup {
    /// `name`, `rules`, or `waiting` for files that fit now and that the next
    /// pull writes.
    pub reason: &'static str,
    pub count: usize,
    /// The first of them, by path.
    pub paths: Vec<String>,
}

impl ActorHandle {
    /// Decide where each change of a pulled page goes, and set aside the files
    /// the folder can't hold. Files set aside earlier that fit now join the
    /// page while it has room, and later pages bring the rest. While the files
    /// policy can't be read, only names decide, and what is set aside stays so.
    pub async fn place_pulled_page(
        &self,
        workspace_id: String,
        root_dir: PathBuf,
        changes: Vec<MomentMaterializationChange>,
        now_ms: i64,
    ) -> Result<Vec<PlacedChange>, RuntimeError> {
        self.run(move |store, _cache| {
            place_page_on_store(store, &workspace_id, &root_dir, changes, now_ms)
        })
        .await
    }

    /// The active version's files that are missing from this folder, by why.
    pub async fn set_aside_files(
        &self,
        workspace_id: String,
        root_dir: PathBuf,
    ) -> Result<Vec<SetAsideGroup>, RuntimeError> {
        self.run(move |store, _cache| {
            let Some(active) = active_version(store, &workspace_id)? else {
                return Ok(Vec::new());
            };
            let SetAsideNow { still, fits } =
                set_aside_now(store, &workspace_id, &active, &root_dir)?;
            let (names, rules): (Vec<_>, Vec<_>) = still
                .into_iter()
                .partition(|file| file.reason == SetAsideReason::Name.as_str());
            // Protected paths never follow files.toml. The only rule
            // keeping them out is this disk's private storage capability.
            let (storage, rules): (Vec<_>, Vec<_>) = rules
                .into_iter()
                .partition(|file| file.content_kind == FileContentKind::Secret);
            Ok([
                ("name", names),
                ("rules", rules),
                ("storage", storage),
                ("waiting", fits),
            ]
            .into_iter()
            .filter(|(_, files)| !files.is_empty())
            .map(|(reason, files)| SetAsideGroup {
                reason,
                count: files.len(),
                paths: files
                    .into_iter()
                    .take(NAMED_FILES)
                    .map(|file| file.path)
                    .collect(),
            })
            .collect())
        })
        .await
    }
}

/// None for a home with no version yet, which has nothing to set aside.
fn active_version(
    store: &mut EngineStore,
    workspace_id: &str,
) -> Result<Option<String>, RuntimeError> {
    match VersionedTextStore::new(store).get_active_version(workspace_id) {
        Ok(version) => Ok(Some(version.version_id)),
        Err(DomainError::WorkspaceNotFound) => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// A case-only rename retires the old head. If both heads still exist,
/// the file already in the folder belongs to the other one.
pub(super) fn protected_name_taken(
    store: &EngineStore,
    workspace: &str,
    version: &str,
    root: &Path,
    path: &str,
) -> Result<bool, RuntimeError> {
    if cfg!(windows)
        && let Ok(Some(stored)) = dohc_engine_files::reconcile::disk_spelling(root, path)
        && stored != path
        && path_collision_key(&stored) == path_collision_key(path)
        && may_share_entry(root, path, &stored)
    {
        return super::versions::has_head(store, workspace, version, &stored, true);
    }
    Ok(false)
}

fn placement_reason(
    store: &EngineStore,
    workspace: &str,
    version: &str,
    root: &Path,
    path: &str,
    secret: bool,
    policy: &dohc_engine_files::search_policy::SearchPolicySnapshot,
) -> Result<Option<SetAsideReason>, RuntimeError> {
    let reason = set_aside_reason(root, path, secret, policy);
    if reason.is_none() && secret && protected_name_taken(store, workspace, version, root, path)? {
        return Ok(Some(SetAsideReason::Name));
    }
    Ok(reason)
}

/// Match the exact removal, even when two spellings have the same disk key.
pub(super) fn protected_removal_pending(
    store: &EngineStore,
    workspace: &str,
    version: &str,
    path: &str,
) -> Result<bool, StorageError> {
    Ok(store
        .read_with(|conn| {
            dohc_engine_storage::pulled_removals::waiting_in(
                conn,
                workspace,
                version,
                path,
                &path_collision_key(path),
            )
        })?
        .iter()
        .any(|(_, p)| p == path))
}

/// Only a missing file or a real directory can spend a protected removal
/// without opening the file. A link or an unreadable name is still occupied.
pub(super) fn protected_file_gone(root: &Path, path: &str) -> bool {
    name_fits(root, path)
        && match std::fs::symlink_metadata(root.join(path)) {
            Ok(info) => info.is_dir() && !info.is_symlink(),
            Err(error) => matches!(
                error.kind(),
                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
            ),
        }
}

/// [`ActorHandle::place_pulled_page`] on the writer's store.
pub(super) fn place_page_on_store(
    store: &mut EngineStore,
    workspace_id: &str,
    root_dir: &Path,
    changes: Vec<MomentMaterializationChange>,
    now_ms: i64,
) -> Result<Vec<PlacedChange>, RuntimeError> {
    let active = if store.is_passive() {
        None
    } else {
        active_version(store, workspace_id)?
    };
    let Some(active) = active else {
        return Ok(changes
            .into_iter()
            .map(|change| PlacedChange {
                change,
                placement: None,
            })
            .collect());
    };
    let policy = read_engine_search_policy(root_dir);
    let reason = |change: &MomentMaterializationChange| {
        let secret = change.content_kind == "secret";
        placement_reason(
            store,
            workspace_id,
            &active,
            root_dir,
            &change.path,
            secret,
            &policy,
        )
    };
    let (earlier, rows) = store.read_with(|conn| {
        Ok::<_, DomainError>((
            set_aside_files_in(conn, workspace_id, &active)?,
            set_aside_paths_in(conn, workspace_id, &active)?,
        ))
    })?;
    let in_page: HashSet<String> = changes
        .iter()
        .filter(|change| change.version_id == active)
        .map(|change| change.path.clone())
        .collect();
    let mut aside: Vec<(String, SetAsideReason)> = Vec::new();
    let mut placed = Vec::with_capacity(changes.len());
    let mut absent = Vec::new();
    for change in changes {
        let was_aside = rows.contains(&change.path);
        let protected_delete = cfg!(windows)
            && change.version_id == active
            && change.operation == "delete"
            && change.content_kind == "secret";
        // A replayed deletion has no authority over a new local head.
        // Skip it before checking the disk. Recording a set-aside row here
        // would suppress subsequent edits and retirements of that head.
        if protected_delete
            && !protected_removal_pending(store, workspace_id, &active, &change.path)?
        {
            placed.push(PlacedChange {
                change,
                placement: Some(Placement::SetAside),
            });
            continue;
        }
        // A locked desktop cannot apply a protected removal. If the file
        // is already gone, retire the removal now. After a crash and unlock,
        // a newly restored file at that name belongs to the user.
        let gone = protected_delete && protected_file_gone(root_dir, &change.path);
        if gone {
            absent.push(change.path.clone());
        }
        let placement = if change.version_id != active {
            None
        } else if let Some(reason) = reason(&change)? {
            if protected_delete && !gone && reason == SetAsideReason::Rules {
                Some(Placement::StorageBlocked)
            } else {
                aside.push((change.path.clone(), reason));
                Some(Placement::SetAside)
            }
        } else if was_aside && change.operation == "write" && !policy.is_degraded() {
            Some(Placement::Arriving)
        } else if was_aside {
            // The folder never had the file, so what a deletion would reach is
            // the person's own.
            aside.push((change.path.clone(), reason_before(&change.path)));
            Some(Placement::SetAside)
        } else if cfg!(windows) && has_short_name(&change.path) {
            Some(Placement::Stored)
        } else {
            None
        };
        placed.push(PlacedChange { change, placement });
    }
    if !policy.is_degraded() {
        let mut arriving = Vec::new();
        for file in earlier
            .into_iter()
            .filter(|file| !in_page.contains(&file.path))
        {
            let change = MomentMaterializationChange {
                version_id: active.clone(),
                path: file.path,
                operation: "write",
                content_kind: file.content_kind.as_str(),
            };
            if reason(&change)?.is_none() {
                arriving.push(change);
            }
        }
        // Each page starts at another one, so files that can't be written
        // never keep the others waiting.
        if !arriving.is_empty() {
            let start = now_ms.rem_euclid(arriving.len() as i64) as usize;
            arriving.rotate_left(start);
        }
        arriving.truncate(PAGE_WITH_ARRIVALS.saturating_sub(placed.len()));
        placed.extend(arriving.into_iter().map(|change| PlacedChange {
            change,
            placement: Some(Placement::Arriving),
        }));
    }
    if !absent.is_empty() {
        let outcome = store.write_with(&NoFaults, |tx| {
            for path in &absent {
                dohc_engine_storage::pulled_removals::clear_in(
                    tx,
                    workspace_id,
                    &active,
                    path,
                    &path_collision_key(path),
                )?;
            }
            Ok::<_, DomainError>(())
        })?;
        if matches!(outcome, TxnOutcome::Crashed { .. }) {
            return Err(RuntimeError::OperationCrashed);
        }
    }
    set_aside(store, workspace_id, &active, &aside, now_ms)?;
    Ok(placed)
}

/// Why a file that fits now was set aside. Only a name shaped like a short one
/// can start to fit.
fn reason_before(path: &str) -> SetAsideReason {
    if has_short_name(path) {
        SetAsideReason::Name
    } else {
        SetAsideReason::Rules
    }
}

/// Set each file aside that the version has, and cancel the writes queued at
/// its path. Those of a file that is gone since are cancelled too.
pub(super) fn set_aside(
    store: &mut EngineStore,
    workspace_id: &str,
    version_id: &str,
    files: &[(String, SetAsideReason)],
    now_ms: i64,
) -> Result<(), RuntimeError> {
    if files.is_empty() {
        return Ok(());
    }
    let outcome = store.write_with(&NoFaults, |tx| {
        set_aside_all_in_tx(tx, workspace_id, version_id, files, now_ms)
    })?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RuntimeError::OperationCrashed);
    }
    Ok(())
}

/// [`set_aside`] in the caller's transaction.
pub(super) fn set_aside_all_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    files: &[(String, SetAsideReason)],
    now_ms: i64,
) -> Result<(), DomainError> {
    for (path, reason) in files {
        set_aside_in_tx(tx, workspace_id, version_id, path, reason.as_str())?;
        end_writes_in_tx(tx, workspace_id, path, now_ms)?;
    }
    Ok(())
}

/// Cancel the writes queued at `path`. A page saved but not yet written is
/// done: its moment names its authors, so the next one must not name them
/// again, as it would after a write that failed.
pub(super) fn end_writes_in_tx(
    tx: &Transaction<'_>,
    workspace_id: &str,
    path: &str,
    now_ms: i64,
) -> Result<(), DomainError> {
    let saved = tx
        .prepare_cached(
            "SELECT m.version_id, m.object_id FROM materialization_jobs j \
             JOIN moments m ON m.workspace_id = ?1 AND m.moment_id = substr(j.job_id, 10) \
             JOIN ydoc_docs d ON d.workspace_id = m.workspace_id \
               AND d.version_id = m.version_id AND d.object_id = m.object_id \
               AND d.settle_seq = m.moment_order \
             WHERE j.workspace_id IN (?1, '') AND j.target_path = ?2 AND j.status = 'pending' \
               AND j.operation = 'write' AND j.job_id GLOB 'ydoc-mat_*'",
        )
        .and_then(|mut statement| {
            statement
                .query_map([workspace_id, path], |row| {
                    Ok(DocKey {
                        workspace_id: workspace_id.to_owned(),
                        version_id: row.get(0)?,
                        object_id: row.get(1)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()
        })
        .map_err(StorageError::corrupt_public)?;
    for key in saved {
        author_coverage::supersede_in(tx, &key, now_ms)
            .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
    }
    cancel_pending_jobs_for_path(tx, workspace_id, path, now_ms)?;
    Ok(())
}

/// Cancel the writes that failed to bring these files, so none runs later,
/// when a rule may leave its file out again. A file that isn't set aside keeps
/// its write.
pub(super) fn cancel_failed_arrivals(
    store: &mut EngineStore,
    workspace_id: &str,
    version_id: &str,
    paths: &[&str],
    now_ms: i64,
) -> Result<(), RuntimeError> {
    let outcome = store.write_with(&NoFaults, |tx| {
        for path in paths {
            if is_set_aside_in(tx, workspace_id, version_id, path)? {
                end_writes_in_tx(tx, workspace_id, path, now_ms)?;
            }
        }
        Ok::<_, DomainError>(())
    })?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RuntimeError::OperationCrashed);
    }
    Ok(())
}

/// Set aside every file of the active version whose name the disk can't hold,
/// before anything looks for them on disk: one can be recorded without being
/// placed when dohc stops in between, and a folder marker has no queued write
/// to show it. A marker's short name counts too, as `set_aside_reason` has it.
pub(super) fn set_aside_impossible_names(
    store: &mut EngineStore,
    root_dir: &Path,
    workspace_id: &str,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    if store.is_passive() {
        return Ok(());
    }
    let unfit: Vec<String> =
        super::materialization::active_projection_paths(store, workspace_id, None)?
            .into_iter()
            .filter(|path| {
                name_is_impossible(path) || is_access_marker(path) && !name_fits(root_dir, path)
            })
            .collect();
    if unfit.is_empty() {
        return Ok(());
    }
    let Some(active) = active_version(store, workspace_id)? else {
        return Ok(());
    };
    let rows = store.read_with(|conn| set_aside_paths_in(conn, workspace_id, &active))?;
    let files: Vec<_> = unfit
        .into_iter()
        .filter(|path| !rows.contains(path))
        .map(|path| (path, SetAsideReason::Name))
        .collect();
    set_aside(store, workspace_id, &active, &files, now_ms)
}

/// What becomes of a queued write.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum QueuedWrite {
    Runs,
    /// It runs, and brings a file that is set aside.
    Arrives,
    Cancelled,
}

/// End the queued `job` when the folder can't hold its file, because retrying
/// it would hold up everything queued behind it. A write's file is set aside.
///
/// A switch's write, and one that brings a file set aside, was planned with
/// the row in view, so it runs while the file still fits. `replayed` says the
/// job waited in the queue: a pulled change's write only waits there when dohc
/// stopped before its page was placed, so it is placed now as the page would
/// have been.
pub(super) fn sets_aside_write(
    store: &mut EngineStore,
    root_dir: &Path,
    workspace_id: &str,
    job: &MaterializationJob,
    replayed: bool,
    now_ms: i64,
) -> Result<QueuedWrite, RuntimeError> {
    if store.is_passive() {
        return Ok(QueuedWrite::Runs);
    }
    let path = job.target_path.as_str();
    if job.operation == MaterializationOperation::Delete {
        // A switch planned its deletions with the rows in view. Any other can
        // wait for a version not shown now. An undo is named by that version,
        // because the moment it undid is gone. The rest are named by a moment.
        let undone = rollback_restore_identity(&job.job_id);
        let aside = if let Some(id) = undone {
            match decode_binary_rollback_job_identity(id) {
                Some((_, version_id, _)) => store
                    .read_with(|conn| was_set_aside_in(conn, workspace_id, version_id, path))?,
                None => false,
            }
        } else {
            match job.job_id.split_once("mat_") {
                Some((family, moment_id)) if !family.starts_with("version-switch-") => store
                    .read_with(|conn| {
                        deleted_while_set_aside_in(conn, workspace_id, moment_id, path)
                    })?,
                _ => false,
            }
        };
        if !aside && name_fits(root_dir, path) {
            return Ok(QueuedWrite::Runs);
        }
        // The folder never had the file. What is there is the person's own.
        // A deletion that reads complete would end the older ones still
        // waiting at this path, and another version's may have a file to remove.
        store.mark_materialization_cancelled(&job.job_id, now_ms)?;
        return Ok(QueuedWrite::Cancelled);
    }
    let impossible = name_is_impossible(path);
    let Some(active) = active_version(store, workspace_id)? else {
        return Ok(QueuedWrite::Runs);
    };
    let reason = if impossible {
        SetAsideReason::Name
    } else if store.read_with(|conn| was_set_aside_in(conn, workspace_id, &active, path))? {
        if job.job_id.starts_with("version-switch-") {
            let policy = read_engine_search_policy(root_dir);
            let secret = job.job_id.starts_with("version-switch-secret-mat_");
            if !policy.is_degraded()
                && placement_reason(
                    store,
                    workspace_id,
                    &active,
                    root_dir,
                    path,
                    secret,
                    &policy,
                )?
                .is_none()
            {
                return Ok(QueuedWrite::Arrives);
            }
        }
        // The row keeps its reason. The next pull writes the file if it fits.
        let outcome = store.write_with(&NoFaults, |tx| {
            end_writes_in_tx(tx, workspace_id, path, now_ms)
        })?;
        if matches!(outcome, TxnOutcome::Crashed { .. }) {
            return Err(RuntimeError::OperationCrashed);
        }
        return Ok(QueuedWrite::Cancelled);
    } else {
        let pulled = ["ydoc-mat_", "sync-mat_"]
            .iter()
            .any(|family| job.job_id.starts_with(family));
        if !replayed || !pulled {
            return Ok(QueuedWrite::Runs);
        }
        let policy = read_engine_search_policy(root_dir);
        match set_aside_reason(root_dir, path, false, &policy) {
            Some(reason) => reason,
            None => return Ok(QueuedWrite::Runs),
        }
    };
    set_aside(
        store,
        workspace_id,
        &active,
        &[(path.to_owned(), reason)],
        now_ms,
    )?;
    Ok(QueuedWrite::Cancelled)
}

/// Paths, found under every spelling that reaches the same file.
#[derive(Default)]
struct Spellings(HashMap<String, Vec<String>>);

impl Spellings {
    fn reach(&self, root_dir: &Path, path: &str) -> bool {
        self.0.get(&path_collision_key(path)).is_some_and(|paths| {
            paths
                .iter()
                .any(|other| other == path || may_share_entry(root_dir, other, path))
        })
    }
}

impl Extend<String> for Spellings {
    fn extend<T: IntoIterator<Item = String>>(&mut self, paths: T) {
        for path in paths {
            self.0
                .entry(path_collision_key(&path))
                .or_default()
                .push(path);
        }
    }
}

/// What a version switch leaves alone.
pub(super) struct SwitchLeaves {
    /// The target version's files that the folder still can't hold.
    still: HashMap<String, SetAsideReason>,
    /// Files of the version shown that the folder doesn't have.
    missing: HashSet<String>,
    /// Paths set aside once. A row can outlive its file, and another file can
    /// have come under another spelling since.
    rows: Spellings,
    /// Files the folder does have.
    held: Spellings,
}

impl SwitchLeaves {
    /// `disk_version_id` is the version the folder shows.
    pub(super) fn load(
        store: &EngineStore,
        workspace_id: &str,
        target_version_id: &str,
        previous_version_id: &str,
        disk_version_id: &str,
        root_dir: &Path,
    ) -> Result<Self, RuntimeError> {
        let SetAsideNow { still, fits } =
            set_aside_now(store, workspace_id, target_version_id, root_dir)?;
        let mut rows = Spellings::default();
        rows.extend(fits.into_iter().map(|file| file.path));
        let mut missing = HashSet::new();
        let mut held = Spellings::default();
        store.read_with(|conn| {
            for version_id in HashSet::from([previous_version_id, disk_version_id]) {
                rows.extend(set_aside_paths_in(conn, workspace_id, version_id)?);
            }
            let files = set_aside_files_in(conn, workspace_id, disk_version_id)?;
            missing.extend(files.into_iter().map(|file| file.path));
            if !rows.0.is_empty() {
                held.extend(held_paths_in(conn, workspace_id, disk_version_id)?);
            }
            Ok::<_, DomainError>(())
        })?;
        let still = still
            .into_iter()
            .map(|file| {
                let reason = SetAsideReason::parse(&file.reason);
                let reason = reason.unwrap_or_else(|| reason_before(&file.path));
                (file.path, reason)
            })
            .collect();
        Ok(Self {
            still,
            missing,
            rows,
            held,
        })
    }

    /// Whether what the folder has at `path`, if anything, is the person's own.
    pub(super) fn own(&self, root_dir: &Path, path: &str) -> bool {
        self.missing.contains(path)
            || self.rows.reach(root_dir, path) && !self.held.reach(root_dir, path)
    }

    /// Why the target version's file at `path` stays out of the folder, if it
    /// does. One that fits is written, unless something of the person's stands
    /// at its path or in the way of its folder. The next pull brings that one.
    pub(super) fn keeps_out(&self, root_dir: &Path, path: &str) -> Option<SetAsideReason> {
        self.still.get(path).copied().or_else(|| {
            (self.own(root_dir, path) && !nothing_at(root_dir, path)).then(|| reason_before(path))
        })
    }
}

/// Whether the disk has nothing at `path`, and only folders above it.
fn nothing_at(root_dir: &Path, path: &str) -> bool {
    let target = root_dir.join(path);
    let missing = |path: &Path| {
        path.symlink_metadata()
            .is_err_and(|error| error.kind() == std::io::ErrorKind::NotFound)
    };
    missing(&target)
        && target
            .ancestors()
            .skip(1)
            .find(|folder| !missing(folder))
            .is_some_and(Path::is_dir)
}

/// The version's files that are set aside.
#[derive(Default)]
pub(super) struct SetAsideNow {
    /// Those the folder still can't hold. While the files policy can't be
    /// read, that is every one.
    pub(super) still: Vec<SetAsideFile>,
    /// Those that fit now.
    pub(super) fits: Vec<SetAsideFile>,
}

pub(super) fn set_aside_now(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    root_dir: &Path,
) -> Result<SetAsideNow, RuntimeError> {
    let files = store.read_with(|conn| set_aside_files_in(conn, workspace_id, version_id))?;
    let mut now = SetAsideNow::default();
    if files.is_empty() {
        return Ok(now);
    }
    let policy = read_engine_search_policy(root_dir);
    for mut file in files {
        let secret = file.content_kind == FileContentKind::Secret;
        if policy.is_degraded() {
            now.still.push(file);
        } else if let Some(reason) = placement_reason(
            store,
            workspace_id,
            version_id,
            root_dir,
            &file.path,
            secret,
            &policy,
        )? {
            file.reason = reason.as_str().to_owned();
            now.still.push(file);
        } else {
            now.fits.push(file);
        }
    }
    Ok(now)
}

#[cfg(all(test, windows))]
#[test]
fn replayed_removal_never_sets_aside_a_recaptured_secret() {
    use dohc_engine_crypto::SecretDataKey;
    use dohc_engine_domain::{CaptureSecret, SecretFileStore};

    let (scratch, _, mut store) = dohc_engine_testkit::open_store();
    super::versions::ensure_mutation_version_on_store(&mut store, "ws", "main", 1, &NoFaults)
        .unwrap();
    let key = SecretDataKey::from_bytes(&[0x11; 32]).unwrap();
    let capture = |store: &mut EngineStore, text: &str, now_ms| {
        SecretFileStore::new(store, &key)
            .capture_secret(
                &CaptureSecret {
                    workspace_id: "ws".into(),
                    version_id: "main".into(),
                    path: ".env".into(),
                    text: text.into(),
                    metadata_origin: "local-file".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    now_ms,
                    claim_foreign_head: true,
                },
                &NoFaults,
            )
            .unwrap();
    };
    capture(&mut store, "SAMPLE=restored", 2);
    // The volume probe fails here, just as on a filesystem without
    // persistent ACLs. Only the relay page still knows about the deletion.
    let root = scratch.join("unavailable");
    assert_eq!(
        set_aside_reason(&root, ".env", true, &read_engine_search_policy(&root)),
        Some(SetAsideReason::Rules)
    );
    let page = place_page_on_store(
        &mut store,
        "ws",
        &root,
        vec![MomentMaterializationChange {
            version_id: "main".into(),
            path: ".env".into(),
            operation: "delete",
            content_kind: "secret",
        }],
        3,
    )
    .unwrap();
    assert_eq!(page[0].placement, Some(Placement::SetAside));
    assert!(
        !store
            .read_with(|conn| is_set_aside_in(conn, "ws", "main", ".env"))
            .unwrap()
    );
    capture(&mut store, "SAMPLE=edited", 4);
    let latest = SecretFileStore::new(&mut store, &key)
        .materialize_secret_file("ws", "main", ".env")
        .unwrap()
        .unwrap();
    assert_eq!(latest.as_bytes(), b"SAMPLE=edited");
}
