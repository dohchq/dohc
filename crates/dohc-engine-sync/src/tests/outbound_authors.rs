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

#[test]
fn ordinary_update_context_does_not_infer_a_person_for_declared_work() {
    use dohc_engine_domain::{ChangeActorKind, ChangeAttribution};
    let key = dohc_engine_collab::DocKey::new("ws", "main", "doc").unwrap();
    for (actor, kind) in [
        (Some("local:installation"), ChangeActorKind::Human),
        (None, ChangeActorKind::Human),
        (Some("agent"), ChangeActorKind::Agent),
        (Some("automation"), ChangeActorKind::Automation),
    ] {
        let attribution = ChangeAttribution {
            actor_kind: kind,
            on_behalf_of: Some("owner-account".into()),
            depth: 0,
            run: None,
            agent_run_id: (kind == ChangeActorKind::Agent).then(|| "run-1".to_owned()),
        };
        let payload = crate::ydoc_update_payload(
            &key,
            "doc.md",
            dohc_engine_collab::ContentKind::Richdoc,
            &"a".repeat(64),
            &"b".repeat(64),
            actor,
            Some(&attribution),
            false,
        );
        assert!(payload.get("authorContext").is_none());
        assert_eq!(
            payload["attribution"],
            serde_json::to_value(attribution).unwrap()
        );
    }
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
fn queued_human_and_shared_authors_are_durably_repaired_before_push_and_echo() {
    for authors in [
        json!([{"kind":"human","humanId":"person"}]),
        json!([{"kind":"human","humanId":"recipient","humanName":"Recipient"}]),
        json!([{"kind":"link","publicPrincipalId":"recipient","label":"Edit link"}]),
        json!([{"kind":"human","humanId":"recipient","humanName":"Recipient"},{"kind":"unattributed"}]),
        json!([{"kind":"link","linkId":"link"},{"kind":"named","userId":"recipient"}]),
        json!([{"kind":"human","humanId":"person"},{"kind":"agent","agentId":"agent","onBehalfOf":"owner"}]),
        // Without a settlement proof, the grant authority a shared change was
        // accepted under, and a relay-admitted snapshot, mark the moment unavailable.
        json!([{"kind":"named","userId":"ana","grantId":"grant","grantGeneration":1}]),
        json!([{"kind":"agent","agentId":"agent","onBehalfOf":"owner"},{"kind":"link","grantId":"grant","grantGeneration":1,"principalId":"holder"}]),
        json!([{"kind":"human","humanId":"owner","humanName":"Owner"},{"kind":"agent","agentId":"writer","onBehalfOf":"owner","depth":0}]),
        json!([{"kind":"link","publicPrincipalId":"public_1","label":"Anonymous"},{"kind":"agent","agentId":"writer","agentName":"Writer"}]),
    ] {
        let (_scratch, path, mut engine) = open_store();
        let original_authors = authors.clone();
        let mut expected = queue_legacy_moment(&mut engine, authors);
        crate::outbound::mark_unproven_hosted_authors(&mut expected);
        crate::outbound::omit_client_identity_authors(&mut expected);
        let client = RelaySyncClient::new(FakeRelay::default());
        let faults = ScriptedFaults::crash_at(FaultPoint::SyncAfterPushBeforeCursorPersist);
        assert_eq!(
            client
                .push_workspace(&mut engine, "ws", faults.as_ref(), &NoLiveLeases, 2001, 0)
                .unwrap(),
            SyncPassOutcome::CrashedAfterRemoteCommit
        );
        let first = client.transport().pushes.lock().unwrap()[0].ops.clone();
        let repaired = &first[1].payload;
        assert_eq!(repaired, &expected);
        // The relay's log routes take only a client's own agents and
        // automations, and the exact unattributed marker.
        assert!(
            repaired
                .get("authors")
                .and_then(serde_json::Value::as_array)
                .is_none_or(|authors| authors.iter().all(|author| {
                    matches!(author["kind"].as_str(), Some("agent" | "automation"))
                        || author == &json!({"kind":"unattributed"})
                }))
        );
        drop(engine);
        let mut engine = EngineStore::open(&path, 2002).unwrap();
        let stored = list_replication_ops(&engine, "ws", "local", 0, 10).unwrap();
        assert_eq!(&stored[0].payload, repaired);
        let history = VersionedTextStore::new(&mut engine)
            .get_moment("ws", "record-moment")
            .unwrap()
            .unwrap();
        if expected.get("attributionUnavailable").is_some() {
            assert_eq!(history.author_json, None);
            assert_eq!(
                history.metadata_summary.as_deref(),
                Some("Attribution unavailable")
            );
        } else {
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(history.author_json.as_deref().unwrap())
                    .unwrap(),
                original_authors
            );
        }
        client
            .push_workspace(&mut engine, "ws", &NoFaults, &NoLiveLeases, 2003, 0)
            .unwrap();
        assert_eq!(client.transport().pushes.lock().unwrap()[1].ops, first);
        *client.transport().pull.lock().unwrap() = Some(PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: first,
            next_cursor: 2,
            has_more: false,
        });
        client
            .pull_chat_workspace(
                &mut engine,
                &mut WriterDocCache::new(),
                "ws",
                &NoFaults,
                &NoLiveLeases,
                2004,
            )
            .expect("exact own echo must not diverge");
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

fn assert_unproven_authors_marked_before_first_push(authors: serde_json::Value) {
    for native_settlements in [false, true] {
        let (_scratch, path, mut engine) = open_store();
        queue_legacy_moment(&mut engine, authors.clone());
        engine
            .write_with(&NoFaults, |tx| {
                let (payload, _) =
                    crate::outbound::moment_append_payload_in_tx(tx, "ws", "record-moment")?;
                assert!(payload.get("authors").is_none());
                assert_eq!(
                    payload["attributionUnavailable"]["reason"],
                    "unproven-hosted-authors"
                );
                Ok::<_, SyncError>(())
            })
            .unwrap();
        let mut ops = list_replication_ops(&engine, "ws", "local", -1, 10).unwrap();
        crate::outbound::repair_queued_moment_authors(
            &mut engine,
            &mut ops,
            &NoFaults,
            native_settlements,
        )
        .unwrap();
        assert!(ops[1].payload.get("authors").is_none());
        assert_eq!(
            ops[1].payload["attributionUnavailable"]["reason"],
            "unproven-hosted-authors"
        );
        drop(engine);
        let mut engine = EngineStore::open(&path, 2001).unwrap();
        assert_eq!(
            list_replication_ops(&engine, "ws", "local", -1, 10).unwrap(),
            ops
        );
        let moment = VersionedTextStore::new(&mut engine)
            .get_moment("ws", "record-moment")
            .unwrap()
            .unwrap();
        assert_eq!(moment.author_json, None);
        assert_eq!(
            moment.metadata_summary.as_deref(),
            Some("Attribution unavailable")
        );
        let client = RelaySyncClient::new(FakeRelay::default());
        client
            .push_workspace(&mut engine, "ws", &NoFaults, &NoLiveLeases, 2002, 0)
            .unwrap();
        let pushed = client.transport().pushes.lock().unwrap()[0].ops.clone();
        assert_eq!(pushed, ops);
        *client.transport().pull.lock().unwrap() = Some(PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: pushed,
            next_cursor: 2,
            has_more: false,
        });
        client
            .pull_chat_workspace(
                &mut engine,
                &mut WriterDocCache::new(),
                "ws",
                &NoFaults,
                &NoLiveLeases,
                2003,
            )
            .expect("the first repaired push must have an exact own echo");
    }
}

