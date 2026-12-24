//! The writer thread's cache of live Y.Docs. It serves the replay-parity gate's
//! base on cached local and remote append paths, so an append does
//! not pay a full `load_doc_in` reconstruction.
//!
//! ## The CACHE-VALID invariant
//!
//! An entry may serve as the gate base only when it is byte-replay-identical
//! to what `load_doc_in` would rebuild inside the same transaction. Logical
//! CRDT equality is not sufficient: yrs block splits are history-sensitive, and
//! the gate reads the base's delete-set endpoints. [`CacheTuple`] carries the
//! proof: every marker field that names the replay path, plus the sha of the
//! log row at the head seq. A hit requires the whole tuple to match inside the
//! caller's write transaction. Any mismatch is a miss, and the caller
//! reconstructs.
//!
//! ## Containment
//!
//! The cache serves local and remote parity-gate bases plus read-only
//! consumers: settle projection, resync, and final drain projection. Forced
//! compaction, close, `claim_base`, origination, and lineage successor always
//! fully reconstruct. Durable lineage bytes never come from the cache. An
//! update that is only being queued is judged on [`QueuedNote`], a separate
//! copy.
//! A resident writer cache never changes its frontier, tuple, map or
//! accounting inside a transaction. On a hit its document does take the
//! update there, after the row is written, because an update is judged on
//! the note it changes (`sound_note`) and that note is this document. yrs
//! cannot undo an apply, so the entry is marked first
//! ([`WriterDocCache::note_takes_update`]). A marked entry is served to
//! nobody but that transaction, which writes a remote update's Markdown from
//! it ([`RemoteAppendProbe::applied_note`]), and only the step that has
//! verified the append's commit unmarks it. Every other way out of the
//! transaction leaves an entry that is removed by the hook that follows, or
//! never served and replaced by the next install. A transaction cache advances a private copy and is discarded on
//! rollback. The check-4 scratch applies a gated candidate in place, so the
//! transaction probe keeps it only after an exact commit and evicts it after
//! any rollback or post-mutation refusal.
//!
//! One workspace store has one writer thread (`worker_main`), and the cache is
//! a plain local of that thread. The head-row sha probe is defense in depth.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};

use dohc_engine_storage::{EngineStore, TxnOutcome};
use rusqlite::{Connection, OptionalExtension};

use crate::durable::{
    binary_blob_for_gate, latest_snapshot, map_sql, read_marker_in, AppendOutcome, Marker,
};
use crate::error::CollabError;
use crate::replay_parity::{IntegratedFrontier, IntegratedFrontierDelta};
use crate::ydoc::Ydoc;
use crate::DocKey;

/// Hard cap on resident entries.
const MAX_ENTRIES: usize = 16;
/// Encoded-wire-byte budget across all entries. It does not bound in-memory size.
const MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;

/// The durable coordinates that name one exact replay path. Two lineage states
/// with equal tuples replay the same byte sequence, except a lineage reset that
/// later rebuilds the same coordinates over different history. Every such reset
/// must call [`WriterDocCache::remove`].
#[derive(Debug, Clone, PartialEq, Eq)]
struct CacheTuple {
    head_update_seq: i64,
    head_snapshot_seq: i64,
    lineage_claim_id: Option<String>,
    lineage_epoch_tag: Option<String>,
    /// Sha of the log row at `head_update_seq`; `None` when the head is folded
    /// into the snapshot (`head_update_seq == head_snapshot_seq`).
    head_row_sha: Option<String>,
}

impl CacheTuple {
    fn from_marker(marker: &Marker, head_row_sha: Option<String>) -> Self {
        CacheTuple {
            head_update_seq: marker.head_update_seq,
            head_snapshot_seq: marker.head_snapshot_seq,
            lineage_claim_id: marker.lineage_claim_id.clone(),
            lineage_epoch_tag: marker.lineage_epoch_tag.clone(),
            head_row_sha,
        }
    }

    fn after_append(marker: &Marker, seq: i64, update_sha: &str) -> Self {
        let mut tuple = Self::from_marker(marker, Some(update_sha.to_owned()));
        tuple.head_update_seq = seq;
        tuple
    }

    fn read_for_marker(
        conn: &Connection,
        key: &DocKey,
        marker: &Marker,
    ) -> Result<Option<Self>, CollabError> {
        let head_row_sha = if marker.head_update_seq > marker.head_snapshot_seq {
            match head_row_sha(conn, key, marker.head_update_seq)? {
                Some(sha) => Some(sha),
                None => return Ok(None),
            }
        } else {
            None
        };
        Ok(Some(CacheTuple::from_marker(marker, head_row_sha)))
    }

    /// Read the current tuple from the caller's connection, or `None` when the
    /// marker is absent or torn (head row missing).
    fn read_current(conn: &Connection, key: &DocKey) -> Result<Option<Self>, CollabError> {
        let Some(marker) = read_marker_in(conn, key)? else {
            return Ok(None);
        };
        Self::read_for_marker(conn, key, &marker)
    }
}

fn head_row_sha(conn: &Connection, key: &DocKey, seq: i64) -> Result<Option<String>, CollabError> {
    conn.query_row(
        "SELECT update_blob_sha256 FROM ydoc_updates \
         WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3 AND seq = ?4",
        rusqlite::params![key.workspace_id, key.version_id, key.object_id, seq],
        |row| row.get(0),
    )
    .optional()
    .map_err(map_sql)
}

struct CacheEntry {
    doc: Ydoc,
    frontier: IntegratedFrontier,
    /// Full-state fork used only for replay-parity check 4. It is never served
    /// as content, promoted to `doc`, or used to produce durable bytes.
    gate_scratch: Option<PersistentGateScratch>,
    tuple: CacheTuple,
    approx_bytes: usize,
    last_used: Cell<u64>,
    /// Set while `doc` holds an update whose commit has not been verified.
    /// `tuple` still names the lineage without that update, and after a
    /// rollback it matches the store again, so the mark is all that tells
    /// this entry from a valid one.
    unverified: Cell<bool>,
}

