//! The open questions a home's own agents asked its owner, across its chats.
//! None of their words: a reader shows a question after it reads the thread.
//!
//! The owner's agent asked a question when its message has the owner's account,
//! or has none. An agent's message with no account was written on this computer: it is
//! never journaled, and the relay refuses one without its sender's
//! account. The home trusts its own relay for that: applying a pulled message
//! doesn't check it again. A name never counts.
//!
//! A question left out by a rule here isn't counted as missing. Only a limit,
//! or a question whose IDs the desktop can't open or whose time the answer can't
//! hold, sets `truncated`.

use super::{
    ChatThreadLane, LinkedChatStore, normalize_author_user_id, persisted_nonnegative_safe,
};
use crate::error::DomainError;
use dohc_engine_files::policy::{PathClassification, classify_engine_file_path_for_read};
use rusqlite::{Connection, params};
use std::collections::HashMap;

/// The most open questions one read lists.
pub const OPEN_QUESTIONS_MAX: usize = 200;

/// The longest ID the desktop opens a thread or message by (`OPAQUE_ID` in its
/// bridge contract).
const DESKTOP_ID_UTF16_UNITS: usize = 200;

struct Limits {
    /// Decisions walked, open or not.
    decisions: usize,
    /// Open decisions whose message is looked up, whoever asked.
    open: usize,
    /// Rows read to tell whether the questions' files are hidden.
    paths: usize,
    listed: usize,
}

const LIMITS: Limits = Limits {
    decisions: 100_000,
    open: 10_000,
    paths: 50_000,
    listed: OPEN_QUESTIONS_MAX,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenQuestion {
    pub thread_id: String,
    pub message_id: String,
    pub asked_at_ms: i64,
    /// The thread's channel, or `None` for a chat on a file.
    pub channel_id: Option<String>,
    pub lane: ChatThreadLane,
}

/// Newest first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenQuestions {
    pub questions: Vec<OpenQuestion>,
    /// There are, or may be, more than it lists.
    pub truncated: bool,
}

impl LinkedChatStore<'_> {
    /// `owner_user_id` is the account that owns the home, or `None` for a home
    /// that never synced. The caller reads it from its own records.
    pub fn open_questions(
        &self,
        workspace_id: &str,
        owner_user_id: Option<&str>,
    ) -> Result<OpenQuestions, DomainError> {
        let owner = normalize_author_user_id(owner_user_id)?;
        self.store
            .read_with(|conn| read(conn, workspace_id, owner.as_deref(), &LIMITS))
    }
}

struct Asked {
    question: OpenQuestion,
    object_id: Option<String>,
    path_hint: Option<String>,
}

