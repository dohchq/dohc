//! Files over the ordinary limit, which a relay holds in parts.
use super::*;
use dohc_engine_storage::{
    FILE_PART_BYTES, has_large_file_tables, hex_sha256, is_large_file, is_stored_in_parts,
};

const PARTS: usize = 12;

/// `PARTS` parts, the last one short, that differ from each other and by `edit`.
fn film(edits: &[(usize, u8)]) -> Vec<u8> {
    let mut bytes: Vec<u8> = (0..PARTS * FILE_PART_BYTES - 5)
        .map(|at| (at / FILE_PART_BYTES) as u8)
        .collect();
    for (part, value) in edits {
        bytes[part * FILE_PART_BYTES] = 100 + value;
    }
    bytes
}

/// A log that writes `versions` of one film, one page each.
fn relay_with(versions: &[Vec<u8>]) -> PagedRelay {
    let page = |cursor: usize, ops| PullResponse {
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops,
        next_cursor: cursor as i64,
        has_more: cursor < versions.len(),
    };
    let write = |at: usize| {
        let before = at.checked_sub(1).map(|at| hex_sha256(&versions[at]));
        envelope(
            "film-peer",
            at as i64,
            "moment.append",
            json!({
                "momentId": format!("film-{at}"), "versionId": "main",
                "objectId": "film", "objectCreatedAtMs": 1,
                "path": "film.mov", "recordedAtMs": 2_000 + at, "operation": "write",
                "payloadBeforeBlobSha256": before,
                "payloadBeforePath": before.as_ref().map(|_| "film.mov"),
                "payloadBeforeContentKind": before.as_ref().map(|_| "binary"),
                "payloadAfterBlobSha256": hex_sha256(&versions[at]),
                "payloadAfterPath": "film.mov", "payloadAfterContentKind": "binary",
                "metadata": {"origin": "sync"},
                "beforePresent": if at == 0 { "absent" } else { "present" },
                "beforeObjectId": before.as_ref().map(|_| "film"),
                "beforeVersionId": before.as_ref().map(|_| "main"),
                "beforePath": before.as_ref().map(|_| "film.mov"),
                "beforeContentKind": before.as_ref().map(|_| "binary"),
                "beforeBlobSha256": before,
                "beforeUpdatedAtMs": before.as_ref().map(|_| 1_999 + at),
                "beforeLatestMomentId": before.as_ref().map(|_| format!("film-{}", at - 1)),
                "beforeMetadata": before.as_ref().map(|_| json!({"origin": "sync"})),
            }),
        )
    };
    let mut relay = PagedRelay::new(
        (0..versions.len())
            .map(|at| (at as i64, page(at + 1, vec![write(at)])))
            .chain([(versions.len() as i64, page(versions.len(), Vec::new()))]),
    );
    relay.large_files = versions
        .iter()
        .map(|bytes| (hex_sha256(bytes), bytes.clone()))
        .collect();
    relay
}

fn home() -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let (scratch, path, mut engine) = open_store();
    seed_identity(&mut engine);
    VersionedTextStore::new(&mut engine)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    (scratch, path, engine)
}

fn fetch(
    client: &RelaySyncClient<PagedRelay>,
    engine: &mut EngineStore,
) -> Result<PreparedOrdinaryPull, RelayError> {
    client.fetch_pull(engine, "ws", &NoFaults)
}

fn apply(
    client: &RelaySyncClient<PagedRelay>,
    engine: &mut EngineStore,
    page: &PreparedOrdinaryPull,
    expected: usize,
) {
    let outcome = client
        .apply_pull(
            engine,
            &mut Default::default(),
            "ws",
            page,
            &NoFaults,
            &NoLiveLeases,
            2_000,
        )
        .unwrap();
    let SyncPassOutcome::Complete {
        applied,
        pending_cursor: Some(cursor),
        ..
    } = outcome
    else {
        panic!("{outcome:?}");
    };
    assert_eq!(applied, expected);
    client
        .commit_pull_cursor(engine, "ws", &cursor, &NoFaults, &NoLiveLeases, 2_000)
        .unwrap();
}

