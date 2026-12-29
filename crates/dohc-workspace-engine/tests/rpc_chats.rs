use crate::common;

use common::*;
use dohc_engine_protocol::{
    error::ErrorCode, transport::InProcessTransport, wire::WorkspaceHandle,
};
use dohc_engine_storage::{EngineStore, NoFaults};
use dohc_engine_sync::{ReplicationEnvelope, apply_chat_envelope};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use dohc_workspace_engine::{EngineService, root_binding::write_root_binding};
use serde_json::{Value, json};
use std::sync::Arc;

async fn open_chat_workspace(
    transport: &InProcessTransport<EngineService>,
    scratch: &ScratchDir,
    workspace_id: &str,
) -> WorkspaceHandle {
    write_root_binding(scratch.path(), TOKEN).expect("root binding");
    open_workspace(
        transport,
        1,
        json!({ "rootDir": scratch.path().to_string_lossy(), "workspaceId": workspace_id }),
    )
    .await
}

async fn call(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    method: &str,
    params: Value,
) -> Value {
    // Boxed so the scenario retains a pointer while the bounded busy retry runs.
    Box::pin(common::call(transport, handle, 1, method, params)).await
}

async fn call_error(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
    method: &str,
    params: Value,
) -> dohc_engine_protocol::error::WireError {
    Box::pin(common::call_error(transport, handle, 1, method, params)).await
}

