//! Sending files past the ordinary limit.
//!
//! A change can only name content that a relay has in full, so a large file's
//! changes are not sent as they are made. What is sent is built from two
//! states: the file as the log last left it, and as it is here now. Versions
//! in between stay in this computer's History.

use dohc_engine_storage::{MAX_ORDINARY_FILE_BYTES, hex_sha256};
use rusqlite::{Connection, OptionalExtension as _, Transaction, params};
use serde_json::{Value, json};

use crate::SyncError;
use crate::moment_apply::large_files::{SentChange, last_sent_changes, waits_for_an_answer};
use crate::outbound::PortableBefore;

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
}

fn corrupt(error: rusqlite::Error) -> SyncError {
    SyncError::corrupt(error)
}

fn here(conn: &Connection, file: &LargeFile) -> Result<Option<Here>, SyncError> {
    let coordinate = params![file.workspace_id, file.version_id, file.object_id];
    let head: Option<(String, String, String, bool)> = conn
        .prepare_cached(concat!(
            "SELECT s.path,s.binary_sha256,s.latest_moment_id, \
               EXISTS(SELECT 1 FROM moments m WHERE m.workspace_id=s.workspace_id \
                 AND m.moment_id=s.latest_moment_id AND NOT (",
            dohc_engine_domain::exclude_capture_recovery_sql!("m"),
            ")) \
             FROM snapshots s WHERE s.workspace_id=?1 AND s.version_id=?2 AND s.object_id=?3 \
               AND s.content_kind='binary'"
        ))
        .and_then(|mut select| {
            select
                .query_row(coordinate, |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .optional()
        })
        .map_err(corrupt)?;
    if let Some((path, sha256, moment_id, is_recovery)) = head {
        return Ok(Some(Here {
            left: Some((path, sha256)),
            moment_id,
            is_delete: false,
            is_recovery,
        }));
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
    let now = here.as_ref().and_then(|here| here.left.clone());
    match unsent_fork_row(conn, file, now.as_ref(), uploaded)? {
        Next::Nothing => {}
        next => return Ok(next),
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

/// The file a version began with, when that was not sent with the version.
fn unsent_fork_row(
    conn: &Connection,
    file: &LargeFile,
    now: Option<&(String, String)>,
    uploaded: Option<&str>,
) -> Result<Next, SyncError> {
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
        return Ok(Next::Nothing);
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
        return Ok(Next::Nothing);
    }
    let left = Some((path, sha256));
    // The same file can have another change here than the one that was sent.
    let mut known_as = None;
    if is_sent(conn, &file.workspace_id, &moment_id)? {
        known_as = Some(moment_id.clone());
    } else if let Some(fork_version_id) = fork_version_id {
        known_as = last_sent_changes(conn, &file.workspace_id, &fork_version_id, &file.object_id)?
            .into_iter()
            .find(|change| change.left == left)
            .map(|change| change.moment_id);
    }
    let (_, sha256) = left.as_ref().expect("the fork base has the file");
    if known_as.is_none() && uploaded != Some(sha256) {
        return Ok(Next::Upload(sha256.clone()));
    }
    Ok(Next::Begin(ForkRow {
        moment_id: known_as.unwrap_or(moment_id),
        base_only: now != left.as_ref(),
    }))
}

/// Make `row` how a file a version began with is sent with that version, or
/// answer `false` while no relay has its content.
pub(crate) fn fork_row_with_version(
    conn: &Connection,
    file: &LargeFile,
    row: &mut Value,
) -> Result<bool, SyncError> {
    let now = here(conn, file)?.and_then(|here| here.left);
    let Next::Begin(known) = unsent_fork_row(conn, file, now.as_ref(), None)? else {
        return Ok(false);
    };
    known.apply_to(row);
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

/// Put in the log what can be sent about `file` now, and return the content a
/// relay needs before the rest.
pub(crate) fn send_in_tx(
    tx: &Transaction<'_>,
    file: &LargeFile,
    uploaded: Option<&str>,
) -> Result<Option<String>, SyncError> {
    crate::moment_apply::large_files::show_file_here_in_tx(
        tx,
        &file.workspace_id,
        &file.version_id,
        &file.object_id,
    )?;
    // One question can take an answer for each computer that was in it.
    for _ in 0..MAX_CHANGES_AT_ONCE {
        match next(tx, file, uploaded)? {
            Next::Nothing => return Ok(None),
            Next::Upload(sha256) => return Ok(Some(sha256)),
            Next::Begin(row) => {
                crate::outbound::journal_late_fork_row_in_tx(tx, file, |sent| row.apply_to(sent))?;
            }
            Next::Change(change) => {
                let (payload, recorded_at_ms) = change.payload(tx, file)?;
                crate::outbound::journal_built_moment_in_tx(
                    tx,
                    &file.workspace_id,
                    payload,
                    recorded_at_ms,
                )?;
            }
        }
    }
    // Never hold up a save. The next pass goes on.
    Ok(None)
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
                payload["payloadAfterBlobSha256"] = json!(sha256);
                payload["payloadAfterByteLength"] = json!(stored_length(tx, sha256)?);
            }
            // Name the file other computers have, not one they never got.
            None => {
                payload["path"] = from["payloadAfterPath"].clone();
                for field in [
                    "payloadAfterPath",
                    "payloadAfterBlobSha256",
                    "payloadAfterByteLength",
                ] {
                    payload[field] = from[field].clone();
                }
            }
        }
        payload["payloadAfterContentKind"] = json!("binary");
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
        // Two computers that choose the same file make the same change.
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
        let payload = json!({
            "momentId": format!("large_file_{}", &digest[..32]),
            "versionId": file.version_id,
            "objectId": file.object_id,
            "objectCreatedAtMs": created_at_ms,
            "recordedAtMs": recorded_at_ms,
            "metadata": {"origin": "sync", "summary": null, "correlationId": null},
            "authors": null,
        });
        Ok((payload, recorded_at_ms))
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
    let updated_at_ms: Option<i64> = conn
        .query_row(
            "SELECT updated_at_ms FROM fork_base_snapshots \
             WHERE workspace_id=?1 AND version_id=?2 AND object_id=?3",
            params![file.workspace_id, file.version_id, file.object_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(corrupt)?;
    Ok(json!({
        "momentId": change.moment_id,
        "versionId": file.version_id,
        "objectId": file.object_id,
        "operation": "write",
        "recordedAtMs": updated_at_ms,
        "payloadAfterPath": path,
        "payloadAfterContentKind": "binary",
        "payloadAfterBlobSha256": sha256,
        "payloadAfterByteLength": stored_length(conn, sha256)?,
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

/// Every large file of `workspace_id` in every version that can hold it.
pub(crate) fn large_files(
    conn: &Connection,
    workspace_id: &str,
) -> Result<Vec<LargeFile>, SyncError> {
    if !dohc_engine_storage::has_large_file_tables(conn)? {
        return Ok(Vec::new());
    }
    conn.prepare_cached(
        "SELECT v.version_id,l.object_id FROM large_files l \
         JOIN versions v ON v.workspace_id=l.workspace_id \
         JOIN versioned_workspaces w ON w.workspace_id=l.workspace_id \
         WHERE l.workspace_id=?1 \
         ORDER BY v.version_id<>w.main_version_id,v.created_at_ms,v.version_id,l.object_id",
    )
    .and_then(|mut select| {
        select
            .query_map([workspace_id], |row| {
                Ok(LargeFile {
                    workspace_id: workspace_id.to_owned(),
                    version_id: row.get(0)?,
                    object_id: row.get(1)?,
                })
            })?
            .collect()
    })
    .map_err(corrupt)
}
