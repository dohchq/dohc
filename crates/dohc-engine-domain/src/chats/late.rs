//! Messages that arrived behind a read place. A place is one point in time,
//! so a message written offline, or on a computer whose clock is behind, can
//! arrive with an earlier time than the place. `chat_late_messages` holds one
//! row for each such message and each reader who has not seen it. A message is
//! unread when it sorts after the place, or has a row with `read_here = 0`.
//!
//! A row's message is always at or before its reader's place: a row is made
//! only there, and places move forward. So the two counts never overlap.

use super::{
    AccountThreadReadCell, ThreadReadResolution, merge_account_thread_read,
    resolve_thread_read_coordinate,
};
use crate::error::DomainError;
use rusqlite::{OptionalExtension, Transaction, params};
use serde::{Deserialize, Deserializer};
use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;

/// The most late messages one read record names. A read that covers more
/// writes further records.
pub(super) const MAX_LATE_MESSAGE_IDS: usize = 100;

/// The late messages a read record names: at most [`MAX_LATE_MESSAGE_IDS`],
/// each by an id a message can have. Anything else doesn't decode.
#[derive(Debug, Deserialize)]
#[serde(try_from = "Vec<String>")]
pub struct LateMessageIds(Vec<String>);

impl LateMessageIds {
    /// For a field an older dohc leaves out. A present null is malformed.
    pub fn deserialize_present<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Self>, D::Error> {
        Self::deserialize(deserializer).map(Some)
    }
}

impl TryFrom<Vec<String>> for LateMessageIds {
    type Error = &'static str;

    fn try_from(ids: Vec<String>) -> Result<Self, Self::Error> {
        if ids.len() > MAX_LATE_MESSAGE_IDS {
            return Err("a read record names too many late messages");
        }
        if ids
            .iter()
            .any(|id| id.is_empty() || id.encode_utf16().count() > 256)
        {
            return Err("a read record names a late message by an invalid id");
        }
        Ok(Self(ids))
    }
}

impl std::ops::Deref for LateMessageIds {
    type Target = [String];

    fn deref(&self) -> &[String] {
        &self.0
    }
}

/// A message, under the alias `m`, that the account's other copies can hold.
/// One written while signed out never leaves this copy.
pub(super) const LEAVES_THIS_COPY: &str = "(m.author_user_id IS NOT NULL \
     OR m.link_grant_id IS NOT NULL OR m.personal_agent_connection_id IS NOT NULL)";

/// What the relay's order says about a pulled page's read marks. A page
/// applies in the order its records were made, which no longer shows whether
/// the relay took a mark or a message first. Empty where each record applies
/// as it arrives.
#[derive(Debug, Default)]
pub struct PageReads {
    /// The marks that read messages of the page.
    pub marks: Vec<PageMark>,
    /// The messages the relay took after a mark that is past them, by the
    /// mark's account and thread. A later mark may have read some of them.
    pub late: HashMap<(String, String), BTreeSet<Arc<str>>>,
}

/// One account's mark in one thread, and the page's messages it read.
#[derive(Debug)]
pub struct PageMark {
    pub account_user_id: String,
    pub thread_id: String,
    /// The page's record that sets the mark. None for the mark before the page.
    pub record: Option<PageRecord>,
    pub read: BTreeSet<Arc<str>>,
}

/// A read record's origin and sequence, and the message it names.
#[derive(Debug)]
pub struct PageRecord {
    pub origin_id: String,
    pub origin_seq: i64,
    pub created_at_ms: i64,
    pub message_id: String,
}

/// A message just stored in its thread.
#[derive(Debug, Clone, Copy)]
pub struct ArrivedMessage<'a> {
    pub workspace_id: &'a str,
    pub thread_id: &'a str,
    pub message_id: &'a str,
    pub created_at_ms: i64,
    pub author_kind: &'a str,
    pub author_user_id: Option<&'a str>,
    /// This copy wrote it, so a person's message with no account is the
    /// person's own.
    pub written_here: bool,
}