fn read(
    conn: &Connection,
    workspace_id: &str,
    owner: Option<&str>,
    limits: &Limits,
) -> Result<OpenQuestions, DomainError> {
    let mut truncated = false;
    let mut open = Vec::<(String, String)>::new();
    {
        // The index holds every column this walk reads.
        let mut stmt = conn
            .prepare_cached(
                "SELECT state = 'open', thread_id, message_id \
                 FROM chat_decisions INDEXED BY idx_chat_decisions_thread_state \
                 WHERE workspace_id = ?1 LIMIT ?2",
            )
            .map_err(DomainError::sql_corrupt)?;
        let walk = i64::try_from(limits.decisions + 1).unwrap_or(i64::MAX);
        let mut rows = stmt
            .query(params![workspace_id, walk])
            .map_err(DomainError::sql_corrupt)?;
        let mut walked = 0;
        while let Some(row) = rows.next().map_err(DomainError::sql_corrupt)? {
            walked += 1;
            if walked > limits.decisions {
                truncated = true;
                break;
            }
            if !row.get::<_, bool>(0).map_err(DomainError::sql_corrupt)? {
                continue;
            }
            if open.len() == limits.open {
                truncated = true;
                break;
            }
            open.push((
                row.get(1).map_err(DomainError::sql_corrupt)?,
                row.get(2).map_err(DomainError::sql_corrupt)?,
            ));
        }
    }

    let mut asked = Vec::<Asked>::new();
    {
        // A joined Group's authors are vouched for by another person's relay,
        // and nothing here records who is in a direct message.
        let mut stmt = conn
            .prepare_cached(
                "SELECT m.created_at_ms, t.linked_object_id, t.linked_path_hint, t.channel_id, t.lane \
                 FROM chat_messages m \
                 JOIN chat_threads t \
                   ON t.workspace_id = m.workspace_id AND t.thread_id = m.thread_id \
                 WHERE m.workspace_id = ?1 AND m.message_id = ?2 AND m.thread_id = ?3 \
                   AND m.author_kind = 'agent' AND m.deleted_at_ms IS NULL \
                   AND (m.author_user_id IS NULL OR m.author_user_id = ?4) \
                   AND (t.channel_id IS NULL OR EXISTS( \
                     SELECT 1 FROM chat_channels c \
                     WHERE c.workspace_id = t.workspace_id AND c.channel_id = t.channel_id \
                       AND c.kind IN ('channel', 'agent') \
                       AND NOT EXISTS(SELECT 1 FROM chat_channel_placeholders p \
                         WHERE p.workspace_id = c.workspace_id AND p.channel_id = c.channel_id) \
                       AND NOT EXISTS(SELECT 1 FROM chat_channel_wire_ids w \
                         JOIN chat_joined_channels j \
                           ON j.workspace_id = w.workspace_id AND j.wire_id = w.wire_id \
                         WHERE w.workspace_id = c.workspace_id AND w.channel_id = c.channel_id)))",
            )
            .map_err(DomainError::sql_corrupt)?;
        for (thread_id, message_id) in open {
            let mut rows = stmt
                .query(params![workspace_id, message_id, thread_id, owner])
                .map_err(DomainError::sql_corrupt)?;
            let Some(row) = rows.next().map_err(DomainError::sql_corrupt)? else {
                continue;
            };
            let lane: String = row.get(4).map_err(DomainError::sql_corrupt)?;
            asked.push(Asked {
                question: OpenQuestion {
                    thread_id,
                    message_id,
                    asked_at_ms: row.get(0).map_err(DomainError::sql_corrupt)?,
                    channel_id: row.get(3).map_err(DomainError::sql_corrupt)?,
                    lane: ChatThreadLane::from_db(&lane)?,
                },
                object_id: row.get(1).map_err(DomainError::sql_corrupt)?,
                path_hint: row.get(2).map_err(DomainError::sql_corrupt)?,
            });
        }
    }
    asked.sort_unstable_by(|a, b| {
        (b.question.asked_at_ms, &b.question.message_id)
            .cmp(&(a.question.asked_at_ms, &a.question.message_id))
    });

    let mut files = Files {
        conn,
        workspace_id,
        active_version: conn
            .query_row(
                "SELECT COALESCE( \
                   (SELECT version_id FROM active_versions WHERE workspace_id = ?1), \
                   (SELECT main_version_id FROM versioned_workspaces WHERE workspace_id = ?1))",
                [workspace_id],
                |row| row.get(0),
            )
            .map_err(DomainError::sql_corrupt)?,
        shown: HashMap::new(),
        paths_left: limits.paths,
    };
    let mut questions = Vec::new();
    for Asked {
        question,
        object_id,
        path_hint,
    } in asked
    {
        match files.shows(object_id, path_hint.as_deref())? {
            Some(true) => {}
            Some(false) => continue,
            None => {
                truncated = true;
                break;
            }
        }
        // One the desktop couldn't parse would lose it the whole list, and it
        // couldn't open one with a longer ID.
        if !question.fits_the_answer() {
            truncated = true;
            continue;
        }
        if questions.len() == limits.listed {
            truncated = true;
            break;
        }
        questions.push(question);
    }
    Ok(OpenQuestions {
        questions,
        truncated,
    })
}

