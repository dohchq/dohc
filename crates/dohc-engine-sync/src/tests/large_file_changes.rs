//! Changes to a large file that another computer sent once a relay had it all.
use super::*;
use dohc_engine_storage::{
    FILE_PART_BYTES, StorageError, enable_large_files_in_tx, hex_sha256, put_file_from_parts,
    put_file_part,
};

/// A file as one change left it.
#[derive(Clone)]
struct File {
    moment: &'static str,
    path: &'static str,
    /// Which film it is.
    film: u8,
}

fn file(moment: &'static str, path: &'static str, film: u8) -> File {
    File { moment, path, film }
}

/// A film of 11 parts that differ from the other films in the last one.
fn film_parts(film: u8) -> Vec<Vec<u8>> {
    (0..11)
        .map(|part| vec![if part == 10 { 100 + film } else { part }; FILE_PART_BYTES])
        .collect()
}

fn film_sha(film: u8) -> String {
    static FILMS: std::sync::OnceLock<Vec<String>> = std::sync::OnceLock::new();
    FILMS.get_or_init(|| {
        (0..5)
            .map(|film| hex_sha256(&film_parts(film).concat()))
            .collect()
    })[usize::from(film)]
    .clone()
}

/// A home that has every film's content.
fn home() -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut engine) = open_store();
    seed_identity(&mut engine);
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    engine
        .write_with(&NoFaults, |tx| {
            enable_large_files_in_tx(tx, 1_000)?;
            for film in 0..5 {
                let parts = film_parts(film);
                let shas: Vec<String> = parts.iter().map(|part| hex_sha256(part)).collect();
                for (part, sha) in parts.iter().zip(&shas) {
                    put_file_part(tx, sha, part)?;
                }
                let length = (parts.len() * FILE_PART_BYTES) as u64;
                assert!(put_file_from_parts(tx, &film_sha(film), length, &shas)?.is_empty());
            }
            Ok::<_, StorageError>(())
        })
        .unwrap();
    (scratch, path, engine)
}

/// The change `id` to `object`, which another computer sent.
fn change(
    object: &str,
    id: &str,
    before: Option<&File>,
    after: Option<&File>,
) -> ReplicationEnvelope {
    let left = after.or(before).unwrap();
    let operation = match (before, after) {
        (_, None) => "delete",
        (Some(before), Some(after)) if before.path != after.path => "rename",
        _ => "write",
    };
    envelope(
        id,
        0,
        "moment.append",
        json!({
            "momentId": id, "versionId": "main", "objectId": object, "objectCreatedAtMs": 1,
            "path": left.path, "recordedAtMs": 2_000, "operation": operation,
            "payloadBeforeBlobSha256": before.map(|before| film_sha(before.film)),
            "payloadBeforePath": before.map(|before| before.path),
            "payloadBeforeContentKind": before.map(|_| "binary"),
            "payloadAfterBlobSha256": film_sha(left.film),
            "payloadAfterPath": left.path, "payloadAfterContentKind": "binary",
            "metadata": {"origin": "sync"},
            "beforePresent": if before.is_some() { "present" } else { "absent" },
            "beforeObjectId": before.map(|_| object),
            "beforeVersionId": before.map(|_| "main"),
            "beforePath": before.map(|before| before.path),
            "beforeContentKind": before.map(|_| "binary"),
            "beforeBlobSha256": before.map(|before| film_sha(before.film)),
            "beforeUpdatedAtMs": before.map(|_| 2_000),
            "beforeLatestMomentId": before.map(|before| before.moment),
            "beforeMetadata": before.map(|_| json!({"origin": "sync"})),
        }),
    )
}

fn film_change(before: Option<&File>, after: &File) -> ReplicationEnvelope {
    change("film", after.moment, before, Some(after))
}

fn answer(mut op: ReplicationEnvelope, other: &str) -> ReplicationEnvelope {
    op.payload["answersMomentId"] = json!(other);
    op
}

fn receive(engine: &mut EngineStore, op: &ReplicationEnvelope) -> crate::router::RoutedApply {
    let outcome = apply_replication_envelope(
        engine,
        &mut Default::default(),
        op,
        &NoFaults,
        &NoLiveLeases,
    )
    .unwrap();
    match outcome.primary {
        ApplyDisposition::Applied(applied) => applied,
        other => panic!("{}: {other:?}", op.origin_id),
    }
}