/// Keep a message that arrived behind a read place unread: for each account
/// whose mark is past it, unless the message is the account's own, and, for a
/// person's message, for each agent whose place is past it. An account whose
/// mark in `page` read it keeps nothing once that mark has applied.
pub fn record_late_message(
    tx: &Transaction<'_>,
    message: &ArrivedMessage<'_>,
    page: &PageReads,
) -> Result<(), DomainError> {
    let human = message.author_kind == "human";
    let mut accounts = tx
        .prepare_cached(
            "INSERT OR IGNORE INTO chat_late_messages \
         (workspace_id, reader_kind, reader_id, thread_id, message_id, created_at_ms) \
         SELECT a.workspace_id, 'account', a.account_user_id, a.thread_id, ?3, ?4 \
         FROM chat_account_thread_read_state a \
         WHERE a.workspace_id = ?1 AND a.thread_id = ?2 AND a.keeps_late = 1 \
           AND (a.last_read_created_at_ms, a.last_read_message_id) >= (?4, ?3) \
           AND NOT (?5 AND (a.account_user_id IS ?6 OR (?7 AND ?6 IS NULL)))",
        )
        .map_err(DomainError::sql_persist)?
        .execute(params![
            message.workspace_id,
            message.thread_id,
            message.message_id,
            message.created_at_ms,
            human,
            message.author_user_id,
            message.written_here
        ])
        .map_err(DomainError::sql_persist)?;
    if human {
        tx.prepare_cached(
            "INSERT OR IGNORE INTO chat_late_messages \
             (workspace_id, reader_kind, reader_id, thread_id, message_id, created_at_ms) \
             SELECT r.workspace_id, 'agent', r.agent_id, r.thread_id, ?3, ?4 \
             FROM chat_agent_read_state r \
             WHERE r.workspace_id = ?1 AND r.thread_id = ?2 \
               AND (r.last_read_created_at_ms, r.last_read_message_id) >= (?4, ?3)",
        )
        .map_err(DomainError::sql_persist)?
        .execute(params![
            message.workspace_id,
            message.thread_id,
            message.message_id,
            message.created_at_ms
        ])
        .map_err(DomainError::sql_persist)?;
    }
    for mark in &page.marks {
        if accounts == 0 {
            break;
        }
        if mark.thread_id == message.thread_id
            && mark.read.contains(message.message_id)
            && has_applied(tx, message.workspace_id, mark)?
        {
            accounts -= read_late_message(
                tx,
                message.workspace_id,
                &mark.account_user_id,
                message.thread_id,
                message.message_id,
            )?;
        }
    }
    Ok(())
}

