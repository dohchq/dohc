use super::chats::{send_msg, start_thread};
use dohc_engine_domain::{
    ChatActorKind, ChatChannelKind, ChatReactionState, LinkedChatStore, NoFaults, ResolveDecision,
    SendMessage, SetReaction, StartChannelThread,
};
use dohc_engine_storage::{EngineStore, FaultPoint, StorageError};
use dohc_engine_testkit::{ScriptedFaults, open_store};
use rusqlite::{OptionalExtension, params};

const WS: &str = "b2-round3";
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

fn start(
    store: &mut EngineStore,
    thread_id: &str,
    message_id: &str,
    at_ms: i64,
    needs_decision: bool,
) {
    LinkedChatStore::new(store)
        .start_channel_thread(
            &StartChannelThread {
                workspace_id: WS.to_owned(),
                author_user_id: Some("ada".to_owned()),
                needs_decision,
                ..start_thread(
                    "channel",
                    thread_id,
                    message_id,
                    &format!("opening {message_id}"),
                    ChatActorKind::Human,
                    at_ms,
                )
            },
            &NO_FAULTS,
        )
        .expect("start");
}

fn react_as(
    store: &mut EngineStore,
    request_id: &str,
    author_kind: ChatActorKind,
    agent_id: Option<&str>,
    state: ChatReactionState,
    now_ms: i64,
) -> Result<dohc_engine_domain::ChatReaction, dohc_engine_domain::DomainError> {
    LinkedChatStore::new(store).set_reaction(
        &SetReaction {
            message_id: "message".to_owned(),
            author_kind,
            author_agent_id: agent_id.map(str::to_owned),
            author_display_name: "Ada".to_owned(),
            ..keyed_reaction(request_id, "ada", state, now_ms)
        },
        &NO_FAULTS,
    )
}

#[test]
fn reaction_cells_keep_a_person_and_each_of_their_agents_apart() {
    let (_scratch, _, mut store) = open_store();
    seed_channel(&mut store);
    start(&mut store, "thread", "message", 20, false);
    let reactors = [
        (ChatActorKind::Human, None),
        (ChatActorKind::Agent, None),
        (ChatActorKind::Agent, Some("codex")),
        (ChatActorKind::Agent, Some("terminal")),
    ];
    for (index, (kind, agent)) in reactors.into_iter().enumerate() {
        let request = format!("add-{index}");
        react_as(
            &mut store,
            &request,
            kind,
            agent,
            ChatReactionState::Added,
            30,
        )
        .expect("add");
    }
    react_as(
        &mut store,
        "remove-codex",
        ChatActorKind::Agent,
        Some("codex"),
        ChatReactionState::Removed,
        40,
    )
    .expect("remove");

    let mut visible: Vec<(ChatActorKind, Option<String>)> = LinkedChatStore::new(&mut store)
        .list_reactions(WS, "thread", None, 10)
        .expect("list")
        .into_iter()
        .map(|reaction| (reaction.author_kind, reaction.author_agent_id))
        .collect();
    visible.sort_by_key(|(kind, agent)| (format!("{kind:?}"), agent.clone()));
    assert_eq!(
        visible,
        vec![
            (ChatActorKind::Agent, None),
            (ChatActorKind::Agent, Some("terminal".to_owned())),
            (ChatActorKind::Human, None),
        ],
        "keying the cell by author id alone -> one agent's remove takes away the person's and the other agents' reactions."
    );

    let agents: Vec<Option<String>> = store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT payload_json FROM replication_log \
                 WHERE workspace_id = ?1 AND op_kind = 'chat.reaction.set' \
                 ORDER BY origin_seq",
            )?;
            let payloads = statement
                .query_map([WS], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok::<_, rusqlite::Error>(
                payloads
                    .iter()
                    .map(|payload| {
                        serde_json::from_str::<serde_json::Value>(payload)
                            .expect("payload")
                            .get("authorAgentId")
                            .and_then(|agent| agent.as_str().map(str::to_owned))
                    })
                    .collect(),
            )
        })
        .expect("replicated reactions");
    assert_eq!(
        agents,
        vec![
            None,
            None,
            Some("codex".to_owned()),
            Some("terminal".to_owned()),
            Some("codex".to_owned()),
        ]
    );
}

