use super::*;
use dohc_engine_storage::{NoFaults, TxnOutcome};

#[derive(Default)]
struct PausedRelay(
    crate::tests::FakeRelay,
    std::sync::atomic::AtomicBool,
    std::sync::atomic::AtomicUsize,
    std::sync::atomic::AtomicUsize,
    /// Each append is answered only when it is asked for again, as in the runtime.
    std::sync::atomic::AtomicBool,
    std::sync::Mutex<Option<PushRequest>>,
);

macro_rules! delegate {
    ($method:ident, $request:ty, $response:ty) => {
        fn $method(&self, request: $request) -> Result<$response, RelayError> {
            self.0.$method(request)
        }
    };
}

impl RelayTransport for PausedRelay {
    fn push(&self, request: PushRequest) -> Result<PushResponse, RelayError> {
        if self.4.load(std::sync::atomic::Ordering::SeqCst) {
            let mut asked = self.5.lock().unwrap();
            if asked.as_ref() != Some(&request) {
                *asked = Some(request);
                return Err(RelayError::Local("append-test-pause".into()));
            }
            *asked = None;
        }
        self.0.push(request)
    }
    delegate!(pull, PullRequest, PullResponse);
    delegate!(
        lookup_log_coordinate,
        LogCoordinateRequest,
        LogCoordinateResponse
    );
    delegate!(probe, ProbeRequest, ProbeResponse);
    delegate!(claim_workspace, ClaimRequest, ClaimResponse);
    delegate!(rotate_epoch, EpochRequest, EpochResponse);
    fn upload_blob(&self, request: BlobUploadRequest) -> Result<(), RelayError> {
        let limit = self.3.load(std::sync::atomic::Ordering::SeqCst);
        if limit > 0 && self.2.load(std::sync::atomic::Ordering::SeqCst) >= limit {
            return Err(RelayError::Local("prepared-upload-test-pause".into()));
        }
        assert_eq!(
            dohc_engine_storage::hex_sha256(&request.bytes),
            request.sha256
        );
        self.2.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(())
    }
    delegate!(
        download_blobs,
        BlobDownloadBatchRequest,
        BlobDownloadBatchResponse
    );
    delegate!(upload_key_envelope, KeyEnvelopeRequest, KeyEnvelopeResponse);
    delegate!(
        download_key_envelope,
        KeyEnvelopeDownloadRequest,
        KeyEnvelopeDownloadResponse
    );
    delegate!(
        shared_channel_pull,
        SharedChannelRequest,
        SharedChannelResponse
    );
    delegate!(share_log_push, ShareLogPushRequest, PushResponse);
    delegate!(share_view_pull, ShareViewRequest, ShareViewResponse);
    delegate!(share_blob, ShareBlobRequest, BlobDownloadResponse);
    delegate!(share_blob_upload, ShareBlobUploadRequest, ());
    delegate!(
        share_proposal_submit,
        ShareProposalSubmitRequest,
        ShareProposalSubmitResponse
    );
    delegate!(
        share_collection_write,
        ShareCollectionWriteRequest,
        ShareCollectionWriteResponse
    );
    fn blobs_have(&self, request: BlobHaveRequest) -> Result<BlobHaveResponse, RelayError> {
        if self.1.load(std::sync::atomic::Ordering::SeqCst) {
            Ok(BlobHaveResponse {
                missing: request.sha256s,
            })
        } else {
            Err(RelayError::Local("prepared-page-test-pause".into()))
        }
    }
}

fn resume(
    client: &RelaySyncClient<PausedRelay>,
    store: &mut EngineStore,
    progress: &mut PushWorkspaceProgress,
) -> Result<SyncPassOutcome, RelayError> {
    client.resume_push_workspace(
        store,
        "ws",
        &NoFaults,
        &crate::NoLiveLeases,
        20,
        8 * 1024 * 1024,
        progress,
    )
}

