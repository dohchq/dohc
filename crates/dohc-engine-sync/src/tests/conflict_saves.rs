//! A question about saves made apart offers each real save, and names what
//! the file holds.

use super::record_file_edit::{resolve_named, resolve_reviewed};
use super::two_renames::{A, B, C, Devices, FILE, Kind, ORIGINS, devices_with};
use super::*;
use crate::{ConflictReview, review_conflict_in};
use dohc_engine_collab::{ContentKind, Ydoc};
use dohc_engine_domain::ResolveConflictKind::{self, KeepCurrent};
use dohc_engine_domain::TextConflict;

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
    let resolution = match save {
        Some(id) => ResolveConflictKind::ApplySave(id.into()),
        None => resolution,
    };
    match resolve_reviewed(store, resolution, Some(review), name, name) {
        Ok(()) => true,
        Err(dohc_engine_domain::DomainError::ConflictStaleTarget) => false,
        Err(error) => panic!("{error:?}"),
    }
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
        assert!(!review.edited, "{}", ORIGINS[who]);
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
fn a_file_that_is_one_of_the_saves_offers_no_others() {
    let d = asked(devices_with(
        Kind::Text,
        PACKING,
        "plaintext",
        &Ydoc::wire(),
    ));
    for (who, own) in [(A, SUITCASE), (B, SMALL_BAG)] {
        let (conflict, review) = question(&d.stores[who]);
        assert_eq!((now(&conflict), review.edited), (own, false));
        assert_eq!(review.saves, [], "{}", ORIGINS[who]);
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
    // A's last save waits behind the question on the third computer, so what
    // its History has is not A's last.
    let id = question(&d.stores[C]).0.conflict_id;
    let waiting = crate::waiting_versions(&d.stores[C], "ws", &[&id]).expect("what waits");
    assert_eq!(waiting[&id].origin_id, ORIGINS[A]);
    assert_eq!(saves(&d.stores[C]), []);
    for who in [A, B] {
        let mut texts: Vec<_> = saves(&d.stores[who])
            .into_iter()
            .map(|save| save.2)
            .collect();
        texts.sort();
        assert_eq!(texts, [SUITCASE, SMALL_BAG], "{}", ORIGINS[who]);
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
        assert_eq!((review.edited, now(&conflict)), (true, CHOSEN), "{kind:?}");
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
    assert!(!question(&d.stores[A]).1.edited);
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
        assert!(!review.edited, "{}", ORIGINS[who]);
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
    assert!(!question(&d.stores[A]).1.edited);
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

fn review_of(store: &EngineStore) -> Option<ConflictReview> {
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
            review_conflict_in(conn, &mut conflict)
        })
        .expect("read the question")
}

fn changed(store: &mut EngineStore, sql: &str) {
    let changed = store.write_with(&NoFaults, |tx| {
        tx.execute(sql, []).map_err(SyncError::persist)
    });
    assert!(
        matches!(changed, Ok(TxnOutcome::Committed(1..))),
        "{sql}: {changed:?}"
    );
}

/// One doubt about who saved what, and every save is left out.
#[test]
fn no_save_is_offered_unless_every_one_is_certain() {
    let d = asked(note(PACKING));
    let saved = "WHERE op_kind='moment.append' AND json_extract(payload_json,'$.momentId')=";
    let mut offered = Vec::new();
    let log = |set: &str, save: &str| format!("UPDATE replication_log SET {set} {saved}'{save}'");
    for (doubt, sql) in [
        (
            "this store had another identity when it saved",
            "UPDATE sync_identity SET origin_id='device-a-restored'".to_owned(),
        ),
        (
            "the other save came through a share",
            log("origin_id='share:guest'", "b-save"),
        ),
        (
            "the other save came from the server",
            log("origin_id='service-host:live'", "b-save"),
        ),
        (
            "the other save was refused",
            log("apply_disposition='refused'", "b-save"),
        ),
        (
            "the log does not hold this computer's save",
            format!("DELETE FROM replication_log {saved}'a-save'"),
        ),
        (
            "the log holds one save under two identities",
            format!(
                "INSERT INTO replication_log SELECT workspace_id,'device-x',90,op_kind,\
                 payload_json,recorded_at_ms,1,apply_disposition FROM replication_log {saved}'a-save'"
            ),
        ),
        (
            "a save was written while the file had a hidden path",
            "UPDATE moments SET path='.private/plan.md' WHERE moment_id='a-save'".to_owned(),
        ),
    ] {
        let mut a = d.copy();
        assert_eq!(saves(&a.stores[A]).len(), 2);
        changed(&mut a.stores[A], &sql);
        if !saves(&a.stores[A]).is_empty() {
            offered.push(doubt);
        }
    }
    assert!(offered.is_empty(), "{offered:#?}");
}

/// C edits offline while A and B settle a question of their own.
#[test]
fn a_settled_save_does_not_come_back_in_a_later_question() {
    for who in [A, B] {
        let mut d = note(PACKING);
        d.writes(A, "order", SUITCASE, "a-save", 100);
        d.writes(B, "order", SMALL_BAG, "b-save", 200);
        d.writes(C, "order", CHOSEN, "c-save", 300);
        for _ in 0..2 {
            d.sends(A);
            d.sends(B);
            d.pulls(A, &NoLiveLeases);
            d.pulls(B, &NoLiveLeases);
        }
        assert_eq!(d.open(), [1, 1, 0], "the first question");
        resolve_named(&mut d.stores[who], KeepCurrent, "answer", "answer");
        d.sends(who);
        d.pulls(A, &NoLiveLeases);
        d.pulls(B, &NoLiveLeases);
        assert_eq!(d.open(), [0, 0, 0], "the first question is settled");
        d.syncs();
        assert!(d.open().contains(&1), "C's edit asks again");
        for asked in [A, B, C] {
            if d.open()[asked] == 1 {
                let offered = saves(&d.stores[asked]);
                let settled = |save: &(bool, i64, String)| save.1 == 100 || save.1 == 200;
                assert!(!offered.iter().any(settled), "{asked}: {offered:?}");
            }
        }
    }
}

#[test]
fn a_question_between_two_binaries_has_no_review() {
    let mut d = devices_with(Kind::Pdf, "", "plaintext", &Ydoc::wire());
    d.replaces(A, "order", b"%PDF-1.7 mine", "a-save", 100);
    d.replaces(B, "order", b"%PDF-1.7 theirs", "b-save", 200);
    d.syncs();
    assert_eq!(d.open()[A], 1);
    assert_eq!(review_of(&d.stores[A]), None);
}