type CachedGateArtifacts<'a> = (&'a Ydoc, &'a IntegratedFrontier, Option<&'a Ydoc>);

/// An update acknowledged and waiting to be drained, named by the hash its
/// stored bytes were read back under.
pub struct QueuedUpdate {
    pub sha256: String,
    pub bytes: Vec<u8>,
}

/// The note a drain of everything queued would leave: the lineage as its rows
/// rebuild it, with its queue applied in the order a drain takes it. The next
/// update to be acknowledged is judged on this. It is served to no reader and
/// no durable bytes come from it.
pub struct QueuedNote {
    key: DocKey,
    doc: Ydoc,
    /// Absent until the first update judged on this note scans it.
    frontier: Option<IntegratedFrontier>,
    gate_scratch: Option<Ydoc>,
    /// The lineage it was built on. `None` keeps it from being used again.
    tuple: Option<CacheTuple>,
    /// The hashes of the queued updates `doc` holds, in the order applied.
    applied: Vec<String>,
    approx_bytes: usize,
    last_used: u64,
}

impl QueuedNote {
    pub(crate) fn build(
        conn: &Connection,
        key: &DocKey,
        queued: &[QueuedUpdate],
    ) -> Result<Self, CollabError> {
        let tx = conn.unchecked_transaction().map_err(map_sql)?;
        let tuple = CacheTuple::read_current(&tx, key)?;
        let (doc, replayed_through) =
            crate::durable::replay_lineage::<CollabError>(&tx, key, &mut || Ok(()))?;
        for update in queued {
            // Judged when it was acknowledged.
            crate::sound_note::apply_unjudged(&doc, &update.bytes)?;
        }
        Ok(QueuedNote {
            key: key.clone(),
            doc,
            frontier: None,
            gate_scratch: None,
            // Rows that stop short of the head are not the lineage.
            tuple: tuple.filter(|tuple| tuple.head_update_seq == replayed_through),
            applied: queued.iter().map(|update| update.sha256.clone()).collect(),
            approx_bytes: 0,
            last_used: 0,
        })
    }

    fn stands_for(&self, tuple: &CacheTuple, queued: &[QueuedUpdate]) -> bool {
        self.tuple.as_ref() == Some(tuple)
            && self.applied.len() == queued.len()
            && self
                .applied
                .iter()
                .zip(queued)
                .all(|(applied, update)| *applied == update.sha256)
    }

    /// Judge `bytes` as the drain will, by applying it. Whether the note may
    /// be used again: after a refusal it holds the update all the same, so
    /// the caller drops it.
    pub(crate) fn take_update(&mut self, bytes: &[u8]) -> Result<bool, CollabError> {
        let mut validation = crate::replay_parity::validate_replay_parity_for_cached_gate(
            &self.doc,
            self.frontier.as_ref(),
            self.gate_scratch.as_ref(),
            &mut false,
            bytes,
        )?;
        if let Some(rebuilt) = validation.rebuilt_scratch.take() {
            self.gate_scratch = Some(rebuilt);
        }
        let mut candidate = validation.candidate;
        candidate.stored(crate::sound_note::apply(&self.doc, bytes)?);
        if let Some(rebuilt) = validation.rebuilt_frontier.take() {
            // Built from this note just now. Later updates are charged as they
            // are taken.
            self.approx_bytes = 2 * approx_doc_bytes(&self.doc)
                + rebuilt.approx_bytes()
                + self.applied.iter().map(String::len).sum::<usize>();
            self.frontier = Some(rebuilt);
        } else {
            self.approx_bytes += 2 * bytes.len();
        }
        let sha256 = crate::hex_sha256(bytes);
        self.approx_bytes += sha256.len();
        self.applied.push(sha256);
        let frontier = self.frontier.as_mut().expect("the gate scanned the note");
        let before = frontier.approx_bytes();
        match frontier.advance(candidate, &self.doc) {
            Ok(true) => {}
            Ok(false) => self.gate_scratch = None,
            // The update is good. Only the note cannot be used again.
            Err(_) => return Ok(false),
        }
        self.approx_bytes = self
            .approx_bytes
            .saturating_sub(before)
            .saturating_add(frontier.approx_bytes());
        Ok(self.tuple.is_some())
    }
}

struct CacheInstall {
    doc: Ydoc,
    frontier: IntegratedFrontier,
    gate_scratch: Option<Ydoc>,
    candidate: IntegratedFrontierDelta,
}

struct PersistentGateScratch {
    doc: Ydoc,
    approx_bytes: usize,
}

impl PersistentGateScratch {
    fn new(doc: Ydoc) -> Self {
        let approx_bytes = approx_doc_bytes(&doc);
        PersistentGateScratch { doc, approx_bytes }
    }
}

fn approx_doc_bytes(doc: &Ydoc) -> usize {
    doc.encode_full_state()
        .len()
        .saturating_add(doc.pending_update_v1().map_or(0, |bytes| bytes.len()))
}

/// Hit/miss/maintenance counters (test evidence; negligible cost).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct CacheStats {
    pub hits: u64,
    pub misses: u64,
    pub installs: u64,
    pub advances: u64,
    pub removes: u64,
}

/// What one gate invocation observed, carried out of the append transaction so
/// the post-commit step knows how to advance the cache. Built only by
/// [`super::durable`]'s local append path.
#[derive(Default)]
pub(crate) struct GateBaseProbe {
    pub(crate) served: Option<ServedGateBase>,
    pub(crate) candidate: Option<IntegratedFrontierDelta>,
    /// Fresh post-candidate scratch when the entry had none at gate time.
    pub(crate) rebuilt_scratch: Option<Ydoc>,
    /// Set immediately before a resident scratch applies the candidate.
    pub(crate) scratch_mutated: bool,
    /// Set immediately before the resident note applies the candidate.
    pub(crate) note_applied: bool,
    commit: Option<CacheCommitToken>,
}

