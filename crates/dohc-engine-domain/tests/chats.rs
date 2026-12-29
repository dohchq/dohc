use dohc_engine_domain::{
    AUTOMATION_GROUP_COVERAGE_MS, AUTOMATION_GROUP_FUTURE_MS, AutomationGroupHandover,
    AutomationGroupHandoverAutomation, AutomationGroupRelayRecord, AutomationGroupSubscription,
    AutomationGroupWatch, AutomationTrigger, BookmarkMode, BookmarkTargetKind, ChatActorKind,
    ChatMessageAutomation, ChatThreadLane, DomainError, FollowState, FollowTargetKind,
    LinkedChatStore, MAX_AUTOMATION_GROUP_HANDOVER_MESSAGES, NoFaults, SaveBookmark, SendMessage,
    SetFollow, StartChannelThread, read_automation_group_skips, release_automation_groups,
    watch_automation_groups,
};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_testkit::open_store;
use serde_json::json;

const WS: &str = "ws-1";

pub(super) fn start_thread(
    channel_id: &str,
    thread_id: &str,
    message_id: &str,
    body: &str,
    kind: ChatActorKind,
    now: i64,
) -> StartChannelThread {
    StartChannelThread {
        automation: None,
        workspace_id: WS.to_owned(),
        channel_id: channel_id.to_owned(),
        thread_id: thread_id.to_owned(),
        message_id: message_id.to_owned(),
        title: None,
        lane: ChatThreadLane::Posts,
        own_thread: false,
        author_kind: kind,
        author_display_name: "Ada".to_owned(),
        author_owner_display_name: None,
        author_user_id: Some("user-ada".to_owned()),
        origin: None,
        body: body.to_owned(),
        needs_decision: false,
        options: Vec::new(),
        option_details: Vec::new(),
        attachments: Vec::new(),
        now_ms: now,
        request_id: None,
        author_agent_id: None,
        author_reported: None,
        work: None,
        wake_agent_ids: Vec::new(),
    }
}

pub(super) fn send_msg(
    thread_id: &str,
    message_id: &str,
    parent: Option<&str>,
    body: &str,
    now: i64,
) -> SendMessage {
    SendMessage {
        automation: None,
        workspace_id: WS.to_owned(),
        thread_id: thread_id.to_owned(),
        message_id: message_id.to_owned(),
        author_kind: ChatActorKind::Human,
        author_display_name: "Ada".to_owned(),
        author_owner_display_name: None,
        author_user_id: Some("user-ada".to_owned()),
        parent_message_id: parent.map(str::to_owned),
        origin: None,
        body: body.to_owned(),
        needs_decision: false,
        options: Vec::new(),
        option_details: Vec::new(),
        attachments: Vec::new(),
        now_ms: now,
        request_id: None,
        author_agent_id: None,
        author_reported: None,
        work: None,
        wake_agent_ids: Vec::new(),
    }
}

#[test]
fn channel_pages_and_single_lookups_choose_the_lowest_wire_id_in_the_workspace() {
    let (_scratch, _, mut store) = open_store();
    store
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(
                "INSERT INTO chat_channels \
                 (workspace_id, channel_id, name, slug, kind, created_at_ms, updated_at_ms) \
                 VALUES ('ws-1', 'a', 'A', 'a', 'channel', 1, 1), \
                        ('ws-1', 'b', 'B', 'b', 'channel', 1, 1); \
                 INSERT INTO chat_channel_wire_ids (workspace_id, wire_id, channel_id) \
                 VALUES ('ws-1', 'wire-z', 'a'), ('ws-1', 'wire-b', 'a'), \
                        ('other', 'wire-a', 'a'), ('other', 'wire-b', 'b');",
            )
            .map_err(StorageError::persist_public)
        })
        .unwrap();
    let chats = LinkedChatStore::new(&mut store);
    let mut after = None;
    for (id, expected) in [("a", Some("wire-b")), ("b", None)] {
        let page = chats.list_channels_page(WS, after, 1).unwrap();
        assert_eq!(page.len(), 1);
        assert_eq!(page[0].channel.channel_id, id);
        assert_eq!(page[0].wire_id.as_deref(), expected);
        assert_eq!(chats.get_channel_wire_id(WS, id).unwrap(), page[0].wire_id);
        after = Some((1, id));
    }
}

