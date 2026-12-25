use dohc_engine_runtime::{ActorHandle, WorkspaceSupervisor};
use dohc_engine_storage::{EngineStore, NoFaults, StorageError};
use dohc_engine_testkit::{ScratchDir, engine_db_path};
use rusqlite::params;
use serde_json::{Value, json};

fn journal(
    rows: &[(String, Value, bool)],
    deleted: &[(&str, &str)],
) -> (ScratchDir, WorkspaceSupervisor, ActorHandle) {
    let scratch = ScratchDir::new().unwrap();
    let db = engine_db_path(&scratch).unwrap();
    let mut store = EngineStore::open(&db, 0).unwrap();
    store
        .write_with(&NoFaults, |tx| {
            for (seq, (kind, payload, imported)) in rows.iter().enumerate() {
                tx.execute(
                    "INSERT INTO replication_log \
                     (workspace_id, origin_id, origin_seq, op_kind, payload_json, recorded_at_ms, imported) \
                     VALUES ('ws', 'origin', ?1, ?2, ?3, 1, ?4)",
                    params![seq as i64, kind, payload.to_string(), imported],
                )
                .map_err(StorageError::persist_public)?;
            }
            for (workspace, message) in deleted {
                tx.execute(
                    "INSERT INTO chat_deleted_messages \
                     (workspace_id, message_id, thread_id, deleted_at_ms) \
                     VALUES (?1, ?2, 'thread', 2)",
                    params![workspace, message],
                )
                .map_err(StorageError::persist_public)?;
            }
            Ok::<_, StorageError>(())
        })
        .unwrap();
    drop(store);
    let supervisor = WorkspaceSupervisor::new();
    let actor = supervisor.open(&db, 3).unwrap().actor;
    (scratch, supervisor, actor)
}

fn message(id: &str, body: &str, parent: Option<&str>) -> Value {
    json!({
        "workspaceId": "ws", "threadId": "thread", "messageId": id,
        "authorKind": "human", "authorDisplayName": "Ada", "authorUserId": "ada",
        "body": body, "parentMessageId": parent, "createdAtMs": 1,
    })
}

#[tokio::test]
async fn rebuild_unsent_omits_deleted_parent_text_from_message_context() {
    let rows = vec![
        (
            "chat.message.append".into(),
            message("deleted", "Deleted parent text", None),
            true,
        ),
        (
            "chat.message.append".into(),
            message("live", "Live parent text", None),
            true,
        ),
        (
            "chat.message.append".into(),
            message("reply-deleted", "Unsent reply", Some("deleted")),
            false,
        ),
        (
            "chat.message.append".into(),
            message("reply-live", "Another reply", Some("live")),
            false,
        ),
    ];
    let (_scratch, _supervisor, actor) = journal(&rows, &[("ws", "deleted"), ("other", "live")]);
    let unsent = actor
        .rebuild_unsent("ws".into(), "share".into())
        .await
        .unwrap();

    assert_eq!(unsent.chat.len(), 2);
    assert_eq!(
        unsent.messages.get("live"),
        Some(&("Ada".into(), "Live parent text".into()))
    );
    assert!(
        !unsent.messages.contains_key("deleted"),
        "recovery exposed a deleted parent's journal text: {:?}",
        unsent.messages
    );
}

/// An agent's place carries over with the late messages it has not seen, and
/// one the old store never held is late too. The person's come back from the
/// log, so theirs stay behind.
#[tokio::test]
async fn an_agents_late_messages_carry_over_with_its_place() {
    let seeded = |late: bool| {
        let scratch = ScratchDir::new().unwrap();
        let db = engine_db_path(&scratch).unwrap();
        let mut store = EngineStore::open(&db, 0).unwrap();
        store
            .write_with(&NoFaults, |tx| {
                tx.execute_batch(
                    "INSERT INTO chat_threads (workspace_id, thread_id, title, created_at_ms, updated_at_ms) \
                     VALUES ('ws', 'thread', 'Thread', 1, 1); \
                     INSERT INTO chat_messages (workspace_id, message_id, thread_id, message_order, \
                       author_kind, author_display_name, body, created_at_ms) \
                     VALUES ('ws', 'late', 'thread', 0, 'human', 'Ada', 'Late', 1), \
                       ('ws', 'read', 'thread', 1, 'human', 'Ada', 'Read', 2), \
                       ('ws', 'gone', 'thread', 2, 'human', 'Ada', '', 3);",
                )
                .map_err(StorageError::persist_public)?;
                if late {
                    tx.execute_batch(
                        "INSERT INTO chat_agent_read_state (workspace_id, agent_id, thread_id, \
                           last_read_created_at_ms, last_read_message_id, revision, updated_at_ms) \
                         VALUES ('ws', 'nova', 'thread', 5, 'newer', 1, 5); \
                         INSERT INTO chat_late_messages VALUES \
                           ('ws', 'agent', 'nova', 'thread', 'late', 1, 0), \
                           ('ws', 'agent', 'nova', 'thread', 'hidden', 2, 0), \
                           ('ws', 'agent', 'nova', 'thread', 'gone', 3, 0), \
                           ('ws', 'account', 'owner', 'thread', 'late', 1, 0);",
                    )
                    .map_err(StorageError::persist_public)?;
                } else {
                    tx.execute_batch(
                        "UPDATE chat_messages SET deleted_at_ms = 9 WHERE message_id = 'gone'; \
                         INSERT INTO chat_messages (workspace_id, message_id, thread_id, message_order, \
                           author_kind, author_display_name, body, created_at_ms) \
                         VALUES ('ws', 'never-held', 'thread', 3, 'human', 'Ada', 'New', 4), \
                           ('ws', 'after', 'thread', 4, 'human', 'Ada', 'After', 6);",
                    )
                    .map_err(StorageError::persist_public)?;
                }
                Ok::<_, StorageError>(())
            })
            .unwrap();
        drop(store);
        (scratch, db)
    };
    let (_old_scratch, old_db) = seeded(true);
    let (_new_scratch, new_db) = seeded(false);
    let supervisor = WorkspaceSupervisor::new();
    let old = supervisor.open(&old_db, 3).unwrap().actor;
    let new = supervisor.open(&new_db, 3).unwrap().actor;
    let carried = old.rebuild_carried("ws".into()).await.unwrap();
    new.rebuild_carry(carried).await.unwrap();
    supervisor.close_all().unwrap();

    let rows = EngineStore::open(&new_db, 0)
        .unwrap()
        .read_with(|conn| {
            conn.prepare(
                "SELECT reader_kind || ':' || message_id FROM chat_late_messages ORDER BY 1",
            )?
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, rusqlite::Error>>()
        })
        .unwrap();
    assert_eq!(rows, ["agent:late", "agent:never-held"]);
}
