//! A file changes again while two computers ask which version to keep. The
//! question moves on to the file as it is, either computer can answer it, and
//! both end with the version that was kept.

use super::record_file_edit::resolve_reviewed;
use super::two_renames::{
    A, B, C, Devices, FILE, Kind, ORIGINS, PDF, before_history, devices, files,
};
use super::ydoc_base::copy_seed_blobs;
use super::*;
use dohc_engine_domain::ResolveConflictKind::{ApplyIncoming, ApplyMerged, KeepCurrent};
use dohc_engine_domain::{ConflictFileState, DomainError, ResolveConflictKind};
use dohc_engine_storage::{hex_sha256, text};

/// A path and its content, or no file.
type Side = Option<(String, String)>;

/// One open question as a person sees it.
struct Shown {
    conflict_id: String,
    review: Option<String>,
    sides: [Side; 2],
}

fn shown(d: &mut Devices, who: usize) -> Vec<Shown> {
    let open = VersionedTextStore::new(&mut d.stores[who])
        .list_text_conflicts_page("ws", Some("open"), None)
        .expect("questions");
    open.into_iter()
        .map(|mut conflict| {
            let review = d.stores[who]
                .read_with(|conn| crate::review_conflict_in(conn, &mut conflict))
                .expect("review");
            Shown {
                conflict_id: conflict.conflict_id.clone(),
                review,
                sides: [&conflict.current, &conflict.incoming].map(side),
            }
        })
        .collect()
}

fn side(state: &ConflictFileState) -> Side {
    let text = state.snapshot.as_ref().map(|held| held.blob_sha256.clone());
    Some((
        state.path.clone(),
        text.or_else(|| state.binary_sha256.clone())?,
    ))
}

fn answers(
    d: &mut Devices,
    who: usize,
    asked: &Shown,
    answer: ResolveConflictKind,
    name: &str,
) -> Result<(), DomainError> {
    let (store, id) = (&mut d.stores[who], asked.review.as_deref());
    resolve_reviewed(store, &asked.conflict_id, answer, id, name, name)
}

/// The version that `who` is told both sides of its question came from.
#[track_caller]
fn base(d: &mut Devices, who: usize) -> Side {
    let open = VersionedTextStore::new(&mut d.stores[who])
        .list_text_conflicts_page("ws", Some("open"), None)
        .expect("questions");
    let [question] = <[_; 1]>::try_from(open).expect("one question");
    side(&question.base)
}

/// The file both computers are asked about, as `who` has it.
fn file(d: &Devices, who: usize) -> Side {
    files(&d.stores[who])
        .into_iter()
        .find(|file| file.1 == FILE)
        .map(|(path, _, content, ..)| (path, content))
}

/// A and B send, then pull. The second round delivers what an answer let go.
fn sync(d: &mut Devices) {
    for _ in 0..2 {
        for who in [A, B] {
            d.sends(who);
        }
        for who in [A, B] {
            d.pulls(who, &NoLiveLeases);
        }
    }
}

/// Whoever is still asked keeps the same version, at most `more` times.
#[track_caller]
fn settles_on(d: &mut Devices, kept: &Side, more: usize, case: &str) {
    for round in 0..=more {
        sync(d);
        let mut asked: Vec<_> = [B, A]
            .into_iter()
            .flat_map(|who| shown(d, who).into_iter().map(move |ask| (who, ask)))
            .collect();
        asked.sort_by_key(|(_, ask)| !ask.sides.contains(kept));
        let Some((who, ask)) = asked.into_iter().next() else {
            break;
        };
        assert!(round < more, "{case}: {} is still asked", ORIGINS[who]);
        let answer = if ask.sides[0] == *kept {
            KeepCurrent
        } else {
            ApplyIncoming
        };
        answers(d, who, &ask, answer, &format!("more-{round}")).expect(case);
    }
    assert_eq!(file(d, A), *kept, "{case}: A's file");
    same_files(d, case);
    let Some((path, _)) = kept else {
        return;
    };
    // The next edits travel as usual.
    let name = path.split('.').next().expect("a name");
    for (who, text) in [(A, "Print 50."), (B, "Print 60.")] {
        d.edits(who, name, text, &format!("next-{}", ORIGINS[who]), 3_000);
        sync(d);
        assert_eq!(d.open(), [0, 0, 0], "{case}: after {text}");
        same_files(d, case);
    }
}

/// Both computers have the same files, with the same content.
#[track_caller]
fn same_files(d: &Devices, case: &str) {
    let [a, b] = [A, B].map(|who| {
        let held = files(&d.stores[who]).into_iter();
        held.map(|(path, object, content, names, _)| (path, object, content, names))
            .collect::<Vec<_>>()
    });
    assert_eq!(a, b, "{case}: every file");
}

/// Whether some version of the file in `who`'s history holds `written`.
fn remembers(d: &Devices, who: usize, kind: Kind, written: &str) -> bool {
    let pdf = hex_sha256(&[PDF, written.as_bytes()].concat());
    d.stores[who]
        .read_with(|conn| {
            let versions: Vec<(Option<String>, Option<String>)> = conn
                .prepare("SELECT after_blob_sha256,after_binary_sha256 FROM moments")?
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect::<Result<_, _>>()?;
            for (blob, binary) in versions {
                if kind == Kind::Pdf && binary.as_ref() == Some(&pdf) {
                    return Ok(true);
                }
                if let Some(blob) = blob
                    && text::read(conn, &blob)?.contains(written)
                {
                    return Ok(true);
                }
            }
            Ok::<_, rusqlite::Error>(false)
        })
        .expect("history")
}

#[derive(Clone, Copy, Debug)]
enum Change {
    Edit,
    Delete,
    Rename,
    /// An app outside dohc saves the file as a new one.
    SavedAsNew,
}

