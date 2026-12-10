use super::*;
use dohc_engine_collab::Ydoc;

fn open_passive_store() -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let scratch = ScratchDir::new().unwrap();
    let path = engine_db_path(&scratch).unwrap();
    let store = EngineStore::open_passive(&path, 1, None, None).unwrap();
    (scratch, path, store)
}

fn replica(store: &mut EngineStore) {
    adopt_join_identity(
        store,
        "ws",
        "relay-private",
        "epoch-1",
        "stream-1",
        1,
        &NoFaults,
    )
    .unwrap();
}

fn update(
    origin_seq: i64,
    object: &str,
    bytes: &[u8],
    claim: &str,
    base: bool,
) -> ReplicationEnvelope {
    envelope(
        "owner",
        origin_seq,
        "ydoc.update",
        json!({
            "versionId":"main", "objectId":object, "path":format!("{object}.txt"),
            "contentKind":"plaintext", "updateBlobSha256":dohc_engine_storage::hex_sha256(bytes),
            "lineageClaimId":claim, "isBaseState":base
        }),
    )
}

fn page(ops: Vec<ReplicationEnvelope>, cursor: i64, more: bool) -> PullResponse {
    PullResponse {
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops,
        next_cursor: cursor,
        has_more: more,
    }
}

fn pull(client: &RelaySyncClient<PagedRelay>, store: &mut EngineStore, cache: &mut WriterDocCache) {
    let result = client
        .pull_chat_workspace(store, cache, "ws", &NoFaults, &NoLiveLeases, 3000)
        .unwrap();
    let SyncPassOutcome::Complete {
        refused,
        pending_cursor: Some(cursor),
        ..
    } = result
    else {
        panic!("{result:?}")
    };
    assert_eq!(refused, 0);
    client
        .commit_pull_cursor(store, "ws", &cursor, &NoFaults, &NoLiveLeases, 3000)
        .unwrap();
}

fn head(store: &EngineStore, object: &str) -> String {
    if store.is_passive() {
        store
            .read_with(|conn| -> rusqlite::Result<()> {
                let local: i64 = conn
                    .query_row(
                        "SELECT COUNT(*) FROM replication_log WHERE imported=0",
                        [],
                        |row| row.get(0),
                    )
                    .unwrap();
                let jobs: i64 = conn
                    .query_row("SELECT COUNT(*) FROM materialization_jobs", [], |row| {
                        row.get(0)
                    })
                    .unwrap();
                assert_eq!((local, jobs), (0, 0));
                for table in [
                    "link_pending",
                    "link_aliases",
                    "link_index_state",
                    "link_sources",
                    "links",
                ] {
                    let count: i64 = conn
                        .query_row(&format!("SELECT count(*) FROM {table}"), [], |row| {
                            row.get(0)
                        })
                        .unwrap();
                    assert_eq!(count, 0, "passive replication originated {table}");
                }
                Ok(())
            })
            .unwrap();
    }

    store.read_with(|conn| conn.query_row(
        "SELECT b.text FROM snapshots s JOIN blobs b ON b.sha256=s.blob_sha256 WHERE s.workspace_id='ws' AND s.version_id='main' AND s.object_id=?1",
        [object], |row| row.get(0))).unwrap()
}