#[test]
fn a_reply_with_an_unsafe_timestamp_leaves_the_thread_usable() {
    let (_scratch, _, mut store) = open_store();
    let mut chats = LinkedChatStore::new(&mut store);
    let channel = chats
        .ensure_general_channel(WS, 10, &NoFaults)
        .expect("general");
    let opening = start_thread(
        &channel.channel_id,
        "t",
        "first",
        "Hi",
        ChatActorKind::Human,
        20,
    );
    chats
        .start_channel_thread(&opening, &NoFaults)
        .expect("open thread");

    let mut reply = send_msg(
        "t",
        "second",
        Some("first"),
        "Hi again",
        9_007_199_254_740_992,
    );
    assert!(matches!(
        chats.send_message(&reply, &NoFaults),
        Err(DomainError::Chat {
            code: "invalid-message-body",
            ..
        })
    ));
    reply.now_ms = 30;
    let written = chats
        .send_message(&reply, &NoFaults)
        .expect("retry the same message");
    assert_eq!(written.message_order, 1);
}

const GROUP_RULE: &str = "collection:tasks#watch";
const YEAR_MS: i64 = 365 * 24 * 60 * 60 * 1000;

fn group_watch(
    store: &mut EngineStore,
    handover: Option<AutomationGroupHandover>,
) -> AutomationGroupWatch {
    let channel = LinkedChatStore::new(store)
        .ensure_general_channel(WS, 1, &NoFaults)
        .unwrap();
    AutomationGroupWatch {
        generation: if handover.is_some() { 1 } else { 0 },
        subscriptions: vec![AutomationGroupSubscription {
            automation_id: GROUP_RULE.to_owned(),
            channel_id: channel.channel_id,
            starts_with: None,
        }],
        relay: handover.map(|handover| AutomationGroupRelayRecord {
            generation: 1,
            handover: Some(handover),
        }),
    }
}

fn group_post(store: &mut EngineStore, id: &str, at: i64) -> usize {
    let mut chats = LinkedChatStore::new(store);
    let opening = start_thread(
        "channel-general",
        &format!("thread-{id}"),
        id,
        "Hello",
        ChatActorKind::Human,
        at,
    );
    chats.start_channel_thread(&opening, &NoFaults).unwrap();
    chats.take_automation_claims().len()
}

#[test]
fn a_fast_watch_does_not_block_live_group_posts_after_clock_correction() {
    let (_scratch, _, mut store) = open_store();
    let watch = group_watch(&mut store, None);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    watch_automation_groups(&mut store, WS, &watch, now - 10, &NoFaults).unwrap();
    watch_automation_groups(&mut store, WS, &watch, now + YEAR_MS, &NoFaults).unwrap();
    // No further watch between correcting the clock and receiving this message.
    assert_eq!(group_post(&mut store, "live", now), 1);
    assert_eq!(
        read_automation_group_skips(&store, WS).unwrap().late_at_ms,
        None
    );
    let released = release_automation_groups(&mut store, WS, now, &NoFaults).unwrap();
    assert_eq!(
        released.handover.automations[0].decided,
        [("live".to_owned(), now)]
    );
}

#[test]
fn correcting_a_running_groups_start_replays_with_the_watch_clock() {
    let (_scratch, _, mut store) = open_store();
    let watch = group_watch(&mut store, None);
    watch_automation_groups(&mut store, WS, &watch, YEAR_MS, &NoFaults).unwrap();
    let now = 30;
    let limit = now + AUTOMATION_GROUP_FUTURE_MS;
    for (id, at) in [
        ("before", now - 1),
        ("eligible", limit),
        ("ahead", limit + 1),
    ] {
        assert_eq!(group_post(&mut store, id, at), 0);
    }
    let replay = watch_automation_groups(&mut store, WS, &watch, now, &NoFaults).unwrap();
    assert_eq!(replay.claims.len(), 1);
    assert_eq!(
        replay.claims[0].trigger,
        AutomationTrigger::Key {
            key: "message:eligible".to_owned()
        }
    );
    assert_eq!(
        read_automation_group_skips(&store, WS).unwrap().ahead_at_ms,
        Some(now)
    );
    // An ordinary refresh keeps its start and does not replay stored posts.
    assert!(
        watch_automation_groups(&mut store, WS, &watch, now + 1, &NoFaults)
            .unwrap()
            .claims
            .is_empty()
    );
}