impl OpenQuestion {
    fn fits_the_answer(&self) -> bool {
        let fits = |id: &str| !id.is_empty() && id.encode_utf16().count() <= DESKTOP_ID_UTF16_UNITS;
        persisted_nonnegative_safe(self.asked_at_ms)
            && fits(&self.thread_id)
            && fits(&self.message_id)
            && self.channel_id.as_deref().is_none_or(fits)
    }
}

fn is_hidden(path: &str) -> bool {
    classify_engine_file_path_for_read(path) != PathClassification::Tracked
}

/// Which files the questions are on show their chats.
struct Files<'a> {
    conn: &'a Connection,
    workspace_id: &'a str,
    /// `None` before the home has files.
    active_version: Option<String>,
    shown: HashMap<String, bool>,
    paths_left: usize,
}

impl Files<'_> {
    /// A chat on a hidden file is hidden, and so is one whose file has no path
    /// this copy knows. The desktop's chat wakes follow the same rule. `None`
    /// when no more paths may be read.
    fn shows(
        &mut self,
        object_id: Option<String>,
        path_hint: Option<&str>,
    ) -> Result<Option<bool>, DomainError> {
        if path_hint.is_some_and(is_hidden) {
            return Ok(Some(false));
        }
        let Some(object_id) = object_id else {
            return Ok(Some(true));
        };
        if let Some(shown) = self.shown.get(&object_id) {
            return Ok(Some(*shown));
        }
        let shown = self.read(&object_id)?;
        if let Some(shown) = shown {
            self.shown.insert(object_id, shown);
        }
        Ok(shown)
    }

    /// By the file's paths in every version. One deleted from the active
    /// version also goes by its last paths and those every chat on it recorded.
    fn read(&mut self, object_id: &str) -> Result<Option<bool>, DomainError> {
        let mut known = false;
        for source in [Source::Paths, Source::Moments, Source::Chats] {
            let mut stmt = self
                .conn
                .prepare_cached(source.sql())
                .map_err(DomainError::sql_corrupt)?;
            let mut rows = stmt
                .query(params![self.workspace_id, object_id, self.active_version])
                .map_err(DomainError::sql_corrupt)?;
            let mut in_active = false;
            let mut newest = true;
            while let Some(row) = rows.next().map_err(DomainError::sql_corrupt)? {
                if self.paths_left == 0 {
                    return Ok(None);
                }
                self.paths_left -= 1;
                let path: Option<String> = row.get(0).map_err(DomainError::sql_corrupt)?;
                let active: bool = row.get(1).map_err(DomainError::sql_corrupt)?;
                in_active |= active;
                let counts = source != Source::Moments || newest || active;
                newest = false;
                if let Some(path) = path.filter(|_| counts) {
                    if is_hidden(&path) {
                        return Ok(Some(false));
                    }
                    known = true;
                }
                if source == Source::Moments && active {
                    break;
                }
            }
            if source == Source::Paths && in_active {
                break;
            }
        }
        Ok(Some(known))
    }
}

/// Where a file's paths are read from, in order.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    Paths,
    /// The last change in any version and the last in the active one, by the
    /// engine's order: the times come from the clocks of several computers.
    Moments,
    Chats,
}

impl Source {
    /// Each names its index: left to choose, SQLite reads every path in the
    /// workspace for one file. Each row read counts, with a path or without.
    fn sql(self) -> &'static str {
        match self {
            Self::Paths => {
                "SELECT path, version_id IS ?3 \
                 FROM path_aliases INDEXED BY idx_path_aliases_workspace_object \
                 WHERE workspace_id = ?1 AND object_id = ?2"
            }
            Self::Moments => {
                "SELECT path, version_id IS ?3 \
                 FROM moments INDEXED BY idx_moments_object_order \
                 WHERE workspace_id = ?1 AND object_id = ?2 ORDER BY moment_order DESC"
            }
            Self::Chats => {
                "SELECT linked_path_hint, ?3 IS NULL \
                 FROM chat_threads INDEXED BY idx_chat_threads_linked_file \
                 WHERE workspace_id = ?1 AND linked_object_id = ?2"
            }
        }
    }
}
