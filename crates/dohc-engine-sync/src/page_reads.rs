//! What a pulled page's own relay order says about its read marks. A page
//! applies in the order its records were made, so by then a mark and a
//! message no longer show which the relay took first. Whoever made a mark
//! had the messages the relay took before it, and none it took after.
//!
//! A mark or a message can wait here, behind a file conflict or for a record
//! that is still to come, while later pages apply. Until it applies it takes
//! part in each page at its own place, and so does what the relay took after
//! a waiting mark.

use crate::apply::{ThreadReadSet, carries_a_message, map_chat_rule, thread_read};
use crate::router::origin_refusal;
use crate::{ReplicationEnvelope, SyncError};
use dohc_engine_domain::{
    PageMark, PageReads, PageRecord, ThreadReadResolution, resolve_thread_read_coordinate,
};
use dohc_engine_storage::EngineStore;
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::Arc;

const READ_SET: &str = "chat.thread.read.set";
const APPEND: &str = "chat.message.append";
const TOMBSTONE: &str = "chat.message.tombstone";

/// Many marks can read one message, so they share its id.
type Place = (i64, Arc<str>);
/// A page's records by origin and sequence.
type Coordinates<'a> = HashSet<(&'a str, i64)>;

fn coordinate(op: &ReplicationEnvelope) -> (&str, i64) {
    (op.origin_id.as_str(), op.origin_seq)
}

enum Event<'a> {
    Message(Message),
    Mark {
        op: &'a ReplicationEnvelope,
        mark: ThreadReadSet,
        /// It stays held while this page applies.
        later: bool,
    },
}

/// A message under the id its records share. When they give it different
/// times, which of them this copy stores isn't known, so a mark reads it by
/// place only when it covers them all.
#[derive(Clone)]
struct Message {
    id: Arc<str>,
    earliest_at_ms: i64,
    latest_at_ms: i64,
    /// Stored before this page began to apply, by an earlier try at it or
    /// while a mark waited.
    stored: bool,
    /// Not of this page: stored while a mark waited.
    passed: bool,
}

impl Message {
    fn may_be_behind(&self, place: &Place) -> bool {
        (self.earliest_at_ms, &self.id) <= (place.0, &place.1)
    }

    fn is_behind(&self, place: &Place) -> bool {
        (self.latest_at_ms, &self.id) <= (place.0, &place.1)
    }
}

/// A thread's events in relay order, each with its place there.
type Events<'a> = Vec<(i64, Event<'a>)>;

/// A record of a message, live or deleted, that this copy can take.
struct MessageRecord<'a> {
    op: &'a ReplicationEnvelope,
    relay_seq: i64,
    thread_id: &'a str,
    created_at_ms: i64,
}

/// One account's place in a thread as the relay order moves it.
struct Reader {
    place: Option<Place>,
    /// Which of the account's marks set the place.
    set_by: usize,
    keeps_late: bool,
    /// Every message that arrived after the place, and every one that arrived
    /// behind it or may have. A mark that reads one leaves it here, since that
    /// mark may turn out not to apply.
    unread: Vec<Message>,
    late: BTreeMap<Arc<str>, Message>,
}

/// Reads one page. `local_origin` is this copy's own, whose marks were set
/// here: the place stored here already holds them, and the relay's order
/// says nothing about what this copy had seen.
pub(crate) fn of(
    store: &EngineStore,
    workspace_id: &str,
    local_origin: &str,
    ops: &[ReplicationEnvelope],
) -> Result<PageReads, SyncError> {
    let mut reads = PageReads::default();
    store.read_with(|conn| {
        let mut held = crate::deferred::waiting_of_kind(conn, workspace_id, READ_SET)?;
        let mut parked = parked(conn, workspace_id, READ_SET)?;
        if held.is_empty() && parked.is_empty() && !ops.iter().any(|op| op.op_kind == READ_SET) {
            return Ok(reads);
        }
        for kind in [APPEND, TOMBSTONE] {
            held.extend(crate::deferred::waiting_of_kind(conn, workspace_id, kind)?);
            parked.extend(self::parked(conn, workspace_id, kind)?);
        }
        let fetched: Coordinates<'_> = ops.iter().map(coordinate).collect();
        let waiting = Waiting {
            marks: held
                .iter()
                .chain(&parked)
                .filter(|op| op.op_kind == READ_SET)
                .map(coordinate)
                .collect(),
            later: held
                .iter()
                .map(coordinate)
                .filter(|op| !fetched.contains(op))
                .collect(),
        };
        let ops: Vec<&ReplicationEnvelope> = held
            .iter()
            .chain(&parked)
            .filter(|op| !fetched.contains(&coordinate(op)))
            .chain(ops)
            .collect();
        let page: Coordinates<'_> = ops
            .iter()
            .filter(|op| op.op_kind == READ_SET && op.origin_id != local_origin)
            .map(|op| coordinate(op))
            .collect();
        for (thread_id, events) in threads(conn, workspace_id, &page, &ops, &waiting)? {
            let accounts: BTreeSet<&str> = events
                .iter()
                .filter_map(|(_, event)| match event {
                    Event::Mark { mark, .. } => Some(mark.account_user_id.as_str()),
                    Event::Message(_) => None,
                })
                .collect();
            for account in accounts {
                let start = place_before(conn, workspace_id, account, thread_id, &page)?;
                let late = late_before(conn, workspace_id, account, thread_id, &events)?;
                follow(&mut reads, thread_id, account, start, late, &events);
            }
        }
        Ok(reads)
    })
}