/// Whether a page's mark is set here. One that this copy refused, or that
/// still waits for the message it names, has read nothing.
fn has_applied(
    tx: &Transaction<'_>,
    workspace_id: &str,
    mark: &PageMark,
) -> Result<bool, DomainError> {
    let Some(record) = &mark.record else {
        return Ok(true);
    };
    let taken: bool = tx
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM replication_log \
             WHERE workspace_id = ?1 AND origin_id = ?2 AND origin_seq = ?3 \
               AND apply_disposition = 'applied')",
        )
        .map_err(DomainError::sql_corrupt)?
        .query_row(
            params![workspace_id, record.origin_id, record.origin_seq],
            |row| row.get(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    Ok(taken
        && resolve_thread_read_coordinate(
            tx,
            workspace_id,
            &mark.thread_id,
            record.created_at_ms,
            &record.message_id,
        )? == ThreadReadResolution::Visible)
}

/// A deleted message is unread for nobody.
pub(super) fn forget_late_message(
    tx: &Transaction<'_>,
    workspace_id: &str,
    message_id: &str,
) -> Result<(), DomainError> {
    tx.execute(
        "DELETE FROM chat_late_messages WHERE workspace_id = ?1 AND message_id = ?2",
        params![workspace_id, message_id],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// Drop one account's row for a message, if it has one. Answers how many went.
fn read_late_message(
    tx: &Transaction<'_>,
    workspace_id: &str,
    account_user_id: &str,
    thread_id: &str,
    message_id: &str,
) -> Result<usize, DomainError> {
    tx.prepare_cached(
        "DELETE FROM chat_late_messages \
         WHERE workspace_id = ?1 AND reader_kind = 'account' AND reader_id = ?2 \
           AND thread_id = ?3 AND message_id = ?4",
    )
    .map_err(DomainError::sql_persist)?
    .execute(params![
        workspace_id,
        account_user_id,
        thread_id,
        message_id
    ])
    .map_err(DomainError::sql_persist)
}

/// Which late messages a person's read on this copy covers.
#[derive(Debug, Clone, Copy)]
pub(super) enum LateCover<'a> {
    /// None: the person posted, which shows them nothing.
    Nothing,
    /// The first so many messages to arrive, as a thread lists them.
    Arrived(i64),
    /// Those at or before a message, as a phone lists them.
    Through(i64, &'a str),
}

/// Take the late messages a read covers, with those read here earlier that no
/// record names yet, and answer the ids a record must name. Without `journal`
/// they stay as read here, for the next read that may publish. A message that
/// never leaves this copy is read but not named, since another copy would
/// wait for it.
pub(super) fn take_covered_late_messages(
    tx: &Transaction<'_>,
    workspace_id: &str,
    account_user_id: &str,
    thread_id: &str,
    cover: LateCover<'_>,
    journal: bool,
) -> Result<Vec<String>, DomainError> {
    let (first, through_at_ms, through_id) = match cover {
        LateCover::Nothing => return Ok(Vec::new()),
        LateCover::Arrived(count) => (Some(count), None, None),
        LateCover::Through(created_at_ms, message_id) => {
            (None, Some(created_at_ms), Some(message_id))
        }
    };
    let covered: Vec<(String, bool)> = tx
        .prepare_cached(&format!(
            "SELECT l.message_id, {LEAVES_THIS_COPY} \
             FROM chat_late_messages l \
             JOIN chat_messages m ON m.workspace_id = l.workspace_id \
               AND m.message_id = l.message_id \
             WHERE l.workspace_id = ?1 AND l.reader_kind = 'account' AND l.reader_id = ?2 \
               AND l.thread_id = ?3 \
               AND (l.read_here = 1 OR m.message_order < ?4 \
                 OR (l.created_at_ms, l.message_id) <= (?5, ?6)) \
             ORDER BY l.created_at_ms, l.message_id",
        ))
        .map_err(DomainError::sql_corrupt)?
        .query_map(
            params![
                workspace_id,
                account_user_id,
                thread_id,
                first,
                through_at_ms,
                through_id
            ],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(DomainError::sql_corrupt)?
        .collect::<Result<_, _>>()
        .map_err(DomainError::sql_corrupt)?;
    for (message_id, _) in &covered {
        if journal {
            read_late_message(tx, workspace_id, account_user_id, thread_id, message_id)?;
        } else {
            tx.execute(
                "UPDATE chat_late_messages SET read_here = 1 \
                 WHERE workspace_id = ?1 AND reader_kind = 'account' AND reader_id = ?2 \
                   AND thread_id = ?3 AND message_id = ?4",
                params![workspace_id, account_user_id, thread_id, message_id],
            )
            .map_err(DomainError::sql_persist)?;
        }
    }
    Ok(if journal {
        covered
            .into_iter()
            .filter_map(|(message_id, leaves)| leaves.then_some(message_id))
            .collect()
    } else {
        Vec::new()
    })
}

/// Apply an account's read record from another copy. The mark merges, and the
/// late messages the record names are read, whether or not its mark wins. A
/// record without the names comes from a dohc that keeps no late messages: when
/// it moves the mark forward, everything at or before it is read, as that dohc
/// shows it.
///
/// `page` names the messages the record's mark read, some of which may already
/// be stored here as late, and those the relay took after it, which whoever
/// made the mark had not seen. `waited_from` is the relay's place for a record
/// that waited here while later ones applied: what the relay took after it is
/// unread too.
///
/// Answers the first named message this copy does not hold yet. The caller
/// parks the record on it and applies the record again when it arrives.
pub fn apply_account_thread_read(
    tx: &Transaction<'_>,
    cell: &AccountThreadReadCell<'_>,
    late_message_ids: Option<&[String]>,
    page: &PageReads,
    waited_from: Option<i64>,
) -> Result<Option<String>, DomainError> {
    let before: Option<((i64, String), bool)> = tx
        .query_row(
            "SELECT last_read_created_at_ms, last_read_message_id, keeps_late \
             FROM chat_account_thread_read_state \
             WHERE workspace_id = ?1 AND account_user_id = ?2 AND thread_id = ?3",
            params![cell.workspace_id, cell.account_user_id, cell.thread_id],
            |row| Ok(((row.get(0)?, row.get(1)?), row.get(2)?)),
        )
        .optional()
        .map_err(DomainError::sql_corrupt)?;
    merge_account_thread_read(tx, cell, late_message_ids.is_some())?;
    let moved = before.as_ref().is_none_or(|((at_ms, id), _)| {
        (*at_ms, id.as_str()) < (cell.created_at_ms, cell.message_id)
    });
    let renewed = before.as_ref().is_some_and(|((at_ms, id), keeps_late)| {
        !keeps_late && (*at_ms, id.as_str()) == (cell.created_at_ms, cell.message_id)
    });
    if late_message_ids.is_none() {
        if moved {
            tx.execute(
                "DELETE FROM chat_late_messages \
                 WHERE workspace_id = ?1 AND reader_kind = 'account' AND reader_id = ?2 \
                   AND thread_id = ?3",
                params![cell.workspace_id, cell.account_user_id, cell.thread_id],
            )
            .map_err(DomainError::sql_persist)?;
        }
    } else if moved || renewed {
        let arrived_later = page
            .late
            .get(&(cell.account_user_id.to_owned(), cell.thread_id.to_owned()));
        let passed = match waited_from {
            Some(relay_seq) => {
                let from = before.as_ref().map(|(place, _)| place);
                taken_after(tx, cell, from, relay_seq)?
            }
            None => Vec::new(),
        };
        let late = arrived_later
            .into_iter()
            .flatten()
            .map(|id| &**id)
            .chain(passed.iter().map(String::as_str))
            .collect();
        // One at or before a mark that kept late messages already has its
        // row, or was read.
        let (after_at_ms, after_id) = before
            .filter(|(_, keeps_late)| *keeps_late)
            .map(|(place, _)| place)
            .unzip();
        for message_id in without_read_in_page(tx, cell, late, page)? {
            tx.prepare_cached(
                "INSERT OR IGNORE INTO chat_late_messages \
                 (workspace_id, reader_kind, reader_id, thread_id, message_id, created_at_ms) \
                 SELECT workspace_id, 'account', ?2, thread_id, message_id, created_at_ms \
                 FROM chat_messages \
                 WHERE workspace_id = ?1 AND thread_id = ?3 AND message_id = ?4 \
                   AND deleted_at_ms IS NULL AND (created_at_ms, message_id) <= (?5, ?6) \
                   AND (?7 IS NULL OR (created_at_ms, message_id) > (?7, ?8)) \
                   AND NOT (author_kind = 'human' AND author_user_id IS ?2)",
            )
            .map_err(DomainError::sql_persist)?
            .execute(params![
                cell.workspace_id,
                cell.account_user_id,
                cell.thread_id,
                message_id,
                cell.created_at_ms,
                cell.message_id,
                after_at_ms,
                after_id
            ])
            .map_err(DomainError::sql_persist)?;
        }
    }
    read_messages_of_page(tx, cell, page)?;
    read_named_messages(tx, cell, late_message_ids.unwrap_or_default())
}

/// Read the late messages a record names, and answer the first this copy does
/// not hold yet. This is all that is left of a record once its mark is set.
pub(super) fn read_named_messages(
    tx: &Transaction<'_>,
    cell: &AccountThreadReadCell<'_>,
    late_message_ids: &[String],
) -> Result<Option<String>, DomainError> {
    let mut missing = None;
    for message_id in late_message_ids {
        if message_stored(tx, cell.workspace_id, message_id)? {
            read_late_message(
                tx,
                cell.workspace_id,
                cell.account_user_id,
                cell.thread_id,
                message_id,
            )?;
        } else if missing.is_none() {
            missing = Some(message_id.clone());
        }
    }
    Ok(missing)
}

/// The messages stored here that a mark moves past, `from` the place before
/// it, though the relay took them after the mark at `relay_seq`.
fn taken_after(
    tx: &Transaction<'_>,
    cell: &AccountThreadReadCell<'_>,
    from: Option<&(i64, String)>,
    relay_seq: i64,
) -> Result<Vec<String>, DomainError> {
    let (from_at_ms, from_id) = from.map_or((i64::MIN, ""), |(at_ms, id)| (*at_ms, id.as_str()));
    tx.prepare_cached(
        "SELECT message_id FROM chat_messages \
         WHERE workspace_id = ?1 AND thread_id = ?2 \
           AND (created_at_ms, message_id) > (?3, ?4) \
           AND (created_at_ms, message_id) < (?5, ?6) AND relay_seq > ?7",
    )
    .map_err(DomainError::sql_corrupt)?
    .query_map(
        params![
            cell.workspace_id,
            cell.thread_id,
            from_at_ms,
            from_id,
            cell.created_at_ms,
            cell.message_id,
            relay_seq
        ],
        |row| row.get(0),
    )
    .map_err(DomainError::sql_corrupt)?
    .collect::<Result<_, _>>()
    .map_err(DomainError::sql_corrupt)
}

/// Those of `late` that no mark of the page set here has read yet.
fn without_read_in_page<'a>(
    tx: &Transaction<'_>,
    cell: &AccountThreadReadCell<'_>,
    mut late: BTreeSet<&'a str>,
    page: &PageReads,
) -> Result<BTreeSet<&'a str>, DomainError> {
    for mark in &page.marks {
        if mark.account_user_id == cell.account_user_id
            && mark.thread_id == cell.thread_id
            && mark.read.iter().any(|id| late.contains(&**id))
            && has_applied(tx, cell.workspace_id, mark)?
        {
            for id in &mark.read {
                late.remove(&**id);
            }
        }
    }
    Ok(late)
}

/// Read the messages of its page that a record's mark read, where they are
/// late here.
fn read_messages_of_page(
    tx: &Transaction<'_>,
    cell: &AccountThreadReadCell<'_>,
    page: &PageReads,
) -> Result<(), DomainError> {
    let Some(mark) = page.marks.iter().find(|mark| {
        mark.record.as_ref().is_some_and(|record| {
            record.origin_id == cell.origin_id && record.origin_seq == cell.origin_seq
        })
    }) else {
        return Ok(());
    };
    // By key: the account's other late messages can be many more than a page.
    for message_id in &mark.read {
        read_late_message(
            tx,
            cell.workspace_id,
            cell.account_user_id,
            cell.thread_id,
            message_id,
        )?;
    }
    Ok(())
}

fn message_stored(
    tx: &Transaction<'_>,
    workspace_id: &str,
    message_id: &str,
) -> Result<bool, DomainError> {
    tx.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM chat_messages WHERE workspace_id = ?1 AND message_id = ?2)",
    )
    .map_err(DomainError::sql_corrupt)?
    .query_row(params![workspace_id, message_id], |row| row.get(0))
    .map_err(DomainError::sql_corrupt)
}

