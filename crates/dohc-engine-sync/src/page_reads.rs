//! What a pulled page's own relay order says about its read marks. A page
//! applies in the order its records were made, so by then a mark and a
//! message no longer show which the relay took first. Whoever made a mark
//! had the messages the relay took before it, and none it took after.

use crate::{ReplicationEnvelope, SyncError};
use dohc_engine_storage::EngineStore;
use rusqlite::{OptionalExtension, params};
use std::collections::{BTreeMap, BTreeSet, HashMap};

type Place = (i64, String);

/// Empty for anything but a pulled page, where each record applies as it
/// arrives.
#[derive(Debug, Default)]
pub(crate) struct PageReads {
    /// Messages a later mark of the page read, by message, with the accounts.
    read: HashMap<String, BTreeSet<String>>,
    /// Messages the relay took after a mark that is past them, by the mark's
    /// account and thread.
    late: HashMap<(String, String), Vec<String>>,
}

enum Event {
    Message {
        id: String,
        created_at_ms: i64,
    },
    Mark {
        account: String,
        place: Place,
        late_message_ids: Option<Vec<String>>,
    },
}

/// One account's place in a thread as the relay order moves it.
struct Reader {
    place: Option<Place>,
    keeps_late: bool,
    unread: Vec<Place>,
    late: Vec<String>,
}

impl PageReads {
    pub(crate) fn of(
        store: &EngineStore,
        workspace_id: &str,
        ops: &[ReplicationEnvelope],
    ) -> Result<PageReads, SyncError> {
        let marks = |op: &ReplicationEnvelope| op.op_kind == "chat.thread.read.set";
        if !ops.iter().any(marks) {
            return Ok(PageReads::default());
        }
        let mut threads: BTreeMap<&str, Vec<(i64, Event)>> = BTreeMap::new();
        for op in ops {
            let text = |field: &str| op.payload[field].as_str();
            let (Some(relay_seq), Some(thread_id)) = (op.relay_seq, text("threadId")) else {
                continue;
            };
            let event = match op.op_kind.as_str() {
                "chat.message.append" => text("messageId")
                    .zip(op.payload["createdAtMs"].as_i64())
                    .map(|(id, created_at_ms)| Event::Message {
                        id: id.to_owned(),
                        created_at_ms,
                    }),
                "chat.thread.read.set" => text("accountUserId")
                    .zip(text("lastReadMessageId"))
                    .zip(op.payload["lastReadCreatedAtMs"].as_i64())
                    .map(|((account, id), created_at_ms)| Event::Mark {
                        account: account.to_owned(),
                        place: (created_at_ms, id.to_owned()),
                        late_message_ids: op.payload["lateMessageIds"].as_array().map(|ids| {
                            ids.iter()
                                .filter_map(|id| id.as_str().map(str::to_owned))
                                .collect()
                        }),
                    }),
                _ => None,
            };
            if let Some(event) = event {
                threads
                    .entry(thread_id)
                    .or_default()
                    .push((relay_seq, event));
            }
        }
        let mut reads = PageReads::default();
        for (thread_id, mut events) in threads {
            events.sort_by_key(|(relay_seq, _)| *relay_seq);
            let accounts: BTreeSet<String> = events
                .iter()
                .filter_map(|(_, event)| match event {
                    Event::Mark { account, .. } => Some(account.clone()),
                    Event::Message { .. } => None,
                })
                .collect();
            for account in accounts {
                let stored: Option<(i64, String, bool)> = store.read_with(|conn| {
                    conn.query_row(
                        "SELECT last_read_created_at_ms, last_read_message_id, keeps_late \
                         FROM chat_account_thread_read_state \
                         WHERE workspace_id = ?1 AND account_user_id = ?2 AND thread_id = ?3",
                        params![workspace_id, account, thread_id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )
                    .optional()
                    .map_err(SyncError::corrupt)
                })?;
                reads.follow(thread_id, &account, stored, &events);
            }
        }
        Ok(reads)
    }

    /// Walk one thread in relay order with one account's place in it.
    fn follow(
        &mut self,
        thread_id: &str,
        account: &str,
        stored: Option<(i64, String, bool)>,
        events: &[(i64, Event)],
    ) {
        let mut reader = Reader {
            keeps_late: stored.as_ref().is_none_or(|(_, _, keeps)| *keeps),
            place: stored.map(|(created_at_ms, id, _)| (created_at_ms, id)),
            unread: Vec::new(),
            late: Vec::new(),
        };
        let mut read = Vec::new();
        for (_, event) in events {
            match event {
                Event::Message { id, created_at_ms } => {
                    let at = (*created_at_ms, id.clone());
                    if reader.place.as_ref().is_none_or(|place| at > *place) {
                        reader.unread.push(at);
                    } else if reader.keeps_late {
                        reader.late.push(at.1);
                    } else {
                        read.push(at.1);
                    }
                }
                Event::Mark { account: by, .. } if by != account => {}
                Event::Mark {
                    place,
                    late_message_ids,
                    ..
                } => {
                    if reader.place.as_ref().is_none_or(|current| place > current) {
                        let (covered, unread) = reader.unread.drain(..).partition(|at| at <= place);
                        reader.unread = unread;
                        let covered: Vec<Place> = covered;
                        read.extend(covered.into_iter().map(|(_, id)| id));
                        // A dohc that names no late messages shows them read.
                        if late_message_ids.is_none() {
                            read.append(&mut reader.late);
                        }
                        reader.place = Some(place.clone());
                        reader.keeps_late = late_message_ids.is_some();
                    } else if reader.place.as_ref() == Some(place) {
                        reader.keeps_late |= late_message_ids.is_some();
                    }
                    let named = late_message_ids.iter().flatten();
                    for id in named {
                        if let Some(index) = reader.late.iter().position(|late| late == id) {
                            read.push(reader.late.swap_remove(index));
                        }
                    }
                }
            }
        }
        for id in read {
            self.read.entry(id).or_default().insert(account.to_owned());
        }
        if !reader.late.is_empty() {
            self.late
                .insert((account.to_owned(), thread_id.to_owned()), reader.late);
        }
    }

    /// The accounts a later mark of the page read `message_id` for.
    pub(crate) fn read_by(&self, message_id: &str) -> impl Iterator<Item = &str> {
        self.read
            .get(message_id)
            .into_iter()
            .flatten()
            .map(String::as_str)
    }

    /// The page's messages in the thread that no mark of the account's covers,
    /// though one is past them.
    pub(crate) fn late_for(&self, account: &str, thread_id: &str) -> &[String] {
        self.late
            .get(&(account.to_owned(), thread_id.to_owned()))
            .map_or(&[], Vec::as_slice)
    }
}
