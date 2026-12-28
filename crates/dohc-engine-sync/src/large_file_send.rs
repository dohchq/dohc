//! Sending files past the ordinary limit.
//!
//! A change can only name content that a relay has in full, so a large file's
//! changes are not sent as they are made. What is sent is built from two
//! states: the file as the log last left it, and as it is here now. A named
//! version also needs the copy it began with for merging. Other intermediate
//! changes stay in this computer's History.

use dohc_engine_storage::{MAX_ORDINARY_FILE_BYTES, hex_sha256};
use rusqlite::{Connection, OptionalExtension as _, Transaction, params};
use serde_json::{Value, json};

use crate::SyncError;
use crate::moment_apply::large_files::{
    SentChange, last_sent_changes, record_made_change_in_tx, waits_for_an_answer,
};
use crate::outbound::PortableBefore;

/// Whether a file that `$moment` changed was large here once. Its size says so,
/// because an app's file can have had the same bytes in one row.
macro_rules! was_large_here_sql {
    ($moment:literal) => {
        concat!(
            "EXISTS(SELECT 1 FROM moments was JOIN binary_blobs large \
               ON large.sha256=was.after_binary_sha256 AND large.byte_length>10485760 \
             WHERE was.workspace_id=",
            $moment,
            ".workspace_id AND was.object_id=",
            $moment,
            ".object_id)"
        )
    };
}
pub(crate) use was_large_here_sql;
const _: () = assert!(MAX_ORDINARY_FILE_BYTES == 10_485_760);

/// More than any file needs, so that a mistake here can't hang a save.
const MAX_CHANGES_AT_ONCE: usize = 32;

/// One large file in one version.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LargeFile {
    pub workspace_id: String,
    pub version_id: String,
    pub object_id: String,
}

/// The next thing to do so that other computers get a file as it is here.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Next {
    Nothing,
    /// Another version sends its large content first.
    Later,
    /// It never was a large file elsewhere, and is none here any more.
    Ordinary,
    /// A relay needs this content first.
    Upload(String),
    /// Say that the version began with this file.
    Begin(ForkRow),
    Change(Change),
}

/// The file a version began with, as it is sent.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ForkRow {
    /// Its change as other computers know it.
    moment_id: String,
    /// The version has moved on from it.
    base_only: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Change {
    /// The change here that made the file what it is, when that is what is
    /// sent and it was not sent before.
    own: Option<String>,
    from: Option<SentChange>,
    /// The other file that someone here chose between.
    answers: Option<String>,
    /// The path and content to leave. `None` deletes the file.
    to: Option<(String, String)>,
    /// Every change it follows, for an id two computers agree on.
    follows: Vec<String>,
}

struct Here {
    left: Option<(String, String)>,
    /// The newest change made or taken here.
    moment_id: String,
    is_delete: bool,
    is_recovery: bool,
    /// An ordinary file can take a text name, and be large again elsewhere.
    is_text: bool,
}

fn corrupt(error: rusqlite::Error) -> SyncError {
    SyncError::corrupt(error)
}

fn here(conn: &Connection, file: &LargeFile) -> Result<Option<Here>, SyncError> {
    let coordinate = params![file.workspace_id, file.version_id, file.object_id];
    let head: Option<Here> = conn
        .prepare_cached(concat!(
            "SELECT s.path,COALESCE(s.binary_sha256,s.blob_sha256),s.latest_moment_id, \
               EXISTS(SELECT 1 FROM moments m WHERE m.workspace_id=s.workspace_id \
                 AND m.moment_id=s.latest_moment_id AND NOT (",
            dohc_engine_domain::exclude_capture_recovery_sql!("m"),
            ")),s.content_kind='text' \
             FROM snapshots s WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3"
        ))
        .and_then(|mut select| {
            select
                .query_row(coordinate, |row| {
                    Ok(Here {
                        left: Some((row.get(0)?, row.get(1)?)),
                        moment_id: row.get(2)?,
                        is_delete: false,
                        is_recovery: row.get(3)?,
                        is_text: row.get(4)?,
                    })
                })
                .optional()
        })
        .map_err(corrupt)?;
    if head.is_some() {
        return Ok(head);
    }
    // Missing is not deleted: the file may never have become this version's,
    // as when another file kept its name. A checked delete can still fail.
    conn.prepare_cached(
        "SELECT m.moment_id,m.operation='delete' AND NOT EXISTS(SELECT 1 FROM materialization_jobs j \
           WHERE j.workspace_id=m.workspace_id AND j.job_id='restore-delete-mat_'||m.moment_id) \
         FROM moments m WHERE m.workspace_id=?1 AND m.version_id=?2 AND m.object_id=?3 \
           AND COALESCE(m.sync_record_only,0)=0 ORDER BY m.moment_order DESC LIMIT 1",
    )
    .and_then(|mut select| {
        select
            .query_row(coordinate, |row| {
                Ok(Here {
                    left: None,
                    moment_id: row.get(0)?,
                    is_delete: row.get(1)?,
                    is_recovery: false,
                    is_text: false,
                })
            })
            .optional()
    })
    .map_err(corrupt)
}

