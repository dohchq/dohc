use super::*;

fn decision_winner(engine: &EngineStore) -> (String, i64, String, i64) {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT state, at_ms, origin_id, origin_seq FROM chat_decisions \
                 WHERE workspace_id = 'ws' AND message_id = 'message'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("decision winner")
}

#[test]
fn decision_lww_is_permutation_convergent_and_resolved_wins_ties() {
    let ops = [
        envelope(
            "alpha",
            0,
            "chat.decision.set",
            decision_payload("open", 100, None),
        ),
        envelope(
            "beta",
            0,
            "chat.decision.set",
            decision_payload("resolved", 100, Some("resolver")),
        ),
        envelope(
            "omega",
            0,
            "chat.decision.set",
            decision_payload("open", 100, None),
        ),
    ];
    let permutations = [
        [0usize, 1, 2],
        [0, 2, 1],
        [1, 0, 2],
        [1, 2, 0],
        [2, 0, 1],
        [2, 1, 0],
    ];
    let mut winners = Vec::new();
    for order in permutations {
        let (_scratch, _path, mut engine) = open_store();
        for index in order {
            apply_chat_envelope(&mut engine, &ops[index], &NoFaults).expect("apply");
        }
        winners.push(decision_winner(&engine));
    }
    assert!(
        winners.iter().all(|winner| winner == &winners[0]),
        "using arrival order or origin before resolvedRank -> equal-time peers disagree or an open cell beats resolved."
    );
    assert_eq!(winners[0].0, "resolved");
    assert_eq!(winners[0].2, "beta");
}

fn imported_chat_fixture(engine: &mut EngineStore, origin: &str) {
    let operations = [
        envelope(
            origin,
            0,
            "chat.channel.create",
            json!({
                "channelId": "channel-imported",
                "name": "Imported",
                "slug": "imported",
                "kind": "channel",
                "createdAtMs": 10
            }),
        ),
        envelope(
            origin,
            1,
            "chat.thread.create",
            json!({
                "threadId": "thread-imported",
                "title": "Imported thread",
                "createdAtMs": 20,
                "channelSlug": "imported",
                "channelWireId": "channel-imported"
            }),
        ),
        envelope(
            origin,
            2,
            "chat.message.append",
            json!({
                "messageId": "message-imported",
                "threadId": "thread-imported",
                "authorKind": "human",
                "authorDisplayName": "Ada",
                "body": "Opening",
                "createdAtMs": 20
            }),
        ),
    ];
    for operation in operations {
        apply_chat_envelope(engine, &operation, &NoFaults).expect("fixture operation");
    }
}