/// Both computers are asked, about two edits or about two names. Returns the
/// name the file has on each, and what was written.
fn asked_apart(kind: Kind, renamed: bool) -> (Devices, [&'static str; 2], Vec<&'static str>) {
    let mut d = devices(kind);
    let (names, written) = if renamed {
        d.renames(A, "order", "left", 100);
        d.renames(B, "order", "right", 100);
        (["left", "right"], vec![])
    } else {
        d.edits(A, "order", "Print 30.", "a-edit", 100);
        d.edits(B, "order", "Print 36.", "b-edit", 100);
        (["order", "order"], vec!["Print 30.", "Print 36."])
    };
    sync(&mut d);
    assert_eq!(d.open(), [1, 1, 0], "{kind:?}: both are asked");
    (d, names, written)
}

/// `changer` changes the file again, then either computer gives either answer.
/// `heard` says whether that change arrives before the answer.
fn moves_on(kind: Kind, renamed: bool, change: Change, changer: usize, heard: bool) {
    let (mut asked, names, mut written) = asked_apart(kind, renamed);
    let name = names[changer];
    match change {
        Change::Edit => {
            asked.edits(changer, name, "Print 42.", "again", 2_000);
            written.push("Print 42.");
        }
        Change::Delete => asked.deletes(changer, name, "again", 2_000),
        Change::Rename => asked.renames(changer, name, "final", 2_000),
        Change::SavedAsNew => {
            asked.deletes(changer, name, "again", 2_000);
            asked.other_file(changer, "final", "Print 42.", 2_010);
        }
    }
    if heard {
        sync(&mut asked);
    }
    for (who, other) in [(A, B), (B, A)] {
        for (index, answer) in [KeepCurrent, ApplyIncoming].into_iter().enumerate() {
            let case = format!(
                "{kind:?}, {} makes the change {change:?}, {} answers {answer:?}",
                ORIGINS[changer], ORIGINS[who]
            );
            let mut d = asked.copy();
            let [question] = shown(&mut d, who).try_into().ok().expect("one question");
            assert_eq!(question.sides[0], file(&d, who), "{case}: the file here");
            // Edits to a note merge, so a later edit or deletion of the merged
            // note already reached both computers.
            if heard && kind == Kind::Note && matches!(change, Change::Edit | Change::Delete) {
                assert_eq!(file(&d, who), file(&d, other), "{case}: the same file");
            } else if heard {
                assert_eq!(question.sides[1], file(&d, other), "{case}: the other file");
            }
            let kept = question.sides[index].clone();
            answers(&mut d, who, &question, answer, "first").expect(&case);
            assert_eq!(file(&d, who), kept, "{case}: the answer is taken here");
            settles_on(&mut d, &kept, 2, &case);
            for text in &written {
                for who in [A, B] {
                    let remembers = remembers(&d, who, kind, text);
                    assert!(remembers, "{case}: {} has {text}", ORIGINS[who]);
                }
            }
        }
    }
}

/// The question no longer shows what an old answer was given to. Nothing
/// changes, and the question as it is now can be answered.
fn an_old_answer(kind: Kind) {
    let (mut d, ..) = asked_apart(kind, false);
    let [before] = shown(&mut d, B).try_into().ok().expect("one question");
    d.edits(B, "order", "Print 42.", "again", 2_000);
    let state = |d: &Devices| {
        let rows = d.stores[B].read_with(|conn| {
            conn.query_row(
                "SELECT (SELECT COUNT(*) FROM replication_log),(SELECT COUNT(*) FROM moments), \
                   (SELECT json_group_array(json_array(status,current_latest_moment_id, \
                     incoming_latest_moment_id,updated_at_ms)) FROM conflicts)",
                [],
                |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
        });
        (files(&d.stores[B]), rows.expect("the computer's rows"))
    };
    let held = state(&d);
    let unnamed = Shown {
        review: None,
        conflict_id: before.conflict_id.clone(),
        sides: [None, None],
    };
    for old in [&before, &unnamed] {
        let refused = answers(&mut d, B, old, ApplyIncoming, "late");
        assert!(
            matches!(refused, Err(DomainError::ConflictStaleTarget)),
            "{kind:?}: {refused:?}"
        );
        assert_eq!(state(&d), held, "{kind:?}: nothing changed");
    }
    let [now] = shown(&mut d, B).try_into().ok().expect("one question");
    assert_eq!(now.sides[0], file(&d, B), "{kind:?}");
    let kept = now.sides[1].clone();
    answers(&mut d, B, &now, ApplyIncoming, "answer").expect("the question as it is now");
    settles_on(&mut d, &kept, 2, "after the new answer");
}

/// Both answer before either hears the other. Agreeing settles it. Keeping two
/// versions asks a person again.
fn both_answer(kind: Kind) {
    for agree in [true, false] {
        let (mut d, ..) = asked_apart(kind, false);
        d.edits(A, "order", "Print 42.", "again", 2_000);
        sync(&mut d);
        let kept = file(&d, A);
        for who in [A, B] {
            let [ask] = shown(&mut d, who).try_into().ok().expect("one question");
            let has_it = ask.sides[0] == kept;
            let answer = if has_it == (agree || who == A) {
                KeepCurrent
            } else {
                ApplyIncoming
            };
            answers(
                &mut d,
                who,
                &ask,
                answer,
                &format!("{}-answer", ORIGINS[who]),
            )
            .unwrap();
        }
        let case = format!("{kind:?}, the same answer: {agree}");
        if !agree {
            let mut later = d.copy();
            sync(&mut later);
            assert_ne!(later.open(), [0, 0, 0], "{case}: somebody is asked");
        }
        settles_on(&mut d, &kept, if agree { 0 } else { 2 }, &case);
    }
}

/// B combines the two before it hears that A changed the file again. A sees
/// B's copy next to its own, so A's answer is the last one needed.
fn answered_without_the_last_change(kind: Kind) {
    let (mut asked, ..) = asked_apart(kind, false);
    asked.edits(A, "order", "Print 42.", "again", 2_000);
    let combine = |text: &str| ApplyMerged { text: text.into() };
    let [ask] = shown(&mut asked, B).try_into().ok().expect("one question");
    answers(&mut asked, B, &ask, combine("Print B.\n"), "early").expect("B's answer");
    asked.sends(B);
    asked.pulls(A, &NoLiveLeases);
    let [ask] = shown(&mut asked, A).try_into().ok().expect("one question");
    assert_eq!(ask.sides, [file(&asked, A), file(&asked, B)], "{kind:?}");
    for answer in [KeepCurrent, ApplyIncoming, combine("Print A.\n")] {
        let mut d = asked.copy();
        let case = format!("{kind:?}, A answers {answer:?}");
        answers(&mut d, A, &ask, answer, "late").expect(&case);
        let kept = file(&d, A);
        settles_on(&mut d, &kept, 0, &case);
    }
}

#[test]
fn a_text_file_answered_without_the_last_change() {
    answered_without_the_last_change(Kind::Text);
}

#[test]
fn a_note_answered_without_the_last_change() {
    answered_without_the_last_change(Kind::Note);
}

/// B saves what A has, so there is nothing left to choose on A. An answer A
/// was about to give can't bring B's earlier version back.
fn saved_the_same(kind: Kind) {
    let (mut d, ..) = asked_apart(kind, false);
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    let kept = file(&d, A);
    d.edits(B, "order", "Print 30.", "again", 2_000);
    sync(&mut d);
    assert_eq!(d.open()[A], 0, "{kind:?}: A is no longer asked");
    answers(&mut d, A, &ask, ApplyIncoming, "late").expect_err("the question is closed");
    assert_eq!(file(&d, A), kept, "{kind:?}");
    settles_on(&mut d, &kept, 0, "after the same save");
}

#[test]
fn a_text_file_saved_the_same() {
    saved_the_same(Kind::Text);
}

#[test]
fn a_pdf_saved_the_same() {
    saved_the_same(Kind::Pdf);
}

/// Both computers delete the file they were asked about.
fn deleted_on_both(kind: Kind) {
    let (mut d, ..) = asked_apart(kind, false);
    d.deletes(A, "order", "a-gone", 2_000);
    d.deletes(B, "order", "b-gone", 2_000);
    sync(&mut d);
    assert_eq!(d.open(), [0, 0, 0], "{kind:?}");
    settles_on(&mut d, &None, 0, "after both deletions");
    if kind == Kind::Note {
        // One deletion of a merged note already reaches both.
        return;
    }
    // A keeps its file when it hears of B's deletion, then deletes it as well.
    let (mut d, ..) = asked_apart(kind, false);
    d.deletes(B, "order", "b-gone", 2_000);
    sync(&mut d);
    assert_eq!(d.open()[A], 1, "{kind:?}: A is asked about the deletion");
    // One that is over the size limit stays here, but its question still closes.
    let mut large = d.copy();
    large.stores[A]
        .enable_large_files(2_500)
        .expect("large files");
    large.stores[A]
        .write_with(&NoFaults, |tx| {
            tx.execute("INSERT INTO large_files VALUES('ws',?1)", [FILE])
                .map_err(SyncError::persist)
        })
        .expect("a large file");
    for d in [&mut large, &mut d] {
        d.deletes(A, "order", "a-gone", 3_000);
        assert_eq!(d.open()[A], 0, "{kind:?}: A deleted it too");
        let kept: String = d.stores[A]
            .read_with(|conn| {
                conn.query_row("SELECT resolution FROM conflicts", [], |row| row.get(0))
            })
            .expect("one question");
        assert_eq!(kept, "applied-incoming", "{kind:?}");
    }
    settles_on(&mut d, &None, 0, "after one deletion, then the other");
}

/// A answers before it hears that B changed the file again. The third computer
/// has heard, so it is still asked about B's newest version.
fn a_third_computer_heard_more(kind: Kind) {
    let mut d = devices(kind);
    d.edits(A, "order", "Print 30.", "a-edit", 100);
    d.edits(B, "order", "Print 36.", "b-edit", 100);
    for who in [A, B] {
        d.sends(who);
    }
    for who in [A, C] {
        d.pulls(who, &NoLiveLeases);
    }
    assert_eq!(d.open(), [1, 0, 1], "{kind:?}");
    let first = file(&d, B);
    d.edits(B, "order", "Print 42.", "again", 2_000);
    let newest = file(&d, B);
    d.sends(B);
    d.pulls(C, &NoLiveLeases);
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    answers(&mut d, A, &ask, KeepCurrent, "answer").expect("A's answer");
    d.sends(A);
    if kind != Kind::Note {
        // B is asked for the first time, about what it did since that version.
        let mut d = d.copy();
        d.pulls(B, &NoLiveLeases);
        assert_eq!(base(&mut d, B), first, "{kind:?}");
    }
    d.pulls(C, &NoLiveLeases);
    // Edits to a note merge, so C holds a text of its own and is also asked
    // about the version A kept.
    let asked = shown(&mut d, C);
    let ask = asked
        .into_iter()
        .find(|ask| ask.sides[1] == newest)
        .expect("still asked about B's newest version");
    if kind != Kind::Note {
        assert_eq!(ask.sides[0], file(&d, A), "{kind:?}");
        // What B did since is told from the version A was asked about.
        assert_eq!(base(&mut d, C), first, "{kind:?}");
    }
    answers(&mut d, C, &ask, ApplyIncoming, "third").expect("the third computer's answer");
    for round in 0..3 {
        d.syncs();
        let mut asked = [A, B, C]
            .into_iter()
            .flat_map(|who| shown(&mut d, who).into_iter().map(move |ask| (who, ask)))
            .collect::<Vec<_>>();
        asked.sort_by_key(|(_, ask)| !ask.sides.contains(&newest));
        let Some((who, ask)) = asked.into_iter().next() else {
            break;
        };
        let answer = if ask.sides[0] == newest {
            KeepCurrent
        } else {
            ApplyIncoming
        };
        answers(&mut d, who, &ask, answer, &format!("more-{round}")).expect("the same answer");
    }
    assert_eq!(d.open(), [0, 0, 0], "{kind:?}");
    for who in [A, B, C] {
        assert_eq!(file(&d, who), newest, "{kind:?}: {}", ORIGINS[who]);
    }
}

#[test]
fn a_text_file_a_third_computer_heard_more_about() {
    a_third_computer_heard_more(Kind::Text);
}

#[test]
fn a_note_a_third_computer_heard_more_about() {
    a_third_computer_heard_more(Kind::Note);
}

#[test]
fn a_pdf_a_third_computer_heard_more_about() {
    a_third_computer_heard_more(Kind::Pdf);
}

/// All three changed the file. C's question about A's version already says where
/// the two parted, and A's answer to B leaves that as it is.
#[test]
fn an_answer_keeps_where_a_third_computer_parted() {
    let mut d = devices(Kind::Text);
    let first = file(&d, C);
    for (who, text) in [(A, "Print 30."), (B, "Print 36."), (C, "Print 48.")] {
        d.edits(who, "order", text, ORIGINS[who], 100);
    }
    d.sends(A);
    d.pulls(C, &NoLiveLeases);
    assert_eq!(base(&mut d, C), first);
    d.sends(B);
    d.pulls(A, &NoLiveLeases);
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    answers(&mut d, A, &ask, KeepCurrent, "answer").expect("A's answer");
    let from = d.relay.len();
    d.sends(A);
    let mut sent = d.relay[from..].iter();
    let answer = sent.find(|op| op.op_kind == "conflict.resolve");
    let answer = answer.expect("A's answer").clone();
    applies(&mut d, C, &answer);
    assert_eq!(base(&mut d, C), first);
}

/// `who` applies one operation outside a pull, ahead of or after what its
/// machine sent next to it.
fn applies(d: &mut Devices, who: usize, op: &ReplicationEnvelope) {
    d.downloads(who, std::slice::from_ref(op));
    let (store, mut cache) = (&mut d.stores[who], WriterDocCache::new());
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE replication_peers SET acked_seq=?2 WHERE origin_id=?1",
                rusqlite::params![op.origin_id, op.origin_seq - 1],
            )
            .map_err(SyncError::persist)
        })
        .expect("where the machine's log is");
    crate::apply_replication_envelope(store, &mut cache, op, &NoFaults, &NoLiveLeases)
        .unwrap_or_else(|error| panic!("{}: {error:?}", op.op_kind));
}