async fn project_channel(
    transport: &InProcessTransport<EngineService>,
    handle: &WorkspaceHandle,
) -> Value {
    let channels = call(transport, handle, "chats.channels.list", json!({})).await;
    channels["channels"]
        .as_array()
        .expect("channels")
        .iter()
        .find(|channel| channel["channelId"] == "channel-project")
        .expect("project channel")
        .clone()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn chat_rpc_surface_is_bounded_scoped_and_covers_dispatch_lifecycle() {
    let first = ScratchDir::new().expect("first scratch");
    let second = ScratchDir::new().expect("second scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let mut first_handle = open_chat_workspace(&transport, &first, "rpc-chat-first").await;
    let second_handle = open_chat_workspace(&transport, &second, "rpc-chat-second").await;

    let created = call(
        &transport,
        &first_handle,
        "chats.channels.create",
        json!({
            "channelId": "channel-project",
            "name": "Project Alpha",
            "kind": "channel",
            "nowMs": 10,
        }),
    )
    .await;
    assert_eq!(created["slug"], json!("project-alpha"));
    assert_eq!(created["workspaceId"], json!("rpc-chat-first"));
    for reserved in ["channel_wire_general_v1", "channel_wire_agent_v1"] {
        let error = call_error(
            &transport,
            &first_handle,
            "chats.channels.create",
            json!({
                "channelId": reserved,
                "name": format!("Reserved {reserved}"),
                "kind": "channel",
                "nowMs": 10,
            }),
        )
        .await;
        assert_eq!(error.code, ErrorCode::InvalidParams);
    }

    let general = call(
        &transport,
        &first_handle,
        "chats.channels.ensureGeneral",
        json!({ "nowMs": 11 }),
    )
    .await;
    let general_wire = call(
        &transport,
        &first_handle,
        "chats.channels.getWireId",
        json!({ "channelId": "channel-general" }),
    )
    .await;
    assert_eq!(general_wire["wireId"], json!("channel_wire_general_v1"));
    let unknown_wire = call_error(
        &transport,
        &first_handle,
        "chats.channels.getWireId",
        json!({ "channelId": "missing-channel" }),
    )
    .await;
    assert_eq!(unknown_wire.code, ErrorCode::InvalidParams);
    assert_eq!(general["slug"], json!("general"));
    let agent = call(
        &transport,
        &first_handle,
        "chats.channels.ensureAgent",
        json!({
            "agentId": "default",
            "name": "My agent",
            "nowMs": 12,
        }),
    )
    .await;
    assert_eq!(agent["kind"], json!("agent"));
    assert_eq!(agent["channelId"], json!("channel-agent-default"));

    let channels = call(&transport, &first_handle, "chats.channels.list", json!({})).await;
    assert_eq!(channels["channels"].as_array().expect("channels").len(), 3);
    let project = channels["channels"]
        .as_array()
        .expect("channels")
        .iter()
        .find(|channel| channel["channelId"].as_str() == Some("channel-project"))
        .expect("project channel");
    assert_eq!(project["threadCount"], json!(0));
    assert_eq!(project["unreadCount"], json!(0));
    // The list carries each channel's wire id so callers skip one
    // `getWireId` round trip per channel.
    assert_eq!(project["wireId"], json!("channel-project"));
    let listed_general = channels["channels"]
        .as_array()
        .expect("channels")
        .iter()
        .find(|channel| channel["channelId"].as_str() == Some("channel-general"))
        .expect("general channel");
    assert_eq!(listed_general["wireId"], json!("channel_wire_general_v1"));
    let found = call(
        &transport,
        &first_handle,
        "chats.channels.findBySlug",
        json!({ "slug": "Project Alpha" }),
    )
    .await;
    assert_eq!(found["channelId"], json!("channel-project"));

    let unknown_channel = call_error(
        &transport,
        &first_handle,
        "chats.threads.start",
        json!({
            "channelId": "missing-channel",
            "threadId": "bad-thread",
            "messageId": "bad-message",
            "title": "Bad",
            "authorKind": "human",
            "authorDisplayName": "Alice",
            "authorUserId": "alice",
            "body": "must fail",
            "nowMs": 20,
        }),
    )
    .await;
    assert_eq!(unknown_channel.code, ErrorCode::InvalidParams);

    let reserved_first_message = call_error(
        &transport,
        &first_handle,
        "chats.threads.start",
        json!({
            "channelId": "channel-project",
            "threadId": "reserved-message-thread",
            "messageId": "__thread__",
            "authorKind": "human",
            "authorDisplayName": "Alice",
            "body": "must fail",
            "nowMs": 21,
        }),
    )
    .await;
    assert_eq!(reserved_first_message.code, ErrorCode::InvalidParams);

    let overlong_message_id = "x".repeat(257);
    let byte_heavy_message_id = "😀".repeat(200);
    let overlong_first_message = call_error(
        &transport,
        &first_handle,
        "chats.threads.start",
        json!({
            "channelId": "channel-project",
            "threadId": "overlong-message-thread",
            "messageId": overlong_message_id,
            "authorKind": "human",
            "authorDisplayName": "Alice",
            "body": "must fail",
            "nowMs": 22,
        }),
    )
    .await;
    assert_eq!(overlong_first_message.code, ErrorCode::InvalidParams);
    let byte_heavy_first_message = call_error(
        &transport,
        &first_handle,
        "chats.threads.start",
        json!({
            "channelId": "channel-project",
            "threadId": "byte-heavy-message-thread",
            "messageId": byte_heavy_message_id.clone(),
            "authorKind": "human",
            "authorDisplayName": "Alice",
            "body": "must fail",
            "nowMs": 22,
        }),
    )
    .await;
    assert_eq!(byte_heavy_first_message.code, ErrorCode::InvalidParams);

    let started = call(
        &transport,
        &first_handle,
        "chats.threads.start",
        json!({
            "channelId": "channel-project",
            "threadId": "thread-1",
            "messageId": "message-0",
            "title": "Launch",
            "authorKind": "human",
            "authorDisplayName": "Alice",
            "authorUserId": "alice",
            "origin": "cli",
            "body": "first message",
            "nowMs": 1000,
        }),
    )
    .await;
    assert_eq!(started["thread"]["id"], json!("thread-1"));
    assert_eq!(started["message"]["id"], json!("message-0"));

    let overlong_send = call_error(
        &transport,
        &first_handle,
        "chats.messages.send",
        json!({
            "threadId": "thread-1",
            "messageId": "x".repeat(257),
            "authorKind": "agent",
            "authorDisplayName": "My agent",
            "body": "must fail",
            "nowMs": 1001,
        }),
    )
    .await;
    assert_eq!(overlong_send.code, ErrorCode::InvalidParams);
    let byte_heavy_send = call_error(
        &transport,
        &first_handle,
        "chats.messages.send",
        json!({
            "threadId": "thread-1",
            "messageId": byte_heavy_message_id,
            "authorKind": "agent",
            "authorDisplayName": "My agent",
            "body": "must fail",
            "nowMs": 1001,
        }),
    )
    .await;
    assert_eq!(byte_heavy_send.code, ErrorCode::InvalidParams);

    let max_cursor_message_id = format!("{}abc", "😀".repeat(89));
    assert_eq!(max_cursor_message_id.len(), 359);
    call(
        &transport,
        &first_handle,
        "chats.threads.start",
        json!({
            "channelId": "channel-general",
            "threadId": "cursor-cap-thread",
            "messageId": max_cursor_message_id.clone(),
            "authorKind": "human",
            "authorDisplayName": "Alice",
            "body": "cursor cap newest",
            "nowMs": 1000,
        }),
    )
    .await;
    call(
        &transport,
        &first_handle,
        "chats.messages.send",
        json!({
            "threadId": "cursor-cap-thread",
            "messageId": "cursor-cap-older",
            "authorKind": "human",
            "authorDisplayName": "Alice",
            "body": "cursor cap older",
            "nowMs": 999,
        }),
    )
    .await;
    call(
        &transport,
        &first_handle,
        "chats.follows.set",
        json!({
            "ownerUserId": "cursor-cap-owner",
            "targetKind": "thread",
            "targetId": "cursor-cap-thread",
            "state": "following",
            "nowMs": 1002,
        }),
    )
    .await;
    let cursor_cap_page = call(
        &transport,
        &first_handle,
        "chats.feed.listPersonal",
        json!({ "ownerUserId": "cursor-cap-owner", "limit": 1 }),
    )
    .await;
    assert_eq!(
        cursor_cap_page["items"][0]["message"]["id"],
        json!(max_cursor_message_id)
    );
    let cursor_cap_next = cursor_cap_page["nextCursor"]
        .as_str()
        .expect("exact-byte-budget message-id cursor")
        .to_owned();
    let cursor_cap_seen = call(
        &transport,
        &first_handle,
        "chats.feed.markSeen",
        json!({
            "ownerUserId": "cursor-cap-owner",
            "headCursor": cursor_cap_next.clone(),
            "nowMs": 1003,
        }),
    )
    .await;
    assert_eq!(
        cursor_cap_seen["lastSeenMessageId"],
        json!(max_cursor_message_id)
    );
    let cursor_cap_remainder = call(
        &transport,
        &first_handle,
        "chats.feed.listPersonal",
        json!({
            "ownerUserId": "cursor-cap-owner",
            "limit": 1,
            "cursor": cursor_cap_next,
        }),
    )
    .await;
    assert_eq!(
        cursor_cap_remainder["items"][0]["message"]["id"],
        json!("cursor-cap-older")
    );

    let search_started = call(
        &transport,
        &first_handle,
        "chats.threads.start",
        json!({
            "channelId": "channel-general",
            "threadId": "thread-search",
            "messageId": "message-search-seed",
            "authorKind": "human",
            "authorDisplayName": "Alice",
            "body": "search seed\nrest",
            "nowMs": 1001,
        }),
    )
    .await;
    assert_eq!(search_started["thread"]["title"], json!("search seed"));
    let reserved_message = call_error(
        &transport,
        &first_handle,
        "chats.messages.send",
        json!({
            "threadId": "thread-search",
            "messageId": "__thread__",
            "authorKind": "agent",
            "authorDisplayName": "My agent",
            "body": "must not replace the header",
            "nowMs": 1002,
        }),
    )
    .await;
    assert_eq!(reserved_message.code, ErrorCode::InvalidParams);
    // Prime the durable search state. The next stable-policy query will not run
    // the repair rebuild, so only write-time indexing can expose the new message.
    // `search.queryPage` reads the active version, so bootstrap main first.
    call(
        &transport,
        &first_handle,
        "versions.ensureMain",
        json!({ "workspaceId": "rpc-chat-first" }),
    )
    .await;
    call(
        &transport,
        &first_handle,
        "search.queryPage",
        json!({ "query": "search seed", "nowMs": 1002 }),
    )
    .await;
    call(
        &transport,
        &first_handle,
        "chats.messages.send",
        json!({
            "threadId": "thread-search",
            "messageId": "message-search-fresh",
            "authorKind": "agent",
            "authorDisplayName": "My agent",
            "body": "fresh r2indexsentinel payload",
            "nowMs": 1003,
        }),
    )
    .await;
    let write_time_search = call(
        &transport,
        &first_handle,
        "search.queryPage",
        json!({ "query": "r2indexsentinel", "nowMs": 1004 }),
    )
    .await;
    // Mutation guard: removing the send-message FTS upsert must make this fail;
    // no policy transition occurs between the priming and asserting queries.
    assert!(
        write_time_search["results"]
            .as_array()
            .expect("search results")
            .iter()
            .any(|result| result["surface"] == "chat" && result["threadId"] == "thread-search")
    );

    let project = project_channel(&transport, &first_handle).await;
    assert_eq!(project["threadCount"], json!(1));
    assert_eq!(project["unreadCount"], json!(0));

    let threads = call(&transport, &first_handle, "chats.threads.list", json!({})).await;
    assert_eq!(threads["threads"].as_array().expect("threads").len(), 3);
    assert_eq!(
        threads["threads"]
            .as_array()
            .expect("threads")
            .iter()
            .find(|thread| thread["threadId"] == "thread-search")
            .expect("untitled thread")["title"],
        json!("search seed")
    );

    // 501 more real sends make the message cap observable: a request for 999
    // returns exactly 500 plus a keyset cursor, then the remaining two.
    for sequence in 1..=501_i64 {
        let sent = call(
            &transport,
            &first_handle,
            "chats.messages.send",
            json!({
                "threadId": "thread-1",
                "messageId": format!("message-{sequence:03}"),
                "authorKind": "agent",
                "authorDisplayName": "My agent",
                "authorUserId": "agent-1",
                "body": format!("message {sequence}"),
                "nowMs": 1000 + sequence,
            }),
        )
        .await;
        assert_eq!(sent["id"], json!(format!("message-{sequence:03}")));
    }

    let project = project_channel(&transport, &first_handle).await;
    assert_eq!(project["threadCount"], json!(1));
    assert_eq!(project["unreadCount"], json!(501));

    let first_page = call(
        &transport,
        &first_handle,
        "chats.messages.list",
        json!({ "threadId": "thread-1", "limit": 999 }),
    )
    .await;
    assert_eq!(
        first_page["messages"].as_array().expect("messages").len(),
        500
    );

    // Byte budget, not just row count: a handful of wire-legal 63 KiB
    // bodies must cut the page long before 500 rows — otherwise a framed
    // response exceeds the 1 MiB DOP1 limit and the thread becomes
    // unreadable (the InProcessTransport harness never encodes frames, so
    // this asserts the cut itself).
    {
        call(
            &transport,
            &first_handle,
            "chats.threads.start",
            json!({
                "channelId": "channel-project",
                "threadId": "thread-big",
                "messageId": "big-0",
                "authorKind": "human",
                "authorDisplayName": "Big",
                "body": "seed",
                "nowMs": 5000,
            }),
        )
        .await;
        let big_body = "b".repeat(63 * 1024);
        for sequence in 1..=6_i64 {
            call(
                &transport,
                &first_handle,
                "chats.messages.send",
                json!({
                    "threadId": "thread-big",
                    "messageId": format!("big-{sequence}"),
                    "authorKind": "agent",
                    "authorDisplayName": "Big",
                    "body": big_body,
                    "nowMs": 5000 + sequence,
                }),
            )
            .await;
        }
        let cut = call(
            &transport,
            &first_handle,
            "chats.messages.list",
            json!({ "threadId": "thread-big", "limit": 500 }),
        )
        .await;
        let messages = cut["messages"].as_array().expect("messages");
        let first_rows = messages.len();
        assert!(
            (2..=5).contains(&first_rows),
            "63 KiB bodies must cut the page by BYTES — the tiny seed plus              ~4 big rows fit the 256 KiB budget (got {first_rows} rows)"
        );
        let cursor = cut["nextAfterMessageOrder"]
            .as_i64()
            .expect("byte-cut page carries a cursor");
        let rest = call(
            &transport,
            &first_handle,
            "chats.messages.list",
            json!({ "threadId": "thread-big", "limit": 500, "afterMessageOrder": cursor }),
        )
        .await;
        let ids = messages
            .iter()
            .chain(rest["messages"].as_array().expect("remaining messages"))
            .map(|message| message["id"].as_str().expect("message id"))
            .collect::<Vec<_>>();
        assert_eq!(
            ids,
            [
                "big-0", "big-1", "big-2", "big-3", "big-4", "big-5", "big-6"
            ]
        );
        assert!(rest["nextAfterMessageOrder"].is_null());
    }
    assert_eq!(first_page["nextAfterMessageOrder"], json!(499));
    let second_page = call(
        &transport,
        &first_handle,
        "chats.messages.list",
        json!({
            "threadId": "thread-1",
            "limit": 999,
            "afterMessageOrder": first_page["nextAfterMessageOrder"],
        }),
    )
    .await;
    assert_eq!(
        second_page["messages"].as_array().expect("messages").len(),
        2
    );
    assert!(second_page["nextAfterMessageOrder"].is_null());

    let unknown_thread = call_error(
        &transport,
        &first_handle,
        "chats.messages.list",
        json!({ "threadId": "missing-thread", "limit": 10 }),
    )
    .await;
    assert_eq!(unknown_thread.code, ErrorCode::InvalidParams);

    let read_before = call(
        &transport,
        &first_handle,
        "chats.readState.get",
        json!({ "threadId": "thread-1" }),
    )
    .await;
    assert_eq!(read_before["lastReadSequence"], json!(1));
    let read_after = call(
        &transport,
        &first_handle,
        "chats.readState.markThreadRead",
        json!({
            "threadId": "thread-1",
            "upToSequence": 9999,
            "expectedRevision": read_before["revision"],
            "nowMs": 2000,
        }),
    )
    .await;
    assert_eq!(read_after["lastReadSequence"], json!(502));

    let project = project_channel(&transport, &first_handle).await;
    assert_eq!(project["threadCount"], json!(2));
    assert_eq!(project["unreadCount"], json!(6));

    let big_read = call(
        &transport,
        &first_handle,
        "chats.readState.get",
        json!({ "threadId": "thread-big" }),
    )
    .await;
    call(
        &transport,
        &first_handle,
        "chats.readState.markThreadRead",
        json!({
            "threadId": "thread-big",
            "upToSequence": 9999,
            "expectedRevision": big_read["revision"],
            "nowMs": 2001,
        }),
    )
    .await;
    let project = project_channel(&transport, &first_handle).await;
    assert_eq!(project["unreadCount"], json!(0));

    call(
        &transport,
        &first_handle,
        "chats.channels.create",
        json!({
            "channelId": "channel-dm",
            "name": "Private chat",
            "kind": "dm",
            "nowMs": 2050,
        }),
    )
    .await;
    for (target_kind, target_id) in [
        ("channel", "channel-dm"),
        ("thread", "missing-thread"),
        ("person", "non-author"),
    ] {
        let error = call_error(
            &transport,
            &first_handle,
            "chats.follows.set",
            json!({
                "ownerUserId": "owner-1",
                "targetKind": target_kind,
                "targetId": target_id,
                "state": "following",
                "nowMs": 2090,
            }),
        )
        .await;
        assert_eq!(error.code, ErrorCode::InvalidParams);
    }

    let follow = call(
        &transport,
        &first_handle,
        "chats.follows.set",
        json!({
            "ownerUserId": "owner-1",
            "targetKind": "thread",
            "targetId": "thread-1",
            "state": "following",
            "nowMs": 2100,
        }),
    )
    .await;
    assert_eq!(follow["state"], json!("following"));
    assert_eq!(follow["workspaceId"], json!("rpc-chat-first"));
    assert!(follow.get("originId").is_none());
    assert!(follow.get("originSeq").is_none());
    let mismatched_replication_owner = call_error(
        &transport,
        &first_handle,
        "chats.follows.set",
        json!({
            "ownerUserId": "owner-1",
            "replicationOwnerUserId": "someone-else",
            "targetKind": "thread",
            "targetId": "thread-1",
            "state": "following",
        }),
    )
    .await;
    assert_eq!(mismatched_replication_owner.code, ErrorCode::InvalidParams);
    call(
        &transport,
        &first_handle,
        "chats.follows.set",
        json!({
            "ownerUserId": "owner-1",
            "replicationOwnerUserId": "owner-1",
            "targetKind": "thread",
            "targetId": "thread-1",
            "state": "following",
            "nowMs": 2101,
        }),
    )
    .await;
    let forged_origin = call_error(
        &transport,
        &first_handle,
        "chats.follows.set",
        json!({
            "ownerUserId": "owner-1",
            "targetKind": "thread",
            "targetId": "thread-1",
            "state": "following",
            "originId": "forged-origin",
        }),
    )
    .await;
    assert_eq!(forged_origin.code, ErrorCode::InvalidParams);
    let follows = call(
        &transport,
        &first_handle,
        "chats.follows.list",
        json!({ "ownerUserId": "owner-1" }),
    )
    .await;
    assert_eq!(follows["follows"].as_array().expect("follows").len(), 1);

    let feed = call(
        &transport,
        &first_handle,
        "chats.feed.listPersonal",
        json!({ "ownerUserId": "owner-1", "limit": 100 }),
    )
    .await;
    assert_eq!(feed["items"].as_array().expect("feed items").len(), 100);
    assert!(feed["nextCursor"].is_string());
    assert!(feed["headCursor"].is_string());
    assert!(feed["readState"].is_null());
    let newest = &feed["items"][0];
    assert!(newest["message"].is_object());
    assert!(newest["thread"].is_object());
    assert!(newest["channel"].is_object());
    assert_eq!(newest["reactions"], json!([]));
    assert_eq!(newest["matchedBy"], json!(["thread"]));
    let head_cursor = feed["headCursor"].clone();
    let mismatched_read_owner = call_error(
        &transport,
        &first_handle,
        "chats.feed.markSeen",
        json!({
            "ownerUserId": "owner-1",
            "replicationOwnerUserId": "someone-else",
            "headCursor": head_cursor.clone(),
        }),
    )
    .await;
    assert_eq!(mismatched_read_owner.code, ErrorCode::InvalidParams);
    let marked = call(
        &transport,
        &first_handle,
        "chats.feed.markSeen",
        json!({
            "ownerUserId": "owner-1",
            "replicationOwnerUserId": "owner-1",
            "headCursor": head_cursor,
            "nowMs": 2200,
        }),
    )
    .await;
    assert_eq!(marked["ownerUserId"], json!("owner-1"));
    assert_eq!(
        marked["lastSeenCreatedAtMs"],
        newest["message"]["createdAtMs"]
    );
    assert_eq!(marked["lastSeenMessageId"], newest["message"]["id"]);
    let garbage_cursor = call_error(
        &transport,
        &first_handle,
        "chats.feed.markSeen",
        json!({
            "ownerUserId": "owner-1",
            "headCursor": "!!!not-a-feed-cursor!!!",
        }),
    )
    .await;
    assert_eq!(garbage_cursor.code, ErrorCode::InvalidParams);
    let feed_after_seen = call(
        &transport,
        &first_handle,
        "chats.feed.listPersonal",
        json!({ "ownerUserId": "owner-1", "limit": 100 }),
    )
    .await;
    assert_eq!(feed_after_seen["headCursor"], feed["headCursor"]);
    assert_eq!(
        feed_after_seen["readState"]["workspaceId"],
        json!("rpc-chat-first")
    );
    assert_eq!(
        feed_after_seen["readState"]["ownerUserId"],
        json!("owner-1")
    );
    assert_eq!(
        feed_after_seen["readState"]["lastSeenCreatedAtMs"],
        newest["message"]["createdAtMs"]
    );
    assert_eq!(
        feed_after_seen["readState"]["lastSeenMessageId"],
        newest["message"]["id"]
    );

    call(
        &transport,
        &first_handle,
        "chats.follows.set",
        json!({
            "ownerUserId": "feed-budget-owner",
            "targetKind": "channel",
            "targetId": "channel-project",
            "state": "following",
            "nowMs": 2250,
        }),
    )
    .await;
    for sequence in 0..6_i64 {
        // Ids are bounded (256 UTF-16 units), so the byte pressure comes
        // from large message bodies. Hydrated feed items embed the opening
        // message body, so ~60 KiB bodies trip the 256 KiB page budget after
        // a handful of items.
        let huge_body = format!("feed budget {} {}", sequence, "b".repeat(60 * 1024));
        call(
            &transport,
            &first_handle,
            "chats.threads.start",
            json!({
                "channelId": "channel-project",
                "threadId": format!("feed-budget-thread-{sequence}"),
                "messageId": format!("feed-budget-message-{sequence}"),
                "authorKind": "human",
                "authorDisplayName": "Feed",
                "body": huge_body,
                "nowMs": 2260 + sequence,
            }),
        )
        .await;
    }
    let mut budget_page = call(
        &transport,
        &first_handle,
        "chats.feed.listPersonal",
        json!({ "ownerUserId": "feed-budget-owner", "limit": 100 }),
    )
    .await;
    // A channel follow includes each thread's opening message, newest first.
    let expected = [
        "big-0",
        "feed-budget-message-5",
        "feed-budget-message-4",
        "feed-budget-message-3",
        "feed-budget-message-2",
        "feed-budget-message-1",
        "feed-budget-message-0",
        "message-0",
    ];
    let budget_first_count = budget_page["items"].as_array().expect("budget feed").len();
    // The exact count depends on serialization. Check that the byte budget
    // cuts the page and that following the cursors still reaches every item.
    assert!(
        (1..expected.len()).contains(&budget_first_count),
        "large message bodies must cut the feed page by serialized bytes"
    );
    let mut remaining = expected.into_iter();
    loop {
        let items = budget_page["items"].as_array().expect("budget page");
        assert!(
            !items.is_empty(),
            "every byte-cut page carries at least one item"
        );
        for item in items {
            let id = item["message"]["id"].as_str().expect("feed message id");
            assert_eq!(Some(id), remaining.next(), "unexpected feed message");
        }
        let Some(cursor) = budget_page["nextCursor"].as_str() else {
            break;
        };
        budget_page = call(
            &transport,
            &first_handle,
            "chats.feed.listPersonal",
            json!({
                "ownerUserId": "feed-budget-owner",
                "limit": 100,
                "cursor": cursor,
            }),
        )
        .await;
    }
    assert_eq!(
        remaining.next(),
        None,
        "the feed stopped before this message"
    );

    let caller_supplied_bookmark_id = call_error(
        &transport,
        &first_handle,
        "chats.bookmarks.save",
        json!({
            "bookmarkId": "caller-controlled",
            "ownerUserId": "owner-1",
            "targetKind": "thread",
            "targetId": "thread-1",
            "mode": "live",
            "destinationPath": "bookmarks/launch.md",
            "nowMs": 2299,
        }),
    )
    .await;
    assert_eq!(caller_supplied_bookmark_id.code, ErrorCode::InvalidParams);
    let bookmark = call(
        &transport,
        &first_handle,
        "chats.bookmarks.save",
        json!({
            "ownerUserId": "owner-1",
            "targetKind": "thread",
            "targetId": "thread-1",
            "mode": "live",
            "destinationPath": "bookmarks/launch.md",
            "nowMs": 2300,
        }),
    )
    .await;
    let bookmark_id = bookmark["bookmarkId"]
        .as_str()
        .expect("derived bookmark id")
        .to_owned();
    assert!(bookmark_id.starts_with("bookmark_"));
    assert_eq!(bookmark["workspaceId"], json!("rpc-chat-first"));
    assert_eq!(bookmark["generation"], json!(1));
    assert_eq!(bookmark["projectionState"], json!("pending"));
    let bookmarks = call(
        &transport,
        &first_handle,
        "chats.bookmarks.list",
        json!({ "ownerUserId": "owner-1" }),
    )
    .await;
    assert_eq!(
        bookmarks["bookmarks"].as_array().expect("bookmarks").len(),
        1
    );
    assert_eq!(
        bookmarks["bookmarks"][0]["workspaceId"],
        json!("rpc-chat-first")
    );
    let wrong_projection_path = call_error(
        &transport,
        &first_handle,
        "chats.bookmarks.markReady",
        json!({
            "ownerUserId": "owner-1",
            "bookmarkId": &bookmark_id,
            "generation": 1,
            "projectedAtMs": 2301,
            "projectionObjectId": "bookmark-object-1",
            "projectionPath": "bookmarks/wrong.md",
        }),
    )
    .await;
    assert_eq!(wrong_projection_path.code, ErrorCode::InvalidParams);

    let ready = call(
        &transport,
        &first_handle,
        "chats.bookmarks.markReady",
        json!({
            "ownerUserId": "owner-1",
            "bookmarkId": &bookmark_id,
            "generation": 1,
            "projectedAtMs": 2302,
            "projectionObjectId": "bookmark-object-1",
            "projectionPath": "bookmarks/launch.md",
        }),
    )
    .await;
    assert_eq!(ready["applied"], json!(true));
    assert_eq!(ready["bookmark"]["workspaceId"], json!("rpc-chat-first"));
    assert_eq!(ready["bookmark"]["projectionState"], json!("ready"));
    assert_eq!(
        ready["bookmark"]["projectionObjectId"],
        json!("bookmark-object-1")
    );
    assert_eq!(ready["bookmark"]["projectedGeneration"], json!(1));
    assert_eq!(ready["bookmark"]["lastProjectedAtMs"], json!(2302));
    let bookmarks = call(
        &transport,
        &first_handle,
        "chats.bookmarks.list",
        json!({ "ownerUserId": "owner-1" }),
    )
    .await;
    assert_eq!(
        bookmarks["bookmarks"][0]["projectionObjectId"],
        json!("bookmark-object-1")
    );
    let moved_bookmark = call(
        &transport,
        &first_handle,
        "chats.bookmarks.save",
        json!({
            "ownerUserId": "owner-1",
            "targetKind": "thread",
            "targetId": "thread-1",
            "mode": "live",
            "destinationPath": "bookmarks/moved.md",
            "nowMs": 2303,
        }),
    )
    .await;
    assert_eq!(moved_bookmark["bookmarkId"], json!(&bookmark_id));
    assert_eq!(moved_bookmark["generation"], json!(2));
    assert_eq!(moved_bookmark["projectionObjectId"], Value::Null);
    let moved_ready = call(
        &transport,
        &first_handle,
        "chats.bookmarks.markReady",
        json!({
            "ownerUserId": "owner-1",
            "bookmarkId": &bookmark_id,
            "generation": 2,
            "projectedAtMs": 2304,
            "projectionObjectId": "bookmark-object-2",
            "projectionPath": "bookmarks/moved.md",
        }),
    )
    .await;
    assert_eq!(moved_ready["applied"], json!(true));
    assert_eq!(
        moved_ready["bookmark"]["projectionObjectId"],
        json!("bookmark-object-2")
    );

    let archived = call(
        &transport,
        &first_handle,
        "chats.bookmarks.archive",
        json!({ "ownerUserId": "owner-1", "bookmarkId": &bookmark_id }),
    )
    .await;
    assert_eq!(archived["state"], json!("archived"));
    assert_eq!(archived["generation"], json!(3));
    assert_eq!(archived["projectionState"], json!("pending"));
    let archived_again = call(
        &transport,
        &first_handle,
        "chats.bookmarks.archive",
        json!({ "ownerUserId": "owner-1", "bookmarkId": &bookmark_id }),
    )
    .await;
    assert_eq!(archived_again["generation"], json!(3));

    let stale_failure = call(
        &transport,
        &first_handle,
        "chats.bookmarks.markFailed",
        json!({
            "ownerUserId": "owner-1",
            "bookmarkId": &bookmark_id,
            "generation": 2,
            "failureReason": "old worker",
        }),
    )
    .await;
    assert_eq!(stale_failure["applied"], json!(false));
    assert_eq!(
        stale_failure["bookmark"]["projectionState"],
        json!("pending")
    );
    let failed = call(
        &transport,
        &first_handle,
        "chats.bookmarks.markFailed",
        json!({
            "ownerUserId": "owner-1",
            "bookmarkId": &bookmark_id,
            "generation": 3,
            "failureReason": "  disk unavailable  ",
        }),
    )
    .await;
    assert_eq!(failed["applied"], json!(true));
    assert_eq!(failed["bookmark"]["projectionState"], json!("failed"));
    assert_eq!(
        failed["bookmark"]["failureReason"],
        json!("disk unavailable")
    );
    let retried = call(
        &transport,
        &first_handle,
        "chats.bookmarks.retryFailed",
        json!({ "ownerUserId": "owner-1", "bookmarkId": &bookmark_id, "generation": 3 }),
    )
    .await;
    assert_eq!(retried["applied"], json!(true));
    assert_eq!(retried["bookmark"]["generation"], json!(3));
    assert_eq!(retried["bookmark"]["projectionState"], json!("pending"));
    assert_eq!(retried["bookmark"]["failureReason"], Value::Null);

    let reactivated = call(
        &transport,
        &first_handle,
        "chats.bookmarks.save",
        json!({
            "ownerUserId": "owner-1",
            "targetKind": "thread",
            "targetId": "thread-1",
            "mode": "live",
            "destinationPath": "bookmarks/moved.md",
            "nowMs": 2305,
        }),
    )
    .await;
    assert_eq!(reactivated["state"], json!("active"));
    assert_eq!(reactivated["generation"], json!(4));
    let stale_stale = call(
        &transport,
        &first_handle,
        "chats.bookmarks.markStale",
        json!({
            "ownerUserId": "owner-1",
            "bookmarkId": &bookmark_id,
            "generation": 3,
            "failureReason": "old access check",
        }),
    )
    .await;
    assert_eq!(stale_stale["applied"], json!(false));
    assert_eq!(stale_stale["bookmark"]["projectionState"], json!("pending"));
    let stale = call(
        &transport,
        &first_handle,
        "chats.bookmarks.markStale",
        json!({
            "ownerUserId": "owner-1",
            "bookmarkId": &bookmark_id,
            "generation": 4,
        }),
    )
    .await;
    assert_eq!(stale["applied"], json!(true));
    assert_eq!(stale["bookmark"]["projectionState"], json!("stale"));
    assert_eq!(stale["bookmark"]["failureReason"], Value::Null);
    let invalid_generation = call_error(
        &transport,
        &first_handle,
        "chats.bookmarks.markFailed",
        json!({
            "ownerUserId": "owner-1",
            "bookmarkId": &bookmark_id,
            "generation": 0,
            "failureReason": "invalid generation",
        }),
    )
    .await;
    assert_eq!(invalid_generation.code, ErrorCode::InvalidParams);

    let enqueued = call(
        &transport,
        &first_handle,
        "chats.dispatch.enqueue",
        json!({ "agentId": "default", "triggerMessageId": "message-001", "threadId": "thread-1", "nowMs": 2400 }),
    )
    .await;
    assert_eq!(enqueued["enqueued"], json!(true));
    let duplicate = call(
        &transport,
        &first_handle,
        "chats.dispatch.enqueue",
        json!({ "agentId": "default", "triggerMessageId": "message-001", "threadId": "thread-1", "nowMs": 2400 }),
    )
    .await;
    assert_eq!(duplicate["enqueued"], json!(false));
    let conflicting_thread = call_error(
        &transport,
        &first_handle,
        "chats.dispatch.enqueue",
        json!({ "agentId": "default", "triggerMessageId": "message-001", "threadId": "thread-big", "nowMs": 2400 }),
    )
    .await;
    assert_eq!(conflicting_thread.code, ErrorCode::Internal);
    for run_id in [String::new(), "bad\0run".to_owned(), "x".repeat(513)] {
        let error = call_error(
            &transport,
            &first_handle,
            "chats.dispatch.claimNextPending",
            json!({ "agentId": "default", "runId": run_id, "command": "agent", "nowMs": 2401 }),
        )
        .await;
        assert_eq!(error.code, ErrorCode::InvalidParams);
    }
    for invalid_command in [json!("bad\0command"), json!("x".repeat(16_385))] {
        let error = call_error(
            &transport,
            &first_handle,
            "chats.dispatch.claimNextPending",
            json!({ "agentId": "default", "runId": "run-1", "command": invalid_command, "nowMs": 2401 }),
        )
        .await;
        assert_eq!(error.code, ErrorCode::InvalidParams);
    }
    for invalid_path in [json!(""), json!("bad\0path"), json!("x".repeat(16_385))] {
        let error = call_error(
            &transport,
            &first_handle,
            "chats.dispatch.claimNextPending",
            json!({
                "agentId": "default",
                "runId": "run-1",
                "command": "agent",
                "logPath": invalid_path,
                "nowMs": 2401,
            }),
        )
        .await;
        assert_eq!(error.code, ErrorCode::InvalidParams);
    }
    let claimed = call(
        &transport,
        &first_handle,
        "chats.dispatch.claimNextPending",
        json!({
            "agentId": "default",
            "runId": " run-1 ",
            "command": "  runner --once  ",
            "logPath": "  logs/run-1.log  ",
            "nowMs": 2401,
        }),
    )
    .await;
    assert_eq!(claimed["dispatch"]["attemptCount"], json!(1));
    assert_eq!(claimed["dispatch"]["state"], json!("running"));
    assert_eq!(claimed["dispatch"]["workspaceId"], json!("rpc-chat-first"));
    assert_eq!(claimed["dispatch"]["runId"], json!("run-1"));
    assert_eq!(claimed["dispatch"]["failureReason"], Value::Null);
    assert_eq!(claimed["run"]["runId"], json!("run-1"));
    assert_eq!(claimed["run"]["command"], json!("  runner --once  "));
    assert_eq!(claimed["run"]["startedAtMs"], json!(2401));
    assert_eq!(claimed["run"]["endedAtMs"], Value::Null);
    assert_eq!(claimed["run"]["exitCode"], Value::Null);
    assert_eq!(claimed["run"]["failureReason"], Value::Null);
    assert_eq!(claimed["run"]["logPath"], json!("  logs/run-1.log  "));
    assert_eq!(claimed["run"]["failureHandled"], json!(false));
    let retried_claim = call(
        &transport,
        &first_handle,
        "chats.dispatch.claimNextPending",
        json!({
            "agentId": "default",
            "runId": "run-1",
            "command": "ignored retry command",
            "nowMs": 2402,
        }),
    )
    .await;
    assert_eq!(retried_claim, claimed);
    let blocked_claim = call(
        &transport,
        &first_handle,
        "chats.dispatch.claimNextPending",
        json!({ "agentId": "default", "runId": "run-other", "nowMs": 2402 }),
    )
    .await;
    assert!(blocked_claim.is_null());
    let cross_workspace = call_error(
        &transport,
        &second_handle,
        "chats.dispatch.complete",
        json!({ "runId": "run-1", "exitCode": 0, "nowMs": 2402 }),
    )
    .await;
    assert_eq!(cross_workspace.code, ErrorCode::InvalidParams);
    call(
        &transport,
        &first_handle,
        "chats.dispatch.complete",
        json!({ "runId": "run-1", "exitCode": 0, "nowMs": 2403 }),
    )
    .await;

    call(
        &transport,
        &first_handle,
        "chats.dispatch.enqueue",
        json!({ "agentId": "default", "triggerMessageId": "message-002", "threadId": "thread-1", "nowMs": 2410 }),
    )
    .await;
    call(
        &transport,
        &first_handle,
        "chats.dispatch.claimNextPending",
        json!({ "agentId": "default", "runId": "run-fail", "nowMs": 2411 }),
    )
    .await;
    for invalid_reason in [json!("   "), json!("x".repeat(16_385)), json!(7)] {
        let error = call_error(
            &transport,
            &first_handle,
            "chats.dispatch.fail",
            json!({
                "runId": "run-fail",
                "reason": invalid_reason,
                "exitCode": 7,
                "nowMs": 2412,
            }),
        )
        .await;
        assert_eq!(error.code, ErrorCode::InvalidParams);
    }
    call(
        &transport,
        &first_handle,
        "chats.dispatch.fail",
        json!({ "runId": "run-fail", "reason": "  test failure  ", "exitCode": 7, "nowMs": 2412 }),
    )
    .await;

    call(
        &transport,
        &first_handle,
        "chats.dispatch.enqueue",
        json!({ "agentId": "default", "triggerMessageId": "message-003", "threadId": "thread-1", "nowMs": 2420 }),
    )
    .await;
    call(
        &transport,
        &first_handle,
        "chats.dispatch.claimNextPending",
        json!({ "agentId": "default", "runId": "run-crashed", "nowMs": 2421 }),
    )
    .await;
    // No worker is killed here: closing the workspace simulates the process
    // boundary. The next actual open performs the one safe reclaim sweep.
    call(&transport, &first_handle, "workspace.close", json!({})).await;
    first_handle = open_chat_workspace(&transport, &first, "rpc-chat-first").await;
    let retry = call(
        &transport,
        &first_handle,
        "chats.dispatch.claimNextPending",
        json!({ "agentId": "default", "runId": "run-retry", "nowMs": 2423 }),
    )
    .await;
    assert_eq!(retry["dispatch"]["attemptCount"], json!(2));

    call(&transport, &first_handle, "workspace.close", json!({})).await;
    first_handle = open_chat_workspace(&transport, &first, "rpc-chat-first").await;
    let no_claim = call(
        &transport,
        &first_handle,
        "chats.dispatch.claimNextPending",
        json!({ "agentId": "default", "runId": "run-none", "nowMs": 2425 }),
    )
    .await;
    assert!(no_claim.is_null());

    // The second handle derives a different workspace id server-side and sees
    // none of the first workspace's state across every list family.
    for (method, params, field) in [
        ("chats.channels.list", json!({}), "channels"),
        ("chats.threads.list", json!({}), "threads"),
        (
            "chats.follows.list",
            json!({ "ownerUserId": "owner-1" }),
            "follows",
        ),
        (
            "chats.feed.listPersonal",
            json!({ "ownerUserId": "owner-1", "limit": 20 }),
            "items",
        ),
        (
            "chats.bookmarks.list",
            json!({ "ownerUserId": "owner-1" }),
            "bookmarks",
        ),
    ] {
        let result = call(&transport, &second_handle, method, params).await;
        assert_eq!(
            result[field],
            json!([]),
            "{method} returned unexpected {field}"
        );
    }

    call(&transport, &first_handle, "workspace.close", json!({})).await;
    call(&transport, &second_handle, "workspace.close", json!({})).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn thread_list_pages_reach_every_thread_of_a_large_workspace() {
    const THREADS: usize = 10_050;
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let mut handle = open_chat_workspace(&transport, &scratch, "rpc-chat-many").await;
    call(&transport, &handle, "workspace.close", json!({})).await;
    {
        let db = engine_db_path(&scratch).expect("db");
        let mut store = EngineStore::open(&db, 30).expect("reopen own store");
        store
            .write_with(&NoFaults, |tx| {
                // Seven threads share each time, so pages also end between equal times.
                tx.execute(
                    "WITH RECURSIVE thread(n) AS ( \
                       SELECT 0 UNION ALL SELECT n + 1 FROM thread WHERE n + 1 < ?1) \
                     INSERT INTO chat_threads \
                       (workspace_id, thread_id, title, created_at_ms, updated_at_ms, \
                        linked_object_id, linked_at_ms) \
                     SELECT 'rpc-chat-many', printf('thread-%05d', n), 'Thread', \
                       100 + n / 7, 100 + n / 7, 'commented-file', 100 + n / 7 FROM thread",
                    [THREADS as i64],
                )
                .map_err(dohc_engine_storage::StorageError::persist_public)
            })
            .expect("threads");
    }
    handle = open_chat_workspace(&transport, &scratch, "rpc-chat-many").await;

    let mut listed = Vec::new();
    let mut params = json!({ "pageLimit": 500 });
    loop {
        let page = call(&transport, &handle, "chats.threads.list", params.clone()).await;
        let threads = page["threads"].as_array().expect("threads");
        assert!(!threads.is_empty() && threads.len() <= 500);
        listed.extend(
            threads
                .iter()
                .map(|thread| thread["threadId"].as_str().expect("thread id").to_owned()),
        );
        if page["nextCursor"].is_null() {
            break;
        }
        params["cursor"] = page["nextCursor"].clone();
    }
    assert_eq!(listed.len(), THREADS);
    assert!(
        listed
            .iter()
            .enumerate()
            .all(|(n, thread_id)| *thread_id == format!("thread-{n:05}")),
        "every thread is listed once, oldest first"
    );
    call(&transport, &handle, "workspace.close", json!({})).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn workspace_handle_overrides_a_spoofed_workspace_identity() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_chat_workspace(&transport, &scratch, "rpc-b2-scope").await;
    let spoofed = call_error(
        &transport,
        &handle,
        "chats.dispatch.listPending",
        json!({ "workspaceId": "foreign" }),
    )
    .await;
    assert_eq!(
        spoofed.code,
        ErrorCode::InvalidParams,
        "trust a params workspace id -> caller can select foreign rows."
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_agent_you_run_pages_its_persons_requests_under_its_own_reader() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_chat_workspace(&transport, &scratch, "rpc-connected-reader").await;
    call(
        &transport,
        &handle,
        "chats.channels.ensureAgent",
        json!({
            "agentId": "terminal",
            "name": "Terminal",
            "nowMs": 2,
        }),
    )
    .await;
    call(
        &transport,
        &handle,
        "chats.threads.start",
        json!({
            "channelId": "channel-agent-terminal", "threadId": "dm", "messageId": "first",
            "authorKind": "human", "authorDisplayName": "Ada", "authorUserId": "ada",
            "body": "first", "nowMs": 10,
        }),
    )
    .await;
    for (message, user, at) in [
        ("second", "ada", 20),
        ("third", "ada", 30),
        ("bobs", "bob", 40),
    ] {
        call(
            &transport,
            &handle,
            "chats.messages.send",
            json!({
                "threadId": "dm", "messageId": message, "authorKind": "human",
                "authorDisplayName": "Ada", "authorUserId": user, "body": message,
                "nowMs": at,
            }),
        )
        .await;
    }
    let reader = json!({
        "kind": "connected",
        "agentId": "terminal",
        "handle": "terminal",
        "requesters": ["ada"],
        "unattributedCounts": false,
    });
    let page = call(
        &transport,
        &handle,
        "chats.agentReadState.listRequestsPage",
        json!({ "reader": reader, "pageLimit": 1 }),
    )
    .await;
    assert_eq!(
        page,
        json!({
            "requests": [{
                "threadId": "dm",
                "messageId": "first",
                "channel": {
                    "id": "channel-agent-terminal",
                    "kind": "agent",
                    "name": "Terminal",
                    "slug": "my-agent-terminal",
                    "purpose": "",
                },
                "author": { "kind": "human", "displayName": "Ada" },
                "body": "first",
                "createdAtMs": 10,
            }],
            "more": true,
        })
    );
    let rest = call(
        &transport,
        &handle,
        "chats.agentReadState.listRequestsPage",
        json!({
            "reader": reader,
            "threadId": "dm",
            "after": { "createdAtMs": 10, "messageId": "first" },
        }),
    )
    .await;
    assert_eq!(rest["more"], json!(false));
    assert_eq!(
        rest["requests"]
            .as_array()
            .expect("requests")
            .iter()
            .map(|request| request["messageId"].clone())
            .collect::<Vec<_>>(),
        [json!("second"), json!("third")],
        "another person's post does not ask the agent you run."
    );
    let unnamed = call(
        &transport,
        &handle,
        "chats.agentReadState.listUnreadRequests",
        json!({ "reader": { "kind": "unnamed", "requesters": ["me"], "unattributedCounts": true } }),
    )
    .await;
    assert_eq!(unnamed["requests"], json!([]));

    let first = call(
        &transport,
        &handle,
        "chats.agentReadState.listUnreadRequests",
        json!({ "reader": reader, "pageLimit": 1 }),
    )
    .await;
    let cursor = first["nextCursor"].clone();
    assert!(cursor.is_string());
    let mut someone_else = reader.clone();
    someone_else["requesters"] = json!(["bob"]);
    let refused = call_error(
        &transport,
        &handle,
        "chats.agentReadState.listUnreadRequests",
        json!({ "reader": someone_else, "pageLimit": 1, "cursor": cursor }),
    )
    .await;
    assert_eq!(
        (refused.code, refused.message.as_str()),
        (ErrorCode::InvalidParams, "invalid-cursor"),
        "a cursor from one reader is refused for another."
    );
    let unknown_field = call_error(
        &transport,
        &handle,
        "chats.agentReadState.listRequestsPage",
        json!({ "reader": {
            "kind": "unnamed", "requesters": ["me"], "unattributedCounts": true,
            "agentId": "terminal",
        } }),
    )
    .await;
    assert_eq!(unknown_field.code, ErrorCode::InvalidParams);
    let no_person = call_error(
        &transport,
        &handle,
        "chats.agentReadState.listRequestsPage",
        json!({ "reader": { "kind": "unnamed" } }),
    )
    .await;
    assert_eq!(
        no_person.code,
        ErrorCode::InvalidParams,
        "an unnamed reader names its person's accounts."
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_unnamed_agent_pages_only_its_persons_requests_under_its_own_reader() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_chat_workspace(&transport, &scratch, "rpc-unnamed-reader").await;
    call(
        &transport,
        &handle,
        "chats.channels.create",
        json!({ "channelId": "channel", "name": "Channel", "kind": "channel", "nowMs": 1 }),
    )
    .await;
    call(
        &transport,
        &handle,
        "chats.threads.start",
        json!({
            "channelId": "channel", "threadId": "asks", "messageId": "first",
            "authorKind": "human", "authorDisplayName": "Ada", "authorUserId": "ada",
            "body": "@agent first", "nowMs": 10,
        }),
    )
    .await;
    for (message, user, at) in [("bobs", "bob", 20), ("second", "ada", 30)] {
        call(
            &transport,
            &handle,
            "chats.messages.send",
            json!({
                "threadId": "asks", "messageId": message, "authorKind": "human",
                "authorDisplayName": "Ada", "authorUserId": user,
                "body": format!("@agent {message}"), "nowMs": at,
            }),
        )
        .await;
    }
    let reader = json!({ "kind": "unnamed", "requesters": ["ada"], "unattributedCounts": false });
    let first = call(
        &transport,
        &handle,
        "chats.agentReadState.listUnreadRequests",
        json!({ "reader": reader, "pageLimit": 1 }),
    )
    .await;
    assert_eq!(first["requests"][0]["messageId"], json!("first"));
    let rest = call(
        &transport,
        &handle,
        "chats.agentReadState.listUnreadRequests",
        json!({ "reader": reader, "pageLimit": 10, "cursor": first["nextCursor"] }),
    )
    .await;
    assert_eq!(
        rest["requests"]
            .as_array()
            .expect("requests")
            .iter()
            .map(|request| request["messageId"].clone())
            .collect::<Vec<_>>(),
        [json!("second")],
        "another account's @agent does not ask an unnamed agent."
    );
    let mut someone_else = reader.clone();
    someone_else["requesters"] = json!(["bob"]);
    let mut counts_no_account = reader.clone();
    counts_no_account["unattributedCounts"] = json!(true);
    for other in [someone_else, counts_no_account] {
        let refused = call_error(
            &transport,
            &handle,
            "chats.agentReadState.listUnreadRequests",
            json!({ "reader": other.clone(), "pageLimit": 1, "cursor": first["nextCursor"] }),
        )
        .await;
        assert_eq!(
            (refused.code, refused.message.as_str()),
            (ErrorCode::InvalidParams, "invalid-cursor"),
            "a cursor from one unnamed reader is refused for another: {other}."
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn local_chat_actor_key_survives_restart_and_never_enters_replication() {
    let scratch = ScratchDir::new().expect("scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_chat_workspace(&transport, &scratch, "actor-key").await;
    let installation_key = r#"{"kind":"installation","installationId":"device-a"}"#;
    let account_key = r#"{"kind":"account","issuer":"https://accounts.test","userId":"alice"}"#;
    call(
        &transport,
        &handle,
        "chats.channels.create",
        json!({
            "channelId": "channel", "name": "General", "kind": "channel", "nowMs": 10,
        }),
    )
    .await;
    let opening = call(
        &transport,
        &handle,
        "chats.threads.start",
        json!({
            "channelId": "channel", "threadId": "thread", "messageId": "opening",
            "authorKind": "human", "authorDisplayName": "Alice", "authorActorKey": installation_key,
            "body": "Offline", "nowMs": 20,
        }),
    )
    .await;
    assert_eq!(opening["message"]["authorActorKey"], installation_key);
    let signed_in = call(
        &transport,
        &handle,
        "chats.messages.send",
        json!({
            "threadId": "thread", "messageId": "signed-in", "authorKind": "human",
            "authorDisplayName": "Alice", "authorUserId": "alice", "authorActorKey": account_key,
            "body": "Online", "nowMs": 21,
        }),
    )
    .await;
    assert_eq!(signed_in["authorActorKey"], account_key);
    call(&transport, &handle, "workspace.close", json!({})).await;

    let db = engine_db_path(&scratch).expect("db");
    let mut store = EngineStore::open(&db, 30).expect("reopen own store");
    let payloads: Vec<String> = store
        .read_with(|conn| {
            let mut query = conn.prepare(
                "SELECT payload_json FROM replication_log WHERE workspace_id='actor-key'",
            )?;
            query.query_map([], |row| row.get(0))?.collect()
        })
        .expect("payloads");
    assert!(!payloads.is_empty());
    for payload in payloads {
        let value: Value = serde_json::from_str(&payload).expect("JSON payload");
        assert!(value.get("authorActorKey").is_none());
        assert!(value.get("author_actor_key").is_none());
        assert!(!payload.contains("device-a"));
        assert!(!payload.contains("https://accounts.test"));
    }
    for (seq, message_id, forged) in [(0, "received-keyless", false), (1, "received-forged", true)]
    {
        let mut payload = json!({
            "threadId": "thread", "messageId": message_id, "authorKind": "agent",
            "authorDisplayName": "Peer claim", "authorUserId": "peer", "body": "Received", "createdAtMs": 40 + seq,
        });
        if forged {
            payload["authorActorKey"] = json!(installation_key);
        }
        apply_chat_envelope(
            &mut store,
            &ReplicationEnvelope {
                workspace_id: "actor-key".to_owned(),
                origin_id: "peer-device".to_owned(),
                origin_seq: seq,
                relay_seq: Some(seq),
                admitted_author_snapshot: None,
                settlement_admission: None,
                op_kind: "chat.message.append".to_owned(),
                payload,
                recorded_at_ms: 40 + seq,
            },
            &NoFaults,
        )
        .expect("ingest");
    }
    assert!(
        store
            .read_with(|conn| {
                conn.execute(
                    "UPDATE chat_messages SET author_actor_key='broken' WHERE message_id='opening'",
                    [],
                )
            })
            .is_err(),
        "local chat actor keys must contain valid JSON"
    );
    let received_keys: Vec<Option<String>> = store
        .read_with(|conn| {
            let mut query = conn.prepare(
                "SELECT author_actor_key FROM chat_messages WHERE message_id LIKE 'received-%'",
            )?;
            query.query_map([], |row| row.get(0))?.collect()
        })
        .expect("received keys");
    assert_eq!(received_keys, vec![None, None]);
    drop(store);

    let reopened = open_chat_workspace(&transport, &scratch, "actor-key").await;
    let listed = call(
        &transport,
        &reopened,
        "chats.messages.list",
        json!({ "threadId": "thread" }),
    )
    .await;
    let rows = listed["messages"].as_array().expect("messages");
    assert_eq!(
        rows.iter().find(|row| row["id"] == "opening").unwrap()["authorActorKey"],
        installation_key
    );
    assert_eq!(
        rows.iter().find(|row| row["id"] == "signed-in").unwrap()["authorActorKey"],
        account_key
    );
    for row in rows
        .iter()
        .filter(|row| row["id"].as_str().unwrap().starts_with("received-"))
    {
        assert!(row.get("authorActorKey").is_none());
    }
    call(&transport, &reopened, "workspace.close", json!({})).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn passive_store_pulls_chat_rows_but_refuses_local_actor_key_admission() {
    use dohc_engine_domain::{
        ChatActorKind, ChatThreadLane, LinkedChatStore, SendMessage, StartChannelThread,
    };
    let source = ScratchDir::new().expect("source");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_chat_workspace(&transport, &source, "actor-key-passive").await;
    call(
        &transport,
        &handle,
        "chats.channels.create",
        json!({
            "channelId":"channel", "name":"General", "kind":"channel", "nowMs":10
        }),
    )
    .await;
    let key = r#"{"kind":"installation","installationId":"owner-device"}"#;
    call(
        &transport,
        &handle,
        "chats.threads.start",
        json!({
            "channelId":"channel", "threadId":"pulled-thread", "messageId":"pulled-message",
            "authorKind":"human", "authorDisplayName":"Alice", "authorUserId":"alice", "authorActorKey":key,
            "body":"Pulled", "nowMs":20
        }),
    )
    .await;
    call(&transport, &handle, "workspace.close", json!({})).await;
    let owner = EngineStore::open(&engine_db_path(&source).unwrap(), 30).unwrap();
    let envelopes: Vec<ReplicationEnvelope> = owner.read_with(|conn| {
        let mut query = conn.prepare("SELECT origin_id, origin_seq, op_kind, payload_json, recorded_at_ms FROM replication_log WHERE op_kind LIKE 'chat.%' ORDER BY origin_seq")?;
        query.query_map([], |row| {
            let payload: String = row.get(3)?;
            Ok(ReplicationEnvelope {
                workspace_id:"actor-key-passive".into(), origin_id:row.get(0)?, origin_seq:row.get(1)?,
                relay_seq:None, admitted_author_snapshot:None, settlement_admission:None, op_kind:row.get(2)?, payload:serde_json::from_str(&payload).unwrap(), recorded_at_ms:row.get(4)?
            })
        })?.collect()
    }).unwrap();
    assert!(!envelopes.is_empty());
    let replica = ScratchDir::new().expect("replica");
    let replica_db = engine_db_path(&replica).unwrap();
    let mut passive = EngineStore::open_passive(&replica_db, 1, None, None).unwrap();
    for mut envelope in envelopes {
        envelope.payload["authorActorKey"] = json!(key);
        apply_chat_envelope(&mut passive, &envelope, &NoFaults).expect("pulled row");
    }
    let mut start = StartChannelThread {
        workspace_id: "actor-key-passive".into(),
        channel_id: "channel".into(),
        thread_id: "local-thread".into(),
        message_id: "local-opening".into(),
        title: None,
        lane: ChatThreadLane::Posts,
        own_thread: false,
        author_kind: ChatActorKind::Human,
        author_display_name: "Alice".into(),
        author_owner_display_name: None,
        author_user_id: None,
        origin: None,
        body: "Local".into(),
        needs_decision: false,
        options: vec![],
        option_details: Vec::new(),
        attachments: vec![],
        automation: None,
        author_agent_id: None,
        author_reported: None,
        work: None,
        wake_agent_ids: Vec::new(),
        now_ms: 40,
        request_id: Some("passive-start".into()),
    };
    let mut reply = SendMessage {
        workspace_id: "actor-key-passive".into(),
        thread_id: "pulled-thread".into(),
        message_id: "local-reply".into(),
        author_kind: ChatActorKind::Human,
        author_display_name: "Alice".into(),
        author_owner_display_name: None,
        author_user_id: None,
        parent_message_id: None,
        origin: None,
        body: "Local reply".into(),
        needs_decision: false,
        options: vec![],
        option_details: Vec::new(),
        attachments: vec![],
        automation: None,
        author_agent_id: None,
        author_reported: None,
        work: None,
        wake_agent_ids: Vec::new(),
        now_ms: 41,
        request_id: Some("passive-send".into()),
    };
    let mut chats = LinkedChatStore::new(&mut passive);
    for author_user_id in [None, Some("alice".to_owned())] {
        start.author_user_id = author_user_id.clone();
        reply.author_user_id = author_user_id;
        for author_actor_key in [None, Some(key)] {
            let start_error = chats
                .start_admitted_channel_thread(&start, author_actor_key, &NoFaults)
                .unwrap_err();
            assert!(
                start_error
                    .to_string()
                    .contains("passive store cannot originate"),
                "{start_error:?}"
            );
            let send_error = chats
                .send_admitted_message(&reply, author_actor_key, &NoFaults)
                .unwrap_err();
            assert!(
                send_error
                    .to_string()
                    .contains("passive store cannot originate"),
                "{send_error:?}"
            );
        }
    }
    drop(passive);
    let passive = EngineStore::open_passive(&replica_db, 50, None, None).unwrap();
    passive.read_with(|conn| {
        let counts: (i64,i64,i64,i64,i64) = conn.query_row("SELECT (SELECT count(*) FROM chat_messages), (SELECT count(*) FROM chat_threads), (SELECT count(*) FROM chat_messages WHERE author_actor_key IS NOT NULL), (SELECT count(*) FROM replication_log WHERE imported=0), (SELECT count(*) FROM engine_requests WHERE request_id IN ('passive-start','passive-send'))", [], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?)))?;
        assert_eq!(counts, (1,1,0,0,0));
        Ok::<_,rusqlite::Error>(())
    }).unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn open_questions_come_from_the_named_owner_and_this_workspace_alone() {
    let first = ScratchDir::new().expect("first scratch");
    let second = ScratchDir::new().expect("second scratch");
    let transport = InProcessTransport::new(Arc::new(EngineService::new()));
    let handle = open_chat_workspace(&transport, &first, "rpc-questions").await;
    let other = open_chat_workspace(&transport, &second, "rpc-questions-other").await;
    call(
        &transport,
        &handle,
        "chats.channels.create",
        json!({ "channelId": "channel", "name": "General", "kind": "channel", "nowMs": 10 }),
    )
    .await;
    for (message, account, now) in [
        ("local", None, 20),
        ("owner", Some("owner"), 30),
        ("recipient", Some("recipient"), 40),
    ] {
        let mut params = json!({
            "channelId": "channel",
            "threadId": format!("thread-{message}"),
            "messageId": message,
            "authorKind": "agent",
            "authorDisplayName": "Nova",
            "body": "Ship it?",
            "needsDecision": true,
            "nowMs": now,
        });
        if let Some(account) = account {
            params["authorUserId"] = json!(account);
        }
        call(&transport, &handle, "chats.threads.start", params).await;
    }
    let listed = |message: &str, now: i64| {
        json!({
            "threadId": format!("thread-{message}"),
            "messageId": message,
            "askedAtMs": now,
            "channelId": "channel",
            "lane": "posts",
        })
    };
    let method = "chats.decisions.listOpen";
    for (owner, questions) in [
        (
            json!("owner"),
            json!([listed("owner", 30), listed("local", 20)]),
        ),
        (Value::Null, json!([listed("local", 20)])),
    ] {
        let found = call(&transport, &handle, method, json!({ "ownerUserId": owner })).await;
        assert_eq!(found, json!({ "questions": questions, "truncated": false }));
    }
    let elsewhere = call(
        &transport,
        &other,
        method,
        json!({ "ownerUserId": "owner" }),
    )
    .await;
    assert_eq!(elsewhere, json!({ "questions": [], "truncated": false }));
    let spoofed = call_error(
        &transport,
        &other,
        method,
        json!({ "ownerUserId": "owner", "workspaceId": "rpc-questions" }),
    )
    .await;
    assert_eq!(spoofed.code, ErrorCode::InvalidParams);
}
