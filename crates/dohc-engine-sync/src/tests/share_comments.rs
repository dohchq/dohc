//! A person's copy ends up with every comment the relay gives them, however the
//! owner's log, its files' moves and the copy's pulls interleave.

use std::sync::Arc;

use dohc_engine_storage::{FaultAction, FaultInjector};

use super::share_view::{served, thread_message, view_page};
use super::*;

/// Rows of the owner's log one page reads, so a pull takes several pages.
const PAGE: usize = 5;

#[derive(Clone)]
enum Row {
    /// `None` when the file is deleted. Only paths in `docs/` are shared, or all.
    File(usize, Option<String>),
    Thread(usize, String),
    Say(String, String),
    Erase(String, String),
    React(String, String, bool),
    /// A poll's state, and the time it says: the owner's clock can be behind.
    Decide(String, String, bool, i64),
    /// The poll as it was put, whose options have details.
    Poll(String, String, i64),
    Attach(String, String),
    /// A comment no copy takes.
    Bad(String),
}

/// The owner's log as the relay serves it: by what is shared when it is read.
struct OwnerLog {
    rows: Vec<Row>,
    access: ShareAccess,
    /// A member's reach: every path, not `docs/` alone.
    whole: bool,
    /// A server from before it said where a file's early comments are.
    silent: bool,
}

fn token(file: usize) -> String {
    format!("share-object:v1:{file:064x}")
}

fn text(row: usize) -> String {
    format!("version {}", row % 7)
}

impl OwnerLog {
    fn shared<'a>(&self, path: &'a Option<String>) -> Option<&'a str> {
        path.as_deref()
            .filter(|path| self.whole || path.starts_with("docs/"))
    }

    /// Where the file is before the row `end`, if it is shared there.
    fn path(&self, file: usize, end: usize) -> Option<&str> {
        self.rows[..end].iter().rev().find_map(|row| match row {
            Row::File(of, path) if *of == file => Some(self.shared(path)),
            _ => None,
        })?
    }

    /// The path of a thread's file now, for a thread that began in the share. One
    /// that came before its file counts from where the file arrived.
    fn thread(&self, thread: &str) -> Option<(usize, &str)> {
        self.rows
            .iter()
            .enumerate()
            .find_map(|(at, row)| match row {
                Row::Thread(file, id) if id == thread => {
                    self.path(*file, at.max(self.arrival(*file) + 1))?;
                    Some((*file, self.path(*file, self.rows.len())?))
                }
                _ => None,
            })
    }

    /// The row that brought the file.
    fn arrival(&self, file: usize) -> usize {
        let came = |row: &Row| matches!(row, Row::File(of, Some(_)) if *of == file);
        self.rows
            .iter()
            .position(came)
            .unwrap_or(self.rows.len() - 1)
    }

    fn erased(&self, message: &str) -> bool {
        self.rows
            .iter()
            .any(|row| matches!(row, Row::Erase(_, id) if id == message))
    }

    fn serve(&self, at: usize) -> Option<ShareReplicationEnvelope> {
        let seq = i64::try_from(at).unwrap();
        let time = 1_000 + seq;
        let placed = |mut op: ShareReplicationEnvelope| {
            op.relay_seq = Some(seq + 1);
            Some(op)
        };
        let chat = |kind: &str, payload| placed(served("owner", seq, kind, payload));
        match &self.rows[at] {
            Row::File(file, path) => {
                let (before, after) = (self.path(*file, at), self.shared(path));
                let current = !self.rows[at + 1..]
                    .iter()
                    .any(|row| matches!(row, Row::File(of, _) if of == file));
                let history = self.access == ShareAccess::Edit;
                let sha = dohc_engine_storage::hex_sha256(text(at).as_bytes());
                let (operation, path) = match (before, after) {
                    (None, Some(path)) if current => ("write", path),
                    (Some(from), Some(path)) if current || history => {
                        (if from == path { "write" } else { "rename" }, path)
                    }
                    (Some(from), after) if after != Some(from) => ("delete", from),
                    _ => return None,
                };
                let mut payload = json!({
                    "versionId": "main", "operation": operation, "path": path,
                    "objectId": token(*file), "payloadAfterPath": path,
                    "payloadAfterBlobSha256": sha, "payloadAfterContentKind": "text",
                });
                if operation != "write" {
                    payload["payloadBeforePath"] = json!(before);
                    payload["payloadBeforeBlobSha256"] = json!(sha);
                }
                let early = self.rows[..self.arrival(*file)].iter().position(|row| {
                    matches!(row, Row::Thread(of, id) if of == file && self.thread(id).is_some())
                });
                if let Some(early) = early.filter(|_| operation != "delete" && !self.silent) {
                    payload["commentsFrom"] = json!(early);
                }
                chat("moment.append", payload)
            }
            Row::Thread(file, thread) => {
                let (_, path) = self.thread(thread)?;
                chat(
                    "chat.thread.create",
                    json!({"threadId": thread, "title": "", "createdAtMs": time, "linkedAtMs": time,
                        "linkedObjectId": token(*file), "linkedPathHint": path}),
                )
            }
            Row::Say(thread, message) => {
                self.thread(thread)?;
                let mut payload = json!({"messageId": message, "threadId": thread,
                    "authorKind": "human", "authorDisplayName": "Owner", "createdAtMs": time});
                if self.erased(message) {
                    payload["deletedAtMs"] = json!(time);
                    return chat("chat.message.tombstone", payload);
                }
                payload["body"] = json!(format!("body of {message}"));
                chat("chat.message.append", payload)
            }
            Row::Erase(thread, message) => {
                self.thread(thread)?;
                placed(served(
                    "relay:message-delete:0",
                    seq,
                    "chat.message.delete",
                    json!({"messageId": message, "threadId": thread, "deletedAtMs": time}),
                ))
            }
            Row::React(thread, message, on) => {
                self.thread(thread)?;
                chat(
                    "chat.reaction.set",
                    json!({"reactionId": format!("reaction-{at}"), "threadId": thread,
                        "messageId": message, "emoji": "\u{1f44d}", "authorId": "owner",
                        "authorKind": "human", "authorDisplayName": "Owner",
                        "state": if *on { "added" } else { "removed" }, "atMs": time}),
                )
            }
            Row::Decide(thread, message, open, time) => {
                self.thread(thread)?;
                chat(
                    "chat.decision.set",
                    json!({"threadId": thread, "messageId": message, "atMs": time,
                        "options": ["yes", "no"], "state": if *open { "open" } else { "resolved" }}),
                )
            }
            Row::Poll(thread, message, time) => {
                self.thread(thread)?;
                chat(
                    "chat.decision.set",
                    json!({"threadId": thread, "messageId": message, "atMs": time, "state": "open",
                        "options": ["yes", "no"], "optionDetails": ["now", "later"]}),
                )
            }
            Row::Attach(thread, message) => {
                self.thread(thread)?;
                if self.erased(message) {
                    return None;
                }
                chat(
                    "chat.attachment.add",
                    json!({"attachmentId": format!("file-{at:03}"), "threadId": thread,
                        "messageId": message, "targetKind": "file", "createdAtMs": time}),
                )
            }
            Row::Bad(thread) => {
                self.thread(thread)?;
                chat(
                    "chat.message.append",
                    json!({"messageId": "", "threadId": thread, "authorKind": "human",
                        "authorDisplayName": "Owner", "createdAtMs": time, "body": "bad"}),
                )
            }
        }
    }

    fn page(&self, cursor: i64) -> ShareViewResponse {
        let from = usize::try_from(cursor).unwrap();
        let to = (from + PAGE).min(self.rows.len());
        view_page(
            (from..to).filter_map(|at| self.serve(at)).collect(),
            i64::try_from(to).unwrap(),
            to < self.rows.len(),
        )
    }

    /// The comments a person who reads the log now gets, in its order.
    fn comments(&self) -> Vec<Comment> {
        let mut comments: Vec<Comment> = Vec::new();
        let mut decided: BTreeMap<&str, (i64, bool)> = BTreeMap::new();
        for (at, row) in self.rows.iter().enumerate() {
            let state = match row {
                Row::Say(thread, message) if self.thread(thread).is_some() => {
                    let body = (!self.erased(message)).then(|| format!("body of {message}"));
                    comments.push((thread.clone(), message.clone(), body, Default::default()));
                    continue;
                }
                Row::React(_, message, on) => (message, 0, if *on { "added" } else { "" }.into()),
                Row::Decide(_, message, open, time) => {
                    let last = decided.entry(message).or_insert((*time, !open));
                    *last = (*last).max((*time, !open));
                    let state = if last.1 { "resolved" } else { "open" };
                    (message, 1, state.to_owned())
                }
                Row::Poll(_, message, time) => {
                    let last = decided.entry(message).or_insert((*time, false));
                    *last = (*last).max((*time, false));
                    for comment in &mut comments {
                        if comment.1 == *message && comment.2.is_some() {
                            comment.3[3] = r#"["now","later"]"#.to_owned();
                        }
                    }
                    let state = if last.1 { "resolved" } else { "open" };
                    (message, 1, state.to_owned())
                }
                Row::Attach(_, message) => (message, 2, format!("file-{at:03}")),
                _ => continue,
            };
            for comment in &mut comments {
                if comment.1 == *state.0 && comment.2.is_some() {
                    let slot = &mut comment.3[state.1];
                    let more = state.1 == 2 && !slot.is_empty();
                    *slot = if more {
                        format!("{slot},{}", state.2)
                    } else {
                        state.2.clone()
                    };
                }
            }
        }
        comments
    }
}

