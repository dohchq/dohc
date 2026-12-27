use super::*;

const ORIGIN: &str = "service-host:host";

fn create(new_origin_id: &str) -> RelayOperation {
    RelayOperation::CreateHostedReplica {
        workspace_id: "ws".to_owned(),
        new_origin_id: new_origin_id.to_owned(),
        replication_epoch: "epoch".to_owned(),
        stream_identity: "stream".to_owned(),
        created_at_ms: 1_000,
    }
}

fn probe() -> RelayIoRequest {
    RelayIoRequest::PushHosted(PushRequest {
        pending_large_files: false,
        work_references: Vec::new(),
        workspace_id: "ws".to_owned(),
        replication_epoch: "epoch".to_owned(),
        stream_identity: "stream".to_owned(),
        origin_id: ORIGIN.to_owned(),
        after_seq: -1,
        ops: Vec::new(),
    })
}

fn relay_max(current_max_origin_seq: i64) -> Result<RelayIoResponse, RelayError> {
    Ok(RelayIoResponse::Push(PushResponse {
        registered_references: Vec::new(),
        settlement_refusals: Vec::new(),
        hosted_refusals: Vec::new(),
        accepted: 0,
        inserted: 0,
        skipped: 0,
        current_max_origin_seq,
    }))
}

/// Run one create to its end as the actor does, answering each request it
/// sends with `answer`. Returns its outcome and every request it sent.
fn create_answering(
    store: &mut EngineStore,
    new_origin_id: &str,
    answer: Result<RelayIoResponse, RelayError>,
) -> (
    Result<RelayOperationOutcome, RuntimeError>,
    Vec<RelayIoRequest>,
) {
    let transport = DeferredRelayTransport::default();
    let mut sent = Vec::new();
    for _ in 0..4 {
        let outcome = run_operation(
            store,
            &mut WriterDocCache::new(),
            transport.clone(),
            create(new_origin_id),
        );
        match outcome {
            Err(RuntimeError::Relay(RelayError::Local(reason))) if reason == RELAY_IO_PENDING => {
                let request = transport.take_pending().expect("a pending request");
                sent.push(request.clone());
                transport.complete(request, answer.clone());
            }
            outcome => {
                if outcome.is_ok() {
                    assert!(
                        transport.state.lock().unwrap().completed.is_empty(),
                        "the replay used the answer and let it go"
                    );
                }
                return (outcome, sent);
            }
        }
    }
    panic!("the create did not finish: {sent:?}");
}

#[test]
fn a_relay_past_the_replicas_origin_fails_the_create() {
    let (_scratch, _, mut store) = dohc_engine_testkit::open_store();
    let (created, _) = create_answering(&mut store, ORIGIN, relay_max(-1));
    assert!(created.is_ok(), "{created:?}");

    let (diverged, sent) = create_answering(&mut store, ORIGIN, relay_max(3));
    assert!(
        matches!(
            diverged,
            Err(RuntimeError::Relay(RelayError::OriginDiverged))
        ),
        "{diverged:?}"
    );
    assert_eq!(sent, [probe()]);
}
