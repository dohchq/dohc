//! Two devices save one note in another editor while neither can sync. A
//! file never holds a line that nobody wrote.

use super::two_renames::{A, B, C, Devices, FILE, Kind, ORIGINS, devices_with};
use super::*;
use dohc_engine_collab::{ContentKind, DocKey, WriterDocCache, Ydoc};
use dohc_engine_domain::ResolveConflictKind::{ApplyIncoming, KeepCurrent};

const PACKING: &str = "# Packing\n\n- Passport\n- Bag\n";
const SUITCASE: &str = "# Packing\n\n- Passport\n- Ana's big suitcase\n";
const SMALL_BAG: &str = "# Packing\n\n- Passport\n- Laptop's small bag\n";

/// Every device holds `text` as a note dohc keeps live history for, stored in
/// the current format, or in the first one for a note from an older build.
fn note(format: u8, text: &str) -> Devices {
    let history = if format == 2 {
        dohc_engine_collab::ydoc::format_two_note_for_test(text)
    } else {
        let history = Ydoc::wire();
        history
            .rewrite_content_to_markdown(ContentKind::Richdoc, text)
            .expect("the note");
        history
    };
    devices_with(Kind::Note, text, "richdoc", &history)
}

/// A and B each save the note offline, then everyone syncs.
fn saved_apart(format: u8, base: &str, a: &str, b: &str, first: usize) -> Devices {
    let mut d = note(format, base);
    d.writes(A, "order", a, "a-save", 100);
    d.writes(B, "order", b, "b-save", 100);
    d.sends(first);
    d.syncs();
    d
}

fn text(store: &EngineStore, sha: &str) -> String {
    store
        .read_with(|conn| {
            conn.query_row("SELECT text FROM blobs WHERE sha256=?1", [sha], |row| {
                row.get(0)
            })
        })
        .expect("the text")
}

/// Every text this device put in a file, the current one last.
fn written(store: &EngineStore) -> Vec<String> {
    store
        .read_with(|conn| {
            conn.prepare(
                "SELECT b.text FROM materialization_jobs j JOIN blobs b ON b.sha256=j.content_sha256 \
                 UNION ALL SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256",
            )?
            .query_map([], |row| row.get(0))?
            .collect()
        })
        .expect("the files")
}

/// No file on any device ever held a line outside `sources`.
#[track_caller]
fn only_lines_of(d: &Devices, sources: &[&str], case: &str) {
    for (who, store) in d.stores.iter().enumerate() {
        for file in written(store) {
            for line in file.lines() {
                assert!(
                    sources
                        .iter()
                        .any(|source| source.lines().any(|own| own == line)),
                    "{case}, {}: nobody wrote {line:?}",
                    ORIGINS[who]
                );
            }
        }
    }
}

#[test]
fn the_same_line_saved_apart_asks_about_both_real_versions() {
    for (format, first) in [(2, A), (2, B), (1, A), (1, B)] {
        let case = format!("format {format}, {} first", ORIGINS[first]);
        let d = saved_apart(format, PACKING, SUITCASE, SMALL_BAG, first);
        only_lines_of(&d, &[PACKING, SUITCASE, SMALL_BAG], &case);
        assert_eq!(d.open(), [1, 1, 1], "{case}: everyone is asked once");
        for (who, own) in [(A, SUITCASE), (B, SMALL_BAG)] {
            let other = if who == A { SMALL_BAG } else { SUITCASE };
            let sides = d.sides(who).map(|(_, sha)| text(&d.stores[who], &sha));
            assert_eq!(sides, [own, other], "{case}, {}", ORIGINS[who]);
        }
        let mut sides = d.sides(C).map(|(_, sha)| text(&d.stores[C], &sha));
        sides.sort();
        assert_eq!(sides, [SUITCASE, SMALL_BAG], "{case}, the third device");
    }
}

#[test]
fn an_answer_about_the_same_line_settles_every_device_on_that_version() {
    for format in [2, 1] {
        for (answer, kept) in [(KeepCurrent, SUITCASE), (ApplyIncoming, SMALL_BAG)] {
            let case = format!("format {format}, {answer:?}");
            let mut d = saved_apart(format, PACKING, SUITCASE, SMALL_BAG, A);
            d.answers(A, answer, "answer");
            d.syncs();
            let (_, sha) = d.settled(&case);
            assert_eq!(text(&d.stores[A], &sha), kept, "{case}");
            only_lines_of(&d, &[PACKING, SUITCASE, SMALL_BAG], &case);

            // The note still syncs both ways.
            let later = kept.replace("Passport", "Passport and visa");
            d.writes(B, "order", &later, "b-later", 3_000);
            d.syncs();
            let (_, sha) = d.settled(&format!("{case}, B edits"));
            assert_eq!(text(&d.stores[A], &sha), later, "{case}");
        }
    }
}

