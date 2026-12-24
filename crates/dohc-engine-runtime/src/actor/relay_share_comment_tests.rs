//! A received canvas's Comments and Room posts pushed through the runtime's
//! deferred transport, which answers each send on the request's next run.

use super::*;
use dohc_engine_sync::{
    SHARE_CHAT_REFUSED, SHARE_CHAT_WITHHELD, SHARE_COMMENT_LEVEL_LOWERED, ShareAccess, ShareGrant,
    ShareReplicationEnvelope, ShareScope, SharedPostState, journal_local_replication_op,
};
use serde_json::json;

const SHARE: &str = "share-1";

/// A view of a received canvas holding Plan.md and Spec.md, each with its
/// comment thread.
fn received_canvas() -> (dohc_engine_testkit::ScratchDir, EngineStore) {
    let (scratch, _path, mut store) = dohc_engine_testkit::open_store();
    adopt_join_identity(
        &mut store, "ws", "local", "epoch-1", "stream-1", 1_000, &NoFaults,
    )
    .expect("server-issued identity");
    journal_local_replication_op(
        &mut store,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "probe.local",
        &json!({}),
        1_000,
        &NoFaults,
    )
    .expect("identity");
    store
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(
                "INSERT OR IGNORE INTO versioned_workspaces (workspace_id,main_version_id) \
                 VALUES ('ws','main'); \
                 INSERT OR IGNORE INTO versions (workspace_id,version_id,kind,name,created_at_ms) \
                 VALUES ('ws','main','main','Main',1); \
                 INSERT INTO file_objects (workspace_id,object_id,created_at_ms) \
                 VALUES ('ws','object-plan',1),('ws','object-spec',1); \
                 INSERT INTO path_aliases (workspace_id,version_id,path,object_id) \
                 VALUES ('ws','main','canvas-1/Plan.md','object-plan'), \
                 ('ws','main','canvas-1/Spec.md','object-spec'); \
                 INSERT INTO chat_threads \
                 (workspace_id,thread_id,title,created_at_ms,updated_at_ms,linked_object_id,linked_at_ms) \
                 VALUES ('ws','t-plan','',1,1,'object-plan',1),('ws','t-spec','',1,1,'object-spec',1);",
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("received canvas fixture");
    (scratch, store)
}

fn comment_on(store: &mut EngineStore, thread: &str, message: &str, at: i64) {
    journal_local_replication_op(
        store,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "chat.message.append",
        &json!({"threadId": thread, "messageId": message}),
        at,
        &NoFaults,
    )
    .expect("journal a comment");
}

/// Starts a comment thread on Plan.md. Its create names the file's path.
fn start_thread_on_plan(store: &mut EngineStore, thread: &str, at: i64) {
    journal_local_replication_op(
        store,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "chat.thread.create",
        &json!({"threadId": thread, "linkedObjectId": "object-plan"}),
        at,
        &NoFaults,
    )
    .expect("journal a thread");
}

fn rename_plan(store: &mut EngineStore) {
    store
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE path_aliases SET path='canvas-1/Plan v2.md' \
                 WHERE workspace_id='ws' AND object_id='object-plan'",
                [],
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("rename Plan.md");
}

fn push_at(access: ShareAccess) -> RelayOperation {
    RelayOperation::PushShareViewGroups {
        workspace_id: "ws".to_owned(),
        share_id: SHARE.to_owned(),
        granted: ShareGrant {
            reach: None,
            scope: ShareScope::Paths(vec!["canvas-1".to_owned()]),
            version_id: None,
            access,
        },
    }
}

/// The relay's log for this share: an op it holds again is skipped, and one
/// that differs from what it holds, or leaves a gap, is a conflict. `answer`
/// decides each send first: `None` stores it and answers, `Some(Ok(()))`
/// stores it and the answer is lost, `Some(Err(error))` stores nothing.
#[derive(Default)]
struct Relay {
    log: Vec<ShareReplicationEnvelope>,
    sends: Vec<Vec<String>>,
}

impl Relay {
    fn take(
        &mut self,
        push: &ShareLogPushRequest,
        answer: Option<Result<(), RelayError>>,
    ) -> Result<RelayIoResponse, RelayError> {
        self.sends.push(push.ops.iter().map(label).collect());
        if let Some(Err(error)) = answer {
            return Err(error);
        }
        let mut inserted = 0;
        let mut skipped = 0;
        let mut log = self.log.clone();
        for op in &push.ops {
            match usize::try_from(op.origin_seq)
                .ok()
                .and_then(|seq| log.get(seq))
            {
                Some(held) if held == op => skipped += 1,
                Some(_) => return Err(RelayError::Conflict),
                None if usize::try_from(op.origin_seq).ok() == Some(log.len()) => {
                    log.push(op.clone());
                    inserted += 1;
                }
                None => return Err(RelayError::Conflict),
            }
        }
        self.log = log;
        if answer.is_some() {
            return Err(RelayError::Partitioned);
        }
        Ok(RelayIoResponse::ShareLogPush(PushResponse {
            registered_references: Vec::new(),
            settlement_refusals: Vec::new(),
            hosted_refusals: Vec::new(),
            accepted: push.ops.len(),
            inserted,
            skipped,
            current_max_origin_seq: i64::try_from(self.log.len()).unwrap_or(i64::MAX) - 1,
        }))
    }

    fn held(&self) -> Vec<(i64, String)> {
        self.log
            .iter()
            .map(|op| (op.origin_seq, label(op)))
            .collect()
    }
}

/// A comment's message, or a thread's id for its create.
fn label(op: &ShareReplicationEnvelope) -> String {
    op.payload["messageId"]
        .as_str()
        .or(op.payload["threadId"].as_str())
        .unwrap_or("")
        .to_owned()
}

/// Runs one request of `operation` the way the runtime does: each send waits
/// for the next run, which reads the answer `answer` gives it.
fn run_request(
    store: &mut EngineStore,
    operation: RelayOperation,
    relay: &mut Relay,
    answer: impl FnMut(&ShareLogPushRequest) -> Option<Result<(), RelayError>>,
) -> Result<RelayOperationOutcome, RuntimeError> {
    run_request_between(store, operation, relay, answer, |_, _| {})
}

/// As `run_request`, with `between` changing the store after each answer
/// reaches the transport, given how many sends the relay has had.
fn run_request_between(
    store: &mut EngineStore,
    operation: RelayOperation,
    relay: &mut Relay,
    mut answer: impl FnMut(&ShareLogPushRequest) -> Option<Result<(), RelayError>>,
    mut between: impl FnMut(&mut EngineStore, usize),
) -> Result<RelayOperationOutcome, RuntimeError> {
    let transport = DeferredRelayTransport::default();
    let mut cache = WriterDocCache::new();
    for _ in 0..64 {
        match execute_relay_operation(
            store,
            &mut cache,
            transport.clone(),
            operation.clone(),
            &LeaseRegistry::default(),
            &ClaimAnnouncer::default(),
            &mut crate::actor::live_application::Registry::default(),
        ) {
            Err(RuntimeError::Relay(RelayError::Local(reason))) if reason == RELAY_IO_PENDING => {
                let request = transport.take_pending().expect("the send that waits");
                let RelayIoRequest::ShareLogPush(push) = &request else {
                    panic!("a Comments push sends only to the share log: {request:?}");
                };
                let result = relay.take(push, answer(push));
                transport.complete(request, result);
                between(store, relay.sends.len());
            }
            Ok(mut outcome) => {
                transport.apply_progress(&mut outcome);
                return Ok(outcome);
            }
            outcome => return outcome,
        }
    }
    panic!("the request never reached an outcome");
}

/// Runs one request that ends, as on a crash or a cancel, while its first
/// send is in flight, and the relay stores that send.
fn run_request_lost_in_flight(store: &mut EngineStore, relay: &mut Relay) {
    let transport = DeferredRelayTransport::default();
    let outcome = execute_relay_operation(
        store,
        &mut WriterDocCache::new(),
        transport.clone(),
        push_at(ShareAccess::Comment),
        &LeaseRegistry::default(),
        &ClaimAnnouncer::default(),
        &mut crate::actor::live_application::Registry::default(),
    );
    assert!(
        matches!(&outcome, Err(RuntimeError::Relay(RelayError::Local(reason))) if reason == RELAY_IO_PENDING),
        "{outcome:?}"
    );
    let Some(RelayIoRequest::ShareLogPush(push)) = transport.take_pending() else {
        panic!("the push waits on its send");
    };
    let _ = relay.take(&push, None);
}

fn not_sent(store: &EngineStore) -> Vec<(i64, String)> {
    refusals(store, SHARE_COMMENT_LEVEL_LOWERED)
}

fn refused(store: &EngineStore) -> Vec<(i64, String)> {
    refusals(store, SHARE_CHAT_REFUSED)
}

/// Each comment set aside with `reason`, by local sequence and message.
fn refusals(store: &EngineStore, reason: &str) -> Vec<(i64, String)> {
    store
        .read_with(|conn| {
            let mut statement = conn.prepare(
                "SELECT r.origin_seq, coalesce(json_extract(o.payload_json,'$.messageId'),\
                 json_extract(o.payload_json,'$.threadId')) \
                 FROM replication_pending_refusals r \
                 JOIN replication_log o \
                 ON o.workspace_id=r.workspace_id AND o.origin_id=r.origin_id \
                 AND o.origin_seq=r.origin_seq \
                 WHERE r.workspace_id='ws' AND r.reason_message=?1 ORDER BY r.origin_seq",
            )?;
            statement
                .query_map([reason], |row| Ok((row.get(0)?, row.get(1)?)))?
                .collect()
        })
        .expect("read refusals")
}

/// Whether a batch the relay may hold is still recorded as unanswered.
fn recorded_unanswered(store: &EngineStore) -> bool {
    store
        .read_with(|conn| {
            conn.query_row(
                "SELECT unanswered_after IS NOT NULL FROM shared_channel_push_state \
                 WHERE workspace_id='ws' AND share_id=?1",
                [SHARE],
                |row| row.get(0),
            )
        })
        .expect("read push state")
}

fn pushed(outcome: Result<RelayOperationOutcome, RuntimeError>) -> SharedChannelPushOutcome {
    match outcome {
        Ok(RelayOperationOutcome::SharedChannelPushed(outcome)) => outcome,
        other => panic!("expected a push outcome: {other:?}"),
    }
}

/// The relay refused the send because the share went to View before this
/// view heard: it stored nothing, so Notices says the comment was not sent.
#[test]
fn a_comment_the_relay_refuses_at_view_is_not_sent() {
    let (_scratch, mut store) = received_canvas();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-plan", "c1", 2_000);

    let outcome = pushed(run_request(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |_| Some(Err(RelayError::ShareReadOnly)),
    ));

    assert_eq!(outcome.set_aside, 1);
    assert_eq!(not_sent(&store), vec![(1, "c1".to_owned())]);
    assert!(!recorded_unanswered(&store));
    assert_eq!(relay.held(), Vec::new());
}

/// A send whose answer is lost may have reached the relay, so the comment is
/// never called unsent, and goes once when the share takes Comments again.
#[test]
fn a_comment_whose_answer_is_lost_stays_quiet_and_reaches_the_owner_once() {
    let (_scratch, mut store) = received_canvas();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-plan", "c1", 2_000);

    let lost = run_request(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |_| Some(Ok(())),
    );
    assert!(
        matches!(lost, Err(RuntimeError::Relay(RelayError::Partitioned))),
        "{lost:?}"
    );
    assert!(recorded_unanswered(&store));

    let at_view = pushed(run_request(
        &mut store,
        push_at(ShareAccess::View),
        &mut relay,
        |_| panic!("a share at View sends nothing"),
    ));
    assert_eq!(at_view.set_aside, 0);
    let refused_at_view = run_request(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |_| Some(Err(RelayError::ShareReadOnly)),
    );
    assert_eq!(pushed(refused_at_view).set_aside, 0);
    assert_eq!(not_sent(&store), Vec::new());
    assert!(recorded_unanswered(&store));

    comment_on(&mut store, "t-plan", "c2", 3_000);
    let at_comment = pushed(run_request(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |_| None,
    ));
    assert_eq!(at_comment.set_aside, 0);
    assert_eq!(not_sent(&store), Vec::new());
    assert!(!recorded_unanswered(&store));
    assert_eq!(
        relay.held(),
        vec![(0, "c1".to_owned()), (1, "c2".to_owned())]
    );
}

/// A request that ends while its send is in flight leaves no memory of it:
/// the relay may hold that send, so a later refusal never calls it unsent.
#[test]
fn a_comment_in_flight_when_its_request_ends_is_never_called_unsent() {
    let (_scratch, mut store) = received_canvas();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-plan", "c1", 2_000);

    run_request_lost_in_flight(&mut store, &mut relay);
    let refused_at_view = run_request(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |_| Some(Err(RelayError::ShareReadOnly)),
    );

    assert_eq!(pushed(refused_at_view).set_aside, 0);
    assert_eq!(not_sent(&store), Vec::new());
    assert!(recorded_unanswered(&store));
    let at_comment = pushed(run_request(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |_| None,
    ));
    assert_eq!(at_comment.pushed, 0, "the relay held it already");
    assert!(!recorded_unanswered(&store));
    assert_eq!(relay.held(), vec![(0, "c1".to_owned())]);
}

/// The relay refuses a batch whole for one comment it won't take. Each then
/// goes alone, the refused one is set aside, and the next takes its place.
#[test]
fn a_comment_the_relay_refuses_alone_is_set_aside_and_the_rest_go() {
    let (_scratch, mut store) = received_canvas();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-spec", "c1", 2_000);
    comment_on(&mut store, "t-plan", "c2", 3_000);

    let outcome = pushed(run_request(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |push| {
            push.ops
                .iter()
                .any(|op| op.payload["threadId"] == "t-spec")
                .then_some(Err(RelayError::ShareOperationRejected))
        },
    ));

    assert_eq!(outcome.pushed, 1);
    assert_eq!(refused(&store), vec![(1, "c1".to_owned())]);
    assert_eq!(not_sent(&store), Vec::new());
    assert!(!recorded_unanswered(&store));
    assert_eq!(relay.held(), vec![(0, "c2".to_owned())]);
    assert_eq!(
        relay.sends,
        vec![
            vec!["c1".to_owned(), "c2".to_owned()],
            vec!["c1".to_owned()],
            vec!["c2".to_owned()],
        ]
    );
}

/// The share went to View while the comments went one at a time: the relay
/// stored none of the rest, so each is not sent.
#[test]
fn comments_going_one_at_a_time_when_the_share_goes_to_view_are_not_sent() {
    let (_scratch, mut store) = received_canvas();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-plan", "c1", 2_000);
    comment_on(&mut store, "t-spec", "c2", 3_000);
    comment_on(&mut store, "t-plan", "c3", 4_000);

    let outcome = pushed(run_request(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |push| match push.ops.as_slice() {
            [_, _, _] => Some(Err(RelayError::ShareOperationRejected)),
            [only] if only.payload["messageId"] == "c1" => None,
            _ => Some(Err(RelayError::ShareReadOnly)),
        },
    ));

    assert_eq!(outcome.set_aside, 2);
    assert_eq!(
        not_sent(&store),
        vec![(2, "c2".to_owned()), (3, "c3".to_owned())]
    );
    assert!(!recorded_unanswered(&store));
    assert_eq!(relay.held(), vec![(0, "c1".to_owned())]);
}

/// The file was renamed while the send was in flight, so the next run sends
/// its thread under the new path. The first send's answer went unread and
/// the relay may hold that send, so a refusal now never calls it unsent.
#[test]
fn a_thread_renamed_while_its_answer_waits_is_never_called_unsent() {
    let (_scratch, mut store) = received_canvas();
    let mut relay = Relay::default();
    start_thread_on_plan(&mut store, "t-new", 2_000);
    let mut sends = 0;

    let outcome = pushed(run_request_between(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |_| {
            sends += 1;
            Some(if sends == 1 {
                Ok(())
            } else {
                Err(RelayError::ShareReadOnly)
            })
        },
        |store, _| rename_plan(store),
    ));

    assert_eq!(outcome.set_aside, 0);
    assert_eq!(not_sent(&store), Vec::new());
    assert!(recorded_unanswered(&store));
    assert_eq!(relay.held(), vec![(0, "t-new".to_owned())]);
    assert_eq!(relay.log[0].payload["linkedPath"], "canvas-1/Plan.md");
    assert_eq!(relay.sends.len(), 2, "{:?}", relay.sends);
}

/// As above, while the ops go one at a time: the thread went alone, its
/// answer was lost, and the file was renamed before the next run read it.
#[test]
fn a_thread_renamed_while_it_goes_alone_is_never_called_unsent() {
    let (_scratch, mut store) = received_canvas();
    let mut relay = Relay::default();
    start_thread_on_plan(&mut store, "t-new", 2_000);
    comment_on(&mut store, "t-spec", "c1", 3_000);
    let mut sends = 0;

    let outcome = pushed(run_request_between(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |_| {
            sends += 1;
            Some(match sends {
                1 => Err(RelayError::ShareOperationRejected),
                2 => Ok(()),
                _ => Err(RelayError::ShareReadOnly),
            })
        },
        |store, sends| {
            if sends == 2 {
                rename_plan(store);
            }
        },
    ));

    assert_eq!(outcome.set_aside, 0);
    assert_eq!(not_sent(&store), Vec::new());
    assert!(recorded_unanswered(&store));
    assert_eq!(relay.held(), vec![(0, "t-new".to_owned())]);
    assert_eq!(relay.log[0].payload["linkedPath"], "canvas-1/Plan.md");
}

/// Another push set a later comment aside at View while this one's answer
/// waited. Putting the push back before this comment would send that one
/// too, which Notices says was not sent, so this one stays quiet instead.
#[test]
fn a_comment_set_aside_while_an_earlier_answer_waits_is_never_sent() {
    let (_scratch, mut store) = received_canvas();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-plan", "c1", 2_000);

    let refused = run_request_between(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |_| Some(Err(RelayError::DiscussionRateLimited)),
        |store, _| {
            comment_on(store, "t-plan", "c2", 3_000);
            let at_view = pushed(run_request(
                store,
                push_at(ShareAccess::View),
                &mut Relay::default(),
                |_| panic!("a share at View sends nothing"),
            ));
            assert_eq!(at_view.set_aside, 1);
        },
    );

    assert!(
        matches!(
            refused,
            Err(RuntimeError::Relay(RelayError::DiscussionRateLimited))
        ),
        "{refused:?}"
    );
    assert_eq!(not_sent(&store), vec![(2, "c2".to_owned())]);
    assert!(recorded_unanswered(&store));
    pushed(run_request(
        &mut store,
        push_at(ShareAccess::Comment),
        &mut relay,
        |_| None,
    ));
    assert!(!recorded_unanswered(&store));
    assert_eq!(relay.held(), vec![(0, "c1".to_owned())]);
    assert_eq!(not_sent(&store), vec![(2, "c2".to_owned())]);
}

/// A received canvas's Room with two threads, one the relay refuses posts in.
fn room() -> (dohc_engine_testkit::ScratchDir, EngineStore) {
    let (scratch, mut store) = received_canvas();
    store
        .write_with(&NoFaults, |tx| {
            tx.execute_batch(
                "INSERT INTO chat_channels \
                 (workspace_id,channel_id,name,slug,kind,created_at_ms,updated_at_ms) \
                 VALUES ('ws','room','Room','room','channel',1,1); \
                 INSERT INTO chat_channel_wire_ids (workspace_id,wire_id,channel_id) \
                 VALUES ('ws','room-wire','room'); \
                 INSERT INTO chat_threads \
                 (workspace_id,thread_id,title,created_at_ms,updated_at_ms,channel_id) \
                 VALUES ('ws','t-room','',1,1,'room'),('ws','t-refused','',1,1,'room');",
            )
            .map_err(dohc_engine_storage::StorageError::corrupt_public)
        })
        .expect("Room fixture");
    (scratch, store)
}

fn push_room(withhold: bool, posts: &[&str]) -> RelayOperation {
    push_room_as(dohc_engine_sync::RoomPushMode::Send, withhold, posts)
}

fn push_room_as(
    mode: dohc_engine_sync::RoomPushMode,
    withhold: bool,
    posts: &[&str],
) -> RelayOperation {
    RelayOperation::PushSharedChannel {
        workspace_id: "ws".to_owned(),
        share_id: SHARE.to_owned(),
        channel_wire_id: "room-wire".to_owned(),
        push: dohc_engine_sync::SharedChannelPush::Room { mode, withhold },
        posts: posts.iter().map(|post| (*post).to_owned()).collect(),
    }
}

fn post_states(outcome: &SharedChannelPushOutcome) -> Vec<(&str, SharedPostState)> {
    outcome
        .posts
        .iter()
        .map(|post| (post.message_id.as_str(), post.state))
        .collect()
}

/// A Room post whose answer is lost may be with the owner already, so a
/// withhold leaves it waiting, and it goes once when the Room takes posts.
#[test]
fn a_room_post_whose_answer_is_lost_is_never_withheld_and_reaches_the_owner_once() {
    let (_scratch, mut store) = room();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-room", "r1", 2_000);

    let lost = pushed(run_request(
        &mut store,
        push_room(false, &[]),
        &mut relay,
        |_| Some(Ok(())),
    ));
    assert_eq!(lost.failed, Some(RelayError::Partitioned));
    assert!(recorded_unanswered(&store));

    let withheld = pushed(run_request(
        &mut store,
        push_room(true, &["r1"]),
        &mut relay,
        |_| panic!("a withhold sends nothing"),
    ));
    assert_eq!(withheld.set_aside, 0);
    assert_eq!(
        post_states(&withheld),
        [("r1", SharedPostState::Unanswered)]
    );
    assert_eq!(refusals(&store, SHARE_CHAT_WITHHELD), Vec::new());

    comment_on(&mut store, "t-room", "r2", 3_000);
    let again = pushed(run_request(
        &mut store,
        push_room(false, &["r1", "r2"]),
        &mut relay,
        |_| None,
    ));
    assert_eq!(
        post_states(&again),
        [("r1", SharedPostState::Sent), ("r2", SharedPostState::Sent)]
    );
    assert!(!recorded_unanswered(&store));
    assert_eq!(
        relay.held(),
        vec![(0, "r1".to_owned()), (1, "r2".to_owned())]
    );
}

/// A request's runs each start again from what this device keeps. What the
/// relay did with each post in an earlier run still reaches the answer, as
/// does a post saved while the first send was out.
#[test]
fn a_room_push_reports_each_post_across_its_runs() {
    let (_scratch, mut store) = room();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-refused", "r1", 2_000);
    comment_on(&mut store, "t-room", "r2", 2_100);

    let outcome = pushed(run_request_between(
        &mut store,
        push_room(false, &["r1", "r2", "r3"]),
        &mut relay,
        |push| {
            push.ops
                .iter()
                .any(|op| op.payload["threadId"] == "t-refused")
                .then_some(Err(RelayError::ShareOperationRejected))
        },
        |store, sends| {
            if sends == 1 {
                comment_on(store, "t-room", "r3", 2_200);
            }
        },
    ));

    assert_eq!(
        post_states(&outcome),
        [
            ("r1", SharedPostState::Refused),
            ("r2", SharedPostState::Sent),
            ("r3", SharedPostState::Sent)
        ]
    );
    assert_eq!(outcome.pushed, 2);
    assert_eq!(refused(&store), vec![(1, "r1".to_owned())]);
    assert_eq!(
        relay.held(),
        vec![(0, "r2".to_owned()), (1, "r3".to_owned())]
    );
}

/// A send that fails after an earlier post was refused loses nothing: the
/// next push still says the refused post was refused.
#[test]
fn a_room_post_refused_before_a_failed_send_is_still_named() {
    let (_scratch, mut store) = room();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-refused", "r1", 2_000);
    comment_on(&mut store, "t-room", "r2", 2_100);

    let failed = run_request(
        &mut store,
        push_room(false, &["r1", "r2"]),
        &mut relay,
        |push| match push.ops.as_slice() {
            [_, _] => Some(Err(RelayError::ShareOperationRejected)),
            [only] if only.payload["messageId"] == "r1" => {
                Some(Err(RelayError::ShareOperationRejected))
            }
            _ => Some(Err(RelayError::Unauthorized)),
        },
    );
    assert_eq!(pushed(failed).failed, Some(RelayError::Unauthorized));
    let next = pushed(run_request(
        &mut store,
        push_room(false, &["r1", "r2"]),
        &mut relay,
        |_| None,
    ));
    assert_eq!(
        post_states(&next),
        [
            ("r1", SharedPostState::Refused),
            ("r2", SharedPostState::Sent)
        ]
    );
}

/// One push sends three Room posts that go one at a time: the relay takes
/// the first, refuses the second, and loses its answer to the third. The
/// failed request still says where each one stands, and what it sent and set
/// aside in earlier runs.
#[test]
fn a_room_push_that_fails_part_way_says_where_each_post_stands() {
    let (_scratch, mut store) = room();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-room", "r1", 2_000);
    comment_on(&mut store, "t-refused", "r2", 2_100);
    comment_on(&mut store, "t-room", "r3", 2_200);

    let outcome = pushed(run_request(
        &mut store,
        push_room(false, &["r1", "r2", "r3"]),
        &mut relay,
        |push| match push.ops.as_slice() {
            [_, _, _] => Some(Err(RelayError::ShareOperationRejected)),
            [only] if only.payload["messageId"] == "r2" => {
                Some(Err(RelayError::ShareOperationRejected))
            }
            [only] if only.payload["messageId"] == "r3" => Some(Ok(())),
            _ => None,
        },
    ));

    assert_eq!(outcome.failed, Some(RelayError::Partitioned));
    assert_eq!(
        post_states(&outcome),
        [
            ("r1", SharedPostState::Sent),
            ("r2", SharedPostState::Refused),
            ("r3", SharedPostState::Unanswered)
        ]
    );
    assert_eq!((outcome.pushed, outcome.set_aside), (1, 1));
}

/// A reaction after a post whose send failed reaches the engine's hold
/// through the runtime, and sends nothing.
#[test]
fn a_reaction_waits_behind_an_older_post_through_the_runtime() {
    let (_scratch, mut store) = room();
    let mut relay = Relay::default();
    comment_on(&mut store, "t-room", "r1", 2_000);
    let _ = run_request(&mut store, push_room(false, &[]), &mut relay, |_| {
        Some(Err(RelayError::Unauthorized))
    });
    journal_local_replication_op(
        &mut store,
        "ws",
        "local",
        "epoch-1",
        "stream-1",
        "chat.reaction.set",
        &json!({"threadId": "t-room", "messageId": "m-owner", "emoji": "👍"}),
        2_100,
        &NoFaults,
    )
    .expect("journal a reaction");

    let held = pushed(run_request(
        &mut store,
        push_room_as(
            dohc_engine_sync::RoomPushMode::UnlessPostsWait,
            false,
            &["r1"],
        ),
        &mut relay,
        |_| panic!("a reaction behind an unsent post sends nothing"),
    ));
    assert_eq!(post_states(&held), [("r1", SharedPostState::Unsent)]);
}

/// The way to the relay may take less at once than dohc's relay does. The
/// comments then go one at a time, on their first send and on a resend.
#[test]
fn comments_refused_together_as_too_large_go_one_at_a_time() {
    for unanswered in [false, true] {
        let (_scratch, mut store) = received_canvas();
        let mut relay = Relay::default();
        for (index, message) in ["c1", "c2", "c3"].into_iter().enumerate() {
            comment_on(&mut store, "t-plan", message, 2_000 + index as i64);
        }
        if unanswered {
            let lost = run_request(
                &mut store,
                push_at(ShareAccess::Comment),
                &mut relay,
                |_| Some(Err(RelayError::Partitioned)),
            );
            assert!(lost.is_err());
            assert!(recorded_unanswered(&store));
        }
        let outcome = pushed(run_request(
            &mut store,
            push_at(ShareAccess::Comment),
            &mut relay,
            |push| (push.ops.len() > 1).then_some(Err(RelayError::PayloadTooLarge)),
        ));
        assert_eq!((outcome.pushed, outcome.set_aside), (3, 0));
        assert_eq!(
            relay.held(),
            [
                (0, "c1".to_owned()),
                (1, "c2".to_owned()),
                (2, "c3".to_owned())
            ]
        );
        assert!(!recorded_unanswered(&store));
    }
}
