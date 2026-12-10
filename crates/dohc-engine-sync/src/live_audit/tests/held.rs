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

fn copy_blobs(source: &EngineStore, target: &mut EngineStore) {
    type Text = Vec<(String, i64, String)>;
    let (binary, text): (Vec<Vec<u8>>, Text) = source
        .read_with(|c| {
            let binary = c
                .prepare("SELECT bytes FROM binary_blobs")?
                .query_map([], |r| r.get(0))?
                .collect::<Result<_, _>>()?;
            let text = c
                .prepare("SELECT sha256,byte_length,text FROM blobs")?
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
                .collect::<Result<_, _>>()?;
            Ok::<_, rusqlite::Error>((binary, text))
        })
        .unwrap();
    target
        .write_with(&NoFaults, |tx| {
            for bytes in &binary {
                put_binary_blob(tx, bytes)?;
            }
            for (sha, length, body) in &text {
                tx.execute(
                    "INSERT OR IGNORE INTO blobs(sha256,byte_length,text) VALUES (?1,?2,?3)",
                    params![sha, length, body],
                )
                .map_err(SyncError::persist)?;
            }
            Ok::<_, SyncError>(())
        })
        .unwrap();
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
    save_other(store, moment, now_ms);
    store
        .write_with(&NoFaults, |tx| {
            crate::journal_moment_append_in_tx(tx, "ws", moment)
        })
        .unwrap();
}