#[test]
fn passive_store_restarts_mid_history_across_a_secret_page() {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    let (scratch, path, mut store) = open_passive_store();
    replica(&mut store);
    let doc = Ydoc::wire();
    doc.plaintext_insert(0, "base");
    let base = doc.encode_full_state();
    let claim = dohc_engine_storage::hex_sha256(&base);
    let delta = doc.plaintext_insert(0, "after ");
    let cipher = b"sealed ciphertext without any key".to_vec();
    let secret = envelope(
        "owner",
        2,
        "secret.file.put",
        json!({
            "versionId":"main", "path":".env", "metadata":{"origin":"sync"},
            "ivBase64":STANDARD.encode([0u8; SECRET_IV_BYTES]),
            "authTagBase64":STANDARD.encode([0u8; SECRET_TAG_BYTES]),
            "ciphertextSha256":dohc_engine_storage::hex_sha256(&cipher), "byteLength":cipher.len()
        }),
    );
    let mut pages = vec![(
        0,
        page(
            vec![
                envelope("owner", 0, "workspace.init", json!({})),
                update(1, "note", &base, &claim, true),
            ],
            2,
            true,
        ),
    )];
    for index in 0..crate::model::MAX_PULL_PAGES_PER_PASS - 1 {
        let cursor = 2 + index as i64;
        pages.push((
            cursor,
            page(
                vec![envelope(
                    "padding",
                    index as i64,
                    "workspace.init",
                    json!({}),
                )],
                cursor + 1,
                true,
            ),
        ));
    }
    let secret_cursor = 1 + crate::model::MAX_PULL_PAGES_PER_PASS as i64;
    pages.extend([
        (
            secret_cursor,
            page(
                vec![secret, update(3, "note", &delta, &claim, false)],
                secret_cursor + 2,
                false,
            ),
        ),
        (secret_cursor + 2, page(vec![], secret_cursor + 2, false)),
    ]);
    let mut relay = PagedRelay::new(pages);
    relay.blobs = [base, delta, cipher]
        .into_iter()
        .map(|bytes| (dohc_engine_storage::hex_sha256(&bytes), bytes))
        .collect();
    let client = RelaySyncClient::new(relay);
    pull(&client, &mut store, &mut WriterDocCache::new());
    assert_eq!(head(&store, "note"), "base");
    assert_eq!(
        read_relay_cursor(&store, "ws").unwrap().unwrap().cursor,
        secret_cursor
    );
    drop(store);
    let mut store = EngineStore::open_passive(&path, 3001, None, None).unwrap();
    pull(&client, &mut store, &mut WriterDocCache::new());
    assert_eq!(head(&store, "note"), "after base");
    assert_eq!(
        read_relay_cursor(&store, "ws").unwrap().unwrap().cursor,
        secret_cursor + 2
    );
    let secrets: i64 = store
        .read_with(|conn| conn.query_row("SELECT COUNT(*) FROM secret_files", [], |row| row.get(0)))
        .unwrap();
    assert_eq!(secrets, 1);
    pull(&client, &mut store, &mut WriterDocCache::new());
    assert!(client.transport().pushes.lock().unwrap().is_empty());
    assert!(!scratch.path().join("note.txt").exists());
    assert!(!scratch.path().join(".env").exists());
}

#[test]
fn passive_apply_advances_the_log_frontier_and_never_hosts() {
    let (_scratch, _path, mut store) = open_passive_store();
    replica(&mut store);
    let frontier = |store: &EngineStore| {
        store
            .read_with(|conn| dohc_engine_storage::replica::read_frontiers(conn, "ws"))
            .unwrap()
    };
    let mut init = envelope("owner", 0, "workspace.init", json!({}));
    for (relay_seq, disposition) in [(5, "applied"), (8, "redelivered")] {
        init.relay_seq = Some(relay_seq);
        let result = apply_replication_envelope(
            &mut store,
            &mut WriterDocCache::new(),
            &init,
            &NoFaults,
            &NoLiveLeases,
        )
        .unwrap();
        match disposition {
            "applied" => assert!(matches!(result.primary, ApplyDisposition::Applied(_))),
            _ => assert!(matches!(result.primary, ApplyDisposition::Skipped)),
        }
        assert_eq!(frontier(&store).log_cursor, relay_seq, "{disposition}");
    }
    assert!(matches!(
        create_hosted_replica(&mut store, "ws", "service-host:a", "epoch-1", "stream-1", 1, &NoFaults),
        Err(SyncError::InvalidInput { reason }) if reason == PASSIVE_STORE_CANNOT_HOST
    ));
    assert!(!is_hosted_replica(&store, "ws").unwrap());
}

#[test]
fn passive_store_refuses_claim_and_push_before_transport() {
    let (_scratch, _path, mut store) = open_passive_store();
    replica(&mut store);
    assert!(
        create_claim_identity(
            &mut store, "ws", "other", "epoch-1", "stream-1", 1, &NoFaults
        )
        .is_err()
    );
    let client = RelaySyncClient::new(PagedRelay::new([]));
    assert!(
        client
            .push_workspace(&mut store, "ws", &NoFaults, &NoLiveLeases, 3000, usize::MAX)
            .is_err()
    );
    assert!(client.transport().pushes.lock().unwrap().is_empty());
    assert!(
        journal_local_replication_op(
            &mut store,
            "ws",
            "relay-private",
            "epoch-1",
            "stream-1",
            "workspace.init",
            &json!({}),
            1,
            &NoFaults
        )
        .is_err()
    );
}
