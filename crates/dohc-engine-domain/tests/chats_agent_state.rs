use dohc_engine_domain::{
    AgentReader, BookmarkMode, BookmarkTargetKind, ChatActorKind, ChatChannelKind, ChatThreadLane,
    LinkedChatStore, NoFaults, SaveBookmark, SendMessage, StartChannelThread,
};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use rusqlite::params;

const WS: &str = "b2-ws";
const OTHER_WS: &str = "b2-other";
const NO_FAULTS: NoFaults = NoFaults;
fn open_store() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let db = engine_db_path(&scratch).expect("db");
    let store = dohc_engine_testkit::open_empty_store(&db, 1);
    (scratch, store)
}

fn start_input(thread: &str, message: &str, kind: ChatActorKind, at: i64) -> StartChannelThread {
    StartChannelThread {
        automation: None,
        workspace_id: WS.to_owned(),
        channel_id: "channel".to_owned(),
        thread_id: thread.to_owned(),
        message_id: message.to_owned(),
        title: None,
        lane: ChatThreadLane::Posts,
        own_thread: false,
        author_kind: kind,
        author_display_name: "Ada".to_owned(),
        author_owner_display_name: None,
        author_user_id: Some("ada".to_owned()),
        origin: None,
        body: message.to_owned(),
        needs_decision: false,
        options: Vec::new(),
        option_details: Vec::new(),
        attachments: Vec::new(),
        author_agent_id: None,
        author_reported: None,
        work: None,
        wake_agent_ids: Vec::new(),
        now_ms: at,
        request_id: None,
    }
}

fn start(
    chats: &mut LinkedChatStore<'_>,
    thread: &str,
    message: &str,
    kind: ChatActorKind,
    at: i64,
) {
    chats
        .start_channel_thread(&start_input(thread, message, kind, at), &NO_FAULTS)
        .expect("start");
}

fn base_chat(store: &mut EngineStore) {
    let mut chats = LinkedChatStore::new(store);
    chats
        .create_channel(
            WS,
            "channel",
            "Channel",
            ChatChannelKind::Channel,
            2,
            &NO_FAULTS,
        )
        .expect("channel");
}

fn terminal(requesters: &[&str], unattributed_counts: bool) -> AgentReader {
    AgentReader::Connected {
        agent_id: "terminal".to_owned(),
        handle: "terminal".to_owned(),
        requesters: requesters.iter().map(|id| (*id).to_owned()).collect(),
        unattributed_counts,
    }
}

fn message_ids(rows: Vec<dohc_engine_domain::ChatAgentRequest>) -> Vec<String> {
    rows.into_iter().map(|row| row.message_id).collect()
}

fn requests_for(chats: &LinkedChatStore<'_>, reader: &AgentReader) -> Vec<String> {
    message_ids(
        chats
            .list_agent_unread_requests(WS, reader, None, 100)
            .expect("requests"),
    )
}

#[allow(clippy::too_many_arguments)]
fn post(
    chats: &mut LinkedChatStore<'_>,
    channel: &str,
    thread: &str,
    message: &str,
    kind: ChatActorKind,
    user: Option<&str>,
    agent: Option<&str>,
    at: i64,
) {
    let exists = chats
        .list_messages(WS, thread, 1, None)
        .is_ok_and(|page| !page.messages.is_empty());
    if exists {
        let mut input = send_input(thread, message, kind, at);
        input.author_user_id = user.map(str::to_owned);
        input.author_agent_id = agent.map(str::to_owned);
        chats.send_message(&input, &NO_FAULTS).expect("send");
    } else {
        let mut input = start_input(thread, message, kind, at);
        input.channel_id = channel.to_owned();
        input.author_user_id = user.map(str::to_owned);
        input.author_agent_id = agent.map(str::to_owned);
        chats
            .start_channel_thread(&input, &NO_FAULTS)
            .expect("start");
    }
}