/// B answers and changes the file again. A kept the answer for later and
/// applies it after the newer change, which it does not settle.
#[test]
fn an_answer_that_applies_after_a_newer_save() {
    let (mut d, ..) = asked_apart(Kind::Text, false);
    let [ask] = shown(&mut d, B).try_into().ok().expect("one question");
    let combined = ApplyMerged {
        text: "Print B.\n".into(),
    };
    answers(&mut d, B, &ask, combined, "answer").expect("B's answer");
    let before = d.relay.len();
    d.sends(B);
    let answered = d.relay.split_off(before);
    d.edits(B, "order", "Print 42.", "again", 3_000);
    d.pulls(A, &NoLiveLeases);
    d.sends(B);
    // B's log starts again, since the answer left it.
    let saved = d.relay.split_off(before);
    let saved = saved.into_iter().filter(|op| !answered.contains(op));
    for op in saved.chain(answered.clone()) {
        applies(&mut d, A, &op);
    }
    let [ask] = shown(&mut d, A).try_into().ok().expect("still asked");
    assert_eq!(ask.sides, [file(&d, A), file(&d, B)]);
}

/// A changed the file again before it heard that B combined the two. What A
/// did since is told from the version B had, also where A took a change back.
#[test]
fn an_answer_is_compared_from_the_version_it_was_given_to() {
    let (mut d, ..) = asked_apart(Kind::Text, false);
    let had = file(&d, A).expect("A's file").1;
    let base = |d: &mut Devices| {
        let mut open = VersionedTextStore::new(&mut d.stores[A])
            .list_text_conflicts_page("ws", Some("open"), None)
            .expect("questions");
        let base = open.pop().expect("one question").base;
        base.snapshot.expect("the version before both changes")
    };
    let first = base(&mut d);
    assert_ne!(first.blob_sha256, had);
    d.edits(A, "order", &first.text, "back", 2_000);
    let [ask] = shown(&mut d, B).try_into().ok().expect("one question");
    let combined = ApplyMerged {
        text: "Print both.\n".into(),
    };
    answers(&mut d, B, &ask, combined, "answer").expect("B's answer");
    d.sends(B);
    d.pulls(A, &NoLiveLeases);
    let since = base(&mut d);
    assert_eq!(since.blob_sha256, had);
    assert_eq!(since.metadata_origin, "local-file");
}

