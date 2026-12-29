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
//! Nothing here is trusted across the gap. The commit reads the snapshot and
//! rows again, and writes only if they are, hash for hash, the ones the
//! thread replayed. Rows appended meanwhile stay in the log past the new
//! snapshot, as they do after any fold. Until that commit the log is
//! untouched, so a crash loses only the work.

use std::sync::mpsc::{Receiver, TryRecvError};

use dohc_engine_storage::{EngineStore, FaultInjector, TxnOutcome};
use rusqlite::{Connection, OptionalExtension};

use crate::doc_cache::{QueuedNote, WriterDocCache};
use crate::durable::{
    latest_snapshot, map_sql, read_back, read_marker, read_marker_in, updates_after,
    write_head_snapshot_in_tx,
};
use crate::error::CollabError;
use crate::limits::{
    DEFAULT_COMPACTION_THRESHOLD, MAX_UNFOLDED_UPDATES, MIN_BACKGROUND_FOLD_BYTES,
};
use crate::ydoc::Ydoc;
use crate::DocKey;

/// Folds kept at once, running or waiting for their note's next append.
const MAX_FOLDS: usize = 2;
/// Rows the writer applies to the rebuilt note itself. More go back to the
/// thread, because each costs the writer as much as an append does.
const WRITER_ROWS: usize = 2;
/// How often rows go back to the thread before the writer takes them all.
const MAX_CATCH_UPS: u32 = 4;

/// A stored row, by its sequence and the hash of its bytes.
type Row = (i64, String);

/// Exactly what a fold replays.
struct Source {
    lineage_claim_id: Option<String>,
    lineage_epoch_tag: Option<String>,
    snapshot: Option<Row>,
    rows: Vec<Row>,
}

