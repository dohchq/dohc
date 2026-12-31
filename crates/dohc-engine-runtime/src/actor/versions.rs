use super::ActorHandle;
use super::journal::journal_version_create_outbound_in_tx;
use super::materialization::{
    MaterializationReplayScope, SelfWriteRecorder, SupersededWrites, active_head_sha,
    end_superseded_writes, replay_pending_materializations, rollback_job_matches_active,
};
use super::set_aside::{
    Placement, SwitchLeaves, cancel_failed_arrivals, place_page_on_store, set_aside_now,
};
use super::switch_files::{
    SkippedFile, SwitchBlock, VersionSwitch, finish_active_version_on_store, is_secret_switch_job,
    recorded_secret_on_disk, switch_blocks, target_kind, unwritten_files, waiting_write_blocks,
};
use crate::error::RuntimeError;
use crate::search::{read_engine_search_policy, resolve_effective_policy};
use dohc_engine_crypto::{SecretDataKey, load_key_file};
use dohc_engine_domain::{
    CreateNamedVersion, DomainError, HistoryCursor, ListMomentsQuery, MomentPage, MomentRecord,
    SecretFileStore, SnapshotMetadata, VersionFileChangePage, VersionRecord, VersionedTextStore,
    list_secret_files_keyless, validate_addressable_plaintext_path,
};
use dohc_engine_files::floor::path_collision_key;
use dohc_engine_files::reconcile::is_access_marker;
use dohc_engine_files::{
    FileIdentity, PlacementHolds, ProjectionProbe, ProjectionTargetKind, ProjectionTargetState,
    SetAsideReason, Unsaveable, disk_spelling, may_share_entry, name_fits, name_is_impossible,
    remove_empty_directory_target,
};
use dohc_engine_storage::{
    EngineStore, FaultInjector, MaterializationJobSpec, MaterializationOperation, Preimage,
    StorageError, TxnOutcome, hex_sha256, put_binary_blob, upsert_projection_job,
};
use rusqlite::{OptionalExtension, params};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

pub use dohc_engine_domain::HistoryPageRead;

pub struct ActiveVersionSwitch {
    pub workspace_id: String,
    pub version_id: String,
    pub root_dir: PathBuf,
    pub self_writes: Arc<dyn SelfWriteRecorder>,
    pub now_ms: i64,
}