/// The positions of the parts asked for since the last call.
fn parts_asked(client: &RelaySyncClient<PagedRelay>) -> Vec<usize> {
    std::mem::take(&mut *client.transport().download_batches.lock().unwrap())
        .iter()
        .flat_map(|batch| batch.blobs.iter().filter_map(|blob| blob.part))
        .collect()
}

fn read(engine: &EngineStore, bytes: &[u8]) -> Vec<u8> {
    let mut read = Vec::new();
    engine
        .read_with(|conn| {
            assert!(is_stored_in_parts(conn, &hex_sha256(bytes))?);
            dohc_engine_storage::copy_binary_blob(conn, &hex_sha256(bytes), &mut read)
        })
        .unwrap();
    read
}

fn damage(engine: &mut EngineStore, part: &[u8]) {
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE file_parts SET bytes=zeroblob(length(bytes)) WHERE sha256=?1",
                [hex_sha256(part)],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)
        })
        .unwrap();
}

/// Each file's object and path, and the two files of each open conflict.
fn files_and_conflicts(engine: &EngineStore) -> (Option<String>, Option<String>) {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT (SELECT group_concat(object_id||' '||path) FROM path_aliases), \
                 (SELECT group_concat(current_object_id||' '||incoming_object_id) \
                  FROM conflicts WHERE status='open')",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .unwrap()
}

#[test]
fn a_received_file_is_whole_tracked_and_shares_its_unchanged_parts() {
    let versions = [film(&[]), film(&[(3, 1)])];
    let (_scratch, _path, mut engine) = home();
    let client = RelaySyncClient::new(relay_with(&versions[..1]));
    let page = fetch(&client, &mut engine).unwrap();
    assert_eq!(parts_asked(&client), (0..PARTS).collect::<Vec<_>>());
    apply(&client, &mut engine, &page, 1);
    assert!(read(&engine, &versions[0]) == versions[0]);
    assert!(
        engine
            .read_with(|conn| is_large_file(conn, "ws", "film"))
            .unwrap()
    );

    let client = RelaySyncClient::new(relay_with(&versions));
    let page = fetch(&client, &mut engine).unwrap();
    assert_eq!(parts_asked(&client), [3]);
    apply(&client, &mut engine, &page, 1);
    assert!(read(&engine, &versions[0]) == versions[0]);
    assert!(read(&engine, &versions[1]) == versions[1]);
}

#[test]
fn a_cut_off_download_goes_on_from_the_parts_it_has() {
    let versions = [film(&[])];
    let (_scratch, path, mut engine) = home();
    let relay = relay_with(&versions);
    relay
        .part_faults
        .lock()
        .unwrap()
        .insert(5, Err(RelayError::ServerBusy));
    let client = RelaySyncClient::new(relay);
    assert!(fetch(&client, &mut engine).is_err());
    let asked = parts_asked(&client);
    assert!(asked.contains(&5) && !asked.contains(&11), "{asked:?}");
    drop(client);
    drop(engine);

    let mut engine = EngineStore::open(&path, 3_000).unwrap();
    let client = RelaySyncClient::new(relay_with(&versions));
    let page = fetch(&client, &mut engine).unwrap();
    assert_eq!(parts_asked(&client), (5..PARTS).collect::<Vec<_>>());
    apply(&client, &mut engine, &page, 1);
    assert!(read(&engine, &versions[0]) == versions[0]);
}

#[test]
fn content_removed_during_the_last_download_is_downloaded_again() {
    let versions = [film(&[]), film(&[(1, 1)])];
    let (_scratch, path, mut engine) = home();
    let first = RelaySyncClient::new(relay_with(&versions[..1]));
    let page = fetch(&first, &mut engine).unwrap();
    apply(&first, &mut engine, &page, 1);

    // The second version's change names the first one too.
    let client = RelaySyncClient::new(relay_with(&versions));
    let removed = hex_sha256(&versions[0]);
    *client.transport().outside.lock().unwrap() = Some((
        1,
        path,
        format!(
            "PRAGMA foreign_keys=OFF;
             DELETE FROM file_part_order WHERE file_sha256='{removed}';
             DELETE FROM binary_blobs WHERE sha256='{removed}';"
        ),
    ));
    let page = fetch(&client, &mut engine).unwrap();
    assert!(read(&engine, &versions[0]) == versions[0]);
    apply(&client, &mut engine, &page, 1);
}