/// As if this computer had made these changes itself and sent none of them.
fn unsend(engine: &mut EngineStore, ids: &[&str]) {
    engine
        .write_with(&NoFaults, |tx| {
            for id in ids {
                for table in ["replication_log", "replication_peers"] {
                    let gone = tx
                        .execute(&format!("DELETE FROM {table} WHERE origin_id=?1"), [id])
                        .map_err(StorageError::persist_public)?;
                    assert_eq!(gone, 1);
                }
            }
            Ok::<_, StorageError>(())
        })
        .unwrap();
}

fn text(engine: &EngineStore, sql: &str) -> String {
    engine
        .read_with(|conn| conn.query_row(sql, [], |row| row.get::<_, Option<String>>(0)))
        .unwrap()
        .unwrap_or_default()
}

/// Each file of `version` as `path film moment`, checked against its name.
fn files(engine: &EngineStore, version: &str) -> String {
    let mut files = text(
        engine,
        &format!(
            "SELECT group_concat(s.path||' '||s.binary_sha256||' '||s.latest_moment_id||\
               CASE WHEN a.path=s.path THEN '' ELSE ' without its name' END,', ' \
               ORDER BY s.path) FROM snapshots s LEFT JOIN path_aliases a \
             ON a.version_id=s.version_id AND a.object_id=s.object_id \
             WHERE s.version_id='{version}'"
        ),
    );
    for film in 0..5 {
        files = files.replace(&film_sha(film), &film.to_string());
    }
    files
}

fn main_files(engine: &EngineStore) -> String {
    files(engine, "main")
}

fn questions(engine: &EngineStore) -> i64 {
    text(
        engine,
        "SELECT CAST(count(*) AS TEXT) FROM conflicts WHERE status='open'",
    )
    .parse()
    .unwrap()
}

#[test]
fn a_change_undone_here_before_it_was_sent_does_not_stand_in_the_way() {
    let first = file("first", "film.mov", 0);
    let undone = file("undone", "film.mov", 0);
    let theirs = file("theirs", "cut.mov", 2);
    for undo in [true, false] {
        let (_scratch, _path, mut engine) = home();
        let edit = file("edit", "film.mov", 1);
        receive(&mut engine, &film_change(None, &first));
        receive(&mut engine, &film_change(Some(&first), &edit));
        if undo {
            receive(&mut engine, &film_change(Some(&edit), &undone));
            unsend(&mut engine, &["edit", "undone"]);
        } else {
            unsend(&mut engine, &["edit"]);
        }
        receive(&mut engine, &film_change(Some(&first), &theirs));
        if undo {
            assert_eq!(main_files(&engine), "cut.mov 2 theirs");
            assert_eq!(questions(&engine), 0);
        } else {
            assert_eq!(main_files(&engine), "film.mov 1 edit");
            assert_eq!(questions(&engine), 1);
        }
    }
}

#[test]
fn a_change_made_here_that_comes_back_is_the_same_change() {
    let first = file("first", "film.mov", 0);
    let edit = file("edit", "film.mov", 1);
    let later = file("later", "film.mov", 2);
    let (_scratch, _path, mut engine) = home();
    receive(&mut engine, &film_change(None, &first));
    receive(&mut engine, &film_change(Some(&first), &edit));
    receive(&mut engine, &film_change(Some(&edit), &later));
    unsend(&mut engine, &["edit", "later"]);

    // What was sent starts from the last change the relay knew.
    receive(&mut engine, &film_change(Some(&first), &edit));
    assert_eq!(main_files(&engine), "film.mov 2 later");
    assert_eq!(questions(&engine), 0);

    let other = file("later", "film.mov", 3);
    let refused = apply_replication_envelope(
        &mut engine,
        &mut Default::default(),
        &film_change(Some(&edit), &other),
        &NoFaults,
        &NoLiveLeases,
    );
    assert!(
        !matches!(
            &refused,
            Ok(ApplyOutcome {
                primary: ApplyDisposition::Applied(_),
                ..
            })
        ),
        "{refused:?}"
    );
    assert_eq!(main_files(&engine), "film.mov 2 later");
}