impl Source {
    fn read(conn: &Connection, key: &DocKey) -> Result<Self, CollabError> {
        let marker = read_marker_in(conn, key)?.ok_or(CollabError::NoMarker)?;
        let snapshot = latest_snapshot(conn, key)?;
        let from = snapshot.as_ref().map_or(0, |(seq, _)| *seq);
        Ok(Source {
            lineage_claim_id: marker.lineage_claim_id,
            lineage_epoch_tag: marker.lineage_epoch_tag,
            rows: updates_after(conn, key, from)?,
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
}

enum Outcome {
    Ready(Box<Prepared>),
    /// The note waits for an update it lacks, so it cannot be folded yet.
    Waiting,
    Failed,
}

pub(crate) struct Fold {
    key: DocKey,
    outcome: Receiver<Outcome>,
}

/// The folds of one writer.
#[derive(Default)]
pub(crate) struct Folds(Vec<Fold>);

impl Folds {
    pub(crate) fn forget(&mut self, key: &DocKey) {
        self.0.retain(|fold| fold.key != *key);
    }

    pub(crate) fn clear(&mut self) {
        self.0.clear();
    }

    fn start(&mut self, key: &DocKey, work: impl FnOnce() -> Outcome + Send + 'static) -> bool {
        let (send, outcome) = std::sync::mpsc::sync_channel(1);
        let spawned = std::thread::Builder::new()
            .name("dohc-note-fold".to_owned())
            .spawn(move || {
                let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
                // Nobody receives it once the note was closed or reset.
                let _ = send.send(done.unwrap_or(Outcome::Failed));
            });
        if spawned.is_ok() {
            self.0.push(Fold {
                key: key.clone(),
                outcome,
            });
        }
        spawned.is_ok()
    }
}

/// Move `key`'s fold on after an append. Whether that is all this append
/// needs: `false` asks the caller to fold here and now, as it does for a
/// small note, after a failure, and once the log reaches its bound.
pub(crate) fn step(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<bool, CollabError> {
    let marker = read_marker(store, key)?.ok_or(CollabError::NoMarker)?;
    if marker.head_update_seq - marker.head_snapshot_seq < i64::from(DEFAULT_COMPACTION_THRESHOLD) {
        return Ok(true);
    }
    let now = store.read_with(|conn| Source::read(conn, key))?;
    let at_bound = now.rows.len() >= MAX_UNFOLDED_UPDATES as usize;
    let folds = cache.folds.get_or_insert_with(Folds::default);
    if let Some(at) = folds.0.iter().position(|fold| fold.key == *key) {
        let outcome = match folds.0[at].outcome.try_recv() {
            Err(TryRecvError::Empty) if !at_bound => return Ok(true),
            Err(_) => Outcome::Failed,
            Ok(outcome) => outcome,
        };
        folds.0.remove(at);
        match outcome {
            Outcome::Failed => return Ok(false),
            Outcome::Waiting => return Ok(!at_bound),
            Outcome::Ready(prepared) => {
                if let Some(rows) = prepared.source.rows_since(now, prepared.note.applied()) {
                    return finish(store, cache, key, *prepared, rows, at_bound, faults, now_ms);
                }
                // The note was folded or reset meanwhile. Its next append
                // starts over.
                return Ok(!at_bound);
            }
        }
    }
    if at_bound {
        return Ok(false);
    }
    if folds.0.len() >= MAX_FOLDS {
        // One that ended waits for an append its note may never get.
        let Some(ended) = folds
            .0
            .iter()
            .position(|fold| !matches!(fold.outcome.try_recv(), Err(TryRecvError::Empty)))
        else {
            return Ok(true);
        };
        folds.0.remove(ended);
    }
    let Some(blobs) = store.read_with(|conn| large_note_blobs(conn, &now))? else {
        return Ok(false);
    };
    let owned = key.clone();
    Ok(folds.start(key, move || prepare(owned, now, blobs)))
}

/// The bytes `source` names, in replay order, or `None` for a note small
/// enough to fold on the writer.
fn large_note_blobs(
    conn: &Connection,
    source: &Source,
) -> Result<Option<Vec<Vec<u8>>>, CollabError> {
    let shas: Vec<&str> = source
        .snapshot
        .iter()
        .chain(&source.rows)
        .map(|(_, sha)| sha.as_str())
        .collect();
    let mut bytes = 0;
    let mut size = conn
        .prepare_cached("SELECT length(bytes) FROM binary_blobs WHERE sha256 = ?1")
        .map_err(map_sql)?;
    for sha in &shas {
        let length: Option<i64> = size
            .query_row([sha], |row| row.get(0))
            .optional()
            .map_err(map_sql)?;
        bytes += length.unwrap_or(0) as usize;
    }
    if bytes < MIN_BACKGROUND_FOLD_BYTES {
        return Ok(None);
    }
    read_blobs(conn, shas.into_iter()).map(Some)
}

/// Stored bytes, not yet checked against their hashes.
fn read_blobs<'a>(
    conn: &Connection,
    shas: impl Iterator<Item = &'a str>,
) -> Result<Vec<Vec<u8>>, CollabError> {
    let mut read = conn
        .prepare_cached("SELECT bytes FROM binary_blobs WHERE sha256 = ?1")
        .map_err(map_sql)?;
    shas.map(|sha| read.query_row([sha], |row| row.get(0)).map_err(map_sql))
        .collect()
}

fn hashes_match(rows: &[Row], blobs: &[Vec<u8>]) -> bool {
    rows.len() == blobs.len()
        && rows
            .iter()
            .zip(blobs)
            .all(|((_, sha), bytes)| crate::hex_sha256(bytes) == *sha)
}

fn prepare(key: DocKey, source: Source, blobs: Vec<Vec<u8>>) -> Outcome {
    let replayed: Vec<Row> = source
        .snapshot
        .iter()
        .chain(&source.rows)
        .cloned()
        .collect();
    let Some((up_to, _)) = replayed.last().cloned() else {
        return Outcome::Failed;
    };
    if !hashes_match(&replayed, &blobs) {
        return Outcome::Failed;
    }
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
    }))
}