#[test]
fn a_wrong_part_is_never_kept() {
    let versions = [film(&[])];
    let (_scratch, _path, mut engine) = home();
    let relay = relay_with(&versions);
    let wrong = vec![9; FILE_PART_BYTES];
    relay
        .part_faults
        .lock()
        .unwrap()
        .insert(0, Ok(wrong.clone()));
    let client = RelaySyncClient::new(relay);
    assert!(matches!(
        fetch(&client, &mut engine),
        Err(RelayError::BlobInvalid)
    ));
    // Until a part is here, an older dohc can still open the home.
    assert!(!engine.read_with(has_large_file_tables).unwrap());
    parts_asked(&client);
    let page = fetch(&client, &mut engine).unwrap();
    assert_eq!(parts_asked(&client), (0..PARTS).collect::<Vec<_>>());
    apply(&client, &mut engine, &page, 1);
    assert!(read(&engine, &versions[0]) == versions[0]);
}

#[test]
fn a_part_damaged_here_is_downloaded_again_when_the_file_is_needed() {
    // The third version is the first one again.
    let versions = [film(&[]), film(&[(3, 1)]), film(&[])];
    let (_scratch, _path, mut engine) = home();
    let client = RelaySyncClient::new(relay_with(&versions[..2]));
    let page = fetch(&client, &mut engine).unwrap();
    apply(&client, &mut engine, &page, 2);
    damage(
        &mut engine,
        &versions[0][7 * FILE_PART_BYTES..8 * FILE_PART_BYTES],
    );
    let client = RelaySyncClient::new(relay_with(&versions));
    let page = fetch(&client, &mut engine).unwrap();
    assert_eq!(parts_asked(&client), [7]);
    apply(&client, &mut engine, &page, 1);
    assert!(read(&engine, &versions[2]) == versions[2]);
}

#[test]
fn a_list_of_parts_that_cannot_be_the_file_is_refused() {
    let small = vec![1; 9 * FILE_PART_BYTES];
    let mut other = relay_with(&[film(&[])]);
    let claimed = hex_sha256(&film(&[]));
    other.large_files.insert(claimed, film(&[(1, 1)]));
    // One is small enough to come whole, the other is some other file.
    for relay in [relay_with(&[small]), other] {
        let (_scratch, _path, mut engine) = home();
        let client = RelaySyncClient::new(relay);
        assert!(fetch(&client, &mut engine).is_err());
        assert_eq!(read_relay_cursor(&engine, "ws").unwrap(), None);
        let stored: i64 = engine
            .read_with(|conn| {
                conn.query_row("SELECT COUNT(*) FROM binary_blobs", [], |row| row.get(0))
            })
            .unwrap();
        assert_eq!(stored, 0);
    }
}