#[test]
fn reaction_rejects_mismatched_relay_author_before_writing() {
    let (_scratch, _, mut store) = open_store();
    seed_channel(&mut store);
    start(&mut store, "thread", "message", 20, false);
    let result = LinkedChatStore::new(&mut store).set_reaction(
        &SetReaction {
            message_id: "message".to_owned(),
            replication_author_id: Some("other-user".to_owned()),
            author_display_name: "Local user".to_owned(),
            ..keyed_reaction(
                "mismatched-reaction",
                "local-user",
                ChatReactionState::Added,
                30,
            )
        },
        &NO_FAULTS,
    );
    assert!(matches!(
        result,
        Err(dohc_engine_domain::DomainError::Chat {
            code: "invalid-sender",
            ..
        })
    ));
    let counts: (i64, i64) = store
        .read_with(|conn| {
            let rows = conn
                .query_row(
                    "SELECT COUNT(*) FROM chat_reactions WHERE workspace_id = ?1",
                    [WS],
                    |row| row.get(0),
                )
                .map_err(StorageError::corrupt_public)?;
            let ops = conn
                .query_row(
                    "SELECT COUNT(*) FROM replication_log \
                     WHERE workspace_id = ?1 AND op_kind = 'chat.reaction.set'",
                    [WS],
                    |row| row.get(0),
                )
                .map_err(StorageError::corrupt_public)?;
            Ok::<_, StorageError>((rows, ops))
        })
        .expect("reaction counts");
    assert_eq!(counts, (0, 0));
    assert_eq!(
        store
            .table_row_count("engine_requests")
            .expect("request ledger"),
        0
    );
}

#[test]
fn decision_resolution_omits_a_local_only_resolver_from_relay_payload() {
    let (_scratch, _, mut store) = open_store();
    seed_channel(&mut store);
    start(&mut store, "thread", "decision", 20, true);
    LinkedChatStore::new(&mut store)
        .send_message(
            &SendMessage {
                workspace_id: WS.to_owned(),
                author_display_name: "Local user".to_owned(),
                author_user_id: None,
                ..send_msg(
                    "thread",
                    "local-resolver",
                    None,
                    "Resolved while signed out",
                    30,
                )
            },
            &NO_FAULTS,
        )
        .expect("local resolver");

    let decision = LinkedChatStore::new(&mut store)
        .resolve_decision(
            &ResolveDecision {
                message_id: "decision".to_owned(),
                ..keyed_resolve("resolve-local", "local-resolver", 40)
            },
            &NO_FAULTS,
        )
        .expect("resolve");
    assert_eq!(
        decision.resolved_by_message_id.as_deref(),
        Some("local-resolver")
    );

    let payload: serde_json::Value = store
        .read_with(|conn| {
            let payload: String = conn.query_row(
                "SELECT payload_json FROM replication_log \
                 WHERE workspace_id = ?1 AND op_kind = 'chat.decision.set' \
                 ORDER BY origin_seq DESC LIMIT 1",
                [WS],
                |row| row.get(0),
            )?;
            serde_json::from_str(&payload)
                .map_err(|error| rusqlite::Error::ToSqlConversionFailure(error.into()))
        })
        .expect("replicated decision payload");
    assert_eq!(payload["state"], "resolved");
    assert!(payload.get("resolvedByMessageId").is_none());
}

fn receipted(store: &mut EngineStore) -> LinkedChatStore<'_> {
    let mut chats = LinkedChatStore::new(store);
    chats.record_stage_receipts(true);
    chats
}

type JournalRow = (String, i64, String);
type Receipt = (String, String, Option<String>, Vec<(String, i64)>);

fn local_journal(store: &EngineStore) -> Vec<JournalRow> {
    store
        .read_with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT origin_id, origin_seq, op_kind FROM replication_log \
                 WHERE workspace_id = ?1 AND imported = 0 ORDER BY origin_id, origin_seq",
            )?;
            stmt.query_map([WS], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
                .collect::<Result<Vec<_>, _>>()
        })
        .expect("journal")
}

fn receipt(store: &EngineStore, stage_key: &str) -> Option<Receipt> {
    let row: Option<(String, String, Option<String>, String)> = store
        .read_with(|conn| {
            conn.query_row(
                "SELECT outcome, thread_id, winner_message_id, coordinates_json \
                 FROM chat_stage_receipts WHERE workspace_id = ?1 AND stage_key = ?2",
                params![WS, stage_key],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
            )
            .optional()
        })
        .expect("receipt");
    row.map(|(outcome, thread_id, winner, coordinates)| {
        let coordinates: Vec<serde_json::Value> =
            serde_json::from_str(&coordinates).expect("coordinates");
        let coordinates = coordinates
            .iter()
            .map(|coordinate| {
                (
                    coordinate["originId"].as_str().expect("origin").to_owned(),
                    coordinate["originSeq"].as_i64().expect("sequence"),
                )
            })
            .collect();
        (outcome, thread_id, winner, coordinates)
    })
}