fn pending_chat_coordinate_count(engine: &EngineStore) -> i64 {
    engine
        .read_with(|conn| {
            conn.query_row("SELECT COUNT(*) FROM chat_pending_replication", [], |row| {
                row.get(0)
            })
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("pending chat coordinate count")
}

/// The relay's origin for `link_message_payload`'s link principal.
const LINK_ORIGIN: &str = "relay:share-link:principal-1";

fn link_message_payload(message_id: &str, body: &str) -> serde_json::Value {
    json!({
        "messageId": message_id,
        "threadId": "thread-imported",
        "authorKind": "link",
        "authorDisplayName": "Guest",
        "linkGrantId": "grant-1",
        "linkPrincipalId": "principal-1",
        "body": body,
        "createdAtMs": 30,
    })
}

#[test]
fn a_link_message_with_an_account_or_without_its_link_is_refused() {
    let (_scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "peer");
    let mut forged = Vec::new();
    for (field, value) in [
        ("authorUserId", json!("ana")),
        ("authorOwnerDisplayName", json!("Ana")),
        ("origin", json!("cli")),
        ("chainDepth", json!(1)),
        ("work", json!({"status": "working"})),
        ("linkGrantId", json!(" grant-1")),
        ("linkPrincipalId", json!("")),
        ("linkPrincipalId", json!("principal-2")),
        ("agentConnectionId", json!("")),
        ("agentConnectionId", json!(" connection-1")),
        ("agentConnectionId", json!(1)),
        ("authorKind", json!("human")),
        ("messageId", json!("forged")),
    ] {
        let mut payload = link_message_payload("link-message:forged", "Hi");
        payload[field] = value;
        forged.push(payload);
    }
    for field in ["linkGrantId", "linkPrincipalId"] {
        let mut payload = link_message_payload("link-message:forged", "Hi");
        payload.as_object_mut().expect("payload").remove(field);
        forged.push(payload);
    }
    forged.push(link_message_payload(
        "link-message:forged",
        &"a".repeat(dohc_engine_domain::chats::MAX_LINK_MESSAGE_BODY_BYTES + 1),
    ));
    let next = forged.len() as i64;
    for (seq, payload) in forged.into_iter().enumerate() {
        let op = envelope(LINK_ORIGIN, seq as i64, "chat.message.append", payload);
        assert_invalid_refusal!(apply_chat_envelope(&mut engine, &op, &NoFaults));
    }
    for origin in [
        "relay-link",
        "relay:share-link:principal-2",
        "relay:share-link:",
    ] {
        let op = envelope(
            origin,
            0,
            "chat.message.append",
            link_message_payload("link-message:forged", "Hi"),
        );
        assert_invalid_refusal!(apply_chat_envelope(&mut engine, &op, &NoFaults));
    }
    let stored: i64 = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM chat_messages WHERE message_id IN ('forged', 'link-message:forged')",
                [],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("forged count");
    assert_eq!(stored, 0);
    let at_cap = envelope(
        LINK_ORIGIN,
        next,
        "chat.message.append",
        link_message_payload(
            "link-message:at-cap",
            &"a".repeat(dohc_engine_domain::chats::MAX_LINK_MESSAGE_BODY_BYTES),
        ),
    );
    assert_eq!(
        apply_chat_envelope(&mut engine, &at_cap, &NoFaults).expect("link message at the cap"),
        ApplyOutcome::new(ApplyDisposition::Applied(Vec::new()))
    );
}

const PERSONAL_AGENT: &str = "p-aaaaaaaaaaaaaaaaaaaaaaaaaa";
const PERSONAL_ORIGIN: &str = "relay:personal-agent:p-aaaaaaaaaaaaaaaaaaaaaaaaaa";

/// The personal agent's DM as the relay appends it when a workspace enters
/// the agent's reach.
fn personal_dm_payload(agent_id: &str) -> serde_json::Value {
    json!({
        "channelId": format!("personal-dm:{agent_id}"),
        "name": "Helper",
        "slug": format!("my-agent-{agent_id}"),
        "kind": "agent",
        "createdAtMs": 10,
        "wireId": format!("channel_wire_agent_v1_{agent_id}"),
    })
}

fn personal_message_payload(message_id: &str, thread_id: &str) -> serde_json::Value {
    json!({
        "messageId": message_id,
        "threadId": thread_id,
        "authorKind": "agent",
        "authorDisplayName": "Helper",
        "authorUserId": "ana",
        "authorAgentId": PERSONAL_AGENT,
        "agentConnectionId": "connection-1",
        "body": "Done",
        "createdAtMs": 30,
    })
}

fn personal_thread_payload(thread_id: &str, wire_id: &str) -> serde_json::Value {
    json!({
        "threadId": thread_id,
        "title": "",
        "createdAtMs": 25,
        "channelWireId": wire_id,
        "lane": "chat"
    })
}

fn message_connections(engine: &EngineStore, message_id: &str) -> (Option<String>, Option<String>) {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT agent_connection_id, personal_agent_connection_id FROM chat_messages \
                 WHERE workspace_id = 'ws' AND message_id = ?1",
                [message_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("message connections")
}

#[test]
fn a_personal_agent_posts_only_where_the_relay_lets_it() {
    let (_scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "peer");
    let applied = || ApplyOutcome::new(ApplyDisposition::Applied(Vec::new()));
    let other = "p-bbbbbbbbbbbbbbbbbbbbbbbbbb";
    let other_origin = format!("relay:personal-agent:{other}");
    let own_wire = dohc_engine_domain::chats::agent_channel_wire_id(PERSONAL_AGENT);
    let other_wire = dohc_engine_domain::chats::agent_channel_wire_id(other);
    let dm_thread = |thread_id: &str| {
        json!({
            "threadId": thread_id,
            "title": "",
            "createdAtMs": 21,
            "channelSlug": "ben",
            "channelWireId": "dm-person-wire"
        })
    };
    let setup = [
        envelope(
            "peer",
            3,
            "chat.channel.create",
            json!({
                "channelId": "dm-person",
                "name": "Ben",
                "slug": "ben",
                "kind": "dm",
                "createdAtMs": 11,
                "wireId": "dm-person-wire"
            }),
        ),
        envelope("peer", 4, "chat.thread.create", dm_thread("thread-dm")),
        envelope(
            "peer",
            5,
            "chat.thread.create",
            json!({
                "threadId": "thread-file",
                "title": "About a file",
                "createdAtMs": 22,
                "linkedObjectId": "object-a",
                "linkedAtMs": 22
            }),
        ),
        envelope(
            &other_origin,
            0,
            "chat.channel.create",
            personal_dm_payload(other),
        ),
        envelope(
            &other_origin,
            1,
            "chat.thread.create",
            personal_thread_payload("personal-thread:other", &other_wire),
        ),
        envelope(
            PERSONAL_ORIGIN,
            0,
            "chat.channel.create",
            personal_dm_payload(PERSONAL_AGENT),
        ),
        envelope(
            PERSONAL_ORIGIN,
            1,
            "chat.thread.create",
            personal_thread_payload("personal-thread:own", &own_wire),
        ),
    ];
    for op in &setup {
        assert_eq!(
            apply_chat_envelope(&mut engine, op, &NoFaults).expect(&op.op_kind),
            applied()
        );
    }
    for (seq, (message_id, thread_id)) in [
        ("personal-message:own", "personal-thread:own"),
        ("personal-message:group", "thread-imported"),
        ("personal-message:file", "thread-file"),
    ]
    .into_iter()
    .enumerate()
    {
        let op = envelope(
            PERSONAL_ORIGIN,
            2 + seq as i64,
            "chat.message.append",
            personal_message_payload(message_id, thread_id),
        );
        assert_eq!(
            apply_chat_envelope(&mut engine, &op, &NoFaults).expect(message_id),
            applied(),
            "{thread_id}"
        );
    }
    for (seq, (message_id, thread_id)) in [
        ("personal-message:dm", "thread-dm"),
        ("personal-message:other", "personal-thread:other"),
    ]
    .into_iter()
    .enumerate()
    {
        let op = envelope(
            PERSONAL_ORIGIN,
            5 + seq as i64,
            "chat.message.append",
            personal_message_payload(message_id, thread_id),
        );
        assert_invalid_refusal!(apply_chat_envelope(&mut engine, &op, &NoFaults));
    }

    let early = envelope(
        PERSONAL_ORIGIN,
        7,
        "chat.message.append",
        personal_message_payload("personal-message:early", "thread-dm-late"),
    );
    assert_eq!(
        apply_chat_envelope(&mut engine, &early, &NoFaults).expect("waiting post"),
        applied()
    );
    assert_eq!(pending_chat_coordinate_count(&engine), 1);
    let late = envelope("peer", 6, "chat.thread.create", dm_thread("thread-dm-late"));
    let ApplyOutcome {
        primary,
        refusals,
        sharing_declined,
    } = apply_chat_envelope(&mut engine, &late, &NoFaults).expect("late DM thread");
    assert!(sharing_declined.is_empty());
    assert_eq!(primary, ApplyDisposition::Applied(Vec::new()));
    assert_eq!(
        refusals,
        vec![ReplicationRefusal {
            workspace_id: "ws".to_owned(),
            origin_id: PERSONAL_ORIGIN.to_owned(),
            origin_seq: 7,
            op_kind: "chat.message.append".to_owned(),
            reason: RefusalReason::InvalidInput {
                reason: "pending personal agent post is in a chat it can't post in".to_owned(),
            },
        }]
    );
    assert_eq!(pending_chat_coordinate_count(&engine), 0);

    for (seq, (thread_id, wire_id)) in [
        ("thread-before-dm", "dm-later-wire"),
        ("thread-before-group", "group-later-wire"),
    ]
    .into_iter()
    .enumerate()
    {
        let thread = envelope(
            "peer",
            7 + seq as i64,
            "chat.thread.create",
            json!({
                "threadId": thread_id,
                "title": "Early",
                "createdAtMs": 23,
                "channelWireId": wire_id
            }),
        );
        assert_eq!(
            apply_chat_envelope(&mut engine, &thread, &NoFaults).expect(thread_id),
            applied()
        );
        let post = envelope(
            PERSONAL_ORIGIN,
            8 + seq as i64,
            "chat.message.append",
            personal_message_payload(&format!("personal-message:{thread_id}"), thread_id),
        );
        assert_eq!(
            apply_chat_envelope(&mut engine, &post, &NoFaults).expect(thread_id),
            applied()
        );
    }
    assert_eq!(pending_chat_coordinate_count(&engine), 2);
    let later_chat = |seq: i64, kind: &str, wire_id: &str| {
        envelope(
            "peer",
            seq,
            "chat.channel.create",
            json!({
                "channelId": wire_id,
                "name": "Later",
                "slug": wire_id,
                "kind": kind,
                "createdAtMs": 24,
                "wireId": wire_id
            }),
        )
    };
    let ApplyOutcome {
        primary,
        refusals,
        sharing_declined,
    } = apply_chat_envelope(
        &mut engine,
        &later_chat(9, "dm", "dm-later-wire"),
        &NoFaults,
    )
    .expect("the DM's create");
    assert!(sharing_declined.is_empty());
    assert_eq!(primary, ApplyDisposition::Applied(Vec::new()));
    assert_eq!(
        refusals,
        vec![ReplicationRefusal {
            workspace_id: "ws".to_owned(),
            origin_id: PERSONAL_ORIGIN.to_owned(),
            origin_seq: 8,
            op_kind: "chat.message.append".to_owned(),
            reason: RefusalReason::InvalidInput {
                reason: "pending personal agent post is in a chat it can't post in".to_owned(),
            },
        }],
        "a post in a thread whose DM hadn't arrived lands in the DM"
    );
    assert_eq!(pending_chat_coordinate_count(&engine), 1);
    assert_eq!(
        apply_chat_envelope(
            &mut engine,
            &later_chat(10, "channel", "group-later-wire"),
            &NoFaults
        )
        .expect("the Group's create"),
        applied()
    );
    assert_eq!(pending_chat_coordinate_count(&engine), 0);
    assert_eq!(
        message_connections(&engine, "personal-message:thread-before-group"),
        (None, Some("connection-1".to_owned()))
    );

    let stored: i64 = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM chat_messages WHERE message_id IN \
                 ('personal-message:dm', 'personal-message:other', 'personal-message:early', \
                  'personal-message:thread-before-dm')",
                [],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("refused post count");
    assert_eq!(stored, 0);
}

fn applied_claims(
    outcome: Result<ApplyOutcome<Vec<dohc_engine_domain::AutomationClaim>>, SyncError>,
) -> Vec<dohc_engine_domain::AutomationClaim> {
    match outcome.expect("apply") {
        ApplyOutcome {
            primary: ApplyDisposition::Applied(claims),
            refusals,
            sharing_declined,
        } if refusals.is_empty() && sharing_declined.is_empty() => claims,
        other => panic!("expected an applied message: {other:?}"),
    }
}

fn subscribe_imported_group(engine: &mut EngineStore) {
    let channel_id: String = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT channel_id FROM chat_threads WHERE thread_id = 'thread-imported'",
                [],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("imported Group");
    dohc_engine_domain::watch_automation_groups(
        engine,
        "ws",
        &dohc_engine_domain::AutomationGroupWatch {
            generation: 0,
            subscriptions: vec![dohc_engine_domain::AutomationGroupSubscription {
                automation_id: "collection:object-tasks#task".to_owned(),
                channel_id,
                starts_with: Some("/task".to_owned()),
            }],
            relay: None,
        },
        1,
        &NoFaults,
    )
    .expect("watch");
}

fn group_message(
    origin: &str,
    seq: i64,
    message_id: &str,
    thread_id: &str,
    author_kind: &str,
    body: &str,
) -> ReplicationEnvelope {
    let mut payload = json!({
        "messageId": message_id,
        "threadId": thread_id,
        "authorKind": author_kind,
        "authorDisplayName": "Ana",
        "authorUserId": "ana",
        "body": body,
        "createdAtMs": 30 + seq,
    });
    if author_kind == "automation" {
        payload["authorOwnerDisplayName"] = json!("Ana");
    }
    envelope(origin, seq, "chat.message.append", payload)
}

#[test]
fn an_applied_group_message_claims_once_however_it_arrives() {
    use dohc_engine_domain::{AutomationChangeKind, AutomationTrigger, ChangeActorKind};

    let (_scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "peer");
    subscribe_imported_group(&mut engine);

    let member = group_message(
        "peer",
        3,
        "m-ana",
        "thread-imported",
        "human",
        " /task Buy tickets",
    );
    let claims = applied_claims(apply_chat_envelope(&mut engine, &member, &NoFaults));
    assert_eq!(claims.len(), 1);
    assert_eq!(claims[0].automation_id, "collection:object-tasks#task");
    assert_eq!(
        claims[0].trigger,
        AutomationTrigger::Key {
            key: "message:m-ana".to_owned()
        }
    );
    assert_eq!(claims[0].record_id, None);
    assert_eq!(claims[0].created_at_ms, 33, "dated when it was written");
    assert_eq!(claims[0].depth, 0);
    assert_eq!(claims[0].change.kind, AutomationChangeKind::Message);
    assert_eq!(claims[0].change.actor_kind, Some(ChangeActorKind::Human));
    assert_eq!(claims[0].change.on_behalf_of.as_deref(), Some("ana"));

    let second_lane = group_message(
        "share-lane",
        0,
        "m-ana",
        "thread-imported",
        "human",
        " /task Buy tickets",
    );
    assert!(
        applied_claims(apply_chat_envelope(&mut engine, &second_lane, &NoFaults)).is_empty(),
        "the same message from a second lane claims nothing"
    );
    let other = group_message("peer", 4, "m-hello", "thread-imported", "human", "hello");
    assert!(applied_claims(apply_chat_envelope(&mut engine, &other, &NoFaults)).is_empty());

    let automated = group_message(
        "peer",
        5,
        "m-auto",
        "thread-imported",
        "automation",
        "/task From Ana's automation",
    );
    let claims = applied_claims(apply_chat_envelope(&mut engine, &automated, &NoFaults));
    assert_eq!(claims.len(), 1);
    assert_eq!(claims[0].depth, 1, "an automation message without a depth");
    assert_eq!(claims[0].change.author_origin_id, None);
    assert_eq!(
        claims[0].change.actor_kind,
        Some(ChangeActorKind::Automation)
    );

    // The depth another computer sends keeps a chain's count, within the cap,
    // so two people's automations answering each other stop at the cap.
    let mut deeper = group_message(
        "peer",
        6,
        "m-deeper",
        "thread-imported",
        "automation",
        "/task Deeper",
    );
    deeper.payload["chainDepth"] = json!(3);
    let claims = applied_claims(apply_chat_envelope(&mut engine, &deeper, &NoFaults));
    assert_eq!(claims[0].depth, 3);
    assert!(!claims[0].chain_stopped());
    let mut high = group_message(
        "peer",
        7,
        "m-high",
        "thread-imported",
        "automation",
        "/task High",
    );
    high.payload["chainDepth"] = json!(9);
    let claims = applied_claims(apply_chat_envelope(&mut engine, &high, &NoFaults));
    assert_eq!(
        claims[0].depth,
        dohc_engine_domain::AUTOMATION_CHAIN_DEPTH_CAP
    );
    assert!(
        claims[0].chain_stopped(),
        "a high depth only stops the chain"
    );
    // An agent an automation woke on another computer posts at its run's
    // depth, so the chain keeps its count here too.
    let mut woken = group_message(
        "peer",
        8,
        "m-woken",
        "thread-imported",
        "agent",
        "/task From Ana's agent",
    );
    woken.payload["authorOwnerDisplayName"] = json!("Ana");
    woken.payload["chainDepth"] = json!(3);
    let claims = applied_claims(apply_chat_envelope(&mut engine, &woken, &NoFaults));
    assert_eq!(claims[0].depth, 3);
    assert_eq!(claims[0].change.actor_kind, Some(ChangeActorKind::Agent));

    let early = group_message(
        "early-peer",
        0,
        "m-early",
        "late-thread",
        "human",
        "/task Later",
    );
    assert!(applied_claims(apply_chat_envelope(&mut engine, &early, &NoFaults)).is_empty());
    assert_eq!(pending_chat_coordinate_count(&engine), 1);
    let thread = envelope(
        "late-thread-peer",
        0,
        "chat.thread.create",
        json!({
            "threadId": "late-thread",
            "title": "Late thread",
            "createdAtMs": 25,
            "channelSlug": "imported"
        }),
    );
    let claims = applied_claims(apply_chat_envelope(&mut engine, &thread, &NoFaults));
    assert_eq!(
        claims
            .iter()
            .map(|claim| claim.trigger.clone())
            .collect::<Vec<_>>(),
        vec![AutomationTrigger::Key {
            key: "message:m-early".to_owned()
        }],
        "the parked message claims when its thread lands"
    );
}

#[test]
fn chat_message_before_thread_is_parked_and_replayed_after_thread_arrives() {
    let (_scratch, _path, mut engine) = open_store();
    let message = envelope(
        "early-message-peer",
        0,
        "chat.message.append",
        json!({
            "messageId": "early-message",
            "threadId": "late-thread",
            "authorKind": "agent",
            "authorDisplayName": "Nova",
            "authorOwnerDisplayName": "Sam",
            "authorUserId": "ice",
            "body": "@agent arrived first",
            "createdAtMs": 30
        }),
    );
    assert!(matches!(
        apply_chat_envelope(&mut engine, &message, &NoFaults),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "early-message-peer").expect("message ack"),
        0,
        "the durable pending row allows the cross-origin coordinate to ACK"
    );
    assert_eq!(pending_chat_coordinate_count(&engine), 1);

    let channel = envelope(
        "late-channel-peer",
        0,
        "chat.channel.create",
        json!({
            "channelId": "late-channel",
            "name": "Late",
            "slug": "late",
            "kind": "channel",
            "createdAtMs": 10
        }),
    );
    apply_chat_envelope(&mut engine, &channel, &NoFaults).expect("channel");
    let thread = envelope(
        "late-thread-peer",
        0,
        "chat.thread.create",
        json!({
            "threadId": "late-thread",
            "title": "Late thread",
            "createdAtMs": 20,
            "channelSlug": "late"
        }),
    );
    apply_chat_envelope(&mut engine, &thread, &NoFaults).expect("thread");

    let replayed: (String, String, i64, String) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row(
                    "SELECT body FROM chat_messages \
                     WHERE workspace_id='ws' AND thread_id='late-thread' \
                       AND message_id='early-message'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT text FROM engine_search_chat_messages_fts \
                     WHERE workspace_id='ws' AND thread_id='late-thread' \
                       AND message_id='early-message'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row("SELECT COUNT(*) FROM chat_pending_replication", [], |row| {
                    row.get(0)
                })?,
                conn.query_row("SELECT author_owner_display_name FROM chat_messages WHERE message_id='early-message'", [], |row| row.get(0))?,
            ))
        })
        .expect("replayed message state");
    assert_eq!(
        replayed,
        (
            "@agent arrived first".to_owned(),
            "Nova\nNova (agent)\n@agent arrived first".to_owned(),
            0,
            "Sam".to_owned()
        ),
        "missing-thread refusal loses the message instead of replaying it"
    );
}