/// Two computers changed one film. Every computer has the same question, with
/// the sides the way round it received them, and takes one answer to it.
fn an_answer_settles_it(kept: Option<(&'static str, u8)>) {
    let start = file("start", "film.mov", 0);
    let mine = file("mine", "film.mov", 1);
    let theirs = file("theirs", "cut.mov", 2);
    let result = kept.map(|(path, film)| file("answer", path, film));
    for sides in [[&mine, &theirs], [&theirs, &mine]] {
        for [from, other] in [[&mine, &theirs], [&theirs, &mine]] {
            let (_scratch, _path, mut engine) = home();
            receive(&mut engine, &film_change(None, &start));
            for side in sides {
                receive(&mut engine, &film_change(Some(&start), side));
            }
            assert_eq!(questions(&engine), 1);

            let op = change("film", "answer", Some(from), result.as_ref());
            let applied = receive(&mut engine, &answer(op, other.moment));
            assert_eq!(questions(&engine), 0);
            let expected = result.as_ref().map_or(String::new(), |result| {
                format!("{} {} answer", result.path, result.film)
            });
            assert_eq!(main_files(&engine), expected);

            // The folder follows: the old name goes and the new one comes.
            let mut written: Vec<_> = applied
                .materialization_changes
                .iter()
                .map(|change| (change.operation, change.path.as_str()))
                .collect();
            written.sort_unstable();
            let here = sides[0].path;
            let expected = match &result {
                None => vec![("delete", here)],
                Some(result) if result.path == here => vec![("write", here)],
                Some(result) => vec![("delete", here), ("write", result.path)],
            };
            assert_eq!(written, expected);
        }
    }
}

#[test]
fn an_answer_that_keeps_one_of_two_films_settles_it_everywhere() {
    an_answer_settles_it(Some(("film.mov", 1)));
}

#[test]
fn an_answer_with_a_third_film_settles_it_everywhere() {
    an_answer_settles_it(Some(("final.mov", 3)));
}

#[test]
fn an_answer_that_deletes_the_film_settles_it_everywhere() {
    an_answer_settles_it(None);
}

/// Another film has the name here, so this computer has a question about each.
#[test]
fn an_answer_that_deletes_two_films_settles_both_their_questions() {
    for deletes_later in [false, true] {
        let (_scratch, _path, mut engine) = home();
        let other = file("other", "film.mov", 0);
        receive(&mut engine, &change("other", "other", None, Some(&other)));
        let [first, second] = [("first", 1), ("second", 2)].map(|(id, film)| {
            let made = file(id, "film.mov", film);
            receive(&mut engine, &film_change(None, &made));
            made
        });
        assert_eq!(questions(&engine), 2);
        if deletes_later {
            let kept = file("answer", "film.mov", 1);
            receive(
                &mut engine,
                &answer(film_change(Some(&first), &kept), second.moment),
            );
            assert_eq!(questions(&engine), 1);
            receive(&mut engine, &change("film", "deleted", Some(&kept), None));
        } else {
            let op = change("film", "answer", Some(&first), None);
            receive(&mut engine, &answer(op, second.moment));
        }
        assert_eq!(questions(&engine), 0);
        assert_eq!(main_files(&engine), "film.mov 0 other");
    }
}

/// A third computer has its own version, so it has a question about each of the
/// two that someone chose between.
#[test]
fn an_answer_to_a_question_elsewhere_leaves_one_question_here() {
    let start = file("start", "film.mov", 0);
    let mine = file("mine", "film.mov", 1);
    let third = file("third", "film.mov", 3);
    let moved = file("moved", "cut.mov", 3);
    for (path, films) in [("film.mov", [2, 4]), ("cut.mov", [2, 0])] {
        let two = [
            file("first", path, films[0]),
            file("second", path, films[1]),
        ];
        // The other computers may keep what this one has, or something else.
        for (kept, left) in [(&mine, 0), (&third, 1), (&moved, 1)] {
            for [from, other] in [[&two[0], &two[1]], [&two[1], &two[0]]] {
                let (_scratch, _path, mut engine) = home();
                receive(&mut engine, &film_change(None, &start));
                receive(&mut engine, &film_change(Some(&start), &mine));
                for made in &two {
                    receive(&mut engine, &film_change(Some(&start), made));
                }
                assert_eq!(questions(&engine), 2);
                let chosen = file("answer", kept.path, kept.film);
                receive(
                    &mut engine,
                    &answer(film_change(Some(from), &chosen), other.moment),
                );
                assert_eq!(questions(&engine), left);
                assert!(main_files(&engine).starts_with("film.mov 1 "));
                if left == 1 {
                    let offered =
                        "SELECT incoming_latest_moment_id FROM conflicts WHERE status='open'";
                    assert_eq!(text(&engine, offered), "answer");
                    // Then it is deleted there, and the question shows that.
                    receive(&mut engine, &change("film", "deleted", Some(&chosen), None));
                    assert_eq!(questions(&engine), 1);
                    let there =
                        "SELECT CAST(incoming_exists AS TEXT) FROM conflicts WHERE status='open'";
                    assert_eq!(text(&engine, there), "0");
                }
            }
        }
    }
}

const NOTE: &str = "what happens in the film";

/// A home where a note has replaced the film `start`.
fn home_with_a_note(start: &File) -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut engine) = home();
    receive(&mut engine, &film_change(None, start));
    let sha = hex_sha256(NOTE.as_bytes());
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO blobs(sha256,byte_length,text) VALUES (?1,?2,?3)",
                params![sha, NOTE.len() as i64, NOTE],
            )
            .map_err(StorageError::persist_public)
        })
        .unwrap();
    let mut note = film_change(Some(start), &file("note", "film.md", 1));
    note.payload["payloadAfterBlobSha256"] = json!(sha);
    note.payload["payloadAfterContentKind"] = json!("text");
    receive(&mut engine, &note);
    (scratch, path, engine)
}