/// The records that wait here from an earlier page.
struct Waiting<'a> {
    /// Marks, held behind a file conflict or parked for their message.
    marks: Coordinates<'a>,
    /// Held records that don't rejoin this page, so none of them applies in it.
    later: Coordinates<'a>,
}

/// The parked records of one kind, with the relay's place for them. A mark
/// parked for a late message it names is set already.
fn parked(
    conn: &Connection,
    workspace_id: &str,
    op_kind: &str,
) -> Result<Vec<ReplicationEnvelope>, SyncError> {
    let mut found = Vec::new();
    let mut statement = conn
        .prepare_cached(
            "SELECT log.origin_id, log.origin_seq, log.payload_json, log.recorded_at_ms, \
               pending.relay_seq \
             FROM chat_pending_replication pending \
             JOIN replication_log log ON log.workspace_id = pending.workspace_id \
               AND log.origin_id = pending.origin_id AND log.origin_seq = pending.origin_seq \
             WHERE pending.workspace_id = ?1 AND pending.relay_seq IS NOT NULL \
               AND log.op_kind = ?2 \
               AND (log.op_kind <> 'chat.thread.read.set' OR pending.dependency_id = \
                 json_extract(log.payload_json, '$.lastReadMessageId'))",
        )
        .map_err(SyncError::corrupt)?;
    let rows = statement
        .query_map(params![workspace_id, op_kind], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, i64>(4)?,
            ))
        })
        .map_err(SyncError::corrupt)?;
    for row in rows {
        let (origin_id, origin_seq, payload, recorded_at_ms, relay_seq) =
            row.map_err(SyncError::corrupt)?;
        found.push(ReplicationEnvelope {
            settlement_admission: None,
            admitted_author_snapshot: None,
            workspace_id: workspace_id.to_owned(),
            origin_id,
            origin_seq,
            op_kind: op_kind.to_owned(),
            payload: serde_json::from_str(&payload).map_err(SyncError::corrupt)?,
            recorded_at_ms,
            relay_seq: Some(relay_seq),
        });
    }
    Ok(found)
}

