//! Non-host owner drafts backed by an authenticated accepted checkpoint.
use super::*;
use crate::{CollabError, DocKey, Ydoc};

const SAFE: i64 = 9_007_199_254_740_991;
const SCOPE: &str =
    "workspace_id=?1 AND main_version_id=?2 AND object_id=?3 AND lineage_claim_id=?4";

#[derive(Debug, Clone)]
pub struct ObservedOwnerBinding {
    pub binding: LiveObjectBinding,
    pub relay_database_namespace: String,
    pub revision: i64,
    pub accepted_cursor: i64,
    pub native_head_sequence: i64,
    pub checkpoint_digest: String,
    pub limits: OwnerOutboxLimits,
}

pub struct OwnerDraft {
    pub observed: ObservedOwnerBinding,
    pub doc: Ydoc,
    /// The doc also holds committed rows the relay has not applied, which
    /// nothing durable may read.
    pub layered: bool,
}

/// Edits the note's room took and has not saved yet, keyed by room position
/// and held in memory for the owner's screen. The room sends its unsaved edits
/// again after a reconnect or a restart; only the owner's own are also on disk
/// (`taken.rs`). A save names the position through which every room row is
/// saved, below its own journal cursor, so rows go only through that position.
#[derive(Default)]
pub(crate) struct OwnerLayer {
    binding: Option<(String, i64)>,
    rows: std::collections::BTreeMap<i64, (String, Vec<u8>)>,
    saved_through: i64,
}

impl OwnerLayer {
    fn holds(&self, binding: &LiveObjectBinding) -> bool {
        self.binding.as_ref().is_some_and(|(lineage, generation)| {
            *lineage == binding.lineage_claim_id && *generation == binding.restore_fence_generation
        })
    }

    pub(super) fn holds_row(&self, binding: &LiveObjectBinding, cursor: i64) -> bool {
        self.holds(binding) && self.rows.contains_key(&cursor)
    }

    pub(crate) fn drop_through(&mut self, cursor: i64) {
        self.saved_through = self.saved_through.max(cursor);
        self.rows.retain(|held, _| *held > cursor);
    }

    pub(crate) fn drop_at(&mut self, cursor: i64) {
        self.rows.remove(&cursor);
    }

