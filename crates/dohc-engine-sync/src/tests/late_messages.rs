//! A message that reaches a copy after newer ones were read is unread for
//! whoever has not seen it.

use super::chat::{
    DELETE_ORIGIN, account_thread_mark, imported_chat_fixture, message_delete, seed_owner_account,
    thread_read_op,
};
use super::*;
use dohc_engine_domain::chats::{AgentReader, MarkAccountThreadRead, MarkThreadRead};

const THREAD: &str = "thread-imported";

fn post(origin: &str, seq: i64, id: &str, at_ms: i64) -> ReplicationEnvelope {
    envelope(
        origin,
        seq,
        "chat.message.append",
        json!({
            "messageId": id,
            "threadId": THREAD,
            "authorKind": "human",
            "authorDisplayName": "Ana",
            "authorUserId": "ana",
            "body": format!("@nova {id}"),
            "createdAtMs": at_ms
        }),
    )
}

/// A read record that names the late messages it covers.
fn read(origin: &str, seq: i64, up_to: (i64, &str), late: &[&str]) -> ReplicationEnvelope {
    let mut op = thread_read_op(origin, seq, THREAD, up_to.0, up_to.1);
    op.payload["lateMessageIds"] = json!(late);
    op
}

fn apply(engine: &mut EngineStore, ops: impl IntoIterator<Item = ReplicationEnvelope>) {
    for op in ops {
        let applied = apply_chat_envelope(engine, &op, &NoFaults).expect("applies");
        assert!(
            matches!(applied.primary, ApplyDisposition::Applied(_)),
            "{applied:?}"
        );
    }
}

/// One pulled page in relay order. Each record carries the time it was made,
/// which is the order the page applies in.
fn pull(engine: &mut EngineStore, ops: Vec<(i64, ReplicationEnvelope)>) {
    let ops: Vec<_> = ops
        .into_iter()
        .map(|(made_at_ms, mut op)| {
            op.recorded_at_ms = made_at_ms;
            op
        })
        .collect();
    let cursor = i64::try_from(ops.len()).unwrap();
    let relay = PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops,
            next_cursor: cursor,
            has_more: false,
        },
    )]);
    let client = RelaySyncClient::new(relay);
    let page = client.fetch_pull(engine, "ws", &NoFaults).unwrap();
    let outcome = client
        .apply_pull(
            engine,
            &mut Default::default(),
            "ws",
            &page,
            &NoFaults,
            &NoLiveLeases,
            2_000,
        )
        .unwrap();
    assert!(
        matches!(outcome, SyncPassOutcome::Complete { .. }),
        "{outcome:?}"
    );
}

/// The unread count and the arrival place of the earliest unread message.
fn unread(engine: &mut EngineStore) -> (i64, i64) {
    let store = LinkedChatStore::new(engine);
    let count = store
        .list_channels("ws")
        .expect("channels")
        .into_iter()
        .find(|summary| summary.channel.channel_id == "channel-imported")
        .expect("the Group")
        .unread_count;
    let place = store.read_state("ws", THREAD).expect("read state");
    (count, place.last_read_sequence)
}

/// The owner's copy, with the opening message and `newer` read.
fn read_through_newer() -> (ScratchDir, EngineStore) {
    let (scratch, _path, mut engine) = open_store();
    seed_owner_account(&mut engine, "owner");
    imported_chat_fixture(&mut engine, "peer");
    apply(
        &mut engine,
        [
            post("ana-phone", 0, "newer", 2_000),
            read("my-laptop", 0, (2_000, "newer"), &[]),
        ],
    );
    assert_eq!(unread(&mut engine), (0, 2));
    (scratch, engine)
}

fn mark_here(engine: &mut EngineStore, count: i64, signed_in: bool, now_ms: i64) {
    LinkedChatStore::new(engine)
        .mark_thread_read(
            &MarkThreadRead {
                workspace_id: "ws".to_owned(),
                thread_id: THREAD.to_owned(),
                up_to_sequence: count,
                expected_revision: None,
                replication_owner_user_id: signed_in.then(|| "owner".to_owned()),
                now_ms,
            },
            &NoFaults,
        )
        .expect("mark");
}