#[test]
fn an_answer_elsewhere_closes_questions_about_a_note_that_is_open_here() {
    let start = file("start", "film.mov", 0);
    let two = [file("first", "film.mov", 2), file("second", "film.mov", 4)];
    let chosen = file("answer", "film.mov", 3);
    for [from, other] in [[&two[0], &two[1]], [&two[1], &two[0]]] {
        let (_scratch, _path, mut engine) = home_with_a_note(&start);
        engine
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "INSERT INTO ydoc_docs(workspace_id,version_id,object_id,content_kind,\
                       updated_at_ms,file_export_lane,path) \
                     VALUES ('ws','main','film','plaintext',1,1,'film.md')",
                    [],
                )
                .map_err(StorageError::persist_public)
            })
            .unwrap();
        for made in &two {
            receive(&mut engine, &film_change(Some(&start), made));
        }
        assert_eq!(questions(&engine), 2);
        let answered = answer(film_change(Some(from), &chosen), other.moment);
        receive(&mut engine, &answered);
        assert_eq!(questions(&engine), 1);
        let offered = "SELECT incoming_latest_moment_id FROM conflicts WHERE status='open'";
        assert_eq!(text(&engine, offered), "answer");
        let here = "SELECT path||' '||latest_moment_id FROM snapshots WHERE version_id='main'";
        assert_eq!(text(&engine, here), "film.md note");
    }
}

#[test]
fn a_note_deleted_on_two_computers_leaves_no_question() {
    let start = file("start", "film.mov", 0);
    let mut note = change("film", "gone", Some(&file("note", "film.md", 1)), None);
    let (_scratch, _path, mut engine) = home_with_a_note(&start);
    for (field, value) in [
        ("BlobSha256", json!(hex_sha256(NOTE.as_bytes()))),
        ("ContentKind", json!("text")),
    ] {
        for before in ["payloadBefore", "payloadAfter", "before"] {
            note.payload[format!("{before}{field}")] = value.clone();
        }
    }
    receive(&mut engine, &change("film", "deleted", Some(&start), None));
    assert_eq!(questions(&engine), 1);
    receive(&mut engine, &note);
    assert_eq!(questions(&engine), 0);
    assert_eq!(main_files(&engine), "");
}

#[test]
fn an_answer_can_name_a_deletion_that_was_built_here_to_be_sent() {
    let start = file("start", "film.mov", 0);
    let mine = file("mine", "film.mov", 1);
    let first = file("first", "film.mov", 2);
    let (_scratch, _path, mut engine) = home();
    receive(&mut engine, &film_change(None, &start));
    receive(&mut engine, &film_change(Some(&start), &mine));
    let built = change("film", "built", Some(&start), None).payload;
    engine
        .write_with(&NoFaults, |tx| {
            crate::outbound::journal_built_moment_in_tx(tx, "ws", built, 2_000).unwrap();
            Ok::<_, StorageError>(())
        })
        .unwrap();
    receive(&mut engine, &film_change(Some(&start), &first));
    let deleted = change("film", "deleted", Some(&first), None);
    receive(&mut engine, &deleted);
    let gone = change("film", "answer", Some(&first), None);
    receive(&mut engine, &answer(gone, "built"));
    assert_eq!(questions(&engine), 1);
    assert_eq!(main_files(&engine), "film.mov 1 mine");
}