#[test]
fn different_lines_saved_apart_merge_without_a_question() {
    let base = "# Packing\n\n- Passport\n- Bag\n- Coat\n- Shoes\n";
    let a = "# Packing\n\n- Passport and visa\n- Bag\n- Coat\n- Shoes\n";
    for (b, both) in [
        (
            "# Packing\n\n- Passport\n- Bag\n- Coat\n- Two shoes\n",
            "# Packing\n\n- Passport and visa\n- Bag\n- Coat\n- Two shoes\n",
        ),
        // The very next line.
        (
            "# Packing\n\n- Passport\n- Big bag\n- Coat\n- Shoes\n",
            "# Packing\n\n- Passport and visa\n- Big bag\n- Coat\n- Shoes\n",
        ),
        (
            "# Packing\n\n- Passport\n- Bag\n- Coat\n- Shoes\n- Hat\n",
            "# Packing\n\n- Passport and visa\n- Bag\n- Coat\n- Shoes\n- Hat\n",
        ),
    ] {
        for first in [A, B] {
            let case = format!("{b:?}, {} first", ORIGINS[first]);
            let d = saved_apart(2, base, a, b, first);
            only_lines_of(&d, &[base, a, b], &case);
            let (_, sha) = d.settled(&case);
            assert_eq!(text(&d.stores[A], &sha), both, "{case}");
        }
    }
}

/// One device's changes sit on both sides of the other's. An outside save
/// replaces everything between its first and last change, so the note cannot
/// merge these. Neither change is lost without a question.
#[test]
fn lines_saved_around_each_other_ask_instead_of_losing_one() {
    let base = "# L\n\nOne.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.\n";
    let a = "# L\n\nOne A.\n\nTwo.\n\nThree.\n\nFour.\n\nFive A.\n";
    let b = "# L\n\nOne.\n\nTwo.\n\nThree B.\n\nFour.\n\nFive.\n";
    for (format, first) in [(2, A), (2, B), (1, A), (1, B)] {
        let case = format!("format {format}, {} first", ORIGINS[first]);
        let d = saved_apart(format, base, a, b, first);
        assert_eq!(d.open(), [1, 1, 1], "{case}");
        for (who, own, other) in [(A, a, b), (B, b, a)] {
            let sides = d.sides(who).map(|(_, sha)| text(&d.stores[who], &sha));
            assert_eq!(sides, [own, other], "{case}, {}", ORIGINS[who]);
            for file in written(&d.stores[who]) {
                assert!([base, a, b].contains(&file.as_str()), "{case}: {file}");
            }
        }
    }
}

/// The same save on both is one change, however each computer wrote it.
#[test]
fn the_same_save_on_both_asks_nothing() {
    for format in [2, 1] {
        let d = saved_apart(format, PACKING, SUITCASE, SUITCASE, A);
        assert_eq!(d.open(), [0, 0, 0], "format {format}");
        for store in &d.stores {
            for file in written(store) {
                assert!([PACKING, SUITCASE].contains(&file.as_str()), "{file}");
            }
        }
    }
}

#[test]
fn several_offline_saves_ask_about_the_last_of_each() {
    let mut d = note(2, PACKING);
    let draft = "# Packing\n\n- Passport\n- Ana's suitcase\n";
    d.writes(A, "order", draft, "a-draft", 90);
    d.writes(A, "order", SUITCASE, "a-save", 100);
    d.writes(B, "order", SMALL_BAG, "b-save", 100);
    d.syncs();
    only_lines_of(&d, &[PACKING, draft, SUITCASE, SMALL_BAG], "two saves");
    assert_eq!(d.open()[..2], [1, 1], "both are asked");
    // A later save records what the note held before it, unless that is a mix.
    for store in &mut d.stores[..2] {
        store
            .write_with(&NoFaults, |tx| {
                let prepared = crate::prepare_local_ydoc_lineage_in_tx(tx, &key())?;
                assert!(prepared.projection().is_none(), "nothing to keep");
                Ok::<_, SyncError>(())
            })
            .expect("prepare a save");
    }
    for (who, own, other) in [(A, SUITCASE, SMALL_BAG), (B, SMALL_BAG, SUITCASE)] {
        let sides = d.sides(who).map(|(_, sha)| text(&d.stores[who], &sha));
        assert_eq!(sides, [own, other], "{}", ORIGINS[who]);
    }
}