fn acknowledge_seed(store: &mut EngineStore) {
    store.write_with(&NoFaults, |tx| {
        tx.execute("INSERT INTO sync_relay_push_state(workspace_id,origin_id,pushed_seq) VALUES ('ws','local',0)", []).map_err(SyncError::persist)?;
        Ok::<_, SyncError>(())
    }).unwrap();
}

#[test]
fn prepared_owner_prefix_rechecks_a_restore_after_upload_progress() {
    let (_scratch, mut store, observed, checkpoint) = crate::tests::owner_publication::fixture();
    acknowledge_seed(&mut store);
    let TxnOutcome::Committed(second_blob) = store
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::put_binary_blob(tx, b"second blob")
        })
        .unwrap()
    else {
        panic!("unexpected crash");
    };
    for (kind, payload) in [
        ("chat.message.append", serde_json::json!({})),
        (
            "ydoc.update",
            serde_json::json!({"versionId":"main","objectId":"owner","path":"owner.md","contentKind":"richdoc","lineageClaimId":observed.binding.lineage_claim_id,"updateBlobSha256":dohc_engine_storage::hex_sha256(&checkpoint)}),
        ),
        ("chat.message.append", serde_json::json!({})),
        ("chat.message.append", serde_json::json!({})),
        (
            "moment.append",
            serde_json::json!({"versionId":"main","objectId":"other","path":"other.bin","payloadAfterContentKind":"binary","payloadAfterBlobSha256":second_blob,"payloadAfterByteLength":11}),
        ),
    ] {
        crate::journal_local_replication_op(
            &mut store, "ws", "local", "epoch-1", "stream-1", kind, &payload, 10, &NoFaults,
        )
        .unwrap();
    }
    let client = RelaySyncClient::new(PausedRelay::default());
    client
        .transport()
        .1
        .store(true, std::sync::atomic::Ordering::SeqCst);
    client
        .transport()
        .3
        .store(1, std::sync::atomic::Ordering::SeqCst);
    let mut progress = PushWorkspaceProgress::default();
    assert!(matches!(
        resume(&client, &mut store, &mut progress),
        Err(RelayError::Local(ref message)) if message == "prepared-upload-test-pause"
    ));
    let page = progress.page.as_ref().unwrap();
    assert_eq!(page.ops.len(), 5);
    assert_eq!(page.prefix.allowed_ops, 5);
    assert_eq!(page.uploaded_ops, 4);
    assert!(page.sending.is_none());
    assert_eq!(
        client
            .transport()
            .2
            .load(std::sync::atomic::Ordering::SeqCst),
        1
    );
    assert!(page.inventory.is_empty());
    assert_eq!(page.missing, BTreeSet::from([second_blob]));
    let held = page.ops[1].origin_seq;
    store.write_with(&NoFaults, |tx| {
        let input = serde_json::json!({"oldBinding":observed.binding,"newFence":1});
        tx.execute("INSERT INTO live_restore_fences(workspace_id,main_version_id,object_id,relay_database_namespace,operation_id,input_json,receipt_json) VALUES ('ws','main','owner','relay','restore',?1,'{}')", [input.to_string()]).unwrap();
        Ok::<_, SyncError>(())
    }).unwrap();
    let outcome = resume(&client, &mut store, &mut progress).unwrap();
    assert!(
        client
            .transport()
            .0
            .pushed_requests()
            .iter()
            .all(|request| request.ops.iter().all(|op| op.origin_seq != held)),
        "held owner operation was appended"
    );
    assert!(
        matches!(outcome, SyncPassOutcome::Complete { pushed:1, ref owner_admission_pending, .. } if owner_admission_pending.len()==1 && owner_admission_pending[0].origin_seq==held)
    );
    assert_eq!(
        crate::read_pushed_seq(&store, "ws", "local").unwrap(),
        held - 1
    );
}

