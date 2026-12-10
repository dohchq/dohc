use dohc_engine_domain::{
    BookmarkMode, BookmarkTargetKind, ChatActorKind, ChatMessageAutomation, ChatThreadLane,
    DomainError, FeedCursorValue, FollowState, FollowTargetKind, LinkedChatStore, NoFaults,
    SaveBookmark, SendMessage, SetFollow, StartChannelThread, encode_feed_cursor,
};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use serde_json::json;

const NO_FAULTS: NoFaults = NoFaults;
const WS: &str = "ws-1";

fn open(db: &std::path::Path, now: i64) -> EngineStore {
    EngineStore::open(db, now).expect("open")
}

fn start_thread(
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

fn send_msg(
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
fn an_automation_posts_only_with_its_automation_and_keeps_it_on_this_computer() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = open(&db, 1);
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_general_channel(WS, 10, &NO_FAULTS)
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
            automated("m1", named("other:hello/triage", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:Trip/Tasks", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:#stamp", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:object-tasks#", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named(" collection:object-tasks#stamp", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:object-tasks#stamp", 0)),
            "automation chain depth is invalid",
        ),
        (
            automated("m1", named("collection:../Secrets#stamp", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:Trip/../../etc#stamp", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:/etc/Tasks#stamp", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:C:/Users/Tasks#stamp", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:c:Tasks#stamp", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:Trip\\Tasks#stamp", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:Trip//Tasks#stamp", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:./Tasks#stamp", 1)),
            "automation id must be collection:<collection id>#<id>",
        ),
        (
            automated("m1", named("collection:object-tasks#stamp", 65)),
            "automation chain depth is invalid",
        ),
    ];
    for (input, expected) in refusals {
        match chats.start_channel_thread(&input, &NO_FAULTS) {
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
        chats
            .start_channel_thread(&human_owner, &NO_FAULTS)
            .is_err(),
        "a human message names no owner"
    );

    let (_, opening) = chats
        .start_channel_thread(&automated("m1", Some(stamp.clone())), &NO_FAULTS)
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
            .send_message(&reply, &NO_FAULTS)
            .expect("reply")
            .automation,
        Some(deeper.clone())
    );
    let unnamed = SendMessage {
        automation: None,
        ..reply.clone()
    };
    assert!(matches!(
        chats.send_message(&unnamed, &NO_FAULTS),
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
            &NO_FAULTS,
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
            &NO_FAULTS,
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
        .start_channel_thread(&keyed, &NO_FAULTS)
        .expect("keyed post");
    chats
        .start_channel_thread(&keyed, &NO_FAULTS)
        .expect("the same retry replays");
    let changed = StartChannelThread {
        automation: Some(ChatMessageAutomation {
            chain_depth: 3,
            ..stamp.clone()
        }),
        ..keyed
    };
    assert!(matches!(
        chats.start_channel_thread(&changed, &NO_FAULTS),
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
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = open(&db, 1);
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_general_channel(WS, 10, &NO_FAULTS)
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
            chats.start_channel_thread(&start, &NO_FAULTS).map(|_| ())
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
            &NO_FAULTS,
        )
        .expect("start");
    let reply = SendMessage {
        author_kind: ChatActorKind::Link,
        ..send_msg("t1", "m-link-reply", None, "hi", 30)
    };
    assert!(refused(chats.send_message(&reply, &NO_FAULTS).map(|_| ())));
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
fn follow_and_feed_read_journaling_require_matching_replication_owner() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = open(&db, 1);
    let follow_ops = |store: &EngineStore| {
        store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_log \
                     WHERE workspace_id = ?1 AND op_kind = 'chat.follow.set'",
                    [WS],
                    |row| row.get::<_, i64>(0),
                )
            })
            .expect("follow op count")
    };
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_general_channel(WS, 1, &NO_FAULTS)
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
            &NO_FAULTS,
        )
        .expect("thread");

    let implicit_poster_follow_ops = follow_ops(&store);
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
            &NO_FAULTS,
        )
        .expect("signed-out follow is durable");
    assert_eq!(signed_out.state, FollowState::Following);
    assert_eq!(follow_ops(&store), implicit_poster_follow_ops);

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
            &NO_FAULTS,
        )
        .unwrap_err();
    assert_eq!(mismatch.code(), "invalid-follow-target");
    assert_eq!(follow_ops(&store), 1);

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
            &NO_FAULTS,
        )
        .expect("verified follow");
    // The poster's implicit follow plus this one.
    assert_eq!(follow_ops(&store), 2);

    let mut chats = LinkedChatStore::new(&mut store);
    let head = chats
        .list_personal_feed(WS, "owner", Some(10), None)
        .expect("feed")
        .head_cursor
        .expect("head");
    chats
        .mark_feed_seen(WS, "owner", None, &head, 20, &NO_FAULTS)
        .expect("signed-out read is durable");
    let read_ops = |store: &EngineStore| {
        store
            .read_with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM replication_log \
                     WHERE workspace_id = ?1 AND op_kind = 'chat.feed.read.set'",
                    [WS],
                    |row| row.get::<_, i64>(0),
                )
            })
            .expect("feed-read op count")
    };
    assert_eq!(read_ops(&store), 0);
    let mut chats = LinkedChatStore::new(&mut store);
    let mismatch = chats
        .mark_feed_seen(WS, "owner", Some("someone-else"), &head, 21, &NO_FAULTS)
        .unwrap_err();
    assert_eq!(mismatch.code(), "invalid-follow-target");
    assert_eq!(read_ops(&store), 0);
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .mark_feed_seen(WS, "owner", Some("owner"), &head, 22, &NO_FAULTS)
        .expect("verified feed read");
    assert_eq!(read_ops(&store), 1);
}