#[test]
fn an_answer_that_deletes_a_note_leaves_no_question_about_another_deletion() {
    let start = file("start", "film.mov", 0);
    let first = file("first", "film.mov", 2);
    let deleted = change("film", "deleted", Some(&start), None);
    let edit = film_change(Some(&start), &first);
    for sides in [[&deleted, &edit], [&edit, &deleted]] {
        let (_scratch, _path, mut engine) = home_with_a_note(&start);
        for side in sides {
            receive(&mut engine, side);
        }
        assert_eq!(questions(&engine), 2);
        let gone = change("film", "answer", Some(&first), None);
        receive(&mut engine, &answer(gone, "note"));
        assert_eq!(questions(&engine), 0);
        assert_eq!(main_files(&engine), "");
    }
}

/// Someone deleted the film and someone else changed it, and both were asked. A
/// third computer has its own version.
#[test]
fn an_answer_about_a_deletion_elsewhere_leaves_one_question_here() {
    let start = file("start", "film.mov", 0);
    let mine = file("mine", "film.mov", 1);
    let first = file("first", "film.mov", 2);
    let chosen = file("answer", "film.mov", 2);
    let deleted = change("film", "deleted", Some(&start), None);
    let deleted_too = change("film", "deleted-too", Some(&start), None);
    let edit = film_change(Some(&start), &first);
    let answers = [
        (answer(film_change(Some(&first), &chosen), "deleted"), true),
        (answer(film_change(None, &chosen), "first"), true),
        (
            answer(change("film", "answer", Some(&first), None), "deleted"),
            false,
        ),
    ];
    for sides in [
        vec![&deleted, &edit],
        vec![&edit, &deleted],
        vec![&deleted, &edit, &deleted_too],
    ] {
        for (answered, kept) in &answers {
            let (_scratch, _path, mut engine) = home();
            receive(&mut engine, &film_change(None, &start));
            receive(&mut engine, &film_change(Some(&start), &mine));
            for side in &sides {
                receive(&mut engine, side);
            }
            assert!(questions(&engine) >= 2);
            receive(&mut engine, answered);
            assert_eq!(questions(&engine), 1);
            let there = "SELECT CAST(incoming_exists AS TEXT) FROM conflicts WHERE status='open'";
            assert_eq!(text(&engine, there), if *kept { "1" } else { "0" });
            assert_eq!(main_files(&engine), "film.mov 1 mine");
            // Then the person at another computer keeps theirs over this one.
            let last = file("last", "film.mov", 2);
            let theirs = kept.then_some(&chosen);
            let op = answer(film_change(theirs, &last), "mine");
            receive(&mut engine, &op);
            assert_eq!(questions(&engine), 0);
            assert_eq!(main_files(&engine), "film.mov 2 last");
        }
    }
}

#[test]
fn an_answer_about_a_deleted_film_settles_it_everywhere() {
    let start = file("start", "film.mov", 0);
    let edited = file("edited", "film.mov", 1);
    let deleted = change("film", "deleted", Some(&start), None);
    let edit = film_change(Some(&start), &edited);
    let kept = file("answer", "film.mov", 1);
    let answers = [
        (answer(film_change(Some(&edited), &kept), "deleted"), true),
        (
            answer(change("film", "answer", Some(&edited), None), "deleted"),
            false,
        ),
    ];
    for sides in [[&deleted, &edit], [&edit, &deleted]] {
        for (answer, kept) in &answers {
            let (_scratch, _path, mut engine) = home();
            receive(&mut engine, &film_change(None, &start));
            for side in sides {
                receive(&mut engine, side);
            }
            assert_eq!(questions(&engine), 1);
            receive(&mut engine, answer);
            assert_eq!(questions(&engine), 0);
            let expected = if *kept { "film.mov 1 answer" } else { "" };
            assert_eq!(main_files(&engine), expected);
            // History shows what the answer changed here.
            let had = text(
                &engine,
                "SELECT before_path FROM moments WHERE moment_id='answer'",
            );
            let brought_back = *kept && std::ptr::eq(sides[0], &deleted);
            assert_eq!(had, if brought_back { "" } else { "film.mov" });
        }
    }
}

