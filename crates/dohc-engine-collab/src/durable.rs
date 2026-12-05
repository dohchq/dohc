//! The durable Y.Doc cache: the content-addressed update log, folded snapshots,
//! convergence-neutral compaction, the base-once replicated lineage, and the
//! settle pipeline. Every write goes through the storage crate's single owned
//! connection via `write_with` (one `BEGIN IMMEDIATE` per durable step,
//! consulting the named storage fault points), and every reconstruct reads the
//! content-addressed blobs the log/snapshots reference.
//!
//! ## Two regimes (never conflated — plan correction)
//!
//! [`Regime::LocalOnly`] keeps the log as a prunable fast-resume cache. The
//! workspace file is the durable artifact, and a closed session prunes every
//! CRDT row to the bare marker. [`Regime::Replicated`] makes the CRDT lineage
//! durable canonical:
//! the base is emitted exactly once, local edits journal `ydoc.update` ops
//! (surfaced via [`AppendOutcome::emit_outbound`]), and close never prunes — a
//! peer bootstraps from the persisted lineage.

use dohc_engine_domain::ChangeAttribution;
use dohc_engine_storage::text;
use dohc_engine_storage::{
    enqueue_job, put_binary_blob, put_binary_blob_with_sha, EngineStore, FaultInjector,
    MaterializationJobSpec, Preimage, StorageError, TxnOutcome,
};
use rusqlite::{Connection, OptionalExtension, Transaction};

use crate::doc_cache::{GateBaseProbe, GateBaseSource, ServedGateBase, WriterDocCache};
use crate::error::CollabError;
use crate::limits::{DEFAULT_COMPACTION_THRESHOLD, MAX_YDOC_UPDATE_BYTES};
use crate::replay_parity::validate_replay_parity_with_scratch;
use crate::ydoc::{ContentKind, Projection, SuccessorBase, Ydoc};
use crate::DocKey;

/// Which durability regime a lineage lives under.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Regime {
    /// Prunable fast-resume cache; the workspace file is the durable artifact.
    LocalOnly,
    /// Durable canonical CRDT lineage; base-once, never pruned on close.
    Replicated,
}

/// Whether the active base claim is usable as a causal lineage identity.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineageClaimStatus {
    /// No replicated base has been claimed.
    Unclaimed,
    /// The exact base blob digest is known.
    Exact,
}

impl LineageClaimStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unclaimed => "unclaimed",
            Self::Exact => "exact",
        }
    }

    /// Whether this marker has already accepted a replicated base.
    pub const fn has_claimed_base(self) -> bool {
        matches!(self, Self::Exact)
    }

    fn parse(raw: &str) -> Result<Self, CollabError> {
        match raw {
            "unclaimed" => Ok(Self::Unclaimed),
            "exact" => Ok(Self::Exact),
            _ => Err(CollabError::Corrupt {
                reason: format!("unknown Y.Doc lineage claim status {raw:?}"),
            }),
        }
    }
}

impl Regime {
    /// The stable column string.
    pub fn as_str(self) -> &'static str {
        match self {
            Regime::LocalOnly => "local-only",
            Regime::Replicated => "replicated",
        }
    }

    /// Parse the column string (unknown → local-only, the safe default).
    pub fn parse(raw: &str) -> Self {
        if raw == "replicated" {
            Regime::Replicated
        } else {
            Regime::LocalOnly
        }
    }
}

/// File delivery survives prune. Only a fresh seed permits another base attempt.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileExportLane {
    Off,
    Declined,
    Reseeded,
    /// Delivery ended at deletion; old settles still belong only to the owner.
    Retired,
}

impl FileExportLane {
    pub fn is_enabled(self) -> bool {
        matches!(self, Self::Declined | Self::Reseeded)
    }
}

/// A document marker with content, regime, head pointers, and lineage identity.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Marker {
    pub file_export_lane: FileExportLane,
    pub content_kind: ContentKind,
    pub regime: Regime,
    pub head_update_seq: i64,
    pub head_snapshot_seq: i64,
    pub lineage_claim_status: LineageClaimStatus,
    pub lineage_claim_id: Option<String>,
    pub lineage_parent_claim_id: Option<String>,
    pub lineage_epoch_tag: Option<String>,
    pub path: Option<String>,
    pub base_origin_id: Option<String>,
    pub base_origin_seq: Option<i64>,
    pub base_relay_seq: Option<i64>,
    pub base_relay_confirmed_absent: bool,
}

/// A reconstructed durable doc plus the lineage metadata it was rebuilt from.
#[derive(Debug)]
pub struct PersistedDoc {
    pub doc: Ydoc,
    pub marker: Marker,
    /// The highest update seq applied while rebuilding (== `head_update_seq`).
    pub up_to_seq: i64,
}

/// The outcome of a durable append.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppendOutcome {
    /// Queue coverage settlement after this transaction releases its writer.
    pub settlement_requested: bool,
    /// The seq assigned (or the existing seq if this was an idempotent dedup).
    pub seq: i64,
    /// True when the update bytes were already in the log (content-addressed
    /// dedup) — a strict no-op, exactly-once under crash-retry.
    pub deduped: bool,
    /// Whether the higher layer should broadcast this as an outbound
    /// `ydoc.update` op. True only for a genuinely-new local edit on a
    /// replicated lineage; false for a dedup, a local-only doc, or a remote
    /// apply (echo suppression lives in [`crate::replication`]).
    pub emit_outbound: bool,
    /// What this append did to a bound collection record, when it changed
    /// one: the record-event source the transaction derived alongside the
    /// history rows. `None` for a dedup, an unbound document, or an apply
    /// that changed no field.
    pub record_facts: Option<dohc_engine_domain::CollectionRecordApplyFacts>,
}

/// The outcome of a compaction attempt.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompactOutcome {
    /// The log was folded into a fresh full-state snapshot at `up_to_seq`.
    Compacted {
        up_to_seq: i64,
        snapshot_sha: String,
        pruned_updates: usize,
    },
    /// Below threshold; nothing folded. `pending` updates sit past the snapshot.
    Skipped { pending: i64 },
}

/// The full-state base that originates a lineage.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OriginationBase {
    pub base: Vec<u8>,
}

/// A base a claim may store. Its replay check runs once, the first time its
/// note is read, so a claim that only resumes or loses never checks it.
pub struct IncomingBase<'a> {
    bytes: &'a [u8],
    doc: std::cell::OnceCell<Ydoc>,
}

impl<'a> IncomingBase<'a> {
    pub fn new(bytes: &'a [u8]) -> Self {
        Self {
            bytes,
            doc: std::cell::OnceCell::new(),
        }
    }

    /// A base this device already stored, put back without the check.
    pub fn stored(bytes: &'a [u8], doc: Ydoc) -> Self {
        Self {
            bytes,
            doc: doc.into(),
        }
    }

    pub fn bytes(&self) -> &'a [u8] {
        self.bytes
    }

    pub fn doc(&self) -> Result<&Ydoc, CollabError> {
        if let Some(doc) = self.doc.get() {
            return Ok(doc);
        }
        let doc = Self::checked(self.bytes)?;
        Ok(self.doc.get_or_init(|| doc))
    }

    /// The checked note, for a caller that keeps it.
    pub fn into_doc(self) -> Result<Ydoc, CollabError> {
        match self.doc.into_inner() {
            Some(doc) => Ok(doc),
            None => Self::checked(self.bytes),
        }
    }

    fn checked(bytes: &[u8]) -> Result<Ydoc, CollabError> {
        validate_update_size(bytes)?;
        let doc = validate_replay_parity_with_scratch(&Ydoc::wire(), bytes)?;
        doc.check_format_two_roots()?;
        Ok(doc)
    }
}

/// The outcome of a base-once claim.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaimOutcome {
    /// This call minted the single base snapshot for the lineage.
    Claimed { base_snapshot_sha: String },
    /// A base already existed: the caller resumes the winner and emits NO second
    /// base (base-once). The existing base is left byte-intact.
    Resumed,
    /// A lower relay position replaced this machine's active lineage.
    Replaced {
        losing_lineage_claim_id: String,
        winner: Marker,
    },
    /// The active lineage owns the lower relay position. No bytes changed.
    AlreadyWon { winner: Marker },
}

/// The authenticated relay coordinate of one base envelope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BaseRelayCoordinate {
    pub origin_id: String,
    pub origin_seq: i64,
    pub relay_seq: i64,
}

/// The exact base coordinate to persist for an active lineage claim.
#[derive(Debug, Clone, Copy)]
pub struct BaseCoordinateRecord<'a> {
    pub key: &'a DocKey,
    pub lineage_claim_id: &'a str,
    pub origin_id: &'a str,
    pub origin_seq: i64,
    pub relay_seq: Option<i64>,
    pub now_ms: i64,
}

impl BaseRelayCoordinate {
    pub fn new(
        origin_id: impl Into<String>,
        origin_seq: i64,
        relay_seq: i64,
    ) -> Result<Self, CollabError> {
        let origin_id = origin_id.into();
        if origin_id.is_empty() || origin_id.bytes().any(|byte| byte.is_ascii_control()) {
            return Err(CollabError::InvalidIdentifier {
                reason: "origin_id must be non-empty and contain no control bytes".to_owned(),
            });
        }
        if origin_id.len() > dohc_engine_storage::MAX_IDENTIFIER_BYTES {
            return Err(CollabError::InvalidIdentifier {
                reason: format!(
                    "origin_id is {} bytes; the limit is {} bytes",
                    origin_id.len(),
                    dohc_engine_storage::MAX_IDENTIFIER_BYTES
                ),
            });
        }
        if origin_seq < 0 || relay_seq < 0 {
            return Err(CollabError::InvalidIdentifier {
                reason: "base relay coordinates must be nonnegative".to_owned(),
            });
        }
        Ok(Self {
            origin_id,
            origin_seq,
            relay_seq,
        })
    }
}

/// The result of an exact predecessor-claim/state-vector successor CAS.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SuccessorInstallOutcome {
    Installed {
        predecessor_claim_id: String,
        successor_claim_id: String,
        record_facts: Option<Box<dohc_engine_domain::CollectionRecordApplyFacts>>,
    },
    Replayed {
        successor_claim_id: String,
    },
}

/// The outcome of a settle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SettleOutcome {
    /// The artifact content projection with provenance.
    pub projection: Projection,
    /// The durable materialization job id (deterministic; a crash-retry with the
    /// same content is an idempotent no-op).
    pub job_id: String,
    /// Lowercase-hex sha-256 of the projected content (its `binary_blobs` key).
    pub content_sha256: String,
    /// True when the job was already enqueued for this content+generation.
    pub deduped: bool,
}

/// The outcome of a session close (regime-dependent).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CloseOutcome {
    /// Replicated (or persist-closed-state) close: the lineage stays durable.
    /// Compaction may be skipped, including to retain a pristine seed witness.
    Compacted(CompactOutcome),
    /// Local-only close: the CRDT rows were pruned to the bare marker.
    Pruned {
        removed_updates: usize,
        removed_snapshots: usize,
    },
}

/// Read a doc's marker, or `None` if the object is not Y.Doc-driven.
pub fn read_marker(store: &EngineStore, key: &DocKey) -> Result<Option<Marker>, CollabError> {
    #[cfg(test)]
    READ_MARKER_COUNT.with(|count| count.set(count.get() + 1));
    store.read_with(|conn| read_marker_in(conn, key))
}

#[cfg(test)]
thread_local! {
    static READ_MARKER_COUNT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn reset_read_marker_count() {
    READ_MARKER_COUNT.with(|count| count.set(0));
}

#[cfg(test)]
fn read_marker_count() -> usize {
    READ_MARKER_COUNT.with(std::cell::Cell::get)
}

/// Reconstruct the persisted Y.Doc from its latest snapshot + trailing update
/// log (the crash-resume / storage-proof path). `None` if there is no marker.
pub fn load_persisted(
    store: &EngineStore,
    key: &DocKey,
) -> Result<Option<PersistedDoc>, CollabError> {
    // Read the marker, the latest snapshot, and the update tail from one
    // consistent SQLite read snapshot (a single deferred read transaction), so a
    // concurrent compaction cannot delete the tail between reading the old
    // snapshot and reading the updates and make reconstruction silently omit
    // committed edits. (Single-writer-per-store already precludes an in-process
    // race; this also closes the cross-process window.) The content-addressed
    // blob bytes are fetched after — they are immutable under their sha, so
    // reading them outside the snapshot is safe.
    let loaded = store.read_with(|conn| -> Result<_, CollabError> {
        let read_tx = conn.unchecked_transaction().map_err(map_sql)?;
        let marker = match read_marker_in(&read_tx, key)? {
            Some(m) => m,
            None => return Ok(None),
        };
        let snapshot = latest_snapshot(&read_tx, key)?;
        let from_seq = snapshot.as_ref().map(|(seq, _)| *seq).unwrap_or(0);
        let tail = updates_after(&read_tx, key, from_seq)?;
        Ok(Some((marker, snapshot, tail)))
    })?;
    let (marker, snapshot, tail) = match loaded {
        Some(triple) => triple,
        None => return Ok(None),
    };
    let from_seq = snapshot.as_ref().map(|(seq, _)| *seq).unwrap_or(0);

    let doc = Ydoc::wire();
    if let Some((_, snapshot_sha)) = &snapshot {
        let bytes = store
            .get_binary_blob(snapshot_sha)?
            .ok_or_else(|| CollabError::Corrupt {
                reason: format!("snapshot blob {snapshot_sha} missing"),
            })?;
        doc.apply(&bytes)?;
    }
    let mut up_to = from_seq;
    for (seq, sha) in tail {
        let bytes = store
            .get_binary_blob(&sha)?
            .ok_or_else(|| CollabError::Corrupt {
                reason: format!("update blob {sha} missing at seq {seq}"),
            })?;
        // A journaled update that fails to apply is corruption, not a silent
        // skip — we never assume state-unchanged after a failed apply
        // (constraint 5); we surface it.
        doc.apply(&bytes)?;
        up_to = seq;
    }

    // Validate the reconstructed sequence against the marker head: the applied
    // tail must reach exactly the recorded head. A shortfall means a committed
    // update is missing (a torn lineage) — surface it, never return a silently
    // truncated doc.
    if up_to != marker.head_update_seq {
        return Err(CollabError::Corrupt {
            reason: format!(
                "reconstruction reached seq {up_to} but marker head is {}",
                marker.head_update_seq
            ),
        });
    }

    Ok(Some(PersistedDoc {
        doc,
        marker,
        up_to_seq: up_to,
    }))
}

/// Ensure a marker row exists for `key` (idempotent). Seeds `content_kind` and
/// `regime` on first creation; an existing marker keeps its regime/kind. The
/// caller must have seeded the parent `file_objects` row (FK).
pub fn ensure_marker(
    store: &mut EngineStore,
    key: &DocKey,
    content_kind: ContentKind,
    regime: Regime,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<TxnOutcome<()>, CollabError> {
    store.write_with(faults, |tx| {
        tx.execute(
            "INSERT INTO ydoc_docs \
             (workspace_id, version_id, object_id, content_kind, regime, \
              head_update_seq, head_snapshot_seq, lineage_claim_status, updated_at_ms) \
             VALUES (?1, ?2, ?3, ?4, ?5, 0, 0, 'unclaimed', ?6) \
             ON CONFLICT(workspace_id, version_id, object_id) DO NOTHING",
            rusqlite::params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                content_kind.as_str(),
                regime.as_str(),
                now_ms,
            ],
        )
        .map_err(map_sql)?;
        Ok(())
    })
}

/// Rewrite a bare local marker's content kind to the caller's explicit
/// request. A marker with durable doc state (or a claimed base) never changes
/// kind — the lineage owns it. A pruned, state-free local marker is only a
/// remembered default, and keeping it authoritative would permanently
/// mis-bind the doc: the 2026-07 desktop editor outage minted plaintext
/// markers for rich .md paths, and every later richdoc open would silently
/// come back plaintext (empty doc over a non-empty file; typed edits
/// discarded at close). The WHERE clause re-proves bareness inside the
/// transaction so a raced update/seed can never have its kind flipped.
pub fn rewrite_bare_marker_content_kind(
    store: &mut EngineStore,
    key: &DocKey,
    content_kind: ContentKind,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<TxnOutcome<bool>, CollabError> {
    store.write_with(faults, |tx| {
        let updated = tx
            .execute(
                "UPDATE ydoc_docs SET content_kind = ?4, updated_at_ms = ?5 \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 \
                   AND regime = 'local-only' AND head_update_seq = 0 \
                   AND head_snapshot_seq = 0 AND lineage_claim_status = 'unclaimed'",
                rusqlite::params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    content_kind.as_str(),
                    now_ms,
                ],
            )
            .map_err(map_sql)?;
        Ok(updated == 1)
    })
}

/// The active lineage a local append must still belong to.
#[derive(Debug, Default, Clone, Copy)]
pub enum LineageGuard<'a> {
    #[default]
    Unchecked,
    /// `None` requires an unclaimed lineage; it does not skip the guard.
    Expect(Option<&'a str>),
}

/// Marker metadata for an append that may create the document.
#[derive(Debug, Clone, Copy)]
pub struct MarkerCreation<'a> {
    pub path: Option<&'a str>,
    pub content_kind: ContentKind,
    pub regime: Regime,
}

/// Options for one local append. Defaults require an existing marker.
#[derive(Debug, Default, Clone, Copy)]
pub struct LocalAppend<'a> {
    pub marker: Option<MarkerCreation<'a>>,
    pub actor_origin_id: Option<&'a str>,
    pub attribution: Option<&'a ChangeAttribution>,
    pub lineage_guard: LineageGuard<'a>,
    pub restore_generation: Option<i64>,
    pub ensure_parent_row: bool,
    pub require_empty_lineage: bool,
    pub is_seed: bool,
    /// Captured artifact imported by a client-declared first seed.
    /// Other first updates must leave this unset so settlement writes the file.
    pub seed_source_sha256: Option<&'a str>,
    pub request_id: Option<&'a str>,
}