/// Each read record this copy wrote: the message it names and the late ones.
fn records(engine: &EngineStore) -> Vec<(String, Vec<String>)> {
    engine
        .read_with(|conn| {
            conn.prepare(
                "SELECT payload_json FROM replication_log \
                 WHERE op_kind = 'chat.thread.read.set' AND imported = 0 ORDER BY origin_seq",
            )?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()
        })
        .expect("read records")
        .iter()
        .map(|payload| {
            let payload: serde_json::Value = serde_json::from_str(payload).unwrap();
            let late = payload["lateMessageIds"].as_array().expect("late ids");
            (
                payload["lastReadMessageId"].as_str().unwrap().to_owned(),
                late.iter()
                    .map(|id| id.as_str().unwrap().to_owned())
                    .collect(),
            )
        })
        .collect()
}

/// Written offline, or on a computer whose clock is behind.
#[test]
fn a_message_that_arrives_late_is_unread_for_the_person() {
    let (_scratch, mut engine) = read_through_newer();
    apply(&mut engine, [post("ana-laptop", 0, "late", 1_000)]);
    assert_eq!(unread(&mut engine), (1, 2));
}

/// A message dated by a clock that is ahead moves the mark past every
/// ordinary message that follows it.
#[test]
fn messages_after_one_from_a_clock_ahead_are_unread() {
    let (_scratch, mut engine) = read_through_newer();
    apply(
        &mut engine,
        [
            post("fast-clock", 0, "ahead", 9_000_000),
            read("my-laptop", 1, (9_000_000, "ahead"), &[]),
            post("ana-phone", 1, "after-1", 3_000),
            post("ana-phone", 2, "after-2", 4_000),
        ],
    );
    assert_eq!(unread(&mut engine), (2, 3));
}

#[test]
fn your_own_late_message_is_read() {
    let (_scratch, mut engine) = read_through_newer();
    let mut own = post("my-phone", 0, "own", 1_000);
    own.payload["authorUserId"] = json!("owner");
    apply(&mut engine, [own]);
    assert_eq!(unread(&mut engine), (0, 3));
}

#[test]
fn opening_the_thread_reads_its_late_messages_on_every_copy() {
    let (_scratch, mut engine) = read_through_newer();
    apply(&mut engine, [post("ana-laptop", 0, "late", 1_000)]);
    mark_here(&mut engine, 2, true, 5_000);
    assert_eq!(unread(&mut engine), (1, 2), "the late one was not listed");
    mark_here(&mut engine, 3, true, 5_001);
    assert_eq!(unread(&mut engine), (0, 3));
    assert_eq!(
        records(&engine),
        [("newer".to_owned(), vec!["late".to_owned()])]
    );
    mark_here(&mut engine, 3, true, 5_002);
    assert_eq!(records(&engine).len(), 1, "a repeat writes nothing");

    let (_other_scratch, mut other) = read_through_newer();
    apply(
        &mut other,
        [
            post("ana-laptop", 0, "late", 1_000),
            read("my-desktop", 0, (2_000, "newer"), &["late"]),
        ],
    );
    assert_eq!(unread(&mut other), (0, 3));
}

/// A phone's mark names a message, and shows every message up to it by time.
#[test]
fn a_phone_mark_reads_the_late_messages_before_it() {
    let (_scratch, mut engine) = read_through_newer();
    apply(&mut engine, [post("ana-laptop", 0, "late", 1_000)]);
    LinkedChatStore::new(&mut engine)
        .mark_account_thread_read(
            &MarkAccountThreadRead {
                workspace_id: "ws".to_owned(),
                thread_id: THREAD.to_owned(),
                message_id: "newer".to_owned(),
                replication_owner_user_id: Some("owner".to_owned()),
                now_ms: 5_000,
            },
            &NoFaults,
        )
        .expect("the phone's mark");
    assert_eq!(unread(&mut engine).0, 0);
    assert_eq!(
        records(&engine),
        [("newer".to_owned(), vec!["late".to_owned()])]
    );
}