fn account_thread_mark(engine: &EngineStore, thread_id: &str) -> Option<(i64, String)> {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT last_read_created_at_ms,last_read_message_id \
                 FROM chat_account_thread_read_state \
                 WHERE workspace_id='ws' AND account_user_id='owner' AND thread_id=?1",
                [thread_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("account thread mark")
}

fn thread_read_op(
    origin: &str,
    seq: i64,
    thread_id: &str,
    created_at_ms: i64,
    message_id: &str,
) -> ReplicationEnvelope {
    envelope(
        origin,
        seq,
        "chat.thread.read.set",
        json!({
            "accountUserId": "owner",
            "threadId": thread_id,
            "lastReadCreatedAtMs": created_at_ms,
            "lastReadMessageId": message_id,
            "atMs": 100 + seq
        }),
    )
}

#[test]
fn parked_chat_coordinate_survives_store_reopen() {
    let (_scratch, path, mut engine) = open_store();
    let follow = envelope(
        "reopen-follow-origin",
        0,
        "chat.follow.set",
        json!({
            "ownerUserId": "owner",
            "targetKind": "thread",
            "targetId": "reopen-thread",
            "state": "following",
            "atMs": 30
        }),
    );
    assert_eq!(
        apply_chat_envelope(&mut engine, &follow, &NoFaults).expect("park before reopen"),
        ApplyOutcome::new(ApplyDisposition::Applied(Vec::new()))
    );
    assert_eq!(pending_chat_coordinate_count(&engine), 1);
    drop(engine);

    let mut reopened = EngineStore::open(&path, 1_001).expect("reopen");
    assert_eq!(pending_chat_coordinate_count(&reopened), 1);
    let thread = envelope(
        "reopen-thread-origin",
        0,
        "chat.thread.create",
        json!({
            "threadId": "reopen-thread",
            "title": "Reopen target",
            "createdAtMs": 20,
            "linkedObjectId": "reopen-thread-object",
            "linkedAtMs": 20
        }),
    );
    apply_chat_envelope(&mut reopened, &thread, &NoFaults).expect("target after reopen");

    let follow_count: i64 = reopened
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM chat_follows \
                 WHERE workspace_id='ws' AND target_kind='thread' AND target_id='reopen-thread'",
                [],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("replayed follow after reopen");
    assert_eq!(follow_count, 1);
    assert_eq!(pending_chat_coordinate_count(&reopened), 0);
}

#[test]
fn imported_message_append_refuses_each_oracle_invalid_field() {
    let invalid_payloads = [
        json!({
            "messageId": "",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "Ada",
            "body": "Body",
            "createdAtMs": 20
        }),
        json!({
            "messageId": "message",
            "threadId": "",
            "authorKind": "human",
            "authorDisplayName": "Ada",
            "body": "Body",
            "createdAtMs": 20
        }),
        json!({
            "messageId": "message",
            "threadId": "thread-imported",
            "authorKind": "other",
            "authorDisplayName": "Ada",
            "body": "Body",
            "createdAtMs": 20
        }),
        json!({
            "messageId": "message",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "",
            "body": "Body",
            "createdAtMs": 20
        }),
        json!({
            "messageId": "message",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "Ada",
            "authorUserId": "",
            "body": "Body",
            "createdAtMs": 20
        }),
        json!({
            "messageId": "message",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "Ada",
            "authorUserId": null,
            "body": "Body",
            "createdAtMs": 20
        }),
        json!({
            "messageId": "message",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "Ada",
            "parentMessageId": "",
            "body": "Body",
            "createdAtMs": 20
        }),
        json!({
            "messageId": "message",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "Ada",
            "parentMessageId": null,
            "body": "Body",
            "createdAtMs": 20
        }),
        json!({
            "messageId": "message",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "Ada",
            "origin": "desktop",
            "body": "Body",
            "createdAtMs": 20
        }),
        json!({
            "messageId": "message",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "Ada",
            "origin": null,
            "body": "Body",
            "createdAtMs": 20
        }),
        json!({
            "messageId": "message",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "Ada",
            "body": "",
            "createdAtMs": 20
        }),
    ];
    for payload in invalid_payloads {
        let (_scratch, _path, mut engine) = open_store();
        imported_chat_fixture(&mut engine, "invalid-message");
        let operation = envelope("invalid-message", 3, "chat.message.append", payload);
        assert_invalid_refusal!(apply_chat_envelope(&mut engine, &operation, &NoFaults));
        assert_eq!(
            read_replication_acked_seq(&engine, "ws", "invalid-message").expect("ack"),
            3,
            "omitting any message.append oracle predicate journals a payload that the TypeScript receiver refuses.",
        );
    }
}

#[test]
fn refused_message_log_cannot_export_local_derived_state_or_parent() {
    let (_scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "refused-message-collision");
    let refused = envelope(
        "refused-message-collision",
        3,
        "chat.message.append",
        json!({
            "messageId": "refused-message-id",
            "threadId": "thread-imported",
            "authorKind": "other",
            "authorDisplayName": "Remote",
            "authorUserId": "remote-user",
            "body": "This envelope is terminally refused.",
            "createdAtMs": 30
        }),
    );
    assert_invalid_refusal!(apply_chat_envelope(&mut engine, &refused, &NoFaults));

    LinkedChatStore::new(&mut engine)
        .send_message(
            &SendMessage {
                automation: None,
                workspace_id: "ws".to_owned(),
                thread_id: "thread-imported".to_owned(),
                message_id: "refused-message-id".to_owned(),
                author_kind: ChatActorKind::Human,
                author_display_name: "Local".to_owned(),
                author_owner_display_name: None,
                author_user_id: None,
                parent_message_id: None,
                origin: None,
                body: "This message stays local.".to_owned(),
                needs_decision: true,
                options: Vec::new(),
                option_details: Vec::new(),
                attachments: Vec::new(),
                author_agent_id: None,
                author_reported: None,
                work: None,
                wake_agent_ids: Vec::new(),
                now_ms: 31,
                request_id: Some("local-message-after-refusal".to_owned()),
            },
            &NoFaults,
        )
        .expect("local message with a refused remote id");
    LinkedChatStore::new(&mut engine)
        .set_reaction(
            &SetReaction {
                workspace_id: "ws".to_owned(),
                thread_id: "thread-imported".to_owned(),
                message_id: "refused-message-id".to_owned(),
                emoji: "👍".to_owned(),
                author_id: "verified-user".to_owned(),
                replication_author_id: Some("verified-user".to_owned()),
                author_kind: ChatActorKind::Human,
                author_agent_id: None,
                author_display_name: "Verified".to_owned(),
                state: ChatReactionState::Added,
                now_ms: 32,
                request_id: "reaction-after-refusal".to_owned(),
            },
            &NoFaults,
        )
        .expect("local reaction to a non-exported message");
    LinkedChatStore::new(&mut engine)
        .send_message(
            &SendMessage {
                automation: None,
                workspace_id: "ws".to_owned(),
                thread_id: "thread-imported".to_owned(),
                message_id: "authored-child".to_owned(),
                author_kind: ChatActorKind::Human,
                author_display_name: "Verified".to_owned(),
                author_owner_display_name: None,
                author_user_id: Some("verified-user".to_owned()),
                parent_message_id: Some("refused-message-id".to_owned()),
                origin: None,
                body: "This authored child must not export the local parent.".to_owned(),
                needs_decision: false,
                options: Vec::new(),
                option_details: Vec::new(),
                attachments: Vec::new(),
                author_agent_id: None,
                author_reported: None,
                work: None,
                wake_agent_ids: Vec::new(),
                now_ms: 33,
                request_id: Some("authored-child-after-refusal".to_owned()),
            },
            &NoFaults,
        )
        .expect("authored child of a non-exported message");
    LinkedChatStore::new(&mut engine)
        .resolve_decision(
            &ResolveDecision {
                workspace_id: "ws".to_owned(),
                thread_id: "thread-imported".to_owned(),
                message_id: "refused-message-id".to_owned(),
                resolved_by_message_id: "authored-child".to_owned(),
                chosen_option: None,
                now_ms: 34,
                request_id: "resolve-after-refusal".to_owned(),
            },
            &NoFaults,
        )
        .expect("resolve the local-only decision");

    let (
        refused_log_rows,
        decision_op_rows,
        reaction_op_rows,
        decision_state,
        reaction_rows,
        child_parent_type,
    ): (i64, i64, i64, String, i64, Option<String>) = engine
        .read_with(|conn| {
            Ok::<_, rusqlite::Error>((
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_log \
                     WHERE workspace_id='ws' AND op_kind='chat.message.append' \
                       AND json_extract(payload_json,'$.messageId')='refused-message-id'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_log \
                     WHERE workspace_id='ws' AND op_kind='chat.decision.set' \
                       AND json_extract(payload_json,'$.messageId')='refused-message-id'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_log \
                     WHERE workspace_id='ws' AND op_kind='chat.reaction.set' \
                       AND json_extract(payload_json,'$.messageId')='refused-message-id'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT state FROM chat_decisions \
                     WHERE workspace_id='ws' AND message_id='refused-message-id'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT COUNT(*) FROM chat_reactions \
                     WHERE workspace_id='ws' AND message_id='refused-message-id'",
                    [],
                    |row| row.get(0),
                )?,
                conn.query_row(
                    "SELECT json_type(payload_json,'$.parentMessageId') \
                     FROM replication_log \
                     WHERE workspace_id='ws' AND op_kind='chat.message.append' \
                       AND json_extract(payload_json,'$.messageId')='authored-child'",
                    [],
                    |row| row.get(0),
                )?,
            ))
        })
        .expect("read refused-message collision evidence");
    assert_eq!(refused_log_rows, 1, "the refused envelope remains durable");
    assert_eq!(decision_op_rows, 0, "local decisions must not export");
    assert_eq!(reaction_op_rows, 0, "local reactions must not export");
    assert_eq!(
        decision_state, "resolved",
        "local decision state remains usable"
    );
    assert_eq!(reaction_rows, 1, "local reaction state remains usable");
    assert_eq!(
        child_parent_type, None,
        "an authored child must not reference a non-exported parent"
    );
}