fn ask_by(
    chats: &mut LinkedChatStore<'_>,
    user: Option<&str>,
    channel: &str,
    thread: &str,
    message: &str,
    at: i64,
) {
    post(
        chats,
        channel,
        thread,
        message,
        ChatActorKind::Human,
        user,
        None,
        at,
    );
}

fn send_input(thread: &str, message: &str, kind: ChatActorKind, at: i64) -> SendMessage {
    SendMessage {
        automation: None,
        workspace_id: WS.to_owned(),
        thread_id: thread.to_owned(),
        message_id: message.to_owned(),
        author_kind: kind,
        author_display_name: "Ada".to_owned(),
        author_owner_display_name: None,
        author_user_id: Some("ada".to_owned()),
        parent_message_id: None,
        origin: None,
        body: message.to_owned(),
        needs_decision: false,
        options: Vec::new(),
        option_details: Vec::new(),
        attachments: Vec::new(),
        author_agent_id: None,
        author_reported: None,
        work: None,
        wake_agent_ids: Vec::new(),
        now_ms: at,
        request_id: None,
    }
}

fn agent_chats(chats: &mut LinkedChatStore<'_>) {
    chats
        .create_channel(
            WS,
            "channel",
            "Channel",
            ChatChannelKind::Channel,
            2,
            &NO_FAULTS,
        )
        .expect("channel");
    chats
        .ensure_agent_channel(WS, "terminal", "Terminal", 3, &NO_FAULTS)
        .expect("terminal's chat");
    chats
        .ensure_agent_channel(WS, "research", "Research", 4, &NO_FAULTS)
        .expect("research's chat");
}

#[test]
fn only_its_persons_posts_ask_an_agent_you_run() {
    let (_scratch, mut store) = open_store();
    let mut chats = LinkedChatStore::new(&mut store);
    agent_chats(&mut chats);
    ask_by(
        &mut chats,
        Some("me"),
        "channel-agent-terminal",
        "dm",
        "mine",
        10,
    );
    ask_by(
        &mut chats,
        Some("owner"),
        "channel-agent-terminal",
        "dm",
        "owners",
        20,
    );
    ask_by(
        &mut chats,
        None,
        "channel-agent-terminal",
        "dm",
        "no-account",
        30,
    );

    assert_eq!(
        requests_for(&chats, &terminal(&["me"], false)),
        ["mine"],
        "in a received workspace the owner's posts, and posts with no account, are not yours."
    );
    assert_eq!(
        requests_for(&chats, &terminal(&["me"], true)),
        ["mine", "no-account"],
        "in your own workspace a post with no account is yours."
    );
    assert!(
        requests_for(&chats, &terminal(&[], false)).is_empty(),
        "with no account recorded for you, no post asks it."
    );
    assert_eq!(
        requests_for(&chats, &terminal(&["me", "owner", "me"], false)),
        ["mine", "owners"]
    );
}

fn unnamed(requesters: &[&str], unattributed_counts: bool) -> AgentReader {
    AgentReader::Unnamed {
        requesters: requesters.iter().map(|id| (*id).to_owned()).collect(),
        unattributed_counts,
    }
}

// A post in Channel with its own words, as an account, from the app unless
// an origin is named.
#[allow(clippy::too_many_arguments)]
fn say(
    chats: &mut LinkedChatStore<'_>,
    thread: &str,
    message: &str,
    body: &str,
    kind: ChatActorKind,
    user: Option<&str>,
    origin: Option<&str>,
    at: i64,
) {
    let exists = chats
        .list_messages(WS, thread, 1, None)
        .is_ok_and(|page| !page.messages.is_empty());
    if exists {
        let mut input = send_input(thread, message, kind, at);
        input.body = body.to_owned();
        input.author_user_id = user.map(str::to_owned);
        input.origin = origin.map(str::to_owned);
        chats.send_message(&input, &NO_FAULTS).expect("send");
    } else {
        let mut input = start_input(thread, message, kind, at);
        input.body = body.to_owned();
        input.author_user_id = user.map(str::to_owned);
        input.origin = origin.map(str::to_owned);
        chats
            .start_channel_thread(&input, &NO_FAULTS)
            .expect("start");
    }
}