/// Applies a log where the film arrives and then a photo at its name: in main,
/// or in a version the film was in from the start.
fn a_synced_film_keeps_its_name(version: Option<&str>) {
    let versions = vec![film(&[]); if version.is_some() { 3 } else { 2 }];
    let last = versions.len() as i64 - 1;
    let (_scratch, _path, mut engine) = home();
    let mut relay = relay_with(&versions);
    let written = relay.pages[&0].ops[0].clone();
    if let Some(version) = version {
        let snapshot = json!({
            "objectId": "film", "objectCreatedAtMs": 1, "path": "film.mov",
            "contentKind": "binary", "blobSha256": hex_sha256(&versions[0]),
            "byteLength": versions[0].len(), "updatedAtMs": 2_000,
            "latestMomentId": "film-0", "metadata": {"origin": "sync"},
        });
        let op = &mut relay.pages.get_mut(&1).unwrap().ops[0];
        op.op_kind = "version.create".into();
        op.payload = json!({
            "versionId": version, "name": "Draft", "kind": "named", "forkVersionId": "main",
            "forkMomentId": "film-0", "createdAtMs": 2_000, "forkSnapshots": [snapshot],
        });
    }
    let photo = b"\xff a photo".to_vec();
    let op = &mut relay.pages.get_mut(&last).unwrap().ops[0];
    op.origin_id = "photo-peer".into();
    op.origin_seq = 0;
    op.payload = written.payload;
    op.payload["versionId"] = json!(version.unwrap_or("main"));
    op.payload["momentId"] = json!("photo");
    op.payload["objectId"] = json!("photo");
    op.payload["payloadAfterBlobSha256"] = json!(hex_sha256(&photo));
    relay.blobs.insert(hex_sha256(&photo), photo);

    let client = RelaySyncClient::new(relay);
    let page = fetch(&client, &mut engine).unwrap();
    apply(&client, &mut engine, &page, versions.len());
    let (files, conflicts) = files_and_conflicts(&engine);
    let files = files.unwrap();
    assert!(
        files.split(',').all(|file| file == "film film.mov"),
        "{files}"
    );
    assert_eq!(conflicts.as_deref(), Some("film photo"));
    assert!(read(&engine, &versions[0]) == versions[0]);
}

#[test]
fn a_file_that_synced_keeps_its_name_when_another_file_wants_it() {
    a_synced_film_keeps_its_name(None);
}

#[test]
fn a_file_that_synced_with_a_version_keeps_its_name_there() {
    a_synced_film_keeps_its_name(Some("draft"));
}

#[test]
fn the_same_file_added_on_two_computers_is_one_file() {
    let versions = [film(&[]), film(&[])];
    let (_scratch, _path, mut engine) = home();
    let mut relay = relay_with(&versions);
    let mut op = relay.pages[&0].ops[0].clone();
    op.origin_id = "other-peer".into();
    op.relay_seq = relay.pages[&1].ops[0].relay_seq;
    op.payload["momentId"] = json!("film-there");
    relay.pages.get_mut(&1).unwrap().has_more = false;
    relay.pages.get_mut(&1).unwrap().ops[0] = op;
    let first = RelaySyncClient::new(relay_with(&versions[..1]));
    let page = fetch(&first, &mut engine).unwrap();
    apply(&first, &mut engine, &page, 1);
    // As if this computer had added its copy itself, which no server has.
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute("DELETE FROM replication_log", [])
                .map_err(dohc_engine_storage::StorageError::persist_public)
        })
        .unwrap();

    let client = RelaySyncClient::new(relay);
    let page = fetch(&client, &mut engine).unwrap();
    apply(&client, &mut engine, &page, 1);
    assert_eq!(
        files_and_conflicts(&engine),
        (Some("film film.mov".into()), None)
    );
}

#[test]
fn a_damaged_file_in_parts_that_a_relay_sends_whole_is_downloaded_again() {
    let small = [film(&[])[..9 * FILE_PART_BYTES].to_vec()];
    let (_scratch, _path, mut engine) = home();
    engine.enable_large_files(1_000).unwrap();
    engine
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::put_file_blob(
                tx,
                &hex_sha256(&small[0]),
                small[0].len() as u64,
                &mut &small[0][..],
            )
        })
        .unwrap();
    damage(&mut engine, &small[0][FILE_PART_BYTES..2 * FILE_PART_BYTES]);
    let mut relay = relay_with(&small);
    relay.blobs = std::mem::take(&mut relay.large_files);
    let client = RelaySyncClient::new(relay);
    fetch(&client, &mut engine).unwrap();
    assert!(read(&engine, &small[0]) == small[0]);

    // It is small enough to check once more before it is used.
    let page = fetch(&client, &mut engine).unwrap();
    damage(&mut engine, &small[0][FILE_PART_BYTES..2 * FILE_PART_BYTES]);
    let applied = client.apply_pull(
        &mut engine,
        &mut Default::default(),
        "ws",
        &page,
        &NoFaults,
        &NoLiveLeases,
        2_000,
    );
    assert!(applied.is_err(), "{applied:?}");
    let page = fetch(&client, &mut engine).unwrap();
    apply(&client, &mut engine, &page, 1);
    assert!(read(&engine, &small[0]) == small[0]);
}