#[test]
fn a_save_made_after_the_other_arrived_replaces_its_line() {
    let mut d = note(2, PACKING);
    d.writes(A, "order", SUITCASE, "a-save", 100);
    d.syncs();
    d.writes(B, "order", SMALL_BAG, "b-save", 200);
    d.syncs();
    let (_, sha) = d.settled("one after the other");
    assert_eq!(text(&d.stores[A], &sha), SMALL_BAG);
    only_lines_of(&d, &[PACKING, SUITCASE, SMALL_BAG], "one after the other");
}

/// A saves the note offline while B renames it, and may save the same line.
/// Everyone is asked about the names, and no file mixes two saves.
#[test]
fn a_save_reaches_a_file_the_other_device_renamed() {
    for (b_saves, first) in [(false, A), (false, B), (true, A), (true, B)] {
        let case = format!("B saves: {b_saves}, {} first", ORIGINS[first]);
        let mut d = note(2, PACKING);
        d.writes(A, "order", SUITCASE, "a-save", 100);
        if b_saves {
            d.writes(B, "order", SMALL_BAG, "b-save", 100);
        }
        d.renames(B, "order", "bags", 110);
        d.sends(first);
        d.syncs();
        only_lines_of(&d, &[PACKING, SUITCASE, SMALL_BAG], &case);
        assert_eq!(d.open(), [1, 1, 1], "{case}");
        // Only A changed the text, so B's renamed file takes it.
        let own = if b_saves { SMALL_BAG } else { SUITCASE };
        let sides = d
            .sides(B)
            .map(|(path, sha)| (path, text(&d.stores[B], &sha)));
        assert_eq!(
            sides,
            [
                ("bags.md".to_owned(), own.to_owned()),
                ("order.md".to_owned(), SUITCASE.to_owned())
            ],
            "{case}"
        );
        assert_eq!(written(&d.stores[B]).pop().as_deref(), Some(own), "{case}");
    }
}

fn key() -> DocKey {
    DocKey::new("ws", "main", FILE).expect("the note")
}

/// The note is open in an editor on this device.
struct Open;

impl LeaseProbe for Open {
    fn is_live(&self, _key: &DocKey) -> bool {
        true
    }
}

/// What an editor that opens the note shows.
fn shown(store: &EngineStore) -> String {
    let persisted = dohc_engine_collab::load_persisted(store, &key())
        .expect("load the note")
        .expect("the note");
    persisted
        .doc
        .project(ContentKind::Richdoc)
        .expect("the note reads")
        .content
}

/// Nobody can open a note under review, so it may hold both saves. Any other
/// note shows only lines somebody wrote.
#[track_caller]
fn opens_whole(d: &Devices, who: usize, sources: &[&str], case: &str) {
    if d.open()[who] > 0 {
        return;
    }
    for line in shown(&d.stores[who]).lines() {
        assert!(
            sources
                .iter()
                .any(|source| source.lines().any(|own| own == line)),
            "{case}, {}: the editor shows {line:?}",
            ORIGINS[who]
        );
    }
}

/// The open editor takes what waits for it.
fn drains_live(store: &mut EngineStore) {
    let claim = dohc_engine_collab::read_marker(store, &key())
        .expect("marker")
        .and_then(|marker| marker.lineage_claim_id);
    crate::drain_deferred_ydoc_for_live_session(
        store,
        &mut WriterDocCache::new(),
        &key(),
        claim.as_deref(),
        &NoFaults,
    )
    .expect("the editor's drain");
}

fn closes(store: &mut EngineStore) {
    crate::drain_deferred_ydoc_for_key(store, &mut WriterDocCache::new(), &key(), &NoFaults)
        .expect("the closing drain");
}

#[track_caller]
fn asks_about(d: &Devices, saves: [&str; 2], case: &str) {
    assert_eq!(d.open(), [1, 1, 1], "{case}: everyone is asked once");
    for (who, own, other) in [(A, saves[0], saves[1]), (B, saves[1], saves[0])] {
        let sides = d.sides(who).map(|(_, sha)| text(&d.stores[who], &sha));
        assert_eq!(sides, [own, other], "{case}, {}", ORIGINS[who]);
    }
}