fn unread_threads_for(chats: &LinkedChatStore<'_>, reader: &AgentReader) -> Vec<String> {
    chats
        .list_agent_unread_threads(WS, reader, None, 100)
        .expect("threads")
        .into_iter()
        .map(|row| row.thread.thread_id)
        .collect()
}

#[test]
fn only_its_persons_posts_ask_an_unnamed_agent() {
    let (_scratch, mut store) = open_store();
    base_chat(&mut store);
    let mut chats = LinkedChatStore::new(&mut store);
    let human = ChatActorKind::Human;
    say(
        &mut chats,
        "asks",
        "mine",
        "@agent mine",
        human,
        Some("me"),
        None,
        10,
    );
    say(
        &mut chats,
        "asks",
        "theirs",
        "@agent theirs",
        human,
        Some("other"),
        None,
        20,
    );
    say(
        &mut chats,
        "asks",
        "no-account",
        "@agent hi",
        human,
        None,
        None,
        30,
    );
    say(
        &mut chats,
        "asks",
        "from-cli",
        "@agent cli",
        human,
        Some("me"),
        Some("cli"),
        40,
    );
    // A thread an unnamed agent posted in.
    say(
        &mut chats,
        "posted",
        "hello",
        "Hello",
        ChatActorKind::Agent,
        None,
        None,
        50,
    );
    say(
        &mut chats,
        "posted",
        "their-reply",
        "Sure",
        human,
        Some("other"),
        None,
        60,
    );
    say(
        &mut chats,
        "posted",
        "my-reply",
        "Go on",
        human,
        Some("me"),
        None,
        70,
    );
    say(
        &mut chats,
        "posted",
        "unattributed-reply",
        "Ok",
        human,
        None,
        None,
        80,
    );
    // An agent's @agent asks no unnamed agent, as it asks no agent you run.
    let agent = ChatActorKind::Agent;
    say(
        &mut chats,
        "asks",
        "agents",
        "@agent too",
        agent,
        None,
        None,
        90,
    );

    assert_eq!(
        requests_for(&chats, &unnamed(&["me"], false)),
        ["mine", "my-reply"],
        "another account's @agent and reply, and a post from the CLI, ask no unnamed agent."
    );
    assert_eq!(
        requests_for(&chats, &unnamed(&["me"], true)),
        ["mine", "no-account", "my-reply", "unattributed-reply"],
        "in your own workspace a post with no account is yours."
    );
    assert!(
        requests_for(&chats, &unnamed(&[], false)).is_empty(),
        "with no account recorded for you, no post asks it."
    );
    let many: Vec<String> = (0..65).map(|n| format!("account-{n}")).collect();
    let many: Vec<&str> = many.iter().map(String::as_str).collect();
    assert!(
        chats
            .list_agent_unread_requests(WS, &unnamed(&many, false), None, 100)
            .is_err(),
        "an unnamed agent has at most 64 requesters."
    );
}

#[test]
fn an_unnamed_agents_unread_threads_end_with_its_persons_post() {
    let (_scratch, mut store) = open_store();
    base_chat(&mut store);
    let mut chats = LinkedChatStore::new(&mut store);
    let human = ChatActorKind::Human;
    say(
        &mut chats,
        "mine",
        "m1",
        "@agent go",
        human,
        Some("me"),
        None,
        10,
    );
    say(
        &mut chats,
        "theirs",
        "t1",
        "@agent go",
        human,
        Some("other"),
        None,
        20,
    );
    say(
        &mut chats,
        "cli",
        "c1",
        "@agent go",
        human,
        Some("me"),
        Some("cli"),
        30,
    );
    say(
        &mut chats,
        "no-account",
        "n1",
        "@agent go",
        human,
        None,
        None,
        40,
    );

    assert_eq!(
        unread_threads_for(&chats, &unnamed(&["me"], false)),
        ["mine"],
        "a post with no account is not yours where such posts don't count."
    );
    assert_eq!(
        unread_threads_for(&chats, &unnamed(&["me"], true)),
        ["no-account", "mine"],
        "in your own workspace a post with no account is yours."
    );
    assert_eq!(
        unread_threads_for(&chats, &terminal(&["me"], false)),
        ["no-account", "cli", "theirs", "mine"],
        "an agent you run reads unread threads as before."
    );
}