    pub(super) fn unsaved(&self, binding: &LiveObjectBinding) -> Vec<Vec<u8>> {
        if !self.holds(binding) {
            return Vec::new();
        }
        self.rows.values().map(|(_, bytes)| bytes.clone()).collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerRowOutcome {
    Added,
    /// The same row again, or one at or below the last saved room position.
    Unchanged,
    /// A different row at a held cursor. Every row is dropped, and the route
    /// must reopen to send them again.
    Reconnect,
}

#[derive(PartialEq, Eq)]
struct DraftProof {
    binding_json: String,
    namespace: String,
    revision: i64,
    native_head: i64,
    accepted_cursor: i64,
    checkpoint_digest: String,
    parent: Option<(String, i64, i64, OwnerOutboxState)>,
}

pub(crate) struct CachedOwnerDraft {
    draft: OwnerDraft,
    proof: DraftProof,
    pub(crate) approx_bytes: usize,
    pub(crate) last_used: u64,
}

fn draft_proof(
    conn: &Connection,
    binding: &LiveObjectBinding,
    revision: i64,
) -> Result<DraftProof, OwnerOutboxError> {
    let observed = super::accepted::current(conn, binding)?;
    if observed.revision != revision {
        return Err(OwnerOutboxError::ParentMismatch);
    }
    let parent = find_parent_for_binding(conn, binding)?;
    if parent
        .as_ref()
        .is_some_and(|p| p.binding != *binding || p.state == OwnerOutboxState::Quarantined)
    {
        return Err(OwnerOutboxError::Frozen);
    }
    Ok(DraftProof {
        binding_json: binding_json(binding)?,
        namespace: observed.relay_database_namespace,
        revision,
        native_head: observed.native_head_sequence,
        accepted_cursor: observed.accepted_cursor,
        checkpoint_digest: observed.checkpoint_digest,
        parent: parent.map(|p| (p.outbox_id, p.next_sequence, p.pending_bytes, p.state)),
    })
}

#[derive(Clone)]
pub struct OwnerDraftAppendInput {
    pub person_edit: bool,
    pub binding: LiveObjectBinding,
    /// The binding revision the caller read, or `None` for the one current
    /// when the append commits. A Yjs update needs nothing a later accepted
    /// frame takes away, so an editor names none: its session's copy can
    /// trail a frame. The binding itself must still match.
    pub expected_revision: Option<i64>,
    pub append_key: String,
    pub update: Vec<u8>,
    pub now_ms: i64,
    /// The agent the edit declared, kept with its delivery. Never authority.
    pub agent_declaration: Option<dohc_engine_domain::AgentDeclaration>,
    /// The run the declared agent made the edit in. It stays on this
    /// computer: the declaration a recipient sees never names it.
    pub agent_run_id: Option<String>,
    pub automation_declaration: Option<dohc_engine_domain::AutomationDeclaration>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnerDraftCursor {
    pub main_version_id: String,
    pub object_id: String,
    pub lineage_claim_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OwnerDraftWrite {
    pub outbox_id: Option<String>,
    pub binding: LiveObjectBinding,
    pub native_head_sequence: i64,
    pub append_key: String,
}

/// Read the acceptance of these exact entries. Paths and later drafts are not evidence.
pub fn write_states_in(
    conn: &Connection,
    workspace: &str,
    writes: &[OwnerDraftWrite],
) -> Result<Vec<String>, OwnerOutboxError> {
    if writes.len() > 64 {
        return Err(OwnerOutboxError::InvalidInput("invalid write status batch"));
    }
    writes.iter().map(|write| {
        let b = &write.binding;
        b.validate_canonical().map_err(OwnerOutboxError::InvalidInput)?;
        require_workspace(workspace, &b.workspace_id)?;
        validate_identifier(&write.append_key, "invalid append key")?;
        if !(0..=SAFE).contains(&write.native_head_sequence) {
            return Err(OwnerOutboxError::InvalidInput("invalid write sequence"));
        }
        let parent = write.outbox_id.as_ref().map(|id| {
            validate_identifier(id, "invalid outbox id")?;
            let Some(parent) = read_parent(conn, id)? else { return Ok(None); };
            if parent.binding.workspace_id != b.workspace_id ||
                parent.binding.main_version_id != b.main_version_id ||
                parent.binding.object_id != b.object_id ||
                parent.binding.lineage_claim_id != b.lineage_claim_id ||
                parent.binding.restore_fence_generation != b.restore_fence_generation {
                return Err(OwnerOutboxError::ParentMismatch);
            }
            Ok(Some(parent))
        }).transpose()?.flatten();
        if parent.is_none() { return Ok("absent".to_owned()); }
        if let Some(ref parent) = parent {
            let entry: Option<(bool, bool)> = conn.query_row(
                "SELECT pending=0,accepted_receipt_json IS NOT NULL FROM owner_ydoc_outbox_entries WHERE outbox_id=?1 AND append_key=?2",
                params![parent.outbox_id,write.append_key], |row| Ok((row.get(0)?,row.get(1)?)),
            ).optional().map_err(read_sql)?;
            match entry {
                Some((true, true)) => return Ok("settled".to_owned()),
                Some((true, false)) => return Ok("not-accepted".to_owned()),
                None => return Ok("absent".to_owned()),
                Some((false, _)) => {}
            }
        }
        let raw: Option<ObservedBindingRow> = conn.query_row(
            &format!("SELECT binding_json,relay_database_namespace,binding_revision,accepted_cursor,native_head_sequence,checkpoint_digest,max_pending_bytes,max_pending_age_ms FROM ydoc_owner_bindings WHERE {SCOPE}"),
            params![b.workspace_id,b.main_version_id,b.object_id,b.lineage_claim_id], read_observed_row,
        ).optional().map_err(read_sql)?;
        let observed = raw.map(decode_observed).transpose()?;
        if parent.as_ref().is_some_and(|p| p.state == OwnerOutboxState::Quarantined) ||
            observed.as_ref().is_some_and(|o| o.binding.restore_fence_generation != b.restore_fence_generation) {
            return Ok("not-accepted".to_owned());
        }
        // Without an entry receipt, a drained queue or a newer native head cannot prove this write was accepted.
        Ok("pending".to_owned())
    }).collect()
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDraftDescriptor {
    pub binding: LiveObjectBinding,
    pub relay_database_namespace: String,
    pub revision: i64,
    pub accepted_cursor: i64,
    pub native_head_sequence: i64,
    /// The native head is not yet covered by its materialized file.
    pub native_unsettled: bool,
    pub outbox_id: Option<String>,
    pub pending_bytes: i64,
    pub state: Option<String>,
}

/// Resolve the editor's object to its current observed binding. A stale binding
/// freezes the object instead of falling back to ordinary document writes.
pub fn descriptor_for_key_in(
    conn: &Connection,
    key: &DocKey,
) -> Result<Option<OwnerDraftDescriptor>, OwnerOutboxError> {
    let mut stmt = conn.prepare("SELECT binding_json FROM ydoc_owner_bindings WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3 LIMIT 2").map_err(read_sql)?;
    let bindings = stmt
        .query_map(
            params![key.workspace_id, key.version_id, key.object_id],
            |r| r.get::<_, String>(0),
        )
        .map_err(read_sql)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(read_sql)?;
    if bindings.len() > 1 {
        return Err(OwnerOutboxError::Frozen);
    }
    let Some(json) = bindings.first() else {
        return Ok(None);
    };
    let binding: LiveObjectBinding =
        serde_json::from_str(json).map_err(|_| OwnerOutboxError::Corrupt)?;
    binding
        .validate_canonical()
        .map_err(OwnerOutboxError::InvalidInput)?;
    let observed = super::accepted::current(conn, &binding)?;
    describe_draft(conn, observed).map(Some)
}

pub fn list_drafts_in(
    conn: &Connection,
    workspace_id: &str,
    after: Option<&OwnerDraftCursor>,
    limit: usize,
    pending_only: bool,
) -> Result<Vec<OwnerDraftDescriptor>, OwnerOutboxError> {
    validate_identifier(workspace_id, "invalid workspace")?;
    if !(1..=64).contains(&limit) {
        return Err(OwnerOutboxError::InvalidInput("invalid draft page size"));
    }
    if let Some(cursor) = after {
        validate_identifier(&cursor.main_version_id, "invalid draft cursor")?;
        validate_identifier(&cursor.object_id, "invalid draft cursor")?;
        validate_digest(&cursor.lineage_claim_id)?;
    }
    let (version, object, lineage) = after
        .map(|c| {
            (
                c.main_version_id.as_str(),
                c.object_id.as_str(),
                c.lineage_claim_id.as_str(),
            )
        })
        .unwrap_or(("", "", ""));
    let mut stmt = conn.prepare("SELECT binding_json,relay_database_namespace,binding_revision,accepted_cursor,native_head_sequence,checkpoint_digest,max_pending_bytes,max_pending_age_ms FROM ydoc_owner_bindings b WHERE workspace_id=?1 AND (main_version_id,object_id,lineage_claim_id)>(?2,?3,?4) AND (?6=0 OR EXISTS (SELECT 1 FROM owner_ydoc_outboxes o WHERE o.workspace_id=b.workspace_id AND o.main_version_id=b.main_version_id AND o.object_id=b.object_id AND o.lineage_claim_id=b.lineage_claim_id AND o.restore_fence_generation=json_extract(b.binding_json,'$.restoreFenceGeneration') AND o.current_path=json_extract(b.binding_json,'$.currentPath') AND json(o.selector_paths_json)=json_extract(b.binding_json,'$.selectorPaths') AND o.pending_bytes>0 AND (o.state!='quarantined' OR o.retry_delivery_id IS NOT NULL))) ORDER BY main_version_id,object_id,lineage_claim_id LIMIT ?5").map_err(read_sql)?;
    let rows = stmt
        .query_map(
            params![
                workspace_id,
                version,
                object,
                lineage,
                limit as i64,
                pending_only
            ],
            read_observed_row,
        )
        .map_err(read_sql)?;
    rows.map(|row| {
        let observed = decode_observed(row.map_err(read_sql)?)?;
        require_workspace(workspace_id, &observed.binding.workspace_id)?;
        describe_draft(conn, observed)
    })
    .collect()
}

fn describe_draft(
    conn: &Connection,
    observed: ObservedOwnerBinding,
) -> Result<OwnerDraftDescriptor, OwnerOutboxError> {
    let parent = find_parent_for_binding(conn, &observed.binding)?;
    let b = &observed.binding;
    let native_unsettled = conn.query_row(
        "SELECT NOT (d.settled_update_seq IS d.head_update_seq \
           AND s.blob_sha256 IS NOT NULL AND s.path=?4 \
           AND COALESCE(d.last_settled_sha, d.seed_source_sha256) IS s.blob_sha256 \
           AND NOT EXISTS (SELECT 1 FROM materialization_jobs j \
             WHERE j.workspace_id IN (?1, '') AND j.target_path=?4 AND j.status='pending') \
           AND COALESCE((SELECT j.status='conflict' AND j.content_sha256=s.blob_sha256 \
             FROM materialization_jobs j WHERE j.workspace_id IN (?1, '') AND j.target_path=?4 \
             ORDER BY j.created_at_ms DESC, j.rowid DESC LIMIT 1), 0)=0) \
         FROM ydoc_docs d LEFT JOIN snapshots s \
           ON s.workspace_id=d.workspace_id AND s.version_id=d.version_id AND s.object_id=d.object_id \
         WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3",
        params![b.workspace_id, b.main_version_id, b.object_id, b.current_path],
        |row| row.get(0),
    ).optional().map_err(read_sql)?.unwrap_or(true);
    Ok(OwnerDraftDescriptor {
        binding: observed.binding,
        relay_database_namespace: observed.relay_database_namespace,
        revision: observed.revision,
        accepted_cursor: observed.accepted_cursor,
        native_head_sequence: observed.native_head_sequence,
        native_unsettled,
        outbox_id: parent.as_ref().map(|p| p.outbox_id.clone()),
        pending_bytes: parent.as_ref().map_or(0, |p| p.pending_bytes),
        state: parent.map(|p| p.state.as_str().to_owned()),
    })
}

pub struct OwnerDraftSnapshot {
    pub descriptor: OwnerDraftDescriptor,
    pub initial_update: Vec<u8>,
}

pub fn open_draft_cached(
    store: &EngineStore,
    cache: &mut crate::WriterDocCache,
    binding: &LiveObjectBinding,
    revision: i64,
) -> Result<OwnerDraftSnapshot, OwnerOutboxError> {
    let key = key(binding)?;
    let cached = cache.take_owner_draft(&key);
    let layer = cache.owner_layer(&key);
    let (snapshot, cached) = store.read_with(|conn| {
        let proof = draft_proof(conn, binding, revision)?;
        let draft = match cached {
            Some(entry) if entry.proof == proof => entry.draft,
            _ => open_layered_draft_in(conn, binding, revision, layer)?,
        };
        let initial_update = bounded(&draft.doc)?;
        let approx_bytes = initial_update
            .len()
            .saturating_add(proof.binding_json.len().saturating_mul(2))
            .saturating_add(proof.namespace.len());
        let snapshot = OwnerDraftSnapshot {
            descriptor: describe_draft(conn, draft.observed.clone())?,
            initial_update,
        };
        Ok::<_, OwnerOutboxError>((
            snapshot,
            CachedOwnerDraft {
                draft,
                proof,
                approx_bytes,
                last_used: 0,
            },
        ))
    })?;
    cache.put_owner_draft(key, cached);
    Ok(snapshot)
}

/// The cache owns no durable authority. A refused or rolled-back candidate is
/// dropped; a committed candidate names the exact checkpoint and pending queue.
pub fn append_draft_cached(
    store: &mut EngineStore,
    cache: &mut crate::WriterDocCache,
    workspace_id: &str,
    input: OwnerDraftAppendInput,
    faults: &dyn dohc_engine_storage::FaultInjector,
) -> Result<OwnerOutboxAppendResult, OwnerOutboxError> {
    let key = key(&input.binding)?;
    let cached = cache.take_owner_draft(&key);
    let layer = cache.owner_layer(&key);
    let mut retained = None;
    let result = store.write_with(faults, |tx| {
        let revision = match input.expected_revision {
            Some(revision) => revision,
            None => super::accepted::current(tx, &input.binding)?.revision,
        };
        let proof = draft_proof(tx, &input.binding, revision)?;
        let draft = match cached {
            Some(entry) if entry.proof == proof => entry.draft,
            _ => open_layered_draft_in(tx, &input.binding, revision, layer)?,
        };
        let (result, encoded_len) = append_prepared_draft_in_tx(
            tx,
            workspace_id,
            &draft,
            PreparedDraftAppend {
                person_edit: input.person_edit,
                append_key: input.append_key,
                update: input.update,
                now_ms: input.now_ms,
                agent_declaration: input.agent_declaration.as_ref(),
                agent_run_id: input.agent_run_id.as_deref(),
                automation_declaration: input.automation_declaration.as_ref(),
            },
        )?;
        let proof = draft_proof(tx, &input.binding, revision)?;
        let approx_bytes = encoded_len
            .saturating_add(proof.binding_json.len().saturating_mul(2))
            .saturating_add(proof.namespace.len());
        retained = Some(CachedOwnerDraft {
            draft,
            proof,
            approx_bytes,
            last_used: 0,
        });
        Ok(result)
    });
    match result {
        Ok(TxnOutcome::Committed(result)) => {
            if let Some(draft) = retained {
                cache.put_owner_draft(key, draft);
            }
            Ok(result)
        }
        Ok(TxnOutcome::Crashed { .. }) => Err(OwnerOutboxError::Corrupt),
        Err(error) => Err(error),
    }
}

/// An edit the note's room took at room position `cursor`, for the owner's
/// screen only. A cached draft takes it at once; a rebuilt one composes it from
/// the layer. One a save already holds changes nothing: a Yjs update applies
/// once.
pub fn put_committed_row(
    store: &EngineStore,
    cache: &mut crate::WriterDocCache,
    binding: &LiveObjectBinding,
    cursor: i64,
    bytes: Vec<u8>,
) -> Result<OwnerRowOutcome, OwnerOutboxError> {
    binding
        .validate_canonical()
        .map_err(OwnerOutboxError::InvalidInput)?;
    if bytes.is_empty()
        || bytes.len() > crate::limits::MAX_YDOC_UPDATE_BYTES
        || !(1..=SAFE).contains(&cursor)
    {
        return Err(OwnerOutboxError::InvalidInput("invalid committed row"));
    }
    Ydoc::validate_update(&bytes).map_err(collab)?;
    let key = key(binding)?;
    // Only the note's current binding shows rows.
    store.read_with(|conn| super::accepted::current(conn, binding).map(|_| ()))?;
    let digest = hex_sha256(&bytes);
    let layer = cache.owner_layer_mut(&key);
    if !layer.holds(binding) {
        *layer = OwnerLayer {
            binding: Some((
                binding.lineage_claim_id.clone(),
                binding.restore_fence_generation,
            )),
            ..OwnerLayer::default()
        };
    }
    if cursor <= layer.saved_through {
        return Ok(OwnerRowOutcome::Unchanged);
    }
    match layer.rows.get(&cursor).map(|(held, _)| *held == digest) {
        Some(true) => return Ok(OwnerRowOutcome::Unchanged),
        Some(false) => {
            restart_committed_rows(cache, &key);
            return Ok(OwnerRowOutcome::Reconnect);
        }
        None => {
            layer.rows.insert(cursor, (digest, bytes.clone()));
        }
    }
    if let Some(mut cached) = cache.take_owner_draft(&key) {
        if cached.draft.observed.binding == *binding && cached.draft.doc.apply(&bytes).is_ok() {
            cached.draft.layered = true;
            cached.approx_bytes = cached.approx_bytes.saturating_add(bytes.len());
            cache.put_owner_draft(key, cached);
        }
    }
    Ok(OwnerRowOutcome::Added)
}

/// The route reopened: it sends every row above its open's cursor again.
pub fn restart_committed_rows(cache: &mut crate::WriterDocCache, key: &DocKey) {
    cache.clear_owner_layer(key);
}

pub(super) fn collab(error: CollabError) -> OwnerOutboxError {
    match error {
        CollabError::Storage(error) => OwnerOutboxError::Storage(error),
        CollabError::NewerBodyFormat => {
            OwnerOutboxError::InvalidInput("ydoc-note-uses-a-newer-body-format")
        }
        _ => OwnerOutboxError::InvalidInput("invalid owner draft state"),
    }
}
pub(super) fn key(binding: &LiveObjectBinding) -> Result<DocKey, OwnerOutboxError> {
    DocKey::new(
        &binding.workspace_id,
        &binding.main_version_id,
        &binding.object_id,
    )
    .map_err(collab)
}
pub(super) fn bounded(doc: &Ydoc) -> Result<Vec<u8>, OwnerOutboxError> {
    doc.encode_full_state_bounded(crate::limits::MAX_YDOC_UPDATE_BYTES)
        .ok_or(OwnerOutboxError::InvalidInput(
            "owner draft exceeds document limit",
        ))
}

/// Refuse ordinary publication and settlement before either writes durable state.
pub fn require_ordinary_write(conn: &Connection, key: &DocKey) -> Result<(), CollabError> {
    let observed: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM ydoc_owner_bindings WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3)",
        params![key.workspace_id, key.version_id, key.object_id], |row| row.get(0),
    ).map_err(|error| CollabError::Storage(StorageError::corrupt_public(error)))?;
    if observed {
        Err(CollabError::OwnerOutboxFrozen)
    } else {
        Ok(())
    }
}

/// The caller must verify the full checkpoint through authenticated owner transport.
/// Initial installation accepts an already-converged native state only. It does
/// not replace divergent ordinary state, manufacture an ACK, or adopt a host.
pub fn install_observed_binding_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    observed: &ObservedOwnerBinding,
    authenticated_checkpoint: &[u8],
) -> Result<(), OwnerOutboxError> {
    let b = &observed.binding;
    b.validate_canonical()
        .map_err(OwnerOutboxError::InvalidInput)?;
    require_workspace(workspace_id, &b.workspace_id)?;
    validate_identifier(
        &observed.relay_database_namespace,
        "invalid relay namespace",
    )?;
    observed.limits.validate()?;
    if observed.revision != 1
        || !(0..=SAFE).contains(&observed.accepted_cursor)
        || !(0..=SAFE).contains(&observed.native_head_sequence)
        || authenticated_checkpoint.len() > crate::limits::MAX_YDOC_UPDATE_BYTES
    {
        return Err(OwnerOutboxError::InvalidInput("invalid initial checkpoint"));
    }
    let key = key(b)?;
    let marker = crate::read_marker_in(tx, &key)
        .map_err(collab)?
        .ok_or(OwnerOutboxError::NotFound)?;
    if marker.content_kind != crate::ContentKind::Richdoc
        || marker.regime != crate::Regime::Replicated
        || marker.lineage_claim_id.as_deref() != Some(&b.lineage_claim_id)
        || marker.path.as_deref() != Some(&b.current_path)
        || marker.head_update_seq != observed.native_head_sequence
    {
        return Err(OwnerOutboxError::ParentMismatch);
    }
    // An adopted lineage stays the owner's after its activation's release,
    // while its native log may hold the deliveries the release carried.
    let adopted: bool = tx.query_row(
        &format!("SELECT EXISTS(SELECT 1 FROM {} WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3) OR EXISTS(SELECT 1 FROM live_owner_adoptions WHERE workspace_id=?1 AND main_version_id=?2 AND object_id=?3 AND lineage_claim_id=?4)", crate::live_update_application::owner_activations::CURRENT_ACTIVATIONS),
        params![b.workspace_id,b.main_version_id,b.object_id,b.lineage_claim_id], |row| row.get(0),
    ).map_err(read_sql)?;
    if adopted {
        return Err(OwnerOutboxError::ParentMismatch);
    }
    let original = bounded_blob(tx, &b.lineage_claim_id)?;
    Ydoc::validate_update(&original).map_err(collab)?;
    let checkpoint = Ydoc::wire();
    checkpoint.apply(authenticated_checkpoint).map_err(collab)?;
    if checkpoint.has_pending_dependencies() {
        return Err(OwnerOutboxError::ParentMismatch);
    }
    let bytes = bounded(&checkpoint)?;
    if hex_sha256(&bytes) != observed.checkpoint_digest
        || bounded(&crate::load_doc_in(tx, &key).map_err(collab)?)? != bytes
    {
        return Err(OwnerOutboxError::ParentMismatch);
    }
    if let Some(saved) = read_observed_in(tx, b)? {
        if binding_json(&saved.binding)? == binding_json(b)?
            && saved.relay_database_namespace == observed.relay_database_namespace
            && saved.revision == observed.revision
            && saved.accepted_cursor == observed.accepted_cursor
            && saved.native_head_sequence == observed.native_head_sequence
            && saved.checkpoint_digest == observed.checkpoint_digest
            && saved.limits.max_pending_bytes == observed.limits.max_pending_bytes
            && saved.limits.max_pending_age_ms == observed.limits.max_pending_age_ms
        {
            return Ok(());
        }
        return Err(OwnerOutboxError::ParentMismatch);
    }
    require_ordinary_write(tx, &key).map_err(collab)?;
    put_binary_blob_with_sha(tx, &bytes, &observed.checkpoint_digest)?;
    tx.execute(
        "INSERT INTO ydoc_owner_bindings VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)",
        params![
            b.workspace_id,
            b.main_version_id,
            b.object_id,
            b.lineage_claim_id,
            binding_json(b)?,
            observed.relay_database_namespace,
            observed.revision,
            observed.accepted_cursor,
            observed.native_head_sequence,
            observed.checkpoint_digest,
            observed.limits.max_pending_bytes,
            observed.limits.max_pending_age_ms
        ],
    )
    .map_err(write_sql)?;
    Ok(())
}

pub(super) fn bounded_blob(conn: &Connection, digest: &str) -> Result<Vec<u8>, OwnerOutboxError> {
    validate_digest(digest)?;
    let bytes: Vec<u8> = conn.query_row(
        "SELECT bytes FROM binary_blobs WHERE sha256=?1 AND byte_length=length(bytes) AND byte_length BETWEEN 1 AND ?2",
        params![digest, crate::limits::MAX_YDOC_UPDATE_BYTES as i64], |row| row.get(0),
    ).optional().map_err(read_sql)?.ok_or(OwnerOutboxError::Corrupt)?;
    if hex_sha256(&bytes) != digest {
        return Err(OwnerOutboxError::Corrupt);
    }
    Ok(bytes)
}
type ObservedBindingRow = (String, String, i64, i64, i64, String, i64, i64);
fn read_observed_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<ObservedBindingRow> {
    Ok((
        r.get(0)?,
        r.get(1)?,
        r.get(2)?,
        r.get(3)?,
        r.get(4)?,
        r.get(5)?,
        r.get(6)?,
        r.get(7)?,
    ))
}
fn decode_observed(r: ObservedBindingRow) -> Result<ObservedOwnerBinding, OwnerOutboxError> {
    let binding: LiveObjectBinding =
        serde_json::from_str(&r.0).map_err(|_| OwnerOutboxError::Corrupt)?;
    binding
        .validate_canonical()
        .map_err(OwnerOutboxError::InvalidInput)?;
    Ok(ObservedOwnerBinding {
        binding,
        relay_database_namespace: r.1,
        revision: r.2,
        accepted_cursor: r.3,
        native_head_sequence: r.4,
        checkpoint_digest: r.5,
        limits: OwnerOutboxLimits {
            max_pending_bytes: r.6,
            max_pending_age_ms: r.7,
        },
    })
}
pub(super) fn read_observed_in(
    conn: &Connection,
    binding: &LiveObjectBinding,
) -> Result<Option<ObservedOwnerBinding>, OwnerOutboxError> {
    let b = binding;
    let raw:Option<ObservedBindingRow>=conn.query_row(
        &format!("SELECT binding_json,relay_database_namespace,binding_revision,accepted_cursor,native_head_sequence,checkpoint_digest,max_pending_bytes,max_pending_age_ms FROM ydoc_owner_bindings WHERE {SCOPE}"),
        params![b.workspace_id,b.main_version_id,b.object_id,b.lineage_claim_id],read_observed_row,
    ).optional().map_err(read_sql)?;
    raw.map(|row| {
        let observed = decode_observed(row)?;
        if &observed.binding != binding {
            return Err(OwnerOutboxError::ParentMismatch);
        }
        Ok(observed)
    })
    .transpose()
}

/// Replay without refused bytes. An entry is retired only when it needs text
/// this outbox retired: the refused group's, or an entry retired before it.
/// An entry that waits only on a collaborator's text the relay has committed
/// but not yet applied stays pending; that text arrives as an applied frame.
pub(super) fn refuse_dependent_entries_in_tx(
    tx: &rusqlite::Transaction<'_>,
    outbox_id: &str,
    checkpoint_digest: &str,
) -> Result<Ydoc, OwnerOutboxError> {
    use yrs::updates::decoder::Decode;
    let insertions = |bytes: &[u8]| -> Result<yrs::IdSet, OwnerOutboxError> {
        Ok(yrs::Update::decode_v1(bytes)
            .map_err(|_| OwnerOutboxError::Corrupt)?
            .insertions(true))
    };
    let mut retired = yrs::IdSet::default();
    {
        let mut stmt = tx.prepare("SELECT terminal_blob_digest FROM owner_ydoc_outbox_entries WHERE outbox_id=?1 AND terminal_blob_digest IS NOT NULL").map_err(read_sql)?;
        let digests = stmt
            .query_map([outbox_id], |row| row.get::<_, String>(0))
            .map_err(read_sql)?;
        for digest in digests {
            retired.merge_with(insertions(&bounded_blob(tx, &digest.map_err(read_sql)?)?)?);
        }
    }
    // A client's clocks integrate in order, so an entry needs every earlier
    // clock of each client it writes as.
    let follows_retired = |own: &yrs::IdSet, retired: &yrs::IdSet| {
        own.iter().any(|(client, ranges)| {
            let start = ranges.iter().map(|range| range.start).min();
            retired.iter().any(|(other, gone)| {
                other == client && gone.iter().any(|range| Some(range.start) < start)
            })
        })
    };
    let entries = {
        let mut stmt = tx.prepare("SELECT sequence,update_digest,byte_length,accepted_receipt_json FROM owner_ydoc_outbox_entries WHERE outbox_id=?1 AND pending=1 ORDER BY sequence").map_err(read_sql)?;
        let entries = stmt
            .query_map([outbox_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?,
                ))
            })
            .map_err(read_sql)?;
        entries.collect::<Result<Vec<_>, _>>().map_err(read_sql)?
    };
    let mut accepted_bytes = bounded_blob(tx, checkpoint_digest)?;
    let mut accepted = Ydoc::wire();
    accepted.apply(&accepted_bytes).map_err(collab)?;
    for (sequence, digest, length, receipt) in entries {
        let update = bounded_blob(tx, &digest)?;
        if update.len() as i64 != length {
            return Err(OwnerOutboxError::Corrupt);
        }
        let candidate = Ydoc::wire();
        candidate.apply(&accepted_bytes).map_err(collab)?;
        candidate.apply(&update).map_err(collab)?;
        if candidate.has_pending_dependencies() {
            // An entry kept pending stays out of the base. A later entry that
            // builds on it waits on its clocks, which are not retired.
            let own = insertions(&update)?;
            if !follows_retired(&own, &retired) && !candidate.waits_on_any(&retired) {
                continue;
            }
            if receipt.is_some() {
                return Err(OwnerOutboxError::ReceiptMismatch);
            }
            tx.execute("UPDATE owner_ydoc_outbox_entries SET pending=0,terminal_blob_digest=update_blob_digest,update_blob_digest=NULL,terminal_reason='An earlier write was not accepted.' WHERE outbox_id=?1 AND sequence=?2 AND pending=1", params![outbox_id,sequence]).map_err(write_sql)?;
            retired.merge_with(own);
        } else {
            accepted_bytes = bounded(&candidate)?;
            accepted = candidate;
        }
    }
    Ok(accepted)
}