#[test]
fn an_open_note_never_takes_a_mixed_line() {
    let saves = [PACKING, SUITCASE, SMALL_BAG];
    for editor_drains in [false, true] {
        let case = format!("the editor drains: {editor_drains}");
        let mut d = note(2, PACKING);
        d.writes(A, "order", SUITCASE, "a-save", 100);
        d.writes(B, "order", SMALL_BAG, "b-save", 100);
        d.sends(B);
        d.pulls(A, &Open);
        if editor_drains {
            drains_live(&mut d.stores[A]);
            opens_whole(&d, A, &saves, &case);
            d.pulls(A, &Open);
        }
        closes(&mut d.stores[A]);
        only_lines_of(&d, &saves, &case);
        opens_whole(&d, A, &saves, &case);
        d.syncs();
        only_lines_of(&d, &saves, &case);
        asks_about(&d, [SUITCASE, SMALL_BAG], &case);
    }
}

#[test]
fn an_open_note_still_shows_a_save_of_other_lines() {
    let visa = "# Packing\n\n- Passport and visa\n- Bag\n";
    let both = "# Packing\n\n- Passport and visa\n- Laptop's small bag\n";
    for a_saves in [false, true] {
        let case = format!("A saves: {a_saves}");
        let mut d = note(2, PACKING);
        if a_saves {
            d.writes(A, "order", visa, "a-save", 100);
        }
        d.writes(B, "order", SMALL_BAG, "b-save", 100);
        d.sends(B);
        d.pulls(A, &Open);
        drains_live(&mut d.stores[A]);
        let expected = if a_saves { both } else { SMALL_BAG };
        assert_eq!(shown(&d.stores[A]), expected, "{case}");
        closes(&mut d.stores[A]);
        d.syncs();
        let (_, sha) = d.settled(&case);
        assert_eq!(text(&d.stores[A], &sha), expected, "{case}");
    }
}

#[test]
fn a_pause_before_the_file_change_shows_nothing_mixed() {
    let saves = [PACKING, SUITCASE, SMALL_BAG];
    let mut d = note(2, PACKING);
    d.writes(A, "order", SUITCASE, "a-save", 100);
    d.writes(B, "order", SMALL_BAG, "b-save", 100);
    d.sends(B);
    let file_change = d.relay.pop().expect("the save");
    assert_eq!(file_change.op_kind, "moment.append");
    // Each pull starts from what the store kept, as a restart does.
    for _ in 0..2 {
        d.pulls(A, &NoLiveLeases);
        only_lines_of(&d, &saves, "paused");
        opens_whole(&d, A, &saves, "paused");
        closes(&mut d.stores[A]);
        opens_whole(&d, A, &saves, "opened while paused");
    }
    d.relay.push(file_change);
    d.syncs();
    only_lines_of(&d, &saves, "resumed");
    asks_about(&d, [SUITCASE, SMALL_BAG], "resumed");
}

#[test]
fn a_refused_file_change_leaves_nothing_mixed_and_sync_goes_on() {
    let saves = [PACKING, SUITCASE, SMALL_BAG];
    let mut d = note(2, PACKING);
    d.writes(A, "order", SUITCASE, "a-save", 100);
    d.writes(B, "order", SMALL_BAG, "b-save", 100);
    d.sends(B);
    let file_change = d.relay.last_mut().expect("the save");
    // Only the relay may name a person, so every receiver refuses this.
    file_change.payload["authors"] = json!([{"kind":"human","humanId":"person","humanName":"Ana"}]);
    let refused = file_change.origin_seq;
    d.sends(A);
    for _ in 0..2 {
        for who in [A, C] {
            d.pulls(who, &NoLiveLeases);
        }
    }
    only_lines_of(&d, &saves, "refused");
    for who in [A, C] {
        opens_whole(&d, who, &saves, "refused");
        let acked = read_replication_acked_seq(&d.stores[who], "ws", ORIGINS[B]);
        assert_eq!(acked.expect("B's ack"), refused, "{}", ORIGINS[who]);
    }
}