/// Whether the log has the change `moment_id`.
pub(crate) fn is_sent(
    conn: &Connection,
    workspace_id: &str,
    moment_id: &str,
) -> Result<bool, SyncError> {
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM replication_log WHERE workspace_id=?1 \
         AND op_kind='moment.append' AND json_extract(payload_json,'$.momentId')=?2 \
         AND apply_disposition='applied')",
    )
    .and_then(|mut select| select.query_row([workspace_id, moment_id], |row| row.get(0)))
    .map_err(corrupt)
}

/// Whether the change `moment_id` goes with an answer that is still to be sent.
fn is_part_of_an_answer(
    conn: &Connection,
    workspace_id: &str,
    moment_id: &str,
) -> Result<bool, SyncError> {
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM replication_pending_conflict_moments \
         WHERE workspace_id=?1 AND moment_id=?2)",
    )
    .and_then(|mut select| select.query_row([workspace_id, moment_id], |row| row.get(0)))
    .map_err(corrupt)
}

/// Whether a computer that has the log knows `file` as a large one.
pub(crate) fn is_large_elsewhere(conn: &Connection, file: &LargeFile) -> Result<bool, SyncError> {
    // By version, and without its column's type, or this reads the whole log.
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM versions v CROSS JOIN replication_log r JOIN binary_blobs b \
             ON b.sha256=json_extract(r.payload_json,'$.payloadAfterBlobSha256') \
           WHERE v.workspace_id=?1 AND r.workspace_id=?1 AND r.op_kind='moment.append' \
             AND json_extract(r.payload_json,'$.versionId')=+v.version_id \
             AND json_extract(r.payload_json,'$.objectId')=?2 \
             AND r.apply_disposition='applied' AND b.byte_length>?3) \
         OR EXISTS(SELECT 1 FROM replication_log r \
             JOIN json_each(r.payload_json,'$.forkSnapshots') f JOIN binary_blobs b \
             ON b.sha256=CASE f.type WHEN 'object' THEN json_extract(f.value,'$.blobSha256') END \
           WHERE r.workspace_id=?1 AND r.op_kind='version.create' \
             AND r.apply_disposition='applied' \
             AND json_extract(f.value,'$.objectId')=?2 AND b.byte_length>?3)",
    )
    .and_then(|mut select| {
        select.query_row(
            params![
                file.workspace_id,
                file.object_id,
                MAX_ORDINARY_FILE_BYTES as i64
            ],
            |row| row.get(0),
        )
    })
    .map_err(corrupt)
}

/// Whether `file` is here, is small in every version, and nobody is asked
/// about it.
fn is_small_everywhere_here(conn: &Connection, file: &LargeFile) -> Result<bool, SyncError> {
    conn.prepare_cached(
        "WITH here AS (SELECT binary_sha256 FROM snapshots WHERE workspace_id=?1 AND object_id=?2), \
           begun AS (SELECT binary_sha256 FROM fork_base_snapshots \
             WHERE workspace_id=?1 AND object_id=?2) \
         SELECT EXISTS(SELECT 1 FROM here) \
           AND NOT EXISTS(SELECT 1 FROM binary_blobs WHERE byte_length>?3 \
             AND sha256 IN (SELECT * FROM here UNION ALL SELECT * FROM begun)) \
           AND NOT EXISTS(SELECT 1 FROM conflicts WHERE workspace_id=?1 AND status='open' \
             AND ?2 IN (current_object_id,incoming_object_id,base_object_id))",
    )
    .and_then(|mut select| {
        select.query_row(
            params![
                file.workspace_id,
                file.object_id,
                MAX_ORDINARY_FILE_BYTES as i64
            ],
            |row| row.get(0),
        )
    })
    .map_err(corrupt)
}