fn assert_read_mark_requires_review(engine: &mut EngineStore, mark: &ReplicationEnvelope) {
    use dohc_engine_storage::remote_changes::{
        count_remote_paths_in_tx, remote_changes_applied_in, remote_paths_since_in,
    };
    let count = |engine: &EngineStore| {
        engine
            .read_with(|conn| remote_changes_applied_in(conn, "ws"))
            .unwrap()
    };
    let baseline = count(engine);
    engine
        .write_with(&NoFaults, |tx| {
            count_remote_paths_in_tx(tx, "ws", &["other/Plan.md"])
        })
        .unwrap();
    let paths = |engine: &EngineStore| {
        let current = count(engine);
        engine
            .read_with(|conn| remote_paths_since_in(conn, "ws", baseline, current))
            .unwrap()
    };
    assert_eq!(paths(engine).unwrap(), ["other/Plan.md"]);
    assert_eq!(
        apply_chat_envelope(engine, mark, &NoFaults).unwrap(),
        ApplyOutcome::new(ApplyDisposition::Applied(Vec::new()))
    );
    assert_eq!(count(engine), baseline + 2);
    assert_eq!(paths(engine), None, "{}", mark.op_kind);
}

#[test]
fn imported_feed_read_rejects_an_invisible_coordinate_without_changing_unread_state() {
    let (_scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "feed-fixture");
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO chat_follows \
                 (workspace_id,owner_user_id,target_kind,target_id,state,updated_at_ms,origin_id,origin_seq) \
                 VALUES ('ws','owner','thread','thread-imported','following',1,'seed',0)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_channels \
                 (workspace_id,channel_id,name,slug,kind,created_at_ms,updated_at_ms) \
                 VALUES ('ws','dm-channel','Private','private','dm',90,90)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_channel_wire_ids (workspace_id,wire_id,channel_id) \
                 VALUES ('ws','dm-wire','dm-channel')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_threads \
                 (workspace_id,thread_id,title,created_at_ms,updated_at_ms,channel_id) \
                 VALUES ('ws','dm-thread','Private',90,100,'dm-channel')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_messages \
                 (workspace_id,thread_id,message_order,message_id,author_kind,author_display_name,author_user_id,body,created_at_ms) \
                 VALUES ('ws','dm-thread',0,'dm-message','human','Private user','private-user','secret',100)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("feed visibility fixture");

    let visible = envelope(
        "read-peer",
        0,
        "chat.feed.read.set",
        json!({
            "ownerUserId": "owner",
            "lastSeenCreatedAtMs": 20,
            "lastSeenMessageId": "message-imported",
            "atMs": 30
        }),
    );
    assert_read_mark_requires_review(&mut engine, &visible);
    assert_read_mark_requires_review(
        &mut engine,
        &thread_read_op(
            "thread-reader",
            0,
            "thread-imported",
            20,
            "message-imported",
        ),
    );
    let before: (i64, String, i64) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT last_seen_created_at_ms,last_seen_message_id,updated_at_ms \
                 FROM chat_feed_read_state WHERE workspace_id='ws' AND owner_user_id='owner'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
        })
        .expect("visible feed read state");

    let invisible_dm = envelope(
        "read-peer",
        1,
        "chat.feed.read.set",
        json!({
            "ownerUserId": "owner",
            "lastSeenCreatedAtMs": 100,
            "lastSeenMessageId": "dm-message",
            "atMs": 101
        }),
    );
    let result = apply_chat_envelope(&mut engine, &invisible_dm, &NoFaults);
    let after: (i64, String, i64) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT last_seen_created_at_ms,last_seen_message_id,updated_at_ms \
                 FROM chat_feed_read_state WHERE workspace_id='ws' AND owner_user_id='owner'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
        })
        .expect("feed read state after invisible coordinate");
    assert_eq!(
        after, before,
        "invisible content must not clear unread state"
    );
    assert_invalid_refusal!(result);
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "read-peer").expect("ack"),
        1
    );
}

