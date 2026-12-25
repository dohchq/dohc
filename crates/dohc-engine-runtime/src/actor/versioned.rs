use super::ActorHandle;
use super::capture::{WorkspaceRootGuard, validate_workspace_root};
use super::journal::journal_moment_outbound_in_tx;
use super::materialization::{
    PostCommitMaterializeOutcome, SelfWriteRecorder, materialize_expected_job,
    materialize_pending_job, worse_materialize_outcome,
};
use super::search::search_domain;
use super::versions::{
    ensure_mutation_version_on_store, reconcile_active_plaintext_projection_on_store,
};
use crate::error::RuntimeError;
use crate::search::{delete_file_search_index, upsert_file_search_index};
use dohc_engine_collab::{DocKey, LeaseRegistry, WriterDocCache};
use dohc_engine_domain::{
    BinaryHead, BinaryWriteResult, CompareTextFileVersions, DeleteResult, DeleteTextFile,
    DiskNotTakenIn, DomainError, InbandBinary, InbandText, ListedTextConflict,
    MergeTextFileFromVersion, MergeTextFileResult, RenameResult, RenameTextFile,
    ResolveTextConflict, ResolveTextConflictResult, RollbackTextFileMutation, TextConflict,
    TextSnapshot, VersionedTextComparison, VersionedTextStore, WriteBinary, WriteResult, WriteText,
    binary_delete_job_id, binary_rename_delete_job_id, binary_rename_write_job_id,
    binary_rollback_job_identity, binary_write_job_id, enqueue_binary_delete,
    enqueue_binary_rename, insert_text_conflict_if_absent, rollback_compensating_moment_id,
    write_text_in_tx,
};
use dohc_engine_storage::text;
use dohc_engine_storage::{
    EngineStore, FaultAction, FaultInjector, FaultPoint, JobStatus, MaterializationOperation,
    Preimage, StorageError, TxnOutcome, hex_sha256,
};
use dohc_engine_sync::{
    ApplyDisposition, ApplyOutcome, ConflictApplyResult, ReplicationEnvelope, answer_review_in_tx,
    apply_conflict_envelope, own_text_moment_in, read_replayed_refusal,
    retain_refusal_for_direct_retry, review_conflict_in,
};
use rusqlite::{OptionalExtension, params};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathClearSince {
    pub after_moment_order: i64,
    pub allowed_object_id: String,
    pub expected_head_moment_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct WriteConditions {
    pub create_only: bool,
    pub expected_sha256: Option<String>,
    pub path_clear_since: Option<PathClearSince>,
}

impl WriteConditions {
    fn fingerprint(&self) -> String {
        match &self.path_clear_since {
            None => serde_json::json!([self.create_only, self.expected_sha256]).to_string(),
            Some(guard) => serde_json::json!([
                self.create_only,
                self.expected_sha256,
                guard.after_moment_order,
                guard.allowed_object_id,
                guard.expected_head_moment_id,
            ])
            .to_string(),
        }
    }

    fn check(
        &self,
        root: &std::path::Path,
        path: &str,
        before_present: bool,
    ) -> Result<(), RuntimeError> {
        use dohc_engine_files::materialize::{
            ProjectionTargetKind, ProjectionTargetState, probe_projection_target,
        };
        if !self.create_only && self.expected_sha256.is_none() {
            return Ok(());
        }
        if self.create_only
            && (before_present
                || !matches!(
                    probe_projection_target(root, path, ProjectionTargetKind::Plaintext),
                    ProjectionTargetState::Absent
                ))
        {
            return Err(DomainError::TargetPathExists.into());
        }
        if let Some(expected) = &self.expected_sha256 {
            let current_sha256 =
                dohc_engine_files::materialize::write_precondition_sha256(root, path)?;
            if current_sha256.as_ref() != Some(expected) {
                return Err(DomainError::WritePreconditionFailed { current_sha256 }.into());
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextWriteExecutionResult {
    pub write: WriteResult,
    pub materialized: bool,
    pub materialize_outcome: PostCommitMaterializeOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BinaryWriteExecutionResult {
    pub write: BinaryWriteResult,
    pub materialized: bool,
    pub materialize_outcome: PostCommitMaterializeOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MergeExecutionResult {
    pub merge: MergeTextFileResult,
    pub materialize_enqueued: bool,
    pub materialized: bool,
    pub materialize_outcome: PostCommitMaterializeOutcome,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RollbackExecutionResult {
    pub deduped: bool,
    pub materialize_enqueued: bool,
    pub materialized: bool,
    pub materialize_outcome: PostCommitMaterializeOutcome,
    /// Automation claims the restored text's field changes inserted, for the
    /// caller to announce.
    pub automation_claims: Vec<dohc_engine_domain::AutomationClaim>,
}

impl ActorHandle {
    pub async fn ensure_no_adopted_owner_under_path(
        &self,
        workspace_id: String,
        version_id: String,
        path: String,
    ) -> Result<(), RuntimeError> {
        self.run(move |store, _| {
            let path = dohc_engine_domain::validate_addressable_plaintext_path(&path)?;
            store
                .read_with(|conn| {
                    dohc_engine_sync::ensure_no_adopted_owner_under_path(
                        conn,
                        &workspace_id,
                        &version_id,
                        &path,
                    )
                })
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// Whether this computer owns the page at `path` live.
    pub async fn live_page_owned(
        &self,
        workspace_id: String,
        version_id: String,
        path: String,
    ) -> Result<bool, RuntimeError> {
        self.run(move |store, _| {
            let path = dohc_engine_domain::validate_addressable_plaintext_path(&path)?;
            store
                .read_with(|conn| {
                    dohc_engine_sync::live_page_owned(conn, &workspace_id, &version_id, &path)
                })
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// The live page on this computer that a move of `folder` would split.
    pub async fn live_page_under_folder(
        &self,
        workspace_id: String,
        version_id: String,
        folder: String,
    ) -> Result<Option<dohc_engine_sync::LivePageUnderFolder>, RuntimeError> {
        self.run(move |store, _| {
            let folder = dohc_engine_domain::validate_addressable_plaintext_path(&folder)?;
            store
                .read_with(|conn| {
                    dohc_engine_sync::live_page_under_folder(
                        conn,
                        &workspace_id,
                        &version_id,
                        &folder,
                    )
                })
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// Execute a versioned-text write on the actor's single writer thread.
    pub async fn versioned_text_write(
        &self,
        input: WriteText,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<WriteResult, RuntimeError> {
        let root_dir: Option<PathBuf> = None;
        self.run(move |store, cache| {
            let selective = input.metadata_origin != "restore";
            with_local_file_mutation_cache_evict(
                cache,
                || {
                    versioned_text_write_on_store(
                        store,
                        &input,
                        root_dir.as_deref(),
                        None,
                        faults.as_ref(),
                        &token,
                    )
                },
                |result| {
                    selective.then(|| {
                        DocKey::new(
                            &result.snapshot.workspace_id,
                            &result.snapshot.version_id,
                            &result.snapshot.object_id,
                        )
                    })
                },
            )
        })
        .await
    }

    /// Execute an RPC text write with its FTS row in the same transaction.
    pub async fn versioned_text_write_indexed(
        &self,
        input: WriteText,
        root_dir: PathBuf,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<WriteResult, RuntimeError> {
        self.versioned_text_write_indexed_with_history(input, root_dir, None, faults, token)
            .await
    }

    pub async fn versioned_text_write_indexed_with_history(
        &self,
        input: WriteText,
        root_dir: PathBuf,
        restore_before_moment_id: Option<String>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<WriteResult, RuntimeError> {
        let root_dir: Option<PathBuf> = Some(root_dir);
        self.run(move |store, cache| {
            let selective =
                restore_before_moment_id.is_none() && input.metadata_origin != "restore";
            with_local_file_mutation_cache_evict(
                cache,
                || {
                    versioned_text_write_on_store(
                        store,
                        &input,
                        root_dir.as_deref(),
                        restore_before_moment_id.as_deref(),
                        faults.as_ref(),
                        &token,
                    )
                },
                |result| {
                    selective.then(|| {
                        DocKey::new(
                            &result.snapshot.workspace_id,
                            &result.snapshot.version_id,
                            &result.snapshot.object_id,
                        )
                    })
                },
            )
        })
        .await
    }

    /// Execute, index, and materialize a caller-originated binary write on the
    /// actor's sole writer thread.
    pub async fn versioned_binary_write(
        &self,
        input: WriteBinary,
        root_dir: PathBuf,
        self_writes: Arc<dyn SelfWriteRecorder>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<BinaryWriteExecutionResult, RuntimeError> {
        self.run(move |store, cache| {
            let selective = input.metadata_origin != "restore";
            with_local_file_mutation_cache_evict(
                cache,
                || {
                    versioned_binary_write_on_store(
                        store,
                        &input,
                        &root_dir,
                        self_writes.as_ref(),
                        faults.as_ref(),
                        &token,
                    )
                },
                |result| {
                    selective.then(|| {
                        DocKey::new(
                            &input.workspace_id,
                            &input.version_id,
                            &result.write.object_id,
                        )
                    })
                },
            )
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn versioned_text_publish(
        &self,
        input: WriteText,
        root: PathBuf,
        conditions: WriteConditions,
        restore_before_moment_id: Option<String>,
        self_writes: Arc<dyn SelfWriteRecorder>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<TextWriteExecutionResult, RuntimeError> {
        self.run(move |store, cache| {
            with_local_file_mutation_cache_reset(cache, || {
                if restore_before_moment_id.is_none() && input.metadata_origin != "restore" {
                    let (ws, version, at) = (&input.workspace_id, &input.version_id, &input.path);
                    let (expected, now) = (conditions.expected_sha256.as_deref(), input.now_ms);
                    let faults = faults.as_ref();
                    take_in_named_disk(
                        store, &root, ws, version, at, expected, now, faults, &token,
                    )?;
                }
                let write = versioned_text_write_with_publication_on_store(
                    store,
                    &input,
                    Some(&root),
                    restore_before_moment_id.as_deref(),
                    Some(&conditions),
                    None,
                    faults.as_ref(),
                    &token,
                )?;
                if restore_before_moment_id.is_some() {
                    materialize_scene_assets_restored_with(
                        store,
                        &root,
                        &input,
                        &write.moment.moment_id,
                        self_writes.as_ref(),
                        faults.as_ref(),
                    );
                }
                let (materialized, materialize_outcome) = publish_write_job(
                    store,
                    &root,
                    &input.workspace_id,
                    &input.version_id,
                    input.request_id.as_deref(),
                    &format!("authored-mat_{}", write.moment.moment_id),
                    self_writes.as_ref(),
                    input.now_ms,
                    faults.as_ref(),
                )?;
                Ok(TextWriteExecutionResult {
                    write,
                    materialized,
                    materialize_outcome,
                })
            })
        })
        .await
    }

    /// Whether keyed write `request_id`, whose recorded result is
    /// `moment_id`, reached disk. A committed moment alone never says so.
    pub async fn publication_applied(
        &self,
        workspace_id: String,
        request_id: String,
        moment_id: String,
    ) -> Result<bool, RuntimeError> {
        self.run(move |store, _| {
            publication_applied_on_store(store, &workspace_id, &request_id, &moment_id)
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn versioned_binary_write_with_conditions(
        &self,
        input: WriteBinary,
        root: PathBuf,
        conditions: WriteConditions,
        restore_before_moment_id: Option<String>,
        self_writes: Arc<dyn SelfWriteRecorder>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<BinaryWriteExecutionResult, RuntimeError> {
        self.run(move |store, cache| {
            with_local_file_mutation_cache_reset(cache, || {
                if restore_before_moment_id.is_none() && input.metadata_origin != "restore" {
                    let (ws, version, at) = (&input.workspace_id, &input.version_id, &input.path);
                    let (expected, now) = (conditions.expected_sha256.as_deref(), input.now_ms);
                    let faults = faults.as_ref();
                    take_in_named_disk(
                        store, &root, ws, version, at, expected, now, faults, &token,
                    )?;
                }
                versioned_binary_write_conditioned_on_store(
                    store,
                    &input,
                    &root,
                    Some(&conditions),
                    restore_before_moment_id.as_deref(),
                    self_writes.as_ref(),
                    faults.as_ref(),
                    &token,
                )
            })
        })
        .await
    }

    pub async fn versioned_text_rename(
        &self,
        input: RenameTextFile,
        root_dir: PathBuf,
        self_writes: Arc<dyn SelfWriteRecorder>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<RenameResult, RuntimeError> {
        self.run(move |store, cache| {
            with_local_file_mutation_cache_reset(cache, || {
                versioned_text_rename_on_store(
                    store,
                    &input,
                    &root_dir,
                    self_writes.as_ref(),
                    faults.as_ref(),
                    &token,
                )
            })
        })
        .await
    }

    pub async fn versioned_text_delete(
        &self,
        input: DeleteTextFile,
        root_dir: PathBuf,
        self_writes: Arc<dyn SelfWriteRecorder>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<DeleteResult, RuntimeError> {
        self.versioned_text_delete_expected_object(
            input,
            None,
            None,
            None,
            false,
            root_dir,
            self_writes,
            faults,
            token,
        )
        .await
    }

    /// `confirm_absent` marks a delete whose reason is that the file is gone
    /// from disk, observed off the actor. The actor confirms it on its own
    /// thread and refuses with a retryable error while anything is at the path
    /// or an unfinished replace moved it aside.
    #[allow(clippy::too_many_arguments)]
    pub async fn versioned_text_delete_expected_object(
        &self,
        input: DeleteTextFile,
        expected_object_id: Option<String>,
        expected_sha256: Option<String>,
        path_clear_since: Option<PathClearSince>,
        confirm_absent: bool,
        root_dir: PathBuf,
        self_writes: Arc<dyn SelfWriteRecorder>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<DeleteResult, RuntimeError> {
        self.run(move |store, cache| {
            with_local_file_mutation_cache_reset(cache, || {
                versioned_text_delete_on_store(
                    store,
                    &input,
                    expected_object_id.as_deref(),
                    expected_sha256.as_deref(),
                    path_clear_since.as_ref(),
                    confirm_absent,
                    &root_dir,
                    self_writes.as_ref(),
                    faults.as_ref(),
                    &token,
                )
            })
        })
        .await
    }

    pub async fn versioned_text_rollback(
        &self,
        input: RollbackTextFileMutation,
        root_dir: PathBuf,
        self_writes: Arc<dyn SelfWriteRecorder>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<RollbackExecutionResult, RuntimeError> {
        self.run(move |store, cache| {
            with_local_file_mutation_cache_reset(cache, || {
                versioned_text_rollback_on_store(
                    store,
                    &input,
                    &root_dir,
                    self_writes.as_ref(),
                    faults.as_ref(),
                    &token,
                )
            })
        })
        .await
    }

    pub async fn versioned_text_compare(
        &self,
        input: CompareTextFileVersions,
    ) -> Result<VersionedTextComparison, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .compare_text_file_versions(&input)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn versioned_text_merge(
        &self,
        input: MergeTextFileFromVersion,
        root_dir: PathBuf,
        self_writes: Arc<dyn SelfWriteRecorder>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<MergeExecutionResult, RuntimeError> {
        self.run(move |store, cache| {
            with_local_file_mutation_cache_reset(cache, || {
                versioned_text_merge_on_store(
                    store,
                    &input,
                    &root_dir,
                    self_writes.as_ref(),
                    faults.as_ref(),
                    &token,
                )
            })
        })
        .await
    }

    pub async fn read_binary(
        &self,
        workspace_id: String,
        version_id: String,
        path: String,
    ) -> Result<Option<BinaryHead>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .read_binary(&workspace_id, &version_id, &path)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn read_binary_blob(
        &self,
        workspace_id: String,
        sha256: String,
    ) -> Result<Option<dohc_engine_domain::BinaryBlobRead>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .read_binary_blob(&workspace_id, &sha256)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn read_binary_blob_for_egress(
        &self,
        workspace_id: String,
        sha256: String,
    ) -> Result<Option<dohc_engine_domain::BinaryBlobRead>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .read_binary_blob_for_egress(&workspace_id, &sha256)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn read_text_blob(
        &self,
        workspace_id: String,
        sha256: String,
    ) -> Result<Option<dohc_engine_domain::TextBlobRead>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .read_text_blob(&workspace_id, &sha256)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn read_text_blob_for_egress(
        &self,
        workspace_id: String,
        sha256: String,
    ) -> Result<Option<dohc_engine_domain::TextBlobRead>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .read_text_blob_for_egress(&workspace_id, &sha256)
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// Text head with the body hydrated only under `cap` — one actor turn.
    pub async fn read_text_inband(
        &self,
        workspace_id: String,
        version_id: String,
        path: String,
        cap: usize,
    ) -> Result<Option<InbandText>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .read_text_inband(&workspace_id, &version_id, &path, cap)
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// Binary head with the bytes hydrated only under `cap` — one actor turn.
    pub async fn read_binary_inband(
        &self,
        workspace_id: String,
        version_id: String,
        path: String,
        cap: usize,
    ) -> Result<Option<InbandBinary>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .read_binary_inband(&workspace_id, &version_id, &path, cap)
                .map_err(RuntimeError::from)
        })
        .await
    }

    /// Read one versioned text snapshot on the actor-owned connection.
    pub async fn versioned_text_read(
        &self,
        workspace_id: String,
        version_id: String,
        path: String,
        token: CancellationToken,
    ) -> Result<Option<TextSnapshot>, RuntimeError> {
        self.run(move |store, _| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                VersionedTextStore::new(store)
                    .read_text(&workspace_id, &version_id, &path)
                    .map_err(RuntimeError::from)
            }
        })
        .await
    }

    pub async fn resolve_files(
        &self,
        workspace_id: String,
        version_id: Option<String>,
        targets: Vec<dohc_engine_domain::FileResolveTarget>,
        token: CancellationToken,
    ) -> Result<(String, Vec<dohc_engine_domain::FileResolution>), RuntimeError> {
        self.run(move |store, _| {
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            let result = VersionedTextStore::new(store)
                .resolve_files(&workspace_id, version_id.as_deref(), &targets)
                .map_err(RuntimeError::from);
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            result
        })
        .await
    }

    pub async fn resolve_path_object(
        &self,
        workspace_id: String,
        version_id: String,
        path: String,
    ) -> Result<Option<String>, RuntimeError> {
        self.run(move |store, _| {
            VersionedTextStore::new(store)
                .object_id_for_path(&workspace_id, &version_id, &path)
                .map_err(RuntimeError::from)
        })
        .await
    }

    pub async fn conflict_list(
        &self,
        workspace_id: String,
        status: Option<String>,
        after_conflict_id: Option<String>,
        token: CancellationToken,
    ) -> Result<Vec<ListedTextConflict>, RuntimeError> {
        self.run(move |store, _| {
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            let mut conflicts = VersionedTextStore::new(store).list_text_conflicts_page(
                &workspace_id,
                status.as_deref(),
                after_conflict_id.as_deref(),
            )?;
            let ids: Vec<&str> = conflicts
                .iter()
                .map(|conflict| conflict.conflict_id.as_str())
                .collect();
            let mut waiting = dohc_engine_sync::waiting_versions(store, &workspace_id, &ids)?;
            let reviews = store.read_with(|conn| {
                conflicts
                    .iter_mut()
                    .map(|conflict| {
                        let own_text = own_text_moment_in(conn, conflict)?;
                        Ok((review_conflict_in(conn, conflict)?, own_text))
                    })
                    .collect::<Result<Vec<_>, dohc_engine_sync::SyncError>>()
            })?;
            Ok(conflicts
                .into_iter()
                .zip(reviews)
                .map(
                    |(conflict, (review_id, own_text_moment_id))| ListedTextConflict {
                        waiting_version: waiting.remove(&conflict.conflict_id),
                        conflict,
                        review_id,
                        own_text_moment_id,
                    },
                )
                .collect())
        })
        .await
    }

    pub async fn conflict_open(
        &self,
        conflict: Box<TextConflict>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<bool, RuntimeError> {
        self.run(move |store, _| conflict_open_on_store(store, &conflict, faults.as_ref(), &token))
            .await
    }

    pub async fn conflict_resolve(
        &self,
        input: ResolveTextConflict,
        leases: LeaseRegistry,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<ResolveTextConflictResult, RuntimeError> {
        self.run(move |store, cache| {
            let outcome = conflict_resolve_on_store(
                store,
                &input,
                None,
                None,
                &leases,
                faults.as_ref(),
                &token,
            );
            cache.clear();
            outcome
        })
        .await
    }

    /// Resolve and index a text conflict with the workspace root owned by the
    /// calling session, then place the result in that root. The flag is false
    /// when a file the resolution queued could not be placed. `review_id` names
    /// what the answer was given to.
    #[expect(clippy::too_many_arguments)]
    pub async fn conflict_resolve_indexed(
        &self,
        input: ResolveTextConflict,
        review_id: Option<String>,
        leases: LeaseRegistry,
        root_dir: PathBuf,
        self_writes: Arc<dyn SelfWriteRecorder>,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<(ResolveTextConflictResult, bool), RuntimeError> {
        self.run(move |store, cache| {
            let waiting: HashSet<String> = store
                .list_pending_materialization_jobs()?
                .into_iter()
                .map(|job| job.job_id)
                .collect();
            let outcome = conflict_resolve_on_store(
                store,
                &input,
                review_id.as_deref(),
                Some(&root_dir),
                &leases,
                faults.as_ref(),
                &token,
            );
            cache.clear();
            let result = outcome?;
            let placed = place_resolution(
                store,
                &root_dir,
                &input.workspace_id,
                waiting,
                self_writes.as_ref(),
                input.now_ms,
                faults.as_ref(),
            );
            Ok((result, placed))
        })
        .await
    }

    pub async fn conflict_apply_replicated(
        &self,
        envelope: ReplicationEnvelope,
        faults: Arc<dyn FaultInjector>,
        leases: LeaseRegistry,
        token: CancellationToken,
    ) -> Result<ApplyOutcome<ConflictApplyResult>, RuntimeError> {
        self.run(move |store, cache| {
            let outcome = if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                match apply_conflict_envelope(store, &envelope, faults.as_ref(), &leases) {
                    Ok(
                        outcome @ ApplyOutcome {
                            primary: ApplyDisposition::Refused(_),
                            ..
                        },
                    ) => retain_refusal_for_direct_retry(store, &envelope, faults.as_ref())
                        .map(|()| outcome)
                        .map_err(RuntimeError::from),
                    Ok(
                        mut outcome @ ApplyOutcome {
                            primary: ApplyDisposition::Skipped,
                            ..
                        },
                    ) => read_replayed_refusal(store, &envelope)
                        .map(|refusal| {
                            outcome.primary = refusal
                                .map_or(ApplyDisposition::Skipped, ApplyDisposition::Refused);
                            outcome
                        })
                        .map_err(RuntimeError::from),
                    outcome => outcome.map_err(RuntimeError::from),
                }
            };
            // A replicated conflict envelope can replace or archive a
            // lineage (probe-covered; reset hooks stay unconditional).
            cache.clear();
            outcome
        })
        .await
    }
}

/// Local file mutations can rewrite or retire a Y.Doc lineage inside their
/// transaction. Clear before entry so a committed crash cannot preserve an
/// entry across a probe-invisible reset. A rollback only loses cache warmth.
pub(super) fn with_local_file_mutation_cache_reset<T>(
    doc_cache: &mut WriterDocCache,
    mutation: impl FnOnce() -> T,
) -> T {
    doc_cache.clear();
    mutation()
}

/// Evict the exact committed document key from `doc_cache`, or clear the whole
/// cache if key construction fails or the mutation returns an error (including
/// a committed crash). Safe because local file mutations never read `doc_cache`
/// inside their transaction and `worker_main` has no `catch_unwind`.
pub(super) fn with_local_file_mutation_cache_evict<T, E>(
    doc_cache: &mut WriterDocCache,
    mutation: impl FnOnce() -> Result<T, E>,
    key_of: impl FnOnce(&T) -> Option<Result<DocKey, dohc_engine_collab::CollabError>>,
) -> Result<T, E> {
    let outcome = mutation();
    match &outcome {
        Ok(value) => match key_of(value) {
            Some(Ok(key)) => doc_cache.remove(&key),
            Some(Err(_)) | None => doc_cache.clear(),
        },
        Err(_) => doc_cache.clear(),
    }
    outcome
}

/// Selective batch counterpart of [`with_local_file_mutation_cache_evict`]:
/// removes each item's effective `DocKey` when the whole batch and every item
/// succeeded, and clears the cache on any outer error, per-item error (partial
/// savepoint commit), or invalid key.
pub(super) fn with_local_file_batch_cache_evict<T, E>(
    doc_cache: &mut WriterDocCache,
    mutation: impl FnOnce() -> Result<Vec<Result<T, E>>, E>,
    key_of: impl Fn(&T) -> Result<DocKey, dohc_engine_collab::CollabError>,
) -> Result<Vec<Result<T, E>>, E> {
    let outcome = mutation();
    match &outcome {
        Ok(items) => {
            let mut keys = Vec::with_capacity(items.len());
            let mut complete = true;
            for item in items {
                match item {
                    Ok(value) => match key_of(value) {
                        Ok(key) => keys.push(key),
                        Err(_) => {
                            complete = false;
                            break;
                        }
                    },
                    Err(_) => {
                        complete = false;
                        break;
                    }
                }
            }
            if complete {
                for key in &keys {
                    doc_cache.remove(key);
                }
            } else {
                doc_cache.clear();
            }
        }
        Err(_) => doc_cache.clear(),
    }
    outcome
}

pub(super) fn versioned_text_write_on_store(
    store: &mut EngineStore,
    input: &WriteText,
    root_dir: Option<&std::path::Path>,
    restore_before_moment_id: Option<&str>,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<WriteResult, RuntimeError> {
    versioned_text_write_with_publication_on_store(
        store,
        input,
        root_dir,
        restore_before_moment_id,
        None,
        None,
        faults,
        token,
    )
}

type TextCommitHook<'a> = &'a dyn Fn(&rusqlite::Transaction<'_>) -> Result<(), RuntimeError>;

#[allow(clippy::too_many_arguments)]
pub(super) fn versioned_text_write_with_publication_on_store(
    store: &mut EngineStore,
    input: &WriteText,
    root_dir: Option<&std::path::Path>,
    restore_before_moment_id: Option<&str>,
    conditions: Option<&WriteConditions>,
    commit_hook: Option<TextCommitHook<'_>>,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<WriteResult, RuntimeError> {
    super::store_root::check_root()?;
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    ensure_mutation_version_on_store(
        store,
        &input.workspace_id,
        &input.version_id,
        input.now_ms,
        faults,
    )?;
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    dohc_engine_domain::validate_write_input(input).map_err(RuntimeError::from)?;
    // The write's author names who changed the record's fields: an agent, an
    // automation at its chain depth, or a person.
    let (actor, attribution) =
        dohc_engine_domain::moment_author_attribution(input.author_json.as_deref());
    let outcome = store.write_with(faults, |tx| {
        let fingerprint = conditions.map(WriteConditions::fingerprint);
        let replayed: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM engine_requests WHERE request_id=?1)",
                [&input.request_id],
                |row| row.get(0),
            )
            .map_err(StorageError::corrupt_public)?;
        if !replayed && restore_before_moment_id.is_some() {
            refuse_owned_restore(tx, &input.workspace_id, &input.version_id, &input.path)?;
        }
        if !replayed && let Some(guard) = conditions.and_then(|c| c.path_clear_since.as_ref()) {
            check_path_clear_since_in_tx(
                tx,
                &input.workspace_id,
                &input.version_id,
                &input.path,
                conditions.is_some_and(|c| c.create_only),
                guard,
                input.metadata_correlation_id.as_deref(),
            )?;
        }
        if !replayed
            && input.metadata_origin == "restore"
            && let Some(expected) = conditions.and_then(|c| c.expected_sha256.as_deref())
        {
            check_restore_content_in_tx(
                tx,
                &input.workspace_id,
                &input.version_id,
                &input.path,
                expected,
            )?;
        }
        let set_aside = !replayed
            && conditions.is_some()
            && restore_before_moment_id.is_none()
            && input.metadata_origin != "restore"
            && replaced_version_set_aside(tx, &input.workspace_id, &input.version_id, &input.path)?;
        let mut result = match (restore_before_moment_id, fingerprint.as_deref()) {
            (Some(source), conditions) => dohc_engine_domain::write_published_history_text_in_tx(
                tx, input, source, conditions,
            ),
            (None, Some(conditions)) => {
                dohc_engine_domain::write_published_text_in_tx(tx, input, conditions)
            }
            (None, None) => write_text_in_tx(tx, input),
        }
        .map_err(RuntimeError::from)?;
        if !result.deduped && conditions.is_some() {
            ensure_publication_version(tx, &input.workspace_id, &input.version_id)?;
        }
        if !result.deduped
            && conditions.is_some()
            && restore_before_moment_id.is_some()
            && !result.moment.before_present
        {
            restore_scene_assets_deleted_with_in_tx(tx, input, &result.moment)?;
        }
        if !result.deduped
            && let (Some(conditions), Some(root)) = (conditions, root_dir)
        {
            conditions.check(root, &result.snapshot.path, result.moment.before_present)?;
            let preimage = if result.moment.before_present {
                Preimage::Present(
                    result
                        .moment
                        .before_binary_sha256
                        .clone()
                        .or_else(|| result.moment.before_blob_sha256.clone())
                        .unwrap_or_default(),
                )
            } else {
                Preimage::Absent
            };
            dohc_engine_domain::enqueue_write(tx, &result, preimage, "authored")?;
            if restore_before_moment_id.is_none() && input.metadata_origin != "restore" {
                let job_id = format!("authored-mat_{}", result.moment.moment_id);
                let named = conditions.expected_sha256.as_deref();
                refuse_history_behind_disk(tx, root, &job_id, named, set_aside)?;
            }
        }
        if !result.deduped
            && let Some(facts) = dohc_engine_sync::reconcile_local_head_in_tx(
                tx,
                &input.workspace_id,
                &input.version_id,
                &result.snapshot.object_id,
                dohc_engine_sync::ResultingHead::Text {
                    path: &result.snapshot.path,
                    text: &result.snapshot.text,
                },
                actor.as_deref(),
                attribution.as_ref(),
                Some(result.moment.moment_id.as_str()),
                input.now_ms,
            )?
            .facts
        {
            result.automation_claims = dohc_engine_domain::claim_automation_triggers_in_tx(
                tx,
                &input.workspace_id,
                &facts,
                input.now_ms,
            )?;
        }
        // A record dohc creates is in its Collection when the write answers.
        // Everything else a new file can mean is the next reconcile's, and so
        // is all of it while a pull is between pages.
        if !result.deduped
            && conditions.is_some()
            && restore_before_moment_id.is_none()
            && input.metadata_origin != "restore"
            && !result.moment.before_present
            && !dohc_engine_sync::ordinary_pull_unfinished_in(tx, &input.workspace_id)?
            && let Some(added) =
                dohc_engine_domain::collections::add_created_record_in_tx(tx, &result.snapshot)?
        {
            result.added_record = true;
            result
                .automation_claims
                .extend(dohc_engine_domain::claim_record_lifecycle_in_tx(
                    tx,
                    &input.workspace_id,
                    &input.version_id,
                    &[added],
                    input.now_ms,
                )?);
        }
        if !result.deduped
            && let Some(root_dir) = root_dir
        {
            upsert_file_search_index(
                tx,
                root_dir,
                &input.workspace_id,
                &input.version_id,
                &result.snapshot.object_id,
                &result.snapshot.path,
                &result.snapshot.text,
            )
            .map_err(RuntimeError::from)?;
        }
        journal_moment_outbound_in_tx(
            tx,
            &input.workspace_id,
            &result.moment.moment_id,
            result.deduped,
        )
        .map_err(RuntimeError::from)?;
        if let Some(commit_hook) = commit_hook {
            commit_hook(tx)?;
        }
        Ok::<_, RuntimeError>(result)
    })?;
    match outcome {
        TxnOutcome::Committed(result) => Ok(result),
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

fn versioned_binary_write_on_store(
    store: &mut EngineStore,
    input: &WriteBinary,
    root_dir: &std::path::Path,
    self_writes: &dyn SelfWriteRecorder,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<BinaryWriteExecutionResult, RuntimeError> {
    versioned_binary_write_conditioned_on_store(
        store,
        input,
        root_dir,
        None,
        None,
        self_writes,
        faults,
        token,
    )
}

#[allow(clippy::too_many_arguments)]
fn versioned_binary_write_conditioned_on_store(
    store: &mut EngineStore,
    input: &WriteBinary,
    root_dir: &std::path::Path,
    conditions: Option<&WriteConditions>,
    restore_before_moment_id: Option<&str>,
    self_writes: &dyn SelfWriteRecorder,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<BinaryWriteExecutionResult, RuntimeError> {
    super::store_root::check_root()?;
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    ensure_mutation_version_on_store(
        store,
        &input.workspace_id,
        &input.version_id,
        input.now_ms,
        faults,
    )?;
    let outcome = store.write_with(faults, |tx| {
        let fingerprint = conditions.map(WriteConditions::fingerprint);
        let replayed: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM engine_requests WHERE request_id = ?1)",
                [&input.request_id],
                |row| row.get(0),
            )
            .map_err(StorageError::corrupt_public)?;
        if !replayed && input.metadata_origin == "restore" {
            refuse_owned_restore(tx, &input.workspace_id, &input.version_id, &input.path)?;
        }
        if !replayed && let Some(guard) = conditions.and_then(|c| c.path_clear_since.as_ref()) {
            check_path_clear_since_in_tx(
                tx,
                &input.workspace_id,
                &input.version_id,
                &input.path,
                conditions.is_some_and(|c| c.create_only),
                guard,
                input.metadata_correlation_id.as_deref(),
            )?;
        }
        if !replayed
            && input.metadata_origin == "restore"
            && let Some(expected) = conditions.and_then(|c| c.expected_sha256.as_deref())
        {
            check_restore_content_in_tx(
                tx,
                &input.workspace_id,
                &input.version_id,
                &input.path,
                expected,
            )?;
        }
        // Bytes equal to the head of a file deleted outside dohc put it back,
        // so they are a write of their own rather than a repeat.
        use dohc_engine_files::materialize::{
            ProjectionTargetStamp::Absent as StampAbsent, projection_target_stamp,
        };
        let puts_back = conditions.is_some()
            && restore_before_moment_id.is_none()
            && input.metadata_origin != "restore"
            && ensure_publication_version(tx, &input.workspace_id, &input.version_id).is_ok()
            && dohc_engine_domain::validate_plaintext_storable_path(&input.path)
                .is_ok_and(|path| projection_target_stamp(root_dir, &path) == StampAbsent);
        let set_aside = !replayed
            && conditions.is_some()
            && restore_before_moment_id.is_none()
            && input.metadata_origin != "restore"
            && replaced_version_set_aside(tx, &input.workspace_id, &input.version_id, &input.path)?;
        let result = dohc_engine_domain::write_published_binary_in_tx(
            tx,
            input,
            fingerprint.as_deref(),
            restore_before_moment_id,
            !puts_back,
        )
        .map_err(RuntimeError::from)?;
        if !replayed
            && conditions.is_some_and(|conditions| {
                conditions.create_only || conditions.expected_sha256.is_some()
            })
        {
            ensure_publication_version(tx, &input.workspace_id, &input.version_id)?;
        }
        if !replayed && let Some(conditions) = conditions {
            conditions.check(
                root_dir,
                &result.path,
                result.deduped || result.moment.before_present,
            )?;
            if !result.deduped
                && restore_before_moment_id.is_none()
                && input.metadata_origin != "restore"
            {
                let job_id = binary_write_job_id(&result.moment.moment_id);
                let named = conditions.expected_sha256.as_deref();
                refuse_history_behind_disk(tx, root_dir, &job_id, named, set_aside)?;
            }
        }
        if !result.deduped {
            dohc_engine_sync::reconcile_local_resulting_head_in_tx(
                tx,
                &input.workspace_id,
                &input.version_id,
                &result.object_id,
                dohc_engine_sync::ResultingHead::BinaryOrAbsent,
                None,
                None,
                input.now_ms,
            )?;
            delete_file_search_index(
                tx,
                &input.workspace_id,
                &input.version_id,
                &result.object_id,
            )
            .map_err(RuntimeError::from)?;
        }
        journal_moment_outbound_in_tx(
            tx,
            &input.workspace_id,
            &result.moment.moment_id,
            result.deduped,
        )
        .map_err(RuntimeError::from)?;
        Ok::<_, RuntimeError>(result)
    })?;
    let result = match outcome {
        TxnOutcome::Committed(result) => result,
        TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
    };
    let (materialized, materialize_outcome) = publish_write_job(
        store,
        root_dir,
        &input.workspace_id,
        &input.version_id,
        input.request_id.as_deref(),
        &binary_write_job_id(&result.moment.moment_id),
        self_writes,
        input.now_ms,
        faults,
    )?;
    Ok(BinaryWriteExecutionResult {
        write: result,
        materialized,
        materialize_outcome,
    })
}

/// Before a publish that names the file's bytes, capture takes in that version
/// when History holds other bytes at the path, so the publish lands over the
/// file instead of beside it. Only the version on disk of a file History tracks
/// at the path the publish stores qualifies, and only when that drops nothing:
/// no job at the path is queued, none is in conflict except a publication that
/// never landed, and no capture hold covers it. Capture's refusals leave the
/// publish to decide.
#[allow(clippy::too_many_arguments)]
fn take_in_named_disk(
    store: &mut EngineStore,
    root: &std::path::Path,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    expected_sha256: Option<&str>,
    now_ms: i64,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<(), RuntimeError> {
    use dohc_engine_files::materialize::{
        PublicationTarget, placement_is_held_in, read_publication_target,
    };
    let Some(expected) = expected_sha256 else {
        return Ok(());
    };
    let Ok(path) = dohc_engine_domain::validate_plaintext_storable_path(path) else {
        return Ok(());
    };
    let path = path.as_str();
    if placement_is_held_in(store, workspace_id, path)? {
        return Ok(());
    }
    let Ok(PublicationTarget::Bytes(bytes)) = read_publication_target(root, path) else {
        return Ok(());
    };
    let ahead: bool = store.read_with(|conn| {
        conn.query_row(
            "SELECT ?2 IS COALESCE((SELECT version_id FROM active_versions WHERE workspace_id=?1),
                 (SELECT main_version_id FROM versioned_workspaces WHERE workspace_id=?1))
               AND EXISTS(SELECT 1 FROM path_aliases a
                 JOIN snapshots s USING (workspace_id, version_id, object_id)
                 WHERE a.workspace_id=?1 AND a.version_id=?2 AND a.path=?3
                   AND CASE COALESCE(s.content_kind,'text') WHEN 'binary' THEN s.binary_sha256
                       ELSE s.blob_sha256 END IS NOT ?4)
               AND NOT EXISTS(SELECT 1 FROM materialization_jobs WHERE workspace_id IN (?1,'')
                 AND target_path=?3 AND (status='pending' OR (status='conflict'
                   AND job_id NOT GLOB 'authored-mat_*' AND job_id NOT GLOB 'binary-mat_*')))",
            params![workspace_id, version_id, path, expected],
            |row| row.get(0),
        )
        .map_err(StorageError::corrupt_public)
    })?;
    if !ahead || hex_sha256(&bytes) != expected {
        return Ok(());
    }
    let media = dohc_engine_files::media::media_type_for_path(path);
    let text = dohc_engine_files::media::is_text_media_type(media, path)
        .then(|| String::from_utf8(bytes.clone()).ok())
        .flatten()
        .filter(|text| text.len() <= dohc_engine_domain::MAX_TEXT_BYTES);
    let input = dohc_engine_domain::CaptureIngestBinary {
        workspace_id: workspace_id.into(),
        version_id: version_id.into(),
        path: path.into(),
        bytes,
        metadata_origin: dohc_engine_domain::store::CAPTURE_ORIGIN.into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms,
        request_id: None,
        claim_foreign_head: true,
        track_large: false,
    };
    match super::capture::take_in_for_publish(store, root, input, text, faults, token) {
        Err(error @ (RuntimeError::Cancelled | RuntimeError::OperationCrashed)) => Err(error),
        _ => Ok(()),
    }
}

/// A publication goes on disk only over the bytes its job expects there. When
/// the file holds other bytes and no job at the path is queued ahead, the job
/// would only leave a conflict copy beside the file, so refuse the write
/// before anything commits, saying why History has not taken the file in.
/// A file deleted outside dohc whose last version History holds is the
/// exception: the job then expects no file, and the write puts it back.
fn refuse_history_behind_disk(
    tx: &rusqlite::Transaction<'_>,
    root: &std::path::Path,
    job_id: &str,
    named_sha256: Option<&str>,
    set_aside: bool,
) -> Result<(), RuntimeError> {
    use dohc_engine_files::materialize::{PublicationTarget, read_publication_target};
    // Without a job the version is not on disk.
    let Some(job) = dohc_engine_storage::materialize::load_job(tx, job_id)? else {
        return Ok(());
    };
    let target = read_publication_target(root, &job.target_path)?;
    let disk = match &target {
        PublicationTarget::Bytes(bytes) => Some(hex_sha256(bytes)),
        PublicationTarget::Absent | PublicationTarget::Untracked => None,
    };
    let expected = match &job.preimage {
        Preimage::Present(sha) => Some(sha.as_str()),
        Preimage::Absent => None,
    };
    if disk.as_deref() == expected || disk.as_deref() == Some(job.content_sha256.as_str()) {
        return Ok(());
    }
    // A write parked behind a hold puts History ahead of the file until it lands.
    // A version switch's write never lands once this one replaces its text.
    let queued: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM materialization_jobs WHERE workspace_id IN (?1,'')
               AND target_path=?2 AND status='pending' AND job_id<>?3
               AND job_id NOT GLOB 'version-switch-mat_*')",
            params![job.workspace_id, job.target_path, job_id],
            |row| row.get(0),
        )
        .map_err(StorageError::corrupt_public)?;
    if queued {
        return Ok(());
    }
    // The file was deleted and capture has not recorded that yet. History
    // holds its last version, so nothing on disk can be lost: the write lands
    // as the next version of the same file. Its placement creates the file
    // only where nothing is, so bytes that appear meanwhile stay. A hold or a
    // version a sync set aside means History never took in the last bytes. A
    // missing folder comes back too, but not one a file stands in for.
    if matches!(target, PublicationTarget::Absent)
        && matches!(
            dohc_engine_files::materialize::projection_target_stamp(root, &job.target_path),
            dohc_engine_files::materialize::ProjectionTargetStamp::Absent
        )
        && !path_held(tx, &job)?
        && !set_aside
    {
        tx.prepare_cached(
            "UPDATE materialization_jobs SET preimage_present=0, preimage_sha256=NULL
             WHERE job_id=?1",
        )
        .and_then(|mut statement| statement.execute([job_id]))
        .map_err(StorageError::persist_public)?;
        return Ok(());
    }
    let reason = disk_not_taken_in(tx, &job, &target, expected.is_some(), set_aside)?;
    // A write that already named the file's bytes is never told to name them.
    let reason = match reason {
        DiskNotTakenIn::NameTheHash
            if named_sha256.is_some() && named_sha256 == disk.as_deref() =>
        {
            DiskNotTakenIn::Refused
        }
        reason => reason,
    };
    Err(DomainError::HistoryBehindDisk {
        current_sha256: disk,
        reason,
    }
    .into())
}

/// Why capture has not taken in the file at a refused job's path, checked in
/// the order `take_in_named_disk` gives up. A missing file comes first: once
/// capture records the deletion, a hold no longer stops a write. Capture
/// cannot record it over a version a sync set aside beside the file, which
/// never reached disk, so writing again there does not help.
fn disk_not_taken_in(
    tx: &rusqlite::Transaction<'_>,
    job: &dohc_engine_storage::MaterializationJob,
    target: &dohc_engine_files::materialize::PublicationTarget,
    tracked: bool,
    set_aside: bool,
) -> Result<DiskNotTakenIn, RuntimeError> {
    use dohc_engine_files::materialize::PublicationTarget;
    let too_big = |len: usize| {
        len as u64
            > dohc_engine_files::MAX_CAPTURE_TEXT_BYTES
                .max(dohc_engine_files::MAX_CAPTURE_BINARY_BYTES)
    };
    match target {
        PublicationTarget::Absent if set_aside => {
            return Ok(DiskNotTakenIn::Conflict);
        }
        PublicationTarget::Absent => return Ok(DiskNotTakenIn::Missing),
        _ if path_held(tx, job)? => return Ok(DiskNotTakenIn::Held),
        PublicationTarget::Untracked => return Ok(DiskNotTakenIn::TooBig),
        PublicationTarget::Bytes(bytes)
            if too_big(bytes.len())
                && !dohc_engine_domain::captures_large_file(
                    tx,
                    &job.workspace_id,
                    &dohc_engine_domain::store::get_active_version_in(tx, &job.workspace_id)?
                        .version_id,
                    &job.target_path,
                )? =>
        {
            return Ok(DiskNotTakenIn::TooBig);
        }
        PublicationTarget::Bytes(_) => {}
    }
    Ok(match (sync_conflict_at(tx, job)?, tracked) {
        (true, _) => DiskNotTakenIn::Conflict,
        (false, false) => DiskNotTakenIn::Untracked,
        (false, true) => DiskNotTakenIn::NameTheHash,
    })
}

/// Whether capture holds bytes it could not take in at the job's path.
fn path_held(
    tx: &rusqlite::Transaction<'_>,
    job: &dohc_engine_storage::MaterializationJob,
) -> Result<bool, RuntimeError> {
    let held_paths: Vec<String> = tx
        .prepare_cached("SELECT path FROM capture_file_holds WHERE workspace_id=?1")
        .and_then(|mut statement| {
            statement
                .query_map([&job.workspace_id], |row| row.get(0))?
                .collect()
        })
        .map_err(StorageError::corrupt_public)?;
    Ok(held_paths
        .iter()
        .any(|held| dohc_engine_files::materialize::path_is_held(held, &job.target_path)))
}

/// Whether a synced version found other bytes at the job's path and went
/// beside the file.
fn sync_conflict_at(
    tx: &rusqlite::Transaction<'_>,
    job: &dohc_engine_storage::MaterializationJob,
) -> Result<bool, RuntimeError> {
    tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM materialization_jobs WHERE workspace_id IN (?1,'')
           AND target_path=?2 AND status='conflict'
           AND job_id NOT GLOB 'authored-mat_*' AND job_id NOT GLOB 'binary-mat_*')",
        params![job.workspace_id, job.target_path],
        |row| row.get(0),
    )
    .map_err(|error| StorageError::corrupt_public(error).into())
}

/// Whether the version a write at `path` replaces is one a sync set aside
/// beside the file: a sync's write there ended in conflict, and capture does
/// not count the head as on disk, so a deletion it sees records nothing. Read
/// before the write replaces the head.
fn replaced_version_set_aside(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<bool, RuntimeError> {
    let Ok(path) = dohc_engine_domain::validate_plaintext_storable_path(path) else {
        return Ok(false);
    };
    let conflicted: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM materialization_jobs WHERE workspace_id IN (?1,'')
               AND target_path=?2 AND status='conflict'
               AND job_id NOT GLOB 'authored-mat_*' AND job_id NOT GLOB 'binary-mat_*')",
            params![workspace_id, path],
            |row| row.get(0),
        )
        .map_err(StorageError::corrupt_public)?;
    Ok(conflicted && !dohc_engine_domain::head_on_disk_at(tx, workspace_id, version_id, &path)?)
}

pub(super) fn ensure_publication_version(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<(), RuntimeError> {
    let active: Option<String> = conn
        .query_row(
            "SELECT version_id FROM active_versions WHERE workspace_id = ?1",
            [workspace_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(StorageError::corrupt_public)?;
    if version_id != active.as_deref().unwrap_or("main") {
        return Err(DomainError::InvalidVersion.into());
    }
    Ok(())
}

/// The request must have recorded this moment as its result. Without a
/// recorded outcome, only the moment's own publication job counts, once
/// complete: supersession records its outcome before the job reads complete.
fn publication_applied_on_store(
    store: &EngineStore,
    workspace_id: &str,
    request_id: &str,
    moment_id: &str,
) -> Result<bool, RuntimeError> {
    let recorded: Option<(Option<String>, bool)> = store.read_with(|conn| {
        conn.query_row(
            &format!(
                "SELECT r.publication_outcome, j.job_id IS NOT NULL FROM engine_requests r \
                 JOIN moments m ON m.moment_order = r.result_seq \
                 LEFT JOIN materialization_jobs j ON j.job_id = {job} \
                   AND j.workspace_id = m.workspace_id \
                   AND j.target_generation = m.moment_order AND j.status = 'complete' \
                 WHERE r.request_id = ?1 AND r.kind = 'versioned' \
                   AND m.workspace_id = ?2 AND m.moment_id = ?3",
                job = dohc_engine_storage::materialize::MOMENT_PUBLICATION_JOB_SQL,
            ),
            params![request_id, workspace_id, moment_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(StorageError::corrupt_public)
    })?;
    Ok(match recorded {
        None => false,
        Some((Some(outcome), _)) => outcome == "applied",
        Some((None, complete)) => complete,
    })
}

#[allow(clippy::too_many_arguments)]
fn publish_write_job(
    store: &EngineStore,
    root: &std::path::Path,
    workspace_id: &str,
    version_id: &str,
    request_id: Option<&str>,
    job_id: &str,
    self_writes: &dyn SelfWriteRecorder,
    now_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<(bool, PostCommitMaterializeOutcome), RuntimeError> {
    use PostCommitMaterializeOutcome as Outcome;
    let recorded: Option<String> = store.read_with(|conn| {
        conn.query_row(
            "SELECT publication_outcome FROM engine_requests WHERE request_id = ?1",
            [request_id],
            |row| row.get(0),
        )
        .optional()
        .map(Option::flatten)
        .map_err(StorageError::corrupt_public)
    })?;
    if let Some(recorded) = recorded {
        let outcome = match recorded.as_str() {
            "applied" => Outcome::Applied,
            "skipped" => Outcome::Skipped,
            "conflict" => Outcome::Conflict,
            "superseded" => Outcome::Superseded,
            _ => {
                return Err(DomainError::StateCorrupt {
                    reason: "invalid recorded publication outcome",
                }
                .into());
            }
        };
        return Ok((outcome == Outcome::Applied, outcome));
    }
    let (result, settled) = match store.load_materialization_job(job_id)? {
        None => ((false, Outcome::Skipped), true),
        Some(job) => match job.status {
            JobStatus::Complete => ((true, Outcome::Applied), true),
            JobStatus::Conflict => ((false, Outcome::Conflict), true),
            JobStatus::Cancelled => ((false, Outcome::Superseded), true),
            JobStatus::Pending => {
                store
                    .read_with(|conn| ensure_publication_version(conn, workspace_id, version_id))?;
                let result = materialize_pending_job(
                    store,
                    root,
                    workspace_id,
                    &job,
                    self_writes,
                    now_ms,
                    faults,
                    None,
                );
                let settled = !matches!(
                    result.1,
                    Outcome::Error | Outcome::Skipped | Outcome::Parked
                );
                (result, settled)
            }
        },
    };
    if settled {
        let name = match result.1 {
            Outcome::Applied => "applied",
            Outcome::Skipped => "skipped",
            Outcome::Conflict => "conflict",
            Outcome::Superseded => "superseded",
            Outcome::Error => unreachable!("transient errors are not settled"),
            Outcome::Parked => unreachable!("held publications remain pending"),
        };
        store.read_with(|conn| {
            conn.execute(
                "UPDATE engine_requests SET publication_outcome = ?2 WHERE request_id = ?1",
                params![request_id, name],
            )
            .map_err(StorageError::persist_public)
        })?;
    }
    Ok(result)
}

fn versioned_text_rename_on_store(
    store: &mut EngineStore,
    input: &RenameTextFile,
    root_dir: &std::path::Path,
    self_writes: &dyn SelfWriteRecorder,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<RenameResult, RuntimeError> {
    super::store_root::check_root()?;
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    let result = VersionedTextStore::new(store)
        .rename_text_file_with(input, faults, |tx, result| {
            if !result.deduped {
                let resulting = if result.moment.after_content_kind == "text" {
                    dohc_engine_sync::ResultingHead::Text {
                        path: &result.after.path,
                        text: &result.after.text,
                    }
                } else {
                    dohc_engine_sync::ResultingHead::BinaryOrAbsent
                };
                dohc_engine_sync::reconcile_local_resulting_head_in_tx(
                    tx,
                    &input.workspace_id,
                    &input.version_id,
                    &result.object.object_id,
                    resulting,
                    None,
                    None,
                    input.now_ms,
                )
                .map_err(map_fold_error)?;
            }
            delete_file_search_index(
                tx,
                &input.workspace_id,
                &input.version_id,
                &result.object.object_id,
            )
            .map_err(search_domain)?;
            if result.moment.after_content_kind == "text" {
                upsert_file_search_index(
                    tx,
                    root_dir,
                    &input.workspace_id,
                    &input.version_id,
                    &result.object.object_id,
                    &result.after.path,
                    &result.after.text,
                )
                .map_err(search_domain)?;
            }
            enqueue_binary_rename(tx, result)?;
            if !result.deduped && result.moment.after_content_kind == "text" {
                record_moved_text_on_disk(tx, root_dir, input, &result.after.path)?;
            }
            journal_moment_outbound_in_tx(
                tx,
                &input.workspace_id,
                &result.moment.moment_id,
                result.deduped,
            )?;
            Ok(())
        })
        .map_err(RuntimeError::from)?;
    if result.moment.after_content_kind == "binary" {
        let write_ready = materialize_expected_job(
            store,
            root_dir,
            &input.workspace_id,
            &binary_rename_write_job_id(&result.moment.moment_id),
            self_writes,
            result.moment.recorded_at_ms,
            faults,
            None,
        );
        if write_ready {
            materialize_expected_job(
                store,
                root_dir,
                &input.workspace_id,
                &binary_rename_delete_job_id(&result.moment.moment_id),
                self_writes,
                result.moment.recorded_at_ms,
                faults,
                None,
            );
        }
    }
    Ok(result)
}

/// A text rename moves no bytes itself: the caller moved the file first, or
/// will. When the disk already stores the file at `path`, holding the head,
/// record that so capture tracks it from the next start.
fn record_moved_text_on_disk(
    tx: &rusqlite::Transaction<'_>,
    root_dir: &std::path::Path,
    input: &RenameTextFile,
    path: &str,
) -> Result<(), DomainError> {
    if !dohc_engine_files::folder_names::stored_at(root_dir, path) {
        return Ok(());
    }
    let Ok(Some(sha)) = dohc_engine_files::materialize::write_precondition_sha256(root_dir, path)
    else {
        return Ok(());
    };
    let (workspace, version) = (&input.workspace_id, &input.version_id);
    dohc_engine_domain::record_head_observed_in_tx(tx, workspace, version, path, &sha, input.now_ms)
        .map(|_| ())
}

#[allow(clippy::too_many_arguments)]
fn versioned_text_delete_on_store(
    store: &mut EngineStore,
    input: &DeleteTextFile,
    expected_object_id: Option<&str>,
    expected_sha256: Option<&str>,
    path_clear_since: Option<&PathClearSince>,
    confirm_absent: bool,
    root_dir: &std::path::Path,
    self_writes: &dyn SelfWriteRecorder,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<DeleteResult, RuntimeError> {
    super::store_root::check_root()?;
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    if let Some(expected) = expected_sha256 {
        return checked_delete_on_store(
            store,
            input,
            expected_object_id,
            expected,
            path_clear_since,
            root_dir,
            self_writes,
            faults,
        );
    }
    if confirm_absent {
        super::capture::confirm_absent_on_disk(
            store,
            root_dir,
            &input.workspace_id,
            &input.path,
            input.now_ms,
        )?;
    }
    let outcome = store.write_with(faults, |tx| {
        let unresolved: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM share_direct_write_plan p,json_each(p.objects_json) o \
             JOIN snapshots s ON s.workspace_id=p.workspace_id AND s.object_id=json_extract(o.value,'$[0]') \
             WHERE p.workspace_id=?1 AND p.result_json IS NULL AND s.version_id=?2 AND s.path=?3)",
            rusqlite::params![input.workspace_id, input.version_id, input.path], |row| row.get(0),
        ).map_err(StorageError::corrupt_public)?;
        if unresolved {
            return Err(RuntimeError::from(dohc_engine_domain::DomainError::InvalidInput {
                reason: "record-delivery-unknown",
            }));
        }
        // Even a file already gone from disk keeps its head while this computer owns it live.
        refuse_owned_page(tx, &input.workspace_id, &input.version_id, &input.path)?;
        let result = dohc_engine_domain::delete_text_in_tx_checked(tx, input, expected_object_id, None)
            .map_err(RuntimeError::from)?;
        let asset_jobs = if !result.deduped {
            delete_file_search_index(
                tx,
                &input.workspace_id,
                &input.version_id,
                &result.object.object_id,
            )
            .map_err(RuntimeError::from)?;
            enqueue_binary_delete(tx, &result).map_err(RuntimeError::from)?;
            journal_moment_outbound_in_tx(tx, &input.workspace_id, &result.moment.moment_id, false)
                .map_err(RuntimeError::from)?;
            let asset_jobs = delete_owned_scene_assets_in_tx(tx, &result)?;
            dohc_engine_sync::retire_ydoc_lineage_in_tx(
                tx,
                &input.workspace_id,
                &input.version_id,
                &result.object.object_id,
            )
            .map_err(RuntimeError::from)?;
            asset_jobs
        } else {
            journal_moment_outbound_in_tx(tx, &input.workspace_id, &result.moment.moment_id, true)
                .map_err(RuntimeError::from)?;
            scene_asset_delete_jobs_in_tx(tx, &result)?
        };
        Ok::<_, RuntimeError>((result, asset_jobs))
    })?;
    match outcome {
        TxnOutcome::Committed((result, asset_jobs)) => {
            if result.moment.before_content_kind == "binary" {
                materialize_expected_job(
                    store,
                    root_dir,
                    &input.workspace_id,
                    &binary_delete_job_id(&result.moment.moment_id),
                    self_writes,
                    result.moment.recorded_at_ms,
                    faults,
                    None,
                );
            }
            materialize_scene_asset_deletes(
                store,
                root_dir,
                &input.workspace_id,
                &asset_jobs,
                self_writes,
                faults,
                None,
                None,
            )?;
            Ok(result)
        }
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

/// A delete of a page this computer owns live would leave its owner binding
/// behind and stall the workspace's publication.
fn refuse_owned_page(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<(), RuntimeError> {
    if dohc_engine_sync::live_page_owned(conn, workspace_id, version_id, path)? {
        return Err(DomainError::LivePageOwned.into());
    }
    Ok(())
}

/// Restoring a page this computer owns live would leave its owner binding
/// behind the restored content. A hosted page keeps its own refusal.
fn refuse_owned_restore(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    version_id: &str,
    path: &str,
) -> Result<(), RuntimeError> {
    match dohc_engine_sync::ensure_no_adopted_owner_under_path(conn, workspace_id, version_id, path)
    {
        Ok(()) => refuse_owned_page(conn, workspace_id, version_id, path),
        Err(dohc_engine_sync::SyncError::LiveDocumentBindingActive) => Ok(()),
        Err(error) => Err(error.into()),
    }
}

#[allow(clippy::too_many_arguments)]
fn checked_delete_on_store(
    store: &mut EngineStore,
    input: &DeleteTextFile,
    expected_object_id: Option<&str>,
    expected: &str,
    path_clear_since: Option<&PathClearSince>,
    root: &std::path::Path,
    self_writes: &dyn SelfWriteRecorder,
    faults: &dyn FaultInjector,
) -> Result<DeleteResult, RuntimeError> {
    let staged = store.write_with(faults, |tx| {
        let replayed: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM engine_requests WHERE request_id=?1)", [&input.request_id], |r| r.get(0)).map_err(StorageError::corrupt_public)?;
        if !replayed {
            ensure_publication_version(tx, &input.workspace_id, &input.version_id)?;
            refuse_owned_page(tx, &input.workspace_id, &input.version_id, &input.path)?;
            if let Some(guard) = path_clear_since {
                check_path_clear_since_in_tx(
                    tx,
                    &input.workspace_id,
                    &input.version_id,
                    &input.path,
                    false,
                    guard,
                    input.metadata_correlation_id.as_deref(),
                )?;
            }
            check_restore_content_in_tx(tx, &input.workspace_id, &input.version_id, &input.path, expected)?;
            WriteConditions {create_only: false, expected_sha256: Some(expected.to_owned()), path_clear_since: None}.check(root, &input.path, true)?;
            let unresolved: bool = tx.query_row("SELECT EXISTS(SELECT 1 FROM share_direct_write_plan p,json_each(p.objects_json) o JOIN snapshots s ON s.workspace_id=p.workspace_id AND s.object_id=json_extract(o.value,'$[0]') WHERE p.workspace_id=?1 AND p.result_json IS NULL AND s.version_id=?2 AND s.path=?3)",params![input.workspace_id,input.version_id,input.path],|r|r.get(0)).map_err(StorageError::corrupt_public)?;
            if unresolved { return Err(DomainError::InvalidInput {reason: "record-delivery-unknown"}.into()); }
        }
        let result = dohc_engine_domain::prepare_checked_delete_in_tx(tx, input, expected_object_id, expected)?;
        if !result.deduped {
            dohc_engine_storage::enqueue_delete_job(tx, &dohc_engine_storage::MaterializationJobSpec {
                job_id: format!("restore-delete-mat_{}", input.moment_id), workspace_id: input.workspace_id.clone(), target_path: input.path.clone(), content_sha256: expected.into(), preimage: Preimage::Present(expected.into()), target_generation: result.moment.moment_order, now_ms: input.now_ms,
            })?;
        }
        Ok::<_,RuntimeError>(result)
    })?;
    let result = match staged {
        TxnOutcome::Committed(result) => result,
        TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
    };
    let job_id = format!("restore-delete-mat_{}", input.moment_id);
    if store.load_materialization_job(&job_id)?.is_none() && result.deduped {
        return Ok(result);
    }
    publish_checked_delete_on_store(
        store,
        root,
        &input.workspace_id,
        &job_id,
        self_writes,
        input.now_ms,
        faults,
        false,
        result.deduped,
        None,
    )?;
    Ok(result)
}

/// The job prefix is the durable pending-publication state. Until completion,
/// the snapshot, lineage, search index and replication journal stay unchanged.
#[allow(clippy::too_many_arguments)]
pub(super) fn publish_checked_delete_on_store(
    store: &mut EngineStore,
    root: &std::path::Path,
    workspace_id: &str,
    job_id: &str,
    self_writes: &dyn SelfWriteRecorder,
    now_ms: i64,
    faults: &dyn FaultInjector,
    recovery: bool,
    request_retry: bool,
    holds: Option<&dohc_engine_files::PlacementHolds>,
) -> Result<(), RuntimeError> {
    use dohc_engine_files::{
        DurabilityPolicy, JobOutcome, MaterializeOptions, StdBackoff, StdReplacer,
    };
    let Some(mut job) = store.load_materialization_job(job_id)? else {
        return Ok(());
    };
    let moment_id =
        job_id
            .strip_prefix("restore-delete-mat_")
            .ok_or(DomainError::InvalidInput {
                reason: "not a checked delete job",
            })?;
    use super::checked_deletes::{ExportedDeleteRecovery, recover_exported_on_store};
    let exported_recovery = if recovery {
        match recover_exported_on_store(
            store,
            root,
            workspace_id,
            job_id,
            moment_id,
            now_ms,
            faults,
            holds,
        )? {
            ExportedDeleteRecovery::Settled => return Ok(()),
            ExportedDeleteRecovery::Publish => {
                if job.status == JobStatus::Conflict {
                    job.status = JobStatus::Pending;
                }
                true
            }
            ExportedDeleteRecovery::NotExported => false,
        }
    } else {
        false
    };
    if recovery && holds.is_some_and(|holds| holds.blocks(&job.target_path)) {
        return Err(RuntimeError::CaptureFileHeld {
            path: job.target_path.clone(),
        });
    }
    if (recovery || request_retry)
        && job.status == JobStatus::Pending
        && dohc_engine_files::workspace_recovery_unavailable(root)
    {
        return Err(dohc_engine_files::MaterializeError::RecoveryUnavailable.into());
    }
    if recovery
        && !exported_recovery
        && job.status == JobStatus::Pending
        && !matches!(
            dohc_engine_files::materialize::probe_projection_target(
                root,
                &job.target_path,
                dohc_engine_files::materialize::ProjectionTargetKind::Plaintext
            ),
            dohc_engine_files::materialize::ProjectionTargetState::Absent
        )
    {
        let discarded = store.write_with(faults, |tx| {
            let repair_job = enqueue_discarded_delete_projection_in_tx(
                tx,
                root,
                workspace_id,
                moment_id,
                now_ms,
            )?;
            settle_checked_delete_in_tx(tx, workspace_id, moment_id, false, true)?;
            Ok::<_, RuntimeError>(repair_job)
        })?;
        return match discarded {
            TxnOutcome::Committed(repair_job) => {
                if let Some(job_id) = repair_job {
                    materialize_expected_job(
                        store,
                        root,
                        workspace_id,
                        &job_id,
                        self_writes,
                        now_ms,
                        faults,
                        holds,
                    );
                }
                Ok(())
            }
            TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
        };
    }
    self_writes.record(workspace_id, &job.target_path, &job.content_sha256);
    // A disk receipt can outlive a failed finish commit. Retries must check
    // the current snapshot even when the file has already been removed.
    let check_snapshot = matches!(job.status, JobStatus::Pending | JobStatus::Complete);
    let canonical = if check_snapshot {
        store
            .write_with(&dohc_engine_storage::NoFaults, |tx| {
                let version_id: String = tx
                    .query_row(
                        "SELECT version_id FROM moments WHERE workspace_id=?1 AND moment_id=?2",
                        params![workspace_id, moment_id],
                        |row| row.get(0),
                    )
                    .map_err(StorageError::corrupt_public)?;
                ensure_publication_version(tx, workspace_id, &version_id)?;
                check_restore_content_in_tx(
                    tx,
                    workspace_id,
                    &version_id,
                    &job.target_path,
                    &job.content_sha256,
                )?;
                // Exercise every finish check on the same actor-owned state before
                // touching disk. The savepoint rolls back indexes, assets and lineage.
                tx.execute_batch("SAVEPOINT checked_delete_finish")
                    .map_err(StorageError::persist_public)?;
                let checked = settle_checked_delete_in_tx(tx, workspace_id, moment_id, true, true);
                let rolled_back = tx
                    .execute_batch(
                        "ROLLBACK TO checked_delete_finish; RELEASE checked_delete_finish",
                    )
                    .map_err(StorageError::persist_public);
                checked?;
                rolled_back?;
                Ok::<_, RuntimeError>(())
            })
            .map(|_| ())
    } else {
        Ok(())
    };
    let outcome = match canonical {
        Err(error)
            if job.status == JobStatus::Complete
                && !matches!(
                    error,
                    RuntimeError::Domain(
                        DomainError::WritePreconditionFailed { .. } | DomainError::InvalidVersion
                    )
                ) =>
        {
            self_writes.retract(workspace_id, &job.target_path, &job.content_sha256);
            return Err(error);
        }
        Err(error) => Err(error),
        Ok(()) => match job.status {
            JobStatus::Complete => Ok(JobOutcome::AlreadyMaterialized),
            JobStatus::Conflict => Ok(JobOutcome::Conflict),
            JobStatus::Cancelled => Ok(JobOutcome::Superseded),
            JobStatus::Pending => dohc_engine_files::materialize::materialize_one_ordinary(
                store,
                root,
                &job,
                &MaterializeOptions {
                    holds,
                    policy: DurabilityPolicy::per_os(),
                    replacer: &StdReplacer,
                    backoff: &StdBackoff,
                    now_ms,
                    faults,
                },
            )
            .map_err(RuntimeError::from),
        },
    };
    if matches!(outcome, Ok(JobOutcome::Crashed(_))) {
        return Err(RuntimeError::OperationCrashed);
    }
    let applied = matches!(
        outcome,
        Ok(JobOutcome::Completed | JobOutcome::AlreadyMaterialized)
    );
    if !applied {
        self_writes.retract(workspace_id, &job.target_path, &job.content_sha256);
    }
    if matches!(outcome, Ok(JobOutcome::Parked)) {
        return Err(RuntimeError::CaptureFileHeld {
            path: job.target_path.clone(),
        });
    }
    if (recovery || request_retry)
        && matches!(
            outcome,
            Err(RuntimeError::Materialize(
                dohc_engine_files::MaterializeError::RecoveryUnavailable
                    | dohc_engine_files::MaterializeError::SymlinkTarget
            ))
        )
    {
        // The file may still be in inaccessible staging. Keep its job and
        // unjournaled moment together for the next recovery attempt.
        return outcome.map(|_| ());
    }
    if exported_recovery && !applied {
        if matches!(
            recover_exported_on_store(
                store,
                root,
                workspace_id,
                job_id,
                moment_id,
                now_ms,
                faults,
                holds
            )?,
            ExportedDeleteRecovery::Settled
        ) {
            return Ok(());
        }
        return match outcome {
            Err(error) => Err(error),
            Ok(_) => Err(DomainError::WritePreconditionFailed {
                current_sha256: None,
            }
            .into()),
        };
    }
    let finalized = store.write_with(faults, |tx| {
        let repair_job = if applied {
            None
        } else {
            enqueue_discarded_delete_projection_in_tx(tx, root, workspace_id, moment_id, now_ms)?
        };
        let asset_jobs = settle_checked_delete_in_tx(tx, workspace_id, moment_id, applied, true)?;
        Ok::<_, RuntimeError>((asset_jobs, repair_job))
    })?;
    match finalized {
        TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
        TxnOutcome::Committed((asset_jobs, repair_job)) => {
            if let Some(job_id) = repair_job {
                materialize_expected_job(
                    store,
                    root,
                    workspace_id,
                    &job_id,
                    self_writes,
                    now_ms,
                    faults,
                    holds,
                );
            }
            materialize_scene_asset_deletes(
                store,
                root,
                workspace_id,
                &asset_jobs,
                self_writes,
                faults,
                None,
                holds,
            )?;
        }
    }
    match outcome {
        Ok(_) if applied => Ok(()),
        Err(error) => Err(error),
        Ok(_) => Err(DomainError::WritePreconditionFailed {
            current_sha256: None,
        }
        .into()),
    }
}

fn enqueue_discarded_delete_projection_in_tx(
    tx: &rusqlite::Transaction<'_>,
    root: &std::path::Path,
    workspace_id: &str,
    moment_id: &str,
    now_ms: i64,
) -> Result<Option<String>, RuntimeError> {
    use dohc_engine_files::{ProjectionTargetKind, ProjectionTargetState, probe_projection_target};
    use dohc_engine_storage::{
        MaterializationJobSpec, MaterializationOperation, upsert_projection_job,
    };

    let (version_id, path): (String, String) = tx
        .query_row(
            "SELECT version_id, path FROM moments WHERE workspace_id=?1 AND moment_id=?2",
            params![workspace_id, moment_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(StorageError::corrupt_public)?;
    match ensure_publication_version(tx, workspace_id, &version_id) {
        Err(RuntimeError::Domain(DomainError::InvalidVersion)) => return Ok(None),
        result => result?,
    }
    if !matches!(
        probe_projection_target(root, &path, ProjectionTargetKind::Plaintext),
        ProjectionTargetState::Absent
    ) {
        return Ok(None);
    }
    let snapshot: Option<(String, Option<String>, i64)> = tx
        .query_row(
            "SELECT CASE s.content_kind WHEN 'binary' THEN s.binary_sha256 ELSE s.blob_sha256 END, \
         b.sha256, s.updated_at_ms FROM snapshots s LEFT JOIN blobs b ON b.sha256=s.blob_sha256 \
         WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.path=?3",
            params![workspace_id, version_id, path],
            |row| {
                Ok((
                    row.get(0)?,
                    text::optional_from_row(tx, row, 1)?,
                    row.get(2)?,
                ))
            },
        )
        .optional()
        .map_err(StorageError::corrupt_public)?;
    let Some((content_sha256, text, target_generation)) = snapshot else {
        return Ok(None);
    };
    if let Some(text) = text {
        let stored_sha256 = text::put_materialization(tx, text.as_bytes())?;
        if stored_sha256 != content_sha256 {
            return Err(DomainError::StateCorrupt {
                reason: "current snapshot content does not match its digest",
            }
            .into());
        }
    }
    let job_id = super::versions::switch_projection_job_id(
        workspace_id,
        &version_id,
        &path,
        MaterializationOperation::Write,
        &content_sha256,
        false,
    );
    upsert_projection_job(
        tx,
        &MaterializationJobSpec {
            job_id: job_id.clone(),
            workspace_id: workspace_id.into(),
            target_path: path,
            content_sha256,
            preimage: Preimage::Absent,
            target_generation,
            now_ms,
        },
        MaterializationOperation::Write,
    )?;
    Ok(Some(job_id))
}

pub(super) fn settle_checked_delete_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    moment_id: &str,
    applied: bool,
    delete_scene_assets: bool,
) -> Result<Vec<(String, i64)>, RuntimeError> {
    let mut asset_jobs = Vec::new();
    if let Some(result) =
        dohc_engine_domain::finish_checked_delete_in_tx(tx, workspace_id, moment_id, applied)?
    {
        delete_file_search_index(
            tx,
            workspace_id,
            &result.moment.version_id,
            &result.object.object_id,
        )?;
        if delete_scene_assets {
            asset_jobs = delete_owned_scene_assets_in_tx(tx, &result)?;
        }
        dohc_engine_sync::retire_ydoc_lineage_in_tx(
            tx,
            workspace_id,
            &result.moment.version_id,
            &result.object.object_id,
        )?;
        let already_exported =
            dohc_engine_domain::moment_has_replication_dependents_in(tx, workspace_id, moment_id)?;
        journal_moment_outbound_in_tx(tx, workspace_id, moment_id, already_exported)?;
        tx.execute("UPDATE engine_requests SET publication_outcome='applied' WHERE result_seq=?1 AND kind='versioned'",[result.moment.moment_order]).map_err(StorageError::persist_public)?;
    }
    Ok(asset_jobs)
}

pub(super) fn check_restore_content_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    expected: &str,
) -> Result<(), RuntimeError> {
    let current: Option<(String, String)> = tx.query_row(
        "SELECT object_id, CASE content_kind WHEN 'binary' THEN binary_sha256 ELSE blob_sha256 END \
         FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND path=?3",
        params![workspace_id, version_id, path], |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(StorageError::corrupt_public)?;
    let Some((object_id, sha)) = current else {
        return Err(DomainError::WritePreconditionFailed {
            current_sha256: None,
        }
        .into());
    };
    let key = DocKey::new(workspace_id, version_id, &object_id)?;
    let live_matches =
        dohc_engine_sync::current_ydoc_content_matches_in_tx(tx, &key, path, expected)?;
    if sha != expected || !live_matches {
        return Err(DomainError::WritePreconditionFailed {
            current_sha256: Some(sha),
        }
        .into());
    }
    Ok(())
}

fn check_path_clear_since_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    path: &str,
    create_only: bool,
    guard: &PathClearSince,
    correlation_id: Option<&str>,
) -> Result<(), RuntimeError> {
    let target_key = dohc_engine_files::floor::path_collision_key(path);
    let mut stmt = tx
        .prepare_cached(&format!(
            "SELECT path, payload_before_path, metadata_origin, metadata_correlation_id \
             FROM moments \
             WHERE workspace_id = ?1 \
               AND version_id = ?2 \
               AND moment_order > ?3 \
               AND object_id != ?4 \
               AND COALESCE(sync_record_only, 0) = 0 \
               AND {}",
            dohc_engine_domain::exclude_capture_recovery_sql!(),
        ))
        .map_err(StorageError::corrupt_public)?;
    let mut rows = stmt
        .query(params![
            workspace_id,
            version_id,
            guard.after_moment_order,
            &guard.allowed_object_id
        ])
        .map_err(StorageError::corrupt_public)?;
    while let Some(row) = rows.next().map_err(StorageError::corrupt_public)? {
        let row_path: String = row.get(0).map_err(StorageError::corrupt_public)?;
        let before_path: Option<String> = row.get(1).map_err(StorageError::corrupt_public)?;
        let origin: String = row.get(2).map_err(StorageError::corrupt_public)?;
        let row_corr: Option<String> = row.get(3).map_err(StorageError::corrupt_public)?;
        if origin == "restore" && correlation_id.is_some() && row_corr.as_deref() == correlation_id
        {
            continue;
        }
        if dohc_engine_files::floor::path_collision_key(&row_path) == target_key
            || before_path
                .as_deref()
                .is_some_and(|p| dohc_engine_files::floor::path_collision_key(p) == target_key)
        {
            return Err(DomainError::InvalidInput {
                reason: "restore-path-collision",
            }
            .into());
        }
    }
    if let Some(expected_head) = guard.expected_head_moment_id.as_deref() {
        let latest_head: Option<String> = tx
            .query_row(
                "SELECT m.moment_id FROM moments m \
                 WHERE m.workspace_id = ?1 \
                   AND m.version_id = ?2 \
                   AND m.object_id = ?3 \
                   AND NOT EXISTS ( \
                     SELECT 1 FROM materialization_jobs j \
                     WHERE j.workspace_id = m.workspace_id \
                       AND j.job_id = 'restore-delete-mat_' || m.moment_id \
                   ) \
                 ORDER BY m.moment_order DESC \
                 LIMIT 1",
                params![workspace_id, version_id, &guard.allowed_object_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(StorageError::corrupt_public)?;
        if latest_head.as_deref() != Some(expected_head) {
            return Err(DomainError::InvalidInput {
                reason: "restore-head-changed",
            }
            .into());
        }
        let current_object: Option<String> = tx
            .query_row(
                "SELECT object_id FROM snapshots \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND path = ?3",
                params![workspace_id, version_id, path],
                |row| row.get(0),
            )
            .optional()
            .map_err(StorageError::corrupt_public)?;
        if create_only {
            if current_object.is_some() {
                return Err(DomainError::InvalidInput {
                    reason: "restore-head-changed",
                }
                .into());
            }
        } else if current_object.as_deref() != Some(guard.allowed_object_id.as_str()) {
            return Err(DomainError::InvalidInput {
                reason: "restore-head-changed",
            }
            .into());
        }
    }
    Ok(())
}

pub(super) fn delete_owned_scene_assets_in_tx(
    tx: &rusqlite::Transaction<'_>,
    drawing_delete: &DeleteResult,
) -> Result<Vec<(String, i64)>, RuntimeError> {
    if drawing_delete.moment.before_content_kind != "text" {
        return Ok(Vec::new());
    }
    let is_scene = drawing_delete
        .before
        .path
        .to_ascii_lowercase()
        .ends_with(".excalidraw")
        || tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM ydoc_docs WHERE workspace_id = ?1 \
                 AND version_id = ?2 AND object_id = ?3 AND content_kind = 'scene')",
                params![
                    drawing_delete.before.workspace_id,
                    drawing_delete.before.version_id,
                    drawing_delete.object.object_id
                ],
                |row| row.get(0),
            )
            .map_err(|error| {
                RuntimeError::Domain(DomainError::Storage(StorageError::corrupt_public(error)))
            })?;
    if !is_scene {
        return Ok(Vec::new());
    }
    let key = DocKey::new(
        &drawing_delete.before.workspace_id,
        &drawing_delete.before.version_id,
        &drawing_delete.object.object_id,
    )?;
    let candidates = dohc_engine_collab::freeze_scene_asset_delete_authority_in_tx(
        tx,
        &key,
        &drawing_delete.moment.moment_id,
    )?;
    let mut jobs = Vec::new();
    for candidate in candidates {
        let asset_delete = dohc_engine_domain::delete_text_in_tx(
            tx,
            &DeleteTextFile {
                workspace_id: drawing_delete.before.workspace_id.clone(),
                version_id: drawing_delete.before.version_id.clone(),
                path: candidate.path,
                moment_id: candidate.asset_delete_moment_id,
                request_id: None,
                metadata_origin: "ydoc".to_owned(),
                metadata_summary: Some("Deleted drawing asset".to_owned()),
                metadata_correlation_id: Some(
                    drawing_delete
                        .moment
                        .metadata_correlation_id
                        .as_ref()
                        .filter(|id| id.starts_with(dohc_engine_domain::OPERATION_ID_PREFIX))
                        .cloned()
                        .unwrap_or_else(|| drawing_delete.moment.moment_id.clone()),
                ),
                author_json: drawing_delete.moment.author_json.clone(),
                now_ms: drawing_delete.moment.recorded_at_ms,
            },
        )
        .map_err(RuntimeError::from)?;
        delete_file_search_index(
            tx,
            &asset_delete.before.workspace_id,
            &asset_delete.before.version_id,
            &asset_delete.object.object_id,
        )
        .map_err(search_domain)?;
        if enqueue_binary_delete(tx, &asset_delete).map_err(RuntimeError::from)? {
            jobs.push((
                binary_delete_job_id(&asset_delete.moment.moment_id),
                asset_delete.moment.recorded_at_ms,
            ));
        }
        journal_moment_outbound_in_tx(
            tx,
            &asset_delete.before.workspace_id,
            &asset_delete.moment.moment_id,
            false,
        )
        .map_err(RuntimeError::from)?;
    }
    Ok(jobs)
}

fn scene_asset_restore_identity(
    workspace_id: &str,
    version_id: &str,
    drawing_rollback_moment_id: &str,
    asset_delete_moment_id: &str,
) -> String {
    format!("{workspace_id}\0{version_id}\0{drawing_rollback_moment_id}\0{asset_delete_moment_id}")
}

fn scene_asset_restore_moment_id(
    workspace_id: &str,
    version_id: &str,
    drawing_rollback_moment_id: &str,
    asset_delete_moment_id: &str,
) -> String {
    format!(
        "moment-scene-asset-rollback-{}",
        hex_sha256(
            scene_asset_restore_identity(
                workspace_id,
                version_id,
                drawing_rollback_moment_id,
                asset_delete_moment_id,
            )
            .as_bytes()
        )
    )
}

fn scene_asset_delete_moments(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    version_id: &str,
    drawing_delete_moment_id: &str,
    drawing_object_id: &str,
) -> Result<Vec<(String, String, String, i64)>, DomainError> {
    let key = DocKey::new(workspace_id, version_id, drawing_object_id)
        .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
    let authorities =
        dohc_engine_collab::read_scene_asset_delete_authority(conn, &key, drawing_delete_moment_id)
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
    let mut moments = Vec::with_capacity(authorities.len());
    for authority in authorities {
        let recorded_at_ms = conn
            .query_row(
                "SELECT recorded_at_ms FROM moments WHERE workspace_id=?1 AND version_id=?2 \
                 AND moment_id=?3 AND operation='delete' AND before_content_kind='binary' \
                 AND metadata_origin IN ('ydoc','local-file') AND (metadata_correlation_id=?4 OR metadata_correlation_id=(SELECT metadata_correlation_id FROM moments WHERE workspace_id=?1 AND moment_id=?4 AND metadata_correlation_id LIKE 'dohc-operation:%')) \
                 AND path=?5 AND before_binary_sha256=?6",
                params![
                    workspace_id,
                    version_id,
                    authority.asset_delete_moment_id,
                    drawing_delete_moment_id,
                    authority.path,
                    authority.sha256
                ],
                |row| row.get(0),
            )
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
        moments.push((
            authority.asset_delete_moment_id,
            authority.path,
            authority.sha256,
            recorded_at_ms,
        ));
    }
    Ok(moments)
}

fn scene_asset_deletes_ready_for_rollback(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    version_id: &str,
    drawing_delete_moment_id: &str,
) -> Result<bool, DomainError> {
    let drawing_object_id = conn
        .query_row(
            "SELECT drawing_object_id FROM scene_asset_delete_authorities \
             WHERE workspace_id=?1 AND version_id=?2 AND drawing_delete_moment_id=?3",
            params![workspace_id, version_id, drawing_delete_moment_id],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
    let Some(drawing_object_id) = drawing_object_id else {
        return Ok(true);
    };
    let key = DocKey::new(workspace_id, version_id, &drawing_object_id)
        .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
    let authorities =
        dohc_engine_collab::read_scene_asset_delete_authority(conn, &key, drawing_delete_moment_id)
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
    for authority in authorities {
        let exact: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM moments WHERE workspace_id=?1 AND version_id=?2 \
                 AND moment_id=?3 AND operation='delete' AND before_content_kind='binary' \
                 AND metadata_origin IN ('ydoc','local-file') AND (metadata_correlation_id=?4 OR metadata_correlation_id=(SELECT metadata_correlation_id FROM moments WHERE workspace_id=?1 AND moment_id=?4 AND metadata_correlation_id LIKE 'dohc-operation:%')) \
                 AND path=?5 AND before_binary_sha256=?6)",
                params![
                    workspace_id,
                    version_id,
                    authority.asset_delete_moment_id,
                    drawing_delete_moment_id,
                    authority.path,
                    authority.sha256
                ],
                |row| row.get(0),
            )
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
        if exact {
            continue;
        }
        let collides: bool = conn
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM moments WHERE workspace_id=?1 AND moment_id=?2)",
                params![workspace_id, authority.asset_delete_moment_id],
                |row| row.get(0),
            )
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
        if collides {
            return Err(DomainError::StateCorrupt {
                reason: "scene asset delete moment id belongs to different history",
            });
        }
        return Ok(false);
    }
    Ok(true)
}

fn consume_scene_asset_delete_authority_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    drawing_delete_moment_id: &str,
    drawing_object_id: &str,
) -> Result<(), DomainError> {
    let deleted = tx
        .execute(
            "DELETE FROM scene_asset_delete_authorities WHERE workspace_id=?1 \
             AND version_id=?2 AND drawing_delete_moment_id=?3 AND drawing_object_id=?4",
            params![
                workspace_id,
                version_id,
                drawing_delete_moment_id,
                drawing_object_id
            ],
        )
        .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
    if deleted != 1 {
        return Err(DomainError::StateCorrupt {
            reason: "scene asset delete authority was not consumed exactly once",
        });
    }
    Ok(())
}

fn scene_asset_delete_jobs_in_tx(
    tx: &rusqlite::Transaction<'_>,
    drawing_delete: &DeleteResult,
) -> Result<Vec<(String, i64)>, RuntimeError> {
    let moments = scene_asset_delete_moments(
        tx,
        &drawing_delete.before.workspace_id,
        &drawing_delete.before.version_id,
        &drawing_delete.moment.moment_id,
        &drawing_delete.object.object_id,
    )?;
    let mut jobs = Vec::with_capacity(moments.len());
    for (moment_id, path, sha256, recorded_at_ms) in moments {
        let job_id = binary_delete_job_id(&moment_id);
        let exists: bool = tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM materialization_jobs \
                 WHERE workspace_id = ?1 AND job_id = ?2 AND operation = 'delete' \
                   AND target_path = ?3 AND content_sha256 = ?4)",
                params![drawing_delete.before.workspace_id, job_id, path, sha256],
                |row| row.get(0),
            )
            .map_err(|error| {
                RuntimeError::Domain(DomainError::Storage(StorageError::corrupt_public(error)))
            })?;
        if exists {
            jobs.push((job_id, recorded_at_ms));
        }
    }
    jobs.sort();
    Ok(jobs)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn materialize_scene_asset_deletes(
    store: &EngineStore,
    root_dir: &std::path::Path,
    workspace_id: &str,
    jobs: &[(String, i64)],
    self_writes: &dyn SelfWriteRecorder,
    faults: &dyn FaultInjector,
    root_guard: Option<&dyn WorkspaceRootGuard>,
    holds: Option<&dohc_engine_files::PlacementHolds>,
) -> Result<(), RuntimeError> {
    for (job_id, recorded_at_ms) in jobs {
        validate_workspace_root(root_dir, root_guard)?;
        materialize_expected_job(
            store,
            root_dir,
            workspace_id,
            job_id,
            self_writes,
            *recorded_at_ms,
            faults,
            holds,
        );
    }
    Ok(())
}

fn versioned_text_rollback_on_store(
    store: &mut EngineStore,
    input: &RollbackTextFileMutation,
    root_dir: &std::path::Path,
    self_writes: &dyn SelfWriteRecorder,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<RollbackExecutionResult, RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    let scene_asset_deletes_ready = store.read_with(|conn| {
        scene_asset_deletes_ready_for_rollback(
            conn,
            &input.workspace_id,
            &input.version_id,
            &input.mutation_moment_id,
        )
    })?;
    if !scene_asset_deletes_ready {
        return Err(RuntimeError::SceneAssetDeletePending);
    }
    let mut restored_asset_jobs = Vec::new();
    let mut automation_claims = Vec::new();
    let (actor, attribution) =
        dohc_engine_domain::moment_author_attribution(input.author_json.as_deref());
    let deduped = VersionedTextStore::new(store).rollback_text_file_mutation_with(
        input,
        faults,
        |tx, moment| {
            dohc_engine_sync::rollback_waits_for_publication_in_tx(
                tx,
                &input.workspace_id,
                &moment.moment_id,
            )?;
            let key = DocKey {
                workspace_id: input.workspace_id.clone(),
                version_id: moment.version_id.clone(),
                object_id: moment.object_id.clone(),
            };
            let owns_attempt = tx
                .query_row(
                    "SELECT settle_prior_update_seq IS NOT NULL AND settle_seq=?4 FROM ydoc_docs \
                     WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                    params![
                        key.workspace_id,
                        key.version_id,
                        key.object_id,
                        moment.moment_order
                    ],
                    |row| row.get::<_, bool>(0),
                )
                .optional()
                .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?
                .unwrap_or(false);
            let job_id = format!("ydoc-mat_{}", moment.moment_id);
            let matches_moment: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM materialization_jobs WHERE job_id=?1 \
                     AND workspace_id=?2 AND target_path=?3 AND target_generation=?4 \
                     AND content_sha256=?5 AND operation='write')",
                    params![
                        job_id,
                        key.workspace_id,
                        moment.path,
                        moment.moment_order,
                        moment.after_blob_sha256
                    ],
                    |row| row.get(0),
                )
                .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
            if owns_attempt && !matches_moment {
                return Err(DomainError::StateCorrupt {
                    reason: "rolled-back settlement has no matching materialization job",
                });
            }
            if matches_moment {
                tx.execute(
                    "UPDATE materialization_jobs SET status='cancelled',completed_at_ms=?2 \
                     WHERE job_id=?1 AND status='pending'",
                    params![job_id, moment.recorded_at_ms],
                )
                .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
            }
            if owns_attempt {
                // Recredit the reserved authors while the original moment still exists.
                dohc_engine_collab::author_coverage::reconcile_in(tx, &key, moment.recorded_at_ms)
                    .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
            }
            Ok(())
        },
        |tx, object_id, restored_text, compensating_moment_id, recorded_at_ms| {
            restored_asset_jobs = restore_deleted_scene_assets_in_tx(
                tx,
                &input.workspace_id,
                &input.version_id,
                &input.mutation_moment_id,
                object_id,
                compensating_moment_id,
                input.author_json.as_deref(),
            )?;
            let restores_text = restored_text.is_some();
            let resulting = restored_text.map_or(
                dohc_engine_sync::ResultingHead::BinaryOrAbsent,
                |(path, text)| dohc_engine_sync::ResultingHead::Text { path, text },
            );
            // Restoring older text is a change on this computer: its field
            // changes claim like any other write.
            if let Some(facts) = dohc_engine_sync::reconcile_local_head_in_tx(
                tx,
                &input.workspace_id,
                &input.version_id,
                object_id,
                resulting,
                actor.as_deref(),
                attribution.as_ref(),
                restores_text.then_some(compensating_moment_id),
                recorded_at_ms,
            )
            .map_err(map_fold_error)?
            .facts
            {
                automation_claims = dohc_engine_domain::claim_automation_triggers_in_tx(
                    tx,
                    &input.workspace_id,
                    &facts,
                    recorded_at_ms,
                )?;
            }
            delete_file_search_index(tx, &input.workspace_id, &input.version_id, object_id)
                .map_err(search_domain)?;
            if let Some((path, text)) = restored_text {
                upsert_file_search_index(
                    tx,
                    root_dir,
                    &input.workspace_id,
                    &input.version_id,
                    object_id,
                    path,
                    text,
                )
                .map_err(search_domain)?;
            }
            journal_moment_outbound_in_tx(tx, &input.workspace_id, compensating_moment_id, false)?;
            Ok(())
        },
    )?;
    if deduped && restored_asset_jobs.is_empty() {
        restored_asset_jobs = match restored_scene_asset_jobs_on_store(
            store,
            &input.workspace_id,
            &input.version_id,
            &input.mutation_moment_id,
            &rollback_compensating_moment_id(
                &input.workspace_id,
                &input.version_id,
                &input.mutation_moment_id,
            ),
        ) {
            Ok(jobs) => jobs,
            Err(error) => {
                eprintln!(
                    "engine: rollback committed but loading its drawing asset restore jobs failed: \
                     {error}"
                );
                return Ok(RollbackExecutionResult {
                    automation_claims: automation_claims.clone(),
                    deduped,
                    materialize_enqueued: true,
                    materialized: false,
                    materialize_outcome: PostCommitMaterializeOutcome::Error,
                });
            }
        };
    }
    let job_id = binary_rollback_job_identity(
        &input.workspace_id,
        &input.version_id,
        &input.mutation_moment_id,
    );
    let rename_write_job_id = binary_rename_write_job_id(&job_id);
    let rename_delete_job_id = binary_rename_delete_job_id(&job_id);
    // The rollback tx is already committed: a failed job load must not turn
    // into an RPC refusal — the caller would believe a durable rollback
    // failed. Mirror the binary-write seam and self-describe the outcome.
    let (job, rename_write_job, rename_delete_job) = match (
        store.load_materialization_job(&job_id),
        store.load_materialization_job(&rename_write_job_id),
        store.load_materialization_job(&rename_delete_job_id),
    ) {
        (Ok(job), Ok(rename_write_job), Ok(rename_delete_job)) => {
            (job, rename_write_job, rename_delete_job)
        }
        _ => {
            eprintln!("engine: rollback committed but loading its restore job(s) failed");
            return Ok(RollbackExecutionResult {
                automation_claims: automation_claims.clone(),
                deduped,
                materialize_enqueued: true,
                materialized: false,
                materialize_outcome: PostCommitMaterializeOutcome::Error,
            });
        }
    };
    let has_jobs = job.is_some() || rename_write_job.is_some() || rename_delete_job.is_some();

    let active_version =
        if faults.poll(FaultPoint::RollbackBeforeActiveVersionLookup) == FaultAction::Crash {
            Err(RuntimeError::from(StorageError::corrupt_public(
                rusqlite::Error::InvalidQuery,
            )))
        } else {
            VersionedTextStore::new(store)
                .get_active_version(&input.workspace_id)
                .map_err(RuntimeError::from)
        };
    let active_version = match active_version {
        Ok(active_version) => active_version,
        Err(error) => {
            eprintln!(
                "engine: rollback committed but active-version lookup failed; \
                 restore remains pending for normal replay: {error}"
            );
            return Ok(RollbackExecutionResult {
                automation_claims: automation_claims.clone(),
                deduped,
                materialize_enqueued: true,
                materialized: false,
                materialize_outcome: PostCommitMaterializeOutcome::Error,
            });
        }
    };
    let target_is_active = active_version.version_id == input.version_id;
    if !target_is_active {
        let reconcile_now_ms = job
            .as_ref()
            .or(rename_write_job.as_ref())
            .or(rename_delete_job.as_ref())
            .map_or(0, |job| job.created_at_ms);
        let reconcile_generation = job
            .as_ref()
            .or(rename_write_job.as_ref())
            .or(rename_delete_job.as_ref())
            .map_or(0, |job| job.target_generation);
        let rollback_paths = [(input.path.as_str(), reconcile_generation)];
        if let Err(error) = reconcile_active_plaintext_projection_on_store(
            store,
            &input.workspace_id,
            &active_version.version_id,
            &input.version_id,
            &rollback_paths,
            root_dir,
            self_writes,
            reconcile_now_ms,
            faults,
            token,
        ) {
            eprintln!(
                "engine: rollback committed but reconciling the active disk projection failed: \
                 {error}"
            );
            return Ok(RollbackExecutionResult {
                automation_claims: automation_claims.clone(),
                deduped,
                materialize_enqueued: true,
                materialized: false,
                materialize_outcome: PostCommitMaterializeOutcome::Error,
            });
        }
        return Ok(RollbackExecutionResult {
            automation_claims: automation_claims.clone(),
            deduped,
            materialize_enqueued: has_jobs || !restored_asset_jobs.is_empty(),
            materialized: false,
            materialize_outcome: PostCommitMaterializeOutcome::Skipped,
        });
    }
    let asset_materialize_outcome = materialize_restored_scene_assets(
        store,
        root_dir,
        &input.workspace_id,
        &restored_asset_jobs,
        self_writes,
        faults,
    );
    if asset_materialize_outcome != PostCommitMaterializeOutcome::Applied
        && !restored_asset_jobs.is_empty()
    {
        return Ok(RollbackExecutionResult {
            automation_claims: automation_claims.clone(),
            deduped,
            materialize_enqueued: true,
            materialized: false,
            materialize_outcome: asset_materialize_outcome,
        });
    }
    if !has_jobs {
        return Ok(RollbackExecutionResult {
            automation_claims: automation_claims.clone(),
            deduped,
            materialize_enqueued: !restored_asset_jobs.is_empty(),
            materialized: !restored_asset_jobs.is_empty(),
            materialize_outcome: if restored_asset_jobs.is_empty() {
                PostCommitMaterializeOutcome::Skipped
            } else {
                PostCommitMaterializeOutcome::Applied
            },
        });
    }

    if let Some(job) = job {
        if deduped && job.status != JobStatus::Pending {
            return Ok(RollbackExecutionResult {
                automation_claims: automation_claims.clone(),
                deduped: true,
                materialize_enqueued: false,
                materialized: false,
                materialize_outcome: PostCommitMaterializeOutcome::Skipped,
            });
        }
        let (materialized, materialize_outcome) = match job.status {
            JobStatus::Complete => (true, PostCommitMaterializeOutcome::Applied),
            JobStatus::Pending => materialize_pending_job(
                store,
                root_dir,
                &input.workspace_id,
                &job,
                self_writes,
                job.created_at_ms,
                faults,
                None,
            ),
            JobStatus::Conflict | JobStatus::Cancelled => {
                (false, PostCommitMaterializeOutcome::Conflict)
            }
        };
        return Ok(RollbackExecutionResult {
            automation_claims: automation_claims.clone(),
            deduped,
            materialize_enqueued: true,
            materialized,
            materialize_outcome,
        });
    }

    let (Some(write_job), Some(delete_job)) = (rename_write_job, rename_delete_job) else {
        eprintln!("engine: rollback committed with an incomplete rename restore job pair");
        return Ok(RollbackExecutionResult {
            automation_claims: automation_claims.clone(),
            deduped,
            materialize_enqueued: true,
            materialized: false,
            materialize_outcome: PostCommitMaterializeOutcome::Error,
        });
    };
    if deduped && write_job.status != JobStatus::Pending && delete_job.status != JobStatus::Pending
    {
        return Ok(RollbackExecutionResult {
            automation_claims: automation_claims.clone(),
            deduped: true,
            materialize_enqueued: false,
            materialized: false,
            materialize_outcome: PostCommitMaterializeOutcome::Skipped,
        });
    }
    let (write_materialized, write_outcome) = match write_job.status {
        JobStatus::Complete => (true, PostCommitMaterializeOutcome::Applied),
        JobStatus::Pending => materialize_pending_job(
            store,
            root_dir,
            &input.workspace_id,
            &write_job,
            self_writes,
            write_job.created_at_ms,
            faults,
            None,
        ),
        // Follow-up: same pairing rule as the startup replay's
        // "binary-rename-1-delete-mat_" case — a cancelled write means its
        // destination was explicitly deleted, already resolving it, so the
        // paired delete below (the rename's old path) must still run rather
        // than being stranded.
        JobStatus::Cancelled => (true, PostCommitMaterializeOutcome::Skipped),
        JobStatus::Conflict => (false, PostCommitMaterializeOutcome::Conflict),
    };
    if !write_materialized {
        if write_outcome == PostCommitMaterializeOutcome::Conflict
            && let Err(error) =
                store.mark_materialization_conflict(&delete_job.job_id, write_job.created_at_ms)
        {
            eprintln!(
                "engine: rollback rename write conflicted but terminalizing its paired delete \
                 failed: {error}"
            );
        }
        return Ok(RollbackExecutionResult {
            automation_claims: automation_claims.clone(),
            deduped,
            materialize_enqueued: true,
            materialized: false,
            materialize_outcome: write_outcome,
        });
    }
    let delete_job = match store.load_materialization_job(&delete_job.job_id) {
        Ok(Some(job)) => job,
        Ok(None) | Err(_) => {
            return Ok(RollbackExecutionResult {
                automation_claims: automation_claims.clone(),
                deduped,
                materialize_enqueued: true,
                materialized: false,
                materialize_outcome: PostCommitMaterializeOutcome::Error,
            });
        }
    };
    let (materialized, materialize_outcome) = match delete_job.status {
        JobStatus::Complete => (true, PostCommitMaterializeOutcome::Applied),
        JobStatus::Pending => materialize_pending_job(
            store,
            root_dir,
            &input.workspace_id,
            &delete_job,
            self_writes,
            delete_job.created_at_ms,
            faults,
            None,
        ),
        JobStatus::Conflict | JobStatus::Cancelled => {
            (false, PostCommitMaterializeOutcome::Conflict)
        }
    };
    Ok(RollbackExecutionResult {
        automation_claims: automation_claims.clone(),
        deduped,
        materialize_enqueued: true,
        materialized,
        materialize_outcome,
    })
}

/// A write that brings a deleted drawing back brings back the images deleted
/// with it.
///
/// It reads the image deletes themselves. The delete authority of a drawing
/// deleted on another computer lists what this computer thinks the drawing
/// owned, which can name an image nobody deleted or miss one that went first.
fn restore_scene_assets_deleted_with_in_tx(
    tx: &rusqlite::Transaction<'_>,
    input: &WriteText,
    restored: &dohc_engine_domain::MomentRecord,
) -> Result<(), RuntimeError> {
    let drawing_delete: Option<(String, Option<String>)> = tx
        .query_row(
            concat!(
                "SELECT m.moment_id,m.metadata_correlation_id FROM moments m \
                 WHERE m.workspace_id=?1 AND m.version_id=?2 AND m.object_id=?3 \
                   AND m.operation='delete' AND COALESCE(m.sync_record_only,0)=0 \
                   AND m.moment_order<?4 AND ",
                dohc_engine_domain::exclude_capture_recovery_sql!("m"),
                " ORDER BY m.moment_order DESC LIMIT 1"
            ),
            params![
                input.workspace_id,
                input.version_id,
                restored.object_id,
                restored.moment_order
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(StorageError::corrupt_public)?;
    let Some((drawing_delete, operation)) = drawing_delete else {
        return Ok(());
    };
    let operation = operation.filter(|id| id.starts_with(dohc_engine_domain::OPERATION_ID_PREFIX));
    let deletes = {
        let mut statement = tx
            .prepare(
                "SELECT moment_id,path,before_binary_sha256 FROM moments \
                 WHERE workspace_id=?1 AND version_id=?2 AND operation='delete' \
                   AND before_content_kind='binary' AND before_binary_sha256 IS NOT NULL \
                   AND COALESCE(sync_record_only,0)=0 \
                   AND metadata_origin IN ('ydoc','local-file') \
                   AND metadata_correlation_id IN (?3,?4) ORDER BY path",
            )
            .map_err(StorageError::corrupt_public)?;
        let rows = statement
            .query_map(
                params![
                    input.workspace_id,
                    input.version_id,
                    drawing_delete,
                    operation
                ],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .map_err(StorageError::corrupt_public)?;
        rows.collect::<Result<Vec<(String, String, String)>, _>>()
            .map_err(StorageError::corrupt_public)?
    };
    let mut assets = Vec::new();
    for (delete_moment_id, path, sha256) in deletes {
        // The id is derived from the drawing's delete, so an operation that
        // deleted other files too cannot lend this drawing one of them.
        let own = dohc_engine_collab::scene_asset_delete_moment_id(
            &input.workspace_id,
            &input.version_id,
            &drawing_delete,
            &path,
        );
        // An image whose bytes are gone stays missing. The drawing still returns.
        if own == delete_moment_id && dohc_engine_storage::has_binary_blob(tx, &sha256)? {
            assets.push((delete_moment_id, path, sha256, input.now_ms));
        }
    }
    restore_scene_assets_in_tx(
        tx,
        &input.workspace_id,
        &input.version_id,
        assets,
        &restored.moment_id,
        input.author_json.as_deref(),
    )?;
    tx.execute(
        "DELETE FROM scene_asset_delete_authorities WHERE workspace_id=?1 AND version_id=?2 \
         AND drawing_delete_moment_id=?3",
        params![input.workspace_id, input.version_id, drawing_delete],
    )
    .map_err(StorageError::persist_public)?;
    Ok(())
}

/// Write the images that came back with a drawing to disk. The restore is
/// already saved, so nothing here can fail it: an image that cannot be written
/// now keeps its job, as any file does.
fn materialize_scene_assets_restored_with(
    store: &EngineStore,
    root_dir: &std::path::Path,
    input: &WriteText,
    restore_moment_id: &str,
    self_writes: &dyn SelfWriteRecorder,
    faults: &dyn FaultInjector,
) {
    let jobs = store.read_with(|conn| {
        // A repeated request can arrive after a switch to another version.
        ensure_publication_version(conn, &input.workspace_id, &input.version_id)?;
        let mut statement = conn
            .prepare(
                "SELECT j.job_id FROM moments m JOIN materialization_jobs j \
                   ON j.workspace_id=m.workspace_id AND j.job_id='binary-mat_'||m.moment_id \
                 WHERE m.workspace_id=?1 AND m.version_id=?2 AND m.metadata_correlation_id=?3 \
                   AND m.metadata_origin='ydoc' AND m.operation='write' \
                   AND m.object_id LIKE 'scene-asset-rollback-object-%' \
                   AND j.status='pending' ORDER BY m.path",
            )
            .map_err(StorageError::corrupt_public)?;
        let rows = statement
            .query_map(
                params![input.workspace_id, input.version_id, restore_moment_id],
                |row| row.get::<_, String>(0),
            )
            .map_err(StorageError::corrupt_public)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|error| RuntimeError::from(StorageError::corrupt_public(error)))
    });
    match jobs {
        Ok(jobs) => {
            materialize_restored_scene_assets(
                store,
                root_dir,
                &input.workspace_id,
                &jobs,
                self_writes,
                faults,
            );
        }
        Err(error) => {
            eprintln!("engine: a drawing came back but its image files wait for a retry: {error}");
        }
    }
}

fn restore_deleted_scene_assets_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    drawing_delete_moment_id: &str,
    drawing_object_id: &str,
    drawing_rollback_moment_id: &str,
    author_json: Option<&str>,
) -> Result<Vec<String>, DomainError> {
    let has_authority: bool = tx
        .query_row(
            "SELECT EXISTS (SELECT 1 FROM scene_asset_delete_authorities \
             WHERE workspace_id=?1 AND version_id=?2 AND drawing_delete_moment_id=?3 \
               AND drawing_object_id=?4)",
            params![
                workspace_id,
                version_id,
                drawing_delete_moment_id,
                drawing_object_id
            ],
            |row| row.get(0),
        )
        .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
    if !has_authority {
        return Ok(Vec::new());
    }
    let deleted_assets = scene_asset_delete_moments(
        tx,
        workspace_id,
        version_id,
        drawing_delete_moment_id,
        drawing_object_id,
    )?;
    let jobs = restore_scene_assets_in_tx(
        tx,
        workspace_id,
        version_id,
        deleted_assets,
        drawing_rollback_moment_id,
        author_json,
    )?;
    consume_scene_asset_delete_authority_in_tx(
        tx,
        workspace_id,
        version_id,
        drawing_delete_moment_id,
        drawing_object_id,
    )?;
    Ok(jobs)
}

/// Write each deleted image back as part of the drawing's restore, and return
/// its disk job. Each entry is its delete moment, path, SHA-256, and the time
/// to record.
fn restore_scene_assets_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    version_id: &str,
    deleted_assets: Vec<(String, String, String, i64)>,
    drawing_rollback_moment_id: &str,
    author_json: Option<&str>,
) -> Result<Vec<String>, DomainError> {
    // Materialization jobs write into the active workspace directory. A
    // rollback in a version the user has switched away from must restore the
    // heads without enqueueing jobs, or the general pending replay would
    // write the inactive version's asset files into the active tree and a
    // later capture would adopt them into the wrong version.
    let version_is_active: bool = tx
        .query_row(
            "SELECT ?2 = COALESCE(                  (SELECT version_id FROM active_versions WHERE workspace_id = ?1),                  (SELECT main_version_id FROM versioned_workspaces WHERE workspace_id = ?1))",
            params![workspace_id, version_id],
            |row| row.get(0),
        )
        .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
    let mut jobs = Vec::with_capacity(deleted_assets.len());
    for (delete_moment_id, path, sha256, recorded_at_ms) in deleted_assets {
        tx.execute(
            "DELETE FROM materialization_jobs WHERE job_id = ?1 AND operation = 'delete' \
             AND workspace_id = ?2 AND target_path = ?3 AND content_sha256 = ?4 \
             AND status = 'pending'",
            params![
                binary_delete_job_id(&delete_moment_id),
                workspace_id,
                path,
                sha256
            ],
        )
        .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
        let occupant: Option<Option<String>> = tx
            .query_row(
                "SELECT s.binary_sha256 FROM path_aliases a LEFT JOIN snapshots s \
                   ON s.workspace_id=a.workspace_id AND s.version_id=a.version_id \
                  AND s.object_id=a.object_id \
                 WHERE a.workspace_id=?1 AND a.version_id=?2 AND a.path=?3",
                params![workspace_id, version_id, path],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
        match occupant {
            None => {}
            // The same image is already back.
            Some(Some(present)) if present == sha256 => continue,
            Some(_) => return Err(DomainError::TargetPathExists),
        }
        let identity = scene_asset_restore_identity(
            workspace_id,
            version_id,
            drawing_rollback_moment_id,
            &delete_moment_id,
        );
        let restore_moment_id = scene_asset_restore_moment_id(
            workspace_id,
            version_id,
            drawing_rollback_moment_id,
            &delete_moment_id,
        );
        // The retained delete moment owns the old object id. The compensating
        // head needs a new stable id because object ids are globally unique.
        let restore_object_id = format!(
            "scene-asset-rollback-object-{}",
            hex_sha256(format!("{identity}\0{path}").as_bytes())
        );
        dohc_engine_domain::write_binary_file_in_tx(
            tx,
            &dohc_engine_domain::WriteBinaryFile {
                workspace_id: workspace_id.to_owned(),
                version_id: version_id.to_owned(),
                object_id: restore_object_id,
                path: path.clone(),
                binary_sha256: sha256.clone(),
                moment_id: restore_moment_id.clone(),
                metadata_origin: "ydoc".to_owned(),
                metadata_summary: Some("Restored drawing asset".to_owned()),
                metadata_correlation_id: Some(drawing_rollback_moment_id.to_owned()),
                author_json: author_json.map(str::to_owned),
                materialize: version_is_active.then_some(Preimage::Absent),
                now_ms: recorded_at_ms,
            },
        )?;
        journal_moment_outbound_in_tx(tx, workspace_id, &restore_moment_id, false)?;
        let job_id = binary_write_job_id(&restore_moment_id);
        let materializes: bool = tx
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM materialization_jobs WHERE job_id = ?1)",
                [&job_id],
                |row| row.get(0),
            )
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
        if materializes {
            jobs.push(job_id);
        }
    }
    Ok(jobs)
}

fn materialize_restored_scene_assets(
    store: &EngineStore,
    root_dir: &std::path::Path,
    workspace_id: &str,
    job_ids: &[String],
    self_writes: &dyn SelfWriteRecorder,
    faults: &dyn FaultInjector,
) -> PostCommitMaterializeOutcome {
    let mut outcome = PostCommitMaterializeOutcome::Applied;
    for job_id in job_ids {
        let Some(job) = store.load_materialization_job(job_id).ok().flatten() else {
            outcome = PostCommitMaterializeOutcome::Error;
            continue;
        };
        let current = match job.status {
            JobStatus::Complete => PostCommitMaterializeOutcome::Applied,
            JobStatus::Pending => {
                materialize_pending_job(
                    store,
                    root_dir,
                    workspace_id,
                    &job,
                    self_writes,
                    job.created_at_ms,
                    faults,
                    None,
                )
                .1
            }
            JobStatus::Conflict | JobStatus::Cancelled => PostCommitMaterializeOutcome::Conflict,
        };
        outcome = worse_materialize_outcome(outcome, current);
    }
    outcome
}

fn restored_scene_asset_jobs_on_store(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    drawing_delete_moment_id: &str,
    rollback_moment_id: &str,
) -> Result<Vec<String>, DomainError> {
    store.read_with(|conn| {
        let mut statement = conn
            .prepare(
                "SELECT moment_id,object_id,path,after_binary_sha256 FROM moments WHERE workspace_id=?1 \
                 AND version_id=?2 AND object_id LIKE 'scene-asset-rollback-object-%' \
                 AND operation='write' AND after_content_kind='binary' \
                 AND metadata_origin='ydoc' AND metadata_correlation_id=?3 ORDER BY path",
            )
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
        let rows = statement
            .query_map(
                params![workspace_id, version_id, rollback_moment_id],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
        let restores = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
        let mut jobs = Vec::with_capacity(restores.len());
        for (actual_restore_moment_id, actual_restore_object_id, path, sha256) in restores {
            let delete_moment_id = dohc_engine_collab::scene_asset_delete_moment_id(
                workspace_id,
                version_id,
                drawing_delete_moment_id,
                &path,
            );
            let restore_moment_id = scene_asset_restore_moment_id(
                workspace_id,
                version_id,
                rollback_moment_id,
                &delete_moment_id,
            );
            let identity = scene_asset_restore_identity(
                workspace_id,
                version_id,
                rollback_moment_id,
                &delete_moment_id,
            );
            let restore_object_id = format!(
                "scene-asset-rollback-object-{}",
                hex_sha256(format!("{identity}\0{path}").as_bytes())
            );
            if actual_restore_moment_id != restore_moment_id
                || actual_restore_object_id != restore_object_id
            {
                continue;
            }
            let job_id = binary_write_job_id(&restore_moment_id);
            let exists: bool = conn
                .query_row(
                    "SELECT EXISTS (SELECT 1 FROM moments m \
                     JOIN materialization_jobs j ON j.workspace_id = m.workspace_id \
                       AND j.job_id = ?7 \
                     WHERE m.workspace_id = ?1 AND m.version_id = ?2 \
                       AND m.moment_id = ?3 AND m.metadata_correlation_id = ?4 \
                       AND m.operation = 'write' AND m.after_content_kind = 'binary' \
                       AND m.metadata_origin = 'ydoc' AND m.path = ?5 \
                       AND m.after_binary_sha256 = ?6 AND j.operation = 'write' \
                       AND j.target_path = ?5 AND j.content_sha256 = ?6)",
                    params![
                        workspace_id,
                        version_id,
                        restore_moment_id,
                        rollback_moment_id,
                        path,
                        sha256,
                        job_id
                    ],
                    |row| row.get(0),
                )
                .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
            if exists {
                jobs.push(job_id);
            }
        }
        jobs.sort();
        Ok(jobs)
    })
}

fn versioned_text_merge_on_store(
    store: &mut EngineStore,
    input: &MergeTextFileFromVersion,
    root_dir: &std::path::Path,
    self_writes: &dyn SelfWriteRecorder,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<MergeExecutionResult, RuntimeError> {
    super::store_root::check_root()?;
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    let target_is_active = VersionedTextStore::new(store)
        .get_active_version(&input.workspace_id)
        .map_err(RuntimeError::from)?
        .version_id
        == input.target_version_id;
    let result = VersionedTextStore::new(store)
        .merge_text_file_from_version_with(input, faults, |tx, result| {
            match result {
                MergeTextFileResult::Write { write, .. } => {
                    if !write.deduped {
                        // A merge replays changes made on another version,
                        // which claimed when they were made: it indexes the
                        // record and claims nothing.
                        dohc_engine_sync::reconcile_local_head_in_tx(
                            tx,
                            &input.workspace_id,
                            &input.target_version_id,
                            &write.object.object_id,
                            dohc_engine_sync::ResultingHead::Text {
                                path: &write.snapshot.path,
                                text: &write.snapshot.text,
                            },
                            None,
                            None,
                            Some(write.moment.moment_id.as_str()),
                            input.now_ms,
                        )
                        .map_err(map_fold_error)?;
                    }
                    upsert_file_search_index(
                        tx,
                        root_dir,
                        &input.workspace_id,
                        &input.target_version_id,
                        &write.object.object_id,
                        &write.snapshot.path,
                        &write.snapshot.text,
                    )
                    .map_err(search_domain)?;
                }
                MergeTextFileResult::Delete { delete, .. } => {
                    delete_file_search_index(
                        tx,
                        &input.workspace_id,
                        &input.target_version_id,
                        &delete.object.object_id,
                    )
                    .map_err(search_domain)?;
                    if !delete.deduped {
                        dohc_engine_sync::reconcile_local_resulting_head_in_tx(
                            tx,
                            &input.workspace_id,
                            &input.target_version_id,
                            &delete.object.object_id,
                            dohc_engine_sync::ResultingHead::BinaryOrAbsent,
                            None,
                            None,
                            input.now_ms,
                        )
                        .map_err(map_fold_error)?;
                    }
                }
                // A fast-forwarded binary head needs no index work: the file
                // search reader drops any candidate whose live head is binary
                // (`search::query::live_head_is_binary`), so the text this path
                // used to hold is already unreachable.
                MergeTextFileResult::BinaryWrite { write, .. } => {
                    if !write.deduped {
                        dohc_engine_sync::reconcile_local_resulting_head_in_tx(
                            tx,
                            &input.workspace_id,
                            &input.target_version_id,
                            &write.object.object_id,
                            dohc_engine_sync::ResultingHead::BinaryOrAbsent,
                            None,
                            None,
                            input.now_ms,
                        )
                        .map_err(map_fold_error)?;
                    }
                }
                MergeTextFileResult::Unchanged { .. } | MergeTextFileResult::Conflict { .. } => {}
            }
            let Some((moment_id, deduped)) = merge_moment_outbound_identity(result) else {
                return Ok(());
            };
            journal_moment_outbound_in_tx(tx, &input.workspace_id, moment_id, deduped)?;
            Ok(())
        })
        .map_err(RuntimeError::from)?;
    let Some((moment_id, deduped)) = merge_moment_outbound_identity(&result) else {
        return Ok(MergeExecutionResult {
            merge: result,
            materialize_enqueued: false,
            materialized: false,
            materialize_outcome: PostCommitMaterializeOutcome::Skipped,
        });
    };
    if !target_is_active {
        return Ok(MergeExecutionResult {
            merge: result,
            materialize_enqueued: false,
            materialized: false,
            materialize_outcome: PostCommitMaterializeOutcome::Skipped,
        });
    }

    let job_id = match &result {
        MergeTextFileResult::BinaryWrite { .. } => binary_write_job_id(moment_id),
        _ => format!("merge-mat_{moment_id}"),
    };
    let job = match store.load_materialization_job(&job_id) {
        Ok(Some(job)) => job,
        Ok(None) if deduped => {
            return Ok(MergeExecutionResult {
                merge: result,
                materialize_enqueued: false,
                materialized: false,
                materialize_outcome: PostCommitMaterializeOutcome::Skipped,
            });
        }
        Ok(None) => {
            return Ok(MergeExecutionResult {
                merge: result,
                materialize_enqueued: true,
                materialized: false,
                materialize_outcome: PostCommitMaterializeOutcome::Error,
            });
        }
        Err(error) => {
            eprintln!(
                "engine: merge committed but loading its materialization job failed: {error}"
            );
            return Ok(MergeExecutionResult {
                merge: result,
                materialize_enqueued: !deduped,
                materialized: false,
                materialize_outcome: PostCommitMaterializeOutcome::Error,
            });
        }
    };
    if deduped && job.status != JobStatus::Pending {
        return Ok(MergeExecutionResult {
            merge: result,
            materialize_enqueued: false,
            materialized: false,
            materialize_outcome: PostCommitMaterializeOutcome::Skipped,
        });
    }
    let (materialized, materialize_outcome) = materialize_pending_job(
        store,
        root_dir,
        &input.workspace_id,
        &job,
        self_writes,
        input.now_ms,
        faults,
        None,
    );
    Ok(MergeExecutionResult {
        merge: result,
        materialize_enqueued: !deduped,
        materialized,
        materialize_outcome,
    })
}

fn merge_moment_outbound_identity(result: &MergeTextFileResult) -> Option<(&str, bool)> {
    match result {
        MergeTextFileResult::Write { write, .. } => {
            Some((write.moment.moment_id.as_str(), write.deduped))
        }
        MergeTextFileResult::BinaryWrite { write, .. } => {
            Some((write.moment.moment_id.as_str(), write.deduped))
        }
        MergeTextFileResult::Delete { delete, .. } => {
            Some((delete.moment.moment_id.as_str(), delete.deduped))
        }
        MergeTextFileResult::Unchanged { .. } | MergeTextFileResult::Conflict { .. } => None,
    }
}

fn conflict_open_on_store(
    store: &mut EngineStore,
    conflict: &TextConflict,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<bool, RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    let outcome = store.write_with(faults, |tx| {
        let inserted = insert_text_conflict_if_absent(tx, conflict)?;
        Ok::<_, dohc_engine_domain::DomainError>(inserted)
    })?;
    match outcome {
        TxnOutcome::Committed(inserted) => Ok(inserted),
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

fn conflict_resolve_on_store(
    store: &mut EngineStore,
    input: &ResolveTextConflict,
    review_id: Option<&str>,
    root_dir: Option<&std::path::Path>,
    leases: &LeaseRegistry,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<ResolveTextConflictResult, RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    let mut automation_claims = Vec::new();
    let still_shows = |tx: &rusqlite::Transaction<'_>, conflict: &mut TextConflict, id: &str| {
        answer_review_in_tx(tx, conflict, id, input.now_ms)
            .map_err(map_fold_error)?
            .then_some(())
            .ok_or(DomainError::ConflictStaleTarget)
    };
    let mut result = VersionedTextStore::new(store)
        .resolve_reviewed_text_conflict_with(
            input,
            review_id.map(|id| (id, &still_shows as &dohc_engine_domain::ReviewedAnswer<'_>)),
            faults,
            |tx, conflict, _live| {
                let prepared = dohc_engine_sync::prepare_local_conflict_resolve_v1_in_tx(
                    tx,
                    input,
                    conflict,
                    review_id.is_some(),
                )
                .map_err(map_fold_error)?;
                prepared
                    .ensure_no_live_ydoc_session(leases)
                    .map_err(map_fold_error)?;
                Ok(prepared)
            },
            |tx, result, plan| {
                if let Some(delete) = result.delete.as_ref() {
                    delete_file_search_index(
                        tx,
                        &input.workspace_id,
                        &delete.before.version_id,
                        &delete.object.object_id,
                    )
                    .map_err(search_domain)?;
                }
                if let Some(write) = result.write.as_ref()
                    && let Some(root_dir) = root_dir
                {
                    upsert_file_search_index(
                        tx,
                        root_dir,
                        &input.workspace_id,
                        &write.snapshot.version_id,
                        &write.snapshot.object_id,
                        &write.snapshot.path,
                        &write.snapshot.text,
                    )
                    .map_err(search_domain)?;
                }
                if let Some(facts) =
                    dohc_engine_sync::commit_local_conflict_resolve_v1_in_tx(tx, &plan, result)
                        .map_err(map_fold_error)?
                {
                    automation_claims = dohc_engine_domain::claim_automation_triggers_in_tx(
                        tx,
                        &input.workspace_id,
                        &facts,
                        result.conflict.updated_at_ms,
                    )?;
                }
                Ok(())
            },
        )
        .map_err(RuntimeError::from)?;
    if let Some(write) = result.write.as_mut() {
        write.automation_claims = automation_claims;
    }
    Ok(result)
}

fn place_resolution(
    store: &EngineStore,
    root: &std::path::Path,
    workspace_id: &str,
    waiting: HashSet<String>,
    self_writes: &dyn SelfWriteRecorder,
    now_ms: i64,
    faults: &dyn FaultInjector,
) -> bool {
    let Ok(pending) = store.list_pending_materialization_jobs() else {
        return false;
    };
    let mut queued: Vec<_> = pending
        .into_iter()
        .filter(|job| !waiting.contains(&job.job_id))
        .collect();
    queued.sort_by_key(|job| job.operation != MaterializationOperation::Delete);
    queued
        .iter()
        .filter(|job| {
            !materialize_expected_job(
                store,
                root,
                workspace_id,
                &job.job_id,
                self_writes,
                now_ms,
                faults,
                None,
            )
        })
        .count()
        == 0
}

/// Map a resolution-fold failure into the resolving transaction's error
/// domain: payload-shaped refusals stay refusals, storage stays storage.
fn map_fold_error(error: dohc_engine_sync::SyncError) -> dohc_engine_domain::DomainError {
    match error {
        dohc_engine_sync::SyncError::LiveDocumentBindingActive => {
            dohc_engine_domain::DomainError::LiveDocumentBindingActive
        }
        dohc_engine_sync::SyncError::SyncedDeletionRevivalRefused => {
            dohc_engine_domain::DomainError::SyncedDeletionRevivalRefused
        }
        dohc_engine_sync::SyncError::InvalidInput { reason } => {
            dohc_engine_domain::DomainError::InvalidInput { reason }
        }
        dohc_engine_sync::SyncError::InputTooLarge {
            constraint,
            limit_bytes,
            observed_bytes,
        } => dohc_engine_domain::DomainError::PayloadTooLarge {
            constraint,
            limit_bytes,
            observed_bytes,
        },
        // The fold's size refusal carries its measurements; wrapping it as
        // state-corrupt would throw them away and misreport a bounded input
        // as corruption.
        dohc_engine_sync::SyncError::BlobTooLarge {
            constraint,
            limit_bytes,
            observed_bytes,
        } => dohc_engine_domain::DomainError::PayloadTooLarge {
            constraint,
            limit_bytes,
            observed_bytes,
        },
        dohc_engine_sync::SyncError::Storage(storage) => {
            dohc_engine_domain::DomainError::Storage(storage)
        }
        dohc_engine_sync::SyncError::RetryableState {
            reason: "ydoc-lineage-path-changed" | "ydoc-resulting-head-pending",
        } => dohc_engine_domain::DomainError::ConflictStaleTarget,
        dohc_engine_sync::SyncError::RetryableState { reason } => {
            dohc_engine_domain::DomainError::InvalidInput { reason }
        }
        other => dohc_engine_domain::DomainError::Storage(
            dohc_engine_storage::StorageError::corrupt_public(other),
        ),
    }
}

#[cfg(test)]
mod doc_cache_reset_tests {
    use super::*;
    use dohc_engine_storage::NoFaults;
    use dohc_engine_testkit::ScratchDir;

    #[test]
    fn an_unacknowledged_creation_cannot_be_discarded() {
        let scratch = ScratchDir::new().unwrap();
        let mut store =
            EngineStore::open(&dohc_engine_testkit::engine_db_path(&scratch).unwrap(), 1).unwrap();
        ensure_mutation_version_on_store(&mut store, "workspace", "main", 1, &NoFaults).unwrap();
        VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "workspace".into(),
                    version_id: "main".into(),
                    object_id: "document".into(),
                    path: "record.md".into(),
                    text: "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\n".into(),
                    moment_id: "creation".into(),
                    metadata_origin: "user".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        store.write_with(&NoFaults, |tx| {
            tx.execute("INSERT INTO share_direct_write_plan (workspace_id,share_id,ordinal,submit_id,changes_json,objects_json) \
                VALUES ('workspace','share',0,'same-submit','[]','[[\"document\",1]]')", [])
                .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        }).unwrap();
        let delete = DeleteTextFile {
            workspace_id: "workspace".into(),
            version_id: "main".into(),
            path: "record.md".into(),
            moment_id: "discard".into(),
            request_id: None,
            metadata_origin: "user".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 3,
        };
        let result = versioned_text_delete_on_store(
            &mut store,
            &delete,
            None,
            None,
            None,
            false,
            &scratch,
            &(),
            &NoFaults,
            &CancellationToken::new(),
        );
        assert!(matches!(
            result,
            Err(RuntimeError::Domain(DomainError::InvalidInput {
                reason: "record-delivery-unknown"
            }))
        ));
        let head: String = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT latest_moment_id FROM snapshots \
            WHERE workspace_id='workspace' AND version_id='main' AND path='record.md'",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert_eq!(head, "creation");
    }

    fn checked_delete_fixture(binary: bool) -> (ScratchDir, EngineStore, DeleteTextFile, String) {
        let bytes = if binary {
            b"\0recipient bytes".as_slice()
        } else {
            b"recipient text\n".as_slice()
        };
        checked_delete_fixture_with_bytes(binary, bytes)
    }

    fn checked_delete_fixture_with_bytes(
        binary: bool,
        bytes: &[u8],
    ) -> (ScratchDir, EngineStore, DeleteTextFile, String) {
        let scratch = ScratchDir::new().unwrap();
        let mut store =
            EngineStore::open(&dohc_engine_testkit::engine_db_path(&scratch).unwrap(), 1).unwrap();
        ensure_mutation_version_on_store(&mut store, "workspace", "main", 1, &NoFaults).unwrap();
        std::fs::write(scratch.join("record.md"), bytes).unwrap();
        if binary {
            VersionedTextStore::new(&mut store)
                .write_binary(
                    &WriteBinary {
                        workspace_id: "workspace".into(),
                        version_id: "main".into(),
                        object_id: "document".into(),
                        path: "record.md".into(),
                        bytes: bytes.to_vec(),
                        moment_id: "creation".into(),
                        metadata_origin: "api".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .unwrap();
        } else {
            VersionedTextStore::new(&mut store)
                .write_text(
                    &WriteText {
                        workspace_id: "workspace".into(),
                        version_id: "main".into(),
                        object_id: "document".into(),
                        path: "record.md".into(),
                        text: String::from_utf8(bytes.to_vec()).unwrap(),
                        moment_id: "creation".into(),
                        metadata_origin: "api".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .unwrap();
            let key = DocKey::new("workspace", "main", "document").unwrap();
            dohc_engine_collab::record_local_update(
                &mut store,
                &mut WriterDocCache::new(),
                &key,
                &dohc_engine_collab::Ydoc::wire().plaintext_insert(0, "recipient text\n"),
                dohc_engine_collab::LocalAppend {
                    marker: Some(dohc_engine_collab::MarkerCreation {
                        path: Some("record.md"),
                        content_kind: dohc_engine_collab::ContentKind::Plaintext,
                        regime: dohc_engine_collab::Regime::LocalOnly,
                    }),
                    ensure_parent_row: true,
                    ..Default::default()
                },
                &NoFaults,
                2,
                |_tx, _outcome, _sha| Ok(()),
            )
            .unwrap();
            store
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "UPDATE ydoc_docs SET settled_update_seq=head_update_seq",
                        [],
                    )
                    .map_err(StorageError::persist_public)
                })
                .unwrap();
        }
        // The domain write may enqueue the initial projection; it is unrelated
        // to the checked deletion under test.
        store
            .write_with(&NoFaults, |tx| {
                tx.execute("DELETE FROM materialization_jobs", [])
                    .map_err(StorageError::persist_public)
            })
            .unwrap();
        store
            .read_with(|conn| {
                upsert_file_search_index(
                    conn,
                    &scratch,
                    "workspace",
                    "main",
                    "document",
                    "record.md",
                    "recipient searchable text",
                )
            })
            .unwrap();
        let input = DeleteTextFile {
            workspace_id: "workspace".into(),
            version_id: "main".into(),
            path: "record.md".into(),
            moment_id: "restore-delete".into(),
            request_id: Some("restore-request".into()),
            metadata_origin: "restore".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 3,
        };
        (scratch, store, input, hex_sha256(bytes))
    }

    fn checked_delete_state(store: &EngineStore) -> Vec<Vec<Vec<rusqlite::types::Value>>> {
        store
            .read_with(|conn| {
                [
                    "moments",
                    "replication_log",
                    "replication_pending_conflict_bundles",
                    "replication_pending_conflict_ops",
                    "replication_pending_conflict_moments",
                    "snapshots",
                    "path_aliases",
                    "ydoc_docs",
                    "ydoc_updates",
                    "collection_field_history",
                    "automation_claims",
                    "materialization_jobs",
                    "engine_requests",
                    "engine_search_files_fts",
                ]
                .into_iter()
                .map(|table| {
                    let mut statement =
                        conn.prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))?;
                    let columns = statement.column_count();
                    statement
                        .query_map([], |row| {
                            (0..columns)
                                .map(|i| row.get(i))
                                .collect::<Result<Vec<rusqlite::types::Value>, _>>()
                        })?
                        .collect::<Result<Vec<_>, _>>()
                })
                .collect::<Result<Vec<_>, _>>()
            })
            .unwrap()
    }

    #[test]
    fn conditional_restore_delete_crash_replay_finishes_or_discards_text_and_binary() {
        struct Crash(FaultPoint);
        impl FaultInjector for Crash {
            fn poll(&self, point: FaultPoint) -> FaultAction {
                if point == self.0 {
                    FaultAction::Crash
                } else {
                    FaultAction::Continue
                }
            }
        }
        for binary in [false, true] {
            for changed in [false, true] {
                for point in [
                    FaultPoint::StorageAfterCommitBeforeAck,
                    FaultPoint::MaterializeAfterRenameBeforeComplete,
                ] {
                    // A changed pre-publication file exercises Conflict replay. A crash
                    // after staging exercises Applied recovery with an absent path.
                    if changed
                        && !matches!(
                            point,
                            FaultPoint::StorageAfterCommitBeforeAck
                                | FaultPoint::MaterializeAfterJobCommit
                        )
                    {
                        continue;
                    }
                    let (root, mut store, input, expected) = checked_delete_fixture(binary);
                    let before = checked_delete_state(&store);
                    assert!(matches!(
                        checked_delete_on_store(
                            &mut store,
                            &input,
                            Some("document"),
                            &expected,
                            None,
                            &root,
                            &(),
                            &Crash(point)
                        ),
                        Err(RuntimeError::OperationCrashed)
                    ));
                    // Disk may already be absent, but nothing confirmed it.
                    assert!(
                        !publication_applied_on_store(
                            &store,
                            "workspace",
                            "restore-request",
                            "restore-delete"
                        )
                        .unwrap()
                    );
                    if changed {
                        std::fs::write(root.join("record.md"), "Owner text KEEP").unwrap();
                    }
                    drop(store);
                    let mut store =
                        EngineStore::open(&dohc_engine_testkit::engine_db_path(&root).unwrap(), 4)
                            .unwrap();
                    super::super::materialization::replay_pending_materializations(
                        &mut store,
                        &root,
                        super::super::materialization::MaterializationReplayScope {
                            holds: None,
                            workspace_id: "workspace",
                            self_writes: None,
                            progress: None,
                            file_outcomes_settled: false,
                            released_hold_paths: None,
                            planned_against_active_heads: false,
                        },
                        4,
                        &NoFaults,
                        None,
                        false,
                    )
                    .unwrap();
                    let before_disk = matches!(
                        point,
                        FaultPoint::StorageAfterCommitBeforeAck
                            | FaultPoint::MaterializeAfterJobCommit
                    );
                    let applied = publication_applied_on_store(
                        &store,
                        "workspace",
                        "restore-request",
                        "restore-delete",
                    )
                    .unwrap();
                    assert_eq!(applied, !changed && !before_disk);
                    if changed || before_disk {
                        assert_eq!(checked_delete_state(&store), before);
                        assert_eq!(
                            std::fs::read(root.join("record.md"))
                                .map(|bytes| hex_sha256(&bytes))
                                .unwrap(),
                            if changed {
                                hex_sha256(b"Owner text KEEP")
                            } else {
                                expected.clone()
                            }
                        );
                    } else {
                        assert!(!root.join("record.md").exists());
                        let deleted: i64 = store
                            .read_with(|c| {
                                c.query_row(
                                    "SELECT count(*) FROM moments WHERE operation='delete'",
                                    [],
                                    |r| r.get(0),
                                )
                            })
                            .unwrap();
                        assert_eq!(deleted, 1);
                        assert!(
                            checked_delete_on_store(
                                &mut store,
                                &input,
                                Some("document"),
                                &expected,
                                None,
                                &root,
                                &(),
                                &NoFaults
                            )
                            .unwrap()
                            .deduped
                        );
                    }
                    assert!(
                        store
                            .load_materialization_job("restore-delete-mat_restore-delete")
                            .unwrap()
                            .is_none()
                    );
                }
            }
        }
    }
}

#[cfg(test)]
mod owned_page_delete_tests {
    use super::*;
    use dohc_engine_storage::{NoFaults, hex_sha256};
    use dohc_engine_testkit::ScratchDir;

    fn page(store: &mut EngineStore, root: &std::path::Path, path: &str, object: &str) {
        VersionedTextStore::new(store)
            .write_text(
                &WriteText {
                    workspace_id: "workspace".into(),
                    version_id: "main".into(),
                    object_id: object.into(),
                    path: path.into(),
                    text: "Owned\n".into(),
                    moment_id: format!("{object}-write"),
                    metadata_origin: "user".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 2,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        std::fs::write(root.join(path), "Owned\n").unwrap();
    }

    fn bind(store: &mut EngineStore, object: &str) {
        let claim = store.put_binary_blob(b"lineage").unwrap();
        store.write_with(&NoFaults, |tx| {
            tx.execute("INSERT INTO ydoc_owner_bindings VALUES('workspace','main',?1,?2,'{}','relay',1,0,0,?2,100,100)", params![object, claim])
                .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        }).unwrap();
    }

    fn delete(
        store: &mut EngineStore,
        root: &std::path::Path,
        path: &str,
        expected_sha256: Option<&str>,
        confirm_absent: bool,
    ) -> Result<DeleteResult, RuntimeError> {
        let input = DeleteTextFile {
            workspace_id: "workspace".into(),
            version_id: "main".into(),
            path: path.into(),
            moment_id: format!("delete-{path}-{}", expected_sha256.is_some()),
            request_id: None,
            metadata_origin: "user".into(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms: 3,
        };
        versioned_text_delete_on_store(
            store,
            &input,
            None,
            expected_sha256,
            None,
            confirm_absent,
            root,
            &(),
            &NoFaults,
            &CancellationToken::new(),
        )
    }

    fn head(store: &EngineStore, path: &str) -> bool {
        store
            .read_with(|conn| conn.query_row("SELECT EXISTS(SELECT 1 FROM snapshots WHERE workspace_id='workspace' AND path=?1)", [path], |r| r.get(0)))
            .unwrap()
    }

    /// A delete of a page this computer owns live is refused before anything
    /// changes: plain, checked, or recording a file already gone from disk.
    /// An unbound page deletes, and once Stop releases the binding so does the page.
    #[test]
    fn an_owned_page_refuses_its_delete_even_when_its_file_is_gone() {
        let scratch = ScratchDir::new().unwrap();
        let root = scratch.path();
        let mut store =
            EngineStore::open(&dohc_engine_testkit::engine_db_path(&scratch).unwrap(), 1).unwrap();
        ensure_mutation_version_on_store(&mut store, "workspace", "main", 1, &NoFaults).unwrap();
        page(&mut store, root, "a.md", "a");
        page(&mut store, root, "gone.md", "gone");
        page(&mut store, root, "plain.md", "plain");
        bind(&mut store, "a");
        bind(&mut store, "gone");
        for expected in [None, Some(hex_sha256(b"Owned\n"))] {
            let error = delete(&mut store, root, "a.md", expected.as_deref(), false).unwrap_err();
            assert!(
                matches!(error, RuntimeError::Domain(DomainError::LivePageOwned)),
                "{expected:?}: {error:?}"
            );
            assert!(head(&store, "a.md"));
            assert_eq!(
                std::fs::read_to_string(root.join("a.md")).unwrap(),
                "Owned\n"
            );
        }
        std::fs::remove_file(root.join("gone.md")).unwrap();
        let error = delete(&mut store, root, "gone.md", None, true).unwrap_err();
        assert!(
            matches!(error, RuntimeError::Domain(DomainError::LivePageOwned)),
            "{error:?}"
        );
        assert!(head(&store, "gone.md"));
        std::fs::remove_file(root.join("plain.md")).unwrap();
        delete(&mut store, root, "plain.md", None, true).unwrap();
        assert!(!head(&store, "plain.md"));
        store
            .write_with(&NoFaults, |tx| {
                tx.execute("DELETE FROM ydoc_owner_bindings WHERE object_id='a'", [])
                    .map_err(StorageError::persist_public)?;
                Ok::<_, StorageError>(())
            })
            .unwrap();
        delete(&mut store, root, "a.md", None, false).unwrap();
        assert!(!head(&store, "a.md"));
    }

    #[test]
    fn path_clear_since_refuses_foreign_activity_after_watermark_even_with_clock_skew() {
        let scratch = ScratchDir::new().unwrap();
        let root = scratch.path();
        let mut store =
            EngineStore::open(&dohc_engine_testkit::engine_db_path(&scratch).unwrap(), 1).unwrap();
        ensure_mutation_version_on_store(&mut store, "workspace", "main", 1, &NoFaults).unwrap();
        let initial = versioned_text_write_with_publication_on_store(
            &mut store,
            &WriteText {
                workspace_id: "workspace".into(),
                version_id: "main".into(),
                object_id: "obj-orig".into(),
                path: "notes/raced.md".into(),
                text: "Original\n".into(),
                moment_id: "m-orig-1".into(),
                request_id: Some("req-orig-1".into()),
                metadata_origin: "local-file".into(),
                metadata_summary: Some("Create".into()),
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 1_000,
            },
            Some(root),
            None,
            None,
            None,
            &NoFaults,
            &CancellationToken::new(),
        )
        .unwrap();
        let deleted = versioned_text_delete_on_store(
            &mut store,
            &DeleteTextFile {
                workspace_id: "workspace".into(),
                version_id: "main".into(),
                path: "notes/raced.md".into(),
                moment_id: "m-orig-del".into(),
                request_id: Some("req-orig-del".into()),
                metadata_origin: "local-file".into(),
                metadata_summary: Some("Delete".into()),
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 2_000,
            },
            None,
            None,
            None,
            false,
            root,
            &(),
            &NoFaults,
            &CancellationToken::new(),
        )
        .unwrap();
        let watermark = deleted.moment.moment_order - 1;
        // Another object is created and deleted at the same path with an earlier wall-clock
        // timestamp and different casing.
        versioned_text_write_with_publication_on_store(
            &mut store,
            &WriteText {
                workspace_id: "workspace".into(),
                version_id: "main".into(),
                object_id: "obj-other".into(),
                path: "notes/Raced.md".into(),
                text: "Interloper\n".into(),
                moment_id: "m-other-1".into(),
                request_id: Some("req-other-1".into()),
                metadata_origin: "local-file".into(),
                metadata_summary: Some("Create other".into()),
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 500,
            },
            Some(root),
            None,
            None,
            None,
            &NoFaults,
            &CancellationToken::new(),
        )
        .unwrap();
        versioned_text_delete_on_store(
            &mut store,
            &DeleteTextFile {
                workspace_id: "workspace".into(),
                version_id: "main".into(),
                path: "notes/Raced.md".into(),
                moment_id: "m-other-del".into(),
                request_id: Some("req-other-del".into()),
                metadata_origin: "local-file".into(),
                metadata_summary: Some("Delete other".into()),
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 600,
            },
            None,
            None,
            None,
            false,
            root,
            &(),
            &NoFaults,
            &CancellationToken::new(),
        )
        .unwrap();

        let err = versioned_text_write_with_publication_on_store(
            &mut store,
            &WriteText {
                workspace_id: "workspace".into(),
                version_id: "main".into(),
                object_id: initial.object.object_id.clone(),
                path: "notes/raced.md".into(),
                text: "Original\n".into(),
                moment_id: "m-restore-refused".into(),
                request_id: Some("req-restore-refused".into()),
                metadata_origin: "restore".into(),
                metadata_summary: Some("Restored notes/raced.md".into()),
                metadata_correlation_id: Some("restore-agent-run-test".into()),
                author_json: None,
                now_ms: 3_000,
            },
            Some(root),
            Some(&deleted.moment.moment_id),
            Some(&WriteConditions {
                create_only: true,
                expected_sha256: None,
                path_clear_since: Some(PathClearSince {
                    after_moment_order: watermark,
                    allowed_object_id: initial.object.object_id,
                    expected_head_moment_id: Some(deleted.moment.moment_id.clone()),
                }),
            }),
            None,
            &NoFaults,
            &CancellationToken::new(),
        )
        .unwrap_err();
        assert!(
            matches!(
                err,
                RuntimeError::Domain(DomainError::InvalidInput {
                    reason: "restore-path-collision"
                })
            ),
            "expected restore-path-collision, got {err:?}"
        );
    }
}
