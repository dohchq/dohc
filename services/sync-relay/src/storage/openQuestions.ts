import {
  PHONE_OPEN_QUESTIONS_MAX,
  type OpenQuestion,
  type OpenQuestions,
} from "@dohc/workspace-contracts/phone-reads";
import { isOwnAgentMessage } from "../chatMessageInterest";
import { shownThreadPaths, threadPathsInTransaction } from "./accountFeed";
import type { StorageContext } from "./context";
import type { SqliteDb } from "./types";
import { ownsWorkspace } from "./workspaceOwner";

const THREAD = "json_extract(payload_json, '$.threadId')";
const MESSAGE = "json_extract(payload_json, '$.messageId')";
const AT = "json_extract(payload_json, '$.atMs')";
const STATE = "json_extract(payload_json, '$.state')";

/** A question's decisions, together. Without it, each read would walk the workspace's whole log. */
export function initializeOpenQuestionIndex(db: SqliteDb): void {
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sync_relay_log_decisions
    ON sync_relay_log(workspace_id, ${MESSAGE}, relay_seq)
    WHERE op_kind = 'chat.decision.set' AND json_valid(payload_json)`);
}

/**
 * The open questions this account's own agents asked, in the workspaces it owns that show on its phone and can open.
 * Newest first, at most `limit`, and `truncated` when there are more.
 *
 * It reads the relay's log alone, after the last restore, so it opens no copy. Each question stands where its latest
 * decision put it, by the engine's own order (`apply_decision` in dohc-engine-sync's apply.rs). A deleted question's
 * message is a tombstone, so it isn't found. A question someone else or their agent asked, and one in a thread the
 * phone's reads hide, are left out and don't count.
 */
export function listOpenQuestions(
  storage: StorageContext,
  userId: string,
  limit = PHONE_OPEN_QUESTIONS_MAX,
): OpenQuestions {
  return storage.readTx(() => {
    const found: Array<OpenQuestion & { relaySeq: number }> = [];
    const workspaces = storage.db
      .prepare(
        `SELECT w.workspace_id, COALESCE(w.epoch_log_floor, 0) AS floor FROM sync_relay_workspaces w
         WHERE w.owner_user_id = ? AND w.replication_epoch IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM sync_relay_intake_scopes i WHERE i.workspace_id = w.workspace_id)
           AND NOT EXISTS (SELECT 1 FROM sync_relay_phone_hidden_workspaces h
             WHERE h.workspace_id = w.workspace_id AND h.owner_user_id = w.owner_user_id)`,
      )
      .all(userId);
    const open = storage.db.prepare(
      `SELECT relay_seq, thread_id, message_id FROM (
         SELECT relay_seq, ${THREAD} AS thread_id, ${MESSAGE} AS message_id, ${STATE} AS state,
           ROW_NUMBER() OVER (PARTITION BY ${MESSAGE}
             ORDER BY ${AT} DESC, ${STATE} = 'resolved' DESC, origin_id DESC, origin_seq DESC) AS place
         FROM sync_relay_log INDEXED BY idx_sync_relay_log_decisions
         WHERE workspace_id = ? AND relay_seq > ? AND op_kind = 'chat.decision.set' AND json_valid(payload_json)
           AND typeof(${AT}) = 'integer' AND ${STATE} IN ('open', 'resolved')
       ) WHERE place = 1 AND state = 'open' ORDER BY relay_seq DESC`,
    );
    const asked = storage.db.prepare(
      `SELECT json_extract(payload_json, '$.authorKind') AS author_kind,
         json_extract(payload_json, '$.authorUserId') AS author_user_id,
         json_extract(payload_json, '$.createdAtMs') AS created_at_ms
       FROM sync_relay_log INDEXED BY idx_push_message_identity
       WHERE workspace_id = ? AND json_extract(payload_json, '$.threadId') = ?
         AND json_extract(payload_json, '$.messageId') = ? AND relay_seq > ?
         AND op_kind = 'chat.message.append' AND json_valid(payload_json) AND relay_admission IS NULL
       ORDER BY relay_seq LIMIT 1`,
    );
    for (const workspace of workspaces) {
      const workspaceId = String(workspace.workspace_id);
      const floor = Number(workspace.floor);
      if (!ownsWorkspace(storage, workspaceId, userId)) continue;
      const threads = new Map<string, ReturnType<typeof threadPathsInTransaction> | null>();
      let listed = 0;
      for (const row of open.iterate(workspaceId, floor)) {
        const { thread_id: threadId, message_id: messageId } = row;
        if (typeof threadId !== "string" || typeof messageId !== "string") continue;
        const message = asked.get(workspaceId, threadId, messageId, floor);
        if (
          !message ||
          typeof message.created_at_ms !== "number" ||
          !isOwnAgentMessage(
            {
              authorKind: String(message.author_kind),
              authorUserId:
                typeof message.author_user_id === "string" ? message.author_user_id : null,
            },
            userId,
          )
        )
          continue;
        let paths = threads.get(threadId);
        if (paths === undefined) {
          const read = threadPathsInTransaction(storage, workspaceId, threadId);
          threads.set(threadId, (paths = shownThreadPaths(read) ? read : null));
        }
        if (paths === null) continue;
        found.push({
          workspaceId,
          channelWireId: paths.channelWireId,
          threadId,
          messageId,
          askedAtMs: message.created_at_ms,
          relaySeq: Number(row.relay_seq),
        });
        // One past the limit says there are more.
        if (++listed > limit) break;
      }
    }
    found.sort((a, b) => b.relaySeq - a.relaySeq);
    return {
      questions: found.slice(0, limit).map(({ relaySeq: _relaySeq, ...question }) => question),
      truncated: found.length > limit,
    };
  });
}