impl GateBaseProbe {
    /// Capture the transaction's final replay coordinates without making cache
    /// maintenance capable of failing the append.
    pub(crate) fn capture_commit(&mut self, conn: &Connection, key: &DocKey) {
        self.commit = Some(CacheCommitToken(
            CacheTuple::read_current(conn, key).ok().flatten(),
        ));
    }
}

pub(crate) struct ServedGateBase {
    pub(crate) source: GateBaseSource,
    /// The marker as observed inside the append transaction, at gate time.
    pub(crate) observed: Marker,
}

pub(crate) enum GateBaseSource {
    Hit,
    /// The note rebuilt inside the append transaction, with the appended
    /// update applied to it there, handed out with the frontier derived from
    /// that gate's scan of the note as it stood before the append, for a
    /// post-commit install.
    Rebuilt {
        doc: Ydoc,
        frontier: IntegratedFrontier,
    },
}

/// Proof carried from a remote admission transaction to post-commit
/// cache maintenance. The gate records the note it read and the sync caller
/// captures the transaction's final replay tuple after projection.
#[derive(Default)]
#[doc(hidden)]
pub struct RemoteAppendProbe {
    pub(crate) served: Option<ServedGateBase>,
    pub(crate) applied_seq: Option<i64>,
    pub(crate) candidate: Option<IntegratedFrontierDelta>,
    /// Fresh post-candidate scratch when the entry had none at gate time.
    pub(crate) rebuilt_scratch: Option<Ydoc>,
    /// Set immediately before a resident scratch applies the candidate.
    pub(crate) scratch_mutated: bool,
    /// Set immediately before the resident note applies the candidate.
    pub(crate) note_applied: bool,
    commit: Option<CacheCommitToken>,
}

impl RemoteAppendProbe {
    /// Capture the transaction's final replay coordinates. Call this after all
    /// envelope-side work that can affect the lineage and before returning the
    /// retained mutation outcome.
    #[doc(hidden)]
    pub fn capture_commit(&mut self, conn: &Connection, key: &DocKey) {
        self.commit = Some(CacheCommitToken(
            CacheTuple::read_current(conn, key).ok().flatten(),
        ));
    }

    /// The note as the admission left it, to write its Markdown from in the
    /// same transaction. `None` when only a load can answer. It can hold an
    /// update the transaction still rolls back, so nothing outside that
    /// transaction may read it.
    #[doc(hidden)]
    pub fn applied_note<'a>(
        &'a self,
        conn: &Connection,
        cache: &'a WriterDocCache,
        key: &DocKey,
    ) -> Result<Option<&'a Ydoc>, CollabError> {
        let note = match self.served.as_ref().map(|served| &served.source) {
            Some(GateBaseSource::Hit) => cache.entries.get(key).map(|entry| &entry.doc),
            Some(GateBaseSource::Rebuilt { doc, .. }) => Some(doc),
            // Nothing was appended, or the note was judged on a load.
            None => return cache.doc_for_consumer(conn, key),
        };
        #[cfg(any(test, debug_assertions))]
        if let Some(note) = note {
            let loaded = crate::durable::load_doc_in(conn, key)?;
            assert!(
                crate::replay_parity::structurally_equal_v2(&loaded, note)?,
                "the note an update was applied to diverges from its rows for {key:?}"
            );
        }
        Ok(note)
    }
}

/// The final replay coordinates observed after all in-transaction append work.
/// Only a normally committed outcome may consume this token.
struct CacheCommitToken(Option<CacheTuple>);

/// What an eviction can drop.
enum Resident {
    Entry,
    OwnerDraft,
    QueuedNote,
}

enum GateScratchAdvance {
    /// The cached append gate already applied this candidate in-transaction.
    AlreadyApplied,
    /// A cold check-4 replay produced the exact post-candidate scratch.
    Replace(Ydoc),
}

/// The single-writer-thread cache. `!Send` on purpose (it caches `Ydoc`s); it
/// lives and dies with the workspace store's worker thread.
#[derive(Default)]
pub struct WriterDocCache {
    pub reader_resolver: Option<std::sync::Arc<crate::reader_resolver::ReaderResolver>>,
    /// While a sync pass applies, whether the Markdown reader failed one of
    /// its checks. Not cached state.
    pub pass_check_failed: Option<Cell<bool>>,
    entries: HashMap<DocKey, CacheEntry>,
    owner_drafts: HashMap<DocKey, crate::owner_outbox::draft::CachedOwnerDraft>,
    /// The note the next update to be queued is judged on, for the one note
    /// last queued to.
    queued_note: Option<QueuedNote>,
    /// Not cached state: rows cannot be rebuilt from the store, so neither
    /// eviction nor [`Self::clear`] drops them.
    owner_layers: HashMap<DocKey, crate::owner_outbox::draft::OwnerLayer>,
    /// Keys of currently open live sessions: evicted last. Order-only state —
    /// a leaked pin (a session that never closes cleanly) affects eviction
    /// preference, never correctness.
    pinned: HashSet<DocKey>,
    tick: Cell<u64>,
    hits: Cell<u64>,
    misses: Cell<u64>,
    installs: u64,
    advances: u64,
    removes: u64,
    max_entries: Option<usize>,
    max_total_bytes: Option<usize>,
    /// Kept by the store's own generations, so [`Self::clear`] leaves it.
    released_tails: crate::live_update_application::ReleasedTails,
    /// Not cached state: [`Self::clear`] leaves it too.
    retirement_preparations: crate::live_update_application::RetirementPreparations,
}

impl WriterDocCache {
    /// The Stop preparations whose activations refuse local appends on this writer.
    pub fn retirement_preparations(
        &self,
    ) -> crate::live_update_application::RetirementPreparations {
        self.retirement_preparations.clone()
    }

