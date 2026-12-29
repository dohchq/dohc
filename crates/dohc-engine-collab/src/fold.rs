//! Folding a large note's update log without holding the writer.
//!
//! A fold replays the whole note, encodes it, reads the snapshot back and
//! rebuilds the writer's cached copies from it. On a large note that takes
//! long enough to feel, and every save and open in the workspace waits for
//! the writer meanwhile. So for a large note the writer only copies the
//! stored bytes out, and a thread that never sees the store does the rest.
//! A later append to the same note commits the result.
//!
//! The commit happens only inside an append because other code compares a
//! note's head and snapshot sequences between two steps, and an unedited
//! note's must not move under it.
//!
//! When the thread cannot do it, the writer folds the note as it does a small
//! one, and [`OnWriter`] says why.
//!
//! Nothing here is trusted across the gap. The commit reads the snapshot and
//! rows again, and writes only if they are, hash for hash, the ones the
//! thread replayed. Rows appended meanwhile stay in the log past the new
//! snapshot, as they do after any fold. Until that commit the log is
//! untouched, so a crash loses only the work.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, TryRecvError};

use dohc_engine_storage::{get_binary_blob, EngineStore, FaultInjector, TxnOutcome};
use rusqlite::{Connection, OptionalExtension};

use crate::doc_cache::{QueuedNote, WriterDocCache};
use crate::durable::{
    latest_snapshot, map_sql, read_back, read_marker, read_marker_in, updates_after,
    write_head_snapshot_in_tx,
};
use crate::error::CollabError;
use crate::limits::{
    DEFAULT_COMPACTION_THRESHOLD, MAX_BACKGROUND_FOLD_BYTES, MAX_UNFOLDED_UPDATES,
    MIN_BACKGROUND_FOLD_BYTES,
};
use crate::ydoc::Ydoc;
use crate::DocKey;

/// Fold threads the process runs at once, whichever writers began them. The
/// writer keeps an ended one only while it keeps the note cached.
const MAX_FOLDS: usize = 2;
/// Rows the writer applies to the rebuilt note itself. More go back to the
/// thread, because each costs the writer as much as an append does.
const WRITER_ROWS: usize = 2;
/// How often rows go back to the thread before the writer folds instead.
const MAX_CATCH_UPS: u32 = 4;

/// A stored row, by its sequence and the hash of its bytes.
type Row = (i64, String);

