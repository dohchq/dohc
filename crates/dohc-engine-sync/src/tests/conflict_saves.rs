//! A question about saves made apart offers each real save, and names what
//! the file holds.

use super::record_file_edit::resolve_named;
use super::two_renames::{A, B, C, Devices, FILE, Kind, ORIGINS, devices_with};
use super::*;
use crate::{ConflictFile, ConflictReview, prepare_reviewed_answer, review_conflict_in};
use dohc_engine_collab::{ContentKind, Ydoc};
use dohc_engine_domain::ResolveConflictKind::{self, KeepCurrent};
use dohc_engine_domain::{ResolveTextConflict, TextConflict};

const PACKING: &str = "# Packing\n\n- Passport\n- Bag\n";
const SUITCASE: &str = "# Packing\n\n- Passport\n- Ana's big suitcase\n";
const SMALL_BAG: &str = "# Packing\n\n- Passport\n- Laptop's small bag\n";
const CHOSEN: &str = "# Packing\n\n- Passport\n- One bag each\n";

fn note(text: &str) -> Devices {
    let history = dohc_engine_collab::ydoc::format_two_note_for_test(text);
    devices_with(Kind::Note, text, ContentKind::Richdoc.as_str(), &history)
}

/// A and B each save the file offline, then everyone syncs.
fn asked(mut d: Devices) -> Devices {
    d.writes(A, "order", SUITCASE, "a-save", 100);
    d.writes(B, "order", SMALL_BAG, "b-save", 200);
    d.syncs();
    assert_eq!(d.open(), [1, 1, 1], "everyone is asked");
    d
}

fn blob(store: &EngineStore, sha: &str) -> String {
    store
        .read_with(|conn| {
            conn.query_row("SELECT text FROM blobs WHERE sha256=?1", [sha], |row| {
                row.get(0)
            })
        })
        .expect("the text")
}

fn question(store: &EngineStore) -> (TextConflict, ConflictReview) {
    store
        .read_with(|conn| {
            let id: String = conn
                .query_row(
                    "SELECT conflict_id FROM conflicts WHERE status='open'",
                    [],
                    |row| row.get(0),
                )
                .map_err(SyncError::corrupt)?;
            let mut conflict = dohc_engine_domain::load_text_conflict_in_tx(conn, "ws", &id)
                .map_err(SyncError::corrupt)?
                .expect("the question");
            let review = review_conflict_in(conn, &mut conflict)?.expect("a review");
            Ok::<_, SyncError>((conflict, review))
        })
        .expect("read the question")
}

fn now(conflict: &TextConflict) -> &str {
    &conflict.current.snapshot.as_ref().expect("the file").text
}

/// Each save offered: whether this computer made it, when, and its text.
fn saves(store: &EngineStore) -> Vec<(bool, i64, String)> {
    let (_, review) = question(store);
    let save = |save: crate::ConflictSave| {
        (
            save.this_computer,
            save.saved_at_ms,
            blob(store, &save.blob_sha256),
        )
    };
    review.saves.into_iter().map(save).collect()
}

fn answer(
    store: &mut EngineStore,
    review: &str,
    resolution: ResolveConflictKind,
    save: Option<&str>,
    name: &str,
) -> bool {
    let conflict_id = question(store).0.conflict_id;
    let mut input = ResolveTextConflict {
        workspace_id: "ws".into(),
        conflict_id,
        resolution,
        object_id: name.into(),
        write_moment_id: name.into(),
        delete_moment_id: format!("{name}-delete"),
        metadata_origin: "sync".into(),
        metadata_summary: None,
        metadata_correlation_id: None,
        author_json: None,
        now_ms: 2_500,
        request_id: None,
        conflict_answer_budget_bytes: usize::MAX,
    };
    let current = prepare_reviewed_answer(store, &mut input, review, save, &NoFaults);
    let current = current.expect("prepare the answer");
    if current {
        resolve_named(store, input.resolution, name, name);
    }
    current
}

