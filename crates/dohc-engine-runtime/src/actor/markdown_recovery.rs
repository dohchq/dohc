use super::*;
use dohc_engine_collab::markdown_write_obligations::{self as obligations, Kind, Obligation};
use dohc_engine_collab::{CollabError, DocKey, LeaseRegistry};
use dohc_engine_domain::{DomainError, VersionedTextStore};
use dohc_engine_storage::{NoFaults, TxnOutcome, hex_sha256};
use rusqlite::{OptionalExtension, params};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub(super) struct MarkdownRecoverySignal {
    pub(super) wake: Arc<tokio::sync::Notify>,
    epoch: AtomicU64,
}
impl MarkdownRecoverySignal {
    pub(super) fn request(&self) {
        self.epoch.fetch_add(1, Ordering::AcqRel);
        self.wake.notify_one();
    }
}

#[derive(Clone)]
pub struct MarkdownRecoveryCandidate {
    pub obligation: Obligation,
    pub fingerprint: String,
    pub resolved: bool,
}

// A failed root check can leave only the journaled edits. A failed file replace
// can instead leave an advanced settlement marker with its write still pending.
// A clean local close clears last_settled_sha but retains settle_seq. Trust
// a seed from that moment or a later capture. A seed predating a withdrawn
// settlement is stale. Replay checks the current head and file again.
// Never publish a different version, a relay owner's draft or a fenced restore.
const UNWRITTEN_NOTES: &str = "
    SELECT d.version_id,d.object_id,d.path,COALESCE(d.lineage_claim_id,''),
           d.last_local_update_seq,d.head_update_seq,
           COALESCE(d.last_settled_sha,CASE WHEN d.settle_seq=0 OR EXISTS (
               SELECT 1 FROM moments m WHERE m.workspace_id=d.workspace_id
                 AND m.version_id=d.version_id AND m.object_id=d.object_id
                 AND m.moment_order>=d.settle_seq AND m.after_blob_sha256=d.seed_source_sha256
           ) THEN d.seed_source_sha256 END)
    FROM ydoc_docs d
    WHERE d.workspace_id=?1 AND d.path IS NOT NULL AND d.content_kind IN ('plaintext','richdoc','scene')
      AND d.version_id=COALESCE(
          (SELECT version_id FROM active_versions WHERE workspace_id=?1),
          (SELECT main_version_id FROM versioned_workspaces WHERE workspace_id=?1))
      AND d.last_local_update_seq>0
      AND (d.last_local_update_seq>COALESCE(d.settled_update_seq,0)
        OR (d.last_local_update_seq>d.settle_prior_update_seq AND EXISTS (
            SELECT 1 FROM moments m JOIN materialization_jobs j ON j.job_id='ydoc-mat_'||m.moment_id
            WHERE m.workspace_id=d.workspace_id AND m.version_id=d.version_id
            AND m.object_id=d.object_id AND m.moment_order=d.settle_seq AND j.status='pending')))
      AND NOT EXISTS (SELECT 1 FROM live_restore_fences f WHERE f.workspace_id=d.workspace_id
          AND f.main_version_id=d.version_id AND f.object_id=d.object_id)";

fn unwritten_local_seq(
    store: &EngineStore,
    owed: &Obligation,
) -> Result<Option<i64>, RuntimeError> {
    store.read_with(|conn| {
        if dohc_engine_collab::owner_outbox::owner_holds_live_in(conn, &owed.key)? {
            return Ok(None);
        }
        Ok(conn
            .prepare_cached(&format!(
                "{UNWRITTEN_NOTES} AND d.version_id=?2 AND d.object_id=?3
            AND d.path=?4 AND COALESCE(d.lineage_claim_id,'')=?5"
            ))
            .and_then(|mut query| {
                query
                    .query_row(
                        params![
                            owed.key.workspace_id,
                            owed.key.version_id,
                            owed.key.object_id,
                            owed.path,
                            owed.lineage_claim_id
                        ],
                        |row| row.get("last_local_update_seq"),
                    )
                    .optional()
            })
            .map_err(StorageError::corrupt_public)?)
    })
}