/// Its thread, its id, its words unless it is deleted, and its reaction, its
/// poll's state, its attachments and the poll's details.
type Comment = (String, String, Option<String>, [String; 4]);

struct Copy {
    database: std::path::PathBuf,
    engine: EngineStore,
    // Fields drop in declaration order. Windows needs SQLite closed before cleanup.
    _scratch: ScratchDir,
    client: RelaySyncClient<PagedShareRelay>,
    faults: Arc<CrashAt>,
    log: Arc<Mutex<OwnerLog>>,
    /// Pulls answered before the relay stops answering once.
    answers: Arc<Mutex<Option<usize>>>,
    /// Rows the owner writes after each of the next answers.
    meanwhile: Arc<Mutex<std::collections::VecDeque<Row>>>,
    /// What this pull asked. As in the runtime, a new question stops the pull,
    /// which starts over with the answer.
    asked: Arc<Mutex<BTreeMap<i64, ShareViewResponse>>>,
    /// The levels a member's next pages are served under. The last stays.
    reach: Arc<Mutex<Vec<crate::ShareReachSignatures>>>,
    grant: ShareGrant,
}

/// Crashes at the point of a write that it counts down to.
struct CrashAt(AtomicUsize);

impl FaultInjector for CrashAt {
    fn poll(&self, _point: FaultPoint) -> FaultAction {
        match self.0.fetch_sub(1, Ordering::AcqRel) {
            1 => FaultAction::Crash,
            _ => FaultAction::Continue,
        }
    }
}

impl Copy {
    fn new(access: ShareAccess) -> Self {
        let (scratch, database, mut engine) = open_store();
        seed_replication_version(&mut engine, "main", "main");
        Self::of(scratch, database, engine, access)
    }

