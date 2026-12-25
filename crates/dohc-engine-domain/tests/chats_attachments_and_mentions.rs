use dohc_engine_domain::{
    AgentReader, ChatActorKind, ChatChannelKind, ChatThreadLane, LinkedChatStore, NoFaults,
    SendMessage, StartChannelThread,
};
use dohc_engine_storage::{EngineStore, StorageError};
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "b2-round2";
const NO_FAULTS: NoFaults = NoFaults;

fn store() -> (ScratchDir, EngineStore) {
    let scratch = ScratchDir::new().expect("scratch");
    let path = engine_db_path(&scratch).expect("db path");
    let store = EngineStore::open(&path, 1).expect("store");
    (scratch, store)
}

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
fn start_message(
    store: &mut EngineStore,
    channel_id: &str,
    thread_id: &str,
    message_id: &str,
    kind: ChatActorKind,
    author_user_id: Option<&str>,
    origin: Option<&str>,
    body: &str,
    now_ms: i64,
) {
    start_waking(
        store,
        channel_id,
        thread_id,
        message_id,
        kind,
        author_user_id,
        origin,
        &[],
        body,
        now_ms,
    );
}

#[allow(clippy::too_many_arguments)]
fn start_waking(
    store: &mut EngineStore,
    channel_id: &str,
    thread_id: &str,
    message_id: &str,
    kind: ChatActorKind,
    author_user_id: Option<&str>,
    origin: Option<&str>,
    wake_agent_ids: &[&str],
    body: &str,
    now_ms: i64,
) {
    LinkedChatStore::new(store)
        .start_channel_thread(
            &StartChannelThread {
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
                author_user_id: author_user_id.map(str::to_owned),
                origin: origin.map(str::to_owned),
                body: body.to_owned(),
                needs_decision: false,
                options: Vec::new(),
                option_details: Vec::new(),
                attachments: Vec::new(),
                author_agent_id: None,
                author_reported: None,
                work: None,
                wake_agent_ids: wake_agent_ids.iter().map(|id| (*id).to_owned()).collect(),
                now_ms,
                request_id: None,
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
    faults: &dyn dohc_engine_storage::FaultInjector,
) -> Result<(), dohc_engine_domain::DomainError> {
    LinkedChatStore::new(store)
        .send_message(
            &SendMessage {
                automation: None,
                workspace_id: WS.to_owned(),
                thread_id: thread_id.to_owned(),
                message_id: message_id.to_owned(),
                author_kind: kind,
                author_display_name: "Ada".to_owned(),
                author_owner_display_name: None,
                author_user_id: None,
                parent_message_id: None,
                origin: origin.map(str::to_owned),
                body: body.to_owned(),
                needs_decision: false,
                options: Vec::new(),
                option_details: Vec::new(),
                attachments: Vec::new(),
                author_agent_id: None,
                author_reported: None,
                work: None,
                wake_agent_ids: wake_agent_ids.iter().map(|id| (*id).to_owned()).collect(),
                now_ms,
                request_id: None,
            },
            faults,
        )
        .map(|_| ())
}

fn run(run_id: &str) -> AgentReader {
    AgentReader::Run {
        run_id: run_id.to_owned(),
    }
}

fn requests(store: &EngineStore) -> Vec<(String, String, String, i64, i64)> {
    store
        .read_with(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT trigger_message_id, agent_id, state, created_at_ms, updated_at_ms \
                     FROM chat_dispatch_ledger WHERE workspace_id=?1 \
                     ORDER BY trigger_message_id, agent_id",
                )
                .map_err(StorageError::corrupt_public)?;
            stmt.query_map([WS], |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            })
            .map_err(StorageError::corrupt_public)?
            .collect::<Result<_, _>>()
            .map_err(StorageError::corrupt_public)
        })
        .expect("requests")
}

#[test]
fn each_agent_sees_a_message_that_named_it_until_that_agent_reads_it() {
    let (_scratch, mut store) = store();
    seed_channel(&mut store);
    LinkedChatStore::new(&mut store)
        .ensure_agent_channel(WS, "research", "Research", 11, &NO_FAULTS)
        .expect("agent chat");
    start_waking(
        &mut store,
        "channel-agent-research",
        "agent-thread",
        "direct",
        ChatActorKind::Human,
        None,
        None,
        &["research"],
        "hello",
        20,
    );
    start_message(
        &mut store,
        "channel",
        "group-thread",
        "opening",
        ChatActorKind::Human,
        None,
        None,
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
        &NO_FAULTS,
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
    let (_scratch, mut store) = store();
    seed_channel(&mut store);
    LinkedChatStore::new(&mut store)
        .ensure_agent_channel(WS, "research", "Research", 11, &NO_FAULTS)
        .expect("agent chat");
    start_message(
        &mut store,
        "channel",
        "group-thread",
        "opening",
        ChatActorKind::Human,
        None,
        None,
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
            &NO_FAULTS,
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
    let (_scratch, mut store) = store();
    seed_channel(&mut store);
    LinkedChatStore::new(&mut store)
        .ensure_agent_channel(WS, "default", "My agent", 11, &NO_FAULTS)
        .expect("agent chat");
    start_message(
        &mut store,
        "channel-agent-default",
        "thread",
        "cli",
        ChatActorKind::Human,
        None,
        Some("cli"),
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
        &NO_FAULTS,
    )
    .expect("cli send");
    assert!(requests(&store).is_empty());
    let agent_naming = send_waking(
        &mut store,
        "thread",
        "agent-named",
        ChatActorKind::Agent,
        None,
        &["research"],
        "@Research",
        22,
        &NO_FAULTS,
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
        &NO_FAULTS,
    );
    assert!(matches!(
        bad_id,
        Err(dohc_engine_domain::DomainError::InvalidInput { .. })
    ));
    assert!(requests(&store).is_empty());
}
