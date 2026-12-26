use super::chats::{send_msg, start_thread};
use dohc_engine_domain::{
    AgentReader, ChatActorKind, ChatChannelKind, LinkedChatStore, NoFaults, SendMessage,
    StartChannelThread,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::open_store;

const WS: &str = "b2-round2";
const NO_FAULTS: NoFaults = NoFaults;

fn seed_channel(store: &mut EngineStore) {
    LinkedChatStore::new(store)
        .create_channel(
            WS,
            "channel",
            "General",
            ChatChannelKind::Channel,
            10,
            &NO_FAULTS,
        )
        .expect("channel");
}

#[allow(clippy::too_many_arguments)]
fn start_waking(
    store: &mut EngineStore,
    channel_id: &str,
    thread_id: &str,
    message_id: &str,
    origin: Option<&str>,
    wake_agent_ids: &[&str],
    body: &str,
    now_ms: i64,
) {
    LinkedChatStore::new(store)
        .start_channel_thread(
            &StartChannelThread {
                workspace_id: WS.to_owned(),
                author_user_id: None,
                origin: origin.map(str::to_owned),
                wake_agent_ids: wake_agent_ids.iter().map(|id| (*id).to_owned()).collect(),
                ..start_thread(
                    channel_id,
                    thread_id,
                    message_id,
                    body,
                    ChatActorKind::Human,
                    now_ms,
                )
            },
            &NO_FAULTS,
        )
        .expect("start message");
}

#[allow(clippy::too_many_arguments)]
fn send_waking(
    store: &mut EngineStore,
    thread_id: &str,
    message_id: &str,
    kind: ChatActorKind,
    origin: Option<&str>,
    wake_agent_ids: &[&str],
    body: &str,
    now_ms: i64,
) -> Result<(), dohc_engine_domain::DomainError> {
    LinkedChatStore::new(store)
        .send_message(
            &SendMessage {
                workspace_id: WS.to_owned(),
                author_kind: kind,
                author_user_id: None,
                origin: origin.map(str::to_owned),
                wake_agent_ids: wake_agent_ids.iter().map(|id| (*id).to_owned()).collect(),
                ..send_msg(thread_id, message_id, None, body, now_ms)
            },
            &NO_FAULTS,
        )
        .map(|_| ())
}

fn run(run_id: &str) -> AgentReader {
    AgentReader::Run {
        run_id: run_id.to_owned(),
    }
}

#[test]
fn each_agent_sees_a_message_that_named_it_until_that_agent_reads_it() {
    let (_scratch, _, mut store) = open_store();
    seed_channel(&mut store);
    LinkedChatStore::new(&mut store)
        .ensure_agent_channel(WS, "research", "Research", 11, &NO_FAULTS)
        .expect("agent chat");
    start_waking(
        &mut store,
        "channel-agent-research",
        "agent-thread",
        "direct",
        None,
        &["research"],
        "hello",
        20,
    );
    start_waking(
        &mut store,
        "channel",
        "group-thread",
        "opening",
        None,
        &[],
        "Opening",
        21,
    );
    send_waking(
        &mut store,
        "group-thread",
        "asks-both",
        ChatActorKind::Human,
        None,
        &["research", "default"],
        "Can you both look?",
        30,
    )
    .expect("send");
    let unread = |store: &mut EngineStore, run_id: &str, after: Option<(i64, String)>| {
        LinkedChatStore::new(store)
            .list_agent_unread_requests(WS, &run(run_id), after, 10)
            .map(|requests| {
                requests
                    .into_iter()
                    .map(|request| request.message_id)
                    .collect::<Vec<_>>()
            })
    };
    let read = |store: &mut EngineStore, reader: AgentReader| {
        LinkedChatStore::new(store)
            .mark_thread_read_by_agent(
                WS,
                &reader,
                "group-thread",
                30,
                "asks-both",
                None,
                None,
                40,
                &NO_FAULTS,
            )
            .expect("read");
    };

    let research = LinkedChatStore::new(&mut store)
        .claim_next_pending(WS, "research", "run-1", "", None, 35, &NO_FAULTS)
        .expect("claim")
        .expect("research's run");
    assert_eq!(research.run.agent_id, "research");
    assert_eq!(
        unread(&mut store, "run-1", None).expect("requests"),
        vec!["direct", "asks-both"]
    );
    assert_eq!(
        unread(&mut store, "run-1", Some((20, "direct".to_owned()))).expect("requests"),
        vec!["asks-both"]
    );
    read(
        &mut store,
        AgentReader::Unnamed {
            requesters: Vec::new(),
            unattributed_counts: true,
        },
    );
    assert_eq!(
        unread(&mut store, "run-1", None).expect("requests"),
        vec!["direct", "asks-both"],
        "an agent outside a run keeps its own place."
    );
    read(&mut store, run("run-1"));
    assert_eq!(
        unread(&mut store, "run-1", None).expect("requests"),
        vec!["direct"]
    );
    LinkedChatStore::new(&mut store)
        .complete_dispatch(WS, "run-1", 0, 50, &NO_FAULTS)
        .expect("complete");
    assert_eq!(
        unread(&mut store, "run-1", None).unwrap_err().code(),
        "run-not-found",
        "a run that ended no longer reads as its agent."
    );

    let default = LinkedChatStore::new(&mut store)
        .claim_next_pending(WS, "default", "run-2", "", None, 60, &NO_FAULTS)
        .expect("claim")
        .expect("the default agent's run");
    assert_eq!(default.run.agent_id, "default");
    assert_eq!(
        unread(&mut store, "run-2", None).expect("requests"),
        vec!["asks-both"],
        "research reading the message leaves it unread for the default agent."
    );
    read(&mut store, run("run-2"));
    assert!(
        unread(&mut store, "run-2", None)
            .expect("requests")
            .is_empty()
    );
    assert_eq!(
        unread(&mut store, "no-such-run", None).unwrap_err().code(),
        "run-not-found"
    );
}

/// A message from a computer whose clock is behind wakes the agent after it
/// read newer ones. Its run is given the message, and the run's reply reads
/// what it was given, and no other late message.
#[test]
fn a_run_is_given_a_message_that_arrived_behind_its_agents_place() {
    let (_scratch, _, mut store) = open_store();
    seed_channel(&mut store);
    LinkedChatStore::new(&mut store)
        .ensure_agent_channel(WS, "research", "Research", 11, &NO_FAULTS)
        .expect("agent chat");
    start_waking(
        &mut store,
        "channel",
        "group-thread",
        "opening",
        None,
        &[],
        "Opening",
        21,
    );
    let send = |store: &mut EngineStore, id: &str, at_ms: i64| {
        send_waking(
            store,
            "group-thread",
            id,
            ChatActorKind::Human,
            None,
            &["research"],
            "Can you look?",
            at_ms,
        )
        .expect("send");
    };
    let claim = |store: &mut EngineStore, run_id: &str| {
        LinkedChatStore::new(store)
            .claim_next_pending(WS, "research", run_id, "", None, 50, &NO_FAULTS)
            .expect("claim")
            .expect("a run");
    };
    let reads = |store: &mut EngineStore, run_id: &str, at_ms: i64, id: &str| {
        LinkedChatStore::new(store)
            .mark_thread_read_by_agent(
                WS,
                &run(run_id),
                "group-thread",
                at_ms,
                id,
                None,
                None,
                60,
                &NO_FAULTS,
            )
            .expect("read");
    };
    let unread = |store: &mut EngineStore, run_id: &str| {
        LinkedChatStore::new(store)
            .list_agent_unread_requests(WS, &run(run_id), None, 10)
            .expect("requests")
            .into_iter()
            .map(|request| request.message_id)
            .collect::<Vec<_>>()
    };

    send(&mut store, "newer", 40);
    claim(&mut store, "run-1");
    reads(&mut store, "run-1", 40, "newer");
    LinkedChatStore::new(&mut store)
        .complete_dispatch(WS, "run-1", 0, 60, &NO_FAULTS)
        .expect("complete");

    send(&mut store, "late", 30);
    claim(&mut store, "run-2");
    assert_eq!(unread(&mut store, "run-2"), ["late"]);
    send(&mut store, "later-still", 35);
    reads(&mut store, "run-2", 40, "newer");
    assert_eq!(unread(&mut store, "run-2"), ["later-still"]);
}

#[test]
fn cli_messages_wake_no_agent_and_only_people_name_agents() {
    let (_scratch, _, mut store) = open_store();
    seed_channel(&mut store);
    LinkedChatStore::new(&mut store)
        .ensure_agent_channel(WS, "default", "My agent", 11, &NO_FAULTS)
        .expect("agent chat");
    start_waking(
        &mut store,
        "channel-agent-default",
        "thread",
        "cli",
        Some("cli"),
        &[],
        "from the terminal",
        20,
    );
    send_waking(
        &mut store,
        "thread",
        "cli-named",
        ChatActorKind::Human,
        Some("cli"),
        &["research"],
        "@Research",
        21,
    )
    .expect("cli send");
    assert_eq!(store.table_row_count("chat_dispatch_ledger").unwrap(), 0);
    let agent_naming = send_waking(
        &mut store,
        "thread",
        "agent-named",
        ChatActorKind::Agent,
        None,
        &["research"],
        "@Research",
        22,
    );
    assert!(matches!(
        agent_naming,
        Err(dohc_engine_domain::DomainError::InvalidInput { .. })
    ));
    let bad_id = send_waking(
        &mut store,
        "thread",
        "bad-id",
        ChatActorKind::Human,
        None,
        &["Research"],
        "@Research",
        23,
    );
    assert!(matches!(
        bad_id,
        Err(dohc_engine_domain::DomainError::InvalidInput { .. })
    ));
    assert_eq!(store.table_row_count("chat_dispatch_ledger").unwrap(), 0);
}