/// Append a local update with content deduplication and bounded compaction.
/// Without marker creation, validate bytes before opening the transaction.
/// With marker creation, replay requests and check lineage before validation.
/// Parent creation, marker changes, append, and the hook share one transaction.
/// The hook receives the journaled update's SHA-256 and runs only for new rows.
#[allow(clippy::too_many_arguments)]
pub fn record_local_update<F>(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    update: &[u8],
    append: LocalAppend<'_>,
    faults: &dyn FaultInjector,
    now_ms: i64,
    post_append: F,
) -> Result<TxnOutcome<AppendOutcome>, CollabError>
where
    F: FnOnce(&Transaction<'_>, &mut AppendOutcome, &str) -> Result<(), CollabError>,
{
    let LocalAppend {
        marker,
        actor_origin_id,
        attribution,
        lineage_guard,
        restore_generation,
        ensure_parent_row,
        require_empty_lineage,
        is_seed,
        seed_source_sha256,
        request_id,
    } = append;
    if marker.is_none() {
        validate_update_bytes(update)?;
    }
    let path = marker.and_then(|marker| marker.path);
    // Hashed once per append: the idempotency key, the seed-retry dedupe
    // probe, the blob row, and the caller's post-append hook all reuse this
    // digest instead of re-walking the update bytes.
    let update_sha = crate::hex_sha256(update);
    let request_hash = request_id.map(|_| {
        let path_identity = match path {
            Some(path) => format!("some:{}", crate::hex_sha256(path.as_bytes())),
            None => "none".to_owned(),
        };
        crate::hex_sha256(
            format!(
                "ydoc-record-v6{sep}{restore_generation:?}{sep}{is_seed}{sep}{}{sep}{}{sep}{}{sep}{path_identity}{sep}{}{sep}{}",
                key.workspace_id,
                key.version_id,
                key.object_id,
                update_sha,
                serde_json::json!([actor_origin_id, attribution]),
                sep = char::from(0),
            )
            .as_bytes(),
        )
    });
    let mut probe = GateBaseProbe::default();
    let mut pending_after_append = None;
    let outcome = store.write_with(faults, |tx| -> Result<AppendOutcome, CollabError> {
        crate::owner_outbox::draft::require_ordinary_write(tx, key)?;
        crate::live_update_application::require_restore_generation(tx, key, restore_generation)?;
        if let LineageGuard::Expect(expected) = lineage_guard {
            let observed = read_marker_in(tx, key)?.and_then(|marker| marker.lineage_claim_id);
            if observed.as_deref() != expected {
                return Err(CollabError::LineageWriteStale {
                    expected: expected.map(ToOwned::to_owned),
                    observed,
                });
            }
        }
        if let (Some(request_id), Some(hash)) = (request_id, request_hash.as_deref()) {
            let recorded: Option<(String, i64)> = tx
                .query_row(
                    "SELECT payload_hash, result_seq FROM engine_requests                      WHERE request_id = ?1",
                    rusqlite::params![request_id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(map_sql)?;
            if let Some((payload_hash, result_seq)) = recorded {
                if payload_hash != hash {
                    return Err(CollabError::IdempotencyKeyReused);
                }
                // Negative namespace: -seq (see the insert below).
                return Ok(AppendOutcome {
            settlement_requested: false,
                    seq: -result_seq,
                    deduped: true,
                    emit_outbound: false,
                    record_facts: None,
                });
            }
        }
        if let Some(path) = path {
            tx.execute(
                "UPDATE ydoc_docs SET path=?4 \
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id, path],
            )
            .map_err(map_sql)?;
        }
        if ensure_parent_row {
            tx.execute(
                "INSERT OR IGNORE INTO file_objects (workspace_id, object_id, created_at_ms)                  VALUES (?1, ?2, ?3)",
                rusqlite::params![key.workspace_id, key.object_id, now_ms],
            )
            .map_err(map_sql)?;
        }
        let guarded_marker = if require_empty_lineage {
            read_marker_in(tx, key)?
        } else {
            None
        };
        if guarded_marker.is_some_and(|marker| marker.head_update_seq > 0) {
            // A retry of the same first update after a timed-out commit must
            // dedupe, not refuse: check the blob before the guard.
            if let Some(existing) = blob_seq_in_log(tx, key, &update_sha, update)? {
                return Ok(AppendOutcome {
            settlement_requested: false,
                    seq: existing,
                    deduped: true,
                    emit_outbound: false,
                    record_facts: None,
                });
            }
            return Err(CollabError::SeedOntoExistingLineage);
        }
        let marker = if let Some(MarkerCreation {
            content_kind,
            regime,
            ..
        }) = marker
        {
            validate_update_bytes(update)?;
            match read_marker_in(tx, key)? {
                Some(marker) => {
                    if marker.content_kind != content_kind {
                        return Err(CollabError::ContentKindMismatch);
                    }
                    marker
                }
                None => {
                    tx.execute(
                        "INSERT INTO ydoc_docs \
                         (workspace_id, version_id, object_id, content_kind, regime, \
                          head_update_seq, head_snapshot_seq, lineage_claim_status, updated_at_ms, path) \
                         VALUES (?1, ?2, ?3, ?4, ?5, 0, 0, 'unclaimed', ?6, ?7)",
                        rusqlite::params![
                            key.workspace_id,
                            key.version_id,
                            key.object_id,
                            content_kind.as_str(),
                            regime.as_str(),
                            now_ms,
                            path,
                        ],
                    )
                    .map_err(map_sql)?;
                    Marker {
                        file_export_lane: FileExportLane::Off,
                        content_kind,
                        regime,
                        head_update_seq: 0,
                        head_snapshot_seq: 0,
                        lineage_claim_status: LineageClaimStatus::Unclaimed,
                        lineage_claim_id: None,
                        lineage_parent_claim_id: None,
                        lineage_epoch_tag: None,
                        path: path.map(str::to_owned),
                        base_origin_id: None,
                        base_origin_seq: None,
                        base_relay_seq: None,
                        base_relay_confirmed_absent: false,
                    }
                }
            }
        } else {
            read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?
        };
        {
            // Collection reconciliation already indexed the captured artifact.
            // Its declared first seed establishes the lineage without inventing
            // an absent-to-value field edit; later appends use the normal hook.
            let index_frontmatter = (seed_source_sha256.is_none()
                || marker.head_update_seq > 0
                || marker.head_snapshot_seq > 0)
                && !crate::owner_outbox::has_adopted_owner_in(tx, key)?;
            let mut outcome = append_local_update_cached(
                tx,
                key,
                &marker,
                update,
                &update_sha,
                index_frontmatter,
                actor_origin_id,
                attribution,
                is_seed,
                now_ms,
                !is_seed,
                cache,
                &mut probe,
            )?;
            if !outcome.deduped {
                pending_after_append = Some(outcome.seq - marker.head_snapshot_seq);
                // The seed's provenance commits with the seed append: the
                // marker now records which captured head this lineage's
                // first update imported. A dedup replays the original
                // append whose commit already recorded it. Only the
                // lineage's first update can be a seed — any other stamp
                // request is dropped, so a misuse degrades to a redundant
                // settle write, never a false claim that the file already
                // holds the doc.
                if let Some(seed_source) = seed_source_sha256.filter(|_| outcome.seq == 1) {
                    // The file holds what the seed imported, so the lineage
                    // is not ahead of it until another update lands.
                    tx.execute(
                        "UPDATE ydoc_docs SET seed_source_sha256 = ?4 \
                         WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                        rusqlite::params![
                            key.workspace_id,
                            key.version_id,
                            key.object_id,
                            seed_source,
                        ],
                    )
                    .map_err(map_sql)?;
                }
                if is_seed && outcome.seq == 1 {
                    tx.execute(
                        "UPDATE ydoc_docs SET file_export_lane=2 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND file_export_lane=1",
                        rusqlite::params![key.workspace_id,key.version_id,key.object_id],
                    ).map_err(map_sql)?;
                }
                if is_seed {
                    tx.execute(
                        "UPDATE ydoc_updates SET is_seed=1 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND seq=?4",
                        rusqlite::params![key.workspace_id,key.version_id,key.object_id,outcome.seq],
                    ).map_err(map_sql)?;
                    crate::author_coverage::forget_seed_in(tx, key, &update_sha, outcome.seq)?;
                }
                if seed_source_sha256.is_some() && outcome.seq == 1 {
                    crate::author_coverage::advance_in(tx, key, false)?;
                }
                post_append(tx, &mut outcome, &update_sha)?;
            }
            if let (Some(request_id), Some(hash)) = (request_id, request_hash.as_deref()) {
                // Negative namespace (-seq): rollback cleanup deletes ledger
                // rows by positive moment_order, so a stored -seq can never
                // be swept out from under a retry.
                tx.execute(
                    "INSERT INTO engine_requests \
                     (request_id, payload_hash, result_seq, committed_at, kind) \
                     VALUES (?1, ?2, ?3, ?4, 'ydoc')",
                    rusqlite::params![request_id, hash, -outcome.seq, now_ms],
                )
                .map_err(map_sql)?;
            }
            probe.capture_commit(tx, key);
            Ok(outcome)
        }
    });
    let outcome = match outcome {
        Ok(outcome) => outcome,
        Err(error) => {
            cache.finish_local_gate_error(key, &probe);
            return Err(error);
        }
    };
    finalize_local_append(
        store,
        cache,
        key,
        outcome,
        pending_after_append,
        update,
        &update_sha,
        probe,
        faults,
        now_ms,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn append_and_index_update(
    conn: &Connection,
    key: &DocKey,
    content_kind: ContentKind,
    base: &Ydoc,
    update: &[u8],
    sha: &str,
    index_frontmatter: bool,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    history_source: Option<(&str, i64)>,
    now_ms: i64,
) -> Result<
    (
        Ydoc,
        i64,
        Option<dohc_engine_domain::CollectionRecordApplyFacts>,
    ),
    CollabError,
> {
    let projection = crate::validate_replay_parity_with_scratch(base, update)?;
    projection.check_format_two_roots()?;
    let (seq, record_facts) = append_validated_and_index_update(
        conn,
        key,
        content_kind,
        base,
        Some(&projection),
        update,
        sha,
        index_frontmatter,
        actor_origin_id,
        attribution,
        history_source,
        history_source.is_none(),
        now_ms,
    )?;
    Ok((projection, seq, record_facts))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn append_validated_and_index_update(
    conn: &Connection,
    key: &DocKey,
    content_kind: ContentKind,
    base: &Ydoc,
    projection: Option<&Ydoc>,
    update: &[u8],
    sha: &str,
    index_frontmatter: bool,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    history_source: Option<(&str, i64)>,
    local_edit: bool,
    now_ms: i64,
) -> Result<(i64, Option<dohc_engine_domain::CollectionRecordApplyFacts>), CollabError> {
    // The one choke point every durable update write passes, local or remote:
    // an out-of-bounds attribution never reaches a row.
    validate_attribution(attribution)?;
    put_binary_blob_with_sha(conn, update, sha)?;
    let seq = append_row(
        conn,
        key,
        sha,
        actor_origin_id,
        attribution,
        local_edit,
        now_ms,
    )?;
    let is_bound_collection_record = index_frontmatter
        && content_kind == ContentKind::Richdoc
        && dohc_engine_domain::is_collection_record_bound_in_tx(
            conn,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
        )
        .map_err(|error| CollabError::Corrupt {
            reason: format!("collection record binding check failed: {error}"),
        })?;
    let mut record_facts = None;
    if is_bound_collection_record {
        let owned_projection;
        let projection = match projection {
            Some(projection) => projection,
            None => {
                owned_projection = project_applied_update(base, update)?;
                &owned_projection
            }
        };
        record_facts = index_applied_frontmatter(
            conn,
            key,
            content_kind,
            base,
            projection,
            update,
            actor_origin_id,
            attribution,
            history_source,
            now_ms,
        )?;
    }
    Ok((seq, record_facts))
}

/// Refuse an out-of-bounds declared attribution before any durable write, the
/// same fail-closed order `validate_actor_origin_id` holds.
fn validate_attribution(attribution: Option<&ChangeAttribution>) -> Result<(), CollabError> {
    if let Some(attribution) = attribution {
        attribution
            .validate()
            .map_err(|reason| CollabError::InvalidIdentifier {
                reason: reason.to_owned(),
            })?;
    }
    Ok(())
}

/// Build a content-readable post-update fork after the parity gate accepts.
/// The writer cache's persistent scratch is check-4-only and cannot serve
/// collection indexing.
fn project_applied_update(base: &Ydoc, update: &[u8]) -> Result<Ydoc, CollabError> {
    let projection = Ydoc::wire();
    projection.apply(&base.encode_full_state())?;
    if let Some(pending) = base.pending_update_v1() {
        projection.apply(&pending)?;
    }
    projection.apply(update)?;
    Ok(projection)
}

#[allow(clippy::too_many_arguments)]
fn append_local_update(
    conn: &Connection,
    key: &DocKey,
    marker: &Marker,
    update: &[u8],
    sha: &str,
    index_frontmatter: bool,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    authors_admitted: bool,
    elsewhere: Option<FromElsewhere<'_>>,
    now_ms: i64,
) -> Result<AppendOutcome, CollabError> {
    if let Some(actor_origin_id) = actor_origin_id {
        crate::validate_actor_origin_id(actor_origin_id)?;
    }
    // Dedup before the gate — `blob_seq_in_log`'s doc explains the order.
    // A redelivered change was looked at when it first merged.
    if let Some(existing) = blob_seq_in_log(conn, key, sha, update)? {
        return Ok(AppendOutcome {
            settlement_requested: false,
            seq: existing,
            deduped: true,
            emit_outbound: false,
            record_facts: None,
        });
    }
    let settlement_requested = !authors_admitted
        && crate::author_coverage::check_admission_in(conn, key, actor_origin_id, attribution)?;
    let base = load_doc_in(conn, key)?;
    let (seq, record_facts) = match elsewhere {
        None => {
            let (_, seq, record_facts) = append_and_index_update(
                conn,
                key,
                marker.content_kind,
                &base,
                update,
                sha,
                index_frontmatter,
                actor_origin_id,
                attribution,
                None,
                now_ms,
            )?;
            (seq, record_facts)
        }
        Some(elsewhere) => {
            let (projection, deletions) =
                crate::replay_parity::validate_replay_parity_seeing_deletions(&base, update)?;
            projection.check_format_two_roots()?;
            let appended = append_validated_and_index_update(
                conn,
                key,
                marker.content_kind,
                &base,
                Some(&projection),
                update,
                sha,
                index_frontmatter,
                actor_origin_id,
                attribution,
                None,
                true,
                now_ms,
            )?;
            if let Some(removed) = projection.removed_text(&deletions, &base.state_vector()) {
                keep_removed_text_in(conn, key, sha, &removed, elsewhere, now_ms)?;
            }
            appended
        }
    };
    Ok(AppendOutcome {
        settlement_requested,
        seq,
        deduped: false,
        emit_outbound: marker.regime == Regime::Replicated
            && marker.lineage_claim_status == LineageClaimStatus::Exact,
        record_facts,
    })
}

/// [`append_local_update`] with the writer's doc cache serving the gate base.
/// A cache hit gates against the cached doc (validated against the in-tx
/// tuple); a miss reconstructs exactly as before and hands the rebuilt
/// PRE-APPEND artifacts out through `probe` so the caller can warm the cache
/// after commit. The writer doc and frontier stay read-only here. Check 4 can
/// apply to its separate persistent scratch; `probe` decides whether that
/// mutation is retained or evicted after the transaction outcome is known.
#[allow(clippy::too_many_arguments)]
fn append_local_update_cached(
    conn: &Connection,
    key: &DocKey,
    marker: &Marker,
    update: &[u8],
    sha: &str,
    index_frontmatter: bool,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    is_seed: bool,
    now_ms: i64,
    local_edit: bool,
    cache: &WriterDocCache,
    probe: &mut GateBaseProbe,
) -> Result<AppendOutcome, CollabError> {
    if let Some(actor_origin_id) = actor_origin_id {
        crate::validate_actor_origin_id(actor_origin_id)?;
    }
    // Dedup before the gate — `blob_seq_in_log`'s doc explains the order. A
    // dedupe changes no durable state, so it never touches the cache.
    if let Some(existing) = blob_seq_in_log(conn, key, sha, update)? {
        return Ok(AppendOutcome {
            settlement_requested: false,
            seq: existing,
            deduped: true,
            emit_outbound: false,
            record_facts: None,
        });
    }
    let settlement_requested = !is_seed
        && crate::author_coverage::check_admission_in(conn, key, actor_origin_id, attribution)?;
    let (seq, record_facts) = match cache.base_frontier_and_scratch_for_gate(conn, key, marker)? {
        Some((base, frontier, scratch)) => {
            let validation = crate::replay_parity::validate_replay_parity_for_cached_gate(
                base,
                Some(frontier),
                scratch,
                &mut probe.scratch_mutated,
                update,
            )?;
            if let Some(after) = validation.rebuilt_scratch.as_ref().or(scratch) {
                after.check_format_two_roots()?;
            }
            let (seq, record_facts) = append_validated_and_index_update(
                conn,
                key,
                marker.content_kind,
                base,
                None,
                update,
                sha,
                index_frontmatter,
                actor_origin_id,
                attribution,
                None,
                local_edit,
                now_ms,
            )?;
            probe.candidate = Some(validation.candidate);
            probe.rebuilt_scratch = validation.rebuilt_scratch;
            probe.served = Some(ServedGateBase {
                source: GateBaseSource::Hit,
                observed: marker.clone(),
            });
            (seq, record_facts)
        }
        None => {
            let base = load_doc_in(conn, key)?;
            let validation = crate::replay_parity::validate_replay_parity_for_cached_gate(
                &base,
                None,
                None,
                &mut probe.scratch_mutated,
                update,
            )?;
            if let Some(after) = &validation.rebuilt_scratch {
                after.check_format_two_roots()?;
            }
            let (seq, record_facts) = append_validated_and_index_update(
                conn,
                key,
                marker.content_kind,
                &base,
                None,
                update,
                sha,
                index_frontmatter,
                actor_origin_id,
                attribution,
                None,
                local_edit,
                now_ms,
            )?;
            probe.candidate = Some(validation.candidate);
            probe.rebuilt_scratch = validation.rebuilt_scratch;
            probe.served = Some(ServedGateBase {
                source: GateBaseSource::Rebuilt {
                    doc: base,
                    frontier: validation
                        .rebuilt_frontier
                        .expect("a cold cached-local gate rebuilds its frontier"),
                },
                observed: marker.clone(),
            });
            (seq, record_facts)
        }
    };
    Ok(AppendOutcome {
        settlement_requested,
        seq,
        deduped: false,
        emit_outbound: marker.regime == Regime::Replicated
            && marker.lineage_claim_status == LineageClaimStatus::Exact,
        record_facts,
    })
}

#[allow(clippy::too_many_arguments)]
fn finalize_local_append(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    outcome: TxnOutcome<AppendOutcome>,
    pending_after_append: Option<i64>,
    update: &[u8],
    update_sha: &str,
    probe: GateBaseProbe,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<TxnOutcome<AppendOutcome>, CollabError> {
    // This order is part of CACHE-VALID: advance or install against the append
    // commit first, then let a resulting fold re-base that entry.
    cache.finish_local_append(key, &outcome, update, update_sha, probe);
    self_bound_log(
        store,
        cache,
        key,
        &outcome,
        pending_after_append,
        faults,
        now_ms,
    )?;
    Ok(outcome)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn index_applied_frontmatter(
    conn: &Connection,
    key: &DocKey,
    content_kind: ContentKind,
    before_doc: &Ydoc,
    after_doc: &Ydoc,
    update: &[u8],
    author_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    history_source: Option<(&str, i64)>,
    recorded_at_ms: i64,
) -> Result<Option<dohc_engine_domain::CollectionRecordApplyFacts>, CollabError> {
    if content_kind != ContentKind::Richdoc {
        return Ok(None);
    }
    let before = before_doc.frontmatter_json();
    let after = after_doc.frontmatter_json();
    // A local update was authored against the live head, so nothing in it
    // can be resolved away: its authored pair IS the applied pair. Only a
    // synced update needs the lineage reconstruction. The seq-0 base is the
    // author's exact base only for an update authored directly against it;
    // for a later update the replay can fabricate `-> absent` entries, which
    // the resolved-away branch in the indexer refuses to journal.
    let (authored_before, authored_after) = if history_source.is_none() {
        (before.clone(), after.clone())
    } else {
        let authored_doc = lineage_base_doc(conn, key)?;
        let authored_before = authored_doc.frontmatter_json();
        authored_doc.apply(update)?;
        (authored_before, authored_doc.frontmatter_json())
    };
    dohc_engine_domain::index_collection_frontmatter_apply_in_tx(
        conn,
        &key.workspace_id,
        &key.version_id,
        &key.object_id,
        &before,
        &after,
        &authored_before,
        &authored_after,
        None,
        author_origin_id,
        attribution,
        history_source,
        recorded_at_ms,
    )
    .map_err(|error| CollabError::Corrupt {
        reason: format!("collection frontmatter index apply failed: {error}"),
    })
}

fn lineage_base_doc(conn: &Connection, key: &DocKey) -> Result<Ydoc, CollabError> {
    let bytes = conn
        .query_row(
            "SELECT b.bytes FROM ydoc_snapshots s \
             JOIN binary_blobs b ON b.sha256=s.snapshot_blob_sha256 \
             WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3 \
               AND s.up_to_seq=0",
            rusqlite::params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get::<_, Vec<u8>>(0),
        )
        .optional()
        .map_err(map_sql)?;
    let doc = Ydoc::wire();
    if let Some(bytes) = bytes {
        doc.apply(&bytes)?;
    }
    Ok(doc)
}

/// After a genuinely-new append, fold the log if it has grown past the default
/// threshold (self-bounding). A dedup or a crash does nothing. Compaction is
/// convergence-neutral for both regimes (it keeps a full-state snapshot; only a
/// local-only close prunes to nothing), so this is safe to run mid-session
/// regardless of regime.
pub(crate) fn self_bound_log(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    outcome: &TxnOutcome<AppendOutcome>,
    pending_after_append: Option<i64>,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<(), CollabError> {
    if let TxnOutcome::Committed(app) = outcome {
        if !app.deduped {
            let pending = pending_after_append.ok_or_else(|| CollabError::Corrupt {
                reason: "committed Y.Doc append is missing its pending count".to_owned(),
            })?;
            if below_threshold(pending, DEFAULT_COMPACTION_THRESHOLD) {
                return Ok(());
            }
            match maybe_compact(store, key, DEFAULT_COMPACTION_THRESHOLD, faults, now_ms) {
                Ok(TxnOutcome::Committed(CompactOutcome::Compacted {
                    up_to_seq,
                    snapshot_sha,
                    ..
                })) => cache.note_compacted(store, key, up_to_seq, &snapshot_sha),
                Ok(TxnOutcome::Committed(CompactOutcome::Skipped { .. })) => {}
                // The fold may or may not be durable; the cached entry's
                // tuple can no longer be trusted to describe it. Fail safe.
                Ok(TxnOutcome::Crashed { .. }) => cache.remove(key),
                Err(error) => eprintln!("engine: Y.Doc compaction deferred: {}", error.code()),
            }
        }
    }
    Ok(())
}

/// Fold the log once a committed append brings it to the default threshold.
/// The fold runs in its own transaction, so a failure leaves the committed
/// append and its result intact. The engine logs the failure, and the next
/// append that reaches the threshold tries again.
pub fn compact_after_commit(
    store: &mut EngineStore,
    key: &DocKey,
    faults: &dyn FaultInjector,
    now_ms: i64,
) {
    if let Err(error) = maybe_compact(store, key, DEFAULT_COMPACTION_THRESHOLD, faults, now_ms) {
        eprintln!("engine: Y.Doc update committed; compaction will retry: {error}");
    }
}

// Below `threshold` (or nothing pending) means compaction cannot fire.
// Shared by `maybe_compact`'s cheap pre-check and its authoritative check so
// the two can never drift apart.
fn below_threshold(pending: i64, threshold: u32) -> bool {
    pending < i64::from(threshold) || pending <= 0
}

/// Fold the update log into a fresh full-state snapshot once the pending count
/// reaches `threshold`, prune the folded updates and superseded nonzero
/// snapshots, and advance `head_snapshot_seq`. Seq 0 remains as the permanent
/// base-claim proof. This costs at most one constant row. Convergence-neutral:
/// the new snapshot is a full-state re-encode, so a reconstruct from it yields
/// the same converged content as the un-compacted log. Below threshold this is
/// a no-op.
///
/// `threshold` of 0 forces a compaction, except for a pristine replicated seed.
pub fn maybe_compact(
    store: &mut EngineStore,
    key: &DocKey,
    threshold: u32,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<TxnOutcome<CompactOutcome>, CollabError> {
    // A stale cheap read only ever costs an extra full reconstruction below,
    // never a wrong compaction. Forced compaction (`threshold == 0`, used by
    // replicated/persisted close) never takes this shortcut: it must always
    // reach `load_persisted`'s torn-lineage and blob-integrity checks, even
    // when nothing is pending, so a corrupt or missing snapshot at close
    // surfaces as `Corrupt` instead of a falsely clean `Skipped { 0 }`.
    let marker = read_marker(store, key)?.ok_or(CollabError::NoMarker)?;
    let cheap_pending = marker.head_update_seq - marker.head_snapshot_seq;
    if threshold > 0 && below_threshold(cheap_pending, threshold) {
        return Ok(TxnOutcome::Committed(CompactOutcome::Skipped {
            pending: cheap_pending,
        }));
    }

    let persisted = match load_persisted(store, key)? {
        Some(p) => p,
        None => return Err(CollabError::NoMarker),
    };
    let pending = persisted.marker.head_update_seq - persisted.marker.head_snapshot_seq;
    if below_threshold(pending, threshold) {
        return Ok(TxnOutcome::Committed(CompactOutcome::Skipped { pending }));
    }
    if persisted.doc.has_missing_updates() {
        return Ok(TxnOutcome::Committed(CompactOutcome::Skipped { pending }));
    }
    // Keep the seed witness across closes so an unedited reopen can prove
    // the file already holds its content, even when projection normalizes it.
    if persisted.marker.regime == Regime::Replicated
        && persisted.marker.head_update_seq == 1
        && persisted.marker.head_snapshot_seq == 0
        && read_pristine_seed_lineage_source(store, key)?.is_some()
    {
        return Ok(TxnOutcome::Committed(CompactOutcome::Skipped { pending }));
    }

    // Encode the full-state snapshot + its state vector from the reconstructed
    // doc (read phase). Single writer per store ⇒ the head cannot advance
    // between this reconstruct and the write below.
    let snapshot_bytes = persisted.doc.encode_full_state();
    let sv_bytes = persisted.doc.encode_state_vector();
    let up_to = persisted.up_to_seq;

    store.write_with(faults, |tx| {
        write_head_snapshot_in_tx(tx, key, up_to, &snapshot_bytes, &sv_bytes, now_ms)
    })
}

/// Write `snapshot_bytes` as the full-state snapshot at `up_to`, the marker's
/// head, fold the authors through it, and prune the updates and nonzero
/// snapshots it supersedes. Compaction writes the replayed log. A release
/// that returns the Y.Doc to its accepted state writes that state.
pub(crate) fn write_head_snapshot_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    up_to: i64,
    snapshot_bytes: &[u8],
    sv_bytes: &[u8],
    now_ms: i64,
) -> Result<CompactOutcome, CollabError> {
    let snapshot_sha = put_binary_blob(tx, snapshot_bytes)?;
    let sv_sha = put_binary_blob(tx, sv_bytes)?;
    tx.execute(
        "INSERT INTO ydoc_snapshots \
         (workspace_id, version_id, object_id, up_to_seq, \
          snapshot_blob_sha256, state_vector_blob_sha256, recorded_at_ms) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) \
         ON CONFLICT(workspace_id, version_id, object_id, up_to_seq) DO UPDATE SET \
           snapshot_blob_sha256 = excluded.snapshot_blob_sha256, \
           state_vector_blob_sha256 = excluded.state_vector_blob_sha256, \
           recorded_at_ms = excluded.recorded_at_ms",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            up_to,
            snapshot_sha,
            sv_sha,
            now_ms,
        ],
    )
    .map_err(map_sql)?;
    crate::author_coverage::fold_in(tx, key, up_to)?;
    // Prune folded updates and superseded nonzero snapshots. Seq 0 proves
    // the exact base identity and state vector during successor replay.
    let pruned = tx
        .execute(
            "DELETE FROM ydoc_updates \
             WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 AND seq <= ?4",
            rusqlite::params![key.workspace_id, key.version_id, key.object_id, up_to],
        )
        .map_err(map_sql)?;
    tx.execute(
        "DELETE FROM ydoc_snapshots \
         WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 \
           AND up_to_seq > 0 AND up_to_seq < ?4",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id, up_to],
    )
    .map_err(map_sql)?;
    tx.execute(
        "UPDATE ydoc_docs SET head_snapshot_seq = ?4, updated_at_ms = ?5 \
         WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            up_to,
            now_ms
        ],
    )
    .map_err(map_sql)?;
    Ok(CompactOutcome::Compacted {
        up_to_seq: up_to,
        snapshot_sha,
        pruned_updates: pruned,
    })
}

/// Claim the single BASE snapshot for a replicated lineage (base-once). The base
/// bytes are a full-state re-encode of the document after its initial artifact
/// seed. Re-checks the lineage claim inside the transaction so a cross-process
/// first-open race resolves to exactly one base: the loser observes the winner's
/// base and returns [`ClaimOutcome::Resumed`] (emitting no second base).
pub fn claim_base(
    store: &mut EngineStore,
    key: &DocKey,
    content_kind: ContentKind,
    base_bytes: &[u8],
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<TxnOutcome<ClaimOutcome>, CollabError> {
    let base = IncomingBase::new(base_bytes);
    store.write_with(faults, |tx| {
        claim_base_in_tx(tx, key, content_kind, &base, now_ms)
    })
}

/// Claim or arbitrate a base observed at an authenticated relay coordinate.
/// Lower relay position wins.
pub fn claim_base_at_relay(
    store: &mut EngineStore,
    key: &DocKey,
    content_kind: ContentKind,
    base_bytes: &[u8],
    coordinate: &BaseRelayCoordinate,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<TxnOutcome<ClaimOutcome>, CollabError> {
    let base = IncomingBase::new(base_bytes);
    store.write_with(faults, |tx| {
        claim_base_at_relay_in_tx(tx, key, content_kind, &base, coordinate, now_ms)
    })
}

/// Transaction-composable form of [`claim_base`] for callers that must claim
/// a REMOTE base atomically with the imported coordinate's admission and ack
/// (a standalone claim before admission would persist a marker for an
/// envelope the sequence/divergence checks then reject).
pub fn claim_base_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    content_kind: ContentKind,
    base: &IncomingBase<'_>,
    now_ms: i64,
) -> Result<ClaimOutcome, CollabError> {
    claim_base_with_coordinate_in_tx(tx, key, content_kind, base, None, now_ms)
}

/// Transaction-composable form of [`claim_base_at_relay`].
pub fn claim_base_at_relay_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    content_kind: ContentKind,
    base: &IncomingBase<'_>,
    coordinate: &BaseRelayCoordinate,
    now_ms: i64,
) -> Result<ClaimOutcome, CollabError> {
    claim_base_with_coordinate_in_tx(tx, key, content_kind, base, Some(coordinate), now_ms)
}

fn claim_base_with_coordinate_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    content_kind: ContentKind,
    base: &IncomingBase<'_>,
    coordinate: Option<&BaseRelayCoordinate>,
    now_ms: i64,
) -> Result<ClaimOutcome, CollabError> {
    crate::live_update_application::require_restore_open(tx, key)?;
    let base_bytes = base.bytes;
    let incoming_claim_id = crate::hex_sha256(base_bytes);
    (|| {
        tx.execute(
            "INSERT INTO ydoc_docs \
             (workspace_id, version_id, object_id, content_kind, regime, \
              head_update_seq, head_snapshot_seq, lineage_claim_status, updated_at_ms) \
             VALUES (?1, ?2, ?3, ?4, 'replicated', 0, 0, 'unclaimed', ?5) \
             ON CONFLICT(workspace_id, version_id, object_id) DO UPDATE SET \
               regime = CASE WHEN lineage_claim_status='unclaimed' \
                             THEN 'replicated' ELSE regime END, \
               content_kind = CASE WHEN lineage_claim_status='unclaimed' \
                                   THEN excluded.content_kind ELSE content_kind END, \
               updated_at_ms = CASE WHEN lineage_claim_status='unclaimed' \
                                    THEN excluded.updated_at_ms ELSE updated_at_ms END",
            rusqlite::params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                content_kind.as_str(),
                now_ms,
            ],
        )
        .map_err(map_sql)?;

        let marker = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
        match marker.lineage_claim_status {
            LineageClaimStatus::Unclaimed => {}
            LineageClaimStatus::Exact => {
                return match marker.lineage_claim_id.clone() {
                    Some(stored) if stored == incoming_claim_id => {
                        if let Some(coordinate) = coordinate {
                            record_base_coordinate_in_tx(
                                tx,
                                BaseCoordinateRecord {
                                    key,
                                    lineage_claim_id: &incoming_claim_id,
                                    origin_id: &coordinate.origin_id,
                                    origin_seq: coordinate.origin_seq,
                                    relay_seq: Some(coordinate.relay_seq),
                                    now_ms,
                                },
                            )?;
                        }
                        Ok(ClaimOutcome::Resumed)
                    }
                    Some(stored) => {
                        let Some(coordinate) = coordinate else {
                            return Err(CollabError::BaseStateDiverged);
                        };
                        let local_relay_seq = match marker.base_relay_seq {
                            Some(relay_seq) => relay_seq,
                            None if marker.base_relay_confirmed_absent => {
                                replace_base_snapshot(
                                    tx,
                                    BaseSnapshotReplacement {
                                        key,
                                        content_kind,
                                        base,
                                        coordinate,
                                        incoming_claim_id: &incoming_claim_id,
                                        now_ms,
                                    },
                                )?;
                                let winner =
                                    read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
                                return Ok(ClaimOutcome::Replaced {
                                    losing_lineage_claim_id: stored,
                                    winner,
                                });
                            }
                            None => return Err(CollabError::BaseRelaySequencePending),
                        };
                        if coordinate.relay_seq == local_relay_seq {
                            return Err(CollabError::BaseRelaySequenceCollision {
                                relay_seq: coordinate.relay_seq,
                            });
                        }
                        if coordinate.relay_seq > local_relay_seq {
                            return Ok(ClaimOutcome::AlreadyWon { winner: marker });
                        }
                        replace_base_snapshot(
                            tx,
                            BaseSnapshotReplacement {
                                key,
                                content_kind,
                                base,
                                coordinate,
                                incoming_claim_id: &incoming_claim_id,
                                now_ms,
                            },
                        )?;
                        let winner = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
                        Ok(ClaimOutcome::Replaced {
                            losing_lineage_claim_id: stored,
                            winner,
                        })
                    }
                    None => Err(CollabError::Corrupt {
                        reason: "exact Y.Doc lineage claim is missing its claim id".to_owned(),
                    }),
                };
            }
        }

        let state_vector = base.doc()?.encode_state_vector();
        let base_sha = put_binary_blob_with_sha(tx, base_bytes, &incoming_claim_id)?;
        let sv_sha = put_binary_blob(tx, &state_vector)?;
        // Seq 0 is the base snapshot. INSERT makes the primary key reject a
        // second base.
        tx.execute(
            "INSERT INTO ydoc_snapshots \
             (workspace_id, version_id, object_id, up_to_seq, \
              snapshot_blob_sha256, state_vector_blob_sha256, recorded_at_ms) \
             VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6)",
            rusqlite::params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                base_sha,
                sv_sha,
                now_ms,
            ],
        )
        .map_err(map_sql)?;
        tx.execute(
            "UPDATE ydoc_docs SET lineage_claim_status='exact', \
             lineage_claim_id=?4, lineage_parent_claim_id=NULL, lineage_epoch_tag=NULL, \
             base_origin_id=?5,base_origin_seq=?6,base_relay_seq=?7, \
             base_relay_confirmed_absent=0,updated_at_ms=?8 \
             WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
            rusqlite::params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                incoming_claim_id,
                coordinate.map(|value| value.origin_id.as_str()),
                coordinate.map(|value| value.origin_seq),
                coordinate.map(|value| value.relay_seq),
                now_ms
            ],
        )
        .map_err(map_sql)?;
        Ok(ClaimOutcome::Claimed {
            base_snapshot_sha: base_sha,
        })
    })()
}

/// Persist an exact base origin and, when supplied, its authenticated relay
/// position. The claim id must still be active in this transaction.
pub fn record_base_coordinate_in_tx(
    tx: &Transaction<'_>,
    record: BaseCoordinateRecord<'_>,
) -> Result<(), CollabError> {
    let BaseCoordinateRecord {
        key,
        lineage_claim_id,
        origin_id,
        origin_seq,
        relay_seq,
        now_ms,
    } = record;
    if origin_id.is_empty()
        || origin_id.len() > dohc_engine_storage::MAX_IDENTIFIER_BYTES
        || origin_id.bytes().any(|byte| byte.is_ascii_control())
        || origin_seq < 0
        || relay_seq.is_some_and(|value| value < 0)
    {
        return Err(CollabError::InvalidIdentifier {
            reason: "base relay coordinates must be bounded and nonnegative".to_owned(),
        });
    }
    let marker = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
    if marker.lineage_claim_id.as_deref() != Some(lineage_claim_id) {
        return Err(CollabError::LineageWriteStale {
            expected: Some(lineage_claim_id.to_owned()),
            observed: marker.lineage_claim_id,
        });
    }
    let replace = marker.base_origin_id.is_none()
        || marker.base_origin_seq.is_none()
        || matches!((relay_seq, marker.base_relay_seq), (Some(new), Some(old)) if new < old)
        || matches!((relay_seq, marker.base_relay_seq), (Some(_), None));
    if replace {
        tx.execute(
            "UPDATE ydoc_docs SET base_origin_id=?4,base_origin_seq=?5, \
             base_relay_seq=COALESCE(?6,base_relay_seq), \
             base_relay_confirmed_absent=CASE WHEN ?6 IS NULL \
               THEN base_relay_confirmed_absent ELSE 0 END,updated_at_ms=?7 \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            rusqlite::params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                origin_id,
                origin_seq,
                relay_seq,
                now_ms,
            ],
        )
        .map_err(map_sql)?;
    }
    Ok(())
}