/// Late messages are read one by one, and a mark behind this copy's own still
/// reads the ones it names.
#[test]
fn crossing_reads_clear_only_what_each_names() {
    let (_scratch, mut engine) = read_through_newer();
    apply(
        &mut engine,
        [
            post("ana-laptop", 0, "late-1", 1_000),
            post("ana-laptop", 1, "late-2", 1_500),
            read("my-desktop", 0, (20, "message-imported"), &["late-1"]),
        ],
    );
    assert_eq!(unread(&mut engine), (1, 2 + 1));
    apply(
        &mut engine,
        [
            post("ana-phone", 1, "newest", 3_000),
            read("my-desktop", 1, (3_000, "newest"), &[]),
        ],
    );
    assert_eq!(
        unread(&mut engine).0,
        1,
        "a newer mark from a copy without the late one leaves it unread"
    );
}

/// The person posts from a copy while a late message waits. Posting shows
/// them nothing, there or on their other copies.
#[test]
fn posting_leaves_a_late_message_unread() {
    let (_scratch, mut engine) = read_through_newer();
    apply(&mut engine, [post("ana-laptop", 0, "late", 1_000)]);
    LinkedChatStore::new(&mut engine)
        .send_message(
            &SendMessage {
                automation: None,
                workspace_id: "ws".to_owned(),
                thread_id: THREAD.to_owned(),
                message_id: "mine".to_owned(),
                author_kind: ChatActorKind::Human,
                author_display_name: "Me".to_owned(),
                author_owner_display_name: None,
                author_user_id: Some("owner".to_owned()),
                parent_message_id: None,
                origin: None,
                body: "Hello".to_owned(),
                needs_decision: false,
                options: Vec::new(),
                option_details: Vec::new(),
                attachments: Vec::new(),
                author_agent_id: None,
                author_reported: None,
                work: None,
                wake_agent_ids: Vec::new(),
                now_ms: 5_000,
                request_id: None,
            },
            &NoFaults,
        )
        .expect("post");
    assert_eq!(unread(&mut engine), (1, 2));
    assert_eq!(records(&engine), [("mine".to_owned(), Vec::new())]);
}

/// Signed out, a read stays on this copy until a mark that may publish.
#[test]
fn a_late_message_read_while_signed_out_is_named_once_signed_in() {
    let (_scratch, mut engine) = read_through_newer();
    apply(&mut engine, [post("ana-laptop", 0, "late", 1_000)]);
    mark_here(&mut engine, 3, false, 5_000);
    assert_eq!(unread(&mut engine), (0, 3));
    assert!(records(&engine).is_empty());
    mark_here(&mut engine, 3, true, 5_001);
    assert_eq!(
        records(&engine),
        [("newer".to_owned(), vec!["late".to_owned()])]
    );
}

#[test]
fn a_read_of_many_late_messages_writes_several_records() {
    let (_scratch, mut engine) = read_through_newer();
    apply(
        &mut engine,
        (0..150).map(|n| post("ana-laptop", n, &format!("late-{n:03}"), 1_000 + n)),
    );
    assert_eq!(unread(&mut engine), (150, 2));
    mark_here(&mut engine, 152, true, 5_000);
    assert_eq!(unread(&mut engine), (0, 152));
    let named: Vec<usize> = records(&engine).iter().map(|(_, ids)| ids.len()).collect();
    assert_eq!(named, [100, 50]);
}

/// A dohc from before this kept no late messages, and shows them read. Its
/// newer mark does the same here until a dohc that keeps them marks again.
#[test]
fn an_older_dohcs_mark_reads_late_messages_as_it_shows_them() {
    let (_scratch, mut engine) = read_through_newer();
    apply(
        &mut engine,
        [
            post("ana-laptop", 0, "late-1", 1_000),
            thread_read_op("old-desktop", 0, THREAD, 2_000, "newer"),
        ],
    );
    assert_eq!(
        unread(&mut engine).0,
        1,
        "a mark at the same place reads none"
    );
    apply(
        &mut engine,
        [
            post("ana-phone", 1, "newest", 3_000),
            thread_read_op("old-desktop", 1, THREAD, 3_000, "newest"),
            post("ana-laptop", 1, "late-2", 1_500),
        ],
    );
    assert_eq!(unread(&mut engine), (0, 5));
    mark_here(&mut engine, 5, true, 5_000);
    assert_eq!(records(&engine), [("newest".to_owned(), Vec::new())]);
    apply(&mut engine, [post("ana-laptop", 2, "late-3", 1_600)]);
    assert_eq!(unread(&mut engine), (1, 5));
}