/// Each thread's messages and marks that this copy can take, in relay order.
/// Messages stored here that the relay took after a waiting mark, and that it
/// would pass, take part too.
fn threads<'a>(
    conn: &Connection,
    workspace_id: &str,
    page: &Coordinates<'_>,
    ops: &[&'a ReplicationEnvelope],
    waiting: &Waiting<'_>,
) -> Result<BTreeMap<&'a str, Events<'a>>, SyncError> {
    let mut threads: BTreeMap<&str, Events<'_>> = BTreeMap::new();
    let mut messages: HashMap<&str, Vec<MessageRecord<'_>>> = HashMap::new();
    for &op in ops {
        let text = |field: &str| op.payload[field].as_str();
        if let Some(relay_seq) = op.relay_seq
            && let Some(thread_id) = text("threadId")
            && let Some(id) = text("messageId")
            && let Some(created_at_ms) = op.payload["createdAtMs"].as_i64()
            && origin_refusal(&op.origin_id, &op.op_kind).is_none()
            && carries_a_message(op)
        {
            messages.entry(id).or_default().push(MessageRecord {
                op,
                relay_seq,
                thread_id,
                created_at_ms,
            });
        }
    }
    let mut taken: HashSet<&str> = HashSet::new();
    for (id, records) in &messages {
        let stored = stored_from(conn, workspace_id, id, records)?;
        if matches!(stored, Stored::BeforeThePage) {
            continue;
        }
        taken.insert(id);
        let mut by_thread: BTreeMap<&str, Vec<&MessageRecord<'_>>> = BTreeMap::new();
        for record in records {
            by_thread.entry(record.thread_id).or_default().push(record);
        }
        for (thread_id, records) in by_thread {
            // The message is where the relay took the first of its records.
            // Whoever uses its id again chooses that record's time, not its
            // place. A deleted message was read by nobody, but a mark can name it.
            let times = records.iter().map(|record| record.created_at_ms);
            if let Some(first) = records.iter().min_by_key(|record| record.relay_seq)
                && first.op.op_kind == APPEND
                && records
                    .iter()
                    .any(|record| !waiting.later.contains(&coordinate(record.op)))
                && let Some(earliest_at_ms) = times.clone().min()
                && let Some(latest_at_ms) = times.max()
            {
                threads.entry(thread_id).or_default().push((
                    first.relay_seq,
                    Event::Message(Message {
                        id: Arc::from(*id),
                        earliest_at_ms,
                        latest_at_ms,
                        stored: matches!(stored, Stored::FromThePage),
                        passed: false,
                    }),
                ));
            }
        }
    }
    // Each thread's first waiting mark, and the furthest place one reaches.
    let mut waits_from: BTreeMap<&str, (i64, Place)> = BTreeMap::new();
    for &op in ops {
        let (Some(relay_seq), Some(thread_id)) = (op.relay_seq, op.payload["threadId"].as_str())
        else {
            continue;
        };
        if !page.contains(&coordinate(op)) || origin_refusal(&op.origin_id, &op.op_kind).is_some() {
            continue;
        }
        let Some(mark) = thread_read(&op.payload) else {
            continue;
        };
        // Which record under an id this copy stores isn't known yet, so a mark
        // counts when it names any of them.
        let arrives = messages
            .get(mark.last_read_message_id.as_str())
            .is_some_and(|records| {
                records.iter().any(|record| {
                    record.thread_id == thread_id
                        && record.created_at_ms == mark.last_read_created_at_ms
                })
            });
        if arrives || names_a_message(conn, workspace_id, &mark)? {
            if waiting.marks.contains(&coordinate(op)) {
                let place: Place = (
                    mark.last_read_created_at_ms,
                    Arc::from(mark.last_read_message_id.as_str()),
                );
                let (first, reach) = waits_from
                    .entry(thread_id)
                    .or_insert_with(|| (relay_seq, place.clone()));
                *first = relay_seq.min(*first);
                if place > *reach {
                    *reach = place;
                }
            }
            threads.entry(thread_id).or_default().push((
                relay_seq,
                Event::Mark {
                    op,
                    mark,
                    later: waiting.later.contains(&coordinate(op)),
                },
            ));
        }
    }
    for (thread_id, (first, reach)) in &waits_from {
        let events = threads.entry(thread_id).or_default();
        for (relay_seq, message) in stored_after(conn, workspace_id, thread_id, *first, reach)? {
            if !taken.contains(&*message.id) {
                events.push((relay_seq, Event::Message(message)));
            }
        }
    }
    for events in threads.values_mut() {
        events.sort_by_key(|(relay_seq, _)| *relay_seq);
    }
    Ok(threads)
}

/// A thread's messages stored here at or before a place that the relay took
/// after `relay_seq`.
fn stored_after(
    conn: &Connection,
    workspace_id: &str,
    thread_id: &str,
    relay_seq: i64,
    (at_ms, id): &Place,
) -> Result<Vec<(i64, Message)>, SyncError> {
    let mut statement = conn
        .prepare_cached(
            "SELECT relay_seq, message_id, created_at_ms FROM chat_messages \
             WHERE workspace_id = ?1 AND thread_id = ?2 AND relay_seq > ?3 \
               AND (created_at_ms, message_id) <= (?4, ?5) AND deleted_at_ms IS NULL",
        )
        .map_err(SyncError::corrupt)?;
    statement
        .query_map(
            params![workspace_id, thread_id, relay_seq, at_ms, id],
            |row| {
                let created_at_ms = row.get(2)?;
                Ok((
                    row.get(0)?,
                    Message {
                        id: Arc::from(row.get::<_, String>(1)?),
                        earliest_at_ms: created_at_ms,
                        latest_at_ms: created_at_ms,
                        stored: true,
                        passed: true,
                    },
                ))
            },
        )
        .map_err(SyncError::corrupt)?
        .collect::<Result<_, _>>()
        .map_err(SyncError::corrupt)
}

/// Where this copy has a message of the page from.
enum Stored {
    NotYet,
    /// The page's records under its id are repeats.
    BeforeThePage,
    /// The page stopped partway, after one of them applied.
    FromThePage,
}

