//! A run of another device's updates is judged and applied on one kept note.
//! Every test here runs it beside a device that keeps nothing between updates
//! and so rebuilds the note for each: both must answer and store the same.

use super::*;
use dohc_engine_collab::{CompactOutcome, ContentKind, DocKey, LocalAppend, WriterDocCache, Ydoc};
use dohc_engine_storage::{FaultAction, FaultInjector};

const OBJECT: &str = "object-queued-run";
const PATHS: [&str; 2] = ["notes/queued-run.md", "notes/renamed-run.md"];

struct Device {
    store: EngineStore,
    cache: WriterDocCache,
    path: std::path::PathBuf,
    _scratch: ScratchDir,
}

impl Device {
    fn new(cache: WriterDocCache) -> Self {
        let (scratch, path, mut store) = open_store();
        seed_replication_version(&mut store, "main", "main");
        Device {
            store,
            cache,
            path,
            _scratch: scratch,
        }
    }

    fn keeping_the_note() -> Self {
        Device::new(WriterDocCache::new())
    }

    fn rebuilding_for_each_update() -> Self {
        Device::new(WriterDocCache::with_limits_for_test(16, 0))
    }

    fn deliver(&mut self, sent: &Sent, live: bool, faults: &dyn FaultInjector) -> String {
        self.store.put_binary_blob(&sent.bytes).expect("blob");
        let leases: &dyn LeaseProbe = if live { &AlwaysLive } else { &NoLiveLeases };
        let answer = apply_ydoc_envelope(
            &mut self.store,
            &mut self.cache,
            &sent.envelope,
            faults,
            leases,
        );
        format!("{answer:?}")
    }

    fn drain(&mut self, faults: &dyn FaultInjector) -> String {
        let answer = drain_deferred_ydoc_for_key(&mut self.store, &mut self.cache, &key(), faults);
        format!("{answer:?}")
    }

    fn type_locally(&mut self, update: &[u8]) -> String {
        let answer = dohc_engine_collab::record_local_update(
            &mut self.store,
            &mut self.cache,
            &key(),
            update,
            LocalAppend::default(),
            &NoFaults,
            2_500,
            |_, _, _| Ok(()),
        );
        format!("{answer:?}")
    }

    fn fold(&mut self) -> String {
        let answer =
            dohc_engine_collab::maybe_compact(&mut self.store, &key(), 1, &NoFaults, 2_600);
        if let Ok(TxnOutcome::Committed(CompactOutcome::Compacted {
            up_to_seq,
            snapshot_sha,
            ..
        })) = &answer
        {
            self.cache
                .note_compacted(&self.store, &key(), *up_to_seq, snapshot_sha);
        }
        // The snapshot's bytes may order clients differently.
        match answer {
            Ok(TxnOutcome::Committed(CompactOutcome::Compacted { up_to_seq, .. })) => {
                format!("folded through {up_to_seq}")
            }
            other => format!("{other:?}"),
        }
    }

    fn note(&self) -> Ydoc {
        dohc_engine_collab::load_persisted(&self.store, &key())
            .expect("load")
            .expect("note")
            .doc
    }

    fn rows(&self, sql: &str) -> Vec<String> {
        self.store
            .read_with(|conn| {
                let mut statement = conn.prepare(sql).map_err(SyncError::corrupt)?;
                let columns = statement.column_count();
                let mut rows = statement
                    .query_map([], |row| {
                        (0..columns)
                            .map(|at| {
                                row.get_ref(at).map(|value| match value {
                                    rusqlite::types::ValueRef::Blob(bytes) => {
                                        dohc_engine_storage::hex_sha256(bytes)
                                    }
                                    rusqlite::types::ValueRef::Text(text) => {
                                        String::from_utf8_lossy(text).into_owned()
                                    }
                                    other => format!("{other:?}"),
                                })
                            })
                            .collect::<rusqlite::Result<Vec<_>>>()
                            .map(|values| values.join(" | "))
                    })
                    .map_err(SyncError::corrupt)?
                    .collect::<rusqlite::Result<Vec<_>>>()
                    .map_err(SyncError::corrupt)?;
                rows.sort();
                Ok::<_, SyncError>(rows)
            })
            .expect("rows")
    }