/// Before an agent's place moves from `from` to `to`, keep each person's
/// message between them unread when a newer message the place covers had
/// already arrived before it: nothing says the agent saw it. The mark then
/// clears those it names or showed.
pub(super) fn keep_passed_messages_for_agent(
    tx: &Transaction<'_>,
    workspace_id: &str,
    reader: &str,
    thread_id: &str,
    from: (i64, &str),
    to: (i64, &str),
) -> Result<(), DomainError> {
    // One walk from the newest message down, so a long thread stays linear.
    tx.prepare_cached(
        "INSERT OR IGNORE INTO chat_late_messages \
         (workspace_id, reader_kind, reader_id, thread_id, message_id, created_at_ms) \
         SELECT ?1, 'agent', ?2, ?3, message_id, created_at_ms FROM ( \
           SELECT message_id, created_at_ms, message_order, author_kind, deleted_at_ms, \
             MIN(message_order) OVER (ORDER BY created_at_ms DESC, message_id DESC \
               ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS first_newer \
           FROM chat_messages \
           WHERE workspace_id = ?1 AND thread_id = ?3 \
             AND (created_at_ms, message_id) > (?4, ?5) \
             AND (created_at_ms, message_id) <= (?6, ?7)) \
         WHERE author_kind = 'human' AND deleted_at_ms IS NULL AND message_order > first_newer",
    )
    .map_err(DomainError::sql_persist)?
    .execute(params![
        workspace_id,
        reader,
        thread_id,
        from.0,
        from.1,
        to.0,
        to.1
    ])
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// Drop an agent's rows for the message its mark names, those that arrived up
/// to the last message it was shown, and the requests its run was given.
pub(super) fn read_late_messages_by_agent(
    tx: &Transaction<'_>,
    workspace_id: &str,
    reader: &str,
    thread_id: &str,
    named_message_id: &str,
    last_arrived_message_id: Option<&str>,
    run_id: Option<&str>,
) -> Result<(), DomainError> {
    let shown_through: Option<i64> = match last_arrived_message_id {
        None => None,
        Some(message_id) => Some(
            tx.query_row(
                "SELECT message_order FROM chat_messages \
                 WHERE workspace_id = ?1 AND thread_id = ?2 AND message_id = ?3",
                params![workspace_id, thread_id, message_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(DomainError::sql_corrupt)?
            .ok_or_else(|| DomainError::chat("message-not-found", "Chat message was not found."))?,
        ),
    };
    tx.execute(
        "DELETE FROM chat_late_messages \
         WHERE workspace_id = ?1 AND reader_kind = 'agent' AND reader_id = ?2 \
           AND thread_id = ?3 \
           AND (message_id = ?4 \
             OR EXISTS (SELECT 1 FROM chat_messages m \
               WHERE m.workspace_id = ?1 AND m.message_id = chat_late_messages.message_id \
                 AND m.message_order <= ?5) \
             OR EXISTS (SELECT 1 FROM chat_dispatch_ledger d \
               WHERE d.workspace_id = ?1 AND d.agent_id = ?2 AND d.run_id = ?6 \
                 AND d.trigger_message_id = chat_late_messages.message_id))",
        params![
            workspace_id,
            reader,
            thread_id,
            named_message_id,
            shown_through,
            run_id
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// How many late messages the account mark in alias `a` still has unread.
pub(super) const LATE_UNREAD_COUNT: &str = "(SELECT COUNT(*) FROM chat_late_messages late \
     WHERE late.workspace_id = a.workspace_id AND late.reader_kind = 'account' \
       AND late.reader_id = a.account_user_id AND late.thread_id = a.thread_id \
       AND late.read_here = 0)";

/// The arrival position of the earliest late message the account mark in
/// alias `a` still has unread. It comes before every message after the mark.
pub(super) const FIRST_LATE_ORDER: &str = "(SELECT lm.message_order FROM chat_late_messages late \
     JOIN chat_messages lm ON lm.workspace_id = late.workspace_id \
       AND lm.message_id = late.message_id \
     WHERE late.workspace_id = a.workspace_id AND late.reader_kind = 'account' \
       AND late.reader_id = a.account_user_id AND late.thread_id = a.thread_id \
       AND late.read_here = 0 \
     ORDER BY late.created_at_ms, late.message_id LIMIT 1)";

/// The message `alias` names is late and unread for the agent reader `?2` of
/// workspace `?1`.
pub(super) fn late_for_agent(alias: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM chat_late_messages late \
           WHERE late.workspace_id = ?1 AND late.reader_kind = 'agent' AND late.reader_id = ?2 \
             AND late.thread_id = {alias}.thread_id AND late.message_id = {alias}.message_id)"
    )
}