/// Mark a stored exact coordinate as authoritatively absent at the relay.
pub fn mark_base_coordinate_absent_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    lineage_claim_id: &str,
    origin_id: &str,
    origin_seq: i64,
    now_ms: i64,
) -> Result<(), CollabError> {
    let changed = tx
        .execute(
            "UPDATE ydoc_docs SET base_relay_confirmed_absent=1,updated_at_ms=?7 \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
               AND lineage_claim_id=?4 AND base_origin_id=?5 AND base_origin_seq=?6 \
               AND base_relay_seq IS NULL",
            rusqlite::params![
                key.workspace_id,
                key.version_id,
                key.object_id,
                lineage_claim_id,
                origin_id,
                origin_seq,
                now_ms,
            ],
        )
        .map_err(map_sql)?;
    if changed != 1 {
        return Err(CollabError::BaseStateDiverged);
    }
    Ok(())
}

struct BaseSnapshotReplacement<'a> {
    key: &'a DocKey,
    content_kind: ContentKind,
    base: &'a IncomingBase<'a>,
    coordinate: &'a BaseRelayCoordinate,
    incoming_claim_id: &'a str,
    now_ms: i64,
}

fn replace_base_snapshot(
    tx: &Transaction<'_>,
    replacement: BaseSnapshotReplacement<'_>,
) -> Result<(), CollabError> {
    let BaseSnapshotReplacement {
        key,
        content_kind,
        base,
        coordinate,
        incoming_claim_id,
        now_ms,
    } = replacement;
    let state_vector = base.doc()?.encode_state_vector();
    crate::author_coverage::reset_in(tx, key, false)?;
    tx.execute(
        "DELETE FROM ydoc_updates WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id],
    )
    .map_err(map_sql)?;
    tx.execute(
        "DELETE FROM ydoc_snapshots WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id],
    )
    .map_err(map_sql)?;
    let base_sha = put_binary_blob_with_sha(tx, base.bytes, incoming_claim_id)?;
    let sv_sha = put_binary_blob(tx, &state_vector)?;
    tx.execute(
        "INSERT INTO ydoc_snapshots (workspace_id,version_id,object_id,up_to_seq, \
         snapshot_blob_sha256,state_vector_blob_sha256,recorded_at_ms) \
         VALUES (?1,?2,?3,0,?4,?5,?6)",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            base_sha,
            sv_sha,
            now_ms,
        ],
    )
    .map_err(map_sql)?;
    tx.execute(
        "UPDATE ydoc_docs SET content_kind=?4,regime='replicated',head_update_seq=0, \
         head_snapshot_seq=0,last_settled_sha=NULL,settled_update_seq=NULL, \
         seed_source_sha256=NULL, \
         lineage_claim_status='exact', \
         lineage_claim_id=?5,lineage_parent_claim_id=NULL,lineage_epoch_tag=NULL, \
         base_origin_id=?6,base_origin_seq=?7,base_relay_seq=?8, \
         base_relay_confirmed_absent=0,updated_at_ms=?9 \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            content_kind.as_str(),
            incoming_claim_id,
            coordinate.origin_id,
            coordinate.origin_seq,
            coordinate.relay_seq,
            now_ms,
        ],
    )
    .map_err(map_sql)?;
    Ok(())
}

/// Atomically archive an exact active predecessor and install a fresh
/// successor base. The claim and state-vector predicates are both checked in
/// the write transaction. A retry that finds the same successor is a strict
/// no-op.
#[derive(Debug, Clone, Copy)]
pub struct SuccessorReplacement<'a> {
    pub key: &'a DocKey,
    pub expected_predecessor_claim_id: &'a str,
    pub expected_predecessor_state_vector_sha256: &'a str,
    pub path: &'a str,
    pub successor: &'a SuccessorBase,
    /// The selected portable artifact for a scene successor. Scene Y.Docs keep
    /// asset references, not bytes, so validating the canonical artifact needs
    /// the exact text whose embedded files supply those bytes.
    pub scene_result: Option<&'a str>,
    pub author: SuccessorAuthor<'a>,
    pub now_ms: i64,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct SuccessorAuthor<'a> {
    pub origin_id: Option<&'a str>,
    pub attribution: Option<&'a ChangeAttribution>,
    pub source: Option<(&'a str, i64)>,
}

pub fn replace_lineage_with_successor(
    store: &mut EngineStore,
    replacement: SuccessorReplacement<'_>,
    faults: &dyn FaultInjector,
) -> Result<TxnOutcome<SuccessorInstallOutcome>, CollabError> {
    store.write_with(faults, |tx| {
        replace_lineage_with_successor_in_tx(tx, replacement)
    })
}

/// Transaction-composable form of [`replace_lineage_with_successor`].
/// The caller must write the successor's result snapshot in this transaction.
pub fn replace_lineage_with_successor_in_tx(
    tx: &Transaction<'_>,
    replacement: SuccessorReplacement<'_>,
) -> Result<SuccessorInstallOutcome, CollabError> {
    replace_reviewed_lineage_with_successor_in_tx(tx, replacement, None)
}

