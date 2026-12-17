//! The automation claim ledger (ADR 0008): subscription filters, claim
//! insertion from apply facts (change kinds, field filters, prefix
//! containment, self-skip, depth cap, trigger-key dedupe, workspace
//! scoping), the facts a claim carries, per-executor draining, the
//! pending -> running -> done | failed machine with retry, the claim history
//! and its retention, the startup reaper's requeue-or-exhaust rule, and
//! Group message claims.

use dohc_engine_domain::{
    AUTOMATION_CHAIN_DEPTH_CAP, AUTOMATION_CHAIN_STOPPED, AUTOMATION_RECLAIM_EXHAUSTED,
    AutomationChangeKind, AutomationClaim, AutomationClaimState, AutomationRetry, AutomationSettle,
    AutomationSubscription, AutomationTrigger, ChangeActorKind, ChangeAttribution, ChatActorKind,
    ChatMessageAutomation, ChatThreadLane, CollectionFieldChangeFact, CollectionRecordApplyFacts,
    DispatchClaim, LinkedChatStore, NoFaults, StartChannelThread, TxnOutcome,
    claim_automation_triggers_in_tx, claim_next_pending_automation, list_automation_failures,
    reclaim_running_automations, retry_automation_claim, settle_automation_claim,
    subscribe_automation,
};
use dohc_engine_storage::EngineStore;
use dohc_engine_testkit::{ScratchDir, engine_db_path};

const WS: &str = "ws-automations";
const NO_FAULTS: NoFaults = NoFaults;
const ADDED_AND_CHANGED: &[AutomationChangeKind] =
    &[AutomationChangeKind::Added, AutomationChangeKind::Changed];

fn open_store(scratch: &ScratchDir) -> EngineStore {
    let db = engine_db_path(scratch).expect("engine db path");
    dohc_engine_testkit::open_empty_store(&db, 1)
}

fn subscription(
    automation_id: &str,
    prefix: &str,
    kinds: &[AutomationChangeKind],
    fields: Option<&[&str]>,
) -> AutomationSubscription {
    AutomationSubscription {
        automation_id: automation_id.to_owned(),
        prefix: prefix.to_owned(),
        kinds: kinds.to_vec(),
        fields: fields.map(|fields| fields.iter().map(|field| (*field).to_owned()).collect()),
    }
}

fn subscribe(store: &mut EngineStore, automation_id: &str, prefix: &str) -> bool {
    subscribe_automation(
        store,
        WS,
        &subscription(automation_id, prefix, ADDED_AND_CHANGED, None),
        10,
        &NO_FAULTS,
    )
    .expect("subscribe")
}

fn facts(
    collection_path: &str,
    source: Option<(&str, i64)>,
    history_ids: &[i64],
    author: Option<&str>,
    depth: Option<u32>,
) -> CollectionRecordApplyFacts {
    CollectionRecordApplyFacts {
        shared_author: None,
        live_cursor: None,
        collection_path: collection_path.to_owned(),
        record_id: "rec_aaaaaaaaaaaaaaaaaaaaaaaaaa".to_owned(),
        created: false,
        author_origin_id: author.map(str::to_owned),
        attribution: depth.map(|depth| ChangeAttribution {
            actor_kind: ChangeActorKind::Automation,
            on_behalf_of: Some("user:ice".to_owned()),
            depth,
            run: None,
            agent_run_id: None,
        }),
        source: source.map(|(origin_id, origin_seq)| (origin_id.to_owned(), origin_seq)),
        recorded_at_ms: 50,
        fields: history_ids
            .iter()
            .map(|history_id| CollectionFieldChangeFact {
                field_name: format!("field-{history_id}"),
                previous_json: None,
                next_json: Some("\"done\"".to_owned()),
                history_id: *history_id,
            })
            .collect(),
    }
}

