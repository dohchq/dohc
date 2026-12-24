//! The open questions a home's own agents asked its owner, across its chats.
//! None of their words: a reader shows a question after it reads the thread.
//!
//! The owner's agent asked a question when its message has the owner's account,
//! or has none. A message with no account was written on this computer: it is
//! never journaled, and the relay refuses a message without its sender's
//! account. A name never counts.
//!
//! A question left out by a rule here isn't counted as missing. Only a limit
//! sets `truncated`.

use super::{
    ChatThreadLane, LinkedChatStore, normalize_author_user_id, persisted_nonnegative_safe,
};
use crate::error::DomainError;
use dohc_engine_files::policy::{PathClassification, classify_engine_file_path_for_read};
use rusqlite::{Connection, params};
use std::collections::HashMap;

/// The most open questions one read lists.
pub const OPEN_QUESTIONS_MAX: usize = 200;

struct Limits {
    /// Decisions walked, open or not.
    decisions: usize,
    /// Open decisions whose message is looked up, whoever asked.
    open: usize,
    listed: usize,
}

const LIMITS: Limits = Limits {
    decisions: 100_000,
    open: 10_000,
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
            let asked_at_ms: i64 = row.get(0).map_err(DomainError::sql_corrupt)?;
            let lane: String = row.get(4).map_err(DomainError::sql_corrupt)?;
            if !persisted_nonnegative_safe(asked_at_ms) {
                truncated = true;
                continue;
            }
            asked.push(Asked {
                question: OpenQuestion {
                    thread_id,
                    message_id,
                    asked_at_ms,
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

    let mut files = HashMap::<String, FilePaths>::new();
    let mut questions = Vec::new();
    for Asked {
        question,
        object_id,
        path_hint,
    } in asked
    {
        if !file_is_shown(
            conn,
            workspace_id,
            object_id,
            path_hint.as_deref(),
            &mut files,
        )? {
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

/// What the paths this copy knows for one file say about showing its chats.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FilePaths {
    Shown,
    Hidden,
    Unknown,
}

fn is_hidden(path: &str) -> bool {
    classify_engine_file_path_for_read(path) != PathClassification::Tracked
}

/// A chat on a hidden file is hidden, and so is one whose file has no path
/// this copy knows. The desktop's chat wakes follow the same rule.
fn file_is_shown(
    conn: &Connection,
    workspace_id: &str,
    object_id: Option<String>,
    path_hint: Option<&str>,
    files: &mut HashMap<String, FilePaths>,
) -> Result<bool, DomainError> {
    if path_hint.is_some_and(is_hidden) {
        return Ok(false);
    }
    let Some(object_id) = object_id else {
        return Ok(true);
    };
    let paths = match files.get(&object_id) {
        Some(paths) => *paths,
        None => {
            let paths = file_paths(conn, workspace_id, &object_id)?;
            files.insert(object_id, paths);
            paths
        }
    };
    Ok(match paths {
        FilePaths::Shown => true,
        FilePaths::Hidden => false,
        FilePaths::Unknown => path_hint.is_some(),
    })
}

/// The file's paths now, or for a deleted file its last path and the paths
/// every chat on it recorded.
fn file_paths(
    conn: &Connection,
    workspace_id: &str,
    object_id: &str,
) -> Result<FilePaths, DomainError> {
    let paths = |sql: &str| -> Result<Vec<String>, DomainError> {
        conn.prepare_cached(sql)
            .map_err(DomainError::sql_corrupt)?
            .query_map(params![workspace_id, object_id], |row| row.get(0))
            .map_err(DomainError::sql_corrupt)?
            .collect::<Result<_, _>>()
            .map_err(DomainError::sql_corrupt)
    };
    let mut known =
        paths("SELECT DISTINCT path FROM path_aliases WHERE workspace_id = ?1 AND object_id = ?2")?;
    if known.is_empty() {
        known = paths(
            "SELECT path FROM moments WHERE workspace_id = ?1 AND object_id = ?2 \
             ORDER BY moment_order DESC LIMIT 1",
        )?;
        known.extend(paths(
            "SELECT DISTINCT linked_path_hint FROM chat_threads \
             WHERE workspace_id = ?1 AND linked_object_id = ?2 AND linked_path_hint IS NOT NULL",
        )?);
    }
    Ok(if known.is_empty() {
        FilePaths::Unknown
    } else if known.iter().any(|path| is_hidden(path)) {
        FilePaths::Hidden
    } else {
        FilePaths::Shown
    })
}