/// B combined a note and typed on, before A answers.
fn typed_on(text: &str) -> (Devices, Side, String) {
    let (mut d, ..) = asked_apart(Kind::Note, false);
    d.edits(A, "order", "Print 42.", "again", 2_000);
    let [ask] = shown(&mut d, B).try_into().ok().expect("one question");
    let combined = ApplyMerged {
        text: "Print B.\n".into(),
    };
    answers(&mut d, B, &ask, combined, "answer").expect("B's answer");
    let answered = file(&d, B);
    d.sends(B);
    d.pulls(A, &NoLiveLeases);
    d.b_types("order", text);
    for who in [A, B] {
        d.pulls(who, &NoLiveLeases);
    }
    (d, answered, format!("{text}Print B.\n"))
}

#[test]
fn an_answer_names_what_was_typed_since() {
    let (mut d, answered, typed) = typed_on("More. ");
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    let kept = answered.map(|(path, _)| (path, hex_sha256(typed.as_bytes())));
    assert_eq!(ask.sides[1], kept);
    answers(&mut d, A, &ask, ApplyIncoming, "taken").expect("A's answer");
    assert_eq!(file(&d, A), kept);
    let resolved = VersionedTextStore::new(&mut d.stores[A])
        .list_text_conflicts_page("ws", Some("resolved"), None)
        .expect("answered questions");
    assert!(resolved.iter().any(|row| side(&row.incoming) == kept));
    settles_on(&mut d, &kept, 1, "after the typing was kept");
}

/// The question can't show what B typed on. It shows B's answer, and keeping
/// that keeps no text that nobody saw.
fn typed_on_past_what_a_question_shows(unreadable: bool) {
    let typing = if unreadable {
        "More. ".into()
    } else {
        "More. ".repeat(200_000)
    };
    let (mut d, answered, _) = typed_on(&typing);
    if unreadable {
        let not_a_note = d.stores[A].put_binary_blob(b"not a note").expect("bytes");
        d.stores[A]
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE ydoc_inactive_lineages SET full_state_blob_sha256=?1 \
                     WHERE disposition='conflicting-successor'",
                    [not_a_note],
                )
                .map_err(SyncError::persist)
            })
            .expect("a note that can't be read");
    }
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    assert_eq!(ask.sides[1], answered);
    // The third computer's answer still arrives.
    d.pulls(C, &NoLiveLeases);
    if let Some(ask) = shown(&mut d, C).pop() {
        answers(&mut d, C, &ask, KeepCurrent, "third").expect("the third computer's answer");
        d.sends(C);
        d.copy().pulls(A, &NoLiveLeases);
    }
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    answers(&mut d, A, &ask, ApplyIncoming, "taken").expect("A's answer");
    assert_eq!(file(&d, A), answered);
}

#[test]
fn a_note_typed_on_past_what_a_question_shows() {
    typed_on_past_what_a_question_shows(false);
}

#[test]
fn a_note_typed_on_that_cannot_be_read() {
    typed_on_past_what_a_question_shows(true);
}

/// The answer to a question about a note reaches a computer that has not
/// received the note's history yet.
#[test]
fn an_answer_that_arrives_before_the_history_of_its_note() {
    let mut d = before_history(Kind::Note);
    d.starts_history("order");
    d.edits(C, "order", "Print 48.", "c-edit", 100);
    for who in [A, B] {
        d.pulls(who, &NoLiveLeases);
    }
    d.edits(A, "order", "Print 30.", "a-edit", 100);
    d.edits(B, "order", "Print 36.", "b-edit", 100);
    sync(&mut d);
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    answers(&mut d, A, &ask, KeepCurrent, "answer").expect("A's answer");
    d.sends(A);
    let [from, to] = d.stores.get_disjoint_mut([A, C]).expect("two devices");
    copy_seed_blobs(from, to);
    let answer = d
        .relay
        .iter()
        .find(|op| op.op_kind == "conflict.resolve")
        .expect("A's answer")
        .clone();
    let parent = answer.payload["lineageTransition"]["predecessorClaimId"]
        .as_str()
        .expect("the note it continues");
    d.stores[C]
        .write_with(&NoFaults, |tx| {
            tx.execute("DELETE FROM binary_blobs WHERE sha256=?1", [parent])
                .map_err(SyncError::persist)
        })
        .expect("a history that has not arrived");
    applies(&mut d, C, &answer);
    let [ask] = shown(&mut d, C).try_into().ok().expect("one question");
    assert_eq!(ask.sides, [file(&d, C), file(&d, A)]);
}

/// The live history of the note `who` has.
fn history_of(d: &Devices, who: usize) -> Option<String> {
    let key = dohc_engine_collab::DocKey::new("ws", "main", FILE).expect("the note");
    d.stores[who]
        .read_with(|conn| dohc_engine_collab::read_marker_in(conn, &key))
        .expect("the note")
        .and_then(|marker| marker.lineage_claim_id)
}

/// Both combined the two into the same text. B's history can't be taken up on
/// A, which keeps its own.
fn the_same_text_from_another_history(typing_came_first: bool) {
    // Which history would win otherwise differs from text to text.
    for copies in 40..46 {
        let (mut d, ..) = asked_apart(Kind::Note, false);
        d.edits(B, "order", "Print 42.", "again", 2_000);
        for who in [A, B] {
            let [ask] = shown(&mut d, who).try_into().ok().expect("one question");
            let combined = ApplyMerged {
                text: format!("Print {copies}."),
            };
            answers(&mut d, who, &ask, combined, ORIGINS[who]).expect("the same answer");
        }
        let (held, had) = (file(&d, A), history_of(&d, A));
        assert_ne!(had, history_of(&d, B));
        d.sends(B);
        d.b_types("order", "More. ");
        let [from, to] = d.stores.get_disjoint_mut([B, A]).expect("two devices");
        copy_seed_blobs(from, to);
        let typing = d.relay.last().expect("what B typed").clone();
        let mut answer = d
            .relay
            .iter()
            .find(|op| op.op_kind == "conflict.resolve")
            .expect("B's answer")
            .clone();
        if typing_came_first {
            applies(&mut d, A, &typing);
        } else {
            answer.payload["lineageTransition"]["predecessorClaimId"] = json!("f".repeat(64));
        }
        applies(&mut d, A, &answer);
        assert_eq!(file(&d, A), held);
        assert_eq!(history_of(&d, A), had);
    }
}