fn save_other(store: &mut EngineStore, moment: &str, now_ms: i64) {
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
    copy_blobs(&peer, receiver);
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

fn restore_source(
    source: &Fixture,
    origin: serde_json::Value,
    host: &str,
    accepted: i64,
    previous: &str,
) -> serde_json::Value {
    let lineage = &source.binding.lineage_claim_id;
    let markdown = &source.input.projected_markdown_digest;
    json!({
        "operationId":"restore", "oldGeneration":0, "origin":origin,
        "hostId":host, "appliedSequence":1, "fenceHeadSequence":1, "fencedAtMs":100,
        "point":{"journalCursor":0,"receiptDigest":lineage,"markdownDigest":markdown,"projectionDigest":markdown},
        "selected":{"eventCount":0,"terminal":null,"evidenceDigest":previous},
        "accepted":{"eventCount":accepted,"terminal":null,"evidenceDigest":previous},
        "originEvidenceDigest":hex_sha256(&serde_json::to_vec(&source.input).unwrap()),
        "nativeSourceManifestDigest":lineage,"frozenStateDigest":lineage,
        "pointStateDigest":lineage,"finalContentDigest":markdown
    })
}

fn refused_audit(
    receiver: &mut EngineStore,
    template: &ReplicationEnvelope,
    record: &serde_json::Value,
    count: i64,
    previous: &str,
    restore: serde_json::Value,
) -> [ReplicationEnvelope; 2] {
    let mut metadata: AdmittedLiveUpdateMetadata =
        serde_json::from_value(record["metadata"].clone()).unwrap();
    metadata.accepted.binding.restore_fence_generation += 1;
    metadata.accepted.receipt.journal_cursor = count;
    let evidence = hex_sha256(
        &serde_json::to_vec(&("accepted-event-v1", previous, count, &metadata)).unwrap(),
    );
    let host = restore["hostId"].as_str().unwrap().to_owned();
    let bytes = format!(
        "{{\"kind\":\"application\",\"relayDatabaseNamespace\":\"relay\",\"eventCount\":{count},\"evidenceDigest\":\"{evidence}\",\"updateByteLength\":{},\"metadata\":{},\"sourceApplication\":{{\"localYDocSequence\":2,\"hostCoordinate\":{{\"hostId\":\"{host}\",\"hostEpoch\":1,\"instanceId\":\"instance\",\"connectionId\":\"connection\"}}}},\"sourceRestore\":{},\"cancelledRestores\":[],\"contentCoordinate\":{}}}",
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
    let (mut f, source, _, _) = imported_owner(false, true);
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
    let restore = restore_source(
        &source,
        json!({"kind":"bootstrap","id":"bootstrap"}),
        "host",
        1,
        &previous,
    );
    let [audit, next] = refused_audit(&mut f.store, &template, &record, 2, &previous, restore);
    let edit = peer_edit(&mut f.store, 2);
    (f, [audit, next, edit])
}

fn apply_all(
    store: &mut EngineStore,
    ops: &[ReplicationEnvelope],
) -> Vec<(ReplicationEnvelope, String)> {
    ops.iter()
        .map(|op| {
            let outcome = apply(store, op);
            (op.clone(), outcome)
        })
        .collect()
}

#[test]
fn held_audits_keep_their_blobs_across_a_restart() {
    let (mut f, ops) = new_owner_holds();
    apply_all(&mut f.store, &ops);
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

#[test]
fn a_crash_before_the_ack_leaves_the_audit_to_redeliver() {
    use dohc_engine_storage::FaultPoint;
    use dohc_engine_testkit::ScriptedFaults;
    let (mut f, [audit, ..]) = new_owner_holds();
    let mut op = audit.clone();
    op.relay_seq = Some(1);
    let fault = ScriptedFaults::crash_at(FaultPoint::SyncBeforeApplyCommit);
    let outcome = crate::apply_replication_envelope(
        &mut f.store,
        &mut WriterDocCache::new(),
        &op,
        fault.as_ref(),
        &NoLiveLeases,
    )
    .unwrap();
    assert!(matches!(
        outcome.primary,
        ApplyDisposition::Crashed { committed: false }
    ));
    assert!(held(&f.store).is_empty());
    assert_eq!(
        crate::read_replication_acked_seq(&f.store, "ws", "peer").unwrap(),
        -1
    );
    assert!(apply(&mut f.store, &audit).starts_with("refused: "));
    assert_eq!(held(&f.store), vec![("peer".into(), 0)]);
}

#[test]
fn the_history_lookup_is_keyed_by_workspace_and_document() {
    let steps = |others: i64| {
        let (mut f, [audit, next, _]) = new_owner_holds();
        assert!(apply(&mut f.store, &audit).starts_with("refused: "));
        f.store
            .write_with(&NoFaults, |tx| {
                tx.execute_batch(
                    "DELETE FROM live_audit_held_records; DELETE FROM replication_pending_refusals",
                )
                .map_err(SyncError::persist)?;
                tx.execute(
                    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?1)
                     INSERT INTO replication_log(workspace_id,origin_id,origin_seq,op_kind,payload_json,recorded_at_ms,imported,apply_disposition)
                     SELECT iif(i%2,'elsewhere',r.workspace_id),'other',i,r.op_kind,iif(i%2,r.payload_json,json_set(r.payload_json,'$.objectId','other-'||i)),1,1,'refused'
                     FROM n, replication_log r WHERE r.workspace_id=?2 AND r.origin_id=?3 AND r.origin_seq=?4",
                    params![others, audit.workspace_id, audit.origin_id, audit.origin_seq],
                )
                .map_err(SyncError::persist)
            })
            .unwrap();
        wait_steps(&mut f.store, &next)
    };
    let (few_wait, few) = steps(10);
    let (many_wait, many) = steps(400);
    assert!(few_wait && many_wait);
    assert!(many < few * 2, "{few} steps, then {many}");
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

/// Whether `op` waits on a held audit, and the SQLite steps that took.
fn wait_steps(store: &mut EngineStore, op: &ReplicationEnvelope) -> (bool, u64) {
    let steps = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let counter = steps.clone();
    store
        .hooks_with(|c| {
            c.progress_handler(
                1,
                Some(move || {
                    counter.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                    false
                }),
            )
        })
        .unwrap();
    let wait = SyncError::RetryableState { reason: "waits" };
    let waits = store.read_with(|c| crate::live_audit::waits_on_held(c, op, &wait));
    store
        .hooks_with(|c| c.progress_handler(0, None::<fn() -> bool>))
        .unwrap();
    (
        waits.unwrap().is_some(),
        steps.load(std::sync::atomic::Ordering::Relaxed),
    )
}
