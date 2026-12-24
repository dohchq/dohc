//! A message that reaches a copy after newer ones were read is unread for
//! whoever has not seen it.

use super::chat::{
    DELETE_ORIGIN, account_thread_mark, imported_chat_fixture, message_delete, seed_owner_account,
    thread_read_op,
};
use super::ordinary_pull_progress::CrashAt;
use super::*;
use dohc_engine_domain::chats::{AgentReader, MarkAccountThreadRead, MarkThreadRead};

const THREAD: &str = "thread-imported";

pub(super) fn post(origin: &str, seq: i64, id: &str, at_ms: i64) -> ReplicationEnvelope {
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
pub(super) fn read(
    origin: &str,
    seq: i64,
    up_to: (i64, &str),
    late: &[&str],
) -> ReplicationEnvelope {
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

fn second_thread() -> ReplicationEnvelope {
    envelope(
        "ana-desktop",
        0,
        "chat.thread.create",
        json!({
            "threadId": "thread-2",
            "title": "Second thread",
            "createdAtMs": 900,
            "channelSlug": "imported",
            "channelWireId": "channel-imported"
        }),
    )
}

fn in_thread(mut op: ReplicationEnvelope) -> ReplicationEnvelope {
    op.payload["threadId"] = json!("thread-2");
    op
}

/// One pulled page in relay order. Each record carries the time it was made,
/// which is the order the page applies in.
fn pull(engine: &mut EngineStore, ops: Vec<(i64, ReplicationEnvelope)>) {
    let outcome = pull_with(engine, ops, &NoFaults).unwrap();
    assert!(
        matches!(outcome, SyncPassOutcome::Complete { .. }),
        "{outcome:?}"
    );
}

fn in_relay_order(ops: Vec<(i64, ReplicationEnvelope)>) -> Vec<ReplicationEnvelope> {
    (0..)
        .zip(ops)
        .map(|(relay_seq, (made_at_ms, mut op))| {
            op.relay_seq = Some(relay_seq);
            op.recorded_at_ms = made_at_ms;
            op
        })
        .collect()
}

fn pull_with(
    engine: &mut EngineStore,
    ops: Vec<(i64, ReplicationEnvelope)>,
    faults: &dyn dohc_engine_storage::FaultInjector,
) -> Result<SyncPassOutcome, RelayError> {
    let ops = in_relay_order(ops);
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
    client.apply_pull(
        engine,
        &mut Default::default(),
        "ws",
        &page,
        faults,
        &NoLiveLeases,
        2_000,
    )
}

/// The unread count and the arrival place of the earliest unread message.
pub(super) fn unread(engine: &mut EngineStore) -> (i64, i64) {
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

/// A copy whose thread holds only its opening message, which nobody read.
fn unread_thread() -> (ScratchDir, EngineStore) {
    let (scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    seed_owner_account(&mut engine, "owner");
    imported_chat_fixture(&mut engine, "peer");
    (scratch, engine)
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

/// The mark of a dohc from before this has no late messages to name. The first
/// read after the update writes one that does, so other copies keep them.
#[test]
fn a_mark_from_before_the_update_is_renewed_once() {
    let (_scratch, _path, mut engine) = open_store();
    seed_owner_account(&mut engine, "owner");
    imported_chat_fixture(&mut engine, "peer");
    apply(
        &mut engine,
        [
            post("ana-phone", 0, "newer", 2_000),
            thread_read_op("my-laptop", 0, THREAD, 2_000, "newer"),
        ],
    );
    engine
        .write_with(&NoFaults, |tx| {
            // What the update gives every stored mark.
            tx.execute(
                "UPDATE chat_account_thread_read_state SET keeps_late = 1",
                [],
            )
            .map_err(SyncError::persist)
        })
        .expect("the update");
    mark_here(&mut engine, 2, true, 5_000);
    mark_here(&mut engine, 2, true, 5_001);
    assert_eq!(records(&engine), [("newer".to_owned(), Vec::new())]);
}

/// A record this copy refused doesn't count as that renewal.
#[test]
fn a_refused_record_does_not_renew_a_mark() {
    let ids: Vec<String> = (0..101).map(|n| format!("late-{n}")).collect();
    let too_many: Vec<&str> = ids.iter().map(String::as_str).collect();
    let mut null_ids = read("my-desktop", 0, (2_000, "newer"), &[]);
    null_ids.payload["lateMessageIds"] = json!(null);
    for refused in [read("my-desktop", 0, (2_000, "newer"), &too_many), null_ids] {
        let (_scratch, mut engine) = unread_thread();
        apply(
            &mut engine,
            [
                post("ana-phone", 0, "newer", 2_000),
                thread_read_op("old-desktop", 0, THREAD, 2_000, "newer"),
            ],
        );
        assert_invalid_refusal!(apply_chat_envelope(&mut engine, &refused, &NoFaults));
        mark_here(&mut engine, 2, true, 5_000);
        assert_eq!(records(&engine), [("newer".to_owned(), Vec::new())]);
    }
}

/// Change the late messages a stored read record names to what an older dohc
/// would have taken, since it never looked at them.
fn store_late_ids(engine: &mut EngineStore, origin: &str, ids: &serde_json::Value) {
    engine
        .write_with(&NoFaults, |tx| {
            tx.execute(
                "UPDATE replication_log \
                 SET payload_json = json_set(payload_json, '$.lateMessageIds', json(?2)) \
                 WHERE origin_id = ?1 AND op_kind = 'chat.thread.read.set'",
                params![origin, ids.to_string()],
            )
            .map_err(SyncError::persist)
        })
        .expect("change the record");
}

fn malformed_late_ids() -> [serde_json::Value; 3] {
    let too_many: Vec<String> = (0..101).map(|n| format!("late-{n}")).collect();
    [json!([1]), json!([""]), json!(too_many)]
}

/// Nor does a record an older dohc applied that this one would refuse.
#[test]
fn a_malformed_record_an_older_dohc_applied_does_not_renew_a_mark() {
    for ids in malformed_late_ids() {
        let (_scratch, mut engine) = unread_thread();
        apply(
            &mut engine,
            [
                post("ana-phone", 0, "newer", 2_000),
                read("my-desktop", 0, (2_000, "newer"), &[]),
            ],
        );
        store_late_ids(&mut engine, "my-desktop", &ids);
        mark_here(&mut engine, 2, true, 5_000);
        assert_eq!(records(&engine), [("newer".to_owned(), Vec::new())]);
    }
}

/// An older dohc left a malformed record waiting for its message. After the
/// update it is refused, and chat goes on.
#[test]
fn a_malformed_record_that_waits_does_not_stop_later_messages() {
    for ids in malformed_late_ids() {
        let (_scratch, mut engine) = unread_thread();
        apply(
            &mut engine,
            [read("my-desktop", 0, (2_000, "newer"), &["late"])],
        );
        store_late_ids(&mut engine, "my-desktop", &ids);
        apply(
            &mut engine,
            [
                post("ana-phone", 0, "another", 1_500),
                post("ana-phone", 1, "newer", 2_000),
            ],
        );
        assert_eq!(account_thread_mark(&engine, THREAD), None);
        let waiting: i64 = engine
            .read_with(|conn| {
                conn.query_row("SELECT COUNT(*) FROM chat_pending_replication", [], |row| {
                    row.get(0)
                })
            })
            .unwrap();
        assert_eq!(waiting, 0);
    }
}

/// Signed out, reading to where an older dohc left the mark publishes nothing,
/// but from then on this copy keeps what arrives behind it.
#[test]
fn a_read_while_signed_out_keeps_later_arrivals_unread() {
    let (_scratch, mut engine) = unread_thread();
    apply(
        &mut engine,
        [
            post("ana-phone", 0, "newer", 2_000),
            thread_read_op("old-desktop", 0, THREAD, 2_000, "newer"),
        ],
    );
    mark_here(&mut engine, 2, false, 5_000);
    assert!(records(&engine).is_empty());
    apply(&mut engine, [post("ana-laptop", 0, "late", 1_000)]);
    assert_eq!(unread(&mut engine), (1, 2));
}

/// A thread where only a link holder posted. Reading a late message there
/// tells the person's other copies.
#[test]
fn a_late_message_from_a_link_is_read_on_every_copy() {
    let guest = |seq: i64, id: &str, at_ms: i64| {
        envelope(
            "relay:share-link:principal-1",
            seq,
            "chat.message.append",
            json!({
                "messageId": id,
                "threadId": THREAD,
                "authorKind": "link",
                "authorDisplayName": "Guest",
                "linkGrantId": "grant-1",
                "linkPrincipalId": "principal-1",
                "body": id,
                "createdAtMs": at_ms
            }),
        )
    };
    let (_scratch, _path, mut engine) = open_store();
    seed_owner_account(&mut engine, "owner");
    imported_chat_fixture(&mut engine, "peer");
    apply(
        &mut engine,
        [
            guest(0, "link-message:newer", 2_000),
            read("my-laptop", 0, (2_000, "link-message:newer"), &[]),
            guest(1, "link-message:late", 1_000),
        ],
    );
    assert_eq!(unread(&mut engine), (1, 2));
    mark_here(&mut engine, 3, true, 5_000);
    assert_eq!(unread(&mut engine), (0, 3));
    assert_eq!(
        records(&engine),
        [(
            "link-message:newer".to_owned(),
            vec!["link-message:late".to_owned()]
        )]
    );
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

/// A mark made by a clock behind the message it names applies first and waits
/// for it. The page's order still says which message came after the mark.
#[test]
fn a_page_whose_mark_waits_for_its_message_keeps_the_late_one_unread() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    seed_owner_account(&mut engine, "owner");
    imported_chat_fixture(&mut engine, "peer");
    pull(
        &mut engine,
        vec![
            (400, post("ana-phone", 0, "newer", 2_000)),
            (300, read("my-laptop", 0, (2_000, "newer"), &[])),
            (200, post("cy-laptop", 0, "late", 1_200)),
        ],
    );
    assert_eq!(unread(&mut engine).0, 1);
}

/// Every record of a thread waits when the thread's own record applies last.
#[test]
fn a_page_whose_thread_applies_last_tells_a_read_message_from_a_late_one() {
    let (_scratch, _path, mut engine) = open_store();
    seed_identity(&mut engine);
    seed_owner_account(&mut engine, "owner");
    imported_chat_fixture(&mut engine, "peer");
    apply(
        &mut engine,
        [read("my-laptop", 0, (20, "message-imported"), &[])],
    );
    assert_eq!(unread(&mut engine).0, 0);
    pull(
        &mut engine,
        vec![
            (900, second_thread()),
            (300, in_thread(post("ana-laptop", 0, "seen", 1_000))),
            (100, in_thread(post("ana-phone", 0, "newer", 2_000))),
            (200, in_thread(read("my-laptop", 1, (2_000, "newer"), &[]))),
            (400, in_thread(post("cy-laptop", 0, "late", 1_200))),
        ],
    );
    assert_eq!(unread(&mut engine).0, 1);
    apply(
        &mut engine,
        [in_thread(read("my-laptop", 2, (2_000, "newer"), &["late"]))],
    );
    assert_eq!(unread(&mut engine).0, 0, "only the late one was unread");
}

/// dohc stops after a page's mark applied and before an earlier message did.
/// The page applies again from its start, and the mark still read that one.
#[test]
fn a_page_that_stopped_partway_comes_out_the_same() {
    let page = || {
        vec![
            (400, post("ana-laptop", 0, "seen", 1_000)),
            (150, post("ana-phone", 0, "newer", 2_000)),
            (300, read("my-laptop", 1, (2_000, "newer"), &[])),
            (500, post("cy-laptop", 0, "late", 1_200)),
        ]
    };
    for applied in 0..=3 {
        let (_scratch, path, mut engine) = open_store();
        seed_identity(&mut engine);
        seed_owner_account(&mut engine, "owner");
        imported_chat_fixture(&mut engine, "peer");
        apply(
            &mut engine,
            [read("my-laptop", 0, (20, "message-imported"), &[])],
        );
        let stop = CrashAt {
            point: FaultPoint::SyncBeforeApplyCommit,
            nth: applied,
            seen: AtomicUsize::new(0),
        };
        assert!(pull_with(&mut engine, page(), &stop).is_err());
        drop(engine);
        let mut engine = EngineStore::open(&path, 3_000).unwrap();
        pull(&mut engine, page());
        assert_eq!(unread(&mut engine).0, 1, "stopped after {applied}");
        apply(
            &mut engine,
            [read("my-laptop", 2, (2_000, "newer"), &["late"])],
        );
        assert_eq!(unread(&mut engine).0, 0, "stopped after {applied}");
    }
}

/// A mark this copy refuses, or whose message never came, reads nothing.
#[test]
fn a_page_does_not_read_a_message_by_a_mark_that_does_not_apply() {
    let ids: Vec<String> = (0..101).map(|n| format!("late-{n}")).collect();
    let too_many: Vec<&str> = ids.iter().map(String::as_str).collect();
    let mut another = read("my-desktop", 0, (3_000, "newest"), &[]);
    another.payload["ownerPrivateAccountId"] = json!("someone-else");
    for mark in [
        read("my-desktop", 0, (3_000, "newest"), &too_many),
        read("my-desktop", 0, (2_500, "never-came"), &[]),
        read("relay:personal-agent:1", 0, (3_000, "newest"), &[]),
        read("relay:share-member:1", 0, (3_000, "newest"), &[]),
        read("service-host:1", 0, (3_000, "newest"), &[]),
        another,
    ] {
        let (_scratch, _path, mut engine) = open_store();
        seed_identity(&mut engine);
        seed_owner_account(&mut engine, "owner");
        imported_chat_fixture(&mut engine, "peer");
        apply(
            &mut engine,
            [
                post("ana-phone", 0, "newer", 2_000),
                read("my-laptop", 0, (2_000, "newer"), &[]),
            ],
        );
        pull(
            &mut engine,
            vec![
                (300, post("ana-laptop", 0, "late", 1_000)),
                (100, post("ana-phone", 1, "newest", 3_000)),
                (200, mark.clone()),
            ],
        );
        assert_eq!(unread(&mut engine).0, 2, "{mark:?}");
    }
}

/// A mark whose message this copy refuses waits for it, and has read nothing.
#[test]
fn a_page_does_not_read_a_message_by_a_mark_whose_message_is_refused() {
    let (_scratch, mut engine) = unread_thread();
    apply(
        &mut engine,
        [
            post("ana-phone", 0, "newer", 2_000),
            read("my-laptop", 0, (2_000, "newer"), &[]),
        ],
    );
    let mut refused = post("ana-phone", 1, "newest", 3_000);
    refused.payload["authorKind"] = json!("nobody");
    pull(
        &mut engine,
        vec![
            (300, post("ana-laptop", 0, "late", 1_000)),
            (100, refused),
            (200, read("my-desktop", 0, (3_000, "newest"), &[])),
        ],
    );
    assert_eq!(
        account_thread_mark(&engine, THREAD),
        Some((2_000, "newer".to_owned()))
    );
    assert_eq!(unread(&mut engine).0, 1);
}

/// Two marks in one page, where one names a message at a time this copy doesn't
/// have it: another record under its id applied first. What only that mark
/// read stays unread, and what the other one read is read.
#[test]
fn a_page_reads_by_the_marks_that_apply_beside_one_that_does_not() {
    let another = |id, at_ms| (1, post("bob-laptop", 0, id, at_ms));

    // Only the mark that doesn't apply names the late one.
    let (_scratch, mut engine) = unread_thread();
    pull(
        &mut engine,
        vec![
            (100, post("ana-phone", 0, "newer", 2_000)),
            (300, read("my-laptop", 0, (2_000, "newer"), &[])),
            (200, post("ana-laptop", 0, "late", 1_000)),
            (400, post("ana-phone", 1, "newest", 3_000)),
            (500, read("my-desktop", 0, (3_000, "newest"), &["late"])),
            another("newest", 3_001),
        ],
    );
    assert_eq!(unread(&mut engine).0, 2, "the late one and the newest");

    // Both marks read the message.
    let (_scratch, mut engine) = unread_thread();
    pull(
        &mut engine,
        vec![
            (500, post("ana-laptop", 0, "seen", 1_000)),
            (50, post("ana-phone", 0, "between", 1_500)),
            (100, read("my-laptop", 0, (1_500, "between"), &[])),
            (150, post("ana-phone", 1, "newer", 2_000)),
            (200, read("my-phone", 0, (2_000, "newer"), &[])),
            another("between", 1_501),
        ],
    );
    assert_eq!(unread(&mut engine).0, 0);

    // The mark that applies names a message behind the other one.
    let (_scratch, mut engine) = unread_thread();
    pull(
        &mut engine,
        vec![
            (100, post("ana-phone", 0, "newest", 5_000)),
            (200, read("my-laptop", 0, (5_000, "newest"), &[])),
            (300, post("ana-laptop", 0, "newer", 4_000)),
            (400, read("my-phone", 0, (4_000, "newer"), &[])),
            another("newest", 5_001),
        ],
    );
    assert_eq!(unread(&mut engine).0, 1, "only the newest");
}

/// A message this copy refuses moves no mark and takes no id.
#[test]
fn a_page_ignores_a_message_it_refuses() {
    let refused = |id, at_ms| {
        let mut op = post("bob-laptop", 0, id, at_ms);
        op.payload["authorKind"] = json!("nobody");
        op
    };
    let (_scratch, mut engine) = unread_thread();
    pull(
        &mut engine,
        vec![
            (100, refused("ghost", 5_000)),
            (
                200,
                thread_read_op("old-desktop", 0, THREAD, 5_000, "ghost"),
            ),
            (300, post("ana-phone", 0, "newer", 4_000)),
            (400, read("my-laptop", 0, (4_000, "newer"), &[])),
            (50, post("ana-laptop", 0, "late", 1_500)),
        ],
    );
    assert_eq!(unread(&mut engine).0, 1, "behind a mark on it");

    let (_scratch, mut engine) = unread_thread();
    apply(&mut engine, [second_thread()]);
    pull(
        &mut engine,
        vec![
            (100, in_thread(refused("late", 9_999))),
            (300, post("ana-phone", 0, "newer", 2_000)),
            (400, read("my-laptop", 0, (2_000, "newer"), &[])),
            (200, post("ana-laptop", 0, "late", 1_200)),
        ],
    );
    assert_eq!(unread(&mut engine).0, 1, "under its id");
}

/// Recovering this copy's origin works the marks out again from the log. A
/// record this copy refused still doesn't count.
#[test]
fn a_refused_mark_stays_refused_when_this_copy_recovers_its_origin() {
    let (_scratch, mut engine) = read_through_newer();
    apply(&mut engine, [post("ana-phone", 1, "newer-2", 2_500)]);
    mark_here(&mut engine, 3, true, 5_000);
    pull(
        &mut engine,
        vec![
            (100, post("ana-phone", 2, "newest", 3_000)),
            (200, read("relay:share-member:1", 0, (3_000, "newest"), &[])),
        ],
    );
    assert_eq!(unread(&mut engine).0, 1);
    RelaySyncClient::new(PagedRelay::new([(
        0,
        PullResponse {
            work_references: Vec::new(),
            next_reference_after: None,
            reference_has_more: false,
            ops: Vec::new(),
            next_cursor: 0,
            has_more: false,
        },
    )]))
    .recover_origin(&mut engine, "ws", "recovered", &NoFaults)
    .expect("recover this copy's origin");
    assert_eq!(
        account_thread_mark(&engine, THREAD),
        Some((2_500, "newer-2".to_owned()))
    );
    assert_eq!(unread(&mut engine).0, 1);
}

/// The message a mark names was deleted since, so a new copy gets only the
/// line that replaced it.
#[test]
fn a_page_counts_a_mark_on_a_deleted_message() {
    let (_scratch, mut engine) = unread_thread();
    let deleted = envelope(
        "ana-phone",
        0,
        "chat.message.tombstone",
        json!({
            "messageId": "newer",
            "threadId": THREAD,
            "authorKind": "human",
            "authorDisplayName": "Ana",
            "authorUserId": "ana",
            "createdAtMs": 2_000,
            "deletedAtMs": 2_500
        }),
    );
    pull(
        &mut engine,
        vec![
            (500, post("ana-laptop", 0, "seen", 1_000)),
            (100, deleted),
            (200, read("my-laptop", 0, (2_000, "newer"), &[])),
            (150, post("cy-laptop", 0, "late", 1_200)),
        ],
    );
    assert_eq!(unread(&mut engine).0, 1);
    apply(
        &mut engine,
        [read("my-laptop", 1, (2_000, "newer"), &["late"])],
    );
    assert_eq!(unread(&mut engine).0, 0, "only the late one was unread");
}

/// An older dohc set the mark, then a dohc that keeps late messages marked the
/// same place or a later one. What the relay took after that is late, even
/// when it applies while the older mark stands.
#[test]
fn a_page_keeps_a_message_late_after_a_mark_that_replaces_an_older_dohcs() {
    let old = || thread_read_op("old-desktop", 0, THREAD, 2_000, "newer");
    let late = |made_at| (made_at, post("cy-laptop", 0, "late", 1_200));

    let (_scratch, mut engine) = unread_thread();
    pull(
        &mut engine,
        vec![
            (100, post("ana-phone", 0, "newer", 2_000)),
            (200, old()),
            (300, read("my-laptop", 0, (2_000, "newer"), &[])),
            late(250),
        ],
    );
    assert_eq!(unread(&mut engine).0, 1, "both marks in one page");

    for up_to in [(2_000, "newer"), (3_000, "newest")] {
        let (_scratch, mut engine) = unread_thread();
        apply(&mut engine, [post("ana-phone", 0, "newer", 2_000), old()]);
        pull(
            &mut engine,
            vec![
                (300, post("ana-phone", 1, "newest", 3_000)),
                (400, read("my-laptop", 0, up_to, &[])),
                late(50),
            ],
        );
        let newest_unread = i64::from(up_to.1 == "newer");
        assert_eq!(unread(&mut engine).0, 1 + newest_unread, "{up_to:?}");
    }
}

/// Two records can carry one message id. It belongs to the first the relay
/// took, so the other one says nothing about who read the message, whatever
/// time its sender gave it.
#[test]
fn a_page_ignores_a_second_message_under_a_used_id() {
    // In the same page as the message it repeats.
    let (_scratch, mut engine) = unread_thread();
    pull(
        &mut engine,
        vec![
            (100, post("ana-laptop", 0, "seen", 1_000)),
            (150, post("ana-phone", 0, "newer", 2_000)),
            (300, read("my-laptop", 0, (2_000, "newer"), &[])),
            (200, post("bob-laptop", 0, "seen", 1_000)),
        ],
    );
    assert_eq!(unread(&mut engine).0, 0);

    // On a later page than the message it repeats.
    apply(&mut engine, [post("ana-phone", 1, "newest", 3_000)]);
    pull(
        &mut engine,
        vec![
            (500, read("my-laptop", 1, (3_000, "newest"), &[])),
            (400, post("bob-laptop", 1, "newest", 3_000)),
        ],
    );
    assert_eq!(unread(&mut engine).0, 0);

    // In another thread, which the person read past it.
    let (_scratch, mut engine) = unread_thread();
    apply(
        &mut engine,
        [
            post("ana-phone", 0, "newer", 2_000),
            read("my-laptop", 0, (2_000, "newer"), &[]),
            second_thread(),
            in_thread(post("ana-phone", 1, "other", 900)),
        ],
    );
    pull(
        &mut engine,
        vec![
            (100, post("cy-laptop", 0, "late", 1_000)),
            (200, in_thread(post("bob-laptop", 0, "late", 500))),
            (300, in_thread(read("my-laptop", 1, (900, "other"), &[]))),
        ],
    );
    assert_eq!(unread(&mut engine).0, 1);
}

/// Two records share an id, and this copy stores the one made first, as the
/// copy that made the mark did. The mark names that one, and hides no message
/// that came after it.
#[test]
fn a_page_counts_a_mark_on_either_message_under_a_used_id() {
    let (_scratch, mut engine) = unread_thread();
    pull(
        &mut engine,
        vec![
            (3_000, post("ana-phone", 0, "newer", 3_000)),
            (2_000, post("bob-laptop", 0, "newer", 2_000)),
            (4_000, read("my-laptop", 0, (2_000, "newer"), &[])),
            (1_000, post("cy-laptop", 0, "late", 1_000)),
        ],
    );
    assert_eq!(
        account_thread_mark(&engine, THREAD),
        Some((2_000, "newer".to_owned()))
    );
    assert_eq!(unread(&mut engine).0, 1);
}

/// Both records under an id came after the mark. The first is newer than it,
/// and this copy stores the other, which is behind it.
#[test]
fn a_page_keeps_a_message_late_when_either_record_under_its_id_is() {
    let (_scratch, mut engine) = unread_thread();
    pull(
        &mut engine,
        vec![
            (2_000, post("ana-phone", 0, "newer", 2_000)),
            (3_000, read("my-laptop", 0, (2_000, "newer"), &[])),
            (4_000, post("cy-laptop", 0, "late", 3_000)),
            (1_000, post("bob-laptop", 0, "late", 1_000)),
        ],
    );
    assert_eq!(
        account_thread_mark(&engine, THREAD),
        Some((2_000, "newer".to_owned()))
    );
    assert_eq!(unread(&mut engine).0, 1);
}

/// A late message is here before the page, which repeats it at other times and
/// stops after one of those applied. The page's mark doesn't name it.
#[test]
fn a_page_that_stopped_after_repeating_a_late_message_leaves_it_unread() {
    for repeats in [vec![2_500, 1_500], vec![1_000]] {
        let (_scratch, mut engine) = unread_thread();
        apply(
            &mut engine,
            [
                post("ana-phone", 0, "newer", 2_000),
                read("my-laptop", 0, (2_000, "newer"), &[]),
                post("ana-laptop", 0, "late", 1_000),
            ],
        );
        assert_eq!(unread(&mut engine).0, 1);
        let page = || {
            let mut page: Vec<_> = (0..)
                .zip(&repeats)
                .map(|(n, &at_ms)| (at_ms, post(&format!("bob-{n}"), 0, "late", at_ms)))
                .collect();
            page.push((3_000, post("ana-phone", 1, "newest", 3_000)));
            page.push((4_000, read("my-phone", 0, (3_000, "newest"), &[])));
            page
        };
        let stop = CrashAt {
            point: FaultPoint::SyncBeforeApplyCommit,
            nth: 1,
            seen: AtomicUsize::new(0),
        };
        assert!(pull_with(&mut engine, page(), &stop).is_err());
        pull(&mut engine, page());
        assert_eq!(unread(&mut engine).0, 1, "{repeats:?}");
    }
}

/// dohc stops after a repeated message applied and before the first one did.
/// The message still came before the mark that read it.
#[test]
fn a_page_that_stopped_after_a_repeated_message_comes_out_the_same() {
    let page = || {
        vec![
            (200, post("ana-laptop", 0, "seen", 1_000)),
            (300, post("ana-phone", 0, "newer", 2_000)),
            (400, read("my-laptop", 0, (2_000, "newer"), &[])),
            (100, post("ana-laptop-again", 0, "seen", 1_000)),
        ]
    };
    for applied in 0..=3 {
        let (_scratch, path, mut engine) = open_store();
        seed_identity(&mut engine);
        seed_owner_account(&mut engine, "owner");
        imported_chat_fixture(&mut engine, "peer");
        let stop = CrashAt {
            point: FaultPoint::SyncBeforeApplyCommit,
            nth: applied,
            seen: AtomicUsize::new(0),
        };
        assert!(pull_with(&mut engine, page(), &stop).is_err());
        drop(engine);
        let mut engine = EngineStore::open(&path, 3_000).unwrap();
        pull(&mut engine, page());
        assert_eq!(unread(&mut engine).0, 0, "stopped after {applied}");
    }
}

/// The second record under an id says it was made first, so it applies first,
/// and is refused. It hides no late message and brings back no read one.
#[test]
fn a_page_ignores_a_refused_message_under_a_used_id() {
    let refused = |id| {
        let mut op = post("bob-laptop", 0, id, 1);
        op.payload["body"] = json!("");
        (0, op)
    };
    let (_scratch, mut engine) = unread_thread();
    pull(
        &mut engine,
        vec![
            (100, post("ana-phone", 0, "newer", 2_000)),
            (200, read("my-laptop", 0, (2_000, "newer"), &[])),
            (300, post("cy-laptop", 0, "late", 1_200)),
            refused("newer"),
        ],
    );
    assert_eq!(unread(&mut engine).0, 1);

    let (_scratch, mut engine) = unread_thread();
    pull(
        &mut engine,
        vec![
            (300, post("ana-laptop", 0, "seen", 1_000)),
            (100, post("ana-phone", 0, "newer", 2_000)),
            (200, read("my-laptop", 0, (2_000, "newer"), &[])),
            refused("seen"),
        ],
    );
    assert_eq!(unread(&mut engine).0, 0);
}

/// The relay sends this copy's own mark back after a message this copy did
/// not hold when it marked.
#[test]
fn a_page_with_this_copys_own_mark_leaves_an_unseen_message_late() {
    let (_scratch, mut engine) = read_through_newer();
    apply(&mut engine, [post("ana-phone", 1, "newest", 3_000)]);
    mark_here(&mut engine, 3, true, 5_000);
    let (origin, payload): (String, String) = engine
        .read_with(|conn| {
            conn.query_row(
                "SELECT origin_id, payload_json FROM replication_log \
                 WHERE op_kind = 'chat.thread.read.set' AND imported = 0",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
        })
        .unwrap();
    let own = envelope(
        &origin,
        0,
        "chat.thread.read.set",
        serde_json::from_str(&payload).unwrap(),
    );
    let page = in_relay_order(vec![
        (300, post("ana-laptop", 0, "late", 1_000)),
        (200, own),
    ]);
    let reads = crate::page_reads::of(&engine, "ws", &origin, &page).unwrap();
    assert!(reads.marks.is_empty(), "{reads:?}");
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

/// It waits for each message it names, in whichever order they arrive.
#[test]
fn a_read_that_waits_for_two_late_messages_reads_both() {
    for order in [["late-1", "late-2"], ["late-2", "late-1"]] {
        let (_scratch, mut engine) = read_through_newer();
        apply(
            &mut engine,
            [
                read("my-desktop", 0, (2_000, "newer"), &["late-1", "late-2"]),
                post("ana-laptop", 0, order[0], 1_000),
            ],
        );
        assert_eq!(unread(&mut engine).0, 0, "{order:?}");
        apply(&mut engine, [post("ana-laptop", 1, order[1], 1_100)]);
        assert_eq!(unread(&mut engine).0, 0, "{order:?}");
    }
}

pub(super) fn at_relay(relay_seq: i64, mut op: ReplicationEnvelope) -> ReplicationEnvelope {
    op.relay_seq = Some(relay_seq);
    op
}

/// A read that waits for the message it names applies after messages the
/// relay took later. Whoever made it had not seen those.
#[test]
fn a_read_that_waited_for_its_message_leaves_later_arrivals_unread() {
    let (_scratch, mut engine) = unread_thread();
    apply(
        &mut engine,
        [
            at_relay(4, post("ana-laptop", 0, "seen", 1_500)),
            at_relay(6, read("my-laptop", 0, (2_000, "newer"), &[])),
            at_relay(7, post("cy-laptop", 0, "late", 1_000)),
        ],
    );
    assert_eq!(account_thread_mark(&engine, THREAD), None);
    apply(
        &mut engine,
        [at_relay(5, post("ana-phone", 0, "newer", 2_000))],
    );
    assert_eq!(
        account_thread_mark(&engine, THREAD),
        Some((2_000, "newer".to_owned()))
    );
    assert_eq!(unread(&mut engine).0, 1, "only the later arrival");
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
    requests_of(engine, &nova())
}

fn requests_of(engine: &mut EngineStore, reader: &AgentReader) -> Vec<String> {
    LinkedChatStore::new(engine)
        .list_agent_unread_requests("ws", reader, None, 10)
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

/// A reply with no mention asks an agent that posted in the thread, late or
/// not, named or not.
#[test]
fn a_late_reply_in_a_thread_the_agent_posted_in_is_unread_for_it() {
    let unnamed = AgentReader::Unnamed {
        requesters: vec!["ana".to_owned()],
        unattributed_counts: false,
    };
    let reply = |origin: &str, id: &str, at_ms: i64| {
        let mut op = post(origin, 0, id, at_ms);
        op.payload["body"] = json!(id);
        op
    };
    for (reader, agent_id) in [(nova(), Some("nova")), (unnamed, None)] {
        let (_scratch, _path, mut engine) = open_store();
        imported_chat_fixture(&mut engine, "peer");
        let mut own = reply("ana-desktop", "agent-post", 500);
        own.payload["authorKind"] = json!("agent");
        if let Some(agent_id) = agent_id {
            own.payload["authorAgentId"] = json!(agent_id);
        }
        apply(&mut engine, [own, reply("ana-phone", "newer", 2_000)]);
        assert_eq!(requests_of(&mut engine, &reader), ["newer"]);
        LinkedChatStore::new(&mut engine)
            .mark_thread_read_by_agent(
                "ws", &reader, THREAD, 2_000, "newer", None, None, 5_000, &NoFaults,
            )
            .expect("the agent's mark");
        apply(&mut engine, [reply("ana-laptop", "late", 1_000)]);
        assert_eq!(requests_of(&mut engine, &reader), ["late"], "{reader:?}");
    }
}