    fn of(
        scratch: ScratchDir,
        database: std::path::PathBuf,
        engine: EngineStore,
        access: ShareAccess,
    ) -> Self {
        let log = Arc::new(Mutex::new(OwnerLog {
            rows: Vec::new(),
            access,
            whole: false,
            silent: false,
        }));
        let answers = Arc::new(Mutex::new(None::<usize>));
        let mut relay = PagedShareRelay::new([], []).with_view_blobs((0..7).map(|row| {
            let body = text(row).into_bytes();
            (dohc_engine_storage::hex_sha256(&body), body)
        }));
        let meanwhile: Arc<Mutex<std::collections::VecDeque<Row>>> = Arc::default();
        let asked: Arc<Mutex<BTreeMap<i64, ShareViewResponse>>> = Arc::default();
        let reach: Arc<Mutex<Vec<crate::ShareReachSignatures>>> = Arc::default();
        let levels = Arc::clone(&reach);
        let (served, left) = (Arc::clone(&log), Arc::clone(&answers));
        let (soon, known) = (Arc::clone(&meanwhile), Arc::clone(&asked));
        relay.view_log = Some(Box::new(move |cursor| {
            if let Some(page) = known.lock().unwrap().get(&cursor) {
                return Ok(page.clone());
            }
            let mut left = left.lock().unwrap();
            match left.as_mut() {
                Some(0) => {
                    *left = None;
                    return Err(RelayError::InvalidResponse);
                }
                Some(answers) => *answers -= 1,
                None => {}
            }
            let mut log = served.lock().unwrap();
            let mut page = log.page(cursor);
            let mut levels = levels.lock().unwrap();
            page.reach_signatures = levels.first().cloned();
            if levels.len() > 1 {
                levels.remove(0);
            }
            known.lock().unwrap().insert(cursor, page);
            log.rows.extend(soon.lock().unwrap().pop_front());
            Err(RelayError::Local("asked".to_owned()))
        }));
        Self {
            _scratch: scratch,
            database,
            engine,
            client: RelaySyncClient::new(relay),
            faults: Arc::new(CrashAt(AtomicUsize::new(usize::MAX))),
            log,
            answers,
            meanwhile,
            asked,
            reach,
            grant: ShareGrant {
                reach: None,
                scope: crate::ShareScope::Paths(vec!["docs".to_owned()]),
                version_id: None,
                access,
            },
        }
    }

    fn write(&self, rows: impl IntoIterator<Item = Row>) {
        self.log.lock().unwrap().rows.extend(rows);
    }

    /// One page. Whether the pull goes on.
    fn page(&mut self, commit: bool) -> Result<bool, RelayError> {
        let (engine, client, faults) = (&mut self.engine, &self.client, &*self.faults);
        self.asked.lock().unwrap().clear();
        let pull = loop {
            match client.pull_share_view(engine, "ws", "share", &self.grant, faults) {
                Err(RelayError::Local(asked)) if asked == "asked" => {}
                pull => break pull?,
            }
        };
        for refusal in &pull.refusals {
            let at = usize::try_from(refusal.origin_seq).unwrap();
            let bad = matches!(self.log.lock().unwrap().rows[at], Row::Bad(_));
            assert!(bad, "{refusal:?}");
        }
        if commit {
            let committed =
                client.commit_share_view_cursor(engine, "ws", &pull.pending_cursor, faults)?;
            if matches!(committed, TxnOutcome::Crashed { .. }) {
                return Err(RelayError::Local("injected-crash".to_owned()));
            }
        }
        Ok(pull.has_more)
    }

    fn pull(&mut self) {
        while self.page(true).expect("share pull") {}
    }

    /// The same share on a new computer.
    fn fresh(&self) -> Self {
        let mut fresh = Self::new(self.grant.access);
        fresh.grant = self.grant.clone();
        let log = self.log.lock().unwrap();
        fresh.log.lock().unwrap().whole = log.whole;
        let soon = std::mem::take(&mut *self.meanwhile.lock().unwrap());
        *fresh.meanwhile.lock().unwrap() = soon;
        fresh.write(log.rows.clone());
        fresh.pull();
        fresh
    }

    fn count(&self, table: &str) -> i64 {
        let sql = format!("SELECT count(*) FROM {table}");
        let count = |conn: &rusqlite::Connection| conn.query_row(&sql, [], |row| row.get(0));
        self.engine.read_with(count).expect("count")
    }

    fn restart(&mut self) {
        self.faults = Arc::new(CrashAt(AtomicUsize::new(usize::MAX)));
        self.engine = EngineStore::open(&self.database, 1_300).expect("restart");
    }

    /// Leaves the copy as an older build did that lost this comment.
    fn loses(&mut self, message: &str) {
        let tables = ["messages", "reactions", "decisions", "attachments"];
        self.engine
            .write_with(&NoFaults, |tx| {
                for table in tables {
                    let sql = format!("DELETE FROM chat_{table} WHERE message_id=?1");
                    tx.execute(&sql, [message]).map_err(SyncError::persist)?;
                }
                tx.execute_batch(
                    "DELETE FROM engine_requests WHERE kind='share-view-moved-from';
                     DELETE FROM share_view_fences WHERE share_id<>'share';",
                )
                .map_err(SyncError::persist)
            })
            .expect("lose a comment");
    }