#[test]
fn the_same_text_from_a_history_that_was_typed_in_first() {
    the_same_text_from_another_history(true);
}

#[test]
fn the_same_text_from_a_history_whose_start_is_missing() {
    the_same_text_from_another_history(false);
}

/// A third computer sends a history of its own for the same note.
fn another_history(d: &mut Devices) {
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.plaintext_insert(0, "Print 90.");
    let sha = d.stores[A]
        .put_binary_blob(&doc.encode_full_state())
        .expect("the other history");
    d.relay.push(envelope(
        "device-e",
        0,
        "ydoc.update",
        json!({
            "versionId":"main", "objectId":FILE, "path":Kind::Note.path("order"),
            "contentKind":"plaintext", "updateBlobSha256":sha, "lineageClaimId":sha,
            "isBaseState":true,
        }),
    ));
}

/// B takes A's answer, also where B has the file but no live note. A history of
/// the same note then arrives from another computer. B keeps the one it has,
/// and later edits still arrive.
#[test]
fn a_history_that_arrives_after_the_answer() {
    for without_a_live_note in [false, true] {
        let case = format!("without a live note: {without_a_live_note}");
        let (mut d, ..) = asked_apart(Kind::Note, false);
        if without_a_live_note {
            d.stores[B]
                .write_with(&NoFaults, |tx| {
                    tx.execute_batch(
                        "DELETE FROM ydoc_updates; DELETE FROM ydoc_snapshots; \
                         DELETE FROM ydoc_docs;",
                    )
                    .map_err(SyncError::persist)
                })
                .expect("a file without a live note");
        }
        let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
        answers(&mut d, A, &ask, KeepCurrent, "answer").expect("A's answer");
        d.sends(A);
        d.pulls(B, &NoLiveLeases);
        let had = history_of(&d, B);
        assert_eq!(had, history_of(&d, A), "{case}");
        another_history(&mut d);
        sync(&mut d);
        assert_eq!(history_of(&d, B), had, "{case}");
        d.edits(A, "order", "Print 50.", "next", 3_000);
        sync(&mut d);
        assert_eq!(file(&d, B), file(&d, A), "{case}");
    }
}

/// B deletes a note that A edits, and an answer brings it back. A history of the
/// same note then arrives from another computer. Both keep the note they have,
/// and later edits still arrive.
#[test]
fn a_history_that_arrives_after_a_deleted_note_is_back() {
    for (began_with_an_answer, who) in [(false, A), (false, B), (true, A), (true, B)] {
        let case = format!(
            "began with an answer: {began_with_an_answer}, {} answers",
            ORIGINS[who]
        );
        let mut d = if began_with_an_answer {
            let (mut d, ..) = asked_apart(Kind::Note, false);
            let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
            answers(&mut d, A, &ask, KeepCurrent, "earlier").expect("the earlier answer");
            sync(&mut d);
            d
        } else {
            devices(Kind::Note)
        };
        d.edits(A, "order", "Print 42.", "edit", 2_000);
        d.deletes(B, "order", "gone", 2_000);
        sync(&mut d);
        let [ask] = shown(&mut d, who).try_into().ok().expect("one question");
        let kept = file(&d, A);
        let answer = if who == A { KeepCurrent } else { ApplyIncoming };
        answers(&mut d, who, &ask, answer, "back").expect(&case);
        sync(&mut d);
        assert_eq!(
            [A, B].map(|who| file(&d, who)),
            [&kept, &kept].map(Clone::clone),
            "{case}"
        );
        let had = [A, B].map(|who| history_of(&d, who));
        another_history(&mut d);
        sync(&mut d);
        assert_eq!([A, B].map(|who| history_of(&d, who)), had, "{case}");
        d.edits(A, "order", "Print 50.", "next", 3_000);
        sync(&mut d);
        assert_eq!(file(&d, B), file(&d, A), "{case}");
    }
}

/// `who` opens the note, which begins its first history there.
fn opens(d: &mut Devices, who: usize) {
    let key = dohc_engine_collab::DocKey::new("ws", "main", FILE).expect("the note");
    let store = &mut d.stores[who];
    let (path, sha, held) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT s.path,s.blob_sha256,b.text FROM snapshots s \
                 JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.object_id=?1",
                [FILE],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, String>(1)?,
                        row.get::<_, String>(2)?,
                    ))
                },
            )
        })
        .expect("the file");
    let seed = dohc_engine_collab::Ydoc::wire().plaintext_insert(0, &held);
    dohc_engine_collab::record_local_update(
        store,
        &mut WriterDocCache::new(),
        &key,
        &seed,
        dohc_engine_collab::LocalAppend {
            marker: Some(dohc_engine_collab::MarkerCreation {
                path: Some(&path),
                content_kind: dohc_engine_collab::ContentKind::Plaintext,
                regime: dohc_engine_collab::Regime::LocalOnly,
            }),
            is_seed: true,
            seed_source_sha256: Some(&sha),
            require_empty_lineage: true,
            ..Default::default()
        },
        &NoFaults,
        2_200,
        |_, _, _| Ok(()),
    )
    .expect("open the note");
    let began = store
        .write_with(&NoFaults, |tx| {
            crate::originate_live_ydoc_base_in_tx(tx, &key, 2_200)
        })
        .expect("its first history");
    assert!(
        matches!(
            began,
            dohc_engine_storage::TxnOutcome::Committed(BaseOrigination::Originated { .. })
        ),
        "{began:?}"
    );
}

/// The place in the relay's order of the history `who` has.
fn place_of(d: &Devices, who: usize) -> Option<i64> {
    d.stores[who]
        .read_with(|conn| {
            conn.query_row(
                "SELECT base_relay_seq FROM ydoc_docs WHERE object_id=?1",
                [FILE],
                |row| row.get(0),
            )
        })
        .expect("the note")
}

/// A answers about a note whose first history it has not sent yet. Another
/// history of the note then reaches the relay after A's. Nobody waits for it.
#[test]
fn a_history_that_arrives_after_an_answer_given_before_sending() {
    let mut d = before_history(Kind::Note);
    d.edits(A, "order", "Print 30.", "a-edit", 100);
    d.edits(B, "order", "Print 36.", "b-edit", 100);
    sync(&mut d);
    opens(&mut d, A);
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    answers(&mut d, A, &ask, KeepCurrent, "answer").expect("A's answer");
    assert_eq!(place_of(&d, A), None);
    d.sends(A);
    let had = history_of(&d, A);
    another_history(&mut d);
    sync(&mut d);
    assert_eq!([A, B].map(|who| history_of(&d, who)), [had.clone(), had]);
    assert_eq!(place_of(&d, A), place_of(&d, B));
    d.edits(B, "order", "Print 50.", "next", 3_000);
    sync(&mut d);
    assert_eq!(file(&d, A), file(&d, B));
}