/// Install a reviewed successor while guarding the receiver's alternate lineage.
/// The successor retains its author's causal parent. The caller must establish
/// that the alternate lineage belongs to the same review and its visible edits are preserved.
/// It must also write the successor's result snapshot in this transaction.
pub fn replace_reviewed_lineage_with_successor_in_tx(
    tx: &Transaction<'_>,
    replacement: SuccessorReplacement<'_>,
    reviewed_local_predecessor: Option<(&str, &str)>,
) -> Result<SuccessorInstallOutcome, CollabError> {
    crate::live_update_application::require_restore_open(tx, replacement.key)?;
    let SuccessorReplacement {
        key,
        expected_predecessor_claim_id,
        expected_predecessor_state_vector_sha256,
        path,
        successor,
        scene_result,
        author,
        now_ms,
    } = replacement;
    let successor_doc = validate_successor_base(successor, scene_result)?;
    if successor.predecessor_state_vector_sha256 != expected_predecessor_state_vector_sha256 {
        return Err(CollabError::InvalidSuccessorBase {
            constraint: "predecessor state vector matches the successor CAS",
            expected: expected_predecessor_state_vector_sha256.to_owned(),
            observed: successor.predecessor_state_vector_sha256.clone(),
        });
    }
    let marker = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
    if marker.lineage_claim_status == LineageClaimStatus::Exact
        && marker.lineage_claim_id.as_deref() == Some(successor.lineage_claim_id.as_str())
    {
        if marker.lineage_parent_claim_id.as_deref() != Some(expected_predecessor_claim_id)
            || marker.lineage_epoch_tag.as_deref() != Some(successor.epoch_tag.as_str())
            || marker.content_kind != successor.content_kind
            || marker.path.as_deref() != Some(path)
        {
            return Err(CollabError::Corrupt {
                reason: "replayed Y.Doc successor metadata does not match the active lineage"
                    .to_owned(),
            });
        }
        let stored_base: Option<(String, String)> = tx
            .query_row(
                "SELECT snapshot_blob_sha256, state_vector_blob_sha256 \
                 FROM ydoc_snapshots \
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 \
                   AND up_to_seq=0",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(map_sql)?;
        let expected_state_vector_sha256 = crate::hex_sha256(&successor.state_vector);
        if stored_base.as_ref()
            != Some(&(
                successor.lineage_claim_id.clone(),
                expected_state_vector_sha256,
            ))
        {
            return Err(CollabError::Corrupt {
                reason: "replayed Y.Doc successor snapshot does not match its active claim"
                    .to_owned(),
            });
        }
        return Ok(SuccessorInstallOutcome::Replayed {
            successor_claim_id: successor.lineage_claim_id.clone(),
        });
    }
    let (local_claim, local_vector) = reviewed_local_predecessor.unwrap_or((
        expected_predecessor_claim_id,
        expected_predecessor_state_vector_sha256,
    ));
    let (marker, predecessor, predecessor_state_vector) = if reviewed_local_predecessor.is_some() {
        let marker = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
        if marker.lineage_claim_id.as_deref() != Some(local_claim) {
            return Err(CollabError::LineagePredecessorMismatch {
                expected: local_claim.to_owned(),
                observed: marker.lineage_claim_id,
            });
        }
        let doc = stored_read(load_doc_in(tx, key))?;
        let vector = doc.encode_state_vector();
        if crate::hex_sha256(&vector) != local_vector {
            return Err(CollabError::LineageStateVectorMismatch {
                expected: local_vector.to_owned(),
                observed: crate::hex_sha256(&vector),
            });
        }
        (marker, doc, vector)
    } else {
        let lineage = load_exact_active_lineage(tx, key, local_claim, local_vector);
        stored_read(lineage)?
    };
    let mut retained = vec![predecessor.encode_full_state()];
    if predecessor.has_pending_dependencies() {
        let mut statement = tx.prepare("SELECT b.bytes FROM ydoc_updates u JOIN binary_blobs b ON b.sha256=u.update_blob_sha256 \
        WHERE u.workspace_id=?1 AND u.version_id=?2 AND u.object_id=?3 ORDER BY u.seq").map_err(map_sql)?;
        retained.extend(
            statement
                .query_map(
                    rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                    |row| row.get::<_, Vec<u8>>(0),
                )
                .map_err(map_sql)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(map_sql)?,
        );
    }
    let predecessor_full_state = stored_read(crate::merge_updates(&retained))?;
    let predecessor_full_state_sha = put_binary_blob(tx, &predecessor_full_state)?;
    let predecessor_state_vector_sha = put_binary_blob(tx, &predecessor_state_vector)?;
    tx.execute(
        "INSERT INTO ydoc_inactive_lineages (workspace_id, version_id, object_id, \
         lineage_claim_id, parent_claim_id, disposition, content_kind, path, epoch_tag, \
         full_state_blob_sha256, state_vector_blob_sha256, recorded_at_ms, updated_at_ms,last_surfaced_projection_sha256) \
         VALUES (?1, ?2, ?3, ?4, ?5, 'superseded-predecessor', ?6, ?7, ?8, ?9, ?10, ?11, ?11, \
         (SELECT b.sha256 FROM blobs b JOIN ydoc_docs d ON d.last_settled_sha=b.sha256 \
          WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3))",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            local_claim,
            marker.lineage_parent_claim_id,
            marker.content_kind.as_str(),
            marker.path,
            marker.lineage_epoch_tag,
            predecessor_full_state_sha,
            predecessor_state_vector_sha,
            now_ms,
        ],
    )
    .map_err(map_sql)?;

    // `validate_successor_base` above verified the claim id equals
    // `hex_sha256(&successor.update)`, so it is this blob's content address.
    let successor_base_sha =
        put_binary_blob_with_sha(tx, &successor.update, &successor.lineage_claim_id)?;
    let successor_state_vector_sha = put_binary_blob(tx, &successor.state_vector)?;
    crate::author_coverage::reset_in(tx, key, false)?;
    tx.execute(
        "DELETE FROM ydoc_updates \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id],
    )
    .map_err(map_sql)?;
    tx.execute(
        "DELETE FROM ydoc_snapshots \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id],
    )
    .map_err(map_sql)?;
    tx.execute(
        "INSERT INTO ydoc_snapshots (workspace_id, version_id, object_id, up_to_seq, \
         snapshot_blob_sha256, state_vector_blob_sha256, recorded_at_ms) \
         VALUES (?1, ?2, ?3, 0, ?4, ?5, ?6)",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            successor_base_sha,
            successor_state_vector_sha,
            now_ms,
        ],
    )
    .map_err(map_sql)?;
    tx.execute(
        "UPDATE ydoc_docs SET content_kind=?4, regime='replicated', head_update_seq=0, \
         head_snapshot_seq=0, settled_update_seq=NULL, seed_source_sha256=NULL, \
         lineage_claim_status='exact', \
         lineage_claim_id=?5, lineage_parent_claim_id=?6, lineage_epoch_tag=?7, \
         path=?8, last_settled_sha=?9, updated_at_ms=?10 \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            successor.content_kind.as_str(),
            successor.lineage_claim_id,
            expected_predecessor_claim_id,
            successor.epoch_tag,
            path,
            successor.result_sha256,
            now_ms,
        ],
    )
    .map_err(map_sql)?;
    let record_facts = if successor.content_kind == ContentKind::Richdoc {
        index_successor_frontmatter(tx, key, &successor_doc.frontmatter_json(), author, now_ms)
            .map_err(|error| CollabError::Corrupt {
                reason: format!("collection successor index update failed: {error}"),
            })?
            .map(Box::new)
    } else {
        None
    };
    Ok(SuccessorInstallOutcome::Installed {
        predecessor_claim_id: expected_predecessor_claim_id.to_owned(),
        successor_claim_id: successor.lineage_claim_id.clone(),
        record_facts,
    })
}

fn stored_read<T>(read: Result<T, CollabError>) -> Result<T, CollabError> {
    read.map_err(|error| match error {
        CollabError::ReplayParityViolation { reason } => CollabError::Corrupt { reason },
        other => other,
    })
}

fn index_successor_frontmatter(
    tx: &Transaction<'_>,
    key: &DocKey,
    after: &serde_json::Value,
    author: SuccessorAuthor<'_>,
    now_ms: i64,
) -> Result<Option<dohc_engine_domain::CollectionRecordApplyFacts>, dohc_engine_domain::DomainError>
{
    let Some(before) =
        dohc_engine_domain::collections::indexed_collection_record_frontmatter_in_tx(
            tx,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
        )?
    else {
        return Ok(None);
    };
    dohc_engine_domain::index_collection_frontmatter_apply_in_tx(
        tx,
        &key.workspace_id,
        &key.version_id,
        &key.object_id,
        &before,
        after,
        &before,
        after,
        None,
        author.origin_id,
        author.attribution,
        author.source,
        now_ms,
    )
}

/// Keep an unclaimed lineage's state as an inactive lineage named by its full state, so a reset
/// that reseeds the note from its file never deletes the only copy of its edits.
pub fn set_aside_unclaimed_lineage_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    now_ms: i64,
) -> Result<(), CollabError> {
    let marker = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
    let doc = load_doc_in(tx, key)?;
    let full_state_sha256 = put_binary_blob(tx, &doc.encode_full_state())?;
    let state_vector_sha256 = put_binary_blob(tx, &doc.encode_state_vector())?;
    tx.execute(
        "INSERT OR IGNORE INTO ydoc_inactive_lineages (workspace_id, version_id, object_id, \
         lineage_claim_id, disposition, content_kind, path, full_state_blob_sha256, \
         state_vector_blob_sha256, recorded_at_ms, updated_at_ms) \
         VALUES (?1, ?2, ?3, ?4, 'superseded-predecessor', ?5, ?6, ?4, ?7, ?8, ?8)",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            full_state_sha256,
            marker.content_kind.as_str(),
            marker.path,
            state_vector_sha256,
            now_ms,
        ],
    )
    .map_err(map_sql)?;
    Ok(())
}

/// Archive an exact active lineage without installing a text successor.
///
/// Binary, moved-object, and absent reviewed outcomes cannot keep the active
/// text lineage. The compact inactive row retains its causal branch so a late
/// delta can be compared with the reviewed head instead of being dropped.
pub fn archive_active_lineage_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    expected_claim_id: &str,
    expected_state_vector_sha256: &str,
    last_surfaced_projection_sha256: Option<&str>,
    now_ms: i64,
) -> Result<(), CollabError> {
    crate::live_update_application::require_restore_open(tx, key)?;
    let (marker, doc, state_vector) =
        load_exact_active_lineage(tx, key, expected_claim_id, expected_state_vector_sha256)?;

    let full_state_sha256 = put_binary_blob(tx, &doc.encode_full_state())?;
    let state_vector_sha256 = put_binary_blob(tx, &state_vector)?;
    tx.execute(
        "INSERT INTO ydoc_inactive_lineages (workspace_id, version_id, object_id, \
         lineage_claim_id, parent_claim_id, disposition, content_kind, path, epoch_tag, \
         full_state_blob_sha256, state_vector_blob_sha256, \
         last_surfaced_state_vector_blob_sha256, last_surfaced_projection_sha256, \
         recorded_at_ms, updated_at_ms) \
         VALUES (?1, ?2, ?3, ?4, ?5, 'superseded-predecessor', ?6, ?7, ?8, \
                 ?9, ?10, ?10, ?11, ?12, ?12)",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            expected_claim_id,
            marker.lineage_parent_claim_id,
            marker.content_kind.as_str(),
            marker.path,
            marker.lineage_epoch_tag,
            full_state_sha256,
            state_vector_sha256,
            last_surfaced_projection_sha256,
            now_ms,
        ],
    )
    .map_err(map_sql)?;
    crate::author_coverage::reset_in(tx, key, false)?;
    let deleted = tx
        .execute(
            "DELETE FROM ydoc_docs \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            rusqlite::params![key.workspace_id, key.version_id, key.object_id],
        )
        .map_err(map_sql)?;
    if deleted != 1 {
        return Err(CollabError::Corrupt {
            reason: "archived Y.Doc lineage marker vanished during its transaction".to_owned(),
        });
    }
    // A base still waiting to learn its relay position belongs to the lineage
    // just archived, and no later lineage of this object may inherit it.
    tx.execute(
        "DELETE FROM ydoc_base_relay_candidates \
         WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id],
    )
    .map_err(map_sql)?;
    Ok(())
}

fn load_exact_active_lineage(
    tx: &Transaction<'_>,
    key: &DocKey,
    expected_claim_id: &str,
    expected_state_vector_sha256: &str,
) -> Result<(Marker, Ydoc, Vec<u8>), CollabError> {
    let marker = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
    if marker.lineage_claim_id.as_deref() != Some(expected_claim_id) {
        return Err(CollabError::LineagePredecessorMismatch {
            expected: expected_claim_id.to_owned(),
            observed: marker.lineage_claim_id,
        });
    }
    let deferred: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM ydoc_deferred_updates \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
            rusqlite::params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get(0),
        )
        .map_err(map_sql)?;
    if deferred {
        return Err(CollabError::LineageIncomplete {
            reason: "deferred Y.Doc coordinates are pending",
        });
    }
    let doc = load_doc_in(tx, key)?;
    if doc.has_pending_dependencies() {
        return Err(CollabError::LineageIncomplete {
            reason: "the active Y.Doc has pending dependencies",
        });
    }
    let state_vector = doc.encode_state_vector();
    let observed_state_vector_sha256 = crate::hex_sha256(&state_vector);
    if observed_state_vector_sha256 != expected_state_vector_sha256 {
        return Err(CollabError::LineageStateVectorMismatch {
            expected: expected_state_vector_sha256.to_owned(),
            observed: observed_state_vector_sha256,
        });
    }
    Ok((marker, doc, state_vector))
}

fn validate_successor_base(
    successor: &SuccessorBase,
    scene_result: Option<&str>,
) -> Result<Ydoc, CollabError> {
    let doc = IncomingBase::new(&successor.update).into_doc()?;
    let observed_claim = crate::hex_sha256(&successor.update);
    if observed_claim != successor.lineage_claim_id {
        return Err(CollabError::InvalidSuccessorBase {
            constraint: "lineage claim must equal the base blob SHA-256",
            expected: successor.lineage_claim_id.clone(),
            observed: observed_claim,
        });
    }
    if doc.has_pending_dependencies() {
        return Err(CollabError::InvalidSuccessorBase {
            constraint: "successor base must be dependency-complete",
            expected: "no pending dependencies".to_owned(),
            observed: "pending dependencies".to_owned(),
        });
    }
    let observed_epoch = doc
        .lineage_epoch_tag()
        .unwrap_or_else(|| "missing".to_owned());
    if observed_epoch != successor.epoch_tag {
        return Err(CollabError::InvalidSuccessorBase {
            constraint: "reserved lineage epoch tag",
            expected: successor.epoch_tag.clone(),
            observed: observed_epoch,
        });
    }
    let observed_state_vector = doc.encode_state_vector();
    if observed_state_vector != successor.state_vector {
        return Err(CollabError::InvalidSuccessorBase {
            constraint: "successor state vector",
            expected: crate::hex_sha256(&successor.state_vector),
            observed: crate::hex_sha256(&observed_state_vector),
        });
    }
    let projected = if successor.content_kind == ContentKind::Scene {
        let scene_result = scene_result.ok_or_else(|| CollabError::InvalidSuccessorBase {
            constraint: "scene successor portable artifact",
            expected: successor.result_sha256.clone(),
            observed: "missing".to_owned(),
        })?;
        let parsed = crate::scene::parse_portable_scene(scene_result).map_err(|error| {
            CollabError::InvalidSuccessorBase {
                constraint: "scene successor portable artifact",
                expected: successor.result_sha256.clone(),
                observed: error.to_string(),
            }
        })?;
        let folded = doc.fold_scene();
        for (id, file) in &parsed.files {
            let asset = folded
                .assets
                .get(id)
                .ok_or_else(|| CollabError::InvalidSuccessorBase {
                    constraint: "scene successor asset digest",
                    expected: "a durable asset record".to_owned(),
                    observed: "missing".to_owned(),
                })?;
            let observed = crate::hex_sha256(&file.bytes);
            if observed != asset.sha256 {
                return Err(CollabError::InvalidSuccessorBase {
                    constraint: "scene successor asset digest",
                    expected: asset.sha256.clone(),
                    observed,
                });
            }
        }
        let asset_bytes = parsed
            .files
            .into_iter()
            .map(|(id, file)| (id, file.bytes))
            .collect();
        folded.portable_json_with_asset_bytes(&asset_bytes)?
    } else {
        let projection = doc.project(successor.content_kind)?.content;
        if successor.content_kind == ContentKind::Richdoc {
            let result = doc
                .markdown_source_reference()
                .and_then(|reference| doc.markdown_source(&reference));
            // The same transaction installs this result as last_settled_sha.
            // Matching digests alone cannot prove that source rebuilds the doc.
            doc.settled_markdown_source(&projection, || Ok::<_, CollabError>(result))?
                .unwrap_or(projection)
        } else {
            projection
        }
    };
    let observed_result = crate::hex_sha256(projected.as_bytes());
    if observed_result != successor.result_sha256 {
        return Err(CollabError::InvalidSuccessorBase {
            constraint: "successor canonical result",
            expected: successor.result_sha256.clone(),
            observed: observed_result,
        });
    }
    Ok(doc)
}

/// A bounded replay cache borrowed from one transaction, never retained by its writer.
pub(crate) struct TransactionDocCache<'tx, 'conn> {
    tx: &'tx Transaction<'conn>,
    docs: WriterDocCache,
    missing_after_append: std::collections::HashMap<DocKey, bool>,
}

impl<'tx, 'conn> TransactionDocCache<'tx, 'conn> {
    pub(crate) fn new(tx: &'tx Transaction<'conn>) -> Self {
        Self {
            tx,
            docs: WriterDocCache::new(),
            missing_after_append: std::collections::HashMap::new(),
        }
    }

    pub(crate) fn append(
        &mut self,
        key: &DocKey,
        update: &[u8],
        now_ms: i64,
    ) -> Result<AppendOutcome, CollabError> {
        validate_update_bytes(update)?;
        let marker = read_marker_in(self.tx, key)?.ok_or(CollabError::NoMarker)?;
        let sha = crate::hex_sha256(update);
        let mut probe = GateBaseProbe::default();
        let mut append = append_local_update_cached(
            self.tx, key, &marker, update, &sha, false, None, None, true, now_ms, false,
            &self.docs, &mut probe,
        )?;
        append.emit_outbound = false;
        probe.capture_commit(self.tx, key);
        // Only this transaction's private cache advances before commit.
        // Rollback discards every entry.
        self.docs.finish_local_append(
            key,
            &TxnOutcome::Committed(append.clone()),
            update,
            &sha,
            probe,
        );
        if !append.deduped {
            match self.docs.missing_updates_after_append(key) {
                Some(missing) => {
                    self.missing_after_append.insert(key.clone(), missing);
                }
                None => {
                    self.missing_after_append.remove(key);
                }
            }
        }
        Ok(append)
    }

    pub(crate) fn has_missing_updates(&self, key: &DocKey) -> Result<bool, CollabError> {
        match self.missing_after_append.get(key) {
            Some(missing) => Ok(*missing),
            // Dedupe-only documents and removed entries need a page-end read.
            None => self.read_missing_updates(key),
        }
    }

    fn read_missing_updates(&self, key: &DocKey) -> Result<bool, CollabError> {
        Ok(match self.docs.doc_for_consumer(self.tx, key)? {
            Some(doc) => doc.has_missing_updates(),
            None => load_doc_in(self.tx, key)?.has_missing_updates(),
        })
    }
}

/// Append one locally-produced update inside the caller's transaction — the
/// transaction-composable core of [`record_local_update`]. Validates the
/// bytes, content-dedupes, runs the replay-parity gate, and advances the
/// head.
pub fn record_update_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    update: &[u8],
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    now_ms: i64,
) -> Result<AppendOutcome, CollabError> {
    require_ordinary_local_write(tx, key)?;
    record_authorized_update_in_tx(
        tx,
        key,
        update,
        true,
        actor_origin_id,
        attribution,
        false,
        now_ms,
    )
}

fn require_ordinary_local_write(tx: &Transaction<'_>, key: &DocKey) -> Result<(), CollabError> {
    crate::owner_outbox::draft::require_ordinary_write(tx, key)?;
    crate::live_update_application::require_restore_open(tx, key)?;
    if crate::owner_outbox::has_adopted_owner_in(tx, key)? {
        return Err(CollabError::OwnerOutboxFrozen);
    }
    Ok(())
}

pub(crate) type CreditedUpdate = ((Option<String>, Option<ChangeAttribution>), Vec<u8>);