#[test]
fn parts_are_refused_for_anything_but_a_files_own_content() {
    let versions = [film(&[])];
    let sha256 = hex_sha256(&versions[0]);
    for (op_kind, payload) in [
        ("secret.file.put", json!({"ciphertextSha256": sha256})),
        (
            "ydoc.update",
            json!({"updateBlobSha256": sha256, "isBaseState": false}),
        ),
    ] {
        let (_scratch, _path, mut engine) = home();
        let mut relay = relay_with(&versions);
        let page = relay.pages.get_mut(&0).unwrap();
        page.ops.push(envelope("film-peer", 1, op_kind, payload));
        page.next_cursor = 2;
        assign_fixture_relay_sequences(page);
        let client = RelaySyncClient::new(relay);
        let fetched = fetch(&client, &mut engine).map(drop);
        assert!(
            matches!(fetched, Err(RelayError::InvalidResponse)),
            "{op_kind}: {fetched:?}"
        );
        assert!(parts_asked(&client).is_empty());
    }
}

#[test]
fn content_here_in_parts_is_whole_again_for_a_reader_that_needs_that() {
    for length in [9 * FILE_PART_BYTES, 11 * FILE_PART_BYTES] {
        let bytes = film(&[])[..length].to_vec();
        let sha256 = hex_sha256(&bytes);
        let (_scratch, _path, mut engine) = home();
        engine.enable_large_files(1_000).unwrap();
        engine
            .write_with(&NoFaults, |tx| {
                dohc_engine_storage::put_file_blob(tx, &sha256, length as u64, &mut &bytes[..])
            })
            .unwrap();
        let mut relay = relay_with(std::slice::from_ref(&bytes));
        relay.blobs = std::mem::take(&mut relay.large_files);
        let op = &mut relay.pages.get_mut(&0).unwrap().ops[0];
        op.op_kind = "secret.file.put".into();
        op.payload = json!({"ciphertextSha256": sha256});
        let client = RelaySyncClient::new(relay);
        let fetched = fetch(&client, &mut engine).map(drop);
        let in_parts = engine
            .read_with(|conn| is_stored_in_parts(conn, &sha256))
            .unwrap();
        if length < 10 * FILE_PART_BYTES {
            fetched.unwrap();
            assert!(!in_parts);
            assert!(engine.get_binary_blob(&sha256).unwrap() == Some(bytes));
        } else {
            assert!(
                matches!(fetched, Err(RelayError::BlobTooLarge { .. })),
                "{fetched:?}"
            );
            assert!(in_parts);
        }
    }
}

#[test]
fn a_refused_change_does_not_make_a_file_known_elsewhere() {
    let versions = [film(&[]), film(&[]), film(&[])];
    let (_scratch, _path, mut engine) = home();
    let first = RelaySyncClient::new(relay_with(&versions[..1]));
    let page = fetch(&first, &mut engine).unwrap();
    apply(&first, &mut engine, &page, 1);
    // As if this computer had added the film itself, which no server has.
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute("DELETE FROM replication_log", [])
                .map_err(dohc_engine_storage::StorageError::persist_public)
        })
        .unwrap();

    let photo = b"\xff a photo".to_vec();
    let mut relay = relay_with(&versions);
    let mut written = relay.pages[&0].ops[0].payload.clone();
    written["momentId"] = json!("photo");
    written["objectId"] = json!("photo");
    written["payloadAfterBlobSha256"] = json!(hex_sha256(&photo));
    relay.blobs.insert(hex_sha256(&photo), photo);
    let op = &mut relay.pages.get_mut(&1).unwrap().ops[0];
    op.origin_id = "broken-peer".into();
    op.origin_seq = 0;
    op.op_kind = "version.create".into();
    op.payload = json!({
        "versionId": "main", "name": "main", "kind": "main", "createdAtMs": 1_000,
        "forkSnapshots": ["broken", {"objectId": "film"}],
    });
    let op = &mut relay.pages.get_mut(&2).unwrap().ops[0];
    op.origin_id = "photo-peer".into();
    op.origin_seq = 0;
    op.payload = written;

    let client = RelaySyncClient::new(relay);
    let page = fetch(&client, &mut engine).unwrap();
    apply(&client, &mut engine, &page, 1);
    let refused: i64 = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM replication_log WHERE apply_disposition='refused'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    assert_eq!(refused, 1);
    let (files, conflicts) = files_and_conflicts(&engine);
    let files = files.unwrap();
    assert!(files.contains("photo film.mov"), "{files}");
    assert!(!files.contains("film film.mov"), "{files}");
    assert_eq!(conflicts, None);
}