/// Why the writer must fold a large note itself.
pub(crate) struct OnWriter(pub(crate) &'static str);

impl From<CollabError> for OnWriter {
    fn from(error: CollabError) -> Self {
        OnWriter(error.code())
    }
}

/// Leave to run one fold thread, held until that thread ends.
struct Permit;

static RUNNING: AtomicUsize = AtomicUsize::new(0);

impl Permit {
    fn take() -> Option<Self> {
        RUNNING
            .fetch_update(Ordering::AcqRel, Ordering::Acquire, |running| {
                (running < MAX_FOLDS).then_some(running + 1)
            })
            .ok()
            .map(|_| Permit)
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        RUNNING.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Stored bytes the process's folds hold, from the copy until they are freed.
struct Held(usize);

static HELD: AtomicUsize = AtomicUsize::new(0);

impl Held {
    /// `None` leaves the note to the writer, as an ended fold may wait long for
    /// its note's next append.
    fn take(bytes: usize) -> Option<Self> {
        let more = |held: usize| {
            held.checked_add(bytes)
                .filter(|held| *held <= MAX_BACKGROUND_FOLD_BYTES)
        };
        match HELD.fetch_update(Ordering::AcqRel, Ordering::Acquire, more) {
            Ok(_) => Some(Held(bytes)),
            Err(held) => {
                eprintln!(
                    "engine: the writer folds a large note itself: its {bytes} stored bytes and \
                     the {held} folds already hold exceed {MAX_BACKGROUND_FOLD_BYTES} bytes"
                );
                None
            }
        }
    }
}

impl Drop for Held {
    fn drop(&mut self) {
        HELD.fetch_sub(self.0, Ordering::AcqRel);
    }
}

/// Exactly what a fold replays.
struct Source {
    lineage_claim_id: Option<String>,
    lineage_epoch_tag: Option<String>,
    snapshot: Option<Row>,
    rows: Vec<Row>,
}

impl Source {
    /// Read in one transaction. A log that stops short of the marker's head is
    /// refused, as every load of the note refuses it: a fold would prune the
    /// evidence. One folded up to its head, or closed and emptied, has no rows.
    fn read(conn: &Connection, key: &DocKey) -> Result<Self, CollabError> {
        let marker = read_marker_in(conn, key)?.ok_or(CollabError::NoMarker)?;
        let snapshot = latest_snapshot(conn, key)?;
        let from = snapshot.as_ref().map_or(0, |(seq, _)| *seq);
        let rows = updates_after(conn, key, from)?;
        let last = rows.last().or(snapshot.as_ref());
        if last.map_or(0, |(seq, _)| *seq) != marker.head_update_seq {
            return Err(CollabError::Corrupt {
                reason: "a fold's updates stop short of the marker head".to_owned(),
            });
        }
        Ok(Source {
            lineage_claim_id: marker.lineage_claim_id,
            lineage_epoch_tag: marker.lineage_epoch_tag,
            rows,
            snapshot,
        })
    }

    /// The rows `now` holds past the ones `self` and then `applied` name, or
    /// `None` when `now` is not the same log grown longer.
    fn rows_since(&self, now: Source, applied: &[String]) -> Option<Vec<Row>> {
        let known = self.rows.len() + applied.len();
        let same = self.lineage_claim_id == now.lineage_claim_id
            && self.lineage_epoch_tag == now.lineage_epoch_tag
            && self.snapshot == now.snapshot
            && now.rows.len() >= known
            && now.rows.starts_with(&self.rows)
            && now.rows[self.rows.len()..known]
                .iter()
                .map(|(_, sha)| sha)
                .eq(applied);
        same.then(|| now.rows[known..].to_vec())
    }
}

struct Prepared {
    source: Source,
    /// The last sequence the snapshot holds.
    up_to: i64,
    snapshot: Vec<u8>,
    state_vector: Vec<u8>,
    /// The note as the snapshot and the rows taken since rebuild it.
    note: QueuedNote,
    catch_ups: u32,
    held: Vec<Held>,
}

enum Outcome {
    Ready(Box<Prepared>),
    /// The note waits for an update it lacks, so it cannot be folded yet.
    Waiting,
    Failed,
}

enum State {
    Running(Receiver<Outcome>),
    Done(Outcome),
}

struct Fold {
    key: DocKey,
    state: State,
}

impl Fold {
    /// Whether it is done.
    fn poll(&mut self) -> bool {
        if let State::Running(outcome) = &self.state {
            let outcome = match outcome.try_recv() {
                Err(TryRecvError::Empty) => return false,
                Err(TryRecvError::Disconnected) => Outcome::Failed,
                Ok(outcome) => outcome,
            };
            self.state = State::Done(outcome);
        }
        true
    }
}

/// Free `value` on another thread, as a large note's copies are slow to free.
/// Without a thread they are freed here.
pub(crate) fn free_elsewhere(value: impl Send + 'static) {
    let _ = std::thread::Builder::new().spawn(move || drop(value));
}

/// The folds of one writer.
#[derive(Default)]
pub(crate) struct Folds(Vec<Fold>);

impl Folds {
    pub(crate) fn forget(&mut self, key: &DocKey) {
        if let Some(at) = self.0.iter().position(|fold| fold.key == *key) {
            free_elsewhere(self.0.remove(at));
        }
    }

    pub(crate) fn retain_done(&mut self, keep: impl Fn(&DocKey) -> bool) {
        let mut dropped = |fold: &mut Fold| fold.poll() && !keep(&fold.key);
        while let Some(at) = self.0.iter_mut().position(&mut dropped) {
            free_elsewhere(self.0.remove(at));
        }
    }

    fn keep(&mut self, key: &DocKey, state: State) {
        self.0.push(Fold {
            key: key.clone(),
            state,
        });
    }

    fn start(
        &mut self,
        key: &DocKey,
        permit: Permit,
        work: impl FnOnce() -> Outcome + Send + 'static,
    ) -> Result<bool, OnWriter> {
        let (send, outcome) = std::sync::mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("dohc-note-fold".to_owned())
            .spawn(move || {
                let _permit = permit;
                let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
                // Nobody receives it once the note was closed or reset.
                let _ = send.send(done.unwrap_or(Outcome::Failed));
            })
            .map_err(|_| OnWriter("the fold's thread did not start"))?;
        self.keep(key, State::Running(outcome));
        Ok(true)
    }
}

/// Move `key`'s fold on after an append. `true` when that is all this append
/// needs. Otherwise the caller folds here and now: `false` for a note that
/// needs no thread, and an error for one the thread could not fold.
pub(crate) fn step(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<bool, OnWriter> {
    let marker = read_marker(store, key)?.ok_or(CollabError::NoMarker)?;
    let unfolded = marker.head_update_seq - marker.head_snapshot_seq;
    if unfolded < i64::from(DEFAULT_COMPACTION_THRESHOLD) {
        return Ok(true);
    }
    let at_bound = unfolded >= i64::from(MAX_UNFOLDED_UPDATES);
    let reused = cache.reused(key);
    let folds = cache.folds.get_or_insert_with(Folds::default);
    let mut prepared = None;
    if let Some(at) = folds.0.iter().position(|fold| fold.key == *key) {
        if !folds.0[at].poll() && !at_bound {
            return Ok(true);
        }
        match folds.0.remove(at).state {
            State::Running(_) => return Err(OnWriter("its fold still ran at the bound")),
            State::Done(Outcome::Failed) => return Err(OnWriter("its fold failed")),
            State::Done(Outcome::Waiting) if at_bound => {
                return Err(OnWriter("it waits for an update at the bound"));
            }
            State::Done(Outcome::Waiting) => return Ok(true),
            State::Done(Outcome::Ready(ready)) => prepared = Some(ready),
        }
    }
    let now = store.read_with(|conn| {
        let read = conn.unchecked_transaction().map_err(map_sql)?;
        Source::read(&read, key)
    })?;
    if let Some(prepared) = prepared {
        if let Some(rows) = prepared.source.rows_since(now, prepared.note.applied()) {
            return finish(store, cache, key, prepared, rows, at_bound, faults, now_ms);
        }
        // The note was folded or reset meanwhile. Start over.
        free_elsewhere(prepared);
        return if at_bound {
            Err(OnWriter("its log changed during its fold"))
        } else {
            Ok(true)
        };
    }
    if now.rows.is_empty() {
        // Another process folded or closed it since its marker was read above.
        return Ok(true);
    }
    let replayed: Vec<Row> = now.snapshot.iter().chain(&now.rows).cloned().collect();
    let bytes = store.read_with(|conn| stored_bytes(conn, &replayed))?;
    if bytes < MIN_BACKGROUND_FOLD_BYTES {
        return Ok(false);
    }
    if at_bound {
        return Err(OnWriter("its log reached the bound"));
    }
    // A note that leaves the cache between its edits takes its fold with it.
    if !reused {
        return Err(OnWriter("it was not cached"));
    }
    let Some(held) = Held::take(bytes) else {
        return Ok(false);
    };
    let Some(permit) = Permit::take() else {
        return Ok(true);
    };
    let blobs = store.read_with(|conn| read_blobs(conn, &replayed))?;
    let owned = key.clone();
    folds.start(key, permit, move || prepare(owned, now, blobs, held))
}

/// What `rows` hold, before any of it is read.
fn stored_bytes(conn: &Connection, rows: &[Row]) -> Result<usize, CollabError> {
    let mut size = conn
        .prepare_cached("SELECT byte_length FROM binary_blobs WHERE sha256 = ?1")
        .map_err(map_sql)?;
    let mut bytes = 0usize;
    for (_, sha) in rows {
        let length: Option<i64> = size
            .query_row([sha], |row| row.get(0))
            .optional()
            .map_err(map_sql)?;
        let length = usize::try_from(length.unwrap_or(0)).map_err(|_| CollabError::Corrupt {
            reason: format!("blob {sha} has a negative length"),
        })?;
        bytes = length.saturating_add(bytes);
    }
    Ok(bytes)
}

/// The bytes of `rows`, checked against their stored lengths and hashes.
fn read_blobs(conn: &Connection, rows: &[Row]) -> Result<Vec<Vec<u8>>, CollabError> {
    rows.iter()
        .map(|(seq, sha)| {
            get_binary_blob(conn, sha)?.ok_or_else(|| CollabError::Corrupt {
                reason: format!("blob {sha} missing at seq {seq}"),
            })
        })
        .collect()
}

fn prepare(key: DocKey, source: Source, blobs: Vec<Vec<u8>>, held: Held) -> Outcome {
    let Some((up_to, _)) = source.rows.last().cloned() else {
        return Outcome::Failed;
    };
    let doc = Ydoc::wire();
    for bytes in &blobs {
        if doc.apply(bytes).is_err() {
            return Outcome::Failed;
        }
    }
    drop(blobs);
    if doc.has_pending_dependencies() {
        return Outcome::Waiting;
    }
    let snapshot = doc.encode_full_state();
    let Some((reread, frontier)) = read_back(&doc, &snapshot) else {
        return Outcome::Failed;
    };
    let state_vector = doc.encode_state_vector();
    drop(doc);
    let Ok(note) = QueuedNote::from_snapshot(
        key,
        reread,
        frontier,
        &snapshot,
        up_to,
        source.lineage_claim_id.clone(),
        source.lineage_epoch_tag.clone(),
    ) else {
        return Outcome::Failed;
    };
    Outcome::Ready(Box::new(Prepared {
        source,
        up_to,
        snapshot,
        state_vector,
        note,
        catch_ups: 0,
        held: vec![held],
    }))
}

/// Take `rows`, appended since the fold began, and commit it, or hand them to
/// the thread first when they are many.
#[allow(clippy::too_many_arguments)]
fn finish(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    mut prepared: Box<Prepared>,
    rows: Vec<Row>,
    at_bound: bool,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<bool, OnWriter> {
    let catch_up = rows.len() > WRITER_ROWS;
    if catch_up && (at_bound || prepared.catch_ups >= MAX_CATCH_UPS) {
        return Err(OnWriter("its edits outran its fold"));
    }
    if catch_up {
        let folds = cache.folds.get_or_insert_with(Folds::default);
        let Some(permit) = Permit::take() else {
            folds.keep(key, State::Done(Outcome::Ready(prepared)));
            return Ok(true);
        };
        let bytes = store.read_with(|conn| stored_bytes(conn, &rows))?;
        let Some(held) = Held::take(bytes) else {
            return Ok(false);
        };
        let blobs = store.read_with(|conn| read_blobs(conn, &rows))?;
        prepared.catch_ups += 1;
        prepared.held.push(held);
        return folds.start(key, permit, move || {
            if take_rows(&mut prepared.note, &blobs) {
                Outcome::Ready(prepared)
            } else {
                Outcome::Failed
            }
        });
    }
    let bytes = store.read_with(|conn| stored_bytes(conn, &rows))?;
    let Some(held) = Held::take(bytes) else {
        return Ok(false);
    };
    let blobs = store.read_with(|conn| read_blobs(conn, &rows))?;
    if !take_rows(&mut prepared.note, &blobs) {
        return Err(OnWriter("a later edit did not apply to its fold"));
    }
    prepared.held.push(held);
    let written = store.write_with(faults, |tx| -> Result<bool, CollabError> {
        let unchanged = prepared
            .source
            .rows_since(Source::read(tx, key)?, prepared.note.applied())
            .is_some_and(|rows| rows.is_empty());
        if unchanged {
            write_head_snapshot_in_tx(
                tx,
                key,
                prepared.up_to,
                &prepared.snapshot,
                &prepared.state_vector,
                now_ms,
            )?;
        }
        Ok(unchanged)
    })?;
    match written {
        TxnOutcome::Committed(true) => cache.install_folded(store, key, prepared.note),
        TxnOutcome::Committed(false) => return Err(OnWriter("its log changed at the commit")),
        // The fold may or may not be durable.
        TxnOutcome::Crashed { .. } => cache.remove(key),
    }
    Ok(true)
}

/// Apply later updates to `note` as their appends did.
fn take_rows(note: &mut QueuedNote, blobs: &[Vec<u8>]) -> bool {
    blobs
        .iter()
        .all(|bytes| matches!(note.take_update(bytes), Ok(true)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::durable::{
        ensure_marker, load_persisted, maybe_compact, opened_note, record_local_update,
        LocalAppend, Regime,
    };
    use crate::ydoc::ContentKind;
    use dohc_engine_storage::{FaultAction, FaultPoint, NoFaults};
    use dohc_test_scratch::ScratchDir;
    use std::sync::{Mutex, MutexGuard, PoisonError};

    /// Fold threads share one limit, so one test at a time may run them.
    static ALONE: Mutex<()> = Mutex::new(());

    /// A note large enough to fold off the writer, and its writer.
    struct Note {
        _scratch: ScratchDir,
        store: EngineStore,
        cache: WriterDocCache,
        key: DocKey,
        /// The editor's own copy, which every edit reaches first.
        doc: Ydoc,
        _alone: MutexGuard<'static, ()>,
    }

    impl Note {
        fn new(tag: &str) -> Self {
            let _alone = ALONE.lock().unwrap_or_else(PoisonError::into_inner);
            // The test before may have left a thread that nobody waits for.
            let started = std::time::Instant::now();
            while RUNNING.load(Ordering::Acquire) + HELD.load(Ordering::Acquire) > 0 {
                assert!(started.elapsed().as_secs() < 60, "a fold was never freed");
                std::thread::yield_now();
            }
            let (_scratch, mut store, key) = opened_note(tag, 1);
            let (kind, regime) = (ContentKind::Plaintext, Regime::LocalOnly);
            ensure_marker(&mut store, &key, kind, regime, &NoFaults, 2).expect("marker");
            let mut cache = WriterDocCache::new();
            cache.fold_large_notes_off_writer();
            let mut note = Note {
                _scratch,
                store,
                cache,
                key,
                doc: Ydoc::wire(),
                _alone,
            };
            note.write(&"x".repeat(MIN_BACKGROUND_FOLD_BYTES), &NoFaults);
            note
        }

        fn write(&mut self, text: &str, faults: &dyn FaultInjector) {
            let update = self.doc.plaintext_insert(0, text);
            record_local_update(
                &mut self.store,
                &mut self.cache,
                &self.key,
                &update,
                LocalAppend::default(),
                faults,
                3,
                |_, _, _| Ok(()),
            )
            .expect("an append commits whatever its fold does");
        }

        /// Append until a fold off the writer has begun.
        fn write_until_folding(&mut self) {
            let before = self.folding();
            for _ in 0..MAX_UNFOLDED_UPDATES {
                if self.folding() == before {
                    self.write("a", &NoFaults);
                }
            }
            assert!(self.folding() > before, "no fold began");
            assert_eq!(self.sequences().1, 0, "the writer folded the note itself");
        }

        /// Turn to a new note, and return the one before.
        fn turn_to(&mut self, object: &str) -> (DocKey, Ydoc) {
            self.execute(&format!(
                "INSERT INTO file_objects (workspace_id, object_id, created_at_ms) \
                 VALUES ('ws', '{object}', 1)"
            ));
            let key = DocKey::new("ws", "main", object).expect("key");
            let (kind, regime) = (ContentKind::Plaintext, Regime::LocalOnly);
            ensure_marker(&mut self.store, &key, kind, regime, &NoFaults, 2).expect("marker");
            (
                std::mem::replace(&mut self.key, key),
                std::mem::replace(&mut self.doc, Ydoc::wire()),
            )
        }

        fn folding(&self) -> usize {
            self.cache.folds.as_ref().expect("folds").0.len()
        }

        fn swap_state(&mut self, state: State) -> State {
            let folds = self.cache.folds.as_mut().expect("folds");
            std::mem::replace(&mut folds.0.last_mut().expect("a fold").state, state)
        }

        /// Wait for the fold under way without taking its result.
        fn wait_for_fold(&mut self) {
            let done = match self.swap_state(State::Done(Outcome::Failed)) {
                State::Running(running) => running.recv().expect("the fold's thread answers"),
                State::Done(outcome) => outcome,
            };
            self.swap_state(State::Done(done));
        }

        /// Append `edits` while the fold under way has no result yet.
        fn write_during_fold(&mut self, edits: usize) {
            self.wait_for_fold();
            let (_running, held) = std::sync::mpsc::sync_channel(1);
            let done = self.swap_state(State::Running(held));
            for _ in 0..edits {
                self.write("b", &NoFaults);
            }
            self.swap_state(done);
        }

        fn execute(&mut self, sql: &str) {
            let done = self
                .store
                .write_with(&NoFaults, |tx| tx.execute(sql, []).map_err(map_sql));
            done.expect("sql");
        }

        fn sequences(&self) -> (i64, i64) {
            let marker = read_marker(&self.store, &self.key).unwrap().unwrap();
            (marker.head_update_seq, marker.head_snapshot_seq)
        }

        fn assert_nothing_lost(&self) {
            let stored = load_persisted(&self.store, &self.key).unwrap().unwrap();
            assert_eq!(stored.doc.plaintext_string(), self.doc.plaintext_string());
            assert_eq!(stored.doc.state_vector(), self.doc.state_vector());
        }
    }

    struct CrashAt(FaultPoint);

    impl FaultInjector for CrashAt {
        fn poll(&self, point: FaultPoint) -> FaultAction {
            if point == self.0 {
                FaultAction::Crash
            } else {
                FaultAction::Continue
            }
        }
    }

    #[test]
    fn edits_made_during_a_fold_stay_after_its_snapshot() {
        for during in [0, 1, WRITER_ROWS + 5] {
            let mut note = Note::new("fold-during");
            note.write_until_folding();
            let folded = note.sequences().0;
            note.write_during_fold(during);
            while note.sequences().1 == 0 {
                note.wait_for_fold();
                note.write("c", &NoFaults);
            }
            assert_eq!(note.sequences().1, folded);
            note.assert_nothing_lost();
            // The next append is served by the note the fold rebuilt, and
            // debug builds compare that with a fresh load.
            let misses = note.cache.stats().misses;
            note.write("d", &NoFaults);
            assert_eq!(note.cache.stats().misses, misses);
            note.assert_nothing_lost();
        }
    }

    #[test]
    fn a_kill_at_a_folds_commit_loses_no_edit() {
        for point in [
            FaultPoint::StorageBeforePersist,
            FaultPoint::StorageAfterCommitBeforeAck,
        ] {
            let mut note = Note::new("fold-kill");
            note.write_until_folding();
            note.write_during_fold(1);
            let (store, cache) = (&mut note.store, &mut note.cache);
            step(store, cache, &note.key, &CrashAt(point), 4)
                .ok()
                .expect("a kill is not an error");
            note.assert_nothing_lost();
            note.write("e", &NoFaults);
            note.assert_nothing_lost();
        }
    }

    #[test]
    fn a_fold_of_rows_that_changed_meanwhile_is_dropped() {
        let mut note = Note::new("fold-replaced");
        note.write_until_folding();
        note.wait_for_fold();
        let (folded, _) = note.sequences();
        let (_running, held) = std::sync::mpsc::sync_channel(1);
        let done = note.swap_state(State::Running(held));
        // As a local note's close does: the same marker, back at sequence 0.
        note.execute("DELETE FROM ydoc_updates");
        note.execute("UPDATE ydoc_docs SET head_update_seq = 0");
        note.cache.remove(&note.key);
        note.swap_state(done);
        note.doc = Ydoc::wire();
        note.write(&"y".repeat(MIN_BACKGROUND_FOLD_BYTES), &NoFaults);
        while note.sequences().0 < folded {
            note.write("f", &NoFaults);
        }
        assert_eq!(note.folding(), 0, "the stale fold was kept");
        assert_eq!(note.sequences().1, 0, "the stale fold was committed");
        note.assert_nothing_lost();
    }

    #[test]
    fn many_notes_edited_in_turn_each_commit_their_fold_and_stay_cached() {
        let mut misses = Vec::new();
        for off_writer in [false, true] {
            let mut note = Note::new("fold-many");
            if !off_writer {
                note.cache.folds = None;
            }
            let mut others = Vec::new();
            for object in 0..10 {
                if off_writer {
                    note.write_until_folding();
                    note.wait_for_fold();
                } else {
                    for _ in 0..DEFAULT_COMPACTION_THRESHOLD {
                        note.write("a", &NoFaults);
                    }
                }
                others.push(note.turn_to(&format!("other-{object}")));
                note.write(&"x".repeat(MIN_BACKGROUND_FOLD_BYTES), &NoFaults);
            }
            for (key, doc) in others {
                (note.key, note.doc) = (key, doc);
                note.write("h", &NoFaults);
                assert!(note.sequences().1 > 0, "a finished fold was dropped");
                note.write("i", &NoFaults);
                note.assert_nothing_lost();
            }
            misses.push(note.cache.stats().misses);
        }
        assert!(misses[1] <= misses[0], "folds pushed notes out: {misses:?}");
    }

    #[test]
    fn a_finished_fold_is_freed_when_its_note_leaves_the_cache() {
        for evicted in [false, true] {
            let mut note = Note::new("fold-stale");
            note.write_until_folding();
            note.wait_for_fold();
            let mut first = None;
            if evicted {
                for object in 0..16 {
                    let before = note.turn_to(&format!("other-{object}"));
                    first.get_or_insert(before);
                    note.write("j", &NoFaults);
                }
            } else {
                note.cache.clear();
            }
            assert_eq!(note.folding(), 0, "evicted: {evicted}");
            // Another fold would be freed the same way, so the writer folds.
            if let Some(first) = first {
                (note.key, note.doc) = first;
            }
            note.write("l", &NoFaults);
            assert_eq!(note.folding(), 0, "a fold began for a note not cached");
            assert!(note.sequences().1 > 0);
            note.assert_nothing_lost();
        }
    }

    #[test]
    fn the_writer_folds_a_note_when_other_folds_hold_the_limit() {
        let mut note = Note::new("fold-held");
        let held = Held::take(MAX_BACKGROUND_FOLD_BYTES - 1).expect("nothing is held");
        for _ in 0..DEFAULT_COMPACTION_THRESHOLD {
            note.write("k", &NoFaults);
            assert_eq!(note.folding(), 0, "a fold began over the limit");
        }
        assert!(note.sequences().1 > 0);
        note.assert_nothing_lost();
        drop((held, note));

        // The last edits before the commit count too.
        let mut note = Note::new("fold-held-last");
        note.write_until_folding();
        note.wait_for_fold();
        let rest = MAX_BACKGROUND_FOLD_BYTES - HELD.load(Ordering::Acquire);
        let held = Held::take(rest).expect("the rest fits");
        note.write("m", &NoFaults);
        let (head, snapshot) = note.sequences();
        assert_eq!(snapshot, head, "a fold took an edit past the limit");
        note.assert_nothing_lost();
        drop(held);
    }

    #[test]
    fn a_log_that_lost_its_last_update_is_never_folded() {
        for folded_before_the_loss in [false, true] {
            let mut note = Note::new("fold-torn");
            note.write_until_folding();
            note.wait_for_fold();
            if !folded_before_the_loss {
                note.cache.folds = None;
            }
            note.execute(
                "DELETE FROM ydoc_updates WHERE seq = \
                 (SELECT head_update_seq FROM ydoc_docs)",
            );
            let refused = step(&mut note.store, &mut note.cache, &note.key, &NoFaults, 4);
            let corrupt = CollabError::Corrupt {
                reason: String::new(),
            };
            assert_eq!(refused.err().map(|on| on.0), Some(corrupt.code()));
            // The writer's own fold then reports it, as it always has.
            maybe_compact(&mut note.store, &note.key, 64, &NoFaults, 4).expect_err("torn");
            assert_eq!(note.sequences().1, 0);
        }
    }

    #[test]
    fn the_writer_folds_a_note_whose_log_reaches_its_bound() {
        let mut note = Note::new("fold-bound");
        note.write_until_folding();
        note.wait_for_fold();
        // A fold that never ends.
        let (_running, outcome) = std::sync::mpsc::sync_channel(1);
        note.swap_state(State::Running(outcome));
        for _ in 0..MAX_UNFOLDED_UPDATES {
            note.write("g", &NoFaults);
            let (head, snapshot) = note.sequences();
            assert!(head - snapshot < i64::from(MAX_UNFOLDED_UPDATES));
        }
        assert!(note.sequences().1 > 0);
        note.assert_nothing_lost();
        // Another process may fold it whole between two of the writer's reads.
        maybe_compact(&mut note.store, &note.key, 1, &NoFaults, 4).expect("folded");
        let source = note.store.read_with(|conn| Source::read(conn, &note.key));
        assert!(source.expect("nothing is missing").rows.is_empty());
        // Or close it, which empties a local note.
        note.execute("DELETE FROM ydoc_snapshots");
        note.execute("UPDATE ydoc_docs SET head_update_seq = 0, head_snapshot_seq = 0");
        let source = note.store.read_with(|conn| Source::read(conn, &note.key));
        assert!(source.expect("nothing is missing").rows.is_empty());
    }
}