/// What to do next about `file`. `uploaded` is content a relay has though no
/// change in the log names it yet.
pub(crate) fn next(
    conn: &Connection,
    file: &LargeFile,
    uploaded: Option<&str>,
) -> Result<Next, SyncError> {
    let LargeFile {
        workspace_id,
        version_id,
        object_id,
    } = file;
    // Until someone chooses, no computer knows what the file is.
    if waits_for_an_answer(conn, workspace_id, version_id, object_id)? {
        return Ok(Next::Nothing);
    }
    let here = here(conn, file)?;
    if here.as_ref().is_some_and(|here| here.is_text) {
        return Ok(Next::Nothing);
    }
    let now = here.as_ref().and_then(|here| here.left.clone());
    let mut begun_with = unsent_fork_row(conn, file)?;
    if here.is_none() && begun_with.is_none() {
        return Ok(Next::Nothing);
    }
    let mut is_small_here = now.is_some();
    for (_, sha256) in now
        .iter()
        .chain(begun_with.iter().map(|begun_with| &begun_with.left))
    {
        is_small_here &= !is_large(conn, sha256)?;
    }
    if !is_large_elsewhere(conn, file)? {
        if is_small_here {
            // Nothing would tell other computers that it was large, so it
            // follows the ordinary rules here too.
            return Ok(if is_small_everywhere_here(conn, file)? {
                Next::Ordinary
            } else {
                Next::Later
            });
        }
        // Only a dohc that knows large files reads a row that comes late, and
        // nothing small keeps an older one from the log.
        if let Some(begun_with_small) = &begun_with
            && !is_large(conn, &begun_with_small.left.1)?
        {
            begun_with = None;
        }
    }
    if let Some(begun_with) = begun_with {
        let (_, sha256) = &begun_with.left;
        if begun_with.known_as.is_none() && uploaded != Some(sha256) {
            return Ok(Next::Upload(sha256.clone()));
        }
        if begun_with.known_as.is_none() && now.as_ref() == Some(&begun_with.left) {
            return Ok(Next::Change(begun_with.as_change()));
        }
        return Ok(Next::Begin(begun_with.row(now.as_ref())));
    }
    let sent = last_sent_changes(conn, workspace_id, version_id, object_id)?;
    if sent.iter().all(|change| change.left == now) && (now.is_none() || !sent.is_empty()) {
        return Ok(Next::Nothing);
    }
    let Some(here) = here else {
        return Ok(Next::Nothing);
    };
    if here.is_recovery || now.is_none() && !here.is_delete {
        return Ok(Next::Nothing);
    }
    let mut change = Change {
        own: None,
        from: sent.iter().find(|change| change.left.is_some()).cloned(),
        answers: None,
        to: now.clone(),
        follows: sent.iter().map(|change| change.moment_id.clone()).collect(),
    };
    if let Some((path, sha256)) = &now {
        let is_there = uploaded == Some(sha256)
            || sent
                .iter()
                .any(|change| change.left.as_ref().is_some_and(|(_, sent)| sent == sha256));
        if !is_there {
            // The old name is free at once, or another file could take it here
            // and be refused it elsewhere. The content follows.
            if let [
                SentChange {
                    left: Some((sent_path, sent_sha256)),
                    ..
                },
            ] = sent.as_slice()
                && sent_path != path
            {
                change.to = Some((path.clone(), sent_sha256.clone()));
                return Ok(Next::Change(change));
            }
            return Ok(Next::Upload(sha256.clone()));
        }
    }
    change.answers = sent
        .iter()
        .find(|other| Some(*other) != change.from.as_ref())
        .map(|other| other.moment_id.clone());
    if !is_sent(conn, workspace_id, &here.moment_id)? {
        change.own = Some(here.moment_id);
    }
    Ok(Next::Change(change))
}

/// What to send next about `file` by the rules for ordinary files: its content
/// goes with the push, and the change here is the one other computers get, so
/// that its next one follows it there.
fn next_as_ordinary(conn: &Connection, file: &LargeFile) -> Result<Next, SyncError> {
    let Some(here) = here(conn, file)? else {
        return Ok(Next::Nothing);
    };
    // The version still has what it began with and nobody was told that. An
    // older dohc could bring it back after a delete if it came as a late row.
    if let Some(begun_with) =
        unsent_fork_row(conn, file)?.filter(|begun_with| begun_with.moment_id == here.moment_id)
    {
        return Ok(Next::Change(begun_with.as_change()));
    }
    let sent = last_sent_changes(conn, &file.workspace_id, &file.version_id, &file.object_id)?;
    let from = sent.iter().find(|change| change.left.is_some());
    if here.is_recovery
        || here.left.is_none() && (!here.is_delete || from.is_none())
        || sent.iter().any(|change| change.moment_id == here.moment_id)
        || is_sent(conn, &file.workspace_id, &here.moment_id)?
        || is_part_of_an_answer(conn, &file.workspace_id, &here.moment_id)?
    {
        return Ok(Next::Nothing);
    }
    Ok(Next::Change(Change {
        own: Some(here.moment_id),
        from: from.cloned(),
        answers: None,
        to: here.left,
        follows: Vec::new(),
    }))
}

/// Send `file` as the ordinary file it is in every version, and stop tracking
/// it.
fn send_as_ordinary_in_tx(tx: &Transaction<'_>, file: &LargeFile) -> Result<(), SyncError> {
    // A file that is no longer tracked never goes on from here.
    for version_id in version_ids(tx, &file.workspace_id)? {
        let file = LargeFile {
            version_id,
            ..file.clone()
        };
        let next = next_as_ordinary(tx, &file)?;
        next.send_in_tx(tx, &file)?;
        // The change is made here too, or the version's next one would follow
        // a change that others don't have.
        if let Next::Change(change @ Change { own: None, .. }) = &next {
            let (payload, _) = change.payload(tx, &file)?;
            record_made_change_in_tx(tx, &file.workspace_id, payload)?;
        }
    }
    dohc_engine_storage::untrack_large_file(tx, &file.workspace_id, &file.object_id)?;
    Ok(())
}

/// The file a version began with, when the log does not say so yet.
struct BegunWith {
    left: (String, String),
    /// Its change here.
    moment_id: String,
    /// Its change as other computers know it, when they have it.
    known_as: Option<String>,
}

impl BegunWith {
    /// The file as a change of this version. Other computers never get the
    /// change that made it, and a file there must name one they have.
    fn as_change(&self) -> Change {
        Change {
            own: None,
            from: None,
            answers: None,
            to: Some(self.left.clone()),
            follows: vec![self.moment_id.clone()],
        }
    }

    fn row(self, now: Option<&(String, String)>) -> ForkRow {
        ForkRow {
            base_only: now != Some(&self.left),
            moment_id: self.known_as.unwrap_or(self.moment_id),
        }
    }
}

