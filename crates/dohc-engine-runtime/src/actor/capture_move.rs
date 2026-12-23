//! Record a move capture saw outside dohc as a rename of the same file.

use super::ActorHandle;
use super::capture::{WorkspaceRootGuard, confirm_absent_on_disk};
use super::journal::journal_moment_outbound_in_tx;
use super::versioned::with_local_file_mutation_cache_reset;
use crate::error::RuntimeError;
use crate::search::{delete_file_search_index, upsert_file_search_index};
use dohc_engine_collab::{DocKey, LeaseRegistry};
use dohc_engine_domain::{
    CaptureMove, CaptureMoveKind, CaptureMoveOutcome, CaptureMoveRefusal, capture_move_admit_in_tx,
    capture_moves_unrecorded_in, derive_capture_object_id, rename_text_in_tx,
};
use dohc_engine_storage::{EngineStore, FaultInjector, TxnOutcome};
use dohc_engine_sync::SyncError;
use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Rolls back a refused move. Never returned: the refusal is.
const NOT_PAIRED: &str = "capture-move-not-paired";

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
    let (ws, ver) = (input.workspace_id.as_str(), input.version_id.as_str());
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
    };
    if !left {
        return Ok(CaptureMoveOutcome::NotPaired(Refusal::FromPresent));
    }
    let refused = Cell::new(None);
    let refuse = |refusal| {
        refused.set(Some(refusal));
        RuntimeError::Sync(SyncError::RetryableState { reason: NOT_PAIRED })
    };
    let outcome = store.write_with(faults, |tx| {
        let rename = capture_move_admit_in_tx(tx, input)?.map_err(refuse)?;
        // The checks dohc's own move runs: a live page's binding would stay
        // at the old path.
        for path in [rename.from_path.as_str(), rename.to_path.as_str()] {
            match dohc_engine_sync::ensure_no_adopted_owner_under_path(tx, ws, ver, path) {
                Err(SyncError::LiveDocumentBindingActive) => return Err(refuse(Refusal::LivePage)),
                other => other?,
            }
            if dohc_engine_sync::live_page_owned(tx, ws, ver, path)? {
                return Err(refuse(Refusal::LivePage));
            }
        }
        let result = rename_text_in_tx(tx, &rename, |_, _| Ok(()))?;
        let object_id = result.object.object_id.as_str();
        // An open document keeps the old path until it lets go, and a new
        // file at the new path may already have one.
        let new_file = derive_capture_object_id(ws, ver, &rename.to_path);
        for leased in [object_id, new_file.as_str()] {
            if leases.is_held(&DocKey::new(ws, ver, leased)?) {
                return Err(refuse(Refusal::LiveSession));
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
            Err(_) => return Err(refuse(Refusal::FoldRefused)),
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
    });
    match outcome {
        Ok(TxnOutcome::Committed(result)) => Ok(CaptureMoveOutcome::Moved(Box::new(result))),
        Ok(TxnOutcome::Crashed { .. }) => Err(RuntimeError::OperationCrashed),
        Err(error) => match refused.take() {
            Some(refusal) => Ok(CaptureMoveOutcome::NotPaired(refusal)),
            None => Err(error),
        },
    }
}