/// Append a release burst with one log reconstruction and a resident replay
/// gate. Each update keeps its own bytes, credit and journal row; a release
/// passes one update per run of same-credit edits.
pub(crate) fn record_credited_updates_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    updates: &[CreditedUpdate],
    now_ms: i64,
    mut post_append: impl FnMut(
        &Transaction<'_>,
        &[u8],
        Option<&str>,
        Option<&ChangeAttribution>,
        &mut AppendOutcome,
    ) -> Result<(), CollabError>,
) -> Result<Vec<dohc_engine_domain::CollectionRecordApplyFacts>, CollabError> {
    crate::owner_outbox::draft::require_ordinary_write(tx, key)?;
    crate::live_update_application::require_restore_open(tx, key)?;
    if crate::owner_outbox::has_adopted_owner_in(tx, key)? {
        return Err(CollabError::OwnerOutboxFrozen);
    }
    let marker = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
    let doc = load_doc_in(tx, key)?;
    let entries: Vec<_> = updates.iter().map(|(_, bytes)| bytes.clone()).collect();
    let validated =
        crate::replay_parity::replay_validated_batch(&doc.encode_full_state(), &entries, true)?;
    for outcome in validated.outcomes {
        outcome?;
    }
    let validated_state = validated
        .doc
        .encode_full_state_bounded(crate::limits::MAX_YDOC_UPDATE_BYTES)
        .ok_or_else(|| CollabError::Corrupt {
            reason: "release exceeds document limit".into(),
        })?;
    let settlement_requested = crate::author_coverage::check_batch_admission_in(
        tx,
        key,
        updates
            .iter()
            .map(|((actor, attribution), _)| (actor.as_deref(), attribution.as_ref())),
    )?;
    let indexed = marker.content_kind == ContentKind::Richdoc
        && dohc_engine_domain::is_collection_record_bound_in_tx(
            tx,
            &key.workspace_id,
            &key.version_id,
            &key.object_id,
        )
        .map_err(|error| CollabError::Corrupt {
            reason: error.to_string(),
        })?;
    let mut facts = Vec::new();
    for ((actor, attribution), update) in updates {
        if let Some(actor) = actor {
            crate::validate_actor_origin_id(actor)?;
        }
        validate_attribution(attribution.as_ref())?;
        let before = indexed.then(|| doc.frontmatter_json());
        doc.apply(update)?;
        let sha = crate::hex_sha256(update);
        if blob_seq_in_log(tx, key, &sha, update)?.is_some() {
            continue;
        }
        put_binary_blob_with_sha(tx, update, &sha)?;
        let seq = append_row(
            tx,
            key,
            &sha,
            actor.as_deref(),
            attribution.as_ref(),
            true,
            now_ms,
        )?;
        let record_facts = if let Some(before) = before {
            let after = doc.frontmatter_json();
            dohc_engine_domain::index_released_collection_frontmatter_in_tx(
                tx,
                &key.workspace_id,
                &key.version_id,
                &key.object_id,
                &before,
                &after,
                actor.as_deref(),
                attribution.as_ref(),
                &crate::owner_outbox::queued_history_source(&sha),
                now_ms,
            )
            .map_err(|error| CollabError::Corrupt {
                reason: error.to_string(),
            })?
        } else {
            None
        };
        let mut outcome = AppendOutcome {
            settlement_requested,
            seq,
            deduped: false,
            emit_outbound: marker.regime == Regime::Replicated
                && marker.lineage_claim_status == LineageClaimStatus::Exact,
            record_facts,
        };
        post_append(
            tx,
            update,
            actor.as_deref(),
            attribution.as_ref(),
            &mut outcome,
        )?;
        if let Some(record_facts) = outcome.record_facts {
            facts.push(record_facts);
        }
    }
    if doc.encode_full_state() != validated_state {
        return Err(CollabError::Corrupt {
            reason: "release replay differs from validated state".into(),
        });
    }
    Ok(facts)
}

/// One received update a lineage replays: its author credit and bytes.
pub type LoggedUpdate = (Option<String>, Option<ChangeAttribution>, Vec<u8>);

/// Where a reinstalled lineage's base came from.
pub enum LoggedBaseOrigin {
    /// A base update this machine logged.
    Update { origin_id: String, origin_seq: i64 },
    /// The successor a logged resolution installed over `parent_claim_id`.
    Successor { parent_claim_id: String },
}

/// Install a lineage this machine retired again, from its base and the
/// updates it received for it. The caller has replayed `updates` over `base`
/// and found every dependency met. Fails unless the base claims an absent
/// marker.
pub fn reinstall_lineage_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    content_kind: ContentKind,
    base: &[u8],
    base_origin: &LoggedBaseOrigin,
    updates: &[LoggedUpdate],
    now_ms: i64,
) -> Result<(), CollabError> {
    let doc = Ydoc::wire();
    doc.apply(base)?;
    let base = IncomingBase::stored(base, doc);
    let claim = claim_base_in_tx(tx, key, content_kind, &base, now_ms)?;
    let doc = base.doc()?;
    let ClaimOutcome::Claimed { base_snapshot_sha } = claim else {
        return Err(CollabError::Corrupt {
            reason: "a retired Y.Doc lineage is already active".into(),
        });
    };
    match base_origin {
        LoggedBaseOrigin::Update {
            origin_id,
            origin_seq,
        } => record_base_coordinate_in_tx(
            tx,
            BaseCoordinateRecord {
                key,
                lineage_claim_id: &base_snapshot_sha,
                origin_id,
                origin_seq: *origin_seq,
                relay_seq: None,
                now_ms,
            },
        )?,
        LoggedBaseOrigin::Successor { parent_claim_id } => {
            tx.execute(
                "UPDATE ydoc_docs SET lineage_parent_claim_id=?4, lineage_epoch_tag=?5 \
                 WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
                rusqlite::params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    parent_claim_id,
                    doc.lineage_epoch_tag(),
                ],
            )
            .map_err(map_sql)?;
        }
    }
    append_logged_updates_in_tx(tx, key, updates, now_ms)
}

/// Append updates received for `key`'s active lineage, skipping any it has
/// already logged. The caller has replayed them over that lineage.
fn append_logged_updates_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    updates: &[LoggedUpdate],
    now_ms: i64,
) -> Result<(), CollabError> {
    for (actor, attribution, update) in updates {
        validate_update_bytes(update)?;
        if let Some(actor) = actor {
            crate::validate_actor_origin_id(actor)?;
        }
        validate_attribution(attribution.as_ref())?;
        let sha = crate::hex_sha256(update);
        if blob_seq_in_log(tx, key, &sha, update)?.is_some() {
            continue;
        }
        put_binary_blob_with_sha(tx, update, &sha)?;
        append_row(
            tx,
            key,
            &sha,
            actor.as_deref(),
            attribution.as_ref(),
            false,
            now_ms,
        )?;
    }
    Ok(())
}

/// The receipt application owner has checked its full binding in this transaction.
/// `authors_admitted` skips native admission when accepted snapshot coverage owns it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn record_authorized_update_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    update: &[u8],
    index_frontmatter: bool,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    authors_admitted: bool,
    now_ms: i64,
) -> Result<AppendOutcome, CollabError> {
    record_merged_update_in_tx(
        tx,
        key,
        update,
        index_frontmatter,
        actor_origin_id,
        attribution,
        authors_admitted,
        None,
        now_ms,
    )
}

/// A live change from someone else, not this engine's own draft. Its merge
/// keeps, as local History, text it removed that its author never saw.
#[derive(Debug, Clone, Copy)]
pub(crate) struct FromElsewhere<'a> {
    /// Moment author JSON for the change, when this engine knows who made it.
    pub(crate) author_json: Option<&'a str>,
}

/// [`record_authorized_update_in_tx`], for a change `elsewhere` made.
#[allow(clippy::too_many_arguments)]
pub(crate) fn record_merged_update_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    update: &[u8],
    index_frontmatter: bool,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    authors_admitted: bool,
    elsewhere: Option<FromElsewhere<'_>>,
    now_ms: i64,
) -> Result<AppendOutcome, CollabError> {
    validate_update_bytes(update)?;
    let marker = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
    let sha = crate::hex_sha256(update);
    append_local_update(
        tx,
        key,
        &marker,
        update,
        &sha,
        index_frontmatter,
        actor_origin_id,
        attribution,
        authors_admitted,
        elsewhere,
        now_ms,
    )
}

/// Keep text a merge removed unseen as a History record on this engine only.
/// The record names the change's author only when the change deleted the line;
/// text that arrived inside a line an earlier change deleted names nobody.
/// A note with no saved file yet has nowhere to keep it.
fn keep_removed_text_in(
    conn: &Connection,
    key: &DocKey,
    update_sha: &str,
    removed: &crate::ydoc::RemovedText,
    elsewhere: FromElsewhere<'_>,
    now_ms: i64,
) -> Result<(), CollabError> {
    let domain = |error: dohc_engine_domain::DomainError| CollabError::Corrupt {
        reason: format!("merge removal record failed: {error}"),
    };
    let saved = match dohc_engine_domain::store::recovery_snapshot_in(
        conn,
        &key.workspace_id,
        &key.version_id,
        &key.object_id,
    ) {
        Ok(Some(saved)) => saved,
        Ok(None) | Err(dohc_engine_domain::DomainError::BinaryHeadNotText) => return Ok(()),
        Err(error) => return Err(domain(error)),
    };
    let identity = format!(
        "{}\0{}\0{}\0{update_sha}",
        key.workspace_id, key.version_id, key.object_id
    );
    let moment_id = format!(
        "moment-merge-removal-{}",
        crate::hex_sha256(identity.as_bytes())
    );
    dohc_engine_domain::record_merge_removal_in(
        conn,
        &key.workspace_id,
        &saved,
        &removed.text,
        &moment_id,
        elsewhere.author_json.filter(|_| removed.deleted_by_change),
        now_ms,
    )
    .map_err(domain)?;
    Ok(())
}

/// Give an unclaimed rich document the schema version it lacks, in the
/// caller's claim transaction, so the first version it claims passes public
/// validation. Nothing seeds a New page note, and its editor writes
/// the first update without the version.
///
/// `false` means an owner binding or a restore holds the document, so the
/// write would be refused and the caller does not claim it. A document that
/// needs no write, or that is missing updates, answers `true` without one.
pub fn add_missing_schema_version_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    now_ms: i64,
) -> Result<bool, CollabError> {
    let marker = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
    if marker.content_kind != ContentKind::Richdoc
        || marker.lineage_claim_status.has_claimed_base()
        || (marker.head_update_seq == 0 && marker.head_snapshot_seq == 0)
    {
        return Ok(true);
    }
    let doc = load_doc_in(tx, key)?;
    if doc.has_missing_updates() {
        return Ok(true);
    }
    let Some(update) = doc.missing_schema_version_update(key)? else {
        return Ok(true);
    };
    match require_ordinary_local_write(tx, key) {
        Ok(()) => {}
        Err(CollabError::OwnerOutboxFrozen | CollabError::RestoreFenced) => return Ok(false),
        Err(error) => return Err(error),
    }
    // Nobody wrote the version, so it adds no author coverage: the next
    // settlement names only the people who typed.
    record_authorized_update_in_tx(tx, key, &update, true, None, None, true, now_ms)?;
    Ok(true)
}

/// Encode the base bytes (and their state vector) that originate `key`'s
/// replicated lineage, from the state persisted inside the caller's
/// transaction.
///
/// The encode is a full state of the lineage as it stands right now, never a
/// fresh artifact seed. A promoted lineage therefore publishes the update rows
/// it already holds: a fresh seed would mint new Yjs item ids, leave those rows
/// on the origin alone, and every clean peer would be permanently missing them.
///
/// `None` means there is no retained lineage, or it has an unresolved
/// dependency and a full-state encode would silently drop the pending row. A
/// later append retries once the predecessor lands. This is the same condition
/// [`maybe_compact`] skips on, for the same reason.
pub fn encode_origination_base_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
) -> Result<Option<OriginationBase>, CollabError> {
    let marker = read_marker_in(tx, key)?.ok_or(CollabError::NoMarker)?;
    if marker.head_update_seq == 0
        && marker.head_snapshot_seq == 0
        && !marker.lineage_claim_status.has_claimed_base()
    {
        // A closed local cache has no lineage to publish. Its saved file is authoritative.
        return Ok(None);
    }
    let doc = load_doc_in(tx, key)?;
    if doc.has_missing_updates() {
        return Ok(None);
    }
    // A rolled-back first append must propose the same E lineage on retry.
    // Re-encoding JSON mark attributes can change their map order and hash.
    if doc.has_reader_source() && marker.head_update_seq == 1 && marker.head_snapshot_seq == 0 {
        let seed: Option<String> = tx.query_row(
            "SELECT update_blob_sha256 FROM ydoc_updates WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND seq=1 AND is_seed=1",
            rusqlite::params![key.workspace_id,key.version_id,key.object_id], |row| row.get(0),
        ).optional().map_err(map_sql)?;
        if let Some(seed) = seed {
            let bytes = binary_blob_for_gate(tx, &seed)?;
            let original = Ydoc::wire();
            original.apply(&bytes)?;
            if !original.has_missing_updates()
                && crate::replay_parity::structurally_equal_v2(&doc, &original)?
            {
                return Ok(Some(OriginationBase { base: bytes }));
            }
        }
    }
    Ok(Some(OriginationBase {
        base: doc.encode_full_state(),
    }))
}