impl ActorHandle {
    pub async fn capture_sources(
        &self,
        workspace_id: String,
        version_id: String,
        paths: Vec<String>,
        bounds: dohc_engine_domain::store::SourceCaptureBounds,
    ) -> Result<dohc_engine_domain::store::SourceCapture, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .capture_sources(&workspace_id, &version_id, &paths, &bounds)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn compare_version_files_page(
        &self,
        workspace_id: String,
        source_version_id: String,
        target_version_id: String,
        after_path: Option<String>,
        limit: usize,
        include_base_drift: bool,
    ) -> Result<VersionFileChangePage, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .compare_version_files_page_with_drift(
                    &workspace_id,
                    &source_version_id,
                    &target_version_id,
                    after_path.as_deref(),
                    limit,
                    include_base_drift,
                )
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// Every version record in the workspace, oldest-first
    /// (`created_at_ms, name, version_id`) — the read behind `versions.list`.
    pub async fn list_versions(
        &self,
        workspace_id: String,
    ) -> Result<Vec<VersionRecord>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .list_versions(&workspace_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn set_version_archived(
        &self,
        workspace_id: String,
        version_id: String,
        archived_at_ms: Option<i64>,
        faults: Arc<dyn FaultInjector>,
    ) -> Result<VersionRecord, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .set_version_archived(&workspace_id, &version_id, archived_at_ms, faults.as_ref())
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// One page of snapshot METADATA (no body hydration) — the listing read
    /// behind `versionedText.list`.
    pub async fn list_snapshot_metadata(
        &self,
        workspace_id: String,
        version_id: String,
        after_path: Option<String>,
        limit: usize,
    ) -> Result<Vec<SnapshotMetadata>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .list_snapshot_metadata(&workspace_id, &version_id, after_path.as_deref(), limit)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn list_moments(&self, query: ListMomentsQuery) -> Result<MomentPage, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .list_moments(&query)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn list_moments_with_bodies(
        &self,
        query: ListMomentsQuery,
        hydrate_bodies: bool,
    ) -> Result<MomentPage, RuntimeError> {
        self.run(move |store, _| {
            let store = VersionedTextStore::new(store);
            if hydrate_bodies {
                store.list_moments(&query)
            } else {
                store.list_moments_metadata(&query)
            }
            .map_err(RuntimeError::from)
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn history_page(
        &self,
        workspace_id: String,
        version_id: Option<String>,
        object_id: Option<String>,
        operation_id: Option<String>,
        path_prefix: Option<String>,
        limit: usize,
        cursor: Option<HistoryCursor>,
    ) -> Result<HistoryPageRead, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .history_page(
                    &workspace_id,
                    version_id.as_deref(),
                    object_id.as_deref(),
                    operation_id.as_deref(),
                    path_prefix.as_deref(),
                    limit,
                    cursor,
                )
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn history_day_pages(
        &self,
        workspace_id: String,
        start_ms: i64,
        end_ms: i64,
    ) -> Result<Vec<dohc_engine_domain::HistoryDayPage>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .history_day_pages(&workspace_id, start_ms, end_ms)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn get_moment(
        &self,
        workspace_id: String,
        moment_id: String,
    ) -> Result<Option<MomentRecord>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .get_moment(&workspace_id, &moment_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// The workspace's active version id (falling back to main), read on the
    /// actor thread. The capture driver targets this so captures land in the
    /// version the user is actually on (TS oracle parity).
    pub async fn active_version_id(&self, workspace_id: String) -> Result<String, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .get_active_version(&workspace_id)
                .map(|version| version.version_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn active_version(
        &self,
        workspace_id: String,
    ) -> Result<VersionRecord, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .get_active_version(&workspace_id)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn ensure_main_version(
        &self,
        workspace_id: String,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<VersionRecord, RuntimeError> {
        self.run_unless_cancelled(token, move |store, _| {
            VersionedTextStore::new(store)
                .ensure_main_version(&workspace_id, "main", now_ms, faults.as_ref())
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn set_active_version(
        &self,
        input: ActiveVersionSwitch,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<VersionSwitch, RuntimeError> {
        let stayed = Arc::clone(&self.stayed_files);
        self.run(move |store, _cache| {
            let mut stayed = stayed
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            switch_active_version_on_store(
                store,
                &input.workspace_id,
                &input.version_id,
                &input.root_dir,
                &mut stayed,
                input.self_writes.as_ref(),
                input.now_ms,
                faults.as_ref(),
                &token,
            )
        })
        .await
    }

    pub async fn create_named_version(
        &self,
        input: CreateNamedVersion,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<VersionRecord, RuntimeError> {
        self.run_unless_cancelled(token, move |store, _| {
            VersionedTextStore::new(store)
                .create_named_version_with(&input, faults.as_ref(), |tx, record| {
                    journal_version_create_outbound_in_tx(tx, record, &input.from_version_id)
                })
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn preflight_create_named_version(
        &self,
        input: CreateNamedVersion,
        token: CancellationToken,
    ) -> Result<Option<VersionRecord>, RuntimeError> {
        self.run_unless_cancelled(token, move |store, _| {
            VersionedTextStore::new(store)
                .preflight_create_named_version(&input)
                .map_err(RuntimeError::from)
        })
        .await
    }
}

pub struct ApprovedHead {
    pub disk: Preimage,
    pub pull: Option<PullTarget>,
}

pub struct PullTarget {
    pub version_id: String,
    /// None requires the path to have no head.
    pub head: Option<String>,
    pub keep_original: bool,
    pub draft_stamp: Option<String>,
    /// The disk identity and reserved kept name in a desktop move receipt.
    pub move_original: Option<(String, String)>,
}

pub(super) struct SwitchProjection {
    /// Only the current actor turn may move this exact original. A pending
    /// job on its own can only place into an empty name.
    keep_original: Option<dohc_engine_files::materialize::PullOriginal>,
    pub(super) spec: MaterializationJobSpec,
    pub(super) operation: MaterializationOperation,
}

impl SwitchProjection {
    pub(super) fn is_secret(&self) -> bool {
        is_secret_switch_job(&self.spec.job_id)
    }
}

struct SwitchSnapshotMeta {
    path: String,
    updated_at_ms: i64,
    content_sha256: String,
    captured: bool,
    binary_with_text_copy: bool,
}

fn list_switch_snapshot_metadata(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
) -> Result<Vec<SwitchSnapshotMeta>, RuntimeError> {
    store
        .read_with(|conn| {
            let mut stmt = conn
                .prepare_cached(
                    "SELECT s.path, s.updated_at_ms, COALESCE(s.content_kind, 'text'), \
                     b.sha256, bb.sha256, s.metadata_origin = 'capture', \
                     EXISTS(SELECT 1 FROM blobs WHERE sha256 = s.binary_sha256) \
                     FROM snapshots s \
                     LEFT JOIN blobs b ON b.sha256 = s.blob_sha256 \
                     LEFT JOIN binary_blobs bb ON bb.sha256 = s.binary_sha256 \
                     WHERE s.workspace_id = ?1 AND s.version_id = ?2 \
                     ORDER BY s.path",
                )
                .map_err(StorageError::corrupt_public)?;
            let rows = stmt
                .query_map(params![workspace_id, version_id], |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<String>>(4)?,
                        row.get::<_, bool>(5)?,
                        row.get::<_, bool>(6)?,
                    ))
                })
                .map_err(StorageError::corrupt_public)?;
            let mut out = Vec::new();
            for row in rows {
                let (
                    path,
                    updated_at_ms,
                    content_kind,
                    text_sha,
                    binary_sha,
                    captured,
                    binary_with_text_copy,
                ) = row.map_err(StorageError::corrupt_public)?;
                let content_sha256 = match content_kind.as_str() {
                    "text" => text_sha.ok_or(DomainError::StateCorrupt {
                        reason: "text snapshot is missing its blob",
                    })?,
                    "binary" => binary_sha.ok_or(DomainError::StateCorrupt {
                        reason: "binary snapshot is missing its blob",
                    })?,
                    _ => {
                        return Err(DomainError::StateCorrupt {
                            reason: "snapshot has an unknown content kind",
                        });
                    }
                };
                out.push(SwitchSnapshotMeta {
                    path,
                    updated_at_ms,
                    content_sha256,
                    captured,
                    binary_with_text_copy,
                });
            }
            Ok::<_, DomainError>(out)
        })
        .map_err(RuntimeError::from)
}

fn stage_empty_blob_if_deleting(
    tx: &rusqlite::Transaction<'_>,
    projections: &[SwitchProjection],
) -> Result<(), StorageError> {
    if projections
        .iter()
        .any(|projection| projection.operation == MaterializationOperation::Delete)
    {
        put_binary_blob(tx, &[])?;
    }
    Ok(())
}

// A text copy can share a binary head's digest. Verify the binary itself
// when that copy could satisfy the text-first materialization read.
fn verify_binary_head(conn: &rusqlite::Connection, sha: &str) -> Result<(), StorageError> {
    if !dohc_engine_storage::is_stored_in_parts(conn, sha)?
        && dohc_engine_storage::get_binary_blob(conn, sha)?.is_none()
    {
        return Err(StorageError::BlobIntegrity {
            sha256: sha.to_owned(),
        });
    }
    Ok(())
}

fn verify_inline_blob(conn: &rusqlite::Connection, sha: &str) -> Result<(), StorageError> {
    // The large-file writer verifies part-backed content while streaming it.
    if !dohc_engine_storage::is_large_content(conn, sha)?
        && dohc_engine_storage::blob::get_materialization_blob(conn, sha)?.is_none()
    {
        return Err(StorageError::BlobIntegrity {
            sha256: sha.to_owned(),
        });
    }
    Ok(())
}

/// Verify the distinct inline blobs referenced by scheduled write projections
/// before committing any write/delete jobs or active-version updates, so a
/// corrupt inline payload can never let a paired delete commit and unlink the
/// intact source before write replay detects the integrity failure.
fn verify_scheduled_blobs_in_tx(
    tx: &rusqlite::Transaction<'_>,
    projections: &[SwitchProjection],
) -> Result<(), StorageError> {
    let mut checked: HashSet<&str> = HashSet::new();
    for projection in projections {
        if projection.operation != MaterializationOperation::Write || projection.is_secret() {
            continue;
        }
        let sha = projection.spec.content_sha256.as_str();
        if !checked.insert(sha) {
            continue;
        }
        verify_inline_blob(tx, sha)?;
    }
    Ok(())
}

/// Preflight the distinct inline blobs referenced by writes in a sync page that
/// also contains deletes, before any earlier delete batch commits and replays.
/// This covers dependent cross-batch pairs such as case-only renames
/// (`old.md` -> `Old.md`) and file/folder replacements while streaming one
/// inline payload at a time.
fn preflight_relay_page_blobs(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    page: &[(
        Vec<String>,
        dohc_engine_sync::MomentMaterializationChange,
        bool,
    )],
    token: &CancellationToken,
) -> Result<(), RuntimeError> {
    let has_delete = page.iter().any(|(_, _, has_head)| !has_head);
    if !has_delete
        || !page
            .iter()
            .any(|(_, change, has_head)| *has_head && change.content_kind != "secret")
    {
        return Ok(());
    }
    store.read_with(|conn| {
        let mut checked: HashSet<String> = HashSet::new();
        for (_, change, has_head) in page {
            if !*has_head || change.content_kind == "secret" {
                continue;
            }
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            if let Some(sha) =
                relay_ordinary_head_sha_in_conn(conn, workspace_id, version_id, &change.path)?
                && !checked.contains(&sha)
            {
                verify_inline_blob(conn, &sha)?;
                checked.insert(sha);
            }
        }
        Ok(())
    })
}

pub(super) fn projection_preimage(state: &ProjectionTargetState) -> Option<Preimage> {
    match state {
        ProjectionTargetState::Absent => Some(Preimage::Absent),
        ProjectionTargetState::Text { sha256 } | ProjectionTargetState::Binary { sha256 } => {
            Some(Preimage::Present(sha256.clone()))
        }
        ProjectionTargetState::UntrackedContent | ProjectionTargetState::Unreadable => None,
    }
}

/// Equal bytes need no write, whichever kind the snapshot and the disk file
/// have. A snapshot stored as binary before its path was read as text still
/// matches the same bytes on disk.
fn projection_matches(state: &ProjectionTargetState, desired_sha256: &str) -> bool {
    matches!(
        state,
        ProjectionTargetState::Text { sha256 } | ProjectionTargetState::Binary { sha256 }
            if sha256 == desired_sha256
    )
}

pub(super) use dohc_engine_domain::switch_projection_job_id;

/// `path`'s segments as a disk that ignores case or normalization names them.
fn path_key(path: &str) -> Vec<String> {
    path.split('/')
        .map(dohc_engine_sync::collision_key)
        .collect()
}

fn is_inside(path: &[String], ancestor: &[String]) -> bool {
    path.len() > ancestor.len() && path.starts_with(ancestor)
}

/// Whether a real folder, not a link to one, stands at `path`.
pub(super) fn is_folder(root_dir: &std::path::Path, path: &str) -> bool {
    std::fs::symlink_metadata(root_dir.join(path)).is_ok_and(|metadata| metadata.is_dir())
}

/// The previous version's paths of both kinds, read the first time a switch
/// write meets a real folder, which few switches do.
struct PreviousPaths<'v> {
    workspace_id: &'v str,
    version_id: &'v str,
    paths: Option<Vec<String>>,
}

impl<'v> PreviousPaths<'v> {
    fn new(workspace_id: &'v str, version_id: &'v str) -> Self {
        Self {
            workspace_id,
            version_id,
            paths: None,
        }
    }

    fn get(&mut self, store: &EngineStore) -> Result<&[String], RuntimeError> {
        if self.paths.is_none() {
            let (workspace_id, version_id) = (self.workspace_id, self.version_id);
            self.paths = Some(store.read_with(|connection| {
                connection
                    .prepare_cached(
                        "SELECT path FROM snapshots WHERE workspace_id = ?1 AND version_id = ?2 \
                         UNION ALL SELECT path FROM secret_files \
                         WHERE workspace_id = ?1 AND version_id = ?2",
                    )
                    .and_then(|mut statement| {
                        statement
                            .query_map(params![workspace_id, version_id], |row| row.get(0))?
                            .collect::<Result<Vec<String>, _>>()
                    })
                    .map_err(StorageError::corrupt_public)
            })?);
        }
        Ok(self.paths.as_deref().unwrap_or_default())
    }
}

/// Whether a switch writing a file at `path` may replace a real folder there:
/// one of the `listed` paths, or one of the previous version's paths of
/// either kind, lies inside that folder. So a folder holding only secrets
/// can give way to a plaintext file, and the reverse.
/// [`keep_folder_writes_the_switch_clears`] then decides.
fn replaces_folder<'a>(
    store: &EngineStore,
    root_dir: &std::path::Path,
    path: &str,
    listed: impl IntoIterator<Item = &'a str>,
    previous: &mut PreviousPaths<'_>,
) -> Result<bool, RuntimeError> {
    if !is_folder(root_dir, path) {
        return Ok(false);
    }
    let folder = path_key(path);
    let inside = |inner: &str| is_inside(&path_key(inner), &folder);
    Ok(listed.into_iter().any(inside) || previous.get(store)?.iter().any(|inner| inside(inner)))
}

/// Keep a switch write that replaces a real folder only when the switch
/// clears that folder: every file in it is one the switch deletes or, for a
/// plaintext write, a held file, which the write then waits for. Folders and
/// files the OS writes go with it. Anything else keeps the folder, and the
/// file is not written, as for any path with untracked content. Returns each
/// write it left out.
fn keep_folder_writes_the_switch_clears(
    store: &EngineStore,
    root_dir: &std::path::Path,
    holds: &PlacementHolds,
    projections: &mut Vec<SwitchProjection>,
) -> Vec<SkippedFile> {
    let mut left_out = Vec::new();
    // Exact spelling: on a disk that tells `trip.md` from `TRIP.md`, a delete
    // of one does not clear the other.
    let deleted: HashSet<String> = projections
        .iter()
        .filter(|projection| projection.operation == MaterializationOperation::Delete)
        .map(|projection| projection.spec.target_path.clone())
        .collect();
    projections.retain(|projection| {
        let path = projection.spec.target_path.as_str();
        if projection.operation != MaterializationOperation::Write
            || !matches!(projection.spec.preimage, Preimage::Absent)
            || holds.get(path).is_some()
            || !is_folder(root_dir, path)
        {
            return true;
        }
        let secret = projection.is_secret();
        // Only a file this switch deletes clears. A plaintext write may then
        // wait on a held file's delete, but any hold that replay would match
        // keeps a secret write out.
        let cleared = |inner: &str| deleted.contains(inner) && (!secret || !holds.blocks(inner));
        let clears =
            super::materialization::folder_tree_clears(store, root_dir, path, &cleared, false);
        if !clears {
            left_out.push(SkippedFile {
                path: path.to_owned(),
                operation: MaterializationOperation::Write,
                kind: target_kind(secret),
                unreadable: false,
            });
        }
        clears
    });
    left_out
}

/// Remove each folder above `path` that is empty, nearest first, through
/// `top` in any case, or to the root when `top` is `None`. Walks past a
/// folder already gone, which an interrupted pass removed, and stops at the
/// first that stays: one with content, or one that cannot go, which a later
/// write there reports.
fn remove_emptied_folders(
    store: &EngineStore,
    root_dir: &std::path::Path,
    path: &str,
    top: Option<&str>,
) {
    let top = top.map(path_key);
    let mut parent = path;
    while let Some((folder, _)) = parent.rsplit_once('/') {
        if !matches!(
            remove_empty_directory_target(store, root_dir, folder),
            Ok(true)
        ) && std::fs::symlink_metadata(root_dir.join(folder)).is_ok()
        {
            break;
        }
        if top.as_deref() == Some(path_key(folder).as_slice()) {
            break;
        }
        parent = folder;
    }
}

/// Enqueue one batch of a sync page in one transaction and materialize it in
/// one replay. Clears `projections` and adds the batch's deletes to
/// `deleted`.
#[allow(
    clippy::too_many_arguments,
    reason = "relay pages reuse one hold snapshot across dependent batches"
)]
fn run_relay_batch(
    store: &mut EngineStore,
    root_dir: &std::path::Path,
    workspace_id: &str,
    self_writes: &dyn SelfWriteRecorder,
    holds: &PlacementHolds,
    projections: &mut Vec<SwitchProjection>,
    deleted: &mut Vec<String>,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    if projections.is_empty() {
        return Ok(());
    }
    let batch = std::mem::take(projections);
    let targets: HashSet<String> = if holds.is_empty() {
        HashSet::new()
    } else {
        batch
            .iter()
            .map(|projection| path_collision_key(&projection.spec.target_path))
            .collect()
    };
    let outcome = store.write_with(&dohc_engine_storage::NoFaults, |tx| {
        complete_held_switch_jobs(tx, workspace_id, holds, now_ms, |_, path| {
            targets.contains(&path_collision_key(path))
        })?;
        verify_scheduled_blobs_in_tx(tx, &batch)?;
        stage_empty_blob_if_deleting(tx, &batch)?;
        for projection in &batch {
            upsert_projection_job(tx, &projection.spec, projection.operation)?;
        }
        Ok::<_, StorageError>(())
    })?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RuntimeError::OperationCrashed);
    }
    let mut selected = HashSet::new();
    let mut originals = HashMap::new();
    for projection in batch {
        if let Some(original) = projection.keep_original {
            originals.insert(projection.spec.job_id.clone(), original);
        }
        if projection.operation == MaterializationOperation::Delete {
            deleted.push(projection.spec.target_path);
        }
        selected.insert(projection.spec.job_id);
    }
    #[cfg(test)]
    let faults = tests::RELAY_FAULTS.with(|faults| faults.borrow().clone());
    #[cfg(test)]
    let faults = faults.as_deref().unwrap_or(&dohc_engine_storage::NoFaults);
    #[cfg(not(test))]
    let faults = &dohc_engine_storage::NoFaults;
    let replay = replay_pending_materializations(
        store,
        root_dir,
        MaterializationReplayScope {
            holds: Some(holds),
            self_writes: Some(self_writes),
            planned_against_active_heads: true,
            pull_originals: Some(&originals),
            ..MaterializationReplayScope::new(workspace_id)
        },
        now_ms,
        faults,
        Some(&selected),
        false,
    )?;
    let failed_jobs = replay.failed + selected.len().saturating_sub(replay.selected_seen);
    if failed_jobs > 0 {
        let mut blocked = waiting_write_blocks(store, workspace_id, root_dir, &replay.failed_jobs)?;
        blocked.retain(|file| file.block != SwitchBlock::Unwritten);
        if blocked.is_empty() {
            return Err(RuntimeError::ActiveVersionMaterializationIncomplete { failed_jobs });
        }
        blocked.sort_by(|a, b| a.path.cmp(&b.path));
        return Err(RuntimeError::PageFilesBlocked(blocked));
    }
    Ok(())
}

#[allow(
    clippy::too_many_arguments,
    reason = "durable projection fields remain explicit at each planner branch"
)]
fn planned_projection(
    workspace_id: &str,
    version_id: &str,
    path: String,
    operation: MaterializationOperation,
    content_sha256: String,
    preimage: Preimage,
    target_generation: i64,
    now_ms: i64,
    secret: bool,
) -> SwitchProjection {
    SwitchProjection {
        keep_original: None,
        spec: MaterializationJobSpec {
            job_id: switch_projection_job_id(
                workspace_id,
                version_id,
                &path,
                operation,
                &content_sha256,
                secret,
            ),
            workspace_id: workspace_id.to_owned(),
            target_path: path,
            content_sha256,
            preimage,
            target_generation,
            now_ms,
        },
        operation,
    }
}

fn complete_held_switch_jobs(
    tx: &rusqlite::Transaction<'_>,
    workspace: &str,
    holds: &PlacementHolds,
    now_ms: i64,
    selected: impl Fn(&str, &str) -> bool,
) -> Result<(), StorageError> {
    if holds.is_empty() {
        return Ok(());
    }
    let jobs = dohc_engine_storage::pending_switch_jobs_in(tx, workspace)?;
    for (id, path) in jobs {
        if holds.blocks(&path) && selected(&id, &path) {
            tx.execute("UPDATE materialization_jobs SET status='complete',completed_at_ms=?2 WHERE job_id=?1",params![id,now_ms]).map_err(StorageError::persist_public)?;
        }
    }
    Ok(())
}

fn projection_target_contains<'a>(
    root: &std::path::Path,
    path: &str,
    targets: &HashSet<&'a str>,
    case_paths: &mut Option<HashMap<String, Vec<&'a str>>>,
) -> bool {
    projection_target_alias(root, path, targets, case_paths).is_some()
}

pub(super) fn projection_target_alias<'a>(
    root: &std::path::Path,
    path: &str,
    targets: &HashSet<&'a str>,
    case_paths: &mut Option<HashMap<String, Vec<&'a str>>>,
) -> Option<&'a str> {
    if let Some(target) = targets.get(path) {
        return Some(*target);
    }
    let aliases = case_paths.get_or_insert_with(|| {
        let mut aliases: HashMap<String, Vec<&str>> = HashMap::new();
        for target in targets {
            aliases
                .entry(path_collision_key(target))
                .or_default()
                .push(target);
        }
        aliases
    });
    let candidates = aliases.get(&path_collision_key(path))?;
    candidates
        .iter()
        .copied()
        .find(|target| may_share_entry(root, path, target))
}

/// The heads of one version, with their content kinds, grouped by how a disk
/// that ignores case or normalization names their paths.
struct AliasHeads(HashMap<String, Vec<(String, &'static str)>>);

impl AliasHeads {
    fn cached_owners(
        cache: &mut Option<Self>,
        store: &EngineStore,
        workspace_id: &str,
        version_id: &str,
        root: &std::path::Path,
        path: &str,
    ) -> Result<Vec<(String, &'static str)>, RuntimeError> {
        let heads = match cache {
            Some(heads) => heads,
            None => cache.insert(Self::load(store, workspace_id, version_id)?),
        };
        Ok(heads.owners(root, path))
    }

    fn load(
        store: &EngineStore,
        workspace_id: &str,
        version_id: &str,
    ) -> Result<Self, RuntimeError> {
        let heads: Vec<(String, String)> = store.read_with(|connection| {
            let mut statement = connection
                .prepare(
                    "SELECT a.path, COALESCE(s.content_kind, 'text') FROM path_aliases a \
                     JOIN snapshots s ON s.workspace_id = a.workspace_id \
                     AND s.version_id = a.version_id AND s.object_id = a.object_id \
                     WHERE a.workspace_id = ?1 AND a.version_id = ?2 \
                     UNION SELECT path, 'secret' FROM secret_files \
                     WHERE workspace_id = ?1 AND version_id = ?2",
                )
                .map_err(StorageError::corrupt_public)?;
            let rows = statement
                .query_map(params![workspace_id, version_id], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .map_err(StorageError::corrupt_public)?;
            rows.collect::<Result<Vec<_>, _>>()
                .map_err(StorageError::corrupt_public)
        })?;
        let mut grouped: HashMap<String, Vec<(String, &'static str)>> = HashMap::new();
        for (path, kind) in heads {
            let kind = match kind.as_str() {
                "secret" => "secret",
                "binary" => "binary",
                _ => "text",
            };
            grouped
                .entry(path_collision_key(&path))
                .or_default()
                .push((path, kind));
        }
        Ok(Self(grouped))
    }

    /// The heads, with their content kinds and in path order, at other
    /// spellings of `path` that reach the file `path` reaches, as they do on a
    /// disk that ignores case. They own the file, so a delete at `path` must
    /// leave it to them.
    fn owners(&self, root: &std::path::Path, path: &str) -> Vec<(String, &'static str)> {
        let Some(candidates) = self.0.get(&path_collision_key(path)) else {
            return Vec::new();
        };
        let mut owners: Vec<_> = candidates
            .iter()
            .filter(|(head, _)| head != path && may_share_entry(root, path, head))
            .cloned()
            .collect();
        owners.sort();
        owners
    }
}

#[cfg(windows)]
pub enum ProtectedPlacement {
    Done,
    Changed,
    Keep,
}

#[cfg(windows)]
pub struct ProtectedPull {
    pub now_ms: i64,
    pub version: String,
    pub path: String,
    pub delete: bool,
    pub observed: Option<dohc_engine_crypto::SecretPlaintext>,
    pub copy_id: Option<String>,
}

#[cfg(windows)]
impl ActorHandle {
    pub async fn clear_protected_staging(&self, root: PathBuf) -> Result<(), RuntimeError> {
        self.run(move |_store, _cache| {
            dohc_engine_files::materialize::clear_protected_staging(&root)?;
            Ok(())
        })
        .await
    }

    /// A protected pull must neither leave ordinary recovery artifacts nor
    /// retire a file captured while its relay page was being redelivered.
    pub async fn place_protected_pull(
        &self,
        workspace: String,
        root: PathBuf,
        pull: ProtectedPull,
        key: Option<SecretDataKey>,
    ) -> Result<ProtectedPlacement, RuntimeError> {
        let ProtectedPull {
            now_ms,
            version,
            path,
            delete,
            observed,
            copy_id,
        } = pull;
        use dohc_engine_crypto::SecretPlaintext;
        use dohc_engine_files::materialize::{place_protected_pull, pull_target_held};
        self.run(move |store, _cache| {
            let holds = PlacementHolds::load(store, &workspace)?;
            if store.is_passive()
                || VersionedTextStore::new(store)
                    .get_active_version(&workspace)?
                    .version_id
                    != version
                || dohc_engine_domain::validate_secret_path(&path)? != path
                || !name_fits(&root, &path)
                || observed
                    .as_ref()
                    .is_some_and(|s| s.len() > dohc_engine_domain::MAX_SECRET_FILE_BYTES)
                || pull_target_held(store, &root, &workspace, &path, &holds)?
            {
                return Err(DomainError::ConflictStaleTarget.into());
            }
            let absent_delete = delete && observed.is_none();
            let owned = store.read_with(|conn| {
                dohc_engine_domain::secret_tip_capture_owned(conn, &workspace, &version, &path)
            })?;
            let incoming = if delete {
                // A previous run can retire the removal just before a crash
                // leaves its cursor behind. Never delete a new occupant then.
                if owned.is_some()
                    || !super::set_aside::protected_removal_pending(
                        store, &workspace, &version, &path,
                    )?
                    || (reaches_other_spelling(&root, &path)
                        && !AliasHeads::load(store, &workspace, &version)?
                            .owners(&root, &path)
                            .is_empty())
                {
                    return Ok(ProtectedPlacement::Done);
                }
                // Check occupancy only for an outstanding removal. A file
                // created after a completed one must not block locked replay.
                if absent_delete && !super::set_aside::protected_file_gone(&root, &path) {
                    return Ok(ProtectedPlacement::Changed);
                }
                None
            } else {
                // A local capture already owns this tip. Vacating it, even
                // briefly, could turn an interrupted replacement into a delete.
                if owned == Some(true) {
                    return Ok(ProtectedPlacement::Done);
                }
                if owned != Some(false)
                    || has_head(store, &workspace, &version, &path, false)?
                    || super::set_aside::protected_name_taken(
                        store, &workspace, &version, &root, &path,
                    )?
                {
                    return Err(DomainError::ConflictStaleTarget.into());
                }
                // Unlock can reach this path without a planned relay page.
                // Respect the same storage decision before touching the file.
                if let Some(reason) = dohc_engine_files::set_aside_reason(
                    &root,
                    &path,
                    true,
                    &read_engine_search_policy(&root),
                ) {
                    super::set_aside::set_aside(
                        store,
                        &workspace,
                        &version,
                        &[(path, reason)],
                        now_ms,
                    )?;
                    return Ok(ProtectedPlacement::Done);
                }
                Some(
                    SecretFileStore::new(
                        store,
                        key.as_ref().ok_or(DomainError::ConflictStaleTarget)?,
                    )
                    .materialize_secret_file(&workspace, &version, &path)?
                    .ok_or(DomainError::ConflictStaleTarget)?,
                )
            };
            // Decide whether the pull still applies before asking desktop
            // to keep anything. Revalidate when it returns with the copy.
            let mut copy = None;
            if let Some(disk) = &observed
                && Some(disk) != incoming.as_ref()
            {
                let secrets = SecretFileStore::new(
                    store,
                    key.as_ref().ok_or(DomainError::ConflictStaleTarget)?,
                );
                let mut recorded =
                    secrets.secret_text_recorded(&workspace, &path, disk.as_bytes())?;
                if !recorded
                    && let Ok(Some(stored)) =
                        dohc_engine_files::reconcile::disk_spelling(&root, &path)
                    && stored != path
                    && path_collision_key(&stored) == path_collision_key(&path)
                    && dohc_engine_domain::validate_secret_path(&stored).is_ok()
                {
                    recorded =
                        secrets.secret_text_recorded(&workspace, &stored, disk.as_bytes())?;
                }
                if !recorded {
                    let Some(id) = copy_id.as_deref() else {
                        return Ok(ProtectedPlacement::Keep);
                    };
                    copy = Some((version.as_str(), id));
                }
            }
            if !delete
                && observed.is_none()
                && is_folder(&root, &path)
                && super::materialization::empty_tree_stays(store, &root, &holds, &path)
            {
                return Err(DomainError::ConflictStaleTarget.into());
            }
            let placement = if absent_delete {
                // The old file is gone. Spend the removal just as we would
                // for an absent name, before a new file can take its place.
                Ok(())
            } else {
                place_protected_pull(
                    &root,
                    &path,
                    observed.as_ref().map(SecretPlaintext::as_bytes),
                    incoming.as_ref().map(SecretPlaintext::as_bytes),
                    copy,
                )
            };
            match placement {
                Ok(()) => {
                    // First sight during reconciliation does not claim a
                    // foreign tip. Record the verified placement here, so
                    // an immediate user deletion can retire it normally.
                    if incoming.is_some() {
                        SecretFileStore::new(
                            store,
                            key.as_ref().ok_or(DomainError::ConflictStaleTarget)?,
                        )
                        .mark_tip_materialized(
                            &workspace,
                            &version,
                            &path,
                            now_ms,
                            &dohc_engine_storage::NoFaults,
                        )?;
                    } else {
                        // A later file may block the page before cursor
                        // commit. This deletion has already been spent.
                        let outcome = store.write_with(&dohc_engine_storage::NoFaults, |tx| {
                            dohc_engine_storage::pulled_removals::clear_in(
                                tx,
                                &workspace,
                                &version,
                                &path,
                                &path_collision_key(&path),
                            )?;
                            Ok::<_, DomainError>(())
                        })?;
                        if matches!(outcome, TxnOutcome::Crashed { .. }) {
                            return Err(RuntimeError::OperationCrashed);
                        }
                    }
                    Ok(ProtectedPlacement::Done)
                }
                Err(dohc_engine_files::MaterializeError::StaleTarget) => {
                    Ok(ProtectedPlacement::Changed)
                }
                Err(error) => Err(error.into()),
            }
        })
        .await
    }
}

/// Group previous placements once for this batch. Only a name the disk
/// resolves to this exact entry can establish which bytes were here last.
fn previous_placements(
    store: &EngineStore,
    workspace: &str,
    approved: &HashMap<String, ApprovedHead>,
) -> Result<HashMap<String, Vec<String>>, StorageError> {
    let mut names: HashMap<String, Vec<String>> = approved
        .iter()
        .filter(|(_, file)| file.pull.as_ref().is_some_and(|pull| pull.keep_original))
        .map(|(path, _)| (path_collision_key(path), Vec::new()))
        .collect();
    store.read_with(|conn| {
        let mut query = conn.prepare_cached(
            "SELECT DISTINCT target_path FROM materialization_jobs WHERE workspace_id IN (?1, '') AND status='complete'"
        ).map_err(StorageError::corrupt_public)?;
        let paths = query.query_map([workspace], |row| row.get::<_, String>(0)).map_err(StorageError::corrupt_public)?;
        for path in paths {
            let path = path.map_err(StorageError::corrupt_public)?;
            if let Some(group) = names.get_mut(&path_collision_key(&path)) {
                group.push(path);
            }
        }
        Ok(names)
    })
}

/// History may have several earlier names even when the current disk
/// spelling matches the incoming one. A matching collision key alone is
/// insufficient on case-sensitive volumes or for distinct hard links.
fn placement_spellings<'a>(
    root: &std::path::Path,
    path: &'a str,
    candidates: &'a [String],
) -> Vec<&'a str> {
    let mut paths = vec![path];
    if candidates.iter().all(|candidate| candidate == path) {
        return paths;
    }
    let Ok(Some(stored)) = dohc_engine_files::reconcile::disk_spelling(root, path) else {
        return Vec::new();
    };
    let folder = stored.rsplit_once('/').map_or("", |(dir, _)| dir);
    for candidate in candidates {
        if candidate == path {
            continue;
        }
        let parent = candidate.rsplit_once('/').map_or("", |(dir, _)| dir);
        if dohc_engine_files::folder_names::only_respells(root, parent, folder)
            && root
                .join(candidate)
                .symlink_metadata()
                .is_ok_and(|m| m.is_file())
            && dohc_engine_files::reconcile::disk_spelling(root, candidate)
                .ok()
                .flatten()
                .as_ref()
                == Some(&stored)
        {
            paths.push(candidate.as_str());
        }
    }
    paths
}

/// Whether the disk might reach `path`'s file through another spelling. A
/// path with other than ASCII characters can differ in Unicode case or
/// normalization, which this can't test, so it counts. An ASCII segment has two
/// other spellings: its letters in the other case reach the file in a folder
/// that ignores case, and its `;`, `` ` `` and `K` written as the only other
/// characters Unicode normalizes to them reach it in a folder that ignores
/// normalization. A disk that keeps every spelling apart needs no owner lookup.
fn reaches_other_spelling(root: &std::path::Path, path: &str) -> bool {
    if !path.is_ascii() {
        return true;
    }
    let segments: Vec<&str> = path.split('/').collect();
    (0..segments.len()).any(|index| {
        let swapped: String = segments[index]
            .chars()
            .map(|c| {
                if c.is_ascii_lowercase() {
                    c.to_ascii_uppercase()
                } else {
                    c.to_ascii_lowercase()
                }
            })
            .collect();
        let composed = dohc_engine_files::floor::look_alike_spelling(segments[index]);
        [swapped, composed].iter().any(|spelling| {
            if spelling == segments[index] {
                return false;
            }
            let mut probe = segments.clone();
            probe[index] = spelling;
            root.join(probe.join("/")).exists()
        })
    })
}

/// Whether the disk stores the file `path` reaches under another spelling of
/// its last segment. Not when the disk can't say, so an owner keeps the file.
fn stored_spelling_differs(root: &std::path::Path, path: &str) -> bool {
    let leaf = path.rsplit('/').next().unwrap_or(path);
    disk_spelling(root, path)
        .ok()
        .flatten()
        .is_some_and(|file| file.rsplit('/').next() != Some(leaf))
}

/// Whether the disk stores the file `path` reaches under exactly that path,
/// folders included. It may when the disk can't say.
fn stored_as(root: &std::path::Path, path: &str) -> bool {
    match disk_spelling(root, path) {
        Ok(stored) => stored.is_some_and(|stored| stored == path),
        Err(_) => true,
    }
}

fn case_alias_targets<'a>(
    previous: impl Iterator<Item = &'a str>,
    target: &HashSet<&str>,
) -> HashSet<String> {
    if !cfg!(any(windows, target_os = "macos")) {
        return HashSet::new();
    }
    let mut aliases: HashMap<String, Vec<&str>> = HashMap::new();
    for path in previous {
        aliases
            .entry(path_collision_key(path))
            .or_default()
            .push(path);
    }
    target
        .iter()
        .filter(|path| {
            aliases
                .get(&path_collision_key(path))
                .is_some_and(|previous| previous.iter().any(|previous| previous != *path))
        })
        .map(|path| (*path).to_owned())
        .collect()
}

/// Whether the disk stores the file at `path` under another spelling that a
/// write would change. On macOS a protected write keeps the name it finds.
fn spelling_differs(
    probe: Option<&ProjectionProbe>,
    aliases: &HashSet<String>,
    path: &str,
    secret: bool,
) -> bool {
    !(secret && cfg!(target_os = "macos"))
        && aliases.contains(path)
        && probe.is_some_and(|probe| probe.stored_under_other_spelling(path))
}

fn probe_target(
    probe: Option<&ProjectionProbe>,
    path: &str,
    kind: ProjectionTargetKind,
) -> ProjectionTargetState {
    probe.map_or(ProjectionTargetState::UntrackedContent, |probe| {
        probe.probe(path, kind)
    })
}

/// Whether the version being left has the same content for the file at `path`,
/// also when it only spells the name differently.
fn already_has(
    probe: Option<&ProjectionProbe>,
    path: &str,
    sha256: &str,
    previous: &HashMap<String, String>,
) -> bool {
    if previous.get(path).is_some_and(|content| content == sha256) {
        return true;
    }
    let key = path_collision_key(path);
    probe.is_some_and(|probe| {
        previous.iter().any(|(other, content)| {
            content == sha256
                && path_collision_key(other) == key
                && probe.may_share_entry(other, path)
        })
    })
}

/// The files past the size History keeps that a switch left on disk, because
/// their version has them and the next one does not. A switch back finds them
/// there and must not ask a person to move them, but it must ask about any
/// other large file at that path. Kept in memory, so after a restart it asks.
/// Never a protected file: a switch does not leave the version of one.
#[derive(Default)]
pub(super) struct StayedFiles {
    /// By workspace and path: which file stayed, and the content its version
    /// has for it.
    stayed: HashMap<(String, String), (FileIdentity, String)>,
    /// What the switch being planned leaves.
    leaving: Vec<((String, String), (FileIdentity, String))>,
}

impl StayedFiles {
    fn too_large(probe: &ProjectionProbe, path: &str, kind: ProjectionTargetKind) -> bool {
        matches!(
            probe.unsaveable(path, kind),
            Some(Unsaveable::TooLarge { .. })
        )
    }

    fn leave(
        &mut self,
        probe: Option<&ProjectionProbe>,
        (workspace_id, path): (&str, &str),
        kind: ProjectionTargetKind,
        older_sha256: &str,
    ) {
        let identity = probe
            .filter(|probe| Self::too_large(probe, path, kind))
            .and_then(|probe| probe.file_identity(path));
        if let Some(identity) = identity {
            let key = (workspace_id.to_owned(), path_collision_key(path));
            self.leaving
                .push((key, (identity, older_sha256.to_owned())));
        }
    }

    /// Whether the file at `path` is the one a switch left there.
    fn stays(
        &self,
        probe: Option<&ProjectionProbe>,
        (workspace_id, path): (&str, &str),
        kind: ProjectionTargetKind,
        older_sha256: &str,
    ) -> bool {
        let key = (workspace_id.to_owned(), path_collision_key(path));
        self.stayed.get(&key).is_some_and(|(identity, older)| {
            older == older_sha256
                && probe.is_some_and(|probe| {
                    Self::too_large(probe, path, kind)
                        && probe
                            .file_identity(path)
                            .is_some_and(|now| !identity.replaced_by(now))
                })
        })
    }
}

/// What a pull's page finds at `path`, where it writes or deletes a file that
/// is not protected. Content past the capture cap may be the only copy of a
/// file nobody added, so the page replaces it only when the store has it.
fn probe_page_target(
    store: &EngineStore,
    probe: Option<&ProjectionProbe>,
    path: &str,
) -> Result<ProjectionTargetState, RuntimeError> {
    let state = probe_target(probe, path, ProjectionTargetKind::Plaintext);
    if state != ProjectionTargetState::UntrackedContent {
        return Ok(state);
    }
    let kind = store.read_with(super::history_operations::compared_file_kind)?;
    if kind != ProjectionTargetKind::LargeFile {
        return Ok(state);
    }
    Ok(match probe_target(probe, path, kind) {
        ProjectionTargetState::Binary { sha256 } if store.holds_whole_content(&sha256, true)? => {
            ProjectionTargetState::Binary { sha256 }
        }
        _ => state,
    })
}

#[allow(
    clippy::too_many_arguments,
    reason = "projection coordinates and rollback-only pre-state paths are independent"
)]
fn plan_plaintext_switch(
    store: &mut EngineStore,
    workspace_id: &str,
    target_version_id: &str,
    previous_version_id: &str,
    disk_version_id: &str,
    additional_previous_paths: &[(&str, i64)],
    root_dir: &std::path::Path,
    probe: Option<&ProjectionProbe>,
    now_ms: i64,
    token: &CancellationToken,
    holds: &PlacementHolds,
    stayed: &mut StayedFiles,
    skipped: &mut Vec<SkippedFile>,
    aside: &mut Vec<(String, SetAsideReason)>,
) -> Result<Vec<SwitchProjection>, RuntimeError> {
    let target = list_switch_snapshot_metadata(store, workspace_id, target_version_id)?;
    let target_paths: HashSet<&str> = target
        .iter()
        .map(|snapshot| snapshot.path.as_str())
        .collect();
    let mut target_case_paths = None;
    let target_holds: HashSet<&str> = target_paths
        .iter()
        .filter_map(|path| holds.get(path).map(|(path, _)| path))
        .collect();
    let policy = read_engine_search_policy(root_dir);
    if policy.is_degraded() {
        return Err(DomainError::StateCorrupt {
            reason: "workspace file policy is unavailable during version switch",
        }
        .into());
    }
    let previous = list_switch_snapshot_metadata(store, workspace_id, previous_version_id)?;
    let previous_content: HashMap<String, String> = previous
        .iter()
        .map(|snapshot| (snapshot.path.clone(), snapshot.content_sha256.clone()))
        .collect();
    let mut previous_paths: Vec<(String, i64)> = previous
        .into_iter()
        .map(|snapshot| (snapshot.path, snapshot.updated_at_ms))
        .collect();
    for (path, target_generation) in additional_previous_paths {
        if !previous_paths
            .iter()
            .any(|(previous_path, _)| previous_path == path)
        {
            previous_paths.push(((*path).to_owned(), *target_generation));
        }
    }
    for (path, _) in holds.entries() {
        if !previous_paths.iter().any(|(previous, _)| previous == path) {
            previous_paths.push((path.to_owned(), now_ms));
        }
    }
    let spelling_aliases = case_alias_targets(
        previous_paths.iter().map(|(path, _)| path.as_str()),
        &target_paths,
    );
    // This replaces what it reads, so only a file that the version on disk
    // tracks may read past the capture cap.
    let large_files = store.read_with(|conn| {
        dohc_engine_storage::large_file_paths(conn, workspace_id, disk_version_id)
    })?;
    let large_files: HashSet<&str> = large_files.iter().map(String::as_str).collect();
    let mut large_case_files = None;
    let mut kind = |path: &str| {
        if !large_files.is_empty()
            && projection_target_contains(root_dir, path, &large_files, &mut large_case_files)
        {
            ProjectionTargetKind::LargeFile
        } else {
            ProjectionTargetKind::Plaintext
        }
    };
    let leaves = SwitchLeaves::load(
        store,
        workspace_id,
        target_version_id,
        previous_version_id,
        disk_version_id,
        root_dir,
    )?;
    let mut previous_inner = PreviousPaths::new(workspace_id, previous_version_id);
    let shared = policy.files_policy.is_some()
        && store
            .read_with(|conn| dohc_engine_sync::workspace_has_shared_files(conn, workspace_id))?;
    let mut projections = Vec::new();
    for snapshot in &target {
        if token.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        // This computer made a captured file, so its short name is taken
        // only while it reaches another file.
        let unfit = !name_fits(root_dir, &snapshot.path)
            && (!snapshot.captured
                || name_is_impossible(&snapshot.path)
                || root_dir.join(&snapshot.path).symlink_metadata().is_ok());
        if unfit {
            aside.push((snapshot.path.clone(), SetAsideReason::Name));
            continue;
        }
        if !is_access_marker(&snapshot.path)
            && !resolve_effective_policy(
                &snapshot.path,
                policy.files_policy.as_deref(),
                policy.visibility_policy.as_deref(),
            )
            .tracked
        {
            // A captured head can also be shared. The next look at this
            // version must not mistake the rule for a deletion.
            if !snapshot.captured || shared {
                aside.push((snapshot.path.clone(), SetAsideReason::Rules));
            }
            continue;
        }
        if let Some(reason) = leaves.keeps_out(root_dir, &snapshot.path) {
            aside.push((snapshot.path.clone(), reason));
            continue;
        }
        let Some(SwitchTarget {
            state, preimage, ..
        }) = switch_target(holds, &snapshot.path, target_version_id, || {
            probe_target(probe, &snapshot.path, kind(&snapshot.path))
        })
        else {
            continue;
        };
        let preimage = match preimage {
            Some(preimage) => preimage,
            None if replaces_folder(
                store,
                root_dir,
                &snapshot.path,
                previous_paths.iter().map(|(path, _)| path.as_str()),
                &mut previous_inner,
            )? =>
            {
                Preimage::Absent
            }
            None => {
                if !already_has(
                    probe,
                    &snapshot.path,
                    &snapshot.content_sha256,
                    &previous_content,
                ) && !stayed.stays(
                    probe,
                    (workspace_id, &snapshot.path),
                    kind(&snapshot.path),
                    &snapshot.content_sha256,
                ) {
                    skipped.push(SkippedFile {
                        path: snapshot.path.clone(),
                        operation: MaterializationOperation::Write,
                        kind: kind(&snapshot.path),
                        unreadable: state == ProjectionTargetState::Unreadable,
                    });
                }
                continue;
            }
        };
        let desired_sha256 = &snapshot.content_sha256;
        if projection_matches(&state, desired_sha256)
            && !spelling_differs(probe, &spelling_aliases, &snapshot.path, false)
        {
            continue;
        }
        if snapshot.binary_with_text_copy {
            store.read_with(|conn| verify_binary_head(conn, desired_sha256))?;
        }
        projections.push(planned_projection(
            workspace_id,
            target_version_id,
            snapshot.path.clone(),
            MaterializationOperation::Write,
            desired_sha256.clone(),
            preimage,
            snapshot.updated_at_ms,
            now_ms,
            false,
        ));
    }
    let empty_sha = hex_sha256(&[]);
    for (path, target_generation) in previous_paths {
        if token.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        if leaves.own(root_dir, &path)
            || !name_fits(root_dir, &path)
            || holds
                .get(&path)
                .is_some_and(|(path, _)| target_holds.contains(path))
            || projection_target_contains(root_dir, &path, &target_paths, &mut target_case_paths)
            || !is_access_marker(&path)
                && !resolve_effective_policy(
                    &path,
                    policy.files_policy.as_deref(),
                    policy.visibility_policy.as_deref(),
                )
                .tracked
        {
            continue;
        }
        let Some(SwitchTarget {
            state,
            preimage,
            held,
        }) = switch_target(holds, &path, target_version_id, || {
            probe_target(probe, &path, kind(&path))
        })
        else {
            continue;
        };
        let Some(preimage) = preimage else {
            if state == ProjectionTargetState::Unreadable {
                skipped.push(SkippedFile {
                    kind: kind(&path),
                    path,
                    operation: MaterializationOperation::Delete,
                    unreadable: true,
                });
            } else if !held && let Some(older) = previous_content.get(&path) {
                stayed.leave(probe, (workspace_id, &path), kind(&path), older);
            }
            continue;
        };
        if !held && matches!(preimage, Preimage::Absent) {
            continue;
        }
        projections.push(planned_projection(
            workspace_id,
            target_version_id,
            path,
            MaterializationOperation::Delete,
            empty_sha.clone(),
            preimage,
            target_generation,
            now_ms,
            false,
        ));
    }
    Ok(projections)
}