/// Another computer opened the same version as `who`, so it sends the same
/// first history.
fn same_first_history(d: &mut Devices, who: usize) {
    let (payload, sha): (String, String) = d.stores[who]
        .read_with(|conn| {
            conn.query_row(
                "SELECT payload_json,json_extract(payload_json,'$.updateBlobSha256') \
                 FROM replication_log WHERE op_kind='ydoc.update' AND origin_id=?1 \
                   AND json_extract(payload_json,'$.isBaseState')=1",
                [ORIGINS[who]],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .expect("the first history");
    let bytes = d.stores[who]
        .get_binary_blob(&sha)
        .expect("its bytes")
        .expect("its bytes");
    d.stores[A].put_binary_blob(&bytes).expect("its bytes");
    let payload = serde_json::from_str(&payload).expect("its payload");
    d.relay
        .push(envelope("device-e", 0, "ydoc.update", payload));
}

/// A answers over a first history that another computer also sent. It adds only
/// its place in the relay's order. It never takes the answer's place, also when
/// it arrived while the note was open.
#[test]
fn the_same_first_history_from_another_computer_after_an_answer() {
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Heard {
        Closed,
        Open,
        OpenThenClosed,
    }
    for sent_first in [false, true] {
        for heard in [Heard::Closed, Heard::Open, Heard::OpenThenClosed] {
            let case = format!("the answer is sent first: {sent_first}, {heard:?}");
            let mut d = before_history(Kind::Note);
            d.edits(A, "order", "Print 30.", "a-edit", 100);
            d.edits(B, "order", "Print 36.", "b-edit", 100);
            sync(&mut d);
            opens(&mut d, A);
            same_first_history(&mut d, A);
            let first = i64::try_from(d.relay.len()).ok();
            let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
            answers(&mut d, A, &ask, KeepCurrent, "answer").expect("A's answer");
            let had = history_of(&d, A);
            if sent_first {
                d.sends(A);
            }
            if heard != Heard::Closed {
                d.pulls(A, &crate::AlwaysLive);
            }
            if heard == Heard::OpenThenClosed {
                let key = dohc_engine_collab::DocKey::new("ws", "main", FILE).expect("the note");
                let mut cache = WriterDocCache::new();
                crate::drain_deferred_ydoc_for_key(&mut d.stores[A], &mut cache, &key, &NoFaults)
                    .expect("what waited while the note was open");
                assert_eq!(history_of(&d, A), had, "{case}");
                assert_eq!(place_of(&d, A), first, "{case}");
            }
            d.pulls(A, &NoLiveLeases);
            assert_eq!(history_of(&d, A), had, "{case}");
            sync(&mut d);
            assert_eq!(
                [A, B].map(|who| history_of(&d, who)),
                [had.clone(), had],
                "{case}"
            );
            assert_eq!(
                [A, B].map(|who| place_of(&d, who)),
                [first, first],
                "{case}"
            );
            d.edits(B, "order", "Print 50.", "next", 3_000);
            sync(&mut d);
            assert_eq!(file(&d, A), file(&d, B), "{case}");
            assert_eq!(d.open(), [0; 3], "{case}");
        }
    }
}

/// The relay does not have the first history A answered over. As for any note it
/// does not have, the history it does have wins. A is asked about its answer,
/// and nothing in its home waits.
#[test]
fn an_answer_over_a_history_the_relay_does_not_have() {
    let mut d = before_history(Kind::Note);
    d.edits(A, "order", "Print 30.", "a-edit", 100);
    d.edits(B, "order", "Print 36.", "b-edit", 100);
    sync(&mut d);
    opens(&mut d, A);
    d.sends(A);
    d.relay.retain(|op| op.op_kind != "ydoc.update");
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    answers(&mut d, A, &ask, KeepCurrent, "answer").expect("A's answer");
    let had = file(&d, A).expect("A's file");
    another_history(&mut d);
    let theirs = d.relay.last().expect("the other history").payload["lineageClaimId"].clone();
    d.other_file(B, "list", "Milk.", 2_500);
    d.sends(B);
    d.pulls(A, &NoLiveLeases);
    assert_eq!(history_of(&d, A).as_deref(), theirs.as_str());
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    assert!(ask.sides.contains(&Some(had)), "{:?}", ask.sides);
    let arrived = files(&d.stores[A])
        .into_iter()
        .any(|(_, _, content, ..)| content == hex_sha256(b"Milk."));
    assert!(arrived, "another file waits for the note");
}

/// `who`'s newest entry is its first history of the note. The relay never gets
/// it, and does not know the machine that `who` has it from.
fn unknown_to_the_relay(d: &mut Devices, who: usize) {
    d.stores[who]
        .write_with(&NoFaults, |tx| {
            for sql in [
                "UPDATE replication_log SET origin_id='device-old',origin_seq=0,imported=1 \
                 WHERE origin_id=?1 AND op_kind='ydoc.update'",
                "UPDATE ydoc_docs SET base_origin_id='device-old',base_origin_seq=0 \
                 WHERE base_origin_id=?1",
                "UPDATE ydoc_base_relay_candidates SET origin_id='device-old',origin_seq=0 \
                 WHERE origin_id=?1",
            ] {
                tx.execute(sql, [ORIGINS[who]])
                    .map_err(SyncError::persist)?;
            }
            Ok::<_, SyncError>(())
        })
        .expect("a history from a machine the relay does not know");
}

/// The relay does not have the first history A answered over, and the one it has
/// reads as the answer. B can't take the answer up without that first history,
/// so both keep the one the relay has.
#[test]
fn an_answer_with_the_text_of_the_only_history_the_relay_has() {
    let mut d = before_history(Kind::Note);
    d.edits(A, "order", "Print 30.", "a-edit", 100);
    d.edits(B, "order", "Print 36.", "b-edit", 100);
    sync(&mut d);
    opens(&mut d, A);
    opens(&mut d, B);
    unknown_to_the_relay(&mut d, A);
    d.sends(B);
    let theirs = history_of(&d, B);
    let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
    answers(&mut d, A, &ask, ApplyIncoming, "answer").expect("A's answer");
    sync(&mut d);
    assert_eq!(
        [A, B].map(|who| history_of(&d, who)),
        [theirs.clone(), theirs]
    );
    let kept = file(&d, A);
    d.b_types("order", "More. ");
    sync(&mut d);
    assert_ne!(file(&d, A), kept);
    assert_eq!(file(&d, A), file(&d, B));
    assert_eq!(d.open(), [0; 3]);
}

/// `who` types on the open note, which does not save it to the file.
fn types_unsaved(d: &mut Devices, who: usize, text: &str) {
    let key = dohc_engine_collab::DocKey::new("ws", "main", FILE).expect("the note");
    let store = &mut d.stores[who];
    let typing = store
        .read_with(|conn| dohc_engine_collab::load_doc_in(conn, &key))
        .expect("the note")
        .plaintext_insert(0, text);
    dohc_engine_collab::record_local_update(
        store,
        &mut WriterDocCache::new(),
        &key,
        &typing,
        dohc_engine_collab::LocalAppend::default(),
        &NoFaults,
        2_400,
        |_, _, _| Ok(()),
    )
    .expect("type");
}

/// The text of every file `who` has.
fn texts(d: &Devices, who: usize) -> Vec<String> {
    let store = &d.stores[who];
    let text = |sha: &String| {
        store.read_with(|conn| {
            conn.query_row("SELECT text FROM blobs WHERE sha256=?1", [sha], |row| {
                row.get(0)
            })
        })
    };
    files(store)
        .iter()
        .map(|file| text(&file.2).expect("its text"))
        .collect()
}

/// B can take up the answer after all, because a third computer sent the same
/// first history before the answer reached B. A has already gone on with the one
/// the relay had. What B types on the answer's history is kept on A, and so is
/// what A typed on it and had not saved.
#[test]
fn typing_on_an_answer_that_only_the_other_computer_kept() {
    for typed_here in [false, true] {
        let case = format!("A typed on its answer: {typed_here}");
        let mut d = before_history(Kind::Note);
        d.edits(A, "order", "Print 30.", "a-edit", 100);
        d.edits(B, "order", "Print 36.", "b-edit", 100);
        sync(&mut d);
        opens(&mut d, A);
        opens(&mut d, B);
        same_first_history(&mut d, A);
        let copy = d.relay.pop().expect("a copy of A's first history");
        unknown_to_the_relay(&mut d, A);
        d.sends(B);
        let theirs = history_of(&d, B);
        let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
        answers(&mut d, A, &ask, ApplyIncoming, "answer").expect("A's answer");
        let answered = history_of(&d, A);
        if typed_here {
            types_unsaved(&mut d, A, "Also. ");
        }
        d.pulls(A, &NoLiveLeases);
        d.relay.push(copy);
        d.pulls(B, &NoLiveLeases);
        sync(&mut d);
        assert_eq!(
            [A, B].map(|who| history_of(&d, who)),
            [theirs, answered],
            "{case}"
        );
        let kept = |d: &Devices, who: usize, typed: &[&str]| {
            texts(d, who)
                .iter()
                .any(|text| typed.iter().all(|typed| text.contains(typed)))
        };
        let mut typed = vec!["Print 36."];
        if typed_here {
            typed.push("Also. ");
            assert!(kept(&d, A, &typed), "{case}: {:?}", texts(&d, A));
        }
        d.b_types("order", "More. ");
        sync(&mut d);
        typed.push("More. ");
        for who in [A, B] {
            let held = texts(&d, who);
            assert!(kept(&d, who, &typed), "{case}: {} {held:?}", ORIGINS[who]);
        }
    }
}

/// A third computer sent the first history A answered over before B sent the one
/// that reads as the answer, whichever of them A applies first. A's answer never
/// gives way to the history it answered.
#[test]
fn the_history_an_answer_was_given_over_after_one_with_its_text() {
    for recorded_at_ms in [2_100, 2_300, 9_000] {
        let case = format!("recorded at {recorded_at_ms}");
        let mut d = before_history(Kind::Note);
        d.edits(A, "order", "Print 30.", "a-edit", 100);
        d.edits(B, "order", "Print 36.", "b-edit", 100);
        sync(&mut d);
        opens(&mut d, A);
        opens(&mut d, B);
        same_first_history(&mut d, A);
        let first = i64::try_from(d.relay.len()).ok();
        let copy = d.relay.last_mut().expect("a copy of A's first history");
        copy.recorded_at_ms = recorded_at_ms;
        d.sends(B);
        let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
        answers(&mut d, A, &ask, ApplyIncoming, "answer").expect("A's answer");
        let had = history_of(&d, A);
        d.pulls(A, &NoLiveLeases);
        assert_eq!(history_of(&d, A), had, "{case}");
        sync(&mut d);
        assert_eq!(
            [A, B].map(|who| history_of(&d, who)),
            [had.clone(), had],
            "{case}"
        );
        assert_eq!(
            [A, B].map(|who| place_of(&d, who)),
            [first, first],
            "{case}"
        );
        let kept = file(&d, A);
        d.b_types("order", "More. ");
        sync(&mut d);
        assert_ne!(file(&d, A), kept, "{case}");
        assert_eq!(file(&d, A), file(&d, B), "{case}");
        assert_eq!(d.open(), [0; 3], "{case}");
    }
}

/// An earlier version of dohc brought a deleted note back without its place in
/// the relay's order. Another history of the note then arrives.
#[test]
fn a_history_that_arrives_after_an_earlier_version_brought_a_note_back() {
    for who in [A, B] {
        let case = format!("{} answers", ORIGINS[who]);
        let (mut d, ..) = asked_apart(Kind::Note, false);
        let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
        answers(&mut d, A, &ask, KeepCurrent, "earlier").expect("the earlier answer");
        sync(&mut d);
        d.edits(A, "order", "Print 42.", "edit", 2_000);
        d.deletes(B, "order", "gone", 2_000);
        sync(&mut d);
        let [ask] = shown(&mut d, who).try_into().ok().expect("one question");
        let answer = if who == A { KeepCurrent } else { ApplyIncoming };
        answers(&mut d, who, &ask, answer, "back").expect(&case);
        sync(&mut d);
        stored_by_an_earlier_version(&mut d, B);
        assert_eq!(place_of(&d, B), None, "{case}");
        let had = [A, B].map(|who| history_of(&d, who));
        another_history(&mut d);
        sync(&mut d);
        assert_eq!([A, B].map(|who| history_of(&d, who)), had, "{case}");
        d.edits(A, "order", "Print 50.", "next", 3_000);
        sync(&mut d);
        assert_eq!(file(&d, B), file(&d, A), "{case}");
    }
}

/// An earlier version of dohc did not store where an answer it brought back began.
fn stored_by_an_earlier_version(d: &mut Devices, who: usize) {
    d.stores[who]
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE ydoc_docs SET base_origin_id=NULL,base_origin_seq=NULL, \
                 base_relay_seq=NULL WHERE lineage_parent_claim_id IS NOT NULL",
                [],
            )
            .map_err(SyncError::persist)
        })
        .expect("what the earlier version stored");
}

