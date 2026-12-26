use dohc_engine_domain::{
    ChatActorKind, ChatChannelKind, ChatThreadLane, ChatWorkReport, ChatWorkStatus, DomainError,
    LinkedChatStore, NoFaults, SendMessage, StartChannelThread, StreamPage, StreamPosition,
};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const NO_FAULTS: NoFaults = NoFaults;
const WS: &str = "ws-stream";

fn store() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let path = engine_db_path(&scratch).expect("db path");
    let store = EngineStore::open(&path, 1).expect("store");
    (scratch, store)
}

fn group(store: &mut EngineStore) {
    LinkedChatStore::new(store)
        .create_channel(WS, "group", "Team", ChatChannelKind::Channel, 1, &NO_FAULTS)
        .expect("group");
}

fn start_input(
    channel_id: &str,
    thread_id: &str,
    message_id: &str,
    lane: ChatThreadLane,
    at_ms: i64,
) -> StartChannelThread {
    StartChannelThread {
        automation: None,
        workspace_id: WS.to_owned(),
        channel_id: channel_id.to_owned(),
        thread_id: thread_id.to_owned(),
        message_id: message_id.to_owned(),
        title: None,
        lane,
        own_thread: false,
        author_kind: ChatActorKind::Agent,
        author_display_name: "Scout".to_owned(),
        author_owner_display_name: Some("Ada".to_owned()),
        author_user_id: Some("ada".to_owned()),
        origin: None,
        body: format!("opening {message_id}"),
        needs_decision: false,
        options: Vec::new(),
        option_details: Vec::new(),
        attachments: Vec::new(),
        author_agent_id: None,
        author_reported: None,
        work: None,
        wake_agent_ids: Vec::new(),
        now_ms: at_ms,
        request_id: None,
    }
}

fn start(
    store: &mut EngineStore,
    channel_id: &str,
    thread_id: &str,
    message_id: &str,
    lane: ChatThreadLane,
    at_ms: i64,
) -> String {
    LinkedChatStore::new(store)
        .start_channel_thread(
            &start_input(channel_id, thread_id, message_id, lane, at_ms),
            &NO_FAULTS,
        )
        .expect("start")
        .0
        .thread_id
}

fn reply_input(thread_id: &str, message_id: &str, at_ms: i64) -> SendMessage {
    SendMessage {
        automation: None,
        workspace_id: WS.to_owned(),
        thread_id: thread_id.to_owned(),
        message_id: message_id.to_owned(),
        author_kind: ChatActorKind::Agent,
        author_display_name: "Scout".to_owned(),
        author_owner_display_name: Some("Ada".to_owned()),
        author_user_id: Some("ada".to_owned()),
        parent_message_id: None,
        origin: None,
        body: format!("reply {message_id}"),
        needs_decision: false,
        options: Vec::new(),
        option_details: Vec::new(),
        attachments: Vec::new(),
        author_agent_id: None,
        author_reported: None,
        work: None,
        wake_agent_ids: Vec::new(),
        now_ms: at_ms,
        request_id: None,
    }
}

fn send(store: &mut EngineStore, input: SendMessage) {
    LinkedChatStore::new(store)
        .send_message(&input, &NO_FAULTS)
        .expect("send");
}

fn page(store: &mut EngineStore, before: Option<&StreamPosition>, limit: i64) -> StreamPage {
    LinkedChatStore::new(store)
        .list_group_stream(WS, "group", before, limit)
        .expect("stream")
}

fn ids(page: &StreamPage) -> Vec<String> {
    page.items
        .iter()
        .map(|item| item.message.message_id.clone())
        .collect()
}

