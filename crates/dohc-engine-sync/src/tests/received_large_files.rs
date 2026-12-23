//! Files over the ordinary limit, which a relay holds in parts.
use super::*;
use dohc_engine_storage::{FILE_PART_BYTES, hex_sha256, is_large_file, is_stored_in_parts};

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
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE file_parts SET bytes=zeroblob(length(bytes)) WHERE sha256=?1",
                [hex_sha256(
                    &versions[0][7 * FILE_PART_BYTES..8 * FILE_PART_BYTES],
                )],
            )
            .map_err(dohc_engine_storage::StorageError::persist_public)
        })
        .unwrap();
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

#[test]
fn a_file_that_synced_keeps_its_name_when_another_file_wants_it() {
    let versions = [film(&[]), film(&[])];
    let (_scratch, _path, mut engine) = home();
    let mut relay = relay_with(&versions);
    let photo = b"\xff a photo".to_vec();
    let mut op = relay.pages[&0].ops[0].clone();
    op.origin_id = "photo-peer".into();
    op.relay_seq = relay.pages[&1].ops[0].relay_seq;
    op.payload["momentId"] = json!("photo");
    op.payload["objectId"] = json!("photo");
    op.payload["payloadAfterBlobSha256"] = json!(hex_sha256(&photo));
    relay.pages.get_mut(&1).unwrap().ops[0] = op;
    relay.blobs.insert(hex_sha256(&photo), photo);

    let client = RelaySyncClient::new(relay);
    let page = fetch(&client, &mut engine).unwrap();
    apply(&client, &mut engine, &page, 2);
    let (names, asked): (String, String) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT (SELECT group_concat(object_id||' '||path) FROM path_aliases), \
                 (SELECT group_concat(current_object_id||' '||incoming_object_id) \
                  FROM conflicts WHERE status='open')",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .unwrap();
    assert_eq!((&*names, &*asked), ("film film.mov", "film photo"));
    assert!(read(&engine, &versions[0]) == versions[0]);
}
