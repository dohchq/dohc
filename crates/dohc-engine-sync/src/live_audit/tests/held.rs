use super::*;
use dohc_engine_collab::live_update_application::AdmittedLiveUpdateMetadata;
use dohc_engine_domain::WriteText;
use dohc_engine_storage::TxnOutcome;

fn apply(store: &mut EngineStore, op: &ReplicationEnvelope) -> String {
    let mut op = op.clone();
    if op.relay_seq.is_none() {
        op.relay_seq = Some(op.origin_seq + 1);
    }
    match crate::apply_replication_envelope(
        store,
        &mut WriterDocCache::new(),
        &op,
        &NoFaults,
        &NoLiveLeases,
    ) {
        Ok(outcome) => match outcome.primary {
            ApplyDisposition::Applied(_) => "applied".to_owned(),
            ApplyDisposition::Refused(refusal) => format!("refused: {}", refusal.reason.message()),
            ApplyDisposition::Skipped => "skipped".to_owned(),
            ApplyDisposition::Crashed { .. } => "crashed".to_owned(),
        },
        Err(error) => format!("error: {error:?}"),
    }
}

fn held(store: &EngineStore) -> Vec<(String, i64)> {
    store
        .read_with(|c| {
            c.prepare(
                "SELECT origin_id,origin_seq FROM live_audit_held_records ORDER BY origin_id,origin_seq",
            )?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>, _>>()
        })
        .unwrap()
}

fn verified_through(store: &EngineStore) -> i64 {
    store
        .read_with(|c| {
            c.query_row(
                "SELECT COALESCE(MAX(event_count),0) FROM live_audit_events",
                [],
                |r| r.get(0),
            )
        })
        .unwrap()
}