struct SwitchTarget {
    state: ProjectionTargetState,
    preimage: Option<Preimage>,
    held: bool,
}

/// A hold supplies the preimage without touching disk. Returning to its
/// own version leaves the held file alone.
fn switch_target(
    holds: &PlacementHolds,
    path: &str,
    version: &str,
    probe: impl FnOnce() -> ProjectionTargetState,
) -> Option<SwitchTarget> {
    if let Some((_, hold)) = holds.get(path) {
        return (hold.source_version_id != version).then(|| SwitchTarget {
            state: ProjectionTargetState::UntrackedContent,
            preimage: Some(hold.preimage.clone()),
            held: true,
        });
    }
    let state = probe();
    Some(SwitchTarget {
        preimage: projection_preimage(&state),
        state,
        held: false,
    })
}

pub(super) fn secret_ciphertext_sha(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<Option<String>, RuntimeError> {
    let ciphertext_base64: Option<String> = store.read_with(|connection| {
        connection
            .query_row(
                "SELECT ciphertext_base64 FROM secret_files \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3",
                params![workspace_id, version_id, path],
                |row| row.get(0),
            )
            .optional()
            .map_err(StorageError::corrupt_public)
    })?;
    Ok(ciphertext_base64.map(|ciphertext_base64| {
        let ciphertext = dohc_engine_crypto::base64::forgiving_decode(&ciphertext_base64);
        hex_sha256(&ciphertext)
    }))
}

fn required_secret_sha(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<String, RuntimeError> {
    secret_ciphertext_sha(store, workspace_id, version_id, path)?.ok_or_else(|| {
        DomainError::StateCorrupt {
            reason: "secret tip has no ciphertext identity",
        }
        .into()
    })
}

pub(super) fn projection_secret_key<'a>(
    store: &EngineStore,
    cached: &'a mut Option<SecretDataKey>,
) -> Result<&'a SecretDataKey, RuntimeError> {
    if let Some(key) = cached {
        return Ok(key);
    }
    let key = load_key_file(super::store_folder(store.database_path()))
        .map_err(DomainError::from)?
        .ok_or_else(|| {
            RuntimeError::from(DomainError::StateCorrupt {
                reason: "workspace secret key is unavailable",
            })
        })?;
    Ok(cached.insert(key))
}