#[test]
fn a_large_file_whose_content_was_here_in_one_row_arrives() {
    let films = [film(&[]), film(&[(3, 1)])];
    // Alone, or with a version that comes in parts.
    for versions in [&films[..1], &films[..]] {
        let sha256 = hex_sha256(&versions[0]);
        let (_scratch, _path, mut engine) = home();
        engine
            .write_with(&NoFaults, |tx| {
                dohc_engine_storage::put_binary_blob(tx, &versions[0])
            })
            .unwrap();
        let client = RelaySyncClient::new(relay_with(versions));
        let page = fetch(&client, &mut engine).unwrap();
        apply(&client, &mut engine, &page, versions.len());
        assert_eq!(
            files_and_conflicts(&engine),
            (Some("film film.mov".into()), None)
        );
        assert!(
            engine
                .read_with(|conn| is_large_file(conn, "ws", "film"))
                .unwrap()
        );
        assert!(engine.get_binary_blob(&sha256).unwrap().as_ref() == Some(&versions[0]));
        if let Some(second) = versions.get(1) {
            assert!(read(&engine, second) == *second);
        }
    }
}

/// Text keeps its limit, so capture would take such a file for a deleted one.
#[test]
fn a_large_file_is_refused_at_a_text_files_name() {
    let versions = [film(&[]), film(&[]), film(&[(3, 1)])];
    for change in ["write", "rename", "version"] {
        let (_scratch, _path, mut engine) = home();
        let mut relay = relay_with(&versions);
        let op = &mut relay.pages.get_mut(&1).unwrap().ops[0];
        op.origin_id = "broken-peer".into();
        op.origin_seq = 0;
        op.payload["momentId"] = json!("broken");
        op.payload["payloadAfterPath"] = json!("film.txt");
        match change {
            "write" => {
                op.payload["objectId"] = json!("other");
                op.payload["path"] = json!("film.txt");
                op.payload["beforePresent"] = json!("absent");
                for side in ["ObjectId", "VersionId", "Path", "ContentKind", "BlobSha256"] {
                    op.payload[format!("before{side}")] = json!(null);
                }
                for side in ["BlobSha256", "Path", "ContentKind"] {
                    op.payload[format!("payloadBefore{side}")] = json!(null);
                }
                for side in ["UpdatedAtMs", "LatestMomentId", "Metadata"] {
                    op.payload[format!("before{side}")] = json!(null);
                }
            }
            "rename" => op.payload["operation"] = json!("rename"),
            _ => {
                op.op_kind = "version.create".into();
                op.payload = json!({
                    "versionId": "draft", "name": "Draft", "kind": "named",
                    "forkVersionId": "main", "forkMomentId": "film-0", "createdAtMs": 2_000,
                    "forkSnapshots": [{
                        "objectId": "film", "objectCreatedAtMs": 1, "path": "film.txt",
                        "contentKind": "binary", "blobSha256": hex_sha256(&versions[0]),
                        "byteLength": versions[0].len(), "updatedAtMs": 2_000,
                        "latestMomentId": "film-0", "metadata": {"origin": "sync"},
                    }],
                });
            }
        }
        // The next change is the film's own, and it still arrives.
        let op = &mut relay.pages.get_mut(&2).unwrap().ops[0];
        op.origin_seq = 1;
        op.payload["beforeLatestMomentId"] = json!("film-0");
        op.payload["beforeUpdatedAtMs"] = json!(2_000);

        let client = RelaySyncClient::new(relay);
        let page = fetch(&client, &mut engine).unwrap();
        apply(&client, &mut engine, &page, 2);
        let refused: Option<String> = engine
            .read_with(|conn| {
                conn.query_row(
                    "SELECT group_concat(reason_message) FROM replication_pending_refusals",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert!(
            refused
                .as_deref()
                .is_some_and(|why| why.contains("name of a text file")),
            "{change}: {refused:?}"
        );
        assert_eq!(
            files_and_conflicts(&engine),
            (Some("film film.mov".into()), None),
            "{change}"
        );
        assert!(read(&engine, &versions[2]) == versions[2]);
    }
}

/// The film as a side of a resolve, at `path_ref`.
fn film_head(object: &str, moment: &str, path_ref: usize) -> crate::conflict_resolve_v1::HeadV1 {
    use crate::conflict_resolve_v1::{HeadContentKindV1, HeadV1, PresentHeadV1};
    HeadV1::Present(PresentHeadV1 {
        path_ref,
        object_id: object.into(),
        latest_moment_id: moment.into(),
        content_kind: HeadContentKindV1::Binary,
        blob_sha256: hex_sha256(&film(&[])),
        byte_length: film(&[]).len() as i64,
        updated_at_ms: 2_000,
    })
}

/// A resolve another computer sent, and the writes that follow it in its log.
fn resolve(
    paths: [&str; 2],
    kept_current: bool,
    [current, incoming, result]: [crate::conflict_resolve_v1::HeadV1; 3],
    effects: &[crate::conflict_resolve_v1::EffectKindV1],
) -> Vec<ReplicationEnvelope> {
    use crate::conflict_resolve_v1::{
        ConflictResolveV1, EffectContextV1, EffectKindV1, EffectV1, MetadataV1, ResolutionV1,
        ResolveChoiceV1,
    };
    let built = crate::conflict_resolve_v1::build_conflict_resolve_v1(ConflictResolveV1 {
        workspace_id: "ws".into(),
        conflict_id: "question".into(),
        chosen_from: if kept_current {
            ResolveChoiceV1::Current
        } else {
            ResolveChoiceV1::Incoming
        },
        resolution: if kept_current {
            ResolutionV1::KeptCurrent
        } else {
            ResolutionV1::AppliedIncoming
        },
        target_version_id: "main".into(),
        source_version_id: "main".into(),
        paths: paths.map(str::to_owned).to_vec(),
        current,
        incoming,
        result,
        effect_context: EffectContextV1 {
            recorded_at_ms: 2_000,
            metadata: MetadataV1 {
                origin: "sync".into(),
                summary: None,
                correlation_id: None,
            },
            author: None,
            current_object_created_at_ms: Some(1),
            result_object_created_at_ms: Some(1),
        },
        effects: effects
            .iter()
            .map(|kind| EffectV1 {
                kind: *kind,
                moment_id: match kind {
                    EffectKindV1::Delete => "resolved-delete".into(),
                    EffectKindV1::Write => "resolved-write".into(),
                },
                payload_sha256: String::new(),
            })
            .collect(),
        lineage_transition: None,
        exported_before: None,
    })
    .unwrap();
    let writes = (1..).zip(built.validated.shadows);
    std::iter::once(envelope("broken-peer", 0, "conflict.resolve", built.value))
        .chain(writes.map(|(seq, write)| envelope("broken-peer", seq, "moment.append", write)))
        .collect()
}

fn refusals(engine: &EngineStore) -> Option<String> {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT group_concat(reason_message) FROM replication_pending_refusals",
                [],
                |row| row.get(0),
            )
        })
        .unwrap()
}