#[track_caller]
fn settled(d: &mut Devices, text: &str, case: &str) {
    d.syncs();
    assert_eq!(d.open(), [0, 0, 0], "{case}: nobody is asked");
    for (who, store) in d.stores.iter().enumerate() {
        let sha: String = store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT blob_sha256 FROM snapshots WHERE object_id=?1",
                    [FILE],
                    |row| row.get(0),
                )
            })
            .expect("the file");
        assert!(blob(store, &sha) == text, "{case}: {}", ORIGINS[who]);
    }
}

#[test]
fn each_computer_is_offered_both_saves_and_told_the_file_is_neither() {
    let d = asked(note(PACKING));
    for (who, own, other) in [
        (A, (100, SUITCASE), (200, SMALL_BAG)),
        (B, (200, SMALL_BAG), (100, SUITCASE)),
    ] {
        let store = &d.stores[who];
        let offered = [
            (true, own.0, own.1.to_owned()),
            (false, other.0, other.1.to_owned()),
        ];
        assert_eq!(saves(store), offered, "{}", ORIGINS[who]);
        let (conflict, review) = question(store);
        assert_eq!(review.file, ConflictFile::Joined, "{}", ORIGINS[who]);
        assert!(![SUITCASE, SMALL_BAG].contains(&now(&conflict)));
    }
    // The third computer saved nothing, so neither save is its own.
    let offered = [
        (false, 100, SUITCASE.to_owned()),
        (false, 200, SMALL_BAG.to_owned()),
    ];
    assert_eq!(saves(&d.stores[C]), offered);
}

#[test]
fn a_file_that_is_one_of_the_saves_is_not_called_joined() {
    let d = asked(devices_with(
        Kind::Text,
        PACKING,
        "plaintext",
        &Ydoc::wire(),
    ));
    for (who, own) in [(A, SUITCASE), (B, SMALL_BAG)] {
        let (conflict, review) = question(&d.stores[who]);
        assert_eq!(review.file, ConflictFile::Side, "{}", ORIGINS[who]);
        assert_eq!(now(&conflict), own);
        assert_eq!(saves(&d.stores[who])[0].2, own);
    }
}

#[test]
fn only_the_last_save_of_each_computer_is_offered() {
    let mut d = note(PACKING);
    d.writes(
        A,
        "order",
        "# Packing\n\n- Passport\n- Suit\n",
        "a-draft",
        90,
    );
    d.writes(
        B,
        "order",
        "# Packing\n\n- Passport\n- Sack\n",
        "b-draft",
        95,
    );
    let d = asked(d);
    // A's last save waits behind the question on the third computer, whose
    // History has only the one before it.
    let id = question(&d.stores[C]).0.conflict_id;
    let waiting = crate::waiting_versions(&d.stores[C], "ws", &[&id]).expect("what waits");
    assert_eq!(waiting[&id].origin_id, ORIGINS[A]);
    for (who, from_a) in [
        (A, SUITCASE),
        (B, SUITCASE),
        (C, "# Packing\n\n- Passport\n- Suit\n"),
    ] {
        let mut texts: Vec<_> = saves(&d.stores[who])
            .into_iter()
            .map(|save| save.2)
            .collect();
        texts.sort();
        let mut offered = [from_a, SMALL_BAG];
        offered.sort_unstable();
        assert_eq!(texts, offered, "{}", ORIGINS[who]);
    }
}