    /// The protected tails the actor validated on `store`, shared with every
    /// synced row it decides there.
    pub fn released_tails(
        &self,
        store: &dohc_engine_storage::EngineStore,
    ) -> crate::live_update_application::ReleasedTails {
        self.released_tails.bound_to(store)
    }

    pub(crate) fn take_owner_draft(
        &mut self,
        key: &DocKey,
    ) -> Option<crate::owner_outbox::draft::CachedOwnerDraft> {
        self.owner_drafts.remove(key)
    }

    pub(crate) fn owner_layer(
        &self,
        key: &DocKey,
    ) -> Option<&crate::owner_outbox::draft::OwnerLayer> {
        self.owner_layers.get(key)
    }

    pub(crate) fn owner_layer_mut(
        &mut self,
        key: &DocKey,
    ) -> &mut crate::owner_outbox::draft::OwnerLayer {
        self.owner_layers.entry(key.clone()).or_default()
    }

    /// Drop the note's rows and the draft composed from them.
    pub fn clear_owner_layer(&mut self, key: &DocKey) {
        self.owner_layers.remove(key);
        self.remove(key);
    }

    /// The relay applied everything through `cursor`; its applied frame now
    /// carries what those rows held.
    pub fn drop_owner_rows_through(&mut self, key: &DocKey, cursor: i64) {
        if let Some(layer) = self.owner_layers.get_mut(key) {
            layer.drop_through(cursor);
        }
    }

    /// The relay applied the change at `cursor`. Rows and frames share one
    /// count, so the only row there is a delivery the relay took before its
    /// frame arrived.
    pub fn drop_owner_row_at(&mut self, key: &DocKey, cursor: i64) {
        if let Some(layer) = self.owner_layers.get_mut(key) {
            layer.drop_at(cursor);
        }
    }

    pub(crate) fn put_owner_draft(
        &mut self,
        key: DocKey,
        mut draft: crate::owner_outbox::draft::CachedOwnerDraft,
    ) {
        self.entries.remove(&key);
        self.drop_queued_note(&key);
        self.tick.set(self.tick.get() + 1);
        draft.last_used = self.tick.get();
        self.owner_drafts.insert(key, draft);
        self.evict_to_budget();
    }

    pub fn new() -> Self {
        WriterDocCache::default()
    }

    /// A cache whose synced rows decide protection on `released_tails`,
    /// which its owner closes.
    pub fn with_released_tails(
        released_tails: crate::live_update_application::ReleasedTails,
    ) -> Self {
        WriterDocCache {
            released_tails,
            ..WriterDocCache::default()
        }
    }