#[test]
fn imported_follow_reuses_local_target_visibility_and_prevents_metadata_leaks() {
    let (_scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "follow-fixture");
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO chat_channels \
                 (workspace_id,channel_id,name,slug,kind,created_at_ms,updated_at_ms) \
                 VALUES ('ws','dm-channel','Private','private','dm',30,30)",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_channel_wire_ids (workspace_id,wire_id,channel_id) \
                 VALUES ('ws','dm-wire','dm-channel')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_threads \
                 (workspace_id,thread_id,title,created_at_ms,updated_at_ms,channel_id) \
                 VALUES ('ws','dm-thread','Private',30,30,'dm-channel')",
                [],
            )
            .map_err(SyncError::persist)?;
            tx.execute(
                "INSERT INTO chat_messages \
                 (workspace_id,thread_id,message_order,message_id,author_kind,author_display_name,author_user_id,body,created_at_ms) \
                 VALUES ('ws','dm-thread',0,'dm-only-message','human','Private user','dm-only-user','secret',30)",
                [],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("DM follow fixture");

    for (origin, target_kind, target_id) in [
        ("follow-dm-channel", "channel", "dm-wire"),
        ("follow-dm-thread", "thread", "dm-thread"),
    ] {
        let operation = envelope(
            origin,
            0,
            "chat.follow.set",
            json!({
                "ownerUserId": "owner",
                "targetKind": target_kind,
                "targetId": target_id,
                "state": "following",
                "atMs": 40
            }),
        );
        assert_invalid_refusal!(apply_chat_envelope(&mut engine, &operation, &NoFaults));
        assert_eq!(
            read_replication_acked_seq(&engine, "ws", origin).expect("follow refusal ack"),
            0
        );
    }
    let dm_only_person = envelope(
        "follow-dm-person",
        0,
        "chat.follow.set",
        json!({
            "ownerUserId": "owner",
            "targetKind": "person",
            "targetId": "dm-only-user",
            "state": "following",
            "atMs": 40
        }),
    );
    assert_eq!(
        apply_chat_envelope(&mut engine, &dm_only_person, &NoFaults)
            .expect("park DM-only person follow"),
        ApplyOutcome::new(ApplyDisposition::Applied(Vec::new()))
    );
    let unresolved = envelope(
        "follow-fabricated-channel",
        0,
        "chat.follow.set",
        json!({
            "ownerUserId": "owner",
            "targetKind": "channel",
            "targetId": "fabricated-dm-wire",
            "state": "following",
            "atMs": 40
        }),
    );
    assert_eq!(
        apply_chat_envelope(&mut engine, &unresolved, &NoFaults).expect("park unresolved follow"),
        ApplyOutcome::new(ApplyDisposition::Applied(Vec::new()))
    );
    assert_eq!(pending_chat_coordinate_count(&engine), 2);
    let leaked = LinkedChatStore::new(&mut engine)
        .list_follows("ws", "owner", None)
        .expect("list follows");
    assert!(
        leaked.is_empty(),
        "unvalidated target ids must not appear in list_follows"
    );
}
#[test]
fn reserved_agent_channel_shapes_rejected() {
    let (_scratch, _path, mut engine) = open_store();
    let rogue_agent = envelope(
        "rogue-agent-peer",
        0,
        "chat.channel.create",
        json!({"channelId":"c1","name":"My agent","slug":"my-agent","kind":"agent","createdAtMs":1,"wireId":"wire-not-agent"}),
    );
    assert_invalid_refusal!(apply_chat_envelope(&mut engine, &rogue_agent, &NoFaults));
    let name_squat = envelope(
        "squat-peer",
        0,
        "chat.channel.create",
        json!({"channelId":"c2","name":"My agent","slug":"reserved-name","kind":"channel","createdAtMs":1}),
    );
    assert_invalid_refusal!(apply_chat_envelope(&mut engine, &name_squat, &NoFaults));
    let canonical = envelope(
        "peer",
        0,
        "chat.channel.create",
        json!({
            "channelId":"c-agent","name": AGENT_CHANNEL_NAME,
            "slug": channel_slug_for_name(AGENT_CHANNEL_NAME),
            "kind":"agent","createdAtMs":1,"wireId": AGENT_CHANNEL_WIRE_ID
        }),
    );
    assert!(matches!(
        apply_chat_envelope(&mut engine, &canonical, &NoFaults),
        Ok(ApplyOutcome {
            primary: ApplyDisposition::Applied(_),
            refusals: ref outcome_refusals,
            sharing_declined: ref outcome_sharing_declined,
        }) if outcome_refusals.is_empty() && outcome_sharing_declined.is_empty()
    ));
}