#[test]
fn a_fast_release_only_excludes_discarded_decisions_and_their_timestamp_ties() {
    let (_a, _, mut first) = open_store();
    let watch = group_watch(&mut first, None);
    watch_automation_groups(&mut first, WS, &watch, 1, &NoFaults).unwrap();
    assert_eq!(group_post(&mut first, "seen", 20), 1);
    let released = release_automation_groups(&mut first, WS, YEAR_MS, &NoFaults).unwrap();
    assert_eq!(released.handover.floor_ms, 21);
    assert!(released.handover.automations[0].decided.is_empty());

    let (_b, _, mut second) = open_store();
    let takeover = group_watch(&mut second, Some(released.handover));
    for (id, at) in [("seen", 20), ("tie", 20), ("fresh", 21)] {
        assert_eq!(group_post(&mut second, id, at), 0);
    }
    let replay = watch_automation_groups(&mut second, WS, &takeover, 30, &NoFaults).unwrap();
    assert_eq!(replay.claims.len(), 1);
    assert_eq!(
        replay.claims[0].trigger,
        AutomationTrigger::Key {
            key: "message:fresh".to_owned()
        }
    );
    let next = release_automation_groups(&mut second, WS, 31, &NoFaults).unwrap();
    assert_eq!(next.handover.floor_ms, 21);
}

#[test]
fn a_fast_first_watch_does_not_export_an_unusable_start_or_floor() {
    let (_a, _, mut first) = open_store();
    let watch = group_watch(&mut first, None);
    watch_automation_groups(&mut first, WS, &watch, YEAR_MS, &NoFaults).unwrap();
    let handover = release_automation_groups(&mut first, WS, YEAR_MS, &NoFaults)
        .unwrap()
        .handover;
    assert_eq!(handover.floor_ms, -9_007_199_254_740_991);

    let (_b, _, mut second) = open_store();
    let mut takeover = group_watch(&mut second, Some(handover));
    let subscriptions = std::mem::take(&mut takeover.subscriptions);
    watch_automation_groups(&mut second, WS, &takeover, 30, &NoFaults).unwrap();
    assert_eq!(group_post(&mut second, "before", 29), 0);
    assert_eq!(group_post(&mut second, "after", 31), 0);
    takeover.subscriptions = subscriptions;
    let replay = watch_automation_groups(&mut second, WS, &takeover, 32, &NoFaults).unwrap();
    assert_eq!(replay.claims.len(), 1);
    assert_eq!(
        replay.claims[0].trigger,
        AutomationTrigger::Key {
            key: "message:after".to_owned()
        }
    );
    let corrected = release_automation_groups(&mut first, WS, 30, &NoFaults).unwrap();
    assert_eq!(corrected.handover.automations[0].since_ms, 30);
    assert_eq!(
        release_automation_groups(&mut first, WS, 32, &NoFaults).unwrap(),
        corrected
    );
    watch_automation_groups(&mut first, WS, &watch, 33, &NoFaults).unwrap();
    assert_eq!(group_post(&mut first, "corrected", 34), 1);
}

#[test]
fn group_watch_keeps_its_age_limit_and_drops_all_ties_at_the_size_limit() {
    let (_scratch, _, mut store) = open_store();
    let handover = AutomationGroupHandover {
        floor_ms: 1,
        automations: vec![AutomationGroupHandoverAutomation {
            automation_id: GROUP_RULE.to_owned(),
            since_ms: 1,
            decided: (0..MAX_AUTOMATION_GROUP_HANDOVER_MESSAGES)
                .map(|n| (format!("previous-{n}"), 20))
                .collect(),
        }],
    };
    let watch = group_watch(&mut store, Some(handover));
    let now = AUTOMATION_GROUP_COVERAGE_MS + 20;
    watch_automation_groups(&mut store, WS, &watch, now, &NoFaults).unwrap();
    assert_eq!(group_post(&mut store, "expired", 19), 0);
    assert!(
        read_automation_group_skips(&store, WS)
            .unwrap()
            .late_at_ms
            .is_some()
    );
    assert_eq!(group_post(&mut store, "new", 21), 1);
    assert_eq!(group_post(&mut store, "tie", 20), 0);
    let released = release_automation_groups(&mut store, WS, now, &NoFaults).unwrap();
    assert_eq!(released.handover.floor_ms, 21);
    assert_eq!(
        released.handover.automations[0].decided,
        [("new".to_owned(), 21)]
    );
}