/// Settle: project the reconstructed Y.Doc to artifact content (with provenance),
/// content-address the projection in `binary_blobs`, and enqueue a durable
/// materialization job in the same transaction.
///
/// **Clock-independent exactly-once.** The generation is a durable, monotone
/// per-doc `settle_seq` (never the wall clock): a re-settle of unchanged content
/// reuses the current generation (idempotent no-op even if the clock advanced —
/// a crash-retry dedups); a settle of changed content bumps the generation (so a
/// content revert re-materializes, and a newer settle supersedes an older
/// on-disk generation for the path). The job id is deterministic in `(key,
/// content sha, generation)` and dedup-guarded, so a crash after commit but
/// before ack replays exactly-once regardless of the clock.
pub fn settle(
    store: &mut EngineStore,
    key: &DocKey,
    target_path: &str,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<TxnOutcome<SettleOutcome>, CollabError> {
    store.read_with(|conn| crate::owner_outbox::require_ordinary_settlement(conn, key))?;
    let persisted = match load_persisted(store, key)? {
        Some(p) => p,
        None => return Err(CollabError::NoMarker),
    };
    let projection = persisted.doc.project(persisted.marker.content_kind)?;
    let content_bytes = projection.content.clone().into_bytes();
    let content_sha = crate::hex_sha256(&content_bytes);
    let sv_bytes = persisted.doc.encode_state_vector();

    store.write_with(faults, |tx| {
        crate::owner_outbox::require_ordinary_settlement(tx, key)?;
        crate::live_update_application::require_restore_open(tx, key)?;
        text::put_projection(tx, &content_bytes, &content_sha)?;
        put_binary_blob(tx, &sv_bytes)?;

        let (settle_seq, last_sha): (i64, Option<String>) = tx
            .query_row(
                "SELECT settle_seq, last_settled_sha FROM ydoc_docs \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(map_sql)?
            .ok_or(CollabError::NoMarker)?;
        // Unchanged content reuses the current generation (idempotent); changed
        // content bumps it. Clock-free either way.
        let content_changed = last_sha.as_deref() != Some(content_sha.as_str());
        let generation = if content_changed {
            settle_seq + 1
        } else {
            settle_seq
        };
        let job_id = crate::hex_sha256(
            format!(
                "{}\0{}\0{}\0{}\0{}",
                key.workspace_id, key.version_id, key.object_id, content_sha, generation
            )
            .as_bytes(),
        );

        // Dedup: a job with this deterministic id already present ⇒ exactly-once.
        let already: Option<i64> = tx
            .query_row(
                "SELECT 1 FROM materialization_jobs WHERE job_id = ?1",
                [&job_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(map_sql)?;
        if already.is_some() {
            return Ok(SettleOutcome {
                projection: projection.clone(),
                job_id: job_id.clone(),
                content_sha256: content_sha.clone(),
                deduped: true,
            });
        }
        enqueue_job(
            tx,
            &MaterializationJobSpec {
                job_id: job_id.clone(),
                workspace_id: key.workspace_id.clone(),
                target_path: target_path.to_string(),
                content_sha256: content_sha.clone(),
                preimage: match &last_sha {
                    Some(sha) => Preimage::Present(sha.clone()),
                    None => Preimage::Absent,
                },
                target_generation: generation,
                now_ms,
            },
        )?;
        if content_changed {
            tx.execute(
                "UPDATE ydoc_docs SET settle_seq = ?4, last_settled_sha = ?5, updated_at_ms = ?6 \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                rusqlite::params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    generation,
                    content_sha,
                    now_ms,
                ],
            )
            .map_err(map_sql)?;
        }
        Ok(SettleOutcome {
            projection: projection.clone(),
            job_id: job_id.clone(),
            content_sha256: content_sha.clone(),
            deduped: false,
        })
    })
}

/// Projection and optional seed-source bytes verified by the filesystem-owning caller.
pub struct CloseProjection {
    pub sha256: String,
    /// Present only when the current object head and physical artifact both
    /// match this pristine lineage's imported source. This is not the
    /// normalized projection digest and must not become `last_settled_sha`.
    pub materialized_seed_source_sha256: Option<String>,
}

/// Whether a local-only close could prune this lineage without losing text:
/// the workspace file already holds the head's bytes and no pending job still
/// has to write them. A doc with no edits (`head_update_seq == 0`) has nothing
/// to lose. The close hook asks the same question before it claims a lineage
/// for the relay, so a dirty close keeps refusing instead of claiming.
/// Unload also uses this check in every regime.
pub fn local_close_is_covered(
    store: &EngineStore,
    key: &DocKey,
    marker: &Marker,
    authoritative_projection: Option<&CloseProjection>,
) -> Result<bool, CollabError> {
    let author_coverage_resolved: bool = store.read_with(|conn| {
        conn.query_row(
            "SELECT settle_prior_update_seq IS NULL FROM ydoc_docs \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            rusqlite::params![key.workspace_id, key.version_id, key.object_id],
            |row| row.get::<_, Option<bool>>(0),
        )
        .map(|value| value.unwrap_or(false))
        .map_err(map_sql)
    })?;
    if !author_coverage_resolved
        || !store
            .read_with(|conn| crate::author_coverage::interval_in(conn, key, i64::MAX))?
            .is_empty()
    {
        return Ok(false);
    }
    if marker.head_update_seq > 0 {
        let content_sha = match authoritative_projection {
            Some(projection) => projection.sha256.clone(),
            None if marker.content_kind == ContentKind::Scene => {
                return Ok(false);
            }
            None => {
                let persisted = load_persisted(store, key)?.ok_or(CollabError::NoMarker)?;
                crate::hex_sha256(
                    persisted
                        .doc
                        .project(marker.content_kind)?
                        .content
                        .as_bytes(),
                )
            }
        };
        // Two ways the artifact can already hold these bytes, and both count.
        // A settle records itself in `last_settled_sha`. A CAPTURE of the file
        // moves the HEAD to them and touches no marker column — it reads the
        // disk, so a matching captured head IS the proof this guard asks for.
        // Reading the marker alone refuses a document whose own projection is
        // already the head, and capture -> discharge -> open never converges.
        // The sync-side `ydoc_apply::project_and_write_in_tx` uses a
        // narrower head/projection match to dedupe a converged envelope; it
        // does not gate this prune.
        let covered = store.read_with(|conn| -> Result<bool, CollabError> {
            if last_settled_sha(conn, key)?.as_deref() == Some(content_sha.as_str())
                || captured_head_sha(conn, key)?.as_deref() == Some(content_sha.as_str())
            {
                return Ok(true);
            }
            // Third proof: a pristine seed lineage whose recorded source
            // is still the captured head. The projection sha cannot match —
            // projecting normalizes — but everything the doc contains was
            // imported from bytes the captured head (and the version store's
            // moment for it) still holds, so the prune discards a cache of
            // the file, not content.
            let seed_source = pristine_seed_lineage_source(conn, key)?;
            Ok(seed_source.is_some()
                && (seed_source == captured_head_sha(conn, key)?
                    || seed_source.as_deref()
                        == authoritative_projection.and_then(|projection| {
                            projection.materialized_seed_source_sha256.as_deref()
                        })))
        })?;
        if !covered {
            return Ok(false);
        }
        // The settle may have committed while its materialization failed
        // transiently: last_settled_sha matches the projection but the job
        // that would land it on disk is still pending. Pruning now would
        // discard the CRDT with the artifact never replaced — refuse until
        // the replay (retry-settle or open-time) lands the job.
        //
        // Matched on the object's target path rather than a job-id prefix.
        // Disk-writing jobs carry many id spellings (`ydoc-mat_`,
        // `resolve-mat_`, `merge-mat_`, `sync-resolve-mat_` from
        // `enqueue_write`; `secret-mat_` from the secrets store's own
        // enqueue; binary, version-switch, and unprefixed hash-id jobs
        // besides), and a prefix list that misses one leaves a stale-disk
        // window. Every kind sets `target_path` to the disk path it intends
        // to write, so the path answers whether any pending job is aimed at
        // this object's disk artifact, and it needs no update when a job
        // kind is added.
        let job_pending: bool = store.read_with(|conn| {
            conn.query_row(
                concat!(
                    "SELECT EXISTS (SELECT 1 FROM materialization_jobs j \
                 WHERE j.target_path = ( \
                     SELECT path FROM moments \
                      WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 \
                        AND ",
                    dohc_engine_domain::exclude_capture_recovery_sql!(),
                    " \
                      ORDER BY moment_order DESC LIMIT 1) \
                   AND j.status = 'pending' \
                   AND (j.workspace_id = ?1 OR j.workspace_id = ''))"
                ),
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
                |row| row.get(0),
            )
            .map_err(map_sql)
        })?;
        if job_pending {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Close a session: regime-dependent. Replicated (or persist-closed-state)
/// compacts and keeps the lineage durable; local-only prunes every CRDT row to
/// the bare marker (the workspace file is the artifact). A caller that uses a
/// store-backed projector supplies its digest; scenes refuse the generic
/// projection because their portable files resolve from versioned storage.
pub fn close_session(
    store: &mut EngineStore,
    key: &DocKey,
    persist_closed_state: bool,
    authoritative_projection: Option<&CloseProjection>,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<TxnOutcome<CloseOutcome>, CollabError> {
    let unresolved: bool = store.read_with(|conn| {
        conn.query_row(
            "SELECT settle_prior_update_seq IS NOT NULL FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            rusqlite::params![key.workspace_id,key.version_id,key.object_id], |row| row.get(0),
        ).optional().map(|value| value.unwrap_or(false)).map_err(map_sql)
    })?;
    if unresolved {
        if let TxnOutcome::Crashed { committed } = store.write_with(faults, |tx| {
            crate::author_coverage::reconcile_in(tx, key, now_ms)
        })? {
            return Ok(TxnOutcome::Crashed { committed });
        }
    }
    let marker = read_marker(store, key)?.ok_or(CollabError::NoMarker)?;
    if marker.regime == Regime::Replicated || persist_closed_state {
        // Request compaction even below the normal threshold. A pristine
        // replicated seed keeps its witness; the lineage is never pruned.
        return Ok(match maybe_compact(store, key, 0, faults, now_ms)? {
            TxnOutcome::Committed(outcome) => {
                TxnOutcome::Committed(CloseOutcome::Compacted(outcome))
            }
            TxnOutcome::Crashed { committed } => TxnOutcome::Crashed { committed },
        });
    }
    // Local-only prune would discard the CRDT cache. Refuse unless the artifact
    // already holds the head's bytes (the workspace file is the artifact: it
    // must exist before the cache is thrown away).
    if !local_close_is_covered(store, key, &marker, authoritative_projection)? {
        return Err(CollabError::UnsettledClose);
    }
    store.write_with(faults, |tx| {
        crate::author_coverage::clear_native_in(tx, key)?;
        let removed_updates = tx
            .execute(
                "DELETE FROM ydoc_updates \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
            )
            .map_err(map_sql)?;
        let removed_snapshots = tx
            .execute(
                "DELETE FROM ydoc_snapshots \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
                rusqlite::params![key.workspace_id, key.version_id, key.object_id],
            )
            .map_err(map_sql)?;
        // `last_settled_sha` clears with the cache: it described the pruned
        // lineage. The next open reseeds from the file, and its settle
        // expectation must be the OPEN-TIME head — a retained sha from the
        // pruned lineage would turn the first settle after an intervening
        // capture/edit into a permanent ConflictStaleTarget.
        tx.execute(
            "UPDATE ydoc_docs SET head_update_seq = 0, head_snapshot_seq = 0, \
             last_settled_sha = NULL, settled_update_seq = NULL, seed_source_sha256 = NULL, \
             pending_authors_json='[]', settle_prior_update_seq=NULL, \
             updated_at_ms = ?4 \
             WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
            rusqlite::params![key.workspace_id, key.version_id, key.object_id, now_ms],
        )
        .map_err(map_sql)?;
        Ok(CloseOutcome::Pruned {
            removed_updates,
            removed_snapshots,
        })
    })
}

fn validate_update_size(update: &[u8]) -> Result<(), CollabError> {
    if update.is_empty() {
        return Err(CollabError::EmptyUpdate);
    }
    if update.len() > MAX_YDOC_UPDATE_BYTES {
        return Err(CollabError::UpdateTooLarge {
            actual: update.len(),
            max: MAX_YDOC_UPDATE_BYTES,
        });
    }
    Ok(())
}

pub(crate) fn validate_update_bytes(update: &[u8]) -> Result<(), CollabError> {
    validate_update_size(update)?;
    // Constraint 5: reject truncated/malformed bytes before journaling.
    // `Ydoc::validate_update` runs the abort-safe pre-validator
    // (`replay_parity::prevalidate_update_bytes`) first — before any call that
    // can reach yrs 0.27.3's uncatchable `Update::decode_v1` hard-abort on
    // malformed input (`catch_unwind` cannot intercept it; see
    // `replay_parity::safe_read_string`'s doc comment) — so this single call
    // covers the pre-validation for both ingestion paths that reach here (the
    // local edit path `record_local_update` and the remote replication path
    // `apply_remote_update`). No separate pre-validate call is needed: it would
    // just re-walk the whole wire and re-allocate the fingerprints a second
    // time on this hot durable path.
    Ydoc::validate_update(update)?;
    Ok(())
}

/// Reconstruct a persisted lineage from the caller's connection, requiring a marker.
/// Supply an existing transaction to read the marker, snapshot, and updates from
/// one snapshot. Appends and lineage changes must use that same transaction.
pub fn load_doc_in(conn: &Connection, key: &DocKey) -> Result<Ydoc, CollabError> {
    load_doc_between::<CollabError>(conn, key, &mut || Ok(()))
}

/// [`load_doc_in`], calling `between` before each blob loads and hashes and
/// before it applies; its error ends the load.
pub(crate) fn load_doc_between<E: From<CollabError>>(
    conn: &Connection,
    key: &DocKey,
    between: &mut dyn FnMut() -> Result<(), E>,
) -> Result<Ydoc, E> {
    #[cfg(test)]
    passive_cache_tests::record_reconstruction();
    read_marker_in(conn, key)?.ok_or(CollabError::NoMarker)?;
    let snapshot = latest_snapshot(conn, key)?;
    let from_seq = snapshot.as_ref().map_or(0, |(seq, _)| *seq);
    let tail = updates_after(conn, key, from_seq)?;
    let doc = Ydoc::wire();
    if let Some((_, sha)) = snapshot {
        between()?;
        let bytes = binary_blob_for_gate(conn, &sha)?;
        between()?;
        doc.apply(&bytes)?;
    }
    for (seq, sha) in tail {
        between()?;
        let bytes = binary_blob_for_gate(conn, &sha).map_err(|error| match error {
            CollabError::Corrupt { .. } => CollabError::Corrupt {
                reason: format!("update blob missing or invalid at seq {seq}"),
            },
            other => other,
        })?;
        between()?;
        doc.apply(&bytes)?;
    }
    Ok(doc)
}

pub(crate) fn binary_blob_for_gate(conn: &Connection, sha: &str) -> Result<Vec<u8>, CollabError> {
    let bytes: Vec<u8> = conn
        .query_row(
            "SELECT bytes FROM binary_blobs WHERE sha256 = ?1",
            [sha],
            |row| row.get(0),
        )
        .optional()
        .map_err(map_sql)?
        .ok_or_else(|| CollabError::Corrupt {
            reason: "referenced Y.Doc blob is missing".to_owned(),
        })?;
    if crate::hex_sha256(&bytes) != sha {
        return Err(CollabError::Corrupt {
            reason: "referenced Y.Doc blob failed integrity validation".to_owned(),
        });
    }
    Ok(bytes)
}

struct MarkerRow {
    file_export_lane: i64,
    content_kind: String,
    regime: String,
    head_update_seq: i64,
    head_snapshot_seq: i64,
    lineage_claim_status: String,
    lineage_claim_id: Option<String>,
    lineage_parent_claim_id: Option<String>,
    lineage_epoch_tag: Option<String>,
    path: Option<String>,
    base_origin_id: Option<String>,
    base_origin_seq: Option<i64>,
    base_relay_seq: Option<i64>,
    base_relay_confirmed_absent: bool,
}

pub(crate) fn lineage_epoch_in(
    conn: &Connection,
    key: &DocKey,
    lineage: &str,
) -> Result<Option<String>, CollabError> {
    conn.query_row(
        "SELECT lineage_epoch_tag FROM ydoc_docs WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4 \
         UNION ALL SELECT epoch_tag FROM ydoc_inactive_lineages WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3 AND lineage_claim_id=?4 LIMIT 1",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id, lineage],
        |row| row.get::<_, Option<String>>(0),
    )
    .optional()
    .map(Option::flatten)
    .map_err(map_sql)
}

/// Read a doc's marker from the caller's connection. Supply the existing
/// transaction when the marker must agree with another read or mutation.
pub fn read_marker_in(conn: &Connection, key: &DocKey) -> Result<Option<Marker>, CollabError> {
    let row = conn
        .query_row(
            "SELECT content_kind, regime, head_update_seq, head_snapshot_seq, \
             lineage_claim_status, lineage_claim_id, lineage_parent_claim_id, \
             lineage_epoch_tag, path, base_origin_id, base_origin_seq, base_relay_seq, \
             base_relay_confirmed_absent, file_export_lane FROM ydoc_docs \
             WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
            rusqlite::params![key.workspace_id, key.version_id, key.object_id],
            |row| {
                Ok(MarkerRow {
                    content_kind: row.get(0)?,
                    regime: row.get(1)?,
                    head_update_seq: row.get(2)?,
                    head_snapshot_seq: row.get(3)?,
                    lineage_claim_status: row.get(4)?,
                    lineage_claim_id: row.get(5)?,
                    lineage_parent_claim_id: row.get(6)?,
                    lineage_epoch_tag: row.get(7)?,
                    path: row.get(8)?,
                    base_origin_id: row.get(9)?,
                    base_origin_seq: row.get(10)?,
                    base_relay_seq: row.get(11)?,
                    base_relay_confirmed_absent: row.get(12)?,
                    file_export_lane: row.get(13)?,
                })
            },
        )
        .optional()
        .map_err(map_sql)?;
    row.map(|row| {
        Ok(Marker {
            file_export_lane: match row.file_export_lane {
                0 => FileExportLane::Off,
                1 => FileExportLane::Declined,
                2 => FileExportLane::Reseeded,
                3 => FileExportLane::Retired,
                _ => {
                    return Err(CollabError::Corrupt {
                        reason: "invalid file export lane".to_owned(),
                    })
                }
            },
            content_kind: ContentKind::parse(&row.content_kind)?,
            regime: Regime::parse(&row.regime),
            head_update_seq: row.head_update_seq,
            head_snapshot_seq: row.head_snapshot_seq,
            lineage_claim_status: LineageClaimStatus::parse(&row.lineage_claim_status)?,
            lineage_claim_id: row.lineage_claim_id,
            lineage_parent_claim_id: row.lineage_parent_claim_id,
            lineage_epoch_tag: row.lineage_epoch_tag,
            path: row.path,
            base_origin_id: row.base_origin_id,
            base_origin_seq: row.base_origin_seq,
            base_relay_seq: row.base_relay_seq,
            base_relay_confirmed_absent: row.base_relay_confirmed_absent,
        })
    })
    .transpose()
}

pub const LOGGED_SUCCESSORS: &str = "workspace_id=?1 AND op_kind='conflict.resolve' AND apply_disposition='applied' AND json_extract(payload_json,'$.targetVersionId')=?2 AND json_extract(payload_json,'$.transition.result.objectId')=?3";
const SUCCESSOR_IS: &str = "json_extract(payload_json,'$.lineageTransition.successor.lineageClaimId')=?4 AND json_extract(payload_json,'$.lineageTransition.successor.updateBlobSha256')=?4 AND json_extract(payload_json,'$.lineageTransition.successor.contentKind')=?5";

/// The logged row that began an exact lineage: its base-state update, or the
/// resolution that installed it. Only a base update's relay position is known.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineageOrigin {
    pub origin_id: String,
    pub origin_seq: i64,
    pub relay_seq: Option<i64>,
}

/// Whether the row at `origin_id`/`origin_seq` began `lineage_claim_id` for
/// `key`, and with `from_relay` was imported or confirmed by a hosted pull.
pub fn is_lineage_origin_in(
    conn: &Connection,
    key: &DocKey,
    from_relay: bool,
    content_kind: ContentKind,
    lineage_claim_id: &str,
    origin_id: &str,
    origin_seq: i64,
) -> Result<bool, CollabError> {
    conn.query_row(
        &format!(
            "SELECT EXISTS(SELECT 1 FROM replication_log WHERE workspace_id=?1 AND origin_id=?6 AND origin_seq=?7
             AND ((op_kind='ydoc.update' AND apply_disposition='applied' AND json_extract(payload_json,'$.versionId')=?2
               AND json_extract(payload_json,'$.objectId')=?3 AND json_extract(payload_json,'$.lineageClaimId')=?4
               AND json_extract(payload_json,'$.updateBlobSha256')=?4 AND json_extract(payload_json,'$.contentKind')=?5
               AND json_extract(payload_json,'$.isBaseState')=1
               AND (?8=0 OR imported=1 OR EXISTS (
                 SELECT 1 FROM ydoc_docs d JOIN hosted_replicas h USING(workspace_id)
                 WHERE d.workspace_id=?1 AND d.version_id=?2 AND d.object_id=?3 AND d.lineage_claim_id=?4
                   AND d.base_origin_id=?6 AND d.base_origin_seq=?7 AND d.base_relay_seq IS NOT NULL)))
             OR ({LOGGED_SUCCESSORS} AND {SUCCESSOR_IS} AND (?8=0 OR imported=1))))"
        ),
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            lineage_claim_id,
            content_kind.as_str(),
            origin_id,
            origin_seq,
            from_relay
        ],
        |row| row.get(0),
    )
    .map_err(map_sql)
}

/// The row that began `marker`'s exact lineage, or `None` until it has come
/// back from the relay.
pub fn lineage_origin_in(
    conn: &Connection,
    key: &DocKey,
    marker: &Marker,
) -> Result<Option<LineageOrigin>, CollabError> {
    let Some(lineage) = marker.lineage_claim_id.as_deref() else {
        return Ok(None);
    };
    if marker.lineage_claim_status != LineageClaimStatus::Exact {
        return Ok(None);
    }
    if let Some(parent) = marker.lineage_parent_claim_id.as_deref() {
        return conn
            .query_row(
                &format!(
                    "SELECT origin_id,origin_seq FROM replication_log WHERE {LOGGED_SUCCESSORS} AND {SUCCESSOR_IS} AND imported=1 AND json_extract(payload_json,'$.lineageTransition.predecessorClaimId')=?6 ORDER BY origin_id,origin_seq LIMIT 1"
                ),
                rusqlite::params![
                    key.workspace_id,
                    key.version_id,
                    key.object_id,
                    lineage,
                    marker.content_kind.as_str(),
                    parent
                ],
                |row| {
                    Ok(LineageOrigin {
                        origin_id: row.get(0)?,
                        origin_seq: row.get(1)?,
                        relay_seq: None,
                    })
                },
            )
            .optional()
            .map_err(map_sql);
    }
    let (Some(origin_id), Some(origin_seq)) =
        (marker.base_origin_id.as_deref(), marker.base_origin_seq)
    else {
        return Ok(None);
    };
    let found = is_lineage_origin_in(
        conn,
        key,
        true,
        marker.content_kind,
        lineage,
        origin_id,
        origin_seq,
    )?;
    Ok(found.then(|| LineageOrigin {
        origin_id: origin_id.to_owned(),
        origin_seq,
        relay_seq: marker.base_relay_seq,
    }))
}

/// The sha of the content the last settle materialized (or `None` if never
/// settled) — the durable settle-handoff marker the local-only close guard reads.
/// Full durable admission check for a remote update without applying it:
/// byte validation (empty/5 MiB cap/abort-safe prevalidation) plus the
/// replay-parity gate against the lineage's current base, with the
/// already-acked-but-deferred predecessors in `pending` replayed onto the
/// gate doc first — a later deferred update may only become invalid after its
/// queued predecessors apply, and acking it against the bare durable head
/// would strand the drain. The sync defer path runs this before acking a
/// coordinate it can only replay later — an update the drain would refuse
/// must never be acked.
///
/// The cache serves only the no-predecessor case: the gate consumes exactly
/// the canonical scan of the base's full-state re-encode, which is the
/// predicate CACHE-VALID proves equal to the cold rebuild, so a cached base
/// with an empty queue is verdict-identical by construction. With queued
/// predecessors it reconstructs cold: a scratch forked from the cached full
/// state and a cold incremental rebuild can hold differently-merged blocks,
/// and applying the queued prefix to each can fragment the re-encoded
/// delete-set endpoints differently — endpoints the gate reads — so a fork
/// could accept a candidate the cold path rejects.
pub fn validate_remote_update(
    store: &EngineStore,
    cache: &WriterDocCache,
    key: &DocKey,
    pending: &[Vec<u8>],
    bytes: &[u8],
) -> Result<(), CollabError> {
    validate_update_bytes(bytes)?;
    if pending.is_empty() {
        if let Some(cached) = store.read_with(|conn| cache.doc_for_consumer(conn, key))? {
            return validate_replay_parity_with_scratch(cached, bytes)?.check_format_two_roots();
        }
    }
    let base = store.read_with(|conn| load_doc_in(conn, key))?;
    for queued in pending {
        base.apply(queued)?;
    }
    validate_replay_parity_with_scratch(&base, bytes)?.check_format_two_roots()
}

/// The content sha the lineage last durably settled (public read for the
/// daemon settle path's idempotent no-op check).
pub fn read_last_settled_sha(
    store: &EngineStore,
    key: &DocKey,
) -> Result<Option<String>, CollabError> {
    store.read_with(|conn| last_settled_sha(conn, key))
}

/// The captured head sha for a pristine seed lineage, local or sync-promoted.
///
/// Sync promotion claims the seed as the replicated base:
/// the original seed update remains at sequence 1 and the claimed full-state
/// base is the sole sequence-0 snapshot. Any later update, compaction, settle,
/// replacement, or incomplete claim makes the witness unavailable.
pub fn pristine_seed_lineage_source(
    conn: &Connection,
    key: &DocKey,
) -> Result<Option<String>, CollabError> {
    conn.query_row(
        "SELECT d.seed_source_sha256 FROM ydoc_docs d \
             WHERE d.workspace_id = ?1 AND d.version_id = ?2 AND d.object_id = ?3 \
               AND d.head_update_seq = 1 AND d.head_snapshot_seq = 0 \
               AND d.last_settled_sha IS NULL \
               AND d.seed_source_sha256 IS NOT NULL \
               AND (SELECT COUNT(*) FROM ydoc_updates u \
                     WHERE u.workspace_id = ?1 AND u.version_id = ?2 \
                       AND u.object_id = ?3) = 1 \
               AND ( \
                 (d.regime = 'local-only' \
                   AND d.lineage_claim_status = 'unclaimed' \
                   AND NOT EXISTS (SELECT 1 FROM ydoc_snapshots s \
                     WHERE s.workspace_id = ?1 AND s.version_id = ?2 \
                       AND s.object_id = ?3)) \
                 OR \
                 (d.regime = 'replicated' \
                   AND d.lineage_claim_status = 'exact' \
                   AND d.lineage_claim_id IS NOT NULL \
                   AND (SELECT COUNT(*) FROM ydoc_snapshots s \
                     WHERE s.workspace_id = ?1 AND s.version_id = ?2 \
                       AND s.object_id = ?3) = 1 \
                   AND EXISTS (SELECT 1 FROM ydoc_snapshots s \
                     WHERE s.workspace_id = ?1 AND s.version_id = ?2 \
                       AND s.object_id = ?3 AND s.up_to_seq = 0)) \
               )",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id],
        |row| row.get::<_, Option<String>>(0),
    )
    .optional()
    .map_err(map_sql)
    .map(Option::flatten)
}

/// Store-level [`pristine_seed_lineage_source`].
pub fn read_pristine_seed_lineage_source(
    store: &EngineStore,
    key: &DocKey,
) -> Result<Option<String>, CollabError> {
    store.read_with(|conn| pristine_seed_lineage_source(conn, key))
}

pub(crate) fn last_settled_sha(
    conn: &Connection,
    key: &DocKey,
) -> Result<Option<String>, CollabError> {
    conn.query_row(
        "SELECT last_settled_sha FROM ydoc_docs \
         WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id],
        |r| r.get::<_, Option<String>>(0),
    )
    .optional()
    .map_err(map_sql)?
    .ok_or(CollabError::NoMarker)
}

/// The object's head sha, but only when a capture put it there.
///
/// The direction decides, not the bytes. A capture is disk -> engine: it reads
/// the file, mints no materialization job, and its head therefore IS what the
/// file holds. A head the engine wrote is engine -> disk, and its job is the
/// only thing that says whether the file ever received it — a job that
/// conflicted leaves the head holding bytes the file never had, and
/// `ydoc_settle_on_store` withdraws `last_settled_sha` for exactly that case.
/// Answering "covered" from such a head would prune the CRDT over a file that
/// disagrees with it.
///
/// Matched on the recorded direction itself
/// (`dohc_engine_domain::store::CAPTURE_ORIGIN`), not on a job-row absence.
/// A `NOT EXISTS(materialization_jobs …)` heuristic reads a leftover
/// TERMINAL job row for the same content+path (from an earlier, unrelated
/// engine settle) as "not captured" — a reversion to previously-engine-written
/// bytes then refuses a valid discharge. `claim_foreign_head`'s dedupe writes
/// `metadata_origin` directly and mints no job row either way, so it is the
/// fact this function needs, not a proxy for it.
///
/// A fact about LOCAL heads. The replication boundary stamps replicated
/// heads with `REPLICATED_SNAPSHOT_ORIGIN` (dohc-engine-sync), so this guard
/// reads only locally-minted origins.
fn captured_head_sha(conn: &Connection, key: &DocKey) -> Result<Option<String>, CollabError> {
    conn.query_row(
        "SELECT s.blob_sha256 FROM snapshots s \
         WHERE s.workspace_id = ?1 AND s.version_id = ?2 AND s.object_id = ?3 \
           AND s.metadata_origin = ?4",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            dohc_engine_domain::store::CAPTURE_ORIGIN,
        ],
        // NULL for a binary head (schema v10), which a path whose bytes stop
        // round-tripping as UTF-8 becomes. It covers nothing, and reading it
        // as a plain String would raise InvalidColumnType instead —
        // `.optional()` absorbs only QueryReturnedNoRows.
        |r| r.get::<_, Option<String>>(0),
    )
    .optional()
    .map_err(map_sql)
    .map(Option::flatten)
}

/// The content-addressed dedup probe: the earliest un-folded log row already
/// holding exactly these bytes. Both admission paths run it before the
/// replay-parity gate: an in-log sha means the gate already admitted these
/// bytes against the base they extended, and re-applying them is a CRDT no-op —
/// re-gating against today's newer base could only spuriously refuse. Folded
/// bytes (row pruned by compaction) miss the probe and take the full gate (the
/// DEDUP SPAN in [`crate::replication`]'s module doc).
///
/// A hit acks only after re-reading the canonical stored blob and comparing it
/// to the incoming `bytes`. The gate's lineage rebuild verifies every stored
/// blob it reads, so before the hoist a rotted blob surfaced as
/// [`CollabError::Corrupt`]; a probe that skipped this check would false-ack a
/// dedup while the retry in hand carries the intact bytes, leaving the rot
/// undetected.
pub(crate) fn blob_seq_in_log(
    conn: &Connection,
    key: &DocKey,
    sha: &str,
    bytes: &[u8],
) -> Result<Option<i64>, CollabError> {
    let seq: Option<i64> = conn
        .query_row(
            "SELECT seq FROM ydoc_updates INDEXED BY idx_ydoc_updates_blob \
             WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 \
               AND update_blob_sha256 = ?4 ORDER BY seq ASC LIMIT 1",
            rusqlite::params![key.workspace_id, key.version_id, key.object_id, sha],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql)?;
    let Some(seq) = seq else { return Ok(None) };
    let stored: Option<Vec<u8>> = conn
        .query_row(
            "SELECT bytes FROM binary_blobs WHERE sha256 = ?1",
            [sha],
            |r| r.get(0),
        )
        .optional()
        .map_err(map_sql)?;
    if stored.as_deref() != Some(bytes) {
        return Err(CollabError::Corrupt {
            reason: format!(
                "dedup-matched Y.Doc blob {sha} is missing or failed integrity validation"
            ),
        });
    }
    Ok(Some(seq))
}

/// Insert one update row with `seq = head + 1` and advance the head, atomically
/// within the caller's transaction. Returns the assigned seq.
#[allow(clippy::too_many_arguments)]
pub(crate) fn append_row(
    conn: &Connection,
    key: &DocKey,
    sha: &str,
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    local_edit: bool,
    now_ms: i64,
) -> Result<i64, CollabError> {
    let marker = read_marker_in(conn, key)?.ok_or(CollabError::NoMarker)?;
    let seq = marker.head_update_seq + 1;
    if let (Some(actor), Some(attribution)) = (actor_origin_id, attribution) {
        crate::author_coverage::record_native_in(
            conn,
            key,
            marker.lineage_claim_id.as_deref(),
            sha,
            seq,
            actor,
            attribution,
        )?;
    }
    conn.execute(
        "INSERT INTO ydoc_updates \
         (workspace_id, version_id, object_id, seq, update_blob_sha256, \
          actor_origin_id, actor_kind, on_behalf_of, chain_depth, recorded_at_ms, agent_run_id) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            seq,
            sha,
            actor_origin_id,
            attribution.map(|attribution| attribution.actor_kind.as_str()),
            attribution.and_then(|attribution| attribution.on_behalf_of.as_deref()),
            attribution.map(|attribution| i64::from(attribution.depth)),
            now_ms,
            attribution.and_then(|attribution| attribution.agent_run_id.as_deref()),
        ],
    )
    .map_err(|error| CollabError::Storage(StorageError::persist_public(error)))?;
    conn.execute(
        "UPDATE ydoc_docs SET head_update_seq = ?4, updated_at_ms = ?5, \
         last_local_update_seq = CASE WHEN ?6 THEN ?4 ELSE last_local_update_seq END \
         WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
        rusqlite::params![
            key.workspace_id,
            key.version_id,
            key.object_id,
            seq,
            now_ms,
            local_edit
        ],
    )
    .map_err(|error| CollabError::Storage(StorageError::persist_public(error)))?;
    Ok(seq)
}

