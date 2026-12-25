use super::*;
use crate::WorkspaceSupervisor;
use dohc_engine_domain::{VersionedTextStore, WriteBinary};
use dohc_engine_storage::{StorageError, hex_sha256};
use dohc_engine_sync::{ReplicationEnvelope, journal_moment_append_in_tx, read_pushed_seq};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use std::collections::{BTreeMap, BTreeSet};

#[path = "relay_cache_tests.rs"]
pub(super) mod cache_tests;

#[path = "relay_push_retention_tests.rs"]
mod retention_tests;

#[path = "relay_slow_upload_tests.rs"]
mod slow_upload_tests;

const WORKSPACE: &str = "ws";
const ORIGIN: &str = "local";
const PREFIX_OPS: usize = dohc_engine_sync::MAX_PUSH_OPS_PER_BATCH;

fn fixture_with_files(files: usize) -> (ScratchDir, std::path::PathBuf, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch workspace");
    let path = engine_db_path(&scratch).expect("engine path");
    let mut store = EngineStore::open(&path, 1_000).expect("open store");
    VersionedTextStore::new(&mut store)
        .ensure_main_version(WORKSPACE, "main", 1_000, &NoFaults)
        .expect("main version");
    adopt_join_identity(
        &mut store, WORKSPACE, ORIGIN, "epoch", "stream", 1_000, &NoFaults,
    )
    .expect("adopt confirmed identity");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO sync_relay_push_state (workspace_id,origin_id,pushed_seq) \
                 VALUES (?1,?2,-1)",
                [WORKSPACE, ORIGIN],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("enrolled workspace");
    for index in 0..files {
        append_file(&mut store, index);
    }
    assert_eq!(read_pushed_seq(&store, WORKSPACE, ORIGIN).unwrap(), -1);
    (scratch, path, store)
}

fn append_file(store: &mut EngineStore, index: usize) {
    append_file_as(store, index, &format!("moment-{index}"));
}

fn append_file_as(store: &mut EngineStore, index: usize, moment_id: &str) {
    append_file_bytes(
        store,
        index,
        moment_id,
        format!("binary content {index}").into_bytes(),
    );
}