    /// The comments on the files this copy has.
    fn comments(&mut self) -> Vec<Comment> {
        let files = "SELECT DISTINCT object_id FROM path_aliases ORDER BY object_id";
        let files: Vec<String> = self
            .engine
            .read_with(|conn| {
                conn.prepare(files)?
                    .query_map([], |row| row.get(0))?
                    .collect::<Result<_, rusqlite::Error>>()
            })
            .expect("files");
        let chats = LinkedChatStore::new(&mut self.engine);
        let mut comments = Vec::new();
        for file in files {
            let threads = chats.list_threads_for_file("ws", &file, None, 100);
            for thread in threads.expect("threads") {
                let page = chats.list_messages("ws", &thread.thread.thread_id, 500, None);
                for message in page.expect("messages").messages {
                    let gone = message.deleted_at_ms.is_some();
                    let id = message.message_id;
                    let body = (!gone).then_some(message.body);
                    comments.push((
                        message.created_at_ms,
                        thread.thread.thread_id.clone(),
                        id,
                        body,
                    ));
                }
            }
        }
        // By time: a late one stands where it arrived.
        comments.sort();
        let mut found = Vec::new();
        for (_, thread, id, body) in comments {
            let state = |sql: &str| {
                self.engine
                    .read_with(|conn| {
                        conn.query_row(sql, [&id], |row| row.get::<_, Option<String>>(0))
                    })
                    .expect("state")
                    .filter(|_| body.is_some())
            };
            let reacted =
                "SELECT max(state) FROM chat_reactions WHERE message_id=?1 AND state='added'";
            let decided = "SELECT max(state) FROM chat_decisions WHERE message_id=?1";
            let files = "SELECT group_concat(attachment_id) FROM (SELECT attachment_id \
                         FROM chat_attachments WHERE message_id=?1 ORDER BY 1)";
            let details = "SELECT max(option_details_json) FROM chat_decisions WHERE message_id=?1";
            let states =
                [reacted, decided, files, details].map(|sql| state(sql).unwrap_or_default());
            found.push((thread, id, body, states));
        }
        found
    }

    /// Every table of this copy that holds `text` in any column.
    fn tables_with(&self, text: &str) -> Vec<String> {
        self.engine
            .read_with(|conn| {
                let names: Vec<String> = conn
                    .prepare("SELECT name FROM sqlite_master WHERE type='table'")?
                    .query_map([], |row| row.get(0))?
                    .collect::<Result<_, _>>()?;
                let mut found = Vec::new();
                for name in names {
                    let mut rows = conn.prepare(&format!("SELECT * FROM \"{name}\""))?;
                    let columns = rows.column_count();
                    let mut rows = rows.query([])?;
                    while let Some(row) = rows.next()? {
                        if (0..columns).any(|column| {
                            let bytes = match row.get_ref_unwrap(column) {
                                rusqlite::types::ValueRef::Text(bytes)
                                | rusqlite::types::ValueRef::Blob(bytes) => bytes,
                                _ => &[],
                            };
                            String::from_utf8_lossy(bytes).contains(text)
                        }) {
                            found.push(name.clone());
                            break;
                        }
                    }
                }
                Ok::<_, rusqlite::Error>(found)
            })
            .expect("tables")
    }

    #[track_caller]
    fn holds_what_the_relay_gives(&mut self) {
        let given = self.log.lock().unwrap().comments();
        assert_eq!(self.comments(), given);
    }
}

const LEVELS: [ShareAccess; 3] = [ShareAccess::View, ShareAccess::Comment, ShareAccess::Edit];

fn at(file: usize, path: &str) -> Row {
    Row::File(file, Some(path.to_owned()))
}

fn thread(file: usize, thread: &str) -> Row {
    Row::Thread(file, thread.to_owned())
}

fn say(thread: &str, message: &str) -> Row {
    Row::Say(thread.to_owned(), message.to_owned())
}

fn erase(thread: &str, message: &str) -> Row {
    Row::Erase(thread.to_owned(), message.to_owned())
}

fn react(thread: &str, message: &str, on: bool) -> Row {
    Row::React(thread.to_owned(), message.to_owned(), on)
}

/// Rows that have nothing to do with the share, to fill pages.
fn elsewhere(rows: usize) -> impl Iterator<Item = Row> {
    (0..rows).map(|_| at(99, "private/other.md"))
}

#[test]
fn comments_from_while_a_file_was_away_come_with_the_file() {
    for access in LEVELS {
        for between in [0, 1, PAGE, 3 * PAGE] {
            let mut copy = Copy::new(access);
            copy.write([at(1, "docs/plan.md"), thread(1, "t"), say("t", "first")]);
            copy.pull();
            copy.holds_what_the_relay_gives();
            for round in 0..3 {
                // Not pulled yet when the file leaves.
                copy.write([say("t", &format!("before {round}"))]);
                copy.write(elsewhere(between));
                copy.write([at(1, "private/plan.md")]);
                copy.pull();
                copy.write([
                    say("t", &format!("away {round}")),
                    say("t", &format!("gone {round}")),
                    react("t", "first", round % 2 == 0),
                    react("t", &format!("away {round}"), true),
                ]);
                copy.write(elsewhere(between));
                copy.pull();
                if round == 1 {
                    copy.restart();
                }
                copy.write([
                    erase("t", &format!("gone {round}")),
                    at(1, "docs/plan.md"),
                    say("t", &format!("back {round}")),
                ]);
                copy.pull();
                copy.holds_what_the_relay_gives();
            }
            assert_eq!(copy.comments().len(), 13);
        }
    }
}

#[test]
fn a_file_renamed_and_saved_before_the_pull_keeps_its_comments() {
    for access in LEVELS {
        for between in [0, 1, PAGE] {
            let mut copy = Copy::new(access);
            copy.write([at(1, "docs/plan.md"), thread(1, "t"), say("t", "first")]);
            copy.pull();
            copy.write([
                at(1, "docs/renamed.md"),
                say("t", "reply"),
                thread(1, "second"),
                say("second", "another"),
                react("t", "first", true),
                react("t", "reply", true),
                react("t", "reply", false),
                say("second", "gone"),
                erase("second", "gone"),
            ]);
            copy.write(elsewhere(between));
            copy.write([at(1, "docs/renamed.md"), say("t", "after the save")]);
            copy.pull();
            copy.holds_what_the_relay_gives();
            assert_eq!(copy.comments().len(), 5);
        }
    }
}

