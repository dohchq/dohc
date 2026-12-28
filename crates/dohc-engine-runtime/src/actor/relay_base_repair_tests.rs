use super::*;
use dohc_engine_storage::StorageError;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use rusqlite::params;

fn fixture(coordinates: usize) -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let scratch = ScratchDir::new().unwrap();
    let path = engine_db_path(&scratch).unwrap();
    let mut store = EngineStore::open(&path, 1_000).unwrap();
    dohc_engine_domain::VersionedTextStore::new(&mut store)
        .ensure_main_version("ws", "main", 1_000, &NoFaults)
        .unwrap();
    adopt_join_identity(
        &mut store, "ws", "local", "epoch", "stream", 1_000, &NoFaults,
    )
    .unwrap();
    let claim =
        dohc_engine_storage::hex_sha256(&dohc_engine_collab::Ydoc::wire().encode_full_state());
    store
        .put_binary_blob(&dohc_engine_collab::Ydoc::wire().encode_full_state())
        .unwrap();
    store.write_with(&NoFaults, |tx| {
        for index in 0..coordinates {
            let object = format!("doc-{index:05}");
            let payload = serde_json::json!({"versionId":"main", "objectId":object,
                "path":format!("{object}.md"), "contentKind":"plaintext",
                "lineageClaimId":claim, "updateBlobSha256":claim, "isBaseState":true});
            tx.execute("INSERT INTO file_objects (workspace_id,object_id,created_at_ms) VALUES ('ws',?1,1000)", [&object]).map_err(StorageError::persist_public)?;
            tx.execute("INSERT INTO ydoc_docs (workspace_id,version_id,object_id,content_kind,regime,updated_at_ms,path,lineage_claim_status,lineage_claim_id) VALUES ('ws','main',?1,'plaintext','replicated',1000,?2,'exact',?3)", params![object,format!("{object}.md"),claim]).map_err(StorageError::persist_public)?;
            tx.execute("INSERT INTO replication_log (workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported,apply_disposition) VALUES ('ws','peer',?1,'ydoc.update',?2,1000,1,'applied')",params![index as i64,payload.to_string()]).map_err(StorageError::persist_public)?;
            tx.execute("INSERT INTO ydoc_base_relay_candidates (workspace_id,version_id,object_id,lineage_claim_id,origin_id,origin_seq) VALUES ('ws','main',?1,?2,'peer',?3)",params![object,claim,index as i64]).map_err(StorageError::persist_public)?;
        }
        Ok::<_, StorageError>(())
    }).unwrap();
    (scratch, path, store)
}

fn prepared_step(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    transport: DeferredRelayTransport,
) -> Result<RelayOperationOutcome, RuntimeError> {
    let leases = &LeaseRegistry::default();
    let claims = &ClaimAnnouncer::default();
    let registrations = &mut crate::actor::live_application::Registry::default();
    let operation = RelayOperation::FetchPull {
        workspace_id: "ws".into(),
        settle_repairs: false,
    };
    let fetched = execute_relay_operation(
        store,
        cache,
        transport,
        operation,
        leases,
        claims,
        registrations,
    )?;
    let RelayOperationOutcome::PullFetched(page) = fetched else {
        return Ok(fetched);
    };
    let offline = DeferredRelayTransport::default();
    let result = execute_relay_operation(
        store,
        cache,
        offline.clone(),
        RelayOperation::ApplyPull {
            workspace_id: "ws".into(),
            page,
            now_ms: 1_200,
        },
        leases,
        claims,
        registrations,
    );
    assert!(
        offline.take_pending().is_none(),
        "apply must not request repairs"
    );
    result
}

fn empty_pull() -> RelayIoResponse {
    RelayIoResponse::Pull(PullResponse {
        work_references: Vec::new(),
        next_reference_after: None,
        reference_has_more: false,
        ops: Vec::new(),
        next_cursor: 0,
        has_more: false,
    })
}

fn remaining(store: &EngineStore) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT (SELECT COUNT(*) FROM ydoc_base_relay_candidates) +
                    (SELECT COUNT(*) FROM ydoc_deferred_updates WHERE relay_seq IS NULL)",
                [],
                |row| row.get(0),
            )
        })
        .unwrap()
}

fn one_group(store: &mut EngineStore) {
    store.write_with(&NoFaults, |tx| {
        tx.execute("UPDATE ydoc_base_relay_candidates SET object_id='doc-00000'", []).map_err(StorageError::persist_public)?;
        tx.execute("UPDATE replication_log SET payload_json=json_set(payload_json,'$.objectId','doc-00000','$.path','doc-00000.md')", []).map_err(StorageError::persist_public)?;
        Ok::<_, StorageError>(())
    }).unwrap();
}

#[test]
fn base_repair_group_wider_than_a_batch_commits_whole_and_chooses_lowest_sequence() {
    let (_scratch, _path, mut store) = fixture(300);
    one_group(&mut store);
    let payload: serde_json::Value = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT payload_json FROM replication_log LIMIT 1",
                [],
                |row| row.get::<_, String>(0),
            )
        })
        .map(|json| serde_json::from_str(&json).unwrap())
        .unwrap();
    let transport = DeferredRelayTransport::default();
    let mut cache = WriterDocCache::new();
    let mut answered = 0;
    loop {
        match prepared_step(&mut store, &mut cache, transport.clone()) {
            Ok(_) => break,
            Err(RuntimeError::Relay(RelayError::Local(reason))) if reason == RELAY_IO_PENDING => {
                let request = transport.take_pending().unwrap();
                let response = match &request {
                    RelayIoRequest::Pull(_) => empty_pull(),
                    RelayIoRequest::LookupCoordinates(coordinates) => {
                        assert_eq!(
                            remaining(&store),
                            300,
                            "no candidate in a partial group may commit"
                        );
                        answered += coordinates.len();
                        RelayIoResponse::LookupCoordinates(
                            coordinates
                                .iter()
                                .map(|coordinate| {
                                    LogCoordinateResponse::Present(
                                        dohc_engine_sync::ReplicationEnvelope {
                                            workspace_id: "ws".into(),
                                            origin_id: coordinate.origin_id.clone(),
                                            origin_seq: coordinate.origin_seq,
                                            op_kind: "ydoc.update".into(),
                                            payload: payload.clone(),
                                            recorded_at_ms: 1_000,
                                            relay_seq: Some(300 - coordinate.origin_seq),
                                            settlement_admission: None,
                                            admitted_author_snapshot: None,
                                        },
                                    )
                                })
                                .collect(),
                        )
                    }
                    other => panic!("unexpected repair request: {other:?}"),
                };
                transport.complete(request, Ok(response));
            }
            other => panic!("repair failed: {other:?}"),
        }
    }
    assert_eq!(answered, 300);
    assert_eq!(remaining(&store), 0);
    let seq: Option<i64> = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT base_relay_seq FROM ydoc_docs WHERE object_id='doc-00000'",
                [],
                |row| row.get(0),
            )
        })
        .unwrap();
    assert_eq!(seq, Some(1), "the minimum is in the second batch");
}