#[test]
fn deleted_agent_replies_do_not_hide_the_last_visible_reply() {
    let (_scratch, mut store) = store();
    group(&mut store);
    let thread = start(
        &mut store,
        "group",
        "post",
        "opening",
        ChatThreadLane::Posts,
        10,
    );
    send(&mut store, reply_input(&thread, "first", 20));
    send(&mut store, reply_input(&thread, "second", 30));
    for (deleted, expected) in [("second", Some("first")), ("first", None)] {
        store
            .write_with(&NO_FAULTS, |tx| {
                dohc_engine_domain::chats::erase_deleted_message(tx, WS, &thread, deleted, 40)
            })
            .expect("delete reply");
        let stream = page(&mut store, None, 10);
        let post = stream.items[0].post.as_ref().expect("post");
        assert_eq!(
            post.latest_agent_reply
                .as_ref()
                .map(|reply| reply.message_id.as_str()),
            expected
        );
    }
}

#[test]
fn the_stream_merges_both_lanes_in_one_order_and_pages_from_the_newest_end() {
    let (_scratch, mut store) = store();
    group(&mut store);
    start(
        &mut store,
        "group",
        "post-10",
        "p-10",
        ChatThreadLane::Posts,
        10,
    );
    let chat = start(
        &mut store,
        "group",
        "chat",
        "c-20",
        ChatThreadLane::Chat,
        20,
    );
    start(
        &mut store,
        "group",
        "post-30",
        "p-30",
        ChatThreadLane::Posts,
        30,
    );
    send(&mut store, reply_input(&chat, "c-30", 30));
    send(&mut store, reply_input(&chat, "c-40", 40));
    start(
        &mut store,
        "group",
        "post-50",
        "p-50",
        ChatThreadLane::Posts,
        50,
    );

    let all = page(&mut store, None, 10);
    assert_eq!(ids(&all), ["p-10", "c-20", "p-30", "c-30", "c-40", "p-50"]);
    assert!(!all.has_older);

    let newest = page(&mut store, None, 4);
    assert_eq!(ids(&newest), ["p-30", "c-30", "c-40", "p-50"]);
    assert!(newest.has_older);
    let older = page(&mut store, Some(&newest.items[0].position), 4);
    assert_eq!(ids(&older), ["p-10", "c-20"]);
    assert!(!older.has_older);

    let from_chat = page(&mut store, Some(&newest.items[1].position), 10);
    assert_eq!(ids(&from_chat), ["p-10", "c-20", "p-30"]);

    for item in &all.items {
        assert_eq!(
            item.post.is_some(),
            item.position.lane == ChatThreadLane::Posts,
            "only posts carry a summary"
        );
    }
}

