//! Files this computer's folder can't hold: the disk can't use their names, or
//! `.dohc/files.toml` leaves them out. Each stays in History, set aside, so
//! the rest of a pulled page arrives and nothing here reads as its deletion.
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use dohc_engine_domain::{
    DomainError, FileContentKind, SetAsideFile, VersionedTextStore, is_set_aside_in,
    set_aside_files_in, set_aside_in_tx, set_aside_paths_in,
};
use dohc_engine_files::reconcile::is_access_marker;
use dohc_engine_files::search_policy::read_engine_search_policy;
use dohc_engine_files::{
    SetAsideReason, has_short_name, name_fits, name_is_impossible, set_aside_reason,
};
use dohc_engine_storage::{
    EngineStore, MaterializationJob, MaterializationOperation, NoFaults, TxnOutcome,
    cancel_pending_jobs_for_path,
};
use dohc_engine_sync::MomentMaterializationChange;
use rusqlite::Transaction;

use super::ActorHandle;
use crate::error::RuntimeError;

/// What a pulled page does with one of its files, when it is not simply
/// written or deleted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Placement {
    /// The folder can't hold the file, so the page leaves the disk alone.
    SetAside,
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
            Ok([("name", names), ("rules", rules), ("waiting", fits)]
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
        set_aside_reason(root_dir, &change.path, secret, &policy)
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
    for change in changes {
        let was_aside = rows.contains(&change.path);
        let placement = if change.version_id != active {
            None
        } else if let Some(reason) = reason(&change) {
            aside.push((change.path.clone(), reason));
            Some(Placement::SetAside)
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
        let mut arriving: Vec<_> = earlier
            .into_iter()
            .filter(|file| !in_page.contains(&file.path))
            .map(|file| MomentMaterializationChange {
                version_id: active.clone(),
                path: file.path,
                operation: "write",
                content_kind: file.content_kind.as_str(),
            })
            .filter(|change| reason(change).is_none())
            .collect();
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
        cancel_pending_jobs_for_path(tx, workspace_id, path, now_ms)?;
    }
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
                cancel_pending_jobs_for_path(tx, workspace_id, path, now_ms)?;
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

/// Whether the queued write `job` is for a file the folder can't hold. If so
/// it is cancelled and the file set aside, because retrying it would hold up
/// everything queued behind it.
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
) -> Result<bool, RuntimeError> {
    if job.operation != MaterializationOperation::Write || store.is_passive() {
        return Ok(false);
    }
    let path = job.target_path.as_str();
    let impossible = name_is_impossible(path);
    let Some(active) = active_version(store, workspace_id)? else {
        return Ok(false);
    };
    let reason = if impossible {
        SetAsideReason::Name
    } else if store.read_with(|conn| is_set_aside_in(conn, workspace_id, &active, path))? {
        if job.job_id.starts_with("version-switch-") {
            let policy = read_engine_search_policy(root_dir);
            let secret = job.job_id.starts_with("version-switch-secret-mat_");
            if !policy.is_degraded() && set_aside_reason(root_dir, path, secret, &policy).is_none()
            {
                return Ok(false);
            }
        }
        // The row keeps its reason. The next pull writes the file if it fits.
        let outcome = store.write_with(&NoFaults, |tx| {
            cancel_pending_jobs_for_path(tx, workspace_id, path, now_ms)
        })?;
        if matches!(outcome, TxnOutcome::Crashed { .. }) {
            return Err(RuntimeError::OperationCrashed);
        }
        return Ok(true);
    } else {
        let pulled = ["ydoc-mat_", "sync-mat_"]
            .iter()
            .any(|family| job.job_id.starts_with(family));
        if !replayed || !pulled {
            return Ok(false);
        }
        let policy = read_engine_search_policy(root_dir);
        match set_aside_reason(root_dir, path, false, &policy) {
            Some(reason) => reason,
            None => return Ok(false),
        }
    };
    set_aside(
        store,
        workspace_id,
        &active,
        &[(path.to_owned(), reason)],
        now_ms,
    )?;
    Ok(true)
}

/// What a version switch leaves alone.
pub(super) struct SwitchLeaves {
    /// Paths the folder doesn't have the previous version's file at.
    pub(super) unheld: HashSet<String>,
    /// The target version's files that the folder still can't hold.
    still: HashMap<String, SetAsideReason>,
    /// Paths where anything in the folder is the person's own.
    own: HashSet<String>,
}

impl SwitchLeaves {
    /// `disk_version_id` is the version the folder shows, and `held` says
    /// whether the previous version has a file at a path.
    pub(super) fn load(
        store: &EngineStore,
        workspace_id: &str,
        target_version_id: &str,
        previous_version_id: &str,
        disk_version_id: &str,
        root_dir: &Path,
        held: impl Fn(&str) -> bool,
    ) -> Result<Self, RuntimeError> {
        let unheld = store.read_with(|conn| {
            let mut paths = set_aside_paths_in(conn, workspace_id, previous_version_id)?;
            paths.extend(set_aside_paths_in(conn, workspace_id, disk_version_id)?);
            Ok::<_, DomainError>(paths)
        })?;
        let SetAsideNow { still, fits } =
            set_aside_now(store, workspace_id, target_version_id, root_dir)?;
        let shown = target_version_id == disk_version_id;
        let mut own = unheld.clone();
        own.extend(
            fits.into_iter()
                .map(|file| file.path)
                .filter(|path| shown || !held(path)),
        );
        let still = still
            .into_iter()
            .map(|file| {
                let reason = SetAsideReason::parse(&file.reason);
                let reason = reason.unwrap_or_else(|| reason_before(&file.path));
                (file.path, reason)
            })
            .collect();
        Ok(Self { unheld, still, own })
    }

    /// Why the target version's file at `path` stays out of the folder, if it
    /// does. One that fits is written, unless something of the person's stands
    /// at its path or in the way of its folder. The next pull brings that one.
    pub(super) fn keeps_out(&self, root_dir: &Path, path: &str) -> Option<SetAsideReason> {
        self.still.get(path).copied().or_else(|| {
            (self.own.contains(path) && !nothing_at(root_dir, path)).then(|| reason_before(path))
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
        } else if let Some(reason) = set_aside_reason(root_dir, &file.path, secret, &policy) {
            file.reason = reason.as_str().to_owned();
            now.still.push(file);
        } else {
            now.fits.push(file);
        }
    }
    Ok(now)
}
