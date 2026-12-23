//! FTS index maintenance: per-write upserts and the durable per-version build.
//! Chat writes maintain individual rows in the domain crate.
//!
//! Every function here runs against the connection/transaction the caller hands
//! it, so a search-index change commits in the same transaction as the mutation
//! it accompanies (read-your-writes; no index/content divergence on crash).
//!
//! A version's index is built in short steps so that writes can run between
//! them. The build checks each row against its source and repairs what differs.
//! Only its last step certifies the version in `engine_search_index_state`, so a
//! crash before that leaves the version uncertified and the next search repairs.

use crate::search::policy::{
    SearchPolicySnapshot, path_is_search_indexed, read_engine_search_policy,
};
use crate::search::{SearchError, THREAD_HEADER_MESSAGE_ID};
use dohc_engine_domain::chats::{
    chat_message_search_text, chat_thread_display_title, delete_chat_search_index_row,
    prepare_chat_search_insert,
};
use dohc_engine_files::search_text::extract_search_text;
use dohc_engine_storage::text;
use dohc_engine_storage::{FaultAction, FaultInjector, FaultPoint};
use rusqlite::{Connection, params};
use std::path::Path;
use std::time::{Duration, Instant};

/// Consult the mid-rebuild crash point. Unlike the storage crate's per-op write
/// lane (cfg-gated to be provably zero-cost), this is polled once per
/// build step — an infrequent, heavy operation — so a single `NoFaults` poll (a
/// trivial match returning `Continue`) is negligible and left ungated. Ungated
/// also keeps the crash regression testable via a `ScriptedFaults` injector
/// without depending on the runtime crate's `fault-injection` feature being
/// unified on for `cargo test`.
#[inline]
fn should_crash(faults: &dyn FaultInjector, point: FaultPoint) -> bool {
    faults.poll(point) == FaultAction::Crash
}

/// Reserved `indexed_at_ms` value certifying the current file and chat index
/// generation. The previous `-1` generation indexed raw Excalidraw JSON, so it
/// must rebuild once. A future index-format change can bump this sentinel again.
const SEARCH_INDEX_CERTIFICATION: i64 = -2;

/// Reserved `indexed_at_ms` value for a version whose index is being built. A
/// write under a broken FILE policy marks this row just as it marks a certified
/// one, so the build learns of a write that left no rows.
const SEARCH_INDEX_BUILDING: i64 = -3;

/// How long one build step may hold the writer. A step ends with the row that
/// passes it. Each step is a commit, and FTS5 merges what each commit adds, so
/// shorter steps make a build from nothing slower: about half as long again at
/// 5 ms.
const SEARCH_INDEX_STEP: Duration = Duration::from_millis(25);

/// Keys a sweep reads before it deletes from the table it walks.
const SWEEP_KEYS: usize = 64;