    /// A cache with tiny limits so tests can exercise eviction without
    /// building 64 MiB of documents.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn with_limits_for_test(max_entries: usize, max_total_bytes: usize) -> Self {
        WriterDocCache {
            max_entries: Some(max_entries),
            max_total_bytes: Some(max_total_bytes),
            ..WriterDocCache::default()
        }
    }

    /// The kept note for `key` with exactly `queued` applied in that order, if
    /// the lineage is still the one it was built on. It leaves the cache
    /// either way: the update it takes next may never be queued.
    pub(crate) fn take_queued_note(
        &mut self,
        conn: &Connection,
        key: &DocKey,
        queued: &[QueuedUpdate],
    ) -> Result<Option<QueuedNote>, CollabError> {
        let Some(held) = self.queued_note.take_if(|held| held.key == *key) else {
            return Ok(None);
        };
        let Some(tuple) = CacheTuple::read_current(conn, key)? else {
            return Ok(None);
        };
        if !held.stands_for(&tuple, queued) {
            return Ok(None);
        }
        // As a cache hit does, prove it against a rebuild in every test and
        // debug build.
        #[cfg(any(test, debug_assertions))]
        {
            let fresh = QueuedNote::build(conn, key, queued)?;
            assert!(
                crate::replay_parity::structurally_equal_v2(&fresh.doc, &held.doc)?,
                "the kept queued note diverges from its rows and queue for {key:?}"
            );
            if let Some(frontier) = &held.frontier {
                frontier.assert_matches_doc(&held.doc)?;
            }
        }
        self.hits.set(self.hits.get() + 1);
        Ok(Some(held))
    }

    /// Keep the note an update was just judged on, now that the update is
    /// queued.
    pub fn keep_queued_note(&mut self, mut note: QueuedNote) {
        if note.approx_bytes > self.max_total_bytes() {
            // Keeping it would only push every other note out first.
            self.queued_note = None;
            return;
        }
        self.tick.set(self.tick.get() + 1);
        note.last_used = self.tick.get();
        self.queued_note = Some(note);
        self.evict_to_budget();
    }

    /// Its lineage moved on, so it can never be used again.
    fn drop_queued_note(&mut self, key: &DocKey) {
        self.queued_note.take_if(|held| held.key == *key);
    }

    fn touch(&self, entry: &CacheEntry) {
        self.tick.set(self.tick.get() + 1);
        entry.last_used.set(self.tick.get());
    }

    /// Tuple-validated base plus both parity companions for cached local and
    /// remote appends.
    pub(crate) fn base_frontier_and_scratch_for_gate(
        &self,
        conn: &Connection,
        key: &DocKey,
        marker: &Marker,
    ) -> Result<Option<CachedGateArtifacts<'_>>, CollabError> {
        let Some(entry) = self.validated_entry(conn, key, marker)? else {
            return Ok(None);
        };
        // This assertion deliberately sits outside replay_parity's
        // catch_unwind so a poisoned frontier fails the debug/test process
        // loudly instead of being mapped to an ordinary gate refusal.
        #[cfg(any(test, debug_assertions))]
        entry.frontier.assert_matches_doc(&entry.doc)?;
        Ok(Some((
            &entry.doc,
            &entry.frontier,
            entry.gate_scratch.as_ref().map(|scratch| &scratch.doc),
        )))
    }

    /// Mark `key`'s entry before its note applies an update inside the
    /// append's transaction. From here the entry is served to nobody until
    /// [`Self::advance_committed`] has seen that append's commit verified.
    pub(crate) fn note_takes_update(&self, key: &DocKey) {
        if let Some(entry) = self.entries.get(key) {
            entry.unverified.set(true);
        }
    }

    /// Drop what a failed or rolled-back gate left changed. The database
    /// transaction rolls back, but yrs cannot: a note that applied the
    /// update goes with its whole entry, and a scratch that did is rebuilt
    /// cold on the next gate.
    fn drop_unverified(&mut self, key: &DocKey, note_applied: bool, scratch_mutated: bool) {
        if note_applied || self.holds_unverified(key) {
            self.remove(key);
        } else if scratch_mutated {
            self.evict_gate_scratch(key);
        }
    }

    fn holds_unverified(&self, key: &DocKey) -> bool {
        self.entries
            .get(key)
            .is_some_and(|entry| entry.unverified.get())
    }

    /// A cached-local gate failed after the resident note or check-4 scratch
    /// applied the candidate.
    pub(crate) fn finish_local_gate_error(&mut self, key: &DocKey, probe: &GateBaseProbe) {
        self.drop_unverified(key, probe.note_applied, probe.scratch_mutated);
    }

    /// A remote transaction failed or rolled back after the
    /// resident note or check-4 scratch applied the candidate.
    #[doc(hidden)]
    pub fn finish_remote_gate_error(&mut self, key: &DocKey, probe: &RemoteAppendProbe) {
        self.drop_unverified(key, probe.note_applied, probe.scratch_mutated);
    }

    /// Serve a read-only consumer after validating the entry against the
    /// current durable replay tuple. A miss leaves reconstruction to the
    /// caller, preserving each consumer's existing absence/error semantics.
    pub fn doc_for_consumer(
        &self,
        conn: &Connection,
        key: &DocKey,
    ) -> Result<Option<&Ydoc>, CollabError> {
        let Some(marker) = read_marker_in(conn, key)? else {
            self.misses.set(self.misses.get() + 1);
            return Ok(None);
        };
        Ok(self
            .validated_entry(conn, key, &marker)?
            .map(|entry| &entry.doc))
    }

    /// Read immediately after `finish_local_append` validated and advanced this
    /// transaction's private entry. An evicted entry requires reconstruction.
    pub(crate) fn missing_updates_after_append(&self, key: &DocKey) -> Option<bool> {
        self.entries
            .get(key)
            .filter(|entry| !entry.unverified.get())
            .map(|entry| entry.doc.has_missing_updates())
    }

    fn validated_entry(
        &self,
        conn: &Connection,
        key: &DocKey,
        marker: &Marker,
    ) -> Result<Option<&CacheEntry>, CollabError> {
        let Some(entry) = self.entries.get(key) else {
            self.misses.set(self.misses.get() + 1);
            return Ok(None);
        };
        // Its note holds an update no verified commit stands behind, and its
        // tuple cannot say so.
        if entry.unverified.get() {
            self.misses.set(self.misses.get() + 1);
            return Ok(None);
        }
        // O(1) head-row probe: the row at the head seq must hold exactly the
        // sha the entry advanced with. A folded head (head == snapshot seq)
        // has no row and the tuple must agree.
        let current = CacheTuple::read_for_marker(conn, key, marker)?;
        if current.as_ref() != Some(&entry.tuple) {
            self.misses.set(self.misses.get() + 1);
            return Ok(None);
        }

        // Differential check: in every test/debug build, a hit re-proves
        // CACHE-VALID against a fresh reconstruction, so the whole debug test
        // fleet checks the invariant on every cache-served gate. The v2
        // predicate compares canonical full-state wire topology, decoded state
        // vectors, and pending internals. It never compares raw re-encode or
        // encoded state-vector bytes because HashMap key order is semantically
        // inert and can differ across Y.Doc instances.
        #[cfg(any(test, debug_assertions))]
        {
            use crate::replay_parity::structurally_equal_v2;
            let fresh = crate::durable::load_doc_in(conn, key)?;
            assert!(
                structurally_equal_v2(&fresh, &entry.doc)?,
                "CACHE-VALID violated: cached Y.Doc structure \
                 diverges from load_doc_in for {key:?}"
            );
        }

        self.hits.set(self.hits.get() + 1);
        self.touch(entry);
        Ok(Some(entry))
    }

    /// Advance or install the entry after a remote append and its
    /// admission transaction committed. The final tuple proves that the
    /// transaction changed the replay path by exactly the gated candidate.
    /// This includes a retained mutation whose projection was refused.
    #[doc(hidden)]
    pub fn finish_remote_append(&mut self, key: &DocKey, update: &[u8], probe: RemoteAppendProbe) {
        let RemoteAppendProbe {
            served,
            applied_seq,
            candidate,
            rebuilt_scratch,
            scratch_mutated,
            note_applied,
            commit,
        } = probe;
        let Some(served) = served else {
            if applied_seq.is_some() {
                // A row was appended to a note judged on a reload. What the
                // cache holds for the key no longer names the head.
                self.remove(key);
            } else {
                // Nothing was appended: a dedupe, or an update refused after
                // the gate whose savepoint alone rolled back.
                self.drop_unverified(key, note_applied, scratch_mutated);
            }
            return;
        };
        let (Some(seq), Some(candidate), Some(CacheCommitToken(Some(fresh)))) =
            (applied_seq, candidate, commit)
        else {
            self.remove(key);
            return;
        };
        let update_sha = crate::hex_sha256(update);
        let expected = CacheTuple::after_append(&served.observed, seq, &update_sha);
        if seq != served.observed.head_update_seq + 1 || fresh != expected {
            self.remove(key);
            return;
        }
        let scratch_advance = match (scratch_mutated, rebuilt_scratch) {
            (true, None) => GateScratchAdvance::AlreadyApplied,
            (false, Some(scratch)) => GateScratchAdvance::Replace(scratch),
            _ => {
                self.remove(key);
                return;
            }
        };
        match served.source {
            GateBaseSource::Hit => {
                self.advance_committed(key, update, candidate, fresh, scratch_advance)
            }
            GateBaseSource::Rebuilt { doc, frontier } => {
                let GateScratchAdvance::Replace(scratch) = scratch_advance else {
                    self.remove(key);
                    return;
                };
                self.install_committed(
                    key,
                    CacheInstall {
                        doc,
                        frontier,
                        gate_scratch: Some(scratch),
                        candidate,
                    },
                    fresh,
                )
            }
        }
    }

    /// Advance or install the entry for one committed, genuinely-new local
    /// append. The end-of-transaction token proves that the commit changed the
    /// replay path by exactly this append: the head advanced by one, its row
    /// holds `update_sha`, and every other tuple field is unchanged. An
    /// in-transaction base origination or an extra append removes the entry.
    /// Cache maintenance never fails the append.
    pub(crate) fn finish_local_append(
        &mut self,
        key: &DocKey,
        outcome: &TxnOutcome<AppendOutcome>,
        update: &[u8],
        update_sha: &str,
        probe: GateBaseProbe,
    ) {
        match outcome {
            TxnOutcome::Committed(app) if app.deduped => {
                // A dedupe changed nothing: the entry (if any) is still valid.
                // It returns before the gate, so no note took anything.
                self.drop_unverified(key, probe.note_applied, false);
            }
            TxnOutcome::Committed(app) => {
                let GateBaseProbe {
                    served,
                    candidate,
                    rebuilt_scratch,
                    scratch_mutated,
                    note_applied: _,
                    commit,
                } = probe;
                let Some(served) = served else {
                    // A non-deduped append that never reached the gate is
                    // unexpected; fail safe.
                    self.remove(key);
                    return;
                };
                let Some(CacheCommitToken(Some(fresh))) = commit else {
                    self.remove(key);
                    return;
                };
                let Some(candidate) = candidate else {
                    self.remove(key);
                    return;
                };
                let observed = &served.observed;
                let expected = CacheTuple::after_append(observed, app.seq, update_sha);
                let exactly_this_append =
                    app.seq == observed.head_update_seq + 1 && fresh == expected;
                if !exactly_this_append {
                    self.remove(key);
                    return;
                }
                let scratch_advance = match (scratch_mutated, rebuilt_scratch) {
                    (true, None) => GateScratchAdvance::AlreadyApplied,
                    (false, Some(scratch)) => GateScratchAdvance::Replace(scratch),
                    _ => {
                        self.remove(key);
                        return;
                    }
                };
                match served.source {
                    GateBaseSource::Hit => {
                        self.advance_committed(key, update, candidate, fresh, scratch_advance)
                    }
                    GateBaseSource::Rebuilt { doc, frontier } => {
                        let GateScratchAdvance::Replace(scratch) = scratch_advance else {
                            self.remove(key);
                            return;
                        };
                        self.install_committed(
                            key,
                            CacheInstall {
                                doc,
                                frontier,
                                gate_scratch: Some(scratch),
                                candidate,
                            },
                            fresh,
                        )
                    }
                }
            }
            // Durable-but-unacked: the head advanced without a verified
            // advancement path. Fail safe.
            TxnOutcome::Crashed { committed: true } => self.remove(key),
            // The rows rolled back. A note or scratch that already applied
            // the candidate cannot.
            TxnOutcome::Crashed { committed: false } => {
                self.drop_unverified(key, probe.note_applied, probe.scratch_mutated);
            }
        }
    }

    /// Bring the entry to the lineage as one verified commit of `applied`
    /// left it. The caller has checked the commit's token and coordinates.
    /// This is the only place an entry's mark is cleared.
    fn advance_committed(
        &mut self,
        key: &DocKey,
        applied: &[u8],
        candidate: IntegratedFrontierDelta,
        tuple: CacheTuple,
        scratch_advance: GateScratchAdvance,
    ) {
        self.drop_queued_note(key);
        let Some(entry) = self.entries.get_mut(key) else {
            return;
        };
        // The hit arm marked the entry and applied these bytes to its note.
        if !entry.unverified.get() {
            self.remove(key);
            return;
        }
        let previous_frontier_bytes = entry.frontier.approx_bytes();
        let Ok(folded) = entry.frontier.advance(candidate, &entry.doc) else {
            self.remove(key);
            return;
        };
        let frontier_bytes = entry.frontier.approx_bytes();
        entry.tuple = tuple;
        entry.approx_bytes = entry
            .approx_bytes
            .saturating_sub(previous_frontier_bytes)
            .saturating_add(applied.len())
            .saturating_add(frontier_bytes);

        let scratch_valid = match scratch_advance {
            GateScratchAdvance::AlreadyApplied => {
                if let Some(scratch) = entry.gate_scratch.as_mut() {
                    scratch.approx_bytes = scratch.approx_bytes.saturating_add(applied.len());
                    entry.approx_bytes = entry.approx_bytes.saturating_add(applied.len());
                    true
                } else {
                    false
                }
            }
            GateScratchAdvance::Replace(doc) => {
                if let Some(previous) = entry.gate_scratch.take() {
                    entry.approx_bytes = entry.approx_bytes.saturating_sub(previous.approx_bytes);
                }
                let replacement = PersistentGateScratch::new(doc);
                entry.approx_bytes = entry.approx_bytes.saturating_add(replacement.approx_bytes);
                entry.gate_scratch = Some(replacement);
                true
            }
        };
        if !scratch_valid {
            self.remove(key);
            return;
        }
        if !folded {
            self.evict_gate_scratch(key);
        }
        self.advances += 1;
        let entry = &self.entries[key];
        // Note, frontier, tuple and scratch now all stand at the commit.
        entry.unverified.set(false);
        self.touch(entry);
        self.evict_to_budget();
    }

    /// Warm the cache from the note rebuilt inside the just-committed
    /// transaction, which took the committed candidate there, and the
    /// frontier of the note as it stood before, advanced with that candidate.
    fn install_committed(&mut self, key: &DocKey, install: CacheInstall, tuple: CacheTuple) {
        self.drop_queued_note(key);
        let CacheInstall {
            doc,
            mut frontier,
            gate_scratch,
            candidate,
        } = install;
        let Ok(folded) = frontier.advance(candidate, &doc) else {
            self.remove(key);
            return;
        };
        let gate_scratch = gate_scratch
            .filter(|_| folded)
            .map(PersistentGateScratch::new);
        let approx_bytes = approx_doc_bytes(&doc)
            .saturating_add(frontier.approx_bytes())
            .saturating_add(
                gate_scratch
                    .as_ref()
                    .map_or(0, |scratch| scratch.approx_bytes),
            );
        if approx_bytes > self.max_total_bytes() {
            self.remove(key);
            return;
        }
        let entry = CacheEntry {
            doc,
            frontier,
            gate_scratch,
            tuple,
            approx_bytes,
            last_used: Cell::new(0),
            unverified: Cell::new(false),
        };
        self.touch(&entry);
        self.entries.insert(key.clone(), entry);
        self.installs += 1;
        self.evict_to_budget();
    }

    /// Re-base the entry across a compaction: the freshly minted snapshot IS
    /// the whole replay path (head == snapshot seq), so rebuilding from its
    /// bytes preserves replay-path equality. Anything unexpected (a torn read,
    /// a different latest snapshot, a head past the fold) removes the entry.
    #[doc(hidden)]
    pub fn note_compacted(
        &mut self,
        store: &EngineStore,
        key: &DocKey,
        up_to_seq: i64,
        snapshot_sha: &str,
    ) {
        if !self.entries.contains_key(key) {
            return;
        }
        if self.holds_unverified(key) {
            self.remove(key);
            return;
        }
        let read = store.read_with(|conn| -> Result<_, CollabError> {
            let tuple = CacheTuple::read_current(conn, key)?;
            let snapshot = latest_snapshot(conn, key)?;
            let bytes = binary_blob_for_gate(conn, snapshot_sha)?;
            Ok((tuple, snapshot, bytes))
        });
        let Ok((Some(tuple), Some((latest_seq, latest_sha)), bytes)) = read else {
            self.remove(key);
            return;
        };
        let rebased = tuple.head_update_seq == up_to_seq
            && tuple.head_snapshot_seq == up_to_seq
            && tuple.head_row_sha.is_none()
            && latest_seq == up_to_seq
            && latest_sha == snapshot_sha;
        if !rebased {
            self.remove(key);
            return;
        }
        // Rebuild the companion from the exact snapshot bytes that now define
        // the replay path, never from a later re-encode of the applied doc.
        let Ok(frontier) = IntegratedFrontier::from_full_state_bytes(&bytes) else {
            self.remove(key);
            return;
        };
        let doc = Ydoc::wire();
        if doc.apply(&bytes).is_err() {
            self.remove(key);
            return;
        }
        // Rebuild both Y.Docs from the exact snapshot replay base. The
        // persistent scratch remains a full-state fork used only by check 4.
        let pending = doc.pending_update_v1();
        let Ok(gate_scratch) =
            crate::replay_parity::rebuild_persistent_gate_scratch(&bytes, pending.as_deref())
        else {
            self.remove(key);
            return;
        };
        let gate_scratch = PersistentGateScratch::new(gate_scratch);
        let approx_bytes = bytes
            .len()
            .saturating_add(frontier.approx_bytes())
            .saturating_add(gate_scratch.approx_bytes);
        let entry = CacheEntry {
            doc,
            frontier,
            gate_scratch: Some(gate_scratch),
            tuple,
            approx_bytes,
            last_used: Cell::new(0),
            unverified: Cell::new(false),
        };
        self.touch(&entry);
        self.entries.insert(key.clone(), entry);
        self.evict_to_budget();
    }

    /// Drop the entry for `key`. The mandatory hook for every lineage reset
    /// the tuple cannot see. Always safe: the next append misses and
    /// reconstructs.
    pub fn remove(&mut self, key: &DocKey) {
        if self.entries.remove(key).is_some() {
            self.removes += 1;
        }
        if self.owner_drafts.remove(key).is_some() {
            self.removes += 1;
        }
        self.drop_queued_note(key);
    }

    fn evict_gate_scratch(&mut self, key: &DocKey) {
        let Some(entry) = self.entries.get_mut(key) else {
            return;
        };
        if let Some(scratch) = entry.gate_scratch.take() {
            entry.approx_bytes = entry.approx_bytes.saturating_sub(scratch.approx_bytes);
        }
    }

    /// Drop every entry. Always safe.
    pub fn clear(&mut self) {
        self.removes += (self.entries.len() + self.owner_drafts.len()) as u64;
        self.entries.clear();
        self.owner_drafts.clear();
        self.queued_note = None;
    }

    /// Mark `key` as an open live session: its entry is evicted last.
    pub fn pin(&mut self, key: &DocKey) {
        // The pin set is order-only state; bound it so leaked pins (sessions
        // torn down without a close) cannot grow it unboundedly.
        if self.pinned.len() >= 256 {
            let entries = &self.entries;
            let drafts = &self.owner_drafts;
            self.pinned
                .retain(|pinned| entries.contains_key(pinned) || drafts.contains_key(pinned));
        }
        self.pinned.insert(key.clone());
    }

    /// Clear the live-session mark for `key`.
    pub fn unpin(&mut self, key: &DocKey) {
        self.pinned.remove(key);
    }

    pub fn stats(&self) -> CacheStats {
        CacheStats {
            hits: self.hits.get(),
            misses: self.misses.get(),
            installs: self.installs,
            advances: self.advances,
            removes: self.removes,
        }
    }

    /// Replace the cached doc without touching its tuple — a deliberately
    /// invalid entry for tests that prove the differential check catches a
    /// doc/tuple divergence. Never call outside tests.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn poison_doc_for_test(&mut self, key: &DocKey, doc: Ydoc) {
        if let Some(entry) = self.entries.get_mut(key) {
            entry.doc = doc;
        }
    }

    /// Corrupt one retained live identity without changing the doc or tuple.
    /// The next cached serve must trip the FR1-VALID oracle.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn poison_frontier_for_test(&mut self, key: &DocKey) {
        if let Some(entry) = self.entries.get_mut(key) {
            entry.frontier.poison_identity_for_test();
        }
    }

    /// Replace the check-4 scratch with an empty document without changing its
    /// tuple. The next cached gate must trip FR2-VALID.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn poison_gate_scratch_for_test(&mut self, key: &DocKey) {
        if let Some(entry) = self.entries.get_mut(key) {
            let replacement = PersistentGateScratch::new(Ydoc::wire());
            if let Some(previous) = entry.gate_scratch.replace(replacement) {
                entry.approx_bytes = entry.approx_bytes.saturating_sub(previous.approx_bytes);
            }
            entry.approx_bytes = entry.approx_bytes.saturating_add(
                entry
                    .gate_scratch
                    .as_ref()
                    .expect("the poison scratch was just installed")
                    .approx_bytes,
            );
        }
    }

    /// Differential frontier evidence for mutation tests.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn frontier_matches_doc_for_test(&self, key: &DocKey) -> Result<Option<bool>, CollabError> {
        self.entries
            .get(key)
            .map(|entry| entry.frontier.matches_doc(&entry.doc))
            .transpose()
    }

    /// `(live identities, unsafe interiors, canonical deletion endpoints)`.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn frontier_fact_counts_for_test(&self, key: &DocKey) -> Option<(usize, usize, usize)> {
        self.entries
            .get(key)
            .map(|entry| entry.frontier.fact_counts())
    }

    /// Whether the check-4-only scratch is resident for this entry.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn gate_scratch_is_resident_for_test(&self, key: &DocKey) -> bool {
        self.entries
            .get(key)
            .is_some_and(|entry| entry.gate_scratch.is_some())
    }

    /// FR2's exact observation comparison against the writer replay base.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn gate_scratch_matches_doc_for_test(
        &self,
        key: &DocKey,
    ) -> Result<Option<bool>, CollabError> {
        self.entries
            .get(key)
            .and_then(|entry| {
                entry
                    .gate_scratch
                    .as_ref()
                    .map(|scratch| (&entry.doc, &scratch.doc))
            })
            .map(|(doc, scratch)| {
                crate::replay_parity::persistent_gate_scratch_matches_base(doc, scratch)
            })
            .transpose()
    }

    /// `(writer doc + frontier, check-4 scratch)` approximate bytes.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn entry_byte_breakdown_for_test(&self, key: &DocKey) -> Option<(usize, usize)> {
        self.entries.get(key).map(|entry| {
            let scratch = entry
                .gate_scratch
                .as_ref()
                .map_or(0, |scratch| scratch.approx_bytes);
            (entry.approx_bytes.saturating_sub(scratch), scratch)
        })
    }

    /// Mark the entry and apply `update` to its note, as an append does
    /// inside its transaction, and stop there: no commit is ever verified.
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn note_takes_update_for_test(&self, key: &DocKey, update: &[u8]) {
        self.note_takes_update(key);
        if let Some(entry) = self.entries.get(key) {
            entry.doc.apply(update).expect("the update applies");
        }
    }

    /// Whether an entry is resident (test evidence for eviction/removal).
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn contains_for_test(&self, key: &DocKey) -> bool {
        self.entries.contains_key(key)
    }

    /// The cached doc's full-state encode (test evidence for byte-equality
    /// against a cold reconstruction).
    #[cfg(any(test, feature = "test-support"))]
    #[doc(hidden)]
    pub fn doc_full_state_for_test(&self, key: &DocKey) -> Option<Vec<u8>> {
        self.entries
            .get(key)
            .map(|entry| entry.doc.encode_full_state())
    }

    fn max_entries(&self) -> usize {
        self.max_entries.unwrap_or(MAX_ENTRIES)
    }

    fn max_total_bytes(&self) -> usize {
        self.max_total_bytes.unwrap_or(MAX_TOTAL_BYTES)
    }

    fn total_bytes(&self) -> usize {
        self.entries
            .values()
            .map(|entry| entry.approx_bytes)
            .chain(self.owner_drafts.values().map(|entry| entry.approx_bytes))
            .chain(self.queued_note.iter().map(|note| note.approx_bytes))
            .sum()
    }

    fn resident(&self) -> usize {
        self.entries.len() + self.owner_drafts.len() + usize::from(self.queued_note.is_some())
    }

    /// LRU eviction under the entry cap and byte budget; pinned (live-session)
    /// entries evict last, but the caps hold absolutely.
    fn evict_to_budget(&mut self) {
        while self.resident() > self.max_entries() || self.total_bytes() > self.max_total_bytes() {
            let victim = self
                .entries
                .iter()
                .map(|(key, entry)| (key, entry.last_used.get(), Resident::Entry))
                .chain(
                    self.owner_drafts
                        .iter()
                        .map(|(key, entry)| (key, entry.last_used, Resident::OwnerDraft)),
                )
                .chain(
                    self.queued_note
                        .iter()
                        .map(|note| (&note.key, note.last_used, Resident::QueuedNote)),
                )
                .min_by_key(|(key, tick, _)| (self.pinned.contains(*key), *tick))
                .map(|(key, _, kind)| (key.clone(), kind));
            let Some((victim, kind)) = victim else {
                return;
            };
            match kind {
                Resident::Entry => drop(self.entries.remove(&victim)),
                Resident::OwnerDraft => drop(self.owner_drafts.remove(&victim)),
                Resident::QueuedNote => self.queued_note = None,
            }
            self.removes += 1;
        }
    }
}