#[test]
fn prepared_push_reads_an_overflowing_blob_only_in_its_own_round() {
    let (_scratch, mut store, _, _) = crate::tests::owner_publication::fixture();
    acknowledge_seed(&mut store);
    let large = vec![7; 2 * 1024 * 1024];
    let large_sha = hex_sha256(&large);
    // Inventory within one operation window visits digests in sorted order.
    let small = (0..100)
        .map(|index| format!("small {index}").into_bytes())
        .find(|bytes| hex_sha256(bytes) < large_sha)
        .unwrap();
    for bytes in [small, large] {
        let TxnOutcome::Committed(sha) = store
            .write_with(&NoFaults, |tx| {
                dohc_engine_storage::put_binary_blob(tx, &bytes)
            })
            .unwrap()
        else {
            panic!("unexpected crash");
        };
        let payload = serde_json::json!({"versionId":"main","objectId":"other","path":"other.bin","payloadAfterContentKind":"binary","payloadAfterBlobSha256":sha,"payloadAfterByteLength":bytes.len()});
        crate::journal_local_replication_op(
            &mut store,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            "moment.append",
            &payload,
            10,
            &NoFaults,
        )
        .unwrap();
    }
    let client = RelaySyncClient::new(PausedRelay::default());
    client
        .transport()
        .1
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let _ = take_local_blob_bytes_call_count();
    let result = resume(&client, &mut store, &mut PushWorkspaceProgress::default()).unwrap();
    assert!(matches!(
        result,
        SyncPassOutcome::Complete { pushed: 2, .. }
    ));
    assert_eq!(
        client
            .transport()
            .2
            .load(std::sync::atomic::Ordering::SeqCst),
        2
    );
    assert_eq!(take_local_blob_bytes_call_count(), 2, "read each blob once");
}

/// Queues an edit of the owner's page that its document doesn't hold.
fn journal_an_update_not_admitted(store: &mut EngineStore, lineage: &str, checkpoint: &[u8]) {
    let doc = dohc_engine_collab::Ydoc::wire();
    doc.apply(checkpoint).unwrap();
    let update = doc.richdoc_append_paragraph("not admitted");
    let TxnOutcome::Committed(sha) = store
        .write_with(&NoFaults, |tx| {
            dohc_engine_storage::put_binary_blob(tx, &update)
        })
        .unwrap()
    else {
        panic!("unexpected crash");
    };
    let payload = serde_json::json!({"versionId":"main","objectId":"owner","path":"owner.md","contentKind":"richdoc","lineageClaimId":lineage,"updateBlobSha256":sha});
    crate::journal_local_replication_op(
        store,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "ydoc.update",
        &payload,
        10,
        &NoFaults,
    )
    .unwrap();
}

#[test]
fn prepared_push_keeps_private_owner_bytes_pending_admission() {
    let (_scratch, mut store, observed, checkpoint) = crate::tests::owner_publication::fixture();
    acknowledge_seed(&mut store);
    journal_an_update_not_admitted(&mut store, &observed.binding.lineage_claim_id, &checkpoint);
    let client = RelaySyncClient::new(PausedRelay::default());
    let result = client
        .push_workspace(
            &mut store,
            "ws",
            &NoFaults,
            &crate::NoLiveLeases,
            20,
            8 * 1024 * 1024,
        )
        .unwrap();
    assert!(
        matches!(result, SyncPassOutcome::Complete { pushed:0, ref owner_admission_pending, .. } if owner_admission_pending.len()==1)
    );
    assert_eq!(crate::read_pushed_seq(&store, "ws", "local").unwrap(), 0);
    assert!(client.transport().0.pushed_requests().is_empty());
}