fn append_file_bytes(store: &mut EngineStore, index: usize, moment_id: &str, bytes: Vec<u8>) {
    VersionedTextStore::new(store)
        .write_binary(
            &WriteBinary {
                workspace_id: WORKSPACE.to_owned(),
                version_id: "main".to_owned(),
                object_id: format!("object-{index}"),
                path: format!("files/{index}.bin"),
                bytes,
                moment_id: moment_id.to_owned(),
                metadata_origin: "api".to_owned(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms: 1_100 + index as i64,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("write content-bearing moment");
    store
        .write_with(&NoFaults, |tx| {
            journal_moment_append_in_tx(tx, WORKSPACE, moment_id)
        })
        .expect("journal moment");
}

fn push_operation() -> RelayOperation {
    RelayOperation::Push {
        workspace_id: WORKSPACE.to_owned(),
        now_ms: 2_000,
        max_read_bytes: 8 * 1024 * 1024,
    }
}

#[derive(Default)]
struct Relay {
    blobs: BTreeSet<String>,
    uploads: BTreeMap<String, usize>,
    ops: BTreeMap<i64, ReplicationEnvelope>,
    inventories: usize,
}

impl Relay {
    fn answer(&mut self, request: &RelayIoRequest) -> RelayIoResponse {
        match request {
            RelayIoRequest::UploadBlobs(requests) => {
                assert!((2..=dohc_engine_sync::MAX_BLOB_UPLOAD_BATCH).contains(&requests.len()));
                for request in requests {
                    self.answer(&RelayIoRequest::UploadBlob(request.clone()));
                }
                RelayIoResponse::UploadBlob
            }
            RelayIoRequest::BlobsHave(request) => {
                assert!(request.sha256s.len() <= PREFIX_OPS);
                self.inventories += 1;
                RelayIoResponse::BlobsHave(BlobHaveResponse {
                    missing: request
                        .sha256s
                        .iter()
                        .filter(|sha| !self.blobs.contains(*sha))
                        .cloned()
                        .collect(),
                })
            }
            RelayIoRequest::UploadBlob(request) => {
                assert_eq!(hex_sha256(&request.bytes), request.sha256);
                *self.uploads.entry(request.sha256.clone()).or_default() += 1;
                assert!(self.blobs.insert(request.sha256.clone()), "upload repeated");
                RelayIoResponse::UploadBlob
            }
            RelayIoRequest::Push(request) => {
                assert_eq!(request.origin_id, ORIGIN);
                assert!(!request.ops.is_empty());
                assert!(request.ops.len() <= PREFIX_OPS);
                let mut inserted = 0;
                for op in &request.ops {
                    assert_eq!(op.origin_id, ORIGIN);
                    assert!(op.origin_seq > request.after_seq);
                    assert!(
                        self.blobs
                            .contains(op.payload["payloadAfterBlobSha256"].as_str().unwrap())
                    );
                    if let Some(previous) = self.ops.get(&op.origin_seq) {
                        assert_eq!(previous, op, "retry changed an immutable coordinate");
                    } else {
                        assert_eq!(op.origin_seq, self.ops.len() as i64);
                        self.ops.insert(op.origin_seq, op.clone());
                        inserted += 1;
                    }
                }
                let skipped = request.ops.len() - inserted;
                RelayIoResponse::Push(PushResponse {
                    registered_references: Vec::new(),
                    settlement_refusals: Vec::new(),
                    hosted_refusals: Vec::new(),
                    accepted: request.ops.len(),
                    inserted,
                    skipped,
                    current_max_origin_seq: *self.ops.last_key_value().unwrap().0,
                })
            }
            other => panic!("unexpected push request: {other:?}"),
        }
    }
}

fn step(
    store: &mut EngineStore,
    cache: &mut WriterDocCache,
    transport: &DeferredRelayTransport,
) -> Option<(usize, bool)> {
    match execute_relay_operation(
        store,
        cache,
        transport.clone(),
        push_operation(),
        &LeaseRegistry::default(),
        &ClaimAnnouncer::default(),
        &mut crate::actor::live_application::Registry::default(),
    ) {
        Err(RuntimeError::Relay(RelayError::Local(reason))) if reason == RELAY_IO_PENDING => None,
        Ok(mut outcome) => {
            transport.apply_progress(&mut outcome);
            let RelayOperationOutcome::Sync(SyncPassOutcome::Complete {
                pushed,
                has_more,
                owner_admission_pending,
                ..
            }) = outcome
            else {
                panic!("unexpected push outcome: {outcome:?}");
            };
            assert!(owner_admission_pending.is_empty());
            Some((pushed, has_more))
        }
        other => panic!("unexpected bridge result: {other:?}"),
    }
}

fn pump_pass(store: &mut EngineStore, relay: &mut Relay) -> (usize, bool) {
    let transport = DeferredRelayTransport::default();
    let mut cache = WriterDocCache::new();
    for _ in 0..1_000 {
        if let Some(outcome) = step(store, &mut cache, &transport) {
            assert!(transport.take_pending().is_none());
            return outcome;
        }
        let request = transport.take_pending().expect("deferred request");
        let response = relay.answer(&request);
        transport.complete(request, Ok(response));
    }
    panic!("bridge failed to finish a bounded prefix");
}

#[test]
fn identity_change_does_not_acknowledge_an_old_deferred_append() {
    let (_scratch, _path, mut store) = fixture_with_files(1);
    let transport = DeferredRelayTransport::default();
    let mut cache = WriterDocCache::new();
    let mut relay = Relay::default();
    loop {
        assert_eq!(step(&mut store, &mut cache, &transport), None);
        let request = transport.take_pending().expect("deferred request");
        let response = relay.answer(&request);
        let is_push = matches!(request, RelayIoRequest::Push(_));
        transport.complete(request, Ok(response));
        if is_push {
            break;
        }
    }
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE sync_identity SET stream_identity='new-stream' WHERE workspace_id=?1",
                [WORKSPACE],
            )
            .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("replace stream identity before consuming append");
    assert_eq!(step(&mut store, &mut cache, &transport), None);
    assert_eq!(read_pushed_seq(&store, WORKSPACE, ORIGIN).unwrap(), -1);
    let RelayIoRequest::BlobsHave(inventory) = transport.take_pending().expect("new inventory")
    else {
        panic!("old stream preparation was reused");
    };
    assert_eq!(inventory.stream_identity, "new-stream");
}

/// Runs one push to its end the way the runtime does, over a way to the relay
/// that refuses more than `most` ops at once as too large. The relay starts
/// empty, takes no op that leaves a gap, and refuses the settlement of the op
/// at `refused`. Returns the outcome and the ops the relay took, in order.
fn push_over_a_way_that_takes(
    store: &mut EngineStore,
    most: usize,
    refused: Option<i64>,
) -> (SyncPassOutcome, Vec<i64>) {
    let transport = DeferredRelayTransport::default();
    let mut cache = WriterDocCache::new();
    let mut taken: Vec<i64> = Vec::new();
    for _ in 0..100 {
        match execute_relay_operation(
            store,
            &mut cache,
            transport.clone(),
            push_operation(),
            &LeaseRegistry::default(),
            &ClaimAnnouncer::default(),
            &mut crate::actor::live_application::Registry::default(),
        ) {
            Err(RuntimeError::Relay(RelayError::Local(reason))) if reason == RELAY_IO_PENDING => {}
            Ok(mut outcome) => {
                transport.apply_progress(&mut outcome);
                let RelayOperationOutcome::Sync(outcome) = outcome else {
                    panic!("unexpected push outcome: {outcome:?}");
                };
                return (outcome, taken);
            }
            other => panic!("unexpected bridge result: {other:?}"),
        }
        let request = transport.take_pending().expect("deferred request");
        let held = taken.last().copied().unwrap_or(-1);
        let answer = match &request {
            RelayIoRequest::Push(push)
                if push.ops.first().is_some_and(|op| op.origin_seq > held + 1) =>
            {
                Err(RelayError::Conflict)
            }
            RelayIoRequest::BlobsHave(_) => Ok(RelayIoResponse::BlobsHave(BlobHaveResponse {
                missing: Vec::new(),
            })),
            RelayIoRequest::Push(push) if push.ops.len() > most => Err(RelayError::PayloadTooLarge),
            RelayIoRequest::Push(push) => {
                let sent = push.ops.iter().map(|op| op.origin_seq);
                taken.extend(sent.clone());
                Ok(RelayIoResponse::Push(PushResponse {
                    registered_references: Vec::new(),
                    settlement_refusals: sent
                        .filter(|seq| Some(*seq) == refused)
                        .map(
                            |origin_seq| dohc_engine_sync::SettlementPublicationRefusal {
                                origin_id: ORIGIN.to_owned(),
                                origin_seq,
                                moment_id: "unavailable".to_owned(),
                                settlement_id: "unavailable".to_owned(),
                                reason: "authorship-mismatch".to_owned(),
                            },
                        )
                        .collect(),
                    hosted_refusals: Vec::new(),
                    accepted: push.ops.len(),
                    inserted: push.ops.len(),
                    skipped: 0,
                    current_max_origin_seq: push.ops.last().map_or(held, |op| op.origin_seq),
                }))
            }
            other => panic!("unexpected push request: {other:?}"),
        };
        transport.complete(request, answer);
    }
    panic!("the push never reached an outcome");
}

fn say(store: &mut EngineStore, messages: usize, letters: usize) {
    for index in 0..messages {
        dohc_engine_sync::journal_local_replication_op(
            store,
            WORKSPACE,
            ORIGIN,
            "epoch",
            "stream",
            "chat.message.append",
            &serde_json::json!({"messageId": format!("m-{index}"), "body": "a".repeat(letters)}),
            2_000,
            &NoFaults,
        )
        .expect("journal a message");
    }
}

/// The first seven messages fill an append, which halves to three. The long
/// ones after them make the next appends hold fewer, so each must find its own
/// answer whatever is listed after it.
#[test]
fn an_append_refused_as_too_large_goes_in_smaller_ones_that_each_go_once() {
    let (_scratch, _path, mut store) = fixture_with_files(0);
    say(&mut store, 7, 70_000);
    say(&mut store, 2, 200_000);
    let (outcome, taken) = push_over_a_way_that_takes(&mut store, 3, None);
    assert_eq!(taken, (0..9).collect::<Vec<_>>());
    assert!(
        matches!(
            outcome,
            SyncPassOutcome::Complete {
                pushed: 9,
                has_more: false,
                ..
            }
        ),
        "{outcome:?}"
    );
    assert_eq!(read_pushed_seq(&store, WORKSPACE, ORIGIN).unwrap(), 8);
}

#[test]
fn a_push_reports_what_the_relay_refused_in_an_earlier_append() {
    let (_scratch, _path, mut store) = fixture_with_files(5);
    let (outcome, taken) = push_over_a_way_that_takes(&mut store, 2, Some(0));
    assert!(taken.len() > 2, "more than one append");
    let SyncPassOutcome::Complete {
        refused, refusals, ..
    } = outcome
    else {
        panic!("unexpected push outcome: {outcome:?}");
    };
    assert_eq!(refused, 1);
    assert_eq!(refusals[0].origin_seq, 0);
}

/// A relay put back to an earlier state holds less than this device sent. The
/// push goes back, sends what is missing, and comes to the append the relay
/// first refused for the gap, unchanged.
#[test]
fn a_push_that_goes_back_for_what_the_relay_lost_reaches_the_end() {
    let (_scratch, _path, mut store) = fixture_with_files(0);
    say(&mut store, 4, 200_000);
    store
        .write_with(&NoFaults, |tx| {
            tx.execute("UPDATE sync_relay_push_state SET pushed_seq=1", [])
                .map_err(StorageError::persist_public)?;
            Ok::<_, StorageError>(())
        })
        .expect("two messages sent before");
    let (outcome, taken) = push_over_a_way_that_takes(&mut store, 500, None);
    assert_eq!(taken, [0, 1, 2, 3]);
    assert!(
        matches!(
            outcome,
            SyncPassOutcome::Complete {
                pushed: 4,
                has_more: false,
                ..
            }
        ),
        "{outcome:?}"
    );
}