fn keyed_resolve(key: &str, resolver: &str, at_ms: i64) -> ResolveDecision {
    ResolveDecision {
        workspace_id: WS.to_owned(),
        thread_id: "thread".to_owned(),
        message_id: "opening".to_owned(),
        resolved_by_message_id: resolver.to_owned(),
        chosen_option: None,
        now_ms: at_ms,
        request_id: key.to_owned(),
    }
}

fn keyed_reaction(key: &str, author: &str, state: ChatReactionState, at_ms: i64) -> SetReaction {
    SetReaction {
        workspace_id: WS.to_owned(),
        thread_id: "thread".to_owned(),
        message_id: "opening".to_owned(),
        emoji: "👍".to_owned(),
        author_id: author.to_owned(),
        replication_author_id: Some(author.to_owned()),
        author_kind: ChatActorKind::Human,
        author_agent_id: None,
        author_display_name: author.to_owned(),
        state,
        now_ms: at_ms,
        request_id: key.to_owned(),
    }
}

#[test]
fn each_keyed_chat_write_commits_its_receipt_with_the_write() {
    let (_scratch, path, mut store) = open_store();
    seed_channel(&mut store);
    let post = StartChannelThread {
        workspace_id: WS.to_owned(),
        author_user_id: Some("ada".to_owned()),
        needs_decision: true,
        request_id: Some("post".to_owned()),
        ..start_thread(
            "channel",
            "thread",
            "opening",
            "opening opening",
            ChatActorKind::Human,
            20,
        )
    };
    let reply = SendMessage {
        workspace_id: WS.to_owned(),
        author_display_name: "bea".to_owned(),
        author_user_id: Some("bea".to_owned()),
        request_id: Some("reply".to_owned()),
        ..send_msg(
            "thread",
            "bea-reply",
            Some("opening"),
            "reply bea-reply",
            30,
        )
    };
    let answer = keyed_resolve("answer", "bea-reply", 40);
    let reaction = keyed_reaction("react", "cy", ChatReactionState::Added, 50);
    let stages = ["post", "reply", "answer", "react"];
    for (index, stage) in stages.into_iter().enumerate() {
        for point in [
            FaultPoint::StorageBeforePersist,
            FaultPoint::StorageAfterCommitBeforeAck,
        ] {
            let faults = ScriptedFaults::crash_at(point);
            let before = local_journal(&store);
            let mut chats = receipted(&mut store);
            let failed = match index {
                0 => chats
                    .start_channel_thread(&post, faults.as_ref())
                    .map(|_| ()),
                1 => chats.send_message(&reply, faults.as_ref()).map(|_| ()),
                2 => chats.resolve_decision(&answer, faults.as_ref()).map(|_| ()),
                _ => chats.set_reaction(&reaction, faults.as_ref()).map(|_| ()),
            };
            assert_eq!(failed.unwrap_err().code(), "persist-failed");
            assert!(faults.fired());
            let committed = point == FaultPoint::StorageAfterCommitBeforeAck;
            assert_eq!(
                receipt(&store, stage).is_some(),
                committed,
                "writing {stage}'s receipt outside its transaction -> a crash keeps one without the other."
            );
            assert_eq!(local_journal(&store) != before, committed, "{stage}");
        }
    }
    drop(store);

    let mut store = EngineStore::open(&path, 2).expect("reopen");
    let journal = local_journal(&store);
    let receipts: Vec<Option<Receipt>> =
        stages.iter().map(|stage| receipt(&store, stage)).collect();
    let mut chats = receipted(&mut store);
    chats
        .start_channel_thread(&post, &NO_FAULTS)
        .expect("post retry");
    chats.send_message(&reply, &NO_FAULTS).expect("reply retry");
    chats
        .resolve_decision(&answer, &NO_FAULTS)
        .expect("answer retry");
    chats
        .set_reaction(&reaction, &NO_FAULTS)
        .expect("reaction retry");
    assert_eq!(
        local_journal(&store),
        journal,
        "a retry after reopen writes nothing"
    );
    for (stage, recorded) in stages.iter().zip(receipts) {
        let recorded = recorded.expect("receipt after reopen");
        assert_eq!(recorded.0, "written", "{stage}");
        assert!(!recorded.3.is_empty(), "{stage}");
        assert_eq!(receipt(&store, stage), Some(recorded));
    }
}