/// A pull that waits partway through its apply lets local work in. A first
/// edit made in that wait is on no list the pull checked, yet the relay can
/// only order it after what the pull already holds.
#[test]
fn a_page_first_edited_while_a_pull_waits_opens_again_before_its_edit_is_sent() {
    use crate::tests::relay_pull::{
        edit_page_unsent, relay_with_another_devices_edit, synced_store,
    };
    let (_other_scratch, _, mut other_device) = synced_store();
    let (relay, other_sha) = relay_with_another_devices_edit(&edit_page_unsent(&mut other_device));
    let (_scratch, _, mut store) = synced_store();
    let client = RelaySyncClient::new(relay);
    let prepared = client.fetch_pull(&mut store, "ws", &NoFaults).unwrap();
    let (fetch, progress) = client
        .begin_prepared_pull(&mut store, "ws", &prepared, &NoFaults)
        .unwrap();
    client
        .continuation
        .keep("ws", Fetched::Ordinary(fetch), progress);
    edit_page_unsent(&mut store);
    client
        .resume_ordinary_pull(
            &mut store,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            &NoFaults,
            &crate::AlwaysLive,
            1_200,
        )
        .expect("the open page queues the other device's edit");

    let drained = crate::drain_deferred_ydoc_for_key(
        &mut store,
        &mut dohc_engine_collab::WriterDocCache::new(),
        &dohc_engine_collab::DocKey::new("ws", "main", "page").unwrap(),
        &NoFaults,
    )
    .expect("the page opens again");
    assert_eq!((drained.drained, drained.conflicts_opened), (1, 1));
    let (lineage, unsent): (String, i64) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT lineage_claim_id,(SELECT COUNT(*) FROM replication_log
                   WHERE origin_id='local' AND origin_seq=1 AND op_kind='ydoc.update')
                 FROM ydoc_docs",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .unwrap();
    assert_eq!((lineage, unsent), (other_sha, 1));
}

fn say(store: &mut EngineStore, messages: usize, letters: usize) {
    for index in 0..messages {
        crate::journal_local_replication_op(
            store,
            "ws",
            "local",
            "epoch-1",
            "stream-1",
            "chat.message.append",
            &serde_json::json!({"messageId": format!("m-{index}"), "body": "a".repeat(letters)}),
            10,
            &NoFaults,
        )
        .unwrap();
    }
}

fn over(largest_push: usize, error: RelayError) -> RelaySyncClient<PausedRelay> {
    let mut relay = PausedRelay::default();
    relay.0.largest_push = Some((largest_push, error));
    relay.1.store(true, std::sync::atomic::Ordering::SeqCst);
    RelaySyncClient::new(relay)
}

/// The log positions the relay took, in the order it took them.
fn taken(client: &RelaySyncClient<PausedRelay>) -> Vec<i64> {
    client
        .transport()
        .0
        .pushed_requests()
        .iter()
        .flat_map(|request| request.ops.iter().map(|op| op.origin_seq))
        .collect()
}

#[test]
fn a_push_over_a_slow_link_sends_no_more_than_the_link_carries_in_time() {
    // What 0.5 Mbit/s carries in the 30 seconds one request may take.
    let carried = 500_000 / 8 * 30;
    let (_scratch, mut store, _, _) = crate::tests::owner_publication::fixture();
    acknowledge_seed(&mut store);
    say(&mut store, 40, 100_000);
    let client = over(carried, RelayError::Partitioned);
    for _ in 0..40 {
        let pushed = resume(&client, &mut store, &mut PushWorkspaceProgress::default())
            .expect("a slow link still carries a push");
        if matches!(
            pushed,
            SyncPassOutcome::Complete {
                has_more: false,
                ..
            }
        ) {
            break;
        }
    }
    assert_eq!(taken(&client), (1..=40).collect::<Vec<_>>());
    assert_eq!(crate::read_pushed_seq(&store, "ws", "local").unwrap(), 40);
}