/// A page that names the comment is read while the file is shared, and the
/// file leaves and returns before the next page.
#[test]
fn a_file_that_moves_between_two_pages_keeps_its_comments() {
    for access in LEVELS {
        for away_at in 0..5 {
            let mut copy = Copy::new(access);
            copy.write([at(1, "docs/plan.md"), thread(1, "t"), say("t", "0")]);
            copy.pull();
            copy.write((1..4 * PAGE).map(|n| say("t", &n.to_string())));
            for page in 0.. {
                if page == away_at {
                    copy.write([at(1, "private/plan.md"), say("t", "away")]);
                }
                if page == away_at + 1 {
                    copy.write([at(1, "docs/plan.md"), say("t", "back")]);
                }
                if !copy.page(true).expect("page") && page > away_at {
                    break;
                }
            }
            copy.holds_what_the_relay_gives();
        }
    }
}

/// The relay gave this comment, and its file never comes.
#[test]
fn nothing_shows_of_a_comment_whose_file_never_comes() {
    for access in LEVELS {
        let mut copy = Copy::new(access);
        copy.write([at(1, "docs/plan.md"), thread(1, "t"), say("t", "first")]);
        copy.pull();
        let thread_op = |seq, id: &str, path: &str| {
            served(
                "owner",
                seq,
                "chat.thread.create",
                json!({"threadId": id, "title": "SECRET title", "createdAtMs": 1, "linkedAtMs": 1,
                    "linkedObjectId": token(2), "linkedPathHint": path}),
            )
        };
        let mut message = thread_message(11, "waits", "SECRET id").payload;
        message["body"] = json!("SECRET @owner");
        message["authorDisplayName"] = json!("SECRET name");
        let page = view_page(
            vec![
                thread_op(10, "waits", "docs/film.mov"),
                served("owner", 11, "chat.message.append", message.clone()),
                served(
                    "owner",
                    12,
                    "chat.reaction.set",
                    json!({"reactionId": "SECRET", "threadId": "waits", "messageId": "SECRET id",
                        "emoji": "\u{1f44d}", "authorId": "owner", "authorKind": "human",
                        "authorDisplayName": "SECRET name", "state": "added", "atMs": 1}),
                ),
                served(
                    "owner",
                    13,
                    "chat.attachment.add",
                    json!({"attachmentId": "SECRET", "threadId": "waits", "messageId": "SECRET id",
                        "targetKind": "file", "createdAtMs": 1}),
                ),
                thread_op(14, "outside", "private/plan.md"),
            ],
            100,
            false,
        );
        let mut relay = PagedShareRelay::new([], [(3, page), (100, view_page(vec![], 100, false))]);
        relay.view_log = None;
        let client = RelaySyncClient::new(relay);
        for refused in [vec![14], vec![]] {
            let pull = client
                .pull_share_view(&mut copy.engine, "ws", "share", &copy.grant, &NoFaults)
                .expect("share pull");
            let seqs: Vec<_> = pull.refusals.iter().map(|op| op.origin_seq).collect();
            assert_eq!(
                seqs, refused,
                "only the thread outside the grant is refused"
            );
            client
                .commit_share_view_cursor(&mut copy.engine, "ws", &pull.pending_cursor, &NoFaults)
                .expect("commit cursor");
        }
        assert!(
            copy.tables_with("SECRET").is_empty(),
            "{:?}",
            copy.tables_with("SECRET")
        );
        assert!(!copy.tables_with("body of first").is_empty());
    }
}

#[test]
fn a_copy_from_before_this_build_gets_back_what_it_lost() {
    for access in LEVELS {
        let mut copy = Copy::new(access);
        copy.write([
            at(1, "docs/plan.md"),
            thread(1, "t"),
            say("t", "first"),
            at(2, "docs/other.md"),
            thread(2, "u"),
            say("u", "other"),
        ]);
        copy.pull();
        copy.write([
            at(1, "private/plan.md"),
            at(2, "private/other.md"),
            say("t", "lost"),
        ]);
        copy.pull();
        copy.write([say("u", "lost too")]);
        copy.write(elsewhere(2 * PAGE));
        copy.write([at(1, "docs/plan.md"), say("t", "later")]);
        // As an older build left it: past the lost comments, with no mark.
        copy.engine
            .write_with(&NoFaults, |tx| {
                tx.execute("DELETE FROM share_view_fences WHERE share_id<>'share'", [])
                    .map_err(SyncError::persist)
            })
            .unwrap();
        copy.pull();
        copy.holds_what_the_relay_gives();
        // The other file is still away when the new build starts.
        copy.write([at(2, "docs/other.md")]);
        copy.pull();
        copy.holds_what_the_relay_gives();
        assert_eq!(copy.comments().len(), 5);
        let end = i64::try_from(copy.log.lock().unwrap().rows.len()).unwrap();
        copy.client.transport().view_pulls.lock().unwrap().clear();
        copy.pull();
        let pulls = copy.client.transport().view_pulls.lock().unwrap().clone();
        assert!(pulls.iter().all(|(cursor, _)| *cursor == end), "{pulls:?}");
    }
}

/// The file leaves again while its comments are read, after any answer, and
/// returns once the relay has left them out.
#[test]
fn a_file_that_leaves_while_its_comments_are_read_again_keeps_them_all() {
    for access in LEVELS {
        for answers in 0..12 {
            let mut copy = Copy::new(access);
            copy.write([at(1, "docs/plan.md"), thread(1, "t"), say("t", "first")]);
            copy.pull();
            copy.write([at(1, "private/plan.md")]);
            copy.write((0..3 * PAGE).map(|n| say("t", &format!("away {n:02}"))));
            copy.pull();
            copy.write([at(1, "docs/plan.md")]);
            copy.meanwhile.lock().unwrap().extend(
                elsewhere(answers)
                    .chain([at(1, "private/plan.md"), say("t", "away again")])
                    .chain([at(1, "docs/plan.md"), say("t", "back")]),
            );
            while copy.page(true).expect("page") || !copy.meanwhile.lock().unwrap().is_empty() {}
            // The last answer can have brought one more row.
            copy.pull();
            copy.holds_what_the_relay_gives();
            assert_eq!(copy.comments().len(), 3 + 3 * PAGE);
        }
    }
}