#[test]
fn an_answer_is_only_about_the_two_films_someone_saw() {
    let start = file("start", "film.mov", 0);
    let mine = file("mine", "film.mov", 1);
    let theirs = file("theirs", "cut.mov", 2);
    let answered = file("answer", "cut.mov", 2);
    for (from, other) in [(&theirs, "mine"), (&mine, "theirs")] {
        let (_scratch, _path, mut engine) = home();
        receive(&mut engine, &film_change(None, &start));
        receive(&mut engine, &film_change(Some(&start), &mine));
        receive(&mut engine, &film_change(Some(&start), &theirs));
        // The person here goes on with theirs while the question is open.
        let more = file("more", "film.mov", 3);
        receive(&mut engine, &film_change(Some(&mine), &more));
        receive(
            &mut engine,
            &answer(film_change(Some(from), &answered), other),
        );
        assert_eq!(main_files(&engine), "film.mov 3 more");
        assert_eq!(questions(&engine), 1);
    }
}

/// The record of the version `draft`, with the film as `film` or without it.
fn draft(id: &str, film: Option<(&File, bool)>) -> ReplicationEnvelope {
    let rows: Vec<_> = film
        .iter()
        .map(|(film, base_only)| {
            json!({
                "objectId": "film", "objectCreatedAtMs": 1, "path": film.path,
                "contentKind": "binary", "blobSha256": film_sha(film.film),
                "byteLength": 11 * FILE_PART_BYTES, "updatedAtMs": 2_000,
                "latestMomentId": film.moment, "metadata": {"origin": "sync"},
                "forkBaseOnly": base_only,
            })
        })
        .collect();
    envelope(
        id,
        0,
        "version.create",
        json!({
            "versionId": "draft", "name": "Draft", "kind": "named", "forkVersionId": "main",
            "forkMomentId": "first", "createdAtMs": 2_000, "forkSnapshots": rows,
        }),
    )
}

fn in_draft(mut op: ReplicationEnvelope) -> ReplicationEnvelope {
    op.payload["versionId"] = json!("draft");
    if op.payload["beforePresent"] == "present" {
        op.payload["beforeVersionId"] = json!("draft");
    }
    op
}

fn draft_merges_from(engine: &EngineStore) -> String {
    text(
        engine,
        "SELECT group_concat(path||' '||latest_moment_id) FROM fork_base_snapshots \
         WHERE version_id='draft'",
    )
}

#[test]
fn a_film_a_version_began_with_can_come_after_the_version() {
    let first = file("first", "film.mov", 0);
    for active in [false, true] {
        let (_scratch, _path, mut engine) = home();
        receive(&mut engine, &film_change(None, &first));
        receive(&mut engine, &draft("draft", None));
        assert_eq!(files(&engine, "draft"), "");
        if active {
            engine
                .write_with(&NoFaults, |tx| {
                    tx.execute(
                        "INSERT OR REPLACE INTO active_versions \
                         (workspace_id,version_id) VALUES ('ws','draft')",
                        [],
                    )
                    .map_err(StorageError::persist_public)
                })
                .unwrap();
        }
        let late = draft("draft-film", Some((&first, false)));
        let applied = receive(&mut engine, &late);
        assert_eq!(files(&engine, "draft"), "film.mov 0 first");
        assert_eq!(draft_merges_from(&engine), "film.mov first");
        // The folder shows the active version, so the film is written there.
        assert_eq!(applied.materialization_changes.len(), usize::from(active));
        let again = crate::router::redelivered_materialization_changes(&engine, &late).unwrap();
        assert_eq!(again, applied.materialization_changes);
    }
}