#[test]
fn dispatch_crash_leaves_running_row_then_reclaim_makes_claimable() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    {
        let mut store = open(&db, 1);
        let mut chats = LinkedChatStore::new(&mut store);
        chats
            .ensure_agent_channel(WS, "default", "My agent", 10, &NO_FAULTS)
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
                &NO_FAULTS,
            )
            .expect("start");
        chats
            .enqueue_dispatch(WS, "mA", "default", "t1", 21, &NO_FAULTS)
            .expect("enqueue");
        chats
            .claim_next_pending(WS, "default", "run-1", "agent", None, 22, &NO_FAULTS)
            .expect("claim")
            .expect("some");
    }
    let mut store = open(&db, 2);
    let mut chats = LinkedChatStore::new(&mut store);
    assert!(
        chats
            .claim_next_pending(WS, "default", "run-2", "agent", None, 30, &NO_FAULTS)
            .expect("still wedged")
            .is_none(),
        "a dead 'running' row blocks claims until reclaimed"
    );
    let requeued = chats
        .reclaim_running_dispatches(WS, 2, 31, &NO_FAULTS)
        .expect("reclaim");
    assert_eq!(requeued, vec!["mA".to_owned()]);
    let fresh = chats
        .claim_next_pending(WS, "default", "run-3", "agent", None, 32, &NO_FAULTS)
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
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = open(&db, 1);
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_general_channel(WS, 10, &NO_FAULTS)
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
            &NO_FAULTS,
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
            .save_bookmark(&unsafe_save, &NO_FAULTS)
            .unwrap_err()
            .code(),
        "invalid-path"
    );
}

#[test]
fn mark_feed_seen_rejects_non_visible_coordinate() {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let mut store = open(&db, 1);
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .ensure_general_channel(WS, 10, &NO_FAULTS)
        .expect("gen");
    chats
        .start_channel_thread(
            &start_thread(
                "channel-general",
                "t1",
                "m0",
                "opening",
                ChatActorKind::Human,
                100,
            ),
            &NO_FAULTS,
        )
        .expect("start");
    let head = encode_feed_cursor(&FeedCursorValue {
        created_at_ms: 100,
        message_id: "m0".to_owned(),
    });
    let err = chats
        .mark_feed_seen(WS, "owner", None, &head, 200, &NO_FAULTS)
        .unwrap_err();
    assert_eq!(err.code(), "invalid-follow-target");
    chats
        .set_follow(
            &SetFollow {
                workspace_id: WS.to_owned(),
                owner_user_id: "owner".to_owned(),
                replication_owner_user_id: None,
                target_kind: FollowTargetKind::Thread,
                target_id: "t1".to_owned(),
                state: FollowState::Following,
                now_ms: 150,
            },
            &NO_FAULTS,
        )
        .expect("follow");
    let state = chats
        .mark_feed_seen(WS, "owner", Some("owner"), &head, 200, &NO_FAULTS)
        .expect("now visible");
    assert_eq!(state.last_seen_created_at_ms, 100);
    assert_eq!(state.last_seen_message_id, "m0");
    let repeated = chats
        .mark_feed_seen(WS, "owner", Some("owner"), &head, 200, &NO_FAULTS)
        .expect("repeat mark");
    assert_eq!(repeated.updated_at_ms, 201);
    let rows: Vec<(i64, String, i64)> = store
        .read_with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT origin_seq, payload_json, imported FROM replication_log \
                 WHERE workspace_id = ?1 AND op_kind = 'chat.feed.read.set' ORDER BY origin_seq",
            )?;
            let mapped = stmt.query_map([WS], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
            mapped.collect()
        })
        .expect("feed-read replication rows");
    assert_eq!(rows.len(), 2);
    assert_ne!(rows[0].0, rows[1].0);
    assert_eq!(rows[0].2, 0);
    assert_eq!(rows[1].2, 0);
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&rows[0].1).expect("first read payload"),
        json!({
            "ownerUserId": "owner",
            "lastSeenCreatedAtMs": 100,
            "lastSeenMessageId": "m0",
            "atMs": 200,
            "ownerPrivateAccountId": "owner",
        })
    );
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&rows[1].1).expect("second read payload"),
        json!({
            "ownerUserId": "owner",
            "lastSeenCreatedAtMs": 100,
            "lastSeenMessageId": "m0",
            "atMs": 201,
            "ownerPrivateAccountId": "owner",
        })
    );
}

// =====================================================================
// NON-TAUTOLOGICAL differentials — validated against REAL TS output.
// Fixtures produced by running the exact TS algorithms under Node/V8
// (channelSlugForName, linkedChatProjectionPath, encodeFeedCursor).
// =====================================================================