#[allow(
    clippy::too_many_arguments,
    reason = "the planner keeps key custody and switch coordinates explicit"
)]
fn plan_secret_switch(
    store: &mut EngineStore,
    workspace_id: &str,
    target_version_id: &str,
    previous_version_id: &str,
    root_dir: &std::path::Path,
    probe: Option<&ProjectionProbe>,
    now_ms: i64,
    token: &CancellationToken,
    secret_key: &mut Option<SecretDataKey>,
    holds: &PlacementHolds,
    skipped: &mut Vec<SkippedFile>,
    aside: &mut Vec<(String, SetAsideReason)>,
) -> Result<Vec<SwitchProjection>, RuntimeError> {
    let target = list_secret_files_keyless(store, workspace_id, target_version_id)?;
    let target_paths: HashSet<&str> = target.iter().map(|stat| stat.path.as_str()).collect();
    let mut target_case_paths = None;
    let target_holds: HashSet<&str> = target_paths
        .iter()
        .filter_map(|path| holds.get(path).map(|(path, _)| path))
        .collect();
    let previous = list_secret_files_keyless(store, workspace_id, previous_version_id)?;
    let spelling_aliases = case_alias_targets(
        previous.iter().map(|stat| stat.path.as_str()),
        &target_paths,
    );
    let leaves = SwitchLeaves::load(
        store,
        workspace_id,
        target_version_id,
        previous_version_id,
        previous_version_id,
        root_dir,
    )?;
    let mut previous_inner = PreviousPaths::new(workspace_id, previous_version_id);
    let mut projections = Vec::new();
    for stat in &target {
        if token.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        if !name_fits(root_dir, &stat.path) {
            aside.push((stat.path.clone(), SetAsideReason::Name));
            continue;
        }
        if let Some(reason) = leaves.keeps_out(root_dir, &stat.path) {
            aside.push((stat.path.clone(), reason));
            continue;
        }
        let Some(SwitchTarget {
            state, preimage, ..
        }) = switch_target(holds, &stat.path, target_version_id, || {
            probe_target(probe, &stat.path, ProjectionTargetKind::Secret)
        })
        else {
            continue;
        };
        let preimage = match preimage {
            Some(preimage) => preimage,
            None if replaces_folder(
                store,
                root_dir,
                &stat.path,
                previous.iter().map(|file| file.path.as_str()),
                &mut previous_inner,
            )? =>
            {
                Preimage::Absent
            }
            None => {
                let key = projection_secret_key(store, secret_key)?;
                let mut text = |version_id: &str| {
                    SecretFileStore::new(store, key).materialize_secret_file(
                        workspace_id,
                        version_id,
                        &stat.path,
                    )
                };
                if text(previous_version_id)? != text(target_version_id)? {
                    skipped.push(SkippedFile {
                        path: stat.path.clone(),
                        operation: MaterializationOperation::Write,
                        kind: ProjectionTargetKind::Secret,
                        unreadable: state == ProjectionTargetState::Unreadable,
                    });
                }
                continue;
            }
        };
        let key = projection_secret_key(store, secret_key)?;
        let plaintext = SecretFileStore::new(store, key)
            .materialize_secret_file(workspace_id, target_version_id, &stat.path)?
            .ok_or(DomainError::StateCorrupt {
                reason: "secret tip could not be materialized",
            })?;
        let desired_plaintext_sha = hex_sha256(plaintext.as_bytes());
        let already_equal = matches!(
            &state,
            ProjectionTargetState::Text { sha256 } if sha256 == &desired_plaintext_sha
        );
        drop(plaintext);
        if already_equal && !spelling_differs(probe, &spelling_aliases, &stat.path, true) {
            continue;
        }
        let ciphertext_sha =
            required_secret_sha(store, workspace_id, target_version_id, &stat.path)?;
        projections.push(planned_projection(
            workspace_id,
            target_version_id,
            stat.path.clone(),
            MaterializationOperation::Write,
            ciphertext_sha,
            preimage,
            stat.updated_at_ms,
            now_ms,
            true,
        ));
    }
    let empty_sha = hex_sha256(&[]);
    for stat in previous {
        if token.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        if leaves.own(root_dir, &stat.path)
            || !name_fits(root_dir, &stat.path)
            || holds
                .get(&stat.path)
                .is_some_and(|(path, _)| target_holds.contains(path))
            || projection_target_contains(
                root_dir,
                &stat.path,
                &target_paths,
                &mut target_case_paths,
            )
        {
            continue;
        }
        let Some(SwitchTarget {
            state,
            preimage,
            held,
        }) = switch_target(holds, &stat.path, target_version_id, || {
            probe_target(probe, &stat.path, ProjectionTargetKind::Secret)
        })
        else {
            continue;
        };
        let Some(preimage) = preimage else {
            if state == ProjectionTargetState::Unreadable {
                skipped.push(SkippedFile {
                    path: stat.path,
                    operation: MaterializationOperation::Delete,
                    kind: ProjectionTargetKind::Secret,
                    unreadable: true,
                });
            }
            continue;
        };
        if !held && matches!(preimage, Preimage::Absent) {
            continue;
        }
        projections.push(planned_projection(
            workspace_id,
            target_version_id,
            stat.path,
            MaterializationOperation::Delete,
            empty_sha.clone(),
            preimage,
            stat.updated_at_ms,
            now_ms,
            true,
        ));
    }
    Ok(projections)
}

#[allow(
    clippy::too_many_arguments,
    reason = "projection coordinates, disk suppression, faults, and cancellation are independent"
)]
pub(super) fn reconcile_active_plaintext_projection_on_store(
    store: &mut EngineStore,
    workspace_id: &str,
    active_version_id: &str,
    inactive_version_id: &str,
    rollback_paths: &[(&str, i64)],
    root_dir: &std::path::Path,
    self_writes: &dyn SelfWriteRecorder,
    now_ms: i64,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<(), RuntimeError> {
    let holds = PlacementHolds::load(store, workspace_id)?;
    let probe = ProjectionProbe::new(root_dir).ok();
    let mut aside = Vec::new();
    let mut projections = plan_plaintext_switch(
        store,
        workspace_id,
        active_version_id,
        inactive_version_id,
        active_version_id,
        rollback_paths,
        root_dir,
        probe.as_ref(),
        now_ms,
        token,
        &holds,
        &mut StayedFiles::default(),
        &mut Vec::new(),
        &mut aside,
    )?;
    super::set_aside::set_aside(store, workspace_id, active_version_id, &aside, now_ms)?;
    keep_folder_writes_the_switch_clears(store, root_dir, &holds, &mut projections);
    if projections.is_empty() && holds.is_empty() {
        return Ok(());
    }
    for projection in &mut projections {
        if rollback_paths.iter().any(|(path, _)| {
            path_collision_key(path) == path_collision_key(&projection.spec.target_path)
        }) && let Some(job) = store.load_materialization_job(&projection.spec.job_id)?
            && job.status == dohc_engine_storage::JobStatus::Pending
        {
            projection.spec.preimage = job.preimage;
        }
    }

    let outcome = store.write_with(faults, |tx| {
        complete_held_switch_jobs(tx, workspace_id, &holds, now_ms, |id, _| {
            id.starts_with("version-switch-mat_")
        })?;
        verify_scheduled_blobs_in_tx(tx, &projections)?;
        stage_empty_blob_if_deleting(tx, &projections)?;
        for projection in &projections {
            upsert_projection_job(tx, &projection.spec, projection.operation)?;
        }
        Ok::<_, StorageError>(())
    })?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RuntimeError::OperationCrashed);
    }
    let selected: HashSet<String> = projections
        .iter()
        .map(|projection| projection.spec.job_id.clone())
        .collect();
    let replay = replay_pending_materializations(
        store,
        root_dir,
        MaterializationReplayScope {
            holds: Some(&holds),
            self_writes: Some(self_writes),
            planned_against_active_heads: true,
            ..MaterializationReplayScope::new(workspace_id)
        },
        now_ms,
        faults,
        Some(&selected),
        false,
    )?;
    let failed_jobs = replay.failed + selected.len().saturating_sub(replay.selected_seen);
    if failed_jobs > 0 {
        return Err(RuntimeError::ActiveVersionMaterializationIncomplete { failed_jobs });
    }
    Ok(())
}

#[allow(
    clippy::too_many_arguments,
    reason = "switch ordering, disk root, suppression, faults, and cancellation are independent"
)]
pub(super) fn switch_active_version_on_store(
    store: &mut EngineStore,
    workspace_id: &str,
    version_id: &str,
    root_dir: &std::path::Path,
    stayed: &mut StayedFiles,
    self_writes: &dyn SelfWriteRecorder,
    now_ms: i64,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<VersionSwitch, RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    store.read_with(|conn| dohc_engine_domain::ensure_no_pending_undo_in(conn, workspace_id))?;
    let previous = VersionedTextStore::new(store).get_active_version(workspace_id)?;
    let target = VersionedTextStore::new(store)
        .list_versions(workspace_id)?
        .into_iter()
        .find(|version| version.version_id == version_id)
        .ok_or(DomainError::VersionNotFound)?;
    if previous.version_id == version_id {
        let unwritten = finish_active_version_on_store(
            store,
            workspace_id,
            version_id,
            root_dir,
            self_writes,
            now_ms,
        )?;
        return Ok(VersionSwitch::Active {
            version: target,
            unwritten,
        });
    }
    if target.archived_at_ms.is_some() {
        return Err(DomainError::InvalidInput {
            reason: "version-archived",
        }
        .into());
    }
    let holds = PlacementHolds::load(store, workspace_id)?;
    let mut secret_key = None;
    let probe = ProjectionProbe::new(root_dir).ok();
    let mut last_plan = false;
    let mut aside = Vec::new();
    let projections = loop {
        let mut skipped = Vec::new();
        stayed.leaving.clear();
        aside.clear();
        let mut projections = plan_plaintext_switch(
            store,
            workspace_id,
            version_id,
            &previous.version_id,
            &previous.version_id,
            &[],
            root_dir,
            probe.as_ref(),
            now_ms,
            token,
            &holds,
            stayed,
            &mut skipped,
            &mut aside,
        )?;
        projections.extend(plan_secret_switch(
            store,
            workspace_id,
            version_id,
            &previous.version_id,
            root_dir,
            probe.as_ref(),
            now_ms,
            token,
            &mut secret_key,
            &holds,
            &mut skipped,
            &mut aside,
        )?);
        skipped.extend(keep_folder_writes_the_switch_clears(
            store,
            root_dir,
            &holds,
            &mut projections,
        ));
        if token.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        let Some(probe) = &probe else {
            break projections;
        };
        let blocked = switch_blocks(
            store,
            workspace_id,
            probe,
            &holds,
            &projections,
            &skipped,
            last_plan,
        )?;
        if !blocked.is_empty() {
            return Ok(VersionSwitch::Blocked(blocked));
        }
        // A file that did not open for the plan opens now, so plan it too.
        if !skipped.iter().any(|file| file.unreadable) {
            break projections;
        }
        last_plan = true;
    };
    // Files change right after this commit, so a power cut must not undo it.
    let outcome = store.write_durable_with(faults, |tx| {
        verify_scheduled_blobs_in_tx(tx, &projections)?;
        tx.execute(
            "INSERT INTO active_versions (workspace_id, version_id) VALUES (?1, ?2) \
             ON CONFLICT(workspace_id) DO UPDATE SET version_id = excluded.version_id",
            params![workspace_id, version_id],
        )
        .map_err(StorageError::persist_public)?;
        complete_held_switch_jobs(tx, workspace_id, &holds, now_ms, |_, _| true)?;
        stage_empty_blob_if_deleting(tx, &projections)?;
        for projection in &projections {
            upsert_projection_job(tx, &projection.spec, projection.operation)?;
        }
        super::set_aside::set_aside_all_in_tx(tx, workspace_id, version_id, &aside, now_ms)?;
        Ok::<_, RuntimeError>(())
    })?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RuntimeError::OperationCrashed);
    }
    let leaving = std::mem::take(&mut stayed.leaving);
    stayed.stayed.extend(leaving);
    drop(secret_key);
    let selected: HashSet<String> = projections
        .iter()
        .map(|projection| projection.spec.job_id.clone())
        .collect();
    let replay = replay_pending_materializations(
        store,
        root_dir,
        MaterializationReplayScope {
            holds: Some(&holds),
            self_writes: Some(self_writes),
            planned_against_active_heads: true,
            ..MaterializationReplayScope::new(workspace_id)
        },
        now_ms,
        faults,
        Some(&selected),
        false,
    )?;
    let unseen = selected.len().saturating_sub(replay.selected_seen);
    if unseen > 0 {
        return Err(RuntimeError::ActiveVersionMaterializationIncomplete {
            failed_jobs: replay.failed + unseen,
        });
    }
    let mut failed = replay.failed_jobs;
    failed.extend(replay.kept_out);
    record_page_on_disk(store, workspace_id, root_dir, &[], now_ms)?;

    // Rollbacks against inactive versions intentionally leave their inverse
    // disk intents pending. Once that version becomes active, drain every
    // restore whose desired state now matches the active snapshots. Run this
    // after switch projections: a projection may already establish the same
    // bytes, in which case the restore completes idempotently instead of
    // conflicting with the projection's disk preimage.
    let mut rollback_restores = HashSet::new();
    for job in store.list_pending_materialization_jobs()? {
        if matches!(
            rollback_job_matches_active(store, workspace_id, &job)?,
            Some(true)
        ) {
            rollback_restores.insert(job.job_id);
        }
    }
    if !rollback_restores.is_empty() {
        let replay = replay_pending_materializations(
            store,
            root_dir,
            MaterializationReplayScope {
                holds: Some(&holds),
                self_writes: Some(self_writes),
                ..MaterializationReplayScope::new(workspace_id)
            },
            now_ms,
            faults,
            Some(&rollback_restores),
            true,
        )?;
        failed.extend(replay.failed_jobs);
    }
    let unwritten = unwritten_files(store, workspace_id, version_id, root_dir, &failed)?;
    Ok(VersionSwitch::Active {
        version: target,
        unwritten,
    })
}

