use super::*;
use dohc_engine_domain::WriteText;

#[test]
fn solo_typing_credits_deltas_but_not_full_state_bases() {
    use dohc_engine_domain::{ChangeActorKind, ChangeAttribution};
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    let key = dohc_engine_collab::DocKey::new("ws", "main", "doc").unwrap();
    for is_base in [true, false] {
        let payload = crate::ydoc_update_payload(
            &key,
            "doc.md",
            dohc_engine_collab::ContentKind::Richdoc,
            &"a".repeat(64),
            &"b".repeat(64),
            Some("owner-account"),
            Some(&ChangeAttribution {
                actor_kind: ChangeActorKind::Human,
                on_behalf_of: Some("owner-account".into()),
                depth: 0,
                run: None,
                agent_run_id: None,
            }),
            is_base,
        );
        engine
            .write_with(&NoFaults, |tx| {
                journal_local_op_in_tx(tx, "ws", "ydoc.update", &payload, 2000)
            })
            .unwrap();
    }
    let rows = list_replication_ops(&engine, "ws", "local", 0, 10).unwrap();
    assert_eq!(rows.len(), 2);
    assert!(rows[0].payload.get("authorContext").is_none());
    assert_eq!(
        rows[1].payload["authorContext"],
        json!({"kind":"account","accountId":"owner-account"})
    );
}

fn queue_legacy_moment(engine: &mut EngineStore, authors: serde_json::Value) -> serde_json::Value {
    queue_legacy_moment_as(engine, "record-moment", authors)
}