/// Such a resolve has no write of its own to refuse.
#[test]
fn a_resolve_that_keeps_a_large_file_at_a_text_files_name_is_refused() {
    let versions = [film(&[]), film(&[])];
    // The version it keeps is not here, or came here under another name.
    for kept in ["film-text", "film-0"] {
        let (_scratch, _path, mut engine) = home();
        let mut relay = relay_with(&versions);
        let page = relay.pages.get_mut(&1).unwrap();
        page.ops = resolve(
            ["film.txt", "film.mov"],
            true,
            [
                film_head("film", kept, 0),
                film_head("film", "film-0", 1),
                film_head("film", kept, 0),
            ],
            &[],
        );
        assign_fixture_relay_sequences(page);
        let client = RelaySyncClient::new(relay);
        let page = fetch(&client, &mut engine).unwrap();
        apply(&client, &mut engine, &page, 1);
        let why = refusals(&engine);
        assert_eq!(
            why.as_deref(),
            Some("a large file cannot take the name of a text file"),
            "{kept}"
        );
        assert_eq!(
            files_and_conflicts(&engine),
            (Some("film film.mov".into()), None),
            "{kept}"
        );
    }
}

/// The writes of a refused resolve come after it, and count as applied.
#[test]
fn a_refused_resolves_writes_leave_a_large_file_alone() {
    use crate::conflict_resolve_v1::EffectKindV1::{Delete, Write};
    let versions = [film(&[]), film(&[])];
    // The resolve is about another file, or claims to be about this one.
    for object in ["other", "film"] {
        let (_scratch, _path, mut engine) = home();
        let first = RelaySyncClient::new(relay_with(&versions[..1]));
        let page = fetch(&first, &mut engine).unwrap();
        apply(&first, &mut engine, &page, 1);
        // As if this computer had added the film itself, which no server has.
        engine
            .write_with(&NoFaults, |tx| {
                tx.execute("DELETE FROM replication_log", [])
                    .map_err(dohc_engine_storage::StorageError::persist_public)
            })
            .unwrap();

        let mut relay = relay_with(&versions);
        let mut photo_added = relay.pages[&0].ops[0].clone();
        let page = relay.pages.get_mut(&1).unwrap();
        page.ops = resolve(
            ["other.mov", "film.mov/name.txt"],
            false,
            [
                film_head(object, "other-0", 0),
                film_head("peer", "peer-0", 1),
                film_head(object, "resolved-write", 1),
            ],
            &[Delete, Write],
        );
        page.next_cursor = 4;
        assign_fixture_relay_sequences(page);
        let client = RelaySyncClient::new(relay);
        let page = fetch(&client, &mut engine).unwrap();
        apply(&client, &mut engine, &page, 2);
        assert!(refusals(&engine).is_some(), "{object}");
        assert_eq!(
            files_and_conflicts(&engine),
            (Some("film film.mov".into()), None),
            "{object}"
        );

        // No other device knows the film yet, so it gives way to a photo.
        let photo = b"\xff a photo".to_vec();
        photo_added.origin_id = "photo-peer".into();
        photo_added.payload["momentId"] = json!("photo");
        photo_added.payload["objectId"] = json!("photo");
        photo_added.payload["payloadAfterBlobSha256"] = json!(hex_sha256(&photo));
        engine
            .write_with(&NoFaults, |tx| {
                dohc_engine_storage::put_binary_blob(tx, &photo)
            })
            .unwrap();
        let applied = apply_replication_envelope(
            &mut engine,
            &mut Default::default(),
            &photo_added,
            &NoFaults,
            &NoLiveLeases,
        )
        .unwrap();
        assert!(
            matches!(applied.primary, ApplyDisposition::Applied(_)),
            "{applied:?}"
        );
        let (files, conflicts) = files_and_conflicts(&engine);
        let files = files.unwrap();
        assert!(files.contains("photo film.mov"), "{object}: {files}");
        assert!(
            files.contains("film film (this computer).mov"),
            "{object}: {files}"
        );
        assert_eq!(conflicts, None, "{object}");
    }
}