#[test]
fn an_automation_posts_only_with_its_automation_and_keeps_it_on_this_computer() {
    let (_scratch, _, mut store) = open_store();
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_general_channel(WS, 10, &NoFaults)
        .expect("gen");
    let stamp = ChatMessageAutomation {
        automation_id: "collection:object-tasks#stamp".to_owned(),
        chain_depth: 1,
    };
    let automated =
        |message_id: &str, automation: Option<ChatMessageAutomation>| StartChannelThread {
            author_display_name: "Stamp the finish date".to_owned(),
            author_owner_display_name: Some("Ice".to_owned()),
            automation,
            ..start_thread(
                "channel-general",
                &format!("t-{message_id}"),
                message_id,
                "Done @ana",
                ChatActorKind::Automation,
                20,
            )
        };
    let named = |automation_id: &str, chain_depth: u32| {
        Some(ChatMessageAutomation {
            automation_id: automation_id.to_owned(),
            chain_depth,
        })
    };
    let refusals = [
        (
            automated("m0", None),
            "an automation message must name its automation",
        ),
        (
            StartChannelThread {
                automation: Some(stamp.clone()),
                ..start_thread(
                    "channel-general",
                    "t-h",
                    "m-h",
                    "Hi",
                    ChatActorKind::Human,
                    20,
                )
            },
            "only an automation message names an automation",
        ),
        (
            StartChannelThread {
                automation: Some(stamp.clone()),
                ..start_thread(
                    "channel-general",
                    "t-a",
                    "m-a",
                    "Hi",
                    ChatActorKind::Agent,
                    20,
                )
            },
            "only an automation message names an automation",
        ),
        (
            automated("m1", named("collection:object-tasks#stamp", 0)),
            "automation chain depth is invalid",
        ),
        (
            automated("m1", named("collection:object-tasks#stamp", 65)),
            "automation chain depth is invalid",
        ),
    ];
    let invalid_ids = [
        "other:hello/triage",
        "collection:Trip/Tasks",
        "collection:#stamp",
        "collection:object-tasks#",
        " collection:object-tasks#stamp",
        "collection:../Secrets#stamp",
        "collection:Trip/../../etc#stamp",
        "collection:/etc/Tasks#stamp",
        "collection:C:/Users/Tasks#stamp",
        "collection:c:Tasks#stamp",
        "collection:Trip\\Tasks#stamp",
        "collection:Trip//Tasks#stamp",
        "collection:./Tasks#stamp",
    ]
    .map(|id| {
        (
            automated("m1", named(id, 1)),
            "automation id must be collection:<collection id>#<id>",
        )
    });
    for (input, expected) in refusals.into_iter().chain(invalid_ids) {
        match chats.start_channel_thread(&input, &NoFaults) {
            Err(DomainError::InvalidInput { reason }) => assert_eq!(reason, expected),
            other => panic!("expected {expected:?}, got {other:?}"),
        }
    }
    let human_owner = start_thread(
        "channel-general",
        "t-o",
        "m-o",
        "Hi",
        ChatActorKind::Human,
        20,
    );
    let human_owner = StartChannelThread {
        author_owner_display_name: Some("Ice".to_owned()),
        ..human_owner
    };
    assert!(
        chats.start_channel_thread(&human_owner, &NoFaults).is_err(),
        "a human message names no owner"
    );

    let (_, opening) = chats
        .start_channel_thread(&automated("m1", Some(stamp.clone())), &NoFaults)
        .expect("the executor posts");
    assert_eq!(opening.author_kind, ChatActorKind::Automation);
    assert_eq!(opening.author_owner_display_name.as_deref(), Some("Ice"));
    assert_eq!(opening.automation, Some(stamp.clone()));
    assert_eq!(
        chats
            .read_state(WS, "t-m1")
            .expect("read state")
            .last_read_sequence,
        0
    );

    let deeper = ChatMessageAutomation {
        chain_depth: 2,
        ..stamp.clone()
    };
    let reply = SendMessage {
        author_kind: ChatActorKind::Automation,
        author_display_name: "Stamp the finish date".to_owned(),
        author_owner_display_name: Some("Ice".to_owned()),
        automation: Some(deeper.clone()),
        ..send_msg("t-m1", "m2", Some("m1"), "Again", 30)
    };
    assert_eq!(
        chats
            .send_message(&reply, &NoFaults)
            .expect("reply")
            .automation,
        Some(deeper.clone())
    );
    let unnamed = SendMessage {
        automation: None,
        ..reply.clone()
    };
    assert!(matches!(
        chats.send_message(&unnamed, &NoFaults),
        Err(DomainError::InvalidInput {
            reason: "an automation message must name its automation"
        })
    ));
    let page = chats.list_messages(WS, "t-m1", 10, None).expect("messages");
    let read: Vec<_> = page
        .messages
        .iter()
        .map(|message| {
            (
                message.message_id.as_str(),
                message.author_kind,
                message.automation.clone(),
            )
        })
        .collect();
    assert_eq!(
        read,
        vec![
            ("m1", ChatActorKind::Automation, Some(stamp.clone())),
            ("m2", ChatActorKind::Automation, Some(deeper))
        ]
    );
    let mentions = chats
        .list_mentions_for_handle(WS, "ana", None, 10)
        .expect("mentions");
    assert_eq!(
        mentions
            .iter()
            .map(|mention| (mention.message_id.as_str(), mention.author_kind))
            .collect::<Vec<_>>(),
        vec![("m1", ChatActorKind::Automation)]
    );

    chats
        .start_channel_thread(
            &start_thread(
                "channel-general",
                "t-ada",
                "m-ada",
                "Hi",
                ChatActorKind::Human,
                35,
            ),
            &NoFaults,
        )
        .expect("ada posts");
    chats
        .set_follow(
            &SetFollow {
                workspace_id: WS.to_owned(),
                owner_user_id: "reader".to_owned(),
                replication_owner_user_id: None,
                target_kind: FollowTargetKind::Person,
                target_id: "user-ada".to_owned(),
                state: FollowState::Following,
                now_ms: 40,
            },
            &NoFaults,
        )
        .expect("follow ada");
    let feed = chats
        .list_personal_feed(WS, "reader", Some(10), None)
        .expect("feed");
    assert_eq!(
        feed.items
            .iter()
            .map(|item| item.message.message_id.as_str())
            .collect::<Vec<_>>(),
        vec!["m-ada"]
    );

    let keyed = StartChannelThread {
        request_id: Some("post-1".to_owned()),
        ..automated("m3", Some(stamp.clone()))
    };
    chats
        .start_channel_thread(&keyed, &NoFaults)
        .expect("keyed post");
    chats
        .start_channel_thread(&keyed, &NoFaults)
        .expect("the same retry replays");
    let changed = StartChannelThread {
        automation: Some(ChatMessageAutomation {
            chain_depth: 3,
            ..stamp.clone()
        }),
        ..keyed
    };
    assert!(matches!(
        chats.start_channel_thread(&changed, &NoFaults),
        Err(DomainError::IdempotencyKeyReuseMismatch)
    ));

    let indexed: String = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT text FROM engine_search_chat_messages_fts \
                 WHERE workspace_id = ?1 AND message_id = 'm1'",
                [WS],
                |row| row.get(0),
            )
            .map_err(StorageError::corrupt_public)
        })
        .expect("indexed automation message");
    assert_eq!(
        indexed,
        "Stamp the finish date\nStamp the finish date (automation)\nDone @ana"
    );

    let payloads: Vec<serde_json::Value> = store
        .read_with(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT payload_json FROM replication_log \
                     WHERE workspace_id = ?1 AND op_kind = 'chat.message.append' \
                     AND json_extract(payload_json, '$.authorKind') = 'automation' ORDER BY origin_seq",
                )
                .map_err(StorageError::corrupt_public)?;
            let rows = stmt
                .query_map([WS], |row| row.get::<_, String>(0))
                .map_err(StorageError::corrupt_public)?;
            rows.collect::<rusqlite::Result<Vec<_>>>()
                .map_err(StorageError::corrupt_public)
        })
        .expect("journaled messages")
        .iter()
        .map(|payload| serde_json::from_str(payload).expect("json"))
        .collect();
    assert_eq!(
        payloads
            .iter()
            .map(|payload| payload["chainDepth"].clone())
            .collect::<Vec<_>>(),
        vec![json!(1), json!(2), json!(1)],
        "the depth travels so a chain of automations stops across computers"
    );
    for payload in payloads {
        assert_eq!(payload["authorKind"], "automation");
        assert_eq!(payload["authorOwnerDisplayName"], "Ice");
        assert_eq!(payload["authorUserId"], "user-ada");
        assert!(
            payload.get("automation").is_none() && payload.get("automationId").is_none(),
            "{payload}"
        );
    }
}