fn queue_legacy_moment_as(
    engine: &mut EngineStore,
    moment_id: &str,
    authors: serde_json::Value,
) -> serde_json::Value {
    seed_identity(engine);
    VersionedTextStore::new(engine)
        .ensure_main_version("ws", "main", 1000, &NoFaults)
        .unwrap();
    VersionedTextStore::new(engine)
        .write_text(
            &WriteText {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: "record".into(),
                path: "tasks/record.md".into(),
                text: "hand-made record".into(),
                moment_id: moment_id.into(),
                metadata_origin: "local-file".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: Some(serde_json::to_string(&authors).unwrap()),
                now_ms: 2000,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    let mut legacy = serde_json::Value::Null;
    engine
        .write_with(&NoFaults, |tx| {
            let (mut payload, recorded_at_ms) =
                crate::outbound::moment_append_payload_in_tx(tx, "ws", moment_id)?;
            // Restore the affected build's already-serialized author list.
            payload["authors"] = authors;
            payload
                .as_object_mut()
                .unwrap()
                .remove("attributionUnavailable");
            payload["metadata"]["summary"] = serde_json::Value::Null;
            journal_local_op_in_tx(tx, "ws", "moment.append", &payload, recorded_at_ms)?;
            legacy = payload;
            Ok::<_, SyncError>(())
        })
        .unwrap();
    legacy
}

fn queue_fresh_moment_as(engine: &mut EngineStore, moment_id: &str, authors: &serde_json::Value) {
    seed_identity(engine);
    VersionedTextStore::new(engine)
        .ensure_main_version("ws", "main", 1000, &NoFaults)
        .unwrap();
    VersionedTextStore::new(engine)
        .write_text(
            &WriteText {
                workspace_id: "ws".into(),
                version_id: "main".into(),
                object_id: "record".into(),
                path: "tasks/record.md".into(),
                text: "hand-made record".into(),
                moment_id: moment_id.into(),
                metadata_origin: "local-file".into(),
                metadata_summary: None,
                metadata_correlation_id: None,
                author_json: Some(authors.to_string()),
                now_ms: 2000,
                request_id: None,
            },
            &NoFaults,
        )
        .unwrap();
    engine
        .write_with(&NoFaults, |tx| {
            crate::journal_moment_append_in_tx(tx, "ws", moment_id)
        })
        .unwrap();
}

const PRIVATE_AUTHOR_FIELDS: [&str; 5] = [
    r#""named""#,
    r#""public""#,
    "grantId",
    "userId",
    "principalId",
];

#[test]
fn a_fresh_journal_publishes_unproved_shared_credit_as_unavailable() {
    let agent = json!({"kind":"agent","agentId":"writer","onBehalfOf":"owner","depth":0});
    let named = json!({"kind":"named","userId":"ana","grantId":"grant","grantGeneration":1});
    let link = json!({"kind":"link","grantId":"grant","grantGeneration":1,"principalId":"holder"});
    let public = json!({"kind":"public","principalId":"holder","grantId":"grant"});
    let person = json!({"kind":"human","humanId":"recipient","humanName":"Recipient"});
    let settlement = format!("moment-ydoc-{}", "a".repeat(64));
    for (moment_id, authors, published) in [
        (settlement.as_str(), json!([agent, named]), None),
        ("record-moment", json!([agent, link]), None),
        (settlement.as_str(), json!([public]), None),
        (settlement.as_str(), json!([person, agent, named]), None),
        (settlement.as_str(), json!([agent]), Some(json!([agent]))),
    ] {
        for native_settlements in [true, false] {
            let (_scratch, _path, mut engine) = open_store();
            queue_fresh_moment_as(&mut engine, moment_id, &authors);
            let mut ops = list_replication_ops(&engine, "ws", "local", -1, 10).unwrap();
            assert_eq!(ops[1].op_kind, "moment.append");
            let journaled = ops[1].payload.to_string();
            assert!(
                !PRIVATE_AUTHOR_FIELDS
                    .iter()
                    .any(|field| journaled.contains(field))
            );

            crate::outbound::repair_queued_moment_authors(
                &mut engine,
                &mut ops,
                &NoFaults,
                native_settlements,
            )
            .unwrap();
            assert_eq!(
                ops[1].payload.get("authors"),
                published.as_ref(),
                "{moment_id} {native_settlements}"
            );
            assert_eq!(
                ops[1].payload.get("attributionUnavailable").is_some(),
                published.is_none(),
                "{moment_id} {native_settlements}"
            );
            // The wire payload is durable before sending, so an echo matches.
            assert_eq!(
                list_replication_ops(&engine, "ws", "local", -1, 10).unwrap(),
                ops
            );
            let repaired = ops.clone();
            crate::outbound::repair_queued_moment_authors(
                &mut engine,
                &mut ops,
                &NoFaults,
                native_settlements,
            )
            .unwrap();
            assert_eq!(ops, repaired);
            let wire = ops[1].payload.to_string();
            for field in PRIVATE_AUTHOR_FIELDS {
                assert!(!wire.contains(field), "{field} in {wire}");
            }
            let history = VersionedTextStore::new(&mut engine)
                .get_moment("ws", moment_id)
                .unwrap()
                .unwrap();
            if published.is_some() {
                assert_eq!(
                    serde_json::from_str::<serde_json::Value>(
                        history.author_json.as_deref().unwrap()
                    )
                    .unwrap(),
                    authors
                );
            } else {
                assert_eq!(history.author_json, None);
                assert_eq!(
                    history.metadata_summary.as_deref(),
                    Some("Attribution unavailable")
                );
            }
        }
    }
}

#[test]
fn a_crashed_queued_author_repair_sends_nothing_and_recovers_on_retry() {
    let (_scratch, path, mut engine) = open_store();
    let legacy = queue_legacy_moment(
        &mut engine,
        json!([{"kind":"human","humanId":"person","humanName":"Person"}]),
    );
    let client = RelaySyncClient::new(FakeRelay::default());
    let faults = ScriptedFaults::crash_at(FaultPoint::StorageBeforePersist);
    assert!(
        client
            .push_workspace(&mut engine, "ws", faults.as_ref(), &NoLiveLeases, 2001, 0)
            .is_err()
    );
    assert!(client.transport().pushes.lock().unwrap().is_empty());
    drop(engine);
    let mut engine = EngineStore::open(&path, 2002).unwrap();
    assert_eq!(
        list_replication_ops(&engine, "ws", "local", 0, 10).unwrap()[0].payload,
        legacy
    );
    client
        .push_workspace(&mut engine, "ws", &NoFaults, &NoLiveLeases, 2003, 0)
        .unwrap();
    assert_eq!(
        client.transport().pushes.lock().unwrap()[0].ops[1].payload["authors"],
        serde_json::Value::Null
    );
    assert_eq!(
        client.transport().pushes.lock().unwrap()[0].ops[1].payload["attributionUnavailable"]["reason"],
        "unproven-hosted-authors"
    );
}

#[test]
fn service_host_author_repair_refuses_unproved_relay_identities() {
    // Even a native live settlement carries relay identities only with a proof.
    let settlement = format!("moment-ydoc-{}", "a".repeat(64));
    let (_scratch, _path, mut engine) = open_store();
    let public = json!([
        {"kind":"human","humanId":"recipient","humanName":"Recipient"},
        {"kind":"link","publicPrincipalId":"public_1","label":"Anonymous"},
        {"kind":"agent","agentId":"writer","agentName":"Writer","onBehalfOf":"recipient","depth":1},
        {"kind":"unattributed"}
    ]);
    // The grant authority this computer credited beside the public snapshot.
    let mut authors = public.clone();
    authors.as_array_mut().unwrap().extend([
        json!({"kind":"named","userId":"recipient","grantId":"grant","grantGeneration":1}),
        json!({"kind":"link","grantId":"grant","grantGeneration":1,"principalId":"holder"}),
        json!({"kind":"public","principalId":"holder","grantId":"grant"}),
    ]);
    let legacy = queue_legacy_moment_as(&mut engine, &settlement, authors.clone());
    engine
        .write_with(&NoFaults, |tx| {
            let (payload, _) = crate::outbound::moment_append_payload_in_tx(tx, "ws", &settlement)?;
            assert!(payload.get("authors").is_none());
            assert_eq!(
                payload["attributionUnavailable"]["reason"],
                "unproven-hosted-authors"
            );
            Ok::<_, SyncError>(())
        })
        .unwrap();
    let mut ops = list_replication_ops(&engine, "ws", "local", -1, 10).unwrap();
    assert_eq!(ops[1].payload, legacy);
    crate::outbound::repair_queued_moment_authors(&mut engine, &mut ops, &NoFaults, true).unwrap();
    let mut expected = legacy;
    crate::outbound::mark_unproven_hosted_authors(&mut expected);
    assert_eq!(ops[1].payload, expected);
    assert_eq!(
        list_replication_ops(&engine, "ws", "local", -1, 10).unwrap(),
        ops
    );
    let moment = VersionedTextStore::new(&mut engine)
        .get_moment("ws", &settlement)
        .unwrap()
        .unwrap();
    assert_eq!(moment.author_json, None);
    assert_eq!(
        moment.metadata_summary.as_deref(),
        Some("Attribution unavailable")
    );
}