fn field_change(origin_seq: i64, fields: &[&str]) -> CollectionRecordApplyFacts {
    let mut applied = facts("tasks", Some(("origin-a", origin_seq)), &[], None, None);
    applied.fields = fields
        .iter()
        .enumerate()
        .map(|(index, field)| CollectionFieldChangeFact {
            field_name: (*field).to_owned(),
            previous_json: Some("\"open\"".to_owned()),
            next_json: Some("\"done\"".to_owned()),
            history_id: origin_seq * 100 + index as i64,
        })
        .collect();
    applied
}

fn claim_for(
    store: &mut EngineStore,
    workspace_id: &str,
    facts_value: &CollectionRecordApplyFacts,
    now_ms: i64,
) -> Vec<AutomationClaim> {
    match store
        .write_with(&NO_FAULTS, |tx| {
            claim_automation_triggers_in_tx(tx, workspace_id, facts_value, now_ms)
        })
        .expect("claim triggers")
    {
        TxnOutcome::Committed(claims) => claims,
        TxnOutcome::Crashed { .. } => unreachable!("no faults injected"),
    }
}

fn claimed_ids(claims: &[AutomationClaim]) -> Vec<&str> {
    claims
        .iter()
        .map(|claim| claim.automation_id.as_str())
        .collect()
}

fn claim_next(store: &mut EngineStore, prefix: &str, now_ms: i64) -> Option<AutomationClaim> {
    claim_next_pending_automation(store, WS, prefix, now_ms, &NO_FAULTS)
        .expect("claim next")
        .map(|(claim, _)| claim)
}

fn claim_rows(store: &EngineStore, workspace_id: &str) -> i64 {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT COUNT(*) FROM automation_claims WHERE workspace_id = ?1",
                [workspace_id],
                |row| row.get::<_, i64>(0),
            )
        })
        .expect("count claims")
}

#[test]
fn a_local_apply_claims_once_per_subscribed_automation_and_replay_dedupes() {
    let scratch = ScratchDir::new().expect("scratch");
    let mut store = open_store(&scratch);
    for (automation, prefix) in [
        ("collection:triage", "tasks"),
        ("collection:triage", "."),
        ("collection:janitor", "."),
        ("collection:elsewhere", "notes"),
    ] {
        subscribe(&mut store, automation, prefix);
    }

    let applied = facts("tasks", Some(("origin-a", 41)), &[7], Some("alice"), None);
    let claims = claim_for(&mut store, WS, &applied, 20);
    assert_eq!(
        claimed_ids(&claims),
        vec!["collection:janitor", "collection:triage"],
        "one claim per matching automation, even with two matching prefixes"
    );
    for claim in &claims {
        assert_eq!(
            claim.trigger,
            AutomationTrigger::Coordinate {
                origin_id: "origin-a".to_owned(),
                origin_seq: 41,
            },
            "a synced-lineage change keys on its replication coordinate"
        );
        assert_eq!(claim.state, AutomationClaimState::Pending);
        assert_eq!(claim.collection_path.as_deref(), Some("tasks"));
        assert_eq!(claim.depth, 0);
    }

    let replayed = claim_for(&mut store, WS, &applied, 30);
    assert!(replayed.is_empty(), "the same trigger is never taken twice");
    assert_eq!(claim_rows(&store, WS), 2);

    let elsewhere = claim_for(&mut store, "ws-other", &applied, 40);
    assert_eq!(
        elsewhere.len(),
        0,
        "subscriptions are workspace-scoped: another workspace has none"
    );
}