pub(crate) fn latest_snapshot(
    conn: &Connection,
    key: &DocKey,
) -> Result<Option<(i64, String)>, CollabError> {
    conn.query_row(
        "SELECT up_to_seq, snapshot_blob_sha256 FROM ydoc_snapshots \
         WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 \
         ORDER BY up_to_seq DESC LIMIT 1",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
    .map_err(map_sql)
}

fn updates_after(
    conn: &Connection,
    key: &DocKey,
    from_seq: i64,
) -> Result<Vec<(i64, String)>, CollabError> {
    let mut stmt = conn
        .prepare(
            "SELECT seq, update_blob_sha256 FROM ydoc_updates \
             WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 AND seq > ?4 \
             ORDER BY seq ASC",
        )
        .map_err(map_sql)?;
    let rows = stmt
        .query_map(
            rusqlite::params![key.workspace_id, key.version_id, key.object_id, from_seq],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
        )
        .map_err(map_sql)?;
    let mut out = Vec::new();
    for row in rows {
        out.push(row.map_err(map_sql)?);
    }
    Ok(out)
}

pub(crate) fn map_sql(e: rusqlite::Error) -> CollabError {
    if e.sqlite_error_code().is_some_and(|code| {
        matches!(
            code,
            rusqlite::ErrorCode::SystemIoFailure
                | rusqlite::ErrorCode::DiskFull
                | rusqlite::ErrorCode::CannotOpen
                | rusqlite::ErrorCode::OutOfMemory
                | rusqlite::ErrorCode::DatabaseBusy
                | rusqlite::ErrorCode::DatabaseLocked
                | rusqlite::ErrorCode::PermissionDenied
                | rusqlite::ErrorCode::ReadOnly
        )
    }) {
        return StorageError::persist_public(e).into();
    }
    if e.sqlite_error_code().is_some_and(|code| {
        matches!(
            code,
            rusqlite::ErrorCode::DatabaseCorrupt | rusqlite::ErrorCode::NotADatabase
        )
    }) {
        return StorageError::corrupt_public(e).into();
    }
    CollabError::Corrupt {
        reason: e.to_string(),
    }
}

#[cfg(test)]
mod successor_validation_tests {
    use std::collections::BTreeMap;

    use serde_json::json;

    use super::*;
    use crate::{
        encode_scene_asset_record, import_portable_scene, scene_asset_ref, SceneAsset,
        SuccessorIdentity, SuccessorIdentityInput,
    };

    fn markdown_successor(artifact: &str) -> SuccessorBase {
        let key = DocKey::new("ws", "main", "markdown-object").expect("key");
        let identity = SuccessorIdentity::derive(SuccessorIdentityInput {
            key: &key,
            predecessor_claim_id: &"a".repeat(64),
            predecessor_state_vector_sha256: &"b".repeat(64),
            artifact_op_kind: "conflict.resolve",
            artifact_id: "conflict",
            artifact_preimage_sha256: &"c".repeat(64),
            content_kind: ContentKind::Richdoc,
            result_sha256: &crate::hex_sha256(artifact.as_bytes()),
        });
        let base = crate::fresh_successor_base(&identity, artifact).expect("Markdown successor");
        assert_eq!(
            base,
            crate::fresh_successor_base(&identity, artifact).expect("deterministic replay")
        );
        base
    }

    #[test]
    fn a_markdown_successor_with_links_and_nested_marks_builds_the_same_bytes_every_time() {
        let artifact = "A **`code`** and a [link](https://a.example).\n";
        let first = markdown_successor(artifact);
        for _ in 0..8 {
            assert_eq!(markdown_successor(artifact), first);
        }
    }

    fn format_two_successor(artifact: &str) -> SuccessorBase {
        let key = DocKey::new("ws", "main", "markdown-object").expect("key");
        let identity = SuccessorIdentity::derive_with_schema_version(
            SuccessorIdentityInput {
                key: &key,
                predecessor_claim_id: &"a".repeat(64),
                predecessor_state_vector_sha256: &"b".repeat(64),
                artifact_op_kind: "conflict.resolve",
                artifact_id: "conflict",
                artifact_preimage_sha256: &"c".repeat(64),
                content_kind: ContentKind::Richdoc,
                result_sha256: &crate::hex_sha256(artifact.as_bytes()),
            },
            2,
        );
        crate::fresh_successor_base(&identity, artifact).expect("format-2 successor")
    }

    #[test]
    fn a_format_two_successor_base_is_valid() {
        let base = format_two_successor("A note.\n");
        validate_successor_base(&base, None).expect("the base is valid");
    }

    #[test]
    fn a_format_two_successor_base_with_items_under_body_is_refused() {
        use yrs::updates::decoder::Decode;
        use yrs::{ReadTxn, Transact, XmlFragment};

        let valid = format_two_successor("A note.\n");
        let raw = yrs::Doc::with_client_id(7);
        let body = raw.get_or_insert_xml_fragment(crate::ROOT_BODY);
        raw.transact_mut()
            .apply_update(yrs::Update::decode_v1(&valid.update).expect("decode base"))
            .expect("load base");
        body.insert(
            &mut raw.transact_mut(),
            0,
            yrs::XmlElementPrelim::empty("paragraph"),
        );
        let update = raw
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        let error = {
            let loaded = Ydoc::wire();
            loaded.apply(&update).expect("load crafted successor");
            let tampered = SuccessorBase {
                lineage_claim_id: crate::hex_sha256(&update),
                state_vector: loaded.encode_state_vector(),
                update,
                ..valid
            };
            validate_successor_base(&tampered, None)
        }
        .expect_err("refused");
        assert!(
            error.code() == "ydoc-update-outside-format-two-roots",
            "{error:?}"
        );
    }

    fn successor_merged_with(update: Vec<u8>) -> SuccessorBase {
        let mut successor = markdown_successor("A note.\n");
        let merged = crate::merge_updates(&[successor.update, update]).expect("merge");
        let doc = Ydoc::wire();
        doc.apply(&merged).expect("the successor applies");
        successor.state_vector = doc.encode_state_vector();
        successor.lineage_claim_id = crate::hex_sha256(&merged);
        successor.update = merged;
        successor
    }

    #[test]
    fn a_successor_base_whose_delete_splits_an_emoji_fails_the_replay_check() {
        let whole = crate::replay_parity::base_deleting_a_whole_emoji_for_test();
        let whole = successor_merged_with(whole);
        validate_successor_base(&whole, None).expect("the successor without a split passes");
        let split = crate::replay_parity::base_splitting_an_emoji_for_test();
        let split = successor_merged_with(split);
        let refused = validate_successor_base(&split, None).map(drop);
        let replay_check = matches!(refused, Err(CollabError::ReplayParityViolation { .. }));
        assert!(replay_check, "{refused:?}");
    }

    fn assert_markdown_successor_roundtrip(artifact: &str) {
        let base = markdown_successor(artifact);
        validate_successor_base(&base, None).expect("validate Markdown successor");
        let doc = Ydoc::wire();
        doc.apply(&base.update).expect("load successor");
        let projected = doc
            .project(ContentKind::Richdoc)
            .expect("projection")
            .content;
        let settled = doc
            .settled_markdown_source(&projected, || Ok::<_, ()>(Some(artifact.to_owned())))
            .expect("settled source")
            .unwrap_or(projected);
        assert_eq!(settled.as_bytes(), artifact.as_bytes());
    }

    #[test]
    fn markdown_successor_roundtrips_nested_list() {
        assert_markdown_successor_roundtrip("- parent\n  - child\n");
    }

    #[test]
    fn markdown_successor_refuses_quote_beyond_source_reading_limit() {
        let artifact = format!("{}quoted\n", "> ".repeat(200));
        let key = DocKey::new("ws", "main", "markdown-object").unwrap();
        let identity = SuccessorIdentity::derive(SuccessorIdentityInput {
            key: &key,
            predecessor_claim_id: &"a".repeat(64),
            predecessor_state_vector_sha256: &"b".repeat(64),
            artifact_op_kind: "conflict.resolve",
            artifact_id: "conflict",
            artifact_preimage_sha256: &"c".repeat(64),
            content_kind: ContentKind::Richdoc,
            result_sha256: &crate::hex_sha256(artifact.as_bytes()),
        });
        assert!(matches!(
            crate::fresh_successor_base(&identity, &artifact),
            Err(CollabError::MarkdownNotRepresentable)
        ));
    }

    #[test]
    fn markdown_successor_roundtrips_crlf_with_frontmatter() {
        assert_markdown_successor_roundtrip(
            "---\r\ntitle: 'Trip'\r\n---\r\n\r\n- parent\r\n  - child\r\n",
        );
    }

    #[test]
    fn markdown_successor_rejects_foreign_source_with_current_projection_digest() {
        use yrs::updates::decoder::Decode;
        use yrs::{Map, ReadTxn, Transact};

        let valid = markdown_successor("Visible body");
        let raw = yrs::Doc::new();
        raw.get_or_insert_xml_fragment(crate::ROOT_BODY);
        raw.get_or_insert_map(crate::ROOT_FRONTMATTER);
        let meta = raw.get_or_insert_map(crate::ROOT_META);
        raw.transact_mut()
            .apply_update(yrs::Update::decode_v1(&valid.update).expect("decode base"))
            .expect("load base");
        let foreign = "Foreign body";
        {
            let mut txn = raw.transact_mut();
            meta.insert(&mut txn, "dohcMarkdownSource", foreign);
            meta.insert(
                &mut txn,
                "dohcMarkdownSourceSha256",
                crate::hex_sha256(foreign.as_bytes()),
            );
            meta.insert(
                &mut txn,
                "dohcMarkdownSourceProjectionSha256",
                crate::hex_sha256(b"Visible body"),
            );
        }
        let update = raw
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        let loaded = Ydoc::wire();
        loaded.apply(&update).expect("load crafted successor");
        let tampered = SuccessorBase {
            lineage_claim_id: crate::hex_sha256(&update),
            state_vector: loaded.encode_state_vector(),
            update,
            result_sha256: crate::hex_sha256(foreign.as_bytes()),
            ..valid
        };
        let error =
            validate_successor_base(&tampered, None).expect_err("foreign source must be rejected");
        assert!(
            matches!(
                error,
                CollabError::InvalidSuccessorBase {
                    constraint: "successor canonical result",
                    ..
                }
            ),
            "{error:?}"
        );
    }

    #[test]
    fn document_sql_resource_failures_keep_storage_class() {
        for code in [5, 6, 10, 13, 14, 7, 3, 8, 11, 26] {
            let error = map_sql(rusqlite::Error::SqliteFailure(
                rusqlite::ffi::Error::new(code),
                None,
            ));
            assert!(
                matches!(error, CollabError::Storage(_)),
                "{code}: {error:?}"
            );
        }
    }

    #[test]
    fn document_load_sql_failure_keeps_corrupt_lineage_classification() {
        let conn = rusqlite::Connection::open_in_memory().expect("connection");
        let key = DocKey::new("ws", "main", "object").expect("key");
        assert!(matches!(
            load_doc_in(&conn, &key),
            Err(CollabError::Corrupt { .. })
        ));
    }

    fn canonical_image_scene(key: &DocKey) -> String {
        let source = serde_json::to_string(&json!({
            "type": "excalidraw",
            "elements": [{
                "id": "image-element",
                "type": "image",
                "version": 1,
                "versionNonce": 1,
                "isDeleted": false,
                "index": "a0",
                "fileId": "image-file"
            }],
            "files": {
                "image-file": {
                    "id": "image-file",
                    "mimeType": "image/png",
                    "created": 4,
                    "dataURL": "data:image/png;base64,AQID"
                }
            }
        }))
        .expect("scene source");
        let imported = import_portable_scene(&source).expect("import scene");
        let file = imported.files.get("image-file").expect("image file");
        let sha256 = crate::hex_sha256(&file.bytes);
        let record = encode_scene_asset_record(&SceneAsset {
            id: file.id.clone(),
            mime_type: file.mime_type.clone(),
            created: file.created,
            path: scene_asset_ref(
                &key.workspace_id,
                &key.version_id,
                &key.object_id,
                &sha256,
                &file.mime_type,
            )
            .expect("asset ref"),
            sha256,
            last_retrieved: file.last_retrieved,
            version: file.version,
        })
        .expect("asset record");
        let doc = Ydoc::wire();
        doc.apply(&imported.initial_update).expect("scene seed");
        doc.seed_scene_maps(
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::from([("image-file".to_owned(), record)]),
        );
        doc.fold_scene()
            .portable_json_with_asset_bytes(&BTreeMap::from([(
                "image-file".to_owned(),
                file.bytes.clone(),
            )]))
            .expect("canonical scene")
    }

    #[test]
    fn scene_successor_rejects_asset_bytes_that_miss_the_declared_digest() {
        let key = DocKey::new("ws", "main", "drawing-object").expect("key");
        let artifact = canonical_image_scene(&key);
        let identity = SuccessorIdentity::derive(SuccessorIdentityInput {
            key: &key,
            predecessor_claim_id: &"a".repeat(64),
            predecessor_state_vector_sha256: &"b".repeat(64),
            artifact_op_kind: "conflict.resolve",
            artifact_id: "conflict",
            artifact_preimage_sha256: &"c".repeat(64),
            content_kind: ContentKind::Scene,
            result_sha256: &crate::hex_sha256(artifact.as_bytes()),
        });
        let valid = crate::fresh_successor_base(&identity, &artifact).expect("valid successor");
        let doc = Ydoc::wire();
        doc.apply(&valid.update).expect("successor update");
        let mut asset = doc.fold_scene().assets["image-file"].clone();
        asset.sha256 = "f".repeat(64);
        let record = encode_scene_asset_record(&asset).expect("tampered asset record");
        doc.seed_scene_maps(
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::from([("image-file".to_owned(), record)]),
        );
        let update = doc.encode_full_state();
        let tampered = SuccessorBase {
            lineage_claim_id: crate::hex_sha256(&update),
            state_vector: doc.encode_state_vector(),
            update,
            ..valid
        };

        let error = validate_successor_base(&tampered, Some(&artifact))
            .expect_err("asset bytes must match the durable digest");
        assert!(matches!(
            error,
            CollabError::InvalidSuccessorBase {
                constraint: "scene successor asset digest",
                ..
            }
        ));
    }
}

#[cfg(test)]
mod append_compaction_query_tests {
    use super::*;
    use dohc_engine_storage::{EngineStore, NoFaults, TxnOutcome};
    use dohc_test_scratch::ScratchDir;

    #[test]
    fn below_threshold_append_does_not_read_marker_for_compaction() {
        let scratch = ScratchDir::new_named("append-no-compaction-marker-read").expect("scratch");
        let mut store = EngineStore::open(&scratch.join("engine.db"), 1).expect("open store");
        let key = DocKey::new("ws", "main", "object").expect("key");
        let parents = store
            .write_with(&NoFaults, |tx| -> Result<(), CollabError> {
                tx.execute(
                    "INSERT INTO versioned_workspaces (workspace_id, main_version_id) \
                     VALUES (?1, ?2)",
                    rusqlite::params![key.workspace_id, key.version_id],
                )
                .map_err(map_sql)?;
                tx.execute(
                    "INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                     VALUES (?1, ?2, 1)",
                    rusqlite::params![key.workspace_id, key.object_id],
                )
                .map_err(map_sql)?;
                Ok(())
            })
            .expect("seed parents");
        assert!(matches!(parents, TxnOutcome::Committed(())));
        let marker = ensure_marker(
            &mut store,
            &key,
            ContentKind::Plaintext,
            Regime::LocalOnly,
            &NoFaults,
            2,
        )
        .expect("ensure marker");
        assert!(matches!(marker, TxnOutcome::Committed(_)));

        reset_read_marker_count();
        let update = Ydoc::wire().plaintext_insert(0, "first");
        let append = record_local_update(
            &mut store,
            &mut WriterDocCache::new(),
            &key,
            &update,
            LocalAppend::default(),
            &NoFaults,
            3,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("append");
        assert!(matches!(append, TxnOutcome::Committed(_)));
        assert_eq!(
            read_marker_count(),
            0,
            "a below-threshold append must not enter maybe_compact's marker read"
        );
    }

    #[test]
    fn an_append_that_commits_answers_committed_when_its_fold_fails() {
        let scratch = ScratchDir::new_named("append-fold-fails").expect("scratch");
        let mut store = EngineStore::open(&scratch.join("engine.db"), 1).expect("open store");
        let key = DocKey::new("ws", "main", "object").expect("key");
        store
            .write_with(&NoFaults, |tx| -> Result<(), CollabError> {
                tx.execute_batch(
                    "INSERT INTO versioned_workspaces (workspace_id, main_version_id) \
                     VALUES ('ws', 'main'); \
                     INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                     VALUES ('ws', 'object', 1); \
                     CREATE TRIGGER fold_refused BEFORE INSERT ON ydoc_snapshots \
                     WHEN NEW.up_to_seq > 0 BEGIN SELECT RAISE(FAIL, 'fold refused'); END;",
                )
                .map_err(map_sql)
            })
            .expect("seed parents and refuse every fold");
        ensure_marker(
            &mut store,
            &key,
            ContentKind::Plaintext,
            Regime::LocalOnly,
            &NoFaults,
            2,
        )
        .expect("ensure marker");

        let doc = Ydoc::wire();
        let mut cache = WriterDocCache::new();
        for seq in 1..=i64::from(DEFAULT_COMPACTION_THRESHOLD) {
            let update = doc.plaintext_insert(0, "x");
            let append = record_local_update(
                &mut store,
                &mut cache,
                &key,
                &update,
                LocalAppend::default(),
                &NoFaults,
                2 + seq,
                |_tx, _outcome, _update_sha| Ok(()),
            )
            .expect("a committed append answers committed");
            assert!(matches!(append, TxnOutcome::Committed(ref app) if app.seq == seq));
        }
        let marker = read_marker(&store, &key)
            .expect("marker")
            .expect("marker row");
        assert_eq!(
            (marker.head_update_seq, marker.head_snapshot_seq),
            (i64::from(DEFAULT_COMPACTION_THRESHOLD), 0)
        );
    }

    #[test]
    fn a_local_append_under_body_in_a_format_two_note_is_refused_with_nothing_stored() {
        use yrs::updates::decoder::Decode;
        use yrs::{Map, ReadTxn, Transact, XmlFragment};

        let scratch = ScratchDir::new_named("format-two-append-under-body").expect("scratch");
        let mut store = EngineStore::open(&scratch.join("engine.db"), 1).expect("open store");
        let key = DocKey::new("ws", "main", "object").expect("key");
        store
            .write_with(&NoFaults, |tx| -> Result<(), CollabError> {
                tx.execute_batch(
                    "INSERT INTO versioned_workspaces (workspace_id, main_version_id) \
                     VALUES ('ws', 'main'); \
                     INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                     VALUES ('ws', 'object', 1);",
                )
                .map_err(map_sql)
            })
            .expect("seed parents");
        ensure_marker(
            &mut store,
            &key,
            ContentKind::Richdoc,
            Regime::LocalOnly,
            &NoFaults,
            2,
        )
        .expect("ensure marker");
        let marked = yrs::Doc::new();
        let meta = marked.get_or_insert_map(crate::ROOT_META);
        meta.insert(&mut marked.transact_mut(), "schemaVersion", 2.0);
        let note = Ydoc::wire();
        note.apply(
            &marked
                .transact()
                .encode_state_as_update_v1(&yrs::StateVector::default()),
        )
        .expect("format 2");
        note.rewrite_content_to_markdown(ContentKind::Richdoc, "Text\n")
            .expect("format-2 note");
        assert_eq!(note.note_schema_version(), 2);
        let mut warm = WriterDocCache::new();
        let append = |store: &mut EngineStore, cache: &mut WriterDocCache, update: &[u8]| {
            record_local_update(
                store,
                cache,
                &key,
                update,
                LocalAppend::default(),
                &NoFaults,
                3,
                |_tx, _outcome, _update_sha| Ok(()),
            )
        };
        let seeded = append(&mut store, &mut warm, &note.encode_full_state()).expect("seed");
        assert!(matches!(seeded, TxnOutcome::Committed(_)));
        let typed = yrs::Doc::with_client_id(7);
        let body = typed.get_or_insert_xml_fragment(crate::ROOT_BODY);
        typed
            .transact_mut()
            .apply_update(yrs::Update::decode_v1(&note.encode_full_state()).expect("decode"))
            .expect("load note");
        let before = typed.transact().state_vector();
        body.insert(
            &mut typed.transact_mut(),
            0,
            yrs::XmlTextPrelim::new("Typed"),
        );
        let under_body = typed.transact().encode_state_as_update_v1(&before);
        let stored = |store: &EngineStore| {
            let marker = read_marker(store, &key)
                .expect("marker")
                .expect("marker row");
            let note = load_persisted(store, &key).expect("load").expect("note");
            (marker.head_update_seq, note.doc.encode_full_state())
        };
        let kept = stored(&store);
        for mut cache in [warm, WriterDocCache::new()] {
            let refused = append(&mut store, &mut cache, &under_body);
            assert!(
                refused.as_ref().err().map(CollabError::code)
                    == Some("ydoc-update-outside-format-two-roots"),
                "{refused:?}"
            );
            assert_eq!(stored(&store), kept);
        }
    }

    #[test]
    fn a_stored_format_two_note_takes_a_bold_and_a_join_from_another_device() {
        use yrs::updates::decoder::Decode;
        use yrs::{Map, ReadTxn, Text, Transact};

        let scratch = ScratchDir::new_named("format-two-released-edits").expect("scratch");
        let mut store = EngineStore::open(&scratch.join("engine.db"), 1).expect("open store");
        let key = DocKey::new("ws", "main", "object").expect("key");
        store
            .write_with(&NoFaults, |tx| -> Result<(), CollabError> {
                tx.execute_batch(
                    "INSERT INTO versioned_workspaces (workspace_id, main_version_id) \
                     VALUES ('ws', 'main'); \
                     INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                     VALUES ('ws', 'object', 1);",
                )
                .map_err(map_sql)
            })
            .expect("seed parents");
        ensure_marker(
            &mut store,
            &key,
            ContentKind::Richdoc,
            Regime::LocalOnly,
            &NoFaults,
            2,
        )
        .expect("ensure marker");
        let marked = yrs::Doc::new();
        let meta = marked.get_or_insert_map(crate::ROOT_META);
        meta.insert(&mut marked.transact_mut(), "schemaVersion", 2.0);
        let note = Ydoc::wire();
        note.apply(
            &marked
                .transact()
                .encode_state_as_update_v1(&yrs::StateVector::default()),
        )
        .expect("format 2");
        note.rewrite_content_to_markdown(ContentKind::Richdoc, "ab\n\ncd\n")
            .expect("format-2 note");
        let seeded = record_local_update(
            &mut store,
            &mut WriterDocCache::new(),
            &key,
            &note.encode_full_state(),
            LocalAppend::default(),
            &NoFaults,
            3,
            |_tx, _outcome, _update_sha| Ok(()),
        )
        .expect("seed");
        assert!(matches!(seeded, TxnOutcome::Committed(_)));
        let head = store
            .read_with(|conn| load_doc_in(conn, &key))
            .expect("the stored head");
        let device = |edit: &dyn Fn(&mut yrs::TransactionMut, &yrs::TextRef)| {
            let other = yrs::Doc::with_client_id(7);
            let sequence = other.get_or_insert_text(crate::ydoc::ROOT_SEQUENCE);
            other
                .transact_mut()
                .apply_update(yrs::Update::decode_v1(&head.encode_full_state()).expect("decode"))
                .expect("load note");
            let before = other.transact().state_vector();
            edit(&mut other.transact_mut(), &sequence);
            let after = other.transact();
            after.encode_state_as_update_v1(&before)
        };
        let bold = yrs::types::Attrs::from([(
            std::sync::Arc::from("bold"),
            yrs::Any::from(std::collections::HashMap::<String, yrs::Any>::new()),
        )]);
        let bolded = device(&|txn, sequence| sequence.format(txn, 1, 2, bold.clone()));
        let joined = device(&|txn, sequence| sequence.remove_range(txn, 3, 1));
        for update in [bolded, joined] {
            assert_eq!(
                crate::inspect_update(&head, &update),
                crate::UpdateInspection::Admissible
            );
        }
    }
}

/// Replay uses the same publication guard as an ordinary live append.
pub fn require_recovery_write_in(tx: &Transaction<'_>, key: &DocKey) -> Result<(), CollabError> {
    crate::owner_outbox::draft::require_ordinary_write(tx, key)
}

#[allow(clippy::too_many_arguments)]
pub fn recovery_update_is_recorded_in(
    tx: &Transaction<'_>,
    key: &DocKey,
    original_path: &str,
    request_id: &str,
    update: &[u8],
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
) -> Result<bool, CollabError> {
    Ok(recovery_request_in(
        tx,
        key,
        original_path,
        request_id,
        update,
        actor_origin_id,
        attribution,
    )?
    .1
    .is_some())
}

#[allow(clippy::too_many_arguments)]
fn recovery_request_in(
    tx: &Transaction<'_>,
    key: &DocKey,
    original_path: &str,
    request_id: &str,
    update: &[u8],
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
) -> Result<(String, Option<i64>), CollabError> {
    let path_identity = format!("some:{}", crate::hex_sha256(original_path.as_bytes()));
    let update_sha = crate::hex_sha256(update);
    let restore_generation = crate::live_update_application::restore_generation(tx, key)?;
    let hash = crate::hex_sha256(format!(
        "ydoc-record-v6{sep}{restore_generation:?}{sep}false{sep}{}{sep}{}{sep}{}{sep}{path_identity}{sep}{}{sep}{}",
        key.workspace_id, key.version_id, key.object_id, update_sha,
        serde_json::json!([actor_origin_id, attribution]), sep = char::from(0),
    ).as_bytes());
    let recorded: Option<(String, i64)> = tx
        .query_row(
            "SELECT payload_hash,result_seq FROM engine_requests WHERE request_id=?1",
            [request_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(map_sql)?;
    match recorded {
        Some((prior, seq)) if prior == hash => Ok((hash, Some(-seq))),
        Some(_) => Err(CollabError::IdempotencyKeyReused),
        None => Ok((hash, None)),
    }
}

/// Recovery retains each original request's ledger identity across a restart.
#[allow(clippy::too_many_arguments)]
pub fn record_recovery_update_in_tx(
    tx: &Transaction<'_>,
    key: &DocKey,
    original_path: &str,
    request_id: &str,
    update: &[u8],
    actor_origin_id: Option<&str>,
    attribution: Option<&ChangeAttribution>,
    now_ms: i64,
) -> Result<AppendOutcome, CollabError> {
    require_recovery_write_in(tx, key)?;
    let (hash, recorded) = recovery_request_in(
        tx,
        key,
        original_path,
        request_id,
        update,
        actor_origin_id,
        attribution,
    )?;
    if let Some(seq) = recorded {
        return Ok(AppendOutcome {
            settlement_requested: false,
            seq,
            deduped: true,
            emit_outbound: false,
            record_facts: None,
        });
    }
    let outcome = record_update_in_tx(tx, key, update, actor_origin_id, attribution, now_ms)?;
    tx.execute("INSERT INTO engine_requests(request_id,payload_hash,result_seq,committed_at,kind) VALUES(?1,?2,?3,?4,'ydoc')",
        rusqlite::params![request_id,hash,-outcome.seq,now_ms]).map_err(map_sql)?;
    Ok(outcome)
}

#[cfg(test)]
#[path = "durable/passive_cache_tests.rs"]
mod passive_cache_tests;

#[cfg(test)]
mod base_replay_tests {
    use super::*;
    use crate::replay_parity::base_deleting_a_whole_emoji_for_test as whole_emoji_deleted;
    use dohc_engine_storage::NoFaults;
    use dohc_test_scratch::ScratchDir;

    const SEED: &str = "INSERT INTO versioned_workspaces(workspace_id,main_version_id)         VALUES('ws','main'); INSERT INTO file_objects(workspace_id,object_id,created_at_ms)         VALUES('ws','object',0);";

    fn opened() -> (ScratchDir, EngineStore, DocKey) {
        let scratch = ScratchDir::new_named("base-replay").expect("scratch");
        let mut store = EngineStore::open(&scratch.join("engine.db"), 0).expect("open store");
        store
            .write_with(&NoFaults, |tx| {
                tx.execute_batch(SEED).map_err(map_sql)?;
                Ok::<_, CollabError>(())
            })
            .expect("seed");
        let key = DocKey::new("ws", "main", "object").expect("key");
        (scratch, store, key)
    }

    fn claim(
        store: &mut EngineStore,
        key: &DocKey,
        base: &[u8],
    ) -> Result<TxnOutcome<ClaimOutcome>, CollabError> {
        claim_base(store, key, ContentKind::Plaintext, base, &NoFaults, 1)
    }

    #[test]
    fn refuses_a_base_whose_delete_splits_an_emoji() {
        let (_scratch, mut store, key) = opened();
        let base = crate::replay_parity::base_splitting_an_emoji_for_test();
        let claimed = claim(&mut store, &key, &base).map(drop);
        let refused = matches!(claimed, Err(CollabError::ReplayParityViolation { .. }));
        assert!(refused, "{claimed:?}");
        assert_eq!(store.table_row_count("ydoc_docs").expect("count"), 0);
        assert_eq!(store.table_row_count("ydoc_snapshots").expect("count"), 0);
    }

    #[test]
    fn claims_a_base_whose_delete_takes_a_whole_emoji() {
        let (_scratch, mut store, key) = opened();
        let claimed = claim(&mut store, &key, &whole_emoji_deleted());
        let claimed = matches!(
            claimed,
            Ok(TxnOutcome::Committed(ClaimOutcome::Claimed { .. }))
        );
        assert!(claimed);
    }

    #[test]
    fn keeps_its_base_when_the_one_that_would_replace_it_splits_an_emoji() {
        let (_scratch, mut store, key) = opened();
        let kept = whole_emoji_deleted();
        let later = BaseRelayCoordinate::new("first", 0, 5).expect("coordinate");
        let earlier = BaseRelayCoordinate::new("second", 0, 3).expect("coordinate");
        let kind = ContentKind::Plaintext;
        let first = claim_base_at_relay(&mut store, &key, kind, &kept, &later, &NoFaults, 1);
        assert!(first.is_ok());
        let split = crate::replay_parity::base_splitting_an_emoji_for_test();
        let replaced = claim_base_at_relay(&mut store, &key, kind, &split, &earlier, &NoFaults, 2);
        let replaced = replaced.map(drop);
        let refused = matches!(replaced, Err(CollabError::ReplayParityViolation { .. }));
        assert!(refused, "{replaced:?}");
        let marker = read_marker(&store, &key)
            .expect("marker")
            .expect("a marker");
        assert_eq!(marker.lineage_claim_id, Some(crate::hex_sha256(&kept)));
    }

    #[test]
    fn a_losing_base_that_splits_an_emoji_changes_nothing() {
        let (_scratch, mut store, key) = opened();
        let kept = whole_emoji_deleted();
        let earlier = BaseRelayCoordinate::new("first", 0, 3).expect("coordinate");
        let later = BaseRelayCoordinate::new("second", 0, 5).expect("coordinate");
        let kind = ContentKind::Plaintext;
        let first = claim_base_at_relay(&mut store, &key, kind, &kept, &earlier, &NoFaults, 1);
        assert!(first.is_ok());
        let before = read_marker(&store, &key).expect("marker");
        let split = crate::replay_parity::base_splitting_an_emoji_for_test();
        let lost = claim_base_at_relay(&mut store, &key, kind, &split, &later, &NoFaults, 2);
        let lost = matches!(
            lost,
            Ok(TxnOutcome::Committed(ClaimOutcome::AlreadyWon { .. }))
        );
        assert!(lost);
        assert_eq!(read_marker(&store, &key).expect("marker"), before);
        assert_eq!(store.table_row_count("ydoc_snapshots").expect("count"), 1);
    }

    #[test]
    fn a_stored_base_that_splits_an_emoji_still_resumes() {
        let (_scratch, mut store, key) = opened();
        let split = crate::replay_parity::base_splitting_an_emoji_for_test();
        let doc = Ydoc::wire();
        doc.apply(&split).expect("the stored base applies");
        let state_vector = doc.encode_state_vector();
        store
            .write_with(&NoFaults, |tx| {
                let claim = put_binary_blob_with_sha(tx, &split, &crate::hex_sha256(&split))?;
                let vector = put_binary_blob(tx, &state_vector)?;
                tx.execute(
                    "INSERT INTO ydoc_docs (workspace_id, version_id, object_id, content_kind, \
                     regime, head_update_seq, head_snapshot_seq, lineage_claim_status, \
                     lineage_claim_id, updated_at_ms) \
                     VALUES ('ws', 'main', 'object', 'plaintext', 'replicated', 0, 0, \
                     'exact', ?1, 1)",
                    [&claim],
                )
                .map_err(map_sql)?;
                tx.execute(
                    "INSERT INTO ydoc_snapshots (workspace_id, version_id, object_id, \
                     up_to_seq, snapshot_blob_sha256, state_vector_blob_sha256, \
                     recorded_at_ms) VALUES ('ws', 'main', 'object', 0, ?1, ?2, 1)",
                    [&claim, &vector],
                )
                .map_err(map_sql)?;
                Ok::<_, CollabError>(())
            })
            .expect("install the stored lineage");
        let resumed = claim(&mut store, &key, &split);
        let ok = matches!(resumed, Ok(TxnOutcome::Committed(ClaimOutcome::Resumed)));
        assert!(ok, "{resumed:?}");
    }

    #[test]
    fn refuses_a_base_whose_insert_lands_inside_an_emoji() {
        let (_scratch, mut store, key) = opened();
        let mut base = vec![2, 1, 6, 0, 0x84, 5, 0, 1, b'X', 1, 5, 0, 4, 1, 9];
        base.extend_from_slice(crate::ROOT_PLAINTEXT.as_bytes());
        base.extend_from_slice(&[4, 0xf0, 0x9f, 0x98, 0x80, 0]);
        let reason = match claim(&mut store, &key, &base) {
            Err(CollabError::ReplayParityViolation { reason }) => reason,
            other => panic!("the base was not refused: {other:?}"),
        };
        assert!(reason.contains("insert boundary"), "{reason}");
        assert_eq!(store.table_row_count("ydoc_docs").expect("count"), 0);
    }

    #[test]
    fn claims_a_base_that_keeps_an_emoji() {
        let (_scratch, mut store, key) = opened();
        let writer = Ydoc::with_client_id(5);
        writer.plaintext_insert(0, "\u{1f600}X");
        let claimed = claim(&mut store, &key, &writer.encode_full_state());
        let claimed = matches!(
            claimed,
            Ok(TxnOutcome::Committed(ClaimOutcome::Claimed { .. }))
        );
        assert!(claimed);
        let persisted = load_persisted(&store, &key)
            .expect("load")
            .expect("a lineage");
        assert_eq!(persisted.doc.plaintext_string(), "\u{1f600}X");
    }
}