/// A brought-back note comes first in the relay's order. A computer that was away
/// sends the same first history again, and the note applies that before another
/// history that comes earlier in the relay's order. It still comes first.
#[test]
fn the_first_history_again_after_a_deleted_note_is_back() {
    for earlier_version in [false, true] {
        let case = format!("brought back by an earlier version: {earlier_version}");
        let (mut d, ..) = asked_apart(Kind::Note, false);
        let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
        answers(&mut d, A, &ask, KeepCurrent, "earlier").expect("the earlier answer");
        sync(&mut d);
        d.edits(A, "order", "Print 42.", "edit", 2_000);
        d.deletes(B, "order", "gone", 2_000);
        sync(&mut d);
        let [ask] = shown(&mut d, A).try_into().ok().expect("one question");
        answers(&mut d, A, &ask, KeepCurrent, "back").expect(&case);
        sync(&mut d);
        if earlier_version {
            stored_by_an_earlier_version(&mut d, B);
        }
        let place = place_of(&d, B);
        assert_eq!(place, (!earlier_version).then_some(0), "{case}");
        let had = [A, B].map(|who| history_of(&d, who));
        let base = |op: &&ReplicationEnvelope| {
            op.op_kind == "ydoc.update" && op.payload["isBaseState"] == true
        };
        let mut again = d
            .relay
            .iter()
            .find(base)
            .expect("its first history")
            .clone();
        another_history(&mut d);
        let last = d.relay.last().expect("the other history").recorded_at_ms;
        d.relay
            .last_mut()
            .expect("the other history")
            .recorded_at_ms = last + 1;
        again.origin_id = "device-f".to_owned();
        again.origin_seq = 0;
        again.recorded_at_ms = last;
        d.relay.push(again);
        sync(&mut d);
        assert_eq!([A, B].map(|who| history_of(&d, who)), had, "{case}");
        assert_eq!(place_of(&d, B), place, "{case}");
        assert_eq!(d.open(), [0; 3], "{case}");
        d.edits(A, "order", "Print 50.", "next", 3_000);
        sync(&mut d);
        assert_eq!(file(&d, B), file(&d, A), "{case}");
    }
}