#[test]
fn a_crash_requeue_keeps_the_run_and_a_retried_run_that_crashes_is_exhausted() {
    let scratch = ScratchDir::new().expect("scratch");
    let mut store = open_store(&scratch);
    subscribe(&mut store, "collection:triage", "tasks");
    let claims = claim_for(&mut store, WS, &field_change(1, &["status"]), 20);
    let claim_id = claims[0].claim_id.clone();
    let reclaim = |store: &mut EngineStore, now_ms| {
        reclaim_running_automations(store, WS, None, 2, now_ms, now_ms, &NO_FAULTS)
            .expect("reclaim")
    };

    // Run 1 crashes: the reaper requeues it, and the next serve is the same
    // run, so its writes repeat under the same keys.
    let first = claim_next(&mut store, "collection:", 30).expect("served");
    assert_eq!((first.attempts, first.run), (1, 1));
    assert_eq!(
        reclaim(&mut store, 40)[0].state,
        AutomationClaimState::Pending
    );
    let requeued = claim_next(&mut store, "collection:", 50).expect("served again");
    assert_eq!((requeued.attempts, requeued.run), (2, 1));
    settle_automation_claim(
        &mut store,
        WS,
        &claim_id,
        &AutomationSettle::Failed {
            error: "threw".to_owned(),
        },
        60,
        &NO_FAULTS,
    )
    .expect("settle failed");

    // The owner's retry starts run 2, under new keys. Attempts keep counting
    // across runs, so a crash in the retried run already meets the attempt
    // bound: the reaper fails it instead of requeueing it, and the owner can
    // retry again.
    retry_automation_claim(&mut store, WS, &claim_id, 70, &NO_FAULTS).expect("retry");
    let retried = claim_next(&mut store, "collection:", 80).expect("served");
    assert_eq!((retried.attempts, retried.run), (3, 2));
    let exhausted = reclaim(&mut store, 90);
    assert_eq!(exhausted[0].state, AutomationClaimState::Failed);
    assert_eq!(
        exhausted[0].error.as_deref(),
        Some(AUTOMATION_RECLAIM_EXHAUSTED)
    );
    assert_eq!(
        list_automation_failures(&store, WS).expect("failures")[0].generation,
        2
    );
    let AutomationRetry::Requeued(third) =
        retry_automation_claim(&mut store, WS, &claim_id, 100, &NO_FAULTS).expect("retry")
    else {
        panic!("an exhausted claim can be retried");
    };
    assert_eq!(third.run, 3);
}

const STAMP: &str = "collection:tasks#stamp";
const ASK: &str = "collection:tasks#ask";
const MY_AGENT: &str = "channel-agent-default";

fn changed_by(
    origin_seq: i64,
    field: &str,
    actor: Option<(&str, ChangeActorKind, u32)>,
) -> CollectionRecordApplyFacts {
    let mut applied = field_change(origin_seq, &[field]);
    if let Some((actor, actor_kind, depth)) = actor {
        applied.author_origin_id = Some(actor.to_owned());
        applied.attribution = Some(ChangeAttribution {
            actor_kind,
            on_behalf_of: Some("local".to_owned()),
            depth,
            run: None,
            agent_run_id: None,
        });
    }
    applied
}

fn ask_agent(
    store: &mut EngineStore,
    message_id: &str,
    wake_depth: Option<u32>,
    now_ms: i64,
) -> DispatchClaim {
    let mut request = StartChannelThread {
        workspace_id: WS.to_owned(),
        channel_id: MY_AGENT.to_owned(),
        thread_id: format!("t-{message_id}"),
        message_id: message_id.to_owned(),
        title: None,
        lane: ChatThreadLane::Posts,
        own_thread: false,
        author_kind: ChatActorKind::Human,
        author_display_name: "Ada".to_owned(),
        author_owner_display_name: None,
        author_user_id: None,
        origin: None,
        body: "Plan the trip".to_owned(),
        needs_decision: false,
        options: Vec::new(),
        option_details: Vec::new(),
        attachments: Vec::new(),
        automation: None,
        now_ms,
        request_id: None,
        author_agent_id: None,
        author_reported: None,
        work: None,
        wake_agent_ids: Vec::new(),
    };
    if let Some(chain_depth) = wake_depth {
        request.own_thread = true;
        request.author_kind = ChatActorKind::Automation;
        request.author_display_name = "Ask my agent".to_owned();
        request.author_owner_display_name = Some("Ice".to_owned());
        request.automation = Some(ChatMessageAutomation {
            automation_id: ASK.to_owned(),
            chain_depth,
        });
    }
    let mut chats = LinkedChatStore::new(store);
    chats
        .start_channel_thread(&request, &NO_FAULTS)
        .expect("message");
    chats
        .enqueue_dispatch(
            WS,
            message_id,
            "default",
            &request.thread_id,
            now_ms,
            &NO_FAULTS,
        )
        .expect("queue the agent");
    chats
        .claim_next_pending(
            WS,
            "default",
            &format!("run-{message_id}"),
            "agent",
            None,
            now_ms,
            &NO_FAULTS,
        )
        .expect("claim the run")
        .expect("a run")
}