/// The owner writes one more change after every answer. Each page the copy
/// asks for is used, so a relay that takes any time to answer gets it there.
#[test]
fn a_busy_log_does_not_keep_comments_waiting() {
    for access in LEVELS {
        let mut copy = Copy::new(access);
        copy.write([at(1, "docs/plan.md"), thread(1, "t"), say("t", "first")]);
        copy.pull();
        copy.write([at(1, "private/plan.md")]);
        copy.write((0..6 * PAGE).map(|n| say("t", &format!("away {n:02}"))));
        copy.pull();
        copy.write([at(1, "docs/plan.md")]);
        let news = (0..200).map(|n| at(2 + n % 2, &format!("docs/{n}.md")));
        copy.meanwhile.lock().unwrap().extend(news);
        copy.client.transport().view_pulls.lock().unwrap().clear();
        let mut pages = 0;
        while copy.comments().len() < 1 + 6 * PAGE {
            pages += 1;
            assert!(pages < 20, "its comments still wait after {pages} pages");
            copy.page(true).expect("page");
        }
        let asked = copy.client.transport().view_pulls.lock().unwrap().len();
        assert_eq!(asked, 2 * pages, "each page is asked for once, then read");
    }
}

/// A member's reach or a move across its edge stops these pages as any other.
#[test]
fn a_page_read_again_under_another_reach_applies_nothing() {
    for (signature, newest_move) in [("other", None), ("levels", Some(9))] {
        let mut copy = Copy::new(ShareAccess::Edit);
        copy.grant.scope = crate::ShareScope::Workspace;
        copy.log.lock().unwrap().whole = true;
        copy.grant.reach = Some(crate::ShareReach {
            signature: "levels".to_owned(),
            visibility_signature: "files".to_owned(),
            root_level: Some(ShareAccess::Edit),
            folders: Default::default(),
            group_default: ShareAccess::Edit,
            groups: Default::default(),
        });
        let served = |signature: &str, newest_move| crate::ShareReachSignatures {
            signature: signature.to_owned(),
            visibility_signature: "files".to_owned(),
            log_head: 9,
            newest_move,
        };
        *copy.reach.lock().unwrap() = vec![served("levels", None)];
        copy.write([
            at(1, "docs/plan.md"),
            thread(1, "t"),
            say("t", "first"),
            Row::File(1, None),
        ]);
        copy.pull();
        copy.write((0..2 * PAGE).map(|n| say("t", &format!("away {n:02}"))));
        copy.write([at(1, "docs/plan.md")]);
        while copy.count("path_aliases") == 0 {
            copy.page(true).expect("page");
        }
        copy.engine
            .write_with(&NoFaults, |tx| {
                tx.execute(
                    "UPDATE share_view_fences SET log_head=4 WHERE share_id='share'",
                    [],
                )
                .map_err(SyncError::persist)
            })
            .unwrap();
        // The next answer is under the levels the copy knows, and no later one.
        *copy.reach.lock().unwrap() = vec![served("levels", None), served(signature, newest_move)];
        for _ in 0..6 {
            copy.page(true).expect("page");
        }
        let read = copy.comments();
        assert!(read.len() <= 1 + PAGE, "{read:?}");
    }
}

/// The copy holds the first and the third of three replies, and both its person
/// and an agent have read them.
#[test]
fn a_reply_that_comes_late_stands_where_it_arrived_and_is_unread_once() {
    use dohc_engine_domain::{AgentReader, MarkThreadRead};
    let late = "b @nova";
    let mut copy = Copy::new(ShareAccess::View);
    copy.write([
        at(1, "docs/plan.md"),
        thread(1, "t"),
        say("t", "a"),
        say("t", late),
    ]);
    copy.write([say("t", "c")]);
    copy.pull();
    copy.loses(late);
    let nova = AgentReader::Connected {
        agent_id: "nova".to_owned(),
        handle: "nova".to_owned(),
        requesters: Vec::new(),
        unattributed_counts: true,
    };
    let read = |copy: &mut Copy, count: i64, at: (i64, &str), last: &str| {
        let mut chats = LinkedChatStore::new(&mut copy.engine);
        let person = MarkThreadRead {
            workspace_id: "ws".to_owned(),
            thread_id: "t".to_owned(),
            up_to_sequence: count,
            expected_revision: None,
            replication_owner_user_id: None,
            now_ms: 5_000,
        };
        chats.mark_thread_read(&person, &NoFaults).expect("person");
        let (time, id) = at;
        chats
            .mark_thread_read_by_agent(
                "ws",
                &nova,
                "t",
                time,
                id,
                Some(last),
                None,
                5_000,
                &NoFaults,
            )
            .expect("agent");
    };
    let unread = |copy: &mut Copy| {
        let chats = LinkedChatStore::new(&mut copy.engine);
        let requests = chats.list_agent_unread_requests("ws", &nova, None, 10);
        let requests: Vec<_> = requests
            .expect("requests")
            .into_iter()
            .map(|it| it.message_id)
            .collect();
        let threads = chats
            .list_unread_file_threads("ws", None, 10)
            .expect("threads");
        let person = threads
            .iter()
            .map(|it| it.message_count - it.last_read_sequence)
            .sum::<i64>();
        (person, requests)
    };
    read(&mut copy, 2, (1_004, "c"), "c");
    assert_eq!(unread(&mut copy), (0, vec![]));
    copy.pull();
    let chats = LinkedChatStore::new(&mut copy.engine);
    let page = chats.list_messages("ws", "t", 10, None).expect("messages");
    let ids: Vec<_> = page
        .messages
        .into_iter()
        .map(|message| message.message_id)
        .collect();
    assert_eq!(ids, ["a", "c", late]);
    assert_eq!(unread(&mut copy), (1, vec![late.to_owned()]));
    read(&mut copy, 3, (1_004, "c"), late);
    assert_eq!(unread(&mut copy), (0, vec![]));
}