fn bookmark_fixture(store: &mut EngineStore) -> String {
    let mut chats = LinkedChatStore::new(store);
    start(&mut chats, "thread", "message", ChatActorKind::Human, 10);
    chats
        .save_bookmark(
            &SaveBookmark {
                workspace_id: WS.to_owned(),
                owner_user_id: "owner".to_owned(),
                target_kind: BookmarkTargetKind::Thread,
                target_id: "thread".to_owned(),
                mode: BookmarkMode::Live,
                destination_path: "bookmarks/thread.md".to_owned(),
                now_ms: 20,
            },
            &NO_FAULTS,
        )
        .expect("bookmark")
        .bookmark_id
}

fn claimed_run(store: &mut EngineStore, trigger: &str, thread: &str, run: &str, at: i64) {
    let mut chats = LinkedChatStore::new(store);
    chats
        .enqueue_dispatch(WS, trigger, "default", thread, at - 1, &NO_FAULTS)
        .expect("enqueue");
    chats
        .claim_next_pending(WS, "default", run, "agent", None, at, &NO_FAULTS)
        .expect("claim")
        .expect("some claim");
}

#[test]
fn bookmark_find_is_owner_and_workspace_scoped() {
    let (_scratch, mut store) = open_store();
    base_chat(&mut store);
    let id = bookmark_fixture(&mut store);
    let chats = LinkedChatStore::new(&mut store);
    assert!(
        chats
            .find_bookmark(WS, "other", &id)
            .expect("find")
            .is_none(),
        "remove owner/workspace predicates -> a foreign lookup reveals the bookmark.",
    );
    assert!(
        chats
            .find_bookmark(OTHER_WS, "owner", &id)
            .expect("find")
            .is_none()
    );
}

#[test]
fn file_thread_account_position_skips_a_deleted_first_unread_message() {
    let (_scratch, mut store) = open_store();
    base_chat(&mut store);
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .create_thread(
            &dohc_engine_domain::CreateFileThread {
                workspace_id: WS.to_owned(),
                thread_id: "file".to_owned(),
                linked_object_id: "object".to_owned(),
                linked_path_hint: None,
                title: String::new(),
                now_ms: 10,
                request_id: "create-file-thread".to_owned(),
            },
            &NO_FAULTS,
        )
        .expect("file thread");
    for (id, at) in [("deleted", 20), ("visible", 30)] {
        chats
            .send_message(
                &send_input("file", id, ChatActorKind::Human, at),
                &NO_FAULTS,
            )
            .expect("send");
    }
    chats
        .seed_account_reads(WS, "reader", false, 40, &NO_FAULTS)
        .expect("account");
    store
        .write_with(&NO_FAULTS, |tx| {
            dohc_engine_domain::chats::erase_deleted_message(tx, WS, "file", "deleted", 50)
        })
        .expect("delete first");
    let chats = LinkedChatStore::new(&mut store);
    let unread = chats
        .list_unread_file_threads(WS, None, 10)
        .expect("unread");
    assert_eq!(unread.len(), 1);
    assert_eq!(unread[0].last_read_sequence, 1);
    assert_eq!(
        unread[0].last_read_sequence,
        chats
            .read_state(WS, "file")
            .expect("position")
            .last_read_sequence
    );
}