#[test]
fn imported_chat_names_drop_characters_that_hide_or_reorder_text() {
    let (_scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "peer");
    let posts = [
        (
            3,
            "person",
            "human",
            "Ana\u{202E}lisa",
            None,
            "thread-imported",
        ),
        (
            4,
            "agent",
            "agent",
            "No\u{200B}va\u{2066}",
            Some("Sam\u{0007}"),
            "thread-imported",
        ),
        (
            5,
            "joined",
            "human",
            "Ali\u{200C}reza 👩\u{200D}💻 ❤\u{FE0F}",
            None,
            "thread-imported",
        ),
        (
            6,
            "parked",
            "agent",
            "\u{3164}Sc\u{2028}out",
            Some("A\u{2069}da"),
            "late-thread",
        ),
    ];
    for (seq, id, author_kind, name, owner, thread_id) in posts {
        let mut payload = json!({
            "messageId": id, "threadId": thread_id, "authorKind": author_kind,
            "authorDisplayName": name, "body": "Hi", "createdAtMs": 30
        });
        if let Some(owner) = owner {
            payload["authorOwnerDisplayName"] = json!(owner);
        }
        apply_chat_envelope(
            &mut engine,
            &envelope("peer", seq, "chat.message.append", payload),
            &NoFaults,
        )
        .expect("a post with such a name applies");
    }
    let reaction = envelope(
        "peer",
        7,
        "chat.reaction.set",
        json!({
            "reactionId": "reaction-hidden", "messageId": "person", "threadId": "thread-imported",
            "emoji": "👍", "authorId": "ana", "authorKind": "human",
            "authorDisplayName": "Ana\u{2067}lisa", "atMs": 40, "state": "added"
        }),
    );
    apply_chat_envelope(&mut engine, &reaction, &NoFaults).expect("reaction");
    let thread = envelope(
        "late-thread-peer",
        0,
        "chat.thread.create",
        json!({ "threadId": "late-thread", "title": "Late thread", "createdAtMs": 20, "channelSlug": "imported" }),
    );
    apply_chat_envelope(&mut engine, &thread, &NoFaults).expect("thread");
    assert_eq!(pending_chat_coordinate_count(&engine), 0);
    let name = |id: &str| -> (String, Option<String>) {
        engine
            .read_with(|conn| {
                conn.query_row(
                    "SELECT author_display_name, author_owner_display_name FROM chat_messages WHERE message_id = ?1",
                    [id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .map_err(dohc_engine_storage::StorageError::corrupt_public)
            })
            .expect("stored post")
    };
    assert_eq!(name("person"), ("Analisa".to_owned(), None));
    assert_eq!(name("agent"), ("Nova".to_owned(), Some("Sam".to_owned())));
    assert_eq!(
        name("joined"),
        ("Ali\u{200C}reza 👩\u{200D}💻 ❤\u{FE0F}".to_owned(), None)
    );
    assert_eq!(name("parked"), ("Scout".to_owned(), Some("Ada".to_owned())));
    let reacted: String = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT author_display_name FROM chat_reactions WHERE reaction_id = 'reaction-hidden'",
                [],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("stored reaction");
    assert_eq!(reacted, "Analisa");

    for (seq, name, owner) in [
        (8, "\u{200B}\u{3164}", None),
        (9, "\u{200C}", None),
        (10, "\u{200D}\u{FE0F}", None),
        (11, " \u{E0100} ", None),
        (12, "Nova", Some("\u{200D}")),
    ] {
        let author_kind = if owner.is_some() { "agent" } else { "human" };
        let mut payload = json!({
            "messageId": format!("blank-{seq}"), "threadId": "thread-imported",
            "authorKind": author_kind, "authorDisplayName": name, "body": "Hi", "createdAtMs": 31
        });
        if let Some(owner) = owner {
            payload["authorOwnerDisplayName"] = json!(owner);
        }
        let blank = envelope("peer", seq, "chat.message.append", payload);
        assert_invalid_refusal!(apply_chat_envelope(&mut engine, &blank, &NoFaults));
    }
}

/// A kind no build knows yet. A later build in these tests reads it as a
/// thread read mark.
const FUTURE_PRIVATE_KIND: &str = "chat.future.private.set";

fn seed_owner_account(engine: &mut EngineStore, account: &str) {
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "INSERT INTO chat_account_read_seeds \
                 (workspace_id, account_user_id, seeded_local, completed_at_ms) \
                 VALUES ('ws', ?1, 0, 1)",
                [account],
            )
            .map_err(SyncError::persist)?;
            Ok::<_, SyncError>(())
        })
        .expect("owner account");
}

fn future_private_op(
    origin: &str,
    seq: i64,
    marker: Option<serde_json::Value>,
) -> ReplicationEnvelope {
    let mut payload = json!({
        "accountUserId": "owner",
        "threadId": "thread-imported",
        "lastReadCreatedAtMs": 20,
        "lastReadMessageId": "message-imported",
        "atMs": 100 + seq
    });
    if let Some(marker) = marker {
        payload["ownerPrivateAccountId"] = marker;
    }
    envelope(origin, seq, FUTURE_PRIVATE_KIND, payload)
}

fn log_row(engine: &EngineStore, origin: &str, seq: i64) -> Option<(String, String, i64, String)> {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT op_kind, payload_json, recorded_at_ms, apply_disposition \
                 FROM replication_log WHERE workspace_id='ws' AND origin_id=?1 AND origin_seq=?2",
                params![origin, seq],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("log row")
}

fn pending_refusal_count(engine: &EngineStore) -> i64 {
    engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM replication_pending_refusals WHERE workspace_id='ws'",
                [],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("pending refusals")
}

/// The fingerprint of the later build these tests stand in for: its one
/// owner-private kind.
const LATER_BUILD: &str = FUTURE_PRIVATE_KIND;

fn stored_fingerprint(engine: &EngineStore) -> Option<String> {
    engine
        .read_with(crate::owner_private::stored_fingerprint)
        .expect("fingerprint")
}

fn replay_as_later_build(
    engine: &mut EngineStore,
    faults: &dyn FaultInjector,
    applies: &std::cell::Cell<usize>,
) -> Result<usize, SyncError> {
    crate::owner_private::replay_known(engine, faults, &[FUTURE_PRIVATE_KIND], |tx, op| {
        applies.set(applies.get() + 1);
        let mut known = op.clone();
        known.op_kind = "chat.thread.read.set".to_owned();
        crate::apply::apply_chat_lww_projection_tx(tx, &known)
    })
}

#[test]
fn a_marked_private_record_this_build_cannot_read_is_kept_quietly_then_replayed_once() {
    let (_scratch, path, mut engine) = open_store();
    seed_identity(&mut engine);
    imported_chat_fixture(&mut engine, "read-fixture");
    seed_owner_account(&mut engine, "owner");
    let future = future_private_op("phone", 0, Some(json!("owner")));
    let known = envelope(
        "phone",
        1,
        "chat.message.append",
        json!({
            "messageId": "message-late",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "Ada",
            "body": "Later",
            "createdAtMs": 40
        }),
    );
    let client = RelaySyncClient::new(FakeRelay {
        pull: Mutex::new(Some(PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: vec![future.clone(), known],
            next_cursor: 2,
            has_more: false,
        })),
        ..Default::default()
    });
    let outcome = client
        .pull_chat_workspace(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            "ws",
            &NoFaults,
            &NoLiveLeases,
            3_000,
        )
        .expect("pull");
    let SyncPassOutcome::Complete {
        applied,
        refused,
        skipped,
        refusals,
        pending_cursor: Some(pending_cursor),
        ..
    } = outcome
    else {
        panic!("pull must complete with a cursor: {outcome:?}");
    };
    assert_eq!((applied, refused, skipped), (1, 0, 1));
    assert!(refusals.is_empty());
    assert_eq!(pending_cursor.cursor, 2);
    client
        .commit_pull_cursor(
            &mut engine,
            "ws",
            &pending_cursor,
            &NoFaults,
            &crate::NoLiveLeases,
            3_000,
        )
        .expect("commit cursor");
    assert_eq!(
        read_relay_cursor(&engine, "ws")
            .expect("cursor")
            .map(|cursor| cursor.cursor),
        Some(2)
    );

    let (kind, payload, recorded_at_ms, disposition) =
        log_row(&engine, "phone", 0).expect("the record is kept");
    assert_eq!(kind, FUTURE_PRIVATE_KIND);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&payload).expect("payload"),
        future.payload
    );
    assert_eq!(recorded_at_ms, future.recorded_at_ms);
    assert_eq!(disposition, "refused");
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "phone").expect("ack"),
        1
    );
    assert_eq!(pending_refusal_count(&engine), 0);
    assert!(
        list_refusal_notices(&engine, "ws")
            .expect("notices")
            .is_empty()
    );
    let later_message: i64 = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM chat_messages WHERE workspace_id='ws' AND message_id='message-late'",
                [],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("later message");
    assert_eq!(later_message, 1, "the next record from the origin applied");
    assert_eq!(account_thread_mark(&engine, "thread-imported"), None);

    assert_eq!(
        apply_replication_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &future,
            &NoFaults,
            &NoLiveLeases,
        )
        .expect("redelivery"),
        ApplyOutcome::new(ApplyDisposition::Skipped)
    );
    assert_eq!(pending_refusal_count(&engine), 0);

    drop(engine);
    let mut reopened = EngineStore::open(&path, 3_001).expect("reopen");
    assert_eq!(
        replay_retained_owner_private(&mut reopened, &NoFaults).expect("replay"),
        0
    );
    assert_eq!(log_row(&reopened, "phone", 0).expect("kept").3, "refused");

    let applies = std::cell::Cell::new(0);
    assert_eq!(
        replay_as_later_build(&mut reopened, &NoFaults, &applies).expect("later build"),
        1
    );
    assert_eq!(applies.get(), 1);
    assert_eq!(
        account_thread_mark(&reopened, "thread-imported"),
        Some((20, "message-imported".to_owned()))
    );
    assert_eq!(log_row(&reopened, "phone", 0).expect("kept").3, "applied");
    assert_eq!(pending_refusal_count(&reopened), 0);
    assert_eq!(
        replay_as_later_build(&mut reopened, &NoFaults, &applies).expect("again"),
        0
    );
    assert_eq!(applies.get(), 1, "it never applies twice");
}