    /// Every row the store holds: head, Markdown, authors, History, queue,
    /// acknowledgements and refusals, with the search entries as text.
    fn everything(&self) -> BTreeMap<String, Vec<String>> {
        let tables = self.rows(
            "SELECT name FROM sqlite_master WHERE type='table' \
             AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' \
             AND name NOT LIKE '%\\_fts\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'",
        );
        let mut all: BTreeMap<String, Vec<String>> = tables
            .into_iter()
            // A fold's encoding may order clients differently, so the notes are
            // compared by structure instead. Each store has its own owner id.
            .filter(|table| {
                !["binary_blobs", "ydoc_snapshots", "engine_ownership"].contains(&table.as_str())
            })
            .map(|table| {
                let rows = self.rows(&format!("SELECT * FROM \"{table}\""));
                (table, rows)
            })
            .collect();
        all.insert(
            "search".to_owned(),
            self.rows("SELECT object_id, path, text FROM engine_search_files_fts"),
        );
        all
    }

    fn queued(&self) -> Vec<String> {
        self.rows("SELECT origin_id, origin_seq FROM ydoc_deferred_updates")
    }
}

fn key() -> DocKey {
    DocKey::new("ws", "main", OBJECT).expect("key")
}

#[derive(Clone)]
struct Sent {
    envelope: ReplicationEnvelope,
    bytes: Vec<u8>,
}

fn sent(
    origin: &str,
    origin_seq: i64,
    relay_seq: i64,
    path: &str,
    kind: ContentKind,
    claim: Option<&str>,
    bytes: Vec<u8>,
) -> Sent {
    let sha = dohc_engine_storage::hex_sha256(&bytes);
    let mut envelope = envelope(
        origin,
        origin_seq,
        "ydoc.update",
        json!({
            "versionId": "main",
            "objectId": OBJECT,
            "path": path,
            "contentKind": kind.as_str(),
            "updateBlobSha256": sha,
            "lineageClaimId": claim.unwrap_or(&sha),
            "isBaseState": claim.is_none(),
            "actorOriginId": origin,
            "attribution": {"actorKind": "human", "depth": 0},
        }),
    );
    envelope.relay_seq = Some(relay_seq);
    Sent { envelope, bytes }
}

fn assert_same(kept: &Device, each: &Device, at: &str) {
    let (kept_rows, each_rows) = (kept.everything(), each.everything());
    for (table, rows) in &each_rows {
        assert_eq!(kept_rows.get(table), Some(rows), "{at}: {table}");
    }
    assert_eq!(kept_rows.len(), each_rows.len(), "{at}");
    assert!(
        dohc_engine_collab::replay_parity::structurally_equal_v2_for_test(
            &kept.note(),
            &each.note()
        )
        .expect("compare notes"),
        "{at}: the notes differ"
    );
}

/// Repeatable choices, so a failing seed replays.
struct Draw(u64);

