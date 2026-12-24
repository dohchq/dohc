//! Record a move capture saw outside dohc as a rename of the same file, and a
//! folder's new spelling as a rename of everything in it.

use super::ActorHandle;
use super::capture::{WorkspaceRootGuard, confirm_absent_on_disk};
use super::journal::journal_moment_outbound_in_tx;
use super::versioned::with_local_file_mutation_cache_reset;
use super::versions::heads_on_disk;
use crate::error::RuntimeError;
use crate::search::{
    delete_file_search_index, read_engine_search_policy, upsert_file_search_index,
};
use dohc_engine_collab::{DocKey, LeaseRegistry};
use dohc_engine_domain::store::CAPTURE_ORIGIN;
use dohc_engine_domain::{
    CaptureMove, CaptureMoveKind, CaptureMoveOutcome, CaptureMoveRefusal, DomainError,
    RenameResult, RenameTextFile, capture_move_admit_in_tx, capture_moves_unrecorded_in,
    captures_large_file, derive_capture_object_id, head_on_disk_at, rename_text_in_tx,
};
use dohc_engine_files::folder_names::{folders_above, last_name, stored_as};
use dohc_engine_files::{ProjectionProbe, ProjectionTargetKind, RespelledFolder};
use dohc_engine_storage::{EngineStore, FaultInjector, StorageError, TxnOutcome};
use dohc_engine_sync::SyncError;
use rusqlite::{Connection, Transaction, params};
use std::cell::Cell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Rolls back a refused move. Never returned: the refusal is.
const NOT_PAIRED: &str = "capture-move-not-paired";

/// Folders a person renamed on disk, only in how the name is spelled.
#[derive(Debug, Clone)]
pub struct RespelledFolders {
    pub workspace_id: String,
    /// One folder, then any inside it with another name on disk too.
    pub folders: Vec<RespelledFolder>,
    /// The group that makes one History entry of all the files.
    pub correlation_id: String,
    pub author_json: Option<String>,
    pub now_ms: i64,
}

/// What became of [`RespelledFolders`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RespelledFoldersOutcome {
    /// History has every file in them under the disk's names. Each file's old
    /// and new path.
    Recorded(Vec<(String, String)>),
    /// One file can't be renamed now, so none was.
    Refused(CaptureMoveRefusal),
    /// The disk no longer calls a folder that.
    Gone,
}