/// Both computers opened their own version, and the other one's history is first
/// in the relay's order. An answer that takes that version keeps its own history
/// on both, so later typing reaches them.
#[test]
fn an_answer_with_the_text_of_an_earlier_history() {
    for (who, other) in [(A, B), (B, A)] {
        for heard_before_sending in [false, true] {
            let case = format!(
                "{} answers, heard before sending: {heard_before_sending}",
                ORIGINS[who]
            );
            let mut d = before_history(Kind::Note);
            d.edits(A, "order", "Print 30.", "a-edit", 100);
            d.edits(B, "order", "Print 36.", "b-edit", 100);
            sync(&mut d);
            opens(&mut d, A);
            opens(&mut d, B);
            d.sends(other);
            let first = i64::try_from(d.relay.len()).ok();
            let [ask] = shown(&mut d, who).try_into().ok().expect("one question");
            answers(&mut d, who, &ask, ApplyIncoming, "answer").expect("the answer");
            let had = history_of(&d, who);
            if heard_before_sending {
                d.pulls(who, &NoLiveLeases);
            }
            sync(&mut d);
            assert_eq!(
                [A, B].map(|one| history_of(&d, one)),
                [had.clone(), had],
                "{case}"
            );
            assert_eq!(
                [A, B].map(|one| place_of(&d, one)),
                [first, first],
                "{case}"
            );
            let kept = file(&d, who);
            d.b_types("order", "More. ");
            sync(&mut d);
            assert_ne!(file(&d, A), kept, "{case}");
            assert_eq!(file(&d, A), file(&d, B), "{case}");
            assert_eq!(d.open(), [0; 3], "{case}");
        }
    }
}

/// The other computer typed on its own history after sending it and before the
/// answer came. The one that answered keeps that typing in a copy, as it does
/// for any history an answer replaced, and the other one is asked.
#[test]
fn typing_on_an_earlier_history_with_the_text_of_an_answer() {
    for (who, other) in [(A, B), (B, A)] {
        for heard_before_sending in [false, true] {
            let case = format!(
                "{} answers, heard before sending: {heard_before_sending}",
                ORIGINS[who]
            );
            let mut d = before_history(Kind::Note);
            d.edits(A, "order", "Print 30.", "a-edit", 100);
            d.edits(B, "order", "Print 36.", "b-edit", 100);
            sync(&mut d);
            opens(&mut d, A);
            opens(&mut d, B);
            d.sends(other);
            d.types(other, "order", "More. ");
            let [ask] = shown(&mut d, who).try_into().ok().expect("one question");
            let (path, taken) = ask.sides[1].clone().expect("the other version");
            answers(&mut d, who, &ask, ApplyIncoming, "answer").expect("the answer");
            if heard_before_sending {
                d.pulls(who, &NoLiveLeases);
            }
            sync(&mut d);
            let text = if other == A { "Print 30." } else { "Print 36." };
            assert_eq!(taken, hex_sha256(text.as_bytes()), "{case}");
            let typed = hex_sha256(format!("More. {text}").as_bytes());
            for one in [A, B] {
                let copies = files(&d.stores[one]).into_iter();
                let copies = copies.filter(|copy| copy.1 != FILE && copy.2 == typed);
                assert_eq!(copies.count(), 1, "{case}: the copy on {}", ORIGINS[one]);
            }
            settles_on(&mut d, &Some((path, typed)), 4, &case);
            assert_eq!(history_of(&d, A), history_of(&d, B), "{case}");
        }
    }
}

macro_rules! for_each_kind {
    ($($text:ident, $note:ident, $pdf:ident => |$kind:ident| $case:expr;)*) => {$(
        #[test]
        fn $text() { let $kind = Kind::Text; $case; }
        #[test]
        fn $note() { let $kind = Kind::Note; $case; }
        #[test]
        fn $pdf() { let $kind = Kind::Pdf; $case; }
    )*};
}

for_each_kind! {
    a_text_file_edited_again, a_note_edited_again, a_pdf_edited_again
        => |kind| moves_on(kind, false, Change::Edit, A, true);
    a_text_file_deleted, a_note_deleted, a_pdf_deleted
        => |kind| moves_on(kind, false, Change::Delete, B, true);
    a_text_file_renamed_again, a_note_renamed_again, a_pdf_renamed_again
        => |kind| moves_on(kind, true, Change::Rename, A, true);
    a_text_file_saved_as_new, a_note_saved_as_new, a_pdf_saved_as_new
        => |kind| moves_on(kind, true, Change::SavedAsNew, B, true);
    an_old_answer_about_a_text_file, an_old_answer_about_a_note, an_old_answer_about_a_pdf
        => |kind| an_old_answer(kind);
    a_text_file_deleted_on_both, a_note_deleted_on_both, a_pdf_deleted_on_both
        => |kind| deleted_on_both(kind);
    both_answer_about_a_text_file, both_answer_about_a_note, both_answer_about_a_pdf
        => |kind| both_answer(kind);
}

/// The answer is given before the change arrives. The first two once stopped
/// the other computer's sync, and the third was asked about without end.
#[test]
fn a_note_deleted_before_the_answer_arrives() {
    moves_on(Kind::Note, true, Change::Delete, B, false);
}

#[test]
fn a_note_renamed_before_the_answer_arrives() {
    moves_on(Kind::Note, false, Change::Rename, A, false);
}

#[test]
fn a_note_edited_before_the_answer_arrives() {
    moves_on(Kind::Note, true, Change::Edit, A, false);
}

/// Finding the machine that saved a question's other side reads one row, however
/// long the log is.
#[test]
fn an_earlier_save_is_found_by_its_index() {
    let d = devices(Kind::Text);
    let plan = d.stores[A].read_with(|conn| {
        conn.prepare(&format!(
            "EXPLAIN QUERY PLAN SELECT {} FROM conflicts WHERE workspace_id=?1",
            crate::moment_apply::SHOWS_AN_EARLIER_SAVE
        ))?
        .query_map(rusqlite::params!["ws", 2, 3, 4, "device-b", 6], |row| {
            row.get::<_, String>(3)
        })?
        .collect::<Result<Vec<_>, _>>()
    });
    let plan = plan.expect("the plan").join("; ");
    assert!(
        plan.contains("replication_log_moment (workspace_id=? AND <expr>=?)"),
        "{plan}"
    );
}