#[test]
fn a_batch_the_way_there_refuses_as_too_large_goes_in_smaller_ones() {
    let (_scratch, mut store, _, _) = crate::tests::owner_publication::fixture();
    acknowledge_seed(&mut store);
    say(&mut store, 20, 20_000);
    say(&mut store, 1, 80_000);
    say(&mut store, 1, 10);
    let client = over(64 * 1024, RelayError::PayloadTooLarge);
    assert!(matches!(
        resume(&client, &mut store, &mut PushWorkspaceProgress::default()),
        Err(RelayError::PayloadTooLarge)
    ));
    assert_eq!(
        taken(&client),
        (1..=20).collect::<Vec<_>>(),
        "only the one record too large on its own is left, with those after it"
    );
    assert_eq!(crate::read_pushed_seq(&store, "ws", "local").unwrap(), 20);
}

/// A push whose second append is on its way when the time to start another
/// has passed.
fn second_append_out_late(
    client: &RelaySyncClient<PausedRelay>,
    store: &mut EngineStore,
) -> PushWorkspaceProgress {
    client
        .transport()
        .4
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let mut progress = PushWorkspaceProgress::default();
    for answered in [0, 5] {
        assert!(resume(client, store, &mut progress).is_err());
        assert_eq!(progress.acknowledged, answered);
    }
    progress.started -= PUSH_PRE_APPEND_BUDGET;
    progress
}

#[test]
fn an_answer_that_arrives_after_the_time_to_start_another_append_is_still_read() {
    let (_scratch, mut store, _, _) = crate::tests::owner_publication::fixture();
    acknowledge_seed(&mut store);
    say(&mut store, 12, 100_000);
    let client = over(usize::MAX, RelayError::Partitioned);
    let mut progress = second_append_out_late(&client, &mut store);
    let outcome = resume(&client, &mut store, &mut progress).unwrap();
    assert!(
        matches!(
            outcome,
            SyncPassOutcome::Complete {
                pushed: 5,
                has_more: true,
                ..
            }
        ),
        "{outcome:?}"
    );
    assert_eq!(taken(&client), (1..=10).collect::<Vec<_>>());
    assert_eq!(crate::read_pushed_seq(&store, "ws", "local").unwrap(), 10);
}

#[test]
fn an_append_refused_as_too_large_after_that_time_waits_for_the_next_push() {
    let (_scratch, mut store, _, _) = crate::tests::owner_publication::fixture();
    acknowledge_seed(&mut store);
    say(&mut store, 5, 100_000);
    say(&mut store, 2, 255_500);
    let client = over(510_000, RelayError::PayloadTooLarge);
    let mut progress = second_append_out_late(&client, &mut store);
    let outcome = resume(&client, &mut store, &mut progress)
        .expect("the push ends without starting a smaller append");
    assert!(
        matches!(outcome, SyncPassOutcome::Complete { has_more: true, .. }),
        "{outcome:?}"
    );
    assert_eq!(taken(&client), (1..=5).collect::<Vec<_>>());
    client
        .transport()
        .4
        .store(false, std::sync::atomic::Ordering::SeqCst);
    resume(&client, &mut store, &mut PushWorkspaceProgress::default()).unwrap();
    assert_eq!(taken(&client), (1..=7).collect::<Vec<_>>());
}

#[test]
fn an_edit_not_admitted_is_reported_once_however_the_records_before_it_go() {
    let (_scratch, mut store, observed, checkpoint) = crate::tests::owner_publication::fixture();
    acknowledge_seed(&mut store);
    say(&mut store, 2, 1_000);
    journal_an_update_not_admitted(&mut store, &observed.binding.lineage_claim_id, &checkpoint);
    let client = over(1_500, RelayError::PayloadTooLarge);
    let outcome = resume(&client, &mut store, &mut PushWorkspaceProgress::default()).unwrap();
    assert_eq!(taken(&client), [1, 2]);
    assert!(
        matches!(
            outcome,
            SyncPassOutcome::Complete { ref owner_admission_pending, .. }
                if owner_admission_pending.len() == 1
        ),
        "{outcome:?}"
    );
}