/// The owner's computer sends the comments first, as for a note that is still
/// open there, and the copy reads on in between.
#[test]
fn comments_sent_before_their_file_come_with_it() {
    for access in LEVELS {
        for between in [0, 2 * PAGE] {
            let mut copy = Copy::new(access);
            copy.write([at(2, "docs/other.md"), thread(1, "t"), say("t", "first")]);
            copy.pull();
            copy.write([say("t", "second")]);
            copy.write(elsewhere(between));
            copy.pull();
            assert!(
                copy.tables_with("body of first").is_empty(),
                "nothing told of them"
            );
            // A viewer gets another thread before the file, whose save is the current one.
            copy.write([at(1, "docs/plan.md"), thread(1, "u"), say("u", "third")]);
            copy.write([at(1, "docs/plan.md")]);
            copy.pull();
            copy.holds_what_the_relay_gives();
            assert_eq!(copy.comments().len(), 3);
            // Its next save asks for nothing again.
            copy.write([at(1, "docs/plan.md")]);
            copy.client.transport().view_pulls.lock().unwrap().clear();
            copy.pull();
            let pulls = copy.client.transport().view_pulls.lock().unwrap().clone();
            assert!(pulls.iter().all(|(cursor, _)| *cursor > 4), "{pulls:?}");
        }
    }
}

/// The pages read again for one file hold the first comments of another, which
/// no page gave before.
#[test]
fn files_that_wait_at_different_places_each_keep_theirs() {
    for access in LEVELS {
        for between in [0, PAGE] {
            let mut copy = Copy::new(access);
            copy.write([at(1, "docs/a.md"), thread(1, "one"), at(3, "docs/c.md")]);
            copy.pull();
            copy.write([at(1, "private/a.md"), at(3, "private/c.md")]);
            copy.write([thread(2, "two"), say("two", "early"), say("one", "away")]);
            copy.write(elsewhere(between));
            copy.pull();
            copy.write([at(1, "docs/a.md")]);
            copy.write(elsewhere(between));
            copy.write([at(2, "docs/b.md"), at(2, "private/b.md")]);
            copy.pull();
            copy.write([at(3, "docs/c.md"), say("two", "late"), at(2, "docs/b.md")]);
            copy.pull();
            copy.holds_what_the_relay_gives();
            assert_eq!(copy.comments().len(), 3);
        }
    }
}

/// The first comments on a file are given while another's are read again, and
/// the file itself only after that.
#[test]
fn comments_given_while_others_are_read_again_wait_from_their_own_place() {
    for access in LEVELS {
        let mut copy = Copy::new(access);
        copy.log.lock().unwrap().silent = true;
        copy.write([at(1, "docs/a.md"), thread(1, "one"), at(1, "private/a.md")]);
        copy.write([thread(2, "two"), say("two", "early")]);
        copy.write(elsewhere(2 * PAGE));
        copy.pull();
        copy.write([at(1, "docs/a.md")]);
        copy.meanwhile.lock().unwrap().push_back(at(2, "docs/b.md"));
        copy.pull();
        copy.holds_what_the_relay_gives();
        assert_eq!(copy.comments().len(), 1);
    }
}

/// A first pull of one page goes back before it ever committed a cursor.
#[test]
fn a_first_pull_of_one_page_goes_back() {
    let mut copy = Copy::new(ShareAccess::View);
    copy.write([thread(1, "t"), say("t", "first"), at(1, "docs/plan.md")]);
    assert!(copy.page(true).expect("page"));
    assert_eq!(
        copy.count("share_view_cursors"),
        1,
        "it is a received share"
    );
    copy.pull();
    copy.holds_what_the_relay_gives();
}

/// The one read of a copy from before this build changes only what it lacks.
#[test]
fn reading_again_changes_nothing_the_copy_has() {
    for access in LEVELS {
        let mut copy = Copy::new(access);
        // The older build kept no record of the removal, which found no file.
        copy.write([at(1, "docs/plan.md"), at(1, "private/plan.md")]);
        copy.write([at(1, "docs/plan.md"), thread(1, "t")]);
        for n in 0..4 * PAGE {
            let id = format!("m{n:02}");
            copy.write([say("t", &id), react("t", &id, true)]);
            copy.write([Row::Poll("t".into(), id.clone(), 50)]);
            copy.write([Row::Decide("t".into(), id.clone(), false, 60)]);
            copy.write([Row::Attach("t".into(), id.clone()), react("t", &id, false)]);
        }
        copy.write([say("t", "gone"), erase("t", "gone")]);
        copy.pull();
        copy.loses("m07");
        let (journal, rows) = (copy.count("replication_log"), copy.comments());
        let moments = copy.count("moments");
        while copy.page(true).expect("page") {
            for row in &rows {
                assert!(copy.comments().contains(row), "{row:?} changed meanwhile");
            }
        }
        copy.holds_what_the_relay_gives();
        assert_eq!(copy.count("replication_log"), journal + 6, "what it lost");
        assert_eq!(copy.count("moments"), moments, "no file changed");
    }
}