/// Only an agent's message reports work, and a report's link is a web
/// address within the length JavaScript counts.
#[test]
fn a_work_report_from_a_person_or_with_a_bad_link_is_refused() {
    let (_scratch, mut store) = store();
    group(&mut store);
    start(
        &mut store,
        "group",
        "post",
        "open",
        ChatThreadLane::Posts,
        10,
    );
    let report = |url: Option<String>| {
        Some(ChatWorkReport {
            status: ChatWorkStatus::Working,
            url,
        })
    };
    let longest = format!("https://example.com/{}", "a".repeat(2048 - 20));
    assert_eq!(longest.len(), 2048);

    let mut person = reply_input("post", "person", 20);
    person.author_kind = ChatActorKind::Human;
    person.author_owner_display_name = None;
    person.work = report(None);
    let mut refused = vec![person];
    for (index, url) in [
        "ftp://example.com/file",
        "javascript:alert(1)",
        "https://",
        "HTTPS://example.com",
        " https://example.com",
        "https://example.com/a b",
        "https://example.com/\u{7}",
        // A right-to-left override would draw the address as another one.
        "https://\u{202E}x/moc.buhtig",
        "https://example.com/caf\u{e9}",
        &format!("{longest}a"),
    ]
    .into_iter()
    .enumerate()
    {
        let mut bad = reply_input("post", &format!("bad-{index}"), 30);
        bad.work = report(Some(url.to_owned()));
        refused.push(bad);
    }
    for message in refused {
        assert!(
            matches!(
                LinkedChatStore::new(&mut store).send_message(&message, &NO_FAULTS),
                Err(DomainError::InvalidInput { .. })
            ),
            "{} is refused",
            message.message_id
        );
    }
    let mut opening = start_input("group", "bad-post", "bad-open", ChatThreadLane::Posts, 40);
    opening.work = report(Some("mailto:ada@example.com".to_owned()));
    assert!(matches!(
        LinkedChatStore::new(&mut store).start_channel_thread(&opening, &NO_FAULTS),
        Err(DomainError::InvalidInput { .. })
    ));

    let mut fits = reply_input("post", "fits", 50);
    fits.work = report(Some(longest));
    send(&mut store, fits);
}
/// Times a group's stream over 10,000 items, with and without the stream
/// indexes. Run it in release:
/// `cargo test --release -p dohc-engine-domain --test chats_stream -- --ignored --nocapture stream_timings`
#[test]
#[ignore = "timing, run by hand"]
fn stream_timings() {
    use std::time::{Duration, Instant};

    const ITEMS: i64 = 10_000;
    const RUNS: usize = 25;

    fn median(store: &mut EngineStore, before: Option<&StreamPosition>) -> Duration {
        let mut times: Vec<Duration> = (0..RUNS)
            .map(|_| {
                let started = Instant::now();
                let page = page(store, before, 50);
                let elapsed = started.elapsed();
                assert_eq!(page.items.len(), 50);
                elapsed
            })
            .collect();
        times.sort();
        times[RUNS / 2]
    }

    fn time(name: &str, store: &mut EngineStore, items: i64) {
        let mut before: Option<StreamPosition> = None;
        for _ in 0..items / 2 / 100 {
            before = Some(page(store, before.as_ref(), 100).items[0].position.clone());
        }
        let older = before.expect("an older page");
        let indexed = (median(store, None), median(store, Some(&older)));
        let dropped = store
            .write_with(&NO_FAULTS, |tx| {
                tx.execute_batch(
                    "DROP INDEX idx_chat_threads_channel_lane_created; \
                     DROP INDEX idx_chat_messages_thread_top_created;",
                )
                .map_err(StorageError::persist_public)?;
                Ok::<_, StorageError>(())
            })
            .expect("drop indexes");
        assert!(matches!(
            dropped,
            dohc_engine_storage::TxnOutcome::Committed(())
        ));
        let unindexed = (median(store, None), median(store, Some(&older)));
        println!(
            "{name}: first page {:?} without the indexes, {:?} with; older page {:?} without, {:?} with",
            unindexed.0, indexed.0, unindexed.1, indexed.1
        );
    }

    {
        let (_scratch, mut store) = store();
        group(&mut store);
        for index in 0..ITEMS {
            let thread = start(
                &mut store,
                "group",
                &format!("post-{index:05}"),
                &format!("p-{index:05}"),
                ChatThreadLane::Posts,
                index * 10,
            );
            for reply in 0..2 {
                send(
                    &mut store,
                    reply_input(
                        &thread,
                        &format!("r-{index:05}-{reply}"),
                        index * 10 + reply + 1,
                    ),
                );
            }
        }
        time("posts", &mut store, ITEMS);
    }

    {
        let (_scratch, mut store) = store();
        group(&mut store);
        let chat = start(
            &mut store,
            "group",
            "chat",
            "c-00000",
            ChatThreadLane::Chat,
            0,
        );
        for index in 1..ITEMS {
            send(
                &mut store,
                reply_input(&chat, &format!("c-{index:05}"), index * 10),
            );
        }
        time("conversation messages", &mut store, ITEMS);
    }

    {
        let (_scratch, mut store) = store();
        group(&mut store);
        let chat = start(
            &mut store,
            "group",
            "chat",
            "c-00000",
            ChatThreadLane::Chat,
            0,
        );
        for index in 1..1_000 {
            send(
                &mut store,
                reply_input(&chat, &format!("c-{index:05}"), index * 100),
            );
        }
        for index in 0..ITEMS {
            let parent = index % 1_000;
            send(
                &mut store,
                SendMessage {
                    parent_message_id: Some(format!("c-{parent:05}")),
                    ..reply_input(
                        &chat,
                        &format!("r-{index:05}"),
                        parent * 100 + 1 + index / 1_000,
                    )
                },
            );
        }
        time("a conversation with many replies", &mut store, 1_000);
    }
}