fn unsent_fork_row(conn: &Connection, file: &LargeFile) -> Result<Option<BegunWith>, SyncError> {
    let base: Option<(String, String, String, Option<String>)> = conn
        .prepare_cached(
            "SELECT b.path,b.binary_sha256,b.latest_moment_id,v.fork_version_id \
             FROM fork_base_snapshots b JOIN versions v \
               ON v.workspace_id=b.workspace_id AND v.version_id=b.version_id \
             WHERE b.workspace_id=?1 AND b.version_id=?2 AND b.object_id=?3 \
               AND b.content_kind='binary'",
        )
        .and_then(|mut select| {
            select
                .query_row(
                    params![file.workspace_id, file.version_id, file.object_id],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .optional()
        })
        .map_err(corrupt)?;
    let Some((path, sha256, moment_id, fork_version_id)) = base else {
        return Ok(None);
    };
    let is_known: bool = conn
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM replication_log r \
               JOIN json_each(r.payload_json,'$.forkSnapshots') f \
             WHERE r.workspace_id=?1 AND r.op_kind='version.create' \
               AND r.apply_disposition='applied' \
               AND json_extract(r.payload_json,'$.versionId')=?2 \
               AND CASE f.type WHEN 'object' THEN json_extract(f.value,'$.objectId') END=?3)",
        )
        .and_then(|mut select| {
            select.query_row(
                params![file.workspace_id, file.version_id, file.object_id],
                |row| row.get(0),
            )
        })
        .map_err(corrupt)?;
    if is_known {
        return Ok(None);
    }
    let left = (path, sha256);
    // The same file can have another change here than the one that was sent.
    let mut known_as = None;
    if is_sent(conn, &file.workspace_id, &moment_id)? {
        known_as = Some(moment_id.clone());
    } else if let Some(fork_version_id) = fork_version_id {
        known_as = last_sent_changes(conn, &file.workspace_id, &fork_version_id, &file.object_id)?
            .into_iter()
            .find(|change| change.left.as_ref() == Some(&left))
            .map(|change| change.moment_id);
    }
    let mut begun_with = BegunWith {
        left,
        moment_id,
        known_as,
    };
    if begun_with.known_as.is_none() {
        let stands_for_it = begun_with.as_change().made_id(file);
        if is_sent(conn, &file.workspace_id, &stands_for_it)? {
            begun_with.known_as = Some(stands_for_it);
        }
    }
    Ok(Some(begun_with))
}

/// Make `row` how a file a version began with is sent with that version, or
/// answer `false` while no relay has its content.
pub(crate) fn fork_row_with_version(
    conn: &Connection,
    file: &LargeFile,
    row: &mut Value,
) -> Result<bool, SyncError> {
    let Some(begun_with) = unsent_fork_row(conn, file)?.filter(|row| row.known_as.is_some()) else {
        return Ok(false);
    };
    let now = here(conn, file)?.and_then(|here| here.left);
    begun_with.row(now.as_ref()).apply_to(row);
    Ok(true)
}

impl ForkRow {
    fn apply_to(&self, row: &mut Value) {
        row["latestMomentId"] = json!(self.moment_id);
        if self.base_only {
            row["forkBaseOnly"] = json!(true);
        }
    }
}

impl Next {
    fn send_in_tx(&self, tx: &Transaction<'_>, file: &LargeFile) -> Result<(), SyncError> {
        match self {
            Next::Nothing | Next::Later | Next::Upload(_) => Ok(()),
            Next::Ordinary => send_as_ordinary_in_tx(tx, file),
            Next::Begin(row) => {
                crate::outbound::journal_late_fork_row_in_tx(tx, file, |sent| row.apply_to(sent))
            }
            Next::Change(change) => {
                let (payload, recorded_at_ms) = change.payload(tx, file)?;
                crate::outbound::journal_built_moment_in_tx(
                    tx,
                    &file.workspace_id,
                    payload,
                    recorded_at_ms,
                )
            }
        }
    }
}

/// Put in the log what can be sent about `file` now, up to content that a relay
/// needs first.
pub(crate) fn send_in_tx(
    tx: &Transaction<'_>,
    file: &LargeFile,
    uploaded: Option<&str>,
) -> Result<(), SyncError> {
    if !dohc_engine_storage::is_large_file(tx, &file.workspace_id, &file.object_id)? {
        return send_as_ordinary_in_tx(tx, file);
    }
    crate::moment_apply::large_files::show_file_here_in_tx(
        tx,
        &file.workspace_id,
        &file.version_id,
        &file.object_id,
    )?;
    // One question can take an answer for each computer that was in it.
    for _ in 0..MAX_CHANGES_AT_ONCE {
        let next = next(tx, file, uploaded)?;
        next.send_in_tx(tx, file)?;
        if !matches!(next, Next::Begin(_) | Next::Change(_)) {
            break;
        }
    }
    // Never hold up a save. The next pass goes on.
    Ok(())
}