/// Where this copy has the message under `id` from, by the place it has and
/// which of the page's `records` for it were taken.
fn stored_from(
    conn: &Connection,
    workspace_id: &str,
    id: &str,
    records: &[MessageRecord<'_>],
) -> Result<Stored, SyncError> {
    let place: Option<(String, i64)> = conn
        .prepare_cached(
            "SELECT thread_id, created_at_ms FROM chat_messages \
             WHERE workspace_id = ?1 AND message_id = ?2",
        )
        .map_err(SyncError::corrupt)?
        .query_row(params![workspace_id, id], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some((thread_id, created_at_ms)) = place else {
        return Ok(Stored::NotYet);
    };
    let mut taken = conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM replication_log \
             WHERE workspace_id = ?1 AND origin_id = ?2 AND origin_seq = ?3)",
        )
        .map_err(SyncError::corrupt)?;
    for record in records {
        if record.thread_id == thread_id
            && record.created_at_ms == created_at_ms
            && taken
                .query_row(
                    params![workspace_id, record.op.origin_id, record.op.origin_seq],
                    |row| row.get(0),
                )
                .map_err(SyncError::corrupt)?
        {
            return Ok(Stored::FromThePage);
        }
    }
    Ok(Stored::BeforeThePage)
}

/// The page's messages that are late for the account here already, from an
/// earlier try at the page or from before it. No mark that applied read them,
/// so only one that names them does.
fn late_before(
    conn: &Connection,
    workspace_id: &str,
    account: &str,
    thread_id: &str,
    events: &[(i64, Event<'_>)],
) -> Result<BTreeSet<Arc<str>>, SyncError> {
    let mut late = BTreeSet::new();
    for (_, event) in events {
        if let Event::Message(message) = event
            && message.stored
            && conn
                .prepare_cached(
                    "SELECT EXISTS(SELECT 1 FROM chat_late_messages \
                     WHERE workspace_id = ?1 AND reader_kind = 'account' AND reader_id = ?2 \
                       AND thread_id = ?3 AND message_id = ?4)",
                )
                .map_err(SyncError::corrupt)?
                .query_row(
                    params![workspace_id, account, thread_id, message.id],
                    |row| row.get(0),
                )
                .map_err(SyncError::corrupt)?
        {
            late.insert(message.id.clone());
        }
    }
    Ok(late)
}

/// Whether this copy holds the message a mark names, where the mark says.
fn names_a_message(
    conn: &Connection,
    workspace_id: &str,
    mark: &ThreadReadSet,
) -> Result<bool, SyncError> {
    resolve_thread_read_coordinate(
        conn,
        workspace_id,
        &mark.thread_id,
        mark.last_read_created_at_ms,
        &mark.last_read_message_id,
    )
    .map(|found| matches!(found, ThreadReadResolution::Visible))
    .map_err(|error| map_chat_rule(error, "chat thread read coordinate is invalid"))
}

/// The account's place in a thread before this page, and whether a message
/// behind it stays unread. A page that stopped partway may have set the
/// stored place itself. Then the log's other marks say what it was.
fn place_before(
    conn: &Connection,
    workspace_id: &str,
    account: &str,
    thread_id: &str,
    page: &Coordinates<'_>,
) -> Result<Option<(Place, bool)>, SyncError> {
    let stored: Option<((Place, bool), String, i64)> = conn
        .query_row(
            "SELECT last_read_created_at_ms, last_read_message_id, keeps_late, \
               origin_id, origin_seq \
             FROM chat_account_thread_read_state \
             WHERE workspace_id = ?1 AND account_user_id = ?2 AND thread_id = ?3",
            params![workspace_id, account, thread_id],
            |row| {
                Ok((
                    (
                        (row.get(0)?, Arc::from(row.get::<_, String>(1)?)),
                        row.get(2)?,
                    ),
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .optional()
        .map_err(SyncError::corrupt)?;
    let Some((place, origin_id, origin_seq)) = stored else {
        return Ok(None);
    };
    if !page.contains(&(origin_id.as_str(), origin_seq)) {
        return Ok(Some(place));
    }
    let mut statement = conn
        .prepare(
            "SELECT origin_id, origin_seq, payload_json FROM replication_log \
             WHERE workspace_id = ?1 AND op_kind = 'chat.thread.read.set' \
               AND apply_disposition = 'applied' \
               AND json_extract(payload_json, '$.accountUserId') = ?2 \
               AND json_extract(payload_json, '$.threadId') = ?3",
        )
        .map_err(SyncError::corrupt)?;
    let records = statement
        .query_map(params![workspace_id, account, thread_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(SyncError::corrupt)?;
    let mut before: Option<(Place, bool)> = None;
    for record in records {
        let (origin_id, origin_seq, payload) = record.map_err(SyncError::corrupt)?;
        if page.contains(&(origin_id.as_str(), origin_seq))
            || origin_refusal(&origin_id, READ_SET).is_some()
        {
            continue;
        }
        let Some(mark) = serde_json::from_str(&payload)
            .ok()
            .and_then(|payload| thread_read(&payload))
        else {
            continue;
        };
        if !names_a_message(conn, workspace_id, &mark)? {
            continue;
        }
        let keeps_late = mark.late_message_ids.is_some();
        let place = (
            mark.last_read_created_at_ms,
            Arc::from(mark.last_read_message_id),
        );
        if before.as_ref().is_none_or(|(known, _)| *known < place) {
            before = Some((place, keeps_late));
        } else if let Some((known, keeps)) = &mut before
            && *known == place
        {
            *keeps |= keeps_late;
        }
    }
    Ok(before)
}

/// Walk one thread in relay order with one account's place in it. Only a mark
/// that names one of `late_before` reads it.
fn follow(
    reads: &mut PageReads,
    thread_id: &str,
    account: &str,
    start: Option<(Place, bool)>,
    late_before: BTreeSet<Arc<str>>,
    events: &[(i64, Event<'_>)],
) {
    let new_mark = |record| PageMark {
        account_user_id: account.to_owned(),
        thread_id: thread_id.to_owned(),
        record,
        read: BTreeSet::new(),
    };
    let mut marks = vec![new_mark(None)];
    let (place, keeps_late) = start.unzip();
    let mut reader = Reader {
        place,
        set_by: 0,
        keeps_late: keeps_late.unwrap_or(true),
        unread: Vec::new(),
        late: BTreeMap::new(),
    };
    for (_, event) in events {
        match event {
            Event::Message(message) => {
                let behind = reader
                    .place
                    .as_ref()
                    .filter(|place| message.may_be_behind(place));
                if let Some(place) = behind
                    && !reader.keeps_late
                    && message.is_behind(place)
                {
                    marks[reader.set_by].read.insert(message.id.clone());
                }
                if behind.is_some() || late_before.contains(&message.id) {
                    reader.late.insert(message.id.clone(), message.clone());
                } else if !message.passed {
                    // One stored before is on time, and has no late row to clear.
                    reader.unread.push(message.clone());
                }
            }
            Event::Mark { mark, .. } if mark.account_user_id != account => {}
            Event::Mark { op, mark, later } => {
                let place: Place = (
                    mark.last_read_created_at_ms,
                    Arc::from(mark.last_read_message_id.as_str()),
                );
                let mut set = new_mark(Some(PageRecord {
                    origin_id: op.origin_id.clone(),
                    origin_seq: op.origin_seq,
                    created_at_ms: place.0,
                    message_id: mark.last_read_message_id.clone(),
                }));
                let named = mark.late_message_ids.as_deref();
                // A mark reads its own message, even behind an earlier mark
                // that turns out not to apply.
                let names = named.into_iter().flatten();
                let names: BTreeSet<&str> = names
                    .chain([&mark.last_read_message_id])
                    .map(String::as_str)
                    .collect();
                let late = &mut reader.late;
                reader.unread.retain(|message| {
                    if message.is_behind(&place) {
                        set.read.insert(message.id.clone());
                    } else if message.may_be_behind(&place) {
                        late.insert(message.id.clone(), message.clone());
                        return names.contains(&*message.id);
                    }
                    true
                });
                let named_late = names.iter().filter_map(|id| late.get_key_value(*id));
                set.read.extend(named_late.map(|(id, _)| id.clone()));
                if reader.place.as_ref().is_none_or(|current| place > *current) {
                    // A dohc that names no late messages shows them read.
                    if named.is_none() {
                        let behind = late.values().filter(|message| message.is_behind(&place));
                        set.read.extend(behind.map(|message| message.id.clone()));
                    }
                    reader.place = Some(place);
                    reader.set_by = marks.len();
                    reader.keeps_late = named.is_some();
                } else if reader.place.as_ref() == Some(&place) {
                    reader.keeps_late |= named.is_some();
                }
                // What it read counts in the page it applies in.
                if *later {
                    set.read.clear();
                }
                marks.push(set);
            }
        }
    }
    reads
        .marks
        .extend(marks.into_iter().filter(|mark| !mark.read.is_empty()));
    if !reader.late.is_empty() {
        reads.late.insert(
            (account.to_owned(), thread_id.to_owned()),
            reader.late.into_keys().collect(),
        );
    }
}