/// Only the relay writes a link message. Neither local write path takes a
/// link author, with or without an account, and a refusal writes nothing.
#[test]
fn local_writes_refuse_a_link_author() {
    let (_scratch, _, mut store) = open_store();
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_general_channel(WS, 10, &NoFaults)
        .expect("gen");
    let refused = |result: Result<_, DomainError>| {
        matches!(
            result,
            Err(DomainError::InvalidInput {
                reason: "only the relay writes a link message"
            })
        )
    };
    for author_user_id in [Some("user-ada".to_owned()), None] {
        let start = StartChannelThread {
            author_user_id,
            ..start_thread(
                "channel-general",
                "t-link",
                "m-link",
                "hello",
                ChatActorKind::Link,
                20,
            )
        };
        assert!(refused(
            chats.start_channel_thread(&start, &NoFaults).map(|_| ())
        ));
    }
    chats
        .start_channel_thread(
            &start_thread(
                "channel-general",
                "t1",
                "m1",
                "hello",
                ChatActorKind::Human,
                20,
            ),
            &NoFaults,
        )
        .expect("start");
    let reply = SendMessage {
        author_kind: ChatActorKind::Link,
        ..send_msg("t1", "m-link-reply", None, "hi", 30)
    };
    assert!(refused(chats.send_message(&reply, &NoFaults).map(|_| ())));
    let page = chats.list_messages(WS, "t1", 10, None).expect("list");
    assert_eq!(
        page.messages
            .iter()
            .map(|message| message.message_id.as_str())
            .collect::<Vec<_>>(),
        ["m1"]
    );
    assert!(
        chats.get_message(WS, "m-link").is_err(),
        "no link thread was started"
    );
}