#[test]
fn a_film_that_comes_late_does_not_undo_what_the_version_did_since() {
    let first = file("first", "film.mov", 0);
    let since = file("since", "cut.mov", 1);
    let (_scratch, _path, mut engine) = home();
    receive(&mut engine, &film_change(None, &first));
    receive(&mut engine, &draft("draft", None));
    receive(&mut engine, &in_draft(film_change(None, &since)));
    receive(&mut engine, &draft("draft-film", Some((&first, false))));
    assert_eq!(files(&engine, "draft"), "cut.mov 1 since");
    assert_eq!(draft_merges_from(&engine), "film.mov first");

    let (_scratch, _path, mut engine) = home();
    receive(&mut engine, &film_change(None, &first));
    receive(&mut engine, &draft("draft", None));
    receive(&mut engine, &in_draft(film_change(None, &since)));
    receive(
        &mut engine,
        &in_draft(change("film", "gone", Some(&since), None)),
    );
    receive(&mut engine, &draft("draft-film", Some((&first, false))));
    assert_eq!(files(&engine, "draft"), "");
    assert_eq!(draft_merges_from(&engine), "film.mov first");
}

#[test]
fn a_film_that_comes_late_asks_about_a_name_another_file_has() {
    let first = file("first", "film.mov", 0);
    let taken = file("taken", "Film.mov", 1);
    let (_scratch, _path, mut engine) = home();
    receive(&mut engine, &film_change(None, &first));
    receive(&mut engine, &draft("draft", None));
    receive(
        &mut engine,
        &in_draft(change("other", "taken", None, Some(&taken))),
    );
    let late = draft("draft-film", Some((&first, false)));
    assert_eq!(receive(&mut engine, &late).conflicts_opened, 1);
    assert_eq!(files(&engine, "draft"), "Film.mov 1 taken");
    assert_eq!(questions(&engine), 1);
    let again = crate::router::redelivered_conflicts_opened(&engine, &late);
    assert_eq!(again.unwrap(), 1);

    // The question goes on to show the file that has the name.
    let edited = file("edited", "Film.mov", 2);
    receive(
        &mut engine,
        &in_draft(change("other", "edited", Some(&taken), Some(&edited))),
    );
    let shown = "SELECT group_concat(current_path||' '||current_latest_moment_id) FROM conflicts";
    assert_eq!(text(&engine, shown), "Film.mov edited");
}

/// A draft too big for one op comes in several, and the last can have one file.
/// What was saved here at its name in between stays, as for any ordinary file.
#[test]
fn a_draft_in_several_ops_asks_nothing_about_an_ordinary_file() {
    let taken = file("taken", "film.mov", 1);
    let (_scratch, _path, mut engine) = home();
    engine
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::put_binary_blob(tx, b"small").map(drop)
        })
        .unwrap();
    receive(&mut engine, &draft("draft", None));
    receive(
        &mut engine,
        &in_draft(change("other", "taken", None, Some(&taken))),
    );
    let mut last = draft("draft-film", Some((&file("first", "film.mov", 0), false)));
    let row = &mut last.payload["forkSnapshots"][0];
    row["blobSha256"] = json!(hex_sha256(b"small"));
    row["byteLength"] = json!(5);
    receive(&mut engine, &last);
    assert_eq!(questions(&engine), 0);
    assert!(files(&engine, "draft").contains("film.mov 1 taken"));
}

#[test]
fn a_film_a_version_keeps_for_merging_is_not_one_of_its_files() {
    let first = file("first", "film.mov", 0);
    let (_scratch, _path, mut engine) = home();
    receive(&mut engine, &film_change(None, &first));
    receive(&mut engine, &draft("draft", Some((&first, true))));
    assert_eq!(files(&engine, "draft"), "");
    assert_eq!(draft_merges_from(&engine), "film.mov first");
}

#[test]
fn a_version_does_not_begin_with_content_cut_short_here() {
    let first = file("first", "film.mov", 0);
    let (_scratch, _path, mut engine) = home();
    receive(&mut engine, &film_change(None, &first));
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE binary_blobs SET bytes=x'00' WHERE sha256=?1",
                [film_sha(0)],
            )
            .map_err(StorageError::persist_public)
        })
        .unwrap();
    let result = apply_replication_envelope(
        &mut engine,
        &mut Default::default(),
        &draft("draft", Some((&first, false))),
        &NoFaults,
        &NoLiveLeases,
    );
    assert!(
        !matches!(
            &result,
            Ok(ApplyOutcome {
                primary: ApplyDisposition::Applied(_),
                ..
            })
        ),
        "{result:?}"
    );
}