#[test]
fn a_crash_keeps_neither_a_quiet_record_nor_its_replay() {
    let (_scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "read-fixture");
    seed_owner_account(&mut engine, "owner");
    let future = future_private_op("phone", 0, Some(json!("owner")));
    let faults = ScriptedFaults::crash_at(FaultPoint::SyncBeforeApplyCommit);
    assert_eq!(
        apply_replication_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &future,
            faults.as_ref(),
            &NoLiveLeases,
        )
        .expect("crash outcome"),
        ApplyOutcome::new(ApplyDisposition::Crashed { committed: false })
    );
    assert_eq!(log_row(&engine, "phone", 0), None);
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "phone").expect("ack"),
        -1
    );
    assert_eq!(
        apply_replication_envelope(
            &mut engine,
            &mut dohc_engine_collab::WriterDocCache::new(),
            &future,
            &NoFaults,
            &NoLiveLeases,
        )
        .expect("retry"),
        ApplyOutcome::new(ApplyDisposition::Skipped)
    );
    assert_eq!(
        read_replication_acked_seq(&engine, "ws", "phone").expect("ack"),
        0
    );

    let applies = std::cell::Cell::new(0);
    let crash = ScriptedFaults::crash_at(FaultPoint::SyncBeforeApplyCommit);
    assert!(matches!(
        replay_as_later_build(&mut engine, crash.as_ref(), &applies),
        Err(SyncError::FaultCrash)
    ));
    assert_eq!(account_thread_mark(&engine, "thread-imported"), None);
    assert_eq!(log_row(&engine, "phone", 0).expect("kept").3, "refused");
    // The fingerprint commits with the last record, so the next open scans
    // again.
    assert_eq!(stored_fingerprint(&engine), None);
    assert_eq!(
        replay_as_later_build(&mut engine, &NoFaults, &applies).expect("replay"),
        1
    );
    assert_eq!(stored_fingerprint(&engine).as_deref(), Some(LATER_BUILD));
    assert_eq!(
        account_thread_mark(&engine, "thread-imported"),
        Some((20, "message-imported".to_owned()))
    );
    assert_eq!(log_row(&engine, "phone", 0).expect("kept").3, "applied");
}

#[test]
fn a_share_lane_never_takes_a_marked_record() {
    let (_scratch, _path, mut engine) = open_store();
    seed_owner_account(&mut engine, "owner");
    let channel = ShareBoundary {
        share_id: "share-channel".to_owned(),
        surface: ShareSurface::SharedChannel,
        channel_wire_id: Some("wire-allowed".to_owned()),
        granted: None,
    };
    let view = ShareBoundary {
        share_id: "share-view".to_owned(),
        surface: ShareSurface::ShareView,
        channel_wire_id: None,
        granted: Some(ShareGrant {
            reach: None,
            scope: ShareScope::Paths(vec!["shared".to_owned()]),
            version_id: None,
            access: ShareAccess::View,
        }),
    };
    let future = future_private_op("peer", 0, Some(json!("owner")));
    let mut known = thread_read_op("peer", 1, "thread-imported", 20, "message-imported");
    known.payload["ownerPrivateAccountId"] = json!("owner");
    assert!(matches!(
        apply_shared_envelope(&mut engine, &channel, &future, &NoFaults),
        Err(SyncError::ShareBoundaryViolation)
    ));
    assert!(matches!(
        apply_shared_envelope(&mut engine, &channel, &known, &NoFaults),
        Err(SyncError::ShareBoundaryViolation)
    ));
    assert!(matches!(
        apply_shared_envelope(&mut engine, &view, &future, &NoFaults),
        Err(SyncError::UnsupportedOperation)
    ));
    assert!(matches!(
        apply_shared_envelope(&mut engine, &view, &known, &NoFaults),
        Err(SyncError::ShareBoundaryViolation)
    ));
    let shared_rows: i64 = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM replication_log WHERE origin_id LIKE 'shared:%'",
                [],
                |row| row.get(0),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("shared rows");
    assert_eq!(shared_rows, 0);
}

#[test]
fn the_owner_private_kinds_match_the_relay_registry() {
    let source = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../services/sync-relay/src/relayLogInputs.ts"),
    )
    .expect("the relay's chat op policy");
    let mut relay: Vec<&str> = source
        .lines()
        .map(str::trim)
        .filter(|line| line.starts_with('"') && line.contains("ownerPrivate: true"))
        .filter_map(|line| line.split('"').nth(1))
        .collect();
    // A wrapped entry would escape the one-line parse above, so every
    // marked line must have been read.
    let marked = source
        .lines()
        .map(str::trim)
        .filter(|line| !line.starts_with("//") && line.contains("ownerPrivate: true"))
        .count();
    assert_eq!(relay.len(), marked);
    relay.sort_unstable();
    let mut engine = crate::router::OWNER_PRIVATE_KINDS.to_vec();
    engine.sort_unstable();
    assert_eq!(relay, engine);
    for kind in crate::router::OWNER_PRIVATE_KINDS {
        assert!(crate::router::routes_to_chat(kind), "{kind}");
    }
}

/// The relay's origin for a moderator's delete.
const DELETE_ORIGIN: &str = "relay:message-delete:actor-1";

fn message_append(message_id: &str, thread_id: &str, body: &str) -> serde_json::Value {
    json!({
        "messageId": message_id,
        "threadId": thread_id,
        "authorKind": "human",
        "authorDisplayName": "Ada",
        "body": body,
        "createdAtMs": 30
    })
}

/// The line the relay keeps at a deleted append's coordinate.
fn message_tombstone(message_id: &str, thread_id: &str) -> serde_json::Value {
    json!({
        "messageId": message_id,
        "threadId": thread_id,
        "authorKind": "human",
        "authorDisplayName": "Ada",
        "createdAtMs": 30,
        "deletedAtMs": 50
    })
}

fn message_delete(message_id: &str, thread_id: &str) -> serde_json::Value {
    json!({ "messageId": message_id, "threadId": thread_id, "deletedAtMs": 50 })
}

