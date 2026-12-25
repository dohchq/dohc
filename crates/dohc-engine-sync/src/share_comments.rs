//! Which files' comments a share view reads again.
//!
//! A share's log can hold a comment before its file, and the relay gives a
//! file's comments only while the share holds the file. So a copy marks each
//! file that isn't here, and stores nothing of its comments. At the end of the
//! log, the view's cursor goes back to the first mark whose file is here. The
//! pages from there apply only the comments of marked files that the copy lacks.
//!
//! Rows of `share_view_fences`, under names that no share id can have:
//! - `end:<share>`: the end of the log when no mark was left to read. The relay
//!   may have left out a file's comments anywhere past it.
//! - `read:<share>`: the end that the cursor went back from. The pages up to
//!   there are read again, and say nothing of the files they change.
//! - `mark:<share>:<file>`: twice the place to read that file's comments from,
//!   plus one while the pages from there are read and the file has stayed. With
//!   no file it stands for every file, for a copy from before this build.

use dohc_engine_storage::{EngineStore, FaultInjector, TxnOutcome};
use rusqlite::{Connection, OptionalExtension, ToSql, params, types::FromSql};
use serde_json::Value;

use crate::relay::received_object_token;
use crate::share::{
    enforce_share_view_boundary, enforce_share_view_thread_create, is_share_view_chat_kind,
};
use crate::{CursorKind, ReplicationEnvelope, ShareBoundary, SyncError, read_share_cursor};

/// The files of the copy as `a`.
const FILES: &str = "FROM path_aliases a JOIN versioned_workspaces w \
    ON w.workspace_id=a.workspace_id AND w.main_version_id=a.version_id WHERE a.workspace_id=?1";

pub(crate) struct ShareLog<'a> {
    pub workspace_id: &'a str,
    pub share_id: &'a str,
    pub faults: &'a dyn FaultInjector,
}

/// What the log says to a pull: the `end` row, and how far the copy has read.
#[derive(Clone, Copy)]
pub(crate) struct Read {
    end: i64,
    read: i64,
}

impl Read {
    /// Whether the copy has read `op`, and applied and reported its file change.
    pub fn holds(self, op: &ReplicationEnvelope) -> bool {
        op.relay_seq.is_some_and(|seq| seq <= self.read)
    }
}