pub(super) fn ensure_mutation_version_on_store(
    store: &mut EngineStore,
    workspace_id: &str,
    version_id: &str,
    now_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<(), RuntimeError> {
    let mut versions = VersionedTextStore::new(store);
    if versions.get_main_version(workspace_id)?.is_some() {
        return Ok(());
    }
    if version_id != "main" {
        return Err(DomainError::VersionNotFound.into());
    }
    versions.ensure_main_version(workspace_id, "main", now_ms, faults)?;
    Ok(())
}

impl ActorHandle {
    /// Materialize only paths owned by one native ordinary pull page.
    pub async fn materialize_relay_page(
        &self,
        workspace_id: String,
        root_dir: PathBuf,
        changes: Vec<dohc_engine_sync::MomentMaterializationChange>,
        self_writes: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<(), RuntimeError> {
        self.run(move |store, _cache| {
            materialize_relay_page_on_store(
                store,
                &workspace_id,
                &root_dir,
                changes,
                self_writes.as_ref(),
                now_ms,
                &token,
            )
        })
        .await
    }

    /// Bring each text or binary file to its head in the active version, but only
    /// where the disk still holds the state the caller approved: absent, or
    /// the digest it read. A file already at its head stays; any other change
    /// since, or a head that is gone, refuses. The caller admitted each path,
    /// so a broken policy file does not stop it.
    pub async fn materialize_approved_heads(
        &self,
        workspace_id: String,
        root_dir: PathBuf,
        approved: HashMap<String, Preimage>,
        self_writes: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        let approved = approved
            .into_iter()
            .map(|(path, disk)| (path, ApprovedHead { disk, pull: None }))
            .collect();
        self.materialize_pull_heads(workspace_id, root_dir, approved, self_writes, now_ms)
            .await
            .map(|_| ())
    }

    /// Return the paths where a newer head prevented a requested original-file move.
    pub async fn materialize_pull_heads(
        &self,
        workspace_id: String,
        root_dir: PathBuf,
        approved: HashMap<String, ApprovedHead>,
        self_writes: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
    ) -> Result<Vec<String>, RuntimeError> {
        self.run(move |store, _cache| {
            let active = VersionedTextStore::new(store)
                .get_active_version(&workspace_id)?
                .version_id;
            let changes = approved
                .iter()
                .map(|(path, approval)| {
                    let pull = approval.pull.as_ref();
                    if pull.is_some_and(|p| p.version_id != active) {
                        return Err(RuntimeError::from(DomainError::ConflictStaleTarget));
                    }
                    let binary = store.read_with(|conn| {
                        conn.prepare_cached(
                            "SELECT EXISTS(SELECT 1 FROM path_aliases a JOIN snapshots s \
                             ON s.workspace_id = a.workspace_id AND s.version_id = a.version_id \
                             AND s.object_id = a.object_id WHERE a.workspace_id = ?1 \
                             AND a.version_id = ?2 AND a.path = ?3 AND s.content_kind = 'binary')",
                        )
                        .and_then(|mut query| {
                            query.query_row(params![workspace_id, active, path], |row| row.get(0))
                        })
                        .map_err(StorageError::corrupt_public)
                    })?;
                    Ok(dohc_engine_sync::MomentMaterializationChange {
                        version_id: active.clone(),
                        path: path.clone(),
                        operation: if pull.is_some_and(|p| p.head.is_none()) {
                            "delete"
                        } else {
                            "write"
                        },
                        content_kind: if binary { "binary" } else { "text" },
                    })
                })
                .collect::<Result<_, RuntimeError>>()?;
            let written = materialize_page_on_store(
                store,
                &workspace_id,
                &root_dir,
                changes,
                Some(&approved),
                self_writes.as_ref(),
                now_ms,
                &CancellationToken::new(),
            );
            if written.is_err() {
                let paths: Vec<_> = approved.keys().map(String::as_str).collect();
                cancel_failed_arrivals(store, &workspace_id, &active, &paths, now_ms)?;
            }
            written
        })
        .await
    }

    /// End what waited for a pull page whose files a desktop wrote itself: the
    /// projection writes the page queued at their paths, and its removals.
    pub async fn end_relay_page_projection_writes(
        &self,
        workspace_id: String,
        root_dir: PathBuf,
        changes: Vec<dohc_engine_sync::MomentMaterializationChange>,
        self_writes: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        self.run(move |store, _cache| {
            if store.is_passive() {
                return Ok(());
            }
            let active = VersionedTextStore::new(store)
                .get_active_version(&workspace_id)?
                .version_id;
            let paths: Vec<String> = changes
                .iter()
                .filter(|change| change.version_id == active && change.operation == "write")
                .map(|change| change.path.clone())
                .collect();
            if !paths.is_empty() {
                let aside = set_aside_now(store, &workspace_id, &active, &root_dir)?.still;
                let paths: Vec<String> = paths
                    .into_iter()
                    .filter(|path| !aside.iter().any(|file| file.path == *path))
                    .collect();
                let holds = PlacementHolds::load(store, &workspace_id)?;
                end_page_projection_writes(
                    store,
                    &root_dir,
                    &workspace_id,
                    self_writes.as_ref(),
                    &holds,
                    &paths,
                    now_ms,
                )?;
            }
            record_page_on_disk(store, &workspace_id, &root_dir, &changes, now_ms)
        })
        .await
    }
}

/// [`ActorHandle::materialize_relay_page`] on the writer's store.
pub(super) fn materialize_relay_page_on_store(
    store: &mut EngineStore,
    workspace_id: &str,
    root_dir: &std::path::Path,
    changes: Vec<dohc_engine_sync::MomentMaterializationChange>,
    self_writes: &dyn SelfWriteRecorder,
    now_ms: i64,
    token: &CancellationToken,
) -> Result<(), RuntimeError> {
    let placed = place_page_on_store(store, workspace_id, root_dir, changes, now_ms)?;
    // The page is done with a file it set aside too.
    let done: Vec<_> = placed.iter().map(|placed| placed.change.clone()).collect();
    let mut page = Vec::with_capacity(placed.len());
    let mut arriving = Vec::new();
    for change in placed {
        match change.placement {
            Some(Placement::StorageBlocked) => return Err(DomainError::ConflictStaleTarget.into()),
            Some(Placement::SetAside) => {}
            Some(Placement::Arriving) => arriving.push(change.change),
            Some(Placement::Stored) | None => page.push(change.change),
        }
    }
    materialize_page_on_store(
        store,
        workspace_id,
        root_dir,
        page,
        None,
        self_writes,
        now_ms,
        token,
    )?;
    for change in arriving {
        let (version, path) = (change.version_id.clone(), change.path.clone());
        // No copy is kept of a protected file that is replaced, so one arrives
        // only where nothing stands, or over text that History holds.
        let approved = (change.content_kind == "secret").then(|| {
            let stands = recorded_secret_on_disk(store, workspace_id, root_dir, &path);
            let stands = stands.ok().flatten().unwrap_or(Preimage::Absent);
            HashMap::from([(
                path.clone(),
                ApprovedHead {
                    disk: stands,
                    pull: None,
                },
            )])
        });
        let arrived = materialize_page_on_store(
            store,
            workspace_id,
            root_dir,
            vec![change],
            approved.as_ref(),
            self_writes,
            now_ms,
            token,
        );
        match arrived {
            Ok(_) => {}
            Err(RuntimeError::Cancelled) => break,
            Err(error) => {
                cancel_failed_arrivals(store, workspace_id, &version, &[&path], now_ms)?;
                eprintln!("engine: {path} stays set aside: {error}");
            }
        }
    }
    record_page_on_disk(store, workspace_id, root_dir, &done, now_ms)
}

/// Threads that look at a page's files at once. Each holds one file at a time.
const PAGE_DISK_READERS: usize = 8;

/// Each of `paths` that the disk stores a file at, with the hash of its bytes.
/// See [`dohc_engine_files::folder_names::stored_at`]. A look is a few opens
/// and a read, so a large page looks on several threads.
pub(super) fn heads_on_disk<'a>(
    root_dir: &std::path::Path,
    paths: &[&'a String],
) -> Vec<(&'a String, String)> {
    use std::sync::atomic::{AtomicUsize, Ordering};
    let next = AtomicUsize::new(0);
    let spellings = dohc_engine_files::reconcile::PageDiskSpellings::new(paths);
    let look = || {
        let mut seen = Vec::new();
        while let Some(&path) = paths.get(next.fetch_add(1, Ordering::Relaxed)) {
            if (spellings.matches(root_dir, path)
                || dohc_engine_files::folder_names::stored_at(root_dir, path))
                && let Ok(Some(sha)) =
                    dohc_engine_files::materialize::write_precondition_sha256(root_dir, path)
            {
                seen.push((path, sha));
            }
        }
        seen
    };
    std::thread::scope(|scope| {
        let helpers: Vec<_> = (1..PAGE_DISK_READERS.min(paths.len()))
            .filter_map(|_| std::thread::Builder::new().spawn_scoped(scope, look).ok())
            .collect();
        let mut seen = look();
        for helper in helpers {
            seen.extend(
                helper
                    .join()
                    .unwrap_or_else(|panic| std::panic::resume_unwind(panic)),
            );
        }
        seen
    })
}

/// Record each file the page wrote for the version on disk when the disk now
/// stores its head at its path, so capture tracks it from the next
/// start. This looks at the disk, never at job status: a held or stale
/// projection completes unwritten. A file set aside earlier that the disk now
/// holds is no longer, and one the folder still can't hold is not looked at:
/// what is there is the person's own. The page is done with every path it
/// changed, so capture records what appears at one it removed as new again.
pub(super) fn record_page_on_disk(
    store: &mut EngineStore,
    workspace_id: &str,
    root_dir: &std::path::Path,
    changes: &[dohc_engine_sync::MomentMaterializationChange],
    now_ms: i64,
) -> Result<(), RuntimeError> {
    if store.is_passive() {
        return Ok(());
    }
    let version = VersionedTextStore::new(store)
        .get_active_version(workspace_id)?
        .version_id;
    let aside = set_aside_now(store, workspace_id, &version, root_dir)?;
    let was_aside: HashSet<&String> = aside
        .still
        .iter()
        .chain(&aside.fits)
        .map(|file| &file.path)
        .collect();
    let mut written: Vec<&String> = changes
        .iter()
        .filter(|change| change.version_id == version && change.operation == "write")
        .map(|change| &change.path)
        .filter(|path| !was_aside.contains(*path))
        .collect();
    written.extend(aside.fits.iter().map(|file| &file.path));
    let seen = heads_on_disk(root_dir, &written);
    let removals =
        store.read_with(|conn| dohc_engine_storage::pulled_removals::any_in(conn, workspace_id))?;
    if seen.is_empty() && !removals {
        return Ok(());
    }
    let mut arrived = HashSet::new();
    let mut secret_key = None;
    for file in &aside.fits {
        let Some((_, sha)) = seen.iter().find(|(path, _)| **path == file.path) else {
            continue;
        };
        let change = dohc_engine_sync::MomentMaterializationChange {
            version_id: version.clone(),
            path: file.path.clone(),
            operation: "write",
            content_kind: file.content_kind.as_str(),
        };
        match relay_head(store, workspace_id, &version, &change, &mut secret_key) {
            Ok(Some(head)) if head.file_sha == *sha => {
                arrived.insert(file.path.as_str());
            }
            Ok(_) => {}
            Err(error) => eprintln!("engine: {} stays set aside: {error}", file.path),
        }
    }
    let outcome = store.write_with(&dohc_engine_storage::NoFaults, |tx| {
        if removals {
            for change in changes {
                dohc_engine_storage::pulled_removals::clear_in(
                    tx,
                    workspace_id,
                    &change.version_id,
                    &change.path,
                    &path_collision_key(&change.path),
                )?;
            }
        }
        for (path, sha) in &seen {
            if arrived.contains(path.as_str()) {
                dohc_engine_domain::end_set_aside_in_tx(tx, workspace_id, &version, path)?;
            }
            dohc_engine_domain::record_head_observed_in_tx(
                tx,
                workspace_id,
                &version,
                path,
                sha,
                now_ms,
            )?;
        }
        Ok::<_, DomainError>(())
    })?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RuntimeError::OperationCrashed);
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn materialize_page_on_store(
    store: &mut EngineStore,
    workspace_id: &str,
    root_dir: &std::path::Path,
    changes: Vec<dohc_engine_sync::MomentMaterializationChange>,
    approved: Option<&HashMap<String, ApprovedHead>>,
    self_writes: &dyn SelfWriteRecorder,
    now_ms: i64,
    token: &CancellationToken,
) -> Result<Vec<String>, RuntimeError> {
    let mut skipped_moves = Vec::new();
    if store.is_passive() {
        return Ok(skipped_moves);
    }
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    if changes.is_empty() {
        return Ok(skipped_moves);
    }
    let active = VersionedTextStore::new(store)
        .get_active_version(workspace_id)?
        .version_id;
    let policy = read_engine_search_policy(root_dir);
    let admitted = approved.is_some() && policy.is_degraded();
    if policy.is_degraded() && !admitted {
        return Err(DomainError::StateCorrupt {
            reason: "ordinary materialization policy unavailable",
        }
        .into());
    }
    let holds = PlacementHolds::load(store, workspace_id)?;
    let mut secret_key = None;
    // A change brings its path to the head there, whatever the page called
    // it: it writes where a head is and deletes where none is. A change can
    // depend on another in the same page: a file becomes a directory (delete
    // `notes`, write `notes/work.md`) or the reverse (delete `d/a.md`, write
    // `d`). Deletes inside a path being written run first, and the page runs
    // in batches that each hold no two paths that alias or where one is
    // inside the other. Among aliases, deletes run before writes, so on a
    // disk that ignores case a delete never removes the file an alias wrote.
    // Every probe sees earlier batches. A folder the page's deletes left
    // empty gives way to a file the page writes at its name. A hosted replica
    // keeps no folders of its own, so there every folder they leave empty
    // goes.
    let hosted = dohc_engine_sync::is_hosted_replica(store, workspace_id)?;
    // Load at most once, including moves that run before the projection batches.
    let mut alias_heads: Option<AliasHeads> = None;
    let mut placement_names = None;
    let mut page = Vec::new();
    for change in changes {
        // An older build's change at a path the floor now ignores (an old
        // `.DS_Store`) has no file here.
        if change.version_id != active || dohc_engine_files::floor::names_os_metadata(&change.path)
        {
            continue;
        }
        if !matches!(change.operation, "write" | "delete") {
            return Err(DomainError::StateCorrupt {
                reason: "ordinary materialization operation is invalid",
            }
            .into());
        }
        let pull = approved
            .and_then(|files| files.get(&change.path))
            .and_then(|file| file.pull.as_ref());
        if let Some(pull) = pull {
            // Search visibility does not decide which files are tracked.
            // A held file parks through the usual projection path. A move
            // cannot park, so reject it before touching the original.
            if policy.diagnostics.iter().any(|d| d.file == "files.toml")
                || has_head(store, workspace_id, &active, &change.path, true)?
                || ((pull.move_original.is_some() || holds.get(&change.path).is_none())
                    && dohc_engine_files::materialize::pull_target_held(
                        store,
                        root_dir,
                        workspace_id,
                        &change.path,
                        &holds,
                    )?)
            {
                return Err(DomainError::ConflictStaleTarget.into());
            }
            let current = relay_ordinary_head_sha(store, workspace_id, &active, &change.path)?;
            if pull.head != current {
                // A captured save can supersede a redelivered deletion. Its
                // new head owns the path, so this removal has nothing to do.
                if pull.head.is_none() {
                    if pull.move_original.is_some() {
                        skipped_moves.push(change.path);
                    }
                    continue;
                }
                return Err(DomainError::ConflictStaleTarget.into());
            }
        }
        let tracked = admitted
            || change.content_kind == "secret"
            || is_access_marker(&change.path)
            || resolve_effective_policy(
                &change.path,
                policy.files_policy.as_deref(),
                policy.visibility_policy.as_deref(),
            )
            .tracked;
        if !tracked {
            return Err(DomainError::InvalidPath {
                reason: "ordinary materialization path is not tracked",
            }
            .into());
        }
        if let Some((identity, name)) = pull.and_then(|p| p.move_original.as_ref()) {
            // The desktop has flushed a move receipt. Verify the same head,
            // version and holds as for private placements before moving the
            // exact file, without loading the oversized original into memory.
            let Some(Preimage::Present(sha256)) = approved
                .and_then(|files| files.get(&change.path))
                .map(|approval| &approval.disk)
            else {
                return Err(DomainError::ConflictStaleTarget.into());
            };
            if store.path_is_displaced(workspace_id, &change.path)? {
                return Err(DomainError::ConflictStaleTarget.into());
            }
            if change.operation == "delete"
                && reaches_other_spelling(root_dir, &change.path)
                && !AliasHeads::cached_owners(
                    &mut alias_heads,
                    store,
                    workspace_id,
                    &active,
                    root_dir,
                    &change.path,
                )?
                .is_empty()
            {
                // An existing head at another spelling owns this entry.
                // Retire only the pending move request, never the file.
                skipped_moves.push(change.path);
                continue;
            }
            let placement = dohc_engine_files::materialize::WholeFileTarget::Keep {
                sha256: sha256.clone(),
                identity: identity.clone(),
                name: name.clone(),
                receipt_id: None,
            };
            if let Some(sha) = pull.and_then(|p| p.head.as_ref()) {
                if !matches!(change.content_kind, "binary" | "text")
                    || store.read_with(|conn| dohc_engine_storage::is_large_content(conn, sha))?
                {
                    return Err(DomainError::ConflictStaleTarget.into());
                }
                let bytes = store
                    .get_materialization_blob(sha)?
                    .ok_or(DomainError::ConflictStaleTarget)?;
                let temporary = format!(".dohc-write-{}.tmp", hex_sha256(change.path.as_bytes()));
                dohc_engine_files::materialize::replace_file_whole(
                    root_dir,
                    &change.path,
                    &temporary,
                    &bytes,
                    placement,
                )?;
            } else {
                dohc_engine_files::materialize::keep_file_whole(root_dir, &change.path, placement)?;
            }
            continue;
        }
        // Each head's body loads only when its change runs.
        let has_head = relay_has_head(store, workspace_id, &active, &change)?;
        page.push((path_key(&change.path), change, has_head));
    }
    let probe = ProjectionProbe::new(root_dir).ok();
    let target_paths: HashSet<&str> = page
        .iter()
        .filter(|(_, _, head)| *head)
        .map(|(_, change, _)| change.path.as_str())
        .collect();
    // The paths whose queued projection writes end once the page has brought
    // their files to their heads.
    let projected_paths: Vec<String> = target_paths.iter().map(|path| (*path).to_owned()).collect();
    let spelling_aliases = case_alias_targets(
        page.iter().map(|(_, change, _)| change.path.as_str()),
        &target_paths,
    );
    let writes: Vec<Vec<String>> = page
        .iter()
        .filter(|(_, _, has_head)| *has_head)
        .map(|(key, _, _)| key.clone())
        .collect();
    let mut alias_order = HashMap::new();
    for (key, change, has_head) in &page {
        let first = !has_head && writes.iter().any(|write| is_inside(key, write));
        let depth = key.len();
        let order = alias_order
            .entry(key.clone())
            .or_insert_with(|| (first, depth, change.path.clone()));
        // Every alias inherits the group's strongest dependency.
        order.0 |= first;
        order.1 = order.1.max(depth);
    }
    // The stable sort keeps page order among a group's deletes and writes.
    page.sort_by(|(a, _, a_head), (b, _, b_head)| {
        let (a, b) = (&alias_order[a], &alias_order[b]);
        b.0.cmp(&a.0)
            .then_with(|| if a.0 { b.1.cmp(&a.1) } else { a.1.cmp(&b.1) })
            .then_with(|| a.2.cmp(&b.2))
            .then_with(|| a_head.cmp(b_head))
    });
    if approved.is_none() {
        preflight_relay_page_blobs(store, workspace_id, &active, &page, token)?;
    }
    let mut projections: Vec<SwitchProjection> = Vec::new();
    let mut batch_aliases = HashSet::new();
    let mut deleted: Vec<String> = Vec::new();
    // Cancellation stops the page only until its first change lands; after
    // that the page runs to its end.
    let mut changed = false;
    for (key, change, _) in page {
        if !changed && token.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        if batch_aliases
            .iter()
            .any(|planned: &Vec<String>| planned.starts_with(&key) || key.starts_with(planned))
        {
            changed |= !projections.is_empty();
            run_relay_batch(
                store,
                root_dir,
                workspace_id,
                self_writes,
                &holds,
                &mut projections,
                &mut deleted,
                now_ms,
            )?;
            batch_aliases.clear();
        }
        if is_folder(root_dir, &change.path) {
            for path in deleted
                .iter()
                .filter(|path| is_inside(&path_key(path), &key))
            {
                changed = true;
                remove_emptied_folders(store, root_dir, path, Some(&change.path));
            }
        }
        let secret = change.content_kind == "secret";
        let held = holds.get(&change.path);
        let approval = approved.and_then(|files| files.get(&change.path));
        let pull = approval.and_then(|file| file.pull.as_ref());
        // A folder can give way only to a checked write. Probe again after
        // clearing it so a save in the vacancy gets its own recovery copy.
        if held.is_none()
            && pull.is_some_and(|p| p.head.is_some())
            && approval.is_some_and(|a| a.disk == Preimage::Absent)
            && is_folder(root_dir, &change.path)
            && super::materialization::empty_tree_stays(store, root_dir, &holds, &change.path)
        {
            return Err(DomainError::ConflictStaleTarget.into());
        }
        let state = if held.is_some() {
            ProjectionTargetState::UntrackedContent
        } else if secret {
            probe_target(probe.as_ref(), &change.path, ProjectionTargetKind::Secret)
        } else {
            probe_page_target(store, probe.as_ref(), &change.path)?
        };
        let state = match state {
            // A Windows pull keeps the original independently of History.
            // A text file may have grown past its capture limit since the
            // previous sync. Check the bounded raw bytes, as for binary files.
            #[cfg(windows)]
            ProjectionTargetState::UntrackedContent
                if !secret && held.is_none() && pull.is_some_and(|p| p.keep_original) =>
            {
                dohc_engine_files::materialize::write_precondition_sha256(root_dir, &change.path)
                    .ok()
                    .flatten()
                    .map_or(ProjectionTargetState::UntrackedContent, |sha256| {
                        ProjectionTargetState::Binary { sha256 }
                    })
            }
            ProjectionTargetState::UntrackedContent if pull.is_some() && held.is_none() => {
                probe_target(
                    probe.as_ref(),
                    &change.path,
                    ProjectionTargetKind::LargeFile,
                )
            }
            ProjectionTargetState::UntrackedContent
                if approved.is_some() && held.is_none() && change.content_kind == "text" =>
            {
                probe_target(probe.as_ref(), &change.path, ProjectionTargetKind::Secret)
            }
            state => state,
        };
        let head = relay_head(store, workspace_id, &active, &change, &mut secret_key)?;
        let mut keep_original = None;
        if let Some(approval) = approval.filter(|_| held.is_none()) {
            let observed = projection_preimage(&state);
            if let Some(pull) = pull {
                if head.as_ref().map(|head| &head.sha) != pull.head.as_ref() {
                    return Err(DomainError::ConflictStaleTarget.into());
                }
                if let Some(Preimage::Present(sha)) = &observed {
                    let mut paths = vec![change.path.as_str()];
                    if pull.keep_original && reaches_other_spelling(root_dir, &change.path) {
                        if placement_names.is_none() {
                            placement_names = Some(previous_placements(
                                store,
                                workspace_id,
                                approved.ok_or(DomainError::ConflictStaleTarget)?,
                            )?);
                        }
                        if let Some(candidates) = placement_names
                            .as_ref()
                            .and_then(|names| names.get(&path_collision_key(&change.path)))
                        {
                            paths = placement_spellings(root_dir, &change.path, candidates);
                        }
                    }
                    if observed.as_ref() != Some(&approval.disk)
                        || (pull.keep_original
                            && !dohc_engine_domain::last_placed_by_version(
                                store,
                                workspace_id,
                                &active,
                                &paths,
                                sha,
                            )?)
                    {
                        keep_original = Some(sha.clone());
                    }
                } else if (head.is_some() || observed.is_none())
                    && observed.as_ref() != Some(&approval.disk)
                {
                    return Err(DomainError::ConflictStaleTarget.into());
                }
            } else {
                let Some(head) = head.as_ref() else {
                    return Err(DomainError::ConflictStaleTarget.into());
                };
                if Some(&approval.disk) != observed.as_ref() {
                    if head.current(&state, secret) {
                        continue;
                    }
                    return Err(DomainError::ConflictStaleTarget.into());
                }
            }
        }
        // A path with no head needs no file there, and a folder is none.
        if head.is_none() && is_folder(root_dir, &change.path) {
            continue;
        }
        // On a disk that ignores case or normalization, a head at another
        // spelling can own the file this delete reaches. The file then
        // goes to that head: it stays, or gets the head's bytes and spelling.
        // A page that also writes that spelling, as a case-only rename does,
        // or a path inside or around it, runs its deletes and writes in order
        // instead.
        if head.is_none()
            && held.is_none()
            && !matches!(state, ProjectionTargetState::Absent)
            && !writes
                .iter()
                .any(|write| write.starts_with(&key) || key.starts_with(write))
            && reaches_other_spelling(root_dir, &change.path)
        {
            let owners = AliasHeads::cached_owners(
                &mut alias_heads,
                store,
                workspace_id,
                &active,
                root_dir,
                &change.path,
            )?;
            if !owners.is_empty() && pull.is_some() {
                // Never retarget an approved removal to another spelling.
                continue;
            }
            if !owners.is_empty() {
                // An owner the file already holds, spelled as it is, keeps it.
                // Otherwise the file takes the first owner it holds the bytes
                // of, or the first owner in path order that can read it. A file
                // stored as an owner the files policy no longer tracks is that
                // owner's to keep, and such an owner gets no other file. With
                // no owner left, the delete runs as it would without one.
                let mut kept = false;
                let mut held_bytes = None;
                let mut first = None;
                for (path, kind) in owners {
                    let secret = kind == "secret";
                    if !secret
                        && !resolve_effective_policy(
                            &path,
                            policy.files_policy.as_deref(),
                            policy.visibility_policy.as_deref(),
                        )
                        .tracked
                    {
                        if stored_as(root_dir, &path) {
                            kept = true;
                            break;
                        }
                        continue;
                    }
                    let owner = dohc_engine_sync::MomentMaterializationChange {
                        version_id: change.version_id.clone(),
                        path,
                        operation: "write",
                        content_kind: kind,
                    };
                    let Some(owner_head) =
                        relay_head(store, workspace_id, &active, &owner, &mut secret_key)?
                    else {
                        continue;
                    };
                    // The file reads as the owner's kind reads it.
                    let owner_state = if secret == (change.content_kind == "secret") {
                        state.clone()
                    } else if secret {
                        probe_target(probe.as_ref(), &change.path, ProjectionTargetKind::Secret)
                    } else {
                        probe_page_target(store, probe.as_ref(), &change.path)?
                    };
                    if owner_head.current(&owner_state, secret) {
                        if !stored_spelling_differs(root_dir, &owner.path) {
                            kept = true;
                            break;
                        }
                        if held_bytes.is_none() {
                            held_bytes = Some((owner, owner_head, secret, owner_state));
                        }
                    } else if first.is_none() && projection_preimage(&owner_state).is_some() {
                        first = Some((owner, owner_head, secret, owner_state));
                    }
                }
                if kept {
                    continue;
                }
                if let Some((owner, owner_head, secret, owner_state)) = held_bytes.or(first) {
                    let preimage =
                        projection_preimage(&owner_state).ok_or(DomainError::InvalidPath {
                            reason: "ordinary materialization target is unsafe or unreadable",
                        })?;
                    batch_aliases.insert(key);
                    projections.push(planned_projection(
                        workspace_id,
                        &active,
                        owner.path,
                        MaterializationOperation::Write,
                        owner_head.sha,
                        preimage,
                        now_ms,
                        now_ms,
                        secret,
                    ));
                    continue;
                }
            }
        }
        let preimage = held
            .map(|(_, hold)| hold.preimage.clone())
            .or_else(|| projection_preimage(&state))
            .ok_or(DomainError::InvalidPath {
                reason: "ordinary materialization target is unsafe or unreadable",
            })?;
        let (operation, sha) = match head {
            Some(head)
                if head.current(&state, secret)
                    && !spelling_differs(
                        probe.as_ref(),
                        &spelling_aliases,
                        &change.path,
                        secret,
                    )
                    && !(approved.is_some()
                        && probe
                            .as_ref()
                            .is_some_and(|p| p.stored_under_other_spelling(&change.path))) =>
            {
                continue;
            }
            Some(head) => (MaterializationOperation::Write, head.sha),
            None if matches!(state, ProjectionTargetState::Absent) => {
                deleted.push(change.path);
                continue;
            }
            None => (MaterializationOperation::Delete, hex_sha256(&[])),
        };
        batch_aliases.insert(key);
        let mut projection = planned_projection(
            workspace_id,
            &active,
            change.path,
            operation,
            sha,
            if keep_original.is_some() {
                Preimage::Absent
            } else {
                preimage
            },
            now_ms,
            now_ms,
            secret,
        );
        if pull.is_some() {
            projection
                .spec
                .job_id
                .push_str(dohc_engine_storage::materialize::PULL_SUFFIX);
        }
        // Windows moves every checked preimage through one pinned handle.
        // A queued job without that handle may only place into an empty name.
        let rescue = keep_original.is_some();
        if cfg!(windows)
            && pull.is_some()
            && !secret
            && held.is_none()
            && let Preimage::Present(original) = &projection.spec.preimage
        {
            keep_original = Some(original.clone());
            projection.spec.preimage = Preimage::Absent;
        }
        projection.keep_original =
            keep_original.map(|sha256| dohc_engine_files::materialize::PullOriginal {
                sha256,
                rescue,
                stamp: pull.and_then(|target| target.draft_stamp.clone()),
            });
        projections.push(projection);
    }
    if !changed && token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    run_relay_batch(
        store,
        root_dir,
        workspace_id,
        self_writes,
        &holds,
        &mut projections,
        &mut deleted,
        now_ms,
    )?;
    if hosted {
        for path in &deleted {
            remove_emptied_folders(store, root_dir, path, None);
        }
    }
    end_page_projection_writes(
        store,
        root_dir,
        workspace_id,
        self_writes,
        &holds,
        &projected_paths,
        now_ms,
    )?;
    Ok(skipped_moves)
}

/// End the file writes this page's Y.Doc projections queued. A server's
/// copies run this page: its hosted replica and its automations copy. A
/// desktop writes its page itself, then ends the writes the same way. Each
/// projection a pull applies queues a write of its document's file that
/// expects the head before it, and the page then brings the file to the
/// newest head through a job of its own. Nothing runs the queued writes while
/// the copy is up, and each later replay would keep one earlier state beside
/// the file as a conflict file. So once a path's file holds its head, its
/// writes of earlier states are cancelled and the write of the head is
/// replayed, which marks it complete without writing.
///
/// This runs after the page's own writes, in transactions of its own. A stop
/// between the two leaves the writes queued over a file that holds its head.
/// On a hosted replica every later replay ends them the same way. The
/// automations copy replays them at its next start, before the page comes
/// again, so each write of an earlier state leaves a conflict file. A file
/// that does not hold its head keeps its writes.
fn end_page_projection_writes(
    store: &mut EngineStore,
    root_dir: &std::path::Path,
    workspace_id: &str,
    self_writes: &dyn SelfWriteRecorder,
    holds: &PlacementHolds,
    paths: &[String],
    now_ms: i64,
) -> Result<(), RuntimeError> {
    let mut head_writes = HashSet::new();
    for path in paths {
        let Some(head) = active_head_sha(store, workspace_id, path)? else {
            continue;
        };
        if let Some(ended) = end_superseded_writes(
            store,
            root_dir,
            workspace_id,
            path,
            &head,
            SupersededWrites::Projections,
            now_ms,
        )? {
            head_writes.extend(ended.head_writes);
        }
    }
    if head_writes.is_empty() {
        return Ok(());
    }
    replay_pending_materializations(
        store,
        root_dir,
        MaterializationReplayScope {
            holds: Some(holds),
            self_writes: Some(self_writes),
            ..MaterializationReplayScope::new(workspace_id)
        },
        now_ms,
        &dohc_engine_storage::NoFaults,
        Some(&head_writes),
        false,
    )?;
    Ok(())
}

/// The head at a page change's path in the active version: the digest its
/// projection writes, and the digest its file holds once current.
struct RelayHead {
    sha: String,
    file_sha: String,
}

impl RelayHead {
    fn ordinary(sha: String) -> Self {
        Self {
            file_sha: sha.clone(),
            sha,
        }
    }

    /// Whether the file `state` describes already holds this head.
    fn current(&self, state: &ProjectionTargetState, secret: bool) -> bool {
        if secret {
            matches!(state, ProjectionTargetState::Text { sha256 } if *sha256 == self.file_sha)
        } else {
            projection_matches(state, &self.file_sha)
        }
    }
}

fn relay_ordinary_head_sha_in_conn(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<Option<String>, DomainError> {
    let path = validate_addressable_plaintext_path(path)?;
    let row = conn
        .prepare_cached(
            "SELECT CASE WHEN s.object_id IS NOT NULL THEN COALESCE(s.content_kind, 'text') END, \
                    b.sha256, bb.sha256 \
             FROM versions v \
             LEFT JOIN path_aliases a ON a.workspace_id=v.workspace_id \
                 AND a.version_id=v.version_id AND a.path=?3 \
             LEFT JOIN snapshots s ON s.workspace_id=a.workspace_id \
                 AND s.version_id=a.version_id AND s.object_id=a.object_id \
             LEFT JOIN blobs b ON b.sha256=s.blob_sha256 \
             LEFT JOIN binary_blobs bb ON bb.sha256=s.binary_sha256 \
             WHERE v.workspace_id=?1 AND v.version_id=?2",
        )
        .and_then(|mut stmt| {
            stmt.query_row(params![workspace_id, version_id, path], |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })
        })
        .optional()
        .map_err(StorageError::corrupt_public)?
        .ok_or(DomainError::VersionNotFound)?;
    let (Some(content_kind), text_sha, binary_sha) = row else {
        return Ok(None);
    };
    match content_kind.as_str() {
        "text" => {
            let sha = text_sha.ok_or(DomainError::StateCorrupt {
                reason: "text snapshot is missing its blob",
            })?;
            Ok(Some(sha))
        }
        "binary" => {
            let sha = binary_sha.ok_or(DomainError::StateCorrupt {
                reason: "binary snapshot is missing its blob",
            })?;
            // Check the live kind before duplicate digests are skipped.
            verify_binary_head(conn, &sha)?;
            Ok(Some(sha))
        }
        _ => Err(DomainError::StateCorrupt {
            reason: "snapshot has an unknown content kind",
        }),
    }
}

fn relay_ordinary_head_sha(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<Option<String>, RuntimeError> {
    store
        .read_with(|conn| relay_ordinary_head_sha_in_conn(conn, workspace_id, version_id, path))
        .map_err(RuntimeError::from)
}

/// The head at `change`'s path in `active`, or `None` when it has none.
fn relay_head(
    store: &mut EngineStore,
    workspace_id: &str,
    active: &str,
    change: &dohc_engine_sync::MomentMaterializationChange,
    secret_key: &mut Option<SecretDataKey>,
) -> Result<Option<RelayHead>, RuntimeError> {
    let path = change.path.as_str();
    Ok(match change.content_kind {
        "secret" => {
            let key = projection_secret_key(store, secret_key)?;
            let Some(plaintext) = SecretFileStore::new(store, key).materialize_secret_file(
                workspace_id,
                active,
                path,
            )?
            else {
                return Ok(None);
            };
            let file_sha = hex_sha256(plaintext.as_bytes());
            drop(plaintext);
            Some(RelayHead {
                sha: required_secret_sha(store, workspace_id, active, path)?,
                file_sha,
            })
        }
        // A redelivered page can predate a change between text and binary.
        "binary" | "text" => {
            relay_ordinary_head_sha(store, workspace_id, active, path)?.map(RelayHead::ordinary)
        }
        _ => return Err(invalid_relay_kind()),
    })
}

/// Whether [`relay_head`] finds a head at `change`'s path in `active`, read
/// from the head's row without its body.
fn relay_has_head(
    store: &EngineStore,
    workspace_id: &str,
    active: &str,
    change: &dohc_engine_sync::MomentMaterializationChange,
) -> Result<bool, RuntimeError> {
    let secret = match change.content_kind {
        "secret" => true,
        "binary" | "text" => false,
        _ => return Err(invalid_relay_kind()),
    };
    has_head(store, workspace_id, active, &change.path, secret)
}

/// What History has at a path: who wrote it, its kind and content hash, and
/// whether it counts as on this disk.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct FileHead {
    pub origin: String,
    pub content_kind: String,
    pub sha256: String,
    pub on_disk: bool,
}

pub(super) fn file_head(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<Option<FileHead>, RuntimeError> {
    let head = store.read_with(|connection| {
        connection
            .prepare_cached(
                "SELECT s.metadata_origin, COALESCE(s.content_kind, 'text'), \
                 COALESCE(s.binary_sha256, s.blob_sha256) \
                 FROM path_aliases a JOIN snapshots s \
                 ON s.workspace_id = a.workspace_id AND s.version_id = a.version_id \
                 AND s.object_id = a.object_id \
                 WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3",
            )
            .and_then(|mut query| {
                query
                    .query_row(params![workspace_id, version_id, path], |row| {
                        Ok(FileHead {
                            origin: row.get(0)?,
                            content_kind: row.get(1)?,
                            sha256: row.get(2)?,
                            on_disk: false,
                        })
                    })
                    .optional()
            })
            .map_err(StorageError::corrupt_public)
    })?;
    let Some(mut head) = head else {
        return Ok(None);
    };
    head.on_disk = store.read_with(|connection| {
        dohc_engine_domain::store::head_on_disk_at(connection, workspace_id, version_id, path)
    })?;
    Ok(Some(head))
}

/// Whether `version_id` has a head at exactly `path`.
pub(super) fn has_head(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    secret: bool,
) -> Result<bool, RuntimeError> {
    let sql = if secret {
        "SELECT EXISTS(SELECT 1 FROM secret_files \
         WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3)"
    } else {
        "SELECT EXISTS(SELECT 1 FROM path_aliases a JOIN snapshots s \
         ON s.workspace_id = a.workspace_id AND s.version_id = a.version_id \
         AND s.object_id = a.object_id \
         WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3)"
    };
    Ok(store.read_with(|connection| {
        connection
            .prepare_cached(sql)
            .and_then(|mut query| {
                query.query_row(params![workspace_id, version_id, path], |row| row.get(0))
            })
            .map_err(StorageError::corrupt_public)
    })?)
}

fn invalid_relay_kind() -> RuntimeError {
    DomainError::StateCorrupt {
        reason: "ordinary materialization kind is invalid",
    }
    .into()
}

#[cfg(test)]
pub(super) mod tests {
    use super::{
        DomainError, Preimage, RuntimeError, ensure_mutation_version_on_store, is_inside,
        materialize_page_on_store, materialize_relay_page_on_store, path_key,
    };
    use dohc_engine_domain::{VersionedTextStore, WriteText};
    use dohc_engine_storage::{FaultInjector, NoFaults};
    use dohc_engine_sync::MomentMaterializationChange;
    use std::cell::RefCell;
    use std::sync::Arc;
    use tokio_util::sync::CancellationToken;

    thread_local! {
        /// The faults relay pages on this thread write their files under.
        pub(in crate::actor) static RELAY_FAULTS: RefCell<Option<Arc<dyn FaultInjector>>> =
            const { RefCell::new(None) };
    }

    /// The caller approved what each file held when it checked. A file
    /// still holding that gets its head, one already holding its head stays,
    /// and any other change to the file since, or a head that is gone,
    /// refuses the page. It never deletes a file.
    #[test]
    fn approved_heads_write_only_over_the_file_the_caller_approved() {
        // The shared test image is already initialized. Only a genuinely
        // new store can bind the root before the first checked pull.
        let scratch = dohc_engine_testkit::ScratchDir::new().unwrap();
        let path = dohc_engine_testkit::engine_db_path(&scratch).unwrap();
        let mut store = dohc_engine_storage::EngineStore::open(&path, 1).unwrap();
        assert!(
            store
                .bind_root_token("test-original-root", &NoFaults)
                .unwrap()
        );
        ensure_mutation_version_on_store(&mut store, "ws", "main", 1, &NoFaults).unwrap();
        let sha = |text: &str| Preimage::Present(dohc_engine_storage::hex_sha256(text.as_bytes()));
        let paths = [
            "approved.md",
            "current.md",
            "absent.md",
            "edited.md",
            "appeared.md",
            "gone.md",
            "held.md",
            "checked.md",
        ];
        for (index, path) in paths.into_iter().enumerate() {
            write_head(&mut store, &format!("doc-{index}"), path, "old\n", 2);
            write_head(&mut store, &format!("doc-{index}"), path, "head\n", 3);
        }
        delete_head(&mut store, "gone.md", 4);
        std::fs::create_dir_all(scratch.join(".dohc")).unwrap();
        std::fs::write(scratch.join(".dohc/visibility.toml"), "[[[").unwrap();
        for (path, disk) in [
            ("approved.md", "old\n"),
            ("current.md", "head\n"),
            ("edited.md", "edited\n"),
            ("appeared.md", "outside\n"),
            ("gone.md", "head\n"),
            ("held.md", "held\n"),
            ("checked.md", "old\n"),
        ] {
            std::fs::write(scratch.join(path), disk).unwrap();
        }
        store
            .write_with(&NoFaults, |tx| {
                dohc_engine_storage::capture_file_holds::record_in(
                    tx,
                    &dohc_engine_storage::capture_file_holds::CaptureFileHold {
                        workspace_id: "ws".into(),
                        source_version_id: "main".into(),
                        object_id: "doc-6".into(),
                        path: "held.md".into(),
                        observed_sha256: dohc_engine_storage::hex_sha256(b"held\n"),
                        observed_size: 5,
                        reason: dohc_engine_storage::capture_file_holds::NOT_REPRESENTABLE.into(),
                        observed_at_ms: 0,
                        attempt_count: 1,
                        retry_requested: false,
                    },
                )
            })
            .unwrap();
        let mut run = |approved: &[(&str, Preimage)]| {
            let approved: std::collections::HashMap<String, super::ApprovedHead> = approved
                .iter()
                .map(|(path, preimage)| {
                    (
                        (*path).to_owned(),
                        super::ApprovedHead {
                            disk: preimage.clone(),
                            pull: matches!(*path, "checked.md" | "held.md").then(|| {
                                super::PullTarget {
                                    version_id: "main".into(),
                                    head: Some(dohc_engine_storage::hex_sha256(b"head\n")),
                                    keep_original: *path == "held.md",
                                    draft_stamp: Some("a".repeat(32)),
                                    move_original: None,
                                }
                            }),
                        },
                    )
                })
                .collect();
            let changes = approved.keys().map(|path| change(path, "write")).collect();
            materialize_page_on_store(
                &mut store,
                "ws",
                &scratch,
                changes,
                Some(&approved),
                &(),
                20,
                &CancellationToken::new(),
            )
        };
        run(&[
            ("approved.md", sha("old\n")),
            ("current.md", sha("old\n")),
            ("absent.md", Preimage::Absent),
            ("held.md", sha("held\n")),
            ("checked.md", sha("old\n")),
        ])
        .unwrap();
        for (path, approved) in [
            ("edited.md", sha("old\n")),
            ("appeared.md", Preimage::Absent),
            ("gone.md", sha("head\n")),
        ] {
            assert!(
                matches!(
                    run(&[(path, approved)]),
                    Err(RuntimeError::Domain(DomainError::ConflictStaleTarget))
                ),
                "{path}"
            );
        }
        let read = |path: &str| std::fs::read_to_string(scratch.join(path)).unwrap();
        assert_eq!(
            paths.map(read),
            [
                "head\n",
                "head\n",
                "head\n",
                "edited\n",
                "outside\n",
                "head\n",
                "held\n",
                "head\n"
            ]
        );
    }

    #[test]
    fn a_page_that_writes_a_recovered_copy_ends_its_queued_writes() {
        let (scratch, _, mut store) = dohc_engine_testkit::open_store();
        ensure_mutation_version_on_store(&mut store, "ws", "main", 1, &NoFaults).unwrap();
        for (now_ms, moment, text, preimage) in [
            (2, "ydoc-recovery-moment-a", "first\n", Preimage::Absent),
            (
                3,
                "ydoc-inactive-recovery-b",
                "second\n",
                Preimage::Present(dohc_engine_storage::hex_sha256(b"first\n")),
            ),
        ] {
            store
                .write_with(&NoFaults, |tx| {
                    let result = dohc_engine_domain::write_text_in_tx(
                        tx,
                        &WriteText {
                            workspace_id: "ws".to_owned(),
                            version_id: "main".to_owned(),
                            object_id: "copy".to_owned(),
                            path: "copy.md".to_owned(),
                            text: text.to_owned(),
                            moment_id: moment.to_owned(),
                            metadata_origin: "sync".to_owned(),
                            metadata_summary: None,
                            metadata_correlation_id: None,
                            author_json: None,
                            now_ms,
                            request_id: None,
                        },
                    )?;
                    dohc_engine_domain::enqueue_write(tx, &result, preimage, "sync")
                })
                .unwrap();
        }
        materialize_relay_page_on_store(
            &mut store,
            "ws",
            &scratch,
            vec![change("copy.md", "write")],
            &(),
            20,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(scratch.join("copy.md")).unwrap(),
            "second\n"
        );
        let pending = store
            .read_with(|conn| {
                conn.prepare("SELECT job_id FROM materialization_jobs WHERE status='pending'")?
                    .query_map([], |row| row.get(0))?
                    .collect::<Result<Vec<String>, rusqlite::Error>>()
            })
            .unwrap();
        assert!(pending.is_empty(), "{pending:?}");
    }

    fn change(path: &str, operation: &'static str) -> MomentMaterializationChange {
        MomentMaterializationChange {
            version_id: "main".into(),
            path: path.into(),
            operation,
            content_kind: "text",
        }
    }

    fn write_head(
        store: &mut dohc_engine_storage::EngineStore,
        object: &str,
        path: &str,
        text: &str,
        now_ms: i64,
    ) {
        VersionedTextStore::new(store)
            .write_text(
                &WriteText {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: object.to_owned(),
                    path: path.to_owned(),
                    text: text.to_owned(),
                    moment_id: format!("moment-{object}-{now_ms}"),
                    metadata_origin: "test".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
    }

    fn delete_head(store: &mut dohc_engine_storage::EngineStore, path: &str, now_ms: i64) {
        VersionedTextStore::new(store)
            .delete_text_file(
                &dohc_engine_domain::DeleteTextFile {
                    workspace_id: "ws".to_owned(),
                    version_id: "main".to_owned(),
                    path: path.to_owned(),
                    moment_id: format!("moment-delete-{now_ms}"),
                    request_id: None,
                    metadata_origin: "test".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms,
                },
                &NoFaults,
            )
            .unwrap();
    }

    /// An older build's page can carry a change for Finder's `.DS_Store`. The
    /// page skips it and still places the rest.
    #[test]
    fn a_page_skips_a_change_at_an_ignored_path() {
        let (scratch, _, mut store) = dohc_engine_testkit::open_store();
        ensure_mutation_version_on_store(&mut store, "ws", "main", 1, &NoFaults).unwrap();
        write_head(&mut store, "notes", "notes.md", "body\n", 2);
        materialize_relay_page_on_store(
            &mut store,
            "ws",
            &scratch,
            vec![change(".DS_Store", "write"), change("notes.md", "write")],
            &(),
            20,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(scratch.join("notes.md")).unwrap(),
            "body\n"
        );
        assert!(!scratch.join(".DS_Store").exists());
    }

    #[test]
    fn containment_respects_component_boundaries_in_any_case() {
        let inside = |path, ancestor| is_inside(&path_key(path), &path_key(ancestor));
        assert!(inside("D/sub/a.md", "D"));
        assert!(inside("X.md/child.md", "x.md"));
        assert!(!inside("Dog/a.md", "D"));
        assert!(!inside("D", "d"));
    }

    #[test]
    fn plaintext_switch_reuses_text_blobs_and_relay_head_preserves_error_semantics() {
        use super::{StayedFiles, relay_ordinary_head_sha, switch_active_version_on_store};
        use dohc_engine_domain::DomainError;
        use dohc_engine_storage::StorageError;
        use rusqlite::params;

        let (scratch, _, mut store) = dohc_engine_testkit::open_store();
        ensure_mutation_version_on_store(&mut store, "ws", "main", 1, &NoFaults).unwrap();
        write_head(&mut store, "doc-same", "same.md", "unchanged\n", 2);
        write_head(&mut store, "doc-diff", "diff.md", "v1\n", 3);
        write_head(&mut store, "doc-del", "only-v1.md", "gone in v2\n", 4);
        std::fs::write(scratch.join("same.md"), "unchanged\n").unwrap();
        std::fs::write(scratch.join("diff.md"), "v1\n").unwrap();
        std::fs::write(scratch.join("only-v1.md"), "gone in v2\n").unwrap();

        let v2_body = "v2 updated\n";
        let v2_sha = dohc_engine_storage::hex_sha256(v2_body.as_bytes());
        let same_sha = dohc_engine_storage::hex_sha256(b"unchanged\n");
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms) \
                     VALUES ('ws', 'v2', 'named', 'V2', 5)",
                    [],
                )
                .map_err(StorageError::persist_public)?;
                tx.execute(
                    "INSERT OR IGNORE INTO blobs (sha256, byte_length, text) VALUES (?1, ?2, ?3)",
                    params![&v2_sha, v2_body.len() as i64, v2_body],
                )
                .map_err(StorageError::persist_public)?;
                for (obj, path, sha) in [
                    ("doc-same", "same.md", &same_sha),
                    ("doc-diff", "diff.md", &v2_sha),
                ] {
                    tx.execute(
                        "INSERT INTO snapshots \
                         (workspace_id, version_id, object_id, path, blob_sha256, content_kind, \
                          updated_at_ms, latest_moment_id, metadata_origin) \
                         VALUES ('ws', 'v2', ?1, ?2, ?3, 'text', 6, 'm-v2', 'test')",
                        params![obj, path, sha],
                    )
                    .map_err(StorageError::persist_public)?;
                    tx.execute(
                        "INSERT INTO path_aliases (workspace_id, version_id, path, object_id) \
                         VALUES ('ws', 'v2', ?1, ?2)",
                        params![path, obj],
                    )
                    .map_err(StorageError::persist_public)?;
                }
                Ok::<_, StorageError>(())
            })
            .unwrap();

        let empty_sha = dohc_engine_storage::hex_sha256(&[]);
        switch_active_version_on_store(
            &mut store,
            "ws",
            "v2",
            &scratch,
            &mut StayedFiles::default(),
            &(),
            10,
            &NoFaults,
            &CancellationToken::new(),
        )
        .unwrap()
        .complete()
        .expect("every file switched");

        assert_eq!(
            std::fs::read_to_string(scratch.join("diff.md")).unwrap(),
            v2_body
        );
        assert_eq!(
            std::fs::read_to_string(scratch.join("same.md")).unwrap(),
            "unchanged\n"
        );
        assert!(!scratch.join("only-v1.md").exists());
        // Text write must NOT duplicate into binary_blobs; only the empty delete sentinel exists.
        assert!(!store.has_binary_blob(&v2_sha).unwrap());
        assert!(!store.has_binary_blob(&same_sha).unwrap());
        assert!(store.has_binary_blob(&empty_sha).unwrap());

        // Switching back to main (no deletes) must add zero binary_blobs rows.
        let bin_before = store.binary_blob_count().unwrap();
        switch_active_version_on_store(
            &mut store,
            "ws",
            "main",
            &scratch,
            &mut StayedFiles::default(),
            &(),
            20,
            &NoFaults,
            &CancellationToken::new(),
        )
        .unwrap()
        .complete()
        .expect("every file switched");
        assert_eq!(store.binary_blob_count().unwrap(), bin_before);
        assert_eq!(
            std::fs::read_to_string(scratch.join("diff.md")).unwrap(),
            "v1\n"
        );
        assert_eq!(
            std::fs::read_to_string(scratch.join("only-v1.md")).unwrap(),
            "gone in v2\n"
        );

        // Distinguish a missing version, a missing head and each ordinary kind.
        assert!(matches!(
            relay_ordinary_head_sha(&store, "ws", "missing-version", "same.md"),
            Err(crate::error::RuntimeError::Domain(
                DomainError::VersionNotFound
            ))
        ));
        assert_eq!(
            relay_ordinary_head_sha(&store, "ws", "main", "absent.md").unwrap(),
            None
        );
        assert_eq!(
            relay_ordinary_head_sha(&store, "ws", "main", "same.md")
                .unwrap()
                .as_deref(),
            Some(same_sha.as_str())
        );

        let sha = binary_head(&mut store, "main", b"\x89PNG\r\n");
        assert_eq!(
            relay_ordinary_head_sha(&store, "ws", "main", "pic.png").unwrap(),
            Some(sha)
        );
        assert!(matches!(
            VersionedTextStore::new(&mut store).read_text("ws", "main", "pic.png"),
            Err(DomainError::BinaryHeadNotText)
        ));
    }

    fn binary_head(
        store: &mut dohc_engine_storage::EngineStore,
        version: &str,
        bytes: &[u8],
    ) -> String {
        use dohc_engine_storage::StorageError;
        let bin_sha = store.put_binary_blob(bytes).unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                     VALUES ('ws', 'doc-bin', 1)",
                    [],
                )
                .map_err(StorageError::persist_public)?;
                tx.execute(
                    "INSERT INTO snapshots \
                     (workspace_id, version_id, object_id, path, content_kind, binary_sha256, \
                      updated_at_ms, latest_moment_id, metadata_origin) \
                     VALUES ('ws', ?2, 'doc-bin', 'pic.png', 'binary', ?1, 7, 'm-bin', 'test')",
                    rusqlite::params![&bin_sha, version],
                )
                .map_err(StorageError::persist_public)?;
                tx.execute(
                    "INSERT INTO path_aliases (workspace_id, version_id, path, object_id) \
                     VALUES ('ws', ?1, 'pic.png', 'doc-bin')",
                    [version],
                )
                .map_err(StorageError::persist_public)?;
                Ok::<_, StorageError>(())
            })
            .unwrap();
        bin_sha
    }

    #[test]
    fn relay_uses_the_current_file_kind_on_redelivery() {
        let (scratch, _, mut store) = dohc_engine_testkit::open_store();
        ensure_mutation_version_on_store(&mut store, "ws", "main", 1, &NoFaults).unwrap();
        binary_head(&mut store, "main", b"\x89PNG\r\n");
        write_head(&mut store, "text", "note.md", "current", 2);
        for (path, content_kind) in [("pic.png", "text"), ("note.md", "binary")] {
            materialize_relay_page_on_store(
                &mut store,
                "ws",
                &scratch,
                vec![MomentMaterializationChange {
                    version_id: "main".into(),
                    path: path.into(),
                    operation: "write",
                    content_kind,
                }],
                &(),
                3,
                &CancellationToken::new(),
            )
            .unwrap();
        }
        assert_eq!(
            std::fs::read(scratch.join("pic.png")).unwrap(),
            b"\x89PNG\r\n"
        );
        assert_eq!(std::fs::read(scratch.join("note.md")).unwrap(), b"current");
    }

    #[test]
    fn a_stale_text_event_still_verifies_the_current_binary() {
        check_damaged_binary_head(false);
    }

    #[test]
    fn a_matching_text_blob_cannot_mask_a_damaged_binary_before_rename() {
        check_damaged_binary_head(true);
    }

    fn check_damaged_binary_head(rename: bool) {
        use dohc_engine_storage::StorageError;

        let (scratch, _, mut store) = dohc_engine_testkit::open_store();
        ensure_mutation_version_on_store(&mut store, "ws", "main", 1, &NoFaults).unwrap();
        write_head(&mut store, "note", "a.md", "original", 2);
        let sha = binary_head(&mut store, "main", b"original");
        damage_binary(&mut store, &sha);
        let source = if rename { "Pic.png" } else { "pic.png" };
        std::fs::write(scratch.join(source), b"original").unwrap();
        let page = if rename {
            vec![
                change("a.md", "write"),
                MomentMaterializationChange {
                    content_kind: "binary",
                    ..change(source, "delete")
                },
                MomentMaterializationChange {
                    content_kind: "binary",
                    ..change("pic.png", "write")
                },
            ]
        } else {
            // The current binary is already on disk and the page still calls it text.
            vec![change("pic.png", "write")]
        };
        let result = materialize_relay_page_on_store(
            &mut store,
            "ws",
            &scratch,
            page,
            &(),
            30,
            &CancellationToken::new(),
        );
        assert_eq!(std::fs::read(scratch.join(source)).unwrap(), b"original");
        assert!(
            matches!(
                result,
                Err(RuntimeError::Domain(DomainError::Storage(
                    StorageError::BlobIntegrity { .. }
                ))) | Err(RuntimeError::Storage(StorageError::BlobIntegrity { .. }))
            ),
            "rename={rename}: {result:?}"
        );
        assert!(
            store
                .list_pending_materialization_jobs()
                .unwrap()
                .is_empty()
        );
    }

    fn damage_binary(store: &mut dohc_engine_storage::EngineStore, sha: &str) {
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE binary_blobs SET bytes = zeroblob(byte_length) WHERE sha256 = ?1",
                    [sha],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)
            })
            .unwrap();
    }

    #[test]
    fn a_damaged_binary_blocks_a_switch_before_a_paired_delete() {
        check_damaged_switch_target(b"\x89PNG\r\n");
    }

    #[test]
    fn a_matching_text_blob_cannot_mask_a_damaged_switch_target() {
        check_damaged_switch_target(b"only copy");
    }

    fn check_damaged_switch_target(bytes: &[u8]) {
        use dohc_engine_storage::StorageError;
        let (scratch, _, mut store) = dohc_engine_testkit::open_store();
        ensure_mutation_version_on_store(&mut store, "ws", "main", 1, &NoFaults).unwrap();
        write_head(&mut store, "only", "main.md", "only copy", 2);
        std::fs::write(scratch.join("main.md"), b"only copy").unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms) \
                 VALUES ('ws', 'v2', 'named', 'V2', 5)",
                    [],
                )
                .map_err(StorageError::persist_public)
            })
            .unwrap();
        let sha = binary_head(&mut store, "v2", bytes);
        assert!(store.holds_whole_content(&sha, false).unwrap());
        damage_binary(&mut store, &sha);
        let result = super::switch_active_version_on_store(
            &mut store,
            "ws",
            "v2",
            &scratch,
            &mut super::StayedFiles::default(),
            &(),
            30,
            &NoFaults,
            &CancellationToken::new(),
        );
        assert_eq!(
            std::fs::read(scratch.join("main.md")).unwrap(),
            b"only copy"
        );
        assert!(
            matches!(
                result,
                Err(RuntimeError::Storage(StorageError::BlobIntegrity { .. }))
            ),
            "{result:?}"
        );
        assert_eq!(
            VersionedTextStore::new(&mut store)
                .get_active_version("ws")
                .unwrap()
                .version_id,
            "main"
        );
        assert!(
            store
                .list_pending_materialization_jobs()
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn damaged_inline_bytes_do_not_count_as_a_whole_copy() {
        let (_scratch, _, mut store) = dohc_engine_testkit::open_store();
        let sha = store.put_binary_blob(b"original").unwrap();
        damage_binary(&mut store, &sha);
        assert!(!store.holds_whole_content(&sha, false).unwrap());
    }

    #[test]
    fn damaged_inline_text_does_not_count_as_a_whole_copy() {
        let (_scratch, _, mut store) = dohc_engine_testkit::open_store();
        ensure_mutation_version_on_store(&mut store, "ws", "main", 1, &NoFaults).unwrap();
        write_head(&mut store, "note", "note.md", "original", 2);
        let sha = dohc_engine_storage::hex_sha256(b"original");
        assert!(store.holds_whole_content(&sha, false).unwrap());
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE blobs SET text = 'replaced' WHERE sha256 = ?1",
                    [&sha],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)
            })
            .unwrap();
        assert!(!store.holds_whole_content(&sha, false).unwrap());
    }

    #[test]
    fn corrupt_text_blob_aborts_relay_rename_and_version_switch_before_deleting_source() {
        use super::{StayedFiles, switch_active_version_on_store};
        use dohc_engine_storage::StorageError;
        use rusqlite::params;

        let (scratch, _, mut store) = dohc_engine_testkit::open_store();
        ensure_mutation_version_on_store(&mut store, "ws", "main", 1, &NoFaults).unwrap();
        let body = "precious content\n";
        let sha = dohc_engine_storage::hex_sha256(body.as_bytes());
        write_head(&mut store, "doc-1", "new.md", body, 2);
        write_head(&mut store, "doc-case", "Case-Old.md", body, 3);
        write_head(
            &mut store,
            "doc-main-only",
            "main-only.md",
            "stay intact\n",
            4,
        );
        // Simulate on-disk rename sources still intact while DB heads moved,
        // and corrupt the stored text bytes under the destination digest.
        std::fs::write(scratch.join("old.md"), body).unwrap();
        std::fs::write(scratch.join("case-old.md"), body).unwrap();
        std::fs::write(scratch.join("main-only.md"), "stay intact\n").unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE blobs SET text = 'corrupted content' WHERE sha256 = ?1",
                    params![&sha],
                )
                .map_err(StorageError::persist_public)?;
                Ok::<_, StorageError>(())
            })
            .unwrap();

        let err = materialize_relay_page_on_store(
            &mut store,
            "ws",
            &scratch,
            vec![change("old.md", "delete"), change("new.md", "write")],
            &(),
            20,
            &CancellationToken::new(),
        )
        .expect_err("corrupt destination text blob must abort batch before committing delete");
        assert!(matches!(
            err,
            crate::error::RuntimeError::Storage(StorageError::BlobIntegrity { .. })
        ));
        assert_eq!(
            std::fs::read_to_string(scratch.join("old.md")).unwrap(),
            body
        );
        assert!(!scratch.join("new.md").exists());
        assert!(
            store
                .list_pending_materialization_jobs()
                .unwrap()
                .is_empty()
        );

        // Case-only rename spans two dependent relay batches (delete batch flushed
        // before colliding write); preflight must detect destination corruption
        // before replaying the source delete.
        let case_err = materialize_relay_page_on_store(
            &mut store,
            "ws",
            &scratch,
            vec![
                change("case-old.md", "delete"),
                change("Case-Old.md", "write"),
            ],
            &(),
            25,
            &CancellationToken::new(),
        )
        .expect_err(
            "corrupt case-only rename destination must abort before flushing source delete",
        );
        assert!(matches!(
            case_err,
            crate::error::RuntimeError::Storage(StorageError::BlobIntegrity { .. })
        ));
        assert_eq!(
            std::fs::read_to_string(scratch.join("case-old.md")).unwrap(),
            body
        );
        let root_names: std::collections::HashSet<String> = std::fs::read_dir(&scratch)
            .unwrap()
            .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
            .collect();
        assert!(root_names.contains("case-old.md"));
        assert!(!root_names.contains("Case-Old.md"));
        assert!(
            store
                .list_pending_materialization_jobs()
                .unwrap()
                .is_empty()
        );

        // Same invariant on active version switch: corrupt target blob aborts before
        // switching active_versions or committing paired deletes for main-only.md.
        store
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms) \
                     VALUES ('ws', 'v2', 'named', 'V2', 5)",
                    [],
                )
                .map_err(StorageError::persist_public)?;
                tx.execute(
                    "INSERT INTO snapshots \
                     (workspace_id, version_id, object_id, path, blob_sha256, content_kind, \
                      updated_at_ms, latest_moment_id, metadata_origin) \
                     VALUES ('ws', 'v2', 'doc-1', 'v2-new.md', ?1, 'text', 6, 'm-v2', 'test')",
                    params![&sha],
                )
                .map_err(StorageError::persist_public)?;
                tx.execute(
                    "INSERT INTO path_aliases (workspace_id, version_id, path, object_id) \
                     VALUES ('ws', 'v2', 'v2-new.md', 'doc-1')",
                    [],
                )
                .map_err(StorageError::persist_public)?;
                Ok::<_, StorageError>(())
            })
            .unwrap();
        let switch_err = switch_active_version_on_store(
            &mut store,
            "ws",
            "v2",
            &scratch,
            &mut StayedFiles::default(),
            &(),
            30,
            &NoFaults,
            &CancellationToken::new(),
        )
        .expect_err("corrupt target blob must abort version switch before committing");
        assert!(matches!(
            switch_err,
            crate::error::RuntimeError::Storage(StorageError::BlobIntegrity { .. })
        ));
        assert_eq!(
            VersionedTextStore::new(&mut store)
                .get_active_version("ws")
                .unwrap()
                .version_id,
            "main"
        );
        assert_eq!(
            std::fs::read_to_string(scratch.join("main-only.md")).unwrap(),
            "stay intact\n"
        );
        assert_eq!(
            std::fs::read_to_string(scratch.join("old.md")).unwrap(),
            body
        );
        assert!(
            store
                .list_pending_materialization_jobs()
                .unwrap()
                .is_empty()
        );
    }
}