/// Whether the change `moment_id` can't be sent as it was made, because it
/// belongs to a large file, or to one that was large before it was first sent.
/// Of the second kind that is a change with large content, and one that follows
/// a change others don't have. A file that only could become large is sent as
/// it is too, and then nobody needs the changes that led to it.
pub(crate) fn is_built_to_send(
    conn: &Connection,
    file: &LargeFile,
    moment_id: &str,
) -> Result<bool, SyncError> {
    if dohc_engine_storage::is_large_file(conn, &file.workspace_id, &file.object_id)? {
        // Text is never large, also where another version has the file large.
        return conn
            .prepare_cached(
                "SELECT COALESCE(payload_after_content_kind,'binary')<>'text' FROM moments \
                 WHERE workspace_id=?1 AND moment_id=?2",
            )
            .and_then(|mut select| {
                select.query_row([&file.workspace_id, moment_id], |row| row.get(0))
            })
            .map_err(corrupt);
    }
    conn.prepare_cached(concat!(
        "SELECT ",
        was_large_here_sql!("m"),
        " AND (EXISTS(SELECT 1 FROM binary_blobs b \
               WHERE b.sha256=m.after_binary_sha256 AND b.byte_length>10485760) \
             OR NOT EXISTS(SELECT 1 FROM replication_log r WHERE r.workspace_id=m.workspace_id \
               AND r.op_kind='moment.append' AND r.apply_disposition='applied' \
               AND json_extract(r.payload_json,'$.momentId')=+m.before_latest_moment_id \
               AND json_extract(r.payload_json,'$.versionId') IS +m.version_id) \
             AND NOT EXISTS(SELECT 1 FROM replication_log r \
               JOIN json_each(r.payload_json,'$.forkSnapshots') f \
               WHERE r.workspace_id=m.workspace_id AND r.op_kind='version.create' \
                 AND r.apply_disposition='applied' \
                 AND json_extract(r.payload_json,'$.versionId')=+m.version_id \
                 AND CASE f.type WHEN 'object' THEN \
                   json_extract(f.value,'$.latestMomentId')=m.before_latest_moment_id END)) \
           OR COALESCE(m.payload_after_content_kind,'binary')<>'text' \
             AND EXISTS(SELECT 1 FROM moments later JOIN replication_log r \
               ON r.workspace_id=later.workspace_id AND r.op_kind='moment.append' \
                 AND json_extract(r.payload_json,'$.momentId')=+later.moment_id \
                 AND r.imported=0 \
               WHERE later.workspace_id=m.workspace_id AND later.object_id=m.object_id \
                 AND later.version_id=m.version_id AND later.moment_order>=m.moment_order) \
         FROM moments m WHERE m.workspace_id=?1 AND m.moment_id=?2"
    ))
    .and_then(|mut select| select.query_row([&file.workspace_id, moment_id], |row| row.get(0)))
    .map_err(corrupt)
}

/// Delete `file` on other computers, once someone here gave its name to another
/// file and it has no other place here.
pub(crate) fn send_loss_of_name_in_tx(
    tx: &Transaction<'_>,
    file: &LargeFile,
) -> Result<(), SyncError> {
    let LargeFile {
        workspace_id,
        version_id,
        object_id,
    } = file;
    let is_here = tx
        .prepare_cached(
            "SELECT EXISTS(SELECT 1 FROM snapshots \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3)",
        )
        .and_then(|mut select| {
            select.query_row([workspace_id, version_id, object_id], |row| row.get(0))
        })
        .map_err(corrupt)?;
    if is_here || waits_for_an_answer(tx, workspace_id, version_id, object_id)? {
        return Ok(());
    }
    // Each delete can name two of the changes that nothing follows.
    for _ in 0..MAX_CHANGES_AT_ONCE {
        let sent = last_sent_changes(tx, workspace_id, version_id, object_id)?;
        let Some(from) = sent.iter().find(|change| change.left.is_some()) else {
            break;
        };
        let change = Change {
            own: None,
            from: Some(from.clone()),
            answers: sent
                .iter()
                .find(|other| *other != from)
                .map(|other| other.moment_id.clone()),
            to: None,
            follows: sent.iter().map(|change| change.moment_id.clone()).collect(),
        };
        let (payload, recorded_at_ms) = change.payload(tx, file)?;
        crate::outbound::journal_built_moment_in_tx(tx, workspace_id, payload, recorded_at_ms)?;
    }
    Ok(())
}

impl Change {
    fn payload(&self, tx: &Transaction<'_>, file: &LargeFile) -> Result<(Value, i64), SyncError> {
        let from = match &self.from {
            Some(from) => sent_payload(tx, file, from)?,
            // It creates the file, also again after a delete.
            None => json!({"operation": "delete"}),
        };
        let own = match &self.own {
            Some(moment_id) => Some(crate::outbound::moment_append_payload_in_tx(
                tx,
                &file.workspace_id,
                moment_id,
            )?),
            None => None,
        };
        let (mut payload, recorded_at_ms) = match own {
            Some(own) => own,
            None => self.unmade(tx, file, &from)?,
        };
        PortableBefore::published(&from).apply_to(&mut payload);
        let from_path = self.from.as_ref().and_then(|from| from.left.as_ref());
        payload["operation"] = json!(match (&self.to, from_path) {
            (None, _) => "delete",
            (Some((path, _)), Some((from, _))) if path != from => "rename",
            _ => "write",
        });
        match &self.to {
            Some((path, sha256)) => {
                payload["path"] = json!(path);
                payload["payloadAfterPath"] = json!(path);
                // Its own content can be text.
                if payload["payloadAfterBlobSha256"] != json!(sha256) {
                    payload["payloadAfterContentKind"] = json!("binary");
                    payload["payloadAfterBlobSha256"] = json!(sha256);
                    payload["payloadAfterByteLength"] = json!(stored_length(tx, sha256)?);
                }
            }
            // Name the file other computers have, not one they never got.
            None => {
                payload["path"] = from["payloadAfterPath"].clone();
                for field in [
                    "payloadAfterPath",
                    "payloadAfterContentKind",
                    "payloadAfterBlobSha256",
                    "payloadAfterByteLength",
                ] {
                    payload[field] = from[field].clone();
                }
            }
        }
        if let Some(answers) = &self.answers {
            payload["answersMomentId"] = json!(answers);
        }
        Ok((payload, recorded_at_ms))
    }