/// A file keeps the spelling its author chose until the note can write the
/// same meaning. Two saves in such a spelling meet as the two files.
#[test]
fn saves_in_a_spelling_the_note_rewrites_keep_their_own_text() {
    let base = "# Packing\n\n* Passport\n* Bag\n";
    let a = "# Packing\n\n* Passport and visa\n* Bag\n";
    let b = "# Packing\n\n* Passport\n* Laptop's small bag\n";
    for first in [A, B] {
        let case = format!("{} first", ORIGINS[first]);
        let mut d = note(2, PACKING);
        d.writes(A, "order", base, "respelled", 50);
        d.syncs();
        assert_eq!(d.open(), [0, 0, 0], "{case}");
        d.writes(A, "order", a, "a-save", 100);
        d.writes(B, "order", b, "b-save", 100);
        d.sends(first);
        d.syncs();
        for (who, own, other) in [(A, a, b), (B, b, a)] {
            let store = &d.stores[who];
            let file = written(store).pop();
            assert_eq!(file.as_deref(), Some(own), "{case}, {}", ORIGINS[who]);
            assert_eq!(d.open()[who], 1, "{case}, {}", ORIGINS[who]);
            let sides = d.sides(who).map(|(_, sha)| text(store, &sha));
            assert_eq!(sides, [own, other], "{case}, {}", ORIGINS[who]);
            for left in ["markdown_write_obligations", "replication_pending_refusals"] {
                let rows = store.table_row_count(left).expect(left);
                assert_eq!(rows, 0, "{case}, {}: {left}", ORIGINS[who]);
            }
        }
    }
}

/// Every device holds `text` as a plain-text note with live history.
fn plain_note(text: &str) -> (Devices, Ydoc) {
    let history = Ydoc::wire();
    history.plaintext_insert(0, text);
    let d = devices_with(Kind::Note, text, "plaintext", &history);
    (d, history)
}

#[test]
fn saves_too_large_to_hold_together_ask_instead_of_stopping_sync() {
    let log = |letter: &str| format!("{}\n", letter.repeat(8 * 1024 * 1024 + 1));
    let (a, b) = (log("a"), log("b"));
    let (mut d, _) = plain_note("Log\n");
    d.writes(A, "order", &a, "a-save", 100);
    d.writes(B, "order", &b, "b-save", 100);
    d.sends(B);
    d.pulls(A, &NoLiveLeases);
    let sides = d.sides(A).map(|(_, sha)| text(&d.stores[A], &sha));
    assert!(sides == [a, b.clone()], "A is asked about both");
    // Each goes on saving in its own editor while A is asked.
    let mut later = d.copy();
    later.writes(A, "order", "A's short log\n", "a-later", 200);
    later.writes(B, "order", "B's short log\n", "b-later", 200);
    later.sends(B);
    later.pulls(A, &NoLiveLeases);
    let store = &later.stores[A];
    assert_eq!(written(store).pop().as_deref(), Some("A's short log\n"));
    assert_eq!(text(store, &later.sides(A)[1].1), "B's short log\n");

    d.answers(A, ApplyIncoming, "answer");
    d.sends(A);
    d.pulls(B, &NoLiveLeases);
    d.pulls(B, &NoLiveLeases);
    for who in [A, B] {
        assert_eq!(d.open()[who], 0, "{} is answered", ORIGINS[who]);
        assert!(
            written(&d.stores[who]).pop() == Some(b.clone()),
            "{}",
            ORIGINS[who]
        );
    }
}

#[test]
fn a_file_change_that_arrives_after_the_note_closed_still_asks() {
    let saves = [PACKING, SUITCASE, SMALL_BAG];
    let mut d = note(2, PACKING);
    d.writes(A, "order", SUITCASE, "a-save", 100);
    d.writes(B, "order", SMALL_BAG, "b-save", 100);
    d.sends(B);
    let file_change = d.relay.pop().expect("the save");
    d.pulls(A, &Open);
    drains_live(&mut d.stores[A]);
    closes(&mut d.stores[A]);
    // Another computer's edit of the note arrives meanwhile.
    d.writes(
        C,
        "order",
        &PACKING.replace("Passport", "Passport and visa"),
        "c-save",
        90,
    );
    d.sends(C);
    d.pulls(A, &NoLiveLeases);
    let all = [saves[0], saves[1], saves[2], "- Passport and visa"];
    only_lines_of(&d, &all, "waiting");
    opens_whole(&d, A, &all, "waiting");
    d.relay.push(file_change);
    d.pulls(A, &NoLiveLeases);
    d.pulls(A, &NoLiveLeases);
    only_lines_of(&d, &all, "arrived");
    opens_whole(&d, A, &all, "arrived");
    assert_eq!(d.open()[A], 1, "A is asked");
}