#[test]
fn first_file_comment_at_creation_time_exports_the_thread_once() {
    let (_scratch, _, mut store) = open_store();
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .create_thread(
            &dohc_engine_domain::CreateFileThread {
                workspace_id: WS.to_owned(),
                thread_id: "t1".to_owned(),
                title: String::new(),
                linked_object_id: "note".to_owned(),
                linked_path_hint: Some("note.md".to_owned()),
                now_ms: 20,
                request_id: "create-file-thread".to_owned(),
            },
            &NoFaults,
        )
        .expect("create file thread");
    chats
        .send_message(&send_msg("t1", "m1", None, "comment", 20), &NoFaults)
        .expect("send first comment");
    let creates = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM replication_log WHERE op_kind='chat.thread.create'",
                [],
                |row| row.get::<_, i64>(0),
            )
        })
        .expect("count thread exports");
    assert_eq!(creates, 1);
}

/// A send finds its thread and parent in the log by the time their chat rows
/// keep. Log rows with another time must still count.
#[test]
fn a_reply_keeps_its_parent_when_the_log_has_another_time() {
    let (_scratch, _, mut store) = open_store();
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_general_channel(WS, 1, &NoFaults)
        .expect("general");
    let opening = start_thread(
        "channel-general",
        "t1",
        "m1",
        "hi",
        ChatActorKind::Human,
        20,
    );
    chats
        .start_channel_thread(&opening, &NoFaults)
        .expect("start");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE replication_log SET recorded_at_ms=recorded_at_ms+1",
                [],
            )
            .map_err(StorageError::persist_public)
        })
        .expect("move log times");
    LinkedChatStore::new(&mut store)
        .send_message(&send_msg("t1", "m2", Some("m1"), "reply", 30), &NoFaults)
        .expect("reply");
    let logged: (i64, Option<String>) = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT (SELECT COUNT(*) FROM replication_log WHERE op_kind='chat.thread.create'), \
                   json_extract(payload_json,'$.parentMessageId') FROM replication_log \
                 WHERE json_extract(payload_json,'$.messageId')='m2' AND op_kind='chat.message.append'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .expect("logged reply");
    assert_eq!(logged, (1, Some("m1".to_owned())));
}