/// The caller holds one transaction through opening or appending a draft.
pub fn open_draft_in(
    conn: &Connection,
    binding: &LiveObjectBinding,
    expected_revision: i64,
) -> Result<OwnerDraft, OwnerOutboxError> {
    open_layered_draft_in(conn, binding, expected_revision, None)
}

/// The accepted checkpoint, then the layer's rows above it, then the owner's
/// pending entries: what the owner's screen shows.
pub(super) fn open_layered_draft_in(
    conn: &Connection,
    binding: &LiveObjectBinding,
    expected_revision: i64,
    layer: Option<&OwnerLayer>,
) -> Result<OwnerDraft, OwnerOutboxError> {
    let parts = layered_parts_in(conn, binding, expected_revision, layer)?;
    let doc = Ydoc::wire();
    doc.apply(&parts.checkpoint).map_err(collab)?;
    for row in &parts.rows {
        doc.apply(row).map_err(collab)?;
    }
    for entry in &parts.pending {
        doc.apply(entry).map_err(collab)?;
        bounded(&doc)?;
    }
    Ok(OwnerDraft {
        observed: parts.observed,
        doc,
        layered: !parts.rows.is_empty(),
    })
}

/// What a layered draft is built from, in order, read with its checks.
pub(super) struct LayeredParts {
    pub observed: ObservedOwnerBinding,
    pub checkpoint: Vec<u8>,
    pub rows: Vec<Vec<u8>>,
    pub pending: Vec<Vec<u8>>,
}