impl ShareLog<'_> {
    /// A copy from before this build reads all of its log again once.
    pub fn open(&self, store: &mut EngineStore) -> Result<Read, SyncError> {
        let cursor = read_share_cursor(
            store,
            self.workspace_id,
            self.share_id,
            CursorKind::ShareView,
        )?;
        let (end, read) = store.read_with(|conn| {
            Ok::<_, SyncError>((self.place(conn, "end")?, self.place(conn, "read")?))
        })?;
        if end.is_none() {
            self.write(store, |tx| {
                if cursor > 0 {
                    self.mark(tx, "", 0)?;
                }
                self.set(tx, "end", 0)
            })?;
        }
        Ok(Read {
            end: end.unwrap_or(0),
            read: cursor.max(read.unwrap_or(0)),
        })
    }

    /// Whether the page applies `op`, and if so, whether later ops of its source
    /// may have applied before it.
    pub fn takes(
        &self,
        store: &mut EngineStore,
        at: Read,
        boundary: &ShareBoundary,
        op: &ReplicationEnvelope,
    ) -> Result<Option<bool>, SyncError> {
        let again = at.holds(op);
        let ordinary = Ok((!again).then_some(false));
        // Everything before the op is read.
        let before = op.relay_seq.map_or(at.end, |seq| at.end.min(seq - 1));
        let field = |name: &str| op.payload.get(name).and_then(Value::as_str);
        if op.op_kind == "moment.append" {
            let deletes = field("operation") == Some("delete");
            // Comments can reach the relay before their file. It says from where.
            let early = op.payload.get("commentsFrom").and_then(Value::as_i64);
            if (!deletes && early.is_none()) || enforce_share_view_boundary(boundary, op).is_err() {
                return ordinary;
            }
            let marks = store.read_with(|conn| {
                // A list's definition can leave by its path alone.
                let sql = format!("SELECT COALESCE(?2,(SELECT a.object_id {FILES} AND a.path=?3))");
                let file = self.find(conn, &sql, &[&field("objectId"), &field("path")])?;
                let file: Option<String> = file.flatten();
                let Some(file) = file.filter(|file| received_object_token(file)) else {
                    return Ok(None);
                };
                let marks = (deletes && !again) || !self.is_here(conn, &file)?;
                Ok::<_, SyncError>(marks.then_some(file))
            })?;
            if let Some(file) = marks {
                let place = early.filter(|_| !deletes).unwrap_or(before);
                self.write(store, |tx| self.mark(tx, &file, place))?;
            }
            return ordinary;
        }
        if !is_share_view_chat_kind(&op.op_kind)
            || enforce_share_view_thread_create(boundary, op).is_err()
        {
            return ordinary;
        }
        let (file, here, mark) = store.read_with(|conn| {
            let file = if op.op_kind == "chat.thread.create" {
                Some(field("linkedObjectId").map(str::to_owned))
            } else {
                let sql = "SELECT linked_object_id FROM chat_threads \
                           WHERE workspace_id=?1 AND thread_id=?2";
                self.find(conn, sql, &[&field("threadId")])?
            };
            let Some(Some(token)) = &file else {
                return Ok((file, false, None));
            };
            let mark = "SELECT log_head FROM share_view_fences WHERE workspace_id=?1 \
                        AND share_id IN (?2,?2||?3) ORDER BY share_id DESC";
            let mark = self.find::<i64>(conn, mark, &[&self.marks(), token])?;
            let here = self.is_here(conn, token)?;
            Ok::<_, SyncError>((file, here, mark))
        })?;
        match file {
            // The thread waits, was refused, or was left out. It comes again with
            // this op or never.
            None => Ok(None),
            Some(Some(file)) if received_object_token(&file) => match mark {
                _ if !here => {
                    self.write(store, |tx| self.mark(tx, &file, before))?;
                    Ok(None)
                }
                None => ordinary,
                Some(mark) if mark % 2 == 0 => Ok(None),
                Some(_) => Ok((!self.has(store, op)?).then_some(true)),
            },
            Some(_) => ordinary,
        }
    }

    /// Whether the copy has what a comment's op says.
    fn has(&self, store: &EngineStore, op: &ReplicationEnvelope) -> Result<bool, SyncError> {
        let rows = match op.op_kind.as_str() {
            "chat.thread.create" => "chat_threads WHERE thread_id=?2->>'threadId'",
            "chat.message.append" => "chat_messages WHERE message_id=?2->>'messageId'",
            "chat.message.tombstone" => {
                "chat_messages WHERE message_id=?2->>'messageId' AND deleted_at_ms IS NOT NULL"
            }
            "chat.message.delete" => "chat_deleted_messages WHERE message_id=?2->>'messageId'",
            "chat.attachment.add" => "chat_attachments WHERE attachment_id=?2->>'attachmentId'",
            "chat.reaction.set" => {
                "chat_reactions WHERE message_id=?2->>'messageId' AND emoji=?2->>'emoji' \
                 AND author_id=?2->>'authorId' AND author_kind=?2->>'authorKind' \
                 AND author_agent_id=COALESCE(?2->>'authorAgentId','') \
                 AND (at_ms,state)>=(?2->>'atMs',?2->>'state')"
            }
            // Two can say the same time, and an older one can bring the details.
            _ => {
                "chat_decisions WHERE message_id=?2->>'messageId' AND (at_ms>?2->>'atMs' OR \
                   (at_ms,state,resolved_by_message_id,options_json,chosen_option) IS (?2->>'atMs',\
                   ?2->>'state',?2->>'resolvedByMessageId',?2->'options',?2->>'chosenOption')) \
                 AND (?2->>'optionDetails' IS NULL OR option_details_json IS NOT NULL)"
            }
        };
        let sql = format!("SELECT 1 FROM {rows} AND workspace_id=?1");
        let payload = op.payload.to_string();
        store.read_with(|conn| Ok(self.find::<i64>(conn, &sql, &[&payload])?.is_some()))
    }

    /// The copy has read the log to its end at `cursor`. Where it goes back to,
    /// if a marked file is here.
    pub fn at_end(
        &self,
        store: &mut EngineStore,
        at: Read,
        cursor: i64,
    ) -> Result<Option<i64>, SyncError> {
        if cursor == at.end && store.read_with(|conn| self.due(conn))?.is_none() {
            return Ok(None);
        }
        let read = format!(
            "DELETE FROM share_view_fences WHERE {} AND (log_head%2=1 OR log_head>=?3*2)",
            here()
        );
        self.write(store, |tx| {
            self.run(tx, &read, &[&self.marks(), &cursor])?;
            let due = self.due(tx)?;
            // At the end of the log, every row has applied (`share_row_applied`).
            self.set(tx, if due.is_some() { "applied" } else { "end" }, cursor)?;
            Ok(due)
        })
    }

    /// The first mark whose file is here.
    fn due(&self, conn: &Connection) -> Result<Option<i64>, SyncError> {
        let sql = format!(
            "SELECT log_head/2 FROM share_view_fences WHERE {} ORDER BY log_head",
            here()
        );
        self.find(conn, &sql, &[&self.marks()])
    }

    /// Commits `cursor` if it is where [`Self::at_end`] sent the copy back to.
    pub fn goes_back(&self, store: &mut EngineStore, cursor: i64) -> Result<bool, SyncError> {
        let reads = format!(
            "UPDATE share_view_fences SET log_head=log_head/2*2+1 WHERE {}",
            here()
        );
        self.write(store, |tx| {
            if self.due(tx)? != Some(cursor) {
                return Ok(false);
            }
            let read = self.place(tx, "applied")?.unwrap_or(0);
            self.set(tx, "read", read)?;
            self.run(tx, &reads, &[&self.marks()])?;
            let moves = "INSERT INTO share_view_cursors VALUES (?1,?2,?3||'') \
                         ON CONFLICT DO UPDATE SET cursor=excluded.cursor";
            self.run(tx, moves, &[&self.share_id, &cursor])?;
            Ok(true)
        })
    }

    fn marks(&self) -> String {
        format!("mark:{}:", self.share_id)
    }

    /// The lowest place stands, for the pages from there to be read once more.
    fn mark(&self, conn: &Connection, file: &str, place: i64) -> Result<(), SyncError> {
        let sql = "INSERT INTO share_view_fences VALUES (?1,?2,?3*2) \
                   ON CONFLICT DO UPDATE SET log_head=min(log_head/2*2,excluded.log_head)";
        self.run(conn, sql, &[&(self.marks() + file), &place])
    }

    fn is_here(&self, conn: &Connection, file: &str) -> Result<bool, SyncError> {
        let sql = format!("SELECT 1 {FILES} AND a.object_id=?2");
        Ok(self.find::<i64>(conn, &sql, &[&file])?.is_some())
    }

    fn place(&self, conn: &Connection, name: &str) -> Result<Option<i64>, SyncError> {
        let sql = "SELECT log_head FROM share_view_fences WHERE workspace_id=?1 AND share_id=?2";
        self.find(conn, sql, &[&format!("{name}:{}", self.share_id)])
    }

    fn set(&self, conn: &Connection, name: &str, place: i64) -> Result<(), SyncError> {
        let sql = "INSERT INTO share_view_fences VALUES (?1,?2,?3) \
                   ON CONFLICT DO UPDATE SET log_head=excluded.log_head";
        self.run(conn, sql, &[&format!("{name}:{}", self.share_id), &place])
    }

    fn write<T>(
        &self,
        store: &mut EngineStore,
        change: impl FnOnce(&Connection) -> Result<T, SyncError>,
    ) -> Result<T, SyncError> {
        match store.write_with(self.faults, |tx| change(tx))? {
            TxnOutcome::Committed(value) => Ok(value),
            TxnOutcome::Crashed { .. } => Err(SyncError::FaultCrash),
        }
    }

    /// `values` start at `?2`, after the workspace.
    fn run(&self, conn: &Connection, sql: &str, values: &[&dyn ToSql]) -> Result<(), SyncError> {
        let values = [params![self.workspace_id], values].concat();
        let ran = conn.execute(sql, &*values);
        ran.map(drop).map_err(SyncError::persist)
    }

    fn find<T: FromSql>(
        &self,
        conn: &Connection,
        sql: &str,
        values: &[&dyn ToSql],
    ) -> Result<Option<T>, SyncError> {
        let values = [params![self.workspace_id], values].concat();
        let found = conn.query_row(sql, &*values, |row| row.get(0));
        found.optional().map_err(SyncError::corrupt)
    }
}

/// The marks after `?2` whose file is here.
fn here() -> String {
    format!(
        "workspace_id=?1 AND (share_id=?2 OR (substr(share_id,1,length(?2))=?2 \
           AND EXISTS(SELECT 1 {FILES} AND a.object_id=substr(share_id,length(?2)+1))))"
    )
}