#[test]
fn any_of_the_three_answers_settles_every_computer() {
    let start = asked(note(PACKING));
    for who in [A, B] {
        let (conflict, review) = question(&start.stores[who]);
        assert_eq!(review.saves.len(), 2, "{}", ORIGINS[who]);
        let choices = review
            .saves
            .iter()
            .map(|save| Some(save.moment_id.as_str()))
            .chain([None]);
        for save in choices {
            let mut d = start.copy();
            let case = format!("{} keeps {save:?}", ORIGINS[who]);
            let kept = match save {
                Some("a-save") => SUITCASE.to_owned(),
                Some(_) => SMALL_BAG.to_owned(),
                None => now(&conflict).to_owned(),
            };
            assert!(
                answer(&mut d.stores[who], &review.id, KeepCurrent, save, "answer"),
                "{case}"
            );
            d.syncs();
            // The third computer is asked again unless the first one answers,
            // as after any answer about a note. The kept text is in its file.
            if who == B {
                assert_eq!(d.open(), [0, 0, 1], "{case}");
                let (conflict, review) = question(&d.stores[C]);
                assert_eq!(now(&conflict), kept, "{case}");
                assert!(answer(
                    &mut d.stores[C],
                    &review.id,
                    KeepCurrent,
                    None,
                    "again"
                ));
            }
            settled(&mut d, &kept, &case);
        }
    }
}

#[test]
fn a_file_edited_since_is_named_so_and_can_still_be_answered() {
    for kind in [Kind::Note, Kind::Text] {
        let mut d = asked(match kind {
            Kind::Note => note(PACKING),
            _ => devices_with(kind, PACKING, "plaintext", &Ydoc::wire()),
        });
        let shown = question(&d.stores[A]).1.id;
        d.writes(A, "order", CHOSEN, "a-later", 1_000);
        let (conflict, review) = question(&d.stores[A]);
        assert_eq!(
            (review.file, now(&conflict)),
            (ConflictFile::Edited, CHOSEN),
            "{kind:?}"
        );
        let mut texts: Vec<_> = saves(&d.stores[A]).into_iter().map(|save| save.2).collect();
        texts.sort();
        assert_eq!(
            texts,
            [SUITCASE, SMALL_BAG],
            "{kind:?}: the saves stay on offer"
        );

        // The dialog that opened before the edit refuses and changes nothing.
        assert!(
            !answer(&mut d.stores[A], &shown, KeepCurrent, None, "stale"),
            "{kind:?}"
        );
        assert!(!answer(
            &mut d.stores[A],
            &shown,
            KeepCurrent,
            Some("b-save"),
            "stale"
        ));
        assert_eq!(question(&d.stores[A]).1, review, "{kind:?}");

        let mut other = d.copy();
        assert!(
            answer(&mut d.stores[A], &review.id, KeepCurrent, None, "answer"),
            "{kind:?}"
        );
        settled(&mut d, CHOSEN, &format!("{kind:?} keeps the edit"));
        assert!(answer(
            &mut other.stores[A],
            &review.id,
            KeepCurrent,
            Some("a-save"),
            "answer"
        ));
        settled(&mut other, SUITCASE, &format!("{kind:?} goes back"));
    }
}

/// A question carries the other computer's id for the text both started from.
#[test]
fn a_start_this_computer_knows_by_another_id_still_shows_its_own_save() {
    let mut d = asked(note(PACKING));
    let offered = saves(&d.stores[A]);
    d.stores[A]
        .write_with(&NoFaults, |tx| {
            tx.execute("UPDATE conflicts SET base_latest_moment_id='their-id'", [])
                .map_err(SyncError::persist)
        })
        .expect("name the start as the other computer does");
    assert_eq!(saves(&d.stores[A]), offered);
    assert_eq!(question(&d.stores[A]).1.file, ConflictFile::Joined);
}

#[test]
fn a_save_that_cannot_be_found_is_not_offered() {
    let mut d = asked(note(PACKING));
    d.stores[A]
        .write_with(&NoFaults, |tx| {
            tx.execute("DELETE FROM replication_log WHERE json_extract(payload_json,'$.momentId')='a-save' AND op_kind='moment.append'", [])
                .map_err(SyncError::persist)
        })
        .expect("forget who saved it");
    assert_eq!(saves(&d.stores[A]), [(false, 200, SMALL_BAG.to_owned())]);
    let (_, review) = question(&d.stores[A]);
    assert_eq!(review.file, ConflictFile::Joined);
    assert!(!answer(
        &mut d.stores[A],
        &review.id,
        KeepCurrent,
        Some("a-save"),
        "answer"
    ));
}