#[test]
fn follow_and_feed_read_journaling_require_matching_replication_owner() {
    let (_scratch, _, mut store) = open_store();
    let op_count = |store: &EngineStore, kind: &str| {
        store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_log \
                     WHERE workspace_id = ?1 AND op_kind = ?2",
                    [WS, kind],
                    |row| row.get::<_, i64>(0),
                )
            })
            .expect("journal op count")
    };
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_general_channel(WS, 1, &NoFaults)
        .expect("general");
    chats
        .start_channel_thread(
            &start_thread(
                "channel-general",
                "t1",
                "m1",
                "opening",
                ChatActorKind::Human,
                2,
            ),
            &NoFaults,
        )
        .expect("thread");

    let implicit_poster_follow_ops = op_count(&store, "chat.follow.set");
    assert_eq!(implicit_poster_follow_ops, 1);
    let mut chats = LinkedChatStore::new(&mut store);
    let signed_out = chats
        .set_follow(
            &SetFollow {
                workspace_id: WS.to_owned(),
                owner_user_id: "owner".to_owned(),
                replication_owner_user_id: None,
                target_kind: FollowTargetKind::Thread,
                target_id: "t1".to_owned(),
                state: FollowState::Following,
                now_ms: 10,
            },
            &NoFaults,
        )
        .expect("signed-out follow is durable");
    assert_eq!(signed_out.state, FollowState::Following);
    assert_eq!(
        op_count(&store, "chat.follow.set"),
        implicit_poster_follow_ops
    );

    let mut chats = LinkedChatStore::new(&mut store);
    let mismatch = chats
        .set_follow(
            &SetFollow {
                workspace_id: WS.to_owned(),
                owner_user_id: "owner".to_owned(),
                replication_owner_user_id: Some("someone-else".to_owned()),
                target_kind: FollowTargetKind::Thread,
                target_id: "t1".to_owned(),
                state: FollowState::Unfollowed,
                now_ms: 11,
            },
            &NoFaults,
        )
        .unwrap_err();
    assert_eq!(mismatch.code(), "invalid-follow-target");
    assert_eq!(op_count(&store, "chat.follow.set"), 1);

    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .set_follow(
            &SetFollow {
                workspace_id: WS.to_owned(),
                owner_user_id: "owner".to_owned(),
                replication_owner_user_id: Some("owner".to_owned()),
                target_kind: FollowTargetKind::Thread,
                target_id: "t1".to_owned(),
                state: FollowState::Following,
                now_ms: 12,
            },
            &NoFaults,
        )
        .expect("verified follow");
    // The poster's implicit follow plus this one.
    assert_eq!(op_count(&store, "chat.follow.set"), 2);

    let mut chats = LinkedChatStore::new(&mut store);
    let head = chats
        .list_personal_feed(WS, "owner", Some(10), None)
        .expect("feed")
        .head_cursor
        .expect("head");
    chats
        .mark_feed_seen(WS, "owner", None, &head, 20, &NoFaults)
        .expect("signed-out read is durable");
    assert_eq!(op_count(&store, "chat.feed.read.set"), 0);
    let mut chats = LinkedChatStore::new(&mut store);
    let mismatch = chats
        .mark_feed_seen(WS, "owner", Some("someone-else"), &head, 21, &NoFaults)
        .unwrap_err();
    assert_eq!(mismatch.code(), "invalid-follow-target");
    assert_eq!(op_count(&store, "chat.feed.read.set"), 0);
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .mark_feed_seen(WS, "owner", Some("owner"), &head, 22, &NoFaults)
        .expect("verified feed read");
    assert_eq!(op_count(&store, "chat.feed.read.set"), 1);
}