    /// A change nobody made as such: it brings the log to where the file is.
    fn unmade(
        &self,
        tx: &Transaction<'_>,
        file: &LargeFile,
        from: &Value,
    ) -> Result<(Value, i64), SyncError> {
        let (created_at_ms, updated_at_ms): (i64, Option<i64>) = tx
            .query_row(
                "SELECT o.created_at_ms,s.updated_at_ms FROM file_objects o LEFT JOIN snapshots s \
                   ON s.workspace_id=o.workspace_id AND s.object_id=o.object_id AND s.version_id=?3 \
                 WHERE o.workspace_id=?1 AND o.object_id=?2",
                params![file.workspace_id, file.object_id, file.version_id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .map_err(corrupt)?;
        let recorded_at_ms = from["recordedAtMs"]
            .as_i64()
            .max(updated_at_ms)
            .unwrap_or(created_at_ms);
        let payload = json!({
            "momentId": self.made_id(file),
            "versionId": file.version_id,
            "objectId": file.object_id,
            "objectCreatedAtMs": created_at_ms,
            "recordedAtMs": recorded_at_ms,
            "metadata": {"origin": "sync", "summary": null, "correlationId": null},
            "authors": null,
        });
        Ok((payload, recorded_at_ms))
    }

    /// The id of a change nobody made as such. Two computers that choose the
    /// same file make the same change.
    fn made_id(&self, file: &LargeFile) -> String {
        let mut identity = vec![
            file.workspace_id.as_str(),
            &file.version_id,
            &file.object_id,
        ];
        identity.extend(self.follows.iter().map(String::as_str));
        if let Some((path, sha256)) = &self.to {
            identity.extend([path.as_str(), sha256]);
        }
        let digest = hex_sha256(identity.join("\0").as_bytes());
        format!("large_file_{}", &digest[..32])
    }
}

/// A sent change in the shape of a `moment.append`.
fn sent_payload(
    conn: &Connection,
    file: &LargeFile,
    change: &SentChange,
) -> Result<Value, SyncError> {
    let payload: Option<String> = conn
        .query_row(
            "SELECT payload_json FROM replication_log WHERE workspace_id=?1 \
             AND op_kind='moment.append' AND json_extract(payload_json,'$.momentId')=?2 \
             AND apply_disposition='applied' ORDER BY rowid LIMIT 1",
            params![file.workspace_id, change.moment_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(corrupt)?;
    if let Some(payload) = payload {
        let payload: Value = serde_json::from_str(&payload).map_err(SyncError::corrupt)?;
        // The same change can name the file a version began with, in another one.
        if payload["versionId"] == json!(file.version_id) {
            return Ok(payload);
        }
    }
    let Some((path, sha256)) = &change.left else {
        return Err(SyncError::CoordinateDiverged);
    };
    // The version can have begun with it as an ordinary text file.
    let begun_with: Option<(i64, String, Option<i64>)> = conn
        .query_row(
            "SELECT s.updated_at_ms,s.content_kind,COALESCE( \
               (SELECT byte_length FROM binary_blobs WHERE sha256=s.binary_sha256), \
               (SELECT byte_length FROM blobs WHERE sha256=s.blob_sha256)) \
             FROM fork_base_snapshots s \
             WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3 \
               AND COALESCE(s.binary_sha256,s.blob_sha256)=?4",
            params![file.workspace_id, file.version_id, file.object_id, sha256],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(corrupt)?;
    let (updated_at_ms, kind, byte_length) = match begun_with {
        Some((updated_at_ms, kind, byte_length)) => (Some(updated_at_ms), kind, byte_length),
        None => (None, "binary".to_owned(), stored_length(conn, sha256)?),
    };
    Ok(json!({
        "momentId": change.moment_id,
        "versionId": file.version_id,
        "objectId": file.object_id,
        "operation": "write",
        "recordedAtMs": updated_at_ms,
        "payloadAfterPath": path,
        "payloadAfterContentKind": kind,
        "payloadAfterBlobSha256": sha256,
        "payloadAfterByteLength": byte_length,
        "metadata": {"origin": "sync", "summary": null, "correlationId": null},
    }))
}

pub(crate) fn stored_length(conn: &Connection, sha256: &str) -> Result<Option<i64>, SyncError> {
    conn.query_row(
        "SELECT byte_length FROM binary_blobs WHERE sha256=?1",
        [sha256],
        |row| row.get(0),
    )
    .optional()
    .map_err(corrupt)
}

/// Whether a relay takes content of this length only in parts.
pub(crate) fn goes_in_parts(byte_length: u64) -> bool {
    byte_length > MAX_ORDINARY_FILE_BYTES as u64
}

/// Whether a relay takes this content only in parts.
fn is_large(conn: &Connection, sha256: &str) -> Result<bool, SyncError> {
    let length = stored_length(conn, sha256)?.unwrap_or_default();
    Ok(goes_in_parts(length.max(0) as u64))
}

/// The versions of `workspace_id`, the main one first.
fn version_ids(conn: &Connection, workspace_id: &str) -> Result<Vec<String>, SyncError> {
    conn.prepare_cached(
        "SELECT v.version_id FROM versions v \
         JOIN versioned_workspaces w ON w.workspace_id=v.workspace_id WHERE v.workspace_id=?1 \
         ORDER BY v.version_id<>w.main_version_id,v.created_at_ms,v.version_id",
    )
    .and_then(|mut select| {
        select
            .query_map([workspace_id], |row| row.get(0))?
            .collect()
    })
    .map_err(corrupt)
}

/// The files that versions still have as the log says they began with them.
/// Each takes a search of the whole log to find, and most never change, so
/// this one search is for all of them.
fn files_as_versions_began(
    conn: &Connection,
    workspace_id: &str,
) -> Result<std::collections::BTreeSet<(String, String)>, SyncError> {
    // Expand each fork once. Otherwise SQLite can walk the entire array for
    // every snapshot in the version before comparing object ids.
    const SQL: &str = "SELECT s.version_id,s.object_id FROM replication_log r \
           JOIN json_each(r.payload_json,'$.forkSnapshots') f \
           CROSS JOIN snapshots s ON s.workspace_id=r.workspace_id \
             AND s.version_id=json_extract(r.payload_json,'$.versionId') \
             AND s.object_id=CASE f.type WHEN 'object' THEN json_extract(f.value,'$.objectId') END \
         WHERE r.workspace_id=?1 AND r.op_kind='version.create' \
           AND r.apply_disposition='applied' \
           AND json_extract(f.value,'$.forkBaseOnly') IS NOT 1 \
           AND s.path=json_extract(f.value,'$.path') \
           AND s.binary_sha256=json_extract(f.value,'$.blobSha256') \
           AND NOT EXISTS(SELECT 1 FROM replication_log m \
             WHERE m.workspace_id=r.workspace_id AND m.op_kind='moment.append' \
               AND json_extract(m.payload_json,'$.versionId')=+s.version_id \
               AND json_extract(m.payload_json,'$.objectId')=+s.object_id)";
    let read = |sql: &str| -> rusqlite::Result<_> {
        conn.prepare_cached(sql)?
            .query_map([workspace_id], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect()
    };
    match read(SQL) {
        // The old plan can skip malformed array members when there are no
        // candidate snapshots. Preserve its result or error on corrupt data.
        Err(rusqlite::Error::SqliteFailure(_, Some(message))) if message == "malformed JSON" => {
            read(&SQL.replace("CROSS JOIN snapshots", "JOIN snapshots"))
        }
        result => result,
    }
    .map_err(corrupt)
}

#[test]
fn malformed_fork_members_only_fail_when_the_original_join_reads_them() {
    use dohc_engine_storage::StorageError;

    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        r#"CREATE TABLE replication_log(
             workspace_id TEXT,op_kind TEXT,payload_json TEXT,apply_disposition TEXT);
           CREATE TABLE snapshots(
             workspace_id TEXT,version_id TEXT,object_id TEXT,path TEXT,binary_sha256 TEXT,
             PRIMARY KEY(workspace_id,version_id,object_id));
           INSERT INTO snapshots VALUES ('ws','draft','a','one','sha');
           INSERT INTO replication_log VALUES
             ('ws','version.create','{"versionId":"draft","forkSnapshots":[
               {"objectId":"a","path":"one","blobSha256":"sha"}]}','applied'),
             ('ws','version.create','{"versionId":"missing","forkSnapshots":["bad"]}','applied');"#,
    )
    .unwrap();
    assert_eq!(
        files_as_versions_began(&conn, "ws").unwrap(),
        std::collections::BTreeSet::from([("draft".to_owned(), "a".to_owned())])
    );
    conn.execute(
        "INSERT INTO snapshots VALUES ('ws','missing','b','two','sha')",
        [],
    )
    .unwrap();
    assert!(matches!(
        files_as_versions_began(&conn, "ws"),
        Err(SyncError::Storage(StorageError::StateCorrupt { .. }))
    ));
}

/// Every large file of `workspace_id` in every version, but those that a
/// version has as it began and others know that.
pub(crate) fn large_files(
    conn: &Connection,
    workspace_id: &str,
) -> Result<Vec<LargeFile>, SyncError> {
    if !dohc_engine_storage::has_large_file_tables(conn)? {
        return Ok(Vec::new());
    }
    let object_ids: std::collections::BTreeSet<_> =
        dohc_engine_storage::large_file_ids(conn, workspace_id)?
            .into_iter()
            .collect();
    if object_ids.is_empty() {
        return Ok(Vec::new());
    }
    let unchanged = files_as_versions_began(conn, workspace_id)?;
    let mut files = Vec::new();
    for version_id in version_ids(conn, workspace_id)? {
        for object_id in &object_ids {
            if !unchanged.contains(&(version_id.clone(), object_id.clone())) {
                files.push(LargeFile {
                    workspace_id: workspace_id.to_owned(),
                    version_id: version_id.clone(),
                    object_id: object_id.clone(),
                });
            }
        }
    }
    Ok(files)
}

pub(crate) fn has_large_head(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
    object_id: &str,
) -> Result<bool, SyncError> {
    conn.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM snapshots s JOIN binary_blobs b ON b.sha256=s.binary_sha256 \
         WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3 AND b.byte_length>?4)",
    )
    .and_then(|mut select| {
        select.query_row(
            params![
                workspace_id,
                version_id,
                object_id,
                MAX_ORDINARY_FILE_BYTES as i64
            ],
            |row| row.get(0),
        )
    })
    .map_err(corrupt)
}

/// Local rows waiting behind the push cursor, including a version’s initial files.
fn pending_file_changes(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<std::collections::BTreeSet<String>, SyncError> {
    conn.prepare_cached(
        "WITH pending AS ( \
           SELECT r.op_kind, r.payload_json \
           FROM replication_log r \
           LEFT JOIN sync_relay_push_state p \
             ON p.workspace_id=r.workspace_id AND p.origin_id=r.origin_id \
           WHERE r.workspace_id=?1 AND r.imported=0 AND r.origin_seq>COALESCE(p.pushed_seq,-1) \
             AND r.apply_disposition='applied' AND r.op_kind IN ('moment.append','version.create') \
             AND json_extract(r.payload_json,'$.versionId')=?2 \
         ) \
         SELECT json_extract(payload_json,'$.objectId') FROM pending WHERE op_kind='moment.append' \
         UNION \
         SELECT json_extract(f.value,'$.objectId') \
           FROM pending r JOIN json_each(r.payload_json,'$.forkSnapshots') f \
          WHERE r.op_kind='version.create' \
            AND CASE f.type WHEN 'object' THEN json_extract(f.value,'$.forkBaseOnly') IS NOT 1 END",
    )
    .and_then(|mut select| {
        select
            .query_map([workspace_id, version_id], |row| {
                row.get::<_, Option<String>>(0)
            })?
            .filter_map(Result::transpose)
            .collect()
    })
    .map_err(corrupt)
}

/// A tracked file whose newest change has yet to reach the relay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UnsentLargeFile {
    pub path: String,
    pub object_id: String,
    pub version_id: String,
    pub sha256: String,
    pub byte_length: u64,
    /// The upload that must go first, even if the other version has
    /// since deleted the file it began with.
    pub required_copy: Option<RequiredFileCopy>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RequiredFileCopy {
    pub version_id: String,
    pub sha256: String,
    pub byte_length: u64,
}

/// Follow the same order as the sender. A small replacement can have to
/// wait until *some* version first publishes this object as a large file.
fn first_upload_elsewhere(
    conn: &Connection,
    file: &LargeFile,
) -> Result<Option<(String, String)>, SyncError> {
    for version_id in version_ids(conn, &file.workspace_id)? {
        if version_id == file.version_id {
            continue;
        }
        let other = LargeFile {
            version_id,
            ..file.clone()
        };
        if let Next::Upload(sha256) = next(conn, &other, None)? {
            return Ok(Some((other.version_id, sha256)));
        }
    }
    Ok(None)
}

/// Count locally journaled changes until the relay accepts them.
pub fn unsent_large_files(
    conn: &Connection,
    workspace_id: &str,
    version_id: &str,
) -> Result<Vec<UnsentLargeFile>, SyncError> {
    let objects = dohc_engine_storage::large_file_ids(conn, workspace_id)?;
    if objects.is_empty() {
        return Ok(Vec::new());
    }
    let pending = pending_file_changes(conn, workspace_id, version_id)?;
    let unchanged = files_as_versions_began(conn, workspace_id)?;
    let mut unsent = Vec::new();
    for object_id in objects {
        let file = LargeFile {
            workspace_id: workspace_id.to_owned(),
            version_id: version_id.to_owned(),
            object_id,
        };

        let Some(Here {
            left: Some((path, sha256)),
            is_text: false,
            is_recovery: false,
            ..
        }) = here(conn, &file)?
        else {
            continue;
        };
        let queued = pending.contains(&file.object_id);
        if !queued && unchanged.contains(&(file.version_id.clone(), file.object_id.clone())) {
            continue;
        }
        let byte_length = stored_length(conn, &sha256)?.unwrap_or_default().max(0) as u64;
        let required = match next(conn, &file, None)? {
            Next::Nothing | Next::Ordinary if !queued => continue,
            Next::Nothing
                if waits_for_an_answer(conn, workspace_id, version_id, &file.object_id)? =>
            {
                continue;
            }
            Next::Later => first_upload_elsewhere(conn, &file)?,
            Next::Upload(first) if first != sha256 => Some((file.version_id.clone(), first)),
            _ => None,
        };
        let required_copy = if let Some((version_id, sha256)) = required {
            Some(RequiredFileCopy {
                version_id,
                byte_length: stored_length(conn, &sha256)?.unwrap_or_default().max(0) as u64,
                sha256,
            })
        } else {
            None
        };
        unsent.push(UnsentLargeFile {
            path,
            object_id: file.object_id,
            version_id: file.version_id,
            sha256,
            byte_length,
            required_copy,
        });
    }
    unsent.sort_unstable_by(|a, b| a.path.cmp(&b.path));
    Ok(unsent)
}