pub(super) fn layered_parts_in(
    conn: &Connection,
    binding: &LiveObjectBinding,
    expected_revision: i64,
    layer: Option<&OwnerLayer>,
) -> Result<LayeredParts, OwnerOutboxError> {
    let observed = read_observed_in(conn, binding)?.ok_or(OwnerOutboxError::NotFound)?;
    if observed.revision != expected_revision {
        return Err(OwnerOutboxError::ParentMismatch);
    }
    let marker = crate::read_marker_in(conn, &key(binding)?)
        .map_err(collab)?
        .ok_or(OwnerOutboxError::NotFound)?;
    if marker.content_kind != crate::ContentKind::Richdoc
        || marker.regime != crate::Regime::Replicated
        || marker.head_update_seq != observed.native_head_sequence
        || marker.lineage_claim_id.as_deref() != Some(&binding.lineage_claim_id)
        || marker.path.as_deref() != Some(&binding.current_path)
    {
        return Err(OwnerOutboxError::ParentMismatch);
    }
    let checkpoint = bounded_blob(conn, &observed.checkpoint_digest)?;
    let mut rows = super::taken::read_in(conn, binding)?;
    rows.extend(layer.map_or_else(Vec::new, |layer| layer.unsaved(binding)));
    let pending = pending_updates_in(
        conn,
        binding,
        observed.limits.max_pending_bytes,
        PendingReplay::Draft,
    )?;
    Ok(LayeredParts {
        observed,
        checkpoint,
        rows,
        pending,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum PendingReplay {
    Draft,
    Checkpoint,
}

/// Merge active drafts into an accepted checkpoint for Collection indexing.
/// Quarantined work stays frozen and cannot block accepted state advancing.
pub fn apply_pending_to_checkpoint_in(
    conn: &Connection,
    binding: &LiveObjectBinding,
    doc: &Ydoc,
) -> Result<(), OwnerOutboxError> {
    let observed = read_observed_in(conn, binding)?.ok_or(OwnerOutboxError::NotFound)?;
    apply_pending_in(
        conn,
        binding,
        doc,
        observed.limits.max_pending_bytes,
        PendingReplay::Checkpoint,
    )
}

pub(super) fn apply_pending_in(
    conn: &Connection,
    binding: &LiveObjectBinding,
    doc: &Ydoc,
    max_pending_bytes: i64,
    replay: PendingReplay,
) -> Result<(), OwnerOutboxError> {
    for bytes in pending_updates_in(conn, binding, max_pending_bytes, replay)? {
        doc.apply(&bytes).map_err(collab)?;
        if replay == PendingReplay::Draft {
            bounded(doc)?;
        }
    }
    // An owner entry typed into a collaborator's text the relay has not
    // applied waits for that text. A draft opened without those rows, as after
    // a restart, still opens; the entry shows when the rows or the applied
    // frame arrive.
    if replay == PendingReplay::Checkpoint && doc.has_pending_dependencies() {
        return Err(OwnerOutboxError::ParentMismatch);
    }
    // Indexing reads fields only; it does not persist the merged document.
    Ok(())
}

/// The owner's pending entries in order. A quarantined outbox keeps them out
/// of a checkpoint and refuses a draft.
fn pending_updates_in(
    conn: &Connection,
    binding: &LiveObjectBinding,
    max_pending_bytes: i64,
    replay: PendingReplay,
) -> Result<Vec<Vec<u8>>, OwnerOutboxError> {
    let mut pending = Vec::new();
    if let Some(parent) = find_parent_for_binding(conn, binding)? {
        if parent.binding != *binding {
            return Err(OwnerOutboxError::Frozen);
        }
        if parent.state == OwnerOutboxState::Quarantined {
            return match replay {
                PendingReplay::Draft => Err(OwnerOutboxError::Frozen),
                PendingReplay::Checkpoint => Ok(pending),
            };
        }
        if replay == PendingReplay::Checkpoint && parent.pending_bytes == 0 {
            return Ok(pending);
        }
        let mut stmt = conn.prepare("SELECT update_digest,byte_length FROM owner_ydoc_outbox_entries WHERE outbox_id=?1 AND pending=1 ORDER BY sequence").map_err(read_sql)?;
        let rows = stmt
            .query_map([parent.outbox_id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })
            .map_err(read_sql)?;
        let mut remaining = max_pending_bytes
            .checked_add(crate::limits::MAX_YDOC_UPDATE_BYTES as i64)
            .ok_or(OwnerOutboxError::Corrupt)?;
        for row in rows {
            let (digest, len) = row.map_err(read_sql)?;
            if len < 1 || len > remaining {
                return Err(OwnerOutboxError::Corrupt);
            }
            remaining -= len;
            let bytes = bounded_blob(conn, &digest)?;
            if bytes.len() as i64 != len {
                return Err(OwnerOutboxError::Corrupt);
            }
            pending.push(bytes);
        }
    }
    Ok(pending)
}

/// Enrollment and restore capture queue merged native state, which declares
/// no agent. An editor's draft goes through [`append_draft_cached`].
pub fn append_draft_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    binding: &LiveObjectBinding,
    expected_revision: i64,
    append_key: String,
    update: Vec<u8>,
    now_ms: i64,
) -> Result<OwnerOutboxAppendResult, OwnerOutboxError> {
    require_workspace(workspace_id, &binding.workspace_id)?;
    let draft = open_draft_in(tx, binding, expected_revision)?;
    append_prepared_draft_in_tx(
        tx,
        workspace_id,
        &draft,
        PreparedDraftAppend {
            person_edit: false,
            append_key,
            update,
            now_ms,
            agent_declaration: None,
            agent_run_id: None,
            automation_declaration: None,
        },
    )
    .map(|(result, _)| result)
}

struct PreparedDraftAppend<'a> {
    person_edit: bool,
    append_key: String,
    update: Vec<u8>,
    now_ms: i64,
    agent_declaration: Option<&'a dohc_engine_domain::AgentDeclaration>,
    agent_run_id: Option<&'a str>,
    automation_declaration: Option<&'a dohc_engine_domain::AutomationDeclaration>,
}

fn append_prepared_draft_in_tx(
    tx: &rusqlite::Transaction<'_>,
    workspace_id: &str,
    draft: &OwnerDraft,
    input: PreparedDraftAppend<'_>,
) -> Result<(OwnerOutboxAppendResult, usize), OwnerOutboxError> {
    let PreparedDraftAppend {
        person_edit,
        append_key,
        update,
        now_ms,
        agent_declaration,
        agent_run_id,
        automation_declaration,
    } = input;
    let binding = &draft.observed.binding;
    require_workspace(workspace_id, &binding.workspace_id)?;
    if update.is_empty() || update.len() > crate::limits::MAX_YDOC_UPDATE_BYTES {
        return Err(OwnerOutboxError::InvalidInput("invalid draft update size"));
    }
    let epoch = draft.doc.lineage_epoch_tag();
    // A draft may already wait on rows it does not hold (`apply_pending_in`).
    // The edit may add no wait of its own.
    let waits = draft.doc.pending_waits();
    crate::validate_replay_parity(&draft.doc, &update).map_err(collab)?;
    draft.doc.apply(&update).map_err(collab)?;
    if draft.doc.pending_waits() != waits || draft.doc.lineage_epoch_tag() != epoch {
        return Err(OwnerOutboxError::ParentMismatch);
    }
    draft.doc.check_format_two_roots().map_err(collab)?;
    draft
        .doc
        .project(crate::ContentKind::Richdoc)
        .map_err(collab)?;
    let encoded_len = bounded(&draft.doc)?.len();
    let result = append_with_retained_base(
        tx,
        workspace_id,
        OwnerOutboxAppendInput {
            binding: binding.clone(),
            base_update: bounded_blob(tx, &binding.lineage_claim_id)?,
            append_key,
            update,
            limits: draft.observed.limits.clone(),
            created_at_ms: now_ms,
        },
        None,
        Some(draft.observed.revision),
        agent_declaration,
        agent_run_id,
        automation_declaration,
        person_edit,
    )?;
    let attribution = automation_declaration
        .map(|declaration| declaration.attribution.clone())
        .or_else(|| {
            agent_declaration.map(|declaration| dohc_engine_domain::ChangeAttribution {
                agent_run_id: agent_run_id.map(str::to_owned),
                ..declaration.attribution()
            })
        });
    let actor = automation_declaration
        .map(|declaration| declaration.automation_id.as_str())
        .or_else(|| agent_declaration.map(|declaration| declaration.agent_id.as_str()));
    // The Collection index reads accepted state and the owner's entries,
    // never the rows. An entry still waiting on rows is indexed when the
    // applied frame settles it.
    let unlayered = if draft.layered {
        let doc = Ydoc::wire();
        doc.apply(&bounded_blob(tx, &draft.observed.checkpoint_digest)?)
            .map_err(collab)?;
        match apply_pending_in(
            tx,
            binding,
            &doc,
            draft.observed.limits.max_pending_bytes,
            PendingReplay::Checkpoint,
        ) {
            Ok(()) => Some(doc),
            Err(OwnerOutboxError::Storage(error)) => return Err(OwnerOutboxError::Storage(error)),
            Err(_) => None,
        }
    } else {
        None
    };
    let visible = if draft.layered {
        unlayered.as_ref()
    } else {
        Some(&draft.doc)
    };
    if let Some(visible) = visible {
        let source = super::queued_history_source(&result.update_digest);
        index_frontmatter_in_tx(
            tx,
            binding,
            visible,
            actor,
            attribution.as_ref(),
            Some((&source, 0)),
            now_ms,
        )?;
    }
    Ok((result, encoded_len))
}

#[cfg(test)]
mod tests {
    use super::*;
    use dohc_engine_domain::{VersionedTextStore, WriteText};
    use dohc_test_scratch::ScratchDir;

    #[test]
    fn terminal_refusal_retires_dependent_provider_writes_and_allows_fresh_drafts() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let provider = Ydoc::wire();
        provider.apply(&checkpoint).unwrap();
        let first_delta = provider.richdoc_append_paragraph("refused first write");
        let first = pending(&mut store, &observed, first_delta);
        let second_delta = provider.richdoc_append_paragraph("dependent second write");
        let third_delta = provider.richdoc_append_paragraph("dependent third write");
        let independent = Ydoc::wire();
        independent.apply(&checkpoint).unwrap();
        let independent_delta = independent.richdoc_append_paragraph("independent write");
        let updates = [second_delta.clone(), third_delta.clone(), independent_delta];
        let append_keys = ["second", "third", "independent"];
        let mut appended = vec![first.clone()];
        for (append_key, update) in append_keys.into_iter().zip(updates) {
            appended.push(
                committed(
                    store
                        .write_with(&NoFaults, |tx| {
                            append_draft_in_tx(
                                tx,
                                "workspace",
                                &observed.binding,
                                1,
                                append_key.into(),
                                update,
                                4,
                            )
                        })
                        .unwrap(),
                )
                .unwrap(),
            );
        }
        let without_first = Ydoc::wire();
        without_first.apply(&checkpoint).unwrap();
        without_first.apply(&second_delta).unwrap();
        assert!(without_first.has_pending_dependencies());
        let writes =
            ["owner-edit", "second", "third", "independent"].map(|append_key| OwnerDraftWrite {
                outbox_id: Some(first.outbox_id.clone()),
                binding: observed.binding.clone(),
                native_head_sequence: observed.native_head_sequence,
                append_key: append_key.into(),
            });
        let refusal = OwnerOutboxRefuseInput {
            outbox_id: first.outbox_id.clone(),
            delivery_id: first.delivery_id.clone(),
            update_digest: first.update_digest.clone(),
            reason: "The presser no longer has edit access.".into(),
        };
        for _ in 0..2 {
            store
                .write_with(&NoFaults, |tx| {
                    refuse_entry_in_tx(tx, "workspace", &refusal, 12)
                })
                .unwrap();
        }
        assert_eq!(
            store
                .read_with(|conn| write_states_in(conn, "workspace", &writes))
                .unwrap(),
            ["not-accepted", "not-accepted", "not-accepted", "pending"]
        );
        for rejected in &appended[..3] {
            store.read_with(|conn| {
                let (digest, terminal): (String, String) = conn.query_row(
                    "SELECT update_digest,terminal_blob_digest FROM owner_ydoc_outbox_entries WHERE delivery_id=?1",
                    [&rejected.delivery_id], |row| Ok((row.get(0)?, row.get(1)?)),
                ).unwrap();
                assert_eq!(digest, rejected.update_digest);
                assert_eq!(hex_sha256(&bounded_blob(conn, &terminal)?), digest);
                Ok::<_, OwnerOutboxError>(())
            }).unwrap();
        }
        let reopened = store
            .read_with(|conn| open_draft_in(conn, &observed.binding, 1))
            .unwrap();
        assert_eq!(
            bounded(&reopened.doc).unwrap(),
            bounded(&independent).unwrap()
        );
        let fresh = reopened
            .doc
            .richdoc_append_paragraph("fresh authorized write");
        store
            .write_with(&NoFaults, |tx| {
                append_draft_in_tx(
                    tx,
                    "workspace",
                    &observed.binding,
                    1,
                    "fresh".into(),
                    fresh,
                    5,
                )
            })
            .unwrap();
        assert_eq!(
            store
                .read_with(|conn| write_states_in(conn, "workspace", &writes))
                .unwrap(),
            ["not-accepted", "not-accepted", "not-accepted", "pending"]
        );
    }

    /// The entry header a paged read serves for `sequence`.
    fn entry_header(store: &EngineStore, outbox_id: &str, sequence: i64) -> serde_json::Value {
        let page = |cursor| {
            let result = read_pending_page(store, "workspace", outbox_id, cursor, 1 << 20);
            let Ok(OwnerOutboxPageResult::Page(page)) = result else {
                panic!("an unchanged snapshot reads a page");
            };
            page
        };
        let snapshot = page(None).cursor.snapshot;
        let header = page(Some(OwnerOutboxReadCursor {
            snapshot,
            part: OwnerOutboxReadPart::EntryHeader,
            sequence,
            offset: 0,
        }));
        serde_json::from_slice(&header.bytes).unwrap()
    }

    #[test]
    fn person_edits_bind_append_keys_and_survive_reopen() {
        let (dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let mut cache = crate::WriterDocCache::default();
        let owner = Ydoc::wire();
        owner.apply(&checkpoint).unwrap();
        let input = OwnerDraftAppendInput {
            person_edit: true,
            binding: observed.binding.clone(),
            expected_revision: Some(1),
            append_key: "person".into(),
            update: owner.richdoc_append_paragraph("Person typing"),
            now_ms: 3,
            agent_declaration: None,
            agent_run_id: None,
            automation_declaration: None,
        };
        let appended = append_draft_cached(
            &mut store,
            &mut cache,
            "workspace",
            input.clone(),
            &NoFaults,
        )
        .unwrap();
        assert_eq!(
            entry_header(&store, &appended.outbox_id, appended.sequence)["personEdit"],
            true
        );
        assert_eq!(
            append_draft_cached(
                &mut store,
                &mut cache,
                "workspace",
                input.clone(),
                &NoFaults
            )
            .unwrap(),
            appended
        );
        let mut changed = input;
        changed.person_edit = false;
        assert!(matches!(
            append_draft_cached(&mut store, &mut cache, "workspace", changed, &NoFaults),
            Err(OwnerOutboxError::AppendKeyMismatch)
        ));
        drop(store);
        let reopened = EngineStore::open(&dir.join("engine.db"), 4).unwrap();
        assert_eq!(
            entry_header(&reopened, &appended.outbox_id, appended.sequence)["personEdit"],
            true
        );
        assert!(
            super::super::read_pending(&reopened, "workspace", &appended.outbox_id)
                .unwrap()
                .entries[0]
                .person_edit
        );
    }

    #[test]
    fn automation_drafts_retain_the_presser_and_refuse_changed_retry_provenance() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let mut cache = crate::WriterDocCache::with_limits_for_test(16, 0);
        let owner = Ydoc::wire();
        owner.apply(&checkpoint).unwrap();
        let declaration = dohc_engine_domain::AutomationDeclaration {
            automation_id: "collection:Tasks#mark".into(),
            attribution: dohc_engine_domain::ChangeAttribution {
                actor_kind: dohc_engine_domain::ChangeActorKind::Automation,
                on_behalf_of: Some("presser".into()),
                depth: 1,
                run: Some(dohc_engine_domain::AutomationRunAttribution {
                    claim_id: "claim".into(),
                    automation_name: "Mark done".into(),
                }),
                agent_run_id: None,
            },
        };
        let input = OwnerDraftAppendInput {
            person_edit: false,
            binding: observed.binding,
            expected_revision: Some(1),
            append_key: "press/Status".into(),
            update: owner.richdoc_append_paragraph("Done"),
            now_ms: 3,
            agent_declaration: None,
            agent_run_id: None,
            automation_declaration: Some(declaration.clone()),
        };
        let appended = append_draft_cached(
            &mut store,
            &mut cache,
            "workspace",
            input.clone(),
            &NoFaults,
        )
        .unwrap();
        let replayed = append_draft_cached(
            &mut store,
            &mut cache,
            "workspace",
            input.clone(),
            &NoFaults,
        )
        .unwrap();
        assert_eq!(appended.delivery_id, replayed.delivery_id);
        assert_eq!(appended.sequence, replayed.sequence);
        let pending = super::super::read_pending(&store, "workspace", &appended.outbox_id).unwrap();
        assert_eq!(pending.entries.len(), 1);
        assert_eq!(
            pending.entries[0].automation_declaration,
            Some(declaration.clone())
        );
        assert_eq!(
            entry_header(&store, &appended.outbox_id, appended.sequence)["automationDeclaration"],
            serde_json::to_value(declaration).unwrap()
        );
        let mut changed = input;
        changed
            .automation_declaration
            .as_mut()
            .unwrap()
            .attribution
            .on_behalf_of = Some("different-person".into());
        assert!(matches!(
            append_draft_cached(&mut store, &mut cache, "workspace", changed, &NoFaults),
            Err(OwnerOutboxError::AppendKeyMismatch)
        ));
    }

    fn fixture() -> (ScratchDir, EngineStore, ObservedOwnerBinding, Vec<u8>) {
        let dir = ScratchDir::new_named("observed-owner-draft").unwrap();
        let mut store = EngineStore::open(&dir.join("engine.db"), 0).unwrap();
        VersionedTextStore::new(&mut store)
            .ensure_main_version("workspace", "main", 0, &NoFaults)
            .unwrap();
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/owner-source/owner-source-seed.json"
        ))
        .unwrap();
        let original: Vec<u8> = serde_json::from_value(fixture["bytes"].clone()).unwrap();
        VersionedTextStore::new(&mut store)
            .write_text(
                &WriteText {
                    workspace_id: "workspace".into(),
                    version_id: "main".into(),
                    object_id: "object".into(),
                    path: "owner.md".into(),
                    text: fixture["markdown"].as_str().unwrap().into(),
                    moment_id: "original".into(),
                    metadata_origin: "user".into(),
                    metadata_summary: None,
                    metadata_correlation_id: None,
                    author_json: None,
                    now_ms: 1,
                    request_id: None,
                },
                &NoFaults,
            )
            .unwrap();
        let key = DocKey::new("workspace", "main", "object").unwrap();
        crate::claim_base(
            &mut store,
            &key,
            crate::ContentKind::Richdoc,
            &original,
            &NoFaults,
            2,
        )
        .unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute("UPDATE ydoc_docs SET path='owner.md'", [])
                    .unwrap();
                Ok::<_, OwnerOutboxError>(())
            })
            .unwrap();
        let (head, checkpoint) = store
            .read_with(|conn| {
                Ok::<_, OwnerOutboxError>((
                    crate::read_marker_in(conn, &key)
                        .map_err(collab)?
                        .unwrap()
                        .head_update_seq,
                    bounded(&crate::load_doc_in(conn, &key).map_err(collab)?)?,
                ))
            })
            .unwrap();
        let observed = ObservedOwnerBinding {
            binding: LiveObjectBinding {
                workspace_id: "workspace".into(),
                main_version_id: "main".into(),
                object_id: "object".into(),
                lineage_claim_id: hex_sha256(&original),
                current_path: "owner.md".into(),
                selector_paths: vec!["owner.md".into()],
                restore_fence_generation: 0,
            },
            relay_database_namespace: "relay".into(),
            revision: 1,
            accepted_cursor: 0,
            native_head_sequence: head,
            checkpoint_digest: hex_sha256(&checkpoint),
            limits: OwnerOutboxLimits {
                max_pending_bytes: 1_000_000,
                max_pending_age_ms: 60_000,
            },
        };
        (dir, store, observed, checkpoint)
    }
    fn install(store: &mut EngineStore, observed: &ObservedOwnerBinding, checkpoint: &[u8]) {
        store
            .write_with(&NoFaults, |tx| {
                install_observed_binding_in_tx(tx, "workspace", observed, checkpoint)
            })
            .unwrap();
    }
    fn feed(
        store: &mut EngineStore,
        observed: &ObservedOwnerBinding,
        cursor: i64,
        update: Vec<u8>,
    ) -> super::super::accepted::OwnerAcceptedFrameInput {
        let current = store
            .read_with(|c| read_observed_in(c, &observed.binding))
            .unwrap()
            .unwrap();
        let input = super::super::accepted::OwnerAcceptedFrameInput {
            binding: observed.binding.clone(),
            relay_database_namespace: observed.relay_database_namespace.clone(),
            expected_revision: current.revision,
            expected_native_head_sequence: current.native_head_sequence,
            previous_accepted_cursor: current.accepted_cursor,
            journal_cursor: cursor,
            update_bytes: update,
        };
        store
            .write_with(&NoFaults, |tx| {
                super::super::accepted::apply_frame_in_tx(tx, "workspace", &input, 10)
            })
            .unwrap();
        input
    }
    fn pending(
        store: &mut EngineStore,
        observed: &ObservedOwnerBinding,
        update: Vec<u8>,
    ) -> OwnerOutboxAppendResult {
        let result = store
            .write_with(&NoFaults, |tx| {
                append_draft_in_tx(
                    tx,
                    "workspace",
                    &observed.binding,
                    1,
                    "owner-edit".into(),
                    update,
                    3,
                )
            })
            .unwrap();
        committed(result).unwrap()
    }
    /// Each typed draft's append result and update.
    type Typed = Vec<(OwnerOutboxAppendResult, Vec<u8>)>;
    /// Each text typed as its own owner draft, in order, before any is delivered.
    fn type_drafts(
        store: &mut EngineStore,
        observed: &ObservedOwnerBinding,
        owner: &Ydoc,
        revision: i64,
        texts: &[&str],
    ) -> Typed {
        texts
            .iter()
            .map(|text| {
                let delta = owner.richdoc_append_paragraph(text);
                let append = store
                    .write_with(&NoFaults, |tx| {
                        append_draft_in_tx(
                            tx,
                            "workspace",
                            &observed.binding,
                            revision,
                            format!("typed-{text}"),
                            delta.clone(),
                            3,
                        )
                    })
                    .unwrap();
                (committed(append).unwrap(), delta)
            })
            .collect()
    }
    fn receipt_for(delivery_id: &str, update_digest: &str, cursor: i64) -> OwnerDeliveryReceipt {
        OwnerDeliveryReceipt {
            delivery_id: delivery_id.into(),
            update_digest: update_digest.into(),
            journal_cursor: cursor,
            accepting_host_epoch: 1,
        }
    }
    #[test]
    fn accepted_write_failure_rolls_back_native_state_cursor_and_pending_work() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let owner = Ydoc::wire();
        owner.apply(&checkpoint).unwrap();
        let delta = owner.richdoc_append_paragraph("pending owner");
        let append = pending(&mut store, &observed, delta.clone());
        store.write_with(&NoFaults,|tx| {
            tx.execute_batch("CREATE TRIGGER refuse_owner_advance BEFORE UPDATE ON ydoc_owner_bindings BEGIN SELECT RAISE(ABORT,'test write failure'); END;").unwrap();
            Ok::<_,OwnerOutboxError>(())
        }).unwrap();
        let input = super::super::accepted::OwnerAcceptedFrameInput {
            binding: observed.binding.clone(),
            relay_database_namespace: "relay".into(),
            expected_revision: 1,
            expected_native_head_sequence: observed.native_head_sequence,
            previous_accepted_cursor: 0,
            journal_cursor: 4,
            update_bytes: delta,
        };
        assert!(store
            .write_with(&NoFaults, |tx| super::super::accepted::apply_frame_in_tx(
                tx,
                "workspace",
                &input,
                4
            ))
            .is_err());
        let state = store
            .read_with(|c| read_observed_in(c, &observed.binding))
            .unwrap()
            .unwrap();
        assert_eq!(state.accepted_cursor, 0);
        assert_eq!(state.native_head_sequence, observed.native_head_sequence);
        assert_eq!(
            super::super::read_pending(&store, "workspace", &append.outbox_id)
                .unwrap()
                .entries
                .len(),
            1
        );
        assert_eq!(
            store.table_row_count("ydoc_owner_applied_frames").unwrap(),
            0
        );
    }
    fn projected(doc: &Ydoc) -> String {
        doc.project(crate::ContentKind::Richdoc).unwrap().content
    }

    fn snapshot_text(snapshot: &OwnerDraftSnapshot) -> String {
        let doc = Ydoc::wire();
        doc.apply(&snapshot.initial_update).unwrap();
        projected(&doc)
    }

    fn revision(store: &EngineStore, observed: &ObservedOwnerBinding) -> i64 {
        store
            .read_with(|c| read_observed_in(c, &observed.binding))
            .unwrap()
            .unwrap()
            .revision
    }

    fn stored_text(store: &EngineStore) -> String {
        let key = DocKey::new("workspace", "main", "object").unwrap();
        store
            .read_with(|conn| {
                Ok::<_, OwnerOutboxError>(projected(
                    &crate::load_doc_in(conn, &key).map_err(collab)?,
                ))
            })
            .unwrap()
    }

    fn owner_edit(
        observed: &ObservedOwnerBinding,
        append_key: &str,
        update: Vec<u8>,
    ) -> OwnerDraftAppendInput {
        OwnerDraftAppendInput {
            person_edit: true,
            binding: observed.binding.clone(),
            expected_revision: Some(1),
            append_key: append_key.into(),
            update,
            now_ms: 3,
            agent_declaration: None,
            agent_run_id: None,
            automation_declaration: None,
        }
    }

    /// The fixture holds a heading and a paragraph, so a collaborator's
    /// appended paragraph is block 2.
    const COLLABORATOR_BLOCK: u32 = 2;

    /// Two edits typed one after the other: the head goes alone, the second
    /// waits behind it.
    fn typed_head_and_second(
        store: &mut EngineStore,
        observed: &ObservedOwnerBinding,
        checkpoint: &[u8],
    ) -> Typed {
        let owner = Ydoc::wire();
        owner.apply(checkpoint).unwrap();
        type_drafts(store, observed, &owner, 1, &["Taken head", "Second edit"])
    }

    fn row_cursors(cache: &crate::WriterDocCache, key: &DocKey) -> Vec<i64> {
        cache
            .owner_layer(key)
            .map(|layer| layer.rows.keys().copied().collect())
            .unwrap_or_default()
    }

    fn taken_rows(store: &EngineStore) -> i64 {
        store.table_row_count("ydoc_owner_taken_rows").unwrap()
    }

    #[test]
    fn a_taken_delivery_leaves_the_queue_and_stays_on_screen_until_a_save_holds_it() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let key = DocKey::new("workspace", "main", "object").unwrap();
        let mut cache = crate::WriterDocCache::default();
        let typed = typed_head_and_second(&mut store, &observed, &checkpoint);
        let ((head, head_delta), (second, _)) = (&typed[0], &typed[1]);
        let outbox = head.outbox_id.clone();
        let shown = |store: &EngineStore, cache: &mut crate::WriterDocCache| {
            snapshot_text(
                &open_draft_cached(store, cache, &observed.binding, revision(store, &observed))
                    .unwrap(),
            )
        };

        // Only the head can be taken.
        assert!(matches!(
            super::super::acknowledge_taken(
                &mut store,
                &mut cache,
                "workspace",
                &outbox,
                &receipt_for(&second.delivery_id, &second.update_digest, 5),
            ),
            Err(OwnerOutboxError::ReceiptMismatch)
        ));
        assert!(row_cursors(&cache, &key).is_empty());

        let receipt = receipt_for(&head.delivery_id, &head.update_digest, 5);
        let taken =
            super::super::acknowledge_taken(&mut store, &mut cache, "workspace", &outbox, &receipt)
                .unwrap();
        assert_eq!(taken.acknowledged, 1);
        let waiting = super::super::read_pending(&store, "workspace", &outbox).unwrap();
        assert_eq!(waiting.entries.len(), 1);
        assert_eq!(waiting.entries[0].delivery_id, second.delivery_id);
        assert_eq!(row_cursors(&cache, &key), vec![5]);
        let text = shown(&store, &mut cache);
        assert!(text.contains("Taken head") && text.contains("Second edit"));
        assert!(!stored_text(&store).contains("Taken head"));
        // A restarted engine has no layer and no connection, and still shows it.
        assert_eq!(taken_rows(&store), 1);
        let text = shown(&store, &mut crate::WriterDocCache::default());
        assert!(text.contains("Taken head") && text.contains("Second edit"));

        // A room save at 6 that does not hold the head keeps its row.
        let collaborator = Ydoc::wire();
        collaborator.apply(&checkpoint).unwrap();
        feed(
            &mut store,
            &observed,
            6,
            collaborator.richdoc_append_paragraph("Saved elsewhere"),
        );
        assert_eq!(taken_rows(&store), 1);

        // A room save at 7 holds rows through 5: the note has the head and
        // the row goes, from memory and from disk.
        feed(&mut store, &observed, 7, head_delta.clone());
        cache.drop_owner_rows_through(&key, 5);
        assert!(row_cursors(&cache, &key).is_empty());
        assert_eq!(taken_rows(&store), 0);
        assert!(stored_text(&store).contains("Taken head"));
        let text = shown(&store, &mut cache);
        assert!(text.contains("Taken head") && text.contains("Second edit"));

        // The same answer again changes nothing.
        super::super::acknowledge_taken(&mut store, &mut cache, "workspace", &outbox, &receipt)
            .unwrap();
        assert!(row_cursors(&cache, &key).is_empty());
        assert_eq!(
            super::super::read_pending(&store, "workspace", &outbox)
                .unwrap()
                .entries
                .len(),
            1
        );
    }

    /// A held note: the collaborator's committed row at 5, the owner's own
    /// paragraph, and the owner's words typed into the collaborator's row.
    fn held_note(
        store: &mut EngineStore,
        cache: &mut crate::WriterDocCache,
        observed: &ObservedOwnerBinding,
        checkpoint: &[u8],
    ) -> Vec<u8> {
        let collaborator = Ydoc::wire();
        collaborator.apply(checkpoint).unwrap();
        let row = collaborator.richdoc_append_paragraph("Committed by a collaborator");
        put_committed_row(store, cache, &observed.binding, 5, row.clone()).unwrap();
        let shown = open_draft_cached(store, cache, &observed.binding, 1).unwrap();
        let owner = Ydoc::wire();
        owner.apply(&shown.initial_update).unwrap();
        let inside = owner
            .richdoc_insert_text(COLLABORATOR_BLOCK, 0, "Owner says: ")
            .unwrap();
        let standalone = owner.richdoc_append_paragraph("Standalone owner paragraph");
        for (append_key, update) in [("inside", inside), ("standalone", standalone)] {
            append_draft_cached(
                store,
                cache,
                "workspace",
                owner_edit(observed, append_key, update),
                &NoFaults,
            )
            .unwrap();
        }
        row
    }

    fn pause_input(observed: &ObservedOwnerBinding) -> super::super::release::OwnerPauseInput {
        super::super::release::OwnerPauseInput {
            binding: observed.binding.clone(),
            applied_cursor: 0,
            row_cursor: 5,
            copy_path: "owner (unsaved edits).md".into(),
            kept_snapshot: None,
            room_copy: None,
            now_ms: 20,
        }
    }

    fn entry_count(store: &EngineStore) -> i64 {
        store
            .read_with(|conn| {
                conn.query_row("SELECT COUNT(*) FROM owner_ydoc_outbox_entries", [], |r| {
                    r.get(0)
                })
                .map_err(read_sql)
            })
            .unwrap()
    }

    fn copy_text(store: &EngineStore) -> Option<String> {
        let key = DocKey::new("workspace", "main", "object").unwrap();
        store
            .read_with(|conn| super::super::release::paused_copy_in(conn, &key))
            .unwrap()
            .map(|(_, bytes)| String::from_utf8(bytes).unwrap())
    }

    #[test]
    fn owner_unapplied_entries_are_in_copy_not_note() {
        use super::super::release;
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let key = DocKey::new("workspace", "main", "object").unwrap();
        let mut cache = crate::WriterDocCache::default();
        held_note(&mut store, &mut cache, &observed, &checkpoint);

        // Accepted is still at 0, so a pause at A=3 waits for the route.
        let mut early = pause_input(&observed);
        early.applied_cursor = 3;
        assert!(matches!(
            release::pause_cached(&mut store, &mut cache, &early, &NoFaults,),
            Err(OwnerOutboxError::AcceptedStateIncomplete)
        ));
        // So does one whose last row the layer does not hold.
        let mut missing_row = pause_input(&observed);
        missing_row.row_cursor = 6;
        assert!(matches!(
            release::pause_cached(&mut store, &mut cache, &missing_row, &NoFaults,),
            Err(OwnerOutboxError::AcceptedStateIncomplete)
        ));

        let stop =
            release::pause_cached(&mut store, &mut cache, &pause_input(&observed), &NoFaults)
                .unwrap();
        let paused = stop.paused.clone().unwrap();
        assert_eq!((paused.applied_cursor, paused.row_cursor), (0, 5));
        assert!(!paused.copy_written);
        assert_eq!(
            (stop.state.as_str(), stop.retirement_owed),
            ("released", false)
        );
        let copy = copy_text(&store).unwrap();
        assert!(copy.contains("Owner says: Committed by a collaborator"));
        assert!(copy.contains("Standalone owner paragraph"));
        let note = stored_text(&store);
        assert!(!note.contains("Committed by a collaborator"));
        assert!(!note.contains("Standalone owner paragraph"));
        assert_eq!(entry_count(&store), 0);
        assert!(store
            .read_with(|conn| read_observed_in(conn, &observed.binding))
            .unwrap()
            .is_none());

        // The pause, Stop and an ordinary release leave a paused row as it is.
        assert_eq!(
            release::pause_cached(&mut store, &mut cache, &pause_input(&observed), &NoFaults,)
                .unwrap()
                .paused,
            Some(paused.clone())
        );
        let stopped = committed(
            store
                .write_with(&NoFaults, |tx| release::request_in_tx(tx, &key, true, 21))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(stopped.paused, Some(paused.clone()));
        let released = committed(
            store
                .write_with(&NoFaults, |tx| {
                    release::release_in_tx(
                        tx,
                        &observed.binding,
                        Some(9),
                        None,
                        "person",
                        22,
                        |_, _, _, _, _| Ok(()),
                    )
                })
                .unwrap(),
        )
        .unwrap();
        assert_eq!(released.paused, Some(paused.clone()));
        assert_eq!(copy_text(&store).unwrap(), copy);

        // The listing shows it until Resume clears it, which frees the copy.
        let listed = store
            .read_with(|conn| release::list_requested_in(conn, "workspace"))
            .unwrap();
        assert_eq!(listed.len(), 1);
        // Resume cannot free the only copy before it is on disk.
        assert!(matches!(
            store.write_with(&NoFaults, |tx| release::clear_in_tx(tx, &key)),
            Err(OwnerOutboxError::StopConflict)
        ));
        let written = committed(
            store
                .write_with(&NoFaults, |tx| {
                    release::copy_written_in_tx(tx, &key, "owner (unsaved edits 2).md", 23)
                })
                .unwrap(),
        )
        .unwrap()
        .paused
        .unwrap();
        assert!(written.copy_written);
        assert_eq!(written.copy_path, "owner (unsaved edits 2).md");
        let digest = hex_sha256(copy.as_bytes());
        committed(
            store
                .write_with(&NoFaults, |tx| release::clear_in_tx(tx, &key))
                .unwrap(),
        )
        .unwrap();
        assert!(copy_text(&store).is_none());
        assert!(!store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM binary_blobs WHERE sha256=?1)",
                    [&digest],
                    |r| r.get::<_, bool>(0),
                )
                .map_err(read_sql)
            })
            .unwrap());
    }

    #[test]
    fn paused_road_at_each_kill_point() {
        use super::super::release;
        use dohc_engine_storage::{FaultAction, FaultInjector, FaultPoint};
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
        for point in [
            FaultPoint::StorageBeforePersist,
            FaultPoint::StorageAfterCommitBeforeAck,
        ] {
            let (_dir, mut store, observed, checkpoint) = fixture();
            install(&mut store, &observed, &checkpoint);
            let mut cache = crate::WriterDocCache::default();
            held_note(&mut store, &mut cache, &observed, &checkpoint);
            assert!(release::pause_cached(
                &mut store,
                &mut cache,
                &pause_input(&observed),
                &Crash(point),
            )
            .is_err());
            if point == FaultPoint::StorageBeforePersist {
                // Still bound, nothing removed, no copy.
                assert_eq!(entry_count(&store), 2);
                assert!(copy_text(&store).is_none());
                assert!(store
                    .read_with(|conn| read_observed_in(conn, &observed.binding))
                    .unwrap()
                    .is_some());
            } else {
                assert_eq!(entry_count(&store), 0);
                assert!(copy_text(&store)
                    .unwrap()
                    .contains("Standalone owner paragraph"));
            }
            // Running the road again ends paused with one copy holding the
            // owner's text, never a note holding a row above A.
            let stop =
                release::pause_cached(&mut store, &mut cache, &pause_input(&observed), &NoFaults)
                    .unwrap();
            assert!(stop.paused.is_some());
            let copy = copy_text(&store).unwrap();
            assert!(copy.contains("Owner says: Committed by a collaborator"));
            assert!(copy.contains("Standalone owner paragraph"));
            assert!(!stored_text(&store).contains("Committed by a collaborator"));
        }
    }

    /// The accepted state the store holds, as the bytes a new author starts from.
    fn accepted_state(store: &EngineStore) -> Vec<u8> {
        let key = DocKey::new("workspace", "main", "object").unwrap();
        store
            .read_with(|conn| bounded(&crate::load_doc_in(conn, &key).map_err(collab)?))
            .unwrap()
    }

    /// `author` appends a paragraph, and it becomes a taken row at `cursor`.
    fn taken_edit(
        store: &mut EngineStore,
        cache: &mut crate::WriterDocCache,
        observed: &ObservedOwnerBinding,
        author: &Ydoc,
        text: &str,
        cursor: i64,
    ) -> Vec<u8> {
        let delta = author.richdoc_append_paragraph(text);
        taken_row(store, cache, observed, delta, cursor)
    }

    /// The owner queues `delta` and the room takes it unsaved at `cursor`.
    /// Each call queues the head, so each is one row.
    fn taken_row(
        store: &mut EngineStore,
        cache: &mut crate::WriterDocCache,
        observed: &ObservedOwnerBinding,
        delta: Vec<u8>,
        cursor: i64,
    ) -> Vec<u8> {
        let current = revision(store, observed);
        let queued = committed(
            store
                .write_with(&NoFaults, |tx| {
                    append_draft_in_tx(
                        tx,
                        "workspace",
                        &observed.binding,
                        current,
                        format!("taken-{cursor}"),
                        delta.clone(),
                        3,
                    )
                })
                .unwrap(),
        )
        .unwrap();
        super::super::acknowledge_taken(
            store,
            cache,
            "workspace",
            &queued.outbox_id,
            &receipt_for(&queued.delivery_id, &queued.update_digest, cursor),
        )
        .unwrap();
        delta
    }

    /// An author who starts from the accepted state and knows nobody else's edits.
    fn author_at(state: &[u8]) -> Ydoc {
        let author = Ydoc::wire();
        author.apply(state).unwrap();
        author
    }

    fn taken_positions(store: &EngineStore) -> Vec<i64> {
        store
            .read_with(|conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT room_position FROM ydoc_owner_taken_rows ORDER BY room_position",
                    )
                    .map_err(read_sql)?;
                let rows = stmt.query_map([], |row| row.get(0)).map_err(read_sql)?;
                rows.collect::<Result<Vec<i64>, _>>().map_err(read_sql)
            })
            .unwrap()
    }

    #[test]
    fn a_room_save_drops_exactly_the_taken_rows_it_holds_in_any_order() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let mut cache = crate::WriterDocCache::default();
        let deltas: Vec<Vec<u8>> = ["First", "Second", "Third", "Fourth"]
            .iter()
            .zip(5..)
            .map(|(text, cursor)| {
                let author = author_at(&checkpoint);
                taken_edit(&mut store, &mut cache, &observed, &author, text, cursor)
            })
            .collect();
        assert_eq!(taken_positions(&store), vec![5, 6, 7, 8]);

        // The save holds the second and third rows: two that go one after
        // the other, between two that stay.
        let middle = crate::merge_updates(&[deltas[1].clone(), deltas[2].clone()]).unwrap();
        feed(&mut store, &observed, 9, middle);
        assert_eq!(taken_positions(&store), vec![5, 8]);
        let text = stored_text(&store);
        assert!(text.contains("Second") && text.contains("Third"));
        assert!(!text.contains("First") && !text.contains("Fourth"));

        // One that goes, then one that stays.
        feed(&mut store, &observed, 10, deltas[0].clone());
        assert_eq!(taken_positions(&store), vec![8]);
        feed(&mut store, &observed, 11, deltas[3].clone());
        assert!(taken_positions(&store).is_empty());
        // The owner's screen shows every row at the end.
        let shown = snapshot_text(
            &open_draft_cached(
                &store,
                &mut cache,
                &observed.binding,
                revision(&store, &observed),
            )
            .unwrap(),
        );
        for text in ["First", "Second", "Third", "Fourth"] {
            assert!(shown.contains(text), "{text} is on the owner's screen");
        }
    }

    #[test]
    fn a_taken_row_waiting_on_an_unsaved_edit_stays_and_the_rows_after_it_still_go() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let mut cache = crate::WriterDocCache::default();
        // One author's second edit builds on the first; another author's
        // stands alone.
        let author = author_at(&checkpoint);
        let earlier = taken_edit(&mut store, &mut cache, &observed, &author, "Earlier", 5);
        let later = taken_edit(&mut store, &mut cache, &observed, &author, "Later", 6);
        let alone = taken_edit(
            &mut store,
            &mut cache,
            &observed,
            &author_at(&checkpoint),
            "Alone",
            7,
        );
        let waits = Ydoc::wire();
        waits.apply(&checkpoint).unwrap();
        waits.apply(&later).unwrap();
        assert!(waits.has_pending_dependencies());

        // The save holds only the last row. The first changes the accepted
        // state and the second waits on it; neither may hide the third.
        feed(&mut store, &observed, 8, alone);
        assert_eq!(taken_positions(&store), vec![5, 6]);
        feed(&mut store, &observed, 9, earlier);
        assert_eq!(taken_positions(&store), vec![6]);
        feed(&mut store, &observed, 10, later);
        assert!(taken_positions(&store).is_empty());
    }

    #[test]
    fn a_taken_delete_saved_before_its_text_stays_until_the_note_holds_both() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let mut cache = crate::WriterDocCache::default();
        // One author writes a paragraph, then removes it: the second row
        // only deletes.
        let author = author_at(&checkpoint);
        let written = taken_edit(&mut store, &mut cache, &observed, &author, "Doomed", 5);
        let removal = author.richdoc_remove_block(COLLABORATOR_BLOCK);
        taken_row(&mut store, &mut cache, &observed, removal.clone(), 6);

        // The save carries the removal alone. The note has no such text
        // yet, so the removal waits in it and neither row is held.
        feed(&mut store, &observed, 7, removal);
        assert_eq!(taken_positions(&store), vec![5, 6]);
        assert_eq!(
            accepted_digest(&store, &observed),
            hex_sha256(&accepted_state(&store))
        );

        // The text arrives and the waiting removal takes it at once. Both
        // rows are now held, one straight after the other.
        feed(&mut store, &observed, 8, written);
        assert!(taken_positions(&store).is_empty());
        assert_eq!(
            accepted_digest(&store, &observed),
            hex_sha256(&accepted_state(&store))
        );
        assert!(!stored_text(&store).contains("Doomed"));
    }

    #[test]
    fn a_failed_room_save_keeps_every_taken_row_it_would_have_dropped() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let mut cache = crate::WriterDocCache::default();
        let row = taken_edit(
            &mut store,
            &mut cache,
            &observed,
            &author_at(&checkpoint),
            "Held",
            5,
        );
        // The frame's own record is written after the rows are dropped.
        store
            .write_with(&NoFaults, |tx| {
                tx.execute_batch(
                    "CREATE TRIGGER refuse_applied_frame BEFORE INSERT ON ydoc_owner_applied_frames \
                     BEGIN SELECT RAISE(ABORT,'test write failure'); END;",
                )
                .unwrap();
                Ok::<_, OwnerOutboxError>(())
            })
            .unwrap();
        let input = super::super::accepted::OwnerAcceptedFrameInput {
            binding: observed.binding.clone(),
            relay_database_namespace: "relay".into(),
            expected_revision: 1,
            expected_native_head_sequence: observed.native_head_sequence,
            previous_accepted_cursor: 0,
            journal_cursor: 6,
            update_bytes: row,
        };
        assert!(store
            .write_with(&NoFaults, |tx| {
                super::super::accepted::apply_frame_in_tx(tx, "workspace", &input, 10)
            })
            .is_err());
        assert_eq!(taken_positions(&store), vec![5]);
        assert_eq!(revision(&store, &observed), 1);
        assert!(!stored_text(&store).contains("Held"));
    }

    fn accepted_digest(store: &EngineStore, observed: &ObservedOwnerBinding) -> String {
        store
            .read_with(|conn| read_observed_in(conn, &observed.binding))
            .unwrap()
            .unwrap()
            .checkpoint_digest
    }

    #[test]
    fn an_accepted_frame_saves_the_state_a_reload_of_its_note_reads() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let author = author_at(&checkpoint);
        for (cursor, text) in (4..).zip(["One", "Two", "Three"]) {
            feed(
                &mut store,
                &observed,
                cursor,
                author.richdoc_append_paragraph(text),
            );
            assert_eq!(
                accepted_digest(&store, &observed),
                hex_sha256(&accepted_state(&store))
            );
            assert!(stored_text(&store).contains(text));
        }
    }

    #[test]
    fn a_redelivered_frame_update_saves_the_unchanged_note() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let update = author_at(&checkpoint).richdoc_append_paragraph("Once");
        feed(&mut store, &observed, 4, update.clone());
        let (digest, head) = (
            accepted_digest(&store, &observed),
            store
                .read_with(|conn| read_observed_in(conn, &observed.binding))
                .unwrap()
                .unwrap()
                .native_head_sequence,
        );
        // The same bytes at a later cursor append no row to the note.
        let frame = feed(&mut store, &observed, 5, update);
        let after = store
            .read_with(|conn| read_observed_in(conn, &observed.binding))
            .unwrap()
            .unwrap();
        assert_eq!(after.accepted_cursor, frame.journal_cursor);
        assert_eq!(after.native_head_sequence, head);
        assert_eq!(after.checkpoint_digest, digest);
        assert_eq!(after.checkpoint_digest, hex_sha256(&accepted_state(&store)));
        assert_eq!(stored_text(&store).matches("Once").count(), 1);
    }

    #[test]
    fn a_row_past_the_head_saves_what_a_reload_reads_not_the_gate_base() {
        use yrs::updates::decoder::Decode;
        use yrs::{ReadTxn, Text, Transact};
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        // One client writes text, then deletes and collects it: its later
        // state names those clocks as collected, with no text.
        let ghost = yrs::Doc::with_options(yrs::Options {
            client_id: yrs::ClientID::new(7),
            offset_kind: yrs::OffsetKind::Utf16,
            skip_gc: false,
            ..yrs::Options::default()
        });
        let text = ghost.get_or_insert_text(crate::ROOT_PLAINTEXT);
        ghost
            .transact_mut()
            .apply_update(yrs::Update::decode_v1(&checkpoint).unwrap())
            .unwrap();
        let before = ghost.transact().state_vector();
        let written = {
            let mut txn = ghost.transact_mut();
            text.insert(&mut txn, 0, "ghost");
            txn.encode_update_v1()
        };
        text.remove_range(&mut ghost.transact_mut(), 0, 5);
        let collected = ghost.transact().encode_state_as_update_v1(&before);

        // A torn store: the written text sits in a row one past where the
        // next frame lands. The gate's base read it before the frame; a
        // reload reads the frame first, and the first writer of a clock wins.
        store
            .write_with(&NoFaults, |tx| {
                let blob = dohc_engine_storage::put_binary_blob(tx, &written)?;
                tx.execute(
                    "INSERT INTO ydoc_updates \
                     (workspace_id,version_id,object_id,seq,update_blob_sha256,recorded_at_ms) \
                     VALUES ('workspace','main','object',?1,?2,3)",
                    params![observed.native_head_sequence + 2, blob],
                )
                .map_err(write_sql)?;
                Ok::<_, OwnerOutboxError>(())
            })
            .unwrap();
        feed(&mut store, &observed, 4, collected);
        let reloaded = accepted_state(&store);
        assert_eq!(accepted_digest(&store, &observed), hex_sha256(&reloaded));
        // The reload holds the clocks as collected: it kept no text for them.
        assert!(!reloaded.windows(5).any(|bytes| bytes == b"ghost"));
    }

    #[test]
    fn a_snapshot_past_the_head_saves_what_a_reload_reads_not_the_frame() {
        let (_dir, mut store, observed, checkpoint) = fixture();
        install(&mut store, &observed, &checkpoint);
        let key = DocKey::new("workspace", "main", "object").unwrap();
        // A torn store: a snapshot one past the head. A reload reads it and
        // no row after it, so it never reads the row a frame appends there.
        let ahead = author_at(&checkpoint);
        ahead.richdoc_append_paragraph("Snapshot ahead");
        let ahead = bounded(&ahead).unwrap();
        let torn_seq = observed.native_head_sequence + 1;
        store
            .write_with(&NoFaults, |tx| {
                let snapshot = dohc_engine_storage::put_binary_blob(tx, &ahead)?;
                let vector = dohc_engine_storage::put_binary_blob(
                    tx,
                    &author_at(&ahead).encode_state_vector(),
                )?;
                tx.execute(
                    "INSERT INTO ydoc_snapshots VALUES ('workspace','main','object',?1,?2,?3,3)",
                    params![torn_seq, snapshot, vector],
                )
                .map_err(write_sql)?;
                Ok::<_, OwnerOutboxError>(())
            })
            .unwrap();
        let frame = author_at(&ahead).richdoc_append_paragraph("Frame at the head");
        feed(&mut store, &observed, 4, frame);
        let reloaded = store
            .read_with(|conn| bounded(&crate::load_doc_in(conn, &key).map_err(collab)?))
            .unwrap();
        assert_eq!(accepted_digest(&store, &observed), hex_sha256(&reloaded));
        assert!(stored_text(&store).contains("Snapshot ahead"));
        assert!(!stored_text(&store).contains("Frame at the head"));
    }
}