#[test]
fn an_automation_and_the_agent_it_wakes_stop_each_other_at_the_cap() {
    let scratch = ScratchDir::new().expect("scratch");
    let mut store = open_store(&scratch);
    for (automation_id, field) in [(STAMP, "Status"), (ASK, "Stamped")] {
        subscribe_automation(
            &mut store,
            WS,
            &subscription(
                automation_id,
                "tasks",
                &[AutomationChangeKind::Changed],
                Some(&[field]),
            ),
            10,
            &NO_FAULTS,
        )
        .expect("subscribe");
    }
    LinkedChatStore::new(&mut store)
        .ensure_agent_channel(WS, "default", "My agent", 5, &NO_FAULTS)
        .expect("My agent");

    let asked = ask_agent(&mut store, "m-person", None, 10);
    assert_eq!(asked.chain_depth, 0);
    LinkedChatStore::new(&mut store)
        .complete_dispatch(WS, &asked.run.run_id, 0, 11, &NO_FAULTS)
        .expect("the person's run ends");

    let stamp = claim_for(&mut store, WS, &changed_by(1, "Status", None), 20);
    assert_eq!((claimed_ids(&stamp), stamp[0].depth), (vec![STAMP], 0));
    let ask = claim_for(
        &mut store,
        WS,
        &changed_by(2, "Stamped", Some((STAMP, ChangeActorKind::Automation, 1))),
        21,
    );
    assert_eq!((claimed_ids(&ask), ask[0].depth), (vec![ASK], 1));

    let woken = ask_agent(&mut store, "m-wake", Some(2), 22);
    assert_eq!(woken.chain_depth, 3);

    let stamp = claim_for(
        &mut store,
        WS,
        &changed_by(
            3,
            "Status",
            Some((
                "dohc-chat-runner",
                ChangeActorKind::Agent,
                woken.chain_depth,
            )),
        ),
        23,
    );
    assert_eq!((claimed_ids(&stamp), stamp[0].depth), (vec![STAMP], 3));
    assert!(!stamp[0].chain_stopped());

    let stopped = claim_for(
        &mut store,
        WS,
        &changed_by(
            4,
            "Stamped",
            Some((
                STAMP,
                ChangeActorKind::Automation,
                AUTOMATION_CHAIN_DEPTH_CAP,
            )),
        ),
        24,
    );
    assert_eq!(claimed_ids(&stopped), vec![ASK]);
    assert!(stopped[0].chain_stopped());
    let failures = list_automation_failures(&store, WS).expect("failures");
    assert_eq!(failures.len(), 1);
    assert_eq!(failures[0].automation_id, ASK);
    assert!(failures[0].chain_stopped);
    assert_eq!(failures[0].error, AUTOMATION_CHAIN_STOPPED);
}

fn pairs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    let mut pairs: Vec<(String, String)> = pairs
        .iter()
        .map(|(automation, message)| ((*automation).to_owned(), (*message).to_owned()))
        .collect();
    pairs.sort();
    pairs
}
