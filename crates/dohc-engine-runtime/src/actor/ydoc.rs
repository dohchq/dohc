use super::ActorHandle;
use super::capture::{WorkspaceRootGuard, validate_workspace_root};
use super::journal::{journal_moment_outbound_in_tx, journal_owner_save_outbound_in_tx};
use super::materialization::{
    MaterializationReplayScope, SelfWriteRecorder, StoppedReplay, replay_materializations_in_order,
    replay_pending_materializations,
};
use super::search::search_domain;
use super::versions::ensure_mutation_version_on_store;
use crate::error::RuntimeError;
use crate::search::upsert_file_search_index;
use dohc_engine_collab::author_coverage::{self as settlement, Coverage, Settlement};
use dohc_engine_collab::markdown_write_obligations::{
    self as write_obligations, Kind as WriteObligationKind, Obligation as WriteObligation,
    SettleRetry,
};
use dohc_engine_collab::markdown_write_safety::{
    self, MarkdownConversionConsent, MarkdownWriteSafety,
};
use dohc_engine_collab::{
    AppendOutcome, CacheStats, CloseOutcome, CollabError, ContentKind, DocKey, LineageClaimStatus,
    OwnerDeliveryReceipt, OwnerOutboxAcknowledgeResult, OwnerOutboxAppendInput,
    OwnerOutboxAppendResult, OwnerOutboxError, OwnerOutboxQuarantineInput, OwnerOutboxRefusal,
    OwnerOutboxRetryInput, Projection, Regime, SceneAsset, WriterDocCache, Ydoc,
    acknowledge_owner_outbox, append_owner_outbox, encode_scene_asset_record,
    encode_scene_asset_records, import_portable_scene, prepare_owner_outbox_recovery_checkpoint,
    quarantine_owner_outbox, record_owner_outbox_refusal, retry_owner_outbox,
};
use dohc_engine_domain::{
    ChangeAttribution, DomainError, ProjectedWriteText, VersionedTextStore, WriteResult,
    collection_record_id_mismatch_in_tx, derive_capture_object_id, enqueue_write,
    is_collection_record_bound_in_tx, select_snapshot_by_path_in_tx,
    validate_addressable_plaintext_path, validate_plaintext_storable_path,
    write_projected_text_in_tx,
};
use dohc_engine_files::materialize::{PreparedTemps, materialize_one_prepared};
use dohc_engine_files::{
    DurabilityPolicy, JobOutcome, MaterializeError, MaterializeOptions, ProjectionTargetKind,
    ProjectionTargetState, StdBackoff, StdReplacer, materialize_one, probe_projection_target,
};
use dohc_engine_storage::{
    EngineStore, FaultInjector, JobStatus, NoFaults, Preimage, StorageError, TxnOutcome,
    hex_sha256, put_binary_blob,
};
use dohc_engine_sync::{SharingDeclined, ydoc_update_payload};
use rusqlite::{OptionalExtension, params};
use std::borrow::Cow;
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// Lightweight pre-lease probe returning only the resolved document identity
/// and current head presence without reconstructing the persisted Y.Doc.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YdocOpenProbe {
    pub key: DocKey,
    pub head_blob_sha256: Option<String>,
}

/// Actor-owned snapshot used to establish one daemon Y.Doc session without
/// exposing the store connection to the protocol layer.
#[derive(Debug)]
pub struct YdocOpenState {
    pub key: DocKey,
    pub content_kind: ContentKind,
    pub regime: Regime,
    pub initial_update: Vec<u8>,
    /// The text head's blob sha at open time (None for an absent head) —
    /// the session's settle preimage expectation until its first settle.
    pub head_blob_sha256: Option<String>,
    pub owner_seed_source: Option<dohc_engine_collab::owner_base_source::OwnerSeedSource>,
    pub lineage_existing: bool,
    /// The lineage existed before this open and holds updates its workspace
    /// file may not. False for a lineage this open created or seeded.
    pub unsettled: bool,
    pub lineage_claim_id: Option<String>,
    /// See [`dohc_engine_sync::lineage_originated_here`].
    pub lineage_originated_here: bool,
    pub restore_generation: Option<i64>,
    pub seed_content: Option<String>,
    /// The Yjs client the seed of `seed_content` must use. Present exactly
    /// when `seed_content` is; see [`dohc_engine_collab::seed_client_id`].
    pub seed_client_id: Option<u32>,
    /// The client a format-2 rich-document seed uses instead when its import
    /// keeps a link's short spelling; see
    /// [`dohc_engine_collab::reshaped_seed_client_id`].
    pub reshaped_seed_client_id: Option<u32>,
    /// The schema version the seed of `seed_content` is written in.
    pub seed_schema_version: u8,
    /// Where this open kept edits an old-format note held but its file never
    /// received, before the note opened again from that file.
    pub kept_edits_path: Option<String>,
    pub artifact_assets: Vec<ArtifactAssetDescriptor>,
    pub seed_materialization_jobs: Vec<String>,
    /// Record facts the open's deferred drain committed, in drain order. The
    /// service emits them post-commit; they never claim automation
    /// triggers — drained updates are synced, and ADR 0008 gives the claim to
    /// the origin device alone.
    pub record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
}

impl YdocOpenState {
    /// The format the client writes this note's first state in, when that is
    /// format 2: the seed of a recorded file, or the empty note a file starts
    /// as when it is opened before capture records it. One rule for both, so
    /// a note does not take its format from when capture got to its file.
    pub fn first_state_schema_version(&self) -> Option<u8> {
        let first_state = self.seed_client_id.is_some()
            || (self.head_blob_sha256.is_none() && !self.lineage_existing);
        (first_state && self.seed_schema_version == 2).then_some(2)
    }
}

pub type ArtifactAssetDescriptor = SceneAsset;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct YdocSeedMaterialization {
    pub materialized: bool,
    pub incomplete_jobs: usize,
    pub invalid_jobs: usize,
}

/// Actor-owned state returned when a live session refreshes its Y.Doc.
#[derive(Debug)]
pub struct YdocResyncState {
    pub head_blob_sha256: Option<String>,
    pub initial_update: Vec<u8>,
    pub lineage_claim_id: Option<String>,
    /// See [`dohc_engine_sync::lineage_originated_here`].
    pub lineage_originated_here: bool,
    pub recovered_paths: Vec<String>,
    pub artifact_assets: Vec<ArtifactAssetDescriptor>,
    /// Record facts the resync's deferred drain committed, in drain order.
    pub record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
}

/// Result of the single moment+snapshot+materialization settlement path.
#[derive(Debug)]
pub struct YdocSettlement {
    pub moment_id: String,
    pub path: String,
    /// The settled artifact content, or `None` when it exceeds the in-band
    /// response cap. The cap bounds the RESPONSE, never durability: the file
    /// is written to disk and the moment committed either way.
    pub content: Option<String>,
    pub sha256: String,
    /// Whether the file on disk actually received these bytes. `false` means
    /// the settle committed durably (marker, moment, snapshot) but
    /// materialization was blocked by containment, so the write is pending a
    /// retry and the artifact on disk is still the old one. Callers must not
    /// report the document as saved on a `false`.
    pub materialized: bool,
    /// The settled rich-document head changed an engine-owned collection
    /// record id and must run through ordinary collection reconciliation.
    pub collection_reconcile_required: bool,
    pub projection: Projection,
}

/// What one settle attempt resolved to on the store thread. A settle whose
/// deferred drain lands remote content cannot settle — the client's doc is
/// behind — but the drained updates' record facts are already committed and
/// their queue rows consumed, so they must cross the mailbox with the
/// refusal or no path ever emits them.
#[derive(Debug)]
pub enum YdocSettleOutcome {
    Settled(Box<YdocSettlement>),
    /// Remote edits drained under this session's lease: the caller reports
    /// `ydoc-remote-updates-pending` after emitting the drained facts.
    RemoteUpdatesPending {
        record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
    },
}

impl YdocSettleOutcome {
    /// The settlement, or `None` for the remote-updates-pending refusal.
    pub fn settled(self) -> Option<Box<YdocSettlement>> {
        match self {
            Self::Settled(settlement) => Some(settlement),
            Self::RemoteUpdatesPending { .. } => None,
        }
    }

    /// Collapse to the settlement for an engine-internal settle (collection
    /// adoption, relation cleanup). Those callers settle with
    /// `drain_deferred = false` — they have no event route for drained
    /// record facts — so the remote-updates-pending arm is defensive: it
    /// restores the refusal rather than silently dropping facts.
    pub(super) fn into_settlement_for_internal_caller(
        self,
    ) -> Result<YdocSettlement, RuntimeError> {
        match self {
            Self::Settled(settlement) => Ok(*settlement),
            Self::RemoteUpdatesPending { .. } => {
                Err(dohc_engine_domain::DomainError::InvalidInput {
                    reason: "ydoc-remote-updates-pending",
                }
                .into())
            }
        }
    }
}

/// A close's actor-side result: the collab close outcome (`None` when no
/// lineage existed) plus the record facts the close's deferred drain
/// committed, which the service emits post-commit.
#[derive(Debug)]
pub struct YdocCloseSessionOutcome {
    pub outcome: Option<CloseOutcome>,
    pub record_facts: Vec<dohc_engine_domain::CollectionRecordApplyFacts>,
}

/// The settled content as the response may carry it: `None` once past the
/// in-band cap, where the caller reads the artifact from disk instead.
fn inband_settled_content(content: String) -> Option<String> {
    (content.len() <= dohc_engine_domain::INBAND_CONTENT_CAP_BYTES).then_some(content)
}

/// Where a close writes the files its drain changed.
#[derive(Clone)]
pub struct YdocCloseMaterialization {
    pub root_dir: PathBuf,
    pub self_writes: Arc<dyn SelfWriteRecorder>,
}