/// Two copies read to the same place, one of them an older dohc. Whichever
/// record comes first, a later arrival is late.
#[test]
fn marks_at_one_place_keep_late_messages_when_either_does() {
    let newer = || post("ana-phone", 0, "newer", 2_000);
    // Its later time makes the older dohc's record win the tie.
    let old = || {
        let mut op = thread_read_op("old-desktop", 0, THREAD, 2_000, "newer");
        op.payload["atMs"] = json!(200);
        op
    };
    let new = || read("my-laptop", 0, (2_000, "newer"), &[]);
    for marks in [[old(), new()], [new(), old()]] {
        let (_scratch, _path, mut engine) = open_store();
        seed_owner_account(&mut engine, "owner");
        imported_chat_fixture(&mut engine, "peer");
        apply(&mut engine, [newer()]);
        apply(&mut engine, marks);
        apply(&mut engine, [post("ana-laptop", 0, "late", 1_000)]);
        assert_eq!(unread(&mut engine), (1, 2));
    }
}

/// A copy that reads the log for the first time shows nothing old as unread,
/// whichever order the page applies in.
#[test]
fn a_page_tells_a_read_message_from_a_late_one_by_the_relays_order() {
    for (seen_made_at, late_made_at) in [(100, 200), (400, 400)] {
        let (_scratch, _path, mut engine) = open_store();
        seed_identity(&mut engine);
        seed_owner_account(&mut engine, "owner");
        imported_chat_fixture(&mut engine, "peer");
        pull(
            &mut engine,
            vec![
                (seen_made_at, post("ana-laptop", 0, "seen", 1_000)),
                (150, post("ana-phone", 0, "newer", 2_000)),
                (300, read("my-laptop", 0, (2_000, "newer"), &[])),
                (late_made_at, post("cy-laptop", 0, "late", 1_200)),
            ],
        );
        assert_eq!(
            unread(&mut engine).0,
            1,
            "made at {seen_made_at} and {late_made_at}"
        );
        apply(
            &mut engine,
            [read("my-laptop", 1, (2_000, "newer"), &["late"])],
        );
        assert_eq!(unread(&mut engine).0, 0, "only the late one was unread");
    }
}

/// Over two pages, the same messages come out the same.
#[test]
fn a_late_message_on_a_later_page_is_unread() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    seed_owner_account(&mut engine, "owner");
    imported_chat_fixture(&mut engine, "peer");
    pull(
        &mut engine,
        vec![
            (100, post("ana-laptop", 0, "seen", 1_000)),
            (150, post("ana-phone", 0, "newer", 2_000)),
            (300, read("my-laptop", 0, (2_000, "newer"), &[])),
        ],
    );
    assert_eq!(unread(&mut engine), (0, 3));
    apply(&mut engine, [post("cy-laptop", 0, "late", 1_200)]);
    assert_eq!(unread(&mut engine), (1, 3));
}

/// A read can come before the late message it names. It waits for it.
#[test]
fn a_read_that_names_a_message_not_here_yet_waits_for_it() {
    let (_scratch, mut engine) = read_through_newer();
    apply(
        &mut engine,
        [
            read("my-desktop", 0, (2_000, "newer"), &["late"]),
            post("ana-laptop", 0, "late", 1_000),
        ],
    );
    assert_eq!(unread(&mut engine), (0, 3));
}

#[test]
fn a_deleted_late_message_is_not_unread() {
    let (_scratch, mut engine) = read_through_newer();
    apply(
        &mut engine,
        [
            post("ana-laptop", 0, "late", 1_000),
            envelope(
                DELETE_ORIGIN,
                0,
                "chat.message.delete",
                message_delete("late", THREAD),
            ),
        ],
    );
    assert_eq!(unread(&mut engine).0, 0);
}