#[test]
fn typing_that_no_computer_saved_is_never_offered_as_a_save() {
    let history = Ydoc::wire();
    history.plaintext_insert(0, "Bag\n");
    let mut d = devices_with(Kind::Note, "Bag\n", "plaintext", &history);
    let sha = d.stores[C]
        .put_binary_blob(&history.plaintext_insert(0, "Typed. "))
        .expect("the typing");
    let mut typed = d
        .relay
        .iter()
        .find(|op| op.origin_id == "device-d")
        .expect("history")
        .clone();
    typed.origin_seq = 1;
    typed.payload["isBaseState"] = json!(false);
    typed.payload["updateBlobSha256"] = json!(sha);
    d.writes(A, "order", "Suitcase\n", "a-save", 100);
    d.writes(B, "order", "Small bag\n", "b-save", 200);
    d.syncs();
    d.relay.push(typed);
    d.syncs();
    assert_eq!(d.open(), [1, 1, 1]);
    for who in [A, B, C] {
        let (conflict, review) = question(&d.stores[who]);
        assert!(now(&conflict).contains("Typed. "), "{}", ORIGINS[who]);
        assert_eq!(review.file, ConflictFile::Joined, "{}", ORIGINS[who]);
        let mut texts: Vec<_> = saves(&d.stores[who])
            .into_iter()
            .map(|save| save.2)
            .collect();
        texts.sort();
        assert_eq!(texts, ["Small bag\n", "Suitcase\n"], "{}", ORIGINS[who]);
    }
}

struct Open;
impl LeaseProbe for Open {
    fn is_live(&self, _key: &dohc_engine_collab::DocKey) -> bool {
        true
    }
}

#[test]
fn a_note_open_when_the_save_arrives_offers_both_once_it_closes() {
    let mut d = note(PACKING);
    d.writes(A, "order", SUITCASE, "a-save", 100);
    d.writes(B, "order", SMALL_BAG, "b-save", 200);
    d.sends(B);
    d.pulls(A, &Open);
    let key = dohc_engine_collab::DocKey::new("ws", "main", FILE).expect("the note's key");
    let mut cache = WriterDocCache::new();
    crate::drain_deferred_ydoc_for_key(&mut d.stores[A], &mut cache, &key, &NoFaults)
        .expect("the closing drain");
    d.pulls(A, &NoLiveLeases);
    let offered = [
        (true, 100, SUITCASE.to_owned()),
        (false, 200, SMALL_BAG.to_owned()),
    ];
    assert_eq!(saves(&d.stores[A]), offered);
    assert_eq!(question(&d.stores[A]).1.file, ConflictFile::Joined);
}

#[test]
fn a_large_save_is_kept_by_name() {
    let log = |letter: &str| format!("{}\n", letter.repeat(3 * 1024 * 1024));
    let history = Ydoc::wire();
    history.plaintext_insert(0, "Log\n");
    let mut d = devices_with(Kind::Note, "Log\n", "plaintext", &history);
    d.writes(A, "order", &log("a"), "a-save", 100);
    d.writes(B, "order", &log("b"), "b-save", 200);
    d.sends(B);
    d.pulls(A, &NoLiveLeases);
    let (_, review) = question(&d.stores[A]);
    assert_eq!(review.saves.len(), 2);
    assert!(answer(
        &mut d.stores[A],
        &review.id,
        KeepCurrent,
        Some("a-save"),
        "answer"
    ));
    let sha: String = d.stores[A]
        .read_with(|conn| conn.query_row("SELECT blob_sha256 FROM snapshots", [], |row| row.get(0)))
        .expect("the file");
    assert!(blob(&d.stores[A], &sha) == log("a"));
}