#[test]
fn find_thread_channel_id_hides_foreign_and_file_threads() {
    let (_scratch, mut store) = open_store();
    base_chat(&mut store);
    {
        let mut chats = LinkedChatStore::new(&mut store);
        start(
            &mut chats,
            "channel-thread",
            "message",
            ChatActorKind::Human,
            10,
        );
    }
    store.write_with(&NO_FAULTS, |tx| {
        tx.execute("INSERT INTO chat_threads (workspace_id,thread_id,title,created_at_ms,updated_at_ms,linked_object_id,linked_at_ms) VALUES (?1,'file','',1,1,'object',1)", params![WS]).map_err(StorageError::persist_public)?;
        Ok::<_, StorageError>(())
    }).expect("file");
    let chats = LinkedChatStore::new(&mut store);
    assert_eq!(
        chats
            .find_thread_channel_id(WS, "channel-thread")
            .expect("channel"),
        Some("channel".to_owned()),
        "drop workspace/owner semantics -> foreign or file threads return a channel.",
    );
    assert_eq!(
        chats.find_thread_channel_id(WS, "file").expect("file"),
        None
    );
    assert_eq!(
        chats
            .find_thread_channel_id(OTHER_WS, "channel-thread")
            .expect("foreign"),
        None
    );
}

#[test]
fn fail_pending_is_workspace_thread_scoped() {
    let (_scratch, mut store) = open_store();
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .enqueue_dispatch(WS, "a", "default", "target", 1, &NO_FAULTS)
        .expect("a");
    chats
        .enqueue_dispatch(WS, "a", "codex", "target", 1, &NO_FAULTS)
        .expect("a for codex");
    chats
        .enqueue_dispatch(WS, "b", "default", "other", 2, &NO_FAULTS)
        .expect("b");
    chats
        .enqueue_dispatch(OTHER_WS, "c", "default", "target", 3, &NO_FAULTS)
        .expect("c");
    let changed = chats
        .fail_pending_for_thread(WS, "target", "default", "no runner", 4, &NO_FAULTS)
        .expect("fail");
    let pending = chats
        .list_pending_dispatches(WS, None, 10)
        .expect("pending");
    assert_eq!(
        (
            changed,
            pending
                .iter()
                .map(|dispatch| (
                    dispatch.trigger_message_id.as_str(),
                    dispatch.agent_id.as_str()
                ))
                .collect::<Vec<_>>()
        ),
        (1, vec![("a", "codex"), ("b", "default")]),
        "drop workspace/thread/agent/state predicate -> more than one row changes."
    );
}

#[test]
fn record_run_message_rejects_foreign_workspace_run() {
    let (_scratch, mut store) = open_store();
    claimed_run(&mut store, "trigger", "thread", "run", 20);
    let error = LinkedChatStore::new(&mut store)
        .record_run_message(OTHER_WS, "message", "run", &NO_FAULTS)
        .unwrap_err();
    assert_eq!(
        error.code(),
        "run-not-found",
        "trust globally unique run id without workspace check -> foreign link inserts."
    );
}