/// A stored message's body and delete time, and how many mention,
/// attachment and search rows it has.
fn stored_message(engine: &EngineStore, message_id: &str) -> (String, Option<i64>, i64, i64, i64) {
    engine
        .read_with(|conn| {
            let (body, deleted_at_ms) = conn.query_row(
                "SELECT body, deleted_at_ms FROM chat_messages \
                 WHERE workspace_id='ws' AND message_id=?1",
                [message_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?;
            let count = |table: &str| {
                conn.query_row(
                    &format!(
                        "SELECT COUNT(*) FROM {table} WHERE workspace_id='ws' AND message_id=?1"
                    ),
                    [message_id],
                    |row| row.get::<_, i64>(0),
                )
            };
            Ok::<_, rusqlite::Error>((
                body,
                deleted_at_ms,
                count("chat_mentions")?,
                count("chat_attachments")?,
                count("engine_search_chat_messages_fts")?,
            ))
        })
        .expect("stored message")
}

#[test]
fn a_tombstone_over_its_journaled_append_is_accepted_and_a_delete_comes_only_from_the_relay() {
    let (_scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "peer");
    LinkedChatStore::new(&mut engine)
        .send_message(
            &SendMessage {
                automation: None,
                workspace_id: "ws".to_owned(),
                thread_id: "thread-imported".to_owned(),
                message_id: "message-own".to_owned(),
                author_kind: ChatActorKind::Human,
                author_display_name: "Ada".to_owned(),
                author_owner_display_name: None,
                // Only a message with its author account journals.
                author_user_id: Some("ada".to_owned()),
                parent_message_id: None,
                origin: None,
                body: "Mine to take back".to_owned(),
                needs_decision: false,
                options: Vec::new(),
                option_details: Vec::new(),
                attachments: Vec::new(),
                author_agent_id: None,
                author_reported: None,
                work: None,
                wake_agent_ids: Vec::new(),
                now_ms: 30,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("local message");
    let (origin_id, origin_seq, recorded_at_ms): (String, i64, i64) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT origin_id, origin_seq, recorded_at_ms FROM replication_log \
                 WHERE workspace_id='ws' AND op_kind='chat.message.append' \
                   AND json_extract(payload_json, '$.messageId')='message-own'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
        })
        .expect("journaled append");
    let tombstone = ReplicationEnvelope {
        recorded_at_ms,
        ..envelope(
            &origin_id,
            origin_seq,
            "chat.message.tombstone",
            message_tombstone("message-own", "thread-imported"),
        )
    };
    let mut other = tombstone.clone();
    other.payload["messageId"] = json!("message-imported");
    assert!(matches!(
        apply_chat_envelope(&mut engine, &other, &NoFaults),
        Err(SyncError::CoordinateDiverged)
    ));
    assert_eq!(
        apply_chat_envelope(&mut engine, &tombstone, &NoFaults).expect("tombstone"),
        ApplyOutcome::new(ApplyDisposition::Skipped)
    );
    assert_eq!(
        stored_message(&engine, "message-own"),
        (String::new(), Some(50), 0, 0, 0)
    );

    // Only the relay's delete origin deletes, and it carries nothing else.
    let mut cache = dohc_engine_collab::WriterDocCache::new();
    for op in [
        envelope(
            "peer",
            3,
            "chat.message.delete",
            message_delete("message-imported", "thread-imported"),
        ),
        envelope(
            DELETE_ORIGIN,
            0,
            "chat.message.append",
            message_append("message-forged", "thread-imported", "Forged"),
        ),
    ] {
        assert_invalid_refusal!(apply_replication_envelope(
            &mut engine,
            &mut cache,
            &op,
            &NoFaults,
            &NoLiveLeases,
        ));
    }
    assert_eq!(
        stored_message(&engine, "message-imported"),
        ("Opening".to_owned(), None, 0, 0, 1)
    );
}

/// A joined Group keeps its read count on each computer. A person's own
/// message is read on the computer that sent it, so it must be read when it
/// arrives from their other computer too. Someone else's stays unread.
#[test]
fn a_joined_group_counts_your_message_from_your_other_computer_as_read() {
    let (_scratch, _path, mut engine) = open_store();
    seed_owner_account(&mut engine, "me");
    for operation in joined_group_ops() {
        apply_chat_envelope(&mut engine, &operation, &NoFaults).expect("joined Group");
    }

    apply_chat_envelope(
        &mut engine,
        &joined_post("ana-laptop", 0, "from-ana", "ana", 30),
        &NoFaults,
    )
    .expect("Ana's message");
    assert_eq!(joined_unread(&mut engine), 1);
    LinkedChatStore::new(&mut engine)
        .mark_thread_read(
            &dohc_engine_domain::chats::MarkThreadRead {
                workspace_id: "ws".to_owned(),
                thread_id: "thread-joined".to_owned(),
                up_to_sequence: 1,
                expected_revision: None,
                replication_owner_user_id: None,
                now_ms: 35,
            },
            &NoFaults,
        )
        .expect("read Ana's message here");
    apply_chat_envelope(
        &mut engine,
        &joined_post("my-laptop", 0, "from-me", "me", 40),
        &NoFaults,
    )
    .expect("my message from my other computer");
    assert_eq!(
        joined_unread(&mut engine),
        0,
        "your own reply is never unread"
    );
    apply_chat_envelope(
        &mut engine,
        &joined_post("ana-laptop", 1, "ana-again", "ana", 50),
        &NoFaults,
    )
    .expect("Ana's reply");
    assert_eq!(joined_unread(&mut engine), 1);
}

/// Your other computer may reply without having received someone else's
/// message, whatever the two messages' times say. A message still unread here
/// stays unread when your reply arrives.
#[test]
fn a_joined_group_keeps_an_unread_message_unread_when_your_reply_arrives() {
    for (ana_at, my_at) in [(30, 31), (40, 30)] {
        let (_scratch, _path, mut engine) = open_store();
        seed_owner_account(&mut engine, "me");
        for operation in joined_group_ops() {
            apply_chat_envelope(&mut engine, &operation, &NoFaults).expect("joined Group");
        }
        apply_chat_envelope(
            &mut engine,
            &joined_post("ana-laptop", 0, "from-ana", "ana", ana_at),
            &NoFaults,
        )
        .expect("Ana's message");
        apply_chat_envelope(
            &mut engine,
            &joined_post("my-laptop", 0, "from-me", "me", my_at),
            &NoFaults,
        )
        .expect("my reply from my other computer");
        assert_eq!(
            joined_unread(&mut engine),
            2,
            "Ana's message at {ana_at} stays unread after your reply at {my_at}"
        );
    }
}

/// A deleted message is never unread, so it does not hold your reply unread.
#[test]
fn a_joined_group_counts_your_reply_as_read_past_a_deleted_message() {
    let (_scratch, _path, mut engine) = open_store();
    seed_owner_account(&mut engine, "me");
    for operation in joined_group_ops() {
        apply_chat_envelope(&mut engine, &operation, &NoFaults).expect("joined Group");
    }
    apply_chat_envelope(
        &mut engine,
        &joined_post("ana-laptop", 0, "from-ana", "ana", 30),
        &NoFaults,
    )
    .expect("Ana's message");
    apply_chat_envelope(
        &mut engine,
        &envelope(
            DELETE_ORIGIN,
            0,
            "chat.message.delete",
            message_delete("from-ana", "thread-joined"),
        ),
        &NoFaults,
    )
    .expect("the relay deletes Ana's message");
    assert_eq!(joined_unread(&mut engine), 0);
    apply_chat_envelope(
        &mut engine,
        &joined_post("my-laptop", 0, "from-me", "me", 40),
        &NoFaults,
    )
    .expect("my message from my other computer");
    assert_eq!(
        joined_unread(&mut engine),
        0,
        "your own reply is never unread"
    );
}

/// The same holds when your message arrives before its thread and waits.
#[test]
fn a_joined_group_counts_your_waiting_message_as_read_once_its_thread_arrives() {
    let (_scratch, _path, mut engine) = open_store();
    seed_owner_account(&mut engine, "me");
    let [channel, thread] = joined_group_ops();
    apply_chat_envelope(&mut engine, &channel, &NoFaults).expect("joined Group");
    apply_chat_envelope(
        &mut engine,
        &joined_post("my-laptop", 0, "from-me", "me", 30),
        &NoFaults,
    )
    .expect("my message waits for its thread");
    apply_chat_envelope(&mut engine, &thread, &NoFaults).expect("joined thread");
    assert_eq!(
        joined_unread(&mut engine),
        0,
        "your own reply is never unread"
    );
}

fn joined_group_ops() -> [ReplicationEnvelope; 2] {
    [
        envelope(
            "owner",
            0,
            "chat.channel.create",
            json!({
                "channelId": "channel-joined",
                "name": "Joined",
                "slug": "joined",
                "kind": "channel",
                "createdAtMs": 10,
                "wireId": "group-wire"
            }),
        ),
        envelope(
            "owner",
            1,
            "chat.thread.create",
            json!({
                "threadId": "thread-joined",
                "title": "Joined thread",
                "createdAtMs": 20,
                "channelSlug": "joined",
                "channelWireId": "group-wire",
                "channelJoined": true
            }),
        ),
    ]
}

fn joined_post(origin: &str, seq: i64, id: &str, user: &str, at_ms: i64) -> ReplicationEnvelope {
    envelope(
        origin,
        seq,
        "chat.message.append",
        json!({
            "messageId": id,
            "threadId": "thread-joined",
            "authorKind": "human",
            "authorDisplayName": user,
            "authorUserId": user,
            "body": "Hi",
            "createdAtMs": at_ms
        }),
    )
}

fn joined_unread(engine: &mut EngineStore) -> i64 {
    LinkedChatStore::new(engine)
        .list_channels("ws")
        .expect("channels")
        .into_iter()
        .find(|summary| summary.channel.channel_id == "channel-joined")
        .expect("the joined Group")
        .unread_count
}

#[test]
fn a_pulled_message_naming_agents_to_wake_starts_no_run() {
    let (_scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "peer");
    let op = envelope(
        "peer",
        3,
        "chat.message.append",
        json!({
            "messageId": "wake-me",
            "threadId": "thread-imported",
            "authorKind": "human",
            "authorDisplayName": "Ana",
            "body": "@Nova go",
            "createdAtMs": 30,
            "wakeAgentIds": ["default"]
        }),
    );
    apply_chat_envelope(&mut engine, &op, &NoFaults).expect("the pulled message applies");
    let (messages, runs): (i64, i64) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT (SELECT COUNT(*) FROM chat_messages WHERE message_id='wake-me'), \
                 (SELECT COUNT(*) FROM chat_dispatch_ledger)",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("message and dispatch ledger counts");
    assert_eq!(messages, 1, "the pulled message is kept");
    assert_eq!(runs, 0, "a pulled message must not start an agent run");
}