/// A held save, as a person reviews it: the file on disk beside the bytes
/// saving the waiting change would write. When the engine can't reproduce
/// the save's choice of text, it says so instead of showing another text.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(untagged)]
pub enum HeldMarkdownChange {
    Ready {
        path: String,
        /// The file's text on disk; None when there is no file.
        file: Option<String>,
        held: String,
    },
    Unavailable {
        path: String,
        unavailable: HeldChangeUnavailable,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum HeldChangeUnavailable {
    /// An update waits for one it depends on, so the save would refuse.
    WaitingForSync,
    /// The file on disk is not text dohc can read safely.
    FileUnreadable,
    /// The save's text is not one the review can reproduce: an adopted
    /// owner's save writes only what the relay accepted, which only the live
    /// host knows, and other kinds write text other than this projection.
    Unsupported,
}

impl ActorHandle {
    pub async fn queue_unsettled_notes(
        &self,
        workspace: String,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        self.run(move |store, _| {
            let notes = store.read_with(|conn| {
                let mut query = conn.prepare(&format!("{UNWRITTEN_NOTES}
                    AND NOT EXISTS (SELECT 1 FROM markdown_write_obligations o
                        WHERE o.workspace_id=d.workspace_id AND o.version_id=d.version_id
                        AND o.object_id=d.object_id AND o.lineage_claim_id=COALESCE(d.lineage_claim_id,'')
                        AND o.completed=0)")).map_err(StorageError::corrupt_public)?;
                query.query_map([&workspace], |row| {
                    let key = DocKey { workspace_id: workspace.clone(), version_id: row.get(0)?, object_id: row.get(1)? };
                    let local: i64 = row.get(4)?;
                    let head: i64 = row.get(5)?;
                    let base: Option<String> = row.get(6)?;
                    // A new note may still have just an empty file. Never give
                    // background recovery permission to recreate a missing one.
                    let expected = Some(base.unwrap_or_else(|| hex_sha256(b"")));
                    Ok(Obligation {
                        order: 0, key, path: row.get(2)?, lineage_claim_id: row.get(3)?,
                        kind: Kind::Session, operation_id: format!("reopen-save:{local}:{head}"),
                        retry_inputs: obligations::SettleRetry {
                            expected_head_sha256: expected.clone(), restore_generation: None,
                            use_reader: true, head_update_seq: Some(head),
                        }.to_value(),
                        held_checkpoint_sha256: None, held_head_sha256: expected,
                        source_sha256: None, settled_head_sha256: None,
                    })
                }).and_then(|rows| rows.collect::<Result<Vec<_>, _>>()).map_err(StorageError::corrupt_public)
            })?;
            let failed = store.read_with(|conn| obligations::pending_in(conn, &workspace))?
                .into_iter().filter(|row| row.is_reopen_save() && row.retry_inputs.get("failedSave").is_some())
                .collect::<Vec<_>>();
            if notes.is_empty() && failed.is_empty() { return Ok(()); }
            super::store_root::check_root()?;
            match store.write_with(&NoFaults, |tx| {
                // Give this open a chance to finish before announcing an old failure.
                for mut note in failed {
                    if let Some(inputs) = note.retry_inputs.as_object_mut() {
                        inputs.remove("failedSave");
                    }
                    obligations::record_in(tx, &note, now_ms)?;
                }
                for note in &notes {
                    if !dohc_engine_collab::owner_outbox::owner_holds_live_in(tx, &note.key)? {
                        obligations::record_in(tx, note, now_ms)?;
                    }
                }
                Ok::<_, CollabError>(())
            })? {
                TxnOutcome::Committed(()) => Ok(()),
                TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
            }
        }).await
    }

    /// Keep the notice tied to this edit. A materialization error can come
    /// after the settle transaction has already completed the original row.
    pub async fn report_unwritten_note(
        &self,
        mut owed: Obligation,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        self.run(move |store, _| {
            let Some(local) = unwritten_local_seq(store, &owed)? else {
                return Ok(());
            };
            // A later edit can fail under the same outstanding operation.
            // Dismissing the first failure must not hide the second.
            let checkpoint = hex_sha256(format!("{}:{local}", owed.operation_id).as_bytes());
            super::store_root::check_root()?;
            match store.write_with(&NoFaults, |tx| {
                if let Some(current) = obligations::pending_in(tx, &owed.key.workspace_id)?
                    .into_iter()
                    .find(|row| row.order == owed.order)
                {
                    if current.held_checkpoint_sha256.is_some()
                        || current.notice_checkpoint() == Some(checkpoint.as_str())
                    {
                        return Ok(());
                    }
                    owed = current;
                }
                owed.retry_inputs["failedSave"] = checkpoint.into();
                obligations::record_in(tx, &owed, now_ms)
            })? {
                TxnOutcome::Committed(()) => Ok(()),
                TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
            }
        })
        .await
    }

    pub fn markdown_recovery_wake(&self) -> Arc<tokio::sync::Notify> {
        self.markdown_recovery.wake.clone()
    }

    pub fn request_markdown_recovery(&self) {
        self.markdown_recovery.request();
    }

    pub fn markdown_recovery_epoch(&self) -> u64 {
        self.markdown_recovery.epoch.load(Ordering::Acquire)
    }

    pub async fn complete_markdown_obligation(
        &self,
        owed: Obligation,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        self.run(move |store, _| {
            match store.write_with(&NoFaults, |tx| obligations::complete_in(tx, &owed, now_ms))? {
                TxnOutcome::Committed(()) => Ok(()),
                TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
            }
        })
        .await
    }

    pub async fn retire_markdown_collection_obligation(
        &self,
        owed: Obligation,
        now_ms: i64,
    ) -> Result<(), RuntimeError> {
        self.run(move |store, _| {
            match store.write_with(&NoFaults, |tx| -> Result<(), RuntimeError> {
                let unsettled: Option<bool> = tx.query_row(
                    "SELECT settled_update_seq IS NOT head_update_seq FROM ydoc_docs \
                     WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4",
                    params![owed.key.workspace_id, owed.key.version_id, owed.key.object_id, owed.lineage_claim_id],
                    |row| row.get(0)).optional().map_err(dohc_engine_storage::StorageError::corrupt_public)?;
                if unsettled == Some(true) {
                    let settle = Obligation {
                        kind: Kind::Session, operation_id: format!("settle:{}", owed.operation_id),
                        ..owed.clone()
                    };
                    obligations::record_in(tx, &settle, now_ms)?;
                    tx.execute(
                        "INSERT INTO markdown_write_obligation_notice_dismissals \
                         (obligation_order,checkpoint_sha256,head_sha256) \
                         SELECT replacement.obligation_order,d.checkpoint_sha256,d.head_sha256 \
                         FROM markdown_write_obligations replacement \
                         JOIN markdown_write_obligation_notice_dismissals d ON d.obligation_order=?1 \
                         WHERE replacement.workspace_id=?2 AND replacement.version_id=?3 \
                         AND replacement.object_id=?4 AND replacement.lineage_claim_id=?5 \
                         AND replacement.operation_id=?6 AND replacement.kind='session' \
                         ON CONFLICT(obligation_order) DO UPDATE SET \
                         checkpoint_sha256=excluded.checkpoint_sha256,head_sha256=excluded.head_sha256",
                        params![owed.order, settle.key.workspace_id, settle.key.version_id,
                            settle.key.object_id, settle.lineage_claim_id, settle.operation_id],
                    ).map_err(dohc_engine_storage::StorageError::persist_public)?;
                }
                if owed.kind == Kind::RelationCleanup {
                    super::collections::synchronize_collection_index_from_head_in_tx(tx, &owed.key, &owed.path)?;
                }
                obligations::complete_in(tx, &owed, now_ms)?;
                Ok(())
            })? {
                TxnOutcome::Committed(()) => Ok(()),
                TxnOutcome::Crashed { .. } => Err(RuntimeError::OperationCrashed),
            }
        }).await
    }

    /// The held save at `path` in the active version, beside the file on
    /// disk; None when nothing there is held. The review selects and projects
    /// the document through the save's own helpers, and refuses each case
    /// whose text it can't reproduce rather than show another text.
    pub async fn held_markdown_change(
        &self,
        workspace: String,
        path: String,
        root: PathBuf,
    ) -> Result<Option<HeldMarkdownChange>, RuntimeError> {
        self.run_with_reader_retry(move |store, cache| {
            let version = match VersionedTextStore::new(store).get_active_version(&workspace) {
                Ok(version) => version.version_id,
                // A workspace with no version yet holds nothing.
                Err(DomainError::WorkspaceNotFound) => return Ok(None),
                Err(error) => return Err(error.into()),
            };
            // Recovery retires a row whose lineage was replaced without
            // writing it, so the held save is the first of the current lineage.
            let mut current = None;
            for owed in store
                .read_with(|conn| obligations::held_at_in(conn, &workspace, &version, &path))?
            {
                let Some(marker) = dohc_engine_collab::read_marker(store, &owed.key)? else {
                    continue;
                };
                if marker.lineage_claim_id.as_deref().unwrap_or("") == owed.lineage_claim_id {
                    current = Some((owed, marker));
                    break;
                }
            }
            let Some((owed, marker)) = current else {
                return Ok(None);
            };
            let unavailable = |unavailable| {
                Ok(Some(HeldMarkdownChange::Unavailable {
                    path: path.clone(),
                    unavailable,
                }))
            };
            // Only a session or link-baseline save of a note no relay hosts
            // projects the document as the review can.
            if !matches!(owed.kind, Kind::Session | Kind::LinkBaseline)
                || store.read_with(|conn| {
                    dohc_engine_collab::owner_outbox::has_adopted_owner_in(conn, &owed.key)
                })?
            {
                return unavailable(HeldChangeUnavailable::Unsupported);
            }
            let cold;
            let doc = match store.read_with(|conn| cache.doc_for_consumer(conn, &owed.key))? {
                Some(doc) => doc,
                None => {
                    cold = match dohc_engine_collab::load_persisted(store, &owed.key)? {
                        Some(persisted) => persisted.doc,
                        None => return Ok(None),
                    };
                    &cold
                }
            };
            let doc = match super::ydoc::settle_source(doc, None) {
                Ok(doc) => doc,
                Err(RuntimeError::Collab(CollabError::MissingDependencies)) => {
                    return unavailable(HeldChangeUnavailable::WaitingForSync);
                }
                Err(error) => return Err(error),
            };
            let use_reader = owed.settle_retry()?.use_reader;
            let projection = super::ydoc::settle_projection(
                store,
                &owed.key,
                doc,
                marker.content_kind,
                cache.reader_resolver.as_deref(),
                use_reader,
            )?;
            // The disk, not History: capture defers an outside edit while a
            // live session holds the note, so History can lag the file.
            let file = match dohc_engine_files::materialize::read_publication_target(&root, &path) {
                Ok(dohc_engine_files::materialize::PublicationTarget::Absent) => None,
                Ok(dohc_engine_files::materialize::PublicationTarget::Bytes(bytes)) => {
                    match String::from_utf8(bytes) {
                        Ok(text) => Some(text),
                        Err(_) => return unavailable(HeldChangeUnavailable::FileUnreadable),
                    }
                }
                Ok(dohc_engine_files::materialize::PublicationTarget::Untracked) | Err(_) => {
                    return unavailable(HeldChangeUnavailable::FileUnreadable);
                }
            };
            Ok(Some(HeldMarkdownChange::Ready {
                path: path.clone(),
                file,
                held: projection.content,
            }))
        })
        .await
    }

    pub async fn markdown_recovery_candidates(
        &self,
        workspace: String,
    ) -> Result<Vec<MarkdownRecoveryCandidate>, RuntimeError> {
        self.run(move |store, cache| {
            let pending = store.read_with(|conn| obligations::pending_in(conn, &workspace))?;
            let mut candidates = Vec::new();
            for index in 0..pending.len() {
                let mut obligation = pending[index].clone();
                let marker = dohc_engine_collab::read_marker(store, &obligation.key)?;
                obligation.path = current_target(&pending, &obligation, marker.as_ref());
                let key = &obligation.key;
                let head = store.read_with(|conn| {
                    conn.prepare_cached(
                        "SELECT object_id,blob_sha256,binary_sha256 FROM snapshots \
                         WHERE workspace_id=?1 AND version_id=?2 AND path=?3",
                    )
                    .and_then(|mut stmt| {
                        stmt.query_row(params![workspace, key.version_id, obligation.path], |row| {
                            Ok((
                                row.get::<_, String>(0)?,
                                row.get::<_, Option<String>>(1)?,
                                row.get::<_, Option<String>>(2)?,
                            ))
                        })
                        .optional()
                    })
                    .map_err(dohc_engine_storage::StorageError::corrupt_public)
                })?;
                let resolved = obligation.is_reopen_save() && unwritten_local_seq(store, &obligation)?.is_none();
                let restore = if resolved { None } else {
                    store.read_with(|conn| dohc_engine_collab::live_update_application::restore_generation(conn, key))?
                };
                let resolver = cache.reader_resolver.as_ref().map(|resolver| Arc::as_ptr(resolver) as usize);
                let materialized = if obligation.kind == Kind::WitnessRefresh {
                    obligation.settled_head_sha256.as_deref().map(|sha|
                        store.read_with(|conn| super::ydoc::refresh_head_materialized_in(conn, key, &obligation.path, sha)))
                        .transpose()?
                } else { None };
                // Publishing the warning is not a reason to try the same save again.
                let inputs = if obligation.is_reopen_save() {
                    obligation.settle_retry()?.to_value()
                } else {
                    obligation.retry_inputs.clone()
                };
                let fingerprint = hex_sha256(serde_json::json!({
                    "head": head, "path": obligation.path,
                    "marker": marker.map(|marker| (marker.lineage_claim_id, marker.path, marker.head_update_seq)),
                    "restore": restore, "resolver": resolver, "inputs": inputs,
                    "refreshHead": obligation.settled_head_sha256,
                    "materialized": materialized, "resolved": resolved,
                }).to_string().as_bytes());
                candidates.push(MarkdownRecoveryCandidate { obligation, fingerprint, resolved });
            }
            Ok(candidates)
        }).await
    }

    /// A write sync set aside answers that its check is pending instead of
    /// waiting for it, so the caller can wait with no gate held.
    #[allow(clippy::too_many_arguments)]
    pub async fn recover_markdown_write(
        &self,
        owed: Obligation,
        root: PathBuf,
        root_guard: Arc<dyn WorkspaceRootGuard>,
        leases: LeaseRegistry,
        recorder: Arc<dyn SelfWriteRecorder>,
        now_ms: i64,
        token: CancellationToken,
    ) -> Result<bool, RuntimeError> {
        let set_aside = owed.kind == Kind::SyncProjection;
        let recover = move |store: &mut EngineStore, cache: &mut WriterDocCache| {
            if token.is_cancelled() {
                return Err(RuntimeError::Cancelled);
            }
            let pending =
                store.read_with(|conn| obligations::pending_in(conn, &owed.key.workspace_id))?;
            if !pending.iter().any(|current| current.order == owed.order) {
                return Ok(true);
            }
            let marker = dohc_engine_collab::read_marker(store, &owed.key)?;
            let owed = Obligation {
                path: current_target(&pending, &owed, marker.as_ref()),
                ..owed.clone()
            };
            let key = &owed.key;
            if marker
                .as_ref()
                .and_then(|marker| marker.lineage_claim_id.as_deref())
                .unwrap_or("")
                != owed.lineage_claim_id
            {
                match store.write_with(&NoFaults, |tx| -> Result<(), RuntimeError> {
                    obligations::complete_in(tx, &owed, now_ms)?;
                    // The history this change was held in is gone, and its notice with it.
                    dohc_engine_sync::clear_markdown_hold_refusals_in_tx(
                        tx,
                        key,
                        &owed.lineage_claim_id,
                    )?;
                    Ok(())
                })? {
                    TxnOutcome::Committed(()) => return Ok(true),
                    TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
                }
            }
            let marker = marker.ok_or(CollabError::NoMarker)?;
            if owed.is_reopen_save() && unwritten_local_seq(store, &owed)?.is_none() {
                return Ok(false);
            }
            // A note that arrived whole has no path until its first write.
            let unwritten = owed.kind == Kind::SyncProjection && marker.path.is_none();
            if !unwritten && marker.path.as_deref() != Some(owed.path.as_str()) {
                return Err(DomainError::ConflictStaleTarget.into());
            }
            if owed.kind == Kind::WitnessRefresh {
                super::ydoc::refresh_markdown_witnesses_on_store(store, cache, key, now_ms)?;
                return Ok(!store
                    .read_with(|conn| obligations::pending_in(conn, &key.workspace_id))?
                    .iter()
                    .any(|row| row.order == owed.order));
            }
            if owed.kind == Kind::AuditedSettle {
                let retry: obligations::AuditedRetry =
                    serde_json::from_value(owed.retry_inputs.clone())
                        .map_err(dohc_engine_storage::StorageError::corrupt_public)?;
                if store.read_with(|conn| retry.covered_in(conn))? {
                    match store
                        .write_with(&NoFaults, |tx| obligations::complete_in(tx, &owed, now_ms))?
                    {
                        TxnOutcome::Committed(()) => return Ok(true),
                        TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
                    }
                }
                return Ok(false);
            }
            if matches!(owed.kind, Kind::CollectionAdoption | Kind::RelationCleanup) {
                return Ok(false);
            }
            let _lease = match leases.acquire_internal(key) {
                Ok(lease) => lease,
                Err(CollabError::LeaseHeld) => return Ok(false),
                Err(error) => return Err(error.into()),
            };
            if owed.kind == Kind::SyncProjection {
                let resolver = cache.reader_resolver.clone();
                match store.write_with(&NoFaults, |tx| {
                    dohc_engine_sync::retry_markdown_projection_in_tx(
                        tx,
                        &owed,
                        resolver.as_deref(),
                        None,
                        now_ms,
                    )
                })? {
                    TxnOutcome::Committed(_) => {}
                    TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
                }
            } else {
                let current = VersionedTextStore::new(store).read_text(
                    &key.workspace_id,
                    &key.version_id,
                    &owed.path,
                )?;
                let head = current.as_ref().map(|head| head.blob_sha256.clone());
                if current
                    .as_ref()
                    .is_some_and(|head| head.object_id != key.object_id)
                    || (head != owed.held_head_sha256
                        && head != dohc_engine_collab::read_last_settled_sha(store, key)?)
                {
                    return Err(DomainError::ConflictStaleTarget.into());
                }
                let retry = owed.settle_retry()?;
                let request = super::ydoc::SettleRequest {
                    key,
                    path: &owed.path,
                    content_kind: marker.content_kind,
                    lineage_claim_id: marker.lineage_claim_id.as_deref(),
                    expected_head_sha: head.or_else(|| {
                        owed.is_reopen_save().then(|| {
                            retry
                                .expected_head_sha256
                                .clone()
                                .unwrap_or_else(|| hex_sha256(b""))
                        })
                    }),
                    restore_generation: retry.restore_generation,
                    drain_deferred: false,
                    use_reader: retry.use_reader,
                    consent: None,
                    purpose: match owed.kind {
                        Kind::Session => super::ydoc::SettlePurpose::Session(&owed.operation_id),
                        Kind::OwnerStop => super::ydoc::SettlePurpose::OwnerStop,
                        Kind::LinkBaseline => super::ydoc::SettlePurpose::LinkBaseline,
                        Kind::WitnessRefresh
                        | Kind::AuditedSettle
                        | Kind::CollectionAdoption
                        | Kind::RelationCleanup
                        | Kind::SyncProjection => unreachable!("returned above"),
                    },
                };
                let settled = super::ydoc::ydoc_settle_on_store(
                    store,
                    cache,
                    &root,
                    &request,
                    recorder.as_ref(),
                    now_ms,
                    &NoFaults,
                    &token,
                    Some(root_guard.as_ref()),
                )?
                .into_settlement_for_internal_caller()?;
                if owed.is_reopen_save() && !settled.materialized {
                    return Err(RuntimeError::CaptureFileHeld {
                        path: owed.path.clone(),
                    });
                }
                match store
                    .write_with(&NoFaults, |tx| obligations::complete_in(tx, &owed, now_ms))?
                {
                    TxnOutcome::Committed(()) => {}
                    TxnOutcome::Crashed { .. } => return Err(RuntimeError::OperationCrashed),
                }
            }
            Ok(true)
        };
        if set_aside {
            self.run(recover).await
        } else {
            self.run_with_reader_retry(recover).await
        }
    }
}

/// The file an obligation is written to now. A write sync set aside follows
/// its note when the note is renamed. A note that has no file yet goes where
/// its newest waiting write puts it.
fn current_target(
    pending: &[Obligation],
    owed: &Obligation,
    marker: Option<&dohc_engine_collab::Marker>,
) -> String {
    if owed.kind != Kind::SyncProjection {
        return owed.path.clone();
    }
    marker
        .and_then(|marker| marker.path.clone())
        .or_else(|| {
            pending
                .iter()
                .rev()
                .find(|row| {
                    row.kind == Kind::SyncProjection
                        && row.key == owed.key
                        && row.lineage_claim_id == owed.lineage_claim_id
                })
                .map(|row| row.path.clone())
        })
        .unwrap_or_else(|| owed.path.clone())
}