impl Draw {
    fn below(&mut self, limit: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut mixed = self.0;
        mixed = (mixed ^ (mixed >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        ((mixed ^ (mixed >> 31)) % limit as u64) as usize
    }
}

struct Author {
    origin: String,
    doc: Ydoc,
    next_seq: i64,
    delivered: usize,
    sent: Vec<Sent>,
}

fn edit(doc: &Ydoc, kind: ContentKind, draw: &mut Draw) -> Vec<u8> {
    let word = ["a", "bc", "\u{1f600}", "é", " d"][draw.below(5)];
    if kind == ContentKind::Plaintext {
        let text = doc.plaintext_string();
        let mut stops: Vec<u32> = vec![0];
        for letter in text.chars() {
            stops.push(stops[stops.len() - 1] + letter.len_utf16() as u32);
        }
        let at = draw.below(stops.len());
        return if at + 1 < stops.len() && draw.below(4) == 0 {
            doc.plaintext_delete(stops[at], stops[at + 1] - stops[at])
        } else {
            doc.plaintext_insert(stops[at], word)
        };
    }
    match draw.below(6) {
        0 => doc.richdoc_append_paragraph(word),
        1 => doc
            .frontmatter_set(["title", "tag"][draw.below(2)], word)
            .expect("frontmatter"),
        // Typing nothing answers only while a first paragraph is there.
        2 if doc.richdoc_keystroke(0, 0, 0, "").is_some() => doc.richdoc_remove_block(0),
        _ => doc
            .richdoc_insert_text(0, 0, word)
            .unwrap_or_else(|| doc.richdoc_append_paragraph(word)),
    }
}

/// One random history, delivered to both devices step by step. Returns how
/// often the first device used what `cache` had kept.
fn run_history(seed: u64, kind: ContentKind, steps: usize, cache: WriterDocCache) -> u64 {
    let mut draw = Draw(seed);
    let mut kept = Device::new(cache);
    let mut each = Device::rebuilding_for_each_update();
    let base_doc = Ydoc::wire();
    if kind == ContentKind::Plaintext {
        base_doc.plaintext_insert(0, "start");
    } else {
        base_doc.richdoc_append_paragraph("start");
    }
    let base = sent(
        "base",
        0,
        0,
        PATHS[0],
        kind,
        None,
        base_doc.encode_full_state(),
    );
    let claim = base.envelope.payload["lineageClaimId"]
        .as_str()
        .expect("claim")
        .to_owned();
    for device in [&mut kept, &mut each] {
        let answer = device.deliver(&base, false, &NoFaults);
        assert!(answer.contains("Applied"), "{answer}");
    }
    let mut authors: Vec<Author> = ["ann", "ben", "cy"]
        .into_iter()
        .map(|origin| {
            let doc = Ydoc::wire();
            doc.apply(&base.bytes).expect("base");
            Author {
                origin: origin.to_owned(),
                doc,
                next_seq: 0,
                delivered: 0,
                sent: Vec::new(),
            }
        })
        .collect();
    let mut relay_seq = 0;
    let mut hostile_seq = 0;

    for step in 0..steps {
        let action = draw.below(100);
        let who = draw.below(authors.len());
        let at = format!("seed {seed}, {kind:?}, step {step}, action {action}");
        let mut on_both = |act: &mut dyn FnMut(&mut Device) -> String| {
            let (kept, each) = (act(&mut kept), act(&mut each));
            assert_eq!(kept, each, "{at}");
            kept
        };
        match action {
            // Someone types, on what they have seen so far.
            0..=39 => {
                let author = &mut authors[who];
                let bytes = edit(&author.doc, kind, &mut draw);
                // Two updates can hold one place in the queue.
                relay_seq += i64::from(draw.below(6) != 0);
                let path = PATHS[usize::from(draw.below(12) == 0)];
                let update = sent(
                    &author.origin,
                    author.next_seq,
                    relay_seq,
                    path,
                    kind,
                    Some(&claim),
                    bytes,
                );
                author.next_seq += 1;
                author.sent.push(update);
            }
            // Someone sees everything typed so far: what they type next can
            // arrive before what it depends on.
            40..=45 => {
                let state: Vec<_> = authors
                    .iter()
                    .map(|author| author.doc.encode_full_state())
                    .collect();
                for state in state {
                    authors[who].doc.apply(&state).expect("exchange");
                }
            }
            // An update arrives, mostly while the note is open here.
            46..=82 => {
                let author = &mut authors[who];
                if let Some(update) = author.sent.get(author.delivered).cloned() {
                    let live = draw.below(8) != 0;
                    let point = [
                        FaultPoint::StorageBeforePersist,
                        FaultPoint::StorageAfterCommitBeforeAck,
                    ][draw.below(2)];
                    let crash = draw.below(12) == 0;
                    let answer = on_both(&mut |device| {
                        if crash {
                            device.deliver(&update, live, ScriptedFaults::crash_at(point).as_ref())
                        } else {
                            device.deliver(&update, live, &NoFaults)
                        }
                    });
                    if !answer.contains("Crashed") && !answer.starts_with("Err") {
                        author.delivered += 1;
                    }
                }
            }
            // One that already arrived arrives again.
            83..=86 => {
                let author = &authors[who];
                if author.delivered > 0 {
                    let update = author.sent[draw.below(author.delivered)].clone();
                    let live = draw.below(2) == 0;
                    on_both(&mut |device| device.deliver(&update, live, &NoFaults));
                }
            }
            // One no device wrote: another letter under a clock in use, or
            // bytes that are no update.
            87..=89 => {
                let author = &authors[who];
                if author.delivered > 0 {
                    let mut bytes = author.sent[draw.below(author.delivered)].bytes.clone();
                    if draw.below(3) == 0 {
                        bytes.truncate(bytes.len() / 2);
                    } else {
                        let at = bytes.len() - 2;
                        bytes[at] = bytes[at].wrapping_add(1);
                    }
                    relay_seq += 1;
                    let update = sent(
                        "hostile",
                        hostile_seq,
                        relay_seq,
                        PATHS[0],
                        kind,
                        Some(&claim),
                        bytes,
                    );
                    let answer = on_both(&mut |device| device.deliver(&update, true, &NoFaults));
                    if !answer.starts_with("Err") {
                        hostile_seq += 1;
                    }
                }
            }
            // The person at this device types.
            90..=93 => {
                let update = edit(&kept.note(), kind, &mut draw);
                let mut on_both = |act: &mut dyn FnMut(&mut Device) -> String| {
                    let (kept, each) = (act(&mut kept), act(&mut each));
                    assert_eq!(kept, each, "{at}");
                };
                on_both(&mut |device| device.type_locally(&update));
            }
            94..=95 => {
                on_both(&mut Device::fold);
            }
            _ => {
                let point = [
                    FaultPoint::StorageBeforePersist,
                    FaultPoint::StorageAfterCommitBeforeAck,
                ][draw.below(2)];
                if draw.below(3) == 0 {
                    on_both(&mut |device| device.drain(ScriptedFaults::crash_at(point).as_ref()));
                }
                on_both(&mut |device| device.drain(&NoFaults));
                assert_same(&kept, &each, &at);
            }
        }
    }
    // Everything still on its way arrives, and the note settles.
    for author in &mut authors {
        for update in author.sent.split_off(author.delivered) {
            let (kept, each) = (
                kept.deliver(&update, true, &NoFaults),
                each.deliver(&update, true, &NoFaults),
            );
            assert_eq!(kept, each, "seed {seed}, {kind:?}, catching up");
        }
    }
    assert_eq!(kept.drain(&NoFaults), each.drain(&NoFaults), "seed {seed}");
    assert_same(&kept, &each, &format!("seed {seed}, {kind:?}, at the end"));
    assert_eq!(kept.queued(), Vec::<String>::new());
    let used = kept.cache.stats().hits;
    assert_eq!(each.cache.stats().hits, 0, "the other device kept a note");
    used
}

#[test]
fn random_runs_store_what_judging_each_update_on_its_own_copy_stores() {
    let mut used = 0;
    for seed in 0..3 {
        used += run_history(seed, ContentKind::Plaintext, 120, WriterDocCache::new());
        used += run_history(
            1_000 + seed,
            ContentKind::Richdoc,
            120,
            WriterDocCache::new(),
        );
    }
    assert!(used > 100, "the kept note was used only {used} times");
}

/// Room for one note only, or for few bytes: what is kept is dropped at any
/// point of a run.
#[test]
fn random_runs_store_the_same_when_little_can_be_kept() {
    for seed in [2_000] {
        for (entries, bytes) in [(1, usize::MAX), (2, 6_000), (16, 3_000)] {
            for kind in [ContentKind::Plaintext, ContentKind::Richdoc] {
                let cache = WriterDocCache::with_limits_for_test(entries, bytes);
                run_history(seed, kind, 80, cache);
            }
        }
    }
}

/// Another device's note takes this one's place partway through a run, and
/// updates to both keep arriving.
#[test]
fn a_note_replaced_partway_through_a_run_stores_the_same() {
    let mut replaced = 0;
    for seed in 0..5 {
        let mut draw = Draw(seed);
        let mut kept = Device::keeping_the_note();
        let mut each = Device::rebuilding_for_each_update();
        // The base with the earlier relay position holds the note.
        let mut lineages: Vec<(Ydoc, String, &str, i64, i64)> = Vec::new();
        let mut bases = Vec::new();
        for (origin, relay_seq, text) in [("late", 1_000, "late "), ("early", 10, "early ")] {
            let doc = Ydoc::wire();
            doc.plaintext_insert(0, text);
            let state = doc.encode_full_state();
            let base = sent(
                origin,
                0,
                relay_seq,
                PATHS[0],
                ContentKind::Plaintext,
                None,
                state,
            );
            let claim = dohc_engine_storage::hex_sha256(&base.bytes);
            lineages.push((doc, claim, origin, 1, relay_seq + 1_000));
            bases.push(base);
        }
        let first = kept.deliver(&bases[0], false, &NoFaults);
        assert!(first.contains("Applied"), "{first}");
        assert_eq!(first, each.deliver(&bases[0], false, &NoFaults));

        let arrives = 5 + draw.below(20);
        for step in 0..60 {
            let at = format!("seed {seed}, step {step}, the other note arrives at {arrives}");
            if step == arrives {
                let answer = kept.deliver(&bases[1], true, &NoFaults);
                assert_eq!(answer, each.deliver(&bases[1], true, &NoFaults), "{at}");
                assert!(answer.contains("Applied"), "{at}: {answer}");
                continue;
            }
            if draw.below(12) == 0 {
                let answer = kept.drain(&NoFaults);
                assert_eq!(answer, each.drain(&NoFaults), "{at}");
                replaced += usize::from(answer.contains("winner_lineage_claim_id"));
                assert_same(&kept, &each, &at);
                continue;
            }
            let of = if step > arrives { draw.below(2) } else { 0 };
            let (doc, claim, origin, origin_seq, relay_seq) = &mut lineages[of];
            let update = sent(
                origin,
                *origin_seq,
                *relay_seq,
                PATHS[0],
                ContentKind::Plaintext,
                Some(claim),
                edit(doc, ContentKind::Plaintext, &mut draw),
            );
            *origin_seq += 1;
            *relay_seq += 1;
            let live = draw.below(6) != 0;
            let answer = kept.deliver(&update, live, &NoFaults);
            assert_eq!(answer, each.deliver(&update, live, &NoFaults), "{at}");
            assert!(!answer.starts_with("Err"), "{at}: {answer}");
        }
        let answer = kept.drain(&NoFaults);
        assert_eq!(answer, each.drain(&NoFaults), "seed {seed}");
        replaced += usize::from(answer.contains("winner_lineage_claim_id"));
        assert_same(&kept, &each, &format!("seed {seed}, at the end"));
        assert_eq!(
            kept.note().plaintext_string(),
            lineages[1].0.plaintext_string(),
            "seed {seed}: the note that took over is missing an update"
        );
    }
    assert!(replaced > 0, "no drain replaced the note");
}

#[test]
fn a_run_longer_than_two_folds_stores_what_single_updates_store() {
    let (mut kept, mut each, updates) = typed_run(140);
    for update in &updates {
        assert_eq!(
            kept.deliver(update, true, &NoFaults),
            each.deliver(update, true, &NoFaults)
        );
    }
    // Every update after the first is judged on the note the last one left.
    assert_eq!(kept.cache.stats().hits, 139);
    assert_eq!(kept.drain(&NoFaults), each.drain(&NoFaults));
    assert_same(&kept, &each, "after the drain");
    assert_eq!(kept.note().plaintext_string(), "x".repeat(140));
}

/// Two devices holding an empty note, and `count` keys typed elsewhere.
fn typed_run(count: usize) -> (Device, Device, Vec<Sent>) {
    let mut kept = Device::keeping_the_note();
    let mut each = Device::rebuilding_for_each_update();
    let doc = Ydoc::wire();
    let base = sent(
        "base",
        0,
        0,
        PATHS[0],
        ContentKind::Plaintext,
        None,
        doc.encode_full_state(),
    );
    let claim = base.envelope.payload["lineageClaimId"]
        .as_str()
        .expect("claim")
        .to_owned();
    for device in [&mut kept, &mut each] {
        let answer = device.deliver(&base, false, &NoFaults);
        assert!(answer.contains("Applied"), "{answer}");
    }
    let updates = (0..count)
        .map(|at| {
            sent(
                "typist",
                at as i64,
                at as i64 + 1,
                PATHS[0],
                ContentKind::Plaintext,
                Some(&claim),
                doc.plaintext_insert(at as u32, "x"),
            )
        })
        .collect();
    (kept, each, updates)
}

/// Stops the engine the `nth` time it reaches `point`.
struct StopAt {
    point: FaultPoint,
    before: AtomicUsize,
}

impl StopAt {
    fn nth(point: FaultPoint, nth: usize) -> Self {
        StopAt {
            point,
            before: AtomicUsize::new(nth),
        }
    }
}

impl FaultInjector for StopAt {
    fn poll(&self, point: FaultPoint) -> FaultAction {
        if point == self.point && self.before.fetch_sub(1, Ordering::AcqRel) == 0 {
            FaultAction::Crash
        } else {
            FaultAction::Continue
        }
    }
}

/// Every step of a drain that folds the note on its way: each append, the
/// fold, the final Markdown and the removal of the queue.
#[test]
fn a_stop_at_any_step_of_a_drain_loses_no_acknowledged_update() {
    const KEYS: usize = 70;
    let (mut queued, _each, updates) = typed_run(KEYS);
    for update in &updates {
        let answer = queued.deliver(update, true, &NoFaults);
        assert!(answer.contains("Applied"), "{answer}");
    }
    assert_eq!(queued.queued().len(), KEYS);
    let image = queued.path.with_file_name("queued.db");
    queued
        .store
        .read_with(|conn| {
            conn.execute("VACUUM INTO ?1", [image.to_string_lossy().into_owned()])
                .map_err(SyncError::corrupt)
        })
        .expect("copy the store");

    for point in [
        FaultPoint::StorageBeforePersist,
        FaultPoint::StorageAfterCommitBeforeAck,
    ] {
        let mut nth = 0;
        loop {
            let scratch = ScratchDir::new_named("queued-stop").expect("scratch");
            // Where a workspace keeps it: elsewhere no search entry is written.
            let path = dohc_engine_testkit::engine_db_path(&scratch).expect("path");
            std::fs::copy(&image, &path).expect("copy");
            let mut store = EngineStore::open(&path, 3_000).expect("open");
            let faults = StopAt::nth(point, nth);
            let stopped = drain_deferred_ydoc_for_key(
                &mut store,
                &mut WriterDocCache::new(),
                &key(),
                &faults,
            );
            let reached = faults.before.load(Ordering::Acquire) > KEYS * 4;
            drop(store);

            // A new process: nothing kept, the same file.
            let mut after = Device {
                store: EngineStore::open(&path, 3_100).expect("reopen"),
                cache: WriterDocCache::new(),
                path,
                _scratch: scratch,
            };
            let at = format!("{point:?} number {nth}: {stopped:?}");
            assert_eq!(
                read_replication_acked_seq(&after.store, "ws", "typist").expect("ack"),
                KEYS as i64 - 1,
                "{at}"
            );
            let answer = after.drain(&NoFaults);
            assert!(answer.starts_with("Ok"), "{at}: {answer}");
            assert_eq!(after.note().plaintext_string(), "x".repeat(KEYS), "{at}");
            assert_eq!(after.queued(), Vec::<String>::new(), "{at}");
            assert_eq!(
                after.rows("SELECT text FROM engine_search_files_fts"),
                vec!["x".repeat(KEYS)],
                "{at}"
            );
            if !reached {
                assert!(nth > KEYS, "{at}: only {nth} steps");
                break;
            }
            // The first appends, those around the fold at 64 rows, and all
            // that follows the last append.
            nth = match nth {
                0..=2 | 62.. => nth + 1,
                _ => 62,
            };
        }
    }
}

/// A keyed value under one root and a letter under the plain text.
fn keyed_value_and_letter() -> Vec<u8> {
    let mut update = vec![2, 1, 20, 0, 0x24, 1, 1, b'm', 1, b'k', 1, b'v'];
    update.extend_from_slice(&[1, 10, 0, 0x04, 1, 9]);
    update.extend_from_slice(b"plainText");
    update.extend_from_slice(&[1, b'a', 0]);
    update
}

/// One letter placed after that letter and before that keyed value.
fn letter_between_the_two() -> Vec<u8> {
    vec![1, 1, 5, 0, 0xC4, 10, 0, 20, 0, 1, b'x', 0]
}

#[test]
fn an_update_the_drain_refuses_takes_no_neighbour_with_it() {
    let (mut kept, mut each, mut updates) = typed_run(6);
    let claim = updates[0].envelope.payload["lineageClaimId"]
        .as_str()
        .expect("claim")
        .to_owned();
    // What it leans on is not here yet, so it is acknowledged and waits.
    updates.insert(
        3,
        sent(
            "stray",
            0,
            100,
            PATHS[0],
            ContentKind::Plaintext,
            Some(&claim),
            letter_between_the_two(),
        ),
    );
    // Queued by arrival: its relay number puts it between the keys.
    for (at, update) in updates.iter_mut().enumerate() {
        update.envelope.relay_seq = Some(at as i64 + 1);
    }
    for update in &updates {
        let answer = kept.deliver(update, true, &NoFaults);
        assert!(answer.contains("Applied"), "{answer}");
        assert_eq!(answer, each.deliver(update, true, &NoFaults));
    }
    // Now it is, and the stray letter no longer fits the note. Only the
    // drain can find that out.
    for device in [&mut kept, &mut each] {
        let answer = device.type_locally(&keyed_value_and_letter());
        assert!(answer.starts_with("Ok"), "{answer}");
    }
    let drained = kept.drain(&NoFaults);
    assert_eq!(drained, each.drain(&NoFaults));
    assert_eq!(
        drained.matches("ReplicationRefusal").count(),
        1,
        "{drained}"
    );
    assert!(drained.contains("stray"), "{drained}");
    assert_same(&kept, &each, "after the refusal");
    let text = kept.note().plaintext_string();
    assert_eq!(text.matches('x').count(), 6, "a neighbour was lost: {text}");
    assert_eq!(kept.queued(), Vec::<String>::new());
}

#[test]
fn an_update_that_never_joined_the_queue_is_not_in_the_note_the_next_is_judged_on() {
    let (mut kept, mut each, updates) = typed_run(4);
    let on_both = |kept: &mut Device, each: &mut Device, update: &Sent, stop: bool| {
        let deliver = |device: &mut Device| {
            if stop {
                let stop = ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist);
                device.deliver(update, true, stop.as_ref())
            } else {
                device.deliver(update, true, &NoFaults)
            }
        };
        let answer = deliver(kept);
        assert_eq!(answer, deliver(each));
        answer
    };
    on_both(&mut kept, &mut each, &updates[0], false);
    // A gap in the sender's numbers, judged and then turned away.
    let gap = on_both(&mut kept, &mut each, &updates[2], false);
    assert!(gap.starts_with("Err"), "{gap}");
    // Judged, then stopped before it was stored.
    let stopped = on_both(&mut kept, &mut each, &updates[1], true);
    assert!(stopped.contains("Crashed"), "{stopped}");
    // Judged, then found to be acknowledged already.
    let again = on_both(&mut kept, &mut each, &updates[0], false);
    assert!(again.contains("Skipped"), "{again}");
    for update in &updates[1..] {
        let answer = on_both(&mut kept, &mut each, update, false);
        assert!(answer.contains("Applied"), "{answer}");
    }
    assert_eq!(kept.drain(&NoFaults), each.drain(&NoFaults));
    assert_same(&kept, &each, "after the drain");
    assert_eq!(kept.note().plaintext_string(), "xxxx");
}

/// The process lives on after a write fails, with what it kept in memory.
#[test]
fn a_write_that_fails_partway_through_a_drain_leaves_nothing_in_memory() {
    for point in [
        FaultPoint::StorageBeforePersist,
        FaultPoint::StorageAfterCommitBeforeAck,
    ] {
        for nth in 0..8 {
            let (mut kept, mut each, updates) = typed_run(5);
            for update in &updates {
                let answer = kept.deliver(update, true, &NoFaults);
                assert_eq!(answer, each.deliver(update, true, &NoFaults));
            }
            let at = format!("{point:?} number {nth}");
            let failed = kept.drain(&StopAt::nth(point, nth));
            assert_eq!(failed, each.drain(&StopAt::nth(point, nth)), "{at}");
            assert_same(&kept, &each, &at);
            assert_eq!(kept.drain(&NoFaults), each.drain(&NoFaults), "{at}");
            assert_same(&kept, &each, &at);
            assert_eq!(kept.note().plaintext_string(), "xxxxx", "{at}");
            assert_eq!(kept.queued(), Vec::<String>::new(), "{at}");
        }
    }
}

/// One letter straight under the old body, which a format-two note may not
/// hold.
fn letter_under_the_old_body() -> Vec<u8> {
    let mut update = vec![1, 1, 6, 0, 0x04, 1, 4];
    update.extend_from_slice(b"body");
    update.extend_from_slice(&[1, b'a', 0]);
    update
}

/// The same behind a letter that waits for client 9's.
fn waiting_letter_under_the_old_body() -> Vec<u8> {
    let mut update = vec![1, 2, 5, 0, 0x84, 9, 0, 1, b'q', 0x04, 1, 4];
    update.extend_from_slice(b"body");
    update.extend_from_slice(&[1, b'a', 0]);
    update
}

/// The refusal comes after the check has tried the update on its own copy of
/// the note. The next update must not be judged on that copy.
#[test]
fn an_update_outside_the_format_two_roots_takes_no_neighbour_with_it() {
    let mut kept = Device::keeping_the_note();
    let mut each = Device::rebuilding_for_each_update();
    let doc = dohc_engine_collab::ydoc::format_two_note_for_test("Text\n");
    let kind = ContentKind::Richdoc;
    let base = sent("base", 0, 0, PATHS[0], kind, None, doc.encode_full_state());
    let claim = base.envelope.payload["lineageClaimId"]
        .as_str()
        .expect("claim")
        .to_owned();
    let mut relay_seq = 0;
    let mut next = |origin: &str, origin_seq: i64, bytes: Vec<u8>| {
        relay_seq += 1;
        let claim = Some(claim.as_str());
        sent(origin, origin_seq, relay_seq, PATHS[0], kind, claim, bytes)
    };
    let mut line = 0;
    let mut typed = || {
        line += 1;
        doc.richdoc_append_paragraph(&format!("line {line}"))
    };
    for device in [&mut kept, &mut each] {
        let answer = device.deliver(&base, false, &NoFaults);
        assert!(answer.contains("Applied"), "{answer}");
    }
    // Open: the stray letter waits for one that is not here yet, so it is
    // acknowledged. Only the drain finds out where it lands.
    for update in [
        next("typist", 0, typed()),
        next("stray", 0, waiting_letter_under_the_old_body()),
        next("typist", 1, typed()),
        next("typist", 2, typed()),
    ] {
        let answer = kept.deliver(&update, true, &NoFaults);
        assert!(answer.contains("Applied"), "{answer}");
        assert_eq!(answer, each.deliver(&update, true, &NoFaults));
    }
    for device in [&mut kept, &mut each] {
        let answer = device.type_locally(&[1, 1, 9, 0, 0x04, 1, 1, b'm', 1, b'k', 0]);
        assert!(answer.starts_with("Ok"), "{answer}");
    }
    let drained = kept.drain(&NoFaults);
    assert_eq!(drained, each.drain(&NoFaults));
    assert_eq!(
        drained.matches("ReplicationRefusal").count(),
        1,
        "{drained}"
    );
    assert!(
        drained.contains("stray") && drained.contains("outside-format-two-roots"),
        "{drained}"
    );
    assert_same(&kept, &each, "after the drain");
    // Closed: refused at the door, and the next key is not.
    for (update, taken) in [
        (next("typist", 3, typed()), true),
        (next("other", 0, letter_under_the_old_body()), false),
        (next("typist", 4, typed()), true),
    ] {
        let answer = kept.deliver(&update, false, &NoFaults);
        assert_eq!(answer.contains("Applied"), taken, "{answer}");
        assert_eq!(answer, each.deliver(&update, false, &NoFaults));
    }
    assert_same(&kept, &each, "after the closed note");
    let text = kept
        .rows("SELECT text FROM engine_search_files_fts")
        .join("");
    for line in 1..=5 {
        assert!(text.contains(&format!("line {line}")), "{text}");
    }
}