#[test]
fn a_record_that_names_too_many_late_messages_is_refused() {
    let (_scratch, mut engine) = read_through_newer();
    let ids: Vec<String> = (0..101).map(|n| format!("late-{n}")).collect();
    let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
    assert_invalid_refusal!(apply_chat_envelope(
        &mut engine,
        &read("my-desktop", 0, (3_000, "newest"), &ids),
        &NoFaults
    ));
    assert_eq!(
        account_thread_mark(&engine, THREAD),
        Some((2_000, "newer".to_owned()))
    );
}

fn nova() -> AgentReader {
    AgentReader::Connected {
        agent_id: "nova".to_owned(),
        handle: "nova".to_owned(),
        requesters: vec!["ana".to_owned()],
        unattributed_counts: false,
    }
}

fn requests(engine: &mut EngineStore) -> Vec<String> {
    LinkedChatStore::new(engine)
        .list_agent_unread_requests("ws", &nova(), None, 10)
        .expect("requests")
        .into_iter()
        .map(|request| request.message_id)
        .collect()
}

fn agent_marks(engine: &mut EngineStore, up_to: (i64, &str), last_arrived: Option<&str>) {
    LinkedChatStore::new(engine)
        .mark_thread_read_by_agent(
            "ws",
            &nova(),
            THREAD,
            up_to.0,
            up_to.1,
            last_arrived,
            None,
            5_000,
            &NoFaults,
        )
        .expect("the agent's mark");
}

/// An agent's copy, with `newer` handed to the agent.
fn agent_read_newer() -> (ScratchDir, EngineStore) {
    let (scratch, _path, mut engine) = open_store();
    imported_chat_fixture(&mut engine, "peer");
    apply(&mut engine, [post("ana-phone", 0, "newer", 2_000)]);
    assert_eq!(requests(&mut engine), ["newer"]);
    agent_marks(&mut engine, (2_000, "newer"), None);
    assert!(requests(&mut engine).is_empty());
    (scratch, engine)
}

#[test]
fn a_message_that_arrives_late_is_unread_for_the_agent() {
    let (_scratch, mut engine) = agent_read_newer();
    apply(
        &mut engine,
        [
            post("ana-laptop", 0, "late-1", 1_000),
            post("ana-laptop", 1, "late-2", 1_500),
        ],
    );
    assert_eq!(requests(&mut engine), ["late-1", "late-2"]);
    agent_marks(&mut engine, (1_000, "late-1"), None);
    assert_eq!(
        requests(&mut engine),
        ["late-2"],
        "each is handed over once"
    );
    // What a reply marks: the agent's own message, and nothing it was not shown.
    agent_marks(&mut engine, (2_500, "reply"), None);
    assert_eq!(requests(&mut engine), ["late-2"]);
    agent_marks(&mut engine, (2_000, "newer"), Some("late-2"));
    assert!(requests(&mut engine).is_empty(), "the thread showed it");
}

/// The late message arrives while a newer one is being handed over, so it is
/// already here when the agent's place moves past it.
#[test]
fn a_message_that_arrives_during_a_handover_stays_unread_for_the_agent() {
    let (_scratch, mut engine) = agent_read_newer();
    apply(
        &mut engine,
        [
            post("ana-phone", 1, "handed", 3_000),
            post("ana-laptop", 0, "late", 2_500),
        ],
    );
    assert_eq!(requests(&mut engine), ["late", "handed"]);
    agent_marks(&mut engine, (3_000, "handed"), None);
    assert_eq!(requests(&mut engine), ["late"]);
}

/// Showing the thread before the late one arrived does not read it.
#[test]
fn a_thread_shown_before_a_late_message_leaves_it_unread_for_the_agent() {
    let (_scratch, mut engine) = agent_read_newer();
    apply(
        &mut engine,
        [
            post("ana-phone", 1, "shown", 3_000),
            post("ana-laptop", 0, "late", 2_500),
        ],
    );
    agent_marks(&mut engine, (3_000, "shown"), Some("shown"));
    assert_eq!(requests(&mut engine), ["late"]);
}