/// Every point where a write can stop, in a copy that catches up on a random
/// log with comments of all kinds.
#[test]
fn a_stop_at_any_point_ends_with_what_a_new_copy_has() {
    let mut points = 0;
    for (seed, access) in (1..).zip(LEVELS) {
        let mut roll = dice(seed);
        let mut held = Copy::new(access);
        let mut mix = Mix::default();
        for _ in 0..25 {
            held.write(mix.row(&mut roll));
        }
        held.pull();
        for _ in 0..25 {
            held.write(mix.row(&mut roll));
        }
        let expected = held.fresh().comments();
        drop(held.engine);
        for point in 1.. {
            let scratch = ScratchDir::new().expect("scratch");
            let database = engine_db_path(&scratch).expect("path");
            std::fs::copy(&held.database, &database).expect("copy the store");
            let engine = EngineStore::open(&database, 1).expect("open");
            let mut copy = Copy::of(scratch, database, engine, access);
            copy.write(held.log.lock().unwrap().rows.clone());
            copy.faults = Arc::new(CrashAt(AtomicUsize::new(point)));
            let stopped = loop {
                match copy.page(true) {
                    Ok(true) => {}
                    Ok(false) => break false,
                    Err(_) => break true,
                }
            };
            copy.restart();
            copy.pull();
            assert_eq!(copy.comments(), expected, "stopped at {point}, {access:?}");
            copy.holds_what_the_relay_gives();
            if !stopped {
                points += point;
                break;
            }
        }
    }
    assert!(points > 80, "only {points} points");
}

fn dice(seed: u64) -> impl FnMut(usize) -> usize {
    let mut state = seed;
    move |sides| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        usize::try_from(state % sides as u64).unwrap()
    }
}

/// Rows an owner could write, each on what the rows before it made.
#[derive(Default)]
struct Mix {
    rows: usize,
    threads: Vec<String>,
    messages: Vec<(String, String)>,
}

impl Mix {
    fn row(&mut self, roll: &mut impl FnMut(usize) -> usize) -> Option<Row> {
        self.rows += 1;
        let (now, file) = (self.rows, roll(3));
        if self.threads.is_empty() || roll(9) == 0 {
            self.threads.push(format!("t{now:03}"));
            return Some(thread(file, &format!("t{now:03}")));
        }
        let on = self.threads[roll(self.threads.len())].clone();
        let to = (!self.messages.is_empty()).then(|| roll(self.messages.len()));
        let message = |mix: &Self| mix.messages[to.unwrap()].clone();
        Some(match roll(16) {
            0 | 1 => at(file, &format!("docs/{file}-{}.md", roll(3))),
            2 | 3 => at(file, &format!("private/{file}.md")),
            4 if roll(3) == 0 => Row::File(file, None),
            5 => Row::Bad(on),
            6 | 7 if to.is_some() => {
                let (thread, message) = message(self);
                Row::React(thread, message, roll(2) == 0)
            }
            8 | 9 if to.is_some() => {
                let (thread, message) = message(self);
                // A time of its own: two owners' devices never tie here.
                let time = i64::try_from(roll(500) * 1_000 + now).unwrap();
                Row::Decide(thread, message, roll(2) == 0, time)
            }
            10 if to.is_some() && roll(2) == 0 => {
                let (thread, message) = message(self);
                Row::Poll(thread, message, i64::try_from(now).unwrap())
            }
            10 if to.is_some() => {
                let (thread, message) = message(self);
                Row::Attach(thread, message)
            }
            11 if to.is_some() => {
                let (thread, message) = self.messages.swap_remove(to.unwrap());
                Row::Erase(thread, message)
            }
            _ => {
                self.messages.push((on.clone(), format!("m{now:03}")));
                Row::Say(on, format!("m{now:03}"))
            }
        })
    }
}

/// Moves in and out, renames, saves, comments of all kinds, pages at any time,
/// pages read twice, a relay that stops answering, crashes, and restarts.
#[test]
fn a_random_mix_ends_with_what_the_relay_gives() {
    for seed in 1..=10_u64 {
        let mut roll = dice(seed);
        let access = LEVELS[roll(3)];
        let mut copy = Copy::new(access);
        if roll(3) == 0 {
            copy.grant.scope = crate::ShareScope::Workspace;
            copy.log.lock().unwrap().whole = true;
        }
        let mut mix = Mix::default();
        for _ in 0..200 {
            match roll(16) {
                0 => copy.pull(),
                1 => {
                    *copy.answers.lock().unwrap() = Some(roll(3));
                    let _ = copy.page(true);
                    *copy.answers.lock().unwrap() = None;
                }
                2 => copy.restart(),
                3 => {
                    copy.faults = Arc::new(CrashAt(AtomicUsize::new(1 + roll(30))));
                    let _ = copy.page(true);
                    copy.restart();
                }
                4 | 5 => {
                    let commit = roll(4) > 0;
                    copy.page(commit).expect("page");
                }
                6 => {
                    let file = roll(3);
                    let moves =
                        ["private", "docs"].map(|root| at(file, &format!("{root}/{file}.md")));
                    copy.meanwhile
                        .lock()
                        .unwrap()
                        .extend(moves.into_iter().skip(roll(2)));
                }
                // The copy is rebuilt from nothing, as a member's is.
                7 if roll(4) == 0 => copy = copy.fresh(),
                _ => copy.write(mix.row(&mut roll)),
            }
        }
        while copy.page(true).expect("page") || !copy.meanwhile.lock().unwrap().is_empty() {}
        // The last answer can have brought one more row.
        copy.pull();
        let given = copy.log.lock().unwrap().comments();
        assert_eq!(copy.comments(), given, "seed {seed} at {access:?}");
        assert_eq!(copy.fresh().comments(), given, "a new copy, seed {seed}");
    }
}