#[test]
fn try_again_keeps_the_attempt_budget_of_each_covered_request() {
    let (_scratch, mut store) = open_store();
    claimed_run(&mut store, "first", "thread", "run-1", 20);
    let mut chats = LinkedChatStore::new(&mut store);
    chats
        .fail_dispatch(WS, "run-1", "timeout", None, 30, &NO_FAULTS)
        .unwrap();
    assert!(
        chats
            .requeue_failed_trigger(WS, "first", "run-1", 31, &NO_FAULTS)
            .unwrap()
    );
    chats
        .enqueue_dispatch(WS, "later", "default", "thread", 32, &NO_FAULTS)
        .unwrap();
    let retry = chats
        .claim_next_pending(WS, "default", "run-2", "agent", None, 40, &NO_FAULTS)
        .unwrap()
        .unwrap();
    assert_eq!(retry.dispatch.trigger_message_id, "first");
    assert_eq!(retry.dispatch.attempt_count, 2);
    chats
        .fail_dispatch(WS, "run-2", "timeout", None, 50, &NO_FAULTS)
        .unwrap();

    let recoveries = chats
        .list_failed_run_recoveries(WS, Some("thread"), None, 10)
        .unwrap();
    assert_eq!(recoveries[0].attempt_count, 2);
    assert_eq!(
        recoveries[0].retry_covered_message_id.as_deref(),
        Some("later")
    );
    // Only the failed run's original trigger can authorize the retry.
    assert!(
        !chats
            .requeue_failed_trigger(WS, "later", "run-2", 51, &NO_FAULTS)
            .unwrap()
    );
    assert!(
        chats
            .requeue_failed_trigger(WS, "first", "run-2", 52, &NO_FAULTS)
            .unwrap()
    );
    assert!(
        !chats
            .requeue_failed_trigger(WS, "first", "run-2", 53, &NO_FAULTS)
            .unwrap()
    );
    let pending = chats.list_pending_dispatches(WS, None, 10).unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].trigger_message_id, "later");
    assert_eq!(pending[0].attempt_count, 1);
}

#[test]
fn every_failed_ending_can_requeue_once() {
    for (reason, exit_code) in [
        (None, Some(7)),
        (None, Some(0)),
        (Some("timed out after 15m"), Some(124)),
        (Some("runner failed to start: command missing"), None),
        (Some("app-quit"), Some(143)),
        (Some("app restart during run"), None),
    ] {
        let (_scratch, mut store) = open_store();
        claimed_run(&mut store, "trigger", "thread", "run-1", 20);
        let mut chats = LinkedChatStore::new(&mut store);
        for (run, attempt, at) in [("run-1", 1, 30), ("run-2", 2, 50)] {
            if let Some(reason) = reason {
                chats
                    .fail_dispatch(WS, run, reason, exit_code, at, &NO_FAULTS)
                    .expect("fail");
            } else {
                chats
                    .complete_dispatch(WS, run, exit_code.unwrap(), at, &NO_FAULTS)
                    .expect("complete");
                if exit_code == Some(0) {
                    chats
                        .mark_failure_handled(WS, run, &NO_FAULTS)
                        .expect("no reply");
                }
            }
            let rows = chats
                .list_failed_run_recoveries(WS, Some("thread"), None, 10)
                .expect("recoveries");
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].run.run_id, run);
            assert_eq!(rows[0].attempt_count, attempt);
            assert!(
                !chats
                    .requeue_failed_trigger(OTHER_WS, "trigger", run, at + 1, &NO_FAULTS)
                    .expect("other workspace")
            );
            assert!(
                !chats
                    .requeue_failed_trigger(WS, "other", run, at + 1, &NO_FAULTS)
                    .expect("other trigger")
            );
            let requeued = chats
                .requeue_failed_trigger(WS, "trigger", run, at + 1, &NO_FAULTS)
                .expect("try again");
            assert_eq!(requeued, attempt == 1);
            if attempt == 1 {
                assert!(
                    chats
                        .list_failed_run_recoveries(WS, None, None, 10)
                        .expect("back in line")
                        .is_empty()
                );
                let claim = chats
                    .claim_next_pending(WS, "default", "run-2", "agent", None, 40, &NO_FAULTS)
                    .expect("claim")
                    .expect("second attempt");
                assert_eq!(claim.dispatch.attempt_count, 2);
                assert!(
                    !chats
                        .requeue_failed_trigger(WS, "trigger", "run-1", 41, &NO_FAULTS)
                        .expect("stale run")
                );
            } else {
                assert!(
                    chats
                        .list_pending_dispatches(WS, None, 10)
                        .expect("capped")
                        .is_empty()
                );
            }
        }
    }
}