/// Take `rows`, appended since the fold began, and commit it, or hand them to
/// the thread first when they are many.
#[allow(clippy::too_many_arguments)]
fn finish(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    key: &DocKey,
    mut prepared: Prepared,
    rows: Vec<Row>,
    at_bound: bool,
    faults: &dyn FaultInjector,
    now_ms: i64,
) -> Result<bool, CollabError> {
    let blobs =
        store.read_with(|conn| read_blobs(conn, rows.iter().map(|(_, sha)| sha.as_str())))?;
    if rows.len() > WRITER_ROWS && prepared.catch_ups < MAX_CATCH_UPS && !at_bound {
        prepared.catch_ups += 1;
        let folds = cache.folds.get_or_insert_with(Folds::default);
        return Ok(folds.start(key, move || {
            if take_rows(&mut prepared.note, &rows, &blobs) {
                Outcome::Ready(Box::new(prepared))
            } else {
                Outcome::Failed
            }
        }));
    }
    if !take_rows(&mut prepared.note, &rows, &blobs) {
        return Ok(false);
    }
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
        TxnOutcome::Committed(false) => return Ok(false),
        // The fold may or may not be durable.
        TxnOutcome::Crashed { .. } => cache.remove(key),
    }
    Ok(true)
}

/// Apply `rows` to `note` as their appends did.
fn take_rows(note: &mut QueuedNote, rows: &[Row], blobs: &[Vec<u8>]) -> bool {
    hashes_match(rows, blobs)
        && blobs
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

    /// A note large enough to fold off the writer, and its writer.
    struct Note {
        _scratch: ScratchDir,
        store: EngineStore,
        cache: WriterDocCache,
        key: DocKey,
        /// The editor's own copy, which every edit reaches first.
        doc: Ydoc,
    }

    impl Note {
        fn new(tag: &str) -> Self {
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
            while self.sequences().0 < i64::from(DEFAULT_COMPACTION_THRESHOLD) {
                self.write("a", &NoFaults);
            }
            assert_eq!(self.folding(), 1);
            assert_eq!(self.sequences().1, 0, "the writer folded the note itself");
        }

        fn folding(&self) -> usize {
            self.cache.folds.as_ref().expect("folds").0.len()
        }

        fn swap_outcome(&mut self, outcome: Receiver<Outcome>) -> Receiver<Outcome> {
            let folds = self.cache.folds.as_mut().expect("folds");
            std::mem::replace(&mut folds.0[0].outcome, outcome)
        }

        /// Wait for the fold under way without taking its result.
        fn wait_for_fold(&mut self) {
            let (send, receive) = std::sync::mpsc::sync_channel(1);
            let running = self.swap_outcome(receive);
            let outcome = running.recv().expect("the fold's thread answers");
            send.send(outcome).expect("kept");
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
            // Hold the result back until every edit is in.
            let (_running, held) = std::sync::mpsc::sync_channel(1);
            let outcome = note.swap_outcome(held);
            for _ in 0..during {
                note.write("b", &NoFaults);
            }
            note.swap_outcome(outcome);
            for _ in 0..=MAX_CATCH_UPS + 1 {
                if note.sequences().1 > 0 {
                    break;
                }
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
            note.wait_for_fold();
            let (store, cache) = (&mut note.store, &mut note.cache);
            step(store, cache, &note.key, &CrashAt(point), 4).expect("a kill is not an error");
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
        // As a session's close does.
        maybe_compact(&mut note.store, &note.key, 0, &NoFaults, 4).expect("fold");
        note.cache.remove(&note.key);
        let (_, snapshot) = note.sequences();
        for _ in 0..DEFAULT_COMPACTION_THRESHOLD {
            note.write("f", &NoFaults);
        }
        assert_eq!(note.sequences().1, snapshot, "the stale fold was committed");
        note.assert_nothing_lost();
    }

    #[test]
    fn the_writer_folds_a_note_whose_log_reaches_its_bound() {
        let mut note = Note::new("fold-bound");
        note.write_until_folding();
        // A fold that never ends.
        let (_running, outcome) = std::sync::mpsc::sync_channel(1);
        note.swap_outcome(outcome);
        for _ in 0..MAX_UNFOLDED_UPDATES {
            note.write("g", &NoFaults);
            let (head, snapshot) = note.sequences();
            assert!(head - snapshot < i64::from(MAX_UNFOLDED_UPDATES));
        }
        assert!(note.sequences().1 > 0);
        note.assert_nothing_lost();
    }
}