impl ActorHandle {
    #[allow(clippy::too_many_arguments)]
    pub async fn owner_ydoc_stop(
        &self,
        workspace: String,
        path: Option<String>,
        binding: Option<dohc_engine_collab::LiveObjectBinding>,
        document: Option<dohc_engine_collab::owner_outbox::release::OwnerStopDocument>,
        accepted_cursor: Option<i64>,
        kept_snapshot: Option<String>,
        person_id: Option<String>,
        action: String,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<
        Result<Vec<dohc_engine_collab::owner_outbox::release::OwnerLiveStop>, OwnerOutboxError>,
        RuntimeError,
    > {
        self.run(move |store, cache| {
            use dohc_engine_collab::owner_outbox::release;
            if token.is_cancelled() {return Err(RuntimeError::Cancelled);}
            if action=="list" {return Ok(store.read_with(|conn|release::list_requested_in(conn,&workspace)));}
            let key=if let Some(b)=&binding {DocKey::new(&workspace,&b.main_version_id,&b.object_id)?}
            else if let Some(d)=&document {DocKey::new(&workspace,&d.main_version_id,&d.object_id)?}
            else {
                let path=path.as_ref().ok_or(RuntimeError::Cancelled)?;
                let found=store.read_with(|conn| {
                    let mut stmt=conn.prepare("SELECT main_version_id,object_id FROM ydoc_owner_bindings WHERE workspace_id=?1 AND json_extract(binding_json,'$.currentPath')=?2 AND main_version_id=(SELECT main_version_id FROM versioned_workspaces WHERE workspace_id=?1) UNION SELECT version_id,object_id FROM path_aliases WHERE workspace_id=?1 AND path=?2 AND version_id=(SELECT main_version_id FROM versioned_workspaces WHERE workspace_id=?1) UNION SELECT main_version_id,object_id FROM owner_live_stops WHERE workspace_id=?1 AND (json_extract(binding_json,'$.document.currentPath')=?2 OR json_extract(binding_json,'$.binding.currentPath')=?2) AND main_version_id=(SELECT main_version_id FROM versioned_workspaces WHERE workspace_id=?1) LIMIT 2").map_err(StorageError::corrupt_public)?;
                    let rows=stmt.query_map(params![workspace,path],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).map_err(StorageError::corrupt_public)?;
                    rows.collect::<Result<Vec<_>,_>>().map_err(StorageError::corrupt_public)
                })?;
                if found.len()>1 {return Ok(Err(OwnerOutboxError::StopConflict));}
                let Some((version,object))=found.into_iter().next() else {return Ok(Err(OwnerOutboxError::NotFound));};
                DocKey::new(&workspace,&version,&object)?
            };
            let preparations=cache.retirement_preparations();
            let outcome=store.write_with(faults.as_ref(),|tx|match action.as_str() {
                "request"|"requestRetired"=>release::request_in_tx(tx,&key,action=="request",now_ms).map(|row|vec![row]),
                "clear"=>release::clear_in_tx(tx,&key).map(|cleared|cleared.into_iter().collect()),
                "retired"=>release::retired_in_tx(tx,&key,now_ms).map(|()|vec![]),
                "release"=>{
                    let b=binding.as_ref().ok_or(OwnerOutboxError::StopConflict)?;
                    let person_id=person_id.as_deref().ok_or(OwnerOutboxError::InvalidInput("a release names its person"))?;
                    let ends=release::retired_by_relay_in(tx,&key)?;
                    let path:Option<String>=tx.query_row("SELECT path FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",params![workspace,key.version_id,key.object_id],|r|r.get(0)).optional().map_err(|_|OwnerOutboxError::Corrupt)?;
                    let path=path.as_deref().unwrap_or(&b.current_path);
                    let row=release::release_in_tx(tx,b,accepted_cursor,kept_snapshot.as_deref(),person_id,now_ms,|tx,update,actor,attribution,outcome| {
                        journal_recovery_append_in_tx(tx,&key,path,ContentKind::Richdoc,update,actor,attribution,&preparations,outcome,now_ms).map(|_|())
                    })?;
                    // A release that waits keeps its Stop and notice.
                    if ends && row.state=="released" {release::clear_in_tx(tx,&key)?;}
                    Ok(vec![row])
                },
                _=>Err(OwnerOutboxError::InvalidInput("invalid Stop action")),
            });
            if action=="release" && !matches!(&outcome,Ok(TxnOutcome::Committed(rows)) if rows.iter().all(|row|row.state=="requested")) {cache.remove(&key);}
            Ok(match outcome {Ok(TxnOutcome::Committed(rows))=>Ok(rows),Ok(TxnOutcome::Crashed{..})=>Err(OwnerOutboxError::Corrupt),Err(error)=>Err(error)})
        }).await
    }

    pub async fn owner_ydoc_prepare_enrollment(
        &self,
        binding: dohc_engine_collab::LiveObjectBinding,
        namespace: String,
        recovery: bool,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<
        Result<
            dohc_engine_collab::owner_outbox::enrollment::OwnerEnrollmentPreparation,
            OwnerOutboxError,
        >,
        RuntimeError,
    > {
        self.run(move |store, _cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(store.read_with(|conn| {
                dohc_engine_collab::owner_outbox::enrollment::prepare_in(
                    conn, &binding, &namespace, recovery,
                )
            }))
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn owner_ydoc_enroll(
        &self,
        workspace_id: String,
        input: dohc_engine_collab::owner_outbox::enrollment::OwnerEnrollmentInput,
        limits: dohc_engine_collab::OwnerOutboxLimits,
        now_ms: i64,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<
        Result<dohc_engine_collab::owner_outbox::draft::OwnerDraftDescriptor, OwnerOutboxError>,
        RuntimeError,
    > {
        self.run(move |store, cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            let key = DocKey::new(
                &input.binding.workspace_id,
                &input.binding.main_version_id,
                &input.binding.object_id,
            )?;
            cache.remove(&key);
            Ok(
                match store.write_with(&NoFaults, |tx| {
                    dohc_engine_collab::owner_outbox::enrollment::enroll_in_tx(
                        tx,
                        &workspace_id,
                        &input,
                        &limits,
                        now_ms,
                    )
                }) {
                    Ok(TxnOutcome::Committed(result)) => Ok(result),
                    Ok(TxnOutcome::Crashed { .. }) => Err(OwnerOutboxError::Corrupt),
                    Err(error) => Err(error),
                },
            )
        })
        .await
    }

    pub async fn owner_ydoc_draft_for_key(
        &self,
        key: DocKey,
        token: CancellationToken,
    ) -> Result<
        Result<
            Option<dohc_engine_collab::owner_outbox::draft::OwnerDraftDescriptor>,
            OwnerOutboxError,
        >,
        RuntimeError,
    > {
        self.run(move |store, _cache| {
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(store.read_with(|conn| {
                dohc_engine_collab::owner_outbox::draft::descriptor_for_key_in(conn, &key)
            }))
        })
        .await
    }

    pub async fn owner_ydoc_write_states(
        &self,
        workspace_id: String,
        writes: Vec<dohc_engine_collab::owner_outbox::draft::OwnerDraftWrite>,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<Result<Vec<String>, OwnerOutboxError>, RuntimeError> {
        self.run(move |store, _cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(store.read_with(|conn| {
                dohc_engine_collab::owner_outbox::draft::write_states_in(
                    conn,
                    &workspace_id,
                    &writes,
                )
            }))
        })
        .await
    }

    pub async fn owner_ydoc_list_restore_fenced(
        &self,
        workspace_id: String,
        after: Option<String>,
        limit: usize,
        token: CancellationToken,
    ) -> Result<
        Result<Vec<dohc_engine_collab::owner_outbox::OwnerOutboxRestoreFenced>, OwnerOutboxError>,
        RuntimeError,
    > {
        self.run(move |store, _cache| {
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(store.read_with(|conn| {
                dohc_engine_collab::owner_outbox::list_restore_fenced_in(
                    conn,
                    &workspace_id,
                    after.as_deref(),
                    limit,
                )
            }))
        })
        .await
    }

    pub async fn owner_ydoc_list_drafts(
        &self,
        workspace_id: String,
        after: Option<dohc_engine_collab::owner_outbox::draft::OwnerDraftCursor>,
        limit: usize,
        pending_only: bool,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<
        Result<
            Vec<dohc_engine_collab::owner_outbox::draft::OwnerDraftDescriptor>,
            OwnerOutboxError,
        >,
        RuntimeError,
    > {
        self.run(move |store, _cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(store.read_with(|conn| {
                dohc_engine_collab::owner_outbox::draft::list_drafts_in(
                    conn,
                    &workspace_id,
                    after.as_ref(),
                    limit,
                    pending_only,
                )
            }))
        })
        .await
    }

    pub async fn owner_ydoc_refuse_entry(
        &self,
        workspace_id: String,
        input: dohc_engine_collab::owner_outbox::OwnerOutboxRefuseInput,
        now_ms: i64,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<Result<dohc_engine_collab::LiveObjectBinding, OwnerOutboxError>, RuntimeError> {
        self.run(move |store, _cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(
                match store.write_with(&NoFaults, |tx| {
                    dohc_engine_collab::owner_outbox::refuse_entry_in_tx(
                        tx,
                        &workspace_id,
                        &input,
                        now_ms,
                    )
                }) {
                    Ok(TxnOutcome::Committed(binding)) => Ok(binding),
                    Ok(TxnOutcome::Crashed { .. }) => Err(OwnerOutboxError::Corrupt),
                    Err(error) => Err(error),
                },
            )
        })
        .await
    }

    pub async fn owner_ydoc_open_draft(
        &self,
        binding: dohc_engine_collab::LiveObjectBinding,
        revision: i64,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<
        Result<dohc_engine_collab::owner_outbox::draft::OwnerDraftSnapshot, OwnerOutboxError>,
        RuntimeError,
    > {
        self.run(move |store, cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(dohc_engine_collab::owner_outbox::draft::open_draft_cached(
                store, cache, &binding, revision,
            ))
        })
        .await
    }

    pub async fn owner_ydoc_append_draft(
        &self,
        workspace_id: String,
        input: dohc_engine_collab::owner_outbox::draft::OwnerDraftAppendInput,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<Result<OwnerOutboxAppendResult, OwnerOutboxError>, RuntimeError> {
        self.run(move |store, cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(
                dohc_engine_collab::owner_outbox::draft::append_draft_cached(
                    store,
                    cache,
                    &workspace_id,
                    input,
                    &NoFaults,
                ),
            )
        })
        .await
    }

    /// Main-owned authenticated feed only. A delivery ACK never calls this method.
    /// A room's save names `rows_through`, the position through which every room
    /// row is saved; the owner's screen then drops the room's rows through it.
    #[allow(clippy::too_many_arguments)]
    pub async fn owner_ydoc_apply_accepted(
        &self,
        workspace_id: String,
        input: dohc_engine_collab::owner_outbox::accepted::OwnerAcceptedFrameInput,
        rows_through: Option<i64>,
        now_ms: i64,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<
        Result<
            dohc_engine_collab::owner_outbox::accepted::OwnerAcceptedFrameResult,
            OwnerOutboxError,
        >,
        RuntimeError,
    > {
        self.owner_ydoc_apply_ordered(
            workspace_id,
            input,
            None,
            rows_through,
            now_ms,
            token,
            reservation,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn owner_ydoc_apply_initial_sync(
        &self,
        workspace_id: String,
        input: dohc_engine_collab::owner_outbox::accepted::OwnerAcceptedFrameInput,
        host_vector: Vec<u8>,
        now_ms: i64,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<
        Result<
            dohc_engine_collab::owner_outbox::accepted::OwnerAcceptedFrameResult,
            OwnerOutboxError,
        >,
        RuntimeError,
    > {
        self.owner_ydoc_apply_ordered(
            workspace_id,
            input,
            Some(host_vector),
            None,
            now_ms,
            token,
            reservation,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn owner_ydoc_apply_ordered(
        &self,
        workspace_id: String,
        input: dohc_engine_collab::owner_outbox::accepted::OwnerAcceptedFrameInput,
        host_vector: Option<Vec<u8>>,
        rows_through: Option<i64>,
        now_ms: i64,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<
        Result<
            dohc_engine_collab::owner_outbox::accepted::OwnerAcceptedFrameResult,
            OwnerOutboxError,
        >,
        RuntimeError,
    > {
        self.run(move |store, cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            let key = DocKey::new(
                &input.binding.workspace_id,
                &input.binding.main_version_id,
                &input.binding.object_id,
            )?;
            cache.remove(&key);
            let result = store.write_with(&NoFaults, |tx| {
                if let Some(vector) = &host_vector {
                    dohc_engine_collab::owner_outbox::accepted::apply_sync_in_tx(
                        tx,
                        &workspace_id,
                        &input,
                        vector,
                        now_ms,
                    )
                } else {
                    dohc_engine_collab::owner_outbox::accepted::apply_frame_in_tx(
                        tx,
                        &workspace_id,
                        &input,
                        now_ms,
                    )
                }
            });
            let result = match result {
                Ok(TxnOutcome::Committed(result)) => Ok(result),
                Ok(TxnOutcome::Crashed { .. }) => Err(OwnerOutboxError::Corrupt),
                Err(error) => Err(error),
            };
            if result.is_ok() {
                if let Some(through) = rows_through {
                    cache.drop_owner_rows_through(&key, through);
                }
                cache.drop_owner_row_at(&key, input.journal_cursor);
                dohc_engine_collab::compact_after_commit(store, &key, &NoFaults, now_ms);
            }
            Ok(result)
        })
        .await
    }

    /// A row the relay committed above the accepted cursor, for the owner's
    /// screen only. It never reaches the store.
    pub async fn owner_ydoc_put_committed_row(
        &self,
        binding: dohc_engine_collab::LiveObjectBinding,
        cursor: i64,
        bytes: Vec<u8>,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<
        Result<dohc_engine_collab::owner_outbox::draft::OwnerRowOutcome, OwnerOutboxError>,
        RuntimeError,
    > {
        self.run(move |store, cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(dohc_engine_collab::owner_outbox::draft::put_committed_row(
                store, cache, &binding, cursor, bytes,
            ))
        })
        .await
    }

    /// The owner route reopened and sends its rows again from its cursor.
    pub async fn owner_ydoc_restart_committed_rows(
        &self,
        key: DocKey,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<(), RuntimeError> {
        self.run(move |_store, cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            dohc_engine_collab::owner_outbox::draft::restart_committed_rows(cache, &key);
            Ok(())
        })
        .await
    }

    /// The relay's safety stop held the note: keep what the owner's screen
    /// showed as a copy's blob and unbind the note at its applied cursor.
    pub async fn owner_ydoc_pause(
        &self,
        input: dohc_engine_collab::owner_outbox::release::OwnerPauseInput,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<
        Result<dohc_engine_collab::owner_outbox::release::OwnerLiveStop, OwnerOutboxError>,
        RuntimeError,
    > {
        self.run(move |store, cache| {
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(dohc_engine_collab::owner_outbox::release::pause_cached(
                store,
                cache,
                &input,
                faults.as_ref(),
            ))
        })
        .await
    }

    /// A paused note's Stop and the copy's bytes, while Resume has not
    /// cleared it.
    pub async fn owner_ydoc_paused_copy(
        &self,
        key: DocKey,
        token: CancellationToken,
    ) -> Result<
        Result<
            Option<(
                dohc_engine_collab::owner_outbox::release::OwnerLiveStop,
                Vec<u8>,
            )>,
            OwnerOutboxError,
        >,
        RuntimeError,
    > {
        self.run(move |store, _cache| {
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(store.read_with(|conn| {
                dohc_engine_collab::owner_outbox::release::paused_copy_in(conn, &key)
            }))
        })
        .await
    }

    /// The copy is on disk at `copy_path`.
    pub async fn owner_ydoc_copy_written(
        &self,
        key: DocKey,
        copy_path: String,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<
        Result<dohc_engine_collab::owner_outbox::release::OwnerLiveStop, OwnerOutboxError>,
        RuntimeError,
    > {
        self.run(move |store, _cache| {
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(
                match store.write_with(faults.as_ref(), |tx| {
                    dohc_engine_collab::owner_outbox::release::copy_written_in_tx(
                        tx, &key, &copy_path, now_ms,
                    )
                }) {
                    Ok(TxnOutcome::Committed(stop)) => Ok(stop),
                    Ok(TxnOutcome::Crashed { .. }) => Err(OwnerOutboxError::Corrupt),
                    Err(error) => Err(error),
                },
            )
        })
        .await
    }

    /// Main-owned accepted position used to resume the ordered native feed.
    pub async fn owner_ydoc_accepted_state(
        &self,
        binding: dohc_engine_collab::LiveObjectBinding,
        relay_database_namespace: String,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<
        Result<dohc_engine_collab::owner_outbox::accepted::OwnerAcceptedState, OwnerOutboxError>,
        RuntimeError,
    > {
        self.run(move |store, _cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(store.read_with(|conn| {
                dohc_engine_collab::owner_outbox::accepted::read_state_in(
                    conn,
                    &binding,
                    &relay_database_namespace,
                )
            }))
        })
        .await
    }

    /// Local containment check for the current observed binding, never host authority.
    pub async fn owner_ydoc_is_receipt_applied(
        &self,
        binding: dohc_engine_collab::LiveObjectBinding,
        relay_database_namespace: String,
        receipt: OwnerDeliveryReceipt,
        token: CancellationToken,
        reservation: Arc<dyn Send + Sync>,
    ) -> Result<Result<bool, OwnerOutboxError>, RuntimeError> {
        self.run(move |store, _cache| {
            let _reservation = reservation;
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            Ok(store.read_with(|conn| {
                dohc_engine_collab::owner_outbox::accepted::is_receipt_applied_in(
                    conn,
                    &binding,
                    &relay_database_namespace,
                    &receipt,
                )
            }))
        })
        .await
    }

    pub async fn owner_ydoc_outbox_append(
        &self,
        workspace_id: String,
        input: OwnerOutboxAppendInput,
        token: CancellationToken,
    ) -> Result<Result<OwnerOutboxAppendResult, OwnerOutboxError>, RuntimeError> {
        self.run(move |store, _cache| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                Ok(append_owner_outbox(store, &workspace_id, input))
            }
        })
        .await
    }

    pub async fn owner_ydoc_outbox_acknowledge(
        &self,
        workspace_id: String,
        outbox_id: String,
        receipts: Vec<OwnerDeliveryReceipt>,
        token: CancellationToken,
    ) -> Result<Result<OwnerOutboxAcknowledgeResult, OwnerOutboxError>, RuntimeError> {
        self.run(move |store, _cache| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                Ok(acknowledge_owner_outbox(
                    store,
                    &workspace_id,
                    &outbox_id,
                    &receipts,
                ))
            }
        })
        .await
    }

    /// The relay took the queue's first delivery; see
    /// [`dohc_engine_collab::owner_outbox::acknowledge_taken`].
    pub async fn owner_ydoc_outbox_acknowledge_taken(
        &self,
        workspace_id: String,
        outbox_id: String,
        receipt: OwnerDeliveryReceipt,
        token: CancellationToken,
    ) -> Result<Result<OwnerOutboxAcknowledgeResult, OwnerOutboxError>, RuntimeError> {
        self.run(move |store, cache| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                Ok(dohc_engine_collab::owner_outbox::acknowledge_taken(
                    store,
                    cache,
                    &workspace_id,
                    &outbox_id,
                    &receipt,
                ))
            }
        })
        .await
    }

    pub async fn owner_ydoc_outbox_quarantine(
        &self,
        workspace_id: String,
        input: OwnerOutboxQuarantineInput,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<Result<(), OwnerOutboxError>, RuntimeError> {
        self.run(move |store, _cache| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                Ok(quarantine_owner_outbox(store, &workspace_id, input, now_ms))
            }
        })
        .await
    }

    pub async fn owner_ydoc_outbox_record_refusal(
        &self,
        workspace_id: String,
        input: OwnerOutboxQuarantineInput,
        refusal: OwnerOutboxRefusal,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<Result<(), OwnerOutboxError>, RuntimeError> {
        self.run(move |store, _cache| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                Ok(record_owner_outbox_refusal(
                    store,
                    &workspace_id,
                    input,
                    refusal,
                    now_ms,
                ))
            }
        })
        .await
    }

    pub async fn owner_ydoc_outbox_prepare_recovery_checkpoint(
        &self,
        workspace_id: String,
        outbox_id: String,
        token: CancellationToken,
    ) -> Result<Result<(), OwnerOutboxError>, RuntimeError> {
        self.run(move |store, _cache| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                Ok(prepare_owner_outbox_recovery_checkpoint(
                    store,
                    &workspace_id,
                    &outbox_id,
                ))
            }
        })
        .await
    }

    pub async fn owner_ydoc_outbox_retry(
        &self,
        workspace_id: String,
        input: OwnerOutboxRetryInput,
        token: CancellationToken,
    ) -> Result<Result<String, OwnerOutboxError>, RuntimeError> {
        self.run(move |store, _cache| {
            if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                Ok(retry_owner_outbox(store, &workspace_id, input))
            }
        })
        .await
    }

    pub async fn ydoc_open_probe(
        &self,
        workspace_id: String,
        now_ms: i64,
        version_id: String,
        path: String,
        token: CancellationToken,
    ) -> Result<YdocOpenProbe, RuntimeError> {
        self.run_draining(token.clone(), move |store, _cache| {
            ydoc_open_probe_on_store(store, &workspace_id, now_ms, &version_id, &path, &token)
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn ydoc_open_state(
        &self,
        workspace_id: String,
        now_ms: i64,
        drain_deferred: bool,
        expected_key: Option<DocKey>,
        version_id: String,
        path: String,
        content_kind: Option<ContentKind>,
        token: CancellationToken,
    ) -> Result<YdocOpenState, RuntimeError> {
        self.ydoc_open_state_with_artifact_seed(
            workspace_id,
            now_ms,
            drain_deferred,
            expected_key,
            version_id,
            path,
            content_kind,
            false,
            token,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn ydoc_open_state_with_artifact_seed(
        &self,
        workspace_id: String,
        now_ms: i64,
        drain_deferred: bool,
        expected_key: Option<DocKey>,
        version_id: String,
        path: String,
        content_kind: Option<ContentKind>,
        seed_from_artifact: bool,
        token: CancellationToken,
    ) -> Result<YdocOpenState, RuntimeError> {
        self.run_draining(token.clone(), move |store, cache| {
            ydoc_open_state_on_store(
                store,
                cache,
                &workspace_id,
                now_ms,
                drain_deferred,
                expected_key.as_ref(),
                &version_id,
                &path,
                content_kind,
                seed_from_artifact,
                &token,
            )
        })
        .await
    }

    /// Whether this document's file has existed in its version. With
    /// `seen_on_disk`, the caller has just found the file, and this records
    /// that first.
    pub async fn ydoc_file_has_existed(
        &self,
        key: DocKey,
        seen_on_disk: bool,
    ) -> Result<bool, RuntimeError> {
        self.run(move |store, _cache| ydoc_file_has_existed_on_store(store, &key, seen_on_disk))
            .await
    }

    /// Report the content kind of durable Y.Doc state whose current CRDT
    /// projection is not the materialized version snapshot.
    pub async fn ydoc_version_unsettled_content_kind(
        &self,
        workspace_id: String,
        version_id: String,
        ignored_object_ids: Vec<String>,
        token: CancellationToken,
    ) -> Result<Option<ContentKind>, RuntimeError> {
        self.run(move |store, _| {
            ydoc_version_unsettled_content_kind_on_store(
                store,
                &workspace_id,
                &version_id,
                &ignored_object_ids,
                &token,
            )
        })
        .await
    }

    pub async fn ydoc_materialize_scene_seed_assets(
        &self,
        root_dir: PathBuf,
        workspace_id: String,
        job_ids: Vec<String>,
        self_writes: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
    ) -> Result<YdocSeedMaterialization, RuntimeError> {
        self.run(move |store, _cache| {
            let selected: HashSet<String> = job_ids.into_iter().collect();
            reconcile_scene_asset_materialization_conflicts(store, &root_dir, &selected, now_ms)
                .and_then(|invalid_jobs| {
                    replay_pending_materializations(
                        store,
                        &root_dir,
                        MaterializationReplayScope {
                            holds: None,
                            workspace_id: &workspace_id,
                            self_writes: Some(self_writes.as_ref()),
                            progress: None,
                            file_outcomes_settled: false,
                            released_hold_paths: None,
                            planned_against_active_heads: false,
                        },
                        now_ms,
                        &NoFaults,
                        Some(&selected),
                        false,
                    )?;
                    let completed = selected.iter().try_fold(0_usize, |count, job_id| {
                        store.load_materialization_job(job_id).map(|job| {
                            count
                                + usize::from(
                                    job.is_some_and(|job| job.status == JobStatus::Complete),
                                )
                        })
                    })?;
                    let incomplete_jobs = selected.len().saturating_sub(completed);
                    Ok(YdocSeedMaterialization {
                        materialized: invalid_jobs == 0 && incomplete_jobs == 0,
                        incomplete_jobs,
                        invalid_jobs,
                    })
                })
        })
        .await
    }

    /// Store the bytes of an image someone is adding to an open Sketch. The
    /// Sketch itself does not change: the editor adds the image, and its
    /// asset record, only once this has answered. `reserved_bytes` is the
    /// saved size of the images it stored earlier and has yet to add.
    #[allow(clippy::too_many_arguments)]
    pub async fn ydoc_put_scene_asset(
        &self,
        key: DocKey,
        file: dohc_engine_collab::ImportedSceneFile,
        reserved_bytes: usize,
        write_id: String,
        now_ms: i64,
        token: CancellationToken,
        restore_generation: Option<i64>,
    ) -> Result<YdocPutSceneAsset, RuntimeError> {
        self.run(move |store, cache| {
            ydoc_put_scene_asset_on_store(
                store,
                cache,
                &key,
                file,
                reserved_bytes,
                &write_id,
                now_ms,
                &token,
                restore_generation,
            )
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn ydoc_record_update(
        &self,
        key: DocKey,
        path: String,
        content_kind: ContentKind,
        regime: Regime,
        update: Vec<u8>,
        actor_origin_id: Option<String>,
        attribution: Option<ChangeAttribution>,
        expected_lineage_claim_id: Option<String>,
        require_empty_lineage: bool,
        seed_source: Option<dohc_engine_collab::owner_base_source::OwnerSeedSource>,
        request_id: Option<String>,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
        restore_generation: Option<i64>,
    ) -> Result<YdocAppend, RuntimeError> {
        self.run_with_reader_retry(move |store, cache| {
            ydoc_record_update_on_store(
                store,
                cache,
                &key,
                &path,
                content_kind,
                regime,
                &update,
                actor_origin_id.clone(),
                attribution.clone(),
                expected_lineage_claim_id.clone(),
                require_empty_lineage,
                seed_source.clone(),
                request_id.clone(),
                true,
                now_ms,
                faults.as_ref(),
                &token,
                restore_generation,
            )
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn ydoc_conversion_consent(
        &self,
        key: DocKey,
        path: String,
        session_id: String,
        lineage_claim_id: Option<String>,
        restore_generation: Option<i64>,
        source_sha256: String,
        token: CancellationToken,
    ) -> Result<Arc<MarkdownConversionConsent>, RuntimeError> {
        self.run(move |store, _| {
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            let marker = dohc_engine_collab::read_marker(store, &key)?;
            if marker
                .as_ref()
                .map_or(lineage_claim_id.is_some(), |marker| {
                    marker.path.as_deref() != Some(path.as_str())
                        || marker.lineage_claim_id != lineage_claim_id
                })
            {
                return Err(DomainError::ConflictStaleTarget.into());
            }
            store.read_with(|conn| {
                dohc_engine_collab::owner_outbox::draft::require_ordinary_write(conn, &key)?;
                dohc_engine_collab::live_update_application::require_restore_generation(
                    conn,
                    &key,
                    restore_generation,
                )
            })?;
            let head = VersionedTextStore::new(store).read_text(
                &key.workspace_id,
                &key.version_id,
                &path,
            )?;
            if head
                .as_ref()
                .is_some_and(|head| head.object_id != key.object_id)
            {
                return Err(DomainError::ConflictStaleTarget.into());
            }
            // A note with no Y.Doc state yet seeds from its file, and the seed
            // records the file's bytes as its source.
            let source = if marker.as_ref().is_some_and(ydoc_marker_has_durable_state) {
                let doc = store.read_with(|conn| dohc_engine_collab::load_doc_in(conn, &key))?;
                doc.markdown_source_reference()
                    .filter(|reference| doc.markdown_source(reference).is_some())
                    .map(|reference| reference.source_sha256)
            } else {
                head.as_ref().map(|head| hex_sha256(head.text.as_bytes()))
            };
            if source.as_deref() != Some(source_sha256.as_str()) {
                return Err(CollabError::MarkdownReaderUnavailable.into());
            }
            Ok(Arc::new(MarkdownConversionConsent::new(
                key,
                session_id,
                lineage_claim_id,
                restore_generation,
                source_sha256,
                head.map(|head| head.blob_sha256),
            )))
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn ydoc_settle(
        &self,
        root_dir: PathBuf,
        key: DocKey,
        path: String,
        content_kind: ContentKind,
        expected_lineage_claim_id: Option<String>,
        expected_head_sha: Option<String>,
        session_id: String,
        self_writes: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
        restore_generation: Option<i64>,
        conversion_consent: Option<Arc<MarkdownConversionConsent>>,
    ) -> Result<YdocSettleOutcome, RuntimeError> {
        self.run_draining(token.clone(), move |store, cache| {
            let request = SettleRequest {
                key: &key,
                path: &path,
                content_kind,
                lineage_claim_id: expected_lineage_claim_id.as_deref(),
                expected_head_sha: expected_head_sha.clone(),
                restore_generation,
                drain_deferred: true,
                use_reader: true,
                consent: conversion_consent.as_deref(),
                purpose: SettlePurpose::Session(&session_id),
            };
            ydoc_settle_on_store(
                store,
                cache,
                &root_dir,
                &request,
                self_writes.as_ref(),
                now_ms,
                faults.as_ref(),
                &token,
                None,
            )
        })
        .await
    }

    /// The owner's live stop settles the note it releases.
    #[allow(clippy::too_many_arguments)]
    pub async fn ydoc_settle_owner_stop(
        &self,
        root_dir: PathBuf,
        key: DocKey,
        path: String,
        expected_lineage_claim_id: String,
        expected_head_sha: Option<String>,
        self_writes: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<YdocSettleOutcome, RuntimeError> {
        self.run_draining(token.clone(), move |store, cache| {
            let request = SettleRequest {
                key: &key,
                path: &path,
                content_kind: ContentKind::Richdoc,
                lineage_claim_id: Some(&expected_lineage_claim_id),
                expected_head_sha: expected_head_sha.clone(),
                restore_generation: None,
                drain_deferred: true,
                use_reader: true,
                consent: None,
                purpose: SettlePurpose::OwnerStop,
            };
            ydoc_settle_on_store(
                store,
                cache,
                &root_dir,
                &request,
                self_writes.as_ref(),
                now_ms,
                faults.as_ref(),
                &token,
                None,
            )
        })
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn ydoc_settle_queued(
        &self,
        root_dir: PathBuf,
        key: DocKey,
        path: String,
        content_kind: ContentKind,
        expected_lineage_claim_id: Option<String>,
        expected_head_sha: Option<String>,
        session_id: String,
        self_writes: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
        restore_generation: Option<i64>,
        conversion_consent: Option<Arc<MarkdownConversionConsent>>,
    ) -> Result<YdocSettleOutcome, RuntimeError> {
        self.run_with_reader_retry(move |store, cache| {
            let request = SettleRequest {
                key: &key,
                path: &path,
                content_kind,
                lineage_claim_id: expected_lineage_claim_id.as_deref(),
                expected_head_sha: expected_head_sha.clone(),
                restore_generation,
                drain_deferred: false,
                use_reader: true,
                consent: conversion_consent.as_deref(),
                purpose: SettlePurpose::Session(&session_id),
            };
            ydoc_settle_on_store(
                store,
                cache,
                &root_dir,
                &request,
                self_writes.as_ref(),
                now_ms,
                faults.as_ref(),
                &token,
                None,
            )
        })
        .await
    }

    pub async fn ydoc_resync(
        &self,
        key: DocKey,
        expected_lineage_claim_id: Option<String>,
        token: CancellationToken,
        restore_generation: Option<i64>,
    ) -> Result<YdocResyncState, RuntimeError> {
        self.run_draining(token.clone(), move |store, cache| {
            ydoc_resync_on_store(
                store,
                cache,
                &key,
                expected_lineage_claim_id.as_deref(),
                &token,
                restore_generation,
            )
        })
        .await
    }

    /// For each open editor, given as its document and the lineage it is
    /// bound to, whether its resync would drain pulled updates into it.
    pub async fn ydoc_sessions_behind(
        &self,
        sessions: Vec<(DocKey, String)>,
        token: CancellationToken,
    ) -> Result<Vec<bool>, RuntimeError> {
        self.run(move |store, _cache| {
            let mut behind = Vec::with_capacity(sessions.len());
            for (key, lineage_claim_id) in &sessions {
                if token.is_cancelled() {
                    return Err(RuntimeError::Cancelled);
                }
                behind.push(dohc_engine_sync::live_session_has_drainable_deferred_ydoc(
                    store,
                    key,
                    lineage_claim_id,
                )?);
            }
            Ok(behind)
        })
        .await
    }

    /// Test evidence seam: observe the actor-local writer cache without
    /// exposing it through the product protocol.
    #[doc(hidden)]
    pub async fn ydoc_cache_stats_for_test(&self) -> Result<CacheStats, RuntimeError> {
        self.run(move |_store, cache| Ok(cache.stats())).await
    }

    /// Test evidence seam: force the next consumer down the cold path.
    #[doc(hidden)]
    pub async fn ydoc_cache_clear_for_test(&self) -> Result<CacheStats, RuntimeError> {
        self.run(move |_store, cache| {
            cache.clear();
            Ok(cache.stats())
        })
        .await
    }

    /// Originate the unclaimed lineage a live session holds, when the
    /// workspace's relay enrollment is ready. Returns the lineage's claim
    /// afterwards, which the caller hands to the session, and a decline when
    /// the base is too large to share.
    pub async fn ydoc_originate_live_lineage(
        &self,
        key: DocKey,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<(Option<String>, Option<SharingDeclined>), RuntimeError> {
        self.run(move |store, doc_cache| {
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            let Some(marker) = dohc_engine_collab::read_marker(store, &key)? else {
                return Ok((None, None));
            };
            if marker.lineage_claim_status.has_claimed_base()
                || marker.file_export_lane.is_enabled()
                || (marker.head_update_seq == 0 && marker.head_snapshot_seq == 0)
                || !store.read_with(|conn| {
                    dohc_engine_sync::workspace_replicates_with_relay(conn, &key.workspace_id)
                })?
            {
                return Ok((marker.lineage_claim_id, None));
            }
            let declined = match store.write_with(&NoFaults, |tx| {
                dohc_engine_sync::originate_live_ydoc_base_in_tx(tx, &key, now_ms)
            })? {
                TxnOutcome::Committed(dohc_engine_sync::BaseOrigination::Declined(declined)) => {
                    Some(declined)
                }
                TxnOutcome::Committed(_) => None,
                TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
            };
            doc_cache.remove(&key);
            let claim = dohc_engine_collab::read_marker(store, &key)?
                .and_then(|marker| marker.lineage_claim_id);
            Ok((claim, declined))
        })
        .await
    }

    pub async fn ydoc_close_session(
        &self,
        key: DocKey,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<YdocCloseSessionOutcome, RuntimeError> {
        self.ydoc_close_session_inner(key, None, now_ms, faults, token)
            .await
    }

    /// Close a live Y.Doc and materialize only the projection jobs created by
    /// deferred updates that the close releases.
    pub async fn ydoc_close_session_materialized(
        &self,
        root_dir: PathBuf,
        key: DocKey,
        self_writes: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<YdocCloseSessionOutcome, RuntimeError> {
        self.ydoc_close_session_inner(
            key,
            Some(YdocCloseMaterialization {
                root_dir,
                self_writes,
            }),
            now_ms,
            faults,
            token,
        )
        .await
    }

    /// Close the session, then drain what it deferred. The close commits
    /// once; only the drain, its materialization and its cleanup run again
    /// after a validation they wait for.
    async fn ydoc_close_session_inner(
        &self,
        key: DocKey,
        materialization: Option<YdocCloseMaterialization>,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<YdocCloseSessionOutcome, RuntimeError> {
        let root_dir = materialization
            .as_ref()
            .map(|materialization| materialization.root_dir.clone());
        let (outcome, drains) = self
            .ydoc_close_commit(
                key.clone(),
                root_dir,
                now_ms,
                Arc::clone(&faults),
                token.clone(),
            )
            .await?;
        let record_facts = if drains {
            self.ydoc_close_drain(key, materialization, now_ms, faults, token)
                .await?
        } else {
            Vec::new()
        };
        Ok(YdocCloseSessionOutcome {
            outcome,
            record_facts,
        })
    }

    /// Commit the close of the session on `key`: its outcome, and whether
    /// what it deferred drains next through [`Self::ydoc_close_drain`]. A
    /// failure here committed nothing; the session still stands.
    pub async fn ydoc_close_commit(
        &self,
        key: DocKey,
        root_dir: Option<PathBuf>,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<(Option<CloseOutcome>, bool), RuntimeError> {
        self.run_with_reader_retry(move |store, cache| {
            ydoc_close_session_on_store(
                store,
                cache,
                &key,
                root_dir.as_deref(),
                now_ms,
                faults.as_ref(),
                &token,
            )
        })
        .await
    }

    /// Drain, materialize and clean up what the committed close of `key`
    /// deferred, and answer the record facts it committed. Runs again after
    /// each validation it waits for; never closes again.
    pub async fn ydoc_close_drain(
        &self,
        key: DocKey,
        materialization: Option<YdocCloseMaterialization>,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<Vec<dohc_engine_domain::CollectionRecordApplyFacts>, RuntimeError> {
        self.run_draining(token.clone(), move |store, cache| {
            ydoc_close_drain_on_store(
                store,
                cache,
                &key,
                materialization.as_ref(),
                now_ms,
                faults.as_ref(),
                &token,
            )
        })
        .await
    }

    /// The moment whose write the file of `key` should hold: its head's.
    pub async fn ydoc_head_moment(&self, key: DocKey) -> Result<Option<String>, RuntimeError> {
        self.run(move |store, _cache| Ok(store.read_with(|conn| head_moment_in(conn, &key))?))
            .await
    }

    /// Replay the writes `key` still owes its file, oldest first, and answer
    /// where the write of `moment_id` stands. A moment with no write of its
    /// own stands where the newest write before it does.
    pub async fn ydoc_write_state(
        &self,
        key: DocKey,
        moment_id: String,
        materialization: YdocCloseMaterialization,
        now_ms: i64,
        faults: Arc<dyn FaultInjector>,
    ) -> Result<YdocWriteState, RuntimeError> {
        self.run(move |store, _cache| {
            ydoc_write_state_on_store(
                store,
                &key,
                &moment_id,
                &materialization,
                now_ms,
                faults.as_ref(),
            )
        })
        .await
    }

    /// Replay the writes `key` still owes its file, oldest first. One that
    /// does not land stays owed, and the editor's settle or close reports it.
    pub async fn ydoc_write_owed(
        &self,
        key: DocKey,
        materialization: YdocCloseMaterialization,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        self.run(move |store, _cache| {
            let writes = store.read_with(|conn| pending_ydoc_writes_in(conn, &key))?;
            replay_materializations_in_order(
                store,
                &materialization.root_dir,
                MaterializationReplayScope {
                    holds: None,
                    workspace_id: &key.workspace_id,
                    self_writes: Some(materialization.self_writes.as_ref()),
                    progress: None,
                    file_outcomes_settled: false,
                    released_hold_paths: None,
                    planned_against_active_heads: false,
                },
                now_ms,
                &NoFaults,
                &writes,
            )?;
            Ok(())
        })
        .await
    }

    /// Run `stage` on the actor until no drain in it waits for released-tail
    /// validation. A drain that waits leaves what it committed queued and
    /// ends its transaction; the actor is free while the store's worker
    /// validates, and the next run of `stage` checks its conditions again,
    /// then drains and reports those rows once. A stage that waits for the
    /// Markdown reader runs again once it answers, as
    /// [`Self::run_with_reader_retry`] does.
    async fn run_draining<R: Send + 'static>(
        &self,
        token: CancellationToken,
        stage: impl Fn(&mut EngineStore, &mut WriterDocCache) -> Result<R, RuntimeError>
        + Clone
        + Send
        + 'static,
    ) -> Result<R, RuntimeError> {
        let mut reader_attempt = 0;
        loop {
            let attempt = stage.clone();
            match self.run(move |store, cache| attempt(store, cache)).await {
                Err(RuntimeError::DrainWaiting(pending)) => {
                    tokio::select! {
                        biased;
                        () = token.cancelled() => return Err(RuntimeError::Cancelled),
                        validated = pending.validate() => {
                            validated.map_err(super::relay::validation_failed)?;
                        }
                    }
                }
                outcome => {
                    if !super::wait_for_reader(
                        &outcome,
                        reader_attempt,
                        self.markdown_recovery.clone(),
                    )
                    .await
                    {
                        return outcome;
                    }
                    reader_attempt += 1;
                }
            }
        }
    }

    /// Move disk-conflicted Y.Doc recovery artifacts to deterministic free
    /// paths after capture has ingested the unexpected occupants.
    pub async fn repair_conflicted_ydoc_recoveries(
        &self,
        workspace_id: String,
        faults: Arc<dyn FaultInjector>,
        token: CancellationToken,
    ) -> Result<Vec<dohc_engine_sync::YdocRecoveryMaterialization>, RuntimeError> {
        self.run(move |store, cache| {
            let outcome = if token.is_cancelled() {
                Err(RuntimeError::Cancelled)
            } else {
                dohc_engine_sync::repair_conflicted_ydoc_recoveries(
                    store,
                    &workspace_id,
                    faults.as_ref(),
                )
                .map_err(RuntimeError::from)
            };
            // A proven-empty scan performed no lineage transaction, so it
            // must not invalidate an unrelated active writer session. Any
            // materialization or error can have changed lineage state.
            if !matches!(&outcome, Ok(recoveries) if recoveries.is_empty()) {
                cache.clear();
            }
            outcome
        })
        .await
    }
}

fn reconcile_scene_asset_materialization_conflicts(
    store: &EngineStore,
    root_dir: &std::path::Path,
    selected: &HashSet<String>,
    now_ms: i64,
) -> Result<usize, RuntimeError> {
    let mut invalid_jobs = 0;
    for job_id in selected {
        let Some(job) = store.load_materialization_job(job_id)? else {
            invalid_jobs += 1;
            continue;
        };
        if job.status != JobStatus::Conflict {
            continue;
        }
        match probe_projection_target(root_dir, &job.target_path, ProjectionTargetKind::Plaintext) {
            ProjectionTargetState::Absent => {
                if !store.requeue_materialization_conflict(job_id)? {
                    invalid_jobs += 1;
                }
            }
            ProjectionTargetState::Binary { sha256 } if sha256 == job.content_sha256 => {
                store.mark_materialization_complete(job_id, now_ms)?;
            }
            _ => invalid_jobs += 1,
        }
    }
    Ok(invalid_jobs)
}

/// Durable Y.Doc state exists when the lineage holds updates OR snapshots.
/// A pruned local-only marker (both zero) has NO durable state: opens report
/// it absent and settles refuse it (an empty projection must never clobber
/// the artifact).
fn ydoc_marker_has_durable_state(marker: &dohc_engine_collab::Marker) -> bool {
    // The claim status covers the replicated base-only lineage: claim_base inserts
    // the base snapshot at up_to_seq 0 without advancing head_snapshot_seq, so
    // the seq pair alone would misread a claimed base as absent (double-seed +
    // NoMarker settle refusals on a valid lineage).
    marker.head_update_seq > 0
        || marker.head_snapshot_seq > 0
        || marker.lineage_claim_status.has_claimed_base()
}

fn ydoc_version_unsettled_content_kind_on_store(
    store: &EngineStore,
    workspace_id: &str,
    version_id: &str,
    ignored_object_ids: &[String],
    token: &CancellationToken,
) -> Result<Option<ContentKind>, RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    let raw_lineages: Vec<(String, String, bool)> = store.read_with(|conn| {
        let mut statement = conn
            .prepare(concat!(
                "SELECT docs.object_id, docs.content_kind, EXISTS ( \
                     SELECT 1 FROM ydoc_deferred_updates AS deferred \
                     WHERE deferred.workspace_id = docs.workspace_id \
                       AND deferred.version_id = docs.version_id \
                       AND deferred.object_id = docs.object_id \
                  ) \
                  FROM ydoc_docs AS docs \
                  WHERE docs.workspace_id = ?1 AND docs.version_id = ?2 \
                    AND (docs.head_update_seq > 0 OR docs.head_snapshot_seq > 0 \
                         OR docs.lineage_claim_status <> 'unclaimed' OR EXISTS ( \
                            SELECT 1 FROM ydoc_deferred_updates AS deferred \
                            WHERE deferred.workspace_id = docs.workspace_id \
                              AND deferred.version_id = docs.version_id \
                              AND deferred.object_id = docs.object_id \
                        ))",
                // A deleted drawing keeps its lineage (`retire_ydoc_lineage_in_tx`).
                // The fork gets no such file, so nothing in it can be stale.
                " AND NOT (docs.content_kind = 'scene' AND NOT EXISTS ( \
                         SELECT 1 FROM snapshots AS head \
                         WHERE head.workspace_id = docs.workspace_id \
                           AND head.version_id = docs.version_id \
                           AND head.object_id = docs.object_id \
                      ) AND 'delete' IS ( \
                         SELECT operation FROM moments \
                         WHERE workspace_id = docs.workspace_id AND version_id = docs.version_id \
                           AND object_id = docs.object_id AND COALESCE(sync_record_only, 0) = 0 AND ",
                dohc_engine_domain::exclude_capture_recovery_sql!(),
                " ORDER BY moment_order DESC LIMIT 1))"
            ))
            .map_err(StorageError::corrupt_public)?;
        let rows = statement
            .query_map(params![workspace_id, version_id], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
            .map_err(StorageError::corrupt_public)?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(StorageError::corrupt_public)
    })?;
    let lineages = raw_lineages
        .into_iter()
        .map(|(object_id, content_kind, has_deferred_updates)| {
            Ok((
                object_id,
                ContentKind::parse(&content_kind)?,
                has_deferred_updates,
            ))
        })
        .collect::<Result<Vec<_>, CollabError>>()?;

    for (object_id, content_kind, has_deferred_updates) in lineages {
        if token.is_cancelled() {
            return Err(RuntimeError::Cancelled);
        }
        if ignored_object_ids
            .iter()
            .any(|ignored| ignored == &object_id)
        {
            continue;
        }
        // Deferred updates are source-version state too, and a fork clones
        // neither them nor the Y.Doc lineage. Refuse even when the currently
        // integrated projection still happens to match its snapshot.
        if has_deferred_updates {
            return Ok(Some(content_kind));
        }
        let key = DocKey::new(workspace_id, version_id, object_id)?;
        let Some(persisted) = dohc_engine_collab::load_persisted(store, &key)? else {
            // The row predicate above says durable state exists. A missing
            // load is inconsistent and must fail closed for the fork.
            return Ok(Some(content_kind));
        };
        if persisted.doc.has_pending_dependencies() {
            return Ok(Some(content_kind));
        }
        let content_kind = persisted.marker.content_kind;
        let projected = project_ydoc_on_store(store, &key, &persisted.doc, content_kind)?;
        let projected_sha = hex_sha256(projected.content.as_bytes());
        let materialized_sha: Option<String> = store.read_with(|conn| {
            conn.query_row(
                "SELECT blob_sha256 FROM snapshots \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                params![workspace_id, version_id, key.object_id],
                // NULL for a binary head (schema v10). It matches no text
                // projection, and reading it as a plain String would raise
                // InvalidColumnType instead — `.optional()` absorbs only
                // QueryReturnedNoRows.
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(StorageError::corrupt_public)
            .map(Option::flatten)
        })?;
        let seed_source = dohc_engine_collab::read_pristine_seed_lineage_source(store, &key)?;
        let covered_by_seed = seed_source
            .as_deref()
            .is_some_and(|source| materialized_sha.as_deref() == Some(source));
        if materialized_sha.as_deref() != Some(projected_sha.as_str()) && !covered_by_seed {
            return Ok(Some(content_kind));
        }
    }
    Ok(None)
}

/// The largest file a Sketch can be saved as, with its images embedded.
const MAX_SCENE_FILE_BYTES: usize =
    if dohc_engine_domain::MAX_TEXT_BYTES < dohc_engine_collab::limits::MAX_PROJECTION_BYTES {
        dohc_engine_domain::MAX_TEXT_BYTES
    } else {
        dohc_engine_collab::limits::MAX_PROJECTION_BYTES
    };

/// Room for what one added image writes beside its data URL: its element and
/// its file entry.
const SCENE_IMAGE_JSON_ALLOWANCE_BYTES: usize = 4 * 1024;

/// What became of an image someone is adding to a Sketch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum YdocPutSceneAsset {
    /// Its bytes are stored. `pending_jobs` still owe its file.
    Stored {
        asset: ArtifactAssetDescriptor,
        pending_jobs: Vec<String>,
    },
    /// The Sketch's file would pass its limit, so nothing was stored.
    TooLarge {
        actual_bytes: usize,
        limit_bytes: usize,
    },
}

#[derive(Debug)]
struct SceneSeedAsset {
    descriptor: ArtifactAssetDescriptor,
    bytes: Vec<u8>,
    object_id: String,
    moment_id: String,
}

fn plan_scene_seed_assets(
    key: &DocKey,
    drawing_path: &str,
    drawing_moment_id: &str,
    files: BTreeMap<String, dohc_engine_collab::ImportedSceneFile>,
) -> Result<Vec<SceneSeedAsset>, RuntimeError> {
    files
        .into_values()
        .map(|file| {
            if file.bytes.len() > dohc_engine_domain::MAX_CAPTURE_BINARY_FILE_BYTES {
                return Err(DomainError::PayloadTooLarge {
                    constraint: "MAX_CAPTURE_BINARY_FILE_BYTES",
                    limit_bytes: dohc_engine_domain::MAX_CAPTURE_BINARY_FILE_BYTES,
                    observed_bytes: file.bytes.len(),
                }
                .into());
            }
            let descriptor = scene_asset_descriptor(key, &file)?;
            let identity = format!(
                "{}\0{}\0{}\0{}\0{}",
                key.workspace_id, key.version_id, drawing_path, drawing_moment_id, descriptor.id
            );
            let object_id = format!(
                "scene-asset-object-{}",
                hex_sha256(
                    format!(
                        "{}\0{}\0{}\0{}",
                        key.workspace_id, key.version_id, descriptor.path, drawing_moment_id
                    )
                    .as_bytes()
                )
            );
            Ok(SceneSeedAsset {
                descriptor,
                bytes: file.bytes,
                object_id,
                moment_id: format!("moment-scene-asset-{}", hex_sha256(identity.as_bytes())),
            })
        })
        .collect()
}

/// Where a Sketch's image belongs, derived from the Sketch and the image's
/// own bytes.
fn scene_asset_descriptor(
    key: &DocKey,
    file: &dohc_engine_collab::ImportedSceneFile,
) -> Result<ArtifactAssetDescriptor, RuntimeError> {
    let sha256 = hex_sha256(&file.bytes);
    let path = validate_plaintext_storable_path(
        &dohc_engine_collab::scene_asset_ref(
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
            &sha256,
            &file.mime_type,
        )
        .map_err(|error| DomainError::InvalidInput {
            reason: match error {
                dohc_engine_collab::SceneImportError::Invalid { reason } => reason,
            },
        })?,
    )?;
    Ok(ArtifactAssetDescriptor {
        id: file.id.clone(),
        mime_type: file.mime_type.clone(),
        created: file.created,
        path,
        sha256,
        last_retrieved: file.last_retrieved,
        version: file.version,
    })
}

fn scene_asset_records(
    assets: &[SceneSeedAsset],
) -> Result<BTreeMap<String, String>, RuntimeError> {
    assets
        .iter()
        .map(|asset| {
            let descriptor = &asset.descriptor;
            encode_scene_asset_record(descriptor)
                .map(|record| (descriptor.id.clone(), record))
                .map_err(|error| {
                    let dohc_engine_collab::SceneImportError::Invalid { reason } = error;
                    RuntimeError::Domain(DomainError::InvalidInput { reason })
                })
        })
        .collect()
}

fn map_scene_asset_validation_error(error: dohc_engine_sync::SyncError) -> RuntimeError {
    match error {
        dohc_engine_sync::SyncError::RetryableState { .. } => {
            RuntimeError::YdocArtifactAssetsPending
        }
        error @ dohc_engine_sync::SyncError::ProjectionTooLarge { .. } => RuntimeError::Sync(error),
        dohc_engine_sync::SyncError::Storage(storage) => RuntimeError::Storage(storage),
        dohc_engine_sync::SyncError::FaultCrash => RuntimeError::OperationCrashed,
        _ => RuntimeError::YdocArtifactAssetsInvalid,
    }
}

fn validate_folded_scene_artifact_assets_on_store(
    store: &EngineStore,
    key: &DocKey,
    folded: &dohc_engine_collab::FoldedScene,
    assets: &[ArtifactAssetDescriptor],
) -> Result<Vec<String>, RuntimeError> {
    store.read_with(|conn| {
        dohc_engine_sync::validate_folded_scene_with_store(conn, key, folded)
            .map_err(map_scene_asset_validation_error)?;
        let live_asset_ids: HashSet<&str> = folded
            .elements
            .iter()
            .filter(|element| {
                element.get("type").and_then(serde_json::Value::as_str) == Some("image")
            })
            .filter_map(|element| element.get("fileId").and_then(serde_json::Value::as_str))
            .collect();
        for asset in assets {
            if live_asset_ids.contains(asset.id.as_str()) {
                continue;
            }
            let folded_asset = folded
                .assets
                .get(&asset.id)
                .ok_or(RuntimeError::YdocArtifactAssetsInvalid)?;
            dohc_engine_sync::validate_scene_asset_with_store(conn, key, folded_asset)
                .map_err(map_scene_asset_validation_error)?;
        }
        pending_scene_asset_jobs(conn, key, assets)
    })
}

/// The jobs that still owe these images their files. Undo can restore an
/// image with a newer write after deletion cancelled its first one. Switch
/// job generations are timestamps and cannot supersede a moment order.
fn pending_scene_asset_jobs(
    conn: &rusqlite::Connection,
    key: &DocKey,
    assets: &[ArtifactAssetDescriptor],
) -> Result<Vec<String>, RuntimeError> {
    let mut pending_jobs = Vec::new();
    if assets.is_empty() {
        return Ok(pending_jobs);
    }
    let mut statement = conn
        .prepare_cached(
            "SELECT j.job_id, j.status FROM materialization_jobs j
             WHERE j.workspace_id = ?1 AND j.target_path = ?2
               AND j.content_sha256 = ?3 AND j.operation = 'write'
               AND j.status != 'complete'
               AND (j.status != 'cancelled' OR j.job_id GLOB 'version-switch-*' OR NOT EXISTS (
                   SELECT 1 FROM materialization_jobs newer
                   WHERE newer.workspace_id = j.workspace_id AND newer.target_path = j.target_path
                     AND newer.content_sha256 = j.content_sha256 AND newer.operation = 'write'
                     AND newer.status IN ('pending','complete')
                     AND newer.job_id NOT GLOB 'version-switch-*'
                     AND newer.target_generation > j.target_generation
               ))
             ORDER BY j.job_id",
        )
        .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
    for asset in assets {
        let jobs = statement
            .query_map(params![key.workspace_id, asset.path, asset.sha256], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
        for job in jobs {
            let (job_id, status) =
                job.map_err(|error| DomainError::Storage(StorageError::corrupt_public(error)))?;
            if status == "cancelled" {
                return Err(RuntimeError::YdocArtifactAssetsInvalid);
            }
            pending_jobs.push(job_id);
        }
    }
    Ok(pending_jobs)
}

fn scene_asset_descriptors_from_folded(
    folded: &dohc_engine_collab::FoldedScene,
) -> Vec<ArtifactAssetDescriptor> {
    folded
        .referenced_asset_ids
        .iter()
        .filter_map(|id| folded.assets.get(id))
        .cloned()
        .collect()
}

fn project_ydoc_on_store(
    store: &EngineStore,
    key: &DocKey,
    doc: &Ydoc,
    content_kind: ContentKind,
) -> Result<Projection, RuntimeError> {
    store.read_with(|conn| {
        dohc_engine_sync::project_ydoc_with_store(conn, key, doc, content_kind)
            .map_err(RuntimeError::from)
    })
}

/// The document a settle projects, which a held change's review must project
/// too. While the adopted owner's own edits wait for the relay, a live
/// settlement projects only what the relay accepted: its file and moment
/// never carry the private tail, and the native head keeps it.
pub(super) fn settle_source<'a>(
    doc: &'a Ydoc,
    live_audit: Option<&'a dohc_engine_collab::live_update_application::LiveSettlementAudit>,
) -> Result<&'a Ydoc, RuntimeError> {
    let doc = live_audit
        .and_then(|audit| audit.accepted_prefix())
        .unwrap_or(doc);
    // A doc holding unintegrated remote updates (missing cross-origin
    // dependency) must not settle: the projection would omit pending remote
    // content and last_settled_sha would record that incomplete artifact as
    // settled — the CRDT then advances past a stale file.
    if doc.has_pending_dependencies() {
        return Err(dohc_engine_collab::CollabError::MissingDependencies.into());
    }
    Ok(doc)
}

/// What a settle writes for `doc`. A held change's review projects through
/// this too, so it shows the bytes the save would write.
pub(super) fn settle_projection(
    store: &EngineStore,
    key: &DocKey,
    doc: &Ydoc,
    content_kind: ContentKind,
    reader_resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
    use_reader: bool,
) -> Result<Projection, RuntimeError> {
    if use_reader {
        project_ydoc_on_store_with_reader(store, key, doc, content_kind, reader_resolver)
    } else {
        project_ydoc_on_store(store, key, doc, content_kind)
    }
}

fn project_ydoc_on_store_with_reader(
    store: &EngineStore,
    key: &DocKey,
    doc: &Ydoc,
    content_kind: ContentKind,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
) -> Result<Projection, RuntimeError> {
    store.read_with(|conn| {
        dohc_engine_sync::project_ydoc_with_reader(conn, key, doc, content_kind, resolver)
            .map_err(RuntimeError::from)
    })
}

/// Store one image's bytes and make them the head of its derived path.
/// False means the path already holds exactly these bytes.
fn install_scene_asset_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    asset: &SceneSeedAsset,
    summary: &str,
    correlation_id: Option<&str>,
    now_ms: i64,
) -> Result<bool, CollabError> {
    let stored_sha = put_binary_blob(tx, &asset.bytes)?;
    if stored_sha != asset.descriptor.sha256 {
        return Err(CollabError::Corrupt {
            reason: "scene asset content address changed while storing bytes".to_owned(),
        });
    }
    let existing: Option<(String, Option<String>)> = tx
        .query_row(
            "SELECT COALESCE(s.content_kind, 'text'), s.binary_sha256 \
             FROM path_aliases a JOIN snapshots s \
               ON s.workspace_id = a.workspace_id \
              AND s.version_id = a.version_id AND s.object_id = a.object_id \
             WHERE a.workspace_id = ?1 AND a.version_id = ?2 AND a.path = ?3",
            params![key.workspace_id, key.version_id, asset.descriptor.path],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|error| CollabError::Corrupt {
            reason: format!("scene asset head lookup failed: {error}"),
        })?;
    if let Some((kind, sha256)) = existing {
        if kind == "binary" && sha256.as_deref() == Some(&asset.descriptor.sha256) {
            return Ok(false);
        }
        return Err(CollabError::Corrupt {
            reason: "scene asset path is already bound to different content".to_owned(),
        });
    }
    let version_is_active: bool = tx
        .query_row(
            "SELECT ?2 = COALESCE( \
                 (SELECT version_id FROM active_versions WHERE workspace_id = ?1), \
                 (SELECT main_version_id FROM versioned_workspaces WHERE workspace_id = ?1))",
            params![key.workspace_id, key.version_id],
            |row| row.get(0),
        )
        .map_err(|error| CollabError::Corrupt {
            reason: format!("scene asset active-version lookup failed: {error}"),
        })?;
    dohc_engine_domain::write_binary_file_in_tx(
        tx,
        &dohc_engine_domain::WriteBinaryFile {
            workspace_id: key.workspace_id.clone(),
            version_id: key.version_id.clone(),
            object_id: asset.object_id.clone(),
            path: asset.descriptor.path.clone(),
            binary_sha256: asset.descriptor.sha256.clone(),
            moment_id: asset.moment_id.clone(),
            metadata_origin: "ydoc".to_owned(),
            metadata_summary: Some(summary.to_owned()),
            metadata_correlation_id: correlation_id.map(str::to_owned),
            author_json: None,
            materialize: version_is_active.then_some(Preimage::Absent),
            now_ms,
        },
    )
    .map_err(|error| CollabError::Corrupt {
        reason: format!("scene asset head write failed: {error}"),
    })?;
    journal_moment_outbound_in_tx(tx, &key.workspace_id, &asset.moment_id, false).map_err(
        |error| CollabError::Corrupt {
            reason: format!("scene asset outbound journal failed: {error}"),
        },
    )?;
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
fn ydoc_put_scene_asset_on_store(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    key: &DocKey,
    file: dohc_engine_collab::ImportedSceneFile,
    reserved_bytes: usize,
    write_id: &str,
    now_ms: i64,
    token: &CancellationToken,
    restore_generation: Option<i64>,
) -> Result<YdocPutSceneAsset, RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    store.read_with(|conn| {
        dohc_engine_collab::live_update_application::require_restore_generation(
            conn,
            key,
            restore_generation,
        )
    })?;
    let descriptor = scene_asset_descriptor(key, &file)?;
    let data_url_bytes =
        dohc_engine_collab::scene_data_url_len(&descriptor.mime_type, file.bytes.len())?;
    let cached_doc = store.read_with(|conn| doc_cache.doc_for_consumer(conn, key))?;
    let cold_doc = if cached_doc.is_none() {
        dohc_engine_collab::load_persisted(store, key)?.map(|persisted| persisted.doc)
    } else {
        None
    };
    let empty_doc = Ydoc::wire();
    let doc = cached_doc.or(cold_doc.as_ref()).unwrap_or(&empty_doc);
    // The save embeds every image, so the limit is on the whole Sketch. An
    // image it already shows adds one more element and no second copy.
    let already_shown = doc.fold_scene().elements.iter().any(|element| {
        element.get("type").and_then(serde_json::Value::as_str) == Some("image")
            && element.get("isDeleted") != Some(&serde_json::Value::Bool(true))
            && element.get("fileId").and_then(serde_json::Value::as_str)
                == Some(descriptor.id.as_str())
    });
    let saved_bytes = match project_ydoc_on_store(store, key, doc, ContentKind::Scene) {
        Ok(projection) => projection.content.len(),
        Err(RuntimeError::Sync(dohc_engine_sync::SyncError::ProjectionTooLarge {
            actual_bytes,
            ..
        })) => actual_bytes,
        Err(RuntimeError::Sync(error)) => return Err(map_scene_asset_validation_error(error)),
        Err(error) => return Err(error),
    };
    let actual_bytes = saved_bytes
        .saturating_add(if already_shown { 0 } else { data_url_bytes })
        .saturating_add(reserved_bytes)
        .saturating_add(SCENE_IMAGE_JSON_ALLOWANCE_BYTES);
    if actual_bytes > MAX_SCENE_FILE_BYTES {
        return Ok(YdocPutSceneAsset::TooLarge {
            actual_bytes,
            limit_bytes: MAX_SCENE_FILE_BYTES,
        });
    }
    // The same image added on two devices apart from each other is one file,
    // so its object comes from its path alone. Each device's write is still
    // its own history entry.
    let coordinates = format!(
        "{}\0{}\0{}",
        key.workspace_id, key.version_id, descriptor.path
    );
    let mut asset = SceneSeedAsset {
        object_id: format!("scene-asset-object-{}", hex_sha256(coordinates.as_bytes())),
        moment_id: format!(
            "moment-scene-asset-{}",
            hex_sha256(format!("{coordinates}\0{write_id}").as_bytes())
        ),
        descriptor,
        bytes: file.bytes,
    };
    let outcome = store.write_with(&NoFaults, |tx| {
        match dohc_engine_sync::validate_scene_asset_with_store(tx, key, &asset.descriptor) {
            Ok(()) => {}
            Err(dohc_engine_sync::SyncError::RetryableState { .. }) => {
                // A deleted image's object cannot be bound to its path again.
                let object_retired: bool = tx
                    .query_row(
                        "SELECT EXISTS(SELECT 1 FROM file_objects o WHERE o.object_id = ?1 \
                           AND NOT EXISTS(SELECT 1 FROM path_aliases a \
                             WHERE a.workspace_id = ?2 AND a.version_id = ?3 \
                               AND a.object_id = o.object_id))",
                        params![asset.object_id, key.workspace_id, key.version_id],
                        |row| row.get(0),
                    )
                    .map_err(StorageError::corrupt_public)?;
                if object_retired {
                    asset.object_id = format!(
                        "scene-asset-object-{}",
                        hex_sha256(asset.moment_id.as_bytes())
                    );
                }
                install_scene_asset_in_tx(tx, key, &asset, "Added a sketch image", None, now_ms)?;
            }
            Err(error) => return Err(map_scene_asset_validation_error(error)),
        }
        pending_scene_asset_jobs(tx, key, std::slice::from_ref(&asset.descriptor))
    })?;
    match outcome {
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
        TxnOutcome::Committed(pending_jobs) => Ok(YdocPutSceneAsset::Stored {
            asset: asset.descriptor,
            pending_jobs,
        }),
    }
}

#[allow(clippy::too_many_arguments)]
fn seed_scene_from_artifact_on_store(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    key: &DocKey,
    path: &str,
    artifact: &str,
    artifact_moment_id: &str,
    now_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<Vec<String>, RuntimeError> {
    const EMPTY_SCENE: &str = r#"{"type":"excalidraw","version":2,"source":"https://excalidraw.com","elements":[],"appState":{},"files":{}}"#;
    let imported = import_portable_scene(if artifact.trim().is_empty() {
        EMPTY_SCENE
    } else {
        artifact
    })
    .map_err(|error| match error {
        dohc_engine_collab::SceneImportError::Invalid { reason } => {
            RuntimeError::Domain(DomainError::InvalidInput { reason })
        }
    })?;
    let assets = plan_scene_seed_assets(key, path, artifact_moment_id, imported.files)?;
    let asset_update = encode_scene_asset_records(&scene_asset_records(&assets)?).map_err(
        |error| match error {
            dohc_engine_collab::SceneImportError::Invalid { reason } => {
                RuntimeError::Domain(DomainError::InvalidInput { reason })
            }
        },
    )?;
    let seed_update = dohc_engine_collab::merge_updates(&[imported.initial_update, asset_update])?;
    let artifact_sha256 = hex_sha256(artifact.as_bytes());
    // Groups the asset moments in history. Not an idempotency key: archive
    // deletes the lineage, but a request ledger row would outlive it.
    let correlation_id = format!(
        "ydoc-scene-seed-{}",
        hex_sha256(
            format!(
                "{}\0{}\0{}\0{}\0{}",
                key.workspace_id,
                key.version_id,
                key.object_id,
                artifact_moment_id,
                artifact_sha256
            )
            .as_bytes()
        )
    );
    // Only the jobs of head writes that were actually enqueued: a planned
    // asset whose content-addressed path already holds matching content takes
    // the `continue` below and creates no moment, and counting it as a
    // materialization job would reject the open as pending forever. The
    // guarded closure can run again after a crash retry, so it rebuilds the
    // list from scratch each attempt.
    let mut created_job_ids: Vec<String> = Vec::new();
    let outcome = dohc_engine_collab::record_local_update(
        store,
        doc_cache,
        key,
        &seed_update,
        dohc_engine_collab::LocalAppend {
            marker: Some(dohc_engine_collab::MarkerCreation {
                path: Some(path),
                content_kind: ContentKind::Scene,
                regime: Regime::LocalOnly,
            }),
            ensure_parent_row: true,
            require_empty_lineage: true,
            is_seed: true,
            seed_source_sha256: Some(&artifact_sha256),
            ..Default::default()
        },
        faults,
        now_ms,
        |tx, _, _update_sha| {
            created_job_ids.clear();
            // The drawing's file is the artifact this seed imported, so the
            // lineage is not ahead of it until another update lands.
            settlement::record_settlement_in(
                tx,
                key,
                &Settlement {
                    sha256: None,
                    moment_order: None,
                    path: None,
                    coverage: Coverage::Head,
                },
                now_ms,
            )?;
            for asset in &assets {
                if install_scene_asset_in_tx(
                    tx,
                    key,
                    asset,
                    "Imported drawing asset",
                    Some(&correlation_id),
                    now_ms,
                )? {
                    created_job_ids.push(dohc_engine_domain::binary_write_job_id(&asset.moment_id));
                }
            }
            Ok(())
        },
    )?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RuntimeError::OperationCrashed);
    }
    Ok(created_job_ids)
}

/// A document's file has existed when its version records a moment for it, or
/// when an open found the file before any moment did. Capture's retire of a
/// deleted file removes the head and the document's Y.Doc rows, but adds a
/// moment, so the answer survives the delete.
fn ydoc_file_has_existed_on_store(
    store: &mut EngineStore,
    key: &DocKey,
    seen_on_disk: bool,
) -> Result<bool, RuntimeError> {
    let coordinates = params![key.workspace_id, key.version_id, key.object_id];
    if seen_on_disk {
        let recorded = store.write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT OR IGNORE INTO ydoc_files_seen (workspace_id, version_id, object_id) \
                 VALUES (?1, ?2, ?3)",
                coordinates,
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })?;
        if matches!(recorded, TxnOutcome::Crashed { .. }) {
            return Err(RuntimeError::OperationCrashed);
        }
        return Ok(true);
    }
    Ok(store.read_with(|conn| {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_files_seen \
               WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3) \
             OR EXISTS(SELECT 1 FROM moments \
               WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3)",
            coordinates,
            |row| row.get(0),
        )
        .map_err(StorageError::corrupt_public)
    })?)
}

fn retired_artifact(store: &EngineStore, key: &DocKey, absent: bool) -> Result<bool, RuntimeError> {
    Ok(absent
        && dohc_engine_collab::read_marker(store, key)?
            .is_some_and(|marker| marker.regime == Regime::LocalOnly)
        && dohc_engine_collab::read_last_settled_sha(store, key)?.is_some())
}

fn rebuild_synced_format_one(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    key: &DocKey,
    now_ms: i64,
) -> Result<(Option<String>, Vec<String>), RuntimeError> {
    use dohc_engine_sync::FormatTwoConversion::{DoesNotFit, NotNow};
    doc_cache.remove(key);
    match store.write_with(&NoFaults, |tx| {
        dohc_engine_sync::convert_note_to_format_two_in_tx(tx, key, now_ms)
    })? {
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
        TxnOutcome::Committed((NotNow(reason), ..)) => Err(RuntimeError::Sync(
            dohc_engine_sync::SyncError::RetryableState {
                reason: if reason == "open-elsewhere" {
                    "ydoc-note-format-one-live"
                } else {
                    "ydoc-note-format-one-waiting"
                },
            },
        )),
        TxnOutcome::Committed((DoesNotFit(_), ..)) => Err(RuntimeError::Collab(
            dohc_engine_collab::CollabError::MarkdownNotRepresentable,
        )),
        TxnOutcome::Committed((_, kept)) => {
            let jobs = store.read_with(|conn| {
                pending_jobs_at(conn, &key.workspace_id, kept.as_deref())
                    .map_err(StorageError::persist_public)
            })?;
            Ok((kept, jobs))
        }
    }
}

fn pending_jobs_at(
    conn: &rusqlite::Connection,
    workspace_id: &str,
    path: Option<&str>,
) -> rusqlite::Result<Vec<String>> {
    let Some(path) = path else {
        return Ok(Vec::new());
    };
    conn.prepare(
        "SELECT job_id FROM materialization_jobs          WHERE workspace_id=?1 AND target_path=?2 AND status='pending'",
    )?
    .query_map(params![workspace_id, path], |row| row.get(0))?
    .collect()
}

fn conflict_open_for_key(store: &EngineStore, key: &DocKey) -> Result<bool, RuntimeError> {
    Ok(store.read_with(|conn| {
        dohc_engine_sync::open_sync_conflict_for_object(
            conn,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
        )
        .map(|conflict| conflict.is_some())
    })?)
}

struct PreparedYdocOpen {
    head: Option<dohc_engine_domain::TextSnapshot>,
    head_sha: Option<String>,
    key: DocKey,
    expected_key_matches: bool,
    restore_generation: Option<i64>,
    conflict_after_drain: bool,
}

#[allow(clippy::too_many_arguments)]
fn prepare_ydoc_open_prefix(
    store: &mut EngineStore,
    workspace_id: &str,
    now_ms: i64,
    drain_deferred: bool,
    expected_key: Option<&DocKey>,
    version_id: &str,
    path: &str,
    token: &CancellationToken,
) -> Result<PreparedYdocOpen, RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    let canonical_path = validate_addressable_plaintext_path(path)?;
    if dohc_engine_files::placement_is_held_in(store, workspace_id, &canonical_path)? {
        return Err(RuntimeError::CaptureFileHeld {
            path: canonical_path,
        });
    }
    // Bootstrap: the first live doc in an empty workspace must be creatable —
    // without this, read_text errors VersionNotFound before the absent-path
    // flow can run (capture normally creates main, but nothing has captured).
    ensure_mutation_version_on_store(store, workspace_id, version_id, now_ms, &NoFaults)?;
    let head =
        VersionedTextStore::new(store).read_text(workspace_id, version_id, &canonical_path)?;
    let head_sha = head.as_ref().map(|snapshot| snapshot.blob_sha256.clone());
    let object_id = match head.as_ref() {
        Some(snapshot) => snapshot.object_id.clone(),
        None => {
            // NO HEAD: the entered version does not contain this path. The
            // daemon still binds an empty doc, because that is how a file the
            // user just created (written to disk, not yet captured) becomes
            // editable. The open reports `head: "absent"` and the consumer
            // decides whether that is a creation or a path the version does
            // not have — the contract it applies is stated on
            // `WorkspaceEngineCapture.openYDocSession`
            // (apps/desktop/src/workspaces/workspaceEngineCapture.ts).
            let derived = derive_capture_object_id(workspace_id, version_id, &canonical_path);
            // A derived id still live at another alias means this path's
            // former file was renamed away: capture's locked resolution mints
            // an order-disambiguated id for that case, which open-time cannot
            // reserve pre-commit. Reusing the derived id would graft the new
            // document onto the renamed file's lineage, so refuse; a capture
            // or local write creates the path and reopening resumes normally.
            let collides = store.read_with(|conn| {
                dohc_engine_domain::object_has_live_alias(conn, workspace_id, &derived)
            })?;
            if collides {
                return Err(RuntimeError::Collab(
                    dohc_engine_collab::CollabError::ObjectAliasCollision,
                ));
            }
            derived
        }
    };
    let key = DocKey::new(workspace_id, version_id, object_id)?;
    let expected_key_matches = expected_key.is_none_or(|expected| *expected == key);
    let restore_generation = store.read_with(|conn| {
        dohc_engine_collab::live_update_application::restore_generation(conn, &key)
    })?;
    // An open sync conflict on this object freezes the open as well as the
    // settle: the claimed lineage may be a peer's unreviewed base, and
    // serving it would put the editor on the very side the conflict
    // preserves the head against — the user types into unreviewed content
    // and resolution rewrites the lineage under the live client. Refuse
    // with the same reason the settle freeze uses; resolution lifts both.
    // Refuse an existing conflict before changing the lineage or draining.
    // If the drain opens a conflict, return its record facts with the refusal.
    // A conflict a queued row opened before its drain waited is that drain's
    // own, so this open checks it after the drain and reports it the same way.
    let mut conflict_after_drain = false;
    if expected_key_matches && conflict_open_for_key(store, &key)? {
        conflict_after_drain = drain_deferred
            && restore_generation.is_none()
            && store
                .read_with(|conn| dohc_engine_sync::deferred_ydoc_opened_conflict(conn, &key))?;
        if !conflict_after_drain {
            return Err(dohc_engine_domain::DomainError::InvalidInput {
                reason: "ydoc-conflict-open",
            }
            .into());
        }
    }
    Ok(PreparedYdocOpen {
        head,
        head_sha,
        key,
        expected_key_matches,
        restore_generation,
        conflict_after_drain,
    })
}

fn ydoc_open_probe_on_store(
    store: &mut EngineStore,
    workspace_id: &str,
    now_ms: i64,
    version_id: &str,
    path: &str,
    token: &CancellationToken,
) -> Result<YdocOpenProbe, RuntimeError> {
    let prepared = prepare_ydoc_open_prefix(
        store,
        workspace_id,
        now_ms,
        false,
        None,
        version_id,
        path,
        token,
    )?;
    Ok(YdocOpenProbe {
        key: prepared.key,
        head_blob_sha256: prepared.head_sha,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn ydoc_open_state_on_store(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    workspace_id: &str,
    now_ms: i64,
    drain_deferred: bool,
    expected_key: Option<&DocKey>,
    version_id: &str,
    path: &str,
    requested_content_kind: Option<ContentKind>,
    seed_from_artifact: bool,
    token: &CancellationToken,
) -> Result<YdocOpenState, RuntimeError> {
    let PreparedYdocOpen {
        head,
        head_sha,
        key,
        expected_key_matches,
        restore_generation,
        conflict_after_drain,
    } = prepare_ydoc_open_prefix(
        store,
        workspace_id,
        now_ms,
        drain_deferred,
        expected_key,
        version_id,
        path,
        token,
    )?;
    // Retired artifact: the path has NO head (deleted on disk, capture
    // retired the snapshot/alias) but a LOCAL-ONLY lineage that claims a
    // settled artifact survived (workspace teardown skips the prune).
    // Markdown-is-the-artifact: the user deleted the document, so reopening
    // must not resurrect the stale cache — and its retained last_settled_sha
    // would wedge the next settle in ConflictStaleTarget (head None vs a
    // settled expectation). Clear the lineage; the open proceeds as absent.
    // A crashed never-settled draft (last_settled NULL) still resurrects —
    // its CRDT rows are the only copy of the user's edits. Replicated
    // lineages are durable canonical and never clear here.
    // POST-LEASE only (same gating as the drain): the pre-lease probe must
    // stay side-effect-free — a second opener's probe running this clear
    // while the first session still holds the lease would delete the live
    // session's unmaterialized CRDT state out from under it.
    let mut kept_edits_path = None;
    let mut kept_edits_jobs = Vec::new();
    let mut preloaded_persisted: Option<Option<dohc_engine_collab::PersistedDoc>> = None;
    let is_retired =
        drain_deferred && expected_key_matches && retired_artifact(store, &key, head.is_none())?;
    let mut is_local_format_one = false;
    if drain_deferred
        && expected_key_matches
        && !is_retired
        && head.is_some()
        && dohc_engine_collab::read_marker(store, &key)?.is_some_and(|marker| {
            marker.regime == Regime::LocalOnly
                && marker.lineage_claim_status == LineageClaimStatus::Unclaimed
                && marker.content_kind == ContentKind::Richdoc
                && ydoc_marker_has_durable_state(&marker)
        })
    {
        let loaded = dohc_engine_collab::load_persisted(store, &key)?;
        is_local_format_one = loaded
            .as_ref()
            .is_some_and(|persisted| persisted.doc.note_schema_version() != 2);
        preloaded_persisted = Some(loaded);
    }
    if is_retired || is_local_format_one {
        // Validate persisted lineage integrity (and, for a retired local scene,
        // its referenced artifact assets) before any destructive row deletion
        // so a torn/corrupt lineage or invalid/pending scene asset surfaces
        // its error instead of erasing canonical rows.
        let loaded_for_reset = match preloaded_persisted.take() {
            Some(loaded) => loaded,
            None => dohc_engine_collab::load_persisted(store, &key)?,
        };
        if is_retired
            && let Some(persisted) = loaded_for_reset.as_ref()
            && persisted.marker.content_kind == ContentKind::Scene
        {
            let folded = persisted.doc.fold_scene();
            let assets = scene_asset_descriptors_from_folded(&folded);
            validate_folded_scene_artifact_assets_on_store(store, &key, &folded, &assets)?;
        }
        let unsaved = match head.as_ref() {
            Some(snapshot) if !ydoc_file_holds_head(store, &key, Some(snapshot))? => {
                loaded_for_reset
                    .map(|persisted| persisted.doc.project(ContentKind::Richdoc))
                    .transpose()?
                    .map(|projection| (snapshot.path.clone(), projection.content))
            }
            _ => None,
        };
        // Invalidate before the reset. A committed crash returns before the
        // actor can run any post-transaction hook.
        doc_cache.remove(&key);
        let cleared = store.write_with(&NoFaults, |tx| {
            if head.is_some() {
                dohc_engine_collab::set_aside_unclaimed_lineage_in_tx(tx, &key, now_ms)
                    .map_err(StorageError::persist_public)?;
            }
            let kept = match &unsaved {
                Some((path, markdown)) => dohc_engine_sync::keep_rebuilt_note_edits_in_tx(
                    tx, &key, path, markdown, now_ms,
                )
                .map_err(StorageError::persist_public)?,
                None => None,
            };
            let kept_jobs = pending_jobs_at(tx, &key.workspace_id, kept.as_deref())
                .map_err(StorageError::persist_public)?;
            dohc_engine_collab::author_coverage::reset_in(tx, &key, false)
                .map_err(StorageError::persist_public)?;
            tx.execute(
                "DELETE FROM ydoc_updates                  WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                params![key.workspace_id, key.version_id, key.object_id],
            )
            .map_err(StorageError::persist_public)?;
            tx.execute(
                "DELETE FROM ydoc_snapshots                  WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                params![key.workspace_id, key.version_id, key.object_id],
            )
            .map_err(StorageError::persist_public)?;
            tx.execute(
                "UPDATE ydoc_docs SET head_update_seq = 0, head_snapshot_seq = 0,                  last_settled_sha = NULL, settled_update_seq = NULL, seed_source_sha256 = NULL, updated_at_ms = ?4                  WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                params![key.workspace_id, key.version_id, key.object_id, now_ms],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>((kept, kept_jobs))
        })?;
        match cleared {
            TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
            TxnOutcome::Committed((kept, jobs)) => {
                kept_edits_path = kept;
                kept_edits_jobs = jobs;
            }
        }
    }
    // Re-converge before loading state: an envelope acked-but-deferred while
    // a previous session held the lease is only guaranteed to drain on that
    // session's ydoc.close — workspace.close, stale-handle eviction, and a
    // crash all skip it. The imported replication log is the durable pending
    // queue, and replaying an already-applied row is content-deduped, so
    // draining on every open makes the parked update land on the next use
    // of the doc no matter how the previous session ended.
    // The drain only runs for the key the CALLER'S LEASE covers: if the
    // path's owner changed between the RPC's probe and this post-lease read,
    // the derived key belongs to a different object — possibly one a live
    // session already holds — and draining it here would mutate that doc
    // behind its active editor with no event or resync signal. The RPC layer
    // rejects the mismatched open right after; skipping the drain keeps this
    // read side-effect-free for the foreign key.
    let mut drained = None;
    if drain_deferred
        && restore_generation.is_none()
        && expected_key_matches
        && dohc_engine_collab::read_marker(store, &key)?
            .is_some_and(|marker| marker.regime == Regime::Replicated)
    {
        // Validate the persisted replicated lineage before draining any
        // deferred updates: `drain_deferred_ydoc` reconstructs via
        // `load_doc_in`, which does not re-check the final head sequence and
        // could otherwise append a new seq on top of a torn head. When the
        // drain performs zero store writes, keep the loaded doc for reuse.
        let loaded_before_drain = match preloaded_persisted.take() {
            Some(loaded) => loaded,
            None => dohc_engine_collab::load_persisted(store, &key)?,
        };
        let changes_before_drain =
            store.read_with(|conn| Ok::<_, StorageError>(conn.total_changes()))?;
        // Only the POST-LEASE read drains: a pre-lease probe mutating the
        // lineage while another session holds the lease would advance state
        // behind the active editor with no event or resync signal.
        let (result, cleanup) = dohc_engine_sync::drain_deferred_ydoc_for_key_holding_cleanup(
            store, doc_cache, &key, &NoFaults,
        )?;
        // Its rows stay queued; once validation completes, the open runs
        // its checks again and this drain reports them.
        if let Some(pending) = result.waiting {
            return Err(RuntimeError::DrainWaiting(pending));
        }
        dohc_engine_sync::complete_deferred_ydoc_drain_cleanup(store, cleanup, &NoFaults)?;
        let changes_after_drain =
            store.read_with(|conn| Ok::<_, StorageError>(conn.total_changes()))?;
        if result.drained == 0 && changes_after_drain == changes_before_drain {
            preloaded_persisted = Some(loaded_before_drain);
        }
        drained = Some(result);
    }
    // A conflict the earlier check left to the drain is refused here even
    // when nothing drained.
    if (drained.is_some() || conflict_after_drain) && conflict_open_for_key(store, &key)? {
        return Err(RuntimeError::YdocOpenConflict {
            record_facts: drained
                .map(|drained| drained.record_facts)
                .unwrap_or_default(),
        });
    }
    if drain_deferred
        && restore_generation.is_none()
        && expected_key_matches
        && dohc_engine_collab::read_marker(store, &key)?.is_some_and(|marker| {
            marker.regime == Regime::Replicated
                && marker.lineage_claim_status == LineageClaimStatus::Exact
                && marker.content_kind == ContentKind::Richdoc
        })
    {
        let loaded = match preloaded_persisted.take() {
            Some(loaded) => loaded,
            None => dohc_engine_collab::load_persisted(store, &key)?,
        };
        if loaded
            .as_ref()
            .is_some_and(|persisted| persisted.doc.note_schema_version() != 2)
        {
            (kept_edits_path, kept_edits_jobs) =
                rebuild_synced_format_one(store, doc_cache, &key, now_ms)?;
            preloaded_persisted = None;
        } else {
            preloaded_persisted = Some(loaded);
        }
    }
    let record_facts = match drained {
        Some(drained) => {
            for declined in &drained.sharing_declined {
                eprintln!("engine: {declined}");
            }
            drained.record_facts
        }
        None => Vec::new(),
    };
    // A post-lease open starts a live session on this doc: prefer keeping its
    // cache entry resident (eviction order only; a leaked pin never affects
    // correctness).
    if drain_deferred && expected_key_matches {
        doc_cache.pin(&key);
    }
    let mut persisted = match preloaded_persisted {
        Some(loaded) => loaded,
        None => dohc_engine_collab::load_persisted(store, &key)?,
    };
    // "Existing" means durable DOC STATE, not a bare marker: a local-only
    // close prunes every CRDT row and leaves head_update_seq == 0
    // (the workspace file is the artifact). Reporting it as existing would
    // hand the client an empty doc with no seedContent — its next settle
    // would clobber the settled file. A pruned marker is seed-eligible
    // (the recordUpdate guard checks head_update_seq > 0), so the artifact
    // re-seeds the cache exactly like a first open. "Durable doc state"
    // means updates OR snapshots: a replicated lineage holding only its
    // base snapshot (head_update_seq == 0, head_snapshot_seq > 0) is
    // existing — reporting it absent would hand the client the base state
    // and a content seed, duplicating the artifact on the first seed apply.
    let mut lineage_existing = persisted
        .as_ref()
        .is_some_and(|persisted| ydoc_marker_has_durable_state(&persisted.marker));
    // A bare local marker is a remembered default, not a lineage: honor an
    // explicit caller kind and rewrite the row before any scene artifact seed
    // (re-proved bare inside the write transaction). Gating on
    // `expected_key_matches` prevents a mismatched post-lease open from
    // rewriting another object's marker while preserving non-draining internal
    // opens (e.g. collection relation cleanup).
    if expected_key_matches
        && let Some(requested) = requested_content_kind
        && !lineage_existing
        && let Some(loaded) = persisted.as_mut()
        && requested != loaded.marker.content_kind
        && loaded.marker.regime == Regime::LocalOnly
        && loaded.marker.lineage_claim_status == LineageClaimStatus::Unclaimed
    {
        match dohc_engine_collab::rewrite_bare_marker_content_kind(
            store, &key, requested, &NoFaults, now_ms,
        )? {
            TxnOutcome::Committed(true) => loaded.marker.content_kind = requested,
            // A raced update/seed made the marker non-bare between the read
            // and the write: the lineage owns its kind.
            TxnOutcome::Committed(false) => {}
            TxnOutcome::Crashed { .. } => {
                return Err(RuntimeError::OperationCrashed);
            }
        }
    }
    // Read before a scene seed below: a lineage this open seeds from its file
    // is not ahead of it.
    let unsettled = lineage_existing && !ydoc_file_holds_head(store, &key, head.as_ref())?;
    let mut seed_materialization_jobs = Vec::new();
    if drain_deferred
        && expected_key_matches
        && seed_from_artifact
        && requested_content_kind == Some(ContentKind::Scene)
        && !lineage_existing
        && let Some(artifact) = head.as_ref()
    {
        seed_materialization_jobs = seed_scene_from_artifact_on_store(
            store,
            doc_cache,
            &key,
            path,
            &artifact.text,
            &artifact.latest_moment_id,
            now_ms,
            &NoFaults,
        )?;
        persisted = dohc_engine_collab::load_persisted(store, &key)?;
        lineage_existing = persisted
            .as_ref()
            .is_some_and(|persisted| ydoc_marker_has_durable_state(&persisted.marker));
        if !lineage_existing {
            return Err(DomainError::StateCorrupt {
                reason: "scene artifact seed committed without durable Y.Doc state",
            }
            .into());
        }
    }
    let (
        content_kind,
        regime,
        initial_update,
        lineage_claim_id,
        artifact_assets,
        pending_asset_jobs,
    ) = match persisted {
        Some(persisted) => {
            let marker = &persisted.marker;
            let kind = marker.content_kind;
            let (artifact_assets, pending_asset_jobs) = if kind == ContentKind::Scene {
                let folded = persisted.doc.fold_scene();
                let artifact_assets = scene_asset_descriptors_from_folded(&folded);
                let pending_asset_jobs = validate_folded_scene_artifact_assets_on_store(
                    store,
                    &key,
                    &folded,
                    &artifact_assets,
                )?;
                (artifact_assets, pending_asset_jobs)
            } else {
                (Vec::new(), Vec::new())
            };
            (
                kind,
                marker.regime,
                persisted.doc.encode_full_state(),
                marker.lineage_claim_id.clone(),
                artifact_assets,
                pending_asset_jobs,
            )
        }
        None => {
            let doc = Ydoc::wire();
            (
                // PLAINTEXT default when the caller does not specify: the
                // plaintext surfaces open without a contentKind; richdoc
                // callers (the desktop's rich-doc IPC path) pass the kind
                // explicitly.
                requested_content_kind.unwrap_or(ContentKind::Plaintext),
                Regime::LocalOnly,
                doc.encode_full_state(),
                None,
                Vec::new(),
                Vec::new(),
            )
        }
    };
    let seed_materialization_jobs = if content_kind == ContentKind::Scene {
        if !seed_materialization_jobs.is_empty() {
            let expected: HashSet<&str> = seed_materialization_jobs
                .iter()
                .map(String::as_str)
                .collect();
            if !pending_asset_jobs
                .iter()
                .all(|job| expected.contains(job.as_str()))
            {
                return Err(DomainError::StateCorrupt {
                    reason: "a seeded scene asset has an unexpected pending materialization",
                }
                .into());
            }
        }
        pending_asset_jobs
    } else {
        kept_edits_jobs
    };
    let lineage_originated_here = lineage_originated_here_on_store(store, &key)?;
    let seed = (content_kind != ContentKind::Scene && !lineage_existing)
        .then_some(head.as_ref())
        .flatten();
    let seed_schema_version = dohc_engine_collab::new_note_schema_version(content_kind);
    let seed_client_id = seed.map(|snapshot| {
        dohc_engine_collab::seed_client_id(
            &key,
            content_kind,
            seed_schema_version,
            &snapshot.latest_moment_id,
            &snapshot.blob_sha256,
        )
    });
    let reshaped_seed_client_id = seed
        .filter(|_| content_kind == ContentKind::Richdoc && seed_schema_version == 2)
        .map(|snapshot| {
            dohc_engine_collab::reshaped_seed_client_id(
                &key,
                content_kind,
                &snapshot.latest_moment_id,
                &snapshot.blob_sha256,
            )
        });
    Ok(YdocOpenState {
        owner_seed_source: head.as_ref().map(|snapshot| {
            dohc_engine_collab::owner_base_source::OwnerSeedSource {
                require_exact: false,
                moment_id: snapshot.latest_moment_id.clone(),
                blob_sha256: snapshot.blob_sha256.clone(),
            }
        }),
        head_blob_sha256: head_sha,
        key,
        content_kind,
        regime,
        initial_update,
        lineage_existing,
        unsettled,
        lineage_claim_id,
        lineage_originated_here,
        restore_generation,
        seed_content: seed_client_id.and(head).map(|snapshot| snapshot.text),
        seed_client_id,
        reshaped_seed_client_id,
        seed_schema_version,
        kept_edits_path,
        artifact_assets,
        seed_materialization_jobs,
        record_facts,
    })
}

#[allow(clippy::too_many_arguments)]
pub(super) fn ydoc_record_update_on_store(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    key: &DocKey,
    path: &str,
    content_kind: ContentKind,
    regime: Regime,
    update: &[u8],
    actor_origin_id: Option<String>,
    attribution: Option<ChangeAttribution>,
    expected_lineage_claim_id: Option<String>,
    require_empty_lineage: bool,
    seed_source: Option<dohc_engine_collab::owner_base_source::OwnerSeedSource>,
    request_id: Option<String>,
    claim_triggers: bool,
    now_ms: i64,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
    restore_generation: Option<i64>,
) -> Result<YdocAppend, RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    // Validation happens once, in the durable layer's `validate_update_bytes`,
    // inside the append transaction. The rows the transaction writes before it
    // (the path stamp, the ensured file_objects parent) roll back with the
    // rejection, so a malformed first seed cannot strand a bare file_objects
    // row for the deterministic object id (which regular writes then treat as
    // already existing).
    //
    // The origination decision is made inside the append transaction and read
    // after it commits, so a decline reported to the caller is one that
    // actually survived the commit.
    let mut sharing_declined: Option<SharingDeclined> = None;
    let mut automation_claims: Vec<dohc_engine_domain::AutomationClaim> = Vec::new();
    let reader_resolver = doc_cache.reader_resolver.clone();
    let preparations = doc_cache.retirement_preparations();
    // An exact replicated lineage journals the ydoc.update delta in the same
    // transaction as the append. This keeps blob-before-log order and TS
    // parity. Local-only lineages journal nothing; their workspace file is the
    // artifact.
    let journal_key = key.clone();
    let journal_path = path.to_owned();
    let journal_kind = content_kind;
    match dohc_engine_collab::record_local_update(
        store,
        doc_cache,
        key,
        update,
        dohc_engine_collab::LocalAppend {
            marker: Some(dohc_engine_collab::MarkerCreation {
                path: Some(path),
                content_kind,
                regime,
            }),
            actor_origin_id: actor_origin_id.as_deref(),
            attribution: attribution.as_ref(),
            lineage_guard: dohc_engine_collab::LineageGuard::Expect(
                expected_lineage_claim_id.as_deref(),
            ),
            // Parent row, seed guard, marker, append, and outbound journal all
            // commit in one transaction — no bare-parent crash window, and a
            // timed-out-commit seed retry dedupes inside the guard instead of
            // refusing seed-onto-existing-lineage.
            ensure_parent_row: true,
            restore_generation,
            require_empty_lineage,
            is_seed: seed_source.is_some(),
            seed_source_sha256: seed_source
                .as_ref()
                .map(|source| source.blob_sha256.as_str()),
            request_id: request_id.as_deref(),
        },
        faults,
        now_ms,
        |tx, outcome, _update_sha| {
            // Maintenance appends are accepted live state. Their file index waits for settlement.
            if !claim_triggers
                && actor_origin_id.as_deref() == Some("engine")
                && attribution.is_none()
                && !super::collections::synchronize_collection_index_from_head_in_tx(tx, key, path)
                    .map_err(|error| CollabError::Storage(StorageError::persist_public(error)))?
            {
                dohc_engine_domain::synchronize_collection_frontmatter_index_in_tx(
                    tx,
                    &key.workspace_id,
                    &key.version_id,
                    &key.object_id,
                    &serde_json::json!({}),
                )
                .map_err(|error| CollabError::Storage(StorageError::persist_public(error)))?;
            }
            if !journal_local_append_in_tx(
                tx,
                &journal_key,
                &journal_path,
                journal_kind,
                update,
                actor_origin_id.as_deref(),
                attribution.as_ref(),
                seed_source.as_ref(),
                reader_resolver.as_deref(),
                &preparations,
                &mut sharing_declined,
                outcome,
                now_ms,
            )? {
                return Ok(());
            }
            // The origin-device automation trigger (ADR 0008). This hook runs
            // only for ops this device journals — the sync apply path never
            // reaches it — so claiming here is origin-device execution by
            // construction. Same transaction as the append: a claim exists
            // exactly when the change it triggers on committed.
            // An engine-maintenance write (record id adoption, relation
            // cleanup) carries no attribution and is not a change anyone
            // authored: claiming on it would restart every chain at depth
            // zero and wake nothing, so those callers pass false.
            if let (true, Some(facts)) = (claim_triggers, outcome.record_facts.as_ref()) {
                automation_claims = dohc_engine_domain::claim_automation_triggers_in_tx(
                    tx,
                    &journal_key.workspace_id,
                    facts,
                    now_ms,
                )
                .map_err(|error| dohc_engine_collab::CollabError::Corrupt {
                    reason: format!("automation claim insert failed: {error}"),
                })?;
            }
            Ok(())
        },
    )? {
        TxnOutcome::Committed(outcome) => {
            let marker = dohc_engine_collab::read_marker(store, key)?;
            let lineage_originated_here = match &marker {
                Some(marker) => store.read_with(|conn| {
                    dohc_engine_sync::lineage_originated_here(conn, key, marker)
                })?,
                None => false,
            };
            Ok(YdocAppend {
                settlement_requested: outcome.settlement_requested,
                outcome,
                sharing_declined,
                lineage_claim_id: marker.and_then(|marker| marker.lineage_claim_id),
                lineage_originated_here,
                automation_claims,
            })
        }
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

/// One recorded Y.Doc append, and what its origination attempt decided.
///
/// The append itself is [`AppendOutcome`]. `sharing_declined` is `Some` only
/// when this edit could have originated the lineage and did not — the edit
/// committed either way. The four ordinary reasons a lineage does not
/// originate stay silent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YdocAppend {
    /// The service queues settlement after recording releases the store writer.
    pub settlement_requested: bool,
    pub outcome: AppendOutcome,
    pub sharing_declined: Option<dohc_engine_sync::SharingDeclined>,
    pub lineage_claim_id: Option<String>,
    /// See [`dohc_engine_sync::lineage_originated_here`].
    pub lineage_originated_here: bool,
    /// Pending automation claims this append inserted (ADR 0008): one per
    /// subscribed automation, committed in the append's own transaction. The
    /// service emits `automation.claimed` for each, post-commit.
    pub automation_claims: Vec<dohc_engine_domain::AutomationClaim>,
}

/// Why a settle stops at the owed write `stopped` did not land. A conflicted
/// write makes the document's file changed on disk, as the head's own would.
/// A locked file says so, and one that may pass otherwise is retried; any
/// other needs someone to act, so a retry loop can't help.
fn owed_write_refusal(
    store: &EngineStore,
    owed: &[String],
    stopped: &StoppedReplay,
) -> Result<RuntimeError, RuntimeError> {
    let job = &owed[owed.len() - stopped.unlanded];
    let status = store.load_materialization_job(job)?.map(|job| job.status);
    Ok(match status {
        Some(JobStatus::Conflict) => dohc_engine_domain::DomainError::ConflictStaleTarget.into(),
        Some(JobStatus::Pending) if stopped.summary.file_locked > 0 => {
            MaterializeError::FileLocked.into()
        }
        Some(JobStatus::Pending) if stopped.summary.failed_in_passing() => {
            dohc_engine_sync::SyncError::RetryableState {
                reason: "settlement-materialization-pending",
            }
            .into()
        }
        Some(JobStatus::Pending) if stopped.summary.blocked > 0 => {
            MaterializeError::SymlinkTarget.into()
        }
        _ => RuntimeError::ActiveVersionMaterializationIncomplete {
            failed_jobs: stopped.unlanded + 1,
        },
    })
}

/// Whether every update in this lineage is in the version head, and no write
/// of that head to its path is outstanding, so an open has nothing to settle.
/// This reads the store only: it does not look at the file on disk, which the
/// desktop checks against the head at open. Every condition must hold, and any
/// doubt answers no:
/// - a settle, a seed, or a write of the head recorded the current update
///   sequence;
/// - the version head is what that write produced, or, for a drawing, the
///   artifact its only update imported at open;
/// - no write to the path is pending, and the newest one did not fail over
///   this head's bytes.
fn ydoc_file_holds_head(
    store: &EngineStore,
    key: &DocKey,
    head: Option<&dohc_engine_domain::TextSnapshot>,
) -> Result<bool, RuntimeError> {
    let Some(head) = head else {
        return Ok(false);
    };
    let holds: Option<bool> = store.read_with(|conn| {
        conn.query_row(
            "SELECT d.settled_update_seq IS d.head_update_seq \
               AND (COALESCE(d.last_settled_sha, d.seed_source_sha256) IS ?4 \
                    OR (d.content_kind = 'scene' AND d.last_settled_sha IS NULL \
                        AND d.seed_source_sha256 IS NULL \
                        AND d.head_update_seq = 1 AND d.head_snapshot_seq = 0)) \
               AND NOT EXISTS (SELECT 1 FROM materialization_jobs j \
                     WHERE j.workspace_id IN (?1, '') AND j.target_path = ?5 \
                       AND j.status = 'pending') \
               AND COALESCE((SELECT j.status = 'conflict' AND j.content_sha256 = ?4 \
                     FROM materialization_jobs j \
                     WHERE j.workspace_id IN (?1, '') AND j.target_path = ?5 \
                     ORDER BY j.created_at_ms DESC, j.rowid DESC LIMIT 1), 0) = 0 \
             FROM ydoc_docs d \
             WHERE d.workspace_id = ?1 AND d.version_id = ?2 AND d.object_id = ?3",
            params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                head.blob_sha256,
                head.path
            ],
            |row| row.get(0),
        )
        .optional()
        .map_err(StorageError::persist_public)
    })?;
    Ok(holds == Some(true))
}

fn application_audit_error(
    error: dohc_engine_collab::live_update_application::ApplicationError,
) -> RuntimeError {
    match error {
        dohc_engine_collab::live_update_application::ApplicationError::Storage(error) => {
            error.into()
        }
        error => error.into(),
    }
}

fn settlement_audit_error(
    error: dohc_engine_collab::live_update_application::ApplicationError,
) -> RuntimeError {
    match application_audit_error(error) {
        RuntimeError::Storage(error) => DomainError::Storage(error).into(),
        error => error,
    }
}

fn send_unchanged_owner_save(
    store: &mut EngineStore,
    key: &DocKey,
    moment_id: &str,
    faults: &dyn FaultInjector,
) -> Result<(), RuntimeError> {
    let publishes = store
        .read_with(|conn| {
            dohc_engine_collab::owner_outbox::release::owner_saves_publish_in(conn, key)
        })
        .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
    if !publishes {
        return Ok(());
    }
    match store.write_with(faults, |tx| {
        journal_owner_save_outbound_in_tx(tx, key, moment_id)
    })? {
        TxnOutcome::Committed(()) => Ok(()),
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

/// Record that the workspace file holds this lineage up to its current head,
/// for a settle that proved it without writing. An open that finds the two
/// still equal knows the lineage is not ahead of its file. For an accepted
/// prefix the file holds only accepted content, so the interval is consumed
/// and the native boundary stays below the owner's private tail.
#[allow(clippy::too_many_arguments)]
fn record_file_holds_head(
    store: &mut EngineStore,
    key: &DocKey,
    verified_projection_sha: Option<&str>,
    accepted_prefix: bool,
    faults: &dyn FaultInjector,
    path: &str,
    richdoc: bool,
    live_audit: Option<&dohc_engine_collab::live_update_application::LiveSettlementAudit>,
    current: &dohc_engine_domain::TextSnapshot,
    source_state_vector_sha256: &str,
    publication_state_bytes: Option<&[u8]>,
    now_ms: i64,
) -> Result<bool, RuntimeError> {
    if live_audit.is_none() {
        store.read_with(|conn| {
            dohc_engine_collab::owner_outbox::require_ordinary_settlement(conn, key)
        })?;
    }
    // An empty settlement publishes nothing, so it records nothing here.
    let live_audit = live_audit.filter(|audit| !audit.is_empty());
    let (head, settled, pending_empty, last_sha): (i64, Option<i64>, bool, Option<String>) = store.read_with(|conn| {
        conn.query_row(
            "SELECT head_update_seq, settled_update_seq, pending_authors_json='[]' \
             AND NOT EXISTS(SELECT 1 FROM ydoc_native_authors n WHERE n.workspace_id = ?1 \
             AND n.version_id = ?2 AND n.object_id = ?3 AND n.coverage = 'interval'), last_settled_sha FROM ydoc_docs \
             WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .map_err(StorageError::persist_public)
    })?;
    let holds_head = (accepted_prefix || settled == Some(head))
        && pending_empty
        && verified_projection_sha.is_none_or(|sha| last_sha.as_deref() == Some(sha));
    if holds_head && live_audit.is_none() {
        let pending_binding = richdoc
            && store.read_with(|conn| {
                conn.query_row(
                    "SELECT EXISTS (SELECT 1 FROM collection_records
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND file_path=?4
                 AND adoption_state IN ('pending','pending-lossless'))",
                    params![key.workspace_id, key.version_id, key.object_id, path],
                    |row| row.get::<_, bool>(0),
                )
                .map_err(StorageError::persist_public)
            })?;
        if !pending_binding {
            return Ok(false);
        }
    }
    let recorded = store.write_with(faults, |tx| -> Result<_, RuntimeError> {
        if !holds_head {
            let coverage = if accepted_prefix { Coverage::AcceptedPrefix } else { Coverage::Head };
            settlement::record_settlement_in(tx, key, &Settlement {
                sha256: verified_projection_sha, moment_order: None, path: None, coverage,
            }, now_ms)
            .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
        }
        if let Some(audit) = live_audit {
            let capture = audit.prepare_publication_state_in_tx(tx).map_err(DomainError::Storage)?;
            let state = match &capture {
                dohc_engine_collab::live_update_application::LiveSettlementPublicationState::New => Some(
                    publication_state_bytes.ok_or(DomainError::Storage(StorageError::StateCorrupt { source: None }))?,
                ),
                dohc_engine_collab::live_update_application::LiveSettlementPublicationState::Retained(bytes) => Some(bytes.as_slice()),
                dohc_engine_collab::live_update_application::LiveSettlementPublicationState::Unavailable => None,
            };
            let id = audit.record_in_tx(
                tx,
                &current.latest_moment_id,
                &current.blob_sha256,
                source_state_vector_sha256,
                now_ms,
            ).map_err(settlement_audit_error)?;
            if let Some(state) = state {
            audit.record_publication_state_in_tx(tx, &id, state).map_err(DomainError::Storage)?;
            }
            #[cfg(any(test, feature = "fault-injection"))]
            markdown_settlement_test_fault(tx)?;
            dohc_engine_sync::journal_live_settlement_in_tx(
                tx,
                &audit.binding().workspace_id,
                &id,
                now_ms,
            )
            .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
        }
        settled_collection_record_reconcile_required_in_tx(tx, key, path, richdoc).map_err(Into::into)
    })?;
    match recorded {
        TxnOutcome::Committed(required) => Ok(required),
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

fn reconcile_author_coverage(
    store: &mut EngineStore,
    key: &DocKey,
    now_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<bool, RuntimeError> {
    let unresolved: bool = store.read_with(|conn| {
        conn.query_row(
            "SELECT settle_prior_update_seq IS NOT NULL FROM ydoc_docs \
            WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .optional()
        .map(|value| value.unwrap_or(false))
        .map_err(StorageError::persist_public)
    })?;
    if !unresolved {
        return Ok(true);
    }
    match store.write_with(faults, |tx| {
        dohc_engine_collab::author_coverage::reconcile_in(tx, key, now_ms)
    })? {
        TxnOutcome::Committed(resolved) => Ok(resolved),
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

/// Leave a page that is set aside out of the folder. History has its text, so
/// its writes end as done rather than failed, and its authors stay credited.
fn end_write_of_page_set_aside(
    store: &mut EngineStore,
    key: &DocKey,
    now_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<(), RuntimeError> {
    match store.write_with(faults, |tx| {
        dohc_engine_collab::author_coverage::supersede_in(tx, key, now_ms)
    })? {
        TxnOutcome::Committed(()) => Ok(()),
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

fn compensate_author_coverage(
    store: &mut EngineStore,
    key: &DocKey,
    moment_id: &str,
    now_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<(), RuntimeError> {
    match store.write_with(faults, |tx| {
        dohc_engine_collab::author_coverage::compensate_in(tx, key, Some(moment_id), now_ms)
    })? {
        TxnOutcome::Committed(()) => Ok(()),
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

/// `taken_sha256` is an outside save the owner draft took in, which the
/// write may replace like its own last write.
fn ydoc_settle_disk_preimage(
    root_dir: &std::path::Path,
    path: &str,
    expected_sha256: Option<&str>,
    taken_sha256: Option<&str>,
    projected_sha256: &str,
) -> Result<Option<Preimage>, RuntimeError> {
    let state = probe_projection_target(root_dir, path, ProjectionTargetKind::Plaintext);
    match state {
        ProjectionTargetState::Absent if expected_sha256.is_none() => Ok(Some(Preimage::Absent)),
        ProjectionTargetState::Text { sha256 }
            if sha256 == projected_sha256
                || [expected_sha256, taken_sha256].contains(&Some(sha256.as_str())) =>
        {
            Ok(Some(Preimage::Present(sha256)))
        }
        // New File creates an empty artifact without a domain head. It is the
        // only untracked file a headless session can adopt without losing data.
        ProjectionTargetState::Text { sha256 }
            if expected_sha256.is_none() && sha256 == dohc_engine_storage::hex_sha256(b"") =>
        {
            Ok(Some(Preimage::Present(sha256)))
        }
        // Containment and transient-read failures retain the durable pending
        // job contract. Materialization classifies them without following an
        // unsafe path; a later settle replays the same committed job.
        ProjectionTargetState::UntrackedContent | ProjectionTargetState::Unreadable => Ok(None),
        ProjectionTargetState::Absent
        | ProjectionTargetState::Text { .. }
        | ProjectionTargetState::Binary { .. } => {
            Err(dohc_engine_domain::DomainError::ConflictStaleTarget.into())
        }
    }
}

fn restore_live_settlement_marker(
    store: &mut EngineStore,
    root: &std::path::Path,
    audit: &dohc_engine_collab::live_update_application::LiveSettlementAudit,
    moment: &str,
    markdown: &str,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    let b = audit.binding();
    if !store
        .read_with(|conn| audit.covers_projection_in(conn, moment, markdown))
        .map_err(application_audit_error)?
    {
        return Ok(());
    }
    let Some(job) = store.load_materialization_job(&format!("ydoc-mat_{moment}"))? else {
        return Ok(());
    };
    if job.workspace_id != b.workspace_id
        || job.target_path != b.current_path
        || job.content_sha256 != markdown
        || job.operation != dohc_engine_storage::MaterializationOperation::Write
        || !matches!(job.status, JobStatus::Conflict | JobStatus::Complete)
    {
        return Ok(());
    }
    let permitted_disk =
        || match probe_projection_target(root, &b.current_path, ProjectionTargetKind::Plaintext) {
            ProjectionTargetState::Absent => job.preimage == Preimage::Absent,
            ProjectionTargetState::Text { sha256 } => {
                sha256 == markdown || job.preimage == Preimage::Present(sha256)
            }
            _ => false,
        };
    if !permitted_disk() {
        return Err(DomainError::ConflictStaleTarget.into());
    }
    let outcome=store.write_with(faults,|tx| -> Result<(),RuntimeError> {
        if !audit.covers_projection_in(tx,moment,markdown).map_err(application_audit_error)? {return Err(DomainError::ConflictStaleTarget.into());}
        let matches:bool=tx.query_row(concat!("SELECT EXISTS(SELECT 1 FROM snapshots s JOIN moments m ON ", dohc_engine_domain::exclude_capture_recovery_sql!("m"), " AND m.workspace_id=s.workspace_id AND m.version_id=s.version_id AND m.object_id=s.object_id AND m.moment_id=s.latest_moment_id WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3 AND s.path=?4 AND s.latest_moment_id=?5 AND s.blob_sha256=?6 AND m.moment_order=?7) AND NOT EXISTS(SELECT 1 FROM materialization_jobs WHERE (workspace_id=?1 OR workspace_id='') AND target_path=?4 AND status='complete' AND job_id NOT LIKE 'version-switch-%' AND target_generation>?7)"),params![b.workspace_id,b.main_version_id,b.object_id,b.current_path,moment,markdown,job.target_generation],|row|row.get(0)).map_err(StorageError::persist_public)?;
        if !matches || !permitted_disk() {return Err(DomainError::ConflictStaleTarget.into());}
        let changed=tx.execute("UPDATE materialization_jobs SET status='pending',completed_at_ms=NULL WHERE job_id=?1 AND workspace_id=?2 AND target_path=?3 AND content_sha256=?4 AND target_generation=?5 AND status IN ('conflict','complete')",params![job.job_id,b.workspace_id,b.current_path,markdown,job.target_generation]).map_err(StorageError::persist_public)?;
        if changed!=1 {return Err(DomainError::ConflictStaleTarget.into());}
        // The mark belongs to this lineage at this path only.
        let key = DocKey { workspace_id: b.workspace_id.clone(), version_id: b.main_version_id.clone(), object_id: b.object_id.clone() };
        let marker = dohc_engine_collab::read_marker_in(tx, &key)?;
        if marker.is_some_and(|marker| marker.lineage_claim_id.as_deref() == Some(b.lineage_claim_id.as_str())
            && marker.path.as_deref() == Some(b.current_path.as_str())) {
            settlement::record_settlement_in(tx, &key, &Settlement {
                sha256: Some(markdown), moment_order: Some(job.target_generation), path: None, coverage: Coverage::Untouched,
            }, now_ms)?;
        }
        Ok(())
    })?;
    if matches!(outcome, TxnOutcome::Crashed { .. }) {
        return Err(RuntimeError::OperationCrashed);
    }
    Ok(())
}

fn settled_collection_record_reconcile_required_in_tx(
    conn: &rusqlite::Connection,
    key: &DocKey,
    path: &str,
    richdoc: bool,
) -> Result<bool, DomainError> {
    if !richdoc
        || !is_collection_record_bound_in_tx(
            conn,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
        )?
    {
        return Ok(false);
    }
    let mismatch = collection_record_id_mismatch_in_tx(
        conn,
        &key.workspace_id,
        &key.version_id,
        &[path.to_owned()],
    )?;
    if mismatch {
        return Ok(true);
    }
    conn.execute(
        "UPDATE collection_records SET adoption_state='adopted'
        WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND file_path=?4
        AND adoption_state IN ('pending','pending-lossless')",
        params![key.workspace_id, key.version_id, key.object_id, path],
    )
    .map_err(StorageError::persist_public)?;
    Ok(false)
}

#[cfg(test)]
fn settled_collection_record_reconcile_required(
    store: &mut EngineStore,
    key: &DocKey,
    path: &str,
    richdoc: bool,
    faults: &dyn FaultInjector,
) -> Result<bool, RuntimeError> {
    match store.write_with(faults, |tx| {
        settled_collection_record_reconcile_required_in_tx(tx, key, path, richdoc)
    })? {
        TxnOutcome::Committed(required) => Ok(required),
        TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
    }
}

/// One settle of a note: what the caller expects of it, and why it settles.
pub(super) struct SettleRequest<'a> {
    pub(super) key: &'a DocKey,
    pub(super) path: &'a str,
    pub(super) content_kind: ContentKind,
    pub(super) lineage_claim_id: Option<&'a str>,
    pub(super) expected_head_sha: Option<String>,
    pub(super) restore_generation: Option<i64>,
    /// Apply deferred remote updates first, as a live session's settle does.
    pub(super) drain_deferred: bool,
    pub(super) use_reader: bool,
    pub(super) consent: Option<&'a MarkdownConversionConsent>,
    pub(super) purpose: SettlePurpose<'a>,
}

/// Why a note settles. The purpose names the settle's operation and the obligation a held or interrupted settle
/// leaves, and recovery rebuilds it from that row.
#[derive(Clone, Copy)]
pub(super) enum SettlePurpose<'a> {
    /// A live session's settle, or recovery replaying a session row.
    Session(&'a str),
    /// The owner's live stop settles the note before release.
    OwnerStop,
    /// A link rewrite settles the note before rewriting it.
    LinkBaseline,
    /// A Collection adopts the note. `content` replaces the projection only when it adds the record id.
    CollectionAdoption {
        operation: &'a str,
        content: Option<&'a str>,
    },
    /// A Collection relation cleanup settles its source note.
    RelationCleanup(&'a str),
    /// A live application settles the changes it accepted.
    Audited(&'a dohc_engine_collab::live_update_application::LiveSettlementAudit),
}

impl<'a> SettlePurpose<'a> {
    fn obligation_kind(self) -> WriteObligationKind {
        match self {
            Self::Session(_) => WriteObligationKind::Session,
            Self::OwnerStop => WriteObligationKind::OwnerStop,
            Self::LinkBaseline => WriteObligationKind::LinkBaseline,
            Self::CollectionAdoption { .. } => WriteObligationKind::CollectionAdoption,
            Self::RelationCleanup(_) => WriteObligationKind::RelationCleanup,
            Self::Audited(_) => WriteObligationKind::AuditedSettle,
        }
    }

    /// Names the settle's moment and its obligation row, so a replay reuses both.
    fn operation_id(self) -> String {
        match self {
            Self::Session(id)
            | Self::RelationCleanup(id)
            | Self::CollectionAdoption { operation: id, .. } => id.to_owned(),
            Self::OwnerStop => "owner-live-stop".to_owned(),
            Self::LinkBaseline => "link-rewrite-baseline".to_owned(),
            Self::Audited(audit) => audit.markdown_operation_id(),
        }
    }

    fn audit(self) -> Option<&'a dohc_engine_collab::live_update_application::LiveSettlementAudit> {
        match self {
            Self::Audited(audit) => Some(audit),
            _ => None,
        }
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn ydoc_settle_on_store(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    root_dir: &std::path::Path,
    request: &SettleRequest<'_>,
    self_writes: &dyn SelfWriteRecorder,
    now_ms: i64,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
    root_guard: Option<&dyn WorkspaceRootGuard>,
) -> Result<YdocSettleOutcome, RuntimeError> {
    super::store_root::check_root()?;
    let result = ydoc_settle_attempt_on_store(
        store,
        doc_cache,
        root_dir,
        request,
        self_writes,
        now_ms,
        faults,
        token,
        root_guard,
    );
    let (key, path, purpose) = (request.key, request.path, request.purpose);
    let (expected_lineage_claim_id, restore_generation) =
        (request.lineage_claim_id, request.restore_generation);
    let live_audit = purpose.audit();
    let operation_id = purpose.operation_id();
    if super::pending_reader_preparation(&result).is_some() {
        // Persist the retry before the async driver starts the requested preparation.
        let head = dohc_engine_collab::read_last_settled_sha(store, key)?
            .or_else(|| request.expected_head_sha.clone());
        match store.write_with(&NoFaults, |tx| -> Result<(), RuntimeError> {
            let marker =
                dohc_engine_collab::read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
            if marker.lineage_claim_id.as_deref() != expected_lineage_claim_id {
                return Err(CollabError::LineageWriteStale {
                    expected: expected_lineage_claim_id.map(ToOwned::to_owned),
                    observed: marker.lineage_claim_id,
                }
                .into());
            }
            let mut retry = SettleRetry {
                expected_head_sha256: head.clone(),
                restore_generation,
                use_reader: request.use_reader,
                head_update_seq: None,
            };
            let mut owed = WriteObligation {
                order: 0,
                key: key.clone(),
                lineage_claim_id: marker.lineage_claim_id.clone().unwrap_or_default(),
                operation_id: operation_id.clone(),
                kind: purpose.obligation_kind(),
                path: path.to_owned(),
                retry_inputs: live_audit
                    .map_or_else(|| retry.to_value(), |audit| audit.markdown_retry_inputs()),
                held_checkpoint_sha256: None,
                held_head_sha256: head.clone(),
                source_sha256: None,
                settled_head_sha256: None,
            };
            if live_audit.is_none() {
                dohc_engine_collab::owner_outbox::draft::require_ordinary_write(tx, key)?;
                dohc_engine_collab::live_update_application::require_restore_generation(
                    tx,
                    key,
                    restore_generation,
                )?;
                if let Some(retry) = write_obligations::AuditedRetry::adopted_owner_in(
                    tx,
                    key,
                    marker.head_update_seq,
                )? {
                    owed.kind = WriteObligationKind::AuditedSettle;
                    owed.operation_id = retry.operation_id();
                    owed.retry_inputs =
                        serde_json::to_value(retry).map_err(StorageError::persist_public)?;
                }
            }
            // A preparation retry must not erase a previously confirmed hold or its dismissal identity.
            if let Some(previous) = write_obligations::pending_in(tx, &key.workspace_id)?
                .into_iter()
                .find(|row| {
                    row.key == *key
                        && row.lineage_claim_id == owed.lineage_claim_id
                        && row.kind == owed.kind
                        && row.operation_id == owed.operation_id
                })
            {
                if owed.kind != WriteObligationKind::AuditedSettle {
                    retry.head_update_seq = previous.settle_retry()?.head_update_seq;
                    owed.retry_inputs = retry.to_value();
                }
                owed.held_checkpoint_sha256 = previous.held_checkpoint_sha256;
                owed.held_head_sha256 = previous.held_head_sha256;
            }
            if owed.kind == WriteObligationKind::AuditedSettle {
                write_obligations::record_audited_in(tx, &owed, now_ms)?;
            } else {
                write_obligations::record_in(tx, &owed, now_ms)?;
            }
            Ok(())
        })? {
            TxnOutcome::Committed(()) => {}
            TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
        }
    } else if matches!(&result, Ok(YdocSettleOutcome::Settled(_))) && live_audit.is_none() {
        // Equality and replay can complete a preparation intent without entering the write transaction.
        let lineage_claim_id = expected_lineage_claim_id.unwrap_or("");
        let obligation_kind = purpose.obligation_kind();
        let has_matching_pending: bool = store.read_with(|conn| {
            conn.prepare_cached(
                "SELECT EXISTS(\
                     SELECT 1 FROM markdown_write_obligations \
                     WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
                       AND lineage_claim_id=?4 AND operation_id=?5 AND kind=?6 \
                       AND completed=0\
                 )",
            )
            .and_then(|mut stmt| {
                stmt.query_row(
                    params![
                        key.workspace_id,
                        key.version_id,
                        key.object_id,
                        lineage_claim_id,
                        operation_id,
                        obligation_kind.as_str(),
                    ],
                    |row| row.get(0),
                )
            })
            .map_err(StorageError::corrupt_public)
        })?;
        if has_matching_pending {
            let owed =
                store.read_with(|conn| write_obligations::pending_in(conn, &key.workspace_id))?;
            for owed in owed.into_iter().filter(|owed| {
                owed.key == *key
                    && owed.lineage_claim_id == lineage_claim_id
                    && owed.operation_id == operation_id
                    && owed.kind == obligation_kind
            }) {
                match store.write_with(&NoFaults, |tx| {
                    write_obligations::complete_in(tx, &owed, now_ms)
                })? {
                    TxnOutcome::Committed(()) => {}
                    TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
                }
            }
        }
    }
    result
}

/// An ordinary settle writes only a note whose owner outbox is open and that no
/// restore fence holds. It checks before it projects and again as it commits.
fn require_ordinary_settle(
    conn: &rusqlite::Connection,
    key: &DocKey,
    restore_generation: Option<i64>,
) -> Result<(), CollabError> {
    dohc_engine_collab::owner_outbox::draft::require_ordinary_write(conn, key)?;
    dohc_engine_collab::live_update_application::require_restore_generation(
        conn,
        key,
        restore_generation,
    )
}

#[allow(clippy::too_many_arguments)]
fn ydoc_settle_attempt_on_store(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    root_dir: &std::path::Path,
    request: &SettleRequest<'_>,
    self_writes: &dyn SelfWriteRecorder,
    now_ms: i64,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
    root_guard: Option<&dyn WorkspaceRootGuard>,
) -> Result<YdocSettleOutcome, RuntimeError> {
    let (key, path, content_kind, purpose) = (
        request.key,
        request.path,
        request.content_kind,
        request.purpose,
    );
    let (expected_lineage_claim_id, restore_generation) =
        (request.lineage_claim_id, request.restore_generation);
    let (use_reader, conversion_consent) = (request.use_reader, request.consent);
    let operation_id = purpose.operation_id();
    let live_audit = purpose.audit();
    let (adoption, settled_content_override) = match purpose {
        SettlePurpose::CollectionAdoption { content, .. } => (true, content.map(ToOwned::to_owned)),
        _ => (false, None),
    };
    #[cfg(any(test, feature = "fault-injection"))]
    MARKDOWN_BEFORE_SETTLE
        .with(|slot| slot.borrow_mut().take())
        .map(|check| check(store))
        .transpose()?;
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    if live_audit.is_none() {
        store.read_with(|conn| require_ordinary_settle(conn, key, restore_generation))?;
    }
    // Refuse to settle a lineage that has no durable state: projecting a
    // fresh doc would be the empty string, and the projected write below
    // would clobber the existing file with it. A missing marker refuses with
    // NoMarker, and a pruned bare marker (local-only close) is the same
    // hazard: load_persisted returns Some with an empty doc, so the
    // durable-state predicate (updates OR snapshots) gates it, matching
    // ydoc.open's lineage-absent treatment.
    match dohc_engine_collab::read_marker(store, key)? {
        None => return Err(dohc_engine_collab::CollabError::NoMarker.into()),
        Some(marker) => {
            if !ydoc_marker_has_durable_state(&marker) {
                return Err(dohc_engine_collab::CollabError::NoMarker.into());
            }
            if marker.lineage_claim_id.as_deref() != expected_lineage_claim_id {
                return Err(dohc_engine_collab::CollabError::LineageWriteStale {
                    expected: expected_lineage_claim_id.map(ToOwned::to_owned),
                    observed: marker.lineage_claim_id,
                }
                .into());
            }
            // An open sync conflict on this object freezes the settle: the
            // lineage may hold a peer's base the user has not reviewed, and
            // settling would materialize it over the preserved head.
            // Resolution folds the choice into the lineage
            // (`fold_resolution_into_ydoc_in_tx`) and lifts the freeze.
            if store
                .read_with(|conn| {
                    dohc_engine_sync::open_sync_conflict_for_object(
                        conn,
                        &key.workspace_id,
                        &key.version_id,
                        &key.object_id,
                    )
                })?
                .is_some()
            {
                return Err(dohc_engine_domain::DomainError::InvalidInput {
                    reason: "ydoc-conflict-open",
                }
                .into());
            }
            // Acked-but-deferred remote envelopes must land before the
            // projection — but if any actually apply, the CLIENT's doc has
            // not seen them: settling would materialize content the user
            // never saw while they keep editing stale state. Refuse; the
            // client resyncs (which also drains) and settles again.
            // Engine-internal settles (collection adoption, relation
            // cleanup) pass `drain_deferred = false` and skip this drain,
            // like their opens. The rows stay queued for the next pull,
            // open, settle, or close; the later drain applies and projects the
            // remote content over whatever the pass settled.
            if request.drain_deferred
                && restore_generation.is_none()
                && marker.regime == Regime::Replicated
            {
                let drained = drain_deferred_ydoc_for_live_session_rpc(
                    store,
                    doc_cache,
                    key,
                    expected_lineage_claim_id,
                    faults,
                )?;
                if drained.drained > 0 {
                    // The drained facts ride the refusal: the drain committed
                    // them and consumed their queue rows, so this is their
                    // only crossing.
                    return Ok(YdocSettleOutcome::RemoteUpdatesPending {
                        record_facts: drained.record_facts,
                    });
                }
            }
        }
    }
    // What is at the path of a page that is set aside is the person's own, so
    // the page is saved in History only.
    let aside = store.read_with(|conn| {
        dohc_engine_domain::is_set_aside_in(conn, &key.workspace_id, &key.version_id, path)
    })?;
    if aside {
        end_write_of_page_set_aside(store, key, now_ms, faults)?;
    } else {
        reconcile_author_coverage(store, key, now_ms, faults)?;
    }
    let witness_resolver = doc_cache.reader_resolver.clone();
    let reader_resolver = if use_reader {
        doc_cache.reader_resolver.clone()
    } else {
        None
    };
    let cold_doc;
    let doc = match store.read_with(|conn| doc_cache.doc_for_consumer(conn, key))? {
        Some(cached) => cached,
        None => {
            cold_doc = match dohc_engine_collab::load_persisted(store, key)? {
                Some(persisted) => persisted.doc,
                None => return Err(dohc_engine_collab::CollabError::NoMarker.into()),
            };
            &cold_doc
        }
    };
    let settles_prefix = live_audit.is_some_and(|audit| audit.accepted_prefix().is_some());
    let doc = settle_source(doc, live_audit)?;
    // A settlement covering no accepted edit still projects, but publishes
    // nothing. Only its projection is kept locally, for a restore.
    let recorded_audit = live_audit.filter(|audit| !audit.is_empty());
    let publication_state_bytes = recorded_audit.map(|_| doc.encode_full_state());
    let mut projection = settle_projection(
        store,
        key,
        doc,
        content_kind,
        reader_resolver.as_deref(),
        use_reader,
    )?;
    // The in-band cap bounds only what the RESPONSE can carry as one wire
    // string — it must never gate the settle itself. Materialization writes
    // the file from `projection.content` down here, so an over-cap doc
    // settles and lands on disk exactly like any other; the response reports
    // `content: None` and the caller reads the file. (Refusing here instead
    // left the user's content in the CRDT and the workspace file at zero bytes.)
    //
    // The stale-head guard runs before the idempotent no-op: an external
    // capture ingest (or any same-object writer) must surface as
    // ConflictStaleTarget even when the projection itself is unchanged —
    // otherwise settle reports success and a close can prune without the
    // client ever resyncing over the divergence.
    //
    // The expectation derives from durable state (the lineage's last settle
    // sha) falling back to the caller-supplied OPEN-TIME head sha — never
    // from RPC-side session fields mutated after awaits, which a dropped
    // future (deadline firing after the actor committed a settle) leaves
    // stale and would turn every retry into a false conflict.
    let head_probe =
        VersionedTextStore::new(store).read_text(&key.workspace_id, &key.version_id, path)?;
    if let (Some(audit), Some(head)) = (live_audit, head_probe.as_ref())
        && dohc_engine_collab::read_last_settled_sha(store, key)?.as_deref()
            != Some(head.blob_sha256.as_str())
    {
        restore_live_settlement_marker(
            store,
            root_dir,
            audit,
            &head.latest_moment_id,
            &head.blob_sha256,
            faults,
            now_ms,
        )?;
    }
    let expected_head_sha = dohc_engine_collab::read_last_settled_sha(store, key)?
        .or_else(|| request.expected_head_sha.clone());
    let probe_sha = head_probe
        .as_ref()
        .map(|snapshot| snapshot.blob_sha256.clone());
    // Adopt an empty head when this lineage has no durable settle and the
    // session saw no head at open. What the types cannot show: an empty
    // artifact holds no bytes, so adopting one can destroy nothing, while
    // refusing it wedges the session — a refused settle records no
    // expectation, so every later settle refuses the same way. Capture mints
    // such a head from the 0-byte artifact the desktop's New File leaves on
    // disk. A head with content still refuses.
    let empty_sha = dohc_engine_storage::hex_sha256(b"");
    let expected_head_sha = match head_probe.as_ref() {
        Some(snapshot) if expected_head_sha.is_none() && snapshot.blob_sha256 == empty_sha => {
            probe_sha.clone()
        }
        _ => expected_head_sha,
    };
    // What the disk must hold for this settle to write. A session with no
    // head can expect New File's empty artifact, because the open found it
    // or continues a document whose file has existed. Only the disk check
    // holds that expectation: once the file is deleted, the settle must not
    // write it back.
    let expected_disk_sha = expected_head_sha.clone();
    let expected_head_sha =
        expected_head_sha.filter(|sha| head_probe.is_some() || *sha != empty_sha);
    if probe_sha != expected_head_sha {
        return Err(dohc_engine_domain::DomainError::ConflictStaleTarget.into());
    }
    if let Some(current) = head_probe.as_ref() {
        // Ownership must hold even when the content matches the expectation:
        // a path rebound to another object whose blob happens to equal this
        // session's expected sha would otherwise pass the stale guard and be
        // answered (or replayed) as if this session still owned it — and a
        // later close could prune this object's CRDT while the artifact
        // belongs to the other owner. Mirror the fresh path's in-tx check.
        if current.object_id != key.object_id {
            return Err(dohc_engine_domain::DomainError::ConflictStaleTarget.into());
        }
        // The marker may have committed while the prior settle's
        // materialization failed transiently before the file replace: the
        // head and last_settled_sha are advanced, the job is still pending,
        // and the disk holds the old preimage. That job must replay before
        // any settle answer — the idempotent no-op (or close could prune
        // over stale disk bytes) and a changed-projection settle (whose new
        // job's preimage is the unmaterialized head; skipping the replay
        // would strand it in a permanent materialization conflict).
        // The head's pending job can be a settle job or a conflict-RESOLUTION
        // job: a resolution write on this object enqueues `resolve-mat_<id>`
        // and the fold advances last_settled_sha in the same transaction, so
        // skipping it here would leave the disk pre-resolution while every
        // marker reports the choice as settled.
        let mut pending_job = None;
        let candidates = [
            format!("ydoc-mat_{}", current.latest_moment_id),
            format!("resolve-mat_{}", current.latest_moment_id),
            dohc_engine_domain::binary_rollback_job_identity(
                &key.workspace_id,
                &key.version_id,
                &current.latest_moment_id,
            ),
        ];
        for candidate in candidates {
            if let Some(job) = store
                .load_materialization_job(&candidate)?
                .filter(|job| job.status == dohc_engine_storage::JobStatus::Pending)
            {
                pending_job = Some(job);
                break;
            }
        }
        // Pending only: a completed/conflicted job must not replay here — a
        // completed one would re-read the target on every settle (and fail
        // the whole settle pre-commit on a transient read error), and a
        // conflicted one already ran its compensation.
        if let Some(job) = pending_job {
            validate_workspace_root(root_dir, root_guard)?;
            // A resync applies edits without writing, so writes older than the
            // head's can still be owed, and the head's expects the file to
            // hold them. Any of them that doesn't land stops the
            // settle, so the head's write never passes an owed one. A
            // conflicted one can't be trusted to make the head's conflict too:
            // the file may already hold what the head's write expects.
            let earlier: Vec<String> = store
                .read_with(|conn| pending_ydoc_writes_in(conn, key))?
                .into_iter()
                .filter(|job_id| *job_id != job.job_id)
                .collect();
            if !earlier.is_empty() {
                let stopped = replay_materializations_in_order(
                    store,
                    root_dir,
                    MaterializationReplayScope {
                        holds: None,
                        workspace_id: &key.workspace_id,
                        self_writes: Some(self_writes),
                        progress: None,
                        file_outcomes_settled: false,
                        released_hold_paths: None,
                        planned_against_active_heads: false,
                    },
                    now_ms,
                    faults,
                    &earlier,
                )?;
                if let Some(stopped) = stopped {
                    return Err(owed_write_refusal(store, &earlier, &stopped)?);
                }
            }
            // Suppression before the replace, exactly like the fresh path —
            // the watcher can observe the replayed bytes the instant they
            // land; retract on a conflicted job.
            self_writes.record(&key.workspace_id, &current.path, &current.blob_sha256);
            let replay_outcome = materialize_one(
                store,
                root_dir,
                &job,
                &MaterializeOptions {
                    holds: None,
                    policy: DurabilityPolicy::per_os(),
                    replacer: &StdReplacer,
                    backoff: &StdBackoff,
                    now_ms,
                    faults,
                },
            );
            let replay_outcome = match replay_outcome {
                Ok(outcome) => outcome,
                Err(error) => {
                    // Same crash posture as the fresh settle's transient-Err
                    // arm: the job stays pending for startup replay and the
                    // committed marker keeps a retry on this idempotent
                    // branch; only the in-memory suppression is retracted
                    // (re-recorded before the next replay attempt).
                    self_writes.retract(&key.workspace_id, &current.path, &current.blob_sha256);
                    return Err(error.into());
                }
            };
            match replay_outcome {
                JobOutcome::Parked => {
                    self_writes.retract(&key.workspace_id, &current.path, &current.blob_sha256);
                    return Err(RuntimeError::CaptureFileHeld {
                        path: current.path.clone(),
                    });
                }
                JobOutcome::Completed | JobOutcome::AlreadyMaterialized => {
                    reconcile_author_coverage(store, key, now_ms, faults)?;
                }
                JobOutcome::Blocked => {
                    // Disk did not move and the committed marker still
                    // describes the durable pending job. Preserve it so the
                    // next settle can retry this replay after containment is
                    // restored.
                    self_writes.retract(&key.workspace_id, &current.path, &current.blob_sha256);
                    return Err(MaterializeError::SymlinkTarget.into());
                }
                JobOutcome::Conflict | JobOutcome::Superseded => {
                    self_writes.retract(&key.workspace_id, &current.path, &current.blob_sha256);
                    compensate_author_coverage(
                        store,
                        key,
                        &current.latest_moment_id,
                        now_ms,
                        faults,
                    )?;
                    return Err(dohc_engine_domain::DomainError::ConflictStaleTarget.into());
                }
                JobOutcome::Crashed(_) => return Err(RuntimeError::OperationCrashed),
            }
        }
    }
    if !reconcile_author_coverage(store, key, now_ms, faults)? {
        return Err(dohc_engine_sync::SyncError::RetryableState {
            reason: "settlement-materialization-pending",
        }
        .into());
    }
    let projected_sha = dohc_engine_storage::hex_sha256(
        settled_content_override
            .as_deref()
            .unwrap_or(&projection.content)
            .as_bytes(),
    );
    // Classify the exact disk preimage through the same contained projection
    // probe that materialization uses. This must precede the settle transaction:
    // compensating only the marker after a rival is found would leave the new
    // head, moment, search row, and materialization job committed.
    let bootstrap_absent = !aside
        && live_audit.is_some_and(|audit| {
            head_probe.as_ref().is_some_and(|head| {
                audit.permits_absent_bootstrap(&head.latest_moment_id, &head.blob_sha256)
            })
        })
        && matches!(
            probe_projection_target(root_dir, path, ProjectionTargetKind::Plaintext),
            ProjectionTargetState::Absent
        );
    let taken = if bootstrap_absent {
        None
    } else {
        store
            .read_with(|conn| {
                dohc_engine_storage::held_outside_changes::hold_in(conn, &key.workspace_id, path)
            })?
            .filter(|hold| hold.object_id == key.object_id)
            .and_then(|hold| hold.taken_sha256)
    };
    let disk_preimage = if bootstrap_absent {
        Some(Preimage::Absent)
    } else if aside {
        probe_sha.clone().map(Preimage::Present)
    } else {
        ydoc_settle_disk_preimage(
            root_dir,
            path,
            expected_disk_sha.as_deref(),
            taken.as_deref(),
            &projected_sha,
        )?
    };
    // A live settlement names its own moment unless the head already is its
    // latest audited settlement.
    let reuses_head = match (live_audit, head_probe.as_ref()) {
        (Some(audit), Some(head)) => store
            .read_with(|conn| audit.reuses_head_in(conn, &head.latest_moment_id, &head.blob_sha256))
            .map_err(application_audit_error)?,
        _ => true,
    };
    // Idempotent no-op: when the lineage's last settled content is exactly
    // this projection, re-settling would mint a duplicate moment (the
    // fingerprint's previous-moment input changed) and a redundant
    // materialization job — the TS driver only settles when the projection
    // differs. Answer with the current head instead (its pending job, if
    // any, was replayed above).
    if reuses_head
        && (dohc_engine_collab::read_last_settled_sha(store, key)?.as_deref()
            == Some(projected_sha.as_str())
            || probe_sha.as_deref() == Some(projected_sha.as_str()))
        && matches!(&disk_preimage, Some(Preimage::Present(disk_sha)) if *disk_sha == projected_sha)
    {
        let current = head_probe.ok_or(dohc_engine_domain::DomainError::FileNotFound)?;
        // Exact projection and disk equality restore the proof a prior prune cleared.
        let collection_reconcile_required = record_file_holds_head(
            store,
            key,
            Some(&projected_sha),
            settles_prefix,
            faults,
            path,
            content_kind == ContentKind::Richdoc,
            live_audit,
            &current,
            &projection.source_state_vector_sha256,
            publication_state_bytes.as_deref(),
            now_ms,
        )?;
        if live_audit.is_none() {
            send_unchanged_owner_save(store, key, &current.latest_moment_id, faults)?;
        }
        return Ok(YdocSettleOutcome::Settled(Box::new(YdocSettlement {
            moment_id: current.latest_moment_id,
            path: current.path,
            content: inband_settled_content(current.text),
            sha256: current.blob_sha256,
            // Any pending job for this head was replayed above, and a Blocked
            // replay returns Err rather than reaching here.
            materialized: !aside,
            collection_reconcile_required,
            projection,
        })));
    }
    // An unedited seed, including its exact sync-promoted base, already holds
    // the imported file's content. Head and disk must still match its source.
    // Keep last_settled_sha unset: it describes a projection, and recording
    // the source there would destroy the pristine witness on the next settle.
    if live_audit.is_none()
        && let Some(seed_source) =
            dohc_engine_collab::read_pristine_seed_lineage_source(store, key)?
        && Some(&seed_source) == probe_sha.as_ref()
        && matches!(
            &disk_preimage,
            Some(Preimage::Present(disk_sha)) if Some(disk_sha) == probe_sha.as_ref()
        )
    {
        let current = head_probe.ok_or(dohc_engine_domain::DomainError::FileNotFound)?;
        let collection_reconcile_required = record_file_holds_head(
            store,
            key,
            None,
            false,
            faults,
            path,
            content_kind == ContentKind::Richdoc,
            None,
            &current,
            &projection.source_state_vector_sha256,
            publication_state_bytes.as_deref(),
            now_ms,
        )?;
        return Ok(YdocSettleOutcome::Settled(Box::new(YdocSettlement {
            moment_id: current.latest_moment_id,
            path: current.path,
            content: inband_settled_content(current.text),
            sha256: current.blob_sha256,
            materialized: !aside,
            collection_reconcile_required,
            projection,
        })));
    }
    if let Some(override_text) = settled_content_override.as_deref() {
        let source_preserving = projection.markdown_write_safety
            == MarkdownWriteSafety::SourcePreserving
            && override_text == projection.content;
        let adoption = adoption
            && dohc_engine_domain::collections::markdown_frontmatter_json_with_body(override_text)
                .is_some_and(|(fields, _)| fields == doc.frontmatter_json())
            && head_probe.as_ref().is_some_and(|head| {
                doc.frontmatter_json()
                    .get(dohc_engine_domain::collections::RECORD_ID_FRONTMATTER_KEY)
                    .and_then(serde_json::Value::as_str)
                    .and_then(|id| {
                        dohc_engine_domain::collections::collection_record_markdown_with_id(
                            &head.text, id,
                        )
                    })
                    .as_deref()
                    == Some(override_text)
            });
        if !(source_preserving || adoption) {
            return Err(CollabError::FrontmatterEditRefused.into());
        }
        projection.markdown_write_safety = MarkdownWriteSafety::SourcePreserving;
    }
    let Projection {
        content: ydoc_projected_text,
        content_kind: projected_content_kind,
        source_state_vector_sha256,
        destructive: projection_destructive,
        markdown_write_safety,
        witness_source_sha256,
    } = projection;
    let projected_text = settled_content_override.unwrap_or(ydoc_projected_text);
    let pending_temp = (root_guard.is_none() && !aside)
        .then(|| {
            let previous_moment = head_probe
                .as_ref()
                .map_or("absent", |head| head.latest_moment_id.as_str());
            let moment_id = settle_moment_id(
                key,
                path,
                &operation_id,
                previous_moment,
                &source_state_vector_sha256,
            );
            PreparedTemps::start(
                store,
                root_dir,
                format!("ydoc-mat_{moment_id}"),
                path,
                projected_text.as_bytes().to_vec(),
                DurabilityPolicy::per_os(),
            )
        })
        .flatten();
    enum SettleTxOutcome {
        Committed {
            write: Box<WriteResult>,
            collection_reconcile_required: bool,
            uses_consent: bool,
        },
        Held {
            checkpoint_sha256: String,
        },
    }
    let outcome = store.write_with(faults, |tx| -> Result<SettleTxOutcome, RuntimeError> {
        if live_audit.is_none() {
            require_ordinary_settle(tx, key, restore_generation)?;
        }
        let current = select_snapshot_by_path_in_tx(tx, &key.workspace_id, &key.version_id, path)?;
        if current.binary_sha256.is_some() {
            return Err(dohc_engine_domain::DomainError::BinaryHeadNotText.into());
        }
        // The path may have changed owners since ydoc.open (another write
        // claimed it with a different object). Settling anyway would overwrite
        // the other object's head with this session's stale projection while
        // marking this lineage settled — refuse as a stale target instead.
        if let Some(snapshot) = current.snapshot.as_ref()
            && snapshot.object_id != key.object_id
        {
            return Err(dohc_engine_domain::DomainError::ConflictStaleTarget.into());
        }
        // SAME-object divergence: capture (an external disk edit) or another
        // writer may have advanced this object's head since the session's
        // expectation (the open-time head, or its own last settle). Settling
        // anyway would overwrite those newer bytes with a projection the
        // user never saw — refuse; the client resyncs/merges.
        let current_sha = current
            .snapshot
            .as_ref()
            .map(|snapshot| snapshot.blob_sha256.clone());
        if current_sha != expected_head_sha {
            return Err(dohc_engine_domain::DomainError::ConflictStaleTarget.into());
        }
        let current_marker = dohc_engine_collab::read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
        if current_marker.lineage_claim_id.as_deref() != expected_lineage_claim_id {
            return Err(CollabError::LineageWriteStale {
                expected: expected_lineage_claim_id.map(ToOwned::to_owned), observed: current_marker.lineage_claim_id,
            }.into());
        }
        let holds = markdown_write_safety::holds(&markdown_write_safety, witness_source_sha256.as_deref(), current_sha.as_deref())
            && !markdown_write_safety::check_witness(doc, key, path, witness_resolver.as_deref())?;
        let adopted_owner = dohc_engine_collab::owner_outbox::has_adopted_owner_in(tx, key)?;
        let uses_consent = holds && conversion_consent.is_some_and(|consent| {
            if let Some(audit) = live_audit {
                consent.permits_audited(key, current_marker.lineage_claim_id.as_deref(),
                    audit.binding().restore_fence_generation, witness_source_sha256.as_deref(), current_sha.as_deref())
            } else {
                !adopted_owner && consent.permits(key, &operation_id,
                    current_marker.lineage_claim_id.as_deref(), restore_generation,
                    witness_source_sha256.as_deref(), current_sha.as_deref())
            }
        });
        let mut obligation = WriteObligation {
            order: 0, key: key.clone(), lineage_claim_id: current_marker.lineage_claim_id.clone().unwrap_or_default(),
            operation_id: operation_id.clone(),
            kind: purpose.obligation_kind(),
            path: path.to_owned(),
            retry_inputs: if let Some(audit) = live_audit { audit.markdown_retry_inputs() } else {
                SettleRetry { expected_head_sha256: expected_head_sha.clone(), restore_generation, use_reader,
                    head_update_seq: Some(current_marker.head_update_seq) }.to_value() },
            held_checkpoint_sha256: None, held_head_sha256: current_sha.clone(),
            source_sha256: None, settled_head_sha256: None,
        };
        if holds && !uses_consent {
            // Compute the checkpoint digest lazily only on a held write,
            // reusing audited publication bytes when already encoded.
            let checkpoint_sha256 = match publication_state_bytes.as_deref() {
                Some(bytes) => hex_sha256(bytes),
                None => hex_sha256(&doc.encode_full_state()),
            };
            obligation.held_checkpoint_sha256 = Some(checkpoint_sha256.clone());
            if live_audit.is_none() && adopted_owner {
                let retry = write_obligations::AuditedRetry::adopted_owner_in(tx, key, current_marker.head_update_seq)?
                    .ok_or(CollabError::NoMarker)?;
                obligation.kind = WriteObligationKind::AuditedSettle;
                obligation.operation_id = retry.operation_id();
                obligation.retry_inputs = serde_json::to_value(retry)
                    .map_err(StorageError::persist_public)?;
            }
            if let Some(previous) = write_obligations::pending_in(tx, &key.workspace_id)?.into_iter()
                .find(|row| row.key == *key && row.lineage_claim_id == obligation.lineage_claim_id
                    && row.kind == obligation.kind
                    && (row.operation_id == obligation.operation_id
                        || live_audit.is_some_and(|audit| row.operation_id == audit.markdown_operation_id()))
                    && row.held_head_sha256 == current_sha
                    && row.held_checkpoint_sha256.is_some()
                    // An audited row's retry names headUpdateSeq too.
                    && row.settle_retry().is_ok_and(|retry| retry.head_update_seq == Some(current_marker.head_update_seq))) {
                obligation.held_checkpoint_sha256 = previous.held_checkpoint_sha256;
                obligation.held_head_sha256 = previous.held_head_sha256;
            }
            if obligation.kind == WriteObligationKind::AuditedSettle {
                write_obligations::record_audited_in(tx, &obligation, now_ms)?;
            } else {
                write_obligations::record_in(tx, &obligation, now_ms)?;
            }
            return Ok(SettleTxOutcome::Held { checkpoint_sha256 });
        }
        if live_audit.is_none() && adopted_owner {
            return Err(CollabError::OwnerOutboxFrozen.into());
        }
        let preimage = match (&disk_preimage, &current.snapshot) {
            _ if bootstrap_absent => Preimage::Absent,
            (Some(Preimage::Present(disk_sha)), _) if taken.as_ref() == Some(disk_sha) => {
                Preimage::Present(disk_sha.clone())
            }
            (_, Some(snapshot)) => Preimage::Present(snapshot.blob_sha256.clone()),
            // An unreadable New File still has to exist when a pending
            // replace replays. Never turn an expected empty file into a create.
            (None, None) if expected_disk_sha.is_some() => Preimage::Present(empty_sha.clone()),
            (disk, None) => disk.clone().unwrap_or(Preimage::Absent),
        };
        let previous_moment = current
            .snapshot
            .as_ref()
            .map_or("absent", |snapshot| snapshot.latest_moment_id.as_str());
        let moment_id = settle_moment_id(
            key,
            path,
            &operation_id,
            previous_moment,
            &source_state_vector_sha256,
        );
        let author_json = dohc_engine_collab::author_coverage::interval_in(tx, key, i64::MAX)
            .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?
            .moment_json();
        let result = write_projected_text_in_tx(
            tx,
            ProjectedWriteText {
                workspace_id: &key.workspace_id,
                version_id: &key.version_id,
                object_id: &key.object_id,
                path: Cow::Borrowed(path),
                text: Cow::Owned(projected_text),
                moment_id: &moment_id,
                metadata_origin: "ydoc",
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: author_json.as_deref(),
                now_ms,
                request_id: None,
            },
        )?;
        if !result.deduped {
            upsert_file_search_index(
                tx,
                root_dir,
                &key.workspace_id,
                &key.version_id,
                &result.snapshot.object_id,
                &result.snapshot.path,
                &result.snapshot.text,
            )
            .map_err(search_domain)?;
        }
        enqueue_write(tx, &result, preimage, "ydoc")?;
        // Coverage and the unresolved attempt commit with the moment and job.
        // The projection was taken from the doc at the current head, and this
        // actor is the store's only writer, so the head has not moved since.
        settlement::record_settlement_in(tx, key, &Settlement {
            sha256: Some(&result.snapshot.blob_sha256),
            moment_order: Some(result.moment.moment_order),
            path: None,
            coverage: Coverage::AwaitingWrite { moment_id: &result.moment.moment_id, accepted_prefix: settles_prefix },
        }, now_ms)
        .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
        if aside {
            dohc_engine_collab::author_coverage::supersede_in(tx, key, now_ms)
                .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
        }
        if uses_consent {
            write_obligations::record_in(tx, &WriteObligation {
                kind: WriteObligationKind::WitnessRefresh,
                source_sha256: witness_source_sha256.clone(),
                settled_head_sha256: Some(result.snapshot.blob_sha256.clone()),
                held_checkpoint_sha256: None, held_head_sha256: None,
                ..obligation.clone()
            }, now_ms)?;
        }
        write_obligations::advance_refresh_head_in(tx, key, current_marker.lineage_claim_id.as_deref(),
            current_sha.as_deref(), &result.snapshot.blob_sha256, now_ms)?;
        if live_audit.is_none() {
            write_obligations::complete_in(tx, &obligation, now_ms)?;
        }
        if let Some(audit) = recorded_audit {
            let capture = audit.prepare_publication_state_in_tx(tx).map_err(DomainError::Storage)?;
            let state = match &capture {
                dohc_engine_collab::live_update_application::LiveSettlementPublicationState::New => Some(
                    publication_state_bytes.as_deref().ok_or(DomainError::Storage(StorageError::StateCorrupt { source: None }))?,
                ),
                dohc_engine_collab::live_update_application::LiveSettlementPublicationState::Retained(bytes) => Some(bytes.as_slice()),
                dohc_engine_collab::live_update_application::LiveSettlementPublicationState::Unavailable => None,
            };
            let id = audit.record_in_tx(
                tx,
                &result.moment.moment_id,
                &result.snapshot.blob_sha256,
                &source_state_vector_sha256,
                now_ms,
            ).map_err(settlement_audit_error)?;
            if let Some(state) = state {
            audit.record_publication_state_in_tx(tx, &id, state).map_err(DomainError::Storage)?;
            }
            #[cfg(any(test, feature = "fault-injection"))]
            markdown_settlement_test_fault(tx)?;
            dohc_engine_sync::journal_live_settlement_in_tx(
                tx,
                &audit.binding().workspace_id,
                &id,
                now_ms,
            )
            .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
        } else if let Some(audit) = live_audit {
            audit
                .record_empty_in_tx(tx, &result.moment.moment_id, &result.snapshot.blob_sha256)
                .map_err(settlement_audit_error)?;
        }
        // Live settlement export owns its companion moment, including when
        // enrollment defers the pair until earlier audit events are exported.
        let owner_saves = live_audit.is_none()
            && dohc_engine_collab::owner_outbox::release::owner_saves_publish_in(tx, key)
                .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?;
        if owner_saves && result.deduped {
            journal_owner_save_outbound_in_tx(tx, key, &result.moment.moment_id)?;
        } else if live_audit.is_none() && (adoption || owner_saves) {
            journal_moment_outbound_in_tx(
                tx,
                &key.workspace_id,
                &result.moment.moment_id,
                result.deduped,
            )?;
        } else if live_audit.is_none()
            && !result.deduped
            && dohc_engine_collab::owner_outbox::release::claimed_note_off_in(tx, key)
                .map_err(|error| DomainError::Storage(StorageError::persist_public(error)))?
        {
            journal_owner_save_outbound_in_tx(tx, key, &result.moment.moment_id)?;
        }
        let reconcile_required = settled_collection_record_reconcile_required_in_tx(
            tx,
            key,
            path,
            content_kind == ContentKind::Richdoc,
        )?;
        #[cfg(any(test, feature = "fault-injection"))]
        if recorded_audit.is_none() { markdown_settlement_test_fault(tx)?; }
        Ok(SettleTxOutcome::Committed {
            write: Box::new(result),
            collection_reconcile_required: reconcile_required,
            uses_consent,
        })
    })?;
    let (write, collection_reconcile_required, uses_consent) = match outcome {
        TxnOutcome::Committed(SettleTxOutcome::Committed {
            write,
            collection_reconcile_required,
            uses_consent,
        }) => (*write, collection_reconcile_required, uses_consent),
        TxnOutcome::Committed(SettleTxOutcome::Held { checkpoint_sha256 }) => {
            return Err(RuntimeError::MarkdownWriteHeld {
                key: Box::new(key.clone()),
                path: path.to_owned(),
                head_sha256: probe_sha,
                checkpoint_sha256,
            });
        }
        TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
    };
    if uses_consent && let Some(consent) = conversion_consent {
        consent.committed();
    }
    // NO cancellation checks past this point: the settle marker committed
    // with the moment above, so a Cancelled return here would report failure
    // for a settle the lineage already records — and close(settle:false)
    // could then prune the CRDT with the artifact never materialized or
    // suppressed. Once committed, the settle runs to completion.
    //
    let job_id = format!("ydoc-mat_{}", write.moment.moment_id);
    let job = store.load_materialization_job(&job_id)?.ok_or_else(|| {
        RuntimeError::Domain(dohc_engine_domain::DomainError::StateCorrupt {
            reason: "Y.Doc settle materialization job is missing",
        })
    })?;
    validate_workspace_root(root_dir, root_guard)?;
    // The suppression identity registers before the file replace: the watcher
    // can observe the materialized bytes the instant they land, and a
    // record-after-replace left a window where capture queued an ingest that
    // would claim the settle as an external edit. Root validation comes first
    // so a refused replacement cannot leave an identity for a write that never
    // happened.
    self_writes.record(
        &key.workspace_id,
        &write.snapshot.path,
        &write.snapshot.blob_sha256,
    );
    let prepared =
        pending_temp.map_or_else(PreparedTemps::default, |temp| temp.finish(store, &job));
    let job_outcome = if aside {
        Ok(JobOutcome::Blocked)
    } else {
        materialize_one_prepared(
            store,
            root_dir,
            &job,
            &MaterializeOptions {
                holds: None,
                policy: DurabilityPolicy::per_os(),
                replacer: &StdReplacer,
                backoff: &StdBackoff,
                now_ms,
                faults,
            },
            &prepared,
        )
    };
    let job_outcome = match job_outcome {
        Ok(outcome) => outcome,
        Err(error) => {
            // A transient materialization ERROR (sharing violation, IO)
            // leaves the crash-consistent state on purpose: the settle
            // committed durably (marker, moment, snapshot) and the job stays
            // pending for startup replay, exactly as if the process had died
            // between the commit and the replace. Rolling the marker back to
            // the prior head would make every retry compare the advanced
            // head against a stale expectation — permanent
            // ConflictStaleTarget — while the committed marker routes a
            // retry through the idempotent no-op branch, which replays the
            // pending job. Only the in-memory suppression identity is
            // retracted; the no-op replay re-records it before the replace.
            self_writes.retract(
                &key.workspace_id,
                &write.snapshot.path,
                &write.snapshot.blob_sha256,
            );
            return Err(error.into());
        }
    };
    let mut materialized = true;
    match job_outcome {
        JobOutcome::Parked => {
            self_writes.retract(
                &key.workspace_id,
                &write.snapshot.path,
                &write.snapshot.blob_sha256,
            );
            return Err(RuntimeError::CaptureFileHeld {
                path: write.snapshot.path.clone(),
            });
        }
        JobOutcome::Completed | JobOutcome::AlreadyMaterialized => {
            reconcile_author_coverage(store, key, now_ms, faults)?;
        }
        JobOutcome::Blocked => {
            // This is the same crash-consistent state as dying after the
            // marker/job commit: the write is durably pending and will land
            // once containment is restored. Keep the advanced marker and
            // report the committed settle — but say plainly that disk did not
            // move, so no caller reports the document as saved over an
            // artifact that never changed. The retry records the suppression
            // identity again before its replace. A page set aside has no write
            // pending, and it is as true of it that the disk did not move.
            self_writes.retract(
                &key.workspace_id,
                &write.snapshot.path,
                &write.snapshot.blob_sha256,
            );
            materialized = false;
        }
        JobOutcome::Conflict | JobOutcome::Superseded => {
            compensate_author_coverage(store, key, &write.moment.moment_id, now_ms, faults)?;
            self_writes.retract(
                &key.workspace_id,
                &write.snapshot.path,
                &write.snapshot.blob_sha256,
            );
            return Err(dohc_engine_domain::DomainError::ConflictStaleTarget.into());
        }
        JobOutcome::Crashed(_) => return Err(RuntimeError::OperationCrashed),
    }
    let projection = Projection {
        content: write.snapshot.text,
        content_kind: projected_content_kind,
        source_state_vector_sha256,
        destructive: projection_destructive,
        markdown_write_safety,
        witness_source_sha256,
    };
    let content = (projection.content.len() <= dohc_engine_domain::INBAND_CONTENT_CAP_BYTES)
        .then(|| projection.content.clone());
    Ok(YdocSettleOutcome::Settled(Box::new(YdocSettlement {
        moment_id: write.moment.moment_id,
        path: write.snapshot.path,
        content,
        sha256: write.snapshot.blob_sha256,
        materialized,
        collection_reconcile_required,
        projection,
    })))
}

fn settle_moment_id(
    key: &DocKey,
    path: &str,
    operation_id: &str,
    previous_moment: &str,
    source_state_vector_sha256: &str,
) -> String {
    let fingerprint = format!(
        "{}\0{}\0{}\0{}\0{}\0{}\0{}",
        key.workspace_id,
        key.version_id,
        key.object_id,
        path,
        operation_id,
        previous_moment,
        source_state_vector_sha256,
    );
    format!("moment-ydoc-{}", hex_sha256(fingerprint.as_bytes()))
}

pub(super) fn refresh_markdown_witnesses_on_store(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    now_ms: i64,
) -> Result<(), RuntimeError> {
    let preparations = cache.retirement_preparations();
    let pending = store.read_with(|conn| write_obligations::pending_in(conn, &key.workspace_id))?;
    for owed in pending
        .into_iter()
        .filter(|owed| owed.key == *key && owed.kind == WriteObligationKind::WitnessRefresh)
    {
        let marker = dohc_engine_collab::read_marker(store, key)?.ok_or(CollabError::NoMarker)?;
        if marker.lineage_claim_id.as_deref().unwrap_or("") != owed.lineage_claim_id
            || marker.path.as_deref() != Some(owed.path.as_str())
        {
            continue;
        }
        let doc = store.read_with(|conn| dohc_engine_collab::load_doc_in(conn, key))?;
        let restore_generation = store.read_with(|conn| {
            dohc_engine_collab::live_update_application::restore_generation(conn, key)
        })?;
        let source = doc.markdown_source_reference().and_then(|reference| {
            doc.markdown_source(&reference)
                .map(|_| reference.source_sha256)
        });
        if source.as_deref() != owed.source_sha256.as_deref() {
            match store.write_with(&dohc_engine_storage::NoFaults, |tx| {
                dohc_engine_collab::owner_outbox::draft::require_ordinary_write(tx, key)?;
                dohc_engine_collab::live_update_application::require_restore_generation(
                    tx,
                    key,
                    restore_generation,
                )?;
                let current_marker =
                    dohc_engine_collab::read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
                if current_marker.lineage_claim_id != marker.lineage_claim_id
                    || current_marker.path != marker.path
                {
                    return Err(CollabError::MarkdownReaderUnavailable);
                }
                let current = dohc_engine_collab::load_doc_in(tx, key)?;
                let source = current.markdown_source_reference().and_then(|reference| {
                    current
                        .markdown_source(&reference)
                        .map(|_| reference.source_sha256)
                });
                if source.as_deref() != owed.source_sha256.as_deref() {
                    write_obligations::complete_in(tx, &owed, now_ms)?;
                }
                Ok::<_, CollabError>(())
            })? {
                TxnOutcome::Committed(()) => continue,
                TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
            }
        }
        let head = VersionedTextStore::new(store).read_text(
            &key.workspace_id,
            &key.version_id,
            &owed.path,
        )?;
        let Some(head) = head.filter(|head| {
            head.object_id == key.object_id
                && Some(head.blob_sha256.as_str()) == owed.settled_head_sha256.as_deref()
                && Some(head.blob_sha256.as_str()) != owed.source_sha256.as_deref()
        }) else {
            continue;
        };
        if dohc_engine_collab::read_last_settled_sha(store, key)?.as_deref()
            != Some(head.blob_sha256.as_str())
            || store
                .read_with(|conn| {
                    dohc_engine_sync::open_sync_conflict_for_object(
                        conn,
                        &key.workspace_id,
                        &key.version_id,
                        &key.object_id,
                    )
                })?
                .is_some()
        {
            continue;
        }
        if !store.read_with(|conn| {
            refresh_head_materialized_in(conn, key, &owed.path, &head.blob_sha256)
        })? {
            continue;
        }
        let update = doc.clear_markdown_source_witness();
        let resolver = cache.reader_resolver.clone();
        let outcome = dohc_engine_collab::record_local_update(
            store,
            cache,
            key,
            &update,
            dohc_engine_collab::LocalAppend {
                marker: None,
                actor_origin_id: None,
                attribution: None,
                lineage_guard: dohc_engine_collab::LineageGuard::Expect(
                    marker.lineage_claim_id.as_deref(),
                ),
                restore_generation,
                ensure_parent_row: false,
                require_empty_lineage: false,
                is_seed: false,
                seed_source_sha256: None,
                request_id: None,
            },
            &dohc_engine_storage::NoFaults,
            now_ms,
            |tx, outcome, _| {
                let current =
                    dohc_engine_collab::read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
                let fresh = write_obligations::pending_in(tx, &key.workspace_id)?
                    .into_iter()
                    .find(|row| row.order == owed.order);
                let snapshot: Option<(String, String)> = tx.query_row(
                    "SELECT object_id,blob_sha256 FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND path=?3",
                    params![key.workspace_id,key.version_id,owed.path], |row| Ok((row.get(0)?,row.get(1)?)))
                    .optional().map_err(|error| CollabError::Storage(StorageError::corrupt_public(error)))?;
                if outcome.seq != marker.head_update_seq + 1 || current.path != marker.path
                    || current.lineage_claim_id != marker.lineage_claim_id
                    || snapshot.as_ref() != Some(&(key.object_id.clone(), head.blob_sha256.clone()))
                    || !refresh_head_materialized_in(tx, key, &owed.path, &head.blob_sha256)?
                    || tx.query_row("SELECT EXISTS(SELECT 1 FROM conflicts WHERE workspace_id=?1 \
                        AND target_version_id=?2 AND incoming_object_id=?3 AND status='open' AND metadata_origin='sync')",
                        params![key.workspace_id,key.version_id,key.object_id], |row| row.get::<_,bool>(0))
                        .map_err(|error| CollabError::Storage(StorageError::corrupt_public(error)))?
                    || !fresh.is_some_and(|row| row.source_sha256 == owed.source_sha256
                        && row.settled_head_sha256 == owed.settled_head_sha256) {
                    return Err(CollabError::MarkdownReaderUnavailable);
                }
                journal_local_append_in_tx(
                    tx,
                    key,
                    &owed.path,
                    marker.content_kind,
                    &update,
                    None,
                    None,
                    None,
                    resolver.as_deref(),
                    &preparations,
                    &mut None,
                    outcome,
                    now_ms,
                )?;
                write_obligations::complete_in(tx, &owed, now_ms)
            },
        )?;
        if matches!(outcome, TxnOutcome::Crashed { .. }) {
            return Err(RuntimeError::OperationCrashed);
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "markdown_refresh_tests.rs"]
mod markdown_refresh_tests;

#[cfg(any(test, feature = "fault-injection"))]
type MarkdownSettleTestCheck = Box<dyn FnOnce(&rusqlite::Connection) -> Result<(), RuntimeError>>;
#[cfg(any(test, feature = "fault-injection"))]
type MarkdownBeforeSettle = Box<dyn FnOnce(&mut EngineStore) -> Result<(), RuntimeError>>;
#[cfg(any(test, feature = "fault-injection"))]
thread_local! {
    pub(super) static MARKDOWN_SETTLEMENT_FAULT: std::cell::RefCell<Option<MarkdownSettleTestCheck>> = const { std::cell::RefCell::new(None) };
    static MARKDOWN_BEFORE_SETTLE: std::cell::RefCell<Option<MarkdownBeforeSettle>> = const { std::cell::RefCell::new(None) };
}
#[cfg(any(test, feature = "fault-injection"))]
fn markdown_settlement_test_fault(conn: &rusqlite::Connection) -> Result<(), RuntimeError> {
    MARKDOWN_SETTLEMENT_FAULT
        .with(|slot| slot.borrow_mut().take())
        .map(|fault| fault(conn))
        .transpose()
        .map(|_| ())
}

#[cfg(feature = "fault-injection")]
impl ActorHandle {
    #[doc(hidden)]
    pub async fn markdown_settlement_fault_for_harness(
        &self,
        fault: impl FnOnce(&rusqlite::Connection) -> Result<(), RuntimeError> + Send + 'static,
        after_rollback: impl FnOnce(&mut EngineStore) -> Result<(), RuntimeError> + Send + 'static,
    ) -> Result<(), RuntimeError> {
        self.run(move |_, _| {
            MARKDOWN_SETTLEMENT_FAULT.with(|slot| {
                *slot.borrow_mut() = Some(Box::new(move |conn| {
                    let result = fault(conn);
                    if result.is_err() {
                        MARKDOWN_BEFORE_SETTLE
                            .with(|slot| *slot.borrow_mut() = Some(Box::new(after_rollback)));
                    }
                    result
                }))
            });
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
#[path = "markdown_hold_tests.rs"]
mod markdown_hold_tests;

#[cfg(test)]
#[path = "ordinary_settle_tests.rs"]
mod ordinary_settle_tests;

pub(super) fn refresh_head_materialized_in(
    conn: &rusqlite::Connection,
    key: &DocKey,
    path: &str,
    sha256: &str,
) -> Result<bool, CollabError> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM snapshots s JOIN ydoc_docs d \
         ON d.workspace_id=s.workspace_id AND d.version_id=s.version_id AND d.object_id=s.object_id \
         JOIN materialization_jobs j ON j.job_id IN ('ydoc-mat_'||s.latest_moment_id,'sync-mat_'||s.latest_moment_id) \
         WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3 AND s.path=?4 \
         AND s.blob_sha256=?5 AND d.last_settled_sha=?5 AND j.content_sha256=?5 \
         AND j.workspace_id=?1 AND j.target_path=?4 AND j.status='complete')",
        params![key.workspace_id,key.version_id,key.object_id,path,sha256], |row| row.get(0),
    ).map_err(|error| CollabError::Storage(StorageError::corrupt_public(error)))
}

fn lineage_originated_here_on_store(
    store: &EngineStore,
    key: &DocKey,
) -> Result<bool, RuntimeError> {
    let Some(marker) = dohc_engine_collab::read_marker(store, key)? else {
        return Ok(false);
    };
    Ok(store.read_with(|conn| dohc_engine_sync::lineage_originated_here(conn, key, &marker))?)
}

fn ydoc_resync_on_store(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    key: &DocKey,
    expected_lineage_claim_id: Option<&str>,
    token: &CancellationToken,
    restore_generation: Option<i64>,
) -> Result<YdocResyncState, RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    store.read_with(|conn| {
        dohc_engine_collab::live_update_application::require_restore_generation(
            conn,
            key,
            restore_generation,
        )
    })?;
    // Resync is the staleness recovery path: an envelope acked-but-deferred
    // because this session held the lease may be the very edit that made the
    // client stale — drain it first or the recovery response still misses it.
    let marker = dohc_engine_collab::read_marker(store, key)?;
    let observed_lineage_claim_id = marker
        .as_ref()
        .and_then(|marker| marker.lineage_claim_id.as_deref());
    // A claim mismatch means arbitration already replaced the generation the
    // session opened. Resync is the explicit replacement handshake: return
    // the winner below, but do not consume any queued foreign coordinate while
    // the old session still owns its lease.
    let drained = if marker
        .as_ref()
        .is_some_and(|marker| marker.regime == Regime::Replicated)
        && observed_lineage_claim_id == expected_lineage_claim_id
        && restore_generation.is_none()
    {
        drain_deferred_ydoc_for_live_session_rpc(
            store,
            doc_cache,
            key,
            expected_lineage_claim_id,
            &NoFaults,
        )?
    } else {
        dohc_engine_sync::YdocDrainResult::default()
    };
    // Marker metadata is always read durably after the drain; CacheTuple proves
    // document replay identity, not content-kind/regime/claim metadata.
    let marker = dohc_engine_collab::read_marker(store, key)?;
    let lineage_claim_id = marker
        .as_ref()
        .and_then(|marker| marker.lineage_claim_id.clone());
    let lineage_originated_here = lineage_originated_here_on_store(store, key)?;
    let cached_doc = if marker.is_some() {
        store.read_with(|conn| doc_cache.doc_for_consumer(conn, key))?
    } else {
        None
    };
    let cold_doc = if marker.is_some() && cached_doc.is_none() {
        dohc_engine_collab::load_persisted(store, key)?.map(|persisted| persisted.doc)
    } else {
        None
    };
    let doc = cached_doc.or(cold_doc.as_ref());
    let artifact_assets = if let Some(doc) = doc
        && marker
            .as_ref()
            .is_some_and(|marker| marker.content_kind == ContentKind::Scene)
    {
        let folded = doc.fold_scene();
        let artifact_assets = scene_asset_descriptors_from_folded(&folded);
        validate_folded_scene_artifact_assets_on_store(store, key, &folded, &artifact_assets)?;
        artifact_assets
    } else {
        Vec::new()
    };
    let initial_update =
        doc.map_or_else(|| Ydoc::wire().encode_full_state(), Ydoc::encode_full_state);
    let recovered_paths = drained
        .lineage_replacements
        .into_iter()
        .flat_map(|replacement| replacement.recovered_paths)
        .collect();
    Ok(YdocResyncState {
        head_blob_sha256: store.read_with(|conn| conn.query_row(
            "SELECT blob_sha256 FROM snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![key.workspace_id, key.version_id, key.object_id], |row| row.get(0)).optional()
            .map_err(StorageError::corrupt_public))?,
        initial_update,
        lineage_claim_id,
        lineage_originated_here,
        recovered_paths,
        artifact_assets,
        record_facts: drained.record_facts,
    })
}

/// The head's projection digest that a close compares with the artifact, or
/// none for a lineage without edits.
fn close_projection(
    store: &EngineStore,
    key: &DocKey,
    marker: &dohc_engine_collab::Marker,
    root_dir: Option<&std::path::Path>,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
) -> Result<Option<dohc_engine_collab::CloseProjection>, RuntimeError> {
    if marker.head_update_seq == 0 {
        return Ok(None);
    }
    let persisted = dohc_engine_collab::load_persisted(store, key)?
        .ok_or(dohc_engine_collab::CollabError::NoMarker)?;
    let projection = project_ydoc_on_store_with_reader(
        store,
        key,
        &persisted.doc,
        marker.content_kind,
        resolver,
    )?;
    // A reopened seed can import an engine-written head whose earlier
    // close cleared last_settled_sha. Prove these source bytes still
    // belong to this object and are on disk before allowing its prune.
    let materialized_seed_source_sha256 = match (root_dir, marker.path.as_deref()) {
        (Some(root_dir), Some(path)) => materialized_seed_proof(store, key, path, root_dir)?,
        _ => None,
    };
    Ok(Some(dohc_engine_collab::CloseProjection {
        sha256: hex_sha256(projection.content.as_bytes()),
        materialized_seed_source_sha256,
    }))
}

fn materialized_seed_proof(
    store: &EngineStore,
    key: &DocKey,
    path: &str,
    root_dir: &std::path::Path,
) -> Result<Option<String>, CollabError> {
    let Some(seed_source) = dohc_engine_collab::read_pristine_seed_lineage_source(store, key)?
    else {
        return Ok(None);
    };
    let recorded = store.read_with(|conn| -> Result<bool, StorageError> {
        conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM snapshots \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 \
                   AND path = ?4 AND blob_sha256 = ?5 AND binary_sha256 IS NULL \
                   AND metadata_origin <> ?6)",
            params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                path,
                seed_source,
                dohc_engine_domain::store::CAPTURE_ORIGIN
            ],
            |row| row.get(0),
        )
        .map_err(StorageError::persist_public)
    })?;
    let on_disk = recorded
        && matches!(
            probe_projection_target(root_dir, path, ProjectionTargetKind::Plaintext),
            ProjectionTargetState::Text { sha256 } if sha256 == seed_source
        );
    Ok(on_disk.then_some(seed_source))
}

/// Name the settlement work an unload must wait for: the condition a
/// local-only close enforces before it prunes, applied in every regime.
pub(super) fn ydoc_unload_pending(
    store: &mut EngineStore,
    key: &DocKey,
    root_dir: &std::path::Path,
    now_ms: i64,
) -> Result<Option<dohc_engine_collab::live_update_application::UnloadPending>, RuntimeError> {
    use dohc_engine_collab::live_update_application::UnloadPending;
    if !reconcile_author_coverage(store, key, now_ms, &NoFaults)? {
        return Ok(Some(UnloadPending::Materialization));
    }
    // The store keeps the head no settlement can write while the owner's adoption seed stays refused.
    if store.read_with(|conn| {
        dohc_engine_collab::live_update_application::frozen_at_refused_seed(conn, key)
    })? {
        return Ok(None);
    }
    let Some(marker) = dohc_engine_collab::read_marker(store, key)? else {
        return Ok(None);
    };
    let projection = match close_projection(store, key, &marker, Some(root_dir), None) {
        Err(RuntimeError::Sync(dohc_engine_sync::SyncError::RetryableState { .. }))
            if marker.content_kind == ContentKind::Richdoc =>
        {
            return Ok(Some(UnloadPending::Settlement));
        }
        result => result?,
    };
    let covered =
        dohc_engine_collab::local_close_is_covered(store, key, &marker, projection.as_ref())?;
    Ok((!covered).then_some(UnloadPending::Settlement))
}

/// Close the session on `key`: its outcome, and whether its deferred work
/// drains next ([`ydoc_close_drain_on_store`]).
fn ydoc_close_session_on_store(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    key: &DocKey,
    root_dir: Option<&std::path::Path>,
    now_ms: i64,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<(Option<CloseOutcome>, bool), RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    reconcile_author_coverage(store, key, now_ms, faults)?;
    // Close is a lineage reset (the local-only branch prunes to the bare
    // marker — a head-rewind the cache's tuple probe cannot see if the same
    // head coordinates are later re-appended). Remove before any branch so
    // every outcome, including a mid-close crash, leaves no entry behind.
    doc_cache.remove(key);
    doc_cache.unpin(key);
    let restore_generation = match store.read_with(|conn| {
        dohc_engine_collab::live_update_application::restore_generation(conn, key)
    }) {
        Ok(generation) => generation,
        Err(dohc_engine_collab::CollabError::RestoreFenced) => return Ok((None, false)),
        Err(error) => return Err(error.into()),
    };
    let Some(mut marker) = dohc_engine_collab::read_marker(store, key)? else {
        return Ok((None, false));
    };
    // Richdoc settles like plaintext now, so the local-only close follows the
    // same workspace-file artifact rule (close_session refuses a dirty local
    // prune either way, and persists every replicated lineage internally).
    // Keeping the closed CRDT authoritative here would shadow external file
    // edits on reopen: existing lineage, no seedContent, stale document.
    let persist_closed_state = false;
    let authoritative_projection = if marker.regime == Regime::LocalOnly {
        close_projection(
            store,
            key,
            &marker,
            root_dir,
            doc_cache.reader_resolver.as_deref(),
        )?
    } else {
        None
    };
    // The enrolment sweep leaves a lineage alone while a session holds it. If
    // the workspace now replicates and the file already holds the head, this
    // close claims the lineage: a local-only close would prune it and keep
    // the document off the relay. A dirty close claims nothing, so it still
    // refuses below instead of compacting text the file does not have.
    if restore_generation.is_none()
        && !marker.lineage_claim_status.has_claimed_base()
        && marker.head_update_seq > 0
        && store.read_with(|conn| {
            dohc_engine_sync::workspace_replicates_with_relay(conn, &key.workspace_id)
        })?
        && dohc_engine_collab::local_close_is_covered(
            store,
            key,
            &marker,
            authoritative_projection.as_ref(),
        )?
    {
        match store.write_with(faults, |tx| {
            dohc_engine_sync::originate_closing_ydoc_base_in_tx(tx, key, now_ms)
        })? {
            TxnOutcome::Committed(dohc_engine_sync::BaseOrigination::Declined(declined)) => {
                eprintln!("engine: {declined}");
            }
            TxnOutcome::Committed(_) => {}
            TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
        }
        marker = dohc_engine_collab::read_marker(store, key)?
            .ok_or(dohc_engine_collab::CollabError::NoMarker)?;
    }
    let outcome = match dohc_engine_collab::close_session(
        store,
        key,
        persist_closed_state,
        authoritative_projection.as_ref(),
        faults,
        now_ms,
    )? {
        TxnOutcome::Committed(outcome) => outcome,
        TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
    };
    Ok((
        Some(outcome),
        marker.regime == Regime::Replicated && restore_generation.is_none(),
    ))
}

/// Drain what a closed session on `key` deferred, and answer the record
/// facts it committed. The drain projects internally (idempotent-by-sha,
/// dependency-gated): drained remote content reaches the visible head with
/// no session left to settle it. It holds its queue-row cleanup until
/// materialization succeeded: a failed materialization would otherwise
/// error out of this close after the rows — and the record facts persisted
/// on them — were already deleted, and no retry could ever emit the events.
/// With the rows kept, the retried close re-drains content-deduped and reads
/// the facts back. A drain that waits for validation keeps its rows the
/// same way. A restore that fenced the document since drains nothing.
fn ydoc_close_drain_on_store(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    key: &DocKey,
    materialization: Option<&YdocCloseMaterialization>,
    now_ms: i64,
    faults: &dyn FaultInjector,
    token: &CancellationToken,
) -> Result<Vec<dohc_engine_domain::CollectionRecordApplyFacts>, RuntimeError> {
    if token.is_cancelled() {
        return Err(RuntimeError::Cancelled);
    }
    match store.read_with(|conn| {
        dohc_engine_collab::live_update_application::restore_generation(conn, key)
    }) {
        Ok(None) => {}
        Ok(Some(_)) | Err(dohc_engine_collab::CollabError::RestoreFenced) => {
            return Ok(Vec::new());
        }
        Err(error) => return Err(error.into()),
    }
    if !dohc_engine_collab::read_marker(store, key)?
        .is_some_and(|marker| marker.regime == Regime::Replicated)
    {
        return Ok(Vec::new());
    }
    let (drained, cleanup) = dohc_engine_sync::drain_deferred_ydoc_for_key_holding_cleanup(
        store, doc_cache, key, faults,
    )?;
    if let Some(pending) = drained.waiting {
        return Err(RuntimeError::DrainWaiting(pending));
    }
    for declined in &drained.sharing_declined {
        eprintln!("engine: {declined}");
    }
    if let Some(materialization) = materialization {
        materialize_ydoc_drain(store, key, &drained, materialization, now_ms, faults)?;
    }
    let _ = dohc_engine_sync::complete_deferred_ydoc_drain_cleanup(store, cleanup, faults)?;
    Ok(drained.record_facts)
}

fn materialize_ydoc_drain(
    store: &mut EngineStore,
    key: &DocKey,
    drained: &dohc_engine_sync::YdocDrainResult,
    materialization: &YdocCloseMaterialization,
    now_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<(), RuntimeError> {
    if drained.drained == 0 {
        return Ok(());
    }
    let (writes, selected) = store.read_with(|conn| {
        let writes = pending_ydoc_writes_in(conn, key)?;
        let mut selected = HashSet::new();
        for recovered_path in drained
            .lineage_replacements
            .iter()
            .flat_map(|replacement| &replacement.recovered_paths)
        {
            let recovery_job: Option<String> = conn
                .query_row(
                    "SELECT job.job_id FROM snapshots AS snapshot \
                     JOIN materialization_jobs AS job \
                       ON job.job_id='sync-mat_' || snapshot.latest_moment_id \
                      AND job.workspace_id=snapshot.workspace_id \
                      AND job.status='pending' \
                     WHERE snapshot.workspace_id=?1 AND snapshot.version_id=?2 \
                       AND snapshot.path=?3",
                    params![key.workspace_id, key.version_id, recovered_path],
                    |row| row.get(0),
                )
                .optional()
                .map_err(StorageError::corrupt_public)?;
            selected.extend(recovery_job);
        }
        Ok::<_, StorageError>((writes, selected))
    })?;
    let scope = MaterializationReplayScope {
        holds: None,
        workspace_id: &key.workspace_id,
        self_writes: Some(materialization.self_writes.as_ref()),
        progress: None,
        file_outcomes_settled: false,
        released_hold_paths: None,
        planned_against_active_heads: false,
    };
    // Every write the document still owes its file, not only the head's: an
    // earlier write that did not land stays owed, and the head's write
    // expects the file to hold the write before it.
    let mut failed_jobs = replay_materializations_in_order(
        store,
        &materialization.root_dir,
        scope,
        now_ms,
        faults,
        &writes,
    )?
    .map_or(0, |stopped| stopped.unlanded);
    if !selected.is_empty() {
        let replay = replay_pending_materializations(
            store,
            &materialization.root_dir,
            scope,
            now_ms,
            faults,
            Some(&selected),
            false,
        )?;
        failed_jobs += replay.failed + selected.len().saturating_sub(replay.selected_seen);
    }
    if failed_jobs == 0 {
        Ok(())
    } else {
        Err(RuntimeError::ActiveVersionMaterializationIncomplete { failed_jobs })
    }
}

/// The document's pending file writes, in the order their moments happened.
/// Each expects the file to hold the write before it. Their jobs' timestamps
/// can tie within one drain, and their ids sort by hash, so only the moment
/// order replays them right.
fn pending_ydoc_writes_in(
    conn: &rusqlite::Connection,
    key: &DocKey,
) -> Result<Vec<String>, StorageError> {
    // Pending jobs are few: start from them and find each one's moment.
    let mut statement = conn
        .prepare_cached(
            "SELECT job.job_id FROM materialization_jobs AS job \
             CROSS JOIN moments AS moment \
             WHERE job.status='pending' AND job.workspace_id=?1 \
               AND job.job_id GLOB 'ydoc-mat_*' \
               AND moment.workspace_id=job.workspace_id \
               AND moment.moment_id=substr(job.job_id, 10) \
               AND moment.version_id=?2 AND moment.object_id=?3 \
             ORDER BY moment.moment_order",
        )
        .map_err(StorageError::corrupt_public)?;
    statement
        .query_map(
            params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .and_then(|rows| rows.collect())
        .map_err(StorageError::corrupt_public)
}

fn last_pending_write_before_in(
    conn: &rusqlite::Connection,
    key: &DocKey,
    moment_id: &str,
) -> Result<Option<String>, StorageError> {
    conn.query_row(
        "SELECT job.job_id FROM materialization_jobs AS job \
         CROSS JOIN moments AS moment \
         WHERE job.status='pending' AND job.workspace_id=?1 \
           AND job.job_id GLOB 'ydoc-mat_*' \
           AND moment.workspace_id=job.workspace_id \
           AND moment.moment_id=substr(job.job_id, 10) \
           AND moment.version_id=?2 AND moment.object_id=?3 \
           AND moment.moment_order < (SELECT moment_order FROM moments \
             WHERE workspace_id=?1 AND moment_id=?4) \
         ORDER BY moment.moment_order DESC LIMIT 1",
        params![key.workspace_id, key.version_id, key.object_id, moment_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(StorageError::corrupt_public)
}

fn head_moment_in(
    conn: &rusqlite::Connection,
    key: &DocKey,
) -> Result<Option<String>, StorageError> {
    conn.query_row(
        "SELECT latest_moment_id FROM snapshots \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        params![key.workspace_id, key.version_id, key.object_id],
        |row| row.get::<_, Option<String>>(0),
    )
    .optional()
    .map(Option::flatten)
    .map_err(StorageError::corrupt_public)
}

/// Where a note's write to its file stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum YdocWriteState {
    /// The file holds it, or a newer write replaced it.
    Landed,
    /// Still owed, and a later replay may land it.
    Owed,
    /// The file changed outside dohc, so it never lands.
    Conflicted,
}

fn ydoc_write_state_on_store(
    store: &mut EngineStore,
    key: &DocKey,
    moment_id: &str,
    materialization: &YdocCloseMaterialization,
    now_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<YdocWriteState, RuntimeError> {
    let (writes, before) = store.read_with(|conn| {
        Ok::<_, StorageError>((
            pending_ydoc_writes_in(conn, key)?,
            last_pending_write_before_in(conn, key, moment_id)?,
        ))
    })?;
    replay_materializations_in_order(
        store,
        &materialization.root_dir,
        MaterializationReplayScope {
            holds: None,
            workspace_id: &key.workspace_id,
            self_writes: Some(materialization.self_writes.as_ref()),
            progress: None,
            file_outcomes_settled: false,
            released_hold_paths: None,
            planned_against_active_heads: false,
        },
        now_ms,
        faults,
        &writes,
    )?;
    // A head with no write of its own needs the file to hold the newest
    // write before it, so that write answers for it. A write after the head
    // owes nothing to it.
    let own = [
        format!("ydoc-mat_{moment_id}"),
        format!("sync-mat_{moment_id}"),
    ];
    for job_id in own.iter().chain(&before) {
        if let Some(job) = store.load_materialization_job(job_id)? {
            return Ok(match job.status {
                JobStatus::Complete | JobStatus::Cancelled => YdocWriteState::Landed,
                JobStatus::Pending => YdocWriteState::Owed,
                JobStatus::Conflict => YdocWriteState::Conflicted,
            });
        }
    }
    Ok(YdocWriteState::Landed)
}

/// Local Y.Doc RPCs have no sync-pass result. Keep an actionable origination
/// decline visible at this boundary.
/// Live sessions can consume only coordinates for the lineage they opened.
/// A foreign base and every row behind it stay queued until close releases the
/// lease, so resync cannot replace the lineage behind the active editor.
fn drain_deferred_ydoc_for_live_session_rpc(
    store: &mut EngineStore,
    doc_cache: &mut WriterDocCache,
    key: &DocKey,
    expected_lineage_claim_id: Option<&str>,
    faults: &dyn FaultInjector,
) -> Result<dohc_engine_sync::YdocDrainResult, RuntimeError> {
    let drained = dohc_engine_sync::drain_deferred_ydoc_for_live_session(
        store,
        doc_cache,
        key,
        expected_lineage_claim_id,
        faults,
    )?;
    // Its rows stay queued; once validation completes, the operation runs
    // its checks again and this drain reports them.
    if let Some(pending) = drained.waiting {
        return Err(RuntimeError::DrainWaiting(pending));
    }
    for declined in &drained.sharing_declined {
        eprintln!("engine: {declined}");
    }
    Ok(drained)
}

#[cfg(test)]
mod scene_seed_transaction_tests {
    use super::*;
    use dohc_engine_storage::FaultPoint;
    use dohc_engine_testkit::{ScratchDir, ScriptedFaults};

    #[test]
    fn restored_asset_supersedes_its_earlier_cancelled_write() {
        use dohc_engine_storage::{
            MaterializationJobSpec, cancel_pending_jobs_for_path, enqueue_job, mark_job_complete,
        };
        let (_scratch, _, mut store) = dohc_engine_testkit::open_store();
        let key = DocKey::new("ws", "main", "scene").unwrap();
        let asset = ArtifactAssetDescriptor {
            id: "photo".into(),
            path: "assets/photo.png".into(),
            sha256: store.put_binary_blob(b"photo").unwrap(),
            mime_type: "image/png".into(),
            created: 1,
            last_retrieved: None,
            version: None,
        };
        let job = |generation| MaterializationJobSpec {
            job_id: format!("binary-mat_photo-{generation}"),
            workspace_id: key.workspace_id.clone(),
            target_path: asset.path.clone(),
            content_sha256: asset.sha256.clone(),
            preimage: Preimage::Absent,
            target_generation: generation,
            now_ms: generation,
        };
        store
            .write_with(&NoFaults, |tx| {
                let pending = || pending_scene_asset_jobs(tx, &key, std::slice::from_ref(&asset));
                enqueue_job(tx, &job(1))?;
                cancel_pending_jobs_for_path(tx, &key.workspace_id, &asset.path, 2)?;
                assert!(matches!(
                    pending(),
                    Err(RuntimeError::YdocArtifactAssetsInvalid)
                ));
                // A switch uses a timestamp, even when its file is older.
                let switch = MaterializationJobSpec {
                    job_id: "version-switch-mat_photo".into(),
                    ..job(10_000)
                };
                enqueue_job(tx, &switch)?;
                mark_job_complete(tx, &switch.job_id, 2)?;
                assert!(matches!(
                    pending(),
                    Err(RuntimeError::YdocArtifactAssetsInvalid)
                ));
                enqueue_job(tx, &job(3))?;
                assert_eq!(pending()?, vec![job(3).job_id]);
                mark_job_complete(tx, &job(3).job_id, 4)?;
                assert!(pending()?.is_empty());
                enqueue_job(tx, &job(5))?;
                cancel_pending_jobs_for_path(tx, &key.workspace_id, &asset.path, 6)?;
                assert!(matches!(
                    pending(),
                    Err(RuntimeError::YdocArtifactAssetsInvalid)
                ));
                Ok::<_, RuntimeError>(())
            })
            .unwrap();
    }

    #[test]
    fn scene_seed_rolls_back_lineage_assets_and_outbound_work_as_one_unit() {
        let scratch = ScratchDir::new().expect("scratch directory");
        let mut store = EngineStore::open(
            &dohc_engine_testkit::engine_db_path(&scratch).expect("engine database"),
            1,
        )
        .expect("open engine store");
        ensure_mutation_version_on_store(&mut store, "workspace", "main", 1, &NoFaults)
            .expect("ensure main version");
        let key = DocKey::new("workspace", "main", "drawing-object").expect("document key");
        let artifact = serde_json::json!({
            "type": "excalidraw",
            "version": 2,
            "source": "https://excalidraw.com",
            "elements": [{
                "id": "image-element",
                "type": "image",
                "x": 0,
                "y": 0,
                "width": 10,
                "height": 10,
                "angle": 0,
                "strokeColor": "transparent",
                "backgroundColor": "transparent",
                "fillStyle": "solid",
                "strokeWidth": 1,
                "strokeStyle": "solid",
                "roughness": 0,
                "opacity": 100,
                "groupIds": [],
                "frameId": null,
                "index": "a0",
                "roundness": null,
                "seed": 1,
                "version": 1,
                "versionNonce": 1,
                "isDeleted": false,
                "boundElements": null,
                "updated": 1,
                "link": null,
                "locked": false,
                "status": "saved",
                "fileId": "image-file",
                "scale": [1, 1],
                "crop": null
            }],
            "appState": {},
            "files": {
                "image-file": {
                    "id": "image-file",
                    "mimeType": "image/png",
                    "created": 1,
                    "dataURL": "data:image/png;base64,AQIDBA=="
                }
            }
        })
        .to_string();
        let faults = ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist);

        let result = seed_scene_from_artifact_on_store(
            &mut store,
            &mut WriterDocCache::new(),
            &key,
            "drawing.excalidraw",
            &artifact,
            "drawing-write",
            2,
            faults.as_ref(),
        );
        assert!(matches!(result, Err(RuntimeError::OperationCrashed)));
        assert!(faults.fired());

        store
            .read_with(|conn| {
                for table in [
                    "ydoc_docs",
                    "ydoc_updates",
                    "snapshots",
                    "moments",
                    "materialization_jobs",
                    "replication_log",
                ] {
                    let count: i64 = conn
                        .query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                            row.get(0)
                        })
                        .map_err(StorageError::corrupt_public)?;
                    assert_eq!(count, 0, "{table} must roll back with the scene seed");
                }
                Ok::<_, StorageError>(())
            })
            .expect("inspect rolled-back transaction");
    }
}

#[cfg(test)]
mod collection_adoption_settlement_tests {
    use super::*;
    use dohc_engine_domain::{WriteText, reconcile_collections_in_tx};
    use dohc_engine_testkit::ScratchDir;

    #[test]
    fn adoption_completion_requires_richdoc_bound_identity() {
        let scratch = ScratchDir::new().expect("scratch");
        let mut store = EngineStore::open(
            &dohc_engine_testkit::engine_db_path(&scratch).expect("database"),
            1,
        )
        .expect("store");
        ensure_mutation_version_on_store(&mut store, "workspace", "main", 1, &NoFaults)
            .expect("version");
        for (object, path, text) in [
            ("schema", "tasks/collection.yaml", "fields: {}\n"),
            (
                "record",
                "tasks/record.md",
                "---\nid: rec_aaaaaaaaaaaaaaaaaaaaaaaaaa\n---\n",
            ),
            (
                "other",
                "tasks/other.md",
                "---\nid: rec_bbbbbbbbbbbbbbbbbbbbbbbbbb\n---\n",
            ),
        ] {
            VersionedTextStore::new(&mut store)
                .write_text(
                    &WriteText {
                        workspace_id: "workspace".into(),
                        version_id: "main".into(),
                        object_id: object.into(),
                        path: path.into(),
                        text: text.into(),
                        moment_id: format!("moment-{object}"),
                        metadata_origin: "test".into(),
                        metadata_summary: None,
                        metadata_correlation_id: None,
                        author_json: None,
                        now_ms: 2,
                        request_id: None,
                    },
                    &NoFaults,
                )
                .expect("fixture");
        }
        store
            .write_with(&NoFaults, |tx| {
                reconcile_collections_in_tx(tx, "workspace", "main")
            })
            .expect("pending bindings");
        let key = DocKey::new("workspace", "main", "record").expect("key");
        let state = |store: &EngineStore| {
            store
                .read_with(|conn| {
                    conn.query_row(
                        "SELECT adoption_state FROM collection_records WHERE object_id='record'",
                        [],
                        |row| row.get::<_, String>(0),
                    )
                })
                .expect("binding")
        };
        assert_eq!(state(&store), "pending");
        assert!(
            !settled_collection_record_reconcile_required(
                &mut store,
                &key,
                "tasks/record.md",
                false,
                &NoFaults
            )
            .expect("non-richdoc settlement")
        );
        assert_eq!(state(&store), "pending");
        assert!(
            settled_collection_record_reconcile_required(
                &mut store,
                &key,
                "tasks/moved.md",
                true,
                &NoFaults
            )
            .expect("stale path")
        );
        assert_eq!(state(&store), "pending");
        store.write_with(&NoFaults, |tx| tx.execute(
            "UPDATE collection_records SET record_id='rec_cccccccccccccccccccccccccc' WHERE object_id='record'", [],
        ).map_err(StorageError::persist_public)).expect("identity mismatch");
        assert!(
            settled_collection_record_reconcile_required(
                &mut store,
                &key,
                "tasks/record.md",
                true,
                &NoFaults
            )
            .expect("mismatched settlement")
        );
        assert_eq!(state(&store), "pending");
        store.write_with(&NoFaults, |tx| tx.execute(
            "UPDATE collection_records SET record_id='rec_aaaaaaaaaaaaaaaaaaaaaaaaaa' WHERE object_id='record'", [],
        ).map_err(StorageError::persist_public)).expect("restore binding");
        assert!(
            !settled_collection_record_reconcile_required(
                &mut store,
                &key,
                "tasks/record.md",
                true,
                &NoFaults
            )
            .expect("completed settlement")
        );
        assert_eq!(state(&store), "adopted");
        assert!(
            !settled_collection_record_reconcile_required(
                &mut store,
                &key,
                "tasks/record.md",
                true,
                &NoFaults
            )
            .expect("idempotent completion")
        );
        let other: String = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT adoption_state FROM collection_records WHERE object_id='other'",
                    [],
                    |row| row.get(0),
                )
            })
            .expect("other binding");
        assert_eq!(other, "pending");
    }
}

/// Returns false for an adopted owner, whose appends must not claim local automations.
#[allow(clippy::too_many_arguments)]
fn journal_local_append_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    content_kind: ContentKind,
    update: &[u8],
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    seed_source: Option<&dohc_engine_collab::owner_base_source::OwnerSeedSource>,
    resolver: Option<&dohc_engine_collab::reader_resolver::ReaderResolver>,
    preparations: &dohc_engine_collab::live_update_application::RetirementPreparations,
    sharing_declined: &mut Option<SharingDeclined>,
    outcome: &mut AppendOutcome,
    now_ms: i64,
) -> Result<bool, CollabError> {
    let update_sha = &hex_sha256(update);
    let require_exact = seed_source.is_some_and(|source| source.require_exact);
    dohc_engine_collab::owner_outbox::append_adopted_local_update_in_tx(
        tx,
        key,
        path,
        outcome.seq,
        update,
        preparations,
        now_ms,
    )?;
    if dohc_engine_collab::owner_outbox::has_adopted_owner_in(tx, key)? {
        outcome.emit_outbound = false;
        return Ok(false);
    }
    // Origination is asked first and owns the base-once decision: it
    // originates only a lineage that has no base yet. The base is a
    // full state, so it already carries this append and every row the
    // lineage held before it — a delta beside it would be redundant.
    // Everything else journals its delta.
    let base_originated = match dohc_engine_sync::originate_appended_ydoc_base_in_tx(
        tx,
        key,
        path,
        actor_origin_id,
        attribution,
        seed_source,
        now_ms,
    )
    .map_err(|error| dohc_engine_collab::CollabError::Corrupt {
        reason: format!("outbound ydoc.update base origination failed: {error}"),
    })? {
        dohc_engine_sync::BaseOrigination::Originated { base_snapshot_sha } => {
            if let Some(source) = seed_source {
                let retained =
                    dohc_engine_collab::owner_base_source::retain_owner_base_source_in_tx(
                        tx,
                        key,
                        path,
                        &base_snapshot_sha,
                        source,
                        resolver,
                    )?;
                if require_exact && !retained {
                    return Err(CollabError::SeedFidelityRefused);
                }
            }
            true
        }
        dohc_engine_sync::BaseOrigination::Declined(reason) => {
            if require_exact {
                return Err(CollabError::UpdateTooLarge {
                    actual: reason.observed_bytes,
                    max: reason.limit_bytes,
                });
            }
            *sharing_declined = Some(reason);
            false
        }
        dohc_engine_sync::BaseOrigination::NothingToDo if require_exact => {
            return Err(CollabError::SeedSourceChanged);
        }
        dohc_engine_sync::BaseOrigination::NothingToDo => false,
    };
    if !base_originated && outcome.emit_outbound {
        let lineage_claim_id = dohc_engine_collab::read_marker_in(tx, key)?
            .and_then(|marker| marker.lineage_claim_id)
            .ok_or_else(|| dohc_engine_collab::CollabError::Corrupt {
                reason: "exact Y.Doc lineage has no claim id".to_owned(),
            })?;
        let source = dohc_engine_sync::journal_local_op_coordinate_in_tx(
            tx,
            &key.workspace_id,
            "ydoc.update",
            &ydoc_update_payload(
                key,
                path,
                content_kind,
                update_sha,
                &lineage_claim_id,
                actor_origin_id,
                attribution,
                false,
            ),
            now_ms,
        )
        .map_err(|error| dohc_engine_collab::CollabError::Corrupt {
            // Named explicitly: an exact replicated lineage
            // with NO sync identity is a half-initialized state
            // (every real replicated flow runs sync init first —
            // pulls require the identity and the TS driver creates
            // it when journaling the base). Fail closed with a
            // diagnosable reason rather than a generic failure; an
            // identity cannot be seeded down here (origin identity
            // is minted by sync init, not the collab layer).
            reason: format!("outbound ydoc.update journal append failed: {error}"),
        })?;
        // The op's replication coordinate exists only now, after the
        // journal assigned it. Thread it into the facts so record
        // events and the automation trigger key see the same
        // coordinate every peer derives from the envelope. A
        // base-originated or never-synced apply keeps `None`; its
        // per-change key is the history row id.
        if let Some(facts) = outcome.record_facts.as_mut() {
            facts.source = Some(source);
        }
    }
    Ok(true)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn journal_recovery_append_in_tx(
    tx: &rusqlite::Transaction<'_>,
    key: &DocKey,
    path: &str,
    content_kind: ContentKind,
    update: &[u8],
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    preparations: &dohc_engine_collab::live_update_application::RetirementPreparations,
    outcome: &mut AppendOutcome,
    now_ms: i64,
) -> Result<bool, CollabError> {
    if outcome.deduped {
        return Ok(false);
    }
    journal_local_append_in_tx(
        tx,
        key,
        path,
        content_kind,
        update,
        actor_origin_id,
        attribution,
        None,
        None,
        preparations,
        &mut None,
        outcome,
        now_ms,
    )
}

#[cfg(test)]
mod settle_preimage_tests {
    use super::*;
    use dohc_engine_testkit::ScratchDir;

    /// A settle may replace an outside save the owner draft took in, as it
    /// replaces its own last write, and refuses any other bytes on disk (#4003).
    #[test]
    fn a_settle_replaces_a_taken_outside_save_and_no_other() {
        let scratch = ScratchDir::new().unwrap();
        std::fs::write(scratch.path().join("note.md"), "Saved outside.\n").unwrap();
        let taken = hex_sha256(b"Saved outside.\n");
        let last_write = hex_sha256(b"dohc's last write\n");
        let projected = hex_sha256(b"Typed after the take.\n");
        let preimage = |taken: Option<&str>| {
            ydoc_settle_disk_preimage(
                scratch.path(),
                "note.md",
                Some(&last_write),
                taken,
                &projected,
            )
        };
        for other in [None, Some(projected.as_str())] {
            assert!(
                matches!(
                    preimage(other),
                    Err(RuntimeError::Domain(DomainError::ConflictStaleTarget))
                ),
                "{other:?}"
            );
        }
        assert!(matches!(
            preimage(Some(&taken)),
            Ok(Some(Preimage::Present(sha))) if sha == taken
        ));
    }
}

#[cfg(test)]
mod wave2_open_and_cache_tests {
    use super::*;
    use dohc_engine_collab::{LeaseRegistry, LocalAppend, MarkerCreation};
    use dohc_engine_domain::{CaptureIngest, WriteBinary, WriteText};
    use dohc_engine_storage::capture_file_holds::{self, CaptureFileHold};
    use dohc_engine_testkit::{ScratchDir, engine_db_path};

    fn write_text_input(
        workspace_id: &str,
        version_id: &str,
        object_id: &str,
        path: &str,
        text: &str,
        moment_id: &str,
        now_ms: i64,
    ) -> WriteText {
        WriteText {
            workspace_id: workspace_id.to_owned(),
            version_id: version_id.to_owned(),
            object_id: object_id.to_owned(),
            path: path.to_owned(),
            text: text.to_owned(),
            moment_id: moment_id.to_owned(),
            metadata_origin: "api".to_owned(),
            metadata_summary: None,
            metadata_correlation_id: None,
            author_json: None,
            now_ms,
            request_id: None,
        }
    }

    fn plaintext_update(text: &str) -> Vec<u8> {
        let doc = Ydoc::wire();
        doc.plaintext_insert(0, text)
    }

    #[tokio::test]
    async fn ydoc_open_bare_marker_rewrites_before_scene_seed_and_preserves_non_draining_opens() {
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).unwrap().actor;
        let token = CancellationToken::new();

        // 1. Non-draining opens (collections.rs:1273 expected_key=None and
        //    collections.rs:1302 expected_key=Some(&key)) must rewrite bare
        //    markers, whereas ydoc_open_probe and mismatched expected_key must not.
        let note_written = actor
            .versioned_text_write(
                write_text_input(
                    "ws-bare", "main", "obj-note", "note.md", "# Hi\n", "m-note", 2,
                ),
                Arc::new(NoFaults),
                token.clone(),
            )
            .await
            .unwrap();
        let note_key = DocKey::new("ws-bare", "main", &note_written.snapshot.object_id).unwrap();
        let mismatched_key = DocKey::new("ws-bare", "main", "other-object").unwrap();
        let note_key_seed = note_key.clone();
        actor
            .run(move |store, _| {
                dohc_engine_collab::ensure_marker(
                    store,
                    &note_key_seed,
                    ContentKind::Plaintext,
                    Regime::LocalOnly,
                    &NoFaults,
                    3,
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let probed = actor
            .ydoc_open_probe(
                "ws-bare".into(),
                4,
                "main".into(),
                "note.md".into(),
                token.clone(),
            )
            .await
            .unwrap();
        assert_eq!(probed.key, note_key);
        let note_key_check = note_key.clone();
        let kind_after_probe = actor
            .run(move |store, _| {
                Ok(dohc_engine_collab::read_marker(store, &note_key_check)?
                    .unwrap()
                    .content_kind)
            })
            .await
            .unwrap();
        assert_eq!(
            kind_after_probe,
            ContentKind::Plaintext,
            "ydoc_open_probe must not rewrite bare markers"
        );

        let mismatched = actor
            .ydoc_open_state(
                "ws-bare".into(),
                5,
                false,
                Some(mismatched_key),
                "main".into(),
                "note.md".into(),
                Some(ContentKind::Richdoc),
                token.clone(),
            )
            .await
            .unwrap();
        assert_eq!(
            mismatched.content_kind,
            ContentKind::Plaintext,
            "mismatched expected_key must not rewrite another object's bare marker"
        );

        // expected_key = None, drain_deferred = false (collections.rs:1273).
        let opened_none = actor
            .ydoc_open_state(
                "ws-bare".into(),
                6,
                false,
                None,
                "main".into(),
                "note.md".into(),
                Some(ContentKind::Richdoc),
                token.clone(),
            )
            .await
            .unwrap();
        assert_eq!(opened_none.content_kind, ContentKind::Richdoc);

        // Reset bare marker back to Plaintext and test expected_key = Some(&key),
        // drain_deferred = false (collections.rs:1302).
        let note_key_reset = note_key.clone();
        actor
            .run(move |store, _| {
                dohc_engine_collab::rewrite_bare_marker_content_kind(
                    store,
                    &note_key_reset,
                    ContentKind::Plaintext,
                    &NoFaults,
                    7,
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let opened_some = actor
            .ydoc_open_state(
                "ws-bare".into(),
                8,
                false,
                Some(note_key.clone()),
                "main".into(),
                "note.md".into(),
                Some(ContentKind::Richdoc),
                token.clone(),
            )
            .await
            .unwrap();
        assert_eq!(opened_some.content_kind, ContentKind::Richdoc);

        // 2. Scene open with seed_from_artifact=true over a bare Plaintext marker
        //    must rewrite the bare marker to Scene BEFORE seeding (no ContentKindMismatch).
        let portable_scene = serde_json::json!({
            "type": "excalidraw",
            "version": 2,
            "source": "https://excalidraw.com",
            "elements": [],
            "appState": {},
            "files": {}
        })
        .to_string();
        let scene_written = actor
            .versioned_text_write(
                write_text_input(
                    "ws-bare",
                    "main",
                    "obj-scene",
                    "board.excalidraw",
                    &portable_scene,
                    "m-scene",
                    9,
                ),
                Arc::new(NoFaults),
                token.clone(),
            )
            .await
            .unwrap();
        let scene_key = DocKey::new("ws-bare", "main", &scene_written.snapshot.object_id).unwrap();
        let scene_key_seed = scene_key.clone();
        actor
            .run(move |store, _| {
                dohc_engine_collab::ensure_marker(
                    store,
                    &scene_key_seed,
                    ContentKind::Plaintext,
                    Regime::LocalOnly,
                    &NoFaults,
                    10,
                )?;
                Ok(())
            })
            .await
            .unwrap();

        let scene_probe = actor
            .ydoc_open_probe(
                "ws-bare".into(),
                11,
                "main".into(),
                "board.excalidraw".into(),
                token.clone(),
            )
            .await
            .unwrap();
        assert_eq!(scene_probe.key, scene_key);
        let opened_scene = actor
            .ydoc_open_state_with_artifact_seed(
                "ws-bare".into(),
                12,
                true,
                Some(scene_probe.key),
                "main".into(),
                "board.excalidraw".into(),
                Some(ContentKind::Scene),
                true,
                token,
            )
            .await
            .expect("bare plaintext marker must rewrite before scene artifact seed");
        assert_eq!(opened_scene.content_kind, ContentKind::Scene);
        assert!(opened_scene.lineage_existing);

        supervisor.close(&db).unwrap();
    }

    #[test]
    fn ydoc_open_keeps_unsaved_legacy_edits_when_projection_fails() {
        use yrs::{Map, ReadTxn, StateVector, Transact};

        let (_scratch, _, mut store) = dohc_engine_testkit::open_store();
        let key = DocKey::new("ws", "main", "note").unwrap();
        let mut text = VersionedTextStore::new(&mut store);
        text.ensure_main_version("ws", "main", 1, &NoFaults)
            .unwrap();
        text.write_text(
            &write_text_input("ws", "main", "note", "note.md", "Saved", "saved", 2),
            &NoFaults,
        )
        .unwrap();

        // A legacy note kept the previous body with its frontmatter. It
        // cannot safely reuse that source when projecting the new body.
        let legacy = yrs::Doc::new();
        let meta = legacy.get_or_insert_map("meta");
        meta.insert(
            &mut legacy.transact_mut(),
            "dohcFrontmatterSource",
            "---\ntitle: Plan\n---\n\nSaved",
        );
        let draft = Ydoc::wire();
        draft
            .apply(
                &legacy
                    .transact()
                    .encode_state_as_update_v1(&StateVector::default()),
            )
            .unwrap();
        draft.richdoc_append_paragraph("Not yet saved");
        let mut cache = WriterDocCache::new();
        dohc_engine_collab::record_local_update(
            &mut store,
            &mut cache,
            &key,
            &draft.encode_full_state(),
            LocalAppend {
                marker: Some(MarkerCreation {
                    path: Some("note.md"),
                    content_kind: ContentKind::Richdoc,
                    regime: Regime::LocalOnly,
                }),
                ..Default::default()
            },
            &NoFaults,
            3,
            |_, _, _| Ok(()),
        )
        .unwrap();
        let load = |store: &EngineStore| {
            dohc_engine_collab::load_persisted(store, &key)
                .unwrap()
                .unwrap()
        };
        let before = load(&store);
        assert_eq!(before.doc.note_schema_version(), 1);
        assert_eq!(
            before.marker.lineage_claim_status,
            LineageClaimStatus::Unclaimed
        );
        assert!(matches!(
            before.doc.project(ContentKind::Richdoc),
            Err(CollabError::FrontmatterEditRefused)
        ));

        let opened = ydoc_open_state_on_store(
            &mut store,
            &mut cache,
            "ws",
            4,
            true,
            Some(&key),
            "main",
            "note.md",
            Some(ContentKind::Richdoc),
            true,
            &CancellationToken::new(),
        );
        assert!(
            matches!(
                opened,
                Err(RuntimeError::Collab(CollabError::FrontmatterEditRefused))
            ),
            "{opened:?}"
        );
        let after = load(&store);
        assert_eq!(after.marker, before.marker);
        assert_eq!(
            after.doc.encode_full_state(),
            before.doc.encode_full_state()
        );
    }

    #[tokio::test]
    async fn ydoc_open_retired_corrupt_lineage_still_surfaces_corruption() {
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).unwrap().actor;
        let token = CancellationToken::new();

        let key = DocKey::new(
            "ws-corrupt",
            "main",
            derive_capture_object_id("ws-corrupt", "main", "gone.md"),
        )
        .unwrap();
        let update = plaintext_update("durable draft");
        let key_setup = key.clone();
        actor
            .run(move |store, cache| {
                VersionedTextStore::new(store).ensure_main_version(
                    "ws-corrupt",
                    "main",
                    1,
                    &NoFaults,
                )?;
                store.write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                         VALUES (?1, ?2, 1)",
                        params![key_setup.workspace_id, key_setup.object_id],
                    )
                    .map_err(StorageError::persist_public)?;
                    Ok::<_, StorageError>(())
                })?;
                dohc_engine_collab::record_local_update(
                    store,
                    cache,
                    &key_setup,
                    &update,
                    LocalAppend {
                        marker: Some(MarkerCreation {
                            path: Some("gone.md"),
                            content_kind: ContentKind::Plaintext,
                            regime: Regime::LocalOnly,
                        }),
                        ..Default::default()
                    },
                    &NoFaults,
                    2,
                    |_tx, _outcome, _sha| Ok(()),
                )?;
                // Mark as settled (so absent file triggers retired_artifact) and
                // corrupt the update blob bytes so load_persisted must reject it.
                store.write_with(&NoFaults, |tx| {
                    tx.execute(
                        "UPDATE ydoc_docs SET last_settled_sha=?4 \
                         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                        params![
                            key_setup.workspace_id,
                            key_setup.version_id,
                            key_setup.object_id,
                            hex_sha256(b"gone")
                        ],
                    )
                    .map_err(StorageError::persist_public)?;
                    tx.execute(
                        "UPDATE binary_blobs SET bytes = X'deadbeef', byte_length = 4 \
                         WHERE sha256 IN (\
                             SELECT update_blob_sha256 FROM ydoc_updates \
                             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3\
                         )",
                        params![
                            key_setup.workspace_id,
                            key_setup.version_id,
                            key_setup.object_id
                        ],
                    )
                    .map_err(StorageError::persist_public)?;
                    Ok::<_, StorageError>(())
                })?;
                Ok(())
            })
            .await
            .unwrap();

        let probe = actor
            .ydoc_open_probe(
                "ws-corrupt".into(),
                3,
                "main".into(),
                "gone.md".into(),
                token.clone(),
            )
            .await
            .expect("probe derives key without reconstructing doc");
        assert_eq!(probe.key, key);
        assert!(probe.head_blob_sha256.is_none());

        let opened = actor
            .ydoc_open_state(
                "ws-corrupt".into(),
                4,
                true,
                Some(probe.key),
                "main".into(),
                "gone.md".into(),
                Some(ContentKind::Plaintext),
                token,
            )
            .await;
        assert!(
            matches!(
                opened,
                Err(RuntimeError::Collab(CollabError::Storage(
                    StorageError::BlobIntegrity { .. }
                )))
            ),
            "post-lease retired_artifact reset must surface torn/corrupt lineage instead of erasing it: {opened:?}"
        );
        let key_check = key.clone();
        let remaining_updates: i64 = actor
            .run(move |store, _| {
                store
                    .read_with(|conn| {
                        conn.query_row(
                            "SELECT COUNT(*) FROM ydoc_updates \
                         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                            params![
                                key_check.workspace_id,
                                key_check.version_id,
                                key_check.object_id
                            ],
                            |row| row.get(0),
                        )
                        .map_err(StorageError::corrupt_public)
                    })
                    .map_err(RuntimeError::from)
            })
            .await
            .unwrap();
        assert_eq!(
            remaining_updates, 1,
            "corrupt retired lineage rows must remain untouched on error"
        );
        supervisor.close(&db).unwrap();
    }

    #[tokio::test]
    async fn ydoc_open_torn_replicated_lineage_rejects_before_draining_deferred_update() {
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).unwrap().actor;
        let token = CancellationToken::new();

        let written = actor
            .versioned_text_write(
                write_text_input("ws-torn", "main", "obj-torn", "torn.md", "v0\n", "m-t0", 2),
                Arc::new(NoFaults),
                token.clone(),
            )
            .await
            .unwrap();
        let key = DocKey::new("ws-torn", "main", &written.snapshot.object_id).unwrap();
        let base_update = plaintext_update("initial-base");
        let peer_delta = plaintext_update("peer-delta");
        let key_setup = key.clone();
        actor
            .run(move |store, cache| {
                dohc_engine_collab::record_local_update(
                    store,
                    cache,
                    &key_setup,
                    &base_update,
                    LocalAppend {
                        marker: Some(MarkerCreation {
                            path: Some("torn.md"),
                            content_kind: ContentKind::Plaintext,
                            regime: Regime::Replicated,
                        }),
                        ..Default::default()
                    },
                    &NoFaults,
                    3,
                    |_tx, _outcome, _sha| Ok(()),
                )?;
                let claim_setup = store.put_binary_blob(b"claim-torn")?;
                let peer_sha = store.put_binary_blob(&peer_delta)?;
                let payload = ydoc_update_payload(
                    &key_setup,
                    "torn.md",
                    ContentKind::Plaintext,
                    &peer_sha,
                    &claim_setup,
                    None,
                    None,
                    false,
                );
                store.write_with(&NoFaults, |tx| {
                    tx.execute(
                        "UPDATE ydoc_docs SET lineage_claim_status='exact', lineage_claim_id=?4 \
                         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                        params![
                            key_setup.workspace_id,
                            key_setup.version_id,
                            key_setup.object_id,
                            claim_setup
                        ],
                    )
                    .map_err(StorageError::persist_public)?;
                    tx.execute(
                        "INSERT INTO replication_log \
                         (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, imported) \
                         VALUES (?1, 'peer', 0, 'ydoc.update', ?2, 4, 1)",
                        params![key_setup.workspace_id, payload.to_string()],
                    )
                    .map_err(StorageError::persist_public)?;
                    tx.execute(
                        "INSERT INTO ydoc_deferred_updates \
                         (workspace_id, version_id, object_id, origin_id, origin_seq, recorded_at_ms, lineage_claim_id) \
                         VALUES (?1, ?2, ?3, 'peer', 0, 4, ?4)",
                        params![
                            key_setup.workspace_id,
                            key_setup.version_id,
                            key_setup.object_id,
                            claim_setup
                        ],
                    )
                    .map_err(StorageError::persist_public)?;
                    // Tear seq 1 out of ydoc_updates while leaving head_update_seq = 1.
                    tx.execute(
                        "DELETE FROM ydoc_updates \
                         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                        params![
                            key_setup.workspace_id,
                            key_setup.version_id,
                            key_setup.object_id
                        ],
                    )
                    .map_err(StorageError::persist_public)?;
                    Ok::<_, StorageError>(())
                })?;
                cache.clear();
                Ok(())
            })
            .await
            .unwrap();

        let opened = actor
            .ydoc_open_state(
                "ws-torn".into(),
                10,
                true,
                Some(key.clone()),
                "main".into(),
                "torn.md".into(),
                Some(ContentKind::Plaintext),
                token,
            )
            .await;
        assert!(
            matches!(
                opened,
                Err(RuntimeError::Collab(CollabError::Corrupt { .. }))
            ),
            "torn replicated lineage must fail before draining deferred updates: {opened:?}"
        );

        let key_check = key.clone();
        let (head_seq, deferred_count): (i64, i64) = actor
            .run(move |store, _| {
                store
                    .read_with(|conn| {
                        let head_seq: i64 = conn
                            .query_row(
                                "SELECT head_update_seq FROM ydoc_docs \
                                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                                params![
                                    key_check.workspace_id,
                                    key_check.version_id,
                                    key_check.object_id
                                ],
                                |row| row.get(0),
                            )
                            .map_err(StorageError::corrupt_public)?;
                        let deferred_count: i64 = conn
                            .query_row(
                                "SELECT COUNT(*) FROM ydoc_deferred_updates \
                                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                                params![
                                    key_check.workspace_id,
                                    key_check.version_id,
                                    key_check.object_id
                                ],
                                |row| row.get(0),
                            )
                            .map_err(StorageError::corrupt_public)?;
                        Ok::<_, StorageError>((head_seq, deferred_count))
                    })
                    .map_err(RuntimeError::from)
            })
            .await
            .unwrap();
        assert_eq!(head_seq, 1, "marker head_update_seq must remain untouched");
        assert_eq!(deferred_count, 1, "deferred delta must remain queued");
        supervisor.close(&db).unwrap();
    }

    #[tokio::test]
    async fn ydoc_open_retired_scene_with_missing_asset_preserves_canonical_rows() {
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).unwrap().actor;
        let token = CancellationToken::new();

        let key = DocKey::new(
            "ws-scene",
            "main",
            derive_capture_object_id("ws-scene", "main", "board.excalidraw"),
        )
        .unwrap();
        let imported = import_portable_scene(
            &serde_json::json!({
                "type": "excalidraw",
                "elements": [{"id": "image", "type": "image", "version": 1, "versionNonce": 1,
                    "index": "a0", "isDeleted": false, "fileId": "file"}],
                "files": {"file": {"id": "file", "mimeType": "image/png", "created": 1,
                    "dataURL": "data:image/png;base64,AQIDBA=="}}
            })
            .to_string(),
        )
        .unwrap();
        let sha = hex_sha256(&imported.files["file"].bytes);
        let asset_ref = dohc_engine_collab::scene_asset_ref(
            "ws-scene",
            "main",
            &key.object_id,
            &sha,
            "image/png",
        )
        .unwrap();
        let assets = BTreeMap::from([(
            "file".to_owned(),
            serde_json::json!({
                "id": "file", "mimeType": "image/png", "created": 1, "ref": asset_ref, "sha256": sha
            })
            .to_string(),
        )]);
        let doc = Ydoc::wire();
        doc.apply(&imported.initial_update).unwrap();
        doc.apply(&encode_scene_asset_records(&assets).unwrap())
            .unwrap();
        let full_update = doc.encode_full_state();

        let key_setup = key.clone();
        actor
            .run(move |store, cache| {
                VersionedTextStore::new(store)
                    .ensure_main_version("ws-scene", "main", 1, &NoFaults)?;
                store.write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                         VALUES (?1, ?2, 1)",
                        params![key_setup.workspace_id, key_setup.object_id],
                    )
                    .map_err(StorageError::persist_public)?;
                    Ok::<_, StorageError>(())
                })?;
                dohc_engine_collab::record_local_update(
                    store,
                    cache,
                    &key_setup,
                    &full_update,
                    LocalAppend {
                        marker: Some(MarkerCreation {
                            path: Some("board.excalidraw"),
                            content_kind: ContentKind::Scene,
                            regime: Regime::LocalOnly,
                        }),
                        ..Default::default()
                    },
                    &NoFaults,
                    2,
                    |_tx, _outcome, _sha| Ok(()),
                )?;
                store.write_with(&NoFaults, |tx| {
                    tx.execute(
                        "UPDATE ydoc_docs SET last_settled_sha=?4 \
                         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                        params![
                            key_setup.workspace_id,
                            key_setup.version_id,
                            key_setup.object_id,
                            hex_sha256(b"settled-scene")
                        ],
                    )
                    .map_err(StorageError::persist_public)?;
                    Ok::<_, StorageError>(())
                })?;
                Ok(())
            })
            .await
            .unwrap();

        let opened = actor
            .ydoc_open_state(
                "ws-scene".into(),
                10,
                true,
                Some(key.clone()),
                "main".into(),
                "board.excalidraw".into(),
                Some(ContentKind::Scene),
                token,
            )
            .await;
        assert!(
            matches!(
                opened,
                Err(RuntimeError::YdocArtifactAssetsPending
                    | RuntimeError::YdocArtifactAssetsInvalid)
            ),
            "retired local scene with unavailable asset must fail before deletion: {opened:?}"
        );

        let key_check = key.clone();
        let (head_seq, update_rows): (i64, i64) = actor
            .run(move |store, _| {
                store
                    .read_with(|conn| {
                        let head_seq: i64 = conn
                            .query_row(
                                "SELECT head_update_seq FROM ydoc_docs \
                                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                                params![
                                    key_check.workspace_id,
                                    key_check.version_id,
                                    key_check.object_id
                                ],
                                |row| row.get(0),
                            )
                            .map_err(StorageError::corrupt_public)?;
                        let update_rows: i64 = conn
                            .query_row(
                                "SELECT COUNT(*) FROM ydoc_updates \
                                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                                params![
                                    key_check.workspace_id,
                                    key_check.version_id,
                                    key_check.object_id
                                ],
                                |row| row.get(0),
                            )
                            .map_err(StorageError::corrupt_public)?;
                        Ok::<_, StorageError>((head_seq, update_rows))
                    })
                    .map_err(RuntimeError::from)
            })
            .await
            .unwrap();
        assert_eq!(
            head_seq, 1,
            "retired scene marker head_update_seq must survive"
        );
        assert_eq!(
            update_rows, 1,
            "retired scene canonical updates must survive"
        );
        supervisor.close(&db).unwrap();
    }

    #[tokio::test]
    async fn selective_local_write_evicts_target_across_aba_and_keeps_unrelated_doc_warm() {
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).unwrap().actor;
        let token = CancellationToken::new();

        let a = actor
            .versioned_text_write(
                write_text_input("ws-aba", "main", "obj-a", "a.md", "a0\n", "m-a0", 2),
                Arc::new(NoFaults),
                token.clone(),
            )
            .await
            .unwrap();
        let b = actor
            .versioned_text_write(
                write_text_input("ws-aba", "main", "obj-b", "b.md", "b0\n", "m-b0", 3),
                Arc::new(NoFaults),
                token.clone(),
            )
            .await
            .unwrap();
        let key_a = DocKey::new("ws-aba", "main", &a.snapshot.object_id).unwrap();
        let key_b = DocKey::new("ws-aba", "main", &b.snapshot.object_id).unwrap();

        // Warm both A and B in WriterDocCache and compact A to (1, 1).
        let doc_a1 = Ydoc::wire();
        let ua = doc_a1.plaintext_insert(0, "alpha-1");
        let doc_b1 = Ydoc::wire();
        let ub = doc_b1.plaintext_insert(0, "beta-1");
        let (ka, kb) = (key_a.clone(), key_b.clone());
        actor
            .run(move |store, cache| {
                for (key, path, bytes) in [(&ka, "a.md", &ua), (&kb, "b.md", &ub)] {
                    dohc_engine_collab::record_local_update(
                        store,
                        cache,
                        key,
                        bytes,
                        LocalAppend {
                            marker: Some(MarkerCreation {
                                path: Some(path),
                                content_kind: ContentKind::Plaintext,
                                regime: Regime::LocalOnly,
                            }),
                            ..Default::default()
                        },
                        &NoFaults,
                        4,
                        |_tx, _outcome, _sha| Ok(()),
                    )?;
                }
                if let TxnOutcome::Committed(dohc_engine_collab::CompactOutcome::Compacted {
                    up_to_seq,
                    snapshot_sha,
                    ..
                }) = dohc_engine_collab::maybe_compact(store, &ka, 0, &NoFaults, 5)?
                {
                    cache.note_compacted(store, &ka, up_to_seq, &snapshot_sha);
                }
                Ok(())
            })
            .await
            .unwrap();

        // Unrelated text write C must leave B warm in WriterDocCache.
        actor
            .versioned_text_write(
                write_text_input("ws-aba", "main", "obj-c", "c.md", "c0\n", "m-c0", 6),
                Arc::new(NoFaults),
                token.clone(),
            )
            .await
            .unwrap();
        let stats_before_b = actor.run(|_, cache| Ok(cache.stats())).await.unwrap();
        let ub2 = doc_b1.plaintext_insert(6, "-more");
        let kb2 = key_b.clone();
        actor
            .run(move |store, cache| {
                dohc_engine_collab::record_local_update(
                    store,
                    cache,
                    &kb2,
                    &ub2,
                    LocalAppend::default(),
                    &NoFaults,
                    7,
                    |_tx, _outcome, _sha| Ok(()),
                )?;
                Ok(())
            })
            .await
            .unwrap();
        let stats_after_b = actor.run(|_, cache| Ok(cache.stats())).await.unwrap();
        assert!(
            stats_after_b.hits > stats_before_b.hits,
            "unrelated write C must keep B warm in WriterDocCache"
        );

        // ABA on A: retire A via versioned_binary_write, re-seed A with different
        // content, compact back to identical (head_update_seq=1, head_snapshot_seq=1),
        // then append again. The debug CACHE-VALID oracle asserts no stale hit on A,
        // while B still hits warm!
        actor
            .versioned_binary_write(
                WriteBinary {
                    workspace_id: "ws-aba".to_owned(),
                    version_id: "main".to_owned(),
                    object_id: a.snapshot.object_id.clone(),
                    path: "a.md".to_owned(),
                    bytes: b"\x00\x01binary".to_vec(),
                    moment_id: "m-a-bin".to_owned(),
                    metadata_origin: "api".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 8,
                    request_id: None,
                },
                scratch.path().to_owned(),
                Arc::new(()),
                Arc::new(NoFaults),
                token.clone(),
            )
            .await
            .unwrap();

        let doc_a2 = Ydoc::wire();
        let ua2 = doc_a2.plaintext_insert(0, "rebuilt-different-history");
        let ua3 = doc_a2.plaintext_insert(25, "!");
        let (ka3, kb3) = (key_a.clone(), key_b.clone());
        actor
            .run(move |store, cache| {
                // B must still be a cache hit!
                assert!(
                    store.read_with(|conn| {
                        Ok::<_, CollabError>(cache.doc_for_consumer(conn, &kb3)?.is_some())
                    })?,
                    "binary write on A must not evict unrelated B"
                );
                // Rebuild A through a separate scratch cache so if
                // versioned_binary_write had failed to evict A, the actor's
                // cache would still hold alpha-1 at identical (1, 1)
                // coordinates and trip the CACHE-VALID ABA oracle below.
                let mut scratch_cache = WriterDocCache::new();
                dohc_engine_collab::record_local_update(
                    store,
                    &mut scratch_cache,
                    &ka3,
                    &ua2,
                    LocalAppend {
                        marker: Some(MarkerCreation {
                            path: Some("a.md"),
                            content_kind: ContentKind::Plaintext,
                            regime: Regime::LocalOnly,
                        }),
                        ..Default::default()
                    },
                    &NoFaults,
                    9,
                    |_tx, _outcome, _sha| Ok(()),
                )?;
                dohc_engine_collab::maybe_compact(store, &ka3, 0, &NoFaults, 10)?;
                assert!(
                    !cache.contains_for_test(&ka3),
                    "versioned_binary_write must actually evict A's cache entry"
                );
                assert!(
                    cache.contains_for_test(&kb3),
                    "versioned_binary_write on A must keep unrelated B resident"
                );
                assert!(
                    !store.read_with(|conn| {
                        Ok::<_, CollabError>(cache.doc_for_consumer(conn, &ka3)?.is_some())
                    })?,
                    "evicted A must miss even after rebuilding identical (1, 1) coordinates"
                );
                dohc_engine_collab::record_local_update(
                    store,
                    cache,
                    &ka3,
                    &ua3,
                    LocalAppend::default(),
                    &NoFaults,
                    11,
                    |_tx, _outcome, _sha| Ok(()),
                )?;
                Ok(())
            })
            .await
            .unwrap();

        supervisor.close(&db).unwrap();
    }

    #[tokio::test]
    async fn selective_capture_ingest_evicts_held_source_version_key() {
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let supervisor = crate::WorkspaceSupervisor::new();
        let actor = supervisor.open(&db, 1).unwrap().actor;
        let token = CancellationToken::new();

        // Seed held.md and other.md in main, warm both in WriterDocCache, then
        // create version v2 and pin held.md back to source_version_id = main via
        // capture_file_holds.
        let held = actor
            .versioned_text_write(
                write_text_input("ws-hold", "main", "obj-held", "held.md", "v0\n", "m-h0", 2),
                Arc::new(NoFaults),
                token.clone(),
            )
            .await
            .unwrap();
        let other = actor
            .versioned_text_write(
                write_text_input(
                    "ws-hold",
                    "main",
                    "obj-other",
                    "other.md",
                    "o0\n",
                    "m-o0",
                    3,
                ),
                Arc::new(NoFaults),
                token.clone(),
            )
            .await
            .unwrap();
        let held_key = DocKey::new("ws-hold", "main", &held.snapshot.object_id).unwrap();
        let other_key = DocKey::new("ws-hold", "main", &other.snapshot.object_id).unwrap();
        let (hk, ok) = (held_key.clone(), other_key.clone());
        let (uh, uo) = (plaintext_update("held-doc"), plaintext_update("other-doc"));
        let held_obj = held.snapshot.object_id.clone();
        actor
            .run(move |store, cache| {
                store.write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT INTO versions (workspace_id, version_id, kind, name, created_at_ms) \
                         VALUES ('ws-hold', 'v2', 'named', 'v2', 4)",
                        [],
                    )
                    .map_err(StorageError::persist_public)?;
                    capture_file_holds::record_in(
                        tx,
                        &CaptureFileHold {
                            workspace_id: "ws-hold".to_owned(),
                            source_version_id: "main".to_owned(),
                            object_id: held_obj.clone(),
                            path: "held.md".to_owned(),
                            observed_sha256: hex_sha256(b"v0\n"),
                            observed_size: 3,
                            reason: capture_file_holds::NOT_REPRESENTABLE.to_owned(),
                            observed_at_ms: 4,
                            attempt_count: 1,
                            retry_requested: false,
                        },
                    )?;
                    Ok::<_, StorageError>(())
                })?;
                for (key, path, bytes) in [(&hk, "held.md", &uh), (&ok, "other.md", &uo)] {
                    dohc_engine_collab::record_local_update(
                        store,
                        cache,
                        key,
                        bytes,
                        LocalAppend {
                            marker: Some(MarkerCreation {
                                path: Some(path),
                                content_kind: ContentKind::Plaintext,
                                regime: Regime::LocalOnly,
                            }),
                            ..Default::default()
                        },
                        &NoFaults,
                        5,
                        |_tx, _outcome, _sha| Ok(()),
                    )?;
                }
                Ok(())
            })
            .await
            .unwrap();

        // Capture ingest passes version_id = "v2", but capture_file_holds pins
        // the mutation to source_version_id = "main". Effective-key eviction
        // must evict held_key ("main") while keeping other_key ("main") warm!
        let captured = actor
            .capture_ingest(
                CaptureIngest {
                    workspace_id: "ws-hold".to_owned(),
                    version_id: "v2".to_owned(),
                    path: "held.md".to_owned(),
                    text: "updated-on-disk\n".to_owned(),
                    metadata_origin: "capture".to_owned(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 6,
                    request_id: None,
                    claim_foreign_head: true,
                },
                LeaseRegistry::new(),
                Arc::new(NoFaults),
                token,
            )
            .await
            .unwrap();
        assert_eq!(captured.snapshot.version_id, "main");

        let (hk2, ok2) = (held_key.clone(), other_key.clone());
        let (held_resident, other_resident, other_cached) = actor
            .run(move |store, cache| {
                let held_resident = cache.contains_for_test(&hk2);
                let other_resident = cache.contains_for_test(&ok2);
                let other_hit = store.read_with(|conn| {
                    Ok::<_, CollabError>(cache.doc_for_consumer(conn, &ok2)?.is_some())
                })?;
                Ok((held_resident, other_resident, other_hit))
            })
            .await
            .unwrap();
        assert!(
            !held_resident,
            "held capture pinned to source_version_id=main must evict main's DocKey from cache"
        );
        assert!(
            other_resident && other_cached,
            "held capture must preserve unrelated cached DocKey"
        );

        supervisor.close(&db).unwrap();
    }
}