fn write_other(store: &mut EngineStore, moment: &str, now_ms: i64) {
    VersionedTextStore::new(store)
        .write_text(
            &WriteText {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: "other".into(),
                path: "other.md".into(),
                text: "Another document.".into(),
                moment_id: moment.into(),
                metadata_origin: "api".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: None,
                now_ms,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    store
        .write_with(&NoFaults, |tx| {
            crate::journal_moment_append_in_tx(tx, "ws", moment)
        })
        .unwrap();
}

fn peer_edit(receiver: &mut EngineStore, seq: i64) -> ReplicationEnvelope {
    let (_scratch, _path, mut peer) = open_store();
    VersionedTextStore::new(&mut peer)
        .ensure_main_version("ws", "main", 0, &NoFaults)
        .unwrap();
    crate::journal_local_replication_op(
        &mut peer,
        "ws",
        "peer",
        "epoch",
        "stream",
        "workspace.init",
        &json!({}),
        0,
        &NoFaults,
    )
    .unwrap();
    write_other(&mut peer, "peer-edit", 400);
    copy_blobs(&peer, receiver, TextInsert::IgnoreExisting);
    let mut op = crate::list_replication_ops(&peer, "ws", "peer", -1, 500)
        .unwrap()
        .into_iter()
        .find(|op| op.op_kind == "moment.append")
        .unwrap();
    op.origin_seq = seq;
    op
}

fn owner_ops(store: &EngineStore) -> Vec<ReplicationEnvelope> {
    crate::list_replication_ops(store, "ws", "service-origin", -1, 500).unwrap()
}

fn owner_audit(store: &EngineStore) -> ReplicationEnvelope {
    owner_ops(store)
        .into_iter()
        .find(|op| op.op_kind == application_record::EVENT_OP)
        .unwrap()
}

fn record_of(store: &EngineStore, op: &ReplicationEnvelope) -> serde_json::Value {
    let manifest: chunks::Manifest =
        serde_json::from_value(op.payload["manifest"].clone()).unwrap();
    store
        .read_with(|conn| {
            serde_json::from_reader(chunks::ChunkReader::new(conn, &manifest).unwrap())
        })
        .unwrap()
}

fn refused_audit(
    receiver: &mut EngineStore,
    template: &ReplicationEnvelope,
    record: &serde_json::Value,
    previous: &str,
) -> [ReplicationEnvelope; 2] {
    let count = 2;
    // This record cannot represent a restore. Any non-null sourceRestore is refused.
    let restore = json!({"operationId": "restore"});
    let mut metadata: AdmittedLiveUpdateMetadata =
        serde_json::from_value(record["metadata"].clone()).unwrap();
    metadata.accepted.binding.restore_fence_generation += 1;
    metadata.accepted.receipt.journal_cursor = count;
    let evidence = hex_sha256(
        &serde_json::to_vec(&("accepted-event-v1", previous, count, &metadata)).unwrap(),
    );
    let bytes = format!(
        "{{\"kind\":\"application\",\"relayDatabaseNamespace\":\"relay\",\"eventCount\":{count},\"evidenceDigest\":\"{evidence}\",\"updateByteLength\":{},\"metadata\":{},\"sourceApplication\":{{\"localYDocSequence\":2,\"hostCoordinate\":{{\"hostId\":\"host\",\"hostEpoch\":1,\"instanceId\":\"instance\",\"connectionId\":\"connection\"}}}},\"sourceRestore\":{},\"cancelledRestores\":[],\"contentCoordinate\":{}}}",
        record["updateByteLength"],
        serde_json::to_string(&metadata).unwrap(),
        serde_json::to_string(&restore).unwrap(),
        record["contentCoordinate"]
    );
    let TxnOutcome::Committed(manifest) = receiver
        .write_with(&NoFaults, |tx| {
            use std::io::Write;
            let mut writer = chunks::ChunkWriter::new(tx);
            writer.write_all(bytes.as_bytes()).unwrap();
            writer.finish()
        })
        .unwrap()
    else {
        panic!("record write rolled back")
    };
    let mut audit = template.clone();
    audit.origin_id = "peer".into();
    audit.origin_seq = 0;
    audit.relay_seq = None;
    audit.admitted_author_snapshot = None;
    audit.payload["eventCount"] = json!(count);
    audit.payload["manifest"] = serde_json::to_value(manifest).unwrap();
    let mut next = audit.clone();
    next.origin_seq = 1;
    next.payload["eventCount"] = json!(count + 1);
    [audit, next]
}

fn new_owner_holds() -> (Fixture, [ReplicationEnvelope; 3]) {
    let (mut f, _source, _, _) = imported_owner(false);
    assert_eq!(count(&f.store, "live_audit_bases"), 1);
    assert_eq!(count(&f.store, "live_audit_base_publications"), 1);
    let template = owner_audit(&f.store);
    let record = record_of(&f.store, &template);
    let previous: String = f
        .store
        .read_with(|c| {
            c.query_row(
                "SELECT evidence_digest FROM live_audit_events WHERE event_count=1",
                [],
                |r| r.get(0),
            )
        })
        .unwrap();
    let [audit, next] = refused_audit(&mut f.store, &template, &record, &previous);
    let edit = peer_edit(&mut f.store, 2);
    (f, [audit, next, edit])
}

#[test]
fn held_audits_keep_their_blobs_across_a_restart() {
    let (mut f, ops) = new_owner_holds();
    for op in &ops {
        apply(&mut f.store, op);
    }
    let (named, kept) = f
        .store
        .read_with(|c| {
            let mut named = std::collections::BTreeSet::new();
            let mut statement = c.prepare("SELECT envelope_json FROM live_audit_held_records")?;
            for json in statement.query_map([], |r| r.get::<_, String>(0))? {
                let envelope: ReplicationEnvelope = serde_json::from_str(&json?).unwrap();
                named.extend(
                    crate::relay::collect_blob_refs(&[envelope])
                        .unwrap()
                        .into_keys(),
                );
            }
            let kept = c
                .prepare("SELECT binary_sha256 FROM live_audit_held_blobs")?
                .query_map([], |r| r.get::<_, String>(0))?
                .collect::<Result<std::collections::BTreeSet<_>, _>>()?;
            Ok::<_, rusqlite::Error>((named, kept))
        })
        .unwrap();
    assert!(!named.is_empty());
    assert_eq!(kept, named);
    let held_before = held(&f.store);
    f.store = EngineStore::open(&f.path, 600).unwrap();
    assert_eq!(held(&f.store), held_before);
    assert_eq!(verified_through(&f.store), 1);
    for op in &ops {
        assert_eq!(apply(&mut f.store, op), "skipped");
    }
    assert_eq!(held(&f.store), held_before);
    f.store
        .write_with(&NoFaults, |tx| {
            for sha in &kept {
                assert!(
                    tx.execute("DELETE FROM binary_blobs WHERE sha256=?1", [sha])
                        .is_err(),
                    "a held blob is kept"
                );
            }
            Ok::<_, SyncError>(())
        })
        .unwrap();
}

/// Only a retryable wait on a held audit of the audit's own lineage holds,
/// and only when the store keeps every blob the audit names.
#[test]
fn only_work_that_depends_on_a_waiting_document_waits() {
    let (mut f, [audit, next, _]) = new_owner_holds();
    assert!(apply(&mut f.store, &audit).starts_with("refused: "));
    let waits = |op: &ReplicationEnvelope, error: SyncError| {
        f.store
            .read_with(|c| crate::live_audit::waits_on_held(c, op, &error))
            .unwrap()
            .is_some()
    };
    let wait = || SyncError::RetryableState { reason: "waits" };
    assert!(waits(&next, wait()));
    for error in [
        SyncError::BlobInvalid,
        SyncError::SequenceGap,
        SyncError::InvalidInput { reason: "refused" },
    ] {
        assert!(!waits(&next, error));
    }
    let mut other = next.clone();
    other.payload["lineageClaimId"] = json!("another-lineage");
    assert!(!waits(&other, wait()));
    let digest = crate::relay::collect_blob_refs(std::slice::from_ref(&next))
        .unwrap()
        .into_keys()
        .next()
        .unwrap();
    let missing: ReplicationEnvelope = serde_json::from_str(
        &serde_json::to_string(&next)
            .unwrap()
            .replace(&digest, &"0".repeat(64)),
    )
    .unwrap();
    assert!(!waits(&missing, wait()));
}