#[test]
fn public_and_named_authors_are_marked_before_first_push() {
    for author in [
        json!({"kind":"public","principalId":"holder","grantId":"grant"}),
        json!({"kind":"named","userId":"recipient","grantId":"grant","grantGeneration":1}),
    ] {
        assert_unproven_authors_marked_before_first_push(json!([author]));
    }
}

#[test]
fn new_moment_payload_omits_installation_delegation_without_changing_history() {
    let (_scratch, _path, mut engine) = open_store();
    let authors = json!([
        {"kind":"human","humanId":"local:123"},
        {"kind":"agent","agentId":"agent","onBehalfOf":"local:123","depth":2},
        {"kind":"automation","automationId":"rule","onBehalfOf":"local:123","depth":3},
        {"kind":"agent","agentId":"account-agent","onBehalfOf":"account"}
    ]);
    queue_legacy_moment(&mut engine, authors.clone());
    engine
        .write_with(&NoFaults, |tx| {
            let (payload, _) =
                crate::outbound::moment_append_payload_in_tx(tx, "ws", "record-moment")?;
            assert_eq!(
                payload["authors"],
                json!([
                    {"kind":"agent","agentId":"agent","depth":2},
                    {"kind":"automation","automationId":"rule","depth":3},
                    {"kind":"agent","agentId":"account-agent","onBehalfOf":"account"}
                ])
            );
            Ok::<_, SyncError>(())
        })
        .unwrap();
    let history = VersionedTextStore::new(&mut engine)
        .get_moment("ws", "record-moment")
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(history.author_json.as_deref().unwrap()).unwrap(),
        authors
    );
}