#[test]
fn an_old_automation_wake_cannot_consume_a_persons_request() {
    let (_scratch, _, mut store) = open_store();
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_agent_channel(WS, "default", "My agent", 10, &NoFaults)
        .expect("agent");
    let mut wake = start_thread(
        "channel-agent-default",
        "t1",
        "message-auto-old",
        "Check tasks",
        ChatActorKind::Automation,
        20,
    );
    wake.own_thread = true;
    wake.author_user_id = None;
    wake.author_owner_display_name = Some("Ada".to_owned());
    wake.automation = Some(ChatMessageAutomation {
        automation_id: "collection:tasks#ask".to_owned(),
        chain_depth: 1,
    });
    chats.start_channel_thread(&wake, &NoFaults).expect("wake");
    chats
        .enqueue_dispatch(WS, &wake.message_id, "default", "t1", 21, &NoFaults)
        .expect("enqueue");
    let mut ask = send_msg("t1", "mine", None, "Plan my trip", 22);
    ask.wake_agent_ids.push("default".to_owned());
    chats.send_message(&ask, &NoFaults).expect("ask");
    let claim = |chats: &mut LinkedChatStore<'_>, run, now| {
        chats
            .claim_next_pending(WS, "default", run, "agent", None, now, &NoFaults)
            .expect("claim")
            .expect("pending request")
    };
    assert_eq!(claim(&mut chats, "old", 23).chain_depth, 2);
    chats
        .fail_dispatch(
            WS,
            "old",
            "cannot-verify-automation-wake",
            None,
            24,
            &NoFaults,
        )
        .expect("skip");
    assert_eq!(
        chats.recent_dispatch_count(WS, "t1", 0.0).expect("count"),
        0
    );
    let own = claim(&mut chats, "own", 25);
    assert_eq!(own.dispatch.trigger_message_id, "mine");
    assert_eq!(own.chain_depth, 0);
}

#[test]
fn dispatch_crash_leaves_running_row_then_reclaim_makes_claimable() {
    let (_scratch, db, mut store) = open_store();
    {
        let mut chats = LinkedChatStore::new(&mut store);
        chats
            .ensure_agent_channel(WS, "default", "My agent", 10, &NoFaults)
            .expect("agent");
        chats
            .start_channel_thread(
                &start_thread(
                    "channel-agent-default",
                    "t1",
                    "mA",
                    "@agent",
                    ChatActorKind::Human,
                    20,
                ),
                &NoFaults,
            )
            .expect("start");
        chats
            .enqueue_dispatch(WS, "mA", "default", "t1", 21, &NoFaults)
            .expect("enqueue");
        chats
            .claim_next_pending(WS, "default", "run-1", "agent", None, 22, &NoFaults)
            .expect("claim")
            .expect("some");
    }
    drop(store);
    let mut store = EngineStore::open(&db, 2).expect("reopen");
    let mut chats = LinkedChatStore::new(&mut store);
    assert!(
        chats
            .claim_next_pending(WS, "default", "run-2", "agent", None, 30, &NoFaults)
            .expect("still wedged")
            .is_none(),
        "a dead 'running' row blocks claims until reclaimed"
    );
    let requeued = chats
        .reclaim_running_dispatches(WS, 2, 31, &NoFaults)
        .expect("reclaim");
    assert_eq!(requeued, vec!["mA".to_owned()]);
    let fresh = chats
        .claim_next_pending(WS, "default", "run-3", "agent", None, 32, &NoFaults)
        .expect("fresh claim")
        .expect("some");
    assert_eq!(fresh.dispatch.trigger_message_id, "mA");
    assert_eq!(fresh.run.run_id, "run-3");

    let failed: Option<String> = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT failure_reason FROM agent_run_records WHERE run_id = 'run-1'",
                [],
                |r| r.get(0),
            )
        })
        .expect("run-1 row");
    assert_eq!(failed, Some("reclaimed-crashed".to_owned()));
}

#[test]
fn save_bookmark_rejects_unsafe_destination_path() {
    let (_scratch, _, mut store) = open_store();
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_general_channel(WS, 10, &NoFaults)
        .expect("gen");
    chats
        .start_channel_thread(
            &start_thread(
                "channel-general",
                "t1",
                "m0",
                "opening",
                ChatActorKind::Human,
                20,
            ),
            &NoFaults,
        )
        .expect("start");
    let unsafe_save = SaveBookmark {
        workspace_id: WS.to_owned(),
        owner_user_id: "owner".to_owned(),
        target_kind: BookmarkTargetKind::Thread,
        target_id: "t1".to_owned(),
        mode: BookmarkMode::Live,
        destination_path: "../outside.md".to_owned(),
        now_ms: 30,
    };
    assert_eq!(
        chats
            .save_bookmark(&unsafe_save, &NoFaults)
            .unwrap_err()
            .code(),
        "invalid-path"
    );
}