/// An older build names the change before the save when the save changed no
/// bytes, and a sender can name a change it never sends.
#[test]
fn an_edit_whose_file_change_never_comes_does_not_wait_for_it() {
    for named in ["created", "never-sent"] {
        let mut d = note(2, PACKING);
        d.writes(B, "order", SMALL_BAG, "b-save", 100);
        d.sends(B);
        let mut later = d.relay.pop().expect("the save");
        d.relay.last_mut().expect("the edit").payload["momentId"] = json!(named);
        if named == "never-sent" {
            d.pulls(A, &NoLiveLeases);
            assert_eq!(shown(&d.stores[A]), PACKING, "{named} waits");
            later.recorded_at_ms += 1;
            d.relay.push(later);
        }
        d.pulls(A, &NoLiveLeases);
        d.pulls(A, &NoLiveLeases);
        assert_eq!(shown(&d.stores[A]), SMALL_BAG, "{named}");
        let file = written(&d.stores[A]).pop();
        assert_eq!(file.as_deref(), Some(SMALL_BAG), "{named}");
        assert_eq!(d.open()[A], 0, "{named}");
    }
}

#[test]
fn typing_that_arrives_while_asked_leaves_both_saves_as_they_are() {
    let (mut d, history) = plain_note("Bag\n");
    d.writes(A, "order", "Ana's big suitcase\n", "a-save", 100);
    d.writes(B, "order", "Laptop's small bag\n", "b-save", 100);
    d.syncs();
    let asked = [A, B, C].map(|who| d.sides(who));
    let sha = d.stores[C]
        .put_binary_blob(&history.plaintext_insert(0, "Typed. "))
        .expect("the typing");
    let base = d
        .relay
        .iter()
        .find(|op| op.origin_id == "device-d")
        .expect("history");
    let mut typed = base.clone();
    typed.origin_seq = 1;
    typed.payload["isBaseState"] = json!(false);
    typed.payload["updateBlobSha256"] = json!(sha);
    d.relay.push(typed);
    d.syncs();
    assert_eq!(
        [A, B, C].map(|who| d.sides(who)),
        asked,
        "the question stands"
    );
    d.answers(A, KeepCurrent, "answer");
    d.syncs();
    assert_eq!(d.open(), [0, 0, 0]);
    let whole = ["Bag\n", "Ana's big suitcase\n", "Laptop's small bag\n"];
    for (who, store) in d.stores.iter().enumerate() {
        for file in written(store) {
            assert!(whole.contains(&file.as_str()), "{}: {file:?}", ORIGINS[who]);
        }
    }
}

/// A's answer replaces the note while B's later save is on its way. That save
/// brings its own file, so no recovered copy merges it by letters.
#[test]
fn a_save_that_missed_the_answer_makes_no_mixed_copy() {
    let later = "# Packing\n\n- Passport\n- Laptop's rucksack\n";
    let mut d = saved_apart(2, PACKING, SUITCASE, SMALL_BAG, A);
    d.writes(B, "order", later, "b-later", 2_000);
    d.answers(A, KeepCurrent, "answer");
    d.syncs();
    only_lines_of(&d, &[PACKING, SUITCASE, SMALL_BAG, later], "missed");
    assert_eq!(written(&d.stores[B]).pop().as_deref(), Some(later));
    for (who, store) in d.stores.iter().enumerate() {
        let asked: Vec<String> = store
            .read_with(|conn| {
                conn.prepare(
                    "SELECT b.text FROM conflicts c JOIN blobs b \
                       ON b.sha256 IN (c.current_blob_sha256,c.incoming_blob_sha256) \
                     WHERE c.status='open'",
                )?
                .query_map([], |row| row.get(0))?
                .collect()
            })
            .expect("the questions");
        assert!(asked.iter().any(|side| side == later), "{}", ORIGINS[who]);
        for side in asked {
            let real = [SUITCASE, SMALL_BAG, later].contains(&side.as_str());
            assert!(real, "{}: nobody saved {side:?}", ORIGINS[who]);
        }
        let files = store.table_row_count("snapshots").expect("files");
        assert_eq!(files, 1, "{}: no copies", ORIGINS[who]);
    }
}