impl ActorHandle {
    /// The file History could still record as renamed, for each of `moves`,
    /// an old and a new path. See [`capture_moves_unrecorded_in`].
    pub async fn capture_moves_unrecorded(
        &self,
        workspace_id: String,
        version_id: String,
        moves: Vec<(String, String)>,
    ) -> Result<Vec<Option<String>>, RuntimeError> {
        self.run(move |store, _| {
            store
                .read_with(|conn| {
                    capture_moves_unrecorded_in(conn, &workspace_id, &version_id, &moves)
                })
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// Record capture's move of `input.from_path` to `input.to_path` as a
    /// rename of the same file, in one transaction with the rename's live
    /// document, search and sync records. A move writes nothing to disk: the
    /// file is already where it went.
    ///
    /// Whatever could lose or misplace History refuses, records nothing and
    /// returns [`CaptureMoveOutcome::NotPaired`], so capture records the two
    /// paths as it does any other change. Only a failure to read or write the
    /// store is an error. The old path is checked again on the actor's thread,
    /// where materialization runs, so a replace caught between its two
    /// renames is not taken for a move, and a new spelling is the one the disk
    /// stores now.
    pub fn capture_move_blocking_guarded(
        &self,
        input: CaptureMove,
        root_dir: PathBuf,
        leases: LeaseRegistry,
        faults: Arc<dyn FaultInjector>,
        root_guard: Arc<dyn WorkspaceRootGuard>,
    ) -> Result<CaptureMoveOutcome, RuntimeError> {
        self.run_blocking(move |store, cache| {
            with_local_file_mutation_cache_reset(cache, || {
                capture_move_on_store(
                    store,
                    &input,
                    &root_dir,
                    root_guard.as_ref(),
                    &leases,
                    faults.as_ref(),
                )
            })
        })
    }

    /// Give everything the active version has in `input`'s folders the names
    /// the disk has for them, in one transaction, so a folder never ends up
    /// under two names. Each file is checked and recorded as
    /// [`Self::capture_move_blocking_guarded`] does a new spelling, and one
    /// refusal leaves them all as they were. Nothing is written to disk.
    pub async fn follow_respelled_folders(
        &self,
        input: RespelledFolders,
        root_dir: PathBuf,
        leases: LeaseRegistry,
        faults: Arc<dyn FaultInjector>,
        root_guard: Arc<dyn WorkspaceRootGuard>,
    ) -> Result<RespelledFoldersOutcome, RuntimeError> {
        self.run(move |store, cache| {
            with_local_file_mutation_cache_reset(cache, || {
                follow_respelled_folders_on_store(
                    store,
                    &input,
                    &root_dir,
                    root_guard.as_ref(),
                    &leases,
                    faults.as_ref(),
                )
            })
        })
        .await
    }
}

fn capture_move_on_store(
    store: &mut EngineStore,
    input: &CaptureMove,
    root_dir: &Path,
    root_guard: &dyn WorkspaceRootGuard,
    leases: &LeaseRegistry,
    faults: &dyn FaultInjector,
) -> Result<CaptureMoveOutcome, RuntimeError> {
    use CaptureMoveRefusal as Refusal;
    super::store_root::check_root()?;
    root_guard.validate(root_dir)?;
    let ws = input.workspace_id.as_str();
    let left = match input.kind {
        CaptureMoveKind::Moved { .. } => {
            match confirm_absent_on_disk(store, root_dir, ws, &input.from_path, input.now_ms) {
                Ok(()) => true,
                Err(RuntimeError::Sync(SyncError::RetryableState { .. })) => false,
                Err(error) => return Err(error),
            }
        }
        CaptureMoveKind::Respelled => {
            dohc_engine_files::stored_spelling(root_dir, &input.from_path).as_ref()
                == Some(&input.to_path)
        }
        // A file goes with its folder only as part of the whole folder.
        CaptureMoveKind::WithFolder => false,
    };
    if !left {
        return Ok(CaptureMoveOutcome::NotPaired(Refusal::FromPresent));
    }
    let refused = Refused::default();
    let outcome = store.write_with(faults, |tx| {
        rename_in_tx(tx, input, root_dir, leases, &refused)
    });
    match outcome {
        Ok(TxnOutcome::Committed(result)) => Ok(CaptureMoveOutcome::Moved(Box::new(result))),
        Ok(TxnOutcome::Crashed { .. }) => Err(RuntimeError::OperationCrashed),
        Err(error) => match refused.0.take() {
            Some(refusal) => Ok(CaptureMoveOutcome::NotPaired(refusal)),
            None => Err(error),
        },
    }
}

fn follow_respelled_folders_on_store(
    store: &mut EngineStore,
    input: &RespelledFolders,
    root_dir: &Path,
    root_guard: &dyn WorkspaceRootGuard,
    leases: &LeaseRegistry,
    faults: &dyn FaultInjector,
) -> Result<RespelledFoldersOutcome, RuntimeError> {
    super::store_root::check_root()?;
    root_guard.validate(root_dir)?;
    let Some(outermost) = input.folders.first() else {
        return Ok(RespelledFoldersOutcome::Gone);
    };
    if !input
        .folders
        .iter()
        .all(|folder| stored_as(root_dir, folder))
    {
        return Ok(RespelledFoldersOutcome::Gone);
    }
    let refuse = |refusal| Ok(RespelledFoldersOutcome::Refused(refusal));
    // The workspace's rules name files by path and do not change with a folder.
    let rules = read_engine_search_policy(root_dir);
    let told_apart = input.folders.iter().any(|folder| {
        let renamed = folder_on_disk(&input.folders, &folder.history);
        rules.tells_apart(&folder.history, &renamed)
    });
    if told_apart {
        return refuse(CaptureMoveRefusal::NotTrackable);
    }
    let ws = input.workspace_id.as_str();
    let (version_id, files, live_page) = store.read_with(|conn| {
        let version_id = dohc_engine_domain::store::get_active_version_in(conn, ws)?.version_id;
        let files = files_below(conn, ws, &version_id, &outermost.history)?;
        let live_page =
            dohc_engine_sync::live_page_under_folder(conn, ws, &version_id, &outermost.history)?;
        Ok::<_, RuntimeError>((version_id, files, live_page))
    })?;
    // An open or shared page keeps its folder waiting, so most tries end here,
    // before the work on each file.
    if live_page.is_some() {
        return refuse(CaptureMoveRefusal::LivePage);
    }
    for (_, object_id, _) in &files {
        if leases.is_held(&DocKey::new(ws, &version_id, object_id)?) {
            return refuse(CaptureMoveRefusal::LiveSession);
        }
    }
    let not_captures = store.read_with(|conn| {
        let others = files.iter().filter(|(_, _, is_captures)| !is_captures);
        others
            .map(|(file, _, _)| {
                let kind = if captures_large_file(conn, ws, &version_id, file)? {
                    ProjectionTargetKind::LargeFile
                } else {
                    ProjectionTargetKind::Plaintext
                };
                let counted = head_on_disk_at(conn, ws, &version_id, file)?;
                Ok((file.clone(), kind, counted))
            })
            .collect::<Result<Vec<_>, DomainError>>()
    })?;
    // The rename makes each file capture's, and capture records its own file as
    // deleted once it can't take in the content.
    let probe = ProjectionProbe::new(root_dir).map_err(StorageError::persist_public)?;
    if not_captures
        .iter()
        .any(|(file, kind, _)| probe.unsaveable(file, *kind).is_some())
    {
        return refuse(CaptureMoveRefusal::NotTrackable);
    }
    let uncounted: Vec<&String> = not_captures
        .iter()
        .filter_map(|(file, _, counted)| (!counted).then_some(file))
        .collect();
    let on_disk = heads_on_disk(root_dir, &uncounted);
    let on_disk: HashMap<&String, String> = on_disk.into_iter().collect();
    let mut renames: Vec<CaptureMove> = files
        .into_iter()
        .map(|(from, _, _)| CaptureMove {
            workspace_id: input.workspace_id.clone(),
            version_id: version_id.clone(),
            to_path: path_on_disk(&input.folders, &from),
            sha256: on_disk.get(&from).cloned().unwrap_or_default(),
            from_path: from,
            kind: CaptureMoveKind::WithFolder,
            metadata_correlation_id: Some(input.correlation_id.clone()),
            author_json: input.author_json.clone(),
            now_ms: input.now_ms,
        })
        .collect();
    // In the order every other step sends a folder's files.
    renames.sort_by_key(|file| dohc_engine_files::marker_step_order(&file.to_path, false));
    let refused = Refused::default();
    let outcome = store.write_with(faults, |tx| {
        // Ask for every file before renaming any. A try that is refused then
        // has no renames to undo, which can hold up saves for seconds.
        for file in &renames {
            admit_in_tx(tx, file, &refused)?;
        }
        for file in &renames {
            rename_in_tx(tx, file, root_dir, leases, &refused)?;
        }
        Ok(())
    });
    match outcome {
        Ok(TxnOutcome::Committed(())) => Ok(RespelledFoldersOutcome::Recorded(
            renames
                .into_iter()
                .map(|file| (file.from_path, file.to_path))
                .collect(),
        )),
        Ok(TxnOutcome::Crashed { .. }) => Err(RuntimeError::OperationCrashed),
        Err(error) => match refused.0.take() {
            Some(refusal) => refuse(refusal),
            None => Err(error),
        },
    }
}

/// The files, none of them protected, that a version has in exactly `folder`
/// and the folders in it. Each comes with its object and whether its head is
/// capture's.
fn files_below(
    conn: &Connection,
    ws: &str,
    version_id: &str,
    folder: &str,
) -> Result<Vec<(String, String, bool)>, StorageError> {
    // "0" is the character after "/".
    conn.prepare_cached(
        "SELECT a.path, a.object_id, s.metadata_origin = ?4 FROM path_aliases a \
             JOIN snapshots s ON s.workspace_id = a.workspace_id \
               AND s.version_id = a.version_id AND s.object_id = a.object_id \
             WHERE a.workspace_id = ?1 AND a.version_id = ?2 \
               AND a.path > ?3 || '/' AND a.path < ?3 || '0' ORDER BY a.path",
    )
    .and_then(|mut files| {
        files
            .query_map(params![ws, version_id, folder, CAPTURE_ORIGIN], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })?
            .collect()
    })
    .map_err(StorageError::corrupt_public)
}

/// `path` with each folder of `folders` above it under its name on disk.
fn path_on_disk(folders: &[RespelledFolder], path: &str) -> String {
    match path.rsplit_once('/') {
        Some((folder, name)) => format!("{}/{name}", folder_on_disk(folders, folder)),
        None => path.to_owned(),
    }
}

/// `folder` with each folder of `folders` in it under its name on disk.
fn folder_on_disk(folders: &[RespelledFolder], folder: &str) -> String {
    let names: Vec<&str> = folders_above(folder)
        .chain([folder])
        .map(|above| {
            let respelled = folders.iter().find(|folder| folder.history == above);
            respelled.map_or(last_name(above), |folder| &folder.disk_name)
        })
        .collect();
    names.join("/")
}

/// Why a move was refused, once one is.
#[derive(Default)]
struct Refused(Cell<Option<CaptureMoveRefusal>>);

impl Refused {
    /// The error that rolls the transaction back.
    fn because(&self, refusal: CaptureMoveRefusal) -> RuntimeError {
        self.0.set(Some(refusal));
        RuntimeError::Sync(SyncError::RetryableState { reason: NOT_PAIRED })
    }
}

/// Check that the file can be renamed, changing nothing.
fn admit_in_tx(
    tx: &Transaction<'_>,
    input: &CaptureMove,
    refused: &Refused,
) -> Result<RenameTextFile, RuntimeError> {
    use CaptureMoveRefusal as Refusal;
    let (ws, ver) = (input.workspace_id.as_str(), input.version_id.as_str());
    let rename =
        capture_move_admit_in_tx(tx, input)?.map_err(|refusal| refused.because(refusal))?;
    // The checks dohc's own move runs: a live page's binding would stay
    // at the old path.
    for path in [rename.from_path.as_str(), rename.to_path.as_str()] {
        match dohc_engine_sync::ensure_no_adopted_owner_under_path(tx, ws, ver, path) {
            Err(SyncError::LiveDocumentBindingActive) => {
                return Err(refused.because(Refusal::LivePage));
            }
            other => other?,
        }
        if dohc_engine_sync::live_page_owned(tx, ws, ver, path)? {
            return Err(refused.because(Refusal::LivePage));
        }
    }
    Ok(rename)
}

fn rename_in_tx(
    tx: &Transaction<'_>,
    input: &CaptureMove,
    root_dir: &Path,
    leases: &LeaseRegistry,
    refused: &Refused,
) -> Result<RenameResult, RuntimeError> {
    use CaptureMoveRefusal as Refusal;
    let (ws, ver) = (input.workspace_id.as_str(), input.version_id.as_str());
    let rename = admit_in_tx(tx, input, refused)?;
    let result = rename_text_in_tx(tx, &rename, |_, _| Ok(()))?;
    let object_id = result.object.object_id.as_str();
    // An open document keeps the old path until it lets go, and a new
    // file at the new path may already have one.
    let new_file = derive_capture_object_id(ws, ver, &rename.to_path);
    for leased in [object_id, new_file.as_str()] {
        if leases.is_held(&DocKey::new(ws, ver, leased)?) {
            return Err(refused.because(Refusal::LiveSession));
        }
    }
    let resulting = if result.moment.after_content_kind == "text" {
        dohc_engine_sync::ResultingHead::Text {
            path: &result.after.path,
            text: &result.after.text,
        }
    } else {
        dohc_engine_sync::ResultingHead::BinaryOrAbsent
    };
    match dohc_engine_sync::reconcile_local_resulting_head_in_tx(
        tx,
        ws,
        ver,
        object_id,
        resulting,
        None,
        None,
        input.now_ms,
    ) {
        Ok(_) => {}
        Err(error @ SyncError::Storage(_)) => return Err(error.into()),
        Err(_) => return Err(refused.because(Refusal::FoldRefused)),
    }
    delete_file_search_index(tx, ws, ver, object_id)?;
    if result.moment.after_content_kind == "text" {
        upsert_file_search_index(
            tx,
            root_dir,
            ws,
            ver,
            object_id,
            &result.after.path,
            &result.after.text,
        )?;
    }
    journal_moment_outbound_in_tx(tx, ws, &result.moment.moment_id, false)?;
    Ok(result)
}
