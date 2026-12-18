use super::*;
use dohc_engine_storage::StorageError;
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use rusqlite::params;

fn fixture(coordinates: usize) -> (ScratchDir, std::path::PathBuf, EngineStore) {
    fixture_with_mode(coordinates, false)
}

fn fixture_with_mode(
    coordinates: usize,
    passive: bool,
) -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let scratch = ScratchDir::new().unwrap();
    let path = engine_db_path(&scratch).unwrap();
    let mut store = if passive {
        EngineStore::open_passive(&path, 1_000, None, None).unwrap()
    } else {
        EngineStore::open(&path, 1_000).unwrap()
    };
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

fn operation() -> RelayOperation {
    RelayOperation::FetchPull {
        workspace_id: "ws".into(),
        settle_repairs: false,
    }
}

fn prepared_step(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    transport: DeferredRelayTransport,
    operation: RelayOperation,
    leases: &LeaseRegistry,
    claims: &ClaimAnnouncer,
    registrations: &mut crate::actor::live_application::Registry,
) -> Result<RelayOperationOutcome, RuntimeError> {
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

#[derive(Default)]
struct Relay {
    lookups: usize,
    pulls: usize,
    deferred: bool,
}

impl Relay {
    fn answer(&mut self, request: &RelayIoRequest) -> RelayIoResponse {
        match request {
            RelayIoRequest::Pull(_) => {
                self.pulls += 1;
                RelayIoResponse::Pull(PullResponse {
                    work_references: Vec::new(),
                    next_reference_after: None,
                    reference_has_more: false,
                    ops: Vec::new(),
                    next_cursor: 0,
                    has_more: false,
                })
            }
            RelayIoRequest::LookupCoordinates(requests) => {
                assert!(requests.len() <= 256);
                self.lookups += requests.len();
                RelayIoResponse::LookupCoordinates(
                    requests
                        .iter()
                        .map(|request| self.coordinate(request))
                        .collect(),
                )
            }
            other => panic!("unexpected repair request: {other:?}"),
        }
    }

    fn coordinate(&self, request: &LogCoordinateRequest) -> LogCoordinateResponse {
        if !self.deferred {
            return LogCoordinateResponse::Absent;
        }
        let object = format!("doc-{:05}", request.origin_seq);
        let claim =
            dohc_engine_storage::hex_sha256(&dohc_engine_collab::Ydoc::wire().encode_full_state());
        LogCoordinateResponse::Present(dohc_engine_sync::ReplicationEnvelope {
            workspace_id: request.workspace_id.clone(),
            origin_id: request.origin_id.clone(),
            origin_seq: request.origin_seq,
            op_kind: "ydoc.update".into(),
            recorded_at_ms: 1_000,
            relay_seq: Some(request.origin_seq + 1),
            settlement_admission: None,
            admitted_author_snapshot: None,
            payload: serde_json::json!({"versionId":"main", "objectId":object,
                "path":format!("{object}.md"), "contentKind":"plaintext",
                "lineageClaimId":claim, "updateBlobSha256":claim, "isBaseState":false}),
        })
    }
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

fn finish(store: &mut EngineStore, relay: &mut Relay) -> usize {
    let transport = DeferredRelayTransport::default();
    let mut cache = WriterDocCache::new();
    let mut reruns = 0;
    loop {
        match prepared_step(
            store,
            &mut cache,
            transport.clone(),
            operation(),
            &LeaseRegistry::default(),
            &ClaimAnnouncer::default(),
            &mut crate::actor::live_application::Registry::default(),
        ) {
            Ok(RelayOperationOutcome::Sync(SyncPassOutcome::Complete { .. })) => {
                if remaining(store) == 0 {
                    break;
                }
            }
            Err(RuntimeError::Relay(RelayError::Local(reason))) if reason == RELAY_IO_PENDING => {
                let request = transport.take_pending().unwrap();
                if !matches!(request, RelayIoRequest::Pull(_)) {
                    reruns += 1;
                }
                let response = relay.answer(&request);
                transport.complete(request, Ok(response));
            }
            other => panic!("repair failed: {other:?}"),
        }
    }
    assert_eq!(remaining(store), 0);
    reruns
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
        match prepared_step(
            &mut store,
            &mut cache,
            transport.clone(),
            operation(),
            &LeaseRegistry::default(),
            &ClaimAnnouncer::default(),
            &mut crate::actor::live_application::Registry::default(),
        ) {
            Ok(_) => break,
            Err(RuntimeError::Relay(RelayError::Local(reason))) if reason == RELAY_IO_PENDING => {
                let request = transport.take_pending().unwrap();
                let response = match &request {
                    RelayIoRequest::Pull(_) => Relay::default().answer(&request),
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

#[test]
#[ignore = "manual base repair benchmark; run alone with --ignored --nocapture"]
fn base_repair_deferred_benchmark() {
    for coordinates in [50, 500, 2_000] {
        let mut samples = Vec::new();
        let mut reruns = Vec::new();
        let mut requests = Vec::new();
        for sample in 0..=5 {
            let (_scratch, _path, mut store) = fixture(coordinates);
            let mut relay = Relay::default();
            let start = std::time::Instant::now();
            let passes = finish(&mut store, &mut relay);
            let elapsed = start.elapsed().as_micros();
            assert_eq!(relay.lookups, coordinates);
            if sample > 0 {
                samples.push(elapsed);
                reruns.push(passes);
                requests.push(relay.pulls + relay.lookups);
            }
        }
        let mut sorted = samples.clone();
        sorted.sort_unstable();
        println!(
            "{}",
            serde_json::json!({"benchmark":"base_repair_deferred", "coordinates":coordinates,
            "samples_us":samples, "median_us":sorted[2], "repair_reruns":reruns, "relay_requests":requests,
            "transport":"deferred bridge with immediate in-process Absent replies; empty pull page", "build":"debug"})
        );
    }
}

fn lookup_requests(count: i64) -> Vec<LogCoordinateRequest> {
    (0..count)
        .map(|origin_seq| LogCoordinateRequest {
            workspace_id: "ws".into(),
            replication_epoch: "epoch".into(),
            stream_identity: "stream".into(),
            origin_id: "peer".into(),
            origin_seq,
        })
        .collect()
}

#[test]
#[ignore = "manual HTTP coordinate benchmark; run alone with --ignored --nocapture"]
fn base_repair_coordinate_http_batch_benchmark() {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    for coordinates in [50_usize, 500, 2_000] {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = std::thread::spawn(move || {
            for _ in 0..coordinates * 6 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut bytes = [0; 4096];
                while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                    let read = stream.read(&mut bytes).unwrap();
                    assert_ne!(read, 0);
                    request.extend_from_slice(&bytes[..read]);
                }
                let body = r#"{"status":"absent"}"#;
                write!(stream,
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).unwrap();
                stream.flush().unwrap();
            }
        });
        let transport = Arc::new(
            HttpRelayTransport::new_insecure_loopback_for_tests(
                format!("http://{address}"),
                "token",
            )
            .unwrap(),
        );
        let requests = lookup_requests(coordinates as i64);
        let mut samples = Vec::new();
        for sample in 0..=5 {
            let started = std::time::Instant::now();
            for chunk in requests.chunks(MAX_BASE_REPAIR_LOOKUPS) {
                let result = runtime
                    .block_on(execute_http_request(
                        Arc::clone(&transport),
                        RelayIoRequest::LookupCoordinates(chunk.to_vec()),
                        CancellationToken::new(),
                    ))
                    .unwrap();
                assert!(matches!(result, RelayIoResponse::LookupCoordinates(replies)
                    if replies == vec![LogCoordinateResponse::Absent; chunk.len()]));
            }
            if sample > 0 {
                samples.push(started.elapsed().as_micros());
            }
        }
        server.join().unwrap();
        let mut sorted = samples.clone();
        sorted.sort_unstable();
        println!(
            "{}",
            serde_json::json!({"benchmark":"base_repair_coordinate_http", "coordinates":coordinates,
                "samples_us":samples, "median_us":sorted[2], "lookup_rounds":coordinates.div_ceil(MAX_BASE_REPAIR_LOOKUPS),
                "relay_requests":coordinates, "transport":"immediate loopback HTTP Absent replies; no pull/store", "build":"debug"})
        );
    }
}

#[test]
fn passive_store_base_repair_never_posts_a_confirmation() {
    let (_scratch, _path, mut store) = fixture_with_mode(1, true);
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE sync_identity SET origin_id='peer' WHERE workspace_id='ws'",
                [],
            )
            .map_err(StorageError::persist_public)
        })
        .unwrap();
    let mut cache = WriterDocCache::new();
    let transport = DeferredRelayTransport::default();
    let mut relay = Relay::default();
    for _ in 0..8 {
        match prepared_step(
            &mut store,
            &mut cache,
            transport.clone(),
            operation(),
            &LeaseRegistry::default(),
            &ClaimAnnouncer::default(),
            &mut crate::actor::live_application::Registry::default(),
        ) {
            Ok(RelayOperationOutcome::Sync(SyncPassOutcome::Complete { .. })) => {
                assert_eq!(remaining(&store), 0);
                assert_eq!(relay.lookups, 1);
                return;
            }
            Err(RuntimeError::Relay(RelayError::Local(reason))) if reason == RELAY_IO_PENDING => {
                let request = transport.take_pending().unwrap();
                let response = relay.answer(&request);
                transport.complete(request, Ok(response));
            }
            other => panic!("{other:?}"),
        }
    }
    panic!("base repair did not finish");
}