fn delete_file_index_row(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<(), SearchError> {
    conn.prepare_cached(
        "DELETE FROM engine_search_files_fts \
         WHERE rowid IN (SELECT id FROM engine_search_files_fts_content \
             WHERE c0 = ?1 AND c1 = ?2 AND c2 = ?3)",
    )?
    .execute(params![workspace_id, version_id, object_id])?;
    Ok(())
}

fn insert_file_index_row(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    path: &str,
    text: &str,
) -> Result<(), SearchError> {
    conn.prepare_cached("INSERT INTO engine_search_files_fts (workspace_id,version_id,object_id,path,text) VALUES (?1,?2,?3,?4,?5)")?.execute(params![workspace_id,version_id,object_id,path,text])?;
    Ok(())
}

/// Delete a group's rows through the content-key index, using the policy read before mutation.
pub(crate) fn begin_file_search_index_batch(
    conn: &Connection,
    policy: &SearchPolicySnapshot,
    workspace_id: &str,
    version_id: &str,
    objects_json: &str,
) -> Result<(), SearchError> {
    if policy.is_degraded() {
        conn.execute(
            "UPDATE engine_search_index_state SET file_policy_degraded=1
             WHERE workspace_id=?1 AND version_id=?2",
            params![workspace_id, version_id],
        )?;
    } else {
        conn.execute(
            "DELETE FROM engine_search_files_fts
             WHERE rowid IN (SELECT id FROM engine_search_files_fts_content
                 WHERE c0=?1 AND c1=?2 AND c2 IN (SELECT value FROM json_each(?3)))",
            params![workspace_id, version_id, objects_json],
        )?;
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_file_search_index_with_policy(
    conn: &Connection,
    policy: &SearchPolicySnapshot,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    path: &str,
    text: &str,
) -> Result<(), SearchError> {
    if path_is_search_indexed(policy, path) {
        insert_file_index_row(
            conn,
            workspace_id,
            version_id,
            object_id,
            path,
            &extract_search_text(path, text),
        )?;
    }
    Ok(())
}

/// Upsert a single text file's FTS row, respecting the fail-closed FILE policy
/// freeze. Ports `upsertFileSearchIndex`. Reads the policy
/// off `root_dir`; a broken policy freezes the file index — the FTS rows and the
/// existing FTS rows are left untouched, so nothing is dropped while degraded.
/// Any existing healthy `engine_search_index_state` row is marked degraded in
/// the same transaction, so the later degraded→healthy transition rebuilds the
/// file index and picks up everything written during the degraded window.
/// Query-time `path_is_search_indexed` fails file search closed meanwhile.
///
/// Under a healthy policy the row is delete-then-conditionally-re-inserted (a
/// binary/policy-excluded path ends delete-only).
pub fn upsert_file_search_index(
    conn: &Connection,
    root_dir: &Path,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    path: &str,
    text: &str,
) -> Result<(), SearchError> {
    let policy = read_engine_search_policy(root_dir);
    maintain_file_search_index_with_policy(
        conn,
        &policy,
        workspace_id,
        version_id,
        object_id,
        path,
        text,
        true,
    )
}

/// Maintain the FTS row for a newly committed capture moment.
///
/// A non-deduped moment minted by the current schema records whether it had a
/// concrete live preimage. A version fork can still have an indexed fallback
/// from `fork_base_snapshots`, so that indexed preimage is checked by its
/// primary key before skipping the otherwise full-table FTS5 metadata-key
/// DELETE. Public upsert callers stay conservative and always remove an
/// existing row first.
#[allow(clippy::too_many_arguments)]
pub(crate) fn update_file_search_index_for_capture(
    conn: &Connection,
    policy: &SearchPolicySnapshot,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    path: &str,
    text: &str,
    had_preimage: bool,
) -> Result<(), SearchError> {
    let inherited_preimage = if had_preimage || policy.is_degraded() {
        false
    } else {
        conn.prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM fork_base_snapshots \
             WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3)",
        )?
        .query_row(params![workspace_id, version_id, object_id], |row| {
            row.get::<_, bool>(0)
        })?
    };
    maintain_file_search_index_with_policy(
        conn,
        policy,
        workspace_id,
        version_id,
        object_id,
        path,
        text,
        had_preimage || inherited_preimage,
    )
}

#[allow(clippy::too_many_arguments)]
fn maintain_file_search_index_with_policy(
    conn: &Connection,
    policy: &SearchPolicySnapshot,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
    path: &str,
    text: &str,
    remove_existing: bool,
) -> Result<(), SearchError> {
    if policy.is_degraded() {
        // Freeze, don't drop. Invalidate an existing healthy certification in
        // this mutation transaction; no row already means ensure must rebuild.
        conn.execute(
            "UPDATE engine_search_index_state SET file_policy_degraded = 1 \
             WHERE workspace_id = ?1 AND version_id = ?2",
            params![workspace_id, version_id],
        )?;
        return Ok(());
    }
    if remove_existing {
        delete_file_index_row(conn, workspace_id, version_id, object_id)?;
    }
    if !path_is_search_indexed(policy, path) {
        return Ok(());
    }
    let search_text = extract_search_text(path, text);
    insert_file_index_row(
        conn,
        workspace_id,
        version_id,
        object_id,
        path,
        &search_text,
    )
}

/// Unconditionally delete a file's FTS row (`deleteFileSearchIndex`).
pub fn delete_file_search_index(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<(), SearchError> {
    delete_file_index_row(conn, workspace_id, version_id, object_id)
}

/// A build between two steps: the policy it started under and where it is.
#[derive(Clone, Debug)]
pub(crate) struct SearchIndexBuild {
    policy: SearchPolicySnapshot,
    phase: BuildPhase,
}

/// Each phase walks one table in key order from its last finished key. A write
/// maintains its own rows, so the walk never has to go back.
#[derive(Clone, Debug)]
enum BuildPhase {
    Heads {
        path: String,
        object_id: String,
    },
    ForkBase {
        object_id: String,
    },
    StaleFiles {
        object_id: String,
    },
    Headers {
        created_at_ms: i64,
        thread_id: String,
    },
    Messages {
        thread_id: String,
        order: i64,
    },
    StaleChat {
        thread_id: String,
        message_id: String,
    },
    Certify,
}

#[derive(Debug)]
pub(crate) enum SearchIndexStep {
    Done,
    More(SearchIndexBuild),
}

/// The version whose index is being built.
struct Builder<'a> {
    conn: &'a Connection,
    root_dir: &'a Path,
    workspace_id: &'a str,
    version_id: &'a str,
    /// When this step has held the writer for long enough.
    deadline: Option<Instant>,
}

impl Builder<'_> {
    fn spent(&self) -> bool {
        self.deadline
            .is_some_and(|deadline| Instant::now() >= deadline)
    }

    /// Start a build, or `None` when the index is already certified.
    fn begin(&self) -> Result<Option<SearchIndexBuild>, SearchError> {
        let policy = read_engine_search_policy(self.root_dir);
        if is_search_index_certified(self.conn, &policy, self.workspace_id, self.version_id)? {
            return Ok(None);
        }
        self.conn.execute(
            "INSERT INTO engine_search_index_state \
             (workspace_id, version_id, indexed_at_ms, file_policy_degraded) \
             VALUES (?1, ?2, ?3, ?4) \
             ON CONFLICT(workspace_id, version_id) DO UPDATE SET \
               indexed_at_ms = excluded.indexed_at_ms, \
               file_policy_degraded = excluded.file_policy_degraded",
            params![
                self.workspace_id,
                self.version_id,
                SEARCH_INDEX_BUILDING,
                i64::from(policy.is_degraded())
            ],
        )?;
        let phase = if policy.is_degraded() {
            // Freeze the file rows: nothing is dropped.
            FIRST_CHAT_PHASE
        } else {
            BuildPhase::Heads {
                path: String::new(),
                object_id: String::new(),
            }
        };
        Ok(Some(SearchIndexBuild { policy, phase }))
    }

    /// Continue `build`, or start one, until it is done or the step is spent.
    fn advance(&self, build: Option<SearchIndexBuild>) -> Result<SearchIndexStep, SearchError> {
        let Some(mut build) = build.map_or_else(|| self.begin(), |build| Ok(Some(build)))? else {
            return Ok(SearchIndexStep::Done);
        };
        loop {
            let finished = match &mut build.phase {
                BuildPhase::Heads { path, object_id } => {
                    self.check_heads(&build.policy, path, object_id)?
                }
                BuildPhase::ForkBase { object_id } => {
                    self.check_fork_base(&build.policy, object_id)?
                }
                BuildPhase::StaleFiles { object_id } => self.sweep_files(object_id)?,
                BuildPhase::Headers {
                    created_at_ms,
                    thread_id,
                } => self.check_headers(created_at_ms, thread_id)?,
                BuildPhase::Messages { thread_id, order } => {
                    self.check_messages(thread_id, order)?
                }
                BuildPhase::StaleChat {
                    thread_id,
                    message_id,
                } => self.sweep_chat(thread_id, message_id)?,
                BuildPhase::Certify => self.certify(&build.policy)?,
            };
            if finished {
                build.phase = match build.phase {
                    BuildPhase::Heads { .. } => BuildPhase::ForkBase {
                        object_id: String::new(),
                    },
                    BuildPhase::ForkBase { .. } => BuildPhase::StaleFiles {
                        object_id: String::new(),
                    },
                    BuildPhase::StaleFiles { .. } => FIRST_CHAT_PHASE,
                    BuildPhase::Headers { .. } => BuildPhase::Messages {
                        thread_id: String::new(),
                        order: i64::MIN,
                    },
                    BuildPhase::Messages { .. } => BuildPhase::StaleChat {
                        thread_id: String::new(),
                        message_id: String::new(),
                    },
                    BuildPhase::StaleChat { .. } => BuildPhase::Certify,
                    BuildPhase::Certify => return Ok(SearchIndexStep::Done),
                };
            } else if matches!(build.phase, BuildPhase::Certify) {
                // The policy changed, or a write left no rows: start over.
                match self.begin()? {
                    Some(again) => build = again,
                    None => return Ok(SearchIndexStep::Done),
                }
            }
            if self.spent() {
                return Ok(SearchIndexStep::More(build));
            }
        }
    }

    /// Certify the build unless something it relied on changed since it began.
    fn certify(&self, policy: &SearchPolicySnapshot) -> Result<bool, SearchError> {
        if read_engine_search_policy(self.root_dir) != *policy {
            return Ok(false);
        }
        let certified = self.conn.execute(
            "UPDATE engine_search_index_state SET indexed_at_ms = ?3 \
             WHERE workspace_id = ?1 AND version_id = ?2 \
               AND indexed_at_ms = ?4 AND file_policy_degraded = ?5",
            params![
                self.workspace_id,
                self.version_id,
                SEARCH_INDEX_CERTIFICATION,
                SEARCH_INDEX_BUILDING,
                i64::from(policy.is_degraded())
            ],
        )?;
        Ok(certified == 1)
    }

    /// Check this version's own heads, in path order.
    ///
    /// A binary head must never enter the file index. `IS 'binary'` says so
    /// explicitly rather than relying on the missing text blob, and treats a
    /// defensively-NULL kind as text, as COALESCE does everywhere else.
    fn check_heads(
        &self,
        policy: &SearchPolicySnapshot,
        path: &mut String,
        object_id: &mut String,
    ) -> Result<bool, SearchError> {
        let mut heads = self.conn.prepare_cached(
            "SELECT s.object_id, s.path, \
                    CASE WHEN s.content_kind IS 'binary' THEN NULL ELSE b.sha256 END \
             FROM snapshots s LEFT JOIN blobs b ON b.sha256 = s.blob_sha256 \
             WHERE s.workspace_id = ?1 AND s.version_id = ?2 \
               AND (s.path, s.object_id) > (?3, ?4) \
             ORDER BY s.path, s.object_id",
        )?;
        let mut rows = heads.query([self.workspace_id, self.version_id, path, object_id])?;
        while let Some(row) = rows.next()? {
            self.check_file(policy, row)?;
            (*object_id, *path) = (row.get(0)?, row.get(1)?);
            if self.spent() {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Check the fork-base fallback of each object this version has no head for.
    /// A delete takes the head and the path but leaves the fork base.
    fn check_fork_base(
        &self,
        policy: &SearchPolicySnapshot,
        object_id: &mut String,
    ) -> Result<bool, SearchError> {
        let mut bases = self.conn.prepare_cached(
            "SELECT fb.object_id, fb.path, \
                    CASE WHEN fb.content_kind IS 'binary' THEN NULL ELSE b.sha256 END, \
                    EXISTS(SELECT 1 FROM path_aliases a \
                      WHERE a.workspace_id = fb.workspace_id AND a.version_id = fb.version_id \
                        AND a.object_id = fb.object_id) \
                    AND NOT EXISTS(SELECT 1 FROM snapshots s \
                      WHERE s.workspace_id = fb.workspace_id AND s.version_id = fb.version_id \
                        AND s.object_id = fb.object_id) \
             FROM fork_base_snapshots fb LEFT JOIN blobs b ON b.sha256 = fb.blob_sha256 \
             WHERE fb.workspace_id = ?1 AND fb.version_id = ?2 AND fb.object_id > ?3 \
             ORDER BY fb.object_id",
        )?;
        let mut rows = bases.query([self.workspace_id, self.version_id, object_id])?;
        while let Some(row) = rows.next()? {
            let stands_in: bool = row.get(3)?;
            if stands_in {
                self.check_file(policy, row)?;
            }
            *object_id = row.get(0)?;
            if self.spent() {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Leave exactly the row that `(object_id, path, text digest)` calls for,
    /// writing only if the index differs. No digest or a path the policy leaves
    /// out calls for none.
    fn check_file(
        &self,
        policy: &SearchPolicySnapshot,
        source: &rusqlite::Row<'_>,
    ) -> Result<(), SearchError> {
        let object_id: String = source.get(0)?;
        let path: String = source.get(1)?;
        let text = if path_is_search_indexed(policy, &path) {
            text::optional_from_row(self.conn, source, 2)?
        } else {
            None
        };
        let wanted = text.as_deref().map(|text| extract_search_text(&path, text));
        let key = [self.workspace_id, self.version_id, &object_id];
        let stored = {
            let mut stored = self.conn.prepare_cached(
                "SELECT c3, c4 FROM engine_search_files_fts_content \
                 WHERE c0 = ?1 AND c1 = ?2 AND c2 = ?3",
            )?;
            let mut rows = stored.query(key)?;
            compare_stored(&mut rows, wanted.as_deref(), |row, text| {
                Ok(row.get_ref(0)?.as_str_or_null()? == Some(path.as_str())
                    && row.get_ref(1)?.as_str_or_null()? == Some(text))
            })?
        };
        match stored {
            Stored::Wanted => return Ok(()),
            Stored::Other => {
                delete_file_index_row(self.conn, self.workspace_id, self.version_id, &object_id)?;
            }
            Stored::Nothing => {}
        }
        if let Some(text) = wanted {
            insert_file_index_row(
                self.conn,
                self.workspace_id,
                self.version_id,
                &object_id,
                &path,
                &text,
            )?;
        }
        Ok(())
    }

    /// Delete the rows of objects with neither a head nor a live fork base.
    fn sweep_files(&self, object_id: &mut String) -> Result<bool, SearchError> {
        let keys = self
            .conn
            .prepare_cached(
                "SELECT k.c2, \
                    EXISTS(SELECT 1 FROM snapshots \
                      WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = k.c2) \
                    OR (EXISTS(SELECT 1 FROM fork_base_snapshots \
                      WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = k.c2) \
                    AND EXISTS(SELECT 1 FROM path_aliases \
                      WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = k.c2)) \
                 FROM (SELECT DISTINCT c2 FROM engine_search_files_fts_content \
                         WHERE c0 = ?1 AND c1 = ?2 AND c2 > ?3 ORDER BY c2 LIMIT ?4) k \
                 ORDER BY k.c2",
            )?
            .query_map(
                params![
                    self.workspace_id,
                    self.version_id,
                    *object_id,
                    SWEEP_KEYS as i64
                ],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )?
            .collect::<rusqlite::Result<Vec<(String, bool)>>>()?;
        let last = keys.len() < SWEEP_KEYS;
        for (object, live) in keys {
            if !live {
                delete_file_index_row(self.conn, self.workspace_id, self.version_id, &object)?;
            }
            *object_id = object;
            if self.spent() {
                return Ok(false);
            }
        }
        Ok(last)
    }

    /// Check each thread's header row, oldest thread first.
    ///
    /// A thread whose ownership is malformed (both/neither owner) or whose
    /// channel owner is gone (an orphan left by a channel delete —
    /// `chat_threads.channel_id` has no FK/cascade, and a replicated store can be
    /// transiently inconsistent) gets no header, never a hard error: one bad
    /// thread must not disable search workspace-wide. Its messages still index.
    fn check_headers(
        &self,
        created_at_ms: &mut i64,
        thread_id: &mut String,
    ) -> Result<bool, SearchError> {
        let mut threads = self.conn.prepare_cached(
            "SELECT t.created_at_ms, t.thread_id, t.title, \
                    (SELECT m.body FROM chat_messages m \
                     WHERE m.workspace_id = t.workspace_id AND m.thread_id = t.thread_id \
                     ORDER BY m.created_at_ms, m.message_id LIMIT 1), \
                    (t.linked_object_id IS NULL) != (t.channel_id IS NULL) \
                      AND (t.channel_id IS NULL OR EXISTS(SELECT 1 FROM chat_channels c \
                        WHERE c.workspace_id = t.workspace_id AND c.channel_id = t.channel_id)) \
             FROM chat_threads t \
             WHERE t.workspace_id = ?1 AND (t.created_at_ms, t.thread_id) > (?2, ?3) \
             ORDER BY t.created_at_ms, t.thread_id",
        )?;
        let mut rows = threads.query(params![self.workspace_id, *created_at_ms, *thread_id])?;
        while let Some(row) = rows.next()? {
            let thread: String = row.get(1)?;
            let title: String = row.get(2)?;
            let first_body: Option<String> = row.get(3)?;
            let has_owner: bool = row.get(4)?;
            // A thread with no id cannot key a row at all.
            if !thread.is_empty() {
                let header =
                    has_owner.then(|| chat_thread_display_title(&title, first_body.as_deref()));
                self.check_chat(&thread, THREAD_HEADER_MESSAGE_ID, header.as_deref())?;
            }
            (*created_at_ms, *thread_id) = (row.get(0)?, thread);
            if self.spent() {
                return Ok(false);
            }
        }
        Ok(true)
    }

    fn check_messages(&self, thread_id: &mut String, order: &mut i64) -> Result<bool, SearchError> {
        let mut messages = self.conn.prepare_cached(
            "SELECT thread_id, message_order, message_id, author_kind, author_display_name, \
                    body, deleted_at_ms IS NOT NULL \
             FROM chat_messages \
             WHERE workspace_id = ?1 AND (thread_id, message_order) > (?2, ?3) \
             ORDER BY thread_id, message_order",
        )?;
        let mut rows = messages.query(params![self.workspace_id, *thread_id, *order])?;
        while let Some(row) = rows.next()? {
            let thread: String = row.get(0)?;
            let message_id: String = row.get(2)?;
            // Keep the header key reserved even in a malformed store.
            if message_id != THREAD_HEADER_MESSAGE_ID {
                let author_kind: String = row.get(3)?;
                let display_name: String = row.get(4)?;
                let body: String = row.get(5)?;
                let deleted: bool = row.get(6)?;
                let text = (!deleted)
                    .then(|| chat_message_search_text(&display_name, &author_kind, &body));
                self.check_chat(&thread, &message_id, text.as_deref())?;
            }
            (*thread_id, *order) = (thread, row.get(1)?);
            if self.spent() {
                return Ok(false);
            }
        }
        Ok(true)
    }

    /// Leave exactly the wanted row for one chat key, writing only if it differs.
    fn check_chat(
        &self,
        thread_id: &str,
        message_id: &str,
        wanted: Option<&str>,
    ) -> Result<(), SearchError> {
        let stored = {
            let mut stored = self.conn.prepare_cached(
                "SELECT c3 FROM engine_search_chat_messages_fts_content \
                 WHERE c0 = ?1 AND c1 = ?2 AND c2 = ?3",
            )?;
            let mut rows = stored.query([self.workspace_id, thread_id, message_id])?;
            compare_stored(&mut rows, wanted, |row, text| {
                Ok(row.get_ref(0)?.as_str_or_null()? == Some(text))
            })?
        };
        match stored {
            Stored::Wanted => return Ok(()),
            Stored::Other => {
                delete_chat_search_index_row(self.conn, self.workspace_id, thread_id, message_id)?;
            }
            Stored::Nothing => {}
        }
        if let Some(text) = wanted {
            prepare_chat_search_insert(self.conn)?.execute([
                self.workspace_id,
                thread_id,
                message_id,
                text,
            ])?;
        }
        Ok(())
    }

    /// Delete the rows of threads and messages that no longer exist.
    fn sweep_chat(
        &self,
        thread_id: &mut String,
        message_id: &mut String,
    ) -> Result<bool, SearchError> {
        let keys = self
            .conn
            .prepare_cached(
                "SELECT k.c1, k.c2, CASE k.c2 \
                    WHEN ?5 THEN EXISTS(SELECT 1 FROM chat_threads \
                      WHERE workspace_id = ?1 AND thread_id = k.c1) \
                    ELSE EXISTS(SELECT 1 FROM chat_messages \
                      WHERE workspace_id = ?1 AND thread_id = k.c1 AND message_id = k.c2) END \
                 FROM (SELECT DISTINCT c1, c2 FROM engine_search_chat_messages_fts_content \
                         WHERE c0 = ?1 AND (c1, c2) > (?2, ?3) ORDER BY c1, c2 LIMIT ?4) k \
                 ORDER BY k.c1, k.c2",
            )?
            .query_map(
                params![
                    self.workspace_id,
                    *thread_id,
                    *message_id,
                    SWEEP_KEYS as i64,
                    THREAD_HEADER_MESSAGE_ID
                ],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )?
            .collect::<rusqlite::Result<Vec<(String, String, bool)>>>()?;
        let last = keys.len() < SWEEP_KEYS;
        for (thread, message, live) in keys {
            if !live {
                delete_chat_search_index_row(self.conn, self.workspace_id, &thread, &message)?;
            }
            (*thread_id, *message_id) = (thread, message);
            if self.spent() {
                return Ok(false);
            }
        }
        Ok(last)
    }

    /// Run one step in its own savepoint, so that it commits whole on any
    /// connection. The query path can run on an autocommit borrow as well as
    /// inside a transaction.
    fn step(
        &self,
        build: Option<SearchIndexBuild>,
        faults: &dyn FaultInjector,
    ) -> Result<SearchIndexStep, SearchError> {
        const SAVEPOINT: &str = "dohc_search_ensure";
        let undo = format!("ROLLBACK TO {SAVEPOINT}; RELEASE {SAVEPOINT}");
        self.conn.execute_batch(&format!("SAVEPOINT {SAVEPOINT}"))?;
        match self.advance(build) {
            Ok(_) if should_crash(faults, FaultPoint::SearchIndexMidRebuild) => {
                // The process "died" before this step was committed.
                self.conn.execute_batch(&undo)?;
                Ok(SearchIndexStep::Done)
            }
            Ok(step) => {
                self.conn.execute_batch(&format!("RELEASE {SAVEPOINT}"))?;
                Ok(step)
            }
            Err(err) => {
                let _ = self.conn.execute_batch(&undo);
                Err(err)
            }
        }
    }
}

const FIRST_CHAT_PHASE: BuildPhase = BuildPhase::Headers {
    created_at_ms: i64::MIN,
    thread_id: String::new(),
};

/// What the index holds for one key, against what it should hold.
enum Stored {
    /// Insert without a delete: FTS5 writes out its pending rows for each
    /// delete, even one that finds nothing, which makes a build several times
    /// slower.
    Nothing,
    Wanted,
    Other,
}

fn compare_stored(
    rows: &mut rusqlite::Rows<'_>,
    wanted: Option<&str>,
    is_wanted: impl Fn(&rusqlite::Row<'_>, &str) -> rusqlite::Result<bool>,
) -> Result<Stored, SearchError> {
    let Some(row) = rows.next()? else {
        return Ok(Stored::Nothing);
    };
    let matches = match wanted {
        Some(wanted) => is_wanted(row, wanted)?,
        None => false,
    };
    Ok(if matches && rows.next()?.is_none() {
        Stored::Wanted
    } else {
        Stored::Other
    })
}

/// Run one short step of a version's index build. Pass `None` to start, then
/// whatever the last step returned. A build given up between steps keeps the
/// rows it repaired, and the next one checks from the first key again.
pub(crate) fn step_search_index(
    conn: &Connection,
    root_dir: &Path,
    workspace_id: &str,
    version_id: &str,
    build: Option<SearchIndexBuild>,
    faults: &dyn FaultInjector,
) -> Result<SearchIndexStep, SearchError> {
    Builder {
        conn,
        root_dir,
        workspace_id,
        version_id,
        deadline: Some(Instant::now() + SEARCH_INDEX_STEP),
    }
    .step(build, faults)
}

/// Whether the index holds every row that searching this version needs.
///
/// `engine_search_index_state.file_policy_degraded` records whether a generation
/// was built under a broken FILE policy, while `indexed_at_ms` carries the
/// reserved [`SEARCH_INDEX_CERTIFICATION`] sentinel for the current index
/// generation. Older rows force one build after an index-format change.
/// A build is needed only when there is no current certification OR the degraded
/// status changed since the last one:
/// - healthy build: check the version's files and the chat, mark `0`.
/// - degraded build: freeze the file FTS (leave every row — nothing dropped),
///   check the chat (it is independent of the FILE policy), mark `1`.
/// - a degraded→healthy transition checks the files, picking up degraded-window
///   writes; a stable degraded window is a cheap early-return.
///
/// Query-time `path_is_search_indexed` still fails FILE search closed while
/// degraded regardless of what the frozen file index holds.
pub(crate) fn is_search_index_certified(
    conn: &Connection,
    policy: &SearchPolicySnapshot,
    workspace_id: &str,
    version_id: &str,
) -> Result<bool, SearchError> {
    let current_degraded = policy.is_degraded();
    let stored_state: Option<(bool, bool)> = conn
        .query_row(
            "SELECT file_policy_degraded, indexed_at_ms FROM engine_search_index_state \
             WHERE workspace_id = ?1 AND version_id = ?2",
            params![workspace_id, version_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)? != 0,
                    row.get::<_, i64>(1)? == SEARCH_INDEX_CERTIFICATION,
                ))
            },
        )
        .map(Some)
        .or_else(|err| match err {
            rusqlite::Error::QueryReturnedNoRows => Ok(None),
            other => Err(SearchError::from(other)),
        })?;
    Ok(stored_state == Some((current_degraded, true)))
}

/// Whether chat rows may still be missing because a build has not finished. Chat
/// rows are shared by all versions, so one finished version has them all.
pub(super) fn is_chat_index_building(
    conn: &Connection,
    workspace_id: &str,
) -> Result<bool, SearchError> {
    Ok(conn.query_row(
        "SELECT COALESCE(MAX(indexed_at_ms = ?2) > MAX(indexed_at_ms = ?3), 0) \
         FROM engine_search_index_state WHERE workspace_id = ?1",
        params![
            workspace_id,
            SEARCH_INDEX_BUILDING,
            SEARCH_INDEX_CERTIFICATION
        ],
        |row| row.get(0),
    )?)
}

/// Build the whole index at once, for a caller that owns the connection. The
/// actor builds in steps instead so that writes don't wait.
pub fn ensure_search_index_for_version(
    conn: &Connection,
    root_dir: &Path,
    workspace_id: &str,
    version_id: &str,
    _now_ms: i64,
    faults: &dyn FaultInjector,
) -> Result<(), SearchError> {
    Builder {
        conn,
        root_dir,
        workspace_id,
        version_id,
        deadline: None,
    }
    .step(None, faults)
    .map(|_| ())
}

/// The display title for an untitled-or-titled thread, derived exactly as the
/// rebuild derives it. Exposed so the orchestration layer reproduces the same
/// title without re-implementing the snippet rule.
pub fn display_title_for(stored_title: &str, first_body: Option<&str>) -> String {
    chat_thread_display_title(stored_title, first_body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chat_rebuild_keeps_one_header_and_live_messages_in_order() {
        let scratch = dohc_engine_testkit::ScratchDir::new().unwrap();
        let path = scratch.path().join("engine.db");
        drop(dohc_engine_storage::EngineStore::open(&path, 1).unwrap());
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "INSERT INTO chat_threads(workspace_id,thread_id,title,created_at_ms,updated_at_ms,linked_object_id)
             VALUES ('w','t','Title',1,1,'o');
             INSERT INTO chat_messages(workspace_id,thread_id,message_order,message_id,author_kind,author_display_name,body,created_at_ms)
             VALUES ('w','t',1,'m','agent','Alice','Hello',1),
                    ('w','t',2,'__thread__','human','Sam','malformed',2);
             INSERT INTO engine_search_chat_messages_fts VALUES
             ('w','t','m','stale'), ('other','t','m','untouched');",
        )
        .unwrap();
        ensure_search_index_for_version(
            &conn,
            scratch.path(),
            "w",
            "main",
            2,
            &dohc_engine_storage::NoFaults,
        )
        .unwrap();
        let rows = conn
            .prepare("SELECT message_id, text FROM engine_search_chat_messages_fts ORDER BY rowid")
            .unwrap()
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap();
        assert_eq!(
            rows,
            [
                ("m".into(), "untouched".into()),
                (THREAD_HEADER_MESSAGE_ID.into(), "Title".into()),
                ("m".into(), "Alice\nAlice (agent)\nHello".into()),
            ]
        );
    }

    type Rows = Vec<(String, String, String)>;

    const VALID_POLICY: &str = "[[rule]]\npath = \"private/**\"\ntracked = false\n";

    /// One home whose sources and index the tests write row by row.
    struct Home {
        scratch: dohc_engine_testkit::ScratchDir,
        conn: Connection,
    }

    impl Home {
        fn new() -> Self {
            let scratch = dohc_engine_testkit::ScratchDir::new().unwrap();
            let path = scratch.path().join("engine.db");
            drop(dohc_engine_storage::EngineStore::open(&path, 1).unwrap());
            let conn = Connection::open(path).unwrap();
            conn.execute_batch("PRAGMA foreign_keys = OFF; BEGIN")
                .unwrap();
            Self { scratch, conn }
        }

        /// Empty the home again, which is much faster than opening another one.
        fn reset(&self) {
            self.conn.execute_batch("ROLLBACK; BEGIN").unwrap();
        }

        fn policy(&self, text: &str) {
            let dir = self.scratch.path().join(".dohc");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("files.toml"), text).unwrap();
            assert_eq!(
                read_engine_search_policy(self.scratch.path()).is_degraded(),
                text != VALID_POLICY
            );
        }

        /// Put a head or a fork base and its path in place without an index row.
        fn put(&self, table: &str, object: &str, path: &str, text: Option<&str>) {
            if let Some(text) = text {
                text::insert(&self.conn, text, text.len() as i64, text, true).unwrap();
            }
            self.conn
                .execute(
                    &format!(
                        "INSERT OR REPLACE INTO {table} (workspace_id, version_id, object_id, path, \
                         blob_sha256, binary_sha256, content_kind, updated_at_ms, \
                         latest_moment_id, metadata_origin) \
                         VALUES ('w', 'main', ?1, ?2, ?3, iif(?3 IS NULL, 'b', NULL), \
                         iif(?3 IS NULL, 'binary', 'text'), 1, 'm', 'test')"
                    ),
                    params![object, path, text],
                )
                .unwrap();
            self.conn
                .execute(
                    "INSERT OR REPLACE INTO path_aliases (workspace_id, version_id, path, object_id) \
                     VALUES ('w', 'main', ?1, ?2)",
                    [path, object],
                )
                .unwrap();
        }

        /// Write a file as the engine does: the head and its row together.
        fn save(&self, object: &str, path: &str, text: &str) {
            self.put("snapshots", object, path, Some(text));
            upsert_file_search_index(
                &self.conn,
                self.scratch.path(),
                "w",
                "main",
                object,
                path,
                text,
            )
            .unwrap();
        }

        /// Delete a file as the engine does: a fork base stays.
        fn delete(&self, object: &str) {
            for table in ["snapshots", "path_aliases"] {
                self.conn
                    .execute(
                        &format!("DELETE FROM {table} WHERE object_id = ?1"),
                        [object],
                    )
                    .unwrap();
            }
            delete_file_search_index(&self.conn, "w", "main", object).unwrap();
        }

        fn message(&self, thread: &str, order: i64, message: &str, body: &str) {
            self.conn
                .execute(
                    "INSERT INTO chat_messages (workspace_id, thread_id, message_order, message_id, \
                     author_kind, author_display_name, body, created_at_ms) \
                     VALUES ('w', ?1, ?2, ?3, 'human', 'Sam', ?4, ?2)",
                    params![thread, order, message, body],
                )
                .unwrap();
        }

        fn index(&self, sql: &str, row: [&str; 5]) {
            self.conn.execute(sql, row).unwrap();
        }

        /// One step that ends after a single row.
        fn step(&self, build: Option<SearchIndexBuild>) -> SearchIndexStep {
            Builder {
                conn: &self.conn,
                root_dir: self.scratch.path(),
                workspace_id: "w",
                version_id: "main",
                deadline: Some(Instant::now()),
            }
            .step(build, &dohc_engine_storage::NoFaults)
            .unwrap()
        }

        /// Build a row at a time, calling `between` before each further step.
        fn build(&self, mut between: impl FnMut(usize)) -> usize {
            let (mut build, mut steps) = (None, 0);
            while let SearchIndexStep::More(next) = self.step(build) {
                assert!(!self.certified(), "certified before the build was done");
                steps += 1;
                between(steps);
                build = Some(next);
            }
            assert!(self.certified());
            steps
        }

        fn certified(&self) -> bool {
            let policy = read_engine_search_policy(self.scratch.path());
            is_search_index_certified(&self.conn, &policy, "w", "main").unwrap()
        }

        fn rows(&self, sql: &str) -> Rows {
            self.conn
                .prepare(sql)
                .unwrap()
                .query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
                .unwrap()
                .collect::<rusqlite::Result<_>>()
                .unwrap()
        }

        fn files(&self) -> Rows {
            self.rows("SELECT object_id, path, text FROM engine_search_files_fts ORDER BY 1, 2, 3")
        }

        fn chat(&self) -> Rows {
            self.rows(
                "SELECT thread_id, message_id, text FROM engine_search_chat_messages_fts \
                 ORDER BY 1, 2, 3",
            )
        }
    }

    fn row(a: &str, b: &str, c: &str) -> (String, String, String) {
        (a.to_owned(), b.to_owned(), c.to_owned())
    }

    const FILE_ROW: &str = "INSERT INTO engine_search_files_fts VALUES (?1, ?2, ?3, ?4, ?5)";

    #[test]
    fn a_build_repairs_rows_that_differ_and_keeps_those_that_do_not() {
        let home = Home::new();
        home.policy(VALID_POLICY);
        home.put("snapshots", "same", "a.md", Some("same text"));
        home.put("snapshots", "missing", "b.md", Some("missing text"));
        home.put("snapshots", "stale", "c.md", Some("new text"));
        home.put("snapshots", "moved", "d.md", Some("moved text"));
        home.put("snapshots", "twice", "e.md", Some("twice text"));
        home.put("snapshots", "secret", ".env", Some("secret text"));
        home.put("snapshots", "binary", "f.png", None);
        home.put("fork_base_snapshots", "base", "g.md", Some("base text"));
        home.put("fork_base_snapshots", "stale", "old.md", Some("old text"));
        home.put(
            "fork_base_snapshots",
            "deleted",
            "deleted.md",
            Some("deleted text"),
        );
        home.delete("deleted");
        for (object, path, text) in [
            ("deleted", "deleted.md", "deleted text"),
            ("same", "a.md", "same text"),
            ("stale", "c.md", "old text"),
            ("moved", "old.md", "moved text"),
            ("twice", "e.md", "twice text"),
            ("twice", "e.md", "twice text"),
            ("secret", ".env", "secret text"),
            ("binary", "f.png", "was text"),
            ("gone", "gone.md", "gone text"),
        ] {
            home.index(FILE_ROW, ["w", "main", object, path, text]);
        }
        home.index(FILE_ROW, ["w", "other", "gone", "gone.md", "kept"]);
        let kept: i64 = home
            .conn
            .query_row(
                "SELECT rowid FROM engine_search_files_fts WHERE object_id = 'same'",
                [],
                |row| row.get(0),
            )
            .unwrap();

        home.build(|_| {});

        assert_eq!(
            home.files(),
            [
                row("base", "g.md", "base text"),
                row("gone", "gone.md", "kept"),
                row("missing", "b.md", "missing text"),
                row("moved", "d.md", "moved text"),
                row("same", "a.md", "same text"),
                row("stale", "c.md", "new text"),
                row("twice", "e.md", "twice text"),
            ]
        );
        let after: i64 = home
            .conn
            .query_row(
                "SELECT rowid FROM engine_search_files_fts WHERE object_id = 'same'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(after, kept, "a matching row must not be rewritten");
    }

    #[test]
    fn writes_between_any_two_steps_end_up_indexed_once() {
        // Make the same writes before each step in turn, so that every one lands
        // ahead of, at and behind the walk.
        let seed = |home: &Home| {
            home.policy(VALID_POLICY);
            for name in ["a", "c", "e", "g"] {
                home.put("snapshots", name, &format!("{name}.md"), Some(name));
            }
            home.put("fork_base_snapshots", "base", "h.md", Some("base"));
            for table in ["snapshots", "fork_base_snapshots"] {
                home.put(table, "forked", "forked.md", Some("forked"));
            }
            home.conn
                .execute(
                    "INSERT INTO chat_threads (workspace_id, thread_id, title, created_at_ms, \
                     updated_at_ms, linked_object_id) VALUES ('w', 't', 'Title', 1, 1, 'a')",
                    [],
                )
                .unwrap();
            home.message("t", 1, "one", "first");
            home.message("t", 2, "two", "second");
        };
        let writes = |home: &Home| {
            home.save("a", "z.md", "a moved last");
            home.save("g", "0.md", "g moved first");
            home.save("c", "c.md", "c edited");
            home.delete("e");
            home.delete("forked");
            home.save("d", "d.md", "d created");
            home.save("base", "h.md", "base edited");
            home.message("t", 3, "three", "third");
            dohc_engine_domain::chats::upsert_chat_search_index_row(
                &home.conn,
                "w",
                "t",
                "three",
                "Sam\nthird",
            )
            .unwrap();
        };
        let home = Home::new();
        seed(&home);
        let chat_search = || {
            let query = crate::search::query_chat_messages_granular_bounded;
            query(&home.conn, "w", "Sam", 100, 10_000).unwrap()
        };
        let steps = home.build(|_| assert!(chat_search().incomplete));
        assert!(!chat_search().incomplete);
        assert_eq!(chat_search().results.len(), 2);
        assert!(steps > 10, "a build this size takes many steps: {steps}");

        for at in 1..=steps {
            home.reset();
            seed(&home);
            home.build(|step| {
                if step == at {
                    writes(&home);
                }
            });
            assert_eq!(
                home.files(),
                [
                    row("a", "z.md", "a moved last"),
                    row("base", "h.md", "base edited"),
                    row("c", "c.md", "c edited"),
                    row("d", "d.md", "d created"),
                    row("g", "0.md", "g moved first"),
                ],
                "writes before step {at}"
            );
            assert_eq!(
                home.chat(),
                [
                    row("t", THREAD_HEADER_MESSAGE_ID, "Title"),
                    row("t", "one", "Sam\nfirst"),
                    row("t", "three", "Sam\nthird"),
                    row("t", "two", "Sam\nsecond"),
                ],
                "writes before step {at}"
            );
        }
    }

    #[test]
    fn a_policy_that_breaks_or_changes_during_a_build_starts_it_over() {
        let home = Home::new();
        let seed = || {
            home.reset();
            home.policy(VALID_POLICY);
            for name in ["a", "b", "c"] {
                home.put("snapshots", name, &format!("{name}.md"), Some(name));
            }
        };
        seed();
        let steps = home.build(|_| {});
        for at in 1..steps {
            // Broken for one write, which leaves no row, then valid again.
            seed();
            home.build(|step| {
                if step == at {
                    home.policy("not a policy [");
                    home.save("a", "a.md", "written while broken");
                    home.policy(VALID_POLICY);
                }
            });
            assert_eq!(
                home.files()[0],
                row("a", "a.md", "written while broken"),
                "broken before step {at}"
            );

            // Still broken at the end: certified as such, and repaired later.
            seed();
            home.build(|step| {
                if step == at {
                    home.policy("not a policy [");
                    home.save("b", "b.md", "written while broken");
                }
            });
            home.policy(VALID_POLICY);
            assert!(!home.certified());
            home.build(|_| {});
            assert_eq!(home.files()[1], row("b", "b.md", "written while broken"));
        }
    }

    #[test]
    fn a_build_given_up_between_steps_is_never_certified() {
        let home = Home::new();
        home.policy(VALID_POLICY);
        for name in ["a", "b", "c"] {
            home.put("snapshots", name, &format!("{name}.md"), Some(name));
        }
        let SearchIndexStep::More(given_up) = home.step(None) else {
            panic!("one step cannot index three files");
        };
        drop(given_up);
        assert!(!home.certified());
        home.build(|_| {});
        assert_eq!(home.files().len(), 3);
        assert!(matches!(home.step(None), SearchIndexStep::Done));
    }

    #[test]
    fn fork_base_capture_replaces_its_fallback_fts_row() {
        let scratch = dohc_engine_testkit::ScratchDir::new().expect("scratch");
        let policy = read_engine_search_policy(scratch.path());
        let conn = Connection::open_in_memory().expect("open memory database");
        conn.execute_batch(
            "CREATE VIRTUAL TABLE engine_search_files_fts USING fts5(\
                 workspace_id UNINDEXED, version_id UNINDEXED, \
                 object_id UNINDEXED, path UNINDEXED, text, tokenize='trigram'\
             );\
             CREATE TABLE fork_base_snapshots (\
                 workspace_id TEXT NOT NULL, version_id TEXT NOT NULL, \
                 object_id TEXT NOT NULL, \
                 PRIMARY KEY (workspace_id, version_id, object_id)\
             );\
             INSERT INTO fork_base_snapshots (workspace_id, version_id, object_id) \
             VALUES ('workspace', 'branch', 'object');\
             INSERT INTO engine_search_files_fts \
             (workspace_id, version_id, object_id, path, text) \
             VALUES ('workspace', 'branch', 'object', 'old.md', 'stale fallback text');",
        )
        .expect("seed fork fallback index");

        update_file_search_index_for_capture(
            &conn,
            &policy,
            "workspace",
            "branch",
            "object",
            "new.md",
            "replacement text",
            false,
        )
        .expect("replace fallback index row");

        let rows: Vec<(String, String)> = conn
            .prepare(
                "SELECT path, text FROM engine_search_files_fts \
                 WHERE workspace_id = ?1 AND version_id = ?2 AND object_id = ?3",
            )
            .expect("prepare index query")
            .query_map(params!["workspace", "branch", "object"], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .expect("query index")
            .collect::<rusqlite::Result<_>>()
            .expect("read index rows");
        assert_eq!(
            rows,
            vec![("new.md".to_owned(), "replacement text".to_owned())]
        );
    }
}
