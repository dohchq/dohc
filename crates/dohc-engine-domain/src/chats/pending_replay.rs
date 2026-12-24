use super::late::read_named_messages;
use super::{
    AccountThreadReadCell, ArrivedMessage, DeletedMessageLine, FeedCoordinateResolution,
    FollowTargetKind, FollowTargetResolution, LateMessageIds, PENDING_CHAT_WORKSPACE_EXISTS_SQL,
    PageReads, PendingChatRefusal, PendingChatReplay, ReplicatedMessageAuthor,
    ThreadMessageResolution, ThreadReadResolution, apply_account_thread_read,
    bump_chat_conversation_revision, deleted_message, erase_deleted_message,
    index_replicated_chat_message_search_rows, insert_deleted_message, is_agent_id,
    mark_live_bookmarks_pending, normalize_agent_owner_name, normalize_author_user_id,
    normalize_body, normalize_display_name, normalize_reported_agent, normalize_work_report,
    parse_mention_handles, personal_agent_may_post_in, record_late_message, record_message_delete,
    reported_agent_json, resolve_feed_coordinate, resolve_follow_target, resolve_thread_message,
    resolve_thread_read_coordinate, validate_replicated_link_author, work_report_json,
};
use crate::AutomationClaim;
use crate::automations::{AutomationGroupMessage, claim_group_message_in_tx};
use crate::error::DomainError;
use rusqlite::{OptionalExtension, Transaction, params};

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingFollowSet {
    owner_user_id: String,
    target_kind: String,
    target_id: String,
    state: String,
    at_ms: i64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingFeedReadSet {
    owner_user_id: String,
    last_seen_created_at_ms: i64,
    last_seen_message_id: String,
    at_ms: i64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingThreadReadSet {
    account_user_id: String,
    thread_id: String,
    last_read_created_at_ms: i64,
    last_read_message_id: String,
    at_ms: i64,
    #[serde(default, deserialize_with = "LateMessageIds::deserialize_present")]
    late_message_ids: Option<LateMessageIds>,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingAttachmentAdd {
    attachment_id: String,
    thread_id: String,
    message_id: String,
    object_id: Option<String>,
    path_hint: Option<String>,
    heading_text: Option<String>,
    heading_anchor: Option<String>,
    heading_occurrence: Option<i64>,
    created_at_ms: i64,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingMessageAppend {
    message_id: String,
    thread_id: String,
    author_kind: String,
    author_display_name: String,
    author_owner_display_name: Option<String>,
    author_user_id: Option<String>,
    parent_message_id: Option<String>,
    origin: Option<String>,
    body: String,
    created_at_ms: i64,
    /// Another computer's automation or agent message sends its chain depth;
    /// sync apply checked it before parking the message.
    chain_depth: Option<u32>,
    /// A link message's link, which sync apply also checked.
    link_grant_id: Option<String>,
    link_principal_id: Option<String>,
    /// The agent connection of an agent's link message. A build that did not
    /// know the field parked it unchecked, so replay checks it.
    agent_connection_id: Option<String>,
    /// The agent that wrote an agent message, which sync apply also checked.
    author_agent_id: Option<String>,
    /// What an agent reported about itself. A build that did not know the
    /// field parked it unchecked, so replay checks it.
    #[serde(default)]
    author_reported: Option<serde_json::Value>,
    #[serde(default)]
    work: Option<serde_json::Value>,
}

/// A parked tombstone: the line the relay keeps at a deleted message's
/// coordinate. Sync apply checked it before parking it.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct PendingMessageTombstone {
    message_id: String,
    thread_id: String,
    author_kind: String,
    author_display_name: String,
    author_owner_display_name: Option<String>,
    author_user_id: Option<String>,
    parent_message_id: Option<String>,
    created_at_ms: i64,
    deleted_at_ms: i64,
}

#[derive(Debug)]
struct PendingChatOperation {
    origin_id: String,
    origin_seq: i64,
    op_kind: String,
    payload: serde_json::Value,
    /// What it waits for, and where the relay took it.
    dependency_id: String,
    relay_seq: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct PendingChatDependency {
    kind: &'static str,
    id: String,
}

enum PendingReplayOutcome {
    Applied,
    Deferred,
    Refused(&'static str),
}

/// Replay only parked chat coordinates whose dependency was changed by one
/// authoritative local or imported mutation.
pub fn replay_pending_chat_coordinates_for_change(
    tx: &Transaction<'_>,
    workspace_id: &str,
    op_kind: &str,
    payload: &serde_json::Value,
) -> Result<PendingChatReplay, DomainError> {
    let mut refusals = Vec::new();
    let mut automation_claims = Vec::new();
    let mut dependencies = changed_chat_dependencies(tx, workspace_id, op_kind, payload)?;
    while let Some(dependency) = dependencies.pop() {
        let pending = pending_chat_operations(tx, workspace_id, &dependency)?;
        for operation in pending {
            tx.execute(
                "DELETE FROM chat_pending_replication \
                 WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
                params![workspace_id, operation.origin_id, operation.origin_seq],
            )
            .map_err(DomainError::sql_persist)?;
            match replay_pending_chat_operation(
                tx,
                workspace_id,
                &operation,
                &PageReads::default(),
                &mut automation_claims,
            )? {
                PendingReplayOutcome::Applied => {
                    dependencies.extend(changed_chat_dependencies(
                        tx,
                        workspace_id,
                        &operation.op_kind,
                        &operation.payload,
                    )?);
                }
                PendingReplayOutcome::Deferred => {}
                PendingReplayOutcome::Refused(reason) => {
                    persist_pending_chat_refusal(tx, workspace_id, &operation, reason)?;
                    refusals.push(pending_chat_refusal(&operation, reason));
                }
            }
        }
    }
    Ok(PendingChatReplay {
        refusals,
        automation_claims,
    })
}

/// Re-evaluate every parked coordinate in one workspace against the committed
/// row state visible in the caller's transaction. Domain write boundaries use
/// this after their mutation, so non-journal writers cannot omit a wake-up.
/// `page` is the pulled page the caller applies, whose records may be parked.
pub fn replay_ready_pending_chat_coordinates(
    tx: &Transaction<'_>,
    workspace_id: &str,
    page: &PageReads,
) -> Result<PendingChatReplay, DomainError> {
    let has_pending: bool = tx
        .query_row(PENDING_CHAT_WORKSPACE_EXISTS_SQL, [workspace_id], |row| {
            row.get(0)
        })
        .map_err(DomainError::sql_corrupt)?;
    if !has_pending {
        return Ok(PendingChatReplay::default());
    }

    let mut replay = PendingChatReplay::default();
    loop {
        let pending = pending_chat_operations_for_workspace(tx, workspace_id)?;
        let mut applied = false;
        for operation in pending {
            match replay_pending_chat_operation(
                tx,
                workspace_id,
                &operation,
                page,
                &mut replay.automation_claims,
            )? {
                PendingReplayOutcome::Deferred => {}
                PendingReplayOutcome::Applied => {
                    delete_pending_chat_operation(tx, workspace_id, &operation)?;
                    applied = true;
                }
                PendingReplayOutcome::Refused(reason) => {
                    persist_pending_chat_refusal(tx, workspace_id, &operation, reason)?;
                    delete_pending_chat_operation(tx, workspace_id, &operation)?;
                    replay
                        .refusals
                        .push(pending_chat_refusal(&operation, reason));
                }
            }
        }
        if !applied {
            return Ok(replay);
        }
    }
}

fn pending_chat_refusal(
    operation: &PendingChatOperation,
    reason: &'static str,
) -> PendingChatRefusal {
    PendingChatRefusal {
        origin_id: operation.origin_id.clone(),
        origin_seq: operation.origin_seq,
        op_kind: operation.op_kind.clone(),
        reason,
    }
}

fn persist_pending_chat_refusal(
    tx: &Transaction<'_>,
    workspace_id: &str,
    operation: &PendingChatOperation,
    reason: &'static str,
) -> Result<(), DomainError> {
    tx.execute(
        "INSERT OR IGNORE INTO replication_pending_refusals \
         (workspace_id,origin_id,origin_seq,op_kind,reason_code,reason_message) \
         VALUES (?1,?2,?3,?4,'invalid-input',?5)",
        params![
            workspace_id,
            operation.origin_id,
            operation.origin_seq,
            operation.op_kind,
            reason
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

/// A parked record, and its payload still to parse.
fn parked_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<(PendingChatOperation, String)> {
    Ok((
        PendingChatOperation {
            origin_id: row.get(0)?,
            origin_seq: row.get(1)?,
            op_kind: row.get(2)?,
            payload: serde_json::Value::Null,
            dependency_id: row.get(4)?,
            relay_seq: row.get(5)?,
        },
        row.get(3)?,
    ))
}

fn pending_chat_operations_for_workspace(
    tx: &Transaction<'_>,
    workspace_id: &str,
) -> Result<Vec<PendingChatOperation>, DomainError> {
    let mut stmt = tx
        .prepare(
            "SELECT log.origin_id,log.origin_seq,log.op_kind,log.payload_json, \
               pending.dependency_id,pending.relay_seq \
             FROM chat_pending_replication pending \
             JOIN replication_log log \
               ON log.workspace_id=pending.workspace_id \
              AND log.origin_id=pending.origin_id \
              AND log.origin_seq=pending.origin_seq \
             WHERE pending.workspace_id=?1 \
             ORDER BY log.recorded_at_ms,log.origin_id,log.origin_seq",
        )
        .map_err(DomainError::sql_corrupt)?;
    let rows = stmt
        .query_map([workspace_id], parked_row)
        .map_err(DomainError::sql_corrupt)?;
    let mut operations = Vec::new();
    for row in rows {
        let (mut operation, payload_json) = row.map_err(DomainError::sql_corrupt)?;
        operation.payload =
            serde_json::from_str(&payload_json).map_err(|_| DomainError::StateCorrupt {
                reason: "pending chat replication payload is corrupt",
            })?;
        operations.push(operation);
    }
    Ok(operations)
}

fn delete_pending_chat_operation(
    tx: &Transaction<'_>,
    workspace_id: &str,
    operation: &PendingChatOperation,
) -> Result<(), DomainError> {
    tx.execute(
        "DELETE FROM chat_pending_replication \
         WHERE workspace_id=?1 AND origin_id=?2 AND origin_seq=?3",
        params![workspace_id, operation.origin_id, operation.origin_seq],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

fn pending_chat_operations(
    tx: &Transaction<'_>,
    workspace_id: &str,
    dependency: &PendingChatDependency,
) -> Result<Vec<PendingChatOperation>, DomainError> {
    let mut stmt = tx
        .prepare(
            "SELECT log.origin_id,log.origin_seq,log.op_kind,log.payload_json, \
               pending.dependency_id,pending.relay_seq \
             FROM chat_pending_replication pending \
             JOIN replication_log log \
               ON log.workspace_id=pending.workspace_id \
              AND log.origin_id=pending.origin_id \
              AND log.origin_seq=pending.origin_seq \
             WHERE pending.workspace_id=?1 \
               AND pending.dependency_kind=?2 AND pending.dependency_id=?3 \
             ORDER BY log.recorded_at_ms,log.origin_id,log.origin_seq",
        )
        .map_err(DomainError::sql_corrupt)?;
    let rows = stmt
        .query_map(
            params![workspace_id, dependency.kind, dependency.id],
            parked_row,
        )
        .map_err(DomainError::sql_corrupt)?;
    let mut operations = Vec::new();
    for row in rows {
        let (mut operation, payload_json) = row.map_err(DomainError::sql_corrupt)?;
        operation.payload =
            serde_json::from_str(&payload_json).map_err(|_| DomainError::StateCorrupt {
                reason: "pending chat replication payload is corrupt",
            })?;
        operations.push(operation);
    }
    Ok(operations)
}

/// Replay one parked coordinate. A stored message adds its Group automation
/// claims to `automation_claims`.
fn replay_pending_chat_operation(
    tx: &Transaction<'_>,
    workspace_id: &str,
    operation: &PendingChatOperation,
    page: &PageReads,
    automation_claims: &mut Vec<AutomationClaim>,
) -> Result<PendingReplayOutcome, DomainError> {
    match operation.op_kind.as_str() {
        "chat.follow.set" => {
            let payload: PendingFollowSet = serde_json::from_value(operation.payload.clone())
                .map_err(|_| DomainError::StateCorrupt {
                    reason: "pending chat follow payload is corrupt",
                })?;
            let target_kind = match payload.target_kind.as_str() {
                "person" => FollowTargetKind::Person,
                "agent" => FollowTargetKind::Agent,
                "channel" => FollowTargetKind::Channel,
                "thread" => FollowTargetKind::Thread,
                _ => {
                    return Ok(PendingReplayOutcome::Refused(
                        "chat follow payload is invalid",
                    ));
                }
            };
            match resolve_follow_target(tx, workspace_id, target_kind, &payload.target_id)? {
                FollowTargetResolution::Missing => {
                    park_pending_chat_operation(
                        tx,
                        workspace_id,
                        operation,
                        "follow-target",
                        &payload.target_id,
                    )?;
                    Ok(PendingReplayOutcome::Deferred)
                }
                FollowTargetResolution::Disallowed => Ok(PendingReplayOutcome::Refused(
                    "chat follow target is not followable",
                )),
                FollowTargetResolution::Followable => {
                    tx.execute(
                        "INSERT INTO chat_follows \
                         (workspace_id,owner_user_id,target_kind,target_id,state,updated_at_ms,origin_id,origin_seq) \
                         VALUES (?1,?2,?3,?4,?5,?6,?7,?8) \
                         ON CONFLICT(workspace_id,owner_user_id,target_kind,target_id) DO UPDATE SET \
                           state=excluded.state,updated_at_ms=excluded.updated_at_ms, \
                           origin_id=excluded.origin_id,origin_seq=excluded.origin_seq \
                         WHERE (excluded.updated_at_ms, excluded.state, excluded.origin_id, excluded.origin_seq) > \
                               (updated_at_ms, state, origin_id, origin_seq)",
                        params![
                            workspace_id,
                            payload.owner_user_id,
                            payload.target_kind,
                            payload.target_id,
                            payload.state,
                            payload.at_ms,
                            operation.origin_id,
                            operation.origin_seq
                        ],
                    )
                    .map_err(DomainError::sql_persist)?;
                    Ok(PendingReplayOutcome::Applied)
                }
            }
        }
        "chat.feed.read.set" => {
            let payload: PendingFeedReadSet = serde_json::from_value(operation.payload.clone())
                .map_err(|_| DomainError::StateCorrupt {
                    reason: "pending chat feed-read payload is corrupt",
                })?;
            match resolve_feed_coordinate(
                tx,
                workspace_id,
                &payload.owner_user_id,
                payload.last_seen_created_at_ms,
                &payload.last_seen_message_id,
            )? {
                FeedCoordinateResolution::Missing => {
                    park_pending_chat_operation(
                        tx,
                        workspace_id,
                        operation,
                        "feed-message",
                        &payload.last_seen_message_id,
                    )?;
                    Ok(PendingReplayOutcome::Deferred)
                }
                FeedCoordinateResolution::Disallowed => Ok(PendingReplayOutcome::Refused(
                    "chat feed read coordinate is not visible",
                )),
                FeedCoordinateResolution::Visible => {
                    tx.execute(
                        "INSERT INTO chat_feed_read_state \
                         (workspace_id,owner_user_id,last_seen_created_at_ms,last_seen_message_id,updated_at_ms,origin_id,origin_seq) \
                         VALUES (?1,?2,?3,?4,?5,?6,?7) \
                         ON CONFLICT(workspace_id,owner_user_id) DO UPDATE SET \
                           last_seen_created_at_ms=excluded.last_seen_created_at_ms, \
                           last_seen_message_id=excluded.last_seen_message_id, \
                           updated_at_ms=excluded.updated_at_ms,origin_id=excluded.origin_id, \
                           origin_seq=excluded.origin_seq \
                         WHERE (excluded.last_seen_created_at_ms, excluded.last_seen_message_id, \
                                excluded.updated_at_ms, excluded.origin_id, excluded.origin_seq) > \
                               (last_seen_created_at_ms, last_seen_message_id, updated_at_ms, \
                                origin_id, origin_seq)",
                        params![
                            workspace_id,
                            payload.owner_user_id,
                            payload.last_seen_created_at_ms,
                            payload.last_seen_message_id,
                            payload.at_ms,
                            operation.origin_id,
                            operation.origin_seq
                        ],
                    )
                    .map_err(DomainError::sql_persist)?;
                    Ok(PendingReplayOutcome::Applied)
                }
            }
        }
        "chat.thread.read.set" => {
            // An older dohc parked a record whatever its late messages were.
            let Ok(payload) =
                serde_json::from_value::<PendingThreadReadSet>(operation.payload.clone())
            else {
                return Ok(PendingReplayOutcome::Refused(
                    "chat thread read payload is invalid",
                ));
            };
            match resolve_thread_read_coordinate(
                tx,
                workspace_id,
                &payload.thread_id,
                payload.last_read_created_at_ms,
                &payload.last_read_message_id,
            )? {
                ThreadReadResolution::Missing => {
                    park_pending_chat_operation(
                        tx,
                        workspace_id,
                        operation,
                        "thread-read-message",
                        &payload.last_read_message_id,
                    )?;
                    Ok(PendingReplayOutcome::Deferred)
                }
                ThreadReadResolution::Disallowed => Ok(PendingReplayOutcome::Refused(
                    "chat thread read coordinate is not in its thread",
                )),
                ThreadReadResolution::Visible => {
                    let cell = AccountThreadReadCell {
                        workspace_id,
                        account_user_id: &payload.account_user_id,
                        thread_id: &payload.thread_id,
                        created_at_ms: payload.last_read_created_at_ms,
                        message_id: &payload.last_read_message_id,
                        updated_at_ms: payload.at_ms,
                        origin_id: &operation.origin_id,
                        origin_seq: operation.origin_seq,
                    };
                    let late = payload.late_message_ids.as_deref();
                    // Every chat change tries it again. Once it waits only for
                    // a late message it names, its mark is set.
                    let missing = if operation.dependency_id == payload.last_read_message_id {
                        apply_account_thread_read(tx, &cell, late, page, operation.relay_seq)?
                    } else {
                        read_named_messages(tx, &cell, late.unwrap_or_default())?
                    };
                    let Some(missing) = missing else {
                        return Ok(PendingReplayOutcome::Applied);
                    };
                    park_pending_chat_operation(
                        tx,
                        workspace_id,
                        operation,
                        "thread-read-message",
                        &missing,
                    )?;
                    Ok(PendingReplayOutcome::Deferred)
                }
            }
        }
        "chat.attachment.add" => {
            let payload: PendingAttachmentAdd = serde_json::from_value(operation.payload.clone())
                .map_err(|_| DomainError::StateCorrupt {
                reason: "pending chat attachment payload is corrupt",
            })?;
            match resolve_thread_message(tx, workspace_id, &payload.thread_id, &payload.message_id)?
            {
                ThreadMessageResolution::Missing => {
                    park_pending_chat_operation(
                        tx,
                        workspace_id,
                        operation,
                        "attachment-message",
                        &payload.message_id,
                    )?;
                    Ok(PendingReplayOutcome::Deferred)
                }
                ThreadMessageResolution::DifferentThread => Ok(PendingReplayOutcome::Refused(
                    "chat attachment target message belongs to another thread",
                )),
                // A deleted message keeps no attachment.
                ThreadMessageResolution::Present
                    if deleted_message(tx, workspace_id, &payload.message_id)?.is_some() =>
                {
                    Ok(PendingReplayOutcome::Applied)
                }
                ThreadMessageResolution::Present => {
                    let inserted = tx
                        .execute(
                            "INSERT OR IGNORE INTO chat_attachments \
                         (workspace_id,attachment_id,thread_id,message_id,target_kind,object_id, \
                          path_hint,heading_text,heading_anchor,heading_occurrence,created_at_ms) \
                         VALUES (?1,?2,?3,?4,'file',?5,?6,?7,?8,?9,?10)",
                            params![
                                workspace_id,
                                payload.attachment_id,
                                payload.thread_id,
                                payload.message_id,
                                payload.object_id,
                                payload.path_hint,
                                payload.heading_text,
                                payload.heading_anchor,
                                payload.heading_occurrence,
                                payload.created_at_ms
                            ],
                        )
                        .map_err(DomainError::sql_persist)?;
                    if inserted > 0 {
                        bump_chat_conversation_revision(tx, workspace_id, &payload.thread_id)?;
                    }
                    mark_live_bookmarks_pending(
                        tx,
                        workspace_id,
                        &payload.thread_id,
                        payload.created_at_ms,
                    )?;
                    Ok(PendingReplayOutcome::Applied)
                }
            }
        }
        "chat.message.append" => {
            let payload: PendingMessageAppend = serde_json::from_value(operation.payload.clone())
                .map_err(|_| DomainError::StateCorrupt {
                reason: "pending chat message payload is corrupt",
            })?;
            let Some(author_reported) = pending_reported_agent(&payload) else {
                return Ok(PendingReplayOutcome::Refused(
                    "pending chat message reported agent is invalid",
                ));
            };
            let Some(work) = pending_work_report(&payload) else {
                return Ok(PendingReplayOutcome::Refused(
                    "pending chat message work report is invalid",
                ));
            };
            let thread_exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM chat_threads \
                     WHERE workspace_id=?1 AND thread_id=?2)",
                    params![workspace_id, payload.thread_id],
                    |row| row.get(0),
                )
                .map_err(DomainError::sql_corrupt)?;
            if !thread_exists {
                park_pending_chat_operation(
                    tx,
                    workspace_id,
                    operation,
                    "message-thread",
                    &payload.thread_id,
                )?;
                return Ok(PendingReplayOutcome::Deferred);
            }
            if let Some((thread_id, deleted_at_ms)) =
                deleted_message(tx, workspace_id, &payload.message_id)?
            {
                return replay_deleted_message(
                    tx,
                    workspace_id,
                    PendingMessageTombstone {
                        message_id: payload.message_id,
                        thread_id: payload.thread_id,
                        author_kind: payload.author_kind,
                        author_display_name: payload.author_display_name,
                        author_owner_display_name: payload.author_owner_display_name,
                        author_user_id: payload.author_user_id,
                        parent_message_id: payload.parent_message_id,
                        created_at_ms: payload.created_at_ms,
                        deleted_at_ms,
                    },
                    Some(thread_id),
                    payload.author_agent_id.as_deref(),
                );
            }
            apply_pending_message(
                tx,
                workspace_id,
                operation,
                payload,
                author_reported,
                work,
                page,
                automation_claims,
            )
        }
        "chat.message.tombstone" => {
            let payload: PendingMessageTombstone =
                serde_json::from_value(operation.payload.clone()).map_err(|_| {
                    DomainError::StateCorrupt {
                        reason: "pending chat message tombstone is corrupt",
                    }
                })?;
            let thread_exists: bool = tx
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM chat_threads \
                     WHERE workspace_id=?1 AND thread_id=?2)",
                    params![workspace_id, payload.thread_id],
                    |row| row.get(0),
                )
                .map_err(DomainError::sql_corrupt)?;
            if !thread_exists {
                park_pending_chat_operation(
                    tx,
                    workspace_id,
                    operation,
                    "message-thread",
                    &payload.thread_id,
                )?;
                return Ok(PendingReplayOutcome::Deferred);
            }
            replay_deleted_message(tx, workspace_id, payload, None, None)
        }
        _ => Ok(PendingReplayOutcome::Refused(
            "pending chat operation kind is invalid",
        )),
    }
}

/// Stores a parked message the relay deleted, in a thread that exists, as its
/// line. `held_thread` is the thread a recorded delete named, for an append;
/// a tombstone records its own.
fn replay_deleted_message(
    tx: &Transaction<'_>,
    workspace_id: &str,
    payload: PendingMessageTombstone,
    held_thread: Option<String>,
    author_agent_id: Option<&str>,
) -> Result<PendingReplayOutcome, DomainError> {
    const OTHER_THREAD: PendingReplayOutcome =
        PendingReplayOutcome::Refused("a message delete names another thread");
    let (Ok(owner_name), Ok(author_display_name), Ok(author_user_id)) = (
        normalize_agent_owner_name(
            payload.author_kind != "human",
            payload.author_owner_display_name.as_deref(),
        ),
        normalize_display_name(&payload.author_display_name),
        normalize_author_user_id(payload.author_user_id.as_deref()),
    ) else {
        return Ok(PendingReplayOutcome::Refused(
            "pending deleted chat message is invalid",
        ));
    };
    match held_thread {
        Some(thread_id) if thread_id != payload.thread_id => return Ok(OTHER_THREAD),
        Some(_) => {}
        None => {
            if !record_message_delete(
                tx,
                workspace_id,
                &payload.thread_id,
                &payload.message_id,
                payload.deleted_at_ms,
            )? {
                return Ok(OTHER_THREAD);
            }
        }
    }
    insert_deleted_message(
        tx,
        workspace_id,
        &DeletedMessageLine {
            thread_id: &payload.thread_id,
            message_id: &payload.message_id,
            author_kind: &payload.author_kind,
            author_display_name: &author_display_name,
            author_user_id: author_user_id.as_deref(),
            author_owner_display_name: owner_name.as_deref(),
            author_agent_id,
            parent_message_id: payload.parent_message_id.as_deref(),
            created_at_ms: payload.created_at_ms,
            deleted_at_ms: payload.deleted_at_ms,
        },
    )?;
    if !erase_deleted_message(
        tx,
        workspace_id,
        &payload.thread_id,
        &payload.message_id,
        payload.deleted_at_ms,
    )? {
        return Ok(OTHER_THREAD);
    }
    Ok(PendingReplayOutcome::Applied)
}

/// The parked message's report, checked as sync apply checks it. `None` means
/// it is invalid; `Some(None)` means the message reported nothing.
fn pending_reported_agent(
    payload: &PendingMessageAppend,
) -> Option<Option<super::ChatReportedAgent>> {
    let reported = match &payload.author_reported {
        None | Some(serde_json::Value::Null) => None,
        Some(value) => Some(serde_json::from_value(value.clone()).ok()?),
    };
    normalize_reported_agent(payload.author_kind == "agent", reported.as_ref()).ok()
}

/// The parked message's work report, checked as sync apply checks it. `None`
/// means it is invalid; `Some(None)` means the message reported no work.
fn pending_work_report(payload: &PendingMessageAppend) -> Option<Option<super::ChatWorkReport>> {
    let work = match &payload.work {
        None | Some(serde_json::Value::Null) => None,
        Some(value) => Some(serde_json::from_value(value.clone()).ok()?),
    };
    normalize_work_report(payload.author_kind == "agent", work.as_ref()).ok()
}

/// Stores a parked message whose thread exists. A stored message adds its
/// Group automation claims to `automation_claims`.
#[allow(clippy::too_many_arguments)]
fn apply_pending_message(
    tx: &Transaction<'_>,
    workspace_id: &str,
    operation: &PendingChatOperation,
    payload: PendingMessageAppend,
    author_reported: Option<super::ChatReportedAgent>,
    work: Option<super::ChatWorkReport>,
    page: &PageReads,
    automation_claims: &mut Vec<AutomationClaim>,
) -> Result<PendingReplayOutcome, DomainError> {
    // An older build parked names that this build refuses.
    let Ok(owner_name) = normalize_agent_owner_name(
        payload.author_kind != "human",
        payload.author_owner_display_name.as_deref(),
    ) else {
        return Ok(PendingReplayOutcome::Refused(
            "pending chat message owner display name is invalid",
        ));
    };
    let Ok(author_display_name) = normalize_display_name(&payload.author_display_name) else {
        return Ok(PendingReplayOutcome::Refused(
            "pending chat message display name is invalid",
        ));
    };
    let author_user_id =
        normalize_author_user_id(payload.author_user_id.as_deref()).map_err(|_| {
            DomainError::StateCorrupt {
                reason: "pending chat message author id is invalid",
            }
        })?;
    if author_user_id != payload.author_user_id {
        return Err(DomainError::StateCorrupt {
            reason: "pending chat message author id changed during replay",
        });
    }
    let body = normalize_body(&payload.body).map_err(|_| DomainError::StateCorrupt {
        reason: "pending chat message body is invalid",
    })?;
    if payload
        .author_agent_id
        .as_deref()
        .is_some_and(|agent_id| !is_agent_id(agent_id) || payload.author_kind != "agent")
    {
        return Err(DomainError::StateCorrupt {
            reason: "pending chat message agent id is invalid",
        });
    }
    // Checked from the same values as sync apply, so replay refuses only a
    // link author that sync apply would have refused.
    let relay_author = validate_replicated_link_author(
        &operation.origin_id,
        &payload.message_id,
        &payload.author_kind,
        payload.link_grant_id.as_deref(),
        payload.link_principal_id.as_deref(),
        payload.agent_connection_id.as_deref(),
        author_user_id.as_deref(),
        payload.author_agent_id.as_deref(),
        owner_name.is_some(),
        payload.origin.is_some()
            || payload.chain_depth.is_some()
            || author_reported.is_some()
            || work.is_some(),
        &body,
    );
    let (link_connection, personal_connection) = match relay_author {
        Ok(ReplicatedMessageAuthor::Device) => (None, None),
        Ok(ReplicatedMessageAuthor::Link(link)) => (link.agent_connection_id, None),
        // Checked where sync apply checks it, now that the thread is here.
        Ok(ReplicatedMessageAuthor::PersonalAgent {
            agent_id,
            connection_id,
        }) => {
            match personal_agent_may_post_in(tx, workspace_id, &payload.thread_id, &agent_id)
                .map_err(DomainError::sql_corrupt)?
            {
                Some(true) => {}
                Some(false) => {
                    return Ok(PendingReplayOutcome::Refused(
                        "pending personal agent post is in a chat it can't post in",
                    ));
                }
                None => {
                    park_pending_chat_operation(
                        tx,
                        workspace_id,
                        operation,
                        "message-thread",
                        &payload.thread_id,
                    )?;
                    return Ok(PendingReplayOutcome::Deferred);
                }
            }
            (None, Some(connection_id))
        }
        Err(_) => {
            return Ok(PendingReplayOutcome::Refused(
                "pending chat message link author is invalid",
            ));
        }
    };
    let previous: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(message_order), -1) FROM chat_messages \
             WHERE workspace_id=?1 AND thread_id=?2",
            params![workspace_id, payload.thread_id],
            |row| row.get(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    let order = previous.checked_add(1).ok_or(DomainError::StateCorrupt {
        reason: "pending chat message order overflowed",
    })?;
    let parent_exists = if let Some(parent) = &payload.parent_message_id {
        tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM chat_messages \
             WHERE workspace_id=?1 AND thread_id=?2 AND message_id=?3)",
            params![workspace_id, payload.thread_id, parent],
            |row| row.get::<_, bool>(0),
        )
        .map_err(DomainError::sql_corrupt)?
    } else {
        false
    };
    let stored_parent = if parent_exists {
        payload.parent_message_id.as_deref()
    } else {
        None
    };
    let inserted = tx
        .execute(
            "INSERT OR IGNORE INTO chat_messages \
             (workspace_id,thread_id,message_order,message_id,author_kind,author_display_name, \
              author_user_id,parent_message_id,origin,body,created_at_ms,author_owner_display_name, \
              link_grant_id,link_principal_id,author_agent_id,author_reported,agent_connection_id, \
              personal_agent_connection_id,work,relay_seq) \
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)",
            params![
                workspace_id,
                payload.thread_id,
                order,
                payload.message_id,
                payload.author_kind,
                author_display_name,
                author_user_id,
                stored_parent,
                payload.origin,
                body,
                payload.created_at_ms,
                owner_name,
                payload.link_grant_id,
                payload.link_principal_id,
                payload.author_agent_id,
                reported_agent_json(author_reported.as_ref()),
                link_connection,
                personal_connection,
                work_report_json(work.as_ref()),
                operation.relay_seq,
            ],
        )
        .map_err(DomainError::sql_persist)?;
    if inserted == 0 {
        return Ok(PendingReplayOutcome::Applied);
    }
    for handle in parse_mention_handles(&body) {
        tx.execute(
            "INSERT OR IGNORE INTO chat_mentions \
             (workspace_id,thread_id,message_id,handle,author_kind,created_at_ms) \
             VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                workspace_id,
                payload.thread_id,
                payload.message_id,
                handle,
                payload.author_kind,
                payload.created_at_ms
            ],
        )
        .map_err(DomainError::sql_persist)?;
    }
    if let Some(parent) = payload
        .parent_message_id
        .as_deref()
        .filter(|_| !parent_exists)
        && parent != payload.message_id
    {
        tx.execute(
            "INSERT OR IGNORE INTO chat_pending_message_parents \
             (workspace_id,child_message_id,thread_id,parent_message_id) \
             VALUES (?1,?2,?3,?4)",
            params![workspace_id, payload.message_id, payload.thread_id, parent],
        )
        .map_err(DomainError::sql_persist)?;
    }
    tx.execute(
        "UPDATE chat_messages SET parent_message_id=?3 \
         WHERE workspace_id=?1 AND thread_id=?2 AND message_id IN (\
           SELECT child_message_id FROM chat_pending_message_parents \
           WHERE workspace_id=?1 AND thread_id=?2 AND parent_message_id=?3)",
        params![workspace_id, payload.thread_id, payload.message_id],
    )
    .map_err(DomainError::sql_persist)?;
    tx.execute(
        "DELETE FROM chat_pending_message_parents \
         WHERE workspace_id=?1 AND thread_id=?2 AND parent_message_id=?3",
        params![workspace_id, payload.thread_id, payload.message_id],
    )
    .map_err(DomainError::sql_persist)?;
    tx.execute(
        "UPDATE chat_threads SET updated_at_ms=MAX(updated_at_ms,?3) \
         WHERE workspace_id=?1 AND thread_id=?2",
        params![workspace_id, payload.thread_id, payload.created_at_ms],
    )
    .map_err(DomainError::sql_persist)?;
    mark_live_bookmarks_pending(tx, workspace_id, &payload.thread_id, payload.created_at_ms)?;
    index_replicated_chat_message_search_rows(
        tx,
        workspace_id,
        &payload.thread_id,
        &payload.message_id,
        &author_display_name,
        &payload.author_kind,
        &body,
    )?;
    bump_chat_conversation_revision(tx, workspace_id, &payload.thread_id)?;
    record_late_message(
        tx,
        &ArrivedMessage {
            workspace_id,
            thread_id: &payload.thread_id,
            message_id: &payload.message_id,
            created_at_ms: payload.created_at_ms,
            author_kind: &payload.author_kind,
            author_user_id: author_user_id.as_deref(),
            written_here: false,
        },
        page,
    )?;
    super::read_own_replicated_message(
        tx,
        workspace_id,
        &payload.thread_id,
        &payload.author_kind,
        author_user_id.as_deref(),
        order,
        payload.created_at_ms,
    )?;
    automation_claims.extend(claim_group_message_in_tx(
        tx,
        workspace_id,
        &AutomationGroupMessage {
            message_id: &payload.message_id,
            thread_id: &payload.thread_id,
            parent_message_id: payload.parent_message_id.as_deref(),
            author_kind: &payload.author_kind,
            author_display_name: &author_display_name,
            author_owner_display_name: owner_name.as_deref(),
            author_user_id: author_user_id.as_deref(),
            body: &body,
            created_at_ms: payload.created_at_ms,
            automation_id: None,
            chain_depth: payload.chain_depth,
        },
    )?);
    Ok(PendingReplayOutcome::Applied)
}

fn park_pending_chat_operation(
    tx: &Transaction<'_>,
    workspace_id: &str,
    operation: &PendingChatOperation,
    dependency_kind: &'static str,
    dependency_id: &str,
) -> Result<(), DomainError> {
    tx.execute(
        "INSERT INTO chat_pending_replication \
         (workspace_id,origin_id,origin_seq,dependency_kind,dependency_id,relay_seq) \
         VALUES (?1,?2,?3,?4,?5,?6) \
         ON CONFLICT(workspace_id,origin_id,origin_seq) DO UPDATE SET \
           dependency_kind=excluded.dependency_kind,dependency_id=excluded.dependency_id",
        params![
            workspace_id,
            operation.origin_id,
            operation.origin_seq,
            dependency_kind,
            dependency_id,
            operation.relay_seq
        ],
    )
    .map_err(DomainError::sql_persist)?;
    Ok(())
}

fn changed_chat_dependencies(
    tx: &Transaction<'_>,
    workspace_id: &str,
    op_kind: &str,
    payload: &serde_json::Value,
) -> Result<Vec<PendingChatDependency>, DomainError> {
    let mut dependencies = Vec::new();
    match op_kind {
        "chat.channel.create" => {
            let wire_id = payload
                .get("wireId")
                .and_then(serde_json::Value::as_str)
                .or_else(|| payload.get("channelId").and_then(serde_json::Value::as_str));
            let Some(wire_id) = wire_id else {
                return Ok(dependencies);
            };
            dependencies.push(PendingChatDependency {
                kind: "follow-target",
                id: wire_id.to_owned(),
            });
            let channel_id: Option<String> = tx
                .query_row(
                    "SELECT channel_id FROM chat_channel_wire_ids \
                     WHERE workspace_id=?1 AND wire_id=?2",
                    params![workspace_id, wire_id],
                    |row| row.get(0),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            if let Some(channel_id) = channel_id {
                // A follow of a thread, and a personal agent's post in one,
                // wait for the create of the thread's chat.
                for kind in ["follow-target", "message-thread"] {
                    collect_dependency_ids(
                        tx,
                        "SELECT thread_id FROM chat_threads \
                         WHERE workspace_id=?1 AND channel_id=?2",
                        workspace_id,
                        &channel_id,
                        kind,
                        &mut dependencies,
                    )?;
                }
                collect_dependency_ids(
                    tx,
                    "SELECT DISTINCT m.author_user_id FROM chat_messages m \
                     JOIN chat_threads t \
                       ON t.workspace_id=m.workspace_id AND t.thread_id=m.thread_id \
                     WHERE m.workspace_id=?1 AND t.channel_id=?2 \
                       AND m.author_user_id IS NOT NULL",
                    workspace_id,
                    &channel_id,
                    "follow-target",
                    &mut dependencies,
                )?;
                collect_dependency_ids(
                    tx,
                    "SELECT m.message_id FROM chat_messages m \
                     JOIN chat_threads t \
                       ON t.workspace_id=m.workspace_id AND t.thread_id=m.thread_id \
                     WHERE m.workspace_id=?1 AND t.channel_id=?2",
                    workspace_id,
                    &channel_id,
                    "feed-message",
                    &mut dependencies,
                )?;
            }
        }
        "chat.thread.create" => {
            if let Some(thread_id) = payload.get("threadId").and_then(serde_json::Value::as_str) {
                for kind in ["follow-target", "message-thread"] {
                    dependencies.push(PendingChatDependency {
                        kind,
                        id: thread_id.to_owned(),
                    });
                }
            }
        }
        // A tombstone stores the message's line, which a parked read waits for.
        "chat.message.append" | "chat.message.tombstone" => {
            if let Some(message_id) = payload.get("messageId").and_then(serde_json::Value::as_str) {
                for kind in ["feed-message", "attachment-message", "thread-read-message"] {
                    dependencies.push(PendingChatDependency {
                        kind,
                        id: message_id.to_owned(),
                    });
                }
            }
            if let Some(author_user_id) = payload
                .get("authorUserId")
                .and_then(serde_json::Value::as_str)
            {
                dependencies.push(PendingChatDependency {
                    kind: "follow-target",
                    id: author_user_id.to_owned(),
                });
            }
        }
        "chat.follow.set" => {
            let payload: PendingFollowSet = match serde_json::from_value(payload.clone()) {
                Ok(payload) => payload,
                Err(_) => return Ok(dependencies),
            };
            let state: Option<String> = tx
                .query_row(
                    "SELECT state FROM chat_follows \
                     WHERE workspace_id=?1 AND owner_user_id=?2 \
                       AND target_kind=?3 AND target_id=?4",
                    params![
                        workspace_id,
                        payload.owner_user_id,
                        payload.target_kind,
                        payload.target_id
                    ],
                    |row| row.get(0),
                )
                .optional()
                .map_err(DomainError::sql_corrupt)?;
            if state.as_deref() == Some("following") {
                collect_feed_dependencies_for_follow(
                    tx,
                    workspace_id,
                    &payload,
                    &mut dependencies,
                )?;
            }
        }
        _ => {}
    }
    Ok(dependencies)
}

fn collect_dependency_ids(
    tx: &Transaction<'_>,
    sql: &str,
    workspace_id: &str,
    changed_id: &str,
    dependency_kind: &'static str,
    dependencies: &mut Vec<PendingChatDependency>,
) -> Result<(), DomainError> {
    let mut stmt = tx.prepare(sql).map_err(DomainError::sql_corrupt)?;
    let rows = stmt
        .query_map(params![workspace_id, changed_id], |row| {
            row.get::<_, String>(0)
        })
        .map_err(DomainError::sql_corrupt)?;
    for row in rows {
        dependencies.push(PendingChatDependency {
            kind: dependency_kind,
            id: row.map_err(DomainError::sql_corrupt)?,
        });
    }
    Ok(())
}

fn collect_feed_dependencies_for_follow(
    tx: &Transaction<'_>,
    workspace_id: &str,
    follow: &PendingFollowSet,
    dependencies: &mut Vec<PendingChatDependency>,
) -> Result<(), DomainError> {
    let target_clause = match follow.target_kind.as_str() {
        "person" => "m.author_kind='human' AND m.author_user_id=?3",
        "agent" => "m.author_kind='agent' AND m.author_user_id=?3",
        "thread" => "m.thread_id=?3",
        "channel" => {
            "EXISTS (SELECT 1 FROM chat_channel_wire_ids w \
               WHERE w.workspace_id=m.workspace_id AND w.channel_id=t.channel_id AND w.wire_id=?3) \
             AND m.message_id=(SELECT first.message_id FROM chat_messages first \
               WHERE first.workspace_id=m.workspace_id AND first.thread_id=m.thread_id \
               ORDER BY first.created_at_ms,first.message_id LIMIT 1)"
        }
        _ => return Ok(()),
    };
    let sql = format!(
        "SELECT pending.dependency_id \
         FROM chat_pending_replication pending \
         JOIN replication_log log \
           ON log.workspace_id=pending.workspace_id \
          AND log.origin_id=pending.origin_id AND log.origin_seq=pending.origin_seq \
         JOIN chat_messages m \
           ON m.workspace_id=pending.workspace_id AND m.message_id=pending.dependency_id \
         JOIN chat_threads t \
           ON t.workspace_id=m.workspace_id AND t.thread_id=m.thread_id \
         WHERE pending.workspace_id=?1 AND pending.dependency_kind='feed-message' \
           AND json_extract(log.payload_json,'$.ownerUserId')=?2 AND {target_clause}"
    );
    let mut stmt = tx.prepare(&sql).map_err(DomainError::sql_corrupt)?;
    let rows = stmt
        .query_map(
            params![workspace_id, follow.owner_user_id, follow.target_id],
            |row| row.get::<_, String>(0),
        )
        .map_err(DomainError::sql_corrupt)?;
    for row in rows {
        dependencies.push(PendingChatDependency {
            kind: "feed-message",
            id: row.map_err(DomainError::sql_corrupt)?,
        });
    }
    Ok(())
}
